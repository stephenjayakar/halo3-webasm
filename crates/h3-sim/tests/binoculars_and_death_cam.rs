use h3_sim::clock::DT;
use h3_sim::damage::wrap_angle;
use h3_sim::frame::HEADER;
use h3_sim::game::{Simulation, CANONICAL_WEAPONS};
use h3_sim::math::Vec3;
use h3_sim::physics::{BTN_FIRE_PRIMARY, BTN_ZOOM};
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

fn load_map_sim(map: &str, bot_count: u32, mode: u32, seed: u32) -> Option<Simulation> {
    let d = assets()?;
    let coll = fs::read(d.join(format!("{map}_collision.bin"))).ok()?;
    let meta = fs::read(d.join(format!("{map}_meta.json"))).ok()?;
    let sandbox = fs::read(d.join("sandbox_data.json")).ok()?;
    let models = fs::read(d.join("models_manifest.json")).ok()?;
    Some(
        Simulation::from_packs(&coll, &meta, &sandbox, &models, bot_count, mode, seed)
            .expect("Simulation::from_packs failed"),
    )
}

fn equip_ready(sim: &mut Simulation, weapon_id: &str) {
    let idx = sim.sandbox.weapon_idx(weapon_id).expect("unknown weapon");
    let mut inst = WeaponInstance::new(&sim.sandbox.weapons[idx]);
    inst.ready_ticks = 0;
    inst.equipped_ticks = 60;
    sim.units[0].primary = inst;
    sim.units[0].dual = None;
    sim.units[0].zoom.clear_level();
    sim.units[0].action_kind = 0;
    sim.units[0].action_ticks = 0;
}

#[test]
fn firing_unscoped_weapon_exits_binoculars_immediately() {
    let Some(mut sim) = load_map_sim("guardian", 0, 0, 117) else { return };
    let yaw = sim.units[0].body.yaw;

    for weapon_id in ["assault_rifle", "plasma_rifle"] {
        equip_ready(&mut sim, weapon_id);
        assert_eq!(sim.sandbox.weapons[sim.units[0].primary.weapon_idx].zoom_levels, 0);

        sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_ZOOM, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].zoom.level, 0, "{weapon_id} failed to enter binoculars");
        assert!(sim.units[0].zoom.magnification > 1.0);
        sim.build_hud_json();
        let hud_in: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
        assert_eq!(hud_in["binoculars"], serde_json::json!(true), "{weapon_id} hud binoculars");

        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].zoom.level, 0, "{weapon_id} should stay in binoculars on tap");

        sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
        sim.step(DT);
        assert_eq!(
            sim.units[0].zoom.level, -1,
            "{weapon_id} firing must immediately exit binoculars (weapons.cpp:5047 -> unit_unzoom)"
        );
        assert_eq!(sim.units[0].zoom.magnification, 1.0);
        assert_eq!(sim.render_buf[HEADER + 6], -1.0);
        sim.build_hud_json();
        let hud_out: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
        assert_eq!(hud_out["binoculars"], serde_json::json!(false));

        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].zoom.level, -1);
    }

    // Plasma Pistol charging starts unit_unzoom(owner, true) (weapons.cpp:3751).
    equip_ready(&mut sim, "plasma_pistol");
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_ZOOM, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, -1, "plasma_pistol charge must exit binoculars");
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
    sim.step(DT);

    // Holding zoom while firing Assault Rifle must clear zoom_held too.
    equip_ready(&mut sim, "assault_rifle");
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_ZOOM, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_ZOOM | BTN_FIRE_PRIMARY, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, -1);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, -1);
}

#[test]
fn firing_scoped_weapons_preserves_zoom() {
    let Some(mut sim) = load_map_sim("guardian", 0, 0, 117) else { return };
    let yaw = sim.units[0].body.yaw;

    for weapon_id in ["battle_rifle", "sniper_rifle", "spartan_laser"] {
        equip_ready(&mut sim, weapon_id);
        assert!(sim.sandbox.weapons[sim.units[0].primary.weapon_idx].zoom_levels > 0);

        sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_ZOOM, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].zoom.level, 0, "{weapon_id} failed to zoom");

        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].zoom.level, 0);

        sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
        sim.step(DT);
        assert_eq!(
            sim.units[0].zoom.level, 0,
            "{weapon_id} must remain zoomed when firing/charging (unit_unzoom unknown=true)"
        );

        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
}

