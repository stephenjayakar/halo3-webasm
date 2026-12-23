//! Halo 3 Team SWAT (mode 6) and FFA SWAT (mode 7) game variant data and
//! original player-trait, damage, starting-grenade, respawn, and Slayer scoring
//! bindings (`crates/h3-sim/native/swat.cpp.in`).

use serde::{Deserialize, Serialize};

pub const MODE_TEAM_SWAT: u32 = 6;
pub const MODE_FFA_SWAT: u32 = 7;

pub const KILL_FLAG_MELEE: u32 = 1 << 0;
pub const KILL_FLAG_ASSASSINATION: u32 = 1 << 1;
pub const KILL_FLAG_SPLATTER: u32 = 1 << 2;
pub const KILL_FLAG_STICKY: u32 = 1 << 3;
pub const KILL_FLAG_HEADSHOT: u32 = 1 << 4;
pub const KILL_FLAG_LEADER: u32 = 1 << 5;
pub const KILL_FLAG_TEAM_ELIMINATION: u32 = 1 << 6;
pub const KILL_FLAG_SOLO_ELIMINATION: u32 = 1 << 7;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PowerupFlavor {
    Red,
    Blue,
    Yellow,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SwatPack {
    #[serde(default)]
    pub editor: crate::variant_editor::Catalog,
    #[serde(skip)]
    pub custom: Option<Box<crate::variant_editor::Edited>>,
    #[serde(default)]
    pub scripts: Vec<ScriptVariant>,
    #[serde(default)]
    pub stock: Vec<StockVariant>,
    pub team: SwatVariant,
    pub ffa: SwatVariant,
    pub comparison: SwatComparison,
    pub weapon_selections: Vec<WeaponSelectionEntry>,
    pub starting_profile_grenades: [u8; 4],
    pub max_grenades: [u8; 4],
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct StockVariant {
    pub mode: u32,
    pub variant: SwatVariant,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ObjectiveOptions {
    pub options: Vec<i32>,
    pub traits: Vec<SwatPlayerTraits>,
    pub sudden_death: i32,
    pub symmetric: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ScriptVariant {
    pub mode: u32,
    pub fingerprint: u32,
    pub weapons: Vec<String>,
    pub variant: SwatVariant,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatComparison {
    pub team_file: String,
    pub legacy_team_file: String,
    pub gameplay_identical: bool,
    pub gameplay_diffs: Vec<String>,
    pub metadata_diffs: Vec<String>,
    pub legacy_name: String,
    pub legacy_description: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct WeaponSelectionEntry {
    pub index: i32,
    pub name: String,
    pub weapon_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ObjectRemap {
    pub placed: String,
    pub remapped: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SwatVariant {
    pub source_file: String,
    pub engine_type: u8,
    pub built_in: bool,
    pub bits_read: u32,
    pub payload_bytes: u32,
    pub metadata: SwatMetadata,
    pub misc: SwatMiscOptions,
    pub respawn: SwatRespawnOptions,
    pub social: SwatSocialOptions,
    pub map_override: SwatMapOverrideOptions,
    pub slayer: SwatSlayerOptions,
    #[serde(default)]
    pub objective: Option<ObjectiveOptions>,
    pub resolved: SwatResolvedRules,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatMetadata {
    pub unique_id_hex: String,
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub author: String,
    pub file_type: i32,
    pub author_is_online: bool,
    pub author_id_hex: String,
    pub size_in_bytes: u64,
    pub date: u64,
    pub length_seconds: u32,
    pub campaign_id: u32,
    pub map_id: u32,
    pub game_engine_type: u8,
    pub campaign_difficulty: i32,
    pub campaign_insertion_point: u16,
    pub game_id_hex: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatMiscOptions {
    pub teams_enabled: bool,
    pub round_reset_players: bool,
    pub round_reset_map: bool,
    pub round_time_limit_minutes: u8,
    pub round_time_limit_seconds: u32,
    pub round_limit: u8,
    pub early_victory_win_count: u8,
    pub team_scoring_method: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatRespawnOptions {
    pub inherit_respawn_time: bool,
    pub respawn_with_teammate: bool,
    pub respawn_at_location: bool,
    pub respawn_on_kills: bool,
    pub lives_per_round: u8,
    pub team_lives_per_round: u8,
    pub respawn_time_seconds: u8,
    pub suicide_penalty_seconds: u8,
    pub betrayal_penalty_seconds: u8,
    pub respawn_growth_seconds: u8,
    pub respawn_player_traits_duration_seconds: u8,
    pub respawn_player_traits: SwatPlayerTraits,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatSocialOptions {
    pub observers: bool,
    pub team_changing: u8,
    pub friendly_fire: bool,
    pub betrayal_booting: bool,
    pub enemy_voice: bool,
    pub open_channel_voice: bool,
    pub dead_player_voice: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatMapOverrideOptions {
    pub grenades_on_map: bool,
    pub indestructible_vehicles: bool,
    pub equipment_on_map: bool,
    pub weapon_set_index: i16,
    pub weapon_set_name: String,
    pub weapon_remaps: Vec<ObjectRemap>,
    pub vehicle_set_index: i16,
    pub vehicle_set_name: String,
    pub vehicle_remaps: Vec<ObjectRemap>,
    pub base_player_traits: SwatPlayerTraits,
    pub red_powerup_traits: SwatPlayerTraits,
    pub blue_powerup_traits: SwatPlayerTraits,
    pub yellow_powerup_traits: SwatPlayerTraits,
    pub red_powerup_duration_seconds: u8,
    pub blue_powerup_duration_seconds: u8,
    pub yellow_powerup_duration_seconds: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default, PartialEq, Eq)]
#[serde(default)]
pub struct SwatSlayerOptions {
    pub score_to_win: i16,
    pub kill_points: i16,
    pub assist_points: i8,
    pub death_points: i8,
    pub suicide_points: i8,
    pub betrayal_points: i8,
    pub leader_killed_points: i8,
    pub elimination_points: i8,
    pub assassination_points: i8,
    pub headshot_points: i8,
    pub melee_points: i8,
    pub sticky_points: i8,
    pub splatter_points: i8,
    pub killing_spree_points: i8,
    pub leader_traits: SwatPlayerTraits,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SwatResolvedRules {
    pub primary_weapon_id: Option<String>,
    pub secondary_weapon_id: Option<String>,
    pub starting_grenades: [u8; 4],
    pub no_shields: bool,
    pub max_shield_multiplier: f32,
    pub headshot_immune: bool,
    pub damage_resistance: f32,
    pub damage_modifier: f32,
    pub movement_speed: f32,
    pub gravity_multiplier: f32,
    pub vehicle_usage: u8,
    pub motion_tracker_mode: u8,
    pub motion_tracker_range: f32,
    pub infinite_ammo: bool,
    pub recharging_grenades: bool,
    pub weapon_pickup_allowed: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatShieldVitalityTraits {
    pub damage_resistance: u8,
    pub shield_recharge_rate: u8,
    pub vampirism: u8,
    pub headshot_immunity: u8,
    pub shield_multiplier: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatWeaponTraits {
    pub damage_modifier: u8,
    pub initial_primary_weapon: i8,
    pub initial_secondary_weapon: i8,
    pub grenade_count: i16,
    pub infinite_ammo: u8,
    pub recharging_grenades: u8,
    pub weapon_pickup: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatMovementTraits {
    pub speed: u8,
    pub gravity: u8,
    pub vehicle_usage: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatAppearanceTraits {
    pub active_camo: u8,
    pub waypoint: u8,
    pub aura: u8,
    pub forced_change_color: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatSensorTraits {
    pub motion_tracker: u16,
    pub motion_tracker_range: u16,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct SwatPlayerTraits {
    pub shield_vitality: SwatShieldVitalityTraits,
    pub weapons: SwatWeaponTraits,
    pub movement: SwatMovementTraits,
    pub appearance: SwatAppearanceTraits,
    pub sensors: SwatSensorTraits,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SwatPlayerTraitsC {
    damage_resistance: u8,
    shield_recharge_rate: u8,
    vampirism: u8,
    headshot_immunity: u8,
    shield_multiplier: u8,
    damage_modifier: u8,
    initial_primary_weapon: i8,
    initial_secondary_weapon: i8,
    grenade_count: i16,
    recharging_grenades: u8,
    infinite_ammo: u8,
    weapon_pickup: u8,
    speed: u8,
    gravity: u8,
    vehicle_usage: u8,
    active_camo: u8,
    waypoint: u8,
    aura: u8,
    forced_change_color: u8,
    motion_tracker: u16,
    motion_tracker_range: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ResolvedPlayerTraits {
    pub damage_resistance: f32,
    pub body_damage_scale: f32,
    pub shield_recharge_rate: f32,
    pub max_shield_vitality: f32,
    pub damage_modifier: f32,
    pub speed: f32,
    pub gravity: f32,
    pub motion_tracker_range: f32,
    pub vampirism: f32,
    has_shield: u8,
    headshot_immune: u8,
    infinite_ammo: u8,
    recharging_grenades: u8,
    weapon_pickup_allowed: u8,
    pub vehicle_usage: u8,
    pub active_camo: u8,
    pub waypoint: u8,
    pub motion_tracker_mode: u8,
    pub forced_change_color: u8,
    _pad: [u8; 2],
}

impl ResolvedPlayerTraits {
    #[inline]
    pub fn has_shield(&self) -> bool {
        self.has_shield != 0
    }

    #[inline]
    pub fn headshot_immune(&self) -> bool {
        self.headshot_immune != 0
    }

    #[inline]
    pub fn infinite_ammo(&self) -> bool {
        self.infinite_ammo != 0
    }

    #[inline]
    pub fn recharging_grenades(&self) -> bool {
        self.recharging_grenades != 0
    }

    #[inline]
    pub fn weapon_pickup_allowed(&self) -> bool {
        self.weapon_pickup_allowed != 0
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SwatSlayerScoringC {
    score_to_win: i16,
    kill_points: i16,
    assist_points: i8,
    death_points: i8,
    suicide_points: i8,
    betrayal_points: i8,
    leader_killed_points: i8,
    elimination_points: i8,
    assassination_points: i8,
    headshot_points: i8,
    melee_points: i8,
    sticky_points: i8,
    splatter_points: i8,
    killing_spree_points: i8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SlayerScoreDelta {
    pub killer_score: i32,
    pub victim_score: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RespawnTimerResult {
    pub respawn_ticks: i32,
    pub next_penalty_ticks: i32,
}

impl From<&SwatPlayerTraits> for SwatPlayerTraitsC {
    fn from(t: &SwatPlayerTraits) -> Self {
        Self {
            damage_resistance: t.shield_vitality.damage_resistance,
            shield_recharge_rate: t.shield_vitality.shield_recharge_rate,
            vampirism: t.shield_vitality.vampirism,
            headshot_immunity: t.shield_vitality.headshot_immunity,
            shield_multiplier: t.shield_vitality.shield_multiplier,
            damage_modifier: t.weapons.damage_modifier,
            initial_primary_weapon: t.weapons.initial_primary_weapon,
            initial_secondary_weapon: t.weapons.initial_secondary_weapon,
            grenade_count: t.weapons.grenade_count,
            recharging_grenades: t.weapons.recharging_grenades,
            infinite_ammo: t.weapons.infinite_ammo,
            weapon_pickup: t.weapons.weapon_pickup,
            speed: t.movement.speed,
            gravity: t.movement.gravity,
            vehicle_usage: t.movement.vehicle_usage,
            active_camo: t.appearance.active_camo,
            waypoint: t.appearance.waypoint,
            aura: t.appearance.aura,
            forced_change_color: t.appearance.forced_change_color,
            motion_tracker: t.sensors.motion_tracker,
            motion_tracker_range: t.sensors.motion_tracker_range,
        }
    }
}

impl From<SwatPlayerTraitsC> for SwatPlayerTraits {
    fn from(c: SwatPlayerTraitsC) -> Self {
        Self {
            shield_vitality: SwatShieldVitalityTraits {
                damage_resistance: c.damage_resistance,
                shield_recharge_rate: c.shield_recharge_rate,
                vampirism: c.vampirism,
                headshot_immunity: c.headshot_immunity,
                shield_multiplier: c.shield_multiplier,
            },
            weapons: SwatWeaponTraits {
                damage_modifier: c.damage_modifier,
                initial_primary_weapon: c.initial_primary_weapon,
                initial_secondary_weapon: c.initial_secondary_weapon,
                grenade_count: c.grenade_count,
                infinite_ammo: c.infinite_ammo,
                recharging_grenades: c.recharging_grenades,
                weapon_pickup: c.weapon_pickup,
            },
            movement: SwatMovementTraits {
                speed: c.speed,
                gravity: c.gravity,
                vehicle_usage: c.vehicle_usage,
            },
            appearance: SwatAppearanceTraits {
                active_camo: c.active_camo,
                waypoint: c.waypoint,
                aura: c.aura,
                forced_change_color: c.forced_change_color,
            },
            sensors: SwatSensorTraits {
                motion_tracker: c.motion_tracker,
                motion_tracker_range: c.motion_tracker_range,
            },
        }
    }
}

impl From<&SwatSlayerOptions> for SwatSlayerScoringC {
    fn from(s: &SwatSlayerOptions) -> Self {
        Self {
            score_to_win: s.score_to_win,
            kill_points: s.kill_points,
            assist_points: s.assist_points,
            death_points: s.death_points,
            suicide_points: s.suicide_points,
            betrayal_points: s.betrayal_points,
            leader_killed_points: s.leader_killed_points,
            elimination_points: s.elimination_points,
            assassination_points: s.assassination_points,
            headshot_points: s.headshot_points,
            melee_points: s.melee_points,
            sticky_points: s.sticky_points,
            splatter_points: s.splatter_points,
            killing_spree_points: s.killing_spree_points,
        }
    }
}

extern "C" {
    fn h3_swat_assemble_traits(
        base: *const SwatPlayerTraitsC,
        leader: *const SwatPlayerTraitsC,
        is_leader: i32,
        powerup: *const SwatPlayerTraitsC,
        has_powerup: i32,
        respawn: *const SwatPlayerTraitsC,
        in_respawn_grace: i32,
        out: *mut SwatPlayerTraitsC,
    );

    fn h3_swat_evaluate_traits(in_traits: *const SwatPlayerTraitsC, out: *mut ResolvedPlayerTraits);

    fn h3_swat_damage_modifier_against(
        attacker: *const SwatPlayerTraitsC,
        friendly_fire_enabled: i32,
        teams_enabled: i32,
        attacker_team: i32,
        victim_team: i32,
        is_self: i32,
    ) -> f32;

    fn h3_swat_scale_body_damage(
        victim: *const SwatPlayerTraitsC,
        raw_body_damage: f32,
        ignores_resistance: i32,
    ) -> f32;

    fn h3_swat_starting_grenades(
        traits: *const SwatPlayerTraitsC,
        profile_grenades: *const u8,
        max_grenades: *const u8,
        out_grenades: *mut u8,
    );

    fn h3_swat_slayer_player_killed(
        scoring: *const SwatSlayerScoringC,
        killer_valid: i32,
        is_suicide: i32,
        is_betrayal: i32,
        victim_is_spectator: i32,
        kill_flags: u32,
        spree: i32,
        out: *mut SlayerScoreDelta,
    );

    fn h3_swat_slayer_player_assisted(scoring: *const SwatSlayerScoringC) -> i32;

    fn h3_swat_respawn_penalties_and_timer(
        respawn_time_s: u8,
        suicide_penalty_s: u8,
        betrayal_penalty_s: u8,
        respawn_growth_s: u8,
        teams_enabled: i32,
        killer_team: i32,
        victim_team: i32,
        is_suicide: i32,
        existing_victim_penalty_ticks: i32,
        existing_killer_penalty_ticks: i32,
        inherit_respawn_time: i32,
        earliest_teammate_respawn_ticks: i32,
        tick_hz: i32,
        victim_out: *mut RespawnTimerResult,
        killer_next_penalty_ticks: *mut i32,
    );
}

impl SwatPack {
    #[inline]
    pub fn for_mode(&self, mode: u32) -> Option<&SwatVariant> {
        self.edited(mode).or_else(||self.original(mode))
    }

    pub fn edited(&self, mode: u32) -> Option<&SwatVariant> {
        self.custom.as_ref().filter(|s|s.mode==mode).map(|s|&s.variant)
    }

    pub fn original(&self, mode: u32) -> Option<&SwatVariant> {
        match mode {
            MODE_TEAM_SWAT => Some(&self.team),
            MODE_FFA_SWAT => Some(&self.ffa),
            _ => self.script(mode).map(|s| &s.variant)
                .or_else(|| self.stock.iter().find(|s| s.mode == mode).map(|s| &s.variant)),
        }
    }

    pub fn stock_mode(&self, mode: u32) -> Option<&SwatVariant> {
        if self.script(mode).is_some(){ return None; }
        self.edited(mode).or_else(||self.stock.iter().find(|s| s.mode == mode).map(|s| &s.variant))
    }

    pub fn script(&self, mode: u32) -> Option<&ScriptVariant> {
        self.scripts.iter().find(|s| s.mode == mode)
    }

    #[inline]
    pub fn weapon_id_for_selection(&self, selection_index: i8) -> Option<&str> {
        if selection_index < 0 {
            return None;
        }
        self.weapon_selections
            .get(selection_index as usize)
            .and_then(|e| e.weapon_id.as_deref())
    }

    pub fn starting_grenades_for(&self, traits: &SwatPlayerTraits) -> [u8; 4] {
        traits.starting_grenades(self.starting_profile_grenades, self.max_grenades)
    }
}

impl Default for SwatPlayerTraits {
    fn default() -> Self {
        crate::powerup_traits::unchanged_traits()
    }
}

impl SwatPlayerTraits {
    /// The traits::set merge used by apply_game_engine_traits_for_player.
    pub fn overlay(&mut self, layer:&Self) {
        let empty=SwatPlayerTraitsC::default();
        let mut out=SwatPlayerTraitsC::default();
        unsafe { h3_swat_assemble_traits(&SwatPlayerTraitsC::from(&*self), &SwatPlayerTraitsC::from(layer), 1, &empty, 0, &empty, 0, &mut out); }
        *self=Self::from(out);
    }

    pub fn evaluate(&self) -> ResolvedPlayerTraits {
        let raw = SwatPlayerTraitsC::from(self);
        let mut out = ResolvedPlayerTraits::default();
        unsafe { h3_swat_evaluate_traits(&raw, &mut out) };
        out
    }

    pub fn scale_body_damage(&self, raw_body_damage: f32, ignores_resistance: bool) -> f32 {
        let raw = SwatPlayerTraitsC::from(self);
        unsafe { h3_swat_scale_body_damage(&raw, raw_body_damage, i32::from(ignores_resistance)) }
    }

    pub fn starting_grenades(&self, profile_grenades: [u8; 4], max_grenades: [u8; 4]) -> [u8; 4] {
        let raw = SwatPlayerTraitsC::from(self);
        let mut out = [0u8; 4];
        unsafe {
            h3_swat_starting_grenades(
                &raw,
                profile_grenades.as_ptr(),
                max_grenades.as_ptr(),
                out.as_mut_ptr(),
            );
        }
        out
    }
}

impl SwatVariant {
    #[inline]
    pub fn display_name(&self) -> &str {
        &self.metadata.display_name
    }

    #[inline]
    pub fn raw_name(&self) -> &str {
        &self.metadata.name
    }

    #[inline]
    pub fn teams_enabled(&self) -> bool {
        self.misc.teams_enabled
    }

    #[inline]
    pub fn score_to_win(&self) -> i32 {
        i32::from(self.slayer.score_to_win)
    }

    #[inline]
    pub fn time_limit_seconds(&self) -> f32 {
        self.misc.round_time_limit_seconds as f32
    }

    #[inline]
    pub fn friendly_fire_enabled(&self) -> bool {
        self.social.friendly_fire
    }

    #[inline]
    pub fn powerup_duration_seconds(&self, flavor: PowerupFlavor) -> u8 {
        match flavor {
            PowerupFlavor::Red => self.map_override.red_powerup_duration_seconds,
            PowerupFlavor::Blue => self.map_override.blue_powerup_duration_seconds,
            PowerupFlavor::Yellow => self.map_override.yellow_powerup_duration_seconds,
        }
    }

    pub fn assemble_traits(
        &self,
        is_leader: bool,
        powerup: Option<PowerupFlavor>,
        in_respawn_grace: bool,
    ) -> SwatPlayerTraits {
        let base = SwatPlayerTraitsC::from(&self.map_override.base_player_traits);
        let leader = SwatPlayerTraitsC::from(&self.slayer.leader_traits);
        let powerup_raw = match powerup {
            Some(PowerupFlavor::Red) => SwatPlayerTraitsC::from(&self.map_override.red_powerup_traits),
            Some(PowerupFlavor::Blue) => SwatPlayerTraitsC::from(&self.map_override.blue_powerup_traits),
            Some(PowerupFlavor::Yellow) => SwatPlayerTraitsC::from(&self.map_override.yellow_powerup_traits),
            None => SwatPlayerTraitsC::default(),
        };
        let respawn = SwatPlayerTraitsC::from(&self.respawn.respawn_player_traits);
        let mut out = SwatPlayerTraitsC::default();
        unsafe {
            h3_swat_assemble_traits(
                &base,
                &leader,
                i32::from(is_leader),
                &powerup_raw,
                i32::from(powerup.is_some()),
                &respawn,
                i32::from(in_respawn_grace && self.respawn.respawn_player_traits_duration_seconds > 0),
                &mut out,
            );
        }
        SwatPlayerTraits::from(out)
    }

    pub fn base_resolved_traits(&self) -> ResolvedPlayerTraits {
        self.assemble_traits(false, None, false).evaluate()
    }

    pub fn damage_modifier_against(
        &self,
        attacker_traits: &SwatPlayerTraits,
        attacker_team: i32,
        victim_team: i32,
        is_self: bool,
    ) -> f32 {
        let raw = SwatPlayerTraitsC::from(attacker_traits);
        unsafe {
            h3_swat_damage_modifier_against(
                &raw,
                i32::from(self.social.friendly_fire),
                i32::from(self.misc.teams_enabled),
                attacker_team,
                victim_team,
                i32::from(is_self),
            )
        }
    }

    pub fn damage_modifier_between(
        &self,
        attacker: &SwatPlayerTraits,
        are_allies: bool,
        is_self: bool,
    ) -> f32 {
        let raw = SwatPlayerTraitsC::from(attacker);
        unsafe {
            h3_swat_damage_modifier_against(
                &raw,
                i32::from(self.social.friendly_fire),
                1,
                0,
                if are_allies { 0 } else { 1 },
                i32::from(is_self),
            )
        }
    }

    pub fn score_kill(
        &self,
        killer_valid: bool,
        is_suicide: bool,
        is_betrayal: bool,
        victim_is_spectator: bool,
        kill_flags: u32,
        spree: i32,
    ) -> SlayerScoreDelta {
        let scoring = SwatSlayerScoringC::from(&self.slayer);
        let mut out = SlayerScoreDelta::default();
        unsafe {
            h3_swat_slayer_player_killed(
                &scoring,
                i32::from(killer_valid),
                i32::from(is_suicide),
                i32::from(is_betrayal),
                i32::from(victim_is_spectator),
                kill_flags,
                spree,
                &mut out,
            );
        }
        out
    }

    pub fn score_assist(&self) -> i32 {
        let scoring = SwatSlayerScoringC::from(&self.slayer);
        unsafe { h3_swat_slayer_player_assisted(&scoring) }
    }

    pub fn compute_respawn_ticks(
        &self,
        killer_team: i32,
        victim_team: i32,
        is_suicide: bool,
        existing_victim_penalty_ticks: i32,
        existing_killer_penalty_ticks: i32,
        tick_hz: i32,
    ) -> (RespawnTimerResult, i32) {
        self.compute_respawn_ticks_with_team(
            killer_team,
            victim_team,
            is_suicide,
            existing_victim_penalty_ticks,
            existing_killer_penalty_ticks,
            0,
            tick_hz,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn compute_respawn_ticks_with_team(
        &self,
        killer_team: i32,
        victim_team: i32,
        is_suicide: bool,
        existing_victim_penalty_ticks: i32,
        existing_killer_penalty_ticks: i32,
        earliest_teammate_respawn_ticks: i32,
        tick_hz: i32,
    ) -> (RespawnTimerResult, i32) {
        let mut victim_out = RespawnTimerResult::default();
        let mut killer_next = 0i32;
        unsafe {
            h3_swat_respawn_penalties_and_timer(
                self.respawn.respawn_time_seconds,
                self.respawn.suicide_penalty_seconds,
                self.respawn.betrayal_penalty_seconds,
                self.respawn.respawn_growth_seconds,
                i32::from(self.misc.teams_enabled),
                killer_team,
                victim_team,
                i32::from(is_suicide),
                existing_victim_penalty_ticks,
                existing_killer_penalty_ticks,
                i32::from(self.respawn.inherit_respawn_time),
                earliest_teammate_respawn_ticks,
                tick_hz,
                &mut victim_out,
                &mut killer_next,
            );
        }
        (victim_out, killer_next)
    }

    /// Run the map's tag selection through game_engine_candy_monitor.
    pub fn remap_weapon<'a>(&'a self, weapon_id: &'a str) -> Option<&'a str> {
        remap_object(false, self.map_override.weapon_set_index, &self.map_override.weapon_remaps, weapon_id)
    }

    pub fn remap_vehicle<'a>(&'a self, vehicle_id: &'a str) -> Option<&'a str> {
        remap_object(true, self.map_override.vehicle_set_index, &self.map_override.vehicle_remaps, vehicle_id)
    }
}

fn remap_object<'a>(vehicle: bool, set_index: i16, rows: &'a [ObjectRemap], placed: &'a str) -> Option<&'a str> {
    extern "C" {
        fn h3_variant_remap(vehicle: i32, index: i16, rows: *const [i32; 2], count: i32) -> i32;
    }
    // The exporter resolves absolute selection indices into object IDs.
    // Handle 0 identifies this placement. 1..=count index replacements.
    let remaps: Vec<_> = rows.iter().enumerate().map(|(i, row)| {
        let original = if row.placed == placed { 0 } else { -1 };
        let replacement = if row.remapped.is_some() { i as i32 + 1 } else { -1 };
        [original, replacement]
    }).collect();
    // SAFETY: the import borrows only this slice and keeps no pointers.
    match unsafe { h3_variant_remap(vehicle.into(), set_index, remaps.as_ptr(), i32::try_from(remaps.len()).ok()?) } {
        -2 => Some("random"),
        0 => Some(placed),
        id if id > 0 => rows.get((id - 1) as usize)?.remapped.as_deref(),
        _ => None,
    }
}
