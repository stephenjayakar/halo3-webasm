// Source-backed Halo 3 Spartan armor & visor surface runtime and shader API.
// Equations ported from H3EK shaders/{albedo,bump_mapping,specular_mask,cook_torrance,
// environment_mapping,simple_lights,self_illumination,spherical_harmonics,entry_points}_fx
// and halo3-decomp-ref source/render/{render_lights,lighting_interface,render_objects_static_lighting}.cpp.
import { inflateZlib } from "./packs.js";

export const ARMOR_SURFACE_MAGIC = 0x53413348; // "H3AS" little-endian
export const ARMOR_SURFACE_VERSION = 1;
export const ARMOR_DETAIL_MULTIPLIER = 4.59479; // albedo_fx.hlsl_include: 2^2.2
export const MAX_ARMOR_SIMPLE_LIGHTS = 2;

const UNIT_PARAMS = 6;
const UNIT_COLOR = 7;
const UNIT_DATA = 8;

export const ARMOR_SURFACE_UNIFORMS = Object.freeze([
  "u_armorSurfaceId",
  "u_armorParams",
  "u_armorColorTex",
  "u_armorDataTex",
  "u_armorChangeColors[0]",
  "u_armorLightCount",
  "u_armorLights[0]",
]);

export function srgbToLinear(c) {
  const v = Math.max(0, c);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(c) {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

// globals/globals.globals profile colors are stored linear; render_objects_static_lighting.cpp:397
// and render_method_submit.cpp:2185 pass primary/secondary/tertiary linearly to the shader.
export function packArmorChangeColors(profile, style, out = new Float32Array(9)) {
  const colors = profile?.colors;
  if (!Array.isArray(colors) || !colors.length) {
    throw new Error("Invalid profile passed to packArmorChangeColors.");
  }
  const indices = style?.colors ?? profile.defaults ?? [0, 0, 0];
  for (let slot = 0; slot < 3; slot++) {
    const idx = indices[slot] ?? indices[0] ?? 0;
    const entry = colors[idx] ?? colors[0];
    const lin = entry.linear;
    out[slot * 3] = lin[0];
    out[slot * 3 + 1] = lin[1];
    out[slot * 3 + 2] = lin[2];
  }
  return out;
}

// source/render/lighting_interface.cpp:175 calculate_and_set_ravi_constants_internal.
// Packs order-3 SH ({red[9], green[9], blue[9]}) into interleaved u_sh[9] layout.
export function packLightprobeSH(sh, out = new Float32Array(27)) {
  const r = sh?.red, g = sh?.green, b = sh?.blue;
  if (!r || !g || !b || r.length < 9 || g.length < 9 || b.length < 9) {
    throw new Error("Invalid order-3 lightprobe SH.");
  }
  for (let i = 0; i < 9; i++) {
    out[i * 3] = r[i];
    out[i * 3 + 1] = g[i];
    out[i * 3 + 2] = b[i];
  }
  return out;
}

// source/render/render_lights.cpp:159 c_lights_view::initialize_simple_light
// and render_lights_add_simple_light (lines 221-257).
// Each light packs into 5 vec4s (20 floats) matching simple_lights_fx DX11 layout:
//   [0]: position.xyz, size (distance_diffusion)
//   [1]: -direction.xyz, spherical % (1.0 for sphere lights)
//   [2]: (effective_color / max(size, 1e-6)).xyz, angular_smoothness
//   [3]: radius_scale, angle_scale, radius_offset, angle_offset
//   [4]: radius_squared, 0, 0, 0
export function packSimpleLights(lights, out = new Float32Array(MAX_ARMOR_SIMPLE_LIGHTS * 20)) {
  out.fill(0);
  if (!Array.isArray(lights) || lights.length === 0) {
    return { count: 0, data: out };
  }
  const count = Math.min(MAX_ARMOR_SIMPLE_LIGHTS, lights.length);
  for (let i = 0; i < count; i++) {
    const ld = lights[i];
    const pos = ld.position ?? ld.chief_relative_position ?? [0, 0, 0];
    const rawDir = ld.direction ?? [0, 0, -1];
    const dLen = Math.hypot(rawDir[0], rawDir[1], rawDir[2]) || 1;
    const dx = -rawDir[0] / dLen, dy = -rawDir[1] / dLen, dz = -rawDir[2] / dLen;

    const eff = ld.effective_color_rgb
      ?? (ld.color_rgb ? ld.color_rgb.map((c) => c * (ld.intensity ?? 1)) : [1, 1, 1]);
    const isSphere = ld.type === 0 || ld.type_name === "sphere";
    const diffuse = isSphere ? 1.0 : (ld.percent_spherical ?? 0.0);
    let exponent = ld.angular_smoothness ?? 1.0;
    let angle = ld.frustum_fov_rad ?? ((ld.frustum_fov_deg ?? 0) * Math.PI / 180);
    let radius = ld.maximum_distance ?? 5.0;
    const size = ld.distance_diffusion ?? 1.0;

    if (radius <= 0.0) radius = 5.0;
    if (angle <= 0.0) angle = 0.5;
    if (exponent <= 0.0) exponent = 1.0;

    const invSize = 1.0 / (size > 1e-6 ? size : 1e-6);
    const r2 = radius * radius;
    let angleScale = 0.0;
    let angleOffset = 1.0;
    if (angle >= 1e-4) {
      const cosHalf = Math.cos(angle * 0.5);
      angleScale = Math.pow(Math.max(0.0, 1.0 - diffuse), 1.0 / exponent) / (1.0 - cosHalf);
      angleOffset = -angleScale * cosHalf;
    }
    const radiusScale = size * (size + r2) / r2;
    const radiusOffset = -size / r2;

    const base = i * 20;
    out[base] = pos[0]; out[base + 1] = pos[1]; out[base + 2] = pos[2]; out[base + 3] = size;
    out[base + 4] = dx; out[base + 5] = dy; out[base + 6] = dz; out[base + 7] = diffuse;
    out[base + 8] = eff[0] * invSize; out[base + 9] = eff[1] * invSize;
    out[base + 10] = eff[2] * invSize; out[base + 11] = exponent;
    out[base + 12] = radiusScale; out[base + 13] = angleScale;
    out[base + 14] = radiusOffset; out[base + 15] = angleOffset;
    out[base + 16] = r2;
  }
  return { count, data: out };
}

export async function decodeArmorSurfaces(binBuffer, manifest) {
  if (!manifest || manifest.format !== "H3AS" || !Array.isArray(manifest.surfaces)) {
    throw new Error("Invalid armor_surfaces manifest.");
  }
  const raw = await inflateZlib(binBuffer);
  const dv = new DataView(raw);
  if (raw.byteLength < 20) throw new Error("H3AS header truncated.");
  if (dv.getUint32(0, true) !== ARMOR_SURFACE_MAGIC) throw new Error("Invalid H3AS magic.");
  const version = dv.getUint16(4, true);
  if (version !== ARMOR_SURFACE_VERSION) throw new Error(`Unsupported H3AS version: ${version}`);

  const surfaceCount = dv.getUint16(6, true);
  const columns = dv.getUint16(8, true);
  const tileSize = dv.getUint16(10, true);
  const colorLayerCount = dv.getUint16(12, true);
  const dataLayerCount = dv.getUint16(14, true);
  const cubeSide = dv.getUint16(16, true);
  const cubeMips = dv.getUint16(18, true);

  if (
    surfaceCount !== manifest.surface_count ||
    columns !== manifest.columns ||
    tileSize !== manifest.tile_size ||
    colorLayerCount !== manifest.color_layers.length ||
    dataLayerCount !== manifest.data_layers.length ||
    cubeSide !== manifest.cubemap.side ||
    cubeMips !== manifest.cubemap.mips
  ) {
    throw new Error("H3AS binary header does not match armor_surfaces.json manifest.");
  }

  let off = 20;
  const paramFloats = surfaceCount * columns * 4;
  const params = new Float32Array(raw, off, paramFloats);
  off += paramFloats * 4;

  const tileTexels = tileSize * tileSize;
  const colorBytes = colorLayerCount * tileTexels * 4;
  const colorPixels = new Uint8Array(raw, off, colorBytes);
  off += colorBytes;

  const dataKinds = new Uint8Array(raw, off, dataLayerCount);
  off += dataLayerCount + ((-dataLayerCount) & 3);

  // Expand compact RG8 bump layers (2 B/px) and RGBA8 cc layers (4 B/px) into a single RGBA8 array.
  const dataPixels = new Uint8Array(dataLayerCount * tileTexels * 4);
  for (let layer = 0; layer < dataLayerCount; layer++) {
    const dstBase = layer * tileTexels * 4;
    if (dataKinds[layer] === 0) {
      const src = new Uint8Array(raw, off, tileTexels * 2);
      off += tileTexels * 2;
      for (let p = 0; p < tileTexels; p++) {
        const s = p * 2, d = dstBase + p * 4;
        dataPixels[d] = src[s];
        dataPixels[d + 1] = src[s + 1];
        dataPixels[d + 2] = 255;
        dataPixels[d + 3] = 255;
      }
    } else if (dataKinds[layer] === 1) {
      const len = tileTexels * 4;
      dataPixels.set(new Uint8Array(raw, off, len), dstBase);
      off += len;
    } else {
      throw new Error(`Invalid H3AS data layer kind ${dataKinds[layer]} at layer ${layer}`);
    }
  }

  const cubeLevels = [];
  for (let lod = 0; lod < cubeMips; lod++) {
    const side = Math.max(1, cubeSide >> lod);
    const faceBytes = side * side * 4;
    const faces = new Array(6);
    for (let f = 0; f < 6; f++) {
      faces[f] = new Uint8Array(raw, off, faceBytes);
      off += faceBytes;
    }
    cubeLevels.push({ side, faces });
  }

  if (off !== raw.byteLength) {
    throw new Error(`H3AS trailing bytes: read ${off} of ${raw.byteLength}`);
  }

  return {
    manifest,
    surfaceCount,
    columns,
    tileSize,
    colorLayerCount,
    dataLayerCount,
    cubeSide,
    cubeMips,
    params,
    colorPixels,
    dataKinds,
    dataPixels,
    cubeLevels,
  };
}

export async function fetchArmorSurfaces(basePath = "assets") {
  const prefix = basePath.replace(/\/+$/, "");
  const [jsonRes, binRes] = await Promise.all([
    fetch(`${prefix}/armor_surfaces.json`),
    fetch(`${prefix}/armor_surfaces.bin`),
  ]);
  if (!jsonRes.ok) throw new Error(`Failed to fetch armor_surfaces.json (${jsonRes.status})`);
  if (!binRes.ok) throw new Error(`Failed to fetch armor_surfaces.bin (${binRes.status})`);
  const [manifest, binBuffer] = await Promise.all([jsonRes.json(), binRes.arrayBuffer()]);
  return decodeArmorSurfaces(binBuffer, manifest);
}

export function buildSectionDraws(manifest) {
  const surfaces = manifest.surfaces;
  return manifest.section_runs.map((sec) => {
    let triOffset = 0;
    return sec.runs.map(([triCount, surfaceId, legacyMat]) => {
      const surf = surfaces[surfaceId];
      const draw = {
        surfaceId,
        surfaceName: surf.name,
        legacyMat,
        triCount,
        indexOffset: triOffset * 3,
        indexCount: triCount * 3,
        isAdditive: surf.blend_mode === 1,
        isVisor: !!surf.is_visor,
        isDecal: !!surf.is_decal,
      };
      triOffset += triCount;
      return draw;
    });
  });
}

export class ArmorSurfaces {
  constructor(gl, program, decoded) {
    this.decoded = decoded;
    this.manifest = decoded.manifest;
    this.drawsBySection = buildSectionDraws(decoded.manifest);
    this._changeColors = new Float32Array(9);
    this._lightsBuf = new Float32Array(MAX_ARMOR_SIMPLE_LIGHTS * 20);
    this._shBuf = new Float32Array(27);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    this.paramsTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + UNIT_PARAMS);
    gl.bindTexture(gl.TEXTURE_2D, this.paramsTex);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA32F, decoded.columns, decoded.surfaceCount, 0,
      gl.RGBA, gl.FLOAT, decoded.params
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.colorTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + UNIT_COLOR);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.colorTex);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.SRGB8_ALPHA8, decoded.tileSize, decoded.tileSize,
      decoded.colorLayerCount, 0, gl.RGBA, gl.UNSIGNED_BYTE, decoded.colorPixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

    this.dataTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + UNIT_DATA);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.dataTex);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, decoded.tileSize, decoded.tileSize,
      decoded.dataLayerCount, 0, gl.RGBA, gl.UNSIGNED_BYTE, decoded.dataPixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);

    this.defaultCubemap = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.defaultCubemap);
    for (let lod = 0; lod < decoded.cubeLevels.length; lod++) {
      const { side, faces } = decoded.cubeLevels[lod];
      for (let f = 0; f < 6; f++) {
        gl.texImage2D(
          gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, lod, gl.RGBA8, side, side, 0,
          gl.RGBA, gl.UNSIGNED_BYTE, faces[f]
        );
      }
    }
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAX_LEVEL, decoded.cubeLevels.length - 1);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);

    if (program?.p && program?.u) {
      gl.useProgram(program.p);
      gl.uniform1i(program.u.u_armorParams, UNIT_PARAMS);
      gl.uniform1i(program.u.u_armorColorTex, UNIT_COLOR);
      gl.uniform1i(program.u.u_armorDataTex, UNIT_DATA);
      gl.uniform1i(program.u.u_armorSurfaceId, -1);
      gl.uniform1i(program.u.u_armorLightCount, 0);
    }
    gl.activeTexture(gl.TEXTURE0);
  }

  bind(gl, u, opts = {}) {
    gl.activeTexture(gl.TEXTURE0 + UNIT_PARAMS);
    gl.bindTexture(gl.TEXTURE_2D, this.paramsTex);
    gl.uniform1i(u.u_armorParams, UNIT_PARAMS);

    gl.activeTexture(gl.TEXTURE0 + UNIT_COLOR);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.colorTex);
    gl.uniform1i(u.u_armorColorTex, UNIT_COLOR);

    gl.activeTexture(gl.TEXTURE0 + UNIT_DATA);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.dataTex);
    gl.uniform1i(u.u_armorDataTex, UNIT_DATA);

    if (opts.changeColors) {
      gl.uniform3fv(u["u_armorChangeColors[0]"], opts.changeColors);
    } else if (opts.profile && opts.style) {
      packArmorChangeColors(opts.profile, opts.style, this._changeColors);
      gl.uniform3fv(u["u_armorChangeColors[0]"], this._changeColors);
    }

    if (opts.lights !== undefined) {
      const packed = opts.lights instanceof Float32Array
        ? { count: Math.min(MAX_ARMOR_SIMPLE_LIGHTS, Math.floor(opts.lights.length / 20)), data: opts.lights }
        : Array.isArray(opts.lights)
          ? packSimpleLights(opts.lights, this._lightsBuf)
          : opts.lights;
      gl.uniform1i(u.u_armorLightCount, packed?.count ?? 0);
      if (packed?.count > 0) gl.uniform4fv(u["u_armorLights[0]"], packed.data);
    }

    if (opts.sh && u["u_sh[0]"]) {
      const shArr = opts.sh instanceof Float32Array ? opts.sh : packLightprobeSH(opts.sh, this._shBuf);
      gl.uniform3fv(u["u_sh[0]"], shArr);
    }

    if (opts.bindDefaultCube) {
      for (const unit of [gl.TEXTURE3, gl.TEXTURE4]) {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.defaultCubemap);
      }
      if (u.u_cubeBlend) gl.uniform1f(u.u_cubeBlend, 1.0);
    }

    gl.activeTexture(gl.TEXTURE0);
  }

  unbind(gl, u) {
    gl.uniform1i(u.u_armorSurfaceId, -1);
    gl.uniform1i(u.u_armorLightCount, 0);
  }

  sectionDraws(sectionIndex) {
    return this.drawsBySection[sectionIndex] ?? null;
  }

  surfaceForLegacyMaterial(sectionIndex, legacyMat) {
    const sec = this.manifest.section_runs[sectionIndex];
    const id = sec?.by_legacy_mat?.[String(legacyMat)];
    return Number.isInteger(id) ? id : -1;
  }

  dispose(gl) {
    for (const tex of [this.paramsTex, this.colorTex, this.dataTex, this.defaultCubemap]) {
      if (tex) gl.deleteTexture(tex);
    }
    this.paramsTex = this.colorTex = this.dataTex = this.defaultCubemap = null;
  }
}

