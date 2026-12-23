import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ENV_GLSL,
  ENV_UNIFORM_NAMES,
  bindEnvironmentUniforms,
  createEnvironment,
  evaluateAtmosphereScattering,
  evaluateBspSrgb,
  evaluateFogFactor,
  evaluateModelSrgb,
  evaluateSkySrgb,
  linearToSrgbChannel,
  srgbToLinearChannel,
  tonemapChannel,
} from "../web/src/environment.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, "../web/assets/environment.json");

// Ensure module works cleanly with zero browser globals.
assert.equal(typeof globalThis.window, "undefined");
assert.equal(typeof globalThis.document, "undefined");
assert.equal(typeof globalThis.WebGL2RenderingContext, "undefined");

const rawJson = JSON.parse(readFileSync(envPath, "utf8"));
assert.equal(rawJson.schema_version, 1);
assert.equal(rawJson.color_space, "linear_hdr");
assert.ok(rawJson.maps.guardian && rawJson.maps.valhalla, "Both guardian and valhalla must exist");

function assertAllFinite(val, path = "root") {
  if (val === null || typeof val === "string" || typeof val === "boolean") return;
  if (typeof val === "number") {
    assert.ok(Number.isFinite(val), `Non-finite number at ${path}: ${val}`);
    return;
  }
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    for (let i = 0; i < val.length; i++) assertAllFinite(val[i], `${path}[${i}]`);
    return;
  }
  if (typeof val === "object") {
    for (const [k, v] of Object.entries(val)) assertAllFinite(v, `${path}.${k}`);
    return;
  }
  assert.fail(`Unexpected value type at ${path}: ${typeof val}`);
}

function assertValidSrgb(rgb, label) {
  assert.equal(rgb.length, 3, `${label} must be RGB`);
  for (let i = 0; i < 3; i++) {
    assert.ok(Number.isFinite(rgb[i]) && rgb[i] >= 0 && rgb[i] <= 1, `Invalid sRGB ${label}[${i}]=${rgb[i]}`);
  }
}

function srgbLuma(rgb) {
  return 0.212656 * rgb[0] + 0.715158 * rgb[1] + 0.0721856 * rgb[2];
}

assertAllFinite(rawJson);

// Verify source tag fidelity and removal of outdated unstaged-tag claims.
const rawG = rawJson.maps.guardian;
const rawV = rawJson.maps.valhalla;
const H3_EXPOSURE_BASE = 0.66943294;

