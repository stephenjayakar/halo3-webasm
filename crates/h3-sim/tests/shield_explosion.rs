//! Repeatable native verification of Halo 3 shield depletion / death shield explosion
//! (`source/objects/damage.cpp`: `object_kill`, `object_deplete_shield_internal`;
//! `mp_masterchief.model` -> `objects/characters/masterchief/fx/shield/shield_collapse.effect`).

use h3_sim::{
    clock::DT,
    damage::{apply_damage, Vitality},
    frame::UNIT_STRIDE,
    game::Simulation,
    math::Vec3,
    powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED,
    swat::{MODE_FFA_SWAT, MODE_TEAM_SWAT},
    weapons::{VfxKind, WeaponInstance},
};
use std::path::Path;

fn load_match(map: &str, bots: u32, mode: u32, seed: u32) -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let get = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let mut sim = Simulation::from_packs(
        &get(&format!("{map}_collision.bin")),
        &get(&format!("{map}_meta.json")),
        &get("sandbox_data.json"),
        &get("models_manifest.json"),
        bots,
        mode,
        seed,
    )
    .unwrap();
    sim.brains.iter_mut().for_each(|b| *b = None);
    sim
}

fn h3rf_vfx_kinds(sim: &Simulation) -> Vec<(f32, [f32; 3], f32)> {
    let f = &sim.render_buf;
    let count = f[11].to_bits() as usize;
    let off = f[12].to_bits() as usize;
    (0..count)
        .map(|i| {
            let o = off + i * 13;
            (f[o + 11], [f[o], f[o + 1], f[o + 2]], f[o + 9])
        })
        .collect()
}

fn h3rf_unit_shield_flash(sim: &Simulation, unit_idx: usize) -> f32 {
    let f = &sim.render_buf;
    let off = f[4].to_bits() as usize;
    f[off + unit_idx * UNIT_STRIDE + 14]
}

fn step_idle(sim: &mut Simulation, yaw: f32) {
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
    sim.step(DT);
}

