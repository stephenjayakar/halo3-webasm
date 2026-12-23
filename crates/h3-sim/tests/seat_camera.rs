use h3_sim::{
    bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID},
    clock::DT,
    data::Placement,
    frame::HEADER,
    game::Simulation,
    math::Vec3,
    physics::{BTN_CROUCH, BTN_SWITCH_WEAPON},
    seat_camera::*,
    source,
    vehicles::Vehicle,
    weapons::WeaponInstance,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct SandboxSeat {
    #[allow(dead_code)]
    label: String,
    flags: u32,
    anchor: [f32; 3],
    camera: Vec<[f32; 6]>,
    acceleration: Option<[f32; 19]>,
}
#[derive(Deserialize)]
struct SandboxVehicle {
    id: String,
    inertia: serde_json::Value,
    seats: Vec<SandboxSeat>,
}
impl SandboxVehicle {
    fn com(&self) -> [f32; 3] {
        let arr = self.inertia[0].as_array().unwrap();
        [arr[0].as_f64().unwrap() as f32, arr[1].as_f64().unwrap() as f32, arr[2].as_f64().unwrap() as f32]
    }
}
#[derive(Deserialize)]
struct SandboxClips {
    transition: [f32; 2],
}
#[derive(Deserialize)]
struct SandboxFile {
    vehicle_defs: Vec<SandboxVehicle>,
    seat_clips: SandboxClips,
    biped_camera: Track,
}

fn load_map_sim(prefix: &str) -> Simulation {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let read = |name: &str| std::fs::read(dir.join(name)).expect("build local assets first");
    let mut sim = Simulation::from_packs(
        &read(&format!("{prefix}_collision.bin")),
        &read(&format!("{prefix}_meta.json")),
        &read("sandbox_data.json"),
        &read("models_manifest.json"),
        1,
        0,
        117,
    )
    .expect("load map simulation");
    for b in &mut sim.brains {
        *b = None;
    }
    sim
}

fn spawn_vehicle_class(sim: &mut Simulation, id: &str, pos: Vec3, rot: Vec3) -> usize {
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

fn load_sandbox() -> SandboxFile {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../web/assets/sandbox_data.json");
    let txt = std::fs::read_to_string(&path).expect("web/assets/sandbox_data.json missing");
    serde_json::from_str(&txt).expect("parse sandbox_data.json")
}

fn find_vehicle<'a>(sb: &'a SandboxFile, id: &str) -> &'a SandboxVehicle {
    sb.vehicle_defs.iter().find(|v| v.id == id).unwrap_or_else(|| panic!("missing {id}"))
}

/// Independent reference implementation of Halo 3's quintic Hermite step
/// from source/camera/observer.cpp (`observer_update_polynomial` +
/// `observer_update_accelerations` + `observer_update_velocities` +
/// `observer_update_interpolation`) for a single 1D parameter from rest.
fn ref_quintic_1d_sequence(
    start: f32,
    target: f32,
    target_vel: f32,
    total_time: f32,
    dt: f32,
    steps: usize,
    has_vel_adjust: bool,
) -> Vec<f32> {
    let mut x = start;
    let mut v = 0.0f32;
    let mut a = 0.0f32;
    let mut timer = total_time;
    let mut out = Vec::with_capacity(steps);
    for _ in 0..steps {
        let disp = target - x;
        let (ca, cb, cc, cd, ce, cf) = if timer > dt {
            let t1 = 1.0f32 / timer;
            let t2 = t1 * t1;
            let t3 = t2 * t1;
            let t4 = t3 * t1;
            let t5 = t4 * t1;
            let mut ca = disp * t5 * -6.0 + v * t4 * -3.0 + a * t3 * 0.5;
            let mut cb = disp * t4 * 15.0 + v * t3 * 7.0 + a * t2 * -1.0;
            let mut cc = disp * t3 * -10.0 + v * t2 * -4.0 + a * t1 * 0.5;
            let cd = 0.0;
            let mut ce = 0.0;
            let cf = disp;
            if has_vel_adjust {
                ca -= target_vel * t4 * 3.0;
                cb += target_vel * t3 * 8.0;
                cc -= target_vel * t2 * 6.0;
                ce += target_vel;
            }
            (ca, cb, cc, cd, ce, cf)
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        };
        let t = timer - dt;
        if t > 0.0 {
            let t2 = t * t;
            let t3 = t2 * t;
            let t4 = t3 * t;
            let t5 = t4 * t;
            a = 20.0 * ca * t3 + 12.0 * cb * t2 + 6.0 * cc * t + 2.0 * cd;
            v = 5.0 * ca * t4 + 4.0 * cb * t3 + 3.0 * cc * t2 + 2.0 * cd * t + ce;
            let delta = ca * t5 + cb * t4 + cc * t3 + cd * t2 + ce * t + cf;
            x += delta;
        } else {
            a = 0.0;
            v = -(disp / dt);
            x = target;
        }
        timer = (timer - dt).max(0.0);
        out.push(x);
    }
    out
}

