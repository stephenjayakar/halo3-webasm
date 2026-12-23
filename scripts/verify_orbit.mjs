// Headless observer at display rate with the normal Havok pelvis, not a
// stationary camera target injected into the game.
import assert from "node:assert/strict";
import {loadSim,frame,json,bytes,buffer} from "./wasm_test.mjs";
import {parseSpartanSkin,parseSpartanAnims} from "../web/src/packs.js";
import {SpartanAnimator} from "../web/src/anim.js";
import {PhysicsHost} from "../web/src/havok.js";
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anim=new SpartanAnimator(skin,await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json")));
const poses=[anim.evaluateUnit(0,{alive:true},0)];
const wrap=x=>Math.atan2(Math.sin(x),Math.cos(x));
for(const hz of [60,144,240]){
  const s=await loadSim();
  const host=await PhysicsHost.init(s,skin,json("ragdoll.json"),{wasmBinary:bytes("havok/HavokPhysics.wasm")});
  try{
    let last,dead=0,respawn=false,subticks=0,sweep=0;
    for(let i=0;i<7*hz;i++) {
      const t=i/hz;
      const elapsed=dead/hz;
      const yaw=dead&&elapsed<2.0?3.64/hz:0;
      const pitch=elapsed>2.1&&elapsed<2.7?-3/hz:elapsed>=2.7&&elapsed<3.4?3/hz:0;
      if(dead) s.sim_dead_camera_look(yaw,pitch);
      s.sim_set_player_input(0,0,1.57,-1.43,t>=1/3&&t<.37?1:0,0,t<1/30?17:-1,-1);
      const ticks=host.step(1/hz,poses);
      const {f,u,cam}=frame(s);
      if(f[u+8]!==0) {
        if(dead) {
          assert.equal(cam[7],0);
          assert.equal(cam[4],0);
          assert(!host.chains.has(0));
          respawn=true;
          break;
        }
        continue;
      }
      const root=host.chains.get(0).bones[0].mat.slice(12,15);
      const rel=[root[0]-cam[0],root[1]-cam[1],root[2]+.2-cam[2]];
      const len=Math.hypot(...rel);
      assert(cam.every(Number.isFinite));
      if(dead>1 && len>1e-4) {
        const forward=[Math.cos(cam[3])*Math.cos(cam[4]),Math.sin(cam[3])*Math.cos(cam[4]),Math.sin(cam[4])];
        assert(rel.reduce((a,d,i)=>a+d*forward[i],0)/len>.9999,"lost pelvis "+elapsed);
      }
      if(last){
        const delta=wrap(cam[3]-last[3]);
        assert(Math.abs(delta-yaw)<2e-5,"unresponsive turn at "+hz+" Hz "+elapsed);
        sweep+=delta;
        if(!ticks && yaw) subticks++;
        if(elapsed>2.65&&elapsed<2.7) assert(Math.abs(cam[4]+.78)<1e-5);
        if(elapsed>=3.3) assert(Math.abs(cam[4]-.2)<1e-5);
      }
      last=cam.slice(0,5);
      dead++;
    }
    console.log("death orbit",hz,"Hz",dead,"frames",subticks,"between-tick rotations",sweep.toFixed(3),"rad");
    assert(respawn&&subticks>0&&sweep>Math.PI*2);
  }finally{host.dispose();}
}
