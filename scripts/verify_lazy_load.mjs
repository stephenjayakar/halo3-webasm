// Verify the actual browser request log, including a canceled map selection.
import assert from "node:assert/strict";
import {maps} from "../web/src/catalog.js";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {sleep} from "./verify_browser.mjs";

await inBrowser(async({cdp,load,until,state})=>{
  await observeApp(cdp);
  // The expanded audio packs alone can fill Chromium's default 250 entries.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:"performance.setResourceTimingBufferSize(4096)"});
  const run=q=>cdp.evaluate(q);
  const files=()=>run("performance.getEntriesByType('resource').map(r=>new URL(r.name).pathname)");
  const worlds=/^\/(?:assets\/(?:guardian_|valhalla_|water\.|terrain\.|havok\/|.*\.bin$|sandbox_data|vehicles\.|match_audio\/|audio\/)|pkg\/)/;
  async function browseAll(last){
    const keys=maps.map(m=>m.key).concat(last);
    const results=await run('('+((keys)=>{
      const mapSelect=document.getElementById("map-select");
      const requests=[];
      const fetch=window.fetch;
      window.fetch=(p,...args)=>{requests.push(String(p));return fetch(p,...args);};
      try {
        for(const k of keys){
          mapSelect.value=k;
          mapSelect.dispatchEvent(new Event("change"));
          if(testApp.map!==k || new URL(location.href).searchParams.get("map")!==k ||
            !testApp.inLobby || testApp.preparing || !testApp.previews.get(k)?.width ||
            document.getElementById("lobby-background").width!==1152 ||
            !document.getElementById("loading-overlay").classList.contains("hidden"))
              return {stalled:k};
        }
      } finally {window.fetch=fetch;}
      return requests;
    }).toString()+')('+JSON.stringify(keys)+')');
    assert.deepEqual(results,[],"in-memory preview changes");
  }
  for(const initial of ["guardian","valhalla"]) {
    const lobby=await load("?map="+initial+"&bots=2");
    assert(lobby.inLobby && !lobby.simReady && !lobby.render && !lobby.hud);
    assert(lobby.payloadBytes < 1024*1024);
    assert.deepEqual((await files()).filter(f=>worlds.test(f)),[]);
    const initialFiles=await files();
    for(const {key} of maps)assert.equal(initialFiles.filter(f=>f==="/assets/menu_"+key+".webp").length,1,key);
    const map=initial==="guardian"?"valhalla":"guardian";
    const stamp=await run("performance.timeOrigin");
    await browseAll(map);
    await sleep(400);
    assert.equal(await run("performance.timeOrigin"),stamp);
    assert.equal((await state()).map,map);
    assert.equal(await run("document.getElementById('lobby-background').width"),1152);
    assert.deepEqual((await files()).filter(f=>worlds.test(f)),[]);
    if (initial==="guardian") {
      await run("document.getElementById('armor-btn').click();testApp.previewPromise.then(()=>true)");
      assert.equal((await state()).simReady,false);
      assert.deepEqual((await files()).filter(f=>/^\/(?:assets\/(?:guardian_|valhalla_|water\.|havok\/)|pkg\/)/.test(f)),[]);
      await run("document.getElementById('armor-done').click()");
    }
    // Exercise the real click path and duplicate start guard, including Forge.
    await run((map==="guardian"?"document.getElementById('switch-lobby').click();":"")+
      "document.getElementById('play-btn').click();document.getElementById('play-btn').click()");
    const ready=await until(s=>s.simReady && !s.inLobby && (map==="guardian"?s.forge?.editing:s.hud?.tick>5),"lazy start",30000);
    assert.equal(ready.map,map);
    const requests=await files();
    for (const suffix of ["render.bin","collision.bin","level.json","sky.bin","baked.bin"])
      assert.equal(requests.filter(f=>f==="/assets/"+map+"_"+suffix).length,1,suffix);
    assert(!requests.some(f=>f.startsWith("/assets/"+initial+"_")));
    for (const item of ["models.bin","armor.bin","havok/HavokPhysics.wasm"])
      assert.equal(requests.filter(f=>f==="/assets/"+item).length,1,item);
    await run("testApp.returnLobby()");
    await browseAll(initial);
    await sleep(400);
    assert.equal(await run("performance.timeOrigin"),stamp);
    assert.equal(await run("testApp.loadedMap"),map);
    assert(!(await files()).some(f=>f.startsWith("/assets/"+initial+"_")));
    await run("document.getElementById('play-btn').click()");
    const second=await until(s=>s.simReady && !s.inLobby && s.map===initial &&
      (map==="guardian"?s.forge?.editing:s.hud?.tick>5),"second map",30000);
    assert.equal(second.map,initial);
    assert.equal(await run("testApp.loadedMap"),initial);
    assert.equal(await run("performance.timeOrigin"),stamp);
    for(const {key} of maps)assert.equal((await files()).filter(f=>f==="/assets/menu_"+key+".webp").length,1,key);
    console.log(initial,"lobby",lobby.payloadBytes,"bytes, started",map,ready.payloadBytes,"bytes");
  }
});
