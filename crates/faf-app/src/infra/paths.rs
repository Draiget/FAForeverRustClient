//! The configured directory overrides, and the resolution every path helper
//! in this crate runs through.
//!
//! Process-global on purpose. The helpers that need this - `maps::maps_dir`,
//! `mods::mods_dir`, `faf_content::vault_dir`, `replay::local_replays_dir` and
//! their neighbours - are free functions called from a dozen places, several
//! of them synchronous and none of them holding a reference to settings.
//! Threading a configuration object through all of them would be a much larger
//! change than the feature warrants, and the value is written twice in a
//! session at most.

use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use faf_domain::state::{PathPreferences, ResolvedPaths};

use crate::ports::paths::PathsPort;
use crate::sync::RwLockExt;

fn overrides() -> &'static RwLock<PathPreferences> {
    static OVERRIDES: OnceLock<RwLock<PathPreferences>> = OnceLock::new();
    OVERRIDES.get_or_init(|| RwLock::new(PathPreferences::default()))
}

/// A validated relative `/prefs` value, ready to join onto the game's
/// preference folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RelativePrefs {
    /// How many folders to climb out of the game's preference folder.
    parent_steps: usize,
    /// Intermediate subdirectories below that point.
    dirs: Vec<String>,
    /// Final file name; always a non-empty normal path segment.
    file_name: String,
}

impl RelativePrefs {
    /// Resolve the parent directory and file name relative to `base`,
    /// collapsing any `..` segments lexically so nonexistent intermediate
    /// folders do not hide an existing target on POSIX or leak `..` into
    /// displayed paths.
    pub(crate) fn dir_and_file(&self, mut base: PathBuf) -> (PathBuf, &str) {
        for _ in 0..self.parent_steps {
            base.pop();
        }
        for dir in &self.dirs {
            base.push(dir);
        }
        (base, &self.file_name)
    }
}

/// What a `/prefs` switch in the additional launch arguments names.
///
/// The game appends the argument to its own preference folder rather than
/// taking a full path (#774), so a drive or root prefix cannot be opened.
///
/// Any switch at all, [`Self::MissingValue`] and [`Self::Unopenable`]
/// included, stops the launcher adding Settings' `game.prefs` beside it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PrefsArgument {
    /// No `/prefs` switch in the arguments.
    Absent,
    /// A relative file inside or reached from the game's preference folder.
    Relative(RelativePrefs),
    /// `/prefs` with nothing after it. The game passes over a switch without
    /// its value and opens its own `Game.prefs`.
    MissingValue,
    /// A value the client cannot place in the game's preference folder:
    /// empty, rooted, on a drive, or naming a folder. The game appends it to
    /// that folder all the same, so there is no file the client can say it
    /// opens, and none is prepared before a launch.
    Unopenable,
}

impl PrefsArgument {
    /// Whether `arguments` carries a `/prefs` switch at all.
    pub(crate) fn is_present(arguments: &[impl AsRef<str>]) -> bool {
        Self::switch_index(arguments).is_some()
    }

    fn switch_index(arguments: &[impl AsRef<str>]) -> Option<usize> {
        arguments
            .iter()
            .position(|argument| argument.as_ref().eq_ignore_ascii_case("/prefs"))
    }