#[test]
fn desired_perspective_matches_game_director() {
    // On foot, ordinary weapon -> 1P
    assert_eq!(desired_perspective(false, 0, 0, false), (PERSPECTIVE_FIRST_PERSON, SEAT_STATE_NONE));
    // On foot, 3P support weapon -> 3P
    assert_eq!(desired_perspective(false, 0, 0, true), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_THIRD_PERSON_WEAPON));
    // Warthog driver (0x40014: bit 4 set, bit 6 clear) -> always 3P
    assert_eq!(desired_perspective(true, 0x40014, 84, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_SEATED));
    assert_eq!(desired_perspective(true, 0x40014, 0, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_SEATED));
    assert_eq!(desired_perspective(true, 0x40014, 85, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_SEATED));
    // Warthog passenger (0x1070: bit 4 & bit 6 set) -> 3P enter/seated/exit/detach
    assert_eq!(desired_perspective(true, 0x1070, 84, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_ENTERING));
    assert_eq!(desired_perspective(true, 0x1070, 661, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_ENTERING));
    assert_eq!(desired_perspective(true, 0x1070, 0, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_SEATED));
    assert_eq!(desired_perspective(true, 0x1070, 85, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_EXITING));
    assert_eq!(desired_perspective(true, 0x1070, 1190, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_EXITING));
    // Special 1P seat (bit 6 set, bit 4 clear): 3P during enter/exit, 1P when seated!
    assert_eq!(desired_perspective(true, 1 << 6, 84, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_ENTERING));
    assert_eq!(desired_perspective(true, 1 << 6, 663, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_ENTERING));
    assert_eq!(desired_perspective(true, 1 << 6, 0, false), (PERSPECTIVE_FIRST_PERSON, SEAT_STATE_SEATED));
    assert_eq!(desired_perspective(true, 1 << 6, 85, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_EXITING));
    assert_eq!(desired_perspective(true, 1 << 6, 1190, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_EXITING));
    // Ordinary 1P seat (neither bit 4 nor bit 6): 1P always unless 3P weapon
    assert_eq!(desired_perspective(true, 0, 84, false), (PERSPECTIVE_FIRST_PERSON, SEAT_STATE_SEATED));
    assert_eq!(desired_perspective(true, 0, 0, true), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_THIRD_PERSON_WEAPON));
    // Boarding seat (0x2810): bit 4 set -> 3P
    assert_eq!(desired_perspective(true, 0x2810, 184, false), (PERSPECTIVE_THIRD_PERSON, SEAT_STATE_SEATED));
}

