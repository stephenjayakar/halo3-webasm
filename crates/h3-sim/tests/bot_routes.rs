use h3_sim::bots::{BotBrain, BotUnitView, NavEdgeKind, NavGraph, PickupView};
use h3_sim::bvh::CollisionMesh;
use h3_sim::clock::DT;
use h3_sim::data::{load_h3c1, GuardianMeta, SandboxData};
use h3_sim::game::Simulation;
use h3_sim::math::Vec3;
use h3_sim::physics::{step_biped_physics, BipedBody, CompiledLift, STEP_HEIGHT};
use h3_sim::sandbox::CompiledSandbox;
use h3_sim::weapons::WeaponInstance;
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

fn make_unit_view<'a>(
    id: usize,
    team: i32,
    body: &BipedBody,
    w_inst: &'a WeaponInstance,
    w_def: &'a h3_sim::sandbox::WeaponDef,
    cfg: &h3_sim::sandbox::BipedConfig,
) -> BotUnitView<'a> {
    BotUnitView {
        id,
        mounted:None,
        team,
        pos: body.pos,
        vel: body.vel,
        yaw: body.yaw,
        pitch: body.pitch,
        crouch_frac: body.crouch_frac,
        grounded: body.grounded,
        in_lift: body.in_lift,
        alive: true,
        shield: 1.0,
        body: 1.0,
        camo: Default::default(),
        last_fired_recent: false,
        last_attacker: None,
        last_damage_dir: 0.0,
        took_recent_damage: false,
        active_weapon: w_inst,
        active_def: w_def,
        secondary_weapon: None,
        total_grenades: 0,
        equip_id: None,
        standing_height: cfg.standing_height,
        crouch_height: cfg.crouching_height,
    }
}

fn find_spawn_facing_wall(
    bvh: &CollisionMesh,
    meta: &GuardianMeta,
) -> Option<(Vec3, f32, Vec3, f32)> {
    for sp in &meta.spawns {
        for ang_i in 0..16 {
            let yaw = (ang_i as f32) * std::f32::consts::TAU / 16.0;
            let dir = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
            if let Some(hit) = bvh.raycast(sp.position + Vec3::new(0.0, 0.0, 0.45), dir, 1.5) {
                if hit.t >= 0.42 && hit.normal.z.abs() < 0.25 {
                    return Some((sp.position, yaw, dir, hit.t));
                }
            }
        }
    }
    None
}

#[test]
fn guardian_navgraph_capsule_clearance_and_edge_kinds() {
    let Some((bvh, meta, sb)) = load_map("guardian") else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&bvh, &meta, &lifts, &sb.biped);
    let cfg = &sb.biped;

    let mut walk_edges = 0usize;
    let mut jump_edges = 0usize;
    let mut drop_edges = 0usize;
    let mut lift_edges = 0usize;

    for (ni, n) in nav.nodes.iter().enumerate() {
        let rest = bvh.resolve_capsule(
            n.pos + Vec3::new(0.0, 0.0, 0.02),
            Vec3::ZERO,
            cfg.radius,
            cfg.standing_height,
            cfg.max_slope_cos,
            0.0,
        );
        assert!(
            !rest.hit_ceiling && (rest.feet - n.pos).xy_len() <= 0.035,
            "Guardian nav node {ni} overlaps obstacle by {:.3} WU",
            (rest.feet - n.pos).xy_len()
        );

        for e in &n.edges {
            match e.kind {
                NavEdgeKind::Walk => {
                    walk_edges += 1;
                    let q = nav.nodes[usize::from(e.to)].pos;
                    let d = q - n.pos;
                    let hdist = d.xy_len();
                    let steps = (hdist / 0.85).ceil().clamp(1.0, 4.0) as usize;
                    let mut cur = n.pos + Vec3::new(0.0, 0.0, 0.03);
                    for s in 1..=steps {
                        let frac = s as f32 / steps as f32;
                        let tgt = n.pos + d * frac;
                        let res = bvh.resolve_capsule(
                            cur,
                            tgt - cur,
                            cfg.radius,
                            cfg.standing_height,
                            cfg.max_slope_cos,
                            STEP_HEIGHT,
                        );
                        assert!(
                            !res.hit_ceiling,
                            "Guardian Walk edge {ni}->{} hit ceiling",
                            e.to
                        );
                        cur = res.feet;
                    }
                    assert!(
                        (cur - q).xy_len() <= 0.16 && cur.dist(q) <= 0.25,
                        "Guardian Walk edge {ni}->{} stopped short: xy={:.3}, 3d={:.3}",
                        e.to,
                        (cur - q).xy_len(),
                        cur.dist(q)
                    );
                }
                NavEdgeKind::Jump => jump_edges += 1,
                NavEdgeKind::Drop => drop_edges += 1,
                NavEdgeKind::Lift => lift_edges += 1,
            }
        }
    }

    assert!(nav.nodes.len() >= 150, "too few Guardian nav nodes: {}", nav.nodes.len());
    assert!(walk_edges >= 500, "too few Guardian walk edges: {walk_edges}");
    assert!(jump_edges >= 1, "expected Guardian jump edges to be retained");
    assert!(drop_edges >= 1, "expected Guardian drop edges to be retained");
    assert!(lift_edges >= 1, "expected Guardian lift edges to be retained");
}

