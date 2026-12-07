import type { BatchReasoningEffort } from '../../types.js';

export type BatchProvider = 'mistral' | 'openrouter';

export interface BatchMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface BatchRequestItem {
  customId: string;
  model: string;
  messages: BatchMessage[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: BatchReasoningEffort;
  responseFormat?: { type: 'json_object' };
}

export type BatchJobNormalizedStatus =
  | 'pending'
  | 'validating'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface BatchJobStatus {
  remoteJobId: string;
  status: BatchJobNormalizedStatus;
  totalRequests: number;
  completedRequests: number;
  failedRequests: number;
  errorMessage?: string | null;
  outputFileId?: string | null;
  errorFileId?: string | null;
  actualCostUsd?: number | null;
}

export interface BatchResultItem {
  customId: string;
  content: string | null;
  inputTokens: number;
  outputTokens: number;
  error?: string | null;
}

export interface BatchSubmitOptions {
  model: string;
  metadata?: Record<string, string>;
}

export interface BatchSubmitResult {
  remoteJobId: string;
  status: BatchJobNormalizedStatus;
}

export interface BatchClient {
  readonly provider: BatchProvider;
  readonly maxRequestsPerBatch: number;
  submit(requests: BatchRequestItem[], options: BatchSubmitOptions): Promise<BatchSubmitResult>;
  getStatus(remoteJobId: string): Promise<BatchJobStatus>;
  getResults(remoteJobId: string): Promise<BatchResultItem[]>;
  cancel(remoteJobId: string): Promise<BatchJobStatus>;
}

export const DEFAULT_MAX_REQUESTS_PER_BATCH: Record<BatchProvider, number> = {
  mistral: 10000,
  openrouter: 5000,
};

export function isTerminalBatchStatus(status: BatchJobNormalizedStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'expired';
}
