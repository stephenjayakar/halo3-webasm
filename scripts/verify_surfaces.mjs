import assert from "node:assert/strict";
import { buffer, json } from "./wasm_test.mjs";
import { decodeSky, scrollSky, samplePeriodic } from "../web/src/sky.js";
import { decodeSurfaces, surfaceOffsets } from "../web/src/surfaces.js";

for (const level of ["guardian","valhalla"]) {
  const meta = json(level+"_meta.json");
  const sky = await decodeSky(buffer(level+"_sky.bin"),buffer(level+"_sky_render.bin"));
  const surfaces = await decodeSurfaces(buffer(level+"_surfaces.bin"),meta.materials.length);
  assert.equal(sky.triangles,level==="guardian" ? 23497 : 3622);
  assert.equal(sky.painted.length,level==="guardian"?5:8);
  for(const i of sky.painted){
    const mesh=sky.meshes[i];
    assert.equal(mesh.colors.length,mesh.vCount*3);
    assert(mesh.colors.every(v=>Number.isFinite(v)&&v>=0));
  }
  if(level==="guardian"){
    const dome=sky.meshes[sky.regions.indexOf(100)];
    assert.equal(dome.vCount,2625);
    assert.equal(dome.tCount,5120);
    assert(Math.min(...dome.colors)<.001 && Math.max(...dome.colors)===1);
  }
  assert.equal(sky.probe.length,33);
  assert(sky.probe.every(Number.isFinite));
  assert.equal(sky.layers.length,level==="guardian" ? 6 : 27);
  assert.equal(sky.meshes.length,sky.regions.length);
  let animated=0;
  const seen=new Set();
  for (const mesh of sky.meshes) {
    assert(mesh.indices.every(i=>i>=0 && i<mesh.vCount));
    assert(mesh.positions.every(Number.isFinite) && mesh.normals.every(Number.isFinite));
    assert(mesh.uvs.every(Number.isFinite));
    assert.equal(mesh.tCount,mesh.runs.reduce((t,r)=>t+r.triCount,0));
    for (const run of mesh.runs) {
      const m = sky.materials[run.material];
      seen.add(m.name);
      assert(m.samples[0] || m.name==="skydome_dark" && m.albedo===2 && mesh.colors);
      assert([0,1,3].includes(m.blend));
      for (const slot of m.samples) {
        if (!slot) continue;
        const image = sky.layers[slot.index];
        assert.equal(image.pixels.length, image.width*image.height*4);
        assert(image.pixels.some(x=>x>0));
        if (slot.scroll.length) {
          const uv=slot.uv.slice();
          scrollSky(uv,0,slot.scroll,1.5,sky.periodic);
          assert(uv.every(Number.isFinite));
          assert.notDeepEqual(uv,slot.uv);
          animated++;
        }
      }
    }
  }
  assert(animated > 0);
  assert(seen.has(level==="guardian" ? "guardian_canopy" : "mountains_snow"));
  const {params,columns,textures,offsets,functions,pixels,size} = surfaces;
  assert(params.every(Number.isFinite));
  const row = (i,j) => params.subarray((i*columns+j)*4,(i*columns+j+1)*4);
  const channel = (i,slot,c) => {
    const layer=row(i,slot)[2];
    assert(layer>=0 && layer<textures.length);
    const n=size*size*4;
    return pixels.subarray(layer*n,layer*n+n).filter((_,j)=>j%4===c);
  };
  let cutout=0, emit=0;
  for (let i=0; i<meta.materials.length; ++i) {
    const m=meta.materials[i];
    const [test,blend,gain]=row(i,5);
    assert([0,1,3,5].includes(blend));
    for (let j=0; j<5; ++j) {
      const [,,texture,shift] = row(i,j);
      assert(texture>=-1 && texture<textures.length && offsets[shift]);
    }
    if (test) {
      const alpha=channel(i,0,3);
      assert(alpha.some(a=>a<32) && alpha.some(a=>a>=128), m.name);
      cutout++;
    }
    if (gain>0) {
      assert(m.emissive);
      assert(channel(i,3,0).some(a=>a>0), m.name);
      emit++;
    }
    if (m.name==="guardian_railings_a") {
      assert.equal(gain,11);
      const mask=channel(i,3,0);
      assert(mask.filter(v=>v<8).length>mask.length*.85 && mask.some(v=>v>=100));
    }
    if (m.name==="riverworld_rock") {
      assert.deepEqual([...row(i,0).subarray(0,2)],[22,22]);
      assert.deepEqual([...row(i,1).subarray(0,2)],[122,122]);
    }
  }
  assert.equal(cutout,level==="guardian" ? 1 : 3);
  assert.equal(emit,level==="guardian" ? 17 : 6);
  const values = t => surfaceOffsets(offsets,functions,t,new Float32Array(offsets.length*2));
  assert.notDeepEqual(values(0),values(1.25));
  for (const [k,table] of Object.entries(functions)) {
    assert.equal(table.length,1024);
    assert.equal(samplePeriodic(table,0,Number(k)),table[0]/255);
    assert.equal(samplePeriodic(table,28,Number(k)),table[0]/255);
  }
  await assert.rejects(decodeSurfaces(buffer(level+"_surfaces.bin"),meta.materials.length+1),/match/);
  console.log(level,sky.triangles,"sky triangles,",textures.length,"surface bitmaps,",cutout,"cutouts,",emit,"emissive materials");
}
