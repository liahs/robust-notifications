import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Delivery, DeliveryStatus, NewEvent, Platform, Priority } from './types.ts';

/*
 * Durable state lives in SQLite (WAL mode). Committed transactions survive
 * kill -9; synchronous=NORMAL only risks the last commits on an OS/power crash.
 *
 * events.seq is a global, monotonically increasing acceptance order. Every
 * event commits in its own transaction, so comparing seq gives each user's
 * arrival order, which is the order we must deliver in.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT    NOT NULL UNIQUE,
  user_id      TEXT    NOT NULL,
  title        TEXT    NOT NULL,
  body         TEXT    NOT NULL,
  priority     TEXT    NOT NULL CHECK (priority IN ('high', 'normal')),
  occurred_at  TEXT,
  accepted_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  token            TEXT    PRIMARY KEY,
  user_id          TEXT    NOT NULL,
  platform         TEXT    NOT NULL,
  status           TEXT    NOT NULL CHECK (status IN ('active', 'expired', 'removed')),
  auto_provisioned INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_by_user ON devices (user_id);

CREATE TABLE IF NOT EXISTS deliveries (
  event_id     TEXT    NOT NULL REFERENCES events (event_id),
  token        TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN
                 ('pending', 'in_flight', 'uncertain', 'delivered', 'expired', 'cancelled', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  updated_at   INTEGER NOT NULL,
  delivered_at INTEGER,
  confirmed_at INTEGER,
  PRIMARY KEY (event_id, token)
);
CREATE INDEX IF NOT EXISTS deliveries_open ON deliveries (status)
  WHERE status IN ('pending', 'in_flight', 'uncertain');
CREATE INDEX IF NOT EXISTS deliveries_by_token ON deliveries (token, status);

CREATE TABLE IF NOT EXISTS attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id    TEXT    NOT NULL,
  token       TEXT    NOT NULL,
  attempt     INTEGER NOT NULL,
  started_at  INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome     TEXT    NOT NULL,
  http_status INTEGER,
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS attempts_by_event ON attempts (event_id);
`;

export interface EventRow {
  seq: number;
  event_id: string;
  user_id: string;
  title: string;
  body: string;
  priority: Priority;
  occurred_at: string | null;
  accepted_at: number;
}

export interface DeliveryRow {
  event_id: string;
  token: string;
  status: DeliveryStatus;
  attempts: number;
  last_error: string | null;
  updated_at: number;
  delivered_at: number | null;
  confirmed_at: number | null;
}

export interface AttemptRow {
  id: number;
  event_id: string;
  token: string;
  attempt: number;
  started_at: number;
  duration_ms: number;
  outcome: string;
  http_status: number | null;
  detail: string | null;
}

interface DeviceRef {
  token: string;
  platform: Platform;
}

interface OpenDeliveryRow extends DeliveryRow {
  seq: number;
  priority: Priority;
  title: string;
  body: string;
  accepted_at: number;
  platform: Platform;
}

export type AcceptResult = { created: true; deliveries: Delivery[] } | { created: false; event: EventRow };

export interface EventTrace {
  event: EventRow;
  deliveries: (DeliveryRow & { latency_ms: number | null })[];
  attempts: AttemptRow[];
}

export interface AttemptRecord {
  eventId: string;
  token: string;
  attempt: number;
  startedAt: number;
  durationMs: number;
  outcome: string;
  httpStatus?: number;
  detail?: string;
}

const PLATFORMS: readonly Platform[] = ['ios', 'android', 'web'];

/** FNV-1a: a stable hash so auto-provisioning gives the same devices every run. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** node:sqlite returns loosely typed rows; this is the one place we assert their shape. */
const row = <T>(value: unknown): T => value as T;

export class Store {
  readonly #db: DatabaseSync;
  readonly #q: Record<string, StatementSync>;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.#db.exec(SCHEMA);

