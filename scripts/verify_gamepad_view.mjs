import assert from "node:assert/strict";
import { inBrowser, observeApp } from "./browser_session.mjs";
import { installVirtualGamepad } from "./verify_browser.mjs";

await inBrowser(async ({cdp,load,capture})=>{
  await observeApp(cdp);
  const run=q=>cdp.evaluate(q);
  const read=id=>run(`document.getElementById("${id}").value`);
  const click=id=>run(`document.getElementById("${id}").click()`);
  const change=(id,val)=>run(`(()=>{
    const el=document.getElementById("${id}");
    if(el.type==="checkbox")el.checked=${JSON.stringify(val)};else el.value=${JSON.stringify(val)};
    el.dispatchEvent(new Event(el.type==="range"?"input":"change",{bubbles:true}));
  })()`);
  const frames=(n=3)=>run(`new Promise(resolve=>{let n=${n};requestAnimationFrame(function f(){
      if(--n<=0)resolve(true);else requestAnimationFrame(f);
    })})`);
  const settings=()=>run(`(()=>{
    const a=testApp,c=a.input;
    return [c.layout,c.sticks,c.lookLevel,c.invertStick,c.flightStick,c.invertY,c.sensitivity,
      c.vehicleSpeed,c.zoomSpeed,document.getElementById("centered-crosshair").checked,a.audio.volume,
      a.audio.muted,a.stats.enabled,document.getElementById("render-scale").value];
  })()`);
  await load("?map=guardian&scale=75&stats=0");
  await click("settings-btn");
  await click("xbox-tab");
  await run("document.getElementById('pad-art').decode().then(()=>true)");
  assert.equal(await read("controller-layout"),"recon");
  assert.equal(await read("stick-layout"),"0");
  assert.equal(await read("stick-sensitivity"),"3");
  assert.equal(await run("document.getElementById('controller-layout').options.length"),6);
  await frames();
  await capture("control-recon");
  for(const [id,value] of Object.entries({"controller-layout":"bumper_jumper","stick-layout":2,
    "stick-sensitivity":7,"invert-stick":true,"flight-stick":true,"invert-y":true,"sens-slider":2.3,
    "zoom-slider":.8,"vehicle-slider":1.4,"vol-slider":35,"centered-crosshair":true,
    "render-scale":"50","stats-toggle":true})) await change(id,value);
  await click("settings-done");
  await click("mute-btn");
  assert.equal(await read("difficulty-select"),"1");
  await change("difficulty-select",0);
  await change("map-select","valhalla");
  await change("mode-select",1);
  await change("bot-select",3);
  const expected=[4,2,6,true,true,true,2.3,1.4,.8,true,.35,true,true,"50"];
  assert.deepEqual(await settings(),expected);
  const query=await run("location.search");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(query)),{map:"valhalla",scale:"50",stats:"1",mode:"1",bots:"3",difficulty:"0"});
  await load("");
  assert.deepEqual(await settings(),expected);
  assert.equal(await read("bot-select"),"3");
  assert.equal(await read("difficulty-select"),"0");
  assert.equal(await read("mode-select"),"1");
  assert.equal(await read("map-select"),"valhalla");
  assert.equal(await run("testApp.simReady"),false);
  await load("?map=guardian&bots=0");
  assert.deepEqual(await settings(),expected);
  assert.equal(await read("map-select"),"guardian");
  await installVirtualGamepad(cdp);
  await run("window.__HALO3_DEBUG__.startMatch(0,0)");
  await frames(10);
  const aim=()=>run("testApp.hud.aimY/testApp.hudCanvas.height");
  assert.ok(Math.abs(await aim()-.5)<1e-6, "centered setting lost at match start");
  const pad=async(i,pressed)=>{
    await run(`Object.assign(__VIRTUAL_PAD__.buttons[${i}],{pressed:${pressed},value:${+pressed}});true`);
    await frames();
  };
  await pad(8,true);
  assert.equal(await run("testApp.hud.showScoreboard"),true);
  assert.equal(await run("testApp.input.controlHints.E"),"B");
  await pad(8,false);
  assert.equal(await run("testApp.hud.showScoreboard"),false);
  await pad(9,true);await pad(9,false);
  assert.equal(await run("testApp.paused"),true);
  await click("display-btn");
  await change("controller-layout","recon");
  await change("centered-crosshair",false);
  await click("settings-done");
  await pad(9,true);await pad(9,false);
  await frames(8);
  assert.equal(await run("testApp.paused"),false);
  assert.ok(await aim()>.51,"authored lower framing lost");
  await pad(0,true);
  assert.equal(await run("testApp.input.controlHints.E"),"RB");
  await pad(0,false);
  await load("");
  expected[0]=0;expected[9]=false;
  assert.deepEqual(await settings(),expected);
  await run("localStorage.setItem('h3.controls.1','{broken');localStorage.setItem('h3.lobby.1','null')");
  await load("");
  assert.equal(await read("controller-layout"),"recon");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:
    "Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Denied','SecurityError')}})"});
  await load("?map=guardian");
  await change("controller-layout","bumper_jumper");
  await change("bot-select",2);
  assert.equal((await settings())[0],4);
  console.log("Settings survived map changes, reload, overrides and pause. Recon defaults, Back, Start, prompts, centered framing, blocked/corrupt storage passed.");
});
