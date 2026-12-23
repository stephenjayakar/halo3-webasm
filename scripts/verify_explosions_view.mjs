import assert from "node:assert/strict";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {BTN} from "../web/src/input.js";

const sb=JSON.parse(readFileSync("web/assets/sandbox_common.json","utf8"));
const distant=process.argv.includes("--distant");
const rocketIdx=Object.keys(sb.weapons).indexOf("rocket_launcher");
const projectile=(name,field="detonation_effect_ground")=>{
  const idx=sb.impact_materials.projectiles.find(p=>p.path.endsWith("\\"+name+".projectile"))[field];
  return sb.impact_materials.effects[idx];
};
const paths={
  rocket:projectile("rocket"),
  frag:projectile("frag_grenade"),
  spike:projectile("claymore_grenade"),
  flame:sb.impact_materials.effects.find(k=>k.endsWith("\\primary_loop") && k.includes("firebomb_grenade")),
  plasma:projectile("plasma_grenade"),
  ...Object.fromEntries(Object.entries(sb.burst_effects).map(([k,v])=>[k,v[0].replace(/\.effect$/,"")])),
};
function verify(app,fire,rocket,paths,distant) {
  const {renderer:r,wasm:s,glCanvas}=app;
  const hits=r.surfaceHits, ip=hits.particles;
  let following=0;
  let time=app.renderTime;
  const step=(btn=0,weapon=-1)=>{
    s.sim_set_player_input(0,0,0,distant?-.05:-.34,btn,0,weapon,-1);
    app.physics.step(1/30,r._unitPoses);
    app.refreshMatchHud();
    time+=1/30;
    hits.consume(app.lastHud.tick,time,s.sim_render_ptr(),glCanvas.width/glCanvas.height);
    following=hits.follow(time);
    const ptr=s.sim_render_ptr();
    return s.memory.buffer.slice(ptr, ptr+4*new Uint32Array(s.memory.buffer,ptr,20)[13]);
  };
  const pics={}, stats={}, live=[], trail=[];
  const canvas=document.createElement("canvas");
  canvas.width=glCanvas.width;canvas.height=glCanvas.height;
  const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
  const shot=(frame,name,t)=>{
    r.renderFrame(frame,0,t,app.lastHud.player);
    ctx.drawImage(glCanvas,0,0);
    if (name) pics[name]=canvas.toDataURL("image/webp",.95);
    return ctx.getImageData(0,0,canvas.width,canvas.height).data;
  };
  for(let n=0;n<15;n++)step();
  step(0,rocket);
  for(let n=0;n<25;n++)step();
  const baseline=step();
  // Replay the same reliable event against one fixed view on the open
  // Guardian platform for side-by-side comparison of the different tags.
  const h=new Uint32Array(baseline,0,20);
  h[3]=h[5]=h[7]=h[9]=h[11]=0;
  const cam=new Float32Array(baseline,h[2]*4,h[4]-h[2]);
  const pos=[1.64,-10,18.32];
  cam.set([pos[0]-5.5,pos[1],pos[2]+.75,0,-.065]);
  cam[7]=1; cam[32]=cam[33]=0; cam[16]=cam[17]=-1;
  const t0=time;
  for(let n=0;n<5;++n)shot(baseline,null,t0);
  const before=shot(baseline,"before",t0);
  for(const [name,path] of Object.entries(paths)) {
    hits.reset(); hits.count++;
    const spawned=ip.spawn(path,pos,[0,0,1],[0,0,-1],t0,553);
    let peak=0,maxDiff=0;
    for(let tick=0;tick<=42;tick++) {
      const t=t0+tick/30;
      peak=Math.max(peak,ip.update(t));
      if(![3,9,22,42].includes(tick))continue;
      const after=shot(baseline,name+"-"+tick,t);
      let diff=0;
      for(let i=0;i<after.length;i+=4) {
        if(Math.max(Math.abs(before[i]-after[i]),Math.abs(before[i+1]-after[i+1]),
          Math.abs(before[i+2]-after[i+2]))>15) diff++;
      }
      maxDiff=Math.max(maxDiff,diff);
    }
    stats[name]={spawned,peak,maxDiff};
  }
  hits.reset();
  const audio = [], old = [], play = hits.audio.spawn.bind(hits.audio);
  hits.audio.spawn=(hit,eye,yaw)=>{
    const emitted = hits.audio.resolve(hit).cues.map(c=>c.key);
    const played = play(hit,eye,yaw).map(c=>c.key);
    const distance = Math.hypot(...Array.from(hit.position,(x,i)=>x-eye[i]));
    audio.push({emitted,played,distance});
    return played;
  };
  const spawn=ip.spawn.bind(ip);
  ip.spawn=(hit,...rest)=>{
    const result=spawn(hit,...rest);
    live.push([hit.path, result, app.lastHud.tick]);
    return result;
  };
  let first=0, exhaustFrames=0;
  for(let i=0;i<80;++i) {
    const frame=step(i===0 ? fire : 0);
    old.push(...app.lastHud.audio_events.filter(e=>e.key==="rocket_explosion"));
    ip.update(time);
    if(!first && live.some(w=>w[0]===paths.rocket))first=i+1;
    if(!first) {
      const n=s.sim_impact_particles_render_count(), stride=s.sim_impact_particles_render_stride();
      const rows=new Float32Array(s.memory.buffer,s.sim_impact_particles_render_ptr(),stride*n);
      trail.push(following);
      for(let o=0;o<rows.length;o+=stride) {
        if(ip.particles[rows[o+17]].path.endsWith("\\projectile_exhaust")) {
          if(++exhaustFrames===(distant?10:1)) shot(frame,distant?"live-rocket-trail":"live-rocket-near",time);
          break;
        }
      }
    }
    if(first && i===first+1) shot(frame,distant?"live-far":"live",time);
    if(first && i===first+8) {
      shot(frame,distant?"live-far-late":"live-late",time);
      break;
    }
  }
  const gl=r.gl;
  return {pics,stats,live,audio,old,trail,exhaustFrames,compiledMixer:app.audio.soundSim===s,hdr:r.hdrScene,depth:!!r.postprocess.depthSample,errors:gl.getError()};
}

