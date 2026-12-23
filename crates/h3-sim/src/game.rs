//! Full 30 Hz Halo 3 Guardian match simulation, Slayer modes, combat, medals,
//! audio events, H3RF render frame packing, and HUD JSON serialization.

use crate::bots::{BotBrain, BotUnitView, NavGraph, PickupView};
use crate::bvh::CollisionMesh;
use crate::clock::{Clock, DT, TICK_HZ};
use crate::damage::{
    apply_damage, find_melee_lunge_target, is_back_smack, melee_dash_step, resolve_melee_clash,
    step_vitality, wrap_angle, Vitality,
};
use crate::data::{load_h3c1, GuardianMeta, SandboxData};
use crate::frame::{RenderFrame, UNIT_STRIDE};
use crate::math::{Rng, Vec3};
use crate::observer::DeadCamera;
use crate::physics::{
    step_biped_physics_with_traits, BipedBody, CompiledLift, PlayerInput, BTN_DUAL_WIELD, BTN_EQUIP,
    BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_MELEE, BTN_RELOAD, BTN_RELOAD_LEFT,
    BTN_SWITCH_WEAPON,
};
use crate::sandbox::{CompiledSandbox, WeaponDef, CANONICAL_EQUIPMENT};
use crate::weapons::{
    apply_gravity_hammer_wave, can_damage,
    ray_intersect_unit, step_equipment, step_projectiles, step_weapon_firing,
    throw_grenade, AttachedNeedle, DeployedEquipment, Projectile, TransientVfx,
    UnitSnapshot, VfxKind, WeaponInstance, ZoomState,
};
use serde::Serialize;

#[path="throws.rs"]
mod throws;
#[path="inventory.rs"]
pub(crate) mod inventory;
#[path="network_prediction.rs"]
pub(crate) mod network_prediction;

pub const BTN_PICKUP: u32 = 1 << 12;

#[inline]
pub fn weapon_stance_class(name: &str, dual_active: bool) -> u8 {
    if dual_active {
        return 2;
    }
    match name {
        "energy_blade" => 3,
        "gravity_hammer" | "golf_club" => 4,
        "rocket_launcher" | "spartan_laser" | "flak_cannon" => 5,
        "brute_shot" | "sentinel_gun" => 6,
        "flamethrower" | "machinegun_turret" | "plasma_cannon" | "missile_pod" => 7,
        "magnum" | "automag" | "plasma_pistol" | "spike_rifle" | "excavator" | "needler" => 1,
        _ => 0,
    }
}

#[inline]
fn fire_ticks_for_weapon(def: &WeaponDef, dual: bool) -> u16 {
    def.clip("fire_1", dual).map_or(0, |clip| clip.total)
}

#[inline]
pub(crate) fn ready_ticks_for_weapon(def: &WeaponDef) -> u16 {
    def.clip("ready", false).map_or(0, |clip| clip.total)
}

pub const CANONICAL_WEAPONS: [(&str, &str); 28] = [
    ("assault_rifle", "Assault Rifle"),
    ("battle_rifle", "Battle Rifle"),
    ("covenant_carbine", "Covenant Carbine"),
    ("smg", "SMG"),
    ("smg_silenced", "Silenced SMG"),
    ("magnum", "Magnum"),
    ("automag", "Automag"),
    ("shotgun", "Shotgun"),
    ("sniper_rifle", "Sniper Rifle"),
    ("beam_rifle", "Beam Rifle"),
    ("plasma_pistol", "Plasma Pistol"),
    ("plasma_rifle", "Plasma Rifle"),
    ("plasma_rifle_red", "Brute Plasma Rifle"),
    ("spike_rifle", "Spiker"),
    ("excavator", "Mauler"),
    ("needler", "Needler"),
    ("brute_shot", "Brute Shot"),
    ("rocket_launcher", "Rocket Launcher"),
    ("spartan_laser", "Spartan Laser"),
    ("flak_cannon", "Fuel Rod Cannon"),
    ("sentinel_gun", "Sentinel Beam"),
    ("energy_blade", "Energy Sword"),
    ("gravity_hammer", "Gravity Hammer"),
    ("flamethrower", "Flamethrower"),
    ("machinegun_turret", "Machinegun Turret"),
    ("plasma_cannon", "Plasma Cannon"),
    ("missile_pod", "Missile Pod"),
    ("golf_club", "Golf Club"),
];

// The pregame roster can show the same names without loading the simulation.
const ROSTER: &str = include_str!("../../../web/roster.txt");

#[derive(Clone, Debug)]
struct MeleeState {
    hammer_powered: bool,
    impact_frame: u16,
    lunge_target: Option<usize>,
    lunge_ticks: u16,
    is_sword: bool,
    swing_ticks: u16,
    swing_total: u16,
    cooldown_ticks: u16,
    hit_applied: bool,
    clang_resolved: bool,
}

