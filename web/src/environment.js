import { SCENE_STORAGE } from "./postprocess.js";

const MAP_ALIASES = Object.freeze({
  construct: "construct",
  epitaph: "epitaph",
  salvation: "epitaph",
  guardian: "guardian",
  high_ground: "high_ground",
  deadlock: "high_ground",
  isolation: "isolation",
  last_resort: "last_resort",
  zanzibar: "last_resort",
  narrows: "narrows",
  chill: "narrows",
  sandtrap: "sandtrap",
  shrine: "sandtrap",
  snowbound: "snowbound",
  the_pit: "the_pit",
  cyberdyne: "the_pit",
  valhalla: "valhalla",
  riverworld: "valhalla",
});

// source/sky_atm/atmosphere.cpp:atmosphere_convert_RGB_to_XYZ
const LUMA_R = 0.212656;
const LUMA_G = 0.715158;
const LUMA_B = 0.0721856;

const ATM_UNIFORM_NAMES = Object.freeze([
  "u_envAtmSunDirBias",
  "u_envAtmSunOverBetaMax",
  "u_envAtmBetaM",
  "u_envAtmBetaP",
  "u_envAtmBetaMTheta",
  "u_envAtmBetaPTheta",
]);

export const ENV_UNIFORM_NAMES = Object.freeze({
  particles: ATM_UNIFORM_NAMES,
  sky: Object.freeze([
    "u_envSunDir",
    "u_envSkyHorizon",
    "u_envSkyMid",
    "u_envSkyZenith",
    "u_envSkyNadir",
    "u_envSunHaloColor",
    "u_envSunDiskColor",
    "u_envSunPowers",
    "u_envExposure",
    "u_envWhitePoint",
  ]),
  bsp: Object.freeze([
    "u_envSunDir",
    "u_envSunColor",
    "u_envSpecColor",
    "u_envAmbSky",
    "u_envAmbGround",
    "u_envBounceUp",
    ...ATM_UNIFORM_NAMES,
    "u_envWaterReflect",
    "u_envWaterFresnel",
    "u_envExposure",
    "u_envWhitePoint",
  ]),
  model: Object.freeze([
    "u_envSunDir",
    "u_envSunColor",
    "u_envSpecColor",
    "u_envAmbSky",
    "u_envAmbGround",
    "u_envBounceUp",
    ...ATM_UNIFORM_NAMES,
    "u_envModelBoost",
    "u_envExposure",
    "u_envWhitePoint",
  ]),
});

const DISPLAY_GLSL = `
vec3 h3SrgbToLinear(vec3 c) {
  vec3 v = max(c, vec3(0.0));
  vec3 lo = v / 12.92;
  vec3 hi = pow((v + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), v));
}
vec3 h3LinearToSrgb(vec3 c) {
  vec3 v = clamp(c, 0.0, 1.0);
  vec3 lo = v * 12.92;
  vec3 hi = 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), v));
}
vec3 h3Tonemap(vec3 hdr, float exposure, float whitePoint) {
  vec3 x = max(hdr * exposure, vec3(0.0));
  float w2 = max(whitePoint * whitePoint, 1.0);
  return clamp((x * (1.0 + x / w2)) / (1.0 + x), 0.0, 1.0);
}
vec3 h3DisplayColor(vec3 hdr, float flare, float exposure, float whitePoint) {
  vec3 srgb = h3LinearToSrgb(h3Tonemap(hdr, exposure, whitePoint));
  return mix(srgb, vec3(1.0), clamp(flare * 0.85, 0.0, 0.9));
}
`;
const COLOR_GLSL = `
${SCENE_STORAGE}
${DISPLAY_GLSL}
vec3 h3FinalizeColor(vec3 hdr, float flare, float exposure, float whitePoint) {
  return u_sceneRange>0. ? max(hdr,vec3(0.)) : h3DisplayColor(hdr,flare,exposure,whitePoint);
}
`;