#[test]
fn non_fatal_shield_break_emits_torso_vfx_listener_audio_and_respects_camera_mode() {
    let mut sim = load_match("guardian", 2, 0, 117);
    let yaw = sim.units[0].body.yaw;
    let fwd = Vec3::new(yaw.cos(), yaw.sin(), 0.0);

    // Place unit 1 directly in front of unit 0 facing unit 0 (front melee = 70 shield dmg, non-fatal).
    let base_pos = sim.units[0].body.pos;
    let target_pos = base_pos + fwd * 0.7;
    sim.units[1].body.pos = target_pos;
    sim.units[1].body.prev_pos = target_pos;
    sim.units[1].body.yaw = yaw + std::f32::consts::PI;
    sim.units[1].body.prev_yaw = sim.units[1].body.yaw;
    sim.units[1].input.yaw = sim.units[1].body.yaw;
    sim.units[1].vit = Vitality::new(&sim.sandbox.biped);
    sim.vfx.clear();
    sim.audio_events.clear();

    // Melee strike (BTN_MELEE = 1 << 4) from unit 0 onto unit 1's front.
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 4, 0, -1, -1);
    let mut saw_vfx = None;
    let mut saw_world_audio = false;
    let mut saw_h3rf_kind7 = false;
    for _ in 0..10 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        if saw_vfx.is_none() {
            if let Some(v) = sim
                .vfx
                .iter()
                .find(|v| matches!(v.kind, VfxKind::ShieldDepletion(1)))
            {
                saw_vfx = Some(v.clone());
                saw_h3rf_kind7 = h3rf_vfx_kinds(&sim)
                    .iter()
                    .any(|&(k, _, rad)| (k - 7.0).abs() < 1e-4 && (rad - 0.75).abs() < 1e-4);
            }
        }
        if sim
            .audio_events
            .iter()
            .any(|e| e.key == "shield_depleted" && e.pos.is_some())
        {
            saw_world_audio = true;
        }
    }

    assert!(sim.units[1].alive, "front melee must not kill a full-shield unit");
    assert_eq!(sim.units[1].vit.shield, 0.0);
    let vfx = saw_vfx.expect("non-fatal shield break must emit ShieldDepletion VFX");
    let expected_torso = sim.units[1].body.pos + Vec3::new(0.0, 0.0, 0.45);
    assert!(
        vfx.pos.dist(expected_torso) < 0.25,
        "shield depletion VFX must spawn at victim torso: got {:?}, expected ~{:?}",
        vfx.pos,
        expected_torso
    );
    assert!((vfx.radius - 0.75).abs() < 1e-4);
    assert!((vfx.max_ttl - 0.35).abs() < 1e-4);
    assert!(saw_h3rf_kind7, "remote shield depletion must pack as H3RF kind 7");
    assert!(!saw_world_audio, "remote shield depletion must not leak HUD audio");

    // Local player non-fatal shield break in 1P: emits ShieldDepletion(0) in sim.vfx and local
    // non-spatial shield_depleted audio, while camera_mode = 2 hides the 3P burst from own 1P camera.
    let strike = &sim.sandbox.damage_effects
        [sim.sandbox.dmg_path_to_idx["objects\\weapons\\damage_effects\\strike_melee.damage_effect"]];
    sim.vfx.clear();
    sim.audio_events.clear();
    let out = apply_damage(&mut sim.units[0].vit, &sim.sandbox.biped, strike, 1.0, false, false, Some(1), 0.0, 100);
    assert!(out.shield_broke && !out.killed);
    step_idle(&mut sim, yaw);
    assert!(
        sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(0))),
        "local shield break must emit ShieldDepletion(0) in sim.vfx"
    );
    assert_eq!(sim.listener.loops & 8, 8, "local shield break latches the CHUD warning");
    assert!(!sim.audio_events.iter().any(|e|e.key=="shield_depleted"));
    assert!(
        !h3rf_vfx_kinds(&sim).iter().any(|&(k, _, _)| (k - 7.0).abs() < 1e-4),
        "shield_collapse.effect camera_mode=2 must hide local player's own 3P burst in 1P view"
    );
}

