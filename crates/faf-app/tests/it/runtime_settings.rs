//! Startup settings are applied through the service boundary, not by the shell.
//!
//! This guards the ownership seam removed from `src-tauri`: loading persisted
//! settings must reconfigure the process port before startup can continue.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use faf_app::infra::fake_ports;
use faf_app::ports::{
    DiscoveredInstallPaths, GameLaunchParams, InstallPresence, PathsPort, ProcessPort,
    ReplayPlaybackPort, SettingsPort,
};
use faf_app::Ports;
use faf_domain::state::settings::GamePreferencesPatch;
use faf_domain::state::{
    LiveReplayTarget, ModsEvent, PathPreferences, ResolvedPaths, SettingsCommand, SettingsState,
};
use faf_domain::AppEvent;

use crate::support;

/// Records only what this file asserts on: which install the replay preparation
/// steps were pointed at. Everything else is unreachable here.
struct RecordingReplay {
    install_dirs: Arc<Mutex<Vec<Option<PathBuf>>>>,
}

#[async_trait]
impl ReplayPlaybackPort for RecordingReplay {
    async fn watch_live(
        &self,
        _target: LiveReplayTarget,
        _player: String,
    ) -> Result<Option<String>, String> {
        unreachable!()
    }
    async fn play_file(&self, _path: PathBuf) -> Result<Option<String>, String> {
        unreachable!()
    }
    async fn watch_vault(&self, _uid: i32) -> Result<Option<String>, String> {
        unreachable!()
    }

    fn set_install_dir(&self, dir: Option<PathBuf>) {
        self.install_dirs.lock().unwrap().push(dir);
    }
}
struct StoredSettings(SettingsState);

#[async_trait]
impl SettingsPort for StoredSettings {
    async fn load(&self) -> Option<SettingsState> {
        Some(self.0.clone())
    }

    async fn save(&self, _settings: &SettingsState) -> Result<(), String> {
        Ok(())
    }
}

struct RecordingSettings {
    loaded: SettingsState,
    saved: Arc<Mutex<Vec<SettingsState>>>,
}

#[async_trait]
impl SettingsPort for RecordingSettings {
    async fn load(&self) -> Option<SettingsState> {
        Some(self.loaded.clone())
    }

    async fn save(&self, settings: &SettingsState) -> Result<(), String> {
        self.saved.lock().unwrap().push(settings.clone());
        Ok(())
    }
}

#[derive(Default)]
struct RecordingProcess {
    paths: Arc<Mutex<Vec<(String, String)>>>,
    discovered: DiscoveredInstallPaths,
    defaults: DiscoveredInstallPaths,
}

#[async_trait]
impl ProcessPort for RecordingProcess {
    fn supports_live_launch(&self) -> bool {
        false
    }

    async fn launch_game(&self, _params: GameLaunchParams) -> Result<(), String> {
        Err("not used in this test".into())
    }

    async fn launch_offline(&self, _featured_mod: String, _map: String) -> Result<(), String> {
        Err("not used in this test".into())
    }

    async fn launch_replay(&self, _args: Vec<String>) -> Result<(), String> {
        Err("not used in this test".into())
    }

    fn kill(&self) {}

    fn set_paths(&self, game_path: String, replay_game_path: String) {
        self.paths
            .lock()
            .unwrap()
            .push((game_path, replay_game_path));
    }

    fn set_additional_arguments(&self, _arguments: Vec<String>) {}

    fn game_install_dir(&self) -> Option<PathBuf> {
        None
    }

    /// Same derivation as the real process port: two directories up from the
    /// executable (…/replaydata/bin/FA.exe → …/replaydata).
    fn replay_install_dir(&self) -> Option<PathBuf> {
        let (_, replay) = self.paths.lock().unwrap().last()?.clone();
        PathBuf::from(replay).parent()?.parent().map(PathBuf::from)
    }

    fn installs_present(&self) -> InstallPresence {
        InstallPresence::default()
    }

    fn install_path_is_present(&self, path: &str) -> bool {
        path.starts_with("configured-")
    }

    fn discover_install_paths(&self) -> DiscoveredInstallPaths {
        self.discovered.clone()
    }

    fn default_install_paths(&self) -> DiscoveredInstallPaths {
        self.defaults.clone()
    }

    /// The real port probes for `gamedata/lua.scd` beside the executable's
    /// `bin`; a Steam library path stands in for that here.
    fn is_original_game_install(&self, path: &str) -> bool {
        path.contains("/steamapps/common/")
    }

