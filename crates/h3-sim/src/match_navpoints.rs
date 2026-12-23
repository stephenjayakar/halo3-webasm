//! Per-local-view CHUD state. Waypoints are presentation only and never enter
//! the host's membership, event or simulation checksum.
use crate::{game::Simulation, math::Vec3, objectives::Frame};
use std::cell::UnsafeCell;

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct ViewPlayer {
    head: Vec3,
    vehicle: i32,
    waypoint: i32,
    camo: f32,
    change_tick: i32,
    activity: i32,
    tag: [u16; 4],
}

#[repr(C)]
struct View {
    viewer: i32,
    tick: i32,
    target: i32,
    playing: i32,
    position: Vec3,
    forward: Vec3,
    scalars: [f32; 3],
    players: [ViewPlayer; 16],
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Output {
    id: i32,
    arrow: i32,
    icon: i32,
    arrow_color: i32,
    text_color: i32,
    show_arrow: i32,
    alpha: f32,
    scale: f32,
    distance_m: f32,
    distance_progress: f32,
    selected_progress: f32,
    point: Vec3,
    label: [u16; 4],
}

#[repr(C, align(16))]
struct Manager([u8; 2048]);
const _: () = {
    assert!(std::mem::size_of::<ViewPlayer>() == 40);
    assert!(std::mem::size_of::<View>() == 692);
    assert!(std::mem::size_of::<Output>() == 64);
};

unsafe extern "C" {
    fn h3_nav_update(frame: *const Frame, view: *const View, manager: *mut Manager, reset: i32,
                     out: *mut Output) -> i32;
    fn h3_nav_project(buf: *mut f32, count: i32);
}

pub(crate) struct Waypoints {
    state: Box<Manager>,
    round: Option<i32>,
    rows: [Output; 20],
    count: usize,
}
impl Default for Waypoints {
    fn default() -> Self {
        Self { state: Box::new(Manager([0;2048])), round: None, rows: [Output::default();20], count: 0 }
    }
}
impl Waypoints {
    pub fn update(&mut self, sim: &Simulation, f: &Frame, playing: bool) {
        self.count = 0;
        let Some(me) = sim.units.get(sim.local) else {return};
        let position = me.body.eye_pos(&sim.sandbox.biped);
        let forward = me.body.forward_dir();
        let mut view = View {
            viewer: sim.local as i32, tick: sim.sim_tick as i32, playing: playing.into(),
            target: sim.view_player_target(position, forward), position, forward,
            scalars: sim.sandbox.match_events.nav,
            players: [ViewPlayer::default();16],
        };
        for (dest, u) in view.players.iter_mut().zip(&sim.units) {
            dest.head = u.body.eye_pos(&sim.sandbox.biped);
            dest.vehicle = u.ride.map_or(-1, |r| r.handle as i32);
            dest.waypoint = u.vit.resolved.map_or(0, |t| t.waypoint.into());
            dest.camo = u.vit.camo.strength;
            dest.change_tick = if u.alive {-1} else {u.vit.last_damage_tick as i32};
        }
        let reset = self.round.replace(f.round) != Some(f.round);
        // The manager persists exactly one player's 20 tracked markers.
        self.count = unsafe {
            h3_nav_update(f, &view, self.state.as_mut(), reset.into(), self.rows.as_mut_ptr())
        }.clamp(0,20) as usize;
    }

    pub fn hud(&self) -> serde_json::Value {
        use serde_json::json;
        serde_json::Value::Array(self.rows[..self.count].iter().map(|p| {
            let n=p.label.iter().position(|&u|u==0).unwrap_or(p.label.len());
            json!({
                "id": p.id, "arrow":p.arrow, "icon":p.icon,
                "color":p.arrow_color, "text_color":p.text_color, "show":p.show_arrow!=0,
                "alpha":p.alpha, "scale":p.scale, "distance":p.distance_m,
                "progress":p.distance_progress,"selected":p.selected_progress,
                "point":[p.point.x,p.point.y,p.point.z],"label":String::from_utf16_lossy(&p.label[..n]),
            })
        }).collect())
    }
}

// View matrix, eye, near plane, screen and projection scales, then 20
// {world[3], previous turn, show arrow, screen[2], offscreen} in/out rows.
thread_local! {
    static SCRATCH: UnsafeCell<[f32; 24 + 20*8]> = const { UnsafeCell::new([0.;24+20*8]) };
}

#[no_mangle]
pub extern "C" fn sim_nav_scratch() -> *mut f32 {
    SCRATCH.with(|s| s.get().cast())
}

#[no_mangle]
pub extern "C" fn sim_nav_project(count: i32) {
    if (0..=20).contains(&count) {
        unsafe { h3_nav_project(sim_nav_scratch(), count); }
    }
}
