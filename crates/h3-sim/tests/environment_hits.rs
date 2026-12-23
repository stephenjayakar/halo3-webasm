//! End-to-end native verification of Halo 3 environment hits on Guardian and Valhalla:
//! - Valhalla terrain `rmtr` multi-material resolution (dirt, grass, snow, stone)
//! - Valhalla water crossings (`surface_hits::resolve` + `surface_hits::moving`) & underwater proxy
//! - Beam (`sentinel_gun`, `beam_rifle`, `spartan_laser`) & plasma (`plasma_rifle`,
//!   `plasma_pistol`, `plasma_rifle_red`) `SurfaceHit` emission on both maps
//! - Type-6 ricochet (`RESPONSE_FIZZLE_RICOCHET`) effect emission & immediate projectile termination
//! - Guardian destructible scenery (batteries & Forerunner power cores / fusion coils)
//!   per-instance `SurfaceHit`, destruction, blast cascade, VFX/audio, and respawn
//! - Impact particle & decal expiration plus original impact audio manifest coverage

#[path = "support/impact.rs"]
mod impact;
use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_DISABLED},
    clock::DT,
    data::SandboxData,
    game::Simulation,
    impact_decals::{h3_impact_decal_eval_fade, h3_impact_decal_step_age},
    impact_materials::{
        ImpactMaterialsData, ImpactMaterialsRouter, ImpactRequest, EFFECT_TYPE_FIZZLE,
        EFFECT_TYPE_RICOCHET, RESPONSE_BOUNCE, RESPONSE_FIZZLE, RESPONSE_FIZZLE_RICOCHET,
        RESPONSE_IMPACT,
    },
    impact_particles,
    math::Vec3,
    physics::BTN_FIRE_PRIMARY,
    surface_hits::SurfaceHit,
    weapons::{throw_grenade, Projectile, VfxKind, WeaponInstance},
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

fn assets_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets")
}

fn load_match(map: &str, bots: u32, mode: u32, seed: u32) -> Simulation {
    let dir = assets_dir();
    let get = |name: &str| std::fs::read(dir.join(name)).expect(name);
    let mut sim = Simulation::from_packs(
        &get(&format!("{map}_collision.bin")),
        &get(&format!("{map}_meta.json")),
        &get("sandbox_data.json"),
        &get("models_manifest.json"),
        bots,
        mode,
        seed,
    )
    .expect("Simulation::from_packs");
    sim.brains.iter_mut().for_each(|b| *b = None);
    sim
}

fn load_sandbox_data() -> SandboxData {
    let dir = assets_dir();
    let sb = std::fs::read(dir.join("sandbox_data.json")).unwrap();
    let models = std::fs::read(dir.join("models_manifest.json")).unwrap();
    SandboxData::parse(&sb, &models).unwrap()
}

fn spawn_round(
    sim: &Simulation,
    weapon_id: &str,
    barrel_idx: usize,
    origin: Vec3,
    dir: Vec3,
    id: u32,
) -> Projectile {
    let widx = sim
        .sandbox
        .weapon_idx(weapon_id)
        .unwrap_or_else(|| panic!("missing weapon {weapon_id}"));
    let pidx = sim.sandbox.weapons[widx].barrels[barrel_idx]
        .projectile
        .unwrap_or_else(|| panic!("weapon {weapon_id} barrel {barrel_idx} has no projectile"));
    let pdef = &sim.sandbox.projectiles[pidx];
    let fwd = dir.normalize_or_zero();
    Projectile {
        emitter: 1,
        id,
        def_idx: pidx,
        owner: 0,
        team: 0,
        source_name: sim.sandbox.weapons[widx].display_name.clone(),
        pos: origin,
        prev_pos: origin,
        vel: fwd * pdef.initial_velocity.max(1.0),
        age: 0.0,
        traveled: 0.0,
        phantom_flags: 0,
        fuse_started: pdef.detonation_timer_starts == 0,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: false,
        owner_predicts: false,
        grenade_idx: None,
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    }
}

fn effect_path<'a>(sim: &'a Simulation, hit: &SurfaceHit) -> &'a str {
    if hit.effect == u32::MAX { return ""; }
    sim.sandbox
        .impact_materials
        .effect_path(hit.effect as u16)
        .unwrap_or_else(|| panic!("unknown effect index {}", hit.effect))
}

fn material_name<'a>(sim: &'a Simulation, hit: &SurfaceHit) -> &'a str {
    sim.sandbox
        .impact_materials
        .material_name(hit.material as i16)
        .unwrap_or_else(|| panic!("unknown material index {}", hit.material))
}

fn find_material_id(router: &ImpactMaterialsRouter, target: &str) -> i16 {
    (0..512i16)
        .find(|&id| router.material_name(id) == Some(target))
        .unwrap_or_else(|| panic!("material {target} not found"))
}

fn tri_is_hittable(world: &CollisionMesh, tri_idx: usize, origin: Vec3, dir: Vec3, max_t: f32) -> bool {
    world
        .projectile_ray(origin, dir, max_t)
        .is_some_and(|h| h.tri_idx as usize == tri_idx && h.t > 0.05)
}

/// Find a clean horizontal/downward shot onto a static BSP triangle whose resolved surface
/// material matches `wanted_material`.
fn find_surface_target(
    sim: &Simulation,
    wanted_material: &str,
    required_slots: Option<&[u16]>,
    require_instance_zero: bool,
) -> (usize, CollisionTri, Vec3, Vec3, i16) {
    let map = sim.sandbox.impact_map.as_str();
    let router = &sim.sandbox.impact_materials;
    let target_mat = find_material_id(router, wanted_material);
    for (ti, tri) in sim.world.tris.iter().enumerate() {
        if (tri.flags & TRI_FLAG_DISABLED) != 0 {
            continue;
        }
        if require_instance_zero && tri.instance != 0 {
            continue;
        }
        if let Some(slots) = required_slots {
            if !slots.contains(&tri.material_id) {
                continue;
            }
        }
        let area2 = (tri.b - tri.a).cross(tri.c - tri.a).len();
        if area2 < 0.05 {
            continue;
        }
        let c = tri.centroid();
        let n = tri.normal.normalize_or_zero();
        if n == Vec3::ZERO {
            continue;
        }
        let resolved = router.resolve_surface_material(map, tri.instance, tri.material_id, [c.x, c.y, c.z]);
        if resolved != target_mat {
            continue;
        }
        let origin = c + n * 1.2;
        let dir = -n;
        if tri_is_hittable(&sim.world, ti, origin, dir, 2.0) {
            return (ti, *tri, origin, dir, target_mat);
        }
    }
    panic!("no hittable surface on {map} resolving to {wanted_material}");
}

/// Locate an interior submerged point in one of Valhalla's water instances that has both open air
/// above the water plane (`z_top`) and an actual static collision riverbed beneath it.
fn find_valhalla_river_spot(
    sim: &Simulation,
    sb: &SandboxData,
    min_depth: f32,
) -> (Vec3, Vec3, f32, usize) {
    let valhalla = &sb.impact_materials.maps["valhalla"];
    assert!(
        !valhalla.water_instances.is_empty(),
        "Valhalla must have water instances"
    );
    for w in &valhalla.water_instances {
        let Some(top) = w.planes.iter().find(|p| p[2] > 0.5) else {
            continue;
        };
        let Some(bot) = w.planes.iter().find(|p| p[2] < -0.5) else {
            continue;
        };
        let z_top = top[3] / top[2];
        let z_bot = bot[3] / bot[2];
        let z_mid = 0.5 * (z_top + z_bot);
        for xi in (-60..=120).step_by(2) {
            for yi in (-160..=80).step_by(2) {
                let p = [xi as f32, yi as f32, z_mid];
                let inside = w
                    .planes
                    .iter()
                    .all(|pl| p[0] * pl[0] + p[1] * pl[1] + p[2] * pl[2] - pl[3] < -0.25);
                if !inside {
                    continue;
                }
                let above = Vec3::new(p[0], p[1], z_top + 2.5);
                let Some(hit) = sim.world.projectile_ray(above, -Vec3::UP, 15.0) else {
                    continue;
                };
                // Confirm the riverbed impact point itself lies inside this water volume.
                let hp = [hit.pos.x, hit.pos.y, hit.pos.z];
                let hit_inside = w
                    .planes
                    .iter()
                    .all(|pl| hp[0] * pl[0] + hp[1] * pl[1] + hp[2] * pl[2] - pl[3] < -0.02);
                if hit_inside && hit.pos.z < z_top - min_depth {
                    return (above, hit.pos, z_top, hit.tri_idx as usize);
                }
            }
        }
    }
    panic!("failed to locate a Valhalla river spot with submerged depth >= {min_depth}");
}

/// Find a spawn-safe standing position + aim angles for unit 0 to hit static geometry cleanly.
fn aim_unit0_at_static_wall(sim: &mut Simulation) -> (f32, f32, Vec3) {
    let eye_h = sim.sandbox.biped.standing_eye;
    let spawn_positions: Vec<Vec3> = sim.meta.spawns.iter().map(|s| s.position).collect();
    for sp_pos in spawn_positions {
        let eye = sp_pos + Vec3::new(0.0, 0.0, eye_h);
        for yaw_i in 0..16 {
            let yaw = (yaw_i as f32) * std::f32::consts::TAU / 16.0;
            for pitch in [-0.25f32, 0.0, -0.45] {
                let dir = Vec3::new(
                    pitch.cos() * yaw.cos(),
                    pitch.cos() * yaw.sin(),
                    pitch.sin(),
                );
                let Some(hit) = sim.world.projectile_ray(eye, dir, 14.0) else {
                    continue;
                };
                if hit.t < 2.2 || hit.t > 12.0 {
                    continue;
                }
                let tri = sim.world.tris[hit.tri_idx as usize];
                if tri.instance != 0 {
                    continue;
                }
                // Place unit 0 cleanly at this spawn, settle idle for 1 tick, and verify LOS.
                sim.units[0].body.pos = sp_pos;
                sim.units[0].body.prev_pos = sp_pos;
                sim.units[0].body.vel = Vec3::ZERO;
                sim.units[0].body.yaw = yaw;
                sim.units[0].body.prev_yaw = yaw;
                sim.units[0].body.pitch = pitch;
                sim.units[0].body.prev_pitch = pitch;
                sim.units[0].input.yaw = yaw;
                sim.units[0].input.pitch = pitch;
                sim.units[0].alive = true;
                return (yaw, pitch, hit.pos);
            }
        }
    }
    panic!("failed to find static wall target on {}", sim.sandbox.impact_map);
}

