//! Guardian walkable NavGraph and Halo 3 §7 deterministic bot AI.

use crate::bvh::CollisionMesh;
use crate::clock::DT;
use crate::damage::wrap_angle;
use crate::data::GuardianMeta;
use crate::math::{dir_to_yaw_pitch, yaw_pitch_to_dir, Rng, Vec3};
use crate::physics::{
    step_biped_physics, BipedBody, CompiledLift, PlayerInput, BTN_CROUCH, BTN_EQUIP,
    BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_JUMP, BTN_MELEE, BTN_RELOAD, BTN_SWITCH_WEAPON, BTN_ZOOM,
    STEP_HEIGHT,
};
use crate::sandbox::{BipedConfig, CompiledSandbox, WeaponDef};
use crate::weapons::WeaponInstance;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

const BOT_BTN_PICKUP: u32 = 1 << 12;

/// Bot difficulty levels (`0=Easy .. 4=Mythic`), defaulting to `Normal` (`1`).
pub const BOT_DIFFICULTY_EASY: i32 = 0;
pub const BOT_DIFFICULTY_NORMAL: i32 = 1;
pub const BOT_DIFFICULTY_HEROIC: i32 = 2;
pub const BOT_DIFFICULTY_LEGENDARY: i32 = 3;
pub const BOT_DIFFICULTY_MYTHIC: i32 = 4;

pub const BOT_DIFFICULTY_NAMES: [&str; 5] = [
    "Easy",
    "Normal",
    "Heroic",
    "Legendary",
    "Mythic",
];

#[inline]
pub fn normalize_bot_difficulty(level: i32) -> i32 {
    if (BOT_DIFFICULTY_EASY..=BOT_DIFFICULTY_MYTHIC).contains(&level) {
        level
    } else {
        BOT_DIFFICULTY_NORMAL
    }
}

#[inline]
pub fn bot_difficulty_name(level: i32) -> &'static str {
    let norm = normalize_bot_difficulty(level);
    BOT_DIFFICULTY_NAMES[norm as usize]
}

