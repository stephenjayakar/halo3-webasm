import assert from "node:assert/strict";
import {loadSim,hud,json,frame} from "./wasm_test.mjs";
import {VEHICLE_STRIDE} from "../web/src/packs.js";
import {observeApp,inBrowser} from "./browser_session.mjs";

const classes=json("vehicles.json").classes;
const swat=json("sandbox_data.json").swat;
const modes=[[6,swat.team],[7,swat.ffa]];
function check(h,mode,players) {
  const variant=mode===6?swat.team:swat.ffa;
  assert.equal(h.mode,mode);
  assert.equal(h.variant_name,variant.metadata.display_name);
  assert.equal(h.score_to_win,mode===6?50:25);
  assert.equal(h.time_limit_s,720);
  assert.equal(h.has_teams,mode===6);
  assert.equal(h.has_shields,false);
  assert.equal(h.shield_frac,0);
  assert.equal(h.tracker_enabled,false);
  assert.deepEqual(h.motion_sensor.quads,[]);
  assert.equal(h.weapon.id,"battle_rifle");
  assert.equal(h.secondary.id,"magnum");
  assert.deepEqual(h.grenades,[0,0,0,0]);
  assert.equal(h.scoreboard.length,players);
  assert(h.scoreboard.every(r=>r.team===(mode===6?(r.player_index%2):-1)));
  assert(!h.audio_events.some(e=>e.key.startsWith("shield_")));
}
for(const map of ["guardian","valhalla"]){
  const s=await loadSim(map);
  const meta=json(map+"_meta.json");
  for(const [mode,v] of modes) {
    s.sim_reset_match(7,mode,82);
    s.sim_step(1/30);
    check(hud(s),mode,8);
    const {h,f}=frame(s);
    const remaps=new Map(v.map_override.vehicle_remaps.map(e=>[e.placed,e.remapped]));
    const source=meta.vehicles.map(p=>remaps.has(p.id)?remaps.get(p.id):p.id).filter(Boolean);
    assert.deepEqual(Array.from({length:h[18]},(_,i)=>classes[f[h[19]+i*VEHICLE_STRIDE+12]].id),source);
    s.sim_reset_match(0,mode,82);
    for(let i=0;i<240;i++){
      s.sim_step(1/30);
      const v=hud(s);
      assert(v.alive && v.shield_frac===0 && !v.has_shields && !v.tracker_enabled);
      assert(!v.audio_events.some(e=>e.key.startsWith("shield_")));
    }
    check(hud(s),mode,1);
    console.log("Pass",map,v.metadata.display_name,source.length,"vehicle placements, 240 ticks without shields/sensor");
  }
  s.sim_reset_match(3,1,82);
  s.sim_step(1/30);
  const h=hud(s);
  assert(h.has_shields&&h.shield_frac===1&&h.tracker_enabled&&h.has_teams);
  assert.equal(frame(s).h[18],meta.vehicles.length);
}

await inBrowser(async ({cdp,load,until,capture})=>{
  await observeApp(cdp);
  const run=q=>cdp.evaluate(q);
  for(const [mode] of modes){
    await load("?map="+(mode===6?"valhalla":"guardian")+"&mode="+mode+"&bots=3");
    assert.equal(await run('document.getElementById("mode-select").value'),String(mode));
    await run('document.getElementById("play-btn").click()');
    const v=await until(s=>s.hud?.tick>=4&&s.hud.mode===mode,"SWAT lobby -> match");
    check(v.hud,mode,4);
    await run('testApp.hud.showScoreboard=true');
    await until(s=>s.hud?.tick>=v.hud.tick+4,"scoreboard");
    await capture("swat-"+mode);
    assert.equal(await run('testApp.renderer.gl.getError()'),0);
  }
});
console.log("Pass both SWAT lobby choices, 4-player browser HUD");
