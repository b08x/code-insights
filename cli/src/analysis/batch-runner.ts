import { createHash, randomUUID } from 'crypto';
import { getDb } from '../db/client.js';
import {
  addBatchItems,
  createBatchJob,
  getBatchItems,
  getBatchJob,
  linkQueueItemsToBatch,
  markBatchItemResult,
  releaseBatchQueueItems,
  updateBatchJobStatus,
  type BatchItemRow,
  type BatchJobPhase,
  type BatchJobRow,
  type BatchPassType,
} from '../db/batch.js';
import { markCompleted, markFailed } from '../db/queue.js';
import { identityKey, type StudentIdentity } from '../optimization/identity.js';
import { resolveAnalysisPrompt } from '../optimization/resolve-prompt.js';
import {
  DEFAULT_MAX_REQUESTS_PER_BATCH,
  isTerminalBatchStatus,
  type BatchClient,
  type BatchJobNormalizedStatus,
  type BatchProvider,
  type BatchRequestItem,
  type BatchResultItem,
} from '../llm/batch/types.js';
import { loadConfig } from '../utils/config.js';
import type { BatchReasoningEffort } from '../types.js';
import { calculateAnalysisCost } from './analysis-pricing.js';
import {
  ANALYSIS_VERSION,
  convertPQToInsightRow,
  convertToInsightRows,
  deleteSessionInsights,
  saveFacetsToDb,
  saveInsightsToDb,
  saveSessionStepsToDb,
  updateSessionTitle,
  type AnalysisProvenance,
} from './analysis-db.js';
import { saveAnalysisUsage } from './analysis-usage-db.js';
import { detectRageLoopHeuristic } from './loop-detector.js';
import {
  classifyStoredUserMessage,
  countTurns,
  formatMessagesForAnalysis,
} from './message-format.js';
import {
  buildPrompt,
  buildSessionMeta,
  chunkMessages,
  defaultEstimateTokens,
  DEFAULT_MAX_INPUT_TOKENS,
  loadMessageRows,
  loadSessionRow,
  MIN_HUMAN_MESSAGES_FOR_PQ,
  toSessionData,
  truncateHeadTail,
} from './pipeline.js';
import {
  buildPromptQualityInstructions,
  buildSessionAnalysisInstructions,
  buildSessionReduceInstructions,
  SHARED_ANALYST_SYSTEM_PROMPT,
} from './prompts.js';
import { parseAnalysisResponse, parsePromptQualityResponse } from './response-parsers.js';

const ESTIMATED_OUTPUT_TOKENS_PER_REQUEST = 1500;
export const DEFAULT_MAX_BYTES_PER_BATCH = 15 * 1024 * 1024; // 15 MB JSONL upload cap (Mistral)
export const DEFAULT_MAX_BYTES_PER_BATCH_BY_PROVIDER: Record<BatchProvider, number> = {
  mistral: DEFAULT_MAX_BYTES_PER_BATCH,
  openrouter: 2 * 1024 * 1024, // 2 MB JSON POST cap to avoid gateway/socket drops on large batches
};

function formatErrorChain(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error) {
      parts.push(cur.message);
      cur = cur.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(' <- ');
}

export interface PrepareBatchOptions {
  provider: BatchProvider;
  model: string;
  sessionIds?: string[];
  unanalyzed?: boolean;
  promptQualityMissing?: boolean;
  period?: string;
  passes?: Array<'session' | 'prompt_quality'>;
  project?: string;
  limit?: number;
  temperature?: number;
  reasoningEffort?: BatchReasoningEffort;
  maxTokens?: number;
  maxInputTokens?: number;
  maxRequestsPerBatch?: number;
  maxBytesPerBatch?: number;
  log?: (message: string) => void;
}

export interface PreparedBatchItemMeta {
  customId: string;
  sessionId: string;
  pass: BatchPassType;
  chunkIndex?: number | null;
  totalChunks?: number | null;
  promptVersionId: string | null;
  studentIdentity: string;
  estimatedInputTokens: number;
}

export interface PreparedBatchChunk {
  phase: BatchJobPhase;
  requests: BatchRequestItem[];
  items: PreparedBatchItemMeta[];
  sessionIds: string[];
  estimatedCostUsd: number;
}

export interface PrepareBatchResult {
  chunks: PreparedBatchChunk[];
  skippedOversized: string[];
  skippedEmpty: string[];
}

export interface SubmittedBatchSummary {
  batchId: string;
  remoteJobId: string;
  provider: BatchProvider;
  model: string;
  phase: BatchJobPhase;
  status: BatchJobNormalizedStatus;
  totalRequests: number;
  sessionCount: number;
  estimatedCostUsd: number;
}

export interface SubmitBatchResult {
  batches: SubmittedBatchSummary[];
  skippedOversized: string[];
  skippedEmpty: string[];
}

