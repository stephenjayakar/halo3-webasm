//! Synchronous Halo 3 multiplayer authority/client world adapter compiled from
//! `crates/h3-sim/native/network_world.cpp.in` (`@source` direct compile of
//! `c_simulation_world::process_input`, `c_simulation_view::{handle_synchronous_actions,
//! dispatch_synchronous_actions}`, `c_simulation_player::{handle_local_input,
//! generate_action}`, `simulation_build_player_and_actor_update`,
//! `c_simulation_world::distribute_update`, `simulation_world_update_synchronous_views`,
//! `simulation_world_handle_synchronous_update`, `player_is_action_valid`, and
//! `player_action_clear`).
//!
//! # Usage Notes (`Simulation` integration)
//! - Embed `pub network: NetworkWorld` in `Simulation` (`NetworkWorld::default()`
//!   initializes a 1-human host at peer `0`).
//! - Start or restart a match with `sim.network.begin_match(local_peer, human_count)`
//!   (`local_peer` in `0..human_count`, `human_count` in `1..=8`, `0 = host`) or
//!   `sim.network.reset_match()`. Bots continue running inside `Simulation` without
//!   remote peer views.
//! - **Host (`local_peer == 0`)**:
//!   1. Feed each arriving client packet to
//!      `sim.network.accept_remote_input(slot, sequence, ack, &action_bytes)`.
//!   2. Once per 30 Hz sim tick, call
//!      `sim.network.generate_tick_actions(Some(&local_action), rng_seed)` to process
//!      local input, run Halo 3's 2.0 s input-hold / action validation across slots
//!      `0..human_count`, advance `next_update_number`, and produce an `AuthorityTick`
//!      to apply locally and relay to peers in `tick.dispatched_peer_mask`.
//! - **Client (`local_peer in 1..human_count`)**:
//!   1. Call `sim.network.submit_local_input(now_ms, &local_action, checksum)` to run
//!      `process_input` -> `dispatch_synchronous_actions` (preserving Halo 3's 33 ms /
//!      3 ms dispatch throttle and monotonic `action_number`). Send any returned
//!      `DispatchedActionMessage` to the host.
//!   2. Apply each arriving `AuthorityTick` in sequence via
//!      `sim.network.apply_authority_tick(&tick, rng_seed)` (or buffer ahead with
//!      `enqueue_authority_tick` + `apply_queued_authority_tick`). Apply the returned
//!      `AppliedAuthorityTick::actions` for each set bit in `player_valid_mask`.
//! - `PlayerActionBytes` (`[u8; 116]`) preserves the exact `0x74`-byte Halo 3
//!   `player_action` layout; use `clear_player_action()` and `is_player_action_valid()`
//!   at the transport boundary until the bitstream codec is wired in.

use std::collections::VecDeque;
use std::mem::size_of;

pub const MAX_HUMANS: usize = 8;
pub const HOST_PEER: usize = 0;
pub const PLAYER_ACTION_SIZE: usize = 116;
pub const MAX_QUEUED_UPDATES: usize = 128;
pub const CONTROL_TIMEOUT_SECS: f32 = 2.0;

