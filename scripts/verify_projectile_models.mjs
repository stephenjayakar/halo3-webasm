// Regression: an effect-only bolt and the held model can have identical
// filenames. Verify the real simulation-to-renderer rows, including a
// projectile that DOES refer to physical render geometry.
import assert from "node:assert/strict";
import {loadSim,json,frame,hud} from "./wasm_test.mjs";
import {PROJECTILE_STRIDE} from "../web/src/packs.js";
import {BTN} from "../web/src/input.js";

const {weapons,tags}=json("sandbox_data.json");
const {models}=json("models_manifest.json");
const effects=json("effects.json").projectiles;
const ids=Object.keys(weapons);
for (const name of ["plasma_rifle_red","plasma_rifle","needler"]) {
  const s=await loadSim("valhalla",0);
  const path=weapons[name].barrels[0].projectile,tag=tags[path];
  const entry=effects.findIndex(x=>x.path===path);
  assert(entry>=0);
  const needle=name==="needler";
  const mesh=needle?models.needler_shard.mesh:-1;
  assert.equal(tag.object["render model"],needle?models.needler_shard.source:undefined);
  let total=0;
  const distances=[];
  for(let i=0;i<45;i++){
    s.sim_set_player_input(0,0,.7,.44,i?BTN.FIRE_PRIMARY:0,0,i?-1:ids.indexOf(name),-1);
    s.sim_step(1/30);
    const {h,f,cam}=frame(s);
    for(let k=0;k<h[7];k++){
      const o=h[8]+k*PROJECTILE_STRIDE;
      assert.equal(f[o+13],entry,name+" effect");
      assert.equal(f[o+14],mesh,name+" projectile mesh");
      assert.notEqual(f[o+14],models[name].mesh);
      distances.push(Math.hypot(f[o]-cam[0],f[o+1]-cam[1],f[o+2]-cam[2]));
      total++;
    }
  }
  assert.equal(hud(s).player.weapon_id,name);
  assert(total>0 && Math.max(...distances)>1,"no in-flight samples for "+name);
  console.log(name,total,"in-flight samples, mesh",mesh);
}
