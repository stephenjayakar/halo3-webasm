// The real Valhalla map exercises perception, steering and flight. Small
// fixtures on the same collision pack isolate seat ownership and rollover.
import assert from "node:assert/strict";
import {loadSim,frame,json,bytes,buffer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin,UNIT_STRIDE,VEHICLE_STRIDE} from "../web/src/packs.js";
import {PhysicsHost} from "../web/src/havok.js";
import {BTN} from "../web/src/input.js";

const map=json("valhalla_meta.json");
const defs=json("vehicles.json").classes;
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const bodies={...json("ragdoll.json"),vehicles:defs};
const car=map.vehicles.find(v=>v.id==="warthog");
const [x,y,z]=car.position,[yaw]=car.rotation;
const dist=(a,b)=>Math.hypot(...a.map((v,k)=>v-b[k]));
const offset=(ahead,left)=>[x+Math.cos(yaw)*ahead-Math.sin(yaw)*left,
  y+Math.sin(yaw)*ahead+Math.cos(yaw)*left,z+.3];
const far=map.spawns.map(p=>p.position).filter(p=>p[1]<-135);
const first=far[0],second=far.find(p=>dist(p,first)>5);
const near=offset(0,.86),back=offset(-2.3,0);
const interact=BTN.INTERACT_PICKUP;
function fixture(points,vehicle=car) {
  return {...map,vehicles:[vehicle],weapons:[],equipment:[],spawns:[
    ...points.map((position,i)=>({...map.spawns[0],position,yaw:i%2?yaw:yaw+Math.PI})),
    ...map.spawns.map(p=>({...p,kind:"spawn_point"}))
  ]};
}

function snapshot(s,mode) {
  const {h,f,u}=frame(s);
  const cars=new Map();
  for(let i=0;i<h[18];i++) {
    const start=h[19]+i*VEHICLE_STRIDE,r=f.subarray(start,start+VEHICLE_STRIDE);
    assert(r.every(Number.isFinite));
    const def=defs[r[12]];
    cars.set(r[13],{def,id:r[13],pos:r.slice(0,3),up:Math.cos(r[4])*Math.cos(r[5]),
      speed:Math.hypot(...r.subarray(6,9)),mask:r[20],shots:r[22],riders:0,team:null});
  }
  const players=Array.from({length:h[3]},(_,i)=>{
    const pos=u+i*UNIT_STRIDE,r=f.subarray(pos,pos+UNIT_STRIDE);
    assert(r.every(Number.isFinite));
    if(r[9]>=0) return null;
    const id=-r[9], seat=-1-r[10], v=cars.get(id), bit=1<<seat;
    assert(v,"orphan seat");
    assert(v.def.seats[seat] && !(v.def.seats[seat].flags & 0x10000));
    assert(!(v.riders & bit),"two riders claimed one seat");
    if(i && v.riders) {
      assert.equal(mode,1,"FFA bot joined another player's vehicle");
      assert.equal(v.team,r[6],"bot joined opposing crew");
    }
    v.riders|=bit;
    v.team=r[6];
    return {id,seat};
  });
  for(const v of cars.values()) assert.equal(v.mask,v.riders,"seat masks and riders disagree");
  return {cars,players};
}