#[test]
fn valhalla_terrain_rmtr_materials_emit_distinct_surface_hits() {
    let mut sim = load_match("valhalla", 0, 0, 117);
    assert_eq!(sim.sandbox.impact_map, "valhalla");
    assert!(sim.sandbox.impact_materials.has_map("valhalla"));

    let rmtr_slots = [27u16, 31, 32, 33];
    let wanted = [
        ("tough_terrain_dirt", "tough_terrain_dirt"),
        ("tough_terrain_grass", "tough_terrain_grass"),
        ("soft_terrain_snow", "soft_terrain_snow"),
        ("hard_terrain_stone_rough", "hard_terrain_stone"),
    ];

    let mut seen_materials = BTreeSet::new();
    let mut seen_effects = BTreeSet::new();

    for (idx, &(mat_name, expected_eff_substr)) in wanted.iter().enumerate() {
        let (_ti, tri, origin, dir, expected_mat_id) =
            find_surface_target(&sim, mat_name, Some(&rmtr_slots), true);
        let expected_hit = sim
            .world
            .projectile_ray(origin, dir, 2.5)
            .expect("terrain target raycast");

        for (w_off, weapon_id) in ["battle_rifle", "assault_rifle"].iter().enumerate() {
            sim.projectiles.clear();
            let round = spawn_round(&sim, weapon_id, 0, origin, dir, 100 + (idx * 10 + w_off) as u32);
            let expected_proj = round.def_idx as u32;
            sim.projectiles.push(round);

            let mut hits = Vec::new();
            for _ in 0..8 {
                sim.step(DT);
                if !sim.surface_hits.is_empty() {
                    hits.extend_from_slice(&sim.surface_hits);
                    break;
                }
            }
            assert!(
                !hits.is_empty(),
                "Valhalla {mat_name} ({weapon_id}) must emit SurfaceHit events"
            );
            let matching: Vec<&SurfaceHit> = hits
                .iter()
                .filter(|h| h.projectile == expected_proj && h.material == i32::from(expected_mat_id))
                .collect();
            assert!(
                !matching.is_empty(),
                "Valhalla {mat_name} ({weapon_id}) expected material {expected_mat_id}, got: {hits:?}"
            );
            let paths: Vec<&str> = matching.iter().map(|h| effect_path(&sim, h)).collect();
            assert!(
                paths.iter().any(|p| p.contains(expected_eff_substr)),
                "Valhalla {mat_name} ({weapon_id}) expected effect containing '{expected_eff_substr}', got {paths:?}"
            );
            let h0 = matching[0];
            assert_eq!(h0.instance, 0, "Valhalla base terrain must have instance 0");
            assert_eq!(h0.tick, sim.sim_tick);
            assert!(
                h0.position.dist(expected_hit.pos) < 0.05,
                "hit position mismatch: got {:?}, expected {:?}",
                h0.position,
                expected_hit.pos
            );
            assert!(
                (h0.normal.len() - 1.0).abs() < 1e-3 && h0.normal.dot(tri.normal) > 0.99,
                "hit normal must match surface normal"
            );

            seen_materials.insert(h0.material);
            for p in paths {
                if p.contains("impact_bullet") {
                    seen_effects.insert(p.to_string());
                }
            }
        }
    }

    assert_eq!(
        seen_materials.len(),
        4,
        "Valhalla rmtr terrain must emit 4 distinct material IDs, got {seen_materials:?}"
    );
    assert_eq!(
        seen_effects.len(),
        4,
        "Valhalla rmtr terrain must emit 4 distinct bullet terrain effects, got {seen_effects:?}"
    );
}

#[test]
fn valhalla_water_crossing_submerged_riverbed_and_moving_splash() {
    let sb = load_sandbox_data();
    let mut sim = load_match("valhalla", 0, 0, 117);
    let water_mat = sim.sandbox.impact_materials.water_material();
    assert_eq!(
        sim.sandbox.impact_materials.material_name(water_mat),
        Some("liquid_thin_water")
    );
    let submerged_mat = find_material_id(&sim.sandbox.impact_materials, "submerged_default_material");

    let (above, riverbed, z_top, _tri_idx) = find_valhalla_river_spot(&sim, &sb, 0.45);

    // 1. Static submerged riverbed hit via surface_hits::resolve (emits BOTH water splash AND
    //    submerged_default_material riverbed impact).
    for (i, weapon_id) in ["battle_rifle", "assault_rifle"].iter().enumerate() {
        sim.projectiles.clear();
        let round = spawn_round(&sim, weapon_id, 0, above, -Vec3::UP, 200 + i as u32);
        let expected_proj = round.def_idx as u32;
        sim.projectiles.push(round);

        let mut all_hits = Vec::new();
        for _ in 0..12 {
            sim.step(DT);
            all_hits.extend_from_slice(&sim.surface_hits);
            if sim.projectiles.is_empty() && !all_hits.is_empty() {
                break;
            }
        }

        let water_hits: Vec<&SurfaceHit> = all_hits
            .iter()
            .filter(|h| h.projectile == expected_proj && h.material == i32::from(water_mat))
            .collect();
        let submerged_hits: Vec<&SurfaceHit> = all_hits
            .iter()
            .filter(|h| h.projectile == expected_proj && h.material == i32::from(submerged_mat))
            .collect();

        assert!(
            !water_hits.is_empty(),
            "{weapon_id} into Valhalla river must emit liquid water-crossing SurfaceHit; all={all_hits:?}"
        );
        assert!(
            !submerged_hits.is_empty(),
            "{weapon_id} onto Valhalla submerged riverbed must emit submerged_default SurfaceHit; all={all_hits:?}"
        );

        let wh = water_hits[0];
        let wp = effect_path(&sim, wh);
        assert!(
            wp.contains("liquid"),
            "{weapon_id} water crossing must emit liquid splash effect, got {wp}"
        );
        assert!(
            (wh.position.z - z_top).abs() < 0.25 && wh.normal.z > 0.5,
            "water splash must occur at river surface z~{z_top} with upward normal, got pos={:?} n={:?}",
            wh.position,
            wh.normal
        );

        let sh = submerged_hits[0];
        let sp = effect_path(&sim, sh);
        assert!(
            sp.contains("submerged_default"),
            "{weapon_id} riverbed impact must emit submerged_default effect, got {sp}"
        );
        assert!(
            sh.position.z < z_top && sh.position.dist(riverbed) < 0.2,
            "submerged impact must sit at riverbed {:?}, got {:?}",
            riverbed,
            sh.position
        );
    }

    // 2. Moving water crossing via surface_hits::moving (slow plasma_pistol charged bolt, speed
    //    12 WU/s => ~0.40 WU/tick, crosses z_top on tick 1 without reaching the riverbed yet,
    //    emitting the water splash via surface_hits::moving BEFORE hitting the riverbed later).
    let start_above = Vec3::new(above.x, above.y, z_top + 0.12);
    let move_dir = -Vec3::UP;
    assert!(
        sim.world.projectile_ray(start_above, move_dir, 0.5).is_none(),
        "deep river spot must leave >0.5 WU clearance below z_top+0.12"
    );
    sim.projectiles.clear();
    let bolt = spawn_round(&sim, "plasma_pistol", 1, start_above, move_dir, 250);
    let bolt_proj = bolt.def_idx as u32;
    sim.projectiles.push(bolt);

    sim.step(DT);
    assert!(
        !sim.projectiles.is_empty(),
        "slow plasma bolt crossing water surface must still be in flight after tick 1"
    );
    let moving_water_hits: Vec<&SurfaceHit> = sim
        .surface_hits
        .iter()
        .filter(|h| h.projectile == bolt_proj && h.material == i32::from(water_mat))
        .collect();
    assert!(
        !moving_water_hits.is_empty(),
        "surface_hits::moving must emit water_crossing splash on open-space water entry; hits={:?}",
        sim.surface_hits
    );
    assert!(
        effect_path(&sim, moving_water_hits[0]).contains("liquid"),
        "moving water crossing must emit liquid effect, got {}",
        effect_path(&sim, moving_water_hits[0])
    );
    // Continue stepping until the bolt reaches the riverbed and emits submerged_default impact.
    let mut reached_bed = false;
    for _ in 0..20 {
        sim.step(DT);
        if sim
            .surface_hits
            .iter()
            .any(|h| h.projectile == bolt_proj && h.material == i32::from(submerged_mat))
        {
            reached_bed = true;
            break;
        }
    }
    assert!(
        reached_bed,
        "after water_crossing splash, submerged bolt must impact riverbed with submerged_default_material"
    );

    // 3. Dry contrast on Guardian: no water crossings, distinct metal / wood / glass SurfaceHits.
    let mut gsim = load_match("guardian", 0, 0, 117);
    let mut g_mats = BTreeSet::new();
    for (i, wanted_mat) in [
        "hard_metal_solid_for",
        "tough_organic_wood",
        "brittle_glass_for_unbreakable",
    ]
    .iter()
    .enumerate()
    {
        let (_ti, _tri, origin, dir, expected_mat) =
            find_surface_target(&gsim, wanted_mat, None, false);
        gsim.projectiles.clear();
        gsim.projectiles
            .push(spawn_round(&gsim, "battle_rifle", 0, origin, dir, 300 + i as u32));
        gsim.step(DT);
        assert!(
            !gsim.surface_hits.is_empty(),
            "Guardian {wanted_mat} must emit SurfaceHit"
        );
        for h in &gsim.surface_hits {
            assert_ne!(h.material, i32::from(water_mat), "Guardian has no water");
            assert_ne!(h.material, i32::from(submerged_mat), "Guardian has no underwater proxy");
        }
        assert!(
            gsim.surface_hits
                .iter()
                .any(|h| h.material == i32::from(expected_mat)),
            "Guardian expected {wanted_mat} ({expected_mat}), got {:?}",
            gsim.surface_hits
        );
        g_mats.insert(expected_mat);
    }
    assert_eq!(g_mats.len(), 3);
}

#[test]
fn beam_and_plasma_weapons_emit_authentic_surface_hits_on_guardian_and_valhalla() {
    for map in ["guardian", "valhalla"] {
        let mut sim = load_match(map, 0, 0, 117);
        let (yaw, pitch, _wall_pos) = aim_unit0_at_static_wall(&mut sim);
        let fixed_pos = sim.units[0].body.pos;

        // Exercise all 6 beam & plasma weapons through real player trigger input (`set_player_input`).
        let cases: &[(&str, &str, bool, &str)] = &[
            ("spartan_laser", "spartan_laser_beam", false, "spartan_laser\\fx\\impact"),
            ("sentinel_gun", "sentinel_gun_beam", false, "sentinel_gun\\fx\\impact"),
            ("beam_rifle", "beam_rifle_beam", false, "impact_bullet_large"),
            ("plasma_rifle", "plasma_rifle_bolt", false, "impact_plasma_medium"),
            ("plasma_rifle_red", "plasma_rifle_red", false, "impact_plasma_medium"),
            ("plasma_pistol", "plasma_pistol_bolt", false, "impact_plasma_medium"),
            ("plasma_pistol", "plasma_pistol_charged_bolt", true, "impact_plasma_large"),
        ];

        for &(weapon_id, proj_substr, overcharge, expected_eff_substr) in cases {
            sim.projectiles.clear();
            sim.vfx.clear();
            sim.units[0].body.pos = fixed_pos;
            sim.units[0].body.prev_pos = fixed_pos;
            sim.units[0].body.vel = Vec3::ZERO;
            let widx = sim.sandbox.weapon_idx(weapon_id).unwrap();
            let mut inst = WeaponInstance::new(&sim.sandbox.weapons[widx]);
            inst.ready_ticks = 0;
            inst.infinite_ammo = true;
            sim.units[0].primary = inst;
            sim.units[0].secondary = None;
            sim.units[0].dual = None;

            // Idle one tick so trigger_was_held is cleanly false.
            sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
            sim.step(DT);

            let mut collected: Vec<SurfaceHit> = Vec::new();
            let mut laser_hit_ticks = 0usize;

            let max_ticks = match (weapon_id, overcharge) {
                ("spartan_laser", _) => 105, // 2.5s charge (~75 ticks) + 5 active beam ticks
                ("plasma_pistol", true) => 90,
                _ => 45,
            };

            for t in 0..max_ticks {
                sim.units[0].body.pos = fixed_pos;
                sim.units[0].body.prev_pos = fixed_pos;
                sim.units[0].body.vel = Vec3::ZERO;

                let hold_fire = match (weapon_id, overcharge) {
                    ("spartan_laser", _) => t < 85,
                    ("plasma_pistol", false) => t == 0, // tap & release on tick 1
                    ("plasma_pistol", true) => t < 45,  // hold past charging_time, release on tick 45
                    _ => t < 4,
                };
                let btns = if hold_fire { BTN_FIRE_PRIMARY } else { 0 };
                sim.set_player_input(0.0, 0.0, yaw, pitch, btns, 0, -1, -1);
                sim.step(DT);

                if !sim.surface_hits.is_empty() {
                    if weapon_id == "spartan_laser" {
                        laser_hit_ticks += 1;
                    }
                    collected.extend_from_slice(&sim.surface_hits);
                    if weapon_id != "spartan_laser" {
                        break;
                    }
                }
            }

            assert!(
                !collected.is_empty(),
                "{map}: {weapon_id} (overcharge={overcharge}) emitted no SurfaceHit events"
            );
            let matching_proj: Vec<&SurfaceHit> = collected
                .iter()
                .filter(|h| {
                    sim.sandbox
                        .impact_materials
                        .projectile_path(h.projectile as usize)
                        .is_some_and(|p| p.contains(proj_substr))
                })
                .collect();
            assert!(
                !matching_proj.is_empty(),
                "{map}: {weapon_id} expected projectile '{proj_substr}', got {:?}",
                collected
                    .iter()
                    .map(|h| sim.sandbox.impact_materials.projectile_path(h.projectile as usize))
                    .collect::<Vec<_>>()
            );
            let paths: Vec<&str> = matching_proj.iter().map(|h| effect_path(&sim, h)).collect();
            assert!(
                paths.iter().any(|p| p.contains(expected_eff_substr)),
                "{map}: {weapon_id} (overcharge={overcharge}) expected effect '{expected_eff_substr}', got {paths:?}"
            );
            if weapon_id == "spartan_laser" {
                assert_eq!(
                    laser_hit_ticks, 5,
                    "{map}: spartan_laser must emit surface_hits::beam across all 5 active beam ticks"
                );
                assert!(
                    paths.iter().any(|p| p.contains("impact_plasma_large")),
                    "{map}: spartan_laser must also emit material plasma impact, got {paths:?}"
                );
            }
        }
    }

    // Verify Spartan Laser beam crossing Valhalla's river via surface_hits::beam emits BOTH
    // water splash (`liquid`) and submerged laser beam impact (`submerged_default`).
    let sb = load_sandbox_data();
    let vsim = load_match("valhalla", 0, 0, 117);
    let (above, _riverbed, _z_top, tri_idx) = find_valhalla_river_spot(&vsim, &sb, 0.15);
    let hit = vsim
        .world
        .projectile_ray(above, -Vec3::UP, 12.0)
        .expect("riverbed raycast");
    let laser_pidx = vsim
        .sandbox
        .impact_materials
        .projectile_index_by_path("objects\\weapons\\support_high\\spartan_laser\\projectiles\\spartan_laser_beam.projectile")
        .unwrap();
    let mut beam_hits = Vec::new();
    h3_sim::surface_hits::beam(
        &vsim.sandbox,
        laser_pidx,
        above,
        -Vec3::UP,
        &vsim.world.tris[tri_idx],
        hit,
        42,
        777,
        &mut beam_hits,
    );
    let water_mat = i32::from(vsim.sandbox.impact_materials.water_material());
    let submerged_mat = i32::from(find_material_id(
        &vsim.sandbox.impact_materials,
        "submerged_default_material",
    ));
    assert!(
        beam_hits
            .iter()
            .any(|h| h.material == water_mat && effect_path(&vsim, h).contains("liquid")),
        "Spartan Laser beam crossing Valhalla river must emit liquid splash: {beam_hits:?}"
    );
    assert!(
        beam_hits
            .iter()
            .any(|h| h.material == submerged_mat && effect_path(&vsim, h).contains("submerged_default")),
        "Spartan Laser beam hitting submerged riverbed must emit submerged_default impact: {beam_hits:?}"
    );
}

