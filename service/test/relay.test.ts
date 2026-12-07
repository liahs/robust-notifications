import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createRelay, type RelayedCallback } from '../src/relay.ts';
import { silentLog, waitFor } from './helpers.ts';

const listen = (server: http.Server, port = 0) =>
  new Promise<number>((resolve) => server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** A stand-in for the service's callback endpoint. */
function fakeService() {
  const received: RelayedCallback[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(204).end();
    });
  });
  return { server, received };
}

/** A port nothing listens on yet: the "service is down" case. */
async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await close(probe);
  return port;
}

async function postCallback(relayPort: number, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${relayPort}/callbacks/delivery`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 204, 'the gateway is answered at once, whatever the service is doing');
}

test('relay forwards callbacks to a running service', async () => {
  const service = fakeService();
  const servicePort = await listen(service.server);
  const relay = createRelay({ forwardUrl: `http://127.0.0.1:${servicePort}`, log: silentLog });
  const relayPort = await listen(relay.server);
  try {
    await postCallback(relayPort, { event_id: 'evt_1', device_token: 'tok_a', status: 'delivered' });
    await waitFor(() => service.received.length === 1, { message: 'forwarded callback' });
    assert.equal(service.received[0].event_id, 'evt_1');
    assert.equal(relay.stats().buffered, 0);
  } finally {
    await close(relay.server);
    await close(service.server);
  }
});

test('relay keeps callbacks while the service is down and hands them over on drain', async () => {
  const relay = createRelay({ forwardUrl: `http://127.0.0.1:${await freePort()}`, log: silentLog, retryMs: 20 });
  const relayPort = await listen(relay.server);
  try {
    await postCallback(relayPort, { event_id: 'evt_1', device_token: 'tok_a' });
    await postCallback(relayPort, { event_id: 'evt_2', device_token: 'tok_a' });
    await waitFor(() => relay.stats().buffered === 2 && relay.stats().forwarding === 0, { message: 'buffered' });

    const res = await fetch(`http://127.0.0.1:${relayPort}/drain`, { method: 'POST' });
    const { callbacks } = (await res.json()) as { callbacks: RelayedCallback[] };
    assert.deepEqual(callbacks.map((c) => c.event_id).sort(), ['evt_1', 'evt_2']);
    assert.equal(relay.stats().buffered, 0, 'drain empties the buffer, so nothing is applied twice');
  } finally {
    await close(relay.server);
  }
});

test('relay delivers buffered callbacks once the service comes back', async () => {
  const servicePort = await freePort();
  const relay = createRelay({ forwardUrl: `http://127.0.0.1:${servicePort}`, log: silentLog, retryMs: 20 });
  const relayPort = await listen(relay.server);
  const service = fakeService();
  try {
    await postCallback(relayPort, { event_id: 'evt_1', device_token: 'tok_a' });
    await waitFor(() => relay.stats().forwarding === 0 && relay.stats().buffered === 1, { message: 'buffered' });
    await listen(service.server, servicePort);
    await waitFor(() => service.received.length === 1, { message: 'forwarded after restart' });
  } finally {
    await close(relay.server);
    if (service.server.listening) await close(service.server);
  }
});

test('relay ignores malformed callbacks and identifies itself', async () => {
  const relay = createRelay({ forwardUrl: `http://127.0.0.1:${await freePort()}`, log: silentLog });
  const relayPort = await listen(relay.server);
  try {
    await postCallback(relayPort, { device_token: 'tok_a' });
    await postCallback(relayPort, 'not an object');
    assert.equal(relay.stats().buffered + relay.stats().forwarding, 0);

    const health = (await (await fetch(`http://127.0.0.1:${relayPort}/healthz`)).json()) as { relay: boolean };
    assert.equal(health.relay, true, 'the service uses this to tell its relay from another server on the port');
  } finally {
    await close(relay.server);
  }
});
