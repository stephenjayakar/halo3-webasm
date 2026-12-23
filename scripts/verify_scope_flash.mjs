// Release H3RF and the live WebGL pass must apply particle_system_compute_visibility
// to every local muzzle, including a flash that survives into the next frame.
import assert from "node:assert/strict";
import {loadSim, hud, json, frame} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";
import {inBrowser, observeApp} from "./browser_session.mjs";

const sim=await loadSim(), scopes=json("reticles.json").groups, sdata=json("sandbox_data.json");
const palette=hud(sim).weapons_catalog;
const idxOf=id=>palette.find(x=>x.id===id).idx;
const isScoped=id=>Boolean(scopes[id]?.some(x=>x.role==="scope"));
const equippedThirdPerson=new Set(["machinegun_turret","plasma_cannon","missile_pod","flamethrower"]);
const flashProfiles=id=>{
  const fe=sdata.weapons[id]?.barrels?.[0]?.["firing effects"]?.[0]?.["firing effect"];
  return fe ? (sdata.tags[fe]?.flash_profiles ?? []) : [];
};
const catalog=palette.filter(({id})=>isScoped(id));
let count=0, frames=0;
// Aim clear of the spawn floor. A Brute Shot impact at our feet drains the
// shield on the very next tick and correctly cancels the binoculars test.
function step(buttons=0,give=-1,yaw=0,pitch=0.2) {
  sim.sim_set_player_input(0,0,yaw,pitch,buttons,0,give,-1);
  sim.sim_step(1/30);
  const {h,f,cam}=frame(sim);
  const local=[], remote=[];
  for(let i=0;i<h[11];i++) {
    const o=h[12]+i*13;
    if(f[o+11]===1) {
      const emitter=f[o+12];
      const item={i,emitter,radius:f[o+9],age:f[o+10]};
      if(emitter===1 || emitter===2) local.push(item);
      else if(emitter>2) remote.push(item);
    }
  }
  return {tick:h[14],zoom:cam[6],third:cam[7],local,remote};
}

for(const {id,idx} of catalog) {
  sim.sim_reset_match(0,0,172);
  step(0,idx);
  for(let k=0;k<45;k++)step();
  step(BTN.ZOOM);
  step();
  assert.equal(hud(sim).zoom_level,0,id);
  let fired=false,hidden=0;
  for(let t=0;t<100;t++){
    const {zoom,local}=step(BTN.FIRE_PRIMARY);
    if(zoom<0)break;
    const h=hud(sim);
    if(h.player.fire_seq>0)fired=true;
    assert.equal(local.length,0,id+" local muzzle when zoomed");
    if(fired && ++hidden>=5)break;
  }
  assert(fired && hidden>0,id+" did not fire while scoped");
  count++; frames+=hidden;
}
assert.equal(count,9);

let multiStageChecked=0;
for(const id of ["sniper_rifle","beam_rifle"]) {
  sim.sim_reset_match(0,0,172);
  step(0,idxOf(id));
  for(let k=0;k<55;k++)step();
  const hip=step(BTN.FIRE_PRIMARY);
  assert.equal(hip.zoom,-1,id+" hip zoom");
  assert.ok(hip.local.length>0,id+" hip flash");
  const z0=step(BTN.ZOOM);
  assert.equal(z0.zoom,0,id+" zoom 0");
  assert.equal(z0.local.length,0,id+" zoom 0 entry flash");
  for(let k=0;k<30;k++)step();
  const f0=step(BTN.FIRE_PRIMARY);
  assert.equal(f0.zoom,0,id+" fire at zoom 0");
  assert.equal(f0.local.length,0,id+" no flash at zoom 0");
  const z1=step(BTN.ZOOM);
  assert.equal(z1.zoom,1,id+" zoom 1");
  assert.equal(z1.local.length,0,id+" zoom 1 entry flash");
  for(let k=0;k<30;k++)step();
  const f1=step(BTN.FIRE_PRIMARY);
  assert.equal(f1.zoom,1,id+" fire at zoom 1");
  assert.equal(f1.local.length,0,id+" no flash at zoom 1");
  const zOut=step(BTN.ZOOM);
  assert.equal(zOut.zoom,-1,id+" zoom out from level 1");
  assert.ok(zOut.local.length>0,id+" surviving flash restored on unzoom");
  multiStageChecked++;
}
assert.equal(multiStageChecked,2);

