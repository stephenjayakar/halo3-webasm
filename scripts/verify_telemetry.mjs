import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {inBrowser,observeApp,spawnBesideVehicle} from "./browser_session.mjs";
import {keyDown,keyUp,tapKey,sleep,WORK_DIR} from "./verify_browser.mjs";
import {distribution,FrameStats} from "../web/src/telemetry.js";
import {sceneSize} from "../web/src/postprocess.js";

assert.equal(distribution([]),null);
assert.equal(distribution([...Array(99).fill(5),55]).worstPercentMean,55);
assert.equal(distribution([2,7,5]).median,5);
assert.deepEqual(sceneSize(1920,1080,1),[1920,1080]);
const retina={auto:[1957,1177],50:[1744,1049],42:[1465,881],33:[1151,692],25:[872,525]};
for(const [scale,expected] of Object.entries(retina)) assert.deepEqual(sceneSize(3488,2098,2,scale),expected);
assert.deepEqual(sceneSize(3024,1964,2),[1883,1223]);
assert.deepEqual(sceneSize(3024,1964,2,"100"),[3024,1964]);
assert.deepEqual(sceneSize(3024,1964,2,"75"),[2268,1473]);

// A paused/hidden interval must not become a slow frame. A real hitch must.
{
  let t=0;
  const monitor=new FrameStats(null,()=>t);
  const mem=new ArrayBuffer(64);
  new Uint32Array(mem)[2]=4;
  const app={lastRenderPtr:0,physics:{},renderer:{gl:{getExtension:()=>null,
    drawingBufferWidth:1080,drawingBufferHeight:720},drawCalls:42,totalTris:100},
    wasm:{memory:{buffer:mem},sim_display_fraction:()=>0.5}};
  monitor.setEnabled(true);
  for (let i=0;i<4200;i++){
    if(i===4150){monitor.suspend();t+=6000;}
    t+=i===4180?53:10;
    monitor.begin(t);
    monitor.beforeScene(app.renderer.gl);
    monitor.afterScene();
    monitor.finish(app,i===4180?2:0);
  }
  const {summary,frames}=monitor.report();
  assert.equal(frames.length,4096);
  assert.equal(summary.catchup,1);
  assert.equal(summary.clamped,1);
  assert.equal(summary.over33ms,1);
  assert.equal(summary.gapsMs.max,53);
  assert.equal(summary.gpuMs,null);
  assert.equal(summary.draws,42);
}

await inBrowser(async({load,cdp,until,state,capture})=>{
  const run=q=>cdp.evaluate(q);
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1512,height:982,deviceScaleFactor:2,mobile:false});
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:"("+spawnBesideVehicle.toString()+")()"});
  await load("?map=valhalla&bots=0&stats=1&scale=auto");
  await run("window.__HALO3_DEBUG__.startMatch(0,0)");
  await until(s=>s.hud?.tick>12,"settle before entry");
  await run("testApp.input.setLook(...window.driverLook)");
  await until(s=>s.telemetry && /Drive/.test(s.hud?.pickup_prompt),"driving position");
  await tapKey(cdp,"KeyE",210);
  await until(s=>s.hud?.vehicle?.driver,"driver seat");
  await keyDown(cdp,"KeyW");
  await until(s=>s.hud?.vehicle?.speed>2,"initial acceleration");
  await sleep(1600);
  const report=await run("window.__HALO3_DEBUG__.performanceReport()");
  fs.writeFileSync(path.join(WORK_DIR,"telemetry-drive.json"),JSON.stringify(report));
  const v=report.summary;
  assert(v.frames>10 && v.fps>0 && v.low1>0 && v.gapsMs.p95>=v.gapsMs.median);
  assert(v.physicsMs.max>0 && v.sceneMs.max>0 && v.simulationMs.max>0);
  assert(v.tickCpuMs.count>0);
  assert.equal(v.mode,"warthog");
  assert.equal(v.width,1883);
  assert.equal(v.height,1223);
  assert.equal(v.displayWidth,3024);
  assert.equal(v.displayHeight,1964);
  assert(report.frames.every(row=>row.length===report.fields.length && row.every(Number.isFinite)));
  assert(report.frames.some(row=>row[report.fields.indexOf("bodyStep")]>0));
  assert.equal(await run("testApp.renderer.gl.getError()"),0);
  console.log("Valhalla driving",v.frames,"frames, FPS",v.fps,"1% low",v.low1,"p95",v.gapsMs.p95,
    "tick vs in-between CPU",v.tickCpuMs.mean,v.subframeCpuMs?.mean,"GPU",v.gpuMs?.mean);
  await keyUp(cdp,"KeyW");
  await capture("frame-stats");
  const overlay=await run("document.getElementById('frame-stats').textContent");
  assert(overlay.includes("FPS")&&overlay.includes("1883")&&overlay.includes("warthog"));
  await tapKey(cdp,"F3");
  assert.equal((await state()).telemetry,null);
  assert(await run("document.getElementById('frame-stats').hidden"));
  await tapKey(cdp,"F3");
  await until(s=>s.telemetry,"second F3");
  await tapKey(cdp,"Escape");
  await until(s=>s.paused,"pause");
  await run("document.getElementById('display-btn').click()");
  assert(await run("document.getElementById('settings').open"));
  await run("const scale=document.getElementById('render-scale');scale.value='75';scale.dispatchEvent(new Event('change'));document.getElementById('settings').close();document.getElementById('resume-btn').click()");
  await until(s=>s.telemetry?.width===2268,"scale change");
  assert.equal(await run("testApp.renderer.gl.getError()"),0);
  assert.deepEqual(await run("[testApp.hudCanvas.width,testApp.hudCanvas.height]"),[3024,1964]);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1744,height:1049,deviceScaleFactor:2,mobile:false});
  for(const [setting,[width,height]] of Object.entries(retina)){
    await run("scale.value='"+setting+"';scale.dispatchEvent(new Event('change'))");
    await until(s=>s.telemetry?.width===width && s.telemetry?.height===height,"Retina "+setting);
    const info=await run("testApp.stats.latest");
    assert.deepEqual([info.cssWidth,info.cssHeight,info.dpr],[1744,1049,2]);
    assert.deepEqual([info.outputWidth,info.outputHeight],[width,height]);
    assert.deepEqual([info.displayWidth,info.displayHeight,info.hudWidth,info.hudHeight],[3488,2098,3488,2098]);
    assert.deepEqual(await run("[testApp.renderer.curvedHud.canvas.width,testApp.renderer.curvedHud.canvas.height]"),[width,height]);
    assert.equal(await run("testApp.renderer.gl.getContextAttributes().antialias"),false);
    assert.equal(await run("testApp.renderer.gl.getError()"),0);
    assert((await run("document.getElementById('frame-stats').textContent")).includes("Native 3488×2098"));
    if(setting==="50") await capture("retina-50");
    console.log("Retina",setting,info.outputWidth,info.outputHeight,"HUD",info.hudWidth,info.hudHeight);
  }
  await run("localStorage.removeItem('h3.scale.1')");
  await load("?map=guardian&mode=forge&stats=1&bots=0");
  await run("window.__HALO3_DEBUG__.startMatch(5,0)");
  await until(s=>s.telemetry?.mode==="Forge","editor telemetry");
  assert.equal(await run("testApp.renderer.gl.getError()"),0);
});
