/**
 * batch_jobs and batch_items CRUD operations for asynchronous batch analysis.
 *
 * Coordinates with analysis_queue via batch_id and 'batched' status so
 * background queue workers never claim or reset in-flight batched sessions.
 */

import { getDb } from './client.js';

export type BatchJobDbStatus =
  | 'pending'
  | 'validating'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type BatchPassType = 'session' | 'prompt_quality' | 'session_chunk' | 'session_reduce';

export type BatchJobPhase = 'single' | 'map' | 'reduce';

export interface BatchJobRow {
  id: string;
  provider: string;
  model: string;
  remote_job_id: string | null;
  status: BatchJobDbStatus;
  phase: BatchJobPhase;
  parent_batch_id: string | null;
  total_requests: number;
  completed_requests: number;
  failed_requests: number;
  estimated_cost_usd: number | null;
  actual_cost_usd: number | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BatchItemRow {
  custom_id: string;
  batch_id: string;
  session_id: string;
  pass: BatchPassType;
  chunk_index: number | null;
  total_chunks: number | null;
  result_json: string | null;
  prompt_version_id: string | null;
  student_identity: string | null;
  status: 'pending' | 'completed' | 'failed';
  error_message: string | null;
}

export interface CreateBatchJobInput {
  id: string;
  provider: string;
  model: string;
  remoteJobId?: string | null;
  status?: BatchJobDbStatus;
  phase?: BatchJobPhase;
  parentBatchId?: string | null;
  totalRequests: number;
  estimatedCostUsd?: number | null;
}

export interface AddBatchItemInput {
  customId: string;
  batchId: string;
  sessionId: string;
  pass: BatchPassType;
  chunkIndex?: number | null;
  totalChunks?: number | null;
  promptVersionId?: string | null;
  studentIdentity?: string | null;
  status?: 'pending' | 'completed' | 'failed';
}

export interface UpdateBatchJobStatusInput {
  remoteJobId?: string | null;
  status?: BatchJobDbStatus;
  completedRequests?: number;
  failedRequests?: number;
  actualCostUsd?: number | null;
  errorMessage?: string | null;
  completedAt?: string | null;
}

/**
 * Create a new batch_jobs record and return the inserted row.
 */
export function createBatchJob(input: CreateBatchJobInput): BatchJobRow {
  const db = getDb();
  db.prepare(
    `INSERT INTO batch_jobs (
       id, provider, model, remote_job_id, status, phase, parent_batch_id,
       total_requests, estimated_cost_usd
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.provider,
    input.model,
    input.remoteJobId ?? null,
    input.status ?? 'pending',
    input.phase ?? 'single',
    input.parentBatchId ?? null,
    input.totalRequests,
    input.estimatedCostUsd ?? null
  );

  return getBatchJob(input.id)!;
}

/**
 * Bulk-insert batch_items rows in a single transaction.
 */
export function addBatchItems(items: AddBatchItemInput[]): void {
  if (items.length === 0) return;
  const db = getDb();
  const insert = db.prepare(
    `INSERT OR REPLACE INTO batch_items (
       custom_id, batch_id, session_id, pass, chunk_index, total_chunks,
       result_json, prompt_version_id, student_identity, status, error_message
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`
  );

  const tx = db.transaction((rows: AddBatchItemInput[]) => {
    for (const row of rows) {
      insert.run(
        row.customId,
        row.batchId,
        row.sessionId,
        row.pass,
        row.chunkIndex ?? null,
        row.totalChunks ?? null,
        row.promptVersionId ?? null,
        row.studentIdentity ?? null,
        row.status ?? 'pending'
      );
    }
  });

  tx(items);
}

/**
 * Link queued sessions to a batch job so claimNext() and resetStale() skip them.
 * Only updates existing rows in analysis_queue.
 */
export function linkQueueItemsToBatch(sessionIds: string[], batchId: string): number {
  if (sessionIds.length === 0) return 0;
  const db = getDb();
  const uniqueIds = Array.from(new Set(sessionIds));
  const update = db.prepare(
    `UPDATE analysis_queue
     SET status = 'batched', batch_id = ?, started_at = datetime('now')
     WHERE session_id = ?`
  );

  let changes = 0;
  const tx = db.transaction((ids: string[]) => {
    for (const sessionId of ids) {
      const res = update.run(batchId, sessionId);
      changes += res.changes;
    }
  });
  tx(uniqueIds);
  return changes;
}

/**
 * Update status, progress counts, remote job ID, or cost on a batch_jobs row.
 */
export function updateBatchJobStatus(batchId: string, updates: UpdateBatchJobStatusInput): void {
  const db = getDb();
  const sets: string[] = [`updated_at = datetime('now')`];
  const params: unknown[] = [];

  if (updates.remoteJobId !== undefined) {
    sets.push('remote_job_id = ?');
    params.push(updates.remoteJobId);
  }
  if (updates.status !== undefined) {
    sets.push('status = ?');
    params.push(updates.status);
  }
  if (updates.completedRequests !== undefined) {
    sets.push('completed_requests = ?');
    params.push(updates.completedRequests);
  }
  if (updates.failedRequests !== undefined) {
    sets.push('failed_requests = ?');
    params.push(updates.failedRequests);
  }
  if (updates.actualCostUsd !== undefined) {
    sets.push('actual_cost_usd = ?');
    params.push(updates.actualCostUsd);
  }
  if (updates.errorMessage !== undefined) {
    sets.push('error_message = ?');
    params.push(updates.errorMessage);
  }
  if (updates.completedAt !== undefined) {
    sets.push('completed_at = ?');
    params.push(updates.completedAt);
  }

  params.push(batchId);
  db.prepare(`UPDATE batch_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/**
 * Fetch a single batch job by local ID.
 */
export function getBatchJob(batchId: string): BatchJobRow | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(batchId) as BatchJobRow | undefined;
  return row ?? null;
}

/**
 * List batch jobs ordered newest first.
 */
export function listBatchJobs(options?: { status?: BatchJobDbStatus; limit?: number }): BatchJobRow[] {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = options?.limit ? `LIMIT ${Math.max(1, Math.floor(options.limit))}` : '';

  return db
    .prepare(`SELECT * FROM batch_jobs ${where} ORDER BY created_at DESC ${limit}`)
    .all(...params) as BatchJobRow[];
}

/**
 * Fetch all batch_items belonging to a batch job.
 */
export function getBatchItems(batchId: string): BatchItemRow[] {
  const db = getDb();
  return db
    .prepare('SELECT * FROM batch_items WHERE batch_id = ? ORDER BY rowid ASC')
    .all(batchId) as BatchItemRow[];
}

/**
 * Update the terminal status of a single batch item.
 */
export function markBatchItemResult(
  customId: string,
  status: 'completed' | 'failed',
  errorMessage?: string | null,
  resultJson?: string | null
): void {
  const db = getDb();
  db.prepare(
    `UPDATE batch_items
     SET status = ?, error_message = ?, result_json = COALESCE(?, result_json)
     WHERE custom_id = ?`
  ).run(status, errorMessage ?? null, resultJson ?? null, customId);
}

/**
 * Release all analysis_queue items linked to a batch job back to 'pending'
 * (used when cancelling a batch or recovering from submission failure).
 */
export function releaseBatchQueueItems(batchId: string): number {
  const db = getDb();
  const res = db.prepare(
    `UPDATE analysis_queue
     SET status = 'pending', batch_id = NULL, started_at = NULL
     WHERE batch_id = ?`
  ).run(batchId);
  return res.changes;
}