    /// Parse the first `/prefs` switch out of `arguments`.
    pub(crate) fn parse(arguments: &[impl AsRef<str>]) -> Self {
        let Some(switch) = Self::switch_index(arguments) else {
            return Self::Absent;
        };
        let Some(raw) = arguments.get(switch + 1).map(AsRef::<str>::as_ref) else {
            return Self::MissingValue;
        };
        // Check drive letters and leading separators by bytes rather than
        // `Path::components`: off Windows `Path` has no `Component::Prefix`,
        // so `D:/mine.prefs` under Wine would otherwise look relative.
        if raw.starts_with(['/', '\\'])
            || raw.ends_with(['/', '\\'])
            || matches!(raw.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
        {
            return Self::Unopenable;
        }
        let mut parent_steps = 0usize;
        let mut segments: Vec<String> = Vec::new();
        let mut last_normal = false;
        for part in raw.split(['/', '\\']) {
            match part {
                "" => {}
                "." => last_normal = false,
                ".." => {
                    if segments.pop().is_none() {
                        parent_steps += 1;
                    }
                    last_normal = false;
                }
                name => {
                    segments.push(name.to_string());
                    last_normal = true;
                }
            }
        }
        match (last_normal, segments.pop()) {
            (true, Some(file_name)) => Self::Relative(RelativePrefs {
                parent_steps,
                dirs: segments,
                file_name,
            }),
            _ => Self::Unopenable,
        }
    }
}

static PREFS_ARGUMENT: RwLock<PrefsArgument> = RwLock::new(PrefsArgument::Absent);

/// The `/prefs` override from Settings, Game launch arguments, if any.
pub(crate) fn prefs_argument() -> PrefsArgument {
    PREFS_ARGUMENT.read_or_recover().clone()
}

/// Read one configured path.
///
/// A poisoned lock means a writer panicked while holding it, which would only
/// happen if cloning a `String` panicked. Falling back to "nothing configured"
/// keeps every lookup working instead of taking the client down with it.
fn configured(select: impl Fn(&PathPreferences) -> &String) -> Option<PathBuf> {
    let guard = overrides().read().ok()?;
    let value = select(&guard).trim();
    (!value.is_empty()).then(|| PathBuf::from(value))
}

pub(crate) fn vault_dir() -> Option<PathBuf> {
    configured(|paths| &paths.vault_dir)
}

pub(crate) fn maps_dir() -> Option<PathBuf> {
    configured(|paths| &paths.maps_dir)
}

pub(crate) fn mods_dir() -> Option<PathBuf> {
    configured(|paths| &paths.mods_dir)
}

pub(crate) fn replays_dir() -> Option<PathBuf> {
    configured(|paths| &paths.replays_dir)
}

pub(crate) fn game_prefs_path() -> Option<PathBuf> {
    configured(|paths| &paths.game_prefs_path)
}

pub(crate) fn map_generator_dir() -> Option<PathBuf> {
    configured(|paths| &paths.map_generator_dir)
}

/// The Wine prefix the game runs in, when one is configured.
///
/// Read by the launcher, which passes it to the game as `WINEPREFIX`, and by
/// [`crate::infra::mods`], which has to find the `game.prefs` *inside* it.
/// Both have to agree or enabling a mod writes to a file the game never reads.
pub(crate) fn wine_prefix() -> Option<PathBuf> {
    configured(|paths| &paths.wine_prefix)
}

pub(crate) fn java_path() -> Option<PathBuf> {
    configured(|paths| &paths.java_path)
}

/// The original game the player picked, which the game updater copies the
/// engine's libraries from. Not validated here: the updater checks it like
/// every other candidate, since a remembered install can have moved since.
pub(crate) fn original_game_dir() -> Option<PathBuf> {
    configured(|paths| &paths.original_game_dir)
}

/// The adapter behind [`PathsPort`]. Stateless: the state is the global above,
/// which is what every path helper reads.
#[derive(Debug, Clone, Copy, Default)]
pub struct ConfiguredPaths;

impl PathsPort for ConfiguredPaths {
    fn set_overrides(&self, preferences: PathPreferences) {
        if let Ok(mut guard) = overrides().write() {
            *guard = preferences;
        }
    }

    fn set_launch_arguments(&self, arguments: &[String]) {
        let parsed = PrefsArgument::parse(arguments);
        *PREFS_ARGUMENT.write_or_recover() = parsed;
    }

    /// Ask each helper what it would use right now, which is the only honest
    /// answer: the fallback chains live in those helpers and differ per
    /// location.
    fn resolved(&self) -> ResolvedPaths {
        let display = |path: PathBuf| path.display().to_string();
        ResolvedPaths {
            vault_dir: display(crate::infra::faf_content::vault_dir()),
            maps_dir: display(crate::infra::maps::maps_dir()),
            mods_dir: display(crate::infra::mods::mods_dir()),
            replays_dir: display(crate::infra::replay::local_replays_dir()),
            game_prefs_path: display(crate::infra::mods::game_prefs_path()),
            map_generator_dir: display(crate::infra::map_generator::generator_dir()),
            java_path: crate::infra::java_runtime::preferred_java_path(),
            // Empty on Windows rather than a path nothing would use: the row
            // is not shown there, and reporting a `.wine` directory as the
            // prefix "a launch would use" would be a lie.
            wine_prefix: crate::infra::mods::resolved_wine_prefix()
                .map(display)
                .unwrap_or_default(),
            // Empty when there is none: the banner's cue, and the launch's.
            original_game_dir: crate::infra::game_updater::find_retail_install()
                .map(display)
                .unwrap_or_default(),
        }
    }

    fn fallback_vault_dir(&self) -> Option<String> {
        crate::infra::vault_move::fallback_vault_dir().map(|path| path.display().to_string())
    }

    fn move_vault_content(&self, maps: &str, mods: &str, target: &str) -> Result<(), String> {
        crate::infra::vault_move::move_vault_content(
            Path::new(maps),
            Path::new(mods),
            Path::new(target),
        )
    }
}

/// Inert path port for tests and the offline shell.
///
/// Deliberately records nothing into the global: the free functions then fall
/// through to the environment and discovery, which is what every test that
/// sets a `FAF_*` variable expects.
#[derive(Debug, Clone, Copy, Default)]
pub struct FakePaths;

impl PathsPort for FakePaths {
    fn set_overrides(&self, _preferences: PathPreferences) {}

