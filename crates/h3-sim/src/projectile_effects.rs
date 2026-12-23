//! Gameplay side of effects.cpp. These events can launch projectiles and
//! cause damage, so their clock always advances with the simulation, even
//! when rendering, particle visibility and audio are disabled.
use crate::clock::DT;
use crate::data::SandboxData;
use crate::math::Vec3;
use crate::sandbox::DamageEffectDef;
use crate::weapons::Projectile;
use serde::Deserialize;

// projectile_attach and projectile_hit_normal_get. The simulation exposes
// the collision parent frame (upright capsule or chassis) at 30 Hz, so both
// the local hit position and its normal can follow the same rigid node.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct Anchor {
    pub position: Vec3,
    pub normal: Vec3,
}

#[derive(Debug, Clone, Copy)]
enum Parent {
    Unit(usize),
    Vehicle(u32),
    Boarding(u32),
}

#[derive(Debug, Clone, Copy)]
pub struct Attachment {
    parent: Parent,
    local: Anchor,
}

unsafe extern "C" {
    fn h3_projectile_attachment(
        inverse: i32,
        origin: *const Vec3,
        axes: *const Vec3,
        input: *const Anchor,
        output: *mut Anchor,
    );
}

impl Anchor {
    fn transform(self, inverse: bool, origin: Vec3, axes: [Vec3; 3]) -> Self {
        let mut result = Anchor::default();
        // SAFETY: all arguments are disjoint stack values, passed by address.
        unsafe {
            h3_projectile_attachment(inverse.into(), &origin, axes.as_ptr(), &self, &mut result)
        };
        result
    }
}
impl Attachment {
    pub(crate) fn unit(u: &UnitSnapshot, position: Vec3, normal: Vec3) -> Self {
        Self {
            parent: Parent::Unit(u.id),
            local: Anchor { position, normal }.transform(
                true,
                u.pos,
                crate::vehicles::axes(Vec3::new(u.yaw, 0., 0.)),
            ),
        }
    }
    pub(crate) fn hull(chassis: &crate::rigid::Chassis, position: Vec3, normal: Vec3) -> Self {
        Self {
            parent: Parent::Vehicle(chassis.instance & !crate::vehicles::INSTANCE),
            local: Anchor { position, normal }.transform(true, chassis.position, chassis.axes),
        }
    }
    pub(crate) fn boarding(handle: u32, marker: Vec3) -> Self {
        Self {
            parent: Parent::Boarding(handle),
            local: Anchor {
                position: marker,
                normal: Vec3::UP,
            },
        }
    }
    pub fn vehicle(&self) -> Option<u32> {
        match self.parent {
            Parent::Vehicle(id) | Parent::Boarding(id) => Some(id),
            Parent::Unit(_) => None,
        }
    }
    pub(crate) fn planted(&self) -> bool {
        matches!(self.parent, Parent::Boarding(_))
    }
    fn biped(&self) -> bool {
        matches!(self.parent, Parent::Unit(_))
    }
    pub(crate) fn sample(
        &self,
        units: &[UnitSnapshot],
        vehicles: &[crate::vehicles::Vehicle],
    ) -> Option<Anchor> {
        let (position, angles) = match self.parent {
            Parent::Unit(id) => {
                let u = units.iter().find(|u| u.id == id && u.alive)?;
                (u.pos, Vec3::new(u.yaw, 0., 0.))
            }
            Parent::Vehicle(id) | Parent::Boarding(id) => {
                let v = vehicles.iter().find(|v| v.handle == id && v.active())?;
                (v.pos, v.rot)
            }
        };
        Some(
            self.local
                .transform(false, position, crate::vehicles::axes(angles)),
        )
    }
}

