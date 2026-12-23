import assert from "node:assert/strict";
import {approach,finishSeat} from "./vehicle_approach.mjs";
import {loadSim,frame,json,bytes,buffer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin,VEHICLE_STRIDE} from "../web/src/packs.js";
import {PhysicsHost} from "../web/src/havok.js";
import {BTN} from "../web/src/input.js";
import {createMat4,fromPosYawPitchRoll} from "../web/src/mat4.js";
const defs=json("vehicles.json").classes, skin=parseSpartanSkin(buffer("spartan_skin.bin")),ragdoll={...json("ragdoll.json"),vehicles:defs};
const meta=json("valhalla_meta.json"),war=meta.vehicles.find(v=>v.id==="warthog");
let [x,y,z]=war.position,[yaw]=war.rotation;
async function test(meta,buttons=0){
 const s=await loadSim("valhalla",0,0,117,meta);
 const h=await PhysicsHost.init(s,skin,ragdoll,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
 const step=(button=buttons,fwd=0,angle=yaw,pitch=0,right=0,dt=1/30,give=-1)=>{
  s.sim_set_player_input(fwd,right,angle,pitch,button,0,give,-1);
  h.update(s.sim_step(dt),[]);
  return frame(s)
 };
 const vrow=(index=0)=>{const {h:a,f}=frame(s);return Array.from(f.slice(a[19]+index*VEHICLE_STRIDE,a[19]+(index+1)*VEHICLE_STRIDE))};
 return {s,h,step,vrow}
}
const fmt=a=>Array.from(a,x=>+x.toFixed(3));
function arrange(v=war,dist=.86){
 meta.spawns=[{...meta.spawns[0],position:[x-dist*Math.sin(yaw),y+dist*Math.cos(yaw),z+.27]}];
 meta.vehicles=[v];meta.weapons=[];meta.equipment=[];
}

const selection=process.argv.slice(2);
let seats=0,fired=0;
const errors=[];
const dist=(a,b)=>Math.hypot(...a.slice(0,3).map((v,i)=>v-b[i]));
for(const d of defs.filter(d=>!selection.length||selection.includes(d.id))){
  // Start at the authored entry, on actual Valhalla terrain. The isolated
  // fixture moves only spawns and placements, never simulation state.
  // The wreck lacks driver and passenger door markers. Only the
  // turret is reachable from outside on the supplied model.
  const entry=d.id==="warthog_wrecked_turret"?d.seats.find(s=>s.gunner):d.seats.find(s=>s.driver)??d.seats[0];
  const pos=[x,y,z+.35];
  arrange({...war,id:d.id,path:d.path,position:pos,rotation:[yaw,0,0]});
  const start=approach(d,d.seats.indexOf(entry),pos,yaw);
  meta.spawns[0].position=start.position;
  const {s,h,step,vrow}=await test(meta);
  try {
    step(BTN.INTERACT_PICKUP,0,start.yaw,start.pitch);
    finishSeat(s,step,[84,660]);
    const count=d.seats.filter(seat=>!(seat.flags&65536)).length;
    assert.equal(hud(s).vehicle?.label,entry.label,"first seat");
    assert.equal(hud(s).vehicle.seats,count);
    const seen=new Set();
    for(let slot=0;slot<count;slot++){
      const {vehicle}=hud(s);
      const seat=d.seats[vehicle.seat];
      assert.equal(seat.flags&65536,0);
      assert(!seen.has(vehicle.seat));
      seen.add(vehicle.seat);seats++;
      assert.equal(vehicle.label,seat.label);
      step();
      const before=vrow()[22];
      if(seat.weapon) {
        for(let i=0;i<16;i++) step(BTN.FIRE_PRIMARY,0,yaw,.25);
        assert(vrow()[22]>before,seat.label+" primary trigger, "+seat.weapon);
        if(!seat.weapon.endsWith("_horn"))fired++;
        if(seat.triggers[1].length && d.kind==="alien_fighter"){
          const secondary=vrow()[22];
          for(let i=0;i<22;i++)step(BTN.FIRE_SECONDARY,0,yaw,.25);
          assert(vrow()[22]>secondary,"secondary trigger");
        }
      }
      step();
      if(count>1)step(BTN.SWAP_WEAPON);
    }
    assert.equal(hud(s).vehicle?.label,entry.label);
    if(d.id==="warthog_wrecked_turret"){
      step();step(BTN.SWAP_WEAPON);step();
      assert(hud(s).vehicle.driver,"seat change to driver");
    }
    const origin=vrow();
    let distance=0,advance=0,last=frame(s).cam.slice(0,3);
    for(let i=0;i<240;i++){
      // vehicle_type_vtol::compute_throttle reads player facing. Only
      // AI units pass a vertical throttle. Exercise the full climb range.
      const pitch=d.kind==="vtol"&&i<150?.30:d.kind==="alien_fighter"?.2:.05;
      const {cam}=step(0,1,yaw,pitch,0,1/120);
      const row=vrow();
      assert.equal(row.length,VEHICLE_STRIDE);
      assert(cam.every(Number.isFinite)&&row.every(Number.isFinite));
      const delta=dist(cam,last);
      if(i>40 && delta>.0001)advance++;
      last=cam.slice(0,3);
      distance=Math.max(distance,dist(row,origin));
    }
    if(d.kind==="turret")assert(distance<.001,"fixed turret moved");
    else {
      assert(distance>.5,"failed to drive");
      assert(advance>70,"camera still ticking at 30 Hz: "+advance);
    }
    if(d.kind==="vtol")assert(vrow()[2]>origin[2]+1,"no VTOL lift");
    step(BTN.INTERACT_PICKUP);finishSeat(s,step,[85]);step();
    assert(!hud(s).vehicle,"failed to exit");
    assert(h.players.has(0),"player collision proxy not restored");
    assert.equal(s.sim_update_vehicle(987654,0,0,0,0,0,0,0,0,0,0,0,0,0),0);
    console.log(d.id,count,"seats",distance.toFixed(2),"WU",advance,"camera updates");
  }catch(e){
    errors.push(d.id+" "+e.message);
    console.error("FAIL",d.id,e.message,fmt(vrow().slice(0,9)));
  }finally{h.dispose();}
}
assert.deepEqual(errors,[]);
if(!selection.length || selection.includes("warthog")){
  // Real input and real terrain. The short placement timer keeps this test fast.
  arrange({...war,respawn:2},5);
  // Stand downhill. The opposite approach knocks the chassis behind
    // the crest, which legitimately blocks the follow-up impact.
    meta.spawns[0].position=[x+5*Math.cos(yaw),y+5*Math.sin(yaw),z+.8];
  const {s,h,step,vrow}=await test(meta);
  const ids=Object.keys(json("sandbox_data.json").weapons);
  let destroyed,handle,damage=false,displaced=false;
  const [cx,cy,cz]=defs.find(d=>d.id===war.id).inertia[0];
  try {
    for(let i=0;i<220;i++){
      const {cam}=frame(s);
      // Follow the physical center after each impact. The chassis can
      // roll over the crest and expose clear air beneath its rear axle.
      const body=vrow();
      const m=fromPosYawPitchRoll(createMat4(),...(body.length?body.slice(0,6):[...war.position,...war.rotation]));
      const [a,b,c]=[0,1,2].map(k=>m[12+k]+m[k]*cx+m[k+4]*cy+m[k+8]*cz);
      const give= i===10 || i===104 ? ids.indexOf("rocket_launcher") : i===100 ? ids.indexOf("assault_rifle") : -1;
      const r=step(i<60||destroyed||i%3===0?0:BTN.FIRE_PRIMARY,0,
        Math.atan2(b-cam[1],a-cam[0])||0,Math.atan2(c-cam[2],Math.hypot(a-cam[0],b-cam[1]))||0,0,1/30,give);
      assert.equal(h.vehicles.size,r.h[18]);
      if(!r.h[18]){
        if(!destroyed){
          destroyed=i;
          assert(hud(s).audio_events.some(e=>e.key.startsWith("vehicle/death/")));
        }
        continue;
      }
      const row=vrow();
      handle??=row[13];
      if(destroyed){
        assert.equal(i-destroyed,60);
        assert.notEqual(row[13],handle);
        assert.equal(row[14],1);
        assert(dist(row,war.position)<.01);
        assert.equal(s.sim_update_vehicle(handle,0,0,0,0,0,0,0,0,0,0,0,0,0),0);
        console.log("Impact, destruction, removal and respawn after",i-destroyed,"ticks");
        break;
      }
      damage||=row[14]>0 && row[14]<1;
      displaced||=dist(row,war.position)>.3;
    }
    assert(destroyed && damage && displaced && h.vehicles.size===1 && vrow()[13]!==handle);
  }finally{h.dispose();}
}
if(!selection.length || selection.includes("mongoose")){
  // Approach through the entrance. The center of the vehicle field is
  // already halfway out of the launcher, above the road.
  for(const fromEntrance of [true,false]){
  const lift=meta.lifts[0].fields.find(f=>fromEntrance?f.shape.base.name==="launch_trigger":f.vehicles);
  const d=defs.find(d=>d.id==="mongoose"),driver=d.seats[0];
  [x,y,z]=lift.derived_world.center;
  yaw=Math.PI/2;
  arrange({...war,id:d.id,path:d.path,position:[x,y,z],rotation:[yaw,0,0]});
  const start=approach(d,0,[x,y,z],yaw);
  meta.spawns[0].position=start.position;
  const {s,h,step,vrow}=await test(meta);
  try {
    let rise=0,landed=0,contacts=0,active=0;
    // The vehicle can bounce off the boulder on its way down. Require
    // sustained tire contact and low vertical speed below the launcher,
    // rather than equating a fixed elapsed time with a completed landing.
    for(let i=0;i<240;i++){
      const r=i===0?step(BTN.INTERACT_PICKUP,0,start.yaw,start.pitch):step();
      const row=vrow();
      rise=Math.max(rise,row[2]-z);
      const part=h.vehicles.get(row[13]);
      if(h.phantomHits.get(part.body[0])?.includes(2))active++;
      if (!fromEntrance && i===32) {
        // No synthetic horizontal boost halfway up. The fired body only
        // intersects the vehicle field for nine ticks of its flight.
        assert.equal(active,9);
        assert(Math.abs(row[7]-3.857)<.002 && rise>1.90 && rise<1.93);
        break;
      }
      assert.equal(hud(s).vehicle?.label,driver.label);
      assert(r.cam.every(Number.isFinite));
      if (rise>2 && row[1]>y+9 && row[2]<z && row[42]!==0 && Math.abs(row[8])<.25) {
        if(++contacts>=5){landed=i;break;}
      } else contacts=0;
    }
    if(!fromEntrance) continue;
    assert(active>9 && landed>0,"occupied Mongoose did not land on the distant terrain");
    console.log("Valhalla occupied Mongoose lift rise",rise.toFixed(3),"WU, landed at",landed);
  }finally{h.dispose();}
  }
}
if(!selection.length){
  assert.equal(seats,48);
  assert.equal(defs.length,23);
}
console.log("Vehicle coverage",seats,"player seats",fired,"mounted fire checks");
