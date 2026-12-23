//! Exact Halo 3 vitality pools, shields/body recharge, overshield, bleedthrough,
//! headshot, back-smack, melee lunge, and sword clash rules.

use crate::clock::TICK_HZ;
use crate::math::Vec3;
use crate::powerup_traits::{self, sim_tick_to_game_time, PowerupScheduleState, PowerupTraitConfig};
use crate::swat::PowerupFlavor;
use crate::sandbox::{BipedConfig, DamageEffectDef};

#[derive(Clone, Debug)]
pub struct Vitality {
    pub lethal_damage: bool,
    pub death_mod: crate::scripted_slayer::DamageMod,
    /// s_melee_damage_reporting_info's type and modifier, packed at the
    /// notification boundary (units.cpp, damage.cpp and projectiles.cpp).
    pub death_reporting: [u8; 2],
    pub traits: Option<crate::swat::SwatPlayerTraits>,
    pub resolved: Option<crate::swat::ResolvedPlayerTraits>,
    pub shield: f32,
    pub body: f32,
    pub shield_max: f32,
    pub body_max: f32,
    pub shield_stun_ticks: u16,
    pub body_stun_ticks: u16,
    pub shield_damage_flags: u32,
    pub shield_flash: f32,
    pub shield_pop: f32,
    pub shield_pop_pending: bool,
    pub unzoom_pending: bool,
    pub powerup_schedule: PowerupScheduleState,
    pub active_powerup: Option<PowerupFlavor>,
    pub powerup_remaining_ticks: u32,
    pub camo: crate::source::Camouflage,
    pub burning_ticks: u16,
    pub burning_attacker: Option<usize>,
    pub burning_weapon: &'static str,
    pub last_attacker: Option<usize>,
    pub last_damage_tick: u32,
    pub last_damage_dir: f32,
    pub was_recharging: bool,
}

impl Vitality {
    pub fn spawn(cfg: &BipedConfig, config: &PowerupTraitConfig, initial: bool, tick: u32) -> Self {
        Self::spawn_ranked(cfg, config, initial, tick, false)
    }

    pub(crate) fn spawn_ranked(cfg: &BipedConfig, config: &PowerupTraitConfig, initial: bool, tick: u32, leader: bool) -> Self {
        let mut v = Self::new(cfg);
        let init = config.init_on_spawn(&mut v.powerup_schedule, leader, initial, sim_tick_to_game_time(tick));
        v.traits = Some(init.traits);
        v.resolved = Some(init.resolved);
        v.shield = init.shield_vitality;
        v
    }

    pub fn pickup_powerup(&mut self, flavor: i32, tick: u32) {
        if let Some(flavor) = powerup_traits::flavor_from_index(flavor) {
            let mut stun = self.shield_stun_ticks as i16;
            self.powerup_schedule.pickup(flavor, sim_tick_to_game_time(tick), Some(&mut stun));
            self.shield_stun_ticks = stun.max(0) as u16;
        }
    }

    /// game_engine_update_player, before object updates. The game recomposes
    /// the whole trait set every tick, including when a different color wins.
    pub fn update_player_traits(&mut self, config: &PowerupTraitConfig, leader: bool, tick: u32) -> bool {
        let update = config.update_player(
            self.traits.as_ref(), &mut self.powerup_schedule, Some(&mut self.shield),
            Some(&mut self.camo), leader, true, sim_tick_to_game_time(tick),
        );
        self.traits = Some(update.traits);
        self.resolved = Some(update.resolved);
        self.active_powerup = update.active_powerup;
        self.powerup_remaining_ticks = update.powerup_remaining_ticks;
        update.camo_disabled_event
    }

    pub fn has_shields(&self) -> bool {
        self.resolved.is_none_or(|r| r.has_shield())
    }

    // source/objects/damage.cpp:3018 (object_deplete_shield_internal):
    // Transition into _damage_shield_depleted and queue shield_collapse.effect
    // once per depletion whenever the unit has shields (maximum_shield_vitality > 0).
    pub fn deplete_shield(&mut self) -> bool {
        if self.shield_damage_flags & powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED != 0 {
            return false;
        }
        self.shield = 0.0;
        self.shield_damage_flags |= powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED;
        if self.has_shields() && self.shield_max > 0.0 {
            self.shield_pop = 1.0;
            self.shield_pop_pending = true;
            true
        } else {
            false
        }
    }

