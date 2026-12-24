//! Everything a `.scmap` says about how its map looks: the ground's layers and
//! their masks, the light, the water, the decals, the sky and the props with
//! the way each one is turned.
//!
//! This is the one walk through the file. [`super::scmap`] keeps the few parts
//! of it the pathing and the reclaim need. The blocks nothing draws from (the
//! preview, the decal groups, the normal map the engine throws away and makes
//! again from the heightmap) are stepped over field by field.
//!
//! The layout is faf-workshop's `ScmapParser.cs` (Garanas/faf-workshop, MIT),
//! which reads versions 53, 56 and 60 the way the engine does; what each value
//! means to the picture is `CWldMap` and the renderers in Draiget/faf-re.

use serde::Serialize;
use specta::Type;

use super::scmap::{Reader, MAGIC, MAX_SIDE, PREVIEW_MAGIC, SUPPORTED_VERSIONS};

/// How many ground layers a map has: the lower one, eight strata and the upper.
pub const ALBEDO_LAYERS: usize = 10;
/// The upper layer has no normal map.
pub const NORMAL_LAYERS: usize = 9;

/// A whole map file. The large blocks stay slices of the file.
#[derive(Debug, Clone, PartialEq)]
pub struct ScmapScene<'a> {
    pub version: i32,
    /// In ogrids.
    pub width: u32,
    pub height: u32,
    pub height_scale: f32,
    /// `(width + 1) * (height + 1)` samples, row by row.
    pub heights: Vec<u16>,
    /// The terrain shader's technique, `TTerrainXP`.
    pub shader: String,
    pub sky_cube: String,
    pub environment_cubes: Vec<EnvironmentCube>,
    pub light: MapLight,
    pub water: MapWater,
    pub albedo: Vec<GroundLayer>,
    pub normals: Vec<GroundLayer>,
    pub decals: Vec<MapDecal>,
    /// The masks of strata 0 to 3 and 4 to 7, as DDS files.
    pub mask_low: &'a [u8],
    pub mask_high: &'a [u8],
    /// Foam and flatness, `(width / 2) * (height / 2)` bytes each.
    pub water_foam: &'a [u8],
    pub water_flatness: &'a [u8],
    pub terrain_types: &'a [u8],
    /// Only version 58 and later files carry one.
    pub sky: Option<MapSky>,
    pub props: Vec<MapProp>,
}

/// The reflections of a kind of thing: `<default>`, `<aeon>` and so on.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCube {
    pub name: String,
    pub texture: String,
}

