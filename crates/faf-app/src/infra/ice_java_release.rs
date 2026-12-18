//! The official Java ICE adapter, fetched from FAForever's releases instead of
//! being bundled with the client.
//!
//! The Java client does the same (`IceService.getNewestIceAdapter`): it asks
//! GitHub for the newest release of `FAForever/java-ice-adapter`, downloads
//! that release's jar once, and falls back to the newest jar it already has
//! when GitHub cannot be reached. A bundled jar went stale with every adapter
//! release until the next client release; this one follows FAF's adapter.
//!
//! What is trusted, and why:
//!
//! - The version comes from GitHub's API for FAForever's own repository
//!   (`releases/latest`, which leaves out drafts and pre-releases), over HTTPS.
//! - The download address is built here from that release's tag and a fixed
//!   asset name, never taken from the API's answer, so nothing the answer says
//!   can point the download anywhere but FAForever's repository; it goes
//!   through [`https_only_download_client`](super::http::https_only_download_client),
//!   which refuses any redirect that leaves HTTPS.
//! - The bytes must match the SHA-256 GitHub publishes for the asset (its
//!   `digest` field). A release without one is not used.
//! - The jar is written beside its final name and renamed into place only once
//!   it is complete and verified, so a jar on disk is always a whole, checked
//!   one. A leftover `.partial` is swept at startup (`interrupted_work`).
//!
//! Offline, or with GitHub slow, blocked or rate limited, a game starts on the
//! jar downloaded last. Only a machine that has never downloaded one waits for
//! the download, and not for long: see [`FIRST_DOWNLOAD_WAIT`].
//!
//! `FAF_ICE_ADAPTER_JAR` still names a jar of one's own, and then nothing is
//! fetched.
//!
//! The experimental adapter (`ice_java::default_exp_jar_path`) is not handled
//! here: it is a fork's build that the settings and the lobby name by its
//! version, 4.0.1, so it stays pinned and bundled.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;

/// The newest release of FAForever's adapter, from GitHub's API.
const LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/FAForever/java-ice-adapter/releases/latest";
/// Followed by the release tag, a `/`, and the asset's name.
const DOWNLOAD_PREFIX: &str = "https://github.com/FAForever/java-ice-adapter/releases/download/";
/// Names a jar of one's own; nothing is fetched then.
const OVERRIDE_ENV: &str = "FAF_ICE_ADAPTER_JAR";
/// Beside the jars: the tag of the release GitHub called the newest when it
/// was last asked, so a release FAF withdraws in favour of an older one is
/// followed back.
const CURRENT_FILE: &str = "current.txt";
/// How long asking GitHub for the newest release may take. It is one small
/// JSON answer; when it takes longer, GitHub is effectively unreachable.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the answer is good for. The client asks at startup, and again at
/// a game start once this has passed, so a client left open for days still
/// picks up a new adapter, without asking GitHub for every game: unsigned
/// requests to its API are limited to sixty an hour for the whole address.
const RECHECK_AFTER: Duration = Duration::from_secs(60 * 60);
/// How long a game start waits for the download when there is no jar on disk
/// at all. The jar is about 17 MB, a few seconds on most lines; the download
/// goes on in the background past this, so the next attempt finds it.
pub(crate) const FIRST_DOWNLOAD_WAIT: Duration = Duration::from_secs(60);
/// 3.4.2 is 17 MB; the per-platform jars before it were up to 64 MB. Anything
/// past this is not an adapter.
const MAX_JAR_BYTES: u64 = 128 * 1024 * 1024;

/// Where the downloaded adapter is kept: a folder of its own in the client's
/// data folder, like the Java client's `ice_adapter`.
pub fn dir() -> Option<PathBuf> {
    crate::infra::project_dirs().map(|dirs| dirs.data_dir().join("ice_adapter"))
}

/// The jar a game would start on now, without asking the network: the
/// override, or the jar downloaded last. `None` before the first download.
pub fn current_jar() -> Option<PathBuf> {
    if let Some(path) = override_path() {
        return Some(path);
    }
    installed_in(&dir()?)
}

/// Look for a newer adapter in the background, unless a jar of one's own is
/// set. Called once at startup, so the first game rarely waits for anything.
pub fn prefetch() {
    if override_path().is_some() {
        return;
    }
    let Some(dir) = dir() else {
        return;
    };
    tokio::spawn(async move {
        if let Err(reason) = refresh(&dir, Need::Recheck).await {
            tracing::warn!(%reason, "could not look for a newer Java ICE adapter");
        }
    });
}

