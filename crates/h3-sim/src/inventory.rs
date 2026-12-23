//! Bind the ground unit's live inventory to the original players.cpp,
//! weapon_actions.cpp, units.cpp and motor_animation.cpp in pickup_swap.
//! These handles are local to one call. The host keeps the actual objects,
//! including burst, zoom, heat and per-instance reload data, between calls.
use super::{
    Simulation, Unit, WeaponDef, WeaponInstance, BTN_DUAL_WIELD, BTN_PICKUP, BTN_SWITCH_WEAPON,
};
use crate::ammo_traits::{self, WeaponAmmoSpec, WeaponAmmoState};
use crate::pickup_swap as original;
use original::{PickupMotorTask, PickupSwapResult, PickupSwapState, PickupWeaponSlot};

#[derive(Clone, Debug, Default)]
pub(super) struct Motor {
    suppression: u32,
    pub(super) pending: Option<[i8; 2]>,
    tasks: [PickupMotorTask; 4],
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Held {
    pub last_equipped: i32,
    pub turn_on: u8,
    pub for_use: u8,
    pub state: i16,
}

fn export_slot(def: &WeaponDef, w: &WeaponInstance, role: usize, crouch: bool) -> PickupWeaponSlot {
    let timing = |key: &str| {
        def.actions
            .get(key)
            .map_or((0, -1), |c| (c.total as i16, c.interrupt as i16))
    };
    // Support weapons use unit animation only. The names "ready" and
    // "fire_1" in their action table are unit aliases for the renderer.
    let (ready, ready_kf) = if def.support {
        (0, -1)
    } else {
        timing("ready")
    };
    let (away, away_kf) = timing("put_away");
    let left = role == 1;
    let (ready_dual, ready_dual_kf) = timing(if left { "ready_left" } else { "ready_right" });
    let (away_dual, away_dual_kf) = timing(if left {
        "put_away_left"
    } else {
        "put_away_right"
    });
    let tp = |key: &str| timing(key).0;
    let tp_ready = tp(if crouch {
        "crouch_ready"
    } else {
        "combat_ready"
    });
    let tp_away = tp(if crouch {
        "crouch_put_away"
    } else {
        "combat_put_away"
    });
    let (tp_dual_ready, tp_dual_away) = match (crouch, left) {
        (false, false) => ("dual_combat_ready", "dual_combat_put_away"),
        (false, true) => ("dual_combat_ready_left", "dual_combat_put_away_left"),
        (true, false) => ("dual_crouch_ready", "dual_crouch_put_away"),
        (true, true) => ("dual_crouch_ready_left", "dual_crouch_put_away_left"),
    };
    PickupWeaponSlot {
        valid: 1,
        definition_id: def.idx as i32,
        weapon_flags: def.flags,
        has_magazine: i32::from(!def.magazines.is_empty()),
        mag_total_max: def.magazines.first().map_or(0, |m| m.rounds_max),
        mag_inventory_max: def
            .magazines
            .first()
            .map_or(0, |m| (m.rounds_max - m.loaded_max).max(0)),
        weapon_type: i16::from(def.weapon_type),
        active_shots: i16::from(w.laser_beam_ticks),
        barrel_heat: def.barrels.get(1).map_or(0., |b| b.heat_per_round),
        barrel_age: def
            .barrels
            .iter()
            .map(|b| b.age_per_round)
            .fold(0.0, f32::max),
        rounds_loaded: w.mag_loaded,
        rounds_inventory: w.reserve,
        age: w.age,
        ready_ticks: w.ready_ticks as i16,
        turn_on_timer: w.held.turn_on,
        ready_for_use_timer: w.held.for_use,
        runtime_flags: u16::from(w.overheated) << 1,
        weapon_state: w.held.state,
        ready_duration_s: def.turn_on_seconds,
        ready_duration_b_s: def.ready_for_use_seconds,
        fp_ready_frames: ready,
        fp_ready_kf4: ready_kf,
        fp_dual_ready_frames: ready_dual,
        fp_dual_ready_kf4: ready_dual_kf,
        fp_put_away_frames: away,
        fp_put_away_kf4: away_kf,
        fp_dual_put_away_frames: away_dual,
        fp_dual_put_away_kf4: away_dual_kf,
        tp_ready_frames: tp_ready,
        tp_put_away_frames: tp_away,
        tp_dual_put_away_frames: tp(tp_dual_away),
        tp_dual_ready_frames: tp(tp_dual_ready),
        parent_unit: if role == 4 { -1 } else { 0 },
        owner_relation: match role {
            0 | 1 => 1,
            2 => 3,
            3 => 2,
            _ => 0,
        },
        weapon_age_tick: w.held.last_equipped,
        can_use_in_seat: 1,
        ..Default::default()
    }
}

fn projected_task(action: i32, resources: i32) -> PickupMotorTask {
    PickupMotorTask {
        valid: 1,
        task_type: original::MOTOR_TASK_WEAPON_ANIMATION,
        action,
        resources: resources as i16,
        ..Default::default()
    }
}

impl Unit {
    // Project the active put-away channel. Its completion owns the switch.
    // The generic presentation timer would expire a frame before that callback.
    pub(super) fn project_put_away(&mut self) -> bool {
        let hand = match self.action_kind {
            2 => 0,
            13 => 1,
            _ => return false,
        };
        let t = self.inventory.tasks[2 + hand];
        if !matches!(
            t.anim_id,
            original::ANIM_PUT_AWAY_PRIMARY | original::ANIM_PUT_AWAY_SECONDARY
        ) || t.frame_count <= t.frame
            || t.frame < 0
        {
            return false;
        }
        self.action_total = t.frame_count as u16;
        self.action_ticks = (t.frame_count - t.frame) as u16;
        true
    }

