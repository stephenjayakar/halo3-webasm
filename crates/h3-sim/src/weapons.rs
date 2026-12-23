//! Exact 30 Hz Halo 3 weapons, firing, bloom, heat, zoom, dual-wield,
//! projectiles, Needler supercombine, all 4 grenades, and all 12 equipment/powerups.

use crate::bvh::CollisionMesh;
use crate::clock::{DT, TICK_HZ};
use crate::damage::{apply_damage, radial_damage_scale, DamageOutcome, Vitality};
use crate::math::Vec3;
use crate::projectile_effects::{self, Active, Origin};
use crate::sandbox::{BipedConfig, CompiledSandbox, DamageEffectDef, WeaponDef};

#[derive(Clone, Debug)]
pub struct WeaponInstance {
    pub equipped_ticks: u16,
    pub audio_shot_tick: Option<u32>,
    pub marker_shots: u32,
    pub ready_ticks: u16,
    pub(crate) held: crate::game::inventory::Held,
    pub(crate) scenario_source: bool,
    pub weapon_idx: usize,
    pub mag_loaded: i32,
    pub reserve: i32,
    pub age: f32,
    pub heat: f32,
    pub overheated: bool,
    pub reload_ticks: u16,
    pub reload_total_ticks: u16,
    pub reload_stage: u8,
    pub reload_empty: bool,
    reload_transfer: u16,
    reload_interrupt: u16,
    pub fire_cooldown: f32,
    pub rof_frac: f32,
    pub burst_remaining: u8,
    pub burst_cooldown: f32,
    pub error_frac: f32,
    pub charge_ticks: u16,
    pub charging: bool,
    pub laser_beam_ticks: u8,
    pub trigger_was_held: bool,
    pub lock_ticks: u16,
    pub lock_target: Option<crate::targeting::VehicleTarget>,
    pub infinite_ammo: bool,
}

impl WeaponInstance {
    pub fn new(def: &WeaponDef) -> Self {
        let (mag_loaded, reserve) = if let Some(mag) = def.magazines.first() {
            if mag.loaded_max > 0 {
                let loaded = if mag.rounds_initial > 0 {
                    mag.loaded_max.min(mag.rounds_initial)
                } else {
                    mag.loaded_max
                };
                let res = (mag.rounds_initial - loaded).max(0);
                (loaded, res)
            } else {
                (0, 0)
            }
        } else {
            (0, 0)
        };
        Self {
            equipped_ticks: 0,
            audio_shot_tick: None,
            marker_shots: 0,
            ready_ticks: 0,
            held: Default::default(),
            scenario_source: false,
            weapon_idx: def.idx,
            mag_loaded,
            reserve,
            age: 0.0,
            heat: 0.0,
            overheated: false,
            reload_ticks: 0,
            reload_total_ticks: 0,
            reload_stage: 0,
            reload_empty: false,
            reload_transfer: 0,
            reload_interrupt: 0,
            fire_cooldown: 0.0,
            rof_frac: 0.0,
            burst_remaining: 0,
            burst_cooldown: 0.0,
            error_frac: 0.0,
            charge_ticks: 0,
            charging: false,
            laser_beam_ticks: 0,
            trigger_was_held: false,
            lock_ticks: 0,
            lock_target: None,
            infinite_ammo: false,
        }
    }

    #[inline]
    pub fn uses_magazine(&self, def: &WeaponDef) -> bool {
        def.magazines.first().is_some_and(|m| m.loaded_max > 0)
    }

    #[inline]
    pub fn has_ammo(&self, def: &WeaponDef) -> bool {
        crate::ammo_traits::has_usable_ammo(def, self, self.infinite_ammo)
    }

    #[inline]
    pub fn can_reload(&self, def: &WeaponDef) -> bool {
        if let Some(mag) = def.magazines.first() {
            mag.loaded_max > 0
                && mag.rounds_reloaded > 0
                && self.mag_loaded < mag.loaded_max
                && (self.reserve > 0 || self.infinite_ammo)
                && self.reload_ticks == 0
        } else {
            false
        }
    }

    pub fn start_reload(&mut self, def: &WeaponDef) -> bool {
        self.start_hand_reload(def, false)
    }

    fn start_hand_reload(&mut self, def: &WeaponDef, dual: bool) -> bool {
        if !self.can_reload(def) {
            return false;
        }
        self.reload_empty = self.mag_loaded == 0;
        let stage = if def.magazines[0].shell_by_shell { 2 } else { 1 };
        if !self.set_reload_stage(def, dual, stage) {
            return false;
        }
        self.burst_remaining = 0;
        self.charging = false;
        self.charge_ticks = 0;
        true
    }

    pub fn cancel_reload(&mut self) {
        self.reload_stage = 0;
        self.reload_ticks = 0;
        self.reload_total_ticks = 0;
    }

    // weapon_update runs this before evaluating triggers. Report the single
    // unzoom request, even when the barrel completed several frames earlier.
    pub fn cool_heat(&mut self, def: &WeaponDef) -> bool {
        if self.heat <= 0.0 {
            return false;
        }
        let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
        let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(self, def, self.infinite_ammo);
        st.barrel_active_shots[0] = i16::from(self.burst_remaining);
        let unzoom = crate::ammo_traits::update_heat(
            &spec, &mut st, DT, def.heat_loss_per_sec, def.overheated_heat_loss_per_sec,
            def.heat_recovery_threshold, def.heat_loss_age_scale,
        );
        st.write_back(self);
        unzoom
    }

    // items/weapons.cpp::weapon_magazine_set_state. Use the same clip at
    // selection and display time even after its primary key changes the count.
    fn set_reload_stage(&mut self, def: &WeaponDef, dual: bool, stage: u8) -> bool {
        let name = match stage {
            1 if self.reload_empty => "reload_empty",
            1 => "reload_full",
            2 => "reload_enter",
            3 => "reload_continue_empty",
            4 => "reload_exit",
            _ => unreachable!(),
        };
        let Some(clip) = def.clip(name, dual).filter(|c| c.total > 0) else {
            self.cancel_reload();
            return false;
        };
        self.reload_stage = stage;
        self.reload_ticks = clip.total;
        self.reload_total_ticks = clip.total;
        self.reload_transfer = if matches!(stage, 1 | 3) { clip.transfer.min(clip.total) } else { 0 };
        self.reload_interrupt = clip.interrupt.max(self.reload_transfer);
        true
    }

    // items/weapons.cpp::weapon_magazine_update and weapon_magazine_update_reload.
    // Starting and finishing the multi-round loop consume time but no ammunition.
    fn update_reload(&mut self, def: &WeaponDef, dual: bool, fire: bool) -> Option<u8> {
        let mag = &def.magazines[0];
        self.reload_ticks -= 1;
        let elapsed = self.reload_total_ticks - self.reload_ticks;
        if elapsed == self.reload_transfer {
            let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
            let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(self, def, self.infinite_ammo);
            crate::ammo_traits::apply_reload_transfer(&spec, &mut st);
            st.write_back(self);
        }
        if fire && self.mag_loaded > 0 && self.fire_cooldown <= 0.0
            && (mag.shell_by_shell || elapsed >= self.reload_interrupt) {
            self.cancel_reload();
            return None;
        } else if self.reload_ticks == 0 {
            if matches!(self.reload_stage, 2 | 3) {
                let again = (self.reserve > 0 || self.infinite_ammo) && self.mag_loaded < mag.loaded_max && !mag.discard_loaded;
                let next_stage = if again { 3 } else { 4 };
                if self.set_reload_stage(def, dual, next_stage) {
                    return Some(next_stage);
                }
            } else {
                self.cancel_reload();
            }
        }
        None
    }
}

/// The level is discrete in player_control.cpp. The observer owns the only
/// timed field-of-view transition, including when the player reverses it.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct ZoomState {
    pub level: i8,
    previous: i8,
    held_ticks: i8,
    held: u8,
    pub magnification: f32,
}

impl Default for ZoomState {
    fn default() -> Self { Self::unzoomed() }
}

impl ZoomState {
    pub fn unzoomed() -> Self {
        Self { level:-1, previous:-1, held_ticks:0, held:0, magnification:1.0 }
    }

    pub fn clear_level(&mut self) { *self = Self::unzoomed(); }
}

#[derive(Clone, Copy, Debug)]
pub struct UnitSnapshot {
    pub id: usize,
    pub team: i32,
    pub pos: Vec3,
    pub vel: Vec3,
    pub yaw: f32,
    pub radius: f32,
    pub height: f32,
    pub head_z: f32,
    pub alive: bool,
    pub has_shields: bool,
    pub enemies: i32,
}

#[inline]
pub fn snapshots_are_allies(sandbox: &CompiledSandbox, mode: u32, attacker: usize, victim: usize, units: &[UnitSnapshot]) -> bool {
    if attacker == victim {
        return true;
    }
    if attacker >= units.len() || victim >= units.len() {
        return false;
    }
    let dyn_enemies = units[attacker].enemies;
    if dyn_enemies >= 0 {
        return (dyn_enemies & (1 << victim)) == 0;
    }
    let ta = units[attacker].team;
    let tv = units[victim].team;
    if let Some(v) = sandbox.swat.for_mode(mode) {
        v.teams_enabled() && ta >= 0 && ta == tv
    } else {
        mode == 1 && ta >= 0 && ta == tv
    }
}

#[inline]
// damage.cpp calls game_engine_spawn_influencers_add_ally_bias before
// applying any scaling. Use the imported routine with neutral traits for
// the visibility/damage gate. Shot strength is applied once at the hit.
pub fn can_damage(sandbox: &CompiledSandbox, mode: u32, attacker: Option<usize>, victim: usize, units: &[UnitSnapshot]) -> bool {
    let Some(att) = attacker else {
        return true;
    };
    if att == victim || att >= units.len() || victim >= units.len() {
        return true;
    }
    let are_allies = snapshots_are_allies(sandbox, mode, att, victim, units);
    if let Some(v) = sandbox.swat.for_mode(mode) {
        v.damage_modifier_between(&Default::default(), are_allies, false) != 0.0
    } else {
        !are_allies
    }
}

#[derive(Clone, Debug)]
pub struct Projectile {
    pub emitter: u16, // 0 = detached, 1 + 2 * owner + hand for weapon effects
    pub id: u32,
    pub def_idx: usize,
    pub owner: usize,
    pub team: i32,
    pub source_name: String,
    pub pos: Vec3,
    pub prev_pos: Vec3,
    pub vel: Vec3,
    pub age: f32,
    pub traveled: f32,
    pub fuse_started: bool,
    pub phantom_flags: u32,
    pub fuse: projectile_effects::Fuse,
    pub attachment: Option<projectile_effects::Attachment>,
    pub anchored: bool,
    pub anchor_normal: Vec3,
    // Material and _projectile_impact_effect_created_bit retained for detonation.
    pub impact: Option<(i16,bool)>,
    pub target: Option<crate::targeting::Target>,
    pub is_grenade: bool,
    /// Cached result of weapon_barrel_create_projectiles for the local shooter.
    pub owner_predicts: bool,
    pub grenade_idx: Option<usize>,
    pub damage_scale: f32,
    pub bounce_count: u8,
    pub alive: bool,
}

#[derive(Clone, Debug)]
pub struct AttachedNeedle {
    pub target_unit: usize,
    pub owner: usize,
    pub proj_def_idx: usize,
    pub timer: f32,
    pub super_timer: f32,
    pub local_hit: Vec3,
    pub local_dir: Vec3,
    pub checked: bool,
}

impl AttachedNeedle {
    pub fn rotate(v: Vec3, yaw: f32) -> Vec3 {
        let (s,c)=yaw.sin_cos();
        Vec3::new(c*v.x - s*v.y, s*v.x + c*v.y, v.z)
    }
}