#[test]
fn guardian_direct_wall_approach_steers_clear() {
    let Some((bvh, meta, sb)) = load_map("guardian") else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&bvh, &meta, &lifts, &sb.biped);
    let cfg = &sb.biped;

    let (sp_pos, yaw, dir, wall_t) =
        find_spawn_facing_wall(&bvh, &meta).expect("expected Guardian spawn facing a vertical wall");
    let mut body = BipedBody::new(sp_pos, yaw);
    let mut brain = BotBrain::new(42, sp_pos);
    brain.goal_pos = Some(sp_pos + dir * (wall_t + 1.5));
    brain.replan_cooldown = 180; // Force direct near-obstacle steering before replan.

    let w_def = &sb.weapons[0];
    let w_inst = WeaponInstance::new(w_def);
    let spawns_vec: Vec<Vec3> = meta.spawns.iter().map(|s| s.position).collect();
    let pickups: Vec<PickupView<'_>> = Vec::new();

    let mut wall_grind_ticks = 0usize;
    let mut max_step = 0.0_f32;
    let start = body.pos;

    for tick in 1..=120u32 {
        let me = make_unit_view(0, -1, &body, &w_inst, w_def, cfg);
        let inp = brain.step_bot(0, &[me], &pickups, &spawns_vec, &nav, &bvh, &sb, tick);
        let prev = body.pos;
        step_biped_physics(
            &mut body,
            &inp,
            cfg,
            &bvh,
            &lifts,
            &[],
            Some(meta.kill_drop_top_z),
            0.0,
            0.0,
            None,
        );
        let moved = (body.pos - prev).xy_len();
        max_step = max_step.max(moved);
        assert!(body.pos.z > meta.kill_drop_top_z, "bot fell into kill drop");

        let desired_xy =
            body.horizontal_forward() * inp.move_fwd + body.horizontal_right() * inp.move_right;
        if desired_xy.xy_len() > 0.25 && body.grounded && moved < 0.015 {
            let r = bvh.resolve_capsule(
                body.pos,
                desired_xy.normalize_or_zero() * 0.12,
                cfg.radius,
                body.height(cfg),
                cfg.max_slope_cos,
                STEP_HEIGHT,
            );
            if r.hit_wall {
                wall_grind_ticks += 1;
            }
        }
    }

    assert!(
        wall_grind_ticks <= 6,
        "bot ground into Guardian wall for {wall_grind_ticks}/120 ticks"
    );
    assert!(
        body.pos.dist(start) > 1.5,
        "bot failed to steer away from wall: net disp={:.2}",
        body.pos.dist(start)
    );
    assert!(max_step < 0.5, "unexpected teleport step {max_step}");
}

