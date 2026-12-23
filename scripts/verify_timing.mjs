// Event tests use the release module and independent animation manifests.
// The HUD, first person pose and world should all agree about each event.
import assert from "node:assert/strict";
import {loadSim,frame,hud,json,buffer} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {parseFpAnims,parseSpartanSkin} from "../web/src/packs.js";
import {FpAnimator} from "../web/src/fp_anim.js";

const sim=await loadSim();
const fm=json("fp_anims.json"), unit=json("spartan_anims.json");
const graphs=await parseFpAnims(buffer("fp_anims.bin"),fm);
const fp=new FpAnimator(graphs,parseSpartanSkin(buffer("fp_arms_skin.bin")),json("models_manifest.json"));
const ids=Object.keys(json("sandbox_data.json").weapons);
const yaw=frame(sim).cam[3];
let weaponName, graph;
function step(btn=0,give=-1,gear=-1) {
  sim.sim_set_player_input(0,0,yaw,.25,btn,0,give,gear);
  assert.equal(sim.sim_step(1/30),1);
  return hud(sim);
}
function setup(id){
  assert.equal(sim.sim_reset_match(0,0,117),0);
  weaponName=id;
  graph=fm.graphs[fm.weapons[id]].clips;
  fp.reset();
  const h=step(0,ids.indexOf(id));
  assert.equal(h.weapon.id,id);
  assert.equal(h.player.action_kind,1,id);
  const duration=graph.ready.frames;
  for(let i=1;i<duration;i++) {
    const row=step();
    assert.equal(row.player.action_kind,i+1<duration?1:0,id+" ready frame "+i);
  }
  return h.weapon;
}
function fpFrame(h) {
  const {f,u,cam}=frame(sim),p=h.player;
  assert.equal(h.weapon.mag,f[u+17]);
  assert.equal(h.weapon.mag,p.mag);
  const draw=fp.evaluate({weaponName,fireSeq:p.fire_seq,rounds:p.mag,ammoFrame:p.ammo_frame,
    reloadProgress:f[u+27],reloadStage:p.reload_stage,reloadEmpty:p.reload_empty,
    actionKind:p.action_kind,actionProgress:f[u+29],motion:cam.slice(20,30),dt:1/30});
  assert.ok(draw.weaponMat.every(Number.isFinite));
  return draw.clipName;
}
function shot(){
  step(BTN.FIRE_PRIMARY);
  let h;
  for(let i=1;i<=16;i++) h=step();
  return h.weapon;
}
function key(c,type=0){return c.keyframes.find(k=>k.type===type)?.frame??c.frames;}

let magazines=0;
for(const id of ids) {
  const anim=fm.graphs[fm.weapons[id]]?.clips;
  if(!anim?.reload_full||anim.reload_enter)continue;
  const start=setup(id),spent=shot();
  assert.ok(spent.mag<start.mag,id);
  let h=step(BTN.RELOAD);
  const clip=graph.reload_full;
  for(let tick=0;tick<clip.frames;tick++) {
    assert(h.alive,id);
    assert.equal(h.player.reload_stage,1);
    assert.equal(h.player.reload_empty,false);
    assert.equal(fpFrame(h),"reload_full",id+" tick "+tick);
    const loaded=tick>=key(clip)?start.mag:spent.mag;
    assert.equal(h.weapon.mag,loaded,id+" wrong transfer frame "+tick);
    assert.equal(h.weapon.reserve,start.reserve-loaded+spent.mag,id+" reserve");
    h=step();
  }
  assert.equal(h.player.reload_stage,0);
  assert.equal(fpFrame(h),"idle",id);
  magazines++;
}
assert.equal(magazines,14);
const br=setup("battle_rifle");
for(let i=0;i<12;i++)assert.equal(shot().mag,br.mag-3*(i+1));
let h=step(BTN.FIRE_PRIMARY);
assert(h.audio_events.some(x=>x.key==="br_reload_empty"));
for(let t=0;t<graph.reload_empty.frames;t++){
  assert.equal(h.player.reload_empty,true);
  assert.equal(fpFrame(h),"reload_empty","empty clip must survive transfer");
  assert.equal(h.weapon.mag,t<34?0:36);
  h=step();
}
assert.equal(h.player.reload_stage,0);
setup("assault_rifle"); shot();
h=step(BTN.RELOAD);
const unlock=key(graph.reload_full,4);
for(let i=1;i<=unlock;i++){
  h=step(i>=unlock-1?BTN.FIRE_PRIMARY:0);
  assert.equal(h.player.reload_stage,i<unlock?1:0);
  if(i>=key(graph.reload_full))assert.equal(h.weapon.mag,i===unlock?31:32);
}

