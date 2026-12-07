<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/logo.svg" width="80" height="80" alt="Code Insights logo" />
</p>

<h1 align="center">Code Insights CLI</h1>

Extract decisions, learnings, and prompt quality scores from your AI coding sessions. Detect cross-session patterns. Get better at working with AI. Stores structured data in a local SQLite database and serves a built-in browser dashboard with LLM-powered synthesis.

**Local-first. No accounts. No cloud. No data leaves your machine.**

<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/screenshots/code-insights-ai-fluency-score.png" alt="AI Fluency Score — your coding fingerprint across tools" width="600" />
</p>

## Quick Start

```bash
# Try instantly (no install needed)
npx @code-insights/cli

# Or install globally
npm install -g @code-insights/cli
code-insights                          # sync sessions + open dashboard
```

The dashboard opens at `http://localhost:7890` and shows your sessions, analytics, and LLM-powered insights.

### Individual commands

```bash
code-insights stats                    # terminal analytics (no dashboard needed)
code-insights stats today              # today's sessions

code-insights dashboard                # start dashboard server (auto-syncs first)
code-insights dashboard --no-sync      # start dashboard without syncing
code-insights sync                     # sync sessions only
code-insights queue status             # check analysis queue
code-insights insights check           # find unanalyzed sessions
code-insights init                     # customize settings (optional)
```

<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/screenshots/session-insight-light.png" alt="Session detail — insights, learnings, decisions, and conversation" width="800" />
</p>

## Supported Tools

