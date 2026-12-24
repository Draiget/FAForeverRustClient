//! The parts of a `.scmap` that say where units can go and what there is to
//! reclaim: the heightmap, the water level, the terrain type of every ogrid,
//! and the props standing on the map.
//!
//! [`super::scmap_scene`] walks the file and keeps what the map looks like as
//! well; this takes its answer down to what the pathing and the reclaim use.

/// The versions read. 53 is the original game's; 56 and 60 are what the
/// editors write today.
pub const SUPPORTED_VERSIONS: [i32; 3] = [53, 56, 60];

/// The widest map the game knows is 81 km, 4096 ogrids. A header asking for
/// more is damage, not a map, and is refused before anything is allocated.
pub(super) const MAX_SIDE: i32 = 4096;

pub(super) const MAGIC: i32 = 0x1a70_614d; // "Map\x1a"
pub(super) const PREVIEW_MAGIC: u32 = 0xbeef_feed;

/// The heightmap, the water and the ground, as the engine reads them.
#[derive(Debug, Clone, PartialEq)]
pub struct ScmapTerrain {
    pub version: i32,
    /// In ogrids: the map's size in game units.
    pub width: u32,
    pub height: u32,
    /// What one heightmap step is in game units.
    pub height_scale: f32,
    /// `(width + 1) * (height + 1)` samples, row by row: the corners of the
    /// ogrids.
    pub heights: Vec<u16>,
    /// The water surface's height, where the map has water.
    pub water_elevation: Option<f32>,
    /// `width * height` terrain type codes (`lua/TerrainTypes.lua`).
    pub terrain_types: Vec<u8>,
    pub props: Vec<ScmapProp>,
}

/// A prop on the map: a tree, a rock, a wreck.
#[derive(Debug, Clone, PartialEq)]
pub struct ScmapProp {
    /// The prop's blueprint, as the file spells it:
    /// `/env/evergreen/props/trees/pine06_s1_prop.bp`.
    pub blueprint: String,
    /// Where it stands, in game units.
    pub x: f32,
    pub z: f32,
}

impl ScmapTerrain {
    /// The height at a heightmap corner, in game units.
    pub fn height_at(&self, x: u32, z: u32) -> f32 {
        f32::from(self.heights[(z * (self.width + 1) + x) as usize]) * self.height_scale
    }
}

/// Read a whole `.scmap`. Every byte must belong to it.
pub fn parse_scmap(bytes: &[u8]) -> Result<ScmapTerrain, String> {
    let scene = super::scmap_scene::parse_scene(bytes)?;
    Ok(ScmapTerrain {
        version: scene.version,
        width: scene.width,
        height: scene.height,
        height_scale: scene.height_scale,
        heights: scene.heights,
        water_elevation: scene.water.present.then_some(scene.water.elevation),
        terrain_types: scene.terrain_types.to_vec(),
        props: scene
            .props
            .into_iter()
            .map(|prop| ScmapProp {
                blueprint: prop.blueprint,
                x: prop.position[0],
                z: prop.position[2],
            })
            .collect(),
    })
}

/// Little-endian reads that refuse to run past the end.
pub(super) struct Reader<'a> {
    pub(super) bytes: &'a [u8],
    pub(super) at: usize,
}

impl<'a> Reader<'a> {
    pub(super) fn remaining(&self) -> usize {
        self.bytes.len() - self.at
    }