// Two consecutive insertions must each play from frame zero. No round
// transfers in the entry and exit clips, even when the button is held.
const sg=setup("shotgun");shot();
for(let i=0;i<24;i++)step();
assert.equal(shot().mag,sg.mag-2);
h=step(BTN.RELOAD);
for(const [stage,clip,prior] of [[2,"reload_enter",4],[3,"reload_continue_empty",4],
  [3,"reload_continue_empty",5],[4,"reload_exit",6]]) {
  const c=graph[clip];
  for(let i=0;i<c.frames;i++) {
    assert.equal(h.player.reload_stage,stage,clip);
    assert.equal(fpFrame(h),clip);
    assert.equal(h.weapon.mag,prior+Number(stage===3 && i>=key(c)));
    assert(Math.abs(h.player.reload_progress-i/c.frames)<.0011);
    h=step();
  }
}
assert.equal(h.player.reload_stage,0);
assert.equal(h.weapon.reserve,sg.reserve-2);
let pairs=0;
for(const name of Object.keys(fm.weapons)){
  const g=fm.graphs[fm.weapons[name]].clips;
  if(!g.reload_full_right || !unit.tracks[name].dual_combat)continue;
  const out=fp.evaluate({weaponName:name,dualName:name,reloadStage:1,reloadEmpty:true,
    reloadProgress:.7,dualReloadStage:1,dualReloadEmpty:false,dualReloadProgress:.25});
  assert.equal(out.clipName,"reload_empty_right");
  assert.equal(out.dualClipName,"reload_full_left");
  assert.ok(out.dualMirrored);
  pairs++;
}
assert.equal(pairs,4);
console.log("Reload events OK.",magazines,"magazines, empty/partial, interruptions, paired hands, multi-round loop");

let throws=0;
for(const id of Object.keys(fm.weapons)) {
  setup(id);
  const track=unit.clips[unit.tracks[id].combat.throw_grenade];
  const release=key(track);
  h=step(BTN.THROW_GRENADE);
  for(let i=0;i<=release;i++){
    assert.equal(h.player.action_kind,5,id);
    assert.equal(h.grenades[0],i>=2?1:2,id);
    assert.equal(frame(sim).h[7],i===release?1:0,id+" frame "+i);
    assert.equal(h.audio_events.some(e=>e.key==="grenade_throw"),i===release,id);
    if(i<release)h=step();
  }
  assert.equal(fpFrame(h),"throw_grenade");
  throws++;
}
assert.equal(throws,24);
let gear=0;
const catalog=hud(sim).equipment_catalog;
for(const [i,{id}] of catalog.entries()){
  if(id.startsWith("powerup_"))continue;
  setup("battle_rifle");
  step(0,-1,i);
  h=step(BTN.USE_EQUIPMENT);
  const track=unit.clips[unit.tracks.battle_rifle.combat.throw_equipment];
  const release=key(track);
  assert.equal(release,12);
  for(let t=0;t<=release;t++) {
    assert.equal(h.player.action_kind,6,id);
    assert.equal(h.equipment?.id,t<2?id:undefined,id);
    assert.equal(frame(sim).h[9],t===release?1:0,id);
    if(t<release)h=step();
  }
  assert.equal(fpFrame(h),"throw_equipment");
  gear++;
}
assert.equal(gear,9);
console.log("Unit motor OK.",throws,"carried stances and",gear,"deployments");
