//! FAF's game app, the Android port of the game: the client finds it and
//! starts replays and offline games in it, through the app's own Kotlin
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
use faf_ipc::shell::{GameAppState, GameAppStatus};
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
    installed: bool,
    /// Signed by one of the certificates the Kotlin pins.
    signer_known: bool,
    version_name: String,
    /// `open`, `refused` or `none`; asked only of a game app whose signer is
    /// known.
    contract: String,
    game_running: bool,
}

/// What `GameAppPlugin.status` answered, as the page shows it.
pub(crate) fn status_from(raw: serde_json::Value) -> Result<GameAppStatus, String> {
    let raw: RawStatus = serde_json::from_value(raw)
        .map_err(|error| format!("the game app's status could not be read: {error}"))?;
    let state = if !raw.installed {
        GameAppState::Missing
    } else if !raw.signer_known {
        GameAppState::UnknownSigner
    } else {
        match raw.contract.as_str() {
            "open" => GameAppState::Ready,
            "refused" => GameAppState::RefusesClient,
            _ => GameAppState::NoContract,
        }
    };
    Ok(GameAppStatus {
        state,
        version_name: if raw.installed {
            raw.version_name
        } else {
            String::new()
        },
        game_running: state == GameAppState::Ready && raw.game_running,
    })
}

/// Why a start cannot be handed to the game app as it is now.
pub(crate) fn refusal_before_start(status: &GameAppStatus) -> Option<&'static str> {
    match status.state {
        GameAppState::Missing => Some("FAF's game app is not installed"),
        GameAppState::UnknownSigner => Some(
            "the app installed under the game app's name is not signed by the game app's \
             publisher, so the client does not start it",
        ),
        GameAppState::NoContract => {
            Some("FAF's game app is too old to start games from the client")
        }
        GameAppState::RefusesClient => Some("FAF's game app does not accept this client"),
        GameAppState::Ready if status.game_running => {
            Some("a game is already running in FAF's game app")
        }
        GameAppState::Ready => None,
    }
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
        ("", "") => "FAF's game app did not start it".to_owned(),
        (failure, "") => format!("FAF's game app did not start it ({failure})"),
        ("", message) => format!("FAF's game app did not start it: {message}"),
        (failure, message) => format!("FAF's game app did not start it: {message} ({failure})"),
    })
}