impl Projectile {
    pub fn attached_unit(&self) -> Option<usize> {
        if let Parent::Unit(id) = self.attachment?.parent {
            Some(id)
        } else {
            None
        }
    }
    pub fn attached_vehicle(&self) -> Option<u32> {
        self.attachment.as_ref()?.vehicle()
    }
    pub fn stuck_to_unit(&self) -> bool {
        self.attachment.as_ref().is_some_and(Attachment::biped)
    }
    pub(crate) fn boarding_charge(&self) -> bool {
        self.attachment.as_ref().is_some_and(Attachment::planted)
    }
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct Fuse {
    timer_rate: f32,
    action_timer_rate: f32,
    supercombine_timer_rate: f32,
    scale_a: f32,
    scale_b: f32,
    supercombine_timer: f32,
    age: i32,
    action: i32,
    flags: u32,
}

#[repr(C)]
struct FuseDefinition {
    timer: [f32; 2],
    boarding_time: f32,
    arming_time: f32,
    super_det_time: f32,
    flags: u32,
    timer_start: i32,
}
const _: () = {
    assert!(size_of::<Fuse>() == 36);
    assert!(size_of::<FuseDefinition>() == 28);
};
unsafe extern "C" {
    fn h3_projectile_timer(
        timer: *mut Fuse,
        def: *const FuseDefinition,
        seed: *mut u32,
        started: i32,
        attached: i32,
        boarding: i32,
    ) -> i32;
}

impl Projectile {
    pub(crate) fn advance_fuse(
        &mut self,
        def: &crate::sandbox::ProjectileDef,
        rng: &mut u64,
    ) -> bool {
        let data = FuseDefinition {
            timer: def.timer,
            boarding_time: def.boarding_time,
            arming_time: def.arming_time,
            super_det_time: def.super_det_time,
            flags: def.flags,
            timer_start: def.detonation_timer_starts.into(),
        };
        let mut seed = *rng as u32;
        let planted = self.boarding_charge();
        let attached = self.attachment.is_some() || self.anchored;
        // SAFETY: see the matching layout assertions in the timer adapter.
        let due = unsafe {
            h3_projectile_timer(
                &mut self.fuse,
                &data,
                &mut seed,
                self.fuse_started.into(),
                attached.into(),
                planted.into(),
            )
        };
        *rng = (*rng & !(u32::MAX as u64)) | seed as u64;
        due != 0
    }
}

const MAX_EVENTS: usize = 8;
const MAX_PARTS: usize = 24;

#[derive(Debug, Deserialize)]
pub struct Pack {
    attachments: Vec<[usize; 2]>,
    definitions: Vec<Definition>,
    flight: Vec<FlightBinding>,
}

#[derive(Debug, Deserialize)]
struct Definition {
    effect: usize,
    flags: u32,
    seed: u32,
    angular: i32,
    radial: i32,
    exponent: f32,
    spread: f32,
    events: Vec<Event>,
    parts: Vec<Part>,
}

#[derive(Debug, Copy, Clone, Default, Deserialize)]
#[repr(C)]
struct Event {
    first: i32,
    count: i32,
    delay: [f32; 2],
    duration: [f32; 2],
}

#[derive(Debug, Copy, Clone, Default, Deserialize)]
#[repr(C)]
struct Part {
    damage: i32,
    index: i32,
    flags: i32,
    marker: i32,
    velocity: [f32; 2],
    angle: f32,
    offset: [f32; 3],
}

#[derive(Debug, Clone, Default)]
#[repr(C)]
struct Input {
    flags: u32,
    seed: u32,
    angular: i32,
    radial: i32,
    exponent: f32,
    spread: f32,
    event_count: i32,
    part_count: i32,
    events: [Event; MAX_EVENTS],
    parts: [Part; MAX_PARTS],
}

#[derive(Debug, Clone)]
pub struct Table {
    effects: Vec<Option<Box<Input>>>,
    attachments: Vec<Option<usize>>,
    detonate_on_range: Vec<bool>,
    flight: Vec<Vec<(String, FlightDefinition)>>,
}
impl Table {
    pub fn compile(
        data: &SandboxData,
        damage_count: usize,
        projectiles: &[crate::sandbox::ProjectileDef],
    ) -> Result<Self, String> {
        let materials = &data.impact_materials;
        let pack = &data.projectile_effects;
        let mut effects = vec![None; materials.effects.len()];
        let mut attachments = vec![None; materials.projectiles.len()];
        for row in &pack.definitions {
            let invalid = || format!("Invalid gameplay effect {}", row.effect);
            let slot = effects.get_mut(row.effect).ok_or_else(invalid)?;
            if slot.is_some()
                || row.flags & 2 == 0
                || row.events.is_empty()
                || row.events.len() > MAX_EVENTS
                || row.parts.len() > MAX_PARTS
                || !(0..=255).contains(&row.angular)
                || !(0..=255).contains(&row.radial)
            {
                return Err(invalid());
            }
            let mut count = 0;
            for e in &row.events {
                if e.first != count
                    || e.count < 0
                    || e.count > MAX_PARTS as i32
                    || e.delay[0] < 0.
                    || e.duration[0] < 0.
                    || e.delay[1] < e.delay[0]
                    || e.duration[1] < e.duration[0]
                {
                    return Err(invalid());
                }
                count += e.count;
            }
            if count as usize != row.parts.len() {
                return Err(invalid());
            }
            for p in &row.parts {
                let limit = match p.damage {
                    0 => materials.projectiles.len(),
                    1 => damage_count,
                    _ => return Err(invalid()),
                };
                if p.index as usize >= limit
                    || !matches!(p.marker, 0 | 1 | 5)
                    || !matches!(p.flags, 0 | 160)
                {
                    return Err(invalid());
                }
            }
            let mut input = Box::new(Input {
                flags: row.flags,
                seed: row.seed,
                angular: row.angular,
                radial: row.radial,
                exponent: row.exponent,
                spread: row.spread,
                event_count: row.events.len() as i32,
                part_count: count,
                ..Default::default()
            });
            input.events[..row.events.len()].copy_from_slice(&row.events);
            input.parts[..row.parts.len()].copy_from_slice(&row.parts);
            *slot = Some(input);
        }
        for &[projectile, effect] in &pack.attachments {
            if effect >= effects.len()
                || projectile >= attachments.len()
                || attachments[projectile].replace(effect).is_some()
            {
                return Err(format!("Invalid attached effect {projectile} -> {effect}"));
            }
        }
        let detonate_on_range = materials
            .projectiles
            .iter()
            .map(|p| {
                [p.detonation_effect_airborne, p.detonation_effect_ground]
                    .into_iter()
                    .any(|id| effects.get(id as usize).is_some_and(Option::is_some))
            })
            .collect();
        let mut flight = vec![Vec::new(); materials.projectiles.len()];
        for binding in &pack.flight {
            let Some(def) = projectiles.get(binding.projectile) else {
                return Err("Invalid projectile binding".into());
            };
            let slot = flight
                .get_mut(binding.projectile)
                .ok_or("Missing flight path")?;
            slot.push((binding.path.to_ascii_lowercase(), binding.compile(def)?));
        }
        Ok(Self {
            flight,
            effects,
            attachments,
            detonate_on_range,
        })
    }
    pub(crate) fn has_range_effect(&self, index: usize) -> bool {
        self.detonate_on_range[index]
    }
    pub(crate) fn attached_damage(&self, index: usize) -> Option<usize> {
        self.attachments[index].filter(|&id| self.effects[id].is_some())
    }

