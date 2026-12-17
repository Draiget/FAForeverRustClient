//! The game app the shell handed over, where the game is an app of its own
//! (see [`crate::ports::game_app`]). Launches look it up when they start, so
//! the order of start-up does not matter.
//!
//! Only the Android shell sets one. Everywhere else the lookup finds none,
//! and every launch takes its desktop path unchanged.

use std::sync::{Arc, OnceLock};

use crate::ports::game_app::{GameAppPort, GameAppStart};

static GAME_APP: OnceLock<Arc<dyn GameAppPort>> = OnceLock::new();

/// Start replays and offline games in `game_app` from now on. Set once at
/// start-up, by the Android shell; a later call is ignored.
pub fn set_game_app(game_app: Arc<dyn GameAppPort>) {
    let _ = GAME_APP.set(game_app);
}

/// The game app, where the game is an app of its own.
pub(crate) fn game_app() -> Option<Arc<dyn GameAppPort>> {
    GAME_APP.get().cloned()
}

/// Hand `start` to `game_app`, once the client's own check let it through:
/// the one way into the game app, so no start skips the check.
pub(crate) async fn start_checked(
    game_app: &dyn GameAppPort,
    start: GameAppStart,
) -> Result<(), String> {
    start
        .check()
        .map_err(|refused| format!("the client does not start this in the game app: {refused}"))?;
    game_app.start(start).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Recording(Mutex<Vec<GameAppStart>>);

    #[async_trait]
    impl GameAppPort for Recording {
        async fn start(&self, start: GameAppStart) -> Result<(), String> {
            self.0.lock().unwrap().push(start);
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_start_with_a_lobby_switch_never_reaches_the_game_app() {
        let game_app = Recording::default();
        let mut start = GameAppStart::offline();
        start.arguments = vec!["/gpgnet".into(), "127.0.0.1:6112".into()];
        let refused = start_checked(&game_app, start).await.unwrap_err();
        assert!(refused.contains("/gpgnet"), "{refused}");
        assert!(game_app.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_offline_start_is_handed_over() {
        let game_app = Recording::default();
        start_checked(&game_app, GameAppStart::offline())
            .await
            .unwrap();
        assert_eq!(
            game_app.0.lock().unwrap().as_slice(),
            [GameAppStart::offline()]
        );
    }
}