/// Returns `[reaction_s, speed_rad_s, accel_rad_s2, error_rad]` from `port/sdk/bots/aim.h::skill`.
pub fn bot_skill_profile(level: i32) -> [f32; 4] {
    let mut out = [0.0_f32; 4];
    unsafe { h3_bot_skill(level, out.as_mut_ptr()) };
    out
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct OpponentPod {
    range: f32,
    shields: f32,
    visible: i32,
    hit_by_us: i32,
    attacking_us: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct InfantryAimIn {
    difficulty: i32,
    aiming_at_enemy: i32,
    precision: i32,
    weapon_kind: i32,
    damage_cue_active: i32,
    range: f32,
    lead: f32,
    dt: f32,
    eye: Vec3,
    target: Vec3,
    velocity: Vec3,
    fallback_yaw: f32,
    fallback_pitch: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct InfantryAimState {
    yaw: f32,
    pitch: f32,
    yaw_rate: f32,
    pitch_rate: f32,
    noise_yaw: f32,
    noise_pitch: f32,
    rng: u32,
    on_target: i32,
}

const _: () = {
    assert!(std::mem::size_of::<OpponentPod>() == 20);
    assert!(std::mem::size_of::<InfantryAimIn>() == 76);
    assert!(std::mem::size_of::<InfantryAimState>() == 32);
};

unsafe extern "C" {
    fn h3_bot_camo(start:i32, duration:f32, tick:i32, dt:f32, trigger:f32, stun:i32, range:f32) -> bool;
    fn h3_bot_skill(level: i32, out4: *mut f32);
    fn h3_bot_react_ticks(difficulty: i32, already_hunting: i32, dt: f32) -> i32;
    fn h3_bot_choose_opponent(
        opponents: *const OpponentPod,
        count: i32,
        current: i32,
        engaged: f32,
        unseen: f32,
        difficulty: i32,
    ) -> i32;
    fn h3_bot_smooth_target_velocity(difficulty: i32, measured: &Vec3, smoothed: &mut Vec3);
    fn h3_bot_aim_step(input: &InfantryAimIn, state: &mut InfantryAimState);
    fn h3_bot_trigger_cadence(
        weapon_kind: i32,
        reporting_type: i32,
        range: f32,
        rrr: f32,
        difficulty: i32,
        out_hold: &mut i32,
        out_gap: &mut i32,
    );
    fn h3_bot_duel_crouch(
        difficulty: i32,
        fight: i32,
        precision: i32,
        my_shields: f32,
        range: f32,
        tick: i32,
        slot: i32,
        crouch_until: &mut i32,
        next_dip: &mut i32,
        rng: &mut u32,
        dt: f32,
    ) -> i32;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NavEdgeKind {
    Walk,
    Jump,
    Drop,
    Lift,
}

#[derive(Clone, Copy, Debug)]
pub struct NavEdge {
    pub to: u16,
    pub cost: f32,
    pub kind: NavEdgeKind,
}

#[derive(Clone, Debug)]
pub struct NavNode {
    pub pos: Vec3,
    pub edges: Vec<NavEdge>,
}

#[derive(Clone, Debug)]
pub struct NavGraph {
    pub nodes: Vec<NavNode>,
    cell_size: f32,
    xy_buckets: HashMap<(i32, i32), Vec<u16>>,
}

impl NavGraph {
    /// port/sdk/bots/navigation.cc builds a union over every snapped
    /// multiplayer spawn. This includes respawn-only decks and islands with
    /// a one-way exit. The packed graph contains no synthetic reverse edges.
    fn spawn_reachability(nodes: &[NavNode], markers: &[Vec3]) -> Vec<u8> {
        extern "C" {
            fn h3_nav_spawn_mask(
                positions: *const Vec3, count: u32,
                offsets: *const u32, edges: *const u16,
                markers: *const Vec3, nmarkers: u32,
                search: *mut u32, visited: *mut u8, mask: *mut u8,
            );
        }
        let n = nodes.len();
        let mut offsets = Vec::with_capacity(n + 1);
        let mut edges = Vec::new();
        let mut positions = Vec::with_capacity(n);
        for node in nodes {
            positions.push(node.pos);
            offsets.push(edges.len() as u32);
            edges.extend(node.edges.iter().map(|edge| edge.to));
        }
        offsets.push(edges.len() as u32);
        let mut search = vec![0; n + markers.len()];
        let mut visited = vec![0; n];
        let mut mask = vec![0; n];
        // SAFETY: Edges point into nodes and are stored in CSR order.
        // Each polygon can be pushed only once per traversal. At most one
        // unique reference per marker is stored after the traversal stack.
        assert!(edges.iter().all(|&to| usize::from(to) < n));
        unsafe {
            h3_nav_spawn_mask(
                positions.as_ptr(), n as u32, offsets.as_ptr(), edges.as_ptr(),
                markers.as_ptr(), markers.len() as u32, search.as_mut_ptr(),
                visited.as_mut_ptr(), mask.as_mut_ptr(),
            );
        }
        mask
    }


    /// Builds a walkable navigation graph adapted to the actual player capsule (`BipedConfig`).
    ///
    /// Source references:
    /// - `port/app/features/mp_bots.cpp` `WalkTerrain::body_clear` (lines 2706-2718) & `WalkTerrain::walk` (lines 2720-2750)
    /// - `port/sdk/navmesh/query.cpp` `Query::Query` wall-proximity awareness & `Closest::process` (lines 15-128)
    ///
    /// Adapter limitation: `halo3-web` has raw H3C1 triangle-soup `CollisionMesh` without Halo 3's
    /// baked BSP `pathfinding_data` sectors or Recast `.nav` polygons, so walkability and corridor
    /// clearance are verified directly against `CollisionMesh::resolve_capsule` and `raycast`.
    pub fn build(
        world: &CollisionMesh,
        meta: &GuardianMeta,
        lifts: &[CompiledLift],
        cfg: &BipedConfig,
    ) -> Self {
        let mut raw_nodes: Vec<Vec3> = Vec::new();
        let mut dedup_grid: HashMap<(i32, i32, i32), Vec<usize>> = HashMap::new();

        // Derive sampling bounds and density from map metadata so both compact arenas (Guardian)
        // and large outdoor maps (Valhalla) receive full walkable coverage.
        let mut seed_min = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
        let mut seed_max = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
        for p in meta
            .spawns
            .iter()
            .map(|s| s.position)
            .chain(meta.weapons.iter().map(|w| w.position))
            .chain(meta.equipment.iter().map(|e| e.position))
            .chain(lifts.iter().map(|l| l.position))
        {
            seed_min.x = seed_min.x.min(p.x);
            seed_min.y = seed_min.y.min(p.y);
            seed_min.z = seed_min.z.min(p.z);
            seed_max.x = seed_max.x.max(p.x);
            seed_max.y = seed_max.y.max(p.y);
            seed_max.z = seed_max.z.max(p.z);
        }
        let [bmin, bmax] = meta.bounds;
        let gx_min = (seed_min.x - 3.5).max(bmin.x);
        let gx_max = (seed_max.x + 3.5).min(bmax.x);
        let gy_min = (seed_min.y - 3.5).max(bmin.y);
        let gy_max = (seed_max.y + 3.5).min(bmax.y);
        let area = (gx_max - gx_min).max(1.0) * (gy_max - gy_min).max(1.0);
        let (step, dedup_r, cell_size) = if area <= 2600.0 {
            (1.25_f32, 0.80_f32, 2.5_f32)
        } else {
            (2.35_f32, 1.35_f32, 3.8_f32)
        };
        let dedup_r_sq = dedup_r * dedup_r;
        let capsule_margin = 0.025_f32;

        let try_add_candidate = |pos: Vec3,
                                 raw_nodes: &mut Vec<Vec3>,
                                 dedup_grid: &mut HashMap<(i32, i32, i32), Vec<usize>>| {
            let probe = Vec3::new(pos.x, pos.y, pos.z + 0.30);
            let Some(hit) = world.raycast(probe, Vec3::new(0.0, 0.0, -1.0), 1.6) else {
                return;
            };
            if hit.pos.z <= meta.kill_drop_top_z + 0.5 || hit.normal.z < cfg.max_slope_cos {
                return;
            }
            let mut floor_pos = hit.pos;
            // Headroom clearance check.
            if world
                .raycast(
                    floor_pos + Vec3::new(0.0, 0.0, 0.05),
                    Vec3::UP,
                    cfg.standing_height + 0.05,
                )
                .is_some()
            {
                return;
            }
            // Verify the actual player capsule fits at this node; nudge slightly out of wall contact
            // onto supported walkable floor, or reject pinched corners.
            let rest = world.resolve_capsule(
                floor_pos + Vec3::new(0.0, 0.0, 0.02),
                Vec3::ZERO,
                cfg.radius + capsule_margin,
                cfg.standing_height,
                cfg.max_slope_cos,
                0.0,
            );
            if rest.hit_ceiling {
                return;
            }
            let push_xy = (rest.feet - floor_pos).xy_len();
            if rest.hit_wall || push_xy > 0.01 {
                if push_xy > 0.42 {
                    return;
                }
                let Some(snapped_hit) = world.raycast(
                    Vec3::new(rest.feet.x, rest.feet.y, rest.feet.z + 0.25),
                    Vec3::new(0.0, 0.0, -1.0),
                    0.85,
                ) else {
                    return;
                };
                if snapped_hit.pos.z <= meta.kill_drop_top_z + 0.5
                    || snapped_hit.normal.z < cfg.max_slope_cos
                    || (snapped_hit.pos.z - floor_pos.z).abs() > 0.35
                {
                    return;
                }
                if world
                    .raycast(
                        snapped_hit.pos + Vec3::new(0.0, 0.0, 0.05),
                        Vec3::UP,
                        cfg.standing_height + 0.05,
                    )
                    .is_some()
                {
                    return;
                }
                let recheck = world.resolve_capsule(
                    snapped_hit.pos + Vec3::new(0.0, 0.0, 0.02),
                    Vec3::ZERO,
                    cfg.radius,
                    cfg.standing_height,
                    cfg.max_slope_cos,
                    0.0,
                );
                if recheck.hit_ceiling || (recheck.feet - snapped_hit.pos).xy_len() > 0.03 {
                    return;
                }
                floor_pos = snapped_hit.pos;
            }
            let cx = (floor_pos.x / dedup_r).floor() as i32;
            let cy = (floor_pos.y / dedup_r).floor() as i32;
            let cz = (floor_pos.z / dedup_r).floor() as i32;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    for dz in -1..=1 {
                        if let Some(list) = dedup_grid.get(&(cx + dx, cy + dy, cz + dz)) {
                            for &idx in list {
                                if raw_nodes[idx].dist_sq(floor_pos) < dedup_r_sq {
                                    return;
                                }
                            }
                        }
                    }
                }
            }
            let idx = raw_nodes.len();
            raw_nodes.push(floor_pos);
            dedup_grid.entry((cx, cy, cz)).or_default().push(idx);
        };

        // 1. Seed from spawns, weapons, equipment, and lifts.
        for sp in &meta.spawns {
            try_add_candidate(sp.position, &mut raw_nodes, &mut dedup_grid);
        }
        for w in &meta.weapons {
            try_add_candidate(w.position, &mut raw_nodes, &mut dedup_grid);
        }
        for e in &meta.equipment {
            try_add_candidate(e.position, &mut raw_nodes, &mut dedup_grid);
        }
        for l in lifts {
            try_add_candidate(l.position, &mut raw_nodes, &mut dedup_grid);
            for f in &l.fields {
                if !f.vehicles {
                    try_add_candidate(f.center, &mut raw_nodes, &mut dedup_grid);
                }
            }
        }

        // 2. Multi-layer XY grid across stacked floors.
        let mut z_ceilings: [f32; 7] = [0.0; 7];
        let z_count = if area <= 2600.0 && bmin.x < -10.0 && bmax.z > 25.0 {
            z_ceilings[..6].copy_from_slice(&[26.0, 23.0, 20.5, 19.2, 18.0, 16.8]);
            6
        } else {
            let z_lo = (seed_min.z + 1.4).max(meta.kill_drop_top_z + 1.5);
            let z_hi = (seed_max.z + 3.5).min(bmax.z);
            let layers = if z_hi - z_lo > 8.0 { 6 } else { 4 };
            for k in 0..layers {
                let frac = if layers > 1 {
                    k as f32 / (layers - 1) as f32
                } else {
                    0.0
                };
                z_ceilings[k] = z_hi - frac * (z_hi - z_lo);
            }
            layers
        };
        let ray_down_len = if area <= 2600.0 { 9.0 } else { 12.0 };
        let mut x = gx_min;
        while x <= gx_max {
            let mut y = gy_min;
            while y <= gy_max {
                for &zc in &z_ceilings[..z_count] {
                    if let Some(hit) = world.raycast(
                        Vec3::new(x, y, zc),
                        Vec3::new(0.0, 0.0, -1.0),
                        ray_down_len,
                    ) {
                        if hit.pos.z > meta.kill_drop_top_z + 0.5
                            && hit.normal.z >= cfg.max_slope_cos
                        {
                            try_add_candidate(hit.pos, &mut raw_nodes, &mut dedup_grid);
                        }
                    }
                }
                y += step;
            }
            x += step;
        }

        // Build spatial XY grid for neighbor connections.
        let mut raw_xy: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
        for (i, p) in raw_nodes.iter().enumerate() {
            let cx = (p.x / cell_size).floor() as i32;
            let cy = (p.y / cell_size).floor() as i32;
            raw_xy.entry((cx, cy)).or_default().push(i);
        }

        let mut nodes: Vec<NavNode> = raw_nodes
            .iter()
            .map(|&pos| NavNode {
                pos,
                edges: Vec::new(),
            })
            .collect();

        // 3. Connect Walk, Jump, and Drop edges using actual player capsule clearance.
        let max_edge_hdist = cell_size;
        for i in 0..nodes.len() {
            let p = nodes[i].pos;
            let cx = (p.x / cell_size).floor() as i32;
            let cy = (p.y / cell_size).floor() as i32;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(bucket) = raw_xy.get(&(cx + dx, cy + dy)) else {
                        continue;
                    };
                    for &j in bucket {
                        if i == j {
                            continue;
                        }
                        let q = nodes[j].pos;
                        let hdist = ((q.x - p.x).powi(2) + (q.y - p.y).powi(2)).sqrt();
                        if hdist > max_edge_hdist || hdist < 0.05 {
                            continue;
                        }
                        let dz = q.z - p.z;
                        let walk_dz_max = (hdist * 0.85).max(0.55);
                        if dz.abs() <= walk_dz_max {
                            if let Some(wall_pen) =
                                walk_edge_clear(world, p, q, meta.kill_drop_top_z, cfg)
                            {
                                nodes[i].edges.push(NavEdge {
                                    to: j as u16,
                                    cost: p.dist(q) + wall_pen,
                                    kind: NavEdgeKind::Walk,
                                });
                            }
                        } else if dz > walk_dz_max && dz <= 1.15 && hdist <= 2.3 {
                            if body_ray_clear(
                                world,
                                p + Vec3::new(0.0, 0.0, cfg.standing_height + 0.1),
                                q + Vec3::new(0.0, 0.0, 0.45),
                                cfg.radius * 0.75,
                            ) {
                                nodes[i].edges.push(NavEdge {
                                    to: j as u16,
                                    cost: p.dist(q) * 1.35,
                                    kind: NavEdgeKind::Jump,
                                });
                            }
                        } else if dz < -walk_dz_max && dz >= -3.6 {
                            if body_ray_clear(
                                world,
                                p + Vec3::new(0.0, 0.0, 0.5),
                                q + Vec3::new(0.0, 0.0, 0.5),
                                cfg.radius * 0.75,
                            ) {
                                nodes[i].edges.push(NavEdge {
                                    to: j as u16,
                                    cost: p.dist(q) * 1.15,
                                    kind: NavEdgeKind::Drop,
                                });
                            }
                        }
                    }
                }
            }
        }

        // 4. Add Lift edges by simulating a short biped launch arc from each lift.
        for lift in lifts {
            // navigation.cc consumes lift links from an external .nav.
            // Derive the endpoints for our collision packs from the bottom
            // contact volume and the exit marker. A zero-force trigger at
            // the entrance is required for a continuation-only field.
            let fields = lift.fields.iter().filter(|f| !f.vehicles);
            let Some(entry) = fields.clone().min_by(|a,b| a.center.z.total_cmp(&b.center.z)) else {
                continue;
            };
            let Some(exit) = fields
                .filter(|f| f.direction_acc > 0.0 && f.direction_max_vel > 0.0)
                .max_by(|a,b| a.center.z.total_cmp(&b.center.z))
            else {
                continue;
            };
            let mut start_pos = Vec3::new(entry.center.x, entry.center.y, lift.position.z);
            if let Some((z,_)) = world.ground_height_below(entry.center, entry.center.z - lift.position.z + cfg.standing_height) {
                start_pos.z = start_pos.z.max(z);
            }
            // Project the whole character, not just its center line. The
            // Valhalla launch plates are steeply banked against the road.
            start_pos = world.resolve_capsule(start_pos + Vec3::UP * 0.02, Vec3::ZERO, cfg.radius,
                cfg.standing_height, cfg.max_slope_cos, 0.).feet;
            let launch_dir = exit.direction;
            let launch_yaw = launch_dir.y.atan2(launch_dir.x);

            let mut lbody = BipedBody::new(start_pos, launch_yaw);
            lbody.grounded = false;
            let input = PlayerInput {
                move_fwd: 1.0,
                yaw: launch_yaw,
                ..Default::default()
            };
            let mut landing: Option<Vec3> = None;
            let mut launched = false;
            for tick in 0..180 {
                let event = step_biped_physics(
                    &mut lbody,
                    &input,
                    cfg,
                    world,
                    lifts,
                    &[],
                    Some(meta.kill_drop_top_z),
                    0.0,
                    0.0,
                    None,
                );
                launched |= event.entered_lift;
                if event.hit_kill_z { break; }
                if launched && tick > 10 && lbody.grounded && lbody.pos.z > meta.kill_drop_top_z + 0.5 {
                    landing = Some(lbody.pos);
                    break;
                }
            }

            if let Some(land_pos) = landing {
                // Snap landing position to nearest node (or add landing node if none close).
                let mut best_land: Option<(usize, f32)> = None;
                let land_snap_r = cell_size.max(2.5);
                for (idx, n) in nodes.iter().enumerate() {
                    let d = n.pos.dist(land_pos);
                    if d <= land_snap_r && best_land.map_or(true, |(_, bd)| d < bd) {
                        best_land = Some((idx, d));
                    }
                }
                let land_idx = if let Some((idx, _)) = best_land {
                    idx
                } else {
                    let idx = nodes.len();
                    nodes.push(NavNode {
                        pos: land_pos,
                        edges: Vec::new(),
                    });
                    // Link freshly added lift landing node to nearby walkable nodes.
                    for other in 0..idx {
                        let q = nodes[other].pos;
                        let hd = ((q.x - land_pos.x).powi(2) + (q.y - land_pos.y).powi(2)).sqrt();
                        if hd <= max_edge_hdist * 1.25 && (q.z - land_pos.z).abs() <= (hd * 0.85).max(0.55) {
                            if let Some(pen) = walk_edge_clear(world, land_pos, q, meta.kill_drop_top_z, cfg) {
                                nodes[idx].edges.push(NavEdge {
                                    to: other as u16,
                                    cost: land_pos.dist(q) + pen,
                                    kind: NavEdgeKind::Walk,
                                });
                            }
                        }
                    }
                    idx
                };

                // The departure polygon for a lift link must touch its
                // entrance. A nearby node across a wall or on another floor
                // cannot reach this landing just by standing on the node.
                let mut connected = false;
                for (i,node) in nodes.iter_mut().enumerate() {
                    if i == land_idx {continue}
                    if entry.intersects(crate::map_phantom::Capsule {
                        a: node.pos + Vec3::UP * cfg.radius,
                        b: node.pos + Vec3::UP * (cfg.standing_height-cfg.radius),
                        radius: cfg.radius,
                    }) {
                        connected = true;
                        node.edges.push(NavEdge {
                            to: land_idx as u16,
                            cost: 2.2,
                            kind: NavEdgeKind::Lift,
                        });
                    }
                }
                if !connected {
                    // Small triggers can be entirely inside a grid cell.
                    // Keep a separate start point on the actual launch pad
                    // and require a clear approach to it.
                    let clearance = world.resolve_capsule(start_pos + Vec3::UP * 0.02,
                        Vec3::ZERO, cfg.radius, cfg.standing_height, cfg.max_slope_cos, 0.);
                    if clearance.hit_ceiling || (clearance.feet - start_pos).xy_len() > 0.03 {
                        continue;
                    }
                    let from = nodes.len();
                    let mut incoming = 0;
                    for node in &mut nodes {
                        let delta = node.pos - start_pos;
                        if delta.xy_len() > max_edge_hdist || delta.z.abs() > (delta.xy_len()*0.85).max(0.55) {continue}
                        if let Some(pen) = walk_edge_clear(world, node.pos, start_pos, meta.kill_drop_top_z, cfg) {
                            node.edges.push(NavEdge {to: from as u16, cost: node.pos.dist(start_pos)+pen, kind: NavEdgeKind::Walk});
                            incoming+=1;
                        }
                    }
                    if incoming > 0 {
                        nodes.push(NavNode {pos:start_pos,edges:vec![NavEdge {
                            to:land_idx as u16,cost:2.2,kind:NavEdgeKind::Lift,
                        }]});
                    }
                }
            }
        }

        // 5. PC navigation.cc keeps every component reachable from a spawn.
        let markers: Vec<_> = meta.spawns.iter().map(|sp| sp.position).collect();
        let reachable = Self::spawn_reachability(&nodes, &markers);

        let mut remap = vec![u16::MAX; nodes.len()];
        let mut kept_nodes = Vec::new();
        for (i, keep) in reachable.iter().enumerate() {
            if *keep != 0 {
                remap[i] = kept_nodes.len() as u16;
                kept_nodes.push(nodes[i].clone());
            }
        }
        for n in &mut kept_nodes {
            n.edges.retain_mut(|e| {
                let new_to = remap[usize::from(e.to)];
                if new_to == u16::MAX {
                    false
                } else {
                    e.to = new_to;
                    true
                }
            });
            n.edges.sort_by_key(|e| e.to);
        }

        let mut xy_buckets: HashMap<(i32, i32), Vec<u16>> = HashMap::new();
        for (i, n) in kept_nodes.iter().enumerate() {
            let cx = (n.pos.x / cell_size).floor() as i32;
            let cy = (n.pos.y / cell_size).floor() as i32;
            xy_buckets.entry((cx, cy)).or_default().push(i as u16);
        }

        Self {
            nodes: kept_nodes,
            cell_size,
            xy_buckets,
        }
    }

    pub fn nearest_node(&self, pos: Vec3) -> Option<u16> {
        if self.nodes.is_empty() {
            return None;
        }
        let cx = (pos.x / self.cell_size).floor() as i32;
        let cy = (pos.y / self.cell_size).floor() as i32;
        let mut best: Option<(u16, f32)> = None;
        for r in 0..=2_i32 {
            for dx in -r..=r {
                for dy in -r..=r {
                    if r > 0 && dx.abs() < r && dy.abs() < r {
                        continue;
                    }
                    if let Some(bucket) = self.xy_buckets.get(&(cx + dx, cy + dy)) {
                        for &idx in bucket {
                            let n = &self.nodes[usize::from(idx)];
                            let dz = n.pos.z - pos.z;
                            // Discourage snapping upward through ceilings (`port/sdk/navmesh/query.cpp:40-43`).
                            let mut dz_pen = dz.abs() * 1.4;
                            if dz > 0.35 {
                                dz_pen += (dz - 0.35) * 3.5;
                            }
                            let score = n.pos.dist(pos) + dz_pen;
                            if best.map_or(true, |(_, bs)| score < bs) {
                                best = Some((idx, score));
                            }
                        }
                    }
                }
            }
            if best.is_some() {
                break;
            }
        }
        if best.is_some() {
            return best.map(|(i, _)| i);
        }
        self.nodes
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| a.pos.dist_sq(pos).total_cmp(&b.pos.dist_sq(pos)))
            .map(|(i, _)| i as u16)
    }

    /// Wall-aware nearest node query so a bot does not snap through a wall onto an unreachable side.
    fn nearest_clear_node(
        &self,
        pos: Vec3,
        world: &CollisionMesh,
        cfg: &BipedConfig,
    ) -> Option<u16> {
        if self.nodes.is_empty() {
            return None;
        }
        let cx = (pos.x / self.cell_size).floor() as i32;
        let cy = (pos.y / self.cell_size).floor() as i32;
        let mut best_clear: Option<(u16, f32)> = None;
        let chest_from = pos + Vec3::new(0.0, 0.0, 0.45);
        for r in 0..=2_i32 {
            for dx in -r..=r {
                for dy in -r..=r {
                    if r > 0 && dx.abs() < r && dy.abs() < r {
                        continue;
                    }
                    if let Some(bucket) = self.xy_buckets.get(&(cx + dx, cy + dy)) {
                        for &idx in bucket {
                            let n = &self.nodes[usize::from(idx)];
                            let dz = n.pos.z - pos.z;
                            let mut dz_pen = dz.abs() * 1.4;
                            if dz > 0.35 {
                                dz_pen += (dz - 0.35) * 3.5;
                            }
                            let score = n.pos.dist(pos) + dz_pen;
                            if best_clear.is_some_and(|(_, bs)| score >= bs) {
                                continue;
                            }
                            if !world.has_los(chest_from, n.pos + Vec3::new(0.0, 0.0, 0.45)) {
                                continue;
                            }
                            let d = n.pos - pos;
                            if d.xy_len() > 0.10 {
                                let step = d.normalize_or_zero() * d.xy_len().min(1.2);
                                let probe = world.resolve_capsule(
                                    pos + Vec3::new(0.0, 0.0, 0.02),
                                    Vec3::new(step.x, step.y, d.z.clamp(-0.6, 0.6)),
                                    cfg.radius,
                                    cfg.standing_height,
                                    cfg.max_slope_cos,
                                    STEP_HEIGHT,
                                );
                                if probe.hit_wall && (probe.feet - pos).xy_len() < step.xy_len() * 0.65 {
                                    continue;
                                }
                            }
                            best_clear = Some((idx, score));
                        }
                    }
                }
            }
            if best_clear.is_some() {
                break;
            }
        }
        best_clear.map(|(i, _)| i).or_else(|| self.nearest_node(pos))
    }

    /// Bounded A* path search.
    pub fn find_path(&self, start: u16, goal: u16, out: &mut Vec<u16>) -> bool {
        self.find_path_avoiding(start, goal, &[], 0, out)
    }

    // Vehicle paths cannot traverse man cannons, drops or infantry jumps.
    // The port's audit_vehicle_route checks actual chassis clearance.
    pub(crate) fn drive_path(&self, start:u16, goal:u16, out:&mut Vec<u16>)->bool {
        self.find_path_inner(start, goal, &[], 0, true, true, out)
    }

    /// Bounded A* that avoids temporarily blocked directed edges `(from, to, expire_tick)`.
    fn find_path_avoiding(
        &self,
        start: u16,
        goal: u16,
        blocked: &[(u16, u16, u32)],
        tick: u32,
        out: &mut Vec<u16>,
    ) -> bool {
        if self.find_path_inner(start, goal, blocked, tick, true, false, out) {
            return true;
        }
        if !blocked.is_empty() {
            return self.find_path_inner(start, goal, blocked, tick, false, false, out);
        }
        false
    }

    fn find_path_inner(
        &self,
        start: u16,
        goal: u16,
        blocked: &[(u16, u16, u32)],
        tick: u32,
        hard_skip_blocked: bool,
        driving: bool,
        out: &mut Vec<u16>,
    ) -> bool {
        out.clear();
        let n = self.nodes.len();
        let s = usize::from(start);
        let g = usize::from(goal);
        if s >= n || g >= n {
            return false;
        }
        if s == g {
            out.push(start);
            return true;
        }

        let goal_pos = self.nodes[g].pos;
        let mut g_score = vec![f32::INFINITY; n];
        let mut came_from = vec![u16::MAX; n];
        let mut closed = vec![false; n];
        let mut heap = BinaryHeap::new();

        g_score[s] = 0.0;
        heap.push(AStarEntry {
            f: self.nodes[s].pos.dist(goal_pos),
            node: start,
        });

        let mut expansions = 0usize;
        let mut best_reached = start;
        let mut best_h = self.nodes[s].pos.dist(goal_pos);
        let mut found = false;

        while let Some(AStarEntry { node, .. }) = heap.pop() {
            let u = usize::from(node);
            if closed[u] {
                continue;
            }
            closed[u] = true;
            if node == goal {
                found = true;
                break;
            }
            let h = self.nodes[u].pos.dist(goal_pos);
            if h < best_h {
                best_h = h;
                best_reached = node;
            }
            expansions += 1;
            if expansions >= 512 {
                break;
            }
            for e in &self.nodes[u].edges {
                if driving && e.kind!=NavEdgeKind::Walk {continue;}
                let v = usize::from(e.to);
                if closed[v] {
                    continue;
                }
                let is_blocked = blocked
                    .iter()
                    .any(|&(bu, bv, exp)| exp > tick && bu == node && bv == e.to);
                if is_blocked && hard_skip_blocked {
                    continue;
                }
                let extra = if is_blocked { 25.0 } else { 0.0 };
                let ng = g_score[u] + e.cost + extra;
                if ng < g_score[v] {
                    g_score[v] = ng;
                    came_from[v] = node;
                    let f = ng + self.nodes[v].pos.dist(goal_pos);
                    heap.push(AStarEntry { f, node: e.to });
                }
            }
        }

        if driving && !found {return false;}
        let end_node = if found { goal } else { best_reached };
        if end_node == start {
            return false;
        }
        let mut cur = end_node;
        let mut guard = 0usize;
        while cur != u16::MAX && guard < 128 {
            out.push(cur);
            if cur == start {
                break;
            }
            cur = came_from[usize::from(cur)];
            guard += 1;
        }
        out.reverse();
        !out.is_empty()
    }
}

