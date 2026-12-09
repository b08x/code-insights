/**
 * queue command suite — manage the analysis_queue.
 *
 * Subcommands:
 *   status          Show queue state (pending/processing/completed/failed counts)
 *   process         Process next pending item (foreground)
 *   retry [id]      Reset failed items to pending
 *     --all         Reset all failed items
 *   prune           Remove old completed/failed items
 *     --days <n>    Default: 7
 */

import chalk from 'chalk';
import { Command } from 'commander';
import { getQueueStatus, resetFailed, pruneCompleted } from '../db/queue.js';
import { processQueue } from '../analysis/queue-worker.js';
import { batchSubmitCommand } from './batch.js';

// ── queue status ──────────────────────────────────────────────────────────────

export async function queueStatusCommand(opts: { quiet?: boolean } = {}): Promise<void> {
  const { quiet = false } = opts;
  const status = getQueueStatus();

  if (quiet) {
    process.stdout.write(JSON.stringify({
      pending: status.pending,
      processing: status.processing,
      batched: status.batched,
      completed: status.completed,
      failed: status.failed,
    }) + '\n');
    return;
  }

  console.log(chalk.cyan('\n  Analysis Queue Status\n'));
  console.log(chalk.white(`  Pending:    ${status.pending}`));
  console.log(chalk.white(`  Processing: ${status.processing}`));
  if (status.batched > 0) {
    console.log(chalk.white(`  Batched:    ${status.batched}`));
  }
  console.log(chalk.white(`  Completed:  ${status.completed}`));
  if (status.failed > 0) {
    console.log(chalk.red(`  Failed:     ${status.failed}`));
  } else {
    console.log(chalk.white(`  Failed:     ${status.failed}`));
  }

  if (status.items.length > 0) {
    console.log(chalk.cyan('\n  Active Items:\n'));
    for (const item of status.items) {
      const statusColor = item.status === 'failed' ? chalk.red : chalk.yellow;
      console.log(
        `  ${statusColor(item.status.padEnd(12))} ${chalk.dim(item.session_id)} ` +
        `${chalk.dim(`(attempt ${item.attempt_count}/${item.max_attempts})`)}`
      );
      if (item.error_message && item.status === 'failed') {
        console.log(chalk.dim(`               ${item.error_message}`));
      }
    }
    console.log('');
  }
}

// ── queue process ─────────────────────────────────────────────────────────────

