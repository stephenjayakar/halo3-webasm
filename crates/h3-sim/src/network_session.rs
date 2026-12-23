//! Transport-boundary synchronous multiplayer session wrapper over the
//! `@source`-compiled Halo 3 routines in [`crate::network_world`],
//! [`crate::network_action`], and [`crate::network_packets`]:
//! - `source/simulation/simulation_world.cpp` (`c_simulation_world::process_input`,
//!   `c_simulation_world::distribute_update`, `simulation_world_handle_synchronous_update`,
//!   `c_simulation_world::build_update` client dequeue)
//! - `source/simulation/simulation_view.cpp` (`c_simulation_view::handle_synchronous_actions`,
//!   `c_simulation_view::dispatch_synchronous_actions`)
//! - `source/simulation/simulation_players.cpp` (`c_simulation_player::generate_action`)
//! - `source/simulation/simulation.cpp` (`simulation_build_player_and_actor_update`,
//!   determinism `verify_game_time` / `verify_random` check)
//! - `source/networking/messages/network_messages_simulation_synchronous.cpp` &
//!   `source/simulation/simulation_encoding.cpp` (`synchronous-actions`, `synchronous-update`,
//!   `player_action_encode`, `player_action_decode`)
//!
//! # Transport Boundary & Documented Platform Extension
//! The parent layer owns `Simulation`, browser I/O, outer WebSocket envelope
//! (`type: u8`, `slot: u8`, `match: u32` = 6 bytes out of `4096`), clocks, and FFI.
//! Every payload emitted or accepted by [`Session`] fits strictly within
//! [`MAX_PAYLOAD_BYTES`] (`4090` bytes).
//!
//! Because Halo 3's original `player_action` bitstream resolves grenade slots and
//! zoom levels locally on the client rather than transmitting raw browser events,
//! [`Session`] wraps the exact original Halo 3 bitstream with a minimal, fail-closed
//! platform extension carrying three browser-authority inputs outside
//! `player_action`:
//! 1. `raw_zoom_button: bool` — raw `BTN_ZOOM` hold bit for deterministic
//!    `Simulation::update_zoom` across authority and guests.
//! 2. `switch_grenade_delta: i8` (`-127..=127`) — once-only relative grenade cycle
//!    edge. Latched across throttled client `dispatch()` calls, accumulated once per
//!    strictly newer guest `action_number` on the host, emitted once on the next
//!    30 Hz `host_tick()`, and cleared so Halo 3's 2.0 s held-input window or
//!    duplicate retransmissions never repeat the edge.
//! 3. `look: [f32; 2]` — finite normalized original stick axes (`[-1.0, 1.0]`,
//!    `+0.0` canonicalized) required by `h3_player_zoom_step`.
//!
//! Host updates also echo the original synchronous action number selected for
//! each slot. A guest only retires inputs when it actually consumes that update.
//! The echo never authorizes a position, hit, ammo count or score.
//!
//! Per-player `PlayerInput::prev_buttons` is tracked deterministically across
//! applied 30 Hz ticks on both authority and guests (not transmitted on the wire).
//! Debug sandbox grants (`give_weapon_idx`, `give_equip_idx`) are never encoded and
//! always decode to `-1`.
//!
//! ## Wire Layouts
//! - **Guest -> Host Actions (`PACKET_KIND_ACTIONS = 0xA1`)**, `23..=59` bytes:
//!   - `[0]` `kind: u8 = 0xA1`
//!   - `[1]` `ext_flags: u8` (`bit 0 = has_extension`, `bit 1 = raw_zoom_button`,
//!     bits 3, 4 and 5 carry completed primary, secondary and zoom clicks.
//!     The remaining bits must be zero.)
//!   - `[2]` `switch_grenade_delta: i8` (`-127..=127`)
//!   - `[3..7]` `look[0]: f32` LE (`[-1.0, 1.0]`, finite, non-negative-zero)
//!   - `[7..11]` `look[1]: f32` LE (`[-1.0, 1.0]`, finite, non-negative-zero)
//!   - `[11..]` exact Halo 3 `synchronous-actions` bitstream (`12..=48` bytes)
//! - **Host -> Guest Update (`PACKET_KIND_UPDATE = 0xB2`)**, `34..=438` bytes:
//!   - `[0]` `kind: u8 = 0xB2`
//!   - `[1]` `ext_mask: u8` (must equal `player_valid_mask` and fit in `0..humans`)
//!   - `[2..4]` LE u16, low 9 bits are core_len (30..=322), upper 7 bits
//!     give the host's remaining send window after this update
//!   - `[4..4 + core_len]` exact Halo 3 `synchronous-update` bitstream
//!   - trailing `14 * ext_mask.count_ones()` bytes, one record per set slot in ascending
//!     order: `[flags: u8 (bit 0 = raw_zoom_button, bits 1..7 = 0), switch_grenade_delta: i8,
//!     look[0]: f32 LE, look[1]: f32 LE, action_number: i32 LE (-1 for the host)]`.

