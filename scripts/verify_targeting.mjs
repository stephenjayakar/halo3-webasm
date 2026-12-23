// Cross-check the renderer and WASM marker order, including attached turrets.
// This catches stale mixed packs and chassis positions sampled one tick late.
import assert from "node:assert/strict";
import {json} from "./wasm_test.mjs";
import {HudOverlay} from "../web/src/hud.js";
import {VehicleRigs} from "../web/src/vehicle_rig.js";
import {projectTrackingPoint} from "../web/src/sight.js";
import {createMat4,fromPosYawPitchRoll,mul,perspective} from "../web/src/mat4.js";
import {observerView} from "../web/src/projection.js";
import {VEHICLE_STRIDE} from "../web/src/packs.js";

const classes=json("vehicles.json").classes,defs=json("sandbox_data.json").vehicle_defs;
const rigs=new VehicleRigs(json("vehicle_models.json"),classes,0);
const chud=json("reticles.json");
const header=new Uint32Array(20);
header[18]=1;
const f=new Float32Array(VEHICLE_STRIDE);
const eye=[0,0,0],view=createMat4(),proj=createMat4(),vp=createMat4();
observerView(view,...eye,0,0);
const graphics={save(){},restore(){}};
const tracking=[],icons=[];
const overlay={
  chud,
  _drawWidget(ctx,w,h,row,tint,input,anchor) {
    (row.tracking ? tracking : icons).push({anchor,tint,image:row.image});
  }
};
let checked=0,maxError=0;
for(const [idx,d] of classes.entries()) {
  assert.deepEqual(defs[idx].targets,d.targets);
  const handle=3000+idx;
  f[12]=idx;f[13]=handle;
  const mat=createMat4();
  for(const angle of [0,0.8,-1,2.4]) {
    header[14]++;
    fromPosYawPitchRoll(mat,7.5,1+Math.sin(angle),.24,angle,.2,-.05);
    // The host carries an interpolated pose while the tick row is still at zero.
    rigs.update(header,f,new Map([[handle,{mat}]]));
    for(const [marker,t] of d.targets.entries()){
      const [x,y,z]=t.points[0].bind;
      const expected=[0,1,2].map(i=>mat[i]*x+mat[i+4]*y+mat[i+8]*z+mat[i+12]);
      const world=rigs.targetPosition({handle,marker});
      assert.ok(world);
      const error=Math.hypot(...world.map((v,i)=>v-expected[i]));
      assert.ok(error<1e-4, d.id+" / "+t.name+" marker drift "+error);
      maxError=Math.max(error,maxError);
      if(!(t.flags&1))continue;
      for(const [w,h] of [[1280,720],[3440,1440],[600,800]]){
        const fov=.75;
        perspective(proj,fov,w/h,.02,1024);
        mul(vp,proj,view);
        const uv=projectTrackingPoint(vp,world);
        const focal=h/(2*Math.tan(fov*.5));
        const screen=[w/2-focal*expected[1]/expected[0],h/2-focal*expected[2]/expected[0]];
        tracking.length=icons.length=0;
        HudOverlay.prototype._drawReticle.call(overlay,graphics,w,h,
          {weapon:{id:"missile_pod"},locked:true,red_reticle:true,lock_uv:uv},1.25);
        assert.equal(tracking.length,2);
        assert.equal(icons.length,1);
        assert.ok(!icons[0].anchor);
        for(const {anchor,tint} of tracking){
          assert.equal(tint,1);
          assert.ok(Math.hypot(anchor.x-screen[0],anchor.y-screen[1])<.02);
        }
        checked++;
      }
    }
  }
  assert.equal(rigs.targetPosition({handle,marker:-1}),null);
  assert.equal(rigs.targetPosition({handle:handle+1,marker:0}),null);
}
assert.equal(projectTrackingPoint(vp,[-2,0,0]),null);
assert.equal(projectTrackingPoint(vp,[0,0,0]),null);
assert.equal(checked,46*4*3);
console.log("Tracking HUD passed",checked,"projections, max bind error",maxError);