export function uploadArmorSurfaces(gl, program, decoded) {
  return new ArmorSurfaces(gl, program, decoded);
}

// WebGL2 GLSL ES 3.00 fragment snippet for MODEL_FS (place after MATERIAL_FS and PROFILE_FS).
// Uses only 3 samplers (units 6, 7, 8) and reuses existing MODEL_FS u_glossy, u_cubeNow/Last,
// u_sh[9], u_profileLayers, u_profileColors, u_emblem, specularAt(), ctArea(), probeReflection().
export const ARMOR_SURFACE_FS = `
uniform int u_armorSurfaceId;
uniform highp sampler2D u_armorParams;
uniform highp sampler2DArray u_armorColorTex;
uniform highp sampler2DArray u_armorDataTex;
uniform vec3 u_armorChangeColors[3];
uniform int u_armorLightCount;
uniform vec4 u_armorLights[10];

// bump_mapping_fx::calc_bumpmap_default_ps / calc_bumpmap_detail_ps.
vec3 armorBumpNormal(vec3 N, vec3 worldPos, vec2 uv, float bumpLayer, float bdetLayer, float bdetScale, int bumpMode) {
  if (bumpMode == 0 || bumpLayer < -0.5) return N;
  vec2 bxy = texture(u_armorDataTex, vec3(uv, bumpLayer)).rg * 2.0 - 1.0;
  float bz = sqrt(max(0.0, 1.0 - min(dot(bxy, bxy), 1.0)));
  vec3 ts = normalize(vec3(bxy, bz));
  if (bumpMode == 2 && bdetLayer > -0.5) {
    vec2 dxy = texture(u_armorDataTex, vec3(uv * bdetScale, bdetLayer)).rg * 2.0 - 1.0;
    float dz = sqrt(max(0.0, 1.0 - min(dot(dxy, dxy), 1.0)));
    vec3 dts = normalize(vec3(dxy, dz));
    ts = normalize(vec3(ts.xy + dts.xy, ts.z));
  }
  vec3 dp1 = dFdx(worldPos), dp2 = dFdy(worldPos);
  vec2 duv1 = dFdx(uv), duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N), dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  float m2 = max(dot(T, T), dot(B, B));
  if (m2 <= 1e-12) return N;
  float invmax = inversesqrt(m2);
  return normalize(ts.x * (T * invmax) + ts.y * (B * invmax) + ts.z * N);
}

// simple_lights_fx::calculate_simple_light + calc_simple_lights_analytical.
void armorSimpleLights(vec3 worldPos, vec3 N, vec3 R, float specPower, out vec3 diffOut, out vec3 specOut) {
  diffOut = vec3(0.0);
  specOut = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    if (i >= u_armorLightCount) break;
    int b = i * 5;
    vec4 d0 = u_armorLights[b];
    vec4 d1 = u_armorLights[b + 1];
    vec4 d2 = u_armorLights[b + 2];
    vec4 d3 = u_armorLights[b + 3];
    float radSq = u_armorLights[b + 4].x;
    vec3 toLight = d0.xyz - worldPos;
    float distSq = dot(toLight, toLight);
    if (distSq >= radSq) continue;
    vec3 L = toLight * inversesqrt(max(distSq, 1e-12));
    vec2 falloff = vec2(1.0 / (d0.w + distSq), dot(L, d1.xyz));
    falloff = max(vec2(0.0001), falloff * d3.xy + d3.zw);
    falloff.y = pow(falloff.y, d2.w) + d1.w;
    float combined = clamp(falloff.x, 0.0, 1.0) * clamp(falloff.y, 0.0, 1.0);
    vec3 rad = d2.xyz * combined;
    diffOut += rad * max(0.05, dot(N, L));
    if (specPower > 0.0) {
      specOut += rad * pow(max(0.0, dot(L, R)), specPower);
    }
  }
  specOut *= specPower;
}

// Full source-backed Halo 3 surface shader for all 27 Spartan armor/visor/decal/light materials.
vec3 shadeArmorSurface(int surfaceId, vec3 worldPos, vec3 N, vec3 V, vec2 uv) {
  vec4 c0 = texelFetch(u_armorParams, ivec2(0, surfaceId), 0);
  vec4 c1 = texelFetch(u_armorParams, ivec2(1, surfaceId), 0);
  vec4 c2 = texelFetch(u_armorParams, ivec2(2, surfaceId), 0);
  vec4 c3 = texelFetch(u_armorParams, ivec2(3, surfaceId), 0);
  vec4 c4 = texelFetch(u_armorParams, ivec2(4, surfaceId), 0);
  vec4 c5 = texelFetch(u_armorParams, ivec2(5, surfaceId), 0);
  vec4 c6 = texelFetch(u_armorParams, ivec2(6, surfaceId), 0);
  vec4 c7 = texelFetch(u_armorParams, ivec2(7, surfaceId), 0);
  vec4 c8 = texelFetch(u_armorParams, ivec2(8, surfaceId), 0);

  int albedoMode = int(c2.x + 0.5);
  int bumpMode = int(c2.y + 0.5);
  int specMaskMode = int(c2.z + 0.5);
  int envMapMode = int(c2.w + 0.5);
  int matFlags = int(c7.w + 0.5);

  vec3 albedo = vec3(1.0);
  float specMask = 1.0;

  if (albedoMode == 6) {
    // mc_emblem.shader_decal (compatible with profile.png emblem atlas).
    vec2 fuv = fract(uv);
    vec2 front = profileTile(fuv, u_emblem.x).rg;
    if (u_emblem.z != 0) front.g = 0.0;
    float back = max(0.0, 1.0 - front.r - front.g) * profileTile(fuv, u_emblem.y).b;
    float alpha = front.r + front.g + back;
    if (alpha < 0.5) discard;
    albedo = (h3SrgbToLinear(u_profileColors[2]) * front.r
            + h3SrgbToLinear(u_profileColors[3]) * front.g
            + h3SrgbToLinear(u_profileColors[4]) * back) / alpha;
  } else if (albedoMode == 5) {
    // mp_personal_decals.shader_decal (alpha coverage + linear Armor Detail color).
    float cov = texture(u_armorDataTex, vec3(uv, c0.y)).a;
    if (cov < 0.5) discard;
    albedo = u_armorChangeColors[2];
  } else {
    // albedo_fx: calc_albedo_default_ps / two_change_color_ps / four_change_color_ps.
    const float DETAIL_MULT = 4.59479;
    vec4 baseS = texture(u_armorColorTex, vec3(uv, c0.x));
    vec4 detS = c0.w > -0.5
      ? texture(u_armorColorTex, vec3(uv * c1.z, c0.w))
      : vec4(1.0 / DETAIL_MULT, 1.0 / DETAIL_MULT, 1.0 / DETAIL_MULT, 1.0);
    albedo = DETAIL_MULT * baseS.rgb * detS.rgb;
    if (albedoMode == 0) {
      albedo *= c8.rgb;
    } else if (albedoMode == 3 || albedoMode == 4) {
      vec4 cc = texture(u_armorDataTex, vec3(uv, c0.y));
      vec3 ccTint = ((1.0 - cc.r) + cc.r * u_armorChangeColors[0])
                  * ((1.0 - cc.g) + cc.g * u_armorChangeColors[1]);
      if (albedoMode == 4) {
        ccTint *= ((1.0 - cc.b) + cc.b * u_armorChangeColors[2])
                * ((1.0 - cc.a) + cc.a * vec3(1.0));
      }
      albedo *= ccTint;
    }
    specMask = specMaskMode == 1 ? (baseS.a * detS.a) : 1.0;
  }

  vec3 Nb = armorBumpNormal(N, worldPos, uv, c0.z, c1.x, c1.w, bumpMode);
  vec3 R = reflect(-V, Nb);

  // cook_torrance_fx: get_material_cook_torrance_specular_power
  float rough = c3.z;
  float specPower = rough > 0.0 ? 0.27291 * pow(rough, -2.1973) : 0.0;

  vec3 slDiff = vec3(0.0), slSpec = vec3(0.0);
  if (u_armorLightCount > 0) {
    armorSimpleLights(worldPos, Nb, R, specPower, slDiff, slSpec);
  }

  vec3 diffIrr = u_armorLightCount > 0
    ? (max(raviOrder3(Nb), vec3(0.0)) + slDiff)
    : (mix(u_envAmbGround, u_envAmbSky, Nb.z * 0.5 + 0.5) * u_envModelBoost
       + max(dot(Nb, u_envSunDir), 0.0) * u_envSunColor
       + max(-Nb.z, 0.0) * u_envBounceUp);

  vec3 lit = c3.x * diffIrr * albedo;

  if ((matFlags & 1) != 0) {
    vec3 f0 = mix(c6.rgb, albedo, c3.w);
    vec3 specTint = c5.rgb;
    vec3 domDir = u_armorLightCount > 0 ? u_armorLights[1].xyz : u_envSunDir;
    float rl = dot(R, domDir);
    vec3 shGlossy = ctArea(Nb, V, rough, rl, f0, c5.w > 0.5);
    vec3 analytic = (u_armorLightCount == 0 && dot(u_envSunColor, u_envSunColor) > 1e-8)
      ? specularAt(Nb, V, u_envSunDir, f0, rough)
      : vec3(0.0);
    vec3 specRad = specMask * c3.y * specTint * (
      (slSpec * f0 + analytic) * c4.y + max(shGlossy, vec3(0.0)) * c4.x
    );
    lit += specRad;

    if (envMapMode == 2 && c4.z > 0.0) {
      float lod = rough * c4.w * 4.0;
      vec3 reflected = probeReflection(R, lod);
      vec3 envArea = max(shGlossy * specTint, vec3(0.001));
      lit += reflected * (c4.z * specMask * c3.y) * c7.rgb * envArea;
    }
  }

  if ((matFlags & 2) != 0 && c1.y > -0.5 && c6.w > 0.0) {
    vec3 illS = texture(u_armorColorTex, vec3(uv, c1.y)).rgb;
    float ab = max(illS.g * 10.0 - 9.0, 0.0);
    vec3 aPart = vec3(ab) + (1.0 - ab) * albedo;
    lit += aPart * c6.w * illS;
  }

  return lit;
}
`;

