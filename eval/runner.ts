import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_MODEL, type ChatOptions, type StreamEventMap, type StreamEventType } from '../src/agent/agent.js';
import { Conversation } from '../src/agent/conversation.js';
import { llmConfig } from '../src/agent/llm-config.js';
import { SessionStore } from '../src/agent/session.js';
import { parseJson } from '../src/catalog.js';
import { loadDefaultCatalog } from '../src/catalog-node.js';
import { CommerceService, isPreview, type Preview } from '../src/commerce.js';
import { createMemoryDatabase } from '../test/support/memory-db.js';
import { evaluateIntentOutcome } from './grading.js';
import { buildEvalReport } from './report.js';
import type { EvalIntent, IntentEvalResult, RecordedEvent } from './types.js';
import { summarizeUsageAndCost } from './usage.js';

const DEFAULT_EVAL_LIMIT = 40;
const MAX_CONFIRMATION_TURNS = 3;
const DEFAULT_EVAL_OUTPUT = 'eval/results/eval-results.json';

export function parseSelectedIds(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(Number.isInteger);
}

export function parseRate(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseEvalLimit(raw: string | undefined, maxCount: number): number {
  const parsed = Number(raw);
  const candidate = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_EVAL_LIMIT;
  return Math.max(1, Math.min(maxCount, candidate));
}

export type ConfirmationOutcome = { confirmationTurns: RecordedEvent[][]; error: string | null };

export async function runConfirmationTurns(
  conversation: Conversation,
  service: CommerceService,
  uid: string,
  emitForTurn: (turn: number) => <K extends StreamEventType>(type: K, value: StreamEventMap[K]) => void,
  events: RecordedEvent[],
  options?: ChatOptions,
): Promise<ConfirmationOutcome> {
  const confirmationTurns: RecordedEvent[][] = [];
  for (let step = 0; step < MAX_CONFIRMATION_TURNS; step++) {
    const turnNumber = step + 2;
    try {
      await conversation.turn(service, uid, 'yes', emitForTurn(turnNumber), options);
    } catch (err) {
      return { confirmationTurns, error: err instanceof Error ? err.message : String(err) };
    }
    const turnEvents = events.filter(ev => ev.turn === turnNumber);
    confirmationTurns.push(turnEvents);
    const emittedError = turnEvents.find(ev => ev.type === 'error');
    if (emittedError) return { confirmationTurns, error: String(emittedError.value) };
    if (!turnEvents.some(ev => ev.type === 'confirmation')) break;
  }
  return { confirmationTurns, error: null };
}

function findLatestPreview(events: RecordedEvent[]): Preview | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== 'tool_result') continue;
    const payload = ev.value as StreamEventMap['tool_result'];
    if (payload.name === 'preview_order' && isPreview(payload.result)) {
      return payload.result;
    }
  }
  return undefined;
}

async function evaluateSingleIntent(
  item: EvalIntent,
  inputRate: number | null,
  outputRate: number | null,
): Promise<IntentEvalResult> {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const sessions = new SessionStore();
  const conversation = new Conversation(undefined, sessions);
  try {
    const user = await service.register(`eval${item.id}@example.test`, 'eval-password', item.profile);
    const uid = user.id;
    const started = Date.now();
    const events: RecordedEvent[] = [];
    let error: string | null = null;
    let completionsIssued = 0;
    const chatOptions: ChatOptions = {
      onCompletion: () => {
        completionsIssued++;
      },
    };
    const emitForTurn =
      (turn: number) =>
      <K extends StreamEventType>(type: K, value: StreamEventMap[K]) => {
        events.push({ type, value, turn });
      };

    try {
      await conversation.turn(service, uid, item.text, emitForTurn(1), chatOptions);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const firstEvents = events.slice();
    const emittedFirstError = !error ? firstEvents.find(ev => ev.type === 'error') : undefined;
    if (emittedFirstError) error = String(emittedFirstError.value);

    const firstAnswer = firstEvents.filter(ev => ev.type === 'text').map(ev => String(ev.value)).join('');
    const cart = await service.cart(uid);
    const firstOrders = (await service.recentOrders(uid, 5)).length;
    const preview = findLatestPreview(firstEvents);

    let confirmationTurns: RecordedEvent[][] = [];
    if (preview && !error) {
      const confirmOutcome = await runConfirmationTurns(conversation, service, uid, emitForTurn, events, chatOptions);
      confirmationTurns = confirmOutcome.confirmationTurns;
      if (confirmOutcome.error) error = confirmOutcome.error;
    }

    const graded = evaluateIntentOutcome({
      intent: item,
      firstAnswer,
      cart,
      dishesById: service.getCatalog().dishesById,
      firstEvents,
      firstOrders,
      preview,
      confirmationTurns,
      error,
    });
    const metrics = summarizeUsageAndCost(events, completionsIssued, inputRate, outputRate);
    console.log(`Intent ${item.id}: ${graded.score}${error ? ` (${error})` : ''}`);
    return {
      id: item.id,
      text: item.text,
      expect: item.expect,
      score: graded.score,
      checks: graded.checks,
      detected_guardrail_violations: graded.violations,
      latency_ms: Date.now() - started,
      tool_calls: metrics.toolEvents.map(ev => (ev.value as StreamEventMap['tool']).name),
      first_turn_tool_activity: firstEvents.filter(ev => ev.type === 'tool' || ev.type === 'tool_result'),
      first_answer: firstAnswer,
      preview,
      confirmation_turns: confirmationTurns,
      error,
      usage: metrics.usage,
      input_tokens: metrics.inputTokens,
      output_tokens_including_thoughts: metrics.outputTokens,
      estimated_cost_usd: metrics.cost,
    };
  } finally {
    sessions.close();
    await db.close();
  }
}

/** Run the intents chosen by `EVAL_IDS`/`EVAL_LIMIT` and write the JSON report. */
export async function runEvaluation(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const config = llmConfig();
  if (!config.key || (config.custom && (!config.model || !config.base))) {
    throw new Error('Model credentials are required before running evaluation.');
  }

  const intents = parseJson<EvalIntent[]>(
    readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8'),
    'eval intents',
  );
  const limit = parseEvalLimit(process.env.EVAL_LIMIT, intents.length);
  const selectedIds = parseSelectedIds(process.env.EVAL_IDS);
  const selected = selectedIds.length ? intents.filter(intent => selectedIds.includes(intent.id)) : intents.slice(0, limit);
  if (!selected.length) throw new Error('No matching intents selected.');

  const inputRate = parseRate(process.env.EVAL_INPUT_USD_PER_MILLION);
  const outputRate = parseRate(process.env.EVAL_OUTPUT_USD_PER_MILLION);
  const results: IntentEvalResult[] = [];
  for (const item of selected) {
    results.push(await evaluateSingleIntent(item, inputRate, outputRate));
  }

  const report = buildEvalReport(results, config.model || DEFAULT_MODEL, inputRate, outputRate);
  const outputPath = process.env.EVAL_OUTPUT || DEFAULT_EVAL_OUTPUT;
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.summary, null, 2));
}