/// One ground texture and how many ogrids it spans before it repeats.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GroundLayer {
    pub texture: String,
    pub scale: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapLight {
    pub multiplier: f32,
    pub sun_direction: [f32; 3],
    pub sun_ambience: [f32; 3],
    pub sun_colour: [f32; 3],
    pub shadow_fill: [f32; 3],
    pub specular: [f32; 4],
    pub bloom: f32,
    pub fog_colour: [f32; 3],
    pub fog_start: f32,
    pub fog_end: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapWater {
    pub present: bool,
    pub elevation: f32,
    pub elevation_deep: f32,
    pub elevation_abyss: f32,
    pub surface_colour: [f32; 3],
    pub colour_lerp: [f32; 2],
    pub refraction_scale: f32,
    pub unit_reflection: f32,
    pub sky_reflection: f32,
    pub sun_shininess: f32,
    pub sun_direction: [f32; 3],
    pub sun_colour: [f32; 3],
    pub sun_reflection: f32,
    pub cube: String,
    pub ramp: String,
    /// Four normal maps that move over each other.
    pub waves: Vec<MapWaveLayer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapWaveLayer {
    pub texture: String,
    pub repeat: f32,
    pub movement: [f32; 2],
}

/// A picture laid on the ground. `kind` is the engine's number for what it
/// changes: 1 colour, 2 and 7 normals, 4 colour on the water, 6 glow, 8 a
/// glowing mask, 9 colour lit as the expansion does.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapDecal {
    pub kind: i32,
    pub textures: Vec<String>,
    pub scale: [f32; 3],
    pub position: [f32; 3],
    pub rotation: [f32; 3],
    /// It fades out towards this distance, and in from `near_cut_off`.
    pub cut_off: f32,
    pub near_cut_off: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapSky {
    pub position: [f32; 3],
    pub horizon_height: f32,
    pub scale: f32,
    /// The angle above the horizon at which the dome begins.
    pub start_angle: f32,
    pub segments_around: i32,
    pub segments_up: i32,
    pub zenith_height: f32,
    pub horizon_colour: [f32; 3],
    pub zenith_colour: [f32; 3],
    pub glow_multiplier: f32,
    pub albedo: String,
    pub glow: String,
    pub planets: Vec<MapPlanet>,
    pub cirrus_multiplier: f32,
    pub cirrus_colour: [f32; 3],
    pub cirrus: String,
    /// Always four.
    pub cirrus_layers: Vec<MapCirrusLayer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapPlanet {
    pub position: [f32; 3],
    pub rotation: f32,
    pub scale: [f32; 2],
    pub uv: [f32; 4],
}

#[derive(Debug, Clone, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MapCirrusLayer {
    pub frequency: [f32; 2],
    pub speed: f32,
    pub direction: [f32; 2],
}

/// A prop as it stands on the map.
#[derive(Debug, Clone, PartialEq)]
pub struct MapProp {
    /// As the file spells it: `/env/evergreen/props/trees/pine06_s1_prop.bp`.
    pub blueprint: String,
    pub position: [f32; 3],
    /// Where the prop's own axes point.
    pub axes: [[f32; 3]; 3],
    pub scale: [f32; 3],
}

/// Read a whole `.scmap`. Every byte must belong to it.
pub fn parse_scene(bytes: &[u8]) -> Result<ScmapScene<'_>, String> {
    let mut r = Reader { bytes, at: 0 };

    if r.i32()? != MAGIC {
        return Err("not a map file".into());
    }
    let major = r.i32()?;
    if major != 2 {
        return Err(format!("unknown major version {major}"));
    }
    // The preview's header: its magic and version, the terrain's size as two
    // floats (the heightmap repeats it), a name in UTF-16 up to a zero, and
    // (tag, value) pairs.
    if r.u32()? != PREVIEW_MAGIC {
        return Err("the preview's header is missing".into());
    }
    let preview_version = r.i32()?;
    if preview_version != 2 {
        return Err(format!("unknown preview version {preview_version}"));
    }
    r.skip(8)?;
    while r.u16()? != 0 {}
    let pairs = r.count()?;
    r.skip_items(pairs, 8)?;
    r.blob()?; // the preview

    let version = r.i32()?;
    if !SUPPORTED_VERSIONS.contains(&version) {
        return Err(format!("map version {version} is not one this reads"));
    }
    let width = r.i32()?;
    let height = r.i32()?;
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return Err(format!("a map of {width} by {height} ogrids"));
    }
    let (width, height) = (width as u32, height as u32);
    let height_scale = r.f32()?;
    let samples = ((width + 1) * (height + 1)) as usize;
    let heights = r
        .take(samples * 2)?
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();

    if version >= 54 {
        r.skip(1)?; // whether the terrain shader is composite
    }
    let shader = r.string()?;
    r.string()?; // background
    let sky_cube = r.string()?;
    let mut environment_cubes = Vec::new();
    if version >= 55 {
        let cubemaps = r.count()?;
        for _ in 0..cubemaps {
            environment_cubes.push(EnvironmentCube {
                name: r.string()?,
                texture: r.string()?,
            });
        }
    } else {
        environment_cubes.push(EnvironmentCube {
            name: "<default>".into(),
            texture: r.string()?,
        });
    }
    let light = MapLight {
        multiplier: r.number()?,
        sun_direction: r.numbers()?,
        sun_ambience: r.numbers()?,
        sun_colour: r.numbers()?,
        shadow_fill: r.numbers()?,
        specular: r.numbers()?,
        bloom: r.number()?,
        fog_colour: r.numbers()?,
        fog_start: r.number()?,
        fog_end: r.number()?,
    };
    let water = read_water(&mut r)?;

    let wave_generators = r.count()?;
    for _ in 0..wave_generators {
        r.string()?; // texture
        r.string()?; // ramp

        // position (3), rotation, velocity (3), then the two lifetimes,
        // periods and scales, the frame count, two frame rates and the strip
        // count
        r.skip(4 * (3 + 1 + 3 + 10))?;
    }
    if version >= 56 {
        // contour interval and five colours, and from 57 on an elevation offset
        r.skip(4 * 6 + if version >= 57 { 4 } else { 0 })?;
    }

    let (albedo, normals) = read_layers(&mut r, version)?;

    r.skip(8)?; // the next decal id and the next decal group id
    let decals = read_decals(&mut r)?;

    // The normal map's tile size, then its tiles: the engine makes its own
    // from the heightmap.
    r.skip(8)?;
    let normal_maps = r.count()?;
    for _ in 0..normal_maps {
        r.blob()?;
    }
    // Before version 54 a map had one mask, or none, and four strata.
    let stratum_masks = if version >= 54 { 2 } else { r.count()? };
    let (mut mask_low, mut mask_high): (&[u8], &[u8]) = (&[], &[]);
    for index in 0..stratum_masks {
        let mask = r.blob()?;
        match index {
            0 => mask_low = mask,
            1 => mask_high = mask,
            _ => {}
        }
    }
    // A count of water maps, of which the engine uses the first, and that one
    // only until it has made its own.
    let water_maps = r.count()?;
    if water_maps == 0 {
        return Err("the map has no water map".into());
    }
    for _ in 0..water_maps {
        r.blob()?;
    }

    // Foam, flatness and depth bias at half the heightmap's size, then the
    // terrain types at its full size.
    let half = ((width / 2) * (height / 2)) as usize;
    let water_foam = r.take(half)?;
    let water_flatness = r.take(half)?;
    r.skip(half)?;
    let terrain_types = r.take((width * height) as usize)?;

    let sky = (version >= 58).then(|| read_sky(&mut r)).transpose()?;
    if version >= 59 {
        let batches = r.count()?;
        for _ in 0..batches {
            if version >= 60 {
                r.string()?; // technique
            }
            r.string()?; // texture
            let decals = r.count()?;
            r.skip_items(decals, 9 * 4)?;
        }
    }

    let count = r.count()?;
    let mut props = Vec::with_capacity(count.min(r.remaining() / 60));
    for _ in 0..count {
        props.push(MapProp {
            blueprint: r.string()?,
            position: r.numbers()?,
            axes: [r.numbers()?, r.numbers()?, r.numbers()?],
            scale: r.numbers()?,
        });
    }
    if r.remaining() != 0 {
        return Err(format!("{} bytes after the props", r.remaining()));
    }

    Ok(ScmapScene {
        version,
        width,
        height,
        height_scale,
        heights,
        shader,
        sky_cube,
        environment_cubes,
        light,
        water,
        albedo,
        normals,
        decals,
        mask_low,
        mask_high,
        water_foam,
        water_flatness,
        terrain_types,
        sky,
        props,
    })
}

