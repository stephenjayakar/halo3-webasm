import {loadSim,frame,json,bytes,buffer,hud} from "./wasm_test.mjs";
import {parseSpartanSkin,parseSpartanAnims} from "../web/src/packs.js";
import {SpartanAnimator} from "../web/src/anim.js";
import {PhysicsHost} from "../web/src/havok.js";
const s=await loadSim();
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anim=new SpartanAnimator(skin,await parseSpartanAnims(buffer("spartan_anims.bin"),json("spartan_anims.json")));
const poses=[anim.evaluateUnit(0,{alive:true},0)];
const h=await PhysicsHost.init(s,skin,json("ragdoll.json"),{wasmBinary:bytes("havok/HavokPhysics.wasm")});
import assert from "node:assert/strict";
const distance = (a,b) => Math.hypot(...a.map((v,i)=>v-b[i]));
function checkSkeleton(chain) {
  for (let i=0; i<skin.parents.length; i++) {
    const parent=skin.parents[i];
    if (parent<0) continue;
    const position=b=>chain.nodeMatrices.subarray(16*b+12,16*b+15);
    const length=distance(position(i),position(parent));
    const bind=Math.hypot(...skin.bindPos.subarray(3*i,3*i+3));
    assert(Math.abs(length-bind)<0.00002,"stretched joint "+parent+" to "+i+" ("+length+" vs "+bind+")");
  }
}
// Count level, corpse and character bodies separately from mobile pickups.
const nBodies=()=>h.hp.HP_World_GetNumBodies(h.world)[1]-h.loose.size;
const baseline=nBodies();
assert.equal(baseline,7);
const hz=240, dt=1/hz;
let death=0, respawn=0, lowest=Infinity, top=0, maxStep=0, headTravel=0;
let old=null, firstHead=null;
for (let i=0;i<12*hz;i++) {
  s.sim_set_player_input(0,0,1.57,-1.43,(i>=80 && i<88)?1:0,0,i<8?17:-1,-1);
  const ticks=s.sim_step(dt);
  h.update(ticks,poses);
  const {u,cam,f}=frame(s);
  const chain=h.chains.get(0);
  if (!f[u+8]) {
    assert.equal(chain.parts.length,10);
    assert.equal(chain.joints.length,9);
    assert(chain.boneMatrices.every(Number.isFinite));
    checkSkeleton(chain);
    assert(cam.every(Number.isFinite));
    const p=chain.bones[0].mat.slice(12,15), head=chain.bones[15].mat.slice(12,15);
    if (!death) {
      death=i;
      firstHead=head.slice();
      assert.equal(nBodies(),baseline+10);
    }
    headTravel=Math.max(headTravel,distance(firstHead,head));
    assert(distance(head,p)<0.34);
    lowest=Math.min(lowest,p[2]-f[u+2]);
    top=Math.max(top,p[2]-f[u+2]);
    if (old) maxStep=Math.max(maxStep,distance(cam.slice(0,3),old));
    old=cam.slice(0,3);
  } else if (death) {
    respawn=i;
    assert.equal(h.chains.size,0);
    assert.equal(h.remains.size,1);
    assert.equal(nBodies(),baseline+10+1); // retained corpse and live proxy
    break;
  }
}
console.log({death,respawn,lowest,top,headTravel,maxStep});
assert(death>0 && respawn>death && top-lowest>1.5 && headTravel>0.3);
assert(lowest > -0.08 && maxStep<0.1);
assert(hud(s).player.alive);
assert.equal(s.sim_corpse_ticks(true),1050);
assert.equal(s.sim_corpse_ticks(false),300);
h.reset();
assert.equal(nBodies(),baseline);
for (let i=0;i<5;i++) {
  const {u,f}=frame(s);
  f[u+8]=0;
  h.update(2,poses);
  assert.equal(nBodies(),baseline+10);
  h.reset();
  assert.equal(nBodies(),baseline);
}
// Enter the lower volume of the map's vertical lift with a complete body.
// Use the production Havok surface and the actual map marker coordinates.
const lift=json("guardian_meta.json").lifts.find(v=>v.id==="holy_light_guardian");
const field=lift.fields.find(v=>v.phantom["marker name"]==="up").derived_world;
const {u,f}=frame(s);
f.set(field.marker,u);
// The "up" marker itself is below the collision floor. Position the
// pelvis inside the volume, clear of the solid underside of the pad.
f[u+2]=field.center[2]-poses[0].nodeMatrices[14];
f[u+8]=0;
f.fill(0,u+21,u+24);
let summit=-Infinity, firstAir=-1, firstFloor=-1, backOnFloor=-1;
for(let t=0;t<90;t++) {
  h.update(1,poses);
  const chain=h.chains.get(0);
  checkSkeleton(chain);
  summit=Math.max(summit,chain.bones[0].mat[14]);
  const motor=chain.limbMotors, cs=chain.contactState;
  if (motor.pose>=6 && firstAir<0) {
    firstAir=t;
    assert.equal(cs[6],1);
    assert.equal(motor.groundTicks,0);
  }
  if (firstAir>=0 && cs[6]===0 && firstFloor<0) {
    firstFloor=t;
    assert(cs[2]>.5 && cs[3]===1 && chain.contacts.length>0);
    assert(motor.pose>=6,"landed too early");
  }
  if(firstFloor>=0 && motor.pose<6 && backOnFloor<0) {
    backOnFloor=t;
    assert(motor.groundTicks>=9 && motor.airborneTicks===0);
  }
}
assert.equal(firstAir,6,"first airborne relaxation pose");
assert(firstFloor>firstAir && backOnFloor>=firstFloor+9);
console.log("Ragdoll lift rise",summit-field.center[2],{firstAir,firstFloor,backOnFloor});
assert(Math.abs(h.chains.get(0).bones[0].mat[12]-field.marker[0])>1.0);
assert(summit>field.center[2]+field.half_extents[2]);