    pub(crate) fn activate(
        &self,
        active: &mut Vec<Active>,
        effect: usize,
        origin: Origin,
        owner: usize,
        team: i32,
        source: &str,
        binding: Option<Attachment>,
    ) {
        if self.effects.get(effect).is_some_and(Option::is_some) {
            active.push(Active {
                effect,
                origin,
                owner,
                team,
                source: source.to_owned(),
                binding,
                previous: origin.position,
                follow_id: None,
                state: State {
                    seed: 0,
                    counter: 0,
                    stage: 0,
                    padding: 0,
                    events: [0; 40],
                },
            });
        }
    }
}

#[derive(Clone, Debug)]
#[repr(C)]
struct State {
    seed: u32,
    counter: u8,
    stage: u8,
    padding: u16,
    events: [u32; 40],
}
#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(crate) struct Origin {
    pub position: Vec3,
    pub forward_point: Vec3,
    pub normal: Vec3,
    pub forward: Vec3,
}
impl Origin {
    pub fn at(position: Vec3, normal: Vec3) -> Self {
        Self {
            position,
            forward_point: position,
            normal,
            forward: normal,
        }
    }
}
#[derive(Debug, Clone)]
pub struct Active {
    effect: usize,
    origin: Origin,
    pub(crate) owner: usize,
    team: i32,
    pub(crate) source: String,
    binding: Option<Attachment>,
    previous: Vec3,
    follow_id: Option<u32>,
    state: State,
}

