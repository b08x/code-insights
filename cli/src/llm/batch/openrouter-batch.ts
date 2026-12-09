import { OpenRouter } from '@openrouter/sdk';
import { HTTPClient } from '@openrouter/sdk/lib/http.js';
import type { BatchObject } from '@openrouter/sdk/models/batchobject.js';
import type { BatchResult } from '@openrouter/sdk/models/batchresult.js';
import { http1Fetch } from './http1-fetch.js';
import {
  DEFAULT_MAX_REQUESTS_PER_BATCH,
  type BatchClient,
  type BatchJobNormalizedStatus,
  type BatchJobStatus,
  type BatchRequestItem,
  type BatchResultItem,
  type BatchSubmitOptions,
  type BatchSubmitResult,
} from './types.js';

export interface OpenRouterBatchClientOptions {
  apiKey: string;
  maxRequestsPerBatch?: number;
  client?: OpenRouter;
}

function normalizeOpenRouterStatus(status: string): BatchJobNormalizedStatus {
  switch (status) {
    case 'validating':
      return 'validating';
    case 'in_progress':
    case 'finalizing':
    case 'cancelling':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'in_progress';
  }
}

function mapOpenRouterResult(item: BatchResult): BatchResultItem {
  if (item.error) {
    return {
      customId: item.customId,
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: item.error.message,
    };
  }

  const resp = item.response;
  if (!resp) {
    return {
      customId: item.customId,
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: 'Missing response payload',
    };
  }

  if (resp.statusCode >= 400) {
    return {
      customId: item.customId,
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: `OpenRouter batch item failed with HTTP ${resp.statusCode}`,
    };
  }

  const body = resp.body as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null } }>;
    usage?: { promptTokens?: number; completionTokens?: number; prompt_tokens?: number; completion_tokens?: number };
  };

  const rawContent = body.choices?.[0]?.message?.content;
  let content: string | null = null;
  if (typeof rawContent === 'string') {
    content = rawContent;
  } else if (Array.isArray(rawContent)) {
    content = rawContent.map(part => part.text ?? '').join('');
  }

  const inputTokens = body.usage?.promptTokens ?? body.usage?.prompt_tokens ?? 0;
  const outputTokens = body.usage?.completionTokens ?? body.usage?.completion_tokens ?? 0;

  return {
    customId: item.customId,
    content,
    inputTokens,
    outputTokens,
    error: content === null ? 'Empty response content' : null,
  };
}

function toBatchJobStatus(batch: BatchObject): BatchJobStatus {
  return {
    remoteJobId: batch.id,
    status: normalizeOpenRouterStatus(batch.status),
    totalRequests: batch.requestCounts.total,
    completedRequests: batch.requestCounts.completed,
    failedRequests: batch.requestCounts.failed,
    errorMessage: batch.error?.message ?? null,
    actualCostUsd: batch.usage?.cost ?? null,
  };
}

export class OpenRouterBatchClient implements BatchClient {
  readonly provider = 'openrouter' as const;
  readonly maxRequestsPerBatch: number;
  private readonly client: OpenRouter;

  constructor(options: OpenRouterBatchClientOptions) {
    this.client =
      options.client ??
      new OpenRouter({
        apiKey: options.apiKey,
        httpClient: new HTTPClient({ fetcher: http1Fetch }),
        retryConfig: {
          strategy: 'backoff',
          backoff: {
            initialInterval: 500,
            maxInterval: 10000,
            exponent: 2,
            maxElapsedTime: 30000,
          },
          retryConnectionErrors: true,
        },
      });
    this.maxRequestsPerBatch = options.maxRequestsPerBatch ?? DEFAULT_MAX_REQUESTS_PER_BATCH.openrouter;
  }

  async submit(requests: BatchRequestItem[], options: BatchSubmitOptions): Promise<BatchSubmitResult> {
    const batch = await this.client.batch.createBatches({
      batchSubmitBody: {
        endpoint: '/v1/chat/completions',
        model: options.model,
        requests: requests.map(req => ({
          customId: req.customId,
          body: {
            model: req.model,
            messages: req.messages,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
            ...(req.reasoningEffort !== undefined
              ? { reasoning: { effort: req.reasoningEffort } }
              : {}),
            ...(req.responseFormat ? { response_format: req.responseFormat } : {}),
          },
        })),
      },
    });

    return {
      remoteJobId: batch.id,
      status: normalizeOpenRouterStatus(batch.status),
    };
  }

  async getStatus(remoteJobId: string): Promise<BatchJobStatus> {
    const batch = await this.client.batch.getBatches({ id: remoteJobId });
    return toBatchJobStatus(batch);
  }

  async getResults(remoteJobId: string): Promise<BatchResultItem[]> {
    const batch = await this.client.batch.getBatches({ id: remoteJobId });
    if (batch.results && batch.results.length > 0) {
      return batch.results.map(mapOpenRouterResult);
    }

    const collected: BatchResultItem[] = [];
    const pages = await this.client.batch.getResults({ id: remoteJobId });
    for await (const page of pages) {
      const items = (page as { result?: { data?: BatchResult[] }; data?: BatchResult[] })?.result?.data
        ?? (page as { data?: BatchResult[] })?.data
        ?? [];
      for (const item of items) {
        collected.push(mapOpenRouterResult(item));
      }
    }
    return collected;
  }

  async cancel(remoteJobId: string): Promise<BatchJobStatus> {
    const batch = await this.client.batch.cancel({ id: remoteJobId });
    return toBatchJobStatus(batch);
  }
}
