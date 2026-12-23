// Halo 3 Riverworld (Valhalla) water shader adapter for WebGL2 BSP_FS integration.
// Reference: source/render/render_water.cpp (c_water_renderer::render_shading, render_water_part),
// source/render_methods/render_method_submit.cpp (evaluate_function),
// levels/multi/riverworld/shaders/riverworld_water_rough.shader_water.
//
// The separate water pass reads the resolved opaque color and depth.
// See water_scene.js for the WebGL2 target and water-to-BSP vertex mapping.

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

export const WATER_TEX_UNIT = 5;
export const WATER_CUBE_UNIT = 6;

// Supports pure/texture watercolor, static reflection, dynamic refraction,
// depth/paint bankalpha, depth/paint global_shape and combined foam paths of water_shading_fx.
// The H3W1 layer pack has one slope map. Reuse it with the three
// authored UV transforms in place of the unavailable animated volume.
export const WATER_UNIFORMS = Object.freeze([
  "u_waterTex", "u_waterCube", "u_waterMats", "u_waterTime", "u_waterGlobalUv",
  "u_waterDepthParams", "u_waterWaveParams", "u_waterSlopeParams",
  "u_waterWaveUv", "u_waterAuxUv", "u_waterFoamUv", "u_waterFoamDetailUv",
  "u_waterOptics", "u_waterRefraction", "u_waterColorPure", "u_waterMode",
]);