// source/sky_atm/atmosphere.cpp:c_atmosphere_fog_interface::set_constant
// source/render/render_lightmap_shadows.cpp:render_lightmap_shadows_compute_scattering
const FOG_GLSL = `
uniform vec4 u_envAtmSunDirBias;
uniform vec4 u_envAtmSunOverBetaMax;
uniform vec4 u_envAtmBetaM;
uniform vec4 u_envAtmBetaP;
uniform vec4 u_envAtmBetaMTheta;
uniform vec4 u_envAtmBetaPTheta;
void h3Scattering(vec3 worldPos, vec3 camPos, out vec3 transmittance, out vec3 inscatter) {
  vec3 toFrag = worldPos - camPos;
  float dist = length(toFrag);
  float fogDist = clamp(dist + u_envAtmSunDirBias.w, 0.0, u_envAtmSunOverBetaMax.w);
  if (fogDist <= 0.0) { transmittance = vec3(1.); inscatter = vec3(0.); return; }
  vec3 viewDir = toFrag / max(dist, 1e-4);
  float hFrag = max(worldPos.z - u_envAtmBetaP.w, 0.0);
  float hCam = max(camPos.z - u_envAtmBetaP.w, 0.0);
  float dh = hFrag - hCam;
  float invRh = u_envAtmBetaPTheta.w;
  float invMh = u_envAtmBetaMTheta.w;
  float rInt;
  float mInt;
  if (dh * dh > 0.001) {
    rInt = -((exp(-hFrag * invRh) - exp(-hCam * invRh)) / (invRh * dh)) * fogDist;
    mInt = -((exp(-hFrag * invMh) - exp(-hCam * invMh)) / (invMh * dh)) * fogDist;
  } else {
    rInt = exp(-hFrag * invRh) * fogDist;
    mInt = exp(-hFrag * invMh) * fogDist;
  }
  transmittance = exp(-(u_envAtmBetaM.xyz * rInt + u_envAtmBetaP.xyz * mInt));
  float cosTheta = dot(viewDir, u_envAtmSunDirBias.xyz);
  float rayleighPhase = 1.0 + cosTheta * cosTheta;
  float gPlus1 = u_envAtmBetaM.w;
  float twoG = 2.0 * (gPlus1 - 1.0);
  float invMie = inversesqrt(max(gPlus1 - twoG * cosTheta, 1e-5));
  float miePhase = invMie * invMie * invMie;
  vec3 scatter = rayleighPhase * u_envAtmBetaMTheta.xyz + miePhase * u_envAtmBetaPTheta.xyz;
  inscatter = u_envAtmSunOverBetaMax.xyz * (vec3(1.0) - transmittance) * scatter;
}
vec3 h3ApplyFog(vec3 hdr, vec3 worldPos, vec3 camPos, vec3 sunDir, float inscatterScale) {
  vec3 transmittance, inscatter;
  h3Scattering(worldPos, camPos, transmittance, inscatter);
  return hdr * transmittance + inscatter * inscatterScale;
}
vec3 h3ApplyFog(vec3 hdr, vec3 worldPos, vec3 camPos, vec3 sunDir) {
  return h3ApplyFog(hdr, worldPos, camPos, sunDir, 1.0);
}
`;

