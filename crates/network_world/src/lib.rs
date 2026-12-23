#[path = "../../../crates/h3-sim/src/network_world.rs"]
pub mod network_world;

use network_world::{
    clear_player_action, is_player_action_valid, ApplyTickError, AuthorityTick, NetworkConfigError,
    NetworkWorld, PlayerActionBytes, MAX_HUMANS, PLAYER_ACTION_SIZE,
};

pub fn make_valid_action(
    yaw: f32,
    pitch: f32,
    move_x: f32,
    move_y: f32,
    primary: f32,
    action_flags: u16,
) -> PlayerActionBytes {
    let mut a = clear_player_action();
    // Exact player_action offsets (verified by static_assert in network_world.cpp.in):
    // 0x00: unit_valid (i32 = 1), 0x04: unit_flags (u8 = 0), 0x08: flags (u32),
    // 0x0c: facing.yaw (f32), 0x10: facing.pitch (f32), 0x14: move.x (f32), 0x18: move.y (f32),
    // 0x2c: primary (f32), 0x30: secondary (f32), 0x34: action_flags (u16).
    a[0x00..0x04].copy_from_slice(&1i32.to_le_bytes());
    a[0x04] = 0u8;
    a[0x0c..0x10].copy_from_slice(&yaw.to_le_bytes());
    a[0x10..0x14].copy_from_slice(&pitch.to_le_bytes());
    a[0x14..0x18].copy_from_slice(&move_x.to_le_bytes());
    a[0x18..0x1c].copy_from_slice(&move_y.to_le_bytes());
    a[0x2c..0x30].copy_from_slice(&primary.to_le_bytes());
    a[0x34..0x36].copy_from_slice(&(action_flags & 0x3fff).to_le_bytes());
    a
}

