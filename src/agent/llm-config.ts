export type LlmConfig = {
  key: string | undefined;
  model: string | undefined;
  base: string | undefined;
  custom: boolean;
};

function readTrimmed(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : undefined;
}

/**
 * Resolve LLM credentials from process.env (loaded once by the entry point).
 * Keep the key and endpoint together and never send a custom key to a fallback provider.
 */
export function llmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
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
