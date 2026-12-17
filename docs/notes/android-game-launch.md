# Starting the game on Android

How the Android build of this client starts Supreme Commander: Forged
Alliance, and what it may start. Written for the follow-up to #784 that the
maintainer's review of 2026-11-24 set out: replays and offline games against
the AI only, the game app installed by the player, the client finding it by
package name and signing certificate.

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

## Which app is "the game app"

There are two Android builds of the game today, and only one of them can be
started from another app.

| | Upstream scfa-re (`Draiget/scfa-re#646`) | M3RT1N99's game app |
|---|---|---|
| Application id | `dev.draiget.scfare` | `io.github.m3rt1n99.fafre` |
| Signed by | the build machine's debug key (CI artifact); release signing is still the owner's open question | M3RT1N99's own key, SHA-256 `d6fc846e55052b8ac69985e5b0692a7a5756f9410533f2d0f3dbf6bfc7d3fe4a`, the same for every release from 0.12.0 to 0.17.1 |
| Started from another app | No. `SetupActivity` is the launcher entry and `GameActivity` is not exported; there is no launch action and no status provider | Yes, through the launcher contract below |
| Where it is published | CI artifacts of pull requests, kept a week | GitHub pre-releases of a personal fork |

So the client can only be built against M3RT1N99's game app for now, and it
pins that app's package name and certificate. Both are placeholders for an
official faf-re Android build: when faf-re publishes one, its application id
and its release certificate replace them in `GameAppPlugin.kt` and in the
manifest's `<queries>`. Pinning a personal key in a released client is a
maintainer decision, which the pull request asks for explicitly.

## The launcher contract (game app side)

From the game app's `android/README.md`. "Contract 1" is what 0.17.1 ships;
"contract 2" is written down ahead of its code and adds an `engine` flavor.

- **Who may start it.** `Callers.ALLOWED` in the game app lists the SHA-256 of
  each certificate whose apps may start games, read its status and ask for a
  token. Today it holds M3RT1N99's debug key only. Android 9 and later check
  with `PackageManager.hasSigningCertificate(..., CERT_INPUT_SHA256)`, which
  knows a rotated key's past and gives a package of several signers none of
  theirs.
- **Visibility.** The client declares
  `<queries><package android:name="io.github.m3rt1n99.fafre" /></queries>`;
  without it Android 11 and later hide the game app's provider and
  activities.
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

- **Detection** (`GameAppPlugin.status`): the package is installed; it is
  signed by one of the pinned certificates (`hasSigningCertificate` on
  Android 9+, one signer's SHA-256 before it); it has the status provider
  (else "too old"); the provider answers this client (else "refuses this
  client"). An app of the right name and another signer is reported as such
  and is never asked anything or started. Settings, Paths shows the result
  in place of the two executable paths, and a banner says what stands in the
  way until the game app is ready.
- **Launch** (`faf_app::ports::game_app`): a start is a `GameAppLaunch`,
  either `Replay(path)` or `Offline`, with the replay's game version and map.
  Its switches pass `check_arguments`, an allowlist with one entry, `/replay`
  with a loopback live-replay URL, the `engine` start's set. `/gpgnet`,
  `/hostgame`, `/joingame`, `/savereplay`, `/nativenet`, `/rejoin` and the
  rest are refused, in any case, before the start leaves Rust; the Kotlin
  checks the same once more before the intent is built. No screen sends a
  switch today: live replays stay out of the Android client while the list
  of running games comes from the lobby.
- **Watch** (local, vault and "open replay"): `ReplayPlayback` decodes the
  replay to `.scfareplay` as on the desktop, then, where the game app is
  registered, hands it over instead of staging an install. Only replays of
  the `faf` featured mod; a replay's sim mods are left out, with a warning.
  The shell copies the replay into `cache/game-app-replay/`, which the
  client's `FileProvider` shares, and the intent grants read access to that
  one URI.
- **Play offline** (sign-in screen and the profile menu): skips the desktop
  install check and the updater, and starts the game app's offline start.
  A lesson or tutorial that names a map is refused with a reason.
  Games against the AI on Android are offline games in the engine alone:
  the player sets up the skirmish in FAF's own menu. A game hosted online
  with AI opponents and no other player (how most AI games are played on
  the desktop) is not offered on Android and is not to be built; the
  maintainer decided so on 2026-12-17. Hosting stays compiled out with the
  rest of the lobby.
- **Handover**: the client polls the game app's status every 0.5 s until
  `game_running` is 1 (the start is the game app's), or the game app answers
  (a refusal, shown to the player with its message and code), for at most
  60 s. The game's end is only logged: Android lets no app end another app's
  activity, and nothing in the client waits for it.

The lobby gate of #784 is untouched: nothing here is behind a setting, and no
type in this path can carry a lobby switch.

## What the game app still has to do

1. **Trust the client.** Add the FAF client's release certificate to
   `Callers.ALLOWED`. The maintainers create and hold that key (#784); its
   SHA-256 is published once it exists. Until then only a client built with
   M3RT1N99's debug key passes `CALLER`, and a client from this repository's
   release job is refused with `contract = refused`.
2. **Ship the `engine` start (contract 2)** and apply it to callers signed
   with the FAF client's certificate: `LAUNCHER_ARGUMENTS` limited to
   `/replay <loopback live replay>` or nothing, `REJOIN_*` refused, nothing
   fetched. This is the game-app half of "checked on both sides".
3. **An official build.** A faf-re (FAForever or Draiget) Android release
   with a stable application id and release certificate, and the launcher
   contract upstream (`#646` has none yet). The client then pins that id and
   certificate instead of M3RT1N99's, and may later offer installing it,
   pinned by SHA-256 (the review's condition).
4. **Bringing files in.** Contract 2's `engine` flavor fetches nothing. The
   client side of `start_needs` and `files_begin`/`files_commit`/
   `files_finish` (FAF's game files, maps and mods into the game app's inbox)
   is not in this branch; with contract 1 the game app fetches them itself.
5. **Sim mods.** A replay that needs sim mods plays without them until the
   client brings mods in (item 4).

## Not verified

- Nothing in this branch has run on a device or the emulator: this machine
  has no Android NDK or Rust Android target, so `src-tauri/src/android.rs`
  and `GameAppPlugin.kt` are compiled by nobody yet. The logic they call
  (`src-tauri/src/game_app.rs`, `faf_app::ports::game_app`) builds and is
  covered by tests on the desktop.
- `hasSigningCertificate` against the 0.17.1 APK's certificate.
- That Tauri resolves `app_cache_dir()` to the activity's `cacheDir`, which
  the existing `<cache-path path=".">` in `res/xml/file_paths.xml` shares.
