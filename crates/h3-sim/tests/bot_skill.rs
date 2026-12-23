//! Native verification of bot difficulty profiles (`-1` Classic default,
//! `0..=4` Easy / Normal / Heroic / Legendary / Mythic) for both infantry and
//! mounted vehicle bots using the `@source`-compiled Halo 3 routines.
use h3_sim::bots::{
    bot_difficulty_name, bot_skill_profile, normalize_bot_difficulty, BotBrain, BotUnitView,
    NavGraph, BOT_DIFFICULTY_EASY, BOT_DIFFICULTY_HEROIC, BOT_DIFFICULTY_LEGENDARY,
    BOT_DIFFICULTY_MYTHIC, BOT_DIFFICULTY_NORMAL,
};
use h3_sim::bvh::CollisionMesh;
use h3_sim::clock::DT;
use h3_sim::damage::wrap_angle;
use h3_sim::data::{load_h3c1, GuardianMeta, SandboxData};
use h3_sim::game::Simulation;
use h3_sim::math::Vec3;
use h3_sim::physics::{BipedBody, CompiledLift, BTN_FIRE_PRIMARY};
use h3_sim::sandbox::CompiledSandbox;
use h3_sim::vehicles::Ride;
use h3_sim::weapons::WeaponInstance;
use std::fs;
use std::path::{Path, PathBuf};

fn assets_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets")
}

fn load_map(prefix: &str) -> (CollisionMesh, GuardianMeta, CompiledSandbox) {
    let dir = assets_dir();
    let coll = fs::read(dir.join(format!("{prefix}_collision.bin"))).expect("collision pack");
    let meta_bytes = fs::read(dir.join(format!("{prefix}_meta.json"))).expect("meta pack");
    let sb_bytes = fs::read(dir.join("sandbox_data.json")).expect("sandbox pack");
    let models_bytes = fs::read(dir.join("models_manifest.json")).expect("models pack");
    let world = load_h3c1(&coll, 500_000).expect("load h3c1");
    let meta = GuardianMeta::parse(&meta_bytes).expect("parse meta");
    let sb_data = SandboxData::parse(&sb_bytes, &models_bytes).expect("parse sandbox");
    let sb = CompiledSandbox::compile(&sb_data).expect("compile sandbox");
    (world, meta, sb)
}

fn load_sim(prefix: &str, bots: u32, mode: u32, seed: u32) -> Simulation {
    let dir = assets_dir();
    let read = |name: &str| fs::read(dir.join(name)).expect("asset pack");
    Simulation::from_packs(
        &read(&format!("{prefix}_collision.bin")),
        &read(&format!("{prefix}_meta.json")),
        &read("sandbox_data.json"),
        &read("models_manifest.json"),
        bots,
        mode,
        seed,
    )
    .expect("init sim")
}

fn make_unit_view<'a>(
    id: usize,
    team: i32,
    body: &BipedBody,
    w_inst: &'a WeaponInstance,
    w_def: &'a h3_sim::sandbox::WeaponDef,
    cfg: &h3_sim::sandbox::BipedConfig,
) -> BotUnitView<'a> {
    BotUnitView {
        id,
        mounted:None,
        team,
        pos: body.pos,
        vel: body.vel,
        yaw: body.yaw,
        pitch: body.pitch,
        crouch_frac: body.crouch_frac,
        grounded: body.grounded,
        in_lift: body.in_lift,
        alive: true,
        shield: 1.0,
        body: 1.0,
        camo: Default::default(),
        last_fired_recent: false,
        last_attacker: None,
        last_damage_dir: 0.0,
        took_recent_damage: false,
        active_weapon: w_inst,
        active_def: w_def,
        secondary_weapon: None,
        total_grenades: 0,
        equip_id: None,
        standing_height: cfg.standing_height,
        crouch_height: cfg.crouching_height,
    }
}

