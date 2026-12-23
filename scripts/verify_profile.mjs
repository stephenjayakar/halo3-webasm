import assert from "node:assert/strict";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {readStyle,palette} from "../web/src/profile.js";
import {json} from "./wasm_test.mjs";
import {sleep} from "./verify_browser.mjs";

const profile=json("armor.json").profile;
const colors=palette(profile);
assert.equal(colors.length,30);
assert.equal(profile.icons.length,80);
assert.equal(profile.backgrounds.length,48);
assert.ok(colors.flat().every(c=>Number.isFinite(c)&&c>=0&&c<=1));
const legacy=[3,18,12,9,19,24,15,0];
for(const [i,tag] of legacy.entries())assert.equal(profile.colors[readStyle(profile,{color:i}).colors[0]].index,tag);
const invalid=readStyle(profile,{colors:[-1,50,"",false,null,{}],icon:80,background:48});
assert.deepEqual(invalid.colors,profile.defaults);
assert.equal(invalid.icon,0);
assert.equal(invalid.background,0);

function checkModel() {
  const a=testApp.appearance;
  const gl=a.renderer.gl, get=id=>document.getElementById(id);
  const choose=(id,i)=>{
    get(id).selectedIndex=i;
    get(id).dispatchEvent(new Event("change"));
  };
  const chooseColor=(channel,name)=>{
    get("color-channels").children[channel].click();
    get("armor-colors").querySelector('[aria-label="'+name+'"]').click();
  };
  // Render at frozen animation time. Measure real model pixels and compare
  // to a repeated control draw to exclude cursor, text and background.
  function read() {
    a.draw(0);
    const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight,buf=new Uint8Array(w*h*4);
    gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,buf);
    return buf;
  }
  function diff(left,right) {
    let count=0;
    for(let i=0;i<left.length;i+=4)if(Math.max(Math.abs(left[i]-right[i]),
      Math.abs(left[i+1]-right[i+1]),Math.abs(left[i+2]-right[i+2]))>8)count++;
    return count;
  }
  get("armor-btn").click();
  get("armor-default").click();
  // The decal is on the player's right shoulder. Face that side toward the camera.
  a.preview.stepInput(95,100);
  get("custom-emblem").click();
  choose("emblem-icon",1);
  choose("emblem-background",1);
  get("custom-armor").click();
  const initial=read(),control=diff(initial,read()),changes=[];
  let prev=initial;
  for(const [channel,name] of ["Blue","Red","Gold","White","Cyan","Crimson"].entries()){
    if(channel===3)get("custom-emblem").click();
    chooseColor(channel%3,name);
    const next=read();
    changes.push(diff(prev,next));
    prev=next;
  }
  get("emblem-alternate").click();
  const alternate=diff(prev,read());
  get("emblem-alternate").click();
  choose("emblem-icon",10);
  choose("emblem-background",2);
  return {changes,control,alternate,glError:gl.getError(),style:a.style,
    emblem:get("profile-emblem").toDataURL().length};
}
function checkScoreboard() {
  const app=testApp,emblems=app.appearance.emblems;
  const canvas=document.createElement("canvas");
  canvas.width=1280;canvas.height=720;
  const ctx=canvas.getContext("2d"),seen=[];
  const draw=ctx.drawImage.bind(ctx);
  ctx.drawImage=(src,...args)=>{
    const idx=emblems.indexOf(src);
    if(idx>=0)seen.push(idx);
    draw(src,...args);
  };
  const scoreboard=[1,3,2,4].map((score,i)=>({
    player_index:i,score,kills:score,deaths:0,name:"P"+i,alive:i!==2,dead:i===2,team:-1
  }));
  app.hud.scoreboard.draw(ctx,1280,720,{scoreboard,mode:0},{emblems,ownColor:app.renderer.localColor});
  return seen;
}
await inBrowser(async({cdp,load,capture,until})=>{
  await observeApp(cdp);
  await load("?map=guardian&bots=5");
  const previous=await cdp.evaluate("localStorage.getItem('h3.appearance.1')");
  try {
    await cdp.evaluate("document.getElementById('armor-btn').click(); testApp.previewPromise.then(()=>true)");
    const r=await cdp.evaluate("("+checkModel.toString()+")()");
    console.log("Profile draw",r);
    await sleep(130);
    await capture("emblem-profile");
    assert.equal(r.glError,0);
    assert.equal(r.control,0);
    assert.ok(r.emblem>650);
    for(const [i,count] of r.changes.entries())assert.ok(count>0,"no pixel change at channel "+i);
    assert.ok(r.alternate>0);
    await cdp.evaluate("document.getElementById('armor-done').click()");
    await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,5)");
    await until(s=>s.hud?.tick>0,"scoreboard ready");
    const order=await cdp.evaluate("("+checkScoreboard.toString()+")()");
    assert.deepEqual(order,[3,1,0]);
    await load("?map=valhalla&bots=5");
    assert.deepEqual(await cdp.evaluate("testApp.appearance.style"),r.style);
    const badges=await cdp.evaluate("testApp.appearance.styles.slice(0,6).map(s=>Array.from(s.emblem))");
    await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,5)");
    await until(s=>s.hud?.tick>15,"appearance in match");
    assert.deepEqual(await cdp.evaluate("testApp.renderer.styles.map(s=>Array.from(s.emblem))"),badges);
    console.log("Profile storage, preview, match and sorted score rows passed");
  } finally {
    await cdp.evaluate("localStorage.setItem('h3.appearance.1',"+JSON.stringify(previous)+")");
  }
});
