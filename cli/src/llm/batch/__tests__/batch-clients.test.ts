import { describe, it, expect, vi } from 'vitest';
import { MistralBatchClient } from '../mistral-batch.js';
import { OpenRouterBatchClient } from '../openrouter-batch.js';
import {
  fetchMistralBatchModels,
  fetchOpenRouterBatchModels,
  formatBatchModelLabel,
} from '../models.js';
import type { BatchRequestItem } from '../types.js';

function makeStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

const sampleRequests: BatchRequestItem[] = [
  {
    customId: 's1:session',
    model: 'mistral-small-latest',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ],
    temperature: 0.2,
    responseFormat: { type: 'json_object' },
  },
];

describe('MistralBatchClient', () => {
  it('uploads JSONL file and creates batch job', async () => {
    const upload = vi.fn().mockResolvedValue({ id: 'file-123' });
    const create = vi.fn().mockResolvedValue({ id: 'job-456', status: 'QUEUED' });
    const mockClient = {
      files: { upload, download: vi.fn() },
      batch: { jobs: { create, get: vi.fn(), cancel: vi.fn() } },
    } as any;

    const client = new MistralBatchClient({ apiKey: 'test-key', client: mockClient });
    const res = await client.submit(sampleRequests, { model: 'mistral-small-latest' });

    expect(res).toEqual({ remoteJobId: 'job-456', status: 'pending' });
    expect(upload).toHaveBeenCalledTimes(1);
    const uploadedArg = upload.mock.calls[0][0];
    expect(uploadedArg.purpose).toBe('batch');
    const uploadedJsonl = new TextDecoder().decode(uploadedArg.file.content);
    const parsedLine = JSON.parse(uploadedJsonl);
    expect(parsedLine.custom_id).toBe('s1:session');
    expect(parsedLine.body.model).toBe('mistral-small-latest');
    expect(parsedLine.body.response_format).toEqual({ type: 'json_object' });

    expect(create).toHaveBeenCalledWith({
      inputFiles: ['file-123'],
      model: 'mistral-small-latest',
      endpoint: '/v1/chat/completions',
      metadata: undefined,
    });
  });

  it('normalizes status and parses output + error JSONL streams', async () => {
    const get = vi.fn().mockResolvedValue({
      id: 'job-456',
      status: 'SUCCESS',
      totalRequests: 2,
      succeededRequests: 1,
      failedRequests: 1,
      errors: [],
      outputFile: 'out-1',
      errorFile: 'err-1',
    });
    const download = vi.fn().mockImplementation(async ({ fileId }: { fileId: string }) => {
      if (fileId === 'out-1') {
        return makeStream(
          JSON.stringify({
            custom_id: 's1:session',
            response: {
              status_code: 200,
              body: {
                choices: [{ message: { content: '{"title":"Ok"}' } }],
                usage: { prompt_tokens: 100, completion_tokens: 50 },
              },
            },
          }) + '\n'
        );
      }
      return makeStream(
        JSON.stringify({
          custom_id: 's2:session',
          error: { message: 'Context too long' },
        }) + '\n'
      );
    });
    const cancel = vi.fn().mockResolvedValue({
      id: 'job-456',
      status: 'CANCELLED',
      totalRequests: 2,
      succeededRequests: 0,
      failedRequests: 0,
      errors: [],
    });

    const mockClient = {
      files: { upload: vi.fn(), download },
      batch: { jobs: { create: vi.fn(), get, cancel } },
    } as any;

    const client = new MistralBatchClient({ apiKey: 'test-key', client: mockClient });
    const status = await client.getStatus('job-456');
    expect(status.status).toBe('completed');
    expect(status.completedRequests).toBe(1);
    expect(status.failedRequests).toBe(1);

    const results = await client.getResults('job-456');
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      customId: 's1:session',
      content: '{"title":"Ok"}',
      inputTokens: 100,
      outputTokens: 50,
      error: null,
    });
    expect(results[1]).toEqual({
      customId: 's2:session',
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: 'Context too long',
    });

    const cancelled = await client.cancel('job-456');
    expect(cancelled.status).toBe('cancelled');
  });
});

