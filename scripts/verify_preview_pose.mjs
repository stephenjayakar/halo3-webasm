import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseSpartanAnims, parseSpartanSkin } from "../web/src/packs.js";
import { createPreviewPose, croppedVerticalFov } from "../web/src/preview_pose.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "preview_pose");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

function resolveH3Source() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const local = path.resolve(root, "ref", "halo-3");
  if (existsSync(path.join(local, "source"))) return local;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const fallback = path.join(home, "tmp", "halo3-decomp-ref");
  if (existsSync(path.join(fallback, "source"))) return fallback;
  throw new Error("Set H3_SOURCE to the supplied C++ checkout (see README.md)");
}

function resolveLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const local = path.join(home, "tools", "emsdk", "upstream", "bin");
  if (existsSync(local)) return local;
  return "";
}

function expandTemplate(h3Source, templatePath) {
  const lines = readFileSync(templatePath, "utf8").replace(/\r\n/g, "\n").split("\n");
  const name = path.basename(templatePath);
  let out = `#line 1 "${name}"\n`;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const fields = line.slice("// @source ".length).split("|");
      const relPath = fields[0];
      const start = fields[1];
      const end = fields[2] ?? "";
      const body = readFileSync(path.join(h3Source, relPath), "utf8").replace(/\r\n/g, "\n");
      let matches = 0;
      let pos = 0;
      while ((pos = body.indexOf(start, pos)) !== -1) {
        matches++;
        pos += start.length;
      }
      assert.equal(matches, 1, `expected one "${start}" in ${relPath}, found ${matches}`);
      const offset = body.indexOf(start);
      const rest = body.slice(offset);
      let n;
      if (end === "}") {
        n = rest.indexOf("\n}") + 2;
      } else if (end === "block") {
        const prev = body.slice(0, offset);
        const indent = prev.slice(prev.lastIndexOf("\n") + 1);
        const endTok = `\n${indent}}`;
        n = rest.indexOf(endTok) + endTok.length;
      } else if (end === ";") {
        n = rest.indexOf(";") + 1;
      } else if (end === "") {
        n = rest.indexOf("\n");
      } else {
        n = rest.indexOf(end);
      }
      assert.ok(n > 0, `failed to slice "${start}" .. "${end}" in ${relPath}`);
      const startLine = body.slice(0, offset).split("\n").length;
      out += `#line ${startLine} "${relPath}"\n${rest.slice(0, n)}\n#line ${idx + 2} "${name}"\n`;
    } else {
      out += `${line}\n`;
    }
  }
  return out;
}

