//! The region this run of the client uses (`faf_domain::protocol::region`).
//!
//! Chosen once, before the first address is read: every service config is
//! built at startup from defaults that pass through [`regional`], so a change
//! of region takes a restart, like the environment overrides it sits beside.
//!
//! `FAF_REGION` (`ru`, or `default`) decides it, and without that variable the
//! player's setting, which the shell hands over with [`choose`]. An address
//! set explicitly through its own variable (`FAF_API_BASE` and the rest) is
//! used as written, whatever the region.

use std::borrow::Cow;
use std::sync::{OnceLock, RwLock};

pub use faf_domain::protocol::region::Region;

static ACTIVE: OnceLock<Region> = OnceLock::new();

/// FAF hosts that a variable names. The region leaves them alone wherever they
/// turn up, in the API's answers and in redirects too.
static AS_WRITTEN: RwLock<Vec<String>> = RwLock::new(Vec::new());

/// Fix the region of this run from the player's setting. Call it before
/// [`ports_from_env`](crate::infra::ports_from_env); later calls, and one made
/// after an address was already read, change nothing.
pub fn choose(setting: Region) -> Region {
    *ACTIVE.get_or_init(|| resolve(std::env::var("FAF_REGION").ok().as_deref(), setting))
}

/// The region of this run.
pub fn active() -> Region {
    #[cfg(test)]
    if let Some(region) = test_region::current() {
        return region;
    }
    choose(Region::Default)
}

/// `address` as the active region reaches it. See [`Region::localize`].
pub fn regional(address: &str) -> Cow<'_, str> {
    let hosts = AS_WRITTEN
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    localize_except(active(), address, &hosts)
}

fn localize_except<'a>(region: Region, address: &'a str, as_written: &[String]) -> Cow<'a, str> {
    let host = faf_domain::protocol::region::host(address);
    if as_written
        .iter()
        .any(|kept| kept.eq_ignore_ascii_case(host))
    {
        return Cow::Borrowed(address);
    }
    region.localize(address)
}

/// Note that a variable was set to `value`. Only one of FAF's usual addresses
/// matters here: nothing else would be mapped.
pub(crate) fn keep_as_written(value: &str) {
    if matches!(Region::Russia.localize(value), Cow::Borrowed(_)) {
        return;
    }
    let host = faf_domain::protocol::region::host(value);
    let mut hosts = AS_WRITTEN
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !hosts.iter().any(|kept| kept == host) {
        hosts.push(host.to_string());
    }
}

/// A region for one test, on its own thread: the real one is fixed for the
/// whole process, which every other test shares.
#[cfg(test)]
pub(crate) mod test_region {
    use super::Region;
    use std::cell::Cell;

    thread_local!(static CURRENT: Cell<Option<Region>> = const { Cell::new(None) });

    pub(super) fn current() -> Option<Region> {
        CURRENT.get()
    }

    /// Ends the region when dropped.
    pub(crate) struct Guard(());

    pub(crate) fn enter(region: Region) -> Guard {
        CURRENT.set(Some(region));
        Guard(())
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            CURRENT.set(None);
        }
    }
}

/// What `FAF_REGION` selects over the setting. Apart from the environment so
/// it can be tested without mutating process-wide state.
fn resolve(variable: Option<&str>, setting: Region) -> Region {
    let Some(code) = variable.filter(|code| !code.trim().is_empty()) else {
        return setting;
    };
    Region::from_code(code).unwrap_or_else(|| {
        tracing::warn!(
            value = code,
            "FAF_REGION names no known region; using the setting"
        );
        setting
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_decides_without_the_variable() {
        for setting in [Region::Default, Region::Russia] {
            assert_eq!(resolve(None, setting), setting);
            assert_eq!(resolve(Some(""), setting), setting);
        }
    }

    #[test]
    fn the_variable_wins_over_the_setting() {
        assert_eq!(resolve(Some("RU"), Region::Default), Region::Russia);
        assert_eq!(resolve(Some("default"), Region::Russia), Region::Default);
    }

    #[test]
    fn a_host_a_variable_names_is_left_alone() {
        let kept = ["content.faforever.com".to_string()];
        let to = |address| localize_except(Region::Russia, address, &kept).into_owned();
        assert_eq!(
            to("https://Content.faforever.com/maps/a.zip"),
            "https://Content.faforever.com/maps/a.zip"
        );
        assert_eq!(
            to("https://api.faforever.com/x"),
            "https://api.ru.faforever.com/x"
        );
    }

    #[test]
    fn an_unknown_value_leaves_the_setting() {
        assert_eq!(resolve(Some("mars"), Region::Russia), Region::Russia);
    }
}
