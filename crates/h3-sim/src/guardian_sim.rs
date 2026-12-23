//! Cargo integration target. Local data is loaded at runtime, never embedded.
#[path = "../tests/support/impact.rs"]
mod impact;
use h3_sim::bots::{NavEdgeKind, NavGraph};
use h3_sim::bvh::{CollisionMesh, TRI_FLAG_SOLID};
use h3_sim::clock::DT;
use h3_sim::damage::{
    apply_damage, find_melee_lunge_target, is_back_smack, resolve_melee_clash, step_vitality,
    Vitality,
};
use h3_sim::data::{decode_h3c1, GuardianMeta, SandboxData};
use h3_sim::ffi::{
    sim_alloc, sim_build_hud_json, sim_free, sim_hud_json_len, sim_hud_json_ptr, sim_init,
    sim_last_error_len, sim_last_error_ptr, sim_render_len, sim_render_ptr, sim_reset_match,
    sim_set_player_input, sim_step, sim_validate_assets,
};
use h3_sim::frame::{HEADER, UNIT_STRIDE};
use h3_sim::game::{weapon_stance_class, Simulation, CANONICAL_WEAPONS};
use h3_sim::math::Vec3;
use h3_sim::physics::{
    step_biped_physics, BipedBody, CompiledLift, PlayerInput, BTN_EQUIP, BTN_FIRE_LEFT,
    BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_JUMP, BTN_MELEE, BTN_RELOAD, BTN_ZOOM,
};
use h3_sim::sandbox::{CompiledSandbox, CANONICAL_EQUIPMENT, GRAVITY};
use h3_sim::weapons::{
    apply_gravity_hammer_wave, step_equipment, step_projectiles, step_weapon_firing,
    throw_grenade, DeployedEquipment, Projectile, UnitSnapshot, WeaponInstance,
};
use std::fs;
use std::path::{Path, PathBuf};

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

fn assets() -> Option<PathBuf> {
    let d = root().join("web/assets");
    if !d.exists() {
        eprintln!(
            "Skipping local pack checks. Generate web/assets per tools/README.md to run them."
        );
        return None;
    }
    Some(d)
}

#[test]
fn world_triangles_and_spawn_floors() {
    let Some(d) = assets() else { return };
    let meta = GuardianMeta::parse(&fs::read(d.join("guardian_meta.json")).unwrap()).unwrap();
    let bytes = fs::read(d.join("guardian_collision.bin")).unwrap();
    let faces = decode_h3c1(&bytes, 112643).unwrap();
    assert_eq!(faces.len(), 112643);
    assert!(faces.iter().all(|t| t.flags & 255 == TRI_FLAG_SOLID
        && (t.material_id == 255 || usize::from(t.material_id) < meta.collision_materials.len())));
    assert_eq!(faces.iter().filter(|t| t.normal.z > 0.5).count(), 19989);

    // FNV-1a of the original little-endian float payload, before packing,
    // in work/reference_faces.npy. Compare every byte when staging is present.
    let coords: Vec<u8> = faces
        .iter()
        .flat_map(|t| [t.a, t.b, t.c])
        .flat_map(|p| [p.x, p.y, p.z])
        .flat_map(f32::to_le_bytes)
        .collect();
    let reference = root().join("work/reference_faces.npy");
    if reference.is_file() {
        let bytes = fs::read(reference).unwrap();
        assert!(bytes.ends_with(&coords), "world coordinates changed");
    }
    let hash = coords.iter().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
    });
    // Includes the prop collision nodes transformed by their render-model bind pose.
    assert_eq!(hash, 0x58d16f7aaa0c032d);
    let bvh = CollisionMesh::new(faces);
    assert_eq!(bvh.tris.len(), 112643);
    assert_eq!(meta.spawns.len(), 69);
    assert_eq!(
        meta.spawns
            .iter()
            .filter(|s| s.kind.ends_with("_initial_spawn_point"))
            .count(),
        16
    );
    let mut max_gap = 0f32;
    for (i, spawn) in meta.spawns.iter().enumerate() {
        let (ground, normal) = bvh
            .ground_height_below(spawn.position, 0.005)
            .unwrap_or_else(|| panic!("no floor beneath spawn {i}"));
        let gap = (ground - spawn.position.z).abs();
        assert!(
            gap <= 0.005 && normal.z > 0.5,
            "spawn {i}: gap {gap}, normal {normal:?}"
        );
        max_gap = max_gap.max(gap);
    }
    eprintln!(
        "{} BVH nodes, {} faces, {} spawns, largest floor gap {max_gap} WU",
        bvh.nodes.len(),
        bvh.tris.len(),
        meta.spawns.len()
    );
}

