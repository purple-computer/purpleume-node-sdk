import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const testdata = (name: string): string => join(here, 'testdata', name);
export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

export const API_SECRET = 'pum_sk_01JCM4T8Z2Q0V7N3K5R9XB6DYE_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
export const KEY_ID = 'key_01JCM4T8Z2Q0V7N3K5R9XB6DYE';

/** One request the stub server saw. */
export interface Recorded {
  method: string;
  /** Path as sent (still percent-encoded). */
  path: string;
  query: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Reply {
  status: number;
  body?: string | object;
  headers?: Record<string, string>;
  /** Never answer (for timeout and abort tests). */
  hang?: boolean;
}

export interface Stub {
  url: string;
  requests: Recorded[];
  /** Resolves once the server has seen at least `n` requests. */
  seen(n: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * A stand-in for the API on a local port. It records requests and answers
 * from a queue of canned replies (the last one repeats).
 */
export async function startStub(...replies: Reply[]): Promise<Stub> {
  const requests: Recorded[] = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  const queue = [...replies];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const [path = '', query = ''] = (req.url ?? '').split('?');
      requests.push({ method: req.method ?? '', path, query, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      for (const w of [...waiters]) {
        if (requests.length >= w.n) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      }
      if (!reply) {
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"code":"internal","message":"no reply queued"}}');
        return;
      }
      if (reply.hang) return;
      const body = reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', ...reply.headers }).end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    seen: (n) =>
      new Promise<void>((resolve) => {
        if (requests.length >= n) resolve();
        else waiters.push({ n, resolve });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function errorBody(code: string, message: string, extra: Record<string, unknown> = {}): object {
  return { error: { code, message, requestId: 'req_01', ...extra } };
}

/** Lets pending I/O callbacks run. Not a timer, so it works under fake timers. */
export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
