import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from './log.ts';
import type { RelayedCallback } from './relay.ts';

const RELAY_SCRIPT = fileURLToPath(new URL('./relay.ts', import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface RelayHealth {
  ok: boolean;
  relay?: boolean;
  forward_url: string;
  buffered: number;
}

/** The service's side of the callback relay (see relay.ts). */
export class RelayClient {
  readonly #port: number;
  readonly #base: string;
  readonly #forwardUrl: string;
  readonly #logPath: string;
  readonly #log: Logger;

  constructor({ port, forwardUrl, logPath, log }: { port: number; forwardUrl: string; logPath: string; log: Logger }) {
    this.#port = port;
    this.#base = `http://127.0.0.1:${port}`;
    this.#forwardUrl = forwardUrl;
    this.#logPath = logPath;
    this.#log = log;
  }

  /**
   * Reuses the relay a previous process left running (that is the point: it
   * kept our callbacks while we were down), or starts one. The relay is
   * detached, so it survives this process being killed. Throws if the port is
   * taken by something else or the relay does not come up.
   */
  async ensureRunning(): Promise<void> {
    const existing = await this.#health();
    if (existing) {
      this.#log.info('relay.reused', { port: this.#port, buffered: existing.buffered });
      return;
    }

    mkdirSync(dirname(this.#logPath), { recursive: true });
    const out = openSync(this.#logPath, 'a');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', RELAY_SCRIPT], {
      env: { ...process.env, RELAY_PORT: String(this.#port), FORWARD_URL: this.#forwardUrl },
      detached: true,
      stdio: ['ignore', out, out],
    });
    let exitCode: number | null = null;
    child.once('exit', (code) => {
      exitCode = code ?? -1;
    });
    child.unref();

    for (let i = 0; i < 60; i++) {
      await sleep(50);
      if (await this.#health()) {
        this.#log.info('relay.started', { port: this.#port, pid: child.pid, log: this.#logPath });
        return;
      }
      // Typically EADDRINUSE: something else owns the port.
      if (exitCode !== null) break;
    }
    throw new Error(`callback relay did not start on port ${this.#port} (see ${this.#logPath})`);
  }

  /** Takes every callback the relay buffered while we were down. */
  async drain(): Promise<RelayedCallback[]> {
    const res = await fetch(`${this.#base}/drain`, { method: 'POST', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`relay drain failed: ${res.status}`);
    const { callbacks } = (await res.json()) as { callbacks: RelayedCallback[] };
    return callbacks;
  }

  /**
   * Checks in with the relay every everyMs, so it does not idle-exit, and
   * starts a new one if it died. Reports on every check whether a relay is
   * available, so the caller can route callbacks to itself in the meantime.
   */
  watch(everyMs: number, onCheck: (available: boolean) => void): NodeJS.Timeout {
    return setInterval(async () => {
      if (await this.#health()) return onCheck(true);
      this.#log.error('relay.unreachable', { url: this.#base });
      try {
        await this.ensureRunning();
        onCheck(true);
      } catch (err) {
        this.#log.error('relay.restart_failed', { error: (err as Error).message });
        onCheck(false);
      }
    }, everyMs).unref();
  }

  /**
   * A healthy relay that forwards to us, or null. Another server on the port,
   * or a relay forwarding to some other service, is not ours: null too, and
   * starting our own then fails on the busy port.
   */
  async #health(): Promise<RelayHealth | null> {
    let health: RelayHealth;
    try {
      const res = await fetch(`${this.#base}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (!res.ok) return null;
      health = (await res.json()) as RelayHealth;
    } catch {
      return null;
    }
    if (health.relay !== true) return null;
    if (health.forward_url !== this.#forwardUrl) {
      this.#log.warn('relay.foreign', { port: this.#port, forward_url: health.forward_url });
      return null;
    }
    return health;
  }
}

export const relayLogPath = (dbPath: string): string => join(dirname(dbPath), 'relay.log');