async function run(meta,bots,mode,seed,callback) {
  const s=await loadSim("valhalla",bots,mode,seed,meta);
  const h=await PhysicsHost.init(s,skin,bodies,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
  try {
    const step=(button=0,fwd=0)=>{
      s.sim_set_player_input(fwd,0,button===interact?yaw-Math.PI/2:yaw,button===interact?-.65:0,button,0,-1,-1);
      h.update(s.sim_step(1/30),[]);
      return snapshot(s,mode);
    };
    await callback(step,s);
  } finally { h.dispose(); }
}

// No forced vehicle ownership, sensor information, steering or spawn changes.
// The lone Warthog driver may dismount after losing its gunner. Also
// exercise an independent armored patrol and check that a driver actually
// controls the moving hull (gunner-only coasting cannot pass).
const groundPatrols=[];
for(const [mode,seed] of [[1,42],[1,539],[1,115],[0,117]]){
  await run(map,7,mode,seed,step=>{
    const firstPos=new Map(),crew=new Set();
    let flight=0,altitude=0,shots=0,ground=0;
    for(let t=0;t<1080;t++) {
      const {cars}=step();
      for(const v of cars.values()){
        if(!v.mask || !v.def.seats.some((seat,i)=>seat.driver && (v.mask & (1<<i)))) continue;
        if(!firstPos.has(v.id)) firstPos.set(v.id,v.pos);
        const start=firstPos.get(v.id), travel=dist(start,v.pos);
        crew.add(v.def.id);
        if(v.def.kind==="alien_fighter"){
          flight=Math.max(flight,travel);
          altitude=Math.max(altitude,v.pos[2]-start[2]);
          shots=Math.max(shots,v.shots);
        } else ground=Math.max(ground,travel);
      }
    }
    assert(flight>18 && altitude>3 && shots>0,"no independent air patrol and attack");
    if(mode)groundPatrols.push(ground);
    console.log(mode?"Team":"FFA",[...crew].join("/"),"air",flight.toFixed(1),
      "height",altitude.toFixed(1),"shots",shots,"ground",ground.toFixed(1));
  });
}

assert(groundPatrols.filter(d=>d>4).length>=2,"no independent ground patrols "+groundPatrols);

// The first ally drives and waits for a gunner. This route passes the
// boulders at the first bend. Do not count a rotating or parked hull as travel.
await run(fixture([first,near,second,back]),3,1,117,step=>{
  let joined=-1,travel=0,alone=0;
  for(let t=0;t<155;t++){
    const {cars,players}=step(),v=cars.get(1);
    assert.deepEqual(players[1],{id:1,seat:0});
    if(players[3]){
      assert.equal(players[3].seat,2);
      if(joined<0) joined=t;
      travel=Math.max(travel,dist(v.pos,car.position));
    } else alone=Math.max(alone,dist(v.pos,car.position));
  }
  assert(joined>0 && joined<120 && alone<1 && travel>12);
  console.log("Crew joined at",joined,"travel",travel.toFixed(1));
});

// TeamMind yields the driver seat to the human. The bot joins on its own.
await run(fixture([near,first,back]),2,1,117,step=>{
  let travel=0;
  for(let t=0;t<155;t++){
    const {cars,players}=step(t===0?interact:0,+(t>80));
    assert.deepEqual(players[0],{id:1,seat:0});
    if(t>60)assert.deepEqual(players[2],{id:1,seat:2});
    travel=Math.max(travel,dist(cars.get(1).pos,car.position));
  }
  assert(travel>8);
});

// Start an overturned chassis and let browser Havok resolve every frame.
// The flip takes a finite number of ticks, and must not warp the vehicle
// or silently switch to riding it. Try both the player and a nearby bot.
// Scenario angles use Rx(roll) Ry(-pitch) Rz(yaw). Keep the nose facing yaw while inverted.
const rolled={...car,position:[x,y,z+.9],rotation:[-yaw,0,Math.PI]};
for(const bot of [false,true]){
  // Use the downhill side within reach throughout the real hull bounce.
  // The old .96 fixture temporarily leaves the interaction sphere near t=50.
  const m=fixture(bot?[first,offset(0,1.15)]:[offset(0,.80)],rolled);
  await run(m,+bot,0,117,(step,s)=>{
    let nearHorizontal=false,up=-1,last=rolled.position;
    for(let t=0;t<120;t++){
      const {cars,players}=step(!bot && t===56?interact:0);
      const v=cars.get(1);
      assert(dist(last,v.pos)<.5,"chassis position jumped");
      last=v.pos;
      if(t===50 && !bot)assert.equal(hud(s).pickup_prompt,"[E] Flip warthog_flip");
      if(v.up<.7)assert(!players[+bot],"mounted while overturned");
      nearHorizontal||=Math.abs(v.up)<.25;
      if(up<0 && v.up>.9)up=t;
    }
    assert(nearHorizontal && up>(bot?4:60) && up<(bot?60:116),"flip did not finish");
  });
}

// Supply a controlled series of real host callbacks to test the tick boundary
// without depending on the exact rock on which the chassis lands.
for(const seated of [0,2]){
  const s=await loadSim("valhalla",0,1,117,fixture([near]));
  function tick(button=0,ground=-1,roll=Math.PI){
    s.sim_set_player_input(0,0,button===interact?yaw-Math.PI/2:yaw,button===interact?-.65:0,button,0,-1,-1);
    if(ground>=0){
      s.sim_clear_dynamic();
      assert(s.sim_update_vehicle(1,1,x,y,z+1,yaw,0,roll,0,0,0,0,0,0,ground));
    }
    s.sim_step(1/30);
    return snapshot(s,1).players[0];
  }
  assert.equal(tick(interact).seat,0);
  for(let i=0;i<60 && hud(s).vehicle?.motor_action!=null;i++)assert.equal(tick().seat,0);
  assert.equal(hud(s).vehicle.motor_action,null);
  for(let i=0;i<seated;i++){tick();assert.equal(tick(BTN.SWAP_WEAPON).seat,i+1);}
  const seat=defs.find(d=>d.id===car.id).seats[seated];
  // bipeds_bump_seconds_to_ticks_round multiplies in float before rounding.
  // For the driver the f32 product is 19.5. A JS double stays just below.
  const ticks=Math.floor(Math.fround((seat.turnover||.55)*30)+.5);
  assert.equal(ticks,seated===0?20:30);
  for(let t=0;t<ticks+10;t++)assert(tick(0,0),"ejected midair");
  for(let t=0;t<ticks-1;t++)assert(tick(0,1));
  assert(tick(0,1,0),"upright state did not reset turnover");
  for(let t=0;t<ticks;t++)assert(tick(0,1),"ejected too early");
  assert.equal(tick(0,1),null,"failed to eject at authored threshold");
  console.log(seat.label,"grounded rollover ejection tick",ticks+1);
}
console.log("verify_vehicle_bots OK");