#[test]
fn guardian_blocked_edge_replans_without_repeating_same_edge() {
    let Some((bvh, meta, sb)) = load_map("guardian") else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&bvh, &meta, &lifts, &sb.biped);
    let cfg = &sb.biped;

    // Pick a node `u` that has >= 2 outgoing Walk edges and a multi-hop path to a distant goal `g`
    // where an alternate route exists if the first edge `(u, v)` is blocked.
    let mut chosen = None;
    let mut path_buf = Vec::new();
    for (u_idx, node) in nav.nodes.iter().enumerate() {
        let walk_neighbors: Vec<u16> = node
            .edges
            .iter()
            .filter(|e| e.kind == NavEdgeKind::Walk)
            .map(|e| e.to)
            .collect();
        if walk_neighbors.len() < 3 {
            continue;
        }
        // Pick a distant node as goal.
        let mut far_goal = None;
        for (g_idx, gn) in nav.nodes.iter().enumerate() {
            if gn.pos.dist(node.pos) > 8.0 && nav.find_path(u_idx as u16, g_idx as u16, &mut path_buf) && path_buf.len() >= 4 {
                far_goal = Some((g_idx as u16, path_buf[1]));
                break;
            }
        }
        if let Some((goal_idx, first_next)) = far_goal {
            // Confirm an alternative walk neighbor can also reach goal_idx.
            let has_alt = walk_neighbors
                .iter()
                .any(|&alt| alt != first_next && nav.find_path(alt, goal_idx, &mut path_buf) && path_buf.len() >= 2);
            if has_alt {
                chosen = Some((u_idx as u16, first_next, goal_idx));
                break;
            }
        }
    }
    let (start_node, first_next, goal_node) =
        chosen.expect("expected Guardian node with alternate routes");

    let start_pos = nav.nodes[usize::from(start_node)].pos;
    let next_pos = nav.nodes[usize::from(first_next)].pos;
    let goal_pos = nav.nodes[usize::from(goal_node)].pos;
    let edge_yaw = (next_pos.y - start_pos.y).atan2(next_pos.x - start_pos.x);

    // Build a synthetic blocker wall right across the first edge `(start_node -> first_next)`
    // merged onto real Guardian collision so forward progress along that edge is genuinely blocked.
    let mut blocked_tris = bvh.tris.clone();
    let dir = Vec3::new(edge_yaw.cos(), edge_yaw.sin(), 0.0);
    let side = Vec3::new(-dir.y, dir.x, 0.0);
    let wc = start_pos + dir * 0.28;
    let a = wc - side * 0.9 + Vec3::new(0.0, 0.0, -0.2);
    let b = wc + side * 0.9 + Vec3::new(0.0, 0.0, -0.2);
    let c = wc + side * 0.9 + Vec3::new(0.0, 0.0, 1.5);
    let d = wc - side * 0.9 + Vec3::new(0.0, 0.0, 1.5);
    blocked_tris.push(h3_sim::bvh::CollisionTri::new(a, b, c, 0, h3_sim::bvh::TRI_FLAG_SOLID));
    blocked_tris.push(h3_sim::bvh::CollisionTri::new(a, c, d, 0, h3_sim::bvh::TRI_FLAG_SOLID));
    let blocked_world = CollisionMesh::new(blocked_tris);

    let mut body = BipedBody::new(start_pos, edge_yaw);
    let mut brain = BotBrain::new(99, start_pos);
    brain.goal_pos = Some(goal_pos);
    assert!(nav.find_path(start_node, goal_node, &mut brain.path));
    assert_eq!(brain.path[0], start_node);
    assert_eq!(brain.path[1], first_next);
    brain.path_cursor = 1;

    let w_def = &sb.weapons[0];
    let w_inst = WeaponInstance::new(w_def);
    let spawns_vec: Vec<Vec3> = meta.spawns.iter().map(|s| s.position).collect();
    let pickups: Vec<PickupView<'_>> = Vec::new();

    // Feed stagnant position for 7 ticks against the wall to trigger blocked-edge recovery & replan.
    let mut replanned_away = false;
    for tick in 1..=45u32 {
        let me = make_unit_view(0, -1, &body, &w_inst, w_def, cfg);
        let inp = brain.step_bot(0, &[me], &pickups, &spawns_vec, &nav, &blocked_world, &sb, tick);
        if tick > 10 && !brain.path.is_empty() {
            let uses_blocked = brain
                .path
                .windows(2)
                .any(|w| w[0] == start_node && w[1] == first_next);
            if !uses_blocked {
                replanned_away = true;
                break;
            }
        }
        // Keep pinned at start_pos only for first 8 ticks to simulate a hard wall stop on edge (start_node, first_next),
        // then let real physics step freely.
        if tick > 8 {
            step_biped_physics(
                &mut body,
                &inp,
                cfg,
                &blocked_world,
                &lifts,
                &[],
                Some(meta.kill_drop_top_z),
                0.0,
                0.0,
                None,
            );
        }
    }

    assert!(
        replanned_away,
        "bot kept choosing the same blocked edge ({start_node}->{first_next}) after replanning: path={:?}",
        brain.path
    );
}

