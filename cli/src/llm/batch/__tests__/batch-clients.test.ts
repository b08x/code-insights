import { describe, it, expect, vi } from 'vitest';
import { MistralBatchClient } from '../mistral-batch.js';
import { OpenRouterBatchClient } from '../openrouter-batch.js';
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
});