/// The jar the next game starts on.
///
/// Never waits on the network when there is a jar on disk: that one is used,
/// and the newest release is looked for behind it when the last look is old,
/// for the game after. With none on disk this waits for the download, up to
/// [`FIRST_DOWNLOAD_WAIT`].
pub async fn jar_for_launch() -> Result<PathBuf, String> {
    if let Some(path) = override_path() {
        return Ok(path);
    }
    let dir = dir().ok_or("the client has no data folder to keep the ICE adapter in")?;
    if let Some(jar) = installed_in(&dir) {
        let behind = dir.clone();
        tokio::spawn(async move {
            if let Err(reason) = refresh(&behind, Need::Recheck).await {
                tracing::warn!(%reason, "could not look for a newer Java ICE adapter");
            }
        });
        return Ok(jar);
    }

    tracing::info!("no Java ICE adapter downloaded yet; fetching the newest release");
    // A task of its own, so that a wait that runs out does not take the
    // download with it: the next game start finds the jar.
    let fetch = tokio::spawn({
        let dir = dir.clone();
        async move { refresh(&dir, Need::AnyJar).await }
    });
    match tokio::time::timeout(FIRST_DOWNLOAD_WAIT, fetch).await {
        Ok(Ok(Ok(jar))) => Ok(jar),
        Ok(Ok(Err(reason))) => Err(format!(
            "the Java ICE adapter could not be downloaded ({reason})"
        )),
        Ok(Err(_)) => Err("the Java ICE adapter download stopped unexpectedly".into()),
        Err(_) => Err(format!(
            "the Java ICE adapter is still downloading after {} seconds; try again in a moment",
            FIRST_DOWNLOAD_WAIT.as_secs()
        )),
    }
}

fn override_path() -> Option<PathBuf> {
    std::env::var(OVERRIDE_ENV)
        .ok()
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Need {
    /// Ask GitHub unless it was asked within [`RECHECK_AFTER`].
    Recheck,
    /// Any verified jar will do; ask GitHub only when there is none.
    AnyJar,
}

/// One look at a time: two would write the same `.partial`. Holds when the
/// last look started, whatever it found.
static LOOKING: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);

/// Ask GitHub for the newest release, download it if it is not on disk yet,
/// and return its jar. Returns the jar on disk instead when `need` says the
/// network is not wanted.
async fn refresh(dir: &Path, need: Need) -> Result<PathBuf, String> {
    let mut last_look = LOOKING.lock().await;
    let on_disk = installed_in(dir);
    match (need, &on_disk) {
        // Whoever held the lock may have just downloaded one.
        (Need::AnyJar, Some(jar)) => return Ok(jar.clone()),
        (Need::Recheck, Some(jar)) if last_look.is_some_and(|at| at.elapsed() < RECHECK_AFTER) => {
            return Ok(jar.clone());
        }
        _ => {}
    }
    // Before the look, so that a failing one is not retried for every game.
    *last_look = Some(Instant::now());

    let http = crate::infra::http::https_only_download_client();
    let release = tokio::time::timeout(LOOKUP_TIMEOUT, latest_release(&http))
        .await
        .map_err(|_| "GitHub did not answer in time".to_string())??;
    let pick = pick_asset(&release)?;
    let target = dir.join(jar_name(&release.tag_name));
    if !target.is_file() {
        download(&http, &pick, dir, &target).await?;
        tracing::info!(version = %release.tag_name, "downloaded the Java ICE adapter");
    }
    // Only a preference between jars that are all verified: a failure to
    // record it costs nothing but which of them the next game picks.
    if let Err(error) = std::fs::write(dir.join(CURRENT_FILE), &release.tag_name) {
        tracing::warn!(%error, "could not record the Java ICE adapter's version");
    }
    prune(dir, &target);
    Ok(target)
}

async fn latest_release(http: &reqwest::Client) -> Result<Release, String> {
    http.get(LATEST_RELEASE_URL)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| {
            format!(
                "could not reach the adapter's releases: {}",
                crate::infra::http::describe_transport_error(&error)
            )
        })?
        .error_for_status()
        .map_err(|error| format!("the adapter's releases answered {error}"))?
        .json()
        .await
        .map_err(|error| format!("could not read the adapter's newest release: {error}"))
}