#[test]
fn catalog_placements_and_cross_references() {
    let Some(d) = assets() else { return };
    let meta = GuardianMeta::parse(&fs::read(d.join("guardian_meta.json")).unwrap()).unwrap();
    let s = SandboxData::parse(
        &fs::read(d.join("sandbox_data.json")).unwrap(),
        &fs::read(d.join("models_manifest.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        (
            meta.weapons.len(),
            meta.equipment.len(),
            meta.lifts.len(),
            meta.crates.len()
        ),
        (20, 12, 4, 6)
    );
    assert_eq!(meta.lifts.iter().map(|l| l.fields.len()).sum::<usize>(), 12);
    assert!(meta
        .lifts
        .iter()
        .flat_map(|l| &l.fields)
        .any(|f| !f.planes.is_empty() && !f.vectors.is_empty()));
    assert!((meta.kill_drop_top_z - 13.647212).abs() < 1e-6);
    assert!(
        s.models.len() >= 61,
        "expected >= 61 models, got {}",
        s.models.len()
    );
    for p in meta.placements() {
        assert!(s.mesh(&p.id).is_some(), "{}", p.id);
    }
    assert_eq!(
        (s.weapons.len(), s.grenades.len(), s.equipment.len()),
        (CANONICAL_WEAPONS.len(), 4, 12)
    );
    for (name, row) in s.weapons.iter().chain(&s.grenades).chain(&s.equipment) {
        let ground_mesh = if s.equipment.contains_key(name) {
            let source = row["source"].as_str().unwrap().rsplit(['/', '\\']).next().unwrap();
            s.mesh(source.strip_suffix(".equipment").unwrap())
        } else {
            s.mesh(name)
        };
        assert!(ground_mesh.is_some());
        assert_eq!(s.row_mesh(row), ground_mesh, "{name} ground model");
        for barrel in row["barrels"].as_array().into_iter().flatten() {
            if let Some(path) = barrel["projectile"].as_str() {
                assert!(s.tags.contains_key(path), "{name} -> {path}");
            }
        }
    }
    assert_eq!(s.row_mesh(&s.biped), s.mesh("mp_masterchief"));
    assert_eq!(s.player_information().unwrap()["run forward"], 2.25);
    assert_eq!(s.traits.len(), 4);
    assert!(s.tags.len() >= 346);
    for prop in &meta.crates {
        let damage = &prop.extra["damage"];
        assert!(s.tags.contains_key(damage["effect"].as_str().unwrap()));
        assert!(s.tags.contains_key(damage["visual"].as_str().unwrap()));
    }
    assert_eq!(s.unresolved.len(), 1);
    assert!(s.unresolved[0].ends_with(r"needler\ready.effect"));
    assert_eq!(
        s.weapons["assault_rifle"]["magazines"][0]["reload time"],
        0.0
    );
    assert_eq!(
        s.damage_table
            .iter()
            .map(|t| t.values().map(|r| r.len()).sum::<usize>())
            .collect::<Vec<_>>(),
        [680, 688]
    );
    assert_eq!(s.armor.len(), 245);
    assert_eq!(
        s.armor_selectors("energy_shield_thin_hum_masterchief"),
        Some((
            Some("energy_shield_thin_player"),
            Some("energy_shield_thin")
        ))
    );
    assert_eq!(s.multiplier(0, "all", "material"), Some(1.0));
    assert_eq!(s.multiplier(2, "all", "material"), None);
}

#[test]
fn binary_errors_and_delta_wrap() {
    let mut pack = b"H3C1".to_vec();
    for n in [1u16, 0, 3, 2, 1] {
        pack.extend(n.to_le_bytes());
    }
    for n in [0f32, 0., 0., 1., 0., 0., 0., 1., 0.] {
        pack.extend(n.to_le_bytes());
    }
    for n in [0u16, 1, 1, 65534, 2, 65535, 2, 0x43ff] {
        pack.extend(n.to_le_bytes());
    }
    for len in 0..pack.len() {
        assert!(decode_h3c1(&pack[..len], 2).is_err(), "{len}");
    }
    let faces = decode_h3c1(&pack, 2).unwrap();
    assert_eq!(faces[0].a, faces[1].a);
    assert_eq!(faces[0].c, faces[1].b);
    assert_eq!(faces[0].material_id, 255);
    assert_eq!(faces[1].flags >> 8, 67);
    assert!(decode_h3c1(&pack, 1).is_err());
    for (i, b) in [(0, 0), (50, 3), (62, 3), (62, 1), (62, 0)] {
        let mut bad = pack.clone();
        bad[i] = b;
        assert!(decode_h3c1(&bad, 2).is_err());
    }
    pack.push(0);
    assert!(decode_h3c1(&pack, 2).is_err());
}

#[test]
fn malformed_metadata_is_rejected() {
    assert!(GuardianMeta::parse(b"{}").is_err());
    assert!(SandboxData::parse(b"{}", b"{}").is_err());
    assert!(SandboxData::parse(b"{}", br#"{"models":{}}"#).is_err());
}

#[test]
fn host_buffers_and_error_recovery() {
    let Some(d) = assets() else { return };
    let [world, meta, sandbox, models] = [
        "guardian_collision.bin",
        "guardian_meta.json",
        "sandbox_data.json",
        "models_manifest.json",
    ]
    .map(|file| {
        let input = fs::read(d.join(file)).unwrap();
        let p = sim_alloc(input.len());
        assert!(!p.is_null());
        // SAFETY: these fresh allocations have the requested sizes and do
        // not overlap Rust's source buffers.
        unsafe { std::ptr::copy_nonoverlapping(input.as_ptr(), p, input.len()) };
        (p, input.len())
    });
    // SAFETY: all allocations remain live and unmodified through both
    // validations, and the diagnostic is read before the second call.
    unsafe {
        let validate = |n| {
            sim_validate_assets(
                world.0, n, meta.0, meta.1, sandbox.0, sandbox.1, models.0, models.1, 112643,
            )
        };
        assert_eq!(validate(4), 0);
        let error = std::slice::from_raw_parts(sim_last_error_ptr(), sim_last_error_len());
        assert_eq!(error, b"truncated H3C1");
        assert_eq!(validate(world.1), 1);
        assert_eq!(sim_last_error_len(), 0);
        for (p, len) in [world, meta, sandbox, models] {
            sim_free(p, len);
        }
    }
}

fn load_real_guardian() -> Option<(CollisionMesh, GuardianMeta, CompiledSandbox)> {
    let d = assets()?;
    let meta = GuardianMeta::parse(&fs::read(d.join("guardian_meta.json")).unwrap()).unwrap();
    let s = SandboxData::parse(
        &fs::read(d.join("sandbox_data.json")).unwrap(),
        &fs::read(d.join("models_manifest.json")).unwrap(),
    )
    .unwrap();
    let compiled = CompiledSandbox::compile(&s).unwrap();
    let bytes = fs::read(d.join("guardian_collision.bin")).unwrap();
    let faces = decode_h3c1(&bytes, 112643).unwrap();
    let bvh = CollisionMesh::new(faces);
    Some((bvh, meta, compiled))
}

#[test]
fn compiled_sandbox_matches_halo3_tags() {
    let Some((_, _, sb)) = load_real_guardian() else {
        return;
    };
    let objectives = [("flag", 1), ("ball", 2), ("assault_bomb", 1)];
    assert_eq!(sb.weapons.len(), CANONICAL_WEAPONS.len() + objectives.len());
    for (id, kind) in objectives {
        let w = &sb.weapons[sb.weapon_idx(id).unwrap()];
        assert_eq!(w.multiplayer_type, kind);
        // Unlike the sword these carryables have a trigger with no firing barrel.
        assert!(w.barrels.is_empty() && w.triggers.iter().all(|t| t.primary_barrel == -1), "{id}");
        assert!(!CANONICAL_WEAPONS.iter().any(|&(name, _)| name == id));
    }
    assert_eq!(sb.grenades.len(), 4);
    assert_eq!(sb.equipment.len(), 12);
    assert!((sb.biped.gravity - 4.1712594).abs() < 1e-6);
    assert!((sb.biped.shield_max - 70.0).abs() < 1e-5);
    assert!((sb.biped.body_max - 45.0).abs() < 1e-5);
    assert!((sb.biped.shield_stun_time - 5.0).abs() < 1e-5);
    assert!((sb.biped.shield_recharge_time - 2.0).abs() < 1e-5);
    assert!((sb.biped.body_stun_time - 10.0).abs() < 1e-5);
    assert!((sb.biped.body_recharge_time - 5.0).abs() < 1e-5);
    assert!((sb.biped.jump_velocity - 3.08).abs() < 1e-4);
    assert!((sb.biped.run_forward - 2.25).abs() < 1e-4);
    assert_eq!(sb.grenades[0].id, "frag_grenade");
    assert_eq!(sb.grenades[1].id, "plasma_grenade");
    assert_eq!(sb.grenades[2].id, "claymore_grenade");
    assert_eq!(sb.grenades[3].id, "firebomb_grenade");
}

#[test]
fn guardian_physics_jump_walk_spawns_and_lifts() {
    let Some((bvh, meta, sb)) = load_real_guardian() else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    assert_eq!(lifts.len(), 4);

    // 1. All 69 spawns stay grounded for 1 second (30 ticks).
    for (i, sp) in meta.spawns.iter().enumerate() {
        let mut body = BipedBody::new(sp.position, sp.yaw);
        let input = PlayerInput {
            yaw: sp.yaw,
            ..Default::default()
        };
        for _ in 0..30 {
            step_biped_physics(
                &mut body,
                &input,
                &sb.biped,
                &bvh,
                &lifts,
                &[],
                Some(meta.kill_drop_top_z),
                0.0,
                0.0,
                None,
            );
        }
        assert!(body.grounded, "spawn {i} did not stay grounded");
        assert!(
            (body.pos.z - sp.position.z).abs() < 0.05,
            "spawn {i} drifted vertically: {} vs {}",
            body.pos.z,
            sp.position.z
        );
    }

    // 2. Jump apex test from spawn 0 (~1.10-1.17 WU).
    let sp0 = &meta.spawns[0];
    let mut body = BipedBody::new(sp0.position, sp0.yaw);
    let mut max_z = body.pos.z;
    for t in 0..50 {
        let input = PlayerInput {
            yaw: sp0.yaw,
            buttons: if t == 1 { BTN_JUMP } else { 0 },
            prev_buttons: 0,
            ..Default::default()
        };
        step_biped_physics(
            &mut body,
            &input,
            &sb.biped,
            &bvh,
            &lifts,
            &[],
            None,
            0.0,
            0.0,
            None,
        );
        max_z = max_z.max(body.pos.z);
    }
    let rise = max_z - sp0.position.z;
    assert!(
        (1.10..=1.18).contains(&rise),
        "jump apex rise {rise} out of expected [1.10, 1.18]"
    );

    // 3. Walk forward speed reaches ~2.25 WU/s on open floor.
    let mut walk_body = BipedBody::new(sp0.position, sp0.yaw);
    for _ in 0..20 {
        let input = PlayerInput {
            move_fwd: 1.0,
            yaw: sp0.yaw,
            ..Default::default()
        };
        step_biped_physics(
            &mut walk_body,
            &input,
            &sb.biped,
            &bvh,
            &lifts,
            &[],
            None,
            0.0,
            0.0,
            None,
        );
    }
    assert!(
        (walk_body.vel.xy_len() - 2.25).abs() < 0.15,
        "walk speed {} != ~2.25",
        walk_body.vel.xy_len()
    );

    // 4. All 4 Guardian lifts impart upward/outward launch velocity.
    for lift in &lifts {
        let active_field = lift
            .fields
            .iter()
            .filter(|f| f.direction_acc > 0.0 && f.direction_max_vel > 0.0)
            .min_by(|a, b| a.center.dist_sq(lift.position).total_cmp(&b.center.dist_sq(lift.position)))
            .unwrap();
        // Authored launch_volume_fast is the contact trigger, not the outgoing force.
        let start = lift.fields.iter().find(|f| f.marker_name == "up").unwrap();
        let mut lbody = BipedBody::new(start.center - Vec3::new(0.0, 0.0, 0.2), 0.0);
        lbody.grounded = false;
        let mut entered = false;
        let mut peak_speed = 0.0_f32;
        for _ in 0..10 {
            let ev = step_biped_physics(
                &mut lbody,
                &PlayerInput::default(),
                &sb.biped,
                &CollisionMesh::empty(),
                &lifts,
                &[],
                None,
                0.0,
                0.0,
                None,
            );
            entered |= ev.entered_lift;
            peak_speed = peak_speed.max(lbody.vel.dot(active_field.direction));
        }
        assert!(entered, "lift {} never triggered", lift.id);
        assert!(
            peak_speed > 1.0,
            "lift {} gave insufficient speed {peak_speed}",
            lift.id
        );
    }
}

#[test]
fn damage_bleedthrough_backsmack_lunge_and_clash() {
    let Some((_, _, sb)) = load_real_guardian() else {
        return;
    };
    let strike = &sb.damage_effects[sb.dmg_path_to_idx["objects\\weapons\\damage_effects\\strike_melee.damage_effect"]];
    let sniper = &sb.damage_effects[sb.dmg_path_to_idx["objects\\weapons\\rifle\\sniper_rifle\\damage_effects\\sniper_rifle_bullet.damage_effect"]];
    let br = &sb.damage_effects[sb.dmg_path_to_idx["objects\\weapons\\rifle\\battle_rifle\\damage_effects\\battle_rifle_bullet.damage_effect"]];
    let dash = &sb.damage_effects[sb.dmg_path_to_idx["objects\\weapons\\damage_effects\\dash_melee.damage_effect"]];
    let clang = &sb.damage_effects[sb.dmg_path_to_idx["objects\\weapons\\damage_effects\\clang_melee.damage_effect"]];

    // 70-pt exact depletion -> 0 body damage.
    let mut v1 = Vitality::new(&sb.biped);
    let o1 = apply_damage(&mut v1, &sb.biped, strike, 1.0, false, false, Some(0), 0.0, 1);
    assert!(o1.shield_broke);
    assert_eq!(v1.shield, 0.0);
    assert!((v1.body - 1.0).abs() < 1e-5);

    // 80-pt sniper head kill vs torso 35/45.
    let mut v_head = Vitality::new(&sb.biped);
    let o_head = apply_damage(&mut v_head, &sb.biped, sniper, 1.0, true, false, Some(0), 0.0, 1);
    assert!(o_head.killed && o_head.headshot_kill);
    let mut v_body = Vitality::new(&sb.biped);
    let o_body = apply_damage(&mut v_body, &sb.biped, sniper, 1.0, false, false, Some(0), 0.0, 1);
    assert!(!o_body.killed);
    assert!((v_body.body_points() - 35.0).abs() < 1e-4);

    // 11 + 1 BR headshot bleedthrough kill.
    let mut v_br = Vitality::new(&sb.biped);
    for _ in 0..11 {
        let o = apply_damage(&mut v_br, &sb.biped, br, 1.0, false, false, Some(0), 0.0, 1);
        assert!(!o.killed && !o.shield_broke);
    }
    assert!((v_br.shield_points() - 4.0).abs() < 1e-3);
    let o12 = apply_damage(&mut v_br, &sb.biped, br, 1.0, true, false, Some(0), 0.0, 2);
    assert!(o12.killed && o12.headshot_kill);

    // Back-smack 74 deg from behind kills vs 76 deg does not.
    let v_pos = Vec3::ZERO;
    let behind_74 = Vec3::new(-(74.0_f32.to_radians().cos()), 74.0_f32.to_radians().sin(), 0.0);
    // Wait: back-smack is within 75 deg of -facing, so dot < -cos(75) = dot(fwd, -180+74=106 deg) < -cos(75).
    // Let's test 106 deg (74 deg from straight behind) vs 104 deg (76 deg from straight behind)!
    let ang_74_from_back = (180.0 - 74.0_f32).to_radians();
    let ang_76_from_back = (180.0 - 76.0_f32).to_radians();
    let p_74 = Vec3::new(ang_74_from_back.cos(), ang_74_from_back.sin(), 0.0);
    let p_76 = Vec3::new(ang_76_from_back.cos(), ang_76_from_back.sin(), 0.0);
    assert!(is_back_smack(0.0, v_pos, p_74));
    assert!(!is_back_smack(0.0, v_pos, p_76));
    let _ = behind_74;

    let mut v_bs = Vitality::new(&sb.biped);
    let obs = apply_damage(&mut v_bs, &sb.biped, strike, 1.0, false, true, Some(0), 0.0, 1);
    assert!(obs.killed && obs.backsmack_kill);

    // Melee lunge range boundary: 1.04 ok vs 1.06 reject; sword 1.59 ok vs 1.61 reject.
    let eye = Vec3::new(0.0, 0.0, 0.62);
    let r = sb.biped.radius;
    let h = sb.biped.standing_height;
    let attacker=BipedBody::new(Vec3::ZERO,0.);
    for (range,sword,expected) in [(1.04,false,true),(1.06,false,false),(1.59,true,true),(1.61,true,false)]{
        let target=(1,Vec3::new(range+2.*r,0.,0.),r,h);
        let result=find_melee_lunge_target(&attacker,eye,r,sword,[target],|_|true);
        assert_eq!(result.is_some(),expected);
    }

    // Sword clash when both would die leaves both at 0.0001 body.
    let mut a = Vitality::new(&sb.biped);
    let mut d = Vitality::new(&sb.biped);
    a.shield = 0.0;
    d.shield = 0.0;
    a.body = 0.2;
    d.body = 0.2;
    let clash = resolve_melee_clash(
        &mut a,
        &mut d,
        &sb.biped,
        &sb.biped,
        dash,
        dash,
        true,
        Some(dash),
        0,
        1,
        10,
    );
    assert!(clash.clang_survived);
    assert!((a.body - 0.0001).abs() < 1e-6);
    assert!((d.body - 0.0001).abs() < 1e-6);
    let _ = clang;
}

#[test]
fn all_armory_weapons_and_special_mechanics() {
    let Some((bvh, meta, sb)) = load_real_guardian() else {
        return;
    };
    let sp0 = meta.spawns[0].position;
    let muzzle = sp0 + Vec3::new(0.0, 0.0, 0.62);
    let aim = Vec3::new(1.0, 0.0, 0.0);
    let target_pos = sp0 + Vec3::new(4.0, 0.0, 0.0);
    let units = [
        UnitSnapshot {
            id: 0,
            team: 0,
            pos: sp0,
            vel: Vec3::ZERO,
            yaw: 0.0,
            radius: sb.biped.radius,
            height: sb.biped.standing_height,
            head_z: sp0.z + sb.biped.standing_height - 0.19,
            alive: true,
            has_shields: true,
            enemies: -1,
        },
        UnitSnapshot {
            id: 1,
            team: 1,
            pos: target_pos,
            vel: Vec3::ZERO,
            yaw: std::f32::consts::PI,
            radius: sb.biped.radius,
            height: sb.biped.standing_height,
            head_z: target_pos.z + sb.biped.standing_height - 0.19,
            alive: true,
            has_shields: true,
            enemies: -1,
        },
    ];
    let mut rng = 12345u64;
    let mut next_id = 1u32;

    // 1. All 28 weapons fire cleanly without panic and consume ammo/battery/heat.
    for (name, _) in CANONICAL_WEAPONS {
        let wdef = &sb.weapons[sb.weapon_idx(name).unwrap()];
        let mut inst = WeaponInstance::new(wdef);
        let init_mag = inst.mag_loaded;
        let init_reserve = inst.reserve;
        let init_age = inst.age;
        let mut vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
        let mut projs = Vec::new();
        let mut eqs = Vec::new();
        let mut vfx = Vec::new();
        for t in 0..85 {
            let held = if wdef.id == "plasma_pistol" { t < 30 } else { t < 80 };
            step_weapon_firing(
                &mut inst,
                wdef,
                0,
                0,
                0,
                muzzle,
                aim,
                held,
                false,
                false,
                &sb,
                &bvh,
                &units,
                &mut vits,
                &mut eqs,
                &mut projs,
                &mut vfx,
                &mut next_id,
                &mut rng,
                t,
            );
        }
        if !wdef.is_melee_only {
            let consumed = inst.mag_loaded < init_mag
                || inst.reserve < init_reserve
                || inst.age > init_age
                || inst.heat > 0.0;
            assert!(consumed, "weapon {} failed to consume ammo/age/heat", wdef.id);
        }
    }

    // 2. BR fires 3-round burst.
    let br_def = &sb.weapons[sb.weapon_idx("battle_rifle").unwrap()];
    let mut br = WeaponInstance::new(br_def);
    let mut vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    let mut projs = Vec::new();
    let mut eqs = Vec::new();
    let mut vfx = Vec::new();
    for t in 0..6 {
        step_weapon_firing(
            &mut br,
            br_def,
            0,
            0,
            0,
            muzzle,
            aim,
            t == 0,
            false,
            false,
            &sb,
            &bvh,
            &units,
            &mut vits,
            &mut eqs,
            &mut projs,
            &mut vfx,
            &mut next_id,
            &mut rng,
            t,
        );
    }
    assert_eq!(br.mag_loaded, 33);
    assert_eq!(projs.len(), 3);

    // 3. Plasma Pistol overcharge strips full shield (no body dmg).
    let pp_def = &sb.weapons[sb.weapon_idx("plasma_pistol").unwrap()];
    let mut pp = WeaponInstance::new(pp_def);
    projs.clear();
    for t in 0..27 {
        step_weapon_firing(
            &mut pp,
            pp_def,
            0,
            0,
            0,
            muzzle,
            aim,
            t < 25,
            false,
            false,
            &sb,
            &bvh,
            &units,
            &mut vits,
            &mut eqs,
            &mut projs,
            &mut vfx,
            &mut next_id,
            &mut rng,
            t,
        );
    }
    assert_eq!(projs.len(), 1);
    let mut needles = Vec::new();
    let mut pools = Vec::new();
    let mut open_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    let open_units = [
        UnitSnapshot { pos: Vec3::ZERO, head_z: 0.54, ..units[0] },
        UnitSnapshot { pos: Vec3::new(3.0, 0.0, 0.0), head_z: 0.54, ..units[1] },
    ];
    projs[0].pos = Vec3::new(0.0, 0.0, 0.45);
    projs[0].vel = Vec3::new(12.0, 0.0, 0.0);
    for t in 0..15 {
        step_projectiles(
            Default::default(),
            &mut projs,
            &mut needles,
            &mut pools,
            &mut eqs,
            &sb,
            &CollisionMesh::empty(),
            &open_units,
            &mut open_vits,
            &mut vfx,
            &mut next_id,
            &mut rng,
            0,
            t,
        );
    }
    assert_eq!(open_vits[1].shield, 0.0);
    assert!((open_vits[1].body - 1.0).abs() < 1e-5);

    // 4. Needler supercombines on 8th needle.
    let needler_pidx = sb.weapons[sb.weapon_idx("needler").unwrap()].barrels[0]
        .projectile
        .unwrap();
    let mut n_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    let mut n_projs = Vec::new();
    for i in 0..8 {
        n_projs.push(Projectile {
            emitter: 0,
            id: 500 + i,
            def_idx: needler_pidx,
            owner: 0,
            team: 0,
            source_name: "Needler".to_string(),
            pos: Vec3::new(2.7, 0.0, 0.4),
            prev_pos: Vec3::new(2.7, 0.0, 0.4),
            vel: Vec3::new(11.0, 0.0, 0.0),
            age: 0.0,
            traveled: 0.0,
            phantom_flags: 0,
            fuse_started: false,
            fuse: Default::default(),
            attachment: None,
            anchored: false,
            anchor_normal: Vec3::UP, impact: None,
            target: Some(h3_sim::targeting::Target::Unit(1)),
            is_grenade: false, owner_predicts: false,
            grenade_idx: None,
            damage_scale: 1.0,
            bounce_count: 0,
            alive: true,
        });
    }
    for t in 0..20 {
        step_projectiles(
            Default::default(),
            &mut n_projs,
            &mut needles,
            &mut pools,
            &mut eqs,
            &sb,
            &CollisionMesh::empty(),
            &open_units,
            &mut n_vits,
            &mut vfx,
            &mut next_id,
            &mut rng,
            0,
            t,
        );
    }
    assert!(!n_vits[1].alive(), "Needler supercombine should kill");

    // 5. Shotgun reloads 1 shell & interrupts to fire.
    let sg_def = &sb.weapons[sb.weapon_idx("shotgun").unwrap()];
    let mut sg = WeaponInstance::new(sg_def);
    sg.mag_loaded = 4;
    sg.reserve = 10;
    assert!(sg.start_reload(sg_def));
    // 14 ticks of reload_enter, then key 13 of reload_continue_empty.
    for t in 0..27 {
        if t == 14 {
            assert_eq!((sg.mag_loaded, sg.reload_stage), (4, 3));
        }
        assert_eq!(sg.reserve, 10);
        step_weapon_firing(
            &mut sg,
            sg_def,
            0,
            0,
            0,
            muzzle,
            aim,
            false,
            false,
            false,
            &sb,
            &bvh,
            &units,
            &mut vits,
            &mut eqs,
            &mut projs,
            &mut vfx,
            &mut next_id,
            &mut rng,
            t,
        );
    }
    assert_eq!(sg.mag_loaded, 5);
    assert!(sg.reload_ticks > 0);
    // Interrupt reload by pressing trigger!
    projs.clear();
    step_weapon_firing(
        &mut sg,
        sg_def,
        0,
        0,
        0,
        muzzle,
        aim,
        true,
        false,
        false,
        &sb,
        &bvh,
        &units,
        &mut vits,
        &mut eqs,
        &mut projs,
        &mut vfx,
        &mut next_id,
        &mut rng,
        28,
    );
    assert_eq!(sg.reload_ticks, 0);
    assert_eq!(sg.mag_loaded, 4);
    assert_eq!(projs.len(), 15);

    // 6. Spartan Laser charges & fires beam to kill target.
    let sl_def = &sb.weapons[sb.weapon_idx("spartan_laser").unwrap()];
    let mut sl = WeaponInstance::new(sl_def);
    let mut sl_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    for t in 0..85 {
        step_weapon_firing(
            &mut sl,
            sl_def,
            0,
            0,
            0,
            Vec3::new(0.0, 0.0, 0.4),
            Vec3::new(1.0, 0.0, 0.0),
            t < 78,
            false,
            false,
            &sb,
            &CollisionMesh::empty(),
            &open_units,
            &mut sl_vits,
            &mut eqs,
            &mut projs,
            &mut vfx,
            &mut next_id,
            &mut rng,
            t,
        );
    }
    assert!(!sl_vits[1].alive(), "Spartan Laser beam should kill");

    // 7. Gravity Hammer deals AoE + deflects a free rocket.
    let gh_def = &sb.weapons[sb.weapon_idx("gravity_hammer").unwrap()];
    let gh_dmg = &sb.damage_effects[gh_def.hammer_aoe_damage.unwrap()];
    let rkt_pidx = sb.weapons[sb.weapon_idx("rocket_launcher").unwrap()].barrels[0]
        .projectile
        .unwrap();
    let mut free_projs = vec![Projectile {
        emitter: 0,
        id: 900,
        def_idx: rkt_pidx,
        owner: 1,
        team: 1,
        source_name: "Rocket Launcher".to_string(),
        pos: Vec3::new(0.8, 0.0, 0.4),
        prev_pos: Vec3::new(0.8, 0.0, 0.4),
        vel: Vec3::new(-8.0, 0.0, 0.0),
        age: 0.2,
        traveled: 1.0,
        phantom_flags: 0,
        fuse_started: false,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: false, owner_predicts: false,
        grenade_idx: None,
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    }];
    let mut gh_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    apply_gravity_hammer_wave(
        Vec3::new(0.0, 0.0, 0.4),
        Vec3::new(1.0, 0.0, 0.0),
        0,
        gh_dmg,
        &sb.biped,
        &sb,
        &CollisionMesh::empty(),
        &mut eqs,
        &[
            open_units[0],
            UnitSnapshot {
                pos: Vec3::new(0.6, 0.0, 0.0),
                ..open_units[1]
            },
        ],
        &mut gh_vits,
        &mut free_projs,
        &mut vfx,
        0,
        1,
    );
    assert!(gh_vits[1].shield < 1.0);
    assert!(free_projs[0].vel.x > 0.0, "rocket was not deflected forward");
}

#[test]
fn all_4_grenades_and_equipment_rules() {
    let Some((bvh, meta, sb)) = load_real_guardian() else {
        return;
    };
    let mut rng = 999u64;
    let mut next_id = 1u32;

    // 1. Frag hitting vertical wall does NOT start fuse until floor normal.z > 0.3!
    let sp0 = meta.spawns[0].position;
    let frag_idx = sb.grenade_idx("frag_grenade").unwrap();
    let mut projs = Vec::new();
    let mut needles = Vec::new();
    let mut pools = Vec::new();
    let mut eqs = Vec::new();
    let mut vfx = Vec::new();
    let mut vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];

    // Find a vertical wall near sp0 or synthesize a clean vertical wall + floor mesh.
    use h3_sim::bvh::CollisionTri;
    let box_tris = vec![
        // Floor at z=0
        CollisionTri::new(
            Vec3::new(-10.0, -10.0, 0.0),
            Vec3::new(10.0, -10.0, 0.0),
            Vec3::new(10.0, 10.0, 0.0),
            0,
            TRI_FLAG_SOLID,
        ),
        CollisionTri::new(
            Vec3::new(-10.0, -10.0, 0.0),
            Vec3::new(10.0, 10.0, 0.0),
            Vec3::new(-10.0, 10.0, 0.0),
            0,
            TRI_FLAG_SOLID,
        ),
        // Vertical wall at x=1.5 facing -x
        CollisionTri::new(
            Vec3::new(1.5, -5.0, 0.0),
            Vec3::new(1.5, -5.0, 5.0),
            Vec3::new(1.5, 5.0, 5.0),
            0,
            TRI_FLAG_SOLID,
        ),
        CollisionTri::new(
            Vec3::new(1.5, -5.0, 0.0),
            Vec3::new(1.5, 5.0, 5.0),
            Vec3::new(1.5, 5.0, 0.0),
            0,
            TRI_FLAG_SOLID,
        ),
    ];
    let test_world = CollisionMesh::new(box_tris);
    throw_grenade(
        frag_idx,
        0,
        0,
        Vec3::new(0.0, 0.0, 1.0),
        Vec3::new(1.0, 0.0, 0.0),
        &sb,
        &mut projs,
        &mut next_id,
    );
    // Step until wall hit (~5 ticks): fuse must remain false after wall bounce!
    let mut bounced_wall = false;
    let mut fused_after_floor = false;
    for t in 0..45 {
        step_projectiles(
            Default::default(),
            &mut projs,
            &mut needles,
            &mut pools,
            &mut eqs,
            &sb,
            &test_world,
            &[],
            &mut vits,
            &mut vfx,
            &mut next_id,
            &mut rng,
            0,
            t,
        );
        if let Some(p) = projs.first() {
            if p.bounce_count == 1 && !p.fuse_started {
                bounced_wall = true;
            }
            if p.fuse_started {
                fused_after_floor = true;
            }
        }
    }
    assert!(bounced_wall, "frag did not bounce off vertical wall without starting fuse");
    assert!(fused_after_floor, "frag never started fuse after floor hit");

    // Despawning alone does not prove that the projectile detonated.
    for (gid, sound) in [("frag_grenade","imp_frag_expl"), ("plasma_grenade","imp_plasma_expl_h3"),
        ("claymore_grenade","imp_claymore_expl"), ("firebomb_grenade","imp_firebomb_expl")] {
        let gidx = sb.grenade_idx(gid).unwrap();
        let mut gp = Vec::new();
        throw_grenade(
            gidx,
            0,
            0,
            Vec3::new(0.0, 0.0, 0.8),
            Vec3::new(1.0, 0.0, -0.2),
            &sb,
            &mut gp,
            &mut next_id,
        );
        vfx.clear();
        let mut detonations = 0;
        for t in 0..90 {
            let result = step_projectiles(
                Default::default(),
                &mut gp,
                &mut needles,
                &mut pools,
                &mut eqs,
                &sb,
                &test_world,
                &[],
                &mut vits,
                &mut vfx,
                &mut next_id,
                &mut rng,
                0,
                t,
            );
            detonations += impact::cues(&sb, &result.surface_hits).into_iter().filter(|&k| k == sound).count();
        }
        assert_eq!(detonations,1,"missing or repeated audio for {gid}");
        assert!(vfx.iter().any(|v| matches!(v.kind,h3_sim::weapons::VfxKind::Explosion) && v.radius>0.0));
        assert!(gp.is_empty(), "{gid} did not detonate within 3s");
    }
    assert!(!pools.is_empty(), "firebomb should leave persistent fire pools");

    // 3. Equipment tests: Bubble Shield, Regenerator, Power Drain, Overshield, Active Camo.
    let target_unit = UnitSnapshot {
        id: 1,
        team: 1,
        pos: Vec3::ZERO,
        vel: Vec3::ZERO,
        yaw: 0.0,
        radius: sb.biped.radius,
        height: sb.biped.standing_height,
        head_z: 0.54,
        alive: true,
        has_shields: true,
        enemies: -1,
    };

    // Bubble Shield blocks a BR bullet.
    let bs_idx = sb.equip_idx("bubbleshield").unwrap();
    let mut bs_eqs = vec![DeployedEquipment {
        activation_tick: 0,
        id: 1,
        equip_idx: bs_idx,
        owner: 1,
        team: 1,
        pos: Vec3::ZERO,
        vel: Vec3::ZERO,
        forward: Vec3::new(1.0, 0.0, 0.0),
        age: 0.0,
        duration: 20.0,
        arm_time: 0.0,
        shield_hp: 0.0,
        body_hp: 25.0,
        grounded: true,
        tripmine_ticks: 0,
        turret_cooldown: 0.0, turret_emitting: false,
        pulse_cooldown: 0.0,
        alive: true,
    }];
    let br_pidx = sb.weapons[sb.weapon_idx("battle_rifle").unwrap()].barrels[0]
        .projectile
        .unwrap();
    let mut bs_projs = vec![Projectile {
        emitter: 0,
        id: 200,
        def_idx: br_pidx,
        owner: 0,
        team: 0,
        source_name: "Battle Rifle".to_string(),
        pos: Vec3::new(-4.0, 0.0, 0.4),
        prev_pos: Vec3::new(-4.0, 0.0, 0.4),
        vel: Vec3::new(180.0, 0.0, 0.0),
        age: 0.0,
        traveled: 0.0,
        phantom_flags: 0,
        fuse_started: false,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: false, owner_predicts: false,
        grenade_idx: None,
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    }];
    let mut bs_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    step_projectiles(
        Default::default(),
        &mut bs_projs,
        &mut needles,
        &mut pools,
        &mut bs_eqs,
        &sb,
        &CollisionMesh::empty(),
        &[target_unit],
        &mut bs_vits,
        &mut vfx,
        &mut next_id,
        &mut rng,
        0,
        1,
    );
    assert!(bs_projs.is_empty(), "bubble shield must block bullet");
    assert!((bs_vits[1].shield - 1.0).abs() < 1e-5);

    // Regenerator clears shield stun.
    let reg_idx = sb.equip_idx("regenerator").unwrap();
    let mut reg_eqs = vec![DeployedEquipment {
        activation_tick: 0,
        id: 2,
        equip_idx: reg_idx,
        owner: 1,
        team: 1,
        pos: Vec3::ZERO,
        vel: Vec3::ZERO,
        forward: Vec3::new(1.0, 0.0, 0.0),
        age: 0.5,
        duration: 15.0,
        arm_time: 0.25,
        shield_hp: 0.0,
        body_hp: 100.0,
        grounded: true,
        tripmine_ticks: 0,
        turret_cooldown: 0.0, turret_emitting: false,
        pulse_cooldown: 0.0,
        alive: true,
    }];
    let mut reg_vit = Vitality::new(&sb.biped);
    reg_vit.shield = 0.2;
    reg_vit.shield_stun_ticks = 150;
    let reg_ev = step_equipment(
        &mut reg_eqs,
        &sb,
        &CollisionMesh::empty(),
        &[target_unit],
        &mut [Vitality::new(&sb.biped), reg_vit.clone()],
        &mut projs,
        &mut vfx,
        &mut next_id,
        0,
        1,
    );
    assert!(reg_ev.regen_units.contains(&1));
    step_vitality(&mut reg_vit, &sb.biped, true, DT);
    assert_eq!(reg_vit.shield_stun_ticks, 0);
    assert!(reg_vit.shield > 0.2);

    // Power Drain strips shield.
    let pd_idx = sb.equip_idx("powerdrain").unwrap();
    let mut pd_eqs = vec![DeployedEquipment {
        activation_tick: 0,
        id: 3,
        equip_idx: pd_idx,
        owner: 0,
        team: 0,
        pos: Vec3::new(0.5, 0.0, 0.0),
        vel: Vec3::ZERO,
        forward: Vec3::new(1.0, 0.0, 0.0),
        age: 0.5,
        duration: 6.5,
        arm_time: 0.25,
        shield_hp: 0.0,
        body_hp: 100.0,
        grounded: true,
        tripmine_ticks: 0,
        turret_cooldown: 0.0, turret_emitting: false,
        pulse_cooldown: 0.0,
        alive: true,
    }];
    let mut pd_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    for t in 0..35 {
        step_equipment(
            &mut pd_eqs,
            &sb,
            &CollisionMesh::empty(),
            &[target_unit],
            &mut pd_vits,
            &mut projs,
            &mut vfx,
            &mut next_id,
            0,
            t,
        );
    }
    assert!(pd_vits[1].shield < 0.99, "powerdrain did not drain shields");

    // Red temporarily changes resistance and shield capacity. Slayer
    // retains surplus vitality after expiry, then decays over 45 seconds.
    let config = sb.player_traits(0);
    let mut os_vit = Vitality::spawn(&sb.biped, &config, true, 0);
    os_vit.shield_stun_ticks = 120;
    os_vit.pickup_powerup(0, 0);
    assert_eq!(os_vit.shield_stun_ticks, 0);
    for tick in 0..150 {
        os_vit.update_player_traits(&config, false, tick);
        assert_eq!(os_vit.active_powerup, Some(h3_sim::swat::PowerupFlavor::Red));
        step_vitality(&mut os_vit, &sb.biped, false, DT);
        assert!(os_vit.shield <= 2.0);
    }
    assert_eq!(os_vit.shield, 2.0);
    for tick in 150..1501 {
        os_vit.update_player_traits(&config, false, tick);
        assert_eq!(os_vit.active_powerup, None);
        step_vitality(&mut os_vit, &sb.biped, false, DT);
        if tick == 824 { assert!((os_vit.shield - 1.5).abs() < 1e-4); }
    }
    assert_eq!(os_vit.shield, 1.0);

    // Player traits fade over four seconds in both directions. The
    // powerup expires on its configured tick even at high display rates.
    let mut camo_vit = Vitality::spawn(&sb.biped, &config, true, 0);
    camo_vit.pickup_powerup(1, 0);
    camo_vit.update_player_traits(&config, false, 0);
    assert_eq!(camo_vit.powerup_remaining_ticks, 900);
    assert_eq!(camo_vit.camo.strength,0.);
    for tick in 1..=1020 {
        camo_vit.update_player_traits(&config, false, tick);
        step_vitality(&mut camo_vit,&sb.biped,false,DT);
        let expected=match tick {
            1..=119=>tick as f32/120.,
            120..=899=>1.,
            _=>(1019.-tick as f32).max(0.)/120.,
        };
        assert!((camo_vit.camo.strength-expected).abs()<0.00001,"camo tick {tick}");
        assert_eq!(camo_vit.powerup_remaining_ticks,900_u32.saturating_sub(tick));
    }
    let _ = (bvh, sp0, GRAVITY);
}

fn load_guardian_sim(bot_count: u32, mode: u32, seed: u32) -> Option<Simulation> {
    let d = assets()?;
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta = fs::read(d.join("guardian_meta.json")).unwrap();
    let sandbox = fs::read(d.join("sandbox_data.json")).unwrap();
    let models = fs::read(d.join("models_manifest.json")).unwrap();
    Some(
        Simulation::from_packs(&coll, &meta, &sandbox, &models, bot_count, mode, seed)
            .expect("Simulation::from_packs failed"),
    )
}

fn test_round(sim:&Simulation, name:&str, origin:Vec3, forward:Vec3) -> Projectile {
    let sb=&sim.sandbox;
    let d=sb.weapons[sb.weapon_idx(name).unwrap()].barrels[0].projectile.unwrap();
    Projectile {
        id:77, emitter:0, def_idx:d, owner:0, team:0, source_name:name.into(),
        pos:origin, prev_pos:origin, vel:forward * sb.projectiles[d].initial_velocity,
        age:0.,traveled:0.,phantom_flags:0,fuse_started:false,fuse: Default::default(),
        attachment: None,anchored:false,anchor_normal:Vec3::UP,impact:None,
        target:None,is_grenade:false,owner_predicts:false,grenade_idx:None,damage_scale:1.,bounce_count:0,alive:true,
    }
}

#[test]
fn guardian_crates_receive_actual_projectile_impacts_and_remove_collision() {
    let Some(mut sim)=load_guardian_sim(0,4,145) else {return};
    assert_eq!(sim.scenery.len(),6);
    for object in 0..sim.scenery.len() {
        sim.reset_match(0,4,145);
        let instance=sim.meta.crates[object].extra["damage"]["instances"][0].as_u64().unwrap() as u32;
        let tri=*sim.world.tris.iter().filter(|t|t.instance==instance)
            .max_by(|a,b|a.normal.z.total_cmp(&b.normal.z)).unwrap();
        let origin=tri.centroid()+tri.normal*0.01;
        let ray = |world:&CollisionMesh|world.raycast(origin,-tri.normal,0.02)
            .map(|h|world.tris[h.tri_idx as usize].instance);
        assert_eq!(ray(&sim.world),Some(instance));
        let mut sounds=0;
        for _ in 0..50 {
            if sim.scenery[object].vitality>0. {
                sim.projectiles.push(test_round(&sim,"assault_rifle",origin,-tri.normal));
            }
            sim.step(DT);
            sounds+=sim.audio_events.iter().filter(|e|e.key=="cov_damage_large").count();
            if sim.scenery[object].respawn_tick.is_some() {break;}
        }
        assert!(sounds>0,"no detonation from instance {instance}");
        assert_ne!(ray(&sim.world),Some(instance));
        assert!(sim.vfx.iter().any(|v| matches!(v.kind,h3_sim::weapons::VfxKind::Explosion)));
        assert_eq!(sim.render_buf[sim.render_buf[17].to_bits() as usize+2*object],0.);
        sim.scenery[object].respawn_tick=Some(sim.sim_tick+1);
        sim.step(DT);
        assert_eq!(ray(&sim.world),Some(instance));
    }
}

#[test]
fn launcher_impacts_create_explosions_and_audio() {
    let Some(mut sim)=load_guardian_sim(0,4,45) else {return};
    let origin=sim.units[0].body.pos+Vec3::UP*0.35;
    for (name,sound,layers) in [("rocket_launcher","rocket_detonation",1), ("brute_shot","imp_brute_round_explode",1),
        ("flak_cannon","flak_detonation",1), ("missile_pod","h3_lrg_explosion",2)] {
        sim.reset_match(0,4,45);
        sim.projectiles.push(test_round(&sim,name,origin,-Vec3::UP));
        let mut heard=0;
        for _ in 0..8 {
            sim.step(DT);
            heard+=impact::cues(&sim.sandbox, &sim.surface_hits).into_iter().filter(|&k| k == sound).count();
            if heard>0 {break;}
        }
        assert_eq!(heard,layers,"missing impact for {name}");
        assert!(sim.vfx.iter().any(|v|matches!(v.kind,h3_sim::weapons::VfxKind::Explosion) && v.radius>0.));
        assert!(sim.units[0].vit.shield<1.,"{name} caused no radial damage");
    }
}

#[test]
fn navgraph_covers_guardian_and_lifts() {
    let Some((bvh, meta, sb)) = load_real_guardian() else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let t0 = std::time::Instant::now();
    let nav = NavGraph::build(&bvh, &meta, &lifts, &sb.biped);
    let elapsed_ms = t0.elapsed().as_millis();
    eprintln!(
        "NavGraph built in {elapsed_ms} ms: {} reachable nodes, {} lift edges",
        nav.nodes.len(),
        nav.nodes
            .iter()
            .flat_map(|n| &n.edges)
            .filter(|e| e.kind == NavEdgeKind::Lift)
            .count()
    );
    assert!(
        nav.nodes.len() >= 100,
        "too few reachable nav nodes: {}",
        nav.nodes.len()
    );
    let lift_edges = nav
        .nodes
        .iter()
        .flat_map(|n| &n.edges)
        .filter(|e| e.kind == NavEdgeKind::Lift)
        .count();
    assert!(lift_edges >= 1, "expected at least 1 lift edge");

    for (i, sp) in meta.spawns.iter().enumerate() {
        let ni = nav
            .nearest_node(sp.position)
            .unwrap_or_else(|| panic!("no nearest nav node for spawn {i}"));
        let d = nav.nodes[usize::from(ni)].pos.dist(sp.position);
        assert!(
            d <= 2.5,
            "spawn {i} too far from nearest reachable node: {d} WU"
        );
    }

    // Check multi-floor A* path across distant spawns.
    let mut path = Vec::new();
    let mut found_paths = 0usize;
    for pair in [(0, 10), (1, 20), (2, 35), (5, 50)] {
        if let (Some(a), Some(b)) = (
            nav.nearest_node(meta.spawns[pair.0].position),
            nav.nearest_node(meta.spawns[pair.1].position),
        ) {
            if nav.find_path(a, b, &mut path) && path.len() >= 2 {
                found_paths += 1;
            }
        }
    }
    assert!(found_paths >= 3, "expected multi-floor A* paths, got {found_paths}");
}

#[test]
fn character_pills_stop_at_each_other_stack_and_slide() {
    use h3_sim::physics::solve_character_contacts;
    let Some(mut sim) = load_guardian_sim(1, 0, 42) else { return };
    let b = &sim.sandbox.biped;
    let world = CollisionMesh::new(vec![]);
    let units = &mut sim.units[..2];
    let x = Vec3::new(1.0, 0.0, 0.0);
    units[0].body = BipedBody::new(Vec3::ZERO, 0.0);
    units[0].body.vel = Vec3::new(1.0, 0.5, 0.0);
    units[1].body = BipedBody::new(x*b.radius, 0.0);
    units[1].body.vel = -x;
    units[1].body.crouch_frac = 1.0;
    solve_character_contacts(units, b, &world);
    assert!(((units[1].body.pos - units[0].body.pos).x - 2.0*b.radius).abs() < 1.0e-5);
    assert_eq!(units[0].body.vel, Vec3::new(0.0, 0.5, 0.0));
    assert_eq!(units[1].body.vel, Vec3::ZERO);
    units[1].body.pos = units[0].body.pos + Vec3::UP*(b.standing_height-0.04);
    units[1].body.vel = -Vec3::UP;
    units[1].body.grounded = false;
    solve_character_contacts(units, b, &world);
    assert!(units[1].body.grounded);
    assert_eq!(units[1].body.vel, Vec3::ZERO);
    assert!((units[1].body.pos.z - b.standing_height).abs() < 1.0e-5);
    units[1].body = units[0].body.clone();
    solve_character_contacts(units, b, &world);
    assert!((units[0].body.pos - units[1].body.pos).len() >= b.radius*2.0-1.0e-5);
    units[1].alive = false;
    units[1].body.pos = units[0].body.pos;
    solve_character_contacts(units, b, &world);
    assert_eq!(units[1].body.pos, units[0].body.pos);
}

#[test]
fn full_sim_determinism_30_60_144() {
    let Some(d) = assets() else { return };
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta = fs::read(d.join("guardian_meta.json")).unwrap();
    let sandbox = fs::read(d.join("sandbox_data.json")).unwrap();
    let models = fs::read(d.join("models_manifest.json")).unwrap();

    let mut results = Vec::new();
    for hz in [30usize, 60, 144] {
        let mut sim = Simulation::from_packs(&coll, &meta, &sandbox, &models, 7, 0, 1337).unwrap();
        let dt = 1.0_f32 / hz as f32;
        let mut ticks_executed = 0u32;
        for _step_idx in 0..(5 * hz) {
            let cur_tick = sim.clock.tick();
            let yaw = 0.4 + ((cur_tick as f32) / 30.0) * 0.6;
            let btns = if (cur_tick / 30) % 2 == 0 {
                BTN_FIRE_PRIMARY
            } else {
                0
            };
            sim.set_player_input(1.0, 0.25, yaw, -0.05, btns, 0, -1, -1);
            ticks_executed += sim.step(dt);
        }
        assert_eq!(ticks_executed, 150, "hz={hz} did not execute 150 ticks");
        let u0 = &sim.units[0];
        let bot_kills: i32 = sim.units[1..].iter().map(|u| u.kills).sum();
        results.push((
            u0.body.pos.x.to_bits(),
            u0.body.pos.y.to_bits(),
            u0.body.pos.z.to_bits(),
            u0.body.vel.x.to_bits(),
            u0.body.vel.y.to_bits(),
            u0.body.vel.z.to_bits(),
            u0.vit.shield.to_bits(),
            bot_kills,
        ));
    }
    assert_eq!(results[0], results[1], "30 Hz vs 60 Hz diverged");
    assert_eq!(results[0], results[2], "30 Hz vs 144 Hz diverged");
}

#[test]
fn live_8_player_bot_match_60s() {
    let Some(mut sim) = load_guardian_sim(7, 0, 2025) else {
        return;
    };
    let manifest_bytes = fs::read(assets().unwrap().join("audio/manifest.json")).unwrap();
    let manifest: serde_json::Value = serde_json::from_slice(&manifest_bytes).unwrap();
    let mut valid_clips = manifest["clips"].as_object().unwrap().clone();
    if let Some(g) = manifest["groups"].as_object() {
        valid_clips.extend(g.clone());
    }
    let mut lift_activates = serde_json::Map::new();
    for name in ["match_audio", "seat_audio"] {
        let json=fs::read(assets().unwrap().join(name).join("manifest.json")).unwrap();
        let pack:serde_json::Value=serde_json::from_slice(&json).unwrap();
        valid_clips.extend(pack["groups"].as_object().unwrap().clone());
        if name == "match_audio" {
            if let Some(la) = pack["events"]["lift_activate"].as_object() {
                lift_activates.extend(la.clone());
            }
        }
    }
    let is_valid_audio_key = |k: &str| -> bool {
        if valid_clips.contains_key(k) {
            return true;
        }
        let parts: Vec<&str> = k.split('/').collect();
        match parts.as_slice() {
            ["footstep" | "jump" | "land" | "land_hard", mat] => {
                manifest["footsteps"].get(*mat).is_some()
            }
            ["reload", wid, _stage] => {
                manifest["fp_reload"].get(*wid).is_some() || valid_clips.contains_key("reload")
            }
            ["dryfire", wid] => {
                manifest["dryfire_map"].get(*wid).is_some() || valid_clips.contains_key("dryfire")
            }
            ["melee", wid, _kind] => {
                manifest["fp_melee"].get(*wid).is_some() || valid_clips.contains_key("melee_swing")
            }
            ["overheat", wid, _phase] => manifest["fp_overheat"].get(*wid).is_some(),
            ["grenade_throw" | "grenade_pickup" | "grenade_switch", idx] => {
                manifest["grenades"].get(*idx).is_some()
            }
            ["lift_activate", id] => {
                lift_activates.contains_key(*id) || valid_clips.contains_key("mancannon")
            }
            _ => false,
        }
    };

    let mut bot_travel = vec![0.0_f32; 7];
    let mut prev_bot_pos: Vec<Vec3> = sim.units[1..].iter().map(|u| u.body.pos).collect();
    let mut seen_audio_keys = Vec::new();

    for t in 0..1800 {
        let yaw = (t as f32) * 0.03;
        sim.set_player_input(0.5, 0.0, yaw, 0.0, 0, 0, -1, -1);
        let ran = sim.step(DT);
        assert_eq!(ran, 1);

        for (bi, u) in sim.units[1..].iter().enumerate() {
            assert!(
                u.body.pos.x.is_finite()
                    && u.body.pos.y.is_finite()
                    && u.body.pos.z.is_finite()
                    && u.body.vel.x.is_finite(),
                "NaN/Inf in bot {bi} at tick {t}"
            );
            let step_d = u.body.pos.dist(prev_bot_pos[bi]);
            if step_d < 3.0 {
                // Ignore respawn teleports.
                bot_travel[bi] += step_d;
            }
            prev_bot_pos[bi] = u.body.pos;
        }

        if t % 15 == 14 {
            let len = sim.build_hud_json();
            assert!(len > 100);
            let hud: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
            assert_eq!(hud["weapons_catalog"].as_array().unwrap().len(), CANONICAL_WEAPONS.len());
            assert_eq!(hud["equipment_catalog"].as_array().unwrap().len(), 12);
            for ev in hud["audio_events"].as_array().unwrap() {
                let k = ev["key"].as_str().unwrap().to_string();
                assert!(
                    is_valid_audio_key(&k),
                    "emitted unknown audio key: {k}"
                );
                if !seen_audio_keys.contains(&k) {
                    seen_audio_keys.push(k);
                }
            }
        }
    }

    let avg_travel = bot_travel.iter().sum::<f32>() / bot_travel.len() as f32;
    let total_kills: i32 = sim.units.iter().map(|u| u.kills).sum();
    eprintln!(
        "60s Guardian 8-player match: avg_bot_travel={avg_travel:.1} WU, total_kills={total_kills}, audio_keys={:?}",
        seen_audio_keys
    );
    assert!(
        avg_travel > 20.0,
        "bots did not traverse Guardian enough: avg_travel={avg_travel}"
    );
    assert!(
        total_kills >= 3,
        "expected active combat (>=3 kills), got {total_kills}"
    );

    // Check H3RF header magic and unit count.
    assert!(sim.render_buf.len() >= 16);
    assert_eq!(sim.render_buf[0].to_bits(), 0x46523348);
    assert_eq!(sim.render_buf[3].to_bits(), 8);
}

#[test]
fn sandbox_arsenal_and_powerup_wiring() {
    let Some(d) = assets() else { return };
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta = fs::read(d.join("guardian_meta.json")).unwrap();
    let sandbox = fs::read(d.join("sandbox_data.json")).unwrap();
    let models = fs::read(d.join("models_manifest.json")).unwrap();

    unsafe {
        let rc = sim_init(
            coll.as_ptr(),
            coll.len(),
            meta.as_ptr(),
            meta.len(),
            sandbox.as_ptr(),
            sandbox.len(),
            models.as_ptr(),
            models.len(),
            0,
            4,
            777,
        );
        assert_eq!(rc, 0, "sim_init must return 0 on success");
        assert!(sim_render_len() >= 36);
        assert!(!sim_render_ptr().is_null());

        // Exercise all 28 weapons via give_weapon_idx.
        for (idx, (wid, _)) in CANONICAL_WEAPONS.iter().enumerate() {
            sim_set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, idx as i32, -1);
            sim_step(DT);
            let hlen = sim_build_hud_json();
            assert!(hlen > 0);
            let hbytes = std::slice::from_raw_parts(sim_hud_json_ptr(), sim_hud_json_len());
            let hud: serde_json::Value = serde_json::from_slice(hbytes).unwrap();
            assert_eq!(hud["weapon"]["id"].as_str().unwrap(), *wid);
        }

        // Exercise all 12 equipment/powerups via give_equip_idx.
        for (idx, &eid) in CANONICAL_EQUIPMENT.iter().enumerate() {
            sim_set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, idx as i32);
            let _ran = sim_step(DT);
            let _hlen = sim_build_hud_json();
            let hbytes = std::slice::from_raw_parts(sim_hud_json_ptr(), sim_hud_json_len());
            let hud: serde_json::Value = serde_json::from_slice(hbytes).unwrap();

            if eid == "powerup_blue" {
                assert!(
                    hud["player"]["camo_active"] == true && (hud["player"]["camo"].as_f64().unwrap() - 1./120.).abs()<0.0001,
                    "powerup_blue must activate Active Camo"
                );
            } else if eid == "powerup_red" {
                // Step 60 ticks to overcharge to 3.0.
                for _ in 0..60 {
                    sim_set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
                    sim_step(DT);
                }
                let _ = sim_build_hud_json();
                let hb2 = std::slice::from_raw_parts(sim_hud_json_ptr(), sim_hud_json_len());
                let h2: serde_json::Value = serde_json::from_slice(hb2).unwrap();
                assert!(
                    h2["player"]["shield"].as_f64().unwrap() > 1.5,
                    "powerup_red must activate Overshield > 1.5"
                );
            } else if eid == "bubbleshield" {
                assert_eq!(hud["equipment"]["id"].as_str().unwrap(), "bubbleshield");
                // Deploy Bubble Shield with web USE_EQUIPMENT bit (1 << 9)
                sim_set_player_input(0.0, 0.0, 0.0, 0.0, 1 << 9, 0, -1, -1);
                let mut deployed_ticks = sim_step(DT);
                // The held object detaches at the motor's primary event, frame 12.
                sim_set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
                for _ in 0..12 {
                    let count = std::slice::from_raw_parts(sim_render_ptr(), 11)[9].to_bits();
                    assert_eq!(count, 0, "deployment before frame 12");
                    deployed_ticks += sim_step(DT);
                }
                let rptr = sim_render_ptr();
                let rlen = sim_render_len();
                let rf = std::slice::from_raw_parts(rptr, rlen);
                let eq_cnt = rf[9].to_bits() as usize;
                let eq_off = rf[10].to_bits() as usize;
                assert!(
                    eq_cnt >= 1,
                    "bubbleshield did not deploy (ticks={deployed_ticks}, alive={}, tick={})",
                    hud["alive"],
                    hud["tick"]
                );
                // Model indices shift when the Forge palette grows.
                let manifest: serde_json::Value = serde_json::from_slice(&models).unwrap();
                let meshes = &manifest["models"];
                let deployed_mesh = rf[eq_off + 7].round() as u64;
                assert_eq!(deployed_mesh, meshes["bubbleshield"]["mesh"].as_u64().unwrap());
                assert_ne!(deployed_mesh, meshes["bubbleshield_equipment"]["mesh"].as_u64().unwrap());
            }
        }

        assert_eq!(sim_reset_match(5, 1, 999), 0);
    }
}

