import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  Binoculars,
  distanceMeters,
  evalChudCurve,
  evaluateBinocularsState,
  facingPitchInput,
  facingYawInput,
  formatDistanceText,
  isBinocularsActive,
  selectCollection,
  wrapSegments,
} from "../web/src/binoculars.js";
import { CanvasRecorder } from "../web/src/curved_hud.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(ROOT, "web", "assets");

function decodePngRgba(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.subarray(0, 8).equals(sig), "Invalid PNG signature");
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  for (let off = 8; off < buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  assert.equal(bitDepth, 8);
  assert.equal(colorType, 6);
  const bpp = 4;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (stride + 1));
  const out = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      else assert.equal(filter, 0);
      out[dst + x] = v;
    }
  }
  return { width, height, data: out };
}

function makeMockCtx() {
  const ops = [];
  const state = {
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    fillStyle: "#000000",
    strokeStyle: "#000000",
    font: "10px sans-serif",
    textAlign: "start",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    shadowColor: "rgba(0, 0, 0, 0)",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    miterLimit: 10,
  };
  const stack = [];
  return {
    ops,
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v) { state.globalAlpha = v; },
    get globalCompositeOperation() { return state.globalCompositeOperation; },
    set globalCompositeOperation(v) { state.globalCompositeOperation = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v) { state.strokeStyle = v; },
    get font() { return state.font; },
    set font(v) { state.font = v; },
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v) { state.textBaseline = v; },
    get imageSmoothingEnabled() { return state.imageSmoothingEnabled; },
    set imageSmoothingEnabled(v) { state.imageSmoothingEnabled = v; },
    get shadowColor() { return state.shadowColor; },
    set shadowColor(v) { state.shadowColor = v; },
    get shadowBlur() { return state.shadowBlur; },
    set shadowBlur(v) { state.shadowBlur = v; },
    get shadowOffsetX() { return state.shadowOffsetX; },
    set shadowOffsetX(v) { state.shadowOffsetX = v; },
    get shadowOffsetY() { return state.shadowOffsetY; },
    set shadowOffsetY(v) { state.shadowOffsetY = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v) { state.lineWidth = v; },
    get lineCap() { return state.lineCap; },
    set lineCap(v) { state.lineCap = v; },
    get lineJoin() { return state.lineJoin; },
    set lineJoin(v) { state.lineJoin = v; },
    get miterLimit() { return state.miterLimit; },
    set miterLimit(v) { state.miterLimit = v; },
    save() { stack.push({ ...state }); },
    restore() { Object.assign(state, stack.pop() || {}); },
    setTransform() {},
    resetTransform() {},
    setLineDash() {},
    beginPath() {},
    rect() {},
    clip() {},
    clearRect(x, y, w, h) { ops.push({ op: "clearRect", x, y, w, h }); },
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      ops.push({ op: "drawImage", img, sx, sy, sw, sh, dx, dy, dw, dh, alpha: state.globalAlpha });
    },
    fillText(text, x, y) {
      ops.push({
        op: "fillText",
        text,
        x,
        y,
        fillStyle: state.fillStyle,
        alpha: state.globalAlpha,
        align: state.textAlign,
        baseline: state.textBaseline,
        font: state.font,
      });
    },
    measureText(text) { return { width: String(text).length * 9 }; },
  };
}

const near = (a, b, eps = 1e-4, msg = "") =>
  assert.ok(Math.abs(a - b) <= eps, `${msg}: expected ${b} +/- ${eps}, got ${a}`);

// 1. Verify binoculars.json + binoculars.png asset pack
const meta = JSON.parse(fs.readFileSync(path.join(ASSETS, "binoculars.json"), "utf8"));
const png = decodePngRgba(fs.readFileSync(path.join(ASSETS, "binoculars.png")));

assert.equal(meta.format, "H3BN1");
near(meta.world_units_to_meters, 3.048, 1e-6, "world_units_to_meters");
assert.equal(meta.strings.binocular_bit1, "MARK VI BIOS S43.3945782.01");
assert.equal(meta.strings.binocular_bit2, "01000100011000010111011001100101");
assert.equal(meta.sounds.zoom_count, 1);
assert.deepEqual(meta.sounds.zoom_range, [3, 3]);
assert.equal(meta.sounds.zoom_in_tag, "sound/game_sfx/ui/binoculars/binocs_in_click");
assert.equal(meta.sounds.zoom_out_tag, "sound/game_sfx/ui/binoculars/binocs_out_click");
if (meta.sounds.sfx_fsb?.zoom_in) {
  assert.equal(meta.sounds.sfx_fsb.zoom_in.fsb_index, 2061);
  assert.equal(meta.sounds.sfx_fsb.zoom_out.fsb_index, 2062);
}
assert.ok(meta.hides.unit_misc_disabled.includes("shield_meter"));
assert.ok(meta.hides.unit_misc_disabled.includes("frag_grenade"));
assert.ok(meta.hides.unzoomed_only.includes("in_helmet_top"));

