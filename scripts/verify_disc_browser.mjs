// Full lobby to game navigation in a cold browser with every map pack on
// the server. Count the HTTP transfer AND response bodies, including HUD,
// shell, menu art, dynamic audio and the compiled simulation.
import { strict as assert } from "node:assert";
import {writeFileSync} from "node:fs";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {maps,modes} from "../web/src/catalog.js";
const picks = {construct:12,epitaph:15,guardian:11,high_ground:23,isolation:16,
  last_resort:14,narrows:13,sandtrap:10,snowbound:17,the_pit:19,valhalla:10};
const series = [];
const limit = 100_000_000;
await inBrowser(async({cdp,load,capture,until,telemetry})=>{
  await observeApp(cdp);
  await cdp.send("Network.setCacheDisabled",{cacheDisabled:true});
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1280,height:720,deviceScaleFactor:1,mobile:false});
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:"performance.setResourceTimingBufferSize(4096)"});
  const files = new Map();
  cdp.on("Network.requestWillBeSent",r=>{
    if (r.request?.url?.startsWith("http")) files.set(r.requestId,new URL(r.request.url).pathname);
  });
  for (const {key} of maps) {
    if (process.argv.length>2 && !process.argv.includes(key)) continue;
    const mode=Number(process.env.DISC_MODE??picks[key]);
    const variant=modes.find(m=>m.id===mode);
    assert(variant);
    await cdp.send("Network.clearBrowserCache");
    files.clear();
    const start=telemetry.totalTransferredBytes;
    const lobby=await load("?map="+key+"&mode="+mode+"&bots=5");
    assert.equal(lobby.map,key);
    const levels = () => [...files.values()].filter(path=>maps.some(({key:k})=>path.startsWith("/assets/"+k+"_")));
    assert.deepEqual(levels(), [],"loading the menu downloaded a level");
    assert(![...files.values()].some(x=>x.endsWith(".wasm")));
    const choices=await cdp.evaluate("Array.from(document.getElementById('mode-select').options,x=>+x.value)");
    for (const m of modes) if (m.id>=10) assert(choices.includes(m.id),"Missing "+m.name);
    await cdp.evaluate("document.getElementById('play-btn').click();true");
    const ready=await until(s=>s.simReady && !s.inLobby && s.hud?.tick>=12,"match start "+key,60000);
    assert.equal(ready.map,key);
    assert.equal(ready.hud.scoreboard.length,6);
    assert(Array.isArray(ready.hud.navpoints),variant.name);
    const after=await until(s=>s.hud?.tick>=ready.hud.tick+24,"unfrozen match "+key,30000);
    assert(!after.paused);
    await capture("disc-"+key+"-"+mode);
    const stats=await cdp.evaluate("performance.getEntriesByType('resource').concat(performance.getEntriesByType('navigation')).reduce((a,r)=>[a[0]+r.encodedBodySize,a[1]+r.decodedBodySize],[0,0])");
    const paths=[...files.values()];
    for(const p of levels())assert(p.startsWith("/assets/"+key+"_"),"foreign map "+p);
    for(const suffix of ["render.bin","collision.bin","level.json","baked.bin","sky.bin","sky_render.bin",
      "reflections.bin","environment.json","terrain.bin","water.json","surfaces.bin"]){
      const n=paths.filter(p=>p==="/assets/"+key+"_"+suffix).length;
      assert.equal(n,1,key+" "+suffix+" loads");
    }
    for (const banned of ["environment.json","water.json","water.bin","sandbox_data.json",key+"_meta.json"])
      assert(!paths.includes("/assets/"+banned),"unexpected "+banned);
    const transfer=telemetry.totalTransferredBytes-start;
    const entry={map:key,mode:variant.name,requests:files.size,transfer,encoded:stats[0],decoded:stats[1],
      tracked:after.payloadBytes,markers:after.hud.navpoints.map(p=>p.icon),tick:after.hud.tick};
    console.log(JSON.stringify(entry));
    series.push(entry);
    assert(stats[0]>0 && transfer>0);
    assert(Math.max(transfer,...stats,after.payloadBytes)<limit,"100 MB cold-start budget");
    assert.deepEqual(telemetry.pageExceptions.slice(0,2),[]);
    assert.deepEqual(telemetry.consoleErrors.slice(0,2),[]);
  }
  assert(series.length>0);
  assert.deepEqual(telemetry.failedRequests.slice(0,3),[]);
});
if (series.length===maps.length) writeFileSync("work/disc-browser.json",JSON.stringify(series,null,2));
console.log("PASS",series.length,"maps. Largest transfer",Math.max(...series.map(x=>x.transfer)),"bytes.");
