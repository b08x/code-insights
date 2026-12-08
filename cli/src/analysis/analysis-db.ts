// DB persistence layer for session analysis — SQLite writes for insights and facets.
// Moved from server/src/llm/analysis-db.ts (server is now a re-export wrapper).
// Owns the InsightRow and SessionData types used by both CLI and server.

import { randomUUID } from 'crypto';
import { getDb } from '../db/client.js';
import type Database from 'better-sqlite3';
import type { AnalysisResponse, PromptQualityResponse, SemanticStep } from './prompt-types.js';
import { normalizePatternCategory } from './pattern-normalize.js';
import { normalizePromptQualityCategory } from './prompt-quality-normalize.js';
import { deleteEmbeddingsForEntities } from '../embeddings/store.js';

export const ANALYSIS_VERSION = '3.1.0';

// Shape of a saved insight row (matches the SQLite schema)
export interface InsightRow {
  id: string;
  session_id: string;
  project_id: string;
  project_name: string;
  type: string;
  title: string;
  content: string;
  summary: string;
  bullets: string;           // JSON-encoded string[]
  confidence: number;
  source: 'llm';
  metadata: string | null;   // JSON-encoded object
  timestamp: string;         // ISO 8601
  created_at: string;        // ISO 8601
  scope: string;
  analysis_version: string;
  embedding_status: 'pending' | 'computed' | 'stale' | 'failed';
  /** identityKey() of the student that produced this row; null/absent = unknown (pre-v18). */
  student_identity?: string | null;
  /** Prompt version that produced this row; null/absent = built-in prompt. */
  prompt_version_id?: string | null;
}

/** Who and what produced an analysis (plan steps 8-10); written to the v18 provenance columns. */
export interface AnalysisProvenance {
  studentIdentity: string | null;
  promptVersionId: string | null;
}

// Minimal session data needed for analysis (from SQLite sessions row).
// Kept separate from SessionRow (which includes message_count) intentionally —
// SessionData is the TA-aligned "data contract" type shared with server consumers.
export interface SessionData {
  id: string;
  project_id: string;
  project_name: string;
  project_path: string;
  summary: string | null;
  ended_at: string;          // ISO 8601
  // V6 metadata fields — NULL for pre-V6 sessions, present for sessions synced
  // after V6 schema migration. Used to provide context signals to LLM prompts.
  compact_count?: number;
  auto_compact_count?: number;
  slash_commands?: string;   // JSON-encoded string[] from SQLite
}

// --- Data conversion ---

function withProvenance(row: InsightRow, provenance: AnalysisProvenance): InsightRow {
  return { ...row, student_identity: provenance.studentIdentity, prompt_version_id: provenance.promptVersionId };
}

