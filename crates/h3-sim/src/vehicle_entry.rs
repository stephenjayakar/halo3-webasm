//! Halo 3 human vehicle seat entry and boarding selection.
//!
//! Compiles the original `units.cpp` entry marker, entrance animation, team,
//! occupancy, link, and ranking gates directly via `native/vehicle_entry.cpp.in`.
use std::ffi::c_void;
use serde::Deserialize;

use crate::{
    bvh::CollisionMesh,
    game::Simulation,
    math::Vec3,
    vehicles::{axes, rotate},
};

#[derive(Clone, Debug, Deserialize)]
pub struct Marker {
    pub pos: Vec3,
    pub forward: Vec3,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SeatGate {
    pub component: usize,
    pub tag_seat: usize,
    pub ride_seat: Option<usize>,
    /// Global numeric index in `boarding.json["vehicles"][id]["boarding_seats"]`
    /// (matching each entry's `"index"` key), or `None` for normal ride seats.
    pub boarding: Option<usize>,
    pub linked_tag_seat: i32,
    pub flags: u32,
    pub has_mode: bool,
    pub radius: f32,
    pub marker_angle: f32,
    pub unit_angle: f32,
    pub max_velocity: f32,
    pub seat_pos: Vec3,
    pub seat_quat: [f32; 4],
    pub markers: Vec<Marker>,
    pub entrances: Vec<Vec3>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Definition {
    pub pelvis_pos: Vec3,
    pub pelvis_quat: [f32; 4],
    pub seats: Vec<SeatGate>,
    pub reach_sq: f32,
    pub centers: Vec<Vec3>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Choice {
    /// Normal ride seat index or linked target ride seat index in `vehicles::Definition.seats`.
    pub seat: usize,
    /// Global numeric index in `boarding.json["vehicles"][id]["boarding_seats"]`
    /// (matching each entry's `"index"` key), or `None` for normal ride entry.
    pub boarding: Option<usize>,
    /// Within-vehicle selection distance from `unit_consider_nearby_seats`.
    pub distance: f32,
    pub entrance: i32,
    pub priority: i32,
    /// The action context carried between player_consider_vehicle_seat calls.
    pub interaction: i32,
    pub center: Vec3,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FfiMarker {
    pos: Vec3,
    forward: Vec3,
}

impl Default for FfiMarker {
    fn default() -> Self {
        Self {
            pos: Vec3::ZERO,
            forward: Vec3::new(1.0, 0.0, 0.0),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FfiSeat {
    component: i32,
    tag_seat: i32,
    linked_tag_seat: i32,
    flags: u32,
    has_mode: u32,
    radius: f32,
    marker_angle: f32,
    unit_angle: f32,
    max_velocity: f32,
    seat_pos: Vec3,
    seat_forward: Vec3,
    seat_left: Vec3,
    seat_up: Vec3,
    marker_count: i32,
    markers: [FfiMarker; 4],
    entrance_count: i32,
    entrances: [Vec3; 5],
}

impl Default for FfiSeat {
    fn default() -> Self {
        Self {
            component: 0,
            tag_seat: 0,
            linked_tag_seat: -1,
            flags: 0,
            has_mode: 0,
            radius: 0.0,
            marker_angle: 0.0,
            unit_angle: 0.0,
            max_velocity: 0.0,
            seat_pos: Vec3::ZERO,
            seat_forward: Vec3::new(1.0, 0.0, 0.0),
            seat_left: Vec3::new(0.0, 1.0, 0.0),
            seat_up: Vec3::UP,
            marker_count: 0,
            markers: [FfiMarker::default(); 4],
            entrance_count: 0,
            entrances: [Vec3::ZERO; 5],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FfiOccupant {
    component: i32,
    tag_seat: i32,
    team: i32,
    driver: u32,
    exiting: u32,
}

type LosCallback = extern "C" fn(*const c_void, *const Vec3, *const Vec3, u32) -> bool;

#[repr(C)]
struct FfiQuery {
    actor_camera: Vec3,
    actor_aim: Vec3,
    actor_velocity: Vec3,
    actor_center: Vec3,
    actor_bounding_center: Vec3,
    actor_team: i32,
    vehicle_center: Vec3,
    vehicle_velocity: Vec3,
    vehicle_unit_flags: u32,
    component_count: i32,
    seat_count: i32,
    occupant_count: i32,
    seats: *const FfiSeat,
    occupants: *const FfiOccupant,
    los_ctx: *const c_void,
    los_blocked: LosCallback,
    candidate_centers: [Vec3;8],
    previous_center: Vec3,
    previous_interaction: i32,
    flipped: i32,
}

#[repr(C)]
#[derive(Default)]
struct FfiResult {
    found: u32,
    seat_list_index: i32,
    priority: i32,
    distance: f32,
    entrance: i32,
    interaction: i32,
    center: Vec3,
}

unsafe extern "C" {
    fn h3_enter_seat_facing(parent: &Vec3, flags: u32, angles: &mut [f32;2]);
    fn h3_vehicle_entry_choose(query: *const FfiQuery, out: *mut FfiResult);
}

extern "C" fn world_los_blocked(
    ctx: *const c_void,
    origin: *const Vec3,
    delta: *const Vec3,
    _collision_flags: u32,
) -> bool {
    // SAFETY: `ctx` is a borrowed `&CollisionMesh` valid for the duration of `choose`.
    let world = unsafe { &*(ctx as *const CollisionMesh) };
    let from = unsafe { *origin };
    let dir = unsafe { *delta };
    !world.has_los(from, from + dir)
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

fn quat_rotate(q: [f32; 4], v: Vec3) -> Vec3 {
    let [bx, by, bz] = quat_basis(q);
    bx * v.x + by * v.y + bz * v.z
}

fn transform_dir(basis: [Vec3; 3], v: Vec3) -> Vec3 {
    (basis[0] * v.x + basis[1] * v.y + basis[2] * v.z).normalize_or_zero()
}

/// Evaluate Halo 3 human seat entry / boarding selection for unit `ui` against vehicle `vi`.
///
/// Matches `players.cpp::player_consider_vehicle_seat` and
/// `units.cpp::unit_consider_nearby_seats` / `unit_test_seat_entrance_markers` /
/// `unit_can_use_seat_entry_marker` / `unit_can_enter_seat` /
/// `unit_get_best_seat_entrance_animation`.
pub fn choose(sim: &Simulation, ui: usize, vi: usize) -> Option<Choice> {
    consider(sim,ui,vi,None)
}

// motor_task_enter_seat_internal calls player_set_facing with parent.unit.facing_vector.
// units.cpp sets that vector from the unpiloted chassis orientation, or the
// controlling rider. For a moving takeover, pass the outgoing pilot's look.
pub(crate) fn facing(parent: Vec3, flags:u32, mut angles:[f32;2]) -> [f32;2] {
    unsafe { h3_enter_seat_facing(&parent, flags, &mut angles) };
    angles
}

pub(crate) fn consider(sim:&Simulation, ui:usize,vi:usize,previous:Option<Choice>) -> Option<Choice> {
    let u = sim.units.get(ui)?;
    let v = sim.vehicles.get(vi)?;
    if !u.alive || u.ride.is_some() || !v.active() {
        return None;
    }
    let def = &sim.vehicle_defs[v.class];
    if def.entry.seats.is_empty() || def.entry.centers.len()>8 {
        return None;
    }

    let body = &u.body;
    let cfg = &sim.sandbox.biped;
    let actor_camera = body.eye_pos(cfg);
    let actor_aim = body.forward_dir().normalize_or_zero();
    let height = body.height(cfg);
    let actor_center = body.pos + Vec3::UP * (height * 0.5);

    // objects.cpp:5800: node_matrices[0] * definition->bounding_offset
    let pelvis_local = def.entry.pelvis_pos + quat_rotate(def.entry.pelvis_quat, sim.sandbox.biped_offset);
    let height_scale = if cfg.standing_height > 0.0 {
        height / cfg.standing_height
    } else {
        1.0
    };
    let actor_bounding_center = body.pos
        + rotate(
            Vec3::new(body.yaw, 0.0, 0.0),
            Vec3::new(pelvis_local.x, pelvis_local.y, pelvis_local.z * height_scale),
        );

    let dynamic_allies = sim.stock.as_ref().is_some_and(|m| m.frame.players[ui].enemies >= 0);
    let team_mode = sim.has_teams() || dynamic_allies;
    let actor_team = if dynamic_allies { 0 } else if sim.has_teams() { u.team } else { -1 };
    let usage = u.vit.resolved.map_or(3, |r| r.vehicle_usage);

    let v_basis = axes(v.rot);
    let vehicle_center = v.world(def.inertia.0);

    let mut ffi_seats = [FfiSeat::default(); 64];
    let seat_count = def.entry.seats.len().min(ffi_seats.len());
    let mut component_count = 0usize;

    for (i, s) in def.entry.seats.iter().take(seat_count).enumerate() {
        component_count = component_count.max(s.component + 1);
        let [sf, sl, su] = quat_basis(s.seat_quat);
        let blocked_by_usage = usage == 1
            || (usage == 2
                && (s.boarding.is_some()
                    || s.ride_seat
                        .is_some_and(|ri| def.seats[ri].driver || def.seats[ri].gunner)));
        let mut row = FfiSeat {
            component: s.component as i32,
            tag_seat: s.tag_seat as i32,
            linked_tag_seat: s.linked_tag_seat,
            flags: s.flags,
            has_mode: u32::from(s.has_mode && !blocked_by_usage),
            radius: s.radius,
            marker_angle: s.marker_angle,
            unit_angle: s.unit_angle,
            max_velocity: s.max_velocity,
            seat_pos: v.world(s.seat_pos),
            seat_forward: transform_dir(v_basis, sf),
            seat_left: transform_dir(v_basis, sl),
            seat_up: transform_dir(v_basis, su),
            marker_count: s.markers.len().min(4) as i32,
            markers: [FfiMarker::default(); 4],
            entrance_count: s.entrances.len().min(5) as i32,
            entrances: [Vec3::ZERO; 5],
        };
        for (m_idx, m) in s.markers.iter().take(4).enumerate() {
            row.markers[m_idx] = FfiMarker {
                pos: v.world(m.pos),
                forward: transform_dir(v_basis, m.forward),
            };
        }
        for (e_idx, &e) in s.entrances.iter().take(5).enumerate() {
            row.entrances[e_idx] = e;
        }
        ffi_seats[i] = row;
    }

    let mut ffi_occupants = [FfiOccupant::default(); 64];
    let mut occupant_count = 0usize;
    for (ride_idx, slot) in v.occupants.iter().enumerate() {
        let Some(occ_ui) = *slot else {
            continue;
        };
        if occupant_count >= ffi_occupants.len() {
            break;
        }
        let Some(gate) = def
            .entry
            .seats
            .iter()
            .find(|s| s.boarding.is_none() && s.ride_seat == Some(ride_idx))
        else {
            continue;
        };
        let occ_team = if dynamic_allies {
            if sim.units_are_allies(ui, occ_ui) { 0 } else { 1 }
        } else if team_mode {
            sim.units.get(occ_ui).map_or(-1, |o| o.team)
        } else {
            -1
        };
        ffi_occupants[occupant_count] = FfiOccupant {
            component: gate.component as i32,
            tag_seat: gate.tag_seat as i32,
            team: occ_team,
            driver: u32::from((gate.flags & 4) != 0),
            exiting: u32::from(sim.units[occ_ui].transit.is_some_and(|a| a.exiting())),
        };
        occupant_count += 1;
    }

    // Boarders are attached to their own linked seat until the transfer.
    // Include them in unit_seat_is_being_boarded and the passenger iterator.
    for rider in &sim.units {
        if !rider.ride.is_some_and(|r| r.handle==v.handle){continue;}
        let Some(id)=rider.transit.and_then(|a|a.board) else {continue};
        let Some(gate)=def.entry.seats.iter().find(|s|s.boarding==Some(id)) else{continue};
        if occupant_count>=ffi_occupants.len(){break;}
        ffi_occupants[occupant_count]=FfiOccupant{
            component:gate.component as i32, tag_seat:gate.tag_seat as i32,
            team: if dynamic_allies { if sim.units_are_allies(ui, rider.id) { 0 } else { 1 } }
                  else if team_mode { rider.team } else { -1 },
            driver:0, exiting:0,
        };
        occupant_count+=1;
    }
    let mut candidate_centers=[Vec3::ZERO;8];
    for (p,&local) in candidate_centers.iter_mut().zip(&def.entry.centers) {
        *p=v.world(local);
    }
    let query = FfiQuery {
        actor_camera,
        actor_aim,
        actor_velocity: body.vel,
        actor_center,
        actor_bounding_center,
        actor_team,
        vehicle_center,
        vehicle_velocity: v.velocity,
        vehicle_unit_flags: def.unit_flags,
        component_count: component_count as i32,
        seat_count: seat_count as i32,
        occupant_count: occupant_count as i32,
        seats: ffi_seats.as_ptr(),
        occupants: ffi_occupants.as_ptr(),
        los_ctx: (&sim.world as *const CollisionMesh).cast(),
        los_blocked: world_los_blocked,
        candidate_centers,
        previous_center:previous.map_or(Vec3::ZERO,|winner|winner.center),
        previous_interaction:previous.map_or(0,|winner|winner.interaction),
        flipped:i32::from(v.flip.active() || v.is_flipped(def, &sim.sandbox)),
    };

    let mut result = FfiResult::default();
    // SAFETY: all pointers in `query` reference stack buffers valid for this call.
    unsafe { h3_vehicle_entry_choose(&query, &mut result) };

    if result.found == 0 || result.seat_list_index < 0 {
        return None;
    }
    let chosen = def.entry.seats.get(result.seat_list_index as usize)?;
    Some(Choice {
        seat: chosen.ride_seat?,
        boarding: chosen.boarding,
        distance: result.distance,
        entrance: result.entrance,
        priority: result.priority,
        interaction: result.interaction,
        center: result.center,
    })
}