#[derive(Copy, Clone, PartialEq)]
struct AStarEntry {
    f: f32,
    node: u16,
}

impl Eq for AStarEntry {}

impl Ord for AStarEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        other.f.total_cmp(&self.f)
    }
}

impl PartialOrd for AStarEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// player_types.h aliases invisibility_time/duration with equipment_touch_time/scale.
/// The blue powerup in multiplayer uses a separate trait schedule.
#[derive(Clone, Copy, Debug, Default)]
pub struct BotCamo {
    pub start: i32,
    pub duration: f32,
    pub trigger: f32,
    pub shield_stun: u16,
}
impl BotCamo {
    fn hidden(self, tick: u32, range: f32) -> bool {
        let time=crate::powerup_traits::sim_tick_to_game_time(tick);
        unsafe { h3_bot_camo(self.start,self.duration,time,DT,self.trigger,self.shield_stun.into(),range) }
    }
}

#[test]
fn timed_camo_detection_uses_timer_distance_trigger_and_stun() {
    let camo = BotCamo { start:crate::powerup_traits::sim_tick_to_game_time(1),duration:2.,
        trigger:0.1,shield_stun:0 };
    assert!(camo.hidden(60,10.001));
    assert!(!camo.hidden(61,10.001));
    assert!(!camo.hidden(60,10.));
    assert!(!BotCamo {trigger:0.101,..camo}.hidden(60,20.));
    assert!(!BotCamo {shield_stun:1,..camo}.hidden(60,20.));
    assert!(!BotCamo {start:0,..camo}.hidden(60,20.));
}

#[derive(Clone, Copy, Debug)]
pub struct BotUnitView<'a> {
    pub mounted: Option<(f32,f32)>,
    pub id: usize,
    pub team: i32,
    pub pos: Vec3,
    pub vel: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub crouch_frac: f32,
    pub grounded: bool,
    pub in_lift: bool,
    pub alive: bool,
    pub shield: f32,
    pub body: f32,
    pub camo: BotCamo,
    pub last_fired_recent: bool,
    pub last_attacker: Option<usize>,
    pub last_damage_dir: f32,
    pub took_recent_damage: bool,
    pub active_weapon: &'a WeaponInstance,
    pub active_def: &'a WeaponDef,
    pub secondary_weapon: Option<(&'a WeaponInstance, &'a WeaponDef)>,
    pub total_grenades: i32,
    pub equip_id: Option<&'a str>,
    pub standing_height: f32,
    pub crouch_height: f32,
}

#[derive(Clone, Copy, Debug)]
pub struct PickupView<'a> {
    pub pos: Vec3,
    pub active: bool,
    pub is_power_item: bool,
    pub score_value: f32,
    pub id: &'a str,
}

