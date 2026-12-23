import assert from "node:assert/strict";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {json} from "./wasm_test.mjs";
import {PROJECTILE_STRIDE} from "../web/src/packs.js";

const ids=Object.keys(json("sandbox_data.json").weapons);

function watch(stride) {
  const app=window.testApp,r=app.renderer,fx=r.effects;
  const draw=r._drawModel,particles=fx.draw;
  const world=[],summary=window.shotSummary={frames:0,bolts:0,models:0,invalid:0,effects:0};
  r._drawModel=function(id,mat,view,...args){
    if(view===this.viewProj) world.push([id,mat[12],mat[13],mat[14]]);
    return draw.call(this,id,mat,view,...args);
  };
  fx.draw=function(input){
    const result=particles.call(this,input);
    const {f,projCount,projsOff}=input;
    for(let i=0;i<projCount;i++){
      const o=projsOff+i*stride;
      if(!fx.definition.projectiles[f[o+13]]?.path.includes("plasma_rifle_red")) continue;
      summary.bolts++;
      if(f[o+14]!==-1) summary.invalid++;
      if(world.some(([,x,y,z])=>x===f[o]&&y===f[o+1]&&z===f[o+2])) summary.models++;
      if(result.drawCalls>0 && result.tris>0) summary.effects++;
    }
    summary.frames++;
    world.length=0;
    return result;
  };
  app.input.setLook(.7,.44);
  app.input.mouseLeft=true;
}

await inBrowser(async({cdp,load,capture,until})=>{
  await observeApp(cdp);
  await load("?map=valhalla&bots=0");
  await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)");
  await until(s=>s.hud?.tick>=4,"match start");
  await cdp.evaluate("window.__HALO3_DEBUG__.equipWeapon("+ids.indexOf("plasma_rifle_red")+")");
  const start=await until(s=>s.hud?.player?.weapon_id==="plasma_rifle_red","equip red plasma");
  await cdp.evaluate("("+watch.toString()+")("+PROJECTILE_STRIDE+")");
  await until(s=>s.hud?.tick>=start.hud.tick+15,"fire");
  await capture("red-plasma");
  await cdp.evaluate("testApp.input.mouseLeft=false");
  const stats=await cdp.evaluate("window.shotSummary");
  console.log("Observed red plasma draws",stats);
  assert(stats.bolts>0&&stats.frames>0);
  assert.equal(stats.invalid,0);
  assert.equal(stats.models,0);
  assert.equal(stats.effects,stats.bolts);
  assert.equal(await cdp.evaluate("testApp.renderer.gl.getError()"),0);
});
