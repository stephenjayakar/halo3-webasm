//! Datum/pack adapter for the original equipment slots and CHUD motion sensor.
//! The 30 Hz sensor owns its history even when the browser skips HUD frames.

use crate::data::SandboxData;
use crate::game::Simulation;
use crate::jammer::{JammerTagConfig, MotionSensorSystem, SensorDrawQuad, SensorEntity, SensorViewer,
    DUAL_ERROR_FIRE_TICKS, MAX_DRAW_QUADS};

// Different object types have independent handles in H3RF. Keep their identities
// disjoint and stable across despawns, including the seeded jammer orbit.
const VEHICLES: i32 = 1 << 24;
const EQUIPMENT: i32 = 2 << 24;

pub(crate) struct Tracker {
    pub sensor: MotionSensorSystem,
    pub quads: Vec<SensorDrawQuad>,
    entities: Vec<SensorEntity>,
    setting: i32,
    range: i32,
    grace: i32,
}

impl Tracker {
    pub fn new(data:&SandboxData) -> Self {
        let traits=&data.traits["default"]["sensor traits"][0];
        let grace=data.slayer["respawn options"][0]["respawn player traits duration"].as_i64().unwrap_or_default();
        Self {
            sensor: MotionSensorSystem::new(data.motion_sensor),
            quads: Vec::with_capacity(MAX_DRAW_QUADS),
            entities: Vec::with_capacity(64),
            setting: traits["motion tracker settings"].as_i64().unwrap_or_default() as i32,
            range: traits["motion tracker range"].as_i64().unwrap_or_default() as i32,
            // players.cpp::players_spawn_grace_period_seconds and players_spawn_seconds_as_ticks.
            grace: grace.max(1) as i32 * crate::clock::TICK_HZ as i32,
        }
    }
    pub fn clear(&mut self) {
        self.sensor=MotionSensorSystem::new(self.sensor.chud_config());
        self.entities.clear();
        self.quads.clear();
    }
}

impl Simulation {
    pub(crate) fn step_motion_sensor(&mut self) {
        let tick=self.sim_tick as i32;
        let teams = self.has_teams();
        let radar=&mut self.tracker;
        let cfg=&self.sandbox.biped;
        let me=&self.units[self.local];
        // In a non-team variant players have individual game-team indices.
        // The controller's player masks describe alliances, which may change
        // on conversion, even though both sides score individually.
        let player_team = |u: &crate::game::Unit| if teams { u.team } else { u.id as i32 };
        let mut viewer=SensorViewer::multiplayer_default(self.local as i32, player_team(me), me.body.yaw, teams, cfg.sneak_forward);
        if let Some(m)=self.stock.as_ref().filter(|_| !teams) {
            viewer.friendly_players = !m.frame.players[self.local].enemies as u16;
        }
        viewer.motion_tracker_mode=me.vit.resolved.map_or(radar.setting, |v| i32::from(v.motion_tracker_mode));
        viewer.motion_tracker_range_enum=me.vit.traits.as_ref()
            .map(|t| i32::from(t.sensors.motion_tracker_range))
            .filter(|&range| range != 0).unwrap_or(radar.range);
        radar.sensor.begin_tick(tick);
        let entities=&mut radar.entities;
        entities.clear();
        for u in &self.units {
            let elapsed=self.sim_tick.saturating_sub(u.last_fired_tick);
            let fire=if u.last_fired_tick==0 {0} else {u32::from(DUAL_ERROR_FIRE_TICKS).saturating_sub(elapsed) as u8};
            let throw=matches!(u.action_kind,5|6) && u.action_ticks>0;
            let mut e=SensorEntity::player_biped(u.id as i32,u.id as i32,player_team(u),
                u.body.pos,u.body.eye_pos(cfg),u.body.vel,u.body.crouch_frac>0.0,u.alive,
                [fire,0],if throw {2} else {0},(radar.grace-(tick-u.spawn_tick)).max(0));
            if u.ride.is_some() && u.id != self.local {
                // The vehicle is tracked as a single unit with the active
                // gunner/driver's allegiance. Preserve the rider for team lookup.
                e.object_flags|=crate::jammer::OBJECT_FLAG_HIDDEN;
            }
            entities.push(e);
        }
        for eq in &mut self.equipments {
            let d=&self.sandbox.equipment[eq.equip_idx];
            if d.id!="jammer" {continue;}
            let tag=JammerTagConfig{arm_time:d.arm_time,noise_radius:d.noise_radius,
                noise_count:i32::from(d.noise_count),flash_radius:d.flash_radius,self_destruct_time:d.duration};
            let id=EQUIPMENT|eq.id as i32;
            let center=eq.damage_proxy(d).map_or(eq.pos,|body|body.center());
            let dead=!eq.alive||eq.body_hp<=0.;
            let expired=radar.sensor.update_jammer_equipment(tick,id,center,eq.activation_tick,dead,tag);
            if expired {
                eq.body_hp=0.;
                eq.alive=false;
            }
            entities.push(SensorEntity::jammer(id,center,eq.activation_tick,eq.alive,tag));
        }
        self.equipments.retain(|e|e.alive);
        radar.sensor.end_tick_slots();
        for v in self.vehicles.iter().filter(|v|v.active()) {
            let d=&self.vehicle_defs[v.class];
            let mut driver=-1;
            let mut gunner=-1;
            for (seat,&occupant) in d.seats.iter().zip(&v.occupants) {
                let Some(ui)=occupant else{continue};
                if seat.driver {driver=ui as i32;}
                else if seat.gunner {gunner=ui as i32;}
            }
            let team=self.units.get(if gunner>=0 {gunner} else {driver} as usize).map_or(-1,player_team);
            entities.push(SensorEntity::vehicle(VEHICLES|v.handle as i32,team,v.center(d),
                v.velocity,driver,gunner,true,d.blip_size));
        }
        if me.alive {
            radar.sensor.update_sensor(tick,&viewer,entities);
        } else {
            radar.quads.clear();
        }
    }
}
