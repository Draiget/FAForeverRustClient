//! What the 3D view draws an installed map from: the map file's own account of
//! its ground, light, water, decals, sky and props, and the textures and
//! meshes those name.
//!
//! The game finds a path such as `/env/evergreen/layers/grass001_albedo.dds`
//! in its archives, and the first folder says which one: `env.nx2` as FAF
//! ships it, then the original game's `env.scd`. `/maps/...` is a file in the
//! maps folder, or in the original game's. This looks in the same places in
//! the same order. No archive stays open between two calls, because an open
//! one could not be replaced by a game update.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use faf_domain::native::{MapScene, PropLod, PropModel};
use faf_domain::protocol::blueprint::{parse_blueprint, LuaTable, LuaValue};
use faf_domain::protocol::scmap_scene::{parse_scene, MapProp, ScmapScene};

/// The largest `.scmap` read. An 81 km map is a few hundred megabytes; more
/// is not a map.
const MAX_SCMAP_BYTES: u64 = 768 * 1024 * 1024;
/// A 4096 by 4096 texture without compression, with its smaller copies.
const MAX_ASSET_BYTES: u64 = 96 * 1024 * 1024;
const MAX_BLUEPRINT_BYTES: u64 = 256 * 1024;
/// What one answer to [`map_scene_assets`] may hold.
const MAX_ANSWER_BYTES: usize = 512 * 1024 * 1024;
const MAX_ASSETS_PER_CALL: usize = 64;

/// The archives something on a map can come from.
const ARCHIVES: [&str; 7] = [
    "env",
    "textures",
    "meshes",
    "units",
    "props",
    "projectiles",
    "effects",
];

/// How a prop's mesh is drawn where its blueprint gives no distance.
const DEFAULT_CUT_OFF: f64 = 1000.0;

/// Says in the answer that a file does not exist.
const MISSING: u32 = u32::MAX;

/// The map `folder_name` as the 3D view needs it, for the game install whose
/// executable is `game_path`.
pub fn map_scene(folder_name: &str, game_path: &str) -> Result<MapScene, String> {
    let bytes = read_scmap(folder_name)?;
    let scene = parse_scene(&bytes)?;
    let mut files = GameFiles::new(game_path);
    let props = distinct_blueprints(&scene.props)
        .iter()
        .map(|path| prop_model(&mut files, path))
        .collect();
    Ok(MapScene {
        width: scene.width,
        height: scene.height,
        height_scale: scene.height_scale,
        shader: scene.shader,
        environment_cubes: scene.environment_cubes,
        light: scene.light,
        water: scene.water,
        albedo: scene.albedo,
        normals: scene.normals,
        decals: scene.decals,
        sky: scene.sky,
        props,
    })
}

/// The large blocks of the same map: how many bytes each has, as six
/// little-endian `u32`, then the props, the heights, the two masks, the foam
/// and the flatness, each filled up to a multiple of four.
///
/// A prop is sixteen words: the number of its model in [`MapScene::props`],
/// then its place, its three axes and its scale as `f32`.
pub fn map_scene_data(folder_name: &str) -> Result<Vec<u8>, String> {
    let bytes = read_scmap(folder_name)?;
    Ok(pack_scene(&parse_scene(&bytes)?))
}

fn pack_scene(scene: &ScmapScene) -> Vec<u8> {
    let numbers: HashMap<String, u32> = distinct_blueprints(&scene.props)
        .into_iter()
        .zip(0..)
        .collect();
    let mut props = Vec::with_capacity(scene.props.len() * 64);
    for prop in &scene.props {
        let number = numbers.get(&key_of(&prop.blueprint)).copied().unwrap_or(0);
        props.extend_from_slice(&number.to_le_bytes());
        for value in prop
            .position
            .iter()
            .chain(prop.axes.iter().flatten())
            .chain(&prop.scale)
        {
            props.extend_from_slice(&value.to_le_bytes());
        }
    }
    let heights: Vec<u8> = scene
        .heights
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    let blocks: [&[u8]; 6] = [
        &props,
        &heights,
        scene.mask_low,
        scene.mask_high,
        scene.water_foam,
        scene.water_flatness,
    ];
    pack(&blocks.map(Some))
}

