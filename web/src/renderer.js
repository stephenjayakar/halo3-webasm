import { ARMOR_SURFACE_FS, ARMOR_SURFACE_UNIFORMS, uploadArmorSurfaces } from "./armor_surfaces.js";
// User preference for a clearer view through all three pickup fields.
// This changes only the additive layer, never the physical emitter or HUD.
const POWERUP_OPACITY=0.25;
import { PREVIEW_FS, previewLights } from "./preview_lighting.js";
import { CurvedHud } from "./curved_hud.js";
import { computeCompassFrame, modelWorldForward } from "./compass.js";
import { ActiveCamo } from "./active_camo.js";
import { Postprocess, SCENE_STORAGE, sceneSize } from "./postprocess.js";
import { PROFILE_FS, palette, prepareStyle, readStyle, bindStyle } from "./profile.js";
import { FAR_CLIP, NEAR_CLIP, firstPersonBasis, markerToWorld, observerView } from "./projection.js";
import { ReflectionMaps } from "./reflections.js";
import { MATERIAL_FS, MATERIAL_UNIFORMS, uploadMaterialTable } from "./model_materials.js";
import { FlagCloth, zoneMatrix } from "./match_cloth.js";
import { Boundaries } from "./match_boundaries.js";
import { PLASMA_FS, PLASMA_UNIFORMS, PlasmaMaterials } from "./plasma.js";
import { ENV_GLSL, ENV_UNIFORM_NAMES } from "./environment.js";
import { createMat4, identity, fromPosYawPitchRoll, lookAtZUp, mul, perspective } from "./mat4.js";
import { PICKUP_STRIDE, PROJECTILE_STRIDE, UNIT_STRIDE } from "./packs.js";
import { SpartanAnimator, FpAnimator, unitAnimationState } from "./anim.js";
import { FRAME_HEADER, TRANSIT_STRIDE } from "./packs.js";
import { VehicleRigs } from "./vehicle_rig.js";
import { TERRAIN_FS } from "./terrain.js";
import { SkyLayers } from "./sky.js";
import { uploadSurfaces, SURFACE_FS, SURFACE_UNIFORMS } from "./surfaces.js";
import { WaterScene, indexWaterDepth, WATER_SCENE_UNIFORMS } from "./water_scene.js";
import { WATER_FS, WATER_UNIFORMS } from "./water.js";
import {
  BAKED_VS_DECL, BAKED_VS_BODY, BAKED_FS, BAKED_UNIFORMS,
  createBakedSurfaceAccessor, uploadBaked
} from "./baked.js";

const ARMOR_COLORS = [
  [0.72, 0.16, 0.14], [0.14, 0.35, 0.78], [0.24, 0.38, 0.24], [0.76, 0.56, 0.15],
  [0.20, 0.44, 0.62], [0.58, 0.14, 0.22], [0.14, 0.54, 0.54], [0.34, 0.38, 0.42],
];

function linkProgram(gl, vsSrc, fsSrc, uniforms) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  for (const name of uniforms) u[name] = gl.getUniformLocation(p, name);
  return { p, u };
}

const SKY_VS = `#version 300 es
out vec3 v_dir;
uniform mat4 u_invViewProj;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.9999, 1.0);
  vec4 w = u_invViewProj * vec4(pos, 1.0, 1.0);
  v_dir = w.xyz / w.w;
}`;

const SKY_FS = `#version 300 es
precision highp float;
in vec3 v_dir;
uniform vec3 u_camPos;
${ENV_GLSL.sky}
void main() {
  vec3 d = normalize(v_dir - u_camPos);
  writeScene(vec4(h3EvalSky(d), 1.0));
}`;

const BSP_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_norm;
layout(location=2) in vec2 a_uv;
layout(location=3) in float a_mat;
layout(location=6) in float a_waterDepth;
out float v_waterDepth;
${BAKED_VS_DECL}
uniform mat4 u_viewProj;
out vec3 v_worldPos; out vec3 v_norm; out vec2 v_uv; flat out int v_mat;
void main() {
  ${BAKED_VS_BODY}
  v_worldPos = a_pos; v_norm = a_norm; v_uv = a_uv; v_mat = int(a_mat + 0.5);
  v_waterDepth = a_waterDepth;
  gl_Position = u_viewProj * vec4(a_pos, 1.0);
}`;

const BSP_FS = `#version 300 es
precision highp float;
in vec3 v_worldPos; in vec3 v_norm; in vec2 v_uv; flat in int v_mat;
uniform sampler2D u_atlas; uniform sampler2D u_matBase;
uniform vec3 u_camPos; uniform float u_flare;
${ENV_GLSL.bsp}
${BAKED_FS}
${SURFACE_FS}
${TERRAIN_FS}
${WATER_FS}
void main() {
  vec3 N = normalize(v_norm); vec3 V = normalize(u_camPos - v_worldPos);
  if (isWater(v_mat)) {
    writeScene(shadeWater(v_worldPos,N,V,v_uv));
    return;
  }
  vec4 mBase = texelFetch(u_matBase, ivec2(v_mat, 0), 0);
  ivec2 tiles = textureSize(u_atlas,0) / 64;
  int colIdx = v_mat % tiles.x; int rowIdx = v_mat / tiles.x;
  vec2 tileUV = clamp(fract(v_uv), vec2(0.5 / 64.0), vec2(63.5 / 64.0));
  vec2 atlasUV = (vec2(colIdx,rowIdx)+tileUV)/vec2(tiles);
  vec3 texCol = texture(u_atlas, atlasUV).rgb;
  vec3 albedo = terrainAlbedo(mix(texCol,mBase.rgb,0.22),v_mat,v_uv);
  vec3 diffuse=h3SrgbToLinear(albedo), glow;
  bool isAdditive=false;
  resolveSurface(v_mat, v_uv, N, V, diffuse, mBase.a, glow, isAdditive);
  vec3 shaded=h3ShadeBspBaked(diffuse,N,V,v_worldPos,u_camPos,mBase.a,glow,u_flare,isAdditive);
  writeScene(vec4(shaded,mBase.a));
}`;

const MODEL_VS = `#version 300 es
precision highp int;
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_norm;
layout(location=2) in vec3 a_color;
layout(location=3) in vec3 a_emissive;
layout(location=4) in float a_flags;
layout(location=5) in vec2 a_uv;
layout(location=6) in float a_mat;
layout(location=7) in vec4 a_joints;
layout(location=8) in vec4 a_weights;
uniform mat4 u_model; uniform mat3 u_normalMat; uniform mat4 u_viewProj;
uniform mat3 u_lightBasis;
uniform int u_skinned; uniform mat4 u_bones[40];
out vec3 v_worldPos; out vec3 v_norm; out vec3 v_color; out vec3 v_emissive; out vec2 v_uv;
flat out int v_flags; flat out int v_mat;
#ifdef H3_CAMO
uniform mat4 u_view;
uniform vec3 u_eye;
out vec3 v_perturb;
#endif
void main() {
  vec4 localPos = vec4(a_pos, 1.0);
  vec3 localNorm = a_norm;
  if (u_skinned == 1) {
    mat4 skinM =
      a_weights.x * u_bones[int(a_joints.x + 0.5)] +
      a_weights.y * u_bones[int(a_joints.y + 0.5)] +
      a_weights.z * u_bones[int(a_joints.z + 0.5)] +
      a_weights.w * u_bones[int(a_joints.w + 0.5)];
    localPos = skinM * localPos;
    localNorm = mat3(skinM) * localNorm;
  }
  vec4 wp = u_model * localPos;
#ifdef H3_CAMO
  // active_camo_vs: dot with Camera_Left and Camera_Up, distance per vertex.
  vec3 n=mat3(u_view)*(u_normalMat*localNorm);
  v_perturb=vec3(-n.x,n.y,length(wp.xyz-u_eye));
#endif
  v_worldPos = u_lightBasis * wp.xyz; v_norm = u_lightBasis * (u_normalMat * localNorm);
  v_color = a_color; v_emissive = a_emissive; v_uv = a_uv;
  v_flags = int(a_flags + 0.5); v_mat = int(a_mat + 0.5);
  gl_Position = u_viewProj * wp;
}`;

const MODEL_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 v_worldPos; in vec3 v_norm; in vec3 v_color; in vec3 v_emissive; in vec2 v_uv;
flat in int v_flags; flat in int v_mat;
uniform sampler2D u_modelAtlas; uniform int u_hasModelAtlas; uniform vec2 u_modelAtlasGrid; uniform float u_modelTileSize;
uniform int u_rounds; uniform int u_digitStart;
uniform int u_compassFrame; uniform int u_compassStart;
uniform vec3 u_camPos; uniform vec3 u_armorColor; uniform float u_tintStrength; uniform vec3 u_flashColor;
uniform float u_flashAmt; uniform float u_alpha; uniform float u_flare;
${ENV_GLSL.model}
${MATERIAL_FS}
${PLASMA_FS}
${PROFILE_FS}
${PREVIEW_FS}
void main() {
  vec3 N = normalize(v_norm); vec3 V = normalize(u_camPos - v_worldPos);
  bool isArmor = (v_flags & 1) != 0; bool isVisor = (v_flags & 2) != 0;
  bool isTranslucent = (v_flags & 4) != 0; bool hasTex = (v_flags & 8) != 0;
  vec3 texCol = v_color;
  float texAlpha = 1.0;
  float specularMask=1.0;
  if (hasTex && u_hasModelAtlas == 1) {
    int cols = max(1, int(u_modelAtlasGrid.x + 0.5));
    int rows = max(1, int(u_modelAtlasGrid.y + 0.5));
    // items/weapons.cpp primary_ammunition_tens/ones and objects.cpp _string_id_compass.
    int tile = v_mat;
    int screenMode = v_flags & 48;
    if (screenMode == 48) {
      if (u_compassStart >= 0 && u_compassFrame >= 0)
        tile = u_compassStart + u_compassFrame;
    } else if (u_rounds >= 0 && screenMode != 0) {
      tile = u_digitStart + ((screenMode == 16 ? u_rounds / 10 : u_rounds) % 10);
    }
    int colIdx = tile % cols;
    int rowIdx = tile / cols;
    float inset = 0.5 / max(1.0, u_modelTileSize);
    vec2 tileUV = clamp(fract(v_uv), vec2(inset), vec2(1.0 - inset));
    vec2 atlasUV = vec2((float(colIdx) + tileUV.x) / float(cols), (float(rowIdx) + tileUV.y) / float(rows));
    vec4 sampleColor = texture(u_modelAtlas, atlasUV);
    texCol = sampleColor.rgb;
    texAlpha = sampleColor.a;
    // self_illumination_fx: calc_self_illumination_simple_with_alpha_mask_ps
    if ((v_flags & (4096|8192))!=0) specularMask=sampleColor.a;
  }
  bool objAlphaFlag = (v_flags & 6144) == 4096;
  if (objAlphaFlag && !isTranslucent && texAlpha < 0.5) discard;
  if ((v_flags & 1028) == 1028) {
    vec3 addCol = h3SrgbToLinear(texCol) * v_emissive * texAlpha;
    if (v_color.x < -0.5) {
      addCol *= pow(max(abs(dot(N, V)), 0.0), max(0.5, -v_color.y));
    }
    addCol = h3ApplyFog(addCol, v_worldPos, u_camPos, u_envSunDir, 0.0);
    writeScene(vec4(u_previewExposure>0.
      ? h3LinearToSrgb(clamp(addCol*u_previewExposure,0.,1.))
      : h3FinalizeColor(addCol,u_flare,u_envExposure,u_envWhitePoint), u_alpha));
    return;
  }
  vec3 albedo=h3SrgbToLinear(texCol);
  if ((v_flags & 960)!=0 && u_tintStrength > 0.001) {
    albedo=armorLinearProfileColor(fract(v_uv),v_flags,
      h3SrgbToLinear(u_armorColor),h3SrgbToLinear(u_profileColors[0]),h3SrgbToLinear(u_profileColors[1]));
  } else if (isArmor && u_tintStrength > 0.001) {
    float luma = dot(texCol, vec3(0.299, 0.587, 0.114));
    vec3 shadedArmor = u_armorColor * mix(0.42, 1.52, luma);
    albedo=h3SrgbToLinear(mix(texCol,shadedArmor,0.88*u_tintStrength));
  }
  vec3 lit = u_previewExposure>0.0 ? albedo*previewDiffuse(v_worldPos,N) : (v_flags & 2048)!=0
      ? shadeMetal(v_mat,albedo,specularMask,N,V)
      : h3EvalModelLighting(albedo,N,V,isVisor);
  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  if (u_previewExposure==0. && (isArmor || isVisor) && u_tintStrength > 0.001) lit += h3SrgbToLinear(u_armorColor) * fresnel * 0.24 * u_tintStrength;
  int plasma=(v_flags>>14)-1;
  if (plasma>=0) {
    if (u_plasma[plasma*7].w<=0.0) discard;
    vec3 emission=plasmaRadiance(plasma,v_uv);
    vec4 center=u_plasmaFade[plasma*2+1];
    if (center.w>0.) {
      // overlays_fx.calc_edge_fade_simple_ps and blend_fx.BLEND_ADDITIVE.
      // The emitter is solid. Only the field adds light, without fog in-scatter.
      vec4 edge=u_plasmaFade[plasma*2];
      // The Bubble Shield's negative exponent emphasizes grazing angles.
      // Bound the denominator at silhouettes so a tangent cannot emit NaNs.
      vec3 fade=mix(edge.rgb,center.rgb,pow(max(abs(dot(N,V)),0.0001),edge.w));
      // Limit only the bubble tint to the texture's color range. Unbounded
      // negative powers otherwise saturate the HDR bloom buffer at the rim.
      emission*=u_plasma[plasma*7].x<0.0 ? clamp(fade,0.0,1.0) : fade;
      emission=h3ApplyFog(emission,v_worldPos,u_camPos,u_envSunDir,0.);
      writeScene(vec4(h3FinalizeColor(emission,u_flare,u_envExposure,u_envWhitePoint),u_alpha*(u_plasma[plasma*7].x<0.0?1.0:${POWERUP_OPACITY})));
      return;
    }
    lit=((v_flags&8192)!=0?lit:vec3(0.0))+emission;
  } else if ((v_flags & 1024)!=0) {
    // self_illumination_fx: calc_self_illumination_simple_ps. The display
    // tags have black albedo. A zero sample must contribute no light.
    lit = texCol*texCol*v_emissive*specularMask;
  } else if (hasTex && u_hasModelAtlas == 1) {
    float luma = dot(texCol, vec3(0.299, 0.587, 0.114));
    lit += h3SrgbToLinear(v_emissive) * mix(0.12, 1.0, smoothstep(0.10, 0.65, luma));
  } else {
    lit += h3SrgbToLinear(v_emissive);
  }
  if (u_flashAmt > 0.001) lit += h3SrgbToLinear(u_flashColor) * (0.35 + 0.95 * fresnel) * u_flashAmt;
  float alpha = u_alpha;
  if (isTranslucent) alpha *= objAlphaFlag ? texAlpha : 0.38;
  writeScene(vec4(u_previewExposure>0.
    ? h3LinearToSrgb(clamp(lit*u_previewExposure,0.,1.))
    : h3FinalizeModel(lit,v_worldPos,u_camPos,u_flare),alpha));
}`;