/// Stream the asset to `<target>.partial`, hashing it on the way, and rename
/// it into place only when it is whole and matches the published digest.
async fn download(
    http: &reqwest::Client,
    pick: &Pick,
    dir: &Path,
    target: &Path,
) -> Result<(), String> {
    let response = http
        .get(&pick.url)
        .send()
        .await
        .map_err(|error| {
            format!(
                "could not download the adapter: {}",
                crate::infra::http::describe_transport_error(&error)
            )
        })?
        .error_for_status()
        .map_err(|error| format!("the adapter download answered {error}"))?;
    if response
        .content_length()
        .is_some_and(|size| size > MAX_JAR_BYTES)
    {
        return Err("the adapter download is larger than an adapter can be".into());
    }

    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|error| format!("could not create {}: {error}", dir.display()))?;
    let partial = partial_path(target);
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|error| format!("could not write the adapter: {error}"))?;

    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    let mut received = 0u64;
    let mut head = Vec::with_capacity(4);
    let mut stream = response.bytes_stream();
    use futures_util::StreamExt as _;
    use tokio::io::AsyncWriteExt as _;
    let written: Result<(), String> = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|error| {
                format!(
                    "the adapter download failed: {}",
                    crate::infra::http::describe_transport_error(&error)
                )
            })?;
            received = received
                .checked_add(chunk.len() as u64)
                .filter(|total| *total <= MAX_JAR_BYTES)
                .ok_or("the adapter download is larger than an adapter can be")?;
            if head.len() < 4 {
                let wanted = (4 - head.len()).min(chunk.len());
                head.extend_from_slice(&chunk[..wanted]);
            }
            sha2::Digest::update(&mut hasher, &chunk);
            file.write_all(&chunk)
                .await
                .map_err(|error| format!("could not write the adapter: {error}"))?;
        }
        file.flush()
            .await
            .map_err(|error| format!("could not finish writing the adapter: {error}"))
    }
    .await;
    drop(file);

    let digest: [u8; 32] = sha2::Digest::finalize(hasher).into();
    let verdict = written.and_then(|()| {
        if digest != pick.sha256 {
            Err(
                "the downloaded adapter does not match the checksum published with the release"
                    .into(),
            )
        } else if !is_jar(&head) {
            Err("the adapter download is not a jar".into())
        } else {
            Ok(())
        }
    });
    if let Err(reason) = verdict {
        // Never renamed into place, so it can neither run nor be reused.
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(reason);
    }
    if let Err(error) = tokio::fs::rename(&partial, target).await {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!("could not install the adapter: {error}"));
    }
    Ok(())
}

/// Remove every other downloaded adapter. Best effort: Windows keeps a jar a
/// running adapter has open, and that one goes on a later look instead.
fn prune(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_adapter = entry.file_name().to_str().and_then(tag_of_jar).is_some();
        if is_adapter && path != keep && entry.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// The jar the next game should start on: the release recorded as the newest,
/// if it is on disk, and otherwise the highest version there is.
fn installed_in(dir: &Path) -> Option<PathBuf> {
    let recorded = std::fs::read_to_string(dir.join(CURRENT_FILE)).unwrap_or_default();
    let recorded = recorded.trim();
    if is_plain_tag(recorded) {
        let jar = dir.join(jar_name(recorded));
        if jar.is_file() {
            return Some(jar);
        }
    }
    let entries = std::fs::read_dir(dir).ok()?;
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_owned();
            let tag = tag_of_jar(&name)?.to_owned();
            Some((version_key(&tag), tag, entry.path()))
        })
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)))
        .map(|(_, _, path)| path)
}

/// The name a release's jar is kept under. The tag is the version, as the
/// release names its assets: `3.4.2`, or `v3.4.0` for that one release.
fn jar_name(tag: &str) -> String {
    format!("faf-ice-adapter-{tag}.jar")
}

/// The temporary file a jar is written to before it is renamed into place.
fn partial_path(target: &Path) -> PathBuf {
    let mut name = target.as_os_str().to_owned();
    name.push(".partial");
    PathBuf::from(name)
}