impl Default for MeleeState {
    fn default() -> Self {
        Self {
            hammer_powered: false,
            impact_frame: 0,
            lunge_target: None,
            lunge_ticks: 0,
            is_sword: false,
            swing_ticks: 0,
            swing_total: 0,
            cooldown_ticks: 0,
            hit_applied: false,
            clang_resolved: false,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Unit {
    pub id: usize,
    pub name: String,
    pub team: i32,
    pub armor_color: u8,
    pub body: BipedBody,
    pub ride: Option<crate::vehicles::Ride>,
    pub transit: Option<crate::boarding::Task>,
    pub vit: Vitality,
    pub primary: WeaponInstance,
    pub secondary: Option<WeaponInstance>,
    // units.cpp::unit_drop_unused_support_weapons keeps the held support
    // slot separate from the ordinary two-weapon inventory.
    pub stowed: Option<WeaponInstance>,
    pub dual: Option<WeaponInstance>,
    pub grenades: [i32; 4],
    pub active_grenade: usize,
    pub grenade_recharge_ticks: u16,
    pub equipment: Option<usize>,
    pub zoom: ZoomState,
    melee: MeleeState,
    pub melee_remaining_ticks: u16,
    inventory: inventory::Motor,
    pub alive: bool,
    pub spawn_seq: u32,
    pub(crate) spawn_tick:i32,
    pub respawn_timer: f32,
    pub respawn_penalty_ticks: i32,
    pub last_fired_tick: u32,
    pub damage_flash: f32,
    pub flare_alpha: f32,
    pub recoil_kick: f32,
    pub screen_shake: f32,
    pub hit_marker_ticks: u8,
    pub kill_marker_ticks: u8,
    pub footstep_phase_acc: f32,
    pub kills: i32,
    pub deaths: i32,
    pub assists: i32,
    pub score: i32,
    pub spree: i32,
    pub multikill: u8,
    pub multikill_timer: f32,
    pub recent_damagers: Vec<(usize, u32)>,
    pub input: PlayerInput,
    pub charging_audio: [Option<(String, u32)>; 2],
    pub fire_seq: u32,
    pub fire_ticks: u16,
    pub fire_total: u16,
    pub dual_fire_seq: u32,
    pub dual_fire_ticks: u16,
    pub dual_fire_total: u16,
    pub action_kind: u8,
    pub action_ticks: u16,
    pub action_total: u16,
    pub action_seq: u32,
    throw: Option<throws::Throw>,
    pub prev_grounded: bool,
    pub airborne_ticks: u16,
    previous: DisplaySample,
}

// port/app/features/high_hz_interpolation.cpp, record and blend the two
// adjacent ticks. Keep discrete state changes and mouse look immediate.
#[derive(Clone, Copy, Debug, Default)]
struct DisplaySample {
    spawn: u32,
    alive: bool,
    crouch: f32,
    walk: f32,
    recoil: f32,
    shake: f32,
    velocity: Vec3,
    reload: f32,
    reload_stage: u8,
    left_reload: f32,
    left_stage: u8,
    left_weapon: Option<usize>,
    action: f32,
    action_seq: u32,
    weapon: usize,
}

impl DisplaySample {
    fn capture(u: &Unit) -> Self {
        let progress = |left: u16, total: u16| {
            if left == 0 || total == 0 { 0.0 } else {
                (1.0 - f32::from(left) / f32::from(total)).max(0.001)
            }
        };
        Self {
            spawn: u.spawn_seq, alive: u.alive,
            crouch: u.body.crouch_frac, walk: u.body.walk_phase, recoil: u.recoil_kick,
            shake: u.screen_shake, velocity: u.body.vel,
            reload: progress(u.primary.reload_ticks,u.primary.reload_total_ticks),
            reload_stage: u.primary.reload_stage,
            left_reload:u.dual.as_ref().map_or(0.0, |w|progress(w.reload_ticks,w.reload_total_ticks)),
            left_stage:u.dual.as_ref().map_or(0,|w|w.reload_stage),
            left_weapon:u.dual.as_ref().map(|w|w.weapon_idx),
            action: progress(u.action_ticks,u.action_total), action_seq: u.action_seq,
            weapon: u.primary.weapon_idx,
        }
    }
    fn sample(u: &Unit, t: f32) -> Self {
        let mut cur = Self::capture(u);
        let old = u.previous;
        if cur.spawn != old.spawn || old.alive != cur.alive || !cur.alive {
            return cur;
        }
        let blend = |a:f32, b:f32| a + (b-a)*t;
        cur.crouch = blend(old.crouch,cur.crouch);
        cur.walk = blend(old.walk,cur.walk);
        cur.recoil = blend(old.recoil,cur.recoil);
        cur.shake = blend(old.shake,cur.shake);
        if u.prev_grounded == u.body.grounded && (cur.velocity.z - old.velocity.z).abs() <= crate::sandbox::GRAVITY * DT {
            cur.velocity = old.velocity.lerp(cur.velocity,t);
        }
        if cur.left_stage == old.left_stage && cur.left_weapon == old.left_weapon && cur.left_reload >= old.left_reload {
            cur.left_reload = blend(old.left_reload,cur.left_reload);
        }
        if cur.weapon == old.weapon && cur.reload_stage == old.reload_stage && cur.reload >= old.reload {
            cur.reload = blend(old.reload,cur.reload).max(if cur.reload > 0.0 {0.001} else {0.0});
        }
        if cur.action_seq == old.action_seq && cur.action > 0.0 {
            cur.action = blend(old.action,cur.action);
        }
        cur
    }
}

impl Unit {
    pub(crate) fn throwing(&self)->bool{self.throw.is_some()}
    #[inline]
    pub(crate) fn trigger_action(&mut self, kind: u8, ticks: u16) {
        if kind == 1 {
            self.primary.equipped_ticks = 0;
        }
        self.action_kind = kind;
        self.action_ticks = ticks;
        self.action_total = ticks;
        self.action_seq = self.action_seq.wrapping_add(1);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PickupKind {
    Weapon(usize),
    Grenade(usize),
    Equipment(usize),
}

#[derive(Clone, Debug)]
pub struct WorldPickup {
    pub handle: u32,
    pub home: Vec3,
    pub release_velocity: Vec3,
    pub release_hand: i32,
    pub id: String,
    pub kind: PickupKind,
    pub pos: Vec3,
    pub rot: Vec3,
    pub scale: f32,
    pub mesh_idx: u16,
    pub active: bool,
    pub respawn_ticks: u32,
    // Absolute tick so a pickup consumed before the timer pass and a
    // walk-over pickup consumed after it have the same lifetime.
    pub change_tick: Option<u32>,
    pub is_dropped: bool,
    /// Survives subsequent handoffs for the scenario abandonment timer.
    pub scenario_source: bool,
    pub mag_loaded: Option<i32>,
    pub reserve: Option<i32>,
    pub age: Option<f32>,
}

impl WorldPickup {
    fn deactivate(&mut self,tick:u32) {
        self.active=false;
        self.change_tick=(self.respawn_ticks>0).then(||tick.saturating_add(self.respawn_ticks));
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct AudioEvent {
    /// Stable unit slot and hand. Unattached effects use the world position.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id:Option<u32>,
    pub key: String,
    pub pos: Option<[f32; 3]>,
    pub gain: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct KillFeedEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context:Option<i32>,
    pub text: String,
    pub killer: String,
    pub victim: String,
    pub weapon: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub assassination: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub splatter: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sticky: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sniper_headshot: bool,
}

#[derive(Clone, Debug)]
struct MedalEntry {
    id: String,
    label: String,
    ttl: f32,
}

pub struct Simulation {
    pub listener: crate::listener_audio::Listener,
    pub(crate) tracker: crate::motion_sensor::Tracker,
    pub(crate) beam_contacts:Vec<(u32,usize,usize,f32)>,
    pub impulses:Vec<crate::rigid::Impulse>,
    pub corpse_cmds: Vec<crate::corpse_response::CorpseCommand>,
    pub corpse_rng: u32,
    pub world: CollisionMesh,
    pub scenery: Vec<crate::scenery::Scenery>,
    pub meta: GuardianMeta,
    pub contacts:crate::data::ContactTable,
    pub sandbox: CompiledSandbox,
    pub lifts: Vec<CompiledLift>,
    pub vehicle_defs: Vec<crate::vehicles::Definition>,
    pub biped_camera: crate::seat_camera::Track,
    pub seat_clips: crate::boarding::ClipLibrary,
    pub editor: Option<Box<crate::forge::Editor>>,
    pub vehicles: Vec<crate::vehicles::Vehicle>,
    pub next_vehicle: u32,
    pub nav: NavGraph,
    pub clock: Clock,
    pub(crate) seat_camera:crate::seat_camera::SeatCameraState,
    pub(crate) frame_dt:f32,
    pub dead_camera: Option<DeadCamera>,
    first_person: crate::first_person::Motion,
    pub sim_tick: u32,
    pub bot_difficulty: i32,
    pub rng: Rng,
    pub mode: u32,
    pub bot_count: u32,
    pub centered_crosshair:bool,
    pub(crate) script: crate::scripted_slayer::Mode,
    pub stock: Option<Box<crate::objectives::Match>>,
    pub triggers: crate::objectives::Triggers,
    pub score_to_win: i32,
    pub match_time_s: f32,
    pub time_limit_s: f32,
    pub match_over: bool,
    pub winner_name: String,
    pub units: Vec<Unit>,
    pub brains: Vec<Option<BotBrain>>,
    pub pickups: Vec<WorldPickup>,
    pub next_pickup: u32,
    pub projectiles: Vec<Projectile>,
    pub attached_needles: Vec<AttachedNeedle>,
    pub active_effects: Vec<crate::projectile_effects::Active>,
    pub equipments: Vec<DeployedEquipment>,
    pub vfx: Vec<TransientVfx>,
    pub surface_hits: Vec<crate::surface_hits::SurfaceHit>,
    pub kill_feed: Vec<KillFeedEntry>,
    medals: Vec<MedalEntry>,
    pub audio_events: Vec<AudioEvent>,
    pub next_id: u32,
    pub thirty_sec_announced: bool,
    pub timer_announced_mask: u8,
    pub last_timer_beep_sec: i32,
    pub game_over_announced: bool,
    pub prev_leader_was_local: bool,
    pub render_buf: Vec<f32>,
    pub hud_json_buf: String,
    // High-Hz human input staging:
    /// Stable simulation order is identical on every machine. Only the observer,
    /// input device, audio listener and local HUD follow this index.
    pub local: usize,
    pub human_count: usize,
    pub(crate) online: Option<crate::multiplayer::NetworkMatch>,
    pub human_input: PlayerInput,
    pub(crate) controls: crate::player_controls::Controls,
    pub latched_buttons: u32,
    pub pending_switch_grenade: i32,
    pub pending_give_weapon: i32,
    pub pending_give_equip: i32,
    spawn_positions: Vec<Vec3>,
    pub(crate) vits_buf: Vec<Vitality>,
    weapons_catalog_json: serde_json::Value,
    equipment_catalog_json: serde_json::Value,
    pickup_prompt: Option<String>,
    dual_prompt: Option<String>,
    pub(crate) red_reticle: bool,
    headshot_reticle: bool,
    friendly_reticle: bool,
    plasma_lock: bool,
}

impl Simulation {
    pub fn from_packs(
        coll_bytes: &[u8],
        meta_bytes: &[u8],
        sandbox_bytes: &[u8],
        models_bytes: &[u8],
        bot_count: u32,
        mode: u32,
        seed: u32,
    ) -> Result<Self, String> {
        let mut meta = GuardianMeta::parse(meta_bytes)?;
        let mut sdata = SandboxData::parse(sandbox_bytes, models_bytes)?;
        // Web level packs carry only the active scenario's material tables.
        // Native fixture packs still bundle the complete map catalog.
        if let Some(table) = meta.map_materials.take() {
            sdata.impact_materials.maps.insert(meta.map.clone(), table);
        }
        sdata.impact_materials.maps.retain(|key, _| key == &meta.map);
        if sdata.impact_materials.maps.is_empty() {
            return Err("missing level impact table".into());
        }
        let mut sandbox = CompiledSandbox::compile(&sdata)?;
        crate::scripted_slayer::Mode::validate(&sandbox)?;
        sandbox.impact_map.clone_from(&meta.map);
        let mut world = load_h3c1(coll_bytes, 250_000)?;
        let screens: std::collections::BTreeSet<_> = meta.object_colliders.iter()
            .filter(|o| o.shield).map(|o| o.instance).collect();
        if !screens.is_empty() {
            for face in &mut world.tris {
                if screens.contains(&face.instance) {
                    face.flags = (face.flags & !crate::bvh::TRI_FLAG_SOLID) | crate::bvh::TRI_FLAG_SHIELD;
                }
            }
        }
        if world.tris.is_empty() {
            return Err("empty H3C1 collision mesh".into());
        }
        let lifts = CompiledLift::from_placements(&meta.lifts);
        let scenery = meta.crates.iter().map(|p| crate::scenery::Scenery::from_placement(p,&world,&sdata,&sandbox))
            .collect::<Result<Vec<_>,_>>()?;
        let nav = NavGraph::build(&world, &meta, &lifts, &sandbox.biped);
        let spawn_positions: Vec<Vec3> = meta.spawns.iter().map(|s| s.position).collect();
        let weapons_catalog_json = serde_json::Value::Array(
            CANONICAL_WEAPONS
                .iter()
                .enumerate()
                .map(|(idx, (id, name))| serde_json::json!({ "idx": idx, "id": id, "name": name }))
                .collect(),
        );
        let equipment_catalog_json = serde_json::Value::Array(
            CANONICAL_EQUIPMENT
                .iter()
                .enumerate()
                .map(|(idx, &id)| {
                    let name = sandbox
                        .equip_idx(id)
                        .map_or(id, |ei| sandbox.equipment[ei].display_name.as_str());
                    serde_json::json!({ "idx": idx, "id": id, "name": name })
                })
                .collect(),
        );

        let tracker=crate::motion_sensor::Tracker::new(&sdata);
        let contacts=meta.contact_table.take().or_else(|| sdata.contacts.remove(&meta.map))
            .ok_or("missing level contact table")?;
        if contacts.pairs.is_empty()||contacts.pairs.iter().flatten().any(|v|!v.is_finite()||*v<0.)
           || world.tris.iter().any(|t|contacts.index(t)>=contacts.pairs.len()) {
            return Err("invalid level contact table".into());
        }
        let mut vehicle_defs=std::mem::take(&mut sdata.vehicle_defs);
        for d in &mut vehicle_defs {
            for seat in &mut d.seats {
                if let Some(m)=&mut seat.mount { m.prepare()?; }
            }
            // The shared biped/shot query uses the detailed shapes, not the
            // environment proxy surrounding the Elephant's open cargo bay.
            if !d.proxy_layers.is_empty() {
                if d.planes.len()!=d.proxy_layers.len() {return Err("vehicle primitive layer count".into())}
                let mask=crate::ffi::sim_collision_mask(11);
                let mut layers=d.proxy_layers.iter();
                std::sync::Arc::make_mut(&mut d.planes).retain(|_| {
                    let layer=*layers.next().unwrap();
                    layer<32 && mask & (1<<layer)!=0
                });
            }
            if !d.early_mover.is_empty() {
                d.platform_faces = crate::moving_ground::faces(&d.planes);
            }
            d.material_index = sandbox.impact_materials.material_index(&d.material);
            d.multipliers=crate::scenery::material_multipliers(&sdata,&sandbox,&d.material);
            d.flash=crate::sandbox::Flash::load(&sdata,&d.visual);
            d.collision_effect=sdata.globals["collision damage effect"].as_str()
                .and_then(|p|sandbox.dmg_path_to_idx.get(p)).copied();
            d.blast=sdata.tags.get(&d.visual).and_then(|effect|effect["events"].as_array())
                .into_iter().flatten().flat_map(|e|e["parts"].as_array().into_iter().flatten())
                .filter_map(|part|part["type"].as_str())
                .find_map(|p|sandbox.dmg_path_to_idx.get(p).copied());
        }
        let mut sim = Self {
            biped_camera:sdata.biped_camera,
            controls: crate::player_controls::Controls::new(&sdata.player_look, &sandbox)?,
            listener: Default::default(),
            tracker,contacts,vehicle_defs,seat_clips:sdata.seat_clips, vehicles:Vec::new(), next_vehicle:1,
            editor: None,
            beam_contacts:Vec::new(),
            impulses: Vec::new(),
            corpse_cmds: Vec::new(),
            corpse_rng: seed.max(1),
            scenery,
            world,
            triggers: crate::objectives::Triggers::load(&meta)?,
            stock: None,
            meta,
            sandbox,
            lifts,
            nav,
            clock: Clock::default(),
            dead_camera: None,
            seat_camera:Default::default(),
            frame_dt:0.,
            first_person: Default::default(),
            centered_crosshair:false,
            sim_tick: 0,
            bot_difficulty: crate::bots::BOT_DIFFICULTY_NORMAL,
            rng: Rng::new(u64::from(seed.max(1))),
            mode,
            bot_count,
            script: Default::default(),
            score_to_win: 25,
            match_time_s: 0.0,
            time_limit_s: 600.0,
            match_over: false,
            winner_name: String::new(),
            units: Vec::new(),
            brains: Vec::new(),
            pickups: Vec::new(),
            next_pickup: 1,
            projectiles: Vec::new(),
            attached_needles: Vec::new(),
            active_effects: Vec::new(),
            equipments: Vec::new(),
            vfx: Vec::new(),
            surface_hits: Vec::new(),
            kill_feed: Vec::new(),
            medals: Vec::new(),
            audio_events: Vec::new(),
            next_id: 1,
            thirty_sec_announced: false,
            timer_announced_mask: 0,
            last_timer_beep_sec: 11,
            game_over_announced: false,
            prev_leader_was_local: false,
            render_buf: Vec::with_capacity(2048),
            hud_json_buf: String::with_capacity(4096),
            local: 0, human_count: 1, online: None,
            human_input: PlayerInput::default(),
            latched_buttons: 0,
            pending_switch_grenade: 0,
            pending_give_weapon: -1,
            pending_give_equip: -1,
            spawn_positions,
            vits_buf: Vec::with_capacity(16),
            weapons_catalog_json,
            equipment_catalog_json,
            pickup_prompt: None,
            dual_prompt: None,
            red_reticle: false,
            headshot_reticle: false,
            friendly_reticle: false,
            plasma_lock: false,
        };
        sim.reset_match(bot_count, mode, seed);
        Ok(sim)
    }

    fn safe_spawn_yaw(&self, pos: Vec3, yaw: f32) -> f32 {
        let fwd = Vec3::new(yaw.cos(), yaw.sin(), 0.0);
        let eye = pos + Vec3::new(0.0, 0.0, self.sandbox.biped.standing_eye);
        let hit_wall = self.world.raycast(eye, fwd, 3.0).is_some();
        if !hit_wall {
            let ahead = pos + fwd * 3.0 + Vec3::new(0.0, 0.0, 0.5);
            let floor_ok = self
                .world
                .ground_height_below(ahead, 2.5)
                .is_some_and(|(gz, _)| gz > self.meta.kill_drop_top_z + 0.5);
            if !floor_ok {
                let arena_center = Vec3::new(0.0, -14.0, 18.0);
                return (arena_center.y - pos.y).atan2(arena_center.x - pos.x);
            }
        }
        wrap_angle(yaw)
    }

    pub fn has_teams(&self) -> bool {
        self.sandbox.swat.for_mode(self.mode).map_or(self.mode == 1, |v| v.teams_enabled())
    }

    pub fn reset_match(&mut self, bot_count: u32, mode: u32, seed: u32) {
        self.sandbox.swat.custom = None;
        self.reset_local(bot_count, mode, seed);
    }

    pub fn start_variant(&mut self, bot_count: u32, mode: u32, seed: u32, rules: &crate::variant_editor::Rules) -> Result<(), &'static str> {
        self.sandbox.swat.custom = Some(self.sandbox.swat.build_custom(mode, rules)?);
        self.editor = None;
        self.reset_local(bot_count, mode, seed);
        Ok(())
    }

    fn reset_local(&mut self, bot_count: u32, mode: u32, seed: u32) {
        self.local = 0;
        self.human_count = 1;
        self.online = None;
        self.populate_match(bot_count, mode, seed, &[]);
    }

    pub(crate) fn populate_match(&mut self, bot_count: u32, mode: u32, seed: u32,
        roster: &[crate::multiplayer::Slot]) {
        self.clock.reset();
        self.controls.reset_pad();
        self.frame_dt=0.;
        self.sim_tick = 0;
        self.rng = Rng::new(u64::from(seed.max(1)));
        self.corpse_rng = seed.max(1);
        self.mode = if mode <= 4 || self.sandbox.swat.for_mode(mode).is_some() { mode } else { 0 };
        self.bot_count = bot_count.min(15);
        self.score_to_win = match self.mode {
            1 | 4 => 50,
            _ => 25,
        };
        self.time_limit_s = 600.0;
        if let Some(variant) = self.sandbox.swat.for_mode(self.mode) {
            self.score_to_win = variant.score_to_win();
            self.time_limit_s = variant.time_limit_seconds();
        }
        self.script = self.sandbox.swat.script(self.mode).map(|script|
            crate::scripted_slayer::Mode::initialize(self, script, seed, self.human_count + self.bot_count as usize)
        ).unwrap_or_default();
        self.stock=self.sandbox.swat.stock_mode(self.mode).map(|v|
            Box::new(crate::objectives::Match::new(v,seed,self.human_count+self.bot_count as usize)));
        self.populate_round(seed,roster);
    }

    pub(crate) fn units_are_allies(&self, a: usize, b: usize) -> bool {
        if a == b {
            return true;
        }
        if a >= self.units.len() || b >= self.units.len() {
            return false;
        }
        if let Some(m) = &self.stock {
            let enemies = m.frame.players[a].enemies;
            if enemies >= 0 {
                return (enemies & (1 << b)) == 0;
            }
        }
        self.units[a].team >= 0 && self.units[a].team == self.units[b].team
    }

    pub(crate) fn friendly_fire_enabled(&self) -> bool {
        if let Some(v) = self.sandbox.swat.for_mode(self.mode) {
            v.social.friendly_fire
        } else {
            self.mode != 1
        }
    }

    pub(crate) fn advance_stock_round(
        &mut self,
        seed: u32,
        roster: &[crate::multiplayer::Slot],
        reset_players: bool,
        reset_map: bool,
    ) {
        let saved_kda: Vec<(i32, i32, i32)> =
            self.units.iter().map(|u| (u.kills, u.deaths, u.assists)).collect();
        self.populate_round_inner(seed, roster, reset_players, reset_map);
        for (i, &(k, d, a)) in saved_kda.iter().enumerate() {
            if let Some(u) = self.units.get_mut(i) {
                u.kills = k;
                u.deaths = d;
                u.assists = a;
            }
        }
    }

    pub(crate) fn populate_round(&mut self, seed:u32, roster:&[crate::multiplayer::Slot]) {
        self.populate_round_inner(seed, roster, true, true);
    }

    fn populate_round_inner(
        &mut self,
        seed: u32,
        roster: &[crate::multiplayer::Slot],
        reset_players: bool,
        reset_map: bool,
    ) {
        self.match_time_s=0.;
        self.match_over = false;
        self.winner_name.clear();
        self.thirty_sec_announced = false;
        self.timer_announced_mask = 0;
        self.last_timer_beep_sec = 11;
        self.game_over_announced = false;
        self.prev_leader_was_local = false;

        if reset_map {
            self.beam_contacts.clear();
            self.impulses.clear();
            self.corpse_cmds.clear();
            self.world.dynamic.clear();
            self.world.corpses.clear();
            self.projectiles.clear();
            self.surface_hits.clear();
            for object in &mut self.scenery {object.reset(&mut self.world);}
            self.attached_needles.clear();
            self.active_effects.clear();
            self.equipments.clear();
            self.vfx.clear();
            self.next_id = 1;
            self.rebuild_world_pickups();
            self.load_vehicles();
        }

        let total_units = self.human_count + self.bot_count as usize;
        if !reset_players && self.units.len() == total_units {
            self.start_stock_round(roster);
            for (i, u) in self.units.iter_mut().enumerate() {
                u.score = 0;
                if let Some(m) = &self.stock {
                    let ft = m.frame.players[i].force_team;
                    if ft >= 0 { u.team = ft; }
                }
            }
            self.pack_render_frame();
            self.present_ride_camera();
            return;
        }

        self.first_person=Default::default();
        self.seat_camera.reset();
        self.dead_camera=None;
        self.tracker.clear();
        self.listener = Default::default();
        self.kill_feed.clear();
        self.medals.clear();
        self.audio_events.clear();
        self.latched_buttons = 0;
        self.pending_switch_grenade = 0;
        self.pending_give_weapon = -1;
        self.pending_give_equip = -1;
        self.pickup_prompt = None;
        self.dual_prompt = None;
        self.red_reticle = false;

        self.units.clear();
        self.brains.clear();
        self.start_stock_round(roster);

        // 1. Deduplicate Slayer initial spawns by 3D distance >= 1.5 WU, then other initial spawns.
        let mut dedup_initials: Vec<(Vec3, f32)> = Vec::new();
        for pass_slayer in [true, false] {
            for s in &self.meta.spawns {
                let is_init = s.kind.ends_with("_initial_spawn_point");
                if !is_init {
                    continue;
                }
                let is_slayer = s.kind == "slayer_initial_spawn_point"
                    || s.kind.contains("ffa")
                    || s.kind.contains("team");
                if pass_slayer != is_slayer {
                    continue;
                }
                if dedup_initials
                    .iter()
                    .all(|(p, _)| p.dist(s.position) >= 1.5)
                {
                    dedup_initials.push((s.position, s.yaw));
                }
            }
        }

        let capsule_clear = |pos: Vec3| -> bool {
            self.world
                .ground_height_below(pos + Vec3::new(0.0, 0.0, 0.2), 1.0)
                .is_some_and(|(gz, n)| gz > self.meta.kill_drop_top_z + 0.5 && n.z > 0.5)
                && self
                    .world
                    .raycast(
                        pos + Vec3::new(0.0, 0.0, 0.05),
                        Vec3::UP,
                        self.sandbox.biped.standing_height + 0.02,
                    )
                    .is_none()
        };

        let mut chosen_spawns: Vec<(Vec3, f32)> = Vec::with_capacity(total_units);
        let team_mode = self.has_teams();

        for i in 0..total_units {
            let (raw_pos, raw_yaw) = if i < dedup_initials.len() {
                dedup_initials[i]
            } else {
                // Pick separated, capsule-clear respawn marker maximizing min distance to already placed players.
                let mut best: Option<(Vec3, f32, f32)> = None;
                for sp in &self.meta.spawns {
                    let min_d = chosen_spawns
                        .iter()
                        .map(|(p, _)| p.dist(sp.position))
                        .fold(f32::INFINITY, f32::min);
                    if min_d < 1.5 || !capsule_clear(sp.position) {
                        continue;
                    }
                    if best.map_or(true, |(_, _, bd)| min_d > bd) {
                        best = Some((sp.position, sp.yaw, min_d));
                    }
                }
                if let Some((p, y, _)) = best {
                    (p, y)
                } else {
                    self.meta
                        .spawns
                        .iter()
                        .max_by(|a, b| {
                            let da = chosen_spawns
                                .iter()
                                .map(|(p, _)| p.dist(a.position))
                                .fold(f32::INFINITY, f32::min);
                            let db = chosen_spawns
                                .iter()
                                .map(|(p, _)| p.dist(b.position))
                                .fold(f32::INFINITY, f32::min);
                            da.total_cmp(&db)
                        })
                        .map_or((Vec3::ZERO, 0.0), |s| (s.position, s.yaw))
                }
            };
            let safe_yaw = self.safe_spawn_yaw(raw_pos, raw_yaw);
            chosen_spawns.push((raw_pos, safe_yaw));
        }

        for i in 0..total_units {
            let team = if team_mode {
                roster.get(i).map_or((i % 2) as i32, |p| p.team)
            } else {
                -1
            };
            let team = self.stock.as_ref().map(|m|m.frame.players[i].force_team).filter(|&t| t>=0).unwrap_or(team);
            let (sp_pos, sp_yaw) = self.stock_spawn(i,true).unwrap_or(chosen_spawns[i]);
            let (primary, secondary, grenades, equipment) = self.starting_loadout(i, true);
            let ready_ticks = ready_ticks_for_weapon(&self.sandbox.weapons[primary.weapon_idx]);
            let armor_color = if team_mode {
                team as u8
            } else {
                (i % 8) as u8
            };
            let name = roster.get(i).map_or_else(|| ROSTER.lines().cycle().nth(i).unwrap().to_owned(), |p| p.name.clone());
            let brain = if i < self.human_count {
                None
            } else {
                let mut b = BotBrain::new(
                    u64::from(seed.max(1)).wrapping_mul(6364136223846793005)
                        ^ (i as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15),
                    sp_pos,
                );
                b.set_difficulty(self.bot_difficulty);
                Some(b)
            };
            let vit = Vitality::spawn_ranked(&self.sandbox.biped, &self.traits_for_player(i), true, self.sim_tick, self.slayer_leader(i));
            let inf = vit.resolved.is_some_and(|r| r.infinite_ammo());
            let mut primary = primary;
            primary.infinite_ammo = inf;
            let mut secondary = secondary;
            if let Some(ref mut sec) = secondary { sec.infinite_ammo = inf; }
            let body = BipedBody::new(sp_pos, sp_yaw);
            if i == self.local {
                self.human_input = PlayerInput {
                    yaw: sp_yaw,
                    pitch: 0.0,
                    ..Default::default()
                };
            }
            self.brains.push(brain);
            self.units.push(Unit {
                id: i,
                name,
                team,
                armor_color,
                body,
                ride:None,transit:None,
                vit,
                primary,
                secondary,
                stowed: None,
                dual: None,
                grenades,
                active_grenade: 0,
                grenade_recharge_ticks: 0,
                equipment,
                zoom: ZoomState::unzoomed(),
                melee: MeleeState::default(),
                melee_remaining_ticks: 0,
                inventory: Default::default(),
                alive: true,
                spawn_seq: 1,
                spawn_tick:self.sim_tick as i32,
                respawn_timer: 0.0,
                respawn_penalty_ticks: 0,
                last_fired_tick: 0,
                damage_flash: 0.0,
                flare_alpha: 0.0,
                recoil_kick: 0.0,
                screen_shake: 0.0,
                hit_marker_ticks: 0,
                kill_marker_ticks: 0,
                footstep_phase_acc: 0.0,
                kills: 0,
                deaths: 0,
                assists: 0,
                score: 0,
                spree: 0,
                multikill: 0,
                multikill_timer: 0.0,
                recent_damagers: Vec::new(),
                input: PlayerInput {
                    yaw: sp_yaw,
                    ..Default::default()
                },
                charging_audio: [None, None],
                fire_seq: 0,
                fire_ticks: 0,
                fire_total: 0,
                dual_fire_seq: 0,
                dual_fire_ticks: 0,
                dual_fire_total: 0,
                action_kind: 1,
                action_ticks: ready_ticks,
                action_total: ready_ticks,
                action_seq: 1,
                throw: None,
                prev_grounded: true,
                previous: DisplaySample::default(),
                airborne_ticks: 0,
            });
        }

        self.sync_stock_items();
        self.apply_script(true);
        if self.stock.as_ref().is_none_or(|m| m.frame.engine==2 && m.frame.round==0) {
            self.audio_events.push(AudioEvent { source_id:None,
                key:"slayer".to_string(),pos:None,gain:0.9,
            });
        }
        self.pack_render_frame();
        self.present_ride_camera();
    }

    fn starting_loadout(
        &mut self,
        unit_idx: usize,
        initial: bool,
    ) -> (
        WeaponInstance,
        Option<WeaponInstance>,
        [i32; 4],
        Option<usize>,
    ) {
        let Some(variant) = self.sandbox.swat.for_mode(self.mode) else {
            return self.preset_loadout(unit_idx);
        };
        let traits = self.starting_traits(unit_idx, variant, initial);
        // Fiesta and Showcase have per-slot browser presets. A timer, name or
        // map override must not replace the preset's untouched inventory. The
        // original spawn code resolves explicit overrides and role traits.
        let mut changed = [true; 3];
        let preset = if matches!(self.mode, 3 | 4) {
            // Compare assembled values. Unchanged BLF fields can acquire
            // starting profile defaults during player trait initialization.
            let w = variant.assemble_traits(false, None, false).weapons;
            changed = self.sandbox.swat.custom.as_ref().map_or([false; 3], |v| v.loadout);
            changed[0] |= traits.weapons.initial_primary_weapon != w.initial_primary_weapon;
            changed[1] |= traits.weapons.initial_secondary_weapon != w.initial_secondary_weapon;
            changed[2] |= traits.weapons.grenade_count != w.grenade_count;
            Some(self.preset_loadout(unit_idx))
        } else { None };
        let [primary, secondary] = if changed[0] || changed[1] {
            self.selection_indices(&traits)
        } else { [None, None] };
        let equip = |index: usize| WeaponInstance::new(&self.sandbox.weapons[index]);
        let grenades = self.sandbox.swat.starting_grenades_for(&traits).map(i32::from);
        if let Some(mut inventory) = preset {
            if changed[0] { inventory.0 = equip(primary.expect("resolved starting weapon")); }
            if changed[1] { inventory.1 = secondary.map(equip); }
            if changed[2] { inventory.2 = grenades; }
            return inventory;
        }
        (equip(primary.expect("resolved starting weapon")), secondary.map(equip), grenades, None)
    }

    fn preset_loadout(
        &mut self,
        unit_idx: usize,
    ) -> (
        WeaponInstance,
        Option<WeaponInstance>,
        [i32; 4],
        Option<usize>,
    ) {
        let ar = self
            .sandbox
            .weapon_idx("assault_rifle")
            .unwrap_or(0);
        let mag = self
            .sandbox
            .weapon_idx("magnum")
            .unwrap_or(ar);
        let br = self
            .sandbox
            .weapon_idx("battle_rifle")
            .unwrap_or(ar);
        let carbine = self
            .sandbox
            .weapon_idx("covenant_carbine")
            .unwrap_or(br);
        let sword = self
            .sandbox
            .weapon_idx("energy_blade")
            .unwrap_or(mag);

        match self.mode {
            2 => {
                // BR Slayer
                (
                    WeaponInstance::new(&self.sandbox.weapons[br]),
                    Some(WeaponInstance::new(&self.sandbox.weapons[ar])),
                    [2, 0, 0, 0],
                    None,
                )
            }
            3 => {
                // Fiesta: random 2 weapons + random grenades + random deployable equipment
                let pool = &self.sandbox.selections;
                let w1 = crate::source::random_weapon(pool,self.rng.range_f32(0.0,1.0)).unwrap_or(br);
                let remaining: Vec<_> = pool.iter().copied().filter(|w| w.index as usize != w1).collect();
                let w2 = crate::source::random_weapon(&remaining,self.rng.range_f32(0.0,1.0)).unwrap_or(ar);
                let mut g = [0i32; 4];
                let gi = self.rng.range_usize(4);
                g[gi] = 2;
                let deployables = [0usize, 1, 2, 3, 4, 5, 6, 7, 8];
                let eq = deployables[self.rng.range_usize(deployables.len())];
                (
                    WeaponInstance::new(&self.sandbox.weapons[w1]),
                    Some(WeaponInstance::new(&self.sandbox.weapons[w2])),
                    g,
                    Some(eq),
                )
            }
            4 => {
                // Sandbox Showcase: human gets BR + Energy Sword + all 4 grenades + Bubble Shield;
                // bots get standard Slayer/BR loadouts (AR/BR/Carbine/Magnum).
                if unit_idx < self.human_count {
                    (
                        WeaponInstance::new(&self.sandbox.weapons[br]),
                        Some(WeaponInstance::new(&self.sandbox.weapons[sword])),
                        [2, 2, 2, 2],
                        self.sandbox.equip_idx("bubbleshield"),
                    )
                } else if unit_idx % 2 == 1 {
                    (
                        WeaponInstance::new(&self.sandbox.weapons[br]),
                        Some(WeaponInstance::new(&self.sandbox.weapons[ar])),
                        [2, 0, 0, 0],
                        None,
                    )
                } else {
                    (
                        WeaponInstance::new(&self.sandbox.weapons[carbine]),
                        Some(WeaponInstance::new(&self.sandbox.weapons[mag])),
                        [2, 0, 0, 0],
                        None,
                    )
                }
            }
            _ => {
                // FFA Slayer (0) & Team Slayer (1)
                (
                    WeaponInstance::new(&self.sandbox.weapons[ar]),
                    Some(WeaponInstance::new(&self.sandbox.weapons[mag])),
                    [2, 0, 0, 0],
                    None,
                )
            }
        }
    }

    fn rebuild_world_pickups(&mut self) {
        self.pickups.clear();
        self.next_pickup = 1;
        let variant=self.sandbox.swat.for_mode(self.mode);
        let items = self.meta.items_for_mode(self.mode);
        for p in items.weapons {
            if !p.included(variant){continue;}
            let wi = if let Some(variant)=variant {
                let Some(id)=variant.remap_weapon(&p.id) else {continue};
                if id == "random" {
                    let pool: Vec<usize> = self.sandbox.selections.iter()
                        .filter(|s| s.weight > 0.0 && s.index >= 0 && (s.index as usize) < self.sandbox.weapons.len())
                        .map(|s| s.index as usize)
                        .collect();
                    if pool.is_empty() { continue; }
                    Some(pool[(self.rng.next_u32() as usize) % pool.len()])
                } else {
                    self.sandbox.weapon_idx(id)
                }
            } else {
                self.sandbox.weapon_idx(&p.id)
            };
            if let Some(wi) = wi {
                let wdef = &self.sandbox.weapons[wi];
                let handle = self.next_pickup;
                self.next_pickup += 1;
                self.pickups.push(WorldPickup {
                    handle,
                    home: p.position,
                    release_velocity: Vec3::ZERO,
                    release_hand: 0,
                    id: wdef.id.clone(),
                    kind: PickupKind::Weapon(wi),
                    pos: p.position,
                    rot: p.rotation,
                    scale: if p.scale > 0.0 { p.scale } else { 1.0 },
                    mesh_idx: wdef.mesh_idx,
                    active: true,
                    respawn_ticks: (p.respawn.max(0) as u32).saturating_mul(TICK_HZ as u32),
                    change_tick: None,
                    is_dropped: false,
                    scenario_source: true,
                    mag_loaded: None,
                    reserve: None,
                    age: None,
                });
            }
        }
        for p in items.equipment {
            if !p.included(variant){continue;}
            if let Some(gi) = self.sandbox.grenade_idx(&p.id) {
                if variant.is_some_and(|v| !v.map_override.grenades_on_map) {continue;}
                let gdef = &self.sandbox.grenades[gi];
                let handle = self.next_pickup;
                self.next_pickup += 1;
                self.pickups.push(WorldPickup {
                    handle,
                    home: p.position,
                    release_velocity: Vec3::ZERO,
                    release_hand: 0,
                    id: p.id.clone(),
                    kind: PickupKind::Grenade(gi),
                    pos: p.position,
                    rot: p.rotation,
                    scale: if p.scale > 0.0 { p.scale } else { 1.0 },
                    mesh_idx: gdef.mesh_idx,
                    active: true,
                    respawn_ticks: (p.respawn.max(0) as u32).saturating_mul(TICK_HZ as u32),
                    change_tick: None,
                    is_dropped: false,
                    scenario_source: true,
                    mag_loaded: None,
                    reserve: None,
                    age: None,
                });
            } else if let Some(ei) = self.sandbox.equip_idx(&p.id) {
                let edef = &self.sandbox.equipment[ei];
                // The inventory object and the deployed object have different shapes.
                let handle = self.next_pickup;
                self.next_pickup += 1;
                self.pickups.push(WorldPickup {
                    handle,
                    home: p.position,
                    release_velocity: Vec3::ZERO,
                    release_hand: 0,
                    id: p.id.clone(),
                    kind: PickupKind::Equipment(ei),
                    pos: p.position,
                    rot: p.rotation,
                    scale: if p.scale > 0.0 { p.scale } else { 1.0 },
                    mesh_idx: edef.pickup_mesh_idx,
                    active: true,
                    respawn_ticks: (p.respawn.max(0) as u32).saturating_mul(TICK_HZ as u32),
                    change_tick: None,
                    is_dropped: false,
                    scenario_source: true,
                    mag_loaded: None,
                    reserve: None,
                    age: None,
                });
            }
        }
    }

    pub fn set_player_input(
        &mut self,
        move_fwd: f32,
        move_right: f32,
        yaw: f32,
        pitch: f32,
        sim_buttons: u32,
        switch_grenade: i32,
        give_weapon_idx: i32,
        give_equip_idx: i32,
    ) {
        self.human_input.move_fwd = move_fwd;
        self.human_input.move_right = move_right;
        self.human_input.yaw = yaw;
        self.human_input.pitch = pitch;
        // Keep a tap between game ticks, but never turn a display sample
        // of an already-held button into a second press on release.
        self.latched_buttons |= sim_buttons & !self.human_input.buttons;
        self.human_input.buttons = sim_buttons;
        self.pending_switch_grenade += switch_grenade;
        if give_weapon_idx >= 0 {
            self.pending_give_weapon = give_weapon_idx;
        }
        if give_equip_idx >= 0 {
            self.pending_give_equip = give_equip_idx;
        }
    }

    pub fn step(&mut self, dt_sec: f32) -> u32 {
        let due = self.begin_frame(dt_sec);
        self.run_ticks(due);
        self.present_ride_camera();
        due
    }

    // main/main.cpp: each game_tick includes its own havok_update. The browser
    // has a separate physics instance, so expose the same loop boundary there.
    // Account for the whole display delta once to preserve fractional ticks.
    pub(crate) fn begin_frame(&mut self, dt_sec: f32) -> u32 {
        // Continue-frame ticks append to the same set until the next presentation.
        self.surface_hits.clear();
        self.frame_dt=if dt_sec.is_finite() {dt_sec.clamp(0.0,0.1)} else {0.0};
        if let Some(cam)=self.dead_camera.as_mut().filter(|_| !self.units[self.local].alive) {
            cam.apply_input(self.sim_tick,crate::source::display_fraction(self.clock.remainder()),self.frame_dt,
                &self.units,&self.sandbox.camera,self.sandbox.biped_bound,self.human_input);
        }
        self.network_frame()
    }

    pub(crate) fn run_ticks(&mut self, due:u32) {
        self.impulses.clear();
        self.corpse_cmds.clear();
        for _ in 0..due {
            self.step_tick();
        }
        self.present_network_input(due);
        self.pack_render_frame();
    }

    fn step_tick(&mut self) {
        if !self.receive_commands() { return; }
        let listener = &self.units[self.local];
        let previous_zoom = (listener.zoom.level, listener.primary.weapon_idx);
        for v in &mut self.vehicles {
            v.previous_aim = v.aim;
        }
        for u in &mut self.units {
            u.previous = DisplaySample::capture(u);
            if !u.alive || self.match_over {
                u.body.prev_pos = u.body.pos;
                u.body.prev_yaw = u.body.yaw;
                u.body.prev_pitch = u.body.pitch;
            }
        }
        self.sim_tick = self.sim_tick.wrapping_add(1);
        let tick = self.sim_tick;

        // Tick transient VFX & medals even if match_over, so visuals fade smoothly.
        for v in &mut self.vfx {
            v.ttl -= DT;
        }
        self.vfx.retain(|v| v.ttl > 0.0);
        for m in &mut self.medals {
            m.ttl -= DT;
        }
        self.medals.retain(|m| m.ttl > 0.0);

        if self.match_over {
            return;
        }

        if self.stock.as_ref().is_some_and(|m| m.rounds.last().between_rounds()) {
            self.step_stock();
            return;
        }
        if self.script.between_rounds() {
            self.advance_intermission();
            return;
        }
        self.match_time_s += DT;
        let time_remaining = (self.time_limit_s - self.match_time_s).max(0.0);
        if self.time_limit_s > 0.0 {
            if self.time_limit_s > 1830.0 && (self.timer_announced_mask & 8) == 0 && time_remaining <= 1800.0 {
                self.timer_announced_mask |= 8;
                self.audio_events.push(AudioEvent { source_id: None, key: "thirty_mins_remaining".into(), pos: None, gain: 0.9 });
            }
            if self.time_limit_s > 930.0 && (self.timer_announced_mask & 16) == 0 && time_remaining <= 900.0 {
                self.timer_announced_mask |= 16;
                self.audio_events.push(AudioEvent { source_id: None, key: "fifteen_mins_remaining".into(), pos: None, gain: 0.9 });
            }
            if self.time_limit_s > 330.0 && (self.timer_announced_mask & 1) == 0 && time_remaining <= 300.0 {
                self.timer_announced_mask |= 1;
                self.audio_events.push(AudioEvent { source_id: None, key: "five_mins_remaining".into(), pos: None, gain: 0.9 });
            }
            if self.time_limit_s > 75.0 && (self.timer_announced_mask & 2) == 0 && time_remaining <= 60.0 {
                self.timer_announced_mask |= 2;
                self.audio_events.push(AudioEvent { source_id: None, key: "one_min_remaining".into(), pos: None, gain: 0.9 });
            }
            if self.time_limit_s > 45.0 && !self.thirty_sec_announced && time_remaining <= 30.0 {
                self.thirty_sec_announced = true;
                self.audio_events.push(AudioEvent { source_id: None, key: "thirty_seconds_remaining".into(), pos: None, gain: 0.9 });
            }
            if (self.timer_announced_mask & 4) == 0 && time_remaining <= 10.0 && time_remaining > 0.0 {
                self.timer_announced_mask |= 4;
                self.audio_events.push(AudioEvent { source_id: None, key: "ten_secs_remaining".into(), pos: None, gain: 0.9 });
            }
            if time_remaining > 0.0 && time_remaining <= 10.0 {
                let whole = time_remaining.ceil() as i32;
                if whole >= 1 && whole < self.last_timer_beep_sec {
                    self.last_timer_beep_sec = whole;
                    self.audio_events.push(AudioEvent { source_id: None, key: "player_timer_beep".into(), pos: None, gain: 0.7 });
                }
            }
        }

        // Debug grants never travel over the network.
        if self.online.is_none() && !self.script.active() { self.apply_sandbox_gives(self.local); }
        // game_engine_update runs before objects_update. A walk-over pickup
        // records the game time after movement, for the following tick.
        for i in 0..self.units.len() {
            let traits=self.traits_for_player(i);
            if !self.units[i].alive { continue; }
            let leader = self.slayer_leader(i);
            if self.units[i].vit.update_player_traits(&traits, leader, tick) {
                self.emit_unit_audio(i, "invisibility_deactivate", self.units[i].body.pos, 1.);
            }
            let inf = self.units[i].vit.resolved.is_some_and(|r| r.infinite_ammo());
            let u = &mut self.units[i];
            u.primary.infinite_ammo = inf;
            if let Some(ref mut sec) = u.secondary { sec.infinite_ammo = inf; }
            if let Some(ref mut st) = u.stowed { st.infinite_ammo = inf; }
            if let Some(ref mut dl) = u.dual { dl.infinite_ammo = inf; }
            let usage = u.vit.resolved.map_or(3, |r| r.vehicle_usage);
            if usage == 1 || usage == 2 {
                if let Some((vi, seat_idx)) = self.seat_of(i) {
                    let seat = &self.vehicle_defs[self.vehicles[vi].class].seats[seat_idx];
                    if usage == 1 || seat.driver || seat.gunner {
                        self.leave_seat(i);
                    }
                }
            }
        }
        self.step_overturned_riders();

        // 2. Step all bots via BotBrain::step_bot.
        let unit_views_data: Vec<_> = self
            .units
            .iter()
            .map(|u| {
                let total_g: i32 = u.grenades.iter().sum();
                let eq_id = u.equipment.map(|ei| self.sandbox.equipment[ei].id.as_str());
                let recent_dmg = u.vit.last_damage_tick > 0 && tick.saturating_sub(u.vit.last_damage_tick) <= 6;
                let fired_recent = u.last_fired_tick > 0 && tick.saturating_sub(u.last_fired_tick) <= 15;
                (
                    u.body.pos,
                    u.body.vel,
                    u.body.yaw,
                    u.body.pitch,
                    u.body.crouch_frac,
                    u.body.grounded,
                    u.body.in_lift,
                    u.alive,
                    u.vit.shield,
                    u.vit.body,
                    crate::bots::BotCamo {
                        start:u.vit.powerup_schedule.invisibility_time,
                        duration:u.vit.powerup_schedule.invisibility_duration,
                        trigger:if u.input.held(BTN_FIRE_PRIMARY) {1.} else {0.},
                        shield_stun:u.vit.shield_stun_ticks,
                    },
                    fired_recent,
                    u.vit.last_attacker,
                    u.vit.last_damage_dir,
                    recent_dmg,
                    u.primary.weapon_idx,
                    u.secondary.as_ref().map(|s| s.weapon_idx),
                    total_g,
                    eq_id,
                )
            })
            .collect();

        let pickup_views: Vec<PickupView<'_>> = self
            .pickups
            .iter()
            .map(|p| {
                let (is_power, score_val) = match p.kind {
                    PickupKind::Equipment(ei) => {
                        let id = self.sandbox.equipment[ei].id.as_str();
                        let pwr = id.starts_with("powerup_") || id == "bubbleshield" || id == "regenerator";
                        (pwr, if id.starts_with("powerup_") { 12.0 } else { 6.0 })
                    }
                    PickupKind::Weapon(wi) => {
                        let id = self.sandbox.weapons[wi].id.as_str();
                        let pwr = matches!(
                            id,
                            "sniper_rifle"
                                | "beam_rifle"
                                | "rocket_launcher"
                                | "spartan_laser"
                                | "energy_blade"
                                | "gravity_hammer" | "golf_club"
                                | "shotgun"
                                | "flak_cannon"
                                | "needler"
                        );
                        (pwr, if pwr { 9.0 } else { 3.5 })
                    }
                    PickupKind::Grenade(_) => (false, 2.0),
                };
                PickupView {
                    pos: p.pos,
                    active: p.active,
                    is_power_item: is_power,
                    score_value: score_val,
                    id: &p.id,
                }
            })
            .collect();

        let bot_views: Vec<BotUnitView<'_>> = self
            .units
            .iter()
            .enumerate()
            .map(|(idx, u)| {
                let d = &unit_views_data[idx];
                BotUnitView {
                    id: idx,
                    mounted:u.ride.and_then(|r|self.vehicles.iter().find(|v|v.handle==r.handle)).map(|v|{
                        let def=&self.vehicle_defs[v.class];
                        (def.radius,def.vitality)
                    }),
                    team: u.team,
                    pos: d.0,
                    vel: d.1,
                    yaw: d.2,
                    pitch: d.3,
                    crouch_frac: d.4,
                    grounded: d.5,
                    in_lift: d.6,
                    alive: d.7,
                    shield: d.8,
                    body: d.9,
                    camo: d.10,
                    last_fired_recent: d.11,
                    last_attacker: d.12,
                    last_damage_dir: d.13,
                    took_recent_damage: d.14,
                    active_weapon: &u.primary,
                    active_def: &self.sandbox.weapons[u.primary.weapon_idx],
                    secondary_weapon: u
                        .secondary
                        .as_ref()
                        .map(|s| (s, &self.sandbox.weapons[s.weapon_idx])),
                    total_grenades: d.17,
                    equip_id: d.18,
                    standing_height: self.sandbox.biped.standing_height,
                    crouch_height: self.sandbox.biped.crouching_height,
                }
            })
            .collect();

        let mut traffic=(!self.vehicles.is_empty() && self.bot_count!=0).then(||
            crate::vehicle_bots::Traffic::new(&self.vehicles,&self.vehicle_defs,&self.units,self.human_count,&self.nav,&self.world,&self.sandbox,tick));
        let mut bot_inputs = Vec::with_capacity(self.units.len());
        for i in 0..self.units.len() {
            if let Some(brain) = self.brains[i].as_mut() {
                brain.set_mode_rules(
                    !self.units[i].vit.has_shields(),
                    self.units[i].vit.tracker_enabled(),
                );
                if let Some(m)=&self.stock {
                    brain.objective_goal(m.goals[i],m.frame.players[i].enemies);
                }
                if let Some(traffic)=&mut traffic {traffic.prepare(i,brain,&bot_views[i]);}
                let mut inp = brain.step_bot(
                    i,
                    &bot_views,
                    &pickup_views,
                    &self.spawn_positions,
                    &self.nav,
                    &self.world,
                    &self.sandbox,
                    tick,
                );
                if let Some(traffic)=&mut traffic {traffic.apply(i,brain,&bot_views[i],&mut inp);}
                bot_inputs.push(Some(inp));
            } else {
                bot_inputs.push(None);
            }
        }
        for (i, maybe_inp) in bot_inputs.into_iter().enumerate() {
            if let Some(mut inp) = maybe_inp {
                // mp_bots.cpp writes an absolute desired_weapon_set, so
                // re-requesting the same slot must be idempotent. Inventory
                // advances the motor before reading the toggle this tick.
                if self.units[i].inventory.pending.is_some() {
                    inp.buttons &= !BTN_SWITCH_WEAPON;
                }
                self.units[i].input = inp;
            }
        }

        // Same-tick aim ordering: save prev_yaw/prev_pitch and apply sanitized current-tick aim
        // BEFORE weapon firing, melee, grenade throw, and equipment deploy.
        let mut saved_prev_aim: Vec<(f32, f32)> = Vec::with_capacity(self.units.len());
        for i in 0..self.units.len() {
            let prev_yaw = self.units[i].body.yaw;
            let prev_pitch = self.units[i].body.pitch;
            saved_prev_aim.push((prev_yaw, prev_pitch));
            self.units[i].body.prev_yaw = prev_yaw;
            self.units[i].body.prev_pitch = prev_pitch;
            if !self.units[i].alive {
                continue;
            }
            // Absolute inputs already contain player_control's per-pass mouse
            // or stick response. Bots likewise supply finished look angles.
            let u = &mut self.units[i];
            if u.input.yaw.is_finite() {
                u.body.yaw = wrap_angle(u.input.yaw);
            }
            if u.input.pitch.is_finite() {
                u.body.pitch = u.input.pitch.clamp(-1.55,1.55);
            }
        }

        // Snapshot pre-tick alive and shield state for damage/kill attribution.
        let prev_alive: Vec<bool> = self.units.iter().map(|u| u.alive).collect();
        let prev_shield: Vec<f32> = self.units.iter().map(|u| u.vit.shield).collect();
        let prev_body: Vec<f32> = self.units.iter().map(|u| u.vit.body).collect();

        // 3. Step unit actions (swap, pickup, dual-wield, grenade, equipment, zoom, firing, melee).
        let mut kill_events: Vec<(usize, Option<usize>, Option<String>, Option<String>)> =
            Vec::new();
        self.step_unit_actions(tick, &mut kill_events);
        self.move_vehicles();
        self.world.begin_platforms(&self.vehicles, &self.vehicle_defs);

        // 4. Step biped physics against the authored lift shapes.
        let active_grav_lifts: Vec<_> = self.equipments.iter()
            .filter_map(|e|crate::map_phantom::Device::active(e,&self.sandbox,tick)).collect();

        for i in 0..self.units.len() {
            if !self.units[i].alive {
                continue;
            }
            if self.units[i].ride.is_some() {continue;}
            let prev_crouch = self.units[i].body.crouch_frac;
            let ev = self.step_player_body(i, &active_grav_lifts);
            self.units[i].body.prev_yaw = saved_prev_aim[i].0;
            self.units[i].body.prev_pitch = saved_prev_aim[i].1;
            let crouch_delta = self.units[i].body.crouch_frac - prev_crouch;
            if crouch_delta.abs() > 1e-6 && !self.world.corpses.is_empty() {
                let bcfg = &self.sandbox.biped;
                let (_, cmd) = crate::corpse_response::eval_crouch_contact(
                    [self.units[i].body.pos.x, self.units[i].body.pos.y, self.units[i].body.pos.z],
                    bcfg.standing_height, bcfg.crouching_height, crouch_delta,
                    self.units[i].alive, !self.units[i].body.grounded, self.units[i].ride.is_some(),
                    i < self.human_count, &self.world.corpses,
                );
                if let Some(c) = cmd { self.corpse_cmds.push(c); }
            }

            let pos = self.units[i].body.pos;
            if ev.jumped {
                let mat = self.foot_surface_material(pos);
                let key = format!("jump/{mat}");
                self.emit_unit_audio(i, &key, pos, 0.55);
            }
            if !self.units[i].prev_grounded && self.units[i].body.grounded {
                let can_play_land =
                    self.units[i].action_ticks == 0 || matches!(self.units[i].action_kind, 7 | 8);
                if can_play_land {
                    if ev.landed_vel > 3.0 {
                        self.units[i].trigger_action(8, 16);
                    } else if ev.landed_vel > 1.2 {
                        self.units[i].trigger_action(7, 10);
                    }
                }
            }
            self.units[i].prev_grounded = self.units[i].body.grounded;
            if self.units[i].body.grounded {
                self.units[i].airborne_ticks = 0;
            } else {
                self.units[i].airborne_ticks = self.units[i].airborne_ticks.saturating_add(1);
            }
            if ev.landed_vel > 1.2 {
                let mat = self.foot_surface_material(pos);
                let key = if ev.landed_vel >= 6.5 {
                    format!("land_hard/{mat}")
                } else {
                    format!("land/{mat}")
                };
                self.emit_unit_audio(i, &key, pos, (ev.landed_vel / 6.0).clamp(0.35, 0.85));
            }
            if ev.entered_lift {
                let lift_key = self.nearest_lift_audio_key(pos);
                self.emit_unit_audio(i, &lift_key, pos, 0.75);
            }
            if self.units[i].body.grounded {
                let phase = self.units[i].body.walk_phase;
                if (phase - self.units[i].footstep_phase_acc).abs() >= 1.25 {
                    self.units[i].footstep_phase_acc = phase;
                    let mat = self.foot_surface_material(pos);
                    let key = format!("footstep/{mat}");
                    self.emit_unit_audio(i, &key, pos, 0.36);
                }
            }
            if ev.hit_kill_z {
                self.units[i].vit.body = 0.0;
            }
        }

        if self.stock.is_some(){
            for i in 0..self.units.len(){
                if self.units[i].alive && self.triggers.outside(crate::pickup_target::unit_bounding_center(self,i),i as i32,tick) {
                    self.units[i].vit.body=0.;
                }
            }
        }
        self.vehicle_contacts(&mut kill_events);
        crate::physics::solve_character_contacts(&mut self.units, &self.sandbox.biped, &self.world);
        self.world.end_platforms();

        // 5. Step projectiles & equipment.
        let snaps = self.make_snapshots();
        let mut proj_ev = self.advance_projectiles(tick, &snaps, &active_grav_lifts);
        proj_ev.contacts.append(&mut self.beam_contacts);
        crate::scenery::update(self, &snaps, &mut proj_ev, tick);
        self.damage_vehicles(&snaps,&mut proj_ev);
        self.apply_impacts(&proj_ev);
        for (key, pos) in proj_ev.audio_events {
            self.audio_events.push(AudioEvent { source_id:None,
                key,
                pos: Some([pos.x, pos.y, pos.z]),
                gain: 0.85,
            });
        }
        let mut headshot_mask: u32 = 0;
        for (victim, attacker, outcome) in &proj_ev.hits {
            if outcome.headshot_kill && *victim < 32 {
                headshot_mask |= 1u32 << *victim;
            }
            if let Some(att) = attacker {
                if *att == self.local && *victim != self.local {
                    self.units[self.local].hit_marker_ticks = 6;
                    if outcome.killed {
                        self.units[self.local].kill_marker_ticks = 10;
                    }
                    if outcome.headshot_kill && *att == self.local {
                        self.push_medal("headshot", "HEADSHOT");
                    }
                }
            }
        }
        for (victim, attacker, weapon_opt) in proj_ev.kills {
            if prev_alive[victim] {
                kill_events.push((victim, attacker, weapon_opt, None));
            }
        }

        let mut eq_ev = step_equipment(
            &mut self.equipments,
            &self.sandbox,
            &self.world,
            &snaps,
            &mut self.vits_buf,
            &mut self.projectiles,
            &mut self.vfx,
            &mut self.next_id,
            self.mode,
            tick,
        );
        self.active_effects.append(&mut eq_ev.active_effects);
        self.damage_vehicles(&snaps,&mut eq_ev.proj_events);
        self.apply_impacts(&eq_ev.proj_events);
        for (key,p) in eq_ev.proj_events.audio_events {
            self.audio_events.push(AudioEvent { source_id:None,key,pos:Some([p.x,p.y,p.z]),gain:0.85});
        }
        for (victim, attacker, weapon_opt) in eq_ev.proj_events.kills {
            if prev_alive[victim] {
                kill_events.push((victim, attacker, weapon_opt, None));
            }
        }
        for &(uid, intensity) in &eq_ev.flare_intensity {
            self.units[uid].flare_alpha = self.units[uid].flare_alpha.max(intensity);
        }

        // Write vitality back.
        for (i, v) in self.vits_buf.drain(..).enumerate() {
            self.units[i].vit = v;
        }

        // Burning DoT from Flamethrower / Firebomb.
        for i in 0..self.units.len() {
            if !self.units[i].alive || self.units[i].vit.burning_ticks == 0 {
                continue;
            }
            self.units[i].vit.burning_ticks -= 1;
            if self.units[i].vit.burning_ticks % 6 == 0 {
                let b_att = self.units[i].vit.burning_attacker;
                if can_damage(&self.sandbox, self.mode, b_att, i, &snaps) {
                    let b_wep = self.units[i].vit.burning_weapon;
                    let att_mult = b_att
                        .and_then(|a| self.units.get(a))
                        .and_then(|u| u.vit.resolved)
                        .map_or(1.0, |r| r.damage_modifier);
                    let dmg = 1.8_f32 * att_mult;
                    let shield_factor = self.units[i].vit.traits.as_ref().map_or(1.0, |t| {
                        crate::powerup_traits::shield_damage_resistance_multiplier(t, false)
                    });
                    let mut shield_dealt = 0.0_f32;
                    if self.units[i].vit.shield > 0.0 {
                        let s_dmg = dmg * shield_factor;
                        let s_drop = s_dmg / self.units[i].vit.shield_max;
                        let old_s = self.units[i].vit.shield;
                        self.units[i].vit.shield = (old_s - s_drop).max(0.0);
                        shield_dealt = (old_s - self.units[i].vit.shield) * self.units[i].vit.shield_max;
                        if self.units[i].vit.shield == 0.0 {
                            self.units[i].vit.deplete_shield();
                        }
                    } else {
                        let b_dmg = self.units[i].vit.traits.map_or(dmg, |t| t.scale_body_damage(dmg, false));
                        let b_drop = b_dmg / self.units[i].vit.body_max;
                        self.units[i].vit.body = (self.units[i].vit.body - b_drop).max(0.0);
                    }
                    if shield_dealt > 0.0 {
                        if let Some(a) = b_att {
                            if !self.units_are_allies(a, i) && a < self.units.len() {
                                crate::damage::apply_vampirism(&mut self.units[a].vit, shield_dealt);
                            }
                        }
                    }
                    self.units[i].vit.shield_stun_ticks = self.units[i].vit.traits.as_ref().map_or_else(
                        || (self.sandbox.biped.shield_stun_time * TICK_HZ).round() as u16,
                        |t| crate::powerup_traits::shield_stun_ticks_for_traits(t, self.sandbox.biped.shield_stun_time),
                    );
                    self.units[i].vit.last_attacker = b_att;
                    self.units[i].vit.last_damage_tick = tick;
                    if self.units[i].vit.body <= 0.0 && prev_alive[i] {
                        self.units[i].vit.death_reporting = [if b_wep == "Firebomb Grenade" { 30 } else { 23 }, 0];
                        kill_events.push((i, b_att, Some(b_wep.to_string()), None));
                    }
                }
            }
        }

        // 6. Step vitality & shield audio, decay timers, handle deaths, respawns, pickups.
        for i in 0..self.units.len() {
            // source/objects/damage.cpp:1190 (object_kill) & 3018 (object_deplete_shield_internal):
            // Emit shield_collapse.effect whenever a shielded unit
            // transitions into _damage_shield_depleted, including lethal hits that strip or
            // bypass shields (headshot, back-smack, kill-Z, etc.).
            if prev_alive[i]
                && ((!self.units[i].vit.alive() && self.units[i].vit.shield > 0.0)
                    || (prev_shield[i] > 0.0 && self.units[i].vit.shield <= 0.0))
            {
                self.units[i].vit.deplete_shield();
            }
            if std::mem::take(&mut self.units[i].vit.unzoom_pending) {
                self.unzoom_unit(i, false);
            }
            let shield_depleted_now = std::mem::take(&mut self.units[i].vit.shield_pop_pending);
            if shield_depleted_now {
                let b = &self.sandbox.biped;
                let torso_z = 0.45 * (self.units[i].body.height(b) / b.standing_height);
                let torso = self.units[i].body.pos + Vec3::new(0.0, 0.0, torso_z);
                // The three shield_collapse systems share the 3P-only flag
                // and camera mode. Filter the event for the current listener.
                let local = &self.units[self.local];
                let own_view = i == self.local && local.alive && local.ride.is_none()
                    && !self.sandbox.weapons[local.primary.weapon_idx].third_person;
                if crate::particle_visibility::visible(4, 2, own_view, i16::from(local.zoom.level)) {
                    crate::surface_hits::burst(&self.sandbox, "shield", torso, Vec3::UP,
                        i as u32, tick, &mut self.surface_hits);
                }
                // mp_masterchief.model -> objects/characters/masterchief/fx/shield/shield_collapse.effect
                // (flash duration 0.35s, ring tint [0.9412, 0.6745, 0.2588]) + shield_collapse.light
                // (maximum distance 0.75 WU).
                self.vfx.push(TransientVfx {
                    kind: VfxKind::ShieldDepletion(i as u16),
                    pos: torso,
                    end_pos: torso,
                    color: [0.9412, 0.6745, 0.2588],
                    radius: 0.75,
                    ttl: 0.35,
                    max_ttl: 0.35,
                });
            }

        let in_regen = eq_ev.regen_units.contains(&i);
            step_vitality(&mut self.units[i].vit, &self.sandbox.biped, in_regen, DT);

            let u = &mut self.units[i];
            if u.vit.shield < prev_shield[i] - 0.01 || u.vit.body < prev_body[i] - 0.01 {
                u.damage_flash = 0.85;
                if let Some(att) = u.vit.last_attacker {
                    if att != i && !u.recent_damagers.iter().any(|&(id, _)| id == att) {
                        u.recent_damagers.push((att, tick));
                    } else if let Some(entry) =
                        u.recent_damagers.iter_mut().find(|&&mut (id, _)| id == att)
                    {
                        entry.1 = tick;
                    }
                }
            }
            u.damage_flash = (u.damage_flash - 2.4 * DT).max(0.0);
            u.flare_alpha = (u.flare_alpha - 1.4 * DT).max(0.0);
            u.recoil_kick = (u.recoil_kick - 6.0 * DT).max(0.0);
            u.screen_shake = (u.screen_shake - 3.5 * DT).max(0.0);
            if u.hit_marker_ticks > 0 {
                u.hit_marker_ticks -= 1;
            }
            if u.kill_marker_ticks > 0 {
                u.kill_marker_ticks -= 1;
            }
            if u.multikill_timer > 0.0 {
                u.multikill_timer = (u.multikill_timer - DT).max(0.0);
                if u.multikill_timer == 0.0 {
                    u.multikill = 0;
                }
            }

            if prev_alive[i] && !u.vit.alive() {
                // Collect death!
                let explicit = kill_events.iter().find(|&&(v, _, _, _)| v == i).cloned();
                let attacker = explicit
                    .as_ref()
                    .and_then(|e| e.1)
                    .or_else(|| {
                        u.vit
                            .last_attacker
                            .filter(|_| tick.saturating_sub(u.vit.last_damage_tick) <= 120)
                    });
                let weapon_str = explicit
                    .as_ref()
                    .and_then(|e| e.2.clone())
                    .unwrap_or_else(|| {
                        if let Some(a) = attacker {
                            if a < self.units.len() {
                                self.sandbox.weapons[self.units[a].primary.weapon_idx]
                                    .display_name
                                    .clone()
                            } else {
                                "Guardians".to_string()
                            }
                        } else {
                            "Guardians".to_string()
                        }
                    });
                let medal_opt = explicit.and_then(|e| e.3);
                if !kill_events.iter().any(|&(v, _, _, _)| v == i) {
                    kill_events.push((i, attacker, Some(weapon_str), medal_opt));
                }
            }
        }

        // Process all deaths from this tick.
        for (victim, attacker, weapon_opt, medal_opt) in kill_events {
            if self.units[victim].alive {
                let headshot = victim < 32 && (headshot_mask & (1u32 << victim)) != 0;
                self.handle_unit_death(victim, attacker, weapon_opt, medal_opt, headshot, tick);
            }
        }

        // A charging sound attachment loses its driver on trigger release,
        // replacement, death or an action that bypasses step_weapon_firing.
        // A completed shot stops its own attachment in the firing event.
        for index in 0..self.units.len() {
            for hand in 0..2 {
                let unit=&mut self.units[index];
                if unit.charging_audio[hand].as_ref().is_some_and(|(_,last)| *last!=tick || !unit.alive) {
                    let (key,_)=unit.charging_audio[hand].take().unwrap();
                    let pos=unit.body.pos;
                    if key=="spartan_laser_charge" {
                        self.emit_hand_audio(index,hand!=0,"spartan_laser_charge_out",pos,0.7);
                    }
                }
            }
        }

        // Tick down per-unit animation timers before respawns (newly respawned units keep full ready).
        for u in &mut self.units {
            if !u.alive {
                continue;
            }
            Self::advance_action_timers(u);
        }

        // Step world pickups (respawn timers + walk-over auto-pickup), engine rules, & unit respawns.
        self.step_pickups();
        self.step_stock();
        self.step_respawns();
        self.apply_script(false);
        self.step_motion_sensor();
        let player=&self.units[self.local];
        self.first_person.update(player, &self.sandbox.weapons[player.primary.weapon_idx]);
        self.update_listener(previous_zoom, prev_shield[self.local], prev_alive[self.local]);
        self.update_player_prompts_and_reticle();
        if self.stock.is_none() && !self.script.active() {self.check_match_end();}
    }

    fn apply_sandbox_gives(&mut self, idx: usize) {
        let gw = self.units[idx].input.give_weapon_idx;
        if gw >= 0 && (gw as usize) < CANONICAL_WEAPONS.len() {
            self.interrupt_throw(idx);
            let wid = CANONICAL_WEAPONS[gw as usize].0;
            if let Some(widx) = self.sandbox.weapon_idx(wid) {
                let ready_ticks = ready_ticks_for_weapon(&self.sandbox.weapons[widx]);
                let mut inst = WeaponInstance::new(&self.sandbox.weapons[widx]);
                inst.infinite_ammo = self.units[idx].vit.resolved.is_some_and(|r| r.infinite_ammo());
                if self.sandbox.weapons[widx].support {
                    if self.units[idx].stowed.is_none() {
                        self.units[idx].stowed = Some(self.units[idx].primary.clone());
                    }
                } else {
                    self.units[idx].stowed = None;
                }
                self.units[idx].clear_weapon_motor();
                self.units[idx].primary = inst;
                self.units[idx].dual = None;
                self.units[idx].zoom = ZoomState::unzoomed();
                self.units[idx].trigger_action(1, ready_ticks);
                self.audio_events.push(AudioEvent { source_id:None,
                    key: "weapon_pickup".to_string(),
                    pos: None,
                    gain: 0.7,
                });
            }
        }
        let ge = self.units[idx].input.give_equip_idx;
        if ge >= 0 && (ge as usize) < CANONICAL_EQUIPMENT.len() {
            let eid = CANONICAL_EQUIPMENT[ge as usize];
            if let Some(eidx) = self.sandbox.equip_idx(eid) {
                let edef = &self.sandbox.equipment[eidx];
                if edef.is_powerup {
                    self.units[idx].vit.pickup_powerup(edef.powerup_flavor, self.sim_tick);
                    self.audio_events.push(AudioEvent { source_id:None,
                        key: edef.pickup_cue.clone(),
                        pos: None,
                        gain: 0.75,
                    });
                } else {
                    self.units[idx].equipment = Some(eidx);
                    self.audio_events.push(AudioEvent { source_id:None,
                        key: "equipment_pickup".to_string(),
                        pos: None,
                        gain: 0.7,
                    });
                }
            }
        }
    }

    /// Dispatch the original Assault effect before the next objective frame.
    /// The source clears the bomb's damage owner when planted. Do not turn
    /// the planter into the killer when the explosion kills a nearby player.
    pub(crate) fn trigger_bombs(&mut self, blasts: &[crate::objectives::BombBlast]) {
        let tick = self.sim_tick;
        let snaps = self.make_snapshots();
        self.vits_buf.clear();
        self.vits_buf.extend(self.units.iter().map(|u| u.vit.clone()));
        let mut ev = crate::weapons::ProjectileStepEvents::default();
        for blast in blasts {
            if blast.effect != -1 {
                crate::surface_hits::burst(&self.sandbox, "assault", blast.origin, blast.forward,
                    blast.weapon as u32, tick, &mut ev.surface_hits);
            }
            if blast.damage != -1 {
                let damage = &self.sandbox.damage_effects[self.sandbox.assault_bomb_damage];
                crate::weapons::apply_radial_damage(
                    blast.origin, blast.player as usize, Some("Bomb"), damage,
                    &self.sandbox.biped, &self.sandbox, &self.world, &mut self.equipments,
                    &snaps, &mut self.vits_buf, self.mode, tick, &mut ev,
                );
            }
        }
        crate::scenery::update(self, &snaps, &mut ev, tick);
        self.damage_vehicles(&snaps, &mut ev);
        self.apply_impacts(&ev);
        for (i, vit) in self.vits_buf.drain(..).enumerate() {
            self.units[i].vit = vit;
        }
        for (key, p) in ev.audio_events {
            self.audio_events.push(AudioEvent { source_id: None, key, pos: Some([p.x, p.y, p.z]), gain: 0.85 });
        }
        for (victim, killer, weapon) in ev.kills {
            if self.units[victim].alive {
                self.handle_unit_death(victim, killer, weapon, None, false, tick);
            }
        }
    }

    fn apply_impacts(&mut self, events:&crate::weapons::ProjectileStepEvents) {
        // Never drain these before damage_vehicles and scenery::update have
        // emitted the model transition effects in any damage cascade.
        self.surface_hits.extend_from_slice(&events.surface_hits);
        self.impulses.extend_from_slice(&events.impulses);
        self.corpse_cmds.extend_from_slice(&events.corpse_cmds);
        for &(unit,velocity) in &events.accelerations {
            let u=&mut self.units[unit];
            if !u.alive {continue}
            u.body.vel+=velocity;
            if velocity.z>0.0 { u.body.grounded=false; }
        }
    }

    fn advance_action_timers(u: &mut Unit) {
        if u.fire_ticks > 0 {
            u.fire_ticks -= 1;
        }
        u.primary.equipped_ticks = u.primary.equipped_ticks.saturating_add(1);
        if u.dual_fire_ticks > 0 {
            u.dual_fire_ticks -= 1;
        }
        if !u.project_put_away() && u.action_ticks > 0 {
            u.action_ticks -= 1;
            if u.action_ticks == 0 {
                u.action_kind = 0;
                u.action_total = 0;
            }
        }
    }

    // The guest's visual projectiles and the accepted world use the same
    // translation, guidance, collision and gravity-lift routines. Only
    // step_tick consumes projectile contacts and applies the resulting hits.
    fn advance_projectiles(
        &mut self,
        tick: u32,
        snaps: &[UnitSnapshot],
        active_grav_lifts: &[crate::map_phantom::Device],
    ) -> crate::weapons::ProjectileStepEvents {
        self.vits_buf.clear();
        self.vits_buf.extend(self.units.iter().map(|u| u.vit.clone()));
        let mut rng_state = self.rng.next_u64();

        let proj_ev = step_projectiles(
            crate::targeting::Vehicles{objects:&self.vehicles,definitions:&self.vehicle_defs},
            &mut self.projectiles,
            &mut self.attached_needles,
            &mut self.active_effects,
            &mut self.equipments,
            &self.sandbox,
            &self.world,
            snaps,
            &mut self.vits_buf,
            &mut self.vfx,
            &mut self.next_id,
            &mut rng_state,
            self.mode,
            tick,
        );
        // projectiles.cpp::projectile_update moves the simple shape
        // phantom to the new position after projectile_translate.
        for p in &mut self.projectiles {
            let Some(radius)=self.sandbox.projectiles[p.def_idx].phantom_radius else {continue};
            if p.attachment.is_some() || p.anchored {continue;}
            let mut q=crate::map_phantom::Query::new(p.pos,p.vel,5,p.phantom_flags);
            q.apply(crate::map_phantom::Capsule::sphere(p.pos,radius), &self.lifts, active_grav_lifts);
            p.vel=q.velocity;
            p.phantom_flags=q.flags;
        }
        proj_ev
    }

    fn step_player_body(&mut self, i: usize, active_grav_lifts: &[crate::map_phantom::Device]) -> crate::physics::PhysicsStepEvents {
        let wdef = &self.sandbox.weapons[self.units[i].primary.weapon_idx];
        let penalized = match wdef.movement_penalized_mode {
            0 => true,
            1 => self.units[i].zoom.level >= 0,
            _ => self.units[i].zoom.level >= 0 || self.units[i].primary.reload_ticks > 0,
        };
        let (fwd_pen, side_pen) = if penalized {
            (wdef.forward_move_penalty, wdef.sideways_move_penalty)
        } else {
            (0.0, 0.0)
        };
        let speed_mult = self.units[i].vit.resolved.map_or(1., |r| r.speed);
        let gravity_mult = self.units[i].vit.resolved.map_or(1., |r| r.gravity);

        let melee_override = self.compute_melee_override_vel(i);
        let inp = self.units[i].input;
        step_biped_physics_with_traits(
            &mut self.units[i].body,
            &inp,
            &self.sandbox.biped,
            &self.world,
            &self.lifts,
            active_grav_lifts,
            (self.stock.is_none() || self.meta.safe_zones.is_empty()).then_some(self.meta.kill_drop_top_z),
            fwd_pen,
            side_pen,
            melee_override,
            speed_mult,
            gravity_mult,
        )
    }

    fn step_unit_actions(
        &mut self,
        tick: u32,
        kill_events: &mut Vec<(usize, Option<usize>, Option<String>, Option<String>)>,
    ) {
        let n = self.units.len();
        let snaps = self.make_snapshots();

        for i in 0..n {
            self.step_unit_action(i, tick, &snaps, kill_events, false);
        }
    }

    // Replay uses the same inventory, trigger, zoom and motor code as a real
    // tick. Seat transitions, interactions and melee hits require authority.
    fn step_unit_action(
        &mut self, i: usize, tick: u32, snaps: &[UnitSnapshot],
        kill_events: &mut Vec<(usize, Option<usize>, Option<String>, Option<String>)>,
        predict: bool,
    ) {
        if !self.units[i].alive {
            return;
        }
        let requests = self.advance_weapon_motor(i);
        if !predict && self.units[i].throw.is_none() && self.seat_actions(i,tick,snaps) {return;}
        let mut action_cancelled_zoom = false;
        if !predict && self.units[i].ride.is_none() {
            if requests & 1 != 0 {
                action_cancelled_zoom = self.try_interactive_pickup(i, false);
            }
            if requests & 2 != 0 {
                action_cancelled_zoom |= self.try_interactive_pickup(i, true);
            }
        }
        if self.step_throw(i) {return;}
        let inp = self.units[i].input;
        let pos = self.units[i].body.pos;

        // Grenade cycle.
        if inp.switch_grenade != 0 {
            let dir = if inp.switch_grenade > 0 { 1isize } else { -1isize };
            let prev = self.units[i].active_grenade;
            let mut cur = prev as isize;
            for _ in 0..4 {
                cur = (cur + dir).rem_euclid(4);
                if self.units[i].grenades[cur as usize] > 0 {
                    self.units[i].active_grenade = cur as usize;
                    if cur as usize != prev && i == self.local {
                        let key = format!("grenade_switch/{}", cur as usize);
                        self.emit_unit_audio(i, &key, pos, 0.7);
                    }
                    break;
                }
            }
        }

        if inp.pressed(BTN_SWITCH_WEAPON) {
            action_cancelled_zoom |= self.cycle_inventory(i);
        }
        let switching=self.putting_away(i);
        if !switching && self.start_throw(i) {
            return;
        }

        // Melee initiation & active melee resolution (including Sword/Hammer primary fire).
        if self.units[i].melee.cooldown_ticks > 0 {
            self.units[i].melee.cooldown_ticks -= 1;
        }
        if self.units[i].melee_remaining_ticks > 0 {
            self.units[i].melee_remaining_ticks -= 1;
        }
        let is_melee_only = self.sandbox.weapons[self.units[i].primary.weapon_idx].is_melee_only;
        let melee_trigger = inp.pressed(BTN_MELEE) || (is_melee_only && inp.pressed(BTN_FIRE_PRIMARY));
        if !switching
            && melee_trigger
            && self.units[i].melee.cooldown_ticks == 0
            && self.units[i].melee_remaining_ticks == 0
        {
            self.start_melee(i, snaps);
        }
        self.step_melee(i, snaps, tick, kill_events, predict);

        // Zoom.
        let is_dual = self.units[i].dual.is_some();
        self.update_zoom(i, inp, action_cancelled_zoom || switching, self.units[i].melee.swing_ticks>0);

        // source/game/game_engine_default.cpp:867-896 (recharging_grenades):
        // Every 5.0s (150 ticks), grant +1 to grenade slots 0..3 up to min(max_count, 4).
        if self.units[i].vit.resolved.is_some_and(|r| r.recharging_grenades()) {
            let threshold = (5.0 * crate::clock::TICK_HZ + 0.5) as u16;
            let prev = self.units[i].grenade_recharge_ticks;
            self.units[i].grenade_recharge_ticks = prev.saturating_add(1);
            if prev >= threshold {
                for g in 0..3 {
                    let max_c = self.sandbox.grenades[g].max_count.min(4);
                    if self.units[i].grenades[g] < max_c {
                        self.units[i].grenades[g] += 1;
                    }
                }
                self.units[i].grenade_recharge_ticks = 0;
            }
        }

        // Holstered/stowed weapons still run weapon_update heat dissipation every tick
        // (source/items/weapons.cpp:746-770).
        if let Some(sec) = self.units[i].secondary.as_mut() {
            sec.cool_heat(&self.sandbox.weapons[sec.weapon_idx]);
        }
        if let Some(stowed) = self.units[i].stowed.as_mut() {
            stowed.cool_heat(&self.sandbox.weapons[stowed.weapon_idx]);
        }

        // Firing (right hand + optional dual-wield left hand).
        if self.units[i].melee.swing_ticks == 0 && self.units[i].melee.lunge_ticks == 0 {
            let eye = self.units[i].body.eye_pos(&self.sandbox.biped);
            let aim_dir = self.units[i].body.forward_dir();
            let snap = self.sandbox.biped.snap_to_aim_line;
            let muzzle_r = crate::source::projectile_origin(
                &self.world, eye, aim_dir, &self.sandbox.weapons[self.units[i].primary.weapon_idx],
                usize::from(is_dual), snap,
            );
            self.vits_buf.clear();
            self.vits_buf.extend(self.units.iter().map(|u| u.vit.clone()));
            let mut rng_state = self.rng.next_u64();

            let p_idx = self.units[i].primary.weapon_idx;
            let my_team = self.units[i].team;
            let def=&self.sandbox.weapons[p_idx];
            if def.automatic_lock() {
                let current=&self.units[i].primary;
                let lock=self.auto_lock(i,def,current,eye,aim_dir);
                let expired=current.lock_target.is_some_and(|t|self.target_vehicles().lookup(t).is_none());
                let weapon=&mut self.units[i].primary;
                if expired {weapon.clear_target();}
                weapon.set_automatic_lock(def,lock);
            }
            let shot_start = self.projectiles.len();
            let flash_start = self.vfx.len();
            let p_res = step_weapon_firing(
                &mut self.units[i].primary,
                &self.sandbox.weapons[p_idx],
                i,
                my_team,
                self.mode,
                muzzle_r,
                aim_dir,
                !switching && inp.held(BTN_FIRE_PRIMARY),
                !switching && inp.pressed(BTN_RELOAD),
                is_dual,
                &self.sandbox,
                &self.world,
                snaps,
                &mut self.vits_buf,
                &mut self.equipments,
                &mut self.projectiles,
                &mut self.vfx,
                &mut self.next_id,
                &mut rng_state,
                tick,
            );

            if let Some(mut dual_inst) = self.units[i].dual.take() {
                let d_idx = dual_inst.weapon_idx;
                let muzzle_l = crate::source::projectile_origin(
                    &self.world, eye, aim_dir, &self.sandbox.weapons[d_idx], 2, snap,
                );
                let first_left_proj = self.projectiles.len();
                let first_left_fx = self.vfx.len();
                let d_res = step_weapon_firing(
                    &mut dual_inst,
                    &self.sandbox.weapons[d_idx],
                    i,
                    my_team,
                    self.mode,
                    muzzle_l,
                    aim_dir,
                    !switching && inp.held(BTN_FIRE_LEFT),
                    !switching && inp.pressed(BTN_RELOAD_LEFT),
                    true,
                    &self.sandbox,
                    &self.world,
                    snaps,
                    &mut self.vits_buf,
                    &mut self.equipments,
                    &mut self.projectiles,
                    &mut self.vfx,
                    &mut self.next_id,
                    &mut rng_state,
                    tick,
                );
                for p in &mut self.projectiles[first_left_proj..] {
                    p.emitter += 1;
                }
                for v in &mut self.vfx[first_left_fx..] {
                    if let VfxKind::Tracer(e) | VfxKind::MuzzleFlash(e, ..) | VfxKind::Beam(e) = &mut v.kind {
                        *e += 1;
                    }
                }
                self.units[i].dual = Some(dual_inst);
                for (uid, v) in self.vits_buf.drain(..).enumerate() {
                    self.units[uid].vit = v;
                }
                self.handle_weapon_step_result(i, p_res, pos, tick, false);
                self.handle_weapon_step_result(i, d_res, pos, tick, true);
            } else {
                for (uid, v) in self.vits_buf.drain(..).enumerate() {
                    self.units[uid].vit = v;
                }
                self.handle_weapon_step_result(i, p_res, pos, tick, false);
            }
            // A late trigger release can yield one more confirmed shot than
            // the guest predicted. Admit that shot once using the same
            // per-hand burst identity, before instantaneous impacts expire.
            if !predict && i == self.local && self.projectiles.len() > shot_start {
                if let Some(p) = self.online.as_mut().and_then(|net| net.prediction.as_mut()) {
                    if p.unit.is_some() {
                        p.launch(&self.units[i], &self.projectiles[shot_start..], &self.vfx[flash_start..]);
                    }
                }
            }
        }
    }

    // source/units/units.cpp:3836 unit_unzoom(unit_index, unknown).
    fn unzoom_unit(&mut self, unit_idx: usize, binoculars_only: bool) {
        let p_widx = self.units[unit_idx].primary.weapon_idx;
        let can_zoom = self.sandbox.weapons[p_widx].zoom_levels != 0
            && self.units[unit_idx].primary.reload_ticks == 0;
        if (!binoculars_only || !can_zoom) && self.units[unit_idx].zoom.level >= 0 {
            self.units[unit_idx].zoom.clear_level();
        }
    }

    fn handle_weapon_step_result(
        &mut self,
        unit_idx: usize,
        res: crate::weapons::WeaponStepResult,
        pos: Vec3,
        tick: u32,
        is_dual_hand: bool,
    ) {
        self.beam_contacts.extend(res.contacts);
        self.surface_hits.extend(res.surface_hits);
        self.impulses.extend(res.impulses);
        self.corpse_cmds.extend(res.corpse_cmds);
        if res.overheated_event {
            // source/items/weapons.cpp:733 weapon_update -> unit_unzoom(owner_index, false).
            self.unzoom_unit(unit_idx, false);
        }
        if (res.fired_audio.is_some() || res.started_reload) && self.units[unit_idx].action_kind == 1 {
            self.units[unit_idx].action_ticks = 0;
        }
        if let Some(akey) = res.fired_audio {
            // source/items/weapons.cpp:5047 weapon_barrel_fire -> unit_unzoom(owner_unit_index, true).
            self.unzoom_unit(unit_idx, true);
            self.units[unit_idx].last_fired_tick = tick;
            self.units[unit_idx].recoil_kick = (self.units[unit_idx].recoil_kick + 0.35).min(1.0);
            self.units[unit_idx].charging_audio[is_dual_hand as usize] = None;
            if is_dual_hand {
                let d_widx = self.units[unit_idx]
                    .dual
                    .as_ref()
                    .map_or(self.units[unit_idx].primary.weapon_idx, |d| d.weapon_idx);
                let ft = fire_ticks_for_weapon(&self.sandbox.weapons[d_widx], true);
                self.units[unit_idx].dual_fire_seq = self.units[unit_idx].dual_fire_seq.wrapping_add(1);
                self.units[unit_idx].dual_fire_total = ft;
                self.units[unit_idx].dual_fire_ticks = ft;
            } else {
                let ft = fire_ticks_for_weapon(
                    &self.sandbox.weapons[self.units[unit_idx].primary.weapon_idx], self.units[unit_idx].dual.is_some(),
                );
                self.units[unit_idx].fire_seq = self.units[unit_idx].fire_seq.wrapping_add(1);
                self.units[unit_idx].fire_total = ft;
                self.units[unit_idx].fire_ticks = ft;
            }
            if akey == "sentinel_gun_fire" || akey == "flamethrower_fire" {
                if is_dual_hand {
                    if let Some(d) = self.units[unit_idx].dual.as_mut() {
                        d.audio_shot_tick = Some(tick);
                    }
                } else {
                    self.units[unit_idx].primary.audio_shot_tick = Some(tick);
                }
            } else {
                if akey == "machinegun_turret_fire" {
                    self.units[unit_idx].primary.audio_shot_tick = Some(tick);
                }
                self.emit_hand_audio(unit_idx,is_dual_hand, &akey, pos, 0.85);
            }
        } else if let Some(ckey) = res.charging_audio {
            let slot = &mut self.units[unit_idx].charging_audio[is_dual_hand as usize];
            let start = slot.as_ref().is_none_or(|(key,_)| key != &ckey);
            if start {
                // source/items/weapons.cpp:3751 weapon_trigger_begin_charging -> unit_unzoom(owner, true).
                self.unzoom_unit(unit_idx, true);
                if ckey != "plasma_pistol_charge" {
                    self.emit_hand_audio(unit_idx,is_dual_hand, &ckey, pos, 0.7);
                }
            }
            self.units[unit_idx].charging_audio[is_dual_hand as usize]=Some((ckey,tick));
        }
        if res.overheat_enter || res.overheat_exit {
            let unit = &self.units[unit_idx];
            let hand = if is_dual_hand { unit.dual.as_ref().unwrap_or(&unit.primary) } else { &unit.primary };
            let wid = self.sandbox.weapons[hand.weapon_idx].id.clone();
            if res.overheat_enter {
                let key = format!("overheat/{wid}/enter");
                self.emit_hand_audio(unit_idx, is_dual_hand, &key, pos, 0.85);
            }
            if res.overheat_exit {
                let key = format!("overheat/{wid}/exit");
                self.emit_hand_audio(unit_idx, is_dual_hand, &key, pos, 0.8);
            }
        }
        if res.started_reload {
            let unit = &self.units[unit_idx];
            let hand = if is_dual_hand { unit.dual.as_ref().unwrap_or(&unit.primary) } else { &unit.primary };
            let wid = self.sandbox.weapons[hand.weapon_idx].id.as_str();
            let reload = if wid == "battle_rifle" {
                if hand.reload_empty { "br_reload_empty".to_string() } else { "br_reload_full".to_string() }
            } else if hand.reload_empty {
                format!("reload/{wid}/empty")
            } else {
                format!("reload/{wid}/full")
            };
            if wid != "battle_rifle" || unit_idx == self.local {
                self.emit_hand_audio(unit_idx, is_dual_hand, &reload, pos, 1.0);
            }
        } else if let Some(stage) = res.reload_stage_started {
            let unit = &self.units[unit_idx];
            let hand = if is_dual_hand { unit.dual.as_ref().unwrap_or(&unit.primary) } else { &unit.primary };
            let wid = self.sandbox.weapons[hand.weapon_idx].id.clone();
            let suffix = match stage {
                3 => Some("continue"),
                4 => Some("exit"),
                _ => None,
            };
            if let Some(sfx) = suffix {
                let key = format!("reload/{wid}/{sfx}");
                self.emit_hand_audio(unit_idx, is_dual_hand, &key, pos, 0.95);
            }
        }
        if res.dryfire && unit_idx == self.local {
            let unit = &self.units[unit_idx];
            let hand = if is_dual_hand { unit.dual.as_ref().unwrap_or(&unit.primary) } else { &unit.primary };
            let wid = self.sandbox.weapons[hand.weapon_idx].id.clone();
            let key = format!("dryfire/{wid}");
            self.emit_hand_audio(unit_idx, is_dual_hand, &key, pos, 0.65);
        }
    }

    fn lunge_target(&self, i: usize, snaps: &[UnitSnapshot], is_sword:bool) -> Option<(usize,f32,Vec3)> {
        let eye = self.units[i].body.eye_pos(&self.sandbox.biped);

        let targets=snaps.iter().filter(|u|u.alive && u.id!=i && can_damage(&self.sandbox, self.mode,Some(i),u.id,snaps))
            .map(|u|(u.id,u.pos,u.radius,u.height));
        find_melee_lunge_target(&self.units[i].body,eye,self.sandbox.biped.radius,is_sword,targets,
            |target|self.world.has_los(eye,target))
    }

    fn start_melee(&mut self, i: usize, snaps: &[UnitSnapshot]) {
        // motor/actions.cpp::actions_weapon_prevents_melee. These flags also
        // exclude carried turrets, which have no first-person strike graph.
        let flags = self.sandbox.weapons[self.units[i].primary.weapon_idx].flags;
        if flags & ((1 << 9) | (1 << 13)) != 0 || self.units[i].primary.charging {
            return;
        }
        self.units[i].primary.cancel_reload();
        if self.units[i].dual.is_some() {
            self.drop_dual_weapon(i);
        }
        self.units[i].zoom.clear_level();

        let wdef = &self.sandbox.weapons[self.units[i].primary.weapon_idx];
        let is_sword = wdef.is_sword && self.units[i].primary.has_ammo(wdef);
        let is_hammer = wdef.is_hammer;
        // first_person_weapons.cpp maps the unit melee message, including
        // untargeted and airborne lunges, to its own animation. A normal
        // hammer strike has no powered impact event or battery drain.
        let hammer_powered = is_hammer && self.units[i].input.pressed(BTN_FIRE_PRIMARY)
            && self.units[i].primary.has_ammo(wdef);
        let lunge = if is_hammer && !hammer_powered {None} else {self.lunge_target(i,snaps,is_sword)};
        let sword_primary = is_sword && self.units[i].input.pressed(BTN_FIRE_PRIMARY);
        let (action,clip) = if hammer_powered || sword_primary {
            match (lunge.is_some(),self.units[i].body.grounded) {
                (true,true) => (4,"melee_lunge"),
                (true,false) => (10,"melee_lunge_airborne"),
                (false,true) => (9,"melee_lunge_unaimed"),
                (false,false) => (11,"melee_lunge_unaimed_airborne"),
            }
        } else if lunge.is_some() { (4,"melee_lunge") } else { (3,"melee_strike_1") };
        // motor/actions.cpp::unit_action_melee_player_update. The second key
        // permits chaining before the first clip has completely recovered.
        let Some(timing) = wdef.clip(clip, false).or_else(||wdef.clip("melee_strike_1",false)) else {return};
        let swing_total = timing.total;
        let impact_frame = timing.primary.unwrap_or(swing_total).min(5);
        let cd = timing.secondary.unwrap_or(swing_total);

        if let Some((tid, _d, _pt)) = lunge {
            let lt = if is_sword { 7 } else { 6 };
            self.units[i].melee = MeleeState {
                hammer_powered, impact_frame,
                lunge_target: Some(tid),
                lunge_ticks: lt,
                is_sword,
                swing_ticks: swing_total,
                swing_total,
                cooldown_ticks: cd,
                hit_applied: false,
                clang_resolved: false,
            };
        } else {
            self.units[i].melee = MeleeState {
                hammer_powered, impact_frame,
                lunge_target: None,
                lunge_ticks: 0,
                is_sword,
                swing_ticks: swing_total,
                swing_total,
                cooldown_ticks: cd,
                hit_applied: false,
                clang_resolved: false,
            };
        }
        self.units[i].vit.camo.action(false);
        self.units[i].trigger_action(action, swing_total);

        let wid = self.sandbox.weapons[self.units[i].primary.weapon_idx].id.clone();
        let swing_key = if is_sword {
            if self.units[i].melee.lunge_target.is_some() {
                "melee/energy_blade/lunge".to_string()
            } else {
                "sword_swing".to_string()
            }
        } else if hammer_powered {
            "hammer_swing".to_string()
        } else if wid == "battle_rifle" {
            "br_melee1".to_string()
        } else {
            format!("melee/{wid}/strike")
        };
        self.emit_unit_audio(i, &swing_key, self.units[i].body.pos, 0.8);
    }

    fn compute_melee_override_vel(&self, i: usize) -> Option<Vec3> {
        let m = &self.units[i].melee;
        let tid = m.lunge_target?;
        if m.lunge_ticks == 0 || tid >= self.units.len() || !self.units[tid].alive {
            return None;
        }
        let delta = self.units[tid].body.pos - self.units[i].body.pos;
        let raw_dist = delta.len();
        let dist = (raw_dist - 2.0 * self.sandbox.biped.radius).max(0.0);
        if dist <= 0.05 {
            return Some(Vec3::ZERO);
        }
        let step = melee_dash_step(dist, m.lunge_ticks, m.is_sword);
        Some(delta.normalize_or_zero() * (step * TICK_HZ))
    }

    fn step_melee(
        &mut self,
        i: usize,
        snaps: &[UnitSnapshot],
        tick: u32,
        kill_events: &mut Vec<(usize, Option<usize>, Option<String>, Option<String>)>,
        predict: bool,
    ) {
        if self.units[i].melee.swing_ticks == 0 && self.units[i].melee.lunge_ticks == 0 {
            return;
        }

        if self.units[i].melee.lunge_ticks > 0 {
            self.units[i].melee.lunge_ticks -= 1;
        }
        if self.units[i].melee.swing_ticks > 0 {
            self.units[i].melee.swing_ticks -= 1;
        }

        if !self.units[i].melee.hit_applied {
            let m = &self.units[i].melee;
            let impact_tick = m.swing_total.saturating_sub(m.impact_frame);
            if m.swing_ticks <= impact_tick {
                self.units[i].melee_remaining_ticks =
                    self.units[i].melee_remaining_ticks.max(impact_tick);
            }
        }

        if predict || self.units[i].melee.hit_applied {
            if self.units[i].melee.lunge_ticks == 0 {
                self.units[i].melee.lunge_target = None;
            }
            return;
        }

        let widx = self.units[i].primary.weapon_idx;
        let is_hammer = self.sandbox.weapons[widx].is_hammer;
        let is_sword = self.units[i].melee.is_sword;
        let strike_idx = self.sandbox.dmg_path_to_idx.get("objects\\weapons\\damage_effects\\strike_melee.damage_effect").copied();
        let clang_idx = self.sandbox.dmg_path_to_idx.get("objects\\weapons\\damage_effects\\clang_melee.damage_effect").copied();

        // Check mutual melee clash if lunging toward someone who is also swinging/lunging!
        if let Some(tid) = self.units[i].melee.lunge_target {
            if tid < self.units.len() && self.units[tid].alive {
                let d = self.units[i].body.pos.dist(self.units[tid].body.pos);
                let target_lunging =
                    self.units[tid].melee.swing_ticks > 0 && !self.units[tid].melee.hit_applied;
                let a_fwd = self.units[i].body.horizontal_forward();
                let d_fwd = self.units[tid].body.horizontal_forward();
                let to_d = (self.units[tid].body.pos - self.units[i].body.pos).normalize_or_zero();
                let facing_ok = a_fwd.dot(to_d) > 0.7 && d_fwd.dot(-to_d) > 0.7;
                let sword_clang = is_sword && self.units[tid].melee.is_sword;
                if d <= 2.0 * self.sandbox.biped.radius + 0.35
                    && target_lunging
                    && facing_ok
                    && !self.units[i].melee.clang_resolved
                {
                    let twidx = self.units[tid].primary.weapon_idx;
                    let d_a = self.sandbox.weapons[widx]
                        .melee
                        .lunge_damage
                        .or(self.sandbox.weapons[widx].melee.hit1_damage)
                        .or(strike_idx)
                        .unwrap_or(0);
                    let d_d = self.sandbox.weapons[twidx]
                        .melee
                        .lunge_damage
                        .or(self.sandbox.weapons[twidx].melee.hit1_damage)
                        .or(strike_idx)
                        .unwrap_or(0);
                    let mut va = self.units[i].vit.clone();
                    let mut vd = self.units[tid].vit.clone();
                    let clash = resolve_melee_clash(
                        &mut va,
                        &mut vd,
                        &self.sandbox.biped,
                        &self.sandbox.biped,
                        &self.sandbox.damage_effects[d_a],
                        &self.sandbox.damage_effects[d_d],
                        sword_clang,
                        clang_idx.map(|ci| &self.sandbox.damage_effects[ci]),
                        i,
                        tid,
                        tick,
                    );
                    self.units[i].vit = va;
                    self.units[tid].vit = vd;
                    self.units[i].melee.hit_applied = true;
                    self.units[i].melee.clang_resolved = true;
                    self.units[tid].melee.hit_applied = true;
                    self.units[tid].melee.clang_resolved = true;
                    let rem_i = self.units[i].melee.swing_ticks;
                    let rem_t = self.units[tid].melee.swing_ticks;
                    self.units[i].melee_remaining_ticks = self.units[i].melee_remaining_ticks.max(rem_i);
                    self.units[tid].melee_remaining_ticks = self.units[tid].melee_remaining_ticks.max(rem_t);
                    self.units[i].melee.lunge_ticks = 0;
                    self.units[tid].melee.lunge_ticks = 0;
                    let clash_key = if self.units[i].melee.is_sword || self.units[tid].melee.is_sword {
                        "sword_on_sword"
                    } else {
                        "melee_hit"
                    };
                    self.emit_unit_audio(i, clash_key, self.units[i].body.pos, 0.9);
                    if clash.defender_outcome.killed {
                        if let Some(m)=&mut self.stock {m.frame.melee_kills|=1<<tid;}
                        kill_events.push((
                            tid,
                            Some(i),
                            Some(self.sandbox.weapons[widx].display_name.clone()),
                            Some("BEAT DOWN".to_string()),
                        ));
                    }
                    if clash.attacker_outcome.killed {
                        if let Some(m)=&mut self.stock {m.frame.melee_kills|=1<<i;}
                        kill_events.push((
                            i,
                            Some(tid),
                            Some(self.sandbox.weapons[twidx].display_name.clone()),
                            Some("BEAT DOWN".to_string()),
                        ));
                    }
                    return;
                }
            }
        }

        // Standard melee / sword / hammer impact frame.
        let ready_to_hit = if let Some(tid) = self.units[i].melee.lunge_target {
            let d = if tid < self.units.len() {
                self.units[i].body.pos.dist(self.units[tid].body.pos)
            } else {
                99.0
            };
            d <= 2.0 * self.sandbox.biped.radius + 0.30 || self.units[i].melee.lunge_ticks == 0
        } else {
            let m = &self.units[i].melee;
            m.swing_ticks <= m.swing_total.saturating_sub(m.impact_frame)
        };

        if !ready_to_hit {
            return;
        }

        self.units[i].melee.hit_applied = true;
        let att_mult = self.units[i].vit.resolved.map_or(1.0, |r| r.damage_modifier);
        let eye = self.units[i].body.eye_pos(&self.sandbox.biped);
        let fwd = self.units[i].body.forward_dir();

        if is_hammer {
            let hammer_powered = self.units[i].melee.hammer_powered;
            if hammer_powered {
                let wdef = &self.sandbox.weapons[widx];
                let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(wdef);
                let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(&self.units[i].primary, wdef, self.units[i].primary.infinite_ammo);
                crate::ammo_traits::apply_external_age(&spec, &mut st);
                st.write_back(&mut self.units[i].primary);

                let mut direct_victim: Option<usize> = None;
                for u in snaps {
                    if !u.alive || u.id == i || !can_damage(&self.sandbox, self.mode, Some(i), u.id, snaps) {
                        continue;
                    }
                    if let Some((_, hp, _)) = ray_intersect_unit(eye, fwd, 1.15, 0.14, u) {
                        if self.world.has_los(eye, hp) {
                            direct_victim = Some(u.id);
                            if let Some(didx) = self.sandbox.weapons[widx]
                                .melee
                                .lunge_damage
                                .or(self.sandbox.weapons[widx].melee.hit1_damage)
                                .or(strike_idx)
                            {
                                let backsmack = is_back_smack(
                                    self.units[u.id].body.yaw,
                                    self.units[u.id].body.pos,
                                    hp,
                                );
                                let outcome = apply_damage(
                                    &mut self.units[u.id].vit,
                                    &self.sandbox.biped,
                                    &self.sandbox.damage_effects[didx],
                                    att_mult,
                                    false,
                                    backsmack,
                                    Some(i),
                                    0.0,
                                    tick,
                                );
                                if outcome.shield_damage > 0.0 && !self.units_are_allies(i, u.id) {
                                    crate::damage::apply_vampirism(&mut self.units[i].vit, outcome.shield_damage);
                                }
                                if i == self.local {
                                    self.units[self.local].hit_marker_ticks = 6;
                                }
                                if outcome.killed {
                                    if let Some(m)=&mut self.stock {m.frame.melee_kills|=1<<u.id;}
                                    kill_events.push((
                                        u.id,
                                        Some(i),
                                        Some("Gravity Hammer".to_string()),
                                        None,
                                    ));
                                }
                            }
                            break;
                        }
                    }
                }

                if let Some(hd_idx) = self.sandbox.weapons[widx].hammer_aoe_damage {
                    self.vits_buf.clear();
                    self.vits_buf.extend(self.units.iter().map(|u| u.vit.clone()));
                    let hev = apply_gravity_hammer_wave(
                        eye + fwd * 0.5,
                        fwd,
                        i,
                        &self.sandbox.damage_effects[hd_idx],
                        &self.sandbox.biped,
                        &self.sandbox,
                        &self.world,
                        &mut self.equipments,
                        snaps,
                        &mut self.vits_buf,
                        &mut self.projectiles,
                        &mut self.vfx,
                        self.mode,
                        tick,
                    );
                    self.apply_impacts(&hev);
                    for (uid, v) in self.vits_buf.drain(..).enumerate() {
                        if Some(uid) != direct_victim || self.units[uid].vit.alive() {
                            self.units[uid].vit = v;
                        }
                    }
                    for (victim, attacker, wep_opt) in hev.kills {
                        if !kill_events.iter().any(|&(kv, _, _, _)| kv == victim) {
                            kill_events.push((
                                victim,
                                attacker,
                                wep_opt.or_else(|| Some("Gravity Hammer".to_string())),
                                None,
                            ));
                        }
                    }
                    if !hev.hits.is_empty() && i == self.local {
                        self.units[self.local].hit_marker_ticks = 6;
                    }
                    self.emit_unit_audio(i, "hammer_blast", self.units[i].body.pos, 0.95);
                }
            } else {
                for u in snaps {
                    if !u.alive || u.id == i || !can_damage(&self.sandbox, self.mode, Some(i), u.id, snaps) {
                        continue;
                    }
                    if let Some((_, hp, _)) = ray_intersect_unit(eye, fwd, 0.95, 0.12, u) {
                        if self.world.has_los(eye, hp) {
                            if let Some(didx) = self.sandbox.weapons[widx]
                                .melee
                                .empty_damage
                                .or(self.sandbox.weapons[widx].melee.hit1_damage)
                                .or(strike_idx)
                            {
                                let backsmack = is_back_smack(
                                    self.units[u.id].body.yaw,
                                    self.units[u.id].body.pos,
                                    hp,
                                );
                                let outcome = apply_damage(
                                    &mut self.units[u.id].vit,
                                    &self.sandbox.biped,
                                    &self.sandbox.damage_effects[didx],
                                    att_mult,
                                    false,
                                    backsmack,
                                    Some(i),
                                    0.0,
                                    tick,
                                );
                                if outcome.shield_damage > 0.0 && !self.units_are_allies(i, u.id) {
                                    crate::damage::apply_vampirism(&mut self.units[i].vit, outcome.shield_damage);
                                }
                                self.emit_unit_audio(i, "melee_hit", hp, 0.85);
                                if outcome.killed {
                                    if let Some(m)=&mut self.stock {m.frame.melee_kills|=1<<u.id;}
                                    kill_events.push((
                                        u.id,
                                        Some(i),
                                        Some("Gravity Hammer".to_string()),
                                        None,
                                    ));
                                }
                            }
                            break;
                        }
                    }
                }
            }
            return;
        }

        let reach = if is_sword { 1.45 } else { 0.95 };
        let mut best_hit: Option<(usize, f32, Vec3)> = None;
        for u in snaps {
            if !u.alive || u.id == i || !can_damage(&self.sandbox, self.mode, Some(i), u.id, snaps) {
                continue;
            }
            if let Some((t, hp, _)) = ray_intersect_unit(eye, fwd, reach, 0.12, u) {
                if self.world.has_los(eye, hp) && best_hit.map_or(true, |(_, bt, _)| t < bt) {
                    best_hit = Some((u.id, t, hp));
                }
            } else {
                let d = self.units[i].body.pos.dist(u.pos);
                let to_u = (u.pos - self.units[i].body.pos).normalize_or_zero();
                let hp = u.pos + Vec3::new(0.0, 0.0, 0.45);
                if d <= reach * 0.75
                    && to_u.dot(self.units[i].body.horizontal_forward()) > 0.45
                    && self.world.has_los(eye, hp)
                {
                    best_hit = Some((u.id, d, hp));
                }
            }
        }

        if let Some((victim, _, hit_p)) = best_hit {
            let dmg_idx = if is_sword {
                self.sandbox.weapons[widx]
                    .melee
                    .lunge_damage
                    .or(self.sandbox.weapons[widx].melee.hit1_damage)
                    .or(strike_idx)
            } else if self.sandbox.weapons[widx].is_sword {
                self.sandbox.weapons[widx]
                    .melee
                    .empty_damage
                    .or(strike_idx)
            } else {
                self.sandbox.weapons[widx]
                    .melee
                    .hit1_damage
                    .or(strike_idx)
            };
            if let Some(didx) = dmg_idx {
                let backsmack = is_back_smack(
                    self.units[victim].body.yaw,
                    self.units[victim].body.pos,
                    hit_p,
                );
                let was_victim_sword_lunging =
                    self.units[victim].melee.is_sword && self.units[victim].melee.lunge_ticks > 0;
                let dir_rad = (self.units[i].body.pos.y - self.units[victim].body.pos.y)
                    .atan2(self.units[i].body.pos.x - self.units[victim].body.pos.x);
                let outcome = apply_damage(
                    &mut self.units[victim].vit,
                    &self.sandbox.biped,
                    &self.sandbox.damage_effects[didx],
                    att_mult,
                    false,
                    backsmack,
                    Some(i),
                    dir_rad,
                    tick,
                );
                if outcome.shield_damage > 0.0 && !self.units_are_allies(i, victim) {
                    crate::damage::apply_vampirism(&mut self.units[i].vit, outcome.shield_damage);
                }
                if is_sword {
                    let wdef = &self.sandbox.weapons[widx];
                    let drain = wdef.melee.energy_per_strike.max(0.10);
                    let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(wdef);
                    let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(&self.units[i].primary, wdef, self.units[i].primary.infinite_ammo);
                    crate::ammo_traits::apply_age(&spec, &mut st, drain);
                    st.write_back(&mut self.units[i].primary);
                    self.emit_unit_audio(i, "sword_impact_character", hit_p, 0.9);
                    self.vfx.push(TransientVfx {
                        kind: VfxKind::SwordSlash,
                        pos: eye,
                        end_pos: hit_p,
                        color: [0.45, 0.85, 1.0],
                        radius: 0.14,
                        ttl: 0.16,
                        max_ttl: 0.16,
                    });
                } else {
                    self.emit_unit_audio(i, "melee_hit", hit_p, 0.85);
                }
                if i == self.local {
                    self.units[self.local].hit_marker_ticks = 6;
                    if outcome.killed {
                        self.units[self.local].kill_marker_ticks = 10;
                    }
                }
                if outcome.killed {
                    if let Some(m)=&mut self.stock {m.frame.melee_kills|=1<<victim;}
                    let medal = if was_victim_sword_lunging {
                        Some("BULLTRUE".to_string())
                    } else if outcome.backsmack_kill {
                        Some("ASSASSINATION".to_string())
                    } else {
                        Some("BEAT DOWN".to_string())
                    };
                    kill_events.push((
                        victim,
                        Some(i),
                        Some(if self.sandbox.weapons[widx].is_sword {
                            "Energy Sword".to_string()
                        } else {
                            "Melee".to_string()
                        }),
                        medal,
                    ));
                }
            }
        } else if !self.world.corpses.is_empty() {
            let wdef = &self.sandbox.weapons[widx];
            let bounds = crate::corpse_response::melee_bounds_from_tag(
                wdef.melee.pyramid_angles, wdef.melee.pyramid_depth,
            );
            let mres = crate::corpse_response::eval_melee_fan(
                [eye.x, eye.y, eye.z], [fwd.x, fwd.y, fwd.z], bounds,
                self.units[i].team as i32, i >= self.human_count,
                |start, vec| {
                    let s = Vec3::new(start[0], start[1], start[2]);
                    let v = Vec3::new(vec[0], vec[1], vec[2]);
                    let len = v.len();
                    if len <= 1e-6 { return None; }
                    let dir = v * (1.0 / len);
                    let mut max_t = self.world.projectile_ray(s, dir, len).map_or(len, |h| h.t);
                    let mut best = None;
                    for obj in &self.world.dynamic {
                        if obj.corpse_id == 0 { continue; }
                        if let Some(h) = obj.cast(s, dir, 0.0, max_t) {
                            max_t = h.t;
                            let team = self.world.corpses.iter().find(|c| c.corpse_id == obj.corpse_id).map_or(-1, |c| c.team);
                            best = Some(crate::corpse_response::MeleeRayHit {
                                hit_type: 4, object_type: 0, object_index: obj.corpse_id as i32,
                                parent_object_index: -1, team, fraction: h.t / len,
                                point: [h.pos.x, h.pos.y, h.pos.z], normal: [h.normal.x, h.normal.y, h.normal.z],
                                ..Default::default()
                            });
                        }
                    }
                    best
                },
            );
            if mres.hit != 0 {
                let dmg_idx = if is_sword {
                    wdef.melee.lunge_damage.or(wdef.melee.hit1_damage).or(strike_idx)
                } else if wdef.is_sword {
                    wdef.melee.empty_damage.or(strike_idx)
                } else {
                    wdef.melee.hit1_damage.or(strike_idx)
                };
                if let (Some(didx), Some(corpse)) = (
                    dmg_idx,
                    self.world.corpses.iter().find(|c| c.corpse_id as i32 == mres.target_index),
                ) {
                    let dmg = &self.sandbox.damage_effects[didx];
                    let (_, cmd) = crate::corpse_response::eval_damage_impulse(
                        corpse, dmg.instant_accel, self.sandbox.biped.acceleration_scale,
                        dmg.flags, 1.0, [fwd.x, fwd.y, fwd.z], mres.position,
                        0, 0, tick as i32, &mut self.corpse_rng, false, false, -1,
                    );
                    if let Some(c) = cmd { self.corpse_cmds.push(c); }
                    let hp = Vec3::new(mres.position[0], mres.position[1], mres.position[2]);
                    self.emit_unit_audio(i, if is_sword { "sword_impact_character" } else { "melee_hit" }, hp, 0.85);
                }
            }
        }
    }

    fn foot_surface_material(&self, pos: Vec3) -> String {
        let origin = pos + Vec3::UP * 0.25;
        if let Some(hit) = self.world.raycast(origin, Vec3::new(0.0, 0.0, -1.0), 0.75) {
            if let Some(tri) = self.world.tris.get(hit.tri_idx as usize) {
                let gmat = self.sandbox.impact_materials.resolve_surface_material(
                    &self.sandbox.impact_map,
                    tri.instance,
                    tri.material_id,
                    [pos.x, pos.y, pos.z],
                );
                return self.sandbox.impact_materials.resolve_footstep_material(gmat).to_string();
            }
        }
        "default_material".to_string()
    }

    fn nearest_lift_audio_key(&self, pos: Vec3) -> String {
        let mut best_id: Option<&str> = None;
        let mut best_d2 = 6.5f32 * 6.5;
        for lift in &self.meta.lifts {
            let d = pos - lift.position;
            let d2 = d.dot(d);
            if d2 < best_d2 {
                best_d2 = d2;
                best_id = Some(lift.id.as_str());
            }
        }
        if let Some(id) = best_id {
            format!("lift_activate/{id}")
        } else {
            "mancannon".to_string()
        }
    }

    fn handle_unit_death(
        &mut self,
        victim: usize,
        attacker: Option<usize>,
        weapon_opt: Option<String>,
        medal_opt: Option<String>,
        headshot: bool,
        tick: u32,
    ) {
        self.interrupt_throw(victim);
        self.leave_seat(victim);
        if victim == self.local {
            let unit = &self.units[self.local];
            let eye = unit.body.prev_pos + Vec3::UP * unit.body.eye_height(&self.sandbox.biped);
            self.dead_camera = Some(DeadCamera::set_target(tick, eye, unit,
                attacker.and_then(|id| self.units.get(id)),
                unit.body.pos.z < self.meta.kill_drop_top_z,self.human_input));
        }
        // A dead body has no more live biped samples. Leaving the old pair
        // here repeats the final movement on every display clock wrap.
        let body = &mut self.units[victim].body;
        body.prev_pos = body.pos;
        body.prev_yaw = body.yaw;
        body.prev_pitch = body.pitch;
        self.units[victim].recoil_kick = 0.0;
        self.units[victim].screen_shake = 0.0;
        self.units[victim].alive = false;
        if let Some(m)=&mut self.stock {m.deaths[victim]=attacker.filter(|&i|i<self.units.len()).map_or(-1,|i|i as i32);}
        // Original Slayer scoring and game_engine_notifications.cpp penalty bookkeeping.
        let variant = self.sandbox.swat.for_mode(self.mode);
        let variant_scored = variant.is_some();
        if let Some(v) = variant {
            let killer = attacker.filter(|&i| i < self.units.len());
            let suicide = killer == Some(victim);
            let victim_team = self.units[victim].team;
            let killer_team = killer.map_or(-1, |i| self.units[i].team);
            let betrayal = killer.is_some_and(|k| !suicide && self.units_are_allies(k, victim));
            let (eff_killer_team, eff_victim_team) = if betrayal {
                (0, 0)
            } else if v.teams_enabled() {
                (killer_team, victim_team)
            } else {
                (0, 1)
            };
            // game_statborg.cpp::record_player_kill updates the streak before
            // game_engine_notify_player_killed. A suicide or betrayal has no streak.
            let spree = if let Some(i) = killer.filter(|_| !suicide && !betrayal) {
                self.units[i].spree += 1;
                self.units[i].spree
            } else { 0 };
            let delta = (v.engine_type == 2).then(|| {
                let flags = self.stock.as_ref().map_or(0, |m| {
                    let mut input = crate::match_rounds::RoundInput {
                        round: m.frame.round, tick: tick as i32, ..Default::default()
                    };
                    for (i, u) in self.units.iter().enumerate() {
                        // The death handler has already marked this victim dead.
                        // Its unit is still attached when the source counts survivors.
                        input.players[i] = crate::match_rounds::PlayerSnapshot::active(
                            u.team, u.alive || i == victim, false, u.score,
                        ).with_kda(u.kills, u.deaths, u.assists);
                    }
                    let mut reporting = self.units[victim].vit.death_reporting;
                    if m.frame.melee_kills & (1 << victim) != 0 {
                        if let Some(i) = killer {
                            let weapon = &self.sandbox.weapons[self.units[i].primary.weapon_idx];
                            reporting[0] = weapon.reporting_type as u8;
                        }
                    }
                    m.rounds.kill_flags(&input, killer, victim, betrayal, reporting)
                });
                v.score_kill(killer.is_some(), suicide, betrayal, false, flags, spree)
            });
            let earliest_teammate_ticks = if v.respawn.inherit_respawn_time {
                self.units
                    .iter()
                    .enumerate()
                    .filter(|&(j, u)| j != victim && !u.alive && u.respawn_timer > 0.0 && self.units_are_allies(j, victim))
                    .map(|(_, u)| (u.respawn_timer * TICK_HZ).round() as i32)
                    .min()
                    .unwrap_or(0)
            } else {
                0
            };
            let (timer, penalty) = v.compute_respawn_ticks_with_team(
                eff_killer_team,
                eff_victim_team,
                suicide,
                self.units[victim].respawn_penalty_ticks,
                killer.map_or(0, |i| self.units[i].respawn_penalty_ticks),
                earliest_teammate_ticks,
                TICK_HZ as i32,
            );
            if let Some(d)=&delta { self.units[victim].score += d.victim_score; }
            if let Some(k) = killer {
                if let Some(d)=delta {self.units[k].score += d.killer_score;}
                self.units[k].respawn_penalty_ticks = penalty;
                if v.respawn.respawn_on_kills && !suicide && !betrayal && self.has_teams() {
                    let k_team = self.units[k].team;
                    for j in 0..self.units.len() {
                        if j != victim && !self.units[j].alive && self.units[j].team == k_team {
                            let eliminated = self.stock.as_ref().is_some_and(|m| m.rounds.last().player_eliminated(j));
                            if !eliminated {
                                self.units[j].respawn_timer = 0.0;
                            }
                        }
                    }
                }
            }
            self.units[victim].respawn_penalty_ticks = timer.next_penalty_ticks;
            self.units[victim].respawn_timer = timer.respawn_ticks as f32 / TICK_HZ;
        } else {
            self.units[victim].respawn_timer = self.sandbox.respawn_time_s;
        }
        self.units[victim].deaths += 1;
        self.script.death(victim,attacker,self.units[victim].vit.death_mod);
        let victim_prev_spree = self.units[victim].spree;
        self.units[victim].spree = 0;
        self.units[victim].multikill = 0;
        self.units[victim].zoom = ZoomState::unzoomed();
        self.units[victim].melee = MeleeState::default();
        self.units[victim].melee_remaining_ticks = 0;
        self.units[victim].fire_ticks = 0;
        self.units[victim].fire_total = 0;
        self.units[victim].dual_fire_ticks = 0;
        self.units[victim].dual_fire_total = 0;
        self.units[victim].action_kind = 0;
        self.units[victim].action_ticks = 0;
        self.units[victim].action_total = 0;
        self.units[victim].prev_grounded = true;
        self.units[victim].airborne_ticks = 0;
        // unit_died disables active camouflage over the authored fade.
        // Energy and status effects must not remain latched on the corpse.
        let vit = &mut self.units[victim].vit;
        vit.body = 0.;
        vit.shield = 0.;
        vit.shield_damage_flags |= crate::powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED;
        vit.shield_pop_pending = false;
        vit.unzoom_pending = false;
        vit.powerup_schedule.clear_on_death();
        vit.active_powerup = None;
        vit.powerup_remaining_ticks = 0;
        vit.camo.transition(false);
        vit.burning_ticks = 0;
        self.attached_needles.retain(|n| n.target_unit != victim);

        self.drop_death_inventory(victim);

        let death_key = if attacker.is_none() {
            "death_fall"
        } else if headshot {
            "death_headshot"
        } else {
            "death"
        };
        self.emit_unit_audio(victim, death_key, self.units[victim].body.pos, 0.85);

        let v_name = self.units[victim].name.clone();
        let w_name = weapon_opt.unwrap_or_else(|| "Guardians".to_string());

        let reporting = self.units[victim].vit.death_reporting;
        let is_assassination = reporting == [3, 2];
        let is_splatter = reporting[0] == 2 || reporting[1] == 3;
        let is_sticky = matches!(reporting[0], 27..=30) && reporting[1] == 2;
        let is_melee_kill = reporting[0] == 3 && reporting[1] != 2;
        let is_sniper_hs = headshot && (w_name == "Sniper Rifle" || w_name == "Beam Rifle");
        let mut valid_enemy_kill = false;

        if let Some(att) = attacker {
            if att == victim {
                // Suicide
                if !variant_scored { self.units[victim].score -= 1; }
                if victim == self.local {
                    self.audio_events.push(AudioEvent { source_id: None, key: "suicide".into(), pos: None, gain: 0.9 });
                }
                self.push_kill_feed(format!("{v_name} committed suicide"), v_name.clone(), v_name, w_name);
            } else if att < self.units.len() {
                let same_team = self.units_are_allies(att, victim);
                if same_team {
                    if !variant_scored { self.units[att].score -= 1; }
                    if att == self.local {
                        self.audio_events.push(AudioEvent { source_id: None, key: "betrayal".into(), pos: None, gain: 0.9 });
                    } else if victim == self.local {
                        self.audio_events.push(AudioEvent { source_id: None, key: "betrayed".into(), pos: None, gain: 0.9 });
                    }
                } else {
                    valid_enemy_kill = true;
                    self.units[att].kills += 1;
                    if !variant_scored {
                        self.units[att].score += 1;
                        self.units[att].spree += 1;
                    }
                    self.units[att].multikill = self.units[att].multikill.saturating_add(1);
                    self.units[att].multikill_timer = 4.0;

                    if att == self.local {
                        self.units[self.local].kill_marker_ticks = 10;
                        let mk = match self.units[self.local].multikill {
                            2 => Some(("double_kill", "DOUBLE KILL")),
                            3 => Some(("triple_kill", "TRIPLE KILL")),
                            4 => Some(("overkill", "OVERKILL")),
                            5 => Some(("killtacular", "KILLTACULAR")),
                            6 => Some(("killtrocity", "KILLTROCITY")),
                            7 => Some(("killimanjaro", "KILLIMANJARO")),
                            8 => Some(("killtastrophe", "KILLTASTROPHE")),
                            9 => Some(("killpocalypse", "KILLPOCALYPSE")),
                            k if k >= 10 => Some(("killionaire", "KILLIONAIRE")),
                            _ => None,
                        };
                        if let Some((key, label)) = mk {
                            self.push_medal(key, label);
                            self.audio_events.push(AudioEvent { source_id: None, key: key.into(), pos: None, gain: 0.9 });
                        }
                        let sp = match self.units[self.local].spree {
                            5 => Some(("killing_spree", "KILLING SPREE")),
                            10 => Some(("killing_frenzy", "KILLING FRENZY")),
                            15 => Some(("running_riot", "RUNNING RIOT")),
                            20 => Some(("rampage", "RAMPAGE")),
                            25 => Some(("untouchable", "UNTOUCHABLE")),
                            30 => Some(("invincible", "INVINCIBLE")),
                            _ => None,
                        };
                        if let Some((key, label)) = sp {
                            self.push_medal(key, label);
                            self.audio_events.push(AudioEvent { source_id: None, key: key.into(), pos: None, gain: 0.9 });
                        }
                        if victim_prev_spree >= 5 {
                            self.push_medal("killjoy", "KILLJOY");
                            self.audio_events.push(AudioEvent { source_id: None, key: "killjoy".into(), pos: None, gain: 0.9 });
                        }
                        if let Some(m) = medal_opt {
                            let mkey = m.to_lowercase().replace(' ', "_");
                            self.push_medal(&mkey, &m);
                            if mkey == "splatter" {
                                self.audio_events.push(AudioEvent { source_id: None, key: "splatter".into(), pos: None, gain: 0.9 });
                            }
                        }
                        if w_name == "Sniper Rifle" || w_name == "Beam Rifle" {
                            self.push_medal("sniper_kill", "SNIPER KILL");
                        }
                    }
                }
                let k_name = self.units[att].name.clone();
                let feed_wep = if is_melee_kill && w_name != "Energy Sword" && w_name != "Gravity Hammer" {
                    "Melee".to_string()
                } else {
                    w_name.clone()
                };
                self.push_kill_feed(
                    format!("{k_name} [{feed_wep}] {v_name}"),
                    k_name,
                    v_name,
                    feed_wep,
                );
                if let Some(last) = self.kill_feed.last_mut() {
                    last.assassination = is_assassination;
                    last.splatter = is_splatter;
                    last.sticky = is_sticky;
                    last.sniper_headshot = is_sniper_hs;
                }
            }
        } else {
            let text = if is_splatter {
                format!("{v_name} was splattered by the Guardians")
            } else {
                format!("{v_name} fell to their death")
            };
            self.push_kill_feed(text, "Guardians".to_string(), v_name, w_name);
            if is_splatter {
                if let Some(last) = self.kill_feed.last_mut() {
                    last.splatter = true;
                }
            }
        }

        // Assists for other enemy damagers within 6s (180 ticks) and vehicle-driver wheelman assists.
        let damagers = std::mem::take(&mut self.units[victim].recent_damagers);
        if valid_enemy_kill {
            let mut awarded: u32 = 0;
            for (dam_id, d_tick) in damagers {
                if Some(dam_id) != attacker
                    && dam_id != victim
                    && tick.saturating_sub(d_tick) <= 180
                    && dam_id < self.units.len()
                    && !self.units_are_allies(dam_id, victim)
                {
                    awarded |= 1u32.checked_shl(dam_id as u32).unwrap_or(0);
                    self.units[dam_id].assists += 1;
                    if let Some(v) = self.sandbox.swat.for_mode(self.mode) {
                        if v.engine_type==2 {self.units[dam_id].score += v.score_assist();}
                    }
                }
            }
            if let Some(att) = attacker {
                if let Some((vi, _)) = self.seat_of(att) {
                    let class = self.vehicles[vi].class;
                    if let Some(drv) = self.vehicles[vi].occupants.iter().zip(&self.vehicle_defs[class].seats)
                        .find_map(|(p, s)| if s.driver { *p } else { None })
                    {
                        if drv != att
                            && drv != victim
                            && drv < self.units.len()
                            && !self.units_are_allies(drv, victim)
                            && (awarded & 1u32.checked_shl(drv as u32).unwrap_or(0)) == 0
                        {
                            self.units[drv].assists += 1;
                            if let Some(v) = self.sandbox.swat.for_mode(self.mode) {
                                if v.engine_type==2 {self.units[drv].score += v.score_assist();}
                            }
                        }
                    }
                }
            }
        }

        // Check lead change for local player.
        let top_score = self.units.iter().map(|u| u.score).max().unwrap_or(0);
        let local_score = self.units[self.local].score;
        let is_strict_leader = local_score > 0
            && local_score == top_score
            && self.units.iter().filter(|u| u.score == top_score).count() == 1;
        if is_strict_leader && !self.prev_leader_was_local {
            self.audio_events.push(AudioEvent { source_id:None,
                key: "gained_the_lead".to_string(),
                pos: None,
                gain: 0.85,
            });
        }
        self.prev_leader_was_local = is_strict_leader;
    }

    pub(crate) fn push_kill_feed(&mut self, text: String, killer: String, victim: String, weapon: String) {
        self.kill_feed.push(KillFeedEntry {
            context: None,
            text,
            killer,
            victim,
            weapon,
            assassination: false,
            splatter: false,
            sticky: false,
            sniper_headshot: false,
        });
        if self.kill_feed.len() > 6 {
            self.kill_feed.remove(0);
        }
    }

    pub(crate) fn push_medal(&mut self, id: &str, label: &str) {
        self.medals.push(MedalEntry {
            id: id.to_string(),
            label: label.to_string(),
            ttl: 4.0,
        });
        if self.medals.len() > 6 {
            self.medals.remove(0);
        }
    }

    fn step_pickups(&mut self) {
        // c_candy_spawner::respawn_timer_update retires the spawner when
        // the resolved rate is zero. Only nonzero rates start a countdown.
        for p in &mut self.pickups {
            if self.stock.as_ref().is_some_and(|m|m.item_at(p.handle).is_some()){continue;}
            if p.active && p.pos.z < self.meta.kill_drop_top_z {
                p.deactivate(self.sim_tick);
            }
            if p.change_tick.is_some_and(|time|self.sim_tick >= time) {
                p.change_tick=None;
                if p.is_dropped {
                    p.active=false;
                } else {
                    p.active=true;
                    p.pos=p.home;
                    p.handle=self.next_pickup;
                    self.next_pickup+=1;
                }
            }
        }
        self.pickups.retain(|p| !(p.is_dropped && !p.active));

        // Walk-over auto-pickup via players.cpp::player_examine_nearby_objects / player_handle_nearby_item.
        for ui in 0..self.units.len() {
            if !self.units[ui].alive || self.units[ui].ride.is_some() {
                continue;
            }
            let upos = self.units[ui].body.pos;
            for action in self.pickup_examine_nearby(ui) {
                match action {
                    crate::pickup_target::AutoPickupAction::Powerup { pickup_idx, equip_idx } => {
                        let edef = &self.sandbox.equipment[equip_idx];
                        self.units[ui].vit.pickup_powerup(edef.powerup_flavor, self.sim_tick);
                        let cue = edef.pickup_cue.clone();
                        self.consume_pickup(pickup_idx);
                        self.emit_unit_audio(ui, &cue, upos, 0.75);
                    }
                    crate::pickup_target::AutoPickupAction::Equipment { pickup_idx, equip_idx } => {
                        self.units[ui].equipment = Some(equip_idx);
                        self.consume_pickup(pickup_idx);
                        self.emit_unit_audio(ui, "equipment_pickup", upos, 0.65);
                    }
                    crate::pickup_target::AutoPickupAction::Grenade { pickup_idx, grenade_idx } => {
                        let max_g = self.sandbox.grenades[grenade_idx].max_count.max(2);
                        self.units[ui].grenades[grenade_idx] =
                            (self.units[ui].grenades[grenade_idx] + 1).min(max_g);
                        self.consume_pickup(pickup_idx);
                        let key = format!("grenade_pickup/{grenade_idx}");
                        self.emit_unit_audio(ui, &key, upos, 0.65);
                    }
                    crate::pickup_target::AutoPickupAction::Ammo {
                        pickup_idx,
                        slot,
                        rounds_picked_up,
                        new_ground_mag,
                        new_ground_reserve,
                        delete_ground,
                    } => {
                        if self.units[ui].vit.resolved.is_some_and(|r| !r.weapon_pickup_allowed()) { continue; }
                        match slot {
                            crate::pickup_target::InventorySlot::Primary => {
                                self.units[ui].primary.reserve += rounds_picked_up;
                            }
                            crate::pickup_target::InventorySlot::Dual => {
                                if let Some(ref mut w) = self.units[ui].dual {
                                    w.reserve += rounds_picked_up;
                                }
                            }
                            crate::pickup_target::InventorySlot::Secondary => {
                                if let Some(ref mut w) = self.units[ui].secondary {
                                    w.reserve += rounds_picked_up;
                                }
                            }
                            crate::pickup_target::InventorySlot::Stowed => {
                                if let Some(ref mut w) = self.units[ui].stowed {
                                    w.reserve += rounds_picked_up;
                                }
                            }
                        }
                        self.pickups[pickup_idx].mag_loaded = Some(new_ground_mag);
                        self.pickups[pickup_idx].reserve = Some(new_ground_reserve);
                        if delete_ground {
                            self.consume_pickup(pickup_idx);
                        }
                        self.emit_unit_audio(ui, "weapon_pickup", upos, 0.6);
                    }
                    crate::pickup_target::AutoPickupAction::Weapon { .. } => {}
                }
            }
        }
    }

    fn consume_pickup(&mut self, pi: usize) {
        self.pickups[pi].deactivate(self.sim_tick);
    }

    fn try_interactive_pickup(&mut self, ui: usize, want_dual: bool) -> bool {
        let upos = self.units[ui].body.pos;
        let ctx = self.pickup_action_context(ui);
        let pi = if let Some((pi, _)) = ctx.weapon_pickup(want_dual) {
            pi
        } else if !want_dual {
            let Some(pi) = ctx.equipment_pickup() else {
                return false;
            };
            pi
        } else {
            return false;
        };
        if let Some(m)=&mut self.stock {
            if let Some(slot)=m.item_index(self.pickups[pi].handle) {
                m.requested[ui]=slot as i32;
                return false;
            }
        }
        match self.pickups[pi].kind {
            PickupKind::Weapon(wi) => self.swap_ground_weapon(ui,pi,wi,want_dual,ctx.interaction_type),
            PickupKind::Equipment(ei) => {
                let edef = &self.sandbox.equipment[ei];
                if !edef.is_powerup {
                    self.units[ui].equipment = Some(ei);
                    self.suppress_interaction(ui);
                    self.consume_pickup(pi);
                    self.emit_unit_audio(ui, "weapon_pickup", upos, 0.7);
                }
                false
            }
            _ => false,
        }
    }

    pub(crate) fn drop_dual_weapon(&mut self, ui: usize) {
        if let Some(weapon) = self.units[ui].dual.take() {
            self.toss_weapon(ui, weapon, true);
        }
    }

    // Source selection already applied the depletion and linked-ammo rules for
    // motor and death commands. Raw discards from other actions need that check.
    pub(crate) fn toss_weapon(&mut self, ui: usize, weapon: WeaponInstance, left: bool) {
        use crate::ammo_traits as ammo;
        let def = &self.sandbox.weapons[weapon.weapon_idx];
        let spec = ammo::WeaponAmmoSpec::from_weapon_def(def);
        let st = ammo::WeaponAmmoState::from_instance(&weapon, def, weapon.infinite_ammo);
        let req = if left { ammo::DROP_TYPE_DROP_DUAL } else { ammo::DROP_TYPE_DROP };
        let drop_type = ammo::drop_weapon_action(&spec, &st, req);
        self.release_item(ui, PickupKind::Weapon(weapon.weapon_idx), Some(&weapon), drop_type);
    }

    // units.cpp::unit_drop_item. The host resolves the marker against the
    // animated skeleton when it first inserts this pickup into Havok.
    fn release_item(&mut self, ui: usize, kind: PickupKind, weapon: Option<&WeaponInstance>, drop_type: i32) {
        use crate::pickup_swap as original;
        if drop_type == original::DROP_TYPE_DELETE {
            return;
        }
        let scenario_source = weapon.is_some_and(|w| w.scenario_source);
        let (id, mesh_idx, lifetime) = match kind {
            PickupKind::Weapon(idx) => {
                let def = &self.sandbox.weapons[idx];
                // The multiplayer weapon tracker owns the original object.
                // Signal release without creating a second ball, flag or bomb.
                if def.multiplayer_type != 0 {
                    if let Some(m) = &mut self.stock { m.released |= 1 << ui; }
                    return;
                }
                let seconds = scenario_source.then_some(def.abandonment_seconds);
                (def.id.clone(), def.mesh_idx, seconds)
            }
            PickupKind::Equipment(idx) => {
                let def = &self.sandbox.equipment[idx];
                (def.id.clone(), def.pickup_mesh_idx, None)
            }
            PickupKind::Grenade(idx) => {
                let def = &self.sandbox.grenades[idx];
                (def.id.clone(), def.mesh_idx, None)
            }
        };
        let ticks = lifetime.map_or_else(
            || original::loose_ticks(TICK_HZ as i32),
            |seconds| seconds * TICK_HZ as u32,
        );
        let body = &self.units[ui].body;
        let pos = body.eye_pos(&self.sandbox.biped);
        let seed = if drop_type == original::DROP_TYPE_DROP { self.rng.next_u32() } else { 0 };
        let (velocity, marker) = crate::source::toss_item(drop_type, body.forward_dir(), body.vel, seed);
        self.pickups.push(WorldPickup {
            handle: self.next_pickup,
            home: pos,
            release_velocity: velocity,
            // Signed owner+1 is the established H3RF field. Bit 8 on a
            // positive owner selects drop_right instead of the default drop.
            release_hand: match marker {
                464 => -(ui as i32 + 1),
                583 => (ui as i32 + 1) | 0x100,
                _ => ui as i32 + 1,
            },
            id,
            kind,
            pos,
            rot: Vec3::new(body.yaw, body.pitch, 0.0),
            scale: 1.0,
            mesh_idx,
            active: true,
            respawn_ticks: 0,
            change_tick: Some(self.sim_tick.saturating_add(ticks)),
            is_dropped: true,
            scenario_source,
            mag_loaded: weapon.map(|w| w.mag_loaded),
            reserve: weapon.map(|w| w.reserve),
            age: weapon.map(|w| w.age),
        });
        self.next_pickup += 1;
    }

    fn step_respawns(&mut self) {
        for i in 0..self.units.len() {
            if self.units[i].alive || self.script.eliminated(i) || self.stock.as_ref().is_some_and(|m|m.rounds.last().player_eliminated(i)) {
                continue;
            }
            let ticks = (self.units[i].respawn_timer * TICK_HZ).round() as i32;
            if i == self.local {
                if let Some(cue)=crate::source::respawn_cue(ticks) {
                    self.audio_events.push(AudioEvent { source_id:None, key:cue.into(), pos:None, gain:1. });
                }
            }
            self.units[i].respawn_timer = (ticks-1).max(0) as f32 * DT;
            if self.units[i].respawn_timer <= 0.0 {
                if i == self.local { self.dead_camera = None; }
                let (sp_pos,sp_yaw)=self.stock_spawn(i,false).unwrap_or_else(||{
                    let idx=self.pick_respawn_index(i);
                    let sp=&self.meta.spawns[idx];
                    (sp.position,self.safe_spawn_yaw(sp.position,sp.yaw))
                });

                let (primary, secondary, grenades, equipment) = self.starting_loadout(i, false);
                if let Some(m)=&mut self.stock {m.spawned |= 1<<i;}
                let traits=self.traits_for_player(i);
                let leader = self.slayer_leader(i);
                let u = &mut self.units[i];
                u.body = BipedBody::new(sp_pos, sp_yaw);
                u.vit = Vitality::spawn_ranked(&self.sandbox.biped, &traits, false, self.sim_tick, leader);
                let inf = u.vit.resolved.is_some_and(|r| r.infinite_ammo());
                let mut primary = primary;
                primary.infinite_ammo = inf;
                let mut secondary = secondary;
                if let Some(ref mut sec) = secondary { sec.infinite_ammo = inf; }
                u.primary = primary;
                u.secondary = secondary;
                u.stowed = None;
                u.dual = None;
                u.grenades = grenades;
                u.active_grenade = 0;
                u.grenade_recharge_ticks = 0;
                u.equipment = equipment;
                u.zoom = ZoomState::unzoomed();
                u.melee = MeleeState::default();
                u.melee_remaining_ticks = 0;
                u.clear_weapon_motor();
                u.throw = None;
                u.fire_ticks = 0;
                u.fire_total = 0;
                u.dual_fire_ticks = 0;
                u.dual_fire_total = 0;
                u.prev_grounded = true;
                u.airborne_ticks = 0;
                u.trigger_action(1, ready_ticks_for_weapon(&self.sandbox.weapons[u.primary.weapon_idx]));
                u.alive = true;
                u.spawn_seq = u.spawn_seq.wrapping_add(1);
            u.spawn_tick=self.sim_tick as i32;
            u.last_fired_tick=0;
            if i == self.local {self.tracker.sensor.reset_sensor();}
                u.respawn_timer = 0.0;
                u.damage_flash = 0.0;
                u.flare_alpha = 0.0;
                u.recent_damagers.clear();
                if let Some(ref mut brain) = self.brains[i] {
                    brain.on_respawn(sp_pos);
                } else if i == self.local {
                    self.human_input.yaw = sp_yaw;
                    self.human_input.pitch = 0.0;
                }
            }
        }
    }

    fn pick_respawn_index(&mut self, unit_idx: usize) -> usize {
        let my_team = self.units[unit_idx].team;
        let mut best: Option<(usize, f32)> = None;
        for (si, sp) in self.meta.spawns.iter().enumerate() {
            if sp.position.z <= self.meta.kill_drop_top_z + 0.5 {
                continue;
            }
            let occupied = self.units.iter().enumerate().any(|(ui, u)| {
                ui != unit_idx && u.alive && sp.position.dist(u.body.pos) < 1.2
            });
            if occupied {
                continue;
            }
            let floor_ok = self
                .world
                .ground_height_below(sp.position + Vec3::new(0.0, 0.0, 0.2), 1.0)
                .is_some_and(|(gz, n)| gz > self.meta.kill_drop_top_z + 0.5 && n.z > 0.5);
            if !floor_ok {
                continue;
            }
            let mut score = self.rng.range_f32(0.0, 2.5);
            let mut min_enemy_d = f32::INFINITY;
            for (ui, u) in self.units.iter().enumerate() {
                if ui == unit_idx || !u.alive {
                    continue;
                }
                let d = sp.position.dist(u.body.pos);
                let enemy = my_team < 0 || u.team != my_team;
                if enemy {
                    min_enemy_d = min_enemy_d.min(d);
                    if d < 3.0 {
                        score -= 40.0;
                    } else if d < 6.5 {
                        score -= 12.0;
                    }
                    if self.world.has_los(
                        u.body.eye_pos(&self.sandbox.biped),
                        sp.position + Vec3::new(0.0, 0.0, 0.55),
                    ) {
                        score -= 18.0;
                    }
                } else if d < 6.0 {
                    score += 3.0;
                }
            }
            if min_enemy_d.is_finite() {
                score += min_enemy_d.min(18.0) * 0.8;
            }
            if best.map_or(true, |(_, bs)| score > bs) {
                best = Some((si, score));
            }
        }
        best.map_or(0, |(idx, _)| idx)
    }

    fn update_player_prompts_and_reticle(&mut self) {
        self.pickup_prompt = None;
        self.dual_prompt = None;
        self.red_reticle = false;
        self.headshot_reticle = false;
        self.friendly_reticle = false;
        self.plasma_lock = false;
        if !self.units[self.local].alive {
            return;
        }
        if let Some((vi,si))=self.seat_of(self.local) {
            let d=&self.vehicle_defs[self.vehicles[vi].class];
            let seat_flags=d.seats.get(si).map_or(0,|s|s.flags);
            let has_detach_str=d.detach.as_ref().is_some_and(|dt|!dt.prompt_id.is_empty());
            let detach_prompt=crate::seat_detach::evaluate_prompt(&crate::seat_detach::PromptInput{
                has_parent_seat:1,
                seat_flags,
                grenade_count:0,
                has_grenade_marker:0,
                boarding_grenade_marker:0,
                boarding_grenade_string:0,
                boarding_melee_string:0,
                detach_weapon_string:i32::from(has_detach_str),
            }).posted!=0;
            self.pickup_prompt=match self.units[self.local].transit {
                Some(t) if t.action==12 => Some("[E] Exit   [F] Strike   [G] Plant".into()),
                Some(_)=>None,
                None=>Some(format!("[E] Exit {}{}{}",d.id.replace('_'," "),
                    if detach_prompt { format!("   [Q] Detach {}",d.id.replace('_'," ")) } else { String::new() },
                    if d.seats.iter().filter(|s|s.player_valid()).count()>1 {"   [Tab] Change seat"} else {""}))
            };
            self.dual_prompt=None;
        } else {
            let prompts = self.pickup_prompts(self.local);
            self.pickup_prompt = prompts.primary;
            self.dual_prompt = prompts.dual;
        }
        // Red reticle check.
        let eye = self.units[self.local].body.eye_pos(&self.sandbox.biped);
        let fwd = self.units[self.local].body.forward_dir();
        let wdef = &self.sandbox.weapons[self.units[self.local].primary.weapon_idx];
        if wdef.is_sword && self.units[self.local].ride.is_none() {
            // Use the same eligibility and visibility as the actual dash.
            // A distant crosshair overlap alone cannot signal a lunge.
            let u=&self.units[self.local];
            self.red_reticle = u.primary.has_ammo(wdef)
                && u.melee.cooldown_ticks == 0
                && u.melee_remaining_ticks == 0
                && self.lunge_target(self.local,&self.make_snapshots(),true).is_some();
            return;
        }
        let flags = self.view_reticle(eye,fwd,&[]);
        self.red_reticle=flags&1!=0;
        self.friendly_reticle=flags&2!=0;
        self.headshot_reticle=flags&4!=0;
        self.plasma_lock=flags&8!=0;
    }

    fn check_match_end(&mut self) {
        if self.match_over {
            return;
        }
        let time_up = self.time_limit_s > 0. && self.match_time_s >= self.time_limit_s;
        let (top_score, winner) = if self.has_teams() {
            let red: i32 = self.units.iter().filter(|u| u.team == 0).map(|u| u.score).sum();
            let blue: i32 = self.units.iter().filter(|u| u.team == 1).map(|u| u.score).sum();
            if red >= blue {
                (red, "Red Team".to_string())
            } else {
                (blue, "Blue Team".to_string())
            }
        } else {
            self.units
                .iter()
                .max_by_key(|u| u.score)
                .map_or((0, String::new()), |u| (u.score, u.name.clone()))
        };

        if (self.score_to_win > 0 && top_score >= self.score_to_win) || time_up {
            self.finish_match(winner);
        }
    }

    pub(crate) fn finish_match(&mut self, winner: String) {
        self.match_over = true;
        self.winner_name = winner;
        if !self.game_over_announced {
            self.game_over_announced = true;
            self.audio_events.push(AudioEvent { source_id:None,
                key: "game_over".to_string(),
                pos: None,
                gain: 0.95,
            });
        }
    }

    fn emit_unit_audio(&mut self, unit_idx: usize, key: &str, pos: Vec3, gain: f32) {
        self.emit_hand_audio(unit_idx,false,key,pos,gain);
    }

    fn emit_hand_audio(&mut self,unit_idx:usize,left:bool,key:&str,pos:Vec3,gain:f32) {
        if unit_idx == self.local && self.online.as_mut().and_then(|net| net.prediction.as_mut())
            .is_some_and(|p| p.confirmed(self.sim_tick,(unit_idx as u32)*2+left as u32,key)) {
            return;
        }
        self.audio_events.push(AudioEvent {
            source_id:Some((unit_idx as u32)*2+left as u32),
            key: key.to_string(),
            pos: if unit_idx == self.local {
                None
            } else {
                Some([pos.x, pos.y, pos.z])
            },
            gain,
        });
    }

    fn make_snapshots(&self) -> Vec<UnitSnapshot> {
        self.units
            .iter()
            .map(|u| {
                let h = u.body.height(&self.sandbox.biped);
                UnitSnapshot {
                    id: u.id,
                    team: u.team,
                    pos: u.body.pos,
                    vel: u.body.vel,
                    yaw: u.body.yaw,
                    radius: self.sandbox.biped.radius,
                    height: h,
                    head_z: u.body.pos.z + h - 0.18,
                    alive: u.alive,
                    has_shields: u.vit.shield > 0.0,
                    enemies: self.stock.as_ref().map_or(-1, |m| m.frame.players[u.id].enemies),
                }
            })
            .collect()
    }

    /// The render packet follows the display clock. Physics must always use
    /// the end of the last simulation tick, including on catch-up frames.
    pub(crate) fn unit_row(&self, u: &Unit, alpha: f32) -> [f32; UNIT_STRIDE] {
        let display = DisplaySample::sample(u, alpha);
        let p = u.body.prev_pos.lerp(u.body.pos, alpha);
        let uyaw = u.body.prev_yaw + wrap_angle(u.body.yaw - u.body.prev_yaw) * alpha;
        let upitch = u.body.prev_pitch + (u.body.pitch - u.body.prev_pitch) * alpha;
        let wdef = &self.sandbox.weapons[u.primary.weapon_idx];
        // Negative primary mesh encodes a vehicle handle. Its paired
        // secondary slot carries the seat, leaving the frame stride stable.
        let (wmesh,dmesh) = if let Some(ride)=u.ride {
            (-(ride.handle as f32),-1.-ride.seat as f32)
        } else {
            (f32::from(wdef.mesh_idx), u.dual.as_ref()
                .map_or(-1.0, |d| f32::from(self.sandbox.weapons[d.weapon_idx].mesh_idx)))
        };
        let camo_strength = u.vit.camo.render_fraction();
        let os_span = (u.vit.resolved.map_or(3.0, |r| r.max_shield_vitality) - 1.0).max(1.0);
        let os_frac = ((u.vit.shield - 1.0) / os_span).clamp(0.0, 1.0);
        let armor_color = u.vit.resolved
            .map(|r| r.forced_change_color)
            .filter(|&c| (2..=13).contains(&c))
            .map_or(u.armor_color, |c| c - 2);
        let melee_prog = if u.melee.swing_ticks > 0 && u.melee.swing_total > 0 {
            (1.0 - (f32::from(u.melee.swing_ticks) / f32::from(u.melee.swing_total)))
                .max(1.0 / f32::from(u.melee.swing_total))
        } else {
            0.0
        };
        let wclass = f32::from(weapon_stance_class(&wdef.id, u.dual.is_some()));
        [
            p.x,
            p.y,
            p.z,
            uyaw,
            upitch,
            display.crouch,
            u.team as f32,
            f32::from(armor_color),
            if u.alive { 1.0 } else { 0.0 },
            wmesh,
            dmesh,
            u.vit.shield.clamp(0.0, 1.0),
            os_frac,
            camo_strength,
            u.vit.shield_flash,
            melee_prog,
            if u.id == self.local { 1.0 } else { 0.0 },
            u.primary.mag_loaded as f32,
            display.walk,
            (f32::from(u.vit.burning_ticks) / 90.0).clamp(0.0, 1.0),
            f32::from(u8::from(u.body.grounded)),
            display.velocity.x,
            display.velocity.y,
            display.velocity.z,
            wclass,
            f32::from((u.fire_seq % 65536) as u16),
            f32::from((u.dual_fire_seq % 65536) as u16),
            display.reload,
            if u.ride.is_some() {f32::from(wdef.mesh_idx)}
            else {f32::from(if u.action_ticks > 0 { u.action_kind } else { 0 })},
            display.action,
        ]
    }

    pub fn pack_render_frame(&mut self) {
        let alpha = crate::source::display_fraction(self.clock.remainder());
        let confirmed = &self.units[self.local];
        let prediction = self.guest_view();
        let local_alpha = prediction.map_or(alpha, |p|p.alpha());
        let u0 = prediction.and_then(|p|p.unit.as_ref()).unwrap_or(confirmed);
        let sample = DisplaySample::sample(u0,local_alpha);
        let p0_interp = u0.body.prev_pos.lerp(u0.body.pos, local_alpha);
        let b = &self.sandbox.biped;
        let eye_z = b.standing_eye + (b.crouching_eye - b.standing_eye)*sample.crouch;
        let mut yaw0 = if u0.alive {
            wrap_angle(self.human_input.yaw)
        } else {
            u0.body.yaw
        };
        let mut pitch0 = if u0.alive {
            self.human_input.pitch.clamp(-1.55, 1.55)
        } else {
            -0.35
        };

        if u0.alive && u0.ride.is_some() {
            (yaw0,pitch0)=self.display_player_look(alpha,yaw0,pitch0);
        }
        let wdef0 = &self.sandbox.weapons[u0.primary.weapon_idx];
        let is_third_person = !u0.alive || wdef0.third_person || u0.ride.is_some();
        let eye_pos = if u0.alive {
            p0_interp + Vec3::new(0.0, 0.0, eye_z)
        } else {
            p0_interp + Vec3::new(0.0, 0.0, 0.65)
        };
        let cam_pos = if let Some(cam) = self.dead_camera.as_ref().filter(|_| !u0.alive) {
            let result = cam.update(self.sim_tick,alpha,&self.units,&self.sandbox.camera,&self.world);
            yaw0 = result.1;
            pitch0 = result.2;
            result.0
        } else {
            // The game director publishes the final third-person result
            // after the last physics substep, even on maps with no vehicles.
            eye_pos
        };
        // The observer applies the whole zoom, including the first tap, once.
        let fov = b.fov_rad;
        let reload_frac = sample.reload;
        let melee_frac = if u0.melee.swing_ticks > 0 && u0.melee.swing_total > 0 {
            1.0 - (f32::from(u0.melee.swing_ticks) / f32::from(u0.melee.swing_total))
        } else {
            0.0
        };
        let third_person = if is_third_person { 1.0 } else { 0.0 };

        let mut camera=[0.;crate::frame::CAMERA_STRIDE];
        camera[..20].copy_from_slice(&[
            cam_pos.x,
            cam_pos.y,
            cam_pos.z,
            yaw0,
            pitch0,
            fov,
            f32::from(u0.zoom.level),
            third_person,
            sample.recoil,
            sample.shake,
            confirmed.flare_alpha,
            confirmed.damage_flash,
            confirmed.vit.shield_flash,
            sample.crouch,
            sample.walk,
            (sample.velocity.xy_len() / b.run_forward).clamp(0.0, 1.0),
            f32::from(wdef0.mesh_idx),
            u0.dual
                .as_ref()
                .map_or(-1.0, |d| f32::from(self.sandbox.weapons[d.weapon_idx].mesh_idx)),
            reload_frac,
            melee_frac,
        ]);
        camera[20..30].copy_from_slice(&prediction.map_or(&self.first_person,|p|&p.motion).sample(prediction.map_or(self.sim_tick,|p|p.poses),local_alpha));
        // first_person_camera.cpp feeds the chosen crosshair location into
        // observer_result_compute_parameters. Reclaimer's centered_crosshair
        // preference zeroes that offset for both render passes and the HUD.
        let offset = if is_third_person || self.centered_crosshair { 0. } else { self.sandbox.crosshair_y };
        camera[30..].copy_from_slice(&crate::source::projection(fov,offset));

        let units_rows: Vec<_> = self.units.iter().map(|u| if u.id==self.local { self.unit_row(u0,local_alpha) } else { self.unit_row(u, alpha) }).collect();

        let local_ctx = self.pickup_action_context(self.local);
        let mut pickup_rows = Vec::new();
        for (pi, p) in self.pickups.iter().enumerate() {
            if !p.active {
                continue;
            }
            let highlight = match p.kind {
                PickupKind::Equipment(ei) if self.sandbox.equipment[ei].is_powerup => 1.0,
                _ => if local_ctx.highlights_pickup(pi) { 1.0 } else { 0.0 },
            };
            // items/weapons.cpp, weapon_compute_function_value(turned_on).
            // Loose blades have no equip timer. A spent blade keeps its hilt
            // when tossed. Use -1 in its unused magazine slot for this state.
            let display = match p.kind {
                PickupKind::Weapon(w) => {
                    let def = &self.sandbox.weapons[w];
                    if def.is_sword && p.age.is_some_and(|age| age >= 1.0) {
                        -1
                    } else {
                        p.mag_loaded.unwrap_or_else(|| def.magazines.first().map_or(0, |m| m.loaded_max))
                    }
                }
                _ => 0,
            };
            pickup_rows.push([
                p.pos.x,
                p.pos.y,
                p.pos.z,
                p.rot.x,
                p.rot.y,
                p.rot.z,
                f32::from(p.mesh_idx),
                p.scale,
                display as f32,
                highlight,
                if self.stock.as_ref().and_then(|m|m.item_at(p.handle)).is_some_and(|it|it.state!=3) {
                    -(p.handle as f32)
                } else {p.handle as f32},
                p.release_velocity.x,
                p.release_velocity.y,
                p.release_velocity.z,
                p.release_hand as f32,
            ]);
        }

        let mut proj_rows = Vec::with_capacity(self.projectiles.len());
        for (p, alpha) in self.display_projectiles(alpha) {
            if !p.alive {
                continue;
            }
            let pdef = &self.sandbox.projectiles[p.def_idx];
            let pos = p.prev_pos.lerp(p.pos, alpha);
            // H3RF projectile[13] indexes the same sorted .projectile table as
            // CompiledSandbox::compile. Preserve identity through to the object's
            // effect attachments: similar tints can have very different trails.
            let (rad, mesh) = if let Some(gi) = p.grenade_idx {
                (0.12, f32::from(self.sandbox.grenades[gi].mesh_idx))
            } else {
                (pdef.trail_radius.unwrap_or(pdef.collision_radius), pdef.mesh.map_or(-1.0, f32::from))
            };
            proj_rows.push([
                pos.x,
                pos.y,
                pos.z,
                p.prev_pos.x,
                p.prev_pos.y,
                p.prev_pos.z,
                p.vel.x,
                p.vel.y,
                p.vel.z,
                pdef.color_rgb[0],
                pdef.color_rgb[1],
                pdef.color_rgb[2],
                rad,
                p.def_idx as f32,
                mesh,
                if p.age <= DT { f32::from(p.emitter) } else { 0.0 },
                (p.age - (1.0 - alpha) * DT).max(0.0),
            ]);
        }

        for needle in &self.attached_needles {
            let Some(unit) = units_rows.get(needle.target_unit) else {continue};
            let def=&self.sandbox.projectiles[needle.proj_def_idx];
            let Some(mesh)=def.mesh else {continue};
            let p=Vec3::new(unit[0],unit[1],unit[2]) + AttachedNeedle::rotate(needle.local_hit,unit[3]);
            let d=AttachedNeedle::rotate(needle.local_dir,unit[3]);
            let [r,g,b]=def.color_rgb;
            proj_rows.push([p.x,p.y,p.z,p.x,p.y,p.z,d.x,d.y,d.z,r,g,b,0.,needle.proj_def_idx as f32,f32::from(mesh),0.,-1.]);
        }

        let mut equip_rows = Vec::with_capacity(self.equipments.len());
        for eq in &self.equipments {
            if !eq.alive {
                continue;
            }
            let edef = &self.sandbox.equipment[eq.equip_idx];
            let kind = equipment_kind_code(&edef.id);
            let yaw = eq.forward.y.atan2(eq.forward.x);
            let active = if eq.grounded || eq.age >= eq.arm_time {
                1.0
            } else {
                0.0
            };
            equip_rows.push([
                eq.pos.x,
                eq.pos.y,
                eq.pos.z,
                yaw,
                kind as f32,
                edef.radius,
                (eq.duration - eq.age).max(0.0),
                f32::from(edef.mesh_idx),
                active,
                eq.id as f32,
            ]);
        }

        let mut vfx_rows = Vec::with_capacity(self.vfx.len());
        let world_fx = self.vfx.iter()
            .filter(|v| prediction.is_none() || !network_prediction::local_weapon_fx(v, self.local))
            .map(|v| (v, alpha));
        let owner_fx = prediction.into_iter()
            .flat_map(|p| p.effects.iter().map(move |v| (v, local_alpha)));
        for (v, alpha) in world_fx.chain(owner_fx) {
            let age_frac = if v.max_ttl > 0.0 {
                (1.0 - (v.ttl - alpha * DT) / v.max_ttl).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let (kind, emitter) = match v.kind {
                VfxKind::Tracer(e) => (0.0, e),
                VfxKind::MuzzleFlash(e, camera, flags) => {
                    // Evaluate on every view, also during a burst that was
                    // already in progress when the local player zoomed.
                    let own_view = !is_third_person && e > 0 && ((e - 1) / 2) as usize == self.local;
                    if !crate::particle_visibility::visible(flags, camera, own_view, i16::from(u0.zoom.level)) {
                        continue;
                    }
                    (1.0, e)
                },
                VfxKind::Beam(e) => (6.0, e),
                VfxKind::ShieldImpact => (2.0, 0),
                VfxKind::ShieldDepletion(unit) => {
                    // objects/characters/masterchief/fx/shield/shield_collapse.effect:
                    // particle systems use camera_mode = 2 (third-person only), flags = 4.
                    let own_view = !is_third_person && usize::from(unit) == self.local;
                    if !crate::particle_visibility::visible(4, 2, own_view, i16::from(u0.zoom.level)) {
                        continue;
                    }
                    (7.0, 0)
                }
                VfxKind::SwordSlash => (4.0, 0),
                VfxKind::HammerWave => (5.0, 0),
                VfxKind::Explosion | VfxKind::Supercombine | VfxKind::Flare => (3.0, 0),
            };
            vfx_rows.push([
                v.pos.x,
                v.pos.y,
                v.pos.z,
                v.end_pos.x,
                v.end_pos.y,
                v.end_pos.z,
                v.color[0],
                v.color[1],
                v.color[2],
                v.radius,
                age_frac,
                kind,
                f32::from(emitter),
            ]);
        }

        let scenery: Vec<_> = self.scenery.iter().map(|o| o.render()).collect();
        // As with the high-Hz camera in the PC port, present local look on
        // every display frame. The controller and firing still use game ticks.
        let vehicle_rows: Vec<_> = self.vehicles.iter().filter(|v|v.active()).map(|v|{
            let def = &self.vehicle_defs[v.class];
            let mut row = v.render(def,alpha);
            if let Some(ride)=u0.ride.filter(|r|r.handle==v.handle && u0.transit.is_none()) {
                let seat=&def.seats[ride.seat];
                if !seat.weapon.is_empty() && seat.component==v.component {
                    row[16]=yaw0;
                    row[17]=pitch0;
                }
            }
            row
        }).collect();
        let rf = RenderFrame {
            scenery: &scenery,
            vehicles: &vehicle_rows,
            channels:&self.vehicles.iter().filter(|v|v.active())
                .map(|v|v.render_channels(&self.vehicle_defs[v.class],alpha)).collect::<Vec<_>>(),
            transits:&self.render_transits(alpha),
            tick: self.sim_tick,
            match_over: self.match_over,
            camera: &camera,
            units: &units_rows,
            pickups: &pickup_rows,
            projectiles: &proj_rows,
            equipment: &equip_rows,
            vfx: &vfx_rows,
        };
        let _ = rf.pack(&mut self.render_buf);
    }

    pub fn build_hud_json(&mut self) -> usize {
        // Fire, zoom and inventory may be presented before their ACK.
        // Damage, hit confirmation and scores are always accepted state.
        let confirmed = &self.units[self.local];
        let u0 = self.online.as_ref().and_then(|n|n.prediction.as_ref()?.unit.as_ref()).unwrap_or(confirmed);
        let p_def = &self.sandbox.weapons[u0.primary.weapon_idx];
        let zoom_mag = u0.zoom.magnification;
        let time_remaining = (self.time_limit_s - self.match_time_s).max(0.0);

        let top_score = self.units.iter().map(|u| u.score).max().unwrap_or(0);
        let mut scoreboard: Vec<serde_json::Value> = self
            .units
            .iter()
            .map(|u| {
                let armor_color = u.vit.resolved
                    .map(|r| r.forced_change_color)
                    .filter(|&c| (2..=13).contains(&c))
                    .map_or(u.armor_color, |c| c - 2);
                let mut row=serde_json::json!({
                    "name": u.name,
                    "player_index": u.id,
                    "alive": u.alive,
                    "armor_color": armor_color,
                    "team": u.team,
                    "kills": u.kills,
                    "deaths": u.deaths,
                    "assists": u.assists,
                    "score": u.score,
                    "is_local": u.id == self.local,
                });
                if let Some(m)=&self.stock {m.player_row(u.id,&mut row);}
                if let Some(p)=self.script.players.get(u.id) {
                    row["engine_rank"]=(p.rank / 2).into();
                    row["tied"]=(p.rank & 1 != 0).into();
                    row["rounds_won"]=p.rounds_won.into();
                    row["out_of_lives"]=p.eliminated().into();
                    if p.lives>=0 { row["lives"]=p.lives.into(); }
                    if self.match_over {
                        row["kills"]=(p.prior_kills+u.kills).into();
                        row["deaths"]=(p.prior_deaths+u.deaths).into();
                        row["assists"]=(p.prior_assists+u.assists).into();
                        row["score"]=(p.prior_score+u.score).into();
                    }
                }
                row
            })
            .collect();
        scoreboard.sort_by(|a, b| {
            if let (Some(ra),Some(rb))=(a["engine_rank"].as_i64(), b["engine_rank"].as_i64()) {
                return ra.cmp(&rb);
            }
            let sa = a["score"].as_i64().unwrap_or(0);
            let sb = b["score"].as_i64().unwrap_or(0);
            sb.cmp(&sa).then_with(|| {
                let da = a["deaths"].as_i64().unwrap_or(0);
                let db = b["deaths"].as_i64().unwrap_or(0);
                da.cmp(&db)
            })
        });

        let tracker_enabled = confirmed.vit.tracker_enabled();
        self.tracker.quads.clear();
        if confirmed.alive && tracker_enabled {
            self.tracker.sensor.build_draw_quads(&mut self.tracker.quads);
        }

        let weapon_json = |inst: &WeaponInstance, def: &WeaponDef| {
            let uses_battery = !inst.uses_magazine(def);
            let mag_max = def.magazines.first().map_or(0, |m| m.loaded_max);
            let charge = if def.triggers.first().is_some_and(|t| t.charging_time > 0.0) {
                let target = (def.triggers[0].charging_time * TICK_HZ).max(1.0);
                if inst.charging {
                    (f32::from(inst.charge_ticks) / target).clamp(0.0, 1.0)
                } else {
                    0.0
                }
            } else {
                0.0
            };
            let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
            let st = crate::ammo_traits::WeaponAmmoState::from_instance(inst, def, inst.infinite_ammo);
            let hud = crate::ammo_traits::build_hud_state(&spec, &st, charge);
            let mut obj = serde_json::json!({
                "id": def.id,
                "name": def.display_name,
                "uses_battery": uses_battery,
                "is_energy": uses_battery,
                "mag": hud.rounds_loaded,
                "mag_max": mag_max,
                "reserve": hud.rounds_inventory_raw,
                "infinite_reserve": hud.has_infinite_reserve(),
                "infinite_age": hud.has_infinite_age(),
                "hud_flashing_flags": hud.flashing_flags,
                "heat": hud.heat,
                "charge": charge,
            });
            if uses_battery {
                obj["battery"] = serde_json::json!(if hud.has_infinite_age() { 1.0 } else { (1.0 - inst.age).clamp(0.0, 1.0) });
            }
            obj
        };

        // interface/first_person_weapons.cpp, channel ids[2]. The editor calls
        // the reload_interrupt_mode tag field "weapon type".
        let primary = &u0.primary;
        let ammo_frame = if p_def.weapon_type == 2 && primary.reload_ticks > 0 {
            crate::source::ammunition_reload(
                primary.mag_loaded, primary.reload_total_ticks.saturating_sub(primary.reload_ticks),
                primary.reserve, p_def.magazines.first().map_or(0, |m| m.loaded_max),
            )
        } else { primary.mag_loaded };
        let w_json = weapon_json(primary, p_def);
        let sec_json = u0
            .secondary
            .as_ref()
            .map(|s| weapon_json(s, &self.sandbox.weapons[s.weapon_idx]));
        let dual_json = u0
            .dual
            .as_ref()
            .map(|d| weapon_json(d, &self.sandbox.weapons[d.weapon_idx]));
        let eq_json = u0.equipment.map(|ei| {
            let edef = &self.sandbox.equipment[ei];
            serde_json::json!({ "id": edef.id, "name": edef.display_name })
        });

        let dmg_angle = if confirmed.damage_flash > 0.02 {
            Some(wrap_angle(u0.body.yaw - confirmed.vit.last_damage_dir))
        } else {
            None
        };

        let spread = p_def.barrels.first().map_or(0.01, |b| {
            b.error_angle[0] + (b.error_angle[1] - b.error_angle[0]) * u0.primary.error_frac
        });

        let medals_json: Vec<serde_json::Value> = self
            .medals
            .iter()
            .map(|m| serde_json::json!({ "id": m.id, "label": m.label }))
            .collect();

        let drained_audio: Vec<AudioEvent> = self.audio_events.drain(..).collect();
        let red_score: i32 = self.units.iter().filter(|u| u.team == 0).map(|u| u.score).sum();
        let blue_score: i32 = self.units.iter().filter(|u| u.team == 1).map(|u| u.score).sum();

        let mut root = serde_json::Map::new();
        root.insert("local_index".into(), serde_json::json!(self.local));
        let ride=self.ride_hud();
        root.insert("vehicle".into(),serde_json::json!(ride));
        root.insert("tick".into(), serde_json::json!(self.sim_tick));
        root.insert("bot_difficulty".into(), serde_json::json!(self.bot_difficulty));
        root.insert("match_time_s".into(), serde_json::json!(self.match_time_s));
        root.insert("time_limit_s".into(), serde_json::json!(self.time_limit_s));
        if self.time_limit_s>0. {root.insert("time_remaining".into(), serde_json::json!(time_remaining));}
        if let Some(p)=self.script.players.get(self.local) {
            let round=&self.script.round;
            root.insert("game_engine_state".into(),round.phase.into());
            root.insert("round_index".into(),round.index.into());
            root.insert("round_start".into(),round.start_tick.into());
            root.insert("round_limit".into(),self.script.rounds().into());
            root.insert("round_over".into(),(round.phase==2).into());
            root.insert("waiting_for_next_round".into(),(round.phase==3).into());
            root.insert("rounds_won".into(),p.rounds_won.into());
            root.insert("out_of_lives".into(),p.eliminated().into());
            if self.script.lives()>0 {
                root.insert("lives".into(),p.lives.into());
                root.insert("lives_per_round".into(),self.script.lives().into());
            }
        }
        if let Some(m)=&self.stock {m.hud(self.local,self.sim_tick,&self.units,&mut root);}
        root.insert("mode".into(), serde_json::json!(self.mode));
        root.insert("has_teams".into(), serde_json::json!(self.has_teams()));
        root.insert("has_shields".into(), serde_json::json!(confirmed.vit.has_shields()));
        root.insert("tracker_enabled".into(), serde_json::json!(tracker_enabled));
        if let Some(name) = self.sandbox.swat.edited(self.mode).map(|v| v.display_name()).or_else(|| match self.mode {
            2 => Some("BR Slayer"),
            3 => Some("Fiesta"),
            4 => Some("Sandbox Showcase"),
            _ => self.sandbox.swat.for_mode(self.mode).map(|v| v.display_name()),
        }) {
            root.insert("variant_name".into(), serde_json::json!(name));
        }
        let hud_score_to_win = self.stock.as_ref()
            .filter(|m| m.frame.engine == 8 && m.frame.territory_count > 0)
            .map_or(self.score_to_win, |m| m.frame.territory_count);
        root.insert("score_to_win".into(), serde_json::json!(hud_score_to_win));
        root.insert("team_scores".into(), serde_json::json!(self.stock.as_ref().map_or([red_score,blue_score],|m|m.team_scores())));
        root.insert("match_over".into(), serde_json::json!(self.match_over));
        root.insert("winner_name".into(), serde_json::json!(self.winner_name));
        root.insert("winner".into(), serde_json::json!(self.winner_name));
        root.insert("alive".into(), serde_json::json!(confirmed.alive));
        root.insert("team".into(), serde_json::json!(confirmed.team));
        root.insert(
            "shield_frac".into(),
            serde_json::json!(confirmed.vit.shield.clamp(0.0, 1.0)),
        );
        let os_span = (confirmed.vit.resolved.map_or(3.0, |r| r.max_shield_vitality) - 1.0).max(1.0);
        let os_frac = ((confirmed.vit.shield - 1.0) / os_span).clamp(0.0, 1.0);
        root.insert(
            "overshield_frac".into(),
            serde_json::json!(os_frac),
        );
        root.insert("weapon_sounds".into(),serde_json::json!(self.weapon_sounds()));
        root.insert("shield_sounds".into(), serde_json::json!(self.listener.loops));
        root.insert("zoom_level".into(), serde_json::json!(u0.zoom.level));
        let binoculars = crate::binoculars::is_active(
            u0.zoom.level as i32, p_def.zoom_levels != 0,
            confirmed.alive && u0.ride.is_none() && !p_def.third_person,
        );
        root.insert("binoculars".into(), serde_json::json!(binoculars));
        root.insert("zoom_mag".into(), serde_json::json!(zoom_mag));
        root.insert("damage_flash".into(), serde_json::json!(confirmed.damage_flash));
        root.insert("damage_angle".into(), serde_json::json!(dmg_angle));
        root.insert(
            "hit_marker".into(),
            serde_json::json!(if confirmed.hit_marker_ticks > 0 { 1.0 } else { 0.0 }),
        );
        root.insert(
            "kill_marker".into(),
            serde_json::json!(if confirmed.kill_marker_ticks > 0 { 1.0 } else { 0.0 }),
        );
        let lock=self.hud_lock();
        root.insert("locked".into(),serde_json::Value::Bool(lock.is_some()));
        if let Some(target)=lock {
            root.insert("tracking_target".into(),serde_json::json!({"handle":target.handle,"marker":target.marker}));
        }
        root.insert("plasma_lock".into(), serde_json::json!(self.plasma_lock));
        root.insert("red_reticle".into(), serde_json::json!(self.red_reticle));
        root.insert("friendly_reticle".into(), serde_json::json!(self.friendly_reticle));
        root.insert("headshot_reticle".into(), serde_json::json!(self.headshot_reticle));
        root.insert("reticle_spread".into(), serde_json::json!(spread));
        root.insert(
            "respawn_timer".into(),
            serde_json::json!(confirmed.respawn_timer.max(0.0)),
        );
        root.insert("pickup_prompt".into(), serde_json::json!(self.pickup_prompt));
        root.insert("dual_prompt".into(), serde_json::json!(self.dual_prompt));
        root.insert("score_self".into(), serde_json::json!(confirmed.score));
        root.insert("score_leader".into(), serde_json::json!(top_score));
        root.insert("kills".into(), serde_json::json!(confirmed.kills));
        root.insert("weapon".into(), w_json);
        root.insert("secondary".into(), serde_json::json!(sec_json));
        root.insert("dual_weapon".into(), serde_json::json!(dual_json));
        root.insert("grenades".into(), serde_json::json!(u0.grenades));
        root.insert("active_grenade".into(), serde_json::json!(u0.active_grenade));
        root.insert("equipment".into(), serde_json::json!(eq_json));
        root.insert("motion_sensor".into(), serde_json::json!({
            "range_m": confirmed.vit.resolved.map(|r| r.motion_tracker_range).filter(|&r| r > 0.).unwrap_or(25.),
            "quads":&self.tracker.quads
        }));
        root.insert("jammed".into(), serde_json::json!(false));
        let reload_progress_0 = if u0.primary.reload_ticks > 0 && u0.primary.reload_total_ticks > 0 {
            (1.0 - (f32::from(u0.primary.reload_ticks) / f32::from(u0.primary.reload_total_ticks)))
                .clamp(0.001, 1.0)
        } else {
            0.0
        };
        let action_progress_0 = if u0.action_ticks > 0 && u0.action_total > 0 {
            (1.0 - (f32::from(u0.action_ticks) / f32::from(u0.action_total)))
                .max(1.0 / f32::from(u0.action_total))
        } else {
            0.0
        };
        let active_action_kind_0 = if u0.action_ticks > 0 { u0.action_kind } else { 0 };
        // items/weapons.cpp weapon_compute_function_value(_string_id_turned_on).
        // In-hand weapons set flag 5 on the tick after their timer reaches
        // zero. Finish the activation even if an action interrupts ready.
        let powered = self.units.iter().enumerate().fold(0u32, |mask, (i, unit)| {
            let w = &unit.primary;
            let def = &self.sandbox.weapons[w.weapon_idx];
            let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
            let st = crate::ammo_traits::WeaponAmmoState::from_instance(w, def, w.infinite_ammo);
            let active = crate::ammo_traits::effective_age(&spec, &st) < 1.0 && w.equipped_ticks > u16::from(def.turn_on_ticks);
            mask | (u32::from(active) << i)
        });
        root.insert(
            "player".into(),
            serde_json::json!({
                "alive": confirmed.alive,
                "spawn_seq": confirmed.spawn_seq,
                "vehicle_hud": ride.as_ref().and_then(|v|v["hud"].as_str()),
                "vehicle":ride,
                "team": confirmed.team,
                "shield": confirmed.vit.shield,
                "body": confirmed.vit.body,
                "overshield": os_frac,
                "camo": confirmed.vit.camo.strength,
                "camo_active": confirmed.alive && confirmed.vit.camo.active(),
                "powerup": confirmed.vit.active_powerup.map(crate::powerup_traits::flavor_to_index),
                "powerup_ticks": confirmed.vit.powerup_remaining_ticks,
                "zoom_level": u0.zoom.level,
                "zoom_mag": zoom_mag,
                "weapon_id": p_def.id,
                "powered_items": powered,
                "mag": primary.mag_loaded,
                "dual_mag": u0.dual.as_ref().map(|d| d.mag_loaded),
                "ammo_frame": ammo_frame,
                "weapon_class": weapon_stance_class(&p_def.id, u0.dual.is_some()),
                "grounded": u0.body.grounded,
                "fire_seq": u0.fire_seq,
                "dual_fire_seq": u0.dual_fire_seq,
                "reload_stage": u0.primary.reload_stage,
                "reload_empty": u0.primary.reload_empty,
                "dual_reload_stage": u0.dual.as_ref().map_or(0,|w|w.reload_stage),
                "dual_reload_progress": DisplaySample::sample(u0,crate::source::display_fraction(self.clock.remainder())).left_reload,
                "dual_reload_empty": u0.dual.as_ref().is_some_and(|w|w.reload_empty),
                "reload_progress": reload_progress_0,
                "action_seq": u0.action_seq,
                "action_kind": active_action_kind_0,
                "action_progress": action_progress_0,
                "grenades": u0.grenades,
                "active_grenade": u0.active_grenade,
                "equipment_id": u0.equipment.map(|ei| self.sandbox.equipment[ei].id.as_str()),
            }),
        );
        root.insert("scoreboard".into(), serde_json::json!(scoreboard));
        root.insert("kill_feed".into(), serde_json::json!(self.kill_feed));
        root.insert("medals".into(), serde_json::json!(medals_json));
        root.insert("audio_events".into(), serde_json::json!(drained_audio));
        root.insert("weapons_catalog".into(), self.weapons_catalog_json.clone());
        root.insert(
            "equipment_catalog".into(),
            self.equipment_catalog_json.clone(),
        );

        self.hud_json_buf = serde_json::Value::Object(root).to_string();
        self.hud_json_buf.len()
    }
}

#[inline]
pub fn equipment_kind_code(id: &str) -> u8 {
    match id {
        "bubbleshield" => 0,
        "regenerator" => 1,
        "powerdrain" => 2,
        "gravlift" => 3,
        "tripmine" => 4,
        "instantcover" => 5,
        "superflare" => 6,
        "jammer" => 7,
        "autoturret" => 8,
        _ => 0,
    }
}
