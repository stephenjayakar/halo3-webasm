// Exercise actual WebAssembly weapon selection and HUD rendering. Chrome is
// muted, and its test server never touches the local play session.
import assert from "node:assert/strict";
import {inBrowser} from "./browser_session.mjs";
import {frame,hud,json,loadSim} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {FRAME_VERSION} from "../web/src/packs.js";
import {SightMarkers} from "../web/src/sight.js";
import {chudValue} from "../web/src/hud.js";

const definitions=json("sandbox_data.json"), atlas=json("reticles.json");
const weapons=Object.keys(definitions.weapons);
assert.equal(weapons.length,28);
const sim=await loadSim();
assert.equal(sim.sim_version(),FRAME_VERSION);
const sims=[];
const step=(buttons=0,give=-1)=>{
  sim.sim_set_player_input(0,0,0,0,buttons,0,give,-1);
  sim.sim_step(1/30);
  return hud(sim);
};
for (const [index,id] of weapons.entries()) {
  assert.equal(sim.sim_reset_match(0,0,117),0);
  step(0,index);
  for(let i=0;i<20;++i) step();
  const data=definitions.weapons[id];
  const levels=data["magnification levels"];
  const rows=atlas.groups[id];
  assert(rows?.length,id);
  for(let z=-1;z<levels;z++){
    if(z>=0) step(BTN.ZOOM);
    const state=step();
    assert.equal(state.weapon.id,id);
    assert.equal(state.player.weapon_id,id);
    assert.equal(state.zoom_level,z,id);
    assert.equal(state.player.zoom_level,z,id);
    const visible=rows.filter(row=>!row.zoom || row.zoom & (1<<(z+1)));
    assert(visible.some(row=>row.role==="reticle"&&!row.state || row.state===127),id);
    if(z>=0) assert(visible.some(row=>row.role==="scope"),id+" zoom "+z);
    sims.push({id,z,charge:state.weapon.charge});
  }
  // units.cpp::unit_rotate_zoom_level uses binoculars for ordinary items
  // without scopes, unless flag 16 inhibits them or the director is in 3P.
  if(!levels && !(data.flags & 65536) && !frame(sim).cam[7]) {
    const binocular=step(BTN.ZOOM);
    assert.equal(binocular.zoom_level,0,id+" opens binoculars");
    assert.equal(binocular.zoom_mag,definitions.player_look.constants.player_zoom_magnification_min,id);
    step();
  }
  assert.equal(step(BTN.ZOOM).zoom_level,-1,id+" exits zoom");
}
const charge=atlas.groups.spartan_laser.find(r=>r.role==="charge").animation;
for (const amount of [0,0.25,0.5,0.75,1]) {
  assert(Math.abs(chudValue(charge.tracks.rotation,amount,charge.ms,0) + Math.PI*amount)<1e-5);
}
console.log("Weapon and zoom HUD states passed",sims.length);

// Move an animated torso into and out of view without advancing a simulation
// tick. Simulate the same column-major hierarchy used by evaluateUnit.
const posed=await loadSim("guardian",1,0,117);
const view=new SightMarkers(definitions.biped.targets);
const live=hud(posed), cam=Array.from(frame(posed).cam);
const root=new Float32Array(16), nodes=new Float32Array(21*16);
const dist=0.9;
const cy=Math.cos(cam[3]),sy=Math.sin(cam[3]);
root.set([-cy,-sy,0,0, sy,-cy,0,0, 0,0,1,0,cam[0]+cy*dist,cam[1]+sy*dist,cam[2]-0.5,1]);
for (const t of view.targets) for (const {node,offset,bind} of t.points) {
  nodes.set([1,0,0,0,0,1,0,0,0,0,1,0,bind[0]-offset[0],bind[1]-offset[1],bind[2]-offset[2],1],16*node);
}
view.begin(2,cam,cam[3],0);
const before=frame(posed).h[14];
view.capture(1,root,nodes);
view.apply(posed,live);
assert(live.red_reticle,"animated marker in view");
root[14]+=2;
view.capture(1,root,nodes);
view.apply(posed,live);
assert(!live.red_reticle,"marker out of view");
assert.equal(before,frame(posed).h[14],"presentation must not step gameplay");
console.log("Animated markers and WebAssembly sight buffer passed");

