// Exercise the original engine submissions, D3D draw sink and WebGL shader
// independently from player input by repositioning a copy of the observer.
import assert from "node:assert/strict";
import {inflateSync} from "node:zlib";
import {writeFileSync} from "node:fs";
import {loadSim,bytes,hud} from "./wasm_test.mjs";
import {drawBoundaryStrips,decodeBoundaries} from "../web/src/match_boundaries.js";
import {inBrowser,observeApp} from "./browser_session.mjs";

const {meta,images}=decodeBoundaries(inflateSync(bytes("implicit.bin")));
assert.equal(meta.options.self_illumination,"illum_detail");
assert.equal(meta.options.overlay,"additive_detail");
for (const {w,h,pixels} of images) assert(w*h===pixels.length && pixels.some(x=>x));
const wasm=await loadSim("guardian",3,12);
const ptr=wasm.sim_boundary_ptr();
for (let i=0;i<100;i++) wasm.sim_step(1/30);
const zones=hud(wasm).objectives.state.zones;
assert.equal(zones.filter(z=>z.draw).length,1);
const zone=zones.find(z=>z.draw);
const test={...zone,shape:2,size:[3,0,1.5,.25],pos:[1,2,3],forward:[1,0,0],up:[0,0,1]};
const data=drawBoundaryStrips(wasm,ptr,test,45,meta.team[0]);
assert.equal(data[1],128);
assert.equal(data[10],Math.fround(Math.fround(45*Math.fround(1/30))/3));
assert.deepEqual(data.slice(4,7),new Float32Array(meta.team[0]));
for(let i=24;i<data.length;i+=5){
  assert(Math.abs(Math.hypot(data[i]-1,data[i+1]-2)-3)<1e-5);
  assert([2.75,4.5].includes(data[i+2]));
}
for (const [shape,count,length] of [[3,1,10],[1,32,128]]) {
  const out=drawBoundaryStrips(wasm,ptr,{...test,shape,size:[3,4,2,3]},75,meta.neutral);
  assert.equal(out[0],count);
  assert.equal(out[1],length);
  assert(out.every(Number.isFinite));
}
console.log("PASS selected hill, original box, cylinder and sphere geometry in WASM");
function capture(app) {
  const {renderer,wasm,glCanvas,lastHud}=app;
  const ptr=wasm.sim_render_ptr(),size=new Uint32Array(wasm.memory.buffer,ptr,20)[13];
  const copy=wasm.memory.buffer.slice(ptr,ptr+size*4), h=new Uint32Array(copy,0,20);
  const cam=new Float32Array(copy,4*h[2],h[4]-h[2]);
  for (const i of [3,5,7,9,11,18])h[i]=0;
  const z=lastHud.objectives.state.zones.find(z=>z.draw);
  cam[7]=1;cam[32]=cam[33]=0;cam[16]=cam[17]=-1;
  const canvas=document.createElement("canvas");
  canvas.width=glCanvas.width;canvas.height=glCanvas.height;
  const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
  const render=hud=>{
    renderer.renderFrame(copy,0,1,null,null,hud);
    ctx.drawImage(glCanvas,0,0);
    return ctx.getImageData(0,0,canvas.width,canvas.height).data;
  };
  let max=0,image=null;
  for (const yaw of [0,1.57,3.14,-1.57]){
    const d=z.size[0]*2;
    cam.set([z.pos[0]-d*Math.cos(yaw),z.pos[1]-d*Math.sin(yaw),z.pos[2]+1.2,yaw,-.14]);
    const off=render(null), on=render(lastHud);
    let delta=0;
    for(let i=0;i<off.length;i+=4)if(Math.abs(off[i]-on[i])+Math.abs(off[i+1]-on[i+1])+Math.abs(off[i+2]-on[i+2])>=6)delta++;
    if(delta>max){max=delta;image=canvas.toDataURL("image/webp",.94);}
  }
  return {max,image,error:renderer.gl.getError(),z};
}

if (!process.argv.includes("--offline")) await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:960,height:540,deviceScaleFactor:1,mobile:false});
  await load("?map=guardian&mode=12&bots=3");
  assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(12,3)"));
  await until(s=>s.hud?.tick>10,"hill");
  const {max,image,error,z}=await cdp.evaluate("("+capture.toString()+")(testApp)");
  assert.equal(error,0);
  assert(max>1000,"missing hill in WebGL: "+max);
  writeFileSync("work/presentation/hill.webp",Buffer.from(image.split(",")[1],"base64"));
  console.log("PASS King of the Hill",z.shape,z.pos,max,"lit pixels");
});
