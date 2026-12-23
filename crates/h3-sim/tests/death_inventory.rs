//! Exercise unit_died at the live match boundary, including slots which are
//! not held and the independent inventory timers for loose pickups.
use h3_sim::{
    clock::{DT, TICK_HZ},
    game::{PickupKind, Simulation, WorldPickup},
    math::Vec3,
    pickup_swap, source,
    weapons::WeaponInstance,
};
use std::path::Path;

fn setup(mode: u32) -> Simulation {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/assets");
    let data = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let mut sim = Simulation::from_packs(
        &data("guardian_collision.bin"),
        &data("guardian_meta.json"),
        &data("sandbox_data.json"),
        &data("models_manifest.json"),
        1,
        mode,
        117,
    )
    .unwrap();
    sim.brains.fill(None);
    sim.pickups.clear();
    sim
}

fn weapon(sim: &Simulation, id: &str, mag: i32, reserve: i32) -> WeaponInstance {
    let mut w = WeaponInstance::new(&sim.sandbox.weapons[sim.sandbox.weapon_idx(id).unwrap()]);
    w.mag_loaded = mag;
    w.reserve = reserve;
    w
}

fn kill(sim: &mut Simulation, ui: usize) {
    let vit = &mut sim.units[ui].vit;
    vit.body = 0.;
    vit.last_damage_tick = sim.sim_tick;
    vit.last_attacker = Some(1 - ui);
    sim.step(DT);
    assert!(!sim.units[ui].alive);
}

fn ammo(p: &WorldPickup) -> (&str, i32, i32) {
    (&p.id, p.mag_loaded.unwrap(), p.reserve.unwrap())
}

#[test]
fn backpack_equipment_all_grenade_types_and_primary_are_released_once() {
    let mut s = setup(0);
    s.units[1].primary = weapon(&s, "battle_rifle", 17, 52);
    s.units[1].secondary = Some(weapon(&s, "magnum", 3, 11));
    s.units[1].equipment = s.sandbox.equip_idx("bubbleshield");
    s.units[1].grenades = [2, 1, 1, 1];
    kill(&mut s, 1);
    let p = &s.pickups;
    assert_eq!(
        p.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
        [
            "magnum",
            "bubbleshield",
            "frag_grenade",
            "frag_grenade",
            "plasma_grenade",
            "claymore_grenade",
            "firebomb_grenade",
            "battle_rifle"
        ]
    );
    assert_eq!(ammo(&p[0]), ("magnum", 3, 11));
    assert_eq!(ammo(&p[7]), ("battle_rifle", 17, 52));
    assert!(p[1..7]
        .iter()
        .all(|p| p.mag_loaded.is_none() && p.reserve.is_none()));
    assert!(p
        .windows(2)
        .all(|pair| pair[0].handle + 1 == pair[1].handle));
    assert_ne!(p[2].release_velocity, p[3].release_velocity);
    assert!(p
        .iter()
        .all(|p| p.active && p.is_dropped && p.release_hand.abs() == 2));
    assert!(s.units[1].secondary.is_none());
    assert!(s.units[1].equipment.is_none());
    assert_eq!(s.units[1].grenades, [0; 4]);
    let expiry = p[0].change_tick.unwrap();
    assert_eq!(expiry, s.sim_tick + 30 * TICK_HZ as u32);
    for _ in 0..5 {
        s.step(DT);
    }
    assert_eq!(s.pickups.len(), 8);
    // Exercise expiry without unrelated map combat.
    s.sim_tick = expiry - 1;
    s.step(DT);
    assert!(s.pickups.is_empty());
}

#[test]
fn both_hands_and_backpack_survive_and_support_preserves_personal_slots() {
    let mut s = setup(0);
    s.units[0].primary = weapon(&s, "magnum", 3, 9);
    s.units[0].dual = Some(weapon(&s, "smg", 11, 42));
    s.units[0].secondary = Some(weapon(&s, "sniper_rifle", 2, 6));
    s.units[0].grenades = [0; 4];
    kill(&mut s, 0);
    let p = &s.pickups;
    assert_eq!(
        p.iter().map(ammo).collect::<Vec<_>>(),
        [("sniper_rifle", 2, 6), ("smg", 11, 42), ("magnum", 3, 9)]
    );
    assert_eq!(p[1].release_hand, -1);
    let mut s = setup(0);
    s.units[0].primary = weapon(&s, "machinegun_turret", 112, 0);
    s.units[0].secondary = Some(weapon(&s, "battle_rifle", 22, 82));
    let mut stowed = weapon(&s, "plasma_pistol", 0, 0);
    stowed.age = 0.35;
    s.units[0].stowed = Some(stowed);
    s.units[0].grenades = [0; 4];
    kill(&mut s, 0);
    let p = &s.pickups;
    assert_eq!(
        p.iter().map(ammo).collect::<Vec<_>>(),
        [
            ("battle_rifle", 22, 82),
            ("plasma_pistol", 0, 0),
            ("machinegun_turret", 112, 0)
        ]
    );
    assert_eq!(p[1].age, Some(0.35));
}

#[test]
fn depleted_weapons_use_the_original_deletion_and_infinite_ammo_exceptions() {
    for mode in [0, 7] {
        let mut s = setup(mode);
        s.units[0].primary = weapon(&s, "battle_rifle", 0, 0);
        s.units[0].secondary = Some(weapon(&s, "sniper_rifle", 0, 0));
        s.units[0].grenades = [0; 4];
        kill(&mut s, 0);
        assert_eq!(
            s.pickups
                .iter()
                .filter(|p| matches!(p.kind, PickupKind::Weapon(_)))
                .count(),
            if mode == 0 { 0 } else { 2 },
            "mode {mode}"
        );
    }
}

#[test]
fn release_markers_and_inherited_speed_match_the_source_switch() {
    let aim = Vec3::new(1., 0., 0.);
    let vel = Vec3::new(2., 1., 0.);
    for (kind, marker) in [
        (pickup_swap::DROP_TYPE_DROP_DUAL, 464),
        (pickup_swap::DROP_TYPE_DROP_SECONDARY, 583),
    ] {
        let (v, m) = source::toss_item(kind, aim, vel, 117);
        assert_eq!(m, marker);
        assert_eq!(v, Vec3::new(3., 0., 0.));
        assert_eq!((v, m), source::toss_item(kind, aim, vel, 347));
    }
    let (v, m) = source::toss_item(pickup_swap::DROP_TYPE_DROP, aim, vel, 117);
    assert_eq!(m, 0);
    assert!(v.y != 0. && v.z != 0.);
}
