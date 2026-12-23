use h3_sim::frame::{HEADER, MAGIC, PICKUP_STRIDE, VERSION};
use h3_sim::game::{PickupKind, Simulation, WorldPickup};
use h3_sim::math::Vec3;
use serde_json::Value;
use std::fs;

const ASSETS_DIR: &str = "../../web/assets";

fn load_guardian_sim() -> Simulation {
    let col = fs::read(format!("{ASSETS_DIR}/guardian_collision.bin")).expect("guardian_collision.bin");
    let meta = fs::read(format!("{ASSETS_DIR}/guardian_meta.json")).expect("guardian_meta.json");
    let sb = fs::read(format!("{ASSETS_DIR}/sandbox_data.json")).expect("sandbox_data.json");
    let models = fs::read(format!("{ASSETS_DIR}/models_manifest.json")).expect("models_manifest.json");
    let mut sim = Simulation::from_packs(&col, &meta, &sb, &models, 1, 0, 117)
        .expect("Simulation::from_packs");
    for brain in &mut sim.brains {
        *brain = None;
    }
    sim
}

fn packed_pickups(buf: &[f32]) -> Vec<[f32; PICKUP_STRIDE]> {
    assert!(buf.len() >= HEADER, "H3RF buffer shorter than header");
    let hdr: [u32; HEADER] = std::array::from_fn(|i| buf[i].to_bits());
    assert_eq!(hdr[0], MAGIC, "H3RF magic mismatch");
    assert_eq!(hdr[1], VERSION, "H3RF version mismatch");
    let count = hdr[5] as usize;
    let off = hdr[6] as usize;
    assert!(
        off + count * PICKUP_STRIDE <= buf.len(),
        "pickup section out of bounds"
    );
    (0..count)
        .map(|i| {
            let start = off + i * PICKUP_STRIDE;
            std::array::from_fn(|k| buf[start + k])
        })
        .collect()
}

fn find_pickup_row(rows: &[[f32; PICKUP_STRIDE]], handle: u32) -> Option<[f32; PICKUP_STRIDE]> {
    rows.iter()
        .copied()
        .find(|row| row[10] == handle as f32)
}

#[test]
fn powerup_tags_are_fixed_without_world_pose_motion() {
    let sb_bytes = fs::read(format!("{ASSETS_DIR}/sandbox_data.json")).expect("sandbox_data.json");
    let sb: Value = serde_json::from_slice(&sb_bytes).expect("parse sandbox_data.json");
    let mf_bytes = fs::read(format!("{ASSETS_DIR}/models_manifest.json")).expect("models_manifest.json");
    let mf: Value = serde_json::from_slice(&mf_bytes).expect("parse models_manifest.json");

    for (id, expected_flavor) in [
        ("powerup_red", 0_i64),
        ("powerup_blue", 1_i64),
        ("powerup_yellow", 2_i64),
    ] {
        let eq = &sb["equipment"][id];
        assert!(eq.is_object(), "missing equipment tag for {id}");
        assert_eq!(
            eq["multiplayer powerup"][0]["flavor"].as_i64(),
            Some(expected_flavor),
            "{id} multiplayer powerup flavor mismatch"
        );
        let bodies = eq["physics"]["rigid bodies"]
            .as_array()
            .expect("rigid bodies array");
        assert_eq!(bodies.len(), 1, "{id} expected exactly one rigid body");
        assert_eq!(
            bodies[0]["motion type"].as_i64(),
            Some(5),
            "{id} physics_model motion type must be 5 (MOTION_FIXED)"
        );
        assert_eq!(
            eq["physics"]["mass"].as_f64(),
            Some(0.0),
            "{id} fixed powerup rigid body mass must be 0.0"
        );
        assert!(
            mf["models"][id]["mesh"].as_u64().is_some(),
            "{id} missing render mesh in models_manifest.json"
        );
    }
}

