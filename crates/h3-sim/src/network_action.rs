//! Freestanding safe Halo 3 `player_action` (`0x74` = 116 bytes) codec and
//! `PlayerInput <-> [u8; 116]` adapter backed by `@source`-imported C++ routines:
//! - `source/simulation/player_action.h` (`struct player_action`, `sizeof == 0x74`)
//! - `source/simulation/simulation_encoding.cpp` (`player_action_encode`, `player_action_decode`,
//!   `player_action_compare`, `aim_assist_targeting_decode`)
//! - `source/game/players.cpp` (`player_action_clear`, `player_is_action_valid`,
//!   `players_test_targeting_bounds`)
//! - `source/game/aim_assist.cpp` (`aim_assist_targeting_encode`)
//! - `source/memory/bitstream.cpp` & `source/networking/network_game_definitions.cpp` (`c_bitstream`)
//!
//! # Platform Extension Boundary (Not in Original `player_action` Wire Format)
//! Original Halo 3 `player_action` carries resolved client state rather than every raw
//! browser ABI event. To avoid fabricating gameplay, the following are documented as
//! explicit platform-extension fields when a browser authority needs them:
//! 1. **Relative grenade cycle delta (`PlayerInput::switch_grenade`)**: Halo 3 resolves
//!    grenade cycling locally into absolute slot `player_action.grenade` (`-1..=3`, 3 bits).
//!    Stateless `player_input_to_action` leaves `grenade = -1` (`NONE`) and preserves the
//!    relative delta in [`PlatformInputExtension::switch_grenade_delta`]; context-aware
//!    `player_input_to_action_with_context` resolves the exact desired slot from inventory.
//! 2. **Raw zoom button edge/hold (`BTN_ZOOM`)**: Halo 3 resolves zoom locally into absolute
//!    `player_action.zoom` (`-1..=2`, 2 bits). Stateless encoding maps `BTN_ZOOM` held to
//!    `zoom = 0` (`-1` when released). If the authority runs `Simulation::update_zoom`
//!    server-side instead of applying `action.zoom` directly, carry the raw hold bit in
//!    [`PlatformInputExtension::raw_zoom_button`].
//! 3. **Per-player previous-tick button state (`PlayerInput::prev_buttons`)**: Tracked by
//!    the simulation authority per player across ticks (matching `player->suppressed_buttons`
//!    and `player->previous_triggers` in `players.cpp:1532`), not sent on the wire.
//! 4. **Transport framing & non-gameplay UI/editor commands**: `action_number`, `update_number`,
//!    `action_mask`, `checksum` (`network_messages_simulation_synchronous.cpp`), lobby/profile
//!    state, dead-camera orbit (`sim_dead_camera_look`), Forge commands (`sim_forge_command`),
//!    and gamepad Start/Back UI buttons live outside `player_action`.
//! 5. **Explicitly excluded (no arsenal grants)**: `give_weapon_idx` and `give_equip_idx`
//!    are local sandbox cheats; they are never encoded and always decode to `-1`.

use crate::game::BTN_PICKUP;
use crate::physics::{
    PlayerInput, BTN_BOOST, BTN_CROUCH, BTN_DUAL_WIELD, BTN_EQUIP, BTN_FIRE_LEFT,
    BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_JUMP, BTN_MELEE, BTN_RELOAD, BTN_RELOAD_LEFT,
    BTN_SWITCH_WEAPON, BTN_ZOOM,
};

pub const PLAYER_ACTION_SIZE: usize = 0x74;
pub const MIN_ENCODED_BITS: usize = 119;
pub const MAX_ENCODED_BITS: usize = 284;
pub const MIN_ENCODED_BYTES: usize = 15;
pub const MAX_ENCODED_BYTES: usize = 36;

pub const WIRE_TWO_PI: f32 = 6.2831855;
pub const WIRE_PI: f32 = 3.1415927;