/// The tag in a name [`jar_name`] made, or `None` for any other file.
fn tag_of_jar(name: &str) -> Option<&str> {
    name.strip_prefix("faf-ice-adapter-")
        .and_then(|rest| rest.strip_suffix(".jar"))
        .filter(|tag| is_plain_tag(tag))
}

/// Whether `name` is a download [`download`] left unfinished, for the startup
/// sweep.
pub(crate) fn is_partial_download(name: &str) -> bool {
    name.strip_suffix(".partial").and_then(tag_of_jar).is_some()
}

/// The numbers in a tag, for ordering: `v3.4.0` and `3.4.0` are equal, and
/// `3.10.0` is after `3.9.0`. Whatever follows the numbers is left to the
/// tie-break.
fn version_key(tag: &str) -> Vec<u64> {
    tag.trim_start_matches(['v', 'V'])
        .split(['.', '-'])
        .map_while(|part| part.parse().ok())
        .collect()
}

/// A tag that can only ever be one path segment: `3.4.2`, never `../x`.
fn is_plain_tag(tag: &str) -> bool {
    crate::infra::fa_debugger::is_plain_tag(tag)
}

/// Every jar is a zip archive, and every zip archive starts this way. Not a
/// check of what the jar is, which the digest answers, but of having been
/// handed one at all.
fn is_jar(head: &[u8]) -> bool {
    head.starts_with(b"PK\x03\x04")
}

#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
struct Asset {
    name: String,
    #[serde(default)]
    digest: Option<String>,
}

/// What to download, and what it must hash to.
#[derive(Debug, PartialEq, Eq)]
struct Pick {
    url: String,
    sha256: [u8; 32],
}