    pub fn tracker_enabled(&self) -> bool {
        self.resolved.is_none_or(|r| i32::from(r.motion_tracker_mode) != crate::jammer::MotionTrackerMode::Off as i32)
    }

    pub fn new(cfg: &BipedConfig) -> Self {
        Self {
            traits: None,
            resolved: None,
            shield: 1.0,
            body: 1.0,
            shield_max: cfg.shield_max,
            body_max: cfg.body_max,
            shield_stun_ticks: 0,
            body_stun_ticks: 0,
            shield_damage_flags: 0,
            shield_flash: 0.0,
            shield_pop: 0.0,
            shield_pop_pending: false,
            unzoom_pending: false,
            powerup_schedule: Default::default(),
            active_powerup: None,
            powerup_remaining_ticks: 0,
            camo: Default::default(),
            burning_ticks: 0,
            burning_attacker: None,
            burning_weapon: "Flamethrower",
            last_attacker: None,
            lethal_damage: false,
            death_mod: Default::default(),
            death_reporting: [0, 0],
            last_damage_tick: 0,
            last_damage_dir: 0.0,
            was_recharging: false,
        }
    }

    #[inline]
    pub fn alive(&self) -> bool {
        self.body > 0.0
    }

    #[inline]
    pub fn shield_points(&self) -> f32 {
        self.shield * self.shield_max
    }