#[test]
fn type6_ricochet_emits_ricochet_effect_and_terminates_projectile() {
    let sb = load_sandbox_data();
    let mut sim = load_match("guardian", 0, 0, 117);
    let router = &sim.sandbox.impact_materials;

    let warthog_glass = find_material_id(router, "brittle_glass_hum_warthog");
    let mongoose_glass = find_material_id(router, "brittle_glass_hum_mongoose");
    let submerged_mat = find_material_id(router, "submerged_default_material");

    // 1. Direct contract check across authentic Halo 3 projectiles with RESPONSE_FIZZLE_RICOCHET (6):
    //    must report response_type == 6, effect_type == EFFECT_TYPE_RICOCHET (20), bounced == false,
    //    and emit a ricochet visual effect.
    let bullet_projs = [
        ("objects\\weapons\\rifle\\assault_rifle\\projectiles\\assault_rifle_bullet.projectile", true),
        ("objects\\weapons\\rifle\\battle_rifle\\projectiles\\battle_rifle_bullet.projectile", true),
        ("objects\\weapons\\rifle\\sniper_rifle\\projectiles\\sniper_bullet.projectile", true),
        ("objects\\weapons\\rifle\\beam_rifle\\projectiles\\beam_rifle_beam.projectile", true),
        ("objects\\weapons\\pistol\\magnum\\projectiles\\magnum_bullet.projectile", true),
        // Halo 3's smg.material_effects only authors an energy entry for et=20 (ricochet), so
        // brittle_glass_hum_* still resolves response_type=6 / !bounced with no visual effect.
        ("objects\\weapons\\rifle\\smg\\projectiles\\smg_bullet.projectile", false),
    ];
    for &(path, has_glass_ricochet_vfx) in &bullet_projs {
        let pidx = router.projectile_index_by_path(path).unwrap();
        for &glass_mat in &[warthog_glass, mongoose_glass] {
            for &vel in &[
                [0.0, 0.0, -200.0],                                       // steep
                [200.0 * 10.0f32.to_radians().cos(), 0.0, -200.0 * 10.0f32.to_radians().sin()], // grazing 10 deg
            ] {
                let out = router.resolve_impact(
                    "guardian",
                    &ImpactRequest {
                        projectile_index: pidx,
                        position: [0.0, 0.0, 10.0],
                        prev_position: [0.0, 0.0, 12.0],
                        normal: [0.0, 0.0, 1.0],
                        velocity: vel,
                        rng_seed: 13,
                        check_water_crossing: false,
                        override_global_material: Some(glass_mat),
                        ..ImpactRequest::default()
                    },
                );
                assert_eq!(
                    out.response_type, RESPONSE_FIZZLE_RICOCHET,
                    "{path} on mat {glass_mat} must resolve to RESPONSE_FIZZLE_RICOCHET (6): {out:?}"
                );
                assert_eq!(
                    out.effect_type, EFFECT_TYPE_RICOCHET,
                    "{path} type-6 ricochet must request EFFECT_TYPE_RICOCHET (20): {out:?}"
                );
                assert!(
                    !out.bounced,
                    "{path} type-6 ricochet sets action=2 and must NOT set bounced=true: {out:?}"
                );
                if has_glass_ricochet_vfx {
                    assert!(
                        out.primary_effect.is_some(),
                        "{path} type-6 ricochet must emit a visual ricochet effect: {out:?}"
                    );
                    let eff = router.effect_path(out.primary_effect.unwrap()).unwrap();
                    assert!(
                        eff.contains("brittle_glass"),
                        "{path} type-6 ricochet expected brittle_glass effect, got {eff}"
                    );
                } else {
                    assert!(
                        out.primary_effect.is_none(),
                        "{path} smg.material_effects only authors energy for et=20: {out:?}"
                    );
                }
            }
        }
    }

    // Also verify Firebomb Grenade hitting submerged_default_material resolves to type-6 ricochet
    // with bounced == false, and surface_hits::resolve suppresses detonation_effect on type-6
    // fizzle-ricochet (action == 2) while still emitting it on dry ground impact (action == 1).
    let firebomb_idx = router
        .projectile_index_by_path(
            "objects\\weapons\\grenade\\firebomb_grenade\\projectiles\\firebomb_grenade.projectile",
        )
        .unwrap();
    let fb_out = router.resolve_impact(
        "valhalla",
        &ImpactRequest {
            projectile_index: firebomb_idx,
            position: [0.0, 0.0, 0.0],
            prev_position: [0.0, 0.0, 2.0],
            normal: [0.0, 0.0, 1.0],
            velocity: [0.0, 0.0, -12.0],
            rng_seed: 5,
            check_water_crossing: false,
            override_global_material: Some(submerged_mat),
            ..ImpactRequest::default()
        },
    );
    assert_eq!(fb_out.response_type, RESPONSE_FIZZLE_RICOCHET);
    assert_eq!(fb_out.effect_type, EFFECT_TYPE_RICOCHET);
    assert!(!fb_out.bounced);
    assert!(
        !fb_out.detonate,
        "type-6 fizzle-ricochet (action == 2) must report detonate == false even when minimum_velocity > 0: {fb_out:?}"
    );

    let vsim = load_match("valhalla", 0, 0, 117);
    let (v_above, _v_bed, _v_ztop, v_tri_idx) = find_valhalla_river_spot(&vsim, &sb, 0.15);
    let v_hit = vsim
        .world
        .projectile_ray(v_above, -Vec3::UP, 15.0)
        .expect("Valhalla riverbed hit");
    let fb_proj = Projectile {
        emitter: 1,
        id: 888,
        def_idx: firebomb_idx,
        owner: 0,
        team: 0,
        source_name: "Firebomb Grenade".into(),
        pos: v_hit.pos,
        prev_pos: v_above,
        vel: Vec3::new(0.0, 0.0, -12.0),
        age: 0.2,
        traveled: 2.0,
        phantom_flags: 0,
        fuse_started: false,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: true,
        owner_predicts: false,
        grenade_idx: Some(3),
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    };
    let mut fb_uw_hits = Vec::new();
    let fb_uw_outcome = h3_sim::surface_hits::resolve(
        &vsim.sandbox,
        &fb_proj,
        &vsim.world.tris[v_tri_idx],
        v_hit,
        10,
        &mut fb_uw_hits,
    );
    assert_eq!(fb_uw_outcome.response_type, RESPONSE_FIZZLE_RICOCHET);
    assert!(!fb_uw_outcome.bounced);
    assert!(
        !fb_uw_outcome.detonate,
        "underwater firebomb type-6 fizzle-ricochet must report detonate == false: {fb_uw_outcome:?}"
    );
    assert!(
        !fb_uw_hits
            .iter()
            .any(|h| effect_path(&vsim, h).contains("firebomb_grenade\\fx\\detonation")),
        "underwater type-6 fizzle-ricochet must not emit firebomb detonation effect: {fb_uw_hits:?}"
    );
    let (_dti, dtri, d_origin, d_dir, _) =
        find_surface_target(&vsim, "tough_terrain_dirt", Some(&[27, 31, 32, 33]), true);
    let d_hit = vsim.world.projectile_ray(d_origin, d_dir, 2.5).unwrap();
    let fb_dry_proj = Projectile {
        pos: d_hit.pos,
        prev_pos: d_origin,
        vel: d_dir * 12.0,
        ..fb_proj
    };
    let mut fb_dry_hits = Vec::new();
    let fb_dry_outcome = h3_sim::surface_hits::resolve(
        &vsim.sandbox,
        &fb_dry_proj,
        &dtri,
        d_hit,
        11,
        &mut fb_dry_hits,
    );
    assert_eq!(fb_dry_outcome.response_type, RESPONSE_IMPACT);
    assert!(fb_dry_outcome.detonate);
    assert!(!fb_dry_hits.iter().any(|h|effect_path(&vsim,h).contains(r"firebomb_grenade\fx\detonation")),
        "the collision cannot create the detonation twice");
    h3_sim::surface_hits::detonate(&vsim.sandbox,&vsim.world,firebomb_idx,d_hit.pos,fb_dry_proj.vel,
        d_hit.normal,false,false,false,Some((fb_dry_outcome.impact_material,fb_dry_outcome.impact_created)),
        fb_dry_proj.id,0,11,&mut fb_dry_hits);
    assert!(
        fb_dry_hits
            .iter()
            .any(|h| effect_path(&vsim, h).contains("firebomb_grenade\\fx\\detonation")),
        "dry ground firebomb impact must still emit firebomb detonation effect: {fb_dry_hits:?}"
    );

    // 2. End-to-end Simulation::step verification of type-6 ricochet termination:
    //    locate a real wall triangle on Guardian, bind its (instance, slot) in ImpactMaterialsData
    //    to brittle_glass_hum_warthog (109) / brittle_glass_hum_mongoose (110), and fire REAL
    //    projectiles at both steep and 10-deg grazing angles through Simulation::step(DT).
    let (ti, tri, origin, into_wall, _metal_mat) =
        find_surface_target(&sim, "hard_metal_solid_for", None, false);
    let n = tri.normal.normalize_or_zero();
    let tangent = if n.z.abs() < 0.9 {
        n.cross(Vec3::UP).normalize_or_zero()
    } else {
        n.cross(Vec3::new(1.0, 0.0, 0.0)).normalize_or_zero()
    };
    let hit_pt = tri.centroid();
    // Construct a 10-degree grazing shot that still impacts the same triangle.
    let graze_rad = 10.0f32.to_radians();
    let graze_dir = (tangent * graze_rad.cos() - n * graze_rad.sin()).normalize_or_zero();
    let graze_origin = hit_pt - graze_dir * 0.35;
    let use_graze = tri_is_hittable(&sim.world, ti, graze_origin, graze_dir, 0.8);

    for &target_glass in &[warthog_glass, mongoose_glass] {
        let mut custom_im: ImpactMaterialsData = sb.impact_materials.clone();
        let gmap = custom_im.maps.get_mut("guardian").unwrap();
        gmap.instance_overrides
            .entry(tri.instance.to_string())
            .or_default()
            .insert(tri.material_id.to_string(), target_glass);
        sim.sandbox.impact_materials = ImpactMaterialsRouter::compile(&custom_im).unwrap();

        for (wi, &(weapon_id, expects_hit)) in [
            ("assault_rifle", true),
            ("battle_rifle", true),
            ("sniper_rifle", true),
            ("beam_rifle", true),
            ("smg", false),
        ]
        .iter()
        .enumerate()
        {
            let shots: Vec<(Vec3, Vec3, &str)> = if use_graze {
                vec![(origin, into_wall, "steep"), (graze_origin, graze_dir, "grazing_10deg")]
            } else {
                vec![(origin, into_wall, "steep")]
            };
            for (si, (shot_origin, shot_dir, label)) in shots.into_iter().enumerate() {
                sim.projectiles.clear();
                let round = spawn_round(
                    &sim,
                    weapon_id,
                    0,
                    shot_origin,
                    shot_dir,
                    500 + (wi * 10 + si) as u32,
                );
                let expected_proj = round.def_idx as u32;
                sim.projectiles.push(round);

                let mut hit_tick = None;
                let mut emitted = Vec::new();
                for tick_i in 0..10 {
                    sim.step(DT);
                    if !sim.surface_hits.is_empty() || sim.projectiles.is_empty() {
                        emitted.extend_from_slice(&sim.surface_hits);
                        hit_tick = Some(tick_i);
                        // MUST be retired on the very tick of the type-6 ricochet!
                        assert!(
                            sim.projectiles.is_empty(),
                            "type-6 ricochet ({weapon_id} {label} mat={target_glass}) failed to retire projectile! remaining={:?}",
                            sim.projectiles
                        );
                        break;
                    }
                }
                assert!(
                    hit_tick.is_some(),
                    "type-6 ricochet ({weapon_id} {label} mat={target_glass}) neither emitted nor retired"
                );
                if expects_hit {
                    assert!(
                        emitted
                            .iter()
                            .any(|h| h.projectile == expected_proj
                                && h.material == i32::from(target_glass)
                                && effect_path(&sim, h).contains("brittle_glass")),
                        "type-6 ricochet ({weapon_id} {label}) missing brittle_glass ricochet SurfaceHit: {emitted:?}"
                    );
                }

                // Step 30 more ticks to ensure zero phantom/resurrected bouncing projectiles.
                for _ in 0..30 {
                    sim.step(DT);
                    assert!(
                        sim.projectiles.is_empty(),
                        "type-6 ricochet projectile must remain terminated"
                    );
                }
            }
        }
    }

    // 3. Contrast with authentic RESPONSE_BOUNCE (4) on unmodified Guardian metal:
    //    grazing Sniper Rifle / Beam Rifle shot (< 20 deg) MUST bounce and stay alive for its
    //    reflected flight, then terminate cleanly on its subsequent impact / max range.
    let mut gsim = load_match("guardian", 0, 0, 117);
    let mut bounce_site = None;
    let metal_mat = find_material_id(&gsim.sandbox.impact_materials, "hard_metal_solid_for");
    for (i, t) in gsim.world.tris.iter().enumerate() {
        if (t.flags & TRI_FLAG_DISABLED) != 0 {
            continue;
        }
        let c = t.centroid();
        let tn = t.normal.normalize_or_zero();
        if tn == Vec3::ZERO {
            continue;
        }
        if gsim.sandbox.impact_materials.resolve_surface_material(
            "guardian",
            t.instance,
            t.material_id,
            [c.x, c.y, c.z],
        ) != metal_mat
        {
            continue;
        }
        let tang = if tn.z.abs() < 0.9 {
            tn.cross(Vec3::UP).normalize_or_zero()
        } else {
            tn.cross(Vec3::new(1.0, 0.0, 0.0)).normalize_or_zero()
        };
        let ang = 10.0f32.to_radians();
        let d = (tang * ang.cos() - tn * ang.sin()).normalize_or_zero();
        let o = c - d * 0.4;
        if tri_is_hittable(&gsim.world, i, o, d, 0.8) {
            bounce_site = Some((o, d, tn));
            break;
        }
    }
    let (bo, bd, bn) = bounce_site.expect("Guardian must have a grazing metal bounce site");
    for (wi, &weapon_id) in ["sniper_rifle", "beam_rifle"].iter().enumerate() {
        // Confirm resolve_impact reports RESPONSE_BOUNCE (4) and bounced == true.
        let round = spawn_round(&gsim, weapon_id, 0, bo, bd, 700 + wi as u32);
        let check_out = gsim.sandbox.impact_materials.resolve_impact(
            "guardian",
            &ImpactRequest {
                projectile_index: round.def_idx,
                normal: [bn.x, bn.y, bn.z],
                velocity: [round.vel.x, round.vel.y, round.vel.z],
                rng_seed: round.id,
                check_water_crossing: false,
                override_global_material: Some(metal_mat),
                ..ImpactRequest::default()
            },
        );
        assert_eq!(check_out.response_type, RESPONSE_BOUNCE);
        assert!(check_out.bounced);

        gsim.projectiles.clear();
        gsim.projectiles.push(round);
        gsim.step(DT);
        if check_out.effect_count > 0 {
            assert!(
                !gsim.surface_hits.is_empty(),
                "{weapon_id} grazing bounce with authored effects must emit SurfaceHit"
            );
        }
        assert_eq!(
            gsim.projectiles.len(),
            1,
            "{weapon_id} RESPONSE_BOUNCE (4) must remain alive for reflected flight"
        );
        assert_eq!(gsim.projectiles[0].bounce_count, 1);
        assert!(
            gsim.projectiles[0].vel.dot(bn) > 0.0,
            "{weapon_id} bounced velocity must reflect away from surface normal"
        );
    }
}

