export type LlmConfig = {
  key: string | undefined;
  model: string | undefined;
  base: string | undefined;
  custom: boolean;
};

/**
 * The environment keys the LLM resolver reads. Both `process.env` and the
 * Cloudflare Worker `Env` object satisfy it, so neither runtime needs an
 * adapter.
 */
export type LlmEnv = {
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_BASE_URL?: string;
  NEBIUS_API_KEY?: string;
  NEBIUS_MODEL?: string;
  NEBIUS_BASE_URL?: string;
};

function readTrimmed(env: LlmEnv, name: keyof LlmEnv): string | undefined {
  const raw = env[name];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : undefined;
}

/**
 * Resolve LLM credentials from the supplied environment (process.env by default).
 * Keep the key and endpoint together and never send a custom key to a fallback provider.
 */
export function llmConfig(env: LlmEnv = process.env): LlmConfig {
  const key = readTrimmed(env, 'LLM_API_KEY');
  const model = readTrimmed(env, 'LLM_MODEL');
  const base = readTrimmed(env, 'LLM_BASE_URL');
  if (key || model || base) {
    return { key, model, base, custom: true };
  }
  return {
    key: readTrimmed(env, 'NEBIUS_API_KEY'),
    model: readTrimmed(env, 'NEBIUS_MODEL'),
    base: readTrimmed(env, 'NEBIUS_BASE_URL'),
    custom: false,
  };
}