export const ENV_GLSL = Object.freeze({
  fog: FOG_GLSL,
  color: COLOR_GLSL,
  display: DISPLAY_GLSL,
  sky: `${COLOR_GLSL}
uniform vec3 u_envSunDir;
uniform vec3 u_envSkyHorizon;
uniform vec3 u_envSkyMid;
uniform vec3 u_envSkyZenith;
uniform vec3 u_envSkyNadir;
uniform vec3 u_envSunHaloColor;
uniform vec3 u_envSunDiskColor;
uniform vec2 u_envSunPowers;
uniform float u_envExposure;
uniform float u_envWhitePoint;
vec3 h3EvalSky(vec3 dir) {
  vec3 d = normalize(dir);
  float h = clamp(d.z, -1.0, 1.0);
  vec3 upper = mix(u_envSkyMid, u_envSkyZenith, smoothstep(0.08, 0.65, h));
  vec3 col = h >= 0.0
    ? mix(u_envSkyHorizon, upper, smoothstep(0.0, 0.28, h))
    : mix(u_envSkyHorizon, u_envSkyNadir, smoothstep(0.0, 0.45, -h));
  float sunCos = max(dot(d, u_envSunDir), 0.0);
  col += u_envSunHaloColor * pow(sunCos, u_envSunPowers.x)
       + u_envSunDiskColor * pow(sunCos, u_envSunPowers.y);
  return h3FinalizeColor(col, 0., u_envExposure, u_envWhitePoint);
}
`,
  bsp: `${COLOR_GLSL}
uniform vec3 u_envSunDir;
uniform vec3 u_envSunColor;
uniform vec3 u_envSpecColor;
uniform vec3 u_envAmbSky;
uniform vec3 u_envAmbGround;
uniform vec3 u_envBounceUp;
uniform vec3 u_envWaterReflect;
uniform vec2 u_envWaterFresnel;
uniform float u_envExposure;
uniform float u_envWhitePoint;
${FOG_GLSL}
vec3 h3EvalBspLighting(vec3 albedoLin, vec3 N, vec3 V, bool isTranslucentSurface) {
  vec3 ambient = mix(u_envAmbGround, u_envAmbSky, N.z * 0.5 + 0.5);
  float ndl = max(dot(N, u_envSunDir), 0.0);
  vec3 lit = albedoLin * (ambient + u_envSunColor * ndl + u_envBounceUp * max(-N.z, 0.0));
  vec3 H = u_envSunDir + V;
  float hLen = length(H);
  float spec = hLen > 1e-4 ? pow(max(dot(N, H / hLen), 0.0), isTranslucentSurface ? 56.0 : 36.0) : 0.0;
  lit += u_envSpecColor * spec * (isTranslucentSurface ? 0.55 : 0.08);
  if (isTranslucentSurface && u_envWaterFresnel.y > 0.001) {
    float ndv = max(dot(N, V), 0.0);
    float fresnel = clamp(u_envWaterFresnel.x + (1.0 - u_envWaterFresnel.x) * pow(1.0 - ndv, 4.0), 0.0, 1.0);
    lit = mix(lit, u_envWaterReflect, fresnel * u_envWaterFresnel.y);
  }
  return lit;
}
vec3 h3ShadeBsp(vec3 albedoSrgb, vec3 N, vec3 V, vec3 worldPos, vec3 camPos, float matAlpha, vec3 emissiveSrgb, float emissiveAmt, float flare) {
  vec3 lit = h3EvalBspLighting(h3SrgbToLinear(albedoSrgb), N, V, matAlpha < 0.95);
  if (emissiveAmt > 0.001) lit += h3SrgbToLinear(emissiveSrgb) * emissiveAmt;
  lit = h3ApplyFog(lit, worldPos, camPos, u_envSunDir);
  return h3FinalizeColor(lit, flare, u_envExposure, u_envWhitePoint);
}
`,
  model: `${COLOR_GLSL}
uniform vec3 u_envSunDir;
uniform vec3 u_envSunColor;
uniform vec3 u_envSpecColor;
uniform vec3 u_envAmbSky;
uniform vec3 u_envAmbGround;
uniform vec3 u_envBounceUp;
uniform float u_envModelBoost;
uniform float u_envExposure;
uniform float u_envWhitePoint;
${FOG_GLSL}
vec3 h3EvalModelLighting(vec3 baseLin, vec3 N, vec3 V, bool isVisor) {
  vec3 ambient = mix(u_envAmbGround, u_envAmbSky, N.z * 0.5 + 0.5) * u_envModelBoost;
  float ndl = max(dot(N, u_envSunDir), 0.0);
  vec3 lit = baseLin * (ambient + u_envSunColor * ndl * 0.95 + u_envBounceUp * max(-N.z, 0.0));
  vec3 H = u_envSunDir + V;
  float hLen = length(H);
  float spec = hLen > 1e-4 ? pow(max(dot(N, H / hLen), 0.0), isVisor ? 64.0 : 28.0) : 0.0;
  vec3 specTint = isVisor ? vec3(1.0, 0.62, 0.07) : u_envSpecColor;
  lit += specTint * spec * (isVisor ? 0.85 : 0.14);
  return lit;
}
vec3 h3FinalizeModel(vec3 hdr, vec3 worldPos, vec3 camPos, float flare) {
  vec3 fogged = h3ApplyFog(hdr, worldPos, camPos, u_envSunDir);
  return h3FinalizeColor(fogged, flare, u_envExposure, u_envWhitePoint);
}
`,
});

function assertFiniteNumber(v, label) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`Expected finite number for ${label}, got ${v}`);
  }
  return v;
}

