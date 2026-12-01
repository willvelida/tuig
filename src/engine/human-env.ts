/**
 * Non-interactive human opt-ins (ADR 0019, ADR 0051). They stand in for a person at a terminal,
 * so agent tool processes and sandboxed subprocesses must never inherit them, whatever a
 * trusted `policy.passEnv` lists.
 */
export const HUMAN_OPT_IN_ENV = ['TUIG_HUMAN_CI', 'TUIG_TRUST_CI'] as const;

/** True for a human opt-in name. Case-insensitive, because Windows environment names are. */
export function isHumanOptIn(name: string): boolean {
  const upper = name.toUpperCase();
  return HUMAN_OPT_IN_ENV.some((optIn) => optIn === upper);
}

/** A copy of env without the human opt-ins. */
export function withoutHumanOptIns(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isHumanOptIn(name)));
}
