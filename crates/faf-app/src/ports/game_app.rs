//! FAF's game app: where the game is an app of its own (the Android port of
//! faf-re), the client starts replays and offline games in it rather than
//! as a process of its own.
//!
//! The Android client watches replays and plays against the AI, and nothing
//! else: it never connects to the lobby server, and the lobby, matchmaker,
//! host and join and the ICE adapters are not even compiled for it
//! (`infra::no_lobby`). The start this port hands over is held to the same
//! scope by its type and by [`check_arguments`]: a replay file, or an
//! offline game the player sets up in FAF's own menu. Nothing here can carry
//! `/gpgnet`, `/hostgame` or `/joingame`. The game app checks the same on
//! its side (faf-re's `android/README.md`, "The launcher's contract", the
//! `engine` start), and the client's Kotlin checks the arguments once more
//! before they leave the client (`GameAppPlugin.kt`).
//!
//! The player installs the game app; the client only finds it, by its
//! package name and its signing certificate, and never downloads or installs
//! it. See `docs/notes/android-game-launch.md`.

use std::path::PathBuf;

use async_trait::async_trait;

/// The only featured mod the game app plays: it keeps FAF's game files of
/// `faf` alone and refuses any other with `NO_GAME_FILES`.
pub const GAME_APP_FEATURED_MOD: &str = "faf";

/// What one start in the game app plays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GameAppLaunch {
    /// A replay file in SCFA's format (`.scfareplay`), which the game app is
    /// handed to read and copies before its game starts.
    Replay(PathBuf),
    /// FAF's main menu, where the player sets up a skirmish against the AI.
    /// It has neither a replay nor a switch.
    Offline,
}

/// One start in the game app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GameAppStart {
    pub launch: GameAppLaunch,
    /// FAF's game version the replay was recorded with (`3841`). `None` for
    /// the newest the game app has ready, which is what an offline game
    /// plays.
    pub game_version: Option<i32>,
    /// FAF's map folder name, by [`contract_map_name`]: the map a replay
    /// needs, which the game app looks for before its game starts.
    pub map: Option<String>,
    /// The launcher's switches, each a word of its own, from
    /// [`ALLOWED_SWITCHES`] only. Empty for every start the client makes
    /// today; see [`check_arguments`].
    pub arguments: Vec<String>,
}

impl GameAppStart {
    /// A replay file, recorded with `game_version` on the map in `map_folder`.
    pub fn replay(path: PathBuf, game_version: Option<i32>, map_folder: Option<&str>) -> Self {
        Self {
            launch: GameAppLaunch::Replay(path),
            game_version,
            map: map_folder.and_then(contract_map_name),
            arguments: Vec::new(),
        }
    }

    /// FAF's main menu, for a game against the AI.
    pub fn offline() -> Self {
        Self {
            launch: GameAppLaunch::Offline,
            game_version: None,
            map: None,
            arguments: Vec::new(),
        }
    }

    /// Whether this start is one the Android client may make: its arguments
    /// pass [`check_arguments`], and a start plays at most one replay.
    pub fn check(&self) -> Result<(), RefusedArgument> {
        check_arguments(&self.arguments)?;
        let live_replay = self.arguments.iter().any(|word| word == "/replay");
        if live_replay && matches!(self.launch, GameAppLaunch::Replay(_)) {
            return Err(RefusedArgument::TwoReplays);
        }
        Ok(())
    }
}

#[async_trait]
pub trait GameAppPort: Send + Sync {
    /// Hand `start` to the game app. Resolves once its game runs, or with
    /// why the game app (or the client, before it asked) did not start it.
    ///
    /// The game's end is the game app's own business, as a replay window's
    /// is on the desktop: Android lets no app end another app's activity, so
    /// the client neither waits for it nor can stop it.
    async fn start(&self, start: GameAppStart) -> Result<(), String>;
}

/// The launcher's switches the client may hand the game app, each with the
/// rule for the one value that follows it.
///
/// One entry: `/replay` with a live replay's stream through this client on
/// the loopback (`gpgnet://127.0.0.1:<port>/<game id>/<name>.SCFAreplay`),
/// the only switch the game app's `engine` start takes. The stream comes
/// from FAF's replay server, not from the lobby. No screen of the Android
/// client builds that start yet: live replays stay out of it for now,
/// because the list of running games comes from the lobby.
///
/// Everything else is refused, first of all the three that reach FAF's
/// lobby (`/gpgnet`, `/hostgame`, `/joingame`), but also the switches the
/// game app sets itself (`/init`, `/log`, `/nobugreport`, ...), which a
/// launcher must not override.
pub const ALLOWED_SWITCHES: &[(&str, ValueRule)] = &[("/replay", is_loopback_live_replay)];

