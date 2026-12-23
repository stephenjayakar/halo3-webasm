// WebGL2 adapter for Halo 3 impact particles (backed by crates/h3-sim/src/impact_particles.rs
// and crates/h3-sim/native/impact_particles.cpp.in).
// Compatible with web/src/renderer.js and web/src/postprocess.js SCENE_STORAGE (HDR outColor + outDark).

import { bindEnvironmentUniforms, ENV_GLSL, ENV_UNIFORM_NAMES } from "./environment.js";
import { SH_GLSL } from "./model_materials.js";
import { SCENE_STORAGE } from "./postprocess.js";
import { ParticleDisplacement } from "./particle_displacement.js";

export const PARTICLE_RENDER_STRIDE = 24;

const MAX_QUADS = 4096;
export const PARTICLE_VERTEX_STRIDE = 22; // pos(3), UVs(4+4), color(4), options(4), surface normal(3)
const FLOATS_PER_VERT = PARTICLE_VERTEX_STRIDE;
const FLOATS_PER_QUAD = FLOATS_PER_VERT * 4;
const TWO_PI = Math.PI * 2;

const BUCKET_ALPHA = 0;
const BUCKET_ADD_SRC_ALPHA = 1;
const BUCKET_ADD = 2;
const BUCKET_PREMUL = 3;
const BUCKET_MULTIPLY = 4;
const BUCKET_DISTORTION = 5;
const BUCKET_COUNT = 6;

// particle_render_hlsl.hlsl_include, read_particle_interpolators and
// sample_diffuse. Keep source UVs until the fragment stage. A plate can
// cross its wrap seam, use negative dimensions or span several repetitions.
const IP_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec4 a_uv;   // billboard coordinates, sprite frame 0
layout(location=2) in vec4 a_pal;  // sprite frame 1, blend weight, material
layout(location=3) in vec4 a_col;
layout(location=4) in vec4 a_opts; // black point, palette V, near range & cutoff
layout(location=5) in vec3 a_normal;
uniform mat4 u_viewProj;
uniform vec3 u_eye;
uniform bool u_environment;
out vec3 v_normal;
out vec3 v_add;
flat out float v_lighting;
${ENV_GLSL.fog}
${SH_GLSL}
uniform highp sampler2D u_materials;
out vec4 v_uv;
out vec4 v_color;
out vec2 v_frame;
flat out vec3 v_sample;
flat out vec4 v_base, v_alpha, v_palette, v_mode, v_curve;
void main() {
  int p = int(a_pal.w);
  v_base = texelFetch(u_materials, ivec2(0,p), 0);
  v_alpha = texelFetch(u_materials, ivec2(1,p), 0);
  v_palette = texelFetch(u_materials, ivec2(2,p), 0);
  v_mode = texelFetch(u_materials, ivec2(3,p), 0);
  v_curve = texelFetch(u_materials, ivec2(4,p), 0);
  v_uv = a_uv;
  v_frame = a_pal.xy;
  v_sample = vec3(a_pal.z, a_opts.xy);
  gl_Position = u_viewProj * vec4(a_pos, 1.0);
  v_color = a_col;
  vec4 material = texelFetch(u_materials, ivec2(5,p), 0);
  v_normal = a_normal;
  v_lighting = u_environment ? mod(material.w, 4.) : 0.;
  // particle_render_hlsl, read_particle_interpolators. The camera applies
  // exposure in composite. All disc maps use the default illum multiplier.
  v_add = material.rgb;
  if (u_environment && material.w >= 4.) {
    vec3 extinction, inscatter;
    h3Scattering(a_pos, u_eye, extinction, inscatter);
    v_color.rgb *= extinction;
    v_add += inscatter;
  }
  if (v_lighting == 2.) v_color.rgb *= raviOrder0();
  if (a_opts.z > 0.0) v_color.a *= clamp(a_opts.z * (gl_Position.w - a_opts.w), 0., 1.);
}
`;

const IP_FS = `#version 300 es
precision highp float;
in vec4 v_uv;
in vec4 v_color;
in vec3 v_normal;
in vec3 v_add;
flat in float v_lighting;
${SH_GLSL}
in vec2 v_frame;
flat in vec3 v_sample;
flat in vec4 v_base, v_alpha, v_palette, v_mode, v_curve;
uniform sampler2D u_atlas;
uniform highp sampler2D u_depth;
uniform vec2 u_depthProjection;
${SCENE_STORAGE}

