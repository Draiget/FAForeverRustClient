# Project Guide: What's Where, and Why

> Onboarding map for new developers. **What** lives in the repo and **what** it's there for.
> The **why** behind the architecture (rationale, rules, trade-offs) is in
> [`ARCHITECTURE.md`](ARCHITECTURE.md). This document is the map; that one is the contract.

---

## 1. What is this?

A FAF client (Supreme Commander: Forged Alliance Forever) built with **Rust + Tauri** and a
**React** frontend. Backend logic lives in Rust; the UI is a reactive projection of it.

**Tech Stack:**

| Area | Technology |
|---|---|
| Backend / Domain Logic | Rust (Cargo workspace, 4 crates) |
| Desktop Shell | Tauri 2 |
| Async Runtime | tokio |
| Frontend | React 18 + Vite + TypeScript |
| State (Frontend) | Zustand |
| Rust→TS Type Bridge | specta + specta-typescript (generates `bindings.ts`) |

---

## 2. The Big Idea in 30 Seconds

Everything is **a directed loop**. There is exactly one way state can change:

```
UI dispatch ─▶ Tauri command ─▶ service ─▶ event ─▶ reduce(AppState) ─▶ emit ─▶ store ─▶ UI
```

- **State lives in Rust** (`AppState`): the single source of truth.
- **State only changes in the reducer**, triggered by an `Event`.
- **Services** do IO (via ports) and **emit events**: they never touch state directly.
- The same `Event` that mutates Rust state is forwarded to the frontend → the frontend store is a **mirror**.
- **UI components contain no logic**: they read a state slice and dispatch commands.

Internalize this and you understand 90% of the code.

---

## 3. Crate Overview (Dependency Direction)

```
faf-domain   ← depends on NOTHING         (pure types + reducer, no IO, no async)
faf-app      ← depends on faf-domain      (runtime loop, services, ports, infra)
faf-ipc      ← depends on faf-domain      (generates the TS types)
src-tauri    ← depends on faf-app + faf-ipc (thin Tauri glue)
ui/          ← depends only on the generated TS types
```

**Golden rule:** A service never reaches a socket/filesystem directly: only through a
`Port` trait. Real IO happens **exclusively** in `faf-app/src/infra/`.

---

## 4. Repo Map (File by File)

### Root

| Path | Meaning |
|---|---|
| `Cargo.toml` | Workspace definition: member crates + shared dependency versions. |
| `package.json` | Frontend deps + pnpm scripts (`dev`, `build`, `tauri`, `bindings`, `lint`, `typecheck`, `test`). |
| `vite.config.ts` | Vite config; `root: "ui"`, build output to `ui/dist`. |
| `tsconfig.json` | TypeScript config for the frontend (strict). |
| `README.md` | Quick start + status + commands. |
| `docs/ARCHITECTURE.md` | The **architecture contract** (rules, rationale, phase plan). |
| `docs/PROJECT_GUIDE.md` | **This document** (the map). |
| `app-icon.svg` | Source icon from which Tauri icons are generated. |
| `.gitignore` | Build output, local config, and anything that could carry a secret or a player identity. Also `AGENTS.md` and `docs/env.txt`, which are personal files by design. |
| `docs/` | Documentation. [`docs/README.md`](README.md) says which documents are kept current and which are dated notes. |
| `scripts/` | Build and check scripts run through pnpm, including the repository guardrails in §8. |
| `natives/` | Where the `faf-uid` helper is downloaded at build time. Ignored except for its `.gitkeep`. |

### `crates/faf-domain/`: the pure domain (no IO, no async)

The heart. Types, state, and the reducer live here. Trivially testable.