#[test]
fn active_laser_holds_scope_until_the_barrel_finishes() {
    let Some(mut sim) = load_map_sim("guardian", 0, 0, 117) else { return };
    equip_ready(&mut sim, "spartan_laser");
    let definition = &sim.sandbox.weapons[sim.units[0].primary.weapon_idx];
    let duration = definition.barrels[1].shots_per_fire[0];
    let threshold = definition.overheated_threshold;
    let hot_loss = definition.overheated_heat_loss_per_sec;
    let yaw = sim.units[0].body.yaw;
    let mut step = |buttons| {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, buttons, 0, -1, -1);
        sim.step(DT);
        let u = &sim.units[0];
        let w = &u.primary;
        (w.laser_beam_ticks, w.heat, w.overheated, u.zoom.level)
    };
    assert_eq!(step(BTN_ZOOM).3, 0);
    step(0);
    let mut fired = false;
    for _ in 0..100 {
        let state = step(BTN_FIRE_PRIMARY);
        assert_eq!(state.3, 0);
        if state.0 != 0 {
            assert_eq!(state, (duration, threshold, false, 0));
            fired = true;
            break;
        }
    }
    assert!(fired);
    for remaining in (0..duration).rev() {
        assert_eq!(step(0), (remaining, threshold, false, 0));
    }
    assert_eq!(step(0), (0, threshold - hot_loss * DT, true, -1));
}

#[test]
fn death_camera_transitions_smoothly_on_tick34_pitch_reset() {
    let rocket_give = CANONICAL_WEAPONS
        .iter()
        .position(|(id, _)| *id == "rocket_launcher")
        .expect("rocket_launcher in CANONICAL_WEAPONS") as i32;

    for map in ["guardian", "valhalla"] {
        let Some(mut sim) = load_map_sim(map, 0, 4, 117) else { return };
        for hz in [240u32, 144, 60] {
            sim.reset_match(0, 4, 117);
            let yaw = sim.render_buf[HEADER + 3];
            let dt = 1.0 / hz as f32;
            let mut shot = false;
            let mut death = 0u32;
            let mut spawn = 0u32;
            let mut last: Option<[f32; 3]> = None;
            let mut max_step = 0.0f32;

            for i in 0..(8 * hz) {
                let tick = sim.sim_tick;
                let firing = !shot && tick >= 32;
                let pitch = if tick >= 32 && death == 0 { -1.4922565 } else { 0.0 };
                sim.set_player_input(
                    0.0,
                    0.0,
                    yaw,
                    pitch,
                    if firing { BTN_FIRE_PRIMARY } else { 0 },
                    0,
                    if i == 0 { rocket_give } else { -1 },
                    -1,
                );
                if firing {
                    shot = true;
                }
                sim.step(dt);

                if sim.units[0].alive {
                    if death == 0 {
                        continue;
                    }
                    spawn = sim.sim_tick;
                    break;
                }
                if death == 0 {
                    death = sim.sim_tick;
                }

                // Mirror sim_dead_camera_focus(root) at sub-tick display fraction.
                let alpha = h3_sim::source::display_fraction(sim.clock.remainder());
                let root = sim.units[0].body.pos + Vec3::new(0.0, 0.0, 0.35);
                if let Some(cam) = sim.dead_camera.as_mut() {
                    cam.sample_root(sim.sim_tick, alpha, root, sim.meta.kill_drop_top_z);
                    let (p, cyaw, cpitch) =
                        cam.present(sim.sim_tick, alpha, &sim.units, &sim.sandbox.camera, &sim.world);
                    sim.render_buf[HEADER..HEADER + 5].copy_from_slice(&[p.x, p.y, p.z, cyaw, cpitch]);
                }

                let xyz = [
                    sim.render_buf[HEADER],
                    sim.render_buf[HEADER + 1],
                    sim.render_buf[HEADER + 2],
                ];
                if let Some(prev) = last {
                    let step = ((xyz[0] - prev[0]).powi(2)
                        + (xyz[1] - prev[1]).powi(2)
                        + (xyz[2] - prev[2]).powi(2))
                    .sqrt();
                    max_step = max_step.max(step);
                }
                last = Some(xyz);
            }

            assert!(death > 0 && spawn.saturating_sub(death) == 149, "{map} {hz}Hz death={death} spawn={spawn}");
            let limit = 0.1 * 240.0 / hz as f32;
            assert!(
                max_step < limit,
                "{map} {hz}Hz death camera jumped {max_step:.4} WU (limit {limit:.4})"
            );
        }
    }
}