#[test]
fn guardian_destructible_scenery_surface_hits_destruction_cascade_and_respawn() {
    let mut sim = load_match("guardian", 0, 0, 117);
    assert_eq!(
        sim.scenery.len(),
        6,
        "Guardian must spawn all 6 destructible scenery objects (4 batteries + 2 power cores)"
    );

    // Inspect crate IDs so we explicitly verify both Covenant batteries and Forerunner fusion coils.
    let mut battery_count = 0usize;
    let mut power_core_count = 0usize;
    for c in &sim.meta.crates {
        match c.id.as_str() {
            "battery" => battery_count += 1,
            "power_core_for_stable" => power_core_count += 1,
            other => panic!("unexpected Guardian destructible crate id: {other}"),
        }
    }
    assert_eq!(battery_count, 4);
    assert_eq!(power_core_count, 2);

    // 1. Shoot every destructible scenery object on Guardian individually:
    //    verify per-instance SurfaceHit, vitality drain, destruction audio & Explosion VFX,
    //    disabled collision, render visibility 0.0, and respawn restoring collision & SurfaceHits.
    for obj_idx in 0..sim.scenery.len() {
        sim.reset_match(0, 0, 117);
        sim.brains.iter_mut().for_each(|b| *b = None);

        let instance = sim.meta.crates[obj_idx].extra["damage"]["instances"][0]
            .as_u64()
            .unwrap() as u32;
        let (origin, dir) = sim
            .world
            .tris
            .iter()
            .filter(|t| t.instance == instance)
            .find_map(|t| {
                let n = t.normal.normalize_or_zero();
                if n == Vec3::ZERO {
                    return None;
                }
                for dist in [0.15f32, 0.05, 0.015] {
                    let o = t.centroid() + n * dist;
                    if sim
                        .world
                        .projectile_ray(o, -n, dist + 0.05)
                        .is_some_and(|h| sim.world.tris[h.tri_idx as usize].instance == instance)
                    {
                        return Some((o, -n));
                    }
                }
                None
            })
            .unwrap_or_else(|| panic!("crate[{obj_idx}] (instance {instance}) has no unobstructed face"));
        let ray_instance = |w: &CollisionMesh| {
            w.projectile_ray(origin, dir, 0.25)
                .map(|h| w.tris[h.tri_idx as usize].instance)
        };
        assert_eq!(ray_instance(&sim.world), Some(instance));

        let init_vitality = sim.scenery[obj_idx].vitality;
        let weapon = if obj_idx >= 3 { "plasma_rifle" } else { "assault_rifle" };
        let mut instance_surface_hits = 0usize;
        let mut explosion_audio = 0usize;
        let mut saw_explosion_vfx = false;
        let mut vitality_dropped = false;

        for step_i in 0..60 {
            if sim.scenery[obj_idx].vitality > 0.0 {
                sim.projectiles.push(spawn_round(
                    &sim,
                    weapon,
                    0,
                    origin,
                    dir,
                    1000 + (obj_idx * 100 + step_i) as u32,
                ));
            }
            sim.step(DT);
            instance_surface_hits += sim
                .surface_hits
                .iter()
                .filter(|h| h.instance == instance)
                .count();
            if sim.scenery[obj_idx].vitality < init_vitality {
                vitality_dropped = true;
            }
            explosion_audio += sim
                .audio_events
                .iter()
                .filter(|e| e.key == "cov_damage_large")
                .count();
            if sim.vfx.iter().any(|v| {
                matches!(v.kind, VfxKind::Explosion)
                    && v.pos.dist(sim.scenery[obj_idx].center) < 0.05
                    && v.radius > 0.0
            }) {
                saw_explosion_vfx = true;
            }
            if sim.scenery[obj_idx].respawn_tick.is_some() {
                break;
            }
        }

        assert!(
            instance_surface_hits > 0,
            "scenery[{obj_idx}] (instance {instance}) must emit per-instance SurfaceHit events"
        );
        assert!(vitality_dropped, "scenery[{obj_idx}] vitality must drop on hits");
        assert!(
            sim.scenery[obj_idx].respawn_tick.is_some(),
            "scenery[{obj_idx}] must enter respawn state after destruction"
        );
        assert!(explosion_audio > 0, "scenery[{obj_idx}] must emit cov_damage_large audio");
        assert!(saw_explosion_vfx, "scenery[{obj_idx}] must emit Explosion VFX at its center");
        assert_ne!(
            ray_instance(&sim.world),
            Some(instance),
            "destroyed scenery[{obj_idx}] collision triangles must be disabled"
        );
        let scenery_off = sim.render_buf[17].to_bits() as usize;
        assert_eq!(
            sim.render_buf[scenery_off + 2 * obj_idx],
            0.0,
            "destroyed scenery[{obj_idx}] render visibility must be 0.0"
        );

        // Respawn scenery object and confirm collision + per-instance SurfaceHit resume.
        sim.scenery[obj_idx].respawn_tick = Some(sim.sim_tick + 1);
        sim.step(DT);
        assert_eq!(ray_instance(&sim.world), Some(instance));
        let scenery_off_after = sim.render_buf[17].to_bits() as usize;
        assert_eq!(sim.render_buf[scenery_off_after + 2 * obj_idx], 1.0);
        sim.projectiles.push(spawn_round(&sim, "battle_rifle", 0, origin, dir, 9999));
        sim.step(DT);
        assert!(
            sim.surface_hits.iter().any(|h| h.instance == instance),
            "respawned scenery[{obj_idx}] must emit SurfaceHit again"
        );
    }

    // 2. Adjacent destructible scenery cascade: destroying battery crate[0] alone must
    //    cascade-detonate adjacent battery crate[1] (~0.83 WU away) via radial blast in
    //    scenery::update (and verify whether twin power cores crate[3] & crate[4] cascade or
    //    are separated by Guardian's alcove geometry).
    sim.reset_match(0, 0, 117);
    sim.brains.iter_mut().for_each(|b| *b = None);
    let inst0 = sim.meta.crates[0].extra["damage"]["instances"][0]
        .as_u64()
        .unwrap() as u32;
    let (origin0, dir0) = sim
        .world
        .tris
        .iter()
        .filter(|t| t.instance == inst0)
        .find_map(|t| {
            let n = t.normal.normalize_or_zero();
            let o = t.centroid() + n * 0.05;
            sim.world
                .projectile_ray(o, -n, 0.1)
                .is_some_and(|h| sim.world.tris[h.tri_idx as usize].instance == inst0)
                .then_some((o, -n))
        })
        .expect("battery[0] must have unobstructed face");
    let mut cascade_vfx_centers = Vec::new();
    for step_i in 0..60 {
        if sim.scenery[0].vitality > 0.0 {
            sim.projectiles.push(spawn_round(&sim, "battle_rifle", 0, origin0, dir0, 4000 + step_i));
        }
        sim.step(DT);
        for v in &sim.vfx {
            if matches!(v.kind, VfxKind::Explosion) {
                cascade_vfx_centers.push(v.pos);
            }
        }
        if sim.scenery[0].respawn_tick.is_some() && sim.scenery[1].respawn_tick.is_some() {
            break;
        }
    }
    assert!(sim.scenery[0].respawn_tick.is_some(), "battery[0] must detonate");
    assert!(
        sim.scenery[1].respawn_tick.is_some(),
        "adjacent battery[1] must cascade-detonate from battery[0]'s blast"
    );
    assert!(
        cascade_vfx_centers
            .iter()
            .any(|p| p.dist(sim.scenery[1].center) < 0.05),
        "cascaded battery[1] must also emit Explosion VFX"
    );
}