#[derive(Default, Debug, Copy, Clone)]
#[repr(C)]
pub(crate) struct Action {
    pub damage: i32,
    pub index: i32,
    pub flags: i32,
    pub position: Vec3,
    pub forward: Vec3,
    pub velocity: Vec3,
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub(crate) struct BurnRequest {
    position: Vec3,
    damage: i32,
    owner: i32,
    team: i32,
    radius: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default)]
pub(crate) struct BurnHit {
    pub position: Vec3,
    pub damage: i32,
    pub owner: i32,
    pub team: i32,
    pub target: i32,
    pub weight: f32,
}

const _: () = {
    use std::mem::size_of;
    assert!(size_of::<Input>() == 1184);
    assert!(size_of::<State>() == 168);
    assert!(size_of::<Origin>() == 48);
    assert!(size_of::<Action>() == 48);
    assert!(size_of::<BurnRequest>() == 32);
    assert!(size_of::<BurnHit>() == 32);
};
extern "C" {
    fn h3_gameplay_effect(
        spec: *const Input,
        state: *mut State,
        pose: *const Origin,
        seed: *mut u32,
        dt: f32,
        out: *mut Action,
    ) -> i32;
    fn h3_gameplay_burn(
        requests: *const BurnRequest,
        count: i32,
        targets: *const Vec3,
        n: i32,
        out: *mut BurnHit,
    ) -> i32;
    fn h3_gameplay_damage_cone(
        forward: *const Vec3,
        direction: *const Vec3,
        inner: f32,
        outer: f32,
    ) -> f32;
}

// An event crossing its delay may emit a continuous part at creation
// and again for the remainder of that tick. The importer forbids loops.
pub(crate) type Actions = [Action; MAX_PARTS * 2];

impl Active {
    pub(crate) fn step<'a>(
        &mut self,
        table: &Table,
        units: &[crate::weapons::UnitSnapshot],
        vehicles: &[crate::vehicles::Vehicle],
        seed: &mut u32,
        actions: &'a mut Actions,
    ) -> &'a [Action] {
        self.previous = self.origin.position;
        if let Some(binding) = self.binding {
            if let Some(pose) = binding.sample(units, vehicles) {
                self.origin = Origin::at(pose.position, pose.normal);
            } else {
                self.binding = None;
            }
        }
        let spec = table.effects[self.effect].as_deref().unwrap();
        // SAFETY: Table validates the index partitions, marker IDs, parallel
        // events and part limits. No native addresses survive this call.
        let n = unsafe {
            h3_gameplay_effect(
                spec,
                &mut self.state,
                &self.origin,
                seed,
                DT,
                actions.as_mut_ptr(),
            )
        };
        &actions[..n as usize]
    }
    pub(crate) fn finished(&self) -> bool {
        self.state.stage == 2
    }
    pub(crate) fn launch(&self, a: &Action, next_id: &mut u32) -> Projectile {
        let id = *next_id;
        *next_id = next_id.wrapping_add(1);
        Projectile {
            emitter: 0,
            id,
            def_idx: a.index as usize,
            owner: self.owner,
            team: self.team,
            source_name: self.source.clone(),
            pos: a.position,
            prev_pos: a.position,
            vel: a.velocity,
            age: 0.,
            traveled: 0.,
            phantom_flags: 0,
            fuse_started: false,
            fuse: Default::default(),
            attachment: None,
            anchored: false,
            anchor_normal: Vec3::UP,
            impact: None,
            target: None,
            is_grenade: false,
            owner_predicts: false,
            grenade_idx: None,
            damage_scale: 1.,
            bounce_count: 0,
            alive: true,
        }
    }
    pub(crate) fn sample(&self, a: &Action, def: &DamageEffectDef) -> BurnRequest {
        BurnRequest {
            position: a.position,
            damage: a.index,
            owner: self.owner as i32,
            team: self.team,
            radius: def.radius,
        }
    }
}

