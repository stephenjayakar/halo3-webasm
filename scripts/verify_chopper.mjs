import assert from "node:assert/strict";
import {spawn,defs} from "./vehicle_fixture.mjs";
import {hud} from "./wasm_test.mjs";
import {BTN} from "../web/src/input.js";

const close=(x,y,e=1e-4)=>assert(Math.abs(x-y)<e,`${x} != ${y}`);
const diff=(a,b)=>Math.max(...a.map((x,i)=>Math.abs(x-b[i])));
const check=async(fn,grade=0,altitude=.35)=>{
  const test=await spawn("brute_chopper",grade,altitude);
  try {return await fn(test);} finally{test.h.dispose();}
};

// 1. Definition & cache-verified parameter checks.
const def=defs.find(d=>d.id==="brute_chopper");
assert(def&&def.kind==="chopper","missing brute_chopper definition");
assert(def.chopper,"missing processed chopper definition");
assert((def.unit_flags&(1<<28))!==0,"chopper unit boost flag (bit 28) unset");
assert.equal(def.wheels.length,2);
assert.equal(def.chopper.anti_gravity_points.length,2);
assert.equal(def.chopper.friction_node_positions.length,2);
assert.equal(def.suspension.length,2);
close(def.chopper.steering_control[0],3*Math.PI/180,1e-5);
close(def.chopper.forward_slip_velocity,Math.PI,1e-5);
close(def.chopper.physics[9],1,1e-5);
close(def.boost_params[0],6,1e-5);
close(def.boost_params[1],.05,1e-5);
close(def.boost_params[2],.6,1e-5);
close(def.boost_params[3],.1,1e-5);
close(def.boost_params[4],3,1e-5);

// 2. Airborne -> ground contact, resting pose, forward/reverse, 120 Hz wheel spin,
//    steering animation, banking into turns, braking, and non-interaction at rest.
await check(({step,run,pose})=>{
  const airborne=step();
  assert.equal(airborne[42],0,"expected airborne on tick 1");
  assert(airborne.slice(26,28).every(v=>v===0));
  const extended=pose().bones.slice();

  const settled=run(80);
  assert.equal(settled[42],3,"both front friction points should contact flat floor");
  assert(settled.slice(26,28).every(v=>v>0&&v<1),"suspension should compress at rest");
  close(settled[26],settled[27],.015);
  assert(Math.hypot(settled[6],settled[7])<.15,"resting chopper should stay stationary");
  assert(Math.abs(settled[5])<.04,"resting chopper should stay upright");
  assert(diff(extended,pose().bones)>.02,"resting suspension should deform rig");

  // Non-interaction: idle ticks preserve heading, roll, and rest position.
  const idle=run(30);
  close(idle[0],settled[0],.05);
  close(idle[1],settled[1],.05);
  close(idle[3],settled[3],.02);
  assert(Math.abs(idle[5])<.04);

  // Forward acceleration & 120 Hz wheel ground_speed interpolation.
  const ahead=run(60,0,1);
  assert(ahead[6]>2.5&&ahead[0]>2&&ahead[44]===1,"chopper forward drive");
  assert(Math.abs(ahead[3])<.08&&Math.abs(ahead[5])<.08,"straight drive should not yaw or bank");
  let lastPhase=ahead[24],wheelSteps=0;
  for(let i=0;i<60;i++){
    const r=step(0,1,0,0,0,1/120);
    if(Math.abs(r[24]-lastPhase)>1e-5)wheelSteps++;
    lastPhase=r[24];
  }
  assert.equal(wheelSteps,60,"wheel ground_speed must interpolate smoothly at 120 Hz");

  // Braking (BTN.JUMP) decelerates from cruise speed.
  const braked=run(55,BTN.JUMP,0);
  assert(Math.hypot(braked[6],braked[7])<.4,"braking should stop chopper");

  // Reverse drive & gear 0.
  const back=run(75,0,-1);
  assert(back[6]<-.5&&back[44]===0,"chopper reverse drive");
  console.log("chopper drive contacts",settled[42].toString(2),"fwd/rev",ahead[6].toFixed(3),back[6].toFixed(3));
});

