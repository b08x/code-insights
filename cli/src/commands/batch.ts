import chalk from 'chalk';
import { Command } from 'commander';
import {
  collectBatchResults,
  submitBatchJobs,
  type CollectBatchResult,
  type SubmittedBatchSummary,
} from '../analysis/batch-runner.js';
import {
  getBatchItems,
  getBatchJob,
  listBatchJobs,
  releaseBatchQueueItems,
  updateBatchJobStatus,
  type BatchJobRow,
} from '../db/batch.js';
import { createBatchClient, isTerminalBatchStatus, type BatchClient, type BatchProvider } from '../llm/batch/index.js';
import { loadLLMConfig } from '../llm/client.js';

const DEFAULT_BATCH_MODELS: Record<BatchProvider, string> = {
  mistral: 'mistral-small-latest',
  openrouter: 'openai/gpt-4o-mini',
};

export interface BatchSubmitOptions {
  provider?: string;
  model?: string;
  wait?: boolean;
  pollInterval?: number;
  unanalyzed?: boolean;
  project?: string;
  limit?: number;
  quiet?: boolean;
  client?: BatchClient;
}

export interface BatchCollectOptions {
  wait?: boolean;
  pollInterval?: number;
  quiet?: boolean;
  client?: BatchClient;
}

export function resolveBatchProviderAndModel(opts: { provider?: string; model?: string }): {
  provider: BatchProvider;
  model: string;
} {
  const llm = loadLLMConfig();
  const rawProvider = opts.provider ?? (llm?.provider === 'mistral' || llm?.provider === 'openrouter' ? llm.provider : undefined);

  if (rawProvider !== 'mistral' && rawProvider !== 'openrouter') {
    throw new Error(
      `Batch processing supports 'mistral' or 'openrouter'. Specify --provider mistral|openrouter.`
    );
  }

  const model =
    opts.model ??
    (llm?.provider === rawProvider && llm.model ? llm.model : DEFAULT_BATCH_MODELS[rawProvider]);

  return { provider: rawProvider, model };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitAndCollectBatches(
  batches: Array<{ batchId: string; client: BatchClient }>,
  pollIntervalSeconds: number,
  quiet: boolean
): Promise<{ results: CollectBatchResult[]; interrupted: boolean }> {
  const controller = new AbortController();
  let interrupted = false;

  const onSigInt = () => {
    interrupted = true;
    controller.abort();
  };

  process.once('SIGINT', onSigInt);

  const pending = new Set(batches.map(b => b.batchId));
  const clientById = new Map(batches.map(b => [b.batchId, b.client]));
  const transientErrors = new Map<string, number>();
  const results: CollectBatchResult[] = [];

  try {
    // Brief initial grace delay so async 202 batch endpoints (e.g. OpenRouter) finish indexing
    const initialDelayMs = Math.min(2000, Math.max(1, pollIntervalSeconds) * 1000);
    await sleepWithAbort(initialDelayMs, controller.signal);

    while (pending.size > 0 && !interrupted) {
      for (const batchId of Array.from(pending)) {
        if (interrupted) break;
        const client = clientById.get(batchId)!;
        let res: CollectBatchResult;
        try {
          res = await collectBatchResults(batchId, client);
          transientErrors.delete(batchId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const count = (transientErrors.get(batchId) ?? 0) + 1;
          transientErrors.set(batchId, count);
          const isTransient = /not found|404|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);
          if (isTransient && count <= 5) {
            if (!quiet) {
              console.log(
                chalk.dim(`[Code Insights] Waiting for batch ${batchId} (${msg}; retry ${count}/5)...`)
              );
            }
            continue;
          }
          throw err;
        }
        if (res.collected || isTerminalBatchStatus(res.status)) {
          pending.delete(batchId);
          results.push(res);
          if (res.reduceBatchIds.length > 0) {
            for (const reduceId of res.reduceBatchIds) {
              pending.add(reduceId);
              clientById.set(reduceId, client);
            }
          }
          if (!quiet) {
            if (res.collected) {
              console.log(
                chalk.green(
                  `[Code Insights] Batch ${batchId} (${res.phase}) completed: ${res.completedSessions.length} session(s) succeeded, ${res.failedSessions.length} failed`
                )
              );
              for (const reduceId of res.reduceBatchIds) {
                console.log(
                  chalk.cyan(
                    `[Code Insights] Submitted Phase 2 reduce batch ${reduceId} for oversized session synthesis`
                  )
                );
              }
            } else {
              console.log(
                chalk.yellow(`[Code Insights] Batch ${batchId} ended with status '${res.status}'`)
              );
              if (res.errorMessage) {
                console.log(chalk.red(`[Code Insights] Error: ${res.errorMessage}`));
              }
            }
          }
        } else if (!quiet) {
          console.log(
            chalk.dim(
              `[Code Insights] Batch ${batchId}: ${res.status} (${res.completedRequests} completed, ${res.failedRequests} failed)`
            )
          );
        }
      }

      if (pending.size > 0 && !interrupted) {
        const ok = await sleepWithAbort(Math.max(1, pollIntervalSeconds) * 1000, controller.signal);
        if (!ok) break;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }

  if (interrupted && !quiet) {
    console.log(chalk.yellow('\n[Code Insights] Interrupted polling. Remote batch job(s) remain active:'));
    for (const batchId of pending) {
      console.log(chalk.white(`  code-insights batch collect ${batchId}`));
    }
  }

  return { results, interrupted };
}

export async function batchSubmitCommand(opts: BatchSubmitOptions = {}): Promise<SubmittedBatchSummary[]> {
  const { quiet = false, wait = false, pollInterval = 15 } = opts;
  const log = quiet ? () => {} : console.log.bind(console);

  const { provider, model } = opts.client
    ? {
        provider: opts.client.provider,
        model: opts.model ?? DEFAULT_BATCH_MODELS[opts.client.provider],
      }
    : resolveBatchProviderAndModel(opts);

  const client = opts.client ?? createBatchClient(provider);

  const submitted = await submitBatchJobs(client, {
    provider,
    model,
    unanalyzed: opts.unanalyzed,
    project: opts.project,
    limit: opts.limit,
    log: msg => log(chalk.yellow(`[Code Insights] ${msg}`)),
  });

  if (submitted.batches.length === 0) {
    if (quiet) {
      process.stdout.write(JSON.stringify(submitted) + '\n');
    } else if (!opts.unanalyzed && submitted.skippedOversized.length === 0) {
      log(chalk.dim('[Code Insights] No pending items in analysis_queue. Pass --unanalyzed to submit unanalyzed sessions.'));
    } else {
      log(chalk.dim('[Code Insights] No eligible sessions for batch submission.'));
    }
    return [];
  }

  if (!quiet) {
    for (const b of submitted.batches) {
      console.log(
        chalk.green(
          `[Code Insights] Submitted batch ${b.batchId} (${b.provider}/${b.model}, ${b.totalRequests} requests across ${b.sessionCount} session(s), est. $${b.estimatedCostUsd.toFixed(4)})`
        )
      );
      console.log(chalk.dim(`  Remote ID: ${b.remoteJobId}`));
      if (!wait) {
        console.log(chalk.dim(`  Collect later: code-insights batch collect ${b.batchId}`));
      }
    }
  }

  if (wait) {
    await waitAndCollectBatches(
      submitted.batches.map(b => ({ batchId: b.batchId, client })),
      pollInterval,
      quiet
    );
  } else if (quiet) {
    process.stdout.write(JSON.stringify(submitted) + '\n');
  }

  return submitted.batches;
}

export async function batchStatusCommand(
  batchId?: string,
  opts: { quiet?: boolean; client?: BatchClient } = {}
): Promise<BatchJobRow | BatchJobRow[] | null> {
  const { quiet = false } = opts;

  if (batchId) {
    let job = getBatchJob(batchId);
    if (!job) {
      if (!quiet) {
        console.error(chalk.red(`[Code Insights] Batch job '${batchId}' not found.`));
      }
      return null;
    }

    if (!isTerminalBatchStatus(job.status) && job.remote_job_id) {
      try {
        const client =
          opts.client ?? createBatchClient(job.provider as BatchProvider);
        const remote = await client.getStatus(job.remote_job_id);
        updateBatchJobStatus(batchId, {
          status: remote.status,
          completedRequests: remote.completedRequests,
          failedRequests: remote.failedRequests,
          errorMessage: remote.errorMessage ?? null,
          actualCostUsd: remote.actualCostUsd ?? job.actual_cost_usd,
        });
        job = getBatchJob(batchId)!;
      } catch {
        // Fall back to local DB status if remote refresh fails
      }
    }

    const items = getBatchItems(batchId);
    if (quiet) {
      process.stdout.write(JSON.stringify({ job, items }) + '\n');
    } else {
      console.log(chalk.cyan(`\n  Batch Job ${job.id}\n`));
      console.log(chalk.white(`  Provider / Model: ${job.provider} / ${job.model}`));
      console.log(chalk.white(`  Remote Job ID:    ${job.remote_job_id ?? 'N/A'}`));
      console.log(chalk.white(`  Status:           ${job.status}`));
      console.log(
        chalk.white(
          `  Requests:         ${job.completed_requests}/${job.total_requests} completed (${job.failed_requests} failed)`
        )
      );
      if (job.estimated_cost_usd !== null) {
        console.log(chalk.white(`  Est. Cost:        $${job.estimated_cost_usd.toFixed(6)}`));
      }
      if (job.actual_cost_usd !== null) {
        console.log(chalk.white(`  Actual Cost:      $${job.actual_cost_usd.toFixed(6)}`));
      }
      if (job.error_message) {
        console.log(chalk.red(`  Error:            ${job.error_message}`));
      }
      console.log('');
    }
    return job;
  }

  const jobs = listBatchJobs({ limit: 20 });
  if (quiet) {
    process.stdout.write(JSON.stringify({ jobs }) + '\n');
    return jobs;
  }

  if (jobs.length === 0) {
    console.log(chalk.dim('[Code Insights] No batch jobs found.'));
    return jobs;
  }

  console.log(chalk.cyan('\n  Batch Jobs\n'));
  for (const job of jobs) {
    console.log(
      `  ${job.status.padEnd(12)} ${chalk.dim(job.id)}  ${job.provider}/${job.model}  ` +
        `${job.completed_requests}/${job.total_requests}`
    );
  }
  console.log('');
  return jobs;
}

export async function batchCollectCommand(
  batchId?: string,
  opts: BatchCollectOptions = {}
): Promise<CollectBatchResult[]> {
  const { quiet = false, wait = false, pollInterval = 15 } = opts;

  const targetJobs: BatchJobRow[] = batchId
    ? (() => {
        const j = getBatchJob(batchId);
        if (!j) throw new Error(`Batch job '${batchId}' not found.`);
        return [j];
      })()
    : listBatchJobs().filter(j => !isTerminalBatchStatus(j.status));

  if (targetJobs.length === 0) {
    if (!quiet) {
      console.log(chalk.dim('[Code Insights] No pending batch jobs to collect.'));
    }
    return [];
  }

  if (wait) {
    const { results } = await waitAndCollectBatches(
      targetJobs.map(j => ({
        batchId: j.id,
        client: opts.client ?? createBatchClient(j.provider as BatchProvider),
      })),
      pollInterval,
      quiet
    );
    if (quiet) {
      process.stdout.write(JSON.stringify({ results }) + '\n');
    }
    return results;
  }

  const results: CollectBatchResult[] = [];
  for (const job of targetJobs) {
    const client = opts.client ?? createBatchClient(job.provider as BatchProvider);
    const res = await collectBatchResults(job.id, client);
    results.push(res);
    if (!quiet) {
      if (res.collected) {
        console.log(
          chalk.green(
            `[Code Insights] Collected batch ${job.id} (${res.phase}): ${res.completedSessions.length} session(s) completed, ${res.failedSessions.length} failed`
          )
        );
        for (const reduceId of res.reduceBatchIds) {
          console.log(
            chalk.cyan(
              `[Code Insights] Submitted Phase 2 reduce batch ${reduceId}. Collect with: code-insights batch collect ${reduceId}`
            )
          );
        }
      } else {
        console.log(
          chalk.yellow(
            `[Code Insights] Batch ${job.id} is '${res.status}' (${res.completedRequests} completed, ${res.failedRequests} failed)`
          )
        );
      }
    }
  }

  if (quiet) {
    process.stdout.write(JSON.stringify({ results }) + '\n');
  }
  return results;
}

export async function batchCancelCommand(
  batchId: string,
  opts: { quiet?: boolean; client?: BatchClient } = {}
): Promise<{ batchId: string; releasedSessions: number; remoteCancelled: boolean }> {
  const { quiet = false } = opts;
  const job = getBatchJob(batchId);
  if (!job) {
    throw new Error(`Batch job '${batchId}' not found.`);
  }

  let remoteCancelled = false;
  if (job.remote_job_id) {
    try {
      const client = opts.client ?? createBatchClient(job.provider as BatchProvider);
      await client.cancel(job.remote_job_id);
      remoteCancelled = true;
    } catch (err) {
      if (!quiet) {
        console.warn(
          chalk.yellow(
            `[Code Insights] Remote cancel warning for ${job.provider} (${job.remote_job_id}): ${err instanceof Error ? err.message : String(err)}. Releasing local queue items anyway.`
          )
        );
      }
    }
  }

  updateBatchJobStatus(batchId, {
    status: 'cancelled',
    completedAt: new Date().toISOString(),
  });
  const releasedSessions = releaseBatchQueueItems(batchId);

  if (quiet) {
    process.stdout.write(JSON.stringify({ batchId, releasedSessions, remoteCancelled }) + '\n');
  } else {
    console.log(
      chalk.green(
        `[Code Insights] Cancelled batch ${batchId} and released ${releasedSessions} queued session(s) back to pending.`
      )
    );
  }

  return { batchId, releasedSessions, remoteCancelled };
}

export function buildBatchCommand(): Command {
  const batchCmd = new Command('batch')
    .description('Manage asynchronous batch analysis jobs (Mistral & OpenRouter)');

  batchCmd
    .command('submit')
    .description('Submit pending or unanalyzed sessions as a batch job')
    .option('--provider <provider>', 'Batch provider (mistral | openrouter)')
    .option('--model <id>', 'Model ID to use for batch inference')
    .option('--wait', 'Poll until batch completes and collect results')
    .option('--poll-interval <seconds>', 'Polling interval in seconds when --wait is set', '15')
    .option('--unanalyzed', 'Select unanalyzed sessions instead of pending analysis_queue items')
    .option('--project <name>', 'Filter sessions by project name')
    .option('--limit <n>', 'Maximum number of sessions to include')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (opts) => {
      try {
        await batchSubmitCommand({
          provider: opts.provider,
          model: opts.model,
          wait: opts.wait,
          pollInterval: parseInt(opts.pollInterval, 10),
          unanalyzed: opts.unanalyzed,
          project: opts.project,
          limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
          quiet: opts.quiet,
        });
      } catch (err) {
        if (!opts.quiet) {
          console.error(chalk.red(`[Code Insights] Batch submit failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
      }
    });

  batchCmd
    .command('status [batch_id]')
    .description('Show status of a specific batch job or list recent batch jobs')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (batchId: string | undefined, opts) => {
      await batchStatusCommand(batchId, { quiet: opts.quiet });
    });

  batchCmd
    .command('collect [batch_id]')
    .description('Collect and persist results from completed batch job(s)')
    .option('--wait', 'Poll until batch completes before collecting')
    .option('--poll-interval <seconds>', 'Polling interval in seconds when --wait is set', '15')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (batchId: string | undefined, opts) => {
      try {
        await batchCollectCommand(batchId, {
          wait: opts.wait,
          pollInterval: parseInt(opts.pollInterval, 10),
          quiet: opts.quiet,
        });
      } catch (err) {
        if (!opts.quiet) {
          console.error(chalk.red(`[Code Insights] Batch collect failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
      }
    });

  batchCmd
    .command('cancel <batch_id>')
    .description('Cancel a batch job and release queued sessions back to pending')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (batchId: string, opts) => {
      try {
        await batchCancelCommand(batchId, { quiet: opts.quiet });
      } catch (err) {
        if (!opts.quiet) {
          console.error(chalk.red(`[Code Insights] Batch cancel failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
      }
    });

  return batchCmd;
}
