//! Vehicle turnover and interaction. Source motor routines are compiled in
//! native/vehicle_flip.cpp.in. The browser sends the last Havok contact state
//! together with each transform, never advancing the timer on a display frame.
use crate::{
    clock::{DT, TICK_HZ},
    game::Simulation,
    math::Vec3,
    physics::PlayerInput,
    sandbox::CompiledSandbox,
    vehicles::{axes,rotate,Definition,Vehicle},
};

unsafe extern "C" {
    fn h3_vehicle_inverted(kind:i32,up:&Vec3)->bool;
    fn h3_vehicle_flip_direction(owner:&Vec3,position:&Vec3,forward:&Vec3)->i32;
    fn h3_vehicle_flip_velocities(direction:i32,forward:&Vec3,up:&Vec3,low:f32,high:f32,
                                  dt:f32,tank:bool,linear:&mut Vec3,angular:&mut Vec3);
}

#[derive(Default, Debug)]
pub(crate) struct Flip {
    pub grounded:bool,
    inverted_ticks:u8,
    direction:i32,
    elapsed:u8,
}
impl Flip {
    pub(crate) fn active(&self)->bool {self.direction!=0}
}

impl Definition {
    // units/vehicle_types.h::e_vehicle_type
    pub(crate) fn physics_type(&self)->i32 {
        match self.kind.as_str(){
            "human_tank"=>0,"human_jeep"=>1,"human_boat"=>2,"alien_scout"=>3,"alien_fighter"=>4,
            "turret"=>5,"mantis"=>6,"vtol"=>7,"chopper"=>8,"guardian"=>9,_=>-1,
        }
    }
}

impl Vehicle {
    pub(crate) fn is_flipped(&self,d:&Definition,sb:&CompiledSandbox)->bool{
        d.kind!="turret" && axes(self.rot)[2].z<sb.flip_threshold
    }

    pub(crate) fn flip_distance(&self, d:&Definition, unit:&crate::game::Unit,
                                  sb:&CompiledSandbox,world:&crate::bvh::CollisionMesh)->Option<f32>{
        if !self.active() || self.flip.active() || !self.is_flipped(d,sb) ||
            self.occupants.iter().zip(&d.seats).any(|(id,s)|id.is_some()&&s.driver){return None}
        let origin=unit.body.pos+rotate(Vec3::new(unit.body.yaw,0.,0.),sb.biped_offset);
        let (center,r)=if d.object_radius>0. {(self.world(d.object_offset),d.object_radius)}
                       else {(self.center(d),d.radius)};
        let distance=center.dist_sq(origin);
        let reach=r+sb.biped_bound;
        (distance<reach*reach && world.has_los(unit.body.eye_pos(&sb.biped),center)).then_some(distance)
    }

    pub(crate) fn start_flip(&mut self,owner:Vec3){
        let forward=axes(self.rot)[0];
        // SAFETY: each argument is a borrowed C-layout vector.
        self.flip.direction=unsafe{h3_vehicle_flip_direction(&owner,&self.pos,&forward)};
        self.flip.elapsed=0;
    }

    // vehicle_motor_program.cpp::vehicle_update_flipping.
    pub(crate) fn update_flip(&mut self,d:&Definition)->bool{
        if !self.flip.active(){return false}
        let [forward,_,up]=axes(self.rot);
        if up.z>0.9 || f32::from(self.flip.elapsed)>=2.*TICK_HZ {
            self.flip.direction=0;
            self.flip.elapsed=0;
            return false
        }
        let [lo,hi]=d.flip_speed;
        // SAFETY: the two C-layout velocity outputs do not alias.
        unsafe{h3_vehicle_flip_velocities(self.flip.direction,&forward,&up,lo,hi,DT,d.kind=="human_tank",
                                         &mut self.velocity,&mut self.angular)}
        self.commanded=true;
        self.flip.elapsed+=1;
        true
    }
}

impl Simulation {
    // vehicle_motor_program.cpp and bipeds.cpp::biped_update. Only grounded
    // inverted ticks qualify. Each occupant uses their own seat's turnover time.
    pub(crate) fn step_overturned_riders(&mut self){
        if self.vehicles.is_empty(){return}
        let mut eject=Vec::new();
        for v in &mut self.vehicles {
            let d=&self.vehicle_defs[v.class];
            let kind=d.physics_type();
            // SAFETY: the C++ switch requires a valid e_vehicle_type.
            let inverted=v.active() && v.flip.grounded && kind>=0 &&
                unsafe{h3_vehicle_inverted(kind,&axes(v.rot)[2])};
            v.flip.inverted_ticks=if inverted {v.flip.inverted_ticks.saturating_add(1)} else {0};
            if !inverted {continue}
            for (si,id) in v.occupants.iter().enumerate(){
                let Some(ui)=*id else{continue};
                let time=d.seats[si].turnover;
                let delay=if time>0. {time} else {0.55};
                if u32::from(v.flip.inverted_ticks)>(delay*TICK_HZ+0.5) as u32 {eject.push(ui)}
            }
        }
        for ui in eject{
            self.leave_seat(ui);
            let input=&mut self.units[ui].input;
            // Do not reuse a steering command as a first-person action.
            *input=PlayerInput{yaw:input.yaw,pitch:input.pitch,give_weapon_idx:-1,give_equip_idx:-1,..Default::default()};
        }
    }
}
