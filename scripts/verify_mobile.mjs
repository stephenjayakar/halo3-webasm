import assert from "node:assert/strict";
import { inBrowser, observeApp } from "./browser_session.mjs";
import { sleep } from "./verify_browser.mjs";

async function emulatePhone(cdp, width, height, dpr = 3, mobile = true) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile,
    screenWidth: width,
    screenHeight: height,
    screenOrientation: {
      type: width >= height ? "landscapePrimary" : "portraitPrimary",
      angle: width >= height ? 90 : 0,
    },
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: mobile,
    maxTouchPoints: mobile ? 5 : 0,
  });
  await cdp.send("Emulation.setEmitTouchEventsForMouse", { enabled: false });
}

async function touchSeq(cdp, type, points) {
  await cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: points.map(([id, x, y]) => ({
      id,
      x: Math.round(x),
      y: Math.round(y),
      radiusX: 12,
      radiusY: 12,
      force: 1,
    })),
  });
}

await inBrowser(async ({ cdp, load, state, until, capture }) => {
  await observeApp(cdp);

  // 1. Desktop integrity check: touch stays off & desktop canvas/MSAA untouched!
  await load("?map=guardian&bots=0");
  const deskLobby = await state();
  assert.equal(deskLobby.touch.active, false, "desktop should not activate touch");
  assert.equal(deskLobby.touch.visible, false, "desktop touch overlay should stay hidden");
  const deskInfo = await cdp.evaluate(`({
    mobileGpu: window.matchMedia("(pointer: coarse)").matches,
    touchHidden: document.getElementById("touch-controls").hidden,
    rotateHidden: document.getElementById("rotate-prompt").hidden,
  })`);
  assert.equal(deskInfo.mobileGpu, false);
  assert.equal(deskInfo.touchHidden, true);
  assert.equal(deskInfo.rotateHidden, true);

  // 2. Switch to iPhone 15 landscape (844x390 @ dpr=3, coarse touch)
  await emulatePhone(cdp, 844, 390, 3, true);
  await load("?map=guardian&bots=3");
  await sleep(150);

  const portraitHidden = await cdp.evaluate(`document.getElementById("rotate-prompt").hidden`);
  assert.equal(portraitHidden, true, "rotate prompt must be hidden in landscape");
  await capture("mobile_lobby");

  // 3. Check portrait prompt appears when rotated to 390x844
  await emulatePhone(cdp, 390, 844, 3, true);
  await sleep(150);
  const portraitShown = await cdp.evaluate(`!document.getElementById("rotate-prompt").hidden`);
  assert.equal(portraitShown, true, "rotate prompt must appear in phone portrait");
  await capture("mobile_portrait");

  // 4. Rotate back to 844x390 landscape and start match
  await emulatePhone(cdp, 844, 390, 3, true);
  await sleep(150);
  assert.equal(await cdp.evaluate(`document.getElementById("rotate-prompt").hidden`), true);

  await cdp.evaluate(`window.__HALO3_DEBUG__.startMatch(0, 0)`);
  await until(s => s.simReady && !s.inLobby && s.hud && s.hud.tick > 20, "mobile match start", 45000);
  await sleep(250);

  const live = await state();
  console.log("Mobile landscape live:", JSON.stringify({
    touch: live.touch,
    canvasSize: live.canvasSize,
    pixels: live.canvasSize[0] * live.canvasSize[1],
    glErr: live.render?.glError ?? 0,
    msaa: await cdp.evaluate(`window.testApp?.renderer?.postprocess?.samples ?? 0`),
    captureHintHidden: await cdp.evaluate(`document.getElementById("capture-hint").hidden`),
  }));

  assert.equal(live.touch.active, true, "touch must be active on phone");
  assert.equal(live.touch.visible, true, "touch overlay must be visible in match");
  assert.equal(await cdp.evaluate(`document.getElementById("capture-hint").hidden`), true, "pointer-lock hint must stay hidden on touch");
  assert.equal(live.render?.glError ?? 0, 0, "no WebGL errors on mobile");
  assert(
    live.canvasSize[0] * live.canvasSize[1] <= 650000,
    `mobile auto canvas should stay <= 650k px, got ${live.canvasSize.join("x")}`
  );
  await capture("mobile_match");

  // Read initial player pos, yaw, and ammo
  const readPlayer = () => cdp.evaluate(`(() => {
    const app = window.testApp;
    const ptr = app.wasm.sim_render_ptr();
    const hdr = new Uint32Array(app.wasm.memory.buffer, ptr, 16);
    const f = new Float32Array(app.wasm.memory.buffer, ptr, hdr[13]);
    const cam = hdr[2];
    const h = app.lastHud;
    return {
      x: f[cam], y: f[cam+1], z: f[cam+2],
      yaw: f[cam+3], pitch: f[cam+4],
      mag: h?.weapon?.mag ?? -1,
      crouch: app.input.touchCrouch,
      moveFwd: app.input.touchMoveFwd,
    };
  })()`);

  const before = await readPlayer();

  // 5. Left floating joystick touch-move (drag up-right on left half)
  await touchSeq(cdp, "touchStart", [[1, 140, 260]]);
  await sleep(60);
  await touchSeq(cdp, "touchMove", [[1, 155, 200]]);
  await sleep(320);
  const midMove = await readPlayer();
  await touchSeq(cdp, "touchEnd", [[1, 155, 200]]);
  await sleep(80);
  const movedDist = Math.hypot(midMove.x - before.x, midMove.y - before.y);
  console.log("Joystick move:", { before: [before.x.toFixed(2), before.y.toFixed(2)], after: [midMove.x.toFixed(2), midMove.y.toFixed(2)], movedDist: movedDist.toFixed(3), moveFwd: midMove.moveFwd.toFixed(2) });
  assert(movedDist > 0.15, `expected joystick to move player, movedDist=${movedDist}`);

  // 6. Right-side CODM Speed Acceleration touch-look (fast flick > slow drag for same distance)
  const lookBefore = await readPlayer();
  await touchSeq(cdp, "touchStart", [[2, 500, 180]]);
  await sleep(40);
  await touchSeq(cdp, "touchMove", [[2, 560, 165]]);
  await sleep(80);
  await touchSeq(cdp, "touchMove", [[2, 620, 150]]);
  await sleep(80);
  await touchSeq(cdp, "touchEnd", [[2, 620, 150]]);
  await sleep(80);
  const lookAfter = await readPlayer();
  const dyaw = Math.abs(lookAfter.yaw - lookBefore.yaw);
  console.log("Touch look:", { dyaw: dyaw.toFixed(3), dpitch: Math.abs(lookAfter.pitch - lookBefore.pitch).toFixed(3) });
  assert(dyaw > 0.05, `expected touch drag to rotate yaw, dyaw=${dyaw}`);

  // 6b. CODM Bottom-Center Dual Weapon Dock tap-to-swap
  const dockBefore = await cdp.evaluate(`({
    p: document.getElementById("tc-wpn-p-name").textContent,
    s: document.getElementById("tc-wpn-s-name").textContent,
    rect: (() => { const r = document.getElementById("tc-swap").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })(),
  })`);
  await touchSeq(cdp, "touchStart", [[13, dockBefore.rect.x, dockBefore.rect.y]]);
  await touchSeq(cdp, "touchEnd", [[13, dockBefore.rect.x, dockBefore.rect.y]]);
  await sleep(450);
  const dockAfter = await cdp.evaluate(`({
    p: document.getElementById("tc-wpn-p-name").textContent,
    s: document.getElementById("tc-wpn-s-name").textContent,
  })`);
  console.log("CODM Weapon Dock swap:", JSON.stringify({ before: [dockBefore.p, dockBefore.s], after: [dockAfter.p, dockAfter.s] }));
  assert.notEqual(dockAfter.p, dockBefore.p, "tapping secondary card in CODM weapon dock must swap weapons");

  // 6c. CODM Hybrid ADS: quick tap toggles scope ON; hold + drag aims and un-scopes on release!
  const adsRect = await cdp.evaluate(`(() => {
    const r = document.getElementById("tc-zoom").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await touchSeq(cdp, "touchStart", [[14, adsRect.x, adsRect.y]]);
  await sleep(50);
  await touchSeq(cdp, "touchEnd", [[14, adsRect.x, adsRect.y]]);
  await sleep(160);
  const zoomedTap = await cdp.evaluate(`(window.testApp.lastHud?.zoom_level ?? -1) >= 0`);
  console.log("CODM Hybrid ADS tap:", { zoomedTap });
  assert.equal(zoomedTap, true, "quick tap on ADS button must toggle scope ON");
  // Quick tap again to un-scope
  await touchSeq(cdp, "touchStart", [[15, adsRect.x, adsRect.y]]);
  await sleep(50);
  await touchSeq(cdp, "touchEnd", [[15, adsRect.x, adsRect.y]]);
  await sleep(180);
  assert.equal(await cdp.evaluate(`(window.testApp.lastHud?.zoom_level ?? -1) < 0`), true, "second tap on ADS must un-scope");
  // Hold > 220ms + drag on ADS -> scopes, aims, and auto-unscopes on release!
  const adsYawBefore = (await readPlayer()).yaw;
  await touchSeq(cdp, "touchStart", [[16, adsRect.x, adsRect.y]]);
  await sleep(120);
  await touchSeq(cdp, "touchMove", [[16, adsRect.x - 64, adsRect.y]]);
  await sleep(160);
  const midHoldZoom = await cdp.evaluate(`(window.testApp.lastHud?.zoom_level ?? -1) >= 0`);
  await touchSeq(cdp, "touchEnd", [[16, adsRect.x - 64, adsRect.y]]);
  await sleep(200);
  const afterHoldZoom = await cdp.evaluate(`(window.testApp.lastHud?.zoom_level ?? -1) < 0`);
  const adsYawDelta = Math.abs((await readPlayer()).yaw - adsYawBefore);
  console.log("CODM Hybrid ADS hold+drag:", { midHoldZoom, afterHoldZoom, adsYawDelta: adsYawDelta.toFixed(3) });
  assert.equal(midHoldZoom, true, "holding ADS button must enter scope");
  assert.equal(afterHoldZoom, true, "releasing held ADS button must automatically un-scope");
  assert(adsYawDelta > 0.02, "dragging ADS button must aim while scoped");

  // 6d. CODM Swipe on Grenade button cycles grenade type without throwing!
  const nadeRect = await cdp.evaluate(`(() => {
    const r = document.getElementById("tc-grenade").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, count: document.getElementById("tc-nade-count").textContent };
  })()`);
  await cdp.evaluate(`(() => { window.__sw = 0; const orig = window.testApp.input.pulseSwitchGrenade.bind(window.testApp.input); window.testApp.input.pulseSwitchGrenade = (d) => { window.__sw += (d || 1); return orig(d); }; })()`);
  await touchSeq(cdp, "touchStart", [[17, nadeRect.x, nadeRect.y]]);
  await sleep(40);
  await touchSeq(cdp, "touchMove", [[17, nadeRect.x + 34, nadeRect.y]]);
  await sleep(40);
  await touchSeq(cdp, "touchEnd", [[17, nadeRect.x + 34, nadeRect.y]]);
  await sleep(100);
  const swDelta = await cdp.evaluate(`window.__sw`);
  console.log("CODM Grenade swipe cycle:", { swDelta });
  assert.equal(swDelta, 1, "swiping right on grenade button must cycle grenade type");

  // 6e. CODM Auto-Fire (Simple Mode) on red_reticle (and safe against friendly_reticle)
  const autoFireCheck = await cdp.evaluate(`(() => {
    const t = window.testApp.touch;
    t.setConfig({ fireMode: "auto" });
    t.update({ weapon: { id: "battle_rifle", name: "Battle Rifle", mag: 36, mag_max: 36, reserve: 72 }, red_reticle: true, friendly_reticle: false }, { isDual: false, mounted: false, observing: false });
    const onEnemy = window.testApp.input.touchFirePrimary;
    t.update({ weapon: { id: "battle_rifle", name: "Battle Rifle", mag: 36, mag_max: 36, reserve: 72 }, red_reticle: true, friendly_reticle: true }, { isDual: false, mounted: false, observing: false });
    const onFriendly = t._autoFireHeld;
    t.setConfig({ fireMode: "hip" });
    t.update({ weapon: { id: "battle_rifle", name: "Battle Rifle", mag: 36, mag_max: 36, reserve: 72 }, red_reticle: false, friendly_reticle: false }, { isDual: false, mounted: false, observing: false });
    return { onEnemy, onFriendly, reset: window.testApp.input.touchFirePrimary };
  })()`);
  console.log("CODM Auto-Fire check:", JSON.stringify(autoFireCheck));
  assert.equal(autoFireCheck.onEnemy, true, "Auto-Fire must trigger on enemy red reticle");
  assert.equal(autoFireCheck.onFriendly, false, "Auto-Fire must stop immediately on friendly reticle");
  assert.equal(autoFireCheck.reset, false, "Switching back to Manual must stop auto-fire");
  // Wait for Magnum semi-auto recovery after Auto-Fire shot before testing manual Fire+drag.
  await sleep(450);

  // 6f. Double-tap anywhere on play surface jumps — even off-center while holding left thumbstick!
  const zBefore = (await readPlayer()).z;
  await touchSeq(cdp, "touchStart", [[20, 140, 260]]);
  await sleep(30);
  await touchSeq(cdp, "touchMove", [[20, 140, 210]]);
  await sleep(30);
  await touchSeq(cdp, "touchStart", [[20, 140, 210], [21, 560, 90]]);
  await sleep(40);
  await touchSeq(cdp, "touchEnd", [[20, 140, 210]]);
  await sleep(60);
  await touchSeq(cdp, "touchStart", [[20, 140, 210], [22, 565, 92]]);
  await sleep(40);
  await touchSeq(cdp, "touchEnd", [[20, 140, 210]]);
  await touchSeq(cdp, "touchEnd", []);
  let zPeak = zBefore;
  for (let k = 0; k < 10; k++) {
    await sleep(35);
    const cur = await readPlayer();
    if (cur.z > zPeak) zPeak = cur.z;
  }
  console.log("Double-tap anywhere jump (while moving):", { zBefore: zBefore.toFixed(3), zPeak: zPeak.toFixed(3), dz: (zPeak - zBefore).toFixed(3) });
  assert(zPeak - zBefore > 0.15, `expected double-tap anywhere while moving to jump, dz=${(zPeak - zBefore).toFixed(3)}`);
  await sleep(450);

  // 7. Simultaneous FIRE + drag-to-aim on right FIRE button
  const fireRect = await cdp.evaluate(`(() => {
    const r = document.getElementById("tc-fire").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const fireBefore = await readPlayer();
  await touchSeq(cdp, "touchStart", [[3, fireRect.x, fireRect.y]]);
  await sleep(100);
  await touchSeq(cdp, "touchMove", [[3, fireRect.x - 45, fireRect.y - 10]]);
  await sleep(200);
  await touchSeq(cdp, "touchEnd", [[3, fireRect.x - 45, fireRect.y - 10]]);
  await sleep(80);
  const fireAfter = await readPlayer();
  console.log("Fire + aim:", { magBefore: fireBefore.mag, magAfter: fireAfter.mag, dyaw: Math.abs(fireAfter.yaw - fireBefore.yaw).toFixed(3) });
  assert(fireAfter.mag < fireBefore.mag, `expected fire button to fire rounds (${fireBefore.mag} -> ${fireAfter.mag})`);
  assert(Math.abs(fireAfter.yaw - fireBefore.yaw) > 0.03, "expected dragging fire button to aim simultaneously");

  // 8. Crouch toggle button
  const crouchRect = await cdp.evaluate(`(() => {
    const r = document.getElementById("tc-crouch").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await touchSeq(cdp, "touchStart", [[4, crouchRect.x, crouchRect.y]]);
  await touchSeq(cdp, "touchEnd", [[4, crouchRect.x, crouchRect.y]]);
  await sleep(60);
  assert.equal((await readPlayer()).crouch, true, "crouch toggle should activate on tap");
  await touchSeq(cdp, "touchStart", [[5, crouchRect.x, crouchRect.y]]);
  await touchSeq(cdp, "touchEnd", [[5, crouchRect.x, crouchRect.y]]);
  await sleep(60);
  assert.equal((await readPlayer()).crouch, false, "crouch toggle should deactivate on second tap");

  // 8b. Pickup & dual-wield buttons display the exact weapon/item/vehicle name!
  const pickupLabels = await cdp.evaluate(`(() => {
    const t = window.testApp.touch;
    t.update({ pickup_prompt: "[E] Swap for Battle Rifle", dual_prompt: "[V] Dual-Wield SMG", equipment: "bubble_shield" }, { isDual: false, mounted: false, observing: false });
    const a = { use: document.getElementById("tc-use").textContent, dual: document.getElementById("tc-dual").textContent, equipHidden: document.getElementById("tc-equip").hidden };
    t.update({ pickup_prompt: "[E] Pick up Sniper Rifle" }, { isDual: false, mounted: false, observing: false });
    const b = document.getElementById("tc-use").textContent;
    t.update({ pickup_prompt: "[E] Drive warthog" }, { isDual: false, mounted: false, observing: false });
    const c = document.getElementById("tc-use").textContent;
    t.update({ pickup_prompt: "[E] Exit warthog   [Tab] Change seat" }, { isDual: false, mounted: true, observing: false });
    const d = document.getElementById("tc-use").textContent;
    return { a, b, c, d };
  })()`);
  console.log("Pickup labels:", JSON.stringify(pickupLabels));
  assert.equal(pickupLabels.a.use, "SWAP: BATTLE RIFLE");
  assert.equal(pickupLabels.a.dual, "DUAL: SMG");
  assert.equal(pickupLabels.a.equipHidden, false);
  assert.equal(pickupLabels.b, "PICK UP: SNIPER RIFLE");
  assert.equal(pickupLabels.c, "DRIVE WARTHOG");
  assert.equal(pickupLabels.d, "EXIT WARTHOG");

  // 8c. Fullscreen button triggers real Fullscreen API via valid click user activation!
  const fsRect = await cdp.evaluate(`(() => {
    const el = document.getElementById("tc-fs");
    const r = el.getBoundingClientRect();
    return { hidden: el.hidden, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.equal(fsRect.hidden, false, "FULL button should be visible when Fullscreen API is supported");
  await cdp.evaluate(`window.__fsCalls = 0; const orig = document.documentElement.requestFullscreen.bind(document.documentElement); document.documentElement.requestFullscreen = function(...args) { window.__fsCalls++; window.__fsActive = navigator.userActivation?.isActive ?? true; return orig(...args); };`);
  await touchSeq(cdp, "touchStart", [[7, fsRect.x, fsRect.y]]);
  await touchSeq(cdp, "touchEnd", [[7, fsRect.x, fsRect.y]]);
  await sleep(120);
  const fsResult = await cdp.evaluate(`({ calls: window.__fsCalls, userActive: window.__fsActive })`);
  console.log("Fullscreen tap:", JSON.stringify(fsResult));
  assert(fsResult.calls >= 1, "tapping FULL button must invoke requestFullscreen()");
  assert.equal(fsResult.userActive, true, "requestFullscreen() must run inside valid transient user activation");
  if (await cdp.evaluate(`Boolean(document.fullscreenElement)`)) {
    await cdp.evaluate(`document.exitFullscreen().catch(()=>{})`);
    await sleep(80);
  }

  // 9. Pause pill opens compact 2-column landscape pause menu without overflow
  const pauseRect = await cdp.evaluate(`(() => {
    const r = document.getElementById("tc-pause").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await touchSeq(cdp, "touchStart", [[6, pauseRect.x, pauseRect.y]]);
  await touchSeq(cdp, "touchEnd", [[6, pauseRect.x, pauseRect.y]]);
  await sleep(120);
  const pausedState = await state();
  assert.equal(pausedState.paused, true, "MENU pill must pause match");
  assert.equal(pausedState.touch.visible, false, "touch overlay must hide when paused");
  const pauseFit = await cdp.evaluate(`(() => {
    const p = document.querySelector("#pause-overlay .panel");
    const r = p.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, vh: window.innerHeight, scrollH: p.scrollHeight, clientH: p.clientHeight };
  })()`);
  console.log("Pause panel fit:", JSON.stringify(pauseFit));
  assert(pauseFit.top >= 0 && pauseFit.bottom <= pauseFit.vh + 1, "pause panel should fit inside 390px landscape viewport");
  await capture("mobile_pause");

  console.log("PASS verify_mobile.mjs");
});
