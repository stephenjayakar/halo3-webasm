//! Presentation events from the supplied projectile_collision and
//! material_effect_find_effects calls. No surface selection happens in JS.
use crate::bvh::{CollisionMesh, CollisionTri, RaycastHit};
use crate::impact_materials::{ImpactOutcome, ImpactRequest};
use crate::math::Vec3;
use crate::sandbox::CompiledSandbox;
use crate::weapons::Projectile;

/// Typed views of these 20 words are consumed by web/src/surface_hits.js.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct SurfaceHit {
    pub position: Vec3,
    pub normal: Vec3,
    pub direction: Vec3,
    pub scale: f32,
    pub tick: u32,
    pub seed: u32,
    /// Index in impact_materials.effects, or u32::MAX for a sound-only contact.
    pub effect: u32,
    pub material: i32,
    pub projectile: u32,
    pub instance: u32,
    pub effect_type: i32,
    pub scale_b: f32,
    /// Ordered material impulse handles returned by projectile_collision.
    pub impulses: [u16; 3],
    /// Bit 0 delegates destruction audio to the model's full cue. Bit 1
    /// marks mobile contacts which cannot receive static BSP decals.
    /// Bit 2 marks a live binding whose pose is refreshed by follow().
    pub flags: u16,
}
const _: () = assert!(std::mem::size_of::<SurfaceHit>() == 80);

fn coords(p: Vec3) -> [f32; 3] {
    [p.x, p.y, p.z]
}
fn point([x, y, z]: [f32; 3]) -> Vec3 {
    Vec3::new(x, y, z)
}
fn projectile_seed(id: u32, bounce_count: u8) -> u32 {
    let mut x = id.wrapping_add(u32::from(bounce_count).wrapping_mul(0x9E37_79B9));
    x ^= x >> 16;
    x = x.wrapping_mul(0x85EB_CA6B);
    x ^= x >> 13;
    x = x.wrapping_mul(0xC2B2_AE35);
    x ^= x >> 16;
    x.max(1)
}

pub fn resolve(
    sandbox: &CompiledSandbox,
    p: &Projectile,
    tri: &CollisionTri,
    hit: RaycastHit,
    tick: u32,
    events: &mut Vec<SurfaceHit>,
) -> ImpactOutcome {
    let req = ImpactRequest {
        projectile_index: p.def_idx,
        tri_instance: tri.instance,
        tri_material_id: tri.material_id,
        tri_flags: tri.flags,
        position: coords(hit.pos),
        prev_position: coords(p.prev_pos),
        normal: coords(hit.normal),
        velocity: coords(p.vel),
        damage_scale: p.damage_scale,
        collision_count: p.bounce_count,
        timer_started: p.fuse_started,
        // Browser projectile handles give every shot its own deterministic
        // effect stream. The visual pool never advances the match RNG.
        rng_seed: projectile_seed(p.id, p.bounce_count),
        ..Default::default()
    };
    emit(sandbox, &req, tick, events)
}

/// Resolve against the same shield/armor or chassis struck by the weapon.
/// The simulation already owns object damage, anchoring and movement.
pub(crate) fn object_contact(
    sandbox: &CompiledSandbox,
    p: &mut Projectile,
    contact: crate::impact_materials::ContactDamage,
    position: Vec3,
    normal: Vec3,
    tick: u32,
    events: &mut Vec<SurfaceHit>,
) -> ImpactOutcome {
    let req = ImpactRequest {
        projectile_index: p.def_idx,
        is_object_impact: true,
        override_global_material: Some(contact.material as i16),
        position: coords(position),
        prev_position: coords(p.prev_pos),
        normal: coords(normal),
        velocity: coords(p.vel),
        damage_scale: p.damage_scale,
        collision_count: p.bounce_count,
        timer_started: p.fuse_started,
        rng_seed: projectile_seed(p.id, p.bounce_count),
        check_water_crossing: false,
        ..Default::default()
    };
    let out = sandbox.impact_materials.object_contact(&sandbox.impact_map, &req, &contact);
    p.impact = Some((out.impact_material, out.impact_created));
    let first = events.len();
    publish(sandbox, &req, tick, &out, events);
    for row in &mut events[first..] {
        row.flags |= 2;
    }
    out
}