#[derive(Clone, Debug)]
pub struct BotBrain {
    pub(crate) pilot: crate::vehicle_bots::Pilot,
    objective: crate::objectives::Goal,
    enemies: i32,
    pub difficulty: i32,
    pub rng: Rng,
    pub target: Option<usize>,
    pub commit_ticks: u16,
    pub hidden_grace_ticks: u16,
    pub react_ticks: u16,
    pub damage_cue_ticks: u16,
    pub damage_cue_yaw: f32,
    pub path: Vec<u16>,
    pub path_cursor: usize,
    pub replan_cooldown: u16,
    pub stall_ticks: u16,
    pub last_progress_pos: Vec3,
    pub strafe_dir: f32,
    pub strafe_ticks: u16,
    pub aim_yaw_vel: f32,
    pub aim_pitch_vel: f32,
    pub noise_yaw: f32,
    pub noise_pitch: f32,
    pub grenade_cooldown: u16,
    pub burst_hold_ticks: u8,
    pub burst_gap_ticks: u8,
    pub goal_pos: Option<Vec3>,
    pub last_known_target_pos: Vec3,
    pub prev_buttons: u32,
    pub grenade_hold_ticks: u8,
    pub melee_cooldown: u16,
    pub jump_cooldown: u16,
    pub crouch_hop_ticks: u8,
    blocked_edges: [(u16, u16, u32); 8],
    blocked_edge_head: usize,
    escape_ticks: u16,
    escape_yaw: f32,
    wall_block_ticks: u16,
    prev_tick_pos: Vec3,
    prev_intended_move: Vec3,
    active_edge: Option<(u16, u16)>,
    link_ticks: u16,
    avoid_side: f32,
    aim_noise_rng: u32,
    target_vel_smooth: Vec3,
    last_visible_target: Option<usize>,
    last_seen_tick: u32,
    loadout:crate::bot_loadout::Memory,
    focus_since_tick: u32,
    burst_hold_until: u32,
    burst_gap_until: u32,
    crouch_until: i32,
    next_dip: i32,
    last_fire_tick: u32,
    prev_weapon_idx: usize,
    prev_mag_loaded: i32,
    prev_fire_cooldown: f32,
    prev_heat: f32,
    no_shields: bool,
    has_radar: bool,
}

impl BotBrain {
    pub fn new(seed: u64, pos: Vec3) -> Self {
        let mut rng = Rng::new(seed);
        let strafe_dir = if rng.next_f32() < 0.5 { -1.0 } else { 1.0 };
        let aim_noise_rng = ((seed as u32) ^ ((seed >> 32) as u32) ^ 0x9E37_79B9).max(1);
        Self {
            difficulty: BOT_DIFFICULTY_NORMAL,
            rng,
            pilot: Default::default(),
            objective:Default::default(), enemies:-1,
            target: None,
            commit_ticks: 0,
            hidden_grace_ticks: 0,
            react_ticks: 0,
            damage_cue_ticks: 0,
            damage_cue_yaw: 0.0,
            path: Vec::new(),
            path_cursor: 0,
            replan_cooldown: 0,
            stall_ticks: 0,
            last_progress_pos: pos,
            strafe_dir,
            strafe_ticks: 12,
            aim_yaw_vel: 0.0,
            aim_pitch_vel: 0.0,
            noise_yaw: 0.0,
            noise_pitch: 0.0,
            grenade_cooldown: 0,
            burst_hold_ticks: 0,
            burst_gap_ticks: 0,
            goal_pos: None,
            last_known_target_pos: pos,
            prev_buttons: 0,
            grenade_hold_ticks: 0,
            melee_cooldown: 0,
            jump_cooldown: 0,
            crouch_hop_ticks: 0,
            blocked_edges: [(u16::MAX, u16::MAX, 0); 8],
            blocked_edge_head: 0,
            escape_ticks: 0,
            escape_yaw: 0.0,
            wall_block_ticks: 0,
            prev_tick_pos: pos,
            prev_intended_move: Vec3::ZERO,
            active_edge: None,
            link_ticks: 0,
            avoid_side: strafe_dir,
            aim_noise_rng,
            target_vel_smooth: Vec3::ZERO,
            last_visible_target: None,
            last_seen_tick: 0,
            loadout:Default::default(),
            focus_since_tick: 0,
            burst_hold_until: 0,
            burst_gap_until: 0,
            crouch_until: 0,
            next_dip: 0,
            last_fire_tick: 0,
            prev_weapon_idx: usize::MAX,
            prev_mag_loaded: 0,
            prev_fire_cooldown: 0.0,
            prev_heat: 0.0,
            no_shields: false,
            has_radar: true,
        }
    }

    pub(crate) fn objective_goal(&mut self,goal:crate::objectives::Goal,enemies:i32) {
        self.enemies=enemies;
        if self.target.is_some_and(|i|enemies!=-1 && enemies&(1<<i)==0) {
            self.target=None;
            self.hidden_grace_ticks=0;
        }
        if goal.valid!=self.objective.valid || (goal.valid!=0 && self.objective.target_player!=goal.target_player) {
            self.path.clear();
            self.path_cursor=0;
            self.replan_cooldown=0;
            self.goal_pos=None;
        }
        if goal.valid!=0 {self.goal_pos=Some(goal.point);}
        self.objective=goal;
    }

    pub fn set_mode_rules(&mut self, no_shields: bool, has_radar: bool) {
        self.no_shields = no_shields;
        self.has_radar = has_radar;
    }

    pub fn set_difficulty(&mut self, level: i32) -> i32 {
        self.difficulty = normalize_bot_difficulty(level);
        self.difficulty
    }

    pub fn difficulty(&self) -> i32 {
        normalize_bot_difficulty(self.difficulty)
    }

    pub fn on_respawn(&mut self, pos: Vec3) {
        self.pilot = Default::default();
        self.target = None;
        self.commit_ticks = 0;
        self.hidden_grace_ticks = 0;
        self.react_ticks = 0;
        self.damage_cue_ticks = 0;
        self.path.clear();
        self.path_cursor = 0;
        self.replan_cooldown = 0;
        self.stall_ticks = 0;
        self.last_progress_pos = pos;
        self.aim_yaw_vel = 0.0;
        self.aim_pitch_vel = 0.0;
        self.noise_yaw = 0.0;
        self.noise_pitch = 0.0;
        self.goal_pos = None;
        self.prev_buttons = 0;
        self.grenade_hold_ticks = 0;
        self.blocked_edges = [(u16::MAX, u16::MAX, 0); 8];
        self.blocked_edge_head = 0;
        self.escape_ticks = 0;
        self.wall_block_ticks = 0;
        self.prev_tick_pos = pos;
        self.prev_intended_move = Vec3::ZERO;
        self.active_edge = None;
        self.link_ticks = 0;
        self.target_vel_smooth = Vec3::ZERO;
        self.last_visible_target = None;
        self.last_seen_tick = 0;
        self.loadout=Default::default();
        self.focus_since_tick = 0;
        self.burst_hold_until = 0;
        self.burst_gap_until = 0;
        self.crouch_until = 0;
        self.next_dip = 0;
        self.last_fire_tick = 0;
        self.prev_weapon_idx = usize::MAX;
        self.prev_mag_loaded = 0;
        self.prev_fire_cooldown = 0.0;
        self.prev_heat = 0.0;
    }

    fn record_blocked_edge(&mut self, from: u16, to: u16, expire_tick: u32) {
        for slot in &mut self.blocked_edges {
            if slot.0 == from && slot.1 == to {
                slot.2 = slot.2.max(expire_tick);
                return;
            }
        }
        self.blocked_edges[self.blocked_edge_head] = (from, to, expire_tick);
        self.blocked_edge_head = (self.blocked_edge_head + 1) % self.blocked_edges.len();
    }

