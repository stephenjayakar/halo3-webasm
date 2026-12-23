//! Compiled runtime sandbox catalog built deterministically from `SandboxData`.
//! All values come from `sandbox_data.json` and `docs/halo3-decomp-spec.md`.

use crate::data::SandboxData;
use crate::math::Vec3;
use serde_json::Value;
use std::collections::BTreeMap;

pub const GRAVITY: f32 = 4.1712594;

pub const CANONICAL_GRENADES: [&str; 4] = [
    "frag_grenade",
    "plasma_grenade",
    "claymore_grenade",
    "firebomb_grenade",
];

pub const CANONICAL_EQUIPMENT: [&str; 12] = [
    "bubbleshield",
    "regenerator",
    "powerdrain",
    "gravlift",
    "tripmine",
    "instantcover",
    "superflare",
    "jammer",
    "autoturret",
    "powerup_blue",
    "powerup_red",
    "powerup_yellow",
];

#[derive(Clone, Debug, serde::Deserialize)]
pub struct AimPoint {
    pub bind: Vec3,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct AimTarget {
    pub points: Vec<AimPoint>,
    pub radius: f32,
    pub cone: f32,
    pub relevance: f32,
    pub flags: u32,
    #[serde(rename = "lock on distance")]
    pub max_lock_distance: f32,
}

#[derive(Clone, Debug)]
pub struct BipedConfig {
    pub bound_center: Vec3,
    pub targets: Vec<AimTarget>,
    pub damage_info_flags: u32,
    pub body_recharge_fraction: f32,
    pub acceleration_scale: f32,
    pub snap_to_aim_line: bool,
    pub grenade_origin: Vec3,
    pub gravity: f32,
    pub jump_velocity: f32,
    pub standing_height: f32,
    pub crouching_height: f32,
    pub radius: f32,
    pub standing_eye: f32,
    pub crouching_eye: f32,
    pub crouch_transition_time: f32,
    pub max_slope_cos: f32,
    pub slopes: [f32; 6],
    pub adhesion: f32,
    pub run_forward: f32,
    pub run_backward: f32,
    pub run_sideways: f32,
    pub sneak_forward: f32,
    pub sneak_backward: f32,
    pub sneak_sideways: f32,
    pub run_accel: f32,
    pub sneak_accel: f32,
    pub air_accel: f32,
    pub fov_rad: f32,
    pub grenade_velocity: f32,
    pub grenade_count: i32,
    pub shield_max: f32,
    pub shield_stun_time: f32,
    pub shield_recharge_time: f32,
    pub body_max: f32,
    pub body_stun_time: f32,
    pub body_recharge_time: f32,
    pub shield_material: String,
    pub body_material: String,
    pub mesh_idx: u16,
}

#[derive(Clone, Debug)]
pub struct DamageEffectDef {
    pub cone: [f32; 2],
    pub path: String,
    pub radius: [f32; 2],
    pub aoe_core_radius: f32,
    pub damage_lower: f32,
    pub damage_upper: [f32; 2],
    pub category: u8,
    pub flags: u32,
    pub effect_flags: u32,
    pub side_effect: u8,
    pub stun: f32,
    pub maximum_stun: f32,
    pub stun_time: f32,
    pub instant_accel: f32,
    pub outward_velocity: f32,
    pub emp_radius: f32,
    pub camo_damage: f32,
    pub emp: bool,
    pub headshot: bool,
    pub bypass_shields: bool,
    pub shield_only: bool,
    pub causes_flaming_death: bool,
    pub does_not_hurt_owner: bool,
    pub dont_scale_by_distance: bool,
    pub shield_mult: f32,
    pub body_mult: f32,
}

#[derive(Clone, Debug, Default)]
pub struct MaterialResponse {
    pub material_name: String,
    pub default_response: u8,
    pub potential_response: u8,
    pub between: [f32; 2],
    pub speed_range: [f32; 2],
    pub parallel_friction: f32,
    pub perpendicular_friction: f32,
}

#[derive(Clone, Debug)]
pub struct ProjectileDef {
    pub reporting_type: u8,
    pub mesh: Option<u16>,
    pub flash: Option<Flash>,
    pub trail_radius: Option<f32>,
    pub path: String,
    pub flags: u32,
    pub initial_velocity: f32,
    pub final_velocity: f32,
    pub velocity_scale: [f32; 2],
    pub max_lead_time: f32,
    pub air_gravity_scale: f32,
    pub maximum_range: f32,
    pub minimum_velocity: f32,
    pub arming_time: f32,
    pub timer: [f32; 2],
    pub detonation_timer_starts: u8,
    pub super_det_count: u8,
    pub super_det_time: f32,
    pub guided_angular_velocity_lower: f32,
    pub guided_angular_velocity_upper: f32,
    pub guided_outer_error_radius: f32,
    pub collision_radius: f32,
    pub phantom_radius: Option<f32>,
    pub air_damage_range: [f32; 2],
    pub travels_instantaneously: bool,
    pub damage_scales_with_distance: bool,
    pub impact_damage: Option<usize>,
    pub boarding_time:f32,
    pub boarding_damage:Option<usize>,
    pub detonation_damage: Option<usize>,
    pub detonation_proximity: f32,
    pub projection_offset: f32,
    pub attached_detonation_damage: Option<usize>,
    pub super_detonation_damage: Option<usize>,
    pub super_det_attached_damage: Option<usize>,
    pub default_bounce_parallel: f32,
    pub default_bounce_perp: f32,
    pub default_response: u8,
    pub material_responses: Vec<MaterialResponse>,
    pub color_rgb: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Debug)]
pub struct AimAssistDef {
    pub deviation_angle: f32,
    pub autoaim_angle: f32,
    pub autoaim_range: f32,
    pub autoaim_falloff_range: f32,
    pub magnetism_angle: f32,
    pub magnetism_range: f32,
    pub magnetism_falloff_range: f32,
    pub secondary_flags: u32,
}
const _: () = {
    assert!(std::mem::size_of::<AimAssistDef>() == 32);
    assert!(std::mem::offset_of!(AimAssistDef, autoaim_angle) == 4);
    assert!(std::mem::offset_of!(AimAssistDef, secondary_flags) == 28);
};

#[derive(Clone, Debug)]
pub struct MagazineDef {
    pub flags: u32,
    pub rounds_recharged: i32,
    pub rounds_initial: i32,
    pub rounds_max: i32,
    pub loaded_max: i32,
    pub discard_loaded: bool,
    pub rounds_reloaded: i32,
    pub shell_by_shell: bool,
}

#[derive(Clone, Debug)]
pub struct TriggerDef {
    pub behavior: u8,
    pub secondary_action: i32,
    pub primary_barrel: i32,
    pub secondary_barrel: i32,
    pub charging_time: f32,
    pub charged_time: f32,
    pub overcharged_action: u8,
    pub charged_drain_rate: f32,
    pub lock_on_acquire_time: f32,
    pub lock_on_hold_time: f32,
}

#[derive(Clone, Debug)]
pub struct BarrelDef {
    pub owner_predicts: bool,
    pub flashes: Vec<(u16,u32,Flash)>,
    pub fp_offsets: Vec<Vec3>,
    pub flags: u32,
    pub magazine_index: i32,
    pub min_rounds_loaded: i32,
    pub rof: [f32; 2],
    pub accel_time: f32,
    pub decel_time: f32,
    pub shots_per_fire: [u8; 2],
    pub fire_recovery_time: f32,
    pub rounds_per_shot: i32,
    pub projectiles_per_shot: u8,
    pub distribution_angle: f32,
    pub distribution_function: u8,
    pub age_per_round: f32,
    pub heat_per_round: f32,
    pub minimum_error: f32,
    pub error_angle: [f32; 2],
    pub error_accel_time: f32,
    pub error_decel_time: f32,
    pub dual_error_accel_time: f32,
    pub dual_error_decel_time: f32,
    pub dual_error_angle: [f32; 2],
    pub dual_damage_scale: f32,
    pub projectile: Option<usize>,
}

