// Regression for the first-person "Welcome!" screen. The browser may
// deny mouse capture after the loading screen and gamepads by policy.
import assert from "node:assert/strict";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {keyDown,keyUp,mouseDown,mouseUp,sleep} from "./verify_browser.mjs";

await inBrowser(async({cdp,load,until,capture,telemetry})=>{
  await observeApp(cdp);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`
    Object.defineProperty(navigator,"getGamepads",{value:()=>{throw new DOMException("Access denied","SecurityError")}});
    Element.prototype.requestPointerLock=async function(){
      throw new DOMException("Pointer lock disabled","NotAllowedError");
    };`});
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1744,height:1049,deviceScaleFactor:2,mobile:false});
  const click=async id=>{
    const [x,y]=await cdp.evaluate("(()=>{const r=document.getElementById('"+id+"').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()");
    assert(x>0 && y>0,"No hit area for "+id);
    await mouseDown(cdp,"left",x,y);
    await mouseUp(cdp,"left",x,y);
  };
  const report=()=>cdp.evaluate(`(()=>{
    const a=testApp,h=a.lastHud,w=a.wasm,p=w.sim_render_ptr(),r=new Uint32Array(w.memory.buffer,p,16);
    return {tick:h?.tick,mag:h?.player.mag,yaw:a.input.yaw,lock:a.input.pointerLocked,free:a.input.freeCursor,
      hint:!document.getElementById("capture-hint").hidden,cam:Array.from(new Float32Array(w.memory.buffer,p+r[2]*4,3)),gpu:a.renderer.gl.getError()};
  })()`);
  for (const online of [false,true]) {
    await load("?map=guardian&mode=1&scale=50&bots=7",process.env.H3_ROOM_ORIGIN);
    if (online) {
      await click("multiplayer-btn");
      await click("create-room");
      await until(s=>s.multiplayer?.leader,"create private room");
    }
    await click("play-btn");
    await until(s=>!s.inLobby && s.hud?.tick>4,"start",60000);
    const start=await report();
    assert(!start.lock && start.hint && !start.free,JSON.stringify(start));
    await capture(online?"start-room":"start-solo");
    await click("capture-hint");
    await until(s=>s.hud?.tick>start.tick+4,"control enabled");
    const active=await report();
    assert(!active.lock && !active.hint && active.free,JSON.stringify(active));
    assert.equal(active.mag,start.mag,"taking control fired the weapon");
    // Start directly above the prompt so the final horizontal delta is 120 px.
    for(let x=872;x<=992;x+=6){
      await cdp.send("Input.dispatchMouseEvent",{type:"mouseMoved",x,y:350,button:"none"});
      await sleep(10);
    }
    await keyDown(cdp,"KeyW");
    try { await until(s=>s.hud?.tick>=active.tick+24,"movement"); }
    finally {await keyUp(cdp,"KeyW");}
    const end=await report();
    assert(Math.abs(end.yaw-active.yaw)>.005,"camera did not turn "+JSON.stringify({active,end}));
    assert(Math.hypot(...active.cam.map((x,i)=>x-end.cam[i]))>.1,"input did not move the player");
    assert.equal(end.gpu,0);
    assert.equal(end.mag,start.mag);
    await keyDown(cdp,"Escape");
    await keyUp(cdp,"Escape");
    await until(s=>s.paused,"open match menu");
    await click("resume-btn");
    await until(s=>!s.paused && s.hud?.tick>end.tick+4,"resume");
    assert((await report()).free,"resume lost control");
    if (!process.env.H3_ROOM_ORIGIN) {
      // A rejected render callback or lost graphics context should not leave
      // yesterday's HUD on the screen. Only provoke these on loopback.
      const reason=online?"browser lost its graphics context":"Test frame failure";
      if (online) await cdp.evaluate("testApp.renderer.gl.getExtension('WEBGL_lose_context').loseContext()");
      else await cdp.evaluate("void(testApp.physics.step=()=>{throw new Error('Test frame failure')})");
      await until(s=>s.inLobby,"recover to error panel");
      assert(await cdp.evaluate("!document.getElementById('retry-load').classList.contains('hidden')"));
      assert((await cdp.evaluate("document.getElementById('load-text').textContent")).includes(reason));
      assert.equal(await cdp.evaluate("testApp.room.link"),null);
      assert(telemetry.consoleErrors.some(e=>e.includes(reason)),JSON.stringify(telemetry.consoleErrors));
      telemetry.consoleErrors=telemetry.consoleErrors.filter(e=>!e.includes(reason));
      assert.deepEqual(telemetry.consoleErrors,[]);
    }
    console.log("PASS",online?"private room":"solo","capture denied, policy denied, turn, move, no shot, pause/resume",start.tick,end.tick);
  }
});