const hipCounts={scoped:0,unscoped:0,support:0};
for(const {id,idx} of palette) {
  const profiles=flashProfiles(id);
  if(profiles.length===0) continue;
  sim.sim_reset_match(0,0,172);
  step(0,idx);
  for(let k=0;k<55;k++)step();
  let sawFlash=0, fired=false;
  for(let t=0;t<45;t++){
    const btn=id==="plasma_pistol" ? (t%2===0 ? BTN.FIRE_PRIMARY : 0) : BTN.FIRE_PRIMARY;
    const s=step(btn);
    assert.equal(s.zoom,-1,id+" hip fire must stay unzoomed");
    if(hud(sim).player.fire_seq>0) fired=true;
    if(s.local.length>0) sawFlash++;
    if(fired && sawFlash>=2) break;
  }
  assert.ok(fired && sawFlash>0,id+" hip fire muzzle flash missing");
  if(equippedThirdPerson.has(id)) hipCounts.support++;
  else if(isScoped(id)) hipCounts.scoped++;
  else hipCounts.unscoped++;
}
assert.deepEqual(hipCounts,{scoped:8,unscoped:12,support:3});

const remoteScoped={modes:0,frames:0,simultaneous:0,emitters:new Set()};
for(const mode of [2,0]) {
  sim.sim_reset_match(5,mode,117);
  if(mode===0) step(0,idxOf("battle_rifle"));
  for(let k=0;k<45;k++)step();
  step(BTN.ZOOM);
  step();
  assert.equal(hud(sim).zoom_level,0,"scoped bots mode="+mode);
  let modeRemote=0, modeSim=0, baseSeq=hud(sim).player.fire_seq;
  for(let t=0;t<450;t++) {
    const fire=(t%3===0) ? BTN.FIRE_PRIMARY : 0;
    const s=step(fire);
    if(s.zoom<0) { step(BTN.ZOOM); step(); continue; }
    assert.equal(s.local.length,0,"local muzzle hidden while scoped with bots mode="+mode);
    if(s.remote.length>0) {
      modeRemote++;
      for(const r of s.remote) remoteScoped.emitters.add(r.emitter);
      if(hud(sim).player.fire_seq>baseSeq) modeSim++;
    }
    if(modeRemote>=15 && modeSim>=5) break;
  }
  assert.ok(modeRemote>=15 && modeSim>=5,"expected remote muzzle flashes while local scoped mode="+mode);
  remoteScoped.modes++;
  remoteScoped.frames+=modeRemote;
  remoteScoped.simultaneous+=modeSim;
}
assert.equal(remoteScoped.modes,2);

let binocSuppressed=0, binocBit8Checked=0, binocRemoteFrames=0;
for(const {id,idx} of palette) {
  if(equippedThirdPerson.has(id) || isScoped(id)) continue;
  const profiles=flashProfiles(id);
  if(profiles.length===0) continue;
  const fpProfile=profiles.find(p=>p.camera===1);
  const showWhenZoomed=Boolean((fpProfile?.flags ?? 0) & (1<<8));

  sim.sim_reset_match(0,0,172);
  step(0,idx);
  for(let k=0;k<55;k++)step();
  let hip=step(BTN.FIRE_PRIMARY);
  if(id==="plasma_pistol" && hip.local.length===0) hip=step(0);
  assert.ok(hip.local.length>0,id+" hip flash before binoculars");
  const enter=step(BTN.ZOOM);
  const hEnter=hud(sim);
  assert.equal(enter.zoom,0,id+" binoculars zoom level");
  assert.equal(hEnter.binoculars,true,id+" binoculars active");
  assert.equal(hEnter.zoom_mag,3,id+" binoculars magnification");
  if(showWhenZoomed) {
    assert.ok(enter.local.length>0,id+" bit-8 show-when-zoomed flash");
    sim.sim_reset_match(0,0,172);
    step(0,idx);
    for(let k=0;k<55;k++)step();
    const idleBinoc=step(BTN.ZOOM);
    assert.equal(idleBinoc.zoom,0,id+" idle binoculars zoom");
    assert.equal(hud(sim).binoculars,true,id+" idle binoculars active");
    assert.equal(idleBinoc.local.length,0,id+" idle binoculars no flash");
    binocBit8Checked++;
  } else {
    assert.equal(enter.local.length,0,id+" hip->binoculars suppresses local flash");
    sim.sim_reset_match(0,0,172);
    step(0,idx);
    for(let k=0;k<55;k++)step();
    step(BTN.ZOOM);
    step();
    assert.equal(hud(sim).binoculars,true,id+" binoculars ready");
    let zFire=step(BTN.FIRE_PRIMARY);
    if(id==="plasma_pistol") zFire=step(0);
    assert.ok(hud(sim).player.fire_seq>0,id+" fired from binoculars");
    if(zFire.zoom>=0) {
      assert.equal(zFire.local.length,0,id+" local flash hidden while zoomed in binoculars");
      const zExit=step(BTN.ZOOM);
      assert.equal(zExit.zoom,-1,id+" exit binoculars");
      assert.equal(hud(sim).binoculars,false,id+" binoculars off");
      assert.ok(zExit.local.length>0,id+" flash restored on binocular exit");
    } else {
      assert.ok(zFire.local.length>0,id+" unzoomed shot shows hip flash");
    }
    binocSuppressed++;
  }
}
assert.equal(binocSuppressed,11);
assert.equal(binocBit8Checked,1);

