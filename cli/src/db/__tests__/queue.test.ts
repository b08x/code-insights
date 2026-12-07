import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../migrate.js';

let testDb: Database.Database;

vi.mock('../client.js', () => ({
  getDb: () => testDb,
}));

import { enqueue, claimNext, resetStale, markCompleted, markFailed } from '../queue.js';
import { createBatchJob, linkQueueItemsToBatch } from '../batch.js';

function seedSession(db: Database.Database, sessionId: string) {
  db.exec(`
    INSERT OR IGNORE INTO projects (id, name, path, last_activity)
    VALUES ('p1', 'test-project', '/tmp/test', datetime('now'));

    INSERT OR IGNORE INTO sessions (id, project_id, project_name, project_path, started_at, ended_at)
    VALUES ('${sessionId}', 'p1', 'test-project', '/tmp/test', datetime('now'), datetime('now'));
  `);
}

describe('analysis_queue batch coordination', () => {
  beforeEach(() => {
    testDb = new Database(':memory:');
    testDb.pragma('foreign_keys = ON');
    runMigrations(testDb);
  });

  afterEach(() => {
    testDb.close();
  });

  it('claimNext() skips items linked to a batch job', () => {
    seedSession(testDb, 's-batched');
    seedSession(testDb, 's-pending');
    enqueue('s-batched');
    enqueue('s-pending');

    createBatchJob({
      id: 'batch-1',
      provider: 'mistral',
      model: 'mistral-small-latest',
      totalRequests: 1,
    });
    linkQueueItemsToBatch(['s-batched'], 'batch-1');

    // Even if status were somehow 'pending' with a batch_id set, claimNext must skip it.
    testDb.prepare("UPDATE analysis_queue SET status = 'pending' WHERE session_id = 's-batched'").run();

    const claimed = claimNext();
    expect(claimed?.session_id).toBe('s-pending');
    expect(claimNext()).toBeNull();
  });

  it('resetStale() never resets in-flight batched items', () => {
    seedSession(testDb, 's-batched');
    seedSession(testDb, 's-stale');
    enqueue('s-batched');
    enqueue('s-stale');

    createBatchJob({
      id: 'batch-1',
      provider: 'mistral',
      model: 'mistral-small-latest',
      totalRequests: 1,
    });
    linkQueueItemsToBatch(['s-batched'], 'batch-1');

    // Backdate started_at by 1 hour for both rows; simulate s-batched having 'processing' + batch_id
    testDb.exec(`
      UPDATE analysis_queue
      SET status = 'processing', started_at = datetime('now', '-60 minutes')
      WHERE session_id IN ('s-batched', 's-stale')
    `);

    const resetCount = resetStale();
    expect(resetCount).toBe(1);

    const batchedRow = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's-batched'")
      .get() as { status: string; batch_id: string | null };
    expect(batchedRow.status).toBe('processing');
    expect(batchedRow.batch_id).toBe('batch-1');

    const staleRow = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's-stale'")
      .get() as { status: string; batch_id: string | null };
    expect(staleRow.status).toBe('pending');
    expect(staleRow.batch_id).toBeNull();
  });

  it('markCompleted and markFailed clear batch_id', () => {
    seedSession(testDb, 's1');
    seedSession(testDb, 's2');
    enqueue('s1');
    enqueue('s2');

    createBatchJob({
      id: 'batch-1',
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      totalRequests: 2,
    });
    linkQueueItemsToBatch(['s1', 's2'], 'batch-1');

    markCompleted('s1');
    const row1 = testDb
      .prepare("SELECT status, batch_id FROM analysis_queue WHERE session_id = 's1'")
      .get() as { status: string; batch_id: string | null };
    expect(row1.status).toBe('completed');
    expect(row1.batch_id).toBeNull();

    markFailed('s2', 'parse error');
    const row2 = testDb
      .prepare("SELECT status, batch_id, attempt_count FROM analysis_queue WHERE session_id = 's2'")
      .get() as { status: string; batch_id: string | null; attempt_count: number };
    expect(row2.status).toBe('pending');
    expect(row2.batch_id).toBeNull();
    expect(row2.attempt_count).toBe(1);
  });
});
