import assert from "node:assert/strict";
import {buffer,frame,hud,json,loadSim} from "./wasm_test.mjs";
import {decodePlasma,samplePlasma} from "../web/src/plasma.js";

const {meta,pixels}=await decodePlasma(buffer("plasma.bin"));
const materials=json("models_manifest.json").materials;
const timed=json("sandbox_data.json").weapons;
const entries=Object.entries(meta.materials);
assert.equal(entries.length,18);
assert.deepEqual(meta.thinness,[4,16,32]);
assert.equal(meta.layers.length,20);
assert.equal(meta.side,512);
for (const table of Object.values(meta.tables)) {
  assert.equal(table.length,1024);
  assert.ok(table.every(Number.isFinite));
  assert.ok(Math.max(...table)>Math.min(...table));
}
const side2=meta.side**2;
for (let i=0;i<meta.layers.length;i++) {
  const layer=pixels.subarray(i*side2,(i+1)*side2);
  assert.ok(layer.some(x=>x>0),meta.layers[i][0]);
  if (!layer.every(x=>x===255)) assert.ok(layer.some(x=>x!==layer[0]));
}
const sample=(row,t,on=true,hp=1)=>samplePlasma(meta,row,t,on,hp,new Float32Array(28));
for (const [i,row] of entries) {
  assert.equal(row.name,materials[i].name);
  if (row.name === "bubbleshield_physical") {
    assert.deepEqual(materials[i].options,[0,1,1,0,0,0,1]);
    assert.equal(row.blend,1);
    assert.deepEqual(row.edge,[0,0,0,-2.5,1/255,1/255,1/255,1]);
    assert.equal(sample(row,0)[3],0);
    assert.ok(sample(row,0.3)[3] > 0 && sample(row,0.3)[3] < 0.2);
    assert.equal(sample(row,1)[3], Math.fround(0.2));
    assert.ok(row.simple.every(c => c > 0 && c * sample(row,1)[3] * row.edge[4] < 0.00011));
    continue;
  }
  if (materials[i].shader.endsWith(".shader_halogram")) {
    assert.deepEqual(materials[i].options,[0,3,1,0,0,0,1]);
    assert.equal(row.blend,1);
    assert.equal(row.albedo,false);
    assert.deepEqual(row.edge,[0,0,4/255,3,151/255,218/255,1,1]);
    assert.equal(sample(row,0)[3],3);
    assert.equal(sample(row,4)[6],0.5);
    assert.equal(sample(row,3)[11],0.5);
    assert.deepEqual(sample(row,24),sample(row,0));
  } else {
    assert.equal(materials[i].options[6],3);
    assert.equal(row.blend,materials[i].options[7]);
  }
  const a=sample(row,0);
  for (const t of [0,0.1,1/30,1,4,299.5,599.5]) {
    const data=sample(row,t);
    assert.ok(data.every(Number.isFinite),row.name);
    assert.deepEqual(Array.from(data.slice(0,3)),row.textures);
    assert.ok(data[3]>=0);
    assert.deepEqual([data[19],data[23],data[27]],meta.thinness);
    assert.deepEqual(sample(row,t),data);
    const many=new Float32Array(28*4).fill(-11);
    samplePlasma(meta,row,t,true,1,many,3*28);
    assert.ok(many.slice(0,84).every(x=>x===-11));
    assert.deepEqual(many.slice(84),data);
  }
  assert.ok(a.slice(16).some((v,i)=>i%4!==3 && v>0),row.name);
}
const find=name=>entries.find(([,v])=>v.name===name)[1];
const blade=find("energy_blade");
assert.equal(sample(blade,1,false)[3],0);
assert.equal(sample(blade,1,true)[3],1);
assert.notEqual(sample(blade,1)[10],sample(blade,2)[10]);
assert.deepEqual(sample(blade,0),sample(blade,60));
assert.notDeepEqual(sample(find("cov_battery_illum_core"),10,true,1),
                    sample(find("cov_battery_illum_core"),10,true,0.2));

const s=await loadSim();
const yaw=frame(s).cam[3];
const id=Object.keys(timed).indexOf("energy_blade");
const duration=Math.round(meta.blade_turn_on*30);
assert.equal(duration,21);
assert.ok(id>=0);
for (let t=1;t<=duration+30;t++) {
  s.sim_set_player_input(0,0,yaw,0,0,0,t===1?id:-1,-1);
  s.sim_step(1/30);
  const state=hud(s);
  assert.equal(state.player.weapon_id,"energy_blade");
  assert.equal(state.tick,t);
  assert.equal(state.player.powered_items&1,Number(t>duration));
  assert.equal(sample(blade,t/30,!!(state.player.powered_items&1))[3],Number(t>duration));
}
console.log("verify_plasma OK",entries.length,"materials,",meta.layers.length,
            "channels, activation tick",duration+1,"and 60-second UV period");