#[test]
fn death_camera_late_drop_pins_and_looks_down() {
    let rocket_give = CANONICAL_WEAPONS
        .iter()
        .position(|(id, _)| *id == "rocket_launcher")
        .unwrap() as i32;

    for map in ["guardian", "valhalla"] {
        for start_after in [2.0f32, 50.0] {
            let Some(mut sim) = load_map_sim(map, 0, 4, 117) else { return };
            let kill_z = sim.meta.kill_drop_top_z;
            let yaw = sim.render_buf[HEADER + 3];
            let mut death = 0u32;
            let mut anchor: Option<[f32; 3]> = None;
            let mut last: Option<[f32; 3]> = None;
            let mut samples = 0u32;
            let mut pitch = 0.0f32;
            let mut respawn = 0u32;

            for i in 0..(8 * 144) {
                let tick = sim.sim_tick;
                sim.set_player_input(
                    0.0,
                    0.0,
                    yaw,
                    if tick >= 32 && death == 0 { -1.4922565 } else { 0.0 },
                    if tick == 32 && death == 0 { BTN_FIRE_PRIMARY } else { 0 },
                    0,
                    if i == 0 { rocket_give } else { -1 },
                    -1,
                );
                sim.step(1.0 / 144.0);
                if sim.units[0].alive {
                    if death != 0 {
                        respawn = sim.sim_tick;
                        break;
                    }
                    continue;
                }
                if death == 0 {
                    death = sim.sim_tick;
                }
                let alpha = h3_sim::source::display_fraction(sim.clock.remainder());
                let age = (sim.sim_tick - death) as f32 + alpha;
                let t = (age - start_after).max(0.0) / 30.0;
                let u = sim.units[0].body.pos;
                let root = Vec3::new(u.x + t * 0.22, u.y + t * 0.33, u.z + 0.35 - 8.0 * t);
                let (p, _cyaw, cpitch) = {
                    let cam = sim.dead_camera.as_mut().unwrap();
                    cam.sample_root(sim.sim_tick, alpha, root, kill_z);
                    cam.present(sim.sim_tick, alpha, &sim.units, &sim.sandbox.camera, &sim.world)
                };
                let cur = [p.x, p.y, p.z];
                if root.z < kill_z {
                    let pin = *anchor.get_or_insert_with(|| last.unwrap());
                    assert_eq!(cur, pin, "{map} start={start_after} camera moved after kill_z");
                    pitch = cpitch;
                    samples += 1;
                }
                last = Some(cur);
            }
            assert_eq!(respawn - death, 149);
            assert!(samples > 80);
            assert!(pitch < -1.0 && pitch.is_finite(), "{map} final pitch={pitch}");
        }
    }
}

#[test]
fn death_orbit_responsive_yaw_and_smooth_initial_pitch_clamp() {
    let Some(mut sim) = load_map_sim("guardian", 0, 4, 117) else { return };
    let rocket_give = CANONICAL_WEAPONS
        .iter()
        .position(|(id, _)| *id == "rocket_launcher")
        .unwrap() as i32;
    let hz = 240u32;
    let dt = 1.0 / hz as f32;
    let mut dead = 0u32;
    let mut last_cam: Option<[f32; 5]> = None;
    let mut initial_max_step = 0.0f32;

    for i in 0..(7 * hz) {
        let t = i as f32 / hz as f32;
        let elapsed = dead as f32 / hz as f32;
        let dyaw = if dead > 0 && elapsed < 2.0 { 3.64 / hz as f32 } else { 0.0 };
        let dpitch = if elapsed > 2.1 && elapsed < 2.7 {
            -3.0 / hz as f32
        } else if (2.7..3.4).contains(&elapsed) {
            3.0 / hz as f32
        } else {
            0.0
        };
        if dead > 0 {
            if let Some(cam) = sim.dead_camera.as_mut() {
                cam.set_relative_look(dyaw, dpitch);
            }
        }
        sim.set_player_input(
            0.0,
            0.0,
            1.57,
            -1.43,
            if (1.0 / 3.0..0.37).contains(&t) { BTN_FIRE_PRIMARY } else { 0 },
            0,
            if t < 1.0 / 30.0 { rocket_give } else { -1 },
            -1,
        );
        sim.step(dt);
        if sim.units[0].alive {
            if dead > 0 {
                break;
            }
            continue;
        }
        let alpha = h3_sim::source::display_fraction(sim.clock.remainder());
        let root = sim.units[0].body.pos + Vec3::new(0.0, 0.0, 0.35);
        let (p, cyaw, cpitch) = {
            let cam = sim.dead_camera.as_mut().unwrap();
            cam.sample_root(sim.sim_tick, alpha, root, sim.meta.kill_drop_top_z);
            cam.present(sim.sim_tick, alpha, &sim.units, &sim.sandbox.camera, &sim.world)
        };
        let cur = [p.x, p.y, p.z, cyaw, cpitch];
        if let Some(prev) = last_cam {
            let yaw_delta = wrap_angle(cur[3] - prev[3]);
            assert!((yaw_delta - dyaw).abs() < 2e-5, "yaw lag at elapsed={elapsed}: {yaw_delta} vs {dyaw}");
            if dead <= 30 {
                let step = ((cur[0] - prev[0]).powi(2)
                    + (cur[1] - prev[1]).powi(2)
                    + (cur[2] - prev[2]).powi(2))
                .sqrt();
                initial_max_step = initial_max_step.max(step);
            }
            if elapsed > 2.65 && elapsed < 2.7 {
                assert!((cur[4] + 0.78).abs() < 1e-5, "pitch low clamp: {}", cur[4]);
            }
            if elapsed >= 3.3 {
                assert!((cur[4] - 0.2).abs() < 1e-5, "pitch high clamp: {}", cur[4]);
            }
        }
        last_cam = Some(cur);
        dead += 1;
    }
    assert!(dead > 100);
    assert!(
        initial_max_step < 0.1,
        "orbit pitch clamp jumped {initial_max_step:.4} WU"
    );
}