export interface CollectBatchResult {
  collected: boolean;
  batchId: string;
  phase: BatchJobPhase;
  status: BatchJobNormalizedStatus;
  completedRequests: number;
  failedRequests: number;
  completedSessions: string[];
  failedSessions: string[];
  reduceBatchIds: string[];
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  errorMessage?: string | null;
}

interface SessionRequestGroup {
  sessionId: string;
  requests: BatchRequestItem[];
  items: PreparedBatchItemMeta[];
  estimatedBytes: number;
  isMap: boolean;
}

function estimateRequestBytes(req: BatchRequestItem): number {
  return Buffer.byteLength(JSON.stringify(req), 'utf8') + 64;
}

const MAX_BATCH_CUSTOM_ID_LENGTH = 64;

/**
 * Build a provider-safe custom_id restricted to `[a-z0-9_-]` and capped at
 * 64 characters (required by OpenRouter/DeepSeek and compatible with Mistral).
 */
export function makeBatchCustomId(
  sessionId: string,
  pass: BatchPassType,
  chunkIndex?: number
): string {
  const sanitized = sessionId.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const suffix = chunkIndex !== undefined ? `__${pass}_${chunkIndex}` : `__${pass}`;
  const prefix =
    sanitized === sessionId
      ? sanitized
      : `${sanitized}_${createHash('sha256').update(sessionId).digest('hex').slice(0, 6)}`;
  const full = `${prefix}${suffix}`;
  if (full.length <= MAX_BATCH_CUSTOM_ID_LENGTH) {
    return full;
  }

  // Cap at 64 chars while keeping a deterministic hash of the full sessionId
  // so distinct long IDs (or case-only variants) never collide.
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
  const maxSanitizedLen = MAX_BATCH_CUSTOM_ID_LENGTH - suffix.length - 1 - hash.length;
  if (maxSanitizedLen >= 4) {
    return `${sanitized.slice(0, maxSanitizedLen)}_${hash}${suffix}`;
  }

  return `b_${createHash('sha256').update(`${sessionId}${suffix}`).digest('hex').slice(0, 32)}`;
}

const ISO_WEEK_RE = /^(\d{4})-W(\d{2})$/;

function buildPeriodConditions(period?: string): { clauses: string[]; params: unknown[] } {
  if (!period || period === 'all') {
    return { clauses: [], params: [] };
  }

  const weekMatch = ISO_WEEK_RE.exec(period);
  if (weekMatch) {
    const year = parseInt(weekMatch[1], 10);
    const week = parseInt(weekMatch[2], 10);
    if (week >= 1 && week <= 53) {
      const jan4 = new Date(Date.UTC(year, 0, 4));
      const jan4Day = jan4.getUTCDay();
      const daysToMonday = jan4Day === 0 ? 6 : jan4Day - 1;
      const week1Monday = new Date(jan4.getTime() - daysToMonday * 86400000);
      const start = new Date(week1Monday.getTime() + (week - 1) * 7 * 86400000);
      const end = new Date(start.getTime() + 7 * 86400000);
      return {
        clauses: ['s.started_at >= ?', 's.started_at < ?'],
        params: [start.toISOString(), end.toISOString()],
      };
    }
  }

  const days = period === '7d' ? 7 : period === '30d' ? 30 : period === '90d' ? 90 : 0;
  if (days > 0) {
    return {
      clauses: ['s.started_at >= ?'],
      params: [new Date(Date.now() - days * 86400000).toISOString()],
    };
  }

  return { clauses: [], params: [] };
}

export interface BackfillPqCandidates {
  missingIds: string[];
  outdatedIds: string[];
  sessionIds: string[];
}

/**
 * Find sessions that are missing prompt_quality insights or have outdated PQ metadata
 * (lacking `findings` array), scoped by period, project, and optional limit.
 */
export function findBackfillPqSessionIds(options: {
  period?: string;
  project?: string;
  limit?: number;
} = {}): BackfillPqCandidates {
  const db = getDb();
  const baseConditions = ['s.deleted_at IS NULL'];
  const baseParams: unknown[] = [];

  const periodFilter = buildPeriodConditions(options.period);
  baseConditions.push(...periodFilter.clauses);
  baseParams.push(...periodFilter.params);

  if (options.project) {
    baseConditions.push('(s.project_id = ? OR s.project_name = ?)');
    baseParams.push(options.project, options.project);
  }

  const where = `WHERE ${baseConditions.join(' AND ')}`;

  const missingRows = db
    .prepare(
      `SELECT DISTINCT i.session_id
       FROM insights i
       JOIN sessions s ON i.session_id = s.id
       ${where}
       AND i.type != 'prompt_quality'
       AND NOT EXISTS (
         SELECT 1 FROM insights pq
         WHERE pq.session_id = i.session_id AND pq.type = 'prompt_quality'
       )
       ORDER BY s.started_at DESC`
    )
    .all(...baseParams) as Array<{ session_id: string }>;

  const outdatedRows = db
    .prepare(
      `SELECT DISTINCT i.session_id
       FROM insights i
       JOIN sessions s ON i.session_id = s.id
       ${where}
       AND i.type = 'prompt_quality'
       AND json_type(i.metadata, '$.findings') IS NULL
       ORDER BY s.started_at DESC`
    )
    .all(...baseParams) as Array<{ session_id: string }>;

  const missingIds = missingRows.map(r => r.session_id);
  const outdatedIds = outdatedRows.map(r => r.session_id);
  const merged = Array.from(new Set([...missingIds, ...outdatedIds]));
  const sessionIds =
    options.limit !== undefined ? merged.slice(0, Math.max(1, Math.floor(options.limit))) : merged;

  return { missingIds, outdatedIds, sessionIds };
}

