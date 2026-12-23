//! Real on-foot vehicle entry and boarding tests on Valhalla against the
//! `@source`-compiled Halo 3 `units.cpp` entry gates and selection ranking.
use std::path::Path;

use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID},
    clock::DT,
    data::Placement,
    game::Simulation,
    math::Vec3,
    physics::BTN_CROUCH,
    vehicle_entry::{choose, Choice},
    vehicles::{axes, Vehicle},
};

fn assets_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets")
}

fn load_valhalla(mode: u32) -> Simulation {
    let dir = assets_dir();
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

fn aim_at(from: Vec3, target: Vec3) -> (f32, f32) {
    let d = (target - from).normalize_or_zero();
    (d.y.atan2(d.x), d.z.clamp(-1.0, 1.0).asin())
}

/// Place player 0 on the terrain at a local offset from vehicle `vi`, then walk
/// forward on foot using real `Simulation::step(DT)` ticks until pressing up
/// against the vehicle's resting hull on Valhalla.
fn walk_approach(sim: &mut Simulation, vi: usize, local_start: Vec3, local_look: Vec3, steps: u32) {
    let v = &sim.vehicles[vi];
    let world_start = v.world(local_start);
    let ground_z = sim
        .world
        .ground_height_below(world_start + Vec3::UP * 2.0, 8.0)
        .map_or(world_start.z, |(z, _)| z);
    let feet = Vec3::new(world_start.x, world_start.y, ground_z);
    let target = v.world(local_look);
    let eye = feet + Vec3::UP * sim.sandbox.biped.standing_eye;
    let (yaw, pitch) = aim_at(eye, target);
    let b = &mut sim.units[0].body;
    b.pos = feet;
    b.prev_pos = feet;
    b.vel = Vec3::ZERO;
    b.yaw = yaw;
    b.pitch = pitch;
    b.prev_yaw = yaw;
    b.prev_pitch = pitch;
    b.crouch_frac = 0.0;
    b.grounded = true;
    for _ in 0..steps {
        let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
        let look = sim.vehicles[vi].world(local_look);
        let (y, p) = aim_at(eye, look);
        sim.set_player_input(1.0, 0.0, y, p, 0, 0, -1, -1);
        sim.step(DT);
    }
    // Come to rest facing the target after walking into contact.
    for _ in 0..10 {
        let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
        let look = sim.vehicles[vi].world(local_look);
        let (y, p) = aim_at(eye, look);
        sim.set_player_input(0.0, 0.0, y, p, 0, 0, -1, -1);
        sim.step(DT);
    }
}

#[test]
fn warthog_at_rest_on_valhalla_real_on_foot_approaches() {
    let mut sim = load_valhalla(1);
    let vi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");

    // Left (driver) door approach on foot.
    walk_approach(&mut sim, vi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
    let left = choose(&sim, 0, vi).expect("warthog driver entry from left door");
    assert_eq!(left.seat, 0);
    assert_eq!(left.boarding, None);
    assert!(left.distance.is_finite() && left.distance >= 0.0);

    // Facing away from the door fails unit_angle gate.
    sim.units[0].body.yaw += std::f32::consts::PI;
    assert_eq!(choose(&sim, 0, vi), None, "looking away must not enter");
    sim.units[0].body.yaw -= std::f32::consts::PI;

    // Relative velocity gate (> 3.0 WU/s fails; matching vehicle velocity succeeds).
    sim.units[0].body.vel = Vec3::new(4.0, 0.0, 0.0);
    assert_eq!(choose(&sim, 0, vi), None, "excess relative velocity must fail");
    sim.vehicles[vi].velocity = Vec3::new(4.0, 0.0, 0.0);
    let moving = choose(&sim, 0, vi).expect("matching vehicle velocity must succeed");
    assert_eq!(moving.seat, 0);
    assert_eq!(moving.boarding, None);
    sim.units[0].body.vel = Vec3::ZERO;
    sim.vehicles[vi].velocity = Vec3::ZERO;

    // Right (passenger) door approach on foot.
    walk_approach(&mut sim, vi, Vec3::new(0.05, -1.35, 0.0), Vec3::new(0.05, -0.25, 0.45), 24);
    let right = choose(&sim, 0, vi).expect("warthog passenger entry from right door");
    assert_eq!(right.seat, 1);
    assert_eq!(right.boarding, None);

    // Rear (gunner) approach on foot.
    walk_approach(&mut sim, vi, Vec3::new(-1.85, 0.0, 0.0), Vec3::new(-0.42, 0.0, 0.60), 24);
    let rear = choose(&sim, 0, vi).expect("warthog gunner entry from rear");
    assert_eq!(rear.seat, 2);
    assert_eq!(rear.boarding, None);

    // Front bumper approach is outside every entry marker cone.
    walk_approach(&mut sim, vi, Vec3::new(1.85, 0.0, 0.0), Vec3::new(0.0, 0.0, 0.40), 24);
    assert_eq!(choose(&sim, 0, vi), None, "warthog front bumper must not enter");
}

#[test]
fn warthog_hostile_occupied_hijacks_and_team_gates() {
    let mut sim = load_valhalla(1);
    let vi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");

    // Hostile driver in seat 0.
    sim.units[1].team = 1;
    sim.mount_seat(1, vi, 0);

    // Left door hijacks hostile driver -> boarding seat 0 (warthog_b_d), linked to ride seat 0.
    walk_approach(&mut sim, vi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
    let hijack_driver = choose(&sim, 0, vi).expect("hijack hostile warthog driver");
    assert_eq!(hijack_driver.seat, 0);
    assert_eq!(hijack_driver.boarding, Some(0));

    // Friendly driver cannot be hijacked.
    sim.units[1].team = 0;
    assert_eq!(choose(&sim, 0, vi), None, "must not hijack friendly driver");

    // In FFA (mode 0), any other occupant is hostile even with team = -1.
    sim.mode = 0;
    sim.units[0].team = -1;
    sim.units[1].team = -1;
    let ffa_hijack = choose(&sim, 0, vi).expect("FFA hijack must succeed");
    assert_eq!(ffa_hijack.seat, 0);
    assert_eq!(ffa_hijack.boarding, Some(0));

    // Back to Team Slayer: hostile driver in seat 0, passenger seat 1 still open -> MP allows entering passenger seat.
    sim.mode = 1;
    sim.units[0].team = 0;
    sim.units[1].team = 1;
    walk_approach(&mut sim, vi, Vec3::new(0.05, -1.35, 0.0), Vec3::new(0.05, -0.25, 0.45), 24);
    let open_pass = choose(&sim, 0, vi).expect("MP allows entering open passenger seat of enemy warthog");
    assert_eq!(open_pass.seat, 1);
    assert_eq!(open_pass.boarding, None);

    // Hostile occupant in passenger seat 1 -> hijacks passenger (boarding seat 1: warthog_b_p).
    sim.mount_seat(2, vi, 1);
    let hijack_pass = choose(&sim, 0, vi).expect("hijack hostile warthog passenger");
    assert_eq!(hijack_pass.seat, 1);
    assert_eq!(hijack_pass.boarding, Some(1));

    // Hostile occupant in turret gunner seat 2 (component 1) -> boarding seat 4 (warthog_b_g), linked to ride seat 2.
    sim.leave_seat(2);
    sim.mount_seat(2, vi, 2);
    walk_approach(&mut sim, vi, Vec3::new(-1.85, 0.0, 0.0), Vec3::new(-0.42, 0.0, 0.60), 24);
    let hijack_gunner = choose(&sim, 0, vi).expect("hijack hostile warthog gunner");
    assert_eq!(hijack_gunner.seat, 2);
    assert_eq!(hijack_gunner.boarding, Some(4));
}

#[test]
fn wraith_at_rest_on_valhalla_on_foot_and_tank_boarding() {
    let mut sim = load_valhalla(1);
    let vi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "wraith")
        .expect("valhalla wraith");

    // Empty Wraith approached from front enters driver seat 0.
    walk_approach(&mut sim, vi, Vec3::new(1.75, 0.0, 0.0), Vec3::new(-0.20, 0.0, 0.34), 24);
    let front_empty = choose(&sim, 0, vi).expect("empty wraith driver entry from front");
    assert_eq!(front_empty.seat, 0);
    assert_eq!(front_empty.boarding, None);

    // Empty Wraith approached from rear cannot board empty engine core.
    walk_approach(&mut sim, vi, Vec3::new(-2.85, 0.0, 0.0), Vec3::new(-1.60, 0.0, 0.48), 24);
    assert_eq!(choose(&sim, 0, vi), None, "empty wraith rear must not board");

    // Hostile driver occupies Wraith seat 0 -> all three tank boarding options work.
    sim.units[1].team = 1;
    sim.mount_seat(1, vi, 0);

    // Rear tank boarding -> boarding seat 2 (wraith_b_b), linked to ride seat 0.
    let rear_board = choose(&sim, 0, vi).expect("hostile wraith rear tank boarding");
    assert_eq!(rear_board.seat, 0);
    assert_eq!(rear_board.boarding, Some(2));

    // Left tank boarding -> boarding seat 0 (wraith_b_l), linked to ride seat 0.
    walk_approach(&mut sim, vi, Vec3::new(0.45, 1.85, 0.0), Vec3::new(-0.24, 0.0, 0.50), 24);
    let left_board = choose(&sim, 0, vi).expect("hostile wraith left tank boarding");
    assert_eq!(left_board.seat, 0);
    assert_eq!(left_board.boarding, Some(0));

    // Right tank boarding -> boarding seat 1 (wraith_b_r), linked to ride seat 0.
    walk_approach(&mut sim, vi, Vec3::new(0.45, -1.85, 0.0), Vec3::new(-0.24, 0.0, 0.50), 24);
    let right_board = choose(&sim, 0, vi).expect("hostile wraith right tank boarding");
    assert_eq!(right_board.seat, 0);
    assert_eq!(right_board.boarding, Some(1));

    // Friendly driver in Wraith -> boarding rejected; gunner seat 1 still enterable from gunner cone.
    sim.units[1].team = 0;
    assert_eq!(choose(&sim, 0, vi), None, "friendly wraith must not board");
    walk_approach(&mut sim, vi, Vec3::new(-0.65, 1.55, 0.0), Vec3::new(-0.51, 0.0, 0.58), 24);
    let gunner = choose(&sim, 0, vi).expect("friendly wraith gunner entry");
    assert_eq!(gunner.seat, 1);
    assert_eq!(gunner.boarding, None);
}

#[test]
fn mongoose_driver_requirement_turret_speed_occlusion_and_crouch_camera() {
    let mut sim = load_valhalla(1);

    // Mongoose: bit 9 prevents passenger entry without a driver.
    let mi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "mongoose")
        .expect("valhalla mongoose");
    let v = &sim.vehicles[mi];
    let back = v.world(Vec3::new(-0.95, 0.0, 0.0));
    let gz = sim.world.ground_height_below(back + Vec3::UP * 2.0, 8.0).map_or(back.z, |(z, _)| z);
    let feet = Vec3::new(back.x, back.y, gz);
    let eye = feet + Vec3::UP * sim.sandbox.biped.standing_eye;
    let (yaw, pitch) = aim_at(eye, v.world(Vec3::new(-0.14, 0.0, 0.37)));
    sim.units[0].body.pos = feet;
    sim.units[0].body.vel = Vec3::ZERO;
    sim.units[0].body.yaw = yaw;
    sim.units[0].body.pitch = pitch;
    // Empty Mongoose: distance to mongoose_d_enter (-0.036, 0, 0.34) is ~0.95 > 0.90,
    // while mongoose_p_enter (-0.142, 0, 0.366) is ~0.85 < 0.90 but blocked by bit 9.
    assert_eq!(
        choose(&sim, 0, mi),
        None,
        "mongoose passenger seat must be blocked when no driver is present"
    );
    sim.units[1].team = 0;
    sim.mount_seat(1, mi, 0);
    let pass = choose(&sim, 0, mi).expect("mongoose passenger allowed once driver is present");
    assert_eq!(pass.seat, 1);
    assert_eq!(pass.boarding, None);

    // Machinegun turret: Tool-postprocessed max_velocity (100.0) allows walking entry, front cone rejects.
    let ti = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "machinegun_turret")
        .expect("valhalla machinegun turret");
    walk_approach(&mut sim, ti, Vec3::new(-0.90, 0.0, 0.0), Vec3::new(0.10, -0.03, 0.35), 18);
    sim.units[0].body.vel = Vec3::new(0.5, 0.0, 0.0);
    let turret = choose(&sim, 0, ti).expect("walking up to machinegun turret must succeed");
    assert_eq!(turret.seat, 0);
    assert_eq!(turret.boarding, None);
    sim.units[0].body.vel = Vec3::ZERO;
    walk_approach(&mut sim, ti, Vec3::new(0.95, 0.0, 0.0), Vec3::new(0.10, -0.03, 0.35), 18);
    assert_eq!(choose(&sim, 0, ti), None, "front of machinegun turret is outside cone");

    // World LOS occlusion between player COM and vehicle COM blocks entry.
    let wi = sim
        .vehicles
        .iter()
        .position(|v| sim.vehicle_defs[v.class].id == "warthog")
        .expect("valhalla warthog");
    walk_approach(&mut sim, wi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
    assert!(choose(&sim, 0, wi).is_some());
    let u_com = sim.units[0].body.pos + Vec3::UP * (sim.sandbox.biped.standing_height * 0.5);
    let v_com = sim.vehicles[wi].world(sim.vehicle_defs[sim.vehicles[wi].class].inertia.0);
    let mid = (u_com + v_com) * 0.5;
    let [vx, _, vz] = axes(sim.vehicles[wi].rot);
    let saved_world = std::mem::replace(
        &mut sim.world,
        CollisionMesh::new(vec![
            CollisionTri::new(
                mid - vx * 2.0 - vz * 2.0,
                mid + vx * 2.0 - vz * 2.0,
                mid + vx * 2.0 + vz * 2.0,
                0,
                TRI_FLAG_SOLID,
            ),
            CollisionTri::new(
                mid - vx * 2.0 - vz * 2.0,
                mid + vx * 2.0 + vz * 2.0,
                mid - vx * 2.0 + vz * 2.0,
                0,
                TRI_FLAG_SOLID,
            ),
        ]),
    );
    assert_eq!(choose(&sim, 0, wi), None, "wall between unit and vehicle COM must block entry");
    sim.world = saved_world;

    // Flipped vehicle and dead/riding player gates.
    let saved_rot = sim.vehicles[wi].rot;
    sim.vehicles[wi].rot.z = std::f32::consts::PI;
    assert_eq!(choose(&sim, 0, wi), None, "flipped vehicle must not enter");
    sim.vehicles[wi].rot = saved_rot;

    // Camera vs feet check: place standing camera inside driver_enter radius (1.25) and
    // 75 deg cone, angled slightly downward so crouching (dropping camera Z by 0.17) pushes
    // the camera outside 1.25 WU while feet remain fixed.
    let v = &sim.vehicles[wi];
    let em_local = sim.vehicle_defs[v.class].entry.seats[0].markers[0].pos;
    let em = v.world(em_local);
    let cam_stand = v.world(em_local + Vec3::new(0.0, 1.0, -0.68));
    let feet_pos = cam_stand - Vec3::UP * sim.sandbox.biped.standing_eye;
    let saved_world = std::mem::replace(&mut sim.world, CollisionMesh::empty());
    sim.units[0].body.pos = feet_pos;
    sim.units[0].body.crouch_frac = 0.0;
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), em);
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    let stand_ok = choose(&sim, 0, wi);
    sim.units[0].body.crouch_frac = 1.0;
    let (yc, pc) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), em);
    sim.units[0].body.yaw = yc;
    sim.units[0].body.pitch = pc;
    let crouch_blocked = choose(&sim, 0, wi);
    sim.world = saved_world;
    let _ = BTN_CROUCH;
    assert_eq!(stand_ok.map(|c| (c.seat, c.boarding)), Some((0, None)));
    assert_eq!(crouch_blocked, None, "crouching camera outside entry_radius must fail");
}

