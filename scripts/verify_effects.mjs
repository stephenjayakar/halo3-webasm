import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PROJECTILE_STRIDE } from "../web/src/packs.js";
import { Effects, REPLACED_EFFECTS } from "../web/src/effects.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

const effectsDef = JSON.parse(readFileSync(path.join(assetsDir, "effects.json"), "utf8"));
const guardianMeta = JSON.parse(readFileSync(path.join(assetsDir, "guardian_meta.json"), "utf8"));
const valhallaMeta = JSON.parse(readFileSync(path.join(assetsDir, "valhalla_meta.json"), "utf8"));

const FLOATS_PER_VERT = 11;
const FLOATS_PER_QUAD = FLOATS_PER_VERT * 4;

function assertFiniteQuads(buf, quadCount, label) {
  for (let q = 0; q < quadCount; q++) {
    const base = q * FLOATS_PER_QUAD;
    for (let k = 0; k < FLOATS_PER_QUAD; k++) {
      const v = buf[base + k];
      assert.ok(Number.isFinite(v), `${label} quad ${q} float ${k} not finite: ${v}`);
    }
    const x0 = buf[base], y0 = buf[base + 1], z0 = buf[base + 2];
    const x2 = buf[base + 2 * FLOATS_PER_VERT], y2 = buf[base + 2 * FLOATS_PER_VERT + 1], z2 = buf[base + 2 * FLOATS_PER_VERT + 2];
    const diag = Math.hypot(x2 - x0, y2 - y0, z2 - z0);
    assert.ok(diag > 1e-4 && diag < 500, `${label} quad ${q} degenerate/huge diagonal ${diag}`);
  }
}
function quadMaxWidth(buf, quadCount) {
  let maxW = 0;
  for (let q = 0; q < quadCount; q++) {
    const base = q * FLOATS_PER_QUAD;
    const w0 = Math.hypot(
      buf[base + FLOATS_PER_VERT] - buf[base],
      buf[base + FLOATS_PER_VERT + 1] - buf[base + 1],
      buf[base + FLOATS_PER_VERT + 2] - buf[base + 2]
    );
    const v2 = base + 2 * FLOATS_PER_VERT;
    const v3 = base + 3 * FLOATS_PER_VERT;
    const w1 = Math.hypot(buf[v2] - buf[v3], buf[v2 + 1] - buf[v3 + 1], buf[v2 + 2] - buf[v3 + 2]);
    const w = Math.max(w0, w1);
    if (w > maxW) maxW = w;
  }
  return maxW;
}

// 1. Validate effects.json schema and extracted Halo 3 source data
assert.equal(effectsDef.format, "H3FX2");
const { tags, weapons } = JSON.parse(readFileSync(path.join(assetsDir,"sandbox_data.json"),"utf8"));
const paths = Object.keys(tags).filter(k => k.endsWith(".projectile")).sort();
assert.deepEqual(effectsDef.projectiles.map(p => p.path), paths);
assert.throws(() => new Effects(null, effectsDef, {}), /different builds/);
const id = name => {
  const index = effectsDef.projectiles.findIndex(p => p.name === name);
  assert.notEqual(index, -1, name);
  return index;
};
const plasmaId = name => paths.indexOf(weapons[name].barrels[0].projectile);
const blueId = plasmaId("plasma_rifle"), redId = plasmaId("plasma_rifle_red");
assert.notEqual(blueId, redId);
assert.deepEqual(effectsDef.replaces, REPLACED_EFFECTS);
assert.equal(REPLACED_EFFECTS.lifts, true);
assert.equal(REPLACED_EFFECTS.projectiles, true);
assert.ok(Array.isArray(REPLACED_EFFECTS.vfxKinds) && REPLACED_EFFECTS.vfxKinds.includes(3));

for (const liftId of [
  "holy_light_guardian",
  "man_cannon_guardian_ii",
  "man_cannon_guardian_iii",
  "minilift",
  "man_cannon_river",
]) {
  assert.ok(effectsDef.lifts[liftId], `missing lift def ${liftId}`);
}