fn run_end_to_end_suite() -> i32 {
    // 1. Default cleared action is valid and matches Halo 3 defaults.
    let cleared = clear_player_action();
    if cleared.len() != PLAYER_ACTION_SIZE || !is_player_action_valid(&cleared) {
        return 101;
    }
    if cleared[0x04] != 255 {
        return 102;
    }

    // 2. Malformed player_action rejection checks.
    let base = make_valid_action(1.25, -0.25, 0.5, -0.5, 0.75, 0x0003);
    if !is_player_action_valid(&base) {
        return 103;
    }
    {
        let mut bad = base;
        bad[0x0c..0x10].copy_from_slice(&f32::NAN.to_le_bytes());
        if is_player_action_valid(&bad) {
            return 104;
        }
    }
    {
        let mut bad = base;
        bad[0x14..0x18].copy_from_slice(&1.5f32.to_le_bytes());
        if is_player_action_valid(&bad) {
            return 105;
        }
    }
    {
        let mut bad = base;
        bad[0x2c..0x30].copy_from_slice(&(-0.1f32).to_le_bytes());
        if is_player_action_valid(&bad) {
            return 106;
        }
    }
    {
        let mut bad = base;
        bad[0x34..0x36].copy_from_slice(&0x8000u16.to_le_bytes());
        if is_player_action_valid(&bad) {
            return 107;
        }
    }
    {
        let mut bad = base;
        // weapons.weapon_indices[0] = 1, [1] = 1 (duplicate non-NONE -> invalid)
        bad[0x38] = 1;
        bad[0x39] = 1;
        if is_player_action_valid(&bad) {
            return 108;
        }
    }
    {
        let mut bad = base;
        // aim_assist.primary_autoaim_level > 0 with target_object_index == -1 -> invalid
        bad[0x58..0x5c].copy_from_slice(&0.5f32.to_le_bytes());
        if is_player_action_valid(&bad) {
            return 109;
        }
    }

    // 3. 8-human full match: host (peer 0) + 7 clients (peers 1..7), lockstep over 65 ticks.
    let Ok(mut host) = NetworkWorld::new(0, MAX_HUMANS) else {
        return 200;
    };
    let mut clients: Vec<NetworkWorld> = (1..MAX_HUMANS)
        .map(|p| NetworkWorld::new(p, MAX_HUMANS).unwrap())
        .collect();

    if !host.is_host() || host.is_client() || host.human_count() != MAX_HUMANS {
        return 201;
    }

    // Tick 0: every client dispatches action 0 with ack = -1.
    for (idx, client) in clients.iter_mut().enumerate() {
        let peer = idx + 1;
        let act = make_valid_action(peer as f32 * 0.2, 0.0, 0.5, 0.0, 0.0, peer as u16);
        let Some(msg) = client.submit_local_input(100, &act, 0x10 + peer as u32) else {
            return 202;
        };
        if msg.action_number != 0 || msg.update_number != -1 || msg.action_mask != 1 {
            return 203;
        }
        // Within 33ms for same update_number, second dispatch must be throttled.
        if client.submit_local_input(110, &act, 0).is_some() {
            return 204;
        }
        // Host accepts valid remote input.
        if !host.accept_remote_input_with_checksum(
            peer,
            msg.action_number,
            msg.update_number,
            &msg.action,
            msg.checksum,
        ) {
            return 205;
        }
    }

    // Host rejects future ack (>= next_update_number == 0), negative seq, invalid slot, malformed action.
    if host.accept_remote_input(1, 1, 0, &base) {
        return 206;
    }
    if host.accept_remote_input(1, -1, -1, &base) {
        return 207;
    }
    if host.accept_remote_input(0, 0, -1, &base) || host.accept_remote_input(8, 0, -1, &base) {
        return 208;
    }
    let mut nan_act = base;
    nan_act[0x10..0x14].copy_from_slice(&f32::INFINITY.to_le_bytes());
    if host.accept_remote_input(1, 1, -1, &nan_act) {
        return 209;
    }

    let host_act = make_valid_action(0.5, 0.1, 1.0, 0.0, 1.0, 0x0001);
    let Some(tick0) = host.generate_tick_actions(Some(&host_act), 0xCAFE_BABE) else {
        return 210;
    };
    if tick0.update_number != 0 || tick0.player_valid_mask != 0xFF || tick0.dispatched_peer_mask != 0xFE {
        return 211;
    }
    if tick0.action_for(0) != Some(&host_act) {
        return 212;
    }

    // All 7 clients apply tick 0 with matching seed.
    for client in clients.iter_mut() {
        let Ok(applied) = client.apply_authority_tick(&tick0, 0xCAFE_BABE) else {
            return 213;
        };
        if applied.update_number != 0
            || applied.ack_update_number != 0
            || applied.player_valid_mask != 0xFF
            || applied.determinism_failure
            || client.is_out_of_sync()
        {
            return 214;
        }
    }

    // 4. Stale / duplicate / input-hold (60 ticks = 2.0s) verification.
    // Peer 1 sends seq 1, ack 0 at tick 1. Then goes silent while host advances through tick 61.
    let p1_act1 = make_valid_action(2.0, -0.1, -0.5, 0.5, 0.25, 0x0004);
    if !host.accept_remote_input(1, 1, 0, &p1_act1) {
        return 301;
    }
    // Strictly stale sequence (0 < 1) must be rejected.
    if host.accept_remote_input(1, 0, 0, &base) {
        return 302;
    }
    // Strictly stale ack (-1 < 0) must be rejected.
    if host.accept_remote_input(1, 2, -1, &base) {
        return 303;
    }
    // Original Halo 3 duplicate sequence (seq == 1, ack == 0) is accepted (`>=`).
    if !host.accept_remote_input(1, 1, 0, &p1_act1) {
        return 304;
    }

    // Advance ticks 1..=60 (peer 1 last_time = 1; held for 1..=60 -> elapsed 0..=59 < 60 ticks).
    for t in 1..=60 {
        let Some(tick) = host.generate_tick_actions(Some(&host_act), t as u32) else {
            return 305;
        };
        if !tick.has_valid_action(1) || tick.action_for(1) != Some(&p1_act1) {
            return 306;
        }
        // Peer 2 had last_time = 0: valid for t <= 59, expired at t == 60!
        let p2_expected = t < 60;
        if tick.has_valid_action(2) != p2_expected {
            return 307;
        }
    }
    // At tick 61: peer 1 elapsed = 61 - 1 = 60 ticks = 2.0s -> expired!
    let Some(tick61) = host.generate_tick_actions(Some(&host_act), 61) else {
        return 308;
    };
    if tick61.has_valid_action(1) || !tick61.has_valid_action(0) {
        return 309;
    }

    // 5. Client out-of-order & determinism failure checks.
    let mut bad_client = NetworkWorld::new(1, 2).unwrap();
    let mut bad_host = NetworkWorld::new(0, 2).unwrap();
    let t0 = bad_host.generate_tick_actions(Some(&host_act), 111).unwrap();
    let t1 = bad_host.generate_tick_actions(Some(&host_act), 222).unwrap();
    // Skipping t0 and feeding t1 triggers OutOfOrder + out_of_sync!
    if bad_client.apply_authority_tick(&t1, 222)
        != Err(ApplyTickError::OutOfOrder {
            expected: 0,
            received: 1,
        })
    {
        return 401;
    }
    if !bad_client.is_out_of_sync() {
        return 402;
    }
    // Reset clears out_of_sync cleanly; wrong random seed triggers determinism_failure!
    bad_client.reset_match();
    if bad_client.is_out_of_sync() || bad_client.next_update_number() != 0 {
        return 403;
    }
    let Ok(applied_det) = bad_client.apply_authority_tick(&t0, 999) else {
        return 404;
    };
    if !applied_det.determinism_failure || !bad_client.is_determinism_failure() {
        return 405;
    }

    // 6. Malformed AuthorityTick rejected cleanly without corrupting client state.
    let mut safe_client = NetworkWorld::new(1, 2).unwrap();
    let mut malformed = AuthorityTick {
        update_number: 0,
        flags: 1,
        dispatched_peer_mask: 0x02,
        verify_game_time: 0,
        verify_random: 111,
        player_valid_mask: 0x01,
        action_test_flags: 0,
        actions: [clear_player_action(); MAX_HUMANS],
    };
    malformed.actions[0] = nan_act;
    if safe_client.apply_authority_tick(&malformed, 111) != Err(ApplyTickError::MalformedUpdate) {
        return 406;
    }
    if safe_client.is_out_of_sync() || safe_client.next_update_number() != 0 {
        return 407;
    }

    // 7. Invalid config rejection.
    if NetworkWorld::new(0, 0).err() != Some(NetworkConfigError::InvalidHumanCount(0)) {
        return 408;
    }
    if NetworkWorld::new(0, 9).err() != Some(NetworkConfigError::InvalidHumanCount(9)) {
        return 409;
    }
    if NetworkWorld::new(2, 2).err()
        != Some(NetworkConfigError::InvalidLocalPeer {
            local_peer: 2,
            human_count: 2,
        })
    {
        return 410;
    }

    0
}