/// The files at `paths`, in one answer: how many bytes each has as a
/// little-endian `u32` (all ones for a file that does not exist), then the
/// files, each filled up to a multiple of four.
///
/// The paths come from the map file through the page, so only textures and
/// meshes are read, and only from the archives and the maps folders.
pub fn map_scene_assets(paths: &[String], game_path: &str) -> Result<Vec<u8>, String> {
    if paths.len() > MAX_ASSETS_PER_CALL {
        return Err("too many files at once".into());
    }
    let mut files = GameFiles::new(game_path);
    let mut found = Vec::with_capacity(paths.len());
    let mut total = 0usize;
    for path in paths {
        let wanted = AssetPath::parse(path).filter(|path| path.ends_in(&[".dds", ".scm"]));
        let bytes = wanted.and_then(|path| files.read(&path, MAX_ASSET_BYTES));
        total += bytes.as_ref().map_or(0, Vec::len);
        if total > MAX_ANSWER_BYTES {
            return Err("the map's files are implausibly large".into());
        }
        found.push(bytes);
    }
    let blocks: Vec<Option<&[u8]>> = found.iter().map(Option::as_deref).collect();
    Ok(pack(&blocks))
}

fn pack(blocks: &[Option<&[u8]>]) -> Vec<u8> {
    let size = |block: &Option<&[u8]>| block.map_or(0, |bytes| bytes.len().next_multiple_of(4));
    let mut out = Vec::with_capacity(blocks.len() * 4 + blocks.iter().map(size).sum::<usize>());
    for block in blocks {
        let length = block.map_or(MISSING, |bytes| bytes.len() as u32);
        out.extend_from_slice(&length.to_le_bytes());
    }
    for bytes in blocks.iter().flatten() {
        out.extend_from_slice(bytes);
        out.resize(out.len().next_multiple_of(4), 0);
    }
    out
}

/// The map file of an installed map, or of one that came with the game.
///
/// [`super::map_markers::installed_map`] checks the name and refuses a map
/// whose layout the generator hides.
fn read_scmap(folder_name: &str) -> Result<Vec<u8>, String> {
    let shipped = || {
        let game = super::game_updater::find_retail_install()?;
        super::official_map_preview::scmap_path(&game, folder_name)
    };
    let path = match super::map_markers::installed_map(&super::maps::maps_dir(), folder_name) {
        Ok(map) => map.scmap,
        Err(error) => shipped().ok_or(error)?,
    };
    read_file(&path, MAX_SCMAP_BYTES).ok_or_else(|| "could not read the map file".to_string())
}

fn read_file(path: &Path, limit: u64) -> Option<Vec<u8>> {
    if std::fs::metadata(path).ok()?.len() > limit {
        tracing::warn!(path = %path.display(), "a map's file is implausibly large");
        return None;
    }
    std::fs::read(path).ok()
}

/// A blueprint's name without the ways of writing it that mean the same.
fn key_of(blueprint: &str) -> String {
    blueprint.replace('\\', "/").to_ascii_lowercase()
}

/// Every blueprint the props name, in the order they first do.
fn distinct_blueprints(props: &[MapProp]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    props
        .iter()
        .map(|prop| key_of(&prop.blueprint))
        .filter(|key| seen.insert(key.clone()))
        .collect()
}

fn prop_model(files: &mut GameFiles, path: &str) -> PropModel {
    let nothing = PropModel {
        scale: 1.0,
        lods: Vec::new(),
    };
    let Some(blueprint) = files.blueprint(path) else {
        return nothing;
    };
    let scale = blueprint
        .number(&["Display", "UniformScale"])
        .unwrap_or(1.0) as f32;
    if let Some(lods) = blueprint.table(&["Display", "Mesh", "LODs"]) {
        return PropModel {
            scale,
            lods: prop_lods(lods, path),
        };
    }
    // The mesh can be a blueprint of its own.
    let Some(mesh) = blueprint.string(&["Display", "MeshBlueprint"]) else {
        return nothing;
    };
    let mesh = resolve(mesh, path);
    let lods = files
        .blueprint(&mesh)
        .and_then(|table| Some(prop_lods(table.table(&["LODs"])?, &mesh)))
        .unwrap_or_default();
    PropModel { scale, lods }
}

