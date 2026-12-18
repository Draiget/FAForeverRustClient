//! Moving the vault out of a folder Forged Alliance cannot read (#848).
//!
//! FA mounts `custom_vault_path/maps` and `custom_vault_path/mods` from
//! `fa_path.lua`. Two kinds of folder break that on players' machines:
//!
//! - a folder a sync service owns (OneDrive above all, because Windows puts
//!   Documents there by default, but Dropbox and the rest too): the service
//!   holds files while it syncs them, and keeps only placeholders of files it
//!   has moved to the cloud, so the game finds maps and mods missing;
//! - a path with characters outside ASCII, a Cyrillic user name being the
//!   common case: the engine cannot open it.
//!
//! The Python client moved the vault to `ProgramData` for these players, and
//! this does the same when the player confirms the warning.

use std::path::{Path, PathBuf};

/// `%ProgramData%\FAForever\vault`, beside the client's replays and game
/// files. Windows only: elsewhere the game runs under Wine on paths this
/// client picks itself.
pub(crate) fn fallback_vault_dir() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    std::env::var_os("ProgramData")
        .filter(|value| !value.is_empty())
        .map(|root| PathBuf::from(root).join("FAForever").join("vault"))
}

/// Move `maps` and `mods` into `target/maps` and `target/mods`.
///
/// Both or neither: when the mods cannot be moved, the maps go back to where
/// they were, so the vault the settings point at is always whole.
pub(crate) fn move_vault_content(maps: &Path, mods: &Path, target: &Path) -> Result<(), String> {
    let maps_target = target.join("maps");
    let mods_target = target.join("mods");
    std::fs::create_dir_all(target)
        .map_err(|error| format!("could not create {}: {error}", target.display()))?;
    move_dir(maps, &maps_target)
        .map_err(|error| format!("could not move {}: {error}", maps.display()))?;
    if let Err(error) = move_dir(mods, &mods_target) {
        let undo = move_dir(&maps_target, maps)
            .err()
            .map(|undo| format!("; the maps stay in {} ({undo})", maps_target.display()))
            .unwrap_or_default();
        return Err(format!("could not move {}: {error}{undo}", mods.display()));
    }
    Ok(())
}

/// Move one folder to `to`, merging into `to` when it already exists.
///
/// A rename where that works: it is instant on one drive. Otherwise, and
/// always when `to` exists, a copy followed by removing the source, which also
/// covers a sync service that refuses to let a folder be renamed out of it
/// (reading the files makes it fetch the ones it kept only in the cloud).
/// Files already in `to` are kept; the source's copy of such a file is left
/// out, and the source is removed only when everything else arrived.
fn move_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    if same_folder(from, to) {
        return Ok(());
    }
    if !from.is_dir() {
        return std::fs::create_dir_all(to);
    }
    if !to.exists() && std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_dir(from, to)?;
    std::fs::remove_dir_all(from)
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let destination = to.join(entry.file_name());
        // A link is not followed: it could point anywhere on the disk, and
        // copying what it points at is not moving the vault.
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            copy_dir(&entry.path(), &destination)?;
        } else if !destination.exists() {
            std::fs::copy(entry.path(), &destination)?;
        }
    }
    Ok(())
}

fn same_folder(left: &Path, right: &Path) -> bool {
    let canonical =
        |path: &Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical(left) == canonical(right)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn moves_maps_and_mods_into_the_target() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("OneDrive").join("vault");
        write(
            &old.join("maps").join("seton").join("seton_scenario.lua"),
            "map",
        );
        write(&old.join("mods").join("ui").join("mod_info.lua"), "mod");
        let target = root
            .path()
            .join("ProgramData")
            .join("FAForever")
            .join("vault");

        move_vault_content(&old.join("maps"), &old.join("mods"), &target).unwrap();

        assert_eq!(
            std::fs::read_to_string(target.join("maps").join("seton").join("seton_scenario.lua"))
                .unwrap(),
            "map"
        );
        assert_eq!(
            std::fs::read_to_string(target.join("mods").join("ui").join("mod_info.lua")).unwrap(),
            "mod"
        );
        assert!(!old.join("maps").exists());
        assert!(!old.join("mods").exists());
    }

    #[test]
    fn merges_into_a_target_that_already_has_content_and_keeps_its_files() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("old");
        write(&old.join("maps").join("a").join("a.lua"), "old a");
        write(&old.join("maps").join("b").join("b.lua"), "old b");
        let target = root.path().join("new");
        write(&target.join("maps").join("a").join("a.lua"), "new a");

        move_vault_content(&old.join("maps"), &old.join("mods"), &target).unwrap();

        assert_eq!(
            std::fs::read_to_string(target.join("maps").join("a").join("a.lua")).unwrap(),
            "new a"
        );
        assert_eq!(
            std::fs::read_to_string(target.join("maps").join("b").join("b.lua")).unwrap(),
            "old b"
        );
        assert!(target.join("mods").is_dir());
        assert!(!old.join("maps").exists());
    }

    #[test]
    fn a_missing_source_folder_only_creates_the_target() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("new");

        move_vault_content(
            &root.path().join("no-maps"),
            &root.path().join("no-mods"),
            &target,
        )
        .unwrap();

        assert!(target.join("maps").is_dir());
        assert!(target.join("mods").is_dir());
    }
}