#[test]
fn guardian_pursuit_includes_lateral_strafing() {
    let Some((bvh, meta, sb)) = load_map("guardian") else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&bvh, &meta, &lifts, &sb.biped);
    let cfg = &sb.biped;

    // Find two Guardian spawns with clear LOS at pursuit range (> 9.5 WU).
    let mut pair = None;
    for i in 0..meta.spawns.len() {
        for j in (i + 1)..meta.spawns.len() {
            let a = meta.spawns[i].position;
            let b = meta.spawns[j].position;
            let d = a.dist(b);
            if (9.8..=16.0).contains(&d)
                && bvh.has_los(a + Vec3::new(0.0, 0.0, 0.55), b + Vec3::new(0.0, 0.0, 0.45))
            {
                pair = Some((a, b));
                break;
            }
        }
        if pair.is_some() {
            break;
        }
    }
    let (pos_a, pos_b) = pair.expect("expected visible pursuit pair on Guardian");
    let yaw_ab = (pos_b.y - pos_a.y).atan2(pos_b.x - pos_a.x);
    let mut body_a = BipedBody::new(pos_a, yaw_ab);
    let body_b = BipedBody::new(pos_b, yaw_ab + std::f32::consts::PI);

    let mut brain = BotBrain::new(7, pos_a);
    let w_def = &sb.weapons[0];
    let w_inst = WeaponInstance::new(w_def);
    let spawns_vec: Vec<Vec3> = meta.spawns.iter().map(|s| s.position).collect();
    let pickups: Vec<PickupView<'_>> = Vec::new();

    // Part A: Visible target pursuit (> 9.5 WU) produces forward + lateral strafing.
    let mut visible_lateral_ticks = 0usize;
    for tick in 1..=30u32 {
        let views = [
            make_unit_view(0, 0, &body_a, &w_inst, w_def, cfg),
            make_unit_view(1, 1, &body_b, &w_inst, w_def, cfg),
        ];
        let inp = brain.step_bot(0, &views, &pickups, &spawns_vec, &nav, &bvh, &sb, tick);
        if inp.move_right.abs() > 0.20 {
            visible_lateral_ticks += 1;
        }
        step_biped_physics(
            &mut body_a,
            &inp,
            cfg,
            &bvh,
            &lifts,
            &[],
            Some(meta.kill_drop_top_z),
            0.0,
            0.0,
            None,
        );
    }
    assert!(
        visible_lateral_ticks >= 10,
        "expected lateral strafing during visible target pursuit, got {visible_lateral_ticks}/30 ticks"
    );

    // Part B: Hidden-grace target pursuit (target temporarily out of sight) also strafes laterally when clear.
    let mut hidden_body = BipedBody::new(pos_a, yaw_ab);
    let mut hidden_brain = BotBrain::new(11, pos_a);
    hidden_brain.target = Some(1);
    hidden_brain.hidden_grace_ticks = 35;
    hidden_brain.last_known_target_pos = pos_b;
    let far_hidden = BipedBody::new(pos_b + Vec3::new(0.0, 0.0, -50.0), 0.0);

    let mut hidden_lateral_ticks = 0usize;
    for tick in 1..=30u32 {
        let views = [
            make_unit_view(0, 0, &hidden_body, &w_inst, w_def, cfg),
            make_unit_view(1, 1, &far_hidden, &w_inst, w_def, cfg),
        ];
        let inp = hidden_brain.step_bot(0, &views, &pickups, &spawns_vec, &nav, &bvh, &sb, tick);
        if inp.move_right.abs() > 0.12 {
            hidden_lateral_ticks += 1;
        }
        step_biped_physics(
            &mut hidden_body,
            &inp,
            cfg,
            &bvh,
            &lifts,
            &[],
            Some(meta.kill_drop_top_z),
            0.0,
            0.0,
            None,
        );
    }
    assert!(
        hidden_lateral_ticks >= 5,
        "expected lateral strafing during hidden-grace target pursuit, got {hidden_lateral_ticks}/30 ticks"
    );
}

