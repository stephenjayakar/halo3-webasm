// Run independent instances of the shipping simulation and Havok. Check every
// applied authority tick, including the mixed player/bot roster, against guest.
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {maps,modes} from "../web/src/catalog.js";
import {frame,hud,bytes,buffer,json,transfer} from "./wasm_test.mjs";
import {MatchLink} from "../web/src/network.js";
import {canEdit, usesTeams, validateRules} from "../web/src/variant_rules.js";
import {PhysicsHost} from "../web/src/havok.js";
import {parseSpartanAnims,parseSpartanSkin,UNIT_STRIDE,PROJECTILE_STRIDE} from "../web/src/packs.js";
import {ImpactParticles,PARTICLE_RENDER_STRIDE} from "../web/src/impact_particles.js";
import {BTN} from "../web/src/input.js";

const module = await WebAssembly.compile(readFileSync(process.env.H3_TEST_WASM || new URL("../web/pkg/h3_sim.wasm",import.meta.url)));
const shared=bytes("sandbox_common.json"), models=bytes("models_manifest.json");
const {contacts,impact_materials}=JSON.parse(shared);
assert(!contacts && !impact_materials.maps,"shared pack must not carry per-map tables");
const rig={...json("ragdoll.json"),vehicles:json("vehicles.json").classes};
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anims=await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json"));
const names=new Map();
for (const [id,m] of Object.entries(JSON.parse(models).models))
  if (!names.has(m.mesh)||!id.endsWith("_equipment")) names.set(m.mesh,id);
const havok=bytes("havok/HavokPhysics.wasm");
// Test a genuine powerup interaction and replicated reveal on both peers.
// Only the placement list in memory changes. Neither client gets debug grants.
const camoTest=process.argv.includes("--camo");
const floor=process.argv.includes("--floor");
const grenadeTest=process.argv.includes("--grenades");
const pair=camoTest||grenadeTest;
const edited=process.argv.includes("--options");
assert(!(edited&&pair),"use a separate room for the effect fixtures");
const duration=grenadeTest?250:camoTest?300:Number(process.env.TICKS || 45);
const throws=new Set(), contactPaths=new Set();
const flightPack=grenadeTest ? json("impact_particles.json") : null;
const emitted=[new Set(),new Set()], followers=[0,0], lastLive=[0,0];
// Isolate the moving emitters from the smoke in static detonation effects.
// Replay them on the actual 120 and 60 Hz render clocks.
function flightFrame(s,ip,i,time) {
  const {h,f}=frame(s);
  s.sim_impact_particles_set_view(f[h[2]],f[h[2]+1],f[h[2]+2],1);
  followers[i]=Math.max(followers[i],s.sim_impact_particles_follow(time));
  ip.update(time);
  lastLive[i]=s.sim_impact_particles_live_count();
  const n=s.sim_impact_particles_render_count();
  const rows=new Float32Array(s.memory.buffer,s.sim_impact_particles_render_ptr(),PARTICLE_RENDER_STRIDE*n);
  assert(rows.every(Number.isFinite));
  for(let o=0;o<rows.length;o+=PARTICLE_RENDER_STRIDE)
    emitted[i].add(flightPack.particles[rows[o+17]].path.split("\\").at(-1));
}
function effects(s,slot){
  if(!grenadeTest) return [];
  // World-space simulation data only. Positions in the first three
  // render words and age in the last word are display interpolated.
  const {h,f}=frame(s),proj=[];
  for(let j=0;j<h[7];j++){
    const k=h[8]+j*PROJECTILE_STRIDE;
    const {path}=impact_materials.projectiles[f[k+13]];
    if(!slot) throws.add(path);
    proj.push(Array.from(f.slice(k+3,k+16)));
  }
  const count=s.sim_surface_hits_count();
  const rows=Array.from(new Uint32Array(s.memory.buffer,s.sim_surface_hits_ptr(),count*20));
  if(!slot) for(let k=0;k<rows.length;k+=20) {
    const path=impact_materials.effects[rows[k+12]];
    if(path) contactPaths.add(path);
  }
  return [proj,rows];
}
const strength=[];
const wanted=(e,key)=>!process.env[e] || process.env[e].split(",").includes(String(key));
let games=0, verified=0;
function digest(s,physics,slot) {
  const n=frame(s).h[3], rows=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),n*UNIT_STRIDE).slice();
  for(let i=0;i<n;i++){
    assert.equal(rows[i*UNIT_STRIDE+16],+(i===slot));
    rows[i*UNIT_STRIDE+16]=0;
  }
  assert(rows.every(Number.isFinite));
  const bodies=[
    ...Array.from(physics.vehicles.values(),p=>p.current),
    ...Array.from(physics.loose.values(),p=>p.current),
    ...Array.from(physics.corpses.values(),c=>c.parts.map(p=>p.current)),
  ];
  const state=hud(s), launched=effects(s,slot);
  return createHash("sha256").update(rows).update(JSON.stringify([bodies,
    state.scoreboard.map(p=>[p.score,p.kills,p.team]),state.objectives?.state,launched])).digest("hex");
}