use std::collections::VecDeque;

use crate::network_action::{
    action_to_player_input_with_extension, decode_action, encode_action,
    player_input_to_action_with_context, ActionStateContext, PlatformInputExtension,
};
use crate::network_packets::{
    decode_actions, decode_update, encode_actions, encode_update, MAX_ACTIONS_WIRE_BYTES,
    MAX_UPDATE_WIRE_BYTES, MIN_ACTIONS_WIRE_BYTES, MIN_UPDATE_WIRE_BYTES,
};
use crate::network_world::{
    ApplyTickError, AuthorityTick, DispatchedActionMessage, NetworkWorld, PlayerActionBytes,
    HOST_PEER, MAX_HUMANS,
};
use crate::physics::{PlayerInput, BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_ZOOM};

pub const MAX_PAYLOAD_BYTES: usize = 4090;
pub const PACKET_KIND_ACTIONS: u8 = 0xA1;
pub const PACKET_KIND_UPDATE: u8 = 0xB2;

const ACTIONS_HEADER_BYTES: usize = 11;
const UPDATE_HEADER_BYTES: usize = 4;
const CORE_LENGTH_BITS: u32 = 9;
const CORE_LENGTH_MASK: u16 = (1 << CORE_LENGTH_BITS) - 1;
const _: () = assert!(MAX_UPDATE_WIRE_BYTES <= CORE_LENGTH_MASK as usize);
const SLOT_EXT_BYTES: usize = 14;

const EXT_FLAG_PRESENT: u8 = 1 << 0;
const EXT_FLAG_RAW_ZOOM: u8 = 1 << 1;
// A mouse press AND release can both occur between two browser samples.
// Carry its edge alongside the held controls, in the existing header. The
// synchronous world may reuse the last action for up to two seconds.
const CLICK_FLAGS: [(u8, u32); 3] = [
    (1 << 3, BTN_FIRE_PRIMARY),
    (1 << 4, BTN_FIRE_LEFT),
    (1 << 5, BTN_ZOOM),
];
pub(crate) const CLICK_BUTTONS: u32 = BTN_FIRE_PRIMARY | BTN_FIRE_LEFT | BTN_ZOOM;
const EXT_FLAGS_ALLOWED: u8 = EXT_FLAG_PRESENT | EXT_FLAG_RAW_ZOOM
    | CLICK_FLAGS[0].0 | CLICK_FLAGS[1].0 | CLICK_FLAGS[2].0;
const SLOT_FLAG_RAW_ZOOM: u8 = 1 << 0;

