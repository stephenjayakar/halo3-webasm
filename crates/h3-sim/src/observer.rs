//! Multiplayer observer. The game supplies a root node and object handles.
//! The WebAssembly host can supply a skinned, simulated pelvis after a death.
use crate::{
    bvh::CollisionMesh,
    clock::DT,
    damage::wrap_angle,
    game::Unit,
    math::{yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput,BTN_BOOST,BTN_JUMP,BTN_CROUCH},
    source,
};
use serde::Deserialize;

#[repr(C)]
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct CameraGlobals {
    #[serde(rename = "transition time")]
    transition: f32,
    #[serde(rename = "falling death transition time")]
    falling_transition: f32,
    #[serde(rename = "initial distance")]
    initial_distance: f32,
    #[serde(rename = "final distance")]
    final_distance: f32,
    #[serde(rename = "dead cam z offset")]
    height: f32,
    #[serde(rename = "dead cam maximum elevation")]
    max_pitch_down: f32,
    #[serde(rename = "dead cam movement delay")]
    min_transition: f32,
    #[serde(rename = "time")]
    idle_time: f32,
    #[serde(rename = "dead camera minimum falling velocity")]
    idle_speed: f32,
    #[serde(rename = "forward scale")]
    forward_scale:f32,
    #[serde(rename = "side scale")]
    side_scale:f32,
    #[serde(rename = "up scale")]
    up_scale:f32,
    #[serde(rename = "maximum boost speed")]
    boost_scale:f32,
    #[serde(rename = "minimum distance")]
    orbit_min_distance:f32,
    #[serde(rename = "maximum distance")]
    orbit_max_distance:f32,
    #[serde(rename = "orbit cam movement delay")]
    orbit_delay:f32,
    #[serde(rename = "orbit cam z offset")]
    orbit_height:f32,
    #[serde(rename = "orbit cam minimum elevation")]
    orbit_max_pitch:f32,
    #[serde(rename = "orbit cam maximum elevation")]
    orbit_min_pitch:f32,
}

#[repr(C)]
#[derive(Default,Clone,Copy,Debug)]
struct OrbitState {
    angles:[f32;2],
    distance:f32,
    command_distance:f32,
    active:u32,
}

#[repr(C)]
struct OrbitInput {
    root:Vec3,
    velocity:Vec3,
    mouse:[f32;2],
    forward:f32,
    right:f32,
    seconds:f32,
    radius:f32,
    ticks:i32,
    tick_rate:i32,
    boost:u32,
    up:u32,
    down:u32,
    falling:u32,
    airborne:u32,
}
const _: ()=assert!(std::mem::size_of::<CameraGlobals>()==76);
const _: ()=assert!(std::mem::size_of::<OrbitInput>()==76);
const _: ()=assert!(std::mem::size_of::<OrbitState>()==20);

extern "C" {
    fn h3_orbit(state:&mut OrbitState, input:&OrbitInput, globals:&CameraGlobals);
    fn h3_observer_collision(
        world: *const std::ffi::c_void,
        point: &Vec3,
        direction: &Vec3,
        up: &Vec3,
        desired: f32,
    ) -> f32;
    fn h3_observer_step(time: f32, elapsed: f32) -> f32;
}

// Called only by h3_observer_collision with borrowed stack vectors.
#[no_mangle]
unsafe extern "C" fn h3_world_line(
    world: *const std::ffi::c_void,
    origin: &Vec3,
    end: &Vec3,
    fraction: &mut f32,
) -> bool {
    let world = unsafe { &*world.cast::<CollisionMesh>() };
    let d = *end - *origin;
    let len = d.len();
    if len > 0.0001 {
        if let Some(hit) = world.observer_ray(*origin, d * len.recip(), len) {
            *fraction = (hit.t / len).clamp(0., 1.);
            return true;
        }
    }
    false
}

