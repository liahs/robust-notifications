import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import type { PushOutcome, PushRequest } from '../src/types.ts';
import { notify, setup, sleep, waitFor } from './helpers.ts';

/** A fake gateway: records accepted pushes per token; the outcome is chosen per call. */
function fakeGateway(decide: (request: PushRequest, callNumber: number) => PushOutcome | Promise<PushOutcome>) {
  const accepted = new Map<string, string[]>();
  const calls: PushRequest[] = [];
  const push = async (request: PushRequest): Promise<PushOutcome> => {
    calls.push(request);
    const outcome = await decide(request, calls.length);
    if (outcome.kind === 'ok') {
      if (!accepted.has(request.token)) accepted.set(request.token, []);
      accepted.get(request.token)!.push(request.eventId);
    }
    return outcome;
  };
  return { push, accepted, calls };
}

function registerDevices(store: Store, userId: string, tokens: string[]): void {
  for (const token of tokens) store.registerDevice({ userId, token, platform: 'ios', now: Date.now() });
}

test('delivers every event once, in order, to every device despite flaky responses', async () => {
  const gw = fakeGateway(async (): Promise<PushOutcome> => {
    await sleep(Math.random() * 4);
    const r = Math.random();
    if (r < 0.25) return { kind: 'transient', status: 503 };
    if (r < 0.35) return { kind: 'rate_limited', retryAfterMs: 2 };
    return { kind: 'ok', status: 202 };
  });
  const ctx = setup({ push: gw.push });
  registerDevices(ctx.store, 'u', ['a', 'b', 'c']);

  const ids: string[] = [];
  for (let i = 0; i < 30; i++) ids.push(notify(ctx, 'u').event.eventId);

  await waitFor(() => ['a', 'b', 'c'].every((t) => gw.accepted.get(t)?.length === ids.length), { message: 'all delivered' });
  await sleep(20);
  for (const token of ['a', 'b', 'c']) assert.deepEqual(gw.accepted.get(token), ids, `order on ${token}`);
  assert.deepEqual(ctx.store.deliveryStatusCounts(), { delivered: 90 });
});

test('a 410 expires that device only; the event still reaches the others', async () => {
  const gw = fakeGateway((p) => (p.token === 'dead' ? { kind: 'expired', status: 410 } : { kind: 'ok' }));
  const ctx = setup({ push: gw.push });
  registerDevices(ctx.store, 'u', ['dead', 'live']);

  const first = notify(ctx, 'u').event.eventId;
  const second = notify(ctx, 'u').event.eventId;
  await waitFor(() => gw.accepted.get('live')?.length === 2);

  assert.deepEqual(gw.accepted.get('live'), [first, second]);
  assert.equal(gw.calls.filter((c) => c.token === 'dead').length, 1, 'expired token is not retried');
  const later = notify(ctx, 'u').result;
  assert.ok(later.created);
  assert.deepEqual(later.deliveries.map((d) => d.token), ['live']);
});

test('a 429 waits for Retry-After before trying again', async () => {
  const times: number[] = [];
  const gw = fakeGateway((_p, n): PushOutcome => {
    times.push(Date.now());
    return n === 1 ? { kind: 'rate_limited', retryAfterMs: 60 } : { kind: 'ok' };
  });
  const ctx = setup({ push: gw.push });
  registerDevices(ctx.store, 'u', ['a']);
  notify(ctx, 'u');

  await waitFor(() => gw.accepted.get('a')?.length === 1);
  assert.ok(times[1] - times[0] >= 55, `retried after ${times[1] - times[0]}ms`);
});

test('after a timeout, a delivery callback settles the push without resending it', async () => {
  const gw = fakeGateway(() => ({ kind: 'unknown', detail: 'timeout' }));
  const ctx = setup({ push: gw.push, config: { uncertainWaitMs: 200 } });
  registerDevices(ctx.store, 'u', ['a']);
  const { eventId } = notify(ctx, 'u').event;

  await waitFor(() => gw.calls.length === 1);
  await sleep(10);
  ctx.dispatcher.onCallback(eventId, 'a');
  await sleep(250);

  assert.equal(gw.calls.length, 1, 'no second push');
  assert.equal(ctx.store.traceEvent(eventId)?.deliveries[0].status, 'delivered');
});

test('after a timeout with no callback, the push is sent again', async () => {
  const gw = fakeGateway((_p, n): PushOutcome => (n === 1 ? { kind: 'unknown' } : { kind: 'ok' }));
  const ctx = setup({ push: gw.push });
  registerDevices(ctx.store, 'u', ['a']);
  notify(ctx, 'u');

  await waitFor(() => gw.accepted.get('a')?.length === 1);
  assert.equal(gw.calls.length, 2);
});

test('crash recovery: a confirmed in-flight push is not resent, an unconfirmed one is', async () => {
  const store = new Store(':memory:');
  registerDevices(store, 'u', ['a', 'b']);
  store.acceptEvent(
    { eventId: 'evt_crash', userId: 'u', title: 't', body: 'b', priority: 'high' },
    { autoProvision: false, now: Date.now() },
  );
  // The previous process died with both pushes on the wire.
  store.markInFlight('evt_crash', 'a', 1, Date.now());
  store.markInFlight('evt_crash', 'b', 1, Date.now());

  const gw = fakeGateway(() => ({ kind: 'ok' }));
  const ctx = setup({ push: gw.push, store });
  ctx.dispatcher.recover();
  assert.equal(gw.calls.length, 0, 'nothing is resent immediately');

  ctx.dispatcher.onCallback('evt_crash', 'a'); // the gateway did accept the push to 'a'
  await waitFor(() => gw.calls.length === 1);
  await sleep(40);

  assert.deepEqual(gw.calls.map((c) => c.token), ['b']);
  assert.deepEqual(store.deliveryStatusCounts(), { delivered: 2 });
});

test("a high-priority event skips other users' backlog but never its own user's earlier events", async () => {
  const gw = fakeGateway(async (): Promise<PushOutcome> => {
    await sleep(5);
    return { kind: 'ok' };
  });
  const ctx = setup({ push: gw.push, config: { maxInflight: 2, highReservedSlots: 1 } });

  for (let i = 0; i < 40; i++) {
    registerDevices(ctx.store, `bulk_${i}`, [`bulk_${i}`]);
    notify(ctx, `bulk_${i}`);
  }
  registerDevices(ctx.store, 'nurse', ['nurse']);
  const before = notify(ctx, 'nurse').event.eventId;
  const fall = notify(ctx, 'nurse', { priority: 'high' }).event.eventId;

  await waitFor(() => gw.calls.length === 42, { message: 'all sent' });
  const order = gw.calls.map((c) => c.eventId);
  assert.ok(order.indexOf(before) < order.indexOf(fall), 'user ordering kept');
  assert.ok(order.indexOf(fall) < 6, `fall sent at position ${order.indexOf(fall)} of 42`);
});

test('a duplicate notify does not create a second delivery', async () => {
  const gw = fakeGateway(() => ({ kind: 'ok' }));
  const ctx = setup({ push: gw.push });
  registerDevices(ctx.store, 'u', ['a']);
  const { event } = notify(ctx, 'u');
  notify(ctx, 'u', { eventId: event.eventId });

  await waitFor(() => gw.accepted.get('a')?.length === 1);
  await sleep(20);
  assert.equal(gw.calls.length, 1);
});