#[test]
fn surface_hit_particles_decals_expiration_and_impact_audio_mapping() {
    let dir = assets_dir();
    let ip_bytes = std::fs::read(dir.join("impact_particles.bin")).unwrap();
    let decals_json: Value =
        serde_json::from_slice(&std::fs::read(dir.join("impact_decals.json")).unwrap()).unwrap();
    let audio_json: Value = serde_json::from_slice(
        &std::fs::read(dir.join("impact_audio/manifest.json")).unwrap(),
    )
    .unwrap();

    let count = impact_particles::init(&ip_bytes).expect("impact_particles::init");
    assert!(count >= 180, "expected >=180 impact particle effects, got {count}");

    // Collect authentic SurfaceHit records from live Guardian & Valhalla simulations across
    // metal, terrain, water, beam, and plasma impacts.
    let sb = load_sandbox_data();
    let mut gsim = load_match("guardian", 0, 0, 117);
    let mut vsim = load_match("valhalla", 0, 0, 117);

    let mut samples: Vec<(String, SurfaceHit)> = Vec::new();

    // Guardian metal: Battle Rifle + Plasma Rifle + Sentinel Beam.
    let (_ti, _tri, go, gd, _) = find_surface_target(&gsim, "hard_metal_solid_for", None, false);
    for (i, w) in ["battle_rifle", "plasma_rifle", "sentinel_gun"].iter().enumerate() {
        gsim.projectiles.clear();
        gsim.projectiles.push(spawn_round(&gsim, w, 0, go, gd, 600 + i as u32));
        for _ in 0..8 {
            gsim.step(DT);
            if !gsim.surface_hits.is_empty() {
                for &h in &gsim.surface_hits {
                    samples.push((effect_path(&gsim, &h).to_string(), h));
                }
                break;
            }
        }
    }

    // Valhalla terrain (dirt + snow) + water crossing.
    for (i, mname) in ["tough_terrain_dirt", "soft_terrain_snow"].iter().enumerate() {
        let (_ti, _tri, vo, vd, _) =
            find_surface_target(&vsim, mname, Some(&[27, 31, 32, 33]), true);
        vsim.projectiles.clear();
        vsim.projectiles
            .push(spawn_round(&vsim, "battle_rifle", 0, vo, vd, 650 + i as u32));
        vsim.step(DT);
        for &h in &vsim.surface_hits {
            samples.push((effect_path(&vsim, &h).to_string(), h));
        }
    }
    let (above, _riverbed, _z_top, _) = find_valhalla_river_spot(&vsim, &sb, 0.15);
    vsim.projectiles.clear();
    vsim.projectiles
        .push(spawn_round(&vsim, "battle_rifle", 0, above, -Vec3::UP, 680));
    vsim.step(DT);
    for &h in &vsim.surface_hits {
        samples.push((effect_path(&vsim, &h).to_string(), h));
    }

    assert!(samples.len() >= 6, "expected >=6 real SurfaceHit samples");

    // 1. Impact particle spawn & expiration via compiled H3IP C++ runtime.
    let mut spawned_effects = 0usize;
    for (idx, (path, hit)) in samples.iter().enumerate() {
        if impact_particles::lookup(path).is_none() {
            continue;
        }
        impact_particles::reset();
        let t0 = 1.0 + idx as f32 * 0.25;
        let rc = impact_particles::spawn(
            path,
            [hit.position.x, hit.position.y, hit.position.z],
            [hit.normal.x, hit.normal.y, hit.normal.z],
            [hit.direction.x, hit.direction.y, hit.direction.z],
            t0,
            hit.seed.max(1),
        );
        assert!(rc >= 0, "impact_particles::spawn failed ({rc}) for {path}");
        impact_particles::step(t0 + 0.05);
        let live_early = impact_particles::live_count();
        let render_early = impact_particles::render_count();
        assert!(
            live_early > 0 && render_early > 0,
            "impact_particles must produce live/rendered particles for {path} (live={live_early}, render={render_early})"
        );
        // Step far past particle lifetime -> must expire completely back to 0.
        for step_k in 1..=60 {
            impact_particles::step(t0 + step_k as f32 * 0.25);
        }
        assert_eq!(
            impact_particles::live_count(),
            0,
            "impact_particles for {path} failed to expire"
        );
        assert_eq!(
            impact_particles::render_count(),
            0,
            "impact_particles render buffer for {path} failed to clear on expiration"
        );
        spawned_effects += 1;
    }
    assert!(
        spawned_effects >= 5,
        "expected >=5 real SurfaceHit effects to spawn & expire particles, got {spawned_effects}"
    );

    // 2. Impact decal fade & expiration via compiled Halo 3 decal C++ routines using authored
    //    lifespan/fade_time from web/assets/impact_decals.json for the emitted SurfaceHits.
    let decal_effects = decals_json["effects"].as_object().unwrap();
    let decal_systems = decals_json["systems"].as_array().unwrap();
    let mut expired_decals = 0usize;
    for (path, hit) in &samples {
        let Some(parts) = decal_effects.get(path).and_then(Value::as_array) else {
            continue;
        };
        let Some(first) = parts.first() else {
            continue;
        };
        let sys_idx = first["system_index"].as_u64().unwrap() as usize;
        let sys = &decal_systems[sys_idx];
        let near_d = sys["near_distance"].as_f64().unwrap() as f32;
        let far_d = sys["far_distance"].as_f64().unwrap() as f32;
        let decal = &sys["decals"].as_array().unwrap()[0];
        let lifespan = decal["lifespan_max"].as_f64().unwrap() as f32;
        let fade_time = decal["decay_max"].as_f64().unwrap() as f32;
        if lifespan <= 0.0 {
            continue;
        }
        let center = [hit.position.x, hit.position.y, hit.position.z];
        let cam_near = [hit.position.x + 1.0, hit.position.y, hit.position.z];

        let mut age = 0.0f32;
        let alive_initial = unsafe { h3_impact_decal_step_age(age, 0.1, lifespan, &mut age) };
        assert_eq!(alive_initial, 1, "decal for {path} must stay alive early");
        let fade_fresh = unsafe {
            h3_impact_decal_eval_fade(age, lifespan, fade_time, near_d, far_d, center.as_ptr(), cam_near.as_ptr())
        };
        assert!(
            fade_fresh > 0.85,
            "fresh decal for {path} should have high opacity, got {fade_fresh}"
        );

        // Near end of lifespan -> opacity must have decayed.
        let late_age = (lifespan - fade_time * 0.2).max(age);
        let fade_late = unsafe {
            h3_impact_decal_eval_fade(late_age, lifespan, fade_time, near_d, far_d, center.as_ptr(), cam_near.as_ptr())
        };
        assert!(
            fade_late < fade_fresh,
            "late decal for {path} must decay (fresh={fade_fresh}, late={fade_late})"
        );

        // Stepping past lifespan must expire the decal (returns 0).
        let mut final_age = lifespan - 0.05;
        let alive_expired =
            unsafe { h3_impact_decal_step_age(final_age, 0.2, lifespan, &mut final_age) };
        assert_eq!(alive_expired, 0, "decal for {path} must expire at age >= lifespan");
        expired_decals += 1;
    }
    assert!(
        expired_decals >= 3,
        "expected >=3 emitted SurfaceHit effects to have verifiable decal expiration, got {expired_decals}"
    );

    // 3. Original impact audio manifest coverage: verify material_effects sound routing and
    //    on-disk `.ogg` clips for metal, terrain, water, plasma, and sentinel beam.
    let ia_groups = audio_json["groups"].as_object().unwrap();
    let ia_clips = audio_json["clips"].as_object().unwrap();
    let ia_dir = dir.join("impact_audio");
    let required_audio_groups = [
        "imp_bullet_impact_metal_thick",
        "imp_bullet_impact_dirt",
        "imp_bullet_impact_stone",
        "imp_bullet_impact_water",
        "imp_plasma_impacts_h3",
        "imp_sent_laser_impact",
    ];
    let mut verified_files = BTreeMap::new();
    for group_name in required_audio_groups {
        let group = ia_groups
            .get(group_name)
            .unwrap_or_else(|| panic!("missing impact audio group {group_name}"));
        let variants = group["variants"].as_array().unwrap();
        assert!(!variants.is_empty(), "group {group_name} has no variants");
        let clip_key = variants[0]["key"].as_str().unwrap();
        let file = ia_clips[clip_key]["file"].as_str().unwrap();
        let full = ia_dir.join(file);
        assert!(
            full.exists() && std::fs::metadata(&full).unwrap().len() > 0,
            "missing impact audio clip file {}",
            full.display()
        );
        verified_files.insert(group_name, file.to_string());
    }
    assert_eq!(verified_files.len(), required_audio_groups.len());

    // Verify every sampled SurfaceHit has a valid material name and projectile path in the
    // impact_audio manifest's aligned tables.
    let ia_mats = audio_json["materials"].as_array().unwrap();
    let ia_projs = audio_json["projectiles"].as_array().unwrap();
    for (_path, hit) in &samples {
        let mat_idx = hit.material as usize;
        let proj_idx = hit.projectile as usize;
        assert!(mat_idx < ia_mats.len(), "material {mat_idx} out of impact_audio table bounds");
        assert!(proj_idx < ia_projs.len(), "projectile {proj_idx} out of impact_audio table bounds");
        let expected_mname = material_name(&vsim, hit);
        assert_eq!(
            ia_mats[mat_idx]["name"].as_str(),
            Some(expected_mname),
            "impact_audio material table drifted from ImpactMaterialsRouter at {mat_idx}"
        );
    }
}