#[test]
fn entry_dismount_trajectories_all_rates_match_source() {
    let sb = load_sandbox();
    let warthog = find_vehicle(&sb, "warthog");
    let driver = &warthog.seats[0];
    let enter_t = sb.seat_clips.transition[0];
    let exit_t = sb.seat_clips.transition[1];
    assert!((enter_t - 0.55).abs() < 1e-5);
    assert!((exit_t - 0.50).abs() < 1e-5);

    let mut mid_distances = Vec::new();
    let mut mid_positions = Vec::new();

    for &hz in &[30u32, 60, 120, 144] {
        let dt = 1.0f32 / hz as f32;
        let mut cam = SeatCameraState::new();
        let mut inp = SeatCameraInput {
            dt,
            refresh_rate: hz,
            frame_interpolation: u32::from(hz > 30),
            enter_transition_time: enter_t,
            exit_transition_time: exit_t,
            crosshair_y: -0.08,
            unit_id: 1,
            unit_pos: [0.0, 2.0, 0.0],
            unit_eye: [0.0, 2.0, 0.62],
            unit_center_of_mass: [0.0, 2.0, 0.35],
            look_yaw: 0.0,
            look_pitch: 0.0,
            zoom_level: 0,
            zoom_magnification: 2.0, // zoomed BR before entering vehicle!
            ..SeatCameraInput::default()
        };

        // Warm up on foot in 1P (3 frames).
        let mut fp_steady = SeatCameraOutput::default();
        for f in 0..3 {
            inp.sim_tick = f;
            fp_steady = cam.step(&inp, &[], None, None);
            assert_eq!(fp_steady.camera_mode, CAMERA_MODE_FIRST_PERSON);
            assert_eq!(fp_steady.effective_perspective, PERSPECTIVE_FIRST_PERSON);
        }
        assert!((fp_steady.focus_distance).abs() < 1e-5);
        assert!((fp_steady.horizontal_fov - DEFAULT_FOV_RAD / 2.0).abs() < 1e-4);
        assert!((fp_steady.view_offset_vertical - (-0.08)).abs() < 1e-5);
        assert!(fp_steady.pos().dist(Vec3::new(0.0, 2.0, 0.62)) < 1e-4);

        // Enter Warthog driver seat with 60-degree face_driver yaw snap!
        inp.vehicle_id = 10;
        inp.seat_index = 0;
        inp.seat_flags = driver.flags;
        inp.animation_state = 84; // ENTER
        inp.zoom_level = -1;
        inp.zoom_magnification = 1.0;
        inp.look_yaw = 1.0471976; // +60 deg
        inp.vehicle_anchor = driver.anchor;
        inp.vehicle_center_of_mass = warthog.com();

        // Measure exact steady-state target first via a fresh mounted camera.
        let mut target_cam = SeatCameraState::new();
        let target_out = target_cam.step(&inp, &driver.camera, None, None);
        assert!(target_out.focus_distance > 1.5, "warthog driver follow distance > 1.5 WU");

        let steps = (0.75 * hz as f32).ceil() as usize;
        let ref_dist = ref_quintic_1d_sequence(
            0.0,
            target_out.focus_distance,
            0.0,
            (enter_t - dt).max(0.5),
            dt,
            steps,
            false,
        );

        let mut entry_frames = Vec::with_capacity(steps);
        for s in 0..steps {
            inp.sim_tick = 3 + ((s as f32 * dt * 30.0) as i32);
            let out = cam.step(&inp, &driver.camera, None, None);
            assert_eq!(out.camera_mode, CAMERA_MODE_FOLLOWING);
            assert_eq!(out.effective_perspective, PERSPECTIVE_THIRD_PERSON);
            assert!(out.position.iter().all(|v| v.is_finite()));
            // Exact bit-accurate parity with Halo 3's observer quintic distance curve!
            assert!(
                (out.focus_distance - ref_dist[s]).abs() < 1e-4,
                "hz={hz} step={s}: got dist={} ref={}",
                out.focus_distance,
                ref_dist[s]
            );
            entry_frames.push(out);
        }

        // Entry MUST follow Halo 3's exact quintic S-curve (6u^5 - 15u^4 + 10u^3),
        // strictly slower than linear lerp in the first half and faster in the second.
        let total_t = (enter_t - dt).max(0.5);
        let q_idx = (0.25 * total_t * hz as f32).floor() as usize;
        let u = ((q_idx + 1) as f32 * dt) / total_t;
        let expected_quintic = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
        let frac_q = entry_frames[q_idx].focus_distance / target_out.focus_distance;
        assert!(
            (frac_q - expected_quintic).abs() < 1e-4 && frac_q < u - 0.05,
            "hz={hz}: expected quintic {expected_quintic} (< linear {u}), got {frac_q}"
        );

        // Sample at normalized midpoint u = 0.5 (elapsed = 0.5 * total_t) for cross-rate check.
        let mid_idx = ((0.5 * total_t * hz as f32).round() as usize).saturating_sub(1);
        mid_distances.push((hz, entry_frames[mid_idx].focus_distance));
        mid_positions.push((hz, entry_frames[mid_idx].pos()));

        // After 0.75s, entry must have fully settled (position, distance, FOV, view_offset, facing).
        let settled = entry_frames.last().unwrap();
        assert!(!settled.is_transitioning(), "hz={hz}: entry should finish by 0.75s");
        assert!(settled.pos().dist(target_out.pos()) < 1e-3, "hz={hz}: settled pos mismatch");
        assert!((settled.horizontal_fov - DEFAULT_FOV_RAD).abs() < 1e-4, "hz={hz}: FOV should restore to 70 deg");
        assert!(settled.view_offset_vertical.abs() < 1e-5, "hz={hz}: 3P view_offset should reach 0");
        assert!(settled.motion_fwd().dot(target_out.motion_fwd()) > 0.9999, "hz={hz}: facing should converge");

        // Play EXIT animation while still mounted: camera MUST stay 3P (no premature lerp!).
        inp.animation_state = 85; // EXIT
        for s in 0..10 {
            inp.sim_tick = 100 + s;
            let out = cam.step(&inp, &driver.camera, None, None);
            assert_eq!(out.camera_mode, CAMERA_MODE_FOLLOWING);
            assert_eq!(out.effective_perspective, PERSPECTIVE_THIRD_PERSON);
            assert!(out.pos().dist(target_out.pos()) < 1e-3, "hz={hz}: premature camera shift during EXIT");
        }

        // Now detach (finish_dismount -> leave_seat): vehicle_id = -1.
        inp.vehicle_id = -1;
        inp.seat_index = -1;
        inp.seat_flags = 0;
        inp.animation_state = 0;
        inp.unit_pos = [3.0, -1.5, 0.0];
        inp.unit_eye = [3.0, -1.5, 0.62];
        inp.unit_center_of_mass = [3.0, -1.5, 0.35];

        let mut saw_3p_pullback = false;
        let mut snap_time: Option<f32> = None;
        let mut prev_dist = settled.focus_distance;
        for s in 0..steps {
            let t = (s + 1) as f32 * dt;
            inp.sim_tick = 120 + ((t * 30.0) as i32);
            let out = cam.step(&inp, &[], None, None);
            assert_eq!(out.camera_mode, CAMERA_MODE_FIRST_PERSON);
            if snap_time.is_none() {
                if out.post_step_perspective == PERSPECTIVE_THIRD_PERSON {
                    saw_3p_pullback = true;
                    assert!(out.focus_distance <= prev_dist + 1e-4, "hz={hz}: dismount distance should decrease");
                    assert!(out.focus_distance > 0.0, "hz={hz}: pullback must still be outside eye");
                    prev_dist = out.focus_distance;
                } else {
                    // Exact blend < 0.2f snap! Must occur near t ≈ 0.30s (0.50 - 0.20).
                    snap_time = Some(t);
                    assert!(
                        (t - 0.30).abs() <= dt + 0.035,
                        "hz={hz}: FP snap at t={t}s, expected ~0.30s"
                    );
                    assert_eq!(out.focus_distance, 0.0, "hz={hz}: parameter_timers[3] must snap distance to 0");
                    assert_eq!(out.parameter_timers[0], 0.0, "hz={hz}: parameter_timers[0] must snap to 0");
                    assert_eq!(out.parameter_timers[3], 0.0, "hz={hz}: parameter_timers[3] must snap to 0");
                    assert!(
                        out.parameter_timers[1] > 0.0,
                        "hz={hz}: parameter_timers[1] (focus_offset) continues smooth ~0.2s decay"
                    );
                    assert!(
                        Vec3::new(cam.focus_point[0], cam.focus_point[1], cam.focus_point[2])
                            .dist(Vec3::new(3.0, -1.5, 0.62))
                            < 1e-4,
                        "hz={hz}: parameter_timers[0] must snap focus_point to eye"
                    );
                }
            }
        }
        assert!(saw_3p_pullback, "hz={hz}: must stay effective 3P while blend >= 0.2");
        assert!(snap_time.is_some(), "hz={hz}: must snap to 1P when blend < 0.2");

        // After 0.75s post-dismount, completely settled in 1P with lowered crosshair restored!
        let final_fp = cam.step(&inp, &[], None, None);
        assert_eq!(final_fp.effective_perspective, PERSPECTIVE_FIRST_PERSON);
        assert!(!final_fp.is_transitioning());
        assert!((final_fp.view_offset_vertical - (-0.08)).abs() < 1e-5);
        assert!(final_fp.pos().dist(Vec3::new(3.0, -1.5, 0.62)) < 1e-4);
    }

    // Cross-rate consistency: midpoint focus_distance across 30/60/120/144 Hz must agree closely!
    let (_, d60) = mid_distances[1];
    for &(hz, d) in &mid_distances {
        assert!(
            (d - d60).abs() < 0.12,
            "cross-rate divergence at {hz}Hz: mid_dist={d} vs 60Hz={d60}"
        );
    }
    let (_, p60) = mid_positions[1];
    for &(hz, p) in &mid_positions {
        assert!(
            p.dist(p60) < 0.25,
            "cross-rate position divergence at {hz}Hz: dist={}",
            p.dist(p60)
        );
    }
}