#[test]
fn guardian_live_match_no_sustained_wall_grinding() {
    let Some(d) = assets() else { return };
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta_b = fs::read(d.join("guardian_meta.json")).unwrap();
    let sb_b = fs::read(d.join("sandbox_data.json")).unwrap();
    let models_b = fs::read(d.join("models_manifest.json")).unwrap();
    let mut sim = Simulation::from_packs(&coll, &meta_b, &sb_b, &models_b, 7, 0, 2025).unwrap();

    let mut wall_grind_ticks = 0usize;
    let mut max_wall_streak = vec![0usize; 7];
    let mut cur_wall_streak = vec![0usize; 7];
    let mut prev_pos: Vec<Vec3> = sim.units[1..].iter().map(|u| u.body.pos).collect();

    for _t in 0..900 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        for (bi, u) in sim.units[1..].iter().enumerate() {
            if !u.alive {
                cur_wall_streak[bi] = 0;
                prev_pos[bi] = u.body.pos;
                continue;
            }
            let inp = u.input;
            let want_move = (inp.move_fwd * inp.move_fwd + inp.move_right * inp.move_right).sqrt();
            let moved = (u.body.pos - prev_pos[bi]).xy_len();
            if want_move > 0.3 && u.body.grounded && !u.body.in_lift && moved < 0.015 {
                let probe_dir = (u.body.horizontal_forward() * inp.move_fwd
                    + u.body.horizontal_right() * inp.move_right)
                    .normalize_or_zero();
                let res = sim.world.resolve_capsule(
                    u.body.pos,
                    probe_dir * 0.12,
                    sim.sandbox.biped.radius,
                    u.body.height(&sim.sandbox.biped),
                    sim.sandbox.biped.max_slope_cos,
                    STEP_HEIGHT,
                );
                if res.hit_wall {
                    wall_grind_ticks += 1;
                    cur_wall_streak[bi] += 1;
                    max_wall_streak[bi] = max_wall_streak[bi].max(cur_wall_streak[bi]);
                } else {
                    cur_wall_streak[bi] = 0;
                }
            } else {
                cur_wall_streak[bi] = 0;
            }
            prev_pos[bi] = u.body.pos;
        }
    }

    let worst_streak = max_wall_streak.iter().copied().max().unwrap_or(0);
    eprintln!(
        "Guardian 30s match wall grind: total_ticks={wall_grind_ticks}/6300, max_streaks={max_wall_streak:?}"
    );
    assert!(
        worst_streak <= 15,
        "bot ground into a Guardian wall for {worst_streak} consecutive ticks: {max_wall_streak:?}"
    );
    assert!(
        wall_grind_ticks <= 45,
        "too many total Guardian wall-grind ticks: {wall_grind_ticks}/6300"
    );
}