#[no_mangle]
pub extern "C" fn wasm_verify_network_world() -> i32 {
    run_end_to_end_suite()
}

fn run_edge_case_suite() -> i32 {
    // 1. Solo 1-human host (bots run in Simulation, 0 remote peer views).
    let mut solo = NetworkWorld::default();
    if !solo.is_host() || solo.human_count() != 1 || solo.local_peer() != 0 {
        return 501;
    }
    let act = make_valid_action(0.4, -0.1, 0.25, 0.75, 0.5, 0x0002);
    // Split host path: submit_local_input then generate_tick_actions(None, seed).
    if solo.submit_local_input(0, &act, 0x55).is_some() {
        return 502;
    }
    let Some(t0) = solo.generate_tick_actions(None, 777) else {
        return 503;
    };
    if t0.update_number != 0
        || t0.player_valid_mask != 0x01
        || t0.dispatched_peer_mask != 0x00
        || t0.action_test_flags != 0x55
        || t0.action_for(0) != Some(&act)
    {
        return 504;
    }

    // 2. Duplicate AuthorityTick rejected as OutOfOrder + out_of_sync.
    let mut host = NetworkWorld::new(0, 2).unwrap();
    let mut client = NetworkWorld::new(1, 2).unwrap();
    let tick0 = host.generate_tick_actions(Some(&act), 10).unwrap();
    if client.apply_authority_tick(&tick0, 10).is_err() {
        return 505;
    }
    if client.apply_authority_tick(&tick0, 10)
        != Err(ApplyTickError::OutOfOrder {
            expected: 1,
            received: 0,
        })
    {
        return 506;
    }
    if !client.is_out_of_sync() {
        return 507;
    }

    // 3. Queue-full boundary (128 ticks accepted, 129th returns QueueFull).
    host.reset_match();
    client.reset_match();
    for i in 0..network_world::MAX_QUEUED_UPDATES {
        let t = host.generate_tick_actions(Some(&act), i as u32).unwrap();
        if client.enqueue_authority_tick(&t).is_err() {
            return 508;
        }
    }
    let overflow = host.generate_tick_actions(Some(&act), 999).unwrap();
    if client.enqueue_authority_tick(&overflow) != Err(ApplyTickError::QueueFull) {
        return 509;
    }
    if client.queued_update_count() != network_world::MAX_QUEUED_UPDATES {
        return 510;
    }

    // 4. u32::MAX wraparound in client dispatch_synchronous_actions timestamp.
    let mut wrap_client = NetworkWorld::new(1, 2).unwrap();
    let Some(m0) = wrap_client.submit_local_input(u32::MAX - 10, &act, 0) else {
        return 511;
    };
    if m0.action_number != 0 {
        return 512;
    }
    // 20ms later across wraparound (< 33ms): throttled.
    if wrap_client.submit_local_input(9, &act, 0).is_some() {
        return 513;
    }
    // 35ms later across wraparound (>= 33ms): dispatched!
    let Some(m1) = wrap_client.submit_local_input(24, &act, 0) else {
        return 514;
    };
    if m1.action_number != 1 {
        return 515;
    }

    // 5. Malformed host local action does not corrupt held valid action.
    let mut safe_host = NetworkWorld::new(0, 2).unwrap();
    let _ = safe_host.generate_tick_actions(Some(&act), 1).unwrap();
    let mut nan_act = act;
    nan_act[0x0c..0x10].copy_from_slice(&f32::NAN.to_le_bytes());
    let Some(t1) = safe_host.generate_tick_actions(Some(&nan_act), 2) else {
        return 516;
    };
    if t1.action_for(0) != Some(&act) {
        return 517;
    }

    0
}

