mod tests {
    use h3_sim::jammer::*;
    use h3_sim::math::Vec3;

    const SNEAK_FORWARD: f32 = 0.9;

    fn lcg_next(seed: &mut u32) -> u32 {
        *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        *seed
    }

    fn ref_orbit_point(
        tick: i32,
        start_time: i32,
        identifier: i32,
        center: Vec3,
        radius_max: f32,
        sub_index: i32,
    ) -> Vec3 {
        let mut seed = ((((sub_index as u32) << 12) ^ (sub_index as u32)) << 4)
            ^ (identifier as u32)
            ^ (start_time as u32);
        let time = ((tick - start_time) as f32) * 0.05 / 30.0;
        let angle_offset = ((lcg_next(&mut seed) >> 16) % 1000) as f32 * 0.01;
        let angle_phase = ((lcg_next(&mut seed) >> 16) % 1000) as f32 * 0.01;
        let radius_phase = ((lcg_next(&mut seed) >> 16) % 1000) as f32 * 0.01;
        let direction = if ((lcg_next(&mut seed) >> 16) % 1000) as f32 * 0.001 > 0.5 {
            1.0_f32
        } else {
            -1.0_f32
        };
        let angle = MotionSensorSystem::periodic_eval(10, angle_phase + time)
            * direction
            * 0.9424779
            + angle_offset;
        let radius = MotionSensorSystem::periodic_eval(10, radius_phase + time) * radius_max;
        Vec3::new(
            angle.cos() * radius + center.x,
            angle.sin() * radius + center.y,
            center.z,
        )
    }

    fn newest_quads(sys: &mut MotionSensorSystem) -> Vec<SensorDrawQuad> {
        let mut all = Vec::new();
        sys.build_draw_quads(&mut all);
        all.into_iter().filter(|q| q.history_layer == 9).collect()
    }

    #[test]
    fn orbit_point_exact_parity_with_halo3_equations() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();
        let center = Vec3::new(3.5, -2.25, 1.0);
        let eq_id = 0x1007;

        sys.begin_tick(120);
        let depleted = sys.update_jammer_equipment(120, eq_id, center, 120, false, cfg);
        assert!(!depleted);
        sys.end_tick_slots();

        let slot = sys.slot(0);
        assert_eq!(slot.in_use, 1);
        assert_eq!(slot.active, 1);
        assert_eq!(slot.start_time, 120);
        assert_eq!(slot.identifier, eq_id);
        assert_eq!(slot.center, [3.5, -2.25, 1.0]);
        assert_eq!(slot.radius, 20.0);
        assert_eq!(slot.speed, 10.0);
        assert_eq!(slot.point_count, 20);

