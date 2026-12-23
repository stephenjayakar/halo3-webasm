import assert from "node:assert/strict";
import {loadSim,frame,json,hud} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {floor} from "./vehicle_fixture.mjs";
const meta=json("guardian_meta.json");
meta.spawns=[{...meta.spawns[0],position:[0,0,0],facing:0}];
meta.weapons=[];meta.equipment=[];meta.crates=[];meta.lifts=[];meta.vehicles=[];meta.kill_drop_top_z=-20;
const sim=await loadSim("guardian",0,0,117,meta,floor());
const slot=hud(sim).equipment_catalog.findIndex(e=>e.id==="jammer");
const dt=1/30;
function step(btn=0,give=-1,yaw=0,pitch=.1,move=0) {
 sim.sim_set_player_input(move,0,yaw,pitch,btn,0,-1,give);
 sim.sim_step(dt); return hud(sim);
}
function eq(){
 const {f,h}=frame(sim);
 return h[9]?Array.from(f.subarray(h[10],h[10]+10)):null;
}
function deploy(){
 for(let i=0;i<26;i++)step();
 assert.equal(step(0,slot).equipment.id,"jammer");
 let h=step(BTN.USE_EQUIPMENT);
 for(let i=0;i<24&&!eq();i++)h=step();
 assert.equal(eq()?.[4],7); return h;
}
function enemies(h){return h.motion_sensor.quads.filter(q=>q.intensity===3)}

const current=h=>enemies(h).filter(q=>q.history_layer===9);
const counts=new Set(), trajectory=new Set();
let h=deploy();
for(let i=0;i<=612;i++){
  assert.equal(!!eq(),i<600,"unexpected lifetime at tick "+i);
  const points=current(h);
  assert(points.length<=16);
  assert(h.motion_sensor.quads.length<=160);
  if(i<=600){
    counts.add(points.length);
    if(points.length)trajectory.add(points[0].x.toFixed(5));
  }else assert.equal(points.length,0);
  if(i===600)assert(points.length>0,"depletion tick should register");
  if(i===601)assert.equal(enemies(h).at(-1).history_layer,8);
  if(i>=610)assert.equal(enemies(h).length,0);
  for(const p of points){
    assert.equal(p.shape,0);
    assert.equal(p.size,0);
    assert(Math.hypot(p.x,p.y)<1.0001,"off-sensor echo");
  }
  if(i%15===0){
    assert.deepEqual(hud(sim).motion_sensor,h.motion_sensor,"drawing advanced history");
  }
  h=step();
}
assert(counts.size>4 && trajectory.size>500);
assert.equal(sim.sim_reset_match(0,0,117),0);
assert.equal(enemies(hud(sim)).length,0);
deploy();
for(let i=0;i<40;i++)step();
const p=eq(), cam=frame(sim).cam;
const [a,b]=json("sandbox_data.json").equipment.jammer.damage_pill;
const center=p.slice(0,3).map((v,i)=>v+(a[i]+b[i])/2);
const pitch=Math.atan2(center[2]-cam[2],center[0]-cam[0]);
const start=hud(sim).weapon.mag;
for(let i=0; i<36&&eq();i++)h=step(BTN.FIRE_PRIMARY,-1,0,pitch);
assert.equal(eq(),null,"deployed jammer shielded from direct hits");
assert.equal(start-h.weapon.mag,4,"Guardian AR vs 25 vitality");
assert.equal(current(h).length,0);
assert(enemies(h).length>0,"old echoes should fade");
for(let i=0;i<10;i++)h=step();
assert.equal(enemies(h).length,0);
console.log("WASM jammer OK. 600 live ticks + history, "+Math.min(...counts)+" to "+Math.max(...counts)+" visible, "+trajectory.size+" positions, direct destruction and reset.");