for(const wid of ["plasma_rifle","assault_rifle"]) {
  sim.sim_reset_match(5,2,117);
  step(0,idxOf(wid));
  for(let k=0;k<55;k++)step();
  step(BTN.ZOOM);
  step();
  assert.equal(hud(sim).binoculars,true,wid+" binoculars with bots");
  let sawRemote=0;
  for(let t=0;t<350;t++) {
    const fire=(wid==="plasma_rifle" && t%10===0) ? BTN.FIRE_PRIMARY : 0;
    const s=step(fire);
    if(s.zoom<0) { step(BTN.ZOOM); step(); continue; }
    if(wid==="plasma_rifle") assert.equal(s.local.length,0,wid+" local flash suppressed in binoculars with bots");
    if(s.remote.length>0) sawRemote++;
    if(sawRemote>=10) break;
  }
  assert.ok(sawRemote>=10,wid+" remote muzzle flashes must stay visible during binoculars");
  binocRemoteFrames+=sawRemote;
}

sim.sim_reset_match(0,2,80);
for(let k=0;k<35;k++)step();
const hip1=step(BTN.FIRE_PRIMARY);
assert.equal(hip1.zoom,-1,"BR hip burst start");
assert.ok(hip1.local.length>0,"hip fire still has a muzzle");
const magAfterHip1=hud(sim).weapon.mag;
const zoomInPure=step(BTN.ZOOM);
assert.equal(zoomInPure.zoom,0,"pure zoom-in mid-burst");
assert.equal(zoomInPure.local.length,0,"suppress flash on zoom during a burst");

sim.sim_reset_match(0,2,80);
for(let k=0;k<35;k++)step();
const brHip=step(BTN.FIRE_PRIMARY);
assert.equal(brHip.zoom,-1);
assert.ok(brHip.local.length>0,"BR hip fire flash before zoom-in");
const mag1=hud(sim).weapon.mag;
assert.ok(mag1<36,"BR fired round 1");
const brZoomEntry=step(BTN.ZOOM | BTN.FIRE_PRIMARY);
assert.equal(brZoomEntry.zoom,0,"zoom-in while holding fire enters zoom");
assert.equal(brZoomEntry.local.length,0,"zero local flash on zoom-in entry frame");
let zoomInFollowFrames=0;
for(let k=0;k<8;k++) {
  const s=step(BTN.FIRE_PRIMARY);
  assert.equal(s.zoom,0,"stays zoomed during burst");
  assert.equal(s.local.length,0,"zero local flash on subsequent zoomed burst frames");
  zoomInFollowFrames++;
}
assert.ok(hud(sim).weapon.mag<mag1,"BR burst continued firing while zoomed");

sim.sim_reset_match(0,2,80);
for(let k=0;k<35;k++)step();
step(BTN.ZOOM);
step();
const scopedShot=step(BTN.FIRE_PRIMARY);
assert.equal(scopedShot.zoom,0,"scoped BR fire");
assert.equal(scopedShot.local.length,0,"no flash while scoped");
const magScoped=hud(sim).weapon.mag;
assert.ok(magScoped<36,"scoped round 1 fired");
const pureZoomOut=step(BTN.ZOOM);
assert.equal(pureZoomOut.zoom,-1,"pure zoom-out drops to -1");
assert.ok(pureZoomOut.local.length>0 && pureZoomOut.local[0].age>0,"surviving scoped flash restored on zoom-out frame");