// An effect bound to the projectile_attach channel becomes visible where
// projectile_collision actually attached this projectile.
pub(crate) fn attachment(p:&Projectile, effect:usize, pos:Vec3, normal:Vec3,
                         tick:u32, events:&mut Vec<SurfaceHit>) {
    events.push(SurfaceHit {
        position:pos, normal, direction:p.vel.normalize_or_zero(),
        scale:1., scale_b:1., tick, seed:projectile_seed(p.id,p.bounce_count),
        effect:effect as u32,material:-1,projectile:p.def_idx as u32,
        instance:p.id,effect_type:-1,impulses:[0;3],flags:2,
    });
}

/// A beam hits the same static surface without producing a moving projectile.
/// Its direction is used by projectile_create_impact_effects, not integrated.
pub fn beam(
    sandbox: &CompiledSandbox,
    projectile_index: usize,
    origin: Vec3,
    direction: Vec3,
    tri: &CollisionTri,
    hit: RaycastHit,
    tick: u32,
    seed: u32,
    events: &mut Vec<SurfaceHit>,
) {
    emit(sandbox, &ImpactRequest {
        projectile_index,
        tri_instance: tri.instance,
        tri_material_id: tri.material_id,
        tri_flags: tri.flags,
        position: coords(hit.pos),
        prev_position: coords(origin),
        normal: coords(hit.normal),
        velocity: coords(direction),
        force_impact_only: true,
        rng_seed: seed,
        ..Default::default()
    }, tick, events);
}

/// projectiles_translate calls projectile_create_water_effects even for a
/// segment ending in open space or at a unit, equipment or dynamic object.
pub fn moving(
    sandbox: &CompiledSandbox, p: &Projectile, end: Vec3, tick:u32,
    events: &mut Vec<SurfaceHit>,
) {
    let req = ImpactRequest {
        projectile_index: p.def_idx,
        position: coords(end),
        prev_position: coords(p.prev_pos),
        velocity: coords(p.vel),
        damage_scale: p.damage_scale,
        rng_seed: projectile_seed(p.id, p.bounce_count),
        ..Default::default()
    };
    if let Some(outcome) = sandbox.impact_materials.water_crossing(&sandbox.impact_map,&req) {
        publish(sandbox,&req,tick,&outcome,events);
    }
}

fn emit(sandbox:&CompiledSandbox, req:&ImpactRequest, tick:u32, events:&mut Vec<SurfaceHit>) -> ImpactOutcome {
    let outcome = sandbox.impact_materials.resolve_impact(&sandbox.impact_map,req);
    publish(sandbox,req,tick,&outcome,events);
    outcome
}

fn publish(sandbox:&CompiledSandbox, req:&ImpactRequest, tick:u32, outcome:&ImpactOutcome, events:&mut Vec<SurfaceHit>) {
    let base = SurfaceHit {
        position: point(req.position),
        normal: point(req.normal),
        direction: point(req.velocity).normalize_or_zero(),
        scale: outcome.effect_scale,
        scale_b: outcome.effect_scale_b,
        effect_type: outcome.effect_type.into(),
        tick,
        seed: outcome.out_rng_seed,
        effect: u32::MAX,
        impulses: [0; 3], flags: 0,
        material: i32::from(outcome.resolved_material),
        projectile: req.projectile_index as u32,
        instance: req.tri_instance,
    };
    // One collision can emit several effects and a separate list of sounds.
    // Carry the impulses on exactly one record, even without a visual effect.
    fn dispatch(events: &mut Vec<SurfaceHit>, mut row: SurfaceHit, effects: impl Iterator<Item = u16>) {
        for effect in effects {
            events.push(SurfaceHit { effect: effect.into(), ..row });
            row.impulses = [0; 3];
        }
        if row.impulses[0] != 0 {
            events.push(row);
        }
    }
    dispatch(events, SurfaceHit {
        position: point(outcome.water_point),
        scale: 1., scale_b: 0., effect_type: -1, // projectile_create_water_effects
        normal: point(outcome.water_normal),
        material: i32::from(sandbox.impact_materials.water_material()),
        impulses: outcome.water_sounds,
        ..base
    }, outcome.water_effect_iter());
    dispatch(events, SurfaceHit { impulses: outcome.sounds, ..base }, outcome.effect_iter());
}