#[test]
fn spawn_separation_and_malformed_packs() {
    let Some(d) = assets() else { return };
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta_bytes = fs::read(d.join("guardian_meta.json")).unwrap();
    let sandbox_bytes = fs::read(d.join("sandbox_data.json")).unwrap();
    let models_bytes = fs::read(d.join("models_manifest.json")).unwrap();

    // Empty spawns -> Err (no panic)
    let mut bad_meta: serde_json::Value = serde_json::from_slice(&meta_bytes).unwrap();
    bad_meta["spawns"] = serde_json::json!([]);
    assert!(GuardianMeta::parse(&serde_json::to_vec(&bad_meta).unwrap()).is_err());

    // Empty weapons -> Err (no panic)
    let mut bad_sb: serde_json::Value = serde_json::from_slice(&sandbox_bytes).unwrap();
    bad_sb["weapons"] = serde_json::json!({});
    assert!(SandboxData::parse(&serde_json::to_vec(&bad_sb).unwrap(), &models_bytes).is_err());

    // 8-player match has minimum initial spawn separation >= 1.5 WU
    let sim = Simulation::from_packs(&coll, &meta_bytes, &sandbox_bytes, &models_bytes, 7, 0, 42).unwrap();
    assert_eq!(sim.units.len(), 8);
    let mut min_sep = f32::INFINITY;
    for i in 0..sim.units.len() {
        for j in (i + 1)..sim.units.len() {
            min_sep = min_sep.min(sim.units[i].body.pos.dist(sim.units[j].body.pos));
        }
    }
    assert!(
        min_sep >= 1.5,
        "initial spawn separation too small: {min_sep} < 1.5"
    );

    // Mode 4 bots do NOT all spawn with Energy Swords
    let sim4 = Simulation::from_packs(&coll, &meta_bytes, &sandbox_bytes, &models_bytes, 7, 4, 42).unwrap();
    assert_eq!(
        sim4.sandbox.weapons[sim4.units[0].secondary.as_ref().unwrap().weapon_idx].id,
        "energy_blade"
    );
    for b in &sim4.units[1..] {
        assert_ne!(sim4.sandbox.weapons[b.primary.weapon_idx].id, "energy_blade");
    }
}

