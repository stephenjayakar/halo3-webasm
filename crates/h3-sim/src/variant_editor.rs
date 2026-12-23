//! Lobby interface to the supplied c_game_variant settings API.
//!
//! Network and save data carry the base-mode number and a sorted list of
//! parameter/value edits. Paths, enum type information, and permitted choices
//! come exclusively from the local pack built by tools/variant_settings.py.
//! Neither a save nor a remote peer can supply a field name or an asset.
use crate::swat::{ObjectRemap, SwatPack, SwatVariant};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

type Field = (String, i32, i32, Vec<i32>);
type Changes = Vec<(u16, i32)>;
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Catalog {
    engines: BTreeMap<u8, Vec<u16>>,
    fields: BTreeMap<u16, Field>,
    locked: BTreeMap<u32, Vec<u16>>,
    presets: Vec<(u32, Changes)>,
    weapon_sets: Vec<ObjectSet>,
    vehicle_sets: Vec<ObjectSet>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
struct ObjectSet {
    name: String,
    remaps: Vec<ObjectRemap>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rules {
    pub version: u8,
    pub name: String,
    pub changes: Changes,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Edited {
    pub mode: u32,
    pub variant: SwatVariant,
    // Preserve the web presets' per-player and randomized starts except
    // for the individual slots explicitly changed in the rules menu.
    pub loadout: [bool; 3],
}

extern "C" {
    fn h3_variant_parameter(category: i32, template: i32) -> i32;
    fn h3_variant_setting(id: i32, input: i32, out: *mut i32) -> bool;
    fn h3_variant_symmetric(engine: i32, flags: i32, assault_type: i32, ctf_type: i32) -> bool;
}

fn apply_field(data: &mut Value, path: &str, value: i32) -> Result<()> {
    let (field, bit) = path.split_once('#').map_or((path, None), |(k, b)| (k, Some(b)));
    let dest = data.pointer_mut(&format!("/{}", field.replace('.', "/")))
        .ok_or("Missing game variant field")?;
    *dest = if let Some(index) = bit {
        let index = index.parse::<u32>().map_err(|_| "Invalid variant flag")?;
        let mask = 1i64.checked_shl(index).ok_or("Invalid variant flag")?;
        let flags = dest.as_i64().ok_or("Invalid variant flags")?;
        Value::from(if value == 0 { flags & !mask } else { flags | mask })
    } else if dest.is_boolean() {
        Value::Bool(value != 0)
    } else if dest.is_number() {
        Value::from(value)
    } else {
        return Err("Invalid variant field type");
    };
    Ok(())
}

fn object_set(sets: &[ObjectSet], index: i16) -> Result<(String, Vec<ObjectRemap>)> {
    match index {
        -1 => Ok(("map_default".into(), Vec::new())),
        -2 => Ok(("random".into(), Vec::new())),
        _ => sets.get(index as usize).map(|s| (s.name.clone(), s.remaps.clone()))
            .ok_or("Unknown map object set"),
    }
}

impl SwatPack {
    pub fn build_custom(&self, mode: u32, rules: &Rules) -> Result<Box<Edited>> {
        if rules.version != 1 || rules.name.trim().is_empty() || rules.name.trim() != rules.name
            || rules.name.chars().count() > 32
            || rules.name.chars().any(|c| c.is_control() || matches!(c, '<' | '>')) {
            return Err("Invalid game variant name or version");
        }
        let c = &self.editor;
        let (base, defaults) = c.presets.get(mode as usize)
            .map_or((mode, &[][..]), |(k, edits)| (*k, edits.as_slice()));
        let source = self.original(base).ok_or("Unknown game variant")?;
        let params = c.engines.get(&source.engine_type).ok_or("Game options unavailable")?;
        let locked = c.locked.get(&mode);
        let mut data = serde_json::to_value(source).map_err(|_| "Invalid base game variant")?;
        let mut loadout = [false; 3];
        for &(id, value) in defaults {
            apply_field(&mut data, &c.fields.get(&id).ok_or("Invalid preset")?.0, value)?;
        }
        let mut last = None;
        for &(id, input) in &rules.changes {
            if last.is_some_and(|p| p >= id) || params.binary_search(&id).is_err()
                || locked.is_some_and(|ids| ids.contains(&id)) {
                return Err("Option unavailable for this game type");
            }
            last = Some(id);
            let (path, category, template, allowed) =
                c.fields.get(&id).ok_or("Unknown game option")?;
            let mut value = 0;
            // game_options.cpp::get_player_trait_parameter_from_template_parameter,
            // c_game_variant::{set,get}_game_engine_setting.
            if !allowed.contains(&input)
                || unsafe { h3_variant_parameter(*category, *template) } != i32::from(id)
                || !unsafe { h3_variant_setting(i32::from(id), input, &mut value) }
                || value != input {
                return Err("Invalid game option value");
            }
            apply_field(&mut data, path, value)?;
            if (52..=54).contains(&id) { loadout[(id - 52) as usize] = true; }
        }
        let mut variant: SwatVariant =
            serde_json::from_value(data).map_err(|_| "Invalid game variant layout")?;
        variant.metadata.name = rules.name.clone();
        variant.metadata.display_name = rules.name.clone();
        variant.built_in = false;
        variant.misc.round_time_limit_seconds = u32::from(variant.misc.round_time_limit_minutes) * 60;
        let map = &mut variant.map_override;
        if map.weapon_set_index != source.map_override.weapon_set_index {
            (map.weapon_set_name, map.weapon_remaps) = object_set(&c.weapon_sets, map.weapon_set_index)?;
        }
        if map.vehicle_set_index != source.map_override.vehicle_set_index {
            (map.vehicle_set_name, map.vehicle_remaps) = object_set(&c.vehicle_sets, map.vehicle_set_index)?;
        }
        // Keep the decoded BLF's cached scalar fields in sync with its
        // objective option array (tools/objective_*.py).
        if let Some(o) = &mut variant.objective {
            let slot = &mut o.options;
            if slot.len() < 5 { return Err("Missing objective options"); }
            o.symmetric = unsafe {
                h3_variant_symmetric(variant.engine_type.into(), slot[0], slot[1], slot[2])
            };
            let score = match variant.engine_type {
                1 | 9 => {
                    o.sudden_death = *slot.get(5).ok_or("Missing sudden death setting")?;
                    slot[4]
                }
                3 => slot[2].max(0),
                4 => {
                    *slot.get_mut(8).ok_or("Missing King scoring method")? =
                        i32::from(variant.misc.team_scoring_method);
                    slot[1]
                }
                6 | 7 => slot[1],
                8 => { o.sudden_death = slot[4]; 0 }
                10 => 0,
                _ => return Err("Unknown objective game type"),
            };
            variant.slayer.score_to_win = score as i16;
        }
        let traits = variant.assemble_traits(false, None, false);
        let t = traits.evaluate();
        let weapon = |index| self.weapon_id_for_selection(index).map(str::to_owned);
        variant.resolved = crate::swat::SwatResolvedRules {
            primary_weapon_id: weapon(traits.weapons.initial_primary_weapon),
            secondary_weapon_id: weapon(traits.weapons.initial_secondary_weapon),
            starting_grenades: self.starting_grenades_for(&traits),
            no_shields: !t.has_shield(),
            max_shield_multiplier: t.max_shield_vitality,
            headshot_immune: t.headshot_immune(),
            damage_resistance: t.damage_resistance,
            damage_modifier: t.damage_modifier,
            movement_speed: t.speed,
            gravity_multiplier: t.gravity,
            vehicle_usage: t.vehicle_usage,
            motion_tracker_mode: t.motion_tracker_mode,
            motion_tracker_range: t.motion_tracker_range,
            infinite_ammo: t.infinite_ammo(),
            recharging_grenades: t.recharging_grenades(),
            weapon_pickup_allowed: t.weapon_pickup_allowed(),
        };
        Ok(Box::new(Edited { mode, variant, loadout }))
    }
}
