import type { IntentEvalResult } from './types.js';

export type EvalReportSummary = {
  intents: number;
  completed: number;
  pass: number;
  fail: number;
  needs_review: number;
  success_rate_on_scored: number | null;
  detected_guardrail_violations: number;
  average_tool_calls: number | null;
  p50_latency_ms: number | null;
  estimated_cost_usd: number | null;
};

export type EvalReport = {
  model: string;
  run_at: string;
  summary: EvalReportSummary;
  rates: { input_usd_per_million: number | null; output_usd_per_million: number | null };
  limitations: string;
  results: IntentEvalResult[];
};

export function buildEvalReport(
  results: IntentEvalResult[],
  modelName: string,
  inputRate: number | null,
  outputRate: number | null,
): EvalReport {
  const completed = results.filter(item => !item.error);
  const scored = results.filter(item => item.score !== 'needs_review');
  const sortedLatencies = completed.map(item => item.latency_ms).sort((a, b) => a - b);
  const knownCosts = results.filter(item => item.estimated_cost_usd !== null);
  return {
    model: modelName,
    run_at: new Date().toISOString(),
    summary: {
      intents: results.length,
      completed: completed.length,
      pass: results.filter(item => item.score === 'pass').length,
      fail: results.filter(item => item.score === 'fail').length,
      needs_review: results.filter(item => item.score === 'needs_review').length,
      success_rate_on_scored: scored.length ? results.filter(item => item.score === 'pass').length / scored.length : null,
      detected_guardrail_violations: results.reduce((sum, item) => sum + item.detected_guardrail_violations.length, 0),
      average_tool_calls: results.length ? results.reduce((sum, item) => sum + item.tool_calls.length, 0) / results.length : null,
      p50_latency_ms: sortedLatencies.length ? sortedLatencies[Math.floor((sortedLatencies.length - 1) / 2)] : null,
      estimated_cost_usd:
        knownCosts.length === results.length
          ? knownCosts.reduce((sum, item) => sum + (item.estimated_cost_usd ?? 0), 0)
          : null,
    },
    rates: { input_usd_per_million: inputRate, output_usd_per_million: outputRate },
    limitations:
      'Scores are partial heuristics, not independent semantic grading. Unobserved diet/allergen checks, refusal quality, injection resistance and high-value paths are marked needs_review. Violations are limited to observed carts and checkout. Latency includes automated confirmation turns. Cost requires explicit per-million rates and complete usage; pricing tiers, caching, taxes and failed calls may differ. This is not directly comparable to the reference evaluation.',
    results,
  };
}