/// Find a dry, upward-facing static floor triangle on `map` with unobstructed clearance above it
/// for real grenade throw tests.
fn find_dry_floor_throw_site(sim: &Simulation) -> (Vec3, Vec3) {
    let map = sim.sandbox.impact_map.as_str();
    let router = &sim.sandbox.impact_materials;
    let submerged_mat = find_material_id(router, "submerged_default_material");
    let water_mat = router.water_material();
    let firebomb_idx = router
        .projectile_index_by_path(
            "objects\\weapons\\grenade\\firebomb_grenade\\projectiles\\firebomb_grenade.projectile",
        )
        .unwrap();
    let aim = Vec3::new(0.15, 0.0, -1.0).normalize_or_zero();
    for (ti, tri) in sim.world.tris.iter().enumerate() {
        if (tri.flags & TRI_FLAG_DISABLED) != 0 || tri.instance != 0 {
            continue;
        }
        let n = tri.normal.normalize_or_zero();
        if n.z < 0.85 {
            continue;
        }
        let area2 = (tri.b - tri.a).cross(tri.c - tri.a).len();
        if area2 < 0.25 {
            continue;
        }
        let c = tri.centroid();
        let origin = c - aim * 1.6;
        if !tri_is_hittable(&sim.world, ti, origin, aim, 2.2) {
            continue;
        }
        // Confirm dry (not submerged / no water crossing).
        let probe = router.resolve_impact(
            map,
            &ImpactRequest {
                projectile_index: firebomb_idx,
                tri_instance: tri.instance,
                tri_material_id: tri.material_id,
                tri_flags: tri.flags,
                position: [c.x, c.y, c.z],
                prev_position: [origin.x, origin.y, origin.z],
                normal: [n.x, n.y, n.z],
                velocity: [aim.x * 10.0, aim.y * 10.0, aim.z * 10.0],
                rng_seed: 1,
                check_water_crossing: true,
                ..ImpactRequest::default()
            },
        );
        if probe.water_crossed
            || probe.underwater
            || probe.resolved_material == submerged_mat
            || probe.resolved_material == water_mat
        {
            continue;
        }
        return (origin, aim);
    }
    panic!("no unobstructed dry floor throw site found on {map}");
}

#[test]
fn firebomb_grenade_submerged_fizzle_ricochet_retires_without_detonation() {
    let sb = load_sandbox_data();
    let mut vsim = load_match("valhalla", 0, 0, 117);
    let router = &vsim.sandbox.impact_materials;
    let water_mat = i32::from(router.water_material());
    let submerged_mat = find_material_id(router, "submerged_default_material");
    let firebomb_gidx = vsim.sandbox.grenade_idx("firebomb_grenade").unwrap();
    let frag_gidx = vsim.sandbox.grenade_idx("frag_grenade").unwrap();
    let firebomb_pidx = vsim.sandbox.grenades[firebomb_gidx].projectile;
    let primary_impact_pidx = router
        .projectile_index_by_path(
            "objects\\weapons\\grenade\\firebomb_grenade\\projectiles\\primary_impact.projectile",
        )
        .unwrap();

    // 1. Direct source-parity checks for action == 2 overriding minimum_velocity detonate = true
    //    (items/projectiles.cpp:2498-2503, 2633-2639, 3314-3341):
    //    - firebomb_grenade (min_vel=100, response=6 RESPONSE_FIZZLE_RICOCHET on submerged_default)
    //    - primary_impact   (min_vel=1,   response=1 RESPONSE_FIZZLE on submerged_default)
    let (above, riverbed, z_top, tri_idx) = find_valhalla_river_spot(&vsim, &sb, 0.25);
    let riverbed_tri = vsim.world.tris[tri_idx];
    let fb_river_out = router.resolve_impact(
        "valhalla",
        &ImpactRequest {
            projectile_index: firebomb_pidx,
            tri_instance: riverbed_tri.instance,
            tri_material_id: riverbed_tri.material_id,
            tri_flags: riverbed_tri.flags,
            position: [riverbed.x, riverbed.y, riverbed.z],
            prev_position: [above.x, above.y, above.z],
            normal: [riverbed_tri.normal.x, riverbed_tri.normal.y, riverbed_tri.normal.z],
            velocity: [0.0, 0.0, -10.0],
            rng_seed: 42,
            check_water_crossing: true,
            ..ImpactRequest::default()
        },
    );
    assert!(fb_river_out.water_crossed, "firebomb crossing Valhalla river must detect water");
    assert!(fb_river_out.underwater, "firebomb hitting Valhalla riverbed must resolve underwater proxy");
    assert_eq!(fb_river_out.resolved_material, submerged_mat);
    assert_eq!(fb_river_out.response_type, RESPONSE_FIZZLE_RICOCHET);
    assert_eq!(fb_river_out.effect_type, EFFECT_TYPE_RICOCHET);
    assert!(!fb_river_out.bounced);
    assert!(
        !fb_river_out.detonate,
        "firebomb_grenade hitting submerged_default_material must NOT detonate: {fb_river_out:?}"
    );

    let pi_river_out = router.resolve_impact(
        "valhalla",
        &ImpactRequest {
            projectile_index: primary_impact_pidx,
            tri_instance: riverbed_tri.instance,
            tri_material_id: riverbed_tri.material_id,
            tri_flags: riverbed_tri.flags,
            position: [riverbed.x, riverbed.y, riverbed.z],
            prev_position: [above.x, above.y, above.z],
            normal: [riverbed_tri.normal.x, riverbed_tri.normal.y, riverbed_tri.normal.z],
            velocity: [0.0, 0.0, -10.0],
            rng_seed: 43,
            check_water_crossing: true,
            ..ImpactRequest::default()
        },
    );
    assert_eq!(pi_river_out.resolved_material, submerged_mat);
    assert_eq!(pi_river_out.response_type, RESPONSE_FIZZLE);
    assert_eq!(pi_river_out.effect_type, EFFECT_TYPE_FIZZLE);
    assert!(!pi_river_out.bounced);
    assert!(
        !pi_river_out.detonate,
        "RESPONSE_FIZZLE (case 1 -> action 2) must NOT detonate even with minimum_velocity > 0: {pi_river_out:?}"
    );

    // 2. End-to-end Simulation::step throw of a REAL firebomb_grenade into Valhalla's river
    //    (unmodified Halo 3 tags): must descend across z_top, hit submerged_default_material,
    //    and retire IMMEDIATELY without bouncing, detonating, playing firebomb_explosion,
    //    emitting firebomb_grenade\fx\detonation SurfaceHits, or creating gameplay effects.
    let mut next_id = 5000u32;
    vsim.projectiles.clear();
    vsim.active_effects.clear();
    vsim.vfx.clear();
    vsim.audio_events.clear();
    throw_grenade(
        firebomb_gidx,
        0,
        0,
        above,
        -Vec3::UP,
        &vsim.sandbox,
        &mut vsim.projectiles,
        &mut next_id,
    );
    assert_eq!(vsim.projectiles.len(), 1);

    let mut entered_water = false;
    let mut retired_tick = None;
    let mut saw_any_bounce = false;
    let mut all_surface_hits = Vec::new();
    let mut all_audio = Vec::new();
    let mut saw_explosion_vfx = false;

    for tick_i in 0..90 {
        vsim.step(DT);
        all_surface_hits.extend_from_slice(&vsim.surface_hits);
        all_audio.extend(impact::cues(&vsim.sandbox, &vsim.surface_hits));
        if vsim.vfx.iter().any(|v| matches!(v.kind, VfxKind::Explosion)) {
            saw_explosion_vfx = true;
        }
        if let Some(p) = vsim.projectiles.first() {
            if p.pos.z < z_top {
                entered_water = true;
            }
            if p.bounce_count > 0 {
                saw_any_bounce = true;
            }
        } else if retired_tick.is_none() {
            retired_tick = Some(tick_i);
        }
    }

    assert!(
        retired_tick.is_some(),
        "thrown firebomb_grenade must retire on hitting Valhalla's submerged riverbed"
    );
    assert!(
        entered_water || retired_tick.unwrap() <= 15,
        "firebomb_grenade must descend through water to riverbed before retiring"
    );
    assert!(
        !saw_any_bounce,
        "submerged firebomb_grenade must retire immediately without bouncing"
    );
    assert!(
        vsim.projectiles.is_empty(),
        "submerged firebomb_grenade must remain retired"
    );
    assert!(
        !all_surface_hits
            .iter()
            .any(|h| effect_path(&vsim, h).contains("firebomb_grenade\\fx\\detonation")),
        "submerged firebomb_grenade must NOT emit firebomb detonation SurfaceHit: {all_surface_hits:?}"
    );
    assert!(
        !all_audio.contains(&"imp_firebomb_expl"),
        "submerged firebomb_grenade must NOT emit firebomb_explosion audio: {all_audio:?}"
    );
    assert!(
        !saw_explosion_vfx,
        "submerged firebomb_grenade must NOT emit Explosion VFX"
    );
    assert!(
        vsim.active_effects.is_empty(),
        "submerged firebomb_grenade must NOT spawn gameplay effects: {:?}",
        vsim.active_effects
    );

    // 3. Contrast with throwing a real frag_grenade into the SAME Valhalla river spot:
    //    emits authentic water splash SurfaceHit (`bounce_water` on `liquid_thin_water`),
    //    bounces on submerged_default_material (RESPONSE_BOUNCE), and later detonates.
    vsim.projectiles.clear();
    vsim.active_effects.clear();
    vsim.vfx.clear();
    vsim.audio_events.clear();
    throw_grenade(
        frag_gidx,
        0,
        0,
        above,
        -Vec3::UP,
        &vsim.sandbox,
        &mut vsim.projectiles,
        &mut next_id,
    );
    let mut frag_water_hits = Vec::new();
    let mut frag_bounced = false;
    let mut frag_exploded = false;
    for _ in 0..120 {
        vsim.step(DT);
        frag_water_hits.extend_from_slice(&vsim.surface_hits);
        if vsim.projectiles.iter().any(|p| p.bounce_count > 0) {
            frag_bounced = true;
        }
        if impact::cues(&vsim.sandbox, &vsim.surface_hits).contains(&"imp_frag_expl") {
            frag_exploded = true;
        }
    }
    assert!(
        frag_water_hits
            .iter()
            .any(|h| h.material == water_mat && effect_path(&vsim, h).contains("water")),
        "frag_grenade thrown into Valhalla river must emit water splash SurfaceHit: {frag_water_hits:?}"
    );
    assert!(frag_bounced, "frag_grenade must still bounce on Valhalla submerged riverbed");
    assert!(frag_exploded, "frag_grenade thrown into Valhalla river must still detonate");

    // 4. Verify end-to-end SurfaceHit pipeline for a thrown firebomb_grenade equipped with
    //    authored water + ricochet material_effects (Halo 3's firebomb_grenade.projectile sets
    //    foot = -1; binding battle_rifle's foot exercises et=17 liquid splash + et=20
    //    submerged_default ricochet through the exact same grenade code path):
    //    surface_hits must emit BOTH water splash and submerged_default ricochet hits with
    //    NO firebomb_grenade\fx\detonation SurfaceHit, and the grenade must retire immediately
    //    without bouncing or exploding.
    let mut custom_im: ImpactMaterialsData = sb.impact_materials.clone();
    let br_foot = custom_im
        .material_effects
        .iter()
        .position(|f| f.path.ends_with("battle_rifle"))
        .expect("battle_rifle material_effects") as i16;
    custom_im.projectiles[firebomb_pidx].foot = br_foot;
    vsim.sandbox.impact_materials = ImpactMaterialsRouter::compile(&custom_im).unwrap();
    vsim.projectiles.clear();
    vsim.active_effects.clear();
    vsim.vfx.clear();
    vsim.audio_events.clear();
    throw_grenade(
        firebomb_gidx,
        0,
        0,
        above,
        -Vec3::UP,
        &vsim.sandbox,
        &mut vsim.projectiles,
        &mut next_id,
    );
    let mut fb_fx_hits = Vec::new();
    let mut fb_fx_bounced = false;
    let mut fb_fx_exploded = false;
    for _ in 0..90 {
        vsim.step(DT);
        fb_fx_hits.extend_from_slice(&vsim.surface_hits);
        if vsim.projectiles.iter().any(|p| p.bounce_count > 0) {
            fb_fx_bounced = true;
        }
        if impact::cues(&vsim.sandbox, &vsim.surface_hits).contains(&"imp_firebomb_expl")
            || vsim.vfx.iter().any(|v| matches!(v.kind, VfxKind::Explosion))
        {
            fb_fx_exploded = true;
        }
    }
    assert!(
        fb_fx_hits
            .iter()
            .any(|h| h.material == water_mat && effect_path(&vsim, h).contains("liquid")),
        "water-crossing firebomb_grenade must emit water splash SurfaceHit when foot is authored: {fb_fx_hits:?}"
    );
    assert!(
        fb_fx_hits.iter().any(|h| {
            h.material == i32::from(submerged_mat)
                && effect_path(&vsim, h).contains("submerged_default")
        }),
        "submerged firebomb_grenade must emit fizzle/ricochet SurfaceHit on submerged_default_material: {fb_fx_hits:?}"
    );
    assert!(
        !fb_fx_hits
            .iter()
            .any(|h| effect_path(&vsim, h).contains("firebomb_grenade\\fx\\detonation")),
        "submerged firebomb_grenade must NEVER emit firebomb detonation SurfaceHit: {fb_fx_hits:?}"
    );
    assert!(!fb_fx_bounced, "submerged firebomb_grenade must not bounce");
    assert!(!fb_fx_exploded, "submerged firebomb_grenade must not explode");
    assert!(vsim.active_effects.is_empty(), "submerged firebomb_grenade must not start fires");
    assert!(vsim.projectiles.is_empty(), "submerged firebomb_grenade must retire immediately");

    // 5. Dry-surface parity check across Guardian and Valhalla for all 4 grenade types
    //    (frag, plasma, spike/claymore, firebomb): dry bounces, anchoring, and detonations
    //    must behave identically.
    for map in ["guardian", "valhalla"] {
        let mut sim = load_match(map, 0, 0, 117);
        let (origin, aim) = find_dry_floor_throw_site(&sim);
        let mut gid_next = 7000u32;

        for &(gid, exp_sound, expects_bounce, expects_anchor, expects_active_effects) in &[
            ("frag_grenade", "imp_frag_expl", true, false, false),
            ("plasma_grenade", "imp_plasma_expl_h3", true, false, false),
            ("claymore_grenade", "imp_claymore_expl", false, true, false),
            ("firebomb_grenade", "imp_firebomb_expl", false, false, true),
        ] {
            let gidx = sim.sandbox.grenade_idx(gid).unwrap();
            sim.projectiles.clear();
            sim.active_effects.clear();
            sim.vfx.clear();
            sim.audio_events.clear();
            throw_grenade(
                gidx,
                0,
                0,
                origin,
                aim,
                &sim.sandbox,
                &mut sim.projectiles,
                &mut gid_next,
            );

            let mut bounced = false;
            let mut anchored = false;
            let mut frag_bounce_audio = false;
            let mut explosion_audio = 0usize;
            let mut explosion_vfx = false;
            let mut det_surface_hit = false;

            for _ in 0..120 {
                sim.step(DT);
                for p in &sim.projectiles {
                    if p.bounce_count > 0 {
                        bounced = true;
                    }
                    if p.anchored {
                        anchored = true;
                    }
                }
                for key in impact::cues(&sim.sandbox, &sim.surface_hits) {
                    if key.starts_with("imp_frag_bnc_") { frag_bounce_audio = true; }
                    if key == exp_sound { explosion_audio += 1; }
                }
                if sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::Explosion)) {
                    explosion_vfx = true;
                }
                if sim
                    .surface_hits
                    .iter()
                    .any(|h| effect_path(&sim, h).contains("firebomb_grenade\\fx\\detonation"))
                {
                    det_surface_hit = true;
                }
            }

            assert!(
                sim.projectiles.is_empty(),
                "{map}: dry {gid} must finish detonating within 4s"
            );
            assert_eq!(
                explosion_audio, 1,
                "{map}: dry {gid} must emit {exp_sound} exactly once"
            );
            assert!(explosion_vfx, "{map}: dry {gid} must emit Explosion VFX");
            if expects_bounce {
                assert!(bounced, "{map}: dry {gid} must bounce before detonating");
            }
            if gid == "frag_grenade" {
                // The default Guardian surface has no bounce sound in .material_effects.
                assert_eq!(frag_bounce_audio, map == "valhalla", "{map}: frag bounce material");
            }
            if expects_anchor {
                assert!(anchored, "{map}: dry claymore_grenade must anchor on impact");
            }
            if expects_active_effects {
                assert!(
                    det_surface_hit,
                    "{map}: dry firebomb_grenade must emit firebomb detonation SurfaceHit"
                );
                assert!(
                    !sim.active_effects.is_empty(),
                    "{map}: dry firebomb_grenade must spawn timed gameplay effects"
                );
            }
        }
    }
}

