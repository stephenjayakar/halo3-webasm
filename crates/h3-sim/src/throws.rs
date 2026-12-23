//! Unit motor callbacks for the two throw tracks. Objects owned by the
//! initiating unit turn into world objects only on the authored release key.

use super::{
    throw_grenade, BipedBody, DeployedEquipment, MeleeState, Simulation, Vec3,
    BTN_EQUIP, BTN_GRENADE,
};

extern "C" {
    fn h3_throw_update(gear:bool, phase:i32, elapsed:i32, release:i32, playing:bool)->i32;
    fn h3_grenade_origin(eye:*const Vec3, direction:*const Vec3, offset:*const Vec3, out:*mut Vec3);
    fn h3_throw_inherited(velocity:*const Vec3, ground:*const Vec3, direction:*const Vec3, out:*mut Vec3);
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Throw {
    pub(super) gear: bool,
    phase: u8,
    item: usize,
    duration: u16,
    elapsed: u16,
    release: u16,
}

fn inherited_velocity(body:&BipedBody, direction:Vec3)->Vec3 {
    let mut out=Vec3::ZERO;
    let ground=if body.grounded { &body.ground_normal as *const Vec3 } else { std::ptr::null() };
    // SAFETY: repr(C) vectors are borrowed only during this call. No early
    // mover velocity is available from a static world.
    unsafe {h3_throw_inherited(&body.vel,ground,&direction,&mut out);}
    out
}

impl Simulation {
    // weapon_actions.cpp::unit_action_throw_grenade_submit and
    // players.cpp::player_try_to_use_equipment read the motor channel key.
    // Its duration can differ from the accompanying first-person animation.
    pub(super) fn start_throw(&mut self, i:usize) -> bool {
        let unit=&self.units[i];
        let gear=unit.input.pressed(BTN_EQUIP) && unit.equipment.is_some();
        if !gear && !unit.input.pressed(BTN_GRENADE) {return false;}
        let def=&self.sandbox.weapons[unit.primary.weapon_idx];
        if unit.primary.charging || (def.flags & (1<<6) != 0 && (!gear || def.aim_assist.secondary_flags & 2 == 0)) {return false;}
        let item=if gear {
            let Some(item)=unit.equipment else {return false;};
            if self.sandbox.equipment[item].is_powerup {return false;}
            item
        } else if unit.grenades[unit.active_grenade]>0 {
            unit.active_grenade
        } else if let Some(which)=unit.grenades.iter().position(|&count|count>0) {
            which
        } else {return false;};
        let name=match (gear,unit.body.crouch_frac>0.5) {
            (true,false)=>"combat_throw_equipment",
            (false,false)=>"combat_throw_grenade",
            (true,true)=>"crouch_throw_equipment",
            (false,true)=>"crouch_throw_grenade",
        };
        let Some(clip)=def.clip(name,false) else {return false;};
        if unit.dual.is_some(){self.drop_dual_weapon(i);}
        let u=&mut self.units[i];
        u.primary.cancel_reload();
        u.melee=MeleeState::default();
        u.zoom.clear_level();
        u.trigger_action(if gear {6} else {5},clip.total);
        u.throw=Some(Throw{
            gear, item, phase:1, elapsed:0, release:clip.primary.unwrap_or(0), duration:clip.total
        });
        true
    }

    pub(super) fn step_throw(&mut self,i:usize)->bool {
        let Some(mut t)=self.units[i].throw.take() else {return false;};
        // Run the original unit_action_throw_grenade_update/player_teleport
        // switches. Their engine callbacks map to attach/release/retire.
        let event=unsafe { h3_throw_update(t.gear, i32::from(t.phase), i32::from(t.elapsed),
            i32::from(t.release), t.elapsed<t.duration) };
        t.elapsed+=1;
        match event {
            1=>{
                let u=&mut self.units[i];
                if t.gear {
                    if u.equipment!=Some(t.item) {return false;}
                    u.equipment=None;
                } else {
                    if u.grenades[t.item]==0 {return false;}
                    u.grenades[t.item]-=1;
                    if u.grenades[t.item]==0 {
                        if let Some(next)=u.grenades.iter().position(|&n|n>0) {u.active_grenade=next;}
                    }
                }
                t.phase=2;
            }
            2=>{
                self.release_throw(i,t);
                t.phase=3;
            }
            3=>return false,
            _=>{}
        }
        self.units[i].throw=Some(t);
        true
    }

    pub(super) fn interrupt_throw(&mut self,i:usize) {
        if let Some(t)=self.units[i].throw.take() {
            if t.phase==2 {self.release_throw(i,t);}
        }
    }

    fn release_throw(&mut self,i:usize,t:Throw) {
        let u=&self.units[i];
        let eye=u.body.eye_pos(&self.sandbox.biped);
        let aim=u.body.forward_dir();
        let inherited=inherited_velocity(&u.body,aim);
        if !t.gear {
            let mut origin=eye;
            unsafe {h3_grenade_origin(&eye,&aim,&self.sandbox.biped.grenade_origin,&mut origin);}
            if throw_grenade(t.item,i,u.team,origin,aim,&self.sandbox,&mut self.projectiles,&mut self.next_id).is_some() {
                self.projectiles.last_mut().unwrap().vel+=inherited;
                let key = format!("grenade_throw/{}", t.item);
                self.emit_unit_audio(i, &key, origin, 0.75);
            }
            self.units[i].vit.camo.action(true);
            return;
        }

        // players.cpp::player_throw_equipment and
        // vehicle_type_human_plane.cpp::vehicle_type_human_plane_find_exit_point.
        // Use the world's sphere-sized capsule query for the final clearance.
        let def=&self.sandbox.equipment[t.item];
        let horizontal=u.body.horizontal_forward();
        let forward=if matches!(def.spawn_type,1|2) {horizontal} else {aim};
        let origin=if matches!(def.spawn_type,0|1) {eye} else {u.body.pos};
        let target=origin+forward*def.spawn_radius+Vec3::UP*def.spawn_height;
        let r=if def.spawn_area>0.0 {def.spawn_area} else {0.1};
        let center=u.body.pos+Vec3::UP*(u.body.eye_height(&self.sandbox.biped)*0.5);
        let resolved=self.world.resolve_capsule(center-Vec3::UP*r,target-center,r,2.0*r,1.0,0.0);
        let result=resolved.feet+Vec3::UP*r;
        let pos=if result.dist(target)>3.0*r {center} else {result};
        let id=self.next_id;
        self.next_id=self.next_id.wrapping_add(1);
        self.equipments.push(DeployedEquipment {
            id,activation_tick:self.sim_tick as i32,equip_idx:t.item,owner:i,team:u.team,pos,
            vel:aim*def.spawn_velocity+inherited,forward:horizontal,age:0.0,
            duration:def.duration,arm_time:def.arm_time,
            shield_hp:def.shield_health,body_hp:if def.body_health>0.0 {def.body_health} else {100.0},
            grounded:false,tripmine_ticks:0,turret_cooldown:0.0,turret_emitting:false,pulse_cooldown:0.0,alive:true,
        });
        let cue=def.id.clone();
        self.emit_unit_audio(i,&cue,pos,0.85);
    }
}
