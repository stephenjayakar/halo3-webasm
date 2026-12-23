import assert from "node:assert/strict";
import {inBrowser,spawnBesideVehicle,observeApp} from "./browser_session.mjs";
import {keyDown,keyUp,tapKey,mouseDown,mouseUp,sleep} from "./verify_browser.mjs";

await inBrowser(async({cdp,load,state,until,capture})=>{
  await observeApp(cdp);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:"("+spawnBesideVehicle.toString()+")()"});
  await load("?map=valhalla&bots=0");
  await cdp.evaluate("window.__HALO3_DEBUG__.startMatch(0,0)");
  await until(s=>s.hud?.tick>12,"settle before entry");
  await cdp.evaluate("testApp.input.setLook(...window.driverLook)");
  const first=await until(s=>s.hud?.tick>18 && /Drive/.test(s.hud.pickup_prompt),"walk to driver");
  assert.equal(first.render.vehicles,12);
  await capture("valhalla-entry");
  await tapKey(cdp,"KeyE",210);
  const pose=()=>cdp.evaluate(`(()=>{const p=testApp.renderer._unitPoses[0];
    return [p.action,p.label,p.timeSec,p.rootWorldMat?Array.from(p.rootWorldMat.slice(12,15)):null,
      p.boneMatrices.every(Number.isFinite)]})()`);
  await until(s=>s.hud?.vehicle?.driver && s.hud.vehicle.motor_action===84,"start driver entrance");
  const a=await pose();
  assert.equal(a[0],"enter");assert.equal(a[1],"warthog_d");assert(a[4]);
  await until(s=>s.hud.vehicle?.motor_frame>=31,"climb into driver seat");
  const b=await pose();
  assert.equal(b[0],"enter");assert(b[2]>a[2]);assert(b[4]);
  assert(Math.hypot(...a[3].map((v,i)=>v-b[3][i]))>.24,"entry root never moved "+JSON.stringify([a,b]));
  await capture("valhalla-enter-animation");
  await until(s=>s.hud.vehicle?.driver && !s.hud.vehicle.motor_action,"finish driver entrance");
  // A camera still in transition must never overwrite the facing chosen by
  // motor_task_enter_seat_internal. This approach looks down at the side door.
  const heading=await cdp.evaluate(`(()=>{
    const {wasm,input,lastRenderPtr,renderer,lastHud}=testApp;
    const m=renderer.rigs.active.get(lastHud.vehicle.handle).mat;
    const hdr=new Uint32Array(wasm.memory.buffer,lastRenderPtr,3);
    const cam=new Float32Array(wasm.memory.buffer,lastRenderPtr+4*hdr[2],5);
    return {driver:[Math.atan2(m[1],m[0]),Math.asin(m[2])],
      aim:[input.yaw,input.pitch],view:[cam[3],cam[4]],source:[wasm.sim_facing_yaw(),wasm.sim_facing_pitch()]};
  })()`);
  const diff=(a,b)=>Math.abs(Math.atan2(Math.sin(a-b),Math.cos(a-b)));
  for(const axis of [0,1]){
    assert(diff(heading.aim[axis],heading.driver[axis])<.05,"entry left aim at door "+JSON.stringify(heading));
    assert(diff(heading.aim[axis],heading.source[axis])<.0001,"facing not synchronized");
    assert(diff(heading.view[axis],heading.aim[axis])<.035,"camera failed to settle "+JSON.stringify(heading));
  }
  const enterSounds=(await state()).audio.lastPlayedKeys.filter(k=>k==="warthog_d_enter");
  assert.equal(enterSounds.length,1,"driver entrance must sound once");
  const locks=await cdp.evaluate("testApp.renderer._unitPoses[0].ik.appliedVehicle.length");
  assert(locks>=2,"driver hand/foot markers did not resolve");
  await until(s=>s.audio.loops.includes("warthog_engine_loop_idle"),"idle track");
  await mouseDown(cdp);
  await until(s=>s.audio.loops.includes("warthog_horn_loop"),"horn loop");
  await mouseUp(cdp);
  await until(s=>!s.audio.loops.includes("warthog_horn_loop"),"release horn");
  await capture("valhalla-driver");
  await keyDown(cdp,"KeyW");
  const moving=await until(s=>s.hud.vehicle?.speed>2,"accelerate");
  await until(s=>s.audio.loops.includes("warthog_engine_loop_high"),"accelerating track");
  await sleep(640);
  await capture("valhalla-drive");
  await keyUp(cdp,"KeyW");
  await tapKey(cdp,"Tab");
  await until(s=>s.hud.vehicle?.seat===1,"passenger");
  assert(!(await state()).audio.loops.some(k=>k.startsWith("warthog_engine")));
  await tapKey(cdp,"Tab");
  await until(s=>s.hud.vehicle?.gunner,"gunner");
  await mouseDown(cdp);
  await sleep(380);
  await capture("valhalla-turret");
  await until(s=>s.audio.lastPlayedKeys.includes("chaingun_turret_fire"),"mounted sound");
  await mouseUp(cdp);
  await tapKey(cdp,"KeyE");
  await until(s=>s.hud.vehicle?.motor_action===85,"begin gunner exit");
  const leaving=await pose();
  assert.equal(leaving[0],"exit");assert(leaving[4]);
  await until(s=>!s.hud.vehicle,"exit");
  assert(!(await state()).audio.loops.includes("chaingun_spin_loop"));
  assert.equal((await state()).audio.lastPlayedKeys.filter(k=>k==="warthog_g_exit").length,1,
      "gunner exit must sound once");
  const glError=await cdp.evaluate("document.querySelector('canvas').getContext('webgl2').getError()");
  assert.equal(glError,0);
  console.log("Vehicle view OK",first.render.vehicles,moving.hud.vehicle.id,(await state()).hud.tick);
});
