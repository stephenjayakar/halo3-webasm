// Test the display pose independently of any screenshot or combat ray.
import assert from "node:assert/strict";
import {mkdirSync,writeFileSync} from "node:fs";
import {buffer, frame, json, loadSim} from "./wasm_test.mjs";
import {parseFpAnims,parseModelsPack,parseSpartanSkin} from "../web/src/packs.js";
import {FpAnimator} from "../web/src/fp_anim.js";

const anims=await parseFpAnims(buffer("fp_anims.bin"),json("fp_anims.json"));
const skin=parseSpartanSkin(buffer("fp_arms_skin.bin"));
const manifest=json("models_manifest.json");
const create=()=>new FpAnimator(anims,skin,manifest);
const motion=new Float32Array([.3,-.1,.1,.2,-.24,.3,.53,.64,0,.2]);
let checks=0;
function checkTranslation(a,b,graph,mirror=false) {
  if (!a) return;
  const offset=graph.first_person_weapon_offset_override.map((x,i)=>(
    (x-graph.first_person_weapon_offset[i])*(mirror && i===1?-1:1)));
  for(let i=0;i<a.length;i++) {
    const col=a.length===3?i:i%16-12;
    const expected=offset[col]??0;
    if (!(Math.abs(b[i]-a[i]-expected)<2e-6)) {
      assert.fail(JSON.stringify([graph.source,i,a[i],b[i],expected]));
    }
  }
  checks++;
}
for (const [weaponName,key] of Object.entries(anims.weapons)) {
  const g=anims.graphs[key];
  for(const dualName of g.clips.idle_left ? [null,weaponName] : [null]) {
    const low=create(), high=create();
    for (let i=0;i<31;i++) {
      const input={weaponName,dualName,dt:1/30,motion,fireSeq:i>=18?1:0,dualFireSeq:i>=21?1:0};
      const a=low.evaluate(input), b=high.evaluate({...input,centered:true});
      assert.equal(a.clipName,b.clipName);
      for (const part of ["weaponMat","weaponBones","armBones","muzzle"]) {
        checkTranslation(a[part],b[part],g);
      }
      if (dualName) {
        assert.ok(b.hasDual);
        for (const part of ["dualWeaponMat","dualWeaponBones","dualArmBones","dualMuzzle"]) {
          checkTranslation(a[part],b[part],g,b.dualMirrored);
        }
      }
    }
  }
}
assert.ok(checks>2400);

// The supplied PC runs show two orange dots throughout a complete idle
// cycle. Project the actual moving vertices, using the release camera. The
// screenshot comparison uses no privileged renderer state or manual points.
const sim=await loadSim();
const model=manifest.models.magnum;
const mesh=(await parseModelsPack(buffer("models.bin"))).meshes[model.mesh];
const points=new Set();
let base=0;
for(const run of mesh.runs) {
  const end=base+3*run.triCount;
  if(manifest.materials[run.material].name==="magnum_luminous") {
    for(const idx of mesh.indices.subarray(base,end)) points.add(idx);
  }
  base=end;
}
assert.ok(points.size>=12);
const idle=anims.graphs[anims.weapons.magnum].clips.idle;
const report={fps:idle.fps,frames:idle.frames,views:[]};
for(const centered of [false,true]) {
  sim.sim_set_centered_crosshair(centered);
  sim.sim_set_player_input(0,0,0,0,0,0,-1,-1);
  sim.sim_step(1/30);
  const {cam}=frame(sim);
  const [world,first,angle]=cam.slice(30);
  const focal=540/Math.tan(first*.5);
  const c=Math.cos(angle),s=Math.sin(angle);
  const fp=create();
  const samples=[];
  for(let i=0;i<idle.frames*2;i++) {
    const pose=fp.evaluate({weaponName:"magnum",dt:1/idle.fps,centered,motion:new Float32Array(10)});
    if(i<idle.frames)continue;
    assert.equal(pose.clipName,"idle");
    const b=pose.weaponBones;
    const pixels=[];
    for(const idx of points) {
      const [x,y,z]=mesh.positions.subarray(idx*3,idx*3+3);
      const o=model.joints[idx]*16;
      const t=i=>b[o+i]*x+b[o+i+4]*y+b[o+i+8]*z+b[o+i+12];
      const depth=t(0)*c+t(2)*s;
      assert.ok(depth>0);
      pixels.push([960-t(1)*focal/depth,540-(t(2)*c-t(0)*s)*focal/depth]);
    }
    const xy=[0,1].map(axis=>{
      const a=pixels.map(p=>p[axis]);
      return (Math.min(...a)+Math.max(...a))*.5;
    });
    samples.push(xy);
  }
  assert.equal(centered,angle===0);
  assert.equal(samples.length,idle.frames);
  report.views.push({centered,world,first,angle,samples});
}
mkdirSync("work/framing",{recursive:true});
writeFileSync("work/framing/pose.json",JSON.stringify(report));
console.log("Framing OK",checks,"transform comparisons,",report.frames,"samples at",report.fps,"Hz per view");
