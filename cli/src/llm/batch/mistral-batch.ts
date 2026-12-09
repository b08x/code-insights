import { Mistral } from '@mistralai/mistralai';
import { HTTPClient } from '@mistralai/mistralai/lib/http.js';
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

export interface MistralBatchClientOptions {
  apiKey: string;
  maxRequestsPerBatch?: number;
  client?: Mistral;
}

function normalizeMistralStatus(status: string): BatchJobNormalizedStatus {
  switch (status) {
    case 'QUEUED':
      return 'pending';
    case 'RUNNING':
    case 'CANCELLATION_REQUESTED':
      return 'in_progress';
    case 'SUCCESS':
      return 'completed';
    case 'FAILED':
      return 'failed';
    case 'TIMEOUT_EXCEEDED':
      return 'expired';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'in_progress';
  }
}

async function readStreamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      result += decoder.decode(value, { stream: true });
    }
  }
  result += decoder.decode();
  return result;
}

function parseMistralJsonlLine(line: string): BatchResultItem | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const parsed = JSON.parse(trimmed) as {
    custom_id?: string;
    response?: {
      status_code?: number;
      body?: {
        choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
    };
    error?: { message?: string } | string | null;
  };

  const customId = parsed.custom_id ?? '';
  if (!customId) return null;

  if (parsed.error) {
    const errMsg = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message ?? JSON.stringify(parsed.error));
    return {
      customId,
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: errMsg,
    };
  }

  const statusCode = parsed.response?.status_code ?? 200;
  if (statusCode >= 400) {
    return {
      customId,
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: `Mistral batch item failed with HTTP ${statusCode}`,
    };
  }

  const rawContent = parsed.response?.body?.choices?.[0]?.message?.content;
  let content: string | null = null;
  if (typeof rawContent === 'string') {
    content = rawContent;
  } else if (Array.isArray(rawContent)) {
    content = rawContent.map(part => part.text ?? '').join('');
  }

  return {
    customId,
    content,
    inputTokens: parsed.response?.body?.usage?.prompt_tokens ?? 0,
    outputTokens: parsed.response?.body?.usage?.completion_tokens ?? 0,
    error: content === null ? 'Empty response content' : null,
  };
}

export class MistralBatchClient implements BatchClient {
  readonly provider = 'mistral' as const;
  readonly maxRequestsPerBatch: number;
  private readonly client: Mistral;

  constructor(options: MistralBatchClientOptions) {
    this.client =
      options.client ??
      new Mistral({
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
    this.maxRequestsPerBatch = options.maxRequestsPerBatch ?? DEFAULT_MAX_REQUESTS_PER_BATCH.mistral;
  }

  async submit(requests: BatchRequestItem[], options: BatchSubmitOptions): Promise<BatchSubmitResult> {
    const jsonl = requests
      .map(req =>
        JSON.stringify({
          custom_id: req.customId,
          body: {
            model: req.model,
            messages: req.messages,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
            ...(req.reasoningEffort && req.reasoningEffort !== 'none'
              ? { reasoning_effort: req.reasoningEffort }
              : {}),
            ...(req.responseFormat ? { response_format: req.responseFormat } : {}),
          },
        })
      )
      .join('\n');

    const uploaded = await this.client.files.upload({
      file: {
        fileName: 'batch-requests.jsonl',
        content: new TextEncoder().encode(jsonl),
      },
      purpose: 'batch',
    });

    const job = await this.client.batch.jobs.create({
      inputFiles: [uploaded.id],
      model: options.model,
      endpoint: '/v1/chat/completions',
      metadata: options.metadata,
    });

    return {
      remoteJobId: job.id,
      status: normalizeMistralStatus(job.status),
    };
  }

  async getStatus(remoteJobId: string): Promise<BatchJobStatus> {
    const job = await this.client.batch.jobs.get({ jobId: remoteJobId });
    const errors = job.errors?.map(e => e.message).filter(Boolean).join('; ') || null;

    return {
      remoteJobId: job.id,
      status: normalizeMistralStatus(job.status),
      totalRequests: job.totalRequests,
      completedRequests: job.succeededRequests ?? job.completedRequests ?? 0,
      failedRequests: job.failedRequests ?? 0,
      errorMessage: errors,
      outputFileId: job.outputFile ?? null,
      errorFileId: job.errorFile ?? null,
    };
  }

  async getResults(remoteJobId: string): Promise<BatchResultItem[]> {
    const job = await this.client.batch.jobs.get({ jobId: remoteJobId });
    const results: BatchResultItem[] = [];
    const seen = new Set<string>();

    if (job.outputFile) {
      const stream = await this.client.files.download({ fileId: job.outputFile });
      const text = await readStreamToString(stream);
      for (const line of text.split('\n')) {
        const item = parseMistralJsonlLine(line);
        if (item) {
          seen.add(item.customId);
          results.push(item);
        }
      }
    }

    if (job.errorFile) {
      const errStream = await this.client.files.download({ fileId: job.errorFile });
      const errText = await readStreamToString(errStream);
      for (const line of errText.split('\n')) {
        const item = parseMistralJsonlLine(line);
        if (item && !seen.has(item.customId)) {
          seen.add(item.customId);
          results.push({
            ...item,
            error: item.error ?? 'Batch item failed',
          });
        }
      }
    }

    return results;
  }

  async cancel(remoteJobId: string): Promise<BatchJobStatus> {
    const job = await this.client.batch.jobs.cancel({ jobId: remoteJobId });
    return {
      remoteJobId: job.id,
      status: normalizeMistralStatus(job.status),
      totalRequests: job.totalRequests,
      completedRequests: job.succeededRequests ?? job.completedRequests ?? 0,
      failedRequests: job.failedRequests ?? 0,
      errorMessage: null,
      outputFileId: job.outputFile ?? null,
      errorFileId: job.errorFile ?? null,
    };
  }
}
