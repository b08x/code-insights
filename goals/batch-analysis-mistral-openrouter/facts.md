# Facts: Batch Analysis Processing (Mistral & OpenRouter)

- The CLI package includes `@mistralai/mistralai` and `@openrouter/sdk` dependencies for batch transport while existing real-time `fetch()` `chat()` implementations in `mistral.ts` and `openrouter.ts` remain unchanged.
- A shared `BatchClient` interface (`submit`, `getStatus`, `getResults`, `cancel`) has concrete adapters for Mistral (JSONL file upload + `batch.jobs.create/get/cancel` + `files.download`) and OpenRouter (`batch.createBatches` + status/results polling + cancel).
- SQLite schema adds `batch_jobs` and `batch_items` tables and links `analysis_queue` items via `batch_id` (or `'batched'` status) so `claimNext()` and `resetStale()` never claim or reset in-flight batched sessions.
- Batch request building emits independent single-call requests for both `session` and `prompt_quality` passes (`customId` `'<sessionId>:session'` and `'<sessionId>:prompt_quality'`) using the same SFL prompt builders and schemas as the standard pipeline.
- Oversized sessions that exceed `maxInputTokens` and require multi-chunk plus sequential merge are skipped by batch submission and left `'pending'` in `analysis_queue` with an informative log message.
- Users can run batch analysis via `code-insights queue process --batch` or `code-insights batch submit|status|collect|cancel`, with optional `--provider mistral|openrouter`, `--model <id>`, `--wait`, `--poll-interval`, `--unanalyzed`, `--project <name>`, and `--limit <n>` flags.
- When `--wait` is used, the CLI polls until the batch completes and handles `SIGINT` gracefully by leaving the batch job persisted in SQLite so `batch collect` can finish it later.
- On `batch collect`, results are parsed with the existing response parsers and persisted (insights, session title, `analysis_usage` with cost calculation); sessions where all submitted passes succeed are marked `'completed'`, while sessions with failed or missing passes are returned to `'pending'` or marked failed via `markFailed`.
- Running `code-insights batch cancel <batchId>` cancels the remote provider job, updates the `batch_jobs` status to `'cancelled'`, and releases any linked `analysis_queue` items back to `'pending'`.
- If a batch request set exceeds a provider's per-batch limit, it is automatically split into multiple batch jobs and tracked cleanly.
