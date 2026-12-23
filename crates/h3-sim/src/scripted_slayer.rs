//! Project Reclaimer game mode interface to the imported script and Slayer engine.

//! The compiler in tools/reclaimer_modes.py translates the two local RMEG
//! player programs into the @reclaimer-modes section of scripted_slayer.cpp.in.
//! No script, score or equipment decisions travel over a room socket.
use crate::clock::TICK_HZ;
use crate::game::{ready_ticks_for_weapon, Simulation, Unit};
use crate::multiplayer::Slot;
use crate::swat::ScriptVariant;
use crate::weapons::{WeaponInstance, ZoomState};

pub const GUN_GAME: u32 = 8;
pub const ONE_IN_THE_CHAMBER: u32 = 9;

#[repr(i32)]
#[derive(Default, Debug, Copy, Clone, PartialEq, Eq)]
pub enum DamageMod {
    #[default]
    None,
    Melee,
    Assassination,
}

#[repr(C)]
#[derive(Default, Debug, Clone, Copy)]
pub(crate) struct Player {
    number: [i32; 3],
    object: [i32; 1],
    biped: i32,
    kills: i32,
    deaths: i32,
    damage_mod: i32,
    killer: i32,
    score: i32,
    ammo: i32,
    weapon: i32,
    lethal_damage: i32,
    pub lives: i32,
    pub rounds_won: i32,
    pub prior_score: i32,
    pub prior_kills: i32,
    pub prior_deaths: i32,
    pub prior_assists: i32,
    assists: i32,
    eliminated: i32,
    pub rank: i32,
}

#[repr(C)]
#[derive(Default, Debug)]
struct Variant {
    lives: i32,
    rounds: i32,
    early_victory: i32,
    minutes: i32,
    score: i32,
    shield_multiplier: i32,
}

#[repr(C)]
#[derive(Default, Debug)]
pub(crate) struct Round {
    pub phase: i32,
    desired_phase: i32,
    pub index: i32,
    pub timer: i32,
    pub start_tick: i32,
    pub winner: i32,
    finished: i32,
    flags: i32,
}
const _: () = {
    assert!(std::mem::size_of::<Player>() == 22 * 4);
    assert!(std::mem::size_of::<Variant>() == 6 * 4);
    assert!(std::mem::size_of::<Round>() == 8 * 4);
};

extern "C" {
    fn h3_reclaimer_tick(
        players: *mut Player,
        count: i32,
        mode: u32,
        fingerprint: u32,
        reset: i32,
    ) -> i32;
    fn h3_reclaimer_round(
        round: &mut Round,
        variant: &Variant,
        players: *mut Player,
        count: i32,
        tick: i32,
        tick_rate: i32,
        deaths: u32,
    );
}

#[derive(Default)]
pub(crate) struct Mode {
    pub players: Vec<Player>,
    pub round: Round,
    variant: Variant,
    weapons: Vec<usize>,
    mode: u32,
    fingerprint: u32,
    seed: u32,
    deaths: u32,
}

impl Player {
    // game_statborg.cpp keeps aggregate results across per-round resets.
    fn reset(&mut self) {
        *self = Self {
            prior_score: self.prior_score + self.score,
            prior_kills: self.prior_kills + self.kills,
            prior_deaths: self.prior_deaths + self.deaths,
            prior_assists: self.prior_assists + self.assists,
            rounds_won: self.rounds_won,
            killer: -1,
            object: [-1],
            biped: -1,
            weapon: -1,
            lives: self.lives,
            ..Default::default()
        };
    }

    pub fn eliminated(&self) -> bool {
        self.eliminated != 0
    }

    fn sample(&mut self, unit: &Unit) {
        // The biped datum changes on every spawn. Its index within the
        // roster does not, so using the player slot here loses respawns.
        self.biped = if unit.alive {
            unit.spawn_seq as i32
        } else {
            -1
        };
        self.score = unit.score;
        self.kills = unit.kills;
        self.deaths = unit.deaths;
        self.assists = unit.assists;
        self.ammo = unit.primary.mag_loaded + unit.primary.reserve;
    }
}