fn spawn_class(sim: &mut Simulation, id: &str) -> usize {
    let class = sim
        .vehicle_defs
        .iter()
        .position(|d| d.id == id)
        .unwrap_or_else(|| panic!("missing vehicle class {id}"));
    let def = &sim.vehicle_defs[class];
    let place = Placement {
        id: id.to_string(),
        position: Vec3::ZERO,
        rotation: Vec3::ZERO,
        scale: 1.0,
        respawn: 0,
        spawn_flags: 0,
        team: -1,
        fields: Vec::new(),
        extra: Default::default(),
    };
    let vi = sim.vehicles.len();
    sim.vehicles.push(Vehicle::new(sim.next_vehicle, class, &place, def, &sim.sandbox));
    sim.next_vehicle += 1;
    vi
}

#[test]
fn wrecked_warthog_missing_markers_banshee_and_scorpion_tank_boarding() {
    let mut sim = load_valhalla(1);
    sim.world = CollisionMesh::empty();

    // warthog_wrecked_turret: missing driver_enter/passenger_enter markers MUST NOT fall back to seat markers.
    let wwt = spawn_class(&mut sim, "warthog_wrecked_turret");
    sim.units[0].body.pos = Vec3::new(0.05, 0.70, 0.0);
    sim.units[0].body.vel = Vec3::ZERO;
    sim.units[0].body.crouch_frac = 0.0;
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(0.0, 0.2, 0.4));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    assert_eq!(
        choose(&sim, 0, wwt),
        None,
        "missing driver_enter marker must not fall back to seat marker"
    );
    // Turret on wrecked warthog still has warthog_g_enter markers.
    sim.units[0].body.pos = Vec3::new(-1.15, 0.0, 0.0);
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(-0.41, 0.0, 0.60));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    assert_eq!(
        choose(&sim, 0, wwt).map(|c| (c.seat, c.boarding)),
        Some((2, None)),
        "wrecked warthog turret remains enterable"
    );

    // Banshee: front approach cannot enter empty banshee, but hijacks hostile pilot.
    let bi = spawn_class(&mut sim, "banshee");
    sim.units[0].body.pos = Vec3::new(0.95, 0.0, 0.0);
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(-0.34, 0.0, 0.64));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    assert_eq!(choose(&sim, 0, bi), None, "cannot enter empty banshee from front");
    sim.units[1].team = 1;
    sim.mount_seat(1, bi, 0);
    assert_eq!(
        choose(&sim, 0, bi).map(|c| (c.seat, c.boarding)),
        Some((0, Some(0))),
        "hostile banshee front hijack selects banshee_b_d (index 0)"
    );
    sim.leave_seat(1);

    // Scorpion: player-invalid seats 1..=4 never selectable; hostile driver enables all 3 tank boarding seats.
    let si = spawn_class(&mut sim, "scorpion");
    sim.units[1].team = 1;
    sim.mount_seat(1, si, 0);

    // On right side next to open gunner seat (seat 5), Halo 3's unit_consider_nearby_seats
    // prefers the much closer empty gunner seat over boarding; once gunner is occupied or
    // approaching forward/aft of the gunner cone, right tank boarding (index 1) wins.
    sim.units[0].body.pos = Vec3::new(0.35, -1.40, 0.0);
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(0.35, -0.15, 0.60));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    assert_eq!(choose(&sim, 0, si).map(|c| (c.seat, c.boarding)), Some((5, None)));

    sim.mount_seat(2, si, 5);
    for (pos, look, expected_board) in [
        (Vec3::new(0.35, 1.40, 0.0), Vec3::new(0.35, 0.15, 0.60), 0usize), // scorpion_b_d_l
        (Vec3::new(0.35, -1.40, 0.0), Vec3::new(0.35, -0.15, 0.60), 1usize), // scorpion_b_d_r
        (Vec3::new(-1.85, 0.0, 0.0), Vec3::new(-1.20, 0.0, 0.46), 2usize), // scorpion_b_b
    ] {
        sim.units[0].body.pos = pos;
        let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), look);
        sim.units[0].body.yaw = y;
        sim.units[0].body.pitch = p;
        let got = choose(&sim, 0, si).expect("scorpion tank boarding");
        assert_eq!(got.seat, 0);
        assert_eq!(got.boarding, Some(expected_board));
    }

    // Choice ordering sanity: standing at scorpion_b_b entrance (-2.235) yields lower distance than stepping back (-2.85).
    sim.units[0].body.pos = Vec3::new(-2.25, 0.0, 0.0);
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(-1.20, 0.0, 0.46));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    let close = choose(&sim, 0, si).unwrap();
    sim.units[0].body.pos = Vec3::new(-2.85, 0.0, 0.0);
    let (y, p) = aim_at(sim.units[0].body.eye_pos(&sim.sandbox.biped), Vec3::new(-1.20, 0.0, 0.46));
    sim.units[0].body.yaw = y;
    sim.units[0].body.pitch = p;
    let far = choose(&sim, 0, si).unwrap();
    assert_eq!(close.boarding, Some(2));
    assert_eq!(far.boarding, Some(2));
    assert!(close.distance < far.distance, "closer choice should have lower distance");
    let _: Choice = close;
}

