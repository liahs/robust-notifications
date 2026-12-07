const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

export type LogFields = Record<string, unknown>;
export type Logger = Record<Level, (msg: string, fields?: LogFields) => void>;

/**
 * Structured JSON logger: one line per state change, keyed by event_id/token
 * where relevant, so `grep evt_abc123` tells the whole story.
 */
export function createLogger({
  level = 'info',
  write = (line: string) => void process.stdout.write(line),
}: { level?: string; write?: (line: string) => void } = {}): Logger {
  const min = LEVELS[level as Level] ?? LEVELS.info;
  const emitter = (lvl: Level) => (msg: string, fields: LogFields = {}) => {
    if (LEVELS[lvl] < min) return;
    write(`${JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg, ...fields })}\n`);
  };
  return { debug: emitter('debug'), info: emitter('info'), warn: emitter('warn'), error: emitter('error') };
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** Sliding window of the most recent samples, for cheap percentiles. */
class Window {
  readonly #samples: Float64Array;
  #next = 0;
  #filled = 0;
  #count = 0;
  #max = 0;

  constructor(size: number) {
    this.#samples = new Float64Array(size);
  }

  add(value: number): void {
    this.#samples[this.#next] = value;
    this.#next = (this.#next + 1) % this.#samples.length;
    this.#filled = Math.min(this.#filled + 1, this.#samples.length);
    this.#count++;
    this.#max = Math.max(this.#max, value);
  }

  summary(): LatencySummary {
    const sorted = Array.from(this.#samples.subarray(0, this.#filled)).sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
    return { count: this.#count, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: this.#max };
  }
}

export class Metrics {
  readonly #counters = new Map<string, number>();
  readonly #windows = new Map<string, Window>();
  readonly #windowSize: number;

  constructor({ windowSize = 10_000 }: { windowSize?: number } = {}) {
    this.#windowSize = windowSize;
  }

  inc(name: string, by = 1): void {
    this.#counters.set(name, (this.#counters.get(name) ?? 0) + by);
  }

  observe(name: string, value: number): void {
    let w = this.#windows.get(name);
    if (!w) this.#windows.set(name, (w = new Window(this.#windowSize)));
    w.add(value);
  }

  snapshot(): { counters: Record<string, number>; latency_ms: Record<string, LatencySummary> } {
    const latency: Record<string, LatencySummary> = {};
    for (const [name, w] of this.#windows) latency[name] = w.summary();
    return { counters: Object.fromEntries(this.#counters), latency_ms: latency };
  }
}
