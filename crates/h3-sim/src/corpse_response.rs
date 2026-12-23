//! Original Halo 3 postmortem corpse interaction and body-wake routines.
//!
//! All rules, thresholds, ray geometry, lift heights, clamping, and wake
//! transitions are compiled directly from the supplied decompilation via
//! `crates/h3-sim/native/corpse_response.cpp.in`:
//! - `source/objects/damage.cpp`:
//!     `g_damage_acceleration_threshold`, `g_damage_acceleration_threshold_biped`,
//!     `damage_handle_acceleration`, `damage_handle_area_effect`
//! - `source/objects/objects.cpp`: `object_clamp_acceleration`
//! - `source/motor/motor_tasks_common.cpp`: `biped_accelerate`
//! - `source/motor/biped_dead_motor_program.cpp`:
//!     `biped_dead_reset_airborne_state`, `biped_dead_force_airborne_submit`
//! - `source/motor/motor_system_biped.cpp`:
//!     `k_motor_system_biped_crouch_epsilon`, `biped_physics_update_crouch`
//! - `source/units/units.cpp`:
//!     `k_units_melee_attack_ray_offset`, `limit3d`,
//!     `unit_cause_player_melee_attack` (5x5 ray fan + target priority)
//! - `source/physics/havok_component.cpp`:
//!     `havok_component_activate_rigid_bodies`
//! - `source/physics/havok.cpp`:
//!     `havok_acceleration_angular`, `havok_object_apply_acceleration`

use std::cell::RefCell;
use std::ffi::c_void;

pub const CORPSE_CMD_STRIDE: usize = 12;
pub const CORPSE_CMD_WHOLE_BODY: f32 = 0.0;
pub const CORPSE_CMD_CROUCH_POINT: f32 = 1.0;