impl Mode {
    // Asset downloads and WASM may straddle a deployment. Fail the load
    // before selecting a mode, with an error the menu can display.
    pub(crate) fn validate(sandbox: &crate::sandbox::CompiledSandbox) -> Result<(), String> {
        if !cfg!(reclaimer_modes) {
            return if sandbox.swat.scripts.is_empty() { Ok(()) } else {
                Err("Rebuild both WASM and assets with the same H3_RECLAIMER_MODES setting.".into())
            };
        }
        for mode in [GUN_GAME, ONE_IN_THE_CHAMBER] {
            let script = sandbox
                .swat
                .script(mode)
                .ok_or("The mode pack is incomplete. Reload to update the game.")?;
            let size =
                unsafe { h3_reclaimer_tick(std::ptr::null_mut(), 0, mode, script.fingerprint, 0) };
            if size != 1 + script.weapons.len() as i32
                || script
                    .weapons
                    .iter()
                    .any(|id| sandbox.weapon_idx(id).is_none())
            {
                return Err("Game modes and simulation are from different builds. Reload to update the game.".into());
            }
        }
        Ok(())
    }
    pub fn active(&self) -> bool {
        !self.players.is_empty()
    }
    pub fn between_rounds(&self) -> bool {
        self.active() && self.round.finished == 0 && matches!(self.round.phase, 2 | 3)
    }
    pub fn rounds(&self) -> i32 {
        self.variant.rounds
    }
    pub fn lives(&self) -> i32 {
        self.variant.lives
    }
    pub fn eliminated(&self, i: usize) -> bool {
        self.players.get(i).is_some_and(Player::eliminated)
    }
    pub fn death(&mut self, victim: usize, attacker: Option<usize>, how: DamageMod) {
        if let Some(player) = self.players.get_mut(victim) {
            player.killer = attacker.filter(|&i| i != victim).map_or(-1, |i| i as i32);
            player.damage_mod = how as i32;
            self.deaths |= 1 << victim;
        }
    }
    pub fn initialize(sim: &Simulation, script: &ScriptVariant, seed: u32, slots: usize) -> Self {
        let v = sim.sandbox.swat.for_mode(script.mode).unwrap_or(&script.variant);
        let weapons = script
            .weapons
            .iter()
            .map(|w| {
                sim.sandbox
                    .weapon_idx(w)
                    .expect("RMEG references an unpacked weapon")
            })
            .collect();
        Self {
            seed,
            weapons,
            mode: script.mode,
            fingerprint: script.fingerprint,
            variant: Variant {
                lives: v.respawn.lives_per_round.into(),
                rounds: v.misc.round_limit.into(),
                early_victory: v.misc.early_victory_win_count.into(),
                minutes: v.misc.round_time_limit_minutes.into(),
                score: v.score_to_win(),
                shield_multiplier: v
                    .map_override
                    .base_player_traits
                    .shield_vitality
                    .shield_multiplier
                    .into(),
            },
            round: Round {
                desired_phase: 1,
                winner: -1,
                ..Default::default()
            },
            players: vec![Player::default(); slots],
            ..Default::default()
        }
    }

    // The original Slayer engine supplies lives, round limits, player ranks
    // and the inter-round timer. A transition does not restart network time.
    fn update_round(&mut self, tick: u32) {
        let n = self.players.len() as i32;
        unsafe {
            h3_reclaimer_round(
                &mut self.round,
                &self.variant,
                self.players.as_mut_ptr(),
                n,
                tick as i32,
                TICK_HZ as i32,
                std::mem::take(&mut self.deaths),
            );
        }
    }
}

impl Simulation {
    pub(crate) fn apply_script(&mut self, reset: bool) {
        let m = &mut self.script;
        if !m.active() {
            return;
        }
        debug_assert_eq!(m.players.len(), self.units.len());
        for (p, unit) in m.players.iter_mut().zip(&self.units) {
            if reset {
                p.reset();
            }
            p.sample(unit);
        }
        let ok = unsafe {
            h3_reclaimer_tick(
                m.players.as_mut_ptr(),
                m.players.len() as i32,
                m.mode,
                m.fingerprint,
                reset as i32,
            )
        };
        assert_eq!(
            ok, 1,
            "RMEG version mismatch; rebuild both the sandbox and simulation"
        );
        for (p, unit) in m.players.iter().zip(&mut self.units) {
            unit.score = p.score;
            unit.vit.lethal_damage = p.lethal_damage != 0;
            if !unit.alive {
                continue;
            }
            // set_weapon persists across death. Do not re-grant the same weapon on
            // every frame or its magazine, heat, readiness and charge will reset.
            if let Some(&wi) = m.weapons.get(p.weapon as usize) {
                if unit.primary.weapon_idx != wi {
                    let def = &self.sandbox.weapons[wi];
                    unit.clear_weapon_motor();
                    unit.primary = WeaponInstance::new(def);
                    // Weapon changes from a running script use the same mode 1
                    // trigger gate as the first-person pickup channel.
                    if !reset && !def.support {
                        unit.primary.ready_ticks = def.clip("ready", false).map_or(0, |c| c.interrupt);
                    }
                    unit.primary.infinite_ammo =
                        unit.vit.resolved.is_some_and(|r| r.infinite_ammo());
                    unit.secondary = None;
                    unit.dual = None;
                    unit.stowed = None;
                    unit.zoom = ZoomState::unzoomed();
                    unit.fire_ticks = 0;
                    unit.trigger_action(1, ready_ticks_for_weapon(def));
                }
            } else if p.ammo != unit.primary.mag_loaded + unit.primary.reserve {
                // set_ammo sets the total. Retain overflow in the normal
                // inventory if a streak goes beyond magazine capacity.
                let def = &self.sandbox.weapons[unit.primary.weapon_idx];
                if let Some(mag) = def.magazines.first() {
                    let rounds = p.ammo.max(0);
                    unit.primary.cancel_reload();
                    unit.primary.mag_loaded = rounds.min(mag.loaded_max);
                    unit.primary.reserve = rounds - unit.primary.mag_loaded;
                }
            }
        }
        m.update_round(self.sim_tick);
        if m.round.finished != 0 {
            let winner = self.units.get(m.round.winner as usize);
            self.finish_match(winner.map_or_else(String::new, |p| p.name.clone()));
        }
    }

    pub(crate) fn advance_intermission(&mut self) {
        self.script.update_round(self.sim_tick);
        if self.script.round.phase == 1 {
            let roster: Vec<_> = self
                .units
                .iter()
                .enumerate()
                .map(|(i, u)| Slot {
                    name: u.name.clone(),
                    team: u.team,
                    bot: i >= self.human_count,
                })
                .collect();
            self.script.round.winner = -1;
            self.populate_round(self.script.seed, &roster);
        }
    }
}
