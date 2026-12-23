use h3_sim::bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID};
use h3_sim::clock::DT;
use h3_sim::data::{load_h3c1, GuardianMeta, SandboxData};
use h3_sim::math::Vec3;
use h3_sim::physics::{
    step_biped_physics, BipedBody, CompiledLift, PhysicsStepEvents, PlayerInput, BTN_CROUCH,
    BTN_JUMP, STEP_HEIGHT,
};
use h3_sim::sandbox::{BipedConfig, CompiledSandbox};
use std::fs;
use std::path::{Path, PathBuf};

fn assets() -> Option<PathBuf> {
    let d = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .parent()?
        .join("web/assets");
    d.exists().then_some(d)
}

fn load_map(prefix: &str) -> Option<(CollisionMesh, GuardianMeta, CompiledSandbox)> {
    let d = assets()?;
    let coll_path = d.join(format!("{prefix}_collision.bin"));
    let meta_path = d.join(format!("{prefix}_meta.json"));
    if !coll_path.exists() || !meta_path.exists() {
        return None;
    }
    let coll = fs::read(coll_path).ok()?;
    let meta_bytes = fs::read(meta_path).ok()?;
    let sb_bytes = fs::read(d.join("sandbox_data.json")).ok()?;
    let models_bytes = fs::read(d.join("models_manifest.json")).ok()?;
    let bvh = load_h3c1(&coll, 500_000).ok()?;
    let meta = GuardianMeta::parse(&meta_bytes).ok()?;
    let sb_data = SandboxData::parse(&sb_bytes, &models_bytes).ok()?;
    let sb = CompiledSandbox::compile(&sb_data).ok()?;
    Some((bvh, meta, sb))
}

fn load_biped_config() -> Option<BipedConfig> {
    let d = assets()?;
    let sb_bytes = fs::read(d.join("sandbox_data.json")).ok()?;
    let models_bytes = fs::read(d.join("models_manifest.json")).ok()?;
    let sb_data = SandboxData::parse(&sb_bytes, &models_bytes).ok()?;
    let sb = CompiledSandbox::compile(&sb_data).ok()?;
    Some(sb.biped)
}

fn push_quad(tris: &mut Vec<CollisionTri>, a: Vec3, b: Vec3, c: Vec3, d: Vec3, flags: u16) {
    tris.push(CollisionTri::new(a, b, c, 0, flags));
    tris.push(CollisionTri::new(a, c, d, 0, flags));
}

fn step_idle(
    body: &mut BipedBody,
    cfg: &BipedConfig,
    bvh: &CollisionMesh,
    lifts: &[CompiledLift],
    kill_z: Option<f32>,
    buttons: u32,
    prev_buttons: u32,
) -> PhysicsStepEvents {
    let input = PlayerInput {
        yaw: body.yaw,
        buttons,
        prev_buttons,
        ..Default::default()
    };
    step_biped_physics(body, &input, cfg, bvh, lifts, &[], kill_z, 0.0, 0.0, None)
}

#[allow(clippy::too_many_arguments)]
fn step_move(
    body: &mut BipedBody,
    cfg: &BipedConfig,
    bvh: &CollisionMesh,
    lifts: &[CompiledLift],
    kill_z: Option<f32>,
    yaw: f32,
    move_fwd: f32,
    move_right: f32,
    buttons: u32,
    prev_buttons: u32,
) -> PhysicsStepEvents {
    let input = PlayerInput {
        move_fwd,
        move_right,
        yaw,
        buttons,
        prev_buttons,
        ..Default::default()
    };
    step_biped_physics(body, &input, cfg, bvh, lifts, &[], kill_z, 0.0, 0.0, None)
}

/// Vertical clearance between capsule bottom (`feet.z`) and the sloped plane directly
/// beneath `(feet.x, feet.y)` when a sphere of `radius` rests tangent to a plane of normal `n`.
/// Matches `source/units/bipeds.cpp:674-695,2585-2587`.
fn expected_slope_feet_clearance(radius: f32, normal_z: f32) -> f32 {
    let nz = normal_z.clamp(0.1, 1.0);
    radius * (1.0 / nz - 1.0)
}

struct WallProbe {
    start: Vec3,
    into_wall: Vec3,
    tangent: Vec3,
    wall_pos: Vec3,
    perp_dist: f32,
}

fn find_spawn_facing_wall(
    bvh: &CollisionMesh,
    meta: &GuardianMeta,
    cfg: &BipedConfig,
) -> Option<WallProbe> {
    for sp in &meta.spawns {
        let rest = bvh.resolve_capsule(
            sp.position + Vec3::new(0.0, 0.0, 0.01),
            Vec3::ZERO,
            cfg.radius,
            cfg.standing_height,
            cfg.max_slope_cos,
            0.0,
        );
        if rest.hit_ceiling || (rest.feet - sp.position).xy_len() > 0.03 {
            continue;
        }
        if bvh
            .raycast(
                sp.position + Vec3::new(0.0, 0.0, 0.1),
                Vec3::UP,
                cfg.standing_height + 0.5,
            )
            .is_some()
        {
            continue;
        }
        for ang_i in 0..32 {
            let yaw = (ang_i as f32) * std::f32::consts::TAU / 32.0;
            let ray_dir = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
            let probe_origin = sp.position + Vec3::new(0.0, 0.0, cfg.crouching_height * 0.7);
            let Some(hit) = bvh.raycast(probe_origin, ray_dir, 1.8) else {
                continue;
            };
            if hit.t < 0.45 || hit.t > 1.6 || hit.normal.z.abs() > 0.15 {
                continue;
            }
            let into_wall = Vec3::new(-hit.normal.x, -hit.normal.y, 0.0).normalize_or_zero();
            if into_wall == Vec3::ZERO || into_wall.dot(ray_dir) < 0.85 {
                continue;
            }
            // Re-cast directly perpendicular into the wall plane and check wide/tall wall continuity.
            let Some(perp_hit) = bvh.raycast(probe_origin, into_wall, 1.8) else {
                continue;
            };
            if perp_hit.t < 0.42 || perp_hit.t > 1.6 || perp_hit.normal.z.abs() > 0.15 {
                continue;
            }
            let tangent = Vec3::new(-into_wall.y, into_wall.x, 0.0);
            let wide_ok = [-0.25_f32, 0.25].iter().all(|&lat| {
                let o = sp.position + tangent * lat + Vec3::new(0.0, 0.0, 0.35);
                bvh.raycast(o, into_wall, perp_hit.t + 0.15)
                    .is_some_and(|h| (h.t - perp_hit.t).abs() < 0.08 && h.normal.z.abs() < 0.15)
            });
            if !wide_ok {
                continue;
            }
            let high_ok = bvh
                .raycast(
                    sp.position + Vec3::new(0.0, 0.0, cfg.standing_height + 0.15),
                    into_wall,
                    perp_hit.t + 0.15,
                )
                .is_some_and(|h| (h.t - perp_hit.t).abs() < 0.08 && h.normal.z.abs() < 0.15);
            let low_ok = bvh
                .raycast(
                    sp.position + Vec3::new(0.0, 0.0, 0.12),
                    into_wall,
                    perp_hit.t + 0.15,
                )
                .is_some_and(|h| (h.t - perp_hit.t).abs() < 0.08 && h.normal.z.abs() < 0.15);
            if !high_ok || !low_ok {
                continue;
            }
            let near_wall = sp.position + into_wall * (perp_hit.t - cfg.radius - 0.04).max(0.1);
            let Some((gz, gn)) = bvh.ground_height_below(near_wall + Vec3::new(0.0, 0.0, 0.2), 0.5)
            else {
                continue;
            };
            if (gz - sp.position.z).abs() > 0.05 || gn.z < 0.94 {
                continue;
            }
            if bvh
                .raycast(
                    near_wall + Vec3::new(0.0, 0.0, 0.1),
                    Vec3::UP,
                    cfg.standing_height + 0.5,
                )
                .is_some()
            {
                continue;
            }
            return Some(WallProbe {
                start: rest.feet,
                into_wall,
                tangent,
                wall_pos: perp_hit.pos,
                perp_dist: (perp_hit.pos - rest.feet).dot(into_wall),
            });
        }
    }
    None
}

