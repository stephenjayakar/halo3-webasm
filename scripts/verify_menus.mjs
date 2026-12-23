import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import {
  MENU_SKIN_FORMAT,
  MenuSkin,
  applyColorTransform,
  applyTransformToRect,
  computeCoverCrop,
  computeListItemRects,
  computeMapClipRect,
  computeMenuFrame,
  createIdentityTransform,
  evaluateAnimationClip,
  evaluateWidgetAnimation,
  getScreenTransitionDuration,
  mapPoint,
  mapRect,
  offsetRect,
  resolveBlendOp,
  resolveColor,
  resolveFocusState,
} from "../web/src/menu_skin.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const stageTagsDir = path.join(root, "work", "stage", "tags");

function decodePngRgba(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    assert.equal(buf[i], sig[i], `PNG signature byte ${i}`);
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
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
  }
  assert.equal(bitDepth, 8, "menus.png must be 8-bit");
  assert.equal(colorType, 6, "menus.png must be RGBA (colorType 6)");
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = new Uint8Array(width * height * 4);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcOff + i];
      const a = i >= 4 ? out[dstOff + i - 4] : 0;
      const b = y > 0 ? out[dstOff - stride + i] : 0;
      const c = y > 0 && i >= 4 ? out[dstOff - stride + i - 4] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 255;
      else if (filter === 2) v = (x + b) & 255;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 255;
      out[dstOff + i] = v;
    }
  }
  return { width, height, pixels: out };
}

function sampleSpriteStats(png, rect) {
  const [rx, ry, rw, rh] = rect;
  let minA = 255;
  let maxA = 0;
  let maxR = 0;
  let maxG = 0;
  let maxB = 0;
  let nzAlpha = 0;
  for (let y = ry; y < ry + rh; y++) {
    for (let x = rx; x < rx + rw; x++) {
      const o = (y * png.width + x) * 4;
      const r = png.pixels[o];
      const g = png.pixels[o + 1];
      const b = png.pixels[o + 2];
      const a = png.pixels[o + 3];
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
      if (r > maxR) maxR = r;
      if (g > maxG) maxG = g;
      if (b > maxB) maxB = b;
      if (a > 0) nzAlpha++;
    }
  }
  return { minA, maxA, maxR, maxG, maxB, nzAlpha, total: rw * rh };
}