fn drive_input(sim:&mut Simulation,buttons:u32) {
    let u=&sim.units[0].body;
    sim.set_player_input(0.,0.,u.yaw,u.pitch,buttons,0,-1,-1);
    sim.step(DT);
}
fn until_motor(sim:&mut Simulation,state:Option<i32>) {
    for _ in 0..120{
        if sim.units[0].transit.map(|t|t.action)==state{return}
        drive_input(sim,0);
    }
    panic!("missing action {state:?}, current {:?}, ride {:?}",sim.units[0].transit,sim.units[0].ride)
}

#[test]
fn live_warthog_hijack_evicts_at_key_and_leaves_both_outside(){
    let mut sim=load_valhalla(1);
    let vi=sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="warthog").unwrap();
    sim.mount_seat(1,vi,0);
    walk_approach(&mut sim,vi,Vec3::new(0.05,1.35,0.),Vec3::new(0.05,0.25,0.45),24);
    assert_eq!(sim.entry_action(0).unwrap().1.boarding,Some(0));
    drive_input(&mut sim,h3_sim::game::BTN_PICKUP);
    assert_eq!(sim.units[0].transit.unwrap().action,84);
    assert_eq!(sim.vehicles[vi].occupants[0],Some(1));
    until_motor(&mut sim,Some(184));
    let t=sim.units[0].transit.unwrap();
    let key=sim.seat_clips.paths[t.path].key as u32;
    assert_eq!(key,27);
    for _ in 0..key{
        assert_eq!(sim.vehicles[vi].occupants[0],Some(1));
        assert!(sim.units[1].transit.is_none());
        drive_input(&mut sim,0);
    }
    assert_eq!(sim.units[1].transit.unwrap().action,185);
    assert_eq!(sim.units[1].transit.unwrap().start,t.start+key);
    until_motor(&mut sim,None);
    assert!(sim.units[1].ride.is_none()&&sim.units[0].ride.is_none());
    assert_eq!(sim.vehicles[vi].occupants[0],None);
    assert!(sim.units.iter().all(|u|u.body.pos.len().is_finite()));
}