// Verify Guardian holy_light golden color and non-underground z offset
const holyDef = effectsDef.lifts.holy_light_guardian;
const holyColor = holyDef.volume.layers[0].colors[0];
assert.ok(holyColor[0] > 0.8 && holyColor[1] > 0.5 && holyColor[2] < 0.3, `expected golden holy_light, got ${holyColor}`);
assert.ok(holyDef.base_z_offset > 0.5, `expected positive holy_light base_z_offset, got ${holyDef.base_z_offset}`);

// Verify Brute Plasma Rifle red bolt vs ordinary blue Plasma Rifle bolt
const blueBolt = effectsDef.projectiles[blueId].events[0].volume.layers;
const redBolt = effectsDef.projectiles[redId].events[0].volume.layers;
assert.equal(blueBolt.length, 2);
assert.equal(redBolt.length, 2);
assert.ok(blueBolt[0].colors[0][2] > 0.8 && blueBolt[0].colors[0][0] < 0.2, "blue plasma bolt is blue");
assert.ok(redBolt[0].colors[0][0] > 0.9 && redBolt[0].colors[0][2] < 0.2, "brute plasma bolt is red");
assert.ok(
  redBolt[1].thickness[1] > blueBolt[1].thickness[1],
  `brute plasma rifle outer halo (${redBolt[1].thickness[1]}) should exceed blue (${blueBolt[1].thickness[1]})`
);

// Verify Covenant explosion medium profile for Guardian battery & power_core_for_stable
const covExpl = effectsDef.explosions.covenant_medium;
assert.ok(covExpl.flash && covExpl.flash.size[0] >= 1.5);
assert.ok(covExpl.fireball.length >= 1, "covenant_medium should have fireball stage");
assert.ok(covExpl.smoke.length >= 1, "covenant_medium should have smoke stage");
assert.ok(covExpl.arcs.length >= 1, "covenant_medium should have electric arcs stage");
assert.ok(effectsDef.explosions.scenery_profiles.battery);
assert.ok(effectsDef.explosions.scenery_profiles.power_core_for_stable);

// 2. Verify geometry generation on BOTH maps across 1P & 3P cameras and multiple timestamps
const fx = new Effects(null, effectsDef);
assert.equal(fx.replaces, REPLACED_EFFECTS);

for (const [mapName, meta] of [
  ["guardian", guardianMeta],
  ["valhalla", valhallaMeta],
]) {
  assert.equal(meta.lifts.length, 4, `${mapName} should have 4 lifts`);
  const anchor = meta.lifts[0].position;
  const cameras = [
    [anchor[0] + 4.0, anchor[1] + 4.0, anchor[2] + 1.6], // 1P side view
    [anchor[0] - 6.5, anchor[1] - 5.0, anchor[2] + 3.2], // 3P elevated view
    [anchor[0], anchor[1], anchor[2] + 12.0],            // top-down axial view
  ];
  for (const camPos of cameras) {
    for (const timeSec of [0.0, 0.35, 2.75]) {
      const stats = fx.buildGeometry({ camPos, timeSec, lifts: meta.lifts });
      assert.equal(stats.liftsRendered, 4, `${mapName} liftsRendered`);
      assert.ok(stats.addQuads > 20, `${mapName} should emit volumetric lift quads, got ${stats.addQuads}`);
      assertFiniteQuads(fx.addVerts, fx.addCount, `${mapName} lifts t=${timeSec}`);
      assertFiniteQuads(fx.alphaVerts, fx.alphaCount, `${mapName} alpha lifts t=${timeSec}`);
    }
  }
}

// 3. Verify Valhalla vehicle force volumes do NOT double lift effects
const valhallaWithoutVehicle = valhallaMeta.lifts.map((l) => ({
  ...l,
  fields: l.fields.filter((fld) => !fld.vehicles),
}));
const vCam = [86, -138, 6];
const statsWithVeh = fx.buildGeometry({ camPos: vCam, timeSec: 1.2, lifts: valhallaMeta.lifts });
const statsNoVeh = fx.buildGeometry({ camPos: vCam, timeSec: 1.2, lifts: valhallaWithoutVehicle });
assert.equal(
  statsWithVeh.totalQuads,
  statsNoVeh.totalQuads,
  `Valhalla vehicle force volumes doubled lift quads: with=${statsWithVeh.totalQuads} without=${statsNoVeh.totalQuads}`
);