/// Find a clear LOS pair of walkable points ~9..14 WU apart on the map.
fn find_open_duel_pair(world: &CollisionMesh, meta: &GuardianMeta) -> (Vec3, Vec3) {
    for a in &meta.spawns {
        for b in &meta.spawns {
            let d = a.position.dist(b.position);
            if !(8.5..=14.5).contains(&d) || (a.position.z - b.position.z).abs() > 1.2 {
                continue;
            }
            let eye_a = a.position + Vec3::new(0.0, 0.0, 0.56);
            let chest_b = b.position + Vec3::new(0.0, 0.0, 0.42);
            let eye_b = b.position + Vec3::new(0.0, 0.0, 0.56);
            let chest_a = a.position + Vec3::new(0.0, 0.0, 0.42);
            if world.has_los(eye_a, chest_b) && world.has_los(eye_b, chest_a) {
                return (a.position, b.position);
            }
        }
    }
    panic!("no clear open duel pair found");
}

#[test]
fn skill_profiles_and_names_match_supplied_source() {
    assert_eq!(normalize_bot_difficulty(-1), BOT_DIFFICULTY_NORMAL);
    assert_eq!(normalize_bot_difficulty(-99), BOT_DIFFICULTY_NORMAL);
    assert_eq!(normalize_bot_difficulty(5), BOT_DIFFICULTY_NORMAL);
    for d in 0..=4 {
        assert_eq!(normalize_bot_difficulty(d), d);
    }
    assert_eq!(bot_difficulty_name(-1), "Normal");
    assert_eq!(bot_difficulty_name(0), "Easy");
    assert_eq!(bot_difficulty_name(1), "Normal");
    assert_eq!(bot_difficulty_name(2), "Heroic");
    assert_eq!(bot_difficulty_name(3), "Legendary");
    assert_eq!(bot_difficulty_name(4), "Mythic");
    assert_eq!(bot_difficulty_name(42), "Normal");

    let expected = [
        [1.35_f32, 1.25, 4.5, 0.1050],
        [0.34, 3.60, 16.0, 0.0260],
        [0.20, 5.20, 26.0, 0.0135],
        [0.12, 7.40, 40.0, 0.0065],
        [0.055, 10.50, 60.0, 0.0028],
    ];
    for (lvl, exp) in expected.iter().enumerate() {
        let got = bot_skill_profile(lvl as i32);
        for k in 0..4 {
            assert!(
                (got[k] - exp[k]).abs() < 1e-6,
                "skill({lvl})[{k}] = {} != {}",
                got[k],
                exp[k]
            );
        }
    }
}

#[test]
fn timed_invisibility_gates_live_target_acquisition() {
    let (world,meta,sb)=load_map("guardian");
    let nav=NavGraph::build(&world,&meta,&CompiledLift::from_placements(&meta.lifts),&sb.biped);
    let def=&sb.weapons[sb.weapon_id_to_idx["battle_rifle"]];
    let weapon=WeaponInstance::new(def);
    let clear=CollisionMesh::empty();
    let origin=meta.spawns[0].position;
    let bot=BipedBody::new(origin,0.);
    let hidden=h3_sim::bots::BotCamo {start:1,duration:4.,trigger:0.,shield_stun:0};
    for (distance,camo,visible) in [
        (13.,hidden,false), (9.9,hidden,true),
        (13.,h3_sim::bots::BotCamo {shield_stun:1,..hidden},true),
        (13.,h3_sim::bots::BotCamo {trigger:1.,..hidden},true),
        (13.,h3_sim::bots::BotCamo {duration:0.1,..hidden},true),
    ] {
        let mut brain=BotBrain::new(117,origin);
        let target=BipedBody::new(origin+Vec3::new(distance,0.,0.),0.);
        let mut views=[
            make_unit_view(0,0,&bot,&weapon,def,&sb.biped),
            make_unit_view(1,1,&target,&weapon,def,&sb.biped),
        ];
        views[1].camo=camo;
        for tick in 1..=30 {
            brain.step_bot(0,&views,&[],&[origin,target.pos],&nav,&clear,&sb,tick);
        }
        assert_eq!(brain.target,visible.then_some(1),"{distance} {camo:?}");
    }
}

