import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

export interface RecordedMockRequest {
  readonly method: string;
  readonly pathname: string;
}

export interface MockBillerServerHandle {
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly reset: () => void;
  readonly getRequestCount: (filter?: {
    readonly method?: string;
    readonly pathPrefix?: string;
  }) => number;
  readonly getRequests: () => readonly RecordedMockRequest[];
  readonly close: () => Promise<void>;
}

export function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
      );
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => reject(err));
  });
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

export function sendXml(
  res: http.ServerResponse,
  statusCode: number,
  xml: string,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    'content-type': 'text/xml; charset=utf-8',
    'content-length': Buffer.byteLength(xml, 'utf8'),
  });
  res.end(xml);
}

export function getHeaderString(
  req: http.IncomingMessage,
  headerName: string,
): string | null {
  const val = req.headers[headerName.toLowerCase()];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(val) && val.length > 0) {
    const trimmed = val[0]?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Sleeps for `delayMs` while listening for client disconnect (`req` close before
 * response finishes) so aborted 12-second timeout requests release timers cleanly.
 * Returns `false` if aborted before the delay elapsed.
 */
export function delayAbortable(
  delayMs: number,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  activeTimers: Set<NodeJS.Timeout>,
): Promise<boolean> {
  if (delayMs <= 0) {
    return Promise.resolve(!res.destroyed);
  }

  return new Promise((resolve) => {
    let settled = false;

    const cleanup = () => {
      res.removeListener('close', onAbort);
      req.removeListener('aborted', onAbort);
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      activeTimers.delete(timer);
      cleanup();
      resolve(false);
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      activeTimers.delete(timer);
      cleanup();
      resolve(!res.destroyed);
    }, delayMs);

    activeTimers.add(timer);
    res.once('close', onAbort);
    req.once('aborted', onAbort);
  });
}

export function postWebhookCallback(
  urlString: string,
  rawBody: string,
  headers: Record<string, string>,
): Promise<void> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(urlString);
    } catch {
      resolve();
      return;
    }

    const requester = target.protocol === 'https:' ? https.request : http.request;
    const bodyBuffer = Buffer.from(rawBody, 'utf8');

    const req = requester(
      target,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(bodyBuffer.byteLength),
          ...headers,
        },
        timeout: 5_000,
      },
      (res) => {
        res.resume();
        res.once('end', () => resolve());
        res.once('error', () => resolve());
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => resolve());

    req.write(bodyBuffer);
    req.end();
  });
}

export async function startMockHttpServer(params: {
  readonly name: string;
  readonly host?: string;
  readonly port?: number;
  readonly activeTimers: Set<NodeJS.Timeout>;
  readonly onReset: () => void;
  readonly handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => Promise<void>;
}): Promise<MockBillerServerHandle> {
  const host = params.host ?? '127.0.0.1';
  const requestedPort = params.port ?? 0;
  const recordedRequests: RecordedMockRequest[] = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = reqUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/__mock/stats') {
      sendJson(res, 200, {
        service: params.name,
        totalRequests: recordedRequests.length,
        requests: [...recordedRequests],
      });
      return;
    }

    if (method === 'POST' && pathname === '/__mock/reset') {
      recordedRequests.length = 0;
    } else if (pathname !== '/health' && !pathname.startsWith('/__mock/')) {
      recordedRequests.push({ method, pathname });
    }

    params.handler(req, res).catch((err: unknown) => {
      const message =
        err instanceof Error ? err.message : 'Mock server internal error';
      sendJson(res, 500, { errorCode: 'MOCK_INTERNAL_ERROR', message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const actualPort = address.port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    name: params.name,
    host,
    port: actualPort,
    baseUrl: `http://${displayHost}:${actualPort}`,
    reset: () => {
      for (const timer of params.activeTimers) {
        clearTimeout(timer);
      }
      params.activeTimers.clear();
      recordedRequests.length = 0;
      params.onReset();
    },
    getRequestCount: (filter) => {
      if (!filter) {
        return recordedRequests.length;
      }
      const methodFilter = filter.method?.toUpperCase();
      return recordedRequests.filter((entry) => {
        if (methodFilter && entry.method !== methodFilter) {
          return false;
        }
        if (
          filter.pathPrefix &&
          !entry.pathname.startsWith(filter.pathPrefix)
        ) {
          return false;
        }
        return true;
      }).length;
    },
    getRequests: () => [...recordedRequests],
    async close(): Promise<void> {
      for (const timer of params.activeTimers) {
        clearTimeout(timer);
      }
      params.activeTimers.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
