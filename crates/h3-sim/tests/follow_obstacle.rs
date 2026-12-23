use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID},
    collision::load_h3c1,
    follow_obstacle::{
        collision_radius, resolve_follow_camera, ride_camera_position, FollowCameraInput,
        FollowObstacleState, FLAG_DISTANCE_INTERPOLATION, FLAG_VIEW_SPACE_OFFSET,
        FOLLOW_CAMERA_FLAGS,
    },
    math::Vec3,
    source,
};

fn quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3) -> [CollisionTri; 2] {
    [
        CollisionTri::new(a, b, c, 0, TRI_FLAG_SOLID),
        CollisionTri::new(a, c, d, 0, TRI_FLAG_SOLID),
    ]
}

fn rotate_yaw(yaw: f32, v: Vec3) -> Vec3 {
    let (s, c) = yaw.sin_cos();
    Vec3::new(v.x * c - v.y * s, v.x * s + v.y * c, v.z)
}

#[test]
fn unoccluded_matches_following_camera_track_offset() {
    let world = CollisionMesh::empty();
    let mut state = FollowObstacleState::new();
    let anchor = Vec3::new(10.0, -5.0, 2.0);
    let offset = Vec3::new(-3.2, 0.15, 0.85);
    for &yaw in &[0.0f32, 0.7, -1.9, 2.8] {
        for &pitch in &[-0.6f32, -0.15, 0.0, 0.25, 0.65] {
            let out = resolve_follow_camera(
                &world,
                &mut state,
                &FollowCameraInput {
                    anchor,
                    parent_position: anchor,
                    track_offset: offset,
                    yaw,
                    pitch,
                    horizontal_fov: 1.22173047,
                    vertical_fov: 0.0,
                    dt: 1.0 / 144.0,
                    flags: FOLLOW_CAMERA_FLAGS,
                    up_hint: Vec3::UP,
                },
            );
            let expected = anchor + rotate_yaw(yaw, offset);
            assert!(
                (out.position - expected).len() < 1e-4,
                "yaw={yaw} pitch={pitch}: got {:?} expected {:?}",
                out.position,
                expected
            );
            assert!((out.distance - offset.len()).abs() < 1e-4);
            assert_eq!(state.interpolation, 1.0);
        }
    }
}

#[test]
fn near_clip_collision_radius_matches_halo3_formula() {
    let hfov = 1.22173047f32;
    let half_tan = (0.5 * hfov).tan();
    let vfov = 2.0 * (half_tan / (16.0 / 9.0)).atan();
    let expected =
        ((0.5 * hfov).tan().powi(2) + (0.5 * vfov).tan().powi(2) + 1.0).sqrt() * 0.0078125;
    let got = collision_radius(hfov, vfov);
    assert!((got - expected).abs() < 1e-7, "got={got} expected={expected}");
}

#[test]
fn wall_approach_has_zero_step_discontinuity() {
    // Wall at x = -2.0 facing +X.
    let tris = quad(
        Vec3::new(-2.0, -20.0, -10.0),
        Vec3::new(-2.0, 20.0, -10.0),
        Vec3::new(-2.0, 20.0, 20.0),
        Vec3::new(-2.0, -20.0, 20.0),
    )
    .to_vec();
    let world = CollisionMesh::new(tris);
    let mut state = FollowObstacleState::new();
    let offset = Vec3::new(-3.0, 0.0, 0.6);
    let mut prev_pos: Option<Vec3> = None;
    let mut max_jump = 0.0f32;
    // Vehicle drives backward toward wall from x = 3.0 to x = -1.0 in 144 Hz steps.
    for step in 0..=400 {
        let x = 3.0 - (step as f32) * 0.01;
        let anchor = Vec3::new(x, 0.0, 0.5);
        let pos = ride_camera_position(
            &world,
            &mut state,
            anchor,
            anchor,
            offset,
            0.0,
            0.0,
            1.22173047,
            1.0 / 144.0,
        );
        // Camera must stay on +X side of wall with at least near-clip clearance.
        assert!(pos.x >= -2.0 + 0.009, "clipped wall at step={step} x={x}: pos={pos:?}");
        if let Some(p) = prev_pos {
            max_jump = max_jump.max((pos - p).len());
        }
        prev_pos = Some(pos);
    }
    // Step size is 0.01 WU; with old single-ray -biped.radius it jumped ~0.22 WU.
    assert!(max_jump < 0.02, "expected continuous wall contact, max_jump={max_jump}");
}