pub const OFFSET_UNIT_VALID: usize = 0x00;
pub const OFFSET_UNIT_FLAGS: usize = 0x04;
pub const OFFSET_FLAGS: usize = 0x08;
pub const OFFSET_FACING_YAW: usize = 0x0C;
pub const OFFSET_FACING_PITCH: usize = 0x10;
pub const OFFSET_MOVE_X: usize = 0x14;
pub const OFFSET_MOVE_Y: usize = 0x18;
pub const OFFSET_MAP_EDITOR_ROTATION_VALID: usize = 0x1C;
pub const OFFSET_EXTRA_X: usize = 0x20;
pub const OFFSET_EXTRA_Y: usize = 0x24;
pub const OFFSET_EXTRA_SHORT: usize = 0x28;
pub const OFFSET_PRIMARY: usize = 0x2C;
pub const OFFSET_SECONDARY: usize = 0x30;
pub const OFFSET_ACTION_FLAGS: usize = 0x34;
pub const OFFSET_WEAPONS_SET_ID: usize = 0x36;
pub const OFFSET_WEAPONS_PRIMARY: usize = 0x38;
pub const OFFSET_WEAPONS_SECONDARY: usize = 0x39;
pub const OFFSET_GRENADE: usize = 0x3A;
pub const OFFSET_ZOOM: usize = 0x3C;
pub const OFFSET_ACTION_CONTEXT: usize = 0x40;
pub const OFFSET_INTERACTION_TYPE: usize = 0x40;
pub const OFFSET_INTERACTION_SEAT_OR_FLAGS: usize = 0x42;
pub const OFFSET_INTERACTION_OBJECT: usize = 0x44;
pub const OFFSET_MELEE_TARGET: usize = 0x48;
pub const OFFSET_AIM_ASSIST: usize = 0x4C;
pub const OFFSET_VELOCITY_EXCEEDS_MOTION_TRACKER: usize = 0x70;

pub const FLAG_CROUCH: u32 = 1 << 0;
pub const FLAG_JUMP: u32 = 1 << 1;
pub const FLAG_USE_EQUIPMENT: u32 = 1 << 4;
pub const FLAG_MELEE: u32 = 1 << 5;
pub const FLAG_MELEE_TRIGGER: u32 = 1 << 6;
pub const FLAG_VEHICLE_BOOST: u32 = 1 << 11;
pub const FLAG_SEAT_LEFT_TRIGGER: u32 = 1 << 14;
pub const FLAG_PRIMARY_TRIGGER: u32 = 1 << 18;
pub const FLAG_SECONDARY_TRIGGER: u32 = 1 << 19;
pub const FLAG_DUAL_LEFT_TRIGGER: u32 = 1 << 23;
pub const FLAG_THROW_GRENADE: u32 = 1 << 28;
pub const FLAG_RELOAD_PRIMARY: u32 = 1 << 29;
pub const FLAG_RELOAD_SECONDARY: u32 = 1 << 30;
pub const FLAG_SEAT_MELEE_TRIGGER: u32 = 1 << 31;

pub const ACTION_PRIMARY_DOWN: u16 = 1 << 0;
pub const ACTION_PRIMARY_HELD: u16 = 1 << 1;
pub const ACTION_PRIMARY_PRESSED: u16 = 1 << 2;
pub const ACTION_PRIMARY_RELEASED: u16 = 1 << 3;
pub const ACTION_SECONDARY_DOWN: u16 = 1 << 4;
pub const ACTION_SECONDARY_HELD: u16 = 1 << 5;
pub const ACTION_SECONDARY_PRESSED: u16 = 1 << 6;
pub const ACTION_SECONDARY_RELEASED: u16 = 1 << 7;
pub const ACTION_TERTIARY_DOWN: u16 = 1 << 8;
pub const ACTION_TERTIARY_HELD: u16 = 1 << 9;
pub const ACTION_TERTIARY_PRESSED: u16 = 1 << 10;
pub const ACTION_TERTIARY_RELEASED: u16 = 1 << 11;
pub const ACTION_SKIP_CINEMATIC: u16 = 1 << 12;
pub const ACTION_SUPPRESSED: u16 = 1 << 13;
pub const ACTION_FLAGS_MASK: u16 = 0x3FFF;

pub const INTERACTION_NONE: u16 = 0;
pub const INTERACTION_WEAPON_PICKUP: u16 = 1;
pub const INTERACTION_EQUIPMENT_PICKUP: u16 = 2;
pub const INTERACTION_DEVICE: u16 = 3;
pub const INTERACTION_VEHICLE_ENTER: u16 = 4;
pub const INTERACTION_VEHICLE_BOARD: u16 = 5;
pub const INTERACTION_VEHICLE_PASSENGER: u16 = 6;
pub const INTERACTION_BIPED: u16 = 7;
pub const INTERACTION_VEHICLE_SEAT_8: u16 = 8;
pub const INTERACTION_MP_WEAPON_PICKUP: u16 = 9;
pub const INTERACTION_VEHICLE_FLIP: u16 = 10;