#[derive(Clone, Copy, Debug, Default)]
pub struct Command {
    pub input: PlayerInput,
    pub look: [f32; 2],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct SlotExtension {
    action_number: i32,
    raw_zoom_button: bool,
    switch_grenade_delta: i8,
    look: [f32; 2],
}

#[derive(Clone, Debug)]
pub struct Session {
    world: NetworkWorld,
    pending_exts: VecDeque<[SlotExtension; MAX_HUMANS]>,
    pending_local_switch_grenade: i8,
    remote_ext: [SlotExtension; MAX_HUMANS],
    remote_pending_switch_grenade: [i8; MAX_HUMANS],
    prev_buttons: [u32; MAX_HUMANS],
    remote_presses: [u32; MAX_HUMANS],
    sent: i32,
    applied: i32,
    host_remaining: usize,
    fatal_error: bool,
}

#[inline]
fn sanitize_axis(v: f32) -> f32 {
    if !v.is_finite() {
        0.0
    } else {
        let clamped = v.clamp(-1.0, 1.0);
        if clamped == 0.0 {
            0.0
        } else {
            clamped
        }
    }
}

#[inline]
fn sanitize_look(look: [f32; 2]) -> [f32; 2] {
    [sanitize_axis(look[0]), sanitize_axis(look[1])]
}

#[inline]
fn decode_look_axis(bytes: [u8; 4]) -> Option<f32> {
    let v = f32::from_le_bytes(bytes);
    if !v.is_finite() || !(-1.0..=1.0).contains(&v) || v.to_bits() == (-0.0f32).to_bits() {
        None
    } else {
        Some(v)
    }
}

#[inline]
fn accumulate_grenade_delta(cur: i8, delta: i32) -> i8 {
    i32::from(cur).saturating_add(delta).clamp(-127, 127) as i8
}

fn encode_actions_packet(
    msg: &DispatchedActionMessage,
    clicks: u32,
    ext: Option<SlotExtension>,
) -> Option<Vec<u8>> {
    let core = encode_actions(msg)?;
    let has_action = (msg.action_mask & 1) != 0;
    let (ext_flags, delta, look) = match (has_action, ext) {
        (true, Some(e)) => {
            if e.switch_grenade_delta == i8::MIN {
                return None;
            }
            let mut flags = EXT_FLAG_PRESENT
                | if e.raw_zoom_button {
                    EXT_FLAG_RAW_ZOOM
                } else {
                    0
                };
            for (bit, button) in CLICK_FLAGS {
                if clicks & button != 0 {
                    flags |= bit;
                }
            }
            (flags, e.switch_grenade_delta, sanitize_look(e.look))
        }
        (false, None) => (0u8, 0i8, [0.0f32; 2]),
        _ => return None,
    };

    let total = ACTIONS_HEADER_BYTES + core.len();
    if total > MAX_PAYLOAD_BYTES {
        return None;
    }

    let mut out = Vec::with_capacity(total);
    out.push(PACKET_KIND_ACTIONS);
    out.push(ext_flags);
    out.push(delta as u8);
    out.extend_from_slice(&look[0].to_le_bytes());
    out.extend_from_slice(&look[1].to_le_bytes());
    out.extend_from_slice(&core);
    Some(out)
}

fn decode_actions_packet(bytes: &[u8]) -> Option<(DispatchedActionMessage, Option<SlotExtension>, u32)> {
    if bytes.len() < ACTIONS_HEADER_BYTES + MIN_ACTIONS_WIRE_BYTES
        || bytes.len() > ACTIONS_HEADER_BYTES + MAX_ACTIONS_WIRE_BYTES
    {
        return None;
    }
    if bytes[0] != PACKET_KIND_ACTIONS {
        return None;
    }
    let ext_flags = bytes[1];
    if (ext_flags & !EXT_FLAGS_ALLOWED) != 0 {
        return None;
    }
    let has_ext = (ext_flags & EXT_FLAG_PRESENT) != 0;
    let raw_zoom = (ext_flags & EXT_FLAG_RAW_ZOOM) != 0;
    let mut clicks = 0;
    for (bit, button) in CLICK_FLAGS {
        if ext_flags & bit != 0 {
            clicks |= button;
        }
    }
    let delta = bytes[2] as i8;
    if delta == i8::MIN {
        return None;
    }
    let look_x = decode_look_axis([bytes[3], bytes[4], bytes[5], bytes[6]])?;
    let look_y = decode_look_axis([bytes[7], bytes[8], bytes[9], bytes[10]])?;

    let msg = decode_actions(&bytes[ACTIONS_HEADER_BYTES..])?;
    let has_action = (msg.action_mask & 1) != 0;
    if has_ext != has_action {
        return None;
    }

    let ext = if has_ext {
        Some(SlotExtension {
            action_number: msg.action_number,
            raw_zoom_button: raw_zoom,
            switch_grenade_delta: delta,
            look: [look_x, look_y],
        })
    } else {
        if clicks != 0 || raw_zoom || delta != 0 || look_x != 0.0 || look_y != 0.0 {
            return None;
        }
        None
    };

    Some((msg, ext, clicks))
}

fn encode_update_packet(
    tick: &AuthorityTick,
    slot_exts: &[SlotExtension; MAX_HUMANS],
    remaining: i32,
) -> Option<Vec<u8>> {
    if (tick.player_valid_mask & !0xFF) != 0 {
        return None;
    }
    let ext_mask = tick.player_valid_mask as u8;
    let core = encode_update(tick)?;
    let core_len = u16::try_from(core.len()).ok()?;
    let ext_count = ext_mask.count_ones() as usize;
    let total = UPDATE_HEADER_BYTES + core.len() + ext_count * SLOT_EXT_BYTES;
    if total > MAX_PAYLOAD_BYTES {
        return None;
    }

    let mut out = Vec::with_capacity(total);
    out.push(PACKET_KIND_UPDATE);
    out.push(ext_mask);
    let remaining = u16::try_from(remaining).ok()?;
    if remaining > u16::MAX >> CORE_LENGTH_BITS {
        return None;
    }
    out.extend_from_slice(&(core_len | (remaining << CORE_LENGTH_BITS)).to_le_bytes());
    out.extend_from_slice(&core);
    for (slot, ext) in slot_exts.iter().enumerate() {
        if (ext_mask & (1u8 << slot)) != 0 {
            if ext.switch_grenade_delta == i8::MIN {
                return None;
            }
            let look = sanitize_look(ext.look);
            out.push(if ext.raw_zoom_button {
                SLOT_FLAG_RAW_ZOOM
            } else {
                0
            });
            out.push(ext.switch_grenade_delta as u8);
            out.extend_from_slice(&look[0].to_le_bytes());
            out.extend_from_slice(&look[1].to_le_bytes());
            out.extend_from_slice(&ext.action_number.to_le_bytes());
        }
    }
    Some(out)
}

fn decode_update_packet(
    bytes: &[u8],
    humans: usize,
) -> Option<(AuthorityTick, [SlotExtension; MAX_HUMANS], usize)> {
    if bytes.len() < UPDATE_HEADER_BYTES + MIN_UPDATE_WIRE_BYTES || bytes.len() > MAX_PAYLOAD_BYTES
    {
        return None;
    }
    if bytes[0] != PACKET_KIND_UPDATE {
        return None;
    }
    let ext_mask = bytes[1];
    let allowed_mask = ((1u32 << humans.min(MAX_HUMANS)) - 1) as u8;
    if (ext_mask & !allowed_mask) != 0 {
        return None;
    }
    let header = u16::from_le_bytes([bytes[2], bytes[3]]);
    let core_len = (header & CORE_LENGTH_MASK) as usize;
    let remaining = (header >> CORE_LENGTH_BITS) as usize;
    if !(MIN_UPDATE_WIRE_BYTES..=MAX_UPDATE_WIRE_BYTES).contains(&core_len) {
        return None;
    }
    let expected_len =
        UPDATE_HEADER_BYTES + core_len + (ext_mask.count_ones() as usize) * SLOT_EXT_BYTES;
    if bytes.len() != expected_len {
        return None;
    }

    let core_end = UPDATE_HEADER_BYTES + core_len;
    let tick = decode_update(&bytes[UPDATE_HEADER_BYTES..core_end])?;
    if tick.player_valid_mask != u32::from(ext_mask) {
        return None;
    }

    let mut slot_exts = [SlotExtension::default(); MAX_HUMANS];
    let mut cursor = core_end;
    for (slot, dst) in slot_exts.iter_mut().enumerate() {
        if (ext_mask & (1u8 << slot)) != 0 {
            let flags = bytes[cursor];
            if (flags & !SLOT_FLAG_RAW_ZOOM) != 0 {
                return None;
            }
            let delta = bytes[cursor + 1] as i8;
            if delta == i8::MIN {
                return None;
            }
            let look_x = decode_look_axis([
                bytes[cursor + 2],
                bytes[cursor + 3],
                bytes[cursor + 4],
                bytes[cursor + 5],
            ])?;
            let look_y = decode_look_axis([
                bytes[cursor + 6],
                bytes[cursor + 7],
                bytes[cursor + 8],
                bytes[cursor + 9],
            ])?;
            let action_number =
                i32::from_le_bytes(bytes[cursor + 10..cursor + 14].try_into().ok()?);
            if (slot == HOST_PEER && action_number != -1)
                || (slot != HOST_PEER && action_number < 0)
            {
                return None;
            }
            *dst = SlotExtension {
                action_number,
                raw_zoom_button: (flags & SLOT_FLAG_RAW_ZOOM) != 0,
                switch_grenade_delta: delta,
                look: [look_x, look_y],
            };
            cursor += SLOT_EXT_BYTES;
        }
    }
    if cursor != bytes.len() {
        return None;
    }

    Some((tick, slot_exts, remaining))
}

fn materialize_commands(
    player_valid_mask: u32,
    actions: &[PlayerActionBytes; MAX_HUMANS],
    slot_exts: &[SlotExtension; MAX_HUMANS],
    humans: usize,
    prev_buttons: &mut [u32; MAX_HUMANS],
) -> Option<[Option<Command>; MAX_HUMANS]> {
    let mut out = [None; MAX_HUMANS];
    for slot in 0..humans.min(MAX_HUMANS) {
        if (player_valid_mask & (1u32 << slot)) != 0 {
            let ext = slot_exts[slot];
            let p_ext = PlatformInputExtension {
                switch_grenade_delta: ext.switch_grenade_delta,
                raw_zoom_button: ext.raw_zoom_button,
            };
            let input = action_to_player_input_with_extension(
                &actions[slot],
                prev_buttons[slot],
                Some(p_ext),
            )
            .ok()?;
            prev_buttons[slot] = input.buttons;
            out[slot] = Some(Command {
                input,
                look: ext.look,
            });
        } else {
            prev_buttons[slot] = 0;
        }
    }
    Some(out)
}

impl Session {
    pub fn new(local: usize, humans: usize) -> Option<Self> {
        let world = NetworkWorld::new(local, humans).ok()?;
        Some(Self {
            host_remaining: world.maximum_updates(),
            world,
            pending_exts: VecDeque::new(),
            pending_local_switch_grenade: 0,
            remote_ext: [SlotExtension::default(); MAX_HUMANS],
            remote_pending_switch_grenade: [0; MAX_HUMANS],
            prev_buttons: [0; MAX_HUMANS],
            remote_presses: [0; MAX_HUMANS],
            sent: -1,
            applied: -1,
            fatal_error: false,
        })
    }

