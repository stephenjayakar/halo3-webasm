import assert from "node:assert/strict";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {sleep} from "./verify_browser.mjs";

// Read the actual framebuffer before compositing. A dynamic pixel program
// failure on ANGLE previously left valid bone matrices and a blank portrait.
function measure(gl) {
  const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
  const b=new Uint8Array(w*h*4);
  gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,b);
  const result={w,h,lost:gl.isContextLost(),err:gl.getError(),gold:0,model:0,columns:[]};
  for(let k=0;k<3;k++) {
    let r=0,g=0,blue=0,n=0,clipped=0;
    for(let y=Math.floor(h*.35);y<h*.7;y+=3)for(let x=Math.floor(w*(.14+.25*k));x<w*(.36+.25*k);x+=3){
      const i=4*(y*w+x);
      r+=b[i];g+=b[i+1];blue+=b[i+2];n++;
      if (Math.max(b[i],b[i+1],b[i+2])>249)clipped++;
    }
    result.columns.push([r/n,g/n,blue/n,clipped/n]);
  }
  for(let i=0;i<b.length;i+=20) {
    const r=b[i],g=b[i+1],blue=b[i+2];
    if(r>85 && r>g*1.2 && g>blue*1.3)result.gold++;
    if(Math.abs(r-b[0])+Math.abs(g-b[1])+Math.abs(blue-b[2])>40)result.model++;
  }
  return result;
}

function place() {
 const app=window.testApp,r=app.renderer,fn=r.renderFrame;
 const names=["powerup_red","powerup_blue","powerup_yellow"],ids=names.map(k=>r.modelNameToMesh.get(k));
 window.pickupBatches=ids.map(k=>{const m=r.models[k];return [m.opqCount,m.addCount,m.trnCount]});
 r.renderFrame=function(buf,ptr,t,player,...rest) {
   let h=new Uint32Array(buf,ptr,24),f=new Float32Array(buf,ptr,h[13]);if(h[5]<3)throw Error('Missing pickups');
   const copy=f.slice(), hdr=new Uint32Array(copy.buffer,0,24),cam=hdr[2], ang=copy[cam+3];
   copy[cam+4]=0;copy[cam+16]=-1;hdr[5]=window.hideOrb?0:3;
   for(let j=0;j<3;j++){let o=hdr[6]+j*15,l=0.58*(1-j);
     copy.set([copy[cam]+Math.cos(ang)*1.55-Math.sin(ang)*l,copy[cam+1]+Math.sin(ang)*1.55+Math.cos(ang)*l,copy[cam+2]+.06,0,0,0,ids[j],1,-1,0,-1000-j],o)
   }
   const stats=fn.call(r,copy.buffer,0,0.3,player,...rest);
   if(window.samplePower) {window.power=window.measure(r.gl);window.samplePower=false;}
   return stats;
 };
}

await inBrowser(async({cdp,load,until,capture})=>{
  await observeApp(cdp);
  await load("?map=guardian&bots=0");
  const run=q=>cdp.evaluate(q);
  await run("window.measure=("+measure.toString()+");document.getElementById('armor-btn').click();testApp.previewPromise.then(()=>true)");
  const portrait=()=>run(`(()=>{
    const a=testApp.appearance,r=a.renderer;
    a.draw(1/60);
    return {...window.measure(r.gl),yaw:a.lastPose.yawDeg,zoom:a.lastPose.zoom,loaded:!!testApp.wasm};
  })()`);
  function valid(frame) {
    assert(!frame.lost && frame.err===0,JSON.stringify(frame));
  }
  const near=await portrait();
  valid(near);
  assert(!near.loaded && near.model>2000 && near.gold>120,JSON.stringify(near));
  await capture("appearance-close");
  await run("document.getElementById('armor-zoom').click()");
  const full=await portrait();
  valid(full);
  assert(full.zoom>near.zoom && full.model<near.model && full.model>500 && full.gold>15);
  await run("testApp.appearance.preview.stepInput(35,0)");
  const angled=await portrait();
  valid(angled);assert(Math.abs(angled.yaw-35)<1e-3);
  await capture("appearance-full");
  const count=await run("document.querySelector('#armor-pieces select').options.length");
  for(let i=0;i<count;i++) {
    await run("(()=>{const s=document.querySelector('#armor-pieces select');s.selectedIndex="+i+";s.dispatchEvent(new Event('change'));})()");
    const alt=await portrait();
    valid(alt);assert(alt.model>500);
  }
  await run("document.getElementById('armor-done').click()");
  await run("window.__HALO3_DEBUG__.startMatch(0,0)");
  await until(s=>s.hud?.tick>5,"start after armor preview");
  await run("("+place.toString()+")()");
  const batches=await run("pickupBatches");
  for(const [solid,add,alpha] of batches)assert(solid>0&&add>0&&alpha===0);
  async function sample(hidden) {
    await run("window.hideOrb="+hidden+";window.samplePower=true");
    for(let i=0;i<75;i++) {
      if(!await run("window.samplePower")) {
        const m=await run("window.power");
        valid(m);
        return m.columns;
      }
      await sleep(40);
    }
    assert.fail("no powerup frame");
  }
  const bg=await sample(true), fields=await sample(false);
  await capture("powerup-fields");
  for (const [i,c] of [0,2,1].entries()){
    const delta=fields[i].map((v,k)=>v-bg[i][k]);
    assert(delta[c]>4 && delta[c]<120 && fields[i][3]<.09,JSON.stringify({i,delta,fields,bg}));
  }
  console.log("Verified WebGL preview, "+count+" helmets, original idle and camera, additive powerup fields",fields.map(row=>row.slice(0,3).map(Math.round)));
});