#[test]
fn fatal_sniper_headshot_and_lethal_kills_emit_shield_explosion_and_clear_corpse_flash() {
    let mut sim = load_match("guardian", 2, 0, 117);
    let yaw = sim.units[0].body.yaw;
    for _ in 0..30 {
        step_idle(&mut sim, yaw);
    }
    let fwd = Vec3::new(yaw.cos(), yaw.sin(), 0.0);

    // 1. One-shot Sniper Rifle headshot on full-shield unit 1.
    let sniper_idx = sim.sandbox.weapon_idx("sniper_rifle").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[sniper_idx]);
    sim.units[0].primary.ready_ticks = 0;

    let target_pos = sim.units[0].body.pos + fwd * 1.4;
    sim.units[1].body.pos = target_pos;
    sim.units[1].body.prev_pos = target_pos;
    sim.units[1].body.yaw = yaw + std::f32::consts::PI;
    sim.units[1].body.prev_yaw = sim.units[1].body.yaw;
    sim.units[1].input.yaw = sim.units[1].body.yaw;
    sim.units[1].vit = Vitality::new(&sim.sandbox.biped);
    let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
    let head = target_pos + Vec3::new(0.0, 0.0, sim.sandbox.biped.standing_height - 0.05);
    assert!(sim.world.has_los(eye, head), "test setup must have LOS to target head");
    let delta = head - eye;
    let aim_yaw = delta.y.atan2(delta.x);
    let aim_pitch = (delta.z / delta.xy_len()).atan();

    sim.vfx.clear();
    sim.audio_events.clear();
    sim.set_player_input(0.0, 0.0, aim_yaw, aim_pitch, 1 << 0, 0, -1, -1);
    let mut saw_vfx = None;
    let mut saw_audio = false;
    for _ in 0..8 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, aim_yaw, aim_pitch, 0, 0, -1, -1);
        if saw_vfx.is_none() {
            saw_vfx = sim
                .vfx
                .iter()
                .find(|v| matches!(v.kind, VfxKind::ShieldDepletion(1)))
                .cloned();
        }
        if sim
            .audio_events
            .iter()
            .any(|e| e.key == "shield_depleted" && e.pos.is_some())
        {
            saw_audio = true;
        }
    }

    assert!(!sim.units[1].alive, "Sniper headshot must kill unit 1");
    let vfx = saw_vfx.expect("Sniper headshot on shielded unit must emit ShieldDepletion VFX");
    let expected_torso = sim.units[1].body.pos + Vec3::new(0.0, 0.0, 0.45);
    assert!(
        vfx.pos.dist(expected_torso) < 0.25,
        "Sniper headshot ShieldDepletion must spawn at torso: {:?} vs {:?}",
        vfx.pos,
        expected_torso
    );
    assert!(!saw_audio, "Sniper headshot kill must not emit victim HUD audio");

    // Step 9 ticks after death: lingering shield_flash on corpse must decay cleanly to 0.0.
    for _ in 0..9 {
        step_idle(&mut sim, aim_yaw);
    }
    assert!(!sim.units[1].alive);
    assert_eq!(sim.units[1].vit.shield_flash, 0.0, "corpse shield_flash must clear");
    assert_eq!(h3rf_unit_shield_flash(&sim, 1), 0.0, "H3RF corpse shield_flash must be 0");

    // 2. Normal lethal shield-break kill on local player (unit 0): visible in 3P death camera!
    let rocket_dmg = &sim.sandbox.damage_effects
        [sim.sandbox.dmg_path_to_idx["objects\\weapons\\support_high\\rocket_launcher\\damage_effects\\rocket_launcher_explosion.damage_effect"]];
    sim.vfx.clear();
    sim.audio_events.clear();
    let out = apply_damage(&mut sim.units[0].vit, &sim.sandbox.biped, rocket_dmg, 1.0, false, false, Some(1), 0.0, 200);
    assert!(out.killed && out.shield_broke);
    step_idle(&mut sim, aim_yaw);
    assert!(!sim.units[0].alive);
    assert!(
        sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(0))),
        "lethal shield break on local unit must emit ShieldDepletion(0)"
    );
    assert!(
        h3rf_vfx_kinds(&sim).iter().any(|&(k, _, _)| (k - 7.0).abs() < 1e-4),
        "local player death camera (3P) must render own ShieldDepletion VFX"
    );
    for _ in 0..9 {
        step_idle(&mut sim, aim_yaw);
    }
    assert_eq!(sim.units[0].vit.shield_flash, 0.0, "local corpse shield_flash must clear");
    assert_eq!(h3rf_unit_shield_flash(&sim, 0), 0.0);
}

