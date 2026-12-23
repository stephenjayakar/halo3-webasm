//! Browser platform records for the source-imported game engines.
//! Entity indices are simulation slots, never the local view's render indices.
//! See native/objective_frame.cpp.in. State is private to one simulation.
use crate::{
    data::GuardianMeta, math::Vec3, swat::SwatVariant, vehicles::{axes, rotate, Vehicle},
};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[repr(C)]
pub struct Trigger {
    forward: Vec3,
    up: Vec3,
    position: Vec3,
    extents: Vec3,
}

#[derive(Debug, Default)]
pub struct Triggers {
    all: Vec<Trigger>,
    safe: i32,
}

impl Triggers {
    pub fn load(meta: &GuardianMeta) -> Result<Self, String> {
        let mut all = meta.safe_zones.clone();
        let safe = all.len() as i32;
        all.extend_from_slice(&meta.kill_zones);
        if all.len()>256 {return Err("Too many scenario trigger volumes".into());}
        Ok(Self { all, safe })
    }

    pub fn outside(&self, center: Vec3, index: i32, tick: u32) -> bool {
        // Negative index checks containment only (e.g. an out-of-world item).
        unsafe { h3_scenario_outside(self.all.as_ptr(), self.safe,
            self.all.len() as i32-self.safe, &center,index,tick as i32) != 0 }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Deserialize)]