#[test]
fn live_banshee_board_driver_transfer_and_interruptions(){
    let mut sim=load_valhalla(0);
    let vi=sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="banshee").unwrap();
    sim.mount_seat(1,vi,0);
    for pass in 0..2 {
        let v=&sim.vehicles[vi];
        let pos=v.world(Vec3::new(0.95,0.,0.));
        let b=&mut sim.units[0].body;
        b.pos=pos;
        b.prev_pos=pos;
        b.vel=v.velocity;
        let (yaw,pitch)=aim_at(b.eye_pos(&sim.sandbox.biped),v.world(Vec3::new(-0.34,0.,0.64)));
        b.yaw=yaw;
        b.pitch=pitch;
        let (_,choice)=sim.entry_action(0).expect("hostile front entry");
        assert_eq!(choice.boarding,Some(0));
        drive_input(&mut sim,h3_sim::game::BTN_PICKUP);
        assert_eq!(sim.units[0].transit.unwrap().board,Some(0));
        until_motor(&mut sim,Some(184));
        if pass==0{
            sim.leave_seat(0);
            assert_eq!(sim.vehicles[vi].occupants[0],Some(1),"an interrupted attacker cannot clear the driver slot");
            drive_input(&mut sim,0);
            continue
        }
        let t=sim.units[0].transit.unwrap();
        let length=sim.seat_clips.paths[t.path].roots.len();
        assert_eq!(length,55);
        let mut saw_eject=false;
        for _ in 1..length{
            assert_ne!(sim.vehicles[vi].occupants[0],Some(0));
            drive_input(&mut sim,0);
            saw_eject|=sim.units[1].transit.is_some_and(|t|t.action==185);
        }
        assert!(saw_eject);
        assert_eq!(sim.vehicles[vi].occupants[0],Some(0));
        assert!(sim.units[1].ride.is_none());
        assert!(sim.units[0].transit.is_none(),"skip second entrance after driver transfer");
        assert_eq!(sim.seat_of(0),Some((vi,0)));
    }
}