export const WATER_FS = `
in float v_waterDepth;
uniform highp sampler2DArray u_waterTex;
uniform highp samplerCube u_waterCube;
uniform ivec4 u_waterMats;
uniform float u_waterTime;
uniform vec4 u_waterGlobalUv;
uniform vec4 u_waterDepthParams;
uniform vec4 u_waterWaveParams;
uniform vec4 u_waterSlopeParams;
uniform vec4 u_waterWaveUv;
uniform vec4 u_waterAuxUv;
uniform vec4 u_waterFoamUv;
uniform vec4 u_waterFoamDetailUv;
uniform vec4 u_waterOptics;
uniform vec4 u_waterRefraction;
uniform vec4 u_waterColorPure;
uniform vec4 u_waterMode;
uniform highp sampler2D u_waterScene;
uniform highp sampler2D u_waterSceneDepth;
uniform mat4 u_waterInvViewProj;
uniform bool u_waterResolved;

bool isWater(int material) {
  return material >= 0 && any(equal(ivec4(material), u_waterMats));
}
vec3 waterScenePoint(vec2 at, float depth) {
  vec4 p = u_waterInvViewProj * vec4(vec3(at, depth) * 2. - 1., 1.);
  return p.xyz / p.w;
}
// Both floating-point and sRGB scene textures sample as linear light. Invert
// the display transform only on the direct-to-canvas fallback path.
vec3 waterSceneLight(vec3 srgb) {
  if (u_sceneRange>0.) return srgb;
  vec3 y = h3SrgbToLinear(srgb);
  float w2 = max(1., u_envWhitePoint * u_envWhitePoint);
  vec3 a = 1. - y;
  return (2. * y) / (a + sqrt(a*a + (4. / w2)*y)) / u_envExposure;
}
vec2 waterSlope(vec2 uv) {
  return (texture(u_waterTex, vec3(uv, 3.)).rg * 2. - 1.) * u_waterSlopeParams.xy;
}
vec4 shadeWater(vec3 pos, vec3 normal, vec3 V, vec2 uv) {
  vec2 globalUv = clamp(pos.xy * u_waterGlobalUv.xy + pos.yx * u_waterMode.xy + u_waterGlobalUv.zw,
                        vec2(.5/256.), vec2(1. - .5/256.));
  vec4 wcTex = textureLod(u_waterTex, vec3(globalUv,0.), 0.);
  vec3 shape = textureLod(u_waterTex, vec3(globalUv,1.), 0.).rgb;
  vec3 light = vec3(1.);
  if (v_baked0.w > .5 && v_baked0.w < 1.5) {
    light = texture(u_bakedBase, v_baked0.xy).rgb;
  } else if (v_baked0.w >= 1.5) {
    light = clamp(v_baked0.rgb, 0., 1.);
  }
  vec3 water = (u_waterColorPure.w > .5 ? wcTex.rgb * wcTex.rgb : u_waterColorPure.rgb) * light;

  // water_shading_fx::transform_vertex, compose_slope. Preserve the
  // independent detail steepness and the lower bound for refraction.
  float t = u_waterTime;
  vec2 primaryUv = uv * u_waterWaveUv.xy + t * u_waterWaveUv.zw;
  vec2 s = waterSlope(primaryUv);
  vec2 aux = waterSlope(uv * u_waterAuxUv.xy + t * u_waterAuxUv.zw);
  vec2 detail = waterSlope(uv * u_waterWaveUv.xy * u_waterSlopeParams.zw +
                           t * u_waterWaveUv.zw);
  float waveShape = u_waterMode.w > 1.5
    ? clamp(v_waterDepth / max(u_waterDepthParams.z, .001), 0., 1.)
    : shape.r;
  vec2 height = sqrt(waveShape * u_waterWaveParams.xy);
  vec2 fine = aux * height.y + detail * u_waterWaveParams.w;
  vec2 slope = s * height.x + fine;
  vec2 refractionSlope = s * max(height.x, u_waterWaveParams.z) + fine;
  vec3 px = dFdx(pos), py = dFdy(pos);
  vec2 tx = dFdx(uv), ty = dFdy(uv);
  float det = tx.x * ty.y - tx.y * ty.x;
  vec3 tangent = px * ty.y - py * tx.y;
  vec3 T = dot(tangent,tangent) > 1e-18 ? normalize(tangent) * sign(det) : vec3(1.,0.,0.);
  vec3 B = cross(normal, T) * sign(det);
  vec3 N = normalize(normal + T*slope.x + B*slope.y);

  // Reject a displaced sample if it would read an object in front of the
  // water surface. Use per-vertex bed depth if the framebuffer cannot resolve.
  float distanceToEye = length(pos - u_camPos);
  float pathLength = v_waterDepth;
  vec3 bed = vec3(0.);
  if (u_waterResolved) {
    vec2 pixel = 1. / vec2(textureSize(u_waterScene, 0));
    vec2 screen = gl_FragCoord.xy * pixel;
    float d = textureLod(u_waterSceneDepth, screen, 0.).r;
    float thickness = length(waterScenePoint(screen, d) - pos);
    vec2 shift = refractionSlope * V.yx * u_waterRefraction.x *
                 clamp(3. * thickness, 0., 1.) * min(1., 2. / max(distanceToEye, .001));
    vec2 at = clamp(screen + vec2(shift.x,-shift.y), pixel*.5, 1. - pixel*.5);
    float shifted = textureLod(u_waterSceneDepth, at, 0.).r;
    if (shifted < gl_FragCoord.z) {
      at = screen;
      shifted = d;
    }
    vec3 diff = waterScenePoint(at, shifted) - pos;
    pathLength = mix(length(diff), abs(diff.z), u_waterRefraction.z);
    bed = waterSceneLight(textureLod(u_waterScene, at, 0.).rgb);
  }
  float transmission = exp(-u_waterDepthParams.x * pathLength)
                     * clamp(1. - distanceToEye / u_waterRefraction.y, 0., 1.);
  float bank = u_waterMode.z > 1.5
    ? wcTex.a
    : clamp(v_waterDepth / max(u_waterDepthParams.y, .001), 0., 1.);
  vec3 R = reflect(-V, N);
  R.z = abs(R.z);
  vec4 env = texture(u_waterCube, R);
  vec3 sun = clamp(light - u_waterOptics.w, 0., 1.);
  float gain = min(env.a, u_waterOptics.z) + max(0., env.a-u_waterOptics.z) * dot(sun,sun);
  vec3 reflection = env.rgb * env.rgb * gain * u_waterOptics.y;
  float fresnel = mix(u_waterOptics.x, 1., pow(1.-clamp(dot(N,V),0.,1.), 2.5));

  // Foam paint is the blue channel. Automatic crest foam needs displaced
  // heights and contributes zero on the undisturbed mesh.
  vec4 foam = texture(u_waterTex, vec3(uv*u_waterFoamUv.xy+t*u_waterFoamUv.zw, 2.))
            * texture(u_waterTex, vec3(uv*u_waterFoamDetailUv.xy+t*u_waterFoamDetailUv.zw, 2.));
  float foamAmount = shape.b * foam.a;
  float bedWeight = mix(1., (1.-fresnel)*transmission, bank) * (1.-foamAmount);
  vec3 hdr = bank * mix(water * (1.-transmission), reflection, fresnel);
  hdr = mix(hdr, foam.rgb * light, foamAmount);
  // Apply atmospheric scattering to water only. The resolved bed is already fogged.
  float opacity = max(0., 1. - bedWeight);
  vec3 lit = h3ApplyFog(hdr / max(opacity, .0001), pos, u_camPos, u_envSunDir);
  if (u_waterResolved) lit = lit * opacity + bed * bedWeight;
  vec3 color = h3FinalizeColor(lit, u_flare, u_envExposure, u_envWhitePoint);
  return vec4(color, u_waterResolved ? 1. : opacity);
}
`;

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected ArrayBuffer or TypedArray for water.bin");
}

