import type { PushFn, PushOutcome } from './types.ts';

/**
 * The only module that talks HTTP to the push gateway. It reduces every result
 * to a PushOutcome (see types.ts) for the dispatcher to act on.
 */
export function createGatewayClient({
  gatewayUrl,
  callbackUrl,
  timeoutMs,
  launchesPerSecond,
}: {
  gatewayUrl: string;
  /** Read on every push, so the service can switch it when the relay goes down. */
  callbackUrl: () => string;
  timeoutMs: number;
  /** Upper bound on new requests per second (0 = unpaced). See createLaunchPacer. */
  launchesPerSecond: number;
}): PushFn {
  const pushUrl = new URL('/push', gatewayUrl).href;
  const pace = createLaunchPacer(launchesPerSecond);

  return async ({ token, platform, eventId, title, body, priority }) => {
    // Wait for a launch slot first: the timeout below must only start once the
    // request really goes out.
    await pace();
    try {
      const res = await fetch(pushUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          device_token: token,
          platform,
          event_id: eventId,
          title,
          body,
          priority,
          callback_url: callbackUrl(),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The status is what matters; drain the body so the socket is released.
      await res.arrayBuffer().catch(() => {});
      return classifyResponse(res.status, res.headers.get('retry-after'));
    } catch (err) {
      return classifyError(err);
    }
  };
}

export function classifyResponse(status: number, retryAfter?: string | null): PushOutcome {
  if (status >= 200 && status < 300) return { kind: 'ok', status };
  if (status === 410) return { kind: 'expired', status, detail: 'token expired (410)' };
  if (status === 429) {
    return { kind: 'rate_limited', status, retryAfterMs: parseRetryAfter(retryAfter) ?? 1000, detail: 'rate limited (429)' };
  }
  if (status >= 500) return { kind: 'transient', status, detail: `gateway error (${status})` };
  return { kind: 'rejected', status, detail: `gateway rejected the request (${status})` };
}

export function classifyError(err: unknown): PushOutcome {
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string } } | undefined;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return { kind: 'unknown', detail: 'no response from gateway (timeout)' };
  }
  const code = e?.cause?.code ?? e?.code;
  // Connection refused means the request never reached the gateway.
  if (code === 'ECONNREFUSED') return { kind: 'transient', detail: 'gateway unreachable (ECONNREFUSED)' };
  return { kind: 'unknown', detail: `network error (${code ?? e?.message ?? String(err)})` };
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (value === null || value === undefined || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Spreads new requests out to at most perSecond, in FIFO order.
 *
 * Why: the gateway opens one connection per request and its listen backlog
 * is tiny (the mock's is 5). Launching hundreds of pushes in the same tick, as
 * crash recovery does, overflows it, and the kernel retries the dropped
 * connects for seconds. We measured 300 simultaneous pushes reaching the
 * gateway up to 54s late. Our 4.5s timeout then fires on a request the gateway
 * still processes later, and the resend becomes a duplicate.
 */
export function createLaunchPacer(perSecond: number, now: () => number = Date.now): () => Promise<void> {
  if (perSecond <= 0) return () => Promise.resolve();
  const intervalMs = 1000 / perSecond;
  let nextSlot = 0;
  return () => {
    const t = now();
    const slot = Math.max(t, nextSlot);
    nextSlot = slot + intervalMs;
    const wait = slot - t;
    return wait < 1 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, wait));
  };
}