function toVec(arr, len, label, nonNegative = false) {
  if (!Array.isArray(arr) || arr.length !== len) {
    throw new TypeError(`Expected length-${len} array for ${label}`);
  }
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const n = assertFiniteNumber(arr[i], `${label}[${i}]`);
    if (nonNegative && n < 0) {
      throw new RangeError(`Expected non-negative value for ${label}[${i}], got ${n}`);
    }
    out[i] = n;
  }
  return out;
}

function normalizeVec3(v, label) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-5) throw new RangeError(`Zero-length vector for ${label}`);
  v[0] /= len;
  v[1] /= len;
  v[2] /= len;
  return v;
}

export function resolveMapKey(mapName) {
  const key = MAP_ALIASES[String(mapName || "").toLowerCase()];
  if (!key) throw new Error(`Unknown map environment "${mapName}"`);
  return key;
}

export function srgbToLinearChannel(c) {
  const v = Math.max(0, c);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function linearToSrgbChannel(c) {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

export function tonemapChannel(hdr, exposure, whitePoint) {
  const x = Math.max(0, hdr * exposure);
  const w2 = Math.max(whitePoint * whitePoint, 1.0);
  return Math.max(0, Math.min(1, (x * (1 + x / w2)) / (1 + x)));
}

export function createEnvironment(envJson, mapName) {
  if (!envJson || typeof envJson !== "object" || !envJson.maps) {
    throw new TypeError("Invalid environment.json payload: missing maps object");
  }
  const key = resolveMapKey(mapName);
  const raw = envJson.maps[key];
  if (!raw) {
    throw new Error(`Map "${key}" missing from environment.json`);
  }

  const sunDir = normalizeVec3(toVec(raw.sun?.direction, 3, `${key}.sun.direction`), `${key}.sun.direction`);

  const exposure = assertFiniteNumber(raw.exposure?.linear_scale, `${key}.exposure.linear_scale`);
  const whitePoint = assertFiniteNumber(raw.exposure?.white_point, `${key}.exposure.white_point`);
  if (exposure <= 0 || whitePoint <= 0) {
    throw new RangeError(`Invalid exposure/whitePoint for ${key}`);
  }

  const atmSunDir = normalizeVec3(
    toVec(raw.fog?.sun_direction, 3, `${key}.fog.sun_direction`),
    `${key}.fog.sun_direction`
  );
  const atmSunColor = toVec(raw.fog?.sun_color, 3, `${key}.fog.sun_color`, true);
  const betaM = toVec(raw.fog?.beta_m, 3, `${key}.fog.beta_m`, true);
  const betaP = toVec(raw.fog?.beta_p, 3, `${key}.fog.beta_p`, true);
  const betaMTheta = toVec(raw.fog?.beta_m_theta_prefix, 3, `${key}.fog.beta_m_theta_prefix`, true);
  const betaPTheta = toVec(raw.fog?.beta_p_theta_prefix, 3, `${key}.fog.beta_p_theta_prefix`, true);
  const distanceBias = assertFiniteNumber(raw.fog?.distance_bias, `${key}.fog.distance_bias`);
  const maxFogThickness = Math.max(
    0.1,
    assertFiniteNumber(raw.fog?.max_fog_thickness, `${key}.fog.max_fog_thickness`)
  );
  const seaLevel = assertFiniteNumber(raw.fog?.sea_level, `${key}.fog.sea_level`);
  const rayleighH = assertFiniteNumber(raw.fog?.rayleigh_height_scale, `${key}.fog.rayleigh_height_scale`);
  const mieH = assertFiniteNumber(raw.fog?.mie_height_scale, `${key}.fog.mie_height_scale`);
  const gAniso = assertFiniteNumber(raw.fog?.sun_phase_function, `${key}.fog.sun_phase_function`);
  if (rayleighH <= 0 || mieH <= 0 || gAniso < -1.0 || gAniso > 1.0) {
    throw new RangeError(`Invalid atmosphere height/phase parameters for ${key}`);
  }

  // source/sky_atm/atmosphere.cpp:232-272
  const mieScale = 1.0 - gAniso * gAniso;
  const sumR = betaM[0] + betaP[0];
  const sumG = betaM[1] + betaP[1];
  const sumB = betaM[2] + betaP[2];
  const validScatter = sumR > 1e-6 && sumG > 1e-6 && sumB > 1e-6;
  const atmSunDirBias = new Float32Array([atmSunDir[0], atmSunDir[1], atmSunDir[2], distanceBias]);
  const atmSunOverBetaMax = new Float32Array([
    validScatter ? atmSunColor[0] / sumR : 0.0,
    validScatter ? atmSunColor[1] / sumG : 0.0,
    validScatter ? atmSunColor[2] / sumB : 0.0,
    maxFogThickness,
  ]);
  const atmBetaM = new Float32Array([betaM[0], betaM[1], betaM[2], gAniso + 1.0]);
  const atmBetaP = new Float32Array([betaP[0], betaP[1], betaP[2], seaLevel]);
  const atmBetaMTheta = new Float32Array([betaMTheta[0], betaMTheta[1], betaMTheta[2], 1.0 / mieH]);
  const atmBetaPTheta = new Float32Array([
    betaPTheta[0] * mieScale,
    betaPTheta[1] * mieScale,
    betaPTheta[2] * mieScale,
    1.0 / rayleighH,
  ]);

  const waterPresent = Boolean(raw.water?.present);
  const waterFresnelBase = waterPresent
    ? assertFiniteNumber(raw.water?.fresnel, `${key}.water.fresnel`)
    : 0.0;
  const waterReflectStrength = waterPresent ? 0.55 : 0.0;

  const clearSrgb = toVec(raw.sky?.clear_color_srgb, 3, `${key}.sky.clear_color_srgb`, true);
  const uniforms = Object.freeze({
    sunDir,
    sunColor: toVec(raw.sun?.color, 3, `${key}.sun.color`, true),
    sunHaloColor: toVec(raw.sun?.halo_color, 3, `${key}.sun.halo_color`, true),
    sunDiskColor: toVec(raw.sun?.disk_color, 3, `${key}.sun.disk_color`, true),
    sunPowers: new Float32Array([
      assertFiniteNumber(raw.sun?.halo_power, `${key}.sun.halo_power`),
      assertFiniteNumber(raw.sun?.disk_power, `${key}.sun.disk_power`),
    ]),
    specColor: toVec(raw.sun?.specular_color, 3, `${key}.sun.specular_color`, true),
    skyHorizon: toVec(raw.sky?.horizon, 3, `${key}.sky.horizon`, true),
    skyMid: toVec(raw.sky?.mid, 3, `${key}.sky.mid`, true),
    skyZenith: toVec(raw.sky?.zenith, 3, `${key}.sky.zenith`, true),
    skyNadir: toVec(raw.sky?.nadir, 3, `${key}.sky.nadir`, true),
    ambSky: toVec(raw.ambient?.sky, 3, `${key}.ambient.sky`, true),
    ambGround: toVec(raw.ambient?.ground, 3, `${key}.ambient.ground`, true),
    bounceUp: toVec(raw.ambient?.bounce_up, 3, `${key}.ambient.bounce_up`, true),
    modelBoost: assertFiniteNumber(raw.ambient?.model_boost, `${key}.ambient.model_boost`),
    sh: new Float32Array(raw.ambient.sh_r.flatMap((r,i)=>[r,raw.ambient.sh_g[i],raw.ambient.sh_b[i]])),
    atmSunDirBias,
    atmSunOverBetaMax,
    atmBetaM,
    atmBetaP,
    atmBetaMTheta,
    atmBetaPTheta,
    waterReflect: toVec(raw.water?.reflection_tint_linear, 3, `${key}.water.reflection_tint_linear`, true),
    waterFresnel: new Float32Array([waterFresnelBase, waterReflectStrength]),
    exposure,
    whitePoint,
  });

  const env = {
    map: key,
    cameraFx: raw.exposure,
    meter: envJson.meter,
    bloom: {
      point: raw.exposure.bloom_point,
      inherent: raw.exposure.bloom_inherent,
      intensity: raw.exposure.bloom_intensity,
      colors: raw.exposure.bloom_colors,
    },
    scenario: String(raw.scenario || ""),
    clearColor: new Float32Array([clearSrgb[0], clearSrgb[1], clearSrgb[2], 1.0]),
    waterPresent,
    uniforms,
    sources: raw.sources || {},
    gaps: raw.gaps || {},
    missingTags: Array.isArray(raw.missing_tags) ? raw.missing_tags.slice() : [],
    bind(gl, pass, uniformLocations) {
      return bindEnvironmentUniforms(gl, pass, uniformLocations, env);
    },
  };
  return Object.freeze(env);
}

function setUniform3fv(gl, loc, vec) {
  if (loc !== null && loc !== undefined) gl.uniform3fv(loc, vec);
}
function setUniform2fv(gl, loc, vec) {
  if (loc !== null && loc !== undefined) gl.uniform2fv(loc, vec);
}
function setUniform4fv(gl, loc, vec) {
  if (loc !== null && loc !== undefined) gl.uniform4fv(loc, vec);
}
function setUniform1f(gl, loc, val) {
  if (loc !== null && loc !== undefined) gl.uniform1f(loc, val);
}

export function bindEnvironmentUniforms(gl, pass, locMap, env) {
  if (!gl || !locMap || !env?.uniforms) {
    throw new TypeError("bindEnvironmentUniforms requires (gl, pass, locMap, env)");
  }
  const u = env.uniforms;
  setUniform3fv(gl, locMap.u_envSunDir, u.sunDir);
  setUniform1f(gl, locMap.u_envExposure, u.exposure);
  setUniform1f(gl, locMap.u_envWhitePoint, u.whitePoint);

  if (pass === "sky") {
    setUniform3fv(gl, locMap.u_envSkyHorizon, u.skyHorizon);
    setUniform3fv(gl, locMap.u_envSkyMid, u.skyMid);
    setUniform3fv(gl, locMap.u_envSkyZenith, u.skyZenith);
    setUniform3fv(gl, locMap.u_envSkyNadir, u.skyNadir);
    setUniform3fv(gl, locMap.u_envSunHaloColor, u.sunHaloColor);
    setUniform3fv(gl, locMap.u_envSunDiskColor, u.sunDiskColor);
    setUniform2fv(gl, locMap.u_envSunPowers, u.sunPowers);
    return;
  }

  if (pass === "bsp" || pass === "model" || pass === "particles") {
    setUniform3fv(gl, locMap.u_envSunColor, u.sunColor);
    setUniform3fv(gl, locMap.u_envSpecColor, u.specColor);
    setUniform3fv(gl, locMap.u_envAmbSky, u.ambSky);
    setUniform3fv(gl, locMap.u_envAmbGround, u.ambGround);
    setUniform3fv(gl, locMap.u_envBounceUp, u.bounceUp);
    setUniform4fv(gl, locMap.u_envAtmSunDirBias, u.atmSunDirBias);
    setUniform4fv(gl, locMap.u_envAtmSunOverBetaMax, u.atmSunOverBetaMax);
    setUniform4fv(gl, locMap.u_envAtmBetaM, u.atmBetaM);
    setUniform4fv(gl, locMap.u_envAtmBetaP, u.atmBetaP);
    setUniform4fv(gl, locMap.u_envAtmBetaMTheta, u.atmBetaMTheta);
    setUniform4fv(gl, locMap.u_envAtmBetaPTheta, u.atmBetaPTheta);
    if (pass === "particles") return;
    if (pass === "bsp") {
      setUniform3fv(gl, locMap.u_envWaterReflect, u.waterReflect);
      setUniform2fv(gl, locMap.u_envWaterFresnel, u.waterFresnel);
    } else {
      setUniform1f(gl, locMap.u_envModelBoost, u.modelBoost);
    }
    return;
  }

  throw new RangeError(`Unknown render pass "${pass}" (expected "sky", "bsp", "particles", or "model")`);
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

export function evaluateSkySrgb(env, dir) {
  const u = env.uniforms;
  const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const dx = dir[0] / len;
  const dy = dir[1] / len;
  const dz = Math.max(-1, Math.min(1, dir[2] / len));
  const sunCos = Math.max(0, dx * u.sunDir[0] + dy * u.sunDir[1] + dz * u.sunDir[2]);
  const halo = Math.pow(sunCos, u.sunPowers[0]);
  const disk = Math.pow(sunCos, u.sunPowers[1]);
  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let hdr;
    if (dz >= 0) {
      const upper = u.skyMid[i] + (u.skyZenith[i] - u.skyMid[i]) * smoothstep(0.08, 0.65, dz);
      hdr = u.skyHorizon[i] + (upper - u.skyHorizon[i]) * smoothstep(0.0, 0.28, dz);
    } else {
      hdr = u.skyHorizon[i] + (u.skyNadir[i] - u.skyHorizon[i]) * smoothstep(0.0, 0.45, -dz);
    }
    hdr += u.sunHaloColor[i] * halo + u.sunDiskColor[i] * disk;
    out[i] = linearToSrgbChannel(tonemapChannel(hdr, u.exposure, u.whitePoint));
  }
  return out;
}

export function evaluateAtmosphereScattering(env, worldPos, camPos) {
  const u = env.uniforms;
  const dx = worldPos[0] - camPos[0];
  const dy = worldPos[1] - camPos[1];
  const dz = worldPos[2] - camPos[2];
  const dist = Math.hypot(dx, dy, dz);
  const fogDist = Math.max(0, Math.min(dist + u.atmSunDirBias[3], u.atmSunOverBetaMax[3]));
  if (fogDist <= 0) {
    return { transmittance: [1, 1, 1], inscattering: [0, 0, 0], fogFactor: 0 };
  }
  const invDist = 1 / Math.max(dist, 1e-4);
  const vx = dx * invDist;
  const vy = dy * invDist;
  const vz = dz * invDist;
  const hFrag = Math.max(0, worldPos[2] - u.atmBetaP[3]);
  const hCam = Math.max(0, camPos[2] - u.atmBetaP[3]);
  const dh = hFrag - hCam;
  const invRh = u.atmBetaPTheta[3];
  const invMh = u.atmBetaMTheta[3];
  let rInt;
  let mInt;
  if (dh * dh > 0.001) {
    rInt = -((Math.exp(-hFrag * invRh) - Math.exp(-hCam * invRh)) / (invRh * dh)) * fogDist;
    mInt = -((Math.exp(-hFrag * invMh) - Math.exp(-hCam * invMh)) / (invMh * dh)) * fogDist;
  } else {
    rInt = Math.exp(-hFrag * invRh) * fogDist;
    mInt = Math.exp(-hFrag * invMh) * fogDist;
  }
  const cosTheta = vx * u.atmSunDirBias[0] + vy * u.atmSunDirBias[1] + vz * u.atmSunDirBias[2];
  const rayleighPhase = 1 + cosTheta * cosTheta;
  const gPlus1 = u.atmBetaM[3];
  const twoG = 2 * (gPlus1 - 1);
  const invMie = 1 / Math.sqrt(Math.max(gPlus1 - twoG * cosTheta, 1e-5));
  const miePhase = invMie * invMie * invMie;
  const transmittance = [0, 0, 0];
  const inscattering = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const t = Math.exp(-(u.atmBetaM[i] * rInt + u.atmBetaP[i] * mInt));
    const scatter = rayleighPhase * u.atmBetaMTheta[i] + miePhase * u.atmBetaPTheta[i];
    transmittance[i] = t;
    inscattering[i] = u.atmSunOverBetaMax[i] * (1 - t) * scatter;
  }
  const transLuma =
    transmittance[0] * LUMA_R + transmittance[1] * LUMA_G + transmittance[2] * LUMA_B;
  return {
    transmittance,
    inscattering,
    fogFactor: Math.max(0, Math.min(1, 1 - transLuma)),
  };
}

export function evaluateFogFactor(env, worldPos, camPos, _isModel = false) {
  return evaluateAtmosphereScattering(env, worldPos, camPos).fogFactor;
}

function finalizeCpuColor(hdr, flare, exposure, whitePoint) {
  const f = Math.max(0, Math.min(0.9, flare * 0.85));
  return [0, 1, 2].map((i) => {
    const srgb = linearToSrgbChannel(tonemapChannel(hdr[i], exposure, whitePoint));
    return srgb + (1 - srgb) * f;
  });
}

export function evaluateBspSrgb(
  env,
  albedoSrgb,
  N,
  V,
  worldPos,
  camPos,
  matAlpha = 1.0,
  emissiveSrgb = [0, 0, 0],
  emissiveAmt = 0.0,
  flare = 0.0
) {
  const u = env.uniforms;
  const nLen = Math.hypot(N[0], N[1], N[2]) || 1;
  const nx = N[0] / nLen;
  const ny = N[1] / nLen;
  const nz = N[2] / nLen;
  const vLen = Math.hypot(V[0], V[1], V[2]) || 1;
  const vx = V[0] / vLen;
  const vy = V[1] / vLen;
  const vz = V[2] / vLen;
  const isTranslucent = matAlpha < 0.95;
  const ambT = nz * 0.5 + 0.5;
  const ndl = Math.max(0, nx * u.sunDir[0] + ny * u.sunDir[1] + nz * u.sunDir[2]);
  const hx = u.sunDir[0] + vx;
  const hy = u.sunDir[1] + vy;
  const hz = u.sunDir[2] + vz;
  const hLen = Math.hypot(hx, hy, hz);
  const ndh = hLen > 1e-4 ? Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen) : 0;
  const spec = Math.pow(ndh, isTranslucent ? 56.0 : 36.0) * (isTranslucent ? 0.55 : 0.08);
  const bounce = Math.max(-nz, 0);
  const useWater = isTranslucent && u.waterFresnel[1] > 0.001;
  const ndv = Math.max(0, nx * vx + ny * vy + nz * vz);
  const fresnel = useWater
    ? Math.max(0, Math.min(1, u.waterFresnel[0] + (1 - u.waterFresnel[0]) * Math.pow(1 - ndv, 4))) *
      u.waterFresnel[1]
    : 0;
  const atm = evaluateAtmosphereScattering(env, worldPos, camPos);
  const hdr = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const alb = srgbToLinearChannel(albedoSrgb[i]);
    const amb = u.ambGround[i] + (u.ambSky[i] - u.ambGround[i]) * ambT;
    let lit = alb * (amb + u.sunColor[i] * ndl + u.bounceUp[i] * bounce) + u.specColor[i] * spec;
    if (useWater) lit = lit + (u.waterReflect[i] - lit) * fresnel;
    if (emissiveAmt > 0.001) lit += srgbToLinearChannel(emissiveSrgb[i]) * emissiveAmt;
    hdr[i] = lit * atm.transmittance[i] + atm.inscattering[i];
  }
  return finalizeCpuColor(hdr, flare, u.exposure, u.whitePoint);
}

