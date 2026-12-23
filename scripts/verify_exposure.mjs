import assert from "node:assert/strict";
import {unpackMeter} from "../web/src/exposure.js";
import {json,loadSim} from "./wasm_test.mjs";
import {inBrowser,observeApp} from "./browser_session.mjs";

const {maps,meter}=json("environment.json");
assert.equal(meter.width,18);
assert.equal(meter.height,10);
assert.equal(meter.weights.length,180);
assert.equal(meter.weights[0],0);
assert.equal(Math.max(...meter.weights),255);
assert(meter.weights[4*18+9]>220);
for (const [bits,x] of [[0,0],[1,2**-24],[0x3c00,1],[0x4000,2],[0xb800,-.5],[0x7bff,65504]]) {
  assert.equal(unpackMeter(bits),x);
}
assert(Number.isNaN(unpackMeter(0x7e00)));
const wasm=await loadSim();
for (const {exposure:fx} of Object.values(maps)) {
  const run=()=>{
    const values=[];
    let ev=fx.authored_ev;
    wasm.sim_exposure_start(ev);
    for (let i=0;i<480;i++) {
      const luma=i<120 || i>=300 ? .01 : 4;
      const measured=Math.log2(.00001+luma*wasm.sim_exposure_scale(ev));
      ev=wasm.sim_exposure_tick(measured,ev,fx.flags,fx.authored_ev,fx.auto_exposure_screen_brightness,
        fx.ev_min,fx.ev_max,fx.interpolation,fx.history_seconds,i<2);
      values.push(ev);
      if(i>2) assert(ev>=fx.ev_min && ev<=fx.ev_max);
      assert(Math.abs(wasm.sim_exposure_scale(ev)-.66943294*(2**ev))<1e-6);
    }
    return values;
  };
  const a=run();
  assert.deepEqual(a,run());
  assert(a[119]>a[299]+1 && a[479]>a[299]+1);
  assert.equal(wasm.sim_exposure_tick(NaN,0,0,0,0,0,1,.01,.02,0),a[479]);
}

// Paint uniform scene values on the actual multisampled target. Verify the
// async path against a known GPU measurement, including a blocked queue.
async function checkView() {
  const r=window.testApp.renderer, pp=r.postprocess, gl=r.gl,m=pp.meter;
  const draw=(level)=>{
    if(!pp.begin())throw Error("no scene target");
    pp.clear(level,level,level);
    pp.finish(r.environment,0);
    gl.flush();
  };
  m.beginMatch();
  const initial=m.ev;
  const wait=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  let tick=0;
  const step=(level)=>{
    m.advance(++tick/30);
    draw(level);
  };
  const read=async level=>{
    for(let i=0;i<16;i++){
      await wait();
      step(level);
    }
    const full=m.completed;
    const ev=m.ev;
    const measured=m.lastLog;
    const queued=m.count,interval=m.interval;
    for(let i=0;i<3;i++) {
      draw(level);
      m.advance(tick/30);
    }
    return {ev,measured,full,held:ev===m.ev && full===m.completed && queued===m.count && interval===m.interval};
  };
  const bright=await read(4);
  const dark=await read(.015625);
  const space=m.slots.length;
  const oldWait=gl.getQueryParameter;
  let waits=0;
  try {
    gl.getQueryParameter=(q,p)=>{
      if (p!==gl.QUERY_RESULT_AVAILABLE) throw Error("blocking exposure query");
      ++waits;
      return false;
    };
    for(let j=0;j<space+2;j++) step(2);
  } finally {
    gl.getQueryParameter=oldWait;
  }
  const full=m.count, skipped=m.skipped;
  m.beginMatch();
  const reset=m.count===0 && m.head===0 && m.slots.every(v=>v.bits.length===16) && m.completed===0 && m.ev===initial;
  return {initial,range:pp.range,bright,dark,full,space,skipped,waits,reset,error:gl.getError(),
    clean:gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)===null&&gl.getParameter(gl.FRAMEBUFFER_BINDING)===null};
}

await inBrowser(async({cdp,load})=>{
  await observeApp(cdp);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:
    "if(location.search.includes('no_float')) {const p=WebGL2RenderingContext.prototype,orig=p.getExtension;"+
    "p.getExtension=function(name){return name==='EXT_color_buffer_float'?null:orig.call(this,name)};}"});
  for (const map of ["guardian","valhalla"]) for (const packed of [false,true]) {
    await load("?map="+map+"&bots=0"+(packed?"&no_float=1":""));
    await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0).then(()=>{testApp.inLobby=true;})");
    const result=await cdp.evaluate("("+checkView.toString()+")()");
    console.log(map,JSON.stringify(result));
    assert.equal(result.error,0);
    assert.equal(result.range,packed?128:1);
    assert(result.reset && result.clean);
    assert.equal(result.full,result.space);
    assert(result.waits<=result.space+2 && result.skipped>=2);
    assert(result.initial>maps[map].exposure.ev_min && result.initial<=maps[map].exposure.ev_max);
    assert(result.bright.held && result.dark.held && result.bright.full>8 && result.dark.full>result.bright.full+8);
    assert(result.bright.ev<result.initial && result.dark.ev>result.bright.ev);
    for (const [reading,luma] of [[result.bright,4],[result.dark,.015625]]) {
      const log=Math.log2(wasm.sim_exposure_scale(reading.ev)*luma);
      assert(Math.abs(reading.measured-log)<.15,"meter disagrees with uniform input");
    }
  }
});
