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

#[path = "../../../crates/h3-sim/src/network_session.rs"]
pub mod network_session;

use network_packets::{encode_actions, encode_update};
use network_session::{Command, Session, MAX_PAYLOAD_BYTES, PACKET_KIND_ACTIONS, PACKET_KIND_UPDATE};
use network_world::{AuthorityTick, DispatchedActionMessage, MAX_HUMANS, MAX_QUEUED_UPDATES};
use physics::{
    PlayerInput, BTN_BOOST, BTN_CROUCH, BTN_DUAL_WIELD, BTN_EQUIP, BTN_FIRE_LEFT, BTN_FIRE_PRIMARY,
    BTN_GRENADE, BTN_JUMP, BTN_MELEE, BTN_RELOAD, BTN_RELOAD_LEFT, BTN_SWITCH_WEAPON, BTN_ZOOM,
};

fn assert_copy_clone_debug<T: Copy + Clone + std::fmt::Debug>() {}

fn verify_strict_contract() {
    assert_copy_clone_debug::<Command>();
    let _: fn(usize, usize) -> Option<Session> = Session::new;
    let _: fn(&Session) -> usize = Session::local;
    let _: fn(&Session) -> usize = Session::humans;
    let _: fn(&Session) -> usize = Session::queued;
    let _: fn(&mut Session, usize, &[u8]) -> bool = Session::receive;
    let _: fn(&mut Session, u32, Command) -> Option<Vec<u8>> = Session::dispatch;
    let _: fn(&mut Session, Command, u32) -> Option<([Option<Command>; 8], Vec<u8>)> =
        Session::host_tick;
    let _: fn(&mut Session, u32) -> Option<[Option<Command>; 8]> = Session::client_tick;
    let _: fn(&Session) -> bool = Session::failed;
}

fn cmd_bits_eq(a: &Command, b: &Command) -> bool {
    a.input.move_fwd.to_bits() == b.input.move_fwd.to_bits()
        && a.input.move_right.to_bits() == b.input.move_right.to_bits()
        && a.input.yaw.to_bits() == b.input.yaw.to_bits()
        && a.input.pitch.to_bits() == b.input.pitch.to_bits()
        && a.input.buttons == b.input.buttons
        && a.input.prev_buttons == b.input.prev_buttons
        && a.input.switch_grenade == b.input.switch_grenade
        && a.input.give_weapon_idx == b.input.give_weapon_idx
        && a.input.give_equip_idx == b.input.give_equip_idx
        && a.look[0].to_bits() == b.look[0].to_bits()
        && a.look[1].to_bits() == b.look[1].to_bits()
}