#[test]
fn backsmack_instant_kill_emits_shield_explosion_and_leaves_no_corpse_glow() {
    let mut sim = load_match("guardian", 2, 0, 117);
    let yaw = sim.units[0].body.yaw;
    for _ in 0..30 {
        step_idle(&mut sim, yaw);
    }
    let fwd = Vec3::new(yaw.cos(), yaw.sin(), 0.0);

    // Place unit 1 directly in front of unit 0 facing AWAY (same yaw -> back-smack assassination!).
    let target_pos = sim.units[0].body.pos + fwd * 0.7;
    sim.units[1].body.pos = target_pos;
    sim.units[1].body.prev_pos = target_pos;
    sim.units[1].body.yaw = yaw;
    sim.units[1].body.prev_yaw = yaw;
    sim.units[1].input.yaw = yaw;
    sim.units[1].vit = Vitality::new(&sim.sandbox.biped);
    assert_eq!(sim.units[1].vit.shield, 1.0);

    sim.vfx.clear();
    sim.audio_events.clear();
    sim.set_player_input(0.0, 0.0, yaw, 0.0, 1 << 4, 0, -1, -1);
    let mut saw_vfx = None;
    let mut saw_audio = false;
    let mut saw_h3rf = false;
    for _ in 0..10 {
        sim.step(DT);
        sim.set_player_input(0.0, 0.0, yaw, 0.0, 0, 0, -1, -1);
        if saw_vfx.is_none() {
            if let Some(v) = sim
                .vfx
                .iter()
                .find(|v| matches!(v.kind, VfxKind::ShieldDepletion(1)))
            {
                saw_vfx = Some(v.clone());
                saw_h3rf = h3rf_vfx_kinds(&sim).iter().any(|&(k, _, _)| (k - 7.0).abs() < 1e-4);
            }
        }
        if sim
            .audio_events
            .iter()
            .any(|e| e.key == "shield_depleted" && e.pos.is_some())
        {
            saw_audio = true;
        }
    }

    assert!(!sim.units[1].alive, "back-smack must kill full-shield unit 1");
    assert_eq!(sim.units[1].vit.shield, 0.0);
    assert_ne!(
        sim.units[1].vit.shield_damage_flags & DAMAGE_FLAG_SHIELD_DEPLETED,
        0,
        "back-smack kill must mark _damage_shield_depleted"
    );
    let vfx = saw_vfx.expect("back-smack on shielded unit must emit ShieldDepletion VFX");
    let expected_torso = sim.units[1].body.pos + Vec3::new(0.0, 0.0, 0.45);
    assert!(vfx.pos.dist(expected_torso) < 0.25);
    assert!(saw_h3rf, "back-smack ShieldDepletion must pack as H3RF kind 7");
    assert!(!saw_audio, "back-smack must not emit victim HUD audio");
    assert_eq!(sim.units[1].vit.shield_flash, 0.0, "back-smack corpse must not glow");
    assert_eq!(h3rf_unit_shield_flash(&sim, 1), 0.0);
}

#[test]
fn depleted_flag_prevents_double_pop_until_shield_recharges() {
    let mut sim = load_match("guardian", 2, 0, 404);
    let yaw = sim.units[0].body.yaw;
    let strike = sim.sandbox.damage_effects
        [sim.sandbox.dmg_path_to_idx["objects\\weapons\\damage_effects\\strike_melee.damage_effect"]]
        .clone();
    let br = sim.sandbox.damage_effects
        [sim.sandbox.dmg_path_to_idx["objects\\weapons\\rifle\\battle_rifle\\damage_effects\\battle_rifle_bullet.damage_effect"]]
        .clone();

    // Break unit 1's shields non-fatally.
    sim.vfx.clear();
    let o1 = apply_damage(&mut sim.units[1].vit, &sim.sandbox.biped, &strike, 1.0, false, false, Some(0), 0.0, 1);
    assert!(o1.shield_broke && !o1.killed);
    step_idle(&mut sim, yaw);
    assert_eq!(
        sim.vfx
            .iter()
            .filter(|v| matches!(v.kind, VfxKind::ShieldDepletion(1)))
            .count(),
        1
    );

    // Let the 0.35s VFX expire while shields stay stunned at 0.0.
    for _ in 0..12 {
        step_idle(&mut sim, yaw);
    }
    assert_eq!(sim.units[1].vit.shield, 0.0);
    assert_ne!(sim.units[1].vit.shield_damage_flags & DAMAGE_FLAG_SHIELD_DEPLETED, 0);

    // Fatal follow-up headshot while shields are already depleted must NOT emit a second pop
    // (source/objects/damage.cpp:3022: if (!_damage_shield_depleted)).
    sim.vfx.clear();
    sim.audio_events.clear();
    let o2 = apply_damage(&mut sim.units[1].vit, &sim.sandbox.biped, &br, 1.0, true, false, Some(0), 0.0, 20);
    assert!(o2.killed && !o2.shield_broke);
    step_idle(&mut sim, yaw);
    assert!(!sim.units[1].alive);
    assert!(
        !sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(1))),
        "already-depleted unit must not emit a duplicate shield explosion on later death"
    );

    // Unit 2 breaks shields, recharges (clearing _damage_shield_depleted), then dies -> MUST pop again!
    let o3 = apply_damage(&mut sim.units[2].vit, &sim.sandbox.biped, &strike, 1.0, false, false, Some(0), 0.0, 25);
    assert!(o3.shield_broke);
    step_idle(&mut sim, yaw);
    assert!(sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(2))));

    // Wait past shield_stun_time (5.0s = 150 ticks) so recharge begins and clears _damage_shield_depleted.
    for _ in 0..165 {
        step_idle(&mut sim, yaw);
    }
    assert!(sim.units[2].vit.shield > 0.0);
    assert_eq!(sim.units[2].vit.shield_damage_flags & DAMAGE_FLAG_SHIELD_DEPLETED, 0);

    sim.vfx.clear();
    let o4 = apply_damage(&mut sim.units[2].vit, &sim.sandbox.biped, &strike, 1.0, false, true, Some(0), 0.0, 200);
    assert!(o4.killed && o4.shield_broke);
    step_idle(&mut sim, yaw);
    assert!(
        sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(2))),
        "recharged shield must emit ShieldDepletion again when killed"
    );
}

