//! ABI for the local C++ routines. All pointers are borrowed for one call.
//! Vec3 is repr(C) with the same three floats as real_vector3d.
use crate::math::Vec3;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Engine {
    pub throttle: f32,
    pub rpm: f32,
    pub load: f32,
    pub gear: i8,
    desired: i8,
    clocks: [u8; 5],
}

impl Default for Engine {
    fn default() -> Self {
        Self { throttle: 0., rpm: 0., load: 0., gear: -1, desired: -2, clocks: [0; 5] }
    }
}

#[no_mangle]
pub extern "C" fn h3_pow(x: f64, exponent: f64) -> f64 { x.powf(exponent) }

#[no_mangle]
pub extern "C" fn h3_atan2(y:f32,x:f32)->f32 {y.atan2(x)}

pub fn follow_camera(points:&[[f32;6]],pitch:f32)->Option<Vec3>{
    if !(4..=i16::MAX as usize).contains(&points.len()) {return None;}
    let mut offset=Vec3::ZERO;
    unsafe{h3_follow(points.as_ptr(),points.len() as i32,pitch,&mut offset)}
    Some(offset)
}
pub fn collision_damage(
    a: &[f32; 10],
    b: &[f32; 10],
    speed: f32,
    other: f32,
    closing: f32,
    ally: bool,
    effect_upper_bound: f32,
    victim_vitality: f32,
) -> (f32, bool) {
    let mut nonlethal = false;
    let scale = unsafe {
        h3_collision_damage(
            a.as_ptr(),
            b.as_ptr(),
            speed,
            other,
            closing,
            ally,
            effect_upper_bound,
            victim_vitality,
            &mut nonlethal,
        )
    };
    (scale, nonlethal)
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Quota {
    pub price: f32,
    pub maximum_count:u8,
    pub placed:u8,
    pub limit:u8,
    pub minimum:u8,
}

pub fn editor_cost(rows:&mut [Quota],limit:f32)->f32 {
    unsafe { h3_editor_cost(rows.as_mut_ptr(),rows.len() as i32,limit) }
}
pub fn editor_search()->&'static [Vec3]{
    // calculate_shape_fixed_position uses the first 27 - 9 entries when
    // search_everywhere is false. This is immutable process-lifetime data.
    unsafe { std::slice::from_raw_parts(h3_editor_search(),18) }
}
pub fn editor_distance(distance:f32,delta:f32)->f32 {
    unsafe { h3_editor_distance(distance,delta) }
}
pub fn editor_pull(offset:Vec3,current:Vec3)->Vec3{
    let mut result=Vec3::ZERO;
    unsafe{h3_editor_pull(&mut result,&offset,&current)}
    result
}
#[derive(Clone,Copy)]
pub struct MeleeTarget {
    pub point:Vec3,
    pub distance:f32,
    yaw:f32,
}
impl MeleeTarget {
    pub fn preferred(self,old:Self)->bool{
        unsafe{h3_prefer_lunge(self.distance,self.yaw,old.distance,old.yaw)}
    }
}
pub fn melee_target(eye:Vec3,aim:Vec3,body:&crate::physics::BipedBody,radius:f32,
                    target:(Vec3,f32,f32),sword:bool)->Option<MeleeTarget>{
    let (feet,r,h)=target;
    let mut point=Vec3::ZERO;
    let mut info=[0.;2];
    // biped_calculate_melee_target_parameters projects the direction
    // from pill bottom to pill bottom into the attacker's ground frame.
    let ground=body.ground_normal;
    let delta=feet-body.pos;
    let vertical=ground.dot(delta);
    let pitch=vertical.atan2((delta-ground*vertical).len());
    let found=unsafe{h3_lunge(&eye,&aim,&feet,r,(h-r*2.).max(0.),radius+r,
                            !body.grounded,pitch,sword,&mut point,&mut info)};
    found.then_some(MeleeTarget{point,distance:info[0],yaw:info[1]})
}
pub fn fly(velocity:&mut Vec3,axes:&[Vec3;3],input:Vec3,accel:f32,flags:u32){
    unsafe { h3_fly(velocity,axes.as_ptr(),&input,accel,flags) }
}