for(const {key,id} of maps.filter(m=>pair ? m.key==="guardian" : wanted("MAPS",m.key))) {
  let meta=bytes(key+"_level.json");
  const level=JSON.parse(meta);
  if(camoTest){
    const power=level.equipment.find(e=>e.id==="powerup_blue");
    assert(power);
    level.equipment=level.spawns.map(p=>({...power,position:p.position}));
    meta=Buffer.from(JSON.stringify(level));
  }
  if(grenadeTest) {
    const grenade=level.equipment.find(e=>e.id==="plasma_grenade");
    assert(grenade);
    level.equipment=level.spawns.flatMap(p=>["firebomb_grenade","claymore_grenade"].map(id=>({
      ...grenade, id, position:p.position,
    })));
    meta=Buffer.from(JSON.stringify(level));
  }
  assert.equal(level.map,key);assert.equal(level.map_id,id);
  assert(level.map_materials && level.contact_table);
  const collision=bytes(key+"_collision.bin");
  const sims=await Promise.all([0,1].map(async i=>{
    const s=(await WebAssembly.instantiate(module)).exports;
    const a=[collision,meta,shared,models].map(b=>transfer(s,b));
    const rc=s.sim_init(...a.flat(),1,0,93+i);
    for(const row of a)s.sim_free(...row);
    assert.equal(rc,0,key+" "+new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len())));
    return s;
  }));
  for(const game of modes.filter(g=>pair ? g.id===0 : g.engine!=="sandbox" && wanted("MODES",g.id))) {
    const label=key+" "+game.name;
    const settings={map:key,mode:game.id,difficulty:1};
    if (edited) {
      const changes=[[2,7],[11,20]];
      if (canEdit(game.id,0)) changes.unshift([0,game.teams?0:1]);
      settings.rules=validateRules(game.id,{name:"Custom "+game.id,version:1,changes});
      assert(settings.rules,label+" editable rules");
    }
    const teams=usesTeams(settings);
    const roster=Array.from({length:pair?2:6},(_,i)=>({team:teams?i%2:-1,bot:i>=2}));
    const players=roster.map((_,i)=>"Player "+i);
    const links=[],worlds=[],particleViews=[];
    const states=new Map();
    let compared=0;
    try {
      for (const [i,s] of sims.entries()){
        links[i]=new MatchLink(s,{match:1+games,seed:1168,local:i,roster,settings},
          players,p=>assert(links[1-i].receive(p),label+" rejected packet from "+i));
        const physics=worlds[i]=await PhysicsHost.init(s,skin,rig,{wasmBinary:havok});
        physics.beginNetwork(i,anims,names);
        const update=physics.update.bind(physics);
        physics.update=(...args)=>{
          update(...args);
          if(!args[0])return;
          const tick=frame(s).h[14], sig=digest(s,physics,i);
          if(i===0) states.set(tick,sig);
          else {
            assert.equal(sig,states.get(tick),label+" drift at "+tick);
            states.delete(tick);
          if(camoTest) {
            const rows=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
            strength[tick]=[rows[13],rows[UNIT_STRIDE+13]];
          }
            compared++;
          }
        };
        if(grenadeTest) particleViews[i]=new ImpactParticles(null,flightPack,bytes("impact_particles.bin"),null,s);
        const start=hud(s);
        assert.equal(start.local_index,i,label);
        assert.equal(start.scoreboard.length,roster.length,label);
      }
      for(let step=0;step<duration*4;step++) {
        for (const i of [0,1]) {
          if(i && step%2) continue; // 120 Hz host, 60 Hz guest
          const s=sims[i],t=step/120;
          if(camoTest) s.sim_set_player_input(0,0,0,0,(step>=540&&step<580&&!i)?BTN.FIRE_PRIMARY:0,0,-1,-1);
          else if(grenadeTest) {
            const press=step>=104 && step<128;
            const cycle=step===72 ? (i ? 1 : -1) : 0;
            s.sim_set_player_input(0,0,0,floor?-1:.15,press?BTN.THROW_GRENADE:0,cycle,-1,-1);
          }
          else s.sim_set_player_input(.5,.25*Math.cos(i+t),i+1.4*t,-.06,
            (step%43<14?BTN.FIRE_PRIMARY:0)|(step%140<5?BTN.JUMP:0),0,-1,-1);
          links[i].input(Math.round(t*1000));
          worlds[i].step(i?1/60:1/120,[]);
          if(grenadeTest) flightFrame(s,particleViews[i],i,t);
          links[i].flush();
          assert(!links[i].failed,label+" network failure");
        }
      }
      if(edited) for(const s of sims){
        const status=hud(s);
        assert.equal(status.variant_name,settings.rules.name,label);
        assert.equal(status.has_teams,teams,label);
        assert.equal(status.time_limit_s,420,label);
      }
      assert(compared>=duration-4,label+" stalled after "+compared);
      assert(links.every(p=>!p.rejected && p.sent>0 && p.received>0),label+" inactive client");
      games++; verified+=compared;
      console.log("PASS",label,compared,"guest ticks");
    } finally {
      for(const w of worlds) w.dispose();
      for(const l of links) l.close();
    }
  }
}
assert(games>0);
if(camoTest) {
  console.log("cloak by tick", [1,10,40,89,120,134,148,178,295].map(t=>[t,...strength[t]]));
  // game_engine_apply_appearance_traits requests the original 4 second ramp.
  assert(strength[89].every(s=>s>0 && s<1),"still fading after three seconds");
  assert.deepEqual(strength[134],[1,1],"both players fully cloaked");
  assert(strength[148][0]<1 && strength[148][1]===1,"only the shooter is exposed");
  assert(strength[295][0]===1 && strength[178][0]>strength[148][0],"the shooter's camouflage recovers");
}
if(grenadeTest){
  const names=[...throws].map(p=>p.split("\\").at(-1));
  console.log("Particle attachments",followers,emitted,lastLive);
  for (const i of [0,1]) {
    assert(followers[i]>0,"no in-flight attachment");
    if(!floor) {
      assert(emitted[i].has("wispy_smoke_small_additive"),"missing in-flight smoke");
      assert(emitted[i].has("soft_smoke_small_projectile_lighting"),"missing lit smoke");
    }
    assert.equal(lastLive[i],0,"lingering grenade trail");
  }
  const burn=[...contactPaths].filter(p=>p.includes("firebomb_grenade")&&p.endsWith("_loop"));
  console.log("Launches",names,"fire systems",burn);
  assert(names.some(n=>n.includes("claymore_grenade_fragment")),"timed fragments launched");
  assert(names.some(n=>n.includes("tertiary")),"second-generation Firebomb particles launched");
  assert(burn.length>=1,"ground fire attached and replicated");
}
console.log("PASS",games,"matched sessions,",verified,"verified guest ticks");