    fn resolved(&self) -> ResolvedPaths {
        ResolvedPaths::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The overrides are one process-wide value, and `cargo test` runs these
    /// on threads of the same process. Without this the two tests race: one
    /// resets the overrides while the other is between setting them and
    /// reading them back, and the failure lands on whichever lost, in a run
    /// that has nothing to do with either of them.
    static OVERRIDES: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Exclusive use of the overrides, restored to empty on the way out.
    ///
    /// Poisoning is ignored on purpose: a panicking test has already failed
    /// and there is nothing here to corrupt, so taking the lock anyway keeps
    /// one failure from being reported as two.
    fn with_overrides(preferences: PathPreferences, check: impl FnOnce()) {
        let _guard = OVERRIDES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ConfiguredPaths.set_overrides(preferences);
        check();
        ConfiguredPaths.set_overrides(PathPreferences::default());
    }

    #[test]
    fn an_unset_field_reads_as_no_override() {
        with_overrides(PathPreferences::default(), || {
            assert_eq!(maps_dir(), None);
        });
    }

    #[test]
    fn a_configured_field_wins_and_is_trimmed() {
        // A path pasted out of a file manager routinely arrives with a
        // trailing space; resolving that literally would find nothing.
        with_overrides(
            PathPreferences {
                maps_dir: "  C:/faf/maps  ".into(),
                ..PathPreferences::default()
            },
            || {
                assert_eq!(maps_dir(), Some(PathBuf::from("C:/faf/maps")));
                assert_eq!(mods_dir(), None);
            },
        );
    }

    /// The settings service remembers the original game when it is picked;
    /// this is how the updater, which has no settings of its own, hears of it.
    #[test]
    fn the_picked_original_game_reaches_the_updater() {
        with_overrides(
            PathPreferences {
                original_game_dir:
                    "D:/SteamLibrary/steamapps/common/Supreme Commander Forged Alliance".into(),
                ..PathPreferences::default()
            },
            || {
                assert_eq!(
                    original_game_dir(),
                    Some(PathBuf::from(
                        "D:/SteamLibrary/steamapps/common/Supreme Commander Forged Alliance"
                    ))
                );
            },
        );
    }

    /// The map generator is built while the client starts, before Settings is
    /// read. It used to take its folders at that moment, so a player whose
    /// maps live somewhere else had every generated map written to the default
    /// folder, which the game never mounts, and the map was never found.
    #[test]
    fn the_map_generator_follows_folders_configured_after_it_was_built() {
        let config = crate::infra::MapGeneratorConfig::faf();
        with_overrides(
            PathPreferences {
                maps_dir: "C:/faf/maps".into(),
                map_generator_dir: "C:/faf/generator".into(),
                ..PathPreferences::default()
            },
            || {
                assert_eq!(config.maps_dir(), PathBuf::from("C:/faf/maps"));
                assert_eq!(config.generator_dir(), PathBuf::from("C:/faf/generator"));
            },
        );
    }

    #[test]
    fn a_prefs_argument_names_a_file_in_the_games_folder() {
        let folder =
            std::path::Path::new("/local/Gas Powered Games/Supreme Commander Forged Alliance");
        assert_eq!(PrefsArgument::parse(&["/windowed"]), PrefsArgument::Absent);
        let PrefsArgument::Relative(simple) =
            PrefsArgument::parse(&["/windowed", "/PREFS", "Other.prefs"])
        else {
            panic!("expected Relative for Other.prefs");
        };
        assert_eq!(
            simple.dir_and_file(folder.to_path_buf()),
            (folder.to_path_buf(), "Other.prefs")
        );
        // Backslashes split into normal segments rather than mixing `/` on Windows.
        let PrefsArgument::Relative(nested) = PrefsArgument::parse(&["/prefs", r"sub\Other.prefs"])
        else {
            panic!(r"expected Relative for sub\Other.prefs");
        };
        let (dir, file) = nested.dir_and_file(folder.to_path_buf());
        assert_eq!(dir.as_os_str(), folder.join("sub").as_os_str());
        assert_eq!(file, "Other.prefs");
        // No value: the game opens its own `Game.prefs`.
        assert_eq!(
            PrefsArgument::parse(&["/prefs"]),
            PrefsArgument::MissingValue
        );
        // Nothing the game can open: empty, rooted/drive paths, or directories.
        for unusable in [
            &["/prefs", ""][..],
            &["/prefs", "."][..],
            &["/prefs", ".."][..],
            &["/prefs", "sub/"][..],
            &["/prefs", "sub/."][..],
            &["/prefs", "sub/.."][..],
            &["/prefs", "/elsewhere/mine.prefs"][..],
            &["/prefs", r"\elsewhere\mine.prefs"][..],
            &["/prefs", "D:/mine.prefs"][..],
            &["/prefs", r"C:\mine.prefs"][..],
            &["/prefs", "D:mine.prefs"][..],
        ] {
            assert_eq!(
                PrefsArgument::parse(unusable),
                PrefsArgument::Unopenable,
                "expected Unopenable for {unusable:?}"
            );
        }
    }
}