/// The levels of detail of the mesh blueprint at `path`, with the names the
/// engine makes up where the blueprint leaves one out
/// (`RMeshBlueprintLOD::Init` in Draiget/faf-re).
fn prop_lods(lods: &LuaTable, path: &str) -> Vec<PropLod> {
    let family = path.rfind('_').map_or(path, |end| &path[..end]);
    lods.sequence()
        .filter_map(LuaValue::as_table)
        .enumerate()
        .map(|(index, lod)| {
            let file = |field: &str, ending: String| match lod.string(&[field]) {
                Some(name) if !name.is_empty() => resolve(name, path),
                _ => format!("{family}{ending}"),
            };
            PropLod {
                mesh: file("MeshName", format!("_lod{index}.scm")),
                albedo: file("AlbedoName", "_albedo.dds".into()),
                normals: file("NormalsName", "_normalsTS.dds".into()),
                specular: file("SpecularName", "_SpecTeam.dds".into()),
                shader: lod.string(&["ShaderName"]).unwrap_or_default().to_owned(),
                cut_off: lod.number(&["LODCutoff"]).unwrap_or(DEFAULT_CUT_OFF) as f32,
            }
        })
        .collect()
}

/// `name` as the file at `base` means it: from the game's root where it begins
/// with a slash, else beside that file.
fn resolve(name: &str, base: &str) -> String {
    let name = name.replace('\\', "/");
    if name.starts_with('/') {
        return name;
    }
    let folder = base.rfind('/').map_or("", |end| &base[..end]);
    format!("{folder}/{name}")
}

/// A game path in its parts, each a plain name.
#[derive(Debug, Clone, PartialEq)]
struct AssetPath(Vec<String>);

impl AssetPath {
    /// `None` for a path that leaves the game's root or is no path at all.
    fn parse(path: &str) -> Option<Self> {
        let mut parts: Vec<String> = Vec::new();
        for part in path.split(['/', '\\']) {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                _ if part.contains([':', '\0']) => return None,
                _ => parts.push(part.to_ascii_lowercase()),
            }
        }
        (parts.len() > 1).then_some(Self(parts))
    }

    fn ends_in(&self, endings: &[&str]) -> bool {
        self.0
            .last()
            .is_some_and(|name| endings.iter().any(|ending| name.ends_with(ending)))
    }
}

struct OpenArchive {
    zip: zip::ZipArchive<BufReader<File>>,
    /// Where each file is, by its name in lower case: the archives and the
    /// maps do not agree on the case.
    index: HashMap<String, usize>,
}

/// The game's files, for the length of one call.
struct GameFiles {
    maps: Vec<PathBuf>,
    /// FAF's `gamedata`, then the original game's, with their endings.
    gamedata: Vec<(PathBuf, &'static str)>,
    open: HashMap<PathBuf, Option<OpenArchive>>,
}

impl GameFiles {
    fn new(game_path: &str) -> Self {
        let retail = super::game_updater::find_retail_install();
        let faf = super::unit_icons::install_dir_of(game_path);
        let mut maps = vec![super::maps::maps_dir()];
        maps.extend(retail.iter().map(|dir| dir.join("maps")));
        let gamedata = faf
            .map(|dir| (dir.join("gamedata"), "nx2"))
            .into_iter()
            .chain(retail.map(|dir| (dir.join("gamedata"), "scd")))
            .collect();
        Self {
            maps,
            gamedata,
            open: HashMap::new(),
        }
    }

    fn read(&mut self, path: &AssetPath, limit: u64) -> Option<Vec<u8>> {
        let (root, rest) = path.0.split_first()?;
        if root == "maps" {
            return self
                .maps
                .iter()
                .find_map(|maps| read_file(&find_in(maps, rest)?, limit));
        }
        if !ARCHIVES.contains(&root.as_str()) {
            return None;
        }
        let name = path.0.join("/");
        let archives: Vec<PathBuf> = self
            .gamedata
            .iter()
            .map(|(dir, ending)| dir.join(format!("{root}.{ending}")))
            .collect();
        archives
            .into_iter()
            .find_map(|archive| self.read_from(archive, &name, limit))
    }

