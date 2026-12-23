use std::path::Path;

use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID},
    clock::DT,
    data::Placement,
    frame::HEADER,
    game::{Simulation, BTN_PICKUP},
    math::Vec3,
    physics::{BTN_GRENADE, BTN_MELEE},
    seat_camera::{
        CAMERA_MODE_FIRST_PERSON, CAMERA_MODE_FOLLOWING, PERSPECTIVE_FIRST_PERSON,
        PERSPECTIVE_THIRD_PERSON,
    },
    vehicles::{axes, Vehicle},
};

const ACTION_MELEE: i32 = 10;
const ACTION_IDLE: i32 = 12;
const ACTION_PLANT: i32 = 34;
const ACTION_ENTER: i32 = 84;
const ACTION_EXIT: i32 = 85;
const ACTION_BOARD: i32 = 184;
const ACTION_EJECT: i32 = 185;
const ACTION_ENTER_A: i32 = 660;

fn load_valhalla(mode: u32) -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read = |name: &str| std::fs::read(dir.join(name)).expect("build local assets first");
    let mut sim = Simulation::from_packs(
        &read("valhalla_collision.bin"),
        &read("valhalla_meta.json"),
        &read("sandbox_data.json"),
        &read("models_manifest.json"),
        2,
        mode,
        117,
    )
    .expect("load valhalla simulation");
    for brain in &mut sim.brains {
        *brain = None;
    }
    if mode == 1 {
        sim.units[0].team = 0;
        sim.units[1].team = 1;
        sim.units[2].team = 1;
    }
    sim
}