// Verify every atlas sprite is in bounds, non-empty, and matches chud_simple baked tint
for (const [key, [rx, ry, rw, rh]] of Object.entries(meta.rects)) {
  assert.ok(rx >= 0 && ry >= 0 && rx + rw <= png.width && ry + rh <= png.height, `rect oob: ${key}`);
  let nz = 0;
  let maxR = 0, maxG = 0, maxB = 0;
  for (let y = ry; y < ry + rh; y++) {
    for (let x = rx; x < rx + rw; x++) {
      const idx = (y * png.width + x) * 4;
      const a = png.data[idx + 3];
      if (a > 0) {
        nz++;
        if (png.data[idx] > maxR) maxR = png.data[idx];
        if (png.data[idx + 1] > maxG) maxG = png.data[idx + 1];
        if (png.data[idx + 2] > maxB) maxB = png.data[idx + 2];
      }
    }
  }
  assert.ok(nz > 0, `empty sprite: ${key}`);
  if (key.endsWith("_a3d5ff")) {
    assert.equal(maxR, 0xa3, `${key} R`);
    assert.equal(maxG, 0xd5, `${key} G`);
    assert.equal(maxB, 0xff, `${key} B`);
  } else {
    assert.equal(maxR, 0, `${key} wide sprite should be black R`);
    assert.equal(maxG, 0, `${key} wide sprite should be black G`);
    assert.equal(maxB, 0, `${key} wide sprite should be black B`);
  }
}

// 2. Verify collection metadata & aspect selection
const wide = selectCollection(meta, 1280, 720);
const narrow = selectCollection(meta, 1024, 768);
assert.equal(wide.name, "binoculars_wide_fullscreen");
assert.equal(wide.window_state, 5);
assert.equal(wide.unit_misc_state, 64);
assert.deepEqual(wide.parent.scale, [1.21, 1.19]);
assert.deepEqual(
  wide.bitmaps.map(b => b.name),
  ["horizontal_ruler", "vertical_ruler", "corner", "binocular_center", "binocular_mask"]
);
assert.deepEqual(wide.texts.map(t => t.name), ["distance_to_target", "binocular_bit1"]);

assert.equal(narrow.name, "binoculars_narrow_fullscreen");
assert.equal(narrow.window_state, 8);
assert.equal(narrow.unit_misc_state, 64);
assert.deepEqual(narrow.parent.scale, [1, 1]);
assert.deepEqual(narrow.texts.map(t => t.name), ["distance_to_target", "binocular_bit1", "binocular_bit2"]);

// 3. Verify source math: yaw, pitch, distance, curves, wrap segments, text formatting
near(facingYawInput(0), 0, 1e-5, "yaw 0");
near(facingYawInput(Math.PI * 0.5), 0.25, 1e-5, "yaw pi/2");
near(facingYawInput(-Math.PI * 0.5), 0.75, 1e-5, "yaw -pi/2");
near(facingYawInput(Math.PI * 3), 0.5, 1e-5, "yaw 3pi");
near(facingPitchInput(-Math.PI * 0.5), 0, 1e-5, "pitch -pi/2");
near(facingPitchInput(0), 0.5, 1e-5, "pitch 0");
near(facingPitchInput(Math.PI * 0.5), 1, 1e-5, "pitch +pi/2");
near(distanceMeters(10), 30.48, 1e-4, "distance 10 WU");
assert.equal(distanceMeters(-1), null);
assert.equal(distanceMeters(null), null);

const distWidget = wide.texts[0];
assert.equal(formatDistanceText(30.48, distWidget), "30.48000");
assert.equal(formatDistanceText(0.5, distWidget), "0.50000");
assert.equal(formatDistanceText(3.4028235e38, distWidget), "\ue065");