    fn read_from(&mut self, archive: PathBuf, name: &str, limit: u64) -> Option<Vec<u8>> {
        let open = self
            .open
            .entry(archive)
            .or_insert_with_key(|path| open_archive(path))
            .as_mut()?;
        let entry = open.zip.by_index(*open.index.get(name)?).ok()?;
        if entry.size() > limit {
            return None;
        }
        // The size is what the archive claims, so the reading is bound too.
        let mut bytes = Vec::with_capacity(entry.size() as usize);
        entry.take(limit).read_to_end(&mut bytes).ok()?;
        Some(bytes)
    }

    fn blueprint(&mut self, path: &str) -> Option<LuaTable> {
        let path = AssetPath::parse(path).filter(|path| path.ends_in(&[".bp"]))?;
        let bytes = self.read(&path, MAX_BLUEPRINT_BYTES)?;
        parse_blueprint(&String::from_utf8_lossy(&bytes)).ok()
    }
}

fn open_archive(path: &Path) -> Option<OpenArchive> {
    let file = File::open(path).ok()?;
    // The game's archives begin with their first file. Without being told so,
    // the reader searches the whole gigabyte for a place it might begin.
    let config = zip::read::Config {
        archive_offset: zip::read::ArchiveOffset::Known(0),
    };
    match zip::ZipArchive::with_config(config, BufReader::new(file)) {
        Ok(zip) => {
            let index = (0..zip.len())
                .filter_map(|at| {
                    let name = zip.name_for_index(at)?.ok()?.replace('\\', "/");
                    Some((name.trim_start_matches('/').to_ascii_lowercase(), at))
                })
                .collect();
            Some(OpenArchive { zip, index })
        }
        Err(error) => {
            tracing::warn!(archive = %path.display(), %error, "could not read a game archive");
            None
        }
    }
}

/// The file at `parts` below `folder`, whatever case its names are in.
fn find_in(folder: &Path, parts: &[String]) -> Option<PathBuf> {
    parts.iter().try_fold(folder.to_path_buf(), |at, part| {
        super::official_map_preview::entry_named(&at, part)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_stays_below_the_games_root() {
        let parts = |path: &str| AssetPath::parse(path).map(|path| path.0.join("/"));
        assert_eq!(
            parts("/env/Evergreen/Props/Trees/Groups/../Pine06_albedo.dds").as_deref(),
            Some("env/evergreen/props/trees/pine06_albedo.dds")
        );
        assert_eq!(parts("\\env\\a.dds").as_deref(), Some("env/a.dds"));
        assert_eq!(parts("/env/../../secret.dds"), None);
        assert_eq!(parts("/maps/C:/secret.dds"), None);
        assert_eq!(parts("a.dds"), None);
    }

    #[test]
    fn only_textures_and_meshes_are_handed_out() {
        let answer = map_scene_assets(&["/maps/some_map/some_map_save.lua".into()], "").unwrap();
        assert_eq!(answer, MISSING.to_le_bytes());
    }

    #[test]
    fn blocks_are_filled_up_to_whole_words() {
        let packed = pack(&[Some(&[1, 2, 3][..]), None, Some(&[4][..])]);
        assert_eq!(packed[0..4], 3u32.to_le_bytes());
        assert_eq!(packed[4..8], MISSING.to_le_bytes());
        assert_eq!(packed[8..12], 1u32.to_le_bytes());
        assert_eq!(packed[12..], [1, 2, 3, 0, 4, 0, 0, 0]);
    }

    #[test]
    fn a_lod_gets_the_engines_names_where_it_has_none() {
        let blueprint = parse_blueprint(
            "PropBlueprint { Display = { Mesh = { LODs = {
                { LODCutoff = 100, ShaderName = 'NormalMappedAlpha' },
                { AlbedoName = '../Pine_albedo.dds', MeshName = '/meshes/a.scm' },
            } } } }",
        )
        .unwrap();
        let lods = prop_lods(
            blueprint.table(&["Display", "Mesh", "LODs"]).unwrap(),
            "/env/trees/pine06_s1_prop.bp",
        );
        assert_eq!(lods[0].mesh, "/env/trees/pine06_s1_lod0.scm");
        assert_eq!(lods[0].normals, "/env/trees/pine06_s1_normalsTS.dds");
        assert_eq!(lods[0].cut_off, 100.0);
        assert_eq!(lods[1].mesh, "/meshes/a.scm");
        assert_eq!(lods[1].albedo, "/env/trees/../Pine_albedo.dds");
        assert_eq!(lods[1].cut_off, 1000.0);
    }
}