// Compile the full armor material separately. ANGLE's D3D11 compiler can
// exhaust shader resources if the weapon and armor branches share a program.
const ARMOR_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 v_worldPos; in vec3 v_norm; in vec2 v_uv;
uniform vec3 u_camPos; uniform vec3 u_flashColor;
uniform float u_previewExposure; uniform float u_flashAmt; uniform float u_alpha;
uniform float u_flare;
${ENV_GLSL.model}
${MATERIAL_FS}
${PROFILE_FS}
${ARMOR_SURFACE_FS}
void main() {
  vec3 N=normalize(v_norm), V=normalize(u_camPos-v_worldPos);
  vec3 color=shadeArmorSurface(u_armorSurfaceId,v_worldPos,N,V,v_uv);
  float rim=pow(1.-max(dot(N,V),0.),3.);
  color+=h3SrgbToLinear(u_flashColor)*(.35+.95*rim)*u_flashAmt;
  float opacity=u_alpha;
  writeScene(vec4(u_previewExposure>0.
    ? h3LinearToSrgb(clamp(color*u_previewExposure,0.,1.))
    : h3FinalizeModel(color,v_worldPos,u_camPos,u_flare),opacity));
}`;

const VFX_VS = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec4 a_col;
uniform mat4 u_viewProj;
out vec4 v_col;
void main() { v_col = a_col; gl_Position = u_viewProj * vec4(a_pos, 1.0); }`;

const VFX_FS = `#version 300 es
precision highp float;
in vec4 v_col;
${SCENE_STORAGE}
void main() { writeScene(vec4(v_col.rgb,v_col.a)); }`;

