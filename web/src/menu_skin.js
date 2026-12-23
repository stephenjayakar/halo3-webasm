/**
 * Halo 3 pregame lobby & Forge object creation menu layout/atlas helper (H3MN1).
 * Pure ES module: no DOM/document globals, no interactivity or state ownership.
 *
 * Integration contract:
 * 1. Load `web/assets/menus.json` (JSON) and `web/assets/menus.png` (ImageBitmap/HTMLImageElement).
 * 2. Construct `const skin = new MenuSkin(meta, atlas)` (optionally `{ createSurface: (w, h) => canvas }`).
 * 3. Authored 16:9 widescreen space is 1152x640 centered at (0, 0) (`interface/interface_constants.cpp:15,159-168`,
 *    `interface/gui_animation.cpp:57-77`). `computeMenuFrame(meta, vw, vh)` returns uniform `scale = min(vw/1152, vh/640)`
 *    and center `(vw/2, vh/2)` so `mapRect(frame, [x0, y0, x1, y1])` produces exact viewport pixel rects.
 * 4. List entries: call `computeListItemRects(meta, screenKey, listName, slotIndex, { frame, focused })`.
 *    Uses authored slot origins `list.items[slotIndex]` (preserving the wider gap before START GAME in lobby)
 *    and extrapolates beyond `items.length` with `list.step_y`.
 * 5. Map clip: call `computeMapClipRect(meta, screenKey, frame)` for `map_clip` ([-503, 26, -40, 178], 463x152),
 *    `gametypeIcon` ([-492, 36, -362, 166], 130x130), and `precacheBar` ([-503, 170, -40, 178], 463x8).
 *    Clip the 2D context to `mapClip.screen` and use `computeCoverCrop(img.width, img.height, w, h)` to draw custom maps.
 * 6. Focus states: call `resolveFocusState(meta, "lobby_item" | "roster_row" | "forge_item", "focused" | "unfocused" | "disabled")`
 *    and `resolveColor(meta, colorSpec, alphaScale)` for native `ui_shared_globals` colors/alphas.
 * 7. Drawing: call `skin.drawPregameLobby(ctx, vw, vh, state)` or `skin.drawForgeMenu(ctx, vw, vh, state)`,
 *    or draw individual sprites with `skin.drawSprite(ctx, frame, key, authoredRect, { alpha, blend, tint, sourceCrop })`.
 *
 * 8. Animations (H3MN1 `meta.animations` extracted from Halo 3 `wacd`/`wgan`/component tags):
 *    - Pure helpers: `createIdentityTransform()`, `evaluateAnimationClip(meta, clipRef, elapsedMs, opts)`,
 *      `evaluateWidgetAnimation(meta, collectionRef, animState, rect)`, `getScreenTransitionDuration(meta, screenKey, transition)`,
 *      `applyTransformToRect(authoredRect, transform)`, `applyColorTransform(meta, baseColorSpec, transformColor)`.
 *    - Pass optional timing fields in `state` to `drawPregameLobby` / `drawForgeMenu`:
 *      `transition` ("in"|"out"|"back-in"|"back-out"|"custom-in"|"custom-out"|null), `transitionElapsedMs`,
 *      `focusElapsedMs`, `prevFocusedIndex`/`prevFocusedSlot`, `focusLostElapsedMs`,
 *      `rosterFocusElapsedMs`, `prevRosterFocusedIndex`, `rosterFocusLostElapsedMs`,
 *      `prevArrowElapsedMs`, `nextArrowElapsedMs`, or `animate: true`.
 *    - When omitted, layout, draw count, and output remain identical to static H3MN1 behavior.
 *
 * Limitations (recorded in `meta.provenance.gaps`):
 * - Per-map custom preview bitmaps are not staged; `nightmap_background_ui` (463x152) is used unless `state.mapImage` is passed.
 * - Roster emblem/skill/exp/voice sheets are omitted from `menus.png`; tinting white roster bars uses `createSurface` or `OffscreenCanvas`.
 */

export const MENU_SKIN_FORMAT = "H3MN1";

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// interface/interface_constants.cpp:159-168 & interface/gui_animation.cpp:57-77
export function computeMenuFrame(meta, vw, vh) {
  const authoredWidth = meta?.authored?.width || 1152;
  const authoredHeight = meta?.authored?.height || 640;
  const safeW = Math.max(1, Number(vw) || authoredWidth);
  const safeH = Math.max(1, Number(vh) || authoredHeight);
  const scale = Math.min(safeW / authoredWidth, safeH / authoredHeight);
  const originX = safeW * 0.5;
  const originY = safeH * 0.5;
  const width = authoredWidth * scale;
  const height = authoredHeight * scale;
  return {
    vw: safeW,
    vh: safeH,
    authoredWidth,
    authoredHeight,
    scale,
    originX,
    originY,
    left: originX - width * 0.5,
    top: originY - height * 0.5,
    width,
    height,
  };
}

export function mapPoint(frame, ax, ay) {
  return {
    x: frame.originX + ax * frame.scale,
    y: frame.originY + ay * frame.scale,
  };
}

export function mapRect(frame, rect) {
  const x0 = frame.originX + rect[0] * frame.scale;
  const y0 = frame.originY + rect[1] * frame.scale;
  const x1 = frame.originX + rect[2] * frame.scale;
  const y1 = frame.originY + rect[3] * frame.scale;
  return {
    x: x0,
    y: y0,
    w: x1 - x0,
    h: y1 - y0,
    x0,
    y0,
    x1,
    y1,
  };
}

export function offsetRect(rect, dx, dy) {
  return [rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy];
}

export function resolveBlendOp(blend) {
  switch (blend) {
    case "additive":
      return "lighter";
    case "multiply":
    case "double_multiply":
      return "multiply";
    case "opaque":
    case "alpha_blend":
    case "premultiplied_alpha":
    default:
      return "source-over";
  }
}

export function resolveColor(meta, colorSpec, alphaScale = 1) {
  const aMul = clamp(Number.isFinite(alphaScale) ? alphaScale : 1, 0, 1);
  if (Array.isArray(colorSpec) && colorSpec.length >= 3) {
    const r = clamp(Math.round(colorSpec[0]), 0, 255);
    const g = clamp(Math.round(colorSpec[1]), 0, 255);
    const b = clamp(Math.round(colorSpec[2]), 0, 255);
    const a = clamp((colorSpec.length >= 4 ? colorSpec[3] : 1) * aMul, 0, 1);
    return { r, g, b, a, css: `rgba(${r},${g},${b},${+a.toFixed(4)})` };
  }
  if (colorSpec && typeof colorSpec === "object" && Array.isArray(colorSpec.rgba)) {
    return resolveColor(meta, colorSpec.rgba, aMul);
  }
  if (typeof colorSpec === "string") {
    if (colorSpec === "default_text" && meta?.colors?.default_text) {
      return resolveColor(meta, meta.colors.default_text.rgba, aMul);
    }
    if (colorSpec === "shadow" && meta?.colors?.shadow) {
      return resolveColor(meta, meta.colors.shadow.rgba, aMul);
    }
    const preset = meta?.colors?.presets?.[colorSpec];
    if (preset) {
      return resolveColor(meta, preset.rgba, aMul);
    }
    const hexMatch = /^#?([0-9a-f]{6})$/i.exec(colorSpec);
    if (hexMatch) {
      const n = parseInt(hexMatch[1], 16);
      return resolveColor(meta, [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1], aMul);
    }
  }
  return resolveColor(meta, [255, 255, 255, 1], aMul);
}

