//! The engine app, an Android port of the game that the player installs and
//! chooses in Settings at their own risk: the client starts replays and
//! offline games in it, through the app's own Kotlin
//! (`gen/android/.../GameAppPlugin.kt`).
//!
//! Everything but the Kotlin call itself is here and built on every
//! platform, so that the desktop build checks it and its tests pin it; only
//! Android has a [`KotlinCalls`] to run it with (`crate::android`). See
//! `docs/notes/android-game-launch.md` for the contract with the game app.
#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use faf_app::ports::game_app::{GameAppLaunch, GameAppPort, GameAppStart};
use faf_ipc::shell::{GameAppCandidate, GameAppState, GameAppStatus};
use serde::{Deserialize, Serialize};

/// Android's `Activity.RESULT_FIRST_USER`: the game app did not start a
/// game, and says why.
const RESULT_FIRST_USER: i64 = 1;

/// How often the game app's status is asked while a start is handed over.
const TAKEOVER_POLL: Duration = Duration::from_millis(500);
/// How long a start may take to be handed over before the client stops
/// waiting for it: the game app copies a replay and checks its files before
/// its game process starts, which takes a second or two.
const TAKEOVER_TIMEOUT: Duration = Duration::from_secs(60);

/// A call into the Kotlin plugin, `GameAppPlugin`: blocking, until it
/// answers, which for `play` is when its game ends.
pub(crate) trait KotlinCalls: Send + Sync + 'static {
    fn call(
        &self,
        command: &'static str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, String>;
}

/// What `GameAppPlugin.status` answers.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RawStatus {
    chosen: bool,
    package_name: String,
    installed: bool,
    label: String,
    /// Signed as it was when the player chose it.
    signer_known: bool,
    version_name: String,
    /// `open`, `refused` or `none`; asked only of an app still signed as it
    /// was when chosen.
    contract: String,
    game_running: bool,
}

/// What `GameAppPlugin.status` answered, as the page shows it.
pub(crate) fn status_from(raw: serde_json::Value) -> Result<GameAppStatus, String> {
    let raw: RawStatus = serde_json::from_value(raw)
        .map_err(|error| format!("the engine app's status could not be read: {error}"))?;
    let state = if !raw.chosen {
        GameAppState::NotChosen
    } else if !raw.installed {
        GameAppState::Missing
    } else if !raw.signer_known {
        GameAppState::SignerChanged
    } else {
        match raw.contract.as_str() {
            "open" => GameAppState::Ready,
            "refused" => GameAppState::RefusesClient,
            _ => GameAppState::NoContract,
        }
    };
    let installed = raw.chosen && raw.installed;
    Ok(GameAppStatus {
        state,
        package_name: if raw.chosen {
            raw.package_name
        } else {
            String::new()
        },
        label: if installed { raw.label } else { String::new() },
        version_name: if installed {
            raw.version_name
        } else {
            String::new()
        },
        game_running: state == GameAppState::Ready && raw.game_running,
    })
}

/// Why `launch` cannot be handed to the engine app as it is now. An offline
/// game is the app's own start screen and needs only the app the player
/// chose; a replay needs the launcher contract and the app's yes.
pub(crate) fn refusal_before_start(
    status: &GameAppStatus,
    launch: &GameAppLaunch,
) -> Option<&'static str> {
    let replay = matches!(launch, GameAppLaunch::Replay(_));
    match status.state {
        GameAppState::NotChosen => {
            Some("no engine app is chosen: choose the one you installed in Settings")
        }
        GameAppState::Missing => Some("the engine app chosen in Settings is no longer installed"),
        GameAppState::SignerChanged => Some(
            "the engine app chosen in Settings is now signed by someone else, so the client \
             does not start it: choose it again in Settings if you trust it",
        ),
        GameAppState::NoContract if replay => {
            Some("the chosen engine app takes no replays from another app")
        }
        GameAppState::RefusesClient if replay => {
            Some("the chosen engine app does not take replays from this client")
        }
        GameAppState::Ready if replay && status.game_running => {
            Some("a game is already running in the engine app")
        }
        GameAppState::NoContract | GameAppState::RefusesClient | GameAppState::Ready => None,
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawEngines {
    apps: Vec<GameAppCandidate>,
}

/// What `GameAppPlugin.engines` answered: the known engine apps first, then
/// the ones with the launcher contract, then the rest by name.
pub(crate) fn candidates_from(raw: serde_json::Value) -> Result<Vec<GameAppCandidate>, String> {
    let raw: RawEngines = serde_json::from_value(raw)
        .map_err(|error| format!("the installed apps could not be read: {error}"))?;
    let mut apps = raw.apps;
    apps.sort_by(|a, b| {
        b.known
            .cmp(&a.known)
            .then(b.contract.cmp(&a.contract))
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
    });
    Ok(apps)
}

/// What `GameAppPlugin.play` takes: one start's extras, and nothing the
/// Android client's scope leaves out. No featured mod (the game app plays
/// `faf` without one), no mods and no rejoin.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlayArgs {
    game_version: Option<i32>,
    map: Option<String>,
    /// The launcher's switches, already checked against the allowlist;
    /// `GameAppPlugin` checks them once more.
    arguments: Vec<String>,
    /// The replay's copy where the client's file provider shares it, which
    /// the game app is granted to read; `None` for an offline game.
    replay_path: Option<String>,
}