fn find_playable_ramp_probe(
    bvh: &CollisionMesh,
    meta: &GuardianMeta,
    cfg: &BipedConfig,
) -> Option<(Vec3, f32, Vec3)> {
    // Restrict to walkable non-flat triangles within playable spawn proximity and continuous slope ahead.
    let mut best: Option<(f32, Vec3, f32, Vec3)> = None;
    for tri in &bvh.tris {
        if tri.normal.z < cfg.max_slope_cos + 0.12 || tri.normal.z > 0.965 {
            continue;
        }
        let area = (tri.b - tri.a).cross(tri.c - tri.a).len() * 0.5;
        if area < 0.30 {
            continue;
        }
        let c = tri.centroid();
        if c.z < meta.kill_drop_top_z + 0.8 {
            continue;
        }
        // Keep probe inside the playable arena near spawns (not distant background cliffs).
        let near_spawn = meta
            .spawns
            .iter()
            .any(|s| (s.position - c).xy_len() < 10.0 && (s.position.z - c.z).abs() < 3.0);
        if !near_spawn {
            continue;
        }
        let uphill_xy = Vec3::new(-tri.normal.x, -tri.normal.y, 0.0).normalize_or_zero();
        if uphill_xy == Vec3::ZERO {
            continue;
        }
        let start = c + Vec3::new(
            0.0,
            0.0,
            expected_slope_feet_clearance(cfg.radius, tri.normal.z),
        );
        let rest = bvh.resolve_capsule(
            start + Vec3::new(0.0, 0.0, 0.02),
            Vec3::ZERO,
            cfg.radius,
            cfg.standing_height,
            cfg.max_slope_cos,
            0.0,
        );
        if rest.hit_ceiling || rest.hit_wall || (rest.feet - start).xy_len() > 0.04 {
            continue;
        }
        // Require continuous walkable slope across 0.4, 0.8, and 1.2 WU uphill with open headroom.
        let mut continuous = true;
        let mut prev_z = c.z;
        for step_d in [0.4_f32, 0.8, 1.2] {
            let p = c + uphill_xy * step_d;
            let Some((az, an)) = bvh.ground_height_below(Vec3::new(p.x, p.y, prev_z + 1.0), 1.8)
            else {
                continuous = false;
                break;
            };
            if az <= prev_z + 0.03
                || az > prev_z + 0.45
                || an.z < cfg.max_slope_cos + 0.08
                || bvh
                    .raycast(
                        Vec3::new(p.x, p.y, az + 0.1),
                        Vec3::UP,
                        cfg.standing_height + 0.5,
                    )
                    .is_some()
            {
                continuous = false;
                break;
            }
            prev_z = az;
        }
        if !continuous {
            continue;
        }
        let yaw = uphill_xy.y.atan2(uphill_xy.x);
        let score = (prev_z - c.z) + area.min(3.0) * 0.2;
        if best.as_ref().is_none_or(|b| score > b.0) {
            best = Some((score, rest.feet, yaw, tri.normal));
        }
    }
    best.map(|(_, pos, yaw, n)| (pos, yaw, n))
}

fn find_open_spawn(bvh: &CollisionMesh, meta: &GuardianMeta) -> Option<(Vec3, f32)> {
    for sp in &meta.spawns {
        if bvh
            .raycast(sp.position + Vec3::new(0.0, 0.0, 0.1), Vec3::UP, 2.5)
            .is_some()
        {
            continue;
        }
        let Some((gz, gn)) = bvh.ground_height_below(sp.position + Vec3::new(0.0, 0.0, 0.05), 0.2)
        else {
            continue;
        };
        if (gz - sp.position.z).abs() > 0.02 || gn.z < 0.98 {
            continue;
        }
        let dir = Vec3::new(sp.yaw.cos(), sp.yaw.sin(), 0.0);
        if bvh
            .raycast(sp.position + Vec3::new(0.0, 0.0, 0.4), dir, 1.8)
            .is_some()
        {
            continue;
        }
        if bvh
            .ground_height_below(sp.position + dir * 1.2 + Vec3::new(0.0, 0.0, 0.3), 0.6)
            .is_none_or(|(z2, n2)| (z2 - gz).abs() > 0.05 || n2.z < 0.95)
        {
            continue;
        }
        return Some((sp.position, sp.yaw));
    }
    None
}

fn find_invisible_player_wall(
    bvh: &CollisionMesh,
    meta: &GuardianMeta,
    cfg: &BipedConfig,
) -> Option<(Vec3, Vec3, Vec3, Vec3)> {
    for tri in &bvh.tris {
        if ((tri.flags >> 8) & 2) == 0 || tri.normal.z.abs() > 0.25 {
            continue;
        }
        let area = (tri.b - tri.a).cross(tri.c - tri.a).len() * 0.5;
        if area < 0.25 {
            continue;
        }
        let c = tri.centroid();
        if c.z < meta.kill_drop_top_z + 0.5 {
            continue;
        }
        let n_xy = Vec3::new(tri.normal.x, tri.normal.y, 0.0).normalize_or_zero();
        if n_xy == Vec3::ZERO {
            continue;
        }
        for sign in [1.0_f32, -1.0_f32] {
            let side_n = n_xy * sign;
            let approach_dir = -side_n;
            let start_xy = c + side_n * 0.85;
            let ray_from = Vec3::new(start_xy.x, start_xy.y, c.z);
            let ray_to = c - side_n * 0.35;
            let Some(full_hit) = bvh.raycast(ray_from, approach_dir, 1.15) else {
                continue;
            };
            if (full_hit.t - 0.85).abs() > 0.08 {
                continue;
            }
            if let Some(proj_hit) = bvh.projectile_ray(ray_from, approach_dir, 1.15) {
                if (proj_hit.t - full_hit.t).abs() < 0.15 {
                    continue;
                }
            }
            if !bvh.has_los(ray_from, ray_to) {
                continue;
            }
            let Some((gz, gn)) =
                bvh.ground_height_below(Vec3::new(start_xy.x, start_xy.y, c.z + 0.5), 1.5)
            else {
                continue;
            };
            if gn.z < cfg.max_slope_cos || gz < meta.kill_drop_top_z + 0.2 {
                continue;
            }
            let mid_z = gz + cfg.standing_height * 0.5;
            let Some(mid_hit) =
                bvh.raycast(Vec3::new(start_xy.x, start_xy.y, mid_z), approach_dir, 1.05)
            else {
                continue;
            };
            if (mid_hit.t - 0.85).abs() > 0.12 {
                continue;
            }
            if let Some(p_mid) =
                bvh.projectile_ray(Vec3::new(start_xy.x, start_xy.y, mid_z), approach_dir, 1.05)
            {
                if p_mid.t < mid_hit.t + 0.15 {
                    continue;
                }
            }
            let start = Vec3::new(start_xy.x, start_xy.y, gz);
            let rest = bvh.resolve_capsule(
                start + Vec3::new(0.0, 0.0, 0.02),
                Vec3::ZERO,
                cfg.radius,
                cfg.standing_height,
                cfg.max_slope_cos,
                0.0,
            );
            if rest.hit_ceiling || rest.hit_wall || (rest.feet - start).xy_len() > 0.05 {
                continue;
            }
            return Some((rest.feet, approach_dir, mid_hit.pos, side_n));
        }
    }
    None
}