async function buildAndInstantiatePreviewWasm(h3Source, clang, wasmLd) {
  mkdirSync(workDir, { recursive: true });
  const tplPath = path.join(root, "crates", "h3-sim", "native", "preview_pose.cpp.in");
  const expanded = expandTemplate(h3Source, tplPath);

  const wrapper = `
${expanded}
namespace preview_pose {
static PreviewPoseStatePod g_test_state = {};
static PreviewPoseRenderPod g_test_render = {};
static PreviewSimpleLightPod g_test_light = {};
static unsigned char g_test_fn_buf[192] = {};
static float g_test_light_pos[3], g_test_light_col[3], g_test_light_dir[3];

extern "C" unsigned char *preview_pose_fn_buf_ptr() { return g_test_fn_buf; }
extern "C" void preview_pose_init_element(unsigned int slot, int identifier, float fov, float lo, float hi,
                                          float scale, float hlo, float hhi, float hscale, float rscale,
                                          unsigned int dlen, unsigned int hlen) {
    if (slot >= 2) return;
    PreviewPoseElementPod &el = g_test_state.elements[slot];
    el.identifier = identifier;
    el.field_of_view = fov;
    el.lower = lo;
    el.upper = hi;
    el.scale = scale;
    el.height_lower = hlo;
    el.height_upper = hhi;
    el.height_scale = hscale;
    el.rotation_scale = rscale;
    el.distance_fn_len = dlen > 96 ? 96 : dlen;
    el.height_fn_len = hlen > 96 ? 96 : hlen;
    memcpy(el.distance_fn_bytes, g_test_fn_buf, el.distance_fn_len);
    memcpy(el.height_fn_bytes, g_test_fn_buf + 96, el.height_fn_len);
}
extern "C" void preview_pose_reset(int model_choice, float yaw_deg, float zoom) {
    g_test_state.model_choice = model_choice;
    g_test_state.yaw = yaw_deg;
    g_test_state.zoom = zoom;
    h3_preview_pose_handle_input(&g_test_state, 0.0f, 0.0f, 1.0f);
}
extern "C" void preview_pose_handle_input(float angle_delta, float position_factor, float console_frames) {
    h3_preview_pose_handle_input(&g_test_state, angle_delta, position_factor, console_frames);
}
extern "C" const float *preview_pose_assemble(float bx, float by, float bz) {
    float bc[3] = {bx, by, bz};
    h3_preview_pose_assemble(&g_test_state, bc, &g_test_render);
    return g_test_render.camera_position;
}
extern "C" float preview_pose_eval_fn_buf(unsigned int len, float input, float range) {
    return h3_preview_pose_eval_function(g_test_fn_buf, len, input, range);
}
extern "C" const float *preview_pose_test_simple_light(float px, float py, float pz, float r, float g, float b,
                                                       float intensity, float radius, float dx, float dy, float dz,
                                                       float angle, float exponent, float diffuse) {
    g_test_light_pos[0] = px; g_test_light_pos[1] = py; g_test_light_pos[2] = pz;
    g_test_light_col[0] = r;  g_test_light_col[1] = g;  g_test_light_col[2] = b;
    g_test_light_dir[0] = dx; g_test_light_dir[1] = dy; g_test_light_dir[2] = dz;
    h3_preview_pose_init_simple_light(&g_test_light, g_test_light_pos, g_test_light_col, intensity, radius,
                                      g_test_light_dir, angle, exponent, diffuse);
    return g_test_light.position;
}
}
`;
  const cppPath = path.join(workDir, "preview_pose_harness.cpp");
  const objPath = path.join(workDir, "preview_pose_harness.o");
  const wasmPath = path.join(workDir, "preview_pose_harness.wasm");
  writeFileSync(cppPath, wrapper, "utf8");

  execFileSync(clang, [
    "--target=wasm32-unknown-unknown",
    "-c", "-O2", "-std=c++17", "-ffreestanding", "-fno-exceptions", "-fno-rtti",
    "-ffp-contract=off", "-fno-stack-protector", "-fms-extensions", "-Werror",
    cppPath, "-o", objPath,
  ], { stdio: "inherit" });

  execFileSync(wasmLd, [
    "--no-entry",
    "--allow-undefined",
    "--export=preview_pose_fn_buf_ptr",
    "--export=preview_pose_init_element",
    "--export=preview_pose_reset",
    "--export=preview_pose_handle_input",
    "--export=preview_pose_assemble",
    "--export=preview_pose_eval_fn_buf",
    "--export=preview_pose_test_simple_light",
    objPath, "-o", wasmPath,
  ], { stdio: "inherit" });

  const mod = await WebAssembly.instantiate(readFileSync(wasmPath), {
    env: {
      h3_sin: Math.sin,
      h3_cos: Math.cos,
      h3_pow: Math.pow,
    },
  });
  return mod.instance.exports;
}

function verifyUnifiedBuildCompat(h3Source, clang) {
  const buildRs = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRs.match(/for name in \[([^\]]+)\]/);
  assert.ok(listMatch, "could not locate native template list in build.rs");
  const existing = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  const all = [...existing, "preview_pose.cpp.in"];
  const nativeDir = path.join(root, "crates", "h3-sim", "native");
  const combined = all.map((n) => expandTemplate(h3Source, path.join(nativeDir, n))).join("\n");
  const cppPath = path.join(workDir, "unified_source_port_check.cpp");
  const objPath = path.join(workDir, "unified_source_port_check.o");
  writeFileSync(cppPath, combined, "utf8");
  execFileSync(clang, [
    "--target=wasm32-unknown-unknown",
    "-c", "-O2", "-std=c++17", "-ffreestanding", "-fno-exceptions", "-fno-rtti",
    "-ffp-contract=off", "-fno-stack-protector", "-fms-extensions", "-Werror",
    cppPath, "-o", objPath,
  ], { stdio: "inherit" });
  return all.length;
}