#[test]
fn live_wraith_latch_melee_and_plant_use_keyframes(){
    let mut sim=load_valhalla(1);
    let vi=sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="wraith").unwrap();
    sim.mount_seat(1,vi,0);
    walk_approach(&mut sim,vi,Vec3::new(0.45,1.85,0.),Vec3::new(-0.24,0.,0.50),24);
    drive_input(&mut sim,h3_sim::game::BTN_PICKUP);
    until_motor(&mut sim,Some(12));
    let hp=sim.vehicles[vi].health;
    drive_input(&mut sim,h3_sim::physics::BTN_MELEE);
    let melee=sim.units[0].transit.unwrap();
    assert_eq!(melee.action,10);
    let events = |sim:&Simulation, key:&str| sim.audio_events.iter().filter(|e|
        e.source_id==Some(0) && e.pos.is_none() && e.key==key
    ).count();
    assert_eq!(events(&sim,"mc_wraith_melee_new"),1);
    assert_eq!(sim.seat_clips.paths[melee.path].key,6);
    assert_eq!(events(&sim,"cov_damage_small"),0);
    assert_eq!(events(&sim,"mc_board_hit"),0);
    for _ in 0..sim.seat_clips.paths[melee.path].key {
        assert_eq!(sim.vehicles[vi].health,hp);
        drive_input(&mut sim,0)
    }
    // The sound and effect references both fire at 6. Neither masks the other.
    assert_eq!(events(&sim,"cov_damage_small"),1);
    assert_eq!(events(&sim,"mc_board_hit"),1);
    let after=sim.vehicles[vi].health;
    assert!(after<hp&&after>0.,"boarded melee {hp} -> {after}");
    until_motor(&mut sim,Some(12));
    assert_eq!(sim.vehicles[vi].health,after,"exactly one impact");
    assert_eq!(events(&sim,"cov_damage_small"),1);
    assert_eq!(events(&sim,"mc_board_hit"),1);
    assert_eq!(events(&sim,"mc_wraith_melee_new"),1);
    let gi=sim.units[0].active_grenade;
    let before=sim.units[0].grenades[gi];
    assert!(before>0);
    drive_input(&mut sim,h3_sim::physics::BTN_GRENADE);
    let plant=sim.units[0].transit.unwrap();
    assert_eq!(plant.action,34);
    assert_eq!(events(&sim,"mc_wraith_b_l_throw_grenade"),1);
    for _ in 0..sim.seat_clips.paths[plant.path].key{
        assert_eq!(sim.units[0].grenades[gi],before);
        drive_input(&mut sim,0);
    }
    assert_eq!(sim.units[0].grenades[gi],before-1);
    let v=&sim.vehicles[vi];
    let marker=sim.vehicle_defs[v.class].seating.get(0,plant.board).unwrap().grenade.unwrap();
    let p=sim.projectiles.iter().find(|p|p.attached_vehicle()==Some(v.handle)).expect("planted at keyframe");
    assert!(p.pos.dist(v.world(marker))<1e-5);
    until_motor(&mut sim,None);
    assert!(sim.units[0].ride.is_none());
    assert_eq!(sim.units[0].grenades[gi],before-1);
}

