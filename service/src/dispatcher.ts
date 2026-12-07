import { backoffMs } from './backoff.ts';
import type { Config } from './config.ts';
import type { Logger, Metrics } from './log.ts';
import type { Store } from './store.ts';
import type { Delivery, Platform, PushFn, PushOutcome } from './types.ts';

/*
 * Delivery engine.
 *
 * Every device token has a Lane: that device's unfinished deliveries in
 * acceptance (seq) order. A lane sends one request at a time and moves on only
 * once the head has a final outcome. That is what keeps each recipient's events
 * in order. Lanes for different devices run in parallel, up to maxInflight.
 *
 * Priority: a lane holding any high-priority delivery is taken from the high
 * ready-queue first, and highReservedSlots of the concurrency budget are only
 * usable by such lanes. A high event never overtakes an earlier event of the
 * same user; it pulls the user's whole lane forward instead.
 *
 *   pending ──send──> in_flight ──202──> delivered
 *      ^                 │
 *      ├── 5xx / 429 ────┤                (retry after backoff / Retry-After)
 *      │                 ├── no response ──> uncertain ──callback──> delivered
 *      └──── no callback within uncertainWaitMs ─┘
 *                        ├── 410 ──> expired   (and the rest of the lane)
 *                        └── 4xx / TTL ──> failed
 */

export type DispatcherConfig = Pick<
  Config,
  | 'maxInflight'
  | 'highReservedSlots'
  | 'uncertainWaitMs'
  | 'recoveryGraceMs'
  | 'backoffBaseMs'
  | 'backoffCapMs'
  | 'deliveryTtlMs'
>;

type LaneState = 'idle' | 'ready' | 'sending' | 'waiting';

class Lane {
  readonly token: string;
  readonly platform: Platform;
  /** Unfinished deliveries in seq order. Only queue[0] is ever sent. */
  queue: Delivery[] = [];
  highCount = 0;
  state: LaneState = 'idle';
  timer: NodeJS.Timeout | undefined;
  /** Set when the device expires or is removed; the lane is then discarded. */
  closed = false;

  constructor(token: string, platform: Platform) {
    this.token = token;
    this.platform = platform;
  }

  get head(): Delivery {
    return this.queue[0];
  }
}

export interface DispatcherStats {
  inflight: number;
  lanes: number;
  ready_high: number;
  ready_normal: number;
  queued_high: number;
  queued_normal: number;
}

export class Dispatcher {
  readonly #store: Store;
  readonly #push: PushFn;
  readonly #config: DispatcherConfig;
  readonly #log: Logger;
  readonly #metrics: Metrics;

  readonly #lanes = new Map<string, Lane>();
  readonly #readyHigh = new Set<Lane>();
  readonly #readyNormal = new Set<Lane>();
  readonly #queued = { high: 0, normal: 0 };
  #inflight = 0;

  constructor(deps: { store: Store; push: PushFn; config: DispatcherConfig; log: Logger; metrics: Metrics }) {
    this.#store = deps.store;
    this.#push = deps.push;
    this.#config = deps.config;
    this.#log = deps.log;
    this.#metrics = deps.metrics;
  }

