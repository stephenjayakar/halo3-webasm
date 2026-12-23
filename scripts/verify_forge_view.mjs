import assert from "node:assert/strict";
import {inBrowser} from "./browser_session.mjs";
import {keyDown,keyUp,tapKey,mouseDown,mouseUp,sleep} from "./verify_browser.mjs";

await inBrowser(async({cdp,load,state,until,capture})=>{
  const tap=code=>tapKey(cdp,code,50);
  const click=async(selector)=>{
    const pt=await cdp.evaluate(`(()=>{
      const b=document.querySelector(${JSON.stringify(selector)});
      if(!b || b.disabled) return null;
      b.scrollIntoView({block:"nearest"});
      const r=b.getBoundingClientRect();
      return r.width && r.height && [r.left+r.width/2,r.top+r.height/2];
    })()`);
    assert(Array.isArray(pt),"missing or disabled "+selector);
    await mouseDown(cdp,"left",...pt);await mouseUp(cdp,"left",...pt);
    await sleep(100);
  };
  for(const map of ["guardian","valhalla"]){
    const url="?map="+map+"&mode=forge&bots=0";
    await load(url);
    // Only clear the draft key in the isolated, muted test profile.
    await cdp.evaluate("localStorage.removeItem("+JSON.stringify("h3web.forge.v1."+map+".draft")+")");
    await click("#play-btn");
    const initial=await until(s=>s.forge?.editing && !s.paused,"monitor");
    const count=initial.forge.count;
    await capture(map+"-forge");
    await cdp.evaluate(`(()=>{
      const screen=document.getElementById("forge-screen");
      window.fadeSamples=[];
      const observer=new MutationObserver(()=>{
        window.fadeSamples.push(Number(screen.style.getPropertyValue("--entry-alpha")));
        if(screen.dataset.transition==="ready")observer.disconnect();
      });
      observer.observe(screen,{attributes:true,attributeFilter:["style","data-transition"]});
    })()`);
    await tap("KeyB");
    await until(s=>s.forge?.menu,"open menu");
    const fade=await cdp.evaluate(`new Promise(resolve=>{
      const began=performance.now();
      function read(){
        if(document.getElementById("forge-screen").dataset.transition==="ready" || performance.now()-began>1800) {
          resolve({samples:window.fadeSamples,reduced:matchMedia("(prefers-reduced-motion: reduce)").matches});
        } else requestAnimationFrame(read);
      }
      read();
    })`);
    assert.equal(fade.samples.at(-1),1,"editor must finish fading in");
    if(!fade.reduced) {
      assert.ok(fade.samples[0]<.05 && fade.samples.some(v=>v>0 && v<1),"editor fade sequence "+JSON.stringify(fade.samples));
    }
    assert.equal(await cdp.evaluate("document.querySelectorAll('#forge-list button').length"),28);
    const skinCheck=await cdp.evaluate(`(()=>{
      const canvas=document.getElementById("forge-skin");
      const list=document.getElementById("forge-list");
      const first=list.querySelector("button");
      if(!canvas || !list || !first || !canvas.width || !canvas.height) return null;
      const ctx=canvas.getContext("2d");
      const cr=canvas.getBoundingClientRect();
      const lr=list.getBoundingClientRect();
      const fr=first.getBoundingClientRect();
      const sampleAlpha=(vx,vy)=>{
        const px=Math.min(canvas.width-1,Math.max(0,Math.round((vx-cr.left)/cr.width*canvas.width)));
        const py=Math.min(canvas.height-1,Math.max(0,Math.round((vy-cr.top)/cr.height*canvas.height)));
        return ctx.getImageData(px,py,1,1).data[3];
      };
      return {
        outsideAlpha: sampleAlpha(cr.left+8,cr.top+8),
        windowAlpha: sampleAlpha(lr.left+lr.width*0.5,lr.top+lr.height*0.5),
        rightOfCenter: lr.left > window.innerWidth*0.5,
        visibleRows: lr.height / fr.height,
        title: document.getElementById("forge-title").textContent,
        cols: [
          document.getElementById("forge-col-number").textContent,
          document.getElementById("forge-col-object").textContent,
          document.getElementById("forge-col-cost").textContent,
        ],
        hasNext: list.dataset.hasNext,
      };
    })()`);
    assert(skinCheck,"missing forge skin canvas or list");
    assert.equal(skinCheck.outsideAlpha,0,"forge skin canvas should be transparent outside window");
    assert(skinCheck.windowAlpha>0,"forge skin window should be drawn on canvas");
    assert(skinCheck.rightOfCenter,"forge menu should sit right of center on desktop");
    assert(Math.abs(skinCheck.visibleRows-9)<0.15,"expected 9 visible rows, got "+skinCheck.visibleRows);
    assert(skinCheck.title.includes("WEAPONS"),"expected WEAPONS title, got "+skinCheck.title);
    assert.deepEqual(skinCheck.cols,["#","OBJECT","COST"]);
    assert.equal(skinCheck.hasNext,"true");
    await cdp.evaluate(`(()=>{
      const b=document.querySelector('#forge-list [data-entry="golf_club"]');
      b.scrollIntoView({block:"nearest"});
      b.focus({preventScroll:true});
    })()`);
    await sleep(80);
    const scrollCheck=await cdp.evaluate(`(()=>{
      const canvas=document.getElementById("forge-skin");
      const ctx=canvas.getContext("2d");
      const cr=canvas.getBoundingClientRect();
      const list=document.getElementById("forge-list");
      const lr=list.getBoundingClientRect();
      const b=list.querySelector('[data-entry="golf_club"]');
      const br=b.getBoundingClientRect();
      const prevEl=document.getElementById("forge-prev-arrow");
      const prev=prevEl.getBoundingClientRect();
      const avgRowR=(vy)=>{
        const x0=Math.min(canvas.width-1,Math.max(0,Math.round((lr.left+lr.width*0.2-cr.left)/cr.width*canvas.width)));
        const x1=Math.min(canvas.width-1,Math.max(x0+1,Math.round((lr.left+lr.width*0.8-cr.left)/cr.width*canvas.width)));
        const py=Math.min(canvas.height-1,Math.max(0,Math.round((vy-cr.top)/cr.height*canvas.height)));
        const data=ctx.getImageData(x0,py,x1-x0,1).data;
        let sum=0;
        for(let i=0;i<data.length;i+=4) sum+=data[i];
        return sum/(data.length/4);
      };
      const slotFloat=(br.top-lr.top)/br.height;
      const slotIdx=Math.round(slotFloat);
      const otherSlot=slotIdx===0?1:0;
      return {
        scrollTop: list.scrollTop,
        inBounds: br.top>=lr.top-1 && br.bottom<=lr.bottom+1,
        leftDiff: Math.abs(br.left-lr.left),
        widthDiff: Math.abs(br.width-lr.width),
        slotFloat,
        focusedSlot: Number(list.dataset.focusedSlot),
        isCurrent: b.classList.contains("current"),
        hasPrev: list.dataset.hasPrev,
        prevVisible: !prevEl.classList.contains("hidden") && prev.width>0 && prev.height>0,
        focusedR: avgRowR(br.top+br.height*0.5),
        unfocusedR: avgRowR(lr.top+(otherSlot+0.5)*br.height),
      };
    })()`);
    assert(scrollCheck.scrollTop>0,"expected list to scroll for golf_club");
    assert(scrollCheck.inBounds,"scrolled item should be visible within list bounds");
    assert(scrollCheck.leftDiff<=2 && scrollCheck.widthDiff<=2,"scrolled item should align horizontally with list");
    assert(Math.abs(scrollCheck.slotFloat-Math.round(scrollCheck.slotFloat))<0.08,"scrolled item should align to row slot");
    assert.equal(scrollCheck.focusedSlot,Math.round(scrollCheck.slotFloat));
    assert(scrollCheck.isCurrent,"focused scrolled item should be marked current");
    assert.equal(scrollCheck.hasPrev,"true");
    assert(scrollCheck.prevVisible,"prev arrow control should be visible after scrolling");
    assert(scrollCheck.focusedR>scrollCheck.unfocusedR+10,"focused slot should draw amber highlight bar on skin canvas");
    await tap("ArrowUp");
    await sleep(60);
    const afterUp=await cdp.evaluate(`document.activeElement?.dataset?.entry || null`);
    assert(afterUp && afterUp!=="golf_club","ArrowUp should navigate to previous enabled weapon");
    await tap("ArrowRight");
    await sleep(60);
    assert.equal(await cdp.evaluate("document.querySelectorAll('#forge-list button').length"),23);
    assert(await cdp.evaluate("document.getElementById('forge-title').textContent.includes('VEHICLES')"));
    await tap("ArrowLeft");
    await sleep(60);
    assert.equal(await cdp.evaluate("document.querySelectorAll('#forge-list button').length"),28);
    await click('[data-category="vehicle"]');
    assert.equal(await cdp.evaluate("document.querySelectorAll('#forge-list button').length"),23);
    await capture(map+"-forge-menu");
    await click('[data-entry="mongoose"]');
    const held=await until(s=>s.forge.holding && !s.paused,"hold Mongoose");
    assert.equal(held.forge.selected.entry,initial.forge.palette.findIndex(q=>q.id==="mongoose"));
    await sleep(1300);
    await capture(map+"-forge-held");
    await keyDown(cdp,"KeyF");await sleep(118);await keyUp(cdp,"KeyF");
    await tap("KeyE");
    const dropped=await until(s=>!s.forge.holding&&s.forge.count===count+1,"place Mongoose");
    assert.equal(dropped.render.vehicles,initial.render.vehicles+1);
    assert.equal(dropped.forge.selected?.entry,held.forge.selected.entry,"dropped object still under cursor");
    await tap("KeyP");
    await until(s=>s.forge.menu,"object properties");
    const delay=map==="guardian"?17:0;
    const defaultDelay=dropped.forge.selected.respawn;
    const savedDelay=()=>cdp.evaluate('JSON.parse(localStorage.getItem("h3web.forge.v1.'+map+'.draft")).objects.at(-1).respawn');
    assert.equal(await cdp.evaluate('document.activeElement.id'),"forge-respawn");
    await cdp.evaluate('document.getElementById("forge-respawn").select()');
    await cdp.send("Input.insertText",{text:String(delay)});
    await click("#forge-properties button");
    assert.equal(await savedDelay(),delay);
    assert.equal(await cdp.evaluate('document.querySelector("#forge-delay-unit").textContent'),delay?"seconds":"Never");
    await capture(map+"-properties");
    await click('#forge-undo');
    assert.equal(await savedDelay(),defaultDelay);
    await click('#forge-redo');
    assert.equal(await savedDelay(),delay);
    await click('#forge-save button');
    await click('#forge-clear');
    await until(s=>s.forge.count===0,"clear palette items");
    await click('#forge-undo');
    await until(s=>s.forge.count===count+1,"undo");
    await click('#forge-redo');
    await until(s=>s.forge.count===0,"redo");
    await click('#forge-saves button');
    await until(s=>s.forge.count===count+1 && !s.forge.menu,"load");
    assert.equal(await savedDelay(),delay);
    await tap("KeyT");
    const play=await until(s=>!s.forge.editing && s.hud?.tick>5,"playtest");
    assert.equal(play.render.vehicles,initial.render.vehicles+1);
    await capture(map+"-forge-play");
    await tap("KeyT");
    await until(s=>s.forge.editing && s.forge.count===count+1,"edit again");
    await tap("KeyB");
    await click('[data-category="weapon"]');
    await click('[data-entry="battle_rifle"]');
    await until(s=>s.forge.holding && s.forge.valid,"grab BR");
    await tap("KeyE");
    await until(s=>s.forge.count===count+2,"drop BR");
    await load(url);
    await click("#play-btn");
    const draft=await until(s=>s.forge?.editing && s.forge.count===count+2,"restore after tab reload");
    assert.equal(draft.forge.spent,dropped.forge.spent+2);
    assert.equal(await cdp.evaluate('JSON.parse(localStorage.getItem("h3web.forge.v1.'+map+'.draft")).objects.at(-2).respawn'),delay);
    console.log("Forge browser OK",map,draft.forge.count,"placements");
  }
});
