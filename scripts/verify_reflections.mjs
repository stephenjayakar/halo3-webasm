import assert from "node:assert/strict";
import { deflateSync,inflateSync } from "node:zlib";
import { bytes, buffer, json } from "./wasm_test.mjs";
import { decodeReflections, selectProbe, clusterAt, ProbeSample, decodeBc3 } from "../web/src/reflections.js";
import { decodeMaterialInputs, materialTable } from "../web/src/model_materials.js";

const model=json("models_manifest.json");
const lights=await decodeMaterialInputs(buffer("model_lighting.bin"));
assert.deepEqual(lights.cubes.map(c=>[c.w,c.curve]),[[128,1],[64,0],[64,0]]);
assert.equal(lights.glossy.length,3*32*32*4);
assert.ok(lights.glossy.every(bits=>(bits&0x7c00)!==0x7c00));
assert.ok(lights.glossy.some(bits=>bits>32768));
const table=materialTable(model,lights.cubes);
const {materials}=model, stride=materials.length*4;
const material=(id,row)=> {
  const idx=materials.findIndex(m=>m.name===id);
  assert.ok(idx>=0);
  return [...table.slice(idx*4+row*stride,idx*4+row*stride+4)].map(n=>Number(n.toFixed(5)));
};
assert.deepEqual(material("assault_rifle",0),[.75,.5,.3,.75]);
assert.deepEqual(material("battle_rifle_lens",0),[.5,3,.1,.5]);
assert.deepEqual(material("hammer",0),[1,.5,.2,.75]);
assert.equal(material("assault_rifle_rubber",1)[2],0);
assert.equal(material("efp_mp_arms_rubber",0)[3],0);
assert.deepEqual(material("needler_blue",5),[1,30,.2,0]);
assert.equal(material("needler_blue",3)[3],3);
assert.equal(material("energy_blade_handle",5)[1],10);
for (const m of materials.filter(m=>["compass","tens","ones","display"].includes(m.name))) {
  assert.equal(m.options[7],1);
  assert.equal(m.self_illum_intensity,3);
  assert.equal(m.options[6],["display","compass"].includes(m.name)?8:1);
}

// Exercise all four color selectors and both alpha modes, including selectors
// that cross a byte boundary. This catches the non-S3TC fallback in Node.
for (const [lo,hi,expected] of [[0,255,[0,255,51,102,153,204,0,255]],[255,3,[255,3,219,183,147,111,75,39]]]) {
  const block=new Uint8Array([lo,hi,0,0,0,0,0,0,0,248,31,0,228,228,228,228]);
  for (let i=0;i<16;i++) {
    const h=2+Math.floor(i*3/8),value=(i%8)<<(i*3%8);
    block[h]|=value;block[h+1]|=value>>8;
  }
  const pixels=decodeBc3(block,4);
  for (let i=0;i<16;i++) {
    const rgb=[[255,0,0],[0,0,255],[170,0,85],[85,0,170]][i%4];
    assert.deepEqual([...pixels.subarray(i*4,i*4+4)],[...rgb,expected[i%8]]);
  }
}
const biped=json("sandbox_data.json").biped;
let tested=0, faces=0;
for (const [map,num,initial] of [["guardian",26,[20,3,3,20,3,20]],["valhalla",55,[43,1,1,43,1,43]]]) {
  const key=map+"_reflections.bin";
  const pack=await decodeReflections(buffer(key));
  assert.equal(pack.cubes.length,num);
  assert.equal(pack.groups.length,26);
  assert.equal(clusterAt(pack,[1e6,1e6,1e6]),-1);
  assert.ok(pack.planes.every(Number.isFinite));
  for (const probe of pack.groups.flat()) {
    assert.equal(selectProbe(pack,probe.point)?.index,probe.index);
    assert.equal(selectProbe(pack,[1e6,1e6,1e6],probe),probe);
  }
  const eyes=json(map+"_meta.json").spawns.map(({position:[x,y,z]})=>
    [x,y,z+biped["standing camera height"]]);
  const selected=eyes.map(p=>selectProbe(pack,p)?.index);
  assert.deepEqual(selected.slice(0,6),initial);
  assert.ok(selected.every(Number.isInteger));
  tested+=eyes.length;
  for (const cube of pack.cubes) {
    assert.equal(cube.at(-1).side,32);
    for (const level of cube) {
      for (const face of level.faces) {
        const pixels=decodeBc3(face,level.side);
        assert.equal(pixels.length,level.side*level.side*4);
        assert.ok(pixels.some((a,i)=>i%4===3 && a>0));
        faces++;
      }
    }
  }
  const sample=new ProbeSample(), radius=biped["bounding radius"];
  sample.update(pack,eyes[0],0,radius);
  sample.update(pack,eyes[1],1/30,radius);
  assert.equal(sample.current.index,selected[1]);
  assert.equal(sample.last.index,selected[0]);
  assert.equal(sample.blend,.1);
  sample.update(pack,eyes[1],1/30,radius);
  assert.equal(sample.blend,.1);
  for (let frame=1;frame<=120;frame++) sample.update(pack,eyes[1],1/30+frame/120,radius);
  assert.equal(sample.blend,1);
  const corrupt=inflateSync(bytes(key));
  corrupt.writeInt32LE(0,24);
  await assert.rejects(decodeReflections(deflateSync(corrupt)),/partition/);
}
// Verify the native 0.1 tolerance at an exact distance tie and near the boundary.
const a={index:0,point:[0,0,0],cluster:0}, b={index:1,point:[2,0,0],cluster:0};
const fixture={nodes:[0,-2,-2],planes:[0,0,1,0],groups:[[a,b]]};
assert.equal(selectProbe(fixture,[1,0,0]),a);
assert.equal(selectProbe(fixture,[1.04,0,0],a),a);
assert.equal(selectProbe(fixture,[1.06,0,0],a),b);
console.log("verify_reflections OK:",tested,"spawns, 81 dynamic cubes,",faces,
  "decoded BC3 faces, 3 static cubes, 3 glossy LUTs, both material models");
