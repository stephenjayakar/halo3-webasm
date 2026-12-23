//! Halo 3 multiplayer spawn chooser and objective respawn influences.
//!
//! Calls the compiled decompilation routines in `native/match_spawns.cpp.in`:
//! - `source/game/game_engine_spawning.cpp`
//! - `source/game/game_engine_spawn_influencer.cpp`
//! - `source/game/game_engine_{default,ctf,assault,oddball,territories,infection}.cpp`
//! - `source/game/game_engine_team.cpp`

use core::ffi::c_void;

use crate::bvh::CollisionMesh;
use crate::data::GuardianMeta;
use crate::math::Vec3;
use crate::objectives::Frame;

const KIND_SPAWN_POINT: i32 = 12;
const KIND_RESPAWN_ZONE: i32 = 13;

#[repr(C)]
struct SpawnObjectInput {
    source_index: i32,
    kind: i32,
    team: i32,
    flags: i32,
    shape: i32,
    pos: [f32; 3],
    forward: [f32; 3],
    up: [f32; 3],
    width: f32,
    length: f32,
    positive_height: f32,
    negative_height: f32,
    weight: [f32; 3],
}

type ObstructFn = extern "C" fn(*const c_void, *const f32, f32, f32) -> i32;

extern "C" {
    fn h3_match_spawn_choose(
        frame: *const Frame,
        objects: *const SpawnObjectInput,
        object_count: i32,
        scenario_override: i32,
        player_index: i32,
        initial: i32,
        seed: *mut u32,
        obstruct_cb: ObstructFn,
        obstruct_ctx: *const c_void,
    ) -> i32;
}

struct ObstructCtx<'a> {
    world: &'a CollisionMesh,
    frame: &'a Frame,
    player: usize,
    scratch: Vec<u32>,
}

#[inline]
fn vertical_capsules_overlap(a_feet: Vec3, b_feet: Vec3, radius: f32, height: f32) -> bool {
    let dx = a_feet.x - b_feet.x;
    let dy = a_feet.y - b_feet.y;
    let sum_r = radius + radius;
    let horz_sq = dx * dx + dy * dy;
    if horz_sq >= sum_r * sum_r {
        return false;
    }
    let seg_top = (height - 2.0 * radius).max(0.0);
    let a0 = a_feet.z + radius;
    let a1 = a0 + seg_top;
    let b0 = b_feet.z + radius;
    let b1 = b0 + seg_top;
    let dz = if a1 < b0 {
        b0 - a1
    } else if b1 < a0 {
        a0 - b1
    } else {
        0.0
    };
    horz_sq + dz * dz < sum_r * sum_r
}

extern "C" fn check_obstructed(ctx: *const c_void, pos: *const f32, radius: f32, height: f32) -> i32 {
    let ctx = unsafe { &mut *(ctx as *mut ObstructCtx<'_>) };
    let loc = unsafe { Vec3::new(*pos, *pos.add(1), *pos.add(2)) };

    let count = (ctx.frame.player_count.max(0) as usize).min(ctx.frame.players.len());
    for i in 0..count {
        if i == ctx.player {
            continue;
        }
        let p = &ctx.frame.players[i];
        if p.alive != 0 && vertical_capsules_overlap(loc, p.pos, radius, height) {
            return 1;
        }
    }

    if ctx.world.overlaps_capsule(loc, radius, height, &mut ctx.scratch) {
        return 1;
    }
    0
}

fn scenario_override_id(meta: &GuardianMeta) -> i32 {
    match (meta.map.as_str(), meta.scenario.as_str()) {
        ("construct", _) | (_, "construct") => 1,
        ("epitaph", _)
        | (_, "salvation")
        | ("guardian", _)
        | (_, "guardian")
        | ("isolation", _)
        | (_, "isolation")
        | ("snowbound", _)
        | (_, "snowbound") => 2,
        ("high_ground", _) | (_, "deadlock") | ("narrows", _) | (_, "chill") => 3,
        ("the_pit", _) | (_, "cyberdyne") => 4,
        _ => 0,
    }
}

pub fn choose(
    meta: &GuardianMeta,
    world: &CollisionMesh,
    frame: &Frame,
    symmetric: bool,
    player: usize,
    initial: bool,
    seed: &mut u32,
) -> Option<usize> {
    let count = (frame.player_count.max(0) as usize).min(frame.players.len());
    if player >= count {
        return None;
    }

    let mut objects = Vec::with_capacity(meta.multiplayer_objects.len());
    for (idx, p) in meta.multiplayer_objects.iter().enumerate() {
        if p.kind != KIND_SPAWN_POINT && p.kind != KIND_RESPAWN_ZONE {
            continue;
        }
        let Some(zone) = p.resolve(frame.engine, symmetric) else {
            continue;
        };
        objects.push(SpawnObjectInput {
            source_index: idx as i32,
            kind: p.kind,
            team: p.team,
            flags: p.flags,
            shape: zone.shape,
            pos: [p.pos.x, p.pos.y, p.pos.z],
            forward: [p.forward.x, p.forward.y, p.forward.z],
            up: [p.up.x, p.up.y, p.up.z],
            width: zone.width,
            length: zone.length,
            positive_height: zone.positive_height,
            negative_height: zone.negative_height,
            weight: p.weight,
        });
    }

    if objects.is_empty() {
        return None;
    }

    let mut ctx = ObstructCtx {
        world,
        frame,
        player,
        scratch: Vec::with_capacity(64),
    };

    let selected = unsafe {
        h3_match_spawn_choose(
            frame as *const Frame,
            objects.as_ptr(),
            objects.len() as i32,
            scenario_override_id(meta),
            player as i32,
            if initial { 1 } else { 0 },
            seed as *mut u32,
            check_obstructed,
            (&mut ctx as *mut ObstructCtx<'_>).cast::<c_void>(),
        )
    };

    if selected < 0 {
        None
    } else {
        let idx = selected as usize;
        (idx < meta.multiplayer_objects.len()).then_some(idx)
    }
}
