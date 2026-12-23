use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID},
    clock::DT,
    game::Simulation,
    math::Vec3,
    player_look::FrameInput,
    weapons::WeaponInstance,
};
use std::path::Path;

fn load_map(prefix: &str, mode: u32) -> Simulation {
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read = |name: &str| std::fs::read(assets.join(name)).expect("read local asset pack");
    let mut sim = Simulation::from_packs(
        &read(&format!("{prefix}_collision.bin")),
        &read(&format!("{prefix}_meta.json")),
        &read("sandbox_data.json"),
        &read("models_manifest.json"),
        1,
        mode,
        117,
    )
    .unwrap();
    sim.brains[1] = None;
    sim
}

fn give_weapon(sim: &mut Simulation, id: &str) {
    let idx = sim.sandbox.weapon_idx(id).unwrap();
    let def = &sim.sandbox.weapons[idx];
    sim.units[0].primary = WeaponInstance::new(def);
    sim.units[0].dual = None;
    sim.units[0].zoom.clear_level();
}

fn pad_frame(lx: i16, ly: i16, rx: i16, ry: i16, now_ms: u32) -> FrameInput {
    FrameInput {
        world_seconds_elapsed: DT,
        game_seconds_elapsed: DT,
        tick_length: DT,
        ticks_per_second: 30.0,
        stick_lx: lx,
        stick_ly: ly,
        stick_rx: rx,
        stick_ry: ry,
        gamepad_connected: 1,
        now_ms,
        ..Default::default()
    }
}