for (const [name, raw, expected] of [
  [
    "guardian",
    rawG,
    {
      evMin: 1.25,
      evMax: 2.5,
      autoBright: 0.045,
      settingName: "forest_base",
      distBias: -20.0,
      seaLevel: -10.0,
      rHeight: 100.0,
      mHeight: 25.0,
      gPhase: 0.75,
      desat: 1.0,
      probeCount: 76,
    },
  ],
  [
    "valhalla",
    rawV,
    {
      evMin: 0.0,
      evMax: 3.0,
      autoBright: 0.035,
      settingName: "haze_level",
      distBias: -15.0,
      seaLevel: 0.0,
      rHeight: 150.0,
      mHeight: 6.0,
      gPhase: 0.2,
      desat: 0.0,
      probeCount: 143,
    },
  ],
]) {
  assert.equal(raw.exposure.ev_min, expected.evMin, `${name} cfxs ev_min`);
  assert.equal(raw.exposure.ev_max, expected.evMax, `${name} cfxs ev_max`);
  assert.ok(Math.abs(raw.exposure.auto_exposure_screen_brightness - expected.autoBright) < 1e-4, `${name} cfxs adj`);
  assert.equal(raw.exposure.bloom_point, 1.5, `${name} cfxs bloom_point`);
  assert.ok(
    raw.exposure.ev_stops_h3 >= expected.evMin && raw.exposure.ev_stops_h3 <= expected.evMax,
    `${name} EV out of cfxs bounds: ${raw.exposure.ev_stops_h3}`
  );
  const expectedLin = H3_EXPOSURE_BASE * Math.pow(2, raw.exposure.ev_stops_h3);
  assert.ok(Math.abs(raw.exposure.linear_scale - expectedLin) < 1e-4, `${name} H3 exposure formula mismatch`);

  assert.equal(raw.fog.setting_name, expected.settingName, `${name} skya setting_name`);
  assert.equal(raw.fog.distance_bias, expected.distBias, `${name} skya distance_bias`);
  assert.equal(raw.fog.sea_level, expected.seaLevel, `${name} skya sea_level`);
  assert.equal(raw.fog.rayleigh_height_scale, expected.rHeight, `${name} skya rayleigh_height_scale`);
  assert.equal(raw.fog.mie_height_scale, expected.mHeight, `${name} skya mie_height_scale`);
  assert.ok(Math.abs(raw.fog.sun_phase_function - expected.gPhase) < 1e-4, `${name} skya sun_phase_function`);
  assert.equal(raw.fog.desaturation, expected.desat, `${name} skya desaturation`);

  assert.equal(raw.ambient.sh_r.length, 9, `${name} Order-3 SH R`);
  assert.equal(raw.ambient.sh_g.length, 9, `${name} Order-3 SH G`);
  assert.equal(raw.ambient.sh_b.length, 9, `${name} Order-3 SH B`);
  assert.ok(raw.ambient.dominant_light !== null, `${name} dominant_light`);
  assert.equal(raw.lightmap_probes.scenery_probe_count, expected.probeCount, `${name} scenery probes`);

  const sourcesText = JSON.stringify(raw.sources);
  assert.ok(!sourcesText.includes("skya unstaged"), `${name} outdated skya unstaged claim`);
  assert.ok(!sourcesText.includes("cfxs unstaged"), `${name} outdated cfxs unstaged claim`);
  assert.ok(!sourcesText.includes("sky.render_model & skydome_dark bitmap unstaged"), `${name} outdated sky claim`);
  for (const m of raw.missing_tags) {
    assert.ok(!m.endsWith(".sky_atm_parameters"), `${name} skya should not be listed missing`);
    assert.ok(!m.endsWith(".camera_fx_settings"), `${name} cfxs should not be listed missing`);
    assert.ok(!m.endsWith(".scenario_lightmap"), `${name} scenario_lightmap should not be listed missing`);
    assert.ok(!m.endsWith("sky.render_model"), `${name} sky.render_model should not be listed missing`);
  }
}

const guardian = createEnvironment(rawJson, "guardian");
const valhalla = createEnvironment(rawJson, "valhalla");
const riverworldAlias = createEnvironment(rawJson, "riverworld");
assert.equal(riverworldAlias.map, "valhalla");
assert.deepEqual([...riverworldAlias.uniforms.sunDir], [...valhalla.uniforms.sunDir]);

// Verify sRGB round-trip accuracy and tonemapping bounds.
for (const x of [0, 0.01, 0.04045, 0.18, 0.5, 0.85, 1.0]) {
  const rt = linearToSrgbChannel(srgbToLinearChannel(x));
  assert.ok(Math.abs(rt - x) < 1e-6, `sRGB round-trip failed for ${x}: ${rt}`);
}
assert.equal(tonemapChannel(0, 2, 4), 0);
assert.ok(tonemapChannel(100, 2, 4) <= 1.0 && tonemapChannel(100, 2, 4) > 0.9);

// Verify finite CPU reference sky, BSP, model, and atmosphere colors across all camera angles on both maps.
const elevationsDeg = [-85, -45, -10, 0, 10, 30, 60, 85];
const azimuthsDeg = [0, 45, 90, 135, 180, 225, 270, 315];