export function convertToInsightRows(response: AnalysisResponse, session: SessionData, provenance?: AnalysisProvenance): InsightRow[] {
  const insights: InsightRow[] = [];
  const now = new Date().toISOString();

  const summaryMeta: Record<string, unknown> = {};
  if (response.summary.outcome) {
    summaryMeta.outcome = response.summary.outcome;
  }
  if (response.step_matrix && response.step_matrix.length > 0) {
    summaryMeta.step_matrix = response.step_matrix;
  }

  insights.push({
    id: randomUUID(),
    session_id: session.id,
    project_id: session.project_id,
    project_name: session.project_name,
    type: 'summary',
    title: response.summary.title,
    content: response.summary.content,
    summary: response.summary.content,
    bullets: JSON.stringify(response.summary.bullets),
    confidence: 0.9,
    source: 'llm',
    metadata: Object.keys(summaryMeta).length > 0
      ? JSON.stringify(summaryMeta)
      : null,
    timestamp: session.ended_at,
    created_at: now,
    scope: 'session',
    analysis_version: ANALYSIS_VERSION,
    embedding_status: 'pending',
  });

  for (const decision of (response.decisions ?? [])) {
    const confidence = decision.confidence ?? 85;
    if (confidence < 70) continue;

    const content = decision.situation && decision.choice
      ? `${decision.situation} → ${decision.choice}`
      : decision.choice || decision.situation || decision.title;

    const altBullets = (decision.alternatives || [])
      .filter((a): a is { option: string; rejected_because: string } => Boolean(a?.option))
      .map(a => `${a.option}: ${a.rejected_because || 'no reason given'}`);

    const decisionMeta: Record<string, unknown> = {
      situation: decision.situation,
      choice: decision.choice,
      reasoning: decision.reasoning,
      alternatives: decision.alternatives,
      trade_offs: decision.trade_offs,
      revisit_when: decision.revisit_when,
      evidence: decision.evidence,
      decided_by: decision.decided_by || 'collaborative',
    };
    if (decision.intent) {
      decisionMeta.intent = decision.intent;
    }
    if (decision.branch_point) {
      decisionMeta.branch_point = decision.branch_point;
    }

    insights.push({
      id: randomUUID(),
      session_id: session.id,
      project_id: session.project_id,
      project_name: session.project_name,
      type: 'decision',
      title: decision.title,
      content,
      summary: (decision.choice || content).slice(0, 200),
      bullets: JSON.stringify(altBullets),
      confidence: confidence / 100,
      source: 'llm',
      metadata: JSON.stringify(decisionMeta),
      timestamp: session.ended_at,
      created_at: now,
      scope: 'session',
      analysis_version: ANALYSIS_VERSION,
      embedding_status: 'pending',
    });
  }

  for (const learning of (response.learnings ?? [])) {
    const confidence = learning.confidence ?? 80;
    if (confidence < 70) continue;

    const content = learning.takeaway || learning.title;

    insights.push({
      id: randomUUID(),
      session_id: session.id,
      project_id: session.project_id,
      project_name: session.project_name,
      type: 'learning',
      title: learning.title,
      content,
      summary: content.slice(0, 200),
      bullets: JSON.stringify([]),
      confidence: confidence / 100,
      source: 'llm',
      metadata: JSON.stringify({
        symptom: learning.symptom,
        root_cause: learning.root_cause,
        takeaway: learning.takeaway,
        applies_when: learning.applies_when,
        evidence: learning.evidence,
      }),
      timestamp: session.ended_at,
      created_at: now,
      scope: 'session',
      analysis_version: ANALYSIS_VERSION,
      embedding_status: 'pending',
    });
  }

  return provenance ? insights.map(row => withProvenance(row, provenance)) : insights;
}

export function convertPQToInsightRow(response: PromptQualityResponse, session: SessionData, provenance?: AnalysisProvenance): InsightRow {
  const now = new Date().toISOString();

  // Normalize categories at write time (mirrors saveFacetsToDb pattern)
  const normalizedFindings = (response.findings ?? []).map(f => ({
    ...f,
    category: f.category ? normalizePromptQualityCategory(f.category) : 'uncategorized',
  }));

  const normalizedTakeaways = (response.takeaways ?? []).map(t => ({
    ...t,
    category: t.category ? normalizePromptQualityCategory(t.category) : 'uncategorized',
  }));

  const row: InsightRow = {
    id: randomUUID(),
    session_id: session.id,
    project_id: session.project_id,
    project_name: session.project_name,
    type: 'prompt_quality',
    title: `Prompt Efficiency: ${response.efficiency_score}/100`,
    content: response.assessment,
    summary: response.assessment,
    bullets: JSON.stringify([]),  // takeaways live in metadata.takeaways; bullets expects string[] for other insight types
    confidence: 0.85,
    source: 'llm',
    metadata: JSON.stringify({
      efficiency_score: response.efficiency_score,
      message_overhead: response.message_overhead,
      takeaways: normalizedTakeaways,
      findings: normalizedFindings,
      dimension_scores: response.dimension_scores,
    }),
    timestamp: session.ended_at,
    created_at: now,
    scope: 'session',
    analysis_version: ANALYSIS_VERSION,
    embedding_status: 'pending',
  };
  return provenance ? withProvenance(row, provenance) : row;
}

// --- DB writes ---

export interface DeleteOptions {
  excludeTypes?: string[];
  includeOnlyTypes?: string[];
  excludeIds?: string[];
}

