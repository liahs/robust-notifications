/*
 * Stricter scorecard than eval/run.py. It joins the gateway's /_stats with the
 * service's own database, so it can check what eval/run.py does not:
 *
 *   - delivery rate, excusing only deliveries that never succeeded to a token
 *     the gateway expired (eval counts those as lost)
 *   - events the service accepted that never reached the gateway at all
 *   - per-device ordering against the service's acceptance order
 *   - real latency: notify accepted → gateway delivery (eval measures a constant 200ms)
 *
 * Usage: node service/tools/check.ts [--db <path>] [--gateway http://localhost:9000] [--since <epoch ms>]
 */
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { DeliveryStatus, Priority } from '../src/types.ts';

const DEFAULT_DB = fileURLToPath(new URL('../data/notifications.db', import.meta.url));

/** One entry of the gateway's /_stats attempts log. */
interface GatewayAttempt {
  event_id: string;
  token: string;
  status: number | 'dropped';
  received_at: number; // epoch seconds
  delivered_at?: number;
}

interface DeliveryRow {
  event_id: string;
  token: string;
  status: DeliveryStatus;
  seq: number;
  priority: Priority;
  accepted_at: number;
}

interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface CheckReport {
  events_accepted: number;
  deliveries: number;
  excused_expired: number;
  expected_deliveries: number;
  delivered: number;
  delivery_rate: number;
  missing: number;
  missing_sample: string[];
  duplicate_pairs: number;
  duplicate_sample: string[];
  ordering_violations: number;
  latency_ms: Record<'all' | Priority, LatencyStats>;
  service_status_counts: Record<string, number>;
}

export async function runCheck({
  dbPath = DEFAULT_DB,
  gatewayUrl = 'http://localhost:9000',
  since,
}: { dbPath?: string; gatewayUrl?: string; since?: number } = {}): Promise<CheckReport> {
  const stats = (await (await fetch(new URL('/_stats', gatewayUrl))).json()) as {
    attempts: GatewayAttempt[];
    expired_tokens: string[];
  };
  const { attempts } = stats;
  const expiredTokens = new Set(stats.expired_tokens);
  if (attempts.length === 0) throw new Error('the gateway has seen no pushes; run a scenario first');

  // By default, judge every event accepted since just before the gateway's
  // first push (the first push follows the first accepted event within ms).
  // Pass --since when the database also holds earlier runs.
  const windowStart = since ?? Math.floor(Math.min(...attempts.map((a) => a.received_at)) * 1000) - 5_000;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db
    .prepare(`SELECT d.event_id, d.token, d.status, e.seq, e.priority, e.accepted_at
              FROM deliveries d JOIN events e ON e.event_id = d.event_id
              WHERE e.accepted_at >= ?`)
    .all(windowStart) as unknown as DeliveryRow[];
  db.close();

  const key = (eventId: string, token: string) => `${eventId}\u0000${token}`;
  const accepts = new Map<string, GatewayAttempt[]>(); // pair -> gateway 202 records
  for (const a of attempts) {
    if (a.status !== 202) continue;
    const k = key(a.event_id, a.token);
    if (!accepts.has(k)) accepts.set(k, []);
    accepts.get(k)!.push(a);
  }

  const seqOf = new Map(rows.map((r) => [r.event_id, r.seq]));
  // The gateway can expire a token at any push, so only deliveries that never
  // succeeded to a now-expired token are excused.
  const expected = rows.filter((r) => accepts.has(key(r.event_id, r.token)) || !expiredTokens.has(r.token));
  const missing = expected.filter((r) => !accepts.has(key(r.event_id, r.token)));
  const duplicates = [...accepts.values()].filter((hits) => hits.length > 1);

  // Ordering: on each device, accepted pushes sorted by arrival must follow seq.
  const byToken = new Map<string, GatewayAttempt[]>();
  for (const [first] of accepts.values()) {
    if (!seqOf.has(first.event_id)) continue;
    if (!byToken.has(first.token)) byToken.set(first.token, []);
    byToken.get(first.token)!.push(first);
  }
  let orderingViolations = 0;
  for (const pushes of byToken.values()) {
    pushes.sort((a, b) => a.received_at - b.received_at);
    let highest = -1;
    for (const p of pushes) {
      const seq = seqOf.get(p.event_id)!;
      if (seq < highest) orderingViolations++;
      highest = Math.max(highest, seq);
    }
  }

  const latencies: Record<'all' | Priority, number[]> = { all: [], high: [], normal: [] };
  for (const r of expected) {
    const hits = accepts.get(key(r.event_id, r.token));
    if (!hits) continue;
    const ms = Math.min(...hits.map((h) => (h.delivered_at ?? h.received_at) * 1000)) - r.accepted_at;
    latencies.all.push(ms);
    latencies[r.priority].push(ms);
  }
  const summarize = (list: number[]): LatencyStats => {
    const sorted = [...list].sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]) : 0);
    return { count: list.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
  };

  const statusCounts: Record<string, number> = {};
  for (const r of rows) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;

  return {
    events_accepted: seqOf.size,
    deliveries: rows.length,
    excused_expired: rows.length - expected.length,
    expected_deliveries: expected.length,
    delivered: expected.length - missing.length,
    delivery_rate: expected.length ? (expected.length - missing.length) / expected.length : 1,
    missing: missing.length,
    missing_sample: missing.slice(0, 5).map((r) => `${r.event_id} → ${r.token} (${r.status})`),
    duplicate_pairs: duplicates.length,
    duplicate_sample: duplicates.slice(0, 5).map((h) => `${h[0].event_id} → ${h[0].token} ×${h.length}`),
    ordering_violations: orderingViolations,
    latency_ms: { all: summarize(latencies.all), high: summarize(latencies.high), normal: summarize(latencies.normal) },
    service_status_counts: statusCounts,
  };
}

