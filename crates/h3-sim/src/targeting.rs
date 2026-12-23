//! Game-side adapters for game/aim_assist.cpp and items/weapons.cpp.
//! Selection runs against the simulation, never against screen-space distances.
//! Rendering can resample a selected marker without refreshing the lock timer.
use crate::{
    clock::TICK_HZ,
    game::Simulation,
    math::Vec3,
    sandbox::{AimTarget,WeaponDef},
    source::{Sight,SightScore},
    vehicles::{Definition,Vehicle,rotate},
    weapons::{UnitSnapshot,WeaponInstance},
};

#[derive(Debug,serde::Deserialize)]
pub struct Marker {
    pub forward: Vec3,
    pub teamless: bool,
    pub component:u32,
    pub model_target:usize,
    #[serde(flatten)]
    pub shape: AimTarget,
}

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct VehicleTarget {
    pub handle:u32,
    pub marker:usize,
}

#[derive(Debug,Clone,Copy)]
pub enum Target {
    Unit(usize),
    Vehicle(VehicleTarget),
}

#[derive(Clone,Copy,Default)]
pub struct Vehicles<'a> {
    pub objects:&'a [Vehicle],
    pub definitions:&'a [Definition],
}

impl<'a> Vehicles<'a> {
    pub fn lookup(&self,target:VehicleTarget)->Option<(&'a Vehicle,&'a Marker)> {
        // A respawned object can reuse the array slot but never the handle.
        let v=self.objects.iter().find(|v| v.handle==target.handle && v.active())?;
        Some((v,self.definitions[v.class].targets.get(target.marker)?))
    }
}

impl Target {
    pub fn position(self, units:&[UnitSnapshot], vehicles:Vehicles<'_>)->Option<Vec3> {
        match self {
            Target::Unit(id) => units.iter().find(|u| u.id==id && u.alive)
                .map(|u| u.pos + Vec3::UP*(u.height*0.55)),
            Target::Vehicle(target) => {
                let (v,m)=vehicles.lookup(target)?;
                // aim_assist_get_target_position returns the first marker
                // even for a two-marker pill.
                Some(v.world(m.shape.points[0].bind))
            }
        }
    }
}

#[derive(Copy,Clone)]
struct Candidate {
    score:SightScore,
    flags:u32,
    vehicle:Option<VehicleTarget>,
}

impl WeaponDef {
    pub fn automatic_lock(&self)->bool {
        self.tracking_type==1 && self.triggers.first().is_some_and(|t|t.behavior==1)
    }
}

impl WeaponInstance {
    pub fn clear_target(&mut self) {
        self.lock_target=None;
        self.lock_ticks=0;
    }
    // weapon_update_trigger states 0 and 6, weapon_trigger_begin_locked.
    // Behavior 1 enters locked directly. Hold time is renewed whenever a
    // valid marker is selected. Grace/acquisition belong to other states.
    pub fn set_automatic_lock(&mut self,def:&WeaponDef,target:Option<VehicleTarget>) {
        if let Some(target)=target {
            self.lock_target=Some(target);
            self.lock_ticks=(def.triggers[0].lock_on_hold_time*TICK_HZ).round() as u16;
        } else {
            self.lock_ticks=self.lock_ticks.saturating_sub(1);
        }
        if self.lock_ticks==0 {self.clear_target();}
    }
}