    const sql = (text: string) => this.#db.prepare(text);
    this.#q = {
      findEvent: sql('SELECT * FROM events WHERE event_id = ?'),
      insertEvent: sql(`INSERT INTO events (event_id, user_id, title, body, priority, occurred_at, accepted_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      activeDevices: sql("SELECT token, platform FROM devices WHERE user_id = ? AND status = 'active' ORDER BY token"),
      hasAnyDevice: sql('SELECT 1 FROM devices WHERE user_id = ? LIMIT 1'),
      insertAutoDevice: sql(`INSERT OR IGNORE INTO devices (token, user_id, platform, status, auto_provisioned, created_at, updated_at)
                             VALUES (?, ?, ?, 'active', 1, ?, ?)`),
      upsertDevice: sql(`INSERT INTO devices (token, user_id, platform, status, auto_provisioned, created_at, updated_at)
                         VALUES (?, ?, ?, 'active', 0, ?, ?)
                         ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform,
                           status = 'active', auto_provisioned = 0, updated_at = excluded.updated_at`),
      setDeviceStatus: sql("UPDATE devices SET status = ?, updated_at = ? WHERE token = ? AND status = 'active'"),
      closeOpenForToken: sql(`UPDATE deliveries SET status = ?, last_error = ?, updated_at = ?
                              WHERE token = ? AND status IN ('pending', 'in_flight', 'uncertain')`),
      insertDelivery: sql("INSERT INTO deliveries (event_id, token, status, updated_at) VALUES (?, ?, 'pending', ?)"),
      markInFlight: sql("UPDATE deliveries SET status = 'in_flight', attempts = ?, updated_at = ? WHERE event_id = ? AND token = ?"),
      markStatus: sql('UPDATE deliveries SET status = ?, last_error = ?, updated_at = ? WHERE event_id = ? AND token = ?'),
      markDelivered: sql(`UPDATE deliveries SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?), updated_at = ?
                          WHERE event_id = ? AND token = ?`),
      confirm: sql('UPDATE deliveries SET confirmed_at = COALESCE(confirmed_at, ?) WHERE event_id = ? AND token = ? RETURNING status'),
      insertAttempt: sql(`INSERT INTO attempts (event_id, token, attempt, started_at, duration_ms, outcome, http_status, detail)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      inFlightToUncertain: sql("UPDATE deliveries SET status = 'uncertain' WHERE status = 'in_flight'"),
      openDeliveries: sql(`SELECT d.*, e.seq, e.priority, e.title, e.body, e.accepted_at, v.platform
                           FROM deliveries d
                           JOIN events e ON e.event_id = d.event_id
                           JOIN devices v ON v.token = d.token
                           WHERE d.status IN ('pending', 'in_flight', 'uncertain')
                           ORDER BY e.seq`),
      traceDeliveries: sql('SELECT * FROM deliveries WHERE event_id = ? ORDER BY token'),
      traceAttempts: sql('SELECT * FROM attempts WHERE event_id = ? ORDER BY id'),
      statusCounts: sql('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status'),
    };
  }

  close(): void {
    this.#db.close();
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Durably accepts an event and fans it out to one delivery per active device,
   * all in one transaction. A repeated event_id changes nothing and returns
   * { created: false }: that is the idempotency guarantee for upstream retries.
   */
  acceptEvent(ev: NewEvent, { autoProvision, now }: { autoProvision: boolean; now: number }): AcceptResult {
    return this.#transaction((): AcceptResult => {
      const existing = row<EventRow | undefined>(this.#q.findEvent.get(ev.eventId));
      if (existing) return { created: false, event: existing };

      const { lastInsertRowid } = this.#q.insertEvent.run(
        ev.eventId, ev.userId, ev.title, ev.body, ev.priority, ev.occurredAt ?? null, now,
      );
      let devices = row<DeviceRef[]>(this.#q.activeDevices.all(ev.userId));
      if (devices.length === 0 && autoProvision && !this.#q.hasAnyDevice.get(ev.userId)) {
        devices = this.#provisionDevices(ev.userId, now);
      }
      for (const device of devices) this.#q.insertDelivery.run(ev.eventId, device.token, now);

      const deliveries = devices.map((device): Delivery => ({
        eventId: ev.eventId,
        token: device.token,
        platform: device.platform,
        seq: Number(lastInsertRowid),
        priority: ev.priority,
        title: ev.title,
        body: ev.body,
        acceptedAt: now,
        attempts: 0,
        uncertain: false,
        confirmed: false,
        lastChangeAt: now,
      }));
      return { created: true, deliveries };
    });
  }

  /** 1-3 devices per user, chosen by a stable hash so reruns match. */
  #provisionDevices(userId: string, now: number): DeviceRef[] {
    const count = (hash(userId) % 3) + 1;
    const devices: DeviceRef[] = [];
    for (let i = 0; i < count; i++) {
      const device = { token: `tok_${userId}_${i}`, platform: PLATFORMS[i % PLATFORMS.length] };
      this.#q.insertAutoDevice.run(device.token, userId, device.platform, now, now);
      devices.push(device);
    }
    return devices;
  }

  registerDevice({ userId, token, platform, now }: { userId: string; token: string; platform: Platform; now: number }): void {
    this.#q.upsertDevice.run(token, userId, platform, now, now);
  }

  /** Removes a device and cancels anything still queued for it. Returns false if unknown. */
  removeDevice(token: string, now: number): boolean {
    return this.#transaction(() => {
      const { changes } = this.#q.setDeviceStatus.run('removed', now, token);
      if (changes === 0) return false;
      this.#q.closeOpenForToken.run('cancelled', 'device removed', now, token);
      return true;
    });
  }

  /** The gateway said 410: the token is dead, and so is everything queued for it. */
  expireDevice(token: string, now: number): number {
    return this.#transaction(() => {
      this.#q.setDeviceStatus.run('expired', now, token);
      return Number(this.#q.closeOpenForToken.run('expired', 'token expired (410)', now, token).changes);
    });
  }

  markInFlight(eventId: string, token: string, attempt: number, now: number): void {
    this.#q.markInFlight.run(attempt, now, eventId, token);
  }

  /** 'pending' means retry later; 'uncertain' means waiting for a callback. */
  markRetry(eventId: string, token: string, status: 'pending' | 'uncertain', reason: string | undefined, now: number): void {
    this.#q.markStatus.run(status, reason ?? null, now, eventId, token);
  }

  markFailed(eventId: string, token: string, reason: string | undefined, now: number): void {
    this.#q.markStatus.run('failed', reason ?? null, now, eventId, token);
  }

  markDelivered(eventId: string, token: string, now: number): void {
    this.#q.markDelivered.run(now, now, eventId, token);
  }

  /** Records the gateway's delivery callback. Returns null for an unknown delivery. */
  confirmDelivery(eventId: string, token: string, now: number): { status: DeliveryStatus; acceptedAt: number } | null {
    const updated = row<{ status: DeliveryStatus } | undefined>(this.#q.confirm.get(now, eventId, token));
    if (!updated) return null;
    const event = row<EventRow>(this.#q.findEvent.get(eventId));
    return { status: updated.status, acceptedAt: event.accepted_at };
  }

  recordAttempt(a: AttemptRecord): void {
    this.#q.insertAttempt.run(
      a.eventId, a.token, a.attempt, a.startedAt, a.durationMs, a.outcome, a.httpStatus ?? null, a.detail ?? null,
    );
  }

  /**
   * Startup recovery. Anything in flight when the process died may or may not
   * have reached the gateway, so it becomes 'uncertain'. Returns every
   * unfinished delivery in acceptance order.
   */
  recoverOpenDeliveries(): Delivery[] {
    return this.#transaction(() => {
      this.#q.inFlightToUncertain.run();
      return row<OpenDeliveryRow[]>(this.#q.openDeliveries.all()).map((r): Delivery => ({
        eventId: r.event_id,
        token: r.token,
        platform: r.platform,
        seq: r.seq,
        priority: r.priority,
        title: r.title,
        body: r.body,
        acceptedAt: r.accepted_at,
        attempts: r.attempts,
        uncertain: r.status === 'uncertain',
        confirmed: r.confirmed_at !== null,
        lastChangeAt: r.updated_at,
      }));
    });
  }

  /** Everything we know about one event: the answer to "what happened to X?". */
  traceEvent(eventId: string): EventTrace | null {
    const event = row<EventRow | undefined>(this.#q.findEvent.get(eventId));
    if (!event) return null;
    const deliveries = row<DeliveryRow[]>(this.#q.traceDeliveries.all(eventId)).map((d) => ({
      ...d,
      latency_ms: d.delivered_at === null ? null : d.delivered_at - event.accepted_at,
    }));
    return { event, deliveries, attempts: row<AttemptRow[]>(this.#q.traceAttempts.all(eventId)) };
  }

  deliveryStatusCounts(): Partial<Record<DeliveryStatus, number>> {
    const rows = row<{ status: DeliveryStatus; n: number }[]>(this.#q.statusCounts.all());
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }
}
