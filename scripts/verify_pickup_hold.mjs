// Release WASM interaction tests on a flat floor with actual Valhalla item tags.
import assert from 'node:assert/strict';
import {loadSim,frame,hud,json} from './wasm_test.mjs';
import {floor} from './vehicle_fixture.mjs';
import {BTN} from '../web/src/input.js';
const tags=json("sandbox_data.json"), ids=Object.keys(tags.weapons);
async function testLevel(items=[["battle_rifle",.29],["sniper_rifle",.45]]){
 const map=json("valhalla_meta.json");
 map.spawns=[{...map.spawns[0],kind:"slayer_initial_spawn_point",position:[0,0,.02],yaw:0}];
 map.weapons=items.map(([id,x,y=0])=>({...map.weapons[0],id,position:[x,y,.15],rotation:[0,0,0],respawn:30}));
 map.vehicles=[]; map.lifts=[];map.crates=[];map.equipment=[];map.kill_drop_top_z=-30;
 const s=await loadSim("valhalla",0,0,117,map,floor());
 const step=(b=0,fwd=0,give=-1)=>{
   s.sim_set_player_input(fwd,0,0,-.55,b,0,give,-1);
   assert.equal(s.sim_step(1/30),1);
   return hud(s);
 };
 for(let t=0;t<6;t++)step();
 return {s,step};
}

const ar="assault_rifle", br="battle_rifle", sniper="sniper_rifle";
const equipped = h => h.player.weapon_id;
function action(s){
 const {u,f}=frame(s);
 return f[u+28];
}
function expectSwitch(s, step, from, to) {
 const duration=tags.weapons[from].action_frames.combat_put_away[0];
 for(let i=0;i<duration;i++){
  const h=step(i===0?BTN.SWAP_WEAPON:BTN.FIRE_PRIMARY);
  assert.equal(equipped(h),from,"weapon changed before put_away finished");
  assert.equal(action(s),2,"put_away must cover every frame including its last one");
  assert.equal(h.player.mag,h.weapon.mag_max,"fired during put_away");
 }
 assert.equal(equipped(step()),to);
 assert.equal(action(s),1,"ready must follow put_away");
}

{
 const {s,step}=await testLevel();
 // The closer BR loses to the better aligned rifle in players.cpp.
 assert.match(hud(s).pickup_prompt,/Sniper Rifle/);
 const key=t=>step(s.sim_key_interactions(t,-1,0));
 for (const ms of [-1,0,60,99,-1,0,99]) assert.equal(equipped(key(ms)),ar);
 assert.equal(equipped(key(100)),sniper);
 assert.match(hud(s).pickup_prompt,/Battle Rifle/);
 for(const ms of [133,460,900,-1,0,99]) assert.equal(equipped(key(ms)),sniper);
 assert.equal(equipped(key(100)),br);
 key(-1);
 expectSwitch(s,step,br,"magnum");
 expectSwitch(s,step,"magnum",br);
}
{
 const {s,step}=await testLevel();
 s.sim_clear_pad();
 const rb=0x200; // Recon
 const pad=(mask,dt)=>s.sim_pad_sample(mask,0,0,dt,0);
 for(const dt of [1,20,50,28]){
  const b=pad(rb,dt);
  assert.equal(b&BTN.INTERACT_PICKUP,0);
  assert.equal(equipped(step(b)),ar);
 }
 const atLimit=pad(rb,1);
 assert.ok(atLimit&BTN.INTERACT_PICKUP);
 assert.equal(equipped(step(atLimit)),sniper);
 for(let n=0;n<30;n++)assert.equal(equipped(step(pad(rb,33))),sniper);
 step(pad(0,33));
 assert.equal(equipped(step(pad(rb,100))),br);
}
{
 const {s,step}=await testLevel([[br,1.65]]);
 const b=ms=>s.sim_key_interactions(ms,-1,0);
 assert.equal(equipped(step(b(100))),ar);
 assert.equal(hud(s).pickup_prompt,null);
 for(let i=1;i<=30 && equipped(hud(s))===ar;i++) step(b(100+33*i),1);
 assert.equal(equipped(hud(s)),br,"failed interaction incorrectly consumed held input");
}
{
 const {s,step}=await testLevel([["smg",.38]]);
 step(0,0,ids.indexOf("plasma_pistol"));
 for(let n=0;n<25;n++) step();
 const dual=t=>step(s.sim_key_interactions(-1,t,1));
 assert.ok(!dual(99).dual_weapon);
 assert.equal(dual(100).dual_weapon.id,"smg");
 assert.equal(action(s),12,"action on wrong hand");
 for(let n=1;n<=25;n++)assert.equal(dual(100+33*n).dual_weapon.id,"smg");
 dual(-1);
 const single=step(BTN.SWAP_WEAPON);
 assert.ok(!single.dual_weapon);
 assert.equal(equipped(single),"plasma_pistol");
}
{
 const {s,step}=await testLevel([["plasma_rifle",.38]]);
 const [frames,,,interrupt]=tags.weapons.plasma_rifle.action_frames.ready;
 assert.deepEqual([frames,interrupt],[20,15]);
 for(let n=0;n<=interrupt;n++){
  const h=step((n===0?s.sim_key_interactions(100,-1,0):0)|BTN.FIRE_PRIMARY);
  assert.equal(equipped(h),"plasma_rifle");
  if(n<interrupt)assert.equal(h.weapon.heat,0,"trigger accepted before keyframe 4");
  else assert.ok(h.weapon.heat>0,"input did not unlock on keyframe 4");
 }
}
{
 const support="machinegun_turret";
 const {s,step}=await testLevel([[support,.38]]);
 for(let n=0;n<tags.weapons[ar].action_frames.combat_put_away[0];n++){
  assert.equal(equipped(step(s.sim_key_interactions(100+33*n,-1,0))),ar);
  assert.equal(action(s),2);
 }
 assert.equal(equipped(step()),support);
 for(let n=0;n<30;n++) step();
 assert.equal(equipped(step(BTN.SWAP_WEAPON)),ar);
 step();
 expectSwitch(s,step,ar,"magnum");
 expectSwitch(s,step,"magnum",ar);
}
console.log("Pickup holds OK: E/V and Recon 99/100 ms, suppression, reach retry, aim priority, KF4, put-away, dual and support slots");