#[test]
fn infantry_reaction_turn_sway_and_cadence_scale_by_profile() {
    let (world, meta, sb) = load_map("guardian");
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&world, &meta, &lifts, &sb.biped);
    let (pos_bot, pos_tgt) = find_open_duel_pair(&world, &meta);
    let exact_yaw = (pos_tgt.y - pos_bot.y).atan2(pos_tgt.x - pos_bot.x);
    let br_idx = sb.weapon_id_to_idx["battle_rifle"];
    let br_def = &sb.weapons[br_idx];

    // 1. Pre-aligned target acquisition measures exact reaction ticks (mp_bots.cpp:4398-4399).
    let mut first_fire_aligned = Vec::new();
    for diff in [
        BOT_DIFFICULTY_EASY,
        BOT_DIFFICULTY_NORMAL,
        BOT_DIFFICULTY_HEROIC,
        BOT_DIFFICULTY_LEGENDARY,
        BOT_DIFFICULTY_MYTHIC,
    ] {
        let mut brain = BotBrain::new(117, pos_bot);
        brain.set_difficulty(diff);
        let mut body = BipedBody::new(pos_bot, exact_yaw);
        let tgt = BipedBody::new(pos_tgt, wrap_angle(exact_yaw + std::f32::consts::PI));
        let w_bot = WeaponInstance::new(br_def);
        let w_tgt = WeaponInstance::new(br_def);
        let mut fire_tick = None;
        let mut aim_err_sum = 0.0_f32;
        let mut aim_err_n = 0usize;
        for tick in 1..=90u32 {
            let views = [
                make_unit_view(0, 0, &body, &w_bot, br_def, &sb.biped),
                make_unit_view(1, 1, &tgt, &w_tgt, br_def, &sb.biped),
            ];
            let inp = brain.step_bot(0, &views, &[], &[pos_bot, pos_tgt], &nav, &world, &sb, tick);
            body.yaw = wrap_angle(inp.yaw);
            body.pitch = inp.pitch;
            if fire_tick.is_none() && (inp.buttons & BTN_FIRE_PRIMARY) != 0 {
                fire_tick = Some(tick);
            }
            if tick >= 20 {
                aim_err_sum += wrap_angle(body.yaw - exact_yaw).abs();
                aim_err_n += 1;
            }
        }
        let ft = fire_tick.expect("bot should fire on aligned visible target");
        let mean_err = aim_err_sum / aim_err_n as f32;
        first_fire_aligned.push((diff, ft, mean_err));
    }

    // Verify reaction ticks tighten monotonically Easy -> Mythic.
    let aligned_map: std::collections::HashMap<i32, (u32, f32)> =
        first_fire_aligned.into_iter().map(|(d, t, e)| (d, (t, e))).collect();
    assert!(
        aligned_map[&0].0 > aligned_map[&1].0
            && aligned_map[&1].0 > aligned_map[&2].0
            && aligned_map[&2].0 > aligned_map[&3].0
            && aligned_map[&3].0 > aligned_map[&4].0,
        "reaction ticks did not tighten monotonically: {:?}",
        aligned_map
    );
    // Aim sway must monotonically tighten from Easy -> Mythic.
    assert!(
        aligned_map[&0].1 > aligned_map[&1].1
            && aligned_map[&1].1 > aligned_map[&2].1
            && aligned_map[&2].1 > aligned_map[&3].1
            && aligned_map[&3].1 > aligned_map[&4].1,
        "aim error did not decrease monotonically: {:?}",
        aligned_map
    );

    // 2. Off-axis turn response (start 1.2 rad away, damage-cue/alerted acquisition).
    let mut turn_ticks = std::collections::HashMap::new();
    for diff in 0..=4 {
        let mut brain = BotBrain::new(202, pos_bot);
        brain.set_difficulty(diff);
        let start_yaw = wrap_angle(exact_yaw + 1.2);
        let mut body = BipedBody::new(pos_bot, start_yaw);
        let tgt = BipedBody::new(pos_tgt, wrap_angle(exact_yaw + std::f32::consts::PI));
        let w_bot = WeaponInstance::new(br_def);
        let w_tgt = WeaponInstance::new(br_def);
        let mut acquired_tick = 999u32;
        for tick in 1..=90u32 {
            let mut me_v = make_unit_view(0, 0, &body, &w_bot, br_def, &sb.biped);
            if tick == 1 {
                me_v.took_recent_damage = true;
                me_v.last_attacker = Some(1);
                me_v.last_damage_dir = exact_yaw;
            }
            let tgt_v = make_unit_view(1, 1, &tgt, &w_tgt, br_def, &sb.biped);
            let inp = brain.step_bot(
                0,
                &[me_v, tgt_v],
                &[],
                &[pos_bot, pos_tgt],
                &nav,
                &world,
                &sb,
                tick,
            );
            body.yaw = wrap_angle(inp.yaw);
            body.pitch = inp.pitch;
            if acquired_tick == 999 && wrap_angle(body.yaw - exact_yaw).abs() < 0.12 {
                acquired_tick = tick;
            }
        }
        turn_ticks.insert(diff, acquired_tick);
    }
    assert!(
        turn_ticks[&0] > turn_ticks[&1]
            && turn_ticks[&1] > turn_ticks[&2]
            && turn_ticks[&2] >= turn_ticks[&3]
            && turn_ticks[&3] >= turn_ticks[&4],
        "off-axis turn acquisition ticks did not improve with difficulty: {:?}",
        turn_ticks
    );

    // 3. Sniper Rifle trigger cadence (behavior.h::weapon_trigger_cadence: gap 20/20/15/12/10).
    let sniper_idx = sb.weapon_id_to_idx["sniper_rifle"];
    let sniper_def = &sb.weapons[sniper_idx];
    let mut sniper_shots = std::collections::HashMap::new();
    for diff in [0, 2, 4] {
        let mut brain = BotBrain::new(505, pos_bot);
        brain.set_difficulty(diff);
        let mut body = BipedBody::new(pos_bot, exact_yaw);
        let tgt = BipedBody::new(pos_tgt, wrap_angle(exact_yaw + std::f32::consts::PI));
        let mut w_bot = WeaponInstance::new(sniper_def);
        let w_tgt = WeaponInstance::new(sniper_def);
        let mut shots = 0u32;
        for tick in 1..=120u32 {
            let views = [
                make_unit_view(0, 0, &body, &w_bot, sniper_def, &sb.biped),
                make_unit_view(1, 1, &tgt, &w_tgt, sniper_def, &sb.biped),
            ];
            let inp = brain.step_bot(0, &views, &[], &[pos_bot, pos_tgt], &nav, &world, &sb, tick);
            body.yaw = wrap_angle(inp.yaw);
            body.pitch = inp.pitch;
            if (inp.buttons & BTN_FIRE_PRIMARY) != 0 {
                shots += 1;
                w_bot.mag_loaded = (w_bot.mag_loaded - 1).max(1);
                w_bot.fire_cooldown = 0.25;
            } else {
                w_bot.fire_cooldown = (w_bot.fire_cooldown - DT).max(0.0);
            }
        }
        sniper_shots.insert(diff, shots);
    }
    assert!(
        sniper_shots[&0] < sniper_shots[&2] && sniper_shots[&2] < sniper_shots[&4],
        "sniper cadence shots should increase Easy < Heroic < Mythic: {:?}",
        sniper_shots
    );
    println!(
        "Infantry aligned fire/err={:?} off-axis turn_ticks={:?} sniper_shots={:?}",
        aligned_map, turn_ticks, sniper_shots
    );
}