#[test]
fn swat_no_shields_never_emits_shield_explosion_on_damage_or_death() {
    for mode in [MODE_TEAM_SWAT, MODE_FFA_SWAT] {
        let mut sim = load_match("valhalla", 3, mode, 505);
        let yaw = sim.units[0].body.yaw;
        let br = sim.sandbox.damage_effects
            [sim.sandbox.dmg_path_to_idx["objects\\weapons\\rifle\\battle_rifle\\damage_effects\\battle_rifle_bullet.damage_effect"]]
            .clone();
        let strike = sim.sandbox.damage_effects
            [sim.sandbox.dmg_path_to_idx["objects\\weapons\\damage_effects\\strike_melee.damage_effect"]]
            .clone();

        assert!(!sim.units[1].vit.has_shields());
        assert!(!sim.units[2].vit.has_shields());
        assert_eq!(sim.units[1].vit.shield, 0.0);

        // Non-fatal body hit + fatal headshot on unit 1.
        sim.vfx.clear();
        sim.audio_events.clear();
        let body_hit = apply_damage(&mut sim.units[1].vit, &sim.sandbox.biped, &br, 1.0, false, false, Some(0), 0.0, 1);
        assert!(!body_hit.killed && !body_hit.shield_broke);
        step_idle(&mut sim, yaw);
        let head_hit = apply_damage(&mut sim.units[1].vit, &sim.sandbox.biped, &br, 1.0, true, false, Some(0), 0.0, 2);
        assert!(head_hit.killed && !head_hit.shield_broke);
        step_idle(&mut sim, yaw);
        assert!(!sim.units[1].alive);

        // Back-smack instant kill on unit 2.
        let bs = apply_damage(&mut sim.units[2].vit, &sim.sandbox.biped, &strike, 1.0, false, true, Some(0), 0.0, 3);
        assert!(bs.killed && !bs.shield_broke);
        step_idle(&mut sim, yaw);
        assert!(!sim.units[2].alive);

        assert!(
            !sim.vfx.iter().any(|v| matches!(v.kind, VfxKind::ShieldDepletion(_))),
            "SWAT mode {mode} must never emit ShieldDepletion VFX"
        );
        assert_eq!(sim.listener.loops,0,"SWAT has no CHUD shield warnings");
        assert!(
            !sim.audio_events.iter().any(|e| e.key == "shield_depleted"),
            "SWAT mode {mode} must never emit shield_depleted audio"
        );
        assert!(
            !h3rf_vfx_kinds(&sim).iter().any(|&(k, _, _)| (k - 7.0).abs() < 1e-4),
            "SWAT mode {mode} must never pack H3RF kind 7"
        );
    }
}
