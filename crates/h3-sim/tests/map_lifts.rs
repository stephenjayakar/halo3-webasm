//! Launch from the actual authored entrance of every lift on the disc.
use h3_sim::bvh::CollisionMesh;
use h3_sim::data::{load_h3c1, GuardianMeta, SandboxData};
use h3_sim::math::Vec3;
use h3_sim::physics::{step_biped_physics, BipedBody, CompiledLift, PlayerInput};
use h3_sim::sandbox::CompiledSandbox;
use std::fs;
use std::path::Path;

fn assets() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../web/assets"))
}
fn sandbox() -> CompiledSandbox {
    let sb = SandboxData::parse(
        &fs::read(assets().join("sandbox_data.json")).unwrap(),
        &fs::read(assets().join("models_manifest.json")).unwrap(),
    )
    .unwrap();
    CompiledSandbox::compile(&sb).unwrap()
}
fn level(k: &str) -> GuardianMeta {
    GuardianMeta::parse(&fs::read(assets().join(format!("{k}_level.json"))).unwrap()).unwrap()
}
fn step(
    input: &PlayerInput,
    q: &mut BipedBody,
    sb: &CompiledSandbox,
    bvh: &CollisionMesh,
    lifts: &[CompiledLift],
    kill: Option<f32>,
) -> (bool, bool) {
    let event = step_biped_physics(q, input, &sb.biped, bvh, lifts, &[], kill, 0., 0., None);
    (event.entered_lift, event.hit_kill_z)
}
#[test]
fn every_lift() {
    if !assets().exists() {
        return;
    }
    let sb = sandbox();
    let mut total = 0;
    for key in [
        "construct",
        "epitaph",
        "guardian",
        "high_ground",
        "isolation",
        "last_resort",
        "narrows",
        "sandtrap",
        "snowbound",
        "the_pit",
        "valhalla",
    ] {
        let meta = level(key);
        if meta.lifts.is_empty() {
            continue;
        }
        let bvh = load_h3c1(
            &fs::read(assets().join(format!("{key}_collision.bin"))).unwrap(),
            500000,
        )
        .unwrap();
        let lifts = CompiledLift::from_placements(&meta.lifts);
        for (index, lift) in lifts.iter().enumerate() {
            let marker = match lift.id.as_str() {
                "construct_lift_lg" => "up_lg",
                "launch_tube" | "launch_tube_opp" | "cyber_pad" | "sand_jump_pad"
                | "holy_jump_pad" => "on",
                "man_cannon_river" => "",
                _ => "up",
            };
            let field = lift
                .fields
                .iter()
                .find(|f| !f.vehicles && f.marker_name == marker)
                .unwrap();
            let mut start = Vec3::new(field.center.x, field.center.y, lift.position.z);
            if let Some((z, _)) = bvh.ground_height_below(field.center, 5.0) {
                start.z = start.z.max(z + 0.01);
            }
            let exit = lift
                .fields
                .iter()
                .filter(|f| !f.vehicles && f.direction_acc > 0.)
                .max_by(|a, b| a.center.z.total_cmp(&b.center.z))
                .unwrap();
            let yaw = exit.direction.y.atan2(exit.direction.x);
            for move_fwd in [0., 1.] {
                let input = PlayerInput {
                    move_fwd,
                    yaw,
                    ..Default::default()
                };
                let mut b = BipedBody::new(start, yaw);
                b.grounded = false;
                let mut peak = start.z;
                let mut touched = 0;
                let mut land = 0;
                let mut kill = false;
                for t in 0..240 {
                    let (enter, outside) = step(
                        &input,
                        &mut b,
                        &sb,
                        &bvh,
                        &lifts,
                        Some(meta.kill_drop_top_z),
                    );
                    touched += enter as usize;
                    peak = peak.max(b.pos.z);
                    if outside {
                        kill = true;
                        break;
                    }
                    if t > 12 && b.grounded && !enter {
                        land = t;
                        break;
                    }
                }
                let d = b.pos - start;
                assert!(
                    !kill && touched > 0 && peak - start.z > 1.,
                    "{key} #{index} did not launch"
                );
                if key == "sandtrap" && move_fwd == 0. {
                    // With the stick centered the player can fall back onto
                    // the same pad. Holding outwards must clear the shaft.
                    assert!(touched >= 2 && peak - start.z > 10. && d.x.hypot(d.y) < 1.);
                } else {
                    assert!(
                        land > 0 && b.grounded && !b.in_lift,
                        "{key} #{index}, move={move_fwd}"
                    );
                    match key {
                        "construct" => assert!(d.z > 7.5),
                        "narrows" => assert!(d.x.hypot(d.y) > 25.),
                        "valhalla" => assert!(d.x.hypot(d.y) > 14.),
                        "sandtrap" => assert!(d.x.hypot(d.y) > 6.),
                        _ => (),
                    }
                }
                eprintln!("{key}-{index} m{move_fwd} {} hit{touched} peak {:.2} dist {:.2} dz {:.2} landed {land} kill {kill}",lift.id,peak-start.z,d.x.hypot(d.y),d.z);
            }
            total += 1;
        }
    }
    assert_eq!(total, 23);
}

#[test]
fn guardian_midshaft_contacts() {
    if !assets().exists() {
        return;
    }
    let sb = sandbox();
    let lifts = CompiledLift::from_placements(&level("guardian").lifts);
    let empty = CollisionMesh::empty();
    let input = PlayerInput::default();
    let find = |name: &str| lifts.iter().find(|l| l.id == name).unwrap();
    // Starting in the exit of the blue lift only gives the angled exit
    // force. Do not supplement it with the main shaft's upward force.
    let exit = &find("holy_light_guardian")
        .fields
        .iter()
        .find(|f| f.marker_name == "out")
        .unwrap();
    let mut b = BipedBody::new(exit.center - Vec3::UP * 0.2, 0.);
    b.grounded = false;
    let mut peak = 0_f32;
    for _ in 0..10 {
        step(&input, &mut b, &sb, &empty, &lifts, None);
        peak = peak.max(b.vel.dot(exit.direction));
    }
    assert!((peak - 0.36532545).abs() < 1e-5, "exit peak {peak}");
    // Skipping the trigger may not activate the latched field. This is
    // the old landing fixture, over the open edge beyond the trigger.
    let mini = find("minilift");
    let mut b = BipedBody::new(mini.position + Vec3::new(0.25, 0., 0.1), 0.);
    b.grounded = false;
    for _ in 0..10 {
        let (touch, _) = step(&input, &mut b, &sb, &empty, &lifts, None);
        assert!(!touch && !b.in_lift && b.vel.x == 0. && b.vel.z < 0.);
    }
}