export async function queueProcessCommand(opts: {
  quiet?: boolean;
  codex?: boolean;
  claude?: boolean;
  antigravity?: boolean;
  vibe?: boolean;
  opencode?: boolean;
  batch?: boolean;
  provider?: string;
  model?: string;
  wait?: boolean;
  pollInterval?: number;
  project?: string;
  limit?: number;
} = {}): Promise<void> {
  const { quiet = false, codex = false, claude = false, antigravity = false, vibe = false, opencode = false } = opts;
  const log = quiet ? () => {} : console.log.bind(console);

  if (opts.batch) {
    try {
      await batchSubmitCommand({
        provider: opts.provider,
        model: opts.model,
        wait: opts.wait,
        pollInterval: opts.pollInterval,
        project: opts.project,
        limit: opts.limit,
        quiet,
      });
    } catch (error) {
      if (!quiet) {
        console.error(chalk.red(`[Code Insights] Batch queue processing failed: ${error instanceof Error ? error.message : String(error)}`));
      }
      process.exit(1);
    }
    return;
  }

  try {
    const count = await processQueue({ quiet, useCodex: codex, useClaude: claude, useAntigravity: antigravity, useVibe: vibe, useOpencode: opencode });
    if (count === 0) {
      log(chalk.dim('[Code Insights] No pending items in queue'));
    } else {
      log(chalk.green(`[Code Insights] Processed ${count} item(s)`));
    }
  } catch (error) {
    if (!quiet) {
      console.error(chalk.red(`[Code Insights] Queue processing failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    process.exit(1);
  }
}

// ── queue retry ───────────────────────────────────────────────────────────────

export async function queueRetryCommand(
  sessionId: string | undefined,
  opts: { all?: boolean; quiet?: boolean } = {}
): Promise<void> {
  const { quiet = false } = opts;

  if (!sessionId && !opts.all) {
    console.error(chalk.red('Provide a session ID to retry, or use --all to retry all failed items'));
    process.exit(1);
  }

  const count = resetFailed(sessionId);
  if (!quiet) {
    if (count === 0) {
      console.log(chalk.yellow('[Code Insights] No failed items found to retry'));
    } else {
      console.log(chalk.green(`[Code Insights] Reset ${count} failed item(s) to pending`));
    }
  }
}

// ── queue prune ───────────────────────────────────────────────────────────────

export async function queuePruneCommand(opts: { days?: number; quiet?: boolean } = {}): Promise<void> {
  const { days = 7, quiet = false } = opts;
  const count = pruneCompleted(days);
  if (!quiet) {
    if (count === 0) {
      console.log(chalk.dim(`[Code Insights] No items older than ${days} days to remove`));
    } else {
      console.log(chalk.green(`[Code Insights] Removed ${count} item(s) older than ${days} days`));
    }
  }
}

// ── Commander command tree ────────────────────────────────────────────────────

export function buildQueueCommand(): Command {
  const queueCmd = new Command('queue')
    .description('Manage the analysis queue');

  queueCmd
    .command('status')
    .description('Show queue state (pending/processing/completed/failed counts)')
    .option('-q, --quiet', 'Machine-readable JSON output')
    .action((opts) => queueStatusCommand({ quiet: opts.quiet }));

  queueCmd
    .command('process')
    .description('Process pending queue items (foreground)')
    .option('-q, --quiet', 'Suppress output')
    .option('--codex', 'Use codex exec for processing')
    .option('--claude', 'Use claude -p for processing')
    .option('--antigravity', 'Use antigravity -p for processing')
    .option('--vibe', 'Use vibe for processing')
    .option('--opencode', 'Use opencode run for processing')
    .option('--batch', 'Submit pending items as an async batch job (Mistral or OpenRouter)')
    .option('--provider <provider>', 'Batch provider when --batch is set (mistral | openrouter)')
    .option('--model <id>', 'Model ID when --batch is set')
    .option('--wait', 'Poll until batch completes when --batch is set (default)')
    .option('--no-wait', 'Submit asynchronously without waiting when --batch is set')
    .option('--poll-interval <seconds>', 'Polling interval in seconds when waiting')
    .option('--project <name>', 'Filter by project name when --batch is set')
    .option('--limit <n>', 'Limit number of sessions when --batch is set')
    .action((opts) => queueProcessCommand({
      quiet: opts.quiet,
      codex: opts.codex,
      claude: opts.claude,
      antigravity: opts.antigravity,
      vibe: opts.vibe,
      opencode: opts.opencode,
      batch: opts.batch,
      provider: opts.provider,
      model: opts.model,
      wait: opts.wait,
      pollInterval: opts.pollInterval !== undefined ? parseInt(opts.pollInterval, 10) : undefined,
      project: opts.project,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
    }));

  queueCmd
    .command('retry [session_id]')
    .description('Reset failed items to pending for retry')
    .option('--all', 'Reset all failed items')
    .option('-q, --quiet', 'Suppress output')
    .action((sessionId: string | undefined, opts) =>
      queueRetryCommand(sessionId, { all: opts.all, quiet: opts.quiet })
    );

  queueCmd
    .command('prune')
    .description('Remove completed/failed items older than N days')
    .option('--days <n>', 'Age threshold in days (default: 7)', '7')
    .option('-q, --quiet', 'Suppress output')
    .action((opts) =>
      queuePruneCommand({ days: parseInt(opts.days, 10), quiet: opts.quiet })
    );

  return queueCmd;
}
