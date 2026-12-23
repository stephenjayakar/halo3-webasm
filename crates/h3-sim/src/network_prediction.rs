//! Presentation of an owning guest. The accepted simulation stays in host
//! order on every peer (including Havok). Rebuild the view from that state
//! and only commands the host has not yet consumed. No client position,
//! weapon state, hit, or generated projectile ever goes over the wire.

use super::*;
use crate::{first_person::Motion, network_action, network_session::Command};
use std::collections::VecDeque;

extern "C" {
    fn h3_prediction_projectile(prediction_type: i32) -> i32;
    fn h3_prediction_weapon(
        display: &mut Rounds,
        snapshot: &Rounds,
        ticks: u32,
        weapon_event: i32,
        loaded_max: i32,
        inventory_max: i32,
        tick_rate: i32,
    ) -> u32;
    fn h3_prediction_motion(data: *const u8, player: i32, local: i32, axes: *mut f32) -> i32;
    fn h3_prediction_correct(
        current: &Vec3,
        position: &Vec3,
        phantom: i32,
        vehicle: i32,
        samples: u32,
        display: &mut Vec3,
    ) -> i32;
}

pub(crate) fn predicts_projectile(prediction_type: i32) -> bool {
    unsafe { h3_prediction_projectile(prediction_type) != 0 }
}

// s_unit_predicted_weapon_state in units/unit_seat.h. This state only
// affects the guest view. Replays always start with authoritative inventory.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Debug)]
struct Rounds {
    loaded: i16,
    inventory: i16,
    age: f32,
}

impl From<&WeaponInstance> for Rounds {
    fn from(w: &WeaponInstance) -> Self {
        Self {
            loaded: w.mag_loaded as i16,
            inventory: w.reserve as i16,
            age: w.age,
        }
    }
}

impl Rounds {
    fn update(&mut self, target: &Self, ticks: &mut u32, changed: bool, limits: (i32, i32)) {
        // Source fields use signed shorts for magazine counts.
        *ticks = unsafe {
            h3_prediction_weapon(
                self, target, *ticks, changed.into(), limits.0, limits.1, TICK_HZ as i32,
            )
        };
    }
}

fn reconcile_weapon(
    ticks: &mut u32,
    previous: Option<&WeaponInstance>,
    current: Option<&mut WeaponInstance>,
    before_action: Option<Rounds>,
    fired: bool,
    replayed_shot: bool,
    sandbox: &CompiledSandbox,
) {
    let Some((prior, weapon)) = previous.zip(current) else {
        *ticks = 0;
        return;
    };
    if prior.weapon_idx != weapon.weapon_idx {
        *ticks = 0;
        return;
    }
    let limits = sandbox.weapons[weapon.weapon_idx]
        .magazines.first().map_or((-1, 0), |m| (m.loaded_max, m.rounds_max));
    let mut shown = Rounds::from(prior);
    let snapshot = Rounds::from(&*weapon);
    // A later input acknowledgement can cause one local shot to appear
    // in two different replays. Only advance its ammo once. Other local
    // changes (reload steps and battery use) come from the last action.
    let local = fired || (!replayed_shot && before_action.is_some_and(|r| r != snapshot));
    shown.update(&snapshot, ticks, local, limits);
    weapon.mag_loaded = i32::from(shown.loaded);
    weapon.reserve = i32::from(shown.inventory);
    weapon.age = shown.age;
}

// simulation_actor_control_timeout, also used by c_simulation_player.
const WINDOW: usize = 2 * TICK_HZ as usize;

#[derive(Copy, Clone)]
struct Pending {
    through: i32,
    cmd: Command,
}

#[derive(Default)]
pub(crate) struct Prediction {
    // The local render clock never stops on an empty incoming packet queue.
    clock: Clock,
    remaining: u32,
    due: u32,
    sampled: Command,
    sent: i32,
    transmitted: Option<PlayerInput>,
    pressed: u32,
    grenade: i32,
    pending: VecDeque<Pending>,
    // Number of local 30 Hz samples bundled in the last correction.
    position_samples: u32,
    pub unit: Option<Unit>,
    pub motion: Motion,
    pub effects: Vec<TransientVfx>,
    // The same pending command may be replayed many times from different
    // host ticks. Each barrel discharge only starts one set of pellets.
    launches: [(u32, u8); 2],
    flights: Vec<Projectile>,
    flashes: Vec<TransientVfx>,
    flight_id: u32,
    pub changed: bool,
    pub poses: u32,
    pub through_tick: u32,
    // Consume a confirmed local sound exactly once. Keep all spatial world,
    // remote and server-only cues outside this filter.
    heard: VecDeque<(u32, u32, String)>,
    fire: [u32; 2],
    weapon_ticks: [u32; 2],
}