#[test]
fn powerup_render_frame_world_pose_matches_authored_transform_across_ticks() {
    let mut sim = load_guardian_sim();
    let meta_bytes = fs::read(format!("{ASSETS_DIR}/guardian_meta.json")).expect("guardian_meta.json");
    let meta: Value = serde_json::from_slice(&meta_bytes).expect("parse guardian_meta.json");

    let yellow_idx = sim
        .sandbox
        .equip_idx("powerup_yellow")
        .expect("powerup_yellow in sandbox");
    let yellow_mesh = sim.sandbox.equipment[yellow_idx].pickup_mesh_idx;
    let yellow_handle = sim.next_pickup;
    sim.next_pickup += 1;
    let yellow_pos = Vec3::new(1.25, -2.5, 19.75);
    let yellow_rot = Vec3::new(0.75, -0.125, 0.25);
    let yellow_scale = 1.25;
    sim.pickups.push(WorldPickup {
        handle: yellow_handle,
        home: yellow_pos,
        release_velocity: Vec3::ZERO,
        release_hand: 0,
        id: "powerup_yellow".to_string(),
        kind: PickupKind::Equipment(yellow_idx),
        pos: yellow_pos,
        rot: yellow_rot,
        scale: yellow_scale,
        mesh_idx: yellow_mesh,
        active: true,
        respawn_ticks: 180 * 30,
        change_tick: None,
        is_dropped: false,
        scenario_source: true,
        mag_loaded: None,
        reserve: None,
        age: None,
    });
    sim.pack_render_frame();

    let meta_powerups: Vec<(&str, [f32; 3], [f32; 3], f32)> = meta["equipment"]
        .as_array()
        .expect("guardian_meta equipment array")
        .iter()
        .filter_map(|item| {
            let id = item["id"].as_str()?;
            if !id.starts_with("powerup_") {
                return None;
            }
            let pos = item["position"].as_array()?;
            let rot = item["rotation"].as_array()?;
            let scale = item["scale"].as_f64().unwrap_or(1.0) as f32;
            Some((
                id,
                [
                    pos[0].as_f64()? as f32,
                    pos[1].as_f64()? as f32,
                    pos[2].as_f64()? as f32,
                ],
                [
                    rot[0].as_f64()? as f32,
                    rot[1].as_f64()? as f32,
                    rot[2].as_f64()? as f32,
                ],
                if scale > 0.0 { scale } else { 1.0 },
            ))
        })
        .collect();
    assert!(
        meta_powerups.iter().any(|(id, ..)| *id == "powerup_blue")
            && meta_powerups.iter().any(|(id, ..)| *id == "powerup_red"),
        "Guardian must place powerup_blue and powerup_red"
    );

    let mut tracked: Vec<(String, u32, u16, [f32; 3], [f32; 3], f32)> = Vec::new();
    for (id, pos, rot, scale) in meta_powerups {
        let p = sim
            .pickups
            .iter()
            .find(|p| p.id == id && p.active)
            .unwrap_or_else(|| panic!("missing active pickup {id}"));
        tracked.push((id.to_string(), p.handle, p.mesh_idx, pos, rot, scale));
    }
    tracked.push((
        "powerup_yellow".to_string(),
        yellow_handle,
        yellow_mesh,
        [yellow_pos.x, yellow_pos.y, yellow_pos.z],
        [yellow_rot.x, yellow_rot.y, yellow_rot.z],
        yellow_scale,
    ));

    sim.units[0].body.pos = Vec3::new(0.0, 0.0, 18.0);
    sim.units[0].body.prev_pos = sim.units[0].body.pos;

    let sample_dts = [
        0.0_f32,
        1.0 / 120.0,
        1.0 / 60.0,
        1.0 / 30.0,
        1.0 / 30.0,
        0.025,
        1.0 / 30.0,
    ];
    for step_idx in 0..320 {
        let dt = sample_dts[step_idx % sample_dts.len()];
        sim.step(dt);
        let rows = packed_pickups(&sim.render_buf);
        for (id, handle, mesh_idx, pos, rot, scale) in &tracked {
            let row = find_pickup_row(&rows, *handle)
                .unwrap_or_else(|| panic!("{id} missing from H3RF at step {step_idx}"));
            assert_eq!(
                [row[0].to_bits(), row[1].to_bits(), row[2].to_bits()],
                [pos[0].to_bits(), pos[1].to_bits(), pos[2].to_bits()],
                "{id} position drifted at step {step_idx}: got {:?}, expected {:?}",
                &row[0..3],
                pos
            );
            assert_eq!(
                [row[3].to_bits(), row[4].to_bits(), row[5].to_bits()],
                [rot[0].to_bits(), rot[1].to_bits(), rot[2].to_bits()],
                "{id} rotation drifted at step {step_idx}: got {:?}, expected {:?}",
                &row[3..6],
                rot
            );
            assert_eq!(
                row[6], *mesh_idx as f32,
                "{id} mesh_idx mismatch at step {step_idx}"
            );
            assert_eq!(
                row[7].to_bits(),
                scale.to_bits(),
                "{id} scale drifted at step {step_idx}"
            );
        }
    }
}

