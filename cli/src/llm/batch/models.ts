import { getModelPricing } from '../../utils/pricing.js';
import { loadLLMConfig, resolveApiKey } from '../client.js';
import type { BatchProvider } from './types.js';

export interface BatchModelInfo {
  id: string;
  name: string;
  supportsReasoning: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string;
  contextLength?: number;
  inputCostPer1M?: number;
  outputCostPer1M?: number;
  latencyMs?: number;
  defaultTemperature?: number;
}

const KNOWN_MISTRAL_PRICED_RE = /^(mistral-large|mistral-medium|mistral-small|codestral)/i;

function lookupMistralPricing(modelId: string): { inputCostPer1M?: number; outputCostPer1M?: number } {
  if (!KNOWN_MISTRAL_PRICED_RE.test(modelId)) return {};
  const p = getModelPricing(modelId);
  return {
    inputCostPer1M: p.input,
    outputCostPer1M: p.output,
  };
}

const FALLBACK_MISTRAL_BATCH_MODELS: BatchModelInfo[] = [
  { id: 'mistral-large-latest', name: 'Mistral Large (Latest)', supportsReasoning: false, contextLength: 128000, inputCostPer1M: 2.0, outputCostPer1M: 6.0 },
  { id: 'mistral-medium-latest', name: 'Mistral Medium (Latest)', supportsReasoning: false, contextLength: 128000, inputCostPer1M: 0.4, outputCostPer1M: 1.2 },
  { id: 'mistral-small-latest', name: 'Mistral Small (Latest)', supportsReasoning: false, contextLength: 128000, inputCostPer1M: 0.2, outputCostPer1M: 0.6 },
  { id: 'codestral-latest', name: 'Codestral (Latest)', supportsReasoning: false, contextLength: 256000, inputCostPer1M: 0.3, outputCostPer1M: 0.9, defaultTemperature: 0.3 },
  { id: 'magistral-medium-latest', name: 'Magistral Medium (Reasoning)', supportsReasoning: true, contextLength: 128000 },
  { id: 'magistral-small-latest', name: 'Magistral Small (Reasoning)', supportsReasoning: true, contextLength: 128000 },
];

const FALLBACK_OPENROUTER_BATCH_MODELS: BatchModelInfo[] = [
  { id: 'deepseek/deepseek-v4.1-flash:batch', name: 'DeepSeek V4.1 Flash (Batch)', supportsReasoning: true },
  { id: 'google/gemini-3.8-flash:batch', name: 'Gemini 3.8 Flash (Batch)', supportsReasoning: true },
  { id: 'qwen/qwen3.8-27b:batch', name: 'Qwen 3.8 27B (Batch)', supportsReasoning: true },
  { id: 'anthropic/claude-haiku-5.5:batch', name: 'Claude Haiku 5.5 (Batch)', supportsReasoning: true },
  { id: 'z-ai/glm-5.3-flash:batch', name: 'GLM 5.3 Flash (Batch)', supportsReasoning: true },
];

interface OpenRouterModelEntry {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
  };
  supported_parameters?: string[];
  reasoning?: {
    mandatory?: boolean;
    supported_efforts?: string[];
    default_effort?: string;
  };
  latency?: number;
}

interface MistralModelEntry {
  id: string;
  name?: string;
  max_context_length?: number;
  deprecation?: string | null;
  default_model_temperature?: number | null;
  capabilities?: {
    completion_chat?: boolean;
    reasoning?: boolean;
  };
}

const NON_CHAT_MISTRAL_RE = /embed|ocr|moderation|voxtral|scribe|classify|audio/i;

function parsePerMillionPrice(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const perToken = Number(raw);
  if (!Number.isFinite(perToken) || perToken < 0) return undefined;
  return Math.round(perToken * 1_000_000 * 10000) / 10000;
}

export async function fetchOpenRouterBatchModels(
  apiKey?: string,
  fetchFn: typeof fetch = fetch
): Promise<{ models: BatchModelInfo[]; live: boolean }> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetchFn('https://openrouter.ai/api/v1/models', {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return { models: FALLBACK_OPENROUTER_BATCH_MODELS, live: false };
    }

    const payload = (await res.json()) as { data?: OpenRouterModelEntry[] };
    const entries = (payload.data ?? []).filter(m => m.id.endsWith(':batch'));
    if (entries.length === 0) {
      return { models: FALLBACK_OPENROUTER_BATCH_MODELS, live: false };
    }

    const models: BatchModelInfo[] = entries.map(m => {
      const inputCostPer1M = parsePerMillionPrice(m.pricing?.prompt);
      const outputCostPer1M = parsePerMillionPrice(m.pricing?.completion);
      return {
        id: m.id,
        name: m.name ?? m.id,
        supportsReasoning: Boolean(
          m.reasoning ||
            m.supported_parameters?.includes('reasoning_effort') ||
            m.supported_parameters?.includes('reasoning')
        ),
        ...(m.reasoning?.supported_efforts?.length ? { supportedEfforts: m.reasoning.supported_efforts } : {}),
        ...(m.reasoning?.default_effort ? { defaultEffort: m.reasoning.default_effort } : {}),
        ...(m.context_length ? { contextLength: m.context_length } : {}),
        ...(inputCostPer1M !== undefined ? { inputCostPer1M } : {}),
        ...(outputCostPer1M !== undefined ? { outputCostPer1M } : {}),
        ...(typeof m.latency === 'number' ? { latencyMs: Math.round(m.latency) } : {}),
      };
    });

    // Sort from lowest prompt cost to highest, preferring larger context windows on ties
    models.sort((a, b) => {
      const aCost = a.inputCostPer1M ?? Number.POSITIVE_INFINITY;
      const bCost = b.inputCostPer1M ?? Number.POSITIVE_INFINITY;
      if (aCost !== bCost) return aCost - bCost;
      const aCtx = a.contextLength ?? 0;
      const bCtx = b.contextLength ?? 0;
      if (aCtx !== bCtx) return bCtx - aCtx;
      return a.id.localeCompare(b.id);
    });

    return { models, live: true };
  } catch {
    return { models: FALLBACK_OPENROUTER_BATCH_MODELS, live: false };
  }
}