pub(crate) fn burns(samples: &[BurnRequest], targets: &[Vec3]) -> Vec<BurnHit> {
    if samples.is_empty() || targets.is_empty() {
        return Vec::new();
    }
    // Each input can form at most one cache entry. Each entry can affect
    // each target at most once, including across automatic cache flushes.
    let mut hits = Vec::with_capacity(samples.len().checked_mul(targets.len()).unwrap());
    unsafe {
        let n = h3_gameplay_burn(
            samples.as_ptr(),
            samples.len().try_into().unwrap(),
            targets.as_ptr(),
            targets.len().try_into().unwrap(),
            hits.as_mut_ptr(),
        );
        assert!(n >= 0 && n as usize <= hits.capacity());
        hits.set_len(n as usize);
    }
    hits
}

pub(crate) fn cone(forward: Vec3, direction: Vec3, dmg: &DamageEffectDef) -> f32 {
    unsafe { h3_gameplay_damage_cone(&forward, &direction, dmg.cone[0], dmg.cone[1]) }
}

// Attached effects receive the actual contact frame. In particular the
// flamethrower and the secondary Firebomb projectiles share one emitter.
pub(crate) fn attach(
    active: &mut Vec<Active>,
    table: &Table,
    p: &Projectile,
    position: Vec3,
    normal: Vec3,
    binding: Option<Attachment>,
    tick: u32,
    hits: &mut Vec<crate::surface_hits::SurfaceHit>,
) -> bool {
    let Some(effect) = table.attached_damage(p.def_idx) else {
        return false;
    };
    crate::surface_hits::attachment(p, effect, position, normal, tick, hits);
    table.activate(
        active,
        effect,
        Origin::at(position, normal),
        p.owner,
        p.team,
        &p.source_name,
        binding,
    );
    if binding.is_some() {
        // Fire can follow a moving parent. Advance the emitter from the live object
        // pose instead of leaving a second, stationary flame on the BSP.
        active.last_mut().unwrap().follow_id = Some(p.id);
        hits.last_mut().unwrap().flags |= 4;
    }
    true
}

use crate::bvh::CollisionMesh;
use crate::damage::{apply_damage, radial_damage_scale, Vitality};
use crate::sandbox::CompiledSandbox;
use crate::weapons::{
    can_damage, check_barrier_hit, DeployedEquipment, ProjectileStepEvents, UnitSnapshot,
};