#[test]
fn moving_vehicle_entry_and_acceleration_offset_all_rates() {
    let sb = load_sandbox();
    let ghost = find_vehicle(&sb, "ghost");
    let seat = &ghost.seats[0];
    let vel = [12.0f32, 0.0, 0.0];

    for &hz in &[30u32, 60, 120, 144] {
        let dt = 1.0f32 / hz as f32;
        let mut cam = SeatCameraState::new();
        let mut inp = SeatCameraInput {
            dt,
            refresh_rate: hz,
            frame_interpolation: u32::from(hz > 30),
            unit_id: 7,
            unit_pos: [0.0, 0.0, 0.0],
            unit_eye: [0.0, 0.0, 0.62],
            unit_center_of_mass: [0.0, 0.0, 0.35],
            ..SeatCameraInput::default()
        };
        // Establish 1P baseline.
        cam.step(&inp, &[], None, None);

        // Board moving Ghost at 12 WU/s!
        inp.vehicle_id = 42;
        inp.seat_index = 0;
        inp.seat_flags = seat.flags;
        inp.animation_state = 84;
        inp.vehicle_velocity = vel;

        let steps = (0.8 * hz as f32).ceil() as usize;
        let mut prev_pos = Vec3::new(0.0, 0.0, 0.62);
        let mut max_step_jump = 0.0f32;
        let mut last = SeatCameraOutput::default();
        for s in 0..steps {
            let t = (s + 1) as f32 * dt;
            let vx = vel[0] * t;
            inp.sim_tick = (t * 30.0) as i32;
            inp.leftover_ticks = (t * 30.0).fract();
            inp.vehicle_anchor = [vx + seat.anchor[0], seat.anchor[1], seat.anchor[2]];
            inp.vehicle_center_of_mass = [vx + ghost.com()[0], ghost.com()[1], ghost.com()[2]];
            last = cam.step(&inp, &seat.camera, seat.acceleration.as_ref(), None);
            assert!(last.position.iter().all(|v| v.is_finite()));
            let step_d = last.pos().dist(prev_pos);
            if s > 0 {
                max_step_jump = max_step_jump.max(step_d);
            }
            prev_pos = last.pos();
        }
        assert!(!last.is_transitioning(), "hz={hz}: moving entry should finish");
        // Verify camera caught up to moving vehicle (around x ≈ 12 * 0.8 - follow_dist).
        let expected_x = vel[0] * (steps as f32 * dt) + ghost.com()[0] - last.focus_distance;
        assert!(
            (last.position[0] - expected_x).abs() < 0.75,
            "hz={hz}: moving entry lag x={} expected~={}",
            last.position[0],
            expected_x
        );
        // Smoothness: no single-frame spike > 3 * (vel * dt + 0.5).
        assert!(
            max_step_jump < (vel[0] + 15.0) * dt + 0.15,
            "hz={hz}: single-frame jump {max_step_jump} too large"
        );
    }
}

#[test]
fn seat_swap_and_boarding_takeover_trigger_half_second_transitions() {
    let sb = load_sandbox();
    let warthog = find_vehicle(&sb, "warthog");

    for &hz in &[30u32, 60, 120, 144] {
        let dt = 1.0f32 / hz as f32;
        let mut cam = SeatCameraState::new();

        // Start seated in boarding seat (index 20, flags 0x1810, distinct from ride seat 0).
        let mut inp = SeatCameraInput {
            dt,
            refresh_rate: hz,
            frame_interpolation: u32::from(hz > 30),
            unit_id: 2,
            vehicle_id: 99,
            seat_index: 20,
            seat_flags: 0x1810,
            animation_state: 184, // BOARD
            vehicle_anchor: [-1.0, 0.8, 0.5],
            vehicle_center_of_mass: warthog.com(),
            ..SeatCameraInput::default()
        };
        let b0 = cam.step(&inp, &warthog.seats[0].camera, None, None);
        assert!(!b0.is_transitioning(), "hz={hz}: frame 0 fresh cut should not transition");

        // Takeover (TRANSFER) -> driver seat 0 with 45 deg yaw snap!
        inp.seat_index = 0;
        inp.seat_flags = warthog.seats[0].flags;
        inp.animation_state = 0;
        inp.look_yaw = 0.7853982;
        inp.vehicle_anchor = warthog.seats[0].anchor;
        let t0 = cam.step(&inp, &warthog.seats[0].camera, None, None);
        assert!(t0.is_transitioning(), "hz={hz}: takeover must trigger 0.5s transition");
        assert!(
            (t0.parameter_timers[0] - (0.5 - dt)).abs() < 1e-4,
            "hz={hz}: takeover timer got {} expected {}",
            t0.parameter_timers[0],
            0.5 - dt
        );

        // Settle takeover.
        for _ in 0..((0.6 * hz as f32).ceil() as usize) {
            cam.step(&inp, &warthog.seats[0].camera, None, None);
        }
        let settled_d = cam.step(&inp, &warthog.seats[0].camera, None, None);
        assert!(!settled_d.is_transitioning());

        // Seat swap: driver (0) -> passenger (1) -> gunner (2) mid-transition!
        inp.seat_index = 1;
        inp.seat_flags = warthog.seats[1].flags;
        inp.vehicle_anchor = warthog.seats[1].anchor;
        let s1 = cam.step(&inp, &warthog.seats[1].camera, None, None);
        assert!(s1.is_transitioning(), "hz={hz}: driver->passenger swap must transition");
        assert!((s1.parameter_timers[0] - (0.5 - dt)).abs() < 1e-4);

        // Advance 0.15s into driver->passenger swap, then interrupt with passenger->gunner (2)!
        let interrupt_steps = (0.15 * hz as f32).round() as usize;
        let mut before_interrupt = s1;
        for _ in 0..interrupt_steps {
            before_interrupt = cam.step(&inp, &warthog.seats[1].camera, None, None);
        }
        inp.seat_index = 2;
        inp.seat_flags = warthog.seats[2].flags;
        inp.vehicle_anchor = warthog.seats[2].anchor;
        let after_interrupt = cam.step(&inp, &warthog.seats[2].camera, None, None);
        assert!(after_interrupt.is_transitioning());
        // Timer refreshed to 0.5 - dt (since 0.5 > remaining ~0.35), and C2 continuous!
        assert!((after_interrupt.parameter_timers[0] - (0.5 - dt)).abs() < 1e-4);
        assert!(
            after_interrupt.pos().dist(before_interrupt.pos()) < 0.25,
            "hz={hz}: seat-swap interruption jumped by {}",
            after_interrupt.pos().dist(before_interrupt.pos())
        );

        // Settle into gunner seat.
        for _ in 0..((0.6 * hz as f32).ceil() as usize) {
            cam.step(&inp, &warthog.seats[2].camera, None, None);
        }
        let settled_g = cam.step(&inp, &warthog.seats[2].camera, None, None);
        assert!(!settled_g.is_transitioning());
    }
}