#[test]
fn powerup_respawn_restores_exact_authored_world_pose() {
    let mut sim = load_guardian_sim();
    let blue_idx = sim
        .pickups
        .iter()
        .position(|p| p.id == "powerup_blue" && p.active)
        .expect("powerup_blue active on Guardian");
    let home = sim.pickups[blue_idx].home;
    let rot = sim.pickups[blue_idx].rot;
    let scale = sim.pickups[blue_idx].scale;
    let mesh_idx = sim.pickups[blue_idx].mesh_idx;
    let orig_handle = sim.pickups[blue_idx].handle;
    let respawn_ticks = sim.pickups[blue_idx].respawn_ticks;
    assert!(respawn_ticks > 0, "powerup_blue must have nonzero respawn");

    sim.units[0].body.pos = home;
    sim.units[0].body.prev_pos = home;
    sim.step(1.0 / 30.0);
    assert!(
        !sim.pickups[blue_idx].active,
        "walking over powerup_blue must consume it"
    );
    let rows_after_pickup = packed_pickups(&sim.render_buf);
    assert!(
        find_pickup_row(&rows_after_pickup, orig_handle).is_none(),
        "consumed powerup_blue must not appear in H3RF"
    );

    sim.units[0].body.pos = Vec3::new(0.0, 0.0, 18.0);
    sim.units[0].body.prev_pos = sim.units[0].body.pos;
    for _ in 0..respawn_ticks {
        sim.step(1.0 / 30.0);
    }

    assert!(
        sim.pickups[blue_idx].active,
        "powerup_blue must respawn after {respawn_ticks} ticks"
    );
    let new_handle = sim.pickups[blue_idx].handle;
    assert_ne!(new_handle, orig_handle, "respawn allocates a fresh pickup handle");
    let rows_after_respawn = packed_pickups(&sim.render_buf);
    let row = find_pickup_row(&rows_after_respawn, new_handle)
        .expect("respawned powerup_blue missing from H3RF");
    assert_eq!(
        [row[0].to_bits(), row[1].to_bits(), row[2].to_bits()],
        [home.x.to_bits(), home.y.to_bits(), home.z.to_bits()]
    );
    assert_eq!(
        [row[3].to_bits(), row[4].to_bits(), row[5].to_bits()],
        [rot.x.to_bits(), rot.y.to_bits(), rot.z.to_bits()]
    );
    assert_eq!(row[6], mesh_idx as f32);
    assert_eq!(row[7].to_bits(), scale.to_bits());
}

#[test]
fn renderer_pickup_pose_has_no_browser_authored_bob_or_spin() {
    let renderer_js = fs::read_to_string("../../web/src/renderer.js").expect("read web/src/renderer.js");
    let loop_start = renderer_js
        .find("for (let i = 0; i < pickupCount; i++)")
        .expect("pickup render loop missing in web/src/renderer.js");
    let loop_end = renderer_js[loop_start..]
        .find("for (let i = 0; i < equipCount; i++)")
        .expect("equip loop terminator missing after pickup loop");
    let pickup_loop = &renderer_js[loop_start..loop_start + loop_end];

    assert!(
        pickup_loop.contains(
            "fromPosYawPitchRoll(this.modelMat, f[o], f[o + 1], f[o + 2], f[o + 3], f[o + 4], f[o + 5], f[o + 7] || 1);"
        ),
        "pickup loop must use exact simulation pose without offsets:\n{pickup_loop}"
    );
    assert!(
        !pickup_loop.contains("timeSec") && !pickup_loop.contains("Math.sin") && !pickup_loop.contains("isPwr"),
        "pickup loop must not contain browser-authored bob/spin animation:\n{pickup_loop}"
    );
}
