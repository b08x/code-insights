import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../db/migrate.js';

let testDb: Database.Database;
let mockSavedConfig: Record<string, any> = {};

vi.mock('../../db/client.js', () => ({
  getDb: () => testDb,
}));

vi.mock('../../utils/config.js', () => ({
  loadConfig: () => mockSavedConfig,
  saveConfig: (cfg: Record<string, any>) => {
    mockSavedConfig = cfg;
  },
}));

import {
  batchConfigCommand,
  batchSubmitCommand,
  batchStatusCommand,
  batchCollectCommand,
  batchCancelCommand,
  resolveBatchProviderAndModel,
} from '../batch.js';
import { queueProcessCommand } from '../queue.js';
import { getBatchJob } from '../../db/batch.js';
import { enqueue, getQueueStatus } from '../../db/queue.js';
import type { BatchClient } from '../../llm/batch/types.js';

function seedSession(db: Database.Database, sessionId: string) {
  db.exec(`
    INSERT OR IGNORE INTO projects (id, name, path, last_activity)
    VALUES ('p1', 'test-project', '/tmp/test', datetime('now'));

    INSERT OR IGNORE INTO sessions (id, project_id, project_name, project_path, started_at, ended_at, message_count)
    VALUES ('${sessionId}', 'p1', 'test-project', '/tmp/test', datetime('now'), datetime('now'), 3);

    INSERT OR IGNORE INTO messages (id, session_id, type, content, timestamp) VALUES
      ('${sessionId}-m1', '${sessionId}', 'user', 'Prompt 1', '2026-12-07T10:00:00Z'),
      ('${sessionId}-m2', '${sessionId}', 'assistant', 'Reply 1', '2026-12-07T10:01:00Z'),
      ('${sessionId}-m3', '${sessionId}', 'user', 'Prompt 2', '2026-12-07T10:02:00Z');
  `);
}

const VALID_SESSION_JSON = JSON.stringify({
  summary: { title: 'CLI Batch Title', content: 'Summary content', bullets: [] },
  decisions: [],
  learnings: [],
  friction_and_bugs: [],
});

const VALID_PQ_JSON = JSON.stringify({
  efficiency_score: 85,
  message_overhead: 'low',
  findings: [],
  takeaways: [],
});