    fn inventory_objects(&self) -> [Option<&WeaponInstance>; 4] {
        [
            Some(&self.primary),
            self.dual.as_ref(),
            self.secondary.as_ref(),
            self.stowed.as_ref(),
        ]
    }

    pub(crate) fn clear_weapon_motor(&mut self) {
        self.inventory = Motor::default();
    }

    fn inventory_state(&self, defs: &[WeaponDef], tick: u32) -> PickupSwapState {
        let hands = [0, if self.dual.is_some() { 1 } else { -1 }];
        let mut state = PickupSwapState {
            game_time: tick as i32,
            player_flags: self.inventory.suppression,
            infinite_ammo: i32::from(self.vit.resolved.is_some_and(|r| r.infinite_ammo())),
            weapon_pickup_allowed: i32::from(
                self.vit.resolved.is_none_or(|r| r.weapon_pickup_allowed()),
            ),
            in_vehicle: i32::from(self.ride.is_some()),
            current_weapon: hands,
            desired_weapon: self.inventory.pending.unwrap_or(hands),
            tasks: self.inventory.tasks,
            switch_weapon_held: i32::from(self.input.held(BTN_SWITCH_WEAPON)),
            ..Default::default()
        };
        for (index, w) in self.inventory_objects().into_iter().enumerate() {
            if let Some(w) = w {
                let mut slot =
                    export_slot(&defs[w.weapon_idx], w, index, self.body.crouch_frac > 0.0);
                if index < 2 {
                    slot.weapon_age_tick = tick as i32;
                }
                state.slots[index] = slot;
                if index < 2 && w.reload_ticks > 0 {
                    state.tasks[2 + index] = if index == 0 {
                        projected_task(
                            original::ACTION_PRIMARY_WEAPON_PRIMARY_RELOAD,
                            original::RESOURCE_MASK_PRIMARY_WEAPON,
                        )
                    } else {
                        projected_task(
                            original::ACTION_SECONDARY_WEAPON_PRIMARY_RELOAD,
                            original::RESOURCE_MASK_SECONDARY_WEAPON,
                        )
                    };
                }
            }
        }
        // Only the selected motor priority and resource masks are needed by
        // motor_task_allow. The real throw or melee clock stays on this unit.
        if let Some(t) = &self.throw {
            state.tasks[2] = projected_task(
                if t.gear {
                    original::ACTION_EQUIPMENT
                } else {
                    original::ACTION_GRENADE
                },
                original::RESOURCE_MASK_BOTH_WEAPONS,
            );
        } else if self.melee.swing_ticks > 0 || self.melee.lunge_ticks > 0 {
            state.tasks[2] = projected_task(
                original::ACTION_MELEE_PLAYER,
                original::RESOURCE_MASK_BOTH_WEAPONS,
            );
        }
        state
    }
}

fn put_away(w: &mut WeaponInstance, def: &WeaponDef) {
    if w.reload_ticks > 0 {
        let spec = WeaponAmmoSpec::from_weapon_def(def);
        let mut st = WeaponAmmoState::from_instance(w, def, w.infinite_ammo);
        ammo_traits::interrupt_reload(&spec, &mut st, true, true);
        w.mag_loaded = st.rounds_loaded;
        w.reserve = st.rounds_inventory;
        w.cancel_reload();
    }
    w.clear_target();
    w.burst_remaining = 0;
    w.charge_ticks = 0;
    w.laser_beam_ticks = 0;
    w.charging = false;
}

impl Simulation {
    fn commit_inventory(
        &mut self,
        ui: usize,
        state: PickupSwapState,
        result: PickupSwapResult,
        ground: Option<WeaponInstance>,
    ) {
        let active = state.current_weapon[0];
        // The web unit always has a primary. Never index an unbound channel.
        if active < 0 {
            return;
        }
        if result.interrupted_actions_mask & 4 != 0 {
            self.interrupt_throw(ui);
        }
        let u = &mut self.units[ui];
        if result.interrupted_actions_mask & 8 != 0 {
            u.melee = Default::default();
        }
        let mut objects = [
            Some(u.primary.clone()),
            u.dual.take(),
            u.secondary.take(),
            u.stowed.take(),
            ground,
        ];
        // Object indices are returned explicitly by unit_inventory_set_weapon_index.
        // The equipped primary and left can both be e.g. a plasma rifle.
        for hand in 0..2 {
            let outgoing = !state
                .current_weapon
                .iter()
                .any(|&s| s >= 0 && result.slot_sources[s as usize] == hand as i32);
            let mask = original::RESOURCE_MASK_PRIMARY_WEAPON << hand;
            if outgoing
                || result.tp_anim_submitted_hand[hand]
                    == [
                        original::ANIM_PUT_AWAY_PRIMARY,
                        original::ANIM_PUT_AWAY_SECONDARY,
                    ][hand]
                || (result.interrupted_actions_mask & 2 != 0
                    && result.pickup_resource_mask & mask != 0)
            {
                if let Some(w) = &mut objects[hand] {
                    put_away(w, &self.sandbox.weapons[w.weapon_idx]);
                }
            }
        }
        // Keep backpack and support-weapon stow ownership separate while
        // remapping between the four engine inventory handles and Unit.
        let mut roles = [active, state.current_weapon[1], -1, -1];
        for (idx, &source) in result.slot_sources.iter().enumerate() {
            let slot = idx as i8;
            if source < 0 || roles[..2].contains(&slot) {
                continue;
            }
            if source == 2 {
                roles[2] = slot;
            }
        }
        for (idx, &source) in result.slot_sources.iter().enumerate() {
            let slot = idx as i8;
            if source < 0 || roles.contains(&slot) {
                continue;
            }
            if roles[2] < 0
                && !self.sandbox.weapons[state.slots[active as usize].definition_id as usize]
                    .support
            {
                roles[2] = slot;
            } else if roles[3] < 0 {
                roles[3] = slot;
            } else {
                roles[2] = slot;
            }
        }
        let map_index = |slot: i8| {
            if slot < 0 {
                -1
            } else {
                roles
                    .iter()
                    .position(|&x| x == slot)
                    .map_or(-1, |i| i as i8)
            }
        };
        let previous = u.primary.weapon_idx;
        let mut receive = |slot: i8| -> Option<WeaponInstance> {
            if slot < 0 {
                return None;
            }
            let data = state.slots[slot as usize];
            let source = result.slot_sources[slot as usize];
            let mut w = objects[source as usize].take()?;
            debug_assert_eq!(data.definition_id, w.weapon_idx as i32);
            // Preserve a reload completed during the interruption grace period.
            if !((result.interrupted_actions_mask & 2) != 0
                && (0..2).contains(&source)
                && result.pickup_resource_mask & (4 << source) != 0)
            {
                w.mag_loaded = data.rounds_loaded;
                w.reserve = data.rounds_inventory;
            }
            w.age = data.age;
            w.infinite_ammo = state.infinite_ammo != 0;
            w.ready_ticks = data.ready_ticks.max(0) as u16;
            w.held = Held {
                last_equipped: data.weapon_age_tick,
                turn_on: data.turn_on_timer,
                for_use: data.ready_for_use_timer,
                state: data.weapon_state,
            };
            Some(w)
        };
        u.primary = receive(roles[0]).expect("active inventory object");
        u.dual = receive(roles[1]);
        u.secondary = receive(roles[2]);
        u.stowed = receive(roles[3]);
        u.inventory.suppression = state.player_flags;
        u.inventory.pending = (state.current_weapon != state.desired_weapon)
            .then(|| state.desired_weapon.map(map_index));
        u.inventory.tasks = state.tasks.map(|task| {
            if task.anim_id >= 0 {
                task
            } else {
                Default::default()
            }
        });
        if result.unzoomed != 0 {
            u.zoom.clear_level();
        }
        let sound =
            previous != u.primary.weapon_idx && self.sandbox.weapons[u.primary.weapon_idx].is_sword;
        for hand in 0..2 {
            let id = result.tp_anim_submitted_hand[hand];
            let Some(w) = (if hand == 0 {
                Some(&u.primary)
            } else {
                u.dual.as_ref()
            }) else {
                continue;
            };
            let def = &self.sandbox.weapons[w.weapon_idx];
            if id == original::ANIM_PUT_AWAY_PRIMARY || id == original::ANIM_PUT_AWAY_SECONDARY {
                u.trigger_action(
                    if hand == 0 { 2 } else { 13 },
                    state.tasks[2 + hand].frame_count.max(0) as u16,
                );
            } else if matches!(
                id,
                original::ANIM_READY_PRIMARY | original::ANIM_READY_SECONDARY | 114 | 466
            ) || result.fp_messages[..result.fp_message_count as usize]
                .iter()
                .any(|&m| {
                    m == original::FP_MSG_READY_PRIMARY + hand as i32
                        || m == original::FP_MSG_READY_OVERHEATED_PRIMARY + hand as i32
                })
            {
                let channel = if hand == 0 {
                    if u.dual.is_some() {
                        "ready_right"
                    } else {
                        "ready"
                    }
                } else {
                    "ready_left"
                };
                let frames = def
                    .actions
                    .get(channel)
                    .map_or(state.tasks[2 + hand].frame_count.max(0) as u16, |clip| {
                        clip.total
                    });
                u.trigger_action(if hand == 0 { 1 } else { 12 }, frames);
            }
        }
        let pos = u.body.pos;
        if sound {
            self.emit_unit_audio(ui, "sword_equip", pos, 1.0);
        }
        for k in 0..result.dropped_count as usize {
            if result.dropped_drop_types[k] == original::DROP_TYPE_DELETE {
                continue;
            }
            let from = result.dropped_sources[k];
            let Some(mut w) = objects[from as usize].take() else {
                continue;
            };
            w.mag_loaded = result.dropped_rounds_loaded[k];
            w.reserve = result.dropped_rounds_inventory[k];
            w.age = result.dropped_age[k];
            self.release_item(
                ui, super::PickupKind::Weapon(w.weapon_idx), Some(&w), result.dropped_drop_types[k],
            );
        }
    }

