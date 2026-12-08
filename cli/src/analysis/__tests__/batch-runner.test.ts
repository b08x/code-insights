import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../db/migrate.js';

let testDb: Database.Database;

vi.mock('../../db/client.js', () => ({
  getDb: () => testDb,
}));

vi.mock('../../utils/config.js', () => ({
  loadConfig: () => ({}),
}));

import {
  DEFAULT_MAX_BYTES_PER_BATCH_BY_PROVIDER,
  findBackfillPqSessionIds,
  makeBatchCustomId,
  prepareBatchRequests,
  submitBatchJobs,
  collectBatchResults,
} from '../batch-runner.js';
import { getBatchItems, getBatchJob, listBatchJobs } from '../../db/batch.js';
import { enqueue } from '../../db/queue.js';
import type { BatchClient } from '../../llm/batch/types.js';

function seedSession(
  db: Database.Database,
  sessionId: string,
  messages: Array<{ id: string; type: 'user' | 'assistant'; content: string }>
) {
  db.exec(`
    INSERT OR IGNORE INTO projects (id, name, path, last_activity)
    VALUES ('p1', 'test-project', '/tmp/test', datetime('now'));

    INSERT OR IGNORE INTO sessions (id, project_id, project_name, project_path, started_at, ended_at, message_count)
    VALUES ('${sessionId}', 'p1', 'test-project', '/tmp/test', datetime('now'), datetime('now'), ${messages.length});
  `);

  const stmt = db.prepare(
    `INSERT INTO messages (id, session_id, type, content, timestamp) VALUES (?, ?, ?, ?, ?)`
  );
  messages.forEach((m, idx) => {
    stmt.run(m.id, sessionId, m.type, m.content, `2026-12-07T10:0${idx}:00Z`);
  });
}

const VALID_SESSION_JSON = JSON.stringify({
  summary: {
    title: 'Batch Analyzed Session',
    content: 'Structured summary of the session methodology.',
    bullets: ['Milestone 1'],
  },
  decisions: [],
  learnings: [],
  friction_and_bugs: [],
  facets: {
    outcome_satisfaction: 'high',
    workflow_pattern: 'iterative',
    had_course_correction: false,
    iteration_count: 1,
    friction_points: [],
    effective_patterns: [],
  },
});

const VALID_PQ_JSON = JSON.stringify({
  efficiency_score: 78,
  message_overhead: 'low',
  findings: [],
  takeaways: [],
});