describe('OpenRouterBatchClient', () => {
  it('submits batch, normalizes status, parses results, and cancels', async () => {
    const createBatches = vi.fn().mockResolvedValue({
      id: 'or-batch-1',
      status: 'validating',
    });
    const getBatches = vi.fn().mockResolvedValue({
      id: 'or-batch-1',
      status: 'completed',
      requestCounts: { total: 2, completed: 1, failed: 1 },
      error: null,
      usage: { cost: 0.0042, promptTokens: 200, completionTokens: 80, totalTokens: 280 },
      results: [
        {
          id: 'r1',
          customId: 's1:session',
          error: null,
          response: {
            statusCode: 200,
            requestId: 'req-1',
            body: {
              choices: [{ message: { content: '{"summary":"Done"}' } }],
              usage: { promptTokens: 200, completionTokens: 80 },
            },
          },
        },
        {
          id: 'r2',
          customId: 's1:prompt_quality',
          error: { message: 'Provider timeout', param: null, type: 'timeout' },
          response: null,
        },
      ],
    });
    const cancel = vi.fn().mockResolvedValue({
      id: 'or-batch-1',
      status: 'cancelled',
      requestCounts: { total: 2, completed: 0, failed: 0 },
      error: null,
      usage: null,
      results: null,
    });

    const mockClient = {
      batch: { createBatches, getBatches, cancel, getResults: vi.fn() },
    } as any;

    const client = new OpenRouterBatchClient({ apiKey: 'or-key', client: mockClient });
    const sub = await client.submit(sampleRequests, { model: 'openai/gpt-4o-mini' });
    expect(sub).toEqual({ remoteJobId: 'or-batch-1', status: 'validating' });

    const status = await client.getStatus('or-batch-1');
    expect(status.status).toBe('completed');
    expect(status.actualCostUsd).toBeCloseTo(0.0042);

    const results = await client.getResults('or-batch-1');
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      customId: 's1:session',
      content: '{"summary":"Done"}',
      inputTokens: 200,
      outputTokens: 80,
      error: null,
    });
    expect(results[1]).toEqual({
      customId: 's1:prompt_quality',
      content: null,
      inputTokens: 0,
      outputTokens: 0,
      error: 'Provider timeout',
    });

    const cancelled = await client.cancel('or-batch-1');
    expect(cancelled.status).toBe('cancelled');
  });

  it('forwards reasoningEffort in OpenRouter and Mistral batch requests', async () => {
    const createBatches = vi.fn().mockResolvedValue({ id: 'or-r', status: 'validating' });
    const orClient = new OpenRouterBatchClient({
      apiKey: 'or-key',
      client: { batch: { createBatches } } as any,
    });
    await orClient.submit(
      [{ ...sampleRequests[0], reasoningEffort: 'medium', temperature: 0.4 }],
      { model: 'deepseek/deepseek-v4.1-flash:batch' }
    );
    expect(createBatches.mock.calls[0][0].batchSubmitBody.requests[0].body.reasoning).toEqual({
      effort: 'medium',
    });
    expect(createBatches.mock.calls[0][0].batchSubmitBody.requests[0].body.temperature).toBe(0.4);

    const upload = vi.fn().mockResolvedValue({ id: 'f-1' });
    const create = vi.fn().mockResolvedValue({ id: 'm-r', status: 'QUEUED' });
    const mistralClient = new MistralBatchClient({
      apiKey: 'm-key',
      client: { files: { upload }, batch: { jobs: { create } } } as any,
    });
    await mistralClient.submit(
      [{ ...sampleRequests[0], reasoningEffort: 'high', temperature: 0.5 }],
      { model: 'magistral-medium-latest' }
    );
    const jsonl = JSON.parse(new TextDecoder().decode(upload.mock.calls[0][0].file.content));
    expect(jsonl.body.reasoning_effort).toBe('high');
    expect(jsonl.body.temperature).toBe(0.5);
  });
});

describe('fetchBatchModels', () => {
  it('filters OpenRouter :batch models and extracts pricing, context, reasoning, and latency', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 'deepseek/deepseek-v4.1-flash:batch',
            name: 'DeepSeek Batch',
            context_length: 128000,
            pricing: { prompt: '0.0000015', completion: '0.0000075' },
            supported_parameters: ['temperature', 'reasoning_effort'],
            reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
            latency: 420,
          },
          { id: 'openai/gpt-4o', name: 'Non-batch model', supported_parameters: ['temperature'] },
        ],
      }),
    }) as any;

    const res = await fetchOpenRouterBatchModels('key', mockFetch);
    expect(res.live).toBe(true);
    expect(res.models).toEqual([
      {
        id: 'deepseek/deepseek-v4.1-flash:batch',
        name: 'DeepSeek Batch',
        supportsReasoning: true,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        contextLength: 128000,
        inputCostPer1M: 1.5,
        outputCostPer1M: 7.5,
        latencyMs: 420,
      },
    ]);
    expect(formatBatchModelLabel(res.models[0])).toBe(
      'deepseek/deepseek-v4.1-flash:batch [128k | $1.50/$7.50/1M | 420ms | reasoning]'
    );
  });

  it('sorts OpenRouter :batch models from lowest prompt cost to highest with larger context first on ties', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 'expensive/model:batch',
            context_length: 1000000,
            pricing: { prompt: '0.000002', completion: '0.000008' },
          },
          {
            id: 'cheap/small-ctx:batch',
            context_length: 128000,
            pricing: { prompt: '0.00000005', completion: '0.0000002' },
          },
          {
            id: 'cheap/large-ctx:batch',
            context_length: 1048576,
            pricing: { prompt: '0.00000005', completion: '0.0000002' },
          },
          {
            id: 'unpriced/model:batch',
            context_length: 256000,
          },
        ],
      }),
    }) as any;

    const res = await fetchOpenRouterBatchModels('key', mockFetch);
    expect(res.models.map(m => m.id)).toEqual([
      'cheap/large-ctx:batch',
      'cheap/small-ctx:batch',
      'expensive/model:batch',
      'unpriced/model:batch',
    ]);
  });

  it('filters non-chat/deprecated Mistral models and enriches pricing, context, and reasoning', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: 'mistral-embed', capabilities: { completion_chat: false } },
          { id: 'mistral-old', deprecation: '2026-01-01', capabilities: { completion_chat: true } },
          {
            id: 'mistral-large-latest',
            max_context_length: 128000,
            default_model_temperature: 0.3,
            capabilities: { completion_chat: true, reasoning: false },
          },
          {
            id: 'magistral-medium-latest',
            max_context_length: 128000,
            capabilities: { completion_chat: true, reasoning: true },
          },
        ],
      }),
    }) as any;

    const res = await fetchMistralBatchModels('m-key', mockFetch);
    expect(res.live).toBe(true);
    expect(res.models.map(m => m.id)).toEqual(['magistral-medium-latest', 'mistral-large-latest']);
    expect(res.models[0].supportsReasoning).toBe(true);
    expect(res.models[1].supportsReasoning).toBe(false);
    expect(res.models[1].inputCostPer1M).toBe(2.0);
    expect(res.models[1].outputCostPer1M).toBe(6.0);
    expect(res.models[1].defaultTemperature).toBe(0.3);
  });
});
