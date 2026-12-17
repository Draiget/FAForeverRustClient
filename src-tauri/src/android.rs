//! What the Android client needs from its own Kotlin in `gen/android`: FAF's
//! game app, through `GameAppPlugin`. The logic is in [`crate::game_app`],
//! built on every platform; this is the Kotlin call alone.

use std::sync::Arc;

use faf_ipc::shell::GameAppStatus;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, Wry};

use crate::game_app::{GameAppLauncher, KotlinCalls};

/// The app's Kotlin package.
const APP_PACKAGE: &str = "com.faforever.rustclient";

/// The app's `GameAppPlugin`.
pub(crate) struct GameAppKotlin(PluginHandle<Wry>);

impl KotlinCalls for GameAppKotlin {
    fn call(
        &self,
        command: &'static str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>(command, args)
            .map_err(|error| error.to_string())
    }
}

/// The game app's launcher, kept so that Settings asks the same Kotlin the
/// launches go through.
struct GameApp(Arc<GameAppLauncher<GameAppKotlin>>);

/// The Tauri plugin that registers `GameAppPlugin` and hands the launcher to
/// `faf_app`, which from then on starts replays and offline games in the
/// game app.
pub(crate) fn plugin() -> TauriPlugin<Wry> {
    Builder::new("android-game-app")
        .setup(|app, api| {
            let kotlin = api.register_android_plugin(APP_PACKAGE, "GameAppPlugin")?;
            let replays = app.path().app_cache_dir()?.join("game-app-replay");
            let launcher = Arc::new(GameAppLauncher::new(
                Arc::new(GameAppKotlin(kotlin)),
                replays,
            ));
            faf_app::infra::game_app::set_game_app(launcher.clone());
            app.manage(GameApp(launcher));
            Ok(())
        })
        .build()
}

/// The game app's status, for [`crate::game_app::game_app_status`].
pub(crate) async fn game_app_status(app: &tauri::AppHandle) -> Result<GameAppStatus, String> {
    let launcher = app
        .try_state::<GameApp>()
        .map(|game_app| game_app.0.clone())
        .ok_or_else(|| "the game app's plugin is not loaded".to_owned())?;
    launcher.status().await
}