fn read_water(r: &mut Reader) -> Result<MapWater, String> {
    // Any byte other than 0 means water to the engine.
    let present = r.u8()? != 0;
    let elevation = r.number()?;
    let elevation_deep = r.number()?;
    let elevation_abyss = r.number()?;
    let surface_colour = r.numbers()?;
    let colour_lerp = r.numbers()?;
    let refraction_scale = r.number()?;
    r.skip(8)?; // fresnel bias and power: the shader has its own
    let unit_reflection = r.number()?;
    let sky_reflection = r.number()?;
    let sun_shininess = r.number()?;
    r.skip(4)?; // sun strength
    let sun_direction = r.numbers()?;
    let sun_colour = r.numbers()?;
    let sun_reflection = r.number()?;
    r.skip(4)?; // sun glow
    let cube = r.string()?;
    let ramp = r.string()?;
    let repeats: [f32; 4] = r.numbers()?;
    let mut waves = Vec::with_capacity(repeats.len());
    for repeat in repeats {
        waves.push(MapWaveLayer {
            repeat,
            movement: r.numbers()?,
            texture: r.string()?,
        });
    }
    Ok(MapWater {
        present,
        elevation,
        elevation_deep,
        elevation_abyss,
        surface_colour,
        colour_lerp,
        refraction_scale,
        unit_reflection,
        sky_reflection,
        sun_shininess,
        sun_direction,
        sun_colour,
        sun_reflection,
        cube,
        ramp,
        waves,
    })
}

/// The ground's textures, in the shader's order: lower, strata 0 to 7, upper.
fn read_layers(
    r: &mut Reader,
    version: i32,
) -> Result<(Vec<GroundLayer>, Vec<GroundLayer>), String> {
    let mut albedo = vec![GroundLayer::default(); ALBEDO_LAYERS];
    let mut normals = vec![GroundLayer::default(); NORMAL_LAYERS];
    if version >= 54 {
        for layer in albedo.iter_mut().chain(normals.iter_mut()) {
            layer.texture = r.string()?;
            layer.scale = r.number()?;
        }
        return Ok((albedo, normals));
    }
    r.string()?; // tileset
    r.skip(4)?; // a layer count the engine discards: it always reads six
    for index in 0..6 {
        // The sixth is the upper layer; strata 4 to 7 came with version 54.
        let slot = if index == 5 { ALBEDO_LAYERS - 1 } else { index };
        albedo[slot].texture = r.string()?;
        let normal = r.string()?;
        albedo[slot].scale = r.number()?;
        let normal_scale = r.number()?;
        if let Some(layer) = normals.get_mut(slot) {
            layer.texture = normal;
            layer.scale = normal_scale;
        }
    }
    Ok((albedo, normals))
}

