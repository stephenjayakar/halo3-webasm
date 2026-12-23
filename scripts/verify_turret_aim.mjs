// Authoritative mount, observed camera, raster reticle and independently
// evaluated render nodes. Measure convergence with dispersion turned off in
// the test's copy of the tag, then repeat with the actual unmodified assets.
import assert from "node:assert/strict";
import {frame,json,hud} from "./wasm_test.mjs";
import {spawn,defs} from "./vehicle_fixture.mjs";
import {BTN} from "../web/src/input.js";
import {createMat4,mul} from "../web/src/mat4.js";
import {aimHeight} from "../web/src/projection.js";

const sub=(p,q)=>p.map((v,i)=>v-q[i]);
const mag=x=>Math.hypot(...x);
const norm=x=>x.map(v=>v/mag(x));
const xyz=(f,k)=>Array.from(f.subarray(k,k+3));
const error=(a,b)=>mag(sub(norm(a),norm(b)));
const precise=json("sandbox_data.json");
const stock=json("sandbox_data.json");
for (const w of Object.values(precise.mounts)) for (const b of w.barrels) {
  b["error angle"]=[0,0];
  b["minimum error"]=0;
}

function crosshair(cam,wallX) {
  const h=1080, aimY=aimHeight(h,cam[30],cam[33]);
  const pitch=cam[4]+cam[32]-Math.atan((aimY/(h*.5)-1)*Math.tan(cam[30]*.5));
  const x=wallX-cam[0];
  return [wallX,cam[1]+x*Math.tan(cam[3]),cam[2]+x/Math.cos(cam[3])*Math.tan(pitch)];
}
function rows(s,k,stride) {
  const {h,f}=frame(s);
  return Array.from({length:h[k]},(_,i)=>f.subarray(h[k+1]+stride*i,h[k+1]+stride*(i+1)));
}
function origins(s,ctx,slot=0) {
  ctx.pose();
  const tips=[];
  ctx.rigs.writeMuzzles(tips);
  const projs=rows(s,7,17), fx=rows(s,11,13);
  const emitter=64+slot*16;
  const bursts=fx.filter(a=>a[11]===1&&a[12]>=emitter&&a[12]<emitter+16);
  const flash=bursts.at(-1);
  if (!flash) return null;
  const key=flash[12];
  const tracer=fx.findLast(a=>a[11]===0&&a[12]===key);
  const p=projs.findLast(a=>a[15]===key);
  const tip=tips[key];
  const origin=xyz(flash,0);
  assert(tip,"render marker missing for emitter "+key);
  assert(!tips[1+slot*2],"using handheld emitter for mounted gun");
  if(p)assert(mag(sub(origin,xyz(p,3)))<.00001,"projectile start");
  if(tracer)assert(mag(sub(origin,xyz(tracer,0)))<.00001,"tracer start");
  const rig=ctx.rigs.active.values().next().value;
  const part=[rig,...rig.children].find(a=>a.aim?.ui===slot);
  const m=part.triggers[0][key-emitter],delta=part.nodes[m.node]?.delta;
  const matrix=mul(createMat4(),delta?mul(createMat4(),part.mat,delta):part.mat,m.mat);
  return {origin,tip,key,axis:xyz(matrix,0),dir:tracer?sub(xyz(tracer,3),origin):p?xyz(p,6):null};
}