pub fn follow(world: &CollisionMesh, point: Vec3, yaw: f32, pitch: f32, distance: f32) -> Vec3 {
    let forward = yaw_pitch_to_dir(yaw, pitch);
    let up = Vec3::UP - forward * forward.z;
    let up = up.normalize_or_zero();
    let d = unsafe {
        h3_observer_collision(
            std::ptr::from_ref(world).cast(),
            &point,
            &forward,
            &up,
            distance,
        )
    };
    // observer_update_collision_distance uses a 0.02 world-unit clearance.
    point - forward * if d < distance { (d - 0.02).max(0.0) } else { d }
}

#[derive(Clone, Debug)]
pub struct DeadCamera {
    start: u32,
    target: usize,
    start_eye: Vec3,
    start_yaw: f32,
    start_pitch: f32,
    killer: Option<(usize, u32)>,
    falling_since: Option<f32>,
    last_view: Option<(Vec3, f32, f32)>,
    root: Option<Vec3>,
    last_display: Option<(f32, f32)>,
    root_sample:Option<(Vec3,f32)>,
    root_velocity:Vec3,
    orbit:OrbitState,
    orbit_blend:Option<(f32,f32,f32,f32)>,
    previous_look:[f32;2],
    pub(crate) relative_look:Option<[f32;2]>,
}

impl DeadCamera {
    // source/camera/dead_camera.cpp, c_dead_camera::set_target. The sim's
    // damage attribution supplies the handle. Never follow a recycled slot.
    pub fn set_target(
        tick: u32,
        eye: Vec3,
        unit: &Unit,
        attacker: Option<&Unit>,
        falling: bool,
        controller: PlayerInput,
    ) -> Self {
        Self {
            start: tick,
            target: unit.id,
            start_eye: eye,
            start_yaw: unit.body.yaw,
            start_pitch: unit.body.pitch,
            killer: attacker
                .filter(|u| u.id != unit.id)
                .map(|u| (u.id, u.spawn_seq)),
            falling_since: falling.then_some(0.),
            last_view: None,
            root: None,
            last_display: None,
            root_sample:None,
            root_velocity:Vec3::ZERO,
            orbit:OrbitState::default(),
            orbit_blend:None,
            previous_look:[controller.yaw,controller.pitch],
            relative_look:None,
        }
    }

    // biped_dead_motor_program.cpp::biped_update_out_of_map_status can
    // flag the body *after* death. The browser has the map kill volume
    // and the controlling pelvis, in place of the engine's Havok phantom.
    // c_dead_camera::update pins the most recent observer result once,
    // and continues looking at the body rather than descending with it.
    pub fn sample_root(&mut self, tick: u32, alpha: f32, root: Vec3, kill_z: f32) {
        let time=(tick.wrapping_sub(self.start) as f32 + alpha)*DT;
        if let Some((previous,last_time))=self.root_sample {
            if time>last_time {
                self.root_velocity=(root-previous)*(time-last_time).recip();
            }
        }
        self.root_sample=Some((root,time));
        self.root = Some(root);
        if self.falling_since.is_none() && root.z < kill_z {
            if let Some((point, yaw, pitch)) = self.last_view {
                self.start_eye = point;
                self.start_yaw = yaw;
                self.start_pitch = pitch;
            }
            self.orbit.active=0;
            self.orbit_blend=None;
            self.falling_since = Some((tick.wrapping_sub(self.start) as f32 + alpha) * DT);
        }
    }

    pub fn set_relative_look(&mut self, dyaw: f32, dpitch: f32) {
        self.relative_look = Some([dyaw, dpitch]);
    }