export function decodeWater(input) {
  if (input && typeof input === "object" && input.format === "H3W1" && input.texPixels) {
    return input;
  }
  const bytes=toBytes(input);
  const rawBuf=bytes.byteOffset===0 && bytes.byteLength===bytes.buffer.byteLength
    ? bytes.buffer : bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
  if (rawBuf.byteLength < 48) throw new Error("H3W1 header truncated");
  const dv = new DataView(rawBuf);
  const magic = dv.getUint32(0, true);
  if (magic !== 0x31573348) throw new Error(`Invalid H3W1 magic: 0x${magic.toString(16)}`);
  const version = dv.getUint32(4, true);
  const texSize = dv.getUint32(8, true);
  const texLayers = dv.getUint32(12, true);
  const cubeSize = dv.getUint32(16, true);
  const vertCount = dv.getUint32(20, true);
  const triCount = dv.getUint32(24, true);
  const fieldBounds = new Float32Array([
    dv.getFloat32(32, true),
    dv.getFloat32(36, true),
    dv.getFloat32(40, true),
    dv.getFloat32(44, true),
  ]);

  if (version !== 1 || texSize < 1 || texLayers !== 5 || cubeSize < 1) {
    throw new Error(`Unsupported H3W1 layout v${version} ${texSize}x${texLayers} cube=${cubeSize}`);
  }
  const texByteLen = texLayers * texSize * texSize * 4;
  const cubeByteLen = 6 * cubeSize * cubeSize * 4;
  const geomByteLen = 64 + vertCount * 16 + triCount * 6;
  const expected = 48 + texByteLen + cubeByteLen + geomByteLen;
  if (rawBuf.byteLength !== expected) {
    throw new Error(`H3W1 byte length mismatch: got ${rawBuf.byteLength}, expected ${expected}`);
  }

  let off = 48;
  const texPixels = new Uint8Array(rawBuf, off, texByteLen);
  off += texByteLen;
  const cubePixels = new Uint8Array(rawBuf, off, cubeByteLen);
  off += cubeByteLen;

  const centers = new Float32Array(8);
  const steps = new Float32Array(8);
  for (let k = 0; k < 8; k++) centers[k] = dv.getFloat32(off + k * 4, true);
  for (let k = 0; k < 8; k++) steps[k] = dv.getFloat32(off + 32 + k * 4, true);
  off += 64;

  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const depths = new Float32Array(vertCount);
  const velocities = new Float32Array(vertCount * 2);
  const planeByteStride = vertCount * 2;
  for (let i = 0; i < vertCount; i++) {
    positions[i * 3] = centers[0] + dv.getInt16(off + i * 2, true) * steps[0];
    positions[i * 3 + 1] = centers[1] + dv.getInt16(off + planeByteStride + i * 2, true) * steps[1];
    positions[i * 3 + 2] = centers[2] + dv.getInt16(off + planeByteStride * 2 + i * 2, true) * steps[2];
    uvs[i * 2] = centers[3] + dv.getInt16(off + planeByteStride * 3 + i * 2, true) * steps[3];
    uvs[i * 2 + 1] = centers[4] + dv.getInt16(off + planeByteStride * 4 + i * 2, true) * steps[4];
    depths[i] = centers[5] + dv.getInt16(off + planeByteStride * 5 + i * 2, true) * steps[5];
    velocities[i * 2] = centers[6] + dv.getInt16(off + planeByteStride * 6 + i * 2, true) * steps[6];
    velocities[i * 2 + 1] = centers[7] + dv.getInt16(off + planeByteStride * 7 + i * 2, true) * steps[7];
  }
  off += vertCount * 16;

  const idxCount = triCount * 3;
  const indices = new Uint32Array(idxCount);
  let acc = 0;
  for (let i = 0; i < idxCount; i++) {
    acc = (acc + dv.getUint16(off + i * 2, true)) & 0xffff;
    indices[i] = acc;
  }

  return {
    format: "H3W1",
    version,
    texSize,
    texLayers,
    cubeSize,
    fieldBounds,
    texPixels,
    cubePixels,
    geometry: {
      vertCount,
      triCount,
      positions,
      uvs,
      depths,
      velocities,
      indices,
    },
  };
}

