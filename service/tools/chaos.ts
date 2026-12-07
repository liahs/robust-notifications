/*
 * Crash test: runs the load harness against a fresh service, kill -9s the
 * service mid-run, restarts it on the same database, waits for the backlog to
 * drain, then runs the strict check.
 *
 * Needs the mock gateway running (make gateway).
 *
 * Usage: node service/tools/chaos.ts [--events 2000] [--rps 100] [--users 200]
 *                                    [--kill-after 8] [--down-ms 1000] [--kills 1]
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { printReport, runCheck } from './check.ts';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const { values: args } = parseArgs({
  options: {
    events: { type: 'string', default: '2000' },
    rps: { type: 'string', default: '100' },
    users: { type: 'string', default: '200' },
    'kill-after': { type: 'string', default: '8' },
    'down-ms': { type: 'string', default: '1000' },
    kills: { type: 'string', default: '1' },
    port: { type: 'string', default: '8090' },
    gateway: { type: 'string', default: process.env.GATEWAY_URL ?? 'http://localhost:9000' },
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const serviceUrl = `http://127.0.0.1:${args.port}`;
const workDir = mkdtempSync(join(tmpdir(), 'notify-chaos-'));
const dbPath = join(workDir, 'notifications.db');
const logPath = join(workDir, 'service.log');
const logFd = openSync(logPath, 'a');

function startService(): ChildProcess {
  return spawn(process.execPath, [join(REPO_ROOT, 'service/src/main.ts')], {
    env: { ...process.env, PORT: args.port, DB_PATH: dbPath, GATEWAY_URL: args.gateway },
    stdio: ['ignore', logFd, logFd],
  });
}

async function getJson<T>(url: string | URL, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  return (await res.json()) as T;
}

async function waitUntilUp(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${serviceUrl}/healthz`)).ok) return;
    } catch {
      // not up yet
    }
    await sleep(50);
  }
  throw new Error('service did not come up');
}

async function waitForDrain(timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { deliveries_by_status: s } = await getJson<{ deliveries_by_status: Record<string, number> }>(`${serviceUrl}/metrics`);
    const open = (s.pending ?? 0) + (s.in_flight ?? 0) + (s.uncertain ?? 0);
    if (open === 0) return;
    await sleep(500);
  }
  throw new Error('backlog did not drain in time');
}

await getJson(new URL('/_reset', args.gateway), { method: 'POST' });
const startedAt = Date.now();
let service = startService();
await waitUntilUp();
console.log(`service up (db ${dbPath}, log ${logPath})`);

const harness = spawn('python3', [
  join(REPO_ROOT, 'load_harness/submit.py'),
  '--target', serviceUrl, '--events', args.events, '--rps', args.rps, '--users', args.users,
], { stdio: 'inherit' });
const harnessDone = new Promise((resolve) => harness.on('exit', resolve));

for (let k = 0; k < Number(args.kills); k++) {
  await sleep(Number(args['kill-after']) * 1000);
  service.kill('SIGKILL');
  console.log(`\n>>> kill -9 service (pid ${service.pid}); down for ${args['down-ms']}ms`);
  await sleep(Number(args['down-ms']));
  service = startService();
  await waitUntilUp();
  console.log('>>> service restarted\n');
}

await harnessDone;
console.log('\nharness finished; waiting for the backlog to drain…');
await waitForDrain();
await sleep(1000); // let the last callbacks land

const report = await runCheck({ dbPath, gatewayUrl: args.gateway, since: startedAt });
const metrics = await getJson<{ counters: Record<string, number> }>(`${serviceUrl}/metrics`);
console.log('service counters:', JSON.stringify(metrics.counters));
service.kill('SIGTERM');
const ok = printReport(report);
console.log(`Note: /notify calls made while the service was down failed and were never accepted;
the harness does not retry them, so they are not counted. Service log: ${logPath}`);
process.exitCode = ok ? 0 : 1;
