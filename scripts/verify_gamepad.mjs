// Exercise standard Gamepad slots through the production button resolver and match ABI.
import assert from "node:assert/strict";
import { InputController, BTN } from "../web/src/input.js";
import { loadSim, json, hud } from "./wasm_test.mjs";
import { approach } from "./vehicle_approach.mjs";
import { defs, floor } from "./vehicle_fixture.mjs";

const pad = { connected:true, index:0, mapping:"standard", axes:[0,0,0,0],
  buttons:Array.from({length:16},()=>({value:0,pressed:false})) };
Object.defineProperty(globalThis,"navigator",{configurable:true,value:{getGamepads:()=>[pad]}});
globalThis.window = {addEventListener(){}};
globalThis.document = { ...window, documentElement: {classList:{toggle(){}}} };
const button = (i,v) => {pad.buttons[i] = {value:v,pressed:v>.5}};
const scores = [];
let pause = 0;
const c = new InputController({addEventListener(){}}, {
  onToggleScoreboard: on=>scores.push(on), onEscape: ()=>pause++
});
let s = await loadSim();
c.bindSimulation(s);
c.setLook(0,0);
c.setGameplayActive(true);
const slots=[6,7,12,13,14,15,9,8,10,11,0,1,2,3,4,5];
const layouts=[
  [10,14,13,15,14,11,12,0,1,0,11,6,7,8,9,4],
  [10,14,13,15,14,11,12,1,0,1,11,6,7,8,9,4],
  [10,14,13,15,14,0,12,11,1,0,11,6,7,8,9,4],
  [10,14,13,15,14,9,12,0,1,0,11,6,7,8,11,4],
  [14,10,13,11,10,15,12,0,1,0,15,6,7,8,9,4],
  [10,12,13,11,12,15,2,0,1,0,15,6,7,8,9,4],
];
const sample = (dt=1/30, dual=false, seated=false) => c.sample(dt,dual,seated);
function press(i, dual=false, seated=false) {
  s.sim_clear_pad();
  button(i,1);
  const frames=[sample(.016,dual,seated),sample(.032,dual,seated),sample(.12,dual,seated)];
  button(i,0);
  frames.push(sample(.016,dual,seated));
  return frames;
}
for (let p=0;p<layouts.length;++p) {
  c.layout=p;
  c.applySettings();
  const map=layouts[p];
  assert.deepEqual(map.map((_,i)=>s.sim_pad_binding(p,i)),map);
  const hit=(action,dual=false,seated=false)=>press(slots[map[action]],dual,seated);
  for(const [action,expected] of [[0,BTN.JUMP],[5,BTN.MELEE],[6,BTN.USE_EQUIPMENT],
      [7,BTN.THROW_GRENADE],[8,BTN.FIRE_PRIMARY],[13,BTN.CROUCH],[14,BTN.ZOOM]]) {
    const [first,,,release]=hit(action);
    assert.ok(first.buttons&expected,`preset ${p} action ${action} got ${first.buttons}`);
    assert.equal(release.buttons&expected,0);
  }
  assert.equal(hit(1)[3].switchGrenade,1);
  assert.equal(hit(1,true)[3].switchGrenade,0);
  assert.equal(hit(2)[3].buttons,BTN.SWAP_WEAPON);
  for (const [a,reload,held] of [[3,BTN.RELOAD_RIGHT,BTN.INTERACT_PICKUP],[4,BTN.RELOAD_LEFT,BTN.DUAL_WIELD_PICKUP]]) {
    const sequence=hit(a,true);
    assert.equal(sequence[0].buttons,reload);
    assert.equal(sequence[1].buttons,0);
    assert.equal(sequence[2].buttons,held);
    assert.equal(sequence[3].buttons,0);
  }
  assert.equal(hit(3,false,true)[0].buttons,BTN.INTERACT_PICKUP);
  assert.equal(press(6,true)[0].buttons,BTN.FIRE_SECONDARY);
  assert.equal(press(7,true)[0].buttons,BTN.FIRE_PRIMARY);
  // A click completed within one callback is a pulse. Releasing the
  // mouse must not cancel a physical trigger still held on the gamepad.
  for (const [edge,slot,action] of [["primaryDownEdge",7,BTN.FIRE_PRIMARY],
                                   ["secondaryDownEdge",6,BTN.FIRE_SECONDARY]]) {
    s.sim_clear_pad();
    c[edge]=true;
    assert.equal(sample(.1,true).clicks,action);
    assert.equal(sample(.1,true).buttons & action,0);
    c[edge]=true;
    button(slot,1);
    const held=sample(.1,true);
    assert.equal(held.buttons & action,action);
    assert.equal(held.clicks,0);
    button(slot,0);
    sample(.1,true);
  }
  c.secondaryDownEdge=true;
  assert.equal(sample(.1,false).clicks,BTN.ZOOM);
  c.secondaryDownEdge=true;
  assert.equal(sample(.1,false,true).clicks,BTN.FIRE_SECONDARY);
}
c.layout=0;c.applySettings();
press(9);
assert.equal(pause,1);
press(8);
assert.deepEqual(scores.slice(-2),[true,false]);
button(8,1); sample();
pad.connected=false; sample();
assert.equal(scores.at(-1),false);
assert.equal(c.controlHints,null);
button(8,0);pad.connected=true;
press(0);
assert.equal(c.controlHints.E,"RB");
assert.equal(c.controlHints.Q,"B");
const probe=[r=>r.moveRight,r=>r.moveFwd,r=>r.yaw,r=>r.pitch];
for(const [sticks,expected] of [[0,[0,1,2,3]],[1,[2,3,0,1]],[2,[2,1,0,3]],[3,[0,3,2,1]]]) {
  c.sticks=sticks; c.applySettings();
  for(let i=0;i<4;i++) {
    pad.axes.fill(0);pad.axes[i]=-.8;c.setLook(0,0);
    const r=sample();
    assert.deepEqual(probe.map(f=>Math.abs(f(r))>1e-6),expected.map((_,j)=>j===expected[i]));
  }
}
pad.axes.fill(0);
c.sticks=0;c.applySettings();
const step=(give=-1)=>{
  const state=hud(s), r=sample(1/30,!!state.dual_weapon,!!state.vehicle);
  s.sim_set_player_input(r.moveFwd,r.moveRight,r.yaw,r.pitch,r.buttons,r.switchGrenade,give,-1);
  s.sim_step(1/30);
  return hud(s);
};
const wait=n=>{for(let k=0;k<n;k++) step()};
step(Object.keys(json("sandbox_data.json").weapons).indexOf("sniper_rifle"));
wait(22);
const near=(a,b)=>assert.ok(Math.abs(a-b)<2e-6,`${a} != ${b}`);
let base;
for(const zoom of [1,4,9,1]) {
  assert.equal(hud(s).player.zoom_mag,zoom);
  for(const hz of [30,60,120,144]) {
    pad.axes[2]=-.6;pad.axes[3]=-.5;c.setLook(0,0);
    const r=sample(1/hz);
    base ??= [r.yaw*hz,r.pitch*hz];
    near(r.yaw*hz,base[0]/zoom);
    near(r.pitch*hz,base[1]/zoom);
    pad.axes.fill(0);
    c.setLook(0,0);c.rawDx=18;c.rawDy=-11;
    const m=sample(1/hz);
    near(Math.abs(m.yaw),18*.022*Math.PI/180/zoom);
    near(Math.abs(m.pitch),11*.022*Math.PI/180/zoom);
  }
  button(11,1);step();button(11,0);wait(14);
}