function approx(actual, expected, tol = 1e-5, label = "") {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ± ${tol}, got ${actual}`
  );
}

async function main() {
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;

  const wasm = await buildAndInstantiatePreviewWasm(h3Source, clang, wasmLd);
  const unifiedCount = verifyUnifiedBuildCompat(h3Source, clang);

  const meta = JSON.parse(readFileSync(path.join(assetsDir, "preview_pose.json"), "utf8"));
  const binBuf = readFileSync(path.join(assetsDir, "preview_pose.bin"));
  const binAb = binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength);
  const skinBuf = readFileSync(path.join(assetsDir, "spartan_skin.bin"));
  const skinAb = skinBuf.buffer.slice(skinBuf.byteOffset, skinBuf.byteOffset + skinBuf.byteLength);

  // 1. H3A2 pack & skin compatibility
  const skin = parseSpartanSkin(skinAb);
  const anims = await parseSpartanAnims(binAb, meta);
  assert.equal(anims.magic, "H3A2");
  assert.equal(anims.boneCount, 21);
  assert.equal(meta.model.biped_object_name, "chief");
  assert.equal(meta.model.animation_name, "ui:rifle:idle:var1");
  assert.equal(meta.model.weapon_model_key, "assault_rifle");
  assert.equal(meta.model.weapon_attach_parent_marker, "right_hand");
  assert.equal(meta.model.weapon_attach_child_marker, "");
  assert.ok(meta.model.pose_metrics.ar_left_hand_grip_error_max_wu < 0.025, "two-handed AR grip must be supported");

  const clip = anims.clips["ui:rifle:idle:var1"];
  assert.ok(clip, "missing ui:rifle:idle:var1 clip");
  assert.equal(clip.frames, 90);
  assert.equal(clip.fps, 30);
  assert.equal(clip.loop, true);
  assert.equal(clip.loopFrame, 1);
  for (let f = 0; f < clip.frames; f++) {
    for (let b = 0; b < 21; b++) {
      const o = (f * 21 + b) * 4;
      const len = Math.hypot(clip.rotations[o], clip.rotations[o + 1], clip.rotations[o + 2], clip.rotations[o + 3]);
      approx(len, 1.0, 1e-4, `frame ${f} bone ${b} quat unit length`);
    }
  }

  // 2. Compiled Halo 3 c_function_definition spline evaluation against raw tag blobs
  const mcEl = meta.widget.elements[0];
  assert.equal(mcEl.name, "masterchief");
  assert.equal(mcEl.fov_deg, 10.0);
  approx(mcEl.distance_lower, 1.5, 1e-6, "mc distance_lower");
  approx(mcEl.distance_upper, 4.3, 1e-5, "mc distance_upper");
  approx(mcEl.height_lower, 0.22, 1e-5, "mc height_lower");
  approx(mcEl.height_upper, -0.025, 1e-5, "mc height_upper");

  const evalRawFn = (b64, t) => {
    const bytes = Buffer.from(b64, "base64");
    const ptr = wasm.preview_pose_fn_buf_ptr();
    new Uint8Array(wasm.memory.buffer).set(bytes.subarray(0, 96), ptr);
    return wasm.preview_pose_eval_fn_buf(Math.min(bytes.length, 96), t, 1.0);
  };
  approx(evalRawFn(mcEl.distance_function.raw_base64, 0.0), 0.0, 1e-6, "dist fn(0)");
  approx(evalRawFn(mcEl.distance_function.raw_base64, 0.5), 0.4886621, 1e-5, "dist fn(0.5)");
  approx(evalRawFn(mcEl.distance_function.raw_base64, 1.0), 1.0, 1e-5, "dist fn(1)");
  approx(evalRawFn(mcEl.height_function.raw_base64, 0.0), 0.0, 1e-6, "height fn(0)");
  approx(evalRawFn(mcEl.height_function.raw_base64, 0.5), 0.4758454, 1e-5, "height fn(0.5)");
  approx(evalRawFn(mcEl.height_function.raw_base64, 1.0), 1.0, 1e-5, "height fn(1)");

  // 3. PreviewPoseAdapter driven by compiled c_gui_model_widget C++
  const pose = await createPreviewPose(skin, binAb, meta, wasm);
  const f0 = pose.evaluate(0, meta.widget.texture_camera.aspect_ratio);
  const bc0 = meta.model.pose_metrics.frame0_bounding_center;
  approx(f0.yawDeg, 0.0, 1e-6, "default yaw");
  approx(f0.zoom, 0.0, 1e-6, "default zoom");
  approx(f0.fovDeg, 10.0, 1e-4, "default fov deg");
  approx(f0.fovRad, 0.17453292, 1e-6, "default fov rad");
  approx(f0.cameraPosition[0], bc0[0] + 1.5, 1e-4, "default cam X");
  approx(f0.cameraPosition[1], bc0[1], 1e-4, "default cam Y");
  approx(f0.cameraPosition[2], bc0[2] + 0.22, 1e-4, "default cam Z");
  approx(f0.cameraForward[0], -1.0, 1e-6, "cam forward X");
  approx(f0.cameraForward[1], 0.0, 1e-6, "cam forward Y");
  approx(f0.cameraForward[2], 0.0, 1e-6, "cam forward Z");
  approx(f0.objectForward[0], 1.0, 1e-6, "default object forward X");
  approx(f0.objectForward[1], 0.0, 1e-6, "default object forward Y");

  // Rotation wrap + high-Hz invariance + zoom clamping
  for (let i = 0; i < 60; i++) pose.stepInput(1.0, 0.0, 1 / 120); // 60 frames @ 120Hz = 30 deg
  const fRot = pose.evaluate(1 / 30, 0.676);
  approx(fRot.yawDeg, 30.0, 1e-3, "120Hz 60-step rotation = 30 deg");
  approx(fRot.objectForward[0], Math.cos(Math.PI / 6), 1e-4, "30 deg object forward X");
  approx(fRot.objectForward[1], Math.sin(Math.PI / 6), 1e-4, "30 deg object forward Y");

  pose.reset(0, 355.0, 0.0);
  pose.stepInput(15.0, 0.0, 1 / 60);
  const fWrapPos = pose.evaluate(0, 0.676);
  approx(fWrapPos.yawDeg, 10.0, 1e-4, "yaw wrap > 360");

  pose.reset(0, 5.0, 0.0);
  pose.stepInput(-20.0, 0.0, 1 / 60);
  const fWrapNeg = pose.evaluate(0, 0.676);
  approx(fWrapNeg.yawDeg, 345.0, 1e-4, "yaw wrap < 0");

  // Full zoom out to m_zoom = span (2.8 -> d=4.3, h=-0.025) & clamp
  pose.reset(0, 0.0, 0.0);
  for (let i = 0; i < 200; i++) pose.stepInput(0.0, 1.0, 1 / 60);
  const fFull = pose.evaluate(0, 0.676);
  approx(fFull.zoom, 2.8, 1e-4, "max zoom clamp");
  approx(fFull.cameraPosition[0], bc0[0] + 4.3, 1e-4, "full-body cam X");
  approx(fFull.cameraPosition[2], bc0[2] - 0.025, 1e-4, "full-body cam Z");
  const topVisibleInitial = (bc0[2] + 0.22) + 1.5 * Math.tan(f0.fovRad * 0.5);
  const topVisibleFull = (bc0[2] - 0.025) + 4.3 * Math.tan(fFull.fovRad * 0.5);
  approx(topVisibleInitial, topVisibleFull, 0.002, "helmet top pinned across zoom");

  // Zoom clamp at lower bound (0.0) and dervish slot (model_choice=1 -> span 3.6)
  for (let i = 0; i < 200; i++) pose.stepInput(0.0, -1.0, 1 / 60);
  approx(pose.evaluate(0, 0.676).zoom, 0.0, 1e-6, "min zoom clamp");
  pose.reset(1, 0.0, 10.0);
  const fDervish = pose.evaluate(0, 0.676);
  approx(fDervish.zoom, 3.6, 1e-4, "dervish span clamp (5.5 - 1.9 = 3.6)");
  approx(fDervish.cameraPosition[0], bc0[0] + 5.5, 1e-4, "dervish max distance 5.5");

  // 4. Aspect crop equivalence (c_gui_bitmap_widget.cpp:562-579)
  approx(croppedVerticalFov(f0.fovRad, 0.676, 0.5), f0.fovRad, 1e-6, "narrower viewport keeps vertical FOV");
  approx(croppedVerticalFov(f0.fovRad, 0.676, 0.676), f0.fovRad, 1e-6, "exact aspect keeps vertical FOV");
  const widerFov = croppedVerticalFov(f0.fovRad, 0.676, 236 / 335);
  approx(Math.tan(widerFov * 0.5) * (236 / 335), Math.tan(f0.fovRad * 0.5) * 0.676, 1e-6, "wider viewport preserves horizontal FOV");

  // 5. Lighting rig verification through compiled c_lights_view::initialize_simple_light
  assert.equal(meta.lighting.dynamic_lights_enabled, true);
  assert.equal(meta.lighting.lights.length, 2);
  const [keyL, fillL] = meta.lighting.lights;
  assert.equal(keyL.type_name, "frustum");
  assert.equal(fillL.type_name, "sphere");
  approx(keyL.intensity, 5.0, 1e-5, "key light intensity");
  approx(fillL.intensity, 2.0, 1e-5, "fill light intensity");
  assert.ok(fillL.color_rgb[2] > fillL.color_rgb[1] && fillL.color_rgb[1] > fillL.color_rgb[0], "fill light is cool blue");

  const runSimpleLight = (l) => {
    const ptr = wasm.preview_pose_test_simple_light(
      l.chief_relative_position[0], l.chief_relative_position[1], l.chief_relative_position[2],
      l.effective_color_rgb[0], l.effective_color_rgb[1], l.effective_color_rgb[2],
      l.distance_diffusion, l.maximum_distance,
      l.direction[0], l.direction[1], l.direction[2],
      l.frustum_fov_rad, l.angular_smoothness, l.percent_spherical
    );
    return Array.from(new Float32Array(wasm.memory.buffer, ptr, 17));
  };
  const keySl = runSimpleLight(keyL);
  const fillSl = runSimpleLight(fillL);
  // keySl[12]=angle_scale, [13]=angle_offset, [14]=radius_scale, [15]=radius_offset, [16]=radius_squared
  assert.ok(keySl[12] > 0 && keySl[13] < 0, "frustum key light has non-trivial spot cone");
  approx(fillSl[12], 0.0, 1e-6, "sphere fill light angle_scale == 0");
  approx(fillSl[13], 1.0, 1e-6, "sphere fill light angle_offset == 1");
  approx(keySl[16], 36.0, 1e-4, "key light radius^2 == 36");
  approx(fillSl[16], 1.44, 1e-4, "fill light radius^2 == 1.44");

  console.log(
    `PASS verify_preview_pose: H3A2 ${clip.name} (${clip.frames}f, grip_err=${meta.model.pose_metrics.ar_left_hand_grip_error_max_wu}WU), ` +
    `unified C++ compile (${unifiedCount} templates, -Werror), ` +
    `c_gui_model_widget + splines + simple_lights verified.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
