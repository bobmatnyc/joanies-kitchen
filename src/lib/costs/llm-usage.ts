/**
 * LLM usage parsing and chat-client instrumentation for the cost ledger (#6).
 */

import type OpenAI from 'openai';
import { AI_REQUEST_LIMITS } from '@/lib/rate-limit/limits';
import { assertWithinDailyCap } from './daily-cap';
import type { SpendReservation } from './member-budget';
import {
  type CostProvider,
  computeLlmCost,
  LLM_FLOOR_COMPLETION_TOKENS,
  LLM_FLOOR_PROMPT_TOKENS,
  LLM_TOKEN_PRICES,
  UNKNOWN_LLM_REQUEST_FLOOR_USD,
} from './rates';
import { reportUnknownCost, trackCost } from './tracker';

export interface LlmUsage {
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** USD reported by the provider, when present. */
  costUsd: number | undefined;
  /** False when the response carried no `usage` object at all. */
  hasUsage: boolean;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Why: OpenRouter, Perplexity and Anthropic each report usage in a different shape.
 * What: Reads token counts (`prompt_tokens`/`completion_tokens` or
 * `input_tokens`/`output_tokens`) and a measured cost from `usage.cost`
 * (OpenRouter: number; Perplexity: `{ total_cost }`). `requestedModel` wins
 * over the response's model id because it is the id the price table uses.
 * Test: `parseLlmUsage reads OpenRouter usage.cost`, `parseLlmUsage reads Perplexity cost.total_cost`,
 * `parseLlmUsage reads Anthropic input/output tokens`
 */
export function parseLlmUsage(response: unknown, requestedModel?: string): LlmUsage {
  const body = (response ?? {}) as { model?: unknown; usage?: Record<string, unknown> | null };
  const usage = body.usage ?? undefined;
  const rawCost = usage?.cost;
  let costUsd: number | undefined;
  if (typeof rawCost === 'number' && Number.isFinite(rawCost)) {
    costUsd = rawCost;
  } else if (rawCost && typeof rawCost === 'object') {
    const total = (rawCost as { total_cost?: unknown }).total_cost;
    if (typeof total === 'number' && Number.isFinite(total)) costUsd = total;
  }
  return {
    model: requestedModel ?? (typeof body.model === 'string' ? body.model : 'unknown'),
    promptTokens: num(usage?.prompt_tokens ?? usage?.input_tokens),
    completionTokens: num(usage?.completion_tokens ?? usage?.output_tokens),
    costUsd,
    hasUsage: usage !== undefined,
  };
}

/**
 * Production fallback for an unknown model: the token estimate at the most
 * expensive known model, never below the provider's per-request floor (#6).
 */
function unknownModelEstimate(
  provider: CostProvider,
  promptTokens: number,
  completionTokens: number
): number {
  let max = UNKNOWN_LLM_REQUEST_FLOOR_USD[provider] ?? 0;
  for (const model of Object.keys(LLM_TOKEN_PRICES)) {
    max = Math.max(max, computeLlmCost(model, promptTokens, completionTokens) ?? 0);
  }
  return max;
}

/**
 * Why: OpenRouter must be booked at its measured cost, falling back to
 * tokens x price only when the response has no cost field.
 * What: Records one ledger row for a chat/messages response under operation
 * `<kind>:<model>`, with units = total tokens.
 * Test: `trackLlmResponse books the measured OpenRouter cost`,
 * `trackLlmResponse falls back to tokens x price`,
 * `trackLlmResponse floors an unknown model with no usage in production`
 */
export async function trackLlmResponse(
  provider: CostProvider,
  response: unknown,
  options: { model?: string; kind?: 'chat' | 'messages'; ticket?: SpendReservation } = {}
): Promise<void> {
  const usage = parseLlmUsage(response, options.model);
  const operation = `${options.kind ?? 'chat'}:${usage.model}`;
  // #77: missing or zero usage is priced at a typical call, never at 0 tokens.
  const noUsage = usage.costUsd === undefined && usage.promptTokens + usage.completionTokens <= 0;
  const promptTokens = noUsage ? LLM_FLOOR_PROMPT_TOKENS : usage.promptTokens;
  const completionTokens = noUsage ? LLM_FLOOR_COMPLETION_TOKENS : usage.completionTokens;
  if (noUsage) {
    console.warn(
      `[CostLedger] ${provider}:${operation} response had no usage; booking a typical-call floor`
    );
  }
  let estimateUsd = computeLlmCost(usage.model, promptTokens, completionTokens);
  if (usage.costUsd === undefined && estimateUsd === undefined) {
    reportUnknownCost(`No price for model "${usage.model}" (${provider}) and no measured cost`);
    estimateUsd = unknownModelEstimate(provider, usage.promptTokens, usage.completionTokens);
  }
  await trackCost({
    provider,
    operation,
    units: usage.promptTokens + usage.completionTokens,
    measuredUsd: usage.costUsd,
    estimateUsd,
    ticket: options.ticket,
  });
}

/** jk-T0g: above what a vision model bills for one full-size photo. */
const TOKENS_PER_IMAGE = 2000;
/** jk-T0g: message framing and the JSON-mode instruction a provider adds. */
const OVERHEAD_TOKENS = 500;
/** jk-T0g: the web-search fee of one Perplexity request at its largest context size. */
const PERPLEXITY_SEARCH_USD = 0.014;

interface ChatRequest {
  model: string;
  messages?: unknown;
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
}

/** Text size in UTF-8 bytes and the number of images of a chat request. */
function promptSize(messages: unknown): { bytes: number; images: number } {
  const size = { bytes: 0, images: 0 };
  for (const { content } of (Array.isArray(messages) ? messages : []) as Array<{
    content?: unknown;
  }>) {
    if (typeof content === 'string') size.bytes += Buffer.byteLength(content);
    if (!Array.isArray(content)) continue;
    for (const part of content as Array<{ type?: string; text?: string }>) {
      if (part.type === 'image_url') size.images += 1;
      else size.bytes += Buffer.byteLength(part.text ?? '');
    }
  }
  return size;
}

/**
 * Why: a member's share must be reserved before the provider reports the cost, and
 * the reservation must not be lower than that cost.
 * What: prices one token per UTF-8 byte, because a token covers at least one byte in
 * any script, plus the most output the request allows. A model with no known price
 * is estimated at the highest known one.
 * Test: `estimateChatCostUsd prices the prompt and the maximum output`
 */
export function estimateChatCostUsd(provider: CostProvider, body: ChatRequest): number {
  const { bytes, images } = promptSize(body.messages);
  const promptTokens = bytes + images * TOKENS_PER_IMAGE + OVERHEAD_TOKENS;
  const outputTokens =
    body.max_tokens ?? body.max_completion_tokens ?? AI_REQUEST_LIMITS.defaultOutputTokens;
  const searchUsd = body.model.startsWith('perplexity/') ? PERPLEXITY_SEARCH_USD : 0;
  return (
    searchUsd +
    (computeLlmCost(body.model, promptTokens, outputTokens) ??
      unknownModelEstimate(provider, promptTokens, outputTokens))
  );
}

/** jk-T0g: a 4xx answer means the request did not run. A 5xx or a timeout may be billed. */
function isProviderRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

type CreateFn = OpenAI['chat']['completions']['create'];

/**
 * Why: many call sites share a handful of OpenAI-SDK clients; instrumenting
 * the client covers them all without editing each call.
 * What: Replaces `client.chat.completions.create` with a wrapper that, for
 * non-streaming calls, asks OpenRouter for usage accounting
 * (`usage: { include: true }`), awaits the response, and records it via
 * `trackLlmResponse`. Streaming calls pass through untracked with a warning.
 * A request without an output limit gets `AI_REQUEST_LIMITS.defaultOutputTokens`.
 * Every call first runs the #57 daily-cap guard, which may throw `PaidCallBlockedError`.
 * The wrapper returns a plain Promise, so `.withResponse()` is unavailable.
 * Test: `withChatCostTracking records an OpenRouter completion`
 */
export function withChatCostTracking<T extends OpenAI>(client: T, provider: CostProvider): T {
  const completions = client.chat.completions;
  const original = completions.create.bind(completions) as (
    body: Parameters<CreateFn>[0],
    options?: Parameters<CreateFn>[1]
  ) => Promise<unknown>;

  const tracked = async (
    request: Parameters<CreateFn>[0],
    options?: Parameters<CreateFn>[1]
  ): Promise<unknown> => {
    // jk-T0g: the output limit that is reserved is the one that is sent.
    const body =
      (request.max_tokens ?? request.max_completion_tokens)
        ? request
        : { ...request, max_tokens: AI_REQUEST_LIMITS.defaultOutputTokens };
    // #57: hard stop before the paid call, streaming or not.
    const ticket = await assertWithinDailyCap({
      estimateUsd: estimateChatCostUsd(provider, body),
      inputBytes: promptSize(body.messages).bytes,
    });
    if (body.stream) {
      console.warn(`[CostLedger] Streaming ${provider} completion is not cost-tracked`);
      return original(body as Parameters<CreateFn>[0], options);
    }
    const requestBody = provider === 'openrouter' ? { ...body, usage: { include: true } } : body;
    let response: unknown;
    try {
      response = await original(requestBody as Parameters<CreateFn>[0], options);
    } catch (error) {
      if (isProviderRefusal(error)) await ticket?.settle?.(0);
      throw error;
    }
    await trackLlmResponse(provider, response, { model: body.model, kind: 'chat', ticket });
    return response;
  };

  completions.create = tracked as unknown as CreateFn;
  return client;
}