describe('batch-runner', () => {
  beforeEach(() => {
    testDb = new Database(':memory:');
    testDb.pragma('foreign_keys = ON');
    runMigrations(testDb);
  });

  afterEach(() => {
    testDb.close();
  });

  it('chunks oversized sessions into Map session_chunk requests and head+tail prompt_quality', () => {
    seedSession(testDb, 's-big', [
      { id: 'm1', type: 'user', content: 'x'.repeat(12000) },
      { id: 'm2', type: 'assistant', content: 'y'.repeat(12000) },
      { id: 'm3', type: 'user', content: 'z'.repeat(12000) },
    ]);
    enqueue('s-big');

    const logs: string[] = [];
    const prepared = prepareBatchRequests({
      provider: 'mistral',
      model: 'mistral-small-latest',
      maxInputTokens: 6000,
      log: m => logs.push(m),
    });

    expect(prepared.skippedOversized).toEqual([]);
    expect(logs.some(l => l.includes('Chunking oversized session s-big'))).toBe(true);
    expect(prepared.chunks).toHaveLength(1);
    expect(prepared.chunks[0].phase).toBe('map');
    const customIds = prepared.chunks[0].requests.map(r => r.customId);
    expect(customIds.some(id => id.startsWith('s-big__session_chunk_0'))).toBe(true);
    expect(customIds.some(id => id.startsWith('s-big__session_chunk_1'))).toBe(true);
    expect(customIds).toContain('s-big__prompt_quality');
    for (const id of customIds) {
      expect(id).toMatch(/^[a-z0-9_-]+$/);
    }
  });

  it('splits batches when exceeding maxBytesPerBatch', async () => {
    seedSession(testDb, 's1', [
      { id: 'm1', type: 'user', content: 'Prompt 1' },
      { id: 'm2', type: 'assistant', content: 'Reply 1' },
    ]);
    seedSession(testDb, 's2', [
      { id: 'm3', type: 'user', content: 'Prompt 2' },
      { id: 'm4', type: 'assistant', content: 'Reply 2' },
    ]);
    enqueue('s1');
    enqueue('s2');

    const prepared = prepareBatchRequests({
      provider: 'mistral',
      model: 'mistral-small-latest',
      maxRequestsPerBatch: 100,
      maxBytesPerBatch: 15000,
    });

    expect(prepared.chunks.length).toBeGreaterThanOrEqual(2);
  });

  it('runs full two-phase Map-Reduce for oversized sessions and persists synthesized output', async () => {
    seedSession(testDb, 's-big', [
      { id: 'm1', type: 'user', content: 'x'.repeat(12000) },
      { id: 'm2', type: 'assistant', content: 'y'.repeat(12000) },
      { id: 'm3', type: 'user', content: 'z'.repeat(12000) },
    ]);
    enqueue('s-big');

    const REDUCE_JSON = JSON.stringify({
      summary: {
        title: 'Synthesized Whole-Session Title',
        content: 'Full arc narrative from start to finish.',
        bullets: ['Arc 1', 'Arc 2'],
      },
      decisions: [],
      learnings: [],
      friction_and_bugs: [],
      facets: {
        outcome_satisfaction: 'high',
        workflow_pattern: 'iterative',
        had_course_correction: true,
        iteration_count: 2,
        friction_points: [],
        effective_patterns: [],
      },
      step_matrix: [
        {
          step: 'Diagnose and fix issue',
          turn_ref: 'User#1',
          driver: 'Collab_Decide',
          target: 'Target_SrcCode',
          state: 'State_Success',
          has_course_correction: true,
          ran_tests: true,
          used_tools: true,
        },
      ],
    });

    let submitCall = 0;
    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockImplementation(async () => {
        submitCall++;
        return { remoteJobId: `remote-${submitCall}`, status: 'pending' as const };
      }),
      getStatus: vi.fn().mockImplementation(async (remoteId: string) => ({
        remoteJobId: remoteId,
        status: 'completed' as const,
        totalRequests: remoteId === 'remote-1' ? 4 : 1,
        completedRequests: remoteId === 'remote-1' ? 4 : 1,
        failedRequests: 0,
      })),
      getResults: vi.fn().mockImplementation(async (remoteId: string) => {
        if (remoteId === 'remote-1') {
          const mapItems = getBatchItems(listBatchJobs()[0].id);
          return mapItems.map(it => ({
            customId: it.custom_id,
            content: it.pass === 'prompt_quality' ? VALID_PQ_JSON : VALID_SESSION_JSON,
            inputTokens: 100,
            outputTokens: 50,
            error: null,
          }));
        }
        return [
          {
            customId: 's-big__session_reduce',
            content: REDUCE_JSON,
            inputTokens: 150,
            outputTokens: 75,
            error: null,
          },
        ];
      }),
      cancel: vi.fn(),
    };

    const submitted = await submitBatchJobs(mockClient, {
      model: 'mistral-small-latest',
      maxInputTokens: 6000,
    });
    expect(submitted.batches).toHaveLength(1);
    expect(submitted.batches[0].phase).toBe('map');

    const mapCollect = await collectBatchResults(submitted.batches[0].batchId, mockClient);
    expect(mapCollect.collected).toBe(true);
    expect(mapCollect.reduceBatchIds).toHaveLength(1);
    expect(mapCollect.completedSessions).toEqual([]);

    // Queue remains batched until Reduce finishes
    const midQueue = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's-big'")
      .get() as { status: string; batch_id: string | null };
    expect(midQueue.status).toBe('batched');
    expect(midQueue.batch_id).toBe(mapCollect.reduceBatchIds[0]);

    const reduceCollect = await collectBatchResults(mapCollect.reduceBatchIds[0], mockClient);
    expect(reduceCollect.collected).toBe(true);
    expect(reduceCollect.phase).toBe('reduce');
    expect(reduceCollect.completedSessions).toEqual(['s-big']);

    const finalQueue = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's-big'")
      .get() as { status: string; batch_id: string | null };
    expect(finalQueue.status).toBe('completed');
    expect(finalQueue.batch_id).toBeNull();

    const titleRow = testDb
      .prepare("SELECT generated_title FROM sessions WHERE id = 's-big'")
      .get() as { generated_title: string | null };
    expect(titleRow.generated_title).toBe('Synthesized Whole-Session Title');
  });

  it('splits requests into multiple batch_jobs when exceeding maxRequestsPerBatch', async () => {
    seedSession(testDb, 's1', [
      { id: 'm1', type: 'user', content: 'Prompt 1' },
      { id: 'm2', type: 'assistant', content: 'Reply 1' },
      { id: 'm3', type: 'user', content: 'Prompt 2' },
    ]);
    seedSession(testDb, 's2', [
      { id: 'm4', type: 'user', content: 'Prompt 1' },
      { id: 'm5', type: 'assistant', content: 'Reply 1' },
      { id: 'm6', type: 'user', content: 'Prompt 2' },
    ]);
    enqueue('s1');
    enqueue('s2');

    let submitCount = 0;
    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 2,
      submit: vi.fn().mockImplementation(async () => {
        submitCount++;
        return { remoteJobId: `remote-${submitCount}`, status: 'pending' as const };
      }),
      getStatus: vi.fn(),
      getResults: vi.fn(),
      cancel: vi.fn(),
    };

    const result = await submitBatchJobs(mockClient, {
      model: 'mistral-small-latest',
    });

    expect(result.batches).toHaveLength(2);
    expect(listBatchJobs()).toHaveLength(2);
    expect(mockClient.submit).toHaveBeenCalledTimes(2);
  });

  it('collects results, persists insights/usage, marks complete or returns partial failures to pending', async () => {
    seedSession(testDb, 's-ok', [
      { id: 'm1', type: 'user', content: 'Prompt 1' },
      { id: 'm2', type: 'assistant', content: 'Reply 1' },
      { id: 'm3', type: 'user', content: 'Prompt 2' },
    ]);
    seedSession(testDb, 's-partial', [
      { id: 'm4', type: 'user', content: 'Prompt 1' },
      { id: 'm5', type: 'assistant', content: 'Reply 1' },
      { id: 'm6', type: 'user', content: 'Prompt 2' },
    ]);
    enqueue('s-ok');
    enqueue('s-partial');

    const mockClient: BatchClient = {
      provider: 'openrouter',
      maxRequestsPerBatch: 50,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'or-1', status: 'validating' }),
      getStatus: vi.fn().mockResolvedValue({
        remoteJobId: 'or-1',
        status: 'completed',
        totalRequests: 4,
        completedRequests: 3,
        failedRequests: 1,
        actualCostUsd: 0.0055,
      }),
      getResults: vi.fn().mockResolvedValue([
        { customId: 's-ok__session', content: VALID_SESSION_JSON, inputTokens: 100, outputTokens: 50, error: null },
        { customId: 's-ok__prompt_quality', content: VALID_PQ_JSON, inputTokens: 90, outputTokens: 40, error: null },
        { customId: 's-partial__session', content: VALID_SESSION_JSON, inputTokens: 100, outputTokens: 50, error: null },
        { customId: 's-partial__prompt_quality', content: null, inputTokens: 0, outputTokens: 0, error: 'Model timeout' },
      ]),
      cancel: vi.fn(),
    };

    const submitted = await submitBatchJobs(mockClient, {
      model: 'openai/gpt-4o-mini',
    });
    const batchId = submitted.batches[0].batchId;

    const collected = await collectBatchResults(batchId, mockClient);
    expect(collected.collected).toBe(true);
    expect(collected.completedSessions).toEqual(['s-ok']);
    expect(collected.failedSessions).toEqual(['s-partial']);
    expect(collected.actualCostUsd).toBeCloseTo(0.0055);

    const job = getBatchJob(batchId)!;
    expect(job.status).toBe('completed');
    expect(job.actual_cost_usd).toBeCloseTo(0.0055);
    expect(job.completed_requests).toBe(3);
    expect(job.failed_requests).toBe(1);

    const okQueue = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's-ok'")
      .get() as { status: string; batch_id: string | null };
    expect(okQueue.status).toBe('completed');
    expect(okQueue.batch_id).toBeNull();

    const partialQueue = testDb
      .prepare("SELECT status, batch_id, attempt_count FROM analysis_queue WHERE session_id = 's-partial'")
      .get() as { status: string; batch_id: string | null; attempt_count: number };
    expect(partialQueue.status).toBe('pending');
    expect(partialQueue.batch_id).toBeNull();
    expect(partialQueue.attempt_count).toBe(1);

    const sOkTitle = testDb
      .prepare("SELECT generated_title FROM sessions WHERE id = 's-ok'")
      .get() as { generated_title: string | null };
    expect(sOkTitle.generated_title).toBe('Batch Analyzed Session');

    const usageRows = testDb
      .prepare("SELECT * FROM analysis_usage WHERE session_id = 's-ok'")
      .all();
    expect(usageRows).toHaveLength(2);

    const items = getBatchItems(batchId);
    expect(items.find(i => i.custom_id === 's-partial__prompt_quality')?.status).toBe('failed');
  });

  it('omits responseFormat json_object from batch requests to avoid conflicting with <json> prompt tags', () => {
    seedSession(testDb, 's-no-json-mode', [
      { id: 'm1', type: 'user', content: 'Implement auth middleware' },
      { id: 'm2', type: 'assistant', content: 'Added auth middleware.' },
      { id: 'm3', type: 'user', content: 'Add tests for token expiry' },
      { id: 'm4', type: 'assistant', content: 'Added token expiry tests.' },
    ]);
    enqueue('s-no-json-mode');

    const prepared = prepareBatchRequests({
      provider: 'openrouter',
      model: 'google/gemini-3.8-flash:batch',
    });

    expect(prepared.chunks).toHaveLength(1);
    expect(prepared.chunks[0].requests.length).toBeGreaterThanOrEqual(2);
    for (const req of prepared.chunks[0].requests) {
      expect(req.responseFormat).toBeUndefined();
    }
  });

  it('caps custom_id at 64 characters while preserving uniqueness for long or non-lowercase session IDs', () => {
    // Short IDs remain unchanged
    expect(makeBatchCustomId('s-short', 'session')).toBe('s-short__session');
    expect(makeBatchCustomId('s-short', 'prompt_quality')).toBe('s-short__prompt_quality');

    // Reproduces the 65-char OpenRouter failure: 42-char codex ID + 6-char hash + __prompt_quality
    const codexId = 'Codex_01a24dba-e8e0-7c31-89a6-9c183bdccc99';
    for (const pass of ['session', 'prompt_quality', 'session_reduce'] as const) {
      const id = makeBatchCustomId(codexId, pass);
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id).toMatch(/^[a-z0-9_-]{1,64}$/);
    }
    const chunk0 = makeBatchCustomId(codexId, 'session_chunk', 0);
    const chunk12 = makeBatchCustomId(codexId, 'session_chunk', 12);
    expect(chunk0.length).toBeLessThanOrEqual(64);
    expect(chunk12.length).toBeLessThanOrEqual(64);
    expect(chunk0).not.toBe(chunk12);

    // Distinct long IDs sharing a 100-char prefix must not collide
    const sharedPrefix = 'a'.repeat(100);
    const idA = makeBatchCustomId(`${sharedPrefix}_one`, 'prompt_quality');
    const idB = makeBatchCustomId(`${sharedPrefix}_two`, 'prompt_quality');
    expect(idA.length).toBeLessThanOrEqual(64);
    expect(idB.length).toBeLessThanOrEqual(64);
    expect(idA).not.toBe(idB);
    expect(idA).toBe(makeBatchCustomId(`${sharedPrefix}_one`, 'prompt_quality'));
  });

  it('findBackfillPqSessionIds finds missing and outdated PQ sessions respecting period, project, and limit', () => {
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 45 * 86400000).toISOString();

    testDb.exec(`
      INSERT INTO projects (id, name, path, last_activity) VALUES
        ('p1', 'proj-one', '/tmp/p1', datetime('now')),
        ('p2', 'proj-two', '/tmp/p2', datetime('now'));

      INSERT INTO sessions (id, project_id, project_name, project_path, started_at, ended_at, message_count) VALUES
        ('s-missing-recent', 'p1', 'proj-one', '/tmp/p1', '${nowIso}', '${nowIso}', 4),
        ('s-outdated-recent', 'p1', 'proj-one', '/tmp/p1', '${nowIso}', '${nowIso}', 4),
        ('s-uptodate-recent', 'p1', 'proj-one', '/tmp/p1', '${nowIso}', '${nowIso}', 4),
        ('s-missing-old', 'p1', 'proj-one', '/tmp/p1', '${oldIso}', '${oldIso}', 4),
        ('s-other-proj', 'p2', 'proj-two', '/tmp/p2', '${nowIso}', '${nowIso}', 4);

      INSERT INTO insights (id, session_id, project_id, project_name, type, title, summary, content, confidence, metadata, timestamp) VALUES
        ('i-1', 's-missing-recent', 'p1', 'proj-one', 'summary', 'Sum', 'Sum', 'Body', 0.8, '{}', '${nowIso}'),
        ('i-2', 's-outdated-recent', 'p1', 'proj-one', 'summary', 'Sum', 'Sum', 'Body', 0.8, '{}', '${nowIso}'),
        ('i-3', 's-outdated-recent', 'p1', 'proj-one', 'prompt_quality', 'PQ', 'PQ', 'Old', 0.8, '{}', '${nowIso}'),
        ('i-4', 's-uptodate-recent', 'p1', 'proj-one', 'summary', 'Sum', 'Sum', 'Body', 0.8, '{}', '${nowIso}'),
        ('i-5', 's-uptodate-recent', 'p1', 'proj-one', 'prompt_quality', 'PQ', 'PQ', 'New', 0.8, '{"findings":[]}', '${nowIso}'),
        ('i-6', 's-missing-old', 'p1', 'proj-one', 'summary', 'Sum', 'Sum', 'Body', 0.8, '{}', '${oldIso}'),
        ('i-7', 's-other-proj', 'p2', 'proj-two', 'summary', 'Sum', 'Sum', 'Body', 0.8, '{}', '${nowIso}');
    `);

    const all30d = findBackfillPqSessionIds({ period: '30d' });
    expect(all30d.missingIds.sort()).toEqual(['s-missing-recent', 's-other-proj']);
    expect(all30d.outdatedIds).toEqual(['s-outdated-recent']);
    expect(all30d.sessionIds.sort()).toEqual(['s-missing-recent', 's-other-proj', 's-outdated-recent']);

    const p1Only = findBackfillPqSessionIds({ period: '30d', project: 'proj-one' });
    expect(p1Only.sessionIds.sort()).toEqual(['s-missing-recent', 's-outdated-recent']);

    const limited = findBackfillPqSessionIds({ period: '30d', limit: 1 });
    expect(limited.sessionIds).toHaveLength(1);
  });

  it('prepares and collects PQ-only batch without overwriting existing non-PQ insights', async () => {
    seedSession(testDb, 's-pq-only', [
      { id: 'm1', type: 'user', content: 'First prompt' },
      { id: 'm2', type: 'assistant', content: 'First reply' },
      { id: 'm3', type: 'user', content: 'Second prompt' },
      { id: 'm4', type: 'assistant', content: 'Second reply' },
    ]);
    seedSession(testDb, 's-pq-short', [
      { id: 'm5', type: 'user', content: 'Only one prompt' },
      { id: 'm6', type: 'assistant', content: 'Reply' },
    ]);
    testDb.exec(`
      INSERT INTO insights (id, session_id, project_id, project_name, type, title, summary, content, confidence, metadata, timestamp) VALUES
        ('sum-1', 's-pq-only', 'p1', 'test-project', 'summary', 'Keep Me', 'Keep Me', 'Existing summary', 0.8, '{}', datetime('now')),
        ('sum-2', 's-pq-short', 'p1', 'test-project', 'summary', 'Short', 'Short', 'Existing summary', 0.8, '{}', datetime('now'));
    `);

    const prepared = prepareBatchRequests({
      provider: 'mistral',
      model: 'mistral-small-latest',
      promptQualityMissing: true,
      passes: ['prompt_quality'],
      period: '30d',
    });

    expect(prepared.skippedEmpty).toEqual(['s-pq-short']);
    expect(prepared.chunks).toHaveLength(1);
    expect(prepared.chunks[0].items.map(i => i.pass)).toEqual(['prompt_quality']);
    expect(prepared.chunks[0].requests).toHaveLength(1);
    expect(prepared.chunks[0].requests[0].customId).toBe('s-pq-only__prompt_quality');

    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'rem-pq', status: 'pending' }),
      getStatus: vi.fn().mockResolvedValue({
        remoteJobId: 'rem-pq',
        status: 'completed',
        totalRequests: 1,
        completedRequests: 1,
        failedRequests: 0,
      }),
      getResults: vi.fn().mockResolvedValue([
        { customId: 's-pq-only__prompt_quality', content: VALID_PQ_JSON, inputTokens: 30, outputTokens: 15, error: null },
      ]),
      cancel: vi.fn(),
    };

    const sub = await submitBatchJobs(mockClient, {
      model: 'mistral-small-latest',
      promptQualityMissing: true,
      passes: ['prompt_quality'],
      period: '30d',
    });
    expect(sub.batches).toHaveLength(1);

    const collected = await collectBatchResults(sub.batches[0].batchId, mockClient);
    expect(collected.collected).toBe(true);
    expect(collected.completedSessions).toEqual(['s-pq-only']);

    const insights = testDb
      .prepare('SELECT id, type FROM insights WHERE session_id = ? ORDER BY type ASC')
      .all('s-pq-only') as Array<{ id: string; type: string }>;
    expect(insights.map(r => r.type)).toEqual(['prompt_quality', 'summary']);
    expect(insights.find(r => r.type === 'summary')?.id).toBe('sum-1');
  });

  it('uses smaller default byte cap for openrouter than mistral', () => {
    expect(DEFAULT_MAX_BYTES_PER_BATCH_BY_PROVIDER.openrouter).toBe(2 * 1024 * 1024);
    expect(DEFAULT_MAX_BYTES_PER_BATCH_BY_PROVIDER.mistral).toBe(15 * 1024 * 1024);
  });
});