fn spawn_vehicle(sim: &mut Simulation, id: &str, pos: Vec3, rot: Vec3) -> usize {
    let class = sim
        .vehicle_defs
        .iter()
        .position(|d| d.id == id)
        .unwrap_or_else(|| panic!("missing vehicle class {id}"));
    let def = &sim.vehicle_defs[class];
    let place = Placement {
        id: id.to_string(),
        position: pos,
        rotation: rot,
        scale: 1.0,
        respawn: 60,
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

fn aim_at(from: Vec3, target: Vec3) -> (f32, f32) {
    let d = (target - from).normalize_or_zero();
    (d.y.atan2(d.x), d.z.clamp(-1.0, 1.0).asin())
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

fn transit_for(sim: &Simulation, ui: usize) -> Option<[f32; 10]> {
    read_transits(sim)
        .into_iter()
        .find(|row| (row[0] - ui as f32).abs() < 1e-4)
}

fn cam_pos(sim: &Simulation) -> Vec3 {
    Vec3::new(
        sim.render_buf[HEADER],
        sim.render_buf[HEADER + 1],
        sim.render_buf[HEADER + 2],
    )
}

fn cam_is_3p(sim: &Simulation) -> bool {
    sim.render_buf[HEADER + 7] > 0.5
}

fn step_local(sim: &mut Simulation, dt: f32, buttons: u32) {
    let u = &sim.units[sim.local].body;
    sim.set_player_input(0.0, 0.0, u.yaw, u.pitch, buttons, 0, -1, -1);
    sim.step(dt);
}

fn place_unit_for_approach(
    sim: &mut Simulation,
    ui: usize,
    vi: usize,
    local_pos: Vec3,
    local_look: Vec3,
) {
    let v = &sim.vehicles[vi];
    let world_start = v.world(local_pos);
    let ground_z = sim
        .world
        .ground_height_below(world_start + Vec3::UP * 0.8, 4.0)
        .map_or(world_start.z, |(z, _)| z);
    let feet = Vec3::new(world_start.x, world_start.y, ground_z);
    let look = v.world(local_look);
    let eye = feet + Vec3::UP * sim.sandbox.biped.standing_eye;
    let (yaw, pitch) = aim_at(eye, look);
    let u = &mut sim.units[ui];
    u.body.pos = feet;
    u.body.prev_pos = feet;
    u.body.vel = Vec3::ZERO;
    u.body.yaw = yaw;
    u.body.pitch = pitch;
    u.body.prev_yaw = yaw;
    u.body.prev_pitch = pitch;
    u.body.crouch_frac = 0.0;
    u.body.grounded = true;
    u.input.yaw = yaw;
    u.input.pitch = pitch;
    u.input.buttons = 0;
    u.input.prev_buttons = 0;
    if ui == sim.local {
        sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
    }
}

fn walk_local_approach(
    sim: &mut Simulation,
    vi: usize,
    local_start: Vec3,
    local_look: Vec3,
    steps: u32,
) {
    place_unit_for_approach(sim, 0, vi, local_start, local_look);
    for _ in 0..steps {
        let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
        let look = sim.vehicles[vi].world(local_look);
        let (y, p) = aim_at(eye, look);
        sim.set_player_input(1.0, 0.0, y, p, 0, 0, -1, -1);
        sim.step(DT);
    }
    for _ in 0..10 {
        let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
        let look = sim.vehicles[vi].world(local_look);
        let (y, p) = aim_at(eye, look);
        sim.set_player_input(0.0, 0.0, y, p, 0, 0, -1, -1);
        sim.step(DT);
    }
}

fn settle_ghost_on_valhalla(sim: &mut Simulation) -> usize {
    let wi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");
    let base = sim.vehicles[wi].pos + Vec3::new(-4.0, 2.0, 0.0);
    let gz = sim
        .world
        .ground_height_below(base + Vec3::UP * 4.0, 12.0)
        .expect("valhalla ground for ghost")
        .0;
    let gi = spawn_vehicle(sim, "ghost", Vec3::new(base.x, base.y, gz + 0.4), Vec3::ZERO);
    for _ in 0..35 {
        step_local(sim, DT, 0);
    }
    gi
}

fn assert_dismount_clear(sim: &mut Simulation, ui: usize, vi: usize, label: &str) {
    let pos = sim.units[ui].body.pos;
    assert!(
        pos.x.is_finite() && pos.y.is_finite() && pos.z.is_finite(),
        "{label}: non-finite dismount pos {pos:?}"
    );
    assert!(
        sim.units[ui].ride.is_none() && sim.units[ui].transit.is_none(),
        "{label}: unit still attached after dismount"
    );
    let cfg = &sim.sandbox.biped;
    let v = &sim.vehicles[vi];
    let d = &sim.vehicle_defs[v.class];
    let center = v.center(d);
    let lo = pos + Vec3::UP * cfg.radius;
    let eye = pos + Vec3::UP * cfg.standing_eye;
    assert!(
        sim.world.has_los(center, lo),
        "{label}: blocked LOS from vehicle center {center:?} to dismount lower capsule {lo:?}"
    );
    assert!(
        sim.world.has_los(center, eye),
        "{label}: blocked LOS from vehicle center {center:?} to dismount eye {eye:?}"
    );
    let resolved =
        sim.world
            .resolve_capsule(pos, Vec3::ZERO, cfg.radius, cfg.standing_height, cfg.max_slope_cos, 0.0);
    assert!(
        resolved.feet.dist(pos) < 5e-3,
        "{label}: dismount pos {pos:?} penetrates world geometry (resolved {:?}, delta={})",
        resolved.feet,
        resolved.feet.dist(pos)
    );
    let ground = sim.world.ground_height_below(pos + Vec3::UP * cfg.standing_eye, 12.0);
    assert!(
        ground.is_some(),
        "{label}: no floor below dismount pos {pos:?}"
    );
    let (gz, _) = ground.unwrap();
    assert!(
        pos.z >= gz - 0.05,
        "{label}: dismount pos z={} is below floor z={}",
        pos.z,
        gz
    );
    for tick in 0..45 {
        step_local(sim, DT, 0);
        let u = &sim.units[ui];
        assert!(
            u.alive,
            "{label}: unit died at post-dismount tick {tick} pos {:?}",
            u.body.pos
        );
        assert!(
            u.body.pos.z > sim.meta.kill_drop_top_z,
            "{label}: unit fell below kill plane at tick {tick}: z={}",
            u.body.pos.z
        );
    }
    assert!(
        sim.units[ui].body.grounded,
        "{label}: unit failed to settle grounded after dismount (pos {:?}, vel {:?})",
        sim.units[ui].body.pos,
        sim.units[ui].body.vel
    );
}

fn flat_floor_with_wall(floor_z: f32, wall_tris: Vec<CollisionTri>) -> CollisionMesh {
    let f = |x, y| Vec3::new(x, y, floor_z);
    let mut tris = vec![
        CollisionTri::new(f(-40.0, -40.0), f(40.0, -40.0), f(40.0, 40.0), 0, TRI_FLAG_SOLID),
        CollisionTri::new(f(-40.0, -40.0), f(40.0, 40.0), f(-40.0, 40.0), 0, TRI_FLAG_SOLID),
    ];
    tris.extend(wall_tris);
    CollisionMesh::new(tris)
}

fn vertical_wall_y(y: f32, floor_z: f32) -> Vec<CollisionTri> {
    let p = |x, z| Vec3::new(x, y, z);
    vec![
        CollisionTri::new(p(-10.0, floor_z - 1.0), p(10.0, floor_z - 1.0), p(10.0, floor_z + 6.0), 0, TRI_FLAG_SOLID),
        CollisionTri::new(p(-10.0, floor_z - 1.0), p(10.0, floor_z + 6.0), p(-10.0, floor_z + 6.0), 0, TRI_FLAG_SOLID),
    ]
}

fn vertical_wall_x(x: f32, floor_z: f32) -> Vec<CollisionTri> {
    let p = |y, z| Vec3::new(x, y, z);
    vec![
        CollisionTri::new(p(-10.0, floor_z - 1.0), p(10.0, floor_z - 1.0), p(10.0, floor_z + 6.0), 0, TRI_FLAG_SOLID),
        CollisionTri::new(p(-10.0, floor_z - 1.0), p(10.0, floor_z + 6.0), p(-10.0, floor_z + 6.0), 0, TRI_FLAG_SOLID),
    ]
}

fn run_enter_and_verify_h3rf(
    sim: &mut Simulation,
    vi: usize,
    expected_seat: usize,
    expected_action: i32,
    expected_clip: &str,
    expected_audio: &str,
) -> (usize, Vec3) {
    sim.audio_events.clear();
    let start_pos = sim.units[0].body.pos;
    let choice = sim.entry_action(0).unwrap_or_else(|| {
        panic!("no entry_action for {expected_clip} at {:?}", sim.units[0].body.pos)
    });
    assert_eq!(choice.0, vi, "{expected_clip}: wrong vehicle chosen");
    assert_eq!(choice.1.seat, expected_seat, "{expected_clip}: wrong seat chosen");
    assert_eq!(choice.1.boarding, None, "{expected_clip}: expected ride seat, not boarding");

    step_local(sim, DT, BTN_PICKUP);

    let task = sim.units[0].transit.expect("enter transit task started");
    assert_eq!(task.action, expected_action, "{expected_clip}: unexpected action");
    assert_eq!(task.board, None);
    let clip = &sim.seat_clips.paths[task.path];
    assert_eq!(clip.name, expected_clip, "wrong authored clip selected");
    let clip_len = clip.roots.len();

    let row0 = transit_for(sim, 0).expect("H3RF transit row missing on enter start");
    assert_eq!(row0[1], -1.0);
    assert_eq!(row0[2], expected_action as f32);
    assert_eq!(row0[8], 1.0, "{expected_clip}: entering flag must be 1");
    assert_eq!(row0[9], task.start as f32);
    let row_from = Vec3::new(row0[4], row0[5], row0[6]);
    assert!(row_from.dist(start_pos) < 0.05, "{expected_clip}: H3RF from mismatch");

    let mut prev_frame = row0[3];
    let mut sub_frames = 0u32;
    let mut finished = false;
    for _ in 0..(clip_len * 2 + 12) {
        step_local(sim, DT * 0.5, 0);
        if let Some(row) = transit_for(sim, 0) {
            assert_eq!(row[2], expected_action as f32);
            assert_eq!(row[8], 1.0);
            assert!(
                row[3] + 1e-4 >= prev_frame,
                "{expected_clip}: H3RF transit frame regressed {} -> {}",
                prev_frame,
                row[3]
            );
            if (row[3] - prev_frame).abs() > 0.2 && (row[3] - prev_frame).abs() < 0.8 {
                sub_frames += 1;
            }
            prev_frame = row[3];
        } else {
            finished = true;
            break;
        }
    }
    assert!(finished, "{expected_clip}: enter clip did not finish");
    assert!(sub_frames >= 5, "{expected_clip}: expected smooth 60 Hz display frame interpolation");
    assert_eq!(sim.seat_of(0), Some((vi, expected_seat)));
    assert!(sim.units[0].transit.is_none());
    assert!(
        sim.audio_events.iter().any(|e| e.key == expected_audio),
        "{expected_clip}: expected audio event {expected_audio}, got {:?}",
        sim.audio_events.iter().map(|e| &e.key).collect::<Vec<_>>()
    );
    (task.path, row_from)
}

#[test]
fn alternate_approaches_stream_distinct_authored_enter_clips_in_h3rf() {
    let mut sim = load_valhalla(1);

    let gi = settle_ghost_on_valhalla(&mut sim);
    walk_local_approach(&mut sim, gi, Vec3::new(0.0, -0.85, 0.0), Vec3::new(0.18, 0.0, 0.16), 14);
    let (ghost_right_path, ghost_right_from) = run_enter_and_verify_h3rf(
        &mut sim,
        gi,
        0,
        ACTION_ENTER,
        "ghost_d:enter",
        "ghost_d_enter",
    );
    sim.leave_seat(0);

    walk_local_approach(&mut sim, gi, Vec3::new(0.0, 0.85, 0.0), Vec3::new(0.18, 0.0, 0.16), 14);
    let (ghost_left_path, ghost_left_from) = run_enter_and_verify_h3rf(
        &mut sim,
        gi,
        0,
        ACTION_ENTER_A,
        "ghost_d:enter_a",
        "ghost_d_enter",
    );
    assert_ne!(ghost_right_path, ghost_left_path);
    let [_, g_left, _] = axes(sim.vehicles[gi].rot);
    assert!((ghost_right_from - sim.vehicles[gi].pos).dot(g_left) < 0.0);
    assert!((ghost_left_from - sim.vehicles[gi].pos).dot(g_left) > 0.0);
    sim.leave_seat(0);

    let mi = sim
        .vehicles
        .iter()
        .enumerate()
        .filter(|(_, v)| sim.vehicle_defs[v.class].id == "mongoose")
        .find(|(_, v)| {
            let center = v.center(&sim.vehicle_defs[v.class]);
            let l = v.world(Vec3::new(0.05, 0.60, 0.0));
            let r = v.world(Vec3::new(0.05, -0.60, 0.0));
            let gl = sim.world.ground_height_below(l + Vec3::UP * 0.8, 4.0);
            let gr = sim.world.ground_height_below(r + Vec3::UP * 0.8, 4.0);
            matches!((gl, gr), (Some((zl, _)), Some((zr, _)))
                if (zl - v.pos.z).abs() < 0.25
                    && (zr - v.pos.z).abs() < 0.25
                    && sim.world.has_los(center, Vec3::new(l.x, l.y, zl + 0.5))
                    && sim.world.has_los(center, Vec3::new(r.x, r.y, zr + 0.5)))
        })
        .expect("valhalla open mongoose")
        .0;
    place_unit_for_approach(&mut sim, 0, mi, Vec3::new(0.05, 0.60, 0.0), Vec3::new(-0.04, 0.0, 0.34));
    let (mong_left_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        mi,
        0,
        ACTION_ENTER,
        "mongoose_d:enter",
        "mongoose_d_enter",
    );
    sim.leave_seat(0);

    place_unit_for_approach(&mut sim, 0, mi, Vec3::new(0.05, -0.60, 0.0), Vec3::new(-0.04, 0.0, 0.34));
    let (mong_right_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        mi,
        0,
        ACTION_ENTER_A,
        "mongoose_d:enter_a",
        "mongoose_d_enter",
    );
    assert_ne!(mong_left_path, mong_right_path);
    sim.leave_seat(0);

    let wri = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "wraith")
        .expect("valhalla wraith");
    place_unit_for_approach(&mut sim, 0, wri, Vec3::new(0.95, 0.70, 0.0), Vec3::new(-0.20, 0.0, 0.34));
    let (wraith_left_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        wri,
        0,
        ACTION_ENTER,
        "wraith_d:enter",
        "wraith_d_enter",
    );
    sim.leave_seat(0);

    place_unit_for_approach(&mut sim, 0, wri, Vec3::new(0.95, -0.70, 0.0), Vec3::new(-0.20, 0.0, 0.34));
    let (wraith_right_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        wri,
        0,
        ACTION_ENTER_A,
        "wraith_d:enter_a",
        "wraith_d_enter",
    );
    assert_ne!(wraith_left_path, wraith_right_path);
    sim.leave_seat(0);

    let wi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");
    walk_local_approach(&mut sim, wi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
    let (hog_d_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        wi,
        0,
        ACTION_ENTER,
        "warthog_d:enter",
        "warthog_d_enter",
    );
    sim.leave_seat(0);

    walk_local_approach(&mut sim, wi, Vec3::new(0.05, -1.35, 0.0), Vec3::new(0.05, -0.25, 0.45), 24);
    let (hog_p_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        wi,
        1,
        ACTION_ENTER,
        "warthog_p:enter",
        "warthog_p_enter",
    );
    sim.leave_seat(0);

    walk_local_approach(&mut sim, wi, Vec3::new(-1.85, 0.0, 0.0), Vec3::new(-0.42, 0.0, 0.60), 24);
    let (hog_g_path, _) = run_enter_and_verify_h3rf(
        &mut sim,
        wi,
        2,
        ACTION_ENTER,
        "warthog_g:enter",
        "warthog_g_enter",
    );
    assert_ne!(hog_d_path, hog_p_path);
    assert_ne!(hog_d_path, hog_g_path);
    assert_ne!(hog_p_path, hog_g_path);
    sim.leave_seat(0);

    let bi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "banshee")
        .expect("valhalla banshee");
    place_unit_for_approach(&mut sim, 0, bi, Vec3::new(-1.15, 0.0, 0.0), Vec3::new(-0.34, 0.0, 0.64));
    run_enter_and_verify_h3rf(
        &mut sim,
        bi,
        0,
        ACTION_ENTER,
        "banshee_d:enter",
        "banshee_d_enter",
    );
    sim.leave_seat(0);
}

#[test]
fn normal_exit_open_space_and_wall_cliff_dismount_clearance() {
    let mut sim = load_valhalla(1);
    let gi = settle_ghost_on_valhalla(&mut sim);
    let wi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");
    let bi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "banshee")
        .expect("valhalla banshee");
    let wri = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "wraith")
        .expect("valhalla wraith");

    for (vi, seat, clip_name, audio_key, label) in [
        (wi, 0, "warthog_d:exit", "warthog_d_exit", "valhalla open warthog driver exit"),
        (wi, 1, "warthog_p:exit", "warthog_p_exit", "valhalla open warthog passenger exit"),
        (wi, 2, "warthog_g:exit", "warthog_g_exit", "valhalla open warthog gunner exit"),
        (gi, 0, "ghost_d:exit", "ghost_d_exit", "valhalla open ghost driver exit"),
        (bi, 0, "banshee_d:exit", "banshee_d_exit", "valhalla open banshee pilot exit"),
        (wri, 0, "wraith_d:exit", "wraith_d_exit", "valhalla open wraith driver exit"),
    ] {
        sim.mount_seat(0, vi, seat);
        step_local(&mut sim, DT, 0);
        sim.audio_events.clear();
        step_local(&mut sim, DT, BTN_PICKUP);

        let task = sim.units[0]
            .transit
            .unwrap_or_else(|| panic!("{label}: exit transit did not start"));
        assert_eq!(task.action, ACTION_EXIT);
        assert_eq!(sim.seat_clips.paths[task.path].name, clip_name);
        let row0 = transit_for(&sim, 0).expect("H3RF exit transit row missing");
        assert_eq!(row0[2], ACTION_EXIT as f32);
        assert_eq!(row0[8], 0.0);

        let len = sim.seat_clips.paths[task.path].roots.len();
        for _ in 0..(len + 8) {
            if sim.units[0].ride.is_none() {
                break;
            }
            step_local(&mut sim, DT, 0);
        }
        assert!(sim.units[0].ride.is_none(), "{label}: did not finish exit");
        assert!(transit_for(&sim, 0).is_none(), "{label}: stale H3RF transit row");
        assert!(
            sim.audio_events.iter().any(|e| e.key == audio_key),
            "{label}: missing exit audio {audio_key}"
        );
        let [v_fwd, v_left, _] = axes(sim.vehicles[vi].rot);
        let rel = sim.units[0].body.pos - sim.vehicles[vi].pos;
        if vi == wi && seat == 0 {
            assert!(rel.dot(v_left) > 0.35, "{label}: open driver exit should land on authored left side");
        } else if vi == wi && seat == 1 {
            assert!(rel.dot(v_left) < -0.35, "{label}: open passenger exit should land on authored right side");
        } else if vi == wi && seat == 2 {
            assert!(rel.dot(v_fwd) < -0.8, "{label}: open gunner exit should land at authored rear");
        }
        assert_dismount_clear(&mut sim, 0, vi, label);
    }

    let origin = sim.vehicles[wi].pos + Vec3::UP * 0.8;
    let mut wall_hit = None;
    for step_idx in 0..36 {
        let ang = (step_idx as f32) * std::f32::consts::TAU / 36.0;
        let dir = Vec3::new(ang.cos(), ang.sin(), 0.0);
        if let Some(hit) = sim.world.raycast(origin, dir, 40.0) {
            if hit.normal.z.abs() < 0.35 && hit.t > 2.5 {
                let back_pos = hit.pos + hit.normal * 0.60;
                if let Some((gz, gn)) = sim.world.ground_height_below(back_pos + Vec3::UP * 1.5, 4.0) {
                    if gn.z > 0.7 {
                        wall_hit = Some((Vec3::new(back_pos.x, back_pos.y, gz + 0.05), hit.normal));
                        break;
                    }
                }
            }
        }
    }
    let (cliff_pos, cliff_normal) = wall_hit.expect("find real Valhalla wall/cliff near warthog");
    let left_into_wall = Vec3::new(-cliff_normal.x, -cliff_normal.y, 0.0).normalize_or_zero();
    let fwd_yaw = (-left_into_wall.x).atan2(left_into_wall.y);
    let hog_cliff = spawn_vehicle(&mut sim, "warthog", cliff_pos, Vec3::new(fwd_yaw, 0.0, 0.0));
    for _ in 0..10 {
        step_local(&mut sim, DT, 0);
    }
    sim.mount_seat(0, hog_cliff, 0);
    step_local(&mut sim, DT, 0);
    step_local(&mut sim, DT, BTN_PICKUP);
    assert_eq!(sim.units[0].transit.map(|t| t.action), Some(ACTION_EXIT));
    for _ in 0..40 {
        if sim.units[0].ride.is_none() {
            break;
        }
        step_local(&mut sim, DT, 0);
    }
    assert_dismount_clear(&mut sim, 0, hog_cliff, "real Valhalla cliff/wall warthog exit");

    let floor_z = 25.0f32;
    let radius = sim.sandbox.biped.radius;
    for (veh_id, wall_tris, check_open_side, label) in [
        (
            "warthog",
            vertical_wall_y(0.55, floor_z),
            Box::new(move |p: Vec3| p.y <= 0.55 - radius + 1e-3) as Box<dyn Fn(Vec3) -> bool>,
            "warthog flush wall at y=+0.55",
        ),
        (
            "warthog",
            vertical_wall_y(0.62, floor_z),
            Box::new(move |p: Vec3| p.y < 0.0) as Box<dyn Fn(Vec3) -> bool>,
            "warthog narrow pinch wall at y=+0.62",
        ),
        (
            "ghost",
            vertical_wall_y(0.25, floor_z),
            Box::new(move |p: Vec3| p.y <= 0.25 - radius + 1e-3) as Box<dyn Fn(Vec3) -> bool>,
            "ghost flush wall at y=+0.25",
        ),
        (
            "banshee",
            vertical_wall_x(-0.80, floor_z),
            Box::new(move |p: Vec3| p.x >= -0.80 + radius - 1e-3) as Box<dyn Fn(Vec3) -> bool>,
            "banshee rear wall at x=-0.80",
        ),
    ] {
        let mut s = load_valhalla(1);
        s.world = flat_floor_with_wall(floor_z, wall_tris);
        s.vehicles.clear();
        let spawn_z = if veh_id == "ghost" { floor_z + 0.35 } else { floor_z + 0.05 };
        let vi = spawn_vehicle(&mut s, veh_id, Vec3::new(0.0, 0.0, spawn_z), Vec3::ZERO);
        for _ in 0..10 {
            step_local(&mut s, DT, 0);
        }
        s.mount_seat(0, vi, 0);
        step_local(&mut s, DT, 0);
        step_local(&mut s, DT, BTN_PICKUP);
        assert_eq!(s.units[0].transit.map(|t| t.action), Some(ACTION_EXIT), "{label}");
        for _ in 0..50 {
            if s.units[0].ride.is_none() {
                break;
            }
            step_local(&mut s, DT, 0);
        }
        let exit_pos = s.units[0].body.pos;
        assert!(
            check_open_side(exit_pos),
            "{label}: dismounted into blocked wall side at {exit_pos:?}"
        );
        assert_dismount_clear(&mut s, 0, vi, label);
    }

    {
        let mut s = load_valhalla(1);
        s.world = flat_floor_with_wall(floor_z, vertical_wall_y(0.75, floor_z));
        s.vehicles.clear();
        let vi = spawn_vehicle(&mut s, "warthog", Vec3::new(0.0, 0.0, floor_z + 0.05), Vec3::ZERO);
        s.mount_seat(1, vi, 0);
        place_unit_for_approach(&mut s, 0, vi, Vec3::new(0.05, 0.65, 0.0), Vec3::new(0.05, 0.25, 0.45));
        step_local(&mut s, DT, BTN_PICKUP);
        assert_eq!(s.units[0].transit.and_then(|t| t.board), Some(0));
        for _ in 0..100 {
            if s.units[1].ride.is_none() {
                break;
            }
            step_local(&mut s, DT, 0);
        }
        let ejected_pos = s.units[1].body.pos;
        assert!(
            ejected_pos.y <= 0.75 - radius + 1e-3,
            "ejection against wall at y=+0.75 clipped through wall to {ejected_pos:?}"
        );
        assert_dismount_clear(&mut s, 1, vi, "warthog ejection against cliff wall");
    }

    {
        let mut s = load_valhalla(1);
        let p = |x, y, z| Vec3::new(x, y, z);
        let raised_z = floor_z + 1.25;
        let ledge = vec![
            CollisionTri::new(p(-10.0, 0.42, floor_z - 1.0), p(10.0, 0.42, floor_z - 1.0), p(10.0, 0.42, raised_z), 0, TRI_FLAG_SOLID),
            CollisionTri::new(p(-10.0, 0.42, floor_z - 1.0), p(10.0, 0.42, raised_z), p(-10.0, 0.42, raised_z), 0, TRI_FLAG_SOLID),
            CollisionTri::new(p(-10.0, 0.42, raised_z), p(10.0, 0.42, raised_z), p(10.0, 10.0, raised_z), 0, TRI_FLAG_SOLID),
            CollisionTri::new(p(-10.0, 0.42, raised_z), p(10.0, 10.0, raised_z), p(-10.0, 10.0, raised_z), 0, TRI_FLAG_SOLID),
        ];
        s.world = flat_floor_with_wall(floor_z, ledge);
        s.vehicles.clear();
        let vi = spawn_vehicle(&mut s, "warthog", Vec3::new(0.0, -0.15, floor_z + 0.05), Vec3::ZERO);
        s.mount_seat(0, vi, 0);
        step_local(&mut s, DT, 0);
        step_local(&mut s, DT, BTN_PICKUP);
        for _ in 0..50 {
            if s.units[0].ride.is_none() {
                break;
            }
            step_local(&mut s, DT, 0);
        }
        assert_dismount_clear(&mut s, 0, vi, "warthog exit beside raised cliff ledge");
    }
}

