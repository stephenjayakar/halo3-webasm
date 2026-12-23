// Real editor ABI, with the same monitor definition, scene collision,
// controls, physics library and placement catalog as the browser adapter.
import assert from "node:assert/strict";
import {BTN} from "../web/src/input.js";
import {loadSim,frame,json,bytes,buffer,transfer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin} from "../web/src/packs.js";
import {PhysicsHost} from "../web/src/havok.js";

const defs=json("vehicles.json").classes, skin=parseSpartanSkin(buffer("spartan_skin.bin")),ragdoll={...json("ragdoll.json"),vehicles:defs};

const {palette,monitor}=json("vehicles.json");
const make=async (map="guardian",seed=117)=>{
const s=await loadSim(map,0,0,seed);
const h=await PhysicsHost.init(s,skin,ragdoll,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
const err=()=>new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len()));
const load=(obj,variant=true)=>{
 const args=transfer(s,new TextEncoder().encode(JSON.stringify(obj)));
 const rc=s.sim_forge_load(...args,variant);s.sim_free(...args); return rc===0||err()
};
const describe=(save=false)=>{
 const n=s.sim_forge_json(save);
 return JSON.parse(new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_forge_ptr(),n)));
};
const cmd=(code,param=0)=>s.sim_forge_command(code,param)===0||err();
const step=({fwd=0,right=0,up=0,yaw=frame(s).cam[3],pitch=frame(s).cam[4],precision=false,dist=0,rx=0,ry=0,rz=0,dt=1/30}={})=>{
 const ticks=s.sim_forge_step(dt,fwd,right,up,yaw,pitch,precision,dist,rx,ry,rz);
 h.update(ticks,[],true);return frame(s)
};
const toggle=()=>{let rc=s.sim_forge_toggle(0,seed);if(!rc)h.reset();return rc===0||err();};
if(load({palette,monitor},false)!==true)throw Error(err());
return {s,h,step,cmd,toggle,describe,load};
};

const entry=(kind,id)=>palette.findIndex(q=>q.id===id&&q.kind===kind);