export function evaluateModelSrgb(env, baseSrgb, N, V, worldPos, camPos, isVisor = false, flare = 0.0) {
  const u = env.uniforms;
  const nLen = Math.hypot(N[0], N[1], N[2]) || 1;
  const nx = N[0] / nLen;
  const ny = N[1] / nLen;
  const nz = N[2] / nLen;
  const vLen = Math.hypot(V[0], V[1], V[2]) || 1;
  const vx = V[0] / vLen;
  const vy = V[1] / vLen;
  const vz = V[2] / vLen;
  const ambT = nz * 0.5 + 0.5;
  const ndl = Math.max(0, nx * u.sunDir[0] + ny * u.sunDir[1] + nz * u.sunDir[2]);
  const hx = u.sunDir[0] + vx;
  const hy = u.sunDir[1] + vy;
  const hz = u.sunDir[2] + vz;
  const hLen = Math.hypot(hx, hy, hz);
  const ndh = hLen > 1e-4 ? Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen) : 0;
  const spec = Math.pow(ndh, isVisor ? 64.0 : 28.0) * (isVisor ? 0.85 : 0.14);
  const visorTint = [1.0, 0.62, 0.07];
  const bounce = Math.max(-nz, 0);
  const atm = evaluateAtmosphereScattering(env, worldPos, camPos);
  const hdr = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const base = srgbToLinearChannel(baseSrgb[i]);
    const amb = (u.ambGround[i] + (u.ambSky[i] - u.ambGround[i]) * ambT) * u.modelBoost;
    const specTint = isVisor ? visorTint[i] : u.specColor[i];
    const lit = base * (amb + u.sunColor[i] * ndl * 0.95 + u.bounceUp[i] * bounce) + specTint * spec;
    hdr[i] = lit * atm.transmittance[i] + atm.inscattering[i];
  }
  return finalizeCpuColor(hdr, flare, u.exposure, u.whitePoint);
}
