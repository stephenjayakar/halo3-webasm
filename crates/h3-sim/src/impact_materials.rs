//! Halo 3 projectile-to-environment impact material & effect routing runtime.
//!
//! All routing logic executes the original Halo 3 C++ routines compiled directly
//! via `// @source` in `crates/h3-sim/native/impact_materials.cpp.in`:
//! - `source/physics/collisions.cpp`: `collision_get_surface_material`
//! - `source/physics/water_physics.cpp`: `water_physics_test_sphere`,
//!   `water_physics_test_vector`
//! - `source/game/materials.cpp`: `global_material_is_type`,
//!   `global_material_resolve_underwater_material_proxy`
//! - `source/effects/material_effects.cpp`: `material_effects_fallback_effect_type`,
//!   `material_effect_resolve_effect_type`, `material_effect_find_material_internal`,
//!   `material_effect_find_material`, `global_material_material_effect_find_material_recursive`,
//!   `material_effect_find_effects`
//! - `source/items/projectiles.cpp`: `projectile_definition_find_material_response`,
//!   `projectile_get_effects_by_projectile`, `projectile_create_water_effects`,
//!   `projectile_create_impact_effects`, `projectile_create_detonation_effect`,
//!   `projectile_collision`

use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

pub const EFFECT_TYPE_IMPACT: i16 = 15;
pub const EFFECT_TYPE_FIZZLE: i16 = 16;
pub const EFFECT_TYPE_OVERPENETRATE: i16 = 17;
pub const EFFECT_TYPE_ATTACH: i16 = 18;
pub const EFFECT_TYPE_BOUNCE: i16 = 19;
pub const EFFECT_TYPE_RICOCHET: i16 = 20;

pub const RESPONSE_IMPACT: i16 = 0;
pub const RESPONSE_FIZZLE: i16 = 1;
pub const RESPONSE_OVERPENETRATE: i16 = 2;
pub const RESPONSE_ATTACH: i16 = 3;
pub const RESPONSE_BOUNCE: i16 = 4;
pub const RESPONSE_BOUNCE_DUD: i16 = 5;
pub const RESPONSE_FIZZLE_RICOCHET: i16 = 6;

