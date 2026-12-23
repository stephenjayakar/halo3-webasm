// Stock Sandtrap geometry, seats, props and networked 30 Hz Havok. Only
// move the two initial spawns so that each route is reproducible.
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {bytes,json,buffer,transfer,hud,frame} from "./wasm_test.mjs";
import {MatchLink} from "../web/src/network.js";
import {PhysicsHost} from "../web/src/havok.js";
import {parseSpartanAnims,parseSpartanSkin,VEHICLE_STRIDE,UNIT_STRIDE} from "../web/src/packs.js";
import {BTN} from "../web/src/input.js";
import {createMat4,fromPosYawPitchRoll} from "../web/src/mat4.js";

const module=await WebAssembly.compile(readFileSync(process.env.H3_TEST_WASM ||
  new URL("../web/pkg/h3_sim.wasm",import.meta.url)));
const common=bytes("sandbox_common.json"),collision=bytes("sandtrap_collision.bin");
const models=bytes("models_manifest.json"), havok=bytes("havok/HavokPhysics.wasm");
const rig={...json("ragdoll.json"),vehicles:json("vehicles.json").classes};
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anims=await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json"));
const names=new Map();
for(const [id,m] of Object.entries(JSON.parse(models).models))
  if(!names.has(m.mesh)||!id.endsWith("_equipment"))names.set(m.mesh,id);
const dist=(x,y)=>Math.hypot(...x.map((v,i)=>v-y[i]));
const local=(v,p)=>{
  const b=fromPosYawPitchRoll(createMat4(),...v.slice(0,6));
  return [0,4,8].map(o=>b[o]*(p[0]-b[12])+b[o+1]*(p[1]-b[13])+b[o+2]*(p[2]-b[14]));
};
const pack=(s,spawn)=>{
  const meta=new TextEncoder().encode(JSON.stringify(spawn));
  const a=[collision,meta,common,models].map(b=>transfer(s,b));
  const rc=s.sim_init(...a.flat(),0,0,117);
  for(const row of a)s.sim_free(...row);
  assert.equal(rc,0,new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len())));
};
async function drive(index) {
  const level=json("sandtrap_level.json"),base=level.vehicles[index];
  const fixed=level.vehicles.find(v=>v.spawn_parent===index&&v.id==="machinegun_turret");
  assert(fixed);
  assert(level.vehicles.some(v=>v.id==="mongoose"&&v.spawn_parent===index));
  const yaw=base.rotation[0],c=Math.cos(yaw),sn=Math.sin(yaw);
  function spawn(x,y,z){
    return {...level.spawns[0],kind:"slayer_initial_spawn_point",yaw,
      position:[base.position[0]+c*x-sn*y,base.position[1]+sn*x+c*y,base.position[2]+z]};
  }
  const roster=[{team:-1,bot:false},{team:-1,bot:false}];
  const pilot=index;
  level.spawns=[spawn(-5.5,1.09,.45),spawn(-5.5,-.58,.45)];
  if(pilot)level.spawns.reverse();
  const peers=[],links=[];
  let seated=false,gunOffset,walked,passenger,initialYaw,maxDrift=0,maxGunDrift=0;
  try {
    for(let i=0;i<2;i++){
      const s=(await WebAssembly.instantiate(module)).exports;
      pack(s,level);
      const link=links[i]=new MatchLink(s,
        {match:1,seed:117,local:i,roster,settings:{map:level.map,mode:0,difficulty:0}},
        ["Red","Blue"],p=>assert(links[1-i].receive(p)));
      const physics=await PhysicsHost.init(s,skin,rig,{wasmBinary:havok});
      physics.beginNetwork(i,anims,names);
      peers.push({s,link,physics});
    }
    for(let t=0;t<370;t++){
      for(const [slot,{s,link,physics}] of peers.entries()) {
        const isDriver=slot===pilot;
        const forward=isDriver?t<314?1:0:t<77?1:0;
        const side=isDriver&&t>=79&&t<=88?.65:0;
        const btn=isDriver?(t===20?BTN.JUMP:0)|(t>=126&&t<150||t>=322&&t<342?BTN.INTERACT_PICKUP:0):0;
        s.sim_set_player_input(forward,side,yaw+(isDriver&&t>184?.52:0),0,btn,0,-1,-1);
        link.input(Math.round(t*1000/30));
        physics.step(1/30,[]);
        link.flush();
        assert(!link.failed);
      }
      const [ha,hb]=peers.map(({s})=>frame(s).h[14]);
      assert.equal(ha,hb,"host and client tick");
      const rows=peers.map(({s})=>{
        const {f,h}=frame(s), units=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        const vehicles=Array.from({length:h[18]},(_,n)=>{
          const o=h[19]+VEHICLE_STRIDE*n;
          return Array.from(f.subarray(o,o+VEHICLE_STRIDE));
        });
        const v=vehicles.filter(r=>rig.vehicles[r[12]].id==="behemoth")[index];
        const guns=vehicles.filter(r=>rig.vehicles[r[12]].id==="machinegun_turret");
        const gun=guns.sort((a,b)=>dist(a.slice(0,3),v)-dist(b.slice(0,3),v))[0];
        const rider=(1-pilot)*UNIT_STRIDE,pilotRow=pilot*UNIT_STRIDE;
        return {v:v.slice(0,12),gun:local(v,gun),rider:local(v,units.subarray(rider,rider+3)),
          player:local(v,units.subarray(pilotRow,pilotRow+3))};
      });
      const {v,gun,rider,player}=rows[0];
      assert.deepEqual(rows[0],rows[1],"multiplayer vehicle pose at "+t);
      assert(Math.abs(v[5])<Math.PI/2,"rollover");
      gunOffset??=gun;
      maxGunDrift=Math.max(maxGunDrift,dist(gunOffset,gun));
      if(t===75) walked=rider;
      if(t===169){passenger=rider;initialYaw=v[3];}
      if(t>=169)maxDrift=Math.max(maxDrift,dist(passenger,rider));
      if(t===184)seated=hud(peers[pilot].s).vehicle?.label;
      if(process.env.TRACE && (t%30===0||t===369))
        console.log(index,t,...[v.slice(0,6),rider,player,gun].map(a=>a.map(x=>x.toFixed(2)).join(" ")),hud(peers[pilot].s).vehicle?.label);
      if(t===369){
        const traveled=dist(v.slice(0,3),base.position);
        console.log({index,seated,traveled,maxDrift,maxGunDrift});
        assert(walked[0]>-2 && walked[2]>.54,"rear ramp");
        assert.equal(seated,"behemoth_d","catwalk to cockpit");
        assert(traveled>5,"forward throttle");
        assert(Math.abs(Math.sin(v[3]-initialYaw))>.03,"steering");
        assert(maxGunDrift<.001,"fixed turret separated from deck");
        assert(maxDrift<.01,"standing player slipped on deck");
        assert(!hud(peers[pilot].s).vehicle,"driver exit");
      }
    }
  }finally{for(const p of peers)p.physics.dispose();}
}
await drive(0);
await drive(1);
console.log("PASS Sandtrap Elephant walking, entry, motion, attachment, exit and multiplayer");