    #[inline]
    pub fn local(&self) -> usize {
        self.world.local_peer()
    }

    #[inline]
    pub fn humans(&self) -> usize {
        self.world.human_count()
    }

    #[inline]
    pub fn available(&self) -> i32 {
        self.world.available_updates().max(0)
    }

    /// Only project through ticks already waiting here or still available
    /// to the host. Received ticks don't grant a fresh full window if our
    /// replies (or another player's replies) stopped reaching the host.
    pub fn prediction_steps(&self) -> usize {
        (self.queued() + self.host_remaining).min(self.world.maximum_updates())
    }

    pub fn update_lag_window(&mut self, millis: u32) {
        if self.world.is_host() {
            self.world.update_lag_window(millis);
        }
    }

    #[inline]
    pub fn queued(&self) -> usize {
        self.world.queued_update_count()
    }

    #[inline]
    pub fn failed(&self) -> bool {
        self.fatal_error || self.world.is_out_of_sync() || self.world.is_determinism_failure()
    }

    pub fn last_sent_action(&self) -> i32 {
        self.sent
    }
    pub fn last_applied_action(&self) -> i32 {
        self.applied
    }

    /// The PC port provides a 3 ms path in dispatch_synchronous_actions.
    /// Use it at input transitions without raising idle traffic to display Hz.
    pub fn dispatch_interactive(
        &mut self,
        now_ms: u32,
        local: Command,
        edge: bool,
    ) -> Option<Vec<u8>> {
        self.dispatch_sample(now_ms, local, edge, 0)
    }

