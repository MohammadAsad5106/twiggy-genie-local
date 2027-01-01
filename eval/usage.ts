import type { UsageEvent } from '../src/agent/agent.js';
import type { RecordedEvent } from './types.js';

const TOKENS_PER_MILLION = 1_000_000;

export type UsageSummary = {
  usage: UsageEvent[];
  inputTokens: number;
  outputTokens: number;
  toolEvents: RecordedEvent[];
  usageComplete: boolean;
  cost: number | null;
};

export function summarizeUsageAndCost(
  events: RecordedEvent[],
  completionsIssued: number,
  inputRate: number | null,
  outputRate: number | null,
): UsageSummary {
  const usage = events.filter(ev => ev.type === 'usage').map(ev => ev.value as UsageEvent);
  const inputTokens = usage.reduce((sum, u) => sum + (u.prompt_tokens || 0), 0);
  const outputTokens = usage.reduce((sum, u) => sum + (u.completion_tokens || 0) + (u.reasoning_tokens || 0), 0);
  const toolEvents = events.filter(ev => ev.type === 'tool');
  // One usage event is expected per stream completion; a completion whose
  // provider omitted usage makes the per-million cost estimate incomplete.
  const usageComplete = completionsIssued > 0 && usage.length === completionsIssued;
  const cost =
    inputRate != null && outputRate != null && usageComplete
      ? (inputTokens * inputRate + outputTokens * outputRate) / TOKENS_PER_MILLION
      : null;
  return { usage, inputTokens, outputTokens, toolEvents, usageComplete, cost };
}
