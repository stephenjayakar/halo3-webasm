//! Safe Rust FFI wrapper for the freestanding Halo 3 System Link custom games
//! lobby controller (`crates/h3-sim/native/network_lobby.cpp.in`).
//!
//! Room state is held as opaque relocatable POD bytes (`Vec<u8>` or fixed
//! aligned storage) with zero live pointers between calls, matching the
//! standalone Cloudflare Workers / Node WebAssembly ABI.

pub const INVITE_DESCRIPTION_BYTES: usize = 60;

pub const SESSION_CLASS_OFFLINE: i32 = 0;
pub const SESSION_CLASS_SYSTEM_LINK: i32 = 1;
pub const SESSION_CLASS_XBOX_LIVE: i32 = 2;

pub const PRIVACY_OPEN: i32 = 0;
pub const PRIVACY_FRIENDS_ONLY: i32 = 1;
pub const PRIVACY_INVITE_ONLY: i32 = 2;

pub const SESSION_MODE_NONE: i32 = 0;
pub const SESSION_MODE_IDLE: i32 = 1;
pub const SESSION_MODE_SETUP: i32 = 2;

pub const JOIN_REFUSE_NONE: i32 = 0;
pub const JOIN_REFUSE_PRIVACY_CLOSED: i32 = 5;
pub const JOIN_REFUSE_NOT_HOST: i32 = 6;
pub const JOIN_REFUSE_SQUAD_FULL: i32 = 7;
pub const JOIN_REFUSE_TOO_MANY_PLAYERS_PER_PEER: i32 = 8;
pub const JOIN_REFUSE_ADDRESS_INVALID: i32 = 11;
pub const JOIN_REFUSE_IN_MATCHMAKING: i32 = 18;
pub const JOIN_REFUSE_PLAYER_COUNT_ZERO: i32 = 19;
pub const JOIN_REFUSE_NOT_ONLINE_ENABLED: i32 = 20;
pub const JOIN_REFUSE_PLAYER_ADD_FAILED: i32 = 22;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LobbySummary {
    pub local_state: i32,
    pub session_mode: i32,
    pub session_class: i32,
    pub update_number: i32,
    pub membership_checksum: u32,
    pub host_peer_index: i32,
    pub leader_peer_index: i32,
    pub peer_count: i32,
    pub player_count: i32,
    pub real_peer_count: i32,
    pub established_peer_count: i32,
    pub max_peers: i32,
    pub max_players: i32,
    pub public_slots: i32,
    pub private_slots: i32,
    pub friends_only: i32,
    pub game_start_status: i32,
    pub game_start_error: i32,
    pub player_error_mask: u32,
    pub map_load_progress: i32,
    pub countdown_running: i32,
    pub countdown_seconds: i32,
    pub countdown_delayed_reason: i32,
    pub countdown_culprit_player_index: i32,
    pub all_peers_established: i32,
    pub all_peers_squad_ready: i32,
    pub is_synchronized: i32,
    pub valid_peer_mask: u32,
    pub valid_player_mask: u32,
    pub last_join_refuse_reason: i32,
    pub last_migrated_from_peer: i32,
    pub last_migrated_to_peer: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LobbyPlayerInfo {
    pub valid: i32,
    pub player_index: i32,
    pub peer_index: i32,
    pub peer_user_index: i32,
    pub connection_state: i32,
    pub team_index: i32,
    pub user_team_index: i32,
    pub desired_team_index: i32,
    pub is_host: i32,
    pub is_leader: i32,
    pub is_bot: i32,
    pub is_ready: i32,
    pub map_status: i32,
    pub map_progress: i32,
    pub xuid: u64,
    pub player_id: [u8; 8],
    pub secure_addr: [u8; 36],
}

impl Default for LobbyPlayerInfo {
    fn default() -> Self {
        Self {
            valid: 0,
            player_index: -1,
            peer_index: -1,
            peer_user_index: -1,
            connection_state: 0,
            team_index: -1,
            user_team_index: -1,
            desired_team_index: -1,
            is_host: 0,
            is_leader: 0,
            is_bot: 0,
            is_ready: 0,
            map_status: 0,
            map_progress: 0,
            xuid: 0,
            player_id: [0; 8],
            secure_addr: [0; 36],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InviteDescription {
    pub description: [u8; INVITE_DESCRIPTION_BYTES],
    pub session_class: i32,
    pub is_host: bool,
}

extern "C" {
    pub fn h3_lobby_state_size() -> u32;
    pub fn h3_lobby_state_align() -> u32;
    pub fn h3_lobby_validate(lobby: *const u8) -> i32;
    pub fn h3_lobby_membership_checksum(lobby: *const u8) -> u32;
    pub fn h3_lobby_reset(
        lobby: *mut u8,
        now_ms: u32,
        rng_seed: u32,
        max_players: i32,
        max_players_per_peer: i32,
        session_class: i32,
        map_id: i32,
        teams_enabled: i32,
        max_teams: i32,
    ) -> i32;
    pub fn h3_lobby_configure(
        lobby: *mut u8,
        privacy_mode: i32,
        closed_mode: i32,
        is_closed_by_user: i32,
        max_players: i32,
        map_id: i32,
        ui_game_mode: i32,
        teams_enabled: i32,
        max_teams: i32,
        now_ms: u32,
    ) -> i32;
    pub fn h3_lobby_set_bot_eviction(lobby: *mut u8, enabled: i32) -> i32;
    pub fn h3_lobby_set_peer_joining_flag(lobby: *mut u8, joining: i32) -> i32;
    pub fn h3_lobby_get_invite_description(
        lobby: *mut u8,
        out_60_bytes: *mut u8,
        out_session_class: *mut i32,
        out_is_host: *mut i32,
    ) -> i32;
    pub fn h3_lobby_can_join(
        lobby: *mut u8,
        secure_addr_36: *const u8,
        player_id_8: *const u8,
        xuid: u64,
        is_bot: i32,
        is_online_enabled: i32,
        is_guest: i32,
    ) -> i32;
    pub fn h3_lobby_join_peer(
        lobby: *mut u8,
        secure_addr_36: *const u8,
        player_id_8: *const u8,
        xuid: u64,
        is_bot: i32,
        is_online_enabled: i32,
        is_guest: i32,
        desired_team: i32,
        now_ms: u32,
        out_peer_index: *mut i32,
        out_player_index: *mut i32,
    ) -> i32;
    pub fn h3_lobby_set_peer_connection_state(lobby: *mut u8, peer_index: i32, connection_state: i32) -> i32;
    pub fn h3_lobby_set_peer_metrics(
        lobby: *mut u8,
        peer_index: i32,
        latency_avg_msec: i32,
        downstream_bps: i32,
        nat_type: i32,
        connection_quality: i32,
        connectivity_badness: i32,
        connectivity_mask: u32,
        probe_mask: u32,
    ) -> i32;
    pub fn h3_lobby_set_peer_map_status(
        lobby: *mut u8,
        peer_index: i32,
        map_id: i32,
        map_status: i32,
        map_progress: i32,
        squad_ready: i32,
    ) -> i32;
    pub fn h3_lobby_select_best_host(
        lobby: *mut u8,
        host_preference: i32,
        prefer_current_host: i32,
        exclude_current_host: i32,
        excluded_peer_mask: u32,
        out_second_host: *mut i32,
    ) -> i32;
    pub fn h3_lobby_migrate_host(lobby: *mut u8, target_peer_index: i32, now_ms: u32) -> i32;
    pub fn h3_lobby_leave_peer(lobby: *mut u8, peer_index: i32, now_ms: u32) -> i32;
    pub fn h3_lobby_boot_peer(
        lobby: *mut u8,
        requester_peer_index: i32,
        target_peer_index: i32,
        boot_reason: i32,
        now_ms: u32,
    ) -> i32;
    pub fn h3_lobby_delegate_leader(
        lobby: *mut u8,
        requester_peer_index: i32,
        new_leader_peer_index: i32,
    ) -> i32;
    pub fn h3_lobby_set_player_desired_team(
        lobby: *mut u8,
        player_index: i32,
        desired_team_index: i32,
    ) -> i32;
    pub fn h3_lobby_pick_balanced_teams(
        lobby: *mut u8,
        team_count: i32,
        max_team_size: i32,
        max_imbalance: i32,
        keep_squads_together: i32,
        skill_polish: i32,
        random_polish: i32,
    ) -> i32;
    pub fn h3_lobby_start_countdown(
        lobby: *mut u8,
        requester_peer_index: i32,
        countdown_seconds: i32,
        minimum_seconds: i32,
        now_ms: u32,
    ) -> i32;
    pub fn h3_lobby_stop_countdown(lobby: *mut u8, requester_peer_index: i32, now_ms: u32) -> i32;
    pub fn h3_lobby_tick(lobby: *mut u8, now_ms: u32) -> i32;
    pub fn h3_lobby_return_to_pregame(lobby: *mut u8, now_ms: u32) -> i32;
    pub fn h3_lobby_get_summary(lobby: *const u8, out: *mut LobbySummary);
    pub fn h3_lobby_get_player_info(lobby: *const u8, player_index: i32, out: *mut LobbyPlayerInfo) -> i32;
    pub fn h3_lobby_get_peer_player_index(lobby: *const u8, peer_index: i32) -> i32;
}

/// Owned, 8-byte-aligned POD room state with raw byte export/import.
pub struct NetworkLobby {
    words: Vec<u64>,
    byte_len: usize,
}

impl NetworkLobby {
    pub fn new(
        now_ms: u32,
        rng_seed: u32,
        max_players: i32,
        max_players_per_peer: i32,
        session_class: i32,
        map_id: i32,
        teams_enabled: bool,
        max_teams: i32,
    ) -> Self {
        let byte_len = unsafe { h3_lobby_state_size() as usize };
        let words = vec![0u64; (byte_len + 7) / 8];
        let mut this = Self { words, byte_len };
        let ok = unsafe {
            h3_lobby_reset(
                this.as_mut_ptr(),
                now_ms,
                rng_seed,
                max_players,
                max_players_per_peer,
                session_class,
                map_id,
                i32::from(teams_enabled),
                max_teams,
            )
        };
        debug_assert_eq!(ok, 1);
        this
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let byte_len = unsafe { h3_lobby_state_size() as usize };
        if bytes.len() != byte_len {
            return None;
        }
        let mut words = vec![0u64; (byte_len + 7) / 8];
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), words.as_mut_ptr() as *mut u8, byte_len);
        }
        let this = Self { words, byte_len };
        if unsafe { h3_lobby_validate(this.as_ptr()) } != 1 {
            return None;
        }
        Some(this)
    }

    pub fn as_bytes(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.as_ptr(), self.byte_len) }
    }

    pub fn as_ptr(&self) -> *const u8 {
        self.words.as_ptr() as *const u8
    }

    pub fn as_mut_ptr(&mut self) -> *mut u8 {
        self.words.as_mut_ptr() as *mut u8
    }

    pub fn summary(&self) -> LobbySummary {
        let mut out = LobbySummary::default();
        unsafe { h3_lobby_get_summary(self.as_ptr(), &mut out) };
        out
    }

    pub fn player_info(&self, player_index: i32) -> Option<LobbyPlayerInfo> {
        let mut out = LobbyPlayerInfo::default();
        let ok = unsafe { h3_lobby_get_player_info(self.as_ptr(), player_index, &mut out) };
        (ok == 1).then_some(out)
    }

    pub fn join_peer(
        &mut self,
        secure_addr: &[u8; 36],
        player_id: &[u8; 8],
        xuid: u64,
        is_bot: bool,
        is_online_enabled: bool,
        is_guest: bool,
        desired_team: i32,
        now_ms: u32,
    ) -> Result<(i32, i32), i32> {
        let mut peer_index = -1;
        let mut player_index = -1;
        let refuse = unsafe {
            h3_lobby_join_peer(
                self.as_mut_ptr(),
                secure_addr.as_ptr(),
                player_id.as_ptr(),
                xuid,
                i32::from(is_bot),
                i32::from(is_online_enabled),
                i32::from(is_guest),
                desired_team,
                now_ms,
                &mut peer_index,
                &mut player_index,
            )
        };
        if refuse == JOIN_REFUSE_NONE {
            Ok((peer_index, player_index))
        } else {
            Err(refuse)
        }
    }

    pub fn leave_peer(&mut self, peer_index: i32, now_ms: u32) -> i32 {
        unsafe { h3_lobby_leave_peer(self.as_mut_ptr(), peer_index, now_ms) }
    }

    pub fn tick(&mut self, now_ms: u32) -> i32 {
        unsafe { h3_lobby_tick(self.as_mut_ptr(), now_ms) }
    }

    pub fn invite_description(&mut self) -> Option<InviteDescription> {
        let mut description = [0u8; INVITE_DESCRIPTION_BYTES];
        let mut session_class = 0;
        let mut is_host = 0;
        let ok = unsafe {
            h3_lobby_get_invite_description(
                self.as_mut_ptr(),
                description.as_mut_ptr(),
                &mut session_class,
                &mut is_host,
            )
        };
        (ok == 1).then_some(InviteDescription {
            description,
            session_class,
            is_host: is_host != 0,
        })
    }
}