    pub fn dispatch_sample(
        &mut self,
        now_ms: u32,
        mut local: Command,
        edge: bool,
        clicks: u32,
    ) -> Option<Vec<u8>> {
        let clicks = clicks & local.input.buttons & CLICK_BUTTONS;
        local.input.buttons &= !clicks;
        self.world.set_fast_sim(edge || clicks != 0);
        let packet = self.dispatch_held(now_ms, local, clicks);
        self.world.set_fast_sim(false);
        packet
    }

    pub fn dispatch(&mut self, now_ms: u32, local: Command) -> Option<Vec<u8>> {
        self.dispatch_held(now_ms, local, 0)
    }

    fn dispatch_held(&mut self, now_ms: u32, local: Command, clicks: u32) -> Option<Vec<u8>> {
        if !self.world.is_client() || self.failed() {
            return None;
        }

        self.pending_local_switch_grenade = accumulate_grenade_delta(
            self.pending_local_switch_grenade,
            local.input.switch_grenade,
        );

        let (raw_action, base_ext) =
            player_input_to_action_with_context(&local.input, &ActionStateContext::default());
        let msg = self.world.submit_local_input(now_ms, &raw_action, 0)?;

        let ext = if (msg.action_mask & 1) != 0 {
            Some(SlotExtension {
                action_number: msg.action_number,
                raw_zoom_button: base_ext.raw_zoom_button,
                switch_grenade_delta: self.pending_local_switch_grenade,
                look: sanitize_look(local.look),
            })
        } else {
            None
        };
        let wire = encode_actions_packet(&msg, clicks, ext)?;
        if ext.is_some() {
            self.sent = msg.action_number;
            self.pending_local_switch_grenade = 0;
        }
        Some(wire)
    }

