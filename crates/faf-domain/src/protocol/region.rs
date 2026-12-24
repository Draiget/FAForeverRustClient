//! Which set of FAF's addresses the client talks to.
//!
//! FAF's services sit behind Cloudflare, and some networks slow connections to
//! Cloudflare down until they stall. For players on such a network FAF answers
//! on a second set of names that is not behind it: `api.ru.faforever.com` for
//! `api.faforever.com`, and so on for every name in [`SERVED`]. Both sets lead
//! to the same services, the same accounts and the same games.
//!
//! Pure: [`Region::localize`] maps one address. Which region is active is the
//! shell's business (`infra::region`).

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use specta::Type;

/// The names that exist in both sets.
///
/// FAF has other names under the same domain, its TURN servers among them, and
/// those have no second name: a client must keep reaching them as they are.
/// So a name outside this list is never changed.
pub const SERVED: &[&str] = &[
    "hydra",
    "user",
    "api",
    "ice",
    "ws",
    "content",
    "replay",
    "replay-ws",
    "chat",
    "www",
    "downloads",
    "direct",
    "forum",
    "forums",
    "wiki",
    "tournaments",
    "clans",
    "voting",
    "daily",
    "status",
    "league",
    "unitdb",
    "patchnotes",
];

/// FAF's production and test domains. Each has the same names.
const DOMAINS: &[&str] = &[".faforever.com", ".faforever.xyz"];

/// The label that marks the second set: `api.ru.faforever.com`.
const RUSSIA_LABEL: &str = "ru";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Region {
    /// FAF's usual names.
    #[default]
    Default,
    /// The names under `ru.faforever.com`, for networks that cannot reach the
    /// usual ones.
    Russia,
}

/// Where the host of a URL, or of a bare `host[:port]`, sits in `address`.
fn host_range(address: &str) -> std::ops::Range<usize> {
    let start = address.find("://").map_or(0, |scheme| scheme + 3);
    let end = address[start..]
        .find(['/', '?', '#', ':'])
        .map_or(address.len(), |offset| start + offset);
    start..end
}

/// The host of a URL, or of a bare `host[:port]`.
pub fn host(address: &str) -> &str {
    &address[host_range(address)]
}

impl Region {
    /// The region a setting or `FAF_REGION` names. `None` for a value that
    /// names neither, so the caller can say so instead of guessing.
    pub fn from_code(code: &str) -> Option<Self> {
        match code.trim().to_ascii_lowercase().as_str() {
            "" | "default" | "world" => Some(Self::Default),
            "ru" | "russia" => Some(Self::Russia),
            _ => None,
        }
    }

    /// The address this region uses in place of `address`.
    ///
    /// `address` is a URL (`https://api.faforever.com/data/map`) or a bare
    /// host, with or without a port (`chat.faforever.com`). Only its host is
    /// looked at, and only a host in [`SERVED`] changes: everything else comes
    /// back as it went in, which makes this safe to apply to a value that may
    /// not be one of FAF's addresses at all.
    pub fn localize(self, address: &str) -> Cow<'_, str> {
        if self == Self::Default {
            return Cow::Borrowed(address);
        }
        let std::ops::Range { start, end } = host_range(address);
        let host = &address[start..end];
        for domain in DOMAINS {
            let Some(name_len) = host.len().checked_sub(domain.len()) else {
                continue;
            };
            // `get` rather than an index: a host that is not ASCII can have a
            // character across this position.
            let (Some(name), Some(tail)) = (host.get(..name_len), host.get(name_len..)) else {
                continue;
            };
            if tail.eq_ignore_ascii_case(domain)
                && SERVED
                    .iter()
                    .any(|served| name.eq_ignore_ascii_case(served))
            {
                return Cow::Owned(format!(
                    "{}{name}.{RUSSIA_LABEL}{tail}{}",
                    &address[..start],
                    &address[end..]
                ));
            }
        }
        Cow::Borrowed(address)
    }
}

