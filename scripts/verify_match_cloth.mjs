// Exercise the processed widget through h3_sim, then use exactly the normal
// renderer by moving a copy of the observer, without touching the game state.
import assert from "node:assert/strict";
import {inflateSync} from "node:zlib";
import {mkdirSync,writeFileSync} from "node:fs";
import {loadSim,bytes,hud} from "./wasm_test.mjs";
import {ClothWidgets,decodeCloth} from "../web/src/match_cloth.js";
import {inBrowser,observeApp} from "./browser_session.mjs";

const pack=decodeCloth(inflateSync(bytes("flag_cloth.bin")));
const widget=new ClothWidgets(pack);
const sim=await loadSim("guardian",3,10);
for(let i=0;i<10;i++)sim.sim_step(1/30);
const game=hud(sim).objectives.state;
const flags=game.items;
assert.equal(flags.length,2);
assert(flags.every(f=>f.state===1 && f.handle>0));
assert.equal(pack.indices.length,294);
const run=()=>{
  widget.reset(sim,3421);
  let maxFree=0, maxPin=0, last;
  for(let t=1;t<=270;t++) {
    widget.begin(game);
    for(const it of flags) {
      if(t===1 || t>200) {
        it.state=1;
        widget.pickup(-it.handle,null);
      } else {
        const m=widget.attached(game.zones.find(z=>z.id===it.home));
        // Held, thrown, motion above cloth.cpp's speed cutoff, then at rest.
        m[12]+=Math.min(t,120)/30;
        if(t<=120) {
          it.state=2; it.carrier=it.id;
          it.velocity=[1,0,0];
          widget.carrier(it.carrier,m);
        } else {
          it.state=3;
          widget.pickup(it.handle,m,t<=130?[2,0,0]:[0,0,0]);
        }
      }
    }
    const eye=flags[0].pos;
    const v=widget.frame(t,eye,.01).slice();
    assert.equal(widget.mask,3);
    for(let frame=1;frame<4;frame++) assert.deepEqual(widget.frame(t,eye,.01),v,"same tick at 120 Hz");
    for(let f=0;f<2;f++) {
      const points=new Float32Array(sim.memory.buffer,widget.ptr+f*72+24,12);
      for(const [marker,index] of [[0,0],[1,56],[2,24],[3,63]])for(let k=0;k<3;k++)
        maxPin=Math.max(maxPin,Math.abs(points[3*marker+k]-v[(f*64+index)*8+k]));
      for(let j=0;j<64;j++){
        const off=(f*64+j)*8;
        assert(Number.isFinite(v[off]+v[off+1]+v[off+2]));
        assert(Math.abs(Math.hypot(v[off+3],v[off+4],v[off+5])-1)<1e-5);
        if(last && t>215)maxFree=Math.max(maxFree,Math.abs(last[off+1]-v[off+1]));
      }
    }
    last=v;
  }
  assert.equal(maxPin,0);
  assert(maxFree>0.00001);
  widget.begin(null);
  widget.frame(271,flags[0].pos,1);
  return last;
};
assert.deepEqual(run(),run());
// cloth.cpp::cloth_is_update_due. A resting flag on slot zero is stepped
// every 1/2/4/8 ticks according to camera distance with FOV applied.
for(const [distance,period] of [[9,1],[11,2],[16,4],[25,8]]) {
  widget.reset(sim,3421);
  widget.begin(game);
  widget.pickup(-flags[0].handle,null);
  const eye=Array.from(widget.poses[0].subarray(12,15));
  eye[2]+=distance;
  let prev=widget.frame(0,eye,1).slice();
  for(let t=1;t<=32;t++){
    const g=widget.frame(t,eye,1);
    if(t%period===0)assert.notDeepEqual(g,prev); else assert.deepEqual(g,prev);
    prev=g.slice();
  }
}
// Territory capture changes team without recreating the widget.
const z={...game.zones[0],kind:20,owner:0}, territory={engine:8,zones:[z]};
widget.begin(territory);
assert.equal(widget.teams[0],0);
z.owner=1;
widget.begin(territory);
assert.equal(widget.teams[0],1);
const ptr=sim.sim_cloth_tag_ptr();
new DataView(sim.memory.buffer).setUint16(ptr+1428,65535,true);
assert.equal(sim.sim_cloth_reset(0),0);
assert.equal(sim.sim_cloth_frame(1,1,0,0,0,1),0);
console.log("PASS both flags, motion, all four attachments, 30/120 Hz equality and tag rejection");