    pub fn receive(&mut self, sender: usize, bytes: &[u8]) -> bool {
        if self.failed() || bytes.is_empty() || bytes.len() > MAX_PAYLOAD_BYTES {
            return false;
        }

        if self.world.is_host() {
            if sender == HOST_PEER || sender >= self.humans() {
                return false;
            }
            let Some((msg, ext, clicks)) = decode_actions_packet(bytes) else {
                return false;
            };
            let Some(prev_seq) = self.world.peer_last_sequence(sender) else {
                return false;
            };
            if (msg.action_mask & 1) != 0 {
                let Some(ext) = ext else {
                    return false;
                };
                let Ok(input) = action_to_player_input_with_extension(
                    &msg.action,
                    self.prev_buttons[sender],
                    Some(PlatformInputExtension {
                        switch_grenade_delta: ext.switch_grenade_delta,
                        raw_zoom_button: ext.raw_zoom_button,
                    }),
                ) else {
                    return false;
                };
                if clicks & input.buttons != 0 {
                    return false;
                }
                if !self.world.accept_remote_input_with_checksum(
                    sender,
                    msg.action_number,
                    msg.update_number,
                    &msg.action,
                    msg.checksum,
                ) {
                    return false;
                }
                if msg.action_number > prev_seq {
                    // Several accepted display samples can land in one host tick.
                    // Preserve a short tap exactly as set_player_input does locally.
                    self.remote_presses[sender] |= clicks | (input.buttons & !self.prev_buttons[sender]);
                    self.remote_ext[sender].action_number = msg.action_number;
                    self.remote_ext[sender].raw_zoom_button = ext.raw_zoom_button;
                    self.remote_ext[sender].look = ext.look;
                    self.remote_pending_switch_grenade[sender] = accumulate_grenade_delta(
                        self.remote_pending_switch_grenade[sender],
                        i32::from(ext.switch_grenade_delta),
                    );
                }
                true
            } else {
                if ext.is_some() || msg.action_number < prev_seq {
                    return false;
                }
                self.world.accept_remote_ack(sender, msg.update_number)
            }
        } else {
            if sender != HOST_PEER {
                return false;
            }
            let Some((tick, slot_exts, remaining)) = decode_update_packet(bytes, self.humans()) else {
                return false;
            };
            if remaining > self.world.maximum_updates() {
                return false;
            }
            let slot = self.local();
            if tick.has_valid_action(slot) {
                let ack = slot_exts[slot].action_number;
                if ack < self.applied || ack > self.sent {
                    return false;
                }
            }
            match self.world.enqueue_authority_tick(&tick) {
                Ok(()) => {
                    self.host_remaining = remaining;
                    self.pending_exts.push_back(slot_exts);
                    true
                }
                Err(ApplyTickError::QueueFull) => {
                    self.fatal_error = true;
                    false
                }
                Err(_) => false,
            }
        }
    }

