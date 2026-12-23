//! Translate the two equipped inventory slots into the bot SDK's tag views.
//! Combat scoring, ranges, emergency swaps, hold bonuses and idle magazine
//! maintenance run in port/sdk/bots/combat.h and port/app/features/mp_bots.cpp.
use crate::{ammo_traits::{effective_age, WeaponAmmoSpec, WeaponAmmoState}, bots::BotUnitView,
    clock::{DT,TICK_HZ}, sandbox::{CompiledSandbox, WeaponDef}, weapons::WeaponInstance};

#[derive(Default)]
#[repr(C)]
struct DefInput {
    flags:u32,
    reporting:i32,
    barrel_reporting:i32,
    trigger:i32,
    secondary_action:i32,
    projectiles:i32,
    headshot:i32,
    magazines:i32,
    mode_weapon:i32,
    zoom_levels:i32,
    zoom_min:f32,
    zoom_max:f32,
    autoaim_range:f32,
}
impl DefInput {
    fn read(def:&WeaponDef,sb:&CompiledSandbox)->Self {
        let trigger=def.triggers.first();
        let barrel=def.barrels.first();
        let headshot=barrel.and_then(|b|b.projectile).map_or(-1,|i| {
            let p=&sb.projectiles[i];
            i32::from(p.impact_damage.is_some_and(|d|sb.damage_effects[d].headshot))
        });
        Self{
            flags:def.flags,reporting:def.reporting_type,barrel_reporting:def.barrel_reporting_type,
            trigger:trigger.map_or(-1, |t|t.behavior.into()),
            secondary_action:trigger.map_or(0,|t|t.secondary_action),
            projectiles:barrel.map_or(0,|b|b.projectiles_per_shot.into()),headshot,
            magazines:def.magazines.len() as i32, mode_weapon:def.multiplayer_type as i32,
            zoom_levels:def.zoom_levels as i32,zoom_min:def.zoom_range[0],zoom_max:def.zoom_range[1],
            autoaim_range:def.aim_assist.autoaim_range,
        }
    }
}

#[repr(C)]
#[derive(Default)]
struct Inventory {
    def:DefInput,
    id:i32,
    loaded:i32,
    reserve:i32,
    hot:i32,
    charging:i32,
    age:f32,
    heat:f32,
}
impl Inventory {
    fn read(gun:&WeaponInstance,def:&WeaponDef,sb:&CompiledSandbox)->Self {
        Self{def:DefInput::read(def,sb),id:gun.weapon_idx as i32,loaded:gun.mag_loaded,
            reserve:gun.reserve,hot:gun.overheated.into(),charging:gun.charging.into(),
            age:effective_age(&WeaponAmmoSpec::from_weapon_def(def),
                &WeaponAmmoState::from_instance(gun,def,gun.infinite_ammo)),heat:gun.heat}
    }
}
#[repr(C)]
struct Input {
    slots:[Inventory;2],
    have_second:i32,tick:i32,last_seen:i32,visible:i32,target:i32,mounted:i32,cluster:i32,parent:i32,
    dt:f32,range:f32,shields:f32,vehicle_radius:f32,vehicle_vitality:f32,
}
const _:()=assert!(std::mem::size_of::<Input>()==212);

#[derive(Clone,Copy,Debug)]
#[repr(C)]
pub(crate) struct Memory {
    weapon:i32,swap_until:i32,combo_target:i32,combo_until:i32,
}
impl Default for Memory {
    fn default()->Self{Self{weapon:-1,swap_until:0,combo_target:-1,combo_until:0}}
}
extern "C" {
    fn h3_bot_loadout(info:&Input,state:&mut Memory)->i32;
    fn h3_bot_weapon_profile(info:&DefInput,kind:&mut i32,report:&mut i32,precision:&mut i32,red:&mut f32);
    fn h3_bot_combo_release(state:&mut Memory,target:i32,tick:i32,dt:f32);
}
pub(crate) fn profile(def:&WeaponDef,sb:&CompiledSandbox)->(i32,i32,bool,f32){
    let (mut kind,mut report,mut precision,mut red)=(0,0,0,0.);
    unsafe{h3_bot_weapon_profile(&DefInput::read(def,sb),&mut kind,&mut report,&mut precision,&mut red)}
    (kind,report,precision!=0,red)
}
impl Memory {
    pub(crate) fn select(&mut self, me:&BotUnitView<'_>,sb:&CompiledSandbox,
        target:Option<(&BotUnitView<'_>,f32,i32)>,last_seen:u32,tick:u32)->bool{
        let gun=me.active_weapon;
        let primary=Inventory::read(gun,me.active_def,sb);
        let secondary=me.secondary_weapon.map(|(gun,def)|Inventory::read(gun,def,sb));
        let mut input=Input{
            have_second:secondary.is_some().into(),slots:[primary,secondary.unwrap_or_default()],
            tick:tick as i32,last_seen:last_seen as i32,visible:target.is_some().into(),target:-1,
            mounted:0,cluster:0,parent:if me.mounted.is_some(){0}else{-1},dt:DT,range:0.,shields:0.,
            vehicle_radius:0.,vehicle_vitality:0.,
        };
        if let Some((enemy,distance,cluster))=target{
            input.target=enemy.id as i32;
            input.range=distance;
            input.shields=enemy.shield;
            input.cluster=cluster;
            if let Some((r,hp))=enemy.mounted{
                input.mounted=1;
                input.vehicle_radius=r;
                input.vehicle_vitality=hp;
            }
        }
        unsafe{h3_bot_loadout(&input,self)==1}
    }
    pub(crate) fn release_combo(&mut self, target:usize, tick:u32){
        unsafe{h3_bot_combo_release(self,target as i32,tick as i32,DT)}
    }
}
pub(crate) fn full_charge(me:&BotUnitView<'_>)->bool{
    me.active_def.triggers.first().is_some_and(|t|
        me.active_weapon.charge_ticks >= (t.charging_time*TICK_HZ).round().max(1.) as u16)
}