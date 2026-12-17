# Starting the game on Android

How the Android build of this client starts Supreme Commander: Forged
Alliance, and what it may start. Written for the follow-up to #784 that the
maintainer's review of 2026-11-24 set out, and as the maintainer decided on
2026-12-17: replays and offline games against the AI only, in an engine app
the player downloads, installs and chooses in Settings at their own risk.

Sources, as of 2026-12-17:

- #784 (`feat(android): build and release the client for Android`), its
  description, the review of 2026-11-24 and the follow-up review.
- faf-re#448, which is `Draiget/scfa-re#448` (the repository was renamed):
  the headless simulation for Android with the NDK, merged 2026-12-04.
  `Draiget/scfa-re#646`, the game client as an Android app, merged
  2026-12-15.
- M3RT1N99's game app: `M3RT1N99/faf-re`, branch `android-main`, release
  `android-v0.17.1` (2026-12-08), and its `android/README.md`, section "The
  launcher's contract". Its `Callers.java`, `LaunchGameActivity.java` and
  `StatusProvider.java`.
- M3RT1N99's client fork, branch `test/android-v5` of
  `M3RT1N99/FAForeverRustClient` (`GameAppPlugin.kt`, `ports/game_app.rs`,
  `src-tauri/src/android.rs`, `src-tauri/src/game_app.rs`), which this work
  takes its shape from and cuts down to the agreed scope.
- FAForever/uid#18 (faf-uid for Android), open. Not needed here: the
  Android client never opens a lobby session.

## Which app is the engine app

The player's choice. The client neither ships, downloads nor installs one,
and it pins none: Settings lists the apps installed on the device, the
player picks the one they installed, reads that it does not come from FAF
and that the client cannot check what it does, ticks that they use it at
their own risk, and only then is it chosen. That is the maintainer's
decision of 2026-12-17: the risk of a downloaded engine is the player's,
and none of it comes from the client.

There are two Android builds of the game today:

| | Upstream scfa-re (`Draiget/scfa-re#646`) | M3RT1N99's game app |
|---|---|---|
| Application id | `dev.draiget.scfare` | `io.github.m3rt1n99.fafre` |
| Signed by | the build machine's debug key (CI artifact) | M3RT1N99's own key, SHA-256 `d6fc846e55052b8ac69985e5b0692a7a5756f9410533f2d0f3dbf6bfc7d3fe4a`, the same for every release from 0.12.0 to 0.17.1 |
| Offline games from the client | Yes: its start screen | Yes: its start screen |
| Replays from the client | No: no launch action, no status provider | Yes, through the launcher contract below, for a caller it allows |
| Where it is published | CI artifacts of pull requests, kept a week | GitHub pre-releases of a personal fork |

Both are listed first in the picker by name (`KNOWN_ENGINES`), which trusts
neither: a fork under another application id is listed with every other app
that has a start screen, behind "Show all apps".

**Trust on first use.** When the player chooses an app, the client records
the SHA-256 of its signing certificates as they are then. An app of that
name signed by anyone else later (uninstalled and replaced) reads as "now
signed by someone else" and is never asked anything or started until the
player chooses it again. One signer is compared with its certificate's
history, so a key its publisher rotated keeps passing; several signers, and
Android before 9, must be the very same certificates.

## The launcher contract (game app side)

From the game app's `android/README.md`. "Contract 1" is what 0.17.1 ships;
"contract 2" is written down ahead of its code and adds an `engine` flavor.

- **Who may start it.** `Callers.ALLOWED` in the game app lists the SHA-256 of
  each certificate whose apps may start games, read its status and ask for a
  token. Today it holds M3RT1N99's debug key only. Android 9 and later check
  with `PackageManager.hasSigningCertificate(..., CERT_INPUT_SHA256)`, which
  knows a rotated key's past and gives a package of several signers none of
  theirs.
- **Visibility.** The client's manifest makes every app with a start screen
  visible (`<queries>` with `MAIN`/`LAUNCHER`), plus both known engine apps
  by name; no `QUERY_ALL_PACKAGES`. Without it Android 11 and later hide
  another app's provider and activities. An engine app without a start
  screen (contract 2's `engine` flavor) is visible only by name, so a fork
  of that kind needs its id added, or a shared action both sides declare.
- **Names.** The contract's names carry the engine app's own application
  id; the client assumes `<id>.status`, `<id>.action.PLAY` and
  `<id>.extra.*` for whichever app is chosen, as the table below writes them
  for M3RT1N99's.
- **Status.** `content://io.github.m3rt1n99.fafre.status/game_data` and
  `/last_game`, read-only. A caller it does not allow gets the columns and no
  row. `game_data.game_running` is 1 while the game's process runs.
- **Token.** Right before a start the client calls the status provider's
  `play_token`; an allowed caller gets a `token` string, valid for one start
  within 60 s.
- **Start.** `startActivityForResult(Intent("io.github.m3rt1n99.fafre.action.PLAY").setPackage(...))`
  with extras under `io.github.m3rt1n99.fafre.extra.`:
  - `TOKEN` (String), the token above;
  - `GAME_VERSION` (int), the replay's FAF game version, or none for the
    newest ready one;
  - `MAP` (String, `^[a-z0-9_.-]{1,64}$`), the map folder a replay needs;
  - `FEATURED_MOD` (String), `faf` alone, also when absent;
  - `LAUNCHER_ARGUMENTS` (String[]), the launcher's switches by the
    whitelist below;
  - the intent's data: a replay as a `content://` URI of the caller's own
    provider, with `FLAG_GRANT_READ_URI_PERMISSION`. The game app copies it
    before its game starts.
  - `MODS`, `MOD_FILES`, `REJOIN_*`: not used by this client.
- **Result.** `RESULT_FIRST_USER` with `failure` (a code: `CALLER`,
  `ARGUMENTS`, `NO_GAME_FILES`, `NO_SCFA`, `NO_MAP`, `NO_MOD`, `REPLAY`,
  `RUNNING`, ...) and `message` when no game ran; `RESULT_CANCELED` when the
  game ran and ended. The result comes when the game ends, so a start that
  runs is only known as such from `game_running`.
- **Game data.** The game app keeps the player's own SCFA files (imported in
  the game app from a folder or a ZIP) and FAF's game files itself. In
  contract 1 (0.17.x) it fetches a missing game version, map or mod from
  FAF's content server; in contract 2's `engine` flavor it fetches nothing
  and the client brings the files in (`files_begin` and the calls after it).