#[test]
fn in_game_guardian_stick_tracking_and_pc_mouse_bypass() {
    let mut sim = load_map("guardian", 1); // Team Slayer
    sim.units[0].team = 0;
    sim.units[1].team = 1;
    give_weapon(&mut sim, "battle_rifle");

    // Place player and enemy on clear flat sightline in open Guardian volume (world replaced for exact isolation,
    // then LOS wall tested explicitly).
    let real_world = std::mem::replace(&mut sim.world, CollisionMesh::empty());
    sim.units[0].body.pos = Vec3::new(0.0, 0.0, 0.0);
    sim.units[0].body.vel = Vec3::ZERO;
    sim.units[0].body.grounded = true;
    sim.units[0].body.ground_normal = Vec3::UP;
    sim.units[1].body.pos = Vec3::new(10.0, 0.0, 0.0);
    sim.units[1].body.vel = Vec3::new(0.0, 3.0, 1.5);
    sim.units[1].body.grounded = false; // airborne enemy

    // Reset controller to yaw=0, pitch=0
    let zero_yaw = sim.step_player_look(pad_frame(0, 0, 0, 0, 1000), true).yaw;
    let _ = zero_yaw;
    // Align enemy along current controller yaw so tests don't depend on initial spawn yaw.
    let start = *sim.step_player_look(pad_frame(0, 0, 0, 0, 1000), true);
    let dir = h3_sim::math::yaw_pitch_to_dir(start.yaw, start.pitch);
    let left = Vec3::new(-dir.y, dir.x, 0.0).normalize_or_zero();
    let eye0 = sim.units[0].body.eye_pos(&sim.sandbox.biped);
    // Put enemy torso marker right along (start.yaw, start.pitch) at distance 10 wu.
    sim.units[1].body.pos = eye0 + dir * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    sim.units[1].body.vel = left * 3.0 + Vec3::UP * 1.5;

    // 1. Direct compute_stick_tracking check: airborne enemy produces exact yaw & pitch angular vel!
    let tr = sim.compute_stick_tracking(start.yaw, start.pitch, -1);
    assert!((tr.scale - 1.0).abs() < 1e-4, "full magnetism scale on enemy: {}", tr.scale);
    assert!((tr.yaw - 0.3).abs() < 0.02, "expected ~0.3 rad/s yaw, got {}", tr.yaw);
    assert!((tr.pitch - 0.15).abs() < 0.02, "expected ~0.15 rad/s pitch, got {}", tr.pitch);

    // 2. Grounded enemy on flat floor strips vertical velocity -> pitch ~ 0!
    sim.units[1].body.grounded = true;
    sim.units[1].body.ground_normal = Vec3::UP;
    let tr_g = sim.compute_stick_tracking(start.yaw, start.pitch, -1);
    assert!((tr_g.scale - 1.0).abs() < 1e-4);
    assert!((tr_g.yaw - 0.3).abs() < 0.02);
    assert!(tr_g.pitch.abs() < 0.02, "grounded flat pitch should strip vz, got {}", tr_g.pitch);

    // 3. No movement (both sticks zero): aim_assist_applied MUST be 0, yaw_delta == 0!
    let idle = *sim.step_player_look(pad_frame(0, 0, 0, 0, 2000), false);
    assert_eq!(idle.aim_assist_applied, 0, "no movement -> no pull");
    assert_eq!(idle.yaw_delta, 0.0);
    assert_eq!(idle.pitch_delta, 0.0);

    // 4. Left stick strafe only (right stick zero) -> adhesion tracks moving enemy!
    sim.units[1].body.grounded = false;
    let strafe = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2033), false);
    assert_eq!(strafe.aim_assist_applied, 1, "left-stick motion enables adhesion");
    assert!(strafe.yaw_delta > 0.004, "reticle should pull toward +left moving enemy: {}", strafe.yaw_delta);
    assert!(strafe.pitch_delta > 0.001, "reticle should pull upward toward jumping enemy: {}", strafe.pitch_delta);

    // 5. Right stick friction (slowdown) on stationary enemy vs no enemy:
    sim.units[1].body.vel = Vec3::ZERO;
    sim.units[1].body.pos = eye0 + h3_sim::math::yaw_pitch_to_dir(strafe.yaw, strafe.pitch) * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    let with_enemy = *sim.step_player_look(pad_frame(0, 0, 18000, 0, 2066), false);
    assert_eq!(with_enemy.aim_assist_applied, 1);
    // Move enemy far away (no target) and compare right-stick turn rate
    sim.units[1].body.pos = Vec3::new(500.0, 500.0, 0.0);
    let no_target = *sim.step_player_look(pad_frame(0, 0, 18000, 0, 2100), false);
    assert_eq!(no_target.aim_assist_applied, 0);
    assert!(
        with_enemy.yaw_delta.abs() < no_target.yaw_delta.abs() * 0.5,
        "friction should reduce stick turn speed to ~40%: with={} vs no_target={}",
        with_enemy.yaw_delta, no_target.yaw_delta
    );

    // 6. Ally condition (Team Slayer same team -> scale == 0, no tracking)
    let cur_dir = h3_sim::math::yaw_pitch_to_dir(no_target.yaw, no_target.pitch);
    sim.units[1].body.pos = eye0 + cur_dir * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    sim.units[1].body.vel = left * 3.0;
    sim.units[1].team = 0; // ally!
    let ally_step = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2133), false);
    assert_eq!(ally_step.aim_assist_applied, 0, "ally must not trigger look magnetism");
    assert_eq!(ally_step.yaw_delta, 0.0);

    // 7. FFA condition (team == -1 -> enemy -> tracking active)
    sim.units[0].team = -1;
    sim.units[1].team = -1;
    let ffa_step = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2166), false);
    assert_eq!(ffa_step.aim_assist_applied, 1, "FFA units are enemies");

    // 8. Line-of-sight condition: opaque wall blocks tracking
    let wall_center = eye0 + h3_sim::math::yaw_pitch_to_dir(ffa_step.yaw, ffa_step.pitch) * 5.0;
    let side = Vec3::new(-cur_dir.y, cur_dir.x, 0.0).normalize_or_zero();
    sim.world = CollisionMesh::new(vec![CollisionTri::new(
        wall_center - side * 5.0 - Vec3::UP * 5.0,
        wall_center + Vec3::UP * 5.0,
        wall_center + side * 5.0 - Vec3::UP * 5.0,
        0,
        TRI_FLAG_SOLID,
    )]);
    let blocked = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2200), false);
    assert_eq!(blocked.aim_assist_applied, 0, "LOS wall must block look magnetism");
    assert_eq!(blocked.yaw_delta, 0.0);
    sim.world = CollisionMesh::empty();

    // 9. Camo >= 0.9 & dead enemy -> no tracking
    sim.units[1].vit.camo.strength = 0.95;
    let camo_step = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2233), false);
    assert_eq!(camo_step.aim_assist_applied, 0, "camo >= 0.9 must disable tracking");
    sim.units[1].vit.camo.strength = 0.0;
    sim.units[1].alive = false;
    let dead_step = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2266), false);
    assert_eq!(dead_step.aim_assist_applied, 0, "dead target must disable tracking");
    sim.units[1].alive = true;

    // 10. Zoom conditions: Sniper unzoomed (no magnetism) vs Sniper zoomed 4x (active)
    give_weapon(&mut sim, "sniper_rifle");
    let cur = *sim.step_player_look(pad_frame(0, 0, 0, 0, 2300), false);
    let d_now = h3_sim::math::yaw_pitch_to_dir(cur.yaw, cur.pitch);
    sim.units[1].body.pos = eye0 + d_now * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    let sniper_hip = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2333), false);
    assert_eq!(sniper_hip.aim_assist_applied, 0, "unzoomed sniper has secondary_flags&1 -> no magnetism");
    sim.units[0].zoom.level = 0; // 4x zoom
    let sniper_zoom = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 2366), false);
    assert_eq!(sniper_zoom.aim_assist_applied, 1, "zoomed sniper activates magnetism");

    // 11. PC mouse bypass (raw_look + 500 ms recent-motion window)
    give_weapon(&mut sim, "battle_rifle");
    let cur2 = *sim.step_player_look(pad_frame(0, 0, 0, 0, 3000), false);
    let d2 = h3_sim::math::yaw_pitch_to_dir(cur2.yaw, cur2.pitch);
    sim.units[1].body.pos = eye0 + d2 * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    let mouse_io = FrameInput {
        world_seconds_elapsed: DT,
        game_seconds_elapsed: DT,
        tick_length: DT,
        ticks_per_second: 30.0,
        mouse_dx: 10.0,
        mouse_dy: 0.0,
        mouse_moved: 1,
        now_ms: 5000,
        ..Default::default()
    };
    let m_res = *sim.step_player_look(mouse_io, false);
    assert_eq!(m_res.raw_look, 1, "raw mouse active");
    assert_eq!(m_res.mouse_aiming, 1, "mouse_aiming active");
    assert_eq!(m_res.aim_assist_applied, 0, "raw mouse bypasses look magnetism");

    // Stick input 200 ms later -> STILL bypassed by 500 ms mouse_aiming window!
    let d3 = h3_sim::math::yaw_pitch_to_dir(m_res.yaw, m_res.pitch);
    sim.units[1].body.pos = eye0 + d3 * 10.0 - Vec3::new(0.0, 0.0, 0.50);
    let recent_200 = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 5200), false);
    assert_eq!(recent_200.mouse_aiming, 1, "within 500ms mouse window");
    assert_eq!(recent_200.aim_assist_applied, 0, "recent mouse motion bypasses stick magnetism");

    // Stick input at 499 ms -> STILL bypassed!
    let recent_499 = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 5499), false);
    assert_eq!(recent_499.mouse_aiming, 1, "at 499ms still within <500ms window");
    assert_eq!(recent_499.aim_assist_applied, 0);

    // Stick input at 500 ms -> window expired, stick magnetism resumes!
    let after_500 = *sim.step_player_look(pad_frame(20000, 0, 0, 0, 5500), false);
    assert_eq!(after_500.mouse_aiming, 0, "at 500ms window expired");
    assert_eq!(after_500.aim_assist_applied, 1, "stick magnetism resumes after 500ms");

    // 12. Melee-only weapon (Energy Sword): active when charged, zero when depleted (age >= 1.0)
    give_weapon(&mut sim, "energy_blade");
    let d4 = h3_sim::math::yaw_pitch_to_dir(after_500.yaw, after_500.pitch);
    sim.units[1].body.pos = eye0 + d4 * 3.0 - Vec3::new(0.0, 0.0, 0.50);
    let sword_ok = sim.compute_stick_tracking(after_500.yaw, after_500.pitch, -1);
    assert!(sword_ok.scale > 0.5, "charged sword in 3 wu range has magnetism: {}", sword_ok.scale);
    sim.units[0].primary.age = 1.0;
    let sword_empty = sim.compute_stick_tracking(after_500.yaw, after_500.pitch, -1);
    assert_eq!(sword_empty.scale, 0.0, "depleted sword has no magnetism");

    // 13. Dual-wielding: SMG (mag_range 18) + Magnum (mag_range 20) extends range to 19 wu via secondary MAX!
    give_weapon(&mut sim, "smg");
    sim.units[1].body.pos = eye0 + d4 * 19.0 - Vec3::new(0.0, 0.0, 0.50);
    let smg_only = sim.compute_stick_tracking(after_500.yaw, after_500.pitch, -1);
    assert_eq!(smg_only.scale, 0.0, "single SMG at 19 wu exceeds 18 wu mag_range");
    let mag_idx = sim.sandbox.weapon_idx("magnum").unwrap();
    sim.units[0].dual = Some(WeaponInstance::new(&sim.sandbox.weapons[mag_idx]));
    let dual_res = sim.compute_stick_tracking(after_500.yaw, after_500.pitch, -1);
    assert!(dual_res.scale > 0.0, "dual SMG+Magnum uses MAX mag_range=20 wu: {}", dual_res.scale);

    // Restore real Guardian world and verify real-map LOS query runs without error
    sim.world = real_world;
    let _ = sim.step_player_look(pad_frame(20000, 0, 0, 0, 6500), false);
}