// Draw just the supplied Hammer ring on a striped surface, once in front
// of it and once behind. Do not allow any flash or smoke through the test.
function checkRing(app, path) {
  const {renderer:r,wasm:s} = app, {gl} = r, ip = r.surfaceHits.particles;
  const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight;
  const viewProj=new Float32Array([h/w,0,0,0, 0,1,0,0, 0,0,-1,-1, 0,0,-.2,0]);
  const args={viewProj,camPos:[0,0,0],depthProjection:[-1,-.2],fovY:Math.PI/2};
  const run=ip.buildGeometry, result=[];
  try {
    ip.buildGeometry=function(opts) {
      const counts=run.call(this,opts);
      for(const b of this.buckets) {
        b.vertexCount=0;
        if(!b.count || !ip.particles[b.verts[10]].distortion)b.count=0;
      }
      return counts;
    };
    for(const post of [null, ...(r.hdrScene ? [r.postprocess] : [])]) {
      const snap=()=>{
        if (post) {post.resolveColor();gl.bindFramebuffer(gl.READ_FRAMEBUFFER,post.resolved.fb);}
        const floating=post && post.range===1;
        const data=new (floating ? Float32Array : Uint8Array)(4*w*h);
        gl.readPixels(0,0,w,h,gl.RGBA,floating?gl.FLOAT:gl.UNSIGNED_BYTE,data);
        if (post) gl.bindFramebuffer(gl.READ_FRAMEBUFFER,post.fb);
        return data;
      };
      for(const depth of [1, .25]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER,post?.fb ?? null);
        gl.viewport(0,0,w,h);
        gl.depthMask(true);
        gl.clearColor(.125,0,0,1);
        gl.clearDepth(depth);
        gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.clearColor(.875,0,0,1);
        for(let x=0;x<w;x+=8) {
          gl.scissor(x,0,4,h);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        gl.disable(gl.SCISSOR_TEST);
        const before=snap();
        ip.reset();
        s.sim_impact_particles_set_view(0,0,0,1);
        ip.spawn(path,[0,0,-2],[0,0,1],[0,0,-1],1,553);
        ip.update(1+.05);
        ip.update(1+.1);
        const {distortionQuads}=ip.draw({...args,post});
        const after=snap();
        let changed=0, leaked=0, colored=0;
        for(let j=0;j<after.length;j+=4) {
          if(after[j+1] || after[j+2])colored++;
          if(Math.abs(before[j]-after[j]) <= (after instanceof Float32Array ? .01 : 2)) continue;
          ++changed;
          const d=Math.hypot((j/4)%w-w*.5, Math.floor(j/(4*w))-h*.5);
          if(d>h*.19 || d<h*.018) leaked++;
        }
        result.push({hdr:!!post, depth, distortionQuads, changed, leaked, colored, error:gl.getError()});
      }
    }
  } finally {
    gl.clearDepth(1);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    ip.buildGeometry=run;
    ip.reset();
  }
  return result;
}