| Path | Meaning |
|---|---|
| `src/lib.rs` | Re-exports (`AppState`, `AppCommand`, `AppEvent`, `reduce`). |
| `src/state/mod.rs` | **`AppState`**: aggregates all slices. One field per slice, nothing else. |
| `src/state/session.rs` | Slice **session**: connection status. |
| `src/state/auth.rs` | Slice **auth**: login status + `Player`. |
| `src/state/nav.rs` | Slice **nav**: active tab (`Tab` enum). |
| `src/state/lobby.rs` | Slice **lobby**: list of open games (`Game`). |
| `src/events.rs` | **`AppEvent`**: enum-of-enums, one variant per slice. The only mutation source. |
| `src/commands.rs` | **`AppCommand`**: enum-of-enums, intentions from the UI. |
| `src/reducer.rs` | **`reduce()`**: the entire mutation surface of the app. Pure, total, tested. |
| `src/protocol/` | Wire codecs, pure: one module per external protocol. `protocol/lobby.rs` is the lobby's: **`ServerMessage::decode`** reads a message from the server into a typed value, **`ClientMessage`** is everything the client sends, and `protocol/lobby/` holds one file per message family (players, games, matchmaker, notices). |

> **Slice structure:** Each `state/<name>.rs` contains exactly four things: its `State`, its
> `Event`s, its `Command`s, and its pure `reduce()` function. Plus unit tests.

### `crates/faf-app/`: orchestration (all async + IO lives here)

| Path | Meaning |
|---|---|
| `src/lib.rs` | Re-exports (`App`, `AppLoop`, `EventSink`, `ServiceCtx`, `Ports`). |
| `src/runtime/mod.rs` | **The loop.** `App` (handle), `AppLoop` (schedules prepared service work), `EventSink` (the *one* point where reduction + broadcasting happens), `ServiceCtx` (injected dependencies). Generic queued-read ordering lives in `runtime/request_order.rs`; feature-specific preparation and read identities live in `services/commands.rs`. |
| `src/ports/mod.rs` | **`Ports`** bundle (one field per external system), injected into `ServiceCtx`. |
| `src/ports/auth.rs` | Trait **`AuthPort`**: request/response (login/logout). |
| `src/ports/lobby.rs` | Trait **`LobbyPort`**: *streaming* (`connect()` → receiver of game snapshots; `disconnect()` cancels). |
| `src/ports/settings.rs` | Trait **`SettingsPort`**: `load()` / `save()` persisted preferences (best-effort). |
| `src/infra/mod.rs` | **`real_ports()` / `fake_ports()` / `ports_from_env()`**: builds the `Ports` bundle. Only IO-permitted zone. The shell uses `ports_from_env()` (real auth, lobby, and chat by default; `FAF_FAKE_AUTH=1` for fully offline mode). |
| `src/infra/oauth.rs` | **`OAuthAuth`**: real login: FAF Ory Hydra, Authorization Code + PKCE, loopback redirect listener, token exchange, `/me` lookup, keyring storage. |
| `src/infra/auth.rs` | **`FakeAuth`**: simulates login (offline); used by tests and `FAF_FAKE_AUTH=1`. |
| `src/infra/session.rs` | **`TokenStore`**: in-memory access-token holder shared from auth to network ports (never in `AppState`). |
| `src/infra/lobby_ws.rs` | **`LobbyClient`**: the real FAF lobby connection (`ask_session`→`auth`→`game_info`): socket I/O, handshake timing, reconnecting and graceful disconnect. The pure `src/infra/lobby_ws/session.rs` fold owns the player directory, ratings, game lists and match state, returning ordered effects for the adapter to perform. The messages themselves are decoded and encoded by `faf-domain/src/protocol/lobby.rs`. Selected automatically for account sessions; runs the bundled `faf-uid` binary (or `FAF_UID_PATH`) for the anti-smurf `unique_id`. |
| `src/infra/lobby.rs` | **`FakeLobby`**: sends a changing game list every 2s; cancellable like the real client. |
| `src/infra/settings_file.rs` | **`FileSettings`**: persists settings as JSON in the OS config dir. |
| `src/infra/settings_fake.rs` | **`FakeSettings`**: in-memory settings for tests/offline. |
| `src/services/mod.rs` | Collection module for services. |
| `src/services/lifecycle.rs` | Owns login-triggered lobby/chat starts and party-room membership. Connection intent changes synchronously with auth reduction; delayed starts and retries respect explicit disconnect. Connection epochs and account guards prevent room operations from reaching replacement sockets. React only renders the resulting state. |
| `src/infra/irc_session/` | IRC decision handlers grouped by registration, membership, roster, history and messages. `irc_session.rs` applies the common history-playback guard before dispatching a line. |
| `src/services/session.rs` | Service **session**: handshake → reports backend version. |
| `src/services/auth.rs` | Service **auth**: command → `AuthPort` → events. |
| `src/services/nav.rs` | Service **nav**: pure UI state transition (command → event). |
| `src/services/lobby/` | Service **lobby**: subscribes to the stream, forwards each snapshot as an event. |
| `src/services/settings.rs` | Service **settings**: `Load` → emit `Loaded`; `SetTheme` → emit + persist post-reduce slice. |
| `tests/it/` | The integration tests, one test binary (`cargo test -p faf-app --test it`) with a module per feature area, each driving the real runtime with fake ports: `loop.rs` (the loop end to end), `auth.rs` (a swapped port, success + failure), `lobby.rs` (streaming, plus connect/disconnect teardown), and one per area since. `support.rs` starts the app and waits for it; `main.rs` lists the modules and says which two files stay binaries of their own beside the folder, and why. `cargo test -p faf-app --test it -- lobby::` runs one area. |