impl Simulation {
    pub fn target_vehicles(&self)->Vehicles<'_> {
        Vehicles{objects:&self.vehicles,definitions:&self.vehicle_defs}
    }

    // aim_assist_teamless_vehicle_should_be_aimed_at and
    // aim_assist_teamless_vehicle_has_passenger. Child occupants are stored
    // in the same seat table. Boarding slots (bit 11) never confer friendship.
    fn vehicle_friendship(&self, owner:usize, v:&Vehicle, d:&Definition)->Option<bool> {
        if !v.active() || self.units[owner].ride.is_some_and(|r|r.handle==v.handle) {
            return None;
        }
        let mut found=false;
        for (entry,seat) in v.occupants.iter().zip(&d.seats) {
            let Some(passenger)=entry.and_then(|id|self.units.get(id)) else {continue};
            if !passenger.alive { continue; }
            if self.units_are_allies(owner, passenger.id) {
                if seat.flags & (1<<11)==0 {return Some(true);}
            } else { found=true; }
        }
        found.then_some(false)
    }

    fn select_target(&self, owner:usize, sight:&Sight<'_>, markers:&[Vec3])->Option<Candidate> {
        let player=&self.units[owner];
        let biped=&self.sandbox.biped;
        let mut best:Option<Candidate>=None;
        let mut consider=|index:usize,friendly:bool,shape:&AimTarget,center:Vec3,axis:Option<Vec3>,
                          forward:Vec3,vehicle:Option<VehicleTarget>| {
            if shape.relevance==0. || shape.flags&0x40!=0 {return;}
            let Some(score)=sight.evaluate(index,friendly,shape,center,axis,forward,
                best.as_ref().map(|b|&b.score)) else {return};
            if self.world.has_los(sight.eye,score.position) {
                best=Some(Candidate{score,flags:shape.flags,vehicle});
            }
        };
        for target in &self.units {
            if target.id==owner || !target.alive || target.vit.camo.strength>=0.9 {continue;}
            let friendly=self.units_are_allies(owner, target.id);
            let (sin,cos)=target.body.yaw.sin_cos();
            for (i,shape) in biped.targets.iter().enumerate() {
                if shape.relevance==0. || shape.flags&0x40!=0 {continue;}
                let point=|n:usize| {
                    let at=(target.id*biped.targets.len()+i)*2+n;
                    if let Some(&p)=markers.get(at){return p;}
                    let p=shape.points[n].bind;
                    target.body.pos+Vec3::new(cos*p.x-sin*p.y,sin*p.x+cos*p.y,
                        p.z*target.body.height(biped)/biped.standing_height)
                };
                let center=point(0);
                let axis=(shape.points.len()==2).then(||point(1)-center);
                consider(target.id,friendly,shape,center,axis,Vec3::new(cos,sin,0.),None);
            }
        }
        for v in &self.vehicles {
            if !v.active() || player.ride.is_some_and(|r|r.handle==v.handle) {continue;}
            let d=&self.vehicle_defs[v.class];
            let friendship=self.vehicle_friendship(owner,v,d);
            for (marker,m) in d.targets.iter().enumerate() {
                let friendly=if m.teamless {false} else if let Some(f)=friendship {f} else {continue};
                let shape=&m.shape;
                let center=v.world(shape.points[0].bind);
                let axis=(shape.points.len()==2).then(||v.world(shape.points[1].bind)-center);
                consider(self.units.len()+v.handle as usize,friendly,shape,center,axis,
                    rotate(v.rot,m.forward),Some(VehicleTarget{handle:v.handle,marker}));
            }
        }
        best
    }

    // weapon_owner_autoaimed_on_lockable_target. An ordinary red reticle
    // can still be partial or on an unflagged marker (e.g. a passenger).
    pub fn auto_lock(&self,owner:usize,def:&WeaponDef,inst:&WeaponInstance,eye:Vec3,look:Vec3)->Option<VehicleTarget> {
        let sight=Sight{primary:&def.aim_assist, secondary:None, magnification:1.,
            eye,look, flags:if inst.lock_target.is_some(){8}else{0x20}};
        let selected=self.select_target(owner,&sight,&[])?;
        if selected.score.friendly!=0 || selected.score.primary<1. || selected.flags&1==0 {
            return None;
        }
        selected.vehicle
    }
}

impl Simulation {
    fn view_weapon(&self)->Option<(&WeaponDef,&WeaponInstance)> {
        if let Some((vi,slot))=self.seat_of(self.local) {
            let v=&self.vehicles[vi];
            let seat=&self.vehicle_defs[v.class].seats[slot];
            if seat.flags & 0x20==0 {
                return Some((self.sandbox.mounts.get(&seat.weapon)?,v.weapons[slot][0].as_ref()?));
            }
        }
        let primary=&self.units[self.local].primary;
        Some((&self.sandbox.weapons[primary.weapon_idx],primary))
    }

