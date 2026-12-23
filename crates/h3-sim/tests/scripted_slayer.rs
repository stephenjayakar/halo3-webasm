//! Execute the installed RMEG programs through the game tick and original
//! game_engine.cpp end-of-round paths, including the two timer transitions.
#![cfg(reclaimer_modes)]
use h3_sim::{
    clock::DT,
    damage::apply_damage,
    game::{PickupKind, Simulation},
    scripted_slayer::{DamageMod, GUN_GAME, ONE_IN_THE_CHAMBER},
};
use serde_json::Value;
use std::path::Path;

fn new_match(mode: u32, count: u32) -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let get = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let mut sim = Simulation::from_packs(
        &get("valhalla_collision.bin"),
        &get("valhalla_meta.json"),
        &get("sandbox_data.json"),
        &get("models_manifest.json"),
        count - 1,
        mode,
        117,
    )
    .unwrap();
    sim.brains.iter_mut().for_each(|b| *b = None);
    assert_eq!(sim.mode, mode);
    sim
}

fn hud(s: &mut Simulation) -> Value {
    s.build_hud_json();
    serde_json::from_str(&s.hud_json_buf).unwrap()
}
fn weapon(s: &Simulation, i: usize) -> &str {
    &s.sandbox.weapons[s.units[i].primary.weapon_idx].id
}
fn death(s: &mut Simulation, victim: usize, attacker: Option<usize>, how: DamageMod) {
    assert!(s.units[victim].alive);
    let vit = &mut s.units[victim].vit;
    vit.body = 0.;
    vit.last_attacker = attacker;
    vit.last_damage_tick = s.sim_tick;
    vit.death_mod = how;
    s.step(DT);
    assert!(!s.units[victim].alive);
}
// Skip the countdown in long ladder checks. Other tests exercise real timers.
fn fast_spawn(s: &mut Simulation, victim: usize) {
    s.units[victim].respawn_timer = DT;
    s.step(DT);
    assert!(s.units[victim].alive);
}
const LADDER: [&str; 24] = [
    "spartan_laser",
    "rocket_launcher",
    "shotgun",
    "missile_pod",
    "sniper_rifle",
    "beam_rifle",
    "brute_shot",
    "flak_cannon",
    "excavator",
    "battle_rifle",
    "machinegun_turret",
    "magnum",
    "plasma_cannon",
    "covenant_carbine",
    "plasma_rifle",
    "spike_rifle",
    "assault_rifle",
    "flamethrower",
    "plasma_pistol",
    "smg",
    "needler",
    "sentinel_gun",
    "gravity_hammer",
    "energy_blade",
];

#[test]
fn variant_options_and_reset() {
    let mut s = new_match(GUN_GAME, 4);
    for mode in [GUN_GAME, ONE_IN_THE_CHAMBER] {
        s.reset_match(3, mode, 119);
        let gun = mode == GUN_GAME;
        assert!(!s.has_teams());
        assert_eq!(s.score_to_win, if gun { 24 } else { 25 });
        assert_eq!(s.time_limit_s, if gun { 0. } else { 600. });
        assert!(s
            .pickups
            .iter()
            .all(|p| !matches!(p.kind, PickupKind::Weapon(_))));
        // Mounted turrets are absent from the multiplayer vehicle remap
        // table. game_engine_candy_monitor.cpp retains unmatched vehicles.
        assert!(s
            .vehicles
            .iter()
            .all(|v| s.vehicle_defs[v.class].kind == "turret"));
        for (i, u) in s.units.iter().enumerate() {
            assert_eq!(weapon(&s, i), if gun { "spartan_laser" } else { "magnum" });
            assert_eq!(u.primary.infinite_ammo, gun);
            assert!(u.secondary.is_none() && u.stowed.is_none() && u.dual.is_none());
            assert_eq!(u.grenades, [0; 4]);
            assert_eq!(u.vit.has_shields(), gun);
            assert!(!u.vit.resolved.unwrap().weapon_pickup_allowed());
            assert_eq!(u.vit.lethal_damage, !gun);
        }
        let h = hud(&mut s);
        assert_eq!(h["game_engine_state"], 1);
        assert_eq!(h["round_limit"], if gun { 3 } else { 1 });
        assert_eq!(h["round_index"], 0);
        assert_eq!(
            h["variant_name"],
            if gun {
                "Gun Game"
            } else {
                "One in the Chamber"
            }
        );
    }
    s.reset_match(3, 0, 119);
    assert!(hud(&mut s).get("lives").is_none());
    assert!(!s.units[0].vit.lethal_damage);
    assert!(s.units[0].vit.has_shields());
    assert!(s
        .pickups
        .iter()
        .any(|p| matches!(p.kind, PickupKind::Weapon(_))));
}