#[derive(Clone, Debug, Default)]
pub struct MeleeDef {
    pub pyramid_angles: [f32; 2],
    pub pyramid_depth: f32,
    pub hit1_damage: Option<usize>,
    pub hit2_damage: Option<usize>,
    pub hit3_damage: Option<usize>,
    pub clang_damage: Option<usize>,
    pub lunge_damage: Option<usize>,
    pub empty_damage: Option<usize>,
    pub energy_per_strike: f32,
}

#[derive(Clone, Debug)]
pub struct WeaponDef {
    pub mounted: bool,
    pub turn_on_ticks: u8,
    pub turn_on_seconds: f32,
    pub ready_for_use_seconds: f32,
    pub trigger_positions: Vec<Vec3>,
    pub idx: usize,
    pub id: String,
    pub display_name: String,
    pub mesh_idx: u16,
    pub fire_audio_key: String,
    pub weapon_class: String,
    pub weapon_type: u8,
    pub multiplayer_type:i16,
    pub reporting_type:i32,
    pub barrel_reporting_type:i32,
    pub flags: u32,
    pub dual_wieldable: bool,
    pub third_person: bool,
    pub support: bool,
    pub abandonment_seconds: u32,
    pub forward_move_penalty: f32,
    pub sideways_move_penalty: f32,
    pub movement_penalized_mode: u8,
    pub is_melee_only: bool,
    pub is_sword: bool,
    pub is_hammer: bool,
    pub zoom_levels: u8,
    pub zoom_range: [f32; 2],
    pub zoom_time_s: f32,
    pub fp_motion: [f32; 4],
    pub actions: BTreeMap<String,crate::first_person::Timing>,
    pub aim_assist: AimAssistDef,
    pub heat_recovery_threshold: f32,
    pub overheated_threshold: f32,
    pub heat_loss_per_sec: f32,
    pub overheated_heat_loss_per_sec: f32,
    pub heat_loss_age_scale: f32,
    pub active_camo_ding: f32,
    pub active_camo_regrowth: f32,
    pub tracking_type: u8,
    pub magazines: Vec<MagazineDef>,
    pub triggers: Vec<TriggerDef>,
    pub barrels: Vec<BarrelDef>,
    pub melee: MeleeDef,
    pub hammer_aoe_damage: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct GrenadeDef {
    pub idx: usize,
    pub id: String,
    pub max_count: i32,
    pub throw_velocity: f32,
    pub mesh_idx: u16,
    pub projectile: usize,
    pub attached_damage: Option<usize>,

}

#[derive(Clone, Debug)]
pub struct EquipmentDef {
    pub lift: Option<crate::map_phantom::Device>,
    pub pickup_cue: String,
    pub idx: usize,
    pub id: String,
    pub display_name: String,
    pub mesh_idx: u16,
    pub pickup_mesh_idx: u16,
    pub duration: f32,
    pub radius: f32,
    pub arm_time: f32,
    pub trigger_time: f32,
    pub trigger_velocity: f32,
    pub spawn_velocity: f32,
    pub spawn_radius: f32,
    pub spawn_height: f32,
    pub spawn_area: f32,
    pub spawn_type: i32,
    pub shield_health: f32,
    pub body_health: f32,
    pub damage_effect: Option<usize>,
    pub field_damage_effect: Option<usize>,
    pub turret_projectile: Option<usize>,
    pub damage_pill: Option<(crate::math::Vec3,crate::math::Vec3,f32)>,
    pub flash_radius: f32,
    pub noise_radius: f32,
    pub noise_count: u8,
    pub is_powerup: bool,
    pub powerup_flavor: i32,
}

#[derive(Clone, Debug)]
pub struct CompiledSandbox {
    pub biped: BipedConfig,
    pub swat: crate::swat::SwatPack,
    pub match_events: crate::match_events::Pack,
    pub slayer_traits: crate::powerup_traits::PowerupTraitConfig,
    pub projectile_effects: crate::projectile_effects::Table,
    pub impact_materials: crate::impact_materials::ImpactMaterialsRouter,
    pub impact_map: String,
    pub burst_effects: BTreeMap<String, Vec<u32>>,
    pub assault_bomb_damage: usize,
    pub camera: crate::observer::CameraGlobals,
    pub crosshair_y: f32,
    pub zoom_look_threshold: f32,
    pub minimum_hold_time: f32,
    pub flip_threshold:f32,
    pub biped_bound:f32,
    pub biped_offset:Vec3,
    pub weapons: Vec<WeaponDef>,
    pub mounts: BTreeMap<String, WeaponDef>,
    pub selections: Vec<crate::source::Selection>,
    pub weapon_id_to_idx: BTreeMap<String, usize>,
    pub grenades: Vec<GrenadeDef>,
    pub grenade_id_to_idx: BTreeMap<String, usize>,
    pub equipment: Vec<EquipmentDef>,
    pub equip_id_to_idx: BTreeMap<String, usize>,
    pub projectiles: Vec<ProjectileDef>,
    pub proj_path_to_idx: BTreeMap<String, usize>,
    pub damage_effects: Vec<DamageEffectDef>,
    pub dmg_path_to_idx: BTreeMap<String, usize>,
    pub boarding_melee:Option<usize>,
    pub respawn_time_s: f32,
}

impl CompiledSandbox {
    pub fn compile(data: &SandboxData) -> Result<Self, String> {
        let biped = parse_biped(data)?;

        let mut damage_effects = Vec::new();
        let mut dmg_path_to_idx = BTreeMap::new();
        for (path, tag) in &data.tags {
            if path.ends_with(".damage_effect") {
                let idx = damage_effects.len();
                damage_effects.push(parse_damage_effect(path, tag, data, &biped));
                dmg_path_to_idx.insert(path.clone(), idx);
            }
        }

        let mut projectiles = Vec::new();
        let mut proj_path_to_idx = BTreeMap::new();
        for (path, tag) in &data.tags {
            if path.ends_with(".projectile") {
                let idx = projectiles.len();
                projectiles.push(parse_projectile(path, tag, data, &dmg_path_to_idx));
                proj_path_to_idx.insert(path.clone(), idx);
            }
        }

        let impact_materials = crate::impact_materials::ImpactMaterialsRouter::compile(&data.impact_materials)?;
        let mut burst_effects = BTreeMap::new();
        for (key, paths) in &data.burst_effects {
            let ids = paths.iter().map(|path| {
                impact_materials.effect_index(path).ok_or_else(|| format!("Missing effect {path}"))
            }).collect::<Result<Vec<_>, _>>()?;
            burst_effects.insert(key.clone(), ids);
        }
        let assault_bomb_damage = *dmg_path_to_idx.get(&data.assault_bomb_damage)
            .ok_or_else(|| format!("Missing {}", data.assault_bomb_damage))?;
        // Both pack tables use the sorted list of .projectile tag paths. Never
        // silently dispatch another projectile's effects if a pack is stale.
        if impact_materials.projectile_count() != projectiles.len() ||
            projectiles.iter().enumerate().any(|(i,p)| impact_materials.projectile_path(i) != Some(p.path.as_str())) {
            return Err("Mismatched projectile and surface effect tables".into());
        }
        let mut weapons = Vec::with_capacity(data.weapons.len());
        let mut weapon_id_to_idx = BTreeMap::new();
        for (id, row) in data.weapons.iter().chain(&data.objective_weapons) {
            let idx = weapons.len();
            let w = parse_weapon(idx, id, row, data, &proj_path_to_idx, &dmg_path_to_idx)?;
            weapon_id_to_idx.insert(id.clone(), idx);
            weapons.push(w);
        }

        let selections = data.weapon_selections.iter().filter_map(|(id, weight)| {
            let index = *weapon_id_to_idx.get(id)?;
            (*weight>0.0).then_some(crate::source::Selection{weight:*weight,index:index as i32})
        }).collect();
        let mut mounts = BTreeMap::new();
        for (id,row) in &data.mounts {
            let def = parse_weapon(mounts.len(),id,row,data,&proj_path_to_idx,&dmg_path_to_idx)?;
            if def.barrels.first().is_none_or(|b|b.projectile.is_none()) {
                return Err(format!("Missing mounted projectile for {id}"));
            }
            mounts.insert(id.clone(),def);
        }
        let mut grenades = Vec::with_capacity(CANONICAL_GRENADES.len());
        let mut grenade_id_to_idx = BTreeMap::new();
        for (idx, &gid) in CANONICAL_GRENADES.iter().enumerate() {
            let row = data
                .grenades
                .get(gid)
                .ok_or_else(|| format!("missing grenade {gid}"))?;
            let g = parse_grenade(idx, gid, row, data, &proj_path_to_idx, &dmg_path_to_idx)?;
            grenade_id_to_idx.insert(gid.to_string(), idx);
            grenades.push(g);
        }

        let mut equipment = Vec::with_capacity(CANONICAL_EQUIPMENT.len());
        let mut equip_id_to_idx = BTreeMap::new();
        for (idx, &eid) in CANONICAL_EQUIPMENT.iter().enumerate() {
            let row = data
                .equipment
                .get(eid)
                .ok_or_else(|| format!("missing equipment {eid}"))?;
            let e = parse_equipment(idx, eid, row, data, &proj_path_to_idx, &dmg_path_to_idx)?;
            equip_id_to_idx.insert(eid.to_string(), idx);
            equipment.push(e);
        }

        let respawn_time_s = data
            .slayer
            .get("respawn options")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|r| r.get("respawn time"))
            .and_then(|v| v.as_f64())
            .map(|x| x as f32)
            .filter(|&x| x > 0.0)
            .unwrap_or(5.0);

