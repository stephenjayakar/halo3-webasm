// Two coplanar H3C1 triangles for isolated drive and airborne checks. The
// vehicle, input ABI, 30 Hz simulation, controller tags and Havok are real.
import assert from "node:assert/strict";
import {loadSim,frame,json,bytes,buffer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin,VEHICLE_STRIDE,FRAME_VERSION} from "../web/src/packs.js";
import {PhysicsHost} from "../web/src/havok.js";
import {BTN} from "../web/src/input.js";
import {approach} from "./vehicle_approach.mjs";
import {VehicleRigs} from "../web/src/vehicle_rig.js";

export const defs=json("vehicles.json").classes;
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const ragdoll={...json("ragdoll.json"),vehicles:defs};
const library=json("vehicle_models.json");

export function floor(grade=0,wallX=null) {
  const wall=wallX!=null;
  const buf=Buffer.alloc(wall?138:78);
  buf.write("H3C1");
  let offset=4;
  const u=x=>{buf.writeUInt16LE(x,offset);offset+=2};
  [1,0,wall?8:4,wall?4:2,1].forEach(u);
  for(const [x,y] of [[-140,-140],[140,-140],[140,140],[-140,140]]) {
    for(const v of [x,y,x*grade]){buf.writeFloatLE(v,offset);offset+=4;}
  }
  if(wall)for(const [y,z] of [[-120,-120],[-120,120],[120,120],[120,-120]]) {
    for(const v of [wallX,y,z]){buf.writeFloatLE(v,offset);offset+=4;}
  }
  [0,1,1,65534,2,1].forEach(u);
  if(wall)[1,1,1,65534,2,1].forEach(u);
  [wall?4:2,0].forEach(u);
  assert.equal(offset,buf.length);
  return buf;
}

export async function spawn(id,grade=0,altitude=.35,{seatIndex,wallX,sandbox}={}) {
  const meta=json("valhalla_meta.json"),d=defs.find(v=>v.id===id);
  const seat=d.seats[seatIndex]??d.seats.find(v=>v.driver),position=[0,0,altitude];
  const vehicle=meta.vehicles.find(v=>v.id==="warthog");
  meta.vehicles=[{...vehicle,id,path:d.path,position,rotation:[0,0,0]}];
  const start=approach(d,d.seats.indexOf(seat),position);
  meta.spawns=[{...meta.spawns[0],position:start.position}];
  meta.weapons=[];meta.equipment=[];meta.crates=[];meta.lifts=[];meta.kill_drop_top_z=-20;
  const s=await loadSim("valhalla",0,0,117,meta,floor(grade,wallX),sandbox);
  const h=await PhysicsHost.init(s,skin,ragdoll,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
  const rigs=new VehicleRigs(library,defs,0);
  function step(button=0,fwd=0,angle=0,pitch=0,right=0,dt=1/30) {
    s.sim_set_player_input(fwd,right,angle,pitch,button,0,-1,-1);
    h.step(dt,[]);
    const {h:header,f}=frame(s);
    assert.equal(header[1],FRAME_VERSION);
    assert.equal(header[18],1,id+" left the test terrain");
    const row=Array.from(f.subarray(header[19],header[19]+VEHICLE_STRIDE));
    assert(row.every(Number.isFinite),id+" nonfinite state");
    return row;
  }
  function pose() {
    const {h:header,f}=frame(s);
    rigs.update(header,f,h.vehicles);
    const rig=rigs.active.values().next().value;
    assert(rig.bones.every(Number.isFinite));
    return rig;
  }
  function run(ticks,...args) {
    let r;
    for(let i=0;i<ticks;i++)r=step(...args);
    return r;
  }
  try {
    step(BTN.INTERACT_PICKUP,0,start.yaw,start.pitch);
    assert.equal(hud(s).vehicle?.label,seat.label,id+" failed driver entry");
    return {s,h,rigs,pose,run,step,d};
  }catch(err){h.dispose();throw err;}
}