#[test]
fn banshee_and_hornet_bank_keep_horizon_level_while_climb_and_leap_tilt_and_unroll() {
    let sb = load_sandbox();
    let banshee = find_vehicle(&sb, "banshee");
    let hornet = find_vehicle(&sb, "hornet");
    let ghost = find_vehicle(&sb, "ghost");
    let roll = std::f32::consts::FRAC_PI_4; // 45 deg bank

    // 1. Flight controllers (Banshee alien_fighter=4, Hornet vtol=7) run
    //    _motor_program_vehicle (10), NOT climb (7) or leap (8), so
    //    mover_has_variable_camera_up returns false and camera up stays level Z!
    for (name, veh, vtype) in [("banshee", banshee, 4), ("hornet", hornet, 7)] {
        let seat = &veh.seats[0];
        let mut cam = SeatCameraState::new();
        let inp = SeatCameraInput {
            dt: 1.0 / 60.0,
            refresh_rate: 60,
            unit_id: 5,
            vehicle_id: 77,
            seat_index: 0,
            seat_flags: seat.flags,
            vehicle_anchor: seat.anchor,
            vehicle_center_of_mass: veh.com(),
            unit_motor_program: MOTOR_PROGRAM_BIPED_VEHICLE,
            vehicle_forward: [1.0, 0.0, 0.0],
            vehicle_up: [0.0, roll.sin(), roll.cos()],
            vehicle_motor_program: MOTOR_PROGRAM_VEHICLE,
            vehicle_type: vtype,
            ..SeatCameraInput::default()
        };
        let out = cam.step(&inp, &seat.camera, None, None);
        assert!(
            out.motion_up[2] > 0.9999 && out.motion_up[1].abs() < 1e-4,
            "{name} banked 45 deg must NOT roll camera up via mover_has_variable_camera_up: got {:?}",
            out.motion_up
        );
    }

    // 2. Live Valhalla Simulation: mounting a 45 deg banked Banshee or Hornet keeps
    //    the seat camera's motion_up level at world Z (0, 0, 1).
    let mut sim = load_map_sim("valhalla");
    sim.world = CollisionMesh::empty();
    for &vid in &["banshee", "hornet"] {
        let vi = spawn_vehicle_class(&mut sim, vid, Vec3::new(0.0, 0.0, 10.0), Vec3::new(0.0, 0.0, roll));
        sim.mount_seat(0, vi, 0);
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.render_buf[HEADER + 7], 1.0, "{vid} must render in 3P");
        assert!(
            sim.seat_camera_state().motion_up[2] > 0.999 && sim.seat_camera_state().motion_up[1].abs() < 1e-3,
            "live {vid} bank must keep level world-Z camera up, got {:?}",
            sim.seat_camera_state().motion_up
        );
        sim.leave_seat(0);
    }

    // 3. Ghost (alien_scout=3) fixed_camera_yaw resolved directly inside c_following_camera::update.
    {
        let seat = &ghost.seats[0];
        let veh_yaw = 0.9f32;
        let look_yaw = -0.6f32;
        let mut fixed_cam = SeatCameraState::new();
        let mut inp = SeatCameraInput {
            dt: 1.0 / 60.0,
            unit_id: 9,
            vehicle_id: 88,
            seat_index: 0,
            seat_flags: seat.flags,
            look_yaw,
            vehicle_anchor: seat.anchor,
            vehicle_center_of_mass: ghost.com(),
            unit_motor_program: MOTOR_PROGRAM_BIPED_VEHICLE,
            vehicle_forward: [veh_yaw.cos(), veh_yaw.sin(), 0.0],
            vehicle_up: [0.0, 0.0, 1.0],
            vehicle_motor_program: MOTOR_PROGRAM_VEHICLE,
            vehicle_type: 3,
            scout_camera_flags: 1,
            ..SeatCameraInput::default()
        };
        let locked = fixed_cam.step(&inp, &seat.camera, None, None);
        let (locked_yaw, _) = locked.motion_yaw_pitch();
        assert!(
            (locked_yaw - veh_yaw).abs() < 1e-3,
            "alien_scout camera_flags&1 must lock yaw to vehicle forward ({veh_yaw}), got {locked_yaw}"
        );

        inp.scout_camera_flags = 0;
        let mut free_cam = SeatCameraState::new();
        let free = free_cam.step(&inp, &seat.camera, None, None);
        let (free_yaw, _) = free.motion_yaw_pitch();
        assert!(
            (free_yaw - look_yaw).abs() < 1e-3,
            "alien_scout camera_flags=0 must follow look_yaw ({look_yaw}), got {free_yaw}"
        );
    }

    // 4. Climb (7) and leap (8) motor programs DO enable variable camera up through
    //    source/motor/mover_inline.h::mover_has_variable_camera_up, and smoothly
    //    unroll back to world Z when exiting to 1P / ground across 30/60/120/144 Hz!
    for &program in &[MOTOR_PROGRAM_CLIMB, MOTOR_PROGRAM_LEAP] {
        for &hz in &[30u32, 60, 120, 144] {
            let dt = 1.0f32 / hz as f32;
            let mut cam = SeatCameraState::new();
            let mut inp = SeatCameraInput {
                dt,
                refresh_rate: hz,
                frame_interpolation: u32::from(hz > 30),
                unit_id: 5,
                weapon_uses_3p_camera: 1,
                unit_forward: [1.0, 0.0, 0.0],
                unit_up: [0.0, roll.sin(), roll.cos()],
                unit_motor_program: program,
                ..SeatCameraInput::default()
            };

            let tilted = cam.step(&inp, &sb.biped_camera.camera, None, None);
            assert!(
                (tilted.motion_up[1] - roll.sin()).abs() < 1e-3
                    && (tilted.motion_up[2] - roll.cos()).abs() < 1e-3,
                "program={program} hz={hz}: expected tilted up ({}, {}), got {:?}",
                roll.sin(),
                roll.cos(),
                tilted.motion_up
            );

            // Exit climb/leap back to ground 1P -> observer smoothly unrolls up to world Z.
            inp.weapon_uses_3p_camera = 0;
            inp.unit_up = [0.0, 0.0, 1.0];
            inp.unit_motor_program = MOTOR_PROGRAM_GROUND;

            let mut saw_mid_unroll = false;
            let mut last = tilted;
            for _ in 0..((0.65 * hz as f32).ceil() as usize) {
                last = cam.step(&inp, &[], None, None);
                assert!(last.motion_up.iter().all(|v| v.is_finite()));
                if last.motion_up[1] > 0.05 && last.motion_up[1] < roll.sin() - 0.05 {
                    saw_mid_unroll = true;
                }
            }
            assert!(saw_mid_unroll, "program={program} hz={hz}: must smoothly unroll camera up");
            assert!(
                last.motion_up[2] > 0.9999 && last.motion_up[1].abs() < 1e-4,
                "program={program} hz={hz}: up must settle to world Z"
            );
        }
    }

    // 5. Mid-entry abort interruption and respawn cut (blend == 0) stay finite & continuous.
    let seat = &banshee.seats[0];
    for &hz in &[30u32, 60, 120, 144] {
        let dt = 1.0f32 / hz as f32;
        let mut cam = SeatCameraState::new();
        let mut inp = SeatCameraInput {
            dt,
            refresh_rate: hz,
            frame_interpolation: u32::from(hz > 30),
            unit_id: 5,
            ..SeatCameraInput::default()
        };
        cam.step(&inp, &[], None, None);

        inp.vehicle_id = 77;
        inp.seat_index = 0;
        inp.seat_flags = seat.flags;
        inp.animation_state = 84;
        inp.vehicle_anchor = seat.anchor;
        inp.vehicle_center_of_mass = banshee.com();
        inp.unit_motor_program = MOTOR_PROGRAM_BIPED_VEHICLE;
        inp.vehicle_motor_program = MOTOR_PROGRAM_VEHICLE;
        inp.vehicle_type = 4;
        let mut last = SeatCameraOutput::default();
        for _ in 0..((0.12 * hz as f32).round() as usize).max(1) {
            last = cam.step(&inp, &seat.camera, None, None);
        }
        assert!(last.is_transitioning());
        let before_abort = last;

        inp.vehicle_id = -1;
        inp.seat_index = -1;
        inp.seat_flags = 0;
        inp.animation_state = 0;
        inp.unit_motor_program = MOTOR_PROGRAM_GROUND;
        inp.vehicle_type = -1;
        let first_abort = cam.step(&inp, &[], None, None);
        assert!(first_abort.position.iter().all(|v| v.is_finite()));
        assert!(first_abort.pos().dist(before_abort.pos()) < 0.35, "hz={hz}: abort discontinuity");
        for _ in 0..((0.65 * hz as f32).ceil() as usize) {
            last = cam.step(&inp, &[], None, None);
        }
        assert!(!last.is_transitioning());
        assert!(last.pos().dist(Vec3::new(0.0, 0.0, 0.62)) < 1e-4);

        // Respawn with new unit_id -> instant cut (blend == 0).
        inp.vehicle_id = 77;
        inp.seat_index = 0;
        inp.seat_flags = seat.flags;
        cam.step(&inp, &seat.camera, None, None);
        inp.unit_id = 6;
        inp.vehicle_id = -1;
        inp.seat_index = -1;
        inp.unit_pos = [50.0, -30.0, 5.0];
        inp.unit_eye = [50.0, -30.0, 5.62];
        inp.unit_center_of_mass = [50.0, -30.0, 5.35];
        let respawn_out = cam.step(&inp, &[], None, None);
        assert_eq!(respawn_out.blend, 0.0, "hz={hz}: respawn must cut with blend=0");
        assert!(respawn_out.position.iter().all(|v| v.is_finite()));
    }
}