    /// units.cpp::unit_died. Do this once, before the respawn path can
    /// replace the live inventory. The inactive unit keeps a primary pose
    /// for the ragdoll, but owns no additional usable items.
    pub(super) fn drop_death_inventory(&mut self, ui: usize) {
        use super::PickupKind;
        let u = &mut self.units[ui];
        let state = u.inventory_state(&self.sandbox.weapons, self.sim_tick);
        let equipment = u.equipment.take();
        let drops = original::death_drops(
            &state,
            if equipment.is_some() { 1 } else { -1 },
            std::mem::take(&mut u.grenades),
        );
        let mut objects = [
            Some(u.primary.clone()),
            u.dual.take(),
            u.secondary.take(),
            u.stowed.take(),
        ];
        u.clear_weapon_motor();
        for drop in drops {
            match drop.source {
                0..=3 => {
                    if let Some(mut w) = objects[drop.source as usize].take() {
                        w.mag_loaded = drop.loaded;
                        w.reserve = drop.reserve;
                        w.age = drop.age;
                        self.release_item(ui, PickupKind::Weapon(w.weapon_idx), Some(&w), drop.drop_type);
                    }
                }
                4 => {
                    if let Some(i) = equipment {
                        self.release_item(ui, PickupKind::Equipment(i), None, drop.drop_type);
                    }
                }
                5..=8 => {
                    let i = drop.source as usize - 5;
                    if i < self.sandbox.grenades.len() {
                        self.release_item(ui, PickupKind::Grenade(i), None, drop.drop_type);
                    }
                }
                _ => unreachable!("invalid unit_died inventory object"),
            }
        }
    }