- **Offline.** A start with neither a replay nor a switch opens FAF's main
  menu, where the player sets up a skirmish against the AI.
- **Contract 2's `engine` start**, for a caller signed with FAF's client
  release certificate: `LAUNCHER_ARGUMENTS` holds `/replay
  gpgnet://127.0.0.1:<port>/<id>/<name>.SCFAreplay` or nothing; every other
  switch, `REJOIN_*` included, gives `ARGUMENTS`. That is exactly the scope
  the maintainer set, enforced on the game app's side.

## What the client does (this branch)

- **Choice** (`GameAppPlugin.engines`, `choose`, `forget`; Settings, Paths):
  the list, the warning with its own-risk tick box, the recorded
  certificate. Stored in the app's own preferences on the device.
- **Status** (`GameAppPlugin.status`): chosen or not; still installed; still
  signed as when chosen; whether it offers the launcher contract under its
  id; whether its status provider answers this client. Settings shows it,
  and a banner and the sign-in screen say what to do while nothing usable is
  chosen. An app that offers no contract or refuses this client is "offline
  only", not an error.
- **Play offline** (sign-in screen and the profile menu): opens the chosen
  app's start screen, as its icon does, where the player sets up the
  skirmish in the game's own menu. Works with any engine app, no contract
  needed. Skips the desktop install check and the updater. A lesson or
  tutorial that names a map is refused with a reason.
  Games against the AI on Android are offline games in the engine alone. A
  game hosted online with AI opponents and no other player (how most AI
  games are played on the desktop) is not offered on Android and is not to
  be built; the maintainer decided so on 2026-12-17. Hosting stays compiled
  out with the rest of the lobby.
- **Watch** (local, vault and "open replay"): needs the launcher contract
  and the engine app's yes. `ReplayPlayback` decodes the replay to
  `.scfareplay` as on the desktop, then hands it over instead of staging an
  install. Only replays of the `faf` featured mod; a replay's sim mods are
  left out, with a warning. The shell copies the replay into
  `cache/game-app-replay/`, which the client's `FileProvider` shares, and
  the intent grants read access to that one URI.
- **Launch rules** (`faf_app::ports::game_app`): a start is a
  `GameAppLaunch`, either `Replay(path)` or `Offline`, with the replay's game
  version and map. Its switches pass `check_arguments`, an allowlist with
  one entry, `/replay` with a loopback live-replay URL, the `engine` start's
  set. `/gpgnet`, `/hostgame`, `/joingame`, `/savereplay`, `/nativenet`,
  `/rejoin` and the rest are refused, in any case, before the start leaves
  Rust; the Kotlin checks the same once more before the intent is built. No
  screen sends a switch today: live replays stay out of the Android client
  while the list of running games comes from the lobby.
- **Handover** of a replay: the client polls the engine app's status every
  0.5 s until `game_running` is 1 (the start is the app's), or the app
  answers (a refusal, shown to the player with its message and code), for
  at most 60 s. The game's end is only logged: Android lets no app end
  another app's activity, and nothing in the client waits for it.

The lobby gate of #784 is untouched: nothing here is behind a setting, and no
type in this path can carry a lobby switch.

## What the engine app has to do for replays

Offline games need nothing from the engine app. Replays need:

1. **Trust the client.** Add the FAF client's release certificate to
   `Callers.ALLOWED`. The maintainers create and hold that key (#784); its
   SHA-256 is published once it exists. Until then a client from this
   repository's release job reads as "offline only: takes no replays from
   this client". The debug APK the CI builds is signed with a throwaway key
   and is refused the same way.
2. **The launcher contract upstream.** Draiget/scfa-re and a FAF fork of it
   have none yet (`#646` has no launch action and no status provider). With
   it, any engine app the player chooses takes replays the same way.
3. **Ship the `engine` start (contract 2)** and apply it to callers signed
   with the FAF client's certificate: `LAUNCHER_ARGUMENTS` limited to
   `/replay <loopback live replay>` or nothing, `REJOIN_*` refused, nothing
   fetched. This is the engine-app half of "checked on both sides".
4. **Bringing files in.** Contract 2's `engine` flavor fetches nothing. The
   client side of `start_needs` and `files_begin`/`files_commit`/
   `files_finish` (FAF's game files, maps and mods into the app's inbox) is
   not in this branch; with contract 1 the app fetches them itself.
5. **Sim mods.** A replay that needs sim mods plays without them until the
   client brings mods in (item 4).

## Not verified

- Nothing here has run on a device or the emulator yet. The CI job
  "Android - debug APK" compiles the Kotlin and the Android-only Rust and
  keeps the APK as the run's artifact; this machine has no Android NDK.
- The picker against a real device's app list, the recorded certificate
  against the 0.17.1 APK and Draiget's CI APK, and the start screen opening
  over the client.
- That Tauri resolves `app_cache_dir()` to the activity's `cacheDir`, which
  the existing `<cache-path path=".">` in `res/xml/file_paths.xml` shares.