function createMockCtx(atlasW, atlasH) {
  const stack = [];
  let alpha = 1;
  let comp = "source-over";
  const draws = [];
  const fills = [];
  const clips = [];
  const rotations = [];
  let lastRect = null;

  return {
    draws,
    fills,
    clips,
    rotations,
    fillStyle: "#ffffff",
    get globalAlpha() {
      return alpha;
    },
    set globalAlpha(v) {
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1.0001, `invalid globalAlpha ${v}`);
      alpha = v;
    },
    get globalCompositeOperation() {
      return comp;
    },
    set globalCompositeOperation(v) {
      comp = v;
    },
    save() {
      stack.push({ alpha, comp });
    },
    restore() {
      assert.ok(stack.length > 0, "restore underflow");
      const prev = stack.pop();
      alpha = prev.alpha;
      comp = prev.comp;
    },
    translate(x, y) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
    },
    rotate(rad) {
      assert.ok(Number.isFinite(rad));
      rotations.push(rad);
    },
    clearRect(x, y, w, h) {
      assert.ok([x, y, w, h].every(Number.isFinite));
    },
    beginPath() {
      lastRect = null;
    },
    rect(x, y, w, h) {
      assert.ok([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0);
      lastRect = { x, y, w, h };
    },
    clip() {
      assert.ok(lastRect, "clip without rect");
      clips.push(lastRect);
    },
    fillRect(x, y, w, h) {
      assert.ok([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0);
      fills.push({ x, y, w, h, fillStyle: this.fillStyle, comp, alpha });
    },
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      assert.ok(img, "drawImage missing source");
      for (const [k, v] of Object.entries({ sx, sy, sw, sh, dx, dy, dw, dh })) {
        assert.ok(Number.isFinite(v), `drawImage ${k}=${v} non-finite`);
      }
      assert.ok(sw > 0 && sh > 0 && dw > 0 && dh > 0, `non-positive draw ${sw}x${sh} -> ${dw}x${dh}`);
      const maxW = img.width ?? atlasW;
      const maxH = img.height ?? atlasH;
      assert.ok(
        sx >= -1e-3 && sy >= -1e-3 && sx + sw <= maxW + 1e-3 && sy + sh <= maxH + 1e-3,
        `drawImage src [${sx},${sy},${sw},${sh}] out of bounds ${maxW}x${maxH}`
      );
      draws.push({ img, sx, sy, sw, sh, dx, dy, dw, dh, alpha, comp });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced save/restore (${stack.length})`);
    },
  };
}

// 1. Static purity check on web/src/menu_skin.js (no document/DOM references in code)
const helperSrc = readFileSync(path.join(root, "web", "src", "menu_skin.js"), "utf8");
const codeOnly = helperSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
assert.equal(/(?<!\.)\bdocument\b/.test(codeOnly), false, "menu_skin.js must not reference document");
assert.equal(/(?<!\.)\bwindow\b/.test(codeOnly), false, "menu_skin.js must not reference window");

// 2. Load menus.json and menus.png
const meta = JSON.parse(readFileSync(path.join(assetsDir, "menus.json"), "utf8"));
const png = decodePngRgba(readFileSync(path.join(assetsDir, "menus.png")));

assert.equal(meta.format, MENU_SKIN_FORMAT);
assert.equal(meta.authored.width, 1152);
assert.equal(meta.authored.height, 640);
assert.ok(png.width > 0 && png.height > 0);
assert.ok(Object.keys(meta.rects).length >= 40, "expected >= 40 packed sprites");

// 3. Bounds & sprite metadata verification
for (const [key, rect] of Object.entries(meta.rects)) {
  assert.equal(rect.length, 4, `rect ${key}`);
  const [x, y, w, h] = rect;
  assert.ok(w > 0 && h > 0, `non-positive rect for ${key}`);
  assert.ok(x >= 0 && y >= 0 && x + w <= png.width && y + h <= png.height, `rect ${key} out of atlas`);
  const sm = meta.sprites[key];
  assert.ok(sm, `missing sprite metadata for ${key}`);
  assert.deepEqual(sm.size, [w, h], `size mismatch for ${key}`);
}

// Verify swap_axes orientation (flags & 4)
assert.deepEqual(meta.sprites.channel_ui.size, [1, 640]);
assert.equal(meta.sprites.channel_ui.swap_axes, true);
assert.deepEqual(meta.sprites.window_bkd_ui.size, [1, 320]);
assert.equal(meta.sprites.window_bkd_ui.swap_axes, true);
assert.deepEqual(meta.sprites.splitscreen_bkd_ui.size, [1, 278]);
assert.equal(meta.sprites.splitscreen_bkd_ui.swap_axes, true);

// 4. Alpha & sRGB pixel handling verification
const sBlack10 = sampleSpriteStats(png, meta.rects.black_10);
assert.equal(sBlack10.maxR, 0);
assert.equal(sBlack10.maxA, 228);
const sBlack25 = sampleSpriteStats(png, meta.rects.black_25);
assert.equal(sBlack25.maxR, 0);
assert.equal(sBlack25.maxA, 191);
const sBlack75 = sampleSpriteStats(png, meta.rects.black_75);
assert.equal(sBlack75.maxR, 0);
assert.equal(sBlack75.maxA, 64);

const sChannel = sampleSpriteStats(png, meta.rects.channel_ui);
assert.ok(sChannel.maxB > sChannel.maxR && sChannel.maxB >= 100, "channel_ui linear->sRGB steel blue");
assert.ok(sChannel.minA > 0 && sChannel.maxA < 255, "channel_ui translucent alpha gradient");

const sWindow = sampleSpriteStats(png, meta.rects.window_bkd_ui);
assert.ok(sWindow.maxB > 60 && sWindow.minA >= 180 && sWindow.maxA <= 240, "window_bkd_ui sRGB + alpha");

const sBar = sampleSpriteStats(png, meta.rects.black_bar);
assert.ok(sBar.maxR > 240 && sBar.maxG > 150 && sBar.maxB < 10, "black_bar amber-orange tint");
assert.ok(sBar.minA > 0 && sBar.maxA < 100, "black_bar translucent alpha");

const sSlayer = sampleSpriteStats(png, meta.rects[meta.gametype_sprites.slayer]);
assert.ok(sSlayer.nzAlpha > 1000, "slayer gametype icon non-empty");
const sSandbox = sampleSpriteStats(png, meta.rects[meta.gametype_sprites.sandbox]);
assert.ok(sSandbox.nzAlpha > 1000, "sandbox gametype icon non-empty");

const sRosterUnf = sampleSpriteStats(png, meta.rects.roster_unfocused_0);
assert.equal(sRosterUnf.maxR, 255);
assert.ok(sRosterUnf.minA === 0 && sRosterUnf.maxA > 200);
const sRosterFoc = sampleSpriteStats(png, meta.rects.roster_focused_0);
assert.equal(sRosterFoc.maxR, 255);
assert.ok(sRosterFoc.minA === 0 && sRosterFoc.maxA === 255);

// 5. Provenance verification against work/stage/tags
const prov = meta.provenance;
assert.ok(existsSync(path.join(stageTagsDir, prov.shared_globals)), `missing ${prov.shared_globals}`);
for (const bucket of [
  "screens",
  "groups",
  "lists",
  "skins",
  "button_keys",
  "datasources",
  "string_lists",
  "bitmaps",
  "animation_collections",
  "animations",
]) {
  assert.ok(Array.isArray(prov[bucket]) && prov[bucket].length > 0, `empty provenance.${bucket}`);
  for (const rel of prov[bucket]) {
    assert.ok(existsSync(path.join(stageTagsDir, rel)), `provenance missing staged tag: ${rel}`);
  }
}
assert.ok(
  Array.isArray(prov.animation_components) && prov.animation_components.length >= 40,
  "expected >= 40 animation component track tags"
);
assert.ok(Array.isArray(prov.gaps) && prov.gaps.length >= 2, "expected documented gaps");
// 6. Coordinate math & list/map/focus helpers
const fNative = computeMenuFrame(meta, 1152, 640);
assert.equal(fNative.scale, 1);
assert.deepEqual(mapPoint(fNative, 0, 0), { x: 576, y: 320 });
const chNative = mapRect(fNative, meta.screens.pregame_lobby_multiplayer.regions.channel);
assert.deepEqual(chNative, { x: 73, y: 0, w: 463, h: 640, x0: 73, y0: 0, x1: 536, y1: 640 });

const fWide = computeMenuFrame(meta, 2560, 1080);
assert.ok(Math.abs(fWide.scale - 1080 / 640) < 1e-6);
assert.ok(Math.abs(fWide.left - (2560 - 1152 * fWide.scale) * 0.5) < 1e-6);
assert.ok(Math.abs(fWide.top) < 1e-6);

const f43 = computeMenuFrame(meta, 800, 600);
assert.ok(Math.abs(f43.scale - 800 / 1152) < 1e-6);
assert.ok(f43.top > 0);

assert.deepEqual(offsetRect([1, 2, 3, 4], 10, -5), [11, -3, 13, -1]);
assert.equal(resolveBlendOp("additive"), "lighter");
assert.equal(resolveBlendOp("multiply"), "multiply");
assert.equal(resolveBlendOp("alpha_blend"), "source-over");

const colHilite = resolveColor(meta, "hilite", 0.5);
assert.equal(colHilite.r, 209);
assert.equal(colHilite.g, 218);
assert.equal(colHilite.b, 239);
assert.equal(colHilite.a, 0.5);

const lobbyFocus = resolveFocusState(meta, "lobby_item", "focused");
assert.equal(lobbyFocus.bar_sprite, "black_bar");
assert.equal(lobbyFocus.textColor.r, 209);
const forgeUnf = resolveFocusState(meta, "forge_item", "unfocused");
assert.equal(forgeUnf.countColor.r, 106);

// List item positions
const mpStartSlot = computeListItemRects(meta, "pregame_lobby_multiplayer", "lobby_list", 4, {
  frame: fNative,
  focused: true,
});
assert.deepEqual(mpStartSlot.origin, [-496, -126]);
assert.deepEqual(mpStartSlot.bar.authored, [-503, -126, -40, -101]);

const forgeSlot0 = computeListItemRects(meta, "sandbox_object_creation_menu", "category_weapons", 0, {
  frame: fNative,
  focused: true,
});
const forgeSlot8 = computeListItemRects(meta, "sandbox_object_creation_menu", "category_weapons", 8, {
  frame: fNative,
  focused: false,
});
assert.equal(forgeSlot8.origin[1] - forgeSlot0.origin[1], 8 * 25);
assert.deepEqual(forgeSlot0.bar.authored, [172, -29, 487, -4]);

const rosterExtrap = computeListItemRects(meta, "pregame_lobby_multiplayer", "roster", 16);
assert.deepEqual(rosterExtrap.origin, [261, 256]);

// Map clip & cover crop
const mapClip = computeMapClipRect(meta, "pregame_lobby_multiplayer", fNative);
assert.deepEqual(mapClip.mapClip.authored, [-503, 26, -40, 178]);
assert.equal(mapClip.mapClip.screen.w, 463);
assert.equal(mapClip.mapClip.screen.h, 152);
const wideCrop = computeCoverCrop(1000, 200, 463, 152);
assert.ok(wideCrop.sx > 0 && wideCrop.sy === 0 && Math.abs(wideCrop.sw / wideCrop.sh - 463 / 152) < 1e-4);
const tallCrop = computeCoverCrop(463, 463, 463, 152);
assert.ok(tallCrop.sx === 0 && tallCrop.sy > 0 && Math.abs(tallCrop.sw / tallCrop.sh - 463 / 152) < 1e-4);

// 7. Mock drawing for BOTH screen types (including tinted surfaces & clip/progress paths)
const mockAtlas = { width: png.width, height: png.height, kind: "atlas" };
const surfaces = [];
const createSurface = (w, h) => {
  const sctx = createMockCtx(png.width, png.height);
  const surf = { width: w, height: h, kind: "tinted", ctx: sctx, getContext: () => sctx };
  surfaces.push(surf);
  return surf;
};
const skin = new MenuSkin(meta, mockAtlas, { createSurface });
assert.equal(skin.ready, true);

// 7a. Pregame lobby multiplayer (fallback map + progress + focused item + tinted roster)
const ctxMp = createMockCtx(png.width, png.height);
const mpLayout = skin.drawPregameLobby(ctxMp, 1280, 720, {
  mode: "multiplayer",
  gametype: "slayer",
  focusedIndex: 4,
  progress: 0.65,
  rosterFocusedIndex: 0,
  roster: [
    { teamIndex: 0, partySize: 2 },
    { teamIndex: 1, partySize: 1 },
    { colorIndex: 5, showRankTray: false },
  ],
});
ctxMp.assertBalanced();
assert.equal(mpLayout.screenKey, "pregame_lobby_multiplayer");
assert.equal(mpLayout.lobbyItems.length, 5);
assert.equal(mpLayout.rosterItems.length, 3);
assert.ok(ctxMp.draws.some((d) => d.comp === "lighter"), "expected additive progress_ui draw");
assert.ok(ctxMp.draws.some((d) => d.img.kind === "tinted"), "expected tinted roster bar surface draw");
assert.ok(surfaces.length >= 3, "expected cached tinted roster surfaces");
assert.ok(surfaces[0].ctx.fills.some((f) => f.comp === "multiply"), "expected multiply tint pass");

// 7b. Pregame lobby mapeditor with custom mapImage cover-crop clip
const ctxEd = createMockCtx(png.width, png.height);
const customMap = { width: 640, height: 360, kind: "custom_map" };
const edLayout = skin.drawPregameLobby(ctxEd, 1920, 1080, {
  mode: "mapeditor",
  gametype: "sandbox",
  mapImage: customMap,
  focusedIndex: 3,
});
ctxEd.assertBalanced();
assert.equal(edLayout.screenKey, "pregame_lobby_mapeditor");
assert.equal(edLayout.lobbyItems.length, 4);
assert.equal(ctxEd.clips.length, 1, "expected map_clip scissor rect");
assert.ok(ctxEd.draws.some((d) => d.img === customMap), "expected custom map image draw");

// 7c. Forge menu fullscreen
const ctxForge = createMockCtx(png.width, png.height);
const forgeLayout = skin.drawForgeMenu(ctxForge, 1280, 720, {
  category: "category_vehicles",
  focusedSlot: 2,
  hasPrev: true,
  hasNext: true,
});
ctxForge.assertBalanced();
assert.equal(forgeLayout.screenKey, "sandbox_object_creation_menu");
assert.equal(forgeLayout.listItems.length, 9);
assert.equal(ctxForge.draws.length, 7, "window + header + col_bg + col_line + focus_bar + 2 arrows");

// 7d. Forge menu splitscreen
const ctxSplit = createMockCtx(png.width, png.height);
const splitLayout = skin.drawForgeMenu(ctxSplit, 1280, 720, {
  splitscreen: true,
  category: "category_scenery",
  focusedSlot: 0,
  hasPrev: false,
  hasNext: true,
});
ctxSplit.assertBalanced();
assert.equal(splitLayout.screenKey, "sandbox_object_creation_menu_splitscreen");
assert.equal(splitLayout.listItems.length, 7);
assert.equal(ctxSplit.draws.length, 6, "splitscreen window + header + col_bg + col_line + focus_bar + next arrow");

// 7e. Direct drawSprite edge cases (alpha=0 skipped, fullBleed, clipRect, alpha_only tint)
const ctxEdge = createMockCtx(png.width, png.height);
const f1280 = skin.frame(1280, 720);
assert.equal(skin.drawSprite(ctxEdge, f1280, "black_bar", [0, 0, 100, 25], { alpha: 0 }), false);
assert.equal(
  skin.drawSprite(ctxEdge, f1280, "blackness_ui", [-576, -320, 576, 320], { fullBleed: true, alpha: 0.4 }),
  true
);
assert.equal(
  skin.drawSprite(ctxEdge, f1280, "rank_tray_0", [0, 0, 0, 0], { tint: "ice", clipRect: [-10, -10, 100, 100] }),
  true
);
ctxEdge.assertBalanced();
assert.equal(ctxEdge.draws[0].dw, 1280);
assert.equal(ctxEdge.draws[0].dh, 720);
assert.equal(ctxEdge.clips.length, 1);
const rankSurf = surfaces[surfaces.length - 1];
assert.ok(rankSurf.ctx.fills.some((f) => f.comp === "source-in"), "alpha_only sprite should tint via source-in");

// 8. Offline authored GUI animation clip & state-machine verification
const approx = (a, b, eps = 1e-3, msg = "") =>
  assert.ok(Math.abs(a - b) <= eps, `${msg}: expected ${b} +/- ${eps}, got ${a}`);

assert.ok(Object.keys(meta.animations.collections).length >= 30, "expected >= 30 wacd collections");
assert.ok(Object.keys(meta.animations.clips).length >= 35, "expected >= 35 wgan clips");
assert.equal(getScreenTransitionDuration(meta, "pregame_lobby_multiplayer", "in"), 666);
assert.equal(getScreenTransitionDuration(meta, "pregame_lobby_mapeditor", "out"), 666);
assert.equal(getScreenTransitionDuration(meta, "sandbox_object_creation_menu", "in"), 250);
assert.equal(getScreenTransitionDuration(meta, "sandbox_object_creation_menu_splitscreen", "out"), 250);

// 8a. Lobby slide-in & slide-out (0..333ms hold, 333..666ms smoothstep)
const slideIn = "ui/halox/pregame_lobby/animations/lobby_slide_in";
const slideOut = "ui/halox/pregame_lobby/animations/lobby_slide_out";
approx(evaluateAnimationClip(meta, slideIn, 0).transform.position[0], -540, 1e-3, "slideIn 0ms");
approx(evaluateAnimationClip(meta, slideIn, 333).transform.position[0], -540, 1e-3, "slideIn 333ms");
approx(evaluateAnimationClip(meta, slideIn, 499.5).transform.position[0], -270, 0.1, "slideIn 499.5ms");
const slideInEnd = evaluateAnimationClip(meta, slideIn, 666);
approx(slideInEnd.transform.position[0], 0, 1e-3, "slideIn 666ms");
assert.equal(slideInEnd.finished, true);

approx(evaluateAnimationClip(meta, slideOut, 0).transform.position[0], 0, 1e-3, "slideOut 0ms");
approx(evaluateAnimationClip(meta, slideOut, 166.5).transform.position[0], -270, 0.1, "slideOut 166.5ms");
approx(evaluateAnimationClip(meta, slideOut, 333).transform.position[0], -540, 1e-3, "slideOut 333ms");
const slideOutPinned = evaluateWidgetAnimation(meta, "ui/halox/main_menu/animations/lobby_slide", {
  screenTransition: "out",
  screenElapsedMs: 900,
});
approx(slideOutPinned.transform.position[0], -540, 1e-3, "outbound transition stays pinned");
assert.equal(slideOutPinned.screenActive, true);
assert.equal(slideOutPinned.needsRedraw, false);

// 8b. Lobby roster delayed fade (cubic spline) & Forge 250ms fade (linear)
const dFadeIn = "ui/halox/global_animations/animation_definitions/delayd_fade_in_250";
approx(evaluateAnimationClip(meta, dFadeIn, 0).transform.color[0], 0, 1e-3, "delaydFadeIn 0ms");
approx(evaluateAnimationClip(meta, dFadeIn, 333).transform.color[0], 0, 1e-3, "delaydFadeIn 333ms");
approx(evaluateAnimationClip(meta, dFadeIn, 499.5).transform.color[0], 0.7917, 2e-3, "delaydFadeIn 499.5ms spline");
approx(evaluateAnimationClip(meta, dFadeIn, 666).transform.color[0], 1, 1e-3, "delaydFadeIn 666ms");

const fadeIn250 = "ui/halox/global_animations/animation_definitions/fade_in_250";
approx(evaluateAnimationClip(meta, fadeIn250, 0).transform.color[0], 0, 1e-3, "fadeIn250 0ms");
approx(evaluateAnimationClip(meta, fadeIn250, 125).transform.color[0], 0, 1e-3, "fadeIn250 125ms");
approx(evaluateAnimationClip(meta, fadeIn250, 187.5).transform.color[0], 0.5, 1e-3, "fadeIn250 187.5ms");
approx(evaluateAnimationClip(meta, fadeIn250, 250).transform.color[0], 1, 1e-3, "fadeIn250 250ms");

// 8c. Looping focus highlight pulsate (2000ms smoothstep 1.0 -> 0.6 -> 1.0) & 120ms lost-focus fade
const pulsate = "ui/halox/global_animations/animation_definitions/pulsate";
approx(evaluateAnimationClip(meta, pulsate, 0).transform.color[0], 1.0, 1e-3, "pulsate 0ms");
approx(evaluateAnimationClip(meta, pulsate, 500).transform.color[0], 0.8, 1e-3, "pulsate 500ms");
approx(evaluateAnimationClip(meta, pulsate, 1000).transform.color[0], 0.6, 1e-3, "pulsate 1000ms");
approx(evaluateAnimationClip(meta, pulsate, 2000).transform.color[0], 1.0, 1e-3, "pulsate 2000ms wrap");
const pulsateLoop = evaluateAnimationClip(meta, pulsate, 3000);
approx(pulsateLoop.transform.color[0], 0.6, 1e-3, "pulsate 3000ms 2nd cycle");
assert.equal(pulsateLoop.finished, false);
assert.equal(pulsateLoop.looping, true);

const stdListBmp = "ui/halox/pregame_lobby/animations/standard_list_bitmaps";
const lostMid = evaluateWidgetAnimation(meta, stdListBmp, {
  focusTransition: "lost-focus",
  focusElapsedMs: 60,
  ambient: "unfocused",
});
assert.equal(lostMid.focusActive, true);
assert.equal(lostMid.needsRedraw, true);
approx(lostMid.transform.color[0], 0.5, 1e-3, "list_bmp_disable 60ms");
const lostDone = evaluateWidgetAnimation(meta, stdListBmp, {
  focusTransition: "lost-focus",
  focusElapsedMs: 140,
  ambient: "unfocused",
});
assert.equal(lostDone.focusActive, false);
assert.equal(lostDone.ambientActive, true);
approx(lostDone.transform.color[0], 0, 1e-3, "lost-focus falls through to invisible");

// 8d. Roster scale/position focus, Forge arrow activation, exponent fade, rotation & sprite frame clips
const rosterRecv = evaluateAnimationClip(meta, "ui/halox/common/roster/animations/player_rec_focus", 0);
approx(rosterRecv.transform.scale[1], 0.67, 1e-3, "player_rec_focus 0ms scaleY");
approx(rosterRecv.transform.scaleOrigin[1], 26, 1e-3, "player_rec_focus originY");
const rosterLose = evaluateAnimationClip(meta, "ui/halox/common/roster/animations/player_lose_focus", 0);
approx(rosterLose.transform.scale[1], 1.5, 1e-3, "player_lose_focus 0ms scaleY");

const arrowAct = evaluateAnimationClip(meta, "ui/halox/pregame_lobby/selection/arrow_activated", 0);
approx(arrowAct.transform.color[0], 1.0, 1e-3, "arrow_activated 0ms alpha");
approx(arrowAct.transform.scale[0], 1.2, 1e-3, "arrow_activated 0ms scaleX");
const arrowActMid = evaluateAnimationClip(meta, "ui/halox/pregame_lobby/selection/arrow_activated", 64);
approx(arrowActMid.transform.color[0], 0.75, 1e-3, "arrow_activated 64ms alpha");
approx(arrowActMid.transform.scale[0], 1.1, 1e-3, "arrow_activated 64ms scaleX");

const expFade = evaluateAnimationClip(meta, "ui/halox/pregame_lobby/animations/fade_to_black", 950);
approx(expFade.transform.color[0], Math.pow(0.5, 5), 1e-3, "fade_to_black exponent t^5");

const blkIn200 = evaluateAnimationClip(meta, "ui/halox/global_animations/animation_definitions/black_fade_in", 200);
const blkIn400 = evaluateAnimationClip(meta, "ui/halox/global_animations/animation_definitions/black_fade_in", 400);
assert.equal(blkIn200.transform.spriteFrame, 0);
assert.equal(blkIn400.transform.spriteFrame, 1);

const ringRot = evaluateAnimationClip(meta, "ui/halox/common/roster/animations/outer_ring", 600);
approx(ringRot.transform.rotation, Math.PI * 0.5, 1e-3, "outer_ring 600ms 90deg");
const ctxRot = createMockCtx(png.width, png.height);
assert.equal(skin.drawSprite(ctxRot, fNative, "blankcheck_0", [100, 100, 124, 124], { transform: ringRot.transform }), true);
ctxRot.assertBalanced();
assert.equal(ctxRot.rotations.length, 1);
approx(ctxRot.rotations[0], Math.PI * 0.5, 1e-3, "drawSprite applied rotation");

assert.deepEqual(applyTransformToRect([10, 20, 50, 40], createIdentityTransform()), [10, 20, 50, 40]);
const unfocusedBlue = applyColorTransform(
  meta,
  "default_text",
  evaluateAnimationClip(meta, "ui/halox/global_animations/animation_definitions/list_item_unfocused", 0).transform.color
);
assert.ok(unfocusedBlue.b > unfocusedBlue.g && unfocusedBlue.g > unfocusedBlue.r, "unfocused text blue tint");

// 8e. End-to-end Lobby animated draws + exact post-transition geometry alignment
const ctxLobbyMid = createMockCtx(png.width, png.height);
const lobbyMid = skin.drawPregameLobby(ctxLobbyMid, 1152, 640, {
  mode: "multiplayer",
  gametype: "slayer",
  mapImage: customMap,
  focusedIndex: 4,
  focusElapsedMs: 1000,
  prevFocusedIndex: 2,
  focusLostElapsedMs: 60,
  transition: "in",
  transitionElapsedMs: 499.5,
  rosterFocusedIndex: 0,
  rosterFocusElapsedMs: 0,
  roster: [{ teamIndex: 0 }, { teamIndex: 1 }],
});
ctxLobbyMid.assertBalanced();
assert.equal(lobbyMid.animating, true);
approx(lobbyMid.regionAnimations.channel.authored[0] - lobbyMid.regions.channel[0], -270, 0.2, "channel mid-slide");
approx(lobbyMid.regionAnimations.map_clip.authored[0] - lobbyMid.regions.map_clip[0], -270, 0.2, "map_clip mid-slide");
approx(lobbyMid.regionAnimations.title.authored[0] - lobbyMid.regions.title[0], -270, 0.2, "title mid-slide");
approx(lobbyMid.lobbyItems[4].animation.authored[0] - lobbyMid.lobbyItems[4].bar.authored[0], -270, 0.2, "lobby row mid-slide");
approx(lobbyMid.lobbyItems[4].animation.barAlpha, 0.6, 1e-3, "focused row pulsate trough");
approx(lobbyMid.lobbyItems[2].animation.barAlpha, 0.5, 1e-3, "prev focused row 60ms lost-focus fade");
approx(lobbyMid.rosterItems[0].animation.alpha, 0.7917, 2e-3, "roster row mid delayed fade");
approx(lobbyMid.rosterItems[0].animation.transform.scale[1], 0.67, 1e-3, "roster focused row 0ms scaleY");
approx(ctxLobbyMid.clips[0].x, lobbyMid.regionAnimations.map_clip.screen.x, 0.1, "custom map clip tracks slide");

const ctxLobbyDone = createMockCtx(png.width, png.height);
const lobbyDone = skin.drawPregameLobby(ctxLobbyDone, 1152, 640, {
  mode: "multiplayer",
  gametype: "slayer",
  focusedIndex: 4,
  focusElapsedMs: 0,
  transition: "in",
  transitionElapsedMs: 700,
  rosterFocusedIndex: 0,
  rosterFocusElapsedMs: 80,
  roster: [{ teamIndex: 0 }],
});
ctxLobbyDone.assertBalanced();
for (const key of ["channel", "title", "map_clip", "gametype_icon", "game_name", "players_in_game", "button_key"]) {
  assert.deepEqual(lobbyDone.regionAnimations[key].authored, lobbyDone.regions[key], `lobby post-transition ${key} aligns`);
  approx(lobbyDone.regionAnimations[key].alpha, 1, 1e-3, `lobby post-transition ${key} alpha`);
}
assert.deepEqual(
  lobbyDone.lobbyItems[4].animation.authored,
  lobbyDone.lobbyItems[4].bar.authored,
  "lobby focused row post-transition aligns"
);
assert.deepEqual(
  lobbyDone.rosterItems[0].animation.authored,
  lobbyDone.rosterItems[0].bitmaps.base_color_hilite.authored,
  "roster focused row post-recv-focus aligns"
);

// 8f. End-to-end Forge animated draws + exact post-transition geometry alignment
const ctxForgeMid = createMockCtx(png.width, png.height);
const forgeMid = skin.drawForgeMenu(ctxForgeMid, 1152, 640, {
  category: "category_weapons",
  focusedSlot: 2,
  focusElapsedMs: 1000,
  prevFocusedSlot: 1,
  focusLostElapsedMs: 60,
  transition: "in",
  transitionElapsedMs: 187.5,
  hasPrev: true,
  hasNext: true,
  nextArrowElapsedMs: 0,
});
ctxForgeMid.assertBalanced();
assert.equal(forgeMid.animating, true);
approx(forgeMid.regionAnimations.window.alpha, 0.5, 1e-3, "forge window 187.5ms fade");
approx(forgeMid.listItems[2].animation.barAlpha, 0.3, 1e-3, "forge focused bar combines fade(0.5)*pulsate(0.6)");
approx(forgeMid.listItems[1].animation.barAlpha, 0.25, 1e-3, "forge prev bar combines fade(0.5)*lost(0.5)");
approx(forgeMid.regionAnimations.next_arrow.alpha, 0.5, 1e-3, "forge next_arrow combines fade(0.5)*activated(1.0)");
approx(forgeMid.regionAnimations.next_arrow.transform.scale[0], 1.2, 1e-3, "forge next_arrow activated scale");

const ctxForgeDone = createMockCtx(png.width, png.height);
const forgeDone = skin.drawForgeMenu(ctxForgeDone, 1152, 640, {
  category: "category_weapons",
  focusedSlot: 2,
  focusElapsedMs: 0,
  transition: "in",
  transitionElapsedMs: 300,
  hasPrev: true,
  hasNext: true,
});
ctxForgeDone.assertBalanced();
for (const key of ["window", "header_bar", "columns_bg", "columns_line", "category_title", "button_key"]) {
  assert.deepEqual(forgeDone.regionAnimations[key].authored, forgeDone.regions[key], `forge post-transition ${key} aligns`);
  approx(forgeDone.regionAnimations[key].alpha, 1, 1e-3, `forge post-transition ${key} alpha`);
}
approx(forgeDone.regionAnimations.prev_arrow.alpha, 0.5, 1e-3, "forge prev_arrow ambient alpha");
approx(forgeDone.regionAnimations.next_arrow.alpha, 0.5, 1e-3, "forge next_arrow ambient alpha");

console.log(
  `verify_menus OK: ${Object.keys(meta.screens).length} screens, ${Object.keys(meta.rects).length} sprites, ` +
    `${Object.keys(meta.animations.collections).length} anim collections, ${Object.keys(meta.animations.clips).length} clips, ` +
    `atlas ${png.width}x${png.height}, static + animated lobby/forge mock draws & alignment verified`
);