    fn advance_strafe(&mut self) {
        // Halo 3 erratic strafe rhythm (`port/app/features/mp_bots.cpp:5846-5857`).
        if self.strafe_ticks == 0 {
            if self.rng.range_usize(6) != 0 {
                self.strafe_dir = -self.strafe_dir;
            }
            self.strafe_ticks = 5 + self.rng.range_usize(15) as u16;
        } else {
            self.strafe_ticks -= 1;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn step_bot(
        &mut self,
        self_idx: usize,
        units: &[BotUnitView<'_>],
        pickups: &[PickupView<'_>],
        spawns: &[Vec3],
        nav: &NavGraph,
        world: &CollisionMesh,
        sandbox: &CompiledSandbox,
        tick: u32,
    ) -> PlayerInput {
        let me = &units[self_idx];
        if !me.alive {
            self.prev_buttons = 0;
            return PlayerInput {
                yaw: me.yaw,
                pitch: me.pitch,
                prev_buttons: 0,
                ..Default::default()
            };
        }

        if self.commit_ticks > 0 {
            self.commit_ticks -= 1;
        }
        if self.replan_cooldown > 0 {
            self.replan_cooldown -= 1;
        }
        if self.grenade_cooldown > 0 {
            self.grenade_cooldown -= 1;
        }
        if self.melee_cooldown > 0 {
            self.melee_cooldown -= 1;
        }
        if self.jump_cooldown > 0 {
            self.jump_cooldown -= 1;
        }
        if self.crouch_hop_ticks > 0 {
            self.crouch_hop_ticks -= 1;
        }
        if me.took_recent_damage {
            self.damage_cue_ticks = 24;
            self.damage_cue_yaw = me.last_damage_dir;
        } else if self.damage_cue_ticks > 0 {
            self.damage_cue_ticks -= 1;
        }

        let cfg = &sandbox.biped;
        let my_height = me.standing_height + (me.crouch_height - me.standing_height) * me.crouch_frac;
        let my_eye = me.pos + Vec3::new(0.0, 0.0, my_height * 0.85);
        let my_fwd = yaw_pitch_to_dir(me.yaw, 0.0);
        let alert = self.target.is_some() || self.damage_cue_ticks > 0;

        // Detect blocked forward progress against walls on the previous tick.
        if me.grounded && !me.in_lift && self.prev_intended_move.xy_len() > 0.25 {
            let disp = me.pos - self.prev_tick_pos;
            let fwd_prog =
                disp.x * self.prev_intended_move.x + disp.y * self.prev_intended_move.y;
            if fwd_prog < 0.015 {
                let probe = world.resolve_capsule(
                    me.pos + Vec3::new(0.0, 0.0, 0.02),
                    self.prev_intended_move * 0.35,
                    cfg.radius,
                    my_height,
                    cfg.max_slope_cos,
                    STEP_HEIGHT,
                );
                if probe.hit_wall || probe.hit_ceiling || self.active_edge.is_some() {
                    self.wall_block_ticks = self.wall_block_ticks.saturating_add(1);
                } else {
                    self.wall_block_ticks = self.wall_block_ticks.saturating_sub(1);
                }
            } else {
                self.wall_block_ticks = self.wall_block_ticks.saturating_sub(2);
            }
        } else if !me.grounded || me.in_lift {
            self.wall_block_ticks = 0;
        }
        self.prev_tick_pos = me.pos;

        let diff = self.difficulty();

        if me.active_weapon.weapon_idx != self.prev_weapon_idx {
            self.burst_hold_until = 0;
            self.burst_gap_until = 0;
            self.last_fire_tick = 0;
        } else if me.active_weapon.fire_cooldown > self.prev_fire_cooldown + 1e-4
            || me.active_weapon.mag_loaded < self.prev_mag_loaded
            || me.active_weapon.heat > self.prev_heat + 1e-4
        {
            self.last_fire_tick = tick.saturating_sub(1);
        }
        self.prev_weapon_idx = me.active_weapon.weapon_idx;
        self.prev_mag_loaded = me.active_weapon.mag_loaded;
        self.prev_fire_cooldown = me.active_weapon.fire_cooldown;
        self.prev_heat = me.active_weapon.heat;

        // 1. Perception & target selection (§7.2 & §7.3).
        let mut visible_enemies: Vec<(usize, f32, Vec3)> = Vec::new();
        let mut any_on_radar = false;
        for (idx, u) in units.iter().enumerate() {
            if idx == self_idx || !u.alive {
                continue;
            }
            if if self.enemies!=-1 {self.enemies&(1<<idx)==0} else {me.team >= 0 && u.team == me.team} {
                continue;
            }
            let u_h = u.standing_height + (u.crouch_height - u.standing_height) * u.crouch_frac;
            let u_chest = u.pos + Vec3::new(0.0, 0.0, u_h * 0.58);
            let delta = u_chest - my_eye;
            let dist = delta.len();
            if dist > 82.0 || dist < 0.05 {
                continue;
            }
            let dir = delta * (1.0 / dist);
            let dot = dir.dot(my_fwd);

            let fov_ok = if dist < 1.5 {
                true
            } else if dist <= 3.8 {
                dot >= -0.30
            } else if alert {
                dot >= 0.38
            } else {
                dot >= 0.48
            };
            let heard = u.last_fired_recent && dist <= 18.5;
            let dist_xy = ((u.pos.x - me.pos.x).powi(2) + (u.pos.y - me.pos.y).powi(2)).sqrt();
            let on_radar = self.has_radar
                && dist_xy < 8.2021
                && (u.last_fired_recent
                    || (u.crouch_frac < 0.5 && (u.vel.x * u.vel.x + u.vel.y * u.vel.y) > 0.22));
            if on_radar {
                any_on_radar = true;
            }
            let attacker_sense = me.last_attacker == Some(idx) && self.damage_cue_ticks > 0;
            let camo_ok = !u.camo.hidden(tick, dist);

            if !(fov_ok || heard || on_radar || attacker_sense) || !camo_ok {
                continue;
            }
            if !world.has_los(my_eye, u_chest) {
                continue;
            }
            visible_enemies.push((idx, dist, u_chest));
        }

        // Check incumbent visibility via Easy..Mythic profile: port/sdk/bots/behavior.h::choose_opponent
        // and port/app/features/mp_bots.cpp:4397-4417 reaction + target velocity EMA.
        let mut cluster=0;
        let mut cur_visible: Option<(usize, f32, Vec3)> = None;
        {
            if self.react_ticks > 0 {
                self.react_ticks -= 1;
            }
            let prev_target = self.target;
            let mut ops = [OpponentPod::default(); 16];
            let mut op_ids = [0usize; 16];
            let mut op_pts = [Vec3::ZERO; 16];
            let mut op_count = 0usize;
            let mut current_op: i32 = -1;

            for &(idx, dist, pt) in &visible_enemies {
                if op_count >= 16 {
                    break;
                }
                if prev_target == Some(idx) {
                    current_op = op_count as i32;
                }
                ops[op_count] = OpponentPod {
                    range: dist,
                    shields: units[idx].shield.clamp(0.0, 1.0),
                    visible: 1,
                    hit_by_us: i32::from(prev_target == Some(idx) && units[idx].shield < 0.99),
                    attacking_us: i32::from(me.last_attacker == Some(idx) && self.damage_cue_ticks > 0),
                };
                op_ids[op_count] = idx;
                op_pts[op_count] = pt;
                op_count += 1;
            }
            if let Some(tid) = prev_target {
                if current_op < 0 && tid < units.len() && units[tid].alive && op_count < 16 {
                    current_op = op_count as i32;
                    ops[op_count] = OpponentPod {
                        range: my_eye.dist(self.last_known_target_pos),
                        shields: units[tid].shield.clamp(0.0, 1.0),
                        visible: 0,
                        hit_by_us: 0,
                        attacking_us: 0,
                    };
                    op_ids[op_count] = tid;
                    op_pts[op_count] = self.last_known_target_pos;
                    op_count += 1;
                }
            }

            let engaged_s = tick.saturating_sub(self.focus_since_tick) as f32 * DT;
            let unseen_s = tick.saturating_sub(self.last_seen_tick) as f32 * DT;
            let chosen = if op_count > 0 {
                unsafe {
                    h3_bot_choose_opponent(
                        ops.as_ptr(),
                        op_count as i32,
                        current_op,
                        engaged_s,
                        unseen_s,
                        diff,
                    )
                }
            } else {
                -1
            };

            if chosen >= 0 && (chosen as usize) < op_count {
                let ci = chosen as usize;
                let tid = op_ids[ci];
                if ops[ci].visible != 0 {
                    cur_visible = Some((tid, ops[ci].range, op_pts[ci]));
                    // mp_bots.cpp::choose_opponent counts visible contacts around the target.
                    cluster=(0..op_count).filter(|&j|ops[j].visible!=0 &&
                        (units[op_ids[j]].pos-units[tid].pos).len()<5.).count() as i32;
                    self.hidden_grace_ticks = 38;
                    self.last_known_target_pos = op_pts[ci];
                    if self.last_visible_target != Some(tid) {
                        self.target_vel_smooth = units[tid].vel;
                    } else {
                        unsafe {
                            h3_bot_smooth_target_velocity(
                                diff,
                                &units[tid].vel,
                                &mut self.target_vel_smooth,
                            );
                        }
                    }
                    self.last_visible_target = Some(tid);
                    self.last_seen_tick = tick;
                    if prev_target != Some(tid) {
                        self.focus_since_tick = tick;
                        let already_hunting =
                            diff > BOT_DIFFICULTY_EASY && (self.damage_cue_ticks > 0 || any_on_radar);
                        let mut rt = unsafe { h3_bot_react_ticks(diff, i32::from(already_hunting), DT) };
                        if self.no_shields && diff == BOT_DIFFICULTY_EASY {
                            rt += 15;
                        }
                        self.react_ticks = rt.max(0) as u16;
                    }
                    self.target = Some(tid);
                    self.commit_ticks = 60;
                } else {
                    self.target = Some(tid);
                    self.hidden_grace_ticks = self.hidden_grace_ticks.saturating_sub(1);
                }
            } else {
                self.target = None;
                self.commit_ticks = 0;
                self.hidden_grace_ticks = 0;
            }
        }
        // Mounted drivers and gunners share perception and reaction timing,
        // then use the supplied controller instead of walking/weapon choices.
        if self.pilot.controlled() {
            return PlayerInput { yaw:me.yaw, pitch:me.pitch, prev_buttons:self.prev_buttons,
                give_weapon_idx:-1, give_equip_idx:-1, ..Default::default() };
        }

        let mut buttons = 0u32;
        let mut desired_yaw = me.yaw;
        let mut desired_pitch = 0.0_f32;
        let mut move_fwd = 0.0_f32;
        let mut move_right = 0.0_f32;

        // mp_bots.cpp selects an absolute slot. The host's two-slot inventory
        // takes an edge-triggered Y action, so only request the other hand
        // when the original selector has actually changed the desired slot.
        let switching=self.loadout.select(me,sandbox,
            cur_visible.map(|(id,range,_)|(&units[id],range,cluster)),self.last_seen_tick,tick);
        if switching && self.prev_buttons & BTN_SWITCH_WEAPON==0 {buttons|=BTN_SWITCH_WEAPON;}
        if (cur_visible.is_none()
            && me.active_weapon.can_reload(me.active_def)
            && me.active_def.magazines.first().is_some_and(|m| {
                me.active_weapon.mag_loaded <= (m.loaded_max / 3).max(1)
            }))
            || (cur_visible.is_some()
                && !me.active_weapon.has_ammo(me.active_def)
                && me.active_weapon.can_reload(me.active_def))
        {
            if (self.prev_buttons & BTN_RELOAD) == 0 {
                buttons |= BTN_RELOAD;
            }
        }

        // Emit BTN_PICKUP when standing at a desirable active map weapon.
        let holding_power = matches!(
            me.active_def.id.as_str(),
            "sniper_rifle"
                | "beam_rifle"
                | "rocket_launcher"
                | "spartan_laser"
                | "energy_blade"
                | "gravity_hammer" | "golf_club"
                | "shotgun"
                | "flak_cannon"
                | "needler"
        );
        if !holding_power && (self.prev_buttons & BOT_BTN_PICKUP) == 0 {
            let near_power = pickups.iter().any(|p| {
                p.active
                    && p.is_power_item
                    && !p.id.starts_with("powerup_")
                    && me.pos.dist(p.pos) <= 0.90
                    && p.id != me.active_def.id
            });
            if near_power {
                buttons |= BOT_BTN_PICKUP;
            }
        }

        // 3. Combat vs Navigation.
        let mut profiled_aim: Option<(f32, f32)> = None;
        if let Some((tid, dist, _)) = cur_visible {
            let tu = &units[tid];
            let t_h = tu.standing_height + (tu.crouch_height - tu.standing_height) * tu.crouch_frac;

            let (weapon_kind, reporting_type, is_precision, rrr) =
                crate::bot_loadout::profile(me.active_def, sandbox);

            let proj_speed = me
                .active_def
                .barrels
                .first()
                .and_then(|b| b.projectile)
                .map_or(0.0, |pi| sandbox.projectiles[pi].initial_velocity);

            let focus_ticks = tick.saturating_sub(self.focus_since_tick);
            let h_frac = if self.no_shields && is_precision {
                match diff {
                    0 => 0.46,
                    1 => if focus_ticks < 24 { 0.78 } else { 0.82 },
                    2 => if focus_ticks < 16 { 0.81 } else { 0.85 },
                    3 => if focus_ticks < 8 { 0.84 } else { 0.87 },
                    _ => 0.88,
                }
            } else if self.no_shields && diff == BOT_DIFFICULTY_EASY {
                0.48
            } else if diff == BOT_DIFFICULTY_EASY && is_precision {
                0.66
            } else if weapon_kind == 4 {
                if dist < 2.2 && tu.shield > 0.38 { 0.74 } else { 0.88 }
            } else if !is_precision {
                0.70
            } else if tu.shield > 0.32 {
                0.74
            } else if tu.shield > 0.10 {
                0.86
            } else {
                0.88
            };
            let aim_pt = tu.pos + Vec3::new(0.0, 0.0, t_h * h_frac);
            let lead = if proj_speed > 1.0 && !me.active_def.is_melee_only {
                let cap = if proj_speed < 28.0 { 1.65 } else { 0.75 };
                (dist / proj_speed).min(cap)
            } else {
                0.0
            };
            let (tyaw, tpitch) = dir_to_yaw_pitch(aim_pt - my_eye);
            desired_yaw = tyaw;
            desired_pitch = tpitch;
            let aim_in = InfantryAimIn {
                difficulty: diff,
                aiming_at_enemy: 1,
                precision: i32::from(is_precision),
                weapon_kind,
                damage_cue_active: i32::from(self.damage_cue_ticks > 0),
                range: dist,
                lead,
                dt: DT,
                eye: my_eye,
                target: aim_pt,
                velocity: self.target_vel_smooth,
                fallback_yaw: tyaw,
                fallback_pitch: tpitch,
            };
            let mut st = InfantryAimState {
                yaw: me.yaw,
                pitch: me.pitch,
                yaw_rate: self.aim_yaw_vel,
                pitch_rate: self.aim_pitch_vel,
                noise_yaw: self.noise_yaw,
                noise_pitch: self.noise_pitch,
                rng: self.aim_noise_rng,
                on_target: 0,
            };
            unsafe { h3_bot_aim_step(&aim_in, &mut st) };
            self.aim_yaw_vel = st.yaw_rate;
            self.aim_pitch_vel = st.pitch_rate;
            self.noise_yaw = st.noise_yaw;
            self.noise_pitch = st.noise_pitch;
            self.aim_noise_rng = st.rng;
            profiled_aim = Some((st.yaw, st.pitch));
            let (yaw_err, profile_on_target) = (wrap_angle(tyaw - st.yaw).abs(), st.on_target != 0);

            // Strafe & distance management (§7.6).
            self.advance_strafe();
            if self.wall_block_ticks >= 6 {
                self.strafe_dir = -self.strafe_dir;
                self.avoid_side = -self.avoid_side;
                self.wall_block_ticks = 0;
            }

            let want_close = me.active_def.is_sword
                || me.active_def.is_hammer
                || me.active_def.id == "shotgun"
                || me.active_def.id == "excavator"
                || me.active_def.id == "flamethrower";
            if me.shield <= 0.15 && dist < 8.0 && !want_close {
                // Back off when shields pop.
                move_fwd = -0.9;
                move_right = self.strafe_dir;
            } else if want_close || !me.active_weapon.has_ammo(me.active_def) {
                move_fwd = 1.0;
                move_right = self.strafe_dir * 0.45;
            } else if dist > 9.5 {
                move_fwd = 1.0;
                move_right = self.strafe_dir * 0.65;
            } else if dist < 2.2 {
                move_fwd = -0.6;
                move_right = self.strafe_dir;
            } else {
                move_fwd = 0.15;
                move_right = self.strafe_dir;
            }
            self.active_edge = None;
            self.link_ticks = 0;
            self.escape_ticks = 0;
            // Occasional duel jump at 7.5..18 WU.
            if me.grounded
                && !me.in_lift
                && self.jump_cooldown == 0
                && (7.5..=18.0).contains(&dist)
                && self.rng.next_f32() < 0.025
            {
                if (self.prev_buttons & BTN_JUMP) == 0 {
                    buttons |= BTN_JUMP;
                }
                self.jump_cooldown = 45;
                self.crouch_hop_ticks = 16;
            }
            if self.crouch_hop_ticks > 0 && !me.grounded {
                buttons |= BTN_CROUCH;
            }
            if me.grounded && !me.in_lift && (buttons & BTN_JUMP) == 0 {
                let want_crouch = unsafe {
                    h3_bot_duel_crouch(
                        diff,
                        1,
                        i32::from(is_precision),
                        me.shield,
                        dist,
                        tick as i32,
                        self_idx as i32,
                        &mut self.crouch_until,
                        &mut self.next_dip,
                        &mut self.aim_noise_rng,
                        DT,
                    )
                };
                if want_crouch != 0 {
                    buttons |= BTN_CROUCH;
                }
            }

            // Equipment deployment (§7 & sandbox).
            if let Some(eq_id) = me.equip_id {
                let should_use = match eq_id {
                    "bubbleshield" | "regenerator" | "instantcover" => me.shield <= 0.35,
                    "powerdrain" | "superflare" | "jammer" => dist < 6.5 && me.shield < 0.85,
                    "tripmine" | "autoturret" | "gravlift" => dist < 8.0,
                    _ => true,
                };
                if should_use && (self.prev_buttons & BTN_EQUIP) == 0 {
                    buttons |= BTN_EQUIP;
                }
            }

            // Melee / Sword lunge (§7.9).
            let lunge_range = if me.active_def.is_sword { 1.60 } else { 1.15 };
            let melee_ok = self.melee_cooldown == 0
                && yaw_err < 0.48
                && (dist <= lunge_range && (tu.shield <= 0.55 || me.active_def.is_sword || me.active_def.is_hammer)
                    || dist <= 0.85);
            let fire_aim_ok = profile_on_target;
            if melee_ok && (self.prev_buttons & BTN_MELEE) == 0 {
                buttons |= BTN_MELEE;
                self.melee_cooldown = if diff == BOT_DIFFICULTY_EASY { 36 } else { 22 };
            } else if self.grenade_hold_ticks > 0 {
                self.grenade_hold_ticks -= 1;
                buttons |= BTN_GRENADE;
            } else if me.total_grenades > 0
                && self.grenade_cooldown == 0
                && (5.2..=11.5).contains(&dist)
                && yaw_err < 0.32
                && self.rng.next_f32() < (if diff == BOT_DIFFICULTY_EASY { 0.012 } else { 0.045 })
            {
                // Throw grenade with 6-tick hold & 96-tick cooldown (§7.8).
                if (self.prev_buttons & BTN_GRENADE) == 0 {
                    buttons |= BTN_GRENADE;
                    self.grenade_hold_ticks = 5;
                    self.grenade_cooldown = if diff == BOT_DIFFICULTY_EASY { 180 } else { 96 };
                }
            } else if !switching && self.react_ticks == 0 && fire_aim_ok && me.active_weapon.has_ammo(me.active_def) {
                // Fire weapon!
                if me.active_def.is_melee_only {
                    if dist <= 1.8 && (self.prev_buttons & BTN_MELEE) == 0 {
                        buttons |= BTN_MELEE;
                        self.melee_cooldown = 20;
                    }
                } else if weapon_kind == 2 {
                    if crate::bot_loadout::full_charge(me) {
                        self.loadout.release_combo(tid,tick);
                    } else {
                        buttons |= BTN_FIRE_PRIMARY;
                    }
                } else if weapon_kind == 3 {
                    buttons |= BTN_FIRE_PRIMARY;
                } else {
                    // Authentic trigger cadence from port/sdk/bots/behavior.h::weapon_trigger_cadence
                    // and port/app/features/mp_bots.cpp:6432-6458.
                    let mut hold_t = 4_i32;
                    let mut gap_t = 0_i32;
                    unsafe {
                        h3_bot_trigger_cadence(
                            weapon_kind,
                            reporting_type,
                            dist,
                            rrr,
                            diff,
                            &mut hold_t,
                            &mut gap_t,
                        );
                    }
                    if self.no_shields {
                        gap_t += match diff {
                            0 => 36,
                            1 => 6,
                            2 => 3,
                            _ => 0,
                        };
                    } else if diff == BOT_DIFFICULTY_EASY {
                        gap_t += 12;
                    }
                    let semi_auto = me
                        .active_def
                        .triggers
                        .first()
                        .is_some_and(|t| matches!(t.behavior, 1 | 4 | 5));
                    let trigger_ready = !semi_auto || (self.prev_buttons & BTN_FIRE_PRIMARY) == 0;
                    let press = if weapon_kind == 0 && gap_t > 0 {
                        if tick < self.burst_hold_until {
                            true
                        } else if tick < self.burst_gap_until {
                            false
                        } else if !me.active_weapon.overheated {
                            self.burst_hold_until = tick.saturating_add(hold_t.max(1) as u32);
                            self.burst_gap_until =
                                self.burst_hold_until.saturating_add(gap_t.max(0) as u32);
                            true
                        } else {
                            false
                        }
                    } else {
                        let since_shot = if self.last_fire_tick > 0 {
                            tick.saturating_sub(self.last_fire_tick) as i32
                        } else {
                            999
                        };
                        trigger_ready && (gap_t <= 0 || since_shot >= gap_t)
                    };
                    if press {
                        buttons |= BTN_FIRE_PRIMARY;
                    }
                    if diff > BOT_DIFFICULTY_EASY && semi_auto && me.active_def.zoom_levels > 0 && dist > 11.0 && self.rng.next_f32() < 0.05 {
                        buttons |= BTN_ZOOM;
                    }
                }
            }
        } else {
            // Unengaged / hidden-grace pursuit: A* navigate to power weapons / equipment / spawns or last known pos.
            if self.damage_cue_ticks > 0 && visible_enemies.is_empty() {
                desired_yaw = self.damage_cue_yaw;
                desired_pitch = 0.0;
            }

            // Macro stall check every 30 ticks (`port/app/features/mp_bots.cpp:5421-5429`).
            if tick % 30 == 0 {
                if me.pos.dist(self.last_progress_pos) < 0.25 {
                    self.stall_ticks = self.stall_ticks.saturating_add(30);
                } else {
                    self.stall_ticks = 0;
                }
                self.last_progress_pos = me.pos;
            }

            // Immediate wall-block recovery: ban blocked edge, jump waist-high step if clear at head,
            // or steer along a floor-supported side detour (`mp_bots.cpp:5445-5514`).
            let mut force_replan = false;
            if self.wall_block_ticks >= 6 && me.grounded && !me.in_lift {
                if let Some((u, v)) = self.active_edge {
                    self.record_blocked_edge(u, v, tick.saturating_add(180));
                }
                let blocked_yaw = if self.prev_intended_move.xy_len() > 0.1 {
                    self.prev_intended_move.y.atan2(self.prev_intended_move.x)
                } else {
                    me.yaw
                };
                if self.jump_cooldown == 0
                    && (self.prev_buttons & BTN_JUMP) == 0
                    && is_jumpable_waist_obstacle(world, me.pos, blocked_yaw)
                {
                    buttons |= BTN_JUMP;
                    self.jump_cooldown = 24;
                } else {
                    self.escape_yaw =
                        pick_escape_heading(world, me.pos, my_height, blocked_yaw, self.avoid_side, cfg);
                    self.escape_ticks = 16;
                    self.avoid_side = -self.avoid_side;
                }
                self.wall_block_ticks = 0;
                self.path.clear();
                self.path_cursor = 0;
                self.active_edge = None;
                self.replan_cooldown = 0;
                force_replan = true;
                if self.stall_ticks >= 30 {
                    self.goal_pos = None;
                }
            } else if self.stall_ticks >= 60 {
                if let Some((u, v)) = self.active_edge {
                    self.record_blocked_edge(u, v, tick.saturating_add(180));
                }
                self.escape_yaw =
                    pick_escape_heading(world, me.pos, my_height, me.yaw, self.avoid_side, cfg);
                self.escape_ticks = 18;
                self.avoid_side = -self.avoid_side;
                self.path.clear();
                self.path_cursor = 0;
                self.active_edge = None;
                self.goal_pos = None;
                self.replan_cooldown = 0;
                force_replan = true;
            }

            let need_new_goal = force_replan
                || self.goal_pos.is_none()
                || self.path_cursor >= self.path.len()
                || self.stall_ticks >= 60
                || self
                    .goal_pos
                    .is_some_and(|gp| me.pos.dist(gp) < 1.1);

            if need_new_goal && self.replan_cooldown == 0 {
                let prev_goal = self.goal_pos;
                self.stall_ticks = 0;
                self.replan_cooldown = 18;
                let target_pos = if let Some(goal)=self.pilot.goal() { goal } else if self.objective.valid!=0 { self.objective.point } else if force_replan && prev_goal.is_some() {
                    prev_goal.unwrap()
                } else {
                    self.choose_roam_goal(me, pickups, spawns)
                };
                self.goal_pos = Some(target_pos);
                if let (Some(sn), Some(gn)) = (
                    nav.nearest_clear_node(me.pos, world, cfg),
                    nav.nearest_node(target_pos),
                ) {
                    if nav.find_path_avoiding(sn, gn, &self.blocked_edges, tick, &mut self.path) {
                        self.path_cursor = if self.path.len() >= 2
                            && me.pos.dist(nav.nodes[usize::from(self.path[0])].pos) < 0.55
                        {
                            1
                        } else {
                            0
                        };
                        if force_replan && self.path_cursor < self.path.len() {
                            let next_wp = nav.nodes[usize::from(self.path[self.path_cursor])].pos;
                            let d = next_wp - me.pos;
                            if d.xy_len() > 0.1 {
                                let ny = d.y.atan2(d.x);
                                let (prog, clear, safe) =
                                    probe_capsule_dir(world, me.pos, my_height, ny, 0.55, true, cfg);
                                if clear && safe && prog >= 0.85 {
                                    self.escape_ticks = 0;
                                }
                            }
                        }
                    } else {
                        self.path.clear();
                        self.path_cursor = 0;
                        // Goal unreachable after avoiding blocked edges: drop stale goal next check.
                        if force_replan {
                            self.goal_pos = None;
                        }
                    }
                }
            }

            let mut steer_pt = self.goal_pos.unwrap_or(me.pos + my_fwd * 2.0);
            let mut edge_kind = NavEdgeKind::Walk;
            self.active_edge = None;
            if self.path_cursor < self.path.len() {
                // Waypoint arrival & capsule-checked lookahead (`port/app/features/mp_bots.cpp:3065-3119`,
                // `source/ai/actor_moving_ground.cpp:69-180` `actor_can_advance`).
                loop {
                    if self.path_cursor >= self.path.len() {
                        break;
                    }
                    let cur_idx = self.path[self.path_cursor];
                    let wp = nav.nodes[usize::from(cur_idx)].pos;
                    let mut cur_kind = NavEdgeKind::Walk;
                    if self.path_cursor > 0 {
                        let prev_idx = self.path[self.path_cursor - 1];
                        if let Some(e) = nav.nodes[usize::from(prev_idx)]
                            .edges
                            .iter()
                            .find(|e| e.to == cur_idx)
                        {
                            cur_kind = e.kind;
                        }
                    }
                    let d_xy = ((me.pos.x - wp.x).powi(2) + (me.pos.y - wp.y).powi(2)).sqrt();
                    let d_z = (me.pos.z - wp.z).abs();
                    let arrive_r = match cur_kind {
                        NavEdgeKind::Walk => 0.42,
                        NavEdgeKind::Jump => 0.32,
                        NavEdgeKind::Drop => 0.48,
                        NavEdgeKind::Lift => 1.25,
                    };
                    let arrived = if cur_kind == NavEdgeKind::Lift {
                        me.pos.dist(wp) <= arrive_r
                    } else {
                        d_xy <= arrive_r && d_z <= 0.85
                    };
                    if arrived {
                        self.path_cursor += 1;
                        self.link_ticks = 0;
                        continue;
                    }
                    // Early corner-advance ONLY if the actual player capsule can walk directly to the next waypoint.
                    if cur_kind == NavEdgeKind::Walk
                        && self.path_cursor + 1 < self.path.len()
                        && d_xy <= 1.10
                        && d_z <= 0.60
                    {
                        let next_idx = self.path[self.path_cursor + 1];
                        let next_is_walk = nav.nodes[usize::from(cur_idx)]
                            .edges
                            .iter()
                            .find(|e| e.to == next_idx)
                            .is_some_and(|e| e.kind == NavEdgeKind::Walk);
                        if next_is_walk
                            && can_walk_direct(
                                world,
                                me.pos,
                                nav.nodes[usize::from(next_idx)].pos,
                                cfg,
                            )
                        {
                            self.path_cursor += 1;
                            continue;
                        }
                    }
                    break;
                }

                if self.path_cursor < self.path.len() {
                    let cur_idx = self.path[self.path_cursor];
                    steer_pt = nav.nodes[usize::from(cur_idx)].pos;
                    if self.path_cursor > 0 {
                        let prev_idx = self.path[self.path_cursor - 1];
                        self.active_edge = Some((prev_idx, cur_idx));
                        if let Some(e) = nav.nodes[usize::from(prev_idx)]
                            .edges
                            .iter()
                            .find(|e| e.to == cur_idx)
                        {
                            edge_kind = e.kind;
                            if e.kind == NavEdgeKind::Lift && !me.in_lift {
                                // Steer explicitly through the lift entry marker before riding the arc.
                                let entry_pos = nav.nodes[usize::from(prev_idx)].pos;
                                if me.pos.dist(entry_pos) > 0.65 {
                                    steer_pt = entry_pos;
                                }
                            }
                        }
                    }
                }
            }

            // Link timeout (`port/app/features/mp_bots.cpp:3087`: > 100 ticks triggers replanning).
            if edge_kind != NavEdgeKind::Walk {
                self.link_ticks = self.link_ticks.saturating_add(1);
                if self.link_ticks > 100 {
                    if let Some((u, v)) = self.active_edge {
                        self.record_blocked_edge(u, v, tick.saturating_add(180));
                    }
                    self.path.clear();
                    self.path_cursor = 0;
                    self.link_ticks = 0;
                    self.replan_cooldown = 0;
                }
            } else {
                self.link_ticks = 0;
            }

            let mut desired_move_yaw: Option<f32> = None;
            if self.escape_ticks > 0 {
                self.escape_ticks -= 1;
                desired_move_yaw = Some(self.escape_yaw);
                if self.damage_cue_ticks == 0 {
                    desired_yaw = self.escape_yaw;
                    desired_pitch = 0.0;
                }
            } else {
                let to_wp = steer_pt - me.pos;
                if to_wp.xy_len() > 0.1 {
                    let mut wp_yaw = to_wp.y.atan2(to_wp.x);
                    if self.damage_cue_ticks == 0 {
                        desired_yaw = wp_yaw;
                        desired_pitch = (to_wp.z * 0.25).clamp(-0.35, 0.35);
                    }
                    // Lateral strafing while pursuing a hidden target (`source/ai/actor_moving_ground.cpp:708-766`,
                    // `port/app/features/mp_bots.cpp:5948-5949`), guarded by actual capsule + floor clearance.
                    let pursuing_target = self.target.is_some() && self.hidden_grace_ticks > 0;
                    if pursuing_target
                        && me.grounded
                        && !me.in_lift
                        && edge_kind == NavEdgeKind::Walk
                        && to_wp.xy_len() > 0.75
                    {
                        self.advance_strafe();
                        let cand_yaw = wrap_angle(wp_yaw + self.strafe_dir * 0.38);
                        let (prog, clear, safe) =
                            probe_capsule_dir(world, me.pos, my_height, cand_yaw, 0.65, true, cfg);
                        if clear && safe && prog >= 0.85 {
                            wp_yaw = cand_yaw;
                        } else {
                            self.strafe_dir = -self.strafe_dir;
                        }
                    }
                    desired_move_yaw = Some(wp_yaw);
                }
            }

            let mut goal_move_dir = Vec3::ZERO;
            if let Some(mut move_yaw) = desired_move_yaw {
                let raw_yaw = move_yaw;
                goal_move_dir = Vec3::new(raw_yaw.cos(), raw_yaw.sin(), 0.0);
                if me.grounded && !me.in_lift && edge_kind != NavEdgeKind::Lift {
                    let check_ledge = edge_kind == NavEdgeKind::Walk;
                    let (steered_yaw, deflected) = steer_clear_of_obstacles(
                        world,
                        me.pos,
                        my_height,
                        move_yaw,
                        0.55,
                        check_ledge,
                        &mut self.avoid_side,
                        cfg,
                    );
                    if deflected
                        && self.escape_ticks == 0
                        && self.active_edge.is_some()
                        && wrap_angle(steered_yaw - raw_yaw).cos() < 0.65
                    {
                        self.wall_block_ticks = self.wall_block_ticks.saturating_add(1);
                    }
                    move_yaw = steered_yaw;
                    if deflected && self.damage_cue_ticks == 0 && edge_kind == NavEdgeKind::Walk {
                        desired_yaw = move_yaw;
                    }
                }
                let rel = wrap_angle(move_yaw - me.yaw);
                move_fwd = rel.cos();
                move_right = -rel.sin();
            }
            if self.escape_ticks == 0 && goal_move_dir.xy_len() > 0.1 {
                self.prev_intended_move = goal_move_dir;
            }

            if edge_kind == NavEdgeKind::Jump
                && me.grounded
                && !me.in_lift
                && self.jump_cooldown == 0
                && (self.prev_buttons & BTN_JUMP) == 0
            {
                buttons |= BTN_JUMP;
                self.jump_cooldown = 20;
            }
        }

        // 4. Smooth correlated aim noise + acceleration-limited yaw/pitch
        // via port/sdk/bots/aim.h::turn + step_aim_noise (Easy..Mythic, 0..=4).
        let (next_yaw, next_pitch) = if let Some((pyaw, ppitch)) = profiled_aim {
            (pyaw, ppitch.clamp(-1.48, 1.48))
        } else {
            let aim_in = InfantryAimIn {
                difficulty: diff,
                aiming_at_enemy: 0,
                precision: 0,
                weapon_kind: 0,
                damage_cue_active: i32::from(self.damage_cue_ticks > 0),
                range: 0.0,
                lead: 0.0,
                dt: DT,
                eye: my_eye,
                target: my_eye,
                velocity: Vec3::ZERO,
                fallback_yaw: desired_yaw,
                fallback_pitch: desired_pitch.clamp(-1.45, 1.45),
            };
            let mut st = InfantryAimState {
                yaw: me.yaw,
                pitch: me.pitch,
                yaw_rate: self.aim_yaw_vel,
                pitch_rate: self.aim_pitch_vel,
                noise_yaw: self.noise_yaw,
                noise_pitch: self.noise_pitch,
                rng: self.aim_noise_rng,
                on_target: 0,
            };
            unsafe { h3_bot_aim_step(&aim_in, &mut st) };
            self.aim_yaw_vel = st.yaw_rate;
            self.aim_pitch_vel = st.pitch_rate;
            self.noise_yaw = st.noise_yaw;
            self.noise_pitch = st.noise_pitch;
            self.aim_noise_rng = st.rng;
            (st.yaw, st.pitch.clamp(-1.48, 1.48))
        };

        // Apply near-obstacle capsule steering & ledge safety to combat movement too, and re-project
        // world motion onto `next_yaw` (since physics applies `input.yaw` before reading move axes).
        let move_mag = (move_fwd * move_fwd + move_right * move_right).sqrt().min(1.0);
        let mut final_world_dir = Vec3::ZERO;
        if move_mag > 0.05 {
            let ref_yaw = if cur_visible.is_some() { next_yaw } else { me.yaw };
            let wx = ref_yaw.cos() * move_fwd + ref_yaw.sin() * move_right;
            let wy = ref_yaw.sin() * move_fwd - ref_yaw.cos() * move_right;
            let mut move_yaw = wy.atan2(wx);
            if cur_visible.is_some() && me.grounded && !me.in_lift {
                let (prog, clear, safe) =
                    probe_capsule_dir(world, me.pos, my_height, move_yaw, 0.50, true, cfg);
                if !clear || !safe || prog < 0.80 {
                    // Try flipping strafe side first in combat (`port/app/features/mp_bots.cpp:6125`).
                    let flipped_right = -move_right;
                    let fwx = next_yaw.cos() * move_fwd + next_yaw.sin() * flipped_right;
                    let fwy = next_yaw.sin() * move_fwd - next_yaw.cos() * flipped_right;
                    let flip_yaw = fwy.atan2(fwx);
                    let (fprog, fclear, fsafe) =
                        probe_capsule_dir(world, me.pos, my_height, flip_yaw, 0.50, true, cfg);
                    if fclear && fsafe && fprog >= 0.80 {
                        self.strafe_dir = -self.strafe_dir;
                        move_yaw = flip_yaw;
                    } else {
                        let (steered_yaw, _) = steer_clear_of_obstacles(
                            world,
                            me.pos,
                            my_height,
                            move_yaw,
                            0.50,
                            true,
                            &mut self.avoid_side,
                            cfg,
                        );
                        move_yaw = steered_yaw;
                    }
                }
                if (buttons & BTN_JUMP) != 0 {
                    // Suppress optional duel hop if landing goes off a ledge (`mp_bots.cpp:6142-6147`).
                    let land_pt = me.pos + Vec3::new(move_yaw.cos() * 1.8, move_yaw.sin() * 1.8, 0.0);
                    if !floor_supported(world, land_pt, 4.0, cfg.max_slope_cos) {
                        buttons &= !BTN_JUMP;
                    }
                }
            }
            final_world_dir = Vec3::new(move_yaw.cos(), move_yaw.sin(), 0.0);
            let rel = wrap_angle(move_yaw - next_yaw);
            move_fwd = rel.cos() * move_mag;
            move_right = -rel.sin() * move_mag;
        }
        if cur_visible.is_some() || self.escape_ticks > 0 || final_world_dir.xy_len() < 0.05 {
            self.prev_intended_move = final_world_dir;
        }

        if self.objective.valid!=0 {
            extern "C" {
                fn h3_bot_objective_stop(goal:&crate::objectives::Goal, pos:&Vec3, retreat:i32, fwd:&mut f32, side:&mut f32);
            }
            unsafe {h3_bot_objective_stop(&self.objective,&me.pos,(self.escape_ticks>0) as i32,&mut move_fwd,&mut move_right);}
        }
        if self.objective.interact!=0 {buttons|=BOT_BTN_PICKUP;}
        if self.objective.drop!=0 {buttons|=BTN_SWITCH_WEAPON;}
        let out = PlayerInput {
            move_fwd,
            move_right,
            yaw: next_yaw,
            pitch: next_pitch,
            buttons,
            prev_buttons: self.prev_buttons,
            switch_grenade: 0,
            give_weapon_idx: -1,
            give_equip_idx: -1,
        };
        self.prev_buttons = buttons;
        out
    }

    fn choose_roam_goal(
        &mut self,
        me: &BotUnitView<'_>,
        pickups: &[PickupView<'_>],
        spawns: &[Vec3],
    ) -> Vec3 {
        if let Some(tid) = self.target {
            let _ = tid;
            if self.hidden_grace_ticks > 0 {
                return self.last_known_target_pos;
            }
        }
        // Score active pickups (favor powerups/power weapons within medium distance).
        let mut best_p: Option<(Vec3, f32)> = None;
        for p in pickups {
            if !p.active {
                continue;
            }
            let d = me.pos.dist(p.pos);
            if d < 1.3 {
                continue;
            }
            let bonus = if p.is_power_item { p.score_value } else { 1.5 };
            let score = bonus - d * 0.35 + self.rng.range_f32(0.0, 2.5);
            if best_p.map_or(true, |(_, bs)| score > bs) {
                best_p = Some((p.pos, score));
            }
        }
        if let Some((pos, score)) = best_p {
            if score > 0.0 && self.rng.next_f32() < 0.7 {
                return pos;
            }
        }
        if !spawns.is_empty() {
            let idx = self.rng.range_usize(spawns.len());
            return spawns[idx];
        }
        me.pos
    }
}

/// Shoulder-width + center ray clearance check (`port/app/features/mp_bots.cpp:2706-2718` `WalkTerrain::body_clear`).
fn body_ray_clear(world: &CollisionMesh, from: Vec3, to: Vec3, half_width: f32) -> bool {
    if !world.has_los(from, to) {
        return false;
    }
    let dx = to.x - from.x;
    let dy = to.y - from.y;
    let hlen = (dx * dx + dy * dy).sqrt();
    if hlen <= 1e-4 {
        return true;
    }
    let sx = -dy / hlen * half_width;
    let sy = dx / hlen * half_width;
    let side_dz = -0.22_f32;
    for sign in [-1.0_f32, 1.0_f32] {
        let off = Vec3::new(sx * sign, sy * sign, side_dz);
        if !world.has_los(from + off, to + off) {
            return false;
        }
    }
    true
}

/// Verifies that a Walk edge `p -> q` is traversable by the full player capsule `(cfg.radius, cfg.standing_height)`
/// without hitting walls/ceilings or crossing unsupported drops. Returns a small corridor wall-proximity cost penalty.
/// Adapted from `port/app/features/mp_bots.cpp` `WalkTerrain::walk` (lines 2720-2750) and
/// `port/sdk/navmesh/query.cpp` wall-hop cost bias (lines 112-128).
fn walk_edge_clear(
    world: &CollisionMesh,
    p: Vec3,
    q: Vec3,
    kill_drop_top_z: f32,
    cfg: &BipedConfig,
) -> Option<f32> {
    let dx = q.x - p.x;
    let dy = q.y - p.y;
    let hdist = (dx * dx + dy * dy).sqrt();
    if hdist < 0.05 {
        return None;
    }
    // Intermediate floor support checks so edges never span voids or steep cliffs.
    let sample_fracs: &[f32] = if hdist > 1.5 {
        &[0.33, 0.5, 0.67]
    } else {
        &[0.5]
    };
    for &f in sample_fracs {
        let iz = p.z + (q.z - p.z) * f;
        let probe = Vec3::new(p.x + dx * f, p.y + dy * f, iz + 0.45);
        let hit = world.raycast(probe, Vec3::new(0.0, 0.0, -1.0), 1.45)?;
        if hit.pos.z <= kill_drop_top_z + 0.4
            || hit.normal.z < cfg.max_slope_cos
            || (hit.pos.z - iz).abs() > 0.90
        {
            return None;
        }
    }
    // Shoulder + headroom ray pre-filter.
    if !body_ray_clear(
        world,
        p + Vec3::new(0.0, 0.0, 0.56),
        q + Vec3::new(0.0, 0.0, 0.56),
        cfg.radius * 0.90,
    ) {
        return None;
    }
    // Multi-step actual player capsule sweep (matches real biped stair stepping & wall contact).
    let steps = (hdist / 0.85).ceil().clamp(1.0, 4.0) as usize;
    let dir_x = dx / hdist;
    let dir_y = dy / hdist;
    let mut cur = p + Vec3::new(0.0, 0.0, 0.03);
    let mut grazed_wall = false;
    for s in 1..=steps {
        let frac = s as f32 / steps as f32;
        let target = Vec3::new(p.x + dx * frac, p.y + dy * frac, p.z + (q.z - p.z) * frac);
        let disp = target - cur;
        let seg_hdist = disp.xy_len();
        let res = world.resolve_capsule(
            cur,
            disp,
            cfg.radius,
            cfg.standing_height,
            cfg.max_slope_cos,
            STEP_HEIGHT,
        );
        if res.hit_ceiling {
            return None;
        }
        let moved = res.feet - cur;
        let fwd_prog = moved.x * dir_x + moved.y * dir_y;
        if seg_hdist > 0.05 && fwd_prog < seg_hdist * 0.85 {
            return None;
        }
        // Verify capsule stayed aligned with the intended segment rather than deflecting around an obstacle.
        let rel_x = res.feet.x - p.x;
        let rel_y = res.feet.y - p.y;
        let lateral = (rel_x * (-dir_y) + rel_y * dir_x).abs();
        if lateral > 0.12 {
            return None;
        }
        if res.hit_wall {
            grazed_wall = true;
        }
        cur = res.feet;
    }
    if cur.dist(q) > 0.22 || (cur - q).xy_len() > 0.14 {
        return None;
    }
    // Cost bias away from wall-hugging/grazing edges so A* prefers hallway centers.
    let mid = (p + q) * 0.5 + Vec3::new(0.0, 0.0, 0.35);
    let side_dir = Vec3::new(-dir_y, dir_x, 0.0);
    let wall_probe = cfg.radius * 2.2;
    let mut wall_pen = if grazed_wall { 0.35 } else { 0.0 };
    if world.raycast(mid, side_dir, wall_probe).is_some() {
        wall_pen += 0.15;
    }
    if world.raycast(mid, -side_dir, wall_probe).is_some() {
        wall_pen += 0.15;
    }
    Some(wall_pen)
}

/// Checks whether walkable ground exists within `max_drop` below `pos` (`mp_bots.cpp:2657-2704`).
fn floor_supported(world: &CollisionMesh, pos: Vec3, max_drop: f32, max_slope_cos: f32) -> bool {
    let start = Vec3::new(pos.x, pos.y, pos.z + 0.35);
    world
        .raycast(start, Vec3::new(0.0, 0.0, -1.0), 0.35 + max_drop)
        .is_some_and(|h| h.normal.z >= max_slope_cos)
}

/// Capsule-verified direct shortcut test for early waypoint advancement
/// (`source/ai/actor_moving_ground.cpp:164-170` `actor_can_advance`, adapted to `CollisionMesh::resolve_capsule`).
fn can_walk_direct(world: &CollisionMesh, from: Vec3, to: Vec3, cfg: &BipedConfig) -> bool {
    let d = to - from;
    let hdist = d.xy_len();
    if hdist < 0.05 || hdist > 3.0 {
        return false;
    }
    if !body_ray_clear(
        world,
        from + Vec3::new(0.0, 0.0, 0.50),
        to + Vec3::new(0.0, 0.0, 0.50),
        cfg.radius * 0.90,
    ) {
        return false;
    }
    let mid = (from + to) * 0.5;
    if !floor_supported(world, mid, 1.2, cfg.max_slope_cos) {
        return false;
    }
    let res = world.resolve_capsule(
        from + Vec3::new(0.0, 0.0, 0.03),
        d,
        cfg.radius,
        cfg.standing_height,
        cfg.max_slope_cos,
        STEP_HEIGHT,
    );
    !res.hit_wall && !res.hit_ceiling && (res.feet - to).xy_len() <= 0.18
}

/// Probes player capsule movement along `yaw` for `dist` WU; returns `(progress_frac, no_wall_hit, floor_safe)`.
/// Adapts `source/ai/actor_moving.cpp:1138-1191` `actor_moving_can_move_along_vector` to `CollisionMesh`.
fn probe_capsule_dir(
    world: &CollisionMesh,
    pos: Vec3,
    height: f32,
    yaw: f32,
    dist: f32,
    check_ledge: bool,
    cfg: &BipedConfig,
) -> (f32, bool, bool) {
    let dir = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
    let res = world.resolve_capsule(
        pos + Vec3::new(0.0, 0.0, 0.02),
        dir * dist,
        cfg.radius,
        height,
        cfg.max_slope_cos,
        STEP_HEIGHT,
    );
    let moved = res.feet - pos;
    let prog = ((moved.x * dir.x + moved.y * dir.y) / dist).clamp(0.0, 1.0);
    let clear = !res.hit_wall && !res.hit_ceiling;
    let floor_safe = if check_ledge {
        let near_ok = floor_supported(world, res.feet, 2.4, cfg.max_slope_cos);
        let far_pt = pos + dir * (dist + 0.45);
        let far_ok = near_ok && floor_supported(world, far_pt, 3.0, cfg.max_slope_cos);
        far_ok
    } else {
        true
    };
    (prog, clear, floor_safe)
}

/// Near-obstacle capsule steering with side hysteresis so bots slide cleanly around walls/pillars
/// without walking into them or oscillating left-right (`mp_bots.cpp:6080-6148`, `actor_moving.cpp:3392-3489`).
#[allow(clippy::too_many_arguments)]
fn steer_clear_of_obstacles(
    world: &CollisionMesh,
    pos: Vec3,
    height: f32,
    base_yaw: f32,
    probe_dist: f32,
    check_ledge: bool,
    avoid_side: &mut f32,
    cfg: &BipedConfig,
) -> (f32, bool) {
    let (prog0, clear0, safe0) =
        probe_capsule_dir(world, pos, height, base_yaw, probe_dist, check_ledge, cfg);
    if clear0 && safe0 && prog0 >= 0.85 {
        return (base_yaw, false);
    }
    let s = if *avoid_side >= 0.0 { 1.0_f32 } else { -1.0_f32 };
    let offsets = [
        s * 0.45,
        -s * 0.45,
        s * 0.85,
        -s * 0.85,
        s * 1.25,
        -s * 1.25,
        s * 1.65,
        -s * 1.65,
        s * 2.20,
        -s * 2.20,
        std::f32::consts::PI,
    ];
    let mut best_yaw = base_yaw;
    let mut best_score = prog0 + if clear0 { 0.4 } else { 0.0 } + if safe0 { 2.0 } else { 0.0 };
    let mut best_off = 0.0_f32;
    for off in offsets {
        let cand_yaw = wrap_angle(base_yaw + off);
        let (prog, clear, safe) =
            probe_capsule_dir(world, pos, height, cand_yaw, probe_dist, check_ledge, cfg);
        let align_bonus = 0.25 * off.cos();
        let hyst_bonus = if off * s > 0.0 { 0.04 } else { 0.0 };
        let score =
            prog + if clear { 0.45 } else { 0.0 } + if safe { 2.0 } else { 0.0 } + align_bonus + hyst_bonus;
        if score > best_score {
            best_score = score;
            best_yaw = cand_yaw;
            best_off = off;
            if clear && safe && prog >= 0.90 && off.abs() <= 0.90 {
                break;
            }
        }
    }
    if best_off.abs() > 0.1 && best_off.abs() < 3.0 {
        *avoid_side = if best_off >= 0.0 { 1.0 } else { -1.0 };
    }
    (best_yaw, best_off.abs() > 0.01)
}

/// Waist-blocked + head-clear step test (`port/app/features/mp_bots.cpp:5449-5456`):
/// only jump over low obstacles, never hop repeatedly into tall walls.
fn is_jumpable_waist_obstacle(world: &CollisionMesh, pos: Vec3, yaw: f32) -> bool {
    let dir = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
    let waist_blocked = world
        .raycast(pos + Vec3::new(0.0, 0.0, 0.22), dir, 0.85)
        .is_some();
    let head_clear = world
        .raycast(pos + Vec3::new(0.0, 0.0, 0.68), dir, 1.05)
        .is_none();
    waist_blocked && head_clear
}

/// Picks the clearest floor-supported escape heading around a blocking wall (`mp_bots.cpp:5480-5514`).
fn pick_escape_heading(
    world: &CollisionMesh,
    pos: Vec3,
    height: f32,
    blocked_yaw: f32,
    avoid_side: f32,
    cfg: &BipedConfig,
) -> f32 {
    let s = if avoid_side >= 0.0 { 1.0_f32 } else { -1.0_f32 };
    let candidates = [
        s * 1.15,
        -s * 1.15,
        s * 1.85,
        -s * 1.85,
        s * 2.45,
        -s * 2.45,
        std::f32::consts::PI,
    ];
    let mut best_yaw = wrap_angle(blocked_yaw + s * 1.15);
    let mut best_score = f32::NEG_INFINITY;
    for off in candidates {
        let cand = wrap_angle(blocked_yaw + off);
        let (prog, clear, safe) = probe_capsule_dir(world, pos, height, cand, 1.15, true, cfg);
        let score = prog + if clear { 0.5 } else { 0.0 } + if safe { 2.0 } else { 0.0 };
        if score > best_score {
            best_score = score;
            best_yaw = cand;
        }
    }
    best_yaw
}