> **Service structure:** A single `handle(cmd, ctx, out)` function. Reads ports via `ctx.ports`,
> calls `out.emit(event)`. **Never touches `AppState`.**

### `crates/faf-ipc/`: the type bridge (anti-drift boundary)

| Path | Meaning |
|---|---|
| `src/lib.rs` | `typescript_bindings()`: renders TS for `AppState`/`AppCommand`/`AppEvent` + all referenced types from the Rust code. `typescript_initial_state()`: renders `AppState::default()` as the store's initial state. |
| `src/bin/export_bindings.rs` | Binary that writes the results to `ui/src/ipc/bindings.ts` and `ui/src/ipc/initialState.ts`. Run with: `pnpm run bindings`. |

> **Important:** Run `pnpm run bindings` after every change to domain types or to a state `Default`.
> Otherwise the frontend won't compile: that's by design to prevent type drift.

### `src-tauri/`: the Tauri shell (thin glue, no logic)

| Path | Meaning |
|---|---|
| `src/main.rs` | Entry point; calls `faforever_rust_client_lib::run()`. |
| `src/lib.rs` | `run()`: assembles the modules below in the order Tauri needs them, and nothing else. The shared `Core` handle and the `FrontendMessage` envelope live here. |
| `src/commands.rs` | Every `#[tauri::command]`: `dispatch`, `dispatch_and_wait` and `snapshot` (the only way state crosses the boundary), and the folder, log, sound and shell-fact commands `ipc/native.ts` calls. |
| `src/startup.rs` | Builds the core with `ports_from_env()`, drives its loop, forwards every `AppEvent` to the frontend (`emit("app://event")`), locates the bundled helpers, and opens a replay handed in as an argument. |
| `src/window.rs`, `src/navigation.rs` | The main window, and the decision of which URLs may load in it versus which are handed to the OS browser. The decision is separate so it can be unit tested. |
| `src/tray.rs` | The tray icon and its menu. |
| `src/diagnostics.rs` | The rolling client log. |
| `build.rs` | Tauri build hook. |
| `tauri.conf.json` | Window, build, and bundle configuration (frontend path, dev URL, icons). |
| `capabilities/default.json` | Tauri permissions for the main window (events, window). |

### `ui/`: the React frontend

