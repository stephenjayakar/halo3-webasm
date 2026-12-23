import {strict as assert} from "node:assert";
import {mkdirSync,writeFileSync} from "node:fs";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {BTN} from "../web/src/input.js";

// Run real 30 Hz shots and a deployment, recording the actual draw submission
// for both sides of the bubble with the same match state and camera.
function verify(app, buttons) {
  const {renderer:r,wasm:s,glCanvas}=app, hits=r.surfaceHits, ip=hits.particles;
  const pics={}, detail={events:{},shards:0}, dt=1/30;
  let t=app.renderTime, yaw=0, pitch=-.63;
  function tick(btn=0, w=-1, eq=-1) {
    s.sim_set_player_input(0,0,yaw,pitch,btn,0,w,eq);
    app.physics.step(dt,r._unitPoses);
    app.refreshMatchHud();
    t+=dt;
    hits.consume(app.lastHud.tick,t);
    const ptr=s.sim_render_ptr(), words=new Uint32Array(s.memory.buffer,ptr,20)[13];
    return s.memory.buffer.slice(ptr,ptr+words*4);
  }
  function shot(frame,name) {
    r.renderFrame(frame,0,t,app.lastHud.player);
    const target=document.createElement("canvas");
    target.width=glCanvas.width;target.height=glCanvas.height;
    target.getContext("2d",{alpha:false}).drawImage(glCanvas,0,0);
    pics[name]=target.toDataURL("image/webp",.94);
    return target.getContext("2d").getImageData(0,0,target.width,target.height);
  }
  const spawn=ip.spawn.bind(ip);
  ip.spawn=function(hit,...rest) {
    detail.events[hit.path]=(detail.events[hit.path]||0)+1;
    return spawn(hit,...rest);
  };
  for(let i=0;i<25;i++)tick();
  tick(0,15);
  for(let i=0;i<32;i++)tick();
  detail.weapon=app.lastHud.player.weapon_id;
  for(let i=0;i<90;i++) {
    const frame=tick(i<20?buttons.FIRE_PRIMARY:0);
    const stats=ip.buildGeometry({camPos:[0,0,0],timeSec:t});
    if(stats.modelTris) {
      detail.shards++;
      if(!pics.shards || i===25)shot(frame,"shards");
    }
  }
  tick(0,-1,app.lastHud.equipment_catalog.findIndex(e=>e.id==="bubbleshield"));
  tick(buttons.USE_EQUIPMENT);
  let frame;
  for(let i=0;i<76;i++)frame=tick();
  const h=new Uint32Array(frame,0,20), f=new Float32Array(frame), offset=h[10];
  if(h[9]) {
    detail.shield=[...f.subarray(offset,offset+10)];
    detail.model=r.models[f[offset+7]].plasmaRows.map(p=>p.name);
    // Look toward the player from beyond the surface. A reference draw omits
    // only the deployed equipment so the terrain and armor can be compared.
    const cam=f.subarray(h[2],h[4]);cam[7]=1; cam[32]=cam[33]=0;cam[16]=cam[17]=-1;
    const original=h[9];
    // A deterministic render fixture on Guardian's center platform avoids
    // clipping an arbitrary spawn wall and puts a Spartan inside the shell.
    const x=1.64,y=-10,z=18.2;
    f.set([x,y,z+.09],offset);
    f.set([x+.31,y,z,Math.PI,0],h[4]);
    const pp=r.postprocess;
    for(const [name,d] of [["outside",5],["near",2.1],["inside",0.85],["center",0],["half",.85],["direct",.85]]) {
      if(name==="half"){pp.renderScale="50";r.resize();}
      if(name==="direct"){pp.enabled=false;r.resize(true);}
      cam.set([x-d,y,z+.42,0,-0.04]);
      for(let i=0;i<3;i++)r.renderFrame(frame,0,t);
      const shield=shot(frame,name);
      h[9]=0;
      const base=shot(frame,name+"-base");
      let delta=0, n=0, flash=0, changed=0, fieldDelta=0, armorDiff=0, armorN=0;
      const {width:w,height:hgt}=base;
      for(let y=0;y<hgt;y++)for(let x=0;x<w;x++) {
        const i=4*(y*w+x);
        const diff=Math.abs(shield.data[i]-base.data[i]);
        if (Math.abs(x-w/2)<w/16 && Math.abs(y-hgt*.45)<hgt/10) {delta+=diff;n++;}
        if (diff>185) flash++;
        if(Math.abs(x-w*.51)<w*.012 && Math.abs(y-hgt*.42)<hgt*.05){armorDiff+=diff;armorN++;}
        if (x < w*.4 || x>w*.6) {
          if (diff>=3) changed++;
          fieldDelta+=diff;
        }
      }
      detail[name]={w,centerDelta:delta/n,flash,changed,fieldDelta:fieldDelta/(w*hgt*.8),armor:armorDiff/armorN};
      h[9]=original;
    }
  }
  detail.error=r.gl.getError();
  return {pics,detail};
}
await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:960,height:540,deviceScaleFactor:1,mobile:false});
  await load("?map=guardian&bots=0");
  assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)"));
  await until(s=>s.hud?.tick>6,"match with equipment",50000);
  const {pics,detail}=await cdp.evaluate("("+verify.toString()+")(testApp,"+JSON.stringify(BTN)+")");
  console.log(detail);
  mkdirSync("work/presentation",{recursive:true});
  for(const [k,v] of Object.entries(pics))writeFileSync("work/presentation/effects-"+k+".webp",Buffer.from(v.split(",")[1],"base64"));
  assert.equal(detail.error,0);
  assert.ok(detail.shards>0);
  assert.ok(detail.model.includes("bubbleshield_physical"));
  assert.ok(detail.outside.centerDelta > 1 && detail.outside.centerDelta < 32);
  assert.ok(detail.half.w<detail.inside.w);
  // Compare the visible shell and the armor in front of it separately.
  // Refraction changes pixels at high-contrast texture edges, not a white flash.
  for (const shot of [detail.inside,detail.half,detail.direct]) {
    assert.ok(shot.centerDelta < 9 && shot.armor < 3,"Spartan inside must stay clear");
    assert.ok(shot.fieldDelta > 2 && shot.fieldDelta < 60, "visible, translucent field");
    assert.ok(shot.changed > shot.w*shot.w*.05);
    assert.ok(shot.flash < shot.w*shot.w*.003);
  }
  assert.ok(detail.outside.flash < 100 && detail.near.centerDelta < 25);
  assert.ok(detail.center.fieldDelta>2 && detail.center.fieldDelta<55);

});
