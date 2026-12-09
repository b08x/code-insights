import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';
import ora from 'ora';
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
import {
  createBatchClient,
  fetchBatchModels,
  fetchOpenRouterModelLatency,
  formatBatchModelLabel,
  isTerminalBatchStatus,
  type BatchClient,
  type BatchProvider,
} from '../llm/batch/index.js';
import { loadLLMConfig } from '../llm/client.js';
import type { BatchConfig, BatchReasoningEffort } from '../types.js';
import { loadConfig, saveConfig } from '../utils/config.js';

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
  promptQuality?: boolean;
  period?: string;
  sessionIds?: string[];
  project?: string;
  limit?: number;
  temperature?: number;
  reasoningEffort?: BatchReasoningEffort;
  maxTokens?: number;
  maxInputTokens?: number;
  quiet?: boolean;
  client?: BatchClient;
}

export interface BatchConfigOptions {
  show?: boolean;
  provider?: string;
  model?: string;
  temperature?: number;
  reasoningEffort?: BatchReasoningEffort;
  maxTokens?: number;
  maxInputTokens?: number;
  pollInterval?: number;
  quiet?: boolean;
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
  const config = loadConfig();
  const batchCfg = config?.batch;
  const llm = loadLLMConfig();
  const rawProvider =
    opts.provider ??
    batchCfg?.provider ??
    (llm?.provider === 'mistral' || llm?.provider === 'openrouter' ? llm.provider : undefined);

  if (rawProvider !== 'mistral' && rawProvider !== 'openrouter') {
    throw new Error(
      `Batch processing supports 'mistral' or 'openrouter'. Run \`code-insights batch config\` or pass --provider mistral|openrouter.`
    );
  }

  const model =
    opts.model ??
    (batchCfg?.provider === rawProvider && batchCfg.model ? batchCfg.model : undefined) ??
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
  const batchCfg = loadConfig()?.batch;
  const { quiet = false, wait = true, pollInterval = batchCfg?.pollInterval ?? 15 } = opts;
  const log = quiet ? () => {} : console.log.bind(console);

  const { provider, model } = opts.client
    ? {
        provider: opts.client.provider,
        model: opts.model ?? (batchCfg?.provider === opts.client.provider ? batchCfg.model : undefined) ?? DEFAULT_BATCH_MODELS[opts.client.provider],
      }
    : resolveBatchProviderAndModel(opts);

  const client = opts.client ?? createBatchClient(provider);

  const submitted = await submitBatchJobs(client, {
    provider,
    model,
    sessionIds: opts.sessionIds,
    unanalyzed: opts.unanalyzed,
    promptQualityMissing: opts.promptQuality,
    period: opts.period,
    passes: opts.promptQuality ? ['prompt_quality'] : undefined,
    project: opts.project,
    limit: opts.limit,
    temperature: opts.temperature,
    reasoningEffort: opts.reasoningEffort,
    maxTokens: opts.maxTokens,
    maxInputTokens: opts.maxInputTokens,
    log: msg => log(chalk.yellow(`[Code Insights] ${msg}`)),
  });

