import http from 'node:http';
import https from 'node:https';
import { STRICT_BILLER_TIMEOUT_MS } from '../constants/biller-integration.constants.js';
import {
  BillerConfigurationError,
  BillerHttpNetworkError,
  BillerHttpTimeoutError,
} from '../errors/biller-integration.errors.js';
import type {
  BillerHttpClientOptions,
  BillerHttpRequest,
  BillerHttpRequestOptions,
  BillerHttpResponse,
  BillerHttpTransport,
} from './biller-http-client.types.js';
import { NodeBillerHttpTransport } from './node-biller-http.transport.js';

const DEFAULT_MAX_SOCKETS = 25;
const DEFAULT_MAX_FREE_SOCKETS = 10;

function validateTimeoutMs(timeoutMs: number, billerId: string): number {
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > STRICT_BILLER_TIMEOUT_MS
  ) {
    throw new BillerConfigurationError(
      `Invalid timeoutMs (${timeoutMs}) for biller "${billerId}": must be > 0 and <= ${STRICT_BILLER_TIMEOUT_MS}ms`,
    );
  }
  return timeoutMs;
}

function validateBaseUrl(baseUrl: string, billerId: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new BillerConfigurationError(
      `Invalid baseUrl "${baseUrl}" for biller "${billerId}"`,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BillerConfigurationError(
      `Unsupported protocol "${parsed.protocol}" in baseUrl for biller "${billerId}": expected http: or https:`,
    );
  }

  return parsed;
}

/**
 * Isolated per-biller HTTP client enforcing:
 * 1. Dedicated private `http.Agent` and `https.Agent` socket pools (QA3 fault isolation).
 * 2. Strict <= 10-second total wall-clock timeout per outbound call (Hard Case 2).
 */
export class BillerHttpClient {
  readonly billerId: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;

  private readonly parsedBaseUrl: URL;
  private readonly defaultHeaders: Record<string, string>;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;
  private readonly transport: BillerHttpTransport;

  constructor(
    billerId: string,
    baseUrl: string,
    options: BillerHttpClientOptions = {},
  ) {
    if (!billerId || billerId.trim().length === 0) {
      throw new BillerConfigurationError('billerId must be a non-empty string');
    }

    this.billerId = billerId;
    this.parsedBaseUrl = validateBaseUrl(baseUrl, billerId);
    this.baseUrl = baseUrl;
    this.timeoutMs = validateTimeoutMs(
      options.timeoutMs ?? STRICT_BILLER_TIMEOUT_MS,
      billerId,
    );
    this.defaultHeaders = { ...options.defaultHeaders };

    const maxSockets = options.maxSockets ?? DEFAULT_MAX_SOCKETS;
    const maxFreeSockets = options.maxFreeSockets ?? DEFAULT_MAX_FREE_SOCKETS;

    this.httpAgent = new http.Agent({
      keepAlive: true,
      maxSockets,
      maxFreeSockets,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      maxSockets,
      maxFreeSockets,
    });

    this.transport =
      options.transport ??
      new NodeBillerHttpTransport(this.httpAgent, this.httpsAgent);
  }

  /**
   * Exposes this client's dedicated private agents (for diagnostics & isolation tests).
   */
  getAgents(): {
    readonly httpAgent: http.Agent;
    readonly httpsAgent: https.Agent;
  } {
    return {
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
    };
  }

  get(
    path: string,
    options?: Omit<BillerHttpRequestOptions, 'body'>,
  ): Promise<BillerHttpResponse> {
    return this.request({
      ...options,
      method: 'GET',
      path,
    });
  }

  post(
    path: string,
    options?: BillerHttpRequestOptions,
  ): Promise<BillerHttpResponse> {
    return this.request({
      ...options,
      method: 'POST',
      path,
    });
  }

  async request(req: BillerHttpRequest): Promise<BillerHttpResponse> {
    const effectiveTimeoutMs = validateTimeoutMs(
      req.timeoutMs ?? this.timeoutMs,
      this.billerId,
    );
    const url = this.resolveUrl(req.path);
    const headers: Record<string, string> = {
      ...this.defaultHeaders,
      ...req.headers,
    };

    const startedAt = Date.now();
    const timeoutController = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      const elapsedMs = Math.max(effectiveTimeoutMs, Date.now() - startedAt);
      timeoutController.abort(
        new BillerHttpTimeoutError(this.billerId, effectiveTimeoutMs, elapsedMs),
      );
    }, effectiveTimeoutMs);

    const combinedSignal = req.signal
      ? AbortSignal.any([timeoutController.signal, req.signal])
      : timeoutController.signal;

    try {
      const response = await this.transport.execute({
        billerId: this.billerId,
        url,
        method: req.method,
        headers,
        body: req.body,
        signal: combinedSignal,
      });

      return {
        statusCode: response.statusCode,
        headers: response.headers,
        body: response.body,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (error) {
      if (timedOut) {
        const elapsedMs = Math.max(effectiveTimeoutMs, Date.now() - startedAt);
        throw new BillerHttpTimeoutError(
          this.billerId,
          effectiveTimeoutMs,
          elapsedMs,
        );
      }

      if (
        error instanceof BillerHttpTimeoutError ||
        error instanceof BillerHttpNetworkError ||
        error instanceof BillerConfigurationError
      ) {
        throw error;
      }

      const nodeErr = error as Error & { code?: string };
      throw new BillerHttpNetworkError(
        this.billerId,
        nodeErr?.message ?? 'Unknown HTTP transport failure',
        nodeErr?.code ?? nodeErr?.name ?? 'NETWORK_ERROR',
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  destroy(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  private resolveUrl(path?: string): URL {
    if (!path || path.trim().length === 0) {
      return new URL(this.parsedBaseUrl.toString());
    }

    const trimmed = path.trim();
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith('//')) {
      throw new BillerConfigurationError(
        `Relative path required for biller "${this.billerId}"; absolute URLs are not allowed: "${trimmed}"`,
      );
    }

    const queryIndex = trimmed.indexOf('?');
    const rawPathPart =
      queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
    const rawQueryPart =
      queryIndex === -1 ? '' : trimmed.slice(queryIndex);

    const basePathname = this.parsedBaseUrl.pathname.replace(/\/+$/, '');
    const relPathname = rawPathPart.replace(/^\/+/, '');
    const combinedPathname =
      relPathname.length > 0
        ? `${basePathname}/${relPathname}`
        : basePathname || '/';

    const search =
      rawQueryPart.length > 0 ? rawQueryPart : this.parsedBaseUrl.search;

    return new URL(`${this.parsedBaseUrl.origin}${combinedPathname}${search}`);
  }
}