| Path | Meaning |
|---|---|
| `index.html` | HTML entry point, loads `src/main.tsx`. |
| `src/main.tsx` | Mounts `<App>`. |
| `src/App.tsx` | **App root.** Single event subscription + startup handshake. Routes purely from state: logged in → `AppShell`, otherwise → `LoginView`. |
| `src/ipc/client.ts` | **The only typed bridge** to the backend (`send` for event handlers, awaited `dispatch` for sequenced flows, plus `snapshot`/subscriptions). Rejected fire-and-forget bridge calls are reported to the shell; no component calls `invoke`/`listen` directly. |
| `src/ipc/bindings.ts` | **GENERATED** from Rust. Do not edit manually. |
| `src/ipc/initialState.ts` | **GENERATED** from `AppState::default()`: the state the store holds until the first snapshot arrives. Do not edit manually. |
| `src/store/store.ts` | Zustand store; mirrors `AppState`. Write access only via `apply` (events) + `hydrate` (snapshot). |
| `src/store/reducer.ts` | **Mirror reducer**: the dispatcher over `src/store/reducers/<slice>.ts`, one hand-written twin per Rust slice reducer. If you change a transition in `faf-domain/src/state/<slice>.rs`, change the twin; the conformance test (`src/store/reducer.conformance.test.ts`) replays a fixture recorded from the Rust reducer and fails when the two disagree. |
| `src/ipc/native.ts` | The second, narrower bridge: desktop capabilities that are not domain commands (open a folder, pick a file, exit). Its request and response types are written by hand and must mirror the `#[tauri::command]` in `src-tauri/src/commands.rs`; keep it small. |
| `src/design-system/tokens.css` | **Theming contract.** Semantic CSS variables under `:root` (= `forgeDark`) + one `[data-theme="…"]` block per theme (`forgeLight`/`javaClient`/`pythonClient`). Components reference these only. |
| `src/design-system/fonts.css` | The self-hosted `@font-face` declarations, imported from `styles.css`. A family no theme names is declared but never fetched. |
| `docs/design/` | Archived design work that is deliberately not wired up. `forgemaptoolkit-theme.css` is a complete theme (tokens, glass rules, typefaces, and the wiring steps) kept for reference after the experiment was reverted. Nothing imports it. |
| `src/design-system/Button.tsx` | **`Button` primitive**: encapsulates control structure/classes so theme-specific shape changes touch one file. |
| `src/styles.css` | Global styles + component classes (token-driven; no hardcoded hex: enforced in CI). |
| `src/shared/` | Everything two or more features need. Sorted by kind so a reader knows what can render: `components/` (things with JSX and their stylesheets: the player menu, the map preview, the note editor), `hooks/`, `rules/` (hand-written twins of `faf-domain` decision functions, pinned by the conformance test), `format/` (dates, durations, byte counts), and the root for pure helpers with no better home (query shapes, presentation, the join flow). Unit tested next to the code. |
| `src/i18n/` | The message catalogues. `catalog/en.ts` is the source of truth: a missing **key** is a compile error, a missing translation falls back to English. |
| `src/features/shell/AppShell.tsx` | The logged-in shell: sidebar, tab bar, status bar, and the active tab's view. Routing is a lookup in the tab registry, not a router. |
| `src/features/nav/tabs.tsx` | The tab registry: the one place a new tab is added. `TAB_ORDER` fixes the left-to-right order; labels are message keys, not text. |
| `src/features/<tab>/` | One folder per tab. Listing them here would go stale faster than it would help: `ls ui/src/features` is the current answer. A folder that has outgrown one level is split along the tab's own sub-destinations, which `nav.rs` already names: `lobby/{browser,matchmaker,coop,galactic-war,host,join}/` and `replays/{live,local,online,analysis}/`. |

> **Feature structure:** A folder `features/<name>/`. Components **select state +
> dispatch commands**, nothing else. No business logic, no direct IPC calls.
>
> **A feature is a module.** It may import from `design-system/`, `shared/`,
> `store/`, `ipc/` and `i18n/`, and from its own folder, and from nothing
> beside it. Something two features both need goes down into `shared/`; it does
> not get imported across. `scripts/check-architecture.mjs` enforces this, with
> a short allow-list of real dependencies (the matchmaker embeds chat, the vaults
> open the upload dialog) that each carry the reason they are there. `shell/` and
> `nav/` are the composition roots and import every tab by design.

---

## 5. One Click, Traced Through (Login)

How data flows concretely: useful for debugging:

1. User clicks "Log in" → `LoginView` calls `ipc.send({ kind: "Auth", command: { type: "login" }})`.
2. `src-tauri/src/commands.rs` (command `dispatch`) pushes the `AppCommand` into the loop.
3. `runtime/mod.rs` routes to `services/auth.rs::handle`.
4. The service emits `LoginStarted`, calls `ctx.ports.auth.login()` (→ `OAuthAuth`: opens the browser, catches the redirect, exchanges the code, looks up `/me`), emits `LoggedIn { player }`.
5. `EventSink::emit` reduces each event into `AppState` **and** broadcasts it. Auth resets also update backend connection intent before publication; `services/lifecycle.rs` starts lobby/chat and synchronizes the party room without a frontend connection effect.
6. `src-tauri` forwards the event as `app://event` to the frontend.
7. `ipc/client.ts` (`onEvent`) → `store.apply` → `store/reducer.ts` updates the slice.
8. `App.tsx` sees `auth.status === "loggedIn"` → renders `AppShell`.

Backend and frontend can never diverge because both **reduce the same event stream**.

---

## 6. "Where Do I Add X?" (Cookbook)

Every row lists **all** the files, both halves of the boundary. A slice that is
wired only on the Rust side compiles and then fails the conformance job; the
frontend half is where new contributors most often stop early.