// 3. Steering, turn rate at low vs high speed, and banking into turns.
await check(async ({run,pose})=>{
  run(80);
  const straightBones=pose().bones.slice();

  // Low-speed turn: build mild speed then steer left toward 1.2 rad.
  run(12,0,1,0);
  const lowStart=run(1,0,1,0);
  const midSteer=run(6,0,1,1.2);
  assert(midSteer[19]>.3,"wheel_position should steer left");
  assert(diff(pose().bones,straightBones)>.05,"steering should animate chopper fork");
  const lowTurn=run(10,0,1,1.2);
  const lowYaw=lowTurn[3]-lowStart[3];
  assert(lowYaw>.15,"chopper should yaw left under low-speed steering");

  // High-speed turn: accelerate straight, then steer left and observe banking + yaw rate.
  const testHigh=await spawn("brute_chopper",0,.35);
  try{
    testHigh.run(80);
    testHigh.run(60,0,1,0);
    const highStart=testHigh.run(1,0,1,0);
    let maxSteerFrac=0,minRoll=0,maxWz=0;
    let highTurn=highStart;
    for(let i=0;i<20;i++){
      highTurn=testHigh.step(0,1,1.2);
      maxSteerFrac=Math.max(maxSteerFrac,highTurn[46]);
      minRoll=Math.min(minRoll,highTurn[5]);
      maxWz=Math.max(maxWz,highTurn[11]);
    }
    const highYaw=highTurn[3]-highStart[3];
    assert(highYaw>.5&&maxWz>1.5,"high-speed steering should produce strong yaw rate");
    assert(maxSteerFrac>.5,"banking steering_fraction should rise during turn");
    assert(minRoll<-.1,"chopper should bank (roll left) into a left turn");
    console.log("chopper turn lowYaw/highYaw/maxWz/bankFrac/minRoll",
      lowYaw.toFixed(3),highYaw.toFixed(3),maxWz.toFixed(3),maxSteerFrac.toFixed(3),minRoll.toFixed(3));
  }finally{testHigh.h.dispose();}
});

// 4. Boost: forced forward throttle with zero stick, surge velocity, decay,
//    dead-time lockout (non-interaction), and re-trigger after cooldown.
await check(({s,run,step})=>{
  run(80);
  const base=run(45,0,1);
  const cruiseSpeed=base[6];

  // Trigger boost with zero forward stick; vehicle_update_boost forces throttle forward.
  const boostActive=run(6,BTN.BOOST,0);
  assert(boostActive[47]>.8,"boost fraction should ramp to peak");
  assert.equal(hud(s).vehicle?.boosting,true,"HUD should report boosting");
  const boostPeak=run(14,BTN.BOOST,0);
  assert(boostPeak[6]>cruiseSpeed+2.0,"boost should surge forward past cruise speed");

  // Continue holding BTN.BOOST past peak+decay (0.05+0.60+0.10 = 0.75s = 22.5 ticks):
  // boost must drop to 0 and stay locked out during the 3.0s dead time.
  const afterDecay=run(12,BTN.BOOST,0);
  assert.equal(afterDecay[47],0,"boost should expire after peak+decay");
  assert.equal(hud(s).vehicle?.boosting,false,"HUD boosting should clear during dead time");
  const midCooldown=run(30,BTN.BOOST,0);
  assert.equal(midCooldown[47],0,"holding boost during dead time must not re-trigger");

  // Release and wait out the remaining dead time (> 3.0s total = 90 ticks), then boost again.
  run(75,0,0);
  const reboost=run(3,BTN.BOOST,0);
  assert(reboost[47]>.5,"boost should re-trigger after dead time expires");
  console.log("chopper boost cruise/peak/reboostFrac",
    cruiseSpeed.toFixed(3),boostPeak[6].toFixed(3),reboost[47].toFixed(3));
});

// 5. Unoccupied vs occupied rear anti-gravity resting pose.
await check(({run})=>{
  const occupied=run(80);
  // Exit vehicle: rear anti-gravity loses throttle_scale so tail drops and nose pitches up.
  run(1,BTN.INTERACT_PICKUP,0);
  const unoccupied=run(60,0,0);
  assert.equal(unoccupied[42],3,"unoccupied chopper front tires remain grounded");
  assert(unoccupied[2]<occupied[2]-.05&&unoccupied[4]>occupied[4]+.1,
    "unoccupied chopper tail should drop when anti-grav powers down");
  console.log("chopper pose occupied/unoccupied pitch,z",
    occupied[4].toFixed(3),occupied[2].toFixed(3),unoccupied[4].toFixed(3),unoccupied[2].toFixed(3));
});

// 6. Incline resting + climbing (10% grade).
await check(({run})=>{
  const stopped=run(80);
  assert.equal(stopped[42],3,"grounded on 10% incline");
  assert(Math.hypot(stopped[6],stopped[7])<.25,"parked chopper should hold on 10% incline");
  const climbed=run(65,0,1);
  assert(climbed[42]===3&&climbed[0]>5&&climbed[2]>.5,"chopper should climb 10% incline");
  console.log("chopper incline x/z",climbed[0].toFixed(3),climbed[2].toFixed(3));
},.1);

console.log("Chopper passed: definition, rest pose, occupied/unoccupied antigrav, drive, 120 Hz wheel, braking, reverse, steering, banking, boost lifecycle, incline");