// 4. Verify Guardian holy_light_guardian column starts above underground 'up' marker
const holyOnly = guardianMeta.lifts.filter((l) => l.id === "holy_light_guardian");
const holyUpZ = holyOnly[0].fields.find((fld) => fld.phantom["marker name"] === "up").derived_world.marker[2];
fx.buildGeometry({ camPos: [-6, -10, 17], timeSec: 0.5, lifts: holyOnly });
assert.ok(fx.addCount >= 12);
// First two quads are the outer and inner volumetric columns
for (let q = 0; q < 2; q++) {
  const base = q * FLOATS_PER_QUAD;
  const minZ = Math.min(
    fx.addVerts[base + 2],
    fx.addVerts[base + FLOATS_PER_VERT + 2],
    fx.addVerts[base + 2 * FLOATS_PER_VERT + 2],
    fx.addVerts[base + 3 * FLOATS_PER_VERT + 2]
  );
  assert.ok(minZ > holyUpZ + 0.4, `holy_light column quad ${q} started underground: minZ=${minZ}, upZ=${holyUpZ}`);
}

// 5. Verify projectiles (plasma blue vs brute red, attached needle skip, rocket smoke, head-on visibility)
function makeProjFrame(rows) {
  const f = new Float32Array(rows.length * PROJECTILE_STRIDE);
  rows.forEach((row, idx) => f.set(row, idx * PROJECTILE_STRIDE));
  return f;
}

// Equal model tints and radii must still resolve the two different effects.
const blueRow = [5, 0, 2, 4.2, 0, 2, 30, 0, 0, 0.3, 0.72, 1, 0, blueId, -1, 0, 0.06];
const redRow = blueRow.slice();
redRow[13] = redId;
const attachedNeedleRow = [5, 0, 2, 5, 0, 2, 1, 0, 0, 0.824, 0.075, 0.824, 0.0, id("needler_shard"), 10, 0, -1];
const rocketRow = [5, 2, 2, 4.5, 2, 2, 15, 0, 0, 0.937, 0.224, 0.047, 0.11, id("rocket"), -1, 0, 0.1];
const sniperRow = [5, 4, 2, 1.0, 4, 2, 120, 0, 0, 0.8, 0.8, 0.8, 0.075, id("sniper_bullet"), -1, 0, 0.1];
const plasmaGrenadeRow = [5, 6, 2, 4.6, 6, 2, 8, 0, 1, 0.365, 0.388, 1.0, 0.12, id("plasma_grenade"), 12, 0, 0.2];
const flak = effectsDef.projectiles[id("flak_bolt")];
assert.match(fx._resolveProjectileProfile(flak, 0.349).volume.source, /projectile_start[.]/);
assert.match(fx._resolveProjectileProfile(flak, 0.350).volume.source, /projectile[.]/);
const missing = effectsDef.projectiles[id("smg_bullet")];
assert.equal(fx._resolveProjectileProfile(missing, 0.1), null);
for (let i = 0; i < paths.length; ++i) {
  const sample = blueRow.slice();
  sample[13] = i;
  const result = fx.buildGeometry({camPos:[10,-4,2],timeSec:1,f:makeProjFrame([sample]),projCount:1});
  assert.equal(result.projsRendered, 1, paths[i]);
  if (fx.addCount) assertFiniteQuads(fx.addVerts,fx.addCount,paths[i]);
  if (fx.alphaCount) assertFiniteQuads(fx.alphaVerts,fx.alphaCount,paths[i]);
}

// Blue vs Red width check from side view
const projCam = [5, -6, 2];
fx.buildGeometry({ camPos: projCam, timeSec: 1.0, f: makeProjFrame([blueRow]), projsOff: 0, projCount: 1 });
const blueW = quadMaxWidth(fx.addVerts, fx.addCount);
assertFiniteQuads(fx.addVerts, fx.addCount, "blue plasma bolt");

fx.buildGeometry({ camPos: projCam, timeSec: 1.0, f: makeProjFrame([redRow]), projsOff: 0, projCount: 1 });
const redW = quadMaxWidth(fx.addVerts, fx.addCount);
assertFiniteQuads(fx.addVerts, fx.addCount, "red brute plasma bolt");
assert.ok(redW > blueW * 1.4, `red brute bolt width (${redW}) should be wider than blue (${blueW})`);