#[test]
fn open_lane_br_duel_scales_performance_with_difficulty() {
    // Pure gunplay benchmark on an unobstructed open floor (no grenades, no pickups,
    // verified LOS across a wide lateral corridor) so we measure aim, reaction, turn,
    // and trigger cadence directly across Classic (-1) and Easy..Mythic (0..=4).
    let mut sim = load_sim("valhalla", 1, 2, 11); // mode 2 = BR Slayer
    let (pos_bot, pos_tgt) = {
        let mut found = None;
        'outer: for sp in &sim.meta.spawns {
            if sp.position.z <= sim.meta.kill_drop_top_z + 1.0 {
                continue;
            }
            for deg in (0..360).step_by(30) {
                let ang = (deg as f32).to_radians();
                let cand = Vec3::new(
                    sp.position.x + ang.cos() * 14.0,
                    sp.position.y + ang.sin() * 14.0,
                    sp.position.z + 3.0,
                );
                let Some((gz, n)) = sim.world.ground_height_below(cand, 6.0) else {
                    continue;
                };
                if gz <= sim.meta.kill_drop_top_z + 1.0 || n.z < 0.85 || (gz - sp.position.z).abs() > 1.5 {
                    continue;
                }
                let p_tgt = Vec3::new(cand.x, cand.y, gz);
                let side = Vec3::new(-ang.sin(), ang.cos(), 0.0);
                // Verify a 7 WU wide corridor has clear LOS at crouch-eye height too.
                let mut open = true;
                for s in [-3.5_f32, -1.75, 0.0, 1.75, 3.5] {
                    let a = sp.position + side * s + Vec3::new(0.0, 0.0, 0.36);
                    let b = p_tgt + side * s + Vec3::new(0.0, 0.0, 0.36);
                    if !sim.world.has_los(a, b) {
                        open = false;
                        break;
                    }
                    let Some((ga, na)) = sim.world.ground_height_below(sp.position + side * s + Vec3::new(0.0, 0.0, 2.0), 4.0) else {
                        open = false;
                        break;
                    };
                    if na.z < 0.80 || (ga - sp.position.z).abs() > 1.5 {
                        open = false;
                        break;
                    }
                }
                if open {
                    found = Some((sp.position, p_tgt));
                    break 'outer;
                }
            }
        }
        found.expect("unobstructed Valhalla open corridor")
    };
    let exact_yaw = (pos_tgt.y - pos_bot.y).atan2(pos_tgt.x - pos_bot.x);

    let mut results = std::collections::HashMap::new();
    for diff in [
        BOT_DIFFICULTY_EASY,
        BOT_DIFFICULTY_NORMAL,
        BOT_DIFFICULTY_HEROIC,
        BOT_DIFFICULTY_LEGENDARY,
        BOT_DIFFICULTY_MYTHIC,
    ] {
        let mut dmg_at_45 = 0.0_f32;
        let mut ttk_sum = 0u32;
        let mut first_dmg_sum = 0u32;
        let mut rounds_fired = 0i32;
        for seed in [11u32, 42, 77, 117, 202, 303] {
            sim.reset_match(1, 2, seed);
            sim.vehicles.clear();
            sim.pickups.clear();
            sim.units[1].grenades = [0; 4];
            sim.units[0].body = BipedBody::new(pos_tgt, wrap_angle(exact_yaw + std::f32::consts::PI));
            sim.units[1].body = BipedBody::new(pos_bot, wrap_angle(exact_yaw + 0.55));
            sim.brains[1].as_mut().unwrap().set_difficulty(diff);

            let start_mag = sim.units[1].primary.mag_loaded;
            let mut prev_vit = sim.units[0].vit.shield + sim.units[0].vit.body;
            let mut first_dmg_tick = 150u32;
            let mut kill_tick = 150u32;
            for t in 1..=120u32 {
                let strafe = if (t / 18) % 2 == 0 { 1.0 } else { -1.0 };
                let look_back = wrap_angle(exact_yaw + std::f32::consts::PI);
                sim.set_player_input(0.0, strafe, look_back, 0.0, 0, 0, -1, -1);
                sim.step(DT);
                let cur_vit = if sim.units[0].alive {
                    sim.units[0].vit.shield + sim.units[0].vit.body
                } else {
                    0.0
                };
                if cur_vit < prev_vit - 1e-4 {
                    if t <= 45 {
                        dmg_at_45 += prev_vit - cur_vit;
                    }
                    if first_dmg_tick == 150 {
                        first_dmg_tick = t;
                    }
                }
                if !sim.units[0].alive && kill_tick == 150 {
                    kill_tick = t;
                }
                prev_vit = cur_vit;
            }
            rounds_fired += start_mag - sim.units[1].primary.mag_loaded;
            ttk_sum += kill_tick;
            first_dmg_sum += first_dmg_tick;
        }
        results.insert(diff, (dmg_at_45, ttk_sum, first_dmg_sum, rounds_fired));
    }

    println!("Valhalla 6-seed open BR duel (dmg@1.5s, ttk_sum, first_dmg_sum, rounds): {:?}", results);
    assert!(
        results[&0].2 > results[&4].2,
        "Easy should land first hit later than Mythic: {:?}",
        results
    );
    assert!(
        results[&0].1 > results[&4].1,
        "Easy TTK should be slower than Mythic: {:?}",
        results
    );
    assert!(
        results[&0].0 < results[&4].0,
        "Easy 1.5s damage should be lower than Mythic: {:?}",
        results
    );
    assert!(
        results[&1].2 > results[&4].2,
        "Normal first-hit ticks should be slower than Mythic: {:?}",
        results
    );
}

