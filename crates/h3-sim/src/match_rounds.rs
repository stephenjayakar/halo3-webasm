//! Halo 3 common round lifecycle, scoring, overtime/sudden death, and team
//! rotation bindings (`crates/h3-sim/native/match_rounds.cpp.in`).
//!
//! All game rules execute directly in the imported Halo 3 decompilation
//! (`game_engine.cpp`, `game_engine_default.cpp`, `game_engine_scoring.cpp`,
//! `game_engine_team.cpp`, `game_statborg.cpp`, `game_engine_spawning.cpp`,
//! `game_engine_notifications.cpp`).

use crate::clock::TICK_HZ;
use crate::swat::SwatVariant;

pub const MAX_PLAYERS: usize = 16;
pub const MAX_TEAMS: usize = 8;
pub const LIVES_INTERNAL: i32 = -2;
pub const LIVES_UNLIMITED: i32 = -1;

#[repr(i32)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RoundPhase {
    #[default]
    PreRound = 0,
    InRound = 1,
    RoundOver = 2,
    RoundReset = 3,
    MatchOver = 4,
}

impl RoundPhase {
    #[inline]
    pub fn from_raw(v: i32) -> Self {
        match v {
            1 => Self::InRound,
            2 => Self::RoundOver,
            3 => Self::RoundReset,
            4 => Self::MatchOver,
            _ => Self::PreRound,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MatchRoundsConfig {
    pub engine_type: i32,
    pub teams_enabled: i32,
    pub round_reset_players: i32,
    pub round_reset_map: i32,
    pub round_time_limit_minutes: i32,
    pub round_limit: i32,
    pub early_victory_win_count: i32,
    pub team_scoring_method: i32,
    pub lives_per_round: i32,
    pub team_lives_per_round: i32,
    pub score_to_win: i32,
    pub sudden_death_seconds: i32,
    pub symmetric: i32,
    pub player_count: i32,
    pub tick_rate: i32,
    pub seed: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MatchRoundsState {
    pub initialized: i32,
    pub game_engine_state: i32,
    pub desired_game_engine_state: i32,
    pub round_index: i32,
    pub state_change_timer: i32,
    pub round_start_time: i32,
    pub finished: i32,
    pub game_finished_handled: i32,
    pub flags: u32,
    pub active_teams: u32,
    pub ever_active_teams: u32,
    pub valid_team_mask: u32,
    pub designator_mask: u32,
    pub defending_team: i32,
    pub team_mapping: [i32; 9],
    pub team_lives: [i32; 8],
    pub player_lives: [i32; 16],
    pub sudden_death_timer: i32,
    pub sudden_death_started: i32,
    pub last_round_winner: i32,
    pub last_end_condition: i32,
    pub seed: u32,
    pub stats_started: i32,
    pub stats_finalized: i32,
    pub player_round_score: [i32; 16],
    pub player_total_score: [i32; 16],
    pub player_kills: [i32; 16],
    pub player_deaths: [i32; 16],
    pub player_assists: [i32; 16],
    pub player_rounds_won: [i32; 16],
    pub player_round_locked: [i32; 16],
    pub team_round_score: [i32; 8],
    pub team_total_score: [i32; 8],
    pub team_kills: [i32; 8],
    pub team_deaths: [i32; 8],
    pub team_assists: [i32; 8],
    pub team_rounds_won: [i32; 8],
    pub team_round_locked: [i32; 8],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlayerSnapshot {
    pub team: i32,
    pub active: i32,
    pub alive: i32,
    pub died: i32,
    pub lives: i32,
    pub score: i32,
    pub kills: i32,
    pub deaths: i32,
    pub assists: i32,
}

impl Default for PlayerSnapshot {
    fn default() -> Self {
        Self {
            team: -1,
            active: 0,
            alive: 0,
            died: 0,
            lives: LIVES_INTERNAL,
            score: 0,
            kills: 0,
            deaths: 0,
            assists: 0,
        }
    }
}

impl PlayerSnapshot {
    #[inline]
    pub fn active(team: i32, alive: bool, died: bool, score: i32) -> Self {
        Self {
            team,
            active: 1,
            alive: i32::from(alive),
            died: i32::from(died),
            lives: LIVES_INTERNAL,
            score,
            kills: 0,
            deaths: 0,
            assists: 0,
        }
    }

    #[inline]
    pub fn with_lives(mut self, lives: Option<i32>) -> Self {
        self.lives = lives.unwrap_or(LIVES_INTERNAL);
        self
    }

    #[inline]
    pub fn with_kda(mut self, kills: i32, deaths: i32, assists: i32) -> Self {
        self.kills = kills;
        self.deaths = deaths;
        self.assists = assists;
        self
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EngineOverride {
    pub custom_team_score: bool,
    pub team_score: [i32; 2],
    pub round_over: bool,
    pub overtime: bool,
    pub winning_team: Option<i32>,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RoundInput {
    pub round: i32,
    pub tick: i32,
    pub custom_team_score: i32,
    pub team_score: [i32; 2],
    pub round_over: i32,
    pub overtime: i32,
    pub winning_team: i32,
    pub players: [PlayerSnapshot; MAX_PLAYERS],
}

impl Default for RoundInput {
    fn default() -> Self {
        Self {
            round: -1,
            tick: 0,
            custom_team_score: 0,
            team_score: [0; 2],
            round_over: 0,
            overtime: 0,
            winning_team: -2,
            players: [PlayerSnapshot::default(); MAX_PLAYERS],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RoundOutput {
    pub phase: i32,
    pub engine_state: i32,
    pub round_index: i32,
    pub start_next_round: i32,
    pub round_ended_this_tick: i32,
    pub match_finished: i32,
    pub locked: i32,
    pub in_overtime: i32,
    pub reset_players: i32,
    pub reset_map: i32,
    pub defending_team: i32,
    pub team_mapping: [i32; 9],
    pub round_winner: i32,
    pub match_winner: i32,
    pub match_tied: i32,
    pub end_condition: i32,
    pub elapsed_ticks: i32,
    pub remaining_ticks: i32,
    pub state_timer_ticks: i32,
    pub player_score: [i32; MAX_PLAYERS],
    pub player_total_score: [i32; MAX_PLAYERS],
    pub player_rounds_won: [i32; MAX_PLAYERS],
    pub player_lives: [i32; MAX_PLAYERS],
    pub player_eliminated: [i32; MAX_PLAYERS],
    pub player_rank: [i32; MAX_PLAYERS],
    pub team_score: [i32; MAX_TEAMS],
    pub team_total_score: [i32; MAX_TEAMS],
    pub team_rounds_won: [i32; MAX_TEAMS],
    pub team_lives: [i32; MAX_TEAMS],
    pub team_rank: [i32; MAX_TEAMS],
}

impl Default for RoundOutput {
    fn default() -> Self {
        Self {
            phase: 0,
            engine_state: 0,
            round_index: 0,
            start_next_round: 0,
            round_ended_this_tick: 0,
            match_finished: 0,
            locked: 0,
            in_overtime: 0,
            reset_players: 0,
            reset_map: 0,
            defending_team: -1,
            team_mapping: [-1; 9],
            round_winner: -1,
            match_winner: -1,
            match_tied: 0,
            end_condition: 0,
            elapsed_ticks: 0,
            remaining_ticks: -1,
            state_timer_ticks: 0,
            player_score: [0; MAX_PLAYERS],
            player_total_score: [0; MAX_PLAYERS],
            player_rounds_won: [0; MAX_PLAYERS],
            player_lives: [LIVES_UNLIMITED; MAX_PLAYERS],
            player_eliminated: [0; MAX_PLAYERS],
            player_rank: [-1; MAX_PLAYERS],
            team_score: [0; MAX_TEAMS],
            team_total_score: [0; MAX_TEAMS],
            team_rounds_won: [0; MAX_TEAMS],
            team_lives: [0; MAX_TEAMS],
            team_rank: [-1; MAX_TEAMS],
        }
    }
}

impl RoundOutput {
    #[inline]
    pub fn phase(&self) -> RoundPhase {
        RoundPhase::from_raw(self.phase)
    }

    #[inline]
    pub fn in_round(&self) -> bool {
        self.phase() == RoundPhase::InRound
    }

    #[inline]
    pub fn between_rounds(&self) -> bool {
        matches!(self.phase(), RoundPhase::RoundOver | RoundPhase::RoundReset)
    }

    #[inline]
    pub fn locked(&self) -> bool {
        self.locked != 0
    }

    #[inline]
    pub fn match_finished(&self) -> bool {
        self.match_finished != 0
    }

    #[inline]
    pub fn start_next_round(&self) -> bool {
        self.start_next_round != 0
    }

    #[inline]
    pub fn round_ended_this_tick(&self) -> bool {
        self.round_ended_this_tick != 0
    }

    #[inline]
    pub fn in_overtime(&self) -> bool {
        self.in_overtime != 0
    }

    #[inline]
    pub fn reset_players(&self) -> bool {
        self.reset_players != 0
    }

    #[inline]
    pub fn reset_map(&self) -> bool {
        self.reset_map != 0
    }

    #[inline]
    pub fn defending_team(&self) -> Option<i32> {
        (self.defending_team >= 0).then_some(self.defending_team)
    }

    #[inline]
    pub fn team_for_designator(&self, designator: usize) -> Option<i32> {
        self.team_mapping
            .get(designator)
            .copied()
            .filter(|&t| t >= 0)
    }

    #[inline]
    pub fn round_winner(&self) -> Option<i32> {
        (self.round_winner >= 0).then_some(self.round_winner)
    }

    #[inline]
    pub fn match_winner(&self) -> Option<i32> {
        (self.match_winner >= 0).then_some(self.match_winner)
    }

    #[inline]
    pub fn match_tied(&self) -> bool {
        self.match_tied != 0
    }

    #[inline]
    pub fn remaining_ticks(&self) -> Option<i32> {
        (self.remaining_ticks >= 0).then_some(self.remaining_ticks)
    }

    #[inline]
    pub fn player_eliminated(&self, player: usize) -> bool {
        self.player_eliminated.get(player).is_some_and(|&v| v != 0)
    }

    #[inline]
    pub fn player_place(&self, player: usize) -> Option<i32> {
        self.player_rank
            .get(player)
            .copied()
            .filter(|&r| r >= 0)
            .map(|r| r / 2)
    }

    #[inline]
    pub fn player_tied(&self, player: usize) -> bool {
        self.player_rank
            .get(player)
            .is_some_and(|&r| r >= 0 && (r & 1) != 0)
    }

    #[inline]
    pub fn team_place(&self, team: usize) -> Option<i32> {
        self.team_rank
            .get(team)
            .copied()
            .filter(|&r| r >= 0)
            .map(|r| r / 2)
    }

    #[inline]
    pub fn team_tied(&self, team: usize) -> bool {
        self.team_rank
            .get(team)
            .is_some_and(|&r| r >= 0 && (r & 1) != 0)
    }
}

const _: () = {
    assert!(std::mem::size_of::<MatchRoundsConfig>() == 16 * 4);
    assert!(std::mem::size_of::<MatchRoundsState>() == 222 * 4);
    assert!(std::mem::size_of::<PlayerSnapshot>() == 9 * 4);
    assert!(std::mem::size_of::<RoundInput>() == (8 + 16 * 9) * 4);
    assert!(std::mem::size_of::<RoundOutput>() == 163 * 4);
};

extern "C" {
    fn h3_match_kill_flags(
        state: &MatchRoundsState, config: &MatchRoundsConfig, input: &RoundInput,
        killer: i32, victim: i32, betrayal: i32, damage_type: u8, modifier: u8,
    ) -> u32;
    fn h3_match_rounds_init(state: *mut MatchRoundsState, config: *const MatchRoundsConfig);
    fn h3_match_rounds_tick(
        state: *mut MatchRoundsState,
        config: *const MatchRoundsConfig,
        input: *const RoundInput,
        out: *mut RoundOutput,
    );
}

#[derive(Clone, Debug)]
pub struct Rounds {
    config: MatchRoundsConfig,
    state: MatchRoundsState,
    last: RoundOutput,
}

impl Rounds {
    pub fn new(variant: &SwatVariant, sudden_death: i32, symmetric: bool, players: usize) -> Self {
        let config = MatchRoundsConfig {
            engine_type: i32::from(variant.engine_type),
            teams_enabled: i32::from(variant.misc.teams_enabled),
            round_reset_players: i32::from(variant.misc.round_reset_players),
            round_reset_map: i32::from(variant.misc.round_reset_map),
            round_time_limit_minutes: i32::from(variant.misc.round_time_limit_minutes),
            round_limit: i32::from(variant.misc.round_limit),
            early_victory_win_count: i32::from(variant.misc.early_victory_win_count),
            team_scoring_method: i32::from(variant.misc.team_scoring_method),
            lives_per_round: i32::from(variant.respawn.lives_per_round),
            team_lives_per_round: i32::from(variant.respawn.team_lives_per_round),
            score_to_win: variant.score_to_win(),
            sudden_death_seconds: sudden_death,
            symmetric: i32::from(symmetric),
            player_count: players.min(MAX_PLAYERS) as i32,
            tick_rate: TICK_HZ as i32,
            seed: 1,
        };
        Self::from_config(config)
    }

    pub fn from_config(config: MatchRoundsConfig) -> Self {
        let mut state = MatchRoundsState::default();
        unsafe { h3_match_rounds_init(&mut state, &config) };
        Self {
            config,
            state,
            last: RoundOutput::default(),
        }
    }

    pub fn with_seed(mut self, seed: u32) -> Self {
        self.config.seed = seed.max(1);
        unsafe { h3_match_rounds_init(&mut self.state, &self.config) };
        self
    }

    pub fn with_tick_rate(mut self, tick_rate: i32) -> Self {
        self.config.tick_rate = tick_rate.max(1);
        unsafe { h3_match_rounds_init(&mut self.state, &self.config) };
        self
    }

    #[inline]
    pub fn config(&self) -> &MatchRoundsConfig {
        &self.config
    }

    #[inline]
    pub fn state(&self) -> &MatchRoundsState {
        &self.state
    }

    /// game_engine_notifications.cpp::game_engine_notify_player_killed
    /// uses the scoreboard and player units before this death is recorded.
    pub fn kill_flags(
        &self, input: &RoundInput, killer: Option<usize>, victim: usize,
        betrayal: bool, reporting: [u8; 2],
    ) -> u32 {
        unsafe {
            h3_match_kill_flags(&self.state, &self.config, input,
                killer.map_or(-1, |i| i as i32), victim as i32, i32::from(betrayal),
                reporting[0], reporting[1])
        }
    }

    #[inline]
    pub fn last(&self) -> &RoundOutput {
        &self.last
    }

    pub fn force_spawn_player(&mut self, player: usize) {
        let limited = self.config.lives_per_round > 0
            || (self.config.teams_enabled != 0 && self.config.team_lives_per_round > 0);
        if player < MAX_PLAYERS && limited && self.state.player_lives[player] == 0 {
            self.state.player_lives[player] = 1;
            self.last.player_lives[player] = 1;
            self.last.player_eliminated[player] = 0;
        }
    }

    pub fn tick(
        &mut self,
        round: i32,
        sim_tick: i32,
        players: &[PlayerSnapshot],
        engine: EngineOverride,
    ) -> RoundOutput {
        let mut input = RoundInput {
            round,
            tick: sim_tick,
            custom_team_score: i32::from(engine.custom_team_score),
            team_score: engine.team_score,
            round_over: i32::from(engine.round_over),
            overtime: i32::from(engine.overtime),
            winning_team: engine.winning_team.unwrap_or(-2),
            players: [PlayerSnapshot::default(); MAX_PLAYERS],
        };
        let n = players.len().min(MAX_PLAYERS);
        input.players[..n].copy_from_slice(&players[..n]);
        self.update(&input)
    }

    pub fn update(&mut self, input: &RoundInput) -> RoundOutput {
        let mut out = RoundOutput::default();
        unsafe {
            h3_match_rounds_tick(&mut self.state, &self.config, input, &mut out);
        }
        self.last = out;
        out
    }
}