#[test]
fn all_4_lifts_safe_landings() {
    let Some((bvh, meta, sb)) = load_real_guardian() else {
        return;
    };
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let mut any_failed = false;
    for lift in &lifts {
        let entry_field = lift
            .fields
            .iter()
            .filter(|f| f.direction_acc > 0.0)
            .min_by(|a, b| a.center.dist_sq(lift.position).total_cmp(&b.center.dist_sq(lift.position)))
            .unwrap();
        let dir_yaw = entry_field.direction.y.atan2(entry_field.direction.x);
        for (_label, move_fwd) in [("neutral", 0.0_f32), ("forward", 1.0_f32)] {
            for offset in [Vec3::ZERO, Vec3::new(0.25, 0.0, 0.0), Vec3::new(0.0, 0.25, 0.0)] {
                let xy_base = if let Some(trigger) = lift.fields.iter().find(|f| f.marker_name == "up" && f.direction_acc == 0.0) {
                    trigger.center
                } else if entry_field.contains_point(lift.position + Vec3::new(0.0, 0.0, 0.2), 0.25) {
                    lift.position
                } else {
                    entry_field.center
                };
                let mut start = Vec3::new(xy_base.x + offset.x, xy_base.y + offset.y, xy_base.z + 0.1);
                if let Some((gz, _)) = bvh.ground_height_below(Vec3::new(start.x, start.y, xy_base.z + 2.0), 3.0) {
                    if gz > start.z {
                        start.z = gz + 0.05;
                    }
                }
                let mut body = BipedBody::new(start, dir_yaw);
                body.grounded = false;
                let input = PlayerInput {
                    move_fwd,
                    yaw: dir_yaw,
                    ..Default::default()
                };
                let mut landed = false;
                let mut hit_kill = false;
                let mut touched = false;
                for tick in 0..180 {
                    let ev = step_biped_physics(
                        &mut body,
                        &input,
                        &sb.biped,
                        &bvh,
                        &lifts,
                        &[],
                        Some(meta.kill_drop_top_z),
                        0.0,
                        0.0,
                        None,
                    );
                    if ev.hit_kill_z {
                        hit_kill = true;
                        break;
                    }
                    touched |= ev.entered_lift;
                    if tick > 15 && body.grounded && body.pos.z > meta.kill_drop_top_z + 0.5 {
                        landed = true;
                        break;
                    }
                }
                if !landed || hit_kill || !touched {
                    eprintln!("{} {_label} offset {offset:?} from {start:?} to {:?} velocity {:?}, touch {touched} kill {hit_kill}",lift.id,body.pos,body.vel);
                    any_failed = true;
                }
            }
        }
    }
    assert!(!any_failed, "one or more lifts failed safe landing");
}