// ── Semantic deduplication ─────────────────────────────────────────

export interface DedupMetrics {
  duplicatesSkipped: number;
  nearDuplicatesMerged: number;
  embeddingsMarkedStale: number;
  embeddingsRecomputed: number;
}

export const EMPTY_DEDUP_METRICS: DedupMetrics = {
  duplicatesSkipped: 0,
  nearDuplicatesMerged: 0,
  embeddingsMarkedStale: 0,
  embeddingsRecomputed: 0,
};

// Deduplication thresholds (cosine similarity)
const DUPLICATE_THRESHOLD = 0.90;  // similarity >= 0.90 → exact duplicate, skip
const MERGE_THRESHOLD = 0.85;     // similarity >= 0.85 → near-duplicate, merge

/**
 * Write insight rows to SQLite using prepared statements.
 * Synchronous — no embedding/dedup. Backward-compatible with existing callers.
 */
export function saveInsightsToDb(insights: InsightRow[]): void {
  if (insights.length === 0) return;
  insertInsightsBatch(insights);
}

/**
 * Write insight rows to SQLite with semantic deduplication.
 *
 * For each insight:
 *   1. Compute embedding via the provided embedFn.
 *   2. Query vec_insights for semantically similar existing embeddings.
 *   3. If similarity >= 0.90: skip (exact duplicate).
 *   4. If similarity >= 0.85: merge link_ids metadata into the existing row,
 *      then skip inserting the new row.
 *   5. Otherwise: insert as usual.
 *
 * Fast path: if the vec_insights table is empty (no embeddings yet), all rows
 * are inserted without dedup checks.
 *
 * For re-analysis (when the caller sets embedding_status = 'stale' on old rows):
 *   - Old embeddings are marked stale before this function is called.
 *   - New embeddings are computed and checked against whatever is in the vector store.
 */
export async function saveInsightsToDbWithDedup(
  insights: InsightRow[],
  embedFn: (text: string) => Promise<Float32Array>,
  loadVectorExtensionFn: (db: Database.Database) => void,
  createVectorTableFn: (db: Database.Database, entityType: 'insight' | 'message', dim: number) => void,
  insertEmbeddingFn: (db: Database.Database, entityType: 'insight' | 'message', id: string, vector: Float32Array) => void,
  findSimilarFn: (db: Database.Database, entityType: 'insight' | 'message', queryVector: Float32Array, threshold: number, limit: number) => Array<{ id: string; distance: number; metadata: string | null }>,
): Promise<DedupMetrics> {
  const metrics: DedupMetrics = { ...EMPTY_DEDUP_METRICS };
  if (insights.length === 0) return metrics;

  const db = getDb();

  // Ensure vector extension is loaded and table exists.
  loadVectorExtensionFn(db);
  createVectorTableFn(db, 'insight', 768);

  // Fast path: no existing embeddings → skip dedup entirely.
  const existingCount = db.prepare("SELECT COUNT(*) as n FROM vec_insights").get() as { n: number };
  if (existingCount.n === 0) {
    insertInsightsBatch(insights);
    return metrics;
  }

  const insertRows: InsightRow[] = [];

  for (const row of insights) {
    const sourceText = `${row.type} [${row.project_name}] ${row.title}\n${row.content}\n${row.summary}`;
    const vector = await embedFn(sourceText);

    // Check for exact duplicates (similarity >= 0.90).
    const exactDupes = findSimilarFn(db, 'insight', vector, DUPLICATE_THRESHOLD, 1);
    if (exactDupes.length > 0) {
      metrics.duplicatesSkipped++;
      continue;
    }

    // Check for near-duplicates (similarity >= 0.85).
    const nearDupes = findSimilarFn(db, 'insight', vector, MERGE_THRESHOLD, 5);
    if (nearDupes.length > 0) {
      // Merge: update the existing insight's metadata with link_ids. student_identity and
      // prompt_version_id are intentionally NOT restamped: the stored title/content are still the
      // original student's output, and provenance records who produced that text
      // (see __tests__/dedup-provenance.test.ts).
      const existingRow = db.prepare('SELECT id, metadata FROM insights WHERE id = ?').get(nearDupes[0].id) as { id: string; metadata: string | null } | undefined;
      if (existingRow) {
        const existingMeta = existingRow.metadata ? JSON.parse(existingRow.metadata) : {};
        const newMeta = row.metadata ? JSON.parse(row.metadata) : {};
        const linkIds = newMeta.link_ids || [];
        if (linkIds.length > 0) {
          const mergedLinkIds = [...(existingMeta.link_ids || []), ...linkIds];
          // Deduplicate link_ids
          existingMeta.link_ids = [...new Set(mergedLinkIds)];
          db.prepare('UPDATE insights SET metadata = ? WHERE id = ?').run(JSON.stringify(existingMeta), existingRow.id);
          metrics.nearDuplicatesMerged++;
        }
      }
      continue;
    }

    // No duplicate — insert the row and its embedding.
    insertRows.push(row);
    insertEmbeddingFn(db, 'insight', row.id, vector);
  }

  if (insertRows.length > 0) {
    insertInsightsBatch(insertRows);
  }

  return metrics;
}