struct Raw {
    shape: i32,
    flags: u32,
    width: f32,
    length: f32,
    height: f32,
    depth: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct Properties {
    definition: Raw,
    placement: Raw,
    symmetry: i32,
    flags: i32,
}

#[derive(Debug, Deserialize)]
pub struct Placement {
    pub name: String,
    pub kind: i32,
    pub team: i32,
    pub sequence: i32,
    pub pos: Vec3,
    pub forward: Vec3,
    pub up: Vec3,
    pub flags: i32,
    pub parent: i32,
    pub weight: [f32; 3],
    pub symmetry: i32,
    definition: Raw,
    placement: Raw,
}
impl Placement {
    pub fn resolve(&self,engine:i32,symmetric:bool)->Option<Zone> {
        let props = Properties{definition:self.definition,placement:self.placement,symmetry:self.symmetry,flags:self.flags};
        let mut zone=Zone{kind:self.kind,team:self.team,sequence:self.sequence,
            pos:self.pos,forward:self.forward,up:self.up,owner:-1,..Zone::default()};
        (unsafe {h3_variant_object(engine,symmetric as i32,&props,&mut zone)} != 0).then_some(zone)
    }
}

pub fn included(engines:u32,symmetry:i32,v:Option<&SwatVariant>)->bool {
    if symmetry==0 && (engines==0 || engines==1023) {return true;}
    let engine=v.map_or(2,|v|i32::from(v.engine_type));
    let symmetric=v.and_then(|v|v.objective.as_ref()).is_none_or(|o|o.symmetric);
    let props=Properties{placement:Raw{flags:engines,..Default::default()},symmetry,..Default::default()};
    unsafe {h3_variant_object(engine,symmetric as i32,&props,&mut Zone::default())!=0}
}

#[derive(Clone, Copy, Default, Debug)]
#[repr(C)]
pub struct Zone {
    pub kind:i32,pub team:i32,pub sequence:i32,pub shape:i32,
    pub pos:Vec3,pub forward:Vec3,pub up:Vec3,
    pub width:f32,pub length:f32,pub positive_height:f32,pub negative_height:f32,
    pub inside:u32,pub active:i32,pub owner:i32,pub progress:f32,
}

impl Zone {
    pub fn contains(&self,flags:i32,point:Vec3)->bool {
        let player=Player{alive:1,pos:point,center:point,..Default::default()};
        unsafe {h3_zone_membership(self,flags,&player,1)!=0}
    }
}

#[derive(Clone, Copy, Default, Debug)]
#[repr(C)]
pub struct Player {
    pub team:i32,pub alive:i32,pub spawned:i32,pub killed_by:i32,
    pub interact:i32,pub drop:i32,pub vehicle:i32,pub firing:i32,
    pub pos:Vec3,pub velocity:Vec3,pub forward:Vec3,pub center:Vec3,
    pub score:i32,pub role:i32,pub traits:i32,pub force_team:i32,pub enemies:i32,
}

#[derive(Clone, Copy, Default, Debug)]
#[repr(C)]
pub struct Item {
    pub kind:i32,pub state:i32,pub team:i32,pub carrier:i32,pub home:i32,
    pub eligible:u32,pub touching:u32,pub outside:i32,
    pub pos:Vec3,pub velocity:Vec3,pub progress:f32,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct BombBlast {
    pub origin: Vec3,
    pub forward: Vec3,
    pub weapon: i32,
    pub player: i32,
    pub effect: i32,
    pub damage: i32,
    pub reporting: i32,
}

#[derive(Debug, Default)]
#[repr(C)]
pub struct Frame {
    pub engine:i32,pub initialize:i32,pub tick:i32,pub round:i32,pub seed:u32,
    pub player_count:i32,pub zone_count:i32,pub teams:i32,pub defending:i32,pub seconds:i32,
    pub options:[i32;32],pub players:[Player;16],pub zones:[Zone;32],pub items:[Item;16],
    pub team_score:[i32;2],pub custom_team_score:i32,pub round_over:i32,pub overtime:i32,
    pub winning_team:i32,pub event_count:i32,pub events:[[i32;4];16],
    pub event_detail:[[i32;4];16], pub force_spawn:u32, pub melee_kills:u32,
    pub territories:[[i32;2];8],pub territory_count:i32,pub bomb_reset_timers:[i32;9],pub planted_zones:[i32;9],
    pub boundary_draw:[u8;32],
    pub bomb_blasts: [BombBlast; 9],
    pub blast_count: i32,
}

#[repr(C, align(16))]
struct Memory([u8;32768]);

type Engine = unsafe extern "C" fn(&mut Frame, &mut Memory);
type SceneTrace = unsafe extern "C" fn(*const std::ffi::c_void, &Vec3, &Vec3) -> i32;

// game_engine_ctf.cpp::get_time_left_in_ticks tests collision, including its
// original polarity. Both unit and objective objects are excluded by the call.
unsafe extern "C" fn contest_ray(mesh: *const std::ffi::c_void, origin: &Vec3, delta: &Vec3) -> i32 {
    // SAFETY: the driver passes the current immutable BSP for this call only.
    let world = unsafe { &*mesh.cast::<crate::bvh::CollisionMesh>() };
    (!world.has_los(*origin, *origin + *delta)) as i32
}

extern "C" {
    fn h3_objective_with_world(frame:&mut Frame, state:&mut Memory, engine:Engine,
        mesh:*const std::ffi::c_void, cast:SceneTrace);
    fn h3_variant_object(engine:i32,symmetric:i32,props:&Properties,out:&mut Zone)->i32;
    fn h3_zone_membership(zone:&Zone,flags:i32,players:*const Player,count:i32)->u32;
    fn h3_scenario_outside(volumes:*const Trigger,safe:i32,kill:i32,pos:&Vec3,index:i32,tick:i32)->i32;
    fn h3_objective_ctf(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_oddball(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_king(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_assault(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_vip(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_juggernaut(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_territories(frame:&mut Frame,state:&mut Memory);
    fn h3_objective_infection(frame:&mut Frame,state:&mut Memory);
}

const _: () = {
    assert!(std::mem::size_of::<Zone>()==84);
    assert!(std::mem::size_of::<Player>()==100);
    assert!(std::mem::size_of::<Item>()==60);
    assert!(std::mem::size_of::<BombBlast>() == 44);
    assert!(std::mem::size_of::<Frame>() == 6136 + 9*44 + 4);
};

// Sandtrap parents objectives and spawn locations to a named Elephant.
// The scenario stores the world transform in the starting vehicle frame.
#[derive(Clone,Copy,Debug)]
pub struct Anchor {
    pub handle: u32,
    offset:Vec3,
    forward:Vec3,
    up:Vec3,
}

impl Anchor {
    pub fn bind(meta:&GuardianMeta,object:&Placement,vehicles:&[Vehicle])->Option<Self>{
        let parent=meta.vehicles.get(object.parent as usize)?;
        let v=vehicles.iter().find(|v| v.home==parent.position)?;
        let [x,y,z]=axes(v.home_rot);
        let inverse=|p:Vec3| Vec3::new(x.dot(p),y.dot(p),z.dot(p));
        Some(Self{handle:v.handle,offset:inverse(object.pos-v.home),
            forward:inverse(object.forward),up:inverse(object.up)})
    }
    pub fn apply(self,v:&Vehicle,z:&mut Zone){
        z.pos=v.world(self.offset);
        z.forward=rotate(v.rot,self.forward);
        z.up=rotate(v.rot,self.up);
    }
}

use crate::{
    game::{Simulation, PickupKind, WorldPickup},
    match_rounds::{EngineOverride, PlayerSnapshot, Rounds},
    math::yaw_pitch_to_dir,
    multiplayer::Slot,
    physics::{BTN_FIRE_LEFT, BTN_FIRE_PRIMARY},
    pickup_target::unit_bounding_center,
    powerup_traits::PowerupTraitConfig,
    swat::SwatPlayerTraits,
};

#[repr(C, align(16))]
struct BotMemory([u8;65536]);

#[repr(C)]
#[derive(Default, Copy, Clone, Debug)]
pub struct Goal {
    pub valid: i32,
    pub interact: i32,
    pub drop: i32,
    pub target_player: i32,
    pub point: Vec3,
}

extern "C" {
    fn h3_objective_bots(frame: &Frame, state:&mut BotMemory, bots:u32, goals:*mut Goal);
}

/// Engine and TeamMind storage belongs to the match, including when several
/// native matches advance on different threads. No object refs cross a tick.
pub struct Match {
    pub frame: Frame,
    pub rounds: Rounds,
    pub goals: [Goal;16],
    pub deaths: [i32;16],
    pub symmetric: bool,
    pub spawn_seed: u32,
    pub spawned: u32,
    pub requested: [i32;16],
    pub released: u32,
    handles: [u32;16],
    last_items: [Item;16],
    zone_flags: [i32;32],
    anchors: [Option<Anchor>;32],
    memory: Box<Memory>,
    squads: Box<BotMemory>,
    nav: crate::match_navpoints::Waypoints,
}

impl Match {
    pub fn new(variant:&SwatVariant, seed:u32, players:usize)->Self {
        let mut frame=Frame{
            seed,player_count:players as i32,
            engine:variant.engine_type.into(),
            teams:variant.teams_enabled() as i32,
            seconds:variant.time_limit_seconds() as i32,
            winning_team:-1,..Frame::default()
        };
        let mut symmetric=true;
        let mut sudden_death=0;
        if let Some(obj)=&variant.objective {
            frame.options[..obj.options.len()].copy_from_slice(&obj.options);
            symmetric=obj.symmetric;
            sudden_death=obj.sudden_death;
        }
        if frame.engine == 3 {
            frame.options[10] = i32::from(variant.misc.team_scoring_method);
        }
        Self {
            frame, symmetric, spawn_seed:seed, spawned:0,
            handles:[0;16], requested:[-1;16], released:0, last_items:[Item::default();16],
            rounds:Rounds::new(variant,sudden_death,symmetric,players).with_seed(seed),
            memory:Box::new(Memory([0;32768])),
            squads:Box::new(BotMemory([0;65536])),
            nav:Default::default(),
            anchors:[None;32], zone_flags:[0;32],
            deaths:[-2;16],goals:[Goal::default();16],
        }
    }

    pub fn zones(&self)->&[Zone]{&self.frame.zones[..self.frame.zone_count as usize]}

    pub fn carrier(&self,ui:usize)->Option<&Item>{
        self.frame.items.iter().find(|it|it.state==2 && it.carrier==ui as i32)
    }

    fn init(&mut self,sim:&Simulation,roster:&[Slot]) {
        let f=&mut self.frame;
        let round=self.rounds.last();
        f.melee_kills=0;
        f.round=round.round_index;
        f.tick=0;
        f.initialize=1;
        f.defending=round.defending_team().unwrap_or(0);
        f.zone_count=0;
        f.items.fill(Item::default());
        f.team_score=[0;2];
        f.round_over=0;
        f.custom_team_score=0;
        f.overtime=0;
        f.winning_team=-1;
        f.event_count=0;
        f.event_detail.fill([0;4]);
        f.force_spawn=0;
        f.boundary_draw.fill(0);
        f.blast_count=0;
        self.anchors.fill(None);
        self.handles.fill(0);
        self.last_items.fill(Item::default());
        self.requested.fill(-1);
        self.released=0;
        self.deaths.fill(-2);
        self.spawned=0;
        for i in 0..f.player_count as usize {
            let team=if f.teams!=0 {roster.get(i).map_or((i%2) as i32,|p|p.team)} else {i as i32};
            f.players[i]=Player{team,killed_by:-2,force_team:-1,enemies:-1,..Player::default()};
        }
        for p in &sim.meta.multiplayer_objects {
            // e_multiplayer_object_type. Spawn markers are consumed separately
            // by game_engine_spawning, never counted as objective areas.
            if !matches!((f.engine,p.kind),(1|9,15|17)|(3,14)|(4,18)|(6,22)|(7,23)|(8,20)|(10,19)){continue;}
            let Some(z)=p.resolve(f.engine,self.symmetric) else {continue};
            let k=f.zone_count as usize;
            if k==f.zones.len(){break;}
            f.zones[k]=z;
            self.zone_flags[k]=p.flags;
            self.anchors[k]=Anchor::bind(&sim.meta,p,&sim.vehicles);
            f.zone_count+=1;
        }
        self.run_engine(sim);
    }

    fn run_engine(&mut self, sim:&Simulation) {
        let human_count=sim.human_count;
        let mesh=std::ptr::from_ref(&sim.world).cast();
        let f=&mut self.frame;
        // See native/objective_frame.cpp.in. Each controller's persistent
        // layout is checked against Memory at C++ build time.
        unsafe {
            match f.engine {
                1=>h3_objective_with_world(f,&mut self.memory,h3_objective_ctf,mesh,contest_ray),
                3=>h3_objective_oddball(f,&mut self.memory),
                4=>h3_objective_king(f,&mut self.memory),
                6=>h3_objective_vip(f,&mut self.memory),
                7=>h3_objective_juggernaut(f,&mut self.memory),
                8=>h3_objective_territories(f,&mut self.memory),
                9=>h3_objective_with_world(f,&mut self.memory,h3_objective_assault,mesh,contest_ray),
                10=>h3_objective_infection(f,&mut self.memory),
                _=>return, // Slayer scoring is in game_engine_slayer.cpp.
            }
            let bots=(1u32<<f.player_count)-(1u32<<human_count);
            h3_objective_bots(f,&mut self.squads,bots,self.goals.as_mut_ptr());
        }
    }

    fn advance(&mut self,sim:&Simulation) {
        let f=&mut self.frame;
        f.initialize=0;
        f.tick+=1;
        f.event_count=0;
        f.event_detail.fill([0;4]);
        f.force_spawn=0;
        f.boundary_draw.fill(0);
        f.blast_count=0;
        for (i,u) in sim.units.iter().enumerate(){
            let team=f.players[i].team;
            f.players[i]=Player{
                team, alive:u.alive as i32, spawned:((self.spawned>>i)&1) as i32,
                killed_by:self.deaths[i], pos:u.body.pos,velocity:u.body.vel,
                center:unit_bounding_center(sim,i), forward:yaw_pitch_to_dir(u.body.yaw,u.body.pitch),
                interact:(self.requested[i]>=0) as i32, drop:((self.released>>i)&1) as i32,
                vehicle:u.ride.is_some() as i32,
                firing:u.input.held(BTN_FIRE_PRIMARY|BTN_FIRE_LEFT) as i32,
                score:u.score,force_team:-1,enemies:-1,..Player::default()
            };
        }
        self.spawned=0;
        for (i,z) in f.zones[..f.zone_count as usize].iter_mut().enumerate(){
            if let Some(a)=self.anchors[i] {
                if let Some(v)=sim.vehicles.iter().find(|v|v.handle==a.handle){a.apply(v,z);}
            }
            z.inside=unsafe{h3_zone_membership(z,self.zone_flags[i],f.players.as_ptr(),f.player_count)};
        }
        for (slot,it) in f.items.iter_mut().enumerate() {
            if it.state==3 {
                if let Some(p)=sim.pickups.iter().find(|p|p.handle==self.handles[slot]) {it.pos=p.pos;}
            }
            it.touching=0;
            if it.state==0 {continue;}
            it.outside=sim.triggers.outside(it.pos,-1,sim.sim_tick) as i32;
            if it.state!=1 && it.state!=3 {continue;}
            for (i,p) in f.players[..f.player_count as usize].iter().enumerate() {
                if p.alive!=0 && p.vehicle==0 && (p.interact==0 || self.requested[i]==slot as i32)
                    && crate::pickup_target::objective_in_reach(sim,i,p.center,it.pos) {
                    it.touching|=1<<i;
                }
            }
        }
        self.released=0;
        self.requested.fill(-1);
        self.run_engine(sim);
    }

    fn scores(&mut self,sim:&Simulation){
        let f=&mut self.frame;
        let mut snapshots=[PlayerSnapshot::default();16];
        for (i,u) in sim.units.iter().enumerate() {
            let p=&f.players[i];
            snapshots[i]=PlayerSnapshot::active(p.team,u.alive,self.deaths[i]!=-2,p.score).with_kda(u.kills,u.deaths,u.assists);
        }
        self.deaths.fill(-2);
        f.melee_kills=0;
        let out=self.rounds.tick(f.round,sim.sim_tick as i32,&snapshots[..sim.units.len()],EngineOverride{
            custom_team_score:f.custom_team_score!=0, team_score:f.team_score,
            round_over:f.round_over!=0, overtime:f.overtime!=0,
            winning_team: if f.winning_team == -2 { Some(-1) } else if f.winning_team >= 0 { Some(f.winning_team) } else { None },
        });
        f.team_score.copy_from_slice(&out.team_score[..2]);
        f.round_over=0;
        f.winning_team=-1;
    }
}

impl Simulation {
    pub(crate) fn start_stock_round(&mut self,roster:&[Slot]){
        if let Some(mut m)=self.stock.take(){
            m.init(self,roster);
            self.emit_objective_events(&m.frame);
            self.stock=Some(m);
        }
    }

    pub fn objective_item(&self,i:usize)->Option<&Item>{
        self.stock.as_ref()?.carrier(i)
    }

    fn apply_role(&self,ui:usize,traits:&mut SwatPlayerTraits){
        let Some(m)=&self.stock else{return};
        let mask=m.frame.players[ui].traits;
        if mask==0 {return;}
        if let Some(obj)=self.sandbox.swat.stock_mode(self.mode).and_then(|v|v.objective.as_ref()){
            for (i,layer) in obj.traits.iter().enumerate(){
                if mask&(1<<i)!=0 {traits.overlay(layer);}
            }
        }
    }

    pub(crate) fn traits_for_player(&self,ui:usize)->PowerupTraitConfig{
        let mut config=self.sandbox.player_traits(self.mode);
        self.apply_role(ui,&mut config.base_player_traits);
        config
    }

    // game_engine_slayer.cpp::apply_game_engine_traits_for_player accepts
    // both first-place players and the members of a first-place team.
    // Use the imported round scorer's compound rank, including ties.
    pub(crate) fn slayer_leader(&self, ui: usize) -> bool {
        let Some(m) = self.stock.as_ref().filter(|m| m.frame.engine == 2) else { return false };
        let standings = m.rounds.last();
        let team = m.frame.players[ui].team;
        standings.player_place(ui) == Some(0)
            || (m.frame.teams != 0 && team >= 0 && standings.team_place(team as usize) == Some(0))
    }

    pub(crate) fn starting_traits(&self,ui:usize,v:&SwatVariant,initial:bool)->SwatPlayerTraits{
        let mut t=v.assemble_traits(self.slayer_leader(ui),None,false);
        self.apply_role(ui,&mut t);
        if !initial && v.respawn.respawn_player_traits_duration_seconds>0 {t.overlay(&v.respawn.respawn_player_traits);}
        t
    }

    pub(crate) fn step_stock(&mut self){
        let Some(mut m)=self.stock.take() else{return};
        if !m.rounds.last().between_rounds() {
            m.advance(self);
            self.emit_objective_events(&m.frame);
            if m.frame.blast_count > 0 {
                let count = m.frame.blast_count as usize;
                let blasts = m.frame.bomb_blasts;
                self.stock = Some(m);
                self.trigger_bombs(&blasts[..count]);
                m = self.stock.take().unwrap();
            }
            m.sync_items(self);
            for (i,u) in self.units.iter_mut().enumerate() {
                let p=&m.frame.players[i];
                u.score=p.score;
                if !u.alive && m.frame.force_spawn & (1<<i) != 0 {
                    m.rounds.force_spawn_player(i);
                    u.respawn_timer=0.;
                }
                if p.force_team>=0 {u.team=p.force_team;}
            }
        }
        m.scores(self);
        let out=m.rounds.last();
        m.nav.update(self,&m.frame,out.in_round());
        if out.match_finished(){
            let name=match out.match_winner() {
                Some(i) if m.frame.teams!=0=>if i==0 {"Red Team".into()} else {"Blue Team".into()},
                Some(i)=>self.units.get(i as usize).map_or_else(String::new,|u|u.name.clone()),
                None=>String::new(),
            };
            self.finish_match(name);
        }
        let next=out.start_next_round() && out.round_index>m.frame.round;
        let reset_players = out.reset_players != 0;
        let reset_map = out.reset_map != 0;
        let seed=m.frame.seed;
        self.stock=Some(m);
        if next {
            let roster:Vec<_>=self.units.iter().enumerate()
                .map(|(i,u)|Slot{name:u.name.clone(),team:u.team,bot:i>=self.human_count}).collect();
            self.advance_stock_round(seed, &roster, reset_players, reset_map);
        }
    }
}

extern "C" {
    fn h3_starting_weapons(table:*const crate::source::Selection,count:i32,defaults:*const i32,
        primary:i32,secondary:i32,seed:&mut u32,out:*mut i32);
}

impl Simulation {
    pub(crate) fn selection_indices(&mut self,traits:&SwatPlayerTraits)->[Option<usize>;2]{
        let catalog=&self.sandbox;
        let table:Vec<_>=catalog.swat.weapon_selections.iter().map(|s|{
            let idx=s.weapon_id.as_deref().and_then(|id|catalog.weapon_idx(id)).map_or(-1,|i|i as i32);
            let weight=catalog.selections.iter().find(|s|s.index==idx).map_or(0.,|s|s.weight);
            crate::source::Selection{index:idx,weight}
        }).collect();
        let defaults=self.meta.starting_weapons.each_ref().map(|id|
            id.as_deref().and_then(|id|catalog.weapon_idx(id)).map_or(-1,|i|i as i32));
        let mut out=[-1;2];
        let mut fallback_seed = if self.stock.is_none() { self.rng.next_u32() } else { 0 };
        let w=&traits.weapons;
        if !table.is_empty(){
            unsafe { h3_starting_weapons(table.as_ptr(),table.len() as i32,defaults.as_ptr(),
                w.initial_primary_weapon as i32,w.initial_secondary_weapon as i32,
                self.stock.as_mut().map_or(&mut fallback_seed,|m|&mut m.spawn_seed),out.as_mut_ptr()); }
        }
        out.map(|idx|usize::try_from(idx).ok())
    }

    pub(crate) fn stock_spawn(&mut self,ui:usize,initial:bool)->Option<(Vec3,f32)>{
        let m=self.stock.as_mut()?;
        let idx=crate::match_spawns::choose(&self.meta,&self.world,&m.frame,m.symmetric,ui,initial,&mut m.spawn_seed)?;
        let object=&self.meta.multiplayer_objects[idx];
        let mut zone=object.resolve(m.frame.engine,m.symmetric)?;
        if let Some(a)=Anchor::bind(&self.meta,object,&self.vehicles){
            if let Some(v)=self.vehicles.iter().find(|v|v.handle==a.handle){a.apply(v,&mut zone);}
        }
        let p=&mut m.frame.players[ui];
        // Spawn influences from players already placed are visible to the next
        // player before the first regular engine update.
        p.alive=1;
        p.pos=zone.pos;
        p.forward=zone.forward;
        m.spawned|=1<<ui;
        Some((zone.pos,crate::math::dir_to_yaw_pitch(zone.forward).0))
    }
}

impl Match {
    pub fn team_scores(&self) -> [i32;2] {
        if self.rounds.last().match_finished() {
            let total=self.rounds.last().team_total_score;
            [total[0],total[1]]
        } else { self.frame.team_score }
    }

    pub(crate) fn player_row(&self,ui:usize,row:&mut serde_json::Value){
        let round=self.rounds.last();
        if let Some(rank)=round.player_place(ui) {row["engine_rank"]=rank.into();}
        row["role"]=self.frame.players[ui].role.into();
        row["tied"]=round.player_tied(ui).into();
        row["rounds_won"]=round.player_rounds_won[ui].into();
        row["out_of_lives"]=round.player_eliminated(ui).into();
        if self.rounds.config().lives_per_round>0 {row["lives"]=round.player_lives[ui].into();}
        if round.match_finished() {
            row["score"]=round.player_total_score[ui].into();
        }
    }

    /// Canonical object and player IDs are the same on all peers. Only the
    /// local view's role and interaction options are outside the state block.
    pub(crate) fn hud(&self,local:usize,tick:u32,units:&[crate::game::Unit],root:&mut serde_json::Map<String,serde_json::Value>){
        use serde_json::json;
        use crate::match_rounds::RoundPhase;
        let f=&self.frame;
        let round=self.rounds.last();
        let config=self.rounds.config();
        root.insert("navpoints".into(),self.nav.hud());
        root.insert("game_engine_state".into(),round.engine_state.into());
        root.insert("round_index".into(),f.round.into());
        root.insert("round_start".into(),(tick.saturating_sub(round.elapsed_ticks.max(0) as u32)).into());
        root.insert("round_limit".into(),config.round_limit.into());
        root.insert("round_over".into(),(round.phase()==RoundPhase::RoundOver).into());
        root.insert("waiting_for_next_round".into(),(round.phase()==RoundPhase::RoundReset).into());
        root.insert("rounds_won".into(),round.player_rounds_won[local].into());
        root.insert("out_of_lives".into(),round.player_eliminated(local).into());
        root.insert("overtime".into(),round.in_overtime().into());
        if config.lives_per_round>0 {
            root.insert("lives".into(),round.player_lives[local].into());
            root.insert("lives_per_round".into(),config.lives_per_round.into());
        }
        if f.seconds>0 {
            if let Some(left)=round.remaining_ticks() {
                root.insert("time_remaining".into(),(left as f32/crate::clock::TICK_HZ).into());
            }
        }
        let players:Vec<_>=f.players[..f.player_count as usize].iter()
            .map(|p|[p.role,p.traits,p.enemies,p.force_team]).collect();
        let zones:Vec<_>=self.zones().iter().enumerate().filter(|(j,z)|z.active!=0 || (z.kind==17 && matches!(f.engine,1|9)) || (z.kind==14 && f.engine==3 && f.items.iter().any(|it|it.state!=0 && it.home==*j as i32)))
            .map(|(i,z)|json!({"id":i,"kind":z.kind,"team":z.team,"sequence":z.sequence,"shape":z.shape,
                "pos":[z.pos.x,z.pos.y,z.pos.z],"forward":[z.forward.x,z.forward.y,z.forward.z],"up":[z.up.x,z.up.y,z.up.z],
                "size":[z.width,z.length,z.positive_height,z.negative_height],
                "draw":f.boundary_draw[i],"flags":self.zone_flags[i],
                "active":z.active,"owner":z.owner,"progress":z.progress,"inside":z.inside})).collect();
        let items:Vec<_>=f.items.iter().enumerate().filter(|(_,it)|it.state!=0)
            .map(|(i,it)|json!({"id":i,"kind":it.kind,"state":it.state,"team":it.team,"pos":[it.pos.x,it.pos.y,it.pos.z],
                "handle":self.handles[i],"velocity":units.get(it.carrier as usize).map(|u|[u.body.vel.x,u.body.vel.y,u.body.vel.z]),
                 "carrier":it.carrier,"home":it.home,"progress":it.progress,"eligible":it.eligible,"touching":it.touching})).collect();
        root.insert("objectives".into(),json!({
          "role":f.players[local].role,
          "state":{"engine":f.engine,"tick":f.tick,"round":f.round,"defending":f.defending,"phase":round.phase,
            "winner":round.round_winner(),"overtime":round.in_overtime(),"timer":round.state_timer_ticks,
            "teamScores":self.team_scores(),"teamWins":&round.team_rounds_won[..2],
            "lives":&round.player_lives[..f.player_count as usize],"players":players,"items":items,"zones":zones,
            "events":&f.events[..f.event_count as usize]}
        }));
    }
}

impl Match {
    pub fn item_index(&self,handle:u32)->Option<usize>{
        if handle==0 {return None;}
        self.handles.iter().position(|&h|h==handle)
    }

    pub fn item_at(&self,handle:u32)->Option<&Item>{
        self.item_index(handle).map(|i|&self.frame.items[i])
    }

    /// Materialize the original engine's multiplayer_weapon_tracker entries
    /// using the same weapon definitions, inventory and loose-body host as
    /// the ordinary sandbox. Only loose objects are simulated by Havok.
    fn sync_items(&mut self,sim:&mut Simulation) {
        for slot in 0..self.frame.items.len() {
            let it=self.frame.items[slot];
            let previous=self.last_items[slot];
            if previous.state==0 && it.state==0 {continue;}
            if previous.state==2 && (it.state!=2 || it.carrier!=previous.carrier){
                let carrier=previous.carrier as usize;
                if sim.units[carrier].alive {sim.release_objective(carrier);}
            }
            let wi=match it.kind {
                1=>sim.sandbox.weapon_idx("flag"),
                2=>sim.sandbox.weapon_idx("ball"),
                3=>sim.sandbox.weapon_idx("assault_bomb"),
                _=>None
            };
            let prior=sim.pickups.iter().position(|p|p.handle==self.handles[slot]);
            if it.state==0 || wi.is_none() {
                if let Some(pi)=prior {sim.pickups.remove(pi);}
                self.handles[slot]=0;
                continue;
            }
            let wi=wi.unwrap();
            let def=&sim.sandbox.weapons[wi];
            let home=self.zones().get(it.home as usize).copied();
            let position=if it.state==1 && self.anchors.get(it.home as usize).is_some_and(Option::is_some) {
                home.map_or(it.pos,|z|z.pos)
            } else {it.pos};
            self.frame.items[slot].pos=position;
            let rot=home.map_or(Vec3::ZERO,|z| {
                let (yaw,pitch)=crate::math::dir_to_yaw_pitch(z.forward);
                Vec3::new(yaw,pitch,0.)
            });
            let pi=if let Some(pi)=prior {pi} else {
                self.handles[slot]=sim.next_pickup;
                sim.next_pickup+=1;
                sim.pickups.push(WorldPickup{
                    handle:self.handles[slot],home:position,release_velocity:Vec3::ZERO,release_hand:0,
                    id:def.id.clone(),kind:PickupKind::Weapon(wi),pos:position,rot,scale:1.,mesh_idx:def.mesh_idx,
                    active:true,respawn_ticks:0,change_tick:None,is_dropped:false,scenario_source:false,mag_loaded:None,reserve:None,age:None,
                });
                sim.pickups.len()-1
            };
            if it.state==2 && (previous.state!=2 || it.carrier!=previous.carrier){
                let ui=it.carrier as usize;
                if sim.swap_ground_weapon(ui,pi,wi,false,crate::pickup_target::INTERACTION_MULTIPLAYER_WEAPON) {
                    sim.suppress_interaction(ui);
                } else {
                    // The motor vetoed pickup (e.g. a simultaneous boarding
                    // transition). Release through the tracker next update.
                    self.released|=1<<ui;
                }
            }
            let p=&mut sim.pickups[pi];
            p.active=matches!(it.state,1|3|4);
            p.pos=position;
            if it.state!=3 {
                p.rot=rot;
                p.release_hand=0;
                p.release_velocity=Vec3::ZERO;
            } else if previous.state==2 {
                let body=&sim.units[previous.carrier as usize].body;
                p.release_hand=previous.carrier+1;
                p.release_velocity=crate::source::toss_velocity(body.forward_dir(),body.vel,sim.rng.next_u32());
                p.pos=body.eye_pos(&sim.sandbox.biped);
            }
        }
        self.last_items=self.frame.items;
    }
}

impl Simulation {
    pub(crate) fn sync_stock_items(&mut self) {
        if let Some(mut m)=self.stock.take(){
            m.sync_items(self);
            self.stock=Some(m);
        }
    }
}
