//! Exercise the actual synchronous bitstreams. The trailing receipt is only
//! for reconciliation, never permission to advance a client simulation.
use h3_sim::{
    network_session::{Command, Session},
    physics::{BTN_FIRE_LEFT, BTN_FIRE_PRIMARY, BTN_JUMP, BTN_ZOOM},
};

#[test]
fn short_taps_survive_coalescing_once_and_receipts_follow_consumption() {
    for button in [BTN_FIRE_PRIMARY, BTN_JUMP, BTN_ZOOM] {
        let mut host = Session::new(0, 2).unwrap();
        let mut guest = Session::new(1, 2).unwrap();
        let mut tap = Command::default();
        tap.input.buttons = button;
        tap.input.switch_grenade = 1;
        let press = guest.dispatch(100, tap).unwrap();
        let release = guest.dispatch(140, Command::default()).unwrap();
        let last = guest.last_sent_action();
        assert!(last > 0);
        for p in [&press, &press, &release, &release] {
            assert!(host.receive(1, p));
        }
        let (accepted, packet) = host.host_tick(Command::default(), 123).unwrap();
        let applied = accepted[1].unwrap().input;
        assert!(applied.pressed(button));
        assert_eq!(applied.switch_grenade, 1);
        assert!(guest.receive(0, &packet));
        assert_eq!(guest.last_applied_action(), -1);
        let confirmed = guest.client_tick(123).unwrap()[1].unwrap().input;
        assert_eq!(confirmed.buttons, applied.buttons);
        assert_eq!(confirmed.switch_grenade, 1);
        assert_eq!(guest.last_applied_action(), last);
        let (accepted, packet) = host.host_tick(Command::default(), 456).unwrap();
        assert!(accepted[1].unwrap().input.released(button));
        assert!(guest.receive(0, &packet));
        let confirmed = guest.client_tick(456).unwrap()[1].unwrap().input;
        assert!(confirmed.released(button));
        assert_eq!(confirmed.switch_grenade, 0);
        assert_eq!(guest.last_applied_action(), last);
    }
}

#[test]
fn complete_click_is_a_single_press_even_if_the_sender_stops_reporting() {
    for clicks in [
        BTN_FIRE_PRIMARY,
        BTN_FIRE_LEFT,
        BTN_ZOOM,
        BTN_FIRE_PRIMARY | BTN_FIRE_LEFT,
    ] {
        let mut host = Session::new(0, 2).unwrap();
        let mut guest = Session::new(1, 2).unwrap();
        let mut cmd = Command::default();
        // Keep a second control held and include a wheel edge. Only the
        // completed mouse click should disappear from the next action.
        cmd.input.buttons = BTN_JUMP | clicks;
        cmd.input.switch_grenade = 1;
        cmd.input.move_fwd = 1.;
        let press = guest.dispatch_sample(40, cmd, true, clicks).unwrap();
        assert!(host.receive(1, &press));
        assert!(host.receive(1, &press));
        for tick in 0..8 {
            let (accepted, packet) = host.host_tick(Command::default(), tick).unwrap();
            let input = accepted[1].unwrap().input;
            assert_eq!(input.buttons, BTN_JUMP | if tick == 0 { clicks } else { 0 });
            assert_eq!(input.switch_grenade, i32::from(tick == 0));
            assert!(input.move_fwd > 0.99);
            assert!(guest.receive(0, &packet));
            let confirmed = guest.client_tick(tick).unwrap()[1].unwrap().input;
            assert_eq!(confirmed.buttons, input.buttons);
            assert_eq!(confirmed.switch_grenade, input.switch_grenade);
            if tick == 2 {
                // The same payload delivered again must not grant a new edge.
                assert!(host.receive(1, &press));
            }
        }
    }
}

#[test]
fn held_and_completed_trigger_cannot_coexist_in_a_remote_action() {
    let mut host = Session::new(0, 2).unwrap();
    let mut guest = Session::new(1, 2).unwrap();
    let mut cmd = Command::default();
    cmd.input.buttons = BTN_FIRE_PRIMARY;
    let held = guest.dispatch(10, cmd).unwrap();
    let pulse = guest.dispatch_sample(44, cmd, true, BTN_FIRE_PRIMARY).unwrap();
    let mut invalid = held.clone();
    invalid[1] = pulse[1];
    assert!(!host.receive(1, &invalid));
    assert!(host.receive(1, &held));
    for tick in 0..5 {
        let (accepted, _) = host.host_tick(Command::default(), tick).unwrap();
        assert!(accepted[1].unwrap().input.held(BTN_FIRE_PRIMARY));
    }
}

