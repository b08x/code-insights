# Plan: Batch Analysis Processing (Mistral & OpenRouter)

## Solution Approach

Add an asynchronous batch processing subsystem for session analysis (`session` and `prompt_quality` passes) supporting **Mistral** (`@mistralai/mistralai`) and **OpenRouter** (`@openrouter/sdk`). The existing real-time `fetch()`-based `chat()` clients in `cli/src/llm/providers/mistral.ts` and `cli/src/llm/providers/openrouter.ts` remain untouched; batch transport is isolated behind a shared `BatchClient` interface.

Batch jobs and per-request items are persisted in SQLite (`batch_jobs` and `batch_items`, schema V19) and linked to `analysis_queue` so background `session-end` hooks (`claimNext()` / `resetStale()`) never steal or reset in-flight batched sessions. Users can trigger batching via `code-insights queue process --batch` or `code-insights batch submit|status|collect|cancel`, with `--wait` polling (and graceful `SIGINT` handling) or async submit-and-collect.

## Ordered Implementation Steps

### Step 1: Add SDK Dependencies
- **Files**: `cli/package.json`, `pnpm-lock.yaml`
- **Details**: Install `@mistralai/mistralai` and `@openrouter/sdk` in `@code-insights/cli`. Keep existing `fetch()` implementations in `cli/src/llm/providers/mistral.ts` and `cli/src/llm/providers/openrouter.ts` unchanged.
- **Verification**: `pnpm --filter @code-insights/cli build` succeeds and `cli/package.json` lists both SDK dependencies.

### Step 2: SQLite Schema Migration (V19) & Queue/Batch DB Layer
- **Files**: `cli/src/db/schema.ts`, `cli/src/db/migrate.ts`, `cli/src/db/queue.ts`, `cli/src/db/batch.ts` (new), `cli/src/types.ts`
- **Details**:
  - Bump `CURRENT_SCHEMA_VERSION` to `19` and add migration creating:
    - `batch_jobs` (`id`, `provider`, `model`, `remote_job_id`, `status`, `total_requests`, `completed_requests`, `failed_requests`, `estimated_cost_usd`, `actual_cost_usd`, `error_message`, `created_at`, `updated_at`, `completed_at`).
    - `batch_items` (`custom_id` PK, `batch_id` FK, `session_id`, `pass` `'session'|'prompt_quality'`, `prompt_version_id`, `student_identity`, `status`, `error_message`).
    - `batch_id TEXT` column (or `'batched'` status) on `analysis_queue`.
  - Update `claimNext()` and `resetStale()` in `cli/src/db/queue.ts` to exclude rows where `batch_id IS NOT NULL` (or `status = 'batched'`).
  - Implement `cli/src/db/batch.ts` CRUD: `createBatchJob`, `addBatchItems`, `updateBatchJobStatus`, `getBatchJob`, `listBatchJobs`, `getBatchItems`, `markBatchItemResult`, `releaseBatchQueueItems`.
- **Verification**: Unit tests in `cli/src/db/__tests__/batch.test.ts` and `cli/src/db/__tests__/queue.test.ts` verify V19 migration, `claimNext()`/`resetStale()` skipping batched items, and `releaseBatchQueueItems` restoring `'pending'`. (`pnpm --filter @code-insights/cli test`)

### Step 3: Unified `BatchClient` & Provider Adapters
- **Files**: `cli/src/llm/batch/types.ts` (new), `cli/src/llm/batch/mistral-batch.ts` (new), `cli/src/llm/batch/openrouter-batch.ts` (new), `cli/src/llm/batch/index.ts` (new)
- **Details**:
  - Define `BatchClient` interface (`submit(requests, options)`, `getStatus(remoteJobId)`, `getResults(remoteJobId)`, `cancel(remoteJobId)`), plus normalized `BatchRequestItem`, `BatchJobStatus`, and `BatchResultItem` types and provider `maxRequestsPerBatch` limits.
  - Implement `MistralBatchClient` using `@mistralai/mistralai`: serialize requests to JSONL (`custom_id`, `body` with `model`, `messages`, `temperature`), `client.files.upload({ file, purpose: 'batch' })`, `client.batch.jobs.create({ inputFiles, model, endpoint: '/v1/chat/completions' })`, `client.batch.jobs.get()`, `client.files.download()` + JSONL parsing, and `client.batch.jobs.cancel()`.
  - Implement `OpenRouterBatchClient` using `@openrouter/sdk`: `openRouter.batch.createBatches({ batchSubmitBody: { endpoint: '/v1/chat/completions', model, requests } })`, `openRouter.batch.getBatches({ id })` for status & terminal `results`, and `cancel` handling (checking SDK support for in-flight cancellation vs local release).
  - Resolve API keys via `resolveApiKey()` in `cli/src/llm/client.ts`.