| Tool | Data Location |
|------|---------------|
| **Claude Code** | `~/.claude/projects/**/*.jsonl` |
| **Cursor** | Workspace storage SQLite (macOS, Linux, Windows) |
| **Codex CLI** | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` |
| **Copilot CLI** | `~/.copilot/session-state/{id}/events.jsonl` |
| **VS Code Copilot Chat** | Platform-specific Copilot Chat storage |
| **Pi** | `~/.pi/agent/sessions/--<path>--/*.jsonl` |

Sessions from all tools are discovered automatically during sync.

## Dashboard

```bash
code-insights dashboard
```

Opens the built-in React dashboard at `http://localhost:7890`. The dashboard provides:

- **Session Browser** — global search (`Cmd+K`), advanced filters (date range, outcome, saved presets), soft-delete, and full session details with chat view
- **Analytics** — usage patterns, cost trends, activity charts
- **LLM Insights** — AI-generated summaries, decisions (with agency attribution: user, agent, collaborative; initiating intent; branch points), learnings, prompt quality analysis, and Formal Concept Analysis (FCA) incidence matrix (4–10 semantic steps across 10 binary attributes with CSV and Rails JSON downloads)
- **Patterns** — weekly cross-session synthesis: friction points (with attribution), effective patterns (with driver classification), working style rules, and shareable AI Fluency Score card (downloadable 1200×630 PNG with score circle, fingerprint bars, and effective patterns)
- **Export** — Single-session ActiveRecord Rails JSON (`rails-v1`), Formal Concept Analysis context (CSV/JSON), and LLM-powered cross-session synthesis in 4 formats (Agent Rules, Knowledge Brief, Obsidian, Notion)
- **Settings** — configure your LLM provider for analysis

<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/screenshots/patterns-light.png" alt="Patterns — friction points, effective patterns, working style profile" width="800" />
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/screenshots/analytics-light.png" alt="Analytics — activity charts, model usage, cost breakdown, project table" width="800" />
</p>

### Options

```bash
code-insights dashboard --port 8080    # Custom port
code-insights dashboard --no-open      # Start server without opening browser
```

## CLI Commands

### Setup & Configuration

```bash
# Sync sessions and open dashboard — no setup required
code-insights

# Customize settings (optional) — prompts for Claude dir, excluded projects, etc.
code-insights init

# Show current configuration
code-insights config

# Configure LLM provider for session analysis (interactive)
code-insights config llm

# Configure LLM provider with flags (non-interactive)
code-insights config llm --provider anthropic --model claude-sonnet-4-20250514 --api-key sk-ant-...

# Show current LLM configuration
code-insights config llm --show

# Set a config value (e.g., disable telemetry)
code-insights config set telemetry false
```

### Sync

```bash
# Sync new and modified sessions (incremental)
code-insights sync

# Force re-sync all sessions
code-insights sync --force

# Preview what would be synced (no changes made)
code-insights sync --dry-run

# Sync only from a specific tool
code-insights sync --source cursor
code-insights sync --source claude-code
code-insights sync --source codex-cli
code-insights sync --source copilot-cli

# Sync only sessions from a specific project
code-insights sync --project "my-project"

# Quiet mode (useful for hooks)
code-insights sync -q

# Show diagnostic warnings from providers
code-insights sync --verbose

# Regenerate titles for all sessions
code-insights sync --regenerate-titles

# Soft-delete sessions (preview + confirm)
code-insights sync prune
```

### Terminal Analytics

```bash
# Overview: sessions, cost, activity (last 7 days)
code-insights stats

# Cost breakdown by project and model
code-insights stats cost

# Per-project detail cards
code-insights stats projects

# Today's sessions with time, cost, and model details
code-insights stats today

# Model usage distribution and cost chart
code-insights stats models

# Cross-session patterns summary
code-insights stats patterns
```

<p align="center">
  <img src="https://raw.githubusercontent.com/melagiri/code-insights/master/docs/assets/screenshots/stats.png" alt="Terminal stats — sessions, cost, activity chart, top projects" width="500" />
</p>

**Shared flags for all `stats` subcommands:**

| Flag | Description |
|------|-------------|
| `--period 7d\|30d\|90d\|all` | Time range (default: `7d`) |
| `--project <name>` | Scope to a specific project (fuzzy matching) |
| `--source <tool>` | Filter by source tool |
| `--no-sync` | Skip auto-sync before displaying stats |

### Reflect & Patterns

Cross-session pattern detection and synthesis. Requires an LLM provider to be configured.

```bash
# Generate weekly cross-session synthesis (current week)
code-insights reflect

# Reflect on a specific ISO week
code-insights reflect --week 2026-W11

# Scope to a specific project
code-insights reflect --project "my-project"

# Backfill facets for sessions that were synced before Reflect existed
code-insights reflect backfill

# Backfill prompt quality analysis
code-insights reflect backfill --prompt-quality
```

The Reflect feature analyzes your sessions to surface:
- **Friction points** — recurring obstacles classified into 10 categories (including `rage-loop`) with attribution (user-actionable, AI capability, environmental)
- **Effective patterns** — working strategies across 8 categories with driver classification (user-driven, AI-driven, collaborative)
- **Prompt quality** — how well you communicate with AI tools (7 deficit + 3 strength categories)
- **Working style** — rules and skills derived from your sessions

### Status & Maintenance

```bash
# Show sync statistics (sessions, projects, last sync)
code-insights status

# Open the local dashboard in your browser
code-insights open
code-insights open --project           # Open filtered to the current project

# Delete all local data and reset sync state
code-insights reset --confirm
```

### Session Analysis

Generate AI-powered insights for individual sessions. Requires an LLM provider to be configured.

```bash
# Analyze a specific session using configured LLM provider
code-insights insights <session_id>

# Analyze using explicit runners (no API key needed for native runners)
code-insights insights <session_id> --opencode
code-insights insights <session_id> --vibe
code-insights insights <session_id> --antigravity
code-insights insights <session_id> --claude
code-insights insights <session_id> --codex
code-insights insights <session_id> --native  # Uses fallback chain: Codex -> Claude

# Check for unanalyzed sessions (last 7 days) and analyze them
code-insights insights check
code-insights insights check --opencode
```

#### Runner Precedence Hierarchy & Configuration

When analyzing sessions, Code Insights determines which runner to use based on the following precedence hierarchy:
1. **Explicit CLI flag** (`--opencode`, `--vibe`, `--antigravity`, `--claude`, `--codex`, `--native`)
2. **Saved runner in config.json** (`dashboard.analysis.runner`)
3. **Default native fallback chain** (Codex -> Claude, if `--native` is used without specifying a runner name)
4. **Configured background provider** (`dashboard.llm`)

You can configure the saved runner in `~/.code-insights/config.json` via the `dashboard.analysis.runner` object:
```json
{
  "dashboard": {
    "analysis": {
      "runner": {
        "name": "opencode",
        "model": "gpt-4o",
        "variant": "experimental"
      }
    }
  }
}
```

**Scoped Model/Variant Rule**: The saved `model` and `variant` apply ONLY when the active runner matches the saved `runner.name`. If a different explicit runner flag is passed (e.g., you configured `opencode` but pass `--claude`), it runs with that CLI's defaults to prevent cross-tool argument errors.

#### OpenCode Strict Opt-In & Queue Retries

OpenCode has strict opt-in / non-fallback behavior. It is excluded from the standard `FallbackNativeRunner` chain. A missing or failing OpenCode CLI will not silently switch to Claude or Codex.

**`IdentityMismatchError` Retry Semantics**: When using GEPA-optimized prompts, if a tuned prompt version is requested but a fallback runner answers (identity mismatch), the queue worker halts and leaves the job in the queue to retry when the correct student model becomes available, preventing lower-quality analyses from saving.

#### Related-Insight Retrieval

Session analysis retrieves semantically similar past insights from `vec_insights` (scoped to the same project) to inject relevant prior decisions and learnings as context during analysis.

```bash
# Rich terminal output with score bars and visual indicators
code-insights insights <session_id> --format rich

# JSON output for programmatic use
code-insights insights <session_id> --format json

# Quiet mode for scripting (minimal output)
code-insights insights <session_id> --format quiet
```

The `--format` flag controls terminal output:

| Format | Description |
|--------|-------------|
| `rich` | Score bars, severity dots, emoji headers, dimension breakdown, metrics footer (default) |
| `json` | Machine-readable JSON output |
| `quiet` | Minimal output for scripting |

**Rich format includes:**
- **Score Bars** — visual representation of insight quality scores
- **Severity Dots** — indication of friction/importance levels
- **Emoji Headers** — categorized insight types
- **Dimension Breakdown** — coverage, precision, actionability metrics
- **Metrics Footer** — session statistics and analysis summary

### Queue Management

The analysis queue runs session insights asynchronously to prevent blocking hooks and the UI.

```bash
# Show queue status (pending, processing, batched, completed, failed counts)
code-insights queue status

# Machine-readable JSON output
code-insights queue status --quiet

# Process pending items in foreground
code-insights queue process
code-insights queue process --opencode

# Submit pending queue items as an asynchronous batch job (Mistral or OpenRouter)
code-insights queue process --batch --provider mistral
code-insights queue process --batch --provider openrouter --wait

# Retry failed analysis for a specific session
code-insights queue retry <session_id>

# Retry all failed items
code-insights queue retry --all

# Remove completed/failed items older than N days (default: 7)
code-insights queue prune
code-insights queue prune --days 14
```

**Queue States:**
- `pending` — waiting to be processed
- `processing` — currently running analysis
- `batched` — claimed by an in-flight batch job (`batch_id` set; skipped by background queue workers)
- `completed` — successfully analyzed
- `failed` — analysis failed (retry available)

### Batch Analysis

Run asynchronous batch session analysis (`session` and `prompt_quality` passes) via **Mistral** (`MISTRAL_API_KEY`) or **OpenRouter** (`OPENROUTER_API_KEY`):

```bash
# Interactive setup: select provider, live batch-capable model, reasoning effort, and temperature
code-insights batch config
code-insights batch config --show

# Submit pending queue items as a batch job (async)
code-insights batch submit --provider mistral

# Submit unanalyzed sessions filtered by project/limit and poll until completion
code-insights batch submit --provider openrouter --unanalyzed --project my-app --limit 25 --wait

# Check status of a batch job (or list recent batch jobs)
code-insights batch status
code-insights batch status <batch_id>

# Collect and persist results for completed batch job(s)
code-insights batch collect
code-insights batch collect <batch_id>

# Cancel a batch job and release queued sessions back to pending
code-insights batch cancel <batch_id>
```

**Batch Options & Behavior:**
- `batch config` — Interactive wizard (or `--provider`, `--model`, `--reasoning-effort`, `--temperature`, `--max-tokens`, `--max-input-tokens`, `--poll-interval`, `--show`) that fetches live batch-capable models and persists defaults under `batch` in `~/.code-insights/config.json`.
- `--provider <mistral|openrouter>` — Batch provider (defaults to `config.batch.provider`, then `dashboard.llm.provider`)
- `--model <id>` — Model ID (defaults to `config.batch.model`, then `dashboard.llm.model`, or `mistral-small-latest` / `openai/gpt-4o-mini`)
- `--temperature <n>` / `--reasoning-effort <level>` / `--max-tokens <n>` — Override configured batch sampling/reasoning parameters per run
- `--wait` / `--poll-interval <seconds>` — Poll until completion (default 15s). Pressing `Ctrl+C` (`SIGINT`) stops polling without cancelling the remote job so you can resume with `code-insights batch collect <batch_id>`
- `--unanalyzed`, `--project <name>`, `--limit <n>`, `-q/--quiet` — Filter target sessions or emit JSON output
- **Oversized & Chunked Batches:** Sessions exceeding the single-call input token budget (80,000 tokens) are skipped and left `pending` in `analysis_queue`; requests exceeding provider per-batch limits (`10000` Mistral, `5000` OpenRouter) are automatically split into multiple tracked batch jobs.

### Embeddings

Manage vector embeddings for semantic search over insights and messages. Requires an Ollama instance with an embedding model (e.g., `embeddinggemma-2:440m`).

```bash
# Backfill pending embeddings (insights, messages, or both)
code-insights embeddings backfill
code-insights embeddings backfill --entity insights
code-insights embeddings backfill --entity messages
code-insights embeddings backfill --model embeddinggemma-2:440m --batch-size 50

# Show embedding coverage and vector index stats
code-insights embeddings status

# Force re-compute stale embeddings
code-insights embeddings recompute --all
code-insights embeddings recompute --session-id <session_id>
code-insights embeddings recompute --project-id <project_id>

# KNN similarity search over insight embeddings (for testing/debugging)
code-insights embeddings search "how to handle auth"
code-insights embeddings search "error handling patterns" --top-k 10
```

The `embeddings status` command shows coverage across all vector tables:

| Table | Contents |
|-------|----------|
| `vec_insights` | Insight embeddings |
| `vec_messages` | Message embeddings |

The status output includes coverage percentages, vector dimensions, parent/child chunk relationships, and index health metrics.

**Ollama configuration:**
- Ensure you have Ollama running with the `embeddinggemma-2:440m` model (`ollama pull embeddinggemma-2:440m`).
- Set `OLLAMA_BASE_URL` environment variable to point to your Ollama instance (default: `http://127.0.0.1:11434`)
- The default embedding model is `embeddinggemma-2:440m` (768-dim)

### Prompt Optimization (GEPA)

Automatically evolve insight-generation prompts using multi-objective optimization powered by `@ax-llm/ax`. This uses the GEPA (Genetic-Pareto) algorithm to find prompt variants that maximize coverage, precision, actionability, and brevity.

```bash
# Run GEPA optimization on insight generation prompts
code-insights optimize run

# Customize providers, models, and parameters
code-insights optimize run \
  --provider openai \
  --student-model gpt-4o-mini \
  --teacher-model claude-sonnet-4-20250514 \
  --trials 25 \
  --max-calls 200 \
  --days 30

# Show current optimization state (active version, scores, convergence)
code-insights optimize status

# List all optimization versions
code-insights optimize list

# Apply an optimized prompt version (used for future insight generation)
code-insights optimize apply <version-id>

# A/B compare two prompt versions (default: active vs latest)
code-insights optimize compare
code-insights optimize compare <version-a> <version-b>

# Delete an optimization version
code-insights optimize delete <version-id>
```

**How it works:**
1. Training data is loaded from your synced sessions (last N days, min messages filter)
2. A fast/cheap **student model** generates insights; a strong **teacher model** evaluates them
3. GEPA evolves prompt variants using a multi-objective metric (coverage, precision, actionability, brevity)
4. Results are saved to `~/.code-insights/optimizations/<version-id>/` Pareto frontier artifacts
5. Apply a version to use it for future insight generation

**Optimization objectives (scored 0-1):**
| Objective | Description |
|-----------|-------------|
| `coverage` | % of session content captured in generated insights |
| `precision` | % of insights that are non-trivial (not filler) |
| `actionability` | % of insights with concrete, actionable takeaways |
| `brevity` | inverse of total insight token count (normalized) |

**Supported providers:** `openai`, `anthropic`, `mistral`, `deepseek`, `cohere`, `google-gemini`

**Common flags:**
| Flag | Description | Default |
|------|-------------|---------|
| `--provider` | LLM provider for both student and teacher | `openai` |
| `--student-model` | Fast/cheap model for generating insights | `gpt-4o-mini` |
| `--teacher-model` | Strong model for evaluation | `claude-sonnet-4-20250514` |
| `--trials` | Number of optimization trials | `25` |
| `--seed` | Random seed for reproducibility | `42` |
| `--max-calls` | Max metric calls (cost bound) | `200` |
| `--minibatch` | Minibatch size for GEPA | `6` |
| `--days` | Use sessions from last N days for training | `30` |
| `--min-messages` | Minimum messages per session | `10` |

### Hook Integration

```bash
# Install unified session-end hook (replaces old two-hook system)
code-insights install-hook

# Install only sync hook (no analysis)
code-insights install-hook --sync-only

# Install only analysis hook (no sync)
code-insights install-hook --analysis-only

# Remove all hooks
code-insights uninstall-hook

# Session-end hook entry point (used internally by Claude Code)
code-insights session-end
```

The `session-end` command replaces the previous two-hook system:
1. **Syncs** the session file to SQLite (foreground, ~50-200ms)
2. **Enqueues** the session for async analysis (<1ms)
3. **Spawns** a detached worker process for background analysis
4. **Exits immediately** — hook completes quickly

Worker logs are written to `~/.code-insights/hook-analysis.log`.

### Telemetry

Anonymous usage telemetry is opt-out. No PII is collected.

```bash
code-insights telemetry status   # Check current status
code-insights telemetry disable  # Disable telemetry
code-insights telemetry enable   # Re-enable telemetry
```

Alternatively, set the environment variable:

```bash
CODE_INSIGHTS_TELEMETRY_DISABLED=1 code-insights sync
```

## LLM Configuration

Session analysis (summaries, decisions, learnings, facets), Reflect synthesis, and GEPA prompt optimization require an LLM provider. Configure it via CLI or the dashboard Settings page.

```bash
code-insights config llm
```

**Supported providers:**

| Provider | Models | Requires API Key |
|----------|--------|-----------------|
| Anthropic | claude-opus-4-6, claude-sonnet-4-6, etc. | Yes (`ANTHROPIC_API_KEY`) |
| OpenAI | gpt-4o, gpt-4o-mini, etc. | Yes (`OPENAI_API_KEY`) |
| Google Gemini | gemini-2.0-flash, gemini-2.0-pro, etc. | Yes (`GEMINI_API_KEY`) |
| Mistral | mistral-small-latest, codestral-latest, etc. (supports `batch`) | Yes (`MISTRAL_API_KEY`) |
| OpenRouter | openai/gpt-4o-mini, anthropic/claude-3.5-sonnet, etc. (supports `batch`) | Yes (`OPENROUTER_API_KEY`) |
| Ollama | llama3.2, qwen2.5-coder, etc. | No (local) |

API keys are read from environment variables first (or held in memory for the current session only — never written to disk); provider and model preferences are stored in `~/.code-insights/config.json` (mode `0o600`, readable only by you).

**New dependencies (v4.7.0):**
- `@ax-llm/ax` — GEPA prompt optimization framework
- `sqlite-vec` — Vector similarity search extension for SQLite

## Troubleshooting

### Queue Issues

**Check queue status:**
```bash
code-insights queue status
```

**View worker logs:**
```bash
tail -f ~/.code-insights/hook-analysis.log
```

**Common solutions:**

| Problem | Solution |
|---------|----------|
| Analysis stuck in "processing" | `code-insights queue retry --all` |
| Multiple failed items | Check LLM provider config: `code-insights config llm --show` |
| Hook not triggering | Reinstall: `code-insights uninstall-hook && code-insights install-hook` |
| Worker process issues | Check logs and verify LLM provider connectivity |

**Reset everything:**
```bash
# Clear all queue items and restart
code-insights queue prune --days 0
code-insights sync
```

### Session Analysis

**No insights generated:**
1. Verify LLM provider is configured: `code-insights config llm --show`
2. Check queue status: `code-insights queue status`
3. Try manual analysis: `code-insights insights <session_id> --native`

**Analysis timeouts:**
- Use `--native` flag for local Claude processing
- Check network connectivity for cloud providers
- Verify API key validity

## Development

This is a pnpm workspace monorepo with three packages: `cli`, `dashboard`, and `server`.

```bash
# Clone
git clone https://github.com/melagiri/code-insights.git
cd code-insights

# Install all dependencies
pnpm install

# Build all packages
pnpm build

# Link CLI for local testing
cd cli && npm link
code-insights --version

# Watch mode (CLI only)
cd cli && pnpm dev
```

### Workspace Structure

```
code-insights/
├── cli/        # This package — Node.js CLI, SQLite, providers
├── dashboard/  # Vite + React SPA
└── server/     # Hono API server (serves dashboard + REST API)
```

### Contributing

See [CONTRIBUTING.md](https://github.com/melagiri/code-insights/blob/master/CONTRIBUTING.md) for code style, PR guidelines, and how to add a new source tool provider.

## Privacy

- All session data is stored in `~/.code-insights/data.db` (SQLite) on your machine
- No cloud accounts required
- No data is transmitted anywhere (unless you explicitly use an LLM provider with a remote API key)
- Anonymous telemetry collects only aggregate usage counts — no session content, no file paths

## License

MIT — see [LICENSE](https://github.com/melagiri/code-insights/blob/master/LICENSE) for details.
