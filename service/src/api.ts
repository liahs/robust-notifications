import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import type { Dispatcher } from './dispatcher.ts';
import type { Logger, Metrics } from './log.ts';
import type { Store } from './store.ts';
import type { NewEvent, Platform, Priority } from './types.ts';

const MAX_BODY_BYTES = 64 * 1024;
const PRIORITIES: ReadonlySet<string> = new Set<Priority>(['high', 'normal']);
const PLATFORMS: ReadonlySet<string> = new Set<Platform>(['ios', 'android', 'web']);

export interface ApiDeps {
  store: Store;
  dispatcher: Dispatcher;
  metrics: Metrics;
  log: Logger;
  config: Pick<Config, 'autoProvisionDevices'>;
}

type Json = Record<string, unknown>;

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createServer(deps: ApiDeps): http.Server {
  return http.createServer((req, res) => {
    route(deps, req, res).catch((err: Error) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) deps.log.error('http.internal_error', { method: req.method, path: req.url, error: err.message });
      sendJson(res, status, { error: err.message });
    });
  });
}

async function route(deps: ApiDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const param = (prefix: string) => decodeURIComponent(path.slice(prefix.length));

  if (req.method === 'POST' && path === '/notify') return notify(deps, req, res);
  if (req.method === 'POST' && path === '/devices') return registerDevice(deps, req, res);
  if (req.method === 'DELETE' && path.startsWith('/devices/')) return removeDevice(deps, res, param('/devices/'));
  if (req.method === 'POST' && path === '/callbacks/delivery') return deliveryCallback(deps, req, res);
  if (req.method === 'GET' && path.startsWith('/events/')) return traceEvent(deps, res, param('/events/'));
  if (req.method === 'GET' && path === '/metrics') return metrics(deps, res);
  if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true });
  throw new HttpError(404, `no route for ${req.method} ${path}`);
}

/**
 * Returns 202 only after the event and its deliveries are committed, so an
 * acknowledged event survives a crash. A repeated event_id returns 200 and
 * changes nothing, so upstream retries are safe.
 */
async function notify({ store, dispatcher, metrics, log, config }: ApiDeps, req: IncomingMessage, res: ServerResponse) {
  const event = parseNotify(await readJson(req));
  const result = store.acceptEvent(event, { autoProvision: config.autoProvisionDevices, now: Date.now() });

  if (!result.created) {
    metrics.inc('notify_duplicates');
    log.info('event.duplicate_ignored', { event_id: event.eventId });
    return sendJson(res, 200, { event_id: event.eventId, status: 'duplicate' });
  }

  for (const delivery of result.deliveries) dispatcher.enqueue(delivery);
  metrics.inc('notify_accepted');
  metrics.inc(`notify_accepted_${event.priority}`);
  if (result.deliveries.length === 0) metrics.inc('notify_no_active_devices');
  log.info('event.accepted', {
    event_id: event.eventId,
    user_id: event.userId,
    priority: event.priority,
    tokens: result.deliveries.map((d) => d.token),
  });
  return sendJson(res, 202, { event_id: event.eventId, status: 'accepted', devices: result.deliveries.length });
}

const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const stringOr = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);

function parseNotify(body: Json): NewEvent {
  if (!nonEmptyString(body.event_id)) throw new HttpError(400, 'event_id is required');
  if (!nonEmptyString(body.recipient_user_id)) throw new HttpError(400, 'recipient_user_id is required');
  const priority = body.priority ?? 'normal';
  if (typeof priority !== 'string' || !PRIORITIES.has(priority)) {
    throw new HttpError(400, 'priority must be "high" or "normal"');
  }
  return {
    eventId: body.event_id,
    userId: body.recipient_user_id,
    title: stringOr(body.title, ''),
    body: stringOr(body.body, ''),
    priority: priority as Priority,
    occurredAt: typeof body.occurred_at === 'string' ? body.occurred_at : null,
  };
}

async function registerDevice({ store, log }: ApiDeps, req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  if (!nonEmptyString(body.user_id)) throw new HttpError(400, 'user_id is required');
  if (!nonEmptyString(body.token)) throw new HttpError(400, 'token is required');
  if (typeof body.platform !== 'string' || !PLATFORMS.has(body.platform)) {
    throw new HttpError(400, 'platform must be one of ios, android, web');
  }
  const platform = body.platform as Platform;

  store.registerDevice({ userId: body.user_id, token: body.token, platform, now: Date.now() });
  log.info('device.registered', { user_id: body.user_id, token: body.token, platform });
  return sendJson(res, 201, { token: body.token, status: 'active' });
}

function removeDevice({ store, dispatcher, log }: ApiDeps, res: ServerResponse, token: string) {
  if (!store.removeDevice(token, Date.now())) throw new HttpError(404, 'unknown or inactive device');
  dispatcher.dropDevice(token);
  log.info('device.removed', { token });
  res.writeHead(204).end();
}

async function deliveryCallback({ dispatcher }: ApiDeps, req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  if (nonEmptyString(body.event_id) && nonEmptyString(body.device_token)) {
    dispatcher.onCallback(body.event_id, body.device_token);
  }
  res.writeHead(204).end();
}

function traceEvent({ store }: ApiDeps, res: ServerResponse, eventId: string) {
  const trace = store.traceEvent(eventId);
  if (!trace) throw new HttpError(404, `no event ${eventId}`);
  return sendJson(res, 200, trace);
}

function metrics({ store, dispatcher, metrics: m }: ApiDeps, res: ServerResponse) {
  return sendJson(res, 200, {
    ...m.snapshot(),
    dispatcher: dispatcher.stats(),
    deliveries_by_status: store.deliveryStatusCounts(),
  });
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid json');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'expected a JSON object');
  }
  return parsed as Json;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}