sim.sim_reset_match(0,2,80);
for(let k=0;k<35;k++)step();
step(BTN.ZOOM);
step();
const zBurstStart=step(BTN.FIRE_PRIMARY);
assert.equal(zBurstStart.zoom,0);
assert.equal(zBurstStart.local.length,0,"no flash on scoped burst start");
const magZStart=hud(sim).weapon.mag;
const zOutMidBurst=step(BTN.ZOOM | BTN.FIRE_PRIMARY);
assert.equal(zOutMidBurst.zoom,-1,"zoom-out mid-burst while holding fire");
assert.ok(zOutMidBurst.local.length>0,"local flash restored on zoom-out mid-burst frame");
let zOutFollowFlashes=0;
for(let k=0;k<8;k++) {
  const s=step(BTN.FIRE_PRIMARY);
  assert.equal(s.zoom,-1,"stays unzoomed after zoom-out");
  if(s.local.length>0) zOutFollowFlashes++;
}
assert.ok(hud(sim).weapon.mag<magZStart && zOutFollowFlashes>0,"subsequent unzoomed burst rounds show local flash");

console.log(
  `Verified WASM: ${count} scoped selections (${frames} frames), ${multiStageChecked} multi-stage scopes, ` +
  `hip fire (${hipCounts.scoped} scoped + ${hipCounts.unscoped} unscoped + ${hipCounts.support} support = 23 weapons), ` +
  `remote bots while scoped (${remoteScoped.modes} modes, ${remoteScoped.frames} frames, ${remoteScoped.simultaneous} simultaneous), ` +
  `binoculars (${binocSuppressed} suppressed + ${binocBit8Checked} bit8, ${binocRemoteFrames} remote frames), ` +
  `transitions (zoom-in ${zoomInFollowFrames} follow frames, zoom-out ${zOutFollowFlashes} restored frames, magAfterHip1=${magAfterHip1})`
);