#[allow(clippy::too_many_arguments)]
pub(crate) fn advance(
    active: &mut Vec<Active>,
    projectiles: &mut Vec<Projectile>,
    next_id: &mut u32,
    seed: &mut u32,
    sandbox: &CompiledSandbox,
    world: &CollisionMesh,
    equipment: &[DeployedEquipment],
    units: &[UnitSnapshot],
    vehicles: &[crate::vehicles::Vehicle],
    vits: &mut [Vitality],
    mode: u32,
    tick: u32,
    events: &mut ProjectileStepEvents,
) {
    if active.is_empty() {
        return;
    }
    let mut actions = [Action::default(); MAX_PARTS * 2];
    let mut samples = Vec::new();
    let mut inflict = |u: &UnitSnapshot,
                       owner: usize,
                       name: &str,
                       dmg: &DamageEffectDef,
                       from: Vec3,
                       scale: f32| {
        if scale <= 0.
            || !u.alive
            || !vits[u.id].alive()
            || (dmg.does_not_hurt_owner && owner == u.id)
            || !can_damage(sandbox, mode, Some(owner), u.id, units)
        {
            return;
        }
        let center = u.pos + Vec3::UP * (u.height * 0.5);
        if !world.has_los(from, center)
            || check_barrier_hit(from, center, equipment, sandbox).is_some()
        {
            return;
        }
        let outcome = apply_damage(
            &mut vits[u.id],
            &sandbox.biped,
            dmg,
            scale,
            false,
            false,
            Some(owner),
            0.,
            tick,
        );
        events.hits.push((u.id, Some(owner), outcome));
        if outcome.killed {
            events
                .kills
                .push((u.id, Some(owner), Some(name.to_owned())));
        }
    };
    for effect in active.iter_mut() {
        for a in effect.step(
            &sandbox.projectile_effects,
            units,
            vehicles,
            seed,
            &mut actions,
        ) {
            if a.damage == 0 {
                projectiles.push(effect.launch(a, next_id));
                continue;
            }
            let dmg = &sandbox.damage_effects[a.index as usize];
            if a.flags & 128 != 0 {
                samples.push(effect.sample(a, dmg));
                continue;
            }
            for u in units {
                let delta = u.pos + Vec3::UP * (u.height * 0.5) - a.position;
                let dist = delta.len();
                if dist > dmg.radius[1] {
                    continue;
                }
                let scale = radial_damage_scale(dmg, dist)
                    * cone(a.forward, delta.normalize_or_zero(), dmg);
                inflict(u, effect.owner, &effect.source, dmg, a.position, scale);
            }
        }
    }
    if !samples.is_empty() {
        // damage_handle_area_effect uses object_get_origin, not center of mass.
        let targets: Vec<_> = units.iter().map(|u| u.pos).collect();
        for hit in burns(&samples, &targets) {
            let u = &units[hit.target as usize];
            let dmg = &sandbox.damage_effects[hit.damage as usize];
            let owner = hit.owner as usize;
            // The winning group supplies attribution even if the firing
            // weapon has since changed hands.
            let name = active
                .iter()
                .find(|e| {
                    e.owner == owner
                        && e.team == hit.team
                        && sandbox.projectile_effects.effects[e.effect]
                            .as_deref()
                            .is_some_and(|def| {
                                def.parts[..def.part_count as usize]
                                    .iter()
                                    .any(|p| p.damage == 1 && p.index == hit.damage)
                            })
                })
                .map_or("", |e| e.source.as_str());
            inflict(u, owner, name, dmg, hit.position, hit.weight);
        }
    }
    active.retain(|e| !e.finished());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fire_uses_nearest_and_clamps_per_attacker() {
        let origin = Vec3::ZERO;
        let sample = |x: f32, owner| BurnRequest {
            position: Vec3::new(x, 0., 0.),
            damage: 53,
            team: 1,
            owner,
            radius: [0.35, 0.45],
        };
        let nearby = [sample(0.41, 0), sample(-0.42, 0)];
        let hits = burns(&nearby, &[origin]);
        assert_eq!(hits.len(), 1);
        assert!((hits[0].weight - 0.7).abs() < 1e-5);
        assert_eq!(hits[0].position, nearby[0].position);
        let hits = burns(
            &[nearby[0], nearby[1], sample(0.3, 0), sample(-0.4, 1)],
            &[origin, Vec3::new(0., 1., 0.)],
        );
        assert_eq!(hits.len(), 2);
        assert_eq!((hits[0].target, hits[0].owner, hits[0].weight), (0, 0, 1.));
        assert_eq!((hits[1].target, hits[1].owner), (0, 1));
        assert!((hits[1].weight - 0.5).abs() < 1e-5);
        assert!(burns(&[sample(0.45, 0)], &[origin]).is_empty());
        // The original cache flushes on overflow without losing the new request.
        assert_eq!(burns(&[sample(0.34, 0); 129], &[origin]).len(), 2);
        let spread: Vec<_> = (0..9).map(|i| sample(0.1, i)).collect();
        assert_eq!(burns(&spread, &[origin]).len(), 9);
    }
}

#[derive(Debug, Deserialize)]
struct FlightBinding {
    projectile: usize,
    path: String,
    marker: [f32; 12],
    primary: i32,
    secondary: i32,
    flags: i32,
    curve: Vec<u8>,
    acceleration: [f32; 2],
    loop_start: i32,
}

#[repr(C)]
#[derive(Debug, Clone, Default)]
struct FlightDefinition {
    primary: i32,
    secondary: i32,
    flags: i32,
    loop_start: i32,
    curve: [u32; 13],
    marker: [f32; 12],
    start: f32,
    end: f32,
    initial: f32,
    final_speed: f32,
    maximum_range: f32,
}

#[repr(C)]
struct Sample {
    id: u32,
    effect_index: u32,
    position: Vec3,
    velocity: Vec3,
    traveled: f32,
    attached: i32,
}

