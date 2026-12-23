// Test the release observer and the two actual WebGL view transforms. The
// independent oracle is the view offset on the unscaled projection plane.
import assert from "node:assert/strict";
import { frame, json, loadSim } from "./wasm_test.mjs";
import { BTN } from "../web/src/input.js";
import { FAR_CLIP, NEAR_CLIP, aimHeight, firstPersonBasis, markerToWorld, observerView } from "../web/src/projection.js";
import { createMat4, perspective, mul } from "../web/src/mat4.js";
import { CAMERA_STRIDE, FRAME_VERSION } from "../web/src/packs.js";

const sandbox = json("sandbox_data.json");
const [, vertical] = sandbox.globals["player control"][0]["crosshair location"];
assert.ok(Math.abs(vertical - 0.17) < 1e-6);
const ids = Object.keys(sandbox.weapons);
const sim = await loadSim();
const view = createMat4(), fp = createMat4(), proj = createMat4(), vp = createMat4();
const fpProj = createMat4(), fpVp = createMat4();
const basis = new Float32Array(9);
const eye = [1.25, 0.5, 0.75];
const pixel = (matrix, [x,y,z], w, h) => {
  const row = i => matrix[i] * x + matrix[4+i] * y + matrix[8+i] * z + matrix[12+i];
  const depth = row(3);
  assert.ok(depth > 0);
  return [w * .5 * (1 + row(0)/depth), h * .5 * (1 - row(1)/depth)];
};
let maxRayError = 0, maxTipError = 0, samples = 0;
function check(cam, centered=false) {
  assert.equal(cam.length, CAMERA_STRIDE);
  const [worldY, fpY, tilt, error] = cam.subarray(30);
  const tangent = Math.tan(cam[5] * .5) * .75;
  const wantError = cam[7] || centered ? 0 : vertical * tangent;
  assert.ok(Math.abs(worldY - 1.57 * Math.atan(tangent)) < 2e-7);
  assert.ok(Math.abs(fpY - .88 * worldY) < 2e-7);
  assert.ok(Math.abs(Math.atan(wantError)-tilt) < 2e-7);
  assert.ok(Math.abs(wantError-error) < 2e-7);
  if (cam[7]) assert.equal(error, 0);
  for (const [width,height] of [[960,720],[1280,720],[1920,1080],[3440,1440],[480,800]]) {
    const targetY = aimHeight(height, worldY, error);
    const ratio = Math.tan(worldY*.5)/Math.tan(fpY*.5);
    perspective(proj,worldY,width/height,NEAR_CLIP,FAR_CLIP);
    perspective(fpProj,fpY,width/height,NEAR_CLIP,FAR_CLIP);
    observerView(fp,0,0,0,0,tilt);
    mul(fpVp,fpProj,fp);
    for (const yaw of [-Math.PI, -1.2, 0, .731, Math.PI - .0001]) {
      for (const pitch of [-1.4922565,-.5,0,.45,Math.PI/2-tilt-.00001,Math.PI/2-tilt,Math.PI/2-tilt+.00001,1.4922565]) {
        observerView(view,...eye,yaw,pitch+tilt);
        firstPersonBasis(basis,fp,view);
        // Local +X follows aim in the lighting pass, including at the pole.
        // The observer offset and the magnification must both cancel.
        const dir=[Math.cos(pitch)*Math.cos(yaw),Math.cos(pitch)*Math.sin(yaw),Math.sin(pitch)];
        for (let i=0;i<3;i++) {
          assert.ok(Math.abs(dir[i]-basis[i]) < 2e-7);
          const v=basis.subarray(3*i,3*i+3);
          assert.ok(Math.abs(Math.hypot(...v)-1)<2e-7);
        }
        assert.ok(Math.abs(basis[5])<1e-7 && Math.abs(basis[4]-Math.cos(yaw))<2e-7);
        // Parallel-transport the right vector, even exactly overhead.
        assert.ok(view[0] * Math.sin(yaw) - view[4] * Math.cos(yaw) > .999999);
        mul(vp,proj,view);
        const [x,y] = pixel(vp,[
          eye[0] + 5 * Math.cos(pitch) * Math.cos(yaw),
          eye[1] + 5 * Math.cos(pitch) * Math.sin(yaw),
          eye[2] + 5 * Math.sin(pitch)
        ],width,height);
        maxRayError = Math.max(maxRayError, Math.hypot(x-width*.5,y-targetY));
        for (const marker of [[.49,-.08,-.04],[.27,.05,.02]]) {
          const worldTip = markerToWorld(marker,fp,view,eye,ratio);
          const [a,b] = pixel(vp,worldTip,width,height);
          const [c,d] = pixel(fpVp,marker,width,height);
          maxTipError = Math.max(maxTipError,Math.hypot(a-c,b-d));
        }
        samples++;
      }
    }
  }
}

const step = (buttons=0,give=-1,dt=1/30) => {
  sim.sim_set_player_input(0,0,.1,0,buttons,0,give,-1);
  sim.sim_step(dt);
  return frame(sim).cam;
};
assert.equal(sim.sim_version(), FRAME_VERSION);
assert.equal(NEAR_CLIP, .0078125);
assert.equal(FAR_CLIP, 10240);
for (const centered of [false,true]){
sim.sim_set_centered_crosshair(centered);
sim.sim_reset_match(0,0,117);
assert(Math.abs(step()[30]-.7592033)<1e-7);
for (const id of ids) {
  step(0,ids.indexOf(id));
  for (let i=0; i<15; i++) step();
  const cam=step();
  assert.equal(Boolean(cam[7]),["missile_pod","plasma_cannon","machinegun_turret","flamethrower"].includes(id),id);
  check(cam,centered);
}
for (const id of ["battle_rifle","sniper_rifle","beam_rifle"]) {
  step(0,ids.indexOf(id));
  for (let i=0; i<18; i++) step();
  for (const level of id === "battle_rifle" ? [0,-1] : [0,1,-1]) {
    step(BTN.ZOOM);
    for(let i=0; i<60; i++) {
      const cam = step(0,-1,1/120);
      check(cam,centered);
      if (i===59) assert.equal(cam[6], level, id);
    }
  }
}
}
// Includes single-precision view matrices at the highest magnification.
assert.ok(maxRayError < .01, maxRayError);
assert.ok(maxTipError < .03, maxTipError);
console.log({samples, maxRayError, maxTipError});