#[test]
fn sword_power_follows_in_hand_timer_and_loose_battery() {
    use h3_sim::game::PickupKind;
    let Some(mut sim) = load_guardian_sim(0, 0, 117) else { return };
    let wi = sim.sandbox.weapon_idx("energy_blade").unwrap();
    let def = &sim.sandbox.weapons[wi];
    assert_eq!(def.turn_on_ticks, 21);
    sim.units[0].primary = WeaponInstance::new(def);
    // An action which replaces the ready animation must not reset the timer.
    sim.units[0].action_ticks = 0;
    sim.units[0].primary.equipped_ticks = 20;
    let powered = |sim: &mut Simulation| {
        sim.build_hud_json();
        let hud: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
        hud["player"]["powered_items"].as_u64().unwrap() & 1 != 0
    };
    sim.step(DT);
    assert!(!powered(&mut sim));
    sim.step(DT);
    assert!(powered(&mut sim));
    sim.units[0].primary.age = 1.0;
    assert!(!powered(&mut sim));
    sim.pickups.truncate(1);
    sim.pickups[0].kind = PickupKind::Weapon(wi);
    sim.pickups[0].active = true;
    for (age, expected) in [(None,0.),(Some(0.99),0.),(Some(1.),-1.)] {
        sim.pickups[0].age = age;
        sim.pack_render_frame();
        let offset = sim.render_buf[6].to_bits() as usize;
        assert_eq!(sim.render_buf[offset + 8], expected);
    }
}

