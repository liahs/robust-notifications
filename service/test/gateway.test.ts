import assert from 'node:assert/strict';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { backoffMs } from '../src/backoff.ts';
import { classifyResponse, createGatewayClient, createLaunchPacer, parseRetryAfter } from '../src/gateway.ts';
import type { PushRequest } from '../src/types.ts';

test('responses map to outcome kinds', () => {
  assert.equal(classifyResponse(202).kind, 'ok');
  assert.equal(classifyResponse(410).kind, 'expired');
  assert.equal(classifyResponse(500).kind, 'transient');
  assert.equal(classifyResponse(503).kind, 'transient');
  assert.equal(classifyResponse(400).kind, 'rejected');
  assert.deepEqual(classifyResponse(429, '2'), {
    kind: 'rate_limited', status: 429, retryAfterMs: 2000, detail: 'rate limited (429)',
  });
  const noHeader = classifyResponse(429, null);
  assert.ok(noHeader.kind === 'rate_limited' && noHeader.retryAfterMs === 1000, 'defaults to 1s without Retry-After');
});

test('Retry-After accepts seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('1'), 1000);
  assert.equal(parseRetryAfter('0.5'), 500);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 7_000), 3000);
  assert.equal(parseRetryAfter('soon'), null);
});

test('backoff grows, is capped and never zero', () => {
  const opts = { baseMs: 100, capMs: 2000 };
  assert.equal(backoffMs(1, opts, () => 0), 50);
  assert.equal(backoffMs(1, opts, () => 1), 100);
  assert.equal(backoffMs(3, opts, () => 1), 400);
  assert.equal(backoffMs(20, opts, () => 1), 2000);
  assert.equal(backoffMs(20, opts, () => 0), 1000);
});

async function withServer<T>(handler: RequestListener, fn: (url: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(url);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const delivery: PushRequest = { token: 'tok', platform: 'ios', eventId: 'evt_1', title: 't', body: 'b', priority: 'high' };

test('client sends the gateway payload including the callback URL', async () => {
  let received: Record<string, unknown> = {};
  await withServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received = JSON.parse(raw);
    res.writeHead(202).end('{}');
  }, async (url) => {
    const push = createGatewayClient({ gatewayUrl: url, callbackUrl: () => 'http://me/cb', timeoutMs: 1000, launchesPerSecond: 0 });
    assert.equal((await push(delivery)).kind, 'ok');
  });
  assert.equal(received.device_token, 'tok');
  assert.equal(received.event_id, 'evt_1');
  assert.equal(received.callback_url, 'http://me/cb');
});

test('client reports a hanging gateway as unknown, not as a failure', async () => {
  await withServer(() => {}, async (url) => {
    const push = createGatewayClient({ gatewayUrl: url, callbackUrl: () => 'http://me/cb', timeoutMs: 50, launchesPerSecond: 0 });
    assert.equal((await push(delivery)).kind, 'unknown');
  });
});

test('client reports a refused connection as transient', async () => {
  const port = await withServer(() => {}, async (url) => new URL(url).port);
  const push = createGatewayClient({ gatewayUrl: `http://127.0.0.1:${port}`, callbackUrl: () => 'http://me/cb', timeoutMs: 500, launchesPerSecond: 0 });
  assert.equal((await push(delivery)).kind, 'transient');
});

test('launch pacer spaces requests out in arrival order', async () => {
  let clock = 1_000;
  const pace = createLaunchPacer(100, () => clock); // one slot every 10ms
  const order: number[] = [];
  const started = Date.now();
  await Promise.all([0, 1, 2, 3].map((i) => pace().then(() => order.push(i))));
  assert.deepEqual(order, [0, 1, 2, 3]);
  assert.ok(Date.now() - started >= 25, 'the fourth request waited about three intervals');

  clock += 1_000; // idle for a while: no backlog of slots, so the next one goes at once
  const before = Date.now();
  await pace();
  assert.ok(Date.now() - before < 5);
});

test('launch pacer can be turned off', async () => {
  const pace = createLaunchPacer(0);
  const started = Date.now();
  await Promise.all(Array.from({ length: 100 }, () => pace()));
  assert.ok(Date.now() - started < 20);
});