    #[inline]
    pub fn body_points(&self) -> f32 {
        self.body * self.body_max
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct VitalityEvents {
    pub recharge_started: bool,
    pub shield_full: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DamageOutcome {
    /// Section damage before remaining vitality clamps the body loss.
    pub scaled_body_damage: f32,
    pub shield_damage: f32,
    pub body_damage: f32,
    pub shield_broke: bool,
    pub headshot_kill: bool,
    pub backsmack_kill: bool,
    pub killed: bool,
}

pub fn step_vitality(
    v: &mut Vitality,
    cfg: &BipedConfig,
    in_regenerator: bool,
    dt: f32,
) -> VitalityEvents {
    // Visual effects keep updating on a dead unit, even when the health
    // and shield simulation below is inactive.
    v.shield_flash = (v.shield_flash - 4.0 * dt).max(0.0);
    v.shield_pop = (v.shield_pop - 2.5 * dt).max(0.0);

    v.camo.step();

    let mut events = VitalityEvents::default();
    if !v.alive() {
        return events;
    }

    if in_regenerator {
        // equipment.cpp:697-716: regenerator clears shield & body stun directly.
        v.shield_stun_ticks = 0;
        v.body_stun_ticks = 0;
    }

    // Both pools share the damage flags and the original object's stun timers.
    let mut shield = powerup_traits::ShieldUpdateState::new(
        v.shield, v.shield_max, v.shield_stun_ticks as i16, v.shield_damage_flags,
    );
    let mut body = powerup_traits::BodyUpdateState {
        vitality: v.body,
        maximum: v.body_max,
        recharge_rate: if cfg.body_recharge_time > 0. { cfg.body_recharge_time.recip() } else { 0. },
        recharge_fraction: cfg.body_recharge_fraction,
        stun: v.body_stun_ticks as i16,
        padding: 0,
    };
    let result = powerup_traits::step_vitality_pools(
        v.traits.as_ref(), &mut shield, cfg.shield_recharge_time, cfg.damage_info_flags, Some(&mut body),
    );
    v.shield = shield.shield_vitality;
    v.shield_stun_ticks = shield.shield_stun_ticks.max(0) as u16;
    v.shield_damage_flags = shield.damage_flags;
    v.body = body.vitality;
    v.body_stun_ticks = body.stun.max(0) as u16;
    v.was_recharging = shield.damage_flags & powerup_traits::DAMAGE_FLAG_SHIELD_CHARGING != 0;
    events.recharge_started = result.recharge_started();
    events.shield_full = result.shield_full();
    events
}

#[inline]
pub fn radial_damage_scale(dmg: &DamageEffectDef, dist: f32) -> f32 {
    if dmg.dont_scale_by_distance {
        return 1.0;
    }
    let r0 = dmg.radius[0];
    let r1 = dmg.radius[1];
    if r1 <= 0.0 {
        return 1.0;
    }
    if dist > r1 {
        return 0.0;
    }
    let hi = dmg.damage_upper[1];
    if hi <= 0.0 {
        return 0.0;
    }
    if dist <= r0 || r1 <= r0 {
        return 1.0;
    }
    let t = ((dist - r0) / (r1 - r0)).clamp(0.0, 1.0);
    let val = hi + (dmg.damage_lower - hi) * t;
    (val / hi).max(0.0)
}

#[allow(clippy::too_many_arguments)]
pub fn apply_damage(
    v: &mut Vitality,
    cfg: &BipedConfig,
    dmg: &DamageEffectDef,
    scale: f32,
    hit_head: bool,
    is_backsmack: bool,
    attacker: Option<usize>,
    hit_dir_rad: f32,
    tick: u32,
) -> DamageOutcome {
    let mut out = DamageOutcome::default();
    if !v.alive() || scale <= 0.0 {
        return out;
    }

    if is_backsmack && dmg.side_effect == 2 {
        v.body = 0.0;
        // source/objects/damage.cpp:4552 -> object_kill:1190 -> object_deplete_shield_internal:3018
        if v.shield > 0.0 {
            out.shield_broke = v.deplete_shield();
        } else {
            v.shield_damage_flags |= powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED;
        }
        v.last_attacker = attacker;
        v.last_damage_tick = tick;
        v.last_damage_dir = hit_dir_rad;
        v.death_mod = crate::scripted_slayer::DamageMod::Assassination;
        v.death_reporting = [3, 2];
        out.backsmack_kill = true;
        out.killed = true;
        return out;
    }

    let base_dmg = if dmg.damage_upper[1] > 0.0 {
        dmg.damage_upper[1]
    } else {
        dmg.damage_lower
    };
    let raw_d = base_dmg * scale;
    if raw_d <= 0.0 {
        return out;
    }

    let ignores_resistance = dmg.flags & 0x100000 != 0;
    let shield_factor = v.traits.as_ref().map_or(1., |t| {
        powerup_traits::shield_damage_resistance_multiplier(t, ignores_resistance)
    });
    if shield_factor == 0. && v.traits.is_some_and(|t| t.scale_body_damage(raw_d, ignores_resistance) == 0.) {
        return out;
    }
    let shield_stun = v.traits.as_ref().map_or_else(
        || (cfg.shield_stun_time * TICK_HZ).round() as u16,
        |t| powerup_traits::shield_stun_ticks_for_traits(t, cfg.shield_stun_time),
    );
    if dmg.emp {
        let prev_s = v.shield;
        if prev_s > 0.0 && !dmg.bypass_shields {
            let f_s = dmg.shield_mult.max(1.0) * shield_factor;
            let s_new = (prev_s - raw_d * f_s / v.shield_max).max(0.0);
            out.shield_damage = (prev_s - s_new) * v.shield_max;
            v.shield = s_new;
            if v.shield == 0.0 {
                out.shield_broke = v.deplete_shield();
            }
        }
        if out.shield_damage > 0.0 {
            v.unzoom_pending = true;
        }
        v.shield_stun_ticks = shield_stun;
        if v.has_shields() { v.shield_flash = 1.0; }
        v.was_recharging = false;
        v.camo.ding(dmg.camo_damage, 0.);
        v.last_attacker = attacker;
        v.last_damage_tick = tick;
        v.last_damage_dir = hit_dir_rad;
        return out;
    }

    let overflow = if v.shield > 0.0 && !dmg.bypass_shields {
        let f_s = dmg.shield_mult * shield_factor;
        if f_s > 1e-6 {
            let old_s = v.shield;
            let s_new = old_s - raw_d * f_s / v.shield_max;
            if s_new <= 0.0 {
                out.shield_damage = old_s * v.shield_max;
                out.shield_broke = v.deplete_shield();
                if v.shield_damage_flags & powerup_traits::DAMAGE_FLAG_SHIELD_OVER_CHARGING != 0 {
                    0.0
                } else {
                    ((-s_new) * v.shield_max / f_s).max(0.0)
                }
            } else {
                out.shield_damage = (old_s - s_new) * v.shield_max;
                v.shield = s_new;
                0.0
            }
        } else {
            0.0
        }
    } else {
        raw_d
    };

    if !dmg.shield_only && overflow > 0.0 && v.shield_damage_flags & powerup_traits::DAMAGE_FLAG_SHIELD_OVER_CHARGING == 0 {
        let raw_body = overflow * dmg.body_mult;
        // objects/damage.cpp applies player resistance after material scaling.
        let adjusted_body = v.traits.map_or(raw_body, |t| t.scale_body_damage(raw_body, ignores_resistance));
        if adjusted_body > 0.0 {
            out.scaled_body_damage = adjusted_body / v.body_max;
            let old_b = v.body;
            if hit_head && dmg.headshot && !v.resolved.is_some_and(|r| r.headshot_immune()) {
                out.body_damage = old_b * v.body_max;
                v.body = 0.0;
                v.death_reporting[1] = 1;
                out.headshot_kill = true;
            } else if v.lethal_damage {
                // RMEG player.set_lethal_damage(true) applies to damaging hits.
                out.body_damage = old_b * v.body_max;
                v.body = 0.;
            } else {
                let b_new = (old_b - adjusted_body / v.body_max).max(0.0);
                out.body_damage = (old_b - b_new) * v.body_max;
                v.body = b_new;
            }
            v.body_stun_ticks = (cfg.body_stun_time * TICK_HZ).round() as u16;
        }
    }

    // source/units/units.cpp:4881-4882 (unit_damage_aftermath):
    // Any non-zero shield or body damage unzooms the unit (scope or binoculars).
    if out.shield_damage > 0.0 || out.body_damage > 0.0 {
        v.unzoom_pending = true;
    }
    v.shield_stun_ticks = shield_stun;
    if v.has_shields() { v.shield_flash = 1.0; }
    v.was_recharging = false;
    v.camo.ding(dmg.camo_damage, 0.);
    v.last_attacker = attacker;
    v.last_damage_tick = tick;
    v.last_damage_dir = hit_dir_rad;

    if dmg.causes_flaming_death && v.body > 0.0 {
        v.burning_ticks = v.burning_ticks.max(90);
        v.burning_attacker = attacker;
        if dmg.path.contains("firebomb") {
            v.burning_weapon = "Firebomb Grenade";
        } else {
            v.burning_weapon = "Flamethrower";
        }
    }

    if v.body <= 0.0 {
        v.body = 0.0;
        v.burning_ticks = 0;
        // source/objects/damage.cpp:1190 (object_kill -> object_deplete_shield_internal)
        if v.shield > 0.0 {
            out.shield_broke |= v.deplete_shield();
        } else {
            v.shield_damage_flags |= powerup_traits::DAMAGE_FLAG_SHIELD_DEPLETED;
        }
        if dmg.side_effect == 2 {
            v.death_mod = crate::scripted_slayer::DamageMod::Melee;
            v.death_reporting[0] = 3;
        }
        out.killed = true;
    }

    out
}

pub fn apply_vampirism(attacker: &mut Vitality, shield_damage_dealt: f32) {
    if shield_damage_dealt <= 0.0 || !attacker.alive() {
        return;
    }
    let Some(resolved) = attacker.resolved else {
        return;
    };
    if resolved.vampirism <= 1e-6 || attacker.shield_max <= 0.0 {
        return;
    }
    let max_s = resolved.max_shield_vitality;
    if attacker.shield < max_s {
        let gain = (shield_damage_dealt / attacker.shield_max) * resolved.vampirism;
        attacker.shield = (attacker.shield + gain).min(max_s);
    }
}

/// units.cpp:4125-4176: dot(victim_horizontal_facing, normalize(impact - victim)) < -cos(75 deg)
#[inline]
pub fn is_back_smack(victim_yaw: f32, victim_pos: Vec3, impact_pos: Vec3) -> bool {
    let fwd = Vec3::new(victim_yaw.cos(), victim_yaw.sin(), 0.0);
    let delta = Vec3::new(impact_pos.x - victim_pos.x, impact_pos.y - victim_pos.y, 0.0)
        .normalize_or_zero();
    if delta == Vec3::ZERO {
        return false;
    }
    // -cos(1.30899692) == -0.25881904 strict
    fwd.dot(delta) < -0.25881904
}

#[inline]
pub fn wrap_angle(a: f32) -> f32 {
    if !a.is_finite() {
        return 0.0;
    }
    (a + std::f32::consts::PI).rem_euclid(std::f32::consts::TAU) - std::f32::consts::PI
}

/// bipeds.cpp biped_calculate_better_melee_target. The compiled routine
/// is shared by the strike, HUD and range tests. Resolve visibility at
/// the projected target point, including on slopes and raised platforms.
pub fn find_melee_lunge_target(
    body:&crate::physics::BipedBody,
    eye:Vec3,
    radius:f32,
    sword:bool,
    targets:impl IntoIterator<Item=(usize,Vec3,f32,f32)>,
    visible:impl Fn(Vec3)->bool,
)->Option<(usize,f32,Vec3)>{
    let aim=body.forward_dir();
    let mut best:Option<(usize,crate::source::MeleeTarget)>=None;
    for (id,feet,r,h) in targets{
        let Some(candidate)=crate::source::melee_target(eye,aim,body,radius,(feet,r,h),sword) else{continue};
        if best.is_none_or(|(_,prior)|candidate.preferred(prior)) && visible(candidate.point) {
            best=Some((id,candidate));
        }
    }
    best.map(|(id,v)|(id,v.distance,v.point))
}

/// character_physics_mode_melee.cpp:109-123: exact per-tick lunge step.
#[inline]
pub fn melee_dash_step(dist: f32, remaining_ticks: u16, is_fast: bool) -> f32 {
    let margin = if is_fast { 0.15 } else { 0.10 };
    let term1 = 0.375 * dist;
    let term2 = if remaining_ticks > 1 && dist > margin {
        2.0 * (dist - margin) / f32::from(remaining_ticks - 1)
    } else {
        0.0
    };
    term1.max(term2).clamp(0.001, 12.0 / TICK_HZ)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ClashOutcome {
    pub attacker_outcome: DamageOutcome,
    pub defender_outcome: DamageOutcome,
    pub clang_survived: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_melee_clash(
    attacker: &mut Vitality,
    defender: &mut Vitality,
    attacker_cfg: &BipedConfig,
    defender_cfg: &BipedConfig,
    dmg_a_on_d: &DamageEffectDef,
    dmg_d_on_a: &DamageEffectDef,
    is_sword_clang: bool,
    clang_dmg: Option<&DamageEffectDef>,
    attacker_id: usize,
    defender_id: usize,
    tick: u32,
) -> ClashOutcome {
    let pre_a_body = attacker.body;
    let pre_d_body = defender.body;

    if is_sword_clang {
        let eff_a = clang_dmg.unwrap_or(dmg_d_on_a);
        let eff_d = clang_dmg.unwrap_or(dmg_a_on_d);
        let mut ao = apply_damage(
            attacker,
            attacker_cfg,
            eff_a,
            1.0,
            false,
            false,
            Some(defender_id),
            0.0,
            tick,
        );
        let mut do_ = apply_damage(
            defender,
            defender_cfg,
            eff_d,
            1.0,
            false,
            false,
            Some(attacker_id),
            0.0,
            tick,
        );
        let mut clang_survived = false;
        if !attacker.alive() && !defender.alive() {
            attacker.body = 0.0001;
            defender.body = 0.0001;
            ao.killed = false;
            do_.killed = false;
            clang_survived = true;
        }
        return ClashOutcome {
            attacker_outcome: ao,
            defender_outcome: do_,
            clang_survived,
        };
    }

    let mut ao = apply_damage(
        attacker,
        attacker_cfg,
        dmg_d_on_a,
        1.0,
        false,
        false,
        Some(defender_id),
        0.0,
        tick,
    );
    let mut do_ = apply_damage(
        defender,
        defender_cfg,
        dmg_a_on_d,
        1.0,
        false,
        false,
        Some(attacker_id),
        0.0,
        tick,
    );

    if !attacker.alive() && !defender.alive() {
        // units.cpp:5110-5219: ordinary double lethality favors higher residual body,
        // ties favor initiating attacker.
        if pre_a_body >= pre_d_body {
            attacker.body = 0.0001;
            ao.killed = false;
        } else {
            defender.body = 0.0001;
            do_.killed = false;
        }
    }

    ClashOutcome {
        attacker_outcome: ao,
        defender_outcome: do_,
        clang_survived: false,
    }
}
