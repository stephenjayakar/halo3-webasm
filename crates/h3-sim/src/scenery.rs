//! Map damage sections and their delayed destruction responses.
//! objects/damage.cpp: apply_body_damage_to_damage_section,
//! damage_update_section_damage, damage_handle_section_response.
use crate::{
    bvh::{CollisionMesh, TRI_FLAG_DISABLED},
    clock::TICK_HZ,
    damage::radial_damage_scale,
    data::{Placement, SandboxData},
    game::Simulation,
    math::Vec3,
    sandbox::{resolve_armor_multiplier, CompiledSandbox, Flash},
    weapons::{apply_radial_damage, ProjectileStepEvents, TransientVfx, UnitSnapshot, VfxKind},
};
use serde::Deserialize;

#[derive(Deserialize, Debug)]
struct Response {
    center: Vec3,
    instances: Vec<u32>,
    maximum: f32,
    material: String,
    direct_material: String,
    effect: String,
    visual: String,
    delay: f32,
    threshold: f32,
    threshold_delay: f32,
    stun: f32,
    recharge: f32,
}

#[derive(Debug)]
pub struct Scenery {
    response: Response,
    pub center: Vec3,
    pub vitality: f32,
    pub respawn_tick: Option<u32>,
    pub due: Option<u32>,
    last_hit: u32,
    owner: usize,
    damage: usize,
    flash: Flash,
    respawn: u32,
    pub(crate) triangles: Vec<usize>,
    multipliers: Vec<f32>,
    direct_multipliers: Vec<f32>,
}

fn ticks(seconds: f32) -> u32 {
    (seconds * TICK_HZ).round() as u32
}

pub fn material_multipliers(
    data: &SandboxData,
    sandbox: &CompiledSandbox,
    material: &str,
) -> Vec<f32> {
    sandbox
        .damage_effects
        .iter()
        .map(|d| {
            let tag = &data.tags[&d.path];
            resolve_armor_multiplier(
                data,
                1,
                tag["general_damage"].as_str(),
                tag["specific_damage"].as_str(),
                material,
            )
        })
        .collect()
}

impl Scenery {
    pub fn from_placement(
        p: &Placement,
        world: &CollisionMesh,
        data: &SandboxData,
        sandbox: &CompiledSandbox,
    ) -> Result<Self, String> {
        let response: Response = serde_json::from_value(
            p.extra
                .get("damage")
                .ok_or("Missing damage metadata. Rebuild local map assets.")?
                .clone(),
        )
        .map_err(|e| format!("{} damage: {e}", p.id))?;
        let damage = *sandbox
            .dmg_path_to_idx
            .get(&response.effect)
            .ok_or_else(|| format!("Missing {}", response.effect))?;
        let flash = Flash::load(data, &response.visual)
            .ok_or_else(|| format!("Missing {}", response.visual))?;
        let triangles: Vec<_> = world
            .tris
            .iter()
            .enumerate()
            .filter_map(|(i, t)| response.instances.contains(&t.instance).then_some(i))
            .collect();
        if triangles.is_empty() || response.instances.contains(&0) || response.maximum <= 0. {
            return Err(format!("Invalid damage instance for {}", p.id));
        }
        Ok(Self {
            center: response.center,
            vitality: response.maximum,
            respawn_tick: None,
            due: None,
            last_hit: 0,
            owner: 0,
            damage,
            flash,
            respawn: ticks(p.respawn as f32),
            triangles,
            multipliers: material_multipliers(data, sandbox, &response.material),
            direct_multipliers: material_multipliers(data, sandbox, &response.direct_material),
            response,
        })
    }

    pub fn reset(&mut self, world: &mut CollisionMesh) {
        self.vitality = self.response.maximum;
        self.respawn_tick = None;
        self.due = None;
        self.last_hit = 0;
        for &i in &self.triangles {
            world.tris[i].flags &= !TRI_FLAG_DISABLED;
        }
    }

    pub fn render(&self) -> [f32; 2] {
        [
            if self.respawn_tick.is_none() { 1. } else { 0. },
            self.vitality / self.response.maximum,
        ]
    }

