//! Wheel and track adapter for the compiled vehicle controllers. Havok's C
//! host API doesn't expose s_havok_sphere_test, so supply the closest
//! qualifying point from the very same level triangles that build its world.
use crate::{
    bvh::CollisionMesh,
    clock::DT,
    math::{closest_point_on_triangle, yaw_pitch_to_dir, Vec3},
    physics::{PlayerInput, BTN_FIRE_LEFT, BTN_JUMP},
    sandbox::GRAVITY,
    source::Engine,
    vehicles::{axes,Definition,Vehicle},
};

#[repr(C)]
#[derive(Default,Debug)]
struct State {
    brake_ticks:i32,stop_ticks:i32,grounded:i32,braking:i32,
    turn:f32,angle:f32,left:f32,right:f32,damping:f32,
}

#[repr(C)]
struct Control {
    forward:Vec3,up:Vec3,facing:Vec3,velocity:Vec3,throttle:Vec3,
    flags:u32,driver:i32,count:i32,
}

#[repr(C)]
#[derive(Default)]
struct Wheel {
    forward:Vec3,normal:Vec3,velocity:Vec3,offset:Vec3,
    drive:f32,compression:f32,
    spring:Vec3,force:Vec3,torque:Vec3,
    radius:f32,normal_force:f32,lateral_speed:f32,
    handbrake:i32,braking:i32,grounded:i32,sliding:i32,
}

#[repr(C)]
#[derive(Default)]
struct Forces {
    force:Vec3,torque:Vec3,mass:f32,load:f32,static_count:i32,
}
const _:()=assert!(size_of::<State>()==36 && size_of::<Control>()==72 && size_of::<Wheel>()==120 && size_of::<Forces>()==36);

extern "C" {
    fn h3_ground_control(state:&mut State,engine:&mut Engine,input:&Control,
        gears:*const [f32;17],count:i32,moment:f32,max_rpm:f32,params:&[f32;11],tank:bool);
    fn h3_tire(settings:&[f32;7],tire:&[f32;6],contact:&mut Wheel,forces:&mut Forces,gravity:f32,distance:f32,powered:bool,slip:bool);
    fn h3_tire_integrate(linear:&mut Vec3,angular:&mut Vec3,acceleration:&Vec3,angular_acceleration:&Vec3,damping:f32);
    fn h3_suspension(old:u8,fraction:f32,compression:f32,limit:f32,update:bool)->u8;
    fn h3_ground_load(engine:&mut Engine,forces:&Forces,grounded:bool);
}

#[derive(Default,Debug)]
pub(crate) struct Drive {
    state:State,
    scratch:Vec<u32>,
    pub contacts:u32,
    pub slipping:u32,
    suspension:[u8;16],
    prior:[u8;16],
    sampled:bool,
    handbrake:bool,
    pub overlay:[f32;2],
    prior_overlay:[f32;2],
    pub travel:[f32;2],
    pub last_travel:[f32;2],
    pub previous_turn:f32,
}

fn transform(basis:[Vec3;3],v:Vec3)->Vec3 {
    basis[0]*v.x+basis[1]*v.y+basis[2]*v.z
}

pub(crate) fn orientation(q:[f32;4],v:Vec3)->Vec3 {
    let a=Vec3::new(q[0],q[1],q[2]);
    let b=a.cross(v)*2.;
    v+b*q[3]+a.cross(b)
}

// havok_vehicle_physics_update: R * I^-1 * R^T. The WebAssembly Havok
// binding uses principal moments per unit mass with a local orientation.
fn inverse_inertia(d:&Definition,basis:[Vec3;3],torque:Vec3)->Vec3 {
    let (_,mass,moments,q)=d.inertia;
    let mut result=Vec3::ZERO;
    for (axis,moment) in [(Vec3::new(1.,0.,0.),moments.x),(Vec3::new(0.,1.,0.),moments.y),(Vec3::UP,moments.z)] {
        let world=transform(basis,orientation(q,axis));
        result+=world*(world.dot(torque)/(moment*mass));
    }
    result
}

