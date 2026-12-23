//! Native source-parity & live Simulation verification for Halo 3's
//! `exit_and_detach` controller (`seat_detach.cpp.in` / `seat_detach.rs`),
//! its two same-frame frame-13 sound cues, 14-frame animation lifecycle,
//! detachment damage, mounted inventory transfer, and 3P camera handoff.
use std::path::Path;

use h3_sim::{
    clock::DT,
    data::Placement,
    frame::HEADER,
    game::{Simulation, BTN_PICKUP},
    math::Vec3,
    physics::{BTN_MELEE, BTN_SWITCH_WEAPON},
    seat_detach::*,
    source,
    vehicles::Vehicle,
    weapons::WeaponInstance,
};

const TURRET_SEAT_FLAGS: u32 = 0x0550_0018; // machinegun_turret & plasma_cannon seat[0] (bits 3,4,20,22,24,26)
const WARTHOG_TURRET_FLAGS: u32 = 0x0010_1198;
const SHADE_FLAGS: u32 = 0x0000_001c;

fn load_valhalla() -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read = |name: &str| std::fs::read(dir.join(name)).expect("build local assets first");
    let mut sim = Simulation::from_packs(
        &read("valhalla_collision.bin"),
        &read("valhalla_meta.json"),
        &read("sandbox_data.json"),
        &read("models_manifest.json"),
        2,
        0,
        117,
    )
    .expect("load valhalla simulation");
    for brain in &mut sim.brains {
        *brain = None;
    }
    sim
}

fn spawn_turret(sim: &mut Simulation, id: &str, pos: Vec3, respawn_s: i32) -> usize {
    let class = sim
        .vehicle_defs
        .iter()
        .position(|d| d.id == id)
        .unwrap_or_else(|| panic!("missing turret class {id}"));
    let def = &sim.vehicle_defs[class];
    let place = Placement {
        id: id.to_string(),
        position: pos,
        rotation: Vec3::ZERO,
        scale: 1.0,
        respawn: respawn_s,
        spawn_flags: 0,
        team: -1,
        fields: Vec::new(),
        extra: Default::default(),
    };
    let vi = sim.vehicles.len();
    sim.vehicles
        .push(Vehicle::new(sim.next_vehicle, class, &place, def, &sim.sandbox));
    sim.next_vehicle += 1;
    vi
}

fn place_behind_turret(sim: &mut Simulation, ui: usize, vi: usize) -> (f32, f32) {
    let mut approach = sim.vehicles[vi].world(Vec3::new(-0.65, 0.0, 0.0));
    if let Some((z, _)) = sim.world.ground_height_below(approach + Vec3::UP * 1.5, 4.0) {
        approach.z = z;
    }
    let eye = approach + Vec3::UP * sim.sandbox.biped.standing_eye;
    let look = sim.vehicles[vi].world(Vec3::new(0.10, -0.03, 0.35));
    let d = (look - eye).normalize_or_zero();
    let yaw = d.y.atan2(d.x);
    let pitch = d.z.clamp(-1.0, 1.0).asin();
    sim.units[ui].body.pos = approach;
    sim.units[ui].body.prev_pos = approach;
    sim.units[ui].body.vel = Vec3::ZERO;
    sim.units[ui].body.grounded = true;
    sim.units[ui].body.yaw = yaw;
    sim.units[ui].body.prev_yaw = yaw;
    sim.units[ui].body.pitch = pitch;
    sim.units[ui].body.prev_pitch = pitch;
    (yaw, pitch)
}

fn read_transits(sim: &Simulation) -> Vec<[f32; 10]> {
    let count = sim.render_buf[22].to_bits() as usize;
    let offset = sim.render_buf[23].to_bits() as usize;
    (0..count)
        .map(|i| {
            let mut row = [0.0f32; 10];
            row.copy_from_slice(&sim.render_buf[offset + i * 10..offset + (i + 1) * 10]);
            row
        })
        .collect()
}

