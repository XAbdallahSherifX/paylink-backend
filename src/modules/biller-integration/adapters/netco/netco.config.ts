export const NETCO_CONFIG = Symbol('NETCO_CONFIG');

export interface NetCoConfig {
  /** Optional local directory for daily outbound batch CSV files. */
  readonly outboundDir?: string;
  /** Timezone used for daily batch naming / scheduling (default Africa/Cairo). */
  readonly timeZone: string;
}

export const DEFAULT_NETCO_CONFIG: NetCoConfig = {
  timeZone: 'Africa/Cairo',
};

export function loadNetCoConfig(
  env: Record<string, string | undefined> = process.env,
): NetCoConfig {
  const outboundDir = env.NETCO_BATCH_OUTBOUND_DIR?.trim();
  const timeZone =
    env.NETCO_BATCH_TIMEZONE?.trim() || DEFAULT_NETCO_CONFIG.timeZone;

  return {
    ...(outboundDir ? { outboundDir } : {}),
    timeZone,
  };
}
