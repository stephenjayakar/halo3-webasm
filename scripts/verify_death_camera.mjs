import assert from "node:assert/strict";
import { loadSim, frame, json, bytes, buffer } from "./wasm_test.mjs";
import { parseSpartanSkin, parseSpartanAnims } from "../web/src/packs.js";
import { SpartanAnimator } from "../web/src/anim.js";
import { PhysicsHost } from "../web/src/havok.js";
import { BTN } from "../web/src/input.js";

const skin = parseSpartanSkin(buffer("spartan_skin.bin"));
const clips = await parseSpartanAnims(buffer("spartan_anims.bin"), json("spartan_anims.json"));
const weapon = Object.keys(json("sandbox_data.json").weapons).indexOf("rocket_launcher");
const distance = (a,b) => Math.hypot(...a.map((v,i)=>v-b[i]));
const report = [];
for (const map of ["guardian","valhalla"]) {
  const sim = await loadSim(map,0,4,117);
  const physics = await PhysicsHost.init(sim,skin,json("ragdoll.json"),
      {wasmBinary:bytes("havok/HavokPhysics.wasm")});
  for(const hz of [240,144,60]) {
    physics.reset();
    sim.sim_reset_match(0,4,117);
    const yaw = frame(sim).cam[3], dt=1/hz;
    const animator = new SpartanAnimator(skin,clips);
    const poses = [animator.evaluateUnit(0,{alive:true,yaw,pitch:-1.4922565,weaponName:"rocket_launcher"},0)];
    let shot=false, death=0, spawn=0, last=null, maxStep=0, maxDiff=0, worst=null;
    for (let i=0;i<8*hz;i++) {
      const tick=frame(sim).h[14];
      const firing=(!shot && tick>=32);
      sim.sim_set_player_input(0,0,yaw,tick>=32&&!death?-1.4922565:0,firing?BTN.FIRE_PRIMARY:0,0,i===0?weapon:-1,-1);
      if(firing) shot=true;
      const steps=sim.sim_step(dt);
      physics.update(steps,poses);
      const {h,f,u,cam}=frame(sim);
      if (f[u+8]) {
        if (!death) continue;
        spawn=h[14];
        break;
      }
      if(!death) death=h[14];
      if (h[14]-death >= 9) {
        assert.equal(cam[12],0,"persistent hit overlay");
        assert.equal(f[u+14],0,"a dead body should stop glowing");
        assert.equal(f[u+11],0,"dead shield regenerated");
      }
      const chain=physics.chains.get(0);
      assert.ok(chain);
      const root=Array.from(chain.bones[0].mat.slice(12,15));
      const state={tick:h[14],fraction:sim.sim_display_fraction(),root,xyz:Array.from(cam.subarray(0,3))};
      if(last) {
        const step=distance(state.xyz,last.xyz);
        const delta=step-distance(state.root,last.root);
        maxStep=Math.max(step,maxStep);
        if(delta>maxDiff) {maxDiff=delta;worst=[last,state];}
      }
      last=state;
    }
    assert.ok(death>0 && spawn-death===149,map+" "+hz+" "+death+" "+spawn);
    const result={map,hz,maxStep,maxDiff,worst:worst?.map(q=>q.tick)};
    console.log(JSON.stringify(result));
    if(maxStep>.1) console.log(JSON.stringify(worst));
    report.push(result);
  }
  physics.dispose();
}
for(const r of report) assert.ok(r.maxStep < .1*240/r.hz, JSON.stringify(r));

// A death above the map can turn into a fall later. Feed the observer a
// delayed kill-volume crossing at sub-tick display times. This mirrors the
// host's pelvis samples without depending on a lucky launch off a platform.
async function checkLateDrop(map, startAfter) {
  const sim=await loadSim(map,0,4,117);
  const killZ=json(map+"_meta.json").kill_drop_top_z;
  const yaw=frame(sim).cam[3];
  let death=0, anchor=null, last=null, samples=0, pitch=0, respawn=0, lowest=Infinity;
  for(let i=0; i<8*144; ++i) {
    const tick=frame(sim).h[14];
    sim.sim_set_player_input(0,0,yaw,tick>=32&&!death?-1.4922565:0,
      tick===32&&!death?BTN.FIRE_PRIMARY:0,0,i===0?weapon:-1,-1);
    sim.sim_step(1/144);
    const {f,u,h,cam}=frame(sim);
    if (f[u+8]) {
      if (death) {respawn=h[14]; break;}
      continue;
    }
    if (!death) death=h[14];
    const age=h[14]-death+sim.sim_display_fraction();
    const t=Math.max(0,age-startAfter)/30;
    const root=[f[u]+t*.22,f[u+1]+t*.33,f[u+2]+.35-8*t];
    lowest=Math.min(lowest,root[2]);
    sim.sim_dead_camera_focus(...root);
    const current=Array.from(cam.subarray(0,3));
    if (root[2]<killZ) {
      anchor??=last;
      assert.ok(anchor);
      assert.deepEqual(current,anchor,map+" camera followed a falling body at tick "+h[14]);
      pitch=cam[4];
      ++samples;
    }
    last=current;
  }
  assert(respawn-death===149 && samples>80 && lowest<killZ-4);
  assert(pitch < -1 && Number.isFinite(pitch),map+" camera should look down at falling body");
  console.log(map,"fall at",startAfter,"held for",samples,"frames, final pitch",pitch.toFixed(4));
}
for(const map of ["guardian","valhalla"]) {
  await checkLateDrop(map,2);
  await checkLateDrop(map,50);
}