// havok_utilities.cpp::c_point_collector::add_hit keeps the nearest valid
// surface with normal.k strictly above the configured slope limit.
fn ground(world:&CollisionMesh,center:Vec3,radius:f32,minimum_k:f32,scratch:&mut Vec<u32>)->Option<(Vec3,f32,bool)> {
    world.sphere_query(center,radius,scratch);
    let mut nearest=radius*radius;
    let mut hit=None;
    for &index in scratch.iter(){
        let tri=&world.tris[index as usize];
        let offset=center-closest_point_on_triangle(center,tri.a,tri.b,tri.c);
        let d=offset.len_sq();
        if d>nearest{continue;}
        let n=if d>1e-12{offset*(1./d.sqrt())}else{tri.normal};
        if n.z<=minimum_k {continue;}
        nearest=d;
        // physics_constants.cpp::global_slip_surface_maximum_k_get for MP.
        hit=Some((n,d.sqrt(),tri.flags & 0x4000!=0 && n.z<1.));
    }
    hit
}

fn control_params(d:&Definition,tank:bool)->[f32;11] {
    let p=|key:&str|d.params.get(key).copied().unwrap_or_default();
    if tank {
        return [p("forward arc"),p("forward turn scale"),p("reverse turn scale"),
            p("maximum left differential"),p("maximum right differential"),
            p("differential acceleration"),p("differential deceleration"),
            p("maximum left reverse differential"),p("maximum right reverse differential"),
            p("differential reverse acceleration"),p("differential reverse deceleration")];
    }
    [p("overdampen cusp angle"),p("overdampen exponent"),p("maximum left turn").to_radians(),
        p("maximum right turn (negative)").to_radians(),p("turn rate").to_radians(),0.,0.,0.,0.,0.,0.]
}

impl Vehicle {
    pub(crate) fn ground_drive(&mut self,d:&Definition,world:&CollisionMesh,input:Option<PlayerInput>) {
        let tank=d.kind=="human_tank";
        let basis=axes(self.rot);
        let [f,l,up]=basis;
        let i=input.unwrap_or_default();
        let powered=input.is_some();
        let p=|key:&str|d.params.get(key).copied().unwrap_or_default();
        let throttle=Vec3::new(i.move_fwd,-i.move_right,0.).clamp_len(1.);
        // vehicle_type_component::is_e_braking uses the boost bit on jeeps.
        let handbrake=!tank && i.held(BTN_FIRE_LEFT);
        let control=Control {
            forward:f,up,facing:if powered{yaw_pitch_to_dir(i.yaw,i.pitch)}else{f},
            velocity:self.velocity,throttle,
            flags:(if i.held(BTN_JUMP){2}else{0})|(if handbrake{0x800}else{0}),
            driver:powered as i32,count:d.wheels.len() as i32,
        };
        let params=control_params(d,tank);
        if !(2..=127).contains(&d.gears.len()) || d.wheels.len()>16 ||d.engine[0]<=0.||d.engine[1]<=0. {return;}
        let drive=&mut self.drive;
        let state=&mut drive.state;
        drive.handbrake=handbrake;
        unsafe {h3_ground_control(state,&mut self.engine,&control,d.gears.as_ptr(),d.gears.len() as i32,
            d.engine[0],d.engine[1],&params,tank);}
        self.turn=state.turn;
        drive.travel[0]+=state.left*DT;
        if !handbrake {drive.travel[1]+=state.right*DT;}

        let settings=[p("ground friction"),p("ground depth"),p("ground damp factor"),
            p("ground moving friction"),p("ground maximum slope 0").to_radians().cos(),
            p("ground maximum slope 1").to_radians().cos(),p("maximum normal force contribution")];
        let (center,mass,_,_)=d.inertia;
        let mut forces=Forces {mass,..Forces::default()};
        let (sin,cos)=state.turn.sin_cos();
        state.grounded=0;
        drive.contacts=0;
        drive.slipping=0;
        for (j,w) in d.wheels.iter().enumerate() {
            let marker=self.pos+transform(basis,w.pos);
            let Some((normal,distance,slip))=ground(world,marker,w.radius,settings[5],&mut drive.scratch) else{
                state.grounded|=1<<j;
                continue;
            };
            let offset=transform(basis,w.pos-center);
            let forward=if w.flags&4!=0{f*cos+l*sin}else if w.flags&8!=0{f*cos-l*sin}else{f};
            let mut wheel=Wheel {
                forward,normal,offset,velocity:self.velocity+self.angular.cross(offset),
                drive:if (j&1)==0 {state.left}else{state.right},
                handbrake:(handbrake && w.flags&16!=0) as i32,braking:state.braking,..Wheel::default()
            };
            let [fraction,limit,sliding,grip,threshold]=w.friction;
            let tire=[w.radius,fraction,limit,sliding,grip,threshold];
            unsafe {h3_tire(&settings,&tire,&mut wheel,&mut forces,GRAVITY,distance,w.flags&2!=0,slip);}
            drive.contacts|=1<<j;
            if wheel.sliding!=0 {
                drive.slipping|=1<<j;
                state.grounded|=1<<j;
            }
        }
        let grounded=drive.contacts!=0;
        unsafe{h3_ground_load(&mut self.engine,&forces,grounded);}
        if !grounded{return;}
        let damping=if forces.static_count>control.count/2 && up.z>settings[5] {state.damping}else{0.};
        let acceleration=forces.force*(1./mass);
        let angular=inverse_inertia(d,basis,forces.torque);
        unsafe {h3_tire_integrate(&mut self.velocity,&mut self.angular,&acceleration,&angular,damping);}
        self.commanded=true;
    }
}

