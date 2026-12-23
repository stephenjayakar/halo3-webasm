// Headless integration helpers for the actual release WebAssembly ABI.
import fs from "node:fs";
import {FRAME_HEADER} from "../web/src/packs.js";
import assert from "node:assert/strict";

export const bytes = name => fs.readFileSync(new URL("../web/assets/"+name,import.meta.url));
export const json = name => JSON.parse(bytes(name));
export const buffer = name => Uint8Array.from(bytes(name)).buffer;

export function frame(s) {
  const ptr=s.sim_render_ptr(), data=s.memory.buffer;
  const h=new Uint32Array(data,ptr,FRAME_HEADER);
  assert.equal(h[0],0x46523348);
  const f=new Float32Array(data,ptr,h[13]);
  return {f,h,u:h[4],cam:f.subarray(h[2],h[4])};
}

export function hud(s) {
  s.sim_build_hud_json();
  return JSON.parse(new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_hud_json_ptr(),s.sim_hud_json_len())));
}

export function transfer(s,data) {
  const ptr=s.sim_alloc(data.length);
  assert(ptr);
  new Uint8Array(s.memory.buffer,ptr,data.length).set(data);
  return [ptr,data.length];
}

export async function loadSim(map="guardian", bots=0, mode=0, seed=117, meta=null, collision=null, sandbox=null) {
  const {instance}=await WebAssembly.instantiate(fs.readFileSync(process.env.H3_TEST_WASM || new URL("../web/pkg/h3_sim.wasm",import.meta.url)));
  const s=instance.exports;
  const packs=[map+"_collision.bin",map+"_meta.json","sandbox_data.json","models_manifest.json"];
  const ptrs=packs.map((name,i)=>transfer(s,i===0 && collision ? collision : i===1 && meta ? new TextEncoder().encode(JSON.stringify(meta)) : i===2 && sandbox ? new TextEncoder().encode(JSON.stringify(sandbox)) : bytes(name)));
  const result=s.sim_init(...ptrs.flat(),bots,mode,seed);
  for(const pair of ptrs) s.sim_free(...pair);
  assert.equal(result,0,new TextDecoder().decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len())));
  return s;
}