#[test]
fn chamber_lives_damage_refund_and_last_survivor() {
    let mut s = new_match(ONE_IN_THE_CHAMBER, 3);
    let ammo =
        |s: &Simulation, i: usize| (s.units[i].primary.mag_loaded, s.units[i].primary.reserve);
    assert_eq!(ammo(&s, 0), (1, 0));
    assert_eq!(hud(&mut s)["lives"], 3);
    let idx = s.sandbox.weapon_idx("magnum").unwrap();
    let mut lone = s.units[1].vit.clone();
    let hit = &s.sandbox.damage_effects[s.sandbox.projectiles
        [s.sandbox.weapons[idx].barrels[0].projectile.unwrap()]
    .impact_damage
    .unwrap()];
    let outcome = apply_damage(
        &mut lone,
        &s.sandbox.biped,
        hit,
        1.,
        false,
        false,
        Some(0),
        0.,
        s.sim_tick,
    );
    assert!(outcome.killed && !outcome.headshot_kill);
    s.units[0].primary.mag_loaded = 0;
    s.step(DT);
    assert_eq!(ammo(&s, 0), (0, 0));
    death(&mut s, 1, Some(0), DamageMod::Melee);
    assert_eq!(ammo(&s, 0), (1, 0));
    for _ in 0..149 {
        s.step(DT);
    }
    assert!(s.units[1].alive);
    assert_eq!(ammo(&s, 1), (1, 0));
    death(&mut s, 1, Some(0), DamageMod::None);
    assert_eq!(ammo(&s, 0), (2, 0));
    fast_spawn(&mut s, 1);
    death(&mut s, 1, Some(0), DamageMod::None);
    assert_eq!(s.units[0].score, 3);
    assert_eq!(ammo(&s, 0), (3, 0));
    for _ in 0..190 {
        s.step(DT);
    }
    assert!(!s.units[1].alive && !s.match_over);
    for life in (0..3).rev() {
        death(&mut s, 0, Some(2), DamageMod::None);
        let h = hud(&mut s);
        assert_eq!(h["lives"], life);
        assert_eq!(h["out_of_lives"], life == 0);
        if life > 0 {
            fast_spawn(&mut s, 0);
            assert_eq!(ammo(&s, 0), (1, 0));
        }
    }
    assert!(s.match_over);
    assert_eq!(s.winner_name, s.units[2].name);
}

#[test]
fn chamber_same_tick_multi_kill_no_repeat_and_score_limit() {
    let mut s = new_match(ONE_IN_THE_CHAMBER, 4);
    for i in [1, 2] {
        s.units[i].vit.body = 0.;
        s.units[i].vit.last_attacker = Some(0);
    }
    s.step(DT);
    assert_eq!(s.units[0].primary.mag_loaded, 3);
    assert_eq!(s.units[0].score, 2);
    s.step(DT);
    assert_eq!(s.units[0].primary.mag_loaded, 3);
    s.units[0].score = 24;
    death(&mut s, 3, Some(0), DamageMod::None);
    assert_eq!(s.units[0].score, 25);
    assert!(s.match_over);
}

#[test]
fn gun_game_melee_demotion_and_weapon_persistence() {
    let mut s = new_match(GUN_GAME, 3);
    death(&mut s, 1, Some(0), DamageMod::None);
    assert_eq!(weapon(&s, 0), LADDER[1]);
    death(&mut s, 0, Some(2), DamageMod::Melee);
    assert_eq!(s.units[2].score, 0);
    fast_spawn(&mut s, 0);
    assert_eq!(weapon(&s, 0), LADDER[1]);
    death(&mut s, 0, Some(2), DamageMod::Assassination);
    assert_eq!(s.units[2].score, 0);
    assert_eq!(s.units[0].score, 0);
    fast_spawn(&mut s, 0);
    assert_eq!(weapon(&s, 0), LADDER[0]);
    death(&mut s, 0, Some(2), DamageMod::Assassination);
    assert_eq!(s.units[0].score, 0);
    fast_spawn(&mut s, 0);
    death(&mut s, 0, Some(0), DamageMod::None);
    assert_eq!(s.units[0].score, 0);
    assert!(!s.match_over);
}