pub const CORPSE_FLAG_WAKE_BODIES: u32 = 1 << 0;
pub const CORPSE_FLAG_RESET_AIRBORNE: u32 = 1 << 1;
pub const CORPSE_FLAG_APPLY_LINEAR: u32 = 1 << 2;
pub const CORPSE_FLAG_APPLY_ANGULAR: u32 = 1 << 3;
pub const CORPSE_FLAG_WOKE_RELAXATION: u32 = 1 << 4;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CorpseImpulseResult {
    pub applied: u8,
    pub woke_bodies: u8,
    pub force_airborne: u8,
    pub new_relaxation_state: i8,
    pub reset_airborne_ticks: i32,
    pub reset_ground_ticks: i32,
    pub reset_contact_ticks: i32,
    pub last_airborne_time: i32,
    pub last_motion_time: i32,
    pub apply_all_bodies: u8,
    pub apply_linear: u8,
    pub apply_angular: u8,
    pub set_biped_flag: u8,
    pub target_body_index: i32,
    pub activated_body_count: i32,
    pub accelerated_body_count: i32,
    pub linear_accel: [f32; 3],
    pub angular_accel: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CorpseAreaEffectResult {
    pub direction: [f32; 3],
    pub closest_pos: [f32; 3],
    pub distance: f32,
    pub weight: f32,
    pub cone_amount: f32,
    pub discarded: u8,
    pub close_spike: u8,
    pub in_cone: u8,
    pub overlapping: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MeleeRayHit {
    pub hit_type: u8,
    pub flags: u8,
    pub object_type: i16,
    pub object_index: i32,
    pub parent_object_index: i32,
    pub team: i32,
    pub fraction: f32,
    pub point: [f32; 3],
    pub normal: [f32; 3],
    pub global_material: i32,
    pub material_index: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CorpseMeleeResult {
    pub hit: u8,
    pub allied: u8,
    pub target_type: i16,
    pub target_index: i32,
    pub best_distance: i32,
    pub rays_tested: i32,
    pub best_fraction: f32,
    pub position: [f32; 3],
    pub normal: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CrouchCorpseCandidate {
    pub corpse_id: i32,
    pub body_marker_pos: [f32; 3],
    pub body_marker_up: [f32; 3],
    pub pelvis_com: [f32; 3],
    pub relaxation_state: i32,
    pub has_physics_model: u8,
    pub dead: u8,
    pub pad: [u8; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CorpseCrouchResult {
    pub applied: u8,
    pub woke_relaxation: u8,
    pub pad: [u8; 2],
    pub corpse_id: i32,
    pub point: [f32; 3],
    pub acceleration: [f32; 3],
}

type MeleeRayCallback =
    extern "C" fn(ctx: *mut c_void, start: *const f32, vector: *const f32, out: *mut MeleeRayHit) -> bool;

extern "C" {
    fn h3_corpse_damage_impulse(
        instantaneous_acceleration: f32,
        object_scale: f32,
        damage_flags: u32,
        damage_scale: f32,
        direction: *const f32,
        point: *const f32,
        cur_vel: *const f32,
        dead: bool,
        relaxation_state: i32,
        physics_mode: i32,
        unit_flags: u32,
        biped_def_unit_flags: u32,
        biped_def_phys_flags: u32,
        any_body_active: bool,
        rigid_body_count: i32,
        current_tick: i32,
        rng_seed: *mut u32,
        apply_acceleration: bool,
        ignore_acceleration: bool,
        ignore_node_index: bool,
        node_index: i32,
        out: *mut CorpseImpulseResult,
    );

    fn h3_corpse_area_effect(
        blast_origin: *const f32,
        cone_direction: *const f32,
        inner_cone_angle: f32,
        outer_cone_angle: f32,
        radius_lower: f32,
        radius_upper: f32,
        aoe_spike_radius: f32,
        effect_flags: u32,
        com: *const f32,
        closest_point: *const f32,
        has_havok_closest: bool,
        bounding_center: *const f32,
        bounding_radius: f32,
        bounds_z0: f32,
        bounds_z1: f32,
        has_physics_bbox: bool,
        at_rest: bool,
        has_contacts: bool,
        in_early_mover: bool,
        out: *mut CorpseAreaEffectResult,
    );

    fn h3_corpse_melee_fan(
        camera_pos: *const f32,
        aim_dir: *const f32,
        melee_bounds: *const f32,
        attacker_team: i32,
        attacker_is_ai: bool,
        cb: MeleeRayCallback,
        user_ctx: *mut c_void,
        out: *mut CorpseMeleeResult,
    );

    fn h3_corpse_crouch_impulse(
        player_origin: *const f32,
        standing_height: f32,
        crouching_height: f32,
        crouch_delta: f32,
        player_alive: bool,
        player_airborne: bool,
        player_in_vehicle: bool,
        is_player: bool,
        corpses: *const CrouchCorpseCandidate,
        corpse_count: i32,
        out: *mut CorpseCrouchResult,
    );
}

/// Snapshot of a dead biped ragdoll published from the physics host each tick.
#[derive(Clone, Copy, Debug)]
pub struct CorpseRecord {
    pub corpse_id: u32,
    pub team: i32,
    pub pelvis_com: [f32; 3],
    pub pelvis_vel: [f32; 3],
    pub body_marker_pos: [f32; 3],
    pub body_marker_up: [f32; 3],
    pub bounds_min: [f32; 3],
    pub bounds_max: [f32; 3],
    pub at_rest: bool,
    pub has_contacts: bool,
    pub any_body_active: bool,
    pub relaxation_state: i8,
    pub rigid_body_count: u8,
}

impl CorpseRecord {
    pub fn bounding_sphere(&self) -> ([f32; 3], f32) {
        let c = [
            0.5 * (self.bounds_min[0] + self.bounds_max[0]),
            0.5 * (self.bounds_min[1] + self.bounds_max[1]),
            0.5 * (self.bounds_min[2] + self.bounds_max[2]),
        ];
        let dx = self.bounds_max[0] - c[0];
        let dy = self.bounds_max[1] - c[1];
        let dz = self.bounds_max[2] - c[2];
        (c, (dx * dx + dy * dy + dz * dz).sqrt())
    }
}

/// Packed command consumed by `web/src/corpse_response.js` on the next Havok tick.
/// Layout matches `CORPSE_CMD_STRIDE = 12`:
/// `[corpse_id, kind, vx, vy, vz, ax, ay, az, px, py, pz, flags]`
pub type CorpseCommand = [f32; CORPSE_CMD_STRIDE];

/// Compiled `weapon_definition::melee_bounds` (offset `0x260` in `guardian.map`):
/// `[tan(damage_pyramid_angles[0]) * depth, tan(damage_pyramid_angles[1]) * depth, depth]`.
pub fn melee_bounds_from_tag(pyramid_angles: [f32; 2], pyramid_depth: f32) -> [f32; 3] {
    if pyramid_depth <= 0.0 {
        return [0.0, 0.0, 0.0];
    }
    [
        pyramid_angles[0].tan() * pyramid_depth,
        pyramid_angles[1].tan() * pyramid_depth,
        pyramid_depth,
    ]
}

fn pack_whole_body_cmd(corpse_id: u32, res: &CorpseImpulseResult) -> CorpseCommand {
    let mut flags = 0u32;
    if res.woke_bodies != 0 {
        flags |= CORPSE_FLAG_WAKE_BODIES;
    }
    if res.force_airborne != 0 {
        flags |= CORPSE_FLAG_RESET_AIRBORNE;
    }
    if res.apply_linear != 0 {
        flags |= CORPSE_FLAG_APPLY_LINEAR;
    }
    if res.apply_angular != 0 {
        flags |= CORPSE_FLAG_APPLY_ANGULAR;
    }
    if res.new_relaxation_state == 1 {
        flags |= CORPSE_FLAG_WOKE_RELAXATION;
    }
    [
        corpse_id as f32,
        CORPSE_CMD_WHOLE_BODY,
        res.linear_accel[0],
        res.linear_accel[1],
        res.linear_accel[2],
        res.angular_accel[0],
        res.angular_accel[1],
        res.angular_accel[2],
        0.0,
        0.0,
        0.0,
        flags as f32,
    ]
}

fn pack_crouch_cmd(res: &CorpseCrouchResult) -> CorpseCommand {
    let mut flags = CORPSE_FLAG_WAKE_BODIES;
    if res.woke_relaxation != 0 {
        flags |= CORPSE_FLAG_WOKE_RELAXATION;
    }
    [
        res.corpse_id as f32,
        CORPSE_CMD_CROUCH_POINT,
        res.acceleration[0],
        res.acceleration[1],
        res.acceleration[2],
        0.0,
        0.0,
        0.0,
        res.point[0],
        res.point[1],
        res.point[2],
        flags as f32,
    ]
}

/// Evaluate postmortem direct projectile or melee impact on a corpse through
/// `damage_handle_acceleration` -> `object_clamp_acceleration` -> `biped_accelerate`
/// -> `biped_dead_force_airborne_submit` -> `havok_object_apply_acceleration`.
#[allow(clippy::too_many_arguments)]
pub fn eval_damage_impulse(
    corpse: &CorpseRecord,
    instantaneous_acceleration: f32,
    biped_acceleration_scale: f32,
    damage_flags: u32,
    damage_scale: f32,
    direction: [f32; 3],
    point: [f32; 3],
    biped_def_unit_flags: u32,
    biped_def_phys_flags: u32,
    current_tick: i32,
    rng_seed: &mut u32,
    ignore_acceleration: bool,
    ignore_node_index: bool,
    node_index: i32,
) -> (CorpseImpulseResult, Option<CorpseCommand>) {
    let mut out = CorpseImpulseResult::default();
    unsafe {
        h3_corpse_damage_impulse(
            instantaneous_acceleration,
            biped_acceleration_scale,
            damage_flags,
            damage_scale,
            direction.as_ptr(),
            point.as_ptr(),
            corpse.pelvis_vel.as_ptr(),
            true,
            i32::from(corpse.relaxation_state),
            3, // _mode_dead
            0,
            biped_def_unit_flags,
            biped_def_phys_flags,
            corpse.any_body_active,
            i32::from(corpse.rigid_body_count.max(1)),
            current_tick,
            rng_seed as *mut u32,
            true,
            ignore_acceleration,
            ignore_node_index,
            node_index,
            &mut out,
        );
    }
    let cmd = (out.applied != 0).then(|| pack_whole_body_cmd(corpse.corpse_id, &out));
    (out, cmd)
}

/// Evaluate postmortem blast/AoE response on a corpse through
/// `damage_handle_area_effect` followed by `eval_damage_impulse`.
/// Matches `area_of_effect_cause_damage`'s outer sphere cull before calling
/// `damage_handle_area_effect`.
#[allow(clippy::too_many_arguments)]
pub fn eval_area_effect(
    corpse: &CorpseRecord,
    blast_origin: [f32; 3],
    cone_direction: [f32; 3],
    inner_cone_angle: f32,
    outer_cone_angle: f32,
    radius_lower: f32,
    radius_upper: f32,
    aoe_spike_radius: f32,
    effect_flags: u32,
    instantaneous_acceleration: f32,
    biped_acceleration_scale: f32,
    damage_flags: u32,
    closest_point: Option<[f32; 3]>,
    biped_def_unit_flags: u32,
    biped_def_phys_flags: u32,
    current_tick: i32,
    rng_seed: &mut u32,
) -> Option<(CorpseAreaEffectResult, CorpseImpulseResult, Option<CorpseCommand>)> {
    if radius_upper <= 0.0 {
        return None;
    }
    let (bcenter, bradius) = corpse.bounding_sphere();
    let dx = bcenter[0] - blast_origin[0];
    let dy = bcenter[1] - blast_origin[1];
    let dz = bcenter[2] - blast_origin[2];
    if (dx * dx + dy * dy + dz * dz) > (bradius + radius_upper) * (bradius + radius_upper) {
        return None;
    }
    let cp = closest_point.unwrap_or(bcenter);
    let mut aoe = CorpseAreaEffectResult::default();
    unsafe {
        h3_corpse_area_effect(
            blast_origin.as_ptr(),
            cone_direction.as_ptr(),
            inner_cone_angle,
            outer_cone_angle,
            radius_lower,
            radius_upper,
            aoe_spike_radius,
            effect_flags,
            corpse.pelvis_com.as_ptr(),
            cp.as_ptr(),
            closest_point.is_some(),
            bcenter.as_ptr(),
            bradius,
            corpse.bounds_min[2],
            corpse.bounds_max[2],
            corpse.bounds_max[2] > corpse.bounds_min[2],
            corpse.at_rest,
            corpse.has_contacts,
            false,
            &mut aoe,
        );
    }
    if aoe.discarded != 0 || (aoe.weight <= 0.0 && aoe.in_cone == 0) {
        return Some((aoe, CorpseImpulseResult::default(), None));
    }
    let (imp, cmd) = eval_damage_impulse(
        corpse,
        instantaneous_acceleration,
        biped_acceleration_scale,
        damage_flags,
        aoe.cone_amount * aoe.weight,
        aoe.direction,
        aoe.closest_pos,
        biped_def_unit_flags,
        biped_def_phys_flags,
        current_tick,
        rng_seed,
        aoe.discarded != 0,
        true, // area_of_effect_cause_damage sets damage->flags |= 1 (ignore_node_index)
        -1,
    );
    Some((aoe, imp, cmd))
}

/// Evaluate Halo 3's 5x5 melee attack ray fan (`unit_cause_player_melee_attack`).
/// `ray_test(start, vector)` returns `Some(MeleeRayHit)` for the nearest hit along
/// `start + t * vector`, `t in [0, 1]`.
pub fn eval_melee_fan<F>(
    camera_pos: [f32; 3],
    aim_dir: [f32; 3],
    melee_bounds: [f32; 3],
    attacker_team: i32,
    attacker_is_ai: bool,
    mut ray_test: F,
) -> CorpseMeleeResult
where
    F: FnMut([f32; 3], [f32; 3]) -> Option<MeleeRayHit>,
{
    extern "C" fn trampoline<F: FnMut([f32; 3], [f32; 3]) -> Option<MeleeRayHit>>(
        ctx: *mut c_void,
        start: *const f32,
        vector: *const f32,
        out: *mut MeleeRayHit,
    ) -> bool {
        let f = unsafe { &mut *(ctx as *mut F) };
        let s = unsafe { [*start, *start.add(1), *start.add(2)] };
        let v = unsafe { [*vector, *vector.add(1), *vector.add(2)] };
        if let Some(hit) = f(s, v) {
            unsafe { *out = hit };
            true
        } else {
            false
        }
    }
    let mut out = CorpseMeleeResult::default();
    unsafe {
        h3_corpse_melee_fan(
            camera_pos.as_ptr(),
            aim_dir.as_ptr(),
            melee_bounds.as_ptr(),
            attacker_team,
            attacker_is_ai,
            trampoline::<F>,
            (&mut ray_test as *mut F).cast::<c_void>(),
            &mut out,
        );
    }
    out
}

/// Evaluate Halo 3's postmortem crouch contact (`biped_physics_update_crouch`).
#[allow(clippy::too_many_arguments)]
pub fn eval_crouch_contact(
    player_origin: [f32; 3],
    standing_height: f32,
    crouching_height: f32,
    crouch_delta: f32,
    player_alive: bool,
    player_airborne: bool,
    player_in_vehicle: bool,
    is_player: bool,
    corpses: &[CorpseRecord],
) -> (CorpseCrouchResult, Option<CorpseCommand>) {
    let mut buf = [CrouchCorpseCandidate::default(); 8];
    let n = corpses.len().min(8);
    for (dst, src) in buf.iter_mut().zip(corpses.iter().take(n)) {
        *dst = CrouchCorpseCandidate {
            corpse_id: src.corpse_id as i32,
            body_marker_pos: src.body_marker_pos,
            body_marker_up: src.body_marker_up,
            pelvis_com: src.pelvis_com,
            relaxation_state: i32::from(src.relaxation_state),
            has_physics_model: 1,
            dead: 1,
            pad: [0; 2],
        };
    }
    let mut out = CorpseCrouchResult::default();
    unsafe {
        h3_corpse_crouch_impulse(
            player_origin.as_ptr(),
            standing_height,
            crouching_height,
            crouch_delta,
            player_alive,
            player_airborne,
            player_in_vehicle,
            is_player,
            buf.as_ptr(),
            n as i32,
            &mut out,
        );
    }
    let cmd = (out.applied != 0).then(|| pack_crouch_cmd(&out));
    (out, cmd)
}

// ---- Optional direct WASM/C staging helpers ----

thread_local! {
    static IMPULSE_OUT: RefCell<[f32; 16]> = const { RefCell::new([0.0; 16]) };
    static AOE_OUT: RefCell<[f32; 12]> = const { RefCell::new([0.0; 12]) };
    static CROUCH_OUT: RefCell<[f32; 10]> = const { RefCell::new([0.0; 10]) };
    static MELEE_OUT: RefCell<[f32; 12]> = const { RefCell::new([0.0; 12]) };
}

/// Direct WASM-friendly entrypoint returning a 16-float staging buffer:
/// `[applied, woke_bodies, force_airborne, new_relaxation_state,
///   reset_airborne_ticks, apply_all_bodies, apply_linear, apply_angular,
///   lin_x, lin_y, lin_z, ang_x, ang_y, ang_z, activated_count, next_seed]`
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_corpse_damage_impulse(
    instant_accel: f32,
    object_scale: f32,
    damage_flags: u32,
    dx: f32,
    dy: f32,
    dz: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    relaxation_state: i32,
    any_body_active: u32,
    rigid_body_count: i32,
    current_tick: i32,
    rng_seed: u32,
) -> *const f32 {
    let mut seed = rng_seed;
    let corpse = CorpseRecord {
        corpse_id: 0,
        team: -1,
        pelvis_com: [0.0; 3],
        pelvis_vel: [vx, vy, vz],
        body_marker_pos: [0.0; 3],
        body_marker_up: [0.0, 0.0, 1.0],
        bounds_min: [0.0; 3],
        bounds_max: [0.0; 3],
        at_rest: any_body_active == 0,
        has_contacts: false,
        any_body_active: any_body_active != 0,
        relaxation_state: relaxation_state as i8,
        rigid_body_count: rigid_body_count.clamp(1, 64) as u8,
    };
    let (res, _) = eval_damage_impulse(
        &corpse,
        instant_accel,
        object_scale,
        damage_flags,
        1.0,
        [dx, dy, dz],
        [0.0; 3],
        0,
        0,
        current_tick,
        &mut seed,
        false,
        false,
        -1,
    );
    IMPULSE_OUT.with(|slot| {
        let mut b = slot.borrow_mut();
        *b = [
            f32::from(res.applied),
            f32::from(res.woke_bodies),
            f32::from(res.force_airborne),
            f32::from(res.new_relaxation_state),
            res.reset_airborne_ticks as f32,
            f32::from(res.apply_all_bodies),
            f32::from(res.apply_linear),
            f32::from(res.apply_angular),
            res.linear_accel[0],
            res.linear_accel[1],
            res.linear_accel[2],
            res.angular_accel[0],
            res.angular_accel[1],
            res.angular_accel[2],
            res.activated_body_count as f32,
            seed as f32,
        ];
        b.as_ptr()
    })
}

/// Direct WASM-friendly entrypoint for `damage_handle_area_effect` on a corpse.
/// Returns 12 floats:
/// `[dir_x, dir_y, dir_z, closest_x, closest_y, closest_z, distance, weight,
///   cone_amount, discarded, close_spike, overlapping]`
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_corpse_area_effect(
    bx: f32,
    by: f32,
    bz: f32,
    r_lo: f32,
    r_hi: f32,
    cx: f32,
    cy: f32,
    cz: f32,
    px: f32,
    py: f32,
    pz: f32,
    z0: f32,
    z1: f32,
    at_rest: u32,
    has_contacts: u32,
) -> *const f32 {
    let mut aoe = CorpseAreaEffectResult::default();
    let origin = [bx, by, bz];
    let cone = [0.0f32; 3];
    let com = [cx, cy, cz];
    let cp = [px, py, pz];
    unsafe {
        h3_corpse_area_effect(
            origin.as_ptr(),
            cone.as_ptr(),
            0.0,
            0.0,
            r_lo,
            r_hi,
            0.0,
            0,
            com.as_ptr(),
            cp.as_ptr(),
            true,
            com.as_ptr(),
            0.5 * (z1 - z0).max(0.1),
            z0,
            z1,
            z1 > z0,
            at_rest != 0,
            has_contacts != 0,
            false,
            &mut aoe,
        );
    }
    AOE_OUT.with(|slot| {
        let mut b = slot.borrow_mut();
        *b = [
            aoe.direction[0],
            aoe.direction[1],
            aoe.direction[2],
            aoe.closest_pos[0],
            aoe.closest_pos[1],
            aoe.closest_pos[2],
            aoe.distance,
            aoe.weight,
            aoe.cone_amount,
            f32::from(aoe.discarded),
            f32::from(aoe.close_spike),
            f32::from(aoe.overlapping),
        ];
        b.as_ptr()
    })
}

/// Direct WASM-friendly entrypoint for `biped_physics_update_crouch` against one
/// candidate corpse. Returns 10 floats:
/// `[applied, woke_relaxation, corpse_id, px, py, pz, ax, ay, az, 0]`
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_corpse_crouch_impulse(
    ox: f32,
    oy: f32,
    oz: f32,
    standing_height: f32,
    crouching_height: f32,
    crouch_delta: f32,
    alive: u32,
    airborne: u32,
    in_vehicle: u32,
    is_player: u32,
    corpse_id: i32,
    mx: f32,
    my: f32,
    mz: f32,
    ux: f32,
    uy: f32,
    uz: f32,
    cx: f32,
    cy: f32,
    cz: f32,
    relaxation_state: i32,
) -> *const f32 {
    let rec = CorpseRecord {
        corpse_id: corpse_id.max(0) as u32,
        team: -1,
        pelvis_com: [cx, cy, cz],
        pelvis_vel: [0.0; 3],
        body_marker_pos: [mx, my, mz],
        body_marker_up: [ux, uy, uz],
        bounds_min: [0.0; 3],
        bounds_max: [0.0; 3],
        at_rest: relaxation_state == 2,
        has_contacts: true,
        any_body_active: relaxation_state == 1,
        relaxation_state: relaxation_state as i8,
        rigid_body_count: 10,
    };
    let (res, _) = eval_crouch_contact(
        [ox, oy, oz],
        standing_height,
        crouching_height,
        crouch_delta,
        alive != 0,
        airborne != 0,
        in_vehicle != 0,
        is_player != 0,
        &[rec],
    );
    CROUCH_OUT.with(|slot| {
        let mut b = slot.borrow_mut();
        *b = [
            f32::from(res.applied),
            f32::from(res.woke_relaxation),
            res.corpse_id as f32,
            res.point[0],
            res.point[1],
            res.point[2],
            res.acceleration[0],
            res.acceleration[1],
            res.acceleration[2],
            0.0,
        ];
        b.as_ptr()
    })
}

/// Direct WASM-friendly entrypoint testing the compiled 5x5 melee fan against a
/// single sphere target (for standalone WASM / Havok verification).
/// Returns 12 floats:
/// `[hit, allied, target_type, target_index, best_distance, rays_tested,
///   best_fraction, px, py, pz, nx, ny]`
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sim_corpse_melee_fan_sphere(
    cam_x: f32,
    cam_y: f32,
    cam_z: f32,
    aim_x: f32,
    aim_y: f32,
    aim_z: f32,
    angle_h: f32,
    angle_v: f32,
    depth: f32,
    attacker_team: i32,
    target_id: i32,
    target_team: i32,
    tx: f32,
    ty: f32,
    tz: f32,
    tradius: f32,
) -> *const f32 {
    let bounds = melee_bounds_from_tag([angle_h, angle_v], depth);
    let res = eval_melee_fan(
        [cam_x, cam_y, cam_z],
        [aim_x, aim_y, aim_z],
        bounds,
        attacker_team,
        false,
        |start, vec| {
            let len_sq = vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2];
            if len_sq <= 1e-10 {
                return None;
            }
            let oc = [start[0] - tx, start[1] - ty, start[2] - tz];
            let b = oc[0] * vec[0] + oc[1] * vec[1] + oc[2] * vec[2];
            let c = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - tradius * tradius;
            let disc = b * b - len_sq * c;
            if disc < 0.0 {
                return None;
            }
            let t = (-b - disc.sqrt()) / len_sq;
            let frac = if c <= 0.0 {
                0.0
            } else if (0.0..=1.0).contains(&t) {
                t
            } else {
                return None;
            };
            let pt = [
                start[0] + vec[0] * frac,
                start[1] + vec[1] * frac,
                start[2] + vec[2] * frac,
            ];
            let mut n = [pt[0] - tx, pt[1] - ty, pt[2] - tz];
            let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            if nl > 1e-6 {
                n = [n[0] / nl, n[1] / nl, n[2] / nl];
            } else {
                n = [0.0, 0.0, 1.0];
            }
            Some(MeleeRayHit {
                hit_type: 4,
                object_type: 0,
                object_index: target_id,
                parent_object_index: -1,
                team: target_team,
                fraction: frac,
                point: pt,
                normal: n,
                ..Default::default()
            })
        },
    );
    MELEE_OUT.with(|slot| {
        let mut b = slot.borrow_mut();
        *b = [
            f32::from(res.hit),
            f32::from(res.allied),
            f32::from(res.target_type),
            res.target_index as f32,
            res.best_distance as f32,
            res.rays_tested as f32,
            res.best_fraction,
            res.position[0],
            res.position[1],
            res.position[2],
            res.normal[0],
            res.normal[1],
        ];
        b.as_ptr()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sleeping_spartan() -> CorpseRecord {
        CorpseRecord {
            corpse_id: 7,
            team: 1,
            pelvis_com: [0.0, 0.0, 0.08],
            pelvis_vel: [0.0, 0.0, 0.0],
            body_marker_pos: [0.0, 0.0, 0.08],
            body_marker_up: [1.0, 0.0, 0.0],
            bounds_min: [-0.35, -0.25, 0.0],
            bounds_max: [0.35, 0.25, 0.22],
            at_rest: true,
            has_contacts: true,
            any_body_active: false,
            relaxation_state: 2,
            rigid_body_count: 10,
        }
    }

    #[test]
    fn sub_threshold_bullets_do_not_wake_or_accelerate_corpse() {
        let corpse = sleeping_spartan();
        // Spartan acceleration_scale = 1.2; g_damage_acceleration_threshold_biped = 0.3f.
        // AR (0.125->0.15), BR (0.2->0.24), Shotgun pellet (0.1->0.12), Needler (0.05->0.06),
        // Spartan Laser beam (0.2->0.24), Flamethrower (0.25->0.30, exact <= threshold).
        for accel in [0.05f32, 0.1, 0.125, 0.2, 0.25] {
            let mut seed = 12345u32;
            let (res, cmd) = eval_damage_impulse(
                &corpse,
                accel,
                1.2,
                0,
                1.0,
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.08],
                4620296,
                4,
                100,
                &mut seed,
                false,
                false,
                18,
            );
            assert_eq!(res.applied, 0, "accel {accel} must not apply");
            assert_eq!(res.woke_bodies, 0, "accel {accel} must not wake");
            assert_eq!(res.activated_body_count, 0);
            assert!(cmd.is_none());
        }
    }

    #[test]
    fn sniper_melee_and_blast_wake_all_bodies_and_spin_settled_corpse() {
        let corpse = sleeping_spartan();
        let mut seed = 42u32;
        // Sniper rifle direct hit (0.5 * 1.2 = 0.6 > 0.3) even on forearm node 18:
        // object_apply_acceleration_info -> biped_accelerate -> node_index = -1 -> all 10 bodies!
        let (res, cmd) = eval_damage_impulse(
            &corpse,
            0.5,
            1.2,
            24578,
            1.0,
            [1.0, 0.0, 0.0],
            [0.3, 0.2, 0.06],
            4620296,
            4,
            250,
            &mut seed,
            false,
            false,
            18,
        );
        assert_eq!(res.applied, 1);
        assert_eq!(res.woke_bodies, 1);
        assert_eq!(res.force_airborne, 1);
        assert_eq!(res.new_relaxation_state, 1);
        assert_eq!(res.reset_airborne_ticks, 5); // round(30 * 0.18)
        assert_eq!(res.reset_ground_ticks, 0);
        assert_eq!(res.reset_contact_ticks, 0);
        assert_eq!(res.last_airborne_time, 250);
        assert_eq!(res.last_motion_time, 250);
        assert_eq!(res.apply_all_bodies, 1);
        assert_eq!(res.activated_body_count, 10);
        assert_eq!(res.accelerated_body_count, 10);
        assert!((res.linear_accel[0] - 0.6).abs() < 1e-5);
        assert!(res.linear_accel[1].abs() < 1e-6);
        assert!(res.linear_accel[2].abs() < 1e-6);
        // cross(UP=(0,0,1), (0.6,0,0)) = (0, 0.6, 0) -> normalized (0,1,0), angular_speed <= 0.3
        assert!(res.angular_accel[0].abs() < 1e-6);
        assert!(res.angular_accel[1] > 0.0 && res.angular_accel[1] <= 0.30001);
        assert!(res.angular_accel[2].abs() < 1e-6);
        assert!(cmd.is_some());
    }

    #[test]
    fn object_clamp_acceleration_caps_at_8_wu_s_for_bipeds() {
        let mut corpse = sleeping_spartan();
        corpse.pelvis_vel = [7.5, 0.0, 0.0];
        corpse.any_body_active = true;
        corpse.relaxation_state = 1;
        let mut seed = 7u32;
        // Melee strike_melee: 0.75 * 1.2 = 0.9 wu/s along +X, but already moving 7.5 -> excess = 0.5
        let (res, _) = eval_damage_impulse(
            &corpse,
            0.75,
            1.2,
            16389,
            1.0,
            [1.0, 0.0, 0.0],
            [0.0, 0.0, 0.08],
            4620296,
            4,
            10,
            &mut seed,
            false,
            false,
            0,
        );
        assert_eq!(res.applied, 1);
        assert!((res.linear_accel[0] - 0.5).abs() < 1e-5, "got {:?}", res.linear_accel);
    }

    #[test]
    fn area_effect_lifts_grounded_corpse_center_and_discards_outside_radius() {
        let corpse = sleeping_spartan();
        let mut seed = 99u32;
        // Frag grenade at (-1.0, 0.0, 0.08) — same Z as pelvis COM!
        // Because corpse is at_rest + has_contacts (overlapping=true), damage_handle_area_effect
        // lifts original_center.z by 0.75 * half_z = 0.75 * 0.11 = 0.0825 -> positive Z direction!
        let (aoe, imp, cmd) = eval_area_effect(
            &corpse,
            [-1.0, 0.0, 0.08],
            [0.0; 3],
            0.0,
            0.0,
            0.5,
            1.75,
            0.0,
            0,
            2.25,
            1.2,
            133152,
            Some([-0.35, 0.0, 0.08]),
            4620296,
            4,
            300,
            &mut seed,
        )
        .unwrap();
        assert_eq!(aoe.discarded, 0);
        assert_eq!(aoe.overlapping, 1);
        assert!(aoe.direction[0] > 0.99);
        assert!(aoe.direction[2] > 0.08, "expected upward lift, got {:?}", aoe.direction);
        assert_eq!(imp.applied, 1);
        assert_eq!(imp.woke_bodies, 1);
        assert_eq!(imp.activated_body_count, 10);
        assert!((imp.linear_accel[0].hypot(imp.linear_accel[2]) - 2.7).abs() < 1e-4);
        assert!(cmd.is_some());

        // Outside outer radius (1.75): must be discarded and NOT wake corpse
        let out = eval_area_effect(
            &corpse,
            [-3.5, 0.0, 0.08],
            [0.0; 3],
            0.0,
            0.0,
            0.5,
            1.75,
            0.0,
            0,
            2.25,
            1.2,
            133152,
            Some([-0.35, 0.0, 0.08]),
            4620296,
            4,
            301,
            &mut seed,
        );
        assert!(out.is_none());
    }

    #[test]
    fn melee_5x5_fan_matches_guardian_bounds_and_priority() {
        // AR melee pyramid from sandbox_data.json: [0.34906584, 0.17453292], depth 0.6
        let bounds = melee_bounds_from_tag([0.34906584, 0.17453292], 0.6);
        assert!((bounds[0] - 0.21838214).abs() < 1e-5);
        assert!((bounds[1] - 0.10579619).abs() < 1e-5);
        assert!((bounds[2] - 0.6).abs() < 1e-6);

        // Off-center enemy corpse (object_type=0, team=1) hit on outer ray,
        // while a non-biped crate (object_type=10) is hit on center ray:
        // biped MUST beat non-biped per unit_cause_player_melee_attack!
        let res = eval_melee_fan(
            [0.0, 0.0, 0.62],
            [1.0, 0.0, 0.0],
            bounds,
            0,
            false,
            |_start, vec| {
                if vec[1].abs() < 1e-4 && vec[2].abs() < 1e-4 {
                    Some(MeleeRayHit {
                        hit_type: 4,
                        object_type: 10, // crate
                        object_index: 50,
                        parent_object_index: -1,
                        team: -1,
                        fraction: 0.4,
                        point: [0.24, 0.0, 0.62],
                        normal: [-1.0, 0.0, 0.0],
                        ..Default::default()
                    })
                } else if vec[2] > 0.15 && vec[1].abs() < 1e-4 {
                    Some(MeleeRayHit {
                        hit_type: 4,
                        object_type: 0, // dead biped
                        object_index: 7,
                        parent_object_index: -1,
                        team: 1,
                        fraction: 0.7,
                        point: [0.42, 0.0, 0.77],
                        normal: [-1.0, 0.0, 0.0],
                        ..Default::default()
                    })
                } else {
                    None
                }
            },
        );
        assert_eq!(res.rays_tested, 25);
        assert_eq!(res.hit, 1);
        assert_eq!(res.target_index, 7);
        assert_eq!(res.target_type, 0);
    }

    #[test]
    fn crouch_contact_wakes_settled_corpse_within_0_4_wu_and_ignores_far() {
        let corpse = sleeping_spartan();
        // Standing (0.725) -> crouching (0.5), crouch_delta = +1/6 per tick (0.2s transition)
        // velocity = (0.725 - 0.5) * 30 * (1/6) = 1.125 wu/s
        // acceleration.z = 0.3 * -1.125 = -0.3375 wu/s
        let (res, cmd) = eval_crouch_contact(
            [0.10, 0.0, 0.0],
            0.725,
            0.5,
            1.0 / 6.0,
            true,
            false,
            false,
            true,
            &[corpse],
        );
        assert_eq!(res.applied, 1);
        assert_eq!(res.woke_relaxation, 1);
        assert_eq!(res.corpse_id, 7);
        // offset clamped to 0.02 along body_marker_up = (1,0,0)
        assert!((res.point[0] - 0.02).abs() < 1e-5);
        assert!((res.acceleration[2] - (-0.3375)).abs() < 1e-4);
        assert!(cmd.is_some());

        // Outside search_radius = 0.4 wu: must NOT apply or wake
        let (far, far_cmd) = eval_crouch_contact(
            [0.5, 0.0, 0.0],
            0.725,
            0.5,
            1.0 / 6.0,
            true,
            false,
            false,
            true,
            &[corpse],
        );
        assert_eq!(far.applied, 0);
        assert_eq!(far.woke_relaxation, 0);
        assert!(far_cmd.is_none());

        // Airborne player: must NOT apply
        let (air, _) = eval_crouch_contact(
            [0.05, 0.0, 0.0],
            0.725,
            0.5,
            1.0 / 6.0,
            true,
            true,
            false,
            true,
            &[corpse],
        );
        assert_eq!(air.applied, 0);
    }
}