/// The extras of `start`, whose replay was handed over as `replay_path`.
pub(crate) fn play_args(start: GameAppStart, replay_path: Option<String>) -> PlayArgs {
    PlayArgs {
        game_version: start.game_version,
        map: start.map,
        arguments: start.arguments,
        replay_path,
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RawEnd {
    result_code: i64,
    failure: Option<String>,
    message: Option<String>,
}

/// How a `play` answered: `Ok` once its game ran (and ended), `Err` with the
/// game app's reason when it refused the start. `RESULT_FIRST_USER` is a
/// refusal even without its code: it never means a game ran.
pub(crate) fn end_from(raw: serde_json::Value) -> Result<(), String> {
    let raw: RawEnd = serde_json::from_value(raw).unwrap_or_default();
    if raw.result_code != RESULT_FIRST_USER {
        return Ok(());
    }
    let failure = raw.failure.unwrap_or_default();
    let message = raw.message.unwrap_or_default();
    Err(match (failure.trim(), message.trim()) {
        ("", "") => "the engine app did not start it".to_owned(),
        (failure, "") => format!("the engine app did not start it ({failure})"),
        ("", message) => format!("the engine app did not start it: {message}"),
        (failure, message) => format!("the engine app did not start it: {message} ({failure})"),
    })
}

/// The engine app as `faf_app` starts replays and offline games in it.
pub(crate) struct GameAppLauncher<C: KotlinCalls> {
    calls: Arc<C>,
    /// Where a replay waits for the game app to read it: a folder of the
    /// app's cache, which its file provider shares (`res/xml/file_paths.xml`).
    replays: PathBuf,
}

impl<C: KotlinCalls> GameAppLauncher<C> {
    pub(crate) fn new(calls: Arc<C>, replays: PathBuf) -> Self {
        Self { calls, replays }
    }

    /// Call `command` off the async runtime: the call blocks until the
    /// Kotlin answers.
    async fn call(
        &self,
        command: &'static str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        call(self.calls.clone(), command, args).await
    }

    pub(crate) async fn status(&self) -> Result<GameAppStatus, String> {
        let raw = self
            .call("status", serde_json::Value::Null)
            .await
            .map_err(|error| format!("could not ask the engine app: {error}"))?;
        status_from(raw)
    }

    /// The installed apps the player can choose as the engine app.
    pub(crate) async fn candidates(&self) -> Result<Vec<GameAppCandidate>, String> {
        let raw = self
            .call("engines", serde_json::Value::Null)
            .await
            .map_err(|error| format!("could not list the installed apps: {error}"))?;
        candidates_from(raw)
    }

    /// Make `package_name` the engine app, as it is signed now.
    pub(crate) async fn choose(&self, package_name: String) -> Result<GameAppStatus, String> {
        let raw = self
            .call("choose", serde_json::json!({ "packageName": package_name }))
            .await
            .map_err(|error| format!("could not choose the engine app: {error}"))?;
        status_from(raw)
    }

    /// Choose no engine app any more.
    pub(crate) async fn forget(&self) -> Result<GameAppStatus, String> {
        let raw = self
            .call("forget", serde_json::Value::Null)
            .await
            .map_err(|error| format!("could not forget the engine app: {error}"))?;
        status_from(raw)
    }

    /// Copy `replay` where the file provider shares it, as the only replay
    /// there: the game app copies it before its game starts, and no start is
    /// handed over while a game runs.
    async fn hand_over(&self, replay: &Path) -> Result<String, String> {
        let folder = self.replays.clone();
        let replay = replay.to_path_buf();
        tokio::task::spawn_blocking(move || hand_over_to(&folder, &replay))
            .await
            .map_err(|_| "the replay's hand-over stopped".to_owned())?
    }

    /// The body of [`GameAppPort::start`].
    ///
    /// An offline game is the engine app's own start screen, where the player
    /// sets the skirmish up: opened, and the client's part is done.
    ///
    /// A replay is the engine app's once its game process runs, which its
    /// status says, or once it answered, which it does at once when it
    /// refuses. Its game's end is not waited for: the answer that brings it
    /// is only logged.
    async fn start_in_game_app(&self, start: GameAppStart) -> Result<(), String> {
        // The port's caller checked it already (`start_checked`); a second
        // look costs nothing and keeps this the last gate in Rust.
        start.check().map_err(|refused| {
            format!("the client does not start this in the engine app: {refused}")
        })?;
        if let Some(refusal) = refusal_before_start(&self.status().await?, &start.launch) {
            return Err(refusal.to_owned());
        }
        let replay_path = match &start.launch {
            GameAppLaunch::Replay(replay) => self.hand_over(replay).await?,
            GameAppLaunch::Offline => {
                return self
                    .call("open", serde_json::Value::Null)
                    .await
                    .map(|_| ())
                    .map_err(|error| format!("could not open the engine app: {error}"));
            }
        };
        let replay_path = Some(replay_path);
        let args = serde_json::to_value(play_args(start, replay_path))
            .map_err(|error| format!("could not write the start: {error}"))?;
        let calls = self.calls.clone();
        let mut answer = tokio::spawn(call(calls, "play", args));
        let deadline = tokio::time::Instant::now() + TAKEOVER_TIMEOUT;
        loop {
            tokio::select! {
                answered = &mut answer => {
                    // Refused, or over before its game was seen running.
                    return match answered {
                        Ok(Ok(raw)) => end_from(raw),
                        Ok(Err(error)) => Err(format!("could not start the engine app: {error}")),
                        Err(_) => Err("the start in the engine app stopped".to_owned()),
                    };
                }
                () = tokio::time::sleep(TAKEOVER_POLL) => {
                    let running = self.status().await.is_ok_and(|status| status.game_running);
                    if running || tokio::time::Instant::now() >= deadline {
                        tokio::spawn(async move {
                            match answer.await {
                                Ok(Ok(raw)) => match end_from(raw) {
                                    Ok(()) => tracing::info!("the engine app's game ended"),
                                    Err(reason) => tracing::warn!(%reason, "the engine app gave a start up"),
                                },
                                Ok(Err(reason)) => tracing::warn!(%reason, "the engine app's start failed"),
                                Err(_) => tracing::warn!("the engine app's start stopped"),
                            }
                        });
                        return Ok(());
                    }
                }
            }
        }
    }
}

/// Copy `replay` into `folder`, emptied first, and answer the copy's path.
fn hand_over_to(folder: &Path, replay: &Path) -> Result<String, String> {
    let _ = std::fs::remove_dir_all(folder);
    std::fs::create_dir_all(folder)
        .map_err(|error| format!("could not make the replay's folder: {error}"))?;
    let copy = folder.join("replay.scfareplay");
    std::fs::copy(replay, &copy)
        .map_err(|error| format!("could not hand the replay over: {error}"))?;
    Ok(copy.to_string_lossy().into_owned())
}

/// [`KotlinCalls::call`] on a thread of the blocking pool.
async fn call<C: KotlinCalls>(
    calls: Arc<C>,
    command: &'static str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || calls.call(command, args))
        .await
        .map_err(|_| format!("the app's {command} stopped"))?
}

/// By hand rather than through `async-trait`, which the shell does not
/// depend on: the signature that macro gives the port's method.
impl<C: KotlinCalls> GameAppPort for GameAppLauncher<C> {
    fn start<'life0, 'async_trait>(
        &'life0 self,
        start: GameAppStart,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(self.start_in_game_app(start))
    }
}

/// The engine app on this device, for Settings and the banner: `None` on
/// the desktop, which has none.
#[tauri::command]
pub(crate) async fn game_app_status(
    app: tauri::AppHandle,
) -> Result<Option<GameAppStatus>, String> {
    #[cfg(target_os = "android")]
    {
        crate::android::launcher(&app)?.status().await.map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// The installed apps the player can choose as the engine app: none on the
/// desktop.
#[tauri::command]
pub(crate) async fn game_app_candidates(
    app: tauri::AppHandle,
) -> Result<Vec<GameAppCandidate>, String> {
    #[cfg(target_os = "android")]
    {
        crate::android::launcher(&app)?.candidates().await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(Vec::new())
    }
}

/// Make `package_name` the engine app. The page has shown the player, before
/// this, that the client cannot vouch for it.
#[tauri::command]
pub(crate) async fn choose_game_app(
    app: tauri::AppHandle,
    package_name: String,
) -> Result<Option<GameAppStatus>, String> {
    #[cfg(target_os = "android")]
    {
        crate::android::launcher(&app)?
            .choose(package_name)
            .await
            .map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, package_name);
        Ok(None)
    }
}

/// Choose no engine app any more.
#[tauri::command]
pub(crate) async fn forget_game_app(
    app: tauri::AppHandle,
) -> Result<Option<GameAppStatus>, String> {
    #[cfg(target_os = "android")]
    {
        crate::android::launcher(&app)?.forget().await.map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    /// A chosen, installed app still signed as when chosen, with `contract`.
    fn chosen(contract: &str) -> serde_json::Value {
        json!({
            "chosen": true, "packageName": "io.example.engine", "installed": true,
            "label": "Engine", "signerKnown": true, "contract": contract,
            "versionName": "0.17.1",
        })
    }

    #[test]
    fn the_status_says_why_an_engine_app_is_not_started() {
        let status = |raw| status_from(raw).unwrap();
        assert_eq!(
            status(json!({ "chosen": false, "packageName": "x", "label": "x" })),
            GameAppStatus {
                state: GameAppState::NotChosen,
                package_name: String::new(),
                label: String::new(),
                version_name: String::new(),
                game_running: false,
            }
        );
        assert_eq!(
            status(json!({ "chosen": true, "packageName": "x", "installed": false })).state,
            GameAppState::Missing
        );
        assert_eq!(
            status(json!({
                "chosen": true, "installed": true, "signerKnown": false, "contract": "open",
            }))
            .state,
            GameAppState::SignerChanged
        );
        assert_eq!(status(chosen("none")).state, GameAppState::NoContract);
        assert_eq!(status(chosen("refused")).state, GameAppState::RefusesClient);
        let mut running = chosen("open");
        running["gameRunning"] = json!(true);
        assert_eq!(
            status(running),
            GameAppStatus {
                state: GameAppState::Ready,
                package_name: "io.example.engine".into(),
                label: "Engine".into(),
                version_name: "0.17.1".into(),
                game_running: true,
            }
        );
    }

    #[test]
    fn an_offline_game_needs_only_the_chosen_app_and_a_replay_needs_its_yes() {
        let offline = GameAppLaunch::Offline;
        let replay = GameAppLaunch::Replay("r.scfareplay".into());
        let refused = |raw, launch: &GameAppLaunch| {
            refusal_before_start(&status_from(raw).unwrap(), launch).is_some()
        };
        for state in ["none", "refused", "open"] {
            assert!(!refused(chosen(state), &offline), "{state}");
        }
        assert!(refused(chosen("none"), &replay));
        assert!(refused(chosen("refused"), &replay));
        assert!(!refused(chosen("open"), &replay));
        let mut running = chosen("open");
        running["gameRunning"] = json!(true);
        assert!(refused(running, &replay));
        for raw in [
            json!({ "chosen": false }),
            json!({ "chosen": true, "installed": false }),
            json!({ "chosen": true, "installed": true, "signerKnown": false }),
        ] {
            assert!(refused(raw.clone(), &offline));
            assert!(refused(raw, &replay));
        }
    }

    #[test]
    fn an_app_signed_otherwise_never_reads_as_running_a_game() {
        let status = status_from(json!({
            "chosen": true, "installed": true, "signerKnown": false, "contract": "open",
            "gameRunning": true,
        }))
        .unwrap();
        assert!(!status.game_running);
    }

    #[test]
    fn the_known_engine_apps_come_first() {
        let app = |name: &str, contract, known| {
            json!({
                "packageName": name, "label": name, "versionName": "1",
                "contract": contract, "known": known,
            })
        };
        let apps = candidates_from(json!({ "apps": [
            app("b.browser", false, false),
            app("a.engine", true, false),
            app("dev.draiget.scfare", false, true),
            app("A.calendar", false, false),
        ] }))
        .unwrap();
        let names: Vec<_> = apps.iter().map(|app| app.package_name.as_str()).collect();
        assert_eq!(
            names,
            ["dev.draiget.scfare", "a.engine", "A.calendar", "b.browser"]
        );
    }

    #[test]
    fn a_refusal_is_a_failure_with_the_game_app_s_words() {
        assert_eq!(end_from(json!({ "resultCode": 0 })), Ok(()));
        assert_eq!(end_from(json!({ "resultCode": -1 })), Ok(()));
        assert_eq!(
            end_from(json!({
                "resultCode": 1, "failure": "NO_MAP", "message": "FAF's map vault has no scmp_999",
            })),
            Err("the engine app did not start it: FAF's map vault has no scmp_999 (NO_MAP)".into())
        );
        assert_eq!(
            end_from(json!({ "resultCode": 1 })),
            Err("the engine app did not start it".into())
        );
    }

    #[test]
    fn the_extras_carry_no_featured_mod_mods_or_rejoin() {
        let start = GameAppStart::replay("r.scfareplay".into(), Some(3841), Some("SCMP_009"));
        let args =
            serde_json::to_value(play_args(start, Some("/cache/r.scfareplay".into()))).unwrap();
        assert_eq!(
            args,
            json!({
                "gameVersion": 3841,
                "map": "scmp_009",
                "arguments": [],
                "replayPath": "/cache/r.scfareplay",
            })
        );
    }

    /// A Kotlin side that answers `status` with `status` and records `open`
    /// and `play`.
    struct FakeKotlin {
        status: serde_json::Value,
        calls: Mutex<Vec<(&'static str, serde_json::Value)>>,
    }

    impl FakeKotlin {
        fn new(status: serde_json::Value) -> Arc<Self> {
            Arc::new(Self {
                status,
                calls: Mutex::default(),
            })
        }

        fn starts(&self) -> Vec<(&'static str, serde_json::Value)> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl KotlinCalls for FakeKotlin {
        fn call(
            &self,
            command: &'static str,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            match command {
                "status" => Ok(self.status.clone()),
                "open" => {
                    self.calls.lock().unwrap().push((command, args));
                    Ok(json!({ "resultCode": -1 }))
                }
                "play" => {
                    self.calls.lock().unwrap().push((command, args));
                    Ok(json!({ "resultCode": 1, "failure": "NO_SCFA" }))
                }
                other => Err(format!("no command {other}")),
            }
        }
    }

    fn launcher(kotlin: &Arc<FakeKotlin>) -> GameAppLauncher<FakeKotlin> {
        GameAppLauncher::new(kotlin.clone(), std::env::temp_dir().join("unused"))
    }

    #[tokio::test]
    async fn nothing_is_started_in_an_app_signed_otherwise_than_when_chosen() {
        let kotlin = FakeKotlin::new(json!({
            "chosen": true, "installed": true, "signerKnown": false, "contract": "open",
        }));
        assert!(launcher(&kotlin)
            .start(GameAppStart::offline())
            .await
            .is_err());
        assert!(kotlin.starts().is_empty());
    }

    #[tokio::test]
    async fn a_lobby_switch_is_refused_before_the_kotlin_is_asked() {
        let kotlin = FakeKotlin::new(chosen("open"));
        let mut start = GameAppStart::offline();
        start.arguments = vec!["/hostgame".into(), "udp".into()];
        assert!(launcher(&kotlin).start(start).await.is_err());
        assert!(kotlin.starts().is_empty());
    }

    #[tokio::test]
    async fn an_offline_game_opens_the_app_without_the_contract() {
        let kotlin = FakeKotlin::new(chosen("none"));
        assert_eq!(
            launcher(&kotlin).start(GameAppStart::offline()).await,
            Ok(())
        );
        assert_eq!(kotlin.starts(), [("open", serde_json::Value::Null)]);
    }

    #[tokio::test]
    async fn the_engine_app_s_refusal_comes_back_as_the_replay_s_failure() {
        let kotlin = FakeKotlin::new(chosen("open"));
        let replay =
            std::env::temp_dir().join(format!("engine-app-test-{}.scfareplay", std::process::id()));
        std::fs::write(&replay, b"replay").unwrap();
        let folder = std::env::temp_dir().join(format!("engine-app-test-{}", std::process::id()));
        let launcher = GameAppLauncher::new(kotlin.clone(), folder.clone());
        let started = launcher
            .start(GameAppStart::replay(replay.clone(), Some(3841), None))
            .await;
        let _ = std::fs::remove_file(&replay);
        let _ = std::fs::remove_dir_all(&folder);
        assert_eq!(
            started,
            Err("the engine app did not start it (NO_SCFA)".into())
        );
        let starts = kotlin.starts();
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0].0, "play");
        assert_eq!(starts[0].1["gameVersion"], json!(3841));
    }
}