#[test]
fn pillar_edge_grazing_retracts_and_restores_smoothly() {
    // Vertical wall edge at y = 0.0, x = -1.5 (extends for y >= 0 only).
    let tris = quad(
        Vec3::new(-1.5, 0.0, -5.0),
        Vec3::new(-1.5, 10.0, -5.0),
        Vec3::new(-1.5, 10.0, 10.0),
        Vec3::new(-1.5, 0.0, 10.0),
    )
    .to_vec();
    let world = CollisionMesh::new(tris);
    let mut state = FollowObstacleState::new();
    let offset = Vec3::new(-3.5, 0.0, 0.5);
    let mut dists = Vec::new();
    // Sweep camera horizontally across the edge from y = -1.2 to y = +1.2 and back.
    for step in 0..=240 {
        let y = -1.2 + (step as f32) * 0.01;
        let anchor = Vec3::new(0.0, y, 0.5);
        let out = resolve_follow_camera(
            &world,
            &mut state,
            &FollowCameraInput {
                anchor,
                parent_position: anchor,
                track_offset: offset,
                yaw: 0.0,
                pitch: 0.0,
                horizontal_fov: 1.22173047,
                vertical_fov: 0.0,
                dt: 1.0 / 144.0,
                flags: FOLLOW_CAMERA_FLAGS,
                up_hint: Vec3::UP,
            },
        );
        dists.push(out.distance);
    }
    let max_step = dists
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    // Exact geometry: total retraction ~2.03 WU across cone width at wall 0.174 * 1.50 = 0.261 WU,
    // giving theoretical slope ~2.03 / 0.261 * 0.01 = 0.0778 WU/step (vs 2.03 WU single-ray snap).
    assert!(dists[0] > 3.5, "start should be unoccluded: {}", dists[0]);
    assert!(*dists.last().unwrap() < 1.6, "end should be retracted: {}", dists.last().unwrap());
    assert!(
        max_step < 0.085,
        "edge probe + 10-step bisection must retract continuously, got max_step={max_step}"
    );
    // Sweep back to verify symmetric smooth restoration.
    let mut restore_dists = Vec::new();
    for step in (0..=240).rev() {
        let y = -1.2 + (step as f32) * 0.01;
        let anchor = Vec3::new(0.0, y, 0.5);
        let out = resolve_follow_camera(
            &world,
            &mut state,
            &FollowCameraInput {
                anchor,
                parent_position: anchor,
                track_offset: offset,
                yaw: 0.0,
                pitch: 0.0,
                horizontal_fov: 1.22173047,
                vertical_fov: 0.0,
                dt: 1.0 / 144.0,
                flags: FOLLOW_CAMERA_FLAGS,
                up_hint: Vec3::UP,
            },
        );
        restore_dists.push(out.distance);
    }
    let max_restore_step = restore_dists
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0f32, f32::max);
    assert!(
        max_restore_step < 0.085,
        "restoration across edge must be smooth, got max_restore_step={max_restore_step}"
    );
    assert!(
        (*restore_dists.last().unwrap() - dists[0]).abs() < 1e-4,
        "restores exact full distance"
    );
}