const linToSrgb = (c) => Math.pow(Math.max(0, Math.min(1, c)), 1 / 2.2);

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    // Scene MSAA happens in the HDR framebuffer. The final fullscreen
    // composite and curved interface are already filtered, so avoid a
    // second multisample buffer at the display's backing resolution.
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, stencil: true, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 is required.");
    this.gl = gl;
    this.curvedHud = new CurvedHud(gl, linkProgram);
    this.postprocess = new Postprocess(gl,linkProgram,ENV_GLSL.display);
    this.activeCamo = new ActiveCamo(gl,linkProgram,MODEL_VS);

    this.skyProg = linkProgram(gl, SKY_VS, SKY_FS, [...ENV_UNIFORM_NAMES.sky, "u_sceneRange","u_invViewProj", "u_camPos"]);
    this.bspProg = linkProgram(gl, BSP_VS, BSP_FS, [...ENV_UNIFORM_NAMES.bsp,...WATER_UNIFORMS,...WATER_SCENE_UNIFORMS,...BAKED_UNIFORMS,...SURFACE_UNIFORMS, "u_sceneRange","u_atlas", "u_matBase", "u_viewProj", "u_camPos", "u_flare","u_terrain","u_terrainInfo"]);
    this.modelProg = linkProgram(gl, MODEL_VS, MODEL_FS, [...ENV_UNIFORM_NAMES.model, "u_sceneRange",
      "u_model", "u_normalMat", "u_lightBasis", "u_viewProj", "u_skinned", "u_bones", ...MATERIAL_UNIFORMS, ...PLASMA_UNIFORMS,
      "u_modelAtlas", "u_hasModelAtlas", "u_modelAtlasGrid", "u_modelTileSize",
      "u_rounds", "u_digitStart", "u_compassFrame", "u_compassStart",
      "u_previewExposure","u_previewLight","u_previewSh",
      "u_profileLayers", "u_profileColors", "u_emblem",
      "u_camPos", "u_armorColor", "u_tintStrength", "u_flashColor", "u_flashAmt", "u_alpha", "u_flare"
    ]);
    this.armorProg=linkProgram(gl,MODEL_VS,ARMOR_FS,[
      ...ENV_UNIFORM_NAMES.model,...MATERIAL_UNIFORMS,...ARMOR_SURFACE_UNIFORMS,
      "u_sceneRange","u_model","u_normalMat","u_lightBasis","u_viewProj","u_skinned","u_bones",
      "u_previewExposure","u_profileLayers","u_profileColors","u_emblem","u_camPos",
      "u_flashColor","u_flashAmt","u_alpha","u_flare"
    ]);
    this.vfxProg = linkProgram(gl, VFX_VS, VFX_FS, ["u_viewProj","u_sceneRange"]);

    this.skyVao = gl.createVertexArray();
    this.maxVfxVerts = 24000;
    this.vfxData = new Float32Array(this.maxVfxVerts * 7);
    this.vfxVertCount = 0;
    this.vfxVao = gl.createVertexArray();
    this.vfxVbo = gl.createBuffer();
    gl.bindVertexArray(this.vfxVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vfxVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vfxData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);

    this.bspOpaque = null;
    this.bspTrans = null;
    this.atlasTex = null;
    this.modelAtlasTex = null;
    this.modelAtlasGrid = [16, 11];
    this.modelTileSize = 256;
    this.spartanSkin = null;
    this.spartanAnims = null;
    this.fpArmsSkin = null;
    this.fpAnims = null;
    this.animator = null;
    this.fpAnimator = null;
    this.modelsManifest = null;
    this.sim = null;
    this.localNorth = 0.0;
    this.matBaseTex = null;
    this.models = [];
    this.modelNameToMesh = new Map();
    this.meshIdxToName = new Map();
    this.lifts = [];
    this.crates = [];
    this.guardianTris = 0;

    this.proj = createMat4();
    this.view = createMat4();
    this.viewProj = createMat4();
    this.invViewProj = createMat4();
    this.modelMat = createMat4();
    this.spartanMat = createMat4();
    this.armorParts=[];
    this.localColor=2;
    this.localSlot=0;
    this.normalMat = new Float32Array(9);
    this.fpView = createMat4();
    this.fpViewProj = createMat4();
    this.worldBasis = new Float32Array([1,0,0,0,1,0,0,0,1]);
    this.fpLightBasis = new Float32Array(9);
    this._identityMat = createMat4();
    this.lastWorldFovY = 0.75920335;
    this._lastRenderTimeSec = null;
    this._unitPoses = [];
    this.drawCalls = 0;
    this.totalTris = 0;
    this.fps = 60;
    this._fpsFrames = 0;
    this._fpsLast = performance.now();
    this.resize();
  }

  _atlas(modelsAtlasImg) {
    const gl = this.gl;
      const atlas = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, atlas);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, modelsAtlasImg);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return atlas;
  }

  init(modelsAtlasImg, spartanSkin, spartanAnims, fpArmsSkin, fpAnims) {
    if (modelsAtlasImg) this.modelAtlasTex=this._atlas(modelsAtlasImg);
    if (spartanSkin !== undefined) this.spartanSkin = spartanSkin || null;
    if (spartanAnims !== undefined) this.spartanAnims = spartanAnims || null;
    if (fpArmsSkin !== undefined) this.fpArmsSkin = fpArmsSkin || null;
    if (fpAnims !== undefined) this.fpAnims = fpAnims || null;
    if (this.spartanSkin && this.spartanAnims) {
      this.animator = new SpartanAnimator(this.spartanSkin, this.spartanAnims);
    }
    if (this.fpAnims && this.fpArmsSkin) {
      this.fpAnimator = new FpAnimator(this.fpAnims, this.fpArmsSkin, this.modelsManifest);
    }
  }

  resize(native=false) {
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = this.canvas.clientWidth, cssHeight = this.canvas.clientHeight;
    const displayWidth = Math.max(1, Math.round(cssWidth*dpr));
    const displayHeight = Math.max(1, Math.round(cssHeight*dpr));
    // Apply the scene scale exactly once, before allocating the swapchain.
    // The independent 2D overlay keeps the native reticle and text density.
    const [w,h] = sceneSize(displayWidth,displayHeight,dpr,native?"100":this.postprocess.renderScale);
    this.display = {cssWidth,cssHeight,displayWidth,displayHeight,dpr};
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.gl.viewport(0, 0, w, h);
    return { w, h, aspect: w / h };
  }

  uploadMap(h3r, meta, atlasBitmap, baked, sky, surfaces, reflections, bipedRadius) {
    const gl = this.gl;
    this.localNorth = meta?.local_north ?? 0.0;
    this.reflections?.dispose(gl);
    this.reflections = new ReflectionMaps(gl,reflections);
    this.bipedRadius = bipedRadius;
    this.surfaces?.dispose();
    this.surfaces = uploadSurfaces(gl,surfaces);
    this.skyLayers?.dispose();
    this.skyLayers = new SkyLayers(gl, sky, this.environment, linkProgram);
    this.hdrScene=null;
    const samples = createBakedSurfaceAccessor(baked);
    this.waterScene?.dispose();
    const waterDepths = indexWaterDepth(this.water, h3r, meta);
    const depths = [], waterIndices = [];
    this.bakedGpu?.dispose(gl);
    this.bakedGpu = uploadBaked(gl, baked);
    const mats = meta.materials;
    if(this.atlasTex)gl.deleteTexture(this.atlasTex);
    this.bspOpaque?.dispose();
    this.bspTrans?.dispose();
    this.atlasTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasBitmap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const matBaseData = new Uint8Array(mats.length * 4);
    for (let i = 0; i < mats.length; i++) {
      const m = mats[i], o = i * 4;
      matBaseData[o] = Math.round(linToSrgb(m.rgb[0]) * 255);
      matBaseData[o + 1] = Math.round(linToSrgb(m.rgb[1]) * 255);
      matBaseData[o + 2] = Math.round(linToSrgb(m.rgb[2]) * 255);
      matBaseData[o + 3] = m.water ? 92 : 255;
    }
    this.matBaseTex = this._makeDataTex(mats.length, 1, matBaseData);

    const opqVerts = [], opqIdx = [], trnVerts = [];
    const cutout = [], alpha = [], premultiplied = [], additive = [], multiply = [], doubleMultiply = [];
    const opqLight = [], trnLight = [];
    const appendMesh = (mesh, xf, entry) => {
      if (!mesh || mesh.tCount === 0) return;
      const depth = waterDepths?.get(meta.clusters[entry]);
      const opqMap = new Map();
      const trnMap = new Map();
      const getVert = (corner, isTrans, matIdx) => {
        const vi = mesh.indices[corner];
        const map = isTrans ? trnMap : opqMap;
        // A render vertex can be shared across a lightmap seam. Keep
        // per-corner UVs and per-instance probes separate in the GPU mesh.
        const key = (vi * 65536 + samples.cornerKey(entry, corner)) * mats.length + matIdx;
        const existing = map.get(key);
        if (existing !== undefined) return existing;
        const dst = isTrans ? trnVerts : opqVerts;
        const idx = dst.length / 9;
        map.set(key, idx);
        if (isTrans && waterDepths) depths.push(mats[matIdx].water ? depth[vi] : 0);
        const px = mesh.positions[vi * 3], py = mesh.positions[vi * 3 + 1], pz = mesh.positions[vi * 3 + 2];
        const nx = mesh.normals[vi * 3], ny = mesh.normals[vi * 3 + 1], nz = mesh.normals[vi * 3 + 2];
        if (xf) {
          const s = xf.scale, f = xf.fwd, l = xf.left, u = xf.up, p = xf.pos;
          dst.push(
            p[0] + s * (px * f[0] + py * l[0] + pz * u[0]),
            p[1] + s * (px * f[1] + py * l[1] + pz * u[1]),
            p[2] + s * (px * f[2] + py * l[2] + pz * u[2]),
            nx * f[0] + ny * l[0] + nz * u[0],
            nx * f[1] + ny * l[1] + nz * u[1],
            nx * f[2] + ny * l[2] + nz * u[2],
            mesh.uvs[vi * 2], mesh.uvs[vi * 2 + 1], matIdx
          );
        } else {
          dst.push(px, py, pz, nx, ny, nz, mesh.uvs[vi * 2], mesh.uvs[vi * 2 + 1], matIdx);
        }
        const n = idx * 9 + 3;
        samples.writeCornerAttribs(isTrans ? trnLight : opqLight, idx * 8, entry,
          corner, dst[n], dst[n + 1], dst[n + 2]);
        return idx;
      };
      let triOff = 0;
      for (const run of mesh.runs) {
        const m = mats[run.material];
        const skip = !m || m.name === "z_invis_lightquad";
        if (!skip) {
          const option = (run.material * surfaces.columns + 5) * 4;
          const blend = m.water ? 3 : Math.round(surfaces.params[option+1]);
          const isTrans = m.water || blend !== 0;
          const dstIdx = m.water ? waterIndices
            : blend === 1 ? additive
            : blend === 2 ? multiply
            : blend === 3 ? alpha
            : blend === 4 ? doubleMultiply
            : blend === 5 ? premultiplied
            : surfaces.params[option] ? cutout : opqIdx;
          for (let t = 0; t < run.triCount; t++) {
            const base = (triOff + t) * 3;
            const i0 = getVert(base, isTrans, run.material);
            const i1 = getVert(base + 1, isTrans, run.material);
            const i2 = getVert(base + 2, isTrans, run.material);
            dstIdx.push(i0, i1, i2);
          }
        }
        triOff += run.triCount;
      }
    };
    let entry = 0;
    for (const cIdx of meta.clusters) appendMesh(h3r.meshes[cIdx], null, entry++);
    for (const xf of h3r.transforms) appendMesh(h3r.meshes[xf.meshIdx], xf, entry++);

    const solid = opqIdx.concat(cutout), trnIdx = waterIndices.concat(alpha,premultiplied,additive,multiply,doubleMultiply);
    this.bspOpaque = this._uploadStaticBsp(new Float32Array(opqVerts), new Uint32Array(solid));
    this.bspTrans = this._uploadStaticBsp(new Float32Array(trnVerts), new Uint32Array(trnIdx));
    this.bspOpaque.parts = [opqIdx.length,cutout.length];
    this.bspTrans.parts = [alpha.length,premultiplied.length,additive.length,multiply.length,doubleMultiply.length];
    this.bspTrans.waterCount = waterIndices.length;
    this.waterScene = waterIndices.length ? new WaterScene(gl, this.bspTrans.vao, depths) : null;
    this.bakedGpu.attachVertexBuffer(gl, this.bspOpaque.vao, new Float32Array(opqLight));
    this.bakedGpu.attachVertexBuffer(gl, this.bspTrans.vao, new Float32Array(trnLight));
    this.guardianTris = (solid.length + trnIdx.length) / 3;
    this.lifts = meta.lifts || [];
    this.crates = meta.crates || [];
  }

  _makeDataTex(w, h, rgbaBytes) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgbaBytes);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  _uploadStaticBsp(verts, indices) {
    const gl = this.gl, vao = gl.createVertexArray(), vbo = gl.createBuffer(), ebo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 36, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 36, 32);
    gl.bindVertexArray(null);
    return { vao, count: indices.length, dispose(){
      gl.deleteVertexArray(vao); gl.deleteBuffer(vbo); gl.deleteBuffer(ebo);
    } };
  }

  uploadModels(h3m, manifest, modelsAtlasImg, spartanSkin, spartanAnims, fpArmsSkin, fpAnims, modelLighting, plasma, surfaces) {
    this.modelsManifest = manifest;
    this.armorSurfaces?.dispose(this.gl);
    this.armorSurfaces=uploadArmorSurfaces(this.gl,this.armorProg,surfaces);
    const gl=this.gl,{p,u}=this.armorProg;
    gl.useProgram(p);
    gl.uniform1i(u.u_glossy,15);
    gl.uniform1i(u.u_cubeNow,3);
    gl.uniform1i(u.u_cubeLast,4);
    this.changeColors=new Float32Array(9);
    this.response?.dispose();
    this.response=uploadMaterialTable(this.gl,this.modelProg,manifest,modelLighting,this.environment?.uniforms.sh);
    this.plasma?.dispose(this.gl);
    this.plasma=new PlasmaMaterials(this.gl,this.modelProg,plasma,manifest);
    if (modelsAtlasImg || spartanSkin || spartanAnims || fpArmsSkin || fpAnims) {
      this.init(modelsAtlasImg, spartanSkin, spartanAnims, fpArmsSkin, fpAnims);
    } else if (this.fpAnims && this.fpArmsSkin && !this.fpAnimator) {
      this.fpAnimator = new FpAnimator(this.fpAnims, this.fpArmsSkin, manifest);
    }
    this.modelAtlasGrid = [manifest.atlas_cols || 16, manifest.atlas_rows || 11];
    this.modelTileSize = manifest.tile_size || 256;
    this.modelNameToMesh.clear();
    this.meshIdxToName.clear();
    for (const [name, info] of Object.entries(manifest.models)) {
      this.modelNameToMesh.set(name, info.mesh);
      if (!this.meshIdxToName.has(info.mesh) || !name.endsWith("_equipment")) {
        this.meshIdxToName.set(info.mesh, name);
      }
    }
    this.worldMeshes=h3m.meshes.map((_,i)=>this.modelNameToMesh.get("world_"+this.meshIdxToName.get(i)) ?? i);
    this.models=this._uploadModelGroup(h3m,manifest,null);
  }

  uploadVehicles(h3m,manifest,bitmap,defs) {
    // Vehicle meshes are shared across all scenarios. Only the animated
    // rig instances and their handles belong to an individual match.
    if (this.vehicleOffset != null) {
      bitmap.close?.();
      this.rigs=new VehicleRigs(manifest,defs,this.vehicleOffset);
      return;
    }
    this.vehicleOffset=this.models.length;
    const atlas={texture:this._atlas(bitmap),cols:manifest.atlas_cols,rows:manifest.atlas_rows,tile:manifest.tile_size};
    this.rigs=new VehicleRigs(manifest,defs,this.vehicleOffset);
    this.models.push(...this._uploadModelGroup(h3m,manifest,atlas));
  }

  uploadObjects(pack,manifest,bitmap,meta) {
    const gl=this.gl;
    if(manifest.map!==meta.map || manifest.meshes.length!==pack.meshes.length)
      throw new Error("The object pack does not match the selected map");
    if(this.mapObjects) {
      gl.deleteTexture(this.mapObjects.texture);
      for(const m of this.models.splice(this.mapObjects.offset)) {
        if(!m)continue;
        gl.deleteVertexArray(m.vao);
        for(const b of [m.vbo,m.eboOpq,m.eboTrn,m.eboAdd])if(b)gl.deleteBuffer(b);
      }
    }
    const atlas={texture:this._atlas(bitmap),cols:manifest.atlas_cols,rows:manifest.atlas_rows,tile:manifest.tile_size};
    const offset=this.models.length;
    let count=0;
    const rows=manifest.placements.map(p=>{
      const damage=p.damage ? count++ : -1;
      if(p.mesh<0 || p.mesh>=manifest.meshes.length || (p.damage && meta.crates[damage]?.id!==p.id))
        throw new Error("Invalid object placement "+p.id);
      return {mesh:p.mesh+offset,mat:new Float32Array(p.matrix),damage};
    });
    if(count!==meta.crates.length)throw new Error("Mismatched damageable object count");
    this.models.push(...this._uploadModelGroup(pack,manifest,atlas));
    this.mapObjects={offset,texture:atlas.texture,rows};
    bitmap.close?.();
  }

  _uploadModelGroup(h3m,manifest,atlas) {
    const gl=this.gl, mats=manifest.materials;
    const spartanMeshIdx = manifest.models.mp_masterchief ? manifest.models.mp_masterchief.mesh : -1;
    const fpArmsMeshIdx = manifest.models.fp_arms ? manifest.models.fp_arms.mesh : -1;
    const bodySkin = this.spartanSkin;
    const armsSkin = this.fpArmsSkin;

    return h3m.meshes.map((mesh, meshIdx) => {
      if (!mesh || mesh.tCount === 0) return null;
      let skin = mesh.skin || null;
      if (meshIdx === spartanMeshIdx && bodySkin && bodySkin.vertexCount === mesh.vCount) {
        skin = bodySkin;
      } else if (meshIdx === fpArmsMeshIdx && armsSkin && armsSkin.vertexCount === mesh.vCount) {
        skin = armsSkin;
      }
      const model=atlas ? manifest.meshes[meshIdx] : manifest.models[this.meshIdxToName.get(meshIdx)];
      const parts = model?.joints;
      const isSkinnedMesh = !!skin || !!parts;
      const verts = [], skinVerts = [], opqIdx = [], trnIdx = [], addIdx = [];
      let doubleSidedTrn = false;
      let doubleSidedAdd = false;
      let doubleSidedOpq = false;
      let hasResponse=false;
      let hasCompass = false;
      const armorRuns=!atlas && meshIdx>=this.armorOffset ? this.armorSurfaces.sectionDraws(meshIdx-this.armorOffset) : null;
      const plasmaRows=[];
      let triOff = 0;
      for (const run of mesh.runs) {
        const m = mats[run.material];
        const isArmor = m && (atlas ? m.options?.[0]===3 : (m.name === "mp_masterchief" || m.name === "efp_mp_arms_metal"));
        const isVisor = m && m.name === "visor";
        const isNeedlerGlass = m && m.name === "needler_glass";
        const isAmmoDigit = m && (m.name === "tens" || m.name === "ones");
        const isCompass = !!(m && m.name === "compass");
        hasCompass ||= isCompass;
        const plasma=atlas?null:this.plasma.meta.materials[run.material];
        if (plasma && !plasmaRows.includes(plasma)) plasmaRows.push(plasma);
        const plasmaSlot=plasma ? plasmaRows.indexOf(plasma)+1 : 0;
        const hasTex = !!(m && m.has_texture);
        const isAdditiveObj = !!(atlas && m?.additive);
        const isCutoutObj = !!(atlas && m?.cutout);
        const isAlphaObj = !!(atlas && m?.has_alpha);
        const isTranslucent = isAdditiveObj ? true : plasma ? plasma.blend===3 : (m && m.alpha && m.emissive && !isArmor && (
          m.name.includes("energy_blade") || m.name.includes("physical") ||
          m.name.includes("mainglow") || m.name.includes("frontglow") || m.name.includes("jumppad") ||
          m.name.includes("minilift_plasma") || m.name.includes("orange_lift") || m.name.includes("cov_battery_illum")
        )) || isNeedlerGlass || (atlas && m?.glass);
        if (isTranslucent && m.name.includes("instantcover")) {
          doubleSidedTrn = true;
        }
        if (isAdditiveObj) doubleSidedAdd = true;
        if (isCutoutObj) doubleSidedOpq = true;
        let r = 0.5, g = 0.5, b = 0.5, er = 0, eg = 0, eb = 0;
        if (m) {
          r = linToSrgb(m.rgb[0]); g = linToSrgb(m.rgb[1]); b = linToSrgb(m.rgb[2]);
          if (m.albedo_color && m.rgb[0] + m.rgb[1] + m.rgb[2] < 0.15) {
            r = Math.max(r, m.albedo_color[0] / 255);
            g = Math.max(g, m.albedo_color[1] / 255);
            b = Math.max(b, m.albedo_color[2] / 255);
          }
          if (isNeedlerGlass) {
            r = 1.0; g = 0.25; b = 0.85;
            er = 0.25; eg = 0.04; eb = 0.22;
          }
          const isTrueEmissive = !!(m.emissive && !isArmor);
          if (isTrueEmissive) {
            const sc = m.color_sharp || m.self_illum_color;
            if (sc) { er = (sc[0] / 255) * 0.85; eg = (sc[1] / 255) * 0.85; eb = (sc[2] / 255) * 0.85; }
            else { er = r * 0.7; eg = g * 0.7; eb = b * 0.7; }
          }
        }
        const profileLayer=atlas ? 0 : m?.name === "mc_emblem" ? 64 :
          m?.name === "mp_personal_decals" ? 128 : m?.name === "efp_mp_arms_metal" ? 256 :
          m?.name === "mp_masterchief" ? 512 : 0;
        if (m?.self_illum_intensity) {
          [er,eg,eb]=m.self_illum_color.map(c=>(c/255)**2*m.self_illum_intensity);
        }
        const response=m?.cook_torrance ?? m?.two_lobe_phong;
        hasResponse ||= !!response;
        if (isAdditiveObj) {
          const tint = m.additive_tint || m.self_illum_color || m.color_sharp || m.albedo_color;
          const intensity = Math.max(0.25, Math.min(4.0, m.additive_intensity ?? 1.0));
          if (tint && (tint[0] + tint[1] + tint[2]) > 0) {
            er = ((tint[0] / 255) ** 2.2) * intensity;
            eg = ((tint[1] / 255) ** 2.2) * intensity;
            eb = ((tint[2] / 255) ** 2.2) * intensity;
          } else {
            er = intensity; eg = intensity; eb = intensity;
          }
          if (m.edge_fade > 0) {
            r = -1.0; g = -m.edge_fade; b = 0.0;
          }
        }
        const screen=m?.self_illum_intensity && m.options[7]===1;
        const flags = (plasmaSlot<<14) | (plasma?.albedo || (screen && m.options[6]===8) ? 8192 : 0) |
          ((response && m.options[3]===1) || isCutoutObj || isAlphaObj ? 4096 : 0) | (response ? 2048 : 0) |
          (m?.self_illum_intensity || isAdditiveObj ? 1024 : 0) | profileLayer | (isArmor ? 1 : 0) | (isVisor ? 2 : 0) | (isTranslucent ? 4 : 0) |
          (hasTex ? 8 : 0) | (isCompass ? 48 : isAmmoDigit ? (m.name === "tens" ? 16 : 32) : 0);
        const dstIdx = armorRuns ? opqIdx : isAdditiveObj || screen || plasma?.blend===1 ? addIdx : isTranslucent ? trnIdx : opqIdx;
        const runMap = new Int32Array(mesh.vCount).fill(-1);
        for (let t = 0; t < run.triCount; t++) {
          const base = (triOff + t) * 3;
          for (let k = 0; k < 3; k++) {
            const vi = mesh.indices[base + k];
            let dstV = runMap[vi];
            if (dstV < 0) {
              dstV = verts.length / 16;
              runMap[vi] = dstV;
              const u = mesh.uvs ? mesh.uvs[vi * 2] : 0;
              const v = mesh.uvs ? mesh.uvs[vi * 2 + 1] : 0;
              const nx = mesh.normals[vi * 3], ny = mesh.normals[vi * 3 + 1], nz = mesh.normals[vi * 3 + 2];
              const lift = isAmmoDigit ? 0.0015 : 0.0;
              verts.push(
                mesh.positions[vi * 3] + nx * lift,
                mesh.positions[vi * 3 + 1] + ny * lift,
                mesh.positions[vi * 3 + 2] + nz * lift,
                nx, ny, nz,
                r, g, b, er, eg, eb, flags, u, v, run.material
              );
              if (parts) {
                skinVerts.push(parts[vi], 0, 0, 0, 1, 0, 0, 0);
              } else if (skin) {
                const so = vi * 4;
                skinVerts.push(
                  skin.joints[so], skin.joints[so + 1], skin.joints[so + 2], skin.joints[so + 3],
                  skin.weights[so], skin.weights[so + 1], skin.weights[so + 2], skin.weights[so + 3]
                );
              }
            }
            dstIdx.push(dstV);
          }
        }
        triOff += run.triCount;
      }

      const vao = gl.createVertexArray(), vbo = gl.createBuffer();
      const eboOpq = opqIdx.length ? gl.createBuffer() : null;
      const eboTrn = trnIdx.length ? gl.createBuffer() : null;
      const eboAdd = addIdx.length ? gl.createBuffer() : null;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 64, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 64, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 64, 24);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 3, gl.FLOAT, false, 64, 36);
      gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 64, 48);
      gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 2, gl.FLOAT, false, 64, 52);
      gl.enableVertexAttribArray(6); gl.vertexAttribPointer(6, 1, gl.FLOAT, false, 64, 60);
      if (isSkinnedMesh) {
        const skinVbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, skinVbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(skinVerts), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(7); gl.vertexAttribPointer(7, 4, gl.FLOAT, false, 32, 0);
        gl.enableVertexAttribArray(8); gl.vertexAttribPointer(8, 4, gl.FLOAT, false, 32, 16);
      } else {
        gl.disableVertexAttribArray(7);
        gl.disableVertexAttribArray(8);
      }
      if (eboOpq) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, eboOpq); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(opqIdx), gl.STATIC_DRAW); }
      if (eboTrn) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, eboTrn); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(trnIdx), gl.STATIC_DRAW); }
      if (eboAdd) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, eboAdd); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(addIdx), gl.STATIC_DRAW); }
      gl.bindVertexArray(null);
      const triggers = (model?.primary_trigger || []).map(([node,x,y,z]) => {
        if (!model.inverse_bind) return [x,y,z];
        const mat = new Float32Array(16);
        this._invertMat4(mat, model.inverse_bind.slice(node*16, node*16+16));
        return [0,1,2].map(i => mat[i]*x + mat[i+4]*y + mat[i+8]*z + mat[i+12]);
      });
      if (armorRuns && armorRuns.reduce((n,d)=>n+d.indexCount,0)!==opqIdx.length)
        throw new Error("Armor section triangle count mismatch");
      return { atlas, vbo, triggers, hasResponse, hasCompass, plasmaRows, armorRuns, vao, eboOpq, opqCount: opqIdx.length,
        eboTrn, trnCount: trnIdx.length, eboAdd, addCount:addIdx.length,
        min: mesh.min, max: mesh.max, doubleSidedTrn, doubleSidedAdd, doubleSidedOpq, skinned: isSkinnedMesh };
    });
  }

  uploadProfile(info,atlas) {
    this.profileInfo=info;
    this.palette=palette(info);
    this.styles=[prepareStyle(this.palette,readStyle(info))];
    this.styleTexture=this._atlas(atlas);
  }
  color(index) {return this.palette?.[index]??ARMOR_COLORS[index%ARMOR_COLORS.length];}

  _drawArmor(unit,mat,vp,eye,options) {
    options.unit=unit;
    const selected=this.armorParts[unit];
    if (!selected) return this._drawModel(this.modelNameToMesh.get("mp_masterchief"),mat,vp,eye,options);
    if (options.pass==="translucent") return;
    if(options.camo>0){
      this.activeCamo.capture(this);
      if(options.camo<1)this._drawArmor(unit,mat,vp,eye,{...options,camo:0});
      for(const piece of selected){
        const mesh=this.models[this.armorOffset+piece];
        if(mesh)this.activeCamo.draw(this,mesh,mat,vp,eye,options);
      }
      return;
    }
    const gl=this.gl,p=this.armorProg,style=this.styles[unit]??this.styles[0];
    gl.useProgram(p.p);
    const c=this.changeColors;
    for (let i=0;i<3;i++) c.set(this.profileInfo.colors[style.colors[i]].linear,i*3);
    const primary=this.palette.indexOf(options.armor);
    if (primary>=0) c.set(this.profileInfo.colors[primary].linear);
    const preview=options.preview;
    this.armorSurfaces.bind(gl,p.u,{changeColors:c,lights:preview?.lights??null,
      sh:preview?.probe??this.environment.uniforms.sh,bindDefaultCube:!!preview});
    const u=p.u;
    if (!preview) this.reflections.bind(gl,u,false,mat);
    bindStyle(gl,u,this.styleTexture,style);
    gl.uniformMatrix3fv(u.u_lightBasis,false,this.worldBasis);
    gl.uniform1i(u.u_skinned,options.bones?1:0);
    if(options.bones) gl.uniformMatrix4fv(u.u_bones,false,options.bones);
    gl.uniformMatrix4fv(u.u_model,false,mat);
    this._setNormalMat3(this.normalMat,mat);
    gl.uniformMatrix3fv(u.u_normalMat,false,this.normalMat);
    gl.uniformMatrix4fv(u.u_viewProj,false,vp);
    gl.uniform3fv(u.u_camPos,eye);
    gl.uniform3fv(u.u_flashColor,options.flashColor??[1,.78,.25]);
    gl.uniform1f(u.u_flashAmt,options.flashAmt??0);
    gl.uniform1f(u.u_alpha,options.alpha??1);
    gl.uniform1f(u.u_flare,options.flare??0);
    gl.uniform1f(u.u_previewExposure,preview?this.previewExposure:0);
    for (const piece of selected) {
      const m=this.models[this.armorOffset+piece];
      if (!m) continue;
      gl.bindVertexArray(m.vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,m.eboOpq);
      // Preserve material boundaries even where the compact atlas merged visors.
      for (const d of m.armorRuns) {
        if (d.isAdditive) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA,gl.ONE);
          gl.depthMask(false);
        }
        gl.uniform1i(u.u_armorSurfaceId,d.surfaceId);
        gl.drawElements(gl.TRIANGLES,d.indexCount,gl.UNSIGNED_INT,d.indexOffset*4);
        this.drawCalls++;
        if (d.isAdditive) {
          gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.BLEND); gl.depthMask(true);
        }
      }
      this.totalTris+=m.opqCount/3;
    }
  }

  setPreview(preview) {
    const gl=this.gl, program=this.modelProg;
    const {lights,probe,exposure}=previewLights(preview.wasm,preview.meta);
    this.previewExposure=exposure;
    this.previewLight={lights,probe};
    gl.useProgram(program.p);
    gl.uniform4fv(program.u.u_previewLight,lights);
    gl.uniform3fv(program.u.u_previewSh,probe);
    gl.useProgram(null);
  }

  previewArmor(rect,pose) {
    if (rect.width<=0 || rect.height<=0) return;
    const gl=this.gl,{w,h}=this.resize(true);
    this.setSceneTarget(false);
    const sx=w/this.canvas.clientWidth, sy=h/this.canvas.clientHeight;
    gl.clearColor(...pose.backdrop.gradient_srgb.mid,1);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.viewport(Math.round(rect.x*sx),Math.round(h-rect.bottom*sy),Math.round(rect.width*sx),Math.round(rect.height*sy));
    const eye=pose.cameraPosition;
    lookAtZUp(this.view,...eye,...pose.cameraTarget);
    perspective(this.proj,pose.effectiveFovY,rect.width/rect.height,pose.nearClip,FAR_CLIP);
    mul(this.viewProj,this.proj,this.view);
    gl.useProgram(this.modelProg.p);
    gl.uniform1f(this.modelProg.u.u_previewExposure,this.previewExposure);
    this._drawArmor(0,pose.objectMat,this.viewProj,eye,{
      armor:this.color(this.localColor),tintStrength:1,bones:pose.boneMatrices,preview:this.previewLight,
    });
    gl.useProgram(this.modelProg.p);
    mul(this.modelMat,pose.objectMat,pose.rWeaponMat);
    this._drawModel(this.modelNameToMesh.get(pose.weaponModelKey),this.modelMat,this.viewProj,eye,{});
    gl.uniform1f(this.modelProg.u.u_previewExposure,0);
    gl.viewport(0,0,w,h);
  }

  _setNormalMat3(out, m) {
    const m00 = m[0], m01 = m[1], m02 = m[2];
    const m10 = m[4], m11 = m[5], m12 = m[6];
    const m20 = m[8], m21 = m[9], m22 = m[10];
    const c0x = m11 * m22 - m12 * m21;
    const c0y = m12 * m20 - m10 * m22;
    const c0z = m10 * m21 - m11 * m20;
    const det = m00 * c0x + m01 * c0y + m02 * c0z;
    if (Math.abs(det) < 1e-12) {
      out[0] = m00; out[1] = m01; out[2] = m02;
      out[3] = m10; out[4] = m11; out[5] = m12;
      out[6] = m20; out[7] = m21; out[8] = m22;
      return out;
    }
    const invDet = 1.0 / det;
    out[0] = c0x * invDet;
    out[1] = c0y * invDet;
    out[2] = c0z * invDet;
    out[3] = (m21 * m02 - m22 * m01) * invDet;
    out[4] = (m22 * m00 - m20 * m02) * invDet;
    out[5] = (m20 * m01 - m21 * m00) * invDet;
    out[6] = (m01 * m12 - m02 * m11) * invDet;
    out[7] = (m02 * m10 - m00 * m12) * invDet;
    out[8] = (m00 * m11 - m01 * m10) * invDet;
    return out;
  }

  _drawModel(meshIdx, mat, viewProj, camPos, opts = {}) {
    const m = this.models[meshIdx];
    if (!m) return;
    const pass = opts.pass || "all";
    const drawOpq = m.opqCount > 0 && (pass === "all" || pass === "opaque");
    const drawTrn = m.trnCount > 0 && (pass === "all" || pass === "translucent");
    const drawAdd = m.addCount > 0 && (pass === "all" || pass === "translucent");
    if (!drawOpq && !drawTrn && !drawAdd) return;
    if (opts.camo>0) {
      this.activeCamo.capture(this);
      if(opts.camo<1)this._drawModel(meshIdx,mat,viewProj,camPos,{...opts,camo:0});
      this.activeCamo.draw(this,m,mat,viewProj,camPos,opts);
      return;
    }

    const gl = this.gl, u = this.modelProg.u;
    gl.useProgram(this.modelProg.p);
    gl.bindVertexArray(m.vao);
    const fp=viewProj===this.fpViewProj;
    gl.uniformMatrix3fv(u.u_lightBasis,false,fp?this.fpLightBasis:this.worldBasis);
    if (m.hasResponse && !m.armorRuns && !opts.preview) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D,this.response.texture);
      this.reflections?.bind(gl,u,fp,mat);
    }
    if (m.plasmaRows.length) this.plasma.bind(gl,u,m.plasmaRows,this.effectTime??0,opts.active,opts.health,opts.remaining);
    const useSkin = !!(m.skinned && opts.bones);
    gl.uniform1i(u.u_rounds, opts.rounds ?? -1);
    gl.uniform1i(u.u_digitStart, this.modelsManifest.digit_start);
    const compassStart = this.modelsManifest?.compass_start ?? -1;
    let compassFrame = opts.compassFrame ?? -1;
    if (compassFrame < 0 && m.hasCompass && compassStart >= 0 && this.modelsManifest?.compass && typeof this.sim?.sim_compass === "function") {
      const forward = modelWorldForward(mat, useSkin ? opts.bones : null, fp ? this.fpLightBasis : this.worldBasis);
      compassFrame = computeCompassFrame(this.sim, this.localNorth, forward, this.modelsManifest.compass).frame;
    }
    gl.uniform1i(u.u_compassFrame, compassFrame);
    gl.uniform1i(u.u_compassStart, compassStart);
    gl.uniform1i(u.u_skinned, useSkin ? 1 : 0);
    if (useSkin) {
      gl.uniformMatrix4fv(u.u_bones, false, opts.bones);
    } else {
      gl.vertexAttrib4f(7, 0, 0, 0, 0);
      gl.vertexAttrib4f(8, 1, 0, 0, 0);
    }
    if (this.modelAtlasTex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, m.atlas?.texture ?? this.modelAtlasTex);
      gl.uniform1i(u.u_modelAtlas, 0);
      gl.uniform1i(u.u_hasModelAtlas, 1);
      gl.uniform2f(u.u_modelAtlasGrid, m.atlas?.cols ?? this.modelAtlasGrid[0], m.atlas?.rows ?? this.modelAtlasGrid[1]);
      gl.uniform1f(u.u_modelTileSize, m.atlas?.tile ?? this.modelTileSize);
    } else {
      gl.uniform1i(u.u_hasModelAtlas, 0);
    }
    gl.uniformMatrix4fv(u.u_model, false, mat);
    this._setNormalMat3(this.normalMat, mat);
    gl.uniformMatrix3fv(u.u_normalMat, false, this.normalMat);
    gl.uniformMatrix4fv(u.u_viewProj, false, viewProj);
    gl.uniform3fv(u.u_camPos, camPos);
    const armor = opts.armor || [0.24, 0.38, 0.24];
    if (opts.tintStrength && this.styleTexture && !m.atlas)
      bindStyle(gl,u,this.styleTexture,this.styles[opts.unit??0]??this.styles[0]);
    gl.uniform3f(u.u_armorColor, armor[0], armor[1], armor[2]);
    gl.uniform1f(u.u_tintStrength, opts.tintStrength ?? 0.0);
    const fc = opts.flashColor || [1.0, 0.78, 0.25];
    gl.uniform3f(u.u_flashColor, fc[0], fc[1], fc[2]);
    gl.uniform1f(u.u_flashAmt, opts.flashAmt || 0);
    const alpha = opts.alpha ?? 1.0;
    gl.uniform1f(u.u_alpha, alpha);
    gl.uniform1f(u.u_flare, opts.flare || 0);

    const mirrored = !!opts.mirrored;
    if (mirrored) gl.frontFace(gl.CW);

    if (drawOpq) {
      const blendOpaque = alpha < 0.99;
      if (blendOpaque) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
      }
      if (m.doubleSidedOpq) gl.disable(gl.CULL_FACE);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.eboOpq);
      gl.drawElements(gl.TRIANGLES,m.opqCount,gl.UNSIGNED_INT,0);
      this.drawCalls++;
      this.totalTris += m.opqCount / 3;
      if (m.doubleSidedOpq) gl.enable(gl.CULL_FACE);
      if (blendOpaque) {
        gl.depthMask(true);
        gl.disable(gl.BLEND);
      }
    }
    if (drawAdd) {
      // shader.render_method_definition, blend_mode = additive. The plate,
      // compass and digits overlap, and none of the three owns depth.
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA,gl.ONE);
      gl.depthMask(false);
      if (m.doubleSidedAdd) gl.disable(gl.CULL_FACE);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,m.eboAdd);
      gl.drawElements(gl.TRIANGLES,m.addCount,gl.UNSIGNED_INT,0);
      this.drawCalls++; this.totalTris+=m.addCount/3;
      if (m.doubleSidedAdd) gl.enable(gl.CULL_FACE);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    if (drawTrn) {
      const noCull = !!(m.doubleSidedTrn || opts.doubleSided);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      if (noCull) gl.disable(gl.CULL_FACE);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.eboTrn);
      gl.drawElements(gl.TRIANGLES, m.trnCount, gl.UNSIGNED_INT, 0);
      this.drawCalls++; this.totalTris += m.trnCount / 3;
      if (noCull) gl.enable(gl.CULL_FACE);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    if (mirrored) gl.frontFace(gl.CCW);
  }

  _pushTri(x0, y0, z0, x1, y1, z1, x2, y2, z2, r, g, b, a) {
    if (this.vfxVertCount + 3 > this.maxVfxVerts) return;
    let o = this.vfxVertCount * 7;
    const d = this.vfxData;
    d[o++] = x0; d[o++] = y0; d[o++] = z0; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    d[o++] = x1; d[o++] = y1; d[o++] = z1; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    d[o++] = x2; d[o++] = y2; d[o++] = z2; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    this.vfxVertCount += 3;
  }

  _pushBeam(ax, ay, az, bx, by, bz, radius, r, g, b, a) {
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return;
    dx /= len; dy /= len; dz /= len;
    let px = Math.abs(dz) < 0.9 ? -dy : 0, py = Math.abs(dz) < 0.9 ? dx : -dz, pz = Math.abs(dz) < 0.9 ? 0 : dy;
    const pl = Math.hypot(px, py, pz) || 1;
    px = (px / pl) * radius; py = (py / pl) * radius; pz = (pz / pl) * radius;
    const qx = dy * pz - dz * py, qy = dz * px - dx * pz, qz = dx * py - dy * px;
    this._pushTri(ax - px, ay - py, az - pz, ax + px, ay + py, az + pz, bx + px, by + py, bz + pz, r, g, b, a);
    this._pushTri(ax - px, ay - py, az - pz, bx + px, by + py, bz + pz, bx - px, by - py, bz - pz, r, g, b, a);
    this._pushTri(ax - qx, ay - qy, az - qz, ax + qx, ay + qy, az + qz, bx + qx, by + qy, bz + qz, r, g, b, a);
    this._pushTri(ax - qx, ay - qy, az - qz, bx + qx, by + qy, bz + qz, bx - qx, by - qy, bz - qz, r, g, b, a);
  }

  _pushSphere(cx, cy, cz, rad, r, g, b, a, rings = 6, segs = 10) {
    for (let i = 0; i < rings; i++) {
      const p0 = (i / rings - 0.5) * Math.PI, p1 = ((i + 1) / rings - 0.5) * Math.PI;
      const cp0 = Math.cos(p0) * rad, sp0 = Math.sin(p0) * rad, cp1 = Math.cos(p1) * rad, sp1 = Math.sin(p1) * rad;
      for (let j = 0; j < segs; j++) {
        const t0 = (j / segs) * Math.PI * 2, t1 = ((j + 1) / segs) * Math.PI * 2;
        const x00 = cx + Math.cos(t0) * cp0, y00 = cy + Math.sin(t0) * cp0, z00 = cz + sp0;
        const x10 = cx + Math.cos(t1) * cp0, y10 = cy + Math.sin(t1) * cp0, z10 = cz + sp0;
        const x01 = cx + Math.cos(t0) * cp1, y01 = cy + Math.sin(t0) * cp1, z01 = cz + sp1;
        const x11 = cx + Math.cos(t1) * cp1, y11 = cy + Math.sin(t1) * cp1, z11 = cz + sp1;
        this._pushTri(x00, y00, z00, x10, y10, z10, x11, y11, z11, r, g, b, a);
        this._pushTri(x00, y00, z00, x11, y11, z11, x01, y01, z01, r, g, b, a);
      }
    }
  }

  _pushRing(cx, cy, cz, rad, thickness, r, g, b, a, segs = 20) {
    const r0 = Math.max(0.01, rad - thickness * 0.5), r1 = rad + thickness * 0.5;
    for (let j = 0; j < segs; j++) {
      const t0 = (j / segs) * Math.PI * 2, t1 = ((j + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
      this._pushTri(cx + c0 * r0, cy + s0 * r0, cz, cx + c1 * r0, cy + s1 * r0, cz, cx + c1 * r1, cy + s1 * r1, cz, r, g, b, a);
      this._pushTri(cx + c0 * r0, cy + s0 * r0, cz, cx + c1 * r1, cy + s1 * r1, cz, cx + c0 * r1, cy + s0 * r1, cz, r, g, b, a);
    }
  }

  _invertMat4(out, m) {
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3], a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11], a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
    const b00 = a00*a11-a01*a10, b01 = a00*a12-a02*a10, b02 = a00*a13-a03*a10, b03 = a01*a12-a02*a11;
    const b04 = a01*a13-a03*a11, b05 = a02*a13-a03*a12, b06 = a20*a31-a21*a30, b07 = a20*a32-a22*a30;
    const b08 = a20*a33-a23*a30, b09 = a21*a32-a22*a31, b10 = a21*a33-a23*a31, b11 = a22*a33-a23*a32;
    let det = b00*b11 - b01*b10 + b02*b09 + b03*b08 - b04*b07 + b05*b06;
    if (!det) return out;
    det = 1.0 / det;
    out[0]=(a11*b11-a12*b10+a13*b09)*det; out[1]=(a02*b10-a01*b11-a03*b09)*det;
    out[2]=(a31*b05-a32*b04+a33*b03)*det; out[3]=(a22*b04-a21*b05-a23*b03)*det;
    out[4]=(a12*b08-a10*b11-a13*b07)*det; out[5]=(a00*b11-a02*b08+a03*b07)*det;
    out[6]=(a32*b02-a30*b05-a33*b01)*det; out[7]=(a20*b05-a22*b02+a23*b01)*det;
    out[8]=(a10*b10-a11*b08+a13*b06)*det; out[9]=(a01*b08-a00*b10-a03*b06)*det;
    out[10]=(a30*b04-a31*b02+a33*b00)*det; out[11]=(a21*b02-a20*b04-a23*b00)*det;
    out[12]=(a11*b07-a10*b09-a12*b06)*det; out[13]=(a00*b09-a01*b07+a02*b06)*det;
    out[14]=(a31*b01-a30*b03-a32*b00)*det; out[15]=(a20*b03-a21*b01+a22*b00)*det;
    return out;
  }

  renderFrame(memBuffer, renderPtr, timeSec, playerState = null, stats = null, hud = null) {
    this.worldTime=timeSec;
    this.activeCamo.beginFrame();
    const gl = this.gl;
    const { aspect } = this.resize();
    this.drawCalls = 0; this.totalTris = 0;
    this._fpsFrames++;
    const now = performance.now();
    if (now - this._fpsLast >= 500) {
      this.fps = Math.round((this._fpsFrames * 1000) / (now - this._fpsLast));
      this._fpsFrames = 0; this._fpsLast = now;
    }

    const hdr=renderPtr == null ? null : new Uint32Array(memBuffer,renderPtr,FRAME_HEADER);
    const valid=hdr?.[0]===0x46523348;
    this.setSceneTarget(valid && this.postprocess.begin());
    if (this.hdrScene) {
      this.postprocess.clear(...this.environment.clearColor);
      gl.clear(gl.DEPTH_BUFFER_BIT);
    } else {
      gl.clearColor(...this.environment.clearColor);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);

    if (!valid) return;
    const f = new Float32Array(memBuffer, renderPtr, hdr[13]);

    const camOff = hdr[2], unitCount = hdr[3], unitsOff = hdr[4], pickupCount = hdr[5], pickupsOff = hdr[6];
    const projCount = hdr[7], projsOff = hdr[8], equipCount = hdr[9], equipsOff = hdr[10], vfxCount = hdr[11], vfxOff = hdr[12];
    const ex = f[camOff], ey = f[camOff + 1], ez = f[camOff + 2], yaw = f[camOff + 3], pitch = f[camOff + 4];
    const zoomLevel = f[camOff + 6], thirdPerson = f[camOff + 7] > 0.5;
    const recoilKick = f[camOff + 8], screenShake = f[camOff + 9], flareAlpha = f[camOff + 10];
    const crouchFrac = f[camOff + 13], bobPhase = f[camOff + 14], bobAmp = f[camOff + 15];
    const fpWeaponMesh = Math.round(f[camOff + 16]), fpDualMesh = Math.round(f[camOff + 17]);
    const fpReloadFrac = f[camOff + 18], fpMeleeFrac = f[camOff + 19];

    const shakeX = screenShake > 0 ? Math.sin(timeSec * 57) * screenShake * 0.015 : 0;
    const shakeZ = screenShake > 0 ? Math.cos(timeSec * 71) * screenShake * 0.015 : 0;
    const worldFovY = f[camOff + 30], fpFovY = f[camOff + 31], viewOffset = f[camOff + 32];
    const camPos = [ex + shakeX, ey, ez + shakeZ];
    this.reflections.begin(camPos,timeSec,this.bipedRadius);
    this.effectTime=timeSec;
    const poweredItems=playerState?.powered_items??-1;
    // The marker query follows the input direction, independent of the
    // view offset. Recoil motion is applied by the authored animation.
    this.sight?.begin(unitCount, camPos, yaw, pitch);
    this.lastWorldFovY = worldFovY;
    perspective(this.proj, worldFovY, aspect, NEAR_CLIP, FAR_CLIP);
    observerView(this.view, ...camPos, yaw, pitch + viewOffset);
    // The first-person pass later reuses the projection matrix.
    this.navCamera = {view:this.view, eye:camPos, near:NEAR_CLIP, sx:this.proj[0], sy:this.proj[5]};
    mul(this.viewProj, this.proj, this.view);
    this._invertMat4(this.invViewProj, this.viewProj);

    gl.depthMask(false); gl.disable(gl.CULL_FACE);
    gl.useProgram(this.skyProg.p); gl.bindVertexArray(this.skyVao);
    gl.uniformMatrix4fv(this.skyProg.u.u_invViewProj, false, this.invViewProj);
    gl.uniform3fv(this.skyProg.u.u_camPos, camPos);
    gl.drawArrays(gl.TRIANGLES, 0, 3); this.drawCalls++;
    this.drawCalls += this.skyLayers.draw(this.view, worldFovY, aspect, camPos, timeSec);
    this.totalTris += this.skyLayers.triangles;
    gl.enable(gl.CULL_FACE); gl.depthMask(true);

    if (this.bspOpaque && this.bspOpaque.count > 0) this._drawBspPass(this.bspOpaque, camPos, flareAlpha, false);
    // observer.cpp field_of_view_scale multiplies particle LOD distance.
    const fovScale=2*Math.atan(Math.tan(worldFovY/2)*aspect)/1.22173047;
    const equipment = equipCount ? {frame:f, offset:equipsOff, count:equipCount,fovScale,glowOpacity:POWERUP_OPACITY} : null;
    const surfacePass = this.surfaceHits && (this.surfaceHits.count || equipment)
      ? {viewProj:this.viewProj,camPos,timeSec,sceneRange:this.sceneRange,equipment,environment:this.environment,
         post:this.hdrScene ? this.postprocess : null,
         depthProjection:[this.proj[10],this.proj[14]], fovY:worldFovY} : null;
    if (surfacePass) {
      const marks = this.surfaceHits.decals.draw(surfacePass);
      this.drawCalls += marks.drawCalls;
      this.totalTris += marks.tris;
    }

    const chiefMesh = this.modelNameToMesh.get("mp_masterchief");
    const fpArmsMesh = this.modelNameToMesh.get("fp_arms");
    const dt = this._lastRenderTimeSec != null
      ? Math.min(0.05, Math.max(0, timeSec - this._lastRenderTimeSec))
      : 1 / 60;
    this._lastRenderTimeSec = timeSec;
    this.rigs?.update(hdr,f,this.vehicles);

    if (this.animator) {
      if (this._unitPoses.length < unitCount) this._unitPoses.length = unitCount;
      for (let i = 0; i < unitCount; i++) {
        const o = unitsOff + i * UNIT_STRIDE;
        const wMesh = Math.round(f[o + 9]);
        const dMesh = Math.round(f[o + 10]);
        const previous=this._unitPoses[i];
        if(wMesh<0 && f[o+8]>0 && this.rigs){
          const name=this.meshIdxToName.get(f[o+28]);
          let rider=null;
          for(let j=0;j<hdr[22];j++){
            const p=hdr[23]+10*j;
            if(f[p]===i) {
              rider=this.rigs.transit(this.boardPoses,previous,-wMesh,-1-dMesh,f,o,name,p);
              if (rider) this.seatRoot.applyTransitRow(f.subarray(p,p+10),rider,{prevUnitPose:previous,simTick:hdr[14]});
              break;
            }
          }
          if(rider) {
            const state=rider.action;
            rider.ik=this.seatIk.applyToPose(rider,this.rigs.active.get(-wMesh),{
              state,entering:state.startsWith("enter"),stateClip:rider.clipName,
              weaponName:rider.passenger?name:null,updateSeatMat:false,
            });
          } else {
            rider=this.rigs.occupant(this.seatPoses,previous,-wMesh,-1-dMesh,timeSec,f,o,name);
            if (rider) {
              this.seatRoot.presentPose(i,rider,previous,hdr[14],true);
              rider.ik=this.seatIk.applyToPose(rider,this.rigs.active.get(-wMesh),{
                weaponName:rider.passenger?name:null,updateSeatMat:false,
              });
            }
          }
          if(rider){this._unitPoses[i]=rider;continue;}
        }
        this._unitPoses[i] = this.animator.evaluateUnit(i,
          unitAnimationState(f,o,this.meshIdxToName, f[o+16] ? playerState?.dual_reload_progress : 0),dt);
        if(f[o+8]>0) this.seatRoot?.presentPose(i,this._unitPoses[i],previous,hdr[14],false);
        else this.seatRoot?.resetUnit(i);
      }
    }

    const crouchRatio = 1.0 - 0.5 / 0.725;
    this.muzzles = [];
    this.rigs?.writeMuzzles(this.muzzles);
    const setTrigger = (slot, mesh, sequence) => {
      const markers = this.models[mesh]?.triggers;
      if (!markers?.length) return;
      const [x,y,z] = markers[Math.max(0, sequence - 1) % markers.length];
      const m = this.modelMat;
      this.muzzles[slot] = [0,1,2].map(i => m[i]*x + m[i+4]*y + m[i+8]*z + m[i+12]);
    };
    const objectives=hud?.objectives?.state;
    const cloth=(objectives?.engine===1 || objectives?.engine===8) ? this.flagCloth : null;
    cloth?.begin(objectives);
    const drawUnitsPass = (translucentPass) => {
      if (chiefMesh!==undefined && !translucentPass && this.remains?.size) {
        identity(this.spartanMat);
        for(const chain of this.remains) {
          this._drawArmor(chain.unit,this.spartanMat,this.viewProj,camPos,{
            armor:this.color(chain.team<0 ? (this.profileColors?.[chain.unit] ?? (chain.unit===this.localSlot?this.localColor:chain.color)) : chain.color),tintStrength:1,
            bones:chain.boneMatrices,pass:"opaque"
          });
        }
      }
      for (let i = 0; i < unitCount; i++) {
        const o = unitsOff + i * UNIT_STRIDE;
        const alive = f[o + 8] > 0.5;
        if (f[o + 16] > 0.5 && !thirdPerson) continue;
        const camoAlpha = f[o + 13];
        const isCamo = camoAlpha > 0;
        if (!translucentPass && isCamo) continue;
        if (!alive && !this.animator) continue;

        const ux = f[o], uy = f[o + 1], uz = f[o + 2], uyaw = f[o + 3], upitch = f[o + 4];
        const armor = this.color(f[o+6]<0 ?
          (this.profileColors?.[i] ?? (i===this.localSlot ? this.localColor : Math.max(0,Math.round(f[o+7])))) :
          Math.max(0,Math.round(f[o+7])));
        const osFrac = f[o + 12], burning = f[o + 19];
        let flashColor = [1.0, 0.8, 0.28], flashAmt = f[o + 14];
        if (burning > 0.05) { flashColor = [1.0, 0.42, 0.08]; flashAmt = Math.max(flashAmt, burning * 0.85); }
        else if (osFrac > 0.05) { flashColor = [1.0, 0.88, 0.35]; flashAmt = Math.max(flashAmt, POWERUP_OPACITY * (0.32 + 0.15 * Math.sin(timeSec * 5))); }

        const chain = !alive && this.chains?.get(i);
        const pose = this.animator ? this._unitPoses[i] : null;
        if (chain) {
          identity(this.spartanMat);
        } else if (pose?.seatMat) {
          this.spartanMat.set(pose.seatMat);
        } else if (pose) {
          fromPosYawPitchRoll(this.spartanMat, ux, uy, uz, uyaw, 0, 0, 1.0);
        } else {
          const squashZ = 1.0 - f[o + 5] * crouchRatio, walkBob = Math.abs(Math.sin(f[o + 18])) * 0.02;
          fromPosYawPitchRoll(this.spartanMat, ux, uy, uz + walkBob, uyaw, upitch * 0.12, 0, 1, 1, squashZ);
        }

        if (alive && i !== this.localSlot && isCamo === translucentPass && pose?.nodeMatrices) {
          this.sight?.capture(i, this.spartanMat, pose.nodeMatrices);
        }
        if (chiefMesh !== undefined) {
          this._drawArmor(i, this.spartanMat, this.viewProj, camPos, {
            armor,
            tintStrength: 1.0,
            bones: chain ? chain.boneMatrices : (pose ? pose.boneMatrices : null),
            flashColor,
            flashAmt,
            camo: camoAlpha,
            alpha: 1.0,
            flare: flareAlpha,
            pass: isCamo ? "all" : (translucentPass ? "translucent" : "opaque"),
          });
        }
        if (!alive) continue;
        const m = this.spartanMat;
        const wPass = isCamo ? "all" : (translucentPass ? "translucent" : "opaque");
        const wMesh = this.worldMeshes[pose?.passenger ? f[o+28] : f[o+9]] ?? -1, dMesh = this.worldMeshes[f[o+10]] ?? -1;
        if (wMesh >= 0 && wMesh < this.models.length) {
          if (pose) {
            mul(this.modelMat, this.spartanMat, pose.rWeaponMat || pose.rHandMat);
          } else {
            const wx = m[0] * 0.21 + m[4] * -0.163 + m[8] * 0.413 + m[12];
            const wy = m[1] * 0.21 + m[5] * -0.163 + m[9] * 0.413 + m[13];
            const wz = m[2] * 0.21 + m[6] * -0.163 + m[10] * 0.413 + m[14];
            fromPosYawPitchRoll(this.modelMat, wx, wy, wz, uyaw, upitch * 0.7, 0, 1.0);
          }
          if (cloth && wMesh===this.modelNameToMesh.get("world_flag")) cloth.carrier(i,this.modelMat);
          setTrigger(1 + 2*i, wMesh, f[o+25]);
          this._drawModel(wMesh, this.modelMat, this.viewProj, camPos, {
            rounds:f[o+17],active:!!(poweredItems&(1<<i)),camo:camoAlpha,flare:flareAlpha,pass:wPass,
          });
        }
        if (dMesh >= 0 && dMesh < this.models.length) {
          if (pose) {
            mul(this.modelMat, this.spartanMat, pose.lWeaponMat || pose.lHandMat);
          } else {
            const dx = m[0] * 0.21 + m[4] * 0.163 + m[8] * 0.413 + m[12];
            const dy = m[1] * 0.21 + m[5] * 0.163 + m[9] * 0.413 + m[13];
            const dz = m[2] * 0.21 + m[6] * 0.163 + m[10] * 0.413 + m[14];
            fromPosYawPitchRoll(this.modelMat, dx, dy, dz, uyaw, upitch * 0.7, 0, 1.0);
          }
          setTrigger(2 + 2*i, dMesh, f[o+26]);
          this._drawModel(dMesh, this.modelMat, this.viewProj, camPos, { camo: camoAlpha, flare: flareAlpha, pass: wPass });
        }
      }
    };

    const drawStaticAndDynamicPass = (pass) => {
      this.rigs?.draw((mesh,mat,opt)=>this._drawModel(mesh,mat,this.viewProj,camPos,opt),pass,flareAlpha);
      for (const row of this.mapObjects?.rows ?? []) {
        const index=row.damage;
        const c=index>=0 ? this.crates[index] : null;
        if (c && index < hdr[16] && f[hdr[17]+2*index]<=0) continue;
        const vitality=c && index<hdr[16] ? f[hdr[17]+2*index+1] : 1;
        const armed=c?.damage?.threshold_delay>0 && vitality<=c.damage.threshold;
        this._drawModel(row.mesh,row.mat,this.viewProj,camPos,{
          flare:flareAlpha,pass,flashColor:c?.flashColor,health:vitality,
          flashAmt:armed ? 1-vitality : 0
        });
      }
      for (let i = 0; i < pickupCount; i++) {
        const o = pickupsOff + i * PICKUP_STRIDE, mIdx = this.worldMeshes[f[o+6]] ?? -1;
        if (mIdx < 0 || mIdx >= this.models.length) continue;
        fromPosYawPitchRoll(this.modelMat, f[o], f[o + 1], f[o + 2], f[o + 3], f[o + 4], f[o + 5], f[o + 7] || 1);
        const looseBody=this.loose?.get(f[o+10]);
        let model=looseBody?.mat ?? this.modelMat;
        if (cloth && mIdx===this.modelNameToMesh.get("world_flag"))
          model=cloth.pickup(f[o+10],model,looseBody?.clothVelocity);
        this._drawModel(mIdx, model, this.viewProj, camPos, {
          rounds:f[o+8], active:f[o+8]>=0, flashColor:[0.6,0.9,1.0],
          flashAmt:f[o+9]>0 ? 0.35 : 0, flare:flareAlpha, pass,
        });
      }
      for (let i = 0; i < equipCount; i++) {
        const o = equipsOff + i * 10, mIdx = Math.round(f[o + 7]);
        if (mIdx >= 0 && mIdx < this.models.length) {
          fromPosYawPitchRoll(this.modelMat, f[o], f[o + 1], f[o + 2], f[o + 3], 0, 0, 1.0);
          this._drawModel(mIdx, this.modelMat, this.viewProj, camPos, { flare: flareAlpha, pass, remaining: f[o+6] });
        }
      }
      for (let i = 0; i < projCount; i++) {
        const o = projsOff + i * PROJECTILE_STRIDE, mIdx = Math.round(f[o + 14]);
        if (mIdx >= 0 && mIdx < this.models.length) {
          const shard = this.effects.definition.projectiles[f[o+13]]?.name === 'needler_shard';
          fromPosYawPitchRoll(this.modelMat, f[o], f[o + 1], f[o + 2], Math.atan2(f[o + 7], f[o + 6]),
            shard ? Math.atan2(f[o+8], Math.hypot(f[o+6],f[o+7])) : timeSec * 6, shard ? 0 : timeSec * 4, shard ? 1 : 1.25);
          this._drawModel(mIdx, this.modelMat, this.viewProj, camPos, { flare: flareAlpha, pass });
        }
      }
    };

    // Spawn plates are multiplayer objects, never permanently baked into BSP.
    // The game engine selects their positions, including vehicle attachments.
    if (objectives) {
      for (const zone of objectives.zones) {
        if (!zone.active && zone.kind!==14) continue;
        const model=zone.kind===15 || zone.kind===20 ? "mp_flag_base" :
          zone.kind===18 ? "mp_area_emitter" :
          [14,17,22,23].includes(zone.kind) ? "mp_circle" : null;
        if(model)this._drawModel(this.modelNameToMesh.get(model),zoneMatrix(zone,this.modelMat),this.viewProj,camPos,{flare:flareAlpha});
      }
      if(cloth && objectives.engine===8) {
        for (let i=0;i<cloth.poses.length;i++) if(cloth.mask & (1<<i))
          this._drawModel(this.modelNameToMesh.get("world_flag"),cloth.poses[i],this.viewProj,camPos,{flare:flareAlpha});
      }
    }
    // Opaque pass first
    drawStaticAndDynamicPass("opaque");
    drawUnitsPass(false);
    cloth?.draw(this,hud.tick,camPos,fovScale,flareAlpha);

    // Translucent BSP, translucent model sub-passes & camouflaged Spartans
    if (this.bspTrans && this.bspTrans.count > 0) this._drawBspPass(this.bspTrans, camPos, flareAlpha, true);
    drawStaticAndDynamicPass("translucent");
    drawUnitsPass(true);

    const drawEffects = () => {
      this.vfxVertCount = 0;
      this.boundaries?.draw(this,hud,camPos);
      this._buildEquipmentVfx(f,timeSec,equipsOff,equipCount);
      if (this.vfxVertCount > 0) {
        gl.useProgram(this.vfxProg.p); gl.bindVertexArray(this.vfxVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vfxVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vfxData.subarray(0, this.vfxVertCount * 7));
        gl.uniformMatrix4fv(this.vfxProg.u.u_viewProj, false, this.viewProj);
        gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE); gl.depthMask(false);
        gl.drawArrays(gl.TRIANGLES, 0, this.vfxVertCount);
        this.drawCalls++; this.totalTris += this.vfxVertCount / 3;
        gl.depthMask(true); gl.disable(gl.BLEND); gl.enable(gl.CULL_FACE);
      }
      const stats=this.effects.draw({viewProj:this.viewProj,camPos,timeSec,lifts:this.lifts,sceneRange:this.sceneRange,
        f,projsOff,projCount,vfxOff,vfxCount,muzzles:this.muzzles});
      this.drawCalls+=stats.drawCalls;
      this.totalTris+=stats.tris;
      if (surfacePass) {
        const impact = this.surfaceHits.particles.draw(surfacePass);
        this.drawCalls += impact.drawCalls;
        this.totalTris += impact.tris;
      }
    };

    let localAlive = true, localCamo = 0, localTeam = -1;
    let localUnitIdx = -1;
    for (let i = 0; i < unitCount; i++) {
      const o = unitsOff + i * UNIT_STRIDE;
      if (f[o + 16] > 0.5) {
        localAlive = f[o + 8] > 0.5;
        localCamo = f[o + 13];
        localTeam = Math.round(f[o + 6]);
        localUnitIdx = o;
        break;
      }
    }
    this.fpDisplay = null;

    if (!thirdPerson && localAlive && zoomLevel < 0 && fpWeaponMesh >= 0 && fpWeaponMesh < this.models.length) {
      // render_player_view_setup_first_person_camera, single viewport.
      perspective(this.proj, fpFovY, aspect, NEAR_CLIP, FAR_CLIP);
      // first_person_weapons_compute_view_offset_matrix applies -pitch
      // to every bone. Apply the same rigid transform once in view space.
      observerView(this.fpView, 0, 0, 0, 0, viewOffset);
      firstPersonBasis(this.fpLightBasis,this.fpView,this.view);
      mul(this.fpViewProj, this.proj, this.fpView);

      const weaponName = playerState?.weapon_id || this.meshIdxToName.get(fpWeaponMesh) || "assault_rifle";
      const dualName = fpDualMesh >= 0 ? (this.meshIdxToName.get(fpDualMesh) || null) : null;
      const uo = localUnitIdx;
      const rounds = uo >= 0 ? Math.round(f[uo + 17]) : playerState?.mag;
      const fireSeq = playerState?.fire_seq ?? (uo >= 0 ? Math.round(f[uo + 25]) : 0);
      const dualFireSeq = playerState?.dual_fire_seq ?? (uo >= 0 ? Math.round(f[uo + 26]) : 0);
      const reloadStage = playerState?.reload_stage ?? 0;
      const reloadProgress = uo >= 0 ? f[uo + 27] : fpReloadFrac;
      const actionKind = playerState?.action_kind ?? (uo >= 0 ? Math.round(f[uo + 28]) : 0);
      const actionProgress = uo >= 0 ? f[uo + 29] : fpMeleeFrac;
      const fpArmor = this.color(localTeam>=0 ? localTeam : this.localColor);

      const fpPose = (this.fpAnimator && fpArmsMesh !== undefined)
        ? this.fpAnimator.evaluate({
            weaponName,
            dualName,
            centered: viewOffset === 0,
            ammoFrame: playerState?.ammo_frame ?? rounds,
            dualRounds: playerState?.dual_mag,
            motion: f.subarray(camOff+20,camOff+30),
            fireSeq,
            dualFireSeq,
            reloadStage,
            reloadProgress,
            reloadEmpty: playerState?.reload_empty,
            dualReloadStage: playerState?.dual_reload_stage,
            dualReloadProgress: playerState?.dual_reload_progress,
            dualReloadEmpty: playerState?.dual_reload_empty,
            actionKind,
            actionProgress,
            dt,
          })
        : null;

      // The view model and world use different projections. Preserve the
      // marker's clip-space coordinates when the effect enters the world pass.
      const ratio = Math.tan(worldFovY * 0.5) / Math.tan(fpFovY * 0.5);
      const worldTip = marker => markerToWorld(marker, this.fpView, this.view, camPos, ratio);
      if (fpPose?.muzzle) this.muzzles[1 + 2*this.localSlot] = worldTip(fpPose.muzzle);
      if (fpPose?.dualMuzzle) this.muzzles[2 + 2*this.localSlot] = worldTip(fpPose.dualMuzzle);
      drawEffects();
      gl.clear(gl.DEPTH_BUFFER_BIT);

      if (fpPose) {
        let compass = null;
        const fpModel = this.models[fpWeaponMesh];
        const compassFn = this.modelsManifest?.compass;
        if (fpModel?.hasCompass && compassFn && typeof this.sim?.sim_compass === "function") {
          const wMat = fpPose.weaponBones ? this._identityMat : fpPose.weaponMat;
          const forward = modelWorldForward(wMat, fpPose.weaponBones, this.fpLightBasis);
          compass = computeCompassFrame(this.sim, this.localNorth, forward, compassFn);
        }
        this.fpDisplay = {
          weaponName,
          rounds,
          ammoFrame: fpPose.ammoFrame,
          compassFrame: compass ? compass.frame : null,
          compassValue: compass ? compass.value : null,
          muzzle: fpPose.muzzle,
          clip: fpPose.clipName,
        };
        this._drawModel(fpArmsMesh, this._identityMat, this.fpViewProj, [0, 0, 0], {
          bones: fpPose.armBones,
          armor: fpArmor, unit:this.localSlot,
          tintStrength: 0.72,
          camo: localCamo,
          flare: flareAlpha,
        });
        this._drawModel(fpWeaponMesh, fpPose.weaponBones ? this._identityMat : fpPose.weaponMat, this.fpViewProj, [0, 0, 0], {
          bones: fpPose.weaponBones, rounds, compassFrame: compass ? compass.frame : -1, active:!!(poweredItems&1),
          camo: localCamo,
          flare: flareAlpha,
        });
        if (fpPose.hasDual && fpDualMesh >= 0 && fpDualMesh < this.models.length) {
          this._drawModel(fpArmsMesh, this._identityMat, this.fpViewProj, [0, 0, 0], {
            bones: fpPose.dualArmBones,
            armor: fpArmor, unit:this.localSlot,
            tintStrength: 0.72,
            camo: localCamo,
            flare: flareAlpha,
            mirrored: fpPose.dualMirrored,
          });
          this._drawModel(fpDualMesh, fpPose.dualWeaponBones ? this._identityMat : fpPose.dualWeaponMat, this.fpViewProj, [0, 0, 0], {
            bones: fpPose.dualWeaponBones, rounds: playerState?.dual_mag,
            camo: localCamo,
            flare: flareAlpha,
            mirrored: fpPose.dualMirrored,
          });
        }
      } else {
        const bobX = Math.cos(bobPhase * 2) * 0.008 * bobAmp, bobY = Math.sin(bobPhase) * 0.012 * bobAmp;
        const bobZ = -Math.abs(Math.sin(bobPhase)) * 0.010 * bobAmp - crouchFrac * 0.012;
        const reloadDip = Math.sin(fpReloadFrac * Math.PI) * 0.11, meleeThrust = Math.sin(fpMeleeFrac * Math.PI) * 0.16;
        const meleeYaw = Math.sin(fpMeleeFrac * Math.PI) * 0.45, kick = recoilKick * 0.045;
        const m = this.models[fpWeaponMesh];
        const spanX = m?.min && m?.max ? (m.max[0] - m.min[0]) : 0.3;
        const px = Math.max(0.24, 0.12 - (m?.min?.[0] || 0));
        fromPosYawPitchRoll(
          this.modelMat,
          px - kick + meleeThrust + bobX,
          -0.17 + bobY,
          -0.11 + bobZ - reloadDip,
          0.03 + meleeYaw,
          recoilKick * 0.16 - reloadDip * 2.0,
          reloadDip * 1.4,
          spanX < 0.16 ? 1.0 : 0.92
        );
        this._drawModel(fpWeaponMesh, this.modelMat, this.fpViewProj, [0, 0, 0], { camo: localCamo, flare: flareAlpha });
      }
    } else {
      drawEffects();
    }
    if (this.hdrScene) {
      stats?.beforePostprocess();
      const passes=this.postprocess.finish(this.environment,flareAlpha);
      this.drawCalls+=passes;
      this.totalTris+=passes;
    }
  }

  setSceneTarget(hdr) {
    if (this.hdrScene===hdr) return;
    this.hdrScene=hdr;
    this.sceneRange=hdr?this.postprocess.range:0;
    const gl=this.gl;
    for (const program of [this.skyProg,this.bspProg,this.modelProg,this.armorProg,this.vfxProg,this.skyLayers?.prog]) {
      if (!program) continue;
      gl.useProgram(program.p);
      gl.uniform1f(program.u.u_sceneRange,this.sceneRange);
    }
  }

  _drawBspPass(batch, camPos, flareAlpha, translucent) {
    const gl = this.gl, u = this.bspProg.u;
    gl.useProgram(this.bspProg.p); gl.bindVertexArray(batch.vao);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.atlasTex); gl.uniform1i(u.u_atlas, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.matBaseTex); gl.uniform1i(u.u_matBase, 1);
    this.surfaces.bind(u, this.worldTime);
    this.bindTerrain(u);
    this.water.bind(gl,u,this.worldTime);
    this.bakedGpu.bind(gl, u);
    gl.uniformMatrix4fv(u.u_viewProj, false, this.viewProj);
    gl.uniform3fv(u.u_camPos, camPos);
    gl.uniform1f(u.u_flare, flareAlpha);
    let offset=0;
    if (batch.waterCount) {
      // Resolve only after opaque world geometry, units, items and vehicles.
      const resolved = this.waterScene.resolve(this.hdrScene?this.postprocess:null);
      gl.uniform1i(u.u_waterResolved, resolved ? 1 : 0);
      if (resolved) {
        this.waterScene.bind(u, this.invViewProj);
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      } else {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
      }
      gl.drawElements(gl.TRIANGLES, batch.waterCount, gl.UNSIGNED_INT, 0);
      offset = batch.waterCount * 4;
      this.drawCalls++;
      this.totalTris += batch.waterCount / 3;
    }
    if (translucent) { gl.enable(gl.BLEND); gl.depthMask(false); }
    for (let part=0; part<batch.parts.length; ++part) {
      const count=batch.parts[part];
      if (!count) continue;
      if (translucent) {
        // source/rasterizer/rasterizer_states.cpp: e_alpha_blend_mode
        // parts: [alpha(3), premultiplied(5), additive(1), multiply(2), doubleMultiply(4)]
        if (part === 0) gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        else if (part === 1) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        else if (part === 2) { gl.blendFunc(gl.ONE, gl.ONE); gl.disable(gl.CULL_FACE); }
        else if (part === 3) gl.blendFunc(gl.DST_COLOR, gl.ZERO);
        else if (part === 4) gl.blendFunc(gl.DST_COLOR, gl.SRC_COLOR);
      } else if (part===1) gl.disable(gl.CULL_FACE);
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, offset);
      if (translucent && part === 2) gl.enable(gl.CULL_FACE);
      offset += count*4;
      this.drawCalls++;
      this.totalTris += count/3;
    }
    if (translucent) { gl.depthMask(true); gl.disable(gl.BLEND); }
    else gl.enable(gl.CULL_FACE);
  }

  _buildEquipmentVfx(f,timeSec,equipsOff,equipCount) {
    // Canonical equipment kinds:
    // The Bubble Shield (0) has its own two-sided additive halogram mesh.
    // 1=regenerator, 2=powerdrain, 3=gravlift, 4=tripmine,
    // 5=instantcover, 6=superflare, 7=jammer, 8=autoturret
    for (let i = 0; i < equipCount; i++) {
      const o = equipsOff + i * 10;
      if (f[o + 8] <= 0.5) continue;
      const px = f[o], py = f[o + 1], pz = f[o + 2], kind = Math.round(f[o + 4]), rad = f[o + 5] || 1.2, fade = Math.min(1, f[o + 6] * 4);
      if (kind === 1) { this._pushSphere(px, py, pz + 0.2, rad * (0.85 + 0.08 * Math.sin(timeSec * 5)), 0.15, 0.95, 0.35, 0.15 * fade, 6, 12); this._pushRing(px, py, pz + 0.03, rad, 0.08, 0.2, 1.0, 0.4, 0.65 * fade, 22); }
      else if (kind === 2) { this._pushSphere(px, py, pz + 0.2, rad * (0.9 + 0.12 * Math.sin(timeSec * 9)), 0.2, 0.55, 1.0, 0.2 * fade, 6, 12); this._pushRing(px, py, pz + 0.03, rad, 0.09, 0.4, 0.75, 1.0, 0.7 * fade, 22); }
      else if (kind === 3) this._pushBeam(px, py, pz, px, py, pz + 2.4, 0.28, 0.25, 0.88, 1.0, 0.32 * fade);
      else if (kind === 4) this._pushRing(px, py, pz + 0.05, 0.45, 0.05, 1.0, 0.35, 0.1, (0.35 + 0.45 * Math.max(0, Math.sin(timeSec * 8))) * fade, 16);
      else if (kind === 5) this._pushRing(px, py, pz + 0.35, 0.48, 0.12, 0.25, 0.75, 1.0, 0.45 * fade, 16);
      else if (kind === 6) this._pushSphere(px, py, pz + 0.15, 0.35 + 0.1 * Math.sin(timeSec * 12), 1.0, 0.96, 0.85, 0.7 * fade, 5, 8);
      else if (kind === 7) this._pushRing(px, py, pz + 0.05, 0.8 + (timeSec % 0.7) * 1.4, 0.04, 1.0, 0.22, 0.2, 0.5 * fade, 18);
      else if (kind === 8) this._pushRing(px, py, pz + 0.12, 0.35, 0.04, 0.25, 0.85, 1.0, 0.4 * fade, 16);
    }
  }

  uploadFlagCloth(buffer) {
    this.flagCloth ??= new FlagCloth(this.gl,linkProgram,buffer);
  }

  setBoundaries(buffer) {
    this.boundaries ??= new Boundaries(this.gl,linkProgram,buffer);
    this.boundaries.bind(this.sim);
  }

  setEnvironment(profile) {
    this.environment=profile;
    const gl=this.gl;
    gl.useProgram(this.armorProg.p);
    profile.bind(gl,"model",this.armorProg.u);
    // Environment uniforms are constant across draws and persist per program.
    for (const key of ["sky","bsp","model"]) {
      const program=this[key+"Prog"];
      gl.useProgram(program.p);
      profile.bind(gl,key,program.u);
      if(key==="model")gl.uniform3fv(program.u["u_sh[0]"],profile.uniforms.sh);
    }
    gl.useProgram(null);
  }

  getDebugStats() {
    return {
      drawCalls: this.drawCalls,
      totalTris: Math.round(this.totalTris),
      fps: this.fps,
      guardianTris: this.guardianTris,
      modelsLoaded: this.models.filter(Boolean).length,
      vehicles: this.rigs?.active.size ?? 0,
      fpDisplay: this.fpDisplay,
    };
  }
}