function resolveMapKey(mapName) {
  const key = MAP_ALIASES[String(mapName || "").trim().toLowerCase()];
  if (!key) throw new RangeError(`Unknown map "${mapName}" for water shader`);
  return key;
}

function finiteNumber(v, label) {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new RangeError(`Non-finite water parameter ${label}: ${v}`);
  }
  return v;
}

function finiteVec(arr, len, label) {
  if (!Array.isArray(arr) || arr.length !== len) {
    throw new RangeError(`Expected vec${len} for ${label}`);
  }
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = finiteNumber(arr[i], `${label}[${i}]`);
  return out;
}

function uploadWaterTextures(gl, pack) {
  const texArray = gl.createTexture();
  const cubeTex = gl.createTexture();
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texArray);
  if (pack) {
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.RGBA8,
      pack.texSize,
      pack.texSize,
      pack.texLayers,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pack.texPixels
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  } else {
    const empty = new Uint8Array(5 * 4);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 5, 0, gl.RGBA, gl.UNSIGNED_BYTE, empty);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cubeTex);
  const faceSize = pack ? pack.cubeSize : 1;
  const faceBytes = faceSize * faceSize * 4;
  const emptyFace = new Uint8Array(4);
  for (let face = 0; face < 6; face++) {
    const pixels = pack
      ? pack.cubePixels.subarray(face * faceBytes, (face + 1) * faceBytes)
      : emptyFace;
    gl.texImage2D(
      gl.TEXTURE_CUBE_MAP_POSITIVE_X + face,
      0,
      gl.RGBA8,
      faceSize,
      faceSize,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels
    );
  }
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (gl.TEXTURE_WRAP_R !== undefined) {
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  }
  if (pack) {
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_CUBE_MAP);
  } else {
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  return { texArray, cubeTex };
}

