#!/usr/bin/env node

import { readFileSync } from 'fs';
import { Command, Option } from 'commander';
import { initCommand } from './commands/init.js';
import { syncCommand, getTrivialSessions, pruneTrivialSessions, getEmptySessions, pruneEmptySessions } from './commands/sync.js';
import { statusCommand } from './commands/status.js';
import { installHookCommand, uninstallHookCommand } from './commands/install-hook.js';
import { openCommand } from './commands/open.js';
import { dashboardCommand } from './commands/dashboard.js';
import { resetCommand } from './commands/reset.js';
import { statsCommand } from './commands/stats/index.js';
import { configCommand } from './commands/config.js';
import { telemetryCommand } from './commands/telemetry.js';
import { reflectCommand } from './commands/reflect.js';
import { insightsCommand, insightsCheckCommand } from './commands/insights.js';
import { buildOptimizeCommand } from './commands/optimize.js';
import { buildQueueCommand } from './commands/queue.js';
import { buildBatchCommand } from './commands/batch.js';
import { buildEmbeddingsCommand } from './commands/embeddings.js';
import { sessionEndCommand } from './commands/session-end.js';
import { showTelemetryNoticeIfNeeded } from './utils/telemetry.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));

const program = new Command();

program
  .name('code-insights')
  .description('AI coding session analytics — sync, stats, and insights')
  .version(pkg.version);

program
  .command('init')
  .description('Set up Code Insights (initializes local database)')
  .action(initCommand);

const syncCmd = program
  .command('sync')
  .description('Sync AI coding sessions to local SQLite database')
  .option('-f, --force', 'Force re-sync all sessions (also restores hidden sessions)')
  .option('-p, --project <name>', 'Only sync sessions from a specific project')
  .option('-s, --source <name>', 'Only sync sessions from a specific tool (e.g., claude-code, cursor)')
  .option('--dry-run', 'Show what would be synced without making changes')
  .option('-q, --quiet', 'Suppress output (useful for hooks)')
  .option('-v, --verbose', 'Show diagnostic warnings from providers')
  .option('--regenerate-titles', 'Regenerate titles for all sessions')
  .action(syncCommand);

syncCmd
  .command('prune')
  .description('Soft-delete sessions with ≤2 messages (trivial abandoned sessions)')
  .option('--hard', 'Permanently purge and tombstone so sessions are never re-imported on resync')
  .option('--no-messages', 'Prune sessions that have 0 messages stored in the database')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action(async (opts) => {
    const chalk = (await import('chalk')).default;
    const { default: inquirer } = await import('inquirer');
    console.log(chalk.cyan('\n  Code Insights — Prune\n'));

    // Commander maps `--no-messages` to `opts.messages === false`
    const emptyOnly = opts.messages === false;
    const sessions = emptyOnly ? getEmptySessions() : getTrivialSessions();
    if (sessions.length === 0) {
      console.log(chalk.green(emptyOnly
        ? '  No sessions with 0 messages found. Nothing to prune.'
        : '  No trivial sessions found. Nothing to prune.'));
      return;
    }

    console.log(chalk.white(emptyOnly
      ? `  Found ${sessions.length} session${sessions.length !== 1 ? 's' : ''} with no messages:\n`
      : `  Found ${sessions.length} session${sessions.length !== 1 ? 's' : ''} with ≤2 messages:\n`));
    for (const s of sessions) {
      const label = s.title ?? chalk.dim('(no title)');
      console.log(`  ${chalk.dim('·')} ${label} ${chalk.dim(`[${s.project_name}, ${s.message_count} msg]`)}`);
    }
    console.log('');

    const actionLabel = opts.hard ? 'Permanently purge and tombstone' : 'Soft-delete';
    let confirmed = Boolean(opts.yes);
    if (!confirmed) {
      const answer = await inquirer.prompt<{ confirmed: boolean }>([
        {
          type: 'confirm',
          name: 'confirmed',
          message: `${actionLabel} these ${sessions.length} session${sessions.length !== 1 ? 's' : ''}?`,
          default: false,
        },
      ]);
      confirmed = answer.confirmed;
    }

    if (!confirmed) {
      console.log(chalk.yellow('\n  Cancelled. No sessions were deleted.'));
      return;
    }

    if (opts.hard) {
      const { purgeSessions } = await import('./db/purge.js');
      const reason = emptyOnly ? 'sync prune --no-messages --hard' : 'sync prune --hard';
      const { purgedCount } = purgeSessions(undefined, { sessionIds: sessions.map((s) => s.id), reason });
      console.log(chalk.green(`\n  Permanently purged and tombstoned ${purgedCount} session${purgedCount !== 1 ? 's' : ''}.`));
      console.log(chalk.dim('  Tombstones in deleted_sessions ensure these will never be re-imported on resync.'));
    } else {
      const { deleted } = emptyOnly
        ? pruneEmptySessions(sessions.map((s) => s.id))
        : pruneTrivialSessions(sessions.map((s) => s.id));
      console.log(chalk.green(`\n  Hidden ${deleted} session${deleted !== 1 ? 's' : ''}.`));
    }
  });

program
  .command('status')
  .description('Show Code Insights status and statistics')
  .action(statusCommand);

