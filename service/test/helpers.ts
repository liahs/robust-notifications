import { Dispatcher, type DispatcherConfig } from '../src/dispatcher.ts';
import { createLogger, Metrics } from '../src/log.ts';
import { Store } from '../src/store.ts';
import type { NewEvent, PushFn } from '../src/types.ts';

export const silentLog = createLogger({ write: () => {} });

export const testConfig: Readonly<DispatcherConfig> = Object.freeze({
  maxInflight: 50,
  highReservedSlots: 5,
  uncertainWaitMs: 40,
  recoveryGraceMs: 80,
  backoffBaseMs: 1,
  backoffCapMs: 5,
  deliveryTtlMs: 60_000,
});

export interface TestContext {
  store: Store;
  dispatcher: Dispatcher;
  metrics: Metrics;
}

export function setup({
  push,
  config = {},
  store = new Store(':memory:'),
}: {
  push: PushFn;
  config?: Partial<DispatcherConfig>;
  store?: Store;
}): TestContext {
  const metrics = new Metrics();
  const dispatcher = new Dispatcher({ store, push, config: { ...testConfig, ...config }, log: silentLog, metrics });
  return { store, dispatcher, metrics };
}

let counter = 0;

/** Same path as POST /notify: commit, then hand the deliveries to the dispatcher. */
export function notify({ store, dispatcher }: TestContext, userId: string, overrides: Partial<NewEvent> = {}) {
  const event: NewEvent = { eventId: `evt_${++counter}`, userId, title: 't', body: 'b', priority: 'normal', ...overrides };
  const result = store.acceptEvent(event, { autoProvision: true, now: Date.now() });
  if (result.created) for (const d of result.deliveries) dispatcher.enqueue(d);
  return { event, result };
}

export async function waitFor(
  condition: () => boolean,
  { timeoutMs = 3000, message = 'condition' }: { timeoutMs?: number; message?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await sleep(5);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