#[test]
fn sword_reticle_matches_next_trigger_and_respects_cover(){
    use h3_sim::bvh::{CollisionTri,TRI_FLAG_SOLID};
    let Some(mut sim)=load_guardian_sim(1,0,117)else{return;};
    let wi=sim.sandbox.weapon_idx("energy_blade").unwrap();
    let r=sim.sandbox.biped.radius;
    // This fixture replaces the level triangles, including the crate indices.
    sim.scenery.clear();
    sim.lifts.clear();
    let tri=|a,b,c|CollisionTri::new(a,b,c,0,TRI_FLAG_SOLID);
    let base=Vec3::new(0.,0.,19.);
    let floor=tri(Vec3::new(-8.,-8.,19.),Vec3::new(8.,-8.,19.),Vec3::new(0.,10.,19.));
    let wall=tri(Vec3::new(0.8,-3.,18.),Vec3::new(0.8,0.,22.),Vec3::new(0.8,3.,18.));
    for (range,yaw,blocked,friend,empty,expected) in [
        (1.59,0.,false,false,false,true),
        (1.61,0.,false,false,false,false),
        (1.58,0.18,false,false,false,false),
        (1.20,0.,true,false,false,false),
        (1.20,0.,false,true,false,false),
        (1.20,0.,false,false,true,false),
        (0.90,0.,false,false,false,true),
    ] {
        sim.reset_match(1,if friend{1}else{0},117);
        sim.world=CollisionMesh::new(if blocked {vec![floor,wall]}else{vec![floor]});
        sim.brains[1]=None;
        sim.units[0].body=BipedBody::new(base,yaw);
        sim.units[1].body=BipedBody::new(base+Vec3::new(range+2.*r,0.,0.),0.);
        if friend{sim.units[1].team=sim.units[0].team;}
        sim.units[0].primary=WeaponInstance::new(&sim.sandbox.weapons[wi]);
        if empty{sim.units[0].primary.age=1.;}
        for fire in [false,true]{
            sim.set_player_input(0.,0.,yaw,0.,if fire{BTN_FIRE_PRIMARY}else{0},0,-1,-1);
            sim.step(DT);
            sim.build_hud_json();
            let data:serde_json::Value=serde_json::from_str(&sim.hud_json_buf).unwrap();
            assert_eq!(data["red_reticle"],expected&&!fire,"range {range} yaw {yaw} wall {blocked} team {friend} empty {empty} fire {fire}");
            if fire{
                assert_eq!(sim.units[0].action_kind==4,expected,"HUD and lunge diverged, range {range}, angle {yaw}");
            }
        }
    }
}

#[test]
fn close_melee_prefers_center_and_uses_the_ground_plane(){
    let mut body=BipedBody::new(Vec3::ZERO,0.);
    let r=0.12;
    let h=0.75;
    let eye=Vec3::new(0.,0.,0.62);
    let results=find_melee_lunge_target(&body,eye,r,true,
        [(1,Vec3::new(0.49,0.14,0.),r,h),(2,Vec3::new(0.68,0.,0.),r,h)],|_|true);
    assert_eq!(results.unwrap().0,2);
    let down=Vec3::new(0.72,0.,-0.58);
    body.pitch=-0.69;
    let accept=|body:&BipedBody|find_melee_lunge_target(body,eye,r,true,[(1,down,r,h)],|_|true).is_some();
    assert!(!accept(&body));
    body.ground_normal=Vec3::new(0.58,0.,0.72).normalize_or_zero();
    assert!(accept(&body),"slope-relative pitch");
    body.ground_normal=Vec3::UP;
    body.grounded=false;
    assert!(accept(&body),"airborne lunge");
}

#[test]
fn sword_and_hammer_primary_fire_and_empty_state() {
    let Some(mut sim) = load_guardian_sim(1, 0, 101) else {
        return;
    };
    let sword_idx = sim.sandbox.weapon_idx("energy_blade").unwrap();
    let hammer_idx = sim.sandbox.weapon_idx("gravity_hammer").unwrap();
    let rkt_pidx = sim.sandbox.weapons[sim.sandbox.weapon_idx("rocket_launcher").unwrap()].barrels[0]
        .projectile
        .unwrap();

    // Place bot 1 directly in front of unit 0 on open floor
    let base_pos = sim.units[0].body.pos;
    let aim_yaw = sim.units[0].body.yaw;
    let fwd = Vec3::new(aim_yaw.cos(), aim_yaw.sin(), 0.0);
    sim.units[1].body.pos = base_pos + fwd * 1.1;
    sim.units[1].body.prev_pos = sim.units[1].body.pos;
    sim.units[1].vit = Vitality::new(&sim.sandbox.biped);
    if let Some(ref mut b) = sim.brains[1] {
        b.on_respawn(sim.units[1].body.pos);
    }

    // 1. Powered Energy Sword primary fire kills
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[sword_idx]);
    sim.units[0].secondary = None;
    sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 1 << 0, 0, -1, -1);
    for _ in 0..10 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 0, 0, -1, -1);
    }
    assert!(!sim.units[1].alive || sim.units[0].kills >= 1, "Sword primary fire must attack and kill");

    // 2. Empty Energy Sword primary fire deals empty_damage (70 -> breaks shields, leaves body alive)
    for _ in 0..25 {
        sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    let cur_pos = sim.units[0].body.pos;
    sim.units[1].alive = true;
    sim.units[1].body.pos = cur_pos + fwd * 0.75;
    sim.units[1].body.prev_pos = sim.units[1].body.pos;
    sim.units[1].vit = Vitality::new(&sim.sandbox.biped);
    if let Some(ref mut b) = sim.brains[1] {
        b.on_respawn(sim.units[1].body.pos);
    }
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[sword_idx]);
    sim.units[0].primary.age = 1.0;
    sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 1 << 0, 0, -1, -1);
    for _ in 0..8 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 0, 0, -1, -1);
    }
    assert!(sim.units[1].alive && sim.units[1].vit.shield == 0.0, "Empty Sword should deal 70 shield dmg and NOT kill");

    // 3. Gravity Hammer primary fire consumes 0.0835 battery & additively deflects rocket
    sim.units[1].alive = false;
    for _ in 0..25 {
        sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    sim.units[0].alive = true;
    sim.units[0].vit = Vitality::new(&sim.sandbox.biped);
    sim.units[0].melee_remaining_ticks = 0;
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[hammer_idx]);
    let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
    sim.projectiles.push(Projectile {
        emitter: 0,
        id: 9999,
        def_idx: rkt_pidx,
        owner: 1,
        team: 1,
        source_name: "Rocket Launcher".to_string(),
        // The powered clip's primary keyframe is frame 4. Allow one more
        // tick of flight than the previous hard-coded 3-tick impact used.
        pos: eye + fwd * (1.0 + 8.0 * DT),
        prev_pos: eye + fwd * (1.0 + 8.0 * DT),
        vel: -fwd * 8.0 + Vec3::new(0.0, 0.0, 0.2),
        age: 0.2,
        traveled: 0.5,
        phantom_flags: 0,
        fuse_started: false,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: false, owner_predicts: false,
        grenade_idx: None,
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    });
    sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 1 << 0, 0, -1, -1);
    for _ in 0..10 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, aim_yaw, 0.0, 0, 0, -1, -1);
    }
    assert!((sim.units[0].primary.age - 0.0835).abs() < 1e-3, "Hammer must consume 0.0835 battery");
    if let Some(p) = sim.projectiles.iter().find(|p| p.id == 9999) {
        assert!(p.vel.dot(fwd) > 0.0, "Hammer must deflect rocket forward");
    }

    // 4. Real sword clang clears killed flags and leaves both alive at 0.0001 body
    let dash = &sim.sandbox.damage_effects[sim.sandbox.dmg_path_to_idx["objects\\weapons\\damage_effects\\dash_melee.damage_effect"]];
    let mut a = Vitality::new(&sim.sandbox.biped);
    let mut d = Vitality::new(&sim.sandbox.biped);
    a.shield = 0.0;
    d.shield = 0.0;
    a.body = 0.2;
    d.body = 0.2;
    let clash = resolve_melee_clash(&mut a, &mut d, &sim.sandbox.biped, &sim.sandbox.biped, dash, dash, true, Some(dash), 0, 1, 5);
    assert!(clash.clang_survived);
    assert!(!clash.attacker_outcome.killed && !clash.defender_outcome.killed);
    assert!((a.body - 0.0001).abs() < 1e-6 && (d.body - 0.0001).abs() < 1e-6);
}

