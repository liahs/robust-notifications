import { fileURLToPath } from 'node:url';

export interface Config {
  port: number;
  gatewayUrl: string;
  /** Our base URL as the gateway sees it (host matters if the gateway runs in Docker). */
  publicUrl: string;
  /**
   * Port of the callback relay (src/relay.ts), a separate process that
   * survives a crash of this one so no delivery callback is lost while we are
   * down. 0 disables it.
   */
  relayPort: number;
  /** Callback URL given to the gateway while the relay is up: PUBLIC_URL's host, relay port. */
  relayCallbackUrl: string;
  /** Callback URL straight to this process: used without a relay, or while it is down. */
  directCallbackUrl: string;
  dbPath: string;
  logLevel: string;
  /**
   * The load harness never registers devices, so by default an unknown user
   * gets 1-3 deterministic devices. AUTO_PROVISION_DEVICES=0 disables this.
   */
  autoProvisionDevices: boolean;
  /**
   * Must exceed the gateway's worst-case latency (LATENCY_MAX_MS = 4000),
   * otherwise we give up on requests the gateway is about to accept.
   */
  pushTimeoutMs: number;
  /**
   * At most this many new gateway requests per second. Bursts of connects
   * overflow the gateway's listen backlog and stall for seconds, which turns
   * timeouts into duplicates (see createLaunchPacer). 0 disables pacing.
   */
  pushLaunchesPerSecond: number;
  /**
   * After a timeout, how long to wait for a delivery callback before assuming
   * the push was lost and sending it again.
   */
  uncertainWaitMs: number;
  /**
   * After a crash, in-flight sends are ambiguous. Wait this long (from when
   * the send started) for their callbacks before resending.
   */
  recoveryGraceMs: number;
  maxInflight: number;
  /** Slots that only lanes holding a high-priority event may use. */
  highReservedSlots: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  /** A delivery still failing after this long is marked failed, so it stops blocking the device. */
  deliveryTtlMs: number;
}

/** All tunables come from environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Readonly<Config> {
  const num = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${name} must be a non-negative number, got "${raw}"`);
    }
    return value;
  };

  const port = num('PORT', 8080);
  const pushTimeoutMs = num('PUSH_TIMEOUT_MS', 4500);
  // The gateway's callback fires ~200ms after it accepts a push. The rest of
  // the margin covers a push that reached the gateway late: the mock gateway's
  // listen backlog is 5, and under bursts we measured connects stalling for
  // over a second (TCP SYN retransmit). Resending before such a push's
  // callback could arrive would deliver it twice.
  const uncertainWaitMs = num('UNCERTAIN_WAIT_MS', 1500);

  const publicUrl = env.PUBLIC_URL || `http://127.0.0.1:${port}`;
  const relayPort = num('RELAY_PORT', port + 1);
  const relayBase = new URL(publicUrl);
  relayBase.port = String(relayPort);

  const config: Config = {
    port,
    gatewayUrl: env.GATEWAY_URL || 'http://127.0.0.1:9000',
    publicUrl,
    relayPort,
    relayCallbackUrl: new URL('/callbacks/delivery', relayBase).href,
    directCallbackUrl: new URL('/callbacks/delivery', publicUrl).href,
    dbPath: env.DB_PATH || fileURLToPath(new URL('../data/notifications.db', import.meta.url)),
    logLevel: env.LOG_LEVEL || 'info',
    autoProvisionDevices: env.AUTO_PROVISION_DEVICES !== '0',
    pushTimeoutMs,
    pushLaunchesPerSecond: num('PUSH_LAUNCHES_PER_SECOND', 500),
    uncertainWaitMs,
    recoveryGraceMs: num('RECOVERY_GRACE_MS', pushTimeoutMs + uncertainWaitMs),
    maxInflight: num('MAX_INFLIGHT', 1000),
    highReservedSlots: num('HIGH_RESERVED_SLOTS', 100),
    backoffBaseMs: num('BACKOFF_BASE_MS', 100),
    backoffCapMs: num('BACKOFF_CAP_MS', 2000),
    deliveryTtlMs: num('DELIVERY_TTL_MS', 15 * 60_000),
  };

  if (config.highReservedSlots >= config.maxInflight) {
    throw new Error('HIGH_RESERVED_SLOTS must be smaller than MAX_INFLIGHT');
  }
  return Object.freeze(config);
}
