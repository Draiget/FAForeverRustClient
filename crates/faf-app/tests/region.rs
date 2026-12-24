//! The addresses the services end up with when the player chose Russia.
//!
//! A test binary of its own with one test in it: the region is fixed for a
//! whole process, the first time an address is read.

use faf_app::infra::region::{self, Region};
use faf_app::infra::{
    clan::ClanConfig, irc::IrcConfig, leaderboard::LeaderboardConfig, lobby_ws::LobbyConfig,
    maps::MapsConfig, mods::ModsConfig, oauth::OAuthConfig,
};

#[test]
fn every_service_uses_the_chosen_region() {
    // The environment overrides are for development; a machine that has one
    // set is not testing the defaults.
    for name in [
        "FAF_REGION",
        "FAF_API_BASE",
        "FAF_USER_API_BASE",
        "FAF_HYDRA_BASE",
        "FAF_CONTENT_BASE",
        "FAF_IRC_HOST",
    ] {
        std::env::remove_var(name);
    }
    assert_eq!(region::choose(Region::Russia), Region::Russia);

    const API: &str = "https://api.ru.faforever.com";
    const USER: &str = "https://user.ru.faforever.com";
    const CONTENT: &str = "https://content.ru.faforever.com";

    let oauth = OAuthConfig::from_env();
    assert_eq!(oauth.hydra_base, "https://hydra.ru.faforever.com");
    assert_eq!(oauth.api_base, API);
    // Defaults that are not addresses pass through the same function.
    assert_eq!(oauth.client_id, OAuthConfig::faf().client_id);
    assert_eq!(oauth.scopes, OAuthConfig::faf().scopes);

    let lobby = LobbyConfig::faf();
    assert_eq!(
        (lobby.api_base.as_str(), lobby.user_api_base.as_str()),
        (API, USER)
    );
    let irc = IrcConfig::faf();
    assert_eq!(irc.host, "chat.ru.faforever.com");
    assert_eq!(irc.port, 443);
    assert_eq!(irc.user_api_base, USER);
    assert_eq!(ClanConfig::faf().api_base, API);
    assert_eq!(LeaderboardConfig::faf().api_base, API);

    assert_eq!(MapsConfig::faf().content_base, CONTENT);
    assert_eq!(ModsConfig::faf().content_base, CONTENT);

    // One set by its variable stays as written, and so does every address on
    // that host that the API or a redirect names later.
    let content = "https://content.faforever.com/maps/a.zip";
    assert_eq!(
        region::regional(content),
        "https://content.ru.faforever.com/maps/a.zip"
    );
    std::env::set_var("FAF_CONTENT_BASE", "https://content.faforever.com");
    assert_eq!(
        MapsConfig::faf().content_base,
        "https://content.faforever.com"
    );
    assert_eq!(region::regional(content), content);
    assert_eq!(region::regional("https://api.faforever.com"), API);

    // Fixed for the run: a later choice waits for the next start.
    assert_eq!(region::choose(Region::Default), Region::Russia);
}