fn read_decals(r: &mut Reader) -> Result<Vec<MapDecal>, String> {
    let count = r.count()?;
    let mut decals = Vec::with_capacity(count.min(r.remaining() / 60));
    for _ in 0..count {
        r.skip(4)?; // id
        let kind = r.i32()?;
        let texture_count = r.count()?;
        let mut textures = Vec::new();
        for _ in 0..texture_count {
            textures.push(String::from_utf8_lossy(r.blob()?).into_owned());
        }
        decals.push(MapDecal {
            kind,
            textures,
            scale: r.numbers()?,
            position: r.numbers()?,
            rotation: r.numbers()?,
            cut_off: r.number()?,
            near_cut_off: r.number()?,
        });
        r.skip(4)?; // owner
    }
    let groups = r.count()?;
    for _ in 0..groups {
        r.skip(4)?;
        r.string()?;
        let members = r.count()?;
        r.skip_items(members, 4)?;
    }
    Ok(decals)
}

fn read_sky(r: &mut Reader) -> Result<MapSky, String> {
    let position = r.numbers()?;
    let horizon_height = r.number()?;
    let scale = r.number()?;
    let start_angle = r.number()?;
    let segments_around = r.i32()?;
    let segments_up = r.i32()?;
    let zenith_height = r.number()?;
    let horizon_colour = r.numbers()?;
    let zenith_colour = r.numbers()?;
    let glow_multiplier = r.number()?;
    let albedo = r.string()?;
    let glow = r.string()?;
    let count = r.count()?;
    let mut planets = Vec::with_capacity(count.min(r.remaining() / 40));
    for _ in 0..count {
        planets.push(MapPlanet {
            position: r.numbers()?,
            rotation: r.number()?,
            scale: r.numbers()?,
            uv: r.numbers()?,
        });
    }
    r.string()?; // cumulus light ramp
    r.string()?; // cumulus dispersion ramp
    r.string()?; // cumulus texture
    let cirrus_multiplier = r.number()?;
    let cirrus_colour = r.numbers()?;
    let cirrus = r.string()?;
    r.skip(4)?; // a count the engine ignores: there are always four layers
    let mut cirrus_layers = Vec::with_capacity(4);
    for _ in 0..4 {
        cirrus_layers.push(MapCirrusLayer {
            frequency: r.numbers()?,
            speed: r.number()?,
            direction: r.numbers()?,
        });
    }
    Ok(MapSky {
        position,
        horizon_height,
        scale,
        start_angle,
        segments_around,
        segments_up,
        zenith_height,
        horizon_colour,
        zenith_colour,
        glow_multiplier,
        albedo,
        glow,
        planets,
        cirrus_multiplier,
        cirrus_colour,
        cirrus,
        cirrus_layers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_that_is_none_reads_as_zero() {
        let mut bytes = f32::NAN.to_le_bytes().to_vec();
        bytes.extend_from_slice(&f32::INFINITY.to_le_bytes());
        bytes.extend_from_slice(&2.5f32.to_le_bytes());
        let mut r = Reader {
            bytes: &bytes,
            at: 0,
        };
        assert_eq!(r.numbers::<3>().unwrap(), [0.0, 0.0, 2.5]);
    }

    #[test]
    fn the_oldest_layers_keep_their_places() {
        let mut bytes = b"tileset\0".to_vec();
        bytes.extend_from_slice(&6i32.to_le_bytes());
        for index in 0..6 {
            bytes.extend_from_slice(format!("a{index}\0n{index}\0").as_bytes());
            bytes.extend_from_slice(&4.0f32.to_le_bytes());
            bytes.extend_from_slice(&8.0f32.to_le_bytes());
        }
        let mut r = Reader {
            bytes: &bytes,
            at: 0,
        };
        let (albedo, normals) = read_layers(&mut r, 53).unwrap();
        assert_eq!(albedo[4].texture, "a4");
        assert_eq!(albedo[5].texture, "");
        assert_eq!(albedo[9].texture, "a5");
        assert_eq!((normals[4].texture.as_str(), normals[4].scale), ("n4", 8.0));
        assert_eq!(normals.len(), NORMAL_LAYERS);
        assert_eq!(r.remaining(), 0);
    }
}