pub type RawPlayerAction = [u8; PLAYER_ACTION_SIZE];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionCodecError {
    InvalidAction,
    BufferTooSmall,
    TruncatedInput,
    TrailingBytes,
    CorruptBitstream,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncodedAction {
    bytes: [u8; MAX_ENCODED_BYTES],
    byte_len: u8,
    bit_len: u16,
}

impl EncodedAction {
    #[inline]
    pub fn as_slice(&self) -> &[u8] {
        &self.bytes[..usize::from(self.byte_len)]
    }

    #[inline]
    pub fn byte_len(&self) -> usize {
        usize::from(self.byte_len)
    }

    #[inline]
    pub fn bit_len(&self) -> usize {
        usize::from(self.bit_len)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DecodedAction {
    pub raw: RawPlayerAction,
    pub bytes_read: usize,
    pub bits_read: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ActionStateContext {
    pub unit_input_flags: Option<u8>,
    pub in_seat: bool,
    pub dual_wielding: bool,
    pub weapon_set_id: i16,
    pub primary_weapon_slot: i8,
    pub secondary_weapon_slot: i8,
    pub active_grenade: Option<u8>,
    pub grenade_counts: [u8; 4],
    pub desired_zoom: Option<i16>,
    pub interaction_type: u16,
    pub interaction_object: i32,
    pub interaction_seat_or_flags: i16,
    pub melee_target_unit: i32,
    pub velocity_exceeds_motion_tracker: bool,
}

impl Default for ActionStateContext {
    fn default() -> Self {
        Self {
            unit_input_flags: None,
            in_seat: false,
            dual_wielding: false,
            weapon_set_id: -1,
            primary_weapon_slot: -1,
            secondary_weapon_slot: -1,
            active_grenade: None,
            grenade_counts: [0; 4],
            desired_zoom: None,
            interaction_type: INTERACTION_NONE,
            interaction_object: -1,
            interaction_seat_or_flags: 0,
            melee_target_unit: -1,
            velocity_exceeds_motion_tracker: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PlatformInputExtension {
    pub switch_grenade_delta: i8,
    pub raw_zoom_button: bool,
}

extern "C" {
    fn h3_player_action_clear(out_action_116: *mut u8);
    fn h3_player_action_is_source_valid(action_116: *const u8) -> i32;
    fn h3_player_action_is_valid(action_116: *const u8) -> i32;
    fn h3_player_action_encode(
        action_116: *const u8,
        out_buf: *mut u8,
        out_cap: i32,
        out_bits: *mut i32,
    ) -> i32;
    fn h3_player_action_decode(
        in_buf: *const u8,
        in_len: i32,
        out_action_116: *mut u8,
        out_bits: *mut i32,
    ) -> i32;
    fn h3_player_action_compare(action1_116: *const u8, action2_116: *mut u8) -> i32;
}

pub fn clear_action() -> RawPlayerAction {
    let mut raw = [0u8; PLAYER_ACTION_SIZE];
    unsafe { h3_player_action_clear(raw.as_mut_ptr()) };
    raw
}

pub fn is_source_action_valid(raw: &RawPlayerAction) -> bool {
    unsafe { h3_player_action_is_source_valid(raw.as_ptr()) != 0 }
}

pub fn is_action_valid(raw: &RawPlayerAction) -> bool {
    unsafe { h3_player_action_is_valid(raw.as_ptr()) != 0 }
}

pub fn encode_action_into(
    raw: &RawPlayerAction,
    out: &mut [u8],
) -> Result<(usize, usize), ActionCodecError> {
    let cap = i32::try_from(out.len()).unwrap_or(i32::MAX);
    let mut bits = 0i32;
    let rc = unsafe { h3_player_action_encode(raw.as_ptr(), out.as_mut_ptr(), cap, &mut bits) };
    match rc {
        n if n > 0 => Ok((n as usize, bits.max(0) as usize)),
        -2 => Err(ActionCodecError::InvalidAction),
        -3 => Err(ActionCodecError::BufferTooSmall),
        _ => Err(ActionCodecError::CorruptBitstream),
    }
}

pub fn encode_action(raw: &RawPlayerAction) -> Result<EncodedAction, ActionCodecError> {
    let mut bytes = [0u8; MAX_ENCODED_BYTES];
    let (byte_len, bit_len) = encode_action_into(raw, &mut bytes)?;
    Ok(EncodedAction {
        bytes,
        byte_len: byte_len as u8,
        bit_len: bit_len as u16,
    })
}

pub fn decode_action_prefix(bytes: &[u8]) -> Result<DecodedAction, ActionCodecError> {
    if bytes.is_empty() {
        return Err(ActionCodecError::TruncatedInput);
    }
    let len = i32::try_from(bytes.len()).unwrap_or(i32::MAX);
    let mut raw = [0u8; PLAYER_ACTION_SIZE];
    let mut bits = 0i32;
    let rc = unsafe { h3_player_action_decode(bytes.as_ptr(), len, raw.as_mut_ptr(), &mut bits) };
    match rc {
        n if n > 0 => Ok(DecodedAction {
            raw,
            bytes_read: n as usize,
            bits_read: bits.max(0) as usize,
        }),
        -2 => Err(ActionCodecError::InvalidAction),
        -3 => Err(ActionCodecError::TruncatedInput),
        _ => Err(ActionCodecError::CorruptBitstream),
    }
}

pub fn decode_action(bytes: &[u8]) -> Result<DecodedAction, ActionCodecError> {
    let decoded = decode_action_prefix(bytes)?;
    if decoded.bytes_read != bytes.len() {
        return Err(ActionCodecError::TrailingBytes);
    }
    Ok(decoded)
}

pub fn compare_actions(a: &RawPlayerAction, b: &mut RawPlayerAction) -> bool {
    unsafe { h3_player_action_compare(a.as_ptr(), b.as_mut_ptr()) != 0 }
}

#[inline]
fn write_i16(raw: &mut RawPlayerAction, offset: usize, v: i16) {
    raw[offset..offset + 2].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_u16(raw: &mut RawPlayerAction, offset: usize, v: u16) {
    raw[offset..offset + 2].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_i32(raw: &mut RawPlayerAction, offset: usize, v: i32) {
    raw[offset..offset + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_u32(raw: &mut RawPlayerAction, offset: usize, v: u32) {
    raw[offset..offset + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn write_f32(raw: &mut RawPlayerAction, offset: usize, v: f32) {
    raw[offset..offset + 4].copy_from_slice(&v.to_le_bytes());
}

#[inline]
fn read_i16(raw: &RawPlayerAction, offset: usize) -> i16 {
    i16::from_le_bytes([raw[offset], raw[offset + 1]])
}

#[inline]
fn read_u16(raw: &RawPlayerAction, offset: usize) -> u16 {
    u16::from_le_bytes([raw[offset], raw[offset + 1]])
}

#[inline]
fn read_i32(raw: &RawPlayerAction, offset: usize) -> i32 {
    i32::from_le_bytes([
        raw[offset],
        raw[offset + 1],
        raw[offset + 2],
        raw[offset + 3],
    ])
}

#[inline]
fn read_u32(raw: &RawPlayerAction, offset: usize) -> u32 {
    u32::from_le_bytes([
        raw[offset],
        raw[offset + 1],
        raw[offset + 2],
        raw[offset + 3],
    ])
}

#[inline]
fn read_f32(raw: &RawPlayerAction, offset: usize) -> f32 {
    f32::from_le_bytes([
        raw[offset],
        raw[offset + 1],
        raw[offset + 2],
        raw[offset + 3],
    ])
}

#[inline]
fn sanitize_unit_axis(v: f32) -> f32 {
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
fn wrap_wire_yaw(yaw: f32) -> f32 {
    if !yaw.is_finite() {
        return 0.0;
    }
    let w = yaw.rem_euclid(WIRE_TWO_PI);
    if !w.is_finite() || w >= WIRE_TWO_PI || w < 0.0 {
        0.0
    } else {
        w
    }
}

#[inline]
fn unwrap_signed_yaw(yaw: f32) -> f32 {
    if !yaw.is_finite() {
        return 0.0;
    }
    let mut y = yaw;
    while y > WIRE_PI {
        y -= WIRE_TWO_PI;
    }
    while y <= -WIRE_PI {
        y += WIRE_TWO_PI;
    }
    if y == 0.0 {
        0.0
    } else {
        y
    }
}

#[inline]
fn clamp_wire_pitch(pitch: f32) -> f32 {
    if !pitch.is_finite() {
        0.0
    } else {
        let p = pitch.clamp(-WIRE_PI, WIRE_PI);
        if p == 0.0 {
            0.0
        } else {
            p
        }
    }
}

fn resolve_grenade_slot(ctx: &ActionStateContext, delta: i32) -> i16 {
    let Some(active) = ctx.active_grenade.filter(|&i| i < 4) else {
        return -1;
    };
    if delta == 0 {
        return i16::from(active);
    }
    let dir = if delta > 0 { 1isize } else { -1isize };
    let mut cur = active as isize;
    for _ in 0..4 {
        cur = (cur + dir).rem_euclid(4);
        if ctx.grenade_counts[cur as usize] > 0 {
            return cur as i16;
        }
    }
    i16::from(active)
}

pub fn player_input_to_action_with_context(
    input: &PlayerInput,
    ctx: &ActionStateContext,
) -> (RawPlayerAction, PlatformInputExtension) {
    let mut raw = clear_action();

    if let Some(uf) = ctx.unit_input_flags.filter(|&v| v < 16) {
        write_i32(&mut raw, OFFSET_UNIT_VALID, 1);
        raw[OFFSET_UNIT_FLAGS] = uf;
    }

    let mut flags = 0u32;
    let mut action_flags = 0u16;

    if input.held(BTN_CROUCH) {
        flags |= FLAG_CROUCH;
    }
    if input.held(BTN_JUMP) {
        flags |= FLAG_JUMP;
    }
    if input.held(BTN_EQUIP) {
        flags |= FLAG_USE_EQUIPMENT;
    }
    if input.held(BTN_MELEE) {
        flags |= FLAG_MELEE;
        if ctx.in_seat {
            flags |= FLAG_SEAT_MELEE_TRIGGER;
        }
    }
    if input.held(BTN_BOOST) {
        flags |= FLAG_VEHICLE_BOOST;
        if ctx.in_seat {
            flags |= FLAG_SEAT_LEFT_TRIGGER;
        }
    }
    if input.held(BTN_FIRE_PRIMARY) {
        flags |= FLAG_PRIMARY_TRIGGER | FLAG_MELEE_TRIGGER;
        write_f32(&mut raw, OFFSET_PRIMARY, 1.0);
    }
    if input.held(BTN_FIRE_LEFT) {
        flags |= FLAG_SECONDARY_TRIGGER;
        if ctx.dual_wielding || !ctx.in_seat {
            flags |= FLAG_DUAL_LEFT_TRIGGER;
        }
        if ctx.in_seat {
            flags |= FLAG_SEAT_LEFT_TRIGGER;
        }
        write_f32(&mut raw, OFFSET_SECONDARY, 1.0);
    }
    if input.held(BTN_GRENADE) {
        flags |= FLAG_THROW_GRENADE;
    }
    if input.held(BTN_RELOAD) {
        flags |= FLAG_RELOAD_PRIMARY;
    }
    if input.held(BTN_RELOAD_LEFT) {
        flags |= FLAG_RELOAD_SECONDARY;
    }

    if input.held(BTN_PICKUP) {
        action_flags |= ACTION_PRIMARY_DOWN | ACTION_PRIMARY_HELD;
    }
    if input.pressed(BTN_PICKUP) {
        action_flags |= ACTION_PRIMARY_PRESSED;
    }
    if input.released(BTN_PICKUP) {
        action_flags |= ACTION_PRIMARY_RELEASED;
    }

    if input.held(BTN_DUAL_WIELD) {
        action_flags |= ACTION_SECONDARY_DOWN | ACTION_SECONDARY_HELD;
    }
    if input.pressed(BTN_DUAL_WIELD) {
        action_flags |= ACTION_SECONDARY_PRESSED;
    }
    if input.released(BTN_DUAL_WIELD) {
        action_flags |= ACTION_SECONDARY_RELEASED;
    }

    if input.held(BTN_SWITCH_WEAPON) {
        action_flags |= ACTION_TERTIARY_DOWN;
        if !input.pressed(BTN_SWITCH_WEAPON) {
            action_flags |= ACTION_TERTIARY_HELD;
        }
    }
    if input.pressed(BTN_SWITCH_WEAPON) {
        action_flags |= ACTION_TERTIARY_PRESSED;
    }
    if input.released(BTN_SWITCH_WEAPON) {
        action_flags |= ACTION_TERTIARY_RELEASED;
    }

    write_u32(&mut raw, OFFSET_FLAGS, flags);
    write_u16(&mut raw, OFFSET_ACTION_FLAGS, action_flags & ACTION_FLAGS_MASK);

    write_f32(&mut raw, OFFSET_FACING_YAW, wrap_wire_yaw(input.yaw));
    write_f32(&mut raw, OFFSET_FACING_PITCH, clamp_wire_pitch(input.pitch));

    write_f32(&mut raw, OFFSET_MOVE_X, sanitize_unit_axis(input.move_fwd));
    write_f32(&mut raw, OFFSET_MOVE_Y, sanitize_unit_axis(-input.move_right));

    if (-1..=30).contains(&ctx.weapon_set_id) {
        write_i16(&mut raw, OFFSET_WEAPONS_SET_ID, ctx.weapon_set_id);
    }
    let p_slot = if (-1..=3).contains(&ctx.primary_weapon_slot) {
        ctx.primary_weapon_slot
    } else {
        -1
    };
    let s_slot = if ctx.dual_wielding
        && (0..=3).contains(&ctx.secondary_weapon_slot)
        && ctx.secondary_weapon_slot != p_slot
    {
        ctx.secondary_weapon_slot
    } else if !ctx.dual_wielding
        && (-1..=3).contains(&ctx.secondary_weapon_slot)
        && (p_slot == -1 || ctx.secondary_weapon_slot != p_slot)
    {
        ctx.secondary_weapon_slot
    } else {
        -1
    };
    raw[OFFSET_WEAPONS_PRIMARY] = p_slot as u8;
    raw[OFFSET_WEAPONS_SECONDARY] = s_slot as u8;

    write_i16(
        &mut raw,
        OFFSET_GRENADE,
        resolve_grenade_slot(ctx, input.switch_grenade),
    );

    let zoom = match ctx.desired_zoom {
        Some(z) if (-1..=2).contains(&z) => z,
        _ => {
            if input.held(BTN_ZOOM) {
                0
            } else {
                -1
            }
        }
    };
    write_i16(&mut raw, OFFSET_ZOOM, zoom);

    if ctx.interaction_type != INTERACTION_NONE
        && ctx.interaction_type < 11
        && ctx.interaction_object != -1
    {
        let mut seat_or_flags = 0i16;
        let valid_payload = match ctx.interaction_type {
            INTERACTION_VEHICLE_ENTER | INTERACTION_VEHICLE_BOARD | INTERACTION_VEHICLE_SEAT_8 => {
                if (0..64).contains(&ctx.interaction_seat_or_flags) {
                    seat_or_flags = ctx.interaction_seat_or_flags;
                    true
                } else {
                    false
                }
            }
            INTERACTION_WEAPON_PICKUP | INTERACTION_MP_WEAPON_PICKUP => {
                if (0..16).contains(&ctx.interaction_seat_or_flags) {
                    seat_or_flags = ctx.interaction_seat_or_flags;
                    true
                } else {
                    false
                }
            }
            _ => true,
        };
        if valid_payload {
            write_u16(&mut raw, OFFSET_INTERACTION_TYPE, ctx.interaction_type);
            write_i16(&mut raw, OFFSET_INTERACTION_SEAT_OR_FLAGS, seat_or_flags);
            write_i32(&mut raw, OFFSET_INTERACTION_OBJECT, ctx.interaction_object);
        }
    }
    if ctx.melee_target_unit != -1 {
        write_i32(&mut raw, OFFSET_MELEE_TARGET, ctx.melee_target_unit);
    }

    raw[OFFSET_VELOCITY_EXCEEDS_MOTION_TRACKER] = u8::from(ctx.velocity_exceeds_motion_tracker);

    let ext = PlatformInputExtension {
        switch_grenade_delta: input.switch_grenade.clamp(-127, 127) as i8,
        raw_zoom_button: input.held(BTN_ZOOM),
    };
    (raw, ext)
}

pub fn player_input_to_action(input: &PlayerInput) -> RawPlayerAction {
    player_input_to_action_with_context(input, &ActionStateContext::default()).0
}

pub fn action_to_player_input_with_extension(
    raw: &RawPlayerAction,
    prev_buttons: u32,
    ext: Option<PlatformInputExtension>,
) -> Result<PlayerInput, ActionCodecError> {
    if !is_action_valid(raw) {
        return Err(ActionCodecError::InvalidAction);
    }

    let flags = read_u32(raw, OFFSET_FLAGS);
    let action_flags = read_u16(raw, OFFSET_ACTION_FLAGS);
    let primary = read_f32(raw, OFFSET_PRIMARY);
    let secondary = read_f32(raw, OFFSET_SECONDARY);
    let zoom = read_i16(raw, OFFSET_ZOOM);

    let mut buttons = 0u32;
    if (flags & (FLAG_PRIMARY_TRIGGER | FLAG_MELEE_TRIGGER)) != 0 || primary > 0.0 {
        buttons |= BTN_FIRE_PRIMARY;
    }
    if (flags & (FLAG_SECONDARY_TRIGGER | FLAG_DUAL_LEFT_TRIGGER)) != 0 || secondary > 0.0 {
        buttons |= BTN_FIRE_LEFT;
    }
    if (flags & FLAG_JUMP) != 0 {
        buttons |= BTN_JUMP;
    }
    if (flags & FLAG_CROUCH) != 0 {
        buttons |= BTN_CROUCH;
    }
    if (flags & FLAG_MELEE) != 0 {
        buttons |= BTN_MELEE;
    }
    if (flags & FLAG_USE_EQUIPMENT) != 0 {
        buttons |= BTN_EQUIP;
    }
    if (flags & FLAG_THROW_GRENADE) != 0 {
        buttons |= BTN_GRENADE;
    }
    if (flags & FLAG_RELOAD_PRIMARY) != 0 {
        buttons |= BTN_RELOAD;
    }
    if (flags & FLAG_RELOAD_SECONDARY) != 0 {
        buttons |= BTN_RELOAD_LEFT;
    }
    if (flags & FLAG_VEHICLE_BOOST) != 0 {
        buttons |= BTN_BOOST;
    }
    if (action_flags & (ACTION_PRIMARY_DOWN | ACTION_PRIMARY_HELD | ACTION_PRIMARY_PRESSED)) != 0 {
        buttons |= BTN_PICKUP;
    }
    if (action_flags & (ACTION_SECONDARY_DOWN | ACTION_SECONDARY_HELD | ACTION_SECONDARY_PRESSED))
        != 0
    {
        buttons |= BTN_DUAL_WIELD;
    }
    if (action_flags & (ACTION_TERTIARY_DOWN | ACTION_TERTIARY_PRESSED)) != 0 {
        buttons |= BTN_SWITCH_WEAPON;
    }

    let zoom_active = match ext {
        Some(e) => e.raw_zoom_button,
        None => zoom >= 0,
    };
    if zoom_active {
        buttons |= BTN_ZOOM;
    }

    let move_fwd = sanitize_unit_axis(read_f32(raw, OFFSET_MOVE_X));
    let move_right = sanitize_unit_axis(-read_f32(raw, OFFSET_MOVE_Y));

    Ok(PlayerInput {
        move_fwd,
        move_right,
        yaw: unwrap_signed_yaw(read_f32(raw, OFFSET_FACING_YAW)),
        pitch: clamp_wire_pitch(read_f32(raw, OFFSET_FACING_PITCH)),
        buttons,
        prev_buttons,
        switch_grenade: ext.map_or(0, |e| i32::from(e.switch_grenade_delta)),
        give_weapon_idx: -1,
        give_equip_idx: -1,
    })
}

pub fn action_to_player_input(
    raw: &RawPlayerAction,
    prev_buttons: u32,
) -> Result<PlayerInput, ActionCodecError> {
    action_to_player_input_with_extension(raw, prev_buttons, None)
}

pub fn encode_player_input(input: &PlayerInput) -> Result<EncodedAction, ActionCodecError> {
    let raw = player_input_to_action(input);
    encode_action(&raw)
}

pub fn decode_player_input(
    bytes: &[u8],
    prev_buttons: u32,
) -> Result<PlayerInput, ActionCodecError> {
    let decoded = decode_action(bytes)?;
    action_to_player_input(&decoded.raw, prev_buttons)
}

pub fn quantize_player_input(input: &PlayerInput) -> Result<PlayerInput, ActionCodecError> {
    let encoded = encode_player_input(input)?;
    decode_player_input(encoded.as_slice(), input.prev_buttons)
}

pub fn web_buttons_to_sim_buttons(web_buttons: u32) -> u32 {
    let mut out = 0u32;
    if (web_buttons & (1 << 0)) != 0 {
        out |= BTN_FIRE_PRIMARY;
    }
    if (web_buttons & (1 << 1)) != 0 {
        out |= BTN_FIRE_LEFT;
    }
    if (web_buttons & (1 << 2)) != 0 {
        out |= BTN_JUMP;
    }
    if (web_buttons & (1 << 3)) != 0 {
        out |= BTN_CROUCH;
    }
    if (web_buttons & (1 << 4)) != 0 {
        out |= BTN_MELEE;
    }
    if (web_buttons & (1 << 5)) != 0 {
        out |= BTN_GRENADE;
    }
    if (web_buttons & (1 << 6)) != 0 {
        out |= BTN_RELOAD | BTN_RELOAD_LEFT;
    }
    if (web_buttons & (1 << 7)) != 0 {
        out |= BTN_SWITCH_WEAPON;
    }
    if (web_buttons & (1 << 8)) != 0 {
        out |= BTN_PICKUP;
    }
    if (web_buttons & (1 << 9)) != 0 {
        out |= BTN_EQUIP;
    }
    if (web_buttons & (1 << 10)) != 0 {
        out |= BTN_ZOOM;
    }
    if (web_buttons & (1 << 11)) != 0 {
        out |= BTN_DUAL_WIELD;
    }
    if (web_buttons & (1 << 12)) != 0 {
        out |= BTN_BOOST;
    }
    if (web_buttons & (1 << 13)) != 0 {
        out |= BTN_RELOAD;
    }
    if (web_buttons & (1 << 14)) != 0 {
        out |= BTN_RELOAD_LEFT;
    }
    out
}

pub fn sim_buttons_to_web_buttons(sim_buttons: u32) -> u32 {
    let mut out = 0u32;
    if (sim_buttons & BTN_FIRE_PRIMARY) != 0 {
        out |= 1 << 0;
    }
    if (sim_buttons & BTN_FIRE_LEFT) != 0 {
        out |= 1 << 1;
    }
    if (sim_buttons & BTN_JUMP) != 0 {
        out |= 1 << 2;
    }
    if (sim_buttons & BTN_CROUCH) != 0 {
        out |= 1 << 3;
    }
    if (sim_buttons & BTN_MELEE) != 0 {
        out |= 1 << 4;
    }
    if (sim_buttons & BTN_GRENADE) != 0 {
        out |= 1 << 5;
    }
    if (sim_buttons & BTN_SWITCH_WEAPON) != 0 {
        out |= 1 << 7;
    }
    if (sim_buttons & BTN_PICKUP) != 0 {
        out |= 1 << 8;
    }
    if (sim_buttons & BTN_EQUIP) != 0 {
        out |= 1 << 9;
    }
    if (sim_buttons & BTN_ZOOM) != 0 {
        out |= 1 << 10;
    }
    if (sim_buttons & BTN_DUAL_WIELD) != 0 {
        out |= 1 << 11;
    }
    if (sim_buttons & BTN_BOOST) != 0 {
        out |= 1 << 12;
    }
    if (sim_buttons & BTN_RELOAD) != 0 {
        out |= 1 << 13;
    }
    if (sim_buttons & BTN_RELOAD_LEFT) != 0 {
        out |= 1 << 14;
    }
    out
}

pub fn action_flags_field(raw: &RawPlayerAction) -> u32 {
    read_u32(raw, OFFSET_FLAGS)
}

pub fn action_button_flags(raw: &RawPlayerAction) -> u16 {
    read_u16(raw, OFFSET_ACTION_FLAGS)
}

pub fn action_facing(raw: &RawPlayerAction) -> (f32, f32) {
    (
        read_f32(raw, OFFSET_FACING_YAW),
        read_f32(raw, OFFSET_FACING_PITCH),
    )
}

pub fn action_move(raw: &RawPlayerAction) -> (f32, f32) {
    (read_f32(raw, OFFSET_MOVE_X), read_f32(raw, OFFSET_MOVE_Y))
}

pub fn action_triggers(raw: &RawPlayerAction) -> (f32, f32) {
    (read_f32(raw, OFFSET_PRIMARY), read_f32(raw, OFFSET_SECONDARY))
}

pub fn action_weapons(raw: &RawPlayerAction) -> (i16, [i8; 2]) {
    (
        read_i16(raw, OFFSET_WEAPONS_SET_ID),
        [
            raw[OFFSET_WEAPONS_PRIMARY] as i8,
            raw[OFFSET_WEAPONS_SECONDARY] as i8,
        ],
    )
}

pub fn action_grenade(raw: &RawPlayerAction) -> i16 {
    read_i16(raw, OFFSET_GRENADE)
}

pub fn action_zoom(raw: &RawPlayerAction) -> i16 {
    read_i16(raw, OFFSET_ZOOM)
}

pub fn action_unit_input_flags(raw: &RawPlayerAction) -> Option<u8> {
    if read_i32(raw, OFFSET_UNIT_VALID) == 1 {
        Some(raw[OFFSET_UNIT_FLAGS])
    } else {
        None
    }
}

pub fn action_interaction(raw: &RawPlayerAction) -> (u16, i16, i32, i32) {
    (
        read_u16(raw, OFFSET_INTERACTION_TYPE),
        read_i16(raw, OFFSET_INTERACTION_SEAT_OR_FLAGS),
        read_i32(raw, OFFSET_INTERACTION_OBJECT),
        read_i32(raw, OFFSET_MELEE_TARGET),
    )
}