  /** Reloads unfinished work after a restart. Call before accepting traffic. */
  recover(now = Date.now()): void {
    const open = this.#store.recoverOpenDeliveries();
    for (const d of open) this.#addToLane(d);

    let uncertain = 0;
    for (const lane of this.#lanes.values()) {
      const head = lane.head;
      if (!head.uncertain) {
        this.#makeReady(lane);
      } else if (head.confirmed) {
        this.#delivered(lane, head, now);
      } else {
        // It may have reached the gateway just before we died. Give its
        // delivery callback a chance to arrive before sending it again.
        uncertain++;
        const waitMs = Math.max(0, head.lastChangeAt + this.#config.recoveryGraceMs - now);
        this.#log.warn('delivery.recovered_uncertain', { event_id: head.eventId, token: lane.token, wait_ms: waitMs });
        this.#wait(lane, waitMs);
      }
    }
    this.#log.info('dispatcher.recovered', { open_deliveries: open.length, lanes: this.#lanes.size, uncertain });
    this.#pump();
  }

  /** Queues a freshly accepted delivery (already durable in the store). */
  enqueue(delivery: Delivery): void {
    const lane = this.#addToLane(delivery);
    if (lane.state === 'idle') {
      this.#makeReady(lane);
    } else if (delivery.priority === 'high' && this.#readyNormal.delete(lane)) {
      this.#readyHigh.add(lane); // priority boost for a lane already waiting its turn
    }
    this.#pump();
  }

  /** The device was removed through the API; stop working on it. */
  dropDevice(token: string): void {
    const lane = this.#lanes.get(token);
    if (lane) this.#closeLane(lane);
  }

  /**
   * The gateway confirmed delivery to the device. Usually the 202 already told
   * us, but after a timeout or a crash this is how an 'uncertain' delivery is
   * settled without sending it twice.
   */
  onCallback(eventId: string, token: string, now = Date.now()): boolean {
    const confirmed = this.#store.confirmDelivery(eventId, token, now);
    if (!confirmed) {
      this.#log.warn('callback.unknown_delivery', { event_id: eventId, token });
      return false;
    }
    this.#metrics.observe('notify_to_device_confirmed_ms', now - confirmed.acceptedAt);

    const lane = this.#lanes.get(token);
    const head = lane?.head;
    if (lane && head?.eventId === eventId) {
      head.confirmed = true;
      if (lane.state === 'waiting' && head.uncertain) {
        clearTimeout(lane.timer);
        lane.timer = undefined;
        this.#log.info('delivery.confirmed_by_callback', { event_id: eventId, token });
        this.#delivered(lane, head, now);
        this.#pump();
      }
    }
    return true;
  }

  stats(): DispatcherStats {
    return {
      inflight: this.#inflight,
      lanes: this.#lanes.size,
      ready_high: this.#readyHigh.size,
      ready_normal: this.#readyNormal.size,
      queued_high: this.#queued.high,
      queued_normal: this.#queued.normal,
    };
  }

  #addToLane(d: Delivery): Lane {
    let lane = this.#lanes.get(d.token);
    if (!lane) {
      lane = new Lane(d.token, d.platform);
      this.#lanes.set(d.token, lane);
    }
    // seq only grows (events are accepted one transaction at a time, and
    // recovery loads in seq order), so appending keeps the queue sorted.
    lane.queue.push(d);
    this.#queued[d.priority]++;
    if (d.priority === 'high') lane.highCount++;
    return lane;
  }

  #makeReady(lane: Lane): void {
    if (lane.closed) return;
    if (lane.queue.length === 0) {
      lane.state = 'idle';
      this.#lanes.delete(lane.token);
      return;
    }
    lane.state = 'ready';
    (lane.highCount > 0 ? this.#readyHigh : this.#readyNormal).add(lane);
  }