fn check_map_spawns_and_floor_clearance(prefix: &str) {
    let Some((bvh, meta, sb)) = load_map(prefix) else {
        eprintln!("skipping {prefix}: assets missing");
        return;
    };
    let cfg = &sb.biped;
    let lifts = CompiledLift::from_placements(&meta.lifts);

    assert!((cfg.radius - 0.175).abs() < 1e-4);
    assert!((cfg.standing_height - 0.725).abs() < 1e-4);
    assert!((cfg.crouching_height - 0.50).abs() < 1e-4);
    assert!(cfg.crouching_height > 2.0 * cfg.radius);
    assert!(cfg.standing_eye < cfg.standing_height && cfg.crouching_eye < cfg.crouching_height);

    let mut max_spawn_gap = 0.0_f32;
    let mut max_settled_drift_xy = 0.0_f32;
    let mut max_floor_err = 0.0_f32;
    let mut ungrounded_spawns = Vec::new();
    let mut stuck_crouch_spawns = Vec::new();

    for (i, sp) in meta.spawns.iter().enumerate() {
        let (gz, gn) = bvh
            .ground_height_below(sp.position + Vec3::new(0.0, 0.0, 0.15), 0.5)
            .unwrap_or_else(|| {
                panic!("{prefix} spawn {i} at {:?} has no floor below", sp.position)
            });
        assert!(
            gn.z >= cfg.max_slope_cos,
            "{prefix} spawn {i} floor normal {gn:?} steeper than max_slope_cos {}",
            cfg.max_slope_cos
        );
        max_spawn_gap = max_spawn_gap.max((sp.position.z - gz).abs());

        let mut body = BipedBody::new(sp.position, sp.yaw);
        let mut settled_anchor = sp.position;
        for t in 0..30 {
            let ev = step_idle(
                &mut body,
                cfg,
                &bvh,
                &lifts,
                Some(meta.kill_drop_top_z),
                0,
                0,
            );
            assert!(!ev.hit_kill_z, "{prefix} spawn {i} hit kill_z while idle");
            assert!(
                body.pos.x.is_finite() && body.pos.y.is_finite() && body.pos.z.is_finite(),
                "{prefix} spawn {i} produced non-finite position"
            );
            if t == 9 {
                settled_anchor = body.pos;
            }
        }
        if !body.grounded {
            ungrounded_spawns.push((i, sp.position, body.pos, body.vel));
        }
        max_settled_drift_xy = max_settled_drift_xy.max((body.pos - settled_anchor).xy_len());

        let (settled_gz, settled_gn) = bvh
            .ground_height_below(body.pos + Vec3::new(0.0, 0.0, 0.15), 0.5)
            .unwrap_or_else(|| panic!("{prefix} spawn {i} lost floor after settling"));
        let expected_clear = expected_slope_feet_clearance(cfg.radius, settled_gn.z);
        let actual_clear = body.pos.z - settled_gz;
        let err = (actual_clear - expected_clear).abs();
        max_floor_err = max_floor_err.max(err);
        assert!(
            actual_clear >= -0.008 && err <= 0.015,
            "{prefix} spawn {i} floor clearance mismatch: actual={actual_clear:.4}, expected={expected_clear:.4}, gn={settled_gn:?}"
        );

        let low_ceil = bvh.raycast(
            body.pos + Vec3::new(0.0, 0.0, 0.1),
            Vec3::UP,
            cfg.standing_height + 0.15,
        );
        if low_ceil.is_none() && body.grounded {
            for t in 0..10 {
                let prev = if t == 0 { 0 } else { BTN_CROUCH };
                step_idle(&mut body, cfg, &bvh, &lifts, None, BTN_CROUCH, prev);
            }
            assert!(
                (body.crouch_frac - 1.0).abs() < 1e-4,
                "{prefix} spawn {i} failed to reach full crouch: {}",
                body.crouch_frac
            );
            for t in 0..12 {
                let prev = if t == 0 { BTN_CROUCH } else { 0 };
                step_idle(&mut body, cfg, &bvh, &lifts, None, 0, prev);
            }
            if body.crouch_frac > 1e-3 {
                stuck_crouch_spawns.push((i, body.pos, body.crouch_frac));
            }
        }
    }

    eprintln!(
        "[{prefix}] spawns={} max_spawn_gap={max_spawn_gap:.4} max_settled_drift_xy={max_settled_drift_xy:.6} max_floor_err={max_floor_err:.4} ungrounded={} stuck_crouch={}",
        meta.spawns.len(),
        ungrounded_spawns.len(),
        stuck_crouch_spawns.len()
    );
    assert!(
        ungrounded_spawns.is_empty(),
        "{prefix} ungrounded spawns: {ungrounded_spawns:?}"
    );
    assert!(
        max_spawn_gap <= 0.15,
        "{prefix} initial spawn-to-floor gap exceeded 0.15 WU: {max_spawn_gap:.4}"
    );
    assert!(
        max_settled_drift_xy <= 0.01,
        "{prefix} settled idle horizontal drift exceeded 0.01 WU: {max_settled_drift_xy:.5}"
    );
    assert!(
        stuck_crouch_spawns.is_empty(),
        "{prefix} open spawns stuck crouched: {stuck_crouch_spawns:?}"
    );
}

