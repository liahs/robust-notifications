import { createServer } from './api.ts';
import { loadConfig } from './config.ts';
import { Dispatcher } from './dispatcher.ts';
import { createGatewayClient } from './gateway.ts';
import { createLogger, Metrics } from './log.ts';
import { RelayClient, relayLogPath } from './relay-client.ts';
import { Store } from './store.ts';

const config = loadConfig();
const log = createLogger({ level: config.logLevel });
const metrics = new Metrics();
const store = new Store(config.dbPath);

let callbackUrl = config.directCallbackUrl;
const push = createGatewayClient({
  gatewayUrl: config.gatewayUrl,
  callbackUrl: () => callbackUrl,
  timeoutMs: config.pushTimeoutMs,
  launchesPerSecond: config.pushLaunchesPerSecond,
});
const dispatcher = new Dispatcher({ store, push, config, log, metrics });

// Delivery callbacks go through a relay process that outlives this one. It
// holds the callbacks that arrived while we were down; apply them before
// recovery so a push the gateway accepted during the outage is confirmed
// instead of sent again. Without a relay the service still works: callbacks
// come here directly, and only a crash can then cause duplicates.
if (config.relayPort > 0) {
  const relay = new RelayClient({
    port: config.relayPort,
    forwardUrl: `http://127.0.0.1:${config.port}`,
    logPath: relayLogPath(config.dbPath),
    log,
  });
  try {
    await relay.ensureRunning();
    const missed = await relay.drain();
    for (const cb of missed) dispatcher.onCallback(cb.event_id, cb.device_token);
    if (missed.length > 0) log.info('relay.callbacks_applied', { callbacks: missed.length });
    callbackUrl = config.relayCallbackUrl;
  } catch (err) {
    log.error('relay.unavailable', { error: (err as Error).message, callback_url: callbackUrl });
  }
  relay.watch(5000, (available) => {
    const next = available ? config.relayCallbackUrl : config.directCallbackUrl;
    if (next === callbackUrl) return;
    callbackUrl = next;
    log.warn('relay.callback_route_changed', { callback_url: callbackUrl });
  });
}

// Pick up whatever a previous process left unfinished before taking new work.
dispatcher.recover();

const server = createServer({ store, dispatcher, metrics, log, config });
server.listen(config.port, () => {
  log.info('service.listening', {
    port: config.port,
    gateway: config.gatewayUrl,
    db: config.dbPath,
    callback_url: callbackUrl,
    auto_provision_devices: config.autoProvisionDevices,
  });
});

// Nothing to flush: every state change is already committed. In-flight sends
// stay 'in_flight' and are settled by recovery on the next start.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info('service.stopping', { signal });
    server.close();
    store.close();
    process.exit(0);
  });
}