  /** Starts as many sends as the concurrency budget allows, high lanes first. */
  #pump(): void {
    const { maxInflight, highReservedSlots } = this.#config;
    for (;;) {
      let ready: Set<Lane>;
      if (this.#readyHigh.size > 0 && this.#inflight < maxInflight) ready = this.#readyHigh;
      else if (this.#readyNormal.size > 0 && this.#inflight < maxInflight - highReservedSlots) ready = this.#readyNormal;
      else return;

      // Oldest first: Sets iterate in insertion order.
      const lane = ready.values().next().value as Lane;
      ready.delete(lane);
      void this.#send(lane);
    }
  }

  async #send(lane: Lane): Promise<void> {
    const d = lane.head;
    lane.state = 'sending';
    this.#inflight++;
    d.attempts++;
    const startedAt = Date.now();

    let result: PushOutcome;
    try {
      // Persist before sending: if we die mid-request, recovery knows this
      // delivery may already have reached the gateway.
      this.#store.markInFlight(d.eventId, d.token, d.attempts, startedAt);
      result = await this.#push({
        token: d.token,
        platform: lane.platform,
        eventId: d.eventId,
        title: d.title,
        body: d.body,
        priority: d.priority,
      });
    } catch (err) {
      result = { kind: 'transient', detail: `internal error: ${(err as Error).message}` };
    } finally {
      this.#inflight--;
    }

    const finishedAt = Date.now();
    try {
      this.#store.recordAttempt({
        eventId: d.eventId,
        token: d.token,
        attempt: d.attempts,
        startedAt,
        durationMs: finishedAt - startedAt,
        outcome: result.kind,
        httpStatus: result.status,
        detail: result.detail,
      });
      this.#metrics.inc(`gateway_${result.kind}`);
      this.#metrics.observe('gateway_attempt_ms', finishedAt - startedAt);
      this.#settle(lane, d, result, finishedAt);
    } catch (err) {
      this.#log.error('dispatcher.internal_error', { event_id: d.eventId, token: d.token, error: (err as Error).message });
      if (!lane.closed) this.#wait(lane, this.#config.backoffCapMs);
    }
    this.#pump();
  }

  #settle(lane: Lane, d: Delivery, result: PushOutcome, now: number): void {
    if (lane.closed) {
      // The device was removed or expired while this request was in flight.
      if (result.kind === 'ok') this.#store.markDelivered(d.eventId, d.token, now);
      return;
    }
    switch (result.kind) {
      case 'ok':
        return this.#delivered(lane, d, now);
      case 'expired':
        return this.#expire(lane, d, now);
      case 'rate_limited':
        return this.#retry(lane, d, 'pending', result.retryAfterMs, result.detail, now);
      case 'transient': {
        const delay = backoffMs(d.attempts, { baseMs: this.#config.backoffBaseMs, capMs: this.#config.backoffCapMs });
        return this.#retry(lane, d, 'pending', delay, result.detail, now);
      }
      case 'unknown':
        if (d.confirmed) return this.#delivered(lane, d, now); // the callback beat the lost response
        d.uncertain = true;
        return this.#retry(lane, d, 'uncertain', this.#config.uncertainWaitMs, result.detail, now);
      case 'rejected':
        return this.#fail(lane, d, result.detail, now);
    }
  }

  #delivered(lane: Lane, d: Delivery, now: number): void {
    d.uncertain = false;
    this.#store.markDelivered(d.eventId, d.token, now);
    const latency = now - d.acceptedAt;
    this.#metrics.inc('deliveries_delivered');
    this.#metrics.observe('notify_to_gateway_ack_ms', latency);
    this.#metrics.observe(`notify_to_gateway_ack_ms_${d.priority}`, latency);
    this.#log.info('delivery.delivered', { event_id: d.eventId, token: d.token, attempts: d.attempts, latency_ms: latency });
    this.#shift(lane);
    this.#makeReady(lane);
  }

  #retry(
    lane: Lane,
    d: Delivery,
    status: 'pending' | 'uncertain',
    delayMs: number,
    reason: string | undefined,
    now: number,
  ): void {
    if (now - d.acceptedAt > this.#config.deliveryTtlMs) {
      return this.#fail(lane, d, `gave up after ${d.attempts} attempts; last error: ${reason}`, now);
    }
    this.#store.markRetry(d.eventId, d.token, status, reason, now);
    this.#metrics.inc('delivery_retries');
    this.#log.info('delivery.retry_scheduled', {
      event_id: d.eventId, token: d.token, attempt: d.attempts, reason, state: status, retry_in_ms: delayMs,
    });
    this.#wait(lane, delayMs);
  }

  #expire(lane: Lane, d: Delivery, now: number): void {
    const skipped = lane.queue.slice(1).map((x) => x.eventId);
    this.#store.expireDevice(lane.token, now);
    this.#metrics.inc('devices_expired');
    this.#metrics.inc('deliveries_expired', lane.queue.length);
    this.#log.warn('device.expired', { event_id: d.eventId, token: lane.token, skipped_event_ids: skipped });
    this.#closeLane(lane);
  }

  #fail(lane: Lane, d: Delivery, reason: string | undefined, now: number): void {
    this.#store.markFailed(d.eventId, d.token, reason, now);
    this.#metrics.inc('deliveries_failed');
    this.#log.error('delivery.failed', { event_id: d.eventId, token: d.token, attempts: d.attempts, reason });
    this.#shift(lane);
    this.#makeReady(lane);
  }

  /** Parks the lane; when the timer fires the head is sent again. */
  #wait(lane: Lane, ms: number): void {
    lane.state = 'waiting';
    lane.timer = setTimeout(() => {
      lane.timer = undefined;
      if (lane.closed) return;
      const head = lane.head;
      if (head.uncertain) {
        // No confirmation arrived, so the push most likely never landed.
        // Resending risks a duplicate; not resending risks a missed alert.
        head.uncertain = false;
        this.#store.markRetry(head.eventId, head.token, 'pending', 'no delivery confirmation; resending', Date.now());
        this.#metrics.inc('deliveries_resent_unconfirmed');
        this.#log.warn('delivery.unconfirmed_resend', { event_id: head.eventId, token: head.token });
      }
      this.#makeReady(lane);
      this.#pump();
    }, ms);
  }

  #shift(lane: Lane): void {
    const d = lane.queue.shift();
    if (!d) return;
    this.#queued[d.priority]--;
    if (d.priority === 'high') lane.highCount--;
  }

  #closeLane(lane: Lane): void {
    lane.closed = true;
    clearTimeout(lane.timer);
    this.#readyHigh.delete(lane);
    this.#readyNormal.delete(lane);
    this.#lanes.delete(lane.token);
    for (const d of lane.queue) this.#queued[d.priority]--;
    lane.queue = [];
    lane.highCount = 0;
  }
}
