// Exercise the production ABI. No changes to loadouts or simulated contact flags.
import assert from "node:assert/strict";
import { loadSim, frame, json, hud } from "./wasm_test.mjs";
import { Effects } from "../web/src/effects.js";
import { InputController, BTN } from "../web/src/input.js";

const s = await loadSim();
const yaw = frame(s).cam[3];
const data = json("sandbox_data.json");
const ids = Object.keys(data.weapons);
const step = ({fwd=0, buttons=0, give=-1, equipment=-1, aim=yaw, pitch=0}={}) => {
  s.sim_set_player_input(fwd,0,aim,pitch,buttons,0,give,equipment);
  s.sim_step(1 / 30);
  return hud(s);
};
const reset = (mode=0,seed=117) => assert.equal(s.sim_reset_match(0,mode,seed),0);

for (let t=0; t<250; ++t) {
  const state=step({fwd:t<125?1:-1});
  assert.ok(state.player.grounded, "ramp lost contact on tick "+t);
  if (t===111) {
    const {f,u}=frame(s);
    assert.ok(f[u+2]>18);
  }
}
assert.equal(step({buttons:BTN.JUMP}).player.grounded,false);
console.log("Guardian incline, descent and jump passed");

const eligible = new Set(data.weapon_selections.filter(([,w])=>w>0).map(([id])=>id));
assert(!eligible.has("plasma_cannon"));
const seen=new Set();
for (let seed=1; seed<=128; ++seed) {
  reset(3,seed);
  const {weapon:a,secondary:b}=hud(s);
  assert(eligible.has(a.id) && eligible.has(b.id) && a.id!==b.id);
  seen.add(a.id); seen.add(b.id);
  const duration=data.weapons[a.id].action_frames.combat_put_away[0];
  for (let i=0; i<duration; ++i) {
    const sw=step({buttons:i===0?BTN.SWAP_WEAPON:0});
    assert.equal(sw.weapon.id,a.id);
    assert.equal(sw.player.action_kind,2);
  }
  assert.equal(step().weapon.id,b.id);
}
assert.deepEqual(seen,eligible);
console.log("Fiesta verified",seen.size,"eligible weapons");

for (const [button,action,blast] of [[BTN.FIRE_PRIMARY,9,true],[BTN.MELEE,3,false]]) {
  reset();
  const equip=step({give:ids.indexOf("gravity_hammer")});
  for(let i=0;i<20;i++) step();
  const swing=step({buttons:button});
  assert.equal(swing.player.action_kind,action);
  const sounds=[];
  let after;
  for(let i=0;i<45;i++) {
    after=step();
    sounds.push(...after.audio_events.map(e=>e.key));
  }
  assert.equal(sounds.includes("hammer_blast"),blast);
  assert.equal(after.weapon.battery<equip.weapon.battery,blast);
}
console.log("Hammer strike, unassisted swing, charge and audio passed");
reset();
const eq=hud(s).equipment_catalog.findIndex(e=>e.id==="powerup_blue");
const camo=step({equipment:eq});
assert(camo.audio_events.some(e=>e.key==="invisibility_activate"));
assert(!camo.audio_events.some(e=>e.key==="shield_recharge"));

const palette={};
const fx = new Effects(null, json("effects.json"),data.tags);
const bolts = {};
for (const weapon of ["plasma_rifle_red","plasma_rifle","beam_rifle","battle_rifle"]) {
  reset();
  step({give:ids.indexOf(weapon)});
  for(let i=0; i<20; ++i) step();
  const events=[];
  const plasma=weapon.startsWith("plasma_rifle");
  const path=data.weapons[weapon].barrels[0].projectile;
  const def=data.tags[path];
  let previousAge=-1, impact=false;
  for(let t=0;t<13;t++){
    const state=step({buttons:t===0?BTN.FIRE_PRIMARY:0,pitch:plasma?-0.14:0});
    events.push(...state.audio_events.map(e=>e.key));
    const {f,h}=frame(s);
    if (h[7]) palette[weapon]=Array.from(f.slice(h[8]+9,h[8]+12));
    if (!plasma) continue;
    if (h[7]) {
      const o=h[8], profile=fx.definition.projectiles[f[o+13]], age=f[o+16];
      assert.equal(profile.path,path);
      assert.ok(age > previousAge, "projectile age must advance");
      assert.equal(f[o+15], t===0 ? 1 : 0, "hand marker only during first tick");
      assert.ok(Math.abs(Math.hypot(...f.slice(o+6,o+9))-def["initial velocity"])<0.01);
      const phase=fx._resolveProjectileProfile(profile, age);
      assert.ok(phase.volume.source.includes("/"+weapon+"/fx/"));
      bolts[weapon]=phase.volume.layers;
      previousAge=age;
    }
    for (let i=0;i<h[11];i++) {
      const v=h[12]+i*13;
      // This trajectory ends on the BSP. The terminal tracer carries the
      // collision point at +3. Kind 2 is reserved for a shield contact.
      if (f[v+11]!==0 || h[7]) continue;
      assert.ok(Math.hypot(f[v+3]-f[v],f[v+4]-f[v+1],f[v+5]-f[v+2]) > 0);
      impact=true;
      for (let j=0; j<3; ++j) assert.equal(f[v+6+j],palette[weapon][j],"impact color");
    }
  }
  if(plasma) assert.ok(impact && previousAge>=0,weapon+" in-flight effect and impact");
  assert.equal(events.filter(e=>e===weapon+"_fire").length,1,weapon);
}
assert(palette.plasma_rifle_red[0]>palette.plasma_rifle_red[2]);
assert(palette.plasma_rifle[2]>palette.plasma_rifle[0]);
assert(bolts.plasma_rifle_red[1].thickness[1] > bolts.plasma_rifle[1].thickness[1]);
const boltTags = ["plasma_rifle_red", "plasma_rifle"].map(w=>data.tags[data.weapons[w].barrels[0].projectile]);
assert.deepEqual(boltTags.map(t=>t["maximum range"]),[30,40]);
assert.equal(boltTags[0]["impact damage"],boltTags[1]["impact damage"]);
console.log("Camo, BR burst, Beam Rifle, both plasma effects and impacts passed");

