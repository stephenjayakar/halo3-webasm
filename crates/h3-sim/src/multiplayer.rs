//! WebSocket transport boundary for the synchronous play session.
//! All machines step the same simulation, including the authority. No input
//! device, render frame, roster sort or camera can renumber the simulation.
use crate::{
    clock::{DT, TICK_HZ},
    game::Simulation,
    network_session::{Command, Session},
    physics::PlayerInput,
};
use serde::Deserialize;
use std::collections::VecDeque;

#[derive(Deserialize)]
pub struct Slot {
    pub name: String,
    pub team: i32,
    pub bot: bool,
}

#[derive(Deserialize)]
pub struct Setup {
    pub local: usize,
    pub mode: u32,
    pub seed: u32,
    pub roster: Vec<Slot>,
    #[serde(default)]
    pub rules: Option<crate::variant_editor::Rules>,
}

// source/game/game_time.cpp::game_time_update. Only the fields needed by
// the active network branch are exposed to the C++ adapter.
#[repr(C)]
struct Timing {
    tick: i32,
    hz: i32,
    tick_length: f32,
    rate: f32,
    remainder: f32,
    last: i32,
    smooth: f32,
    target: f32,
}
extern "C" {
    fn h3_network_time(state: &mut Timing, client: i32, limit: i32, dt: f32) -> i32;
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            tick: 0,
            hz: TICK_HZ as i32,
            tick_length: DT,
            rate: 1.,
            remainder: 0.,
            last: -1,
            smooth: 0.,
            target: 0.,
        }
    }
}

pub(crate) struct NetworkMatch {
    pub(crate) session: Session,
    pub(crate) prediction: Option<Box<crate::game::network_prediction::Prediction>>,
    pub rows: [[f32; crate::frame::UNIT_STRIDE]; 8],
    timing: Timing,
    outbox: VecDeque<Vec<u8>>,
    pub look: [[f32; 2]; 8],
    failed: bool,
}

impl NetworkMatch {
    fn send(&mut self, bytes: Vec<u8>) {
        // A stalled WebSocket must not accumulate unbounded updates.
        if self.outbox.len() == 128 || bytes.is_empty() || bytes.len() > 4090 {
            self.failed = true;
        } else {
            self.outbox.push_back(bytes);
        }
    }
}