// Curve & ruler wrap behavior
const yawTrack = wide.bitmaps[0].animation.tracks.texture;
near(evalChudCurve(yawTrack.curve, 0.25), 0.75, 1e-6, "yaw_slide invert");
const segsWrap = wrapSegments(0.75, 0.39);
assert.equal(segsWrap.length, 2, "wrap should split across seam");
near(segsWrap[0][0], 0.75, 1e-6);
near(segsWrap[0][1], 0.25, 1e-6);
near(segsWrap[1][0], 0.0, 1e-6);
near(segsWrap[1][1], 0.14, 1e-6);
near(segsWrap[0][3] + segsWrap[1][3], 1.0, 1e-6, "dest fractions sum to 1");

// Verify state evaluation across animation & distance thresholds
const st0 = evaluateBinocularsState(meta, 1280, 720, { zoom_level: 0 }, {
  camYaw: Math.PI * 0.5,
  camPitch: 0,
  distanceWU: 10,
  elapsedMs: 0,
});
const st90 = evaluateBinocularsState(meta, 1280, 720, { zoom_level: 0 }, {
  camYaw: Math.PI * 0.5,
  camPitch: 0,
  distanceWU: 0.2,
  elapsedMs: 90,
});
const st180 = evaluateBinocularsState(meta, 1280, 720, { zoom_level: 0 }, {
  camYaw: Math.PI * 0.5,
  camPitch: 0,
  distanceWU: null,
  elapsedMs: 180,
});

// Ruler textures match yaw=0.25 -> uOff=0.75 and pitch=0.5 -> vOff=0.5
near(st0.bitmaps[0].texture[0], 0.39, 1e-5, "horiz uScale");
near(st0.bitmaps[0].texture[2], 0.75, 1e-5, "horiz uOff");
near(st0.bitmaps[1].texture[1], 0.35, 1e-5, "vert vScale");
near(st0.bitmaps[1].texture[3], 0.5, 1e-5, "vert vOff");

// Turning left (+yaw) decreases uOff (slides ticks right); looking up (+pitch) decreases vOff (slides ticks down)
const stTurnLeft = evaluateBinocularsState(meta, 1280, 720, { zoom_level: 0 }, {
  camYaw: Math.PI * 0.5 + 0.2,
  camPitch: 0.2,
  elapsedMs: 180,
});
assert.ok(stTurnLeft.bitmaps[0].texture[2] < st180.bitmaps[0].texture[2], "yaw left lowers uOff");
assert.ok(stTurnLeft.bitmaps[1].texture[3] < st180.bitmaps[1].texture[3], "pitch up lowers vOff");

// zoom_scope 180ms fade + depth scale
near(st0.bitmaps[4].alpha, 0, 1e-5, "mask alpha at 0ms");
assert.ok(st90.bitmaps[4].alpha > 0.7 && st90.bitmaps[4].alpha < 0.85, "mask alpha at 90ms");
near(st180.bitmaps[4].alpha, 1, 1e-5, "mask alpha at 180ms");
assert.ok(st0.bitmaps[4].scaleX > st180.bitmaps[4].scaleX, "zoom_scope z=-150 starts larger");

// distance_to_target color & visibility
assert.equal(st0.texts.length, 2);
assert.equal(st0.texts[0].text, "30.48000");
assert.equal(st0.texts[0].color, "#fb2a2a", "distance >= 1m uses crosshair enemy per chud_crosshair.hlsl");
assert.equal(st90.texts[0].text, "0.60960");
assert.equal(st90.texts[0].color, "#80c9ff", "distance < 1m uses crosshair normal");
assert.equal(st180.texts.length, 1, "null distance hides distance_to_target (misc state bit 1)");
assert.equal(st180.texts[0].text, "MARK VI BIOS S43.3945782.01");
near(st180.texts[0].alpha, 0.6, 1e-5, "shield_dimming alpha");

// Optional wasm hook delegation
let wasmCalls = 0;
const fakeWasm = {
  sim_binoculars_facing_yaw(y) { wasmCalls++; return y === 1 ? 0.125 : 0; },
  sim_binoculars_facing_pitch() { wasmCalls++; return 0.75; },
  sim_binoculars_target_distance(d) { wasmCalls++; return d * 3.048; },
};
const stWasm = evaluateBinocularsState(meta, 1280, 720, { zoom_level: 0 }, {
  camYaw: 1,
  camPitch: 0.5,
  distanceWU: 5,
  elapsedMs: 200,
  wasm: fakeWasm,
});
assert.equal(wasmCalls, 3);
near(stWasm.bitmaps[0].texture[2], 0.875, 1e-5);
near(stWasm.bitmaps[1].texture[3], 0.25, 1e-5);
assert.equal(stWasm.texts[0].text, "15.24000");

