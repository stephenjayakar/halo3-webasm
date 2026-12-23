import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  launchServer, launchChrome, waitForHttpOk, waitForCdpTarget, CdpClient,
  checkWebGL2, setupSession, loadPageAndWaitReady, stopChild, sleep, SERVER_URL, WORK_DIR,
} from "./verify_browser.mjs";

// Isolated, muted browser on the test port. Preserve the active play session.
export async function inBrowser(test) {
  const server=launchServer();
  let cdp,chrome;
  try {
    await waitForHttpOk(SERVER_URL+"/");
    for(const software of [false,true]) {
      chrome=launchChrome(software);
      cdp=new CdpClient((await waitForCdpTarget()).webSocketDebuggerUrl);
      await cdp.connect();
      if((await checkWebGL2(cdp)).ok)break;
      cdp.close();
      await stopChild(chrome,"chrome.exe");
      cdp=chrome=null;
    }
    assert(cdp,"WebGL2 required");
    const telemetry={totalTransferredBytes:0,consoleErrors:[],consoleWarnings:[],pageExceptions:[],failedRequests:[]};
    await setupSession(cdp,telemetry);
    const load=async (query,origin)=>{
      const state=await loadPageAndWaitReady(cdp,telemetry,query,origin);
      assert(state.inLobby && !state.starting && !state.simReady, "lobby loaded a game world");
      return state;
    };
    const state=()=>cdp.evaluate("window.__HALO3_DEBUG__.getStats()");
    const until=async (predicate,caption,timeout=25000)=>{
      const end=Date.now()+timeout;
      let v;
      while(Date.now()<end){
        v=await state();
        if(predicate(v))return v;
        await sleep(45);
      }
      throw new Error("Timeout "+caption+" "+JSON.stringify({map:v.map,tick:v.hud?.tick,
        prompt:v.hud?.pickup_prompt,vehicle:v.hud?.vehicle,lobby:v.inLobby,paused:v.paused}));
    };
    const capture=async name=>{
      const shot=await cdp.send("Page.captureScreenshot",{format:"png"});
      const dir=path.join(WORK_DIR,"presentation");
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,name+".png"),Buffer.from(shot.data,"base64"));
    };
    try {
      await test({cdp,load,state,until,capture,telemetry});
    } finally {
      assert.deepEqual(telemetry.pageExceptions.slice(0,3),[]);
      assert.deepEqual(telemetry.consoleErrors.slice(0,3),[]);
    }
  } finally {
    cdp?.close();
    if(chrome) await stopChild(chrome,"chrome.exe");
    await stopChild(server,"serve.py");
  }
}

// Install before navigation in an isolated test session. It keeps production
// debug APIs read-only for camera, HUD and frame buffer introspection.
export async function observeApp(cdp) {
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source:
    "document.addEventListener('DOMContentLoaded',()=>import('/src/lobby.js').then(({Lobby})=>{" +
    "const show=Lobby.prototype.show;Lobby.prototype.show=function(...args){" +
    "window.testApp=this.app;return show.apply(this,args)}}),{once:true})" });
}

// Change only the spawn in a local test copy of the scenario. Use the
// shipped placements, unmodified player controls and actual mount radii.
export function spawnBesideVehicle(){
  const original=window.fetch;
  window.fetch=async function(url,...args){
    const res=await original.call(this,url,...args);
    if(!/\/valhalla_(?:level|meta)\.json$/.test(new URL(url,location.href).pathname))return res;
    const meta=await res.json(),v=meta.vehicles.find(v=>v.id==="warthog");
    const [x,y,z]=v.position,[yaw]=v.rotation;
    window.driverLook=[yaw-Math.PI/2,-.45];
    meta.spawns=[{...meta.spawns[0],yaw,position:[x-.86*Math.sin(yaw),y+.86*Math.cos(yaw),z+.27]}];
    return new Response(JSON.stringify(meta),{headers:{"Content-Type":"application/json"}});
  };
}