// ---------- Offline CPU reference evaluator (mirrors ARMOR_SURFACE_FS exactly) ----------

function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }

function sampleLayer2D(pixels, tileSize, layer, u, v, decodeSrgb) {
  const fu = ((u % 1) + 1) % 1;
  const fv = ((v % 1) + 1) % 1;
  const x = fu * tileSize - 0.5;
  const y = fv * tileSize - 0.5;
  const x0 = ((Math.floor(x) % tileSize) + tileSize) % tileSize;
  const y0 = ((Math.floor(y) % tileSize) + tileSize) % tileSize;
  const x1 = (x0 + 1) % tileSize;
  const y1 = (y0 + 1) % tileSize;
  const fx = x - Math.floor(x);
  const fy = y - Math.floor(y);
  const base = layer * tileSize * tileSize * 4;
  const out = [0, 0, 0, 0];
  const weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
  const coords = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
  for (let k = 0; k < 4; k++) {
    const [cx, cy] = coords[k];
    const w = weights[k];
    const o = base + (cy * tileSize + cx) * 4;
    for (let c = 0; c < 4; c++) {
      let val = pixels[o + c] / 255;
      if (decodeSrgb && c < 3) val = srgbToLinear(val);
      out[c] += val * w;
    }
  }
  return out;
}