/// The release's platform-independent jar. Since 3.4.2 that is
/// `faf-ice-adapter-<tag>.jar`; `-nojfx` is the name the Java client asks
/// for, the same bytes since 3.4.2, and taken when the plain one is missing.
/// The per-platform `-win` and `-linux` jars bundle JavaFX for windows the
/// adapter no longer has, and are never taken.
fn pick_asset(release: &Release) -> Result<Pick, String> {
    let tag = &release.tag_name;
    if !is_plain_tag(tag) {
        return Err(format!(
            "the adapter's newest release has a tag this client does not accept: {tag:?}"
        ));
    }
    let wanted = [
        format!("faf-ice-adapter-{tag}.jar"),
        format!("faf-ice-adapter-{tag}-nojfx.jar"),
    ];
    let asset = wanted
        .iter()
        .find_map(|name| release.assets.iter().find(|asset| &asset.name == name))
        .ok_or_else(|| {
            format!("the adapter's newest release, {tag}, has no jar this client runs")
        })?;
    let sha256 = asset
        .digest
        .as_deref()
        .and_then(crate::infra::client_update::sha256_digest)
        .ok_or_else(|| {
            format!("the adapter's newest release, {tag}, publishes no checksum for its jar")
        })?;
    Ok(Pick {
        url: format!("{DOWNLOAD_PREFIX}{tag}/{}", asset.name),
        sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEX: &str = "b54b8b6fe798830ef39eb6c385eab6f430cfda0321a75412c4bf1eadfc88b19c";

    fn release(tag: &str, assets: &[(&str, Option<&str>)]) -> Release {
        Release {
            tag_name: tag.into(),
            assets: assets
                .iter()
                .map(|(name, digest)| Asset {
                    name: (*name).into(),
                    digest: digest.map(str::to_owned),
                })
                .collect(),
        }
    }

    #[test]
    fn the_plain_jar_is_taken_from_faforevers_repository_with_its_checksum() {
        let digest = format!("sha256:{HEX}");
        let pick = pick_asset(&release(
            "3.4.2",
            &[
                ("faf-ice-adapter-3.4.2-linux.jar", Some(&digest)),
                ("faf-ice-adapter-3.4.2-nojfx.jar", Some(&digest)),
                ("faf-ice-adapter-3.4.2.jar", Some(&digest)),
            ],
        ))
        .expect("a jar");
        assert_eq!(
            pick.url,
            "https://github.com/FAForever/java-ice-adapter/releases/download/3.4.2/faf-ice-adapter-3.4.2.jar"
        );
        assert_eq!(
            Some(pick.sha256),
            crate::infra::client_update::sha256_digest(&digest)
        );
    }

    #[test]
    fn the_nojfx_jar_stands_in_for_a_missing_plain_one() {
        let digest = format!("sha256:{HEX}");
        let pick = pick_asset(&release(
            "3.5.0",
            &[
                ("faf-ice-adapter-3.5.0-win.jar", Some(&digest)),
                ("faf-ice-adapter-3.5.0-nojfx.jar", Some(&digest)),
            ],
        ))
        .expect("a jar");
        assert!(pick.url.ends_with("/3.5.0/faf-ice-adapter-3.5.0-nojfx.jar"));
    }

    #[test]
    fn a_release_without_a_runnable_jar_or_a_checksum_is_refused() {
        let digest = format!("sha256:{HEX}");
        assert!(pick_asset(&release(
            "3.5.0",
            &[("faf-ice-adapter-3.5.0-win.jar", Some(&digest))]
        ))
        .is_err());
        assert!(pick_asset(&release("3.5.0", &[("faf-ice-adapter-3.5.0.jar", None)])).is_err());
        assert!(pick_asset(&release(
            "3.5.0",
            &[("faf-ice-adapter-3.5.0.jar", Some("sha512:abc"))]
        ))
        .is_err());
    }

    #[test]
    fn a_tag_that_could_leave_its_path_segment_is_refused() {
        let digest = format!("sha256:{HEX}");
        for tag in ["../3.4.2", "3.4.2/x", "", ".."] {
            let name = format!("faf-ice-adapter-{tag}.jar");
            assert!(
                pick_asset(&release(tag, &[(&name, Some(&digest))])).is_err(),
                "{tag:?}"
            );
        }
    }

    #[test]
    fn the_release_answer_is_read_as_github_sends_it() {
        let release: Release = serde_json::from_str(&format!(
            r#"{{"tag_name":"3.4.2","prerelease":false,"assets":[{{"name":"faf-ice-adapter-3.4.2.jar","size":17201698,"digest":"sha256:{HEX}"}}]}}"#
        ))
        .expect("GitHub's release JSON");
        assert!(pick_asset(&release).is_ok());
    }

    #[test]
    fn versions_order_by_their_numbers() {
        assert!(version_key("3.10.0") > version_key("3.9.0"));
        assert_eq!(version_key("v3.4.0"), version_key("3.4.0"));
        assert!(version_key("3.4.2") > version_key("v3.4.0"));
    }

    #[test]
    fn the_recorded_release_wins_over_a_higher_one_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("faf-ice-adapter-3.4.2.jar"), b"PK").unwrap();
        std::fs::write(dir.path().join("faf-ice-adapter-3.4.1.jar"), b"PK").unwrap();
        assert_eq!(
            installed_in(dir.path()),
            Some(dir.path().join("faf-ice-adapter-3.4.2.jar"))
        );
        std::fs::write(dir.path().join(CURRENT_FILE), "3.4.1").unwrap();
        assert_eq!(
            installed_in(dir.path()),
            Some(dir.path().join("faf-ice-adapter-3.4.1.jar"))
        );
    }

    #[test]
    fn an_unfinished_download_is_never_taken_for_a_jar() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("faf-ice-adapter-3.4.2.jar.partial"), b"PK").unwrap();
        assert_eq!(installed_in(dir.path()), None);
        assert!(is_partial_download("faf-ice-adapter-3.4.2.jar.partial"));
        assert!(!is_partial_download("faf-ice-adapter-3.4.2.jar"));
        assert!(!is_partial_download("faf-ice-adapter-../x.jar.partial"));
        assert!(!is_partial_download("something-else.partial"));
    }

    #[test]
    fn pruning_keeps_the_new_jar_and_what_is_not_an_adapter() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "faf-ice-adapter-3.4.1.jar",
            "faf-ice-adapter-3.4.2.jar",
            CURRENT_FILE,
            "notes.txt",
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        let keep = dir.path().join("faf-ice-adapter-3.4.2.jar");
        prune(dir.path(), &keep);
        assert!(keep.exists());
        assert!(!dir.path().join("faf-ice-adapter-3.4.1.jar").exists());
        assert!(dir.path().join(CURRENT_FILE).exists());
        assert!(dir.path().join("notes.txt").exists());
    }

    #[test]
    fn only_a_zip_archive_counts_as_a_jar() {
        assert!(is_jar(b"PK\x03\x04rest"));
        assert!(!is_jar(b"<!DOCTYPE html>"));
        assert!(!is_jar(b"PK"));
    }
}
