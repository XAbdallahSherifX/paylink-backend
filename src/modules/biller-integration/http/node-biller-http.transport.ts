import http from 'node:http';
import https from 'node:https';
import { BillerHttpNetworkError } from '../errors/biller-integration.errors.js';
import type {
  BillerHttpTransport,
  BillerHttpTransportRequest,
  BillerHttpTransportResponse,
} from './biller-http-client.types.js';

interface NodeSystemError extends Error {
  code?: string;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Node.js HTTP/HTTPS transport bound to a biller's dedicated `http.Agent` and
 * `https.Agent`. Respects `AbortSignal` across the entire lifecycle (connect,
 * response headers, and response body streaming) so slowloris/hung sockets are
 * destroyed immediately when the 10-second wall-clock deadline fires.
 */
export class NodeBillerHttpTransport implements BillerHttpTransport {
  constructor(
    private readonly httpAgent: http.Agent,
    private readonly httpsAgent: https.Agent,
  ) {}

  execute(
    request: BillerHttpTransportRequest,
  ): Promise<BillerHttpTransportResponse> {
    return new Promise((resolve, reject) => {
      if (request.signal.aborted) {
        reject(createAbortError(request.signal.reason));
        return;
      }

      const isHttps = request.url.protocol === 'https:';
      const requester = isHttps ? https.request : http.request;
      const agent = isHttps ? this.httpsAgent : this.httpAgent;

      const headers: Record<string, string> = { ...request.headers };
      const bodyBuffer =
        request.body !== undefined
          ? Buffer.from(request.body, 'utf8')
          : undefined;
      if (
        bodyBuffer !== undefined &&
        !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
      ) {
        headers['content-length'] = String(bodyBuffer.byteLength);
      }

      let settled = false;
      let activeResponse: http.IncomingMessage | null = null;

      const finishResolve = (response: BillerHttpTransportResponse) => {
        if (settled) {
          return;
        }
        settled = true;
        request.signal.removeEventListener('abort', onAbort);
        resolve(response);
      };

      const finishReject = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        request.signal.removeEventListener('abort', onAbort);
        reject(error);
      };

      const req = requester(
        request.url,
        {
          method: request.method,
          headers,
          agent,
          signal: request.signal,
        },
        (res) => {
          activeResponse = res;
          const chunks: Buffer[] = [];

          res.on('data', (chunk: Buffer | string) => {
            chunks.push(
              typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
            );
          });

          res.on('end', () => {
            if (request.signal.aborted) {
              finishReject(createAbortError(request.signal.reason));
              return;
            }
            finishResolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });

          res.on('error', (err: NodeSystemError) => {
            if (request.signal.aborted) {
              finishReject(createAbortError(request.signal.reason));
              return;
            }
            finishReject(
              new BillerHttpNetworkError(
                request.billerId,
                err.message,
                err.code,
                { cause: err },
              ),
            );
          });

          res.on('close', () => {
            if (settled) {
              return;
            }
            if (request.signal.aborted) {
              finishReject(createAbortError(request.signal.reason));
              return;
            }
            if (!res.complete) {
              finishReject(
                new BillerHttpNetworkError(
                  request.billerId,
                  'Biller connection closed before response completed',
                  'ECONNRESET',
                ),
              );
            }
          });
        },
      );

      const onAbort = () => {
        const abortErr = createAbortError(request.signal.reason);
        req.destroy(abortErr);
        activeResponse?.destroy(abortErr);
        finishReject(abortErr);
      };

      request.signal.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err: NodeSystemError) => {
        if (request.signal.aborted || err.name === 'AbortError') {
          finishReject(createAbortError(request.signal.reason ?? err));
          return;
        }
        finishReject(
          new BillerHttpNetworkError(request.billerId, err.message, err.code, {
            cause: err,
          }),
        );
      });

      if (bodyBuffer !== undefined) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }
}