/// Whether a switch's value is one the game app takes.
pub type ValueRule = fn(&str) -> bool;

/// Why [`check_arguments`] refused a start's arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefusedArgument {
    /// A switch that connects the game to FAF's lobby or to other players.
    /// Named apart from [`Self::NotAllowed`] so that a log or a test says
    /// which rule held.
    Online(String),
    /// A switch the allowlist does not name, or a word where a switch goes.
    NotAllowed(String),
    /// An allowed switch given twice.
    Twice(String),
    /// An allowed switch without its value, or with one its rule refuses.
    BadValue(String),
    /// A replay file and a live replay in one start.
    TwoReplays,
}

impl std::fmt::Display for RefusedArgument {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Online(switch) => write!(
                f,
                "{switch} would connect the game to FAF's lobby, which the Android client never does"
            ),
            Self::NotAllowed(word) => write!(f, "{word} is not a switch the game app may be given"),
            Self::Twice(switch) => write!(f, "{switch} is given twice"),
            Self::BadValue(switch) => write!(f, "{switch} has no value the game app takes"),
            Self::TwoReplays => write!(f, "a start plays one replay, not a file and a stream"),
        }
    }
}

/// The switches that would put the game online: refused with
/// [`RefusedArgument::Online`]. They are refused by the allowlist anyway;
/// this list only names the reason.
const ONLINE_SWITCHES: &[&str] = &[
    "/gpgnet",
    "/hostgame",
    "/joingame",
    "/savereplay",
    "/nativenet",
    "/nativenetrelay",
    "/rejoin",
    "/rejoinoffer",
    "/connectserver",
];

/// Check a start's switches against [`ALLOWED_SWITCHES`]: each switch spelled
/// as the list spells it (the engine reads switches in any case, so another
/// case is refused rather than let through), once, followed by its one
/// value. The same rules as the game app's own check.
pub fn check_arguments(arguments: &[String]) -> Result<(), RefusedArgument> {
    let mut seen: Vec<&str> = Vec::new();
    let mut words = arguments.iter();
    while let Some(word) = words.next() {
        let lowered = word.to_ascii_lowercase();
        if ONLINE_SWITCHES.contains(&lowered.as_str()) {
            return Err(RefusedArgument::Online(word.clone()));
        }
        let Some((switch, value_is_allowed)) = ALLOWED_SWITCHES
            .iter()
            .find(|(switch, _)| *switch == word.as_str())
        else {
            return Err(RefusedArgument::NotAllowed(word.clone()));
        };
        if seen.contains(switch) {
            return Err(RefusedArgument::Twice(word.clone()));
        }
        seen.push(switch);
        match words.next() {
            Some(value) if value_is_allowed(value) => {}
            _ => return Err(RefusedArgument::BadValue(word.clone())),
        }
    }
    Ok(())
}