export function resolveFocusState(meta, kind, state = "unfocused") {
  const table = meta?.states?.[kind];
  if (!table) return null;
  const spec = table[state] || table.unfocused;
  if (!spec) return null;
  const out = { ...spec, state };
  if (spec.text_color) {
    out.textColor = resolveColor(meta, spec.text_color, spec.text_alpha ?? 1);
  }
  if (spec.count_color) {
    out.countColor = resolveColor(meta, spec.count_color, spec.text_alpha ?? 1);
  }
  if (spec.cost_color) {
    out.costColor = resolveColor(meta, spec.cost_color, spec.text_alpha ?? 1);
  }
  return out;
}

// interface/c_gui_list_item_widget.cpp:30-42 relative item positioning from list slot origins
export function computeListItemRects(meta, screenKey, listName, slotIndex, options = {}) {
  const screen = meta?.screens?.[screenKey];
  const list = screen?.lists?.[listName];
  if (!list) return null;
  const skin = meta.skins?.[list.skin];
  const idx = Math.max(0, Math.floor(slotIndex || 0));
  let ox;
  let oy;
  if (idx < list.items.length) {
    [ox, oy] = list.items[idx];
  } else {
    const base = list.items[list.items.length - 1] || list.origin;
    const extra = idx - Math.max(0, list.items.length - 1);
    ox = base[0];
    oy = base[1] + extra * (list.step_y || 0);
  }

  const frame = options.frame || null;
  const toOut = (r) => (frame ? { authored: r, screen: mapRect(frame, r) } : { authored: r });

  const bitmaps = {};
  const texts = {};
  let primaryBar = null;
  if (skin) {
    for (let i = 0; i < skin.bitmaps.length; i++) {
      const bm = skin.bitmaps[i];
      const key = bm.name || `bitmap_${i}`;
      const r = offsetRect(bm.rect, ox, oy);
      const entry = { ...bm, ...toOut(r) };
      bitmaps[key] = entry;
      if (i === 0) primaryBar = entry;
    }
    for (let i = 0; i < skin.texts.length; i++) {
      const tx = skin.texts[i];
      const key = tx.name || tx.value_id || `text_${i}`;
      const r = offsetRect(tx.rect, ox, oy);
      texts[key] = { ...tx, ...toOut(r) };
    }
  }

  return {
    slotIndex: idx,
    origin: [ox, oy],
    focused: Boolean(options.focused),
    bar: primaryBar,
    bitmaps,
    texts,
  };
}

export function computeMapClipRect(meta, screenKey = "pregame_lobby_multiplayer", frame = null) {
  const screen = meta?.screens?.[screenKey];
  const reg = screen?.regions;
  if (!reg?.map_clip) return null;
  const pack = (r) => (frame ? { authored: r, screen: mapRect(frame, r) } : { authored: r });
  return {
    mapClip: pack(reg.map_clip),
    gametypeIcon: pack(reg.gametype_icon),
    precacheBg: pack(reg.precache_bg),
    precacheBar: pack(reg.precache_bar),
    defaultGametypeFrame: reg.gametype_default_frame ?? 1,
  };
}

export function computeCoverCrop(srcW, srcH, dstW, dstH) {
  if (!(srcW > 0 && srcH > 0 && dstW > 0 && dstH > 0)) {
    return { sx: 0, sy: 0, sw: Math.max(1, srcW || 1), sh: Math.max(1, srcH || 1) };
  }
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  if (srcAspect > dstAspect) {
    const sw = srcH * dstAspect;
    return { sx: (srcW - sw) * 0.5, sy: 0, sw, sh: srcH };
  }
  const sh = srcW / dstAspect;
  return { sx: 0, sy: (srcH - sh) * 0.5, sw: srcW, sh };
}

const FRAME_PERIOD_MS = 1000 / 60;
const DEG_TO_RAD = Math.PI / 180;

const SCREEN_TRANSITION_ALIASES = {
  in: "transition-to",
  out: "transition-from",
  "back-in": "transition-back-to",
  "back-out": "transition-back-from",
  "custom-in": "custom transition in 0",
  "custom-out": "custom transition out 0",
};

const FOCUS_TRANSITION_ALIASES = {
  "recv-focus": "control-recv-focus",
  "lost-focus": "control-lost-focus",
  activated: "indicator-activated-more-items",
  "activated-empty": "indicator-activated-no-more-items",
};

const AMBIENT_ALIASES = {
  focused: "ambient-focused",
  unfocused: "ambient-unfocused",
  "disabled-focused": "ambient-disabled-focused",
  "disabled-unfocused": "ambient-disabled-unfocused",
  "focused-alt": "ambient-focused-alt",
  "unfocused-alt": "ambient-unfocused-alt",
  "more-items": "indicator-ambient-more-items",
  "no-more-items": "indicator-ambient-no-more-items",
};

const PINNED_OUTBOUND_TRANSITIONS = new Set([
  "transition-from",
  "transition-back-from",
  "display-group-trans-out",
  "custom transition out 0",
  "custom transition out 1",
]);

// interface/c_gui_widget.cpp:1879-1893 s_animation_transform baseline
export function createIdentityTransform() {
  return {
    color: [1, 1, 1, 1],
    position: [0, 0, 0],
    scale: [1, 1],
    scaleOrigin: [0, 0],
    rotation: 0,
    rotationPivot: [0, 0],
    textureOffset: [0, 0],
    spriteSequence: null,
    spriteFrame: null,
    font: null,
  };
}

function cloneTransform(t) {
  if (!t) return createIdentityTransform();
  return {
    color: [t.color[0], t.color[1], t.color[2], t.color[3]],
    position: [t.position[0], t.position[1], t.position[2]],
    scale: [t.scale[0], t.scale[1]],
    scaleOrigin: [t.scaleOrigin[0], t.scaleOrigin[1]],
    rotation: t.rotation,
    rotationPivot: [t.rotationPivot[0], t.rotationPivot[1]],
    textureOffset: [t.textureOffset[0], t.textureOffset[1]],
    spriteSequence: t.spriteSequence,
    spriteFrame: t.spriteFrame,
    font: t.font,
  };
}

// math/function_definitions.cpp:115-276 c_function_definition::evaluate_legacy & map_to_output_range_legacy
export function evaluateAnimationFunction(fn, input) {
  if (!fn || typeof fn !== "object") return input;
  let result = 0;
  switch (fn.type) {
    case "identity":
      result = input;
      break;
    case "constant":
      result = fn.value ?? 0;
      break;
    case "transition": {
      const t = clamp(input, 0, 1);
      const base = fn.mode === 0 ? t : t * t * (3 - 2 * t);
      result = base * ((fn.m_upper ?? 1) - (fn.m_lower ?? 0)) + (fn.m_lower ?? 0);
      break;
    }
    case "linear":
      result = (fn.slope ?? 1) * input + (fn.offset ?? 0);
      break;
    case "spline": {
      const [c0, c1, c2, c3] = fn.coeffs || [0, 0, 1, 0];
      result = ((c0 * input + c1) * input + c2) * input + c3;
      break;
    }
    case "exponent": {
      const exp = fn.exponent ?? 1;
      if (Math.abs(exp) < 1e-4 || (exp < 0 && Math.abs(input) < 1e-4)) {
        result = 1;
      } else {
        const p = Math.pow(Math.max(0, input), exp);
        const lo = fn.m_lower ?? 0;
        const hi = fn.m_upper ?? 1;
        result = lo + (hi - lo) * p;
      }
      break;
    }
    case "multipart": {
      const parts = fn.parts || [];
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const ptype = part[0];
        const dmax = part[1];
        if (dmax === null || input <= dmax) {
          if (ptype === "linear") {
            result = part[2] * input + part[3];
          } else if (ptype === "spline") {
            const [c0, c1, c2, c3] = part[2];
            result = ((c0 * input + c1) * input + c2) * input + c3;
          } else if (ptype === "spline2") {
            const [c0, c1, c2, c3] = part[2];
            let v = part[4] ? (input - part[3]) / part[4] : 0;
            v = v < 0 ? -Math.pow(-v, part[5]) : Math.pow(v, part[5]);
            result = ((c0 * v + c1) * v + c2) * v + c3;
          }
          break;
        }
      }
      break;
    }
    default:
      result = input;
      break;
  }
  if (Array.isArray(fn.exclude) && fn.exclude.length === 2 && result > fn.exclude[0]) {
    result = fn.exclude[1] - fn.exclude[0] + result;
  }
  if (fn.clamp) result = clamp(result, 0, 1);
  if (!fn.constant_out) {
    const lo = fn.lower ?? 0;
    const hi = fn.upper ?? 1;
    result = lo + (hi - lo) * result;
  }
  return result;
}