#[test]
fn nearby_vehicle_prompts_use_game_interaction_order_and_aim_score(){
    let mut sim=load_valhalla(1);
    sim.world=CollisionMesh::empty();
    sim.vehicles.clear();
    // Two legitimate driver actions. The closer door should lose when the
    // player looks directly at the other hull at under one world unit.
    let a=spawn_class(&mut sim,"warthog");
    let b=spawn_class(&mut sim,"warthog");
    sim.vehicles[a].pos=Vec3::new(-0.17,0.10,0.0);
    sim.vehicles[b].pos=Vec3::new(0.24,0.0,0.0);
    let body=&mut sim.units[0].body;
    body.pos=Vec3::new(0.05,0.78,0.);
    body.vel=Vec3::ZERO;
    body.crouch_frac=0.;
    let eye=body.eye_pos(&sim.sandbox.biped);
    for vi in [a,b]{
        let v=&sim.vehicles[vi];
        let center=v.world(sim.vehicle_defs[v.class].entry.centers[0]);
        let (yaw,pitch)=aim_at(eye,center);
        sim.units[0].body.yaw=yaw;
        sim.units[0].body.pitch=pitch;
        let first=choose(&sim,0,a).expect("left candidate");
        let second=choose(&sim,0,b).expect("right candidate");
        assert_eq!((first.seat,second.seat),(0,0));
        assert_eq!((first.interaction,second.interaction),(5,5));
        assert!(first.distance<second.distance,"door distances {first:?} {second:?}");
        assert_eq!(sim.entry_action(0).unwrap().0,vi,"closest aimed hull");
        sim.vehicles.swap(a,b);
        assert_eq!(sim.entry_action(0).unwrap().0,1-vi,"independent of query order");
        sim.vehicles.swap(a,b);
    }
    // Higher type takes precedence over the much better score of an open door.
    sim.mount_seat(1,a,0);
    assert_eq!(choose(&sim,0,a).unwrap().interaction,8);
    assert_eq!(sim.entry_action(0).unwrap().0,a);
    sim.vehicles.swap(a,b);
    assert_eq!(sim.entry_action(0).unwrap().0,b);
}

