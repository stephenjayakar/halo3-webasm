import assert from "node:assert/strict";
import {spawn,defs} from "./vehicle_fixture.mjs";
import {json,buffer} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {parseModelsPack} from "../web/src/packs.js";
import {createMat4,mul} from "../web/src/mat4.js";

const library=json("vehicle_models.json");
const geometry=await parseModelsPack(buffer("vehicle_models.bin"));
const close=(x,y,e=1e-5)=>assert(Math.abs(x-y)<e,x+" != "+y);
const diff=(a,b)=>Math.max(...a.map((x,i)=>Math.abs(x-b[i])));
const check=async(id,fn,grade=0)=>{
  const test=await spawn(id,grade);
  try {await fn(test)} finally{test.h.dispose()}
};
for(const d of defs){
  assert.equal(d.processed_inertia,d.id!=="shade",d.id);
  assert(d.inertia[2].every(n=>n>0));
  const entry=library.models[d.path];
  assert(d.suspension.length<=16);
  for(let i=0;i<d.suspension.length;i++){
    const [p,offset,extension,limit]=d.suspension[i];
    assert(p.every(Number.isFinite)&&Number.isFinite(offset)&&extension>limit);
    const clip=d.motion[i];
    assert.equal(clip.frames,d.id.startsWith("scorpion")&&clip.source.endsWith("_suspension")?6:2);
  }
  for(const c of Object.values(d.motion)){
    for(const [node,kind,a] of c.tracks){
      assert(node>=0&&node<entry.nodes.length);
      assert.equal(a.length,({q:4,p:3,s:1})[kind]*c.frames);
    }
  }
}
close(defs.find(d=>d.id==="behemoth").inertia[1],80000,.1);

// Verify the actual skinned mesh height. A bind pose left at full extension
// can look fine in a camera test but put a tire well through the road.
function tireHeight(rig) {
  const m=geometry.meshes[rig.mesh],ids=library.meshes[rig.mesh].joints;
  const tires=rig.nodes.filter(n=>n.name.endsWith("_tire")||n.name.startsWith("wheel_"));
  assert.equal(tires.length,4);
  for(const n of tires){
    const pose=mul(createMat4(),rig.mat,n.delta);
    let low=Infinity;
    for(let i=0;i<ids.length;i++)if(ids[i]===n.index){
      const p=m.positions,j=i*3;
      low=Math.min(low,pose[2]*p[j]+pose[6]*p[j+1]+pose[10]*p[j+2]+pose[14]);
    }
    assert(low>-.021&&low<.003,n.name+" height "+low);
  }
}

for(const id of ["warthog","mongoose","scorpion","behemoth"]){
  await check(id,({step,run,pose,d})=>{
    const airborne=step();
    assert.equal(airborne[42],0);
    assert(airborne.slice(26,42).every(v=>v===0));
    const extended=pose().bones.slice();
    const r=run(79);
    assert(r[42]!==0);
    assert(r.slice(26,42).some(v=>v>0&&v<1));
    assert(diff(extended,pose().bones)>.04);
    assert(Math.abs(r[6])<.12);
    if(d.kind==="human_jeep"){
      assert.equal(r[42],15);
      tireHeight(pose());
      close(r[26],r[28],.005);
      close(r[27],r[29],.005);
    }
    const ahead=run(60,0,1);
    assert(ahead[6]>1&&ahead[0]>1&&ahead[44]>0,id+" forward");
    const back=run(100,0,-1);
    assert(back[6]<-1&&back[0]<ahead[0]&&back[44]===0,id+" reverse");
    console.log(id,"contacts",r[42].toString(2),"forward/reverse",ahead[6].toFixed(3),back[6].toFixed(3));
  });
}

await check("warthog",({run,step,pose})=>{
  run(80);run(45,0,1);
  const start=run(3,BTN.FIRE_SECONDARY,1);
  assert(start[45]&2);
  let last=start[24],motion=0;
  for(let i=0;i<60;i++){
    const r=step(BTN.FIRE_SECONDARY,1,0,0,0,1/120);
    close(r[25],start[25]);
    if(Math.abs(r[24]-last)>1e-5)motion++;
    last=r[24];
  }
  assert.equal(motion,60,"30 Hz wheel rotation leak");
  const rig=pose(),wheel=rig.nodes.find(n=>n.name==="steering_wheel");
  const straight=wheel.delta.slice();
  const turn=run(10,0,1,.5);
  pose();
  assert(turn[19]>.05&&diff(wheel.delta,straight)>.1);
  assert(run(25,0,1,.5)[3]>.15);
  const braked=run(66,BTN.JUMP,0,.5);
  assert(braked[45]&1);
  assert(Math.hypot(braked[6],braked[7])<.25);
});
await check("warthog",({run})=>{
  const stopped=run(80);
  close(stopped[4],Math.atan(.1),.015);
  const r=run(65,0,1);
  assert(r[42]===15&&r[0]>5&&r[2]>.5);
  close(r[2]-.1*r[0],.031,.012);
},.1);
await check("scorpion",({run})=>{
  run(75);
  // Outside the forward arc the tank reverses while rotating its treads.
  const r=run(60,0,1,2.5);
  assert(r[6]<-.5&&r[44]===0&&Math.abs(r[24]-r[25])>.1);
});
console.log("Drive passed: airborne, contact, suspension, tire geometry, steering, brakes, 120 Hz rotation, reverse, incline and differential");