#[test]
fn collision_wall_paused_dt_and_high_hz_rotation_epsilon() {
    let sb = load_sandbox();
    let warthog = find_vehicle(&sb, "warthog");
    let driver = &warthog.seats[0];

    // 1. Wall at x = -0.8 directly behind Warthog (camera pulls toward -X when yaw=0).
    // Exercise the real BVH and near-clip probes against two solid triangles.
    let face = |y,z| Vec3::new(-0.8,y,z);
    let a=face(-10.,-10.);
    let b=face(10.,-10.);
    let c=face(10.,10.);
    let d=face(-10.,10.);
    let mesh = CollisionMesh::new(vec![CollisionTri::new(a,b,c,0,TRI_FLAG_SOLID),CollisionTri::new(a,c,d,0,TRI_FLAG_SOLID)]);
    let mut cam = SeatCameraState::new();
    let mut inp = SeatCameraInput {
        dt: 1.0 / 60.0,
        refresh_rate: 60,
        unit_id: 1,
        unit_pos: [0.0, 0.0, 0.0],
        unit_eye: [0.0, 0.0, 0.62],
        unit_center_of_mass: [0.0, 0.0, 0.35],
        ..SeatCameraInput::default()
    };
    cam.step(&inp, &[], None, Some(&mesh));
    inp.vehicle_id = 10;
    inp.seat_index = 0;
    inp.seat_flags = driver.flags;
    inp.vehicle_anchor = driver.anchor;
    inp.vehicle_center_of_mass = warthog.com();
    for _ in 0..45 {
        let out = cam.step(&inp, &driver.camera, None, Some(&mesh));
        assert!(
            out.position[0] >= -0.82,
            "camera penetrated wall at x=-0.8 during entry: x={}",
            out.position[0]
        );
    }

    // 2. Paused frame (dt = 0) and extreme hitch (dt = 0.25) stay finite.
    let before_pause = cam.step(&inp, &driver.camera, None, Some(&mesh));
    inp.dt = 0.0;
    let during_pause = cam.step(&inp, &driver.camera, None, Some(&mesh));
    assert!(before_pause.pos().dist(during_pause.pos()) < 1e-5);
    inp.dt = 0.25;
    let after_hitch = cam.step(&inp, &driver.camera, None, Some(&mesh));
    assert!(after_hitch.position.iter().all(|v| v.is_finite()));

    // 3. High-Hz observer_rotation_epsilon scaling at 120 & 144 Hz:
    //    A slow 0.008 rad turn over 0.55s (~0.00011 rad/frame at 60Hz, ~0.000055 rad/frame at 120Hz < 1e-4).
    for &hz in &[60u32, 120, 144] {
        let dt = 1.0f32 / hz as f32;
        let mut slow_cam = SeatCameraState::new();
        let mut s_in = SeatCameraInput {
            dt,
            refresh_rate: hz,
            frame_interpolation: 1,
            unit_id: 1,
            look_yaw: 0.0,
            ..SeatCameraInput::default()
        };
        slow_cam.step(&s_in, &[], None, None);
        s_in.vehicle_id = 10;
        s_in.seat_index = 0;
        s_in.seat_flags = driver.flags;
        s_in.look_yaw = 0.008; // ~0.46 deg slow eased turn over 0.55s
        let mut moved_mid = false;
        let steps = (0.55 * hz as f32).floor() as usize;
        for s in 0..steps {
            let out = slow_cam.step(&s_in, &driver.camera, None, None);
            let (yaw, _) = out.motion_yaw_pitch();
            if s > steps / 4 && s < (3 * steps) / 4 && yaw > 0.0005 {
                moved_mid = true;
            }
        }
        assert!(moved_mid, "hz={hz}: slow eased rotation stalled instead of scaling observer_rotation_epsilon");
    }
}