    pub(super) fn take(&mut self, length: usize) -> Result<&'a [u8], String> {
        if length > self.remaining() {
            return Err(format!(
                "the map file ends early (needed {length} bytes at {}, {} left)",
                self.at,
                self.remaining()
            ));
        }
        let slice = &self.bytes[self.at..self.at + length];
        self.at += length;
        Ok(slice)
    }

    pub(super) fn skip(&mut self, length: usize) -> Result<(), String> {
        self.take(length).map(|_| ())
    }

    /// `count` items of `size` bytes, without multiplying past the file.
    pub(super) fn skip_items(&mut self, count: usize, size: usize) -> Result<(), String> {
        let length = count
            .checked_mul(size)
            .ok_or_else(|| "a count larger than any file".to_string())?;
        self.skip(length)
    }

    pub(super) fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }

    pub(super) fn u16(&mut self) -> Result<u16, String> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    pub(super) fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub(super) fn i32(&mut self) -> Result<i32, String> {
        Ok(self.u32()? as i32)
    }

    pub(super) fn f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_bits(self.u32()?))
    }

    /// A number something is drawn with: 0 where the file holds none.
    pub(super) fn number(&mut self) -> Result<f32, String> {
        let value = self.f32()?;
        Ok(if value.is_finite() { value } else { 0.0 })
    }

    pub(super) fn numbers<const N: usize>(&mut self) -> Result<[f32; N], String> {
        let mut values = [0.0; N];
        for value in &mut values {
            *value = self.number()?;
        }
        Ok(values)
    }

    /// A length, then that many bytes.
    pub(super) fn blob(&mut self) -> Result<&'a [u8], String> {
        let length = self.count()?;
        self.take(length)
    }

    /// A count or a length, which cannot be negative.
    pub(super) fn count(&mut self) -> Result<usize, String> {
        let value = self.i32()?;
        usize::try_from(value).map_err(|_| format!("a negative count ({value})"))
    }

    /// A string that ends in a zero byte.
    pub(super) fn string(&mut self) -> Result<String, String> {
        let rest = &self.bytes[self.at..];
        let end = rest
            .iter()
            .position(|byte| *byte == 0)
            .ok_or_else(|| "the map file ends inside a string".to_string())?;
        let text = String::from_utf8_lossy(&rest[..end]).into_owned();
        self.at += end + 1;
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal version 56 map of `width` by `height` ogrids with the given
    /// water, terrain types and props, every other block empty.
    fn tiny_map(
        width: u32,
        height: u32,
        heights: &[u16],
        water: Option<f32>,
        terrain: &[u8],
        props: &[(&str, f32, f32)],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        let i32s = |out: &mut Vec<u8>, value: i32| out.extend_from_slice(&value.to_le_bytes());
        let f32s = |out: &mut Vec<u8>, value: f32| out.extend_from_slice(&value.to_le_bytes());
        let string = |out: &mut Vec<u8>, text: &str| {
            out.extend_from_slice(text.as_bytes());
            out.push(0);
        };
        i32s(&mut out, MAGIC);
        i32s(&mut out, 2);
        out.extend_from_slice(&PREVIEW_MAGIC.to_le_bytes());
        i32s(&mut out, 2);
        f32s(&mut out, width as f32);
        f32s(&mut out, height as f32);
        out.extend_from_slice(&[0, 0]); // empty name
        i32s(&mut out, 0); // no pairs
        i32s(&mut out, 3); // a preview of three bytes
        out.extend_from_slice(&[1, 2, 3]);
        i32s(&mut out, 56);
        i32s(&mut out, width as i32);
        i32s(&mut out, height as i32);
        f32s(&mut out, 1.0 / 128.0);
        for sample in heights {
            out.extend_from_slice(&sample.to_le_bytes());
        }
        out.push(0); // composite shader
        string(&mut out, "TTerrain");
        string(&mut out, "/textures/environment/defaultbackground.dds");
        string(&mut out, "/textures/environment/defaultskycube.dds");
        i32s(&mut out, 1);
        string(&mut out, "<default>");
        string(&mut out, "/textures/environment/defaultenvcube.dds");
        out.extend_from_slice(&[0; 4 * 23]); // lighting
        out.push(u8::from(water.is_some()));
        f32s(&mut out, water.unwrap_or(17.5));
        out.extend_from_slice(&[0; 4 * 22]);
        string(&mut out, "cube");
        string(&mut out, "ramp");
        out.extend_from_slice(&[0; 16]);
        for _ in 0..4 {
            out.extend_from_slice(&[0; 8]);
            string(&mut out, "wave");
        }
        i32s(&mut out, 0); // wave generators
        out.extend_from_slice(&[0; 4 * 6]); // minimap
        for _ in 0..19 {
            string(&mut out, "/stratum.dds");
            f32s(&mut out, 4.0);
        }
        i32s(&mut out, 0); // next decal id
        i32s(&mut out, 0); // next group id
        i32s(&mut out, 0); // decals
        i32s(&mut out, 0); // groups
        i32s(&mut out, 256);
        i32s(&mut out, 256);
        i32s(&mut out, 0); // normal maps
        i32s(&mut out, 2); // two stratum masks of two bytes
        out.extend_from_slice(&[0, 0]);
        i32s(&mut out, 2);
        out.extend_from_slice(&[0, 0]);
        i32s(&mut out, 1); // one water map
        i32s(&mut out, 1);
        out.push(0);
        let half = ((width / 2) * (height / 2)) as usize;
        out.extend(std::iter::repeat_n(0, half * 3));
        out.extend_from_slice(terrain);
        i32s(&mut out, props.len() as i32);
        for (blueprint, x, z) in props {
            string(&mut out, blueprint);
            f32s(&mut out, *x);
            f32s(&mut out, 0.0);
            f32s(&mut out, *z);
            out.extend_from_slice(&[0; 4 * 12]);
        }
        out
    }

    #[test]
    fn a_map_reads_to_its_heights_water_ground_and_props() {
        let heights: Vec<u16> = (0..9).collect();
        let bytes = tiny_map(
            2,
            2,
            &heights,
            Some(12.0),
            &[1, 9, 220, 230],
            &[("/env/evergreen/props/trees/pine06_s1_prop.bp", 1.5, 0.5)],
        );
        let terrain = parse_scmap(&bytes).expect("a valid map");
        assert_eq!((terrain.width, terrain.height), (2, 2));
        assert_eq!(terrain.heights, heights);
        assert_eq!(terrain.water_elevation, Some(12.0));
        assert_eq!(terrain.terrain_types, [1, 9, 220, 230]);
        assert_eq!(terrain.props.len(), 1);
        assert_eq!(terrain.props[0].x, 1.5);
        assert_eq!(terrain.props[0].z, 0.5);
        assert_eq!(terrain.height_at(2, 2), 8.0 / 128.0);
    }

    #[test]
    fn a_map_without_water_says_so() {
        let bytes = tiny_map(2, 2, &[0; 9], None, &[1; 4], &[]);
        assert_eq!(parse_scmap(&bytes).unwrap().water_elevation, None);
    }

    #[test]
    fn damage_is_refused() {
        let bytes = tiny_map(2, 2, &[0; 9], None, &[1; 4], &[]);
        assert!(parse_scmap(&bytes[..bytes.len() - 1]).is_err(), "cut short");
        let mut longer = bytes.clone();
        longer.push(0);
        assert!(parse_scmap(&longer).is_err(), "trailing bytes");
        assert!(parse_scmap(b"not a map").is_err());
    }
}