for (const env of [guardian, valhalla]) {
  const camPos = env.map === "guardian" ? [0, 0, 14] : [60, -100, 6];
  const sdir = [...env.uniforms.sunDir];
  const specialDirs = [
    [0, 0, 1],
    [0, 0, -1],
    sdir,
    [-sdir[0], -sdir[1], -sdir[2]],
  ];
  for (const el of elevationsDeg) {
    const er = (el * Math.PI) / 180;
    for (const az of azimuthsDeg) {
      const ar = (az * Math.PI) / 180;
      specialDirs.push([Math.cos(er) * Math.cos(ar), Math.cos(er) * Math.sin(ar), Math.sin(er)]);
    }
  }
  for (let idx = 0; idx < specialDirs.length; idx++) {
    const d = specialDirs[idx];
    const skyRgb = evaluateSkySrgb(env, d);
    assertValidSrgb(skyRgb, `${env.map}.sky[${idx}]`);

    const worldPos = [camPos[0] + d[0] * 60, camPos[1] + d[1] * 60, camPos[2] + d[2] * 60];
    const atm = evaluateAtmosphereScattering(env, worldPos, camPos);
    assertAllFinite(atm, `${env.map}.atm[${idx}]`);
    for (let c = 0; c < 3; c++) {
      assert.ok(atm.transmittance[c] >= 0 && atm.transmittance[c] <= 1, `${env.map} transmittance bounds`);
      assert.ok(atm.inscattering[c] >= 0, `${env.map} negative inscattering`);
    }

    const V = [-d[0], -d[1], -d[2]];
    const bspRgb = evaluateBspSrgb(env, [0.45, 0.45, 0.45], [0, 0, 1], V, worldPos, camPos, 1.0);
    assertValidSrgb(bspRgb, `${env.map}.bsp[${idx}]`);
    const modelRgb = evaluateModelSrgb(env, [0.45, 0.45, 0.45], [0, 0, 1], V, worldPos, camPos, idx % 2 === 0);
    assertValidSrgb(modelRgb, `${env.map}.model[${idx}]`);
  }
}

// Per-map sky chromaticity & dynamic range checks.
const gZenith = evaluateSkySrgb(guardian, [0, 0, 1]);
const vZenith = evaluateSkySrgb(valhalla, [0, 0, 1]);
const gMid = evaluateSkySrgb(guardian, [Math.cos(0.3), 0, Math.sin(0.3)]);
const vMid = evaluateSkySrgb(valhalla, [Math.cos(0.3), 0, Math.sin(0.3)]);
const gHorizon = evaluateSkySrgb(guardian, [1, 0, 0]);
const vHorizon = evaluateSkySrgb(valhalla, [1, 0, 0]);
const gNadir = evaluateSkySrgb(guardian, [0, 0, -1]);
const vSunDisk = evaluateSkySrgb(valhalla, [...valhalla.uniforms.sunDir]);
const vAntiSun = evaluateSkySrgb(valhalla, [-valhalla.uniforms.sunDir[0], -valhalla.uniforms.sunDir[1], 0.3]);

// Valhalla must be clear blue daylight sky (B > G > R) with bright sun disk.
assert.ok(vZenith[2] > vZenith[1] && vZenith[1] > vZenith[0], `Valhalla zenith not blue: ${vZenith}`);
assert.ok(vMid[2] > vMid[1] && vMid[1] > vMid[0], `Valhalla mid sky not blue: ${vMid}`);
assert.ok(vHorizon[2] > vHorizon[0], `Valhalla horizon not cool daylight: ${vHorizon}`);
assert.ok(srgbLuma(vSunDisk) > 0.9, `Valhalla sun disk should peak bright: ${vSunDisk}`);
assert.ok(srgbLuma(vSunDisk) > srgbLuma(vAntiSun) + 0.25, `Valhalla sun/anti-sun contrast too weak`);

// Guardian canopy sky must be emerald-teal (G and B strongly above R) with darker forest chasm nadir.
assert.ok(gMid[1] > gMid[2] && gMid[2] > gMid[0], `Guardian mid sky not emerald-teal: ${gMid}`);
assert.ok(gZenith[1] > gZenith[0] + 0.1 && gZenith[2] > gZenith[0] + 0.1, `Guardian zenith not teal-green: ${gZenith}`);
assert.ok(gHorizon[1] > gHorizon[0], `Guardian horizon not green-tinted: ${gHorizon}`);
assert.ok(srgbLuma(gNadir) < srgbLuma(gHorizon) * 0.45, `Guardian nadir should darken into canopy chasm: ${gNadir}`);

