import assert from "node:assert/strict";
import {loadSim,frame,json,bytes,buffer} from "./wasm_test.mjs";
import {parseSpartanSkin,parseSpartanAnims} from "../web/src/packs.js";
import {SpartanAnimator} from "../web/src/anim.js";
import {PhysicsHost} from "../web/src/havok.js";
import {floor} from "./vehicle_fixture.mjs";

const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const animations=await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json"));
const dist=(p,q)=>Math.hypot(...p.map((v,i)=>v-q[i]));
async function traverse(move,withCorpse) {
  const meta=json("guardian_meta.json"), x=1.5;
  meta.spawns=[{...meta.spawns[0],position:[0,0,.01],rotation:[0,0,0]}];
  meta.lifts=[];meta.crates=[];meta.equipment=[];meta.vehicles=[];meta.kill_drop_top_z=-20;
  meta.weapons=[{...meta.weapons[0],id:"battle_rifle",position:[x,0,.18],rotation:[Math.PI/2,0,0]}];
  const s=await loadSim("guardian",0,0,117,meta,floor());
  const host=await PhysicsHost.init(s,skin,json("ragdoll.json"),{wasmBinary:bytes("havok/HavokPhysics.wasm")});
  const poses=[new SpartanAnimator(skin,animations).evaluateUnit(0,{alive:true},0)];
  const samples=[];
  // Check the source table. Both halves of a pair must agree in Havok.
  for(let a=0;a<32;a++)for(let b=0;b<32;b++) {
    assert.equal((s.sim_collision_mask(a)>>>b)&1,(s.sim_collision_mask(b)>>>a)&1);
  }
  for(const layer of [6,12,13,14]){
    assert(!(s.sim_collision_mask(11)&(1<<layer)));
    assert(s.sim_collision_mask(1)&(1<<layer));
  }
  assert(s.sim_collision_mask(11)&(1<<15));
  assert(!(s.sim_collision_mask(6)&(1<<6)));
  try{
    if(withCorpse){
      // Only the initial render pose is a fixture. The real input, live
      // biped, loose item, ragdoll and the entire walk run normally.
      const {f,u}=frame(s);
      f.set([x+.1,0,.07,Math.PI/2],u);
      f[u+8]=0;
      f.fill(0,u+21,u+24);
      host.update(1,poses);
    }
    let nearestItem=Infinity,nearestBody=Infinity,walked=0;
    for(let t=0;t<205;t++){
      s.sim_set_player_input(t>=95&&move?1:0,0,0,0,0,0,-1,-1);
      host.update(s.sim_step(1/30),poses);
      const item=host.loose.values().next().value;
      const body=host.remains.values().next().value;
      const {f,u}=frame(s);
      const player=[f[u],f[u+1]];
      walked=player[0];
      assert(item&&(!withCorpse||body));
      const parts=[item,...(body?.parts??[])];
      const positions=parts.map(p=>Array.from(p.current[0]));
      if(t>=95){
        samples.push(positions);
        nearestItem=Math.min(nearestItem,dist(player,positions[0]));
        for(const p of positions.slice(1))nearestBody=Math.min(nearestBody,dist(player,p));
      }
    }
    if(move) {
      assert(walked>3);
      assert(nearestItem<.05,"walking path must cross the pickup "+nearestItem);
      if(withCorpse)assert(nearestBody<.05,"walking path must cross the body "+nearestBody);
    }
    return samples;
  }finally{host.dispose();}
}
for(const corpse of [false,true]){
  const still=await traverse(false,corpse),walking=await traverse(true,corpse);
  const worst=walking[0].map((p,k)=>Math.max(...walking.map((parts,i)=>dist(parts[k],still[i][k]))));
  assert(worst.every(v=>v===0),"walking disturbed a loose body "+worst);
  console.log({corpse,item:worst[0],limb:Math.max(...worst.slice(1),0)});
}
