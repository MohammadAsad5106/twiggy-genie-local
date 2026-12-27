import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PlaceResult, Preview } from '../commerce.js';
import { HttpError } from '../errors.js';
import { AllergenTextStream } from './safe-text.js';
import type { AssistantToolCall } from './session.js';

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 1_000;
const RETRY_JITTER_MS = 500;
const MAX_RETRY_DELAY_MS = 10_000;

export type UsageEvent = {
  model: string;
  prompt_tokens: number;
  // completion_tokens excludes reasoning_tokens, so the two add up to the
  // provider's completion total.
  completion_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
};

export type ToolCallEvent = {
  name: string;
  args: Record<string, unknown>;
  automatic?: boolean;
};

export type ToolResultEvent = {
  name: string;
  result: unknown;
};

export type ConfirmationEvent = {
  preview: Preview;
  budget_approved?: boolean;
  second?: boolean;
};

export type StreamEventMap = {
  text: string;
  notice: string;
  error: string;
  usage: UsageEvent;
  tool: ToolCallEvent;
  tool_result: ToolResultEvent;
  confirmation: ConfirmationEvent;
  order: PlaceResult;
  review_cancelled: Record<string, never>;
  done: Record<string, never>;
};

export type StreamEventType = keyof StreamEventMap;
export type Emit = <K extends StreamEventType>(type: K, value: StreamEventMap[K]) => unknown;

type OpenAiStreamDeltaToolCall = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

export type OpenAiStreamChunk = {
  error?: unknown;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      content?: string;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: OpenAiStreamDeltaToolCall[];
    };
  }>;
};

export type ParsedCompletion = {
  content: string;
  reasoningContent: string;
  reasoning: string;
  toolCalls: AssistantToolCall[];
  finish: string | null;
  doneMarker: boolean;
  usage: OpenAiStreamChunk['usage'];
};

function computeRetryDelayMs(response: Response, retryIndex: number): number {
  const header = response.headers.get('retry-after');
  if (header && /^\d+(\.\d+)?$/.test(header)) {
    return Number(header) * BASE_RETRY_DELAY_MS;
  }
  return BASE_RETRY_DELAY_MS * 2 ** retryIndex + Math.random() * RETRY_JITTER_MS;
}

function providerHttpError(status: number): HttpError {
  if (status === 401) return new HttpError(502, 'Model provider rejected the API key. Check LLM_API_KEY.');
  if (status === 429) return new HttpError(429, 'Model provider rate limit or quota reached. Please try again later.');
  return new HttpError(502, `Model provider request failed (HTTP ${status}).`);
}

function applyTextDelta(
  delta: NonNullable<NonNullable<OpenAiStreamChunk['choices']>[number]['delta']>,
  state: StreamAccumulator,
  safeStream: AllergenTextStream,
): void {
  if (typeof delta.content === 'string') {
    state.content += delta.content;
    safeStream.push(delta.content);
  }
  if (typeof delta.reasoning_content === 'string') state.reasoningContent += delta.reasoning_content;
  if (typeof delta.reasoning === 'string') state.reasoning += delta.reasoning;
}

function toolCallIndex(entry: OpenAiStreamDeltaToolCall): number {
  const index = entry.index;
  if (typeof index !== 'number' || !Number.isInteger(index)) {
    throw new HttpError(502, 'Model provider returned an invalid tool call.');
  }
  return index;
}

function mergeToolCallDelta(state: StreamAccumulator, entry: OpenAiStreamDeltaToolCall): void {
  const index = toolCallIndex(entry);
  const call = state.calls.get(index) ?? { id: '', name: '', arguments: '' };
  if (entry.id) call.id += entry.id;
  if (entry.function?.name) call.name += entry.function.name;
  if (entry.function?.arguments) call.arguments += entry.function.arguments;
  state.calls.set(index, call);
}

function applyDeltaChoice(
  choice: NonNullable<OpenAiStreamChunk['choices']>[number],
  state: StreamAccumulator,
  safeStream: AllergenTextStream,
): void {
  if (choice.index !== undefined && choice.index !== 0) return;
  if (choice.finish_reason) state.finish = choice.finish_reason;
  const delta = choice.delta;
  if (!delta) return;
  applyTextDelta(delta, state, safeStream);
  for (const entry of delta.tool_calls ?? []) mergeToolCallDelta(state, entry);
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('name' in error)) return undefined;
  return String((error as { name?: unknown }).name);
}

function isCallerAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return errorName(error) === 'AbortError';
}

function isRequestTimeout(error: unknown): boolean {
  return errorName(error) === 'TimeoutError';
}

// Network and body-read failures surface as a provider error so the caller sees
// a 502 instead of a generic 500. Caller aborts and the deliberate request
// timeout keep their own handling (abort propagation and 504 respectively).
function providerTransportError(error: unknown, signal?: AbortSignal): unknown {
  if (error instanceof HttpError || isCallerAbort(error, signal) || isRequestTimeout(error)) {
    return error;
  }
  return new HttpError(502, 'Model provider request failed', { cause: error });
}