    fn hit(
        &mut self,
        owner: usize,
        damage: usize,
        scale: f32,
        sandbox: &CompiledSandbox,
        tick: u32,
    ) {
        let effect = &sandbox.damage_effects[damage];
        if self.respawn_tick.is_some() || effect.shield_only || self.vitality <= 0. {
            return;
        }
        let amount = effect.damage_upper[1].max(effect.damage_lower) * scale;
        if amount <= 0. {
            return;
        }
        self.vitality = (self.vitality - amount).max(0.);
        self.last_hit = tick;
        let delay = if self.vitality == 0. {
            self.response.delay
        } else if self.vitality <= self.response.threshold * self.response.maximum {
            self.response.threshold_delay
        } else {
            return;
        };
        let deadline = tick + ticks(delay);
        if self.due.is_none_or(|t| deadline < t) {
            self.due = Some(deadline);
            self.owner = owner;
        }
    }

    fn visible_from(&self, origin: Vec3, world: &CollisionMesh) -> bool {
        let d = self.center - origin;
        world
            .raycast(origin, d.normalize_or_zero(), d.len())
            .is_none_or(|hit| {
                self.response
                    .instances
                    .contains(&world.tris[hit.tri_idx as usize].instance)
            })
    }
}

// Consume the same impacts and radial events as the unit damage pass. Process
// cascades until no response can fire this tick. Each object can fire only once.
pub fn update(
    sim: &mut Simulation,
    units: &[UnitSnapshot],
    events: &mut ProjectileStepEvents,
    tick: u32,
) {
    if sim.scenery.is_empty() {
        return;
    }
    for object in &mut sim.scenery {
        if object.respawn_tick.is_some_and(|t| tick >= t) {
            object.reset(&mut sim.world);
        }
        if object.respawn_tick.is_some() {
            continue;
        }
        let r = &object.response;
        if r.recharge > 0. && tick > object.last_hit + ticks(r.stun) && object.due.is_none() {
            object.vitality = (object.vitality + r.maximum / (r.recharge * TICK_HZ)).min(r.maximum);
        }
        for &(instance, owner, damage, scale) in &events.contacts {
            if object.response.instances.contains(&instance) {
                object.hit(owner, damage, scale * object.direct_multipliers[damage], &sim.sandbox, tick);
            }
        }
    }
    let mut seen = 0;
    loop {
        for &(origin, owner, idx) in &events.blasts[seen..] {
            let damage = &sim.sandbox.damage_effects[idx];
            for target in &mut sim.scenery {
                let dist = target.center.dist(origin);
                if target.respawn_tick.is_none()
                    && dist <= damage.radius[1]
                    && target.visible_from(origin, &sim.world)
                {
                    target.hit(
                        owner,
                        idx,
                        radial_damage_scale(damage, dist) * target.multipliers[idx],
                        &sim.sandbox,
                        tick,
                    );
                }
            }
        }
        seen = events.blasts.len();
        for obj in &mut sim.scenery {
            if !obj.due.is_some_and(|t| t <= tick) {
                continue;
            }
            obj.due = None;
            obj.respawn_tick = Some(if obj.respawn == 0 {
                u32::MAX
            } else {
                tick + obj.respawn
            });
            for &id in &obj.triangles {
                sim.world.tris[id].flags |= TRI_FLAG_DISABLED;
            }
            apply_radial_damage(
                obj.center,
                obj.owner,
                Some("Explosion"),
                &sim.sandbox.damage_effects[obj.damage],
                &sim.sandbox.biped,
                &sim.sandbox,
                &sim.world,
                &mut sim.equipments,
                units,
                &mut sim.vits_buf,
                sim.mode,
                tick,
                events,
            );
            events
                .audio_events
                .push(("cov_damage_large".into(), obj.center));
        crate::surface_hits::model_response(&sim.sandbox, &obj.response.visual, obj.center,
            obj.response.instances[0], tick, &mut events.surface_hits);
            sim.vfx.push(TransientVfx {
                kind: VfxKind::Explosion,
                pos: obj.center,
                end_pos: obj.center,
                color: obj.flash.color,
                radius: obj.flash.radius,
                ttl: obj.flash.lifetime,
                max_ttl: obj.flash.lifetime,
            });
        }
        if seen == events.blasts.len() {
            break;
        }
    }
}