// Head-on camera test (camera directly ahead along velocity vector)
fx.buildGeometry({ camPos: [15, 0, 2], timeSec: 1.0, f: makeProjFrame([redRow]), projsOff: 0, projCount: 1 });
assert.ok(fx.addCount >= 3, "head-on bolt should still render glowing quads + end cap");
assertFiniteQuads(fx.addVerts, fx.addCount, "head-on bolt");

// Attached needle must emit 0 quads
const needleStats = fx.buildGeometry({
  camPos: projCam,
  timeSec: 1.0,
  f: makeProjFrame([attachedNeedleRow]),
  projsOff: 0,
  projCount: 1,
});
assert.equal(needleStats.totalQuads, 0, "attached needler shard must emit 0 quads");

// Exhaust moved to projectile particle attachments. The legacy projectile
// renderer must draw only the authored vapor layers in the alpha pass.
for (const row of [rocketRow, plasmaGrenadeRow]) {
  const stats = fx.buildGeometry({camPos:projCam, timeSec:1, f:makeProjFrame([row]), projCount:1});
  assert.equal(stats.alphaQuads, 0, "no duplicate projectile smoke");
}
const vaporStats = fx.buildGeometry({camPos:projCam, timeSec:1, f:makeProjFrame([sniperRow]), projCount:1});
assert.equal(vaporStats.alphaQuads, 2, "sniper vapor");
const mixedProjs = makeProjFrame([blueRow, redRow, rocketRow, sniperRow, plasmaGrenadeRow]);
const mixStats = fx.buildGeometry({ camPos: projCam, timeSec: 1.0, f: mixedProjs, projsOff: 0, projCount: 5 });
assert.equal(mixStats.alphaQuads, vaporStats.alphaQuads);
assert.ok(mixStats.addQuads >= 8, `expected both add and alpha quads, got ${JSON.stringify(mixStats)}`);
assertFiniteQuads(fx.addVerts, fx.addCount, "mixed projs add");
assertFiniteQuads(fx.alphaVerts, fx.alphaCount, "mixed projs alpha");

// 6. Fire, hit and beam share the H3RF queue with explosion light records.
// Particle systems are emitted by the sim and rendered by ImpactParticles.
const cratePos = guardianMeta.crates[0].position;
const vfxRows = [
  // Covenant battery explosion (kind=3, blue flash)
  [cratePos[0], cratePos[1], cratePos[2], cratePos[0], cratePos[1], cratePos[2], 10 / 255, 31 / 255, 215 / 255, 1.0, 0.1, 3, 0],
  // Muzzle flash (kind=1) with muzzle override
  [0, 0, 0, 0, 0, 0, 1.0, 0.85, 0.45, 0.25, 0.2, 1, 1],
  // Shield impact (kind=2)
  [2, 2, 2, 2, 2, 2.2, 0.4, 0.8, 1.0, 0.35, 0.3, 2, 0],
  // Hammer wave (kind=5)
  [4, 0, 1, 6, 0, 1, 0.65, 0.85, 1.0, 1.5, 0.25, 5, 0],
  // Beam (kind=6)
  [0, 0, 1.5, 10, 0, 1.5, 0.66, 0.72, 1.0, 0.08, 0.2, 6, 0],
];
const vfxBuf = new Float32Array(vfxRows.length * 13);
vfxRows.forEach((row, idx) => vfxBuf.set(row, idx * 13));
const muzzles = [];
muzzles[1] = [1.5, -1.0, 1.6];

const explStart = fx.buildGeometry({
  camPos: [cratePos[0] + 5, cratePos[1] + 5, cratePos[2] + 2],
  timeSec: 10.0,
  f: vfxBuf,
  vfxOff: 0,
  vfxCount: vfxRows.length,
  muzzles,
});
assert.equal(explStart.vfxRendered, 3);
assert.equal(explStart.addQuads, 6, "muzzle, shield hit and beam each have two layers");
assertFiniteQuads(fx.addVerts, fx.addCount, "transient VFX add");
assert.equal(explStart.alphaQuads, 0);
for (const kind of [3,5,7]) {
  const row = vfxBuf.slice(0,13);
  row[11] = kind;
  for (const timeSec of [10,10.55,13.5]) {
    const stats = fx.buildGeometry({camPos:[2,1,1],timeSec,f:row,vfxOff:0,vfxCount:1});
    assert.equal(stats.totalQuads,0,"no duplicate color-derived explosion for " + kind);
  }
}

