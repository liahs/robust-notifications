/*
 * Callback relay: a tiny process that outlives the service.
 *
 * The gateway sends each delivery callback once, ~200ms after it accepts a
 * push, and never retries. If the service is down at that moment (kill -9,
 * restart), the confirmation is gone and recovery has to re-send the push,
 * which the device then receives twice.
 *
 * So callbacks go to this relay instead. It answers the gateway at once,
 * buffers the callback in memory and forwards it to the service. While the
 * service is down the buffer just grows. On startup the service drains the
 * buffer (POST /drain) before it recovers in-flight work, so every push the
 * gateway accepted while we were down is confirmed, not re-sent.
 *
 * The service spawns the relay detached and reuses it across restarts. The
 * relay exits on its own once no service has checked in for RELAY_IDLE_EXIT_MS.
 *
 * Env: RELAY_PORT, FORWARD_URL (the service's base URL), RELAY_IDLE_EXIT_MS.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createLogger, type Logger } from './log.ts';

export interface RelayedCallback {
  event_id: string;
  device_token: string;
  delivered_at?: unknown;
  status?: unknown;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_CONCURRENT_FORWARDS = 64;

export interface RelayOptions {
  forwardUrl: string;
  log: Logger;
  maxBuffer?: number;
  retryMs?: number;
}

export interface Relay {
  server: http.Server;
  /** Milliseconds since a service last checked in, drained or took a forward. */
  idleMs(): number;
  stats(): { buffered: number; forwarding: number; dropped: number };
}

export function createRelay({ forwardUrl, log, maxBuffer = 200_000, retryMs = 250 }: RelayOptions): Relay {
  const buffer: RelayedCallback[] = [];
  let forwarding = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let lastServiceContact = Date.now();
  let dropped = 0;

  async function forward(cb: RelayedCallback): Promise<void> {
    const res = await fetch(new URL('/callbacks/delivery', forwardUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cb),
      signal: AbortSignal.timeout(2000),
    });
    await res.body?.cancel();
    if (res.status >= 500) throw new Error(`service answered ${res.status}`);
  }

  function pump(): void {
    while (buffer.length > 0 && forwarding < MAX_CONCURRENT_FORWARDS && retryTimer === undefined) {
      const cb = buffer.shift() as RelayedCallback;
      forwarding++;
      forward(cb)
        .then(() => {
          lastServiceContact = Date.now();
        })
        .catch(() => {
          // Service is down or restarting: keep it, try again shortly.
          buffer.unshift(cb);
          retryTimer ??= setTimeout(() => {
            retryTimer = undefined;
            pump();
          }, retryMs);
        })
        .finally(() => {
          forwarding--;
          pump();
        });
    }
  }

  const stats = () => ({ buffered: buffer.length, forwarding, dropped });

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (req.method === 'POST' && path === '/callbacks/delivery') {
      const body = (await readBody(req)) as Partial<RelayedCallback> | null;
      res.writeHead(204).end();
      if (typeof body?.event_id !== 'string' || typeof body.device_token !== 'string') return;
      if (buffer.length >= maxBuffer) {
        dropped++;
        log.error('relay.buffer_full', { event_id: body.event_id, token: body.device_token });
        return;
      }
      buffer.push(body as RelayedCallback);
      pump();
      return;
    }

    // The service calls this on startup, before recovery, to take everything
    // that arrived while it was down.
    if (req.method === 'POST' && path === '/drain') {
      lastServiceContact = Date.now();
      const callbacks = buffer.splice(0, buffer.length);
      if (callbacks.length > 0) log.info('relay.drained', { callbacks: callbacks.length });
      return sendJson(res, 200, { callbacks });
    }

    if (req.method === 'GET' && path === '/healthz') {
      lastServiceContact = Date.now();
      return sendJson(res, 200, { ok: true, relay: true, forward_url: forwardUrl, ...stats() });
    }

    sendJson(res, 404, { error: `no route for ${req.method} ${path}` });
  });

  server.on('close', () => clearTimeout(retryTimer));
  return { server, idleMs: () => Date.now() - lastServiceContact, stats };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

if (import.meta.main) {
  const port = Number(process.env.RELAY_PORT ?? 8081);
  const forwardUrl = process.env.FORWARD_URL ?? 'http://127.0.0.1:8080';
  const idleExitMs = Number(process.env.RELAY_IDLE_EXIT_MS ?? 60_000);
  const log = createLogger({ level: process.env.LOG_LEVEL ?? 'info' });

  const relay = createRelay({ forwardUrl, log });
  // All interfaces, like the service, so a gateway in Docker or on another
  // host can reach it.
  relay.server.listen(port, () => log.info('relay.listening', { port, forward_url: forwardUrl, idle_exit_ms: idleExitMs }));

  // No service for a while (it was stopped for good): don't linger.
  setInterval(() => {
    if (relay.idleMs() > idleExitMs) {
      log.info('relay.idle_exit', relay.stats());
      process.exit(0);
    }
  }, 1000).unref();
}