#[test]
fn bit12_observer_update_collision_distance_retracts_and_restores() {
    // Sloped/grazing wall near the camera arm so 1 - |dot(normal, forward)| > 0.
    let tris = quad(
        Vec3::new(-4.0, 0.25, -5.0),
        Vec3::new(1.0, 0.25, -5.0),
        Vec3::new(1.0, 0.25, 10.0),
        Vec3::new(-4.0, 0.25, 10.0),
    )
    .to_vec();
    let world = CollisionMesh::new(tris);
    let mut state = FollowObstacleState::new();
    let flags = FOLLOW_CAMERA_FLAGS | FLAG_DISTANCE_INTERPOLATION;
    let offset = Vec3::new(-3.0, 0.0, 0.0);
    // Step near wall with bit 12 enabled: observer->interpolation should retract below 1.0.
    for _ in 0..30 {
        resolve_follow_camera(
            &world,
            &mut state,
            &FollowCameraInput {
                anchor: Vec3::new(0.0, 0.0, 1.0),
                parent_position: Vec3::new(0.0, 0.0, 1.0),
                track_offset: offset,
                yaw: 0.0,
                pitch: 0.0,
                horizontal_fov: 1.22173047,
                vertical_fov: 0.0,
                dt: 1.0 / 30.0,
                flags,
                up_hint: Vec3::UP,
            },
        );
    }
    let retracted = state.interpolation;
    assert!(retracted < 0.95, "expected bit-12 retraction, got {retracted}");
    // Move away from wall: observer->interpolation_rate accelerates smoothly
    // from its negative retraction rate through zero to positive (C1 turnaround),
    // restoring observer->interpolation monotonically once rate >= 0.
    let mut turned_positive = false;
    let mut prev = retracted;
    for _ in 0..90 {
        resolve_follow_camera(
            &world,
            &mut state,
            &FollowCameraInput {
                anchor: Vec3::new(0.0, -5.0, 1.0),
                parent_position: Vec3::new(0.0, -5.0, 1.0),
                track_offset: offset,
                yaw: 0.0,
                pitch: 0.0,
                horizontal_fov: 1.22173047,
                vertical_fov: 0.0,
                dt: 1.0 / 30.0,
                flags,
                up_hint: Vec3::UP,
            },
        );
        if turned_positive {
            assert!(state.interpolation >= prev - 1e-6);
        }
        if state.interpolation_rate >= 0.0 {
            turned_positive = true;
        }
        prev = state.interpolation;
    }
    assert!(turned_positive && state.interpolation > retracted + 0.05 && state.interpolation <= 1.0);
}

#[test]
fn variable_up_view_space_offset_works() {
    let world = CollisionMesh::empty();
    let mut state = FollowObstacleState::new();
    let out = resolve_follow_camera(
        &world,
        &mut state,
        &FollowCameraInput {
            anchor: Vec3::ZERO,
            parent_position: Vec3::ZERO,
            track_offset: Vec3::new(-3.0, 0.0, 1.0),
            yaw: 0.0,
            pitch: 0.1,
            horizontal_fov: 1.22173047,
            vertical_fov: 0.0,
            dt: 1.0 / 60.0,
            flags: FOLLOW_CAMERA_FLAGS | FLAG_VIEW_SPACE_OFFSET,
            up_hint: Vec3::new(0.0, 0.3, 0.9539392),
        },
    );
    assert!(out.up.y > 0.25 && (out.up.len() - 1.0).abs() < 1e-4);
    assert!(out.forward.dot(out.up).abs() < 1e-4);
}

