import http from 'node:http';
import https from 'node:https';

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * HTTP/1.1 `fetch`-compatible transport backed by `node:https` / `node:http`.
 *
 * Bypasses Node's built-in `undici` HTTP/2 connection pool, which can fail with
 * `TypeError: fetch failed <- The session has been destroyed` when uploading
 * large batch payloads or reusing pooled H2 sessions across sequential chunks.
 *
 * Wraps transport errors as `TypeError('fetch failed', { cause })` so Speakeasy
 * SDKs (`@openrouter/sdk`, `@mistralai/mistralai`) recognize them as retryable
 * connection errors via `isConnectionError`.
 */
export async function http1Fetch(input: Request | URL | string, init?: RequestInit): Promise<Response> {
  const req = input instanceof Request && init === undefined ? input : new Request(input, init);
  const url = new URL(req.url);
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;

  if (req.signal?.aborted) {
    throw req.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = value;
  });

  let bodyBuffer: Buffer | null = null;
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null) {
    const ab = await req.arrayBuffer();
    bodyBuffer = Buffer.from(ab);
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuffer.byteLength);
    }
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const clientReq = transport.request(
      url,
      {
        method: req.method,
        headers,
        // Use a dedicated socket per request so large batch uploads never hit a stale pooled session.
        agent: false,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          settle(() => {
            const responseHeaders = new Headers();
            for (const [key, val] of Object.entries(res.headers)) {
              if (val === undefined) continue;
              if (Array.isArray(val)) {
                for (const v of val) responseHeaders.append(key, v);
              } else {
                responseHeaders.set(key, val);
              }
            }
            const status = res.statusCode ?? 200;
            const body = NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks);
            resolve(
              new Response(body, {
                status,
                statusText: res.statusMessage ?? '',
                headers: responseHeaders,
              })
            );
          });
        });
        res.on('error', err => {
          settle(() => {
            reject(new TypeError('fetch failed', { cause: err }));
          });
        });
      }
    );

    const onAbort = () => {
      const reason = req.signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      clientReq.destroy();
      settle(() => {
        reject(reason);
      });
    };

    if (req.signal) {
      req.signal.addEventListener('abort', onAbort, { once: true });
    }

    clientReq.on('error', err => {
      settle(() => {
        if (req.signal?.aborted) {
          reject(req.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        reject(new TypeError('fetch failed', { cause: err }));
      });
    });

    if (bodyBuffer !== null) {
      clientReq.write(bodyBuffer);
    }
    clientReq.end();
  });
}
