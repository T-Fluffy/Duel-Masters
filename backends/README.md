# Duel Masters Backends

Backend services for the Duel Masters TCG. The **.NET 10 backend** remains the
default and only fully accepted backend for REST APIs and authoritative online
matches over ASP.NET Core SignalR. NestJS is a separately selectable, actively
developed backend with an authoritative match service and partial gameplay
parity; it is not yet a drop-in replacement. Spring Boot remains a scaffold.

The implemented .NET server shares its rules source of truth with the client and
tests: `src/rules/DuelMasters.Domain` (pure C#, zero engine dependencies).

## Stacks

| Folder         | Stack                      | Transport                     | Port | Status                                  |
| -------------- | -------------------------- | ----------------------------- | ---- | --------------------------------------- |
| `dotnet/`      | .NET 10 (EF Core + Npgsql) | REST + JWT, SignalR           | 8080 | Implemented                             |
| `nestjs/`      | NestJS + PostgreSQL        | REST + JWT + Socket.IO        | 3000 | Partial gameplay parity; opt-in in Godot |
| `spring-boot/` | Spring Boot STOMP          | WebSockets/STOMP              | 8080 | Scaffold only                           |

The `dotnet/` server exposes JWT-authenticated REST endpoints over PostgreSQL
for the card catalog, users, decks, profiles, and rankings. Its `DuelHub`
SignalR endpoint (`/duel`) hosts server-authoritative matches, including
reconnect and rematch flows. The client receives viewer-relative game state so
opponent hidden information stays server-redacted. Shared DTOs are in
`src/rules/Networking/`. The .NET backend remains the only complete match
backend and the working default.

Endpoints:
- `POST /api/auth/register` / `POST /api/auth/login` → JWT
- `GET /api/cards` (+ `?set=` / `?civilization=` / `?cardType=` / `?powerfulOrEqual=`) and `GET /api/cards/{id}`
- `GET/POST/PUT/DELETE /api/decks/...` (deck rules enforced server-side: exactly 40 cards, max 4 copies)

The .NET card catalog is seeded on startup from `src/resources/data/cards.json`
(Phase 1 output). NestJS has a built Docker image, SQL migrations, catalog
seeding, JWT authentication, and REST endpoints for cards, decks, profiles, and
rankings. Its catalog stores structured effects, evolution requirements, and
tap abilities for the TypeScript engine. The explicit .NET data importer
preserves account password hashes and copies profiles, decks, match records,
snapshots, rounds, and results into the separate Nest database.

NestJS hosts authoritative matches through the Socket.IO `/duel` namespace.
`HostMatch`, `JoinMatch`, `RejoinMatch`, `RequestRematch`, and `Action` events
support persistent human matches, authenticated seat recovery after a server
restart, idempotent action retries, and state broadcasts after successful
database checkpoints. Rematches start after both human players request one and
reuse the original deck compositions, including after server recovery.
`Action` exposes core turn flow, mana, summon/cast/evolution, attacks and
blocking, shield triggers, tap and Crew abilities, private shield/scry choices,
attack decisions, and surrender. Saved decks are ownership-checked and
validated; players without a selected deck get a 40-card basic deck built from
supported catalog cards. Ranked results update
ELO and win/loss totals only when both authenticated players use decks they
own. Practice matches can host a server-side standard AI that charges mana,
summons creatures, attacks, and ends turns. Human rematches restart an AI match
on the human's request. Match rooms remain process-local, so NestJS acquires a
PostgreSQL advisory lease and refuses startup if another match-serving process
already holds the lock for that database. This startup guard is not horizontal
room coordination or active-active scaling, and depends on the lock-holding
database session remaining alive. Godot offers an explicit
NestJS Socket.IO option in the network lobby; .NET SignalR remains selected by
default. Viewer-state annotations and action payloads are mapped for both
transports. A separate Godot runtime selected NestJS, entered Practice vs AI,
and completed a mana action against an isolated stack. Further isolated checks
covered two-client host/join, recovery after an API restart, surrender, and
rematch. A two-client UI check also confirmed that a shield peek is shown only
to the activating player, and the C# private shield-peek acknowledgement passed.
These checks are documented in `PARITY_CHECKLIST.md`; full rules/card and AI
parity remain pending.

The TypeScript engine currently covers core turn flow, mana, summoning, spells,
direct attacks, blockers, battles, basic shield triggers, targeted creature
effects, deck search, selected graveyard and mana-zone movement, selected
attack triggers and resumable player choices, random hand discard, opponent
sacrifice, multi-target return spells, draw/charge effects, selected
destruction triggers, attack-tap and blocked/unblocked triggers, race-based
shield breaking, Turbo Speed Attacker aura, supported cost modifiers,
continuous and attack-time power modifiers, Power Attacker, destruction
replacements, and versioned game snapshot/restore for the implemented rules.
Viewer-relative state serialization redacts opponent hand and shield contents.
Cards with other unported effects are rejected. Spring Boot remains a scaffold.

## NestJS parity and acceptance status

NestJS is developed as an independent backend, not a proxy to .NET. REST and
persistence, versioned game snapshot/restore, viewer-relative state
serialization, authoritative human matches, ranked results, rematches, basic
server-side AI, and a selectable Godot Socket.IO transport are implemented.
Rules and card-effect coverage remain partial; unsupported effects are rejected
fail-closed. Godot acceptance is partial as described above, and horizontal
room coordination is not implemented. .NET remains the default until parity and
all required acceptance checks are complete.

NestJS uses an isolated PostgreSQL database and the named `backends_nest_pgdata`
volume. The existing .NET database and `backends_pgdata` volume remain
untouched. Data copy is an explicit operation, not an automatic startup action;
the importer reads .NET within a read-only transaction and refuses a target
that contains application data (it may replace a seeded card catalog only).

See `PARITY_CHECKLIST.md` for the action inventory, verification status, and
remaining acceptance gates. Automated NestJS tests cover implemented rules,
hidden-information redaction, lifecycle/recovery, snapshots, and result
handling. The separate two-process acceptance check covers the startup lease;
the Godot UI checks listed there remain open.

## Containerization

Every backend is containerized with a multi-stage `Dockerfile`. Build contexts:

```bash
# .NET 10 (context = repo root: the build copies the shared Domain library)
docker build -f backends/dotnet/Dockerfile .

# NestJS (self-contained; context = the nestjs folder)
docker build -f backends/nestjs/Dockerfile backends/nestjs

# Spring Boot (self-contained; context = the spring-boot folder)
docker build -f backends/spring-boot/Dockerfile backends/spring-boot
```

Run the currently implemented .NET stack (PostgreSQL + Redis + API):

```bash
docker compose -f backends/docker-compose.yml up --build
```

Run the NestJS stack separately under the `nestJs-Backend` container name:

```bash
cp backends/nestjs/.env.example backends/nestjs/.env
# Set the Nest PostgreSQL user, password, database, and JWT key in that file.
docker compose --env-file backends/nestjs/.env \
  -f backends/docker-compose.yml --profile nestjs up --build -d nestjs
```

The local `.env` file is git-ignored. Use unique, randomly generated values
for both required secrets; the database password should use URL-safe
characters because Compose places it in `DATABASE_URL`. Do not commit `.env`
or paste production credentials into Compose files. For deployed environments,
inject these values from the platform's secret manager instead. Compose fails
early if either required value is missing.

For an existing `nest_pgdata` volume, changing `NEST_POSTGRES_PASSWORD` in the
environment does not change the password already stored inside PostgreSQL.
Before recreating the API, connect to the running database with:

```bash
docker compose --env-file backends/nestjs/.env \
  -f backends/docker-compose.yml --profile nestjs exec nest-db \
  psql -U duel_nest -d duelmasters_nest
```

Then run `\password duel_nest` at the `psql` prompt and enter the new password
from `.env`. Changing `NEST_JWT_KEY` invalidates tokens signed with the old
key.

The NestJS API and its PostgreSQL host port are bound to `127.0.0.1` for local
development; neither is exposed on all network interfaces by this stack.

After confirming the Nest target database is empty except for its seeded card
catalog, an explicit import can be run with a read-only .NET database account:

```bash
docker compose -f backends/docker-compose.yml --profile nestjs exec \
  -e DOTNET_DATABASE_URL="postgresql://<read-only-user>:<password>@db:5432/duelmasters" \
  nestjs npm run data:import
```

The password in the connection URL must be percent-encoded if it contains URL
reserved characters. The importer refuses to overwrite accounts, decks, match
records, or results already in the Nest database.

To compare an existing Nest target with the .NET source without changing either
database, run the read-only verification command with both URLs configured:

```bash
docker compose -f backends/docker-compose.yml --profile nestjs exec \
  -e DOTNET_DATABASE_URL="postgresql://<read-only-user>:<password>@db:5432/duelmasters" \
  nestjs npm run data:verify
```

Run NestJS checks from its project folder:

```bash
cd backends/nestjs
npm ci
npm test
npm audit
```

`.gdignore` in this root tells Godot to ignore the whole tree, and the Godot
csproj excludes `backends/**` from compilation.
