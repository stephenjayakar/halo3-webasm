import assert from "node:assert/strict";
import {inBrowser, observeApp} from "./browser_session.mjs";
import {keyDown,keyUp,mouseDown,mouseUp,sleep} from "./verify_browser.mjs";
import {json} from "./wasm_test.mjs";

const ids = Object.keys(json("sandbox_data.json").weapons);
const watch = () => {
  const {hud}=window.testApp;
  const counts = window.hudCounts = {};
  for (const [name,object,method] of [
    ["board",hud.scoreboard,"draw"], ["feed",hud.messages,"draw"],
    ["inventory",hud.widgets,"draw"], ["reticle",hud,"_drawReticle"],
    ["visor",hud.widgets,"drawVisor"], ["panel",hud.matchHud,"drawScorePanel"],
    ["scope",hud,"_drawScope"], ["project",hud.curved,"composite"],
  ]) {
    const draw = object[method];
    counts[name]=0;
    object[method]=function(...args){
      counts[name]++;
      return draw.apply(this,args);
    };
  }
};
const sample = () => {
  const {hud,lastHud,wasm,lastRenderPtr,physics,renderer} = window.testApp;
  const {width:w,height:h}=hud.canvas;
  const ratio = w/hud.canvas.clientWidth;
  const u = new Uint32Array(wasm.memory.buffer,lastRenderPtr,20);
  const cam = new Float32Array(wasm.memory.buffer,lastRenderPtr+u[2]*4,34);
  const view = renderer.viewProj;
  const ray = [Math.cos(cam[3])*Math.cos(cam[4]),Math.sin(cam[3])*Math.cos(cam[4]), Math.sin(cam[4])];
  const row = i=>ray[0]*view[i]+ray[1]*view[i+4]+ray[2]*view[i+8];
  const projected = h*(1-row(1)/row(3))*.5;
  // Check alpha directly in the rendered reticle, not the HUD json or
  // geometry alone. The AR mask is symmetric about the true aim ray.
  const half = Math.ceil(h*.08);
  const x0=Math.round(w*.5)-half,y0=Math.round(projected)-half;
  const pixels=hud.ctx.getImageData(x0,y0,2*half,2*half).data;
  let min=w, max=0, count=0;
  for(let i=3;i<pixels.length;i+=4) if(pixels[i]>90) {
    const y=y0+Math.floor(i/(half*8));
    min=Math.min(min,y); max=Math.max(max,y); count++;
  }
  const mask = hud.curved.ctx.getImageData(0,0,w,h).data;
  const region=(l,t,r,b)=>{
    let visible=0;
    for(let y=Math.floor(t*h);y<b*h;y++) {
      for(let x=Math.floor(l*w);x<r*w;x++) if(mask[(y*w+x)*4+3]>90) visible++;
    }
    return visible;
  };
  return {count,w,h,ratio,projected,aim:hud.aimY*ratio,maskY:(min+max+1)*.5,
    shield:region(.395,0,.605,.15),mag:region(.76,0,1,.23),radar:region(0,.61,.27,1),
    panel:region(.65,.65,1,1),state:hud.messages._stateMessages.filter(r=>r.active).map(r=>r.text),
    alive:lastHud.player.alive,corpses:physics.chains.size,score:hud.showScoreboard,
    shieldFlash:cam[12],edgeAlpha:hud.ctx.getImageData(1,1,1,1).data[3],
    errors:renderer.gl.getError(),counts:window.hudCounts};
};
await inBrowser(async({cdp,load,until,capture})=>{
  await observeApp(cdp);
  const exec=expr=>cdp.evaluate(expr);
  const metrics=()=>exec("("+sample.toString()+")()");
  const counters=()=>exec("({...window.hudCounts})");
  const start=async(mode,bots)=>{
    await exec("window.__HALO3_DEBUG__.startMatch("+mode+","+bots+")");
    await until(s=>s.hud?.mode===mode && s.hud?.tick>8 && s.hud?.player.alive,"start mode "+mode);
  };
  const equip=async id=>{
    await exec("window.__HALO3_DEBUG__.equipWeapon("+ids.indexOf(id)+")");
    await until(s=>s.hud?.weapon?.id===id,"equip "+id);
    await sleep(750);
  };
  const viewport=async(width,height,deviceScaleFactor=1)=>{
    await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor,mobile:false});
    await exec("new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok(true))))");
  };
  await load("?map=guardian&bots=0");
  await start(4,0);
  await exec("("+watch.toString()+")()");
  await equip("assault_rifle");
  for(const [w,h,dpr] of [[1280,720,1],[1024,768,1],[1680,720,1],[960,540,2]]) {
    await viewport(w,h,dpr);
    const p=await metrics();
    assert.equal(p.errors,0);
    assert.equal(p.w,w*dpr);
    assert.equal(p.h,h*dpr);
    assert.ok(p.count>60);
    assert.ok(Math.abs(p.projected-p.maskY)<1.6,JSON.stringify(p));
    assert.ok(Math.abs(p.projected-p.aim)<.01);
    assert.ok(p.shield>1100 && p.mag>120 && p.radar>80 && p.panel>100,JSON.stringify(p));
    assert.ok(p.aim>p.h*.60 && p.aim<p.h*.62);
    await capture("hud-"+w+"-"+h+"-"+dpr);
    console.log("HUD",p.w,p.h,"aim y",p.aim.toFixed(3),"rendered y",p.maskY);
  }
  await viewport(1920,1080);
  await equip("magnum");
  for (const center of [1,0]) {
    await exec("testApp.wasm.sim_set_centered_crosshair("+center+")");
    await exec("new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok(true))))");
    const p=await metrics();
    assert.ok(Math.abs(p.aim-(center ? 540 : 660.84)) < .1);
    assert.ok(Math.abs(p.projected-p.aim)<.01);
    assert.ok(Math.abs(p.projected-p.maskY)<1,JSON.stringify(p));
    assert.ok(p.count>180);
    await capture("calibration-magnum-"+center);
  }
  await viewport(1280,720);
  await equip("battle_rifle");
  await mouseDown(cdp,"right");
  await sleep(65);
  await mouseUp(cdp,"right");
  await until(s=>s.hud?.zoom_level>=0,"zoom");
  await sleep(360);
  const zoom=await metrics();
  await capture("hud-br-zoom");
  await sleep(110);
  const after=await counters();
  assert.equal(zoom.counts.visor,after.visor);
  assert.ok(after.scope>zoom.counts.scope && after.reticle>zoom.counts.reticle);
  assert.ok(Math.abs(zoom.projected-zoom.aim)<.01);
  for (const mode of [0,1]) {
    await start(mode,7);
    await keyDown(cdp,"KeyH");
    await sleep(140);
    const c=await counters();
    await capture("scoreboard-"+mode);
    const d=await counters();
    assert.ok(d.board>c.board);
    for(const field of ["reticle","visor","inventory","project","panel","feed"]) {
      assert.equal(c[field],d[field],field+" leaked through scoreboard");
    }
    if(mode) {
      await exec("window.dispatchEvent(new Event('blur'))");
      assert.equal(await exec("testApp.hud.showScoreboard"),false);
    }
    await keyUp(cdp,"KeyH");
    const released=await counters();
    await sleep(130);
    const e=await counters();
    assert.ok(e.reticle>d.reticle && e.project>d.project);
    assert.equal(e.board,released.board);
  }
  await start(4,0);
  await equip("rocket_launcher");
  await exec("testApp.input.setLook(testApp.input.yaw,-1.4922565)");
  await mouseDown(cdp);
  await sleep(80);
  await mouseUp(cdp);
  await until(s=>s.hud?.player.alive===false,"death");
  await sleep(800);
  const dead=await metrics();
  assert.equal(dead.corpses,1);
  assert.equal(dead.shieldFlash,0);
  assert.equal(dead.edgeAlpha,0);
  assert.ok(dead.state.length && dead.state.some(s=>/[1-5]/.test(s)),JSON.stringify(dead));
  await capture("hud-respawn");
  await sleep(90);
  const next=await counters();
  for(const field of ["reticle","visor","inventory"]) assert.equal(next[field],dead.counts[field]);
  assert.ok(next.feed>dead.counts.feed);
  await until(s=>s.hud?.player.alive === true,"respawn",7500);
  await sleep(450);
  const alive=await metrics();
  assert.equal(alive.corpses,0);
  assert.ok(alive.counts.visor>next.visor);
  assert.ok(alive.state.every(s=>!s.match(/respawn/i)),JSON.stringify(alive));
  await capture("hud-return");
  console.log("Live zoom, held scoreboard, blur, death and respawn passed",dead.state);
});