for(const map of ["guardian","valhalla"]){
  const {s,h,step,cmd,toggle,describe,load}=await make(map);
  const ok=value=>assert.equal(value,true);
  try{
    const base=describe(true), first=describe();
    assert.equal(first.count,map==="guardian"?32:86);
    assert.equal(first.spent,map==="guardian"?56:310);
    assert.equal(first.budget,map==="guardian"?500:600);
    assert.equal(first.palette.length,66);
    assert.equal(first.palette.filter(e=>e.kind==="weapon").length,28);
    assert.equal(first.palette.filter(e=>e.kind==="vehicle").length,23);
    const active=frame(s);
    assert.equal(active.h[3],0);
    assert.equal(active.h[5]+active.h[18],first.count);
    assert(Math.abs(active.cam[5]-monitor.fov)<1e-5);
    ok(load(base));
    const unchanged=(bad,re)=>{
      assert.match(load(bad),re);
      assert.deepEqual(describe(true),base);
      assert.equal(describe().spent,first.spent);
    };
    unchanged({...base,map:"different"},/another map/);
    unchanged({...base,objects:[{...base.objects[0],id:"missing"}]},/Unknown object/);
    unchanged({...base,objects:[{...base.objects[0],position:[9999,0,0]}]},/properties/);
    unchanged({...base,objects:Array(641).fill(base.objects[0])},/full/);
    const one=base.objects[0];
    const q=first.palette.find(p=>p.id===one.id&&p.kind===one.kind);
    unchanged({...base,objects:Array(q.limit+1).fill(one)},/All objects/);
    const over=[];
    let spent=0;
    for(const p of first.palette){
      for(let n=0;n<p.limit && spent<=first.budget;n++){
        over.push({...one,id:p.id,kind:p.kind});
        spent+=p.price;
      }
    }
    unchanged({...base,objects:over},/budget/);
    ok(cmd(8));
    assert.equal(describe().spent,0);
    ok(cmd(1,entry("vehicle","mongoose")));
    const elevation=(cam)=>{
      const p=describe().selected.position;
      return Math.atan2(p.z-cam[2],Math.hypot(p.x-cam[0],p.y-cam[1]))-cam[4];
    };
    let initial,settled;
    for(let i=0;i<88;i++){
      const {cam}=step({pitch:i<58?0:.15});
      assert(h.vehicles.has(0),"held body missing from Havok");
      if(i===0) initial=elevation(cam);
      if(i===57) settled=elevation(cam);
    }
    assert(Math.abs(settled)<.08 && Math.abs(settled)<Math.abs(initial));
    assert(Math.abs(elevation(frame(s).cam))<.08,"held object did not follow cursor");
    ok(cmd(4));
    step({pitch:0});
    assert.equal(h.vehicles.size,0);
    const e=entry("weapon","battle_rifle");
    ok(cmd(1,e));
    const last=describe();
    assert.equal(last.distance,5);
    assert.equal(last.count,0);
    step({dist:100,rx:.27,ry:.18,rz:.11});
    assert.equal(describe().distance,10);
    assert.notDeepEqual(describe().selected.rotation,last.selected.rotation);
    step({dist:-100});
    assert.equal(describe().distance,2);
    assert.match(cmd(9,256),/Invalid respawn time/);
    ok(cmd(9,45));
    ok(cmd(0));
    const placed=describe(true);
    assert.equal(placed.objects[0].respawn,45);
    assert.equal(describe().spent,first.palette[e].price);
    ok(cmd(0)); // select the object under the cursor
    assert.equal(describe().holding,true);
    step({dist:2,rx:.3});
    ok(cmd(4));
    assert.deepEqual(describe(true),placed);
    ok(cmd(2));step({rx:.4,dist:4});ok(cmd(0));
    assert.equal(describe().count,2);
    ok(cmd(3));assert.equal(describe().count,1);
    ok(cmd(5));assert.equal(describe().count,2);
    ok(cmd(6));assert.equal(describe().count,1);
    ok(load(placed));
    for(let n=0;n<60;n++)step();
    assert.deepEqual(describe(true),placed,"physical motion must not rewrite spawns");
    ok(cmd(7));
    assert.deepEqual(describe(true),base);
    const moved=[];
    for(let i=0;i<80;i++) moved.push(step({up:1,dt:1/120}).cam[2]);
    assert(moved.filter((z,i)=>i>8&&Math.abs(z-moved[i-1])>.00001).length>35);
    const saved=[...first.palette].map(p=>({...one,id:p.id,kind:p.kind}));
    let seen=0;
    for(let i=0;i<saved.length;i+=8){
      // Groups of 8 keep even the vehicle group within each map budget.
      const batch=saved.slice(i,i+8);
      ok(load({...base,objects:batch}));
      const groups=batch.filter(p=>p.kind==="vehicle").length;
      assert.equal(frame(s).h[18],groups);
      assert.equal(frame(s).h[5],batch.length-groups);
      ok(toggle());
      const {h:header}=frame(s);
      assert.equal(header[3],1);
      assert.equal(header[5],batch.length-groups);
      assert.equal(header[18],groups);
      ok(toggle());
      assert.deepEqual(describe(true).objects,batch);
      seen+=batch.length;
    }
    // Restart after the high-altitude monitor movement test. Playtest
    // begins at the monitor, so a falling player would miss this fixture.
    assert.equal(s.sim_reset_match(0,0,117),0);
    h.reset();
    ok(load({palette,monitor},false));
    // At the same seed, put one pickup within reach of the measured
    // spawn. Its second pickup is automatic (top up reserve), so the HUD
    // inventory is an observable event even on the exact respawn tick.
    ok(toggle());
    const {u,f}=frame(s);
    const position={x:f[u],y:f[u+1]-.33,z:f[u+2]+.25};
    const yaw=f[u+3];
    ok(toggle());
    const tick=(buttons=0)=>{
      s.sim_set_player_input(0,0,yaw,0,buttons,0,-1,-1);
      assert.equal(s.sim_step(1/30),1);
    };
    for(const respawn of [0,2,255]) {
      const timed={...placed,objects:[{...placed.objects[0],respawn,position}]};
      ok(load(timed));
      assert.equal(describe(true).objects[0].respawn,respawn);
      ok(toggle());
      tick();
      assert.match(hud(s).pickup_prompt,/Battle Rifle/i,map+" rate "+respawn);
      tick(BTN.INTERACT_PICKUP);
      const picked=hud(s).weapon;
      assert.equal(picked.id,"battle_rifle");
      const due=(respawn||255)*30;
      for(let n=1;n<due;n++)tick();
      assert.equal(hud(s).weapon.reserve,picked.reserve,"early respawn at "+respawn);
      tick();
      if(respawn===0)assert.equal(hud(s).weapon.reserve,picked.reserve,"Never must persist");
      else assert(hud(s).weapon.reserve>picked.reserve,"missing at tick "+due);
      ok(toggle());
      assert.equal(describe(true).objects[0].respawn,respawn);
    }
    console.log(map,"respawn delay verified on game ticks 60 and 7650 and Never");
    assert.equal(s.sim_reset_match(0,0,117),0);
    assert.equal(frame(s).h[5]+frame(s).h[18],first.count);
    assert.equal(s.sim_forge_json(false),0);
    console.log(map,seen,"palette entries in live play. Budget, save validation, grab, copy, delete, undo, redo and stock reset passed");
  }finally{h.dispose();}
}
