// Exercise the actual map shaders and the multisampled water resolve. The
// comparison uses one immutable simulation snapshot, never a user's session.
import assert from "node:assert/strict";
import { inBrowser, observeApp } from "./browser_session.mjs";

function probe(eye, resize) {
  const { wasm, renderer:r, glCanvas } = window.testApp;
  const gl = r.gl, ptr = wasm.sim_render_ptr();
  const words = new Uint32Array(wasm.memory.buffer,ptr,20)[13];
  const buf = wasm.memory.buffer.slice(ptr,ptr + words*4);
  const head = new Uint32Array(buf,0,20), cam = new Float32Array(buf,head[2]*4,34);
  for (const n of [3,5,7,9,11,18]) head[n] = 0;
  cam.set(eye);
  cam[7] = 1;
  cam[16] = cam[17] = -1;
  cam[32] = cam[33] = 0;
  document.getElementById("landscape")?.remove();
  const still = document.createElement("canvas");
  still.id = "landscape";
  still.style.cssText = "position:fixed; inset:0; z-index:9999; width:100vw; height:100vh";
  document.body.appendChild(still);
  const scene = r.waterScene;
  const draw = time => {
    r.renderFrame(buf,0,time);
    const pixels = new Uint8Array(glCanvas.width * glCanvas.height * 4);
    gl.readPixels(0,0,glCanvas.width,glCanvas.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    return pixels;
  };
  const before = draw(0);
  still.width = glCanvas.width;
  still.height = glCanvas.height;
  still.getContext("2d").drawImage(glCanvas,0,0);
  function diff(other) {
    let count=0, total=0, center=0;
    for(let j=0; j<before.length; j+=4) {
      const d=Math.max(Math.abs(before[j]-other[j]), Math.abs(before[j+1]-other[j+1]),
                       Math.abs(before[j+2]-other[j+2]));
      if(d>2) {
        count++;
        if(Math.abs((j/4)%still.width - still.width/2) < still.width*.15) center++;
      }
      total+=d;
    }
    return {count,total,center};
  }
  let bright=0, dark=0;
  for(let i=0; i<before.length; i+=4) {
    if(before[i]>150 && before[i+1]>150 && before[i+2]>150) bright++;
    if(before[i]+before[i+1]+before[i+2]<165) dark++;
  }
  const repeated=diff(draw(0)), animated=diff(draw(1.375));
  const result={area:before.length/4, bright,dark,repeated,animated};
  if (scene) {
    const resolve=scene.resolve;
    scene.resolve=()=>false;
    try { result.fallback=diff(draw(0)); }
    finally { scene.resolve=resolve; }
    result.recovered=diff(draw(0));
    result.resolves=scene.resolves;
    result.waterTris=r.bspTrans.waterCount/3;
    if (resize) {
      const style=glCanvas.style.cssText;
      const oldColor=scene.color, oldDepth=scene.depth;
      glCanvas.style.setProperty("width","853px","important");
      glCanvas.style.setProperty("height","480px","important");
      draw(0);
      result.resized=!!(scene.target && scene.width!==still.width && scene.width===glCanvas.width &&
                       scene.height===glCanvas.height && !gl.isTexture(oldColor) && !gl.isTexture(oldDepth));
      glCanvas.style.cssText=style;
      result.restored=diff(draw(0));
    }
  }
  result.error=gl.getError();
  result.target=gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)===null;
  return result;
}

await inBrowser(async ({cdp,load,capture})=>{
  await observeApp(cdp);
  for(const [map,shots] of [
    ["guardian", {canopy:[.5,-8,23.4,1.57,1.08]}],
    ["valhalla",{lake:[69,-54,4,1.4,-.27], waterfall:[91,-142,3,-.73,.12], river:[95,-144,1.5,-.75,-.16]}],
  ]) {
    await load("?map="+map+"&bots=0");
    await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0).then(()=>{testApp.inLobby=true;})");
    for(const [name,eye] of Object.entries(shots)) {
      const data=await cdp.evaluate("("+probe.toString()+")("+JSON.stringify(eye)+","+(name==="lake")+")");
      await capture(map+"-"+name);
      console.log(name,JSON.stringify(data));
      assert.equal(data.error,0);
      assert(data.target);
      assert.equal(data.repeated.count,0);
      assert(data.repeated.total<=16);
      assert(data.animated.center>50);
      if (map==="guardian") {
        assert(!data.resolves);
        // A reversed cutoff left large, almost-white rectangles overhead.
        assert(data.bright < data.area*.05 && data.dark>data.area*.6);
      } else {
        assert.equal(data.waterTris,2607);
        assert(data.resolves>=4);
        assert.equal(data.recovered.count,0);
        assert(data.recovered.total<=16);
        if(name==="lake") {
          assert(data.resized);
          // Reallocation can change the last bit of a filtered MSAA sample.
          // No visible pixels may change after restoring the viewport.
          assert.equal(data.restored.count,0);
          assert(data.restored.total<=16);
          assert(data.fallback.count>1000);
        }
      }
    }
  }
});