impl Vehicle {
    // motor/vehicle_motor_program.cpp::update_suspension samples each
    // authored marker in the chassis up frame. The first update snaps to
    // the current surface, subsequent samples use the native byte filter.
    pub(crate) fn begin_motion(&mut self,d:&Definition,world:&CollisionMesh) {
        let basis=axes(self.rot);
        let up=basis[2];
        let drive=&mut self.drive;
        drive.last_travel=drive.travel;
        drive.previous_turn=self.turn;
        drive.prior_overlay=drive.overlay;
        drive.prior=drive.suspension;
        for (index,&(marker,offset,depth,limit)) in d.suspension.iter().take(16).enumerate() {
            let start=self.pos+transform(basis,marker)+up*offset;
            let fraction=world.raycast(start,-up,depth).map_or(-1.,|r|r.t/depth);
            let value=unsafe{h3_suspension(drive.prior[index],fraction,depth,limit,drive.sampled)};
            drive.suspension[index]=value;
            if !drive.sampled {drive.prior[index]=value;}
        }
        drive.sampled=true;
    }

    // units/vehicles.cpp::vehicles_process_suspension_channels,
    // vehicle_type_human_jeep.cpp::process_animation_channels. Wrap the
    // signed distance only after interpolation to keep the revolution
    // continuous when crossing from frame four to zero or reversing.
    pub(crate) fn render_motion(&self,d:&Definition,alpha:f32,out:&mut [f32;crate::vehicles::STRIDE]) {
        let drive=&self.drive;
        let sample=|p:f32,n:f32|p+(n-p)*alpha;
        out[19]=sample(drive.previous_turn,self.turn);
        let circumference=d.params.get("wheel circumferance").copied().unwrap_or_default();
        for i in 0..2 {
            if circumference>0.001 {
                out[24+i]=(sample(drive.last_travel[i],drive.travel[i])/circumference).rem_euclid(1.);
            }
            out[46+i]=sample(drive.prior_overlay[i],drive.overlay[i]);
        }
        for i in 0..d.suspension.len().min(16) {
            out[26+i]=sample(drive.prior[i] as f32,drive.suspension[i] as f32)*(1./255.);
        }
        out[42]=drive.contacts as f32;
        out[43]=drive.slipping as f32;
        out[44]=self.engine.gear as f32;
        out[45]=if d.kind=="chopper" {
            (self.chopper.braking as i32 | (self.chopper.is_e_braking() as i32)<<1) as f32
        }else{(drive.state.braking | ((drive.handbrake as i32)<<1)) as f32};
    }
}