#[test]
fn valhalla_navgraph_and_bot_wall_clearance() {
    let Some((vbvh, vmeta, vsb)) = load_map("valhalla") else {
        return;
    };
    let vlifts = CompiledLift::from_placements(&vmeta.lifts);
    let vnav = NavGraph::build(&vbvh, &vmeta, &vlifts, &vsb.biped);
    let cfg = &vsb.biped;

    let lift_edges = vnav
        .nodes
        .iter()
        .flat_map(|n| &n.edges)
        .filter(|e| e.kind == NavEdgeKind::Lift)
        .count();
    let walk_edges = vnav
        .nodes
        .iter()
        .flat_map(|n| &n.edges)
        .filter(|e| e.kind == NavEdgeKind::Walk)
        .count();
    eprintln!(
        "Valhalla nav: nodes={}, walk_edges={}, lift_edges={}",
        vnav.nodes.len(),
        walk_edges,
        lift_edges
    );
    assert!(vnav.nodes.len() >= 300, "too few Valhalla nav nodes: {}", vnav.nodes.len());
    assert!(walk_edges >= 1000, "too few Valhalla walk edges: {walk_edges}");
    assert!(lift_edges >= 1, "expected Valhalla man-cannon lift edges");

    for (ni, n) in vnav.nodes.iter().enumerate() {
        let rest = vbvh.resolve_capsule(
            n.pos + Vec3::new(0.0, 0.0, 0.02),
            Vec3::ZERO,
            cfg.radius,
            cfg.standing_height,
            cfg.max_slope_cos,
            0.0,
        );
        assert!(
            !rest.hit_ceiling && (rest.feet - n.pos).xy_len() <= 0.035,
            "Valhalla nav node {ni} overlaps obstacle by {:.3} WU",
            (rest.feet - n.pos).xy_len()
        );
    }

    // Verify multi-hop paths across distant Valhalla spawns.
    let mut path = Vec::new();
    let mut found = 0usize;
    let n_spawns = vmeta.spawns.len();
    for (a_i, b_i) in [(0, n_spawns / 3), (5, n_spawns / 2), (10, n_spawns - 1)] {
        if let (Some(sn), Some(gn)) = (
            vnav.nearest_node(vmeta.spawns[a_i].position),
            vnav.nearest_node(vmeta.spawns[b_i].position),
        ) {
            if vnav.find_path(sn, gn, &mut path) && path.len() >= 3 {
                found += 1;
            }
        }
    }
    assert!(found >= 2, "expected distant Valhalla A* routes, got {found}");

    // Exercise real Valhalla wall approach & traversal with BotBrain + step_biped_physics.
    let (sp_pos, yaw, dir, wall_t) = find_spawn_facing_wall(&vbvh, &vmeta)
        .unwrap_or((vmeta.spawns[0].position, vmeta.spawns[0].yaw, Vec3::new(1.0, 0.0, 0.0), 1.0));
    let mut body = BipedBody::new(sp_pos, yaw);
    let mut brain = BotBrain::new(101, sp_pos);
    brain.goal_pos = Some(sp_pos + dir * (wall_t + 2.0));
    let w_def = &vsb.weapons[0];
    let w_inst = WeaponInstance::new(w_def);
    let spawns_vec: Vec<Vec3> = vmeta.spawns.iter().map(|s| s.position).collect();
    let pickups: Vec<PickupView<'_>> = Vec::new();

    let mut wall_grind_ticks = 0usize;
    let mut travel = 0.0_f32;
    for tick in 1..=150u32 {
        let me = make_unit_view(0, -1, &body, &w_inst, w_def, cfg);
        let inp = brain.step_bot(0, &[me], &pickups, &spawns_vec, &vnav, &vbvh, &vsb, tick);
        let prev = body.pos;
        step_biped_physics(
            &mut body,
            &inp,
            cfg,
            &vbvh,
            &vlifts,
            &[],
            Some(vmeta.kill_drop_top_z),
            0.0,
            0.0,
            None,
        );
        let moved = (body.pos - prev).xy_len();
        travel += moved;
        let desired_xy =
            body.horizontal_forward() * inp.move_fwd + body.horizontal_right() * inp.move_right;
        if desired_xy.xy_len() > 0.25 && body.grounded && !body.in_lift && moved < 0.015 {
            let r = vbvh.resolve_capsule(
                body.pos,
                desired_xy.normalize_or_zero() * 0.12,
                cfg.radius,
                body.height(cfg),
                cfg.max_slope_cos,
                STEP_HEIGHT,
            );
            if r.hit_wall {
                wall_grind_ticks += 1;
            }
        }
    }
    assert!(
        wall_grind_ticks <= 8,
        "Valhalla bot ground into wall for {wall_grind_ticks}/150 ticks"
    );
    assert!(travel > 4.0, "Valhalla bot traveled too little: {travel:.2} WU");
}