extern "C" {
    fn h3_editor_cost(rows:*mut Quota,count:i32,limit:f32)->f32;
    fn h3_editor_search()->*const Vec3;
    fn h3_editor_distance(distance:f32,wheel:f32)->f32;
    fn h3_editor_pull(out:*mut Vec3,delta:*const Vec3,linear:*const Vec3);
    fn h3_lunge(eye:*const Vec3,aim:*const Vec3,feet:*const Vec3,r:f32,h:f32,combined:f32,
                airborne:bool,pitch:f32,sword:bool,point:*mut Vec3,info:*mut [f32;2])->bool;
    fn h3_prefer_lunge(d:f32,yaw:f32,old_d:f32,old_yaw:f32)->bool;
    fn h3_fly(velocity:*mut Vec3,axes:*const Vec3,movement:*const Vec3,acceleration:f32,flags:u32);
    fn h3_follow(points:*const [f32;6],n:i32,pitch:f32,out:*mut Vec3);
    fn h3_collision_damage(
        a: *const f32,
        b: *const f32,
        speed: f32,
        other: f32,
        closing: f32,
        ally: bool,
        effect_upper_bound: f32,
        victim_vitality: f32,
        nonlethal_out: *mut bool,
    ) -> f32;
    fn h3_respawn_event(ticks: i32) -> i32;
    fn h3_toss_item(
        drop_type: i32, aim: &Vec3, velocity: &Vec3, seed: u32, out: &mut Vec3,
    ) -> i32;
    fn phys_capsule_util_closest_caps_vs_caps(
        a: &[[f32; 4]; 2], ra: f32, b: &[[f32; 4]; 2], rb: f32, tolerance: f32,
        contact: &mut [[f32; 4]; 2],
    ) -> i32;
    fn h3_projectile_reflect(v:&mut Vec3,n:&Vec3, parallel:f32, perpendicular:f32, hits:i32)->bool;
    fn character_physics_mode_ground_clamp_velocity_change(
        normal: *const Vec3,
        velocity: *const Vec3,
        result: *mut Vec3,
        speed: f32,
        flag: bool,
        started: *mut bool,
    ) -> bool;
    fn h3_snap(x: f32) -> f32;
    fn h3_collision_surface(surface:u32,query:u32)->bool;
    pub fn h3_corpse_ticks(player:bool)->i32;
    fn h3_damage_velocity(instantaneous:f32, scale:f32, biped:bool) -> f32;
    fn h3_walk(motion: &mut Vec3, normal: &Vec3, slopes: &[f32; 6]);
    fn h3_adhesion(motion: &Vec3, scale: f32) -> f32;
    fn h3_random_weapon(rows: *const Selection, count: i32, sample: f32) -> i32;
    fn h3_dead_pitch() -> f32;
    fn tick_blend_fraction(previous: i32, tick: i32, leftover: f32) -> f32;
    fn h3_timer_started(
        start: i32,
        grounded: bool,
        stopped: bool,
        hit: bool,
        started: bool,
        attached: bool,
    ) -> bool;
    fn h3_ground_contact(normal_z: f32) -> bool;
    fn h3_ammunition_reload(frame: i16, ticks: i16, total: i16, capacity: i16) -> i32;
    fn h3_adjust_ray(eye: &Vec3, origin: &mut Vec3, forward: &Vec3, local: &Vec3, snap: bool);
}

// units.cpp::unit_drop_item + unit_toss_item. World pickup bodies are
// bound to the release marker on insertion by the Havok host.
pub fn toss_item(drop_type: i32, aim: Vec3, velocity: Vec3, seed: u32) -> (Vec3, i32) {
    let mut out = Vec3::ZERO;
    let marker = unsafe { h3_toss_item(drop_type, &aim, &velocity, seed, &mut out) };
    (out, marker)
}

pub fn toss_velocity(aim: Vec3, velocity: Vec3, seed: u32) -> Vec3 {
    toss_item(crate::pickup_swap::DROP_TYPE_DROP, aim, velocity, seed).0
}

pub fn capsule_contact(a: Vec3, ha: f32, ra: f32, b: Vec3, hb: f32, rb: f32) -> Option<(Vec3, f32)> {
    let segment = |p: Vec3, h: f32, r: f32| {
        [[p.x, p.y, p.z + r, 0.0], [p.x, p.y, p.z + h - r, 0.0]]
    };
    let mut contact = [[0.0; 4]; 2];
    let result = unsafe {
        phys_capsule_util_closest_caps_vs_caps(
            &segment(a, ha, ra), ra, &segment(b, hb, rb), rb, 0.0, &mut contact,
        )
    };
    let [x, y, z, gap] = contact[0];
    (result == 0).then_some((Vec3::new(x, y, z), gap))
}

pub fn reflect(v:&mut Vec3,n:Vec3, parallel:f32, perpendicular:f32, hits:u8)->bool {
    unsafe { h3_projectile_reflect(v,&n,parallel,perpendicular,hits as i32) }
}