#[test]
fn original_detonations_pick_ground_air_surface_and_supercombine_once() {
    use h3_sim::surface_hits::detonate;
    let mut sim=load_match("guardian",0,0,71);
    let (from,aim)=find_dry_floor_throw_site(&sim);
    let floor=sim.world.projectile_ray(from,aim,2.2).unwrap();
    let router=&sim.sandbox.impact_materials;
    let projectile=|name:&str| sim.sandbox.projectiles.iter().position(|p|
        p.path.ends_with(&format!(r"\{name}.projectile"))).unwrap();
    let frag=projectile("frag_grenade");
    let plasma=projectile("plasma_grenade");
    let spikes=projectile("claymore_grenade");
    let needle=projectile("needler_shard");
    let fire=projectile("firebomb_grenade");
    let at=floor.pos+Vec3::UP*0.025;
    let loft=floor.pos+Vec3::UP*0.7;
    let contact=sim.world.projectile_ray(at,-Vec3::UP,0.5).unwrap();
    let tri=&sim.world.tris[contact.tri_idx as usize];
    let mat=router.resolve_surface_material("guardian",tri.instance,tri.material_id,
        [contact.pos.x,contact.pos.y,contact.pos.z]);
    assert!(mat>=0);
    for (proj,origin,anchored,attached,supercombine,air) in [
        (frag,at,false,false,false,false),
        (frag,loft,false,false,false,true),
        (plasma,at,false,false,false,false),
        (plasma,loft,false,false,false,true),
        (spikes,loft,true,false,false,false),
        (needle,loft,false,true,true,false),
    ] {
        let mut events=vec![];
        detonate(&sim.sandbox,&sim.world,proj,origin,aim,floor.normal,
            attached,anchored,supercombine,Some((mat,true)),117,1,120,&mut events);
        let expected=router.detonation_effect(proj,air,supercombine).unwrap();
        assert_eq!(events.len(),1,"duplicate impact on {proj} {air} {events:?}");
        let e=&events[0];
        assert_eq!(e.effect,u32::from(expected),"{proj} air={air} super={supercombine}");
        assert!(e.position.dist(origin)<1e-5 && e.direction.dist(aim)<1e-5);
        if !air && !supercombine { assert_eq!(e.material,i32::from(mat)); }
        if air {assert_eq!(e.material,-1);}
    }
    let mut clipped=vec![];
    detonate(&sim.sandbox,&sim.world,fire,at,Vec3::UP,floor.normal,
        false,false,false,None,118,0,120,&mut clipped);
    let offset=clipped.last().unwrap();
    assert!(offset.position.dist(contact.pos)<1e-4,"effect must stop at the level surface");
    // The live collision path used to publish a default ground burst as well
    // as the projectile's actual detonation.
    let shell=spawn_round(&sim,"rocket_launcher",0,from,aim,119);
    let def=shell.def_idx;
    let expected=u32::from(router.detonation_effect(def,true,false).unwrap());
    sim.projectiles.push(shell);
    let mut bursts=0;
    for _ in 0..12 {
        sim.step(DT);
        bursts+=sim.surface_hits.iter().filter(|e|e.projectile==def as u32 && e.effect==expected).count();
    }
    assert_eq!(bursts,1);
}

// Resolve only the ABI handles and direct tag keys. All sound selection is
// performed by the linked collision/impact/detonation controller.
#[test]
fn authored_projectile_impulses() {
    for map in ["guardian","valhalla"] {
        let mut sim=load_match(map,0,0,117);
        let (origin,aim)=find_dry_floor_throw_site(&sim);
        let mut id=7000;
        for weapon in ["assault_rifle","battle_rifle","plasma_pistol","needler","rocket_launcher","brute_shot",
            "flak_cannon","missile_pod","frag_grenade","plasma_grenade","claymore_grenade","firebomb_grenade"] {
            sim.projectiles.clear();
            sim.active_effects.clear();
            if let Some(g)=sim.sandbox.grenade_idx(weapon) {
                throw_grenade(g,0,0,origin,aim,&sim.sandbox,&mut sim.projectiles,&mut id);
            } else {
                sim.projectiles.push(spawn_round(&sim,weapon,0,origin,aim,id));
                id+=1;
            }
            let main = sim.projectiles[0].def_idx;
            let mut cues=Vec::new();
            for _ in 0..120 {
                sim.step(DT);
                for h in &sim.surface_hits {
                    if h.projectile as usize == main {
                        cues.extend(impact::cues(&sim.sandbox, std::slice::from_ref(h)));
                    }
                }
                if sim.projectiles.is_empty() {break;}
            }
            let stone = map == "valhalla";
            // Fixed throws over actual BSP triangles. Includes contacts that are
            // silent, those with sound but no visual, and detonation snd! parts.
            let expected: &[&str] = match weapon {
                "assault_rifle" | "battle_rifle" if stone => &["imp_bullet_impact_stone"],
                "assault_rifle" | "battle_rifle" => &[],
                "plasma_pistol" => &["imp_plasma_impacts_h3_up"],
                "needler" if stone => &["imp_needle_ricc", "imp_expl"],
                "needler" => &["imp_needler_granite"],
                "rocket_launcher" => &["rocket_detonation", "imp_rocket_expl_lod_far"],
                "brute_shot" if stone => &["imp_brute_round_explode", "imp_dirt_burst", "imp_brute_round_lod_far"],
                "brute_shot" => &["imp_brute_round_explode", "imp_brute_round_lod_far"],
                "flak_cannon" => &["imp_flak_proj_bounce", "flak_detonation", "imp_flak_expl_lod_far"],
                // The projectile's material effect and its airborne effect each
                // author a close and a distant sound in opposite orders.
                "missile_pod" => &["h3_lrg_explosion", "h3_dist_explosion", "h3_dist_explosion", "h3_lrg_explosion"],
                "frag_grenade" if stone => &["imp_frag_bnc_stone", "imp_frag_expl", "imp_frag_expl_lod_far"],
                "frag_grenade" => &["imp_frag_expl", "imp_frag_expl_lod_far"],
                "plasma_grenade" => {
                    let bounces = if stone { 3 } else { 2 };
                    assert_eq!(cues.drain(0..bounces).collect::<Vec<_>>(), vec!["imp_plasma_grenade_bounce"; bounces]);
                    &["imp_plasma_detonation_start", "imp_plasma_grenade_armed_no_beeps",
                        "imp_plasma_expl_h3", "imp_plasma_grenade_plasma_expl_lod_far"]
                }
                "claymore_grenade" if stone => &["imp_claymore_stick", "imp_claymore_expl", "imp_claymore_expl_lod_far"],
                "claymore_grenade" => &["imp_claymore_expl", "imp_claymore_expl_lod_far"],
                "firebomb_grenade" => &["imp_firebomb_expl"],
                _ => unreachable!(),
            };
            assert_eq!(cues, expected, "{map} {weapon}");
            assert!(sim.audio_events.drain(..).all(|ev| !ev.key.ends_with("_explosion")
                && ev.key != "frag_bounce"), "duplicate generic sound for {map} {weapon}");
        }
    }
}