#[test]
fn in_game_valhalla_vehicle_occupancy_and_mounted_weapon_tracking() {
    let mut sim = load_map("valhalla", 1); // Team Slayer
    sim.units[0].team = 0;
    sim.units[1].team = 1;
    give_weapon(&mut sim, "battle_rifle");

    let vi = sim.vehicles.iter().position(|v| sim.vehicle_defs[v.class].id == "banshee").unwrap();
    sim.units[0].body.pos = Vec3::new(70.0, -101.0, 20.0);
    let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
    sim.vehicles[vi].rot = Vec3::ZERO;
    sim.vehicles[vi].velocity = Vec3::new(0.0, 4.0, 0.0);
    let center = sim.vehicle_defs[sim.vehicles[vi].class].targets[0].shape.points[0].bind;
    let expected_rel = sim.vehicle_defs[sim.vehicles[vi].class].targets[0].shape.relevance;
    sim.vehicles[vi].pos = eye + Vec3::new(12.0, 0.0, 0.0) - center;
    assert!(sim.world.has_los(eye, sim.vehicles[vi].world(center)));

    // Empty vehicle: not targetable -> scale == 0
    sim.units[1].body.pos = Vec3::new(-50.0, -50.0, 20.0);
    let empty_tr = sim.compute_stick_tracking(0.0, 0.0, -1);
    assert_eq!(empty_tr.scale, 0.0, "empty vehicle must not trigger magnetism");

    // Friendly-occupied vehicle -> friendly -> scale == 0
    sim.units[1].team = 0;
    sim.mount_seat(1, vi, 0);
    let ally_v = sim.compute_stick_tracking(0.0, 0.0, -1);
    assert_eq!(ally_v.scale, 0.0, "friendly vehicle must not trigger magnetism");

    // Enemy-occupied vehicle -> enemy -> scale matches real Banshee targeting_relevance (0.75)
    // and tracks vehicle velocity (~4 / 12 = 0.333 rad/s)
    sim.units[1].team = 1;
    let enemy_v = sim.compute_stick_tracking(0.0, 0.0, -1);
    assert!(
        (enemy_v.scale - expected_rel).abs() < 0.05,
        "enemy-occupied banshee scale={} vs tag relevance={}",
        enemy_v.scale, expected_rel
    );
    assert!((enemy_v.yaw - 4.0 / 12.0).abs() < 0.06, "tracks enemy vehicle velocity: {}", enemy_v.yaw);

    // Shooter seated in armed Hornet driver seat (3P following camera + mounted weapon)
    if let Some(hi) = sim.vehicles.iter().position(|v| sim.vehicle_defs[v.class].id == "hornet") {
        sim.vehicles[hi].pos = Vec3::new(70.0, -101.0, 20.0);
        sim.vehicles[hi].rot = Vec3::ZERO;
        sim.vehicles[hi].velocity = Vec3::ZERO;
        sim.mount_seat(0, hi, 0);
        let hornet_tr = sim.compute_stick_tracking(0.0, 0.0, -1);
        assert!(hornet_tr.scale > 0.0, "armed hornet driver tracks enemy vehicle: {}", hornet_tr.scale);
        assert!(hornet_tr.yaw > 0.1, "armed hornet driver tracks lateral velocity: {}", hornet_tr.yaw);
        sim.leave_seat(0);
    }

    // Shooter seated in Warthog driver (unarmed) -> scale == 0
    if let Some(wi) = sim.vehicles.iter().position(|v| sim.vehicle_defs[v.class].id == "warthog") {
        sim.vehicles[wi].pos = Vec3::new(70.0, -101.0, 20.0);
        sim.vehicles[wi].rot = Vec3::ZERO;
        sim.mount_seat(0, wi, 0);
        let drv_tr = sim.compute_stick_tracking(0.0, 0.0, -1);
        assert_eq!(drv_tr.scale, 0.0, "unarmed warthog driver has no look magnetism");
        // Passenger seat (seat 1) holding melee-only Energy Sword -> no magnetism while seated!
        give_weapon(&mut sim, "energy_blade");
        sim.leave_seat(0);
        sim.mount_seat(0, wi, 1);
        let pax_sword = sim.compute_stick_tracking(0.0, 0.0, -1);
        assert_eq!(pax_sword.scale, 0.0, "seated passenger with melee-only weapon gets no magnetism");
        sim.leave_seat(0);
    }
}
