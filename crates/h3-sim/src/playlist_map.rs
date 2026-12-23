//! Apply the selected MCC hopper layout independently of the game variant.
//! map_variant_decode supplies packed placements. The game engine then applies
//! its weapon/vehicle sets and player pickup permissions in the usual order.
use crate::data::{GuardianMeta, Placement};
use crate::math::Vec3;
use crate::swat::{MODE_FFA_SWAT, MODE_TEAM_SWAT};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct Playlist {
    id: i32,
    data: Vec<u8>,
    palette: [Vec<String>; 3],
    #[serde(skip)]
    resolved: [Vec<Placement>; 3],
}

pub(crate) struct MapItems<'a> {
    pub vehicles: &'a [Placement],
    pub weapons: &'a [Placement],
    pub equipment: &'a [Placement],
}

impl GuardianMeta {
    pub(crate) fn items_for_mode(&self, mode: u32) -> MapItems<'_> {
        if let (MODE_TEAM_SWAT | MODE_FFA_SWAT, Some(layout)) = (mode, &self.swat_map) {
            let [vehicles, weapons, equipment] = &layout.resolved;
            return MapItems { vehicles, weapons, equipment };
        }
        MapItems { vehicles: &self.vehicles, weapons: &self.weapons, equipment: &self.equipment }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Slot {
    source: i32,
    palette: i32,
    position: Vec3,
    forward: Vec3,
    up: Vec3,
    flags: i32,
    engines: i32,
    spawn_rate: i32,
    spare_clips: i32,
    team: i32,
}
const _: () = assert!(std::mem::size_of::<Slot>() == 64);

extern "C" {
    fn h3_playlist_decode(
        bytes: *const u8, size: i32, map: i32, vehicles: i32, weapons: i32,
        equipment: i32, out: *mut Slot,
    ) -> i32;
}

impl Playlist {
    pub fn resolve(&mut self, meta: &GuardianMeta) -> Result<bool, String> {
        let error = |what: &str| format!("{} SWAT map variant: {what}", meta.map);
        let mut slots = vec![Slot::default(); 640];
        let data = std::mem::take(&mut self.data);
        let palettes = std::mem::take(&mut self.palette);
        let original = [&meta.vehicles, &meta.weapons, &meta.equipment];
        let [nv, nw, ne] = original.map(|list| list.len());
        if data.len() > 32760 || nv + nw + ne > slots.len() {
            return Err(error("oversized input"));
        }
        // SAFETY: map_variant_decode bounds the output by 640 slots and
        // copies the source into a padded word-aligned bitstream first.
        let count = unsafe {
            h3_playlist_decode(data.as_ptr(), data.len() as i32, self.id, nv as i32,
                nw as i32, ne as i32, slots.as_mut_ptr())
        };
        // map_variant_is_valid rejects a variant for a different scenario.
        // Edited scenarios can keep the map id while replacing the original
        // item lists. Those indices cannot be used against the replacement.
        if count == -3 {
            return Ok(false);
        }
        if !(0..=640).contains(&count) {
            return Err(error(&format!("incompatible stream ({count})")));
        }
        for s in &slots[..count as usize] {
            if s.palette == -1 {
                let j = s.source as usize;
                let group = usize::from(j >= nv) + usize::from(j >= nv + nw);
                let index = j - [0, nv, nv + nw][group];
                let base = original[group].get(index).ok_or_else(|| error("scenario index"))?;
                self.resolved[group].push(base.clone());
                continue;
            }
            // Map variant palette ids are one-based in the high word. The
            // remaining classes are scenery, goals, teleporters and spawners.
            let group = (s.palette >> 16) - 1;
            if !(0..3).contains(&group) {
                continue;
            }
            let g = group as usize;
            let id = palettes[g].get((s.palette & 0xffff) as usize)
                .filter(|id| !id.is_empty()).ok_or_else(|| error("missing palette entry"))?;
            // All authored SWAT pickup edits are valid in both symmetries.
            // Reject an incompatible new placement instead of silently spawning it.
            if s.flags != 12 || s.engines != 1023 || !s.position.len_sq().is_finite() {
                return Err(error("unsupported pickup placement"));
            }
            let mut extra = std::collections::BTreeMap::new();
            extra.insert("spare_clips".into(), s.spare_clips.into());
            self.resolved[g].push(Placement {
                id: id.clone(),
                position: s.position,
                rotation: crate::source::rotation_from_basis([s.forward, s.up.cross(s.forward), s.up]),
                scale: 1.,
                respawn: s.spawn_rate,
                spawn_flags: 0,
                team: s.team,
                fields: Vec::new(),
                extra,
            });
        }
        Ok(true)
    }
}
