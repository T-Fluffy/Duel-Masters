# Duel Masters TCG Engine

![Godot 4](https://img.shields.io/badge/Godot-4.7-%23478cbf?logo=godotengine&logoColor=white&style=for-the-badge)
![C#](https://img.shields.io/badge/C%23-.NET%208-%23512bd4?logo=csharp&logoColor=white&style=for-the-badge)
![ASP.NET Core (SignalR)](https://img.shields.io/badge/ASP.NET%20Core-10-%235b0fb5?logo=dotnet&logoColor=white&style=for-the-badge)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-%234169e1?logo=postgresql&logoColor=white&style=for-the-badge)
![xUnit](https://img.shields.io/badge/xUnit-tests-%23c21325?style=for-the-badge)
![Python](https://img.shields.io/badge/Python-3-%233776ab?logo=python&logoColor=white&style=for-the-badge)
![Docker Compose](https://img.shields.io/badge/Docker-Compose-%232496ed?logo=docker&logoColor=white&style=for-the-badge)

A modern, real-time digital recreation of the classic **Duel Masters** trading card
game, built with:

- **Godot 4.x (C#)** for the client — 2D/2.5D arena with a Master-Duel-inspired
  presentation (hover feedback, tap animations, shield-break VFX).
- A **pure C# rules library** (`DuelMasters.Domain`) shared by the client, the
  tests, the AI and the authoritative backend — zero engine dependencies.
- An **ASP.NET Core .NET 10 backend** for REST APIs and server-authoritative
  multiplayer over SignalR.
- A **Python ingestion pipeline** that turns raw card PNG/JPEG images into a
  structured `cards.json` database (OCR + web-scrape → keyword/effect mapping for
  **DM01–09**, including evolution creatures).

## Status

| Phase | Description | Status |
| ----- | ----------- | ------ |
| 0 | Structure, tooling, git, CI-ready baseline | ✅ Done |
| 1 | Card JSON schema + ingestion pipeline + starter set | ✅ Done |
| 1.5 | .NET 10 backend (JWT auth, deck CRUD) + Postgres + Deck Builder | ✅ Done |
| 2 | Domain rules engine (turn machine, combat, shield triggers) + xUnit tests | ✅ Done |
| 3 | Godot 2.5D board UI + local hotseat sandbox | ✅ Done |
| 4 | Authoritative .NET / SignalR backend + client transport | ✅ Done |
| 5 | AI opponent | ✅ Done |
| 6 | Shaders, VFX, sound polish | ✅ Done |
| 7 | Online identity: player profiles (nickname, avatar, bio, DOB), ELO ranking + leaderboard scenes, persistent match registry, surrender | ✅ Done |
| 8 | Backend hardening & scale foundations: EF migrations, hub seat binding + SignalR JWT, auth rate limiting, API integration tests, opt-in Redis backplane | ✅ Done |
| 9 | NestJS backend parity: TypeScript rules/AI, Socket.IO transport, isolated PostgreSQL data copy | In progress (authoritative match lifecycle, partial card-effect coverage, AI, and selectable Godot transport; full parity and UI acceptance pending) |

## Implemented features

- **Full turn machine** — mana charging (one card per turn), summoning, spell
  casting, creature attacks + blocks (sick/tapped rules), shield triggers, and
  the 0-shields ⇒ win condition.
- **Attack UX** — tap-tiles on the arena highlight attackable targets, attacker
  selection cancels by clicking the attacker again or pressing **Esc**, and a
  prompt hints when another untapped creature can still attack.
- **Shield VFX** — shield breaks animate the card flying to the owner's hand
  (face-up for player 1 / hotseat, face-down for the AI).
- **Evolution mechanic** — evolution creatures can be played onto an
  `evolutionOf`-matching base creature (GUI + AI), sit on top of the base, and
  the whole stack goes to the graveyard together. Full model/engine/AI/UI
  support with dedicated tests.
- **Skilled AI opponent** — evolutions, effect activations, direct attacks and
  blocks via trigger handling; played in hotseat or guest-vs-AI.
- **Online duels** — server-authoritative SignalR matches; the status panel now
  shows real player names and the winner. Hosts and joiners can each bring one of
  their **saved decks** from the deck builder (or fall back to a random deck),
  and the live board supports evolution, blocking and shield triggers exactly like
  the hotseat arena. The PvP board uses the Arena composition and card presentation,
  including artwork-only card faces and compact face-down opponent-hand cards.
- **Selectable online backend** — the Online Duel lobby keeps .NET SignalR as
  the default and offers NestJS Socket.IO as an opt-in backend. Both transports
  map the shared client actions and viewer-relative state; NestJS remains under
  parity and end-to-end acceptance.
- **100% tap-ability coverage** — the last two modelled tap abilities, shield-look
  (Adomis) and deck scry/reorder (Garatyano), work in the engine, AI, hotseat and
  online matches; `Tap_NotModelled` no longer appears in the shipped catalog.
- **Player profiles** — unique nicknames collected at registration; identity card
  with avatar, country, bio, date of birth and online record; self, public and
  stats views with email/DOB kept self-only; designer-editable Godot scene with
  customizable background, darkened card panel and fit-clamped layout.
- **Ranked ladder (ELO)** — server-authoritative, exactly-once result recording at
  winner resolution (PvP only; vs-AI never moves rating); leaderboard + personal
  rank endpoints and Godot scenes; persistent match registry (open/fill/close)
  that survives restarts without ever inventing results.
- **Surrender** — gear-menu option in both arenas (hotseat resigns the side at the
  controls, vs-AI the human, online via a hub call) flowing through the normal
  winner path: banner, DuelResult rows, ELO and rematch.
- **Session UX** — remember-me (token restore, password never stored), logout,
  guest mode, and guided re-login on expired sessions.
- **Arena display safety** — card-size settings adapt to the available window
  space in both the hotseat and PvP arenas so zones and turn controls stay visible.
- **Backend hardening** — EF Core migrations (no more `EnsureCreated`), JWT
  authentication on the SignalR hub with seat-to-user binding, per-IP rate
  limiting on auth endpoints, and an opt-in Redis backplane for multi-instance
  SignalR fan-out. Match snapshots are persisted before state broadcasts and can
  be restored when an authenticated player rejoins after a server restart (see
  `docs/backend-migrations.md`, `docs/backend-scaleout.md`).

Game rules and architecture are specified in the design documents bundled in the
repo root (`Duel_Masters_TCG_Engine_GDD.md`, `Duel_Masters_Strategy_and_Codebase.md`).


## Requirements

- **Godot 4.3 or newer — the .NET edition** (`Godot_v4.x-stable_mono_...`)
- **.NET SDK 8.0 or newer** (`net8.0` targets; the project rolls forward to run on
  newer runtimes)
- **Python 3** (only for card ingestion)
- Git + [Git LFS](https://git-lfs.com) (art assets are LFS-tracked)

## Getting started

1. Clone the repository.
2. Open `project.godot` in the **.NET edition** of Godot.
3. Build the C# solution (`.godot/mono` auto-builds in the editor, or run
   `dotnet build -c Debug`).
4. Run the project. Optionally start the backend stack (Postgres + Redis + the ASP.NET server,
   which hosts the Phase 1.5 REST API **and** the Phase 4 SignalR `DuelHub` at
   `http://127.0.0.1:8080/duel`) from the repo root:

   ```bash
   docker-compose -f backends/docker-compose.yml up --build -d
   ```

   (If Docker Desktop isn't running, start it first; the stack waits for Postgres to
   become healthy before starting the server.) Stop it later with
   `docker-compose -f backends/docker-compose.yml down`. The project's main scene is the
   **login/register screen** (`src/scenes/auth/`), which stores the signed-in session
   on the `Global` autoload and then opens the **main menu** (`src/ui/main_menu/`).
   From there you can launch the **hotseat arena** (`src/scenes/arena/`, a local
   2-player sandbox that plays straight against the shared `DuelMasters.Domain` rules
   engine), the **Deck Builder** (`src/scenes/deck_builder/`), or **Online Duel**
   (`src/scenes/network_lobby/` + `src/scenes/network_arena/`), which connects to the
   SignalR hub to host/join a server-authoritative match. If the backend is offline, use
   **Continue as Guest** to reach the menu anyway and play sans save.

   > **Window sizing in the editor:** the editor's **Game view** remembers its own window
   > geometry (embedded vs floating, and size) in the git-ignored `.godot/editor/*.cfg`,
   > separate from `project.godot`. To test the **Display Settings** (⚙ → Display Settings,
   > or the Settings button in the main menu) reliably, run the game in a **separate window**:
   > in the Game panel's run-mode menu uncheck **"Embed on next play"** (and keep **"Make
   > game workspace floating on next play"** checked), then play and resize once. The game
   > itself defaults to **windowed 1920×1080**.

## Building & testing

```bash
dotnet build -c Debug      # builds client + domain library + backend
dotnet test                # runs the xUnit suites (domain rules + API integration)
```

CI (GitHub Actions, `.github/workflows/ci.yml`) runs four checks on every push
to `main` and on pull requests:

- **domain-tests** — sequential Release builds of the Godot client, the backend
  server, and the E2E harness, then the full xUnit domain suite (306 tests:
  rules engine + ELO math + surrender semantics).
- **mapping-drift** — re-runs `tools/map/01_build_mapping.py` + `02_splice.py`
  and fails if the committed `mapping.json` / `cards.json` carried a stale
  generation (run those two scripts locally and commit the output).
- **api-tests** — boots a throwaway Postgres service and runs the API
  integration suite (`tests/DuelMasters.Server.Tests`, 19 tests over
  per-class hermetic databases): auth contract incl. nickname/email uniqueness,
  profile CRUD + privacy shape, stats, ranking endpoints, rate-limit behavior,
  and concurrent uniqueness conflicts.
- **e2e** — boots the dockerized backend (Postgres + Redis + server), waits for
  the server's `GET /health` liveness endpoint, and runs the headless online
  harness (`dotnet run --project tests/DuelE2E`) covering human-vs-human,
  vs-AI, reconnect, rematch, and surrender flows.

The backend exposes `GET /health` (plain, unauthenticated) for container
healthchecks and CI readiness polling; the `server` compose service ships a curl
healthcheck against it.

## Project structure

Layout follows the [Project-Structure](https://github.com/FatEarthStudios) C#
template conventions (one class per file, namespace per folder, `_camelCase`
privates, `[Export]`/`[GlobalClass]` exposure).

```text
duel_masters/
├─ assets/                   art/ (cards, ui) + cards_raw/ (ingestion source)
├─ docs/                     rules reference and architecture notes
├─ src/
│  ├─ core/                  Global autoload, MainGame entry point
│  ├─ rules/                 DuelMasters.Domain — pure C# rules library
│  │   ├─ Model/             cards, players, zones, game state, enums
│  │   ├─ Game/              deterministic turn/duel state machine
│  │   ├─ Ai/                AI controller + profiles (evolutions, attacks, triggers)
│  │   └─ Networking/        protocol-neutral JSON DTOs
│  ├─ gameplay/              board, card view, player, AI
│  ├─ ui/                    menus, deck builder, HUD
│  ├─ scenes/                arena, deck builder, lobby, network arena, auth
│  ├─ resources/             cards.json + card data loaders
│  ├─ debug/                 FPS/version overlay
│  └─ shaders/               VFX shaders
├─ tests/DuelMasters.Domain.Tests/   xUnit tests for the rules engine
└─ tools/
   ├─ extract/               OCR + web-scraping pipeline (per-card JSON)
   └─ map/                   keyword/effect mapping → spliced cards.json
```

## Card data pipeline

1. Extract card text from raw card images (PNG/JPEG) via OCR
   (`tools/extract/01_ocr.py`, per-card output in `tools/extract/ocr/`).
2. Web-scrape card pages to cross-check the data (`tools/extract/02_scrape.py`,
   output in `tools/extract/scrape/`), then prepare + categorize the combined
   text (`03_prepare.py`, `04_categorize.py`).
3. Build keyword/effect mappings (`tools/map/01_build_mapping.py`) which produce
   `mapping.json`, then splice it onto the card DB (`tools/map/02_splice.py`).
4. The tool produces `src/resources/data/cards.json`, consumed by the domain
   library and the Godot client.

## Networking

The Godot client currently uses the ASP.NET Core backend's REST API and SignalR
hub (`http://127.0.0.1:8080/duel`) for online matches. The server owns match rules
and sends viewer-relative game snapshots, keeping the opponent's hidden cards
redacted. Shared networking DTOs live in `src/rules/Networking/`.

The Online Duel lobby also offers NestJS at
`http://127.0.0.1:3000/duel` via Socket.IO. NestJS has JWT-authenticated REST
endpoints, an isolated PostgreSQL schema and explicit .NET data-import tooling,
authoritative human and practice-vs-AI matches, reconnect/rejoin and rematch
lifecycle support, ranked results, durable snapshots, and viewer-relative state.
Its TypeScript rules engine supports core turn flow and a growing set of card
effects and abilities. Unsupported effects fail closed rather than being
silently treated as implemented.

NestJS acquires a PostgreSQL advisory lease before serving matches. Its startup
guard rejects a second match-serving NestJS process while the first process's
database session holds the lease; it is not horizontal room coordination. The
isolated two-replica check confirmed that a second process refuses startup and
a successor can acquire the lease after shutdown.

Acceptance is still partial, but isolated Godot checks have covered more than
the Practice-vs-AI smoke test: two clients hosted and joined a human match,
recovered after an API restart, surrendered, and rematched; a separate UI check
confirmed that a shield peek is visible only to the activating player. These
checks do not establish full rules or AI parity. The .NET backend remains the
default and only fully accepted backend; Spring Boot remains a scaffold. See
`backends/PARITY_CHECKLIST.md` for the verified flows and remaining gates.

## Architecture docs

- `Duel_Masters_TCG_Engine_GDD.md` — full game/system design specification
- `Duel_Masters_Strategy_and_Codebase.md` — strategy/feasibility + reference code

## License

MIT — see `LICENSE`. Art assets must be rights-cleared before committing
(see `ASSETS_LICENSE.md`).
