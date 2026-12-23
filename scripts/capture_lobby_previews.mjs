// Run after building assets. Only this local capture tool renders a map to
// produce the static menu art. The shipped lobby never loads a world.
import {maps} from "../web/src/catalog.js";
import {writeFileSync} from "node:fs";
import {inBrowser,observeApp} from "./browser_session.mjs";
import assert from "node:assert/strict";

// Use a copy of the frame. Hiding units for the thumbnail must never change
// the simulation's render buffer or leave a camera override in the game.
function renderLandscape(app) {
  const {renderer,wasm,glCanvas,map} = app;
  const ptr=wasm.sim_render_ptr();
  const words=new Uint32Array(wasm.memory.buffer,ptr,20)[13];
  const copy=wasm.memory.buffer.slice(ptr,ptr+4*words);
  const header=new Uint32Array(copy,0,20), camera=new Float32Array(copy,4*header[2],header[4]-header[2]);
  for(const i of [3,5,7,9,11,18]) header[i]=0;
  // Offline thumbnail viewpoints, selected in the renderer using each
  // scenario's own player placements. Gameplay never reads these positions.
  const eyes={
    construct:[5.397,7.812,9.92,-2.084,-.1],
    epitaph:[-.001,14.891,1.37,-1.588,-.1],
    guardian:[3,-2,22,-1.96,-.35],
    high_ground:[-10.729,19.339,12.72,-.674,-.1],
    isolation:[7.009,15.243,-2.942,-1.933,-.1],
    last_resort:[-13.356,-2.847,4.822,1.128,-.1],
    narrows:[-.102,-27.613,62.12,1.548,-.1],
    sandtrap:[-7.939,-48.13,-20.477,.95,-.1],
    snowbound:[-26.076,-4.097,3.009,.526,-.1],
    the_pit:[-11.272,-3.156,.92,.942,-.1],
    valhalla:[81,-107,9,1.68,-.11]
  };
  camera.set(eyes[map]);
  camera[7]=1;
  camera[32]=camera[33]=0;
  camera[16]=camera[17]=-1;
  renderer.renderFrame(copy,0,0);
  const image=document.createElement("canvas");
  image.width=glCanvas.width;
  image.height=glCanvas.height;
  image.getContext("2d",{alpha:false}).drawImage(glCanvas,0,0);
  // All eleven shots share the sub-MiB lobby budget. Retain native
  // dimensions, spending each shot's allocation on the highest quality
  // encoding that fits, including for foliage-heavy views.
  let lo=0,hi=92,best;
  while(lo<=hi) {
    const q=(lo+hi)>>1, url=image.toDataURL("image/webp",q/100);
    if(url.length<=44000*4/3) {best=url;lo=q+1;}
    else hi=q-1;
  }
  if(!best)throw new Error("Lobby preview exceeded allocation for "+map);
  return best;
}

await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1152,height:648,deviceScaleFactor:1,mobile:false});
  // Force the menu atlas fallback while generating missing previews. This
  // avoids a real 404 on first build without ever fetching a different map.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:
    "const realFetch=window.fetch.bind(window);window.fetch=(url,...args)=>"+
    "typeof url==='string' && url.startsWith('/assets/menu_') ? Promise.resolve(new Response(null,{status:404})) : realFetch(url,...args);"});
  for (const {key:map} of maps) {
    if(process.argv.length>2 && !process.argv.includes(map))continue;
    await load("?map="+map+"&bots=0");
    assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)"));
    await until(state=>state.hud?.tick>4,"map ready for preview");
    const url=await cdp.evaluate("("+renderLandscape.toString()+")(testApp)");
    assert(url.startsWith("data:image/webp;base64,"));
    const image=Buffer.from(url.split(",")[1],"base64");
    assert(image.length>8192 && image.length<=44000);
    writeFileSync(new URL("../web/assets/menu_"+map+".webp",import.meta.url),image);
    console.log(map,image.length,"bytes");
  }
});