        Ok(Self {
            swat: data.swat.clone(),
            match_events:data.match_events.clone(),
            slayer_traits: crate::powerup_traits::PowerupTraitConfig::from_sandbox_data(data, false)?,
            projectile_effects: crate::projectile_effects::Table::compile(data, damage_effects.len(), &projectiles)?,
            impact_materials,
            impact_map: String::new(),
            burst_effects,
            assault_bomb_damage,
            biped,
            // units/vehicles.cpp::vehicle_is_flipped
            flip_threshold:(std::f32::consts::FRAC_PI_2 - data.globals["player control"][0]["minimum angle for vehicle flipping"]
                .as_f64().ok_or("missing vehicle flip angle")? as f32).cos(),
            biped_bound:data.biped["bounding radius"].as_f64().ok_or("missing biped bounding radius")? as f32,
            biped_offset:serde_json::from_value(data.biped["bounding offset"].clone()).map_err(|e|e.to_string())?,
            minimum_hold_time:data.globals["player control"][0]["minimum action hold time"]
                .as_f64().ok_or("Missing minimum action hold time")? as f32,
            zoom_look_threshold:data.globals["player control"][0]["pegged zoom supression threshold"]
                .as_f64().ok_or("Missing zoom suppression threshold")? as f32,
            crosshair_y: data.globals["player control"][0]["crosshair location"][1]
                .as_f64().ok_or("missing player control crosshair location")? as f32,
            camera: serde_json::from_value(data.globals["camera"][0].clone())
                .map_err(|e| format!("camera globals missing or invalid ({e}), rebuild sandbox data"))?,
            weapons,
            mounts,
            selections,
            weapon_id_to_idx,
            grenades,
            grenade_id_to_idx,
            equipment,
            equip_id_to_idx,
            projectiles,
            proj_path_to_idx,
            damage_effects,
            boarding_melee:data.biped["boarding"]["boarding melee damage"].as_str().and_then(|k|dmg_path_to_idx.get(k).copied()),
            dmg_path_to_idx,
            respawn_time_s,
        })
    }

    pub fn player_traits(&self, mode: u32) -> crate::powerup_traits::PowerupTraitConfig {
        if let Some(v) = self.swat.for_mode(mode) {
            crate::powerup_traits::PowerupTraitConfig::from_swat_variant(v)
        } else {
            crate::powerup_traits::PowerupTraitConfig { teams_enabled: mode == 1, ..self.slayer_traits }
        }
    }

    pub fn weapon_idx(&self, id: &str) -> Option<usize> {
        self.weapon_id_to_idx.get(id).copied()
    }

    pub fn grenade_idx(&self, id: &str) -> Option<usize> {
        self.grenade_id_to_idx.get(id).copied()
    }

    pub fn equip_idx(&self, id: &str) -> Option<usize> {
        self.equip_id_to_idx.get(id).copied()
    }
}

fn f32_at(v: &Value, key: &str, default: f32) -> f32 {
    v.get(key)
        .and_then(|x| x.as_f64())
        .map(|x| x as f32)
        .unwrap_or(default)
}

fn u32_at(v: &Value, key: &str, default: u32) -> u32 {
    v.get(key)
        .and_then(|x| x.as_u64())
        .map(|x| x as u32)
        .unwrap_or(default)
}

fn i32_at(v: &Value, key: &str, default: i32) -> i32 {
    v.get(key)
        .and_then(|x| x.as_i64())
        .map(|x| x as i32)
        .unwrap_or(default)
}

fn f32_pair(v: &Value, key: &str, default: [f32; 2]) -> [f32; 2] {
    let Some(arr) = v.get(key).and_then(|x| x.as_array()) else {
        return default;
    };
    if arr.len() < 2 {
        return default;
    }
    [
        arr[0].as_f64().unwrap_or(f64::from(default[0])) as f32,
        arr[1].as_f64().unwrap_or(f64::from(default[1])) as f32,
    ]
}

fn u8_pair(v: &Value, key: &str, default: [u8; 2]) -> [u8; 2] {
    let Some(arr) = v.get(key).and_then(|x| x.as_array()) else {
        return default;
    };
    if arr.len() < 2 {
        return default;
    }
    [
        arr[0].as_u64().unwrap_or(u64::from(default[0])) as u8,
        arr[1].as_u64().unwrap_or(u64::from(default[1])) as u8,
    ]
}

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str()).filter(|s| !s.is_empty())
}