function selectTargetSessionIds(options: PrepareBatchOptions): string[] {
  if (options.sessionIds && options.sessionIds.length > 0) {
    return options.sessionIds;
  }

  if (options.promptQualityMissing) {
    return findBackfillPqSessionIds({
      period: options.period,
      project: options.project,
      limit: options.limit,
    }).sessionIds;
  }

  const db = getDb();
  const params: unknown[] = [];

  if (options.unanalyzed) {
    const conditions = [
      's.deleted_at IS NULL',
      's.message_count > 0',
      'NOT EXISTS (SELECT 1 FROM insights i WHERE i.session_id = s.id)',
    ];
    if (options.project) {
      conditions.push('s.project_name = ?');
      params.push(options.project);
    }
    const limitClause = options.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : '';
    const rows = db
      .prepare(
        `SELECT s.id FROM sessions s
         WHERE ${conditions.join(' AND ')}
         ORDER BY s.ended_at DESC ${limitClause}`
      )
      .all(...params) as Array<{ id: string }>;
    return rows.map(r => r.id);
  }

  const conditions = [`q.status = 'pending'`, 'q.batch_id IS NULL', 's.deleted_at IS NULL'];
  if (options.project) {
    conditions.push('s.project_name = ?');
    params.push(options.project);
  }
  const limitClause = options.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : '';
  const rows = db
    .prepare(
      `SELECT q.session_id AS id
       FROM analysis_queue q
       JOIN sessions s ON s.id = q.session_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY q.enqueued_at ASC ${limitClause}`
    )
    .all(...params) as Array<{ id: string }>;
  return rows.map(r => r.id);
}

function packSessionGroupsIntoBatches(
  groups: SessionRequestGroup[],
  provider: BatchProvider,
  model: string,
  maxRequestsPerBatch: number,
  maxBytesPerBatch: number
): PreparedBatchChunk[] {
  const chunks: PreparedBatchChunk[] = [];
  let curRequests: BatchRequestItem[] = [];
  let curItems: PreparedBatchItemMeta[] = [];
  let curSessionIds: string[] = [];
  let curBytes = 0;
  let curHasMap = false;

  const flush = () => {
    if (curRequests.length === 0) return;
    const totalEstInput = curItems.reduce((sum, it) => sum + it.estimatedInputTokens, 0);
    const totalEstOutput = curItems.length * ESTIMATED_OUTPUT_TOKENS_PER_REQUEST;
    const estimatedCostUsd = calculateAnalysisCost(provider, model, {
      inputTokens: totalEstInput,
      outputTokens: totalEstOutput,
    });
    chunks.push({
      phase: curHasMap ? 'map' : 'single',
      requests: curRequests,
      items: curItems,
      sessionIds: Array.from(new Set(curSessionIds)),
      estimatedCostUsd,
    });
    curRequests = [];
    curItems = [];
    curSessionIds = [];
    curBytes = 0;
    curHasMap = false;
  };

  for (const group of groups) {
    // If a single session's chunks exceed maxRequestsPerBatch, split only as a last resort
    if (
      curRequests.length > 0 &&
      (curRequests.length + group.requests.length > maxRequestsPerBatch ||
        curBytes + group.estimatedBytes > maxBytesPerBatch)
    ) {
      flush();
    }

    for (let i = 0; i < group.requests.length; i++) {
      const req = group.requests[i];
      const item = group.items[i];
      const reqBytes = estimateRequestBytes(req);
      if (
        curRequests.length > 0 &&
        (curRequests.length + 1 > maxRequestsPerBatch || curBytes + reqBytes > maxBytesPerBatch)
      ) {
        flush();
      }
      curRequests.push(req);
      curItems.push(item);
      curSessionIds.push(group.sessionId);
      curBytes += reqBytes;
      if (group.isMap) curHasMap = true;
    }
  }

  flush();
  return chunks;
}

