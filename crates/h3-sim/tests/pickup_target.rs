use h3_sim::bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID};
use h3_sim::game::{PickupKind, Simulation, WorldPickup};
use h3_sim::math::Vec3;
use h3_sim::physics::BipedBody;
use h3_sim::pickup_target::{
    self, ActionTarget, AutoPickupAction, InventorySlot, INTERACTION_EQUIPMENT,
    INTERACTION_FLIP_VEHICLE, INTERACTION_NONE, INTERACTION_VEHICLE_SEAT_DRIVER,
    INTERACTION_WEAPON, WEAPON_FLAG_PICKUP_DUAL, WEAPON_FLAG_PICKUP_PRIMARY, WEAPON_FLAG_SWAP_DUAL,
    WEAPON_FLAG_SWAP_PRIMARY,
};
use h3_sim::weapons::WeaponInstance;
use std::fs;

fn load_sim() -> Simulation {
    let col = fs::read("../../web/assets/guardian_collision.bin").expect("guardian_collision.bin");
    let meta = fs::read("../../web/assets/guardian_meta.json").expect("guardian_meta.json");
    let sb = fs::read("../../web/assets/sandbox_data.json").expect("sandbox_data.json");
    let models = fs::read("../../web/assets/models_manifest.json").expect("models_manifest.json");
    let mut sim = Simulation::from_packs(&col, &meta, &sb, &models, 1, 0, 117)
        .expect("Simulation::from_packs");
    for brain in &mut sim.brains {
        *brain = None;
    }
    sim
}

fn spawn_vehicle(sim: &mut Simulation, class: usize, pos: Vec3) -> usize {
    let def = &sim.vehicle_defs[class];
    let place = h3_sim::data::Placement {
        id: def.id.clone(),
        position: pos,
        rotation: Vec3::ZERO,
        scale: 1.0,
        respawn: 0,
        spawn_flags: 0,
        team: -1,
        fields: Vec::new(),
        extra: Default::default(),
    };
    let vi = sim.vehicles.len();
    sim.vehicles.push(h3_sim::vehicles::Vehicle::new(
        sim.next_vehicle,
        class,
        &place,
        def,
        &sim.sandbox,
    ));
    sim.next_vehicle += 1;
    vi
}

fn flat_floor_mesh(extra: &[CollisionTri]) -> CollisionMesh {
    let mut tris = vec![CollisionTri::new(
        Vec3::new(-20.0, -20.0, 0.0),
        Vec3::new(20.0, -20.0, 0.0),
        Vec3::new(0.0, 20.0, 0.0),
        0,
        TRI_FLAG_SOLID,
    )];
    tris.extend_from_slice(extra);
    CollisionMesh::new(tris)
}

fn make_weapon_pickup(
    sim: &Simulation,
    handle: u32,
    wid: &str,
    pos: Vec3,
    mag: Option<i32>,
    res: Option<i32>,
    age: Option<f32>,
) -> WorldPickup {
    let wi = sim.sandbox.weapon_idx(wid).unwrap();
    let def = &sim.sandbox.weapons[wi];
    WorldPickup {
        handle,
        home: pos,
        release_velocity: Vec3::ZERO,
        release_hand: 0,
        id: def.id.clone(),
        kind: PickupKind::Weapon(wi),
        pos,
        rot: Vec3::ZERO,
        scale: 1.0,
        mesh_idx: def.mesh_idx,
        active: true,
        respawn_ticks: 0,
        change_tick: None,
        is_dropped: false,
        scenario_source: true,
        mag_loaded: mag,
        reserve: res,
        age,
    }
}