#[test]
fn seat_detach_submit_step_and_prompt_match_halo3_source() {
    // 1. Detachable turret seat + melee -> action 14, state 1190, exit_to_default=1, detach=1.
    let mut sub = SubmitInput {
        action_flags_u32: PLAYER_ACTION_FLAG_USE_MELEE,
        button_flags_u16: 0,
        _pad0: 0,
        seat_flags: TURRET_SEAT_FLAGS,
        vehicle_unit_flags: 0,
        has_parent_seat: 1,
        active_task_action: ACTION_NONE,
        current_state_id: STATE_IDLE,
        channel_frame_position: 0.0,
        has_exit_clip: 1,
        has_boarding_occupant: 0,
        is_predicted: 0,
        force: 0,
    };
    let out = evaluate_submit(&sub);
    assert_eq!(out.submitted, 1);
    assert_eq!(out.action, ACTION_VEHICLE_EXIT_AND_DETACH);
    assert_eq!(out.animation_state, STATE_EXIT_AND_DETACH);
    assert_eq!(out.exit_to_default, 1);
    assert_eq!(out.detach, 1);
    assert_eq!(out.recorded_exit, 1);
    assert_eq!(out.unhid_unit, 1);

    // 2. Normal exit [E] during ENTER (< 1.0s) blocked; >= 1.0s succeeds; melee detach interrupts ENTER at frame 5!
    sub.action_flags_u32 = 0;
    sub.button_flags_u16 = PLAYER_BUTTON_FLAG_ACTION_PRESSED;
    sub.active_task_action = ACTION_VEHICLE_ENTER;
    sub.current_state_id = STATE_ENTER;
    sub.channel_frame_position = 5.0; // 5/30 = 0.167s < 1.0s
    let blocked = evaluate_submit(&sub);
    assert_eq!(blocked.submitted, 0);
    assert_eq!(blocked.blocked_by_entering_gate, 1);

    sub.channel_frame_position = 30.0; // 1.0s
    let allowed = evaluate_submit(&sub);
    assert_eq!(allowed.submitted, 1);
    assert_eq!(allowed.action, ACTION_VEHICLE_EXIT);
    assert_eq!(allowed.animation_state, STATE_EXIT);
    assert_eq!(allowed.detach, 0);
    assert_eq!(allowed.exit_to_default, 1);

    sub.action_flags_u32 = PLAYER_ACTION_FLAG_USE_MELEE;
    sub.button_flags_u16 = 0;
    sub.channel_frame_position = 5.0;
    let interrupt = evaluate_submit(&sub);
    assert_eq!(interrupt.submitted, 1);
    assert_eq!(interrupt.action, ACTION_VEHICLE_EXIT_AND_DETACH);
    assert_eq!(interrupt.animation_state, STATE_EXIT_AND_DETACH);
    assert_eq!(interrupt.detach, 1);

    // 3. Mid-detach cannot be interrupted by [E] or [Q]/[F] (priority 10, flags 0x8).
    sub.active_task_action = ACTION_VEHICLE_EXIT_AND_DETACH;
    sub.current_state_id = STATE_EXIT_AND_DETACH;
    let mid = evaluate_submit(&sub);
    assert_eq!(mid.submitted, 0);
    assert_eq!(mid.blocked_by_priority, 1);

    // 4. Non-detachable seats ignore melee detach; linked boarder blocks normal exit.
    for &flags in &[WARTHOG_TURRET_FLAGS, SHADE_FLAGS] {
        let mut s = sub;
        s.seat_flags = flags;
        s.active_task_action = ACTION_NONE;
        s.current_state_id = STATE_IDLE;
        s.action_flags_u32 = PLAYER_ACTION_FLAG_USE_MELEE;
        s.button_flags_u16 = 0;
        assert_eq!(evaluate_submit(&s).submitted, 0);

        s.action_flags_u32 = 0;
        s.button_flags_u16 = PLAYER_BUTTON_FLAG_ACTION_PRESSED;
        s.has_boarding_occupant = 1;
        let b = evaluate_submit(&s);
        assert_eq!(b.submitted, 0);
        assert_eq!(b.blocked_by_boarder, 1);
    }

    // 5. Predicted client mode emits simulation_request_unit_exit_vehicle.
    let pred = evaluate_submit(&SubmitInput {
        action_flags_u32: PLAYER_ACTION_FLAG_USE_MELEE,
        seat_flags: TURRET_SEAT_FLAGS,
        has_parent_seat: 1,
        active_task_action: ACTION_NONE,
        current_state_id: STATE_IDLE,
        has_exit_clip: 1,
        is_predicted: 1,
        ..SubmitInput::default()
    });
    assert_eq!(pred.predicted_request, 1);
    assert_eq!(pred.predicted_detach, 1);

    // 6. 14-frame exit_and_detach completion & inventory transfer (0, 1, 2 personal weapons,
    //    existing support weapon -> stow, 4 full slots -> slot -1, stale age cleared).
    for f in 0..13 {
        let st = evaluate_step(&StepInput {
            frame: f,
            frame_count: 14,
            exit_to_default: 1,
            detach: 1,
            detached_weapon_def: 42,
            detachment_damage_def: 99,
            inventory_weapons: [10, 11, -1, -1],
            inventory_ages: [100, 50, 999, 0],
            inventory_support: [0, 0, 0, 0],
            current_weapon_slot: 0,
            desired_weapon_slot: -1,
            ..StepInput::default()
        });
        assert_eq!(st.finished, 0);
        assert!((st.playback_ratio - (f as f32 / 13.0)).abs() < 1e-6);
        assert_eq!(st.detached_weapon_spawned, 0);
        assert_eq!(st.detachment_damage_applied, 0);
    }
    for (inv, expected_slot) in [
        ([-1, -1, -1, -1], 0),
        ([10, -1, -1, -1], 1),
        ([10, 11, -1, -1], 2),
    ] {
        let fin = evaluate_step(&StepInput {
            frame: 13,
            frame_count: 14,
            exit_to_default: 1,
            detach: 1,
            detached_weapon_def: 42,
            detachment_damage_def: 99,
            inventory_weapons: inv,
            inventory_ages: [100, 50, 999, 0],
            inventory_support: [0, 0, 0, 0],
            current_weapon_slot: if inv[0] >= 0 { 0 } else { -1 },
            desired_weapon_slot: -1,
            ..StepInput::default()
        });
        assert_eq!(fin.finished, 1);
        assert_eq!(fin.playback_ratio, 1.0);
        assert_eq!(fin.exit_seat_called, 1);
        assert_eq!(fin.exit_fast, 1);
        assert_eq!(fin.exit_reset_velocity, 1);
        assert_eq!(fin.exit_immediate_weapon_ready, 1);
        assert_eq!(fin.motor_program, MOTOR_PROGRAM_GROUND);
        assert_eq!(fin.detached_weapon_spawned, 1);
        assert_eq!(fin.detached_weapon_def, 42);
        assert_eq!(fin.inventory_slot_added, expected_slot);
        assert_eq!(fin.equipped_slot, expected_slot);
        assert_eq!(fin.immediate_equip, 1);
        assert_eq!(fin.stowed_instead, 0);
        assert_eq!(fin.detachment_damage_applied, 1);
        assert_eq!(fin.detachment_damage_def, 99);
        assert_eq!(fin.damage_target_vehicle, 1);
    }

    // Existing support weapon in slot 0 -> newly detached turret stows instead.
    let stow = evaluate_step(&StepInput {
        frame: 13,
        frame_count: 14,
        exit_to_default: 1,
        detach: 1,
        detached_weapon_def: 42,
        detachment_damage_def: 99,
        inventory_weapons: [10, 11, -1, -1],
        inventory_ages: [100, 50, 0, 0],
        inventory_support: [1, 0, 0, 0],
        current_weapon_slot: 0,
        desired_weapon_slot: -1,
        ..StepInput::default()
    });
    assert_eq!(stow.inventory_slot_added, 2);
    assert_eq!(stow.equipped_slot, 0);
    assert_eq!(stow.immediate_equip, 0);
    assert_eq!(stow.stowed_instead, 1);

    // All 4 inventory slots occupied -> cannot add to inventory (slot -1).
    let full = evaluate_step(&StepInput {
        frame: 13,
        frame_count: 14,
        exit_to_default: 1,
        detach: 1,
        detached_weapon_def: 42,
        detachment_damage_def: 99,
        inventory_weapons: [10, 11, 12, 13],
        inventory_ages: [100, 50, 20, 10],
        inventory_support: [0, 0, 0, 0],
        current_weapon_slot: 0,
        desired_weapon_slot: -1,
        ..StepInput::default()
    });
    assert_eq!(full.detached_weapon_spawned, 1);
    assert_eq!(full.inventory_slot_added, -1);
    assert_eq!(full.detachment_damage_applied, 1);

    // 7. Prompt priority (boarding grenade > boarding melee > detach weapon).
    let p_turret = evaluate_prompt(&PromptInput {
        has_parent_seat: 1,
        seat_flags: TURRET_SEAT_FLAGS,
        detach_weapon_string: 7001,
        ..PromptInput::default()
    });
    assert_eq!(p_turret, PromptOutput { posted: 1, string_id: 7001, can_respond: 0 });
    let p_grenade = evaluate_prompt(&PromptInput {
        has_parent_seat: 1,
        seat_flags: 1 << SEAT_FLAG_BOARDING_BIT,
        grenade_count: 1,
        has_grenade_marker: 1,
        boarding_grenade_marker: 500,
        boarding_grenade_string: 8001,
        boarding_melee_string: 8002,
        detach_weapon_string: 7001,
    });
    assert_eq!(p_grenade.string_id, 8001);
    assert_eq!(active_action_from_state(STATE_EXIT_AND_DETACH), ACTION_VEHICLE_EXIT_AND_DETACH);
}