fn parse_biped(data: &SandboxData) -> Result<BipedConfig, String> {
    let b = &data.biped;
    let p = data
        .player_information()
        .ok_or_else(|| "missing @player information".to_string())?;
    let phys = b
        .get("physics")
        .ok_or_else(|| "missing biped physics".to_string())?;
    let gphys = phys
        .get("ground physics")
        .ok_or_else(|| "missing biped ground physics".to_string())?;
    let unit = b
        .get("unit")
        .ok_or_else(|| "missing biped unit".to_string())?;
    let dmg = b
        .get("damage")
        .ok_or_else(|| "missing biped damage".to_string())?;
    let shield = dmg
        .get("shield")
        .ok_or_else(|| "missing biped shield".to_string())?;
    let body = dmg
        .get("body")
        .ok_or_else(|| "missing biped body".to_string())?;

    let max_slope_angle = f32_at(gphys, "maximum slope angle", 0.87266463);
    let mesh_idx = data
        .row_mesh(b)
        .ok_or_else(|| "missing biped mesh".to_string())?;

    let targets: Vec<AimTarget> = serde_json::from_value(b["targets"].clone())
        .map_err(|e| format!("invalid biped targets, rebuild sandbox data: {e}"))?;
    if targets.is_empty() || targets.iter().any(|t| !(1..=2).contains(&t.points.len())) {
        return Err("expected sphere or capsule target markers".into());
    }

    let body_recharge_fraction = f32_at(body, "recharge fraction", 0.0);
    let offset: Vec3=serde_json::from_value(b["bounding offset"].clone()).map_err(|e|e.to_string())?;
    let bound_center=if let Some(def)=data.vehicle_defs.first() {
        def.entry.pelvis_pos+crate::pickup_target::quat_rotate(def.entry.pelvis_quat,offset)
    } else {
        offset+Vec3::UP*(f32_at(phys,"height standing",0.725)*0.5)
    };
    Ok(BipedConfig {
        bound_center,
        targets,
        damage_info_flags: u32_at(dmg,"flags",0),
        // Tool resolves an unspecified fraction to full vitality. Verified
        // against all matching Spartan damage blocks in four MCC maps.
        body_recharge_fraction: if body_recharge_fraction == 0.0 { 1.0 } else { body_recharge_fraction },
        acceleration_scale: f32_at(b,"acceleration scale",1.0),
        snap_to_aim_line: u32_at(unit, "flags", 0) & 8 != 0,
        grenade_origin: serde_json::from_value(p["grenade origin"].clone())
            .map_err(|e| format!("invalid grenade origin: {e}"))?,
        gravity: GRAVITY,
        jump_velocity: f32_at(b, "jump velocity", 3.08),
        standing_height: f32_at(phys, "height standing", 0.725),
        crouching_height: f32_at(phys, "height crouching", 0.5),
        radius: f32_at(phys, "radius", 0.175),
        standing_eye: f32_at(b, "standing camera height", 0.62),
        crouching_eye: f32_at(b, "crouching camera height", 0.45),
        crouch_transition_time: f32_at(b, "crouch transition time", 0.2).max(1.0 / 30.0),
        max_slope_cos: max_slope_angle.cos(),
        adhesion: f32_at(gphys, "scale ground adhesion velocity", 0.0),
        slopes: [
            -f32_at(gphys, "downhill falloff angle", max_slope_angle).sin(),
            -f32_at(gphys, "downhill cutoff angle", max_slope_angle).sin(),
            f32_at(gphys, "downhill velocity scale", 1.0),
            f32_at(gphys, "uphill falloff angle", max_slope_angle).sin(),
            f32_at(gphys, "uphill cutoff angle", max_slope_angle).sin(),
            f32_at(gphys, "uphill velocity scale", 1.0),
        ],
        run_forward: f32_at(p, "run forward", 2.25),
        run_backward: f32_at(p, "run backward", 2.0),
        run_sideways: f32_at(p, "run sideways", 2.0),
        sneak_forward: f32_at(p, "sneak forward", 0.9),
        sneak_backward: f32_at(p, "sneak backward", 0.65),
        sneak_sideways: f32_at(p, "sneak sideways", 0.6),
        run_accel: f32_at(p, "run acceleration", 9.6),
        sneak_accel: f32_at(p, "sneak acceleration", 4.8),
        air_accel: f32_at(p, "airborne acceleration", 1.05),
        fov_rad: f32_at(unit, "camera field of view", 1.2217305),
        grenade_velocity: f32_at(unit, "grenade velocity", 10.0),
        grenade_count: i32_at(unit, "grenade count", 4),
        shield_max: f32_at(shield, "maximum shield vitality", 70.0),
        shield_stun_time: f32_at(shield, "stun time", 5.0),
        shield_recharge_time: f32_at(shield, "recharge time", 2.0),
        body_max: f32_at(body, "maximum vitality", 45.0),
        body_stun_time: f32_at(body, "stun time", 10.0),
        body_recharge_time: f32_at(body, "recharge time", 5.0),
        shield_material: str_at(shield, "global shield material name")
            .unwrap_or("energy_shield_thin_hum_masterchief")
            .to_string(),
        body_material: str_at(phys, "living material name")
            .unwrap_or("hard_metal_thin_hum_masterchief")
            .to_string(),
        mesh_idx,
    })
}

pub(crate) fn resolve_armor_multiplier(
    data: &SandboxData,
    table: usize,
    general_damage: Option<&str>,
    specific_damage: Option<&str>,
    armor_name: &str,
) -> f32 {
    let Some((specific_armor, general_armor)) = data.armor_selectors(armor_name) else {
        return 1.0;
    };
    let mut mult = 1.0_f32;
    let mut found_general = false;
    if let Some(gd) = general_damage {
        if gd != "none" {
            if let Some(ga) = general_armor {
                if let Some(m) = data.multiplier(table, gd, ga) {
                    mult *= m;
                    found_general = true;
                }
            }
            if !found_general {
                if let Some(m) = data.multiplier(table, gd, "all") {
                    mult *= m;
                }
            }
            if let Some(sa) = specific_armor {
                if let Some(m) = data.multiplier(table, gd, sa) {
                    mult *= m;
                }
            }
        }
    }
    if let Some(sd) = specific_damage {
        if sd != "none" {
            if let Some(sa) = specific_armor {
                if let Some(m) = data.multiplier(table, sd, sa) {
                    mult *= m;
                }
            } else if let Some(ga) = general_armor {
                if let Some(m) = data.multiplier(table, sd, ga) {
                    mult *= m;
                }
            }
        }
    }
    mult
}

fn parse_damage_effect(
    path: &str,
    tag: &Value,
    data: &SandboxData,
    biped: &BipedConfig,
) -> DamageEffectDef {
    let flags = u32_at(tag, "flags", 0);
    let effect_flags = u32_at(tag, "effect flags", 0);
    let side_effect = u32_at(tag, "side effect", 0) as u8;
    let emp_radius = f32_at(tag, "EMP radius", 0.0);
    let emp = tag
        .get("emp")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || side_effect == 3
        || emp_radius > 0.0;

    let general_damage = str_at(tag, "general_damage");
    let specific_damage = str_at(tag, "specific_damage");

    let shield_mult = resolve_armor_multiplier(
        data,
        0,
        general_damage,
        specific_damage,
        &biped.shield_material,
    );
    let body_mult = resolve_armor_multiplier(
        data,
        1,
        general_damage,
        specific_damage,
        &biped.body_material,
    );

    DamageEffectDef {
        path: path.to_string(),
        radius: f32_pair(tag, "radius", [0.0, 0.0]),
        cone: [f32_at(tag, "dmg inner cone angle", 0.0),
               f32_at(&tag["blah"], "dmg outer cone angle", 0.0)],
        aoe_core_radius: f32_at(tag, "AOE core radius", 0.0),
        damage_lower: f32_at(tag, "damage lower bound", 0.0),
        damage_upper: f32_pair(tag, "damage upper bound", [0.0, 0.0]),
        category: u32_at(tag, "category", 0) as u8,
        flags,
        effect_flags,
        side_effect,
        stun: f32_at(tag, "stun", 0.0),
        maximum_stun: f32_at(tag, "maximum stun", 0.0),
        stun_time: f32_at(tag, "stun time", 0.0),
        instant_accel: f32_at(tag, "instantaneous acceleration", 0.0),
        outward_velocity: f32_at(tag, "outward velocity", 0.0),
        emp_radius,
        camo_damage: f32_at(tag, "active camouflage damage", 0.0),
        emp,
        headshot: (flags & (1 << 1)) != 0,
        bypass_shields: (flags & (1 << 9)) != 0,
        shield_only: (flags & (1 << 6)) != 0,
        causes_flaming_death: (flags & (1 << 7)) != 0,
        does_not_hurt_owner: (flags & (1 << 0)) != 0,
        dont_scale_by_distance: (effect_flags & (1 << 0)) != 0,
        shield_mult,
        body_mult,
    }
}

