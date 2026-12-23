// Verify selection in the release ABI and rendering in an isolated, muted browser.
import assert from "node:assert/strict";
import {loadSim, hud, json} from "./wasm_test.mjs";
import {observeApp, inBrowser} from "./browser_session.mjs";
import {BTN} from "../web/src/input.js";

const s=await loadSim(), scopes=json("reticles.json").groups;
const equippedThirdPerson = new Set(["machinegun_turret","plasma_cannon","missile_pod","flamethrower"]);
const counts={scope:0, binoculars:0, blocked:0};
function step(buttons=0,give=-1){
  s.sim_set_player_input(0,0,0,0,buttons,0,give,-1);
  s.sim_step(1/30);
}
const palette=hud(s).weapons_catalog;
for (const {id,idx} of palette) {
  s.sim_reset_match(0,0,237);
  step(0,idx);
  for(let t=0;t<45;t++)step();
  assert(!hud(s).binoculars,id+" idle");
  step(BTN.ZOOM);
  step();
  const h=hud(s);
  assert.equal(h.weapon.id,id);
  assert.equal(h.zoom_level,equippedThirdPerson.has(id)?-1:0,id);
  const scoped=scopes[id]?.some(x=>x.role==="scope");
  const binocs=!equippedThirdPerson.has(id)&&!scoped;
  assert.equal(h.binoculars,binocs,id);
  if(binocs)assert.equal(h.zoom_mag,3,id);
  counts[equippedThirdPerson.has(id)?"blocked":scoped?"scope":"binoculars"]++;
  s.sim_reset_match(0,0,237);
  assert.equal(hud(s).binoculars,false,id+" reset");
}
assert.deepEqual(counts,{scope:9,binoculars:15,blocked:4});
console.log("28-weapon zoom selection",counts);

await inBrowser(async({cdp,load,until,capture})=>{
  await observeApp(cdp);
  const run=q=>cdp.evaluate(q);
  await load("?map=guardian&bots=0");
  await run("window.__HALO3_DEBUG__.startMatch(0,0)");
  await until(v=>v.hud?.tick>=4,"spawn");
  await run('(()=>{const a=testApp,h=a.hud,b=h.binoculars; window.drawCounts={bin:0,scope:0,sounds:[]};'+
    'const wrap=(o,k,id)=>{let f=o[k];o[k]=function(...args){if(id==="sounds")drawCounts.sounds.push(args[0]);else drawCounts[id]++;return f.apply(this,args)}};'+
    'wrap(h,"_drawScope","scope");wrap(b,"draw","bin");wrap(a.audio,"playKey","sounds");return true;})()');
  async function zoom(want){
    const tick=await run("testApp.lastHud.tick");
    await run("testApp.input.mouseRight=true");
    const v=await until(x=>x.hud?.tick>tick && x.hud.zoom_level===want,"zoom "+want);
    await run("testApp.input.mouseRight=false");
    await until(x=>x.hud?.tick>=v.hud.tick+9,"transition");
  }
  await zoom(0);
  let c=await run("drawCounts");
  assert(c.bin>=1&&c.scope===0);
  await capture("binoculars-ar");
  await zoom(-1);
  const br=palette.find(x=>x.id==="battle_rifle");
  await run("window.__HALO3_DEBUG__.equipWeapon("+br.idx+")");
  const equip=await until(x=>x.hud?.weapon.id===br.id,"equipped BR");
  await until(x=>x.hud?.tick>=equip.hud.tick+30,"ready");
  const before=await run("drawCounts.bin");
  await zoom(0);
  await capture("scope-br");
  c=await run("drawCounts");
  assert.equal(c.bin,before);
  assert(c.scope>=1);
  assert.deepEqual(c.sounds.filter(x=>x?.startsWith("binocs_")),["binocs_in_click","binocs_out_click"]);
  assert.equal(await run("testApp.renderer.gl.getError()"),0);
  console.log("Browser AR binocular mask and in/out cues, BR scope and no binocular draw",c.bin,c.scope);
});