    /// The real port compares against the running executable.
    fn is_this_client(&self, path: &str) -> bool {
        path.ends_with("/FAForever Client.exe")
    }

    /// Same derivation as the real process port: `replaydata/bin` beside the
    /// live install's `bin`.
    fn replay_path_beside_game(&self, game_path: &str) -> Option<String> {
        let root = PathBuf::from(game_path).parent()?.parent()?.to_path_buf();
        Some(
            root.join("replaydata")
                .join("bin")
                .join("ForgedAlliance.exe")
                .to_string_lossy()
                .into_owned(),
        )
    }
}

#[tokio::test]
async fn loading_settings_reconfigures_process_paths_before_settling() {
    let paths = Arc::new(Mutex::new(Vec::new()));
    let settings = SettingsState {
        game_path: "configured-game.exe".into(),
        replay_game_path: "configured-replay.exe".into(),
        ..SettingsState::default()
    };

    let ports = Ports {
        settings: Arc::new(StoredSettings(settings)),
        process: Arc::new(RecordingProcess {
            paths: paths.clone(),
            discovered: DiscoveredInstallPaths {
                game: Some("other-client-game.exe".into()),
                replay: Some("other-client-replay.exe".into()),
            },
            ..RecordingProcess::default()
        }),
        ..fake_ports()
    };
    let app = support::start(ports);

    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();

    assert_eq!(
        *paths.lock().unwrap(),
        vec![("configured-game.exe".into(), "configured-replay.exe".into())]
    );
    assert_eq!(app.snapshot().settings.game_path, "configured-game.exe");
    assert_eq!(
        app.snapshot().settings.replay_game_path,
        "configured-replay.exe"
    );
}

/// The replay preparation steps (engine version match, map staging) run against
/// whatever directory the replay port was last told about. That used to be
/// derived from `FAF_REPLAY_GAME_PATH` once at startup, so choosing the install
/// in Settings, the only way the UI offers, left it unset: every preparation
/// step was skipped and FA opened a replay it could not load, landing the user
/// on the main menu with no error reported anywhere.
#[tokio::test]
async fn loading_settings_points_replay_preparation_at_the_configured_install() {
    let install_dirs = Arc::new(Mutex::new(Vec::new()));
    let ports = Ports {
        settings: Arc::new(StoredSettings(SettingsState {
            game_path: "C:/faf/bin/ForgedAlliance.exe".into(),
            replay_game_path: "C:/faf/replaydata/bin/ForgedAlliance.exe".into(),
            ..SettingsState::default()
        })),
        process: Arc::new(RecordingProcess {
            paths: Arc::new(Mutex::new(Vec::new())),
            ..RecordingProcess::default()
        }),
        replay_playback: Arc::new(RecordingReplay {
            install_dirs: install_dirs.clone(),
        }),
        ..fake_ports()
    };
    let app = support::start(ports);

    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();

    assert_eq!(
        *install_dirs.lock().unwrap(),
        vec![Some(PathBuf::from("C:/faf/replaydata"))],
        "the replay updater must target the install Settings configured"
    );
}

/// Issue #267: "there is no replay.exe in the FAForever folder and putting the
/// game exe in works".
///
/// It did not want a second file to go and find. A replay install is the
/// `replaydata` half of the same FAF install, and the only reason the field
/// ever looked empty is that nothing had derived it. Nothing is discovered here
/// and no default is offered: the path comes from the live install alone.
#[tokio::test]
async fn an_unset_replay_install_is_derived_from_the_live_one() {
    let ports = Ports {
        settings: Arc::new(StoredSettings(SettingsState {
            game_path: "configured-D:/faf-data/bin/ForgedAlliance.exe".into(),
            replay_game_path: String::new(),
            ..SettingsState::default()
        })),
        process: Arc::new(RecordingProcess::default()),
        ..fake_ports()
    };
    let app = support::start(ports);

    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();

    let expected = PathBuf::from("configured-D:/faf-data")
        .join("replaydata")
        .join("bin")
        .join("ForgedAlliance.exe");
    assert_eq!(
        PathBuf::from(app.snapshot().settings.replay_game_path),
        expected
    );
}

