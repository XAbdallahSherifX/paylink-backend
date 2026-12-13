export const TOPUPNET_CONFIG = Symbol('TOPUPNET_CONFIG');

export interface TopUpNetEndpointsConfig {
  readonly inquire: string;
  readonly pay: string;
  /** Relative path template containing `{paymentReference}` placeholder. */
  readonly requery: string;
}

export interface TopUpNetConfig {
  readonly endpoints: TopUpNetEndpointsConfig;
  /**
   * Shared secret used to verify incoming HMAC-SHA256 webhook callbacks.
   * Left undefined when not configured; `verifyCallbackSignature` always
   * fails closed (returns `false`) when no secret is set.
   */
  readonly callbackWebhookSecret?: string;
  readonly signatureHeaderName: string;
}

export const DEFAULT_TOPUPNET_CONFIG: TopUpNetConfig = {
  endpoints: {
    inquire: '/topups/inquire',
    pay: '/topups',
    requery: '/topups/{paymentReference}',
  },
  signatureHeaderName: 'x-topupnet-signature',
};

export function loadTopUpNetConfig(
  env: Record<string, string | undefined> = process.env,
): TopUpNetConfig {
  const secret = env.TOPUPNET_WEBHOOK_SECRET?.trim();
  const signatureHeaderName = (
    env.TOPUPNET_SIGNATURE_HEADER?.trim() ||
    DEFAULT_TOPUPNET_CONFIG.signatureHeaderName
  ).toLowerCase();

  return {
    endpoints: {
      inquire:
        env.TOPUPNET_ENDPOINT_INQUIRE?.trim() ||
        DEFAULT_TOPUPNET_CONFIG.endpoints.inquire,
      pay:
        env.TOPUPNET_ENDPOINT_PAY?.trim() ||
        DEFAULT_TOPUPNET_CONFIG.endpoints.pay,
      requery:
        env.TOPUPNET_ENDPOINT_REQUERY?.trim() ||
        DEFAULT_TOPUPNET_CONFIG.endpoints.requery,
    },
    ...(secret ? { callbackWebhookSecret: secret } : {}),
    signatureHeaderName,
  };
}