#[test]
fn damage_descopes_scoped_weapon_and_binoculars() {
    let Some(mut sim) = load_map_sim("guardian", 1, 0, 117) else { return };

    // 1. Scoped Sniper Rifle: taking shield damage immediately descopes (units.cpp:4881-4882).
    equip_ready(&mut sim, "sniper_rifle");
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_ZOOM, 0, -1, -1);
    sim.step(DT);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0, "sniper should be scoped at 5x");

    let br_w = sim.sandbox.weapon_idx("battle_rifle").unwrap();
    let br_p = sim.sandbox.weapons[br_w].barrels[0].projectile.unwrap();
    let br_d = sim.sandbox.projectiles[br_p].impact_damage.unwrap();
    let br_dmg = sim.sandbox.damage_effects[br_d].clone();
    // Zero-scale hit must NOT descope.
    let zero_out = h3_sim::damage::apply_damage(
        &mut sim.units[0].vit,
        &sim.sandbox.biped,
        &br_dmg,
        0.0,
        false,
        false,
        Some(1),
        0.0,
        sim.sim_tick,
    );
    assert_eq!(zero_out.shield_damage, 0.0);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0, "zero-damage hit must not descope");

    // Non-zero shield damage must descope immediately on that tick.
    let hit = h3_sim::damage::apply_damage(
        &mut sim.units[0].vit,
        &sim.sandbox.biped,
        &br_dmg,
        1.0,
        false,
        false,
        Some(1),
        0.0,
        sim.sim_tick,
    );
    assert!(hit.shield_damage > 0.0);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(
        sim.units[0].zoom.level, -1,
        "shield damage must descope scoped weapon"
    );

    // 2. Binoculars (Assault Rifle): taking damage exits binoculars immediately.
    equip_ready(&mut sim, "assault_rifle");
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_ZOOM, 0, -1, -1);
    sim.step(DT);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0, "AR should be in binoculars");

    let hit2 = h3_sim::damage::apply_damage(
        &mut sim.units[0].vit,
        &sim.sandbox.biped,
        &br_dmg,
        1.0,
        false,
        false,
        Some(1),
        0.0,
        sim.sim_tick,
    );
    assert!(hit2.shield_damage > 0.0 || hit2.body_damage > 0.0);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(
        sim.units[0].zoom.level, -1,
        "damage must exit binoculars"
    );
}

#[test]
fn overheat_unzooms_beam_rifle_and_holstered_plasma_cools() {
    let Some(mut sim) = load_map_sim("guardian", 0, 0, 117) else { return };

    // 1. Scoped Beam Rifle: overheating on the 2nd rapid shot immediately unzooms (weapons.cpp:733).
    equip_ready(&mut sim, "beam_rifle");
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_ZOOM, 0, -1, -1);
    sim.step(DT);
    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.level, 0, "beam rifle should be scoped");

    for _ in 0..20 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        if sim.units[0].primary.overheated {
            break;
        }
    }
    assert!(sim.units[0].primary.overheated, "beam rifle should have overheated");
    assert_eq!(
        sim.units[0].zoom.level, -1,
        "overheating a scoped Beam Rifle must unzoom immediately"
    );

    // 2. Holstered/secondary plasma weapon cools down and recovers from overheat while stowed.
    let beam_heat_before = sim.units[0].primary.heat;
    let br_idx = sim.sandbox.weapon_idx("battle_rifle").unwrap();
    let br_inst = WeaponInstance::new(&sim.sandbox.weapons[br_idx]);
    let old_beam = std::mem::replace(&mut sim.units[0].primary, br_inst);
    sim.units[0].secondary = Some(old_beam);

    for _ in 0..180 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    let stowed_beam = sim.units[0].secondary.as_ref().unwrap();
    assert!(
        stowed_beam.heat < beam_heat_before,
        "holstered beam rifle heat must cool down ({} vs {})",
        stowed_beam.heat,
        beam_heat_before
    );
    assert!(
        !stowed_beam.overheated,
        "holstered beam rifle must recover from overheat after cooling"
    );
}