/// The game app as `faf_app` starts replays and offline games in it.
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
            .map_err(|error| format!("could not ask FAF's game app: {error}"))?;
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
    /// The start is the game app's once its game process runs, which its
    /// status says, or once it answered, which it does at once when it
    /// refuses. Its game's end is not waited for: the answer that brings it
    /// is only logged.
    async fn start_in_game_app(&self, start: GameAppStart) -> Result<(), String> {
        // The port's caller checked it already (`start_checked`); a second
        // look costs nothing and keeps this the last gate in Rust.
        start.check().map_err(|refused| {
            format!("the client does not start this in the game app: {refused}")
        })?;
        if let Some(refusal) = refusal_before_start(&self.status().await?) {
            return Err(refusal.to_owned());
        }
        let replay_path = match &start.launch {
            GameAppLaunch::Replay(replay) => Some(self.hand_over(replay).await?),
            GameAppLaunch::Offline => None,
        };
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
                        Ok(Err(error)) => Err(format!("could not start FAF's game app: {error}")),
                        Err(_) => Err("the start in FAF's game app stopped".to_owned()),
                    };
                }
                () = tokio::time::sleep(TAKEOVER_POLL) => {
                    let running = self.status().await.is_ok_and(|status| status.game_running);
                    if running || tokio::time::Instant::now() >= deadline {
                        tokio::spawn(async move {
                            match answer.await {
                                Ok(Ok(raw)) => match end_from(raw) {
                                    Ok(()) => tracing::info!("the game app's game ended"),
                                    Err(reason) => tracing::warn!(%reason, "the game app gave a start up"),
                                },
                                Ok(Err(reason)) => tracing::warn!(%reason, "the game app's start failed"),
                                Err(_) => tracing::warn!("the game app's start stopped"),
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

/// FAF's game app on this device, for Settings and the banner: `None` on
/// the desktop, which has none.
#[tauri::command]
pub(crate) async fn game_app_status(
    app: tauri::AppHandle,
) -> Result<Option<GameAppStatus>, String> {
    #[cfg(target_os = "android")]
    {
        crate::android::game_app_status(&app).await.map(Some)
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

    #[test]
    fn the_status_says_why_a_game_app_is_not_started() {
        let status = |raw| status_from(raw).unwrap();
        assert_eq!(
            status(json!({ "installed": false })).state,
            GameAppState::Missing
        );
        assert_eq!(
            status(json!({ "installed": true, "signerKnown": false, "contract": "open" })).state,
            GameAppState::UnknownSigner
        );
        assert_eq!(
            status(json!({ "installed": true, "signerKnown": true, "contract": "none" })).state,
            GameAppState::NoContract
        );
        assert_eq!(
            status(json!({ "installed": true, "signerKnown": true, "contract": "refused" })).state,
            GameAppState::RefusesClient
        );
        let ready = status(json!({
            "installed": true, "signerKnown": true, "contract": "open",
            "versionName": "0.17.1", "gameRunning": true,
        }));
        assert_eq!(
            ready,
            GameAppStatus {
                state: GameAppState::Ready,
                version_name: "0.17.1".into(),
                game_running: true,
            }
        );
        assert_eq!(
            refusal_before_start(&ready),
            Some("a game is already running in FAF's game app")
        );
    }

    #[test]
    fn an_app_of_an_unknown_signer_never_reads_as_running_a_game() {
        let status = status_from(json!({
            "installed": true, "signerKnown": false, "contract": "open", "gameRunning": true,
        }))
        .unwrap();
        assert!(!status.game_running);
        assert!(refusal_before_start(&status).is_some());
    }

    #[test]
    fn a_refusal_is_a_failure_with_the_game_app_s_words() {
        assert_eq!(end_from(json!({ "resultCode": 0 })), Ok(()));
        assert_eq!(end_from(json!({ "resultCode": -1 })), Ok(()));
        assert_eq!(
            end_from(json!({
                "resultCode": 1, "failure": "NO_MAP", "message": "FAF's map vault has no scmp_999",
            })),
            Err("FAF's game app did not start it: FAF's map vault has no scmp_999 (NO_MAP)".into())
        );
        assert_eq!(
            end_from(json!({ "resultCode": 1 })),
            Err("FAF's game app did not start it".into())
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

    /// A Kotlin side that answers `status` with `status` and records `play`.
    struct FakeKotlin {
        status: serde_json::Value,
        plays: Mutex<Vec<serde_json::Value>>,
    }

    impl KotlinCalls for FakeKotlin {
        fn call(
            &self,
            command: &'static str,
            args: serde_json::Value,
        ) -> Result<serde_json::Value, String> {
            match command {
                "status" => Ok(self.status.clone()),
                "play" => {
                    self.plays.lock().unwrap().push(args);
                    Ok(json!({ "resultCode": 1, "failure": "NO_SCFA" }))
                }
                other => Err(format!("no command {other}")),
            }
        }
    }

    #[tokio::test]
    async fn nothing_is_played_in_an_app_of_an_unknown_signer() {
        let kotlin = Arc::new(FakeKotlin {
            status: json!({ "installed": true, "signerKnown": false, "contract": "open" }),
            plays: Mutex::default(),
        });
        let launcher = GameAppLauncher::new(kotlin.clone(), std::env::temp_dir().join("unused"));
        assert!(launcher.start(GameAppStart::offline()).await.is_err());
        assert!(kotlin.plays.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_lobby_switch_is_refused_before_the_kotlin_is_asked() {
        let kotlin = Arc::new(FakeKotlin {
            status: json!({ "installed": true, "signerKnown": true, "contract": "open" }),
            plays: Mutex::default(),
        });
        let launcher = GameAppLauncher::new(kotlin.clone(), std::env::temp_dir().join("unused"));
        let mut start = GameAppStart::offline();
        start.arguments = vec!["/hostgame".into(), "udp".into()];
        assert!(launcher.start(start).await.is_err());
        assert!(kotlin.plays.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_game_app_s_refusal_comes_back_as_the_launch_s_failure() {
        let kotlin = Arc::new(FakeKotlin {
            status: json!({ "installed": true, "signerKnown": true, "contract": "open" }),
            plays: Mutex::default(),
        });
        let launcher = GameAppLauncher::new(kotlin.clone(), std::env::temp_dir().join("unused"));
        assert_eq!(
            launcher.start(GameAppStart::offline()).await,
            Err("FAF's game app did not start it (NO_SCFA)".into())
        );
        assert_eq!(
            kotlin.plays.lock().unwrap().as_slice(),
            [json!({ "gameVersion": null, "map": null, "arguments": [], "replayPath": null })]
        );
    }
}
