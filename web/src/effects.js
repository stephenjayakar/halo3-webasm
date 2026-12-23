import { PROJECTILE_STRIDE } from "./packs.js";
import { SCENE_STORAGE } from "./postprocess.js";
import { createMat4, fromPosYawPitchRoll } from "./mat4.js";

export const REPLACED_EFFECTS = Object.freeze({
  lifts: true,
  projectiles: true,
  vfxKinds: Object.freeze([0, 1, 2, 3, 4, 5, 6]),
});

const MAX_QUADS = 4096;
const FLOATS_PER_VERT = 11; // pos(3), uv(2), color(4), meta(shape, seed)
const FLOATS_PER_QUAD = FLOATS_PER_VERT * 4;

const SHAPE_GLOW = 0;
const SHAPE_VOLUME = 1;
const SHAPE_SMOKE = 2;
const SHAPE_FLASH = 3;
const SHAPE_RING = 4;
const SHAPE_BOLT = 5;
const SHAPE_ARC = 6;

const FX_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec2 a_uv;
layout(location=2) in vec4 a_col;
layout(location=3) in vec2 a_meta;
uniform mat4 u_viewProj;
out vec2 v_uv;
out vec4 v_col;
out vec2 v_meta;
void main() {
  v_uv = a_uv;
  v_col = a_col;
  v_meta = a_meta;
  gl_Position = u_viewProj * vec4(a_pos, 1.0);
}`;

const FX_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec4 v_col;
in vec2 v_meta;
uniform float u_passMode; // 0.0 = alpha blend, 1.0 = additive
${SCENE_STORAGE}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.55;
  for (int i = 0; i < 3; i++) {
    v += a * noise2(p);
    p = p * 2.07 + vec2(7.13, 13.7);
    a *= 0.48;
  }
  return v;
}

void main() {
  int shape = int(floor(v_meta.x + 0.5));
  float seed = v_meta.y;
  float r2 = dot(v_uv, v_uv);
  float r = sqrt(r2);
  vec3 col = v_col.rgb;
  float a = v_col.a;

  if (shape == 0) {
    if (r >= 1.0) discard;
    float edge = smoothstep(1.0, 0.08, r);
    float core = exp(-r2 * 5.2);
    float halo = exp(-r2 * 2.1) * edge;
    col = mix(col, vec3(1.0), core * 0.45);
    a *= (halo * 0.65 + core * 0.55) * edge;
  } else if (shape == 1) {
    float u = abs(v_uv.x);
    float v = v_uv.y; // -1 base to +1 tip
    float across = exp(-u * u * 4.2) * smoothstep(1.0, 0.08, u);
    float baseFade = smoothstep(-1.0, -0.45, v);
    float tipFade = smoothstep(1.0, -0.15, v);
    float wave = 0.78 + 0.22 * sin(v * 9.0 - seed * 6.28318 + noise2(vec2(v_uv.x * 2.5, v * 3.0 - seed * 2.0)) * 2.2);
    float core = exp(-u * u * 11.0) * baseFade * tipFade;
    col = mix(col, vec3(1.0), core * 0.35);
    a *= across * baseFade * tipFade * wave;
  } else if (shape == 2) {
    if (r >= 1.0) discard;
    float ang = seed * 6.28318;
    float ca = cos(ang), sa = sin(ang);
    vec2 rotUv = vec2(v_uv.x * ca - v_uv.y * sa, v_uv.x * sa + v_uv.y * ca);
    float n = fbm(rotUv * 2.3 + vec2(seed * 11.7, seed * 5.3));
    float mask = smoothstep(1.0, 0.12, r) * smoothstep(0.18, 0.85, n + (1.0 - r) * 0.55);
    if (u_passMode > 0.5) {
      col = mix(col, vec3(1.0), exp(-r2 * 4.5) * n * 0.5);
    } else {
      col *= mix(0.68, 1.12, n);
    }
    a *= mask * (1.0 - r2 * 0.45);
  } else if (shape == 3) {
    if (r >= 1.0) discard;
    float ang = atan(v_uv.y, v_uv.x) + seed * 6.28318;
    float rays = pow(0.5 + 0.5 * cos(ang * 6.0), 4.0) * 0.45 + pow(0.5 + 0.5 * cos(ang * 3.0 + 0.8), 6.0) * 0.25;
    float core = exp(-r2 * 10.0);
    float glow = exp(-r * 3.1) * smoothstep(1.0, 0.05, r);
    float rayMask = exp(-r * 2.2) * rays * smoothstep(1.0, 0.1, r);
    col = mix(col, vec3(1.0), clamp(core * 0.85 + rayMask * 0.35, 0.0, 1.0));
    a *= (core + glow * 0.7 + rayMask) * smoothstep(1.0, 0.02, r);
  } else if (shape == 4) {
    if (r >= 1.0) discard;
    float ringPos = 0.74;
    float ringW = 0.14;
    float d = abs(r - ringPos) / ringW;
    float ang = atan(v_uv.y, v_uv.x);
    float shimmer = 0.82 + 0.18 * sin(ang * 7.0 + seed * 12.0);
    float ring = exp(-d * d * 1.8) * shimmer;
    float innerGlow = exp(-r2 * 3.0) * 0.2;
    col = mix(col, vec3(1.0), ring * 0.35);
    a *= (ring + innerGlow) * smoothstep(1.0, 0.82, r);
  } else if (shape == 5) {
    // Tapered energy bolt / comet streak: v = -1 tail, v = +1 head
    float headT = clamp((v_uv.y + 1.0) * 0.5, 0.0, 1.0);
    float widthAtV = mix(0.28, 1.0, pow(headT, 0.55)) * smoothstep(1.0, 0.72, v_uv.y);
    float uNorm = abs(v_uv.x) / max(widthAtV, 0.001);
    if (uNorm >= 1.0) discard;
    float across = exp(-uNorm * uNorm * 3.8) * smoothstep(1.0, 0.1, uNorm);
    float tailFade = smoothstep(-1.0, 0.25, v_uv.y);
    float headDist = length(vec2(v_uv.x * 1.35, (v_uv.y - 0.52) * 2.2));
    float headCore = exp(-headDist * headDist * 5.0);
    col = mix(col, vec3(1.0), clamp(headCore * 0.75 + exp(-uNorm * uNorm * 10.0) * headT * 0.35, 0.0, 1.0));
    a *= max(across * tailFade, headCore) * smoothstep(1.0, 0.78, v_uv.y);
  } else {
    // Electric arc / wisp filament
    float v = v_uv.y;
    float wave = sin(v * 11.0 + seed * 19.0) * 0.28 + sin(v * 23.0 - seed * 13.0) * 0.14;
    float dist = abs(v_uv.x - wave);
    float strand = exp(-dist * dist * 42.0);
    float glow = exp(-dist * dist * 7.5) * 0.45;
    float ends = smoothstep(-1.0, -0.55, v) * smoothstep(1.0, 0.55, v);
    col = mix(col, vec3(1.0), strand * 0.65);
    a *= (strand + glow) * ends;
  }

  if (a < 0.002) discard;
  writeScene(vec4(col, clamp(a, 0.0, 1.0)));
}`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`Effects shader compile failed: ${log}`);
  }
  return s;
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error(`Effects program link failed: ${log}`);
  }
  return {
    p,
    u_viewProj: gl.getUniformLocation(p, "u_viewProj"),
    u_passMode: gl.getUniformLocation(p, "u_passMode"),
    u_sceneRange: gl.getUniformLocation(p, "u_sceneRange"),
  };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function hash1(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function sampleColor(stops, t, fallback) {
  if (!Array.isArray(stops) || stops.length === 0) return fallback;
  if (stops.length === 1) return stops[0];
  const u = clamp01(t) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(u));
  const f = u - i;
  const a = stops[i];
  const b = stops[i + 1];
  return [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f)];
}

