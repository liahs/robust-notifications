# Submission, Robust Mobile Notifications

- **Name:** Shailen Chhetri
- **Email:** liahschhetri2@gmail.com
- **Fork:** https://github.com/liahs/careers-challenge-notifications

---

## Stack

TypeScript on Node 24, run directly with no build step and no runtime dependencies. SQLite (`node:sqlite`, WAL) provides durability. Node's event loop handles about 1,000 concurrent gateway requests easily, and SQLite gives atomic dedup and crash safety with nothing extra to run.

## The hardest tradeoffs

1. **Strict ordering against latency.** Each device sends one push at a time; the next waits for a final outcome. That is the only way to guarantee order when any push can fail after a later one succeeds. The cost: the mock's 0–4s latency caps a device at about 0.5 pushes/s, so when a user's events arrive faster they queue, and p95 misses the 5s target under load (below). Priority hits the same wall: a high event jumps other users' traffic and has reserved slots, but never its own user's earlier events, so under load high and normal latency end up close.
2. **Timeout against duplicates.** A push with no response may still be accepted. After 4.5s (over the gateway's 4s maximum) it becomes `uncertain`, and we resend only if no delivery callback arrives within 1.5s. That margin assumes requests reach the gateway on time. Its listen backlog is 5, and recovery launching hundreds of pushes at once stalled connects for up to 54s and caused duplicates, so new requests are paced to 500/s.
3. **Crash: at-least-once over at-most-once.** Sends are recorded `in_flight` first; after `kill -9` they are resent unless a callback confirms them. The gateway never retries callbacks, so they go through a small relay process (`src/relay.ts`) that survives the crash, buffers them, and is drained before recovery. If the relay died too we would resend: a missed fall is worse than a double ring.

## How to run it locally

```bash
make gateway     # terminal 1
make service     # terminal 2: Node 24+, state in service/data/
make smoke       # terminal 3: or baseline / burst / adversarial, then:
make check       # strict scorecard (ordering, real latency, expired tokens excused)
make chaos       # kill -9 mid-run + restart + check
make test        # unit tests;  make typecheck for tsc
```

How it works, configuration and a code map: [`service/README.md`](service/README.md).

## Reported metrics

From `make check`. Latency is measured from `/notify` accepting the event to the gateway accepting the push:

| Scenario | Delivered | Duplicates | Ordering violations | p50 / p95 / p99 |
|---|---|---|---|---|
| smoke (200 @ 20 rps) | 100% (367/367) | 0 | 0 | 0.98s / 8.7s / 14.4s |
| baseline (2,000 @ 50 rps) | 100% (3392/3392) | 0 | 0 | 0.21s / 7.1s / 12.6s |
| burst (3,000 @ 300 rps) | 100% (5136/5136) | 0 | 0 | 4.8s / 17.4s / 23.5s |
| adversarial (30% 5xx, 10% drops) | 100% (4830/4830) | 0 | 0 | 12.3s / 42.9s / 60.8s |
| kill -9, 1s downtime | 100% (3233/3233) | 0 | 0 | 2.3s / 11.1s / 16.4s |
| kill -9 ×3, 5s downtime each | 100% (1803/1803) | 0 | 0 | 0.87s / 10.4s / 17.7s |

- **Behavior under hard kill and restart:** nothing accepted is lost, duplicated or reordered. Pushes the gateway accepted while the service was down are confirmed by callbacks the relay held (140 in the 1s run).
- **Why `make smoke` warns "delivery rate below 99%":** `eval/run.py` says it excludes expired tokens, as the README's "100% modulo permanently-expired tokens" requires, but its code divides by every attempted pair, so 410s count as losses. It also scores after only 5s, while a few retries are still running. On every smoke run (94.95% to 97.66%), each missing pair was a 410 on a token the gateway had expired, and `make check` reported 100%.

## With another week

Lift the latency ceiling. Against real providers most of it goes away: latency is about 100ms rather than 2s, and APNs `apns-collapse-id` / FCM `collapse_key` let the device drop a duplicate. Against this gateway I would pipeline a second push per device only when the first is high-confidence, and agree with Teton whether a fall may overtake a user's earlier routine events. Also: a durable relay buffer, Prometheus metrics and OpenTelemetry traces.