/**
 * Build batch requests for `session` and `prompt_quality` passes.
 * Oversized sessions (> maxInputTokens) are split into Map-phase `session_chunk`
 * requests with global turn offsets, plus a head+tail truncated `prompt_quality` request.
 * Batches are bounded by both request count and JSONL byte size.
 */
export function prepareBatchRequests(options: PrepareBatchOptions): PrepareBatchResult {
  const batchCfg = loadConfig()?.batch;
  const maxInputTokens = options.maxInputTokens ?? batchCfg?.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
  const temperature = options.temperature ?? batchCfg?.temperature ?? 0.2;
  const reasoningEffort = options.reasoningEffort ?? batchCfg?.reasoningEffort;
  const maxTokens = options.maxTokens ?? batchCfg?.maxTokens;
  const maxRequestsPerBatch =
    options.maxRequestsPerBatch ?? DEFAULT_MAX_REQUESTS_PER_BATCH[options.provider];
  const maxBytesPerBatch =
    options.maxBytesPerBatch ?? DEFAULT_MAX_BYTES_PER_BATCH_BY_PROVIDER[options.provider];
  const targetSessionIds = selectTargetSessionIds(options);
  const passes = new Set(options.passes ?? ['session', 'prompt_quality']);
  const includeSessionPass = passes.has('session');
  const includePqPass = passes.has('prompt_quality');

  const identity: StudentIdentity = {
    runner: `provider:${options.provider}`,
    model: options.model,
    variant: null,
  };
  const studentKey = identityKey(identity);
  const sessionPrompt = includeSessionPass ? resolveAnalysisPrompt('session-analysis', identity) : null;
  const pqPrompt = includePqPass ? resolveAnalysisPrompt('prompt-quality', identity) : null;

  const groups: SessionRequestGroup[] = [];
  const skippedOversized: string[] = [];
  const skippedEmpty: string[] = [];

  for (const sessionId of targetSessionIds) {
    const row = loadSessionRow(sessionId);
    if (!row) {
      skippedEmpty.push(sessionId);
      continue;
    }

    const messages = loadMessageRows(sessionId);
    if (messages.length === 0) {
      skippedEmpty.push(sessionId);
      continue;
    }

    const session = toSessionData(row);
    const formatted = formatMessagesForAnalysis(messages);
    const sessionMeta = buildSessionMeta(session);

    const groupRequests: BatchRequestItem[] = [];
    const groupItems: PreparedBatchItemMeta[] = [];
    let isMap = false;

    if (includeSessionPass && sessionPrompt) {
      const loopSignal = detectRageLoopHeuristic(messages);
      const sessionInstructions = buildSessionAnalysisInstructions(
        session.project_name,
        session.summary,
        sessionMeta,
        loopSignal,
        undefined,
        sessionPrompt.components
      );
      const sessionBuilt = buildPrompt(formatted, `\n${sessionInstructions}`, false);
      const sessionEstTokens = defaultEstimateTokens(
        `${SHARED_ANALYST_SYSTEM_PROMPT}\n${sessionBuilt.userPrompt}`
      );

      if (sessionEstTokens <= maxInputTokens) {
        const sessionCustomId = makeBatchCustomId(sessionId, 'session');
        groupRequests.push({
          customId: sessionCustomId,
          model: options.model,
          messages: [
            { role: 'system', content: SHARED_ANALYST_SYSTEM_PROMPT },
            { role: 'user', content: sessionBuilt.userPrompt },
          ],
          temperature,
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        });
        groupItems.push({
          customId: sessionCustomId,
          sessionId,
          pass: 'session',
          promptVersionId: sessionPrompt.versionId,
          studentIdentity: studentKey,
          estimatedInputTokens: sessionEstTokens,
        });
      } else {
        isMap = true;
        const msgChunks = chunkMessages(messages, defaultEstimateTokens, maxInputTokens);
        options.log?.(
          `Chunking oversized session ${sessionId} (${sessionEstTokens} est. tokens > ${maxInputTokens} maxInputTokens) into ${msgChunks.length} map chunk(s).`
        );

        const chunkInstructions = buildSessionAnalysisInstructions(
          session.project_name,
          session.summary,
          sessionMeta,
          undefined,
          undefined,
          sessionPrompt.components
        );

        let userOffset = 0;
        let assistantOffset = 0;
        for (let i = 0; i < msgChunks.length; i++) {
          const chunk = msgChunks[i];
          const previousTimestamp =
            i > 0 ? msgChunks[i - 1][msgChunks[i - 1].length - 1].timestamp : undefined;
          const chunkText = formatMessagesForAnalysis(chunk, {
            userStart: userOffset,
            assistantStart: assistantOffset,
            previousTimestamp,
          });
          const turns = countTurns(chunk);
          userOffset += turns.user;
          assistantOffset += turns.assistant;

          const chunkBuilt = buildPrompt(chunkText, `\n${chunkInstructions}`, false);
          const chunkTokens = defaultEstimateTokens(
            `${SHARED_ANALYST_SYSTEM_PROMPT}\n${chunkBuilt.userPrompt}`
          );
          const customId = makeBatchCustomId(sessionId, 'session_chunk', i);

          groupRequests.push({
            customId,
            model: options.model,
            messages: [
              { role: 'system', content: SHARED_ANALYST_SYSTEM_PROMPT },
              { role: 'user', content: chunkBuilt.userPrompt },
            ],
            temperature,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          });
          groupItems.push({
            customId,
            sessionId,
            pass: 'session_chunk',
            chunkIndex: i,
            totalChunks: msgChunks.length,
            promptVersionId: sessionPrompt.versionId,
            studentIdentity: studentKey,
            estimatedInputTokens: chunkTokens,
          });
        }
      }
    }

    if (includePqPass && pqPrompt) {
      const humanMessages = messages.filter(
        m => m.type === 'user' && classifyStoredUserMessage(m.content) === 'human'
      );
      if (humanMessages.length >= MIN_HUMAN_MESSAGES_FOR_PQ) {
        const assistantCount = messages.filter(m => m.type === 'assistant').length;
        const pqInstructions = buildPromptQualityInstructions(
          session.project_name,
          {
            humanMessageCount: humanMessages.length,
            assistantMessageCount: assistantCount,
            toolExchangeCount: messages.length - humanMessages.length - assistantCount,
          },
          sessionMeta,
          pqPrompt.components
        );
        const pqConvBudget = Math.max(
          1000,
          maxInputTokens - defaultEstimateTokens(`${SHARED_ANALYST_SYSTEM_PROMPT}\n${pqInstructions}`) - 500
        );
        const pqConversation = truncateHeadTail(formatted, pqConvBudget, defaultEstimateTokens);
        const pqBuilt = buildPrompt(pqConversation, `\n${pqInstructions}`, false);
        const pqEstTokens = defaultEstimateTokens(
          `${SHARED_ANALYST_SYSTEM_PROMPT}\n${pqBuilt.userPrompt}`
        );

        if (pqEstTokens <= maxInputTokens) {
          const pqCustomId = makeBatchCustomId(sessionId, 'prompt_quality');
          groupRequests.push({
            customId: pqCustomId,
            model: options.model,
            messages: [
              { role: 'system', content: SHARED_ANALYST_SYSTEM_PROMPT },
              { role: 'user', content: pqBuilt.userPrompt },
            ],
            temperature,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          });
          groupItems.push({
            customId: pqCustomId,
            sessionId,
            pass: 'prompt_quality',
            promptVersionId: pqPrompt.versionId,
            studentIdentity: studentKey,
            estimatedInputTokens: pqEstTokens,
          });
        } else if (!includeSessionPass) {
          skippedOversized.push(sessionId);
          options.log?.(
            `Skipping PQ for oversized session ${sessionId} (${pqEstTokens} est. tokens > ${maxInputTokens} maxInputTokens).`
          );
        }
      } else if (!includeSessionPass) {
        skippedEmpty.push(sessionId);
      }
    }

    if (groupRequests.length === 0) {
      continue;
    }

    const estimatedBytes = groupRequests.reduce((sum, r) => sum + estimateRequestBytes(r), 0);
    groups.push({
      sessionId,
      requests: groupRequests,
      items: groupItems,
      estimatedBytes,
      isMap,
    });
  }

  const chunks = packSessionGroupsIntoBatches(
    groups,
    options.provider,
    options.model,
    maxRequestsPerBatch,
    maxBytesPerBatch
  );

  return { chunks, skippedOversized, skippedEmpty };
}