#[test]
fn vehicle_bot_difficulty_scales_mounted_turret_response_and_aim() {
    let mut sim = load_sim("valhalla", 1, 1, 117);
    let mut metrics = std::collections::HashMap::new();
    for diff in [
        BOT_DIFFICULTY_EASY,
        BOT_DIFFICULTY_NORMAL,
        BOT_DIFFICULTY_HEROIC,
        BOT_DIFFICULTY_LEGENDARY,
        BOT_DIFFICULTY_MYTHIC,
    ] {
        sim.reset_match(1, 1, 117);
        sim.units[0].team = 0;
        sim.units[1].team = 1;
        sim.brains[1].as_mut().unwrap().set_difficulty(diff);

        // Find a Warthog on Valhalla and seat bot 1 in its turret gunner seat (seat 2).
        let vi = sim
            .vehicles
            .iter()
            .position(|v| sim.vehicle_defs[v.class].id == "warthog")
            .expect("warthog on valhalla");
        let v_handle = sim.vehicles[vi].handle;
        let v_pos = sim.vehicles[vi].pos;
        let gunner_seat = sim.vehicle_defs[sim.vehicles[vi].class]
            .seats
            .iter()
            .position(|s| s.gunner && !s.driver)
            .expect("warthog gunner seat");
        sim.vehicles[vi].occupants[gunner_seat] = Some(1);
        sim.units[1].ride = Some(Ride {
            handle: v_handle,
            seat: gunner_seat,
        });
        let seat_anchor = sim.vehicle_defs[sim.vehicles[vi].class].seats[gunner_seat].anchor;
        let eye = sim.vehicles[vi].world(seat_anchor);

        // Find a clear line-of-sight spot ~10..15 WU from the Warthog for target player 0.
        let mut target_pos = None;
        for deg in (0..360).step_by(10) {
            let ang = (deg as f32).to_radians();
            for dist in [11.0_f32, 13.0, 9.0, 15.0] {
                let cand = Vec3::new(v_pos.x + ang.cos() * dist, v_pos.y + ang.sin() * dist, v_pos.z + 2.0);
                if let Some((gz, n)) = sim.world.ground_height_below(cand, 6.0) {
                    if n.z < 0.7 {
                        continue;
                    }
                    let feet = Vec3::new(cand.x, cand.y, gz);
                    let chest = feet + Vec3::new(0.0, 0.0, 0.45);
                    if sim.world.has_los(eye, chest) {
                        target_pos = Some(feet);
                        break;
                    }
                }
            }
            if target_pos.is_some() {
                break;
            }
        }
        let tgt_feet = target_pos.expect("clear LOS target around warthog");
        let to_tgt = tgt_feet + Vec3::new(0.0, 0.0, 0.45) - eye;
        let exact_yaw = to_tgt.y.atan2(to_tgt.x);
        // Point turret 1.25 rad off-axis initially so turn speed + reaction delay are both tested.
        let start_yaw = wrap_angle(exact_yaw + 1.25);
        sim.units[0].body = BipedBody::new(tgt_feet, wrap_angle(exact_yaw + std::f32::consts::PI));
        sim.units[1].body.pos = eye;
        sim.units[1].body.yaw = start_yaw;
        sim.units[1].body.prev_yaw = start_yaw;
        sim.units[1].body.pitch = 0.0;
        sim.units[1].vit.last_attacker = Some(0);
        sim.units[1].vit.last_damage_dir = exact_yaw;
        sim.units[1].vit.last_damage_tick = 1;

        let mut first_fire_tick = 999u32;
        let mut fire_ticks = 0u32;
        let mut yaw_moved_at_4 = 0.0_f32;
        let mut err_after_45 = 0.0_f32;
        let mut err_n = 0u32;
        for t in 1..=90u32 {
            // Keep the aim fixture stationary and alive for the whole sample.
            // With the correct muzzle origin, a gunner otherwise kills the
            // target, stops firing and starts looking for another player.
            assert!(sim.units[0].alive,"lost the control target at {t}");
            sim.units[0].body.pos = tgt_feet;
            sim.units[0].body.vel = Vec3::ZERO;
            sim.units[0].vit.shield = sim.units[0].vit.shield_max;
            sim.units[0].vit.body = sim.units[0].vit.body_max;
            sim.set_player_input(0.0, 0.0, wrap_angle(exact_yaw + std::f32::consts::PI), 0.0, 0, 0, -1, -1);
            sim.step(DT);
            if t == 4 {
                yaw_moved_at_4 = wrap_angle(sim.units[1].body.yaw - start_yaw).abs();
            }
            if (sim.units[1].input.buttons & BTN_FIRE_PRIMARY) != 0 {
                if first_fire_tick == 999 {
                    first_fire_tick = t;
                }
                fire_ticks += 1;
            }
            if t >= 45 {
                err_after_45 += wrap_angle(sim.units[1].body.yaw - exact_yaw).abs();
                err_n += 1;
            }
        }
        metrics.insert(
            diff,
            (
                first_fire_tick,
                fire_ticks,
                yaw_moved_at_4,
                err_after_45 / err_n as f32,
            ),
        );
    }

    println!(
        "Valhalla Warthog gunner metrics (first_fire, fire_ticks, yaw@4, mean_err@45..90): {:?}",
        metrics
    );
    // Mid-slew angular travel at tick 4 (before Mythic/Legendary finish the 1.25 rad turn)
    // must scale monotonically Easy < Normal < Heroic < Legendary < Mythic.
    assert!(
        metrics[&0].2 < metrics[&1].2
            && metrics[&1].2 < metrics[&2].2
            && metrics[&2].2 < metrics[&3].2
            && metrics[&3].2 < metrics[&4].2,
        "vehicle turret turn slew at tick 4 did not scale monotonically Easy->Mythic: {:?}",
        metrics
    );
    // First shot tick must tighten from Easy -> Mythic.
    assert!(
        metrics[&0].0 > metrics[&1].0
            && metrics[&1].0 > metrics[&2].0
            && metrics[&2].0 > metrics[&3].0
            && metrics[&3].0 > metrics[&4].0,
        "vehicle gunner first_fire tick did not improve monotonically Easy->Mythic: {:?}",
        metrics
    );
    assert!(
        metrics[&0].1 < metrics[&2].1 && metrics[&2].1 < metrics[&4].1,
        "vehicle gunner fire_ticks should increase Easy < Heroic < Mythic: {:?}",
        metrics
    );
    assert!(
        metrics[&0].3 > metrics[&2].3 && metrics[&0].3 > metrics[&4].3,
        "Easy gunner steady-state aim error should exceed Heroic & Mythic: {:?}",
        metrics
    );
}

