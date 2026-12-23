import {strict as assert} from "node:assert";
import {mkdirSync,writeFileSync} from "node:fs";
import {inBrowser,observeApp} from "./browser_session.mjs";

function checkCamo(app) {
  const r=app.renderer,s=app.wasm,t=app.renderTime,gl=r.gl;
  const ptr=s.sim_render_ptr(),count=new Uint32Array(s.memory.buffer,ptr,20)[13];
  const frame=s.memory.buffer.slice(ptr,ptr+4*count);
  const h=new Uint32Array(frame,0,20),f=new Float32Array(frame),uo=h[4];
  const cam=f.subarray(h[2],h[4]), orig=cam.slice();
  const canvas=document.createElement("canvas");
  canvas.width=gl.drawingBufferWidth;canvas.height=gl.drawingBufferHeight;
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  const out={captures:[],pics:{},stats:{}};
  const draw=(alpha,name)=>{
    const before=r.activeCamo.captures;
    f[uo+13]=alpha;
    r.renderFrame(frame,0,t,app.lastHud.player);
    const err=gl.getError();
    if(err)throw Error("gl "+err+" "+name);
    out.captures.push([alpha,r.activeCamo.captures-before]);
    ctx.drawImage(app.glCanvas,0,0);
    if(name)out.pics[name]=canvas.toDataURL("image/webp",.97);
    return ctx.getImageData(0,0,canvas.width,canvas.height).data;
  };
  const delta=(a,b,mass)=>{
    let pixels=0,total=0,cyan=0;
    for(let i=0;i<a.length;i+=4) {
      if(mass&&mass[i/4]===0)continue;
      const diff=Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]);
      if(diff>12)pixels++;
      if((a[i+2]-b[i+2])-(a[i]-b[i])>50)cyan++;
      total+=diff;
    }
    return {pixels,total,cyan};
  };
  // Local first-person hands and gun share one resolved view too.
  draw(0); draw(1,"first_person"); draw(.5);
  cam.set(orig); cam[7]=1;cam[32]=cam[33]=0;cam[16]=cam[17]=-1;
  const x=1.64,y=-10,z=18.2;
  for(const [distance,label] of [[2,"near"],[5,"far"]]){
    f.set([x,y,z,Math.PI,0],uo);
    cam.set([x-distance,y,z+.42,0,-.02]);
    for(let j=0;j<3;j++)draw(0);
    f[uo]=x-100;
    const background=draw(0,label+"_background");
    f[uo]=x;
    const normal=draw(0,label+"_visible"),full=draw(1,label+"_cloaked"),partial=draw(.5,label+"_partial");
    const mask=new Uint8Array(background.length/4);
    for(let i=0;i<mask.length;i++){
      const j=i*4;
      mask[i]=Math.abs(background[j]-normal[j])+Math.abs(background[j+1]-normal[j+1])+Math.abs(background[j+2]-normal[j+2])>30;
    }
    const diff=a=>delta(a,background,mask);
    out.stats[label]={visible:diff(normal),partial:diff(partial),full:diff(full)};
  }
  // Check the default-framebuffer fallback independently of HDR support.
  const previous=r.postprocess.enabled;
  r.postprocess.enabled=false;
  const checks=["copyTexImage2D","copyTexSubImage2D","drawElements","drawArrays","blitFramebuffer"];
  const saved=checks.map(key=>gl[key]);
  for(const [i,k] of checks.entries())gl[k]=function(...args) {
    const x=gl.getError(); if(x)throw Error(k+" before "+x);
    const v=saved[i].apply(this,args);
    const e=gl.getError(); if(e)throw Error(k+" after "+e);
    return v;
  };
  draw(1);draw(.4);
  for(const [i,k] of checks.entries())gl[k]=saved[i];
  r.postprocess.enabled=previous;
  return out;
}

await inBrowser(async({cdp,load,until})=>{
  await observeApp(cdp);
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:960,height:540,deviceScaleFactor:1,mobile:false});
  await load("?map=guardian&bots=0");
  assert(await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)"));
  await until(s=>s.hud?.tick>6,"camo render fixture",50000);
  const {stats,captures,pics}=await cdp.evaluate("("+checkCamo.toString()+")(testApp)");
  mkdirSync("work/presentation",{recursive:true});
  for(const [k,v] of Object.entries(pics))
    writeFileSync("work/presentation/camo-"+k+".webp",Buffer.from(v.split(",")[1],"base64"));
  console.log(JSON.stringify(stats));
  for(const [a,n] of captures)assert.equal(n,Number(a>0),"one resolve per active frame");
  for(const [label,{visible,partial,full}] of Object.entries(stats)){
    assert(visible.pixels>100,label+" visible silhouette");
    assert(full.pixels>0,label+" background refracts");
    assert(full.total<partial.total&&partial.total<visible.total,label+" monotonic camouflage");
  }
  console.log("PASS first-person, 3P, partial and full camo, MSAA and direct view");
});
