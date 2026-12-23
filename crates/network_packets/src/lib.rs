#[allow(dead_code)]
pub mod physics {
    pub const BTN_FIRE_PRIMARY: u32 = 1 << 0;
    pub const BTN_JUMP: u32 = 1 << 1;
    pub const BTN_CROUCH: u32 = 1 << 2;
    pub const BTN_ZOOM: u32 = 1 << 3;
    pub const BTN_MELEE: u32 = 1 << 4;
    pub const BTN_RELOAD: u32 = 1 << 5;
    pub const BTN_GRENADE: u32 = 1 << 6;
    pub const BTN_SWITCH_WEAPON: u32 = 1 << 7;
    pub const BTN_FIRE_LEFT: u32 = 1 << 8;
    pub const BTN_EQUIP: u32 = 1 << 9;
    pub const BTN_RELOAD_LEFT: u32 = 1 << 10;
    pub const BTN_DUAL_WIELD: u32 = 1 << 11;
    pub const BTN_BOOST: u32 = 1 << 15;

    #[derive(Clone, Copy, Debug, Default)]
    pub struct PlayerInput {
        pub move_fwd: f32,
        pub move_right: f32,
        pub yaw: f32,
        pub pitch: f32,
        pub buttons: u32,
        pub prev_buttons: u32,
        pub switch_grenade: i32,
        pub give_weapon_idx: i32,
        pub give_equip_idx: i32,
    }

    impl PlayerInput {
        #[inline]
        pub fn held(&self, bit: u32) -> bool {
            (self.buttons & bit) != 0
        }
        #[inline]
        pub fn pressed(&self, bit: u32) -> bool {
            (self.buttons & bit) != 0 && (self.prev_buttons & bit) == 0
        }
        #[inline]
        pub fn released(&self, bit: u32) -> bool {
            (self.buttons & bit) == 0 && (self.prev_buttons & bit) != 0
        }
    }
}

#[allow(dead_code)]
pub mod game {
    pub const BTN_PICKUP: u32 = 1 << 12;
}

#[path = "../../../crates/h3-sim/src/network_world.rs"]
pub mod network_world;

#[path = "../../../crates/h3-sim/src/network_action.rs"]
pub mod network_action;

#[path = "../../../crates/h3-sim/src/network_packets.rs"]
pub mod network_packets;

use network_action::{
    action_to_player_input, compare_actions, player_input_to_action,
    player_input_to_action_with_context, ActionStateContext,
};
use network_packets::{
    decode_actions, decode_update, encode_actions, encode_update, ACTION_TEST_FLAGS_MASK,
    MAX_ACTIONS_WIRE_BYTES, MAX_UPDATE_WIRE_BYTES, MIN_ACTIONS_WIRE_BYTES, MIN_UPDATE_WIRE_BYTES,
};
use network_world::{
    clear_player_action, ApplyTickError, AuthorityTick, DispatchedActionMessage, NetworkWorld,
    MAX_HUMANS, PLAYER_ACTION_SIZE,
};
use physics::{
    PlayerInput, BTN_CROUCH, BTN_EQUIP, BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_GRENADE, BTN_JUMP,
    BTN_MELEE, BTN_RELOAD, BTN_ZOOM,
};

fn make_input(slot: usize, tick: u32) -> PlayerInput {
    let buttons = match (slot + tick as usize) % 4 {
        0 => BTN_FIRE_PRIMARY | BTN_JUMP,
        1 => BTN_CROUCH | BTN_MELEE | BTN_RELOAD,
        2 => BTN_FIRE_LEFT | BTN_GRENADE | BTN_ZOOM | game::BTN_PICKUP,
        _ => BTN_EQUIP | BTN_FIRE_PRIMARY,
    };
    PlayerInput {
        move_fwd: (((slot as i32 * 3 + tick as i32) % 9) - 4) as f32 * 0.25,
        move_right: (((slot as i32 * 5 + tick as i32) % 9) - 4) as f32 * 0.25,
        yaw: ((slot as f32 * 0.7) + (tick as f32 * 0.31)) % 6.0,
        pitch: -0.9 + ((slot as f32 * 0.2 + tick as f32 * 0.13) % 1.8),
        buttons,
        prev_buttons: 0,
        switch_grenade: 1,
        // Debug sandbox weapon/equipment cheats must NEVER survive wire roundtrip.
        give_weapon_idx: 3 + (slot as i32),
        give_equip_idx: 1 + (tick as i32 % 4),
    }
}