function capture(app) {
  const {renderer,wasm,glCanvas,lastHud}=app;
  const cloth=renderer.flagCloth;
  const ptr=wasm.sim_render_ptr(),size=new Uint32Array(wasm.memory.buffer,ptr,20)[13];
  const copy=wasm.memory.buffer.slice(ptr,ptr+size*4), h=new Uint32Array(copy,0,20);
  const cam=new Float32Array(copy,4*h[2],h[4]-h[2]);
  for (const i of [3,7,9,11,18])h[i]=0;
  const canvas=document.createElement("canvas");
  canvas.width=glCanvas.width;canvas.height=glCanvas.height;
  const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
  const render=()=>{
    renderer.renderFrame(copy,0,1,null,null,lastHud);
    ctx.drawImage(glCanvas,0,0);
    return ctx.getImageData(0,0,canvas.width,canvas.height).data;
  };
  cam[7]=1;cam[32]=cam[33]=0;cam[16]=cam[17]=-1;
  const draw=cloth.draw;
  render();
  const positions=[],teams=[];
  for(let i=0;i<8;i++)if(cloth.mask & (1<<i)) {
    const m=cloth.poses[i];
    const yaw=Math.atan2(m[5],m[4]);
    let best={max:0};
    for (const q of [yaw,yaw+Math.PI]) {
      cam.set([m[12]-Math.cos(q)*1.48-.1*m[0],m[13]-Math.sin(q)*1.48-.1*m[1],m[14]+.29,q,-.055]);
      cloth.draw=()=>{};
      const off=render();
      cloth.draw=draw;
      const on=render();
      let delta=0,r=0,b=0;
      for(let j=0;j<on.length;j+=4)if(Math.abs(off[j]-on[j])+Math.abs(off[j+1]-on[j+1])+Math.abs(off[j+2]-on[j+2])>=6){
        delta++;r+=on[j];b+=on[j+2];
      }
      if(delta>best.max)best={max:delta,r,b,image:canvas.toDataURL("image/webp",.94)};
    }
    positions.push(best);
    teams.push(cloth.teams[i]);
  }
  return {positions,teams,error:renderer.gl.getError(),map:lastHud.objectives.state.engine};
}

if(!process.argv.includes("--offline")) await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:960,height:540,deviceScaleFactor:1,mobile:false});
  mkdirSync("work/presentation",{recursive:true});
  for(const mode of [10,14]){
    await load("?map=guardian&mode="+mode+"&bots=1");
    assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch("+mode+",1)"));
    await until(s=>s.hud?.tick>15,"flag");
    const {positions,teams,error,map}=await cdp.evaluate("("+capture.toString()+")(testApp)");
    assert.equal(error,0);
    assert.equal(map,mode===10?1:8);
    if(mode===10)assert.deepEqual(teams,[0,1]);
    assert(positions.length>=2);
    for(let i=0;i<positions.length;i++) {
      const {max,r,b,image}=positions[i];
      if(image)writeFileSync("work/presentation/flag-"+mode+"-"+i+".webp",Buffer.from(image.split(",")[1],"base64"));
      console.log("Flag",mode,i,teams[i],max,"lit pixels",Math.round(r/max),Math.round(b/max));
      assert(max>1000);
      if(teams[i]===0)assert(r>b);
      if(teams[i]===1)assert(b>r);
    }
  }
});