/// `gpgnet://127.0.0.1:<port>/<game id>/<name>.SCFAreplay`, or the same with
/// `localhost`: a live replay this client serves on the loopback. The port
/// 1 to 65535, the id 1 to 10 digits, the name `[A-Za-z0-9_.-]{1,64}`; as
/// the game app's contract takes it.
fn is_loopback_live_replay(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("gpgnet://") else {
        return false;
    };
    let Some(rest) = rest
        .strip_prefix("127.0.0.1:")
        .or_else(|| rest.strip_prefix("localhost:"))
    else {
        return false;
    };
    let mut parts = rest.splitn(3, '/');
    let (Some(port), Some(id), Some(file)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let port_fits = (1..=5).contains(&port.len())
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port
            .parse::<u32>()
            .is_ok_and(|port| (1..=65535).contains(&port));
    let id_fits = (1..=10).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
    let name_fits = file.strip_suffix(".SCFAreplay").is_some_and(|name| {
        (1..=64).contains(&name.len())
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    });
    port_fits && id_fits && name_fits
}

/// A map folder name as the game app's contract takes it: lower case, of
/// `a-z 0-9 _ . -`, at most 64 long, and not `.` or `..`. FAF's folder names
/// fit once lowered; one that does not is left out rather than refused, so
/// a replay whose map the phone already has still plays.
pub fn contract_map_name(folder: &str) -> Option<String> {
    let name = folder.to_ascii_lowercase();
    let fits = (1..=64).contains(&name.len())
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.-".contains(&byte)
        })
        && name != "."
        && name != "..";
    fits.then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn the_starts_the_client_makes_have_no_arguments_and_pass() {
        assert_eq!(GameAppStart::offline().check(), Ok(()));
        let replay = GameAppStart::replay("r.scfareplay".into(), Some(3841), Some("SCMP_009"));
        assert_eq!(replay.check(), Ok(()));
        assert_eq!(replay.map.as_deref(), Some("scmp_009"));
    }

    #[test]
    fn the_lobby_s_switches_are_refused_in_any_case() {
        for line in [
            "/gpgnet 127.0.0.1:6112",
            "/hostgame udp 6112 Ada FAF SCMP_009",
            "/joingame udp 192.0.2.1:6112 Ada 101",
            "/GPGNET 127.0.0.1:6112",
            "/JoinGame udp 192.0.2.1:6112 Ada 101",
            "/savereplay gpgnet://127.0.0.1:6112/4711/Ada.SCFAreplay",
            "/nativenet",
            "/rejoin 101=1 0 0",
        ] {
            let arguments = words(line);
            assert_eq!(
                check_arguments(&arguments),
                Err(RefusedArgument::Online(arguments[0].clone())),
                "{line}"
            );
        }
    }

    #[test]
    fn a_switch_off_the_list_is_refused() {
        for line in [
            "/init init_faf.lua",
            "/log game.log",
            "/nobugreport",
            "/mean 1500",
            "SCMP_009",
            "/Replay gpgnet://127.0.0.1:6112/4711/live.SCFAreplay",
        ] {
            let arguments = words(line);
            assert_eq!(
                check_arguments(&arguments),
                Err(RefusedArgument::NotAllowed(arguments[0].clone())),
                "{line}"
            );
        }
    }

    #[test]
    fn a_live_replay_is_taken_from_the_loopback_alone() {
        for value in [
            "gpgnet://127.0.0.1:6112/4711/live.SCFAreplay",
            "gpgnet://localhost:65535/1234567890/M3RT1N99.SCFAreplay",
        ] {
            assert_eq!(check_arguments(&words(&format!("/replay {value}"))), Ok(()));
        }
        for value in [
            "gpgnet://192.0.2.1:6112/4711/live.SCFAreplay",
            "gpgnet://127.0.0.1:0/4711/live.SCFAreplay",
            "gpgnet://127.0.0.1:65536/4711/live.SCFAreplay",
            "gpgnet://127.0.0.1:6112/12345678901/live.SCFAreplay",
            "gpgnet://127.0.0.1:6112/4711/../live.SCFAreplay",
            "gpgnet://127.0.0.1:6112/4711/live.scfareplay",
            "/sdcard/replay.scfareplay",
        ] {
            assert_eq!(
                check_arguments(&words(&format!("/replay {value}"))),
                Err(RefusedArgument::BadValue("/replay".into())),
                "{value}"
            );
        }
        assert_eq!(
            check_arguments(&words("/replay")),
            Err(RefusedArgument::BadValue("/replay".into()))
        );
    }

    #[test]
    fn a_switch_is_taken_once_and_one_replay_a_start() {
        let live = "/replay gpgnet://127.0.0.1:6112/4711/live.SCFAreplay";
        assert_eq!(
            check_arguments(&words(&format!("{live} {live}"))),
            Err(RefusedArgument::Twice("/replay".into()))
        );
        let mut both = GameAppStart::replay("r.scfareplay".into(), None, None);
        both.arguments = words(live);
        assert_eq!(both.check(), Err(RefusedArgument::TwoReplays));
    }

    #[test]
    fn map_names_are_lowered_and_kept_to_the_contract() {
        assert_eq!(contract_map_name("SCMP_009").as_deref(), Some("scmp_009"));
        assert_eq!(
            contract_map_name("dualgap_adaptive.v0012").as_deref(),
            Some("dualgap_adaptive.v0012")
        );
        for refused in [
            "",
            ".",
            "..",
            "maps/scmp_009",
            "Seton's Clutch",
            &"x".repeat(65),
        ] {
            assert_eq!(contract_map_name(refused), None, "{refused}");
        }
    }
}