let n=0, maxMarker=0, maxDeviation=0;
const failures=[];
for(const [id,seatIndex] of [["machinegun_turret",0],["plasma_cannon",0],["warthog",2],
  ["shade",0],["scorpion",5],["scorpion",0]]) {
  const d=defs.find(d=>d.id===id),seat=d.seats[seatIndex];
  const b=stock.mounts[seat.weapon].barrels[0];
  for(const [wallX,yaw,pitch,centered] of [[4,.56,.17,0],[19,-.69,.12,1],[6,0,-.04,0]]) {
    for(const sandbox of [precise,null]) {
      const tag=[id,seatIndex,wallX,sandbox?"zero":"stock"].join("/");
      const ctx=await spawn(id,0,.35,{wallX,seatIndex,sandbox});
      const {s,run,step,h}=ctx;
      try {
        s.sim_set_centered_crosshair(centered);
        run(90,0,0,yaw,pitch);
        assert.equal(hud(s).vehicle?.label,seat.label);
        assert.equal(rows(s,11,13).length,0);
        step(BTN.FIRE_PRIMARY,0,yaw,pitch);
        const result=origins(s,ctx);
        assert(result?.dir,tag+" missing firing event");
        const {tip,origin,dir,key,axis}=result;
        assert.equal(key,(seat.triggers[0].length>1 && (b.flags&4096))?65:64);
        const target=crosshair(frame(s).cam,wallX);
        // player_aim_projectile limits the shot to the cone around
        // the posed barrel even when a nearby wall is under the crosshair.
        const wanted=norm(sub(target,origin));
        const axisUnit=norm(axis);
        const dot=wanted.reduce((d,v,i)=>d+v*axisUnit[i],0);
        const gap=Math.acos(Math.min(1,dot));
        const cone=Math.max(21*Math.PI/180,stock.mounts[seat.weapon]["weapon aim assist"]["deviation angle"]);
        const side=norm(wanted.map((v,i)=>v-dot*axisUnit[i]));
        const constrained=gap>cone?axisUnit.map((v,i)=>v*Math.cos(cone)+side[i]*Math.sin(cone)):wanted;
        const delta=error(dir,constrained);
        const tipError=mag(sub(tip,origin));
        if(process.env.TRACE) console.log(tag,delta.toFixed(6),tipError.toFixed(6),(gap*180/Math.PI).toFixed(2));
        if(!Number.isFinite(delta+tipError)) throw Error(tag+" nonfinite");
        if(tipError>.003) failures.push([tag,"marker",tipError]);
        if(delta>(sandbox?0:Math.max(...b["error angle"]))+.001)failures.push([tag,"aim",delta]);
        maxMarker=Math.max(maxMarker,tipError);
        if(sandbox)maxDeviation=Math.max(maxDeviation,delta);
        n++;
      } finally {h.dispose();}
    }
  }
}
console.log({n,maxMarker,maxDeviation});
assert.deepEqual(failures,[]);

// The same view-independent simulation must determine every hit, including
// when the gunner is a guest and the host is the target.
import {buffer,bytes,loadSim} from "./wasm_test.mjs";
import {floor} from "./vehicle_fixture.mjs";
import {approach} from "./vehicle_approach.mjs";
import {parseSpartanAnims,parseSpartanSkin,UNIT_STRIDE} from "../web/src/packs.js";
import {PhysicsHost} from "../web/src/havok.js";
import {VehicleRigs} from "../web/src/vehicle_rig.js";
import {MatchLink} from "../web/src/network.js";
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anims=await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json"));
const ragdoll={...json("ragdoll.json"),vehicles:defs},library=json("vehicle_models.json"),names=new Map();
for(const [id,m] of Object.entries(json("models_manifest.json").models))
  if(!names.has(m.mesh)||!id.endsWith("_equipment"))names.set(m.mesh,id);