// units/units.cpp unit_adjust_projectile_ray and physics/collisions.cpp
// collision_find_good_projectile_point. The level BVH supplies collision_test_line.
pub fn projectile_origin(
    world: &crate::bvh::CollisionMesh,
    eye: Vec3,
    forward: Vec3,
    weapon: &crate::sandbox::WeaponDef,
    hand: usize,
    snap: bool,
) -> Vec3 {
    let Some(barrel) = weapon.barrels.first() else {
        return eye;
    };
    let marker = weapon
        .trigger_positions
        .get(hand)
        .or_else(|| weapon.trigger_positions.first())
        .copied()
        .unwrap_or_default();
    let offset = barrel.fp_offsets.get(hand).copied().unwrap_or_default();
    let left = Vec3::UP.cross(forward).normalize_or_zero();
    let mut origin = eye + forward * marker.x + left * marker.y + forward.cross(left) * marker.z;
    if barrel.flags & (1 << 3) == 0 {
        unsafe {
            h3_adjust_ray(&eye, &mut origin, &forward, &offset, snap);
        }
    }
    let delta = origin - eye;
    if delta.len_sq() > 1e-10 {
        let direction = delta.normalize_or_zero();
        if let Some(hit) = world.projectile_ray(eye, direction, delta.len()) {
            origin = hit.pos - direction * 0.01;
        }
    }
    origin
}

pub fn ammunition_reload(loaded: i32, ticks: u16, reserve: i32, capacity: i32) -> i32 {
    unsafe {
        h3_ammunition_reload(
            loaded as i16,
            ticks as i16,
            (loaded + reserve) as i16,
            capacity as i16,
        )
    }
}

pub fn respawn_cue(ticks: i32) -> Option<&'static str> {
    match unsafe { h3_respawn_event(ticks) } {
        20 => Some("countdown_for_respawn"),
        21 => Some("player_respawn"),
        _ => None,
    }
}

pub fn snap(x: f32) -> f32 {
    unsafe { h3_snap(x) }
}

pub fn collision_surface(flags:u16,query:u32)->bool {
    // The H3C1 exporter preserves the BSP surface byte in bits 8..15.
    query==0 || flags&0xff00==0 || unsafe {h3_collision_surface(u32::from(flags>>8),query)}
}

pub fn damage_velocity(instantaneous:f32, scale:f32, biped:bool)->f32 {
    unsafe {h3_damage_velocity(instantaneous,scale,biped)}
}

pub fn walk(mut motion: Vec3, normal: Vec3, slopes: &[f32; 6]) -> Vec3 {
    unsafe { h3_walk(&mut motion, &normal, slopes) }
    motion
}

pub fn adhesion(velocity: Vec3, scale: f32) -> f32 {
    unsafe { h3_adhesion(&velocity, scale) }
}

#[no_mangle]
extern "C" fn h3_phantom_pow(base:f64, power:f64) -> f64 {base.powf(power)}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct Selection {
    pub weight: f32,
    pub index: i32,
}

pub fn random_weapon(rows: &[Selection], sample: f32) -> Option<usize> {
    usize::try_from(unsafe {h3_random_weapon(rows.as_ptr(), rows.len() as i32, sample)}).ok()
}
pub fn dead_pitch() -> f32 {
    unsafe { h3_dead_pitch() }
}
pub fn display_fraction(leftover: f64) -> f32 {
    // The simulation keeps two consecutive samples even on catch-up frames.
    unsafe { tick_blend_fraction(0, 1, leftover as f32) }
}
pub fn velocity_change(current: Vec3, delta: Vec3, speed: f32, boost: bool) -> Vec3 {
    let mut result = Vec3::ZERO;
    let mut started = false;
    unsafe {
        character_physics_mode_ground_clamp_velocity_change(
            &current,
            &delta,
            &mut result,
            speed,
            boost,
            &mut started,
        );
    }
    result
}
pub fn timer_started(
    start: i32,
    contact: Option<f32>,
    stopped: bool,
    started: bool,
    attached: bool,
) -> bool {
    unsafe {
        h3_timer_started(
            start,
            contact.is_some_and(|n| h3_ground_contact(n)),
            stopped,
            contact.is_some(),
            started,
            attached,
        )
    }
}

#[no_mangle]
pub extern "C" fn h3_acos(x:f32)->f32 { x.acos() }

// game/aim_assist.cpp::aim_assist_evaluate_target and compare_targets.
// The C++ ABI stores booleans as i32 so no implicit padding crosses the FFI.
#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct SightScore {
    pub position: Vec3,
    direction: Vec3,
    forward: Vec3,
    pub primary: f32,
    pub secondary: f32,
    tertiary: f32,
    distance: f32,
    angle: f32,
    cone: f32,
    tracking_distance: f32,
    pub index: i32,
    pub flags: i32,
    pub friendly: i32,
}
const _: () = assert!(std::mem::size_of::<SightScore>() == 19*4);

