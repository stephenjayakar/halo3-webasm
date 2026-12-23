import assert from "node:assert/strict";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {json} from "./wasm_test.mjs";
import {bloomDimensions,kernel} from "../web/src/postprocess.js";
import {sleep} from "./verify_browser.mjs";

assert.equal(kernel.reduce((sum,w,i)=>sum+(i?2:1)*w,0),1024);
assert.deepEqual(bloomDimensions(1920,1080),[[480,270],[284,160],[71,40],[18,10]]);
for (const [w,h] of [[1,1],[853,479],[1280,721],[3440,1440]]) {
  const sizes=bloomDimensions(w,h);
  for (const [x,y] of sizes) assert.ok(x>=1 && y>=1 && Number.isInteger(x) && Number.isInteger(y));
}
const weapons=Object.keys(json("sandbox_data.json").weapons);
const probe=()=>{
  const app=window.testApp;
  const {wasm,lastRenderPtr,renderer:r,lastHud,renderTime}=app||{};
  if (!r?.gl) {
    throw new Error("Renderer not ready: "+JSON.stringify({
      search:location.search, hasApp:!!app, inLobby:app?.inLobby, simReady:app?.simReady,
      starting:app?.starting, stopped:app?.stopped, hasRenderer:!!r,
    }));
  }
  const gl=r.gl, post=r.postprocess;
  const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight;
  const player={...lastHud.player};
  const draw=(active)=>{
    r.renderFrame(wasm.memory.buffer,lastRenderPtr,renderTime,{...player,powered_items:active?1:0});
    const data=new Uint8Array(w*h*4);
    gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,data);
    return data;
  };
  // Prime once at the fixed timestamp with the same predecessor state as `again`
  // so `on` and `again` both follow `draw(false)` + readback instead of comparing
  // a post-rAF/HUD frame against a post-readback frame on ANGLE D3D11 MSAA MRT.
  draw(false);
  const on=draw(true),off=draw(false),again=draw(true);
  let changed=0,clipped=0,cool=0,maxDiff=0,different=0,bladeDiff=0;
  const box=[w,h,-1,-1];
  for (let i=0;i<on.length;i+=4) {
    const red=on[i],green=on[i+1],blue=on[i+2];
    const diff=Math.max(Math.abs(red-again[i]),Math.abs(green-again[i+1]),Math.abs(blue-again[i+2]));
    if (diff) {
      maxDiff=Math.max(maxDiff,diff);
      const x=(i>>2)%w,y=h-1-Math.floor(i/(4*w));
      box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);
      box[2]=Math.max(box[2],x);box[3]=Math.max(box[3],y);
      ++different;
    }
    if (Math.max(red-off[i],green-off[i+1],blue-off[i+2])<32) continue;
    ++changed;
    if(diff) ++bladeDiff;
    if (Math.min(red,green,blue)>=250) ++clipped;
    if (blue>red+12) ++cool;
  }
  const result={w,h,changed,clipped,cool,different,bladeDiff,maxDiff,box,range:r.sceneRange,passes:post.passes};
  if (r.hdrScene) {
    // A bright patch against a black frame exercises the entire real set of
    // camera coefficients without requiring readback of an HDR attachment.
    const x=w>>1,y=h>>1;
    const impulse=intensity=>{
      post.begin();
      post.clear(0,0,0);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x-10,y-10,20,20);
      post.clear(0,4,8);
      gl.disable(gl.SCISSOR_TEST);
      post.finish({...r.environment,bloom:{...r.environment.bloom,intensity}},0);
      const row=new Uint8Array(4*129);
      gl.readPixels(x,y,129,1,gl.RGBA,gl.UNSIGNED_BYTE,row);
      return [0,12,20,40,96].map(n=>Array.from(row.subarray(n*4,n*4+3)));
    };
    result.patch=impulse(r.environment.bloom.intensity);
    result.control=impulse(0);
    draw(true);
  }
  result.defaultFramebuffer=gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)===null &&
    gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)===null;
  result.error=gl.getError();
  return result;
};
await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1920,height:1080,deviceScaleFactor:1,mobile:false});
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:
    "if(location.search.includes('no_float')) {const p=WebGL2RenderingContext.prototype,orig=p.getExtension;"+
    "p.getExtension=function(name){return name==='EXT_color_buffer_float'?null:orig.call(this,name)};}"});
  for(const map of ["guardian","valhalla","guardian&no_float=1","valhalla&no_float=1"]) {
    const mapId=map.split("&")[0];
    const lobby=await load("?map="+map+"&bots=0");
    assert.equal(lobby.map,mapId);
    const started=await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(4,0)");
    assert.equal(started,true,"startMatch failed for "+map);
    await until(s=>s.map===mapId && s.simReady && !!s.render && s.hud?.tick>5,"start");
    await cdp.evaluate("window.__HALO3_DEBUG__.equipWeapon("+weapons.indexOf("energy_blade")+")");
    await until(s=>s.simReady && !!s.render && s.hud?.weapon?.id==="energy_blade" && (s.hud.player.powered_items&1),"powered blade");
    await sleep(1000);
    await until(s=>s.simReady && !!s.render,"renderer before probe");
    const data=await cdp.evaluate("("+probe.toString()+")()");
    console.log(map,JSON.stringify(data));
    assert.equal(data.error,0);
    assert(data.defaultFramebuffer);
    // Keep the blade exact. At fixed simulation time the GPU can vary a
    // handful of samples on distant, overlapping translucent world geometry.
    // Report even single-channel rounding, and bound the entire image too.
    assert.equal(data.bladeDiff,0);
    assert(data.maxDiff<16 && data.different<data.w*data.h*0.00005);
    assert(data.changed>5000);
    assert.equal(data.range,map.includes("no_float")?128:1);
    if(data.range) {
      assert(data.clipped<data.changed*.08);
      assert(data.cool>data.changed*.25);
      const [core,edge,near,far,outer]=data.patch;
      assert(core[2]>edge[2] && edge[2]>near[2] && near[2]>far[2] && far[2]>outer[2]);
      assert(data.patch.every(([r,g,b])=>r===0 && g<=b));
      assert(data.control.slice(1).every(c=>c.every(v=>v===0)));
    }
  }
});