describe('CLI batch commands', () => {
  beforeEach(() => {
    mockSavedConfig = {};
    testDb = new Database(':memory:');
    testDb.pragma('foreign_keys = ON');
    runMigrations(testDb);
  });

  afterEach(() => {
    testDb.close();
    vi.restoreAllMocks();
  });

  it('batchSubmitCommand submits async and batchCollectCommand collects later', async () => {
    seedSession(testDb, 's1');
    enqueue('s1');

    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'rem-1', status: 'pending' }),
      getStatus: vi.fn().mockResolvedValue({
        remoteJobId: 'rem-1',
        status: 'completed',
        totalRequests: 2,
        completedRequests: 2,
        failedRequests: 0,
      }),
      getResults: vi.fn().mockResolvedValue([
        { customId: 's1__session', content: VALID_SESSION_JSON, inputTokens: 50, outputTokens: 25, error: null },
        { customId: 's1__prompt_quality', content: VALID_PQ_JSON, inputTokens: 40, outputTokens: 20, error: null },
      ]),
      cancel: vi.fn(),
    };

    const batches = await batchSubmitCommand({
      provider: 'mistral',
      model: 'mistral-small-latest',
      quiet: true,
      client: mockClient,
    });

    expect(batches).toHaveLength(1);
    const batchId = batches[0].batchId;
    expect(getQueueStatus().batched).toBe(1);

    const statusJob = await batchStatusCommand(batchId, { quiet: true, client: mockClient });
    expect((statusJob as any)?.status).toBe('completed');

    const collected = await batchCollectCommand(batchId, { quiet: true, client: mockClient });
    expect(collected).toHaveLength(1);
    expect(collected[0].collected).toBe(true);
    expect(collected[0].completedSessions).toEqual(['s1']);
    expect(getQueueStatus().completed).toBe(1);
  });

  it('batchSubmitCommand with --wait handles SIGINT gracefully without cancelling remote job', async () => {
    seedSession(testDb, 's1');
    enqueue('s1');

    const mockClient: BatchClient = {
      provider: 'openrouter',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'or-rem-1', status: 'in_progress' }),
      getStatus: vi.fn().mockImplementation(async () => {
        // Trigger SIGINT while polling
        process.emit('SIGINT', 'SIGINT');
        return {
          remoteJobId: 'or-rem-1',
          status: 'in_progress',
          totalRequests: 2,
          completedRequests: 0,
          failedRequests: 0,
        };
      }),
      getResults: vi.fn(),
      cancel: vi.fn(),
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const batches = await batchSubmitCommand({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      wait: true,
      pollInterval: 10,
      quiet: false,
      client: mockClient,
    });

    expect(batches).toHaveLength(1);
    expect(mockClient.cancel).not.toHaveBeenCalled();
    const job = getBatchJob(batches[0].batchId);
    expect(job?.status).toBe('in_progress');

    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain(`code-insights batch collect ${batches[0].batchId}`);
  });

  it('batchCancelCommand cancels remote job, marks cancelled, and releases queue items', async () => {
    seedSession(testDb, 's1');
    enqueue('s1');

    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'rem-cancel', status: 'in_progress' }),
      getStatus: vi.fn(),
      getResults: vi.fn(),
      cancel: vi.fn().mockResolvedValue({
        remoteJobId: 'rem-cancel',
        status: 'cancelled',
        totalRequests: 2,
        completedRequests: 0,
        failedRequests: 0,
      }),
    };

    const batches = await batchSubmitCommand({
      provider: 'mistral',
      model: 'mistral-small-latest',
      quiet: true,
      client: mockClient,
    });
    const batchId = batches[0].batchId;
    expect(getQueueStatus().batched).toBe(1);

    const cancelled = await batchCancelCommand(batchId, { quiet: true, client: mockClient });
    expect(cancelled.remoteCancelled).toBe(true);
    expect(cancelled.releasedSessions).toBe(1);
    expect(getBatchJob(batchId)?.status).toBe('cancelled');
    expect(getQueueStatus().pending).toBe(1);
    expect(getQueueStatus().batched).toBe(0);
  });

  it('queueProcessCommand --batch delegates to batchSubmitCommand', async () => {
    seedSession(testDb, 's1');
    enqueue('s1');

    // Without API key in env, calling queueProcessCommand --batch should fail with missing API key error
    // rather than running native queue worker
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as any);

    await expect(
      queueProcessCommand({
        batch: true,
        provider: 'mistral',
        model: 'mistral-small-latest',
        quiet: true,
      })
    ).rejects.toThrow('process.exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    // Item remains pending in queue
    expect(getQueueStatus().pending).toBe(1);
  });

  it('batchSubmitCommand hints --unanalyzed when analysis_queue has no pending items', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const mockClient: BatchClient = {
      provider: 'mistral',
      maxRequestsPerBatch: 100,
      submit: vi.fn(),
      getStatus: vi.fn(),
      getResults: vi.fn(),
      cancel: vi.fn(),
    };

    const batches = await batchSubmitCommand({
      provider: 'mistral',
      model: 'mistral-small-latest',
      client: mockClient,
    });

    expect(batches).toEqual([]);
    const logged = logSpy.mock.calls.flat().join('\n');
    expect(logged).toContain('--unanalyzed');
  });

  it('batchSubmitCommand --wait retries transient 404 on first poll before succeeding', async () => {
    seedSession(testDb, 's1');
    enqueue('s1');

    let statusCalls = 0;
    const mockClient: BatchClient = {
      provider: 'openrouter',
      maxRequestsPerBatch: 100,
      submit: vi.fn().mockResolvedValue({ remoteJobId: 'or-rem-404', status: 'validating' }),
      getStatus: vi.fn().mockImplementation(async () => {
        statusCalls++;
        if (statusCalls === 1) {
          throw new Error('Batch job or-rem-404 not found.');
        }
        return {
          remoteJobId: 'or-rem-404',
          status: 'completed' as const,
          totalRequests: 2,
          completedRequests: 2,
          failedRequests: 0,
        };
      }),
      getResults: vi.fn().mockResolvedValue([
        { customId: 's1__session', content: VALID_SESSION_JSON, inputTokens: 50, outputTokens: 25, error: null },
        { customId: 's1__prompt_quality', content: VALID_PQ_JSON, inputTokens: 40, outputTokens: 20, error: null },
      ]),
      cancel: vi.fn(),
    };

    const batches = await batchSubmitCommand({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      wait: true,
      pollInterval: 1,
      quiet: true,
      client: mockClient,
    });

    expect(batches).toHaveLength(1);
    expect(statusCalls).toBe(2);
    expect(getQueueStatus().completed).toBe(1);
  });

  it('batchConfigCommand saves tunable batch parameters and resolveBatchProviderAndModel reads them', async () => {
    const saved = await batchConfigCommand({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash:batch',
      temperature: 0.35,
      reasoningEffort: 'medium',
      maxTokens: 4096,
      pollInterval: 20,
      quiet: true,
    });

    expect(saved).toEqual({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash:batch',
      temperature: 0.35,
      reasoningEffort: 'medium',
      maxTokens: 4096,
      pollInterval: 20,
    });

    expect(resolveBatchProviderAndModel({})).toEqual({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash:batch',
    });

    const shown = await batchConfigCommand({ show: true, quiet: true });
    expect(shown).toEqual(saved);
  });
});
