/** Shared domain types. Everything here is type-only and erased at runtime. */

export type Priority = 'high' | 'normal';
export type Platform = 'ios' | 'android' | 'web';

/**
 * Lifecycle of one (event, device) delivery:
 *   pending → in_flight → delivered
 *   in_flight → pending    5xx / 429: retry later
 *   in_flight → uncertain  no response: may have landed, wait for the callback
 *   in_flight → expired    410: the token is dead
 *   in_flight → failed     rejected, or gave up after the TTL
 *   pending   → cancelled  the device was removed
 */
export type DeliveryStatus =
  | 'pending'
  | 'in_flight'
  | 'uncertain'
  | 'delivered'
  | 'expired'
  | 'cancelled'
  | 'failed';

/** A validated /notify request. */
export interface NewEvent {
  eventId: string;
  userId: string;
  title: string;
  body: string;
  priority: Priority;
  occurredAt?: string | null;
}

/** In-memory view of a delivery the dispatcher is working on. */
export interface Delivery {
  eventId: string;
  token: string;
  platform: Platform;
  /** Global acceptance order; defines the order events must reach a device. */
  seq: number;
  priority: Priority;
  title: string;
  body: string;
  /** When /notify committed the event (epoch ms). Latency is measured from here. */
  acceptedAt: number;
  attempts: number;
  /** Last send got no response; it may or may not have reached the gateway. */
  uncertain: boolean;
  /** The gateway's delivery callback has arrived for this delivery. */
  confirmed: boolean;
  /** When the stored status last changed (epoch ms). */
  lastChangeAt: number;
}

export interface PushRequest {
  token: string;
  platform: Platform;
  eventId: string;
  title: string;
  body: string;
  priority: Priority;
}

/**
 * Every possible result of one gateway call, reduced to what the dispatcher
 * needs to decide the next step:
 *
 *   ok           202, accepted for delivery
 *   expired      410, the token is dead
 *   rate_limited 429, retry after retryAfterMs
 *   transient    5xx or gateway unreachable: definitely not delivered, retry
 *   unknown      no response: the gateway MAY have accepted it, so a blind
 *                resend risks a duplicate
 *   rejected     other 4xx: retrying the same request will not help
 */
export type PushOutcome =
  | { kind: 'ok'; status?: number; detail?: string }
  | { kind: 'rate_limited'; retryAfterMs: number; status?: number; detail?: string }
  | { kind: 'expired' | 'transient' | 'unknown' | 'rejected'; status?: number; detail?: string };

export type PushFn = (request: PushRequest) => Promise<PushOutcome>;