    pub(super) fn advance_weapon_motor(&mut self, ui: usize) -> u32 {
        let u = &mut self.units[ui];
        let held =
            u32::from(u.input.held(BTN_PICKUP)) | (u32::from(u.input.held(BTN_DUAL_WIELD)) << 1);
        let wants = if held != 0 || u.inventory.suppression != 0 {
            original::prepare(&mut u.inventory.suppression, held, None)
        } else {
            0
        };
        if u.inventory.pending.is_some()
            || u.inventory.tasks.iter().any(|t| t.valid != 0)
            || u.primary.ready_ticks > 0
            || u.dual.as_ref().is_some_and(|w| w.ready_ticks > 0)
        {
            let mut state = u.inventory_state(&self.sandbox.weapons, self.sim_tick.wrapping_sub(1));
            let result = original::step_tick(&mut state);
            self.commit_inventory(ui, state, result, None);
        }
        wants
    }

    pub(crate) fn suppress_interaction(&mut self, ui: usize) {
        let u = &mut self.units[ui];
        let held = 1 | (u32::from(u.input.held(BTN_DUAL_WIELD)) << 1);
        original::prepare(&mut u.inventory.suppression, held, Some(0));
    }

    pub(crate) fn interrupt_inventory(&mut self, ui: usize) {
        if self.units[ui].inventory.pending.is_some() {
            let mut state = self.units[ui].inventory_state(&self.sandbox.weapons, self.sim_tick);
            let result = original::motor_task_interrupt(&mut state, original::RESOURCE_MASK_ALL, 0);
            self.commit_inventory(ui, state, result, None);
        }
    }