function sampleCubeRGBA(cubeLevels, dir, lod) {
  const rx = dir[0], ry = -dir[1], rz = dir[2];
  const ax = Math.abs(rx), ay = Math.abs(ry), az = Math.abs(rz);
  let face, sc, tc, ma;
  if (ax >= ay && ax >= az) {
    ma = ax;
    if (rx >= 0) { face = 0; sc = -rz; tc = -ry; } else { face = 1; sc = rz; tc = -ry; }
  } else if (ay >= ax && ay >= az) {
    ma = ay;
    if (ry >= 0) { face = 2; sc = rx; tc = rz; } else { face = 3; sc = rx; tc = -rz; }
  } else {
    ma = az;
    if (rz >= 0) { face = 4; sc = rx; tc = -ry; } else { face = 5; sc = -rx; tc = -ry; }
  }
  const u = clamp01(0.5 * (sc / (ma || 1) + 1));
  const v = clamp01(0.5 * (tc / (ma || 1) + 1));
  const maxLod = cubeLevels.length - 1;
  const clampedLod = Math.max(0, Math.min(maxLod, lod));
  const l0 = Math.floor(clampedLod), l1 = Math.min(maxLod, l0 + 1), frac = clampedLod - l0;
  const sampleFace = (lvl) => {
    const { side, faces } = cubeLevels[lvl];
    const px = Math.min(side - 1, Math.max(0, Math.floor(u * side)));
    const py = Math.min(side - 1, Math.max(0, Math.floor(v * side)));
    const o = (py * side + px) * 4;
    const f = faces[face];
    return [f[o] / 255, f[o + 1] / 255, f[o + 2] / 255, f[o + 3] / 255];
  };
  const a = sampleFace(l0), b = sampleFace(l1);
  const c = [0, 1, 2, 3].map((k) => a[k] + (b[k] - a[k]) * frac);
  return [c[0] * c[0] * c[3] * 256, c[1] * c[1] * c[3] * 256, c[2] * c[2] * c[3] * 256];
}