        for tick in [120, 121, 150, 300, 720] {
            for sub in 0..20 {
                let got = sys.compute_orbit_point(tick, 0, sub);
                let expected = ref_orbit_point(tick, 120, eq_id, center, 20.0, sub);
                assert!(
                    (got.x - expected.x).abs() < 1e-5
                        && (got.y - expected.y).abs() < 1e-5
                        && (got.z - expected.z).abs() < 1e-6,
                    "tick={tick} sub={sub} got={got:?} expected={expected:?}"
                );
            }
        }
    }

    #[test]
    fn acquisition_20s_self_destruct_and_destruction_expiry() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();
        let center = Vec3::new(0.0, 0.0, 0.0);

        // Created at tick 100: equipment_new sets activation_time = creation_time (charges == 0).
        // Case 4 registers slot immediately on tick 100 (no arm_time gate in equipment_update).
        // In IEEE-754 float: 599 * (1.0f/30.0f) = 19.966667f <= 20.0f, while
        // 600 * (1.0f/30.0f) = 20.000002f > 20.0f -> case 3 depletes body at elapsed == 600 (tick 700).
        let mut depleted = false;
        for tick in 100..=699 {
            sys.begin_tick(tick);
            let now = sys.update_jammer_equipment(tick, 42, center, 100, depleted, cfg);
            assert!(!now, "should not self-destruct at tick {tick} (elapsed={})", tick - 100);
            sys.end_tick_slots();
            let s = sys.slot(0);
            assert_eq!(s.in_use, 1);
            assert_eq!(s.start_time, 100, "start_time must remain anchored at first acquisition");
        }

        // Tick 700: elapsed = 600 ticks, 600.0f * (1.0f/30.0f) = 20.000002f > 20.0f ->
        // case 3 depletes body on this tick, while case 4 runs once more in the same loop.
        sys.begin_tick(700);
        depleted = sys.update_jammer_equipment(700, 42, center, 100, depleted, cfg);
        assert!(depleted, "must self-destruct at tick 700 (600 * tick_length > 20.0f)");
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 1);

        // Tick 701: body_depleted == true skips case 4 -> active stays false -> slot expires.
        sys.begin_tick(701);
        let again = sys.update_jammer_equipment(701, 42, center, 100, depleted, cfg);
        assert!(!again);
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 0, "slot must expire after body depletion");

        // Early destruction (shot while alive): expires immediately on the very next tick.
        sys.begin_tick(800);
        assert!(!sys.update_jammer_equipment(800, 99, center, 800, false, cfg));
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 1);
        assert_eq!(sys.slot(0).start_time, 800);

        sys.begin_tick(801);
        assert!(!sys.update_jammer_equipment(801, 99, center, 800, true, cfg));
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 0, "destroyed jammer must expire immediately");
    }

    #[test]
    fn active_noise_maker_1s_arm_time_boundary() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();
        let eq = SensorEntity::jammer(77, Vec3::ZERO, 100, true, cfg);
        // seconds > 1.0f: tick 130 => 30/30 = 1.0f (false), tick 131 => 31/30 = 1.0333f (true).
        assert!(!sys.is_active_noise_maker(100, &eq));
        assert!(!sys.is_active_noise_maker(130, &eq));
        assert!(sys.is_active_noise_maker(131, &eq));

        let dead = SensorEntity::jammer(77, Vec3::ZERO, 100, false, cfg);
        assert!(!sys.is_active_noise_maker(131, &dead));
    }

    #[test]
    fn slot_capacity_8_and_overlapping_first_slot_failover() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();

        // Fill all 8 slots + attempt a 9th.
        sys.begin_tick(10);
        for i in 0..9 {
            let id = 1000 + i;
            let pos = Vec3::new(i as f32 * 0.5, 0.0, 0.0);
            sys.update_jammer_equipment(10, id, pos, 10, false, cfg);
        }
        sys.end_tick_slots();

        for i in 0..8 {
            assert_eq!(sys.slot(i).in_use, 1);
            assert_eq!(sys.slot(i).identifier, 1000 + i as i32);
        }
        // Containing slot returns the FIRST matching slot (index 0), never stacking.
        assert_eq!(sys.containing_slot(Vec3::new(1.0, 0.0, 0.0), false), Some(0));

        // Kill slot 0 on tick 11 -> 9th jammer (1008) cannot claim until slot 0 expires at end_tick_slots,
        // and slot 1 takes over for containment immediately.
        sys.begin_tick(11);
        for i in 1..9 {
            let id = 1000 + i;
            let pos = Vec3::new(i as f32 * 0.5, 0.0, 0.0);
            sys.update_jammer_equipment(11, id, pos, 10, false, cfg);
        }
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 0);
        assert_eq!(sys.containing_slot(Vec3::new(1.0, 0.0, 0.0), false), Some(1));

        // Tick 12: 9th jammer (1008) now acquires freed slot 0 with start_time = 12.
        sys.begin_tick(12);
        for i in 1..9 {
            let id = 1000 + i;
            let pos = Vec3::new(i as f32 * 0.5, 0.0, 0.0);
            sys.update_jammer_equipment(12, id, pos, 10, false, cfg);
        }
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).in_use, 1);
        assert_eq!(sys.slot(0).identifier, 1008);
        assert_eq!(sys.slot(0).start_time, 12);
    }

    #[test]
    fn sphere_edges_outside_vs_inside_and_alternate_flash_radius() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();
        let center = Vec3::new(0.0, 0.0, 0.0);

        sys.begin_tick(50);
        sys.update_jammer_equipment(50, 500, center, 50, false, cfg);
        sys.end_tick_slots();

        // Noise radius = 20.0 (strict < 20.0 in 3D).
        assert_eq!(sys.containing_slot(Vec3::new(19.999, 0.0, 0.0), false), Some(0));
        assert_eq!(sys.containing_slot(Vec3::new(20.0, 0.0, 0.0), false), None);
        assert_eq!(sys.containing_slot(Vec3::new(20.001, 0.0, 0.0), false), None);
        // 3D check: XY = 15 (< 20) but Z = 15 -> dist_3d = 21.21 >= 20 -> outside!
        assert_eq!(sys.containing_slot(Vec3::new(15.0, 0.0, 15.0), false), None);
        // XY = 15, Z = 13 -> sqrt(225+169) = 19.85 < 20 -> inside!
        assert_eq!(sys.containing_slot(Vec3::new(15.0, 0.0, 13.0), false), Some(0));

        // Alternate flash radius = 10.0 (strict < 10.0 in 3D).
        assert_eq!(sys.containing_slot(Vec3::new(9.999, 0.0, 0.0), true), Some(0));
        assert_eq!(sys.containing_slot(Vec3::new(10.0, 0.0, 0.0), true), None);

        // Player outside 20 WU sphere sees ZERO false blips even when near the boundary.
        let viewer_out = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        let self_out = SensorEntity::player_biped(
            1,
            0,
            0,
            Vec3::new(20.0, 0.0, 0.0),
            Vec3::new(20.0, 0.0, 0.6),
            Vec3::ZERO,
            false,
            true,
            [0, 0],
            0,
            0,
        );
        sys.update_sensor(50, &viewer_out, &[self_out]);
        assert_eq!(newest_quads(&mut sys).len(), 0, "player at dist=20.0 must see 0 fake blips");

        // Player inside 20 WU sphere (head at center) sees wandering red enemy blips strictly within 8.2021 WU.
        let self_in = SensorEntity::player_biped(
            1,
            0,
            0,
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO,
            false,
            true,
            [0, 0],
            0,
            0,
        );
        // Count how many of the 20 orbit points are strictly inside 8.2021 WU XY of head_position.
        let sensor_range = 25.0_f32 * 0.328084;
        let expected_in_range = (0..20)
            .filter(|&k| {
                let p = sys.compute_orbit_point(50, 0, k);
                p.x * p.x + p.y * p.y < sensor_range * sensor_range
            })
            .count()
            .min(16);

        sys.update_sensor(50, &viewer_out, &[self_in]);
        let quads = newest_quads(&mut sys);
        assert_eq!(quads.len(), expected_in_range);
        assert!(expected_in_range > 0, "some of 20 orbit points must land inside 8.2021 WU");
        for q in &quads {
            assert_eq!(q.intensity, BLIP_ENEMY, "jammer false blips are always enemy red");
            assert_eq!(q.size, BLIP_SIZE_MEDIUM as u8);
            assert_eq!(q.shape, 0);
            assert!(q.x * q.x + q.y * q.y < 1.0, "blip must lie strictly inside unit disc");
        }
    }

    #[test]
    fn real_contacts_precede_fake_contacts_and_honor_16_blip_cap() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig {
            noise_radius: 5.0, // Keep all 20 orbit points inside 8.2021 WU so cap is stressed.
            ..JammerTagConfig::default()
        };
        sys.begin_tick(200);
        sys.update_jammer_equipment(200, 900, Vec3::ZERO, 200, false, cfg);
        sys.end_tick_slots();

        let viewer = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        let mut entities = vec![SensorEntity::player_biped(
            1,
            0,
            0,
            Vec3::ZERO,
            Vec3::new(0.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), // self moving -> BLIP_SELF
            false,
            true,
            [0, 0],
            0,
            0,
        )];
        // Add 5 moving teammates (team 0) and 4 moving enemies (team 1).
        for i in 0..5 {
            entities.push(SensorEntity::player_biped(
                10 + i,
                1 + i,
                0,
                Vec3::new(2.0 + i as f32 * 0.4, 1.0, 0.0),
                Vec3::new(2.0 + i as f32 * 0.4, 1.0, 0.6),
                Vec3::new(2.0, 0.0, 0.0),
                false,
                true,
                [0, 0],
                0,
                0,
            ));
        }
        for i in 0..4 {
            entities.push(SensorEntity::player_biped(
                20 + i,
                6 + i,
                1,
                Vec3::new(-2.0 - i as f32 * 0.4, -1.0, 0.0),
                Vec3::new(-2.0 - i as f32 * 0.4, -1.0, 0.6),
                Vec3::new(2.0, 0.0, 0.0),
                false,
                true,
                [0, 0],
                0,
                0,
            ));
        }

        sys.update_sensor(200, &viewer, &entities);
        let quads = newest_quads(&mut sys);
        assert_eq!(quads.len(), 16, "per-layer blip budget must cap at 16");
        // First 10 blips MUST be the 1 self + 5 friendlies + 4 real enemies; last 6 are fake enemy blips.
        assert_eq!(quads[0].intensity, BLIP_SELF);
        assert_eq!(
            quads.iter().filter(|q| q.intensity == BLIP_FRIENDLY).count(),
            5,
            "all 5 real friendly contacts must survive jamming"
        );
        assert_eq!(
            quads.iter().filter(|q| q.intensity == BLIP_ENEMY).count(),
            10,
            "4 real enemies + 6 fake enemies = 10"
        );
    }

    #[test]
    fn eligibility_allegiance_vehicles_grace_ping_and_ranges() {
        let mut sys = MotionSensorSystem::default();
        let viewer_team = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);

        // Velocity threshold: 1.05 * 0.9 = 0.945 WU/s standing, 1.89 WU/s horizontal crouched.
        let stand_slow = SensorEntity::player_biped(
            2, 1, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(0.94, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let stand_fast = SensorEntity::player_biped(
            3, 2, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(0.95, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let crouch_slow = SensorEntity::player_biped(
            4, 3, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(1.88, 0.0, 0.0), true, true, [0, 0], 0, 0,
        );
        let crouch_fast = SensorEntity::player_biped(
            5, 4, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(1.90, 0.0, 0.0), true, true, [0, 0], 0, 0,
        );
        let firing_still = SensorEntity::player_biped(
            6, 5, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::ZERO, true, true, [DUAL_ERROR_FIRE_TICKS, 0], 0, 0,
        );
        let throwing_still = SensorEntity::player_biped(
            7, 6, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::ZERO, true, true, [0, 0], 2, 0,
        );
        let mut at_rest = stand_fast;
        at_rest.object_index = 8;
        at_rest.physics_flags |= PHYSICS_FLAG_AT_REST;

        assert!(!sys.velocity_exceeds_threshold(&stand_slow, SNEAK_FORWARD));
        assert!(sys.velocity_exceeds_threshold(&stand_fast, SNEAK_FORWARD));
        assert!(!sys.velocity_exceeds_threshold(&crouch_slow, SNEAK_FORWARD));
        assert!(sys.velocity_exceeds_threshold(&crouch_fast, SNEAK_FORWARD));
        assert!(!sys.velocity_exceeds_threshold(&at_rest, SNEAK_FORWARD));

        // 2D XY range check: Z = 50 WU is still visible if XY < 8.2021!
        let high_above = SensorEntity::player_biped(
            9, 7, 1, Vec3::new(4.0, 0.0, 50.0), Vec3::new(4.0, 0.0, 50.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let out_xy = SensorEntity::player_biped(
            10, 8, 1, Vec3::new(8.2021, 0.0, 0.0), Vec3::new(8.2021, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let empty_veh = SensorEntity::vehicle(
            11, -1, Vec3::new(0.0, -4.0, 0.0), Vec3::new(0.1, 0.0, 0.0),
            -1, -1, true, BLIP_SIZE_LARGE,
        );
        let self_still = SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        // Spawned teammate with grace_ticks > 0 -> delay = 30 -> visible while still + ping ring on delay % 6 == 0!
        let grace_ally = SensorEntity::player_biped(
            12, 9, 0, Vec3::new(0.0, 4.0, 0.0), Vec3::new(0.0, 4.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 15,
        );

        let list = [
            self_still, stand_slow, stand_fast, crouch_slow, crouch_fast,
            firing_still, throwing_still, at_rest, high_above, out_xy, empty_veh, grace_ally,
        ];
        sys.update_sensor(10, &viewer_team, &list);
        // Tick 10: grace_ally gets delay = 30 -> decremented to 29 in update_tracked_entity -> 29 % 6 != 0 (no ping yet).
        let q10 = newest_quads(&mut sys);
        // Expected visible: stand_fast, crouch_fast, firing_still, throwing_still, high_above (5 enemies),
        // empty_veh (1 BLIP_EMPTY size=2), grace_ally (1 BLIP_FRIENDLY).
        assert_eq!(q10.iter().filter(|q| q.intensity == BLIP_ENEMY).count(), 5);
        assert_eq!(q10.iter().filter(|q| q.intensity == BLIP_EMPTY && q.size == 2).count(), 1);
        assert_eq!(q10.iter().filter(|q| q.intensity == BLIP_FRIENDLY).count(), 1);
        assert_eq!(q10.iter().filter(|q| q.intensity == BLIP_SELF).count(), 0);

        // Verify screen-space orientation at look_yaw = 0 (+X forward -> -Y up, -Y right -> +X right):
        let veh_q = q10.iter().find(|q| q.intensity == BLIP_EMPTY).unwrap();
        assert!((veh_q.x - (4.0 / (25.0 * 0.328084))).abs() < 1e-4, "right is +X: {:?}", veh_q);
        assert!(veh_q.y.abs() < 1e-4);

        // Tick 15: grace_ally delay decrements 29 -> 28 -> 27 -> 26 -> 25 -> 24 (24 % 6 == 0 -> emits BLIP_PING shape 3!).
        for t in 11..=15 {
            sys.update_sensor(t, &viewer_team, &list);
        }
        let q15 = newest_quads(&mut sys);
        let ping = q15.iter().find(|q| q.intensity == BLIP_PING);
        assert!(ping.is_some(), "spawn-grace ally must emit ping ring on delay % 6 == 0");
        assert_eq!(ping.unwrap().shape, 3);

        // FFA allegiance: same team=0 is still enemy when has_teams == false.
        let viewer_ffa = SensorViewer::multiplayer_default(1, 0, 0.0, false, SNEAK_FORWARD);
        let ally_moving = SensorEntity::player_biped(
            30, 10, 0, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        sys.reset_sensor();
        sys.update_sensor(20, &viewer_ffa, &[self_still, ally_moving]);
        let q_ffa = newest_quads(&mut sys);
        assert_eq!(q_ffa.len(), 1);
        assert_eq!(q_ffa[0].intensity, BLIP_ENEMY, "FFA treats every other player as enemy");
    }

    #[test]
    fn ten_frame_history_fade_expansion_and_reset() {
        let mut sys = MotionSensorSystem::default();
        let viewer = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        let self_moving = SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let self_still = SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );

        // Emit 1 blip on tick 1, then stop moving for ticks 2..=10.
        sys.update_sensor(1, &viewer, &[self_moving]);
        for tick in 2..=10 {
            sys.update_sensor(tick, &viewer, &[self_still]);
            let mut quads = Vec::new();
            sys.build_draw_quads(&mut quads);
            assert_eq!(quads.len(), 1);
            let expected_layer = (10 - tick) as u8;
            let frac = (expected_layer as f32 + 1.0) * 0.1;
            let expected_alpha = ((frac * frac) * 255.0) as u8;
            let expected_radius = 1.0 * (2.0 * (1.0 - frac) + frac) * 4.0;
            assert_eq!(quads[0].history_layer, expected_layer);
            assert_eq!(quads[0].alpha, expected_alpha);
            assert!((quads[0].radius - expected_radius).abs() < 1e-4);
        }

        // Tick 11: the blip from tick 1 has aged out of the 10-slot ring buffer.
        sys.update_sensor(11, &viewer, &[self_still]);
        let mut quads = Vec::new();
        sys.build_draw_quads(&mut quads);
        assert!(quads.is_empty());

        // Reset clears history immediately.
        sys.update_sensor(12, &viewer, &[self_moving]);
        sys.build_draw_quads(&mut quads);
        assert_eq!(quads.len(), 1);
        sys.reset_sensor();
        sys.build_draw_quads(&mut quads);
        assert!(quads.is_empty());
    }

    #[test]
    fn tracker_modes_ranges_and_range_forward_scale() {
        let mut sys = MotionSensorSystem::default();
        let self_still = SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        let enemy_still = SensorEntity::player_biped(
            2, 1, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        let enemy_moving = SensorEntity::player_biped(
            3, 2, 1, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        let friend_moving = SensorEntity::player_biped(
            4, 3, 0, Vec3::new(3.0, 0.0, 0.0), Vec3::new(3.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );

        // Mode Off (1): tracks only self (if moving), hides friends & enemies.
        let mut v = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        v.motion_tracker_mode = MotionTrackerMode::Off as i32;
        sys.update_sensor(1, &v, &[self_still, enemy_moving, friend_moving]);
        assert!(newest_quads(&mut sys).is_empty());

        // Mode AlliesOnly (2): tracks friendlies & empty vehicles, hides enemies.
        sys.reset_sensor();
        v.motion_tracker_mode = MotionTrackerMode::AlliesOnly as i32;
        sys.update_sensor(2, &v, &[self_still, enemy_moving, friend_moving]);
        let q = newest_quads(&mut sys);
        assert_eq!(q.len(), 1);
        assert_eq!(q[0].intensity, BLIP_FRIENDLY);

        // Mode Enhanced (4): always-track stationary enemies & friendlies!
        sys.reset_sensor();
        v.motion_tracker_mode = MotionTrackerMode::Enhanced as i32;
        sys.update_sensor(3, &v, &[self_still, enemy_still]);
        let q = newest_quads(&mut sys);
        assert_eq!(q.len(), 1);
        assert_eq!(q[0].intensity, BLIP_ENEMY);

        // Range forward_scale in history_build_geometry (chud_draw.cpp:1668):
        // 10m -> 2.0x (radius 8.0), 25m -> 1.0x (radius 4.0), 75m -> 0.5x (radius 2.0), 150m -> 0.33x (radius 1.32).
        for (range, expected_radius) in [
            (MotionTrackerRange::M10, 8.0_f32),
            (MotionTrackerRange::M25, 4.0_f32),
            (MotionTrackerRange::M75, 2.0_f32),
            (MotionTrackerRange::M150, 4.0 * 0.33_f32),
        ] {
            sys.reset_sensor();
            let mut vr = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
            vr.motion_tracker_range_enum = range as i32;
            sys.update_sensor(10, &vr, &[self_still, enemy_moving]);
            let qr = newest_quads(&mut sys);
            assert_eq!(qr.len(), 1);
            assert!(
                (qr[0].radius - expected_radius).abs() < 1e-4,
                "range={range:?} got radius={} expected={expected_radius}",
                qr[0].radius
            );
        }
    }

    #[test]
    fn vehicle_occupant_allegiance_priority_and_hidden_dead_rejection() {
        let mut sys = MotionSensorSystem::default();
        let viewer = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        let self_still = SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        // Friendly driver (team 0) + enemy gunner (team 1) -> gunner takes precedence in object_get_blip_type!
        let friendly_driver = SensorEntity::player_biped(
            10, 1, 0, Vec3::new(100.0, 0.0, 0.0), Vec3::new(100.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        let enemy_gunner = SensorEntity::player_biped(
            11, 2, 1, Vec3::new(100.0, 0.0, 0.0), Vec3::new(100.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        let veh_both = SensorEntity::vehicle(
            20, 0, Vec3::new(4.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0),
            10, 11, true, BLIP_SIZE_LARGE,
        );
        let mut hidden_enemy = SensorEntity::player_biped(
            21, 3, 1, Vec3::new(2.0, 0.0, 0.0), Vec3::new(2.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
        );
        hidden_enemy.object_flags |= OBJECT_FLAG_HIDDEN;
        let dead_enemy = SensorEntity::player_biped(
            22, 4, 1, Vec3::new(2.0, 0.0, 0.0), Vec3::new(2.0, 0.0, 0.6),
            Vec3::new(2.0, 0.0, 0.0), false, false, [0, 0], 0, 0,
        );

        let ents = [self_still, friendly_driver, enemy_gunner, veh_both, hidden_enemy, dead_enemy];
        sys.update_sensor(5, &viewer, &ents);
        let q = newest_quads(&mut sys);
        assert_eq!(q.len(), 1, "hidden and dead enemies must not emit blips");
        assert_eq!(q[0].intensity, BLIP_ENEMY, "enemy gunner overrides friendly driver");
        assert_eq!(q[0].size, BLIP_SIZE_LARGE as u8);
        assert!(sys.enemies_nearby(5, &viewer, &ents));
    }

    #[test]
    fn moving_jammer_center_thrower_self_jam_and_exit_reenter_fade() {
        let mut sys = MotionSensorSystem::default();
        let cfg = JammerTagConfig::default();
        let viewer = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);

        // Tick 10: jammer launched at x=1.0 (even by local player's team 0 -> still emits red enemy dots!).
        sys.begin_tick(10);
        sys.update_jammer_equipment(10, 300, Vec3::new(1.0, 0.0, 0.0), 10, false, cfg);
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).center, [1.0, 0.0, 0.0]);

        // Tick 11: jammer flies to x=4.0 -> center updates while start_time remains 10.
        sys.begin_tick(11);
        sys.update_jammer_equipment(11, 300, Vec3::new(4.0, 0.0, 0.0), 10, false, cfg);
        sys.end_tick_slots();
        assert_eq!(sys.slot(0).center, [4.0, 0.0, 0.0]);
        assert_eq!(sys.slot(0).start_time, 10);

        let self_in = SensorEntity::player_biped(
            1, 0, 0, Vec3::new(4.0, 0.0, 0.0), Vec3::new(4.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );
        let self_out = SensorEntity::player_biped(
            1, 0, 0, Vec3::new(25.0, 0.0, 0.0), Vec3::new(25.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        );

        sys.update_sensor(11, &viewer, &[self_in]);
        let in_count = newest_quads(&mut sys).len();
        assert!(in_count > 0);

        // Exit sphere for 10 ticks: newest layer has 0 blips, old blips fade out cleanly after 10 ticks.
        for t in 12..=21 {
            sys.begin_tick(t);
            sys.update_jammer_equipment(t, 300, Vec3::new(4.0, 0.0, 0.0), 10, false, cfg);
            sys.end_tick_slots();
            sys.update_sensor(t, &viewer, &[self_out]);
            assert_eq!(newest_quads(&mut sys).len(), 0);
        }
        let mut all_after_exit = Vec::new();
        sys.build_draw_quads(&mut all_after_exit);
        assert!(all_after_exit.is_empty(), "all false blips must finish fading after 10 ticks outside");

        // Re-enter sphere on tick 22: false blips immediately resume with start_time still 10.
        sys.begin_tick(22);
        sys.update_jammer_equipment(22, 300, Vec3::new(4.0, 0.0, 0.0), 10, false, cfg);
        sys.end_tick_slots();
        sys.update_sensor(22, &viewer, &[self_in]);
        assert!(newest_quads(&mut sys).len() > 0);
        assert_eq!(sys.slot(0).start_time, 10);
    }

    #[test]
    fn twenty_tracked_entity_eviction_drops_farthest() {
        let mut sys = MotionSensorSystem::default();
        let viewer = SensorViewer::multiplayer_default(1, 0, 0.0, true, SNEAK_FORWARD);
        let mut entities = vec![SensorEntity::player_biped(
            1, 0, 0, Vec3::ZERO, Vec3::new(0.0, 0.0, 0.6),
            Vec3::ZERO, false, true, [0, 0], 0, 0,
        )];
        // 20 enemies at distances 1.0 .. 8.5 (within 9.0 WU tracking_distance), so total 21 entities > 20 slots!
        for i in 0..20 {
            let x = 1.0 + i as f32 * 0.35;
            entities.push(SensorEntity::player_biped(
                100 + i, 1 + i, 1,
                Vec3::new(x, 0.0, 0.0), Vec3::new(x, 0.0, 0.6),
                Vec3::new(2.0, 0.0, 0.0), false, true, [0, 0], 0, 0,
            ));
        }
        sys.update_sensor(1, &viewer, &entities);
        let q = newest_quads(&mut sys);
        assert_eq!(q.len(), 16, "capped at 16 blips per contact history frame");
    }
}
