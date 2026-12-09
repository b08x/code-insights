# Goal: Batch Analysis Processing (Mistral & OpenRouter)

Implement an optional asynchronous batch processing mode for session analysis (`session` and `prompt_quality` passes) using the official `@mistralai/mistralai` and `@openrouter/sdk` TypeScript SDKs. Batch jobs and per-request items are persisted in SQLite (`batch_jobs` and `batch_items`) and coordinated with `analysis_queue`, allowing users to run `code-insights queue process --batch` or `code-insights batch submit|status|collect|cancel` with `--wait` polling (graceful `SIGINT`) or async submit-and-collect.

## Shared Understanding & Execution Plan

- **Facts**: [facts.md](facts.md) ([facts.meta.json](facts.meta.json))
- **Execution Plan**: [plan.md](plan.md)

## Done Condition

- All accepted facts in [facts.md](facts.md) are implemented according to [plan.md](plan.md).
- Every fact with `automatedVerification: true` is covered by passing automated tests (`pnpm --filter @code-insights/cli test`).
- `pnpm --filter @code-insights/cli build` and `pnpm test` pass with zero errors.
