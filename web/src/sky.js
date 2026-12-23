// Static scenario sky objects. They share map coordinates but render before
// the world, with a separate far plane. See scenario/scenario_sky.cpp and
// render/render_objects.cpp::render_objects_add_visible_hierarchy.
import { evaluateProbeSH3 } from "./baked.js";
import { ENV_GLSL, ENV_UNIFORM_NAMES } from "./environment.js";
import { createMat4, mul, perspective } from "./mat4.js";
import { inflateZlib, parseH3R1 } from "./packs.js";

const vertex = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_irradiance;
layout(location=2) in vec2 a_uv;
uniform mat4 u_vp;
out vec2 v_uv;
out vec3 v_irradiance;
out vec3 v_pos;
void main() {
  v_uv = a_uv;
  v_irradiance = a_irradiance;
  v_pos = a_pos;
  gl_Position = u_vp * vec4(a_pos, 1.);
}`;

// Adapt albedo_fx::calc_albedo_*_ps for the sky material options in both
// maps. Missing detail inputs contribute neutral color and full coverage.
// The canopy and clouds use utilities_fx::apply_black_point. The mask's
// alpha is the cutoff for the animated layers, not their opacity.
const fragment = `#version 300 es
precision highp float;
${ENV_GLSL.bsp}
in vec2 v_uv;
in vec3 v_pos;
in vec3 v_irradiance;
uniform sampler2D u_layers[7];
uniform vec4 u_uv[7];
uniform int u_curve[7];
uniform vec4 u_tint;
uniform vec3 u_emit;
uniform vec3 u_eye;
uniform ivec3 u_modes;
vec4 sampleLayer(sampler2D tex, int i) {
  vec4 v = texture(tex, v_uv * u_uv[i].xy + u_uv[i].zw);
  if (u_curve[i] == 1 || u_curve[i] == 2) v.rgb *= v.rgb;
  else if (u_curve[i] != 3) v.rgb = h3SrgbToLinear(v.rgb);
  return v;
}
float blackPoint(float cutoff, float coverage) {
  if (cutoff >= 1.) return 0.; // No covered area at the outer border.
  float midpoint = (1. + cutoff) * .5;
  float ramp = clamp((coverage - cutoff) / (midpoint - cutoff), 0., 1.);
  return midpoint * ramp + max(0., coverage - midpoint);
}
void main() {
  const float detailScale = 4.59479;
  vec4 base = u_curve[0] < 0 ? vec4(1.) : sampleLayer(u_layers[0], 0);
  if (u_modes.y == 1 && base.a < .5) discard;
  vec4 neutral = vec4(vec3(1. / detailScale), 1.);
  vec4 d = u_curve[1] < 0 ? neutral : sampleLayer(u_layers[1], 1);
  float alpha = base.a;
  if (u_modes.x == 1 || u_modes.x == 5 || u_modes.x == 6) {
    vec4 d2 = u_curve[2] < 0 ? neutral : sampleLayer(u_layers[2], 2);
    if (u_modes.x == 5) {
      vec4 d3 = u_curve[3] < 0 ? neutral : sampleLayer(u_layers[3], 3);
      float factor = 2. * base.a;
      d = factor < 1. ? mix(d,d2,factor) : mix(d2,d3,factor-1.);
    } else {
      d = mix(d, d2, base.a);
    }
    if (u_modes.x == 6 && u_curve[4] >= 0) {
      vec4 overlay = sampleLayer(u_layers[4], 4);
      d *= vec4(detailScale * overlay.rgb, overlay.a);
    }
    alpha = d.a;
  } else if (u_modes.x == 7 || u_modes.x == 9) {
    vec4 d2 = u_curve[2] < 0 ? neutral : sampleLayer(u_layers[2], 2);
    d *= vec4(detailScale * d2.rgb, d2.a);
    alpha = u_modes.x == 9 ? blackPoint(base.a, d.a) : base.a * d.a;
  } else {
    alpha *= d.a;
  }
  alpha *= u_tint.a;
  vec3 col = base.rgb * (detailScale * d.rgb);
  vec3 illum = u_curve[5] < 0 ? base.rgb : sampleLayer(u_layers[5], 5).rgb;
  if (u_curve[6] >= 0) illum *= detailScale * sampleLayer(u_layers[6], 6).rgb;
  vec3 radiance = col * v_irradiance * u_tint.rgb + illum * u_emit;
  if (u_modes.z != 1 && u_modes.z != 2 && u_modes.z != 4) radiance = h3ApplyFog(radiance, v_pos, u_eye, u_envSunDir);
  writeScene(vec4(h3FinalizeColor(radiance,0.,u_envExposure,u_envWhitePoint),
                  (u_modes.z == 3 || u_modes.z == 5) ? alpha : 1.));
}`;

const uniforms = [...ENV_UNIFORM_NAMES.bsp, "u_sceneRange", "u_vp", "u_layers[0]", "u_uv[0]", "u_curve[0]",
  "u_eye", "u_tint", "u_emit", "u_modes"];

export async function decodeSky(textureFile, geometryFile) {
  const [bytes, pack] = await Promise.all([inflateZlib(textureFile), parseH3R1(geometryFile)]);
  const dv = new DataView(bytes);
  if (dv.getUint32(0) !== 0x4833534b) throw new Error("Invalid H3SK header");
  const length = dv.getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 8, length)));
  let offset = 8 + length;
  for (const layer of meta.layers) {
    const size = layer.width * layer.height * 4;
    layer.pixels = new Uint8Array(bytes, offset, size);
    offset += size;
  }
  // Match the packed vertex order. The header and bitmap payload may leave
  // the float stream unaligned, so read the little-endian values explicitly.
  for (const index of meta.painted ?? []) {
    const mesh=pack.meshes[index];
    if (!mesh || mesh.colors) throw new Error("Invalid sky vertex color index");
    const rgb=mesh.colors=new Float32Array(mesh.vCount*3);
    for (let i=0;i<rgb.length;i++,offset+=4) rgb[i]=dv.getFloat32(offset,true);
  }
  if (offset !== bytes.byteLength || meta.regions.length !== pack.meshes.length ||
      pack.meshes.reduce((n,m) => n + m.tCount, 0) !== meta.triangles) {
    throw new Error("Sky layers and geometry do not match");
  }
  return { ...meta, meshes: pack.meshes };
}

// source/math/periodic_functions.cpp::periodic_function_evaluate for
// table 2, the canopy UV function. Linear offsets use transition type 0.
export function samplePeriodic(table, t, mode) {
  const p = t * (256 / 7);
  const n = Math.trunc(p), f = p - n;
  const a = table[n & 1023] / 255;
  let b = table[(n+1) & 1023] / 255;
  if (((1 << mode) & 0xc0) && a > .75 && b < .25) b += 1;
  const v = a * (1-f) + b * f;
  return v > 1 ? v - 1 : v;
}

export function scrollSky(uv, offset, params, time, tables) {
  for (const entry of params) {
    const [axis, kind, period, lo, hi, mode = 2] = entry;
    let t = period ? (((time / period) % 1) + 1) % 1 : 0;
    if (kind === 3) {
      const table = Array.isArray(tables) ? tables : tables?.[mode];
      if (table) t = samplePeriodic(table, t, mode);
    }
    uv[offset + 2 + axis] = kind === 1 ? lo : lo + (hi - lo) * t;
  }
}

function uploadImage(gl, layer) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,layer.width,layer.height,0,gl.RGBA,gl.UNSIGNED_BYTE,layer.pixels);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

export class SkyLayers {
  constructor(gl, sky, env, link) {
    this.gl = gl;
    this.prog = link(gl, vertex, fragment, uniforms);
    const { p,u } = this.prog;
    gl.useProgram(p);
    env.bind(gl, "bsp", u);
    gl.uniform1iv(u["u_layers[0]"], [0,1,2,3,4,5,6]);
    this.proj = createMat4();
    this.vp = createMat4();
    this.extent = sky.extent;
    this.table = sky.periodic;
    this.tables = sky.periodic_tables ?? (sky.periodic ? { 2: sky.periodic } : null);
    this.triangles = sky.triangles;
    gl.activeTexture(gl.TEXTURE0);
    const images = this.images = sky.layers.map(layer => uploadImage(gl,layer));
    const materials = sky.materials.map(m => {
      const uv = new Float32Array(28);
      const curve = new Int32Array(7).fill(-1);
      const tex = new Array(7).fill(images[0]);
      for (let i = 0; i < 7; ++i) {
        const s = m.samples[i];
        if (!s) continue;
        uv.set(s.uv, i*4);
        curve[i] = sky.layers[s.index].curve;
        tex[i] = images[s.index];
      }
      return { ...m, uv, curve, tex };
    });
    this.batches = [];
    this.buffers = [];
    this.vaos = [];
    const tmp = new Float32Array(8);
    sky.meshes.forEach((mesh,i) => {
      const data = new Float32Array(mesh.vCount*8);
      // render_objects_static_lighting.cpp::render_objects_get_sky_lightprobe
      for (let j=0; j<mesh.vCount; ++j) {
        const n = j*3;
        if (!mesh.colors) evaluateProbeSH3(sky.probe,mesh.normals[n],mesh.normals[n+1],mesh.normals[n+2],tmp,0);
        for (let k=0; k<3; ++k) {
          data[j*8+k] = mesh.positions[n+k];
          data[j*8+3+k] = mesh.colors ? mesh.colors[n+k] : tmp[k];
        }
        data[j*8+6] = mesh.uvs[j*2];
        data[j*8+7] = mesh.uvs[j*2+1];
      }
      const vao = gl.createVertexArray(), vbo = gl.createBuffer(), ebo = gl.createBuffer();
      this.buffers.push(vbo,ebo);
      this.vaos.push(vao);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER,vbo);
      gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,ebo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,mesh.indices,gl.STATIC_DRAW);
      for (let a=0; a<3; ++a) {
        gl.enableVertexAttribArray(a);
        gl.vertexAttribPointer(a,a===2 ? 2 : 3,gl.FLOAT,false,32,a*12);
      }
      let offset=0;
      for (const run of mesh.runs) {
        const m=materials[run.material];
        this.batches.push({vao, m, order:sky.regions[i], count:run.triCount*3, offset});
        offset += run.triCount*12;
      }
    });
    this.batches.sort((a,b) => Number(!!a.m.blend)-Number(!!b.m.blend) || b.order-a.order);
    gl.bindVertexArray(null);
    gl.useProgram(null);
  }

  draw(view, fov, aspect, eye, time) {
    const {gl,prog:{p,u}} = this;
    perspective(this.proj,fov,aspect,0.02,this.extent+Math.hypot(...eye)+1);
    mul(this.vp,this.proj,view);
    gl.useProgram(p);
    gl.uniformMatrix4fv(u.u_vp,false,this.vp);
    gl.uniform3fv(u.u_eye,eye);
    gl.depthMask(true);
    let blend=0;
    for (const {vao,m,count,offset} of this.batches) {
      if (blend !== m.blend) {
        blend = m.blend;
        // e_alpha_blend_mode in source/rasterizer/rasterizer.h.
        if (blend === 0) {
          gl.disable(gl.BLEND);
          gl.depthMask(true);
        } else {
          gl.enable(gl.BLEND);
          gl.depthMask(false);
          if (blend === 1) gl.blendFunc(gl.ONE, gl.ONE);
          else if (blend === 2) gl.blendFunc(gl.DST_COLOR, gl.ZERO);
          else if (blend === 4) gl.blendFunc(gl.DST_COLOR, gl.SRC_COLOR);
          else if (blend === 5) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        }
      }
      gl.bindVertexArray(vao);
      for (let i=0; i<7; ++i) {
        gl.activeTexture(gl.TEXTURE0+i);
        gl.bindTexture(gl.TEXTURE_2D,m.tex[i]);
        if (m.samples[i]?.scroll.length) scrollSky(m.uv,4*i,m.samples[i].scroll,time,this.tables);
      }
      gl.uniform4fv(u["u_uv[0]"],m.uv);
      gl.uniform1iv(u["u_curve[0]"],m.curve);
      gl.uniform3i(u.u_modes,m.albedo,Number(m.test),m.blend);
      gl.uniform4fv(u.u_tint,m.tint);
      gl.uniform3fv(u.u_emit,m.emit);
      gl.drawElements(gl.TRIANGLES,count,gl.UNSIGNED_INT,offset);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    return this.batches.length;
  }

  dispose() {
    const gl=this.gl;
    for (const t of this.images) gl.deleteTexture(t);
    for (const b of this.buffers) gl.deleteBuffer(b);
    for (const vao of this.vaos) gl.deleteVertexArray(vao);
    gl.deleteProgram(this.prog.p);
  }
}