#[test]
fn no_unearned_or_regressing_receipts() {
    for future in [false, true] {
        let mut host = Session::new(0, 2).unwrap();
        let mut guest = Session::new(1, 2).unwrap();
        for i in 0..3 {
            let packet = guest.dispatch(100 + i * 40, Command::default()).unwrap();
            assert!(host.receive(1, &packet));
            let (_, mut update) = host.host_tick(Command::default(), i).unwrap();
            if i == 2 {
                let forged = if future {
                    guest.last_sent_action() + 1
                } else {
                    guest.last_applied_action() - 1
                };
                let offset = update.len() - 4;
                update[offset..].copy_from_slice(&forged.to_le_bytes());
                assert!(
                    !guest.receive(0, &update)
                        || (guest.client_tick(i).is_none() && guest.failed())
                );
            } else {
                assert!(guest.receive(0, &update));
                guest.client_tick(i).unwrap();
            }
        }
    }
}

#[test]
fn pc_dispatch_only_shortens_the_interval_on_edges() {
    let mut guest = Session::new(1, 2).unwrap();
    let base = Command::default();
    assert!(guest.dispatch_interactive(0, base, false).is_some());
    assert!(guest.dispatch_interactive(7, base, false).is_none());
    let tap = Command {
        input: h3_sim::physics::PlayerInput {
            buttons: BTN_FIRE_PRIMARY,
            ..base.input
        },
        ..base
    };
    assert!(guest.dispatch_interactive(8, tap, true).is_some());
    assert!(guest.dispatch_interactive(9, base, true).is_none());
    assert!(guest.dispatch_interactive(12, base, true).is_some());
    assert!(guest.dispatch_interactive(23, base, false).is_none());
    assert!(guest.dispatch_interactive(45, base, false).is_some());
}

#[test]
fn the_slowest_peers_remaining_window_bounds_every_view() {
    // One guest's upstream path has stalled. Both guests can still hear the
    // host. Neither can keep simulating an entire window past the final tick.
    let mut host = Session::new(0, 3).unwrap();
    let mut guests = [Session::new(1, 3).unwrap(), Session::new(2, 3).unwrap()];
    let cmd = Command::default();
    for guest in &mut guests {
        assert!(host.receive(guest.local(), &guest.dispatch(0, cmd).unwrap()));
    }
    let (_, first) = host.host_tick(cmd, 0).unwrap();
    for guest in &mut guests {
        let mut invalid = first.clone();
        invalid[3] |= 0xfe;
        assert!(!guest.receive(0, &invalid));
        assert_eq!(guest.queued(), 0);
        assert!(guest.receive(0, &first));
        guest.client_tick(0).unwrap();
        assert!(host.receive(guest.local(), &guest.dispatch(40, cmd).unwrap()));
    }
    let window = host.available();
    assert!(window > 0);
    for tick in 1..=window as u32 {
        let (_, packet) = host.host_tick(cmd, tick).unwrap();
        let remaining = host.available() as usize;
        assert_eq!(remaining, window as usize - tick as usize);
        for guest in &mut guests {
            assert!(guest.receive(0, &packet));
            assert_eq!(guest.prediction_steps(), remaining + 1);
            guest.client_tick(tick).unwrap();
            assert_eq!(guest.prediction_steps(), remaining);
        }
        assert!(host.receive(1, &guests[0].dispatch(40 + tick * 40, cmd).unwrap()));
    }
    assert_eq!(host.available(), 0);
    assert!(host.receive(2, &guests[1].dispatch(40 + window as u32 * 40, cmd).unwrap()));
    let (_, packet) = host.host_tick(cmd, 321).unwrap();
    for guest in &mut guests {
        assert!(guest.receive(0, &packet));
        guest.client_tick(321).unwrap();
        assert_eq!(guest.prediction_steps(), host.available() as usize);
        assert!(guest.prediction_steps() > 0);
    }
}