// interface/c_gui_widget.cpp:1445-1521 gui_widget_get_anchor_offset
function resolveAnchorOffset(rect, anchoring, authoredX, authoredY) {
  if (anchoring > 0 && anchoring < 10 && rect) {
    const w = rect[2] - rect[0];
    const h = rect[3] - rect[1];
    const hw = w * 0.5;
    const hh = h * 0.5;
    switch (anchoring) {
      case 1:
        return [hw, hh];
      case 2:
        return [hw, 0];
      case 3:
        return [hw, h];
      case 4:
        return [0, hh];
      case 5:
        return [w, hh];
      case 6:
        return [0, 0];
      case 7:
        return [w, 0];
      case 8:
        return [w, h];
      case 9:
        return [0, h];
      default:
        break;
    }
  }
  return [authoredX, authoredY];
}

function sampleComponentTrack(track, elapsedMs) {
  const kfs = track?.keyframes;
  if (!kfs || kfs.length === 0) return null;
  const period = kfs.length > 1 ? kfs[kfs.length - 1][0] : 0x7fffffff;
  if (period <= FRAME_PERIOD_MS) return null;

  const tRaw = Math.max(0, Number(elapsedMs) || 0);
  const flags = track.flags || 0;
  const looping = (flags & 1) !== 0;
  const pingPong = !looping && (flags & 2) !== 0;
  const playOnce = !looping && !pingPong;
  const loopCount = period > 0 ? Math.floor(tRaw / period) : 0;
  const direction = pingPong ? (loopCount & 1 ? -1 : 1) : 1;
  const finished = playOnce ? loopCount >= 1 : false;
  const animTime = finished ? period : tRaw - loopCount * period;

  let i0 = 0;
  let i1 = 0;
  if (kfs.length > 1) {
    if (direction > 0) {
      if (playOnce && loopCount > 1) {
        i0 = kfs.length - 1;
        i1 = i0;
      } else {
        i0 = 0;
        i1 = 1;
        while (i1 < kfs.length - 1 && animTime > kfs[i1][0]) {
          i0++;
          i1++;
        }
      }
    } else {
      i0 = kfs.length - 1;
      i1 = i0 - 1;
      while (i1 > 0 && animTime > period - kfs[i1][0]) {
        i0--;
        i1--;
      }
    }
  }

  const kf0 = kfs[i0];
  const kf1 = kfs[i1];
  const delta = Math.abs(kf1[0] - kf0[0]);
  const timeInSeg = direction > 0 ? animTime - kf0[0] : period - animTime - kf0[0];
  const rawProgress = delta > 0 ? Math.abs(timeInSeg / delta) : 0;
  const customFn = typeof kf0[kf0.length - 1] === "object" ? kf0[kf0.length - 1] : null;
  const progress = evaluateAnimationFunction(customFn || track.fn, rawProgress);
  const dynamic = kfs.length > 1 && (!finished || !playOnce);
  return { kf0, kf1, progress, finished, looping: !playOnce, dynamic };
}