#[test]
fn direct_hits_use_shield_and_body_materials() {
    let mut sim = load_match("guardian", 1, 0, 117);
    for shield in [1., 0., 0.001] {
        for weapon in ["rocket_launcher", "brute_shot", "missile_pod", "flak_cannon",
            "assault_rifle", "plasma_pistol", "needler", "frag_grenade",
            "plasma_grenade", "claymore_grenade", "firebomb_grenade"] {
            sim.reset_match(1, 0, 117);
            sim.brains.fill(None);
            if shield == 0.001 && weapon != "assault_rifle" { continue; }
            sim.units[1].vit.shield = shield;
            sim.units[1].vit.shield_stun_ticks = 60;
            let origin = sim.units[1].body.pos + Vec3::UP * 1.1;
            let mut id = 311;
            if let Some(g)=sim.sandbox.grenade_idx(weapon) {
                throw_grenade(g,0,0,origin,-Vec3::UP,&sim.sandbox,&mut sim.projectiles,&mut id);
            } else {
                sim.projectiles.push(spawn_round(&sim,weapon,0,origin,-Vec3::UP,id));
            }
            let main=sim.projectiles[0].def_idx;
            let mut hits = Vec::new();
            for _ in 0..100 {
                sim.step(DT);
                hits.extend(sim.surface_hits.iter().copied().filter(|v| v.projectile as usize == main));
                if sim.projectiles.is_empty() { break; }
            }
            // globals.globals indices. projectiles.cpp only asks damage for a
            // shield override when the projectile has a collision damage tag.
            let expected = match weapon {
                "assault_rifle" | "plasma_pistol" | "needler" if shield == 1. => 147,
                "firebomb_grenade" => -1,
                _ => 56,
            };
            assert!(!hits.is_empty(), "{weapon} shield={shield}");
            assert_eq!(hits[0].material, expected, "{weapon} shield={shield}");
            if matches!(weapon, "needler" | "assault_rifle" | "plasma_pistol") {
                assert!(hits.iter().all(|h| h.material == expected && h.flags & 2 != 0));
            }
            let sounds = impact::cues(&sim.sandbox,&hits);
            let other = sim.audio_events.iter().map(|e| e.key.as_str()).filter(|k| k.contains("stick")).collect::<Vec<_>>();
            assert!(other.is_empty(), "generic stick double played for {weapon}");
            assert!(!sounds.is_empty(), "{weapon} shield={shield}");
            match weapon {
                "rocket_launcher" => assert_eq!(sounds, ["rocket_detonation", "imp_rocket_expl_lod_far"]),
                "assault_rifle" if shield == 1. => assert_eq!(sounds, ["imp_bullet_impact_energy"]),
                "assault_rifle" => assert_eq!(sounds, ["imp_bullet_impact_flesh_dry"]),
                "plasma_grenade" => {
                    assert_eq!(sounds.iter().filter(|&&s| s=="imp_plasma_granade_armed").count(), 1);
                    assert!(hits.iter().all(|h| h.flags & 2 != 0));
                }
                "claymore_grenade" => assert_eq!(sounds[0], "imp_claymore_stick_biped"),
                _ => (),
            }
        }
    }
}


#[test]
fn direct_hits_use_vehicle_hulls() {
    for (map, vehicle) in [("valhalla","warthog"), ("valhalla","banshee"),
                           ("high_ground","ghost"), ("valhalla","wraith")] {
        let mut sim = load_match(map, 0, 0, 117);
        for &weapon in &["assault_rifle", "rocket_launcher"] {
            sim.reset_match(0, 0, 117);
            let v = sim.vehicles.iter().find(|v| sim.vehicle_defs[v.class].id == vehicle).unwrap();
            let d = &sim.vehicle_defs[v.class];
            let proxy = v.collision_proxy(d, 1, 0);
            let up = h3_sim::vehicles::axes(v.rot)[2];
            let mate = d.material_index.unwrap();
            let origin = proxy.center() + up * (0.5*(d.bounds.max.z - d.bounds.min.z) + 0.5);
            assert!(proxy.cast(origin, -up, 0., 10.).is_some(), "{vehicle}");
            sim.world.dynamic.push(proxy);
            sim.projectiles.push(spawn_round(&sim, weapon, 0, origin, -up, 311));
            let pi = sim.projectiles[0].def_idx;
            let mut hits = Vec::new();
            for _ in 0..20 {
                sim.step(DT);
                hits.extend(sim.surface_hits.iter().copied().filter(|v| v.projectile as usize == pi));
                if sim.projectiles.is_empty() {break;}
            }
            assert!(!hits.is_empty(), "{vehicle} {weapon}");
            assert_eq!(hits[0].material, mate as i32, "{vehicle} {weapon}");
            assert_ne!(hits[0].flags & 2, 0, "no static decal on {vehicle} {weapon}");
            let cues = impact::cues(&sim.sandbox, &hits);
            if weapon == "rocket_launcher" {
                assert_eq!(cues, ["rocket_detonation", "imp_rocket_expl_lod_far"], "{vehicle}");
            } else {
                // AR's foot tag has hard_metal_thick_(hum|cov) but no
                // hard_metal_solid override. The Wraith inherits "hard".
                let expected = if vehicle == "wraith" {
                    "imp_bullet_impact_metal_thick"
                } else {
                    "imp_bullet_impact_vehicle"
                };
                assert_eq!(cues, [expected], "{vehicle}");
            }
        }
    }
}

#[test]
fn timed_projectile_effects_follow_the_contact() {
    for map in ["guardian","valhalla"] {
        for id in ["claymore_grenade","firebomb_grenade"] {
            let mut sim=load_match(map,0,0,117);
            let (origin,aim)=find_dry_floor_throw_site(&sim);
            let mut next=7000;
            let grenade=sim.sandbox.grenade_idx(id).unwrap();
            throw_grenade(grenade,0,0,origin,aim,&sim.sandbox,&mut sim.projectiles,&mut next);
            let mut start=None;
            let mut launches=std::collections::BTreeMap::new();
            let mut contacts=Vec::new();
            let mut speeds=Vec::new();
            for tick in 0..190 {
                sim.step(DT);
                for hit in &sim.surface_hits {
                    let path=effect_path(&sim,hit);
                    if path.ends_with("\\fx\\detonation") && path.contains(id) {
                        assert!(start.replace(tick).is_none(),"only one main detonation");
                    }
                    if path.ends_with("_loop") && path.contains("firebomb_grenade") {
                        contacts.push((tick,hit.position,hit.normal));
                    }
                }
                for p in &sim.projectiles {
                    if p.age==0. && p.grenade_idx.is_none() {
                        *launches.entry((tick-start.unwrap(),p.def_idx)).or_insert(0)+=1;
                        speeds.push(p.vel.len());
                        assert!(p.vel.len().is_finite());
                        assert_eq!(p.owner,0);
                    }
                }
            }
            assert!(start.is_some());
            let index=|name:&str|sim.sandbox.projectiles.iter().position(|p|p.path.ends_with(&format!("\\{name}.projectile"))).unwrap();
            assert!(sim.active_effects.is_empty(),"completed effects must leave the active list");
            if id=="claymore_grenade" {
                let fragment=index("claymore_grenade_fragment");
                assert_eq!(launches.into_iter().collect::<Vec<_>>(),(5..=8).map(|tick|((tick,fragment),5)).collect::<Vec<_>>());
                assert!(speeds.iter().all(|&v|(19.999..=25.001).contains(&v)));
            }else{
                let [primary,secondary,tertiary,spawner]=["primary_impact","secondary_impact","tertiary_impact","tertiary_impact_spawn"].map(index);
                assert_eq!(launches.into_iter().collect::<Vec<_>>(),
                    [((0,primary),1),((0,secondary),4),((2,secondary),4),((2,spawner),1),
                     ((3,tertiary),4),((5,tertiary),4),((6,tertiary),4)]);
                assert_eq!(contacts.len(),21);
                for (_,pos,normal) in contacts {
                    assert!((normal.len()-1.).abs()<1e-4);
                    assert!(sim.world.projectile_ray(pos,-normal,0.04).is_some(),
                            "fire must be attached to a surface near {pos:?}");
                }
            }
        }
    }
}

#[test]
fn grenade_attachment_tracks_the_original_contact() {
    // Keep the same grenade away from the boarding path. A match-space
    // hit must use the ordinary damage tag and follow the collision node.
    let mut sim = load_match("valhalla", 1, 0, 117);
    let dx = Vec3::new(1.,0.,0.);
    for grenade in ["claymore_grenade", "plasma_grenade", "frag_grenade"] {
        for vehicle in [false,true] {
            sim.reset_match(1, 0, 117);
            sim.brains.fill(None);
            let index = sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="warthog").unwrap();
            let v=&sim.vehicles[index];
            let handle=v.handle;
            let (origin,dir)=if vehicle {
                let d=&sim.vehicle_defs[v.class];
                let proxy=v.collision_proxy(d,1,0);
                let up=h3_sim::vehicles::axes(v.rot)[2];
                let start=proxy.center()+up*(0.5*(d.bounds.max.z-d.bounds.min.z)+0.5);
                sim.world.dynamic.push(proxy);
                (start,-up)
            } else {
                let u=&mut sim.units[1];
                u.body.pos.z+=1.0;
                u.input.yaw=0.;
                (u.body.pos+Vec3::UP*0.37-dx*0.42,dx)
            };
            let start=sim.sim_tick;
            let mut id=7100;
            let idx=sim.sandbox.grenade_idx(grenade).unwrap();
            throw_grenade(idx,0,0,origin,dir,&sim.sandbox,&mut sim.projectiles,&mut id);
            for _ in 0..12 {
                sim.step(DT);
                if sim.projectiles.first().is_none_or(|p|p.attachment.is_some() || p.bounce_count>0) {break;}
            }
            let p=sim.projectiles.first().expect("fuse still running");
            if grenade=="frag_grenade" {
                assert!(p.attachment.is_none() && p.bounce_count>0,"frag cannot stick, vehicle {vehicle}");
                continue;
            }
            let n=p.anchor_normal;
            assert!((n.len_sq()-1.).abs()<0.0001);
            let local=if vehicle {
                assert_eq!(p.attached_vehicle(),Some(handle),"{grenade} on hull");
                let v=&mut sim.vehicles[index];
                let offset=p.pos-v.pos;
                v.pos+=Vec3::new(1.,-2.,0.5);
                v.rot.x+=std::f32::consts::FRAC_PI_2;
                offset
            } else {
                assert_eq!(p.attached_unit(),Some(1),"{grenade} on biped");
                assert!(n.x < -0.95,"side impact must not acquire an upward normal");
                let u=&mut sim.units[1];
                u.input.yaw=std::f32::consts::FRAC_PI_2;
                p.pos-u.body.pos
            };
            sim.step(DT);
            let p=sim.projectiles.first().unwrap();
            let parent=if vehicle {sim.vehicles[index].pos} else {sim.units[1].body.pos};
            let quarter_turn=|v:Vec3| Vec3::new(-v.y,v.x,v.z);
            assert!(p.pos.dist(parent+quarter_turn(local))<0.001,"{grenade} vehicle {vehicle} contact position");
            assert!(p.anchor_normal.dist(quarter_turn(n))<0.0001,"{grenade} vehicle {vehicle} surface normal");
            let launched=p.id;
            while sim.sim_tick-start<125 && sim.projectiles.iter().any(|g|g.id==launched){
                sim.step(DT);
            }
            // Both quick impacts finish arming at 39 ticks. A planted
            // Spike charge would instead take 121 floating-point pulses.
            assert_eq!(sim.sim_tick-start,39,"{grenade} vehicle {vehicle} non-boarding fuse");

        }
    }
}