// Match rasterizer_textures_cache.cpp. A linear plate frequently stores a
// palette index, so applying sRGB to all RGB channels changes the flame color.
vec3 toLinear(vec3 c, float curve) {
  if (curve == 3.) return c;
  if (curve == 1. || curve == 2.) return c*c;
  return mix(c/12.92, pow((c+.055)/1.055,vec3(2.4)), step(.04045,c));
}
vec4 tile(vec4 rect, vec2 uv, float address) {
  vec2 unit = address == 0. ? fract(uv) : clamp(uv,0.,1.);
  vec2 halfTexel = 0.5 / vec2(textureSize(u_atlas, 0));
  vec2 inset = min(0.5 * rect.zw, halfTexel);
  vec2 p = rect.xy + clamp(unit*rect.zw, inset, rect.zw - inset);
  return textureLod(u_atlas,p,0.);
}
vec4 diffuse(vec2 frameUV) {
  int mode = int(v_mode.x);
  vec4 texel = tile(v_base,frameUV,v_mode.z);
  texel.rgb = toLinear(texel.rgb,v_curve.x);
  if (mode == 2 || mode == 3 || mode == 5) {
    texel = tile(v_palette,vec2(texel.r,v_sample.z),1.);
    texel.rgb = toLinear(texel.rgb,v_curve.y);
  }
  if (mode == 1 || mode == 3) texel.a = tile(v_alpha,v_uv.xy,v_mode.w).a;
  if (mode == 4 || mode == 5) texel.a = tile(v_alpha,frameUV,v_mode.w).a;
  return texel;
}
void main() {
  vec4 c = diffuse(v_uv.zw);
  if (v_sample.x > 0.) c = mix(c, diffuse(v_frame), v_sample.x);
  if (v_curve.z > 0. && u_depthProjection.y != 0.) {
    float z = texelFetch(u_depth,ivec2(gl_FragCoord.xy),0).x;
    float scene = u_depthProjection.y / (2.*z - 1. + u_depthProjection.x);
    c.a *= clamp((scene - 1./gl_FragCoord.w) / v_curve.z, 0., 1.);
  }
  if (v_curve.w > 0.) {
    float bp = v_sample.y, mid = (bp+1.)*.5;
    c.a = mid * clamp((c.a-bp)/(mid-bp),0.,1.) + clamp(c.a-mid,0.,1.);
  }
  c *= v_color;
  // particle_render_hlsl, MODULATE_LIGHTING_BY_ALPHA uses the interpolated
  // surface_basis normal directly. Renormalizing loses the curved edges.
  if (v_lighting == 1.) c.rgb *= mix(raviOrder0(), raviOrder3(v_normal), c.a);
  // render_target_fx, convert_to_render_target_multiplicative does not
  // divide the second render target by DARK_COLOR_MULTIPLIER.
  if (v_mode.y == 2.) {
    c.rgb = mix(vec3(1.),c.rgb,c.a);
    outColor = outDark = c;
  } else {
    c.rgb += v_add;
    if (v_mode.y == 10. || v_mode.y == 6.) c.rgb *= c.a;
    writeScene(c);
  }
}
`;

function materialTable(gl, particles) {
  const data = new Float32Array(24 * particles.length);
  for (let i = 0; i < particles.length; ++i) {
    const p = particles[i], o = 24*i;
    if (!p.base_uv) continue;
    data.set(p.add, o+20);
    data[o+23] = p.lighting + 4*p.fog;
    data.set(p.base_uv, o);
    data.set(p.alpha_uv ?? p.base_uv, o+4);
    if (p.palette_uv) data.set(p.palette_uv, o+8);
    data.set([p.albedo, p.blend, ...p.address, p.base_curve, p.palette_curve,
      (p.appearance_flags & 4096) ? p.depth_range : 0, p.black_point], o+12);
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,6,particles.length,0,gl.RGBA,gl.FLOAT,data);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  return tex;
}

export function normalizeEffectPath(raw) {
  if (typeof raw !== "string") return "";
  let p = raw.trim().replace(/\//g, "\\").toLowerCase();
  if (p.endsWith(".effect")) p = p.slice(0, -7);
  return p;
}

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`ImpactParticles shader compile failed: ${log}`);
  }
  return s;
}

function linkProgram(gl, vsSrc, fsSrc, extra = []) {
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
    throw new Error(`ImpactParticles program link failed: ${log}`);
  }
  return {
    p,
    ...Object.fromEntries(extra.map(k => [k, gl.getUniformLocation(p,k)])),
    u_eye: gl.getUniformLocation(p, "u_eye"),
    u_environment: gl.getUniformLocation(p, "u_environment"),
    u_sh: gl.getUniformLocation(p, "u_sh[0]"),
    fog: Object.fromEntries(ENV_UNIFORM_NAMES.particles.map(k => [k, gl.getUniformLocation(p,k)])),
    u_viewProj: gl.getUniformLocation(p, "u_viewProj"),
    u_atlas: gl.getUniformLocation(p, "u_atlas"),
    u_materials: gl.getUniformLocation(p, "u_materials"),
    u_depth: gl.getUniformLocation(p, "u_depth"),
    u_depthProjection: gl.getUniformLocation(p, "u_depthProjection"),
    u_sceneRange: gl.getUniformLocation(p, "u_sceneRange"),
  };
}

function blendBucketFor(blendMode) {
  // Matches shaders/particle.render_method_definition cat[1] blend_mode
  // and source/rasterizer/rasterizer_states.cpp::set_alpha_blend_mode.
  switch (blendMode) {
    case 1: return BUCKET_ADD;
    case 2: return BUCKET_MULTIPLY;
    case 6:
    case 10: return BUCKET_PREMUL;
    case 7:
    case 8: return BUCKET_ADD_SRC_ALPHA;
    case 0:
    case 3:
    case 4:
    case 5:
    case 9:
    default: return BUCKET_ALPHA;
  }
}

function normalize3(x, y, z, fx = 0, fy = 0, fz = 1) {
  const l = Math.hypot(x, y, z);
  if (!Number.isFinite(l) || l < 1e-6) return [fx, fy, fz];
  return [x / l, y / l, z / l];
}

function cross3(ax, ay, az, bx, by, bz) {
  return [
    ay * bz - az * by,
    az * bx - ax * bz,
    ax * by - ay * bx,
  ];
}

export class ImpactParticles {
  constructor(gl, manifest, packBytes = null, atlasImage = null, sim = null) {
    if (!manifest || manifest.format !== "H3IP2") {
      throw new Error("ImpactParticles requires H3IP2 manifest");
    }
    this.gl = gl;
    this.manifest = manifest;
    this.particles = manifest.particles || [];
    this.models = (manifest.models ?? []).map(m => ({
      vertices: Float32Array.from(m.vertices), indices: m.indices.map(run => Uint16Array.from(run)),
    }));
    for (const p of this.particles) {
      if ((p.appearance_flags & 0x8000) && !this.models[p.model]) {
        throw new Error("Particle model missing for " + p.path);
      }
    }
    this.effectIndex = new Map();
    for (let i = 0; i < (manifest.effects || []).length; i++) {
      this.effectIndex.set(normalizeEffectPath(manifest.effects[i]), i);
    }

    this.sim = null;
    this.simReady = false;
    this._packBytes = packBytes ? new Uint8Array(packBytes) : null;
    this._encoder = new TextEncoder();

    this.buckets = Array.from({ length: BUCKET_COUNT }, (_,i) => ({
      verts: i === BUCKET_DISTORTION ? null : new Float32Array(MAX_QUADS * FLOATS_PER_QUAD),
      triangles: new Float32Array(0),
      vertexCount: 0,
      count: 0,
    }));
    this._alphaOrder = [];
    this._lastLiveCount = 0;

    if (gl) {
      this.prog = linkProgram(gl, IP_VS, IP_FS);
      this.materials = materialTable(gl, this.particles);
      this.vao = gl.createVertexArray();
      this.vbo = gl.createBuffer();
      this.ebo = gl.createBuffer();

      const idx = new Uint16Array(MAX_QUADS * 6);
      for (let q = 0; q < MAX_QUADS; q++) {
        const vi = q * 4;
        const ii = q * 6;
        idx[ii] = vi;
        idx[ii + 1] = vi + 1;
        idx[ii + 2] = vi + 2;
        idx[ii + 3] = vi;
        idx[ii + 4] = vi + 2;
        idx[ii + 5] = vi + 3;
      }

      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, MAX_QUADS * FLOATS_PER_QUAD * 4, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ebo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

      const stride = FLOATS_PER_VERT * 4;
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 28);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 44);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 60);
      gl.enableVertexAttribArray(5);
      gl.vertexAttribPointer(5, 3, gl.FLOAT, false, stride, 76);
      gl.bindVertexArray(null);

      this.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (atlasImage) {
        this.uploadAtlas(atlasImage);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    if (sim && this._packBytes) {
      this.attachSim(sim, this._packBytes);
    }
  }

  uploadAtlas(atlasImage) {
    const gl = this.gl;
    if (!gl || !this.tex || !atlasImage) return;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasImage);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  attachSim(sim, packBytes = null) {
    if (packBytes) this._packBytes = new Uint8Array(packBytes);
    if (!sim || typeof sim.sim_impact_particles_init !== "function") {
      throw new Error("ImpactParticles: WASM module missing sim_impact_particles_* exports");
    }
    if (!this._packBytes || this._packBytes.byteLength === 0) {
      throw new Error("ImpactParticles: missing H3IP binary pack bytes");
    }
    if (sim.sim_impact_particles_render_stride() !== PARTICLE_RENDER_STRIDE) {
      throw new Error("ImpactParticles: reload to update particle data");
    }
    this.sim = sim;
    const ptr = sim.sim_alloc(this._packBytes.byteLength);
    if (!ptr) throw new Error("ImpactParticles: sim_alloc failed for H3IP pack");
    new Uint8Array(sim.memory.buffer, ptr, this._packBytes.byteLength).set(this._packBytes);
    const res = sim.sim_impact_particles_init(ptr, this._packBytes.byteLength);
    sim.sim_free(ptr, this._packBytes.byteLength);
    if (res <= 0) {
      throw new Error(`ImpactParticles: sim_impact_particles_init failed (${res})`);
    }
    this.simReady = true;
    return res;
  }

  hasEffect(path) {
    return this.effectIndex.has(normalizeEffectPath(path));
  }

  lookupEffect(path) {
    const idx = this.effectIndex.get(normalizeEffectPath(path));
    return idx === undefined ? -1 : idx;
  }

  reset() {
    if (this.simReady) this.sim.sim_impact_particles_reset();
    this.usesDepth = false;
    for (const b of this.buckets) b.vertexCount = b.count = 0;
    this._lastLiveCount = 0;
  }

  spawn(arg, position, normal, direction, timestamp, seed) {
    if (!this.simReady) return -1;
    let path, pos, nrm, dir, ts, sd;
    if (typeof arg === "object" && arg !== null) {
      path = arg.path;
      pos = arg.position;
      nrm = arg.normal;
      dir = arg.direction;
      ts = arg.timestamp;
      sd = arg.seed;
    } else {
      path = arg;
      pos = position;
      nrm = normal;
      dir = direction;
      ts = timestamp;
      sd = seed;
    }
    if (!path || !pos || !nrm) return -1;
    const normPath = normalizeEffectPath(path);
    const effIdx = this.effectIndex.get(normPath);
    const px = Number(pos[0]) || 0;
    const py = Number(pos[1]) || 0;
    const pz = Number(pos[2]) || 0;
    const nx = Number(nrm[0]) || 0;
    const ny = Number(nrm[1]) || 0;
    const nz = Number(nrm[2]) || 0;
    const dx = dir ? (Number(dir[0]) || 0) : -nx;
    const dy = dir ? (Number(dir[1]) || 0) : -ny;
    const dz = dir ? (Number(dir[2]) || 0) : -nz;
    const t = Number.isFinite(ts) ? ts : 0;
    const s = (sd >>> 0) || 1;

    if (effIdx !== undefined) {
      return this.sim.sim_impact_particles_spawn_scaled(
        effIdx, px, py, pz, nx, ny, nz, dx, dy, dz, t, s,
        arg?.scale ?? 1, arg?.scaleB ?? 1
      );
    }
    // Fallback string lookup in WASM if manifest and binary pack differ
    const enc = this._encoder.encode(normPath);
    const ptr = this.sim.sim_alloc(enc.byteLength);
    if (!ptr) return -1;
    new Uint8Array(this.sim.memory.buffer, ptr, enc.byteLength).set(enc);
    const rc = this.sim.sim_impact_particles_spawn(
      ptr, enc.byteLength, px, py, pz, nx, ny, nz, dx, dy, dz, t, s
    );
    this.sim.sim_free(ptr, enc.byteLength);
    return rc;
  }

  update(timestamp) {
    if (!this.simReady) return 0;
    const count = this.sim.sim_impact_particles_step(Number.isFinite(timestamp) ? timestamp : 0);
    this._lastLiveCount = count;
    return count;
  }

  // particle_render_hlsl::billboard_basis, compute_variant and frame_texcoord.
  // The packed corner already includes sprite aspect and center. The vertical
  // flag adds a quarter turn to the plane before scaling its local X axis.
  _pushQuad(bucket, p, data, o, cam, screenRight, screenUp, time) {
    if (bucket.count >= MAX_QUADS) return;
    const x = data[o], y = data[o+1], z = data[o+2];
    const eye = [x-cam[0], y-cam[1], z-cam[2]];
    const flags = p.appearance_flags;
    let right = screenRight, up = screenUp;
    switch (p.billboard) {
      case 1: {
        const dir = normalize3(...eye);
        const pole = Math.abs(dir[2]) < 0.99 ? [0,0,1] : [1,0,0];
        right = normalize3(...cross3(...dir,...pole));
        up = normalize3(...cross3(...right,...dir));
        break;
      }
      case 2: // screen parallel
      case 4: // vertical
      case 6: // local vertical
        right = p.billboard === 4 ? [0,0,1] :
          normalize3(data[o+3],data[o+4],data[o+5],...screenRight);
        up = normalize3(...cross3(...right,...eye),...screenUp);
        break;
      case 3: {
        const dir = normalize3(data[o+3],data[o+4],data[o+5]);
        const pole = Math.abs(dir[2]) < 0.99 ? [0,0,1] : [1,0,0];
        right = normalize3(...cross3(...dir,...pole));
        up = cross3(...dir,...right);
        break;
      }
      case 5:
      case 8:
        right = [1,0,0]; up = [0,1,0];
        break;
      case 9: {
        right = normalize3(data[o+3],data[o+4],data[o+5],1,0,0);
        const pole = Math.abs(right[0]) < 0.99 ? [1,0,0] : [0,0,1];
        up = normalize3(...cross3(...pole,...right));
        break;
      }
    }

    const angle = TWO_PI * (data[o+8] + ((flags & 32) ? 0.25 : 0));
    const c = Math.cos(angle)*data[o+6], s = Math.sin(angle)*data[o+6];
    const edge = (flags & 128) && p.angle[0] > 0;
    // surface_basis: only the third basis vector changes on curved smoke.
    // normalize(curveDegree * offset) preserves just the direction.
    const lit = p.lighting === 1;
    const normal = (edge || lit) && cross3(...right,...up);
    const curved = lit && Math.tan(p.curvature * Math.PI * .5) > 0;
    const intensity = data[o+13], alpha = data[o+12] * ((flags & 64) ? intensity : 1);
    const mirror = data[o+18];
    const {frames, corner, animation_flags:anim} = p;
    const n = frames.length;
    const count = n - (anim & 1);
    const f = data[o+15] * count;
    const frame = n === 1 ? 0 : (anim & 2) && (mirror & 4) ? count - f : f;
    const first = Math.floor(frame);
    const index = ((first % n) + n) % n;
    const r0 = frames[index], r1 = frames[(index + 1) % n];
    const t = p.frame_blend ? frame - first : 0;
    let s0 = 1, s1 = 1;
    if (p.frame_blend && p.uv_scales[0] > 0 && p.uv_scales[1] > 0) {
      const [start, end] = p.uv_scales;
      s0 = 1 / (start + (end - start) * (1 + t)/2);
      s1 = 1 / (start + (end - start) * t/2);
    }
    // particle_block.cpp, c_particle_system_definition::near_fade_override.
    const [range, cutoff, override, psFlags, uRate, vRate] = this.manifest.render_emitters[data[o+23]];
    const scrollX = uRate * time, scrollY = vRate * time;
    // particle_render_hlsl::default_vs transforms the first two basis
    // vectors into view space. Reuse the unlit color and normal slots.
    const distort = p.distortion !== undefined;
    let tu, tv, bu, bv;
    if (distort) {
      const dot = (v, axis) => v[0]*axis[0]+v[1]*axis[1]+v[2]*axis[2];
      const rr = dot(right,screenRight), ur = dot(up,screenRight);
      const ru = dot(right,screenUp), uu = dot(up,screenUp);
      tu = (rr*c + ur*s) * corner[2];
      tv = (ru*c + uu*s) * corner[2];
      bu = (ur*c - rr*s) * corner[3];
      bv = (uu*c - ru*s) * corner[3];
    }
    const out = bucket.verts ??= new Float32Array(MAX_QUADS * FLOATS_PER_QUAD);
    let at = bucket.count++ * FLOATS_PER_QUAD;
    for (let i = 0; i < 4; ++i) {
      const du = i === 1 || i === 2 ? 1 : 0, dv = i >> 1;
      const planeX = (corner[0] + du * corner[2]) * data[o+7];
      const planeY = corner[1] + dv * corner[3];
      const rx = planeX*c - planeY*s, ry = planeX*s + planeY*c;
      const px = x + rx*right[0] + ry*up[0];
      const py = y + rx*right[1] + ry*up[1];
      const pz = z + rx*right[2] + ry*up[2];
      let opacity = alpha;
      if (edge) {
        const [a,b,d] = normalize3(px-cam[0],py-cam[1],pz-cam[2]);
        const cos = Math.abs(a*normal[0] + b*normal[1] + d*normal[2]);
        const angle = Math.asin(Math.min(1,cos)) * 360/TWO_PI;
        opacity *= Math.min(1, Math.max(0,(angle-p.angle[1])/p.angle[0]));
      }
      const u = (mirror & 1) ? 1-du : du, v = (mirror & 2) ? 1-dv : dv;
      out[at++] = px;
      out[at++] = py;
      out[at++] = pz;
      out[at++] = u;
      out[at++] = v;
      out[at++] = r0[0] + ((u-.5)*s0+.5)*r0[2] + scrollX*Math.abs(r0[2]);
      out[at++] = r0[1] + ((v-.5)*s0+.5)*r0[3] + scrollY*Math.abs(r0[3]);
      out[at++] = r1[0] + ((u-.5)*s1+.5)*r1[2] + scrollX*Math.abs(r1[2]);
      out[at++] = r1[1] + ((v-.5)*s1+.5)*r1[3] + scrollY*Math.abs(r1[3]);
      out[at++] = t;
      out[at++] = data[o+17];
      if (distort) {
        out[at++] = tu;
        out[at++] = tv;
        out[at++] = bu;
        out[at++] = bv;
        out[at++] = 0;
        out[at++] = 0;
        out[at++] = range > 0 ? 1/range : 0;
        out[at++] = (psFlags & 2048) ? override : cutoff;
        out[at++] = p.distortion;
        out[at++] = opacity;
        out[at++] = 0;
        continue;
      }
      out[at++] = data[o+9] * intensity;
      out[at++] = data[o+10] * intensity;
      out[at++] = data[o+11] * intensity;
      out[at++] = opacity;
      out[at++] = data[o+14];
      out[at++] = data[o+16];
      out[at++] = range > 0 ? 1/range : 0;
      out[at++] = (psFlags & 2048) ? override : cutoff;
      const inv = curved && (rx || ry) ? 1/Math.hypot(rx,ry) : 0;
      for (let n=0; n<3; ++n) {
        out[at++] = lit ? normal[n] + (rx*right[n] + ry*up[n])*inv : 0;
      }
    }
  }

  // shaders/particle_render_hlsl, model vertex branch. Model vertices already
  // carry their dimensions in world units. Sprite corners would paint the
  // entire one-texel white albedo of needler_shards onto a rotating panel.
  _pushModel(bucket, p, data, o, viewProj, camPos) {
    const mesh = this.models[p.model];
    const frame = data[o + 15];
    const indices = mesh.indices[Math.floor((frame - Math.floor(frame)) * mesh.indices.length)];
    const v = mesh.vertices;
    const required = (bucket.vertexCount + indices.length) * FLOATS_PER_VERT;
    if (bucket.triangles.length < required) {
      const grown = new Float32Array(Math.max(required, 2 * bucket.triangles.length));
      grown.set(bucket.triangles);
      bucket.triangles = grown;
    }
    const out = bucket.triangles;
    let offset = bucket.vertexCount * FLOATS_PER_VERT;
    bucket.vertexCount += indices.length;

    // billboard_basis, then matrix3x3_rotation_from_axis_and_angle. World
    // models keep their shape and orientation when the observer moves.
    let right = [1,0,0], up = [0,1,0];
    if (p.billboard === 9) {
      right = normalize3(data[o+3], data[o+4], data[o+5], 1,0,0);
      const perpendicular = Math.abs(right[0]) < 0.99 ? [1,0,0] : [0,0,1];
      up = normalize3(...cross3(...perpendicular, ...right), 0,1,0);
    } else if (p.billboard === 0 && viewProj) {
      right = normalize3(viewProj[0], viewProj[4], viewProj[8], 1,0,0);
      up = normalize3(viewProj[1], viewProj[5], viewProj[9], 0,1,0);
    }
    const forward = cross3(right[0],right[1],right[2],up[0],up[1],up[2]);
    const angle = TWO_PI * data[o+8], c = Math.cos(angle), s = Math.sin(angle);
    const [i,j,k] = normalize3(data[o+20],data[o+21],data[o+22], 1,0,0);
    const size = data[o+6], aspect = data[o+7], mirror = data[o+18];
    const intensity = data[o+13];
    const red = data[o+9] * intensity;
    const green = data[o+10] * intensity;
    const blue = data[o+11] * intensity;
    const alpha = data[o+12] * ((p.appearance_flags & 64) ? intensity : 1);
    // particle_render_hlsl::default_vs. The attached distortion model has
    // zero curvature. Its tangent and binormal come from the rotated plane
    // basis, scaled by the original sprite dimensions in camera space.
    let basis;
    if (p.distortion !== undefined) {
      const eyeX = normalize3(viewProj[0],viewProj[4],viewProj[8], 1,0,0);
      const eyeY = normalize3(viewProj[1],viewProj[5],viewProj[9], 0,1,0);
      const project = (v,x,y,z) => {
        let dot=0;
        for(let n=0;n<3;n++) dot+=v[n]*(x*right[n]+y*up[n]+z*forward[n]);
        return size*dot;
      };
      const transform = (axis,n) => {
        const x=n===0?1:0, y=1-x, d=(1-c)*(i*x+j*y);
        return p.corner[2+n]*project(axis,c*x+i*d-s*k*y, c*y+j*d+s*k*x, k*d+s*(i*y-j*x));
      };
      basis = [transform(eyeX,0),transform(eyeY,0),transform(eyeX,1),transform(eyeY,1)];
    }
    const emitter = this.manifest.render_emitters[data[o+23]];
    for (const index of indices) {
      const a = 8 * index;
      const x = v[a]*aspect, y = v[a+1], z = v[a+2];
      const d = (1-c) * (i*x + j*y + k*z);
      const rx = (c*x + i*d + s*(j*z-k*y))*size;
      const ry = (c*y + j*d + s*(k*x-i*z))*size;
      const rz = (c*z + k*d + s*(i*y-j*x))*size;
      for (let n = 0; n < 3; n++) {
        out[offset++] = data[o+n] + right[n]*rx + up[n]*ry + forward[n]*rz;
      }
      const u = mirror & 1 ? 1-v[a+3] : v[a+3];
      const t = mirror & 2 ? 1-v[a+4] : v[a+4];
      out[offset++] = u;
      out[offset++] = t;
      out[offset++] = u;
      out[offset++] = t;
      out[offset++] = u;
      out[offset++] = t;
      out[offset++] = 0;
      out[offset++] = data[o+17];
      if (basis) {
        out.set(basis,offset); offset+=4;
        out[offset++]=p.depth_range;
        out[offset++]=Number(p.expensive);
        out[offset++]=emitter?.[0] > 0 ? 1/emitter[0] : 0;
        out[offset++]=emitter ? ((emitter[3] & 2048) ? emitter[2] : emitter[1]) : 0;
        out[offset++]=p.distortion;
        out[offset++]=alpha;
        out[offset++]=0;
        continue;
      }
      out[offset++] = red;
      out[offset++] = green;
      out[offset++] = blue;
      const opacityAt=offset;
      out[offset++] = alpha;
      out[offset++] = data[o+14];
      out[offset++] = data[o+16];
      out[offset++] = emitter?.[0] > 0 ? 1/emitter[0] : 0;
      out[offset++] = emitter ? ((emitter[3] & 2048) ? emitter[2] : emitter[1]) : 0;
      const nx = v[a+5], ny = v[a+6], nz = v[a+7];
      const nd = (1-c)*(i*nx + j*ny + k*nz);
      const ax = c*nx + i*nd + s*(j*nz-k*ny);
      const ay = c*ny + j*nd + s*(k*nx-i*nz);
      const az = c*nz + k*nd + s*(i*ny-j*nx);
      for (let n=0; n<3; ++n) out[offset++] = right[n]*ax + up[n]*ay + forward[n]*az;
      if ((p.appearance_flags & 128) && camPos && p.angle[0] > 0) {
        const start=offset-FLOATS_PER_VERT;
        const dx=out[start]-camPos[0], dy=out[start+1]-camPos[1], dz=out[start+2]-camPos[2];
        const cos=Math.abs(dx*out[offset-3]+dy*out[offset-2]+dz*out[offset-1])/(Math.hypot(dx,dy,dz)||1);
        const angle=Math.asin(Math.min(1,cos))*360/TWO_PI;
        out[opacityAt]*=Math.min(1,Math.max(0,(angle-p.angle[1])/p.angle[0]));
      }
    }
  }

  _attachedModels({ frame, offset, count, fovScale, glowOpacity = 1 }, camPos, viewProj) {
    const shell = this.manifest.bubble;
    if (!shell) return 0;
    let visible = 0;
    for (let i = 0; i < count; ++i) {
      const o = offset + 10*i;
      if (frame[o+4] !== 0 || !frame[o+8]) continue;
      const distance = Math.hypot(frame[o]-camPos[0], frame[o+1]-camPos[1], frame[o+2]-camPos[2]);
      for (const [layer, lod] of shell.systems.entries()) {
        const ptr = this.sim.sim_impact_particles_attached(shell.effect, layer, shell.duration-frame[o+6],
          distance*fovScale, ...lod);
        if (!ptr) continue;
        const data = new Float32Array(this.sim.memory.buffer,ptr,PARTICLE_RENDER_STRIDE);
        data.set(frame.subarray(o,o+3));
        const p = this.particles[data[17]];
        const distort = p.distortion !== undefined;
        // The continuous screen-facing glow shares the user's reduced
        // pickup opacity. The view-dependent hex grid and refraction stay intact.
        if (!distort && p.billboard === 0) data[12] *= glowOpacity;
        if (distort || p.depth_range > 0) this.usesDepth = true;
        this._pushModel(this.buckets[distort ? BUCKET_DISTORTION : blendBucketFor(p.blend)],p,data,0,viewProj,camPos);
        visible++;
      }
    }
    return visible;
  }

  buildGeometry({ camPos, viewProj, timeSec = null, equipment = null }) {
    this.usesDepth = false;
    for (const b of this.buckets) b.vertexCount = b.count = 0;
    if (!this.simReady) {
      return { activeParticles: 0, modelTris: 0, totalQuads: 0, alphaQuads: 0, addQuads: 0 };
    }
    const count = timeSec !== null ? this.update(timeSec) : this.sim.sim_impact_particles_render_count();
    const attached = equipment ? this._attachedModels(equipment,camPos,viewProj) : 0;
    if (count <= 0 && !attached) {
      return { activeParticles: 0, modelTris: 0, totalQuads: 0, alphaQuads: 0, addQuads: 0 };
    }

    const ptr = this.sim.sim_impact_particles_render_ptr();
    const data = new Float32Array(this.sim.memory.buffer, ptr, count * PARTICLE_RENDER_STRIDE);

    const cx = camPos ? camPos[0] : 0;
    const cy = camPos ? camPos[1] : 0;
    const cz = camPos ? camPos[2] : 0;

    // Sort alpha-blended particles back-to-front for proper layering.
    this._alphaOrder.length = 0;
    const nonAlphaIndices = [];
    for (let i = 0; i < count; i++) {
      const o = i * PARTICLE_RENDER_STRIDE;
      const pIdx = Math.round(data[o + 17]);
      const pdef = this.particles[pIdx];
      if (!pdef) continue;
      const bucket = blendBucketFor(pdef.blend);
      if (bucket === BUCKET_ALPHA) {
        const dx = data[o] - cx;
        const dy = data[o + 1] - cy;
        const dz = data[o + 2] - cz;
        this._alphaOrder.push([i, dx * dx + dy * dy + dz * dz]);
      } else {
        nonAlphaIndices.push(i);
      }
    }
    this._alphaOrder.sort((a, b) => b[1] - a[1]);

    const cam = camPos ?? [0,0,0];
    const right = viewProj ? normalize3(viewProj[0],viewProj[4],viewProj[8],1,0,0) : [1,0,0];
    // Off-centre projections add forward to row 1. Build Camera_Up
    // from the orthonormal view axes, independent of reticle height.
    const up = viewProj ? normalize3(...cross3(...right,viewProj[3],viewProj[7],viewProj[11]),0,1,0) : [0,1,0];
    const emitParticle = (i) => {
      const o = i * PARTICLE_RENDER_STRIDE;
      const p = this.particles[data[o+17]];
      if (!p?.base_uv) return;
      const distort = p.distortion !== undefined;
      if (distort || ((p.appearance_flags & 4096) && p.depth_range > 0)) this.usesDepth = true;
      const bucket = this.buckets[distort ? BUCKET_DISTORTION : blendBucketFor(p.blend)];
      if (p.appearance_flags & 0x8000) this._pushModel(bucket,p,data,o,viewProj,camPos);
      else this._pushQuad(bucket,p,data,o,cam,right,up,timeSec ?? 0);
    };

    for (let k = 0; k < this._alphaOrder.length; k++) emitParticle(this._alphaOrder[k][0]);
    for (let k = 0; k < nonAlphaIndices.length; k++) emitParticle(nonAlphaIndices[k]);

    const alphaQuads = this.buckets[BUCKET_ALPHA].count;
    const addQuads = this.buckets[BUCKET_ADD_SRC_ALPHA].count + this.buckets[BUCKET_ADD].count;
    let totalQuads = 0;
    for (const b of this.buckets) totalQuads += b.count;
    const modelTris = this.buckets.reduce((n,b) => n + b.vertexCount / 3, 0);
    const distortionQuads = this.buckets[BUCKET_DISTORTION].count;
    const distortionTris = this.buckets[BUCKET_DISTORTION].vertexCount / 3;
    return { activeParticles: count + attached, totalQuads, alphaQuads, addQuads, modelTris, distortionQuads, distortionTris };
  }

  draw({ viewProj, camPos, timeSec = null, sceneRange = 1, equipment = null, post = null, depthProjection = null, environment = null, fovY = null }) {
    const stats = this.buildGeometry({ camPos, viewProj, timeSec, equipment });
    const gl = this.gl;
    if (!gl || (stats.totalQuads === 0 && !stats.modelTris)) {
      return { drawCalls: 0, tris: 0, ...stats };
    }

    gl.useProgram(this.prog.p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.uniformMatrix4fv(this.prog.u_viewProj, false, viewProj);
    gl.uniform1f(this.prog.u_sceneRange, sceneRange);
    gl.uniform1i(this.prog.u_environment, environment ? 1 : 0);
    if (environment) {
      gl.uniform3fv(this.prog.u_eye, camPos);
      gl.uniform3fv(this.prog.u_sh, environment.uniforms.sh);
      bindEnvironmentUniforms(gl, "particles", this.prog.fog, environment);
    }
    gl.activeTexture(gl.TEXTURE2);
    const depth = this.usesDepth && depthProjection && post?.resolveDepth();
    gl.bindTexture(gl.TEXTURE_2D, depth || this.tex);
    gl.uniform1i(this.prog.u_depth, 2);
    gl.uniform2f(this.prog.u_depthProjection, depth ? depthProjection[0] : 0, depth ? depthProjection[1] : 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.materials);
    gl.uniform1i(this.prog.u_materials, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.prog.u_atlas, 0);

    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);

    let drawCalls = 0;
    let tris = 0;

    const drawBucket = (bucketIdx, srcRGB, dstRGB, srcA, dstA) => {
      const b = this.buckets[bucketIdx];
      if (!b.count && !b.vertexCount) return;
      gl.blendFuncSeparate(srcRGB, dstRGB, srcA, dstA);
      if (b.count) {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.verts, 0, b.count * FLOATS_PER_QUAD);
        gl.drawElements(gl.TRIANGLES, b.count * 6, gl.UNSIGNED_SHORT, 0);
        drawCalls++;
        tris += b.count * 2;
      }
      // Reuse the sprite VBO in triangle-aligned chunks.
      const capacity = Math.floor(MAX_QUADS * 4 / 3) * 3;
      for (let start = 0; start < b.vertexCount; start += capacity) {
        const n = Math.min(capacity, b.vertexCount - start);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.triangles, start*FLOATS_PER_VERT, n*FLOATS_PER_VERT);
        gl.drawArrays(gl.TRIANGLES, 0, n);
        drawCalls++;
        tris += n/3;
      }
    };

    // Draw alpha-blended smoke/dust/chunks first, then multiply, premul, and additive sparks/flashes.
    drawBucket(BUCKET_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    drawBucket(BUCKET_MULTIPLY, gl.DST_COLOR, gl.ZERO, gl.ZERO, gl.ONE);
    drawBucket(BUCKET_PREMUL, gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    drawBucket(BUCKET_ADD_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE, gl.ZERO, gl.ONE);
    drawBucket(BUCKET_ADD, gl.ONE, gl.ONE, gl.ZERO, gl.ONE);

    if (stats.distortionQuads || stats.distortionTris) {
      this.displacement ??= new ParticleDisplacement(gl, linkProgram);
      const fov = fovY ?? 2*Math.atan(1/Math.hypot(viewProj[1], viewProj[5], viewProj[9]));
      const calls = this.displacement.draw(this.buckets[BUCKET_DISTORTION],
        FLOATS_PER_QUAD, MAX_QUADS, this.tex, viewProj, fov, post, depth, depthProjection);
      drawCalls += calls;
      tris += 2*stats.distortionQuads + stats.distortionTris + Number(this.displacement.accumulated);
    }


    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    return { drawCalls, tris, ...stats };
  }

  dispose(gl = this.gl) {
    if (!gl) return;
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ebo) gl.deleteBuffer(this.ebo);
    if (this.tex) gl.deleteTexture(this.tex);
    if (this.materials) gl.deleteTexture(this.materials);
    if (this.prog?.p) gl.deleteProgram(this.prog.p);
    this.displacement?.dispose();
  }
}
