import assert from "node:assert/strict";
import { inBrowser } from "./browser_session.mjs";
import { mouseDown, mouseUp, sleep, tapKey } from "./verify_browser.mjs";

await inBrowser(async({cdp,load,state,until,capture})=>{
  const evaluate=source=>cdp.evaluate(source);
  const tap=async id=>{
    const [x,y]=await evaluate(`(()=>{const r=document.querySelector("${id}").getBoundingClientRect();
      return [r.x+r.width/2,r.y+r.height/2]})()`);
    await mouseDown(cdp,"left",x,y);
    await mouseUp(cdp,"left",x,y);
    await sleep(80);
  };
  const select=(id,value)=>evaluate(`(()=>{
    const el=document.getElementById("${id}");
    el.value=${JSON.stringify(String(value))};
    el.dispatchEvent(new Event("change",{bubbles:true}));
    return el.value;
  })()`);
  const roster=()=>evaluate(`Array.from(document.querySelectorAll("#lobby-roster li:not([hidden])"),li=>li.textContent)`);
  const metrics=async(width,height)=>{
    await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    await sleep(100);
    const rects=await evaluate(`[...document.querySelectorAll("#lobby-screen button,#lobby-screen select,#lobby-map,#lobby-title")]
      .filter(el=>el.getClientRects().length)
      .map(el=>{const r=el.getBoundingClientRect();return [el.id,r.x,r.y,r.right,r.bottom,el.scrollWidth<=el.clientWidth+1]})`);
    assert(rects.length>=8);
    for(const [id,x,y,r,b,fit] of rects){
      assert(x>=-1 && y>=-1 && r<=width+1 && b<=height+1 && r>x && b>y,[id,x,y,r,b]);
      assert(fit,id+" text overflow "+width);
    }
  };
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`
    document.addEventListener("DOMContentLoaded",()=>{
      const screen=document.getElementById("lobby-screen");
      const button=document.getElementById("play-btn");
      const list=window.lobbyAnimation=[];
      new MutationObserver(()=>{
        if(screen.dataset.transition) list.push({left:parseFloat(button.style.left),
          alpha:parseFloat(document.querySelector("#lobby-roster li")?.style.opacity)});
      }).observe(button,{attributes:true,attributeFilter:["style"]});
    },{once:true});
  `});
  await load("?bots=5");
  const fonts=await evaluate(`(async()=>{
    await document.fonts.ready;
    const ctx=document.createElement("canvas").getContext("2d");
    const info=await (await fetch("/assets/fonts.json")).json();
    return ["body","title"].map(name=>{
      const face=info.faces[name], size=face.ascent+face.descent;
      const family=name==="title"?"Local Title":"Local Body";
      const text="CUSTOM GAMES LOBBY";
      ctx.font=size+'px "'+family+'"';
      const exact=Array.from(text).reduce((w,c)=>w+face.glyphs[c][6],0);
      return [family,[...document.fonts].some(f=>f.family.includes(family)&&f.status==="loaded"),ctx.measureText(text).width,exact];
    });
  })()`);
  for(const [name,loaded,width,authored] of fonts) {
    assert.ok(loaded,name+" failed to load");
    assert.ok(Math.abs(width-authored)<.1,[name,width,authored]);
  }
  const motion=await evaluate("window.lobbyAnimation");
  if(!await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches')) {
    assert.ok(motion.at(-1).left-motion[0].left>530,JSON.stringify([motion[0],motion.at(-1)]));
    assert.ok(motion.some(v=>v.alpha>0&&v.alpha<1));
  }
  const names=(await state()).roster;
  assert.equal(names.length,8);
  assert.deepEqual(await roster(),names.slice(0,6));
  await capture("guardian-lobby");
  await tap("#settings-btn");
  assert(await evaluate("document.getElementById('settings').open"));
  const old=await evaluate("localStorage.getItem('h3.controls.1')");
  await select("vol-slider",30);
  await select("sens-slider",6);
  const originalCenter=await evaluate("document.getElementById('centered-crosshair').checked");
  await tap("#centered-crosshair");
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('h3.controls.1')).centeredCrosshair"),!originalCenter);
  await tap("#settings-done");
  await tap("#armor-btn");
  assert(await evaluate('document.getElementById("armor-overlay").getClientRects().length'));
  await tap("#armor-done");
  await select("mode-select",1);
  for(let n=0;n<=7;n++){
    await select("bot-select",n);
    assert.deepEqual(await roster(),names.slice(0,n+1));
  }
  for(const [w,h] of [[3440,1440],[1024,768],[412,915],[1280,720]])await metrics(w,h);
  await tap("#switch-lobby");
  assert.equal(await evaluate('document.getElementById("play-btn").textContent'),"START FORGE");
  assert(await evaluate('document.getElementById("mode-row").hidden'));
  await capture("guardian-forge-lobby");
  await tap("#switch-lobby");
  assert.equal(await evaluate('document.getElementById("mode-select").value'),"1");
  await select("bot-select",2);
  await tap("#play-btn");
  const game=await until(v=>!v.inLobby&&v.hud?.tick>8,"team match");
  assert.deepEqual(game.hud.scoreboard.map(row=>row.name).sort(),names.slice(0,3).sort());
  assert.equal(new Set(game.hud.scoreboard.map(row=>row.team)).size,2);
  await tapKey(cdp,"Escape");
  await until(v=>v.paused,"pause");
  await tap("#lobby-btn");
  await until(v=>v.inLobby,"lobby after match");
  assert.deepEqual(await roster(),names.slice(0,3));
  await select("mode-select",5);
  await select("map-select","valhalla");
  await sleep(250);
  const deadline=Date.now()+25000;
  while(Date.now()<deadline && !await evaluate("window.__HALO3_DEBUG__?.getStats()?.map==='valhalla'"))await sleep(200);
  assert.equal((await state()).map,"valhalla");
  assert.equal(await evaluate("document.getElementById('centered-crosshair').checked"),!originalCenter);
  assert.deepEqual(await evaluate("['bot-select','mode-select','map-select','vol-slider','sens-slider'].map(id=>document.getElementById(id).value)"),
    ["2","5","valhalla","30","6"]);
  await evaluate(old===null?"localStorage.removeItem('h3.controls.1')":"localStorage.setItem('h3.controls.1',"+JSON.stringify(old)+")");
  await evaluate(`new Promise(resolve=>{function ready(){
    if(document.getElementById('lobby-screen').dataset.transition==='ready') resolve(true);
    else requestAnimationFrame(ready);
  } ready()})`);
  await capture("valhalla-lobby");
  await tap("#play-btn");
  await until(v=>v.forge?.editing,"start Forge");
  console.log("Lobby OK. Four aspect ratios, eight roster sizes, armor, team game, return, map transfer and Forge.");
});
