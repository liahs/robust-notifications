# Notification service

The writeup (stack, tradeoffs, results) is in [`SUBMISSION.md`](../SUBMISSION.md).

TypeScript on Node 24. Node runs the `.ts` files directly by stripping the types, so there is
**no build step and no runtime dependencies**. `node:http` serves the API, global `fetch`
calls the gateway, `node:sqlite` stores state and `node:test` runs the tests. `typescript` and
`@types/node` are dev dependencies, used only for `npm run typecheck`.

## Run

```bash
make gateway                 # terminal 1: mock gateway on :9000
make service                 # terminal 2: this service on :8080 (state in service/data/)
make smoke                   # terminal 3: or baseline / burst / adversarial
make check                   # strict scorecard: gateway stats joined with our DB
make chaos                   # kill -9 mid-run, restart, then the strict check
make test                    # unit tests
make typecheck               # tsc --noEmit (installs dev dependencies)
```

## How it works

```
POST /notify ──> SQLite txn: event + one delivery per device ──> 202
                                     │
                       Dispatcher: one lane per device token
                       (one push in flight per lane, seq order)
                                     │
                              mock gateway /push ──callback──> relay (:PORT+1) ──> POST /callbacks/delivery
```

The relay (`src/relay.ts`) is a separate process the service starts detached and reuses across
restarts. The gateway never retries a callback, so without it any callback sent while the
service is down is lost and that push is sent again after recovery. If the relay cannot start
(say `PORT+1` is taken) the service logs `relay.unavailable` and takes callbacks itself; it
checks every 5s and restarts a relay that died. An idle relay exits 60s after the last check-in.

| Requirement | Mechanism |
|---|---|
| At least once | `/notify` replies 202 only after the event and its deliveries are committed. Retries continue until success, a 410, or a 15 min TTL. Backoff is 50ms–2s with jitter; a 429 waits for `Retry-After`. |
| No duplicates | `event_id` is the primary key, so a retried `/notify` is a no-op that returns 200. The push timeout (4.5s) is longer than the gateway's worst-case latency. After a timeout we wait 1.5s for the delivery callback before re-sending. New requests are paced to 500/s, because bursts of connects overflow the gateway's listen backlog and stall long enough to break that timing. |
| Ordering | Each device lane sends one push at a time, in acceptance order (`events.seq`). |
| Expired tokens | A 410 marks the device `expired`, closes its lane, and lets the user's other devices continue. |
| `kill -9` | Status is set to `in_flight` *before* each send. On startup, those rows become `uncertain`. The service first drains the callbacks the relay buffered while it was down, then callbacks arriving within a grace window settle the rest; only unconfirmed ones are re-sent. |
| Priority | A lane holding a high event is scheduled first, and 100 of the 1,000 concurrency slots are reserved for those lanes. A high event never jumps ahead of its own user's earlier events. |
| Observability | `GET /events/{event_id}` returns the event, each device's status and latency, and every gateway attempt with its status and timing. `GET /metrics` returns counters, latency percentiles, queue depths and statuses. Logs are JSON lines keyed by `event_id`. |

Devices: `POST /devices {user_id, token, platform}`, `DELETE /devices/{token}`. The load
harness never registers devices, so an unknown user is auto-provisioned with 1–3 stable tokens
(`AUTO_PROVISION_DEVICES=0` turns this off).

## Configuration (env)

`PORT` (8080), `GATEWAY_URL` (http://127.0.0.1:9000), `PUBLIC_URL` (our base URL as the gateway
sees it; callbacks go to its host on `RELAY_PORT`), `RELAY_PORT` (PORT+1; 0 disables the relay),
`DB_PATH`, `LOG_LEVEL` (info), `PUSH_TIMEOUT_MS` (4500), `PUSH_LAUNCHES_PER_SECOND` (500), `UNCERTAIN_WAIT_MS` (1500),
`RECOVERY_GRACE_MS` (6000), `MAX_INFLIGHT` (1000), `HIGH_RESERVED_SLOTS` (100),
`BACKOFF_BASE_MS` (100), `BACKOFF_CAP_MS` (2000), `DELIVERY_TTL_MS` (900000).

## Code map

| File | Role |
|---|---|
| `src/types.ts` | Domain types: delivery states and the `PushOutcome` union |
| `src/api.ts` | HTTP routes and validation |
| `src/store.ts` | SQLite schema and every query |
| `src/dispatcher.ts` | Lanes, priority scheduling, retries, crash recovery |
| `src/gateway.ts` | One gateway call, mapped to a `PushOutcome` |
| `src/log.ts` | JSON logger and in-memory metrics |
| `src/relay.ts`, `src/relay-client.ts` | Callback relay that survives a crash, and the service's side of it |
| `tools/check.ts` | Strict scorecard (see below) |
| `tools/chaos.ts` | Crash test |

`tools/check.ts` exists because `eval/run.py` has three gaps. It counts tokens the gateway
expired as lost deliveries. It does not check ordering. Its latency is always 200ms, because it
measures the gateway's own `delivered_at - received_at`. `check.ts` joins the gateway's
`/_stats` with our database, then reports ordering and latency from notify to delivery.