/** Prints the report; returns true when nothing was lost, duplicated or reordered. */
export function printReport(report: CheckReport): boolean {
  console.log('\n=== Strict check (gateway /_stats joined with service DB) ===');
  console.log(`  events accepted          ${report.events_accepted}`);
  console.log(`  deliveries               ${report.deliveries}  (${report.excused_expired} excused: token expired before delivery)`);
  console.log(`  delivery rate            ${(report.delivery_rate * 100).toFixed(2)}%  (${report.delivered}/${report.expected_deliveries})`);
  console.log(`  duplicate pairs          ${report.duplicate_pairs}`);
  console.log(`  ordering violations      ${report.ordering_violations}`);
  for (const [name, l] of Object.entries(report.latency_ms)) {
    console.log(`  latency ${name.padEnd(7)}          p50=${l.p50}ms  p95=${l.p95}ms  p99=${l.p99}ms  (n=${l.count})`);
  }
  console.log(`  service status counts    ${JSON.stringify(report.service_status_counts)}`);
  if (report.missing) console.log(`  missing (sample)         ${report.missing_sample.join(', ')}`);
  if (report.duplicate_pairs) console.log(`  duplicates (sample)      ${report.duplicate_sample.join(', ')}`);
  const ok = report.missing === 0 && report.duplicate_pairs === 0 && report.ordering_violations === 0;
  console.log(ok ? '\n  PASS: nothing lost, nothing duplicated, nothing reordered\n' : '\n  FAIL\n');
  return ok;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { db: { type: 'string' }, gateway: { type: 'string' }, since: { type: 'string' } },
  });
  const report = await runCheck({
    dbPath: values.db ?? process.env.DB_PATH ?? DEFAULT_DB,
    gatewayUrl: values.gateway ?? process.env.GATEWAY_URL ?? 'http://localhost:9000',
    since: values.since ? Number(values.since) : undefined,
  });
  process.exitCode = printReport(report) ? 0 : 1;
}