// 7. Verify WebGL2 draw path and clean state restoration on mock WebGL2 context
function makeMockGl() {
  const state = {
    program: "initial",
    vao: "initial",
    blend: false,
    cullFace: true,
    depthTest: true,
    depthMask: true,
    draws: [],
  };
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    DYNAMIC_DRAW: 0x88e8,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNSIGNED_INT: 0x1405,
    TRIANGLES: 0x0004,
    DEPTH_TEST: 0x0b71,
    LEQUAL: 0x0203,
    CULL_FACE: 0x0b44,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE: 1,
    _state: state,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {},
    createProgram: () => ({ id: "prog" }),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => {},
    getUniformLocation: (_p, name) => name,
    createVertexArray: () => ({ id: "vao" }),
    deleteVertexArray: () => {},
    createBuffer: () => ({ id: "buf" }),
    deleteBuffer: () => {},
    bindVertexArray: (v) => { state.vao = v; },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    useProgram: (p) => { state.program = p; },
    uniformMatrix4fv: () => {},
    uniform1f: () => {},
    enable: (cap) => {
      if (cap === gl.BLEND) state.blend = true;
      if (cap === gl.CULL_FACE) state.cullFace = true;
      if (cap === gl.DEPTH_TEST) state.depthTest = true;
    },
    disable: (cap) => {
      if (cap === gl.BLEND) state.blend = false;
      if (cap === gl.CULL_FACE) state.cullFace = false;
      if (cap === gl.DEPTH_TEST) state.depthTest = false;
    },
    depthFunc: () => {},
    depthMask: (flag) => { state.depthMask = flag; },
    blendFunc: () => {},
    blendFuncSeparate: (srcRgb, dstRgb) => { state.lastBlend = [srcRgb, dstRgb]; },
    drawElements: (_mode, count) => {
      assert.equal(state.depthTest, true, "DEPTH_TEST must stay enabled during effects draw");
      assert.equal(state.depthMask, false, "depthMask must be false during effects draw");
      assert.equal(state.blend, true, "BLEND must be enabled during effects draw");
      assert.equal(state.cullFace, false, "CULL_FACE must be disabled during effects draw");
      state.draws.push({ count, blend: state.lastBlend });
    },
  };
  return gl;
}

const mockGl = makeMockGl();
const glFx = new Effects(mockGl, effectsDef);
const drawRes = glFx.draw({
  viewProj: new Float32Array(16),
  camPos: projCam,
  timeSec: 2.0,
  lifts: guardianMeta.lifts,
  f: mixedProjs,
  projsOff: 0,
  projCount: 5,
  vfxOff: 0,
  vfxCount: 0,
  muzzles,
});
assert.equal(drawRes.drawCalls, 2, "expected 2 passes (alpha vapor + additive glow)");
assert.equal(mockGl._state.draws.length, 2);
assert.deepEqual(mockGl._state.draws[0].blend, [mockGl.SRC_ALPHA, mockGl.ONE_MINUS_SRC_ALPHA]);
assert.deepEqual(mockGl._state.draws[1].blend, [mockGl.SRC_ALPHA, mockGl.ONE]);
assert.equal(mockGl._state.depthMask, true, "depthMask must be restored to true");
assert.equal(mockGl._state.blend, false, "BLEND must be restored to false");
assert.equal(mockGl._state.cullFace, true, "CULL_FACE must be restored to true");
assert.equal(mockGl._state.vao, null, "VAO binding must be restored to null");
assert.equal(mockGl._state.program, null, "program binding must be restored to null");
glFx.dispose();

console.log(
  `verify_effects OK: Guardian lifts=${statsWithVeh.liftsRendered}, Valhalla lifts=${statsNoVeh.liftsRendered} (deduped), ` +
  `blueW=${blueW.toFixed(3)} < redW=${redW.toFixed(3)}, two-pass GL state clean`
);