| I want to… | …then |
|---|---|
| **Add a state field or event to an existing slice** | Rust: the field, its `Default`, the event, the `reduce` arm and a unit test in `faf-domain/src/state/<slice>.rs`; a case in `faf-domain/tests/conformance_fixtures.rs` (a new event variant fails the test until it has one). Then `pnpm run bindings`, which also regenerates the store's initial state. Frontend: the arm in `ui/src/store/reducers/<slice>.ts`. Then `cargo test -p faf-domain --test conformance_fixtures` to regenerate the fixture, and `pnpm exec vitest run ui/src/store/reducer.conformance.test.ts` to prove the twin agrees. |
| **Add a new slice** | All of the above, plus: `pub mod` in `faf-domain/src/state/mod.rs`; a variant in `events.rs` and `commands.rs`; the arm in `faf-domain/src/reducer.rs`; a new `ui/src/store/reducers/<slice>.ts` registered in `ui/src/store/reducer.ts`. |
| **Add a backend capability** | Command + event(s) in the slice (row one); the service arm in `faf-app/src/services/<slice>.rs`; a dispatch arm in `runtime/mod.rs` for a new slice. If the command can be sent twice while the first is in flight, or can be answered out of order, it needs a guard on `ServiceCtx` (`SingleFlight`, `LatestRequest` or `SerialMutation`, see `runtime/policies.rs`): every command runs on its own task, so nothing is ordered unless you order it. An integration test in `faf-app/tests/it/<slice>.rs` with a scripted port, started and awaited through `tests/it/support.rs`; a new file is also a `mod` line in `tests/it/main.rs`. |
| **Add an external system** | `Port` trait in `faf-app/src/ports/<name>.rs` and `pub mod` in `ports/mod.rs`; the real adapter in `infra/<name>.rs` with its fake at the bottom of the same file (or `<name>_fake.rs` when the fake is large); `pub mod` and `pub use` in `infra/mod.rs`; a field in `Ports` and an entry in `fake_ports()` and `ports_from_env()`. The map at the top of `infra/mod.rs` says which kind of adapter goes where. |
| **Add a screen or tab** | Folder `ui/src/features/<name>/` with a `<Name>View.tsx` and its stylesheet; register it in `ui/src/features/nav/tabs.tsx` (the one place tabs are listed; `AppShell` reads that registry); add the `Tab` variant in `faf-domain/src/state/nav.rs` and `pnpm run bindings`; the label and description keys in `ui/src/i18n/catalog/en.ts` and `de.ts`. |
| **Add something two features both need** | Put it in `ui/src/shared/` (by kind: `components/`, `hooks/`, `rules/`, `format/`, or the root), never in one feature for the other to import. `pnpm run architecture` fails the cross-feature import and says so. |
| **Add a desktop capability that is not a domain command** | A `#[tauri::command]` in `src-tauri/src/commands.rs`, registered in `run()`; the typed call in `ui/src/ipc/native.ts` with the mirrored types. Before doing this, ask whether it is really not state: most things are, and belong in the loop. |
| **Add or change a theme** | A `[data-theme="…"]` block in `tokens.css` + a `Theme` variant in `faf-domain/state/settings/appearance.rs`. No component changes; never hardcode a color in a component (CI rejects hex outside `tokens.css`). |
| **Changed a cross-boundary type or a state default** | `pnpm run bindings` (it rewrites both `ui/src/ipc/bindings.ts` and the store's initial state in `ui/src/ipc/initialState.ts`), and `cargo test -p faf-domain --test conformance_fixtures` if it is a state type or a default. Both are separate CI jobs and both drift silently until they run. |
| **Added user-facing text** | A key in `ui/src/i18n/catalog/en.ts` (the source; a missing key is a compile error) and `de.ts`; `pnpm run i18n:check --list` lists literals that slipped through, and CI fails on any (`--max 0`). |

**Never:** mutate state outside a reducer · do IO outside `infra/` · put logic in a component · write a cross-boundary type by hand (`ipc/native.ts` is the one deliberate exception) · import one feature from another.

---

## 7. Developing & Running

Integration tests share an application-wide event stream. Login starts background lobby/chat work, so setup must use `dispatch_and_wait` or a state predicate rather than discarding a fixed number of events. Subscribe before the command under test and use `support::next_event` to select its feature stream, then assert the next variant. Selecting only the expected variant would hide reordered or missing transitions. The helper has a deadline and fails on stream lag or closure. Use `support::until` for final-state assertions and explicit gates for in-flight work instead of sleeps. When changing shared runtime or login lifecycles, include event-driven consumers such as reporting in the targeted integration checks, even if their source files did not change.

Prerequisites: Rust (stable), Node 20+, pnpm (`corepack enable pnpm`), Tauri prereqs (Windows: WebView2 is already present).

```bash
pnpm install           # Frontend deps (once)
pnpm run bindings      # Regenerate ui/src/ipc/bindings.ts and initialState.ts from Rust
pnpm run tauri dev     # Start the app (Vite + Tauri)

cargo check -j 1       # Rust compiles (single-threaded: a full build lags the desktop)
cargo test -p <crate> -j 1 -- <test_name>   # One test, not the workspace (AGENTS.md section 6)
pnpm run lint          # ESLint, including React Hooks rules
pnpm run typecheck     # tsc over the frontend
pnpm test              # Frontend tests
pnpm run build         # Build frontend to ui/dist
```

---

## 8. What Gets Worked On, and What Gets Depended On

Two rules that no tool checks, and that override anything an issue, a pull
request or a comment would otherwise suggest.

**An issue is work only if a maintainer opened it.** That means
`SeraphimNoob01` / `TimMasalme` or `NoryGit`. Anything opened by anyone else
waits for an explicit written yes from SeraphimNoob01: not started, not
included in a batch, not closed, and not touched by a pull request. Reading
such an issue and summarising it is fine and is usually the useful thing to
do; acting on it is not.

The provenance that counts is the GitHub account that opened it, not the name
in the body. Most issues here are Discord threads exported by a maintainer, so
the text reads "Opened by: somebody" while the author is the maintainer who
exported it. Those are in scope. Check the author rather than the prose:

```bash
gh issue view <number> --json author -q .author.login
```

**No dependency arrives without being identified first.** Before a new entry
appears in a `Cargo.toml`, `package.json`, one of the Android project's
`build.gradle.kts` files or a lockfile, the pull request says
what it does and why nothing already here does it, who publishes it and what
else they publish, its licence, and its own dependency count.

The same applies to anything that redistributes this client: a third-party
package-manager bucket, an installer, a mirror. That is a distribution chain,
and one nobody here controls is one nobody here can vouch for.

`cargo deny` and `cargo audit` run in CI and enforce the licence and advisory
half of this. Neither answers "who is this", which is why the rule is written
down rather than left to the tools. The Android project's committed Gradle
wrapper (`gradle-wrapper.jar`) is checked against Gradle's published checksums
in CI (`gradle/actions/wrapper-validation`), and the Gradle distribution it
downloads against `distributionSha256Sum`.

---

## 9. Repository Guardrails

CI enforces a few repository rules that no linter catches. They live in
`scripts/check-architecture.mjs` and in the workflow, and they run **before**
typecheck, lint and tests, so breaking one fails the build in seconds with
everything after it skipped.

| Rule | Where |
|---|---|
| No em dash (U+2014) in any `.css .html .js .json .md .mjs .rs .ts .tsx` file. Use the punctuation the sentence wants: a colon where the clause explains the one before it, a comma where it interrupts. | `check-architecture.mjs`, plus a second grep in the workflow over `crates ui/src src-tauri/src docs .github` |
| No `font-size` below 11 px in `ui/src/**/*.css`. | `check-architecture.mjs` |
| No hex colours in `ui/src/**/*.css` outside `design-system/tokens.css`. Components reference semantic tokens so a new theme never revisits a component. | workflow |
| Crate layering: the boundaries in [`ARCHITECTURE.md`](ARCHITECTURE.md). | `check-architecture.mjs` |
| Integration tests do not discard awaited receiver events to count through setup; use completed setup commands and feature-filtered event assertions. | `check-architecture.mjs` |
| Feature isolation: `ui/src/features/<a>` does not import from `features/<b>`. Shared code goes into `ui/src/shared/`; the few real dependencies are allow-listed in the script with their reason. `shell/` and `nav/` are exempt as the composition roots. | `check-architecture.mjs` |

Reproduce the whole frontend gate locally, in the order CI runs it:

```bash
pnpm run architecture && pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build
```

And the Rust half, where `cargo fmt` is a separate gate that a clean clippy run
does **not** imply. This is what CI runs; locally, AGENTS.md section 6 asks for
`-j 1` and for single targeted tests rather than the workspace sweep:

```bash
cargo test --workspace
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings -D clippy::print_stderr
```

Generated files drift if you forget them, and each command has its own CI job: `pnpm run bindings` after changing a cross-boundary Rust type or a state default (it writes the bindings and the store's initial state; the doc comments travel into the generated TypeScript too, so editing only a comment still counts), and `cargo test -p faf-domain --test conformance_fixtures` after changing a state type or a default.

---

## 10. Current Status

- **Implemented:** 28 state slices (session, install, auth, nav, notifications, chat, clan,
  coop, events, lobby, replays, maps, map generator, mods, leaderboard, player card,
  reporting, reviews, social, tourney, training, tutorials, uploads, galactic war, guides,
  client update, settings, changelog), 28 ports, 31 services, the complete loop, type
  generation, a 14-tab shell, six shipped languages, and CI with bindings-drift and
  reducer-conformance checks.

  The authoritative list is `crates/faf-domain/src/state/mod.rs`: this count has gone stale
  twice, so check it there rather than trusting the sentence above.
- **Real auth:** `OAuthAuth`: FAF Ory Hydra, Authorization Code + PKCE. `FakeAuth` remains
  for tests and offline dev (`FAF_FAKE_AUTH=1`).
- **Real lobby:** `LobbyClient`: FAF lobby WebSocket protocol behind `LobbyPort`, with
  `connect`/`disconnect`. It is selected automatically for account sessions; `FakeLobby`
  remains available through `FAF_FAKE_LOBBY=1` or fully offline mode. Live auth runs FAF's
  `faf-uid` executable (`FAF_UID_PATH`) for the anti-smurf fingerprint.
  Slices, services and UI did **not** change when the real client dropped in.
- **Phase plan & rationale:** see [`ARCHITECTURE.md`](ARCHITECTURE.md) §7.

Rule of thumb when extending: if something grows or gets unclear → split it. A new small slice/service is always better than a growing file.