fn verify_exact_api_signatures() {
    let _: fn(&DispatchedActionMessage) -> Option<Vec<u8>> = encode_actions;
    let _: fn(&[u8]) -> Option<DispatchedActionMessage> = decode_actions;
    let _: fn(&AuthorityTick) -> Option<Vec<u8>> = encode_update;
    let _: fn(&[u8]) -> Option<AuthorityTick> = decode_update;
}

fn run_network_world_roundtrip_suite() -> i32 {
    verify_exact_api_signatures();

    // 1. Real 4-player NetworkWorld authority <-> clients roundtrip over wire bytes.
    let human_count = 4usize;
    let mut host = match NetworkWorld::new(0, human_count) {
        Ok(w) => w,
        Err(_) => return 101,
    };
    let mut clients = Vec::new();
    for peer in 1..human_count {
        match NetworkWorld::new(peer, human_count) {
            Ok(w) => clients.push(w),
            Err(_) => return 102,
        }
    }

    let mut now_ms = 1000u32;
    for tick_idx in 0..8u32 {
        now_ms += 35;

        // Each remote client submits local input -> encode_actions -> decode_actions -> host.
        for peer in 1..human_count {
            let inp = make_input(peer, tick_idx);
            let ctx = ActionStateContext {
                active_grenade: Some((peer as u8) % 4),
                grenade_counts: [2, 2, 2, 2],
                desired_zoom: Some(if (inp.buttons & BTN_ZOOM) != 0 { 0 } else { -1 }),
                unit_input_flags: Some((peer as u8) & 0x0f),
                ..ActionStateContext::default()
            };
            let (raw_action, _ext) = player_input_to_action_with_context(&inp, &ctx);
            let checksum = (0x0015_0000u32 | (peer as u32) << 8 | tick_idx) & ACTION_TEST_FLAGS_MASK;
            let dispatched = match clients[peer - 1].submit_local_input(now_ms, &raw_action, checksum) {
                Some(m) => m,
                None => return 110 + peer as i32,
            };

            let wire = match encode_actions(&dispatched) {
                Some(b) => b,
                None => return 120 + peer as i32,
            };
            if wire.len() < MIN_ACTIONS_WIRE_BYTES || wire.len() > MAX_ACTIONS_WIRE_BYTES {
                return 130;
            }
            let decoded = match decode_actions(&wire) {
                Some(d) => d,
                None => return 131,
            };
            if decoded.action_number != dispatched.action_number
                || decoded.update_number != dispatched.update_number
                || decoded.action_mask != dispatched.action_mask
                || decoded.checksum != dispatched.checksum
            {
                return 132;
            }
            let mut decoded_action_copy = decoded.action;
            if !compare_actions(&dispatched.action, &mut decoded_action_copy) {
                return 133;
            }

            // Debug weapon/equipment grants never transmitted.
            let decoded_input = match action_to_player_input(&decoded.action, 0) {
                Ok(v) => v,
                Err(_) => return 134,
            };
            if decoded_input.give_weapon_idx != -1 || decoded_input.give_equip_idx != -1 {
                return 134;
            }

            // Feed decoded action message into host NetworkWorld.
            if !host.accept_remote_input_with_checksum(
                peer,
                decoded.action_number,
                decoded.update_number,
                &decoded.action,
                decoded.checksum,
            ) {
                return 135;
            }

            // Duplicate action packet with identical wire bytes is idempotent in Halo 3's
            // handle_synchronous_actions (action_number >= m_synchronous_action_number):
            // returns true and leaves peer_last_sequence / peer_last_ack unchanged.
            let dup = match decode_actions(&wire) {
                Some(d) => d,
                None => return 136,
            };
            if !host.accept_remote_input_with_checksum(
                peer,
                dup.action_number,
                dup.update_number,
                &dup.action,
                dup.checksum,
            ) {
                return 137;
            }
            if host.peer_last_sequence(peer) != Some(decoded.action_number)
                || host.peer_last_ack(peer) != Some(decoded.update_number)
            {
                return 138;
            }
            // Stale / out-of-order action_number (< last) must be rejected by host.
            if decoded.action_number > 0 {
                let stale_msg = DispatchedActionMessage {
                    action_number: decoded.action_number - 1,
                    ..decoded
                };
                let stale_wire = match encode_actions(&stale_msg) {
                    Some(w) => w,
                    None => return 138,
                };
                let stale = match decode_actions(&stale_wire) {
                    Some(d) => d,
                    None => return 138,
                };
                if host.accept_remote_input_with_checksum(
                    peer,
                    stale.action_number,
                    stale.update_number,
                    &stale.action,
                    stale.checksum,
                ) {
                    return 139;
                }
            }
        }

        // Host generates authoritative tick with its own local input.
        let host_input = make_input(0, tick_idx);
        let host_action = player_input_to_action(&host_input);
        let host_checksum = (0x0002_0000u32 | tick_idx) & ACTION_TEST_FLAGS_MASK;
        let seed = 0x1357_9BDFu32.wrapping_add(tick_idx.wrapping_mul(0x9E37_79B9));
        let auth_tick = match host.generate_tick_actions_with_checksum(Some(&host_action), host_checksum, seed) {
            Some(t) => t,
            None => return 140,
        };
        if auth_tick.dispatched_peer_mask == 0 {
            return 141;
        }

        // Encode AuthorityTick -> wire -> decode_update.
        let update_wire = match encode_update(&auth_tick) {
            Some(b) => b,
            None => return 142,
        };
        if update_wire.len() < MIN_UPDATE_WIRE_BYTES || update_wire.len() > MAX_UPDATE_WIRE_BYTES {
            return 143;
        }
        let decoded_tick = match decode_update(&update_wire) {
            Some(t) => t,
            None => return 144,
        };

        // dispatched_peer_mask is omitted on the wire and must decode to 0.
        if decoded_tick.dispatched_peer_mask != 0 {
            return 145;
        }
        if decoded_tick.update_number != auth_tick.update_number
            || decoded_tick.flags != auth_tick.flags
            || decoded_tick.verify_game_time != auth_tick.verify_game_time
            || decoded_tick.verify_random != auth_tick.verify_random
            || decoded_tick.player_valid_mask != auth_tick.player_valid_mask
            || decoded_tick.action_test_flags != auth_tick.action_test_flags
        {
            return 146;
        }

        // Active slots compare equal; inactive slots 4..8 are strictly zero-initialized.
        for slot in 0..MAX_HUMANS {
            if (decoded_tick.player_valid_mask & (1u32 << slot)) != 0 {
                let mut copy = decoded_tick.actions[slot];
                if !compare_actions(&auth_tick.actions[slot], &mut copy) {
                    return 147;
                }
                let roundtripped = match action_to_player_input(&decoded_tick.actions[slot], 0) {
                    Ok(v) => v,
                    Err(_) => return 148,
                };
                if roundtripped.give_weapon_idx != -1 || roundtripped.give_equip_idx != -1 {
                    return 148;
                }
            } else if decoded_tick.actions[slot] != [0u8; PLAYER_ACTION_SIZE] {
                return 149;
            }
        }

        // Deliver decoded AuthorityTick to every client NetworkWorld and apply.
        for peer in 1..human_count {
            let applied = match clients[peer - 1].apply_authority_tick(&decoded_tick, seed) {
                Ok(a) => a,
                Err(_) => return 150 + peer as i32,
            };
            if applied.determinism_failure || applied.update_number != tick_idx as i32 {
                return 155;
            }
            if applied.ack_update_number != tick_idx as i32 {
                return 156;
            }
            if applied.player_valid_mask != decoded_tick.player_valid_mask {
                return 157;
            }
        }
    }

    // Verify client acks propagated back to host via decoded DispatchedActionMessage!
    for peer in 1..human_count {
        if host.peer_last_ack(peer) != Some(6) {
            return 160 + peer as i32;
        }
    }

    // 2. Full 8-player System Link tick roundtrip (max human_count = 8).
    let mut host8 = match NetworkWorld::new(0, MAX_HUMANS) {
        Ok(w) => w,
        Err(_) => return 170,
    };
    let mut client8 = match NetworkWorld::new(7, MAX_HUMANS) {
        Ok(w) => w,
        Err(_) => return 171,
    };
    for peer in 1..MAX_HUMANS {
        let a = player_input_to_action(&make_input(peer, 3));
        if !host8.accept_remote_input(peer, 0, -1, &a) {
            return 172;
        }
    }
    let a0 = player_input_to_action(&make_input(0, 3));
    let tick8 = match host8.generate_tick_actions(Some(&a0), 0xDEAD_BEEF) {
        Some(t) => t,
        None => return 173,
    };
    if tick8.player_valid_mask != 0xFF {
        return 174;
    }
    let wire8 = match encode_update(&tick8) {
        Some(b) => b,
        None => return 175,
    };
    let dec8 = match decode_update(&wire8) {
        Some(t) => t,
        None => return 176,
    };
    if dec8.player_valid_mask != 0xFF || dec8.dispatched_peer_mask != 0 {
        return 177;
    }
    match client8.apply_authority_tick(&dec8, 0xDEAD_BEEF) {
        Ok(app) if !app.determinism_failure && app.player_valid_mask == 0xFF => {}
        _ => return 178,
    }

    // 3. Duplicate and out-of-order AuthorityTick handling on client NetworkWorld.
    let mut host_ooo = NetworkWorld::new(0, 2).unwrap();
    let mut client_ooo = NetworkWorld::new(1, 2).unwrap();
    let t0 = host_ooo.generate_tick_actions(Some(&a0), 11).unwrap();
    let t1 = host_ooo.generate_tick_actions(Some(&a0), 22).unwrap();
    let t2 = host_ooo.generate_tick_actions(Some(&a0), 33).unwrap();
    let w0 = encode_update(&t0).unwrap();
    let w1 = encode_update(&t1).unwrap();
    let w2 = encode_update(&t2).unwrap();
    let d0 = decode_update(&w0).unwrap();
    let d1 = decode_update(&w1).unwrap();
    let d2 = decode_update(&w2).unwrap();

    // Enqueue tick 0 OK.
    if client_ooo.enqueue_authority_tick(&d0).is_err() {
        return 180;
    }
    // Duplicate tick 0 rejected as OutOfOrder.
    match client_ooo.enqueue_authority_tick(&d0) {
        Err(ApplyTickError::OutOfOrder {
            expected: 1,
            received: 0,
        }) => {}
        _ => return 181,
    }
    // Out-of-order tick 2 (skipping tick 1) rejected as OutOfOrder.
    match client_ooo.enqueue_authority_tick(&d2) {
        Err(ApplyTickError::OutOfOrder {
            expected: 1,
            received: 2,
        }) => {}
        _ => return 182,
    }
    // Then tick 1 followed by tick 2 succeeds!
    if client_ooo.enqueue_authority_tick(&d1).is_err() {
        return 183;
    }
    if client_ooo.enqueue_authority_tick(&d2).is_err() {
        return 184;
    }
    if client_ooo.apply_queued_authority_tick(11).is_err()
        || client_ooo.apply_queued_authority_tick(22).is_err()
        || client_ooo.apply_queued_authority_tick(33).is_err()
    {
        return 185;
    }

    // Out-of-order action sequence on host (seq 2 accepted, then older seq 1 rejected).
    let act_msg_2 = DispatchedActionMessage {
        action_number: 2,
        update_number: 0,
        action_mask: 1,
        checksum: 0x55,
        action: a0,
    };
    let act_msg_1 = DispatchedActionMessage {
        action_number: 1,
        update_number: 0,
        action_mask: 1,
        checksum: 0x55,
        action: a0,
    };
    let d_act2 = decode_actions(&encode_actions(&act_msg_2).unwrap()).unwrap();
    let d_act1 = decode_actions(&encode_actions(&act_msg_1).unwrap()).unwrap();
    if !host_ooo.accept_remote_input_with_checksum(1, d_act2.action_number, d_act2.update_number, &d_act2.action, d_act2.checksum) {
        return 186;
    }
    if host_ooo.accept_remote_input_with_checksum(1, d_act1.action_number, d_act1.update_number, &d_act1.action, d_act1.checksum) {
        return 187;
    }

    0
}