// Action numbers are assigned to display samples. Varying stick magnitude
// within one continuous motion must not split a held trigger into multiple
// steps. Keep the actual (quantized) axes on the replay commands themselves.
fn held_run(a: &PlayerInput, b: &PlayerInput) -> bool {
    let moving = |i: &PlayerInput| i.move_fwd != 0. || i.move_right != 0.;
    a.buttons == b.buttons && moving(a) == moving(b)
}

impl Prediction {
    pub fn transition(&self, input: &PlayerInput) -> bool {
        let Some(prev) = &self.transmitted else {
            return true;
        };
        // Preserve presses, releases and changes of direction. Joystick
        // deflection or mouse look alone don't warrant a whole new packet.
        let direction = |v: f32| (v > 0.) as i8 - (v < 0.) as i8;
        input.buttons != prev.buttons
            || input.switch_grenade != 0
            || direction(input.move_fwd) != direction(prev.move_fwd)
            || direction(input.move_right) != direction(prev.move_right)
    }

    pub fn sample(&mut self, mut cmd: Command, sent: i32, dispatched: bool, clicks: u32) {
        self.pressed |= cmd.input.buttons & !self.sampled.input.buttons;
        self.grenade = self.grenade.saturating_add(cmd.input.switch_grenade);
        // The local edge already lives in pressed until push_input. Reuse
        // only the held state on the following prediction steps.
        cmd.input.buttons &= !clicks;
        self.sampled = cmd;
        // A throttled sample can first be consumed in the next action.
        if dispatched {
            self.transmitted = Some(cmd.input);
        }
        let covered = self.transmitted.as_ref().is_some_and(|a| held_run(a, &cmd.input));
        self.sent = sent.saturating_add(i32::from(!covered || (!dispatched && clicks != 0)));
    }

    // An acknowledgement covers display samples, not simulation time.
    // A held action may produce several steps with the same sequence, or
    // several identical packets may have arrived before a single step.
    // The host only uses the latest action it received on a simulation
    // tick. Retire every covered sample up to the last matching input.
    // When a host tick repeats a held control without a new acknowledgement,
    // it still accounts for one step of the same run.
    pub fn consume(&mut self, ack: i32, actual: &PlayerInput) {
        if ack < 0 {
            return;
        }
        let same = |s: &Pending| {
            held_run(&s.cmd.input, actual) && s.cmd.input.switch_grenade == actual.switch_grenade
        };
        if let Some(at) = self
            .pending
            .iter()
            .take_while(|s| s.through <= ack)
            .enumerate()
            .filter_map(|(i, s)| same(s).then_some(i))
            .last()
        {
            // One host update can acknowledge several local motion samples.
            // Preserve that sample span for display. Weapon replay and the
            // world retire the entire acknowledged prefix immediately.
            self.position_samples = self.position_samples.max(at as u32 + 1);
            self.pending.drain(..=at);
        } else if self.pending.front().is_some_and(same) {
            self.pending.pop_front();
        } else {
            while self.pending.front().is_some_and(|s| s.through <= ack) {
                self.pending.pop_front();
            }
        }
    }

    pub fn begin(&mut self, seconds: f32, authority_steps: u32) {
        self.changed = false;
        self.remaining = authority_steps;
        self.due = self.clock.advance(seconds);
    }

    pub fn alpha(&self) -> f32 {
        crate::source::display_fraction(self.clock.remainder())
    }