#[tokio::test]
async fn loading_imports_and_persists_discovered_reference_client_installs() {
    let paths = Arc::new(Mutex::new(Vec::new()));
    let saved = Arc::new(Mutex::new(Vec::new()));
    let ports = Ports {
        settings: Arc::new(RecordingSettings {
            loaded: SettingsState::default(),
            saved: saved.clone(),
        }),
        process: Arc::new(RecordingProcess {
            paths: paths.clone(),
            discovered: DiscoveredInstallPaths {
                game: Some("java-managed-game.exe".into()),
                replay: Some("python-managed-replay.exe".into()),
            },
            ..RecordingProcess::default()
        }),
        ..fake_ports()
    };
    let app = support::start(ports);

    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();

    let snapshot = app.snapshot();
    assert_eq!(snapshot.settings.game_path, "java-managed-game.exe");
    assert_eq!(
        snapshot.settings.replay_game_path,
        "python-managed-replay.exe"
    );
    assert_eq!(
        *paths.lock().unwrap(),
        vec![(
            "java-managed-game.exe".into(),
            "python-managed-replay.exe".into()
        )]
    );
    let persisted = saved.lock().unwrap();
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].game_path, "java-managed-game.exe");
}

/// Records the directory overrides handed to the path resolver, which is how
/// the game updater hears of anything configured in Settings.
struct RecordingPaths {
    overrides: Arc<Mutex<Vec<PathPreferences>>>,
}

impl PathsPort for RecordingPaths {
    fn set_overrides(&self, preferences: PathPreferences) {
        self.overrides.lock().unwrap().push(preferences);
    }

    fn resolved(&self) -> ResolvedPaths {
        ResolvedPaths::default()
    }
}

/// Issue #474. A new player has Steam's Forged Alliance and nothing else, so
/// its executable is the one they pick. The client answers with its own copy,
/// since it never writes into Steam's, and used to forget the pick on the
/// spot: the updater then had to find the original again by guessing, which
/// misses every Steam library outside Program Files, and the first game
/// stopped at "BugSplat.dll is missing".
#[tokio::test]
async fn picking_the_original_game_remembers_it_for_the_updater() {
    const MANAGED: &str = "C:/ProgramData/FAForever/bin/ForgedAlliance.exe";
    const ORIGINAL: &str = "D:/SteamLibrary/steamapps/common/Supreme Commander Forged Alliance";
    let saved = Arc::new(Mutex::new(Vec::new()));
    let overrides = Arc::new(Mutex::new(Vec::new()));
    let ports = Ports {
        settings: Arc::new(RecordingSettings {
            loaded: SettingsState::default(),
            saved: saved.clone(),
        }),
        process: Arc::new(RecordingProcess {
            defaults: DiscoveredInstallPaths {
                game: Some(MANAGED.into()),
                replay: None,
            },
            ..RecordingProcess::default()
        }),
        paths: Arc::new(RecordingPaths {
            overrides: overrides.clone(),
        }),
        ..fake_ports()
    };
    let app = support::start(ports);
    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();

    app.dispatch_and_wait(
        SettingsCommand::SetGamePath {
            path: format!("{ORIGINAL}/bin/SupremeCommander.exe"),
        }
        .into(),
    )
    .await
    .unwrap();

    let settings = app.snapshot().settings;
    assert_eq!(settings.game_path, MANAGED, "FAF still plays its own copy");
    assert_eq!(settings.paths.original_game_dir, ORIGINAL);
    assert_eq!(
        saved
            .lock()
            .unwrap()
            .last()
            .map(|saved| saved.paths.original_game_dir.clone()),
        Some(ORIGINAL.to_string()),
        "remembered across a restart"
    );
    assert_eq!(
        overrides
            .lock()
            .unwrap()
            .last()
            .map(|paths| paths.original_game_dir.clone()),
        Some(ORIGINAL.to_string()),
        "and handed to the updater now, not at the next start"
    );
}

