// Approach an actual authored entry marker from the usable side. These are
// inputs to a fresh match, never edits to live seat ownership or motor state.
import assert from "node:assert/strict";
import {json,hud} from "./wasm_test.mjs";
const boarding=json("boarding.json");
const eye=json("sandbox_data.json").biped["standing camera height"];
export function approach(d,index,position,yaw=0,which=0) {
  const s=boarding.vehicles[d.id].ride_seats[index];
  const marker=s?.entry_markers[which];
  assert(marker&&!s.entry_marker_fallback,d.id+" missing entry "+index);
  const r=s.entry_radius*.68;
  const c=Math.cos(yaw),sn=Math.sin(yaw);
  // The tank's front approach also passes the gunner marker. Reach its
  // driver from the left, the side opposite the secondary turret.
  const direction=s.label==="scorpion_d"?[0,1,0]:marker.forward;
  const [x,y,z]=marker.pos.map((v,i)=>v+direction[i]*r);
  const [fx,fy,fz]=direction;
  const feet=[position[0]+x*c-y*sn,position[1]+x*sn+y*c,position[2]+z-eye];
  return {position:feet,yaw:yaw+Math.atan2(-fy,-fx),pitch:Math.atan2(-fz,Math.hypot(fx,fy))};
}

export function finishSeat(s,step,action) {
  const initial=hud(s).vehicle;
  assert(action.includes(initial?.motor_action),"expected "+action+" on "+JSON.stringify(initial));
  let ticks=0;
  while(hud(s).vehicle?.motor_action!=null && ticks++<120)step();
  assert(ticks>1 && ticks<=120,initial.id+" invalid motor duration "+ticks);
  return ticks;
}