#[test]
fn all_difficulties_replay_deterministically_on_guardian_and_valhalla() {
    for (map, mode) in [("guardian", 0u32), ("valhalla", 1u32)] {
        let mut sim = load_sim(map, 5, mode, 117);
        for diff in [
            BOT_DIFFICULTY_EASY,
            BOT_DIFFICULTY_NORMAL,
            BOT_DIFFICULTY_HEROIC,
            BOT_DIFFICULTY_LEGENDARY,
            BOT_DIFFICULTY_MYTHIC,
        ] {
            let mut run = || {
                sim.reset_match(5, mode, 117);
                for b in sim.brains.iter_mut().flatten() {
                    b.set_difficulty(diff);
                }
                for _ in 0..120 {
                    sim.set_player_input(0.0, 0.0, 0.0, 0.0, 0, 0, -1, -1);
                    sim.step(DT);
                }
                sim.units
                    .iter()
                    .map(|u| {
                        (
                            u.body.pos.x.to_bits(),
                            u.body.pos.y.to_bits(),
                            u.body.pos.z.to_bits(),
                            u.body.yaw.to_bits(),
                            u.body.pitch.to_bits(),
                            u.kills,
                            u.deaths,
                        )
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(run(), run(), "non-deterministic replay on {map} diff={diff}");
        }
    }
}

#[test]
fn easy_selects_a_working_weapon_and_attacks() {
    use h3_sim::physics::BTN_SWITCH_WEAPON;
    let (world, meta, sb) = load_map("guardian");
    let lifts = CompiledLift::from_placements(&meta.lifts);
    let nav = NavGraph::build(&world, &meta, &lifts, &sb.biped);
    let (pos,enemy) = find_open_duel_pair(&world,&meta);
    let yaw = (enemy.y-pos.y).atan2(enemy.x-pos.x);
    let rifle = &sb.weapons[sb.weapon_id_to_idx["battle_rifle"]];
    let sword = &sb.weapons[sb.weapon_id_to_idx["energy_blade"]];
    let pistol = &sb.weapons[sb.weapon_id_to_idx["magnum"]];
    for difficulty in 0..=4 {
        for (start,dry) in [(sword,false),(pistol,true)] {
            let mut brain=BotBrain::new(117,pos);
            brain.set_difficulty(difficulty);
            let mut body=BipedBody::new(pos,yaw);
            let target=BipedBody::new(enemy,yaw);
            let mut current=WeaponInstance::new(start);
            if dry {current.mag_loaded=0;current.reserve=0;}
            let mut spare=WeaponInstance::new(rifle);
            let other=WeaponInstance::new(rifle);
            let (mut changes,mut shots)=(0,0);
            for tick in 1..=180 {
                let mut actor=make_unit_view(0,0,&body,&current,&sb.weapons[current.weapon_idx],&sb.biped);
                actor.secondary_weapon=Some((&spare,&sb.weapons[spare.weapon_idx]));
                let views=[actor,make_unit_view(1,1,&target,&other,rifle,&sb.biped)];
                let cmd=brain.step_bot(0,&views,&[],&[pos,enemy],&nav,&world,&sb,tick);
                body.yaw=wrap_angle(cmd.yaw);
                body.pitch=cmd.pitch;
                if cmd.buttons & BTN_SWITCH_WEAPON!=0 {
                    changes+=1;
                    std::mem::swap(&mut current,&mut spare);
                } else if cmd.buttons & BTN_FIRE_PRIMARY!=0 && current.weapon_idx==rifle.idx {
                    shots+=1;
                }
            }
            assert_eq!(changes,1,"{} at difficulty {difficulty}",start.id);
            assert!(shots>0,"{} at difficulty {difficulty} never fired",start.id);
        }
    }
}
