import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import type { NewEvent } from '../src/types.ts';

const event = (id: string, userId = 'user_1'): NewEvent => ({ eventId: id, userId, title: 't', body: 'b', priority: 'normal' });

function accept(store: Store, ev: NewEvent, autoProvision: boolean, now: number) {
  const result = store.acceptEvent(ev, { autoProvision, now });
  assert.ok(result.created, `${ev.eventId} should be new`);
  return result.deliveries;
}

test('a repeated event_id is accepted once and creates no new deliveries', () => {
  const store = new Store(':memory:');
  const deliveries = accept(store, event('evt_1'), true, 1);
  const again = store.acceptEvent(event('evt_1'), { autoProvision: true, now: 2 });

  assert.equal(again.created, false);
  const total = Object.values(store.deliveryStatusCounts()).reduce((a, b) => a + b, 0);
  assert.equal(total, deliveries.length);
});

test('auto-provisioning gives a user 1-3 stable devices', () => {
  const store = new Store(':memory:');
  const a = accept(store, event('evt_1', 'user_7'), true, 1);
  const b = accept(store, event('evt_2', 'user_7'), true, 2);

  assert.ok(a.length >= 1 && a.length <= 3);
  assert.deepEqual(b.map((d) => d.token), a.map((d) => d.token));
  assert.ok(b[0].seq > a[0].seq, 'seq follows acceptance order');
});

test('registered devices are used, expired ones are skipped and never re-provisioned', () => {
  const store = new Store(':memory:');
  store.registerDevice({ userId: 'u', token: 'phone', platform: 'ios', now: 1 });
  store.registerDevice({ userId: 'u', token: 'tablet', platform: 'android', now: 1 });

  assert.deepEqual(accept(store, event('evt_1', 'u'), true, 2).map((d) => d.token), ['phone', 'tablet']);

  store.expireDevice('phone', 3);
  store.expireDevice('tablet', 3);
  assert.equal(accept(store, event('evt_2', 'u'), true, 4).length, 0);
});

test('removing a device cancels its queued deliveries', () => {
  const store = new Store(':memory:');
  store.registerDevice({ userId: 'u', token: 'phone', platform: 'ios', now: 1 });
  accept(store, event('evt_1', 'u'), false, 2);

  assert.equal(store.removeDevice('phone', 3), true);
  assert.equal(store.removeDevice('phone', 4), false);
  assert.deepEqual(store.deliveryStatusCounts(), { cancelled: 1 });
});

test('recovery turns in-flight deliveries into uncertain ones', () => {
  const store = new Store(':memory:');
  store.registerDevice({ userId: 'u', token: 'phone', platform: 'ios', now: 1 });
  accept(store, event('evt_1', 'u'), false, 2);
  accept(store, event('evt_2', 'u'), false, 2);
  store.markInFlight('evt_1', 'phone', 1, 3);

  const open = store.recoverOpenDeliveries();
  assert.deepEqual(open.map((d) => [d.eventId, d.uncertain]), [['evt_1', true], ['evt_2', false]]);
});

test('trace shows the event, its deliveries and every attempt', () => {
  const store = new Store(':memory:');
  store.registerDevice({ userId: 'u', token: 'phone', platform: 'ios', now: 1 });
  accept(store, event('evt_1', 'u'), false, 100);
  store.recordAttempt({ eventId: 'evt_1', token: 'phone', attempt: 1, startedAt: 110, durationMs: 5, outcome: 'transient', httpStatus: 503 });
  store.recordAttempt({ eventId: 'evt_1', token: 'phone', attempt: 2, startedAt: 130, durationMs: 5, outcome: 'ok', httpStatus: 202 });
  store.markDelivered('evt_1', 'phone', 135);

  const trace = store.traceEvent('evt_1');
  assert.ok(trace);
  assert.equal(trace.event.user_id, 'u');
  assert.equal(trace.deliveries[0].status, 'delivered');
  assert.equal(trace.deliveries[0].latency_ms, 35);
  assert.deepEqual(trace.attempts.map((a) => a.http_status), [503, 202]);
  assert.equal(store.traceEvent('nope'), null);
});