// Mark only the render-frame copy dead to create a second skeleton at a
// surveyed point in front of the shooter. Damage and aim use real sim calls.
h.reset();
s.sim_reset_match(0,0,117);
const inputs=(yaw,pitch,buttons=0,gun=-1) => {
  s.sim_set_player_input(0,0,yaw,pitch,buttons,0,gun,-1);
  const ticks=s.sim_step(1/30);
  const count=s.sim_corpse_command_count();
  h.update(ticks,poses);
  return count;
};
const look=frame(s).cam[3];
const weaponIds=Object.keys(json("sandbox_data.json").weapons);
inputs(look,0,0,weaponIds.indexOf("sniper_rifle"));
for(let i=0;i<21;i++) inputs(look,0);
{
  const {f,u}=frame(s);
  f[u]+=Math.cos(look)*1.2;
  f[u+1]+=Math.sin(look)*1.2;
  f[u+8]=0;
  h.update(1,poses);
}
inputs(look,0);
const remains=[...h.remains][0];
assert(remains);
const target=remains.bones[0].current[0];
const eye=frame(s).cam.slice(0,3);
const dx=target[0]-eye[0],dy=target[1]-eye[1],dz=target[2]-eye[2];
const shotYaw=Math.atan2(dy,dx),shotPitch=Math.atan2(dz,Math.hypot(dx,dy));
const hits=inputs(shotYaw,shotPitch,1);
console.log("Body hits",hits);
assert.equal(hits,1,"a direct hit must accelerate the body through the biped motor");
assert.equal(s.sim_impulse_count(),0,"a corpse should not also receive a loose-object impulse");
assert.equal(hud(s).kills,0);
assert(hud(s).alive);
for(let i=0;i<s.sim_corpse_ticks(true);i++) inputs(look,0);
assert.equal(h.remains.size,0);
assert.equal(nBodies(),baseline+1);
h.reset();
h.dispose();