#[test]
fn same_tick_aim_and_team_slayer_no_friendly_fire() {
    let Some(mut sim) = load_guardian_sim(1, 1, 202) else {
        return;
    };
    // Ensure unit 0 and unit 1 are on same team in Team Slayer (mode 1)
    sim.units[1].team = sim.units[0].team;
    let base_pos = sim.units[0].body.pos;
    let start_yaw = sim.units[0].body.yaw;
    let turned_yaw = start_yaw + std::f32::consts::FRAC_PI_2;
    let turned_fwd = Vec3::new(turned_yaw.cos(), turned_yaw.sin(), 0.0);

    // Put unit 1 at 6.0 WU right in front of new yaw, then turn 90 deg AND fire on SAME tick
    sim.units[1].body.pos = base_pos + turned_fwd * 6.0;
    sim.units[1].body.prev_pos = sim.units[1].body.pos;
    if let Some(ref mut b) = sim.brains[1] {
        b.on_respawn(sim.units[1].body.pos);
    }
    sim.set_player_input(0.0, 0.0, turned_yaw, 0.0, 1 << 0, 0, -1, -1);
    sim.step(DT);
    assert!(!sim.projectiles.is_empty(), "AR shot should spawn");
    let shot_dir = sim.projectiles[0].vel.normalize_or_zero();
    assert!(
        shot_dir.dot(turned_fwd) > 0.95,
        "Same-tick 90 deg turn shot must travel along new yaw (dot={})",
        shot_dir.dot(turned_fwd)
    );
    // Step more ticks: Team Slayer teammate shot must deal 0 damage!
    for _ in 0..10 {
        sim.set_player_input(0.0, 0.0, turned_yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert!((sim.units[1].vit.shield - 1.0).abs() < 1e-5, "Team Slayer friendly fire must deal 0 damage");
}

#[test]
fn shotgun_interrupt_heavy_speed_and_camo_reveal() {
    let Some(mut sim) = load_guardian_sim(0, 0, 303) else {
        return;
    };
    // 1. Shotgun reload interrupt respects fire_cooldown
    let sg_idx = sim.sandbox.weapon_idx("shotgun").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[sg_idx]);
    let yaw = sim.units[0].body.yaw;
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 0, 0, -1, -1);
    sim.step(DT);
    assert_eq!(sim.units[0].primary.mag_loaded, 5);
    assert!(sim.units[0].primary.fire_cooldown > 0.5);
    // Start reload (physics::BTN_RELOAD = 1 << 5) and try to interrupt before cooldown expires
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 5, 0, -1, -1);
    sim.step(DT);
    assert!(sim.units[0].primary.reload_ticks > 0);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 0, 0, -1, -1);
    sim.step(DT);
    assert!(sim.units[0].primary.reload_ticks > 0, "Must not interrupt reload before fire_cooldown <= 0");

    // 2. Heavy weapons move at ~1.35 WU/s with 3P chase camera behind Spartan
    let mg_idx = sim.sandbox.weapon_idx("machinegun_turret").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[mg_idx]);
    for _ in 0..20 {
        sim.set_player_input(1.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    let spd = sim.units[0].body.vel.xy_len();
    assert!((spd - 1.35).abs() < 0.15, "Heavy weapon speed {spd} != ~1.35");
    assert_eq!(sim.render_buf[HEADER + 7], 1.0, "Heavy weapon must set 3P camera flag");
    let cam_pos = Vec3::new(sim.render_buf[HEADER], sim.render_buf[HEADER+1], sim.render_buf[HEADER+2]);
    let fwd = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
    assert!((cam_pos - sim.units[0].body.pos).dot(fwd) < -0.1, "3P chase cam must be behind Spartan");

    // 3. Firing while camouflaged reduces camouflage strength
    let ar_idx = sim.sandbox.weapon_idx("assault_rifle").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
    let cfg = sim.sandbox.player_traits(sim.mode);
    sim.units[0].vit.pickup_powerup(1, sim.sim_tick);
    sim.units[0].vit.update_player_traits(&cfg, false, sim.sim_tick);
    for _ in 0..120 {
        step_vitality(&mut sim.units[0].vit,&sim.sandbox.biped,false,DT);
    }
    let before = sim.units[0].vit.camo.strength;
    assert!((before - 1.).abs()<0.0001);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 0, 0, -1, -1);
    sim.step(DT);
    assert!(sim.units[0].vit.camo.strength < before - 0.1, "Firing must reduce camouflage");

    // 4. powerup_yellow grants 1.5x speed for 10s (300 ticks)
    sim.units[0].vit.pickup_powerup(2, sim.sim_tick);
    sim.units[0].vit.update_player_traits(&cfg, false, sim.sim_tick);
    assert_eq!(sim.units[0].vit.powerup_remaining_ticks, 300);
    for _ in 0..20 {
        sim.set_player_input(1.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    let boosted = sim.units[0].body.vel.xy_len();
    assert!(boosted > 2.8, "powerup_yellow must grant 1.5x speed (~3.375), got {boosted}");
}

#[test]
fn determinism_20_30_60_144_fps() {
    let Some(d) = assets() else { return };
    let coll = fs::read(d.join("guardian_collision.bin")).unwrap();
    let meta = fs::read(d.join("guardian_meta.json")).unwrap();
    let sandbox = fs::read(d.join("sandbox_data.json")).unwrap();
    let models = fs::read(d.join("models_manifest.json")).unwrap();

    let mut results = Vec::new();
    for hz in [20usize, 30, 60, 144] {
        let mut sim = Simulation::from_packs(&coll, &meta, &sandbox, &models, 7, 0, 1337).unwrap();
        let dt = 1.0_f32 / hz as f32;
        let mut ticks_executed = 0u32;
        for step_idx in 0..(10 * hz) {
            let sec_bucket = step_idx / hz;
            let yaw = 0.4 + (sec_bucket as f32) * 0.5;
            let btns = if sec_bucket % 2 == 0 {
                BTN_FIRE_PRIMARY
            } else {
                0
            };
            sim.set_player_input(1.0, 0.25, yaw, -0.05, btns, 0, -1, -1);
            ticks_executed += sim.step(dt);
        }
        assert_eq!(ticks_executed, 300, "hz={hz} did not execute 300 ticks");
        let u0 = &sim.units[0];
        let bot_kills: i32 = sim.units[1..].iter().map(|u| u.kills).sum();
        results.push((
            u0.body.pos.x.to_bits(),
            u0.body.pos.y.to_bits(),
            u0.body.pos.z.to_bits(),
            u0.body.vel.x.to_bits(),
            u0.body.vel.y.to_bits(),
            u0.body.vel.z.to_bits(),
            u0.vit.shield.to_bits(),
            bot_kills,
        ));
    }
    assert_eq!(results[0], results[1], "20 Hz vs 30 Hz diverged");
    assert_eq!(results[1], results[2], "30 Hz vs 60 Hz diverged");
    assert_eq!(results[1], results[3], "30 Hz vs 144 Hz diverged");
}

#[test]
fn audit_regressions_cycle_barriers_camo_melee_spawn_seq() {
    let Some(d) = assets() else { return };

    // (a) Circular effect reference in SandboxData must terminate cleanly without stack overflow.
    let mut sdata = SandboxData::parse(
        &fs::read(d.join("sandbox_data.json")).unwrap(),
        &fs::read(d.join("models_manifest.json")).unwrap(),
    )
    .unwrap();
    sdata.tags.insert(
        "test\\cycle_a.effect".to_string(),
        serde_json::json!({
            "events": [{ "parts": [{ "type": "test\\cycle_b.effect" }] }]
        }),
    );
    sdata.tags.insert(
        "test\\cycle_b.effect".to_string(),
        serde_json::json!({
            "events": [{ "parts": [{ "type": "test\\cycle_a.effect" }] }]
        }),
    );
    // Keep the compiled material-response index in sync by injecting the
    // cycle into an existing projectile, then restore it before damage tests.
    let path = sdata.tags.keys().find(|k| k.ends_with(".projectile")).unwrap().clone();
    let original = sdata.tags[&path].clone();
    let obj = sdata.tags.get_mut(&path).unwrap().as_object_mut().unwrap();
    obj.insert("impact effect".into(), serde_json::json!(r"test\cycle_a.effect"));
    obj.remove("detonation effect (airborne)");
    obj.remove("detonation effect (ground)");
    if let Some(o) = obj.get_mut("object").and_then(|v| v.as_object_mut()) {
        o.remove("attachments");
    }
    assert!(
        CompiledSandbox::compile(&sdata).is_ok(),
        "Circular effect references must not overflow stack"
    );
    sdata.tags.insert(path, original);

    // (b) gravlift / regenerator do NOT block radial explosion damage while bubbleshield DOES.
    let sb = CompiledSandbox::compile(&sdata).unwrap();
    let rl_pidx = sb.weapons[sb.weapon_idx("rocket_launcher").unwrap()].barrels[0]
        .projectile
        .unwrap();
    let rl_didx = sb.projectiles[rl_pidx].detonation_damage.unwrap();
    let rl_dmg = &sb.damage_effects[rl_didx];
    let units = [
        UnitSnapshot {
            id: 0,
            team: 0,
            pos: Vec3::new(-5.0, 0.0, 0.0),
            vel: Vec3::ZERO,
            yaw: 0.0,
            radius: sb.biped.radius,
            height: sb.biped.standing_height,
            head_z: 0.54,
            alive: true,
            has_shields: true,
            enemies: -1,
        },
        UnitSnapshot {
            id: 1,
            team: 1,
            pos: Vec3::new(1.0, 0.0, 0.0),
            vel: Vec3::ZERO,
            yaw: 0.0,
            radius: sb.biped.radius,
            height: sb.biped.standing_height,
            head_z: 0.54,
            alive: true,
            has_shields: true,
            enemies: -1,
        },
    ];
    for non_barrier in ["gravlift", "regenerator"] {
        let eq_idx = sb.equip_idx(non_barrier).unwrap();
        let mut eqs = vec![DeployedEquipment {
        activation_tick: 0,
            id: 10,
            equip_idx: eq_idx,
            owner: 1,
            team: 1,
            pos: Vec3::new(0.4, 0.0, 0.0),
            vel: Vec3::ZERO,
            forward: Vec3::new(-1.0, 0.0, 0.0),
            age: 0.5,
            duration: 15.0,
            arm_time: 0.25,
            shield_hp: 0.0,
            body_hp: 100.0,
            grounded: true,
            tripmine_ticks: 0,
            turret_cooldown: 0.0, turret_emitting: false,
            pulse_cooldown: 0.0,
            alive: true,
        }];
        let mut vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
        let mut ev = Default::default();
        h3_sim::weapons::apply_radial_damage(
            Vec3::new(-0.2, 0.0, 0.4),
            0,
            Some("Rocket Launcher"),
            rl_dmg,
            &sb.biped,
            &sb,
            &CollisionMesh::empty(),
            &mut eqs,
            &units,
            &mut vits,
            0,
            1,
            &mut ev,
        );
        assert!(
            vits[1].shield < 1.0,
            "{non_barrier} must NOT block radial explosion damage"
        );
    }
    let bs_idx = sb.equip_idx("bubbleshield").unwrap();
    let mut bs_eqs = vec![DeployedEquipment {
        activation_tick: 0,
        id: 11,
        equip_idx: bs_idx,
        owner: 1,
        team: 1,
        pos: Vec3::new(2.5, 0.0, 0.0),
        vel: Vec3::ZERO,
        forward: Vec3::new(-1.0, 0.0, 0.0),
        age: 0.5,
        duration: 20.0,
        arm_time: 0.0,
        shield_hp: 0.0,
        body_hp: 25.0,
        grounded: true,
        tripmine_ticks: 0,
        turret_cooldown: 0.0, turret_emitting: false,
        pulse_cooldown: 0.0,
        alive: true,
    }];
    let mut bs_vits = vec![Vitality::new(&sb.biped), Vitality::new(&sb.biped)];
    let mut bs_ev = Default::default();
    h3_sim::weapons::apply_radial_damage(
        Vec3::new(-0.2, 0.0, 0.4),
        0,
        Some("Rocket Launcher"),
        rl_dmg,
        &sb.biped,
        &sb,
        &CollisionMesh::empty(),
        &mut bs_eqs,
        &units,
        &mut bs_vits,
        0,
        1,
        &mut bs_ev,
    );
    assert!(
        (bs_vits[1].shield - 1.0).abs() < 1e-5,
        "bubbleshield MUST block radial explosion damage"
    );

    // (c) Single AR shot applies camo_ding exactly once (not twice).
    let Some(mut sim) = load_guardian_sim(3, 0, 404) else {
        return;
    };
    let ar_idx = sim.sandbox.weapon_idx("assault_rifle").unwrap();
    let ar_ding = sim.sandbox.weapons[ar_idx].active_camo_ding;
    assert!(ar_ding > 0.05);
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar_idx]);
    let cfg = sim.sandbox.player_traits(sim.mode);
    sim.units[0].vit.pickup_powerup(1, sim.sim_tick);
    sim.units[0].vit.update_player_traits(&cfg, false, sim.sim_tick);
    for _ in 0..120 {
        step_vitality(&mut sim.units[0].vit,&sim.sandbox.biped,false,DT);
    }
    let before = sim.units[0].vit.camo.strength;
    assert!((before - 1.).abs()<0.0001);
    let yaw = sim.units[0].body.yaw;
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
    sim.step(DT);
    let expected_strength = (before - ar_ding).max(0.05) + DT / 4.;
    assert!(
        (sim.units[0].vit.camo.strength - expected_strength).abs() < 1e-4,
        "AR camo_ding must apply once: got {}, expected {}",
        sim.units[0].vit.camo.strength,
        expected_strength
    );

    // (d) Bot melee emits non-zero melee float in H3RF.
    sim.brains[1] = None;
    sim.units[1].input.buttons = h3_sim::physics::BTN_MELEE;
    sim.step(DT);
    let hdr_u32 = |idx: usize| sim.render_buf[idx].to_bits() as usize;
    let units_off = hdr_u32(4);
    let bot_melee_prog = sim.render_buf[units_off + UNIT_STRIDE + 15];
    assert!(
        bot_melee_prog > 0.0,
        "Bot melee must emit > 0.0 melee progress in H3RF, got {bot_melee_prog}"
    );

    // (e) spawn_seq increments on respawn while preserving inward facing.
    sim.build_hud_json();
    let hud1: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
    assert_eq!(hud1["player"]["spawn_seq"].as_u64(), Some(1));
    sim.units[0].alive = false;
    sim.units[0].respawn_timer = DT;
    sim.set_player_input(0.0, 0.0, -2.71828, 0.456, 0, 0, -1, -1);
    sim.step(DT);
    assert!(sim.units[0].alive);
    assert_eq!(sim.units[0].spawn_seq, 2);
    sim.build_hud_json();
    let hud2: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
    assert_eq!(hud2["player"]["spawn_seq"].as_u64(), Some(2));
    assert!(
        (sim.human_input.yaw - sim.units[0].body.yaw).abs() < 1e-5,
        "Respawn must preserve spawn yaw in human_input"
    );
    assert!(
        (sim.human_input.pitch - 0.0).abs() < 1e-5,
        "Respawn must reset pitch to 0.0"
    );
    assert!(
        (sim.render_buf[HEADER + 3] - sim.units[0].body.yaw).abs() < 1e-5,
        "H3RF camera yaw must match respawn yaw"
    );
}

#[test]
fn death_orbit_handles_input_once_per_display_frame() {
    let Some(mut sim)=load_guardian_sim(0,0,444) else {return};
    sim.units[0].vit.body=0.;
    sim.units[0].vit.shield=0.;
    sim.step(DT);
    let yaw=sim.units[0].body.yaw;
    let pitch=sim.units[0].body.pitch;
    let mut last=sim.render_buf[HEADER+3];
    for i in 1..=240 {
        sim.set_player_input(0.,0.,yaw+0.03*i as f32,pitch,0,0,-1,-1);
        sim.step(1./240.);
        let next=sim.render_buf[HEADER+3];
        assert!((h3_sim::damage::wrap_angle(next-last)-0.03).abs()<2e-5,"orbit frame {i}");
        last=next;
    }
    let heading=sim.render_buf[HEADER+3];
    sim.set_player_input(0.,0.,yaw+7.2,pitch+1.,0,0,-1,-1);
    sim.step(1./240.);
    assert!((sim.render_buf[HEADER+4]-0.2).abs()<1e-5);
    sim.set_player_input(0.,0.,yaw+7.2,pitch+0.98,0,0,-1,-1);
    sim.step(1./240.);
    assert!((sim.render_buf[HEADER+4]-0.18).abs()<1e-5);
    sim.set_player_input(0.,0.,yaw+7.2,pitch-1.,0,0,-1,-1);
    sim.step(1./240.);
    assert!((sim.render_buf[HEADER+4]+0.78).abs()<1e-5);
    let turn=sim.render_buf[HEADER+3];
    assert!((turn-heading).abs()<1e-5);
    sim.set_player_input(0.,1.,yaw+7.2,pitch-1.,0,0,-1,-1);
    sim.step(0.);
    assert_eq!(turn,sim.render_buf[HEADER+3]);
    sim.step(DT);
    assert!(sim.render_buf[HEADER+3]>turn);
    sim.units[0].respawn_timer=DT;
    sim.step(DT);
    assert!(sim.units[0].alive && sim.dead_camera.is_none());
    assert_eq!(sim.render_buf[HEADER+4],0.);
}