/// The usual address for one that [`Region::localize`] changed, whichever
/// region is active; anything else as it is.
///
/// For a comparison with, or a value sent on to, something that knows FAF by
/// its usual names. The proxy behind the second names rewrites the addresses in
/// what FAF's API answers, so a client in that region sees both forms.
pub fn canonical(address: &str) -> Cow<'_, str> {
    let std::ops::Range { start, end } = host_range(address);
    let host = &address[start..end];
    let marker = format!(".{RUSSIA_LABEL}.");
    let Some((name, domain)) = host.split_once(marker.as_str()) else {
        return Cow::Borrowed(address);
    };
    let usual = format!("{}{name}.{domain}{}", &address[..start], &address[end..]);
    // Only what `localize` really produces: the round trip is the test.
    if Region::Russia.localize(&usual) == address {
        Cow::Owned(usual)
    } else {
        Cow::Borrowed(address)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn russia(address: &str) -> String {
        Region::Russia.localize(address).into_owned()
    }

    #[test]
    fn the_default_region_changes_nothing() {
        for address in [
            "https://api.faforever.com/data/map",
            "chat.faforever.com",
            "wss://ws.faforever.com/?verify=1",
        ] {
            assert!(matches!(
                Region::Default.localize(address),
                Cow::Borrowed(same) if same == address
            ));
        }
    }

    #[test]
    fn every_served_name_gets_its_second_name_on_both_domains() {
        for name in SERVED {
            assert_eq!(
                russia(&format!("https://{name}.faforever.com")),
                format!("https://{name}.ru.faforever.com")
            );
            assert_eq!(
                russia(&format!("https://{name}.faforever.xyz/")),
                format!("https://{name}.ru.faforever.xyz/")
            );
        }
    }

    #[test]
    fn the_rest_of_the_address_is_kept() {
        assert_eq!(
            russia("https://api.faforever.com/data/map?filter=x.faforever.com#top"),
            "https://api.ru.faforever.com/data/map?filter=x.faforever.com#top"
        );
        assert_eq!(
            russia("wss://ws.faforever.com:443/?verify=abc"),
            "wss://ws.ru.faforever.com:443/?verify=abc"
        );
        assert_eq!(russia("chat.faforever.com"), "chat.ru.faforever.com");
        assert_eq!(
            russia("chat.faforever.com:443"),
            "chat.ru.faforever.com:443"
        );
        assert_eq!(
            russia("https://API.FAForever.com/x"),
            "https://API.ru.FAForever.com/x"
        );
    }

    #[test]
    fn names_without_a_second_name_are_left_alone() {
        for address in [
            // FAF's TURN servers and the web client: reached as they are.
            "coturn-eu-1.faforever.com",
            "turn:coturn-eu-1.faforever.com:3478?transport=udp",
            "wss://webclient.faforever.com/api/link",
            // The bare domain is not a served name.
            "https://faforever.com/newshub",
            // Already the second name.
            "https://api.ru.faforever.com/data/map",
            // Someone else's domain that only ends like FAF's.
            "https://api.notfaforever.com/",
            "https://api.faforever.com.example.org/",
            // A served name in the path, not the host.
            "https://example.org/api.faforever.com",
            "https://example.org/?next=https://api.faforever.com/",
        ] {
            assert_eq!(russia(address), address);
        }
    }

    #[test]
    fn the_usual_address_comes_back() {
        for address in [
            "https://content.faforever.com/maps/a%20b.zip",
            "wss://ws.faforever.xyz:443/?verify=abc",
            "chat.faforever.com",
        ] {
            assert_eq!(canonical(&russia(address)), address);
            assert_eq!(canonical(address), address);
        }
        for other in [
            "https://webclient.ru.faforever.com/",
            "https://content.ru.example.org/a.png",
            "https://example.org/?next=https://api.ru.faforever.com/",
            "",
        ] {
            assert_eq!(canonical(other), other);
        }
    }

    #[test]
    fn values_that_are_not_addresses_are_left_alone() {
        for value in [
            "",
            "443",
            "faf-ng-client",
            "openid offline public_profile",
            r"C:\ProgramData\FAForever\bin\ForgedAlliance.exe",
            "/home/player/.faforever/logs",
            "maps/previews/small/x.png",
            "://",
            "аpi.faforever.com",
            "https://контент.faforever.com/",
        ] {
            assert_eq!(russia(value), value);
        }
    }

    #[test]
    fn a_region_is_named_by_its_code() {
        assert_eq!(Region::from_code("ru"), Some(Region::Russia));
        assert_eq!(Region::from_code(" Russia "), Some(Region::Russia));
        assert_eq!(Region::from_code(""), Some(Region::Default));
        assert_eq!(Region::from_code("default"), Some(Region::Default));
        assert_eq!(Region::from_code("mars"), None);
    }
}
