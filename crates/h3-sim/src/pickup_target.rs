//! Halo 3 manual & automatic item targeting, priority, proximity, and visibility
//! gates backed by `crates/h3-sim/native/pickup_target.cpp.in`.
//!
//! Direct `@source` bindings:
//! - `source/game/players.cpp`: `player_find_action_context`,
//!   `player_consider_weapon_interaction`, `player_consider_equipment_interaction`,
//!   `player_consider_flipped_vehicle`, `player_consider_vehicle_seat`,
//!   `player_consider_interaction`, `player_compute_aim_score`,
//!   `player_approve_pickup_weapon`, `player_examine_nearby_objects`,
//!   `player_handle_nearby_item`
//! - `source/units/units.cpp`: `unit_can_access_object`,
//!   `unit_can_pickup_equipment`, `unit_can_pickup_weapon`,
//!   `player_should_auto_pickup_weapon`
//! - `source/units/bipeds.cpp`: `biped_get_physics_pill_from_definition`
//! - `source/items/weapons.cpp`: `weapon_is_support_weapon_or_must_be_readied`,
//!   `weapon_get_rounds_inventory`, `weapon_counts_towards_inventory_limit`,
//!   `weapon_is_age_based`, `weapon_get_age`, `weapon_can_be_dual_wielded`
//! - `source/game/game_engine_default.cpp`: `c_game_engine::allow_weapon_pickup`,
//!   `c_game_engine::should_auto_pickup_weapon`

use std::ffi::c_void;

use crate::ammo_traits::{setting_from_bool, WeaponAmmoSpec, WeaponAmmoState};
use crate::bvh::CollisionMesh;
use crate::game::{PickupKind, Simulation};
use crate::math::Vec3;
use crate::sandbox::WeaponDef;
use crate::vehicle_entry::{self, Choice as VehicleSeatChoice};
use crate::weapons::WeaponInstance;

pub const INTERACTION_NONE: u16 = 0;
pub const INTERACTION_WEAPON: u16 = 1;
pub const INTERACTION_EQUIPMENT: u16 = 2;
pub const INTERACTION_DEVICE: u16 = 3;
pub const INTERACTION_VEHICLE_SEAT_PASSENGER: u16 = 4;
pub const INTERACTION_VEHICLE_SEAT_DRIVER: u16 = 5;
pub const INTERACTION_VEHICLE_SEAT_BOARD: u16 = 6;
pub const INTERACTION_BIPED_TRADE: u16 = 7;
pub const INTERACTION_VEHICLE_SEAT_SPECIAL: u16 = 8;
pub const INTERACTION_MULTIPLAYER_WEAPON: u16 = 9;
pub const INTERACTION_FLIP_VEHICLE: u16 = 10;

pub const WEAPON_FLAG_PICKUP_PRIMARY: u8 = 1 << 0;
pub const WEAPON_FLAG_SWAP_PRIMARY: u8 = 1 << 1;
pub const WEAPON_FLAG_PICKUP_DUAL: u8 = 1 << 2;
pub const WEAPON_FLAG_SWAP_DUAL: u8 = 1 << 3;

const MAX_INV_WEAPONS: usize = 4;
const MAX_PICKUPS: usize = 64;
const MAX_VEHICLES: usize = 16;
const MAX_AUTO_ACTIONS: usize = 64;

const PICKUP_KIND_WEAPON: i32 = 0;
const PICKUP_KIND_GRENADE: i32 = 1;
const PICKUP_KIND_EQUIPMENT: i32 = 2;

const AUTO_ACTION_AMMO: i32 = 1;
const AUTO_ACTION_GRENADE: i32 = 2;
const AUTO_ACTION_POWERUP: i32 = 3;
const AUTO_ACTION_EQUIPMENT: i32 = 4;
const AUTO_ACTION_WEAPON: i32 = 5;