fn tick_cmds_eq(a: &[Option<Command>; 8], b: &[Option<Command>; 8]) -> bool {
    for i in 0..8 {
        match (&a[i], &b[i]) {
            (None, None) => {}
            (Some(ca), Some(cb)) => {
                if !cmd_bits_eq(ca, cb) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn make_command(slot: usize, tick: u32, switch_grenade: i32) -> Command {
    let buttons = match (slot + tick as usize) % 6 {
        0 => BTN_FIRE_PRIMARY | BTN_JUMP | BTN_ZOOM,
        1 => BTN_CROUCH | BTN_MELEE | BTN_RELOAD | game::BTN_PICKUP,
        2 => BTN_FIRE_LEFT | BTN_GRENADE | BTN_SWITCH_WEAPON,
        3 => BTN_EQUIP | BTN_DUAL_WIELD | BTN_RELOAD_LEFT | BTN_ZOOM,
        4 => BTN_BOOST | BTN_FIRE_PRIMARY,
        _ => 0,
    };
    Command {
        input: PlayerInput {
            move_fwd: (((slot as i32 * 3 + tick as i32 * 2) % 11) - 5) as f32 * 0.19,
            move_right: (((slot as i32 * 5 + tick as i32) % 11) - 5) as f32 * 0.17,
            yaw: ((slot as f32 * 0.83) + (tick as f32 * 0.417)) % 6.2 - 3.1,
            pitch: -1.2 + ((slot as f32 * 0.27 + tick as f32 * 0.19) % 2.4),
            buttons,
            prev_buttons: 0xDEAD_BEEF, // ignored by wire; tracked deterministically by Session
            switch_grenade,
            // Debug grants must ALWAYS be stripped to -1 on both host and guests.
            give_weapon_idx: 4 + (slot as i32),
            give_equip_idx: 1 + (tick as i32 % 3),
        },
        look: [
            ((((slot as i32 * 7 + tick as i32) % 9) - 4) as f32) * 0.22,
            ((((slot as i32 * 3 + tick as i32 * 5) % 9) - 4) as f32) * 0.21,
        ],
    }
}

fn seed_for_tick(tick: u32) -> u32 {
    0x1357_9BDFu32.wrapping_add(tick.wrapping_mul(0x9E37_79B9))
}

fn run_players_2_to_8_roundtrips() -> i32 {
    verify_strict_contract();

    // Config validation + solo host sanity.
    if Session::new(0, 0).is_some() || Session::new(0, 9).is_some() || Session::new(2, 2).is_some()
    {
        return 100;
    }
    let Some(mut solo) = Session::new(0, 1) else {
        return 101;
    };
    if solo.local() != 0 || solo.humans() != 1 || solo.queued() != 0 || solo.failed() {
        return 102;
    }
    let solo_cmd = make_command(0, 0, 1);
    if solo.dispatch(100, solo_cmd).is_some() || solo.client_tick(1).is_some() {
        return 103;
    }
    let Some((solo_out, solo_wire)) = solo.host_tick(solo_cmd, 777) else {
        return 104;
    };
    if solo_wire.len() > MAX_PAYLOAD_BYTES || solo_out[0].is_none() {
        return 105;
    }
    for slot in 1..8 {
        if solo_out[slot].is_some() {
            return 106;
        }
    }
    let s0 = solo_out[0].unwrap();
    if s0.input.give_weapon_idx != -1
        || s0.input.give_equip_idx != -1
        || s0.input.switch_grenade != 1
    {
        return 107;
    }

    // Exercise 2..=8 players with bit-for-bit host/guest parity and wire quantization checks.
    for humans in 2..=MAX_HUMANS {
        let Some(mut host) = Session::new(0, humans) else {
            return 110;
        };
        let mut guests: Vec<Session> = Vec::with_capacity(humans - 1);
        for peer in 1..humans {
            let Some(mut g) = Session::new(peer, humans) else {
                return 111;
            };
            if g.local() != peer || g.humans() != humans || g.queued() != 0 || g.failed() {
                return 112;
            }
            // Wrong-role check on guest.
            if g.host_tick(make_command(peer, 0, 0), 1).is_some() {
                return 113;
            }
            guests.push(g);
        }

        let mut now_ms = 1000u32;
        let mut expected_prev = [0u32; 8];
        for tick in 0..12u32 {
            now_ms = now_ms.wrapping_add(34);
            let seed = seed_for_tick(tick);

            // Each guest dispatches input -> host receives.
            for peer in 1..humans {
                let sw = if tick == 3 && peer == 1 {
                    1
                } else if tick == 6 && peer == humans - 1 {
                    -1
                } else {
                    0
                };
                let cmd = make_command(peer, tick, sw);
                let Some(pkt) = guests[peer - 1].dispatch(now_ms, cmd) else {
                    return 120 + peer as i32;
                };
                if pkt.len() > MAX_PAYLOAD_BYTES {
                    return 130;
                }
                if !host.receive(peer, &pkt) {
                    return 131;
                }
            }

            let host_sw = if tick == 4 { 1 } else { 0 };
            let mut host_cmd = make_command(0, tick, host_sw);
            if tick == 0 {
                // Non-grid float values to prove host slot 0 undergoes wire quantization.
                host_cmd.input.yaw = 1.234_567_9;
                host_cmd.input.pitch = -0.654_321_1;
                host_cmd.input.move_fwd = 0.371_234;
            }
            let Some((host_cmds, update_wire)) = host.host_tick(host_cmd, seed) else {
                return 132;
            };
            if update_wire.len() > MAX_PAYLOAD_BYTES || update_wire.len() > 438 || host.failed() {
                return 133;
            }
            if tick == 0 {
                let h0 = host_cmds[0].unwrap();
                // Must be wire-quantized (not raw float) and close to original.
                if h0.input.yaw.to_bits() == host_cmd.input.yaw.to_bits()
                    || (h0.input.yaw - host_cmd.input.yaw).abs() > 0.002
                    || (h0.input.pitch - host_cmd.input.pitch).abs() > 0.002
                {
                    return 133;
                }
            }

            // Host commands must have stripped debug grants, exact prev_buttons, quantized values,
            // and None for inactive slots humans..8.
            for slot in 0..humans {
                let Some(c) = host_cmds[slot] else {
                    return 134;
                };
                if c.input.give_weapon_idx != -1 || c.input.give_equip_idx != -1 {
                    return 135;
                }
                if c.input.prev_buttons != expected_prev[slot] {
                    return 136;
                }
                let expected_sw = if slot == 0 && tick == 4 {
                    1
                } else if slot == 1 && tick == 3 {
                    1
                } else if slot == humans - 1 && tick == 6 {
                    -1
                } else {
                    0
                };
                if c.input.switch_grenade != expected_sw {
                    return 137;
                }
                let expected_cmd = make_command(slot, tick, expected_sw);
                if c.input.held(BTN_ZOOM) != expected_cmd.input.held(BTN_ZOOM) {
                    return 138;
                }
                if c.look[0].to_bits() != expected_cmd.look[0].to_bits()
                    || c.look[1].to_bits() != expected_cmd.look[1].to_bits()
                {
                    return 139;
                }
                expected_prev[slot] = c.input.buttons;
            }
            for slot in humans..8 {
                if host_cmds[slot].is_some() {
                    return 140;
                }
            }

            // Deliver update_wire to every guest, apply client_tick, verify bit-for-bit equality!
            for peer in 1..humans {
                let g = &mut guests[peer - 1];
                if !g.receive(0, &update_wire) || g.queued() != 1 {
                    return 141;
                }
                let Some(guest_cmds) = g.client_tick(seed) else {
                    return 142;
                };
                if g.queued() != 0 || g.failed() {
                    return 143;
                }
                if !tick_cmds_eq(&host_cmds, &guest_cmds) {
                    return 144;
                }
            }
        }
    }

    0
}

fn run_high_hz_coalesced_delayed_held_suite() -> i32 {
    // 1. High-Hz dispatch (120Hz = 8ms steps) with original 33ms throttle, grenade edge latching
    //    across throttled frames, coalesced packets before 30Hz host_tick, held-input once-only
    //    grenade edge across lost packets, and immediate ack dispatch after client_tick.
    let mut host = Session::new(0, 3).unwrap();
    let mut g1 = Session::new(1, 3).unwrap();
    let mut g2 = Session::new(2, 3).unwrap();

    // g1 dispatches at t=1000ms (first dispatch always passes).
    let mut c1 = make_command(1, 0, 0);
    c1.input.buttons = BTN_ZOOM | BTN_FIRE_PRIMARY;
    c1.look = [0.625, -0.375];
    let Some(p1_0) = g1.dispatch(1000, c1) else {
        return 201;
    };
    // Throttled frames at 1008ms, 1016ms, 1024ms (same update_number = -1, elapsed < 33ms).
    // On frame 1008ms, player taps switch_grenade = +1!
    let mut c1_tap = c1;
    c1_tap.input.switch_grenade = 1;
    if g1.dispatch(1008, c1_tap).is_some() {
        return 202;
    }
    if g1.dispatch(1016, c1).is_some() {
        return 203;
    }
    if g1.dispatch(1024, c1).is_some() {
        return 204;
    }
    // At 1033ms (elapsed == 33ms), dispatch fires carrying the latched switch_grenade = +1!
    let Some(p1_1) = g1.dispatch(1033, c1) else {
        return 205;
    };
    // Another 33ms later at 1066ms with switch_grenade = 0 -> latched delta must already be 0!
    let mut c1_next = c1;
    c1_next.input.buttons = BTN_ZOOM;
    c1_next.look = [-0.25, 0.75];
    let Some(p1_2) = g1.dispatch(1066, c1_next) else {
        return 206;
    };

    // Coalesce p1_0, p1_1 (delta=+1), AND p1_2 (delta=0) at host BEFORE tick 0!
    // Also re-deliver duplicate p1_1 after p1_1 (same seq) to verify duplicate never double-adds.
    if !host.receive(1, &p1_0) {
        return 207;
    }
    if !host.receive(1, &p1_1) {
        return 208;
    }
    // Duplicate of p1_1 is idempotent (returns true) and MUST NOT double-count switch_grenade!
    if !host.receive(1, &p1_1) {
        return 209;
    }
    // Coalesced p1_2 updates buttons/look while preserving p1_1's pending switch_grenade = +1!
    if !host.receive(1, &p1_2) {
        return 210;
    }

    // g2 sends nothing yet on tick 0 (delayed start!).
    let host_c0 = make_command(0, 0, 0);
    let (h0, w0) = host.host_tick(host_c0, 100).unwrap();
    // Slot 1 must have p1_2's look/buttons AND switch_grenade == 1 (once-only, NOT 2, NOT 0)!
    let h0_1 = h0[1].unwrap();
    if h0_1.input.switch_grenade != 1
        || !h0_1.input.held(BTN_ZOOM)
        || !h0_1.input.held(BTN_FIRE_PRIMARY) // one tap between two host ticks survives
        || h0_1.look[0].to_bits() != (-0.25f32).to_bits()
        || h0_1.look[1].to_bits() != 0.75f32.to_bits()
    {
        return 211;
    }
    // Slot 2 has not sent any input yet -> None!
    if h0[2].is_some() {
        return 212;
    }

    // Tick 1..=3: g1 sends NO new packets (lost packets -> Halo 3 holds g1's m_last_action!).
    // Held input MUST keep zoom/look/buttons AND emit switch_grenade == 0 (never repeated)!
    let mut updates = vec![(100u32, h0, w0)];
    for t in 1..=3u32 {
        let seed = 100 + t;
        let (ht, wt) = host.host_tick(make_command(0, t, 0), seed).unwrap();
        let Some(c) = ht[1] else {
            return 213;
        };
        if c.input.switch_grenade != 0
            || !c.input.held(BTN_ZOOM)
            || (c.input.prev_buttons & BTN_ZOOM) == 0
            || c.look[0].to_bits() != (-0.25f32).to_bits()
            || c.look[1].to_bits() != 0.75f32.to_bits()
        {
            return 214;
        }
        updates.push((seed, ht, wt));
    }

    // Coalesced/delayed delivery of ticks 0..=3 to BOTH g1 and g2 in a single burst!
    for (idx, (_, _, w)) in updates.iter().enumerate() {
        if !g1.receive(0, w) || g1.queued() != idx + 1 {
            return 215;
        }
        if !g2.receive(0, w) || g2.queued() != idx + 1 {
            return 216;
        }
    }
    // Drain one per 30Hz client_tick and check bit-for-bit parity with host.
    for (seed, ht, _) in &updates {
        let Some(c1_out) = g1.client_tick(*seed) else {
            return 217;
        };
        let Some(c2_out) = g2.client_tick(*seed) else {
            return 218;
        };
        if !tick_cmds_eq(ht, &c1_out) || !tick_cmds_eq(ht, &c2_out) {
            return 219;
        }
    }
    if g1.queued() != 0 || g2.queued() != 0 || g1.client_tick(999).is_some() {
        return 220;
    }

    // Immediate ack dispatch: g1 last dispatched at 1066ms with ack=-1; now after client_tick
    // applied ticks 0..=3 (ack=3), calling dispatch only 5ms later (1071ms) MUST dispatch!
    let Some(p1_ack) = g1.dispatch(1071, c1_next) else {
        return 221;
    };
    if !host.receive(1, &p1_ack) {
        return 222;
    }
    // Right after that (same ack=3, 5ms later at 1076ms), throttle engages again!
    if g1.dispatch(1076, c1_next).is_some() {
        return 223;
    }

    // 2. u32::MAX wraparound in dispatch throttle.
    let mut wrap = Session::new(1, 2).unwrap();
    let wc = make_command(1, 0, 0);
    if wrap.dispatch(u32::MAX - 10, wc).is_none() {
        return 224;
    }
    if wrap.dispatch(9, wc).is_some() {
        return 225;
    }
    if wrap.dispatch(24, wc).is_none() {
        return 226;
    }

    // 3. Lost input -> 2.0s control timeout (60 ticks) -> fresh input recovery.
    let mut thost = Session::new(0, 2).unwrap();
    let mut tguest = Session::new(1, 2).unwrap();
    let mut gc = make_command(1, 0, 0);
    gc.input.buttons = BTN_FIRE_PRIMARY | BTN_ZOOM;
    let pkt0 = tguest.dispatch(100, gc).unwrap();
    if !thost.receive(1, &pkt0) {
        return 227;
    }
    // Ticks 0..=59 (elapsed 0..=59 < 60 ticks = 2.0s): guest slot 1 stays Some.
    for t in 0..60u32 {
        let (ht, wt) = thost.host_tick(make_command(0, t, 0), t + 1).unwrap();
        if ht[1].is_none() {
            return 228;
        }
        if !tguest.receive(0, &wt) {
            return 229;
        }
        let gt = tguest.client_tick(t + 1).unwrap();
        if !tick_cmds_eq(&ht, &gt) {
            return 230;
        }
    }
    // Tick 60: elapsed == 60 ticks == 2.0s -> expired -> None on BOTH host and guest!
    let (h60, w60) = thost.host_tick(make_command(0, 60, 0), 61).unwrap();
    if h60[1].is_some() || h60[0].is_none() {
        return 231;
    }
    if !tguest.receive(0, &w60) {
        return 232;
    }
    let g60 = tguest.client_tick(61).unwrap();
    if !tick_cmds_eq(&h60, &g60) {
        return 233;
    }
    // Tick 61: guest sends fresh input -> recovers cleanly with prev_buttons == 0!
    let mut gc_fresh = make_command(1, 61, -1);
    gc_fresh.input.buttons = BTN_ZOOM | BTN_JUMP;
    let pkt_fresh = tguest.dispatch(3000, gc_fresh).unwrap();
    if !thost.receive(1, &pkt_fresh) {
        return 234;
    }
    let (h61, w61) = thost.host_tick(make_command(0, 61, 0), 62).unwrap();
    let Some(c61) = h61[1] else {
        return 235;
    };
    if c61.input.prev_buttons != 0
        || !c61.input.pressed(BTN_ZOOM)
        || c61.input.switch_grenade != -1
    {
        return 236;
    }
    if !tguest.receive(0, &w61) {
        return 237;
    }
    let g61 = tguest.client_tick(62).unwrap();
    if !tick_cmds_eq(&h61, &g61) {
        return 238;
    }

    // 4. Sanitization of non-finite / out-of-range / -0.0 inputs on BOTH host and guest.
    let mut shost = Session::new(0, 2).unwrap();
    let mut sguest = Session::new(1, 2).unwrap();
    let dirty = Command {
        input: PlayerInput {
            move_fwd: f32::NAN,
            move_right: f32::INFINITY,
            yaw: f32::NEG_INFINITY,
            pitch: 99.0,
            buttons: BTN_JUMP | (1u32 << 30), // unknown upper bit stripped
            prev_buttons: u32::MAX,
            switch_grenade: 999, // clamped to 127
            give_weapon_idx: 12,
            give_equip_idx: 7,
        },
        look: [f32::NAN, -0.0],
    };
    let dirty_pkt = sguest.dispatch(100, dirty).unwrap();
    if !shost.receive(1, &dirty_pkt) {
        return 239;
    }
    let (sh0, sw0) = shost.host_tick(dirty, 555).unwrap();
    if !sguest.receive(0, &sw0) {
        return 240;
    }
    let sg0 = sguest.client_tick(555).unwrap();
    if !tick_cmds_eq(&sh0, &sg0) {
        return 241;
    }
    for slot in 0..2 {
        let c = sh0[slot].unwrap();
        if !c.input.move_fwd.is_finite()
            || !c.input.move_right.is_finite()
            || !c.input.yaw.is_finite()
            || !c.input.pitch.is_finite()
            || c.input.switch_grenade != 127
            || c.input.give_weapon_idx != -1
            || c.input.give_equip_idx != -1
            || c.input.buttons != BTN_JUMP
            || c.look[0].to_bits() != 0.0f32.to_bits()
            || c.look[1].to_bits() != 0.0f32.to_bits()
        {
            return 242;
        }
    }

    0
}

fn build_raw_actions_packet(msg: &DispatchedActionMessage, zoom: bool, delta: i8, look: [f32; 2]) -> Vec<u8> {
    let core = encode_actions(msg).unwrap();
    let has_action = (msg.action_mask & 1) != 0;
    let flags = if has_action {
        1u8 | if zoom { 2u8 } else { 0u8 }
    } else {
        0u8
    };
    let mut out = Vec::with_capacity(11 + core.len());
    out.push(PACKET_KIND_ACTIONS);
    out.push(flags);
    out.push(delta as u8);
    out.extend_from_slice(&look[0].to_le_bytes());
    out.extend_from_slice(&look[1].to_le_bytes());
    out.extend_from_slice(&core);
    out
}

fn run_security_malformed_determinism_suite() -> i32 {
    let mut host = Session::new(0, 3).unwrap();
    let mut g1 = Session::new(1, 3).unwrap();

    let c1_0 = make_command(1, 0, 0);
    let pkt0 = g1.dispatch(1000, c1_0).unwrap();
    let pkt1 = g1.dispatch(1040, make_command(1, 1, 0)).unwrap();

    // 1. Nonowner sender checks (must fail without poisoning Session).
    if host.receive(0, &pkt0) || host.receive(3, &pkt0) || host.receive(99, &pkt0) {
        return 301;
    }
    if host.failed() {
        return 302;
    }

    // Accept pkt1 (seq=1, ack=-1), then reject strictly stale pkt0 (seq=0 < 1).
    if !host.receive(1, &pkt1) {
        return 303;
    }
    if host.receive(1, &pkt0) {
        return 304;
    }
    if host.failed() {
        return 305;
    }

    // Future ack (update_number >= host.next_update_number == 0) must be rejected by host.
    let valid_raw = network_action::player_input_to_action(&c1_0.input);
    let future_ack_pkt = build_raw_actions_packet(
        &DispatchedActionMessage {
            action_number: 2,
            update_number: 0, // host hasn't produced tick 0 yet!
            action_mask: 1,
            checksum: 0,
            action: valid_raw,
        },
        false,
        0,
        [0.0, 0.0],
    );
    if host.receive(1, &future_ack_pkt) || host.failed() {
        return 306;
    }

    // Advance host tick 0, then test ack=0 accepted and stale ack=-1 rejected.
    let (_, w0) = host.host_tick(make_command(0, 0, 0), 1000).unwrap();
    // Record sequence 2 in the sending peer before constructing the ack fixture.
    g1.dispatch(1080,c1_0).unwrap();
    let ack0_pkt = build_raw_actions_packet(
        &DispatchedActionMessage {
            action_number: 2,
            update_number: 0,
            action_mask: 1,
            checksum: 0,
            action: valid_raw,
        },
        false,
        0,
        [0.0, 0.0],
    );
    if !host.receive(1, &ack0_pkt) {
        return 307;
    }
    let stale_ack_pkt = build_raw_actions_packet(
        &DispatchedActionMessage {
            action_number: 3,
            update_number: -1, // < prev ack 0
            action_mask: 1,
            checksum: 0,
            action: valid_raw,
        },
        false,
        0,
        [0.0, 0.0],
    );
    if host.receive(1, &stale_ack_pkt) || host.failed() {
        return 308;
    }

    // Valid ack-only packet (action_mask == 0) accepted when monotonic, rejected if stale.
    let (_, w1) = host.host_tick(make_command(0, 1, 0), 1001).unwrap();
    let ack_only_ok = build_raw_actions_packet(
        &DispatchedActionMessage {
            action_number: 2,
            update_number: 1,
            action_mask: 0,
            checksum: 0,
            action: [0u8; 116],
        },
        false,
        0,
        [0.0, 0.0],
    );
    if !host.receive(1, &ack_only_ok) {
        return 309;
    }
    let ack_only_stale = build_raw_actions_packet(
        &DispatchedActionMessage {
            action_number: 1, // < prev_seq 2
            update_number: 1,
            action_mask: 0,
            checksum: 0,
            action: [0u8; 116],
        },
        false,
        0,
        [0.0, 0.0],
    );
    if host.receive(1, &ack_only_stale) {
        return 310;
    }

    // 2. Malformed packets on host AND client must return false without setting failed().
    let oversize = vec![PACKET_KIND_ACTIONS; MAX_PAYLOAD_BYTES + 1];
    let mut bad_host_cases: Vec<Vec<u8>> = vec![
        vec![],
        vec![PACKET_KIND_ACTIONS],
        oversize.clone(),
        w0.clone(), // wrong packet kind (update sent to host)
        pkt1[..pkt1.len() - 1].to_vec(),
    ];
    {
        let mut trailing = pkt1.clone();
        trailing.push(0x00);
        bad_host_cases.push(trailing);
    }
    {
        let mut bad_flags = pkt1.clone();
        bad_flags[1] |= 0x04; // reserved bit
        bad_host_cases.push(bad_flags);
    }
    {
        let mut bad_delta = pkt1.clone();
        bad_delta[2] = i8::MIN as u8;
        bad_host_cases.push(bad_delta);
    }
    for bad_f in [f32::NAN, f32::INFINITY, 1.01f32, -1.01f32, -0.0f32] {
        let mut b = pkt1.clone();
        b[3..7].copy_from_slice(&bad_f.to_le_bytes());
        bad_host_cases.push(b);
    }
    {
        let mut flipped_mask = pkt1.clone();
        flipped_mask[1] = 0; // ext_present=0 while core has action_mask=1
        bad_host_cases.push(flipped_mask);
    }
    for bad in &bad_host_cases {
        if host.receive(1, bad) || host.failed() {
            return 311;
        }
    }

    // Client nonowner & malformed update checks.
    if g1.receive(1, &w0) || g1.receive(2, &w0) || g1.receive(99, &w0) || g1.failed() {
        return 312;
    }
    let mut bad_client_cases: Vec<Vec<u8>> = vec![
        vec![],
        vec![PACKET_KIND_UPDATE],
        vec![PACKET_KIND_UPDATE; MAX_PAYLOAD_BYTES + 1],
        pkt1.clone(), // wrong packet kind (actions sent to client)
        w0[..w0.len() - 1].to_vec(),
    ];
    {
        let mut trailing = w0.clone();
        trailing.push(0x00);
        bad_client_cases.push(trailing);
    }
    {
        let mut bad_ext_mask = w0.clone();
        bad_ext_mask[1] |= 1 << 7; // slot 7 >= humans(3)
        bad_client_cases.push(bad_ext_mask);
    }
    {
        let mut bad_slot_flag = w0.clone();
        let last = bad_slot_flag.len();
        bad_slot_flag[last - 14] |= 0x02; // reserved slot ext flag bit
        bad_client_cases.push(bad_slot_flag);
    }
    {
        let mut bad_slot_delta = w0.clone();
        let last = bad_slot_delta.len();
        bad_slot_delta[last - 13] = i8::MIN as u8;
        bad_client_cases.push(bad_slot_delta);
    }
    {
        let mut bad_slot_look = w0.clone();
        let last = bad_slot_look.len();
        bad_slot_look[last - 12..last - 8].copy_from_slice(&f32::NAN.to_le_bytes());
        bad_client_cases.push(bad_slot_look);
    }
    for bad in &bad_client_cases {
        if g1.receive(0, bad) || g1.failed() || g1.queued() != 0 {
            return 313;
        }
    }

    let mut g_det = g1.clone();
    let mut g_dup = g1.clone(); // Preserve the actions the host is acknowledging.
    // 3. Future/skipped update on client -> receive returns false AND failed() becomes true!
    if g1.receive(0, &w1) || !g1.failed() {
        return 314;
    }
    // Once failed, further receive / dispatch / client_tick fail closed.
    if g1.receive(0, &w0) || g1.dispatch(2000, c1_0).is_some() || g1.client_tick(1000).is_some() {
        return 315;
    }

    // 4. Stale/duplicate update on client -> receive returns false AND failed() becomes true!
    if !g_dup.receive(0, &w0) || g_dup.client_tick(1000).is_none() || g_dup.failed() {
        return 316;
    }
    if g_dup.receive(0, &w0) || !g_dup.failed() {
        return 317;
    }

    // 5. Determinism seed mismatch AND tampered verify_game_time on client_tick -> None + failed()!
    if !g_det.receive(0, &w0) || g_det.failed() {
        return 318;
    }
    if g_det.client_tick(1000 ^ 1).is_some() || !g_det.failed() {
        return 319;
    }
    if g_det.receive(0, &w1) || g_det.dispatch(2000, c1_0).is_some() {
        return 320;
    }
    {
        let mut g_time = Session::new(1, 2).unwrap();
        let bad_time_tick = AuthorityTick {
            update_number: 0,
            flags: 1,
            dispatched_peer_mask: 0,
            verify_game_time: 77, // client game_time is 0 -> determinism failure!
            verify_random: 42,
            player_valid_mask: 0,
            action_test_flags: 0,
            actions: [[0u8; 116]; MAX_HUMANS],
        };
        let core = encode_update(&bad_time_tick).unwrap();
        let mut bad_time_wire = Vec::with_capacity(4 + core.len());
        bad_time_wire.push(PACKET_KIND_UPDATE);
        bad_time_wire.push(0);
        bad_time_wire.extend_from_slice(&(core.len() as u16).to_le_bytes());
        bad_time_wire.extend_from_slice(&core);
        if !g_time.receive(0, &bad_time_wire) || g_time.failed() {
            return 324;
        }
        if g_time.client_tick(42).is_some() || !g_time.failed() {
            return 325;
        }
    }

    // 6. Queue overflow (> 128 queued updates) -> returns false AND failed() becomes true!
    let mut qhost = Session::new(0, 2).unwrap();
    let mut qguest = Session::new(1, 2).unwrap();
    for t in 0..MAX_QUEUED_UPDATES {
        let (_, wt) = qhost.host_tick(make_command(0, t as u32, 0), t as u32).unwrap();
        if !qguest.receive(0, &wt) || qguest.failed() {
            return 321;
        }
    }
    if qguest.queued() != MAX_QUEUED_UPDATES {
        return 322;
    }
    let (_, w_overflow) = qhost.host_tick(make_command(0, 999, 0), 999).unwrap();
    if qguest.receive(0, &w_overflow) || !qguest.failed() {
        return 323;
    }

    0
}

#[no_mangle]
pub extern "C" fn wasm_verify_players_2_to_8() -> i32 {
    run_players_2_to_8_roundtrips()
}

#[no_mangle]
pub extern "C" fn wasm_verify_high_hz_coalesced_held() -> i32 {
    run_high_hz_coalesced_delayed_held_suite()
}

#[no_mangle]
pub extern "C" fn wasm_verify_security_determinism() -> i32 {
    run_security_malformed_determinism_suite()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn players_2_to_8_roundtrips_match_bit_for_bit() {
        assert_eq!(run_players_2_to_8_roundtrips(), 0);
    }

    #[test]
    fn high_hz_coalesced_delayed_lost_held_roundtrips() {
        assert_eq!(run_high_hz_coalesced_delayed_held_suite(), 0);
    }

    #[test]
    fn security_malformed_nonowner_stale_future_and_determinism() {
        assert_eq!(run_security_malformed_determinism_suite(), 0);
    }
}