  if (submitted.batches.length === 0) {
    if (quiet) {
      process.stdout.write(JSON.stringify(submitted) + '\n');
    } else if (opts.promptQuality) {
      log(chalk.dim('[Code Insights] No eligible sessions missing prompt quality analysis for batch submission.'));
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
    const { results } = await waitAndCollectBatches(
      submitted.batches.map(b => ({ batchId: b.batchId, client })),
      pollInterval,
      quiet
    );
    if (quiet) {
      process.stdout.write(JSON.stringify({ ...submitted, results }) + '\n');
    }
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
  const batchCfg = loadConfig()?.batch;
  const { quiet = false, wait = true, pollInterval = batchCfg?.pollInterval ?? 15 } = opts;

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

const REASONING_EFFORT_CHOICES: Array<{ name: string; value: BatchReasoningEffort | '' }> = [
  { name: 'Default (provider unset)', value: '' },
  { name: 'none', value: 'none' },
  { name: 'minimal', value: 'minimal' },
  { name: 'low', value: 'low' },
  { name: 'medium', value: 'medium' },
  { name: 'high', value: 'high' },
  { name: 'xhigh', value: 'xhigh' },
];

export async function batchConfigCommand(opts: BatchConfigOptions = {}): Promise<BatchConfig | null> {
  const existing = loadConfig();
  const current = existing?.batch;

  if (opts.show) {
    if (opts.quiet) {
      process.stdout.write(JSON.stringify({ batch: current ?? null }) + '\n');
      return current ?? null;
    }
    if (!current) {
      console.log(chalk.yellow('\n  No batch configuration saved yet. Run `code-insights batch config` to set it up.\n'));
      return null;
    }
    console.log(chalk.cyan('\n  Batch Configuration\n'));
    console.log(chalk.white(`  Provider:         ${current.provider}`));
    console.log(chalk.white(`  Model:            ${current.model}`));
    console.log(chalk.white(`  Temperature:      ${current.temperature ?? '0.2 (default)'}`));
    console.log(chalk.white(`  Reasoning Effort: ${current.reasoningEffort ?? 'unset'}`));
    if (current.maxTokens !== undefined) {
      console.log(chalk.white(`  Max Output Tokens:${current.maxTokens}`));
    }
    if (current.maxInputTokens !== undefined) {
      console.log(chalk.white(`  Max Input Tokens: ${current.maxInputTokens}`));
    }
    if (current.pollInterval !== undefined) {
      console.log(chalk.white(`  Poll Interval:    ${current.pollInterval}s`));
    }
    console.log('');
    return current;
  }

  const hasNonInteractiveFlags =
    opts.provider !== undefined ||
    opts.model !== undefined ||
    opts.temperature !== undefined ||
    opts.reasoningEffort !== undefined ||
    opts.maxTokens !== undefined ||
    opts.maxInputTokens !== undefined ||
    opts.pollInterval !== undefined;

  let nextConfig: BatchConfig;

  if (hasNonInteractiveFlags) {
    const provider = (opts.provider ?? current?.provider) as BatchProvider | undefined;
    if (provider !== 'mistral' && provider !== 'openrouter') {
      throw new Error(`Invalid or missing --provider. Use 'mistral' or 'openrouter'.`);
    }
    const model =
      opts.model ??
      (current?.provider === provider ? current.model : undefined) ??
      DEFAULT_BATCH_MODELS[provider];

    nextConfig = {
      provider,
      model,
      ...(opts.temperature !== undefined
        ? { temperature: opts.temperature }
        : current?.temperature !== undefined
          ? { temperature: current.temperature }
          : {}),
      ...(opts.reasoningEffort !== undefined
        ? { reasoningEffort: opts.reasoningEffort }
        : current?.reasoningEffort !== undefined
          ? { reasoningEffort: current.reasoningEffort }
          : {}),
      ...(opts.maxTokens !== undefined
        ? { maxTokens: opts.maxTokens }
        : current?.maxTokens !== undefined
          ? { maxTokens: current.maxTokens }
          : {}),
      ...(opts.maxInputTokens !== undefined
        ? { maxInputTokens: opts.maxInputTokens }
        : current?.maxInputTokens !== undefined
          ? { maxInputTokens: current.maxInputTokens }
          : {}),
      ...(opts.pollInterval !== undefined
        ? { pollInterval: opts.pollInterval }
        : current?.pollInterval !== undefined
          ? { pollInterval: current.pollInterval }
          : {}),
    };
  } else {
    const { provider } = await inquirer.prompt<{ provider: BatchProvider }>([
      {
        type: 'list',
        name: 'provider',
        message: 'Select batch provider:',
        choices: [
          { name: 'OpenRouter (90+ platform-billed :batch models)', value: 'openrouter' },
          { name: 'Mistral (JSONL Batch API)', value: 'mistral' },
        ],
        default: current?.provider ?? 'openrouter',
      },
    ]);

    const spinner = ora(`Fetching latest batch-capable models for ${provider}...`).start();
    const { models, live } = await fetchBatchModels(provider);
    if (live) {
      spinner.succeed(`Loaded ${models.length} batch-capable model(s) from ${provider}`);
    } else {
      spinner.info(`Using curated ${provider} model list (${models.length} models)`);
    }

    const CUSTOM_VALUE = '__custom__';
    const modelChoices = [
      ...models.map(m => ({
        name: formatBatchModelLabel(m),
        value: m.id,
      })),
      { name: 'Enter custom model ID...', value: CUSTOM_VALUE },
    ];

    const { selectedModel } = await inquirer.prompt<{ selectedModel: string }>([
      {
        type: 'list',
        name: 'selectedModel',
        message: 'Select batch model:',
        choices: modelChoices,
        default: current?.provider === provider ? current.model : models[0]?.id,
        pageSize: 15,
      },
    ]);

    let model = selectedModel;
    if (selectedModel === CUSTOM_VALUE) {
      const { customModel } = await inquirer.prompt<{ customModel: string }>([
        {
          type: 'input',
          name: 'customModel',
          message: 'Enter model ID:',
          default: current?.model ?? DEFAULT_BATCH_MODELS[provider],
          validate: (v: string) => (v.trim().length > 0 ? true : 'Model ID is required'),
        },
      ]);
      model = customModel.trim();
    }

    const modelMeta = models.find(m => m.id === model);
    if (provider === 'openrouter' && modelMeta && modelMeta.latencyMs === undefined) {
      const latencyMs = await fetchOpenRouterModelLatency(model);
      if (latencyMs !== undefined) {
        console.log(chalk.dim(`  Base endpoint median latency: ${latencyMs}ms`));
      }
    }

    let reasoningEffort: BatchReasoningEffort | undefined = current?.reasoningEffort;
    if (modelMeta?.supportsReasoning || selectedModel === CUSTOM_VALUE) {
      const allowedEfforts = modelMeta?.supportedEfforts;
      const effortChoices = allowedEfforts
        ? REASONING_EFFORT_CHOICES.filter(
            c => c.value === '' || allowedEfforts.includes(c.value)
          )
        : REASONING_EFFORT_CHOICES;

      const { effort } = await inquirer.prompt<{ effort: BatchReasoningEffort | '' }>([
        {
          type: 'list',
          name: 'effort',
          message: 'Select reasoning effort:',
          choices: effortChoices,
          default: current?.reasoningEffort ?? modelMeta?.defaultEffort ?? '',
        },
      ]);
      reasoningEffort = effort === '' ? undefined : effort;
    }

    const { tempStr, maxTokensStr, pollStr } = await inquirer.prompt<{
      tempStr: string;
      maxTokensStr: string;
      pollStr: string;
    }>([
      {
        type: 'input',
        name: 'tempStr',
        message: 'Temperature (0.0 - 2.0):',
        default: String(current?.temperature ?? modelMeta?.defaultTemperature ?? 0.2),
        validate: (v: string) => {
          const n = Number(v);
          return !Number.isNaN(n) && n >= 0 && n <= 2 ? true : 'Enter a number between 0.0 and 2.0';
        },
      },
      {
        type: 'input',
        name: 'maxTokensStr',
        message: 'Max output tokens per request (leave blank for provider default):',
        default: current?.maxTokens !== undefined ? String(current.maxTokens) : '',
        validate: (v: string) => {
          if (v.trim() === '') return true;
          const n = Number(v);
          return Number.isInteger(n) && n > 0 ? true : 'Enter a positive integer or leave blank';
        },
      },
      {
        type: 'input',
        name: 'pollStr',
        message: 'Default --wait poll interval (seconds):',
        default: String(current?.pollInterval ?? 15),
        validate: (v: string) => {
          const n = Number(v);
          return Number.isInteger(n) && n >= 1 ? true : 'Enter a positive integer >= 1';
        },
      },
    ]);

    nextConfig = {
      provider,
      model,
      temperature: Number(tempStr),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(maxTokensStr.trim() !== '' ? { maxTokens: parseInt(maxTokensStr.trim(), 10) } : {}),
      ...(current?.maxInputTokens !== undefined ? { maxInputTokens: current.maxInputTokens } : {}),
      pollInterval: parseInt(pollStr.trim(), 10),
    };
  }

  saveConfig({
    sync: existing?.sync ?? { claudeDir: '~/.claude', excludeProjects: [] },
    ...existing,
    batch: nextConfig,
  });

  if (opts.quiet) {
    process.stdout.write(JSON.stringify({ batch: nextConfig }) + '\n');
  } else {
    console.log(chalk.green('\n[Code Insights] Saved batch configuration to ~/.code-insights/config.json:'));
    console.log(chalk.white(`  Provider:         ${nextConfig.provider}`));
    console.log(chalk.white(`  Model:            ${nextConfig.model}`));
    console.log(chalk.white(`  Temperature:      ${nextConfig.temperature ?? 0.2}`));
    if (nextConfig.reasoningEffort) {
      console.log(chalk.white(`  Reasoning Effort: ${nextConfig.reasoningEffort}`));
    }
    if (nextConfig.maxTokens !== undefined) {
      console.log(chalk.white(`  Max Tokens:       ${nextConfig.maxTokens}`));
    }
    if (nextConfig.pollInterval !== undefined) {
      console.log(chalk.white(`  Poll Interval:    ${nextConfig.pollInterval}s`));
    }
    console.log('');
  }

  return nextConfig;
}

export function buildBatchCommand(): Command {
  const batchCmd = new Command('batch')
    .description('Manage asynchronous batch analysis jobs (Mistral & OpenRouter)');

  batchCmd
    .command('config')
    .description('Configure default batch provider, model, reasoning effort, and temperature')
    .option('--show', 'Display current batch configuration')
    .option('--provider <provider>', 'Batch provider (mistral | openrouter)')
    .option('--model <id>', 'Default batch model ID')
    .option('--temperature <n>', 'Sampling temperature (0.0 - 2.0)')
    .option('--reasoning-effort <level>', 'Reasoning effort (none | minimal | low | medium | high | xhigh)')
    .option('--max-tokens <n>', 'Max output tokens per batch request')
    .option('--max-input-tokens <n>', 'Max input tokens before Map-Reduce chunking')
    .option('--poll-interval <seconds>', 'Default --wait polling interval in seconds')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (opts) => {
      try {
        await batchConfigCommand({
          show: opts.show,
          provider: opts.provider,
          model: opts.model,
          temperature: opts.temperature !== undefined ? Number(opts.temperature) : undefined,
          reasoningEffort: opts.reasoningEffort,
          maxTokens: opts.maxTokens !== undefined ? parseInt(opts.maxTokens, 10) : undefined,
          maxInputTokens: opts.maxInputTokens !== undefined ? parseInt(opts.maxInputTokens, 10) : undefined,
          pollInterval: opts.pollInterval !== undefined ? parseInt(opts.pollInterval, 10) : undefined,
          quiet: opts.quiet,
        });
      } catch (err) {
        if (!opts.quiet) {
          console.error(chalk.red(`[Code Insights] Batch config failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        process.exit(1);
      }
    });

  batchCmd
    .command('submit')
    .description('Submit pending or unanalyzed sessions as a batch job')
    .option('--provider <provider>', 'Batch provider (mistral | openrouter)')
    .option('--model <id>', 'Model ID to use for batch inference')
    .option('--wait', 'Poll until batch completes and collect results (default)')
    .option('--no-wait', 'Submit asynchronously and exit without waiting to collect results')
    .option('--poll-interval <seconds>', 'Polling interval in seconds when waiting')
    .option('--unanalyzed', 'Select unanalyzed sessions instead of pending analysis_queue items')
    .option('--prompt-quality', 'Submit prompt quality analysis only for sessions missing or with outdated PQ insights')
    .option('-p, --period <period>', 'Filter sessions by period (7d, 30d, 90d, all, or YYYY-WNN) with --prompt-quality', 'all')
    .option('--project <name>', 'Filter sessions by project name')
    .option('--limit <n>', 'Maximum number of sessions to include')
    .option('--temperature <n>', 'Override sampling temperature (0.0 - 2.0)')
    .option('--reasoning-effort <level>', 'Override reasoning effort (none | minimal | low | medium | high | xhigh)')
    .option('--max-tokens <n>', 'Override max output tokens per request')
    .option('--max-input-tokens <n>', 'Override max input tokens before Map-Reduce chunking')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (opts) => {
      try {
        await batchSubmitCommand({
          provider: opts.provider,
          model: opts.model,
          wait: opts.wait,
          pollInterval: opts.pollInterval !== undefined ? parseInt(opts.pollInterval, 10) : undefined,
          unanalyzed: opts.unanalyzed,
          promptQuality: opts.promptQuality,
          period: opts.period,
          project: opts.project,
          limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
          temperature: opts.temperature !== undefined ? Number(opts.temperature) : undefined,
          reasoningEffort: opts.reasoningEffort,
          maxTokens: opts.maxTokens !== undefined ? parseInt(opts.maxTokens, 10) : undefined,
          maxInputTokens: opts.maxInputTokens !== undefined ? parseInt(opts.maxInputTokens, 10) : undefined,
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
    .option('--wait', 'Poll until batch completes before collecting (default)')
    .option('--no-wait', 'Check status once and exit without waiting if still in progress')
    .option('--poll-interval <seconds>', 'Polling interval in seconds when waiting')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action(async (batchId: string | undefined, opts) => {
      try {
        await batchCollectCommand(batchId, {
          wait: opts.wait,
          pollInterval: opts.pollInterval !== undefined ? parseInt(opts.pollInterval, 10) : undefined,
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