    fn push_input(&mut self, local: usize) -> Option<Pending> {
        let mut cmd = self.sampled;
        let input = &mut cmd.input;
        input.buttons |= std::mem::take(&mut self.pressed);
        input.switch_grenade = std::mem::take(&mut self.grenade).clamp(-127, 127);
        input.give_weapon_idx = -1;
        input.give_equip_idx = -1;
        // Walk the same bitstream as the authority, including look/throttle
        // quantization. Keep the web extensions outside player_action.
        let bytes = network_action::encode_player_input(input).ok()?;
        let action = network_action::decode_action(bytes.as_slice()).ok()?;
        let mut axes = [0.; 4];
        if unsafe {
            h3_prediction_motion(
                action.raw.as_ptr(),
                local as i32,
                local as i32,
                axes.as_mut_ptr(),
            )
        } == 0
        {
            return None;
        }
        [input.move_fwd, input.move_right, input.yaw, input.pitch] = axes;
        let step = Pending {
            through: self.sent,
            cmd,
        };
        self.pending.push_back(step);
        Some(step)
    }

    pub fn confirmed(&mut self, tick: u32, hand: u32, key: &str) -> bool {
        while self
            .heard
            .front()
            .is_some_and(|(t, _, _)| tick.wrapping_sub(*t) > WINDOW as u32)
        {
            self.heard.pop_front();
        }
        let Some(i) = self
            .heard
            .iter()
            .position(|(_, h, k)| *h == hand && k == key)
        else {
            return false;
        };
        self.heard.remove(i);
        true
    }

    pub(super) fn launch(&mut self, u: &Unit, shots: &[Projectile], effects: &[TransientVfx]) {
        if shots.is_empty() {
            return;
        }
        let keys = launch_keys(u);
        let seen = self.launches;
        for v in effects {
            if let VfxKind::MuzzleFlash(e, ..) = v.kind {
                if e > 0 {
                    let hand = usize::from((e - 1) & 1);
                    if keys[hand] > seen[hand] {
                        self.flashes.push(v.clone());
                    }
                }
            }
        }
        for shot in shots {
            if shot.emitter == 0 {
                continue;
            }
            let hand = usize::from((shot.emitter - 1) & 1);
            if keys[hand] <= seen[hand] {
                continue;
            }
            self.launches[hand] = keys[hand];
            if !shot.owner_predicts {
                continue;
            }
            let mut shot = shot.clone();
            // Stable presentation-only particle attachment. The game's object
            // counter is restored after replay and may be reused for a pickup.
            self.flight_id = self.flight_id.wrapping_add(1);
            shot.id = 0x8000_0000 | self.flight_id;
            self.flights.push(shot);
        }
    }

    fn reset(&mut self) {
        self.changed |= self.unit.take().is_some();
        self.heard.clear();
        self.weapon_ticks = [0; 2];
        self.pending.clear();
        self.position_samples = 0;
        self.pressed = 0;
        self.grenade = 0;
        self.effects.clear();
        self.flights.clear();
        self.flashes.clear();
        self.due = 0;
    }
}

// The trigger sequence increments once per burst. Its remaining round count
// distinguishes the second and third bullets even when the button is up.
fn launch_keys(u: &Unit) -> [(u32, u8); 2] {
    [
        (u.fire_seq, !u.primary.burst_remaining),
        (u.dual_fire_seq, !u.dual.as_ref().map_or(0, |w| w.burst_remaining)),
    ]
}

pub(super) fn local_weapon_fx(v: &TransientVfx, local: usize) -> bool {
    match v.kind {
        VfxKind::MuzzleFlash(e, ..) | VfxKind::Tracer(e) | VfxKind::Beam(e) => {
            e > 0 && usize::from((e - 1) / 2) == local
        }
        _ => false,
    }
}

impl Simulation {
    /// H3RF and attached particles must agree on which object and clock
    /// they follow. Replicated barrels, grenades and other shooters always
    /// use the accepted world. Host state remains intact for collision.
    pub(crate) fn display_projectiles(
        &self,
        alpha: f32,
    ) -> impl Iterator<Item = (&Projectile, f32)> {
        let view = self.guest_view();
        let local = self.local;
        let own_alpha = view.map_or(alpha, Prediction::alpha);
        let world = self.projectiles.iter().filter(move |p| {
            view.is_none() || p.owner != local || !p.owner_predicts
        });
        let flights = view.into_iter().flat_map(|p| p.flights.iter());
        world.map(move |p| (p, alpha)).chain(flights.map(move |p| (p, own_alpha)))
    }