/**
 * Prepare and submit one or more batch jobs via the given BatchClient,
 * persisting batch_jobs, batch_items, and linking analysis_queue rows.
 */
export async function submitBatchJobs(
  client: BatchClient,
  options: Omit<PrepareBatchOptions, 'provider'> & { provider?: BatchProvider }
): Promise<SubmitBatchResult> {
  const provider = options.provider ?? client.provider;
  const prepared = prepareBatchRequests({
    ...options,
    provider,
    maxRequestsPerBatch: options.maxRequestsPerBatch ?? client.maxRequestsPerBatch,
  });

  const batches: SubmittedBatchSummary[] = [];

  for (const chunk of prepared.chunks) {
    const batchId = randomUUID();
    createBatchJob({
      id: batchId,
      provider,
      model: options.model,
      status: 'pending',
      phase: chunk.phase,
      totalRequests: chunk.requests.length,
      estimatedCostUsd: chunk.estimatedCostUsd,
    });

    addBatchItems(
      chunk.items.map(it => ({
        customId: it.customId,
        batchId,
        sessionId: it.sessionId,
        pass: it.pass,
        chunkIndex: it.chunkIndex ?? null,
        totalChunks: it.totalChunks ?? null,
        promptVersionId: it.promptVersionId,
        studentIdentity: it.studentIdentity,
      }))
    );

    linkQueueItemsToBatch(chunk.sessionIds, batchId);

    try {
      const submitted = await client.submit(chunk.requests, {
        model: options.model,
        metadata: { batch_id: batchId, phase: chunk.phase },
      });

      updateBatchJobStatus(batchId, {
        remoteJobId: submitted.remoteJobId,
        status: submitted.status,
      });

      batches.push({
        batchId,
        remoteJobId: submitted.remoteJobId,
        provider,
        model: options.model,
        phase: chunk.phase,
        status: submitted.status,
        totalRequests: chunk.requests.length,
        sessionCount: chunk.sessionIds.length,
        estimatedCostUsd: chunk.estimatedCostUsd,
      });
    } catch (err) {
      const msg = formatErrorChain(err);
      updateBatchJobStatus(batchId, {
        status: 'failed',
        errorMessage: msg,
      });
      releaseBatchQueueItems(batchId);
      throw new Error(msg);
    }
  }

  return {
    batches,
    skippedOversized: prepared.skippedOversized,
    skippedEmpty: prepared.skippedEmpty,
  };
}

