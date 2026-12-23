// Character animation graph coverage independent of GL or browser frame rate.
import assert from "node:assert/strict";
import {parseSpartanAnims,parseSpartanSkin} from "../web/src/packs.js";
import {SpartanAnimator} from "../web/src/anim.js";
import {json,buffer} from "./wasm_test.mjs";

const meta=json("spartan_anims.json");
const anims=await parseSpartanAnims(buffer("spartan_anims.bin"),meta);
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anim=new SpartanAnimator(skin,anims);
const actions={ready:1,melee_strike_1:3,melee_lunge:4,throw_grenade:5,throw_equipment:6,
  melee_lunge_unaimed:9,melee_lunge_airborne:10,melee_lunge_unaimed_airborne:11};
const moves={idle:[0,0],move_front:[1,0],move_back:[-1,0],move_left:[0,1],move_right:[0,-1]};
const table=anims.tracks;
let states=0, maxStretch=0, samples=0, shots=0, keyframes=0;
function validate(pose,reason) {
  const m=pose.nodeMatrices;
  for (const floats of [m,pose.boneMatrices,pose.rWeaponMat,pose.lWeaponMat]) {
    assert(floats.every(Number.isFinite),reason);
  }
  for(let b=0;b<21;++b) {
    const i=b*16;
    for(let c=0;c<3;++c) {
      const j=i+c*4;
      assert(Math.abs(Math.hypot(m[j],m[j+1],m[j+2])-1)<1e-5,reason);
    }
    const parent=skin.parents[b];
    if(parent<0 || b>=19)continue;
    const j=parent*16;
    const len=Math.hypot(m[i+12]-m[j+12],m[i+13]-m[j+13],m[i+14]-m[j+14]);
    const actual=Math.hypot(...skin.bindPos.subarray(3*b,3*b+3));
    maxStretch=Math.max(maxStretch,Math.abs(len-actual));
    assert(Math.abs(len-actual)<2e-5,reason+" bone "+b);
  }
  samples++;
}
assert.equal(Object.keys(table).length,28);
for (const [weaponName,variants] of Object.entries(table)) {
  for(const [name,tracks] of Object.entries(variants)) {
    const dualName=name.startsWith("dual_")?weaponName:null;
    const state={weaponName,dualName,crouchFrac:+name.endsWith("crouch")};
    const run=extra=>anim.evaluateUnit(states,{...state,...extra},1/120);
    ++states;
    for(const [movement,[velX,velY]] of Object.entries(moves)) {
      for(const pitch of [-1.2,0,1.2]) {
        const pose=run({velX,velY,pitch});
        assert.equal(pose.clip,tracks[movement]);
        assert.equal(pose.aimName,tracks[movement==="idle"?"aim_still_up":"aim_move_up"]);
        validate(pose,[weaponName,name,movement,pitch].join("/"));
      }
    }
    for(const [key,actionKind] of Object.entries(actions)) {
      if (!tracks[key]) continue;
      for (const actionProgress of [0,.3,.5,.85,1]) {
        const pose=run({actionKind,actionProgress});
        assert.equal(pose.actionClip,tracks[key]);
        validate(pose,[weaponName,name,key,actionProgress].join("/"));
      }
      keyframes++;
    }
    if(tracks.fire_1) {
      const pose=run({fireSeq:1,dualFireSeq:+!!dualName});
      assert.equal(pose.fireClip,tracks.fire_1);
      if(dualName)assert.equal(pose.leftFireClip,tracks.fire_1_left);
      validate(pose,weaponName+"/"+name+"/fire");
      shots++;
    }
    if(tracks.reload_1) {
      const pose=run({reloadProgress:.5,leftReloadProgress:dualName ? .5 : 0});
      assert.equal(pose.actionClip,tracks.reload_1);
      validate(pose,weaponName+"/"+name+"/reload");
    }
  }
}
assert.equal(states,70);
for(const weaponName of ["battle_rifle","assault_rifle"]) {
  for (const pitch of [-.7,0,.7]) {
    const pose=anim.evaluateUnit(++states,{weaponName,pitch},1/60);
    const actual=Math.asin(pose.rWeaponMat[2]);
    assert(Math.abs(actual-pitch)<.06,weaponName+" pitch "+actual+" vs "+pitch);
  }
}
console.log(samples,"poses,",shots,"firing states,",keyframes,"actions, maximum bone length error",maxStretch);