#[test]
fn mover_has_variable_camera_up_and_vehicle_policy_match_source() {
    // source/motor/mover_inline.h::mover_has_variable_camera_up:
    // ONLY _motor_program_climb (7) and _motor_program_leap (8) return true.
    for program in MOTOR_PROGRAM_NONE..=MOTOR_PROGRAM_EFFECT_SCENERY {
        let expected = program == MOTOR_PROGRAM_CLIMB || program == MOTOR_PROGRAM_LEAP;
        assert_eq!(
            mover_has_variable_camera_up(program),
            expected,
            "motor_program={program} expected variable_camera_up={expected}"
        );
    }
    assert!(!mover_has_variable_camera_up(MOTOR_PROGRAM_VEHICLE));
    assert!(!mover_has_variable_camera_up(MOTOR_PROGRAM_FLYING));
    assert!(!mover_has_variable_camera_up(MOTOR_PROGRAM_BIPED_VEHICLE));
    assert!(mover_has_variable_camera_up(MOTOR_PROGRAM_CLIMB));
    assert!(mover_has_variable_camera_up(MOTOR_PROGRAM_LEAP));

    // All vehicle physics types run _motor_program_vehicle (10); only alien_scout (3)
    // with camera_flags bit 0 uses fixed_camera_yaw.
    for vehicle_type in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] {
        for flags in 0..=3 {
            assert_eq!(
                vehicle_policy(vehicle_type, flags),
                (0, u32::from(vehicle_type == 3 && (flags & 1) != 0)),
                "vehicle_type={vehicle_type} flags={flags}"
            );
        }
    }
}