function persistFinalItemResult(
  job: BatchJobRow,
  item: BatchItemRow,
  result: BatchResultItem,
  messageCount: number
): { ok: boolean; costUsd: number; error?: string; parsedJson?: string } {
  if (result.error || !result.content) {
    return {
      ok: false,
      costUsd: 0,
      error: result.error ?? 'Empty batch response content',
    };
  }

  const row = loadSessionRow(item.session_id);
  if (!row) {
    return {
      ok: false,
      costUsd: 0,
      error: `Session ${item.session_id} not found in local database`,
    };
  }
  const session = toSessionData(row);
  const provenance: AnalysisProvenance = {
    studentIdentity: item.student_identity,
    promptVersionId: item.prompt_version_id,
  };

  const costUsd = calculateAnalysisCost(job.provider, job.model, {
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  });

  if (item.pass === 'session_chunk') {
    const parsed = parseAnalysisResponse(result.content);
    if (!parsed.success) {
      return {
        ok: false,
        costUsd,
        error: parsed.error.error_message ?? parsed.error.error_type,
      };
    }

    saveAnalysisUsage({
      session_id: item.session_id,
      analysis_type: 'session',
      provider: job.provider,
      model: job.model,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      estimated_cost_usd: costUsd,
      duration_ms: 0,
      chunk_count: 1,
      session_message_count: messageCount,
    });

    return { ok: true, costUsd, parsedJson: JSON.stringify(parsed.data) };
  }

  if (item.pass === 'session' || item.pass === 'session_reduce') {
    const parsed = parseAnalysisResponse(result.content);
    if (!parsed.success) {
      return {
        ok: false,
        costUsd,
        error: parsed.error.error_message ?? parsed.error.error_type,
      };
    }

    const insightRows = convertToInsightRows(parsed.data, session, provenance);
    saveInsightsToDb(insightRows);
    deleteSessionInsights(session.id, {
      excludeTypes: ['prompt_quality'],
      excludeIds: insightRows.map(i => i.id),
    });
    if (parsed.data.facets) {
      saveFacetsToDb(session.id, parsed.data.facets, ANALYSIS_VERSION, provenance);
    }
    if (parsed.data.step_matrix && parsed.data.step_matrix.length > 0) {
      saveSessionStepsToDb(session.id, parsed.data.step_matrix);
    }
    if (parsed.data.summary?.title) {
      updateSessionTitle(session.id, parsed.data.summary.title);
    }
  } else {
    const parsed = parsePromptQualityResponse(result.content);
    if (!parsed.success) {
      return {
        ok: false,
        costUsd,
        error: parsed.error.error_message ?? parsed.error.error_type,
      };
    }

    const pqRow = convertPQToInsightRow(parsed.data, session, provenance);
    saveInsightsToDb([pqRow]);
    deleteSessionInsights(session.id, {
      includeOnlyTypes: ['prompt_quality'],
      excludeIds: [pqRow.id],
    });
  }

  saveAnalysisUsage({
    session_id: item.session_id,
    analysis_type: item.pass === 'prompt_quality' ? 'prompt_quality' : 'session',
    provider: job.provider,
    model: job.model,
    input_tokens: result.inputTokens,
    output_tokens: result.outputTokens,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    estimated_cost_usd: costUsd,
    duration_ms: 0,
    chunk_count: 1,
    session_message_count: messageCount,
  });

  return { ok: true, costUsd };
}

