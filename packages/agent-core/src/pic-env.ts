// Resolve the launch settings for Personal Intelligence and Context (PIC).

type Env = Record<string, string | undefined>;

/** Never choose between two different destinations or credentials. */
function setting(env: Env, name: string, legacy: string): string | undefined {
  const current = env[name]?.trim();
  const previous = env[legacy]?.trim();
  if (current && previous && current !== previous)
    throw new Error(`Conflicting ${name} and ${legacy} settings`);
  return current || previous || undefined;
}

/** The two endpoints can have different origins. Keep the bearer private. */
export function picAccessFrom(env: Env) {
  return {
    root: setting(env, "PIC_URL", "RT_URL"),
    tokensUrl: setting(env, "PIC_TOKENS_URL", "TOKENS_URL"),
    bearer: setting(env, "PIC_AUTH_TOKEN", "AGRT_AUTH_TOKEN"),
  };
}
