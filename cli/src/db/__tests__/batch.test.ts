import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../migrate.js';
import { CURRENT_SCHEMA_VERSION } from '../schema.js';

let testDb: Database.Database;

vi.mock('../client.js', () => ({
  getDb: () => testDb,
}));

import {
  createBatchJob,
  addBatchItems,
  linkQueueItemsToBatch,
  updateBatchJobStatus,
  getBatchJob,
  listBatchJobs,
  getBatchItems,
  markBatchItemResult,
  releaseBatchQueueItems,
} from '../batch.js';
import { enqueue, getQueueStatus } from '../queue.js';

function seedSession(db: Database.Database, sessionId: string) {
  db.exec(`
    INSERT OR IGNORE INTO projects (id, name, path, last_activity)
    VALUES ('p1', 'test-project', '/tmp/test', datetime('now'));

    INSERT OR IGNORE INTO sessions (id, project_id, project_name, project_path, started_at, ended_at)
    VALUES ('${sessionId}', 'p1', 'test-project', '/tmp/test', datetime('now'), datetime('now'));
  `);
}

describe('Batch DB layer & V19 migration', () => {
  beforeEach(() => {
    testDb = new Database(':memory:');
    testDb.pragma('foreign_keys = ON');
    runMigrations(testDb);
  });

  afterEach(() => {
    testDb.close();
  });

  it('CURRENT_SCHEMA_VERSION is 20 and migration creates batch_jobs, batch_items, and analysis_queue.batch_id', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(20);

    const tables = testDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('batch_jobs', 'batch_items')")
      .all() as Array<{ name: string }>;
    expect(tables.map(t => t.name).sort()).toEqual(['batch_items', 'batch_jobs']);

    const queueCols = testDb.prepare('PRAGMA table_info(analysis_queue)').all() as Array<{ name: string }>;
    expect(queueCols.some(c => c.name === 'batch_id')).toBe(true);
  });

  it('creates, updates, retrieves, and lists batch jobs', () => {
    const job = createBatchJob({
      id: 'batch-1',
      provider: 'mistral',
      model: 'mistral-small-latest',
      remoteJobId: 'remote-123',
      status: 'in_progress',
      totalRequests: 4,
      estimatedCostUsd: 0.012,
    });

    expect(job.id).toBe('batch-1');
    expect(job.provider).toBe('mistral');
    expect(job.remote_job_id).toBe('remote-123');
    expect(job.status).toBe('in_progress');
    expect(job.total_requests).toBe(4);
    expect(job.estimated_cost_usd).toBeCloseTo(0.012);

    updateBatchJobStatus('batch-1', {
      status: 'completed',
      completedRequests: 3,
      failedRequests: 1,
      actualCostUsd: 0.01,
      completedAt: '2026-12-07T18:00:00Z',
    });

    const updated = getBatchJob('batch-1');
    expect(updated?.status).toBe('completed');
    expect(updated?.completed_requests).toBe(3);
    expect(updated?.failed_requests).toBe(1);
    expect(updated?.actual_cost_usd).toBeCloseTo(0.01);
    expect(updated?.completed_at).toBe('2026-12-07T18:00:00Z');

    createBatchJob({
      id: 'batch-2',
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      status: 'pending',
      totalRequests: 2,
    });

    expect(listBatchJobs()).toHaveLength(2);
    expect(listBatchJobs({ status: 'completed' })).toHaveLength(1);
    expect(listBatchJobs({ limit: 1 })).toHaveLength(1);
  });

  it('adds batch items, updates item results, and releases queue items', () => {
    seedSession(testDb, 's1');
    seedSession(testDb, 's2');
    enqueue('s1');
    enqueue('s2');

    createBatchJob({
      id: 'batch-1',
      provider: 'mistral',
      model: 'mistral-small-latest',
      totalRequests: 2,
    });

    addBatchItems([
      {
        customId: 's1:session',
        batchId: 'batch-1',
        sessionId: 's1',
        pass: 'session',
        promptVersionId: 'pv-1',
        studentIdentity: 'mistral|mistral-small-latest|default',
      },
      {
        customId: 's2:prompt_quality',
        batchId: 'batch-1',
        sessionId: 's2',
        pass: 'prompt_quality',
      },
    ]);

    const items = getBatchItems('batch-1');
    expect(items).toHaveLength(2);
    expect(items[0].custom_id).toBe('s1:session');
    expect(items[0].prompt_version_id).toBe('pv-1');
    expect(items[0].status).toBe('pending');

    markBatchItemResult('s1:session', 'completed');
    markBatchItemResult('s2:prompt_quality', 'failed', 'Rate limit');

    const updatedItems = getBatchItems('batch-1');
    expect(updatedItems[0].status).toBe('completed');
    expect(updatedItems[1].status).toBe('failed');
    expect(updatedItems[1].error_message).toBe('Rate limit');

    const linked = linkQueueItemsToBatch(['s1', 's2'], 'batch-1');
    expect(linked).toBe(2);
    expect(getQueueStatus().batched).toBe(2);
    expect(getQueueStatus().pending).toBe(0);

    const released = releaseBatchQueueItems('batch-1');
    expect(released).toBe(2);
    expect(getQueueStatus().batched).toBe(0);
    expect(getQueueStatus().pending).toBe(2);
  });

  it('heals a database where schema_version >= 19 was recorded with legacy batch_jobs and missing batch_id', () => {
    const legacyDb = new Database(':memory:');
    legacyDb.pragma('foreign_keys = ON');
    runMigrations(legacyDb);

    // Simulate pre-existing V20 DB with legacy batch_jobs (job_id PK) and no batch_items / batch_id
    legacyDb.exec(`
      DROP TABLE batch_items;
      DROP TABLE batch_jobs;
      CREATE TABLE batch_jobs (
        job_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL
      );
      DROP INDEX idx_analysis_queue_batch_id;
      ALTER TABLE analysis_queue DROP COLUMN batch_id;
      INSERT OR IGNORE INTO schema_version (version) VALUES (20);
    `);

    const res = runMigrations(legacyDb);
    expect(res.v19Applied).toBe(false);

    const jobCols = legacyDb.prepare('PRAGMA table_info(batch_jobs)').all() as Array<{ name: string }>;
    expect(jobCols.some(c => c.name === 'id')).toBe(true);
    expect(jobCols.some(c => c.name === 'remote_job_id')).toBe(true);

    const queueCols = legacyDb.prepare('PRAGMA table_info(analysis_queue)').all() as Array<{ name: string }>;
    expect(queueCols.some(c => c.name === 'batch_id')).toBe(true);

    const itemsTable = legacyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'batch_items'")
      .get();
    expect(itemsTable).toBeDefined();

    legacyDb.close();
  });
});