// interface/c_gui_widget.cpp:1998-2201 gui_widget_apply_animation_state
export function evaluateAnimationClip(meta, clipRef, elapsedMs = 0, options = {}) {
  const clip = typeof clipRef === "string" ? meta?.animations?.clips?.[clipRef] : clipRef;
  const transform = cloneTransform(options.base);
  if (!clip) {
    return { transform, finished: true, activeComponents: 0, durationMs: 0, looping: false, dynamic: false };
  }
  const combine = Boolean(options.combine);
  const rect = options.rect || null;
  let activeComponents = 0;
  let allFinished = true;
  let anyLooping = false;
  let anyDynamic = false;

  const colorSample = sampleComponentTrack(clip.color, elapsedMs);
  if (colorSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = colorSample;
    for (let c = 0; c < 4; c++) {
      const v = (kf1[c + 1] - kf0[c + 1]) * progress + kf0[c + 1];
      transform.color[c] = clamp(v * (combine ? transform.color[c] : 1), 0, 1);
    }
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const posSample = sampleComponentTrack(clip.position, elapsedMs);
  if (posSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = posSample;
    for (let c = 0; c < 3; c++) {
      const v = (kf1[c + 1] - kf0[c + 1]) * progress + kf0[c + 1];
      transform.position[c] = v + (combine ? transform.position[c] : 0);
    }
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const scaleSample = sampleComponentTrack(clip.scale, elapsedMs);
  if (scaleSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = scaleSample;
    transform.scale[0] = ((kf1[1] - kf0[1]) * progress + kf0[1]) * (combine ? transform.scale[0] : 1);
    transform.scale[1] = ((kf1[2] - kf0[2]) * progress + kf0[2]) * (combine ? transform.scale[1] : 1);
    const [sox0, soy0] = resolveAnchorOffset(rect, kf0[3], kf0[4], kf0[5]);
    const [sox1, soy1] = resolveAnchorOffset(rect, kf1[3], kf1[4], kf1[5]);
    transform.scaleOrigin[0] = (sox1 - sox0) * progress + sox0 + (combine ? transform.scaleOrigin[0] : 0);
    transform.scaleOrigin[1] = (soy1 - soy0) * progress + soy0 + (combine ? transform.scaleOrigin[1] : 0);
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const rotSample = sampleComponentTrack(clip.rotation, elapsedMs);
  if (rotSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = rotSample;
    const deg = (kf1[1] - kf0[1]) * progress + kf0[1] + (combine ? transform.rotation / DEG_TO_RAD : 0);
    transform.rotation = deg * DEG_TO_RAD;
    const [rox0, roy0] = resolveAnchorOffset(rect, kf0[2], kf0[3], kf0[4]);
    const [rox1, roy1] = resolveAnchorOffset(rect, kf1[2], kf1[3], kf1[4]);
    transform.rotationPivot[0] = (rox1 - rox0) * progress + rox0 + (combine ? transform.rotationPivot[0] : 0);
    transform.rotationPivot[1] = (roy1 - roy0) * progress + roy0 + (combine ? transform.rotationPivot[1] : 0);
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const texSample = sampleComponentTrack(clip.texture, elapsedMs);
  if (texSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = texSample;
    transform.textureOffset[0] = (kf1[1] - kf0[1]) * progress + kf0[1] + (combine ? transform.textureOffset[0] : 0);
    transform.textureOffset[1] = (kf1[2] - kf0[2]) * progress + kf0[2] + (combine ? transform.textureOffset[1] : 0);
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const spriteSample = sampleComponentTrack(clip.sprite, elapsedMs);
  if (spriteSample) {
    const { kf0, kf1, progress, finished, looping, dynamic } = spriteSample;
    transform.spriteSequence = Math.trunc((kf1[1] - kf0[1]) * progress + 0.5) + kf0[1];
    transform.spriteFrame = Math.trunc((kf1[2] - kf0[2]) * progress + 0.5) + kf0[2];
    activeComponents++;
    allFinished = allFinished && finished;
    anyLooping = anyLooping || looping;
    anyDynamic = anyDynamic || dynamic;
  }

  const fontSample = sampleComponentTrack(clip.font, elapsedMs);
  if (fontSample) {
    transform.font = clamp(fontSample.kf0[1], 0, 10);
    activeComponents++;
    allFinished = allFinished && fontSample.finished;
    anyLooping = anyLooping || fontSample.looping;
    anyDynamic = anyDynamic || fontSample.dynamic;
  }

  return {
    transform,
    finished: activeComponents === 0 ? true : allFinished,
    activeComponents,
    durationMs: clip.duration_ms || 0,
    looping: anyLooping,
    dynamic: anyDynamic,
  };
}

// interface/c_gui_widget.cpp:733-850 c_gui_widget::animate
export function evaluateWidgetAnimation(meta, collectionRef, state = {}, rect = null) {
  const col =
    typeof collectionRef === "string"
      ? meta?.animations?.collections?.[collectionRef]
      : collectionRef;
  let transform = createIdentityTransform();
  if (!col) {
    return {
      transform,
      screenActive: false,
      focusActive: false,
      ambientActive: false,
      needsRedraw: false,
    };
  }

  const screenSlot = state.screenTransition
    ? SCREEN_TRANSITION_ALIASES[state.screenTransition] || state.screenTransition
    : null;
  const focusSlot = state.focusTransition
    ? FOCUS_TRANSITION_ALIASES[state.focusTransition] || state.focusTransition
    : null;
  const ambientSlot = state.ambient
    ? AMBIENT_ALIASES[state.ambient] || state.ambient
    : null;

  let screenActive = false;
  let focusActive = false;
  let ambientActive = false;
  let needsRedraw = false;

  if (screenSlot && col[screenSlot]) {
    const res = evaluateAnimationClip(meta, col[screenSlot], state.screenElapsedMs ?? 0, {
      rect,
      combine: false,
    });
    const pinned = PINNED_OUTBOUND_TRANSITIONS.has(screenSlot);
    if (!res.finished || pinned) {
      transform = res.transform;
      screenActive = true;
      if (!res.finished && res.dynamic) needsRedraw = true;
    }
  }

  const savedAfterScreen = cloneTransform(transform);
  if (focusSlot && col[focusSlot]) {
    const res = evaluateAnimationClip(meta, col[focusSlot], state.focusElapsedMs ?? 0, {
      rect,
      combine: screenActive,
      base: savedAfterScreen,
    });
    if (!res.finished) {
      transform = res.transform;
      focusActive = true;
      if (res.dynamic) needsRedraw = true;
    }
  }

  if (!focusActive && ambientSlot && col[ambientSlot]) {
    const res = evaluateAnimationClip(meta, col[ambientSlot], state.ambientElapsedMs ?? 0, {
      rect,
      combine: screenActive,
      base: savedAfterScreen,
    });
    transform = res.transform;
    ambientActive = true;
    if (res.dynamic) needsRedraw = true;
  }

  return { transform, screenActive, focusActive, ambientActive, needsRedraw };
}

export function getScreenTransitionDuration(meta, screenKey, transition = "transition-to") {
  const screen = meta?.screens?.[screenKey];
  const anims = meta?.animations;
  if (!screen || !anims) return 0;
  const slot = SCREEN_TRANSITION_ALIASES[transition] || transition;
  const refs = new Set();
  const collect = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.anim_ref === "string" && obj.anim_ref) refs.add(obj.anim_ref);
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) collect(obj[i]);
      return;
    }
    for (const v of Object.values(obj)) collect(v);
  };
  collect(screen);
  for (const list of Object.values(screen.lists || {})) {
    if (list.skin && meta.skins?.[list.skin]) collect(meta.skins[list.skin]);
  }
  let maxMs = 0;
  for (const ref of refs) {
    const clipKey = anims.collections?.[ref]?.[slot];
    const clip = clipKey ? anims.clips?.[clipKey] : null;
    if (clip && clip.duration_ms > maxMs) maxMs = clip.duration_ms;
  }
  return maxMs;
}

// interface/c_gui_widget.cpp:1112-1142 & interface/gui_animation.cpp:33-55
export function applyTransformToRect(authoredRect, transform) {
  if (!transform) return authoredRect;
  const [x0, y0, x1, y1] = authoredRect;
  const [sx, sy] = transform.scale || [1, 1];
  const [sox, soy] = transform.scaleOrigin || [0, 0];
  const [dx, dy] = transform.position || [0, 0];
  let rx0 = x0;
  let ry0 = y0;
  let rx1 = x1;
  let ry1 = y1;
  if (sx !== 1 || sy !== 1) {
    const cx = x0 + sox;
    const cy = y0 + soy;
    rx0 = cx + (x0 - cx) * sx;
    ry0 = cy + (y0 - cy) * sy;
    rx1 = cx + (x1 - cx) * sx;
    ry1 = cy + (y1 - cy) * sy;
  }
  return [rx0 + dx, ry0 + dy, rx1 + dx, ry1 + dy];
}

// interface/c_gui_text_widget.cpp:239-245
export function applyColorTransform(meta, baseColorSpec, transformColor) {
  const base = resolveColor(meta, baseColorSpec, 1);
  if (!transformColor) return base;
  const r = clamp(Math.round(base.r * transformColor[1]), 0, 255);
  const g = clamp(Math.round(base.g * transformColor[2]), 0, 255);
  const b = clamp(Math.round(base.b * transformColor[3]), 0, 255);
  const a = clamp(base.a * transformColor[0], 0, 1);
  return { r, g, b, a, css: `rgba(${r},${g},${b},${+a.toFixed(4)})` };
}

function findScreenWidget(screen, kind, predicate) {
  for (const g of screen?.groups || []) {
    for (const w of g[kind] || []) {
      if (predicate(w)) return w;
    }
  }
  return null;
}

function hasLobbyAnimationState(state) {
  return Boolean(
    state &&
      (state.animate === true ||
        state.transition != null ||
        state.transitionElapsedMs != null ||
        state.focusElapsedMs != null ||
        state.prevFocusedIndex != null ||
        state.focusLostElapsedMs != null ||
        state.rosterFocusElapsedMs != null ||
        state.prevRosterFocusedIndex != null ||
        state.rosterFocusLostElapsedMs != null)
  );
}

function hasForgeAnimationState(state) {
  return Boolean(
    state &&
      (state.animate === true ||
        state.transition != null ||
        state.transitionElapsedMs != null ||
        state.focusElapsedMs != null ||
        state.prevFocusedSlot != null ||
        state.focusLostElapsedMs != null ||
        state.prevArrowElapsedMs != null ||
        state.nextArrowElapsedMs != null)
  );
}

export class MenuSkin {
  constructor(meta = null, atlas = null, options = {}) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    this._createSurface =
      typeof options.createSurface === "function"
        ? options.createSurface
        : typeof globalThis.OffscreenCanvas === "function"
          ? (w, h) => new globalThis.OffscreenCanvas(w, h)
          : null;
    this._tintCache = new Map();
    if (meta && atlas) this.load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta;
    this.atlas = atlas;
    this._tintCache.clear();
    this.ready = Boolean(meta && atlas && meta.format === MENU_SKIN_FORMAT);
  }

  dispose() {
    this._tintCache.clear();
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.ready = false;
  }

  getScreen(screenKey) {
    return this.meta?.screens?.[screenKey] || null;
  }

  frame(vw, vh) {
    return computeMenuFrame(this.meta, vw, vh);
  }

  mapRect(frame, rect) {
    return mapRect(frame, rect);
  }

  _getTintedSurface(spriteKey, rect, tint, alphaOnly) {
    if (!this._createSurface) return null;
    const cacheKey = `${spriteKey}|${tint.r},${tint.g},${tint.b}|${alphaOnly ? 1 : 0}`;
    const cached = this._tintCache.get(cacheKey);
    if (cached) return cached;
    const [rx, ry, rw, rh] = rect;
    const surf = this._createSurface(rw, rh);
    const sctx = surf?.getContext?.("2d");
    if (!sctx) return null;
    sctx.clearRect(0, 0, rw, rh);
    sctx.drawImage(this.atlas, rx, ry, rw, rh, 0, 0, rw, rh);
    sctx.globalCompositeOperation = alphaOnly ? "source-in" : "multiply";
    sctx.fillStyle = `rgb(${tint.r},${tint.g},${tint.b})`;
    sctx.fillRect(0, 0, rw, rh);
    if (!alphaOnly) {
      sctx.globalCompositeOperation = "destination-in";
      sctx.drawImage(this.atlas, rx, ry, rw, rh, 0, 0, rw, rh);
    }
    sctx.globalCompositeOperation = "source-over";
    if (this._tintCache.size > 128) this._tintCache.clear();
    this._tintCache.set(cacheKey, surf);
    return surf;
  }

  // interface/c_gui_bitmap_widget.cpp:494-759 quad draw with blend method, tint, alpha, and crop
  drawSprite(ctx, frame, spriteKey, authoredRect, options = {}) {
    if (!this.ready || !spriteKey) return false;
    const atlasRect = this.meta.rects?.[spriteKey];
    if (!atlasRect) return false;
    const [rx, ry, rw, rh] = atlasRect;
    const spriteMeta = this.meta.sprites?.[spriteKey];

    const tx = options.transform || null;
    let targetRect = authoredRect;
    if (targetRect[2] <= targetRect[0] || targetRect[3] <= targetRect[1]) {
      targetRect = [targetRect[0], targetRect[1], targetRect[0] + rw, targetRect[1] + rh];
    }
    if (tx) {
      targetRect = applyTransformToRect(targetRect, tx);
    }
    const dst = options.fullBleed
      ? { x: 0, y: 0, w: frame.vw, h: frame.vh }
      : mapRect(frame, targetRect);
    if (!(dst.w > 0 && dst.h > 0)) return false;

    const crop = options.sourceCrop || null;
    const fracX0 = clamp(crop?.x0 ?? 0, 0, 1);
    const fracY0 = clamp(crop?.y0 ?? 0, 0, 1);
    const fracX1 = clamp(crop?.x1 ?? 1, fracX0, 1);
    const fracY1 = clamp(crop?.y1 ?? 1, fracY0, 1);
    if (fracX1 <= fracX0 || fracY1 <= fracY0) return false;

    const sw = rw * (fracX1 - fracX0);
    const sh = rh * (fracY1 - fracY0);
    const dw = dst.w * (fracX1 - fracX0);
    const dh = dst.h * (fracY1 - fracY0);
    const dx = dst.x + dst.w * fracX0;
    const dy = dst.y + dst.h * fracY0;

    let tint = options.tint ? resolveColor(this.meta, options.tint, 1) : null;
    const txColor = tx?.color || null;
    if (txColor && (txColor[1] < 1 || txColor[2] < 1 || txColor[3] < 1)) {
      const base = tint || { r: 255, g: 255, b: 255, a: 1 };
      tint = resolveColor(
        this.meta,
        [base.r * txColor[1], base.g * txColor[2], base.b * txColor[3], base.a],
        1
      );
    }
    const needsRgbTint = Boolean(tint && (tint.r < 255 || tint.g < 255 || tint.b < 255));
    const alpha = clamp((options.alpha ?? 1) * (tint ? tint.a : 1) * (txColor ? txColor[0] : 1), 0, 1);
    if (alpha <= 0) return false;

    ctx.save();
    ctx.globalAlpha *= alpha;
    if (options.blend) {
      ctx.globalCompositeOperation = resolveBlendOp(options.blend);
    }
    if (options.clipRect) {
      const clipAuthored = tx ? applyTransformToRect(options.clipRect, tx) : options.clipRect;
      const c = mapRect(frame, clipAuthored);
      ctx.beginPath();
      ctx.rect(c.x, c.y, c.w, c.h);
      ctx.clip();
    }
    if (tx && Math.abs(tx.rotation) > 1e-6) {
      const pivot = mapPoint(
        frame,
        targetRect[0] + tx.rotationPivot[0],
        targetRect[1] + tx.rotationPivot[1]
      );
      ctx.translate(pivot.x, pivot.y);
      ctx.rotate(tx.rotation);
      ctx.translate(-pivot.x, -pivot.y);
    }

    const tintedSurf = needsRgbTint
      ? this._getTintedSurface(spriteKey, atlasRect, tint, Boolean(spriteMeta?.alpha_only))
      : null;

    if (tintedSurf) {
      ctx.drawImage(tintedSurf, rw * fracX0, rh * fracY0, sw, sh, dx, dy, dw, dh);
    } else {
      ctx.drawImage(this.atlas, rx + rw * fracX0, ry + rh * fracY0, sw, sh, dx, dy, dw, dh);
    }

    ctx.restore();
    return true;
  }

  drawPregameLobby(ctx, vw, vh, state = {}) {
    if (!this.ready) return null;
    const screenKey = state.mode === "mapeditor" ? "pregame_lobby_mapeditor" : "pregame_lobby_multiplayer";
    const screen = this.getScreen(screenKey);
    if (!screen) return null;
    const frame = this.frame(vw, vh);
    const reg = screen.regions;
    const useAnim = hasLobbyAnimationState(state) && Boolean(this.meta.animations);
    const screenTransition = useAnim ? state.transition || null : null;
    const screenElapsedMs = useAnim ? Number(state.transitionElapsedMs) || 0 : 0;
    let animating = false;
    const regionAnimations = useAnim ? {} : null;

    const evalRegion = (animRef, rect, extra = {}) => {
      const res = evaluateWidgetAnimation(
        this.meta,
        animRef,
        { screenTransition, screenElapsedMs, ...extra },
        rect
      );
      if (res.needsRedraw) animating = true;
      return res;
    };

    const packRegionAnim = (rect, res) => {
      const authored = applyTransformToRect(rect, res.transform);
      return {
        authored,
        screen: mapRect(frame, authored),
        alpha: res.transform.color[0],
        transform: res.transform,
      };
    };

    const chWidget = useAnim
      ? findScreenWidget(screen, "bitmaps", (w) => w.name === "channel" && !w.blur)
      : null;
    const chRes = useAnim ? evalRegion(chWidget?.anim_ref, reg.channel) : null;
    this.drawSprite(ctx, frame, "channel_ui", reg.channel, {
      blend: "alpha_blend",
      transform: chRes?.transform,
    });
    if (useAnim) regionAnimations.channel = packRegionAnim(reg.channel, chRes);

    const mapClip = computeMapClipRect(this.meta, screenKey, frame);
    const mapWidget = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.name === "map_image") : null;
    const mapRes = useAnim ? evalRegion(mapWidget?.anim_ref, reg.map_clip) : null;
    if (useAnim) regionAnimations.map_clip = packRegionAnim(reg.map_clip, mapRes);

    if (state.mapImage && state.mapImage.width > 0 && state.mapImage.height > 0) {
      const mapAlpha = mapRes ? mapRes.transform.color[0] : 1;
      const dst = mapRes ? regionAnimations.map_clip.screen : mapClip.mapClip.screen;
      if (mapAlpha > 0 && dst.w > 0 && dst.h > 0) {
        const crop = computeCoverCrop(state.mapImage.width, state.mapImage.height, dst.w, dst.h);
        ctx.save();
        if (mapAlpha < 1) ctx.globalAlpha *= mapAlpha;
        ctx.beginPath();
        ctx.rect(dst.x, dst.y, dst.w, dst.h);
        ctx.clip();
        ctx.drawImage(state.mapImage, crop.sx, crop.sy, crop.sw, crop.sh, dst.x, dst.y, dst.w, dst.h);
        ctx.restore();
      }
    } else {
      this.drawSprite(ctx, frame, "nightmap_background_ui", reg.map_clip, {
        blend: "alpha_blend",
        transform: mapRes?.transform,
      });
    }

    const progress = clamp(Number(state.progress) || 0, 0, 1);
    if (progress > 0) {
      const preBgW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === "black_10") : null;
      const preBarW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === "progress_ui") : null;
      const preBgRes = useAnim ? evalRegion(preBgW?.anim_ref, reg.precache_bg) : null;
      const preBarRes = useAnim ? evalRegion(preBarW?.anim_ref, reg.precache_bar) : null;
      this.drawSprite(ctx, frame, "black_10", reg.precache_bg, {
        blend: "alpha_blend",
        transform: preBgRes?.transform,
      });
      this.drawSprite(ctx, frame, "progress_ui", reg.precache_bar, {
        blend: "additive",
        sourceCrop: { x0: 0, y0: 0, x1: progress, y1: 1 },
        transform: preBarRes?.transform,
      });
    }

    const gtKey =
      typeof state.gametype === "string"
        ? this.meta.gametype_sprites?.[state.gametype] || `gametype_${reg.gametype_default_frame}`
        : Number.isInteger(state.gametype)
          ? `gametype_${clamp(state.gametype, 0, 11)}`
          : `gametype_${reg.gametype_default_frame}`;
    const gtWidget = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.name === "gametype_image") : null;
    const gtRes = useAnim ? evalRegion(gtWidget?.anim_ref, reg.gametype_icon) : null;
    this.drawSprite(ctx, frame, gtKey, reg.gametype_icon, {
      blend: "alpha_blend",
      transform: gtRes?.transform,
    });
    if (useAnim) regionAnimations.gametype_icon = packRegionAnim(reg.gametype_icon, gtRes);

    const lobbyList = screen.lists.lobby_list;
    const focusedIndex = Number.isInteger(state.focusedIndex) ? state.focusedIndex : -1;
    const hasFocusLostTime = useAnim && Number.isFinite(state.focusLostElapsedMs);
    const prevFocusedIndex =
      hasFocusLostTime && Number.isInteger(state.prevFocusedIndex) ? state.prevFocusedIndex : -1;
    const focusElapsedMs = useAnim ? Number(state.focusElapsedMs) || 0 : 0;
    const focusLostElapsedMs = hasFocusLostTime ? state.focusLostElapsedMs : 0;
    const lobbyItems = [];
    for (let i = 0; i < lobbyList.visible_count; i++) {
      const focused = i === focusedIndex;
      const item = computeListItemRects(this.meta, screenKey, "lobby_list", i, { frame, focused });
      if (useAnim && item?.bar) {
        const lostFocus = !focused && i === prevFocusedIndex;
        const barRes = evalRegion(item.bar.anim_ref, item.bar.authored, {
          focusTransition: lostFocus ? "control-lost-focus" : null,
          focusElapsedMs: lostFocus ? focusLostElapsedMs : 0,
          ambient: focused ? "ambient-focused" : "ambient-unfocused",
          ambientElapsedMs: focused ? focusElapsedMs : 0,
        });
        if (barRes.transform.color[0] > 0) {
          const focusStyle = resolveFocusState(this.meta, "lobby_item", "focused");
          this.drawSprite(ctx, frame, focusStyle.bar_sprite, item.bar.authored, {
            alpha: focusStyle.bar_alpha,
            blend: "alpha_blend",
            transform: barRes.transform,
          });
        }
        const textWidget = item.texts.name || Object.values(item.texts)[0];
        const textRes = textWidget
          ? evalRegion(textWidget.anim_ref, textWidget.authored, {
              ambient: focused ? "ambient-focused" : "ambient-unfocused",
              ambientElapsedMs: focused ? focusElapsedMs : 0,
            })
          : null;
        const animBarAuthored = applyTransformToRect(item.bar.authored, barRes.transform);
        item.animation = {
          authored: animBarAuthored,
          screen: mapRect(frame, animBarAuthored),
          barAlpha: barRes.transform.color[0],
          alpha: textRes ? textRes.transform.color[0] : barRes.transform.color[0],
          textColor: textRes
            ? applyColorTransform(this.meta, textWidget.color || "default_text", textRes.transform.color)
            : null,
          barTransform: barRes.transform,
          textTransform: textRes ? textRes.transform : null,
        };
      } else if (focused && item?.bar) {
        const focusStyle = resolveFocusState(this.meta, "lobby_item", "focused");
        this.drawSprite(ctx, frame, focusStyle.bar_sprite, item.bar.authored, {
          alpha: focusStyle.bar_alpha,
          blend: "alpha_blend",
        });
      }
      lobbyItems.push(item);
    }

    const rosterRows = Array.isArray(state.roster) ? state.roster : [];
    const rosterList = screen.lists.roster;
    const rosterFocused = Number.isInteger(state.rosterFocusedIndex) ? state.rosterFocusedIndex : -1;
    const hasRosterFocusTime = useAnim && Number.isFinite(state.rosterFocusElapsedMs);
    const hasRosterLostTime = useAnim && Number.isFinite(state.rosterFocusLostElapsedMs);
    const prevRosterFocused =
      hasRosterLostTime && Number.isInteger(state.prevRosterFocusedIndex)
        ? state.prevRosterFocusedIndex
        : -1;
    const rosterFocusElapsedMs = hasRosterFocusTime ? state.rosterFocusElapsedMs : 0;
    const rosterFocusLostElapsedMs = hasRosterLostTime ? state.rosterFocusLostElapsedMs : 0;
    const rosterItems = [];
    const maxRows = Math.min(rosterRows.length, rosterList.visible_count);
    for (let i = 0; i < maxRows; i++) {
      const row = rosterRows[i] || {};
      const focused = i === rosterFocused;
      const recvFocus = focused && hasRosterFocusTime;
      const lostFocus = !focused && i === prevRosterFocused;
      const item = computeListItemRects(this.meta, screenKey, "roster", i, { frame, focused });
      const tint = this._resolveRosterTint(row);
      const barWidget = focused ? item.bitmaps.base_color_hilite : item.bitmaps.base_color;
      const trayWidget = focused ? item.bitmaps.rank_tray_hilite : item.bitmaps.rank_tray;
      const rosterState = {
        focusTransition: recvFocus
          ? "control-recv-focus"
          : lostFocus
            ? "control-lost-focus"
            : null,
        focusElapsedMs: recvFocus ? rosterFocusElapsedMs : lostFocus ? rosterFocusLostElapsedMs : 0,
        ambient: focused ? "ambient-focused" : "ambient-unfocused",
        ambientElapsedMs: focused ? rosterFocusElapsedMs : 0,
      };
      const barRes = useAnim && barWidget ? evalRegion(barWidget.anim_ref, barWidget.authored, rosterState) : null;
      if (barWidget) {
        this.drawSprite(ctx, frame, barWidget.sprite, barWidget.authored, {
          tint,
          blend: barWidget.blend,
          transform: barRes?.transform,
        });
      }
      if (trayWidget && row.showRankTray !== false) {
        const trayRes = useAnim ? evalRegion(trayWidget.anim_ref, trayWidget.authored, rosterState) : null;
        this.drawSprite(ctx, frame, trayWidget.sprite, trayWidget.authored, {
          blend: trayWidget.blend,
          transform: trayRes?.transform,
        });
      }
      if (row.partySize > 0 && item.bitmaps.party_bar_player) {
        const pbKey = `partybar_${clamp(row.partySize - 1, 0, 3)}`;
        const pbRes = useAnim
          ? evalRegion(item.bitmaps.party_bar_player.anim_ref, item.bitmaps.party_bar_player.authored)
          : null;
        this.drawSprite(ctx, frame, pbKey, item.bitmaps.party_bar_player.authored, {
          blend: "alpha_blend",
          transform: pbRes?.transform,
        });
      }
      if (useAnim && barWidget && barRes) {
        const nameWidget = focused ? item.texts.name_hilite : item.texts.name;
        const nameRes = nameWidget ? evalRegion(nameWidget.anim_ref, nameWidget.authored, rosterState) : null;
        const animBarAuthored = applyTransformToRect(barWidget.authored, barRes.transform);
        const animNameAuthored =
          nameWidget && nameRes ? applyTransformToRect(nameWidget.authored, nameRes.transform) : null;
        item.animation = {
          authored: animBarAuthored,
          screen: mapRect(frame, animBarAuthored),
          alpha: barRes.transform.color[0],
          transform: barRes.transform,
          nameScreen: animNameAuthored ? mapRect(frame, animNameAuthored) : null,
          nameAlpha: nameRes ? nameRes.transform.color[0] : barRes.transform.color[0],
          nameTransform: nameRes ? nameRes.transform : null,
        };
      }
      rosterItems.push(item);
    }

    if (useAnim) {
      const regionTextMap = [
        ["title", (w) => w.name === "title"],
        ["players_in_game", (w) => w.name === "players_in_game"],
        [
          "game_name",
          (w) => w.name === "multiplayer_game_name" || w.name === "mapeditor_map_name",
        ],
        ["lobby_status", (w) => w.name === "lobby_status"],
        ["change_teams", (w) => w.name === "change_teams"],
      ];
      for (const [rKey, pred] of regionTextMap) {
        if (!reg[rKey]) continue;
        const tw = findScreenWidget(screen, "texts", pred);
        regionAnimations[rKey] = packRegionAnim(reg[rKey], evalRegion(tw?.anim_ref, reg[rKey]));
      }
      const bk =
        screen.button_keys?.pregame_lobby_offline ||
        Object.values(screen.button_keys || {})[0];
      if (reg.button_key) {
        const bkAnimRef = bk?.texts?.[0]?.anim_ref || bk?.anim_ref || chWidget?.anim_ref;
        regionAnimations.button_key = packRegionAnim(
          reg.button_key,
          evalRegion(bkAnimRef, reg.button_key)
        );
      }
      if (reg.lobby_list) {
        const llSkin = this.meta.skins?.[lobbyList.skin];
        const llAnimRef = llSkin?.texts?.[0]?.anim_ref || lobbyList.anim_ref || chWidget?.anim_ref;
        regionAnimations.lobby_list = packRegionAnim(reg.lobby_list, evalRegion(llAnimRef, reg.lobby_list));
      }
      if (reg.roster) {
        const rlSkin = this.meta.skins?.[rosterList.skin];
        const rlAnimRef = rlSkin?.bitmaps?.[0]?.anim_ref || rosterList.anim_ref;
        regionAnimations.roster = packRegionAnim(reg.roster, evalRegion(rlAnimRef, reg.roster));
      }
      return {
        frame,
        screenKey,
        regions: reg,
        mapClip,
        lobbyItems,
        rosterItems,
        animating,
        transitionDurationMs: getScreenTransitionDuration(
          this.meta,
          screenKey,
          screenTransition || "transition-to"
        ),
        regionAnimations,
      };
    }

    return { frame, screenKey, regions: reg, mapClip, lobbyItems, rosterItems };
  }

  _resolveRosterTint(row) {
    if (row.tint) return row.tint;
    const tints = this.meta?.colors?.tints;
    if (Number.isInteger(row.teamIndex) && tints?.bitmap_team?.length) {
      return tints.bitmap_team[clamp(row.teamIndex, 0, tints.bitmap_team.length - 1)];
    }
    if (Number.isInteger(row.colorIndex) && tints?.bitmap_player?.length) {
      return tints.bitmap_player[clamp(row.colorIndex, 0, tints.bitmap_player.length - 1)];
    }
    return tints?.bitmap_player?.[0] || [80, 96, 128, 1];
  }

  drawForgeMenu(ctx, vw, vh, state = {}) {
    if (!this.ready) return null;
    const screenKey = state.splitscreen
      ? "sandbox_object_creation_menu_splitscreen"
      : "sandbox_object_creation_menu";
    const screen = this.getScreen(screenKey);
    if (!screen) return null;
    const frame = this.frame(vw, vh);
    const reg = screen.regions;
    const useAnim = hasForgeAnimationState(state) && Boolean(this.meta.animations);
    const screenTransition = useAnim ? state.transition || null : null;
    const screenElapsedMs = useAnim ? Number(state.transitionElapsedMs) || 0 : 0;
    let animating = false;
    const regionAnimations = useAnim ? {} : null;

    const evalRegion = (animRef, rect, extra = {}) => {
      const res = evaluateWidgetAnimation(
        this.meta,
        animRef,
        { screenTransition, screenElapsedMs, ...extra },
        rect
      );
      if (res.needsRedraw) animating = true;
      return res;
    };

    const packRegionAnim = (rect, res) => {
      const authored = applyTransformToRect(rect, res.transform);
      return {
        authored,
        screen: mapRect(frame, authored),
        alpha: res.transform.color[0],
        transform: res.transform,
      };
    };

    const winSprite = state.splitscreen ? "splitscreen_bkd_ui" : "window_bkd_ui";
    const winW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === winSprite) : null;
    const hdrW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === "black_bar") : null;
    const colBgW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === "black_75") : null;
    const colLnW = useAnim ? findScreenWidget(screen, "bitmaps", (w) => w.sprite === "line_ui") : null;

    const winRes = useAnim ? evalRegion(winW?.anim_ref, reg.window) : null;
    const hdrRes = useAnim ? evalRegion(hdrW?.anim_ref, reg.header_bar) : null;
    const colBgRes = useAnim ? evalRegion(colBgW?.anim_ref, reg.columns_bg) : null;
    const colLnRes = useAnim ? evalRegion(colLnW?.anim_ref, reg.columns_line) : null;

    this.drawSprite(ctx, frame, winSprite, reg.window, {
      blend: "alpha_blend",
      transform: winRes?.transform,
    });
    this.drawSprite(ctx, frame, "black_bar", reg.header_bar, {
      blend: "alpha_blend",
      transform: hdrRes?.transform,
    });
    this.drawSprite(ctx, frame, "black_75", reg.columns_bg, {
      blend: "alpha_blend",
      transform: colBgRes?.transform,
    });
    this.drawSprite(ctx, frame, "line_ui", reg.columns_line, {
      blend: "alpha_blend",
      transform: colLnRes?.transform,
    });

    const listName =
      state.category && screen.lists[state.category] ? state.category : "category_weapons";
    const objList = screen.lists[listName];
    const focusedSlot = Number.isInteger(state.focusedSlot) ? state.focusedSlot : -1;
    const hasFocusLostTime = useAnim && Number.isFinite(state.focusLostElapsedMs);
    const prevFocusedSlot =
      hasFocusLostTime && Number.isInteger(state.prevFocusedSlot) ? state.prevFocusedSlot : -1;
    const focusElapsedMs = useAnim ? Number(state.focusElapsedMs) || 0 : 0;
    const focusLostElapsedMs = hasFocusLostTime ? state.focusLostElapsedMs : 0;
    const listItems = [];
    for (let i = 0; i < objList.visible_count; i++) {
      const focused = i === focusedSlot;
      const item = computeListItemRects(this.meta, screenKey, listName, i, { frame, focused });
      if (useAnim && item?.bar) {
        const lostFocus = !focused && i === prevFocusedSlot;
        const barRes = evalRegion(item.bar.anim_ref, item.bar.authored, {
          focusTransition: lostFocus ? "control-lost-focus" : null,
          focusElapsedMs: lostFocus ? focusLostElapsedMs : 0,
          ambient: focused ? "ambient-focused" : "ambient-unfocused",
          ambientElapsedMs: focused ? focusElapsedMs : 0,
        });
        if (barRes.transform.color[0] > 0) {
          const focusStyle = resolveFocusState(this.meta, "forge_item", "focused");
          this.drawSprite(ctx, frame, focusStyle.bar_sprite, item.bar.authored, {
            alpha: focusStyle.bar_alpha,
            blend: "alpha_blend",
            transform: barRes.transform,
          });
        }
        const textWidget = item.texts.name || Object.values(item.texts)[0];
        const textRes = textWidget
          ? evalRegion(textWidget.anim_ref, textWidget.authored, {
              ambient: focused ? "ambient-focused" : "ambient-unfocused",
              ambientElapsedMs: focused ? focusElapsedMs : 0,
            })
          : null;
        const animBarAuthored = applyTransformToRect(item.bar.authored, barRes.transform);
        item.animation = {
          authored: animBarAuthored,
          screen: mapRect(frame, animBarAuthored),
          barAlpha: barRes.transform.color[0],
          alpha: textRes ? textRes.transform.color[0] : barRes.transform.color[0],
          textColor: textRes
            ? applyColorTransform(this.meta, textWidget.color || "default_text", textRes.transform.color)
            : null,
          barTransform: barRes.transform,
          textTransform: textRes ? textRes.transform : null,
        };
      } else if (focused && item?.bar) {
        const focusStyle = resolveFocusState(this.meta, "forge_item", "focused");
        this.drawSprite(ctx, frame, focusStyle.bar_sprite, item.bar.authored, {
          alpha: focusStyle.bar_alpha,
          blend: "alpha_blend",
        });
      }
      listItems.push(item);
    }

    if (state.hasPrev && objList.prev_arrow) {
      const prevActivated = useAnim && Number.isFinite(state.prevArrowElapsedMs);
      const prevRes = useAnim
        ? evalRegion(objList.prev_arrow.anim_ref, objList.prev_arrow.rect, {
            focusTransition: prevActivated ? "indicator-activated-more-items" : null,
            focusElapsedMs: prevActivated ? state.prevArrowElapsedMs : 0,
            ambient: "indicator-ambient-more-items",
          })
        : null;
      this.drawSprite(ctx, frame, objList.prev_arrow.sprite, objList.prev_arrow.rect, {
        blend: objList.prev_arrow.blend,
        transform: prevRes?.transform,
      });
      if (useAnim) regionAnimations.prev_arrow = packRegionAnim(objList.prev_arrow.rect, prevRes);
    }
    if (state.hasNext && objList.next_arrow) {
      const nextActivated = useAnim && Number.isFinite(state.nextArrowElapsedMs);
      const nextRes = useAnim
        ? evalRegion(objList.next_arrow.anim_ref, objList.next_arrow.rect, {
            focusTransition: nextActivated ? "indicator-activated-more-items" : null,
            focusElapsedMs: nextActivated ? state.nextArrowElapsedMs : 0,
            ambient: "indicator-ambient-more-items",
          })
        : null;
      this.drawSprite(ctx, frame, objList.next_arrow.sprite, objList.next_arrow.rect, {
        blend: objList.next_arrow.blend,
        transform: nextRes?.transform,
      });
      if (useAnim) regionAnimations.next_arrow = packRegionAnim(objList.next_arrow.rect, nextRes);
    }

    const baseOut = {
      frame,
      screenKey,
      regions: reg,
      listItems,
      prevArrow: objList.prev_arrow ? mapRect(frame, objList.prev_arrow.rect) : null,
      nextArrow: objList.next_arrow ? mapRect(frame, objList.next_arrow.rect) : null,
    };

    if (useAnim) {
      regionAnimations.window = packRegionAnim(reg.window, winRes);
      regionAnimations.header_bar = packRegionAnim(reg.header_bar, hdrRes);
      regionAnimations.columns_bg = packRegionAnim(reg.columns_bg, colBgRes);
      regionAnimations.columns_line = packRegionAnim(reg.columns_line, colLnRes);
      const catSkin = this.meta.skins?.[screen.lists?.category?.skin];
      const catAnimRef = catSkin?.texts?.[0]?.anim_ref || winW?.anim_ref;
      if (reg.category_title) {
        regionAnimations.category_title = packRegionAnim(
          reg.category_title,
          evalRegion(catAnimRef, reg.category_title)
        );
      }
      const bk = Object.values(screen.button_keys || {})[0];
      if (reg.button_key) {
        regionAnimations.button_key = packRegionAnim(
          reg.button_key,
          evalRegion(bk?.texts?.[0]?.anim_ref || winW?.anim_ref, reg.button_key)
        );
      }
      if (reg.object_list) {
        const objSkin = this.meta.skins?.[objList.skin];
        const objAnimRef = objSkin?.texts?.[0]?.anim_ref || winW?.anim_ref;
        regionAnimations.object_list = packRegionAnim(
          reg.object_list,
          evalRegion(objAnimRef, reg.object_list)
        );
      }
      return {
        ...baseOut,
        animating,
        transitionDurationMs: getScreenTransitionDuration(
          this.meta,
          screenKey,
          screenTransition || "transition-to"
        ),
        regionAnimations,
      };
    }

    return baseOut;
  }
}