// Real entry, dismount and the frame-13 detach on both support mounts.
for(const id of ["warthog","machinegun_turret","plasma_cannon"]) {
  const meta=json("valhalla_meta.json"), d=defs.find(v=>v.id===id);
  const position=[0,0,.35], start=approach(d,0,position);
  meta.vehicles=[{...meta.vehicles.find(v=>v.id==="warthog"),id,path:d.path,position,rotation:[0,0,0]}];
  meta.spawns=[{...meta.spawns[0],position:start.position}];
  meta.weapons=[];meta.equipment=[];meta.crates=[];meta.lifts=[];meta.kill_drop_top_z=-20;
  s=await loadSim("valhalla",0,0,117,meta,floor());
  c.bindSimulation(s);
  c.setLook(start.yaw,start.pitch);
  button(5,1);
  let entry;
  for(let i=0;i<8;i++) {let h=step();if(h.vehicle&&!entry)entry=i+1;}
  button(5,0);
  wait(60);
  const key=id==="warthog"?5:1;
  const v=hud(s).vehicle;
  button(key,1);const active=step().vehicle;button(key,0);
  wait(40);
  const h=hud(s);
  assert.equal(entry,3);
  assert.equal(v.id,id);
  assert.equal(active.id,id);
  assert.ok(!h.vehicle);
  if(key===1) {
    assert.equal(h.weapon.id,id);
    assert.equal(h.weapon.mag,200);
  }
}
console.log("Gamepad OK. Six Xbox layouts, four stick layouts, tap and hold, dual triggers, 30/60/120/144 Hz mouse and stick zoom, entry, exit and detach.");
