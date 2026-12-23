// Exercise the actual interleaved WASM/Havok host at common and fractional
// display rates. Compare the seat and camera to the presented chassis, not
// to a second approximation of the vehicle controller.
import assert from "node:assert/strict";
import {spawn} from "./vehicle_fixture.mjs";
import {frame,hud} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";

const diff=(a,b)=>Math.hypot(...a.map((v,i)=>v-b[i]));
const wrap=x=>Math.atan2(Math.sin(x),Math.cos(x));
function point(m,p) {
  return [0,1,2].map(i=>m[12+i]+m[i]*p[0]+m[i+4]*p[1]+m[i+8]*p[2]);
}
function longitudinal(v) {
  const body=v.h.vehicles.values().next().value.body;
  return v.h.hp.HP_Body_GetLinearVelocity(body)[1][0]*.328;
}
// Independent scalar reduction of following_camera_display_velocity and
// following_camera_update_acceleration for the straight-line test below.
// With yaw=pitch=0 the forward axis is world X and fully aligned.
function cameraOffset(v,ticks,dt,driver) {
  if(ticks){
    const next=longitudinal(v);
    v.oldSpeed=ticks===1?v.newSpeed:next;
    v.newSpeed=next;
  }
  const t=v.s.sim_display_fraction();
  const speed=v.oldSpeed+(v.newSpeed-v.oldSpeed)*t;
  const [scale,magnitude,exponent,max,aligned]=driver.acceleration;
  const value=-Math.sign(speed)*Math.min(max,magnitude*Math.abs(scale*speed)**exponent)*aligned;
  const limit=driver.acceleration[18]*dt;
  v.offset=value===0?0:(v.offset??value)+Math.min(limit,Math.max(-limit,value-(v.offset??value)));
  return v.offset;
}
function sample(v,dt,yaw=0,pitch=0) {
  v.s.sim_set_player_input(1,0,yaw,pitch,0,0,-1,-1);
  const ticks=v.h.step(dt,[]);
  const {cam,f,h,u}=frame(v.s);
  const m=v.pose().mat;
  const body=Array.from(m.subarray(12,15));
  const rider=Array.from(f.subarray(u,u+3));
  const driver=v.d.seats.find(s=>s.driver);
  const travel=v.newSpeed===undefined?0:cameraOffset(v,ticks,dt,driver);
  return {body,rider,cam:Array.from(cam.subarray(0,5)),ticks,
    seat:point(m,v.d.seats.find(s=>s.driver).pos),
    arm:cam[0]-point(m,driver.anchor)[0]-travel,yaw:f[h[19]+16],pitch:f[h[19]+17]};
}

let maxSeat=0,maxArm=0,maxAim=0;
for (const hz of [60,90,120,144,165,240]) {
  const v=await spawn("warthog");
  try {
    v.run(64,0,1);
    v.newSpeed=longitudinal(v);
    sample(v,1/30);
    let last, repeated=0,steps=0;
    for(let j=0;j<hz;j++) {
      const p=sample(v,1/hz);
      steps+=p.ticks;
      if (last) {
        if(diff(p.body,last.body)<1e-6) repeated++;
        maxArm=Math.max(maxArm,Math.abs(p.arm-last.arm));
      }
      maxSeat=Math.max(maxSeat,diff(p.rider,p.seat));
      last=p;
    }
    assert.equal(steps,30,"authoritative ticks at "+hz);
    assert.equal(repeated,0,"frozen chassis at "+hz);
    // Cross a two-tick boundary and inspect every subframe immediately after.
    let p=sample(v,.025);
    for(let j=0;j<14;j++) {
      const n=sample(v,j?1/hz:.05);
      if (!j) assert.equal(n.ticks,2);
      maxArm=Math.max(maxArm,Math.abs(n.arm-p.arm));
      maxSeat=Math.max(maxSeat,diff(n.rider,n.seat));
      p=n;
    }
  } finally {v.h.dispose();}
}

for (const hz of [144,240]) {
  const v=await spawn("scorpion");
  try {
    // Sample freely aimed turret motion after the driver has finished entering.
    v.run(80);
    let last=null;
    for(let j=0;j<hz*2;j++) {
      const p=sample(v,1/hz,j/hz*1.85,Math.sin(j/hz*2)*.1);
      if (last) assert(Math.abs(wrap(p.yaw-last.yaw))>1e-4,"stalled turret at "+hz);
      maxAim=Math.max(maxAim,Math.abs(wrap(p.yaw-p.cam[3])),Math.abs(p.pitch-p.cam[4]));
      last=p;
    }
  } finally {v.h.dispose();}
}

// One display hitch must produce the same state as the corresponding
// uninterrupted sequence. A brake edge must not be lost or applied twice.
for(const dt of [.05,.1]){
  const a=await spawn("warthog"),b=await spawn("warthog");
  try {
    for (const v of [a,b]) {v.run(58,0,1);v.step(0,1,.5,0,0,.025);}
    const frames=Math.round(dt*40);
    a.step(BTN.JUMP,1,.95,.1,0,dt);
    b.run(frames,BTN.JUMP,1,.95,.1,0,dt/frames);
    assert.deepEqual([...a.pose().mat],[...b.pose().mat]);
    assert.equal(hud(a.s).tick,hud(b.s).tick);
    const ca=frame(a.s).cam,cb=frame(b.s).cam;
    // On a skipped sample following_camera_display_velocity takes the
    // current velocity for both endpoints. The position can differ only
    // for this one display pass. Aim and all non-position data must match.
    assert.deepEqual([...ca.slice(3)],[...cb.slice(3)]);
    assert(diff([...ca.slice(0,3)],cb)<.01,"skip moved the observer too far");
    const aNext=a.step(0,1,.95),bNext=b.step(0,1,.95);
    assert.deepEqual(aNext,bNext);
    assert.deepEqual([...frame(a.s).cam],[...frame(b.s).cam],"camera divergence survived a fresh tick");
  } finally {a.h.dispose();b.h.dispose();}
}
console.log({maxSeat,maxArm,maxAim});
assert(maxArm<.005,"camera separated from body across a hitch");
assert(maxSeat<.002,"mounted player separated from seat");
assert(maxAim<.0008,"local aim lagged the displayed view");