/// Bind projectiles.cpp::projectiles_detonate to the same level geometry as the
/// projectile sweep. The original code selects ground/air/super, checks the
/// hit-effect bit, and clips the effect's forward marker against the surface.
#[allow(clippy::too_many_arguments)]
pub fn detonate(
    sandbox:&CompiledSandbox, world:&CollisionMesh, index:usize,
    origin:Vec3, velocity:Vec3, normal:Vec3, attached:bool, anchored:bool,
    supercombine:bool, last_hit:Option<(i16,bool)>, handle:u32, bounce_count:u8,
    tick:u32, events:&mut Vec<SurfaceHit>,
) -> crate::impact_materials::DetonationEffects {
    let def=&sandbox.projectiles[index];
    let (material,created)=last_hit.unwrap_or((-1,false));
    let request=crate::impact_materials::Detonation{
        origin:coords(origin),velocity:coords(velocity),normal:coords(normal),
        proximity:def.detonation_proximity,projection_offset:def.projection_offset,
        projectile_index:index as i32,seed:projectile_seed(handle,bounce_count),
        attached:attached.into(),anchored:anchored.into(),supercombine:supercombine.into(),
        impact_created:created.into(),impact_material:material,reserved:0,
    };
    let out=sandbox.impact_materials.detonate(&sandbox.impact_map,&request,|start,delta|{
        let delta=point(delta);
        let hit=world.projectile_ray(point(start),delta.normalize_or_zero(),delta.len())?;
        let tri=&world.tris[hit.tri_idx as usize];
        Some((coords(hit.pos),tri.instance,tri.material_id))
    });
    let mut contact = SurfaceHit {
        position: origin, normal, direction: velocity.normalize_or_zero(),
        scale: 1., scale_b: 1., effect_type: -1, tick, seed: request.seed,
        effect: u32::MAX, material: out.material.into(), projectile: index as u32, instance: 0,
        impulses: out.sounds, flags: if attached { 2 } else { 0 },
    };
    for effect in out.effects.into_iter().take_while(|&e| e >= 0) {
        let detonation = effect == out.detonation;
        let position = if detonation { point(out.forward_point) } else { origin };
        // The material sound is at the contact, even when a near-surface
        // detonation marker was projected away from the wall.
        if position != origin && contact.impulses[0] != 0 {
            events.push(contact);
            contact.impulses = [0; 3];
        }
        events.push(SurfaceHit {
            position,
            direction: if detonation { point(out.forward) } else { contact.direction },
            effect: effect as u32,
            ..contact
        });
        contact.impulses = [0; 3];
    }
    if contact.impulses[0] != 0 {
        events.push(contact);
    }
    out
}

/// Publish just the visual when the model has issued a complete destruction cue.
pub fn model_response(
    sandbox: &CompiledSandbox, effect: &str, position: Vec3, handle: u32, tick: u32,
    events: &mut Vec<SurfaceHit>,
) {
    let first = events.len();
    burst(sandbox, effect, position, Vec3::UP, handle, tick, events);
    for event in &mut events[first..] {
        event.flags |= 1;
    }
}

/// Direct effect_new calls (damage section transitions, state changes and
/// objective events). These have no projectile, material response or hit
/// triangle. Preserve the binding and publish once on the originating tick.
pub fn burst(
    sandbox: &CompiledSandbox, key: &str, position: Vec3, direction: Vec3,
    handle: u32, tick: u32, events: &mut Vec<SurfaceHit>,
) {
    let mut publish = |effect: u32| {
        events.push(SurfaceHit {
            position,
            normal: Vec3::UP,
            direction,
            scale: 1., scale_b: 1., effect_type: -1,
            tick,
            seed: projectile_seed(handle.wrapping_add(tick), effect as u8),
            effect,
            material: -1,
            projectile: u32::MAX,
            impulses: [0; 3], flags: 0,
            instance: handle,
        });
    };
    if let Some(ids) = sandbox.burst_effects.get(key) {
        for &id in ids { publish(id); }
    } else if !key.is_empty() {
        // Scenery and vehicle definitions hold the model tag path directly.
        if let Some(effect) = sandbox.impact_materials.effect_index(key) { publish(effect); }
    }
}