/**
 * Synchronous batch insert of insight rows (internal helper).
 */
function insertInsightsBatch(rows: InsightRow[]): void {
  const db = getDb();
  const insert = db.prepare(`
    INSERT OR REPLACE INTO insights (
      id, session_id, project_id, project_name, type, title, content,
      summary, bullets, confidence, source, metadata, timestamp,
      created_at, scope, analysis_version, embedding_status,
      student_identity, prompt_version_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMany = db.transaction((rows: InsightRow[]) => {
    for (const row of rows) {
      insert.run(
        row.id,
        row.session_id,
        row.project_id,
        row.project_name,
        row.type,
        row.title,
        row.content,
        row.summary,
        row.bullets,
        row.confidence,
        row.source,
        row.metadata,
        row.timestamp,
        row.created_at,
        row.scope,
        row.analysis_version,
        row.embedding_status,
        row.student_identity ?? null,
        row.prompt_version_id ?? null,
      );
    }
  });

  insertMany(rows);
}

/**
 * Mark an existing insight's embedding as stale (triggers re-computation).
 * Called before re-analysis so the embedding pipeline picks it up.
 */
export function markInsightStale(id: string): void {
  const db = getDb();
  db.prepare("UPDATE insights SET embedding_status = 'stale' WHERE id = ?").run(id);
}

/**
 * Delete insights for a session, with optional type and ID exclusions.
 */
export function deleteSessionInsights(sessionId: string, opts: DeleteOptions): void {
  const db = getDb();
  const conditions: string[] = ['session_id = ?'];
  const params: (string | number)[] = [sessionId];

  if (opts.excludeTypes && opts.excludeTypes.length > 0) {
    conditions.push(`type NOT IN (${opts.excludeTypes.map(() => '?').join(', ')})`);
    params.push(...opts.excludeTypes);
  }

  if (opts.includeOnlyTypes && opts.includeOnlyTypes.length > 0) {
    conditions.push(`type IN (${opts.includeOnlyTypes.map(() => '?').join(', ')})`);
    params.push(...opts.includeOnlyTypes);
  }

  if (opts.excludeIds && opts.excludeIds.length > 0) {
    conditions.push(`id NOT IN (${opts.excludeIds.map(() => '?').join(', ')})`);
    params.push(...opts.excludeIds);
  }

  const whereClause = conditions.join(' AND ');
  const deletedRows = db.prepare(`SELECT id FROM insights WHERE ${whereClause}`).all(...params) as Array<{ id: string }>;
  db.prepare(`DELETE FROM insights WHERE ${whereClause}`).run(...params);

  if (deletedRows.length > 0) {
    deleteEmbeddingsForEntities(db, 'insight', deletedRows.map(r => r.id));
  }
}

/**
 * Save extracted facets to the session_facets table.
 * analysisVersion defaults to ANALYSIS_VERSION so callers don't need to pass it,
 * but the server backfill route can pass an explicit version when needed.
 */
export function saveFacetsToDb(
  sessionId: string,
  facets: NonNullable<AnalysisResponse['facets']>,
  analysisVersion: string = ANALYSIS_VERSION,
  provenance?: AnalysisProvenance,
): void {
  const db = getDb();

  const normalizedFrictionPoints = Array.isArray(facets.friction_points)
    ? facets.friction_points.flatMap((fp: unknown) => {
        if (typeof fp === 'object' && fp !== null && !Array.isArray(fp)) return [fp];
        if (typeof fp === 'string' && fp.trim().length > 0) {
          return [{ category: 'uncategorized', severity: 'medium', description: fp.trim(), resolution: '' }];
        }
        return [];
      })
    : [];

  // Normalize pattern categories at write time so stored data is always clean.
  // This handles LLM variants (e.g., "task-decomposition" → "structured-planning")
  // before they hit the database, keeping aggregation queries simple.
  const normalizedPatterns = Array.isArray(facets.effective_patterns)
    ? facets.effective_patterns.flatMap((rawEp: unknown) => {
        const ep =
          typeof rawEp === 'object' && rawEp !== null && !Array.isArray(rawEp)
            ? (rawEp as Record<string, unknown> & { category?: string })
            : typeof rawEp === 'string' && rawEp.trim().length > 0
              ? { description: rawEp.trim(), confidence: 50 }
              : null;
        if (!ep) return [];
        if (!ep.category) {
          // Should not happen with updated prompts — indicates model ignored category instruction.
          // Fall back to 'uncategorized' so these sessions don't trigger the outdated banner.
          console.warn('[pattern-monitor] saveFacetsToDb: effective_pattern missing category field, defaulting to uncategorized');
        }
        return [{
          ...ep,
          category: ep.category ? normalizePatternCategory(ep.category) : 'uncategorized',
        }];
      })
    : [];

  db.prepare(`
  INSERT OR REPLACE INTO session_facets
  (session_id, outcome_satisfaction, workflow_pattern, had_course_correction,
   course_correction_reason, iteration_count, friction_points, effective_patterns,
   analysis_version, student_identity, prompt_version_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
  sessionId,
  facets.outcome_satisfaction,
  facets.workflow_pattern ?? null,
  facets.had_course_correction ? 1 : 0,
  facets.course_correction_reason,
  facets.iteration_count,
  JSON.stringify(normalizedFrictionPoints),
  JSON.stringify(normalizedPatterns),
  analysisVersion,
  provenance?.studentIdentity ?? null,
  provenance?.promptVersionId ?? null,
  );
  }

  /**
  * Update the generated_title for a session.
  */
export function updateSessionTitle(sessionId: string, title: string): void {
  const db = getDb();
  db.prepare('UPDATE sessions SET generated_title = ? WHERE id = ? AND deleted_at IS NULL')
    .run(title.slice(0, 120), sessionId);
}

/**
 * Persist semantic step matrix entries to the session_steps table.
 * Replaces existing steps for this session.
 */
export function saveSessionStepsToDb(
  sessionId: string,
  steps: SemanticStep[],
  db: Database.Database = getDb(),
): void {
  const deleteExisting = db.prepare('DELETE FROM session_steps WHERE session_id = ?');
  if (!steps || steps.length === 0) {
    deleteExisting.run(sessionId);
    return;
  }

  const insertStep = db.prepare(`
    INSERT INTO session_steps
    (session_id, idx, turn_ref, label, driver, target, state, targets, has_course_correction, ran_tests, used_tools, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);

  const runTx = db.transaction(() => {
    deleteExisting.run(sessionId);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      insertStep.run(
        sessionId,
        i,
        s.turn_ref || `Turn#${i + 1}`,
        s.step || `Step ${i + 1}`,
        s.driver,
        s.target,
        s.state,
        s.targets && s.targets.length > 0 ? JSON.stringify(s.targets) : null,
        s.has_course_correction ? 1 : 0,
        s.ran_tests ? 1 : 0,
        s.used_tools ? 1 : 0,
      );
    }
  });

  runTx();
}