fn flip_bit(buf: &mut [u8], bit_index: usize) {
    let byte_idx = bit_index / 8;
    let bit_in_byte = 7 - (bit_index % 8);
    buf[byte_idx] ^= 1u8 << bit_in_byte;
}

fn run_inactive_slots_and_bad_bits_suite() -> i32 {
    let valid_action = clear_player_action();
    let rich_action = player_input_to_action(&make_input(2, 5));

    // 1. Zero-init inactive slots in DispatchedActionMessage (action_mask == 0).
    let empty_act = DispatchedActionMessage {
        action_number: 7,
        update_number: -1,
        action_mask: 0,
        checksum: ACTION_TEST_FLAGS_MASK,
        action: [0xA5u8; PLAYER_ACTION_SIZE], // junk in inactive slot
    };
    let empty_act_wire = match encode_actions(&empty_act) {
        Some(w) => w,
        None => return 201,
    };
    if empty_act_wire.len() != MIN_ACTIONS_WIRE_BYTES {
        return 202;
    }
    let dec_empty_act = match decode_actions(&empty_act_wire) {
        Some(d) => d,
        None => return 203,
    };
    if dec_empty_act.action_number != 7
        || dec_empty_act.update_number != -1
        || dec_empty_act.action_mask != 0
        || dec_empty_act.checksum != ACTION_TEST_FLAGS_MASK
        || dec_empty_act.action != [0u8; PLAYER_ACTION_SIZE]
    {
        return 204;
    }

    // 2. Zero-init inactive slots in AuthorityTick (sparse mask 0b0010_0101 and mask 0).
    let mut junk_actions = [[0x5Au8; PLAYER_ACTION_SIZE]; MAX_HUMANS];
    junk_actions[0] = valid_action;
    junk_actions[2] = rich_action;
    junk_actions[5] = valid_action;
    let sparse_tick = AuthorityTick {
        update_number: 42,
        flags: 0x0F,
        dispatched_peer_mask: 0xFE,
        verify_game_time: 1234,
        verify_random: 0xCAFE_BABE,
        player_valid_mask: 0b0010_0101,
        action_test_flags: 0x0555_5555,
        actions: junk_actions,
    };
    let sparse_wire = match encode_update(&sparse_tick) {
        Some(w) => w,
        None => return 205,
    };
    let dec_sparse = match decode_update(&sparse_wire) {
        Some(t) => t,
        None => return 206,
    };
    if dec_sparse.dispatched_peer_mask != 0
        || dec_sparse.player_valid_mask != 0b0010_0101
        || dec_sparse.flags != 0x0F
        || dec_sparse.action_test_flags != 0x0555_5555
    {
        return 207;
    }
    for slot in 0..MAX_HUMANS {
        if (0b0010_0101u32 & (1u32 << slot)) == 0 {
            if dec_sparse.actions[slot] != [0u8; PLAYER_ACTION_SIZE] {
                return 208;
            }
        }
    }

    // Zero active players (mask == 0) -> exact 30-byte minimum update packet.
    let zero_tick = AuthorityTick {
        update_number: 0,
        flags: 1,
        dispatched_peer_mask: 0x02,
        verify_game_time: 0,
        verify_random: 0,
        player_valid_mask: 0,
        action_test_flags: 0,
        actions: [[0xEEu8; PLAYER_ACTION_SIZE]; MAX_HUMANS],
    };
    let zero_wire = match encode_update(&zero_tick) {
        Some(w) => w,
        None => return 209,
    };
    if zero_wire.len() != MIN_UPDATE_WIRE_BYTES {
        return 210;
    }
    let dec_zero = match decode_update(&zero_wire) {
        Some(t) => t,
        None => return 211,
    };
    for slot in 0..MAX_HUMANS {
        if dec_zero.actions[slot] != [0u8; PLAYER_ACTION_SIZE] {
            return 212;
        }
    }

    // 3. Encode input validation rejections (out-of-bounds fields never corrupt bitstream).
    let base_act = DispatchedActionMessage {
        action_number: 1,
        update_number: 0,
        action_mask: 1,
        checksum: 0,
        action: rich_action,
    };
    // Negative action_number
    if encode_actions(&DispatchedActionMessage { action_number: -1, ..base_act }).is_some() {
        return 220;
    }
    // update_number < -1 or == i32::MAX
    if encode_actions(&DispatchedActionMessage { update_number: -2, ..base_act }).is_some() {
        return 221;
    }
    if encode_actions(&DispatchedActionMessage { update_number: i32::MAX, ..base_act }).is_some() {
        return 222;
    }
    // Split-screen action_mask (> 1)
    if encode_actions(&DispatchedActionMessage { action_mask: 2, ..base_act }).is_some() {
        return 223;
    }
    if encode_actions(&DispatchedActionMessage { action_mask: 3, ..base_act }).is_some() {
        return 224;
    }
    // Checksum > 27 bits
    if encode_actions(&DispatchedActionMessage { checksum: 1u32 << 27, ..base_act }).is_some() {
        return 225;
    }
    // Invalid player_action (NaN yaw)
    let mut bad_action = rich_action;
    bad_action[0x0c..0x10].copy_from_slice(&f32::NAN.to_le_bytes());
    if encode_actions(&DispatchedActionMessage { action: bad_action, ..base_act }).is_some() {
        return 226;
    }

    // AuthorityTick invalid encodes:
    if encode_update(&AuthorityTick { update_number: -1, ..zero_tick }).is_some() {
        return 227;
    }
    if encode_update(&AuthorityTick { verify_game_time: -1, ..zero_tick }).is_some() {
        return 228;
    }
    if encode_update(&AuthorityTick { flags: -1, ..zero_tick }).is_some()
        || encode_update(&AuthorityTick { flags: 16, ..zero_tick }).is_some()
    {
        return 229;
    }
    // Player slots 8..15 rejected
    if encode_update(&AuthorityTick { player_valid_mask: 1u32 << 8, ..zero_tick }).is_some() {
        return 230;
    }
    // action_test_flags > 27 bits rejected
    if encode_update(&AuthorityTick { action_test_flags: 1u32 << 27, ..zero_tick }).is_some() {
        return 231;
    }
    // Invalid active player_action rejected
    let mut bad_tick = sparse_tick;
    bad_tick.actions[0] = bad_action;
    if encode_update(&bad_tick).is_some() {
        return 232;
    }

    // 4. Truncation, trailing bytes, non-zero padding bits, 'debg' magic, oversized buffers.
    let valid_act_wire = encode_actions(&base_act).unwrap();
    for cut in 0..valid_act_wire.len() {
        if decode_actions(&valid_act_wire[..cut]).is_some() {
            return 240;
        }
    }
    let mut act_trailing = valid_act_wire.clone();
    act_trailing.push(0);
    if decode_actions(&act_trailing).is_some() {
        return 241;
    }
    // Non-zero padding bit in empty_act_wire (95 bits -> bit 95 = LSB of byte 11 is padding!)
    let mut act_bad_pad = empty_act_wire.clone();
    act_bad_pad[11] |= 1;
    if decode_actions(&act_bad_pad).is_some() {
        return 242;
    }

    for cut in 0..zero_wire.len() {
        if decode_update(&zero_wire[..cut]).is_some() {
            return 243;
        }
    }
    let mut upd_trailing = zero_wire.clone();
    upd_trailing.push(0);
    if decode_update(&upd_trailing).is_some() {
        return 244;
    }
    // Non-zero padding bit in zero_wire (239 bits -> bit 239 = LSB of byte 29 is padding!)
    let mut upd_bad_pad = zero_wire.clone();
    upd_bad_pad[29] |= 1;
    if decode_update(&upd_bad_pad).is_some() {
        return 245;
    }

    // Leading 'debg' magic header rejected by c_bitstream::reset(3)
    let mut debg_act = empty_act_wire.clone();
    debg_act[0..4].copy_from_slice(b"debg");
    if decode_actions(&debg_act).is_some() {
        return 246;
    }
    let mut debg_upd = zero_wire.clone();
    debg_upd[0..4].copy_from_slice(b"debg");
    if decode_update(&debg_upd).is_some() {
        return 247;
    }

    // Oversized buffers
    let huge = vec![0xFFu8; 4096];
    if decode_actions(&huge).is_some() || decode_update(&huge).is_some() {
        return 248;
    }

    // 5. Targeted bad-bit injections into zero_wire (exact bit offsets for 0-player update!):
    //   0..32:   update_number (MSB at bit 0 -> negative update_number)
    //   32..36:  flags (4 bits)
    //   36..52:  player_valid_mask (16 bits; bits 36..44 = slots 15..8)
    //   52..79:  action_test_flags (27 bits)
    //   79..95:  actor_valid_mask (16 bits -> AI actor packet!)
    //   95:      machine_update_exists (1 bit -> machine change event!)
    //   96..112: prediction_mask (16 bits -> distributed prediction!)
    //   112:     camera_valid_mask (1 bit -> film camera update!)
    //   113..145: verify_game_time (32 bits; MSB at bit 113 -> negative game time!)
    //   145..177: verify_random (32 bits)
    //   177:     checksums_exist (1 bit -> extra debug checksums!)
    //   178..190: bookkeeping.queued_count (12 bits -> non-empty queue!)
    //   190..207: bookkeeping.queued_size (17 bits -> non-zero size mismatch!)
    //   207..219: simulation.queued_count (12 bits -> non-empty queue!)
    //   219..236: simulation.queued_size (17 bits -> non-zero size mismatch!)
    //   236..239: key-flags (3 bits; bit 236 = bit 2 -> film keys expected -> truncated!)
    let rejected_update_bit_flips: &[usize] = &[
        0,   // negative update_number
        36,  // player_valid_mask bit 15 (slot >= 8)
        43,  // player_valid_mask bit 8 (slot >= 8)
        79,  // actor_valid_mask bit 15 (AI actor!)
        94,  // actor_valid_mask bit 0 (AI actor!)
        95,  // machine_update_exists = true
        96,  // prediction_mask bit 15
        111, // prediction_mask bit 0
        112, // camera_valid_mask = 1
        113, // negative verify_game_time
        177, // checksums_exist = true
        189, // bookkeeping.queued_count = 1
        206, // bookkeeping.queued_size = 1
        218, // simulation.queued_count = 1
        235, // simulation.queued_size = 1
        236, // key-flags bit 2 set (missing 64-bit film keys -> truncated!)
        239, // trailing padding bit
    ];
    for (idx, &bit) in rejected_update_bit_flips.iter().enumerate() {
        let mut mutated = zero_wire.clone();
        flip_bit(&mut mutated, bit);
        if decode_update(&mutated).is_some() {
            return 250 + idx as i32;
        }
    }

    // Targeted bad-bit injections into empty_act_wire (95 bits):
    //   0..32: action_number (bit 0 -> negative)
    //   32..64: update_number + 1 (bit 32 -> 0x8000_0000; bit 32 + 33 -> negative < -1)
    //   64..68: action_mask (bit 64..66 = splitscreen bits 3..1; bit 67 = slot 0 -> truncated!)
    //   95: trailing padding bit
    let rejected_action_bit_flips: &[usize] = &[
        0,  // negative action_number
        64, // split-screen user 3
        65, // split-screen user 2
        66, // split-screen user 1
        67, // user 0 set without action bytes -> truncated
        95, // trailing padding bit
    ];
    for (idx, &bit) in rejected_action_bit_flips.iter().enumerate() {
        let mut mutated = empty_act_wire.clone();
        flip_bit(&mut mutated, bit);
        if decode_actions(&mutated).is_some() {
            return 280 + idx as i32;
        }
    }
    // Negative update_number < -1 (raw wire value = 0xFFFF_FFFF -> -2)
    let mut neg_upd_act = empty_act_wire.clone();
    neg_upd_act[4..8].copy_from_slice(&0xFFFF_FFFFu32.to_be_bytes());
    if decode_actions(&neg_upd_act).is_some() {
        return 289;
    }

    // 6. All-0x00 and all-0xFF scans + deterministic PRNG fuzzing (zero traps/panics,
    //    and any accepted buffer must re-encode cleanly).
    for len in 1..=MAX_UPDATE_WIRE_BYTES {
        let ff = vec![0xFFu8; len];
        if decode_actions(&ff).is_some() || decode_update(&ff).is_some() {
            return 290;
        }
        let zz = vec![0x00u8; len];
        if let Some(a) = decode_actions(&zz) {
            if encode_actions(&a).is_none() {
                return 291;
            }
        }
        if let Some(u) = decode_update(&zz) {
            if encode_update(&u).is_none() {
                return 292;
            }
        }
    }

    let mut rng = 0x6C07_8965u32;
    let mut buf = Vec::with_capacity(400);
    for iter in 0..512u32 {
        rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
        let len = (rng as usize) % 360;
        buf.clear();
        for _ in 0..len {
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            buf.push((rng >> 24) as u8);
        }
        if let Some(a) = decode_actions(&buf) {
            if encode_actions(&a).is_none() {
                return 295;
            }
        }
        if let Some(u) = decode_update(&buf) {
            if encode_update(&u).is_none() {
                return 296;
            }
        }
        // Also mutate a copy of sparse_wire with random byte flips.
        if iter < 128 {
            let mut m = sparse_wire.clone();
            let pos = (rng as usize) % m.len();
            m[pos] ^= 1u8 << ((iter % 8) as u8);
            if let Some(u) = decode_update(&m) {
                if encode_update(&u).is_none() {
                    return 297;
                }
            }
        }
    }

    0
}

#[no_mangle]
pub extern "C" fn wasm_verify_network_packets_world() -> i32 {
    run_network_world_roundtrip_suite()
}

#[no_mangle]
pub extern "C" fn wasm_verify_network_packets_bad_bits() -> i32 {
    run_inactive_slots_and_bad_bits_suite()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_world_authority_and_actions_wire_roundtrip() {
        assert_eq!(run_network_world_roundtrip_suite(), 0);
    }

    #[test]
    fn inactive_slots_zero_init_and_bad_bits_rejected() {
        assert_eq!(run_inactive_slots_and_bad_bits_suite(), 0);
    }
}