function halfToFloat(h) {
  const s = (h >> 15) & 1, e = (h >> 10) & 31, f = h & 1023;
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function sampleGlossyCPU(glossyU16, u, v, layer) {
  const cu = clamp01(u), cv = clamp01(v);
  const x = Math.max(0, Math.min(31, cu * 32 - 0.5));
  const y = Math.max(0, Math.min(31, cv * 32 - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(31, x0 + 1), y1 = Math.min(31, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const base = layer * 32 * 32 * 4;
  const out = [0, 0, 0, 0];
  const ws = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
  const cs = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
  for (let k = 0; k < 4; k++) {
    const o = base + (cs[k][1] * 32 + cs[k][0]) * 4;
    for (let c = 0; c < 4; c++) out[c] += halfToFloat(glossyU16[o + c]) * ws[k];
  }
  return out;
}

function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function norm3(v) { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function evalArmorSurfaceCPU(decoded, state) {
  const { surfaceId, worldPos, N: rawN, V: rawV, uv, T: rawT, B: rawB, changeColors, sh, lights, sunDir, sunColor, glossy } = state;
  const N = norm3(rawN), V = norm3(rawV);
  const cols = decoded.columns;
  const col = (c) => {
    const o = (surfaceId * cols + c) * 4;
    return [decoded.params[o], decoded.params[o + 1], decoded.params[o + 2], decoded.params[o + 3]];
  };
  const c0 = col(0), c1 = col(1), c2 = col(2), c3 = col(3), c4 = col(4), c5 = col(5), c6 = col(6), c7 = col(7), c8 = col(8);
  const albedoMode = Math.round(c2[0]);
  const bumpMode = Math.round(c2[1]);
  const specMaskMode = Math.round(c2[2]);
  const envMapMode = Math.round(c2[3]);
  const matFlags = Math.round(c7[3]);
  const cc0 = [changeColors[0], changeColors[1], changeColors[2]];
  const cc1 = [changeColors[3], changeColors[4], changeColors[5]];
  const cc2 = [changeColors[6], changeColors[7], changeColors[8]];

  let albedo = [1, 1, 1];
  let specMask = 1;
  let discarded = false;

  if (albedoMode === 5) {
    const cov = sampleLayer2D(decoded.dataPixels, decoded.tileSize, Math.round(c0[1]), uv[0], uv[1], false)[3];
    if (cov < 0.5) discarded = true;
    albedo = cc2.slice();
  } else if (albedoMode !== 6) {
    const baseS = sampleLayer2D(decoded.colorPixels, decoded.tileSize, Math.round(c0[0]), uv[0], uv[1], true);
    const detS = c0[3] > -0.5
      ? sampleLayer2D(decoded.colorPixels, decoded.tileSize, Math.round(c0[3]), uv[0] * c1[2], uv[1] * c1[2], true)
      : [1 / ARMOR_DETAIL_MULTIPLIER, 1 / ARMOR_DETAIL_MULTIPLIER, 1 / ARMOR_DETAIL_MULTIPLIER, 1];
    albedo = [0, 1, 2].map((k) => ARMOR_DETAIL_MULTIPLIER * baseS[k] * detS[k]);
    if (albedoMode === 0) {
      albedo = [0, 1, 2].map((k) => albedo[k] * c8[k]);
    } else if (albedoMode === 3 || albedoMode === 4) {
      const cc = sampleLayer2D(decoded.dataPixels, decoded.tileSize, Math.round(c0[1]), uv[0], uv[1], false);
      for (let k = 0; k < 3; k++) {
        let tint = ((1 - cc[0]) + cc[0] * cc0[k]) * ((1 - cc[1]) + cc[1] * cc1[k]);
        if (albedoMode === 4) tint *= ((1 - cc[2]) + cc[2] * cc2[k]) * ((1 - cc[3]) + cc[3]);
        albedo[k] *= tint;
      }
    }
    specMask = specMaskMode === 1 ? baseS[3] * detS[3] : 1;
  }

  let Nb = N;
  if (bumpMode > 0 && c0[2] > -0.5 && rawT && rawB) {
    const T = norm3(rawT), B = norm3(rawB);
    const bS = sampleLayer2D(decoded.dataPixels, decoded.tileSize, Math.round(c0[2]), uv[0], uv[1], false);
    let bx = bS[0] * 2 - 1, by = bS[1] * 2 - 1;
    let bz = Math.sqrt(Math.max(0, 1 - Math.min(bx * bx + by * by, 1)));
    let ts = norm3([bx, by, bz]);
    if (bumpMode === 2 && c1[0] > -0.5) {
      const dS = sampleLayer2D(decoded.dataPixels, decoded.tileSize, Math.round(c1[0]), uv[0] * c1[3], uv[1] * c1[3], false);
      const dx = dS[0] * 2 - 1, dy = dS[1] * 2 - 1;
      const dz = Math.sqrt(Math.max(0, 1 - Math.min(dx * dx + dy * dy, 1)));
      const dts = norm3([dx, dy, dz]);
      ts = norm3([ts[0] + dts[0], ts[1] + dts[1], ts[2]]);
    }
    Nb = norm3([0, 1, 2].map((k) => ts[0] * T[k] + ts[1] * B[k] + ts[2] * N[k]));
  }

  const ndv = dot3(Nb, V);
  const R = norm3([0, 1, 2].map((k) => 2 * ndv * Nb[k] - V[k]));

  const shVec = (i) => [sh[i * 3], sh[i * 3 + 1], sh[i * 3 + 2]];
  const sh312 = (p) => {
    const s3 = shVec(3), s1 = shVec(1), s2 = shVec(2);
    return [0, 1, 2].map((k) => s3[k] * p[0] + s1[k] * p[1] - s2[k] * p[2]);
  };
  const sh457 = (p) => {
    const s4 = shVec(4), s5 = shVec(5), s7 = shVec(7);
    return [0, 1, 2].map((k) => -s4[k] * p[0] + s5[k] * p[1] + s7[k] * p[2]);
  };
  const sh8866 = (p, w) => {
    const s8 = shVec(8), s6 = shVec(6), r3 = Math.sqrt(3);
    return [0, 1, 2].map((k) => (p[1] - p[0]) * s8[k] + (w - p[2]) * r3 * s6[k]);
  };

  const x1 = sh312(Nb);
  const x2 = sh457([Nb[0] * Nb[1], Nb[1] * Nb[2], Nb[2] * Nb[0]]);
  const x3 = sh8866([Nb[0] * Nb[0], Nb[1] * Nb[1], Nb[2] * Nb[2]], 1 / 3);
  const s0 = shVec(0);
  const ravi = [0, 1, 2].map((k) => Math.max(0, (0.886227 * s0[k] - 2 * 0.511664 * x1[k] - 2 * 0.429043 * x2[k] - 0.429043 * x3[k]) / Math.PI));

  const rough = c3[2];
  const specPower = rough > 0 ? 0.27291 * Math.pow(rough, -2.1973) : 0;
  const packed = lights ? (Array.isArray(lights) ? packSimpleLights(lights) : lights) : { count: 0, data: [] };
  const slDiff = [0, 0, 0], slSpec = [0, 0, 0];
  for (let i = 0; i < packed.count; i++) {
    const b = i * 20, d = packed.data;
    const toL = [d[b] - worldPos[0], d[b + 1] - worldPos[1], d[b + 2] - worldPos[2]];
    const d2 = dot3(toL, toL);
    if (d2 >= d[b + 16]) continue;
    const invD = 1 / Math.sqrt(Math.max(d2, 1e-12));
    const L = [toL[0] * invD, toL[1] * invD, toL[2] * invD];
    let fx = 1 / (d[b + 3] + d2);
    let fy = dot3(L, [d[b + 4], d[b + 5], d[b + 6]]);
    fx = Math.max(1e-4, fx * d[b + 12] + d[b + 14]);
    fy = Math.max(1e-4, fy * d[b + 13] + d[b + 15]);
    fy = Math.pow(fy, d[b + 11]) + d[b + 7];
    const combined = clamp01(fx) * clamp01(fy);
    const ndl = Math.max(0.05, dot3(Nb, L));
    const rdl = specPower > 0 ? Math.pow(Math.max(0, dot3(L, R)), specPower) : 0;
    for (let k = 0; k < 3; k++) {
      const rad = d[b + 8 + k] * combined;
      slDiff[k] += rad * ndl;
      slSpec[k] += rad * rdl;
    }
  }
  for (let k = 0; k < 3; k++) slSpec[k] *= specPower;

  const diffIrr = [0, 1, 2].map((k) => ravi[k] + slDiff[k]);
  const diffuseOut = [0, 1, 2].map((k) => c3[0] * diffIrr[k] * albedo[k]);
  let specOut = [0, 0, 0];
  let envOut = [0, 0, 0];
  let illumOut = [0, 0, 0];

  if ((matFlags & 1) !== 0) {
    const f0 = [0, 1, 2].map((k) => c6[k] * (1 - c3[3]) + albedo[k] * c3[3]);
    const specTint = [c5[0], c5[1], c5[2]];
    const Ldir = packed.count > 0
      ? norm3([packed.data[4], packed.data[5], packed.data[6]])
      : (sunDir ? norm3(sunDir) : [0, 0, 1]);
    const Lcol = packed.count > 0 ? [0, 0, 0] : (sunColor ?? [0, 0, 0]);
    const rl = dot3(R, Ldir);
    let shGlossy = [0, 0, 0];
    if (glossy) {
      const tang = [0, 1, 2].map((k) => V[k] - ndv * Nb[k]);
      const tLen = Math.hypot(tang[0], tang[1], tang[2]);
      const X = tLen > 1e-5
        ? tang.map((v) => v / tLen)
        : norm3(cross3(Math.abs(Nb[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0], Nb));
      const Y = cross3(Nb, X);
      const gu = dot3(V, X) + 0.5 / 32, gv = Math.max(rough, 0.05);
      const gc = sampleGlossyCPU(glossy, gu, gv, 0);
      const gd = sampleGlossyCPU(glossy, gu, gv, 1);
      const rf = Math.max(rl, 0) * 0.65 + 0.35;
      const loc2 = sh312(Nb).map((v) => -rf * v);
      const loc3 = sh312(X).map((v) => rf * v);
      const specP = [0, 1, 2].map((k) => gc[0] * s0[k] + gc[1] * loc2[k] + gc[2] * loc3[k]);
      const schP = [0, 1, 2].map((k) => gd[0] * s0[k] + gd[1] * loc2[k] + gd[2] * loc3[k]);
      if (c5[3] > 0.5) {
        const gp = sampleGlossyCPU(glossy, gu, gv, 2);
        const r3 = Math.sqrt(3);
        const n457 = sh457([Nb[1] * Nb[0], Nb[2] * Nb[1], Nb[0] * Nb[2]]);
        const n8866 = sh8866([Nb[0] * Nb[0], Nb[1] * Nb[1], Nb[2] * Nb[2]], 1 / 3);
        const loc6 = [0, 1, 2].map((k) => -r3 * rf * (n457[k] + 0.5 * n8866[k]));
        const xn457 = sh457([X[0] * Nb[1] + X[1] * Nb[0], X[1] * Nb[2] + X[2] * Nb[1], X[2] * Nb[0] + X[0] * Nb[2]]);
        const xn8866 = sh8866([X[0] * Nb[0], X[1] * Nb[1], X[2] * Nb[2]], 0);
        const loc7 = [0, 1, 2].map((k) => rf * (xn457[k] + xn8866[k]));
        const xx457 = sh457([X[0] * X[1] - Y[0] * Y[1], X[1] * X[2] - Y[1] * Y[2], X[2] * X[0] - Y[2] * Y[0]]);
        const xx8866 = sh8866([X[0] * X[0] - Y[0] * Y[0], X[1] * X[1] - Y[1] * Y[1], X[2] * X[2] - Y[2] * Y[2]], 0);
        const loc8 = [0, 1, 2].map((k) => -rf * (xx457[k] + 0.5 * xx8866[k]));
        for (let k = 0; k < 3; k++) {
          specP[k] += gc[3] * loc6[k] + gp[0] * loc7[k] + gp[1] * loc8[k];
          schP[k] += gd[3] * loc6[k] + gp[2] * loc7[k] + gp[3] * loc8[k];
        }
      }
      shGlossy = [0, 1, 2].map((k) => specP[k] * f0[k] + (1 - f0[k]) * schP[k]);
    }
    const analytic = [0, 0, 0];
    if (dot3(Lcol, Lcol) > 1e-8) {
      const nl = dot3(Nb, Ldir), nv = ndv;
      if (Math.min(nl, nv) > 0) {
        const H = norm3([V[0] + Ldir[0], V[1] + Ldir[1], V[2] + Ldir[2]]);
        const nh = dot3(Nb, H), vh = dot3(V, H);
        const gTerm = clamp01(2 * nh * Math.min(nl, nv) / (clamp01(vh) + 1e-5));
        const m = Math.max(rough, 0.05), c2h = Math.max(nh * nh, 1e-5);
        const d = Math.exp((c2h - 1) / (m * m * c2h)) / (m * m * c2h * c2h + 1e-5);
        for (let k = 0; k < 3; k++) {
          const root = Math.sqrt(Math.max(0, Math.min(0.999, f0[k])));
          const eta = (1 + root) / (1 - root);
          const g = Math.sqrt(Math.max(0, eta * eta + vh * vh - 1));
          const a = g + vh, b = g - vh;
          const r = (vh * a - 1) / (vh * b + 1);
          const fres = 0.5 * b * b / (a * a + 1e-5) * (1 + r * r);
          analytic[k] = Math.min(d * gTerm / (Math.PI * nv + 1e-5) * fres, nl + 1) * Lcol[k];
        }
      }
    }
    specOut = [0, 1, 2].map((k) =>
      specMask * c3[1] * specTint[k] * ((slSpec[k] * f0[k] + analytic[k]) * c4[1] + Math.max(shGlossy[k], 0) * c4[0])
    );
    if (envMapMode === 2 && c4[2] > 0) {
      const reflected = sampleCubeRGBA(decoded.cubeLevels, R, rough * c4[3] * 4);
      envOut = [0, 1, 2].map((k) =>
        reflected[k] * (c4[2] * specMask * c3[1]) * c7[k] * Math.max(shGlossy[k] * specTint[k], 0.001)
      );
    }
  }

  if ((matFlags & 2) !== 0 && c1[1] > -0.5 && c6[3] > 0) {
    const illS = sampleLayer2D(decoded.colorPixels, decoded.tileSize, Math.round(c1[1]), uv[0], uv[1], true);
    const ab = Math.max(illS[1] * 10 - 9, 0);
    illumOut = [0, 1, 2].map((k) => (ab + (1 - ab) * albedo[k]) * c6[3] * illS[k]);
  }

  const total = [0, 1, 2].map((k) => diffuseOut[k] + specOut[k] + envOut[k] + illumOut[k]);
  return { discarded, albedo, specMask, normal: Nb, diffuseOut, specOut, envOut, illumOut, total };
}