    /// Apply one director update per presented frame, including between ticks.
    /// Never integrate on the render-buffer reads before/after the Havok pass.
    pub(crate) fn apply_input(&mut self, tick:u32, alpha:f32, seconds:f32,
        units:&[Unit],globals:&CameraGlobals,radius:f32, input:PlayerInput) {
        let look=self.relative_look.take().unwrap_or_else(||[
            wrap_angle(input.yaw-self.previous_look[0]),input.pitch-self.previous_look[1]]);
        self.previous_look=[input.yaw,input.pitch];
        if seconds<=0. || look.iter().any(|v| !v.is_finite()) {return;}
        let was_active=self.orbit.active;
        let mut prev_pitch=0.;
        let mut prev_dist=0.;
        if was_active==0 {
            let (_,yaw,pitch,dist)=self.parameters(tick,alpha,units,globals);
            self.orbit.angles=[yaw,pitch];
            self.orbit.distance=dist;
            prev_pitch=pitch;
            prev_dist=dist;
        }
        let state=OrbitInput{
            root:self.root.unwrap_or(units[self.target].body.pos),velocity:self.root_velocity,
            mouse:look,forward:input.move_fwd,right:input.move_right,seconds,radius,
            ticks:tick.wrapping_sub(self.start) as i32,tick_rate:crate::clock::TICK_HZ as i32,
            boost:input.held(BTN_BOOST) as u32,up:input.held(BTN_JUMP) as u32,
            down:input.held(BTN_CROUCH) as u32,falling:self.falling_since.is_some() as u32,
            airborne:(self.root.is_none()&&!units[self.target].body.grounded) as u32,
        };
        // Source updates the mode before issuing the command. Preserve the
        // preceding focus distance for the command but advance angles now.
        unsafe{h3_orbit(&mut self.orbit,&state,globals)};
        if self.orbit.active==0 {
            self.orbit_blend=None;
        } else if was_active==0 {
            // source/camera/orbiting_camera.cpp:86 + source/camera/observer.cpp:634:
            // observer_update_command preserves the remaining dead-camera transition
            // (at least orbiting_camera_transition_time) across the mode switch.
            let switch_age=(tick.wrapping_sub(self.start) as f32 + alpha)*DT;
            let duration=(globals.transition - switch_age).max(globals.orbit_delay);
            let pitch_delta=prev_pitch - self.orbit.angles[1];
            let dist_delta=prev_dist - self.orbit.distance;
            if duration>0. && (pitch_delta.abs()>1e-6 || dist_delta.abs()>1e-6) {
                self.orbit_blend=Some((switch_age,duration,pitch_delta,dist_delta));
            }
        }
    }

    // The Havok WASM host publishes a sub-tick root after the game frame is
    // packed. Interpolate discontinuous edge-probe distances at display rate
    // using the observer's minimum transition time. The centre ray is a hard
    // limit, so a blended arm cannot cross a wall. Never integrate on pause.
    pub fn present(
        &mut self, tick:u32, alpha:f32, units:&[Unit], globals:&CameraGlobals, world:&CollisionMesh,
    ) -> (Vec3,f32,f32) {
        let (p,yaw,pitch) = self.update(tick,alpha,units,globals,world);
        self.last_view = Some((p,yaw,pitch));
        if self.falling_since.is_some() || globals.min_transition <= 0.0 { return (p,yaw,pitch); }
        let age = (tick.wrapping_sub(self.start) as f32 + alpha) * DT;
        let height=if self.orbit.active!=0 {globals.orbit_height} else {globals.height};
        let focus = self.root.unwrap_or(units[self.target].body.pos) + Vec3::UP * height;
        let dir = -yaw_pitch_to_dir(yaw,pitch);
        let mut distance = (p-focus).dot(dir);
        // Sample the upcoming observer arc at game ticks as well. A thin
        // ledge can pass between the four offset rays and suddenly become
        // the centre hit. Use the closest reachable display distance before
        // that crossing, without advancing the simulation or the target.
        let transition_end = if self.orbit.active == 0 {
            Some(globals.transition)
        } else {
            self.orbit_blend.map(|(start, duration, _, _)| start + duration)
        };
        if let Some(end) = transition_end.filter(|&end| age < end) {
            let mut step=1;
            let mut prev=dir;
            while step as f32 * DT <= globals.min_transition {
                let dt=step as f32 * DT;
                let (_,next_yaw,next_pitch,_) = self.parameters(tick, alpha + step as f32, units, globals);
                let next = -yaw_pitch_to_dir(next_yaw,next_pitch);
                // The maximum separation of rays at the near clip surface
                // is the observer collision radius, even with a low tick rate.
                let samples=((next-prev).len()*distance/0.02).ceil() as u32;
                for k in 1..=samples {
                    let f=k as f32/samples as f32;
                    let next_dir=prev.lerp(next,f).normalize_or_zero();
                    if let Some(hit) = world.observer_ray(focus,next_dir,distance) {
                        let t=unsafe { h3_observer_step(globals.min_transition,dt-(1.0-f)*DT) };
                        let limit=(hit.t-0.02).max(0.);
                        distance = distance.min(limit + (globals.initial_distance-limit)*t);
                    }
                }
                if age+dt >= end { break; }
                prev=next;
                step+=1;
            }
        }
        if let Some((last_time,last_distance)) = self.last_display {
            let delta = (age-last_time).max(0.) * globals.initial_distance / globals.min_transition;
            distance = distance.clamp(last_distance-delta,last_distance+delta);
            if let Some(hit) = world.observer_ray(focus,dir,distance) {
                distance = (hit.t-0.02).max(0.);
            }
        }
        self.last_display=Some((age,distance));
        let result = (focus + dir*distance,yaw,pitch);
        self.last_view = Some(result);
        result
    }