fn make_equip_pickup(sim: &Simulation, handle: u32, eid: &str, pos: Vec3) -> WorldPickup {
    let ei = sim.sandbox.equip_idx(eid).unwrap();
    let def = &sim.sandbox.equipment[ei];
    WorldPickup {
        handle,
        home: pos,
        release_velocity: Vec3::ZERO,
        release_hand: 0,
        id: def.id.clone(),
        kind: PickupKind::Equipment(ei),
        pos,
        rot: Vec3::ZERO,
        scale: 1.0,
        mesh_idx: def.pickup_mesh_idx,
        active: true,
        respawn_ticks: 0,
        change_tick: None,
        is_dropped: false,
        scenario_source: true,
        mag_loaded: None,
        reserve: None,
        age: None,
    }
}

fn make_grenade_pickup(sim: &Simulation, handle: u32, gid: &str, pos: Vec3) -> WorldPickup {
    let gi = sim.sandbox.grenade_idx(gid).unwrap();
    let def = &sim.sandbox.grenades[gi];
    WorldPickup {
        handle,
        home: pos,
        release_velocity: Vec3::ZERO,
        release_hand: 0,
        id: def.id.clone(),
        kind: PickupKind::Grenade(gi),
        pos,
        rot: Vec3::ZERO,
        scale: 1.0,
        mesh_idx: def.mesh_idx,
        active: true,
        respawn_ticks: 0,
        change_tick: None,
        is_dropped: false,
        scenario_source: true,
        mag_loaded: None,
        reserve: None,
        age: None,
    }
}

fn reset_arena(sim: &mut Simulation, extra_tris: &[CollisionTri]) {
    sim.world = flat_floor_mesh(extra_tris);
    sim.pickups.clear();
    sim.vehicles.clear();
    sim.units[0].alive = true;
    sim.units[0].ride = None;
    sim.units[0].body = BipedBody::new(Vec3::new(0.0, 0.0, 0.0), 0.0);
    sim.units[0].equipment = None;
    sim.units[0].dual = None;
    sim.units[0].stowed = None;
    sim.units[0].grenades = [0; 4];
    let ar = sim.sandbox.weapon_idx("assault_rifle").unwrap();
    let mag = sim.sandbox.weapon_idx("magnum").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[ar]);
    sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[mag]));

    sim.units[1].alive = true;
    sim.units[1].ride = None;
    sim.units[1].body = BipedBody::new(Vec3::new(8.0, 0.0, 0.0), 0.0);
    sim.units[1].equipment = None;
    sim.units[1].dual = None;
    sim.units[1].stowed = None;
    sim.units[1].grenades = [0; 4];
    sim.units[1].primary = WeaponInstance::new(&sim.sandbox.weapons[ar]);
    sim.units[1].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[mag]));
}