async function submitReduceBatches(
  parentJob: BatchJobRow,
  sessionIds: string[],
  client: BatchClient,
  maxInputTokens = DEFAULT_MAX_INPUT_TOKENS
): Promise<string[]> {
  if (sessionIds.length === 0) return [];

  const batchCfg = loadConfig()?.batch;
  const temperature = batchCfg?.temperature ?? 0.2;
  const reasoningEffort = batchCfg?.reasoningEffort;
  const maxTokens = batchCfg?.maxTokens;

  const allItems = getBatchItems(parentJob.id);
  const requests: BatchRequestItem[] = [];
  const metaItems: PreparedBatchItemMeta[] = [];

  for (const sessionId of sessionIds) {
    const chunkItems = allItems
      .filter(it => it.session_id === sessionId && it.pass === 'session_chunk')
      .sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));

    if (chunkItems.length === 0) continue;

    const row = loadSessionRow(sessionId);
    if (!row) continue;
    const session = toSessionData(row);
    const messages = loadMessageRows(sessionId);
    const sessionMeta = buildSessionMeta(session);
    const loopSignal = detectRageLoopHeuristic(messages);
    const formatted = formatMessagesForAnalysis(messages);

    const chunkPayloads = chunkItems.map(it => ({
      chunk_index: it.chunk_index,
      total_chunks: it.total_chunks,
      extraction: it.result_json ? JSON.parse(it.result_json) : null,
    }));

    const reduceInstructions = buildSessionReduceInstructions(
      session.project_name,
      session.summary,
      JSON.stringify(chunkPayloads, null, 2),
      sessionMeta,
      loopSignal
    );

    const headTailBudget = Math.max(
      1000,
      Math.min(12000, maxInputTokens - defaultEstimateTokens(`${SHARED_ANALYST_SYSTEM_PROMPT}\n${reduceInstructions}`) - 1000)
    );
    const headTailExcerpt = truncateHeadTail(formatted, headTailBudget, defaultEstimateTokens);
    const reduceBuilt = buildPrompt(headTailExcerpt, `\n${reduceInstructions}`, false);
    const estTokens = defaultEstimateTokens(
      `${SHARED_ANALYST_SYSTEM_PROMPT}\n${reduceBuilt.userPrompt}`
    );

    const customId = makeBatchCustomId(sessionId, 'session_reduce');
    requests.push({
      customId,
      model: parentJob.model,
      messages: [
        { role: 'system', content: SHARED_ANALYST_SYSTEM_PROMPT },
        { role: 'user', content: reduceBuilt.userPrompt },
      ],
      temperature,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    });
    metaItems.push({
      customId,
      sessionId,
      pass: 'session_reduce',
      promptVersionId: chunkItems[0].prompt_version_id,
      studentIdentity: chunkItems[0].student_identity ?? `provider:${parentJob.provider}|${parentJob.model}|`,
      estimatedInputTokens: estTokens,
    });
  }

  if (requests.length === 0) return [];

  const reduceBatchId = randomUUID();
  const totalEstInput = metaItems.reduce((sum, it) => sum + it.estimatedInputTokens, 0);
  const estimatedCostUsd = calculateAnalysisCost(parentJob.provider, parentJob.model, {
    inputTokens: totalEstInput,
    outputTokens: metaItems.length * ESTIMATED_OUTPUT_TOKENS_PER_REQUEST,
  });

  createBatchJob({
    id: reduceBatchId,
    provider: parentJob.provider,
    model: parentJob.model,
    status: 'pending',
    phase: 'reduce',
    parentBatchId: parentJob.id,
    totalRequests: requests.length,
    estimatedCostUsd,
  });

  addBatchItems(
    metaItems.map(it => ({
      customId: it.customId,
      batchId: reduceBatchId,
      sessionId: it.sessionId,
      pass: it.pass,
      promptVersionId: it.promptVersionId,
      studentIdentity: it.studentIdentity,
    }))
  );

  linkQueueItemsToBatch(
    metaItems.map(it => it.sessionId),
    reduceBatchId
  );

  try {
    const submitted = await client.submit(requests, {
      model: parentJob.model,
      metadata: { batch_id: reduceBatchId, phase: 'reduce', parent_batch_id: parentJob.id },
    });
    updateBatchJobStatus(reduceBatchId, {
      remoteJobId: submitted.remoteJobId,
      status: submitted.status,
    });
    return [reduceBatchId];
  } catch (err) {
    const msg = formatErrorChain(err);
    updateBatchJobStatus(reduceBatchId, { status: 'failed', errorMessage: msg });
    for (const it of metaItems) {
      markFailed(it.sessionId, `Reduce batch submission failed: ${msg}`);
    }
    throw new Error(msg);
  }
}

/**
 * Poll remote batch status and, once completed, parse and persist all item results.
 * For Map batches containing `session_chunk` items, submits Phase 2 Reduce batches
 * once all chunks for a session succeed.
 */
