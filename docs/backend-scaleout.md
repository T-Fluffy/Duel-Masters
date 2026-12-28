# Backend scale-out and match-instance safety

This document covers two independent backends. Their safeguards are not
interchangeable: the .NET Redis backplane distributes SignalR messages, while
the NestJS PostgreSQL advisory lease prevents multiple NestJS processes from
serving process-local match rooms against the same database.

## NestJS match-instance safety

NestJS keeps authoritative match rooms and socket ownership in process memory.
At startup it acquires a session-scoped PostgreSQL advisory lock before seeding
the catalog or opening its HTTP/Socket.IO listener. The dedicated database
connection holds the lease for the process lifetime; graceful shutdown releases
it, and PostgreSQL releases it if the process or connection dies. If another
NestJS process already holds the lease for that database, startup fails closed.

This is a startup guard, **not** horizontal room coordination: do not run
multiple match-serving NestJS replicas against the same database behind a load
balancer. A successor can acquire the lease after the owner exits, but this does
not synchronize live in-memory rooms or provide active-active failover. Because
PostgreSQL releases a session lock if its connection dies, this mechanism is not
a fencing guarantee for a network-partition scenario; deployments needing that
failure model require additional lease monitoring/fencing. An isolated
two-replica check verified refusal of the second process and lease acquisition
by a successor after shutdown.

## Current topology

### .NET / SignalR

- REST is stateless: any replica can serve any request.
- Each active SignalR `MatchRoom` (and its authoritative `DuelGame`) is held in
  the memory of one server instance. Clients should remain on that instance for
  the match lifetime; the Redis backplane does not share room state.
- The latest room snapshot is also persisted to PostgreSQL before its state is
  broadcast. After a process restart, an authenticated seat can lazily restore
  an in-progress match by calling `RejoinMatch`. This is recovery from the last
  committed snapshot, not shared live state or cross-instance coordination.

## Redis backplane (opt-in)

`Program.cs` attaches the StackExchangeRedis backplane **only** when a
`Redis` connection string is configured
(`ConnectionStrings__Redis` / `ConnectionStrings:Redis`):

- Without it: today's in-memory behavior, byte-for-byte. Local runs, unit and
  API tests, and minimal deploys are unaffected.
- With it (`backends/docker-compose.yml` sets it, so the compose stack and
  CI's E2E already exercise it): hub messages fan out across instances under
  the `DuelMasters` channel prefix.

The backplane moves *messages* between nodes; it does **not** move match
state. That is why stickiness is still required (next section), and why item 2
below matters for crash safety.

## Running more than one server replica

Any orchestrator setup (swarm `replicas`, Kubernetes, etc.) MUST route a
match's traffic to one instance for the match lifetime:

- Path- or connection-affinity (sticky sessions) on the load balancer, keyed
  per client connection. SignalR negotiates once per connection, so cookie or
  IP affinity held for the connection lifetime is sufficient.
- Do NOT round-robin hub traffic per request: game mutations run under the
  room's in-process gate, and a second instance has no copy of the room.

## Remaining scale-out limitations

- Each instance still has its own in-memory room registry and per-room action
  gate. Sticky routing is required. Redis only fans out SignalR messages; it
  does not prevent two instances from independently restoring the same room.
- Snapshot recovery is lazy on authenticated rejoin. A rejoining player gets
  the most recently committed game/room snapshot; actions after that snapshot
  are not considered committed. If snapshot persistence fails, the room rolls
  back to its last durable state and stops accepting actions.
- Round finalization is protected by a conditional database claim and a
  transaction covering results, profile counters, rating changes, and round
  completion. The room's `DuelResultsRecordedForRound` flag is included in
  snapshots as a fast path; the database claim remains authoritative.

Future multi-instance failover needs shared room ownership/locking or a
distributed match-state store in addition to the Redis SignalR backplane.

## Observability (logs → traces/metrics)

The server emits OpenTelemetry **only** when `Otlp:Endpoint` is configured
(`Otlp__Endpoint` env; compose sets it to the local collector). Otherwise it
runs silent, so unit/API tests and minimal deploys see no change.

- Automatic: ASP.NET Core request spans + runtime metrics (GC, threads, CPU).
- Game instruments (`DuelMasters.Server.Services.DuelMetrics`, stable names):
  `duelmasters.matches_finished` (counter, tag `winner_side`) and
  `duelmasters.elo_delta` (histogram of absolute rating movement per ranked
  side). Dashboards and alerts may rely on these names.
- Local sink: `backends/otel-collector-config.yaml` + the `otel` compose
  service (pinned image, debug exporter). Inspect with
  `docker compose -f backends/docker-compose.yml logs otel`. To forward to a
  real backend later, add an exporter to the collector config - no app change.
