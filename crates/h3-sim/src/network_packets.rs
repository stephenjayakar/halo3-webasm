//! Halo 3 synchronous multiplayer wire packet codecs (`synchronous-actions` and
//! `synchronous-update`) backed by `@source`-imported C++ routines in
//! `crates/h3-sim/native/network_packets.cpp.in` (reusing `player_action` and
//! `c_bitstream` from `crates/h3-sim/native/network_action.cpp.in`):
//! - `source/networking/messages/network_messages_simulation_synchronous.cpp`
//!   (`network_message_synchronous_encode_actions`,
//!    `network_message_synchronous_decode_actions`,
//!    `network_message_synchronous_encode_update`,
//!    `network_message_synchronous_decode_update`)
//! - `source/simulation/simulation_encoding.cpp`
//!   (`simulation_update_encode`, `simulation_update_decode`,
//!    `simulation_queue_encode`, `c_simulation_queue::decode`,
//!    `simulation_encoding_version_valid`)
//!
//! Targets browser System Link synchronous sessions with `1..=8` player machines
//! (one local human player per browser machine, normal `player_action` input).
//!
//! # Wire Fields Omitted by Original Codecs & Out-of-Band Requirements
//!
//! ## Must be carried out of band by the browser transport layer
//! 1. **Message framing & type discriminator**: Original Halo 3 wraps each payload in
//!    `c_network_message_type_collection::encode_message_header` (`type`: 8-bit message id,
//!    `38 = synchronous-update`, `40 = synchronous-actions`; `size`: 16-bit storage size).
//!    This codec serializes only the message body, so WebRTC/WebSocket framing must carry
//!    the message type discriminator and exact packet byte length.
//! 2. **Sender peer/slot identity (`slot: 1..human_count`)**: `synchronous-actions` does not
//!    contain a sender peer id (Halo 3 derives the client view from the `c_network_channel`).
//!    The host transport must tag incoming action packets with the authenticated peer slot
//!    before calling `NetworkWorld::accept_remote_input`.
//! 3. **Web-specific input extension (carried alongside, NOT in this codec)**:
//!    `PlatformInputExtension` (`raw_zoom_button`, `switch_grenade_delta`) and per-player
//!    `prev_buttons` are outside Halo 3's `player_action` wire format and must be carried
//!    alongside out of band when needed.
//! 4. **Standalone `synchronous-acknowledge` (message type `41`)**: If the transport sends
//!    update acknowledgements independently of `synchronous-actions`, frame them separately.
//!
//! ## Rust struct fields omitted on the wire
//! - `AuthorityTick::dispatched_peer_mask`: Host-local peer routing bitmask produced by
//!   `c_simulation_world::distribute_update`. Not present in Halo 3's wire format; ignored
//!   by [`encode_update`] and always decoded as `0` by [`decode_update`].
//! - Inactive action slots (`(player_valid_mask & (1 << slot)) == 0` in `AuthorityTick`, or
//!   `action_mask == 0` in `DispatchedActionMessage`): Omitted from the bitstream;
//!   [`decode_update`] and [`decode_actions`] always zero-initialize inactive slots
//!   (`[0u8; 116]`, matching `c_network_message_type_collection::decode_message`).
//! - `s_simulation_update_metadata` (`key-flags`, `async_buffer_position`,
//!   `film_storage_used`): Not represented in `AuthorityTick`; [`encode_update`] emits
//!   `key-flags = 1` (live synchronous update, no film keys), and [`decode_update`] parses
//!   and discards metadata.
//!
//! ## Wire bounds & intentionally excluded features
//! - `DispatchedActionMessage::checksum` and `AuthorityTick::action_test_flags` are 27-bit
//!   wire fields (`0..=0x07FF_FFFF`); values with upper bits `27..31` set are rejected.
//! - `DispatchedActionMessage::action_mask` supports single-user browser machines (`0` or
//!   `1`); split-screen masks (`bits 1..3`) are rejected on both encode and decode.
//! - `AuthorityTick::player_valid_mask` is restricted to slots `0..8` (`0x00..=0xFF`);
//!   slots `8..15` are rejected on both encode and decode.
//! - `AuthorityTick::flags` is a 4-bit wire field (`0..=15`, `simulation_encoding_version_valid`).
//! - AI actor controls (`actor_valid_mask`), machine-change updates (`machine_update_exists`),
//!   distributed player predictions (`prediction_mask`), film camera updates
//!   (`camera_valid_mask`), extra 32-word debug checksums (`checksums-exist`), and non-empty
//!   `bookkeeping` / `simulation` queues are never emitted and fail closed on decode.
//! - Debug sandbox weapon/equipment grants (`give_weapon_idx`, `give_equip_idx`) do not exist
//!   in `player_action` and are never transmitted on the wire.

use crate::network_world::{
    AuthorityTick, DispatchedActionMessage, PlayerActionBytes, MAX_HUMANS, PLAYER_ACTION_SIZE,
};
use std::mem::size_of;

pub const MIN_ACTIONS_WIRE_BYTES: usize = 12;
pub const MAX_ACTIONS_WIRE_BYTES: usize = 48;
pub const MIN_UPDATE_WIRE_BYTES: usize = 30;
pub const MAX_UPDATE_WIRE_BYTES: usize = 322;
pub const ACTION_TEST_FLAGS_MASK: u32 = (1u32 << 27) - 1;