fn extract_color_rgb<'a>(
    data: &'a SandboxData,
    tag_path: &'a str,
    depth: usize,
    visited: &mut std::collections::HashSet<&'a str>,
) -> Option<[f32; 3]> {
    if depth >= 16 || !visited.insert(tag_path) {
        return None;
    }
    let res = (|| {
        let tag = data.tags.get(tag_path)?;
        if let Some(arr) = tag.as_array() {
            for item in arr {
                if let Some(rgb) = item.get("rgb").and_then(|v| v.as_array()) {
                    if rgb.len() >= 3 {
                        return Some([
                            rgb[0].as_f64().unwrap_or(255.0) as f32 / 255.0,
                            rgb[1].as_f64().unwrap_or(255.0) as f32 / 255.0,
                            rgb[2].as_f64().unwrap_or(255.0) as f32 / 255.0,
                        ]);
                    }
                }
            }
        }
        if let Some(events) = tag.get("events").and_then(|v| v.as_array()) {
            for ev in events {
                if let Some(parts) = ev.get("parts").and_then(|v| v.as_array()) {
                    for part in parts {
                        if let Some(p) = part.get("type").and_then(|v| v.as_str()) {
                            if let Some(c) = extract_color_rgb(data, p, depth + 1, visited) {
                                return Some(c);
                            }
                        }
                    }
                }
            }
        }
        None
    })();
    visited.remove(tag_path);
    res
}

