// End-to-end checks for the installed Project Reclaimer mode programs. A
// mismatched asset cache must return an initialization error, never a trap.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { bytes, json, hud, loadSim, transfer } from "./wasm_test.mjs";
import { BTN } from "../web/src/input.js";

const root=process.env.H3_RECLAIMER_MODES || path.join(process.env.LOCALAPPDATA,"ProjectReclaimer/Game Modes/Project Reclaimer");
const sandbox=json("sandbox_data.json");
for(const [mode,file,count] of [[8,"gun-game",24],[9,"one-in-the-chamber",0]]) {
  const program=fs.readFileSync(path.join(root,file+".rmeg"),"utf8").replace(/^\uFEFF/,"").replaceAll("\r\n","\n");
  const script=sandbox.swat.scripts.find(s=>s.mode===mode);
  assert.equal(script.fingerprint,createHash("sha256").update(program).digest().readUInt32BE());
  assert.equal(script.weapons.length,count);
  assert.equal(new Set(script.weapons).size,count);
  for (const [,key,value] of program.matchAll(/^(score_to_win|kill_points|suicide_points|death_points|betrayal_points) = (-?\d+)/gm)) {
    assert.equal(script.variant.slayer[key],Number(value),file+" "+key);
  }
}
console.log("PASS installed RMEG identities, score contracts and ladder length");

const s=await loadSim("guardian",0,9,117);
function step(count,buttons=0) {
  for(let i=0;i<count;i++) {
    s.sim_set_player_input(0,0,0,0,buttons,0,-1,-1);
    s.sim_step(1/30);
  }
}
for(const mode of [9,8,9,0]){
  s.sim_reset_match(0,mode,117);
  step(1);
  const h=hud(s);
  assert.equal(h.mode,mode);
  assert(!h.match_over);
  assert.equal(h.score_self,0);
  if(mode===9) {
    assert.equal(h.lives,3);
    assert.equal(h.player.weapon_id,"magnum");
    assert.equal(h.player.mag,1);
    assert(!h.has_shields);
    step(40);
    step(7,BTN.FIRE_PRIMARY);
    step(100,BTN.RELOAD);
    assert.equal(hud(s).player.mag,0);
  } else if(mode===8) {
    assert.equal(h.round_limit,3);
    assert.equal(h.score_to_win,24);
    assert.equal(h.time_limit_s,0);
    assert.equal(h.player.weapon_id,"spartan_laser");
    assert(h.has_shields);
  } else {
    assert.equal(h.lives,undefined);
    assert.equal(h.round_start,undefined);
    assert.equal(h.score_to_win,25);
    assert(h.has_shields);
    assert.equal(h.player.weapon_id,"assault_rifle");
  }
}
console.log("PASS clean rematches and empty chamber, then Slayer defaults");

const packs=[bytes("guardian_collision.bin"),bytes("guardian_meta.json"),null,bytes("models_manifest.json")];
for(const change of [
  scripts=>scripts[0].fingerprint++,
  scripts=>scripts[0].weapons.pop(),
  scripts=>scripts[0].weapons[0]="missing",
  scripts=>scripts.pop()
]) {
  const copy=structuredClone(sandbox);
  change(copy.swat.scripts);
  packs[2]=Buffer.from(JSON.stringify(copy));
  const ptrs=packs.map(data=>transfer(s,data));
  try {
    assert.notEqual(s.sim_init(...ptrs.flat(),0,8,1337),0);
    const msg=new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len()));
    assert.match(msg,/Reload to update the game/);
  } finally {for(const pair of ptrs) s.sim_free(...pair);}
}
console.log("PASS stale or incomplete mode packs return actionable errors");