#[test]
fn exit_and_detach_live_simulation_sounds_animation_inventory_and_camera() {
    for &(turret_id, expected_ready_cue, use_placed) in &[
        ("machinegun_turret", "mc_combat_turret_ready", true),
        ("plasma_cannon", "turret_generic_ready", false),
    ] {
        let mut sim = load_valhalla();
        let ar_idx = sim.sandbox.weapon_idx("assault_rifle").expect("assault_rifle");
        let br_idx = sim.sandbox.weapon_idx("battle_rifle").expect("battle_rifle");
        let turret_widx = sim.sandbox.weapon_idx(turret_id).expect("detached weapon def");
        let smg_idx = sim.sandbox.weapon_idx("smg").expect("smg");

        let vi = if use_placed {
            sim.vehicles
                .iter()
                .position(|v| sim.vehicle_defs[v.class].id == turret_id)
                .expect("placed valhalla machinegun_turret")
        } else {
            let mg_vi = sim
                .vehicles
                .iter()
                .position(|v| sim.vehicle_defs[v.class].id == "machinegun_turret")
                .expect("placed turret reference pos");
            let base_pos = sim.vehicles[mg_vi].pos;
            sim.vehicles[mg_vi].inactive = u32::MAX;
            spawn_turret(&mut sim, turret_id, base_pos, 60)
        };
        assert_eq!(sim.vehicles[vi].health, 175.0);

        // Give player AR (primary) + BR (secondary) + left-hand SMG (dual) on machinegun_turret,
        // and carried support weapon (flamethrower) + stowed AR + secondary BR on plasma_cannon,
        // verifying motor_task_enter_seat_internal drops both dual (action 47) and support (action 46).
        let flame_idx = sim.sandbox.weapon_idx("flamethrower").expect("flamethrower");
        if use_placed {
            sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
            sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[br_idx]));
            sim.units[0].dual = Some(WeaponInstance::new(&sim.sandbox.weapons[smg_idx]));
            sim.units[0].stowed = None;
        } else {
            sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[flame_idx]);
            sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[br_idx]));
            sim.units[0].stowed = Some(WeaponInstance::new(&sim.sandbox.weapons[ar_idx]));
            sim.units[0].dual = None;
        }

        // Approach behind turret and press [E] to mount.
        let (yaw, pitch) = place_behind_turret(&mut sim, 0, vi);
        sim.set_player_input(0.0, 0.0, yaw, pitch, BTN_PICKUP, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.seat_of(0), Some((vi, 0)), "{turret_id}: must mount seat 0");
        assert!(sim.units[0].dual.is_none(), "{turret_id}: mounting must drop dual weapon");
        assert_eq!(
            sim.units[0].primary.weapon_idx, ar_idx,
            "{turret_id}: mounting while carrying support weapon must drop it and restore stowed AR"
        );
        assert!(sim.units[0].stowed.is_none(), "{turret_id}: stowed slot cleared after support drop on mount");
        assert_eq!(sim.units[0].transit.map(|t| t.action), Some(STATE_ENTER));

        // Pressing [E] on frame 2 of ENTER (< 1.0s) must be blocked by entering gate.
        sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, yaw, pitch, BTN_PICKUP, 0, -1, -1);
        sim.step(DT);
        assert_eq!(
            sim.units[0].transit.map(|t| t.action),
            Some(STATE_ENTER),
            "{turret_id}: [E] must be blocked while entering < 1.0s"
        );

        // Finish ENTER animation so player is idle-mounted and detach prompt is shown.
        for _ in 0..20 {
            sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
            sim.step(DT);
        }
        assert!(sim.units[0].transit.is_none(), "{turret_id}: enter animation should settle");
        assert_eq!(sim.seat_of(0), Some((vi, 0)));
        sim.build_hud_json();
        let hud: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).expect("parse hud json");
        let prompt = hud["pickup_prompt"].as_str().unwrap_or("");
        assert!(
            prompt.contains("Detach"),
            "{turret_id}: expected detach prompt while seated, got {prompt:?}"
        );

        // Press melee ([Q]/[F]) to trigger exit_and_detach!
        sim.audio_events.clear();
        sim.set_player_input(0.0, 0.0, yaw, pitch, BTN_MELEE, 0, -1, -1);
        sim.step(DT);
        let t0 = sim.units[0].transit.expect("exit_and_detach transit task must start");
        assert_eq!(t0.action, STATE_EXIT_AND_DETACH, "{turret_id}: must start state 1190");
        assert_eq!(
            sim.seat_clips.paths[t0.path].roots.len(),
            14,
            "{turret_id}: exit_and_detach clip must be 14 frames"
        );
        assert!(
            !sim.audio_events.iter().any(|e| e.key == "turret_detach" || e.key == expected_ready_cue),
            "{turret_id}: frame-13 detach sounds must not fire on frame 0"
        );

        // Step frames 1..=12: rider stays mounted, transit streams state 1190,
        // mid-detach melee/pickup cannot interrupt, zero detach sounds early, turret alive.
        for expected_frame in 1u32..=12 {
            sim.audio_events.clear();
            let try_interrupt = if expected_frame == 6 { BTN_PICKUP | BTN_MELEE } else { 0 };
            sim.set_player_input(0.0, 0.0, yaw, pitch, try_interrupt, 0, -1, -1);
            sim.step(DT);

            assert_eq!(sim.seat_of(0), Some((vi, 0)), "{turret_id}: frame {expected_frame} still mounted");
            let task = sim.units[0].transit.expect("still in exit_and_detach");
            assert_eq!(task.action, STATE_EXIT_AND_DETACH);
            assert_eq!(task.elapsed(sim.sim_tick), expected_frame);

            let transits = read_transits(&sim);
            assert!(
                transits.iter().any(|r| r[0] == 0.0 && r[2] == STATE_EXIT_AND_DETACH as f32),
                "{turret_id}: frame {expected_frame} must publish state 1190 in H3RF transits"
            );
            assert!(
                !sim.audio_events.iter().any(|e| e.key == "turret_detach" || e.key == expected_ready_cue),
                "{turret_id}: frame {expected_frame} must not fire frame-13 sounds early"
            );
            assert_eq!(sim.vehicles[vi].health, 175.0);
            assert_eq!(sim.units[0].primary.weapon_idx, ar_idx);
        }

        // Frame 13 (exact 14th frame!):
        //   - BOTH same-frame sounds fire on this tick
        //   - exit_and_detach animation completes & dismounts rider
        //   - mounted inventory transfer equips detached turret while preserving AR (stowed) + BR (secondary)
        //   - detachment damage (1000 > 175) kills stationary turret & schedules 60s (1800 tick) respawn
        //   - camera stays 3P and begins 0.5s smooth transition to biped_support_camera!
        sim.audio_events.clear();
        sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
        sim.step(DT);

        let frame13_keys: Vec<&str> = sim.audio_events.iter().map(|e| e.key.as_str()).collect();
        assert!(
            frame13_keys.contains(&"turret_detach") && frame13_keys.contains(&expected_ready_cue),
            "{turret_id}: frame 13 must emit BOTH same-frame sounds [\"turret_detach\", \"{expected_ready_cue}\"], got {frame13_keys:?}"
        );
        for &cue in &["turret_detach", expected_ready_cue] {
            let ev = sim.audio_events.iter().find(|e| e.key == cue).unwrap();
            assert_eq!(ev.pos, None, "{turret_id}: local player cue {cue} must be non-spatial");
        }

        assert_eq!(sim.seat_of(0), None, "{turret_id}: must dismount at frame 13");
        assert!(sim.units[0].transit.is_none(), "{turret_id}: transit must clear on completion");
        assert_eq!(sim.vehicles[vi].occupants[0], None);

        // Detachment damage killed the stationary turret and started 60s respawn.
        assert_eq!(sim.vehicles[vi].health, 0.0, "{turret_id}: detachment damage must kill turret");
        assert!(!sim.vehicles[vi].active(), "{turret_id}: detached turret vehicle must be inactive");
        assert_eq!(
            sim.vehicles[vi].inactive,
            sim.sim_tick + 60 * 30,
            "{turret_id}: must schedule 60s (1800 tick) respawn"
        );

        // Mounted inventory transfer: detached turret equipped in primary, AR preserved in stowed, BR in secondary!
        assert_eq!(sim.units[0].primary.weapon_idx, turret_widx, "{turret_id}: must equip detached turret");
        assert!(sim.sandbox.weapons[sim.units[0].primary.weapon_idx].support);
        assert!(sim.sandbox.weapons[sim.units[0].primary.weapon_idx].third_person);
        if turret_id == "machinegun_turret" {
            assert_eq!(sim.units[0].primary.mag_loaded, 200, "detached machinegun_turret has 200 rounds");
        } else {
            assert_eq!(sim.units[0].primary.age, 0.0, "detached plasma_cannon starts at full charge");
        }
        assert_eq!(
            sim.units[0].stowed.as_ref().map(|w| w.weapon_idx),
            Some(ar_idx),
            "{turret_id}: primary AR must be preserved in stowed slot"
        );
        assert_eq!(
            sim.units[0].secondary.as_ref().map(|w| w.weapon_idx),
            Some(br_idx),
            "{turret_id}: secondary BR must remain intact"
        );

        // Camera handoff: stays 3P and transitions smoothly (0.5s) from turret track to biped_support_camera!
        assert_eq!(sim.render_buf[HEADER + 7], 1.0, "{turret_id}: must stay 3P after detach");
        assert!(
            sim.seat_camera_state().is_transitioning(),
            "{turret_id}: unit/seat change on detach must trigger 0.5s smooth transition to biped_support_camera"
        );

        // After settling on flat unobstructed space, camera matches biped_support_camera track.
        let settle_yaw = sim.units[0].body.yaw;
        for _ in 0..25 {
            sim.set_player_input(0.0, 0.0, settle_yaw, 0.0, 0, 0, -1, -1);
            sim.step(DT);
        }
        assert_eq!(sim.render_buf[HEADER + 7], 1.0);
        let authored_dist = source::follow_camera(&sim.biped_camera.camera, 0.0)
            .expect("biped_camera track")
            .len();
        assert!(
            (sim.seat_camera_state().focus_distance - authored_dist).abs() < 0.05,
            "{turret_id}: settled focus_distance {} should match biped_support_camera {}",
            sim.seat_camera_state().focus_distance,
            authored_dist
        );

        // Switching off detached turret drops it and preserves BOTH personal weapons (AR + BR)!
        sim.set_player_input(0.0, 0.0, settle_yaw, 0.0, BTN_SWITCH_WEAPON, 0, -1, -1);
        sim.step(DT);
        assert!(sim.units[0].stowed.is_none(), "{turret_id}: stowed slot must empty after dropping support weapon");
        let kept = [
            sim.units[0].primary.weapon_idx,
            sim.units[0].secondary.as_ref().expect("secondary must survive").weapon_idx,
        ];
        assert!(
            kept.contains(&ar_idx) && kept.contains(&br_idx),
            "{turret_id}: both personal weapons (AR={ar_idx}, BR={br_idx}) must survive detach+drop, got {kept:?}"
        );
    }
}