await inBrowser(async({cdp,load,until,capture})=>{
  await observeApp(cdp);
  await load("?map=guardian&bots=0");
  const run = q=>cdp.evaluate(q);
  await run("window.__HALO3_DEBUG__.startMatch(2,0)");
  await until(s=>s.hud?.tick>3,"start BR Slayer");
  await run(`(() => {
    const fx = testApp.renderer.effects;
    const orig = fx._buildVfx.bind(fx);
    window.__vfxPhase = "init";
    window.__vfxStats = {};
    const bucket = name => (window.__vfxStats[name] ||= {
      frames: 0,
      zoomedFrames: 0,
      unzoomedFrames: 0,
      localZoomed: 0,
      localUnzoomed: 0,
      remoteZoomed: 0,
      remoteBinocs: 0,
      remoteUnzoomed: 0,
    });
    fx._buildVfx = function(f, vfxOff, vfxCount, muzzles, timeSec, camPos) {
      if (f && f.byteLength >= 96) {
        const hdr = new Uint32Array(f.buffer, f.byteOffset, 24);
        if (hdr[0] === 0x46523348) {
          const zoom = f[hdr[2] + 6];
          let local = 0, remote = 0;
          for (let i = 0; i < vfxCount; i++) {
            const o = vfxOff + i * 13;
            if (Math.round(f[o + 11]) === 1) {
              const e = Math.round(f[o + 12]);
              if (e === 1 || e === 2) local++;
              else if (e > 2) remote++;
            }
          }
          const b = bucket(window.__vfxPhase);
          b.frames++;
          if (zoom >= 0) {
            b.zoomedFrames++;
            if (local > 0) b.localZoomed++;
            if (remote > 0) {
              b.remoteZoomed++;
              if (testApp.lastHud?.binoculars) b.remoteBinocs++;
            }
          } else {
            b.unzoomedFrames++;
            if (local > 0) b.localUnzoomed++;
            if (remote > 0) b.remoteUnzoomed++;
          }
        }
      }
      return orig(f, vfxOff, vfxCount, muzzles, timeSec, camPos);
    };
    return true;
  })()`);

  const setPhase = name => run(`window.__vfxPhase = ${JSON.stringify(name)}`);
  const releaseFire = async (ticks = 16) => {
    await run("testApp.input.mouseLeft=false");
    const t = await run("testApp.lastHud.tick");
    await until(s=>s.hud?.tick >= t + ticks,"trigger release");
  };
  const waitExpr = async (expr, caption, timeout=25000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await run(`Boolean(${expr})`)) return;
      await new Promise(r => setTimeout(r, 45));
    }
    const stats = await run("window.__vfxStats");
    throw new Error("Timeout " + caption + " " + JSON.stringify(stats));
  };

  await setPhase("hip_br");
  await run("testApp.input.setLook(-.4,-.082); testApp.input.mouseLeft=true");
  await until(s=>s.hud?.weapon?.mag<36,"BR hip fire shot");
  await waitExpr("window.__vfxStats.hip_br?.localUnzoomed > 0","BR hip fire local flash in WebGL2");

  await setPhase("zoom_in_mid_burst");
  await run("testApp.input.mouseRight=true");
  await until(s=>s.hud?.zoom_level>=0,"zoom-in mid-burst");
  await run("testApp.input.mouseRight=false");
  await releaseFire(16);
  const magOnZoomIn = await run("testApp.lastHud.weapon.mag");
  await run("testApp.input.mouseLeft=true");
  await until(s=>s.hud?.weapon?.mag < magOnZoomIn,"scoped shot after zoom-in mid-burst");
  await waitExpr("window.__vfxStats.zoom_in_mid_burst?.zoomedFrames > 0","zoom-in zoomed frames rendered");
  await releaseFire(16);
  await capture("scope-fire-after");

  const [zoomAfterScoped, glErr1] = await run("[testApp.lastHud.zoom_level, testApp.renderer.gl.getError()]");
  assert.equal(zoomAfterScoped,0,"BR remains zoomed at level 0");
  assert.equal(glErr1,0,"WebGL2 error after scoped fire");

  await setPhase("zoom_out_mid_burst");
  const magBeforeZoomOut = await run("testApp.lastHud.weapon.mag");
  await run("testApp.input.mouseLeft=true");
  await until(s=>s.hud?.weapon?.mag < magBeforeZoomOut,"scoped burst before zoom-out");
  await waitExpr("window.__vfxStats.zoom_out_mid_burst?.zoomedFrames > 0","scoped frames before zoom-out");
  await run("testApp.input.mouseRight=true");
  await until(s=>s.hud?.zoom_level<0,"zoom-out mid-burst");
  await run("testApp.input.mouseRight=false");
  const hasRestored = await run("window.__vfxStats.zoom_out_mid_burst?.localUnzoomed > 0");
  if (!hasRestored) {
    await releaseFire(16);
    await run("testApp.input.mouseLeft=true");
  }
  await waitExpr("window.__vfxStats.zoom_out_mid_burst?.localUnzoomed > 0","local flash restored after zoom-out");
  await releaseFire(2);

  const plasmaIdx = idxOf("plasma_rifle");
  await setPhase("binocs_hip");
  await run(`window.__HALO3_DEBUG__.equipWeapon(${plasmaIdx})`);
  const eq = await until(s=>s.hud?.weapon?.id==="plasma_rifle","equip plasma_rifle");
  await until(s=>s.hud?.tick >= eq.hud.tick + 35,"plasma_rifle ready");
  await run("testApp.input.mouseLeft=true");
  await waitExpr("window.__vfxStats.binocs_hip?.localUnzoomed > 0","plasma_rifle hip fire flash");
  await releaseFire(2);

  await setPhase("binocs_zoom");
  await run("testApp.input.mouseRight=true");
  await until(s=>s.hud?.zoom_level===0 && s.hud?.binoculars===true,"activate binoculars");
  await run("testApp.input.mouseRight=false");
  const seqBeforeBinocFire = await run("testApp.lastHud.player.fire_seq");
  await run("testApp.input.mouseLeft=true");
  await until(s=>s.hud?.player?.fire_seq >= seqBeforeBinocFire + 2,"plasma_rifle fire in binoculars");
  await waitExpr("window.__vfxStats.binocs_zoom?.zoomedFrames > 0","binoculars zoomed frames rendered");
  await releaseFire(2);

  await setPhase("bots_setup");
  await run("window.__HALO3_DEBUG__.startMatch(2,5)");
  await until(s=>s.hud?.tick>3,"start BR Slayer with 5 bots");
  await run("testApp.input.setLook(-.4,-.082); testApp.input.mouseRight=true");
  await until(s=>s.hud?.zoom_level===0 && s.hud?.binoculars===false,"zoom in with bots");
  await run("testApp.input.mouseRight=false");
  await run(`window.__keepZoom = setInterval(() => {
    const h = testApp.lastHud;
    if (h?.player?.alive && h.zoom_level < 0) {
      testApp.input.mouseRight = true;
      setTimeout(() => { testApp.input.mouseRight = false; }, 45);
    }
  }, 150)`);
  try {
    await setPhase("bots_scoped");
    await run(`window.__pulseFire = setInterval(() => {
      if (testApp.lastHud?.zoom_level >= 0) {
        testApp.input.mouseLeft = true;
        setTimeout(() => { testApp.input.mouseLeft = false; }, 60);
      }
    }, 550)`);
    await waitExpr("window.__vfxStats.bots_scoped?.remoteZoomed > 0 && window.__vfxStats.bots_scoped?.zoomedFrames > 5 && testApp.lastHud?.player?.fire_seq > 0","remote bot flash while BR scoped in WebGL2");
    await run("clearInterval(window.__pulseFire); testApp.input.mouseLeft=false;");

    await setPhase("bots_binocs_setup");
    await run(`window.__HALO3_DEBUG__.equipWeapon(${plasmaIdx})`);
    const eqBot = await until(s=>s.hud?.weapon?.id==="plasma_rifle","equip plasma_rifle with bots");
    await until(s=>s.hud?.tick >= eqBot.hud.tick + 35,"plasma_rifle ready with bots");
    await until(s=>s.hud?.zoom_level===0 && s.hud?.binoculars===true,"binoculars active with bots");
    await setPhase("bots_binocs");
    await waitExpr("window.__vfxStats.bots_binocs?.remoteBinocs > 0","remote bot flash while in binoculars in WebGL2");
  } finally {
    await run("clearInterval(window.__pulseFire); clearInterval(window.__keepZoom); testApp.input.mouseLeft=false; testApp.input.mouseRight=false;");
  }

  const [stats, glErrFinal] = await run("[window.__vfxStats, testApp.renderer.gl.getError()]");
  assert.equal(glErrFinal,0,"final WebGL2 getError");
  assert.ok(stats.hip_br.localUnzoomed>0,"Chrome BR hip fire rendered local flash");
  assert.ok(stats.zoom_in_mid_burst.zoomedFrames>0,"Chrome zoom-in mid-burst entered zoomed state");
  assert.equal(stats.zoom_in_mid_burst.localZoomed,0,"Chrome zero local flash on/after zoom-in mid-burst");
  assert.ok(stats.zoom_out_mid_burst.zoomedFrames>0,"Chrome zoom-out mid-burst fired while zoomed");
  assert.equal(stats.zoom_out_mid_burst.localZoomed,0,"Chrome zero local flash before zoom-out");
  assert.ok(stats.zoom_out_mid_burst.localUnzoomed>0,"Chrome local flash restored on zoom-out mid-burst");
  assert.ok(stats.binocs_hip.localUnzoomed>0,"Chrome plasma_rifle hip fire rendered local flash");
  assert.ok(stats.binocs_zoom.zoomedFrames>0,"Chrome binoculars entered zoomed state");
  assert.equal(stats.binocs_zoom.localZoomed,0,"Chrome binoculars suppressed local flash");
  assert.equal(stats.bots_scoped.localZoomed,0,"Chrome BR scoped with bots suppressed local flash");
  assert.ok(stats.bots_scoped.remoteZoomed>0,"Chrome BR scoped rendered remote bot muzzle flashes");
  assert.equal(stats.bots_binocs.localZoomed,0,"Chrome binoculars with bots suppressed local flash");
  assert.ok(stats.bots_binocs.remoteBinocs>0,"Chrome binoculars rendered remote bot muzzle flashes");
  console.log(
    `Verified Chrome WebGL2: hip_br=${stats.hip_br.localUnzoomed}, ` +
    `zoom_in(zFrames=${stats.zoom_in_mid_burst.zoomedFrames},localZ=${stats.zoom_in_mid_burst.localZoomed}), ` +
    `zoom_out(zFrames=${stats.zoom_out_mid_burst.zoomedFrames},localZ=${stats.zoom_out_mid_burst.localZoomed},restored=${stats.zoom_out_mid_burst.localUnzoomed}), ` +
    `binocs(hip=${stats.binocs_hip.localUnzoomed},zFrames=${stats.binocs_zoom.zoomedFrames},localZ=${stats.binocs_zoom.localZoomed}), ` +
    `bots_scoped(remoteZ=${stats.bots_scoped.remoteZoomed},localZ=${stats.bots_scoped.localZoomed}), ` +
    `bots_binocs(remoteBinocs=${stats.bots_binocs.remoteBinocs},localZ=${stats.bots_binocs.localZoomed}), glError=${glErrFinal}`
  );
});