#[derive(Clone, Debug)]
pub struct DeployedEquipment {
    pub activation_tick: i32,
    pub id: u32,
    pub equip_idx: usize,
    pub owner: usize,
    pub team: i32,
    pub pos: Vec3,
    pub vel: Vec3,
    pub forward: Vec3,
    pub age: f32,
    pub duration: f32,
    pub arm_time: f32,
    pub shield_hp: f32,
    pub body_hp: f32,
    pub grounded: bool,
    pub tripmine_ticks: u8,
    pub turret_cooldown: f32,
    pub turret_emitting: bool,
    pub pulse_cooldown: f32,
    pub alive: bool,
}

impl DeployedEquipment {
    pub fn damage_proxy(&self, def:&crate::sandbox::EquipmentDef) -> Option<crate::rigid::Proxy> {
        let (p,q,radius)=def.damage_pill?;
        let transform=|v:Vec3|self.pos+self.forward*v.x+Vec3::UP.cross(self.forward)*v.y+Vec3::UP*v.z;
        Some(crate::rigid::Proxy{handle:self.id,a:transform(p),b:transform(q),radius,scale:1.,biped:false,corpse_id:0,chassis:None})
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VfxKind {
    MuzzleFlash(u16, u16, u32),
    Tracer(u16),
    Beam(u16),
    Explosion,
    ShieldImpact,
    ShieldDepletion(u16),
    SwordSlash,
    HammerWave,
    Supercombine,
    Flare,
}

#[derive(Clone, Debug)]
pub struct TransientVfx {
    pub kind: VfxKind,
    pub pos: Vec3,
    pub end_pos: Vec3,
    pub color: [f32; 3],
    pub radius: f32,
    pub ttl: f32,
    pub max_ttl: f32,
}

#[derive(Clone, Debug, Default)]
pub struct WeaponStepResult {
    pub surface_hits: Vec<crate::surface_hits::SurfaceHit>,
    pub contacts:Vec<(u32,usize,usize,f32)>,
    pub impulses:Vec<crate::rigid::Impulse>,
    pub corpse_cmds: Vec<crate::corpse_response::CorpseCommand>,
    pub fired_audio: Option<String>,
    pub started_reload: bool,
    pub reload_stage_started: Option<u8>,
    pub dryfire: bool,
    pub charging_audio: Option<String>,
    pub overheated_event: bool,
    pub overheat_enter: bool,
    pub overheat_exit: bool,
    pub camo_ding: f32,
}

#[inline]
pub fn next_rand(rng: &mut u64) -> f32 {
    *rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
    let bits = ((*rng >> 40) as u32) & 0x00ff_ffff;
    bits as f32 / 16_777_216.0
}

#[inline]
pub fn sample_cone_dir(forward: Vec3, half_angle_rad: f32, rng: &mut u64) -> Vec3 {
    if half_angle_rad <= 1e-6 {
        return forward.normalize_or_zero();
    }
    let f = forward.normalize_or_zero();
    let up_ref = if f.z.abs() < 0.95 {
        Vec3::UP
    } else {
        Vec3::new(1.0, 0.0, 0.0)
    };
    let right = f.cross(up_ref).normalize_or_zero();
    let up = right.cross(f).normalize_or_zero();

    let u = next_rand(rng).sqrt();
    let theta = next_rand(rng) * std::f32::consts::TAU;
    let r = half_angle_rad.tan() * u;
    (f + right * (r * theta.cos()) + up * (r * theta.sin())).normalize_or_zero()
}

fn find_lock_target(
    muzzle: Vec3,
    aim_dir: Vec3,
    owner: usize,
    team: i32,
    max_angle_rad: f32,
    max_range: f32,
    units: &[UnitSnapshot],
    world: &CollisionMesh,
) -> Option<usize> {
    let min_cos = max_angle_rad.cos();
    let mut best: Option<(usize, f32)> = None;
    for u in units {
        if !u.alive || u.id == owner || (team >= 0 && u.team == team) {
            continue;
        }
        let target_pt = u.pos + Vec3::new(0.0, 0.0, u.height * 0.55);
        let delta = target_pt - muzzle;
        let dist = delta.len();
        if dist < 0.1 || dist > max_range {
            continue;
        }
        let dir = delta * (1.0 / dist);
        let dot = dir.dot(aim_dir);
        if dot < min_cos {
            continue;
        }
        if !world.has_los(muzzle, target_pt) {
            continue;
        }
        if best.map_or(true, |(_, bd)| dist < bd) {
            best = Some((u.id, dist));
        }
    }
    best.map(|(id, _)| id)
}

#[allow(clippy::too_many_arguments)]
pub fn step_weapon_firing(
    inst: &mut WeaponInstance,
    def: &WeaponDef,
    owner: usize,
    team: i32,
    mode: u32,
    muzzle: Vec3,
    aim_dir: Vec3,
    trigger_held: bool,
    reload_pressed: bool,
    dual_wielding: bool,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    equipments: &mut [DeployedEquipment],
    projectiles: &mut Vec<Projectile>,
    vfx: &mut Vec<TransientVfx>,
    next_proj_id: &mut u32,
    rng: &mut u64,
    tick: u32,
) -> WeaponStepResult {
    let mut res = WeaponStepResult::default();
    let trigger_pressed = trigger_held && !inst.trigger_was_held;
    let trigger_released = !trigger_held && inst.trigger_was_held;

    if inst.fire_cooldown > 0.0 {
        inst.fire_cooldown = (inst.fire_cooldown - DT).max(0.0);
    }
    if inst.burst_cooldown > 0.0 {
        inst.burst_cooldown = (inst.burst_cooldown - DT).max(0.0);
    }

    let was_overheated = inst.overheated;
    res.overheated_event = inst.cool_heat(def);
    if !was_overheated && inst.overheated {
        res.overheat_enter = true;
    } else if was_overheated && !inst.overheated {
        res.overheat_exit = true;
    }

    // weapon_update advances magazines even when the trigger is disabled.
    // h3_pickup_step_tick already advanced both hands' ready timers.
    let busy = crate::pickup_swap::trigger_disabled(inst.ready_ticks, false, inst.overheated);

    // 1. Reload progress.
    if inst.reload_ticks > 0 {
        res.reload_stage_started = inst.update_reload(def, dual_wielding, trigger_held);
        if inst.reload_ticks > 0 {
            inst.trigger_was_held = trigger_held;
            return res;
        }
    }

    if !busy && reload_pressed && inst.start_hand_reload(def, dual_wielding) {
        res.started_reload = true;
        inst.trigger_was_held = trigger_held;
        return res;
    }

    // 2. Active Spartan Laser 5-tick obliteration beam.
    if inst.laser_beam_ticks > 0 {
        inst.laser_beam_ticks -= 1;
        if let Some(brl) = def.barrels.get(1) {
            if let Some(pidx) = brl.projectile {
                let pdef = &sandbox.projectiles[pidx];
                let range = pdef.maximum_range.max(120.0);
                let world_hit = world.projectile_ray(muzzle, aim_dir, range);
                let mut end_t = world_hit.map_or(range, |h| h.t);
                let end_world_pt = muzzle + aim_dir * end_t;
                if let Some((bt, bn, eq_idx, is_core)) =
                    check_barrier_hit(muzzle, end_world_pt, equipments, sandbox)
                {
                    let b_dist = bt * end_t;
                    if b_dist < end_t {
                        end_t = b_dist;
                        if let Some(didx) = pdef.detonation_damage {
                            let dmg_val = sandbox.damage_effects[didx].damage_upper[1] * 3.0;
                            let eq = &mut equipments[eq_idx];
                            if is_core || eq.shield_hp <= 0.0 {
                                eq.body_hp = (eq.body_hp - dmg_val).max(0.0);
                            } else {
                                eq.shield_hp = (eq.shield_hp - dmg_val).max(0.0);
                            }
                        }
                        vfx.push(TransientVfx {
                            kind: VfxKind::ShieldImpact,
                            pos: muzzle + aim_dir * b_dist,
                            end_pos: muzzle + aim_dir * b_dist + bn * 0.2,
                            color: pdef.color_rgb,
                            radius: 0.25,
                            ttl: 0.15,
                            max_ttl: 0.15,
                        });
                    }
                }
                let end_pos = muzzle + aim_dir * end_t;
                if let Some(hit) = world_hit.filter(|h| h.t <= end_t) {
                    crate::surface_hits::beam(sandbox,pidx,muzzle,aim_dir,&world.tris[hit.tri_idx as usize],
                        hit,tick,*rng as u32,&mut res.surface_hits);
                }

                // Apply 3 beam contacts per tick (5 ticks * 3 * 10 = 150 total dmg vs Spartan)
                // across units intersected by the beam.
                if let Some(didx) = pdef.detonation_damage {
                    let dmg_def = &sandbox.damage_effects[didx];
                    if let Some(h)=world_hit.filter(|h| h.t<=end_t) {
                        let instance=world.tris[h.tri_idx as usize].instance;
                        if instance!=0 {res.contacts.push((instance,owner,didx,3.0));}
                    }
                    let mut hit_corpses = Vec::new();
                    for obj in &world.dynamic {
                        if obj.carries(owner) {continue;}
                        if let Some(h)=obj.cast(muzzle,aim_dir,pdef.collision_radius,end_t) {
                            if obj.instance()!=0 {res.contacts.push((obj.instance(),owner,didx,3.0));}
                            if obj.corpse_id != 0 {
                                if !hit_corpses.contains(&obj.corpse_id) {
                                    hit_corpses.push(obj.corpse_id);
                                    if let Some(c) = world.corpses.iter().find(|c| c.corpse_id == obj.corpse_id) {
                                        let mut seed = (*rng as u32).max(1);
                                        let (_, cmd) = crate::corpse_response::eval_damage_impulse(
                                            c, dmg_def.instant_accel, sandbox.biped.acceleration_scale,
                                            dmg_def.flags, 1.0, [aim_dir.x, aim_dir.y, aim_dir.z],
                                            [h.pos.x, h.pos.y, h.pos.z], 0, 0, tick as i32, &mut seed, false, false, -1,
                                        );
                                        if let Some(cmd) = cmd { res.corpse_cmds.push(cmd); }
                                    }
                                }
                            } else {
                                crate::rigid::submit(obj,h.pos,aim_dir,dmg_def.instant_accel,&mut res.impulses);
                            }
                        }
                    }
                    for u in units {
                        if !u.alive || u.id == owner || !can_damage(sandbox, mode, Some(owner), u.id, units) {
                            continue;
                        }
                        if let Some((_, hit_p, hit_head)) = ray_intersect_unit(muzzle, aim_dir, end_t, pdef.collision_radius.max(0.15), u) {
                            let hit_dir = (muzzle.y - hit_p.y).atan2(muzzle.x - hit_p.x);
                            let att_mult = vits.get(owner).and_then(|v| v.resolved).map_or(1.0, |r| r.damage_modifier);
                            let mut total_shield_dmg = 0.0_f32;
                            for _ in 0..3 {
                                let out = apply_damage(
                                    &mut vits[u.id],
                                    &sandbox.biped,
                                    dmg_def,
                                    att_mult,
                                    hit_head,
                                    false,
                                    Some(owner),
                                    hit_dir,
                                    tick,
                                );
                                total_shield_dmg += out.shield_damage;
                                if out.killed {
                                    vits[u.id].death_reporting[0] = pdef.reporting_type;
                                }
                            }
                            if total_shield_dmg > 0.0 && !snapshots_are_allies(sandbox, mode, owner, u.id, units) {
                                crate::damage::apply_vampirism(&mut vits[owner], total_shield_dmg);
                            }
                        }
                    }
                }
                vfx.push(TransientVfx {
                    kind: VfxKind::Beam(1 + 2 * owner as u16),
                    pos: muzzle,
                    end_pos,
                    color: pdef.color_rgb,
                    radius: 0.14,
                    ttl: 0.12,
                    max_ttl: 0.12,
                });
            }
        }
    }

    // 4. Melee-only weapons (Energy Sword, Gravity Hammer) have empty triggers/barrels.
    if def.is_melee_only {
        inst.trigger_was_held = trigger_held;
        return res;
    }

    let Some(trig) = def.triggers.first() else {
        inst.trigger_was_held = trigger_held;
        return res;
    };
    let prim_idx = trig.primary_barrel.max(0) as usize;
    let Some(prim_brl) = def.barrels.get(prim_idx) else {
        inst.trigger_was_held = trigger_held;
        return res;
    };

    // Bloom error decay when not actively firing.
    let err_decel = if dual_wielding && prim_brl.dual_error_decel_time > 0.0 {
        prim_brl.dual_error_decel_time
    } else {
        prim_brl.error_decel_time
    };
    if !trigger_held && inst.burst_remaining == 0 && inst.error_frac > 0.0 {
        let dec = if err_decel > 0.0 { DT / err_decel } else { 1.0 };
        inst.error_frac = (inst.error_frac - dec).max(0.0);
    }

    // Continue active BR burst if any.
    if inst.burst_remaining > 0 {
        if inst.burst_cooldown <= 0.0 {
            if inst.has_ammo(def) {
                spawn_barrel_shot(
                    inst,
                    def,
                    prim_brl,
                    owner,
                    team,
                    muzzle,
                    aim_dir,
                    dual_wielding,
                    sandbox,
                    world,
                    units,
                    projectiles,
                    vfx,
                    next_proj_id,
                    rng,
                );
                res.camo_ding = def.active_camo_ding;
                inst.burst_remaining -= 1;
                let rof = prim_brl.rof[1].max(prim_brl.rof[0]).max(15.0);
                if inst.burst_remaining > 0 {
                    inst.burst_cooldown = 1.0 / rof;
                } else {
                    inst.fire_cooldown = prim_brl.fire_recovery_time;
                }
            } else {
                inst.burst_remaining = 0;
            }
        }
        inst.trigger_was_held = trigger_held;
        return res;
    }

    if busy {
        inst.charging = false;
        inst.charge_ticks = 0;
        inst.trigger_was_held = trigger_held;
        return res;
    }

    // source/items/weapons.cpp:3488-3497: empty magazine automatically starts reload
    // once fire recovery finishes (even without a second trigger pull).
    if inst.uses_magazine(def)
        && inst.mag_loaded == 0
        && inst.fire_cooldown <= 0.0
        && inst.start_hand_reload(def, dual_wielding)
    {
        res.started_reload = true;
        inst.trigger_was_held = trigger_held;
        return res;
    }

    // 5. Handle trigger behavior.
    match trig.behavior {
        // 2 = Plasma Pistol manual-release charge, 6 = Spartan Laser spew-charge
        2 | 6 => {
            let charge_target_ticks = (trig.charging_time * TICK_HZ).round().max(1.0) as u16;
            if trigger_held && inst.fire_cooldown <= 0.0 && inst.has_ammo(def) {
                inst.charging = true;
                inst.charge_ticks = inst.charge_ticks.saturating_add(1);
                if trig.behavior == 2 && inst.charge_ticks >= charge_target_ticks {
                    inst.charge_ticks = charge_target_ticks;
                    let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
                    let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(inst, def, inst.infinite_ammo);
                    let hold = crate::ammo_traits::step_charged_hold_age(&spec, &mut st);
                    st.write_back(inst);
                    if hold == 2 || crate::ammo_traits::is_depleted(&spec, &st) {
                        inst.charging = false;
                    }
                }
                if trig.behavior == 6 {
                    res.charging_audio = Some("spartan_laser_charge".to_string());
                    // Targeting red tracer beam during charge.
                    if let Some(tr_idx) = prim_brl.projectile {
                        let tr_def = &sandbox.projectiles[tr_idx];
                        let range = tr_def.maximum_range.max(120.0);
                        let end_t = world.projectile_ray(muzzle, aim_dir, range).map_or(range, |h| h.t);
                        vfx.push(TransientVfx {
                            kind: VfxKind::Tracer(1 + 2 * owner as u16),
                            pos: muzzle,
                            end_pos: muzzle + aim_dir * end_t,
                            color: [1.0, 0.15, 0.1],
                            radius: 0.025,
                            ttl: DT * 1.5,
                            max_ttl: DT * 1.5,
                        });
                    }
                    if inst.charge_ticks >= charge_target_ticks {
                        // Spartan Laser fires automatically upon full 2.5s charge!
                        inst.charging = false;
                        inst.charge_ticks = 0;
                        let sec_idx = trig.secondary_barrel.max(0) as usize;
                        if let Some(sec_brl) = def.barrels.get(sec_idx) {
                            inst.heat = (inst.heat + sec_brl.heat_per_round).min(1.0);
                            let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
                            let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(inst, def, inst.infinite_ammo);
                            crate::ammo_traits::apply_age(&spec, &mut st, sec_brl.age_per_round * 5.0);
                            st.write_back(inst);
                            inst.laser_beam_ticks = sec_brl.shots_per_fire[0].max(5);
                            inst.fire_cooldown = 0.5;
                            res.fired_audio = Some(def.fire_audio_key.clone());
                            res.camo_ding = def.active_camo_ding;
                        }
                    }
                } else {
                    res.charging_audio = Some("plasma_pistol_charge".to_string());
                }
            } else if trigger_released && inst.charging {
                let was_full = inst.charge_ticks >= charge_target_ticks;
                inst.charging = false;
                inst.charge_ticks = 0;
                if trig.behavior == 2 && inst.has_ammo(def) {
                    if was_full {
                        let sec_idx = trig.secondary_barrel.max(0) as usize;
                        let brl = def.barrels.get(sec_idx).unwrap_or(prim_brl);
                        spawn_barrel_shot(
                            inst,
                            def,
                            brl,
                            owner,
                            team,
                            muzzle,
                            aim_dir,
                            dual_wielding,
                            sandbox,
                            world,
                            units,
                            projectiles,
                            vfx,
                            next_proj_id,
                            rng,
                        );
                        inst.fire_cooldown = brl.fire_recovery_time;
                        res.fired_audio = Some("plasma_pistol_overcharge".to_string());
                    } else {
                        spawn_barrel_shot(
                            inst,
                            def,
                            prim_brl,
                            owner,
                            team,
                            muzzle,
                            aim_dir,
                            dual_wielding,
                            sandbox,
                            world,
                            units,
                            projectiles,
                            vfx,
                            next_proj_id,
                            rng,
                        );
                        inst.fire_cooldown = prim_brl.fire_recovery_time;
                        res.fired_audio = Some(def.fire_audio_key.clone());
                    }
                    res.camo_ding = def.active_camo_ding;
                }
            } else if !trigger_held {
                inst.charging = false;
                inst.charge_ticks = 0;
            }
        }
        // 0 = spew (full auto)
        0 => {
            if trigger_held {
                if prim_brl.accel_time > 0.0 {
                    inst.rof_frac = (inst.rof_frac + DT / prim_brl.accel_time).min(1.0);
                } else {
                    inst.rof_frac = 1.0;
                }
                if inst.fire_cooldown <= 0.0 {
                    if inst.has_ammo(def) {
                        spawn_barrel_shot(
                            inst,
                            def,
                            prim_brl,
                            owner,
                            team,
                            muzzle,
                            aim_dir,
                            dual_wielding,
                            sandbox,
                            world,
                            units,
                            projectiles,
                            vfx,
                            next_proj_id,
                            rng,
                        );
                        let rof = (prim_brl.rof[0]
                            + (prim_brl.rof[1] - prim_brl.rof[0]) * inst.rof_frac)
                            .max(1.0);
                        inst.fire_cooldown = 1.0 / rof;
                        res.fired_audio = Some(def.fire_audio_key.clone());
                        res.camo_ding = def.active_camo_ding;
                    } else {
                        res.started_reload = inst.start_hand_reload(def, dual_wielding);
                        if !res.started_reload && trigger_pressed {
                            res.dryfire = true;
                        }
                        inst.fire_cooldown = 0.25;
                    }
                }
            } else if prim_brl.decel_time > 0.0 {
                inst.rof_frac = (inst.rof_frac - DT / prim_brl.decel_time).max(0.0);
            } else {
                inst.rof_frac = 0.0;
            }
        }
        // 1, 4, 5, etc. = latch / semi-auto / burst
        _ => {
            if trigger_pressed && inst.fire_cooldown <= 0.0 {
                if inst.has_ammo(def) {
                    let burst = prim_brl.shots_per_fire[1].max(1);
                    spawn_barrel_shot(
                        inst,
                        def,
                        prim_brl,
                        owner,
                        team,
                        muzzle,
                        aim_dir,
                        dual_wielding,
                        sandbox,
                        world,
                        units,
                        projectiles,
                        vfx,
                        next_proj_id,
                        rng,
                    );
                    res.fired_audio = Some(def.fire_audio_key.clone());
                    res.camo_ding = def.active_camo_ding;
                    if burst > 1 {
                        inst.burst_remaining = burst - 1;
                        let rof = prim_brl.rof[1].max(prim_brl.rof[0]).max(15.0);
                        inst.burst_cooldown = 1.0 / rof;
                    } else {
                        inst.fire_cooldown = prim_brl.fire_recovery_time.max(DT);
                    }
                } else {
                    res.started_reload = inst.start_hand_reload(def, dual_wielding);
                    res.dryfire = !res.started_reload;
                }
            }
        }
    }

    if res.camo_ding > 0.0 && owner < vits.len() {
        vits[owner].camo.ding(res.camo_ding,def.active_camo_regrowth);
    }

    inst.trigger_was_held = trigger_held;
    res
}

#[allow(clippy::too_many_arguments)]
fn spawn_barrel_shot(
    inst: &mut WeaponInstance,
    def: &WeaponDef,
    brl: &crate::sandbox::BarrelDef,
    owner: usize,
    team: i32,
    muzzle: Vec3,
    aim_dir: Vec3,
    dual_wielding: bool,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    units: &[UnitSnapshot],
    projectiles: &mut Vec<Projectile>,
    vfx: &mut Vec<TransientVfx>,
    next_proj_id: &mut u32,
    rng: &mut u64,
) {
    if inst.uses_magazine(def) {
        inst.mag_loaded = (inst.mag_loaded - brl.rounds_per_shot.max(0)).max(0);
    }
    if brl.age_per_round > 0.0 {
        let spec = crate::ammo_traits::WeaponAmmoSpec::from_weapon_def(def);
        let mut st = crate::ammo_traits::WeaponAmmoState::from_instance(inst, def, inst.infinite_ammo);
        crate::ammo_traits::apply_age(&spec, &mut st, brl.age_per_round);
        st.write_back(inst);
    }
    inst.heat = (inst.heat + brl.heat_per_round).min(1.0);

    let err_accel = if dual_wielding && brl.dual_error_accel_time > 0.0 {
        brl.dual_error_accel_time
    } else {
        brl.error_accel_time
    };
    if err_accel > 0.0 {
        inst.error_frac = (inst.error_frac + DT / err_accel).min(1.0);
    } else if brl.error_angle[1] > brl.error_angle[0] {
        inst.error_frac = (inst.error_frac + 0.25).min(1.0);
    }

    let spread_bounds = if dual_wielding && brl.dual_error_angle[1] > 0.0 {
        brl.dual_error_angle
    } else {
        brl.error_angle
    };
    let base_spread = spread_bounds[0] + (spread_bounds[1] - spread_bounds[0]) * inst.error_frac;
    let damage_scale = if dual_wielding {
        brl.dual_damage_scale
    } else {
        1.0
    };

    let Some(pidx) = brl.projectile else {
        return;
    };
    let pdef = &sandbox.projectiles[pidx];
    let pellets = brl.projectiles_per_shot.max(1);

    let target = if pdef.guided_angular_velocity_upper <= 0.0 {
        None
    } else if def.automatic_lock() {
        inst.lock_target.map(crate::targeting::Target::Vehicle)
    } else {
        let cone = def.aim_assist.magnetism_angle.max(0.14);
        find_lock_target(muzzle, aim_dir, owner, team, cone, pdef.maximum_range.max(30.0), units, world)
            .map(crate::targeting::Target::Unit)
    };

    for &(camera, flags, flash) in &brl.flashes {
        vfx.push(TransientVfx {
            kind: VfxKind::MuzzleFlash(1 + 2 * owner as u16, camera, flags),
            pos: muzzle,
            end_pos: muzzle,
            color: flash.color,
            radius: flash.radius,
            ttl: flash.lifetime,
            max_ttl: flash.lifetime,
        });
    }

    let speed = pdef.initial_velocity.max(1.0);
    let cone = base_spread + brl.distribution_angle;
    for _ in 0..pellets {
        // Mounted barrels resolve the original marker selection, shot
        // direction and error together in turret_aim::place_shots.
        let dir = if def.mounted { aim_dir } else { sample_cone_dir(aim_dir, cone, rng) };
        let id = *next_proj_id;
        *next_proj_id = next_proj_id.wrapping_add(1);
        projectiles.push(Projectile {
            emitter: 1 + 2 * owner as u16,
            id,
            def_idx: pidx,
            owner,
            team,
            source_name: def.display_name.clone(),
            pos: muzzle,
            prev_pos: muzzle,
            vel: dir * speed,
            age: 0.0,
            traveled: 0.0,
            phantom_flags: 0,
            fuse_started: pdef.detonation_timer_starts == 0,
            fuse: Default::default(),
            attachment: None,
            anchored: false,
            anchor_normal: Vec3::UP, impact: None,
            target,
            is_grenade: false,
            owner_predicts: !def.mounted && brl.owner_predicts,
            grenade_idx: None,
            damage_scale,
            bounce_count: 0,
            alive: true,
        });
    }
}

pub fn throw_grenade(
    grenade_idx: usize,
    owner: usize,
    team: i32,
    origin: Vec3,
    aim_dir: Vec3,
    sandbox: &CompiledSandbox,
    projectiles: &mut Vec<Projectile>,
    next_proj_id: &mut u32,
) -> Option<u32> {
    let gdef = sandbox.grenades.get(grenade_idx)?;
    let pdef = &sandbox.projectiles[gdef.projectile];
    // motor/weapon_actions.cpp::unit_throw_grenade_release uses the current
    // aiming vector. The unit adds its projected inherited velocity at release.
    let dir = aim_dir.normalize_or_zero();
    let id = *next_proj_id;
    *next_proj_id = next_proj_id.wrapping_add(1);
    let source_name = match gdef.id.as_str() {
        "frag_grenade" => "Frag Grenade",
        "plasma_grenade" => "Plasma Grenade",
        "claymore_grenade" => "Spike Grenade",
        "firebomb_grenade" => "Firebomb Grenade",
        _ => "Grenade",
    }
    .to_string();
    projectiles.push(Projectile {
        emitter: 0,
        id,
        def_idx: gdef.projectile,
        owner,
        team,
        source_name,
        pos: origin,
        prev_pos: origin,
        vel: dir * gdef.throw_velocity,
        age: 0.0,
        traveled: 0.0,
        phantom_flags: 0,
        fuse_started: pdef.detonation_timer_starts == 0,
        fuse: Default::default(),
        attachment: None,
        anchored: false,
        anchor_normal: Vec3::UP, impact: None,
        target: None,
        is_grenade: true,
        owner_predicts: false,
        grenade_idx: Some(grenade_idx),
        damage_scale: 1.0,
        bounce_count: 0,
        alive: true,
    });
    Some(id)
}

#[inline]
pub(crate) fn ray_sphere_entry(origin: Vec3, dir: Vec3, center: Vec3, r: f32, max_t: f32) -> Option<f32> {
    let m = origin - center;
    let b = m.dot(dir);
    let c = m.len_sq() - r * r;
    if c <= 0.0 {
        return Some(0.0);
    }
    if b > 0.0 {
        return None;
    }
    let disc = b * b - c;
    if disc < 0.0 {
        return None;
    }
    let t = -b - disc.sqrt();
    if t >= 0.0 && t <= max_t {
        Some(t)
    } else {
        None
    }
}

pub fn ray_intersect_unit(
    origin: Vec3,
    dir: Vec3,
    max_t: f32,
    extra_r: f32,
    u: &UnitSnapshot,
) -> Option<(f32, Vec3, bool)> {
    let r = u.radius + extra_r;
    let z0 = u.pos.z + u.radius;
    let z1 = (u.pos.z + u.height - u.radius).max(z0);
    let p0 = Vec3::new(u.pos.x, u.pos.y, z0);
    let p1 = Vec3::new(u.pos.x, u.pos.y, z1);

    let mut best_t: Option<f32> = None;

    // 1. Finite vertical cylinder between z0 and z1.
    let ox = origin.x - u.pos.x;
    let oy = origin.y - u.pos.y;
    let a = dir.x * dir.x + dir.y * dir.y;
    let b = ox * dir.x + oy * dir.y;
    let c = ox * ox + oy * oy - r * r;
    if c <= 0.0 && origin.z >= z0 && origin.z <= z1 {
        best_t = Some(0.0);
    } else if a > 1e-10 {
        let disc = b * b - a * c;
        if disc >= 0.0 {
            let t = (-b - disc.sqrt()) / a;
            if t >= 0.0 && t <= max_t {
                let z = origin.z + dir.z * t;
                if z >= z0 && z <= z1 {
                    best_t = Some(t);
                }
            }
        }
    }

    // 2. End-cap spheres at p0 and p1.
    for center in [p0, p1] {
        if let Some(ts) = ray_sphere_entry(origin, dir, center, r, max_t) {
            if best_t.map_or(true, |bt| ts < bt) {
                best_t = Some(ts);
            }
        }
    }

    let t = best_t?;
    let hit_p = origin + dir * t;
    let hit_head = hit_p.z >= u.head_z;
    Some((t, hit_p, hit_head))
}

pub(crate) fn check_barrier_hit(
    p0: Vec3,
    p1: Vec3,
    equipments: &[DeployedEquipment],
    sandbox: &CompiledSandbox,
) -> Option<(f32, Vec3, usize, bool)> {
    let seg = p1 - p0;
    let len = seg.len();
    if len <= 1e-6 {
        return None;
    }
    let dir = seg * (1.0 / len);
    let mut best: Option<(f32, Vec3, usize, bool)> = None;
    for (ei, eq) in equipments.iter().enumerate() {
        if !eq.alive {
            continue;
        }
        let edef = &sandbox.equipment[eq.equip_idx];
        if let Some(body)=eq.damage_proxy(edef) {
            if let Some(hit)=body.cast(p0,dir,0.,len) {
                let frac=hit.t/len;
                if best.is_none_or(|(bt,_,_,_)|frac<bt) {
                    best=Some((frac,hit.normal,ei,true));
                }
            }
        } else if edef.id == "bubbleshield" {
            let r = edef.radius;
            let m = p0 - eq.pos;
            let b = m.dot(dir);
            let c = m.len_sq() - r * r;
            let disc = b * b - c;
            if disc >= 0.0 {
                let s = disc.sqrt();
                let t1 = -b - s;
                let t2 = -b + s;
                let hit_t = if t1 >= 0.0 && t1 <= len {
                    Some(t1)
                } else if t2 >= 0.0 && t2 <= len {
                    Some(t2)
                } else {
                    None
                };
                if let Some(ht) = hit_t {
                    let frac = (ht / len).clamp(0.0, 1.0);
                    let hit_p = p0 + dir * ht;
                    let n = (hit_p - eq.pos).normalize_or_zero();
                    if best.map_or(true, |(bt, _, _, _)| frac < bt) {
                        best = Some((frac, n, ei, false));
                    }
                }
            }
            // Bubble Shield generator core at center.
            if let Some(ht) = ray_sphere_entry(p0, dir, eq.pos + Vec3::new(0.0, 0.0, 0.28), 0.28, len) {
                let frac = (ht / len).clamp(0.0, 1.0);
                let hit_p = p0 + dir * ht;
                let n = (hit_p - (eq.pos + Vec3::new(0.0, 0.0, 0.28))).normalize_or_zero();
                if best.map_or(true, |(bt, _, _, _)| frac < bt) {
                    best = Some((frac, n, ei, true));
                }
            }
        } else if edef.id == "instantcover" {
            if eq.shield_hp > 0.0 {
                let center = eq.pos + Vec3::new(0.0, 0.0, 0.55);
                let r = edef.radius.max(0.85);
                if let Some(ht) = ray_sphere_entry(p0, dir, center, r, len) {
                    let hit_p = p0 + dir * ht;
                    let n = (hit_p - center).normalize_or_zero();
                    if n.dot(eq.forward) > -0.2 {
                        let frac = (ht / len).clamp(0.0, 1.0);
                        if best.map_or(true, |(bt, _, _, _)| frac < bt) {
                            best = Some((frac, n, ei, false));
                        }
                    }
                }
            }
            let base_c = eq.pos + Vec3::new(0.0, 0.0, 0.28);
            if let Some(ht) = ray_sphere_entry(p0, dir, base_c, 0.42, len) {
                let frac = (ht / len).clamp(0.0, 1.0);
                let hit_p = p0 + dir * ht;
                let n = (hit_p - base_c).normalize_or_zero();
                if best.map_or(true, |(bt, _, _, _)| frac < bt) {
                    best = Some((frac, n, ei, true));
                }
            }
        } else if edef.id == "autoturret" {
            let tur_c = eq.pos + Vec3::new(0.0, 0.0, 0.45);
            if let Some(ht) = ray_sphere_entry(p0, dir, tur_c, 0.35, len) {
                let frac = (ht / len).clamp(0.0, 1.0);
                let hit_p = p0 + dir * ht;
                let n = (hit_p - tur_c).normalize_or_zero();
                if best.map_or(true, |(bt, _, _, _)| frac < bt) {
                    best = Some((frac, n, ei, true));
                }
            }
        }
    }
    best
}

#[derive(Clone, Debug, Default)]
pub struct ProjectileStepEvents {
    pub surface_hits: Vec<crate::surface_hits::SurfaceHit>,
    pub impulses: Vec<crate::rigid::Impulse>,
    pub corpse_cmds: Vec<crate::corpse_response::CorpseCommand>,
    pub accelerations: Vec<(usize,Vec3)>,
    pub contacts: Vec<(u32, usize, usize, f32)>,
    pub blasts: Vec<(Vec3, usize, usize)>,
    pub audio_events: Vec<(String, Vec3)>,
    pub kills: Vec<(usize, Option<usize>, Option<String>)>,
    pub hits: Vec<(usize, Option<usize>, DamageOutcome)>,
}

#[allow(clippy::too_many_arguments)]
pub fn step_projectiles(
    vehicles: crate::targeting::Vehicles<'_>,
    projectiles: &mut Vec<Projectile>,
    attached_needles: &mut Vec<AttachedNeedle>,
    active_effects: &mut Vec<Active>,
    equipments: &mut [DeployedEquipment],
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    vfx: &mut Vec<TransientVfx>,
    next_proj_id: &mut u32,
    rng: &mut u64,
    mode: u32,
    tick: u32,
) -> ProjectileStepEvents {
    let mut events = ProjectileStepEvents::default();

    for p in projectiles.iter_mut() {
        if !p.alive {
            continue;
        }
        let pdef = &sandbox.projectiles[p.def_idx];
        let was_first_tick = p.age == 0.0;
        p.prev_pos = p.pos;
        p.age += DT;
        p.fuse_started = crate::source::timer_started(
            pdef.detonation_timer_starts.into(), None, p.anchored, p.fuse_started, p.attachment.is_some(),
        );
        let fuse_due = p.advance_fuse(pdef, rng);

        // projectiles.cpp::projectile_attach keeps the impact position
        // and plane normal in the same node space until the parent vanishes.
        if let Some(binding) = p.attachment {
            if let Some(anchor) = binding.sample(units, vehicles.objects) {
                p.pos = anchor.position;
                p.anchor_normal = anchor.normal;
            } else {
                p.attachment = None;
            }
        }
        if p.anchored || p.attachment.is_some() {
            if fuse_due {
                detonate_projectile(
                    p,
                    p.anchor_normal,
                    p.stuck_to_unit(),
                    sandbox,
                    world,
                    equipments,
                    units,
                    vits,
                    vfx,
                    active_effects,
                    mode,
                    tick,
                    &mut events,
                );
                p.alive = false;
            }
            continue;
        }

        // Guided homing (Needler, Plasma Pistol Overcharge, Missile Pod).
        if pdef.guided_angular_velocity_upper > 0.0 {
            if let Some(target) = p.target {
                if let Some(target_pt) = target.position(units,vehicles) {
                    let to_t = (target_pt - p.pos).normalize_or_zero();
                    let spd = p.vel.len();
                    if spd > 1e-4 && to_t != Vec3::ZERO {
                        let cur_dir = p.vel * (1.0 / spd);
                        let dot = cur_dir.dot(to_t).clamp(-1.0, 1.0);
                        let ang = dot.acos();
                        let max_turn = pdef.guided_angular_velocity_upper * DT;
                        if ang > 1e-4 {
                            let turn = ang.min(max_turn);
                            let axis = cur_dir.cross(to_t).normalize_or_zero();
                            if axis != Vec3::ZERO {
                                let c = turn.cos();
                                let s = turn.sin();
                                let new_dir = cur_dir * c
                                    + axis.cross(cur_dir) * s
                                    + axis * (axis.dot(cur_dir) * (1.0 - c));
                                p.vel = new_dir.normalize_or_zero() * spd;
                            }
                        }
                    }
                }
            }
        }

        // Speed acceleration and deceleration (Rocket 8->16, Brute Shot 16->7, Fuel Rod 15->6.5, Spike 25->17.5).
        if !p.is_grenade && pdef.initial_velocity > 0.0 && (pdef.final_velocity - pdef.initial_velocity).abs() > 1e-4 {
            let cur_spd = p.vel.len();
            if cur_spd > 1e-4 {
                let delta_v = (pdef.final_velocity - pdef.initial_velocity).abs().max(8.0) * 1.5 * DT;
                let new_spd = if pdef.final_velocity > pdef.initial_velocity {
                    (cur_spd + delta_v).min(pdef.final_velocity)
                } else {
                    (cur_spd - delta_v).max(pdef.final_velocity.max(0.5))
                };
                p.vel = p.vel * (new_spd / cur_spd);
            }
        }

        // Half-step gravity (projectiles.cpp:3081-3130).
        let g = crate::sandbox::GRAVITY * pdef.air_gravity_scale;
        let v_avg = p.vel + Vec3::new(0.0, 0.0, -0.5 * g * DT);
        p.vel.z -= g * DT;

        let is_instant = !p.is_grenade && pdef.travels_instantaneously && was_first_tick;
        let step = if is_instant {
            let spd = p.vel.len().max(1.0);
            (p.vel * (1.0 / spd)) * pdef.maximum_range.max(120.0)
        } else {
            v_avg * DT
        };
        let step_len = step.len();
        if step_len <= 1e-6 {
            if p.is_grenade && pdef.detonation_timer_starts == 2 {
                p.fuse_started = true;
            }
            if fuse_due {
                detonate_projectile(
                    p,
                    Vec3::UP,
                    false,
                    sandbox,
                    world,
                    equipments,
                    units,
                    vits,
                    vfx,
                    active_effects,
                    mode,
                    tick,
                    &mut events,
                );
                p.alive = false;
            }
            continue;
        }
        let dir = step * (1.0 / step_len);
        let mut max_t = step_len;
        if pdef.maximum_range > 0.0 && p.traveled + max_t > pdef.maximum_range {
            max_t = (pdef.maximum_range - p.traveled).max(0.0);
        }

        // Nearest-t resolution across world, barriers/equipment, and units.
        let mut world_hit = world.projectile_ray(p.pos, dir, max_t);
        let mut body_hit = None;
        for obj in &world.dynamic {
            if p.age<0.15 && obj.carries(p.owner) {continue;}
            if let Some(hit) = obj.cast(p.pos,dir,pdef.collision_radius,world_hit.map_or(max_t,|h|h.t)) {
                body_hit=Some(obj);
                world_hit=Some(hit);
            }
        }
        let world_t = world_hit.map_or(max_t, |h| h.t);

        let end_pt = p.pos + dir * world_t;
        let barrier_hit = check_barrier_hit(p.pos, end_pt, equipments, sandbox)
            .map(|(bt, bn, ei, is_core)| (bt * world_t, bn, ei, is_core));
        let barrier_t = barrier_hit.map_or(world_t, |(t, _, _, _)| t);

        let mut unit_hit: Option<(usize, f32, Vec3, bool)> = None;
        for u in units {
            if !u.alive || (u.id == p.owner && p.age < 0.15) {
                continue;
            }
            if let Some((t, hp, head)) = ray_intersect_unit(p.pos, dir, barrier_t, pdef.collision_radius, u) {
                if unit_hit.map_or(true, |(_, bt, _, _)| t < bt) {
                    unit_hit = Some((u.id, t, hp, head));
                }
            }
        }

        let unit_t = unit_hit.map_or(f32::INFINITY, |(_, t, _, _)| t);
        let bar_t = barrier_hit.map_or(f32::INFINITY, |(t, _, _, _)| t);
        let wrl_t = world_hit.map_or(f32::INFINITY, |h| h.t);
        // Static surface hits below resolve both the splash and the impact.
        if world_hit.is_none() || body_hit.is_some() || unit_t <= wrl_t || bar_t <= wrl_t {
            crate::surface_hits::moving(sandbox,p,p.pos + dir * unit_t.min(barrier_t),tick,
                &mut events.surface_hits);
        }

        if unit_hit.is_some() && unit_t <= bar_t && unit_t <= wrl_t {
            let (uid, t, hit_p, hit_head) = unit_hit.unwrap();
            p.pos = hit_p;
            p.traveled += t;
            if let Some(damage)=pdef.impact_damage {
                let effect=&sandbox.damage_effects[damage];
                let dv=crate::source::damage_velocity(effect.instant_accel,sandbox.biped.acceleration_scale,true);
                if dv>0.0 { events.accelerations.push((uid,dir*dv)); }
            }
            // Use the applied, normalized damage for projectile_collision's
            // material choice. A broken shield and intact armor differ.
            let mut applied = crate::damage::DamageOutcome::default();
            let allowed = can_damage(sandbox, mode, Some(p.owner), uid, units);
            if allowed {
                if let Some(didx) = pdef.impact_damage {
                    let dmg_def = &sandbox.damage_effects[didx];
                    let dist_scale = if pdef.super_det_count == 0 && pdef.damage_scales_with_distance
                        && pdef.air_damage_range[1] > pdef.air_damage_range[0]
                    {
                        let t_r = ((p.traveled - pdef.air_damage_range[0])
                            / (pdef.air_damage_range[1] - pdef.air_damage_range[0]))
                            .clamp(0.0, 1.0);
                        let hi = dmg_def.damage_upper[1].max(1e-4);
                        let d = hi + (dmg_def.damage_lower - hi) * t_r;
                        d / hi
                    } else {
                        1.0
                    };
                    let att_mult = vits.get(p.owner).and_then(|v| v.resolved).map_or(1.0, |r| r.damage_modifier);
                    applied = apply_damage(
                        &mut vits[uid],
                        &sandbox.biped,
                        dmg_def,
                        p.damage_scale * dist_scale * att_mult,
                        hit_head,
                        false,
                        Some(p.owner),
                        (p.prev_pos.y - hit_p.y).atan2(p.prev_pos.x - hit_p.x),
                        tick,
                    );
                    if applied.shield_damage > 0.0 && !snapshots_are_allies(sandbox, mode, p.owner, uid, units) {
                        crate::damage::apply_vampirism(&mut vits[p.owner], applied.shield_damage);
                    }
                    events.hits.push((uid, Some(p.owner), applied));
                    if applied.killed {
                        vits[uid].death_reporting[0] = pdef.reporting_type;
                        events.kills.push((uid, Some(p.owner), Some(p.source_name.clone())));
                    }
                }
            }
            // Use the normal of the same capsule ray_intersect_unit tested.
            let mats = &sandbox.impact_materials;
            if let (Some(body), Some(shield)) = (mats.material_index(&sandbox.biped.body_material),
                    mats.material_index(&sandbox.biped.shield_material)) {
                let u = units.iter().find(|u| u.id == uid).unwrap();
                let z0 = u.pos.z + u.radius;
                let z1 = (u.pos.z + u.height - u.radius).max(z0);
                let axis = Vec3::new(u.pos.x, u.pos.y, hit_p.z.clamp(z0,z1));
                let n = (hit_p - axis).normalize_or_zero();
                let normal = if n.len_sq() == 0. { -dir } else { n };
                let v = &vits[uid];
                let contact = crate::impact_materials::ContactDamage {
                    object_type: 0,
                    material: body.into(),
                    shield_material: shield.into(),
                    collision_damage: pdef.impact_damage.map_or(-1, |x| x as i32),
                    shield: v.shield,
                    body: v.body,
                    shield_damage: if v.shield_max > 0. { applied.shield_damage / v.shield_max } else { 0. },
                    body_damage: if v.body_max > 0. { applied.body_damage / v.body_max } else { 0. },
                    scaled_body_damage: applied.scaled_body_damage,
                };
                let response=crate::surface_hits::object_contact(
                    sandbox, p, contact, hit_p, normal, tick, &mut events.surface_hits,
                );
                p.impact = Some((response.impact_material, response.impact_created));
                if response.response_type == crate::impact_materials::RESPONSE_ATTACH {
                    let parent = projectile_effects::Attachment::unit(u, hit_p, normal);
                    if projectile_effects::attach(active_effects, &sandbox.projectile_effects, p,
                            hit_p, normal, Some(parent), tick, &mut events.surface_hits) {
                        p.alive = false;
                        continue;
                    }
                    if p.is_grenade {
                        p.attachment = Some(parent);
                        p.anchor_normal = normal;
                        p.vel = Vec3::ZERO;
                        p.fuse_started = true;
                        continue;
                    }
                }
                if response.detonate && sandbox.projectile_effects.has_range_effect(p.def_idx) {
                    detonate_projectile(p,normal,false,sandbox,world,equipments,units,
                        vits,vfx,active_effects,mode,tick,&mut events);
                    p.alive=false;
                    continue;
                }
            }
            if pdef.super_det_count > 0 {
                if allowed {
                    // items/projectiles.cpp projectile_attach. Express the
                    // impact in the parent frame, including its orientation.
                    let parent=units.iter().find(|u|u.id==uid).unwrap();
                    for old in attached_needles.iter_mut().rev()
                        .filter(|n|n.target_unit==uid && n.proj_def_idx==p.def_idx)
                        .take(pdef.super_det_count as usize) {
                        old.timer=0.;
                    }
                    attached_needles.push(AttachedNeedle {
                        target_unit: uid,
                        owner: p.owner,
                        proj_def_idx: p.def_idx,
                        timer: 0.0,
                        super_timer: 0.,
                        local_hit: AttachedNeedle::rotate(hit_p-parent.pos,-parent.yaw),
                        local_dir: AttachedNeedle::rotate(dir,-parent.yaw),
                        checked: false,
                    });
                }
                p.alive = false;
            } else if p.is_grenade {
                bounce(p, pdef, -dir);
            } else {
                if pdef.detonation_damage.is_some() {
                    detonate_projectile(
                        p,
                        -dir,
                        false,
                        sandbox,
                        world,
                        equipments,
                        units,
                        vits,
                        vfx,
                        active_effects,
                        mode,
                        tick,
                        &mut events,
                    );
                } else {
                    if is_instant {
                        vfx.push(TransientVfx {
                            kind: VfxKind::Tracer(if was_first_tick { p.emitter } else { 0 }),
                            pos: p.prev_pos,
                            end_pos: hit_p,
                            color: pdef.color_rgb,
                            radius: pdef.trail_radius.unwrap_or(0.02),
                            ttl: 0.06,
                            max_ttl: 0.06,
                        });
                    }
                    vfx.push(TransientVfx {
                        kind: VfxKind::ShieldImpact,
                        pos: hit_p,
                        end_pos: hit_p - dir * 0.15,
                        color: pdef.color_rgb,
                        radius: 0.12,
                        ttl: 0.1,
                        max_ttl: 0.1,
                    });
                }
                p.alive = false;
            }
        } else if barrier_hit.is_some() && bar_t <= wrl_t {
            let (bt, bn, eq_idx, is_core) = barrier_hit.unwrap();
            let hit_p = p.pos + dir * bt;
            p.traveled += bt;
            {
                let eq = &mut equipments[eq_idx];
                if !p.is_grenade {
                    if let Some(didx) = pdef.impact_damage.or(pdef.detonation_damage) {
                        let dmg = &sandbox.damage_effects[didx];
                        let amt = dmg.damage_upper[1].max(dmg.damage_lower) * p.damage_scale;
                        if is_core || eq.shield_hp <= 0.0 {
                            eq.body_hp = (eq.body_hp - amt).max(0.0);
                        } else {
                            eq.shield_hp = (eq.shield_hp - amt).max(0.0);
                        }
                    }
                }
            }
            if p.is_grenade {
                p.pos = hit_p + bn * 0.03;
                bounce(p, pdef, bn);
            } else {
                p.pos = hit_p;
                if pdef.detonation_damage.is_some() {
                    detonate_projectile(
                        p,
                        bn,
                        false,
                        sandbox,
                        world,
                        equipments,
                        units,
                        vits,
                        vfx,
                        active_effects,
                        mode,
                        tick,
                        &mut events,
                    );
                } else {
                    if is_instant {
                        vfx.push(TransientVfx {
                            kind: VfxKind::Tracer(if was_first_tick { p.emitter } else { 0 }),
                            pos: p.prev_pos,
                            end_pos: hit_p,
                            color: pdef.color_rgb,
                            radius: pdef.trail_radius.unwrap_or(0.02),
                            ttl: 0.06,
                            max_ttl: 0.06,
                        });
                    }
                    vfx.push(TransientVfx {
                        kind: VfxKind::ShieldImpact,
                        pos: hit_p,
                        end_pos: hit_p + bn * 0.2,
                        color: pdef.color_rgb,
                        radius: 0.2,
                        ttl: 0.15,
                        max_ttl: 0.15,
                    });
                }
                p.alive = false;
            }
        } else if let Some(wh) = world_hit {
            let mut object_response=None;
            let instance = if let Some(obj)=body_hit {
                if let Some(material) = obj.chassis.as_ref().and_then(|c| c.material) {
                    let contact = crate::impact_materials::ContactDamage {
                        object_type: 1,
                        material: material.into(),
                        shield_material: -1,
                        collision_damage: pdef.impact_damage.map_or(-1, |x| x as i32),
                        ..Default::default()
                    };
                    object_response=Some(crate::surface_hits::object_contact(
                        sandbox, p, contact, wh.pos, wh.normal, tick, &mut events.surface_hits,
                    ));
                }
                if let Some(index)=pdef.impact_damage {
                    let effect=&sandbox.damage_effects[index];
                    if obj.corpse_id != 0 {
                        if let Some(c) = world.corpses.iter().find(|c| c.corpse_id == obj.corpse_id) {
                            let mut seed = (*rng as u32).max(1);
                            let (_, cmd) = crate::corpse_response::eval_damage_impulse(
                                c, effect.instant_accel, sandbox.biped.acceleration_scale,
                                effect.flags, p.damage_scale, [dir.x, dir.y, dir.z],
                                [wh.pos.x, wh.pos.y, wh.pos.z], 0, 0, tick as i32, &mut seed, false, false, -1,
                            );
                            if let Some(cmd) = cmd { events.corpse_cmds.push(cmd); }
                        }
                    } else {
                        crate::rigid::submit(obj,wh.pos,dir,effect.instant_accel,&mut events.impulses);
                    }
                }
                obj.instance()
            } else {world.tris[wh.tri_idx as usize].instance};
            if instance > 0 {
                if let Some(damage) = pdef.impact_damage {
                    events.contacts.push((instance, p.owner, damage, p.damage_scale));
                }
            }
            // Dynamic colliders have no static BSP triangle to project onto.
            let surface = if body_hit.is_none() {
                Some(crate::surface_hits::resolve(sandbox, p, &world.tris[wh.tri_idx as usize],
                    wh, tick, &mut events.surface_hits))
            } else { object_response };
            if let Some(hit)=surface {
                p.impact=Some((hit.impact_material,hit.impact_created));
            }
            p.pos = wh.pos + wh.normal * 0.015;
            p.traveled += wh.t;
            let attach = surface.is_some_and(|h| h.response_type == crate::impact_materials::RESPONSE_ATTACH);
            let parent = body_hit.and_then(|o| o.chassis.as_ref()).filter(|_|attach)
                .map(|c| projectile_effects::Attachment::hull(c, p.pos, wh.normal));
            if attach && projectile_effects::attach(active_effects, &sandbox.projectile_effects,
                    p, p.pos, wh.normal, parent, tick, &mut events.surface_hits) {
                p.alive = false;
                continue;
            }
            if p.is_grenade {
                if surface.is_some_and(|h| {
                    matches!(
                        h.response_type,
                        crate::impact_materials::RESPONSE_FIZZLE
                            | crate::impact_materials::RESPONSE_FIZZLE_RICOCHET
                    )
                }) {
                    // source/items/projectiles.cpp:2633-2639 & 3314-3341:
                    // RESPONSE_FIZZLE (1) and RESPONSE_FIZZLE_RICOCHET (6) set action = 2,
                    // retiring the projectile without bouncing or detonating.
                    p.vel = Vec3::ZERO;
                    p.alive = false;
                } else if surface.is_some_and(|h|h.detonate) {
                    // projectile_collision selected immediate detonation. This includes
                    // the Firebomb's dry impact but excludes its submerged fizzle.
                    detonate_projectile(p, wh.normal, false, sandbox, world, equipments, units,
                        vits, vfx, active_effects, mode, tick, &mut events);
                    p.alive=false;
                } else if attach {
                    p.attachment = parent;
                    p.anchored = parent.is_none();
                    p.anchor_normal = wh.normal;
                    p.vel = Vec3::ZERO;
                    p.fuse_started = true;
                } else {
                    bounce(p,pdef,wh.normal);
                }
            } else {
                // projectile_collision resolves grazing angle, speed, material,
                // chance and the reflected velocity together with its effect.
                if let Some(hit) = surface.filter(|hit|hit.bounced) {
                    if pdef.detonation_damage.is_none() {
                        vfx.push(TransientVfx {
                            kind: VfxKind::Tracer(if was_first_tick { p.emitter } else { 0 }),
                            pos: p.prev_pos,
                            end_pos: wh.pos,
                            color: pdef.color_rgb,
                            radius: pdef.trail_radius.unwrap_or(0.02),
                            ttl: 0.08,
                            max_ttl: 0.08,
                        });
                    }
                    let [x,y,z] = hit.out_velocity;
                    p.vel = Vec3::new(x,y,z);
                    p.bounce_count = p.bounce_count.saturating_add(1);
                    if hit.response_type == crate::impact_materials::RESPONSE_BOUNCE_DUD {
                        p.damage_scale = 0.;
                    }
                    p.fuse_started = crate::source::timer_started(pdef.detonation_timer_starts.into(),
                        Some(wh.normal.z), p.vel == Vec3::ZERO, p.fuse_started, false);
                } else {
                    // An effect-only projectile can launch more projectiles, e.g.
                    // the Firebomb tertiary spawner. It has no blast damage.
                    if surface.is_some_and(|h|h.detonate &&
                        (h.detonation_effect.is_some() || pdef.detonation_damage.is_some())) ||
                        (surface.is_none() && pdef.detonation_damage.is_some()) {
                        detonate_projectile(
                            p,
                            wh.normal,
                            false,
                            sandbox,
                            world,
                            equipments,
                            units,
                            vits,
                            vfx,
                            active_effects,
                            mode,
                            tick,
                            &mut events,
                        );
                    } else {
                        vfx.push(TransientVfx {
                            kind: VfxKind::Tracer(if was_first_tick { p.emitter } else { 0 }),
                            pos: p.prev_pos,
                            end_pos: wh.pos,
                            color: pdef.color_rgb,
                            radius: pdef.trail_radius.unwrap_or(0.02),
                            ttl: 0.08,
                            max_ttl: 0.08,
                        });
                    }
                    p.alive = false;
                }
            }
        } else {
            // Free flight step.
            p.pos = p.pos + dir * max_t;
            p.traveled += max_t;
            let at_limit = pdef.maximum_range > 0.0 && p.traveled >= pdef.maximum_range;
            if at_limit && (pdef.detonation_damage.is_some() || sandbox.projectile_effects.has_range_effect(p.def_idx)) {
                // projectile_translate sets action 1 on distance_exceeded.
                detonate_projectile(p, -dir, false, sandbox, world, equipments, units,
                    vits, vfx, active_effects, mode, tick, &mut events);
                p.alive = false;
            } else if is_instant {
                vfx.push(TransientVfx {
                    kind: VfxKind::Tracer(if was_first_tick { p.emitter } else { 0 }),
                    pos: p.prev_pos,
                    end_pos: p.pos,
                    color: pdef.color_rgb,
                    radius: pdef.trail_radius.unwrap_or(0.02),
                    ttl: 0.06,
                    max_ttl: 0.06,
                });
                p.alive = false;
            } else if at_limit {
                p.alive = false;
            }
        }

        // Centralized fuse progression & detonation check after collision response.
        let below_minimum = pdef.minimum_velocity > 0. && p.vel.len_sq() < pdef.minimum_velocity.powi(2)
            && !p.anchored && p.attachment.is_none() && !was_first_tick && p.bounce_count > 0;
        if p.alive && (below_minimum || fuse_due)
        {
            detonate_projectile(
                p,
                Vec3::UP,
                false,
                sandbox,
                world,
                equipments,
                units,
                vits,
                vfx,
                active_effects,
                mode,
                tick,
                &mut events,
            );
            p.alive = false;
        }
    }

    projectiles.retain(|p| p.alive);

    // Step Needler supercombine & expiration timers, and purge dead-unit needles.
    attached_needles.retain(|n| units.iter().any(|u| u.id == n.target_unit && u.alive));
    let mut supercombine_targets: Vec<(usize, usize, usize)> = Vec::new();
    // projectile_translate runs two independent timers. Resetting a shard's
    // expiry on another attachment must not rewind its supercombine check.
    for i in 0..attached_needles.len() {
        let n = &mut attached_needles[i];
        let (tid, owner, pidx) = (n.target_unit, n.owner, n.proj_def_idx);
        let pdef = &sandbox.projectiles[pidx];
        n.timer += DT;
        n.super_timer += DT / pdef.super_det_time.max(DT);
        if n.checked || n.super_timer < 1.0 { continue; }
        n.checked = true;
        let count = attached_needles.iter()
            .filter(|x| x.target_unit == tid && x.proj_def_idx == pidx).count();
        // projectile_check_for_supercombine, local multiplayer branch.
        if count > usize::from(pdef.super_det_count)
            && !supercombine_targets.iter().any(|&(u, _, _)| u == tid) {
            supercombine_targets.push((tid, owner, pidx));
        }
    }
    attached_needles.retain(|n| n.timer < sandbox.projectiles[n.proj_def_idx].timer[1]);
    for (uid, owner, pidx) in supercombine_targets {
        attached_needles.retain(|n| n.target_unit != uid);
        if let Some(u) = units.iter().find(|u| u.id == uid && u.alive) {
            let pdef = &sandbox.projectiles[pidx];
            let center = u.pos + Vec3::new(0.0, 0.0, u.height * 0.5);
            crate::surface_hits::detonate(sandbox,world,pidx,center,Vec3::ZERO,Vec3::UP,
                true,false,true,None,uid as u32 ^ tick,0,tick,&mut events.surface_hits);
            if can_damage(sandbox, mode, Some(owner), uid, units) {
                if let Some(didx) = pdef.super_det_attached_damage {
                    let att_mult = vits.get(owner).and_then(|v| v.resolved).map_or(1.0, |r| r.damage_modifier);
                    let outcome = apply_damage(
                        &mut vits[uid],
                        &sandbox.biped,
                        &sandbox.damage_effects[didx],
                        att_mult,
                        false,
                        false,
                        Some(owner),
                        0.0,
                        tick,
                    );
                    if outcome.shield_damage > 0.0 && !snapshots_are_allies(sandbox, mode, owner, uid, units) {
                        crate::damage::apply_vampirism(&mut vits[owner], outcome.shield_damage);
                    }
                    events.hits.push((uid, Some(owner), outcome));
                    if outcome.killed {
                        vits[uid].death_reporting[0] = pdef.reporting_type;
                        events.kills.push((uid, Some(owner), Some("Needler".to_string())));
                    }
                }
            }
            if let Some(sdidx) = pdef.super_detonation_damage {
                apply_radial_damage(
                    center,
                    owner,
                    Some("Needler"),
                    &sandbox.damage_effects[sdidx],
                    &sandbox.biped,
                    sandbox,
                    world,
                    equipments,
                    units,
                    vits,
                    mode,
                    tick,
                    &mut events,
                );
            }
            vfx.push(TransientVfx {
                kind: VfxKind::Supercombine,
                pos: center,
                end_pos: center,
                color: [0.95, 0.3, 0.9],
                radius: 1.25,
                ttl: 0.35,
                max_ttl: 0.35,
            });
        }
    }

    projectile_effects::advance(active_effects, projectiles, next_proj_id,
        &mut (*rng as u32), sandbox, world, equipments, units, vehicles.objects, vits, mode, tick, &mut events);

    events
}

#[inline]
// projectiles.cpp projectile_collision, default solid material. Attachment
// responses have already been handled before the reflection branch.
fn bounce(p:&mut Projectile, def:&crate::sandbox::ProjectileDef, normal:Vec3) {
    p.bounce_count=p.bounce_count.saturating_add(1);
    let stopped=crate::source::reflect(&mut p.vel,normal,
        def.default_bounce_parallel,def.default_bounce_perp,p.bounce_count);
    p.fuse_started = crate::source::timer_started(def.detonation_timer_starts.into(),
        Some(normal.z),stopped,p.fuse_started,false);
    if stopped {
        p.anchored=true;
        p.anchor_normal=normal;
    }
}

#[allow(clippy::too_many_arguments)]
fn detonate_projectile(
    p: &Projectile,
    normal: Vec3,
    attached: bool,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    equipments: &mut [DeployedEquipment],
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    vfx: &mut Vec<TransientVfx>,
    active_effects: &mut Vec<Active>,
    mode: u32,
    tick: u32,
    events: &mut ProjectileStepEvents,
) {
    let pdef = &sandbox.projectiles[p.def_idx];
    let fx=crate::surface_hits::detonate(sandbox,world,p.def_idx,p.pos,p.vel,normal,
        p.attachment.is_some(),p.anchored,false,p.impact,
        p.id,p.bounce_count,tick,&mut events.surface_hits);
    if fx.detonation>=0 {
        let vec=|[x,y,z]:[f32;3]|Vec3::new(x,y,z);
        let origin=Origin {position:p.pos,forward_point:vec(fx.forward_point),
                           normal,forward:vec(fx.forward)};
        sandbox.projectile_effects.activate(active_effects,fx.detonation as usize,origin,
            p.owner,p.team,&p.source_name,None);
    }

    if attached {
        if let Some(uid) = p.attached_unit() {
            if can_damage(sandbox, mode, Some(p.owner), uid, units) {
                if let Some(didx) = pdef.attached_detonation_damage {
                    let att_mult = vits.get(p.owner).and_then(|v| v.resolved).map_or(1.0, |r| r.damage_modifier);
                    let outcome = apply_damage(
                        &mut vits[uid],
                        &sandbox.biped,
                        &sandbox.damage_effects[didx],
                        att_mult,
                        false,
                        false,
                        Some(p.owner),
                        0.0,
                        tick,
                    );
                    if outcome.shield_damage > 0.0 && !snapshots_are_allies(sandbox, mode, p.owner, uid, units) {
                        crate::damage::apply_vampirism(&mut vits[p.owner], outcome.shield_damage);
                    }
                    events.hits.push((uid, Some(p.owner), outcome));
                    if outcome.killed {
                        // projectiles.cpp::projectile_detonate, attached target.
                        vits[uid].death_reporting = [pdef.reporting_type, 2];
                        events.kills.push((uid, Some(p.owner), Some(p.source_name.clone())));
                    }
                }
            }
        }
    }

    let effect = pdef.boarding_damage.filter(|_| p.boarding_charge()).or(pdef.detonation_damage);
    if let Some(didx) = effect {
        apply_radial_damage(
            p.pos,
            p.owner,
            Some(&p.source_name),
            &sandbox.damage_effects[didx],
            &sandbox.biped,
            sandbox,
            world,
            equipments,
            units,
            vits,
            mode,
            tick,
            events,
        );
    }

    // A secondary spawner has no light or blast of its own.
    if !p.is_grenade && effect.is_none() && pdef.flash.is_none() { return; }

    let expl_r = pdef
        .detonation_damage
        .map_or(1.0, |i| sandbox.damage_effects[i].radius[1].max(0.75));
    vfx.push(TransientVfx {
        kind: VfxKind::Explosion,
        pos: p.pos,
        end_pos: p.pos,
        color: pdef.flash.map_or(pdef.color_rgb,|v| v.color),
        radius: pdef.flash.map_or(expl_r,|v| v.radius),
        ttl: pdef.flash.map_or(0.35,|v| v.lifetime),
        max_ttl: pdef.flash.map_or(0.35,|v| v.lifetime),
    });
}

#[allow(clippy::too_many_arguments)]
pub fn apply_radial_damage(
    center: Vec3,
    owner: usize,
    source_name: Option<&str>,
    dmg: &DamageEffectDef,
    cfg: &BipedConfig,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    equipments: &mut [DeployedEquipment],
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    mode: u32,
    tick: u32,
    events: &mut ProjectileStepEvents,
) {
    // The source uses NONE for unowned explosions (e.g. an armed Assault bomb).
    let attacker = (owner != usize::MAX).then_some(owner);
    let max_r = dmg.radius[1].max(dmg.emp_radius);
    if let Some(&damage) = sandbox.dmg_path_to_idx.get(&dmg.path) {
        events.blasts.push((center, owner, damage));
    }
    if max_r <= 0.0 {
        return;
    }
    // Damage destructible deployed equipment within blast radius.
    for body in &world.dynamic {
        if body.corpse_id != 0 { continue; }
        let point=body.center();
        let dist=(point.dist(center)-body.radius).max(0.);
        if dist<max_r && world.has_los(center,point) {
            let dir=(point-center).normalize_or_zero();
            crate::rigid::submit(body,point,dir,dmg.instant_accel,&mut events.impulses);
        }
    }
    let mut aoe_seed = tick.wrapping_mul(1664525).wrapping_add(1013904223).max(1);
    for corpse in &world.corpses {
        let com = Vec3::new(corpse.pelvis_com[0], corpse.pelvis_com[1], corpse.pelvis_com[2]);
        if !world.has_los(center + Vec3::new(0.0, 0.0, 0.05), com) { continue; }
        if let Some((_, _, Some(cmd))) = crate::corpse_response::eval_area_effect(
            corpse, [center.x, center.y, center.z], [0.0; 3], 0.0, 0.0,
            dmg.radius[0], dmg.radius[1], dmg.aoe_core_radius, dmg.effect_flags,
            dmg.instant_accel, cfg.acceleration_scale, dmg.flags,
            None, 0, 0, tick as i32, &mut aoe_seed,
        ) {
            events.corpse_cmds.push(cmd);
        }
    }
    for eq in equipments.iter_mut() {
        if !eq.alive {
            continue;
        }
        let eq_c = eq.pos + Vec3::new(0.0, 0.0, 0.35);
        let dist = eq_c.dist(center);
        if dist <= max_r && world.has_los(center + Vec3::new(0.0, 0.0, 0.05), eq_c) {
            let scale = radial_damage_scale(dmg, dist);
            let amt = dmg.damage_upper[1].max(dmg.damage_lower) * scale;
            if amt > 0.0 {
                if eq.shield_hp > 0.0 {
                    eq.shield_hp = (eq.shield_hp - amt).max(0.0);
                } else {
                    eq.body_hp = (eq.body_hp - amt).max(0.0);
                }
            }
        }
    }
    for u in units {
        if !u.alive {
            continue;
        }
        if dmg.does_not_hurt_owner && u.id == owner {
            continue;
        }
        if !can_damage(sandbox, mode, attacker, u.id, units) {
            continue;
        }
        let u_center = u.pos + Vec3::new(0.0, 0.0, u.height * 0.5);
        let dist = u_center.dist(center);
        if dmg.emp && dmg.emp_radius > 0.0 && dist >= dmg.emp_radius {
            continue;
        }
        if dist > max_r {
            continue;
        }
        if !world.has_los(center + Vec3::new(0.0, 0.0, 0.05), u_center) {
            continue;
        }
        // Only active Bubble Shield or Deployable Cover (instantcover) blocks explosion LOS.
        let mut blocked_by_barrier = false;
        for eq in equipments.iter() {
            if !eq.alive {
                continue;
            }
            let edef = &sandbox.equipment[eq.equip_idx];
            if edef.id == "bubbleshield" {
                if eq.shield_hp <= 0.0 && eq.body_hp <= 0.0 {
                    continue;
                }
                let r = edef.radius;
                let c_in = center.dist(eq.pos) <= r;
                let u_in = u_center.dist(eq.pos) <= r;
                if !(c_in && u_in) {
                    let m = center - eq.pos;
                    let seg = u_center - center;
                    let slen = seg.len();
                    if slen > 1e-4 {
                        let sdir = seg * (1.0 / slen);
                        let b = m.dot(sdir);
                        let c = m.len_sq() - r * r;
                        let disc = b * b - c;
                        if disc >= 0.0 {
                            let s = disc.sqrt();
                            let t1 = -b - s;
                            let t2 = -b + s;
                            if (t1 >= 0.0 && t1 <= slen) || (t2 >= 0.0 && t2 <= slen) {
                                blocked_by_barrier = true;
                                break;
                            }
                        }
                    }
                }
            } else if edef.id == "instantcover" && eq.shield_hp > 0.0 {
                let barrier_c = eq.pos + Vec3::new(0.0, 0.0, 0.55);
                let r = edef.radius.max(0.85);
                let seg = u_center - center;
                let slen = seg.len();
                if slen > 1e-4 {
                    let sdir = seg * (1.0 / slen);
                    if let Some(ht) = ray_sphere_entry(center, sdir, barrier_c, r, slen) {
                        let hit_p = center + sdir * ht;
                        let n = (hit_p - barrier_c).normalize_or_zero();
                        if n.dot(eq.forward) > -0.2 {
                            blocked_by_barrier = true;
                            break;
                        }
                    }
                }
            }
        }
        if blocked_by_barrier {
            continue;
        }
        let att_mult = vits.get(owner).and_then(|v| v.resolved).map_or(1.0, |r| r.damage_modifier);
        let scale = radial_damage_scale(dmg, dist) * att_mult;
        if scale <= 0.0 {
            continue;
        }
        let dir_rad = (center.y - u_center.y).atan2(center.x - u_center.x);
        let dv=crate::source::damage_velocity(dmg.instant_accel,cfg.acceleration_scale,true);
        if dv>0.0 { events.accelerations.push((u.id,(u_center-center).normalize_or_zero()*dv)); }
        let outcome = apply_damage(
            &mut vits[u.id],
            cfg,
            dmg,
            scale,
            false,
            false,
            attacker,
            dir_rad,
            tick,
        );
        if outcome.shield_damage > 0.0 {
            if let Some(att) = attacker {
                if !snapshots_are_allies(sandbox, mode, att, u.id, units) {
                    crate::damage::apply_vampirism(&mut vits[att], outcome.shield_damage);
                }
            }
        }
        events.hits.push((u.id, attacker, outcome));
        if outcome.killed {
            events
                .kills
                .push((u.id, attacker, source_name.map(|s| s.to_string())));
        }
    }
}

/// Gravity Hammer AoE wave + free projectile deflection (damage.cpp:1026-1071, projectiles.cpp:787-800).
#[allow(clippy::too_many_arguments)]
pub fn apply_gravity_hammer_wave(
    origin: Vec3,
    forward: Vec3,
    owner: usize,
    dmg: &DamageEffectDef,
    cfg: &BipedConfig,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    equipments: &mut [DeployedEquipment],
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    projectiles: &mut [Projectile],
    vfx: &mut Vec<TransientVfx>,
    mode: u32,
    tick: u32,
) -> ProjectileStepEvents {
    let mut events = ProjectileStepEvents::default();
    crate::surface_hits::burst(sandbox, "gravity_hammer", origin, forward,
        owner as u32, tick, &mut events.surface_hits);
    let max_r = dmg.radius[1].max(1.5);
    apply_radial_damage(
        origin,
        owner,
        Some("Gravity Hammer"),
        dmg,
        cfg,
        sandbox,
        world,
        equipments,
        units,
        vits,
        mode,
        tick,
        &mut events,
    );

    // Deflect eligible free projectiles additively, preserving existing momentum.
    for p in projectiles.iter_mut() {
        if !p.alive || p.attachment.is_some() || p.anchored {
            continue;
        }
        let delta = p.pos - origin;
        let dist = delta.len();
        if dist <= max_r && delta.dot(forward) > -0.2 {
            let falloff = (1.0 - dist / max_r).clamp(0.2, 1.0);
            let push_dir = (forward * 0.65 + delta.normalize_or_zero() * 0.35).normalize_or_zero();
            let impulse = 18.0 * falloff;
            p.vel = p.vel + push_dir * impulse + Vec3::new(0.0, 0.0, 1.5 * falloff);
        }
    }

    vfx.push(TransientVfx {
        kind: VfxKind::HammerWave,
        pos: origin,
        end_pos: origin + forward * max_r,
        color: [0.65, 0.85, 1.0],
        radius: max_r,
        ttl: 0.25,
        max_ttl: 0.25,
    });
    events
}

#[derive(Clone, Debug, Default)]
pub struct EquipmentStepEvents {
    pub regen_units: Vec<usize>,
    pub flare_intensity: Vec<(usize, f32)>,
    pub proj_events: ProjectileStepEvents,
    pub active_effects: Vec<Active>,
}

#[allow(clippy::too_many_arguments)]
pub fn step_equipment(
    equipments: &mut Vec<DeployedEquipment>,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    units: &[UnitSnapshot],
    vits: &mut [Vitality],
    projectiles: &mut Vec<Projectile>,
    vfx: &mut Vec<TransientVfx>,
    next_proj_id: &mut u32,
    mode: u32,
    tick: u32,
) -> EquipmentStepEvents {
    let mut events = EquipmentStepEvents::default();
    let trigger = |eq:&DeployedEquipment, key:&str,events:&mut EquipmentStepEvents| {
        crate::surface_hits::burst(sandbox, key, eq.pos, Vec3::UP,
            eq.id, tick, &mut events.proj_events.surface_hits);
        if let Some(effects)=sandbox.burst_effects.get(key) {
            for &effect in effects {
                sandbox.projectile_effects.activate(&mut events.active_effects,effect as usize,
                    Origin::at(eq.pos,Vec3::UP),eq.owner,eq.team,&sandbox.equipment[eq.equip_idx].id,None);
            }
        }
    };

    for ei in 0..equipments.len() {
        if !equipments[ei].alive {
            continue;
        }
        let edef = &sandbox.equipment[equipments[ei].equip_idx];
        equipments[ei].age += DT;
        // equipment.cpp case 3 uses the activation tick and a strict > comparison.
        // The jammer still registers in case 4 on its final active tick.
        if (edef.id != "jammer" && equipments[ei].age >= equipments[ei].duration) || equipments[ei].body_hp <= 0.0 {
            let eq_pos = equipments[ei].pos;
            let eq_owner = equipments[ei].owner;
            if edef.id == "powerdrain" || (edef.id == "tripmine" && equipments[ei].body_hp <= 0.0) {
                let is_mine = edef.id == "tripmine";
                if let Some(didx) = edef.damage_effect {
                    let mut dummy_eq = Vec::new();
                    apply_radial_damage(
                        eq_pos,
                        eq_owner,
                        Some(if is_mine { "Trip Mine" } else { "Power Drain" }),
                        &sandbox.damage_effects[didx],
                        &sandbox.biped,
                        sandbox,
                        world,
                        &mut dummy_eq,
                        units,
                        vits,
                        mode,
                        tick,
                        &mut events.proj_events,
                    );
                    trigger(&equipments[ei], &edef.id, &mut events);
                    vfx.push(TransientVfx {
                        kind: VfxKind::Explosion,
                        pos: eq_pos,
                        end_pos: eq_pos,
                        color: if is_mine { [1.0, 0.55, 0.2] } else { [0.3, 0.55, 1.0] },
                        radius: if is_mine { 3.5 } else { 1.75 },
                        ttl: if is_mine { 0.4 } else { 0.35 },
                        max_ttl: if is_mine { 0.4 } else { 0.35 },
                    });
                }
            }
            equipments[ei].alive = false;
            continue;
        }

        // Settle deployed equipment onto floor.
        if !equipments[ei].grounded {
            equipments[ei].vel.z -= crate::sandbox::GRAVITY * DT;
            let disp = equipments[ei].vel * DT;
            let res = world.resolve_capsule(
                equipments[ei].pos,
                disp,
                0.15,
                0.30,
                0.5,
                0.0,
            );
            equipments[ei].pos = res.feet;
            equipments[ei].vel = res.vel * TICK_HZ;
            if res.grounded {
                equipments[ei].grounded = true;
                equipments[ei].vel = Vec3::ZERO;
            }
        }

        match edef.id.as_str() {
            "regenerator" => {
                for u in units {
                    if u.alive && u.pos.dist(equipments[ei].pos) <= edef.radius {
                        events.regen_units.push(u.id);
                    }
                }
            }
            "powerdrain" => {
                if equipments[ei].pulse_cooldown > 0.0 {
                    equipments[ei].pulse_cooldown -= DT;
                } else {
                    equipments[ei].pulse_cooldown = 0.5;
                    if let Some(didx) = edef.field_damage_effect {
                        let mut dummy_eq = Vec::new();
                        apply_radial_damage(
                            equipments[ei].pos,
                            equipments[ei].owner,
                            Some("Power Drain"),
                            &sandbox.damage_effects[didx],
                            &sandbox.biped,
                            sandbox,
                            world,
                            &mut dummy_eq,
                            units,
                            vits,
                            mode,
                            tick,
                            &mut events.proj_events,
                        );
                    }
                }
            }
            "tripmine" => {
                if equipments[ei].age >= equipments[ei].arm_time {
                    let triggered = units.iter().any(|u| {
                        u.alive
                            && u.pos.dist(equipments[ei].pos) <= edef.radius
                            && u.vel.len() >= edef.trigger_velocity
                    });
                    if triggered {
                        equipments[ei].tripmine_ticks = equipments[ei].tripmine_ticks.saturating_add(1).min(254);
                        if f32::from(equipments[ei].tripmine_ticks) * DT > edef.trigger_time {
                            if let Some(didx) = edef.damage_effect {
                                let mut dummy_eq = Vec::new();
                                apply_radial_damage(
                                    equipments[ei].pos,
                                    equipments[ei].owner,
                                    Some("Trip Mine"),
                                    &sandbox.damage_effects[didx],
                                    &sandbox.biped,
                                    sandbox,
                                    world,
                                    &mut dummy_eq,
                                    units,
                                    vits,
                                    mode,
                                    tick,
                                    &mut events.proj_events,
                                );
                            }
                            trigger(&equipments[ei], "tripmine", &mut events);
                            vfx.push(TransientVfx {
                                kind: VfxKind::Explosion,
                                pos: equipments[ei].pos,
                                end_pos: equipments[ei].pos,
                                color: [1.0, 0.55, 0.2],
                                radius: 3.5,
                                ttl: 0.4,
                                max_ttl: 0.4,
                            });
                            equipments[ei].alive = false;
                        }
                    } else {
                        equipments[ei].tripmine_ticks = 0;
                    }
                }
            }
            "superflare" => {
                if equipments[ei].age >= equipments[ei].arm_time {
                    for u in units {
                        if !u.alive {
                            continue;
                        }
                        let eye = u.pos + Vec3::new(0.0, 0.0, u.height * 0.85);
                        let delta = equipments[ei].pos - eye;
                        let dist = delta.len();
                        if dist <= 12.0 && dist > 0.05 && world.has_los(eye, equipments[ei].pos) {
                            let fwd = Vec3::new(u.yaw.cos(), u.yaw.sin(), 0.0);
                            let facing = (delta * (1.0 / dist)).dot(fwd).max(0.0);
                            let falloff = (1.0 - dist / 12.0).clamp(0.0, 1.0);
                            let intensity = (facing * falloff * 1.2).min(1.0);
                            if intensity > 0.02 {
                                events.flare_intensity.push((u.id, intensity));
                            }
                        }
                    }
                }
            }
            "autoturret" => {
                if equipments[ei].age >= equipments[ei].arm_time {
                    if equipments[ei].turret_cooldown > 0.0 {
                        equipments[ei].turret_cooldown -= DT;
                    } else if let Some(pidx) = edef.turret_projectile {
                        let muzzle = equipments[ei].pos + Vec3::new(0.0, 0.0, 0.65);
                        let mut best: Option<(usize, Vec3, f32)> = None;
                        for u in units {
                            if !u.alive || u.id == equipments[ei].owner || !can_damage(sandbox, mode, Some(equipments[ei].owner), u.id, units) {
                                continue;
                            }
                            let target_pt = u.pos + Vec3::new(0.0, 0.0, u.height * 0.55);
                            let d = muzzle.dist(target_pt);
                            if d <= edef.radius && world.has_los(muzzle, target_pt) {
                                if best.map_or(true, |(_, _, bd)| d < bd) {
                                    best = Some((u.id, target_pt, d));
                                }
                            }
                        }
                        equipments[ei].turret_emitting = best.is_some();
                        if let Some((tid, tpt, _)) = best {
                            let dir = (tpt - muzzle).normalize_or_zero();
                            let pdef = &sandbox.projectiles[pidx];
                            let id = *next_proj_id;
                            *next_proj_id = next_proj_id.wrapping_add(1);
                            projectiles.push(Projectile {
                                emitter: 0,
                                id,
                                def_idx: pidx,
                                owner: equipments[ei].owner,
                                team: equipments[ei].team,
                                source_name: "Auto-Turret".to_string(),
                                pos: muzzle,
                                prev_pos: muzzle,
                                vel: dir * pdef.initial_velocity.max(100.0),
                                age: 0.0,
                                traveled: 0.0,
                                phantom_flags: 0,
                                fuse_started: false,
                                fuse: Default::default(),
                                attachment: None,
                                anchored: false,
                                anchor_normal: Vec3::UP, impact: None,
                                target: Some(crate::targeting::Target::Unit(tid)),
                                is_grenade: false,
                                owner_predicts: false,
                                grenade_idx: None,
                                damage_scale: 1.0,
                                bounce_count: 0,
                                alive: true,
                            });
                            equipments[ei].turret_cooldown = 0.15;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut effect_seed = tick;
    projectile_effects::advance(&mut events.active_effects,projectiles,next_proj_id,
        &mut effect_seed,sandbox,world,equipments,units,&[],vits,mode,tick,&mut events.proj_events);
    equipments.retain(|e| e.alive);
    events
}