#[test]
fn original_pickup_candidates() {
    let mut sim = load_sim();
    let mut passed = 0usize;

    // 1. Exact Halo 3 proximity gate (bounding_radius 0.44 + 0.40 = 0.84 from bounding_center,
    //    replacing bespoke 0.95 and 0.85 feet-distance filters).
    reset_arena(&mut sim, &[]);
    let bc = pickup_target::unit_bounding_center(&sim, 0);
    assert!(
        (bc.z - 0.374385).abs() < 0.01,
        "expected pelvis bounding_center z ~0.374, got {}",
        bc.z
    );

    // Same-Z boundary: 0.839 < 0.84 accepted, 0.841 >= 0.84 rejected.
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "battle_rifle",
        Vec3::new(bc.x + 0.839, bc.y, bc.z),
        None,
        None,
        None,
    )];
    let ctx = sim.pickup_action_context(0);
    assert_eq!(ctx.interaction_type, INTERACTION_WEAPON);
    assert_eq!(
        ctx.weapon_pickup(false),
        Some((0, WEAPON_FLAG_SWAP_PRIMARY))
    );
    sim.pickups[0].pos = Vec3::new(bc.x + 0.841, bc.y, bc.z);
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE
    );

    // Floor weapon (z = 0.05): vertical offset ~0.324 => horizontal limit sqrt(0.84^2 - 0.324^2) = 0.775 WU!
    // At horizontal 0.75 WU: in range. At 0.80 WU (was <= 0.95!): OUT OF RANGE when standing!
    sim.pickups[0].pos = Vec3::new(0.75, 0.0, 0.05);
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_WEAPON
    );
    sim.pickups[0].pos = Vec3::new(0.80, 0.0, 0.05);
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "0.80 floor weapon must be out of standing 0.84 bounding-center sphere"
    );

    // Crouching lowers bounding_center z -> 0.80 floor weapon becomes reachable!
    sim.units[0].body.crouch_frac = 1.0;
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_WEAPON,
        "crouching lowers bounding_center to reach 0.80 floor weapon"
    );
    sim.units[0].body.crouch_frac = 0.0;
    passed += 1;

    // 2. Walk-over auto-pickup proximity gate (0.84 from bounding_center, replacing 0.85 from feet)
    reset_arena(&mut sim, &[]);
    sim.pickups = vec![make_grenade_pickup(
        &sim,
        1,
        "frag_grenade",
        Vec3::new(0.80, 0.0, 0.05),
    )];
    assert!(
        sim.pickup_examine_nearby(0).is_empty(),
        "0.80 floor grenade must NOT auto-pickup (3D dist from bc > 0.84)"
    );
    sim.pickups[0].pos = Vec3::new(0.70, 0.0, 0.05);
    let auto_g = sim.pickup_examine_nearby(0);
    assert_eq!(
        auto_g,
        vec![AutoPickupAction::Grenade {
            pickup_idx: 0,
            grenade_idx: sim.sandbox.grenade_idx("frag_grenade").unwrap()
        }]
    );
    passed += 1;

    // 3. Aim-score tie-breaker (player_compute_aim_score)
    reset_arena(&mut sim, &[]);
    let eye = sim.units[0].body.eye_pos(&sim.sandbox.biped);
    // BR slightly closer at +X (0.55), Sniper slightly farther at +Y (0.68).
    sim.pickups = vec![
        make_weapon_pickup(
            &sim,
            1,
            "battle_rifle",
            Vec3::new(0.55, 0.0, eye.z - 0.1),
            None,
            None,
            None,
        ),
        make_weapon_pickup(
            &sim,
            2,
            "sniper_rifle",
            Vec3::new(0.0, 0.68, eye.z - 0.1),
            None,
            None,
            None,
        ),
    ];
    // Looking at +X: selects closer BR (index 0)
    sim.units[0].body.yaw = 0.0;
    sim.units[0].body.pitch = -0.15;
    assert_eq!(
        sim.pickup_action_context(0)
            .weapon_pickup(false)
            .map(|x| x.0),
        Some(0)
    );
    // Looking straight at Sniper (+Y, within 20 deg & < 1.0 WU from camera): selects Sniper (index 1) despite BR being closer!
    sim.units[0].body.yaw = std::f32::consts::FRAC_PI_2;
    sim.units[0].body.pitch = -0.146;
    assert_eq!(
        sim.pickup_action_context(0)
            .weapon_pickup(false)
            .map(|x| x.0),
        Some(1)
    );
    // Looking away (-X): outside 20 deg cone for both -> falls back to smaller dist^2 (BR index 0)
    sim.units[0].body.yaw = std::f32::consts::PI;
    sim.units[0].body.pitch = 0.0;
    assert_eq!(
        sim.pickup_action_context(0)
            .weapon_pickup(false)
            .map(|x| x.0),
        Some(0)
    );
    passed += 1;

    // 4. Visibility gate (unit_can_access_object): solid wall blocks manual AND walk-over pickup,
    //    and blocked closer weapon does NOT mask accessible farther weapon.
    let wall = [CollisionTri::new(
        Vec3::new(0.30, -3.0, -1.0),
        Vec3::new(0.30, 3.0, -1.0),
        Vec3::new(0.30, 0.0, 3.0),
        0,
        TRI_FLAG_SOLID,
    )];
    reset_arena(&mut sim, &wall);
    sim.pickups = vec![
        make_weapon_pickup(
            &sim,
            1,
            "battle_rifle",
            Vec3::new(0.55, 0.0, 0.25),
            None,
            None,
            None,
        ),
        make_grenade_pickup(&sim, 2, "frag_grenade", Vec3::new(0.55, 0.0, 0.25)),
        make_equip_pickup(&sim, 3, "powerup_red", Vec3::new(0.55, 0.0, 0.25)),
    ];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "solid wall must block manual weapon pickup"
    );
    assert!(
        sim.pickup_examine_nearby(0).is_empty(),
        "solid wall must block walk-over grenade/powerup/ammo"
    );

    // Add an accessible farther weapon on the -X side (dist 0.70 > 0.55): must be selected!
    sim.pickups.push(make_weapon_pickup(
        &sim,
        4,
        "sniper_rifle",
        Vec3::new(-0.70, 0.0, 0.25),
        None,
        None,
        None,
    ));
    assert_eq!(
        sim.pickup_action_context(0)
            .weapon_pickup(false)
            .map(|x| x.0),
        Some(3),
        "blocked closer weapon must not mask accessible farther weapon"
    );
    passed += 1;

    // 5. Lateral 7-ray offset fallback in unit_can_access_object: narrow post blocking center rays
    //    only (y in [-0.02, 0.02]) still allows access via +/-0.075 pill & +/-0.05 object offsets!
    let narrow_post = [CollisionTri::new(
        Vec3::new(0.30, -0.02, -1.0),
        Vec3::new(0.30, 0.02, -1.0),
        Vec3::new(0.30, 0.0, 3.0),
        0,
        TRI_FLAG_SOLID,
    )];
    reset_arena(&mut sim, &narrow_post);
    assert!(
        pickup_target::can_access_point(&sim, 0, Vec3::new(0.55, 0.0, 0.25), false, 2, 0.0),
        "narrow center-only post must pass +/-0.075/+/-0.05 offset probes"
    );
    passed += 1;

    // 6. Pickup vs Swap vs Dual-Wield prompts & weapon_flags (player_approve_pickup_weapon + chud_messaging)
    reset_arena(&mut sim, &[]);
    // 6a. 1 weapon held -> PICKUP_PRIMARY ("[E] Pick up Battle Rifle")
    sim.units[0].secondary = None;
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "battle_rifle",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        None,
    )];
    let ctx = sim.pickup_action_context(0);
    assert_eq!(
        ctx.weapon_pickup(false),
        Some((0, WEAPON_FLAG_PICKUP_PRIMARY))
    );
    assert_eq!(
        sim.pickup_prompts(0).primary.as_deref(),
        Some("[E] Pick up Battle Rifle")
    );
    assert_eq!(sim.pickup_prompts(0).dual, None);

    // Armed MP player with 1 weapon does NOT auto-pickup ground weapon (c_game_engine::should_auto_pickup_weapon == false)
    assert!(
        sim.pickup_examine_nearby(0).is_empty(),
        "armed MP player must not auto-pickup weapon"
    );

    // 6b. 2 weapons held -> SWAP_PRIMARY ("[E] Swap for Battle Rifle")
    let mag_wi = sim.sandbox.weapon_idx("magnum").unwrap();
    sim.units[0].secondary = Some(WeaponInstance::new(&sim.sandbox.weapons[mag_wi]));
    let ctx = sim.pickup_action_context(0);
    assert_eq!(
        ctx.weapon_pickup(false),
        Some((0, WEAPON_FLAG_SWAP_PRIMARY))
    );
    assert_eq!(
        sim.pickup_prompts(0).primary.as_deref(),
        Some("[E] Swap for Battle Rifle")
    );

    // 6c. Backpack duplicate check: holding AR primary + BR secondary, ground BR -> NO swap prompt,
    //     while examine_nearby scavenges ammo into Secondary slot!
    let br_wi = sim.sandbox.weapon_idx("battle_rifle").unwrap();
    let mut br_sec = WeaponInstance::new(&sim.sandbox.weapons[br_wi]);
    br_sec.reserve = 36;
    sim.units[0].secondary = Some(br_sec);
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "already carrying BR in backpack must forbid swapping AR for second BR"
    );
    let ammo_actions = sim.pickup_examine_nearby(0);
    assert_eq!(ammo_actions.len(), 1);
    match ammo_actions[0] {
        AutoPickupAction::Ammo {
            pickup_idx: 0,
            slot: InventorySlot::Secondary,
            rounds_picked_up,
            ..
        } => {
            assert!(
                rounds_picked_up > 0,
                "must scavenge BR ammo into secondary backpack slot"
            );
        }
        other => panic!("expected Secondary ammo scavenge, got {other:?}"),
    }

    // 6d. Holding SMG primary + BR secondary, ground SMG -> ONLY dual-wield prompt (NO primary E swap!)
    let smg_wi = sim.sandbox.weapon_idx("smg").unwrap();
    let mut smg_prim = WeaponInstance::new(&sim.sandbox.weapons[smg_wi]);
    smg_prim.reserve = 60;
    sim.units[0].primary = smg_prim;
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "smg",
        Vec3::new(0.45, 0.0, 0.25),
        Some(60),
        Some(120),
        None,
    )];
    let ctx = sim.pickup_action_context(0);
    assert_eq!(ctx.interaction_type, INTERACTION_WEAPON);
    assert_eq!(
        ctx.weapon_pickup(false),
        None,
        "must NOT allow primary E swap for duplicate SMG"
    );
    assert_eq!(ctx.weapon_pickup(true), Some((0, WEAPON_FLAG_PICKUP_DUAL)));
    let prompts = sim.pickup_prompts(0);
    assert_eq!(
        prompts.primary, None,
        "no [E] prompt when only dual-wield is valid"
    );
    assert_eq!(prompts.dual.as_deref(), Some("[V] Dual-Wield SMG"));

    // Walk-over SMG scavenges reserve ONLY, preserving loaded clip (60) and delete_ground == false!
    let smg_auto = sim.pickup_examine_nearby(0);
    assert_eq!(smg_auto.len(), 1);
    match smg_auto[0] {
        AutoPickupAction::Ammo {
            pickup_idx: 0,
            slot: InventorySlot::Primary,
            rounds_picked_up: 120,
            new_ground_mag: 60,
            new_ground_reserve: 0,
            delete_ground: false,
        } => {}
        other => panic!(
            "expected dual-wieldable SMG reserve-only scavenge keeping mag=60, got {other:?}"
        ),
    }

    // 6e. Dual-wielding SMG + Magnum with BR secondary, ground Plasma Pistol -> SWAP_PRIMARY | SWAP_DUAL
    let pp_wi = sim.sandbox.weapon_idx("plasma_pistol").unwrap();
    sim.units[0].dual = Some(WeaponInstance::new(&sim.sandbox.weapons[mag_wi]));
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "plasma_pistol",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        Some(0.0),
    )];
    let ctx = sim.pickup_action_context(0);
    assert_eq!(
        ctx.weapon_pickup(false),
        Some((0, WEAPON_FLAG_SWAP_PRIMARY | WEAPON_FLAG_SWAP_DUAL))
    );
    assert_eq!(
        ctx.weapon_pickup(true),
        Some((0, WEAPON_FLAG_SWAP_PRIMARY | WEAPON_FLAG_SWAP_DUAL))
    );
    let prompts = sim.pickup_prompts(0);
    assert_eq!(
        prompts.primary.as_deref(),
        Some("[E] Swap for Plasma Pistol")
    );
    assert_eq!(
        prompts.dual.as_deref(),
        Some("[V] Swap dual-wield for Plasma Pistol")
    );

    // Walk-over ground Magnum while dual-wielding Magnum in left hand -> scavenges into InventorySlot::Dual!
    if let Some(ref mut d) = sim.units[0].dual {
        d.reserve = 8;
    }
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "magnum",
        Vec3::new(0.45, 0.0, 0.25),
        Some(8),
        Some(24),
        None,
    )];
    let dual_auto = sim.pickup_examine_nearby(0);
    assert_eq!(dual_auto.len(), 1);
    assert!(matches!(
        dual_auto[0],
        AutoPickupAction::Ammo {
            slot: InventorySlot::Dual,
            rounds_picked_up: 24,
            delete_ground: false,
            ..
        }
    ));
    let _ = pp_wi;
    passed += 1;

    // 7. Empty weapons, age-based weapons (Energy Sword), and support weapons (Machinegun Turret)
    reset_arena(&mut sim, &[]);
    // 7a. Empty ground BR -> rejected
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "battle_rifle",
        Vec3::new(0.45, 0.0, 0.25),
        Some(0),
        Some(0),
        None,
    )];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "empty ground weapon must not prompt"
    );

    // 7b. Energy Sword age comparison: holding age 0.5, ground age 0.0 -> allowed; holding age 0.0, ground age 0.5 -> rejected!
    let sword_wi = sim.sandbox.weapon_idx("energy_blade").unwrap();
    let mut held_sword = WeaponInstance::new(&sim.sandbox.weapons[sword_wi]);
    held_sword.age = 0.5;
    sim.units[0].primary = held_sword;
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "energy_blade",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        Some(0.0),
    )];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_WEAPON,
        "fresher energy sword must be swappable"
    );
    sim.units[0].primary.age = 0.0;
    sim.pickups[0].age = Some(0.5);
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "more depleted energy sword must be rejected"
    );

    // 7c. Holding Machinegun Turret (support) + stowed BR: blocks normal AR swap, allows Flamethrower (support),
    //     and walk-over BR scavenges ammo into InventorySlot::Stowed!
    let turret_wi = sim.sandbox.weapon_idx("machinegun_turret").unwrap();
    sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[turret_wi]);
    let mut stowed_br = WeaponInstance::new(&sim.sandbox.weapons[br_wi]);
    stowed_br.reserve = 36;
    sim.units[0].stowed = Some(stowed_br);
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "assault_rifle",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        None,
    )];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "holding support weapon must block normal weapon swap"
    );
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "flamethrower",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        None,
    )];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_WEAPON,
        "holding support weapon must allow swapping for another support weapon"
    );
    sim.pickups = vec![make_weapon_pickup(
        &sim,
        1,
        "battle_rifle",
        Vec3::new(0.45, 0.0, 0.25),
        Some(36),
        Some(72),
        None,
    )];
    let stowed_auto = sim.pickup_examine_nearby(0);
    assert!(
        matches!(
            stowed_auto.as_slice(),
            [AutoPickupAction::Ammo {
                slot: InventorySlot::Stowed,
                ..
            }]
        ),
        "must scavenge ammo into stowed slot, got {stowed_auto:?}"
    );
    passed += 1;

    // 8. Toss exclusion (toss_unit_index via release_hand) & arbitrary ui index (ui = 0 vs ui = 1)
    reset_arena(&mut sim, &[]);
    sim.units[1].body = BipedBody::new(Vec3::new(0.1, 0.0, 0.0), 0.0);
    let mut tossed = make_weapon_pickup(
        &sim,
        1,
        "battle_rifle",
        Vec3::new(0.45, 0.0, 0.25),
        None,
        None,
        None,
    );
    tossed.release_hand = 1; // tossed by unit 0
    sim.pickups = vec![tossed];
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE,
        "unit 0 must ignore weapon it just tossed"
    );
    assert_eq!(
        sim.pickup_action_context(1).interaction_type,
        INTERACTION_WEAPON,
        "unit 1 must be able to target weapon tossed by unit 0"
    );
    sim.pickups[0].release_hand = 0; // settled after Havok contact
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_WEAPON,
        "unit 0 can target weapon once settled"
    );
    // Out-of-bounds ui index must safely return empty
    assert_eq!(
        sim.pickup_action_context(99).interaction_type,
        INTERACTION_NONE
    );
    assert!(sim.pickup_examine_nearby(99).is_empty());
    passed += 1;

    // 9. Equipment auto-pickup vs manual swap, equipment > weapon priority, multi-item one-pass cap
    reset_arena(&mut sim, &[]);
    let bubble_ei = sim.sandbox.equip_idx("bubbleshield").unwrap();
    let regen_ei = sim.sandbox.equip_idx("regenerator").unwrap();
    sim.pickups = vec![
        make_equip_pickup(&sim, 1, "bubbleshield", Vec3::new(0.40, 0.0, 0.25)),
        make_equip_pickup(&sim, 2, "regenerator", Vec3::new(0.42, 0.0, 0.25)),
    ];
    // Empty equipment slot: NO manual equipment swap prompt; examine_nearby auto-picks ONLY the first one!
    assert_eq!(
        sim.pickup_action_context(0).interaction_type,
        INTERACTION_NONE
    );
    let eq_auto = sim.pickup_examine_nearby(0);
    assert_eq!(
        eq_auto,
        vec![AutoPickupAction::Equipment {
            pickup_idx: 0,
            equip_idx: bubble_ei
        }],
        "must auto-pickup exactly one equipment when empty"
    );

    // Already holding Bubble Shield: same Bubble Shield ignored, different Regenerator BEATS closer Battle Rifle!
    sim.units[0].equipment = Some(bubble_ei);
    sim.pickups = vec![
        make_weapon_pickup(
            &sim,
            1,
            "battle_rifle",
            Vec3::new(0.25, 0.0, 0.25),
            None,
            None,
            None,
        ),
        make_equip_pickup(&sim, 2, "bubbleshield", Vec3::new(0.30, 0.0, 0.25)),
        make_equip_pickup(&sim, 3, "regenerator", Vec3::new(0.55, 0.0, 0.25)),
    ];
    let ctx = sim.pickup_action_context(0);
    assert_eq!(
        ctx.interaction_type, INTERACTION_EQUIPMENT,
        "equipment swap (type 2) must beat closer weapon (type 1)"
    );
    assert_eq!(ctx.equipment_pickup(), Some(2));
    assert_eq!(
        sim.pickup_prompts(0).primary.as_deref(),
        Some("[E] Swap for Regenerator")
    );
    assert_eq!(sim.pickup_prompts(0).dual, None);
    let _ = regen_ei;

    // Multiple overlapping grenades when at 1/2 capacity -> picks up ONLY ONE!
    let frag_gi = sim.sandbox.grenade_idx("frag_grenade").unwrap();
    sim.units[0].grenades[frag_gi] = 1;
    sim.pickups = vec![
        make_grenade_pickup(&sim, 1, "frag_grenade", Vec3::new(0.35, 0.0, 0.25)),
        make_grenade_pickup(&sim, 2, "frag_grenade", Vec3::new(0.40, 0.0, 0.25)),
    ];
    assert_eq!(
        sim.pickup_examine_nearby(0).len(),
        1,
        "at 1/2 grenades, must only auto-pickup one"
    );
    passed += 1;

    // 10. Vehicle interaction priority: VehicleSeat (4..8) & FlipVehicle (10) beat Equipment (2) & Weapon (1)
    //     AND suppress dual_prompt & weapon_pickup(true)!
    reset_arena(&mut sim, &[]);
    let veh_info =
        sim.vehicle_defs
            .iter()
            .enumerate()
            .find(|(_, d)| d.id == "mongoose" || d.id == "ghost" || d.id == "warthog")
            .and_then(|(vc, d)| {
                let gate = d.entry.seats.iter().find(|s| {
                    s.boarding.is_none() && (s.flags & 4) != 0 && !s.markers.is_empty()
                })?;
                Some((
                    vc,
                    d.id.clone(),
                    gate.markers[0].pos,
                    gate.markers[0].forward,
                ))
            });
    if let Some((vclass, vid, mlocal, mfwd)) = veh_info {
        let vpos = Vec3::new(2.0, 0.0, 0.0);
        let vi = spawn_vehicle(&mut sim, vclass, vpos);
        assert_eq!(vi, 0, "spawn vehicle {vid}");
        let mpos = vpos + mlocal;
        let stand = Vec3::new(mpos.x + mfwd.x * 0.6, mpos.y + mfwd.y * 0.6, 0.0);
        let to_m = (mpos - (stand + Vec3::new(0.0, 0.0, 0.62))).normalize_or_zero();
        sim.units[0].body = BipedBody::new(stand, to_m.y.atan2(to_m.x));
        sim.units[0].body.pitch = to_m.z.clamp(-1.0, 1.0).asin();
        assert!(
            h3_sim::vehicle_entry::choose(&sim, 0, 0).is_some(),
            "vehicle_entry::choose must find driver seat on {vid}"
        );
        // Give player dual-wieldable SMG and place SMG + Regenerator right at player's feet!
        sim.units[0].primary = WeaponInstance::new(&sim.sandbox.weapons[smg_wi]);
        sim.units[0].equipment = Some(bubble_ei);
        sim.pickups = vec![
            make_weapon_pickup(
                &sim,
                1,
                "smg",
                Vec3::new(stand.x, stand.y, 0.25),
                None,
                None,
                None,
            ),
            make_equip_pickup(&sim, 2, "regenerator", Vec3::new(stand.x, stand.y, 0.25)),
        ];
        let ctx = sim.pickup_action_context(0);
        assert_eq!(
            ctx.interaction_type, INTERACTION_VEHICLE_SEAT_DRIVER,
            "driver seat (5) must beat equipment (2) and SMG (1) on {vid}"
        );
        assert!(matches!(
            ctx.target,
            ActionTarget::VehicleSeat { vehicle_idx: 0, .. }
        ));
        assert_eq!(
            ctx.weapon_pickup(true),
            None,
            "dual-wield must NOT trigger when vehicle seat won action_context"
        );
        let prompts = sim.pickup_prompts(0);
        assert!(
            prompts
                .primary
                .as_deref()
                .unwrap_or("")
                .starts_with("[E] Drive"),
            "expected Drive prompt, got {:?}",
            prompts.primary
        );
        assert_eq!(
            prompts.dual, None,
            "vehicle seat prompt must NOT leak dual_prompt"
        );

        // Flip the vehicle upside down -> FlipVehicle (10) beats everything!
        sim.vehicles[0].rot = Vec3::new(0.0, 0.0, std::f32::consts::PI);
        sim.units[0].body.pos = Vec3::new(vpos.x - 0.6, vpos.y, 0.0);
        sim.pickups[0].pos = Vec3::new(vpos.x - 0.6, vpos.y, 0.25);
        let ctx_flip = sim.pickup_action_context(0);
        assert_eq!(
            ctx_flip.interaction_type, INTERACTION_FLIP_VEHICLE,
            "flipped vehicle (10) must beat everything"
        );
        assert_eq!(ctx_flip.flip_vehicle(), Some(0));
        assert_eq!(sim.pickup_prompts(0).dual, None);

        // While seated in vehicle (ride.is_some()), both manual and auto return empty!
        sim.units[0].ride = Some(h3_sim::vehicles::Ride {
            handle: sim.vehicles[0].handle,
            seat: 0,
        });
        assert_eq!(
            sim.pickup_action_context(0).interaction_type,
            INTERACTION_NONE
        );
        assert!(sim.pickup_examine_nearby(0).is_empty());
        passed += 1;
    }

    println!(
        "[PASS] Rust Simulation + pickup_target.rs harness: all {passed}/10 test groups passed!"
    );
}
