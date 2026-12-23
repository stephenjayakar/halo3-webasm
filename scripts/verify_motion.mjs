// Reproduce the same physical climb through the release ABI at five rates.
// Check the actual animated muzzle, not only the requestAnimationFrame rate.
import assert from "node:assert/strict";
import {buffer,frame,hud,json,loadSim} from "./wasm_test.mjs";
import {CAMERA_STRIDE,FRAME_VERSION,parseFpAnims,parseSpartanSkin} from "../web/src/packs.js";
import {FpAnimator} from "../web/src/fp_anim.js";
import {blendScreenFrames} from "../web/src/blend_screen.js";

const sim=await loadSim();
const anims=await parseFpAnims(buffer("fp_anims.bin"),json("fp_anims.json"));
const skin=parseSpartanSkin(buffer("fp_arms_skin.bin"));
const manifest=json("models_manifest.json");
const anim=()=>new FpAnimator(anims,skin,manifest);
const yaw=frame(sim).cam[3];
const dist=(a,b)=>Math.hypot(...a.map((x,i)=>x-b[i]));
const reset=()=>assert.equal(sim.sim_reset_match(0,0,117),0);
const step=(hz,forward,right=0,angle=yaw,pitch=0)=>{
  sim.sim_set_player_input(forward,right,angle,pitch,0,0,-1,-1);
  sim.sim_step(1/hz);
  const {cam,f,h,u}=frame(sim);
  assert.equal(h[1],FRAME_VERSION);
  assert.equal(cam.length,CAMERA_STRIDE);
  assert(cam.every(Number.isFinite));
  return {cam:cam.slice(),motion:cam.slice(20,30),pos:cam.slice(0,3),tick:h[14],ground:f[u+20],state:f[u+28],progress:f[u+29]};
};

const snapshots=new Map();
for(const hz of [30,60,120,144,240]){
  reset();
  const fp=anim();
  let prior=null, samples=0,between=0,maxError=0,maxSpeed=0;
  const start=frame(sim).cam[2];
  for(let i=1;i<=hz*4;i++){
    const v=step(hz,1);
    const p=fp.evaluate({dt:1/hz,weaponName:"assault_rifle",actionKind:v.state,actionProgress:v.progress,
      motion:v.motion});
    const tip=Array.from(p.muzzle);
    assert.equal(v.ground,1,"lost contact on ramp");
    if(i>hz && prior){
      const speed=dist(v.pos,prior.pos)*hz;
      const gunSpeed=dist(tip,prior.tip)*hz;
      assert(speed>1.90 && speed<2.45,"camera stall/jump at "+i+" / "+hz);
      assert(gunSpeed>1e-5 && gunSpeed<.065,"hand stall/jump at "+i+" / "+hz);
      maxSpeed=Math.max(maxSpeed,gunSpeed);
      samples++;
      if(v.tick===prior.tick)between++;
      if(i%(hz/6)===0){
        const data=[...tip,...v.pos,...v.motion,...p.weaponMat];
        const k=i*6/hz;
        if(hz===30)snapshots.set(k,data);
        else maxError=Math.max(maxError,dist(data,snapshots.get(k)));
      }
    }
    prior={pos:v.pos,tip,tick:v.tick};
  }
  assert.equal(prior.tick,120);
  assert(prior.pos[2]>start+1.4);
  assert.equal(between,3*(hz-30));
  assert(maxError<.0001,"display-rate dependence "+maxError);
  console.log(hz+" Hz, "+samples+" moving frames, "+between+" between ticks, peak="+maxSpeed.toFixed(5)+
    ", max matched pose error="+maxError.toFixed(7));
}

// The camera reads new look input immediately. Sway is a smoothed tick
// channel, including across a wrapped heading and direction reversal.
reset();
for(let i=0;i<16;i++)step(30,0,0,3.14);
for(let i=0;i<20;i++){
  const v=step(240,0,0,-3.14,.2+i*.001);
  assert(Math.abs(v.cam[3]+3.14)<1e-5&&Math.abs(v.cam[4]-.2-i*.001)<1e-5);
  assert(Math.abs(v.motion[2])<.11,"sway jumped on wrap");
}
let v;
for(let i=0;i<28;i++)v=step(30,.3,.4,-3.14,.3);
assert(Math.abs(v.motion[0]-.3)<1e-5&&Math.abs(v.motion[1]+.4)<1e-5);
assert(Math.abs(v.motion[3]-.3)<1e-5);
assert.equal(v.motion[6],1);
for(let i=0;i<29;i++)v=step(30,0,0,-3.14,.3);
assert.equal(v.motion[6],0);
assert(Math.abs(v.motion[0])+Math.abs(v.motion[1])<1e-5);

// Every graph must expose the actual authored nine-frame pose surfaces.
for(const [name,g] of Object.entries(anims.graphs)){
  const {pitch_and_turn:aim,overlays}=g.clips;
  assert.equal(overlays.frames,9,name);
  assert(aim.blend_screen,name+" missing aim bounds");
  const m=aim.blend_screen;
  assert.equal(aim.frames,(m.left_frames+m.right_frames+1)*(m.down_frames+m.up_frames+1));
  for(const pitch of [-1.55,-.2,0,.3,1.55])for(const turn of [-1,0,1]){
    const cell=blendScreenFrames(m,turn,pitch);
    assert(cell.frame0>=0&&cell.frame1<=aim.frames-1&&cell.frac>=0&&cell.frac<=1,name);
  }
}
for(const weaponName of Object.keys(anims.weapons)){
  const fp=anim();
  const sample=(turn,pitch)=>{
    const motion=[1,0,turn,pitch,0,.33,1,0,0,1];
    const p=fp.evaluate({weaponName,dt:0,motion});
    assert(p.armBones.every(Number.isFinite));
    return Array.from(p.weaponMat);
  };
  for(let i=0;i<30;i++)fp.evaluate({weaponName,dt:1/30,motion:v.motion});
  const low=sample(-1,-.7),high=sample(1,.8);
  assert(dist(low,high)>.001,weaponName+" inactive aim overlay");
  assert.deepEqual(sample(-1,-.7),low,weaponName+" drift at zero delta");
}
assert(hud(sim).player.alive);
console.log("Input, stop, yaw wrap, pitch grid and "+Object.keys(anims.weapons).length+" animated first-person entries OK.");