    pub(crate) fn guest_view(&self) -> Option<&Prediction> {
        self.online
            .as_ref()?
            .prediction
            .as_deref()
            .filter(|p| p.unit.is_some())
    }

    pub(crate) fn present_network_input(&mut self, authority_steps: u32) {
        let Some(net) = &mut self.online else { return };
        let Some(p) = &mut net.prediction else { return };
        // The browser alternates run_ticks(1) with Havok substeps. Rebase
        // only on the last accepted tick, even after a multi-tick hitch.
        p.remaining = p.remaining.saturating_sub(authority_steps);
        if p.remaining > 0 {
            return;
        }
        let owner = &self.units[self.local];
        if self.match_over
            || !owner.alive
            || owner.ride.is_some()
            || owner.transit.is_some()
            || self
                .stock
                .as_ref()
                .is_some_and(|m| m.rounds.last().between_rounds())
            || self.script.between_rounds()
            || net.session.failed()
        {
            p.reset();
            return;
        }
        if p.unit
            .as_ref()
            .is_some_and(|view| view.spawn_seq != owner.spawn_seq)
        {
            p.reset();
        }
        if p.due == 0 {
            return;
        }
        // simulation_world_update_active stops a host that has exhausted
        // its synchronous update window. Don't show the guest running beyond
        // the last tick that could be in flight, even if keys are held.
        let limit = net.session.prediction_steps().min(WINDOW);
        let mut p = net.prediction.take().unwrap();
        if p.unit.is_none() {
            p.motion = self.first_person.clone();
            p.fire = [owner.fire_seq, owner.dual_fire_seq];
            p.launches = launch_keys(owner);
            p.flights.extend(self.projectiles.iter()
                .filter(|q| q.owner == self.local && q.owner_predicts).cloned());
        }
        let steps = std::mem::take(&mut p.due);
        for _ in 0..steps {
            if p.pending.len() >= limit {
                // During a stall the transport continues latching button taps.
                // Don't replay those edges again after the host has accepted them.
                p.pressed = 0;
                p.grenade = 0;
                for q in &mut p.flights {
                    q.prev_pos = q.pos;
                }
                if let Some(u) = p.unit.as_mut() {
                    u.body.prev_pos = u.body.pos;
                    u.previous = DisplaySample::capture(u);
                }
                break;
            }
            let Some(next) = p.push_input(self.local) else {
                p.reset();
                break;
            };
            self.replay_owner(&mut p, next);
        }
        self.online.as_mut().unwrap().prediction = Some(p);
    }

    fn predict_input(&mut self, cmd: Command) {
        let i = self.local;
        let u = &mut self.units[i];
        u.previous = DisplaySample::capture(u);
        u.input = PlayerInput {
            prev_buttons: u.input.buttons,
            ..cmd.input
        };
        self.online.as_mut().unwrap().look[i] = cmd.look;
        u.body.prev_yaw = u.body.yaw;
        u.body.prev_pitch = u.body.pitch;
        u.body.yaw = wrap_angle(u.input.yaw);
        u.body.pitch = u.input.pitch.clamp(-1.55, 1.55);
    }