pub type PlayerActionBytes = [u8; PLAYER_ACTION_SIZE];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkConfigError {
    InvalidHumanCount(usize),
    InvalidLocalPeer { local_peer: usize, human_count: usize },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApplyTickError {
    NotClient,
    NotActive,
    MalformedUpdate,
    OutOfOrder { expected: i32, received: i32 },
    QueueFull,
    NoQueuedUpdate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DispatchedActionMessage {
    pub action_number: i32,
    pub update_number: i32,
    pub action_mask: u32,
    pub checksum: u32,
    pub action: PlayerActionBytes,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuthorityTick {
    pub update_number: i32,
    pub flags: i16,
    pub dispatched_peer_mask: u8,
    pub verify_game_time: i32,
    pub verify_random: u32,
    pub player_valid_mask: u32,
    pub action_test_flags: u32,
    pub actions: [PlayerActionBytes; MAX_HUMANS],
}

impl AuthorityTick {
    pub fn has_valid_action(&self, slot: usize) -> bool {
        slot < MAX_HUMANS && (self.player_valid_mask & (1u32 << slot)) != 0
    }

    pub fn action_for(&self, slot: usize) -> Option<&PlayerActionBytes> {
        self.has_valid_action(slot).then(|| &self.actions[slot])
    }

    pub fn dispatched_to_peer(&self, peer: usize) -> bool {
        peer < MAX_HUMANS && (self.dispatched_peer_mask & (1u8 << peer)) != 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AppliedAuthorityTick {
    pub update_number: i32,
    pub player_valid_mask: u32,
    pub action_test_flags: u32,
    pub ack_update_number: i32,
    pub determinism_failure: bool,
    pub actions: [PlayerActionBytes; MAX_HUMANS],
}

impl AppliedAuthorityTick {
    pub fn has_valid_action(&self, slot: usize) -> bool {
        slot < MAX_HUMANS && (self.player_valid_mask & (1u32 << slot)) != 0
    }

    pub fn action_for(&self, slot: usize) -> Option<&PlayerActionBytes> {
        self.has_valid_action(slot).then(|| &self.actions[slot])
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawPlayerState {
    exists: u8,
    active: u8,
    pending_deletion: u8,
    _pad0: u8,
    state: i32,
    last_time: i32,
    last_action_flags: u32,
    last_action: PlayerActionBytes,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawViewState {
    exists: u8,
    active: u8,
    establishment_mode: u8,
    last_dispatch_valid: u8,
    view_type: i32,
    machine_index: i32,
    sync_action_number: i32,
    sync_update_number: i32,
    action_number: i32,
    last_dispatch_update: i32,
    last_dispatch_ms: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawWorldState {
    local_peer: i32,
    human_count: i32,
    world_type: i32,
    world_state: i32,
    next_update_number: i32,
    last_distributed_update_number: i32,
    maximum_updates: i32,
    game_time: i32,
    handoff_state: i32,
    handoff_time: u32,
    update_queue_applied_number: i32,
    update_queue_reset_value: i32,
    last_update_number: i32,
    update_queue_length: i32,
    update_queue_length_copy: i32,
    time_running: u8,
    immediate_update: u8,
    out_of_sync: u8,
    out_of_sync_determinism_failure: u8,
    fast_sim: u8,
    fatal_error: u8,
    _pad: [u8; 2],
    players: [RawPlayerState; MAX_HUMANS],
    views: [RawViewState; MAX_HUMANS],
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawDispatchedAction {
    action_number: i32,
    update_number: i32,
    action_mask: u32,
    checksum: u32,
    action: PlayerActionBytes,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawAuthorityTick {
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

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct RawAppliedTick {
    update_number: i32,
    player_valid_mask: u32,
    action_test_flags: u32,
    ack_update_number: i32,
    determinism_failure: u8,
    _pad: [u8; 3],
    actions: [PlayerActionBytes; MAX_HUMANS],
}

const _: () = assert!(size_of::<RawPlayerState>() == 132);
const _: () = assert!(size_of::<RawViewState>() == 32);
const _: () = assert!(size_of::<RawWorldState>() == 1380);
const _: () = assert!(size_of::<RawDispatchedAction>() == 132);
const _: () = assert!(size_of::<RawAuthorityTick>() == 952);
const _: () = assert!(size_of::<RawAppliedTick>() == 948);

extern "C" {
    fn h3_nw_action_clear(out: *mut u8);
    fn h3_nw_action_valid(raw: *const u8) -> i32;
    fn h3_nw_begin_match(state: *mut RawWorldState, local_peer: i32, human_count: i32);
    fn h3_nw_process_local_input(
        state: *mut RawWorldState,
        now_ms: u32,
        raw_action: *const u8,
        checksum: u32,
        out_msg: *mut RawDispatchedAction,
    ) -> i32;
    fn h3_nw_accept_remote_input(
        state: *mut RawWorldState,
        slot: i32,
        sequence: i32,
        ack: i32,
        raw_action: *const u8,
        checksum: u32,
    ) -> i32;
    fn h3_nw_accept_remote_ack(state: *mut RawWorldState, slot: i32, update_number: i32) -> i32;
    fn h3_nw_generate_tick_actions(
        state: *mut RawWorldState,
        has_local_action: i32,
        local_action: *const u8,
        local_checksum: u32,
        random_seed: u32,
        out_tick: *mut RawAuthorityTick,
    ) -> i32;
    fn h3_nw_enqueue_authority_tick(
        state: *mut RawWorldState,
        tick: *const RawAuthorityTick,
        max_queue_len: i32,
    ) -> i32;
    fn h3_nw_apply_queued_authority_tick(
        state: *mut RawWorldState,
        head_tick: *const RawAuthorityTick,
        local_random_seed: u32,
        out_applied: *mut RawAppliedTick,
    ) -> i32;
    fn h3_nw_available_updates(state: *const RawWorldState, out_max_unacked: *mut i32) -> i32;
    fn h3_nw_update_lag_window(state: *mut RawWorldState, now_ms: u32) -> i32;
}

impl Default for RawPlayerState {
    fn default() -> Self {
        Self {
            exists: 0,
            active: 0,
            pending_deletion: 0,
            _pad0: 0,
            state: -1,
            last_time: -1,
            last_action_flags: 0,
            last_action: [0; PLAYER_ACTION_SIZE],
        }
    }
}

impl Default for RawViewState {
    fn default() -> Self {
        Self {
            exists: 0,
            active: 0,
            establishment_mode: 0,
            last_dispatch_valid: 0,
            view_type: 0,
            machine_index: -1,
            sync_action_number: -1,
            sync_update_number: -1,
            action_number: 0,
            last_dispatch_update: -1,
            last_dispatch_ms: 0,
        }
    }
}

impl Default for RawWorldState {
    fn default() -> Self {
        Self {
            local_peer: 0,
            human_count: 1,
            world_type: 3,
            world_state: 4,
            next_update_number: 0,
            last_distributed_update_number: -1,
            maximum_updates: 32,
            game_time: 0,
            handoff_state: 0,
            handoff_time: u32::MAX,
            update_queue_applied_number: 0,
            update_queue_reset_value: -1,
            last_update_number: -1,
            update_queue_length: 0,
            update_queue_length_copy: 0,
            time_running: 0,
            immediate_update: 0,
            out_of_sync: 0,
            out_of_sync_determinism_failure: 0,
            fast_sim: 0,
            fatal_error: 0,
            _pad: [0; 2],
            players: [RawPlayerState::default(); MAX_HUMANS],
            views: [RawViewState::default(); MAX_HUMANS],
        }
    }
}

impl AuthorityTick {
    fn to_raw(&self) -> RawAuthorityTick {
        RawAuthorityTick {
            update_number: self.update_number,
            flags: self.flags,
            dispatched_peer_mask: self.dispatched_peer_mask,
            _pad0: 0,
            verify_game_time: self.verify_game_time,
            verify_random: self.verify_random,
            player_valid_mask: self.player_valid_mask,
            action_test_flags: self.action_test_flags,
            actions: self.actions,
        }
    }

    fn from_raw(raw: &RawAuthorityTick) -> Self {
        Self {
            update_number: raw.update_number,
            flags: raw.flags,
            dispatched_peer_mask: raw.dispatched_peer_mask,
            verify_game_time: raw.verify_game_time,
            verify_random: raw.verify_random,
            player_valid_mask: raw.player_valid_mask,
            action_test_flags: raw.action_test_flags,
            actions: raw.actions,
        }
    }
}

pub fn clear_player_action() -> PlayerActionBytes {
    let mut bytes = [0u8; PLAYER_ACTION_SIZE];
    unsafe { h3_nw_action_clear(bytes.as_mut_ptr()) };
    bytes
}

pub fn is_player_action_valid(action: &PlayerActionBytes) -> bool {
    unsafe { h3_nw_action_valid(action.as_ptr()) != 0 }
}

#[derive(Clone, Debug)]
pub struct NetworkWorld {
    raw: RawWorldState,
    pending_updates: VecDeque<AuthorityTick>,
}

impl Default for NetworkWorld {
    fn default() -> Self {
        Self::new(HOST_PEER, 1).expect("default 1-human host config is valid")
    }
}

impl NetworkWorld {
    pub fn new(local_peer: usize, human_count: usize) -> Result<Self, NetworkConfigError> {
        let mut world = Self {
            raw: RawWorldState::default(),
            pending_updates: VecDeque::new(),
        };
        world.begin_match(local_peer, human_count)?;
        Ok(world)
    }

    pub fn begin_match(
        &mut self,
        local_peer: usize,
        human_count: usize,
    ) -> Result<(), NetworkConfigError> {
        if !(1..=MAX_HUMANS).contains(&human_count) {
            return Err(NetworkConfigError::InvalidHumanCount(human_count));
        }
        if local_peer >= human_count {
            return Err(NetworkConfigError::InvalidLocalPeer {
                local_peer,
                human_count,
            });
        }
        self.pending_updates.clear();
        unsafe {
            h3_nw_begin_match(&mut self.raw, local_peer as i32, human_count as i32);
        }
        Ok(())
    }

    pub fn reset_match(&mut self) {
        let local_peer = self.local_peer();
        let human_count = self.human_count();
        self.pending_updates.clear();
        unsafe {
            h3_nw_begin_match(&mut self.raw, local_peer as i32, human_count as i32);
        }
    }

    pub fn local_peer(&self) -> usize {
        self.raw.local_peer.clamp(0, (MAX_HUMANS - 1) as i32) as usize
    }

    pub fn human_count(&self) -> usize {
        self.raw.human_count.clamp(1, MAX_HUMANS as i32) as usize
    }

    pub fn is_host(&self) -> bool {
        self.raw.local_peer == HOST_PEER as i32 && self.raw.world_type == 3
    }

    pub fn is_client(&self) -> bool {
        self.raw.local_peer > HOST_PEER as i32 && self.raw.world_type == 4
    }

    pub fn is_active(&self) -> bool {
        self.raw.world_state == 4
    }

    pub fn is_out_of_sync(&self) -> bool {
        self.raw.out_of_sync != 0
    }

    pub fn is_determinism_failure(&self) -> bool {
        self.raw.out_of_sync_determinism_failure != 0
    }

    pub fn next_update_number(&self) -> i32 {
        self.raw.next_update_number
    }

    pub fn game_time(&self) -> i32 {
        self.raw.game_time
    }

    pub fn set_game_time(&mut self, game_time: i32) {
        if game_time >= 0 {
            self.raw.game_time = game_time;
        }
    }

    pub fn client_ack_update_number(&self) -> i32 {
        self.raw.next_update_number - 1
    }

    pub fn queued_update_count(&self) -> usize {
        self.pending_updates.len()
    }

    pub fn set_fast_sim(&mut self, fast: bool) {
        self.raw.fast_sim = u8::from(fast);
    }

    pub fn set_peer_active(&mut self, slot: usize, active: bool) -> bool {
        if !self.is_host() || slot == HOST_PEER || slot >= self.human_count() {
            return false;
        }
        let view = &mut self.raw.views[slot];
        if view.exists == 0 {
            return false;
        }
        view.active = u8::from(active);
        view.establishment_mode = if active { 5 } else { 0 };
        self.raw.players[slot].active = u8::from(active);
        true
    }

    pub fn peer_last_sequence(&self, slot: usize) -> Option<i32> {
        if !self.is_host() || slot == HOST_PEER || slot >= self.human_count() {
            return None;
        }
        (self.raw.views[slot].exists != 0).then_some(self.raw.views[slot].sync_action_number)
    }

    pub fn peer_last_ack(&self, slot: usize) -> Option<i32> {
        if !self.is_host() || slot == HOST_PEER || slot >= self.human_count() {
            return None;
        }
        (self.raw.views[slot].exists != 0).then_some(self.raw.views[slot].sync_update_number)
    }

    pub fn submit_local_input(
        &mut self,
        now_ms: u32,
        action: &PlayerActionBytes,
        checksum: u32,
    ) -> Option<DispatchedActionMessage> {
        let mut out = RawDispatchedAction {
            action_number: 0,
            update_number: -1,
            action_mask: 0,
            checksum: 0,
            action: [0; PLAYER_ACTION_SIZE],
        };
        let dispatched = unsafe {
            h3_nw_process_local_input(
                &mut self.raw,
                now_ms,
                action.as_ptr(),
                checksum,
                &mut out,
            )
        };
        (dispatched != 0).then_some(DispatchedActionMessage {
            action_number: out.action_number,
            update_number: out.update_number,
            action_mask: out.action_mask,
            checksum: out.checksum,
            action: out.action,
        })
    }

    pub fn accept_remote_input(
        &mut self,
        slot: usize,
        sequence: i32,
        ack: i32,
        action: &PlayerActionBytes,
    ) -> bool {
        self.accept_remote_input_with_checksum(slot, sequence, ack, action, 0)
    }

    pub fn accept_remote_input_with_checksum(
        &mut self,
        slot: usize,
        sequence: i32,
        ack: i32,
        action: &PlayerActionBytes,
        checksum: u32,
    ) -> bool {
        if slot >= MAX_HUMANS {
            return false;
        }
        unsafe {
            h3_nw_accept_remote_input(
                &mut self.raw,
                slot as i32,
                sequence,
                ack,
                action.as_ptr(),
                checksum,
            ) != 0
        }
    }

    pub fn accept_remote_ack(&mut self, slot: usize, update_number: i32) -> bool {
        if slot >= MAX_HUMANS {
            return false;
        }
        unsafe { h3_nw_accept_remote_ack(&mut self.raw, slot as i32, update_number) != 0 }
    }

    pub fn generate_tick_actions(
        &mut self,
        local_action: Option<&PlayerActionBytes>,
        random_seed: u32,
    ) -> Option<AuthorityTick> {
        self.generate_tick_actions_with_checksum(local_action, 0, random_seed)
    }

    pub fn generate_tick_actions_with_checksum(
        &mut self,
        local_action: Option<&PlayerActionBytes>,
        local_checksum: u32,
        random_seed: u32,
    ) -> Option<AuthorityTick> {
        let mut raw_tick = RawAuthorityTick {
            update_number: 0,
            flags: 0,
            dispatched_peer_mask: 0,
            _pad0: 0,
            verify_game_time: 0,
            verify_random: 0,
            player_valid_mask: 0,
            action_test_flags: 0,
            actions: [[0; PLAYER_ACTION_SIZE]; MAX_HUMANS],
        };
        let (has_local, local_ptr) = match local_action {
            Some(a) => (1, a.as_ptr()),
            None => (0, std::ptr::null()),
        };
        let ok = unsafe {
            h3_nw_generate_tick_actions(
                &mut self.raw,
                has_local,
                local_ptr,
                local_checksum,
                random_seed,
                &mut raw_tick,
            )
        };
        (ok != 0).then(|| AuthorityTick::from_raw(&raw_tick))
    }

    pub fn enqueue_authority_tick(&mut self, tick: &AuthorityTick) -> Result<(), ApplyTickError> {
        let expected = match self.raw.update_queue_reset_value {
            1 => self.raw.last_update_number,
            0 => self.raw.last_update_number.wrapping_add(1),
            _ => self.raw.update_queue_applied_number,
        };
        let raw_tick = tick.to_raw();
        let rc = unsafe {
            h3_nw_enqueue_authority_tick(&mut self.raw, &raw_tick, MAX_QUEUED_UPDATES as i32)
        };
        match rc {
            0 => {
                self.pending_updates.push_back(*tick);
                Ok(())
            }
            1 => Err(ApplyTickError::NotClient),
            2 => Err(ApplyTickError::NotActive),
            3 => Err(ApplyTickError::MalformedUpdate),
            4 => Err(ApplyTickError::OutOfOrder {
                expected,
                received: tick.update_number,
            }),
            5 => Err(ApplyTickError::QueueFull),
            _ => Err(ApplyTickError::MalformedUpdate),
        }
    }

    pub fn apply_queued_authority_tick(
        &mut self,
        local_random_seed: u32,
    ) -> Result<AppliedAuthorityTick, ApplyTickError> {
        let Some(head) = self.pending_updates.front().copied() else {
            return Err(ApplyTickError::NoQueuedUpdate);
        };
        let raw_head = head.to_raw();
        let mut out = RawAppliedTick {
            update_number: 0,
            player_valid_mask: 0,
            action_test_flags: 0,
            ack_update_number: -1,
            determinism_failure: 0,
            _pad: [0; 3],
            actions: [[0; PLAYER_ACTION_SIZE]; MAX_HUMANS],
        };
        let rc = unsafe {
            h3_nw_apply_queued_authority_tick(
                &mut self.raw,
                &raw_head,
                local_random_seed,
                &mut out,
            )
        };
        match rc {
            0 => {
                self.pending_updates.pop_front();
                Ok(AppliedAuthorityTick {
                    update_number: out.update_number,
                    player_valid_mask: out.player_valid_mask,
                    action_test_flags: out.action_test_flags,
                    ack_update_number: out.ack_update_number,
                    determinism_failure: out.determinism_failure != 0,
                    actions: out.actions,
                })
            }
            1 => Err(ApplyTickError::NotClient),
            2 => Err(ApplyTickError::NotActive),
            3 => Err(ApplyTickError::MalformedUpdate),
            6 => Err(ApplyTickError::NoQueuedUpdate),
            _ => Err(ApplyTickError::MalformedUpdate),
        }
    }

    pub fn apply_authority_tick(
        &mut self,
        tick: &AuthorityTick,
        local_random_seed: u32,
    ) -> Result<AppliedAuthorityTick, ApplyTickError> {
        self.enqueue_authority_tick(tick)?;
        self.apply_queued_authority_tick(local_random_seed)
    }

    pub fn available_updates(&self) -> i32 {
        unsafe { h3_nw_available_updates(&self.raw, std::ptr::null_mut()) }
    }

    /// Configured synchronous send window. Unlike max_unacknowledged_updates
    /// (the current outstanding count) this also exists on a client.
    pub fn maximum_updates(&self) -> usize {
        self.raw.maximum_updates.max(0) as usize
    }

    pub fn max_unacknowledged_updates(&self) -> i32 {
        let mut max_unacked = 0i32;
        unsafe {
            h3_nw_available_updates(&self.raw, &mut max_unacked);
        }
        max_unacked
    }

    pub fn update_lag_window(&mut self, now_ms: u32) -> i32 {
        unsafe { h3_nw_update_lag_window(&mut self.raw, now_ms) }
    }
}