/// Picking the client itself as the game started a second client that opened
/// the game's replay address as a file and exited (#860): refused, with the
/// reason, and the old path kept.
#[tokio::test]
async fn picking_the_client_itself_as_the_game_is_refused() {
    const MANAGED: &str = "C:/ProgramData/FAForever/bin/ForgedAlliance.exe";
    const CLIENT: &str = "C:/Program Files/FAForever Client/FAForever Client.exe";
    let saved = Arc::new(Mutex::new(Vec::new()));
    let ports = Ports {
        settings: Arc::new(RecordingSettings {
            loaded: SettingsState {
                game_path: MANAGED.into(),
                ..SettingsState::default()
            },
            saved: saved.clone(),
        }),
        process: Arc::new(RecordingProcess::default()),
        ..fake_ports()
    };
    let app = support::start(ports);
    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();
    let before = app.snapshot().settings.game_path;
    let announced = app.snapshot().notifications.items.len();

    app.dispatch_and_wait(
        SettingsCommand::SetGamePath {
            path: CLIENT.into(),
        }
        .into(),
    )
    .await
    .unwrap();

    let snapshot = app.snapshot();
    assert_eq!(snapshot.settings.game_path, before, "the old path stays");
    assert!(
        saved
            .lock()
            .unwrap()
            .iter()
            .all(|saved| saved.game_path != CLIENT),
        "never saved"
    );
    assert_eq!(
        snapshot.notifications.items.len(),
        announced + 1,
        "and the player is told why"
    );
}

#[derive(Default)]
struct PrefsTrackingPaths {
    launch_arguments: Mutex<Vec<String>>,
}

impl PathsPort for PrefsTrackingPaths {
    fn set_overrides(&self, _preferences: PathPreferences) {}

    fn set_launch_arguments(&self, arguments: &[String]) {
        *self.launch_arguments.lock().unwrap() = arguments.to_vec();
    }

    fn resolved(&self) -> ResolvedPaths {
        let arguments = self.launch_arguments.lock().unwrap();
        let prefs = arguments
            .iter()
            .position(|arg| arg.eq_ignore_ascii_case("/prefs"))
            .and_then(|i| arguments.get(i + 1))
            .cloned()
            .unwrap_or_else(|| "Game.prefs".into());
        ResolvedPaths {
            game_prefs_path: prefs,
            ..ResolvedPaths::default()
        }
    }
}

#[tokio::test]
async fn changing_prefs_launch_argument_updates_resolved_path_and_reloads_installed_mods() {
    let ports = Ports {
        settings: Arc::new(StoredSettings(SettingsState::default())),
        process: Arc::new(RecordingProcess::default()),
        paths: Arc::new(PrefsTrackingPaths::default()),
        ..fake_ports()
    };
    let app = support::start(ports);
    let mut events = app.subscribe();
    let mut mod_reloads = || {
        let mut count = 0;
        while let Ok(event) = events.try_recv() {
            if matches!(event, AppEvent::Mods(ModsEvent::InstalledLoading)) {
                count += 1;
            }
        }
        count
    };
    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();
    assert_eq!(
        app.snapshot().install.resolved.game_prefs_path,
        "Game.prefs"
    );
    assert_eq!(mod_reloads(), 0);

    // Unrelated argument edits do not change game.prefs or reload installed mods.
    app.dispatch_and_wait(
        SettingsCommand::PatchGame {
            patch: Box::new(GamePreferencesPatch {
                additional_arguments: Some(vec!["/windowed".into()]),
                ..GamePreferencesPatch::default()
            }),
        }
        .into(),
    )
    .await
    .unwrap();
    assert_eq!(
        app.snapshot().install.resolved.game_prefs_path,
        "Game.prefs"
    );
    assert_eq!(mod_reloads(), 0);

    // Adding `/prefs` updates the resolved path and reloads installed mods.
    app.dispatch_and_wait(
        SettingsCommand::PatchGame {
            patch: Box::new(GamePreferencesPatch {
                additional_arguments: Some(vec!["/prefs".into(), "Other.prefs".into()]),
                ..GamePreferencesPatch::default()
            }),
        }
        .into(),
    )
    .await
    .unwrap();
    assert_eq!(
        app.snapshot().install.resolved.game_prefs_path,
        "Other.prefs"
    );
    assert_eq!(mod_reloads(), 1);
}

#[tokio::test]
async fn loading_settings_with_prefs_launch_argument_resolves_that_file() {
    let mut settings = SettingsState::default();
    settings.game.additional_arguments = vec!["/prefs".into(), "Other.prefs".into()];
    let ports = Ports {
        settings: Arc::new(StoredSettings(settings)),
        process: Arc::new(RecordingProcess::default()),
        paths: Arc::new(PrefsTrackingPaths::default()),
        ..fake_ports()
    };
    let app = support::start(ports);
    app.dispatch_and_wait(SettingsCommand::Load.into())
        .await
        .unwrap();
    assert_eq!(
        app.snapshot().install.resolved.game_prefs_path,
        "Other.prefs"
    );
}