    pub(super) fn cycle_inventory(&mut self, ui: usize) -> bool {
        let mut state = self.units[ui].inventory_state(&self.sandbox.weapons, self.sim_tick);
        let result = original::cycle(&mut state);
        if result.succeeded == 0 {
            return false;
        }
        self.commit_inventory(ui, state, result, None);
        true
    }

    pub(crate) fn release_objective(&mut self,ui:usize) {
        if self.sandbox.weapons[self.units[ui].primary.weapon_idx].multiplayer_type==0 {return;}
        let mut state=self.units[ui].inventory_state(&self.sandbox.weapons,self.sim_tick);
        let result=original::reset_objective(&mut state);
        if result.succeeded!=0 {self.commit_inventory(ui,state,result,None);}
    }

    pub(crate) fn swap_ground_weapon(
        &mut self,
        ui: usize,
        pi: usize,
        wi: usize,
        left: bool,
        interaction: u16,
    ) -> bool {
        let def = &self.sandbox.weapons[wi];
        let mut inst = WeaponInstance::new(def);
        let ground = &self.pickups[pi];
        inst.scenario_source = ground.scenario_source;
        inst.mag_loaded = ground.mag_loaded.unwrap_or(inst.mag_loaded);
        inst.reserve = ground.reserve.unwrap_or(inst.reserve);
        inst.age = ground.age.unwrap_or(inst.age);
        let u = &self.units[ui];
        let mut state = u.inventory_state(&self.sandbox.weapons, self.sim_tick);
        state.slots[4] = export_slot(
            def,
            &inst,
            if left { 1 } else { 4 },
            u.body.crouch_frac > 0.0,
        );
        state.slots[4].parent_unit = -1;
        state.slots[4].owner_relation = 0;
        let result = original::try_swap_weapon(&mut state, !left, i32::from(interaction), 4);
        if result.succeeded == 0 {
            return false;
        }
        self.commit_inventory(ui, state, result, Some(inst));
        self.consume_pickup(pi);
        if result.chud_picked_up != 0 {
            self.emit_unit_audio(ui, "weapon_pickup", self.units[ui].body.pos, 1.0);
        }
        true
    }

    pub(super) fn putting_away(&self, ui: usize) -> bool {
        let u = &self.units[ui];
        if u.inventory.pending.is_none() {
            return false;
        }
        let state = u.inventory_state(&self.sandbox.weapons, self.sim_tick);
        !original::motor_task_allow(
            &state,
            original::ACTION_MELEE_PLAYER,
            original::RESOURCE_MASK_PRIMARY_WEAPON,
        )
    }
}
