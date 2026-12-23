// Exercise weapon releases and pickups with real WASM, animated hand markers,
// level collision, and the browser's Havok host. No direct contact injection.
import assert from "node:assert/strict";
import {loadSim,frame,json,bytes,buffer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin,parseSpartanAnims,PICKUP_STRIDE} from "../web/src/packs.js";
import {SpartanAnimator} from "../web/src/anim.js";
import {PhysicsHost} from "../web/src/havok.js";
import {BTN} from "../web/src/input.js";

const sandbox=json("sandbox_data.json"), ids=Object.keys(sandbox.weapons);
const models=json("models_manifest.json").models;
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anim=new SpartanAnimator(skin,await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json")));
const defs=json("ragdoll.json");
for(const name of ids) {
  const shape=defs.pickups[models[name].mesh];
  assert(shape.shapes.length && shape.inertia[1]>0 && shape.proxy[2]>0,name);
  assert(models["world_"+name].triangles>0,name);
}
const map=json("guardian_meta.json"),spawn=map.spawns[47];
const [x,y,z]=spawn.position;
map.spawns=[spawn];
map.equipment=[];
map.weapons=[{...map.weapons[0],id:"battle_rifle",position:[x,y-.54,z+1.2],rotation:[0,0,0],respawn:2}];
const lift=map.lifts.find(v=>v.id==="holy_light_guardian").fields.find(v=>v.phantom["marker name"]==="up").derived_world;
const lifted=[...lift.center];
map.weapons.push({...map.weapons[0],position:lifted});
const s=await loadSim("guardian",0,0,117,map);
const h=await PhysicsHost.init(s,skin,defs,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
function step(button=0,give=-1) {
  const pose=anim.evaluateUnit(0,{alive:true,weaponName:hud(s).player.weapon_id},1/30);
  s.sim_set_player_input(0,0,-Math.PI/2,0,button,0,give,-1);
  h.update(s.sim_step(1/30),[pose]);
}
function rows() {
  const {f,h}=frame(s);
  return Array.from({length:h[5]},(_,i)=>f.slice(h[6]+i*PICKUP_STRIDE,h[6]+(i+1)*PICKUP_STRIDE));
}
let high=lifted[2],low=z+1.2;
const original=rows()[0][10];
for(let i=0;i<48;i++){
  step();
  const obj=h.loose.get(original);
  assert(obj && obj.mat.every(Number.isFinite));
  low=Math.min(low,obj.current[0][2]);
  const altitude=h.loose.get(2)?.current[0][2];
  if(altitude) high=Math.max(high,altitude);
  if (i===0) assert(!hud(s).pickup_prompt);
}
console.log("Pickup floor, prompt and lift",{fall:z+1.2-low,prompt:hud(s).pickup_prompt,rise:high-lifted[2]});
assert(low<z+.18 && low>z-.12);
assert(high>lifted[2]+lift.half_extents[2]);
assert.match(hud(s).pickup_prompt,/Battle Rifle/i);
step(BTN.INTERACT_PICKUP);
assert.equal(hud(s).player.weapon_id,"battle_rifle");
assert(!h.loose.has(original));
assert(!s.sim_update_pickup(original,0,0,0));
const dropped=rows().find(row=>row[6]===models.assault_rifle.mesh);
assert(dropped && Math.hypot(...dropped.slice(11,14))>.7);
const drop=h.loose.get(dropped[10]);
assert(drop);
const initial=drop.current[0][2];
for(let i=0;i<65;i++) step();
const respawn=rows().find(row=>row[6]===models.battle_rifle.mesh);
assert(respawn && respawn[10]!==original && respawn[2]>z+.8,"map item respawn");
assert(drop.current[0][2]<initial && drop.mat.every(Number.isFinite),"released rifle never fell");
for(const name of ids.filter(k=>sandbox.weapons[k].support)) {
  step(0,ids.indexOf(name));
  for(let i=0;i<36;i++)step();
  assert.equal(hud(s).player.weapon_id,name);
  step(BTN.SWAP_WEAPON);
  assert.equal(hud(s).player.weapon_id,"battle_rifle");
  assert(rows().some(row=>row[6]===models[name].mesh && row[14]===1));
  for (const to of ["magnum","battle_rifle"]) {
    step();
    const from=hud(s).player.weapon_id;
    const duration=sandbox.weapons[from].action_frames.combat_put_away[0];
    for(let t=0;t<duration;t++) {
      step(t===0?BTN.SWAP_WEAPON:0);
      assert.equal(hud(s).player.weapon_id,from);
      const {f,u}=frame(s);
      assert.equal(f[u+28],2,"missing put_away channel");
    }
    step();
    assert.equal(hud(s).player.weapon_id,to);
  }
}
console.log("Drop, prompt, stale handle, respawn and all four support slots passed");
h.dispose();