const EFFECT_TYPE_COUNT: usize = 23;
// The decompilation uses per-engine caches. Serialize access between
// independently running native test simulations. Browser modules are isolated.
#[cfg(not(target_arch = "wasm32"))]
static IMPACT_ENGINE: std::sync::Mutex<()> = std::sync::Mutex::new(());
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------
// JSON deserialization schema matching tools/impact_materials.py::pack(out)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ImpactMaterialsData {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub water_material: i16,
    #[serde(default)]
    pub effects: Vec<String>,
    #[serde(default)]
    pub materials: Vec<GlobalMaterialRow>,
    #[serde(default)]
    pub material_effects: Vec<MaterialEffectTagRow>,
    #[serde(default)]
    pub projectiles: Vec<ProjectileImpactRow>,
    #[serde(default)]
    pub maps: BTreeMap<String, MapMaterialRow>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GlobalMaterialRow {
    pub name: String,
    pub parent: i16,
    #[serde(default)]
    pub underwater_proxies: Vec<[i16; 2]>,
    pub small_sound: Option<i16>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct MaterialEffectTagRow {
    pub path: String,
    #[serde(default)]
    pub types: Vec<(u8, Vec<[i16; 4]>)>,
    #[serde(default)]
    pub sounds: Vec<(u8, Vec<[i16; 4]>)>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ProjectileImpactRow {
    pub path: String,
    pub flags: u32,
    pub foot: i16,
    pub impact_effect: i16,
    pub object_impact_effect: i16,
    pub detonation_started: i16,
    pub detonation_effect_ground: i16,
    pub detonation_effect_airborne: i16,
    pub super_detonation: i16,
    pub minimum_velocity: f32,
    pub detonation_timer: f32,
    #[serde(default)]
    pub responses: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RmtrTableRow {
    pub slot: u16,
    pub materials: [i16; 4],
    pub uv_scale: [f32; 2],
    pub grid_size: u16,
    pub winners_2bit_b64: String,
    #[serde(default)]
    pub uv_planes: BTreeMap<String, [[f32; 3]; 2]>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WaterInstanceRow {
    pub flow_direction: [f32; 3],
    pub flow_velocity: f32,
    #[serde(default)]
    pub planes: Vec<[f32; 4]>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct MapMaterialRow {
    pub default_material: i16,
    #[serde(default)]
    pub slots: Vec<Option<i16>>,
    #[serde(default)]
    pub instance_overrides: BTreeMap<String, BTreeMap<String, i16>>,
    #[serde(default)]
    pub rmtr: Vec<RmtrTableRow>,
    #[serde(default)]
    pub water_instances: Vec<WaterInstanceRow>,
}

// ---------------------------------------------------------------------------
// C ABI structs matching crates/h3-sim/native/impact_materials.cpp.in
// ---------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactGlobalMaterial {
    parent_index: i16,
    proxy_start: u16,
    proxy_count: u16,
    small_sound: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactUnderwaterProxy {
    underwater_material: i16,
    proxy_material: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactFootEntry {
    global_material_index: i16,
    effect_index: i16,
    second_effect_index: i16,
    sweetener_mode: u8,
    _pad: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct H3ImpactFootTypeRange {
    start: u32,
    count: u16,
    sound_count: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactResponseRow {
    flags: u16,
    response: i16,
    material_index: i16,
    potential_response: i16,
    potential_flags: u16,
    scale_effects_by: i16,
    chance: f32,
    angle_lo: f32,
    angle_hi: f32,
    vel_lo: f32,
    vel_hi: f32,
    angle_noise: f32,
    velocity_noise: f32,
    initial_friction: f32,
    parallel_friction: f32,
    perpendicular_friction: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactProjectileDef {
    flags: u32,
    foot_index: i16,
    impact_effect: i16,
    object_impact_effect: i16,
    detonation_started: i16,
    detonation_effect_ground: i16,
    detonation_effect_airborne: i16,
    super_detonation: i16,
    _pad: i16,
    minimum_velocity: f32,
    detonation_timer: f32,
    response_start: u32,
    response_count: u16,
    _pad2: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactInstanceOverride {
    instance: u32,
    slot: u16,
    material_index: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactRmtrSlot {
    slot: u16,
    grid_size: u16,
    instance: u32,
    materials: [i16; 4],
    uv_plane_u: [f32; 3],
    uv_plane_v: [f32; 3],
    uv_scale: [f32; 2],
    winners_offset: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactWaterInstance {
    flow_direction: [f32; 3],
    flow_velocity: f32,
    plane_start: u32,
    plane_count: u16,
    _pad: u16,
}

#[repr(C)]
struct H3ImpactTableView {
    generation: u64,
    materials: *const H3ImpactGlobalMaterial,
    material_count: u32,
    proxies: *const H3ImpactUnderwaterProxy,
    proxy_count: u32,
    foot_entries: *const H3ImpactFootEntry,
    foot_entry_count: u32,
    foot_ranges: *const H3ImpactFootTypeRange,
    foot_count: u32,
    responses: *const H3ImpactResponseRow,
    response_count: u32,
    projectiles: *const H3ImpactProjectileDef,
    projectile_count: u32,
    map_slots: *const i16,
    map_slot_count: u32,
    map_overrides: *const H3ImpactInstanceOverride,
    map_override_count: u32,
    map_rmtr: *const H3ImpactRmtrSlot,
    map_rmtr_count: u32,
    map_rmtr_winners: *const u8,
    map_rmtr_winners_len: u32,
    map_water_instances: *const H3ImpactWaterInstance,
    map_water_instance_count: u32,
    map_water_planes: *const f32,
    map_water_plane_count: u32,
    water_material_index: i16,
    default_material_index: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct H3ImpactQuery {
    projectile_index: i32,
    tri_instance: u32,
    tri_material_id: u16,
    tri_flags: u16,
    is_object_impact: u8,
    collision_count: u8,
    timer_started: u8,
    force_impact_only: u8,
    position: [f32; 3],
    prev_position: [f32; 3],
    normal: [f32; 3],
    velocity: [f32; 3],
    damage_scale: f32,
    rng_seed: u32,
    check_water_crossing: u8,
    _pad0: u8,
    override_global_material: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct H3ImpactResult {
    primary_effect: i16,
    effects: [i16; 6],
    effect_count: u8,
    water_effect_count: u8,
    water_effects: [i16; 3],
    water_crossed: u8,
    underwater: u8,
    resolved_surface_material: i16,
    resolved_material: i16,
    response_type: i16,
    effect_type: i16,
    detonate: u8,
    bounced: u8,
    detonation_effect: i16,
    effect_scale: f32,
    water_point: [f32; 3],
    water_normal: [f32; 3],
    out_velocity: [f32; 3],
    out_rng_seed: u32,
    impact_material: i16,
    impact_created: u8,
    reserved: u8,
    effect_scale_b: f32,
    sounds: [u16; 3],
    water_sounds: [u16; 3],
}

/// Inputs retained by the projectile datum until projectiles_detonate.
#[repr(C)]
#[derive(Clone,Copy)]
pub(crate) struct Detonation {
    pub origin: [f32;3],
    pub velocity: [f32;3],
    pub normal: [f32;3],
    pub proximity: f32,
    pub projection_offset: f32,
    pub projectile_index: i32,
    pub seed: u32,
    pub attached: u8,
    pub anchored: u8,
    pub supercombine: u8,
    pub impact_created: u8,
    pub impact_material: i16,
    pub reserved: u16,
}
#[repr(C)]
#[derive(Default)]
pub struct DetonationEffects {
    pub forward_point:[f32;3],
    pub forward:[f32;3],
    pub material:i16,
    pub effects:[i16;6],
    pub detonation:i16,
    pub sounds:[u16;3],
}
const _: () = {
    assert!(std::mem::size_of::<H3ImpactResult>()==100);
    assert!(std::mem::size_of::<Detonation>()==60);
    assert!(std::mem::size_of::<DetonationEffects>()==48);
};

type WorldPtr = *const std::ffi::c_void;
type Cast = unsafe extern "C" fn(WorldPtr,&[f32;3],&[f32;3],*mut [f32;3],*mut u32,*mut u16)->i32;
type Surface = Option<([f32;3],u32,u16)>;

unsafe extern "C" fn cast_surface<F:Fn([f32;3],[f32;3])->Surface>(
    ptr:WorldPtr, origin:&[f32;3], delta:&[f32;3],
    point:*mut [f32;3], instance:*mut u32, id:*mut u16,
)->i32 {
    // Only called while the typed closure in detonate() is live.
    let query=unsafe { &*ptr.cast::<F>() };
    let Some((p,i,m))=query(*origin,*delta) else {return 0};
    unsafe { point.write(p); instance.write(i); id.write(m); }
    1
}

extern "C" {
    fn h3_impact_resolve(
        table: *const H3ImpactTableView,
        query: *const H3ImpactQuery,
        out: *mut H3ImpactResult,
    );
    fn h3_impact_resolve_object(
        table: *const H3ImpactTableView, query: *const H3ImpactQuery,
        contact: *const ContactDamage, out: *mut H3ImpactResult,
    );
    fn h3_impact_resolve_surface_material(
        table: *const H3ImpactTableView,
        instance: u32,
        material_id: u16,
        position: *const f32,
    ) -> i16;
    fn h3_impact_detonate(table:*const H3ImpactTableView,input:&Detonation,world:WorldPtr,cast:Cast,out:&mut DetonationEffects);
    fn h3_impact_detonation_effect(
        table: *const H3ImpactTableView,
        projectile_index: i32,
        airborne: u8,
        super_det: u8,
    ) -> i16;
}

// ---------------------------------------------------------------------------
// Public Rust API
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct ImpactRequest {
    /// Projectile index matching `CompiledSandbox::projectiles` (sorted `.projectile` order).
    pub projectile_index: usize,
    /// H3C1 triangle `instance` (`0` = base BSP, `> 0` = instanced geometry / crate).
    pub tri_instance: u32,
    /// H3C1 triangle `material_id` (`255` = default material).
    pub tri_material_id: u16,
    /// H3C1 triangle surface flags.
    pub tri_flags: u16,
    /// World-space impact position.
    pub position: [f32; 3],
    /// Previous world-space position (origin/prev tick, used for water-surface crossing).
    pub prev_position: [f32; 3],
    /// World-space hit surface normal.
    pub normal: [f32; 3],
    /// Projectile velocity vector (for hitscan/instant shots, pass `dir * speed`).
    pub velocity: [f32; 3],
    /// Damage scale `[0, 1]` used when `response.scale_effects_by == 0`.
    pub damage_scale: f32,
    /// Deterministic RNG seed (updated in `ImpactOutcome::out_rng_seed`).
    pub rng_seed: u32,
    /// Prior collision/bounce count (`0` on initial impact).
    pub collision_count: u8,
    /// `true` for dynamic object hit (`collision.type == 4`), `false` for environment/BSP.
    pub is_object_impact: bool,
    /// `true` if projectile detonation timer has already started.
    pub timer_started: bool,
    /// `true` to invoke direct `projectile_create_impact_effects` (e.g., beam impact).
    pub force_impact_only: bool,
    /// `true` to also evaluate `projectile_create_water_effects` along `prev_position -> position`.
    pub check_water_crossing: bool,
    /// Optional explicit global material index overriding H3C1 lookup.
    pub override_global_material: Option<i16>,
}

/// Already computed object response for projectile_collision. No second
/// damage application is permitted by this presentation callback.
#[repr(C)]
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct ContactDamage {
    pub object_type: i32,
    pub material: i32,
    pub shield_material: i32,
    pub collision_damage: i32,
    pub shield: f32,
    pub body: f32,
    pub shield_damage: f32,
    pub body_damage: f32,
    pub scaled_body_damage: f32,
}
const _: () = assert!(std::mem::size_of::<ContactDamage>() == 36);

impl Default for ImpactRequest {
    fn default() -> Self {
        Self {
            projectile_index: 0,
            tri_instance: 0,
            tri_material_id: 255,
            tri_flags: 0,
            position: [0.0; 3],
            prev_position: [0.0; 3],
            normal: [0.0, 0.0, 1.0],
            velocity: [0.0, 0.0, -100.0],
            damage_scale: 1.0,
            rng_seed: 1,
            collision_count: 0,
            is_object_impact: false,
            timer_started: false,
            force_impact_only: false,
            check_water_crossing: true,
            override_global_material: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImpactOutcome {
    pub impact_material: i16,
    pub impact_created: bool,
    /// Primary packed effect index into `web/assets/impact_materials.json["effects"]`.
    pub primary_effect: Option<u16>,
    /// All emitted visual effect indices in exact Halo 3 dispatch order.
    pub effects: [Option<u16>; 6],
    pub effect_count: u8,
    /// Whether the projectile crossed a map water volume surface along `prev_position -> position`.
    pub water_crossed: bool,
    /// Packed effect indices emitted by `projectile_create_water_effects` at `water_point`.
    pub water_effects: [Option<u16>; 3],
    pub water_effect_count: u8,
    /// One-based indices into impact_audio.impulses. Zero terminates each list.
    pub sounds: [u16; 3],
    pub water_sounds: [u16; 3],
    pub water_point: [f32; 3],
    pub water_normal: [f32; 3],
    /// `true` if `global_material_resolve_underwater_material_proxy` redirected the material.
    pub underwater: bool,
    /// Global material index from `collision_get_surface_material` (before underwater proxy).
    pub resolved_surface_material: i16,
    /// Global material index after `global_material_resolve_underwater_material_proxy`.
    pub resolved_material: i16,
    /// Chosen projectile material response enum (`0..=6`).
    pub response_type: i16,
    /// `e_effect_type` passed to `material_effect_find_effects` (`15..=20`).
    pub effect_type: i16,
    pub detonate: bool,
    pub bounced: bool,
    /// Projectile ground detonation effect index (if defined on the projectile tag).
    pub detonation_effect: Option<u16>,
    pub effect_scale: f32,
    pub effect_scale_b: f32,
    pub out_velocity: [f32; 3],
    pub out_rng_seed: u32,
}

impl ImpactOutcome {
    pub fn effect_iter(&self) -> impl Iterator<Item = u16> + '_ {
        self.effects[..self.effect_count as usize]
            .iter()
            .filter_map(|e| *e)
    }

    pub fn water_effect_iter(&self) -> impl Iterator<Item = u16> + '_ {
        self.water_effects[..self.water_effect_count as usize]
            .iter()
            .filter_map(|e| *e)
    }
}

#[derive(Clone, Debug)]
struct CompiledMap {
    default_material: i16,
    slots: Vec<i16>,
    overrides: Vec<H3ImpactInstanceOverride>,
    rmtr: Vec<H3ImpactRmtrSlot>,
    rmtr_winners: Vec<u8>,
    water_instances: Vec<H3ImpactWaterInstance>,
    water_planes: Vec<f32>,
}

#[derive(Clone, Debug)]
pub struct ImpactMaterialsRouter {
    generation: u64,
    water_material: i16,
    effect_paths: Vec<String>,
    material_names: Vec<String>,
    projectile_paths: Vec<String>,
    materials: Vec<H3ImpactGlobalMaterial>,
    proxies: Vec<H3ImpactUnderwaterProxy>,
    foot_entries: Vec<H3ImpactFootEntry>,
    foot_ranges: Vec<H3ImpactFootTypeRange>,
    foot_count: u32,
    responses: Vec<H3ImpactResponseRow>,
    projectiles: Vec<H3ImpactProjectileDef>,
    maps: BTreeMap<String, CompiledMap>,
}

fn opt_u16(idx: i16) -> Option<u16> {
    (idx >= 0).then_some(idx as u16)
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return Err(format!("invalid base64 byte: {b}")),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1u32 << bits) - 1;
        }
    }
    Ok(out)
}

fn parse_response_row(val: &serde_json::Value) -> Result<H3ImpactResponseRow, String> {
    let arr = val
        .as_array()
        .ok_or_else(|| "material response row must be array".to_string())?;
    if arr.len() < 16 {
        return Err(format!("material response row too short: {}", arr.len()));
    }
    let i_at = |i: usize| arr[i].as_i64().unwrap_or(0);
    let f_at = |i: usize| arr[i].as_f64().unwrap_or(0.0) as f32;
    Ok(H3ImpactResponseRow {
        flags: i_at(0) as u16,
        response: i_at(1) as i16,
        material_index: i_at(2) as i16,
        potential_response: i_at(3) as i16,
        potential_flags: i_at(4) as u16,
        scale_effects_by: i_at(10) as i16,
        chance: f_at(5),
        angle_lo: f_at(6),
        angle_hi: f_at(7),
        vel_lo: f_at(8),
        vel_hi: f_at(9),
        angle_noise: f_at(11),
        velocity_noise: f_at(12),
        initial_friction: f_at(13),
        parallel_friction: f_at(14),
        perpendicular_friction: f_at(15),
    })
}

impl ImpactMaterialsRouter {
    pub fn from_json_bytes(bytes: &[u8]) -> Result<Self, String> {
        let data: ImpactMaterialsData = serde_json::from_slice(bytes)
            .map_err(|e| format!("impact_materials json: {e}"))?;
        Self::compile(&data)
    }

    pub fn compile(data: &ImpactMaterialsData) -> Result<Self, String> {
        if data.materials.is_empty() || data.projectiles.is_empty() {
            return Err("impact_materials payload missing materials or projectiles".into());
        }

        let mut materials = Vec::with_capacity(data.materials.len());
        let mut material_names = Vec::with_capacity(data.materials.len());
        let mut proxies = Vec::new();
        for m in &data.materials {
            let proxy_start = proxies.len() as u16;
            for &[uw, px] in &m.underwater_proxies {
                proxies.push(H3ImpactUnderwaterProxy {
                    underwater_material: uw,
                    proxy_material: px,
                });
            }
            materials.push(H3ImpactGlobalMaterial {
                parent_index: m.parent,
                proxy_start,
                proxy_count: m.underwater_proxies.len() as u16,
                small_sound: m.small_sound.unwrap_or(-1),
            });
            material_names.push(m.name.clone());
        }

        let foot_count = data.material_effects.len() as u32;
        let mut foot_entries = Vec::new();
        let mut foot_ranges = vec![H3ImpactFootTypeRange::default(); data.material_effects.len() * EFFECT_TYPE_COUNT];
        for (fi, foot) in data.material_effects.iter().enumerate() {
            for et in 0..EFFECT_TYPE_COUNT {
                let visual = foot.types.iter().find(|(t, _)| *t as usize == et)
                    .map_or(&[][..], |(_, rows)| rows.as_slice());
                let sounds = foot.sounds.iter().find(|(t, _)| *t as usize == et)
                    .map_or(&[][..], |(_, rows)| rows.as_slice());
                foot_ranges[fi * EFFECT_TYPE_COUNT + et] = H3ImpactFootTypeRange {
                    start: foot_entries.len() as u32,
                    count: visual.len() as u16,
                    sound_count: sounds.len() as u16,
                };
                for &[mid, e1, e2, sw] in visual.iter().chain(sounds) {
                    foot_entries.push(H3ImpactFootEntry {
                        global_material_index: mid,
                        effect_index: e1,
                        second_effect_index: e2,
                        sweetener_mode: sw as u8,
                        _pad: 0,
                    });
                }
            }
        }

        let mut responses = Vec::new();
        let mut projectiles = Vec::with_capacity(data.projectiles.len());
        let mut projectile_paths = Vec::with_capacity(data.projectiles.len());
        for p in &data.projectiles {
            let response_start = responses.len() as u32;
            for r in &p.responses {
                responses.push(parse_response_row(r)?);
            }
            projectiles.push(H3ImpactProjectileDef {
                flags: p.flags,
                foot_index: p.foot,
                impact_effect: p.impact_effect,
                object_impact_effect: p.object_impact_effect,
                detonation_started: p.detonation_started,
                detonation_effect_ground: p.detonation_effect_ground,
                detonation_effect_airborne: p.detonation_effect_airborne,
                super_detonation: p.super_detonation,
                _pad: 0,
                minimum_velocity: p.minimum_velocity,
                detonation_timer: p.detonation_timer,
                response_start,
                response_count: p.responses.len() as u16,
                _pad2: 0,
            });
            projectile_paths.push(p.path.clone());
        }

        let mut maps = BTreeMap::new();
        for (name, m) in &data.maps {
            let slots: Vec<i16> = m.slots.iter().map(|s| s.unwrap_or(-1)).collect();
            let mut overrides = Vec::new();
            for (inst_str, slot_map) in &m.instance_overrides {
                let instance: u32 = inst_str
                    .parse()
                    .map_err(|_| format!("invalid instance id {inst_str}"))?;
                for (slot_str, &mat_idx) in slot_map {
                    let slot: u16 = slot_str
                        .parse()
                        .map_err(|_| format!("invalid slot id {slot_str}"))?;
                    overrides.push(H3ImpactInstanceOverride {
                        instance,
                        slot,
                        material_index: mat_idx,
                    });
                }
            }
            overrides.sort_by_key(|o| (o.instance, o.slot));

            let mut rmtr = Vec::new();
            let mut rmtr_winners = Vec::new();
            for r in &m.rmtr {
                let decoded = decode_base64(&r.winners_2bit_b64)?;
                let offset = rmtr_winners.len() as u32;
                rmtr_winners.extend_from_slice(&decoded);
                for (inst_str, planes) in &r.uv_planes {
                    let instance: u32 = inst_str
                        .parse()
                        .map_err(|_| format!("invalid rmtr instance id {inst_str}"))?;
                    rmtr.push(H3ImpactRmtrSlot {
                        slot: r.slot,
                        grid_size: r.grid_size,
                        instance,
                        materials: r.materials,
                        uv_plane_u: planes[0],
                        uv_plane_v: planes[1],
                        uv_scale: r.uv_scale,
                        winners_offset: offset,
                    });
                }
            }

            let mut water_instances = Vec::with_capacity(m.water_instances.len());
            let mut water_planes = Vec::new();
            for w in &m.water_instances {
                let plane_start = (water_planes.len() / 4) as u32;
                for p in &w.planes {
                    water_planes.extend_from_slice(p);
                }
                water_instances.push(H3ImpactWaterInstance {
                    flow_direction: w.flow_direction,
                    flow_velocity: w.flow_velocity,
                    plane_start,
                    plane_count: w.planes.len() as u16,
                    _pad: 0,
                });
            }

            maps.insert(
                name.clone(),
                CompiledMap {
                    default_material: m.default_material,
                    slots,
                    overrides,
                    rmtr,
                    rmtr_winners,
                    water_instances,
                    water_planes,
                },
            );
        }

        Ok(Self {
            generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
            water_material: data.water_material,
            effect_paths: data.effects.clone(),
            material_names,
            projectile_paths,
            materials,
            proxies,
            foot_entries,
            foot_ranges,
            foot_count,
            responses,
            projectiles,
            maps,
        })
    }

    pub fn effect_count(&self) -> usize {
        self.effect_paths.len()
    }

    pub fn effect_index(&self, path: &str) -> Option<u32> {
        let path = path.strip_suffix(".effect").unwrap_or(path);
        self.effect_paths.iter().position(|p| p == path).map(|i| i as u32)
    }

    pub fn effect_path(&self, effect_index: u16) -> Option<&str> {
        self.effect_paths.get(effect_index as usize).map(String::as_str)
    }

    pub fn projectile_count(&self) -> usize {
        self.projectiles.len()
    }

    pub fn projectile_path(&self, projectile_index: usize) -> Option<&str> {
        self.projectile_paths.get(projectile_index).map(String::as_str)
    }

    pub fn projectile_index_by_path(&self, path: &str) -> Option<usize> {
        self.projectile_paths.iter().position(|p| p == path)
    }

    pub fn water_material(&self) -> i16 { self.water_material }

    pub fn material_index(&self, name: &str) -> Option<i16> {
        self.material_names.iter().position(|n| n == name).map(|n| n as i16)
    }

    pub fn material_name(&self, global_material_index: i16) -> Option<&str> {
        if global_material_index < 0 {
            return None;
        }
        self.material_names
            .get(global_material_index as usize)
            .map(String::as_str)
    }

    pub fn has_map(&self, map: &str) -> bool {
        self.maps.contains_key(map)
    }

    fn table_view(&self, map: &str) -> H3ImpactTableView {
        let cmap = self.maps.get(map);
        H3ImpactTableView {
            generation: self.generation,
            materials: self.materials.as_ptr(),
            material_count: self.materials.len() as u32,
            proxies: self.proxies.as_ptr(),
            proxy_count: self.proxies.len() as u32,
            foot_entries: self.foot_entries.as_ptr(),
            foot_entry_count: self.foot_entries.len() as u32,
            foot_ranges: self.foot_ranges.as_ptr(),
            foot_count: self.foot_count,
            responses: self.responses.as_ptr(),
            response_count: self.responses.len() as u32,
            projectiles: self.projectiles.as_ptr(),
            projectile_count: self.projectiles.len() as u32,
            map_slots: cmap.map_or(std::ptr::null(), |m| m.slots.as_ptr()),
            map_slot_count: cmap.map_or(0, |m| m.slots.len() as u32),
            map_overrides: cmap.map_or(std::ptr::null(), |m| m.overrides.as_ptr()),
            map_override_count: cmap.map_or(0, |m| m.overrides.len() as u32),
            map_rmtr: cmap.map_or(std::ptr::null(), |m| m.rmtr.as_ptr()),
            map_rmtr_count: cmap.map_or(0, |m| m.rmtr.len() as u32),
            map_rmtr_winners: cmap.map_or(std::ptr::null(), |m| m.rmtr_winners.as_ptr()),
            map_rmtr_winners_len: cmap.map_or(0, |m| m.rmtr_winners.len() as u32),
            map_water_instances: cmap.map_or(std::ptr::null(), |m| m.water_instances.as_ptr()),
            map_water_instance_count: cmap.map_or(0, |m| m.water_instances.len() as u32),
            map_water_planes: cmap.map_or(std::ptr::null(), |m| m.water_planes.as_ptr()),
            map_water_plane_count: cmap.map_or(0, |m| (m.water_planes.len() / 4) as u32),
            water_material_index: self.water_material,
            default_material_index: cmap.map_or(0, |m| m.default_material),
        }
    }

    pub fn resolve_surface_material(
        &self,
        map: &str,
        tri_instance: u32,
        tri_material_id: u16,
        position: [f32; 3],
    ) -> i16 {
        #[cfg(not(target_arch = "wasm32"))]
        let _guard = IMPACT_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        let view = self.table_view(map);
        unsafe { h3_impact_resolve_surface_material(&view, tri_instance, tri_material_id, position.as_ptr()) }
    }

    pub fn resolve_footstep_material(&self, mut gmat: i16) -> &str {
        const KNOWN: &[&str] = &[
            "brittle",
            "default_material",
            "energy",
            "hard",
            "hard_floodflesh",
            "hard_metal_thick",
            "hard_metal_thick_hum_galvanized",
            "hard_metal_thin",
            "hard_metal_thin_hum",
            "hard_metal_thin_hum_fence",
            "hard_metal_thin_hum_grating",
            "hard_terrain_glass_unbreakable",
            "hard_terrain_ice",
            "soft",
            "soft_terrain_snow",
            "submerged_default_material",
            "tough",
            "tough_floodflesh",
            "tough_inorganic_plastic",
            "tough_inorganic_rubber",
            "tough_organic_wood",
            "tough_terrain_carpet",
            "tough_terrain_dirt",
            "tough_terrain_floodflesh",
            "tough_terrain_grass",
            "tough_terrain_gravel",
            "tough_terrain_mud",
            "tough_terrain_sand",
            "tough_terrain_underbrush",
            "tough_terrain_woodfloor",
        ];
        for _ in 0..8 {
            if gmat < 0 || (gmat as usize) >= self.material_names.len() {
                break;
            }
            let name = self.material_names[gmat as usize].as_str();
            if KNOWN.binary_search(&name).is_ok() {
                return name;
            }
            let parent = self.materials[gmat as usize].parent_index;
            if parent == gmat || parent < 0 {
                break;
            }
            gmat = parent;
        }
        "default_material"
    }

    pub fn detonation_effect(
        &self,
        projectile_index: usize,
        airborne: bool,
        super_det: bool,
    ) -> Option<u16> {
        #[cfg(not(target_arch = "wasm32"))]
        let _guard = IMPACT_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        // Direct detonation queries only read the projectile table.
        let view = self.table_view("");
        let idx = unsafe {
            h3_impact_detonation_effect(
                &view,
                projectile_index as i32,
                u8::from(airborne),
                u8::from(super_det),
            )
        };
        opt_u16(idx)
    }

    /// The source routine owns the proximity and offset casts. Borrow the host
    /// world for this call only. No pointers or random state cross this boundary.
    pub(crate) fn detonate<F:Fn([f32;3],[f32;3])->Surface>(
        &self,map:&str,input:&Detonation,query:F,
    )->DetonationEffects {
        #[cfg(not(target_arch = "wasm32"))]
        let _guard=IMPACT_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        let table=self.table_view(map);
        let mut out=DetonationEffects::default();
        unsafe { h3_impact_detonate(&table,input,std::ptr::from_ref(&query).cast(),cast_surface::<F>,&mut out) };
        out
    }

    pub fn resolve_impact(&self, map: &str, req: &ImpactRequest) -> ImpactOutcome {
        self.resolve(map, req, u8::from(req.check_water_crossing), None)
    }

    pub fn water_crossing(&self, map: &str, req: &ImpactRequest) -> Option<ImpactOutcome> {
        if self.maps.get(map)?.water_instances.is_empty() { return None; }
        let outcome = self.resolve(map, req, 2, None);
        outcome.water_crossed.then_some(outcome)
    }

    pub(crate) fn object_contact(
        &self, map: &str, req: &ImpactRequest, contact: &ContactDamage,
    ) -> ImpactOutcome {
        // The incoming segment has already been tested for water crossings.
        self.resolve(map, req, 0, Some(contact))
    }

    fn resolve(&self, map: &str, req: &ImpactRequest, water_test:u8,
               object: Option<&ContactDamage>) -> ImpactOutcome {
        #[cfg(not(target_arch = "wasm32"))]
        let _guard = IMPACT_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        let view = self.table_view(map);
        let query = H3ImpactQuery {
            projectile_index: req.projectile_index as i32,
            tri_instance: req.tri_instance,
            tri_material_id: req.tri_material_id,
            tri_flags: req.tri_flags,
            is_object_impact: u8::from(req.is_object_impact),
            collision_count: req.collision_count,
            timer_started: u8::from(req.timer_started),
            force_impact_only: u8::from(req.force_impact_only),
            position: req.position,
            prev_position: req.prev_position,
            normal: req.normal,
            velocity: req.velocity,
            damage_scale: req.damage_scale,
            rng_seed: req.rng_seed,
            check_water_crossing: water_test,
            _pad0: 0,
            override_global_material: req.override_global_material.unwrap_or(-1),
        };
        let mut raw = H3ImpactResult::default();
        if let Some(contact) = object {
            unsafe { h3_impact_resolve_object(&view, &query, contact, &mut raw) };
        } else {
            unsafe { h3_impact_resolve(&view, &query, &mut raw) };
        }
        ImpactOutcome {
            impact_material: raw.impact_material,
            impact_created: raw.impact_created != 0,
            primary_effect: opt_u16(raw.primary_effect),
            effects: raw.effects.map(opt_u16),
            effect_count: raw.effect_count,
            water_crossed: raw.water_crossed != 0,
            water_effects: raw.water_effects.map(opt_u16),
            water_effect_count: raw.water_effect_count,
            sounds: raw.sounds,
            water_sounds: raw.water_sounds,
            water_point: raw.water_point,
            water_normal: raw.water_normal,
            underwater: raw.underwater != 0,
            resolved_surface_material: raw.resolved_surface_material,
            resolved_material: raw.resolved_material,
            response_type: raw.response_type,
            effect_type: raw.effect_type,
            detonate: raw.detonate != 0,
            bounced: raw.bounced != 0,
            detonation_effect: opt_u16(raw.detonation_effect),
            effect_scale: raw.effect_scale,
            effect_scale_b: raw.effect_scale_b,
            out_velocity: raw.out_velocity,
            out_rng_seed: raw.out_rng_seed,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resolve_environment_effect(
        &self,
        map: &str,
        projectile_index: usize,
        tri_instance: u32,
        tri_material_id: u16,
        tri_flags: u16,
        position: [f32; 3],
        prev_position: [f32; 3],
        normal: [f32; 3],
        velocity: [f32; 3],
        rng_seed: u32,
    ) -> ImpactOutcome {
        self.resolve_impact(
            map,
            &ImpactRequest {
                projectile_index,
                tri_instance,
                tri_material_id,
                tri_flags,
                position,
                prev_position,
                normal,
                velocity,
                rng_seed,
                ..ImpactRequest::default()
            },
        )
    }
}