// Distinct sun directions across maps (Valhalla az=25 deg vs Guardian az=64 deg).
const sunDot =
  guardian.uniforms.sunDir[0] * valhalla.uniforms.sunDir[0] +
  guardian.uniforms.sunDir[1] * valhalla.uniforms.sunDir[1] +
  guardian.uniforms.sunDir[2] * valhalla.uniforms.sunDir[2];
assert.ok(sunDot < 0.9, `Sun directions should differ across maps, dot=${sunDot}`);

// Meaningful surface luminance and lit-vs-shadow contrast on both maps.
for (const env of [guardian, valhalla]) {
  const s = env.uniforms.sunDir;
  const hLen = Math.hypot(s[0], s[1]);
  const litWallN = [s[0] / hLen, s[1] / hLen, 0];
  const shadowWallN = [-litWallN[0], -litWallN[1], 0];
  const cam = [0, 0, 14];
  const nearPt = [5, 0, 14];
  const litFloor = evaluateBspSrgb(env, [0.45, 0.45, 0.45], [0, 0, 1], [0, 0, 1], nearPt, cam, 1.0);
  const litWall = evaluateBspSrgb(env, [0.45, 0.45, 0.45], litWallN, litWallN, nearPt, cam, 1.0);
  const shadowWall = evaluateBspSrgb(env, [0.45, 0.45, 0.45], shadowWallN, shadowWallN, nearPt, cam, 1.0);
  const floorLuma = srgbLuma(litFloor);
  const litLuma = srgbLuma(litWall);
  const shadowLuma = srgbLuma(shadowWall);
  assert.ok(floorLuma > 0.30 && floorLuma < 0.75, `${env.map} floor luma out of balanced range: ${floorLuma}`);
  assert.ok(shadowLuma > 0.15 && shadowLuma < litLuma * 0.78, `${env.map} weak lit/shadow contrast: ${litLuma} vs ${shadowLuma}`);
}

// Distinct atmospheric fog visibility & Halo 3 scattering properties.
const gFog50 = evaluateFogFactor(guardian, [50, 0, 10], [0, 0, 10], false);
const vFog50 = evaluateFogFactor(valhalla, [50, 0, 10], [0, 0, 10], false);
assert.ok(gFog50 > vFog50 * 5.0, `Expected Guardian fog50 (${gFog50}) > 5x Valhalla (${vFog50})`);
// First-person models at <1 WU and close surfaces inside -distance_bias must receive zero fog.
assert.equal(evaluateFogFactor(guardian, [0.4, 0, 10], [0, 0, 10], true), 0);
assert.equal(evaluateFogFactor(valhalla, [0.4, 0, 10], [0, 0, 10], true), 0);
assert.equal(evaluateFogFactor(guardian, [19.5, 0, 10], [0, 0, 10], false), 0);
assert.equal(evaluateFogFactor(valhalla, [14.5, 0, 10], [0, 0, 10], false), 0);

// Forward scattering toward atmosphere sun must exceed backscattering on both maps.
for (const env of [guardian, valhalla]) {
  const s = env.uniforms.atmSunDirBias;
  const hLen = Math.hypot(s[0], s[1]);
  const fx = s[0] / hLen;
  const fy = s[1] / hLen;
  const cam = [0, 0, 10];
  const fwd = evaluateAtmosphereScattering(env, [fx * 100, fy * 100, 10], cam);
  const bwd = evaluateAtmosphereScattering(env, [-fx * 100, -fy * 100, 10], cam);
  assert.ok(
    srgbLuma(fwd.inscattering) > srgbLuma(bwd.inscattering),
    `${env.map} forward inscattering should exceed backscattering`
  );
}
// Valhalla non-desaturated Rayleigh scattering attenuates blue more strongly than red.
const vFar = evaluateAtmosphereScattering(valhalla, [200, 0, 10], [0, 0, 10]);
assert.ok(
  vFar.transmittance[2] < vFar.transmittance[0],
  `Valhalla blue Rayleigh transmittance (${vFar.transmittance[2]}) should be lower than red (${vFar.transmittance[0]})`
);
// Height falloff: low valley altitude has higher fog extinction than high altitude.
assert.ok(
  evaluateFogFactor(valhalla, [120, 0, 2], [0, 0, 2]) > evaluateFogFactor(valhalla, [120, 0, 40], [0, 0, 40]),
  "Valhalla valley floor fog should exceed high-altitude fog"
);

