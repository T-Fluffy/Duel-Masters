# Duel Masters Backends

Backend services for the Duel Masters TCG. The implemented client/server
integration uses the **.NET 10 backend** for REST APIs and authoritative online
matches over ASP.NET Core SignalR. The NestJS and Spring Boot projects are
scaffolds, not drop-in alternatives to the current client.

The implemented .NET server shares its rules source of truth with the client and
tests: `src/rules/DuelMasters.Domain` (pure C#, zero engine dependencies).

## Stacks

| Folder          | Stack                      | Transport          | Port | Status                    |
| --------------- | -------------------------- | ------------------ | ---- | ------------------------- |
| `dotnet/`       | .NET 10 (EF Core + Npgsql) | REST + JWT, SignalR | 8080 | Implemented             |
| `nestjs/`       | NestJS + Socket.io         | WebSockets         | 3000 | Scaffold only             |
| `spring-boot/`  | Spring Boot STOMP          | WebSockets/STOMP   | 8080 | Scaffold only             |

The `dotnet/` server exposes JWT-authenticated REST endpoints over PostgreSQL
for the card catalog, users, decks, profiles, and rankings. Its `DuelHub`
SignalR endpoint (`/duel`) hosts server-authoritative matches, including
reconnect and rematch flows. The client receives viewer-relative game state so
opponent hidden information stays server-redacted. Shared DTOs are in
`src/rules/Networking/`; the alternative backend folders have not implemented
the current REST and SignalR contracts.

Endpoints:
- `POST /api/auth/register` / `POST /api/auth/login` → JWT
- `GET /api/cards` (+ `?set=` / `?civilization=` / `?cardType=` / `?powerfulOrEqual=`) and `GET /api/cards/{id}`
- `GET/POST/PUT/DELETE /api/decks/...` (deck rules enforced server-side: exactly 40 cards, max 4 copies)

The card catalog is seeded on startup from `src/resources/data/cards.json`
(Phase 1 output). Each folder contains its container recipe (`Dockerfile`).
NestJS/Spring Boot land later.

## Containerization

Every backend is containerized with a multi-stage `Dockerfile`. Build contexts:

```bash
# .NET 8 (context = repo root: the build copies the shared Domain library)
docker build -f backends/dotnet/Dockerfile .

# NestJS (self-contained; context = the nestjs folder)
docker build -f backends/nestjs/Dockerfile backends/nestjs

# Spring Boot (self-contained; context = the spring-boot folder)
docker build -f backends/spring-boot/Dockerfile backends/spring-boot
```

Run the whole Phase 1.5 stack (PostgreSQL + API):

```bash
docker compose -f backends/docker-compose.yml up --build
```

`.gdignore` in this root tells Godot to ignore the whole tree, and the Godot
csproj excludes `backends/**` from compilation.