    pub fn host_tick(
        &mut self,
        local: Command,
        seed: u32,
    ) -> Option<([Option<Command>; MAX_HUMANS], Vec<u8>)> {
        if !self.world.is_host() || self.failed() {
            return None;
        }

        let (raw_local, base_local_ext) =
            player_input_to_action_with_context(&local.input, &ActionStateContext::default());
        let encoded_local = encode_action(&raw_local).ok()?;
        let quantized_local = decode_action(encoded_local.as_slice()).ok()?.raw;

        let mut tick = self
            .world
            .generate_tick_actions(Some(&quantized_local), seed)?;

        let mut slot_exts = [SlotExtension::default(); MAX_HUMANS];
        if tick.has_valid_action(HOST_PEER) {
            slot_exts[HOST_PEER] = SlotExtension {
                action_number: -1,
                raw_zoom_button: base_local_ext.raw_zoom_button,
                switch_grenade_delta: base_local_ext.switch_grenade_delta,
                look: sanitize_look(local.look),
            };
        }
        for slot in 1..self.humans() {
            if tick.has_valid_action(slot) {
                slot_exts[slot] = SlotExtension {
                    action_number: self.remote_ext[slot].action_number,
                    raw_zoom_button: self.remote_ext[slot].raw_zoom_button,
                    switch_grenade_delta: self.remote_pending_switch_grenade[slot],
                    look: self.remote_ext[slot].look,
                };
                self.remote_pending_switch_grenade[slot] = 0;
                let pressed = std::mem::take(&mut self.remote_presses[slot]);
                if pressed != 0 {
                    let mut input = action_to_player_input_with_extension(
                        &tick.actions[slot],
                        self.prev_buttons[slot],
                        Some(PlatformInputExtension {
                            switch_grenade_delta: slot_exts[slot].switch_grenade_delta,
                            raw_zoom_button: slot_exts[slot].raw_zoom_button,
                        }),
                    )
                    .ok()?;
                    if pressed & !input.buttons != 0 {
                        input.buttons |= pressed;
                        let (action, ext) = player_input_to_action_with_context(
                            &input,
                            &ActionStateContext::default(),
                        );
                        tick.actions[slot] = action;
                        slot_exts[slot].raw_zoom_button = ext.raw_zoom_button;
                    }
                }
            }
        }

        // simulation_world_get_available_updates accounts for the slowest
        // active view. Share its result outside the original bitstream.
        let wire = encode_update_packet(&tick, &slot_exts, self.available())?;
        let (decoded_tick, decoded_exts, _) = decode_update_packet(&wire, self.humans())?;
        let commands = materialize_commands(
            decoded_tick.player_valid_mask,
            &decoded_tick.actions,
            &decoded_exts,
            self.humans(),
            &mut self.prev_buttons,
        )?;
        Some((commands, wire))
    }

    pub fn client_tick(&mut self, seed: u32) -> Option<[Option<Command>; MAX_HUMANS]> {
        if !self.world.is_client() || self.failed() || self.world.queued_update_count() == 0 {
            return None;
        }
        let applied = self.world.apply_queued_authority_tick(seed).ok()?;
        let slot_exts = self.pending_exts.pop_front()?;
        if applied.determinism_failure || self.failed() {
            return None;
        }
        let slot = self.local();
        if applied.player_valid_mask & (1 << slot) != 0 {
            let ack = slot_exts[slot].action_number;
            if ack < self.applied || ack > self.sent {
                self.fatal_error = true;
                return None;
            }
            self.applied = ack;
        }
        materialize_commands(
            applied.player_valid_mask,
            &applied.actions,
            &slot_exts,
            self.humans(),
            &mut self.prev_buttons,
        )
    }
}