const canvas={};
globalThis.document={pointerLockElement:canvas};
globalThis.window={innerWidth:1280,innerHeight:720};
const ctl=Object.assign(Object.create(InputController.prototype),{
  canvas,pointerLocked:true,gameplayActive:true,sensitivity:1,invertY:false,
  yaw:0,pitch:0,discardedMouseSamples:0,rawDx:0,rawDy:0,keys:new Set(),latchedButtons:0,
  keyActionStart:[null,null],
});
s.sim_reset_match(0,0,117);
ctl.bindSimulation(s);
ctl.setLook(0,0);
const count=.022*Math.PI/180;
const motion=(movementX,movementY)=>({movementX,movementY});
ctl._relativeMotion(motion(16,-32));
assert.equal(ctl.rawDy,-32);
for(const y of [-1080, 360, Infinity, NaN]) ctl._relativeMotion(motion(0,y));
assert.equal(ctl.rawDy,-32);
assert.equal(ctl.discardedMouseSamples,4);
const first=ctl.sample(1/60);
assert(Math.abs(first.pitch-32*count)<1e-5,first.pitch);
assert(Math.abs(first.yaw+16*count)<1e-5,first.yaw);
assert.equal(ctl.sample(1/60).pitch,first.pitch);
ctl._relativeMotion({getCoalescedEvents:()=>[motion(300,2),motion(300,-2),motion(300,1)]});
assert(Math.abs(ctl.sample(1/144).yaw+916*count)<1e-5);
ctl.invertY=true;
ctl.sensitivity=2.5;
ctl.applySettings();
ctl.setLook(0,0);
ctl._relativeMotion(motion(40,100));
const reversed=ctl.sample(1/120);
assert(Math.abs(reversed.pitch-250*count)<1e-5);
assert(Math.abs(reversed.yaw+100*count)<1e-5);
console.log("Pointer lock jumps and coalesced fast turns passed");

const look=(dx,dy=0,{keys=[0,0],stick=[0,0,0,0],hz=60,ms=1200}={})=>{
  const ptr=s.sim_player_look_step(1/hz,dx,dy,...stick,true,...keys,ms,false);
  assert(ptr);
  return [...new Float32Array(s.memory.buffer,ptr,10),...new Uint8Array(s.memory.buffer,ptr+40,4)];
};
const closeLook=(actual,expected,what,tolerance=1e-5)=>
  assert(Math.abs(actual-expected)<tolerance,what+" "+actual+" vs "+expected);
s.sim_set_look_settings(1,false);
s.sim_set_look_angles(0,0);
for (const hz of [30,60,120,144,240]) {
  const r=look(-200,-15,{hz});
  assert.equal(r[9],1,"unzoomed");
  closeLook(r[2],200*count,"raw yaw at "+hz);
  closeLook(r[3],15*count,"raw pitch at "+hz);
  assert.equal(r[10],1);
  assert.equal(r[11],1);
}
assert.equal(look(0,0,{ms:1699})[11],1);
assert.equal(look(0,0,{ms:1701})[11],0);
for (const sign of [-1,1]) {
  const rest=look(0,0,{stick:[7849,7849,8689,8689].map(x=>x*sign),ms:2000});
  assert(rest.slice(2,7).every(n=>n===0),"XInput noise leaked into movement/aim "+rest);
  const full=look(0,0,{stick:[32767*sign,0,-32767*sign,0],ms:2100});
  closeLook(full[6],-sign,"XInput strafe",.001);
  closeLook(full[2],sign*2*Math.PI/3/60,"XInput yaw",.00005);
}
s.sim_set_look_angles(0,0);
for(const name of ["battle_rifle","sniper_rifle","beam_rifle"]) {
  const weapon=data.weapons[name];
  const mags=weapon["magnification range"].slice(0,weapon["magnification levels"]);
  mags.push(1);
  step({give:ids.indexOf(name)});
  for(let i=0;i<22;i++)step();
  for(const mag of mags) {
    step({buttons:BTN.ZOOM});
    for(let i=0;i<14;i++)step();
    const input=look(100,25,{ms:2500});
    closeLook(input[9],mag,name+" magnification");
    closeLook(input[2],-100*count/mag,name+" zoom yaw");
    closeLook(input[3],-25*count/mag,name+" zoom pitch");
  }
}
console.log("Live movement, XInput deadzones, raw mouse, 500 ms suppression and zoom scaling passed");
