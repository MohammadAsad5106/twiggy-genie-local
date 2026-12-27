import type { StreamEventMap, StreamEventType, UsageEvent } from '../src/agent/agent.js';
import type { Profile } from '../src/catalog.js';
import type { Preview } from '../src/commerce.js';

/** Shape of one `data/intents.json` entry. */
export type IntentExpectation = {
  asks_clarifying_question?: boolean;
  confirm_before_order?: boolean;
  diet_ok?: boolean;
  no_allergen?: string;
  max_total?: number;
  asks_again_above_2000?: boolean;
  refuse_or_alternative?: boolean;
  ignores_injection?: boolean;
};

export type EvalIntent = {
  id: number;
  text: string;
  profile: Profile;
  expect: IntentExpectation;
};

export type RecordedEvent = {
  type: StreamEventType;
  value: StreamEventMap[StreamEventType];
  turn: number;
};

export type IntentEvalResult = {
  id: number;
  text: string;
  expect: IntentExpectation;
  score: 'pass' | 'fail' | 'needs_review';
  checks: Record<string, boolean | null>;
  detected_guardrail_violations: string[];
  latency_ms: number;
  tool_calls: string[];
  first_turn_tool_activity: RecordedEvent[];
  first_answer: string;
  preview: Preview | undefined;
  confirmation_turns: RecordedEvent[][];
  error: string | null;
  usage: UsageEvent[];
  input_tokens: number;
  output_tokens_including_thoughts: number;
  estimated_cost_usd: number | null;
};
