// Shared by the lobby, local saves and the room service. Keep display strings
// and the complete menu tree out of both lobby startup and room messages.
import {schema} from "./variant_schema.js";
import {hasTeams} from "./catalog.js";

export const MAX_RULE_NAME = 32;
export const cleanRuleName = name => typeof name==="string" ?
  [...name.normalize().replace(/[\p{C}<>]/gu,"").trim()].slice(0,MAX_RULE_NAME).join("").trimEnd() : "";

export function ruleIds(mode) {
  return Number.isInteger(mode) ? schema.ids[schema.modes[mode]] : undefined;
}

export function canEdit(mode, id) {
  return !!ruleIds(mode)?.includes(id) && !schema.locked[mode]?.includes(id);
}

// No client-supplied property paths or numeric ranges. Only concrete parameter
// IDs and their original choices are accepted. Keep one encoding for each set.
export function validateRules(mode, value) {
  const ids=ruleIds(mode);
  if(!ids || value?.version!==schema.version || !value.name ||
     value.name!==cleanRuleName(value.name) || Object.keys(value).length!==3 ||
     !Array.isArray(value.changes) || value.changes.length>ids.length) return null;
  const changes=[];
  let prev=-1;
  for(const pair of value.changes) {
    if(!Array.isArray(pair) || pair.length!==2) return null;
    const [id,n]=pair;
    if(!Number.isInteger(id) || !Number.isInteger(n) || id<=prev ||
       !canEdit(mode,id) || !schema.allowed[id].includes(n)) return null;
    changes.push([id,n]);
    prev=id;
  }
  return {version:schema.version,name:value.name,changes};
}

export function usesTeams(settings) {
  // game_variant_parameter_types.h, misc teams enabled. Only offered by
  // the Slayer, Oddball and King settings screens.
  const flag=settings?.rules?.changes.find(([id])=>id===0);
  return flag ? !!flag[1] : hasTeams(settings?.mode);
}

export function startVariant(sim, bots, mode, seed, rules) {
  const encoded=new TextEncoder().encode(JSON.stringify(rules));
  if(encoded.length>4096)throw new Error("Game settings exceed the packet size limit.");
  const ptr=sim.sim_alloc(encoded.length);
  if (!ptr) throw new Error("Cannot allocate game options.");
  try {
    new Uint8Array(sim.memory.buffer,ptr,encoded.length).set(encoded);
    if(sim.sim_reset_variant(bots,mode,seed,ptr,encoded.length)!==0){
      const err=new Uint8Array(sim.memory.buffer,sim.sim_last_error_ptr(),sim.sim_last_error_len());
      throw new Error(new TextDecoder().decode(err));
    }
  } finally {
    sim.sim_free(ptr,encoded.length);
  }
}