#[test]
fn pilot_resets_both_angles_and_passenger_keeps_their_look(){
    let mut sim=load_valhalla(1);
    let vi=spawn_class(&mut sim,"warthog");
    let r=Vec3::new(-0.75,0.22,-0.18);
    sim.vehicles[vi].rot=r;
    for ui in 0..2{
        sim.units[ui].body.yaw=1.2;
        sim.units[ui].body.pitch=-0.67;
        sim.mount_seat(ui,vi,ui);
    }
    let u=&sim.units[0];
    assert!((u.body.forward_dir()-axes(r)[0]).len() < 1e-5);
    assert!((sim.human_input.pitch-r.y).abs()<1e-5);
    assert_eq!((u.body.prev_yaw,u.body.prev_pitch),(u.body.yaw,u.body.pitch));
    assert_eq!((sim.units[1].body.yaw,sim.units[1].body.pitch),(1.2,-0.67));
}

#[test]
fn remote_animation_cues_follow_the_rider_and_fire_only_on_their_frame() {
    let mut sim = load_valhalla(1);
    let vi = sim.vehicles.iter().position(|v|sim.vehicle_defs[v.class].id=="warthog").unwrap();
    walk_approach(&mut sim, vi, Vec3::new(0.05, 1.35, 0.0), Vec3::new(0.05, 0.25, 0.45), 24);
    sim.units.swap(0,1);
    assert_eq!(sim.entry_action(1).unwrap().1.seat,0);
    for key in ["warthog_d_enter","warthog_d_exit"] {
        sim.audio_events.clear();
        sim.units[1].input.buttons = h3_sim::game::BTN_PICKUP;
        sim.units[1].input.prev_buttons = 0;
        drive_input(&mut sim,0);
        sim.units[1].input.buttons = 0;
        let t = sim.units[1].transit.unwrap();
        let n = sim.seat_clips.paths[t.path].roots.len();
        for frame in 0..=n {
            let cues = sim.audio_events.iter().filter(|e|e.key==key).collect::<Vec<_>>();
            assert_eq!(cues.len(),usize::from(frame>=1),"{key} frame {frame}");
            if let Some(e) = cues.first() {
                assert_eq!(e.source_id,Some(2));
                let [x,y,z]=e.pos.expect("remote animation needs world panning");
                assert!(Vec3::new(x,y,z).dist(sim.vehicles[vi].pos)<2.);
            }
            drive_input(&mut sim,0);
        }
    }
}