/**
 * Fetch median latency (ms) from the base model's OpenRouter endpoints when available.
 * `:batch` endpoints have null real-time latency, so we strip `:batch` to inspect
 * the underlying model's endpoint telemetry.
 */
export async function fetchOpenRouterModelLatency(
  modelId: string,
  fetchFn: typeof fetch = fetch
): Promise<number | undefined> {
  try {
    const baseId = modelId.replace(/:batch$/, '');
    const res = await fetchFn(`https://openrouter.ai/api/v1/models/${baseId}/endpoints`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const payload = (await res.json()) as {
      data?: { endpoints?: Array<{ latency_last_30m?: { p50?: number } | number | null }> };
    };
    for (const ep of payload.data?.endpoints ?? []) {
      if (typeof ep.latency_last_30m === 'number') return Math.round(ep.latency_last_30m);
      if (ep.latency_last_30m && typeof ep.latency_last_30m.p50 === 'number') {
        return Math.round(ep.latency_last_30m.p50);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function fetchMistralBatchModels(
  apiKey?: string,
  fetchFn: typeof fetch = fetch
): Promise<{ models: BatchModelInfo[]; live: boolean }> {
  const stored = loadLLMConfig();
  const key = apiKey ?? resolveApiKey('mistral', stored?.provider === 'mistral' ? stored.apiKey : undefined);
  if (!key) {
    return { models: FALLBACK_MISTRAL_BATCH_MODELS, live: false };
  }

  try {
    const res = await fetchFn('https://api.mistral.ai/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return { models: FALLBACK_MISTRAL_BATCH_MODELS, live: false };
    }

    const payload = (await res.json()) as { data?: MistralModelEntry[] };
    const seen = new Set<string>();
    const models: BatchModelInfo[] = [];

    for (const m of payload.data ?? []) {
      if (!m.id || seen.has(m.id)) continue;
      if (m.deprecation) continue;
      if (m.capabilities?.completion_chat === false) continue;
      if (NON_CHAT_MISTRAL_RE.test(m.id)) continue;
      seen.add(m.id);

      const pricing = lookupMistralPricing(m.id);
      models.push({
        id: m.id,
        name: m.name ?? m.id,
        supportsReasoning: Boolean(m.capabilities?.reasoning || /magistral/i.test(m.id)),
        ...(m.max_context_length ? { contextLength: m.max_context_length } : {}),
        ...(pricing.inputCostPer1M !== undefined ? { inputCostPer1M: pricing.inputCostPer1M } : {}),
        ...(pricing.outputCostPer1M !== undefined ? { outputCostPer1M: pricing.outputCostPer1M } : {}),
        ...(typeof m.default_model_temperature === 'number'
          ? { defaultTemperature: m.default_model_temperature }
          : {}),
      });
    }

    if (models.length === 0) {
      return { models: FALLBACK_MISTRAL_BATCH_MODELS, live: false };
    }

    // Surface -latest aliases first, then alphabetical
    models.sort((a, b) => {
      const aLatest = a.id.endsWith('-latest') ? 0 : 1;
      const bLatest = b.id.endsWith('-latest') ? 0 : 1;
      if (aLatest !== bLatest) return aLatest - bLatest;
      return a.id.localeCompare(b.id);
    });

    return { models, live: true };
  } catch {
    return { models: FALLBACK_MISTRAL_BATCH_MODELS, live: false };
  }
}

export async function fetchBatchModels(
  provider: BatchProvider,
  apiKey?: string,
  fetchFn: typeof fetch = fetch
): Promise<{ models: BatchModelInfo[]; live: boolean }> {
  if (provider === 'openrouter') {
    return fetchOpenRouterBatchModels(apiKey, fetchFn);
  }
  return fetchMistralBatchModels(apiKey, fetchFn);
}

function formatUsdPer1M(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatBatchModelLabel(model: BatchModelInfo): string {
  const tags: string[] = [];
  if (model.contextLength) {
    tags.push(`${Math.round(model.contextLength / 1000)}k`);
  }
  if (model.inputCostPer1M !== undefined && model.outputCostPer1M !== undefined) {
    tags.push(`${formatUsdPer1M(model.inputCostPer1M)}/${formatUsdPer1M(model.outputCostPer1M)}/1M`);
  }
  if (model.latencyMs !== undefined) {
    tags.push(`${model.latencyMs}ms`);
  }
  if (model.supportsReasoning) {
    tags.push('reasoning');
  }
  return tags.length > 0 ? `${model.id} [${tags.join(' | ')}]` : model.id;
}
