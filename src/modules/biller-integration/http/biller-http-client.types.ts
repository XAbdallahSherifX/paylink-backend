export type BillerHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface BillerHttpRequestOptions {
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /**
   * Optional per-request timeout in ms.
   * Strictly bounded to `(0, STRICT_BILLER_TIMEOUT_MS (10_000)]`.
   */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface BillerHttpRequest extends BillerHttpRequestOptions {
  readonly method: BillerHttpMethod;
  /**
   * Relative path appended to the client's `baseUrl` (e.g. `/pay`).
   * Omit or pass `''` to POST directly to `baseUrl` (e.g. SOAP endpoints).
   * Absolute URLs are rejected to prevent base-URL bypass.
   */
  readonly path?: string;
}

export interface BillerHttpResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  readonly elapsedMs: number;
}

export interface BillerHttpTransportRequest {
  readonly billerId: string;
  readonly url: URL;
  readonly method: BillerHttpMethod;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

export interface BillerHttpTransportResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

export interface BillerHttpTransport {
  execute(
    request: BillerHttpTransportRequest,
  ): Promise<BillerHttpTransportResponse>;
}

export interface BillerHttpClientOptions {
  /**
   * Timeout in ms for requests made by this client.
   * Defaults to `STRICT_BILLER_TIMEOUT_MS` (10,000 ms).
   * Values `<= 0` or `> 10_000` are rejected.
   */
  readonly timeoutMs?: number;
  /** Per-biller maximum concurrent sockets for this client's isolated Agent. */
  readonly maxSockets?: number;
  /** Per-biller maximum idle keep-alive sockets for this client's isolated Agent. */
  readonly maxFreeSockets?: number;
  /** Default headers merged into every outbound request from this client. */
  readonly defaultHeaders?: Record<string, string>;
  /** Optional custom transport (primarily for deterministic unit testing). */
  readonly transport?: BillerHttpTransport;
}