#[test]
fn gun_game_ladder_engine_clock_and_stats() {
    let mut s = new_match(GUN_GAME, 2);
    for round in 0..3 {
        assert_eq!(hud(&mut s)["round_index"], round);
        assert_eq!(s.units[0].score, 0);
        assert_eq!(s.units[0].kills, 0);
        s.brains.iter_mut().for_each(|b| *b = None);
        for (stage, w) in LADDER.iter().enumerate() {
            assert_eq!(weapon(&s, 0), *w);
            assert_eq!(s.units[0].score, stage as i32);
            assert!(!s.match_over);
            let how = if stage < 22 {
                DamageMod::None
            } else {
                DamageMod::Melee
            };
            death(&mut s, 1, Some(0), how);
            if stage != 23 {
                fast_spawn(&mut s, 1);
            }
        }
        assert_eq!(s.units[0].score, 24);
        let h = hud(&mut s);
        assert_eq!(h["rounds_won"], round + 1);
        if round < 2 {
            assert!(!s.match_over && h["round_over"] == true);
            let before = s.sim_tick;
            for _ in 0..149 {
                s.step(DT);
            }
            assert_eq!(hud(&mut s)["game_engine_state"], 2);
            s.step(DT);
            assert_eq!(hud(&mut s)["game_engine_state"], 3);
            for _ in 0..30 {
                s.step(DT);
            }
            assert_eq!(s.sim_tick, before + 180);
            assert_eq!(hud(&mut s)["game_engine_state"], 1);
        }
    }
    assert!(s.match_over);
    assert_eq!(s.winner_name, s.units[0].name);
    assert_eq!(hud(&mut s)["scoreboard"][0]["score"], 72);
}

#[test]
fn timeout_uses_compound_ranks_including_draws() {
    for tied in [true, false] {
        let mut s = new_match(ONE_IN_THE_CHAMBER, 3);
        // Different death counts must not break a tie on the last tick.
        death(&mut s, 1, None, DamageMod::None);
        fast_spawn(&mut s, 1);
        s.units[1].score = if tied { 0 } else { 1 };
        s.units[1].kills = s.units[1].score;
        s.sim_tick = 17998;
        s.step(DT);
        assert!(!s.match_over);
        s.step(DT);
        assert!(s.match_over);
        let h = hud(&mut s);
        let row = &h["scoreboard"][0];
        assert_eq!(row["engine_rank"], 0);
        assert_eq!(row["tied"], tied);
        if tied {
            assert!(s.winner_name.is_empty());
            assert_eq!(h["scoreboard"][2]["engine_rank"], 0);
        } else {
            assert_eq!(s.winner_name, s.units[1].name);
            assert_eq!(h["scoreboard"][1]["engine_rank"], 1);
            assert_eq!(h["scoreboard"][1]["tied"], true);
        }
    }
}

#[test]
fn final_standings_use_combined_scores_across_rounds() {
    let mut s = new_match(GUN_GAME, 2);
    for (i, scores) in [[24, 21], [24, 22], [1, 24]].into_iter().enumerate() {
        s.brains.iter_mut().for_each(|b| *b = None);
        assert_eq!(hud(&mut s)["round_index"], i);
        for (u, score) in s.units.iter_mut().zip(scores) {
            u.score = score;
        }
        s.step(DT);
        if i < 2 {
            for _ in 0..180 {
                s.step(DT);
            }
        }
    }
    assert!(s.match_over);
    let h = hud(&mut s);
    assert_eq!(h["scoreboard"][0]["score"], 67);
    assert_eq!(h["scoreboard"][0]["rounds_won"], 1);
    assert_eq!(h["scoreboard"][1]["score"], 49);
    assert_eq!(h["scoreboard"][1]["rounds_won"], 2);
    assert_eq!(s.winner_name, s.units[1].name);
}