const BIPED_PHYSICS_FLAGS_SPARTAN: u32 = 4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ActionTarget {
    None,
    Weapon {
        pickup_idx: usize,
        weapon_flags: u8,
        multiplayer_weapon: bool,
    },
    Equipment {
        pickup_idx: usize,
    },
    VehicleSeat {
        vehicle_idx: usize,
        choice: VehicleSeatChoice,
    },
    FlipVehicle {
        vehicle_idx: usize,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ActionContext {
    pub interaction_type: u16,
    pub target: ActionTarget,
    pub aim_score: f32,
}

impl Default for ActionContext {
    fn default() -> Self {
        Self {
            interaction_type: INTERACTION_NONE,
            target: ActionTarget::None,
            aim_score: f32::MAX,
        }
    }
}

impl ActionContext {
    #[inline]
    pub fn weapon_pickup(&self, want_dual: bool) -> Option<(usize, u8)> {
        match self.target {
            ActionTarget::Weapon {
                pickup_idx,
                weapon_flags,
                ..
            } => {
                let mask = if want_dual {
                    WEAPON_FLAG_PICKUP_DUAL | WEAPON_FLAG_SWAP_DUAL
                } else {
                    WEAPON_FLAG_PICKUP_PRIMARY | WEAPON_FLAG_SWAP_PRIMARY
                };
                ((weapon_flags & mask) != 0).then_some((pickup_idx, weapon_flags))
            }
            _ => None,
        }
    }

    #[inline]
    pub fn equipment_pickup(&self) -> Option<usize> {
        match self.target {
            ActionTarget::Equipment { pickup_idx } => Some(pickup_idx),
            _ => None,
        }
    }

    #[inline]
    pub fn flip_vehicle(&self) -> Option<usize> {
        match self.target {
            ActionTarget::FlipVehicle { vehicle_idx } => Some(vehicle_idx),
            _ => None,
        }
    }

    #[inline]
    pub fn vehicle_seat(&self) -> Option<(usize, VehicleSeatChoice)> {
        match self.target {
            ActionTarget::VehicleSeat {
                vehicle_idx,
                choice,
            } => Some((vehicle_idx, choice)),
            _ => None,
        }
    }

    #[inline]
    pub fn highlights_pickup(&self, pickup_idx: usize) -> bool {
        match self.target {
            ActionTarget::Weapon {
                pickup_idx: idx, ..
            }
            | ActionTarget::Equipment { pickup_idx: idx } => idx == pickup_idx,
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InventorySlot {
    Primary = 0,
    Dual = 1,
    Secondary = 2,
    Stowed = 3,
}

impl InventorySlot {
    fn from_i32(slot: i32) -> Option<Self> {
        match slot {
            0 => Some(Self::Primary),
            1 => Some(Self::Dual),
            2 => Some(Self::Secondary),
            3 => Some(Self::Stowed),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AutoPickupAction {
    Ammo {
        pickup_idx: usize,
        slot: InventorySlot,
        rounds_picked_up: i32,
        new_ground_mag: i32,
        new_ground_reserve: i32,
        delete_ground: bool,
    },
    Grenade {
        pickup_idx: usize,
        grenade_idx: usize,
    },
    Powerup {
        pickup_idx: usize,
        equip_idx: usize,
    },
    Equipment {
        pickup_idx: usize,
        equip_idx: usize,
    },
    Weapon {
        pickup_idx: usize,
        weapon_idx: usize,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActionPrompts {
    pub primary: Option<String>,
    pub dual: Option<String>,
}

// ---- FFI Layout ----

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiWeaponSlot {
    present: i32,
    definition_id: i32,
    weapon_flags: u32,
    multiplayer_weapon_type: i16,
    has_magazine: i16,
    rounds_total_maximum: i16,
    rounds_loaded_maximum: i16,
    rounds_inventory_maximum: i16,
    rounds_loaded: i16,
    rounds_inventory: i16,
    age: f32,
    barrel_age_per_round: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiPickupCandidate {
    source_index: i32,
    kind: i32,
    definition_id: i32,
    grenade_type: i32,
    is_powerup: i32,
    remaining_charges: i32,
    tossed_by_actor: i32,
    owner_relation: i32,
    attached: i32,
    cinematic: i32,
    bounding_center: Vec3,
    center_of_mass: Vec3,
    bounding_radius: f32,
    weapon: FfiWeaponSlot,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiVehicleCandidate {
    source_index: i32,
    flipped: i32,
    flipping: i32,
    has_driver: i32,
    has_seat_choice: i32,
    seat_type: i16,
    seat_index: i16,
    bounding_center: Vec3,
    bounding_radius: f32,
    seat_bounding_center: Vec3,
}

type LineCollisionCallback =
    extern "C" fn(*const c_void, *const Vec3, *const Vec3, u32, *mut Vec3) -> bool;

type AmmoScavengeCallback =
    extern "C" fn(*const c_void, i32, i32, *mut i32, *mut i32, *mut i32) -> i32;

#[repr(C)]
struct FfiQuery {
    actor_alive: i32,
    actor_in_vehicle: i32,
    actor_is_ai: i32,
    multiplayer: i32,
    game_engine_active: i32,
    infinite_ammo_setting: i32,
    weapon_pickup_allowed: i32,
    action_equipment_executing: i32,
    player_flags: i32,
    actor_team: i32,
    actor_origin: Vec3,
    actor_camera: Vec3,
    actor_aim: Vec3,
    actor_bounding_center: Vec3,
    actor_bounding_radius: f32,
    biped_physics_flags: u32,
    biped_standing_height: f32,
    biped_crouching_height: f32,
    biped_pill_radius: f32,
    actor_crouched: i32,
    soft_surface_sink_depth: f32,
    inventory: [FfiWeaponSlot; MAX_INV_WEAPONS],
    current_weapon_indices: [i32; 2],
    desired_weapon_indices: [i32; 2],
    has_held_equipment: i32,
    held_equipment_definition_id: i32,
    held_equipment_charges: i32,
    held_equipment_active_fraction: f32,
    grenade_counts: [i32; 4],
    grenade_max: [i32; 4],
    pickup_count: i32,
    pickups: *const FfiPickupCandidate,
    vehicle_count: i32,
    vehicles: *const FfiVehicleCandidate,
    collision_ctx: *const c_void,
    line_collision: Option<LineCollisionCallback>,
    ammo_ctx: *const c_void,
    ammo_scavenge: Option<AmmoScavengeCallback>,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiActionContextOut {
    interaction_type: u16,
    weapon_flags: u8,
    _pad0: u8,
    seat_index: i16,
    _pad1: i16,
    object_kind: i32,
    object_source_index: i32,
    aim_score: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiAutoAction {
    action_kind: i32,
    pickup_source_index: i32,
    inv_slot: i32,
    aux_index: i32,
    rounds_picked_up: i32,
    new_ground_mag: i32,
    new_ground_reserve: i32,
    delete_ground: i32,
}

#[repr(C)]
struct FfiAutoResult {
    count: i32,
    actions: [FfiAutoAction; MAX_AUTO_ACTIONS],
}

impl Default for FfiAutoResult {
    fn default() -> Self {
        Self {
            count: 0,
            actions: [FfiAutoAction::default(); MAX_AUTO_ACTIONS],
        }
    }
}

#[repr(C)]
struct FfiAccessQuery {
    actor_origin: Vec3,
    biped_physics_flags: u32,
    biped_standing_height: f32,
    biped_crouching_height: f32,
    biped_pill_radius: f32,
    actor_crouched: i32,
    soft_surface_sink_depth: f32,
    target_point: Vec3,
    target_attached: i32,
    target_object_type: i32,
    collision_ctx: *const c_void,
    line_collision: Option<LineCollisionCallback>,
}

#[repr(C)]
struct FfiAimScoreQuery {
    actor_camera: Vec3,
    actor_aim: Vec3,
    target_bounding_center: Vec3,
}

unsafe extern "C" {
    fn h3_pickup_mp_reach(bound:f32,from:&Vec3,to:&Vec3)->i32;
    fn h3_pickup_find_action_context(query: *const FfiQuery, out: *mut FfiActionContextOut);
    fn h3_pickup_examine_nearby(query: *const FfiQuery, out: *mut FfiAutoResult);
    fn h3_pickup_can_access_object(query: *const FfiAccessQuery) -> i32;
    fn h3_pickup_compute_aim_score(query: *const FfiAimScoreQuery) -> f32;
}

extern "C" fn world_line_collision(
    ctx: *const c_void,
    from_ptr: *const Vec3,
    to_ptr: *const Vec3,
    collision_flags: u32,
    out_point: *mut Vec3,
) -> bool {
    // SAFETY: `ctx` borrows `&CollisionMesh` for the synchronous FFI call.
    let world = unsafe { &*(ctx as *const CollisionMesh) };
    let from = unsafe { *from_ptr };
    let to = unsafe { *to_ptr };
    let delta = to - from;
    let dist = delta.len();
    if dist <= 1e-5 {
        return false;
    }
    let max_t = dist - 1e-4;
    if max_t <= 1e-6 {
        return false;
    }
    let dir = delta * (1.0 / dist);
    // Bit 3 (0x8) selects projectile/visibility surfaces (skips invisible player-only walls),
    // matching k_unit_access_collision_flags (0x4809) vs object_flags (0x24801).
    let hit = if (collision_flags & 8) != 0 {
        world.projectile_ray(from, dir, max_t)
    } else {
        world.raycast(from, dir, max_t)
    };
    if let Some(h) = hit {
        if !out_point.is_null() {
            unsafe { *out_point = h.pos };
        }
        true
    } else {
        false
    }
}

struct AmmoScavengeCtx {
    inv: [Option<(usize, WeaponAmmoSpec, WeaponAmmoState)>; MAX_INV_WEAPONS],
    ground: Vec<(usize, usize, WeaponAmmoSpec, WeaponAmmoState)>,
}

extern "C" fn ammo_scavenge_callback(
    ctx: *const c_void,
    inv_slot: i32,
    pickup_source_index: i32,
    out_new_mag: *mut i32,
    out_new_res: *mut i32,
    out_delete_ground: *mut i32,
) -> i32 {
    // SAFETY: `ctx` is a unique `&mut AmmoScavengeCtx` alive for this synchronous FFI call.
    let state = unsafe { &mut *(ctx as *mut AmmoScavengeCtx) };
    let Ok(slot) = usize::try_from(inv_slot) else {
        return 0;
    };
    let Some((held_wi, spec, held_st)) = state.inv.get_mut(slot).and_then(|s| s.as_mut()) else {
        return 0;
    };
    let Ok(p_idx) = usize::try_from(pickup_source_index) else {
        return 0;
    };
    let Some((_, g_wi, _, g_st)) = state.ground.iter_mut().find(|(pi, _, _, _)| *pi == p_idx)
    else {
        return 0;
    };
    if *held_wi != *g_wi {
        return 0;
    }
    let (picked, del) = crate::ammo_traits::pickup_ammo(spec, held_st, g_st, true);
    if picked > 0 {
        unsafe {
            *out_new_mag = g_st.rounds_loaded;
            *out_new_res = g_st.rounds_inventory;
            *out_delete_ground = i32::from(del);
        }
    }
    picked
}

fn quat_basis(q: [f32; 4]) -> [Vec3; 3] {
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    let (x, y, z, w) = if len > 1e-6 {
        (q[0] / len, q[1] / len, q[2] / len, q[3] / len)
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    let forward = Vec3::new(
        1.0 - 2.0 * (y * y + z * z),
        2.0 * (x * y + z * w),
        2.0 * (x * z - y * w),
    );
    let left = Vec3::new(
        2.0 * (x * y - z * w),
        1.0 - 2.0 * (x * x + z * z),
        2.0 * (y * z + x * w),
    );
    let up = Vec3::new(
        2.0 * (x * z + y * w),
        2.0 * (y * z - x * w),
        1.0 - 2.0 * (x * x + y * y),
    );
    [forward, left, up]
}

pub(crate) fn quat_rotate(q: [f32; 4], v: Vec3) -> Vec3 {
    let [bx, by, bz] = quat_basis(q);
    bx * v.x + by * v.y + bz * v.z
}

pub(crate) fn objective_in_reach(sim:&Simulation,ui:usize,center:Vec3,point:Vec3)->bool {
    (unsafe { h3_pickup_mp_reach(sim.sandbox.biped_bound,&center,&point)!=0 })
        && can_access_point(sim,ui,point,false,2,0.0)
}

/// Compute a biped unit's world-space `bounding_center` (`objects.cpp:5800`:
/// `node_matrices[0] * definition->bounding_offset`, scaled by crouch height).
pub fn unit_bounding_center(sim: &Simulation, ui: usize) -> Vec3 {
    let Some(u) = sim.units.get(ui) else {
        return Vec3::ZERO;
    };
    u.body.bounding_center(&sim.sandbox.biped)
}

fn weapon_slot_from_def_state(
    def: &WeaponDef,
    rounds_loaded: i32,
    rounds_inventory: i32,
    age: f32,
) -> FfiWeaponSlot {
    let (has_mag, total_max, loaded_max, inv_max) = if let Some(m) = def.magazines.first() {
        let inv = (m.rounds_max - m.loaded_max).max(0);
        (1i16, m.rounds_max as i16, m.loaded_max as i16, inv as i16)
    } else {
        (0, 0, 0, 0)
    };
    let barrel_age = def
        .barrels
        .iter()
        .map(|b| b.age_per_round)
        .fold(0.0f32, f32::max);
    FfiWeaponSlot {
        present: 1,
        definition_id: def.idx as i32,
        weapon_flags: def.flags,
        multiplayer_weapon_type: def.multiplayer_type,
        has_magazine: has_mag,
        rounds_total_maximum: total_max,
        rounds_loaded_maximum: loaded_max,
        rounds_inventory_maximum: inv_max,
        rounds_loaded: rounds_loaded.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
        rounds_inventory: rounds_inventory.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
        age,
        barrel_age_per_round: barrel_age,
    }
}

fn weapon_slot_from_instance(sim: &Simulation, inst: &WeaponInstance) -> FfiWeaponSlot {
    let def = &sim.sandbox.weapons[inst.weapon_idx];
    weapon_slot_from_def_state(def, inst.mag_loaded, inst.reserve, inst.age)
}

struct PreparedQuery {
    pickups: [FfiPickupCandidate; MAX_PICKUPS],
    pickup_count: usize,
    vehicles: [FfiVehicleCandidate; MAX_VEHICLES],
    vehicle_choices: [Option<VehicleSeatChoice>; MAX_VEHICLES],
    vehicle_count: usize,
}

fn prepare_candidates(
    sim: &Simulation,
    ui: usize,
    actor_bound_center: Vec3,
    include_vehicles: bool,
) -> PreparedQuery {
    let u = &sim.units[ui];
    let eye = u.body.eye_pos(&sim.sandbox.biped);
    // Generous culling bound outside the 0.94/0.84 WU native spheres so crowded maps
    // never overflow the 64-entry native object_indices array with far pickups.
    let cull_r = sim.sandbox.biped_bound + 2.5;
    let cull_r_sq = cull_r * cull_r;

    let mut pickups = [FfiPickupCandidate::default(); MAX_PICKUPS];
    let mut pickup_count = 0usize;

    for (pi, p) in sim.pickups.iter().enumerate() {
        if !p.active || pickup_count >= MAX_PICKUPS {
            continue;
        }
        if actor_bound_center.dist_sq(p.pos) > cull_r_sq {
            continue;
        }
        // Objective permission is the controller's allow_weapon_pickup result.
        // Never offer an allied flag, a planted bomb, or an ineligible ball
        // to ordinary ammo/swap logic.
        if let Some(it)=sim.stock.as_ref().and_then(|m|m.item_at(p.handle)) {
            if !include_vehicles || it.eligible&(1<<ui)==0 {continue;}
        }
        let tossed_by_actor = p.release_hand != 0 && (p.release_hand.unsigned_abs() as usize & 0xff) == ui + 1;
        let cand = match p.kind {
            PickupKind::Weapon(wi) => {
                let wdef = &sim.sandbox.weapons[wi];
                let def_inst = WeaponInstance::new(wdef);
                let mag = p.mag_loaded.unwrap_or(def_inst.mag_loaded);
                let res = p.reserve.unwrap_or(def_inst.reserve);
                let age = p.age.unwrap_or(0.0);
                FfiPickupCandidate {
                    source_index: pi as i32,
                    kind: PICKUP_KIND_WEAPON,
                    definition_id: wi as i32,
                    grenade_type: -1,
                    is_powerup: 0,
                    remaining_charges: 0,
                    tossed_by_actor: i32::from(tossed_by_actor),
                    owner_relation: 0,
                    attached: 0,
                    cinematic: 0,
                    bounding_center: p.pos,
                    center_of_mass: p.pos,
                    bounding_radius: 0.0,
                    weapon: weapon_slot_from_def_state(wdef, mag, res, age),
                }
            }
            PickupKind::Grenade(gi) => FfiPickupCandidate {
                source_index: pi as i32,
                kind: PICKUP_KIND_GRENADE,
                definition_id: 1000 + gi as i32,
                grenade_type: gi as i32,
                is_powerup: 0,
                remaining_charges: 1,
                tossed_by_actor: i32::from(tossed_by_actor),
                owner_relation: 0,
                attached: 0,
                cinematic: 0,
                bounding_center: p.pos,
                center_of_mass: p.pos,
                bounding_radius: 0.0,
                weapon: FfiWeaponSlot::default(),
            },
            PickupKind::Equipment(ei) => {
                let edef = &sim.sandbox.equipment[ei];
                FfiPickupCandidate {
                    source_index: pi as i32,
                    kind: PICKUP_KIND_EQUIPMENT,
                    definition_id: ei as i32,
                    grenade_type: -1,
                    is_powerup: i32::from(edef.is_powerup),
                    remaining_charges: 1,
                    tossed_by_actor: i32::from(tossed_by_actor),
                    owner_relation: 0,
                    attached: 0,
                    cinematic: 0,
                    bounding_center: p.pos,
                    center_of_mass: p.pos,
                    bounding_radius: 0.0,
                    weapon: FfiWeaponSlot::default(),
                }
            }
        };
        pickups[pickup_count] = cand;
        pickup_count += 1;
    }

    let mut vehicles = [FfiVehicleCandidate::default(); MAX_VEHICLES];
    let mut vehicle_choices = [None; MAX_VEHICLES];
    let mut vehicle_count = 0usize;

    if include_vehicles {
        let bot_skip_flip = sim.brains[ui].as_ref().is_some_and(|b| b.target.is_some());
        for (vi, v) in sim.vehicles.iter().enumerate() {
            if !v.active() || vehicle_count >= MAX_VEHICLES {
                continue;
            }
            let d = &sim.vehicle_defs[v.class];
            let (v_center, v_radius) = if d.object_radius > 0.0 {
                (v.world(d.object_offset), d.object_radius)
            } else {
                (v.center(d), d.radius)
            };
            let flipped = !bot_skip_flip && v.is_flipped(d, &sim.sandbox);
            let flipping = v.flip.active();
            let has_driver = v
                .occupants
                .iter()
                .zip(&d.seats)
                .any(|(id, s)| id.is_some() && s.driver);

            let mut choice = if !flipped && !flipping && (eye - v.pos).len_sq() <= d.entry.reach_sq
            {
                vehicle_entry::choose(sim, ui, vi)
            } else {
                None
            };
            if let Some(c) = choice {
                if d.seating.get(c.seat, c.boarding).is_none() {
                    choice = None;
                } else if let Some(b) = &sim.brains[ui] {
                    if !b.pilot.wants(crate::vehicles::Ride {
                        handle: v.handle,
                        seat: c.seat,
                    }) || c.boarding.is_some()
                        || v.occupants
                            .iter()
                            .flatten()
                            .any(|&occ| !sim.has_teams() || sim.units[occ].team != u.team)
                    {
                        choice = None;
                    }
                }
            }

            let flip_reach = v_radius + sim.sandbox.biped_bound + 0.5;
            if choice.is_none() && (!flipped || actor_bound_center.dist_sq(v_center) > flip_reach * flip_reach)
            {
                continue;
            }

            vehicles[vehicle_count] = FfiVehicleCandidate {
                source_index: vi as i32,
                flipped: i32::from(flipped),
                flipping: i32::from(flipping),
                has_driver: i32::from(has_driver),
                has_seat_choice: i32::from(choice.is_some()),
                seat_type: choice.map_or(0, |c| c.priority as i16),
                seat_index: choice.map_or(-1, |c| c.seat as i16),
                bounding_center: v_center,
                bounding_radius: v_radius,
                seat_bounding_center: choice.map_or(v_center, |c| c.center),
            };
            vehicle_choices[vehicle_count] = choice;
            vehicle_count += 1;
        }
    }

    PreparedQuery {
        pickups,
        pickup_count,
        vehicles,
        vehicle_choices,
        vehicle_count,
    }
}

fn build_ffi_query(
    sim: &Simulation,
    ui: usize,
    actor_bound_center: Vec3,
    prepared: &PreparedQuery,
    ammo_ctx: *const c_void,
    ammo_scavenge: Option<AmmoScavengeCallback>,
) -> FfiQuery {
    let u = &sim.units[ui];
    let cfg = &sim.sandbox.biped;
    let unit_inf = u.vit.resolved.is_some_and(|r| r.infinite_ammo());
    let pickup_allowed = u.vit.resolved.is_none_or(|r| r.weapon_pickup_allowed());

    let mut inventory = [FfiWeaponSlot::default(); MAX_INV_WEAPONS];
    inventory[0] = weapon_slot_from_instance(sim, &u.primary);
    if let Some(ref dual) = u.dual {
        inventory[1] = weapon_slot_from_instance(sim, dual);
    }
    if let Some(ref sec) = u.secondary {
        inventory[2] = weapon_slot_from_instance(sim, sec);
    }
    if let Some(ref stowed) = u.stowed {
        inventory[3] = weapon_slot_from_instance(sim, stowed);
    }
    let current_weapon_indices = [0, if u.dual.is_some() { 1 } else { -1 }];

    let mut grenade_max = [2i32; 4];
    for (gi, g) in sim.sandbox.grenades.iter().take(4).enumerate() {
        grenade_max[gi] = g.max_count.max(2);
    }

    FfiQuery {
        actor_alive: i32::from(u.alive),
        actor_in_vehicle: i32::from(u.ride.is_some()),
        actor_is_ai: 0,
        multiplayer: 1,
        game_engine_active: 1,
        infinite_ammo_setting: i32::from(setting_from_bool(unit_inf)),
        weapon_pickup_allowed: i32::from(pickup_allowed),
        action_equipment_executing: i32::from(u.throwing()),
        player_flags: 0,
        actor_team: if sim.has_teams() { u.team } else { -1 },
        actor_origin: u.body.pos,
        actor_camera: u.body.eye_pos(cfg),
        actor_aim: u.body.forward_dir().normalize_or_zero(),
        actor_bounding_center: actor_bound_center,
        actor_bounding_radius: sim.sandbox.biped_bound,
        biped_physics_flags: BIPED_PHYSICS_FLAGS_SPARTAN,
        biped_standing_height: cfg.standing_height,
        biped_crouching_height: cfg.crouching_height,
        biped_pill_radius: cfg.radius,
        actor_crouched: i32::from(u.body.crouch_frac >= 0.5),
        soft_surface_sink_depth: 0.0,
        inventory,
        current_weapon_indices,
        desired_weapon_indices: current_weapon_indices,
        has_held_equipment: i32::from(u.equipment.is_some()),
        held_equipment_definition_id: u.equipment.map_or(-1, |e| e as i32),
        held_equipment_charges: i32::from(u.equipment.is_some()),
        held_equipment_active_fraction: 0.0,
        grenade_counts: u.grenades,
        grenade_max,
        pickup_count: prepared.pickup_count as i32,
        pickups: prepared.pickups.as_ptr(),
        vehicle_count: prepared.vehicle_count as i32,
        vehicles: prepared.vehicles.as_ptr(),
        collision_ctx: (&sim.world as *const CollisionMesh).cast(),
        line_collision: Some(world_line_collision),
        ammo_ctx,
        ammo_scavenge,
    }
}

/// Evaluate Halo 3 `player_find_action_context` for arbitrary unit `ui`.
///
/// Unifies weapons, equipment swaps, vehicle seats/boarding, and flipped
/// vehicles under Halo 3's exact priority hierarchy (`type` 1..10), aim-score
/// tie-breaker (`player_compute_aim_score`), bounding-center proximity gates
/// (`biped_bound + 0.4` / `+ 0.5`), `unit_can_pickup_weapon` +
/// `player_approve_pickup_weapon`, `unit_can_pickup_equipment`, and
/// `unit_can_access_object` pill visibility probes.
pub fn action_context(sim: &Simulation, ui: usize) -> ActionContext {
    let Some(u) = sim.units.get(ui) else {
        return ActionContext::default();
    };
    if !u.alive || u.ride.is_some() {
        return ActionContext::default();
    }
    let actor_bound_center = unit_bounding_center(sim, ui);
    let prepared = prepare_candidates(sim, ui, actor_bound_center, true);
    let query = build_ffi_query(
        sim,
        ui,
        actor_bound_center,
        &prepared,
        std::ptr::null(),
        None,
    );

    let mut out = FfiActionContextOut::default();
    // SAFETY: all pointers inside `query` reference stack buffers valid for this call.
    unsafe { h3_pickup_find_action_context(&query, &mut out) };

    let target = match out.interaction_type {
        INTERACTION_WEAPON | INTERACTION_MULTIPLAYER_WEAPON
            if out.object_kind == 1 && out.object_source_index >= 0 =>
        {
            ActionTarget::Weapon {
                pickup_idx: out.object_source_index as usize,
                weapon_flags: out.weapon_flags,
                multiplayer_weapon: out.interaction_type == INTERACTION_MULTIPLAYER_WEAPON,
            }
        }
        INTERACTION_EQUIPMENT if out.object_kind == 1 && out.object_source_index >= 0 => {
            ActionTarget::Equipment {
                pickup_idx: out.object_source_index as usize,
            }
        }
        INTERACTION_FLIP_VEHICLE if out.object_kind == 2 && out.object_source_index >= 0 => {
            ActionTarget::FlipVehicle {
                vehicle_idx: out.object_source_index as usize,
            }
        }
        INTERACTION_VEHICLE_SEAT_PASSENGER
        | INTERACTION_VEHICLE_SEAT_DRIVER
        | INTERACTION_VEHICLE_SEAT_BOARD
        | INTERACTION_VEHICLE_SEAT_SPECIAL
            if out.object_kind == 2 && out.object_source_index >= 0 =>
        {
            let vi = out.object_source_index as usize;
            let choice = prepared
                .vehicles[..prepared.vehicle_count]
                .iter()
                .zip(&prepared.vehicle_choices[..prepared.vehicle_count])
                .find_map(|(vc, c)| (vc.source_index == out.object_source_index).then_some(*c))
                .flatten();
            if let Some(choice) = choice {
                ActionTarget::VehicleSeat {
                    vehicle_idx: vi,
                    choice,
                }
            } else {
                ActionTarget::None
            }
        }
        _ => ActionTarget::None,
    };

    ActionContext {
        interaction_type: if matches!(target, ActionTarget::None) {
            INTERACTION_NONE
        } else {
            out.interaction_type
        },
        target,
        aim_score: out.aim_score,
    }
}

/// Evaluate Halo 3 `player_examine_nearby_objects` + `player_handle_nearby_item`
/// for arbitrary unit `ui` without mutating `sim`.
///
/// Returns the ordered walk-over auto-pickup actions (ammo scavenging across
/// all 4 inventory slots via `ammo_traits::pickup_ammo`, grenades, powerups,
/// empty-slot equipment, and unarmed auto-weapons) gated by Halo 3's exact
/// `bounding_radius + 0.4` bounding-center sphere, `toss_unit_index`,
/// `unit_can_access_object`, `unit_can_pickup_equipment`,
/// `unit_can_pickup_weapon`, and `player_should_auto_pickup_weapon`.
pub fn examine_nearby(sim: &Simulation, ui: usize) -> Vec<AutoPickupAction> {
    let Some(u) = sim.units.get(ui) else {
        return Vec::new();
    };
    if !u.alive || u.ride.is_some() {
        return Vec::new();
    }
    let actor_bound_center = unit_bounding_center(sim, ui);
    let prepared = prepare_candidates(sim, ui, actor_bound_center, false);
    if prepared.pickup_count == 0 {
        return Vec::new();
    }

    let mut inv: [Option<(usize, WeaponAmmoSpec, WeaponAmmoState)>; MAX_INV_WEAPONS] =
        [None, None, None, None];
    let load_inv = |inst: &WeaponInstance| {
        let def = &sim.sandbox.weapons[inst.weapon_idx];
        (
            inst.weapon_idx,
            WeaponAmmoSpec::from_weapon_def(def),
            WeaponAmmoState::from_instance(inst, def, inst.infinite_ammo),
        )
    };
    inv[0] = Some(load_inv(&u.primary));
    if let Some(ref d) = u.dual {
        inv[1] = Some(load_inv(d));
    }
    if let Some(ref s) = u.secondary {
        inv[2] = Some(load_inv(s));
    }
    if let Some(ref st) = u.stowed {
        inv[3] = Some(load_inv(st));
    }

    let mut ground = Vec::new();
    for cand in &prepared.pickups[..prepared.pickup_count] {
        if cand.kind == PICKUP_KIND_WEAPON {
            let pi = cand.source_index as usize;
            let wi = cand.definition_id as usize;
            let def = &sim.sandbox.weapons[wi];
            let spec = WeaponAmmoSpec::from_weapon_def(def);
            let st = WeaponAmmoState::from_ground(
                i32::from(cand.weapon.rounds_loaded),
                i32::from(cand.weapon.rounds_inventory),
                cand.weapon.age,
            );
            ground.push((pi, wi, spec, st));
        }
    }

    let mut ammo_ctx = AmmoScavengeCtx { inv, ground };
    let query = build_ffi_query(
        sim,
        ui,
        actor_bound_center,
        &prepared,
        (&mut ammo_ctx as *mut AmmoScavengeCtx).cast(),
        Some(ammo_scavenge_callback),
    );

    let mut out = FfiAutoResult::default();
    // SAFETY: all pointers inside `query` reference stack buffers valid for this call.
    unsafe { h3_pickup_examine_nearby(&query, &mut out) };

    let n = (out.count.max(0) as usize).min(MAX_AUTO_ACTIONS);
    let mut actions = Vec::with_capacity(n);
    for a in &out.actions[..n] {
        let Ok(pickup_idx) = usize::try_from(a.pickup_source_index) else {
            continue;
        };
        match a.action_kind {
            AUTO_ACTION_AMMO => {
                if let Some(slot) = InventorySlot::from_i32(a.inv_slot) {
                    actions.push(AutoPickupAction::Ammo {
                        pickup_idx,
                        slot,
                        rounds_picked_up: a.rounds_picked_up,
                        new_ground_mag: a.new_ground_mag,
                        new_ground_reserve: a.new_ground_reserve,
                        delete_ground: a.delete_ground != 0,
                    });
                }
            }
            AUTO_ACTION_GRENADE => {
                if let Ok(grenade_idx) = usize::try_from(a.aux_index) {
                    actions.push(AutoPickupAction::Grenade {
                        pickup_idx,
                        grenade_idx,
                    });
                }
            }
            AUTO_ACTION_POWERUP => {
                if let Ok(equip_idx) = usize::try_from(a.aux_index) {
                    actions.push(AutoPickupAction::Powerup {
                        pickup_idx,
                        equip_idx,
                    });
                }
            }
            AUTO_ACTION_EQUIPMENT => {
                if let Ok(equip_idx) = usize::try_from(a.aux_index) {
                    actions.push(AutoPickupAction::Equipment {
                        pickup_idx,
                        equip_idx,
                    });
                }
            }
            AUTO_ACTION_WEAPON => {
                if let Ok(weapon_idx) = usize::try_from(a.aux_index) {
                    actions.push(AutoPickupAction::Weapon {
                        pickup_idx,
                        weapon_idx,
                    });
                }
            }
            _ => {}
        }
    }
    actions
}

/// Format Halo 3 HUD primary & secondary action prompts from an `ActionContext`,
/// matching `chud_messaging.cpp:678-752`.
pub fn format_prompts(sim: &Simulation, ctx: &ActionContext) -> ActionPrompts {
    match ctx.target {
        ActionTarget::Weapon {
            pickup_idx,
            weapon_flags,
            ..
        } => {
            let Some(p) = sim.pickups.get(pickup_idx) else {
                return ActionPrompts::default();
            };
            let PickupKind::Weapon(wi) = p.kind else {
                return ActionPrompts::default();
            };
            let wdef = &sim.sandbox.weapons[wi];
            let primary = if (weapon_flags & WEAPON_FLAG_PICKUP_PRIMARY) != 0 {
                Some(format!("[E] Pick up {}", wdef.display_name))
            } else if (weapon_flags & WEAPON_FLAG_SWAP_PRIMARY) != 0 {
                Some(format!("[E] Swap for {}", wdef.display_name))
            } else {
                None
            };
            let dual = if (weapon_flags & WEAPON_FLAG_PICKUP_DUAL) != 0 {
                Some(format!("[V] Dual-Wield {}", wdef.display_name))
            } else if (weapon_flags & WEAPON_FLAG_SWAP_DUAL) != 0 {
                Some(format!("[V] Swap dual-wield for {}", wdef.display_name))
            } else {
                None
            };
            ActionPrompts { primary, dual }
        }
        ActionTarget::Equipment { pickup_idx } => {
            let Some(p) = sim.pickups.get(pickup_idx) else {
                return ActionPrompts::default();
            };
            let PickupKind::Equipment(ei) = p.kind else {
                return ActionPrompts::default();
            };
            let edef = &sim.sandbox.equipment[ei];
            if edef.is_powerup {
                ActionPrompts::default()
            } else {
                ActionPrompts {
                    primary: Some(format!("[E] Swap for {}", edef.display_name)),
                    dual: None,
                }
            }
        }
        ActionTarget::FlipVehicle { vehicle_idx } => {
            let Some(v) = sim.vehicles.get(vehicle_idx) else {
                return ActionPrompts::default();
            };
            let d = &sim.vehicle_defs[v.class];
            ActionPrompts {
                primary: Some(format!("[E] Flip {}", d.flip_message)),
                dual: None,
            }
        }
        ActionTarget::VehicleSeat {
            vehicle_idx,
            choice,
        } => {
            let Some(v) = sim.vehicles.get(vehicle_idx) else {
                return ActionPrompts::default();
            };
            let d = &sim.vehicle_defs[v.class];
            let Some(seat) = d.seats.get(choice.seat) else {
                return ActionPrompts::default();
            };
            let role = if choice.boarding.is_some() {
                "Board"
            } else if seat.driver {
                "Drive"
            } else if seat.gunner {
                "Operate"
            } else {
                "Ride"
            };
            ActionPrompts {
                primary: Some(format!("[E] {role} {}", d.id.replace('_', " "))),
                dual: None,
            }
        }
        ActionTarget::None => ActionPrompts::default(),
    }
}

/// Evaluate Halo 3 `unit_can_access_object` directly against `sim.world` for unit `ui`.
pub fn can_access_point(
    sim: &Simulation,
    ui: usize,
    target_point: Vec3,
    target_attached: bool,
    target_object_type: i32,
    soft_surface_sink_depth: f32,
) -> bool {
    let Some(u) = sim.units.get(ui) else {
        return false;
    };
    let cfg = &sim.sandbox.biped;
    let query = FfiAccessQuery {
        actor_origin: u.body.pos,
        biped_physics_flags: BIPED_PHYSICS_FLAGS_SPARTAN,
        biped_standing_height: cfg.standing_height,
        biped_crouching_height: cfg.crouching_height,
        biped_pill_radius: cfg.radius,
        actor_crouched: i32::from(u.body.crouch_frac >= 0.5),
        soft_surface_sink_depth,
        target_point,
        target_attached: i32::from(target_attached),
        target_object_type,
        collision_ctx: (&sim.world as *const CollisionMesh).cast(),
        line_collision: Some(world_line_collision),
    };
    unsafe { h3_pickup_can_access_object(&query) != 0 }
}

/// Evaluate Halo 3 `player_compute_aim_score` directly for diagnostic verification.
pub fn compute_aim_score(actor_camera: Vec3, actor_aim: Vec3, target_bounding_center: Vec3) -> f32 {
    let query = FfiAimScoreQuery {
        actor_camera,
        actor_aim: actor_aim.normalize_or_zero(),
        target_bounding_center,
    };
    unsafe { h3_pickup_compute_aim_score(&query) }
}

impl Simulation {
    /// Evaluate Halo 3 manual interaction targeting (`player_find_action_context`)
    /// for arbitrary unit `ui`.
    pub fn pickup_action_context(&self, ui: usize) -> ActionContext {
        action_context(self, ui)
    }

    /// Evaluate Halo 3 walk-over automatic item pickups (`player_examine_nearby_objects`
    /// + `player_handle_nearby_item`) for arbitrary unit `ui`.
    pub fn pickup_examine_nearby(&self, ui: usize) -> Vec<AutoPickupAction> {
        examine_nearby(self, ui)
    }

    /// Evaluate Halo 3 formatted HUD prompts for arbitrary unit `ui` (when on foot).
    pub fn pickup_prompts(&self, ui: usize) -> ActionPrompts {
        let ctx = action_context(self, ui);
        format_prompts(self, &ctx)
    }
}