#[test]
fn valhalla_banshee_and_mongoose_snaps_eliminated() {
    let col_path = std::path::Path::new("../../web/assets/valhalla_collision.bin");
    let veh_path = std::path::Path::new("../../web/assets/vehicles.json");
    let world = load_h3c1(&std::fs::read(col_path).unwrap(), 1_000_000).unwrap();
    let vjson: serde_json::Value =
        serde_json::from_slice(&std::fs::read(veh_path).unwrap()).unwrap();
    let get_track = |id: &str| -> (Vec<[f32; 6]>, Vec3) {
        let cls = vjson["classes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == id)
            .unwrap();
        let seat = cls["seats"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["driver"].as_bool() == Some(true))
            .unwrap();
        let cam: Vec<[f32; 6]> = serde_json::from_value(seat["camera"].clone()).unwrap();
        let a: [f32; 3] = serde_json::from_value(seat["anchor"].clone()).unwrap();
        (cam, Vec3::new(a[0], a[1], a[2]))
    };

    // Reproduce Banshee trajectory around the Valhalla driving trace i=40..100
    // where single-ray -biped.radius snapped -0.215 WU at i=51 and +0.184 WU at i=92.
    let (banshee_track, banshee_anchor_local) = get_track("banshee");
    let mut state = FollowObstacleState::new();
    let yaw_base = 1.5707964f32;
    let mut prev_old: Option<f32> = None;
    let mut prev_new: Option<f32> = None;
    let mut max_old_step = 0.0f32;
    let mut max_new_step = 0.0f32;
    for i in 40..=100 {
        let t = (i - 40) as f32 / 60.0;
        let ch = Vec3::new(81.80 - 0.18 * t, -50.60 + 1.35 * t, 1.22 + 0.28 * t);
        let t_sec = i as f32 / 144.0;
        let yaw = yaw_base + (t_sec * 1.1).sin() * 0.35;
        let pitch = (t_sec * 1.7).sin() * 0.25;
        let offset = source::follow_camera(&banshee_track, pitch).unwrap();
        let anchor = ch + rotate_yaw(yaw, banshee_anchor_local);

        // Old single-ray immediate snap with biped.radius (~0.21 WU)
        let target = anchor + rotate_yaw(yaw, offset);
        let delta = target - anchor;
        let dir = delta.normalize_or_zero();
        let old_pos = if let Some(hit) = world.observer_ray(anchor, dir, delta.len()) {
            anchor + dir * (hit.t - 0.21).max(0.0)
        } else {
            target
        };
        let old_dist = (old_pos - ch).len();
        if let Some(po) = prev_old {
            max_old_step = max_old_step.max((old_dist - po).abs());
        }
        prev_old = Some(old_dist);

        // New Halo 3 observer_handle_camera_collision
        let new_pos = ride_camera_position(
            &world,
            &mut state,
            anchor,
            ch,
            offset,
            yaw,
            pitch,
            1.22173047,
            1.0 / 144.0,
        );
        let new_dist = (new_pos - ch).len();
        if let Some(pn) = prev_new {
            max_new_step = max_new_step.max((new_dist - pn).abs());
        }
        prev_new = Some(new_dist);
    }
    println!(
        "Valhalla Banshee i=40..100: old_max_step={max_old_step:.4}, new_max_step={max_new_step:.4}"
    );
    assert!(
        max_old_step > 0.18 && max_new_step < 0.09,
        "Valhalla Banshee trajectory: old max step={max_old_step:.4}, new max step={max_new_step:.4}"
    );

    // Also check Mongoose around the Valhalla driving trace i=170..230
    // where single-ray -biped.radius snapped -0.3449 WU at i=183 and +0.1950 WU at i=215.
    let (mongoose_track, mongoose_anchor_local) = get_track("mongoose");
    let mut mstate = FollowObstacleState::new();
    let mut m_prev_old: Option<f32> = None;
    let mut m_prev_new: Option<f32> = None;
    let mut m_max_old = 0.0f32;
    let mut m_max_new = 0.0f32;
    for i in 170..=230 {
        let t = (i - 170) as f32 / 60.0;
        let ch = Vec3::new(85.72 - 0.18 * t, -54.50 + 1.25 * t, 1.12 - 0.55 * t);
        let t_sec = i as f32 / 144.0;
        let yaw = yaw_base + (t_sec * 1.1).sin() * 0.35;
        let pitch = (t_sec * 1.7).sin() * 0.25;
        let offset = source::follow_camera(&mongoose_track, pitch).unwrap();
        let anchor = ch + rotate_yaw(yaw, mongoose_anchor_local);

        let target = anchor + rotate_yaw(yaw, offset);
        let delta = target - anchor;
        let dir = delta.normalize_or_zero();
        let old_pos = if let Some(hit) = world.observer_ray(anchor, dir, delta.len()) {
            anchor + dir * (hit.t - 0.21).max(0.0)
        } else {
            target
        };
        let old_dist = (old_pos - ch).len();
        if let Some(po) = m_prev_old {
            m_max_old = m_max_old.max((old_dist - po).abs());
        }
        m_prev_old = Some(old_dist);

        let new_pos = ride_camera_position(
            &world,
            &mut mstate,
            anchor,
            ch,
            offset,
            yaw,
            pitch,
            1.22173047,
            1.0 / 144.0,
        );
        let new_dist = (new_pos - ch).len();
        if let Some(pn) = m_prev_new {
            m_max_new = m_max_new.max((new_dist - pn).abs());
        }
        m_prev_new = Some(new_dist);
    }
    println!(
        "Valhalla Mongoose i=170..230: old_max_step={m_max_old:.4}, new_max_step={m_max_new:.4}"
    );
    assert!(
        m_max_new <= m_max_old + 1e-4,
        "Valhalla Mongoose trajectory: old={m_max_old:.4}, new={m_max_new:.4}"
    );
}