function unitDir(dx, dy, dz) {
  const len = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(len) || len < 1e-6) return [0, 0, 1, 0];
  return [dx / len, dy / len, dz / len, len];
}

function orthoFallback(ax, ay, az) {
  let sx, sy, sz;
  if (Math.abs(az) < 0.9) {
    sx = -ay;
    sy = ax;
    sz = 0;
  } else {
    sx = 0;
    sy = -az;
    sz = ay;
  }
  const sl = Math.hypot(sx, sy, sz) || 1;
  return [sx / sl, sy / sl, sz / sl];
}

export class Effects {
  static REPLACES = REPLACED_EFFECTS;

  constructor(gl, definition = null, tags = null) {
    if (tags) {
      // BTreeMap order in CompiledSandbox::compile. Reject an older asset
      // bundle rather than silently assigning a different shot's effects.
      const paths = Object.keys(tags).filter(k => k.endsWith(".projectile")).sort();
      if (definition?.format !== "H3FX2" ||
          paths.length !== definition.projectiles?.length ||
          paths.some((key, i) => key !== definition.projectiles[i].path)) {
        throw new Error("The projectile definitions and effects are from different builds. Rebuild the local asset packs.");
      }
    }
    this.gl = gl || null;
    this.definition = definition && typeof definition === "object" ? definition : {};
    this.replaces = REPLACED_EFFECTS;

    this.alphaVerts = new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
    this.alphaDists = new Float32Array(MAX_QUADS);
    this.alphaOrder = new Int32Array(MAX_QUADS);
    this.alphaSorted = new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
    this.alphaCount = 0;

    this.addVerts = new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
    this.addCount = 0;

    this._tmpMat = createMat4();

    this.prog = null;
    this.vao = null;
    this.vbo = null;
    this.ibo = null;

    if (this.gl) {
      this._initGl(this.gl);
    }
  }