    pub fn hud_lock(&self)->Option<VehicleTarget> {
        if !self.units[self.local].alive {return None;}
        let target=if let Some((vi,slot))=self.seat_of(self.local).filter(|&(vi,slot)|
            self.vehicle_defs[self.vehicles[vi].class].seats[slot].flags&0x20==0) {
            self.vehicles[vi].weapons[slot].iter().flatten().find_map(|inst|inst.lock_target)?
        } else {
            self.units[self.local].primary.lock_target?
        };
        self.target_vehicles().lookup(target).map(|_|target)
    }

    /// The HUD uses the rendered target transforms. A headless match can use
    /// the same model targets in the bind pose. Neither changes the simulation.
    pub fn view_reticle(&self, eye: Vec3, forward: Vec3, markers: &[Vec3]) -> u32 {
        self.view_sight(eye,forward,markers,&mut None)
    }

    pub fn view_sight(&self, eye: Vec3, forward: Vec3, markers: &[Vec3], distance: &mut Option<f32>) -> u32 {
        self.view_sight_and_player(eye, forward, markers, distance, &mut -1)
    }

    pub(crate) fn view_player_target(&self, eye: Vec3, forward: Vec3) -> i32 {
        let mut target=-1;
        self.view_sight_and_player(eye,forward,&[],&mut None,&mut target);
        target
    }

    fn view_sight_and_player(&self, eye: Vec3, forward: Vec3, markers: &[Vec3],
                              distance: &mut Option<f32>, target: &mut i32) -> u32 {
        *distance=None;
        let player = &self.units[self.local];
        if !player.alive {return 0;}
        let Some((def,hand))=self.view_weapon() else {return 0};
        let personal=std::ptr::eq(hand,&player.primary);
        // Melee eligibility belongs to the next simulation action, not a
        // render-time test against a moving model marker.
        if def.is_sword {return u32::from(self.red_reticle);}
        if (player.zoom.level == -1 && def.flags & (1 << 5) != 0)
            || (def.is_melee_only && !hand.has_ammo(def)) { return 0; }
        // weapons.cpp::weapon_is_charged_plasma_pistol uses trigger state 2.
        let charged = def.tracking_type==2 && hand.charging &&
            def.triggers.first().is_some_and(|t| t.behavior == 2 &&
                hand.charge_ticks >= (t.charging_time * TICK_HZ).round() as u16);
        let sight=crate::source::Sight {
            primary:&def.aim_assist,
            secondary:player.dual.as_ref().filter(|_|personal).map(|w| &self.sandbox.weapons[w.weapon_idx].aim_assist),
            magnification: if personal {player.zoom.magnification} else {1.},
            eye,look:forward,
            flags:if charged {0x10} else if hand.lock_target.is_some(){8} else if def.automatic_lock() {0x20} else {0},
        };
        let Some(Candidate{score:best,flags:selected_flags,vehicle})=self.select_target(self.local,&sight,markers) else {return 0};
        // chud.cpp::study_autoaim and update, 2664–2680. The meter uses
        // object_get_origin, not the marker center or a scenery intersection.
        if best.friendly!=0 || best.primary>0. || best.secondary>0. {
            let origin=match vehicle {
                Some(target)=>self.target_vehicles().lookup(target).map(|(v,_)|v.pos),
                None=>self.units.get(best.index as usize).map(|u|u.body.pos),
            };
            *distance=origin.map(|p|(p-eye).len());
            if vehicle.is_none() && origin.is_some() { *target=best.index as i32; }
        }
        // player_aim_assist_compute and chud.cpp::chud_compute_autoaim_flags.
        // unit_control.h aliases lock_amount and primary_autoaim_level.
        if best.friendly != 0 {return 2;}
        if best.primary <= 0. && best.secondary <= 0. {return 0;}
        let full=best.primary>=1.;
        let lock=full && charged && best.flags & 2 != 0;
        let head=full && !lock && selected_flags & 4 != 0;
        1 | (u32::from(head)<<2) | (u32::from(lock)<<3)
    }

}