    // c_dead_camera::update (multiplayer biped branches). The display clock
    // is fractional. A paused tick never consumes the last live step again.
    fn parameters(&self,tick:u32,alpha:f32,units:&[Unit],globals:&CameraGlobals)->(Vec3,f32,f32,f32) {
        let age = (tick.wrapping_sub(self.start) as f32 + alpha) * DT;
        let root = self.root.unwrap_or(units[self.target].body.pos);
        if self.orbit.active!=0 && self.falling_since.is_none() {
            let [yaw,mut pitch]=self.orbit.angles;
            let mut dist=self.orbit.command_distance;
            if let Some((start,duration,pitch_delta,dist_delta))=self.orbit_blend {
                let rem=1.0 - unsafe { h3_observer_step(duration, age - start) };
                if rem > 0.0 {
                    pitch += pitch_delta * rem;
                    dist = self.orbit.distance + dist_delta * rem;
                }
            }
            return (root + Vec3::UP * globals.orbit_height,wrap_angle(yaw),pitch,dist);
        }
        let (point, target, duration) = if let Some(since) = self.falling_since {
            // dead_camera.cpp:125 uses the remaining time from the
            // original death, including zero for a late fall.
            (self.start_eye, Some(root), (globals.transition - since).max(0.))
        } else {
            let killer = self
                .killer
                .and_then(|(i, seq)| units.get(i).filter(|u| u.spawn_seq == seq));
            (
                root + Vec3::UP * globals.height,
                killer.map(|u| u.body.prev_pos.lerp(u.body.pos, alpha.min(1.0))),
                globals.transition,
            )
        };
        let (mut yaw, mut pitch) = (self.start_yaw, source::dead_pitch());
        if let Some(target) = target {
            let dir = target - point;
            if dir.xy_len() > 0.0001 {
                yaw = dir.y.atan2(dir.x);
            }
            pitch = dir.z.atan2(dir.xy_len());
            if self.falling_since.is_none() {
                pitch = pitch.max(-globals.max_pitch_down);
            }
        }
        let elapsed = age - self.falling_since.unwrap_or(0.);
        let t = unsafe { h3_observer_step(duration, elapsed) };
        yaw = self.start_yaw + wrap_angle(yaw - self.start_yaw) * t;
        pitch = self.start_pitch + (pitch - self.start_pitch) * t;
        let distance =
            globals.initial_distance + (globals.final_distance - globals.initial_distance) * t;
        (point,yaw,pitch,distance)
    }

    pub fn update(
        &self,
        tick: u32,
        alpha: f32,
        units: &[Unit],
        globals: &CameraGlobals,
        world: &CollisionMesh,
    ) -> (Vec3, f32, f32) {
        let (point,yaw,pitch,distance)=self.parameters(tick,alpha,units,globals);
        let pos = if self.falling_since.is_some() {
            point
        } else {
            follow(world, point, yaw, pitch, distance)
        };
        (pos, yaw, pitch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn camera_transition_is_continuous_and_monotone() {
        let mut last = 0.0;
        for i in 0..=360 {
            let next = unsafe { h3_observer_step(1.5, i as f32 / 240.0) };
            assert!(
                next >= last - 0.00001 && next <= last + 0.006,
                "{i}: {last} -> {next}"
            );
            last = next;
        }
        assert_eq!(last, 1.0);
    }
}