#[test]
fn support_weapon_third_person_camera_matches_authored_biped_support_track() {
    let sb = load_sandbox();
    let track = &sb.biped_camera;
    assert_eq!(track.camera.len(), 13, "biped_support_camera has 13 authored control points");
    assert!(track.acceleration.is_some(), "biped_support_camera has 19-float acceleration");

    let rotate_yaw = |yaw: f32, v: Vec3| {
        let (s, c) = yaw.sin_cos();
        Vec3::new(v.x * c - v.y * s, v.x * s + v.y * c, v.z)
    };

    // 1. Direct SeatCameraState evaluation across pitches & yaws matches the
    //    authored camera\biped_support_camera control points (no fixed chase distance!).
    let eye = Vec3::new(4.0, -2.5, 1.62);
    for &yaw in &[0.0f32, 0.85, -1.75] {
        for &pitch in &[-1.1f32, -0.5, 0.0, 0.5, 1.1] {
            let mut cam = SeatCameraState::new();
            let inp = SeatCameraInput {
                dt: 1.0 / 60.0,
                unit_id: 1,
                unit_pos: [4.0, -2.5, 1.0],
                unit_eye: [eye.x, eye.y, eye.z],
                unit_center_of_mass: [4.0, -2.5, 1.35],
                look_yaw: yaw,
                look_pitch: pitch,
                weapon_uses_3p_camera: 1,
                ..SeatCameraInput::default()
            };
            let out = cam.step(&inp, &track.camera, track.acceleration.as_ref(), None);
            assert_eq!(out.camera_mode, CAMERA_MODE_FOLLOWING);
            assert_eq!(out.effective_perspective, PERSPECTIVE_THIRD_PERSON);

            let authored_local = source::follow_camera(&track.camera, pitch).expect("authored track");
            let expected_pos = eye + rotate_yaw(yaw, authored_local);
            let expected_dist = authored_local.len();
            assert!(
                out.pos().dist(expected_pos) < 1e-3,
                "yaw={yaw} pitch={pitch}: got {:?} expected {:?} (authored_local={:?})",
                out.pos(),
                expected_pos,
                authored_local
            );
            assert!(
                (out.focus_distance - expected_dist).abs() < 1e-3,
                "yaw={yaw} pitch={pitch}: dist {} != authored {}",
                out.focus_distance,
                expected_dist
            );
            // Verify over-right-shoulder lateral offset (-0.175 WU) and NOT a ~2.8 WU fixed chase fallback!
            assert!(
                (authored_local.y - (-0.175)).abs() < 1e-3,
                "expected right-shoulder -0.175 WU offset, got {}",
                authored_local.y
            );
            assert!(
                out.focus_distance < 1.0,
                "biped_support_camera distance must stay < 1.0 WU (got {}), not a fixed chase fallback",
                out.focus_distance
            );
        }
    }

    // 2. Verify level-pitch (pitch=0) matches control point 6 directly: (-0.6922, -0.175, -0.0513).
    {
        let cp6 = track.camera[6];
        let authored_zero = source::follow_camera(&track.camera, 0.0).expect("authored track");
        assert!((authored_zero.x - cp6[3]).abs() < 1e-3);
        assert!((authored_zero.y - cp6[4]).abs() < 1e-3);
        assert!((authored_zero.z - cp6[5]).abs() < 1e-3);
    }

    // 3. Full live Simulation on Guardian (no vehicles!) for ALL FOUR on-foot
    //    support weapons: flamethrower, machinegun_turret, plasma_cannon, missile_pod.
    let mut sim = load_map_sim("guardian");
    let floor_z = 20.0f32; // above Guardian's kill_drop_top_z (~13.65)
    let floor = |x, y| Vec3::new(x, y, floor_z);
    sim.world = CollisionMesh::new(vec![
        CollisionTri::new(floor(-100.0, -100.0), floor(100.0, -100.0), floor(100.0, 100.0), 0, TRI_FLAG_SOLID),
        CollisionTri::new(floor(-100.0, -100.0), floor(100.0, 100.0), floor(-100.0, 100.0), 0, TRI_FLAG_SOLID),
    ]);
    let ar_idx = sim.sandbox.weapon_idx("assault_rifle").expect("assault_rifle");
    let eye_h = sim.sandbox.biped.standing_eye;

    for &wid in &["flamethrower", "machinegun_turret", "plasma_cannon", "missile_pod"] {
        let widx = sim.sandbox.weapon_idx(wid).unwrap_or_else(|| panic!("missing {wid}"));
        assert!(sim.sandbox.weapons[widx].third_person, "{wid} must have third_person=true");
        assert!(sim.sandbox.weapons[widx].support, "{wid} must have support=true");

        // Warm up in 1P on Assault Rifle so equipping the support weapon exercises the 0.55s transition.
        sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
        sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[ar_idx]));
        sim.units[0].stowed = None;
        sim.units[0].body.pos = Vec3::new(0.0, 0.0, floor_z);
        sim.units[0].body.prev_pos = Vec3::new(0.0, 0.0, floor_z);
        sim.units[0].body.vel = Vec3::ZERO;
        sim.units[0].body.grounded = true;
        for _ in 0..30 {
            sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
            sim.step(DT);
        }
        assert_eq!(sim.render_buf[HEADER + 7], 0.0, "AR baseline must be 1P");

        // Equip support weapon on foot -> smooth 0.55s quintic transition to authored track.
        sim.units[0].stowed = Some(sim.units[0].primary.clone());
        sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[widx]);

        sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.render_buf[HEADER + 7], 1.0, "{wid}: must switch to 3P immediately");
        assert!(sim.seat_camera_state().is_transitioning(), "{wid}: 1P->3P must trigger quintic transition");

        // Settle and verify exact authored track pose across pitches & yaws.
        for &(yaw, pitch) in &[(0.0f32, 0.0f32), (0.6, -0.55), (-1.2, 0.65)] {
            for _ in 0..30 {
                sim.units[0].body.pos = Vec3::new(0.0, 0.0, floor_z);
                sim.units[0].body.prev_pos = Vec3::new(0.0, 0.0, floor_z);
                sim.units[0].body.vel = Vec3::ZERO;
                sim.units[0].body.grounded = true;
                sim.set_player_input(0.0, 0.0, yaw, pitch, 0, 0, -1, -1);
                sim.step(DT);
            }
            let cam_pos = Vec3::new(
                sim.render_buf[HEADER],
                sim.render_buf[HEADER + 1],
                sim.render_buf[HEADER + 2],
            );
            let expected_eye = sim.units[0].body.pos + Vec3::new(0.0, 0.0, eye_h);
            let authored_local = source::follow_camera(&track.camera, pitch).expect("authored track");
            let expected_pos = expected_eye + rotate_yaw(yaw, authored_local);
            assert!(
                cam_pos.dist(expected_pos) < 5e-3,
                "{wid} yaw={yaw} pitch={pitch}: live cam {:?} != authored {:?} (err={})",
                cam_pos,
                expected_pos,
                cam_pos.dist(expected_pos)
            );
            assert_eq!(sim.render_buf[HEADER + 7], 1.0);
        }

        // Crouch while holding support weapon -> triggers c_following_camera 0.5s focus_offset timer.
        sim.units[0].body.pos = Vec3::new(0.0, 0.0, floor_z);
        sim.units[0].body.prev_pos = Vec3::new(0.0, 0.0, floor_z);
        sim.units[0].body.vel = Vec3::ZERO;
        sim.units[0].body.grounded = true;
        for _ in 0..10 {
            sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_CROUCH, 0, -1, -1);
            sim.step(DT);
        }
        assert!(
            sim.seat_camera_state().previous_parameter_timers[1] > 0.0,
            "{wid}: crouching must trigger c_following_camera focus_offset transition timer"
        );
        for _ in 0..20 {
            sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
            sim.step(DT);
        }

        // Drop support weapon via switch -> smooth 0.50s 3P->1P pullback + blend<0.2 snap!
        sim.set_player_input(0.0, 0.0, 0.0, 0.0, BTN_SWITCH_WEAPON, 0, -1, -1);
        sim.step(DT);
        assert_eq!(sim.units[0].primary.weapon_idx, ar_idx, "{wid}: switch must restore stowed AR");
        assert_eq!(
            sim.render_buf[HEADER + 7],
            1.0,
            "{wid}: 3P->1P dismount/drop must remain effective 3P while blend >= 0.2"
        );
        for _ in 0..25 {
            sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
            sim.step(DT);
        }
        assert_eq!(sim.render_buf[HEADER + 7], 0.0, "{wid}: must settle back into 1P");
    }
}