export async function collectBatchResults(
  batchId: string,
  client: BatchClient
): Promise<CollectBatchResult> {
  const job = getBatchJob(batchId);
  if (!job) {
    throw new Error(`Batch job '${batchId}' not found.`);
  }
  if (!job.remote_job_id) {
    throw new Error(`Batch job '${batchId}' has no remote_job_id.`);
  }

  const remoteStatus = await client.getStatus(job.remote_job_id);
  updateBatchJobStatus(batchId, {
    status: remoteStatus.status,
    completedRequests: remoteStatus.completedRequests,
    failedRequests: remoteStatus.failedRequests,
    errorMessage: remoteStatus.errorMessage ?? null,
    actualCostUsd: remoteStatus.actualCostUsd ?? job.actual_cost_usd,
  });

  if (!isTerminalBatchStatus(remoteStatus.status)) {
    return {
      collected: false,
      batchId,
      phase: job.phase,
      status: remoteStatus.status,
      completedRequests: remoteStatus.completedRequests,
      failedRequests: remoteStatus.failedRequests,
      completedSessions: [],
      failedSessions: [],
      reduceBatchIds: [],
      estimatedCostUsd: job.estimated_cost_usd,
      actualCostUsd: remoteStatus.actualCostUsd ?? job.actual_cost_usd,
      errorMessage: remoteStatus.errorMessage ?? null,
    };
  }

  if (remoteStatus.status !== 'completed') {
    releaseBatchQueueItems(batchId);
    updateBatchJobStatus(batchId, {
      completedAt: new Date().toISOString(),
    });
    return {
      collected: false,
      batchId,
      phase: job.phase,
      status: remoteStatus.status,
      completedRequests: remoteStatus.completedRequests,
      failedRequests: remoteStatus.failedRequests,
      completedSessions: [],
      failedSessions: [],
      reduceBatchIds: [],
      estimatedCostUsd: job.estimated_cost_usd,
      actualCostUsd: remoteStatus.actualCostUsd ?? job.actual_cost_usd,
      errorMessage: remoteStatus.errorMessage ?? null,
    };
  }

  const results = await client.getResults(job.remote_job_id);
  const resultMap = new Map<string, BatchResultItem>(results.map(r => [r.customId, r]));
  const items = getBatchItems(batchId);

  const bySession = new Map<string, BatchItemRow[]>();
  for (const item of items) {
    const list = bySession.get(item.session_id) ?? [];
    list.push(item);
    bySession.set(item.session_id, list);
  }

  let completedCount = 0;
  let failedCount = 0;
  let summedCostUsd = 0;
  const completedSessions: string[] = [];
  const failedSessions: string[] = [];
  const readyForReduceSessions: string[] = [];

  for (const [sessionId, sessionItems] of bySession.entries()) {
    const sessionRow = loadSessionRow(sessionId);
    const messageCount = sessionRow?.message_count ?? 0;
    const sessionErrors: string[] = [];
    const hasChunks = sessionItems.some(it => it.pass === 'session_chunk');

    for (const item of sessionItems) {
      const res = resultMap.get(item.custom_id);
      if (!res) {
        const msg = `Missing batch result for ${item.custom_id}`;
        markBatchItemResult(item.custom_id, 'failed', msg);
        failedCount++;
        sessionErrors.push(msg);
        continue;
      }

      const outcome = persistFinalItemResult(job, item, res, messageCount);
      summedCostUsd += outcome.costUsd;
      if (outcome.ok) {
        markBatchItemResult(item.custom_id, 'completed', null, outcome.parsedJson ?? null);
        completedCount++;
      } else {
        const err = outcome.error ?? 'Unknown batch item failure';
        markBatchItemResult(item.custom_id, 'failed', err);
        failedCount++;
        sessionErrors.push(`${item.pass}: ${err}`);
      }
    }

    if (sessionErrors.length > 0) {
      markFailed(sessionId, sessionErrors.join('; '));
      failedSessions.push(sessionId);
    } else if (hasChunks) {
      readyForReduceSessions.push(sessionId);
    } else {
      markCompleted(sessionId);
      completedSessions.push(sessionId);
    }
  }

  const actualCostUsd =
    remoteStatus.actualCostUsd !== null && remoteStatus.actualCostUsd !== undefined
      ? remoteStatus.actualCostUsd
      : Math.round(summedCostUsd * 1_000_000) / 1_000_000;

  updateBatchJobStatus(batchId, {
    status: 'completed',
    completedRequests: completedCount,
    failedRequests: failedCount,
    actualCostUsd,
    completedAt: new Date().toISOString(),
  });

  const reduceBatchIds = await submitReduceBatches(job, readyForReduceSessions, client);

  return {
    collected: true,
    batchId,
    phase: job.phase,
    status: 'completed',
    completedRequests: completedCount,
    failedRequests: failedCount,
    completedSessions,
    failedSessions,
    reduceBatchIds,
    estimatedCostUsd: job.estimated_cost_usd,
    actualCostUsd,
  };
}