await inBrowser(async({load,cdp})=>{
  await load("?map=guardian&bots=1");
  const result=await cdp.evaluate("(async samples => {"+browserCheck.toString()+";return await browserCheck(samples)})("+JSON.stringify(sims)+")");
  console.log("Chrome reticle coverage",result.draws,"masks",result.masks);
  assert.deepEqual(result.errors,[]);
});

async function browserCheck(samples){
  const {HudOverlay}=await import("/src/hud.js");
  const canvas=document.createElement("canvas");
  const overlay=new HudOverlay(canvas), ctx=canvas.getContext("2d",{willReadFrequently:true});
  const meta=await (await fetch("/assets/reticles.json")).json();
  overlay.loadReticles(meta,await createImageBitmap(await (await fetch("/assets/reticles.png")).blob()));
  overlay._zoomMs=300;
  const errors=[];
  let draws=0, masks=0;
  for(const [w,h] of [[1280,720],[960,720],[1680,720],[640,360]]){
    canvas.width=w;canvas.height=h;
    const half=Math.floor(h/6);
    const center=()=>ctx.getImageData(w/2-half,h/2-half,2*half,2*half).data;
    const visible=()=>{
      const pixels=center();
      let count=0,r=0,g=0,b=0;
      for(let i=3;i<pixels.length;i+=4) {
        if(pixels[i]<24)continue;
        ++count;
        r+=pixels[i-3];g+=pixels[i-2];b+=pixels[i-1];
      }
      return [count,r,g,b];
    };
    for (const {id,z,charge} of samples){
      const data={weapon:{id,charge},player:{weapon_id:id,zoom_level:z},zoom_level:z};
      if(z>=0){
        ++masks;
        ctx.clearRect(0,0,w,h);
        overlay._drawScope(ctx,w,h,z,id);
        const pixel=(x,y)=>ctx.getImageData(x,y,1,1).data[3];
        if(Math.min(pixel(1,1),pixel(w-2,1),pixel(w-2,h-2),pixel(1,h-2))<90 || pixel(w/2,h/2)>=230)
          errors.push([w,id,z,"scope edges or center",pixel(1,1),pixel(w/2,h/2)]);
      }
      for (const tint of [0,1,2]) {
        ++draws;
        ctx.clearRect(0,0,w,h);
        overlay._drawReticle(ctx,w,h,{...data,red_reticle:tint===1,friendly_reticle:tint===2},0);
        const [count,r,g,b]=visible();
        if(count<5 || !(tint===0 ? b>g&&b>r : tint===1 ? r>b&&r>g : g>b&&g>r))
          errors.push([w,id,z,"reticle tint",tint,count,r,g,b]);
      }
    }
    const draw=state=>{
      ctx.clearRect(0,0,w,h);
      overlay._drawReticle(ctx,w,h,state,0);
      return center();
    };
    const a=draw({weapon:{id:"plasma_pistol",charge:1},red_reticle:true});
    const b=draw({weapon:{id:"plasma_pistol",charge:1},red_reticle:true,plasma_lock:true});
    if(!a.some((x,i)=>x!==b[i]))errors.push([w,"charged lock unchanged"]);
    const laser=[0,0.5,1].map(charge=>draw({weapon:{id:"spartan_laser",charge}}));
    if(laser.slice(1).some(c=>!c.some((x,i)=>x!==laser[0][i])))errors.push([w,"charge triangle unchanged"]);
  }
  return {draws,masks,errors:errors.slice(0,12)};
}