await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:840,height:476,deviceScaleFactor:1,mobile:false});
  await load("?map=guardian&bots=0");
  assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)"));
  await until(s=>s.hud?.tick>6,"match start",50000);
  // Decode the original near and far sounds before replaying the input in
  // one JS turn. Web Audio's async fetches cannot finish during the loop.
  await cdp.evaluate('(async()=>{const e=testApp.audio;for(const k of ["rocket_detonation","imp_rocket_expl_lod_far"])for(const v of e.manifest.groups[k].variants)await e._loadFile(e.manifest.clips[v.key].file);return true})()');
  const {pics,...report}=await cdp.evaluate("("+verify.toString()+")(testApp,"+
    [BTN.FIRE_PRIMARY,rocketIdx,JSON.stringify(paths),distant].join(",")+")");
  mkdirSync("work/presentation",{recursive:true});
  for(const [k,v] of Object.entries(pics))writeFileSync("work/presentation/blast-"+k+".webp",Buffer.from(v.split(",")[1],"base64"));
  console.log(report);
  assert.equal(report.errors,0);
  const rings=await cdp.evaluate("("+checkRing.toString()+")(testApp,"+JSON.stringify(paths.gravity_hammer)+")");
  console.log({rings});
  for(const x of rings) {
    assert.equal(x.error,0);
    assert.equal(x.distortionQuads,1);
    assert.equal(x.leaked,0,"displacement outside ring");
    assert.equal(x.colored,0,"DXN was drawn as color");
    if(x.depth===1)assert.ok(x.changed>20,"no refraction");
    else assert.equal(x.changed,0,"distortion through world geometry");
  }
  if(report.hdr)assert.ok(report.depth,"world depth was not resolved for soft smoke");
  for(const [name,{spawned,peak,maxDiff}] of Object.entries(report.stats)) {
    assert.ok(spawned>0 && peak>0,name+" produced no particles");
    assert.ok(maxDiff>0,name+" made no visible difference");
  }
  assert.equal(report.live.filter(h=>h[0]===paths.rocket).length,1,"one explosion per actual shot");
  assert.ok(distant?pics["live-far"]:pics.live);
  assert.ok(report.trail.some(n=>n>0),"missing rocket attachment");
  // The point-blank shot hits the floor before a continuous exhaust can develop.
  if(distant) assert.ok(report.exhaustFrames>=10,"no sustained rocket exhaust in flight");
  assert.ok(report.compiledMixer);
  assert.deepEqual(report.old,[]);
  const requested=report.audio.flatMap(x=>x.emitted);
  assert.equal(requested.filter(k=>k==="rocket_detonation").length,1);
  assert.equal(requested.filter(k=>k==="imp_rocket_expl_lod_far").length,1);
  const heard=report.audio.flatMap(x=>x.played);
  assert.equal(heard.filter(k=>k==="rocket_detonation").length,1);
  assert.equal(heard.includes("imp_rocket_expl_lod_far"),distant,"rocket distance mix");
  assert.equal(report.audio.at(-1).distance>15,distant);
});