#[no_mangle]
pub extern "C" fn wasm_verify_edge_cases() -> i32 {
    run_edge_case_suite()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn full_synchronous_suite_passes() {
        assert_eq!(run_end_to_end_suite(), 0);
        assert_eq!(run_edge_case_suite(), 0);
    }

    #[test]
    fn malformed_action_exhaustive_fields() {
        let valid = make_valid_action(0.0, 0.0, 0.0, 0.0, 0.0, 0);
        assert!(is_player_action_valid(&valid));

        // unit_valid out of [0, 2)
        for bad_uv in [-1i32, 2, 99] {
            let mut a = valid;
            a[0x00..0x04].copy_from_slice(&bad_uv.to_le_bytes());
            assert!(!is_player_action_valid(&a), "unit_valid={bad_uv}");
        }
        // unit_valid == 0 requires unit_flags == 255
        {
            let mut a = valid;
            a[0x00..0x04].copy_from_slice(&0i32.to_le_bytes());
            a[0x04] = 0;
            assert!(!is_player_action_valid(&a));
            a[0x04] = 255;
            assert!(is_player_action_valid(&a));
        }
        // unit_valid == 1 requires unit_flags < 16
        {
            let mut a = valid;
            a[0x04] = 16;
            assert!(!is_player_action_valid(&a));
            a[0x04] = 15;
            assert!(is_player_action_valid(&a));
        }
        // NaN / Inf in yaw, pitch, primary, secondary, move.x, move.y
        for offset in [0x0cusize, 0x10, 0x14, 0x18, 0x2c, 0x30] {
            for f in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                let mut a = valid;
                a[offset..offset + 4].copy_from_slice(&f.to_le_bytes());
                assert!(!is_player_action_valid(&a), "offset={offset:#x} val={f}");
            }
        }
        // move out of [-1, 1]
        for offset in [0x14usize, 0x18] {
            for f in [-1.001f32, 1.001] {
                let mut a = valid;
                a[offset..offset + 4].copy_from_slice(&f.to_le_bytes());
                assert!(!is_player_action_valid(&a));
            }
        }
        // primary out of [0, 1]
        for f in [-0.01f32, 1.01] {
            let mut a = valid;
            a[0x2c..0x30].copy_from_slice(&f.to_le_bytes());
            assert!(!is_player_action_valid(&a));
        }
        // weapon indices out of range or duplicate
        {
            let mut a = valid;
            a[0x38] = 4u8;
            assert!(!is_player_action_valid(&a));
            a[0x38] = 0u8;
            a[0x39] = 4u8;
            assert!(!is_player_action_valid(&a));
            a[0x39] = 0u8;
            assert!(!is_player_action_valid(&a));
            a[0x39] = 1u8;
            assert!(is_player_action_valid(&a));
        }
        // grenade & zoom out of [-1, 3]
        for offset in [0x3ausize, 0x3c] {
            let mut a = valid;
            a[offset..offset + 2].copy_from_slice(&4i16.to_le_bytes());
            assert!(!is_player_action_valid(&a));
            a[offset..offset + 2].copy_from_slice(&(-2i16).to_le_bytes());
            assert!(!is_player_action_valid(&a));
        }
        // action_flags bits above 0x3fff
        {
            let mut a = valid;
            a[0x34..0x36].copy_from_slice(&0x4000u16.to_le_bytes());
            assert!(!is_player_action_valid(&a));
        }
        // action_context.interaction invalid type (>= 11) or nonzero type with object_index == -1
        {
            let mut a = valid;
            a[0x40..0x42].copy_from_slice(&11u16.to_le_bytes());
            assert!(!is_player_action_valid(&a));
            a[0x40..0x42].copy_from_slice(&1u16.to_le_bytes());
            a[0x44..0x48].copy_from_slice(&(-1i32).to_le_bytes());
            assert!(!is_player_action_valid(&a));
            a[0x44..0x48].copy_from_slice(&42i32.to_le_bytes());
            assert!(is_player_action_valid(&a));
        }
        // aim_assist flags bit 0 with positive autoaim level
        {
            let mut a = valid;
            a[0x50..0x54].copy_from_slice(&7i32.to_le_bytes()); // target_object_index
            a[0x58..0x5c].copy_from_slice(&0.5f32.to_le_bytes()); // primary_autoaim_level
            a[0x6c..0x70].copy_from_slice(&1u32.to_le_bytes()); // flags bit 0
            assert!(!is_player_action_valid(&a));
        }
    }

    #[test]
    fn malformed_authority_tick_headers_rejected() {
        let mut client = NetworkWorld::new(1, 3).unwrap();
        let good = AuthorityTick {
            update_number: 0,
            flags: 1,
            dispatched_peer_mask: 0x06,
            verify_game_time: 0,
            verify_random: 42,
            player_valid_mask: 0,
            action_test_flags: 0,
            actions: [clear_player_action(); MAX_HUMANS],
        };

        // Negative update_number
        let mut t = good;
        t.update_number = -1;
        assert_eq!(
            client.apply_authority_tick(&t, 42),
            Err(ApplyTickError::MalformedUpdate)
        );
        // Negative verify_game_time
        let mut t = good;
        t.verify_game_time = -5;
        assert_eq!(
            client.apply_authority_tick(&t, 42),
            Err(ApplyTickError::MalformedUpdate)
        );
        // Invalid version flags bits (simulation_encoding_version_valid rejects bits above 0xf)
        let mut t = good;
        t.flags = 0x10;
        assert_eq!(
            client.apply_authority_tick(&t, 42),
            Err(ApplyTickError::MalformedUpdate)
        );
        // Player mask bit outside human_count (3 -> bits 0..3 only)
        let mut t = good;
        t.player_valid_mask = 1 << 3;
        assert_eq!(
            client.apply_authority_tick(&t, 42),
            Err(ApplyTickError::MalformedUpdate)
        );
        // Host cannot apply_authority_tick
        let mut host = NetworkWorld::new(0, 3).unwrap();
        assert_eq!(
            host.apply_authority_tick(&good, 42),
            Err(ApplyTickError::NotClient)
        );
        // Client cannot generate_tick_actions
        assert!(client.generate_tick_actions(None, 42).is_none());
        // Client still completely clean after all rejections
        assert!(!client.is_out_of_sync());
        assert_eq!(client.next_update_number(), 0);
    }

    #[test]
    fn buffered_queue_and_lag_window_pacing() {
        let mut host = NetworkWorld::new(0, 3).unwrap();
        let mut c1 = NetworkWorld::new(1, 3).unwrap();
        let c2 = NetworkWorld::new(2, 3).unwrap();

        let act = make_valid_action(0.25, 0.0, 0.5, 0.5, 0.0, 0);
        // Peer 1 sends initial input (ack = -1), Peer 2 disconnects/inactive
        assert!(host.set_peer_active(2, false));
        let msg = c1.submit_local_input(0, &act, 0).unwrap();
        assert!(host.accept_remote_input(1, msg.action_number, msg.update_number, &msg.action));

        let mut ticks = Vec::new();
        let tick0 = host.generate_tick_actions(Some(&act), 0).unwrap();
        assert_eq!(tick0.dispatched_peer_mask, 0x02);
        // Before any client ack >= 0 (m_synchronous_update_number == -1), Halo 3 reports 0 unacked.
        assert_eq!(host.max_unacknowledged_updates(), 0);
        ticks.push(tick0);

        // Peer 1 applies tick 0 and sends its next input with ack = 0.
        let applied0 = c1.apply_authority_tick(&tick0, 0).unwrap();
        assert_eq!(applied0.ack_update_number, 0);
        let msg1 = c1.submit_local_input(40, &act, 0).unwrap();
        assert_eq!(msg1.update_number, 0);
        assert!(host.accept_remote_input(1, msg1.action_number, msg1.update_number, &msg1.action));

        for i in 1..20u32 {
            let tick = host.generate_tick_actions(Some(&act), i).unwrap();
            // Only active peer 1 is in dispatched_peer_mask (bit 1 = 0x02), peer 2 excluded.
            assert_eq!(tick.dispatched_peer_mask, 0x02);
            ticks.push(tick);
        }

        // Peer 1 has ack = 0 while host next_update_number = 20 -> behind = 20 - 0 - 1 = 19.
        assert_eq!(host.max_unacknowledged_updates(), 19);
        assert_eq!(host.available_updates(), 32 - 19);

        // Lag state machine transitions: 0 -> 1 (>16 unacked), after >1000ms -> 2 (paused, 0 updates).
        assert_eq!(host.update_lag_window(1000), 32);
        assert_eq!(host.update_lag_window(2001), 19);
        assert_eq!(host.update_lag_window(2050), 0);

        // Enqueue ticks 1..6 on client 1 before applying them in FIFO order.
        for t in &ticks[1..6] {
            c1.enqueue_authority_tick(t).unwrap();
        }
        assert_eq!(c1.queued_update_count(), 5);
        assert_eq!(c1.available_updates(), 5);
        for i in 1..6u32 {
            let applied = c1.apply_queued_authority_tick(i).unwrap();
            assert_eq!(applied.update_number, i as i32);
            assert!(!applied.determinism_failure);
        }
        assert_eq!(c1.queued_update_count(), 0);
        assert_eq!(c1.client_ack_update_number(), 5);

        // Standalone ack updates host's view ack cleanly and reduces unacked count.
        assert!(host.accept_remote_ack(1, 19));
        assert_eq!(host.max_unacknowledged_updates(), 0);
        // Lag state machine recovers from state 2 -> 3 (16 updates), transitions 3 -> 0 at +1000ms,
        // and returns 32 updates on the subsequent case-0 tick.
        assert_eq!(host.update_lag_window(2100), 16);
        assert_eq!(host.update_lag_window(2200), 16);
        assert_eq!(host.update_lag_window(3200), 16);
        assert_eq!(host.update_lag_window(3233), 32);
        assert_eq!(c2.available_updates(), 0);
    }

    #[test]
    fn client_fast_sim_and_instance_isolation() {
        let mut c1 = NetworkWorld::new(1, 4).unwrap();
        let mut c2 = NetworkWorld::new(2, 4).unwrap();
        c2.set_fast_sim(true);
        let act = make_valid_action(1.0, 0.0, 1.0, 0.0, 0.0, 0);

        // Both clients dispatch at t=1000ms without interfering with each other.
        assert_eq!(c1.submit_local_input(1000, &act, 0).unwrap().action_number, 0);
        assert_eq!(c2.submit_local_input(1000, &act, 0).unwrap().action_number, 0);

        // At t=1004ms: normal client (33ms) is still throttled; fast_sim client (3ms) dispatches!
        assert!(c1.submit_local_input(1004, &act, 0).is_none());
        assert_eq!(c2.submit_local_input(1004, &act, 0).unwrap().action_number, 1);

        // At t=1033ms: normal client dispatches!
        assert_eq!(c1.submit_local_input(1033, &act, 0).unwrap().action_number, 1);
    }

    #[test]
    fn parallel_threads_have_no_shared_state() {
        let handles: Vec<_> = (0..8)
            .map(|_| thread::spawn(|| assert_eq!(run_end_to_end_suite(), 0)))
            .collect();
        for h in handles {
            h.join().expect("worker thread panicked");
        }
    }
}