#[repr(C)]
#[derive(Clone, Copy)]
struct RawSyncActions {
    action_number: i32,
    update_number: i32,
    action_mask: u32,
    checksum: u32,
    action: PlayerActionBytes,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct RawSyncUpdate {
    update_number: i32,
    flags: i16,
    dispatched_peer_mask: u8,
    _pad0: u8,
    verify_game_time: i32,
    verify_random: u32,
    player_valid_mask: u32,
    action_test_flags: u32,
    actions: [PlayerActionBytes; MAX_HUMANS],
}

const _: () = assert!(size_of::<RawSyncActions>() == 132);
const _: () = assert!(size_of::<RawSyncUpdate>() == 952);

impl RawSyncActions {
    const fn zeroed() -> Self {
        Self {
            action_number: 0,
            update_number: 0,
            action_mask: 0,
            checksum: 0,
            action: [0u8; PLAYER_ACTION_SIZE],
        }
    }
}

impl RawSyncUpdate {
    const fn zeroed() -> Self {
        Self {
            update_number: 0,
            flags: 0,
            dispatched_peer_mask: 0,
            _pad0: 0,
            verify_game_time: 0,
            verify_random: 0,
            player_valid_mask: 0,
            action_test_flags: 0,
            actions: [[0u8; PLAYER_ACTION_SIZE]; MAX_HUMANS],
        }
    }
}

extern "C" {
    fn h3_sync_actions_encode(
        msg: *const RawSyncActions,
        out_buf: *mut u8,
        out_cap: i32,
        out_bits: *mut i32,
    ) -> i32;

    fn h3_sync_actions_decode(
        in_buf: *const u8,
        in_len: i32,
        out_msg: *mut RawSyncActions,
        out_bits: *mut i32,
    ) -> i32;

    fn h3_sync_update_encode(
        tick: *const RawSyncUpdate,
        out_buf: *mut u8,
        out_cap: i32,
        out_bits: *mut i32,
    ) -> i32;

    fn h3_sync_update_decode(
        in_buf: *const u8,
        in_len: i32,
        out_tick: *mut RawSyncUpdate,
        out_bits: *mut i32,
    ) -> i32;
}

pub fn encode_actions(m: &DispatchedActionMessage) -> Option<Vec<u8>> {
    let raw = RawSyncActions {
        action_number: m.action_number,
        update_number: m.update_number,
        action_mask: m.action_mask,
        checksum: m.checksum,
        action: m.action,
    };
    let mut buf = [0u8; MAX_ACTIONS_WIRE_BYTES];
    let mut bits = 0i32;
    let n = unsafe {
        h3_sync_actions_encode(&raw, buf.as_mut_ptr(), buf.len() as i32, &mut bits)
    };
    if n > 0 && (n as usize) <= buf.len() {
        Some(buf[..n as usize].to_vec())
    } else {
        None
    }
}

pub fn decode_actions(bytes: &[u8]) -> Option<DispatchedActionMessage> {
    if bytes.is_empty() || bytes.len() > MAX_ACTIONS_WIRE_BYTES {
        return None;
    }
    let mut raw = RawSyncActions::zeroed();
    let mut bits = 0i32;
    let n = unsafe {
        h3_sync_actions_decode(bytes.as_ptr(), bytes.len() as i32, &mut raw, &mut bits)
    };
    if n == bytes.len() as i32 {
        Some(DispatchedActionMessage {
            action_number: raw.action_number,
            update_number: raw.update_number,
            action_mask: raw.action_mask,
            checksum: raw.checksum,
            action: raw.action,
        })
    } else {
        None
    }
}

pub fn encode_update(t: &AuthorityTick) -> Option<Vec<u8>> {
    let raw = RawSyncUpdate {
        update_number: t.update_number,
        flags: t.flags,
        dispatched_peer_mask: t.dispatched_peer_mask,
        _pad0: 0,
        verify_game_time: t.verify_game_time,
        verify_random: t.verify_random,
        player_valid_mask: t.player_valid_mask,
        action_test_flags: t.action_test_flags,
        actions: t.actions,
    };
    let mut buf = [0u8; MAX_UPDATE_WIRE_BYTES];
    let mut bits = 0i32;
    let n = unsafe {
        h3_sync_update_encode(&raw, buf.as_mut_ptr(), buf.len() as i32, &mut bits)
    };
    if n > 0 && (n as usize) <= buf.len() {
        Some(buf[..n as usize].to_vec())
    } else {
        None
    }
}

pub fn decode_update(bytes: &[u8]) -> Option<AuthorityTick> {
    if bytes.is_empty() || bytes.len() > MAX_UPDATE_WIRE_BYTES {
        return None;
    }
    let mut raw = RawSyncUpdate::zeroed();
    let mut bits = 0i32;
    let n = unsafe {
        h3_sync_update_decode(bytes.as_ptr(), bytes.len() as i32, &mut raw, &mut bits)
    };
    if n == bytes.len() as i32 {
        Some(AuthorityTick {
            update_number: raw.update_number,
            flags: raw.flags,
            dispatched_peer_mask: 0,
            verify_game_time: raw.verify_game_time,
            verify_random: raw.verify_random,
            player_valid_mask: raw.player_valid_mask,
            action_test_flags: raw.action_test_flags,
            actions: raw.actions,
        })
    } else {
        None
    }
}