fn infer_projectile_color(path: &str, tag: &Value, data: &SandboxData) -> [f32; 3] {
    if let Some(atts) = tag
        .get("object")
        .and_then(|o| o.get("attachments"))
        .and_then(|a| a.as_array())
    {
        for att in atts {
            if let Some(tpath) = att.get("type").and_then(|v| v.as_str()) {
                let mut visited = std::collections::HashSet::new();
                if let Some(c) = extract_color_rgb(data, tpath, 0, &mut visited) {
                    return c;
                }
            }
        }
    }
    for key in [
        "detonation effect (airborne)",
        "detonation effect (ground)",
        "impact effect",
    ] {
        if let Some(ep) = str_at(tag, key) {
            let mut visited = std::collections::HashSet::new();
            if let Some(c) = extract_color_rgb(data, ep, 0, &mut visited) {
                return c;
            }
        }
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains("plasma_rifle_red") {
        [1.0, 0.25, 0.18]
    } else if lower.contains("plasma_pistol") {
        [0.35, 1.0, 0.35]
    } else if lower.contains("plasma") {
        [0.3, 0.72, 1.0]
    } else if lower.contains("needler") {
        [0.95, 0.35, 0.9]
    } else if lower.contains("beam_rifle") {
        [0.55, 0.45, 1.0]
    } else if lower.contains("spartan_laser") {
        [1.0, 0.15, 0.1]
    } else if lower.contains("sentinel") {
        [1.0, 0.55, 0.15]
    } else if lower.contains("carbine") {
        [0.45, 1.0, 0.35]
    } else if lower.contains("flamethrower") || lower.contains("firebomb") {
        [1.0, 0.45, 0.1]
    } else {
        [1.0, 0.85, 0.45]
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Flash {
    pub color: [f32; 3],
    pub radius: f32,
    pub lifetime: f32,
}

impl Flash {
    pub fn load(data: &SandboxData, path: &str) -> Option<Self> {
        let flash = data.tags.get(path)?.get("flash")?;
        Self::sprite(flash)
    }

    fn firing(data: &SandboxData, path: &str) -> Vec<(u16,u32,Self)> {
        let mut by_camera = BTreeMap::new();
        if let Some(profiles) = data.tags.get(path).and_then(|e|e["flash_profiles"].as_array()) {
            for p in profiles {
                if let Some(sprite) = Self::sprite(p) {
                    let camera = p["camera"].as_u64().unwrap_or(0) as u16;
                    let flags = p["flags"].as_u64().unwrap_or(0) as u32;
                    by_camera.entry(camera).or_insert((camera,flags,sprite));
                }
            }
        }
        by_camera.into_values().collect()
    }

    fn sprite(flash: &Value) -> Option<Self> {
        let rgb = flash["rgb"].as_array()?;
        Some(Self {
            color: std::array::from_fn(|i| rgb[i].as_u64().unwrap_or(255) as f32 / 255.0),
            radius: flash["diameter"].as_f64()? as f32 * 0.5,
            lifetime: flash["lifetime"].as_f64()? as f32,
        })
    }
}

fn trail_radius(data: &SandboxData, tag:&Value) -> Option<f32> {
    for t in tag["object"]["attachments"].as_array()? {
        let Some(effect) = t["type"].as_str().and_then(|k|data.tags.get(k)) else {continue};
        for event in effect["events"].as_array().into_iter().flatten() {
            for p in event["parts"].as_array().into_iter().flatten() {
                let Some(path) = p["type"].as_str() else {continue};
                if path.ends_with(".contrail_system") {
                    let w = data.tags.get(path)?[0]["size"][0].as_f64()? as f32;
                    if w>0.0 {return Some(w*0.5);}
                }
            }
        }
    }
    None
}

fn parse_projectile(
    path: &str,
    tag: &Value,
    data: &SandboxData,
    dmg_map: &BTreeMap<String, usize>,
) -> ProjectileDef {
    let flags = u32_at(tag, "flags", 0);
    let guided_lower = tag
        .get("blah")
        .and_then(|b| b.get("guided angular velocity (lower)"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as f32;
    let guided_upper = f32_at(tag, "guided angular velocity (upper)", 0.0);

    let mut material_responses = Vec::new();
    let mut default_response = 0u8;
    let mut default_bounce_parallel = 0.7_f32;
    let mut default_bounce_perp = 0.7_f32;

    if let Some(rows) = tag.get("material responses").and_then(|v| v.as_array()) {
        for r in rows {
            if let Some(cols) = r.as_array() {
                if cols.len() >= 16 {
                    let mat_name = cols[2].as_str().unwrap_or("").to_string();
                    let def_resp = cols[1].as_u64().unwrap_or(0) as u8;
                    let pot_resp = cols[4].as_u64().unwrap_or(0) as u8;
                    let bet = cols[7].as_array().map_or([0.0, 0.0], |a| {
                        [
                            a.first().and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                            a.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                        ]
                    });
                    let sr = cols[8].as_array().map_or([0.0, 0.0], |a| {
                        [
                            a.first().and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                            a.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32,
                        ]
                    });
                    let par = cols[14].as_f64().unwrap_or(0.0) as f32;
                    let perp = cols[15].as_f64().unwrap_or(0.0) as f32;
                    if mat_name == "default_material" {
                        default_response = def_resp;
                        default_bounce_parallel = par;
                        default_bounce_perp = perp;
                    }
                    material_responses.push(MaterialResponse {
                        material_name: mat_name,
                        default_response: def_resp,
                        potential_response: pot_resp,
                        between: bet,
                        speed_range: sr,
                        parallel_friction: par,
                        perpendicular_friction: perp,
                    });
                }
            }
        }
    }

    let lookup_dmg = |k: &str| str_at(tag, k).and_then(|p| dmg_map.get(p).copied());
    let super_det_damage = dmg_map
        .get("objects\\weapons\\pistol\\needler\\damage_effects\\needler_shard_super_detonation.damage_effect")
        .copied()
        .filter(|_| u32_at(tag, "super det. projectile count", 0) > 0);
    let super_det_attached = dmg_map
        .get("objects\\weapons\\pistol\\needler\\damage_effects\\needler_shard_attached_super_detonation.damage_effect")
        .copied()
        .filter(|_| u32_at(tag, "super det. projectile count", 0) > 0);

    ProjectileDef {
        reporting_type: u32_at(tag, "damage reporting type", 0) as u8,
        // Object definition -> model -> render_model. A shared leaf
        // name (e.g. plasma_rifle_red) says nothing about the geometry.
        mesh: tag.pointer("/object/render model").and_then(Value::as_str)
            .and_then(|path| data.models.values().find(|m|m.source==path))
            .map(|m|m.mesh),
        flash: str_at(tag,"detonation effect (ground)").and_then(|p|Flash::load(data,p)),
        trail_radius: trail_radius(data,tag),
        path: path.to_string(),
        flags,
        initial_velocity: f32_at(tag, "initial velocity", 0.0),
        final_velocity: f32_at(tag, "final velocity", 0.0),
        velocity_scale: [f32_at(tag, "ai velocity scale (normal)", 0.0),
                         f32_at(tag, "ai velocity scale (legendary)", 0.0)],
        max_lead_time: f32_at(tag, "autoaim leading max lead time", 0.0),
        air_gravity_scale: f32_at(tag, "air gravity scale", 0.0),
        maximum_range: f32_at(tag, "maximum range", 0.0),
        minimum_velocity: f32_at(tag, "minimum velocity", 0.0),
        arming_time: f32_at(tag, "arming time", 0.0),
        timer: f32_pair(tag, "timer", [0.0, 0.0]),
        detonation_timer_starts: u32_at(tag, "detonation timer starts", 0) as u8,
        super_det_count: u32_at(tag, "super det. projectile count", 0) as u8,
        super_det_time: f32_at(tag, "super det. time", 0.0),
        guided_angular_velocity_lower: guided_lower,
        guided_angular_velocity_upper: guided_upper,
        guided_outer_error_radius: f32_at(tag, "guided projectile (outer range) error radius", 0.0),
        collision_radius: f32_at(tag, "collision radius", 0.0),
        phantom_radius: crate::map_phantom::projectile_eligible(flags)
            .then(||f32_at(&tag["object"], "bounding radius", 0.0)),
        air_damage_range: f32_pair(tag, "air damage range", [0.0, 0.0]),
        travels_instantaneously: (flags & (1 << 5)) != 0,
        damage_scales_with_distance: (flags & (1 << 4)) != 0,
        impact_damage: lookup_dmg("impact damage"),
        boarding_time:f32_at(tag,"boarding detonation time",0.),
        boarding_damage:lookup_dmg("boarding detonation damage"),
        detonation_damage: lookup_dmg("detonation damage"),
        detonation_proximity: f32_at(tag, "material effect radius", 0.),
        projection_offset: tag.pointer("/fire bomb grenade/0/projection offset")
            .and_then(|x|x.as_f64()).unwrap_or_default() as f32,
        attached_detonation_damage: lookup_dmg("attached detonation damage"),
        super_detonation_damage: super_det_damage,
        super_det_attached_damage: super_det_attached,
        default_bounce_parallel,
        default_bounce_perp,
        default_response,
        material_responses,
        color_rgb: infer_projectile_color(path, tag, data),
    }
}

impl WeaponDef {
    // first_person_weapon_state_from_message resolves a handed clip before
    // the single-wield fallback. The left hand mirrors the right graph.
    pub fn clip(&self, name: &str, dual: bool) -> Option<crate::first_person::Timing> {
        if dual {
            if let Some(clip) = self.actions.get(&format!("{name}_right")) {
                return Some(*clip);
            }
        }
        self.actions.get(name).copied()
    }
}

fn parse_weapon(
    idx: usize,
    id: &str,
    row: &Value,
    data: &SandboxData,
    proj_map: &BTreeMap<String, usize>,
    dmg_map: &BTreeMap<String, usize>,
) -> Result<WeaponDef, String> {
    let mesh_idx = if row["mounted"].as_bool() == Some(true) {
        // Part of the parent rig. Never submit it as a loose weapon mesh.
        u16::MAX
    } else {
        data.row_mesh(row).ok_or_else(|| format!("missing mesh for weapon {id}"))?
    };
    let flags = u32_at(row, "flags", 0);
    let weapon_class = str_at(row, "weapon class").unwrap_or("rifle").to_string();
    let weapon_type = u32_at(row, "weapon type", 0) as u8;

    let display_name = match id {
        "assault_rifle" => "Assault Rifle",
        "automag" => "Automag",
        "battle_rifle" => "Battle Rifle",
        "beam_rifle" => "Beam Rifle",
        "brute_shot" => "Brute Shot",
        "covenant_carbine" => "Covenant Carbine",
        "energy_blade" => "Energy Sword",
        "excavator" => "Mauler",
        "flak_cannon" => "Fuel Rod Gun",
        "flamethrower" => "Flamethrower",
        "gravity_hammer" => "Gravity Hammer",
        "golf_club" => "Golf Club",
        "machinegun_turret" => "Machine Gun Turret",
        "magnum" => "Magnum",
        "missile_pod" => "Missile Pod",
        "needler" => "Needler",
        "plasma_cannon" => "Plasma Cannon",
        "plasma_pistol" => "Plasma Pistol",
        "plasma_rifle" => "Plasma Rifle",
        "plasma_rifle_red" => "Brute Plasma Rifle",
        "rocket_launcher" => "Rocket Launcher",
        "sentinel_gun" => "Sentinel Beam",
        "shotgun" => "Shotgun",
        "smg" => "SMG",
        "smg_silenced" => "Silenced SMG",
        "sniper_rifle" => "Sniper Rifle",
        "spartan_laser" => "Spartan Laser",
        "spike_rifle" => "Spiker",
        _ => id,
    }
    .to_string();

    let aa = row.get("weapon aim assist").unwrap_or(&Value::Null);
    let aim_assist = AimAssistDef {
        deviation_angle: f32_at(aa, "deviation angle", 0.),
        secondary_flags: u32_at(row, "secondary flags", 0),
        autoaim_angle: f32_at(aa, "autoaim angle", 0.05),
        autoaim_range: f32_at(aa, "autoaim range", 12.0),
        autoaim_falloff_range: f32_at(aa, "autoaim falloff range", 6.0),
        magnetism_angle: f32_at(aa, "magnetism angle", 0.1),
        magnetism_range: f32_at(aa, "magnetism range", 15.0),
        magnetism_falloff_range: f32_at(aa, "magnetism falloff range", 7.5),
    };

    let frames: BTreeMap<String,[i16;4]>=row.get("action_frames")
        .map(|v|serde_json::from_value(v.clone())).transpose()
        .map_err(|e|format!("invalid action keys for {id}: {e}"))?.unwrap_or_default();
    let actions=frames.into_iter().map(|(name,key)|(name,crate::first_person::Timing::decode(key)))
        .collect::<BTreeMap<_,_>>();
    let mut magazines = Vec::new();
    if let Some(arr) = row.get("magazines").and_then(|v| v.as_array()) {
        for m in arr {
            let loaded_max = i32_at(m, "rounds loaded maximum", 0);
            let rounds_reloaded = i32_at(m, "rounds reloaded", 0);
            magazines.push(MagazineDef {
                flags: u32_at(m, "flags", 0),
                rounds_recharged: i32_at(m, "rounds recharged", 0),
                rounds_initial: i32_at(m, "rounds total initial", 0),
                rounds_max: i32_at(m, "rounds total maximum", 0),
                loaded_max,
                discard_loaded: u32_at(m,"flags",0)&1!=0,
                rounds_reloaded,
                shell_by_shell: m
                    .get("shell_by_shell")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            });
        }
    }

    let mut triggers = Vec::new();
    if let Some(arr) = row.get("new triggers").and_then(|v| v.as_array()) {
        for t in arr {
            let ch = t.get("charging").unwrap_or(&Value::Null);
            triggers.push(TriggerDef {
                behavior: u32_at(t, "behavior", 0) as u8,
                secondary_action: i32_at(&t["autofire"], "secondary action", 0),
                primary_barrel: i32_at(t, "primary barrel", 0),
                secondary_barrel: i32_at(t, "secondary barrel", -1),
                charging_time: f32_at(ch, "charging time", 0.0),
                charged_time: f32_at(ch, "charged time", 0.0),
                overcharged_action: u32_at(ch, "overcharged action", 0) as u8,
                charged_drain_rate: f32_at(ch, "charged drain rate", 0.0),
                lock_on_acquire_time: f32_at(t, "lock-on acquire time", 0.0),
                lock_on_hold_time: f32_at(t, "lock-on hold time", 0.0),
            });
        }
    }

    let point = |v: &Value| -> Option<Vec3> {
        let p = v.as_array()?;
        Some(Vec3::new(p.first()?.as_f64()? as f32,p.get(1)?.as_f64()? as f32,p.get(2)?.as_f64()? as f32))
    };
    let mut barrels = Vec::new();
    if let Some(arr) = row.get("barrels").and_then(|v| v.as_array()) {
        for b in arr {
            let f = b.get("firing").unwrap_or(&Value::Null);
            let fe = b.get("firing error").unwrap_or(&Value::Null);
            let de = b.get("dual weapon error").unwrap_or(&Value::Null);
            let proj = str_at(b, "projectile").and_then(|p| proj_map.get(p).copied());
            let mut projectiles_per_shot = u32_at(b, "projectiles per shot", 1) as u8;
            let mut distribution_angle = f32_at(b, "distribution angle", 0.0);
            // H3EK tag export leaves shotgun/mauler pellet block at 1/0.0 while
            // shotgun_bullet (10 max dmg) and excavator_shard (7 max dmg) are per-pellet.
            // Spec §4 reports 7.5° shotgun cone.
            if id == "shotgun" && projectiles_per_shot <= 1 {
                projectiles_per_shot = 15;
                if distribution_angle <= 0.0 {
                    distribution_angle = 7.5_f32.to_radians();
                }
            } else if id == "excavator" && projectiles_per_shot <= 1 {
                projectiles_per_shot = 7;
                if distribution_angle <= 0.0 {
                    distribution_angle = 6.5_f32.to_radians();
                }
            }
            barrels.push(BarrelDef {
                owner_predicts: crate::game::network_prediction::predicts_projectile(i32_at(b, "prediction type", 0)),
                flashes: b["firing effects"][0]["firing effect"].as_str().map(|p|Flash::firing(data,p)).unwrap_or_default(),
                fp_offsets: b["first person offset"].as_array().into_iter().flatten()
                    .filter_map(|p| point(&p["first person offset"])).collect(),
                flags: u32_at(b, "flags", 0),
                magazine_index: i32_at(b, "magazine", -1),
                min_rounds_loaded: i32_at(b, "minimum rounds loaded", 0),
                rof: f32_pair(f, "rounds per second", [0.0, 0.0]),
                accel_time: f32_at(f, "acceleration time", 0.0),
                decel_time: f32_at(f, "deceleration time", 0.0),
                shots_per_fire: u8_pair(f, "shots per fire", [0, 0]),
                fire_recovery_time: f32_at(f, "fire recovery time", 0.0),
                rounds_per_shot: i32_at(b, "rounds per shot", 1),
                projectiles_per_shot,
                distribution_angle,
                distribution_function: u32_at(b, "distribution function", 0) as u8,
                age_per_round: f32_at(b, "age generated per round", 0.0),
                heat_per_round: f32_at(b, "heat generated per round", 0.0),
                minimum_error: f32_at(b, "minimum error", 0.0),
                error_angle: f32_pair(b, "error angle", [0.0, 0.0]),
                error_accel_time: f32_at(fe, "acceleration time", 0.0),
                error_decel_time: f32_at(fe, "deceleration time", 0.0),
                dual_error_accel_time: f32_at(de, "acceleration time", 0.0),
                dual_error_decel_time: f32_at(de, "deceleration time", 0.0),
                dual_error_angle: f32_pair(de, "error angle", [0.0, 0.0]),
                dual_damage_scale: f32_at(de, "dual wield damage scale", 1.0),
                projectile: proj,
            });
        }
    }

    let mp = row.get("melee damage parameters").unwrap_or(&Value::Null);
    let lookup_dmg = |k: &str| str_at(mp, k).and_then(|p| dmg_map.get(p).copied());
    let is_sword = id == "energy_blade";
    let is_hammer = weapon_class == "hammer";
    let external_aging = f32_at(row, "external aging amount", 0.0);
    let melee = MeleeDef {
        pyramid_angles: f32_pair(mp, "damage pyramid angles", [0.34906584, 0.17453292]),
        pyramid_depth: f32_at(mp, "damage pyramid depth", 0.6),
        hit1_damage: lookup_dmg("1st hit melee damage"),
        hit2_damage: lookup_dmg("2nd hit melee damage"),
        hit3_damage: lookup_dmg("3rd hit melee damage"),
        clang_damage: lookup_dmg("clang melee damage"),
        lunge_damage: lookup_dmg("lunge melee damage"),
        empty_damage: lookup_dmg("empty melee damage"),
        energy_per_strike: if is_sword && external_aging == 0.0 {
            0.10
        } else {
            external_aging
        },
    };

    let hammer_aoe_damage = if is_hammer {
        dmg_map
            .get("objects\\weapons\\melee\\gravity_hammer\\damage_effects\\gravity_hammer_explosion.damage_effect")
            .copied()
    } else {
        None
    };

    let tracking_type = row
        .get("tracking")
        .and_then(|t| t.get("tracking type"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u8;

    let zoom_time_s = row
        .get("zoom_time")
        .or_else(|| row.get("zoom time"))
        .and_then(|v| v.as_f64())
        .map(|x| x as f32)
        .unwrap_or(0.0);

    Ok(WeaponDef {
        mounted: data.mounts.contains_key(id),
        // items/weapons.cpp uses the first ready duration for the turn-on
        // timer, separately from ready-for-use and animation length.
        turn_on_seconds: f32_at(row, "turn on time", 0.0),
        ready_for_use_seconds: f32_at(row, "weapon ready-for-use time", 0.0),
        turn_on_ticks: (f32_at(row, "turn on time", 0.0) * crate::clock::TICK_HZ).round() as u8,
        trigger_positions: row["trigger_positions"].as_array().into_iter().flatten().filter_map(point).collect(),
        idx,
        id: id.to_string(),
        display_name,
        mesh_idx,
        fire_audio_key: if id=="plasma_cannon" {"plasma_turret_fire".into()} else {format!("{id}_fire")},
        weapon_class,
        weapon_type,
        multiplayer_type:u32_at(row,"multiplayer weapon type",0) as i16,
        reporting_type:i32_at(row,"melee damage reporting type",0),
        barrel_reporting_type:i32_at(&row["barrels"][0],"damage effect reporting type",0),
        flags,
        dual_wieldable: row
            .get("dual_wieldable")
            .and_then(|v| v.as_bool())
            .unwrap_or((flags & (1 << 22)) != 0),
        third_person: row
            .get("third_person")
            .and_then(|v| v.as_bool())
            .unwrap_or((flags & (1 << 21)) != 0),
        // game_engine_candy_monitor.cpp::scenario_object_get_abandonment_time_seconds
        abandonment_seconds: match i32_at(row,"abandonment",0) {
            n if n>0 => n as u32, _=>10,
        },
        support: row
            .get("support")
            .and_then(|v| v.as_bool())
            .unwrap_or((flags & (1 << 13)) != 0),
        forward_move_penalty: f32_at(row, "forward movement penalty", 0.0),
        sideways_move_penalty: f32_at(row, "sideways movement penalty", 0.0),
        movement_penalized_mode: u32_at(row, "movement penalized", 0) as u8,
        is_melee_only: (flags & (1 << 24)) != 0 || triggers.is_empty(),
        is_sword,
        is_hammer,
        zoom_levels: u32_at(row, "magnification levels", 0) as u8,
        zoom_range: f32_pair(row, "magnification range", [1.0, 1.0]),
        zoom_time_s,
        actions,
        fp_motion: ["max movement acceleration", "max movement velocity",
                    "max turning acceleration", "max turning velocity"].map(|key|f32_at(row,key,0.0)),
        aim_assist,
        heat_recovery_threshold: f32_at(row, "heat recovery threshold", 0.0),
        overheated_threshold: f32_at(row, "overheated threshold", 0.0),
        heat_loss_per_sec: f32_at(row, "heat loss per second", 0.0),
        overheated_heat_loss_per_sec: f32_at(row, "overheated heat loss per second", 0.0),
        heat_loss_age_scale: f32_at(row, "age heat recovery penalty", 0.0),
        active_camo_ding: f32_at(row, "active camo ding", 0.),
        active_camo_regrowth: f32_at(row, "active camo regrowth rate", 0.),
        tracking_type,
        magazines,
        triggers,
        barrels,
        melee,
        hammer_aoe_damage,
    })
}

fn parse_grenade(
    idx: usize,
    id: &str,
    row: &Value,
    data: &SandboxData,
    proj_map: &BTreeMap<String, usize>,
    dmg_map: &BTreeMap<String, usize>,
) -> Result<GrenadeDef, String> {
    let mesh_idx = data
        .row_mesh(row)
        .ok_or_else(|| format!("missing mesh for grenade {id}"))?;
    let proj_path = str_at(row, "projectile")
        .ok_or_else(|| format!("missing projectile for grenade {id}"))?;
    let projectile = *proj_map
        .get(proj_path)
        .ok_or_else(|| format!("unknown projectile {proj_path}"))?;

    let attached_damage = data
        .tags
        .get(proj_path)
        .and_then(|t| str_at(t, "attached detonation damage"))
        .and_then(|p| dmg_map.get(p).copied());

    Ok(GrenadeDef {
        idx,
        id: id.to_string(),
        max_count: i32_at(row, "maximum count", 2),
        throw_velocity: f32_at(row, "throw_velocity", 10.0),
        mesh_idx,
        projectile,
        attached_damage,
    })
}

fn parse_equipment(
    idx: usize,
    id: &str,
    row: &Value,
    data: &SandboxData,
    proj_map: &BTreeMap<String, usize>,
    dmg_map: &BTreeMap<String, usize>,
) -> Result<EquipmentDef, String> {
    let pickup_mesh_idx = data
        .row_mesh(row)
        .ok_or_else(|| format!("missing mesh for equipment {id}"))?;
    let mesh_idx = data.mesh(id).unwrap_or(pickup_mesh_idx);

    let powerup_arr = row.get("multiplayer powerup").and_then(|v| v.as_array());
    let is_powerup = powerup_arr.is_some();
    let powerup_flavor = powerup_arr
        .and_then(|a| a.first())
        .map(|p| i32_at(p, "flavor", -1))
        .unwrap_or(-1);

    let dep = row.get("deployed").unwrap_or(&Value::Null);
    let prox = dep
        .get("proximity mine")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .unwrap_or(&Value::Null);
    let spawner = row
        .get("spawner")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .unwrap_or(&Value::Null);

    let spawn_velocity = f32_at(spawner, "spawn velocity", 2.0);
    let duration = {
        let sd = f32_at(prox, "self destruct time", 0.0);
        if sd > 0.0 {
            sd
        } else {
            let d = f32_at(dep, "duration", 0.0);
            if d > 0.0 {
                d
            } else if id == "instantcover" {
                20.0
            } else if id == "autoturret" {
                30.0
            } else if is_powerup {
                30.0
            } else {
                15.0
            }
        }
    };

    let arm_time = match id {
        "tripmine" => f32_at(prox, "arm time", 1.0),
        "gravlift" => f32_at(dep, "phantom volume activation time", 0.5),
        "autoturret" => 1.5,
        _ => 0.25,
    };

    let dep_obj_radius = dep
        .get("object")
        .map(|o| f32_at(o, "bounding radius", 0.0))
        .unwrap_or(0.0);
    let danger_radius = f32_at(dep, "danger radius", 0.0);
    let radius = match id {
        "bubbleshield" => dep_obj_radius.max(2.0),
        "regenerator" => 2.25,
        "powerdrain" => danger_radius.max(3.0),
        "gravlift" => danger_radius,
        "tripmine" => danger_radius.max(1.5),
        "instantcover" => dep_obj_radius.max(0.85),
        "superflare" => danger_radius.max(4.5),
        "jammer" => danger_radius.max(3.0),
        "autoturret" => 12.0,
        _ => 0.35,
    };

    let dmg_arr = row
        .get("damage")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .unwrap_or(&Value::Null);
    let shield_health = dmg_arr
        .get("shield")
        .map(|s| f32_at(s, "maximum shield vitality", 0.0))
        .unwrap_or(0.0);
    let body_health = dmg_arr
        .get("body")
        .map(|b| f32_at(b, "maximum vitality", 0.0))
        .unwrap_or(0.0);

    let damage_effect = str_at(prox, "explosion damage effect").and_then(|p| dmg_map.get(p).copied());
    let field_damage_effect = if id == "powerdrain" {
        dmg_map
            .get("objects\\equipment\\powerdrain\\damage_effects\\powerdrain_field.damage_effect")
            .copied()
    } else if id == "autoturret" {
        dmg_map
            .get("objects\\equipment\\autoturret\\damage_effects\\autoturret_beam_impact.damage_effect")
            .copied()
    } else {
        None
    };

    let turret_projectile = if id == "autoturret" {
        proj_map
            .get("objects\\equipment\\autoturret\\projectiles\\autoturret_beam.projectile")
            .copied()
    } else {
        None
    };

    let noise = dep
        .get("moition tracker noise")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .unwrap_or(&Value::Null);

    let display_name = match id {
        "bubbleshield" => "Bubble Shield",
        "regenerator" => "Regenerator",
        "powerdrain" => "Power Drain",
        "gravlift" => "Grav Lift",
        "tripmine" => "Trip Mine",
        "instantcover" => "Deployable Cover",
        "superflare" => "Flare",
        "jammer" => "Radar Jammer",
        "autoturret" => "Auto-Turret",
        "powerup_blue" => "Active Camo",
        "powerup_red" => "Overshield",
        "powerup_yellow" => "Custom Powerup",
        _ => id,
    }
    .to_string();

    Ok(EquipmentDef {
        lift: crate::map_phantom::Device::parse(row)?,
        pickup_cue: str_at(row, "pickup sound").and_then(|s|s.rsplit('\\').next()).unwrap_or("weapon_pickup").to_owned(),
        idx,
        id: id.to_string(),
        display_name,
        mesh_idx,
        pickup_mesh_idx,
        duration,
        radius,
        arm_time: f32_at(noise, "arm time", arm_time),
        trigger_time: f32_at(prox, "trigger time", 0.0),
        trigger_velocity: f32_at(prox, "trigger velocity", 0.0),
        spawn_velocity,
        spawn_radius:f32_at(spawner, "spawn radius", 0.0),
        spawn_height:f32_at(spawner, "spawn z offset", 0.0),
        spawn_area:f32_at(spawner, "spawn area radius",0.0),
        spawn_type:i32_at(spawner, "type",0),
        shield_health,
        body_health,
        damage_effect,
        field_damage_effect,
        turret_projectile,
        damage_pill: row.get("damage_pill").map(|p|serde_json::from_value(p.clone())).transpose().map_err(|e|format!("invalid {id} capsule: {e}"))?,
        flash_radius: f32_at(noise, "flash radius", 0.0),
        noise_radius: f32_at(noise, "noise radius", 0.0),
        noise_count: u32_at(noise, "noise count", 0) as u8,
        is_powerup,
        powerup_flavor,
    })
}