for(const shooter of [0,1]){
  const meta=json("valhalla_meta.json"), d=defs.find(v=>v.id==="machinegun_turret");
  const position=[0,0,.35], start=approach(d,0,position);
  meta.vehicles=[{...meta.vehicles.find(v=>v.id==="warthog"),id:d.id,path:d.path,position,rotation:[0,0,0]}];
  meta.spawns=[start.position,[7,-.65,0]].map(p=>({...meta.spawns[0],position:p,yaw:0}));
  if(shooter)meta.spawns.reverse();
  meta.weapons=[];meta.equipment=[];meta.crates=[];meta.lifts=[];meta.kill_drop_top_z=-20;
  const roster=Array.from({length:2},()=>({team:-1,bot:false}));
  const ctx=[];
  let shots=0,occupant,hit=false,walked=0;
  try {
    for(let i=0;i<2;i++){
      const s=await loadSim("valhalla",0,0,117,meta,floor(0,16));
      const link=new MatchLink(s,{match:1,seed:117,local:i,roster,settings:{map:"valhalla",mode:0}},["Gun","Target"],
        p=>assert(ctx[1-i].link.receive(p)));
      const h=await PhysicsHost.init(s,skin,ragdoll,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
      h.beginNetwork(i,anims,names);
      s.sim_set_centered_crosshair(i);
      const rigs=new VehicleRigs(library,defs,0);
      ctx.push({s,h,link,rigs,pose:()=>{const fr=frame(s);rigs.update(fr.h,fr.f,h.vehicles);}});
    }
    const s=ctx[0].s;
    const players=()=>new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
    const firstNear=players()[0]<4;
    const who=firstNear?0:1;
    assert.equal(who,shooter,"exercise both the guest and the authority gunner");
    occupant=who;
    const target=1-who;
    let yaw=start.yaw,pitch=start.pitch,lastShot=0;
    for(let t=0;t<164;t++){
      if(t>10){
        const pos=xyz(players(),UNIT_STRIDE*target);
        const eye=xyz(frame(ctx[who].s).cam,0);
        const [x,y,z]=sub(pos,eye);
        yaw=Math.atan2(y,x);
        pitch=Math.atan2(z+.42,Math.hypot(x,y));
        if(t===100)walked=pos[1]+.65;
      }
      for(const [i,{s,link,h}] of ctx.entries()){
        const driving=i===who;
        const buttons=t<7?BTN.INTERACT_PICKUP:t>=94?BTN.FIRE_PRIMARY:0;
        s.sim_set_player_input(0,!driving&&t>=79&&t<111?-.55:0,
          driving?yaw:Math.PI,driving?pitch:0,driving?buttons:0,0,-1,-1);
        link.input(Math.round(t*1000/30));
        h.step(1/30,[]);link.flush();assert(!link.failed);
      }
      const frames=ctx.map(p=>frame(p.s));
      assert.equal(frames[0].h[14],frames[1].h[14]);
      if(t===70)assert.equal(hud(ctx[who].s).vehicle?.label,"turret_g");
      if(t<90)continue;
      const f=frames[0],count=f.f[f.h[19]+22];
      assert.equal(count,frames[1].f[frames[1].h[19]+22]);
      if(count!==lastShot){
        const pair=ctx.map(p=>origins(p.s,p,who));
        assert(pair[0]&&pair[1],"both clients see turret flash");
        assert.equal(pair[0].key,64+16*who);
        assert.deepEqual(pair[0].origin,pair[1].origin);
        assert.deepEqual(pair[0].dir,pair[1].dir);
        shots++;lastShot=count;
      }
      if(!players()[target*UNIT_STRIDE+8]){hit=true;break;}
    }
    assert(Math.abs(walked)>.1,"target must move");
    assert(hit&&shots>1,"moving enemy under the reticle must take damage");
    console.log({occupant,shots,hit,walked});
  } finally {for(const p of ctx){p.h.dispose();p.link.close();}}
}

for(const [id,wallX] of [["machinegun_turret",.29],["plasma_cannon",.18]]){
  const ctx=await spawn(id,0,.35,{seatIndex:0,wallX});
  try{
    ctx.run(90);
    ctx.step(BTN.FIRE_PRIMARY);
    const a=origins(ctx.s,ctx);
    assert(a.tip[0]>wallX && a.origin[0]<wallX && wallX-a.origin[0]<=.01001,"obstructed muzzle");
    const tr=rows(ctx.s,11,13).find(f=>f[11]===0);
    assert(tr&&Math.abs(tr[3]-wallX)<.00001,"near-side wall hit");
  } finally {ctx.h.dispose();}
}
for(const [id,button] of [["shade",BTN.FIRE_PRIMARY],["hornet",BTN.FIRE_PRIMARY],["hornet",BTN.FIRE_SECONDARY]]){
  const ctx=await spawn(id,0,id==="hornet"?4:.35);
  try{
    const {s,run,step,pose,rigs}=ctx;
    run(74);
    const alt=Number(button===BTN.FIRE_SECONDARY);
    const seat=ctx.d.seats[0], count=seat.triggers[alt].length;
    let prior=0,seen=0,follow=0;
    for(let k=0;k<720;k++){
      const r=step(button,0,.37*Math.sin(k/121),.15,0,1/120);
      const shots=r[22];
      pose();
      const tips=[];rigs.writeMuzzles(tips);
      for(const fx of rows(s,11,13).filter(m=>m[11]===1)){
        const pt=tips[fx[12]];
        assert(pt?.every(Number.isFinite),"live flash detached while slewing");
        if(mag(sub(pt,xyz(fx,0)))>.0001)follow++;
      }
      if(shots===prior)continue;
      const base=64+8*alt;
      const wanted=alt?[base,base+1]:[base+shots%count];
      const fires=rows(s,11,13).filter(m=>m[11]===1&&m[12]>=base);
      const projectiles=rows(s,7,17).filter(m=>m[15]>=base);
      assert.deepEqual(fires.slice(-wanted.length).map(a=>a[12]),wanted,id+" barrel sequence");
      assert.deepEqual(projectiles.slice(-wanted.length).map(a=>a[15]),wanted,id+" projectile sequence");
      prior=shots;seen++;
      if(seen>count+1||alt)break;
    }
    assert(seen>=(alt?1:count+1),id+" did not fire "+button+" "+seen);
    if(!alt)assert(follow>0,"no high-Hz follow-through");
    console.log(id,{alt,seen,follow});
  }finally{ctx.h.dispose();}
}
console.log("PASS mounted aim, reticle, obstruction, guest authority, flash and paired triggers");