program
  .command('install-hook')
  .description('Install Claude Code hooks for automatic sync and session analysis')
  .option('--sync-only', 'Install only the Stop (sync) hook')
  .option('--analysis-only', 'Install only the SessionEnd (analysis) hook')
  .addOption(new Option('--runner <name>', 'Runner to use for analysis hook').choices(['native', 'codex', 'claude', 'antigravity', 'vibe']).default('native'))
  .addOption(new Option('--target <tool>', 'Target tool for the hook').choices(['claude', 'vibe', 'opencode']).default('claude'))
  .action((opts) => installHookCommand({ syncOnly: opts.syncOnly, analysisOnly: opts.analysisOnly, runner: opts.runner, target: opts.target }));

program
  .command('uninstall-hook')
  .description('Remove Claude Code hooks (sync and analysis)')
  .addOption(new Option('--target <tool>', 'Target tool for the hook').choices(['claude', 'vibe', 'opencode']).default('claude'))
  .action((opts) => uninstallHookCommand({ target: opts.target }));

program
  .command('open')
  .description('Open the local dashboard in your browser')
  .option('--project', 'Open filtered to the current project')
  .action(openCommand);

program
  .command('dashboard')
  .description('Start the Code Insights dashboard server and open in browser')
  .option('-p, --port <number>', 'Port number', String(7890))
  .option('--no-open', 'Do not open browser automatically')
  .option('--no-sync', 'Skip automatic session sync before starting')
  .action(dashboardCommand);

import { buildSearchCommands } from './commands/search.js';
import { buildReprocessCommand } from './commands/reprocess.js';
import { buildPurgeCommand } from './commands/purge.js';

program.addCommand(resetCommand);
program.addCommand(statsCommand);
program.addCommand(configCommand);
program.addCommand(telemetryCommand);
program.addCommand(reflectCommand);
program.addCommand(buildQueueCommand());
program.addCommand(buildBatchCommand());
program.addCommand(buildEmbeddingsCommand());
program.addCommand(buildOptimizeCommand());
program.addCommand(buildReprocessCommand());
program.addCommand(buildPurgeCommand());
buildSearchCommands().forEach(cmd => program.addCommand(cmd));

program
  .command('session-end')
  .description('Internal: Claude Code SessionEnd hook entry point')
  .option('--native', 'Use native runner explicitly')
  .option('--no-native', 'Use configured provider instead of claude -p')
  .option('--codex', 'Use codex exec fallback')
  .option('--claude', 'Use claude -p fallback')
  .option('--antigravity', 'Use antigravity -p fallback')
  .option('--vibe', 'Use vibe CLI fallback')
  .option('-s, --source <tool>', 'Source tool identifier (default: claude-code)')
  .option('-q, --quiet', 'Suppress output')
  .action(async (opts) => {
    await sessionEndCommand({ 
      native: opts.native, 
      codex: opts.codex, 
      claude: opts.claude,
      antigravity: opts.antigravity,
      vibe: opts.vibe,
      source: opts.source, 
      quiet: opts.quiet 
    });
  });


// insights command — analyze a session using native claude -p or configured LLM
const insightsCmd = program
  .command('insights [session_id]')
  .description('Analyze a session with AI — extracts insights and prompt quality score')
  .option('--native', 'Use native runner (Codex -> Claude fallback)')
  .option('--codex', 'Use codex exec (OpenAI Codex, no API key required)')
  .option('--claude', 'Use claude -p (your Claude subscription, no API key required)')
  .option('--antigravity', 'Use antigravity -p (Google Antigravity CLI, no API key required)')
  .option('--vibe', 'Use vibe CLI (Mistral Vibe, no API key required)')
  .option('--opencode', 'Use opencode run (OpenCode CLI, default model unless configured)')
  .option('--hook', 'Read session context from stdin (for Claude Code SessionEnd hook)')
  .option('-s, --source <tool>', 'Source tool identifier (default: claude-code)')
  .option('--force', 'Re-analyze even if already analyzed at this session length')
  .option('-q, --quiet', 'Suppress output')
  .option('--format <mode>', 'Output format: rich (default), json, quiet', 'rich')
  .action(async (sessionId: string | undefined, opts) => {
    await insightsCommand(sessionId, opts);
  });

insightsCmd
  .command('check')
  .description('Check for unanalyzed sessions in the last N days')
  .option('--days <n>', 'Lookback window in days', '7')
  .option('-q, --quiet', 'Machine-readable output (just count)')
  .option('--analyze', 'Process all found sessions sequentially')
  .option('--native', 'Use native runner for batch analysis')
  .option('--codex', 'Use codex exec for batch analysis')
  .option('--claude', 'Use claude -p for batch analysis')
  .option('--antigravity', 'Use antigravity -p for batch analysis')
  .option('--vibe', 'Use vibe CLI for batch analysis')
  .option('--opencode', 'Use opencode run for batch analysis')
  .action(async (opts, cmd) => {
    const parentOpts = cmd.parent?.opts() || {};
    await insightsCheckCommand({
      days: opts.days ? parseInt(opts.days, 10) : 7,
      quiet: opts.quiet ?? parentOpts.quiet,
      analyze: opts.analyze,
      native: opts.native ?? parentOpts.native,
      codex: opts.codex ?? parentOpts.codex,
      claude: opts.claude ?? parentOpts.claude,
      antigravity: opts.antigravity ?? parentOpts.antigravity,
      vibe: opts.vibe ?? parentOpts.vibe,
      opencode: opts.opencode ?? parentOpts.opencode,
    });
  });

// Default action: running `code-insights` with no arguments opens the dashboard.
// Dashboard auto-syncs sessions first, giving "1 command to value" on first run.
program.action(async () => {
  await dashboardCommand({ port: '7890', open: true, sync: true });
});

// Show one-time telemetry disclosure before any command runs
showTelemetryNoticeIfNeeded();

program.parse();