#[test]
fn exit_and_detach_interrupts_enter_and_normal_exit_keeps_turret_alive() {
    let mut sim = load_valhalla();
    let ar_idx = sim.sandbox.weapon_idx("assault_rifle").expect("assault_rifle");
    let br_idx = sim.sandbox.weapon_idx("battle_rifle").expect("battle_rifle");
    let mg_widx = sim.sandbox.weapon_idx("machinegun_turret").expect("machinegun_turret");
    let vi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "machinegun_turret")
        .expect("valhalla machinegun_turret");

    // Part A: Normal [E] exit plays 20-frame exit (state 85), leaves turret alive, no detach weapon!
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
    sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[br_idx]));
    let (yaw, pitch) = place_behind_turret(&mut sim, 0, vi);
    sim.set_player_input(0.0, 0.0, yaw, pitch, BTN_PICKUP, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.seat_of(0), Some((vi, 0)), "must mount turret before normal exit");
    for _ in 0..20 {
        sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
        sim.step(DT);
    }
    sim.set_player_input(0.0, 0.0, yaw, pitch, BTN_PICKUP, 0, -1, -1);
    sim.step(DT);
    let ex_task = sim.units[0].transit.expect("normal exit task");
    assert_eq!(ex_task.action, STATE_EXIT);
    assert_eq!(sim.seat_clips.paths[ex_task.path].roots.len(), 20);
    for _ in 0..19 {
        sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert_eq!(sim.seat_of(0), None);
    assert!(sim.vehicles[vi].active() && sim.vehicles[vi].health == 175.0, "normal exit keeps turret alive");
    assert_eq!(sim.units[0].primary.weapon_idx, ar_idx, "normal exit keeps AR equipped");

    // Part B: Remote unit (ui = 1 != sim.local) interrupts ENTER at frame 3 with melee detach
    //         and emits BOTH frame-13 sounds with spatial 3D position!
    sim.units[1].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
    sim.units[1].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[br_idx]));
    let (ryaw, rpitch) = place_behind_turret(&mut sim, 1, vi);
    sim.units[1].input.yaw = ryaw;
    sim.units[1].input.pitch = rpitch;
    sim.units[1].input.buttons = BTN_PICKUP;
    sim.units[1].input.prev_buttons = 0;
    sim.step(DT);
    assert_eq!(sim.seat_of(1), Some((vi, 0)));
    assert_eq!(sim.units[1].transit.map(|t| t.action), Some(STATE_ENTER));

    for _ in 0..2 {
        sim.units[1].input.prev_buttons = sim.units[1].input.buttons;
        sim.units[1].input.buttons = 0;
        sim.step(DT);
    }
    // Interrupt ENTER at frame 3 with BTN_MELEE (no < 1.0s gate for detach!).
    sim.units[1].input.prev_buttons = 0;
    sim.units[1].input.buttons = BTN_MELEE;
    sim.step(DT);
    assert_eq!(
        sim.units[1].transit.map(|t| t.action),
        Some(STATE_EXIT_AND_DETACH),
        "melee detach must interrupt ENTER before 1.0s"
    );

    let mut saw_spatial_pair = false;
    for _ in 1..=13 {
        sim.audio_events.clear();
        sim.units[1].input.prev_buttons = sim.units[1].input.buttons;
        sim.units[1].input.buttons = 0;
        sim.step(DT);
        let d_ev = sim.audio_events.iter().find(|e| e.key == "turret_detach");
        let r_ev = sim.audio_events.iter().find(|e| e.key == "mc_combat_turret_ready");
        if let (Some(d), Some(r)) = (d_ev, r_ev) {
            assert!(d.pos.is_some() && r.pos.is_some(), "remote detach cues must carry 3D world pos");
            saw_spatial_pair = true;
        }
    }
    assert!(saw_spatial_pair, "remote unit must emit both spatial frame-13 detach sounds");
    assert_eq!(sim.seat_of(1), None);
    assert_eq!(sim.units[1].primary.weapon_idx, mg_widx);
    assert_eq!(sim.units[1].stowed.as_ref().map(|w| w.weapon_idx), Some(ar_idx));
    assert_eq!(sim.units[1].secondary.as_ref().map(|w| w.weapon_idx), Some(br_idx));
    assert!(!sim.vehicles[vi].active());
}