#[test]
fn guardian_and_valhalla_capsule_consistency_and_floor_clearance() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    // Analytic capsule-on-slope floor clearance check on a 35-degree walkable ramp (uphill + downhill).
    let slope_angle = 35.0_f32.to_radians();
    let mut rtris = Vec::new();
    push_quad(
        &mut rtris,
        Vec3::new(-4.0, -4.0, 0.0),
        Vec3::new(0.0, -4.0, 0.0),
        Vec3::new(0.0, 4.0, 0.0),
        Vec3::new(-4.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut rtris,
        Vec3::new(0.0, -4.0, 0.0),
        Vec3::new(4.0 * slope_angle.cos(), -4.0, 4.0 * slope_angle.sin()),
        Vec3::new(4.0 * slope_angle.cos(), 4.0, 4.0 * slope_angle.sin()),
        Vec3::new(0.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    let rmesh = CollisionMesh::new(rtris);
    let exp_clear = expected_slope_feet_clearance(cfg.radius, slope_angle.cos());

    let mut rb = BipedBody::new(Vec3::new(-0.5, 0.0, 0.0), 0.0);
    for _ in 0..40 {
        step_move(&mut rb, &cfg, &rmesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    let (gz_up, _) = rmesh
        .ground_height_below(rb.pos + Vec3::new(0.0, 0.0, 0.2), 1.0)
        .expect("ramp below uphill");
    assert!(
        rb.grounded && ((rb.pos.z - gz_up) - exp_clear).abs() < 2e-3,
        "uphill 35-deg ramp clearance mismatch: actual={:.5}, expected={exp_clear:.5}",
        rb.pos.z - gz_up
    );
    for _ in 0..25 {
        step_move(
            &mut rb,
            &cfg,
            &rmesh,
            &[],
            None,
            std::f32::consts::PI,
            1.0,
            0.0,
            0,
            0,
        );
    }
    let (gz_dn, _) = rmesh
        .ground_height_below(rb.pos + Vec3::new(0.0, 0.0, 0.2), 1.0)
        .expect("ramp below downhill");
    assert!(
        rb.grounded && ((rb.pos.z - gz_dn) - exp_clear).abs() < 2e-3,
        "downhill 35-deg ramp clearance mismatch: actual={:.5}, expected={exp_clear:.5}",
        rb.pos.z - gz_dn
    );

    check_map_spawns_and_floor_clearance("guardian");
    check_map_spawns_and_floor_clearance("valhalla");
}

fn check_map_walls_sliding_and_ramps(prefix: &str) {
    let Some((bvh, meta, sb)) = load_map(prefix) else {
        return;
    };
    let cfg = &sb.biped;
    let lifts = CompiledLift::from_placements(&meta.lifts);

    // 1. Real vertical wall: direct stop, oblique tangent slide, and wall-contact uncrouch.
    let wp = find_spawn_facing_wall(&bvh, &meta, cfg)
        .unwrap_or_else(|| panic!("{prefix}: could not locate spawn facing flat vertical wall"));
    let wall_yaw = wp.into_wall.y.atan2(wp.into_wall.x);
    eprintln!(
        "[{prefix}] wall probe: start={:?}, perp_dist={:.3}, wall_pos={:?}",
        wp.start, wp.perp_dist, wp.wall_pos
    );

    let mut direct = BipedBody::new(wp.start, wall_yaw);
    for _ in 0..60 {
        step_move(
            &mut direct,
            cfg,
            &bvh,
            &lifts,
            None,
            wall_yaw,
            1.0,
            0.0,
            0,
            0,
        );
    }
    let direct_pen = (direct.pos - wp.start).dot(wp.into_wall);
    assert!(
        direct_pen <= wp.perp_dist - cfg.radius + 0.025,
        "{prefix} direct walk penetrated wall: along_n={direct_pen:.4}, perp_dist={:.4}, r={}",
        wp.perp_dist,
        cfg.radius
    );
    assert!(
        direct_pen >= wp.perp_dist - cfg.radius - 0.15,
        "{prefix} direct walk stalled prematurely before wall: along_n={direct_pen:.4}, expected ~{:.4}",
        wp.perp_dist - cfg.radius
    );
    assert!(
        (direct.pos.z - wp.start.z).abs() < 0.08 && direct.grounded,
        "{prefix} direct wall contact broke grounding or climbed: dz={:.4}, grounded={}",
        direct.pos.z - wp.start.z,
        direct.grounded
    );

    let mut best_slide = 0.0_f32;
    for side in [1.0_f32, -1.0_f32] {
        let mut b = BipedBody::new(wp.start, wall_yaw);
        let slide_yaw = wall_yaw + side * std::f32::consts::FRAC_PI_4;
        for _ in 0..40 {
            step_move(&mut b, cfg, &bvh, &lifts, None, slide_yaw, 1.0, 0.0, 0, 0);
            let lat = (b.pos - wp.start).dot(wp.tangent);
            // Check wall clearance wherever this finite wall plane still extends ahead of the player.
            let probe_origin = wp.start + wp.tangent * lat + Vec3::new(0.0, 0.0, 0.35);
            if let Some(h) = bvh.raycast(probe_origin, wp.into_wall, wp.perp_dist + 0.12) {
                if (h.t - wp.perp_dist).abs() < 0.08 && h.normal.z.abs() < 0.15 {
                    let along_n = (b.pos - wp.start).dot(wp.into_wall);
                    assert!(
                        along_n <= h.t - cfg.radius + 0.03,
                        "{prefix} oblique slide penetrated wall plane: along_n={along_n:.4}, local_wall_t={:.4}",
                        h.t
                    );
                }
            }
        }
        best_slide = best_slide.max((b.pos - wp.start).dot(wp.tangent).abs());
    }
    eprintln!("[{prefix}] wall slide tangential travel={best_slide:.3} WU");
    assert!(
        best_slide > 0.45,
        "{prefix} failed to slide smoothly along wall (max tangential={best_slide:.3} WU)"
    );

    // Crouch pressed against open-sky wall then release crouch: must stand back up cleanly.
    let mut cw = BipedBody::new(wp.start, wall_yaw);
    for t in 0..45 {
        let prev = if t == 0 { 0 } else { BTN_CROUCH };
        step_move(
            &mut cw, cfg, &bvh, &lifts, None, wall_yaw, 1.0, 0.0, BTN_CROUCH, prev,
        );
    }
    assert!((cw.crouch_frac - 1.0).abs() < 1e-4);
    for t in 0..15 {
        let prev = if t == 0 { BTN_CROUCH } else { 0 };
        step_move(
            &mut cw, cfg, &bvh, &lifts, None, wall_yaw, 1.0, 0.0, 0, prev,
        );
    }
    assert!(
        cw.crouch_frac <= 1e-3,
        "{prefix} stuck crouched against single open-sky wall: crouch_frac={:.4}",
        cw.crouch_frac
    );

    // 2. Real playable walkable ramp near spawns: uphill climb, continuous grounding, slope uncrouch.
    let (rstart, ryaw, rnormal) = find_playable_ramp_probe(&bvh, &meta, cfg)
        .unwrap_or_else(|| panic!("{prefix}: could not locate playable ramp near spawns"));
    let mut rb = BipedBody::new(rstart, ryaw);
    let mut grounded_ticks = 0u32;
    for _ in 0..16 {
        step_move(&mut rb, cfg, &bvh, &lifts, None, ryaw, 1.0, 0.0, 0, 0);
        if rb.grounded {
            grounded_ticks += 1;
        }
    }
    let climb_dz = rb.pos.z - rstart.z;
    let climb_xy = (rb.pos - rstart).xy_len();
    eprintln!(
        "[{prefix}] playable ramp: start={rstart:?}, normal={rnormal:?}, dz={climb_dz:.3}, xy={climb_xy:.3}, grounded={grounded_ticks}/16"
    );
    assert!(
        climb_dz > 0.12 && climb_xy > 0.4 && grounded_ticks >= 14,
        "{prefix} ramp climb regression: dz={climb_dz:.3}, xy={climb_xy:.3}, grounded={grounded_ticks}/16"
    );
    for t in 0..10 {
        let prev = if t == 0 { 0 } else { BTN_CROUCH };
        step_move(
            &mut rb, cfg, &bvh, &lifts, None, ryaw, 0.4, 0.0, BTN_CROUCH, prev,
        );
    }
    for t in 0..15 {
        let prev = if t == 0 { BTN_CROUCH } else { 0 };
        step_move(&mut rb, cfg, &bvh, &lifts, None, ryaw, 0.4, 0.0, 0, prev);
    }
    assert!(
        rb.crouch_frac <= 1e-3,
        "{prefix} failed to uncrouch on playable ramp: crouch_frac={:.4}",
        rb.crouch_frac
    );
}

#[test]
fn guardian_and_valhalla_walls_sliding_and_ramps() {
    check_map_walls_sliding_and_ramps("guardian");
    check_map_walls_sliding_and_ramps("valhalla");
}

fn check_map_jump_crouch_jump_and_landing(prefix: &str) {
    let Some((bvh, meta, sb)) = load_map(prefix) else {
        return;
    };
    let cfg = &sb.biped;
    let lifts = CompiledLift::from_placements(&meta.lifts);

    let (start, yaw) = find_open_spawn(&bvh, &meta)
        .unwrap_or_else(|| panic!("{prefix}: could not find open flat spawn for jump test"));

    let mut body = BipedBody::new(start, yaw);
    let mut jumped = false;
    let mut landed = false;
    let mut max_z = start.z;
    let mut land_vel = 0.0_f32;
    for t in 0..60 {
        let btns = if t == 1 { BTN_JUMP } else { 0 };
        let prev = if t == 2 { BTN_JUMP } else { 0 };
        let ev = step_idle(&mut body, cfg, &bvh, &lifts, None, btns, prev);
        if ev.jumped {
            jumped = true;
            assert!(!body.grounded, "{prefix} still grounded on jump tick");
        }
        max_z = max_z.max(body.pos.z);
        if ev.landed_vel > 0.0 {
            landed = true;
            land_vel = ev.landed_vel;
            break;
        }
    }
    let rise = max_z - start.z;
    eprintln!(
        "[{prefix}] jump: rise={rise:.4} WU, land_vel={land_vel:.3} WU/s, end_dz={:.5}",
        body.pos.z - start.z
    );
    assert!(
        jumped && landed,
        "{prefix} jump did not complete takeoff+landing"
    );
    assert!(
        (1.10..=1.18).contains(&rise),
        "{prefix} standing jump rise {rise:.4} outside [1.10, 1.18]"
    );
    assert!(land_vel > 2.5, "{prefix} landed_vel too low: {land_vel:.3}");
    assert!(
        body.grounded && (body.pos.z - start.z).abs() < 0.015,
        "{prefix} landing floor clearance error: dz={:.4}, grounded={}",
        body.pos.z - start.z,
        body.grounded
    );

    // Airborne crouch-jump: tuck feet without raising apex head height.
    let mut cj = BipedBody::new(start, yaw);
    let mut max_feet_cj = start.z;
    let mut max_head_cj = start.z + cfg.standing_height;
    let standing_max_head = max_z + cfg.standing_height;
    for t in 0..60 {
        let btns = match t {
            1 => BTN_JUMP,
            15..=40 => BTN_CROUCH,
            _ => 0,
        };
        let prev = match t {
            2 => BTN_JUMP,
            16..=41 => BTN_CROUCH,
            _ => 0,
        };
        step_idle(&mut cj, cfg, &bvh, &lifts, None, btns, prev);
        max_feet_cj = max_feet_cj.max(cj.pos.z);
        max_head_cj = max_head_cj.max(cj.pos.z + cj.height(cfg));
    }
    let feet_gain = max_feet_cj - max_z;
    let expected_tuck = cfg.standing_height - cfg.crouching_height;
    assert!(
        (feet_gain - expected_tuck).abs() < 0.05,
        "{prefix} crouch-jump feet tuck {feet_gain:.4} != expected {expected_tuck:.4}"
    );
    assert!(
        (max_head_cj - standing_max_head).abs() < 0.03,
        "{prefix} crouch-jump shifted apex head height by {:.4}",
        max_head_cj - standing_max_head
    );
    assert!(
        cj.grounded && (cj.pos.z - start.z).abs() < 0.015,
        "{prefix} crouch-jump landing failed: dz={:.4}, grounded={}",
        cj.pos.z - start.z,
        cj.grounded
    );
}

#[test]
fn guardian_and_valhalla_jump_crouch_jump_and_landing() {
    check_map_jump_crouch_jump_and_landing("guardian");
    check_map_jump_crouch_jump_and_landing("valhalla");

    // Jump under a low ceiling (z = 1.0): arrest upward motion without ceiling tunneling, land cleanly.
    let Some(cfg) = load_biped_config() else {
        return;
    };
    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-3.0, -3.0, 0.0),
        Vec3::new(3.0, -3.0, 0.0),
        Vec3::new(3.0, 3.0, 0.0),
        Vec3::new(-3.0, 3.0, 0.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(-3.0, -3.0, 1.0),
        Vec3::new(-3.0, 3.0, 1.0),
        Vec3::new(3.0, 3.0, 1.0),
        Vec3::new(3.0, -3.0, 1.0),
        TRI_FLAG_SOLID,
    );
    let mesh = CollisionMesh::new(tris);
    let mut b = BipedBody::new(Vec3::ZERO, 0.0);
    let mut landed = false;
    for t in 0..40 {
        let btns = if t == 1 { BTN_JUMP } else { 0 };
        let prev = if t == 2 { BTN_JUMP } else { 0 };
        let ev = step_idle(&mut b, &cfg, &mesh, &[], None, btns, prev);
        assert!(
            b.pos.z + b.height(&cfg) <= 1.005 && b.pos.z >= -0.005,
            "ceiling-arrested jump clipped at tick {t}: feet_z={:.4}, head_z={:.4}",
            b.pos.z,
            b.pos.z + b.height(&cfg)
        );
        if ev.landed_vel > 0.0 {
            landed = true;
        }
    }
    assert!(landed && b.grounded && b.pos.z.abs() < 0.005);
}

#[test]
fn invisible_player_only_walls_remain_solid_to_bipeds() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    // 1. Constructed invisible player-only wall (H3C1 upper-byte bit 1 => 2 << 8).
    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -4.0, 0.0),
        Vec3::new(6.0, -4.0, 0.0),
        Vec3::new(6.0, 4.0, 0.0),
        Vec3::new(-4.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(1.5, 4.0, 0.0),
        Vec3::new(1.5, -4.0, 0.0),
        Vec3::new(1.5, -4.0, 3.0),
        Vec3::new(1.5, 4.0, 3.0),
        TRI_FLAG_SOLID | (2u16 << 8),
    );
    let fixture = CollisionMesh::new(tris);

    let ray_from = Vec3::new(0.0, 0.0, 0.4);
    let ray_to = Vec3::new(3.0, 0.0, 0.4);
    let plus_x = Vec3::new(1.0, 0.0, 0.0);
    assert!(fixture.raycast(ray_from, plus_x, 3.0).is_some());
    assert!(fixture.projectile_ray(ray_from, plus_x, 3.0).is_none());
    assert!(fixture.observer_ray(ray_from, plus_x, 3.0).is_none());
    assert!(fixture.has_los(ray_from, ray_to));

    let mut body = BipedBody::new(Vec3::ZERO, 0.0);
    for _ in 0..60 {
        step_move(&mut body, &cfg, &fixture, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        body.pos.x <= 1.5 - cfg.radius + 0.015,
        "biped walked through invisible player-only wall fixture: x={:.4}",
        body.pos.x
    );

    // 2. Real invisible player-only walls on BOTH Guardian and Valhalla.
    for prefix in ["guardian", "valhalla"] {
        let Some((bvh, meta, sb)) = load_map(prefix) else {
            continue;
        };
        let invis_count = bvh
            .tris
            .iter()
            .filter(|t| ((t.flags >> 8) & 2) != 0)
            .count();
        assert!(
            invis_count > 0,
            "{prefix} missing invisible player-only triangles"
        );
        let (start, dir, wall_pos, side_n) = find_invisible_player_wall(&bvh, &meta, &sb.biped)
            .unwrap_or_else(|| {
                panic!("{prefix}: could not locate testable invisible player-only wall")
            });
        let yaw = dir.y.atan2(dir.x);
        let wall_d = (wall_pos - start).dot(dir);
        eprintln!(
            "[{prefix}] invisible player-only wall: count={invis_count}, start={start:?}, wall_d={wall_d:.3}, side_n={side_n:?}"
        );

        let mid_from = start + Vec3::new(0.0, 0.0, sb.biped.standing_height * 0.5);
        assert!(bvh.raycast(mid_from, dir, wall_d + 0.2).is_some());
        let camera = bvh.observer_ray(mid_from, dir, wall_d + 0.15);
        let proj = bvh.projectile_ray(mid_from, dir, wall_d + 0.15);
        assert_eq!(camera, proj, "{prefix} camera stopped at a player-only wall");
        assert!(
            proj.is_none_or(|h| h.t > wall_d + 0.1),
            "{prefix} projectile_ray blocked by invisible player-only wall: {proj:?}"
        );

        let lifts = CompiledLift::from_placements(&meta.lifts);
        let mut map_body = BipedBody::new(start, yaw);
        for _ in 0..60 {
            step_move(
                &mut map_body,
                &sb.biped,
                &bvh,
                &lifts,
                None,
                yaw,
                1.0,
                0.0,
                0,
                0,
            );
        }
        let traveled = (map_body.pos - start).dot(dir);
        assert!(
            traveled <= wall_d - sb.biped.radius + 0.03,
            "{prefix} biped passed through real invisible player-only wall: traveled={traveled:.4}, wall_d={wall_d:.4}"
        );
    }
}

#[test]
fn crouch_grounded_low_ceiling_tunnel_and_overhang() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    let ceiling_z = 0.60_f32;
    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -4.0, 0.0),
        Vec3::new(8.0, -4.0, 0.0),
        Vec3::new(8.0, 4.0, 0.0),
        Vec3::new(-4.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(1.0, -4.0, ceiling_z),
        Vec3::new(1.0, 4.0, ceiling_z),
        Vec3::new(5.0, 4.0, ceiling_z),
        Vec3::new(5.0, -4.0, ceiling_z),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(1.0, 4.0, ceiling_z),
        Vec3::new(1.0, -4.0, ceiling_z),
        Vec3::new(1.0, -4.0, 2.0),
        Vec3::new(1.0, 4.0, 2.0),
        TRI_FLAG_SOLID,
    );
    let mesh = CollisionMesh::new(tris);

    // 1. Crouch/uncrouch timing in open air.
    let expected_ticks = (cfg.crouch_transition_time / DT).ceil() as u32;
    let mut body = BipedBody::new(Vec3::new(-1.0, 0.0, 0.0), 0.0);
    for t in 0..expected_ticks {
        step_idle(
            &mut body,
            &cfg,
            &mesh,
            &[],
            None,
            BTN_CROUCH,
            if t == 0 { 0 } else { BTN_CROUCH },
        );
    }
    assert!((body.crouch_frac - 1.0).abs() < 1e-4);
    assert!((body.height(&cfg) - cfg.crouching_height).abs() < 1e-4);
    assert!((body.eye_height(&cfg) - cfg.crouching_eye).abs() < 1e-4);
    for t in 0..expected_ticks {
        step_idle(
            &mut body,
            &cfg,
            &mesh,
            &[],
            None,
            0,
            if t == 0 { BTN_CROUCH } else { 0 },
        );
    }
    assert!(body.crouch_frac.abs() < 1e-4);

    // 2. Standing player is blocked at the 0.60 tunnel entrance.
    let mut standing = BipedBody::new(Vec3::ZERO, 0.0);
    for _ in 0..45 {
        step_move(&mut standing, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        standing.pos.x <= 1.0 - cfg.radius + 0.02,
        "standing player entered 0.60 tunnel: x={:.4}",
        standing.pos.x
    );

    // 3. Crouched player walks into the 0.60 tunnel, releases crouch without penetrating ceiling,
    //    and walks back out into open air where full standing resumes.
    let mut under = BipedBody::new(Vec3::ZERO, 0.0);
    for t in 0..90 {
        step_move(
            &mut under,
            &cfg,
            &mesh,
            &[],
            None,
            0.0,
            1.0,
            0.0,
            BTN_CROUCH,
            if t == 0 { 0 } else { BTN_CROUCH },
        );
    }
    assert!(under.pos.x > 2.0 && under.pos.x < 4.5 && under.grounded);
    for t in 0..20 {
        step_idle(
            &mut under,
            &cfg,
            &mesh,
            &[],
            None,
            0,
            if t == 0 { BTN_CROUCH } else { 0 },
        );
        assert!(under.pos.z + under.height(&cfg) <= ceiling_z + 0.005);
        assert!(under.pos.z >= -0.005 && under.grounded);
    }
    for _ in 0..90 {
        step_move(&mut under, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        under.pos.x > 5.5 && under.crouch_frac < 1e-3,
        "failed to exit 0.60 tunnel and stand up: pos={:?}, crouch={:.4}",
        under.pos,
        under.crouch_frac
    );

    // 4. Shoulder overhang (center axis at x = 0.96 outside x = 1.0 ceiling, rim overlaps x >= 1.0).
    let mut overhang = BipedBody::new(Vec3::new(0.96, 0.0, 0.0), 0.0);
    overhang.crouch_frac = 1.0;
    for t in 0..15 {
        step_idle(
            &mut overhang,
            &cfg,
            &mesh,
            &[],
            None,
            0,
            if t == 0 { BTN_CROUCH } else { 0 },
        );
    }
    assert!(
        overhang.crouch_frac > 0.05
            && overhang.pos.z + overhang.height(&cfg) < cfg.standing_height - 0.02,
        "shoulder overhang failed to block full stand-up: pos={:?}, crouch={:.4}, h={:.4}",
        overhang.pos,
        overhang.crouch_frac,
        overhang.height(&cfg)
    );
}

/// Regression: `bvh.rs::resolve_capsule` step-up (`STEP_HEIGHT = 0.22`) fails on traversable steps
/// `0.14..=0.22 WU` at real Halo 3 walking speed (`run_forward = 2.25 WU/s`, `radius = 0.175`) and
/// on `0.10..=0.22 WU` steps while crouched (`sneak_forward = 0.90 WU/s`).
#[test]
fn traversable_steps_vs_impassable_ledges_and_steep_slopes() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -10.0, 0.0),
        Vec3::new(6.0, -10.0, 0.0),
        Vec3::new(6.0, 14.0, 0.0),
        Vec3::new(-4.0, 14.0, 0.0),
        TRI_FLAG_SOLID,
    );
    let add_step = |tris: &mut Vec<CollisionTri>, y0: f32, y1: f32, h: f32| {
        push_quad(
            tris,
            Vec3::new(1.0, y1, 0.0),
            Vec3::new(1.0, y0, 0.0),
            Vec3::new(1.0, y0, h),
            Vec3::new(1.0, y1, h),
            TRI_FLAG_SOLID,
        );
        push_quad(
            tris,
            Vec3::new(1.0, y0, h),
            Vec3::new(4.0, y0, h),
            Vec3::new(4.0, y1, h),
            Vec3::new(1.0, y1, h),
            TRI_FLAG_SOLID,
        );
    };
    add_step(&mut tris, -2.0, 2.0, 0.10); // Low traversable step
    add_step(&mut tris, 4.0, 8.0, 0.35); // Impassable ledge > STEP_HEIGHT
    add_step(&mut tris, 9.0, 13.0, 0.16); // Traversable step <= STEP_HEIGHT (0.22)

    // Steep 60-degree impassable slope (normal.z = 0.50 < max_slope_cos ≈ 0.643)
    push_quad(
        &mut tris,
        Vec3::new(1.0, -8.0, 0.0),
        Vec3::new(2.0, -8.0, 1.732),
        Vec3::new(2.0, -4.0, 1.732),
        Vec3::new(1.0, -4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    let mut boundaries = Vec::new();
    for height in [0.10, 0.16, STEP_HEIGHT, STEP_HEIGHT + 0.01, 0.27] {
        let mut test_tris = tris[..2].to_vec();
        add_step(&mut test_tris, -2., 2., height);
        boundaries.push((height, CollisionMesh::new(test_tris)));
    }
    let mesh = CollisionMesh::new(tris);

    // 1. Impassable 0.35 WU ledge (> STEP_HEIGHT = 0.22) must block walking.
    let mut ledge = BipedBody::new(Vec3::new(0.2, 6.0, 0.0), 0.0);
    for _ in 0..45 {
        step_move(&mut ledge, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        ledge.pos.x <= 1.0 - cfg.radius + 0.02 && ledge.pos.z < 0.05,
        "walked onto impassable 0.35 WU ledge: pos={:?}",
        ledge.pos
    );

    // 2. Steep 60-degree slope must block climbing.
    let mut steep = BipedBody::new(Vec3::new(0.2, -6.0, 0.0), 0.0);
    for _ in 0..45 {
        step_move(&mut steep, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        steep.pos.z < 0.15 && steep.pos.x < 1.15,
        "climbed impassable 60-deg slope: pos={:?}",
        steep.pos
    );

    // 3. Low 0.10 WU step succeeds standing.
    let mut low_step = BipedBody::new(Vec3::new(0.2, 0.0, 0.0), 0.0);
    for _ in 0..45 {
        step_move(&mut low_step, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        low_step.pos.x > 1.3 && (low_step.pos.z - 0.10).abs() < 0.02 && low_step.grounded,
        "failed 0.10 WU step standing: pos={:?}",
        low_step.pos
    );

    // A downward sweep must not project velocity backwards off the front edge.
    let mut mid_step = BipedBody::new(Vec3::new(0.2, 11.0, 0.0), 0.0);
    for _ in 0..45 {
        step_move(&mut mid_step, &cfg, &mesh, &[], None, 0.0, 1.0, 0.0, 0, 0);
    }
    assert!(
        mid_step.pos.x > 1.3 && (mid_step.pos.z - 0.16).abs() < 0.02 && mid_step.grounded,
        "failed to traverse 0.16 WU step (STEP_HEIGHT={STEP_HEIGHT}) at real run_forward speed: pos={:?}, grounded={}",
        mid_step.pos,
        mid_step.grounded
    );
    for (height, stair) in boundaries {
        for crouch in [false, true] {
            let mut walker = BipedBody::new(Vec3::new(0.2, 0., 0.), 0.);
            let button = if crouch {
                walker.crouch_frac = 1.;
                BTN_CROUCH
            } else {
                0
            };
            for _ in 0..if crouch { 65 } else { 30 } {
                step_move(
                    &mut walker,
                    &cfg,
                    &stair,
                    &[],
                    None,
                    0.,
                    1.,
                    0.,
                    button,
                    button,
                );
            }
            let pos = walker.pos;
            if height <= STEP_HEIGHT {
                assert!(
                    pos.x > 1.30 && (pos.z - height).abs() < 0.002 && walker.grounded,
                    "failed to walk step {height}, crouched={crouch}, {pos:?}"
                );
            } else {
                assert!(
                    pos.x < 1.0 - cfg.radius + 0.02 && pos.z.abs() < 0.002,
                    "climbed blocked step {height}, crouched={crouch}, {pos:?}"
                );
            }
        }
    }
}

/// Regression: `physics.rs:365-368` tests standing fit at full `cfg.radius` with `(p.feet - body.pos).len_sq() < 1e-8`,
/// unlike `character_physics.cpp:845-858` (shrink radius by `2 * minimum_radius`, raise Z by `minimum_radius`).
/// Residual wall/corner contact under completely open sky permanently traps the player crouched (`crouch_frac == 1.0`).
#[test]
fn crouch_open_sky_acute_corner_must_stand_up() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -4.0, 0.0),
        Vec3::new(4.0, -4.0, 0.0),
        Vec3::new(4.0, 4.0, 0.0),
        Vec3::new(-4.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    // Open-sky acute V-corner (no ceiling anywhere): two vertical walls meeting at (-1, 0).
    push_quad(
        &mut tris,
        Vec3::new(-1.0, 0.0, 0.0),
        Vec3::new(3.0, 2.0, 0.0),
        Vec3::new(3.0, 2.0, 3.0),
        Vec3::new(-1.0, 0.0, 3.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(3.0, -2.0, 0.0),
        Vec3::new(-1.0, 0.0, 0.0),
        Vec3::new(-1.0, 0.0, 3.0),
        Vec3::new(3.0, -2.0, 3.0),
        TRI_FLAG_SOLID,
    );
    let mesh = CollisionMesh::new(tris);

    let mut body = BipedBody::new(Vec3::new(0.5, 0.0, 0.0), std::f32::consts::PI);
    for t in 0..40 {
        step_move(
            &mut body,
            &cfg,
            &mesh,
            &[],
            None,
            std::f32::consts::PI,
            1.0,
            0.0,
            BTN_CROUCH,
            if t == 0 { 0 } else { BTN_CROUCH },
        );
    }
    assert!((body.crouch_frac - 1.0).abs() < 1e-4);

    for t in 0..15 {
        step_move(
            &mut body,
            &cfg,
            &mesh,
            &[],
            None,
            std::f32::consts::PI,
            1.0,
            0.0,
            0,
            if t == 0 { BTN_CROUCH } else { 0 },
        );
    }
    assert!(
        body.crouch_frac < 1e-3,
        "player trapped crouched in open-sky V-corner after releasing BTN_CROUCH: crouch_frac={:.4}, pos={:?}",
        body.crouch_frac,
        body.pos
    );
}

/// Regression: `physics.rs:364` only checks overhead ceiling clearance when `body.grounded`.
/// Jumping while releasing `BTN_CROUCH` under a low ceiling (both constructed `0.60 WU` fixture
/// and real Guardian/Valhalla low-headroom spots) skips the ceiling check on airborne ticks,
/// expanding the capsule taller than the gap and jamming `body.pos.z` below the solid floor.
#[test]
fn crouch_airborne_uncrouch_under_low_ceiling_must_not_clip() {
    let Some(cfg) = load_biped_config() else {
        return;
    };

    // 1. Minimal constructed fixture: floor z=0, ceiling z=0.60.
    let ceiling_z = 0.60_f32;
    let mut tris = Vec::new();
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -4.0, 0.0),
        Vec3::new(4.0, -4.0, 0.0),
        Vec3::new(4.0, 4.0, 0.0),
        Vec3::new(-4.0, 4.0, 0.0),
        TRI_FLAG_SOLID,
    );
    push_quad(
        &mut tris,
        Vec3::new(-4.0, -4.0, ceiling_z),
        Vec3::new(-4.0, 4.0, ceiling_z),
        Vec3::new(4.0, 4.0, ceiling_z),
        Vec3::new(4.0, -4.0, ceiling_z),
        TRI_FLAG_SOLID,
    );
    let mesh = CollisionMesh::new(tris);

    let mut body = BipedBody::new(Vec3::ZERO, 0.0);
    for t in 0..10 {
        step_idle(
            &mut body,
            &cfg,
            &mesh,
            &[],
            None,
            BTN_CROUCH,
            if t == 0 { 0 } else { BTN_CROUCH },
        );
    }
    let mut fixture_err: Option<String> = None;
    for t in 0..15 {
        let (btns, prev) = match t {
            0 => (BTN_JUMP, BTN_CROUCH),
            1 => (0, BTN_JUMP),
            _ => (0, 0),
        };
        step_idle(&mut body, &cfg, &mesh, &[], None, btns, prev);
        let head_z = body.pos.z + body.height(&cfg);
        if body.pos.z < -0.005 || head_z > ceiling_z + 0.005 {
            fixture_err = Some(format!(
                "fixture tick {t}: feet_z={:+.5}, head_z={:+.5} (ceiling={ceiling_z:.2}), h={:.4}, crouch={:.4}, grounded={}",
                body.pos.z,
                head_z,
                body.height(&cfg),
                body.crouch_frac,
                body.grounded
            ));
            break;
        }
    }

    // 2. Real-map checks on both Guardian and Valhalla low-headroom spots.
    let mut map_clips = Vec::new();
    for prefix in ["guardian", "valhalla"] {
        let Some((bvh, meta, sb)) = load_map(prefix) else {
            continue;
        };
        let lifts = CompiledLift::from_placements(&meta.lifts);
        let mut tested = 0usize;
        for tri in &bvh.tris {
            if tri.normal.z < 0.92 {
                continue;
            }
            let c = tri.centroid();
            if c.z < meta.kill_drop_top_z + 0.5 {
                continue;
            }
            if !meta.spawns.iter().any(|s| s.position.dist(c) < 10.0) {
                continue;
            }
            let Some(ch) = bvh.raycast(
                c + Vec3::new(0.0, 0.0, 0.05),
                Vec3::UP,
                sb.biped.standing_height - 0.02,
            ) else {
                continue;
            };
            let headroom = ch.pos.z - c.z;
            if headroom < sb.biped.crouching_height + 0.04
                || headroom > sb.biped.standing_height - 0.03
            {
                continue;
            }
            let cr = bvh.resolve_capsule(
                c + Vec3::new(0.0, 0.0, 0.01),
                Vec3::ZERO,
                sb.biped.radius,
                sb.biped.crouching_height,
                sb.biped.max_slope_cos,
                0.0,
            );
            if cr.hit_ceiling || cr.hit_wall || (cr.feet - c).xy_len() > 0.02 {
                continue;
            }
            tested += 1;
            let mut b = BipedBody::new(cr.feet, 0.0);
            // The spot was validated with the crouched shape. Starting
            // upright would put the head inside the ceiling on tick zero.
            b.crouch_frac = 1.0;
            for t in 0..10 {
                step_idle(
                    &mut b,
                    &sb.biped,
                    &bvh,
                    &lifts,
                    None,
                    BTN_CROUCH,
                    if t == 0 { 0 } else { BTN_CROUCH },
                );
            }
            let mut nearby = Vec::new();
            let mut penetration = 0.0_f32;
            let mut worst_tick = 0;
            for t in 0..15 {
                let (btns, prev) = match t {
                    0 | 4 | 8 => (BTN_JUMP, if t == 0 { BTN_CROUCH } else { 0 }),
                    1 | 5 | 9 => (0, BTN_JUMP),
                    _ => (0, 0),
                };
                step_idle(&mut b, &sb.biped, &bvh, &lifts, None, btns, prev);
                // A jump into an angled underside can deflect sideways or
                // leave an overhang. Check actual geometry at both end caps
                // every tick, including triangle edges off the vertical ray.
                let r = sb.biped.radius;
                let height = b.height(&sb.biped);
                let center = b.pos + Vec3::UP * (height * 0.5);
                let mut overlap = 0.0_f32;
                for dir in [-Vec3::UP, Vec3::UP] {
                    if let Some(hit) = bvh.raycast(center, dir, height * 0.5) {
                        overlap = overlap.max(height * 0.5 - center.dist(hit.pos));
                    }
                    let cap = center + dir * (height * 0.5 - r);
                    bvh.sphere_query(cap, r, &mut nearby);
                    for &i in &nearby {
                        let face = &bvh.tris[i as usize];
                        let near =
                            h3_sim::math::closest_point_on_triangle(cap, face.a, face.b, face.c);
                        overlap = overlap.max(r - cap.dist(near));
                    }
                }
                if overlap > penetration {
                    penetration = overlap;
                    worst_tick = t;
                }
            }
            if penetration > 0.001 {
                map_clips.push(format!(
                    "{prefix} pos={c:?} headroom={headroom:.3} tick={worst_tick} penetration={penetration:.5} final_crouch={:.4}",
                    b.crouch_frac
                ));
                break;
            }
            if tested >= 20 {
                break;
            }
        }
        assert!(tested > 0, "{prefix} had no low-ceiling test positions");
        eprintln!("{prefix} low ceiling trials: {tested}");
    }

    assert!(
        fixture_err.is_none() && map_clips.is_empty(),
        "airborne uncrouch under low ceiling clipped geometry:\n  fixture={fixture_err:?}\n  maps={map_clips:?}"
    );
}