async function sendProviderRequest(
  endpoint: string,
  apiKey: string,
  payload: string,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(endpoint, {
      method: 'POST',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: payload,
    });
  } catch (error) {
    throw providerTransportError(error, signal);
  }
}

async function fetchWithRetry(endpoint: string, apiKey: string, payload: string, emit: Emit, signal?: AbortSignal): Promise<Response> {
  const request = () => sendProviderRequest(endpoint, apiKey, payload, signal);

  let response = await request();
  for (let retry = 0; retry < MAX_RETRIES && (response.status === 429 || response.status === 503); retry++) {
    const delayMs = computeRetryDelayMs(response, retry);
    if (delayMs > MAX_RETRY_DELAY_MS) break;
    await response.body?.cancel();
    emit('notice', `The model is busy or rate-limited. Retrying in ${Math.ceil(delayMs / BASE_RETRY_DELAY_MS)} seconds.`);
    await delay(delayMs, undefined, signal ? { signal } : undefined);
    response = await request();
  }
  if (!response.ok) throw providerHttpError(response.status);
  return response;
}

type StreamAccumulator = {
  content: string;
  reasoningContent: string;
  reasoning: string;
  finish: string | null;
  doneMarker: boolean;
  usage: OpenAiStreamChunk['usage'];
  calls: Map<number, { id: string; name: string; arguments: string }>;
};

function consumeSseBlock(block: string, state: StreamAccumulator, safeStream: AllergenTextStream): void {
  for (const line of block.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      state.doneMarker = true;
      continue;
    }
    let chunk: OpenAiStreamChunk;
    try {
      chunk = JSON.parse(data) as OpenAiStreamChunk;
    } catch {
      throw new HttpError(502, 'Model provider returned an invalid streaming response.');
    }
    if (chunk.error) throw new HttpError(502, 'Model provider reported a streaming error.');
    if (chunk.usage) state.usage = chunk.usage;
    for (const choice of chunk.choices ?? []) {
      applyDeltaChoice(choice, state, safeStream);
    }
  }
}

export async function streamCompletion(endpoint: string, apiKey: string, body: Record<string, unknown>, emit: Emit, signal?: AbortSignal): Promise<ParsedCompletion> {
  const response = await fetchWithRetry(endpoint, apiKey, JSON.stringify(body), emit, signal);
  const responseBody = response.body;
  if (!responseBody) throw new HttpError(502, 'Model provider returned an empty response.');
  const reader = responseBody.getReader();
  const decoder = new TextDecoder();
  const safeStream = new AllergenTextStream(text => emit('text', text));
  const state: StreamAccumulator = {
    content: '',
    reasoningContent: '',
    reasoning: '',
    finish: null,
    doneMarker: false,
    usage: undefined,
    calls: new Map(),
  };

  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) consumeSseBlock(block, state, safeStream);
    }
    if (buffer) consumeSseBlock(buffer, state, safeStream);
  } catch (error) {
    throw providerTransportError(error, signal);
  }
  safeStream.flush();

  const toolCalls: AssistantToolCall[] = [...state.calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => ({
      id: call.id || `call_${randomUUID()}`,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));

  return {
    content: state.content,
    reasoningContent: state.reasoningContent,
    reasoning: state.reasoning,
    toolCalls,
    finish: state.finish,
    doneMarker: state.doneMarker,
    usage: state.usage,
  };
}

function emitUsageIfPresent(usage: OpenAiStreamChunk['usage'], model: string, emit: Emit): void {
  if (!usage) return;
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  emit('usage', {
    model,
    prompt_tokens: usage.prompt_tokens ?? 0,
    completion_tokens: Math.max(0, completionTokens - reasoningTokens),
    reasoning_tokens: reasoningTokens,
    total_tokens: usage.total_tokens ?? 0,
  });
}

/**
 * Reject an unusable provider completion and emit the `usage` event for a
 * usable one, so the name covers both the validation and the side effect.
 */
export function finalizeCompletion(completion: ParsedCompletion, model: string, emit: Emit): void {
  if (!completion.doneMarker && !completion.finish) {
    throw new HttpError(502, 'Model provider response was interrupted. Please try again.');
  }
  if (completion.finish === 'length') {
    throw new HttpError(502, 'The model response was cut short. Please try a shorter request.');
  }
  if (completion.finish === 'content_filter') {
    throw new HttpError(502, 'The model could not respond to this request.');
  }
  emitUsageIfPresent(completion.usage, model, emit);
  if (completion.toolCalls.length && completion.finish !== 'tool_calls') {
    throw new HttpError(502, 'Model provider returned an incomplete tool call. Please try again.');
  }
}
