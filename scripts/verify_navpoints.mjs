import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { Navpoints } from "../web/src/navpoints.js";
import { observerView,NEAR_CLIP } from "../web/src/projection.js";
import { json } from "./wasm_test.mjs";

const wasm=(await WebAssembly.instantiate(readFileSync(new URL("../web/pkg/h3_sim.wasm",import.meta.url)))).instance.exports;
const meta=json("widgets.json"), nav=new Navpoints();
const eye=[1,2,3], view=new Float32Array(16);
observerView(view,...eye,0,0);
const cam={eye,view,near:NEAR_CLIP,sx:1,sy:2};
const points=[[2,2,3],[3,1,3.25],[3,6,3],[0,2.1,3],[3,6,3],[0,2.1,3]].map((point,id)=>({id,point,show:id<4,arrow:2,icon:6,
  label:"",progress:0,selected:0,alpha:1,scale:1,color:17,text_color:17}));
const rows=nav.project(wasm,cam,1280,720,points);
assert.deepEqual([...rows.slice(5,8)],[640,360,0]);
assert.deepEqual([...rows.slice(13,16)],[960,270,0]);
assert.equal(nav.turns.size,points.length);
for (const i of [2,3]) {
  assert(rows[8*i+7]>0);
  assert(Math.abs(Math.hypot(rows[8*i+5]/640-1,rows[8*i+6]/360-1)-.8)<1e-5);
}
assert.equal(rows[39],1);
assert.equal(rows[47],1);
for (const c of [15,16,17,18,24,25,26,27]) {
  for(const [seq,n] of [[0,20],[1,3]]) for (let i=0;i<n;i++) {
    const rect=meta.rects["nav_"+c+"_"+seq+"_"+i];
    assert(rect?.length===4 && rect.every(v=>v>0));
  }
}
// CHUD stores its tint in linear light. The packed atlas uses sRGB.
const tint = rgb => "#"+rgb.map(n=>Math.round(255*(1.055*(n/255)**(1/2.4)-.055))
  .toString(16).padStart(2,"0")).join("");
assert.equal(meta.navpoints[15],tint([0x4b,0xa0,0xff]));
assert.equal(meta.navpoints[17],tint([0xd8,0x32,0x32]));
const draws=[],texts=[];
const ctx={save(){},restore(){},beginPath(){},rect(){},clip(){},drawImage(...a){draws.push(a.slice(1));}};
const hud={tick:30,round_index:1,navpoints:points,scoreboard:[{player_index:1,name:"Alpha"}]};
points[0].progress=.5;
points[0].distance=30.48;
points[1].selected=.5;
nav.draw(ctx,1280,720,hud,{meta,atlas:{},computeFrame:()=>({unit:1}),
  font:{em:20,width:()=>80,draw:(_,label)=>texts.push(label)}},cam,wasm);
assert.deepEqual(texts,["30.5m","Alpha"]);
assert.equal(draws.length,6);
assert.deepEqual(draws[0].slice(0,4),meta.rects.nav_17_1_2);
assert.deepEqual(draws[1].slice(0,4),meta.rects.nav_17_0_6);
assert.equal(draws[0][4]+draws[0][6]*.5,640);
assert.equal(draws[0][5]+draws[0][7],360);
assert.equal(draws[1][5]+draws[1][7],draws[0][5]-20);
nav.draw(ctx,1280,720,{navpoints:[]},{},cam,wasm);
assert.equal(nav.turns.size,0);
console.log("PASS CHUD navpoint projection, behind-camera and 80% ellipse, 184 skin sprites and marker labels.");