#[test]
fn death_never_replays_last_stride_and_respawn_cuts_cleanly() {
    let Some(mut sim) = load_guardian_sim(0, 0, 444) else { return };
    let yaw = sim.units[0].body.yaw;
    for _ in 0..8 {
        sim.set_player_input(1., 0., yaw, 0., 0, 0, -1, -1);
        sim.step(DT);
    }
    sim.units[0].vit.body = 0.0;
    sim.units[0].vit.shield = 0.0;
    sim.units[0].screen_shake = 1.0;
    sim.units[0].recoil_kick = 1.0;
    sim.step(DT);
    assert!(!sim.units[0].alive);
    assert!(sim.dead_camera.is_some());
    let death = sim.units[0].body.pos;
    assert_eq!(death,sim.units[0].body.prev_pos);
    let mut rest = None;
    let mut changes=0;
    let mut last = sim.render_buf[HEADER..HEADER + 5].to_vec();
    for i in 0..(240*3) {
        sim.set_player_input(0.,0.,yaw,0.,0,0,-1,-1);
        sim.step(1./240.);
        let f = &sim.render_buf;
        let off = f[4].to_bits() as usize;
        assert_eq!(&f[off..off+3],&[death.x,death.y,death.z]);
        assert_eq!(&f[HEADER+8..HEADER+10],&[0.,0.]);
        let cam = &f[HEADER..HEADER+5];
        if cam != last { changes+=1; }
        if i >= 400 {
            let still=rest.get_or_insert_with(||cam.to_vec());
            // Switching directors at the idle timeout normalizes yaw into
            // [0,2pi] and back. This allows one f32 rounding, no drift.
            assert!(cam.iter().zip(still.iter()).all(|(x,y)|(x-y).abs()<2e-6),
                "death camera moved after settling on frame {i}: {still:?} -> {cam:?}");
        }
        last.copy_from_slice(cam);
    }
    assert!(changes>280,"death view was quantized to {changes} poses");
    sim.units[0].respawn_timer = DT;
    sim.step(DT);
    assert!(sim.units[0].alive && sim.dead_camera.is_none());
    assert_eq!(sim.render_buf[HEADER+7],0.);
    assert_eq!(sim.units[0].body.prev_pos,sim.units[0].body.pos);
}

#[test]
fn smooth_zoom_fov_interpolation() {
    use h3_sim::seat_camera::{SeatCameraInput, SeatCameraState};
    let Some(mut sim) = load_guardian_sim(0, 2, 505) else { return };
    let br = sim.sandbox.weapon_idx("battle_rifle").unwrap();
    let base = sim.sandbox.biped.fov_rad;
    let duration = sim.sandbox.weapons[br].zoom_time_s;
    let yaw = sim.units[0].body.yaw;
    assert!((duration - 0.2).abs() < f32::EPSILON);
    for hz in [30,60,120,144] {
        sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[br]);
        let mut director=SeatCameraState::new();
        let mut io=SeatCameraInput{unit_fov:base, default_fov:base,
            weapon_fov_change_time:duration,look_yaw:yaw,dt:0.,..Default::default()};
        let _=director.step(&io,&[],None,None);
        let dt=1.0/hz as f32;
        io.dt=dt;
        io.refresh_rate=hz;
        io.frame_interpolation=1;
        for (button,level,mag) in [(0,-1.,1.),(BTN_ZOOM,0.,2.),(BTN_ZOOM,-1.,1.)] {
            let mut previous=sim.render_buf[HEADER+5];
            let mut moving=0;
            let mut changed=false;
            for i in 0..hz/2 {
                sim.set_player_input(0.,0.,yaw,0.,if i==0 {button} else {0},0,-1,-1);
                let ticks=sim.step(dt);
                if ticks>0 && !changed {
                    io.zoom_level=level as i32;
                    io.zoom_magnification=mag;
                    changed=true;
                }
                let fov=sim.render_buf[HEADER+5];
                let expected=director.step(&io,&[],None,None).horizontal_fov;
                assert!((fov-expected).abs()<2e-6,
                    "observer zoom {hz} Hz level {level} frame {i}: {fov} vs {expected}");
                if mag>1. {assert!(fov<=previous+1e-6)} else {assert!(fov>=previous-1e-6)}
                if (fov-previous).abs()>1e-6 { moving+=1; }
                previous=fov;
            }
            assert_eq!(sim.render_buf[HEADER+6],level);
            assert!((previous-base/mag).abs()<1e-5);
            if button!=0 {assert!(moving>=hz/7,"{moving} moving frames at {hz} Hz");}
        }
    }
}

#[test]
fn authoritative_h3rf_unit_animation_state() {
    // Verify all 8 weapon stance classes.
    assert_eq!(weapon_stance_class("assault_rifle", false), 0);
    assert_eq!(weapon_stance_class("battle_rifle", false), 0);
    assert_eq!(weapon_stance_class("magnum", false), 1);
    assert_eq!(weapon_stance_class("needler", false), 1);
    assert_eq!(weapon_stance_class("smg", true), 2);
    assert_eq!(weapon_stance_class("magnum", true), 2);
    assert_eq!(weapon_stance_class("energy_blade", false), 3);
    assert_eq!(weapon_stance_class("gravity_hammer", false), 4);
    assert_eq!(weapon_stance_class("rocket_launcher", false), 5);
    assert_eq!(weapon_stance_class("spartan_laser", false), 5);
    assert_eq!(weapon_stance_class("flak_cannon", false), 5);
    assert_eq!(weapon_stance_class("brute_shot", false), 6);
    assert_eq!(weapon_stance_class("sentinel_gun", false), 6);
    assert_eq!(weapon_stance_class("flamethrower", false), 7);
    assert_eq!(weapon_stance_class("machinegun_turret", false), 7);
    assert_eq!(weapon_stance_class("plasma_cannon", false), 7);
    assert_eq!(weapon_stance_class("missile_pod", false), 7);

    let Some(mut sim) = load_guardian_sim(1, 4, 606) else {
        return;
    };
    let u0_row = |s: &Simulation| -> Vec<f32> {
        let uoff = s.render_buf[4].to_bits() as usize;
        s.render_buf[uoff..uoff + UNIT_STRIDE].to_vec()
    };

    let yaw = sim.units[0].body.yaw;

    // 1. Grounded & velocity & weapon_class (mode 4 starts with BR = class 0).
    let r0 = u0_row(&sim);
    assert_eq!(r0[20], 1.0, "initially grounded");
    assert_eq!(r0[24], 0.0, "BR weapon_class == 0 (rifle)");

    // 2. Primary shot increments fire_seq ([25]).
    let prev_fire = r0[25];
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_PRIMARY, 0, -1, -1);
    sim.step(DT);
    let r_shot = u0_row(&sim);
    assert_eq!(r_shot[25], prev_fire + 1.0, "fire_seq must increment on primary shot");

    // 3. Reload sets reload_progress > 0 ([27]) and reload_stage == 1 in hud player.
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_RELOAD, 0, -1, -1);
    sim.step(DT);
    let r_reload = u0_row(&sim);
    assert!(r_reload[27] > 0.0 && r_reload[27] <= 1.0, "reload_progress must be > 0 during reload, got {}", r_reload[27]);
    sim.build_hud_json();
    let hud_reload: serde_json::Value = serde_json::from_str(&sim.hud_json_buf).unwrap();
    assert_eq!(hud_reload["player"]["reload_stage"].as_u64(), Some(1));
    assert_eq!(hud_reload["player"]["fire_seq"].as_u64(), Some(1));

    // Finish reload.
    for _ in 0..70 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    assert_eq!(u0_row(&sim)[27], 0.0);

    // 4. Dual-wielding sets weapon_class == 2 and left shot increments dual_fire_seq ([26]).
    let smg_idx = sim.sandbox.weapon_idx("smg").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[smg_idx]);
    sim.units[0].dual = Some(WeaponInstance::new(&sim.sandbox.weapons[smg_idx]));
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_FIRE_LEFT, 0, -1, -1);
    sim.step(DT);
    let r_dual = u0_row(&sim);
    assert_eq!(r_dual[24], 2.0, "dual weapon_class == 2");
    assert_eq!(r_dual[26], 1.0, "dual_fire_seq must increment on left-hand shot");
    sim.units[0].dual = None;

    // 5. Grenade throw sets action_kind == 5.
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_GRENADE, 0, -1, -1);
    sim.step(DT);
    let r_gren = u0_row(&sim);
    assert_eq!(r_gren[28], 5.0, "grenade throw action_kind == 5");
    assert!(r_gren[29] > 0.0, "action_progress > 0 during grenade throw");

    // Motor actions cannot overlap. Do not consume the held equipment
    // until the grenade action has finished and another use is requested.
    let grenade_item = sim.units[0].equipment;
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_EQUIP, 0, -1, -1);
    sim.step(DT);
    assert_eq!(u0_row(&sim)[28], 5.0);
    assert_eq!(sim.units[0].equipment, grenade_item);
    for _ in 0..38 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }

    // 6. Equipment deploy sets action_kind == 6.
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_EQUIP, 0, -1, -1);
    sim.step(DT);
    let r_equip = u0_row(&sim);
    assert_eq!(r_equip[28], 6.0, "equipment deploy action_kind == 6");
    assert!(r_equip[29] > 0.0);
    for _ in 0..42 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }

    // 7. Melee (no lunge target) sets action_kind == 3, and Sword lunge sets action_kind == 4.
    sim.units[1].body.pos = sim.units[0].body.pos + Vec3::new(10.0, 10.0, 0.0);
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_MELEE, 0, -1, -1);
    sim.step(DT);
    assert_eq!(u0_row(&sim)[28], 3.0, "non-lunge melee action_kind == 3");
    for _ in 0..30 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }

    let sword_idx = sim.sandbox.weapon_idx("energy_blade").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[sword_idx]);
    let fwd = sim.units[0].body.horizontal_forward();
    sim.units[1].body.pos = sim.units[0].body.pos + fwd * 1.4;
    sim.units[1].alive = true;
    sim.brains[1] = None;
    sim.units[1].input = PlayerInput::default();
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_MELEE, 0, -1, -1);
    sim.step(DT);
    let r_lunge = u0_row(&sim);
    assert_eq!(r_lunge[24], 3.0, "energy_blade weapon_class == 3");
    assert_eq!(r_lunge[28], 4.0, "melee lunge action_kind == 4");

    // Clear melee action, then jump & land to test action_kind == 7 or 8.
    for _ in 0..35 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
    }
    sim.set_player_input(0.0, 0.0, yaw, 0.0, BTN_JUMP, 0, -1, -1);
    sim.step(DT);
    let r_air = u0_row(&sim);
    assert_eq!(r_air[20], 0.0, "airborne unit must report grounded == 0.0");
    assert!(r_air[23] > 1.0, "jumping unit must report positive vel_z");

    let mut saw_land_action = false;
    for _ in 0..45 {
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        sim.step(DT);
        let r = u0_row(&sim);
        if r[20] == 1.0 && (r[28] == 7.0 || r[28] == 8.0) {
            saw_land_action = true;
            assert!(r[29] > 0.0);
            break;
        }
    }
    assert!(saw_land_action, "landing from jump must emit action_kind 7 or 8");
}

#[test]
fn animated_reticle_checks_zoom_occlusion_charge_and_head() {
    use h3_sim::bvh::{CollisionTri,TRI_FLAG_SOLID};
    let Some(mut sim)=load_guardian_sim(1,0,117)else{return;};
    sim.world=CollisionMesh::new(vec![]);
    let eye=Vec3::new(0.,0.,19.);
    let dir=Vec3::new(1.,0.,0.);
    let br=sim.sandbox.weapon_idx("battle_rifle").unwrap();
    sim.units[0].primary=WeaponInstance::new(&sim.sandbox.weapons[br]);
    let targets=sim.sandbox.biped.targets.clone();
    let count=targets.len();
    assert_eq!(count,4);
    let head=targets.iter().position(|t| t.flags&4!=0).unwrap();
    let torso=targets.iter().position(|t| t.points.len()==2 && t.relevance>0.).unwrap();
    let pose=|x:f32,up:f32|{
        let mut points=vec![Vec3::ZERO;count*4];
        for (i,t) in targets.iter().enumerate(){
            for (p,offset) in t.points.iter().enumerate() {
                // Face the observer. At full score the nearer target wins
                // compare_targets, so pose orientation matters here.
                points[(count+i)*2+p]=eye+Vec3::new(x-offset.bind.x,-offset.bind.y,up+offset.bind.z);
            }
        }
        points
    };
    let at_head=pose(3.,-targets[head].points[0].bind.z);
    let at_chest=pose(2.,-0.5*(targets[torso].points[0].bind.z+targets[torso].points[1].bind.z));
    let beyond=pose(22.,-0.5);
    let away=pose(3.,1.0);
    assert_eq!(sim.view_reticle(eye,dir,&at_head),5,"on head");
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),1,"inside the moving torso capsule");
    assert_eq!(sim.view_reticle(eye,dir,&away),0,"off target");
    assert_eq!(sim.view_reticle(eye,dir,&beyond),0,"outside unzoomed range");
    sim.set_player_input(0.,0.,0.,0.,BTN_ZOOM,0,-1,-1);
    sim.step(DT);
    assert_eq!(sim.units[0].zoom.magnification,2.);
    assert_eq!(sim.view_reticle(eye,dir,&beyond),1,"within 2x range");
    sim.units[0].zoom.clear_level();
    sim.units[0].team=0;
    sim.units[1].team=0;
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),2,"teammate");
    sim.units[1].team=1;
    sim.units[1].vit.camo.strength=0.9;
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),0,"camouflage");
    sim.units[1].vit.camo.strength=0.;
    let pp=sim.sandbox.weapon_idx("plasma_pistol").unwrap();
    sim.units[0].primary=WeaponInstance::new(&sim.sandbox.weapons[pp]);
    sim.units[0].primary.charging=true;
    sim.units[0].primary.charge_ticks=23;
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),1,"charging");
    sim.units[0].primary.charge_ticks=24;
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),9,"fully charged");
    assert_eq!(sim.view_reticle(eye,dir,&pose(11.,-0.5)),1,"charged but in falloff");
    sim.world=CollisionMesh::new(vec![CollisionTri::new(
        Vec3::new(0.8,-3.,18.),Vec3::new(0.8,0.,22.),Vec3::new(0.8,3.,18.),0,TRI_FLAG_SOLID)]);
    assert_eq!(sim.view_reticle(eye,dir,&at_chest),0,"covered");
}
