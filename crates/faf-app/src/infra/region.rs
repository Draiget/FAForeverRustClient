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
use std::sync::OnceLock;

pub use faf_domain::protocol::region::Region;

static ACTIVE: OnceLock<Region> = OnceLock::new();

/// Fix the region of this run from the player's setting. Call it before
/// [`ports_from_env`](crate::infra::ports_from_env); later calls, and one made
/// after an address was already read, change nothing.
pub fn choose(setting: Region) -> Region {
    *ACTIVE.get_or_init(|| resolve(std::env::var("FAF_REGION").ok().as_deref(), setting))
}

/// The region of this run.
pub fn active() -> Region {
    choose(Region::Default)
}

/// `address` as the active region reaches it. See [`Region::localize`].
pub fn regional(address: &str) -> Cow<'_, str> {
    active().localize(address)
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
    fn an_unknown_value_leaves_the_setting() {
        assert_eq!(resolve(Some("mars"), Region::Russia), Region::Russia);
    }
}
