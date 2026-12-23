// Static render method inputs from the supplied map. Distinct UV scales,
// cutouts and emissive maps must survive flattening the BSP into batches.
import { inflateZlib } from "./packs.js";
import { samplePeriodic } from "./sky.js";

export async function decodeSurfaces(buf, count) {
  const raw = await inflateZlib(buf), dv = new DataView(raw);
  if (dv.getUint32(0) !== 0x48335346) throw new Error("Invalid H3SF header");
  const bytes = dv.getUint32(4,true);
  const data = JSON.parse(new TextDecoder().decode(new Uint8Array(raw,8,bytes)));
  const { columns, materials, textures, size, offsets } = data;
  const end = 8 + bytes + columns * materials * 16;
  if (columns !== 8 || count !== materials || size < 1 || textures.length > 256 ||
      offsets.length > 32 || end + textures.length * size * size * 4 !== raw.byteLength) {
    throw new Error("Surface pack does not match the map");
  }
  data.params = new Float32Array(raw, 8 + bytes, columns * materials * 4);
  data.pixels = new Uint8Array(raw, end);
  return data;
}

export function surfaceOffsets(offsets, tables, time, output) {
  for (let i=1; i<offsets.length; ++i) {
    for (const [axis, kind, period, lo, hi] of offsets[i]) {
      let t = period ? (time / period) % 1 : 0;
      if (kind) t = samplePeriodic(tables[kind], t, kind);
      output[i * 2 + axis] = lo + t * (hi-lo);
    }
  }
  return output;
}

export const SURFACE_UNIFORMS = ["u_surfaces", "u_surfaceInfo", "u_surfaceOffsets[0]"];

export function uploadSurfaces(gl, data) {
  const { columns, materials, textures, size, params, pixels, offsets, functions } = data;
  const info = gl.createTexture(), array = gl.createTexture();
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.bindTexture(gl.TEXTURE_2D,info);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,columns,materials,0,gl.RGBA,gl.FLOAT,params);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  const target = gl.TEXTURE_2D_ARRAY;
  gl.bindTexture(target,array);
  gl.texImage3D(target,0,gl.SRGB8_ALPHA8,size,size,textures.length,0,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
  gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.generateMipmap(target);
  const shifts = new Float32Array(offsets.length*2);
  return {
    bind(u,time) {
      gl.activeTexture(gl.TEXTURE9);
      gl.bindTexture(gl.TEXTURE_2D,info);
      gl.uniform1i(u.u_surfaceInfo,9);
      gl.activeTexture(gl.TEXTURE10);
      gl.bindTexture(target,array);
      gl.uniform1i(u.u_surfaces,10);
      gl.uniform2fv(u["u_surfaceOffsets[0]"],surfaceOffsets(offsets,functions,time,shifts));
      gl.activeTexture(gl.TEXTURE0);
    },
    dispose() {
      gl.deleteTexture(info);
      gl.deleteTexture(array);
    }
  };
}

export const SURFACE_FS = `
uniform highp sampler2DArray u_surfaces;
uniform highp sampler2D u_surfaceInfo;
uniform vec2 u_surfaceOffsets[32];
vec4 layerData(int material,int slot) {
  return texelFetch(u_surfaceInfo,ivec2(slot,material),0);
}
vec4 layerSample(vec4 s,vec2 uv,vec2 dx,vec2 dy) {
  vec2 at = uv * s.xy + u_surfaceOffsets[int(s.w)];
  return textureGrad(u_surfaces,vec3(at,s.z),dx*s.xy,dy*s.xy);
}
void resolveSurface(int material,vec2 uv,vec3 N,vec3 V,inout vec3 diffuse,inout float opacity,out vec3 glow,out bool isAdditive) {
  glow=vec3(0.);
  isAdditive=false;
  vec2 dx=dFdx(uv),dy=dFdy(uv);
  vec4 base=layerData(material,0);
  vec4 detail=layerData(material,1);
  vec4 options=layerData(material,5);
  vec4 tint=layerData(material,6);
  vec4 emitInfo=layerData(material,7);
  if (emitInfo.w < .5) return;
  isAdditive = (options.y == 1.);
  vec4 source=base.z>=0. ? layerSample(base,uv,dx,dy) : (isAdditive ? vec4(0.,0.,0.,1.) : vec4(.25,.25,.25,1.));
  if (options.x > .5 && source.a < .5) discard;
  if (options.y == 3. || options.y == 5.) opacity = source.a * tint.a;
  if (options.w == 2.) {
    diffuse=tint.rgb * (isAdditive ? source.a : 1.);
  } else {
    diffuse=source.rgb*tint.rgb * (isAdditive ? source.a : 1.);
    if (detail.z >= 0.) {
      // albedo_fx::calc_albedo_default_ps and calc_albedo_two_detail_ps.
      // The two scrolling waterfall samples modulate one another. The
      // base alpha masks their combined coverage, not a crossfade.
      const float detailScale = 4.59479;
      vec4 d=layerSample(detail,uv,dx,dy);
      vec4 second=layerData(material,2);
      if (options.w == 7. && second.z >= 0.) {
        vec4 d2=layerSample(second,uv,dx,dy);
        diffuse=source.rgb*(detailScale*detailScale)*d.rgb*d2.rgb;
        if (options.y==3.) opacity=source.a*d.a*d2.a;
      } else {
        if (second.z>=0.) d=mix(d,layerSample(second,uv,dx,dy),source.a);
        diffuse*=detailScale*d.rgb;
        if (options.y==3.) opacity*=d.a;
      }
    }
  }
  if (options.z>0.) {
    vec4 emit=layerData(material,3);
    if (emit.z>=0.) {
      glow=emitInfo.rgb*options.z*layerSample(emit,uv,dx,dy).rgb;
      vec4 extra=layerData(material,4);
      if (extra.z>=0.) glow*=layerSample(extra,uv,dx,dy).rgb;
    }
  }
  if (emitInfo.w > 1.5) {
    float fade = pow(max(abs(dot(N, V)), 0.0), emitInfo.w - 2.0);
    diffuse *= fade;
    glow *= fade;
  }
}`;