    fn replay_owner(&mut self, p: &mut Prediction, next: Pending) {
        let i = self.local;
        let tick = self.sim_tick;
        let look = self.online.as_ref().unwrap().look[i];
        let rng = self.rng.clone();
        let ids = (self.next_id, self.next_pickup);
        let released = self.stock.as_ref().map(|m| m.released);
        let snaps = self.make_snapshots();
        let lifts: Vec<_> = self
            .equipments
            .iter()
            .filter_map(|e| crate::map_phantom::Device::active(e, &self.sandbox, tick))
            .collect();
        // Isolate every write made by the shared action/physics routines.
        // World geometry and tag tables are read-only. Beams can damage
        // Vit buffers, and throws can spawn objects even during replay.
        let units = self.units.clone();
        let equipments = self.equipments.clone();
        macro_rules! save { ($($f:ident),+) => {$(let $f=std::mem::take(&mut self.$f);)+}; }
        save!(
            vits_buf,
            pickups,
            projectiles,
            attached_needles,
            active_effects,
            vfx,
            audio_events,
            surface_hits,
            beam_contacts,
            impulses,
            corpse_cmds
        );
        let previous = p.unit.take().unwrap_or_else(|| units[i].clone());
        self.units[i] = previous.clone();
        self.predict_input(next.cmd);
        // Where the old presentation would have gone without correction.
        self.step_player_body(i, &lifts);
        let from = self.units[i].body.pos;
        let local_velocity = self.units[i].body.vel;
        let local_ground = self.units[i].body.grounded;
        self.units[i] = units[i].clone();

        let mut before_action = [None; 2];
        for index in 0..p.pending.len() {
            let step = p.pending[index];
            self.sim_tick = self.sim_tick.wrapping_add(1);
            self.predict_input(step.cmd);
            self.audio_events.clear();
            self.vfx.clear();
            let u = &self.units[i];
            before_action = [Some(Rounds::from(&u.primary)), u.dual.as_ref().map(Rounds::from)];
            self.step_unit_action(i, self.sim_tick, &snaps, &mut Vec::new(), true);
            p.launch(&self.units[i], &self.projectiles, &self.vfx);
            self.projectiles.clear();
            let ev = self.step_player_body(i, &lifts);
            if ev.jumped {
                self.emit_unit_audio(i, "jump", self.units[i].body.pos, 0.55);
            }
            let u = &mut self.units[i];
            u.prev_grounded = u.body.grounded;
            u.recoil_kick = (u.recoil_kick - 6.0 * DT).max(0.);
            Self::advance_action_timers(u);
        }
        p.through_tick = self.sim_tick;
        let mut view = self.units[i].clone();
        // Even a predictive beam can touch a damage buffer. Only expose
        // vitality confirmed by the shared simulation.
        view.vit.clone_from(&units[i].vit);
        // Advance once per fresh local tick, never once per replayed input.
        // All effects of contact (including hit markers, damage, attachments,
        // secondary projectiles and RNG writes) stay in the scratch world.
        if !p.flights.is_empty() {
            std::mem::swap(&mut self.projectiles, &mut p.flights);
            let positions = self.make_snapshots();
            let _ = self.advance_projectiles(self.sim_tick, &positions, &lifts);
            std::mem::swap(&mut self.projectiles, &mut p.flights);
            p.flights.retain(|q| q.owner_predicts);
        }
        let cues = std::mem::replace(&mut self.audio_events, audio_events);
        let effects = std::mem::replace(&mut self.vfx, vfx);
        macro_rules! restore { ($($f:ident),+) => {$(self.$f=$f;)+}; }
        restore!(
            units,
            equipments,
            vits_buf,
            pickups,
            projectiles,
            attached_needles,
            active_effects,
            surface_hits,
            beam_contacts,
            impulses,
            corpse_cmds,
            rng
        );
        self.online.as_mut().unwrap().look[i] = look;
        self.sim_tick = tick;
        (self.next_id, self.next_pickup) = ids;
        if let (Some(m), Some(v)) = (&mut self.stock, released) {
            m.released = v;
        }

        // Use the game's position update classification and bounded linear
        // correction. A warp intentionally breaks the previous interpolant.
        let mut display = Vec3::default();
        // Each correction spans both the local samples acknowledged by
        // one host update and the movement still being replayed. Once the
        // last movement is acknowledged, idle packets add no extra delay.
        let moving_samples = p.pending.iter().rposition(|step| {
            let input = &step.cmd.input;
            input.move_fwd != 0. || input.move_right != 0.
        }).map_or(0, |index| index as u32 + 1);
        if moving_samples > 0 {
            // The neutral inputs behind the last move are braking samples.
            // Keep their span until the late stop has been reconciled,
            // without extending the span on subsequent idle updates.
            let braking_samples = p.pending.len() as u32 - moving_samples;
            p.position_samples = p.position_samples.max(braking_samples);
        }
        let warp = unsafe {
            h3_prediction_correct(
                &from,
                &view.body.pos,
                i32::from(view.body.in_lift),
                0,
                p.position_samples + moving_samples,
                &mut display,
            )
        } != 0;
        p.position_samples = if warp { 0 } else { p.position_samples.saturating_sub(1) };
        if !warp {
            view.body.prev_pos = previous.body.pos;
            view.body.pos = display;
            // Retain the local motor's acceleration through a turn. A
            // late forward command must not accelerate a reversing player
            // twice. Lifts, jumps and landing use the replayed velocity.
            if local_ground && view.body.grounded {
                view.body.vel.x = local_velocity.x;
                view.body.vel.y = local_velocity.y;
            }
            view.previous = DisplaySample::capture(&previous);
        }
        // The first-person cue counter is monotonic. The simulation sequence
        // can go backwards when a hold spans a network interruption. Once
        // both sides have released that trigger and its entire burst has
        // settled, retire any rejected prediction. It must not mask the next
        // trigger press, or make the animator play a shot on a negative edge.
        let mut fired = [false; 2];
        let fired_now = view.last_fired_tick == p.through_tick;
        let owner = &self.units[i];
        let confirmed = [owner.fire_seq, owner.dual_fire_seq];
        let mut serial = [previous.fire_seq, previous.dual_fire_seq];
        for (slot, button) in [BTN_FIRE_PRIMARY, BTN_FIRE_LEFT].into_iter().enumerate() {
            let current = [view.fire_seq, view.dual_fire_seq][slot];
            if current > p.fire[slot] {
                serial[slot] = serial[slot].wrapping_add(current - p.fire[slot]);
                p.fire[slot] = current;
                fired[slot] = true;
            } else if current < p.fire[slot]
                && current == confirmed[slot]
                && !owner.input.held(button)
                && !p.pending.iter().any(|s| s.cmd.input.held(button))
            {
                p.fire[slot] = current;
                p.launches[slot] = launch_keys(owner)[slot];
                let weapon = if slot == 0 { &owner.primary } else {
                    owner.dual.as_ref().unwrap_or(&owner.primary)
                };
                let fire_key = &self.sandbox.weapons[weapon.weapon_idx].fire_audio_key;
                p.heard.retain(|(_, hand, key)| {
                    (*hand as usize & 1) != slot || (key != fire_key && key != "plasma_pistol_overcharge")
                });
            }
        }
        // Reclaimer's scripted set_ammo and grants are explicit overrides.
        if !self.script.active() {
            reconcile_weapon(
                &mut p.weapon_ticks[0], Some(&previous.primary), Some(&mut view.primary),
                before_action[0], fired[0], fired_now, &self.sandbox,
            );
            reconcile_weapon(
                &mut p.weapon_ticks[1], previous.dual.as_ref(), view.dual.as_mut(),
                before_action[1], fired[1], fired_now, &self.sandbox,
            );
        }
        [view.fire_seq, view.dual_fire_seq] = serial;
        for cue in cues {
            if let Some(hand) = cue.source_id {
                let slot = (hand & 1) as usize;
                let w = if slot == 0 {
                    &view.primary
                } else {
                    view.dual.as_ref().unwrap_or(&view.primary)
                };
                if fired_now
                    && !fired[slot]
                    && (cue.key == self.sandbox.weapons[w.weapon_idx].fire_audio_key
                        || cue.key == "plasma_pistol_overcharge")
                {
                    continue;
                }
                p.heard.push_back((tick, hand, cue.key.clone()));
            }
            self.audio_events.push(cue);
        }
        for v in &mut p.effects {
            v.ttl -= DT;
        }
        p.effects.retain(|v| v.ttl > 0.);
        p.effects.append(&mut p.flashes);
        p.effects.extend(effects.into_iter().filter(|v| {
            matches!(v.kind, VfxKind::Tracer(_) | VfxKind::Beam(_)) && local_weapon_fx(v, i)
        }));
        self.listener_zoom(
            (previous.zoom.level, previous.primary.weapon_idx),
            (view.zoom.level, view.primary.weapon_idx),
        );
        p.motion
            .update(&view, &self.sandbox.weapons[view.primary.weapon_idx]);
        p.unit = Some(view);
        p.changed = true;
        p.poses = p.poses.wrapping_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grouped_receipt_retires_one_run_and_leaves_the_next_press() {
        let mut p = Prediction::default();
        let forward = PlayerInput { move_fwd: 1., ..Default::default() };
        let mut cmd = Command::default();
        for through in 1..=4 {
            cmd.input = PlayerInput { move_fwd: through as f32 / 4., ..forward };
            if through == 4 {
                cmd.input.buttons = crate::physics::BTN_JUMP;
            }
            p.pending.push_back(Pending { through, cmd });
        }
        p.consume(3, &forward);
        assert_eq!(p.position_samples, 3);
        assert_eq!(p.pending.len(), 1);
        assert_eq!(p.pending[0].cmd.input.buttons, crate::physics::BTN_JUMP);
        p.consume(3, &forward);
        assert_eq!(p.pending.len(), 1);
        p.consume(4, &cmd.input);
        assert!(p.pending.is_empty());
        p.reset();
        assert_eq!(p.position_samples, 0);
    }

    #[test]
    fn position_correction_tests_full_warp_distance_before_interpolating() {
        let correct = |x, samples| {
            let target = Vec3::new(x, 0., 0.);
            let mut out = Vec3::ZERO;
            let warp = unsafe {
                h3_prediction_correct(&Vec3::ZERO, &target, 0, 0, samples, &mut out)
            };
            (warp, out.x)
        };
        let (warp, full) = correct(0.4, 1);
        let (group_warp, part) = correct(0.4, 4);
        assert_eq!((warp, group_warp), (0, 0));
        assert!(part > 0. && part < full && full < 0.4);
        assert_eq!(correct(10., 20), (1, 10.));
    }

    #[test]
    fn only_predict_barrels_created_by_the_distributed_guest() {
        assert!(!predicts_projectile(0)); // rocket, charged plasma pistol
        assert!(predicts_projectile(1)); // assault rifle, needler
        assert!(predicts_projectile(2)); // sniper, plasma pistol
        assert!(!predicts_projectile(-1));
        assert!(!predicts_projectile(3));
    }

    #[test]
    fn distributed_weapon_clock_uses_latest_server_value_at_expiry() {
        let mut display = Rounds { loaded: 32, inventory: 64, age: 0.0 };
        let shot = Rounds { loaded: 31, ..display };
        let mut ticks = 0;
        let limits = (32, 128);
        display.update(&shot, &mut ticks, true, limits);
        assert_eq!(display, shot);
        assert_eq!(ticks, 30);
        let earlier = Rounds { loaded: 32, inventory: 20, age: 0.25 };
        for remaining in (1..30).rev() {
            display.update(&earlier, &mut ticks, false, limits);
            assert_eq!(ticks, remaining);
            assert_eq!(display, shot);
        }
        let latest = Rounds { loaded: 30, inventory: 16, age: 0.3 };
        display.update(&latest, &mut ticks, false, limits);
        assert_eq!(display, latest);
        assert_eq!(ticks, 0);
        let excess = Rounds { loaded: 50, inventory: -1, age: 0.45 };
        display.update(&excess, &mut ticks, false, limits);
        assert_eq!(display, Rounds { loaded: 32, inventory: 0, age: 0.45 });
    }

    #[test]
    fn local_reload_and_energy_changes_refresh_independent_timers() {
        let mut mag = Rounds { loaded: 1, inventory: 6, age: 0.0 };
        let mut cell = Rounds { loaded: 0, inventory: 0, age: 0.25 };
        let mut ticks = [0; 2];
        let empty = Rounds { loaded: 0, ..mag };
        let used = Rounds { age: 0.4, ..cell };
        mag.update(&empty, &mut ticks[0], true, (6, 36));
        cell.update(&used, &mut ticks[1], true, (-1, 0));
        let auth = Rounds { loaded: 3, inventory: 12, age: 0.45 };
        for _ in 0..15 {
            mag.update(&auth, &mut ticks[0], false, (6, 36));
            cell.update(&auth, &mut ticks[1], false, (-1, 0));
        }
        assert_eq!(cell, used);
        assert_eq!(mag, empty);
        let reloaded = Rounds { loaded: 6, inventory: 0, age: 0.0 };
        mag.update(&reloaded, &mut ticks[0], true, (6, 36));
        assert_eq!(ticks, [30, 15]);
        for _ in 0..15 {
            mag.update(&auth, &mut ticks[0], false, (6, 36));
            cell.update(&auth, &mut ticks[1], false, (-1, 0));
        }
        assert_eq!(mag, reloaded);
        assert_eq!(cell, Rounds { age: 0.45, ..used });
        assert_eq!(ticks, [15, 0]);
    }
}