// Water presence preserved.
assert.equal(guardian.waterPresent, false);
assert.equal(valhalla.waterPresent, true);
assert.equal(guardian.uniforms.waterFresnel[1], 0);
assert.ok(valhalla.uniforms.waterFresnel[1] > 0.2);

// Verify GLSL snippets declare every uniform in ENV_UNIFORM_NAMES, all renderer.js API functions,
// and bind cleanly to a mock WebGL2 context.
const requiredFns = {
  sky: ["h3EvalSky", "h3LinearToSrgb", "h3Tonemap"],
  bsp: ["h3ShadeBsp", "h3EvalBspLighting", "h3ApplyFog", "h3SrgbToLinear", "h3FinalizeColor"],
  model: ["h3EvalModelLighting", "h3FinalizeModel", "h3ApplyFog", "h3SrgbToLinear", "h3FinalizeColor"],
};

for (const pass of ["sky", "bsp", "model"]) {
  const src = ENV_GLSL[pass];
  assert.ok(typeof src === "string" && src.length > 100);
  for (const fn of requiredFns[pass]) {
    assert.ok(src.includes(`vec3 ${fn}(`), `Missing GLSL function ${pass}.${fn}`);
  }
  const names = ENV_UNIFORM_NAMES[pass];
  const locMap = {};
  for (const name of names) {
    assert.ok(src.includes("uniform ") && src.includes(`${name};`), `Missing GLSL decl for ${pass}.${name}`);
    locMap[name] = { name };
  }

  for (const env of [guardian, valhalla]) {
    const calls = new Map();
    const mockGl = {
      uniform1f(loc, v) {
        assert.ok(Number.isFinite(v), `Non-finite 1f ${loc.name}`);
        calls.set(loc.name, ["1f", v]);
      },
      uniform2fv(loc, v) {
        assert.ok(v instanceof Float32Array && v.length === 2, `Bad 2fv ${loc.name}`);
        assertAllFinite(v, loc.name);
        calls.set(loc.name, ["2fv", [...v]]);
      },
      uniform3fv(loc, v) {
        assert.ok(v instanceof Float32Array && v.length === 3, `Bad 3fv ${loc.name}`);
        assertAllFinite(v, loc.name);
        calls.set(loc.name, ["3fv", [...v]]);
      },
      uniform4fv(loc, v) {
        assert.ok(v instanceof Float32Array && v.length === 4, `Bad 4fv ${loc.name}`);
        assertAllFinite(v, loc.name);
        calls.set(loc.name, ["4fv", [...v]]);
      },
    };
    bindEnvironmentUniforms(mockGl, pass, locMap, env);
    for (const name of names) {
      assert.ok(calls.has(name), `Uniform ${pass}.${name} was not bound for ${env.map}`);
    }
    assert.equal(calls.size, names.length, `Unexpected extra uniform bindings in ${pass}`);
    env.bind(mockGl, pass, Object.fromEntries(names.map((n) => [n, null])));
  }
}

console.log("verify_environment OK", {
  guardian: {
    ev: rawG.exposure.ev_stops_h3,
    exp: +guardian.uniforms.exposure.toFixed(3),
    zenithSrgb: gZenith.map((n) => +n.toFixed(3)),
    midSrgb: gMid.map((n) => +n.toFixed(3)),
    horizonSrgb: gHorizon.map((n) => +n.toFixed(3)),
    nadirSrgb: gNadir.map((n) => +n.toFixed(3)),
    fog50: +gFog50.toFixed(4),
  },
  valhalla: {
    ev: rawV.exposure.ev_stops_h3,
    exp: +valhalla.uniforms.exposure.toFixed(3),
    zenithSrgb: vZenith.map((n) => +n.toFixed(3)),
    midSrgb: vMid.map((n) => +n.toFixed(3)),
    horizonSrgb: vHorizon.map((n) => +n.toFixed(3)),
    sunDiskSrgb: vSunDisk.map((n) => +n.toFixed(3)),
    fog50: +vFog50.toFixed(4),
  },
});