extern "C" {
    fn h3_hud_target(primary:*const crate::sandbox::AimAssistDef,
        secondary:*const crate::sandbox::AimAssistDef,mag:f32,
        eye:*const Vec3,look:*const Vec3,center:*const Vec3,axis:*const Vec3,
        radius:f32,strength:f32,flags:u32,result:*mut SightScore,
        previous:*const SightScore)->bool;
}

pub struct Sight<'a> {
    pub primary: &'a crate::sandbox::AimAssistDef,
    pub secondary: Option<&'a crate::sandbox::AimAssistDef>,
    pub magnification: f32,
    pub eye: Vec3,
    pub look: Vec3,
    pub flags: u32,
}

impl Sight<'_> {
    pub fn evaluate(&self, index: usize, friendly:bool, shape:&crate::sandbox::AimTarget,
        center:Vec3, axis:Option<Vec3>, forward:Vec3, previous:Option<&SightScore>) -> Option<SightScore> {
        let mut hit=SightScore {
            forward,
            index:index as i32, friendly:i32::from(friendly),
            cone:shape.cone, tracking_distance:shape.max_lock_distance,
            flags: (shape.flags & 1) as i32 | (i32::from(shape.flags & 0x12 != 0)<<1),
            ..SightScore::default()
        };
        let ok=unsafe { h3_hud_target(
            self.primary,self.secondary.map_or(std::ptr::null(),std::ptr::from_ref),
            self.magnification,&self.eye,&self.look,&center,
            axis.as_ref().map_or(std::ptr::null(), std::ptr::from_ref),
            shape.radius,shape.relevance,self.flags,&mut hit,
            previous.map_or(std::ptr::null(),std::ptr::from_ref)) };
        ok.then_some(hit)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct Camouflage {
    pub strength: f32,
    target:f32,
    regrowth:f32,
    pub secondary:f32,
    flags:u32,
}
extern "C" {
    fn h3_camo_transition(camo:*mut Camouflage,active:bool);
    fn h3_camo_ding(camo:*mut Camouflage,amount:f32,seconds:f32);
    fn h3_camo_action(camo:*mut Camouflage,grenade:bool);
    fn h3_camo_render_fraction(camo:*const Camouflage) -> f32;
    fn h3_camo_step(camo:*mut Camouflage);
}
impl Camouflage {
    pub fn active(&self) -> bool { self.flags & 8 != 0 }
    pub fn transition(&mut self,active:bool) {unsafe{h3_camo_transition(self,active)}}
    pub fn ding(&mut self, amount:f32, seconds:f32) {
        if self.active() && amount>0.0 {unsafe{h3_camo_ding(self,amount,seconds)}}
    }
    pub fn action(&mut self,grenade:bool) {if self.active() {unsafe{h3_camo_action(self,grenade)}}}
    pub fn render_fraction(&self) -> f32 {unsafe{h3_camo_render_fraction(self)}}
    pub fn step(&mut self) {unsafe{h3_camo_step(self)}}
}

// Math hooks for the freestanding observer and camera code.
#[no_mangle]
pub extern "C" fn h3_sin(angle: f32) -> f32 { angle.sin() }
#[no_mangle]
pub extern "C" fn h3_cos(angle: f32) -> f32 { angle.cos() }
#[no_mangle]
pub extern "C" fn h3_tan(angle: f32) -> f32 { angle.tan() }

pub fn projection(fov: f32, offset: f32) -> [f32; 4] {
    extern "C" {
        fn h3_projection(fov: f32, vertical_offset: f32, out: *mut f32);
    }
    let mut result = [0.; 4];
    // SAFETY: h3_projection writes exactly four floats and retains no pointers.
    unsafe { h3_projection(fov, offset, result.as_mut_ptr()) };
    result
}

// objects/object_placement.cpp & scenario/scenario_map_variant.cpp:
// vectors3d_from_euler_angles3d -> matrix4x3_rotation_from_angles.
pub fn placement_rotation(angles: Vec3) -> Vec3 {
    extern "C" {
        fn h3_placement_basis(angles: *const Vec3, out_basis: *mut Vec3);
    }
    let mut basis = [Vec3::ZERO; 3];
    // SAFETY: h3_placement_basis reads 3 floats and writes 3 Vec3s.
    unsafe { h3_placement_basis(&angles, basis.as_mut_ptr()) };
    rotation_from_basis(basis)
}

pub(crate) fn rotation_from_basis([f, l, u]: [Vec3; 3]) -> Vec3 {
    let horiz = f.x.hypot(f.y);
    let pitch = f.z.atan2(horiz);
    if horiz > 1e-5 {
        Vec3::new(f.y.atan2(f.x), pitch, l.z.atan2(u.z))
    } else {
        Vec3::new((-l.x).atan2(l.y), pitch, 0.0)
    }
}