- **Verification**: Unit tests with mocked `@mistralai/mistralai` and `@openrouter/sdk` clients verifying JSONL serialization, request mapping, status normalization, result parsing, and error handling. (`pnpm --filter @code-insights/cli test`)

### Step 4: Batch Request Builder & Result Collector (Pipeline Integration)
- **Files**: `cli/src/analysis/batch-runner.ts` (new), `cli/src/analysis/pipeline.ts` (extract/reuse prompt-building & persistence helpers as needed)
- **Details**:
  - **Request building (`prepareBatchRequests`)**:
    - Load target sessions (from `analysis_queue` `'pending'` or `--unanalyzed` / `--project` / `--limit`).
    - Format transcript and estimate tokens; if a session exceeds `maxInputTokens` (requiring multi-chunk + merge), skip it, log an informative message, and leave it `'pending'` in `analysis_queue`.
    - For eligible sessions, build independent single-call `session` (`<sessionId>:session`) and `prompt_quality` (`<sessionId>:prompt_quality`) prompts using existing SFL prompt builders (`prompts.ts`) and schemas, recording `promptVersionId` and `studentIdentity` on each `batch_items` row.
    - Compute an estimated cost (`estimatedCostUsd`) from the estimated input tokens (plus conservative output estimate) and model pricing (accounting for batch pricing/discount when known), store it on `batch_jobs.estimated_cost_usd`, and include it in the batch submit/status response metadata.
    - Split request list into chunks if total requests exceed the provider's `maxRequestsPerBatch`, creating one `batch_jobs` row per chunk.
  - **Result collection (`collectBatchResults`)**:
    - Fetch remote results via `BatchClient.getResults()`, parse with existing `parseAnalysisResponse` / `parsePromptQualityResponse`, persist insights, update session title, and record `analysis_usage` + `calculateAnalysisCost()` (and persist `actual_cost_usd` on `batch_jobs`, returning both `estimatedCostUsd` and `actualCostUsd` in the batch response metadata).
    - Per-session resolution: if all submitted passes for a session succeed, call `markCompleted(sessionId)`; if any pass fails or is missing, call `markFailed(sessionId, reason)` (or reset to `'pending'` per retry policy).
- **Verification**: Unit tests in `cli/src/analysis/__tests__/batch-runner.test.ts` covering: oversized session skipping, multi-batch chunking, `session` + `prompt_quality` request building, and partial-failure collection/DB persistence. (`pnpm --filter @code-insights/cli test`)

### Step 5: CLI Commands & `--wait` / `SIGINT` Polling
- **Files**: `cli/src/commands/batch.ts` (new), `cli/src/commands/queue.ts`, `cli/src/index.ts`, `cli/src/analysis/queue-worker.ts`
- **Details**:
  - Add `code-insights batch` command group:
    - `batch submit` (`--provider mistral|openrouter`, `--model <id>`, `--wait`, `--poll-interval <seconds>`, `--unanalyzed`, `--project <name>`, `--limit <n>`)
    - `batch status [batchId]`
    - `batch collect [batchId]`
    - `batch cancel <batchId>`
  - Add `--batch` (and forwarding flags `--provider`, `--model`, `--wait`, `--poll-interval`) to `code-insights queue process`.
  - In `--wait` mode, poll `getStatus()` at `--poll-interval` (default 15s) until terminal state, then run `collectBatchResults()`. Attach a `SIGINT` handler that stops polling cleanly, prints the persisted `batchId` and `code-insights batch collect <batchId>` instructions, and exits without cancelling the remote job or losing state.
- **Verification**: CLI command unit tests (`cli/src/commands/__tests__/batch.test.ts`), `pnpm --filter @code-insights/cli build`, and `pnpm test`.

## Risks & Open Questions

1. **OpenRouter in-flight cancellation**: Context7 docs for `@openrouter/sdk` show `openRouter.batch.delete()` only deletes batches in a terminal status (returning HTTP 409 if in progress). During implementation, verify the installed `@openrouter/sdk` version for any `cancel` method or REST endpoint; if OpenRouter does not support cancelling an in-progress batch remotely, `batch cancel` for OpenRouter should mark the local `batch_jobs` row `'cancelled'`, release `analysis_queue` items back to `'pending'`, and warn the user that the remote OpenRouter job may still finish.
2. **OpenRouter `results` shape & usage fields**: Verify exact TypeScript types of `getBatches()` `results` items in `@openrouter/sdk` once installed so `customId`, response content, and token `usage` are mapped accurately.
3. **Mistral / OpenRouter per-batch limits**: Confirm current provider limits (e.g., Mistral batch file/request limits and OpenRouter per-batch request limits) and make chunk size configurable for testing.
