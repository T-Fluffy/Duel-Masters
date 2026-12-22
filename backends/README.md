# Duel Masters Backends

Backend services for the Duel Masters TCG. The implemented client/server
integration uses the **.NET 10 backend** for REST APIs and authoritative online
matches over ASP.NET Core SignalR. The NestJS and Spring Boot projects are
scaffolds; neither is currently a drop-in alternative to the client.

The implemented .NET server shares its rules source of truth with the client and
tests: `src/rules/DuelMasters.Domain` (pure C#, zero engine dependencies).

## Stacks

| Folder         | Stack                      | Transport             | Port | Status                    |
| -------------- | -------------------------- | --------------------- | ---- | ------------------------- |
| `dotnet/`      | .NET 10 (EF Core + Npgsql) | REST + JWT, SignalR   | 8080 | Implemented               |
| `nestjs/`      | NestJS                     | REST + JWT, Socket.IO | 3000 | Scaffold; parity planned  |
| `spring-boot/` | Spring Boot STOMP          | WebSockets/STOMP      | 8080 | Scaffold only             |

The `dotnet/` server exposes JWT-authenticated REST endpoints over PostgreSQL
for the card catalog, users, decks, profiles, and rankings. Its `DuelHub`
SignalR endpoint (`/duel`) hosts server-authoritative matches, including
reconnect and rematch flows. The client receives viewer-relative game state so
opponent hidden information stays server-redacted. Shared DTOs are in
`src/rules/Networking/`. The .NET backend remains the working default.

Endpoints:
- `POST /api/auth/register` / `POST /api/auth/login` → JWT
- `GET /api/cards` (+ `?set=` / `?civilization=` / `?cardType=` / `?powerfulOrEqual=`) and `GET /api/cards/{id}`
- `GET/POST/PUT/DELETE /api/decks/...` (deck rules enforced server-side: exactly 40 cards, max 4 copies)

The .NET card catalog is seeded on startup from `src/resources/data/cards.json`
(Phase 1 output). The current NestJS directory contains only its Docker scaffold;
it has no application source or package manifest yet. Spring Boot also remains a
scaffold.

## Planned NestJS port

The planned NestJS implementation is a separate backend, not a proxy to .NET.
It will port the rules engine and AI to TypeScript, implement the existing REST
and authoritative match behavior, and expose matches over Socket.IO. Godot will
be able to select Socket.IO or its existing SignalR transport; .NET remains
available until parity testing is complete.

NestJS will use an isolated PostgreSQL database populated from the current .NET
database. The existing .NET database and `pgdata` volume must remain untouched.
The data copy will be an explicit, preflight-checked operation rather than an
automatic startup action.

Parity is not complete until API tests and game scenarios cover hidden
information, legal actions, vs-AI and human matches, reconnect, rematch,
snapshots, result idempotency, and ELO behavior.

## Containerization

Every backend is containerized with a multi-stage `Dockerfile`. Build contexts:

```bash
# .NET 10 (context = repo root: the build copies the shared Domain library)
docker build -f backends/dotnet/Dockerfile .

# NestJS (target build context; scaffold is not buildable until its app files land)
docker build -f backends/nestjs/Dockerfile backends/nestjs

# Spring Boot (self-contained; context = the spring-boot folder)
docker build -f backends/spring-boot/Dockerfile backends/spring-boot
```

Run the currently implemented .NET stack (PostgreSQL + Redis + API):

```bash
docker compose -f backends/docker-compose.yml up --build
```

`.gdignore` in this root tells Godot to ignore the whole tree, and the Godot
csproj excludes `backends/**` from compilation.