#[test]
fn enemy_boarding_ghost_and_warthog_keyframes_ejection_and_both_cameras() {
    let dt60 = 1.0 / 60.0;

    {
        let mut sim = load_valhalla(1);
        let gi = settle_ghost_on_valhalla(&mut sim);
        sim.mount_seat(1, gi, 0);
        place_unit_for_approach(&mut sim, 0, gi, Vec3::new(-0.95, 0.0, 0.0), Vec3::new(-0.30, 0.0, 0.11));
        for _ in 0..10 {
            step_local(&mut sim, dt60, 0);
        }
        assert!(!cam_is_3p(&sim), "ghost boarder starts in 1P");
        assert_eq!(sim.entry_action(0).unwrap().1.boarding, Some(1));

        sim.audio_events.clear();
        let mut prev_cam = cam_pos(&sim);
        let mut saw_board = false;
        let mut saw_concurrent_board_and_eject = false;
        let mut saw_board_hit = false;
        let mut saw_transfer = false;
        let mut transfer_triggered_smooth_cam = false;
        let mut max_step = 0.0f32;

        step_local(&mut sim, dt60, BTN_PICKUP);
        for frame in 0..220 {
            step_local(&mut sim, dt60, 0);
            let cur_cam = cam_pos(&sim);
            assert!(cur_cam.x.is_finite() && cur_cam.y.is_finite() && cur_cam.z.is_finite());
            let step_d = cur_cam.dist(prev_cam);
            if frame > 0 {
                max_step = max_step.max(step_d);
            }
            prev_cam = cur_cam;

            let transits = read_transits(&sim);
            let t0 = transits.iter().find(|r| (r[0] - 0.0).abs() < 1e-4);
            let t1 = transits.iter().find(|r| (r[0] - 1.0).abs() < 1e-4);
            if let Some(r0) = t0 {
                if (r0[2] - ACTION_BOARD as f32).abs() < 1e-4 {
                    saw_board = true;
                    assert_eq!(r0[1], 1.0);
                    if let Some(r1) = t1 {
                        if (r1[2] - ACTION_EJECT as f32).abs() < 1e-4 {
                            saw_concurrent_board_and_eject = true;
                        }
                    }
                }
            }
            if sim.audio_events.iter().any(|e| e.key == "mc_board_hit") {
                saw_board_hit = true;
            }
            if !saw_transfer && sim.vehicles[gi].occupants[0] == Some(0) {
                saw_transfer = true;
                transfer_triggered_smooth_cam = sim.seat_camera_state().is_transitioning();
                assert!(
                    step_d < 0.35,
                    "ghost takeover snapped camera by {step_d} WU on transfer frame"
                );
            }
        }
        assert!(saw_board, "ghost rear boarding never streamed BOARD");
        assert!(
            saw_concurrent_board_and_eject,
            "ghost rear boarding never streamed concurrent BOARD + EJECT in H3RF"
        );
        assert!(saw_board_hit, "ghost rear boarding never fired mc_board_hit keyframe");
        assert!(saw_transfer, "ghost boarder did not transfer into driver seat");
        assert!(
            transfer_triggered_smooth_cam,
            "ghost boarding TRANSFER must trigger smooth SeatCameraState seat transition"
        );
        assert!(max_step < 0.45, "ghost boarder camera snapped (max_step={max_step})");
        assert!(cam_is_3p(&sim));
        assert_eq!(sim.seat_of(0), Some((gi, 0)));
        assert!(sim.units[1].ride.is_none());
        assert_dismount_clear(&mut sim, 1, gi, "ghost ejected driver");
    }

    {
        let mut sim = load_valhalla(1);
        let gi = settle_ghost_on_valhalla(&mut sim);
        sim.mount_seat(1, gi, 0);
        place_unit_for_approach(&mut sim, 0, gi, Vec3::new(1.20, 0.20, 0.0), Vec3::new(0.69, 0.0, 0.19));
        for _ in 0..10 {
            step_local(&mut sim, dt60, 0);
        }
        assert_eq!(sim.entry_action(0).unwrap().1.boarding, Some(0));
        step_local(&mut sim, dt60, BTN_PICKUP);
        let mut saw_board = false;
        let mut saw_concurrent = false;
        let mut saw_transfer = false;
        for _ in 0..220 {
            step_local(&mut sim, dt60, 0);
            let transits = read_transits(&sim);
            let t0 = transits.iter().find(|r| (r[0] - 0.0).abs() < 1e-4);
            let t1 = transits.iter().find(|r| (r[0] - 1.0).abs() < 1e-4);
            if t0.is_some_and(|r| (r[2] - ACTION_BOARD as f32).abs() < 1e-4) {
                saw_board = true;
                assert_eq!(t0.unwrap()[1], 0.0);
                if t1.is_some_and(|r| (r[2] - ACTION_EJECT as f32).abs() < 1e-4) {
                    saw_concurrent = true;
                }
            }
            if sim.vehicles[gi].occupants[0] == Some(0) {
                saw_transfer = true;
                break;
            }
        }
        assert!(saw_board, "ghost front boarding never streamed BOARD");
        assert!(saw_concurrent, "ghost front boarding never streamed concurrent BOARD + EJECT");
        assert!(saw_transfer, "ghost front boarding did not transfer driver control");
        assert_dismount_clear(&mut sim, 1, gi, "ghost front-boarded ejected driver");
    }

    {
        let mut sim = load_valhalla(1);
        let gi = settle_ghost_on_valhalla(&mut sim);
        sim.mount_seat(0, gi, 0);
        for _ in 0..45 {
            step_local(&mut sim, dt60, 0);
        }
        assert!(cam_is_3p(&sim));
        assert!(!sim.seat_camera_state().is_transitioning());

        place_unit_for_approach(&mut sim, 1, gi, Vec3::new(-0.95, 0.0, 0.0), Vec3::new(-0.30, 0.0, 0.11));
        assert_eq!(sim.entry_action(1).unwrap().1.boarding, Some(1));
        sim.units[1].input.buttons = BTN_PICKUP;
        sim.units[1].input.prev_buttons = 0;
        step_local(&mut sim, dt60, 0);
        step_local(&mut sim, dt60, 0);
        sim.units[1].input.buttons = 0;

        let mut prev_cam = cam_pos(&sim);
        let mut blocked_exit_checked = false;
        let mut saw_eject_in_3p = false;
        let mut saw_post_eject_3p_pullback = false;
        let mut saw_post_eject_1p_settle = false;
        let mut max_3p_step = 0.0f32;

        for _ in 0..220 {
            let want_btn = if !blocked_exit_checked && sim.units[1].transit.is_some_and(|t| t.action == ACTION_BOARD) {
                blocked_exit_checked = true;
                BTN_PICKUP
            } else {
                0
            };
            step_local(&mut sim, dt60, want_btn);
            if blocked_exit_checked && sim.units[0].transit.is_some_and(|t| t.action == ACTION_EXIT) {
                panic!("victim must not normal-exit while linked enemy boarder is active");
            }
            let cur_cam = cam_pos(&sim);
            assert!(cur_cam.x.is_finite() && cur_cam.y.is_finite() && cur_cam.z.is_finite());
            let step_d = cur_cam.dist(prev_cam);
            let st = *sim.seat_camera_state();
            if st.focus_distance > 0.0 {
                max_3p_step = max_3p_step.max(step_d);
            }
            prev_cam = cur_cam;

            if transit_for(&sim, 0).is_some_and(|r| (r[2] - ACTION_EJECT as f32).abs() < 1e-4) {
                saw_eject_in_3p = true;
                assert!(cam_is_3p(&sim), "ejected ghost victim must stay 3P during EJECT clip");
            }
            if sim.units[0].ride.is_none() {
                if cam_is_3p(&sim) && sim.seat_camera_state().is_transitioning() {
                    saw_post_eject_3p_pullback = true;
                } else if !cam_is_3p(&sim) && !sim.seat_camera_state().is_transitioning() {
                    saw_post_eject_1p_settle = true;
                }
            }
        }
        assert!(blocked_exit_checked);
        assert!(saw_eject_in_3p, "victim never streamed EJECT while in 3P");
        assert!(saw_post_eject_3p_pullback, "victim camera skipped smooth 3P->1P pullback on ejection");
        assert!(saw_post_eject_1p_settle, "victim camera did not settle cleanly into 1P after ejection");
        assert!(max_3p_step < 0.45, "victim camera snapped during ejection (max_3p_step={max_3p_step})");
        assert_eq!(sim.vehicles[gi].occupants[0], Some(1));
        assert_dismount_clear(&mut sim, 0, gi, "ghost ejected local victim");
    }

    {
        let mut sim = load_valhalla(1);
        let wi = sim
            .vehicles
            .iter()
            .position(|v| sim.vehicle_defs[v.class].id == "warthog")
            .expect("valhalla warthog");
        sim.mount_seat(1, wi, 0);
        walk_local_approach(&mut sim, wi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
        for _ in 0..10 {
            step_local(&mut sim, dt60, 0);
        }
        assert!(!cam_is_3p(&sim));
        sim.audio_events.clear();
        step_local(&mut sim, dt60, BTN_PICKUP);

        let mut prev_cam = cam_pos(&sim);
        let mut saw_concurrent = false;
        let mut saw_hit = false;
        let mut saw_3p_boarding = false;
        let mut saw_post_board_1p = false;
        let mut max_3p_step = 0.0f32;
        for frame in 0..220 {
            step_local(&mut sim, dt60, 0);
            let cur_cam = cam_pos(&sim);
            assert!(cur_cam.x.is_finite() && cur_cam.y.is_finite() && cur_cam.z.is_finite());
            if frame > 0 && sim.seat_camera_state().focus_distance > 0.0 {
                max_3p_step = max_3p_step.max(cur_cam.dist(prev_cam));
            }
            prev_cam = cur_cam;

            let transits = read_transits(&sim);
            let t0 = transits.iter().find(|r| (r[0] - 0.0).abs() < 1e-4);
            let t1 = transits.iter().find(|r| (r[0] - 1.0).abs() < 1e-4);
            if t0.is_some_and(|r| (r[2] - ACTION_BOARD as f32).abs() < 1e-4) {
                if cam_is_3p(&sim) {
                    saw_3p_boarding = true;
                }
                if t1.is_some_and(|r| (r[2] - ACTION_EJECT as f32).abs() < 1e-4) {
                    saw_concurrent = true;
                }
            }
            if sim.audio_events.iter().any(|e| e.key == "mc_board_hit") {
                saw_hit = true;
            }
            if sim.units[0].ride.is_none() && !cam_is_3p(&sim) && !sim.seat_camera_state().is_transitioning() {
                saw_post_board_1p = true;
            }
        }
        assert!(saw_concurrent, "warthog hijack never streamed concurrent BOARD + EJECT");
        assert!(saw_hit, "warthog hijack never fired mc_board_hit keyframe");
        assert!(saw_3p_boarding, "warthog boarder was not in 3P during BOARD");
        assert!(saw_post_board_1p, "warthog boarder did not transition cleanly back to 1P");
        assert!(max_3p_step < 0.45, "warthog boarder camera snapped (max_3p_step={max_3p_step})");
        assert_eq!(sim.vehicles[wi].occupants[0], None);
        assert_dismount_clear(&mut sim, 0, wi, "warthog attacker post-board");
        assert_dismount_clear(&mut sim, 1, wi, "warthog ejected driver");
    }

    {
        let mut sim = load_valhalla(1);
        let wi = sim
            .vehicles
            .iter()
            .position(|v| sim.vehicle_defs[v.class].id == "warthog")
            .expect("valhalla warthog");
        sim.mount_seat(0, wi, 0);
        for _ in 0..45 {
            step_local(&mut sim, dt60, 0);
        }
        assert!(cam_is_3p(&sim));

        place_unit_for_approach(&mut sim, 1, wi, Vec3::new(0.05, 0.90, 0.0), Vec3::new(0.05, 0.25, 0.45));
        assert_eq!(sim.entry_action(1).unwrap().1.boarding, Some(0));
        sim.units[1].input.buttons = BTN_PICKUP;
        sim.units[1].input.prev_buttons = 0;
        step_local(&mut sim, dt60, 0);
        step_local(&mut sim, dt60, 0);
        sim.units[1].input.buttons = 0;

        let mut prev_cam = cam_pos(&sim);
        let mut saw_eject_3p = false;
        let mut saw_pullback = false;
        let mut saw_1p_settled = false;
        let mut max_3p_step = 0.0f32;
        for _ in 0..240 {
            step_local(&mut sim, dt60, 0);
            let cur_cam = cam_pos(&sim);
            assert!(cur_cam.x.is_finite() && cur_cam.y.is_finite() && cur_cam.z.is_finite());
            if sim.seat_camera_state().focus_distance > 0.0 {
                max_3p_step = max_3p_step.max(cur_cam.dist(prev_cam));
            }
            prev_cam = cur_cam;
            if transit_for(&sim, 0).is_some_and(|r| (r[2] - ACTION_EJECT as f32).abs() < 1e-4) {
                saw_eject_3p = true;
                assert!(cam_is_3p(&sim));
            }
            if sim.units[0].ride.is_none() {
                if cam_is_3p(&sim) && sim.seat_camera_state().is_transitioning() {
                    saw_pullback = true;
                } else if !cam_is_3p(&sim) && !sim.seat_camera_state().is_transitioning() {
                    saw_1p_settled = true;
                }
            }
        }
        assert!(saw_eject_3p, "warthog victim never streamed EJECT");
        assert!(saw_pullback, "warthog victim skipped 3P->1P pullback");
        assert!(saw_1p_settled, "warthog victim did not settle to 1P");
        assert!(max_3p_step < 0.45, "warthog victim camera snapped (max_3p_step={max_3p_step})");
        assert_dismount_clear(&mut sim, 0, wi, "warthog ejected local victim");
    }

    {
        let mut sim = load_valhalla(1);
        let wri = sim
            .vehicles
            .iter()
            .position(|v| sim.vehicle_defs[v.class].id == "wraith")
            .expect("valhalla wraith");
        sim.mount_seat(1, wri, 0);
        walk_local_approach(&mut sim, wri, Vec3::new(-2.85, 0.0, 0.0), Vec3::new(-1.60, 0.0, 0.48), 24);
        assert_eq!(sim.entry_action(0).unwrap().1.boarding, Some(2));
        step_local(&mut sim, DT, BTN_PICKUP);
        for _ in 0..40 {
            if sim.units[0].transit.map(|t| t.action) == Some(ACTION_IDLE) {
                break;
            }
            step_local(&mut sim, DT, 0);
        }
        assert_eq!(sim.units[0].transit.map(|t| t.action), Some(ACTION_IDLE));
        assert_eq!(transit_for(&sim, 0).unwrap()[2], ACTION_IDLE as f32);

        let hp0 = sim.vehicles[wri].health;
        step_local(&mut sim, DT, BTN_MELEE);
        assert_eq!(sim.units[0].transit.map(|t| t.action), Some(ACTION_MELEE));
        assert_eq!(transit_for(&sim, 0).unwrap()[2], ACTION_MELEE as f32);
        let mkey = sim.seat_clips.paths[sim.units[0].transit.unwrap().path].key as u32;
        for _ in 0..mkey {
            assert_eq!(sim.vehicles[wri].health, hp0);
            step_local(&mut sim, DT, 0);
        }
        assert!(sim.vehicles[wri].health < hp0, "wraith rear melee keyframe must deal damage");
        for _ in 0..30 {
            if sim.units[0].transit.map(|t| t.action) == Some(ACTION_IDLE) {
                break;
            }
            step_local(&mut sim, DT, 0);
        }

        let gi = sim.units[0].active_grenade;
        let g0 = sim.units[0].grenades[gi];
        step_local(&mut sim, DT, BTN_GRENADE);
        assert_eq!(sim.units[0].transit.map(|t| t.action), Some(ACTION_PLANT));
        assert_eq!(transit_for(&sim, 0).unwrap()[2], ACTION_PLANT as f32);
        let pkey = sim.seat_clips.paths[sim.units[0].transit.unwrap().path].key as u32;
        for _ in 0..pkey {
            assert_eq!(sim.units[0].grenades[gi], g0);
            step_local(&mut sim, DT, 0);
        }
        assert_eq!(sim.units[0].grenades[gi], g0 - 1);
        assert!(
            sim.projectiles.iter().any(|p| p.attached_vehicle() == Some(sim.vehicles[wri].handle)),
            "wraith rear plant keyframe must attach grenade to hull"
        );
        let mut saw_exit = false;
        for _ in 0..80 {
            if transit_for(&sim, 0).is_some_and(|r| (r[2] - ACTION_EXIT as f32).abs() < 1e-4) {
                saw_exit = true;
            }
            if sim.units[0].ride.is_none() {
                break;
            }
            step_local(&mut sim, DT, 0);
        }
        assert!(saw_exit, "wraith grenade plant did not auto-exit");
        assert_dismount_clear(&mut sim, 0, wri, "wraith rear plant auto-exit");
    }
}

#[test]
fn live_camera_handoff_mount_and_dismount_transitions_at_multiple_rates() {
    for &hz in &[30u32, 60, 120] {
        let dt = 1.0 / hz as f32;
        for &(veh_kind, approach_pos, approach_look, expected_enter) in &[
            ("warthog", Vec3::new(0.05, 0.95, 0.0), Vec3::new(0.05, 0.25, 0.45), ACTION_ENTER),
            ("ghost", Vec3::new(0.0, 0.65, 0.0), Vec3::new(0.18, 0.0, 0.16), ACTION_ENTER_A),
            ("banshee", Vec3::new(-1.15, 0.0, 0.0), Vec3::new(-0.34, 0.0, 0.64), ACTION_ENTER),
        ] {
            let mut sim = load_valhalla(1);
            let vi = if veh_kind == "ghost" {
                settle_ghost_on_valhalla(&mut sim)
            } else {
                sim.vehicles
                    .iter()
                    .position(|v| sim.vehicle_defs[v.class].id == veh_kind)
                    .unwrap_or_else(|| panic!("missing {veh_kind}"))
            };
            place_unit_for_approach(&mut sim, 0, vi, approach_pos, approach_look);
            for _ in 0..(hz / 3).max(6) {
                step_local(&mut sim, dt, 0);
            }
            assert!(!cam_is_3p(&sim), "{veh_kind} @{hz}Hz: baseline must be 1P");
            assert_eq!(sim.seat_camera_state().camera_mode, CAMERA_MODE_FIRST_PERSON);
            assert!(!sim.seat_camera_state().is_transitioning());
            let fp_eye0 = sim.units[0].body.eye_pos(&sim.sandbox.biped);
            assert!(
                cam_pos(&sim).dist(fp_eye0) < 0.05,
                "{veh_kind} @{hz}Hz: 1P baseline pos {:?} != eye {:?}",
                cam_pos(&sim),
                fp_eye0
            );

            let mut mount_started = false;
            let mut mount_dists = Vec::new();
            let mut prev_pos = cam_pos(&sim);
            let mut max_mount_step = 0.0f32;

            let enter_frames = (1.8 * hz as f32).ceil() as usize;
            for f in 0..enter_frames {
                step_local(&mut sim, dt, if f == 0 { BTN_PICKUP } else { 0 });
                let st = *sim.seat_camera_state();
                if !mount_started && sim.units[0].ride.is_some() {
                    mount_started = true;
                    assert_eq!(
                        sim.units[0].transit.map(|t| t.action),
                        Some(expected_enter),
                        "{veh_kind} @{hz}Hz: wrong enter action"
                    );
                    assert_eq!(st.camera_mode, CAMERA_MODE_FOLLOWING);
                    assert_eq!(st.slot_perspective, PERSPECTIVE_THIRD_PERSON);
                    assert!(cam_is_3p(&sim));
                    assert!(st.is_transitioning(), "{veh_kind} @{hz}Hz: mount must trigger transition");
                    assert!(
                        (st.previous_parameter_timers[0] - (sim.seat_clips.transition[0] - dt)).abs() < 0.06,
                        "{veh_kind} @{hz}Hz: mount timer {} unexpected",
                        st.previous_parameter_timers[0]
                    );
                }
                if mount_started {
                    let cur = cam_pos(&sim);
                    assert!(cur.x.is_finite() && cur.y.is_finite() && cur.z.is_finite());
                    max_mount_step = max_mount_step.max(cur.dist(prev_pos));
                    prev_pos = cur;
                    if mount_dists.len() < (0.75 * hz as f32).ceil() as usize {
                        mount_dists.push(st.focus_distance);
                    }
                }
            }
            assert!(mount_started, "{veh_kind} @{hz}Hz: mount never began");
            assert!(sim.units[0].transit.is_none(), "{veh_kind} @{hz}Hz: enter clip never ended");
            assert!(!sim.seat_camera_state().is_transitioning(), "{veh_kind} @{hz}Hz: mount camera never settled");
            assert!(cam_is_3p(&sim));
            let settled_dist = *mount_dists.last().unwrap();
            assert!(settled_dist > 0.8, "{veh_kind} @{hz}Hz: settled 3P focus_distance={settled_dist} too small");
            let first_dist = mount_dists[0];
            assert!(
                first_dist < settled_dist * 0.25,
                "{veh_kind} @{hz}Hz: mount jumped to {first_dist}/{settled_dist} on frame 0"
            );
            let q_idx = ((0.25 * 0.55 * hz as f32).floor() as usize).min(mount_dists.len() - 1);
            assert!(
                mount_dists[q_idx] < settled_dist * 0.25,
                "{veh_kind} @{hz}Hz: mount not following slow-start quintic curve (q={}/{})",
                mount_dists[q_idx],
                settled_dist
            );
            assert!(
                max_mount_step < 0.55,
                "{veh_kind} @{hz}Hz: mount camera snapped (max_mount_step={max_mount_step})"
            );

            let mut exit_started = false;
            let mut stayed_3p_during_exit = false;
            let mut detach_elapsed = 0.0f32;
            let mut detached = false;
            let mut saw_pullback = false;
            let mut fp_snap_time: Option<f32> = None;
            let mut prev_dist = sim.seat_camera_state().focus_distance;
            prev_pos = cam_pos(&sim);
            let mut max_pullback_step = 0.0f32;

            let exit_frames = (2.2 * hz as f32).ceil() as usize;
            for f in 0..exit_frames {
                step_local(&mut sim, dt, if f == 0 { BTN_PICKUP } else { 0 });
                let st = *sim.seat_camera_state();
                if !exit_started && sim.units[0].transit.is_some_and(|t| t.action == ACTION_EXIT) {
                    exit_started = true;
                }
                if exit_started && sim.units[0].ride.is_some() {
                    stayed_3p_during_exit = true;
                    assert_eq!(st.camera_mode, CAMERA_MODE_FOLLOWING, "{veh_kind} @{hz}Hz: premature FP during EXIT");
                    assert!(cam_is_3p(&sim), "{veh_kind} @{hz}Hz: premature 1P during EXIT");
                    prev_dist = st.focus_distance;
                    prev_pos = cam_pos(&sim);
                } else if exit_started && sim.units[0].ride.is_none() {
                    if !detached {
                        detached = true;
                        assert_eq!(st.camera_mode, CAMERA_MODE_FIRST_PERSON);
                    }
                    detach_elapsed += dt;
                    let cur = cam_pos(&sim);
                    assert!(cur.x.is_finite() && cur.y.is_finite() && cur.z.is_finite());
                    if fp_snap_time.is_none() {
                        if st.focus_distance > 0.0 {
                            assert!(cam_is_3p(&sim), "{veh_kind} @{hz}Hz: pullback must stay 3P while focus_distance > 0");
                            saw_pullback = true;
                            max_pullback_step = max_pullback_step.max(cur.dist(prev_pos));
                            assert!(
                                st.focus_distance <= prev_dist + 0.02,
                                "{veh_kind} @{hz}Hz: pullback dist grew {} -> {}",
                                prev_dist,
                                st.focus_distance
                            );
                            prev_dist = st.focus_distance;
                        } else {
                            fp_snap_time = Some(detach_elapsed);
                            assert!(
                                (detach_elapsed - 0.30).abs() <= dt * 2.0 + 0.02,
                                "{veh_kind} @{hz}Hz: 3P->1P snap at t={detach_elapsed}s, expected ~0.30s"
                            );
                            assert_eq!(st.focus_distance, 0.0);
                            assert_eq!(st.blend, 0.0);
                        }
                    }
                    prev_pos = cur;
                    if detach_elapsed >= 0.70 {
                        break;
                    }
                }
            }
            assert!(exit_started, "{veh_kind} @{hz}Hz: exit never started");
            assert!(stayed_3p_during_exit, "{veh_kind} @{hz}Hz: never observed 3P during EXIT clip");
            assert!(detached, "{veh_kind} @{hz}Hz: never detached from vehicle");
            assert!(saw_pullback, "{veh_kind} @{hz}Hz: dismount skipped smooth 3P->1P pullback");
            assert!(fp_snap_time.is_some(), "{veh_kind} @{hz}Hz: never snapped to 1P");
            assert!(
                max_pullback_step < 0.55,
                "{veh_kind} @{hz}Hz: pullback snapped (max_pullback_step={max_pullback_step})"
            );
            assert!(!cam_is_3p(&sim));
            assert_eq!(sim.seat_camera_state().slot_perspective, PERSPECTIVE_FIRST_PERSON);
            assert!(!sim.seat_camera_state().is_transitioning());
            let u0 = &sim.units[0].body;
            let eye_h = Vec3::UP * sim.sandbox.biped.standing_eye;
            let prev_eye = u0.prev_pos + eye_h;
            let cur_eye = u0.pos + eye_h;
            let seg = cur_eye - prev_eye;
            let proj_t = if seg.len_sq() > 1e-8 {
                ((cam_pos(&sim) - prev_eye).dot(seg) / seg.len_sq()).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let expected_eye = prev_eye.lerp(cur_eye, proj_t);
            assert!(
                cam_pos(&sim).dist(expected_eye) < 0.02,
                "{veh_kind} @{hz}Hz: settled dismount camera {:?} != interpolated eye {:?} (prev={prev_eye:?}, cur={cur_eye:?})",
                cam_pos(&sim),
                expected_eye
            );
        }
    }
}