#[repr(C)]
#[derive(Default, Copy, Clone, Debug)]
pub(crate) struct ParticlePose {
    id: u32,
    effect_index: u32,
    matrix: [f32; 13],
    scale_a: f32,
    scale_b: f32,
    loop_start: i32,
    start: i32,
    tick: u32,
}

const _: () = {
    use std::mem::size_of;
    assert!(size_of::<FlightDefinition>() == 136);
    assert!(size_of::<Sample>() == 40);
    assert!(size_of::<ParticlePose>() == 80);
};
extern "C" {
    fn h3_gameplay_particle_pose(
        binding: *const FlightDefinition,
        sample: *const Sample,
        out: *mut ParticlePose,
    ) -> i32;
}

impl FlightBinding {
    fn compile(&self, def: &crate::sandbox::ProjectileDef) -> Result<FlightDefinition, String> {
        let mut curve = [0u32; 13];
        if !self.curve.is_empty() {
            // Only the two H3EK single-segment linear mappings occur here.
            // Do not pass unchecked offsets to evaluate_scalar.
            if self.curve.len() != 52 {
                return Err(format!("{} curve size", self.path));
            }
            for (value, bytes) in curve.iter_mut().zip(self.curve.chunks_exact(4)) {
                *value = u32::from_le_bytes(bytes.try_into().unwrap());
            }
            if curve[..11]
                != [
                    0x2408, 0, 0x3f800000, 0, 0, 0, 0, 20, 1, 0xcd000004, 0x7f7fffff,
                ]
                || !(curve[11..] == [0x3f800000, 0] || curve[11..] == [0xbf800000, 0x3f800000])
            {
                return Err(format!("Unsupported object function in {}", self.path));
            }
        }
        Ok(FlightDefinition {
            primary: self.primary,
            secondary: self.secondary,
            flags: self.flags,
            loop_start: self.loop_start,
            curve,
            marker: self.marker,
            start: self.acceleration[0],
            end: self.acceleration[1],
            initial: def.initial_velocity,
            final_speed: def.final_velocity,
            maximum_range: def.maximum_range,
        })
    }
}
pub(crate) fn collect_particles(
    sim: &crate::game::Simulation,
    alpha: f32,
    paths: &[String],
    previous: &[ParticlePose],
    poses: &mut Vec<ParticlePose>,
) {
    let mut collect = |binding: &FlightDefinition,
                       path: &str,
                       id: u32,
                       position: Vec3,
                       velocity: Vec3,
                       traveled: f32,
                       attached: bool| {
        let Ok(index) = paths.binary_search_by(|entry| entry.as_str().cmp(path)) else {
            return;
        };
        let sample = Sample {
            id,
            effect_index: index as u32,
            position,
            velocity,
            traveled,
            attached: attached.into(),
        };
        let mut pose = ParticlePose {
            tick: sim.sim_tick,
            start: (!previous
                .iter()
                .any(|p| p.id == id && p.effect_index == sample.effect_index))
            .into(),
            ..Default::default()
        };
        if unsafe { h3_gameplay_particle_pose(binding, &sample, &mut pose) } != 0 {
            poses.push(pose);
        }
    };
    for (p, alpha) in sim.display_projectiles(alpha) {
        if !p.alive {
            continue;
        }
        let obj = &sim.sandbox.projectile_effects.flight[p.def_idx];
        for (path, binding) in obj {
            let fixed = p.anchored || p.attachment.is_some();
            let velocity = if fixed { p.anchor_normal } else { p.vel };
            collect(
                binding,
                path,
                p.id,
                p.prev_pos.lerp(p.pos, alpha),
                velocity,
                p.traveled,
                fixed,
            );
        }
    }
    for active in &sim.active_effects {
        let Some(id) = active.follow_id else {
            continue;
        };
        let Some(path) = sim
            .sandbox
            .impact_materials
            .effect_path(active.effect as u16)
        else {
            continue;
        };
        let matrix = FlightDefinition {
            marker: [1., 0., 0., 0., 1., 0., 0., 0., 1., 0., 0., 0.],
            loop_start: -1,
            ..Default::default()
        };
        collect(
            &matrix,
            path,
            id,
            active.previous.lerp(active.origin.position, alpha),
            active.origin.normal,
            0.,
            true,
        );
    }
}