export function createWater(gl, meta, bin, map) {
  if (!meta || typeof meta !== "object" || !meta.maps) {
    throw new TypeError("Invalid water.json payload: missing maps object");
  }
  const key = resolveMapKey(map);
  const entry = meta.maps[key];
  if (!entry) throw new RangeError(`Missing water config for map "${key}"`);

  const present = Boolean(entry.present);
  const pack = present && bin != null ? decodeWater(bin) : null;
  if (present && !pack) {
    throw new TypeError(`Map "${key}" requires water.bin payload`);
  }

  const matIds = new Int32Array([-1, -1, -1, -1]);
  const srcMats = Array.isArray(entry.material_indices) ? entry.material_indices : [];
  for (let i = 0; i < Math.min(4, srcMats.length); i++) {
    matIds[i] = Math.trunc(finiteNumber(srcMats[i], `material_indices[${i}]`));
  }

  let vectors = [];
  if (present) {
    const p = entry.params;
    const opts = Array.isArray(entry.options) && entry.options.length >= 8
      ? entry.options : [0, 1, 1, 1, 1, 0, 1, 3];
    const offdiag = Array.isArray(entry.global_uv_offdiag) && entry.global_uv_offdiag.length === 2
      ? entry.global_uv_offdiag : [0, 0];
    const pure = Array.isArray(p.water_color_pure_linear) && p.water_color_pure_linear.length === 3
      ? p.water_color_pure_linear : [0, 0, 0];
    const uv = layer => [...layer.scale, ...layer.scroll];
    vectors = Object.entries({
      u_waterGlobalUv: entry.global_uv_affine,
      u_waterDepthParams: [p.water_murkiness, p.bankalpha_influence_depth, p.globalshape_influence_depth ?? 1, 0],
      u_waterWaveParams: [p.wave_height, p.wave_height_aux, p.minimal_wave_disturbance, p.detail_slope_steepness],
      u_waterSlopeParams: [...p.slope_range, ...p.detail_slope_scale.slice(0,2)],
      u_waterWaveUv: uv(p.wave_displacement_uv),
      u_waterAuxUv: uv(p.wave_slope_uv),
      u_waterFoamUv: uv(p.foam_uv),
      u_waterFoamDetailUv: uv(p.foam_detail_uv),
      u_waterOptics: [p.fresnel_coefficient, p.reflection_coefficient, p.sunspot_cut, p.shadow_intensity_mark],
      u_waterRefraction: [p.refraction_texcoord_shift, p.refraction_extinct_distance, p.refraction_depth_dominant_ratio, 0],
      u_waterColorPure: [...pure, opts[1]],
      u_waterMode: [offdiag[0], offdiag[1], opts[4], opts[6]],
    }).map(([name, values]) => [name, finiteVec(values, 4, name)]);
  }

  let { texArray, cubeTex } = gl ? uploadWaterTextures(gl, pack) : { texArray: null, cubeTex: null };
  let disposed = false;

  const set4iv = (g, loc, v) => { if (loc != null) g.uniform4iv(loc, v); };
  const set4fv = (g, loc, v) => { if (loc != null) g.uniform4fv(loc, v); };
  const set1f = (g, loc, v) => { if (loc != null) g.uniform1f(loc, v); };
  const set1i = (g, loc, v) => { if (loc != null) g.uniform1i(loc, v); };

  return {
    map: key,
    present,
    materialIndices: Array.from(matIds).filter((id) => id >= 0),
    pack,
    bind(bindGl, uniforms, timeSec = 0) {
      if (disposed || !bindGl || !uniforms) return;
      const t = Number.isFinite(timeSec) ? timeSec : 0;
      bindGl.activeTexture(bindGl.TEXTURE0 + WATER_TEX_UNIT);
      bindGl.bindTexture(bindGl.TEXTURE_2D_ARRAY, texArray);
      set1i(bindGl, uniforms.u_waterTex, WATER_TEX_UNIT);

      bindGl.activeTexture(bindGl.TEXTURE0 + WATER_CUBE_UNIT);
      bindGl.bindTexture(bindGl.TEXTURE_CUBE_MAP, cubeTex);
      set1i(bindGl, uniforms.u_waterCube, WATER_CUBE_UNIT);
      bindGl.activeTexture(bindGl.TEXTURE0);

      set4iv(bindGl, uniforms.u_waterMats, matIds);
      set1f(bindGl, uniforms.u_waterTime, t);
      if (!present) return;

      for (let i=0; i<vectors.length; ++i) {
        const row = vectors[i];
        set4fv(bindGl, uniforms[row[0]], row[1]);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (gl) {
        if (texArray) gl.deleteTexture(texArray);
        if (cubeTex) gl.deleteTexture(cubeTex);
      }
      texArray = null;
      cubeTex = null;
    },
  };
}
