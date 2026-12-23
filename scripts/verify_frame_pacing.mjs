// Cold-start and phase-specific telemetry. This file never throws away
// warm-up samples, hides >33 ms gaps or simulates requestAnimationFrame.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {inBrowser, observeApp} from "./browser_session.mjs";
import {json} from "./wasm_test.mjs";
import {WORK_DIR} from "./verify_browser.mjs";

const profile = async (mode, bots, rocket) => {
  const app = window.testApp;
  const trace = [], events = [], phases = [];
  const now = () => performance.now();
  let start = now(), last = start, previousTick = -1, fire = false;
  let firstDead = -1, firstRespawn = -1, maxStep = 0, lastCamera = null;
  let world = 0, overlay = 0, physics = 0, previous = null, worst = null;
  const longTasks = [];
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) longTasks.push([entry.startTime-start,entry.duration]);
  });
  observer.observe({type:"longtask"});
  const monitor = (component,method,save) => {
    const old = component[method];
    component[method] = function(...args) {
      const before = now();
      const result = old.apply(this,args);
      save(now()-before);
      return result;
    };
    return () => {component[method] = old;};
  };
  const loadingAt=now();
  assertInPage(await window.__HALO3_DEBUG__.startMatch(mode,bots));
  function assertInPage(started) { if(!started) throw Error(document.getElementById("load-text").textContent); }
  const startCall = now()-loadingAt;
  // Download + world creation are reported separately from the first playable frame.
  start=last=now();
  const restores = [
    monitor(app.renderer,"renderFrame",t=>world=t),
    monitor(app.hud,"draw",t=>overlay=t),
    monitor(app.physics,"update",t=>physics=t),
  ];
  const original = app._loop, sample = app.input.sample;
  app.input.sample = function(...args) {
    const input = sample.apply(this,args);
    if (rocket !== -1 && fire) {
      input.buttons |= 1;
      input.pitch = -1.4922565;
    }
    return input;
  };
  try {
    if (rocket !== -1) window.__HALO3_DEBUG__.equipWeapon(rocket);
    const end = new Promise((resolve,reject) => {
      const timeout = setTimeout(()=>reject(new Error("incomplete live frame trace")),22000);
      app._loop = function(nowMs) {
        const at = now();
        const delta = at-last;
        const nextStart = trace.length === 0;
        last = at;
        original.call(app,nowMs);
        const cpu = now()-at;
        const hud=app.lastHud;
        if(!hud) return;
        const tick=hud.tick, alive=hud.player.alive;
        if(!alive && firstDead<0) firstDead=tick;
        if(alive && firstDead>=0 && firstRespawn<0) firstRespawn=tick;
        if (rocket !== -1 && tick>=32) fire=firstDead<0;
        if (previousTick!==tick) {
          for(const e of hud.audio_events||[]) {
            if (["death","countdown_for_respawn","player_respawn"].includes(e.key)) events.push([tick,e.key]);
          }
        }
        const ptr = app.lastRenderPtr;
        const mem=app.wasm.memory.buffer;
        const head=new Uint32Array(mem,ptr,20);
        const cam=new Float32Array(mem,ptr+head[2]*4,34);
        const phase=nextStart?"first":tick<16?"opening":firstRespawn>=0?"respawn":
          firstDead>=0?(tick-firstDead<10?"death":"follow"):"running";
        if(phase==="follow"||phase==="death") {
          const root = app.physics.chains.get(0)?.bones[0]?.mat;
          const camera = {xyz:[...cam.subarray(0,3)],yaw:cam[3],pitch:cam[4],tick,delta,
            fraction:app.wasm.sim_display_fraction(),root:root&&[...root.subarray(12,15)]};
          if(lastCamera) {
            const step=Math.hypot(...camera.xyz.map((v,i)=>v-lastCamera.xyz[i]));
            if(step>maxStep) {maxStep=step;worst=[lastCamera,camera];}
          }
          lastCamera=camera;
        }
        if(phases.at(-1)!==phase) phases.push(phase);
        trace.push({tick,phase,delta,cpu,world,overlay,physics,previous,at:at-start,same:tick===previousTick,
          ragdolls:app.physics.chains.size,draws:app.renderer.drawCalls});
        previousTick=tick;
        previous = {cpu,world,overlay,physics};
        if((rocket<0 && tick>=135)||(firstRespawn>=0 && tick-firstRespawn>=38)) {
          clearTimeout(timeout);
          resolve();
        }
      };
    });
    await end;
    const stats = {};
    for (const phase of ["all",...phases]) {
      const rows=trace.filter(r=>phase==="all"||r.phase===phase);
      const gaps=rows.map(r=>r.delta).sort((a,b)=>a-b);
      const percentile=p=>gaps[Math.floor((gaps.length-1)*p)];
      const timeMs=gaps.reduce((a,b)=>a+b,0);
      const sum=k=>rows.reduce((v,r)=>v+r[k],0);
      stats[phase]={frames:rows.length,ms:timeMs,fps:rows.length*1000/timeMs,
        median:percentile(.50),p95:percentile(.95),p99:percentile(.99),max:gaps.at(-1),
        over33:gaps.filter(v=>v>1000/30).length,over50:gaps.filter(v=>v>50).length,
        subframes:sum("same"),world:sum("world")/rows.length,hud:sum("overlay")/rows.length,
        physics:sum("physics")/rows.length,cpu:sum("cpu")/rows.length};
    }
    return {stats,events,firstDead,firstRespawn,maxStep,worst,longTasks,startCall,lastTick:previousTick,
      width:app.glCanvas.width,height:app.glCanvas.height,hdr:app.renderer.hdrScene,
      ragdolls:Math.max(...trace.map(r=>r.ragdolls)),slowest:trace.sort((a,b)=>b.delta-a.delta).slice(0,12)};
  } finally {
    observer.disconnect();
    app.input.sample=sample;
    app._loop=original;
    for(const restore of restores) restore();
  }
};
const rocket=Object.keys(json("sandbox_data.json").weapons).indexOf("rocket_launcher");
assert.ok(rocket>=0);
const reports={};
const hd=process.argv.includes("--1080p");
const report=hd ? "frame-pacing-1080p.json" : "frame-pacing.json";
await inBrowser(async ({cdp,load})=>{
  await observeApp(cdp);
  if (hd) await cdp.send("Emulation.setDeviceMetricsOverride",{
    width:1920,height:1080,deviceScaleFactor:1,mobile:false,
  });
  for(const map of ["guardian","valhalla"]) {
    await load("?map="+map+"&bots=5");
    for(const [name,params] of [["match",[0,5,-1]],["respawn",[4,0,rocket]]]) {
      const label=map+"-"+name;
      const result=await cdp.evaluate("("+profile.toString()+")(..."+JSON.stringify(params)+")");
      reports[label]=result;
      fs.writeFileSync(path.join(WORK_DIR,report),JSON.stringify(reports,null,2));
      if (hd) assert.deepEqual([result.width,result.height],[1920,1080]);
      const s=result.stats.all;
      console.log(label,"start",result.startCall.toFixed(2),"fps",s.fps.toFixed(2),"median/p95/p99/max",
        ...[s.median,s.p95,s.p99,s.max].map(v=>v.toFixed(1)),"over33",s.over33,"over50",s.over50);
      assert.ok(s.frames>0 && Number.isFinite(s.fps));
      assert.ok(result.lastTick>=135);
      if(name==="respawn") {
        assert.ok(result.firstDead>=32 && result.ragdolls>0);
        assert.equal(result.firstRespawn-result.firstDead,149);
        assert.deepEqual(result.events.map(v=>v[1]),["death","countdown_for_respawn",
          "countdown_for_respawn","countdown_for_respawn","player_respawn"]);
        assert.ok(result.stats.follow.frames>0 && result.stats.respawn.frames>0);
        assert.ok(result.maxStep < .2,"camera discontinuity "+result.maxStep);
      }
    }
  }
});