  _initGl(gl) {
    this.prog = linkProgram(gl, FX_VS, FX_FS);
    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    this.ibo = gl.createBuffer();

    const indices = new Uint32Array(MAX_QUADS * 6);
    for (let i = 0; i < MAX_QUADS; i++) {
      const vi = i * 4;
      const ii = i * 6;
      indices[ii] = vi;
      indices[ii + 1] = vi + 1;
      indices[ii + 2] = vi + 2;
      indices[ii + 3] = vi;
      indices[ii + 4] = vi + 2;
      indices[ii + 5] = vi + 3;
    }

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.addVerts.byteLength, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    const stride = FLOATS_PER_VERT * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 20);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride, 36);

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ibo) gl.deleteBuffer(this.ibo);
    if (this.prog?.p) gl.deleteProgram(this.prog.p);
    this.vao = this.vbo = this.ibo = this.prog = null;
  }

  _pushQuad(additive, p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, p3x, p3y, p3z, r, g, b, a, shape, seed, camPos) {
    if (
      !Number.isFinite(p0x) || !Number.isFinite(p0y) || !Number.isFinite(p0z) ||
      !Number.isFinite(p2x) || !Number.isFinite(p2y) || !Number.isFinite(p2z) ||
      !Number.isFinite(a) || a <= 0.002
    ) {
      return;
    }
    const buf = additive ? this.addVerts : this.alphaVerts;
    let idx = additive ? this.addCount : this.alphaCount;
    if (idx >= MAX_QUADS) return;

    if (!additive) {
      const mx = (p0x + p2x) * 0.5 - camPos[0];
      const my = (p0y + p2y) * 0.5 - camPos[1];
      const mz = (p0z + p2z) * 0.5 - camPos[2];
      this.alphaDists[idx] = mx * mx + my * my + mz * mz;
      this.alphaOrder[idx] = idx;
      this.alphaCount = idx + 1;
    } else {
      this.addCount = idx + 1;
    }

    let o = idx * FLOATS_PER_QUAD;
    // v0 (-1, -1)
    buf[o++] = p0x; buf[o++] = p0y; buf[o++] = p0z; buf[o++] = -1; buf[o++] = -1;
    buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a; buf[o++] = shape; buf[o++] = seed;
    // v1 (+1, -1)
    buf[o++] = p1x; buf[o++] = p1y; buf[o++] = p1z; buf[o++] = 1; buf[o++] = -1;
    buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a; buf[o++] = shape; buf[o++] = seed;
    // v2 (+1, +1)
    buf[o++] = p2x; buf[o++] = p2y; buf[o++] = p2z; buf[o++] = 1; buf[o++] = 1;
    buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a; buf[o++] = shape; buf[o++] = seed;
    // v3 (-1, +1)
    buf[o++] = p3x; buf[o++] = p3y; buf[o++] = p3z; buf[o++] = -1; buf[o++] = 1;
    buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a; buf[o++] = shape; buf[o++] = seed;
  }

  _pushBillboard(additive, cx, cy, cz, radius, r, g, b, a, shape, seed, camPos) {
    if (!(radius > 1e-5)) return;
    let fx = camPos[0] - cx;
    let fy = camPos[1] - cy;
    let fz = camPos[2] - cz;
    const fl = Math.hypot(fx, fy, fz);
    if (fl < 1e-5) {
      fx = 1; fy = 0; fz = 0;
    } else {
      fx /= fl; fy /= fl; fz /= fl;
    }
    let rx, ry, rz;
    if (Math.abs(fz) < 0.96) {
      rx = -fy; ry = fx; rz = 0;
    } else {
      rx = 0; ry = -fz; rz = fy;
    }
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx = (rx / rl) * radius;
    ry = (ry / rl) * radius;
    rz = (rz / rl) * radius;
    const ux = (fy * rz - fz * ry);
    const uy = (fz * rx - fx * rz);
    const uz = (fx * ry - fy * rx);

    this._pushQuad(
      additive,
      cx - rx - ux, cy - ry - uy, cz - rz - uz,
      cx + rx - ux, cy + ry - uy, cz + rz - uz,
      cx + rx + ux, cy + ry + uy, cz + rz + uz,
      cx - rx + ux, cy - ry + uy, cz - rz + uz,
      r, g, b, a, shape, seed, camPos
    );
  }

  _pushRibbon(additive, ax, ay, az, bx, by, bz, halfWidthStart, halfWidthEnd, r, g, b, a, shape, seed, camPos, addEndCap = false) {
    const [dx, dy, dz, len] = unitDir(bx - ax, by - ay, bz - az);
    if (len < 1e-4) return;
    const mx = (ax + bx) * 0.5;
    const my = (ay + by) * 0.5;
    const mz = (az + bz) * 0.5;
    const [vx, vy, vz] = unitDir(camPos[0] - mx, camPos[1] - my, camPos[2] - mz);

    let sx = dy * vz - dz * vy;
    let sy = dz * vx - dx * vz;
    let sz = dx * vy - dy * vx;
    const sl = Math.hypot(sx, sy, sz);
    const viewDot = Math.abs(dx * vx + dy * vy + dz * vz);

    if (sl < 0.05) {
      [sx, sy, sz] = orthoFallback(dx, dy, dz);
    } else {
      sx /= sl; sy /= sl; sz /= sl;
    }

    const sx0 = sx * halfWidthStart, sy0 = sy * halfWidthStart, sz0 = sz * halfWidthStart;
    const sx1 = sx * halfWidthEnd, sy1 = sy * halfWidthEnd, sz1 = sz * halfWidthEnd;
    const ribbonAlpha = a * lerp(1.0, 0.35, clamp01((viewDot - 0.85) / 0.15));

    this._pushQuad(
      additive,
      ax - sx0, ay - sy0, az - sz0,
      ax + sx0, ay + sy0, az + sz0,
      bx + sx1, by + sy1, bz + sz1,
      bx - sx1, by - sy1, bz - sz1,
      r, g, b, ribbonAlpha, shape, seed, camPos
    );

    if (addEndCap && viewDot > 0.35) {
      const capR = Math.max(halfWidthStart, halfWidthEnd) * 1.15;
      const capA = a * clamp01((viewDot - 0.35) / 0.65) * 0.7;
      this._pushBillboard(additive, mx, my, mz, capR, r, g, b, capA, SHAPE_GLOW, seed, camPos);
    }
  }

  _buildLifts(lifts, timeSec, camPos) {
    if (!Array.isArray(lifts) || lifts.length === 0) return 0;
    const liftDefs = this.definition.lifts || {};
    let rendered = 0;

    for (let li = 0; li < lifts.length; li++) {
      const lift = lifts[li];
      if (!lift || !Array.isArray(lift.fields) || lift.fields.length === 0) continue;
      const def = liftDefs[lift.id] || null;
      const style = def?.style || "generic";
      const validFields = [];
      const seenKeys = new Set();

      for (const field of lift.fields) {
        if (!field || field.vehicles === true) continue;
        const dw = field.derived_world;
        if (!dw?.marker || !dw?.direction) continue;
        const m = dw.marker;
        const key = `${Math.round(m[0] * 10)},${Math.round(m[1] * 10)},${Math.round(m[2] * 10)}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        validFields.push(field);
      }
      if (validFields.length === 0) continue;
      rendered++;

      if (style === "column") {
        this._buildHolyLightLift(lift, validFields, def, timeSec, camPos, li);
      } else if (style === "arc") {
        this._buildGuardianArcLift(lift, validFields, def, timeSec, camPos, li);
      } else if (style === "pad") {
        this._buildMinilift(lift, validFields, def, timeSec, camPos, li);
      } else if (style === "river_plume") {
        this._buildRiverLift(lift, validFields, def, timeSec, camPos, li);
      } else {
        this._buildGenericLift(validFields, timeSec, camPos, li);
      }
    }
    return rendered;
  }

  _buildHolyLightLift(lift, fields, def, timeSec, camPos, seedBase) {
    const lv = def.volume?.layers?.[0];
    const col0 = lv?.colors?.[0] || [0.984, 0.667, 0.118];
    const col1 = lv?.colors?.[1] || [1.0, 0.886, 0.196];
    const length = lv?.length || 5.0;
    const thickLo = lv?.thickness?.[0] || 0.75;
    const thickHi = lv?.thickness?.[1] || 1.35;
    const baseZOff = Number.isFinite(def.base_z_offset) ? def.base_z_offset : 0.68;

    const upField = fields.find((f) => f.phantom?.["marker name"] === "up") || fields[0];
    const outField = fields.find((f) => f.phantom?.["marker name"] === "out");
    const m = upField.derived_world.marker;
    const [dx, dy, dz] = unitDir(
      upField.derived_world.direction[0],
      upField.derived_world.direction[1],
      upField.derived_world.direction[2]
    );
    // Lift the underground 'up' marker up to the authored scenario effect_scenery floor plane.
    const bx = m[0];
    const by = m[1];
    const bz = m[2] + baseZOff;
    const tx = bx + dx * length;
    const ty = by + dy * length;
    const tz = bz + dz * length;
    const pulse = 0.88 + 0.12 * Math.sin(timeSec * 3.2 + seedBase);

    // Outer warm golden volumetric column
    this._pushRibbon(
      true, bx, by, bz, tx, ty, tz,
      thickHi * 0.62, thickLo * 0.72,
      col0[0], col0[1], col0[2], 0.34 * pulse,
      SHAPE_VOLUME, timeSec * 0.55 + seedBase, camPos, true
    );
    // Inner bright golden-white core column
    this._pushRibbon(
      true, bx, by, bz, tx, ty, tz,
      thickLo * 0.42, thickLo * 0.28,
      col1[0], col1[1], col1[2], 0.46 * pulse,
      SHAPE_VOLUME, timeSec * 0.85 + seedBase + 1.7, camPos, true
    );
    // Floor emitter soft halo
    this._pushBillboard(
      true, bx, by, bz + 0.12, thickHi * 0.78,
      col1[0], col1[1], col1[2], 0.36 * pulse,
      SHAPE_GLOW, seedBase, camPos
    );

    // Rising golden motes & soft wisps
    const moteCount = 10;
    for (let i = 0; i < moteCount; i++) {
      const h = (timeSec * (0.42 + hash1(seedBase * 31 + i) * 0.22) + i / moteCount) % 1.0;
      const ang = i * 2.39996 + timeSec * 0.8;
      const rad = (0.14 + hash1(i * 17 + seedBase) * 0.42) * thickLo;
      const px = bx + dx * (h * length) + Math.cos(ang) * rad;
      const py = by + dy * (h * length) + Math.sin(ang) * rad;
      const pz = bz + dz * (h * length);
      const fade = Math.sin(h * Math.PI);
      const c = sampleColor([col0, col1], h, col1);
      this._pushBillboard(
        true, px, py, pz, 0.18 + 0.16 * hash1(i + 5),
        c[0], c[1], c[2], 0.34 * fade,
        i % 3 === 0 ? SHAPE_SMOKE : SHAPE_GLOW, i * 0.37 + timeSec * 0.2, camPos
      );
    }

    // Upper exit push plume along 'out' direction
    if (outField) {
      const om = outField.derived_world.marker;
      const [ox, oy, oz] = unitDir(
        outField.derived_world.direction[0],
        outField.derived_world.direction[1],
        outField.derived_world.direction[2]
      );
      this._pushRibbon(
        true, om[0], om[1], om[2], om[0] + ox * 1.35, om[1] + oy * 1.35, om[2] + oz * 1.35,
        0.55, 0.28, col1[0], col1[1], col1[2], 0.26 * pulse,
        SHAPE_VOLUME, timeSec * 0.9 + 3.1, camPos, false
      );
    }
  }

  _buildGuardianArcLift(lift, fields, def, timeSec, camPos, seedBase) {
    const lv = def.volume?.layers?.[0];
    const col = lv?.colors?.[0] || [0.322, 0.639, 1.0];
    const thickLo = lv?.thickness?.[0] || 0.65;
    const thickHi = lv?.thickness?.[1] || 0.85;
    const off = lv?.offset || 0.2;

    // Order markers along launch arc: out -> out2 -> out3 (skip underground zero-vel 'up' as a separate beam)
    const byName = new Map();
    for (const f of fields) {
      byName.set(f.phantom?.["marker name"] || "", f);
    }
    const arcFields = ["out", "out2", "out3"].map((n) => byName.get(n)).filter(Boolean);
    const upField = byName.get("up");

    const pts = [];
    if (upField && arcFields.length > 0) {
      // Shift emitter start slightly above 'up' along its direction so it sits cleanly at the pad mouth.
      const um = upField.derived_world.marker;
      const [ux, uy, uz] = unitDir(
        upField.derived_world.direction[0],
        upField.derived_world.direction[1],
        upField.derived_world.direction[2]
      );
      pts.push([um[0] + ux * (off + 0.18), um[1] + uy * (off + 0.18), um[2] + uz * (off + 0.18)]);
    }
    for (const f of arcFields) {
      pts.push(f.derived_world.marker);
    }
    if (arcFields.length > 0) {
      const last = arcFields[arcFields.length - 1];
      const lm = last.derived_world.marker;
      const [lx, ly, lz] = unitDir(
        last.derived_world.direction[0],
        last.derived_world.direction[1],
        last.derived_world.direction[2]
      );
      pts.push([lm[0] + lx * 0.9, lm[1] + ly * 0.9, lm[2] + lz * 0.9]);
    }
    if (pts.length < 2) return;

    const pulse = 0.88 + 0.12 * Math.sin(timeSec * 4.2 + seedBase * 1.3);
    const segCount = pts.length - 1;
    for (let s = 0; s < segCount; s++) {
      const t0 = s / segCount;
      const t1 = (s + 1) / segCount;
      const a0 = pts[s];
      const a1 = pts[s + 1];
      const w0 = lerp(thickHi * 0.56, thickLo * 0.34, t0);
      const w1 = lerp(thickHi * 0.56, thickLo * 0.34, t1);
      const fade = lerp(1.0, 0.35, (t0 + t1) * 0.5);

      this._pushRibbon(
        true, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2],
        w0, w1, col[0], col[1], col[2], 0.32 * fade * pulse,
        SHAPE_VOLUME, timeSec * 1.15 - s * 0.4 + seedBase, camPos, s === 0
      );
      this._pushRibbon(
        true, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2],
        w0 * 0.45, w1 * 0.45, Math.min(1, col[0] + 0.25), Math.min(1, col[1] + 0.25), 1.0, 0.38 * fade * pulse,
        SHAPE_VOLUME, timeSec * 1.65 - s * 0.4 + seedBase + 2.0, camPos, false
      );
    }

    // Emitter base glow
    this._pushBillboard(
      true, pts[0][0], pts[0][1], pts[0][2], thickHi * 0.62,
      col[0], col[1], col[2], 0.42 * pulse,
      SHAPE_GLOW, seedBase, camPos
    );

    // Coherent rising energy wisps and sparks flowing along the arc
    const particleCount = 12;
    for (let i = 0; i < particleCount; i++) {
      const u = (timeSec * (0.62 + hash1(i * 13 + seedBase) * 0.25) + i / particleCount) % 1.0;
      const segF = u * segCount;
      const si = Math.min(segCount - 1, Math.floor(segF));
      const sf = segF - si;
      const pA = pts[si];
      const pB = pts[si + 1];
      const [dx, dy, dz] = unitDir(pB[0] - pA[0], pB[1] - pA[1], pB[2] - pA[2]);
      const [ox, oy, oz] = orthoFallback(dx, dy, dz);
      const bx = dy * oz - dz * oy;
      const by = dz * ox - dx * oz;
      const bz = dx * oy - dy * ox;
      const ang = i * 2.4 + timeSec * 1.4;
      const rad = (0.08 + hash1(i * 7 + seedBase) * 0.24) * (1.0 - u * 0.35);
      const px = lerp(pA[0], pB[0], sf) + (ox * Math.cos(ang) + bx * Math.sin(ang)) * rad;
      const py = lerp(pA[1], pB[1], sf) + (oy * Math.cos(ang) + by * Math.sin(ang)) * rad;
      const pz = lerp(pA[2], pB[2], sf) + (oz * Math.cos(ang) + bz * Math.sin(ang)) * rad;
      const fade = Math.sin(u * Math.PI);

      if (i % 3 === 0) {
        this._pushBillboard(
          true, px, py, pz, 0.22 + 0.14 * u,
          col[0], col[1], col[2], 0.26 * fade,
          SHAPE_SMOKE, i * 0.51 + seedBase, camPos
        );
      } else {
        this._pushRibbon(
          true, px - dx * 0.18, py - dy * 0.18, pz - dz * 0.18,
          px + dx * 0.22, py + dy * 0.22, pz + dz * 0.22,
          0.03, 0.045, 0.72, 0.88, 1.0, 0.58 * fade,
          SHAPE_BOLT, i + seedBase, camPos, false
        );
      }
    }
  }

  _buildMinilift(lift, fields, def, timeSec, camPos, seedBase) {
    const lv = def.volume?.layers?.[0];
    const col = lv?.colors?.[0] || [0.125, 0.537, 1.0];
    const length = lv?.length || 0.65;
    const thickLo = lv?.thickness?.[0] || 0.15;
    const thickHi = lv?.thickness?.[1] || 0.25;
    const outField = fields.find((f) => f.phantom?.["marker name"] === "out") || fields[0];
    const [dx, dy, dz] = unitDir(
      outField.derived_world.direction[0],
      outField.derived_world.direction[1],
      outField.derived_world.direction[2]
    );
    const pulse = 0.88 + 0.12 * Math.sin(timeSec * 5.0 + seedBase);

    // Transform authored fx_minilift_pad markers to world coordinates using lift placement.
    const pads = [];
    const localPads = def.pad_markers_local;
    if (Array.isArray(localPads) && localPads.length > 0 && lift.position && lift.rotation) {
      const m = this._tmpMat;
      const sc = lift.scale || 1;
      fromPosYawPitchRoll(m, lift.position[0], lift.position[1], lift.position[2], lift.rotation[0], lift.rotation[1], lift.rotation[2], sc);
      for (const lp of localPads) {
        pads.push([
          m[0] * lp[0] + m[4] * lp[1] + m[8] * lp[2] + m[12],
          m[1] * lp[0] + m[5] * lp[1] + m[9] * lp[2] + m[13],
          m[2] * lp[0] + m[6] * lp[1] + m[10] * lp[2] + m[14],
        ]);
      }
    } else {
      pads.push(outField.derived_world.marker);
    }

    for (let pi = 0; pi < pads.length; pi++) {
      const p = pads[pi];
      const jetLen = length * 1.45;
      this._pushRibbon(
        true, p[0], p[1], p[2],
        p[0] + dx * jetLen, p[1] + dy * jetLen, p[2] + dz * jetLen,
        thickHi * 0.9, thickLo * 0.65,
        col[0], col[1], col[2], 0.42 * pulse,
        SHAPE_VOLUME, timeSec * 1.3 + pi * 0.7, camPos, true
      );
      this._pushBillboard(
        true, p[0], p[1], p[2], thickHi * 0.95,
        0.55, 0.85, 1.0, 0.36 * pulse,
        SHAPE_GLOW, pi + seedBase, camPos
      );
      for (let k = 0; k < 3; k++) {
        const u = (timeSec * 1.15 + (pi * 3 + k) / 9) % 1.0;
        const px = p[0] + dx * (u * jetLen * 1.25);
        const py = p[1] + dy * (u * jetLen * 1.25);
        const pz = p[2] + dz * (u * jetLen * 1.25);
        this._pushBillboard(
          true, px, py, pz, 0.08 + 0.05 * (1 - u),
          0.65, 0.9, 1.0, 0.45 * Math.sin(u * Math.PI),
          SHAPE_GLOW, k + pi * 3, camPos
        );
      }
    }
  }

  _buildRiverLift(lift, fields, def, timeSec, camPos, seedBase) {
    // Only non-vehicle field(s); Valhalla has 1 biped 'fire' field after filtering vehicles===true.
    const field = fields[0];
    const m = field.derived_world.marker;
    const [dx, dy, dz] = unitDir(
      field.derived_world.direction[0],
      field.derived_world.direction[1],
      field.derived_world.direction[2]
    );
    const maxVel = field.phantom?.["direction max vel"] ?? 11.0;
    const isLong = maxVel >= (def.long_min_vel ?? 10.0);
    const eff = isLong ? def.long : def.short;
    const emitters = eff?.emitters || [];

    const lightEm = emitters.find((e) => e.particle.includes("antigrav_light"));
    const smokeEm = emitters.find((e) => e.particle.includes("wispy_smoke"));
    const sparkEm = emitters.find((e) => e.particle.includes("spark"));

    const colLight = lightEm?.colors?.[0] || [0.302, 0.486, 1.0];
    const colSmoke = smokeEm?.colors || [[0.294, 0.447, 0.988], [0.129, 0.043, 0.51]];
    const colSpark = sparkEm?.colors?.[0] || [0.263, 0.416, 0.953];

    const plumeLen = isLong ? 2.6 : 1.75;
    const rad = Math.max(0.32, lightEm?.radius?.[1] || lightEm?.radius?.[0] || 0.4);
    const pulse = 0.88 + 0.12 * Math.sin(timeSec * 4.8 + seedBase);

    // Volumetric antigrav core + outer soft plume
    this._pushRibbon(
      true, m[0], m[1], m[2],
      m[0] + dx * plumeLen, m[1] + dy * plumeLen, m[2] + dz * plumeLen,
      rad * 1.35, rad * 0.65,
      colLight[0], colLight[1], colLight[2], 0.36 * pulse,
      SHAPE_VOLUME, timeSec * 1.3 + seedBase, camPos, true
    );
    this._pushRibbon(
      true, m[0], m[1], m[2],
      m[0] + dx * (plumeLen * 0.85), m[1] + dy * (plumeLen * 0.85), m[2] + dz * (plumeLen * 0.85),
      rad * 0.62, rad * 0.25,
      0.72, 0.88, 1.0, 0.45 * pulse,
      SHAPE_VOLUME, timeSec * 1.8 + seedBase + 1.5, camPos, false
    );
    this._pushBillboard(
      true, m[0] + dx * 0.15, m[1] + dy * 0.15, m[2] + dz * 0.15, rad * 1.25,
      colLight[0], colLight[1], colLight[2], 0.42 * pulse,
      SHAPE_GLOW, seedBase, camPos
    );

    const [ox, oy, oz] = orthoFallback(dx, dy, dz);
    const bx = dy * oz - dz * oy;
    const by = dz * ox - dx * oz;
    const bz = dx * oy - dy * ox;

    // Rising wispy additive puffs + fast sparks matching man_cannon.effect / mini_man_cannon.effect
    const wispCount = 8;
    const wispVel = smokeEm?.velocity?.[0] || 3.5;
    const wispLife = smokeEm?.lifespan?.[1] || 0.55;
    const wispTravel = Math.min(plumeLen * 1.35, wispVel * wispLife);
    for (let i = 0; i < wispCount; i++) {
      const u = (timeSec / Math.max(0.2, wispLife) + i / wispCount) % 1.0;
      const ang = i * 2.39996 + timeSec * 1.1;
      const rOff = (0.08 + hash1(seedBase * 19 + i) * rad * 0.65) * (1.0 - u * 0.3);
      const px = m[0] + dx * (u * wispTravel) + (ox * Math.cos(ang) + bx * Math.sin(ang)) * rOff;
      const py = m[1] + dy * (u * wispTravel) + (oy * Math.cos(ang) + by * Math.sin(ang)) * rOff;
      const pz = m[2] + dz * (u * wispTravel) + (oz * Math.cos(ang) + bz * Math.sin(ang)) * rOff;
      const c = sampleColor(colSmoke, u, colLight);
      const sz = lerp(smokeEm?.size?.[0] || 0.3, smokeEm?.size?.[1] || 0.4, u) * 0.9;
      this._pushBillboard(
        true, px, py, pz, sz,
        c[0], c[1], c[2], 0.30 * Math.sin(u * Math.PI),
        SHAPE_SMOKE, i * 0.41 + seedBase, camPos
      );
    }

    const sparkCount = 8;
    const sparkLife = sparkEm?.lifespan?.[0] || 0.4;
    const sparkTravel = Math.min(plumeLen * 1.5, (sparkEm?.velocity?.[1] || 4.0) * sparkLife);
    for (let i = 0; i < sparkCount; i++) {
      const u = (timeSec / Math.max(0.2, sparkLife) + (i + 0.37) / sparkCount) % 1.0;
      const ang = i * 3.1 + seedBase;
      const rOff = (0.1 + hash1(i * 23 + seedBase) * rad * 0.85) * (1.0 - u * 0.45);
      const px = m[0] + dx * (u * sparkTravel) + (ox * Math.cos(ang) + bx * Math.sin(ang)) * rOff;
      const py = m[1] + dy * (u * sparkTravel) + (oy * Math.cos(ang) + by * Math.sin(ang)) * rOff;
      const pz = m[2] + dz * (u * sparkTravel) + (oz * Math.cos(ang) + bz * Math.sin(ang)) * rOff;
      this._pushRibbon(
        true, px - dx * 0.14, py - dy * 0.14, pz - dz * 0.14,
        px + dx * 0.18, py + dy * 0.18, pz + dz * 0.18,
        0.024, 0.036, colSpark[0], colSpark[1], colSpark[2], 0.65 * Math.sin(u * Math.PI),
        SHAPE_BOLT, i + seedBase, camPos, false
      );
    }
  }

  _buildGenericLift(fields, timeSec, camPos, seedBase) {
    for (let i = 0; i < fields.length; i++) {
      const dw = fields[i].derived_world;
      const m = dw.marker;
      const [dx, dy, dz] = unitDir(dw.direction[0], dw.direction[1], dw.direction[2]);
      this._pushRibbon(
        true, m[0], m[1], m[2], m[0] + dx * 1.6, m[1] + dy * 1.6, m[2] + dz * 1.6,
        0.35, 0.18, 0.32, 0.64, 1.0, 0.38,
        SHAPE_VOLUME, timeSec + seedBase + i, camPos, true
      );
    }
  }

  _resolveProjectileProfile(definition, age) {
    const events = definition.events;
    for (let i = events.length - 1; i >= 0; i--) {
      if (age >= events[i].start) return events[i];
    }
    return null;
  }

  _buildProjectiles(f, projsOff, projCount, muzzles, timeSec, camPos) {
    if (!f || !projCount) return 0;
    let rendered = 0;

    for (let i = 0; i < projCount; i++) {
      const o = projsOff + i * PROJECTILE_STRIDE;
      const definition = this.definition.projectiles[f[o + 13]];
      const age = f[o + 16];
      if (!definition || age < 0) continue; // Embedded shard, rendered by the model pass.
      const profile = this._resolveProjectileProfile(definition, age);
      const rad = f[o + 12];
      const r = f[o + 9], g = f[o + 10], b = f[o + 11];
      const vx = f[o + 6], vy = f[o + 7], vz = f[o + 8];
      const emitter = f[o + 15];
      const tip = muzzles && emitter ? muzzles[emitter] : null;
      const prevX = tip ? tip[0] : f[o + 3];
      const prevY = tip ? tip[1] : f[o + 4];
      const prevZ = tip ? tip[2] : f[o + 5];

      // First-frame interpolation uses the animated marker as its origin.
      // Converge on the simulation trajectory by the end of the first tick.
      const correction = tip ? 1 - clamp01(age * 30) : 0;
      const px = f[o] + (prevX - f[o + 3]) * correction;
      const py = f[o + 1] + (prevY - f[o + 4]) * correction;
      const pz = f[o + 2] + (prevZ - f[o + 5]) * correction;
      const [segX, segY, segZ, segLen] = unitDir(px - prevX, py - prevY, pz - prevZ);
      const [fx, fy, fz] = segLen > 1e-6 ? [segX, segY, segZ] : unitDir(vx, vy, vz);
      rendered++;

      if (profile?.volume) {
        const layers = profile?.volume?.layers || [];
        if (layers.length > 0) {
          for (let li = 0; li < layers.length; li++) {
            const lv = layers[li];
            const isHalo = li > 0 || lv.name.includes("outer");
            const cTail = lv.colors?.[0] || [r, g, b];
            const cHead = lv.colors?.[lv.colors.length - 1] || cTail;
            const tailOff = lv.offset;
            const len = tip ? Math.min(lv.length, segLen - tailOff) : lv.length;
            if (len <= 0) continue;
            const width = Math.max(0.025, lv.thickness?.[1] || rad || 0.05);
            const alpha = clamp01((lv.alpha?.[1] ?? (isHalo ? 0.45 : 0.95)) * (isHalo ? 0.72 : 0.95));

            const headX = px - fx * tailOff;
            const headY = py - fy * tailOff;
            const headZ = pz - fz * tailOff;
            const tailX = headX - fx * len;
            const tailY = headY - fy * len;
            const tailZ = headZ - fz * len;

            this._pushRibbon(
              true, tailX, tailY, tailZ, headX, headY, headZ,
              Math.max(0, lv.thickness[0]), width,
              lerp(cTail[0], cHead[0], 0.55),
              lerp(cTail[1], cHead[1], 0.55),
              lerp(cTail[2], cHead[2], 0.55),
              alpha,
              SHAPE_BOLT, i * 0.73 + li + timeSec * 4.0, camPos, !isHalo
            );
          }
          // Bright head core glow (visible head-on and from side)
          const core = layers[0];
          const hc = core.colors?.[core.colors.length - 1] || [r, g, b];
          const coreR = Math.max(0.05, (core.thickness?.[1] || rad) * 2.1);
          this._pushBillboard(
            true, px, py, pz, coreR,
            hc[0], hc[1], hc[2], 0.85,
            SHAPE_GLOW, i * 0.31, camPos
          );
        }

        // The supplied particle systems own exhaust and smoke.
      } else if (definition.grenade) {
        // Grenade flight trails (3D grenade model is drawn by parent)
        const cn = profile?.contrail?.layers?.[0];
        const trailLen = Math.max(0.25, Math.min(1.1, segLen * 2.4));
        const tx = px - fx * trailLen, ty = py - fy * trailLen, tz = pz - fz * trailLen;
        if (definition.grenade === "plasma_grenade") {
          const col = cn?.colors?.[0] || [0.365, 0.388, 1.0];
          const w = Math.max(0.05, cn?.size?.[1] || 0.09);
          this._pushRibbon(true, tx, ty, tz, px, py, pz, w * 0.35, w, col[0], col[1], col[2], 0.72, SHAPE_BOLT, i, camPos, true);
          this._pushBillboard(true, px, py, pz, w * 2.1, 0.65, 0.78, 1.0, 0.78, SHAPE_FLASH, timeSec * 1.4 + i, camPos);
        } else if (cn) {
          // Grenade smoke uses projectile particle attachments. Keep only
          // the trail defined in the associated contrail tag.
          const col=cn.colors[0];
          const alpha=Math.max(...cn.alpha);
          if (alpha>0) this._pushRibbon(cn.blend!==3 && cn.blend!==4,
            tx,ty,tz,px,py,pz,cn.size[0]*.5,cn.size[1]*.5,
            col[0],col[1],col[2],alpha,SHAPE_BOLT,i,camPos,true);
        }
      } else if (definition.name.endsWith("_beam") && !profile?.contrail) {
        const w = Math.max(0.035, rad * 1.6);
        this._pushRibbon(true, prevX, prevY, prevZ, px, py, pz, w * 1.8, w * 1.8, r, g, b, 0.45, SHAPE_VOLUME, i, camPos);
        this._pushRibbon(true, prevX, prevY, prevZ, px, py, pz, w * 0.6, w * 0.6, 1.0, 1.0, 1.0, 0.85, SHAPE_VOLUME, i + 1, camPos);
      }
      if (!definition.grenade && segLen > 1e-6 && profile?.contrail) {
        // A contrail may have several independent layers, including two
        // alpha-blended vapor layers and a smaller additive core on sniper.
        for (const layer of profile.contrail.layers) {
          const [head, tail] = layer.size;
          const [cr,cg,cb] = layer.colors[0];
          const additive = layer.blend !== 3 && layer.blend !== 4;
          const alpha = Math.max(...layer.alpha);
          if (alpha <= 0 || Math.max(head, tail) <= 0) continue;
          this._pushRibbon(additive, prevX, prevY, prevZ, px, py, pz,
            tail * 0.5, head * 0.5, cr, cg, cb, alpha,
            additive ? SHAPE_BOLT : SHAPE_VOLUME, i, camPos);
        }
      }
    }
    return rendered;
  }

  // Explosion, hammer and shield collapse dispatch through SurfaceHits.
  // H3RF carries their transient lights for other passes, not sprite emitters.
  _buildVfx(f, vfxOff, vfxCount, muzzles, timeSec, camPos) {
    let rendered = 0;

    if (f && vfxCount > 0) {
      for (let i = 0; i < vfxCount; i++) {
        const o = vfxOff + i * 13;
        const r = f[o + 6], g = f[o + 7], b = f[o + 8];
        const rad = Math.max(0.001, f[o + 9]);
        const age = clamp01(f[o + 10]);
        const fade = 1.0 - age;
        const kind = Math.round(f[o + 11]);
        if (kind === 3 || kind === 5 || kind === 7) continue;
        const emitter = f[o + 12];
        const tip = muzzles && emitter ? muzzles[emitter] : null;
        const x = tip ? tip[0] : f[o];
        const y = tip ? tip[1] : f[o + 1];
        const z = tip ? tip[2] : f[o + 2];
        const ex = f[o + 3], ey = f[o + 4], ez = f[o + 5];
        rendered++;

        if (kind === 1) {
          // MuzzleFlash: soft starburst corona + bright core
          const sz = Math.max(0.08, rad * (0.55 + 0.65 * fade));
          this._pushBillboard(true, x, y, z, sz * 1.45, r, g, b, 0.9 * fade, SHAPE_FLASH, i * 0.71 + timeSec * 19.0, camPos);
          this._pushBillboard(true, x, y, z, sz * 0.75, 1.0, 0.96, 0.88, 0.85 * fade, SHAPE_GLOW, i * 0.37, camPos);
        } else if (kind === 0 || kind === 4 || kind === 6) {
          // Tracer (0), SwordSlash (4), Beam (6)
          const w = Math.max(0.015, rad * (0.5 + 0.7 * fade));
          if (kind === 6) {
            // Layered energy beam with bright core + soft outer bloom
            this._pushRibbon(true, x, y, z, ex, ey, ez, w * 2.2, w * 2.2, r, g, b, 0.48 * fade, SHAPE_VOLUME, i + timeSec * 3.0, camPos, false);
            this._pushRibbon(true, x, y, z, ex, ey, ez, w * 0.7, w * 0.7, 1.0, 1.0, 1.0, 0.88 * fade, SHAPE_VOLUME, i + timeSec * 5.0, camPos, false);
          } else if (kind === 4) {
            // Sword slash energy arc
            this._pushRibbon(true, x, y, z, ex, ey, ez, w * 1.6, w * 1.6, r, g, b, 0.78 * fade, SHAPE_ARC, i + timeSec * 8.0, camPos, false);
          } else {
            // Tapered tracer streak
            this._pushRibbon(true, x, y, z, ex, ey, ez, w * 0.5, w * 1.25, r, g, b, 0.85 * fade, SHAPE_BOLT, i, camPos, false);
          }
        } else if (kind === 2) {
          // ShieldImpact: soft expanding energy ripple + flash + sparks
          const ringR = Math.max(0.14, rad * (0.45 + 1.05 * age));
          this._pushBillboard(true, x, y, z, ringR, r, g, b, 0.75 * fade, SHAPE_RING, i * 0.5 + age, camPos);
          this._pushBillboard(true, x, y, z, ringR * 0.65, 1.0, 0.96, 1.0, 0.62 * fade * fade, SHAPE_FLASH, i * 0.9, camPos);
        }
      }
    }
    return rendered;
  }

  _sortAlphaQuads() {
    const n = this.alphaCount;
    if (n <= 1) return this.alphaVerts;
    const order = this.alphaOrder;
    const dists = this.alphaDists;
    // Insertion sort is fast and allocation-free for typical smoke quad counts (<= 150).
    for (let i = 1; i < n; i++) {
      const key = order[i];
      const kd = dists[key];
      let j = i - 1;
      while (j >= 0 && dists[order[j]] < kd) {
        order[j + 1] = order[j];
        j--;
      }
      order[j + 1] = key;
    }
    const src = this.alphaVerts;
    const dst = this.alphaSorted;
    for (let i = 0; i < n; i++) {
      const sOff = order[i] * FLOATS_PER_QUAD;
      dst.set(src.subarray(sOff, sOff + FLOATS_PER_QUAD), i * FLOATS_PER_QUAD);
    }
    return dst;
  }

  buildGeometry({
    camPos = [0, 0, 0],
    timeSec = 0,
    lifts = null,
    f = null,
    projsOff = 0,
    projCount = 0,
    vfxOff = 0,
    vfxCount = 0,
    muzzles = null,
  } = {}) {
    this.alphaCount = 0;
    this.addCount = 0;

    const t = Number.isFinite(timeSec) ? timeSec : 0;
    const cam = Array.isArray(camPos) || ArrayBuffer.isView(camPos) ? camPos : [0, 0, 0];

    const liftsRendered = this._buildLifts(lifts, t, cam);
    const projsRendered = this._buildProjectiles(f, projsOff, projCount, muzzles, t, cam);
    const vfxRendered = this._buildVfx(f, vfxOff, vfxCount, muzzles, t, cam);

    return {
      alphaQuads: this.alphaCount,
      addQuads: this.addCount,
      totalQuads: this.alphaCount + this.addCount,
      liftsRendered,
      projsRendered,
      vfxRendered,
    };
  }

  draw({
    viewProj,
    sceneRange = 0,
    camPos,
    timeSec = 0,
    lifts = null,
    f = null,
    projsOff = 0,
    projCount = 0,
    vfxOff = 0,
    vfxCount = 0,
    muzzles = null,
  } = {}) {
    const stats = this.buildGeometry({
      camPos,
      timeSec,
      lifts,
      f,
      projsOff,
      projCount,
      vfxOff,
      vfxCount,
      muzzles,
    });

    const gl = this.gl;
    if (!gl || !this.prog || stats.totalQuads === 0) {
      return { ...stats, drawCalls: 0, tris: 0 };
    }

    let drawCalls = 0;
    let tris = 0;

    if (sceneRange > 0 && typeof gl.flush === "function") gl.flush();

    gl.useProgram(this.prog.p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.uniformMatrix4fv(this.prog.u_viewProj, false, viewProj);
    gl.uniform1f(this.prog.u_sceneRange, sceneRange);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);

    if (this.alphaCount > 0) {
      const sorted = this._sortAlphaQuads();
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, sorted.subarray(0, this.alphaCount * FLOATS_PER_QUAD));
      gl.uniform1f(this.prog.u_passMode, 0.0);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawElements(gl.TRIANGLES, this.alphaCount * 6, gl.UNSIGNED_INT, 0);
      drawCalls++;
      tris += this.alphaCount * 2;
    }

    if (this.addCount > 0) {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.addVerts.subarray(0, this.addCount * FLOATS_PER_QUAD));
      gl.uniform1f(this.prog.u_passMode, 1.0);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
      gl.drawElements(gl.TRIANGLES, this.addCount * 6, gl.UNSIGNED_INT, 0);
      drawCalls++;
      tris += this.addCount * 2;
    }

    // Restore clean WebGL state
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(null);

    return { ...stats, drawCalls, tris };
  }
}
