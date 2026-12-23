//! Live game state and damage from the two locally supplied SWAT variants.
use h3_sim::{
    clock::{DT, TICK_HZ},
    damage::{apply_damage, step_vitality},
    game::Simulation,
    swat::{MODE_FFA_SWAT as FFA, MODE_TEAM_SWAT as TEAM},
};
use std::path::Path;

fn new_match(mode: u32) -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let get = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let mut sim = Simulation::from_packs(
        &get("valhalla_collision.bin"),
        &get("valhalla_meta.json"),
        &get("sandbox_data.json"),
        &get("models_manifest.json"),
        3,
        mode,
        117,
    )
    .unwrap();
    sim.brains.iter_mut().for_each(|b| *b = None);
    sim
}

fn known_death(sim: &mut Simulation, attacker: usize, target: usize) {
    let vit = &mut sim.units[target].vit;
    vit.body = 0.;
    vit.last_damage_tick = sim.sim_tick;
    vit.last_attacker = Some(attacker);
    sim.step(DT);
    assert!(!sim.units[target].alive);
}

fn respawns_after(sim: &mut Simulation, index: usize, ticks: i32) {
    // The death tick runs the first step of the countdown.
    assert_eq!(
        (sim.units[index].respawn_timer * TICK_HZ).round() as i32,
        ticks - 1
    );
    for _ in 0..ticks - 2 {
        sim.step(DT);
        assert!(!sim.units[index].alive);
    }
    sim.step(DT);
    let u = &sim.units[index];
    assert!(u.alive);
    assert_eq!(u.vit.shield, 0.);
    assert_eq!(u.grenades, [0; 4]);
    assert_eq!(
        sim.sandbox.weapon_idx("battle_rifle"),
        Some(u.primary.weapon_idx)
    );
    assert_eq!(
        sim.sandbox.weapon_idx("magnum"),
        Some(u.secondary.as_ref().unwrap().weapon_idx)
    );
}

#[test]
fn body_resistance_and_unshielded_headshots_use_live_br_damage() {
    for (mode, resistance) in [(TEAM, 1.5f32), (FFA, 1.)] {
        let mut sim = new_match(mode);
        let cfg = &sim.sandbox.biped;
        let br = &sim.sandbox.weapons[sim.units[0].primary.weapon_idx];
        let bullet = &sim.sandbox.projectiles[br.barrels[0].projectile.unwrap()];
        let damage = &sim.sandbox.damage_effects[bullet.impact_damage.unwrap()];
        let victim = &mut sim.units[1].vit;
        assert!(!victim.tracker_enabled() && !victim.has_shields());
        assert!(victim.resolved.unwrap().infinite_ammo());
        for _ in 0..900 {
            let event = step_vitality(victim, cfg, true, DT);
            assert!(!event.recharge_started);
            assert_eq!(victim.shield, 0.);
        }
        let mut ordinary = victim.clone();
        ordinary.traits = None;
        ordinary.resolved = None;
        let no_resist = apply_damage(&mut ordinary, cfg, damage, 1., false, false, Some(0), 0., 1);
        let body = apply_damage(victim, cfg, damage, 1., false, false, Some(0), 0., 1);
        assert!(!body.killed && body.body_damage > 0.);
        assert!((body.body_damage * resistance - no_resist.body_damage).abs() < 0.0001);
        victim.body = 1.;
        let head = apply_damage(victim, cfg, damage, 1., true, false, Some(0), 0., 2);
        assert!(head.killed && head.headshot_kill);
        sim.step(DT);
        assert_eq!(sim.units[0].score, 1);
        respawns_after(&mut sim, 1, 150);
    }
}

#[test]
fn swat_death_timers_and_slayer_penalties_survive_respawn() {
    for (mode, wait, change) in [(TEAM, 300, 0), (FFA, 450, -1)] {
        let mut sim = new_match(mode);
        known_death(&mut sim, 0, 0);
        assert_eq!(sim.units[0].score, change);
        respawns_after(&mut sim, 0, wait);
        assert_eq!(sim.units[0].respawn_penalty_ticks, 0);
    }
    let mut sim = new_match(TEAM);
    known_death(&mut sim, 0, 2);
    assert_eq!(
        (sim.units[0].score, sim.units[0].respawn_penalty_ticks),
        (0, 150)
    );
    respawns_after(&mut sim, 2, 150);
    known_death(&mut sim, 1, 0);
    assert_eq!(sim.units[1].score, 1);
    respawns_after(&mut sim, 0, 300);
    assert_eq!(sim.units[0].respawn_penalty_ticks, 0);
}

#[test]
fn original_scores_win_for_teams_and_individuals() {
    for mode in [TEAM, FFA] {
        let mut sim = new_match(mode);
        assert_eq!(sim.time_limit_s, 720.);
        let team = mode == TEAM;
        assert_eq!(sim.score_to_win, if team { 50 } else { 25 });
        sim.units[0].score = 24;
        sim.units[2].score = if team { 25 } else { 24 };
        sim.step(DT);
        assert!(!sim.match_over);
        let tick = sim.sim_tick;
        sim.units[1].recent_damagers.push((2, tick));
        known_death(&mut sim, 0, 1);
        assert_eq!(sim.units[2].assists, 1);
        assert_eq!(sim.units[2].score, if team { 25 } else { 24 });
        assert!(sim.match_over);
        sim.reset_match(3, 0, 117);
        assert_eq!(sim.units[0].vit.shield, 1.);
        assert!(sim.units[0].vit.tracker_enabled());
        assert!(sim
            .vehicles
            .iter()
            .any(|v| sim.vehicle_defs[v.class].id == "banshee"));
    }
}