#[test]
fn emp_disables_vehicle_driver_and_weapons_for_authored_duration() {
    let mut sim = load_valhalla(0);
    let vi = sim.vehicles.iter().position(|v| sim.vehicle_defs[v.class].id == "warthog").unwrap();
    let emp_s = sim.vehicle_defs[sim.vehicles[vi].class].emp_stun_time;
    assert!((emp_s - 4.0).abs() < 1e-4, "Warthog H3EK emp_stun_time must be 4.0s, got {emp_s}");

    // Turrets and Behemoth must be EMP-immune (0.0s in H3EK tags).
    for id in ["behemoth", "machinegun_turret", "plasma_cannon"] {
        if let Some(d) = sim.vehicle_defs.iter().find(|d| d.id == id) {
            assert_eq!(d.emp_stun_time, 0.0, "{id} must have emp_stun_time == 0.0");
        }
    }

    // Mount driver + gunner and confirm EMP disables seat power and turret fire for 120 ticks.
    sim.mount_seat(0, vi, 0);
    for _ in 0..30 {
        sim.set_player_input(0.0, 0.0, sim.units[0].body.yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert!(
        sim.vehicles[vi].seat_motion.driver_seat_power() > 0.5,
        "occupied Warthog seat power should ramp up before EMP"
    );

    sim.vehicles[vi].emp_ticks = 120;
    for _ in 0..30 {
        sim.set_player_input(1.0, 0.0, sim.units[0].body.yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert_eq!(sim.vehicles[vi].emp_ticks, 90, "emp_ticks must decrement 1 per tick");
    assert!(
        sim.vehicles[vi].seat_motion.driver_seat_power() < 0.05,
        "EMP-stunned Warthog must drop seat power (units.cpp:1579), got {}",
        sim.vehicles[vi].seat_motion.driver_seat_power()
    );

    // Mounted gunner turret cannot fire while EMP-stunned.
    sim.mount_seat(0, vi, 2);
    let shots_before = sim.vehicles[vi].shot;
    for _ in 0..10 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, h3_sim::physics::BTN_FIRE_PRIMARY, 0, -1, -1);
        sim.step(DT);
    }
    assert_eq!(sim.vehicles[vi].shot, shots_before, "EMP-stunned turret must not fire");

    // Drain remaining EMP ticks and verify seat power & turret fire resume.
    for _ in 0..80 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert_eq!(sim.vehicles[vi].emp_ticks, 0);
    for _ in 0..15 {
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, h3_sim::physics::BTN_FIRE_PRIMARY, 0, -1, -1);
        sim.step(DT);
    }
    assert!(sim.vehicles[vi].shot > shots_before, "turret must resume firing after EMP expires");
}