impl Simulation {
    /// Called only after every peer reports the same simulation and map revision.
    pub fn start_online(&mut self, setup: Setup) -> Result<(), &'static str> {
        let Setup {
            local,
            mode,
            seed,
            roster,
            rules,
        } = setup;
        let custom = rules.as_ref().map(|r| self.sandbox.swat.build_custom(mode, r)).transpose()?;
        let humans = roster.iter().take_while(|p| !p.bot).count();
        let teams = custom.as_ref().map(|s| &s.variant)
            .or_else(|| self.sandbox.swat.original(mode))
            .map_or(mode == 1, |v| v.teams_enabled());
        if humans == 0
            || roster.len() > 8
            || local >= humans
            || (mode > 4 && self.sandbox.swat.original(mode).is_none())
            || seed == 0
            || roster[humans..].iter().any(|p| !p.bot)
            || roster.iter().any(|p| {
                p.name.is_empty()
                    || p.name.chars().count() > 15
                    || p.name.chars().any(char::is_control)
                    || if teams {
                        !matches!(p.team, 0 | 1)
                    } else {
                        p.team != -1
                    }
            })
        {
            return Err("Invalid multiplayer roster");
        }
        let session =
            Session::new(local, humans).ok_or("Unable to initialize the synchronous world")?;
        self.editor = None;
        self.sandbox.swat.custom = custom;
        self.human_count = humans;
        self.local = local;
        self.online = Some(NetworkMatch {
            session,
            prediction: (local != 0).then(Default::default),
            rows: [[0.; crate::frame::UNIT_STRIDE]; 8],
            timing: Timing::default(),
            outbox: VecDeque::new(),
            look: [[0.; 2]; 8],
            failed: false,
        });
        self.populate_match((roster.len() - humans) as u32, mode, seed, &roster);
        Ok(())
    }

    pub fn receive_packet(&mut self, sender: usize, bytes: &[u8]) -> bool {
        let Some(net) = &mut self.online else {
            return false;
        };
        if sender == self.local
            || sender >= self.human_count
            || bytes.is_empty()
            || bytes.len() > 4090
        {
            return false;
        }
        let accepted = net.session.receive(sender, bytes);
        // The reliable ordered channel cannot skip an authority update.
        // An invalid action submitted by a guest may safely be ignored.
        net.failed |= net.session.failed() || (!accepted && self.local != 0);
        accepted
    }

    pub fn packet_front(&self) -> Option<&[u8]> {
        self.online.as_ref()?.outbox.front().map(Vec::as_slice)
    }
    pub fn take_packet(&mut self) -> Option<Vec<u8>> {
        self.online.as_mut()?.outbox.pop_front()
    }
    pub fn network_failed(&self) -> bool {
        self.online
            .as_ref()
            .is_some_and(|n| n.failed || n.session.failed())
    }
    pub fn updates_queued(&self) -> usize {
        self.online.as_ref().map_or(0, |n| n.session.queued())
    }

    pub(crate) fn network_frame(&mut self) -> u32 {
        let Some(net) = &mut self.online else {
            return self.clock.advance(self.frame_dt);
        };
        if net.failed || net.session.failed() {
            return 0;
        }
        let client = self.local != 0;
        let limit = net.session.available();
        let due = unsafe { h3_network_time(&mut net.timing, client.into(), limit, self.frame_dt) };
        self.clock
            .commit_network_frame(due as u32, net.timing.remainder);
        if let Some(p) = &mut net.prediction {p.begin(self.frame_dt, due as u32);}
        due as u32
    }

    fn sampled_input(&self) -> Command {
        Command {
            input: PlayerInput {
                buttons: self.human_input.buttons | self.latched_buttons,
                prev_buttons: self.units[self.local].input.buttons,
                switch_grenade: self.pending_switch_grenade,
                give_weapon_idx: -1,
                give_equip_idx: -1,
                ..self.human_input
            },
            look: self.controls.look_axes,
        }
    }

    fn clear_actions(&mut self) {
        self.latched_buttons = 0;
        self.pending_switch_grenade = 0;
        self.pending_give_weapon = -1;
        self.pending_give_equip = -1;
    }

    // Input submission is a display-time operation on a client. Waiting for
    // an authority update to submit it would deadlock the first tick.
    pub fn dispatch_input(&mut self, now_ms: u32) {
        if self.local == 0 {
            if let Some(net) = &mut self.online { net.session.update_lag_window(now_ms); }
            return;
        }
        let local = self.sampled_input();
        let Some(net) = &mut self.online else { return };
        // Session accumulates this edge even when c_simulation_view throttles the packet.
        self.pending_switch_grenade = 0;
        let edge=net.prediction.as_ref().is_some_and(|p|p.transition(&local.input));
        let clicks = self.latched_buttons & !self.human_input.buttons
            & crate::network_session::CLICK_BUTTONS;
        let packet = net.session.dispatch_sample(now_ms, local, edge, clicks);
        if let Some(p) = &mut net.prediction {
            p.sample(local, net.session.last_sent_action(), packet.is_some(), clicks);
        }
        if let Some(packet) = packet {
            net.send(packet);
            self.clear_actions();
        }
    }

    pub(crate) fn receive_commands(&mut self) -> bool {
        let local = self.sampled_input();
        let Some(net) = &mut self.online else {
            self.units[self.local].input = PlayerInput {
                give_weapon_idx: self.pending_give_weapon,
                give_equip_idx: self.pending_give_equip,
                ..local.input
            };
            self.clear_actions();
            return true;
        };
        let seed = self.rng.network_seed();
        let commands = if self.local == 0 {
            net.session.host_tick(local, seed).map(|(commands, bytes)| {
                if self.human_count > 1 {
                    net.send(bytes);
                }
                commands
            })
        } else {
            net.session.client_tick(seed)
        };
        let Some(commands) = commands else {
            net.failed = true;
            return false;
        };
        for (i, command) in commands.iter().take(self.human_count).enumerate() {
            let u = &mut self.units[i];
            let previous = u.input.buttons;
            if let Some(cmd) = command {
                u.input = cmd.input;
                net.look[i] = cmd.look;
            } else {
                // A missing controller has no actions. Preserve the current
                // facing (including the authored initial spawn orientation).
                u.input = PlayerInput {
                    yaw: u.body.yaw,
                    pitch: u.body.pitch,
                    ..Default::default()
                };
                net.look[i] = [0.; 2];
            }
            u.input.prev_buttons = previous;
            u.input.give_weapon_idx = -1;
            u.input.give_equip_idx = -1;
        }
        if let Some(p)=&mut net.prediction {
            p.consume(net.session.last_applied_action(), &self.units[self.local].input);
        }
        if self.local == 0 {
            self.clear_actions();
        }
        true
    }
}