// 4. End-to-end CanvasRecorder compatibility & dirty-diff verification
const atlasStub = { width: png.width, height: png.height };
const binoc = Binoculars.load(meta, atlasStub);
assert.equal(binoc.ready, true);
assert.equal(isBinocularsActive({ zoom_level: -1 }), false);
assert.equal(isBinocularsActive({ zoom_level: 0, alive: false }), false);
assert.equal(isBinocularsActive({ zoom_level: 0, alive: true }), true);

const mockCtx = makeMockCtx();
const rec = new CanvasRecorder(mockCtx);
const rawClear = (x, y, w, h) => mockCtx.clearRect(x, y, w, h);

// Unzoomed emits zero commands
rec.begin(1280, 720, 1, 1);
assert.equal(binoc.draw(rec, 1280, 720, { zoom_level: -1, alive: true }, { timeSec: 1.0 }), false);
assert.equal(rec.isEmpty(), true);

// Zoomed wide at steady state (t=1.0 then t=1.25 -> 250ms elapsed)
rec.begin(1280, 720, 1, 1);
assert.equal(
  binoc.draw(rec, 1280, 720, { zoom_level: 0, alive: true }, {
    camYaw: Math.PI * 0.5,
    camPitch: 0,
    localNorth: 0.4,
    distanceWU: 12.5,
    aimY: 380,
    timeSec: 1.0,
  }),
  true
);
rec.commit(mockCtx, rawClear, 1280, 720);

mockCtx.ops.length = 0;
rec.begin(1280, 720, 1, 1);
assert.equal(
  binoc.draw(rec, 1280, 720, { zoom_level: 0, alive: true }, {
    camYaw: Math.PI * 0.5,
    camPitch: 0,
    localNorth: 0.4,
    distanceWU: 12.5,
    aimY: 380,
    timeSec: 1.25,
  }),
  true
);
rec.commit(mockCtx, rawClear, 1280, 720);
const drawImgs = mockCtx.ops.filter(o => o.op === "drawImage");
const texts = mockCtx.ops.filter(o => o.op === "fillText");
// 2 horiz wrap slices + 1 vert slice + 1 corner + 1 center + 4 quadrants * (1 main + 3 edge extend) = 21 drawImage calls
assert.equal(drawImgs.length, 21, `expected 21 drawImage calls, got ${drawImgs.length}`);
assert.equal(texts.length, 2, `expected 2 fillText calls, got ${texts.length}`);
assert.equal(texts[0].text, "38.10000");
assert.equal(texts[0].fillStyle, "#fb2a2a");
assert.equal(texts[1].text, "MARK VI BIOS S43.3945782.01");
assert.equal(texts[1].fillStyle, "#000000");
near(texts[1].alpha, 0.6, 1e-5);

// Identical next frame: CanvasRecorder diff should replay zero draw operations
mockCtx.ops.length = 0;
rec.begin(1280, 720, 1, 1);
binoc.draw(rec, 1280, 720, { zoom_level: 0, alive: true }, {
  camYaw: Math.PI * 0.5,
  camPitch: 0,
  localNorth: 0.4,
  distanceWU: 12.5,
  aimY: 380,
  timeSec: 1.5,
});
rec.commit(mockCtx, rawClear, 1280, 720);
assert.equal(mockCtx.ops.length, 0, "identical steady-state frame should short-circuit in CanvasRecorder");

// Narrow 4:3 check
mockCtx.ops.length = 0;
rec.invalidate(true);
rec.begin(1024, 768, 1, 1);
assert.equal(
  binoc.draw(rec, 1024, 768, { zoom_level: 0, alive: true }, {
    camYaw: 0,
    camPitch: 0,
    distanceWU: 20,
    timeSec: 2.0,
  }),
  true
);
rec.commit(mockCtx, rawClear, 1024, 768);
const narrowTexts = mockCtx.ops.filter(o => o.op === "fillText");
assert.equal(narrowTexts.length, 3);
assert.equal(narrowTexts[0].text, "60.96000");
assert.equal(narrowTexts[1].text, "MARK VI BIOS S43.3945782.01");
assert.equal(narrowTexts[1].fillStyle, "#a3d5ff");
assert.equal(narrowTexts[2].text, "01000100011000010111011001100101");
assert.equal(narrowTexts[2].fillStyle, "#a3d5ff");

console.log(
  `verify_binoculars: PASS (${Object.keys(meta.rects).length} sprites, ` +
  `wide=${drawImgs.length} quads/${texts.length} texts, narrow=${narrowTexts.length} texts, CanvasRecorder diff OK)`
);
