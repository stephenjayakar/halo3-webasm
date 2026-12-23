// Spartan binoculars CHUD renderer:
// - ui/chud/spartan.chud_definition (binoculars_{wide,narrow}_fullscreen, unit misc state bit 6)
// - source/interface/chud/chud.cpp (facing yaw/pitch, target distance * 3.048m, safe frame)
// - source/interface/chud/chud_draw.cpp (animation curves, wrap sampling, mirror/extend, text format)
// - source/render/render_cameras.cpp & chud_util.fx (zoom_scope Z-depth projection scale)
// - source/rasterizer/hlsl/chud_{simple,crosshair}.hlsl (color & texture transform evaluation)

const TWO_PI_F32 = Math.fround(6.2831855);
const HALF_PI_F32 = Math.fround(1.5707964);
const PI_F32 = Math.fround(3.1415927);
const WORLD_UNITS_TO_METERS = Math.fround(3.048);
const FLT_MAX_SENTINEL = 3.4028234e38;
const TERMINAL_BASE_EM = 16;

export function evalChudCurve(curve, fraction) {
  const x = Math.max(0, Math.min(1, fraction));
  let acc = 0;
  for (let i = 0; i < curve.length; i++) acc = acc * x + curve[i];
  return acc;
}

export function evalChudTrack(track, fraction, period, fallback) {
  if (!track || !track.keys || track.keys.length === 0) return fallback;
  const t = evalChudCurve(track.curve, fraction) * period;
  const keys = track.keys;
  if (keys.length === 1) return keys[0][1];
  let idx = keys.length - 2;
  for (; idx >= 0; idx--) {
    if (keys[idx][0] <= t || idx === 0) break;
  }
  const [t0, v0] = keys[idx];
  const [t1, v1] = keys[idx + 1];
  const span = t1 - t0;
  const alpha = span > 0 ? Math.max(0, Math.min(1, (t - t0) / span)) : 1;
  if (Array.isArray(v0)) {
    const out = new Array(v0.length);
    for (let i = 0; i < v0.length; i++) out[i] = v0[i] + (v1[i] - v0[i]) * alpha;
    return out;
  }
  return v0 + (v1 - v0) * alpha;
}

export function facingYawInput(camYaw, wasm = null) {
  if (typeof wasm?.sim_binoculars_facing_yaw === "function") {
    return wasm.sim_binoculars_facing_yaw(camYaw);
  }
  // player_control.cpp:1709-1712 & chud.cpp:3264
  let yaw = Number.isFinite(camYaw) ? Math.fround(camYaw) : 0;
  while (yaw < 0) yaw = Math.fround(yaw + TWO_PI_F32);
  while (yaw > TWO_PI_F32) yaw = Math.fround(yaw - TWO_PI_F32);
  return Math.fround(yaw / TWO_PI_F32);
}

export function facingPitchInput(camPitch, wasm = null) {
  if (typeof wasm?.sim_binoculars_facing_pitch === "function") {
    return wasm.sim_binoculars_facing_pitch(camPitch);
  }
  // chud.cpp:3267
  const pitch = Number.isFinite(camPitch) ? Math.fround(camPitch) : 0;
  return Math.fround(Math.fround(pitch + HALF_PI_F32) / PI_F32);
}

export function distanceMeters(distanceWU, wasm = null) {
  if (distanceWU == null || !Number.isFinite(distanceWU) || distanceWU < 0) return null;
  if (typeof wasm?.sim_binoculars_target_distance === "function") {
    return wasm.sim_binoculars_target_distance(distanceWU);
  }
  // chud.cpp:2679
  return Math.fround(Math.fround(distanceWU) * WORLD_UNITS_TO_METERS);
}

export function formatDistanceText(meters, widget) {
  // chud_draw.cpp:1025-1135 chud_text_widget_compute_string
  if (meters == null || !Number.isFinite(meters)) return "";
  if (meters >= FLT_MAX_SENTINEL) return "\ue065";
  const digits = widget?.decimal_digits ?? 5;
  const rflags = widget?.retail_flags ?? 0;
  const prefix =
    (rflags & (1 << 10) ? "[" : "") +
    (rflags & (1 << 3) ? "+" : "") +
    (rflags & (1 << 14) ? "-" : "");
  const suffix =
    (rflags & (1 << 4) ? "m" : "") +
    (rflags & (1 << 9) ? "x" : "") +
    (rflags & (1 << 10) ? "]" : "");
  if (digits > 0) return `${prefix}${meters.toFixed(digits)}${suffix}`;
  const rounded = Math.trunc((meters > 0 ? 0.5 : -0.5) + meters);
  let num = String(rounded);
  if (rflags & 2) {
    const c = Math.max(-99, Math.min(99, rounded));
    num = c >= 0 && c < 10 ? `0${c}` : String(c);
  } else if (rflags & 4) {
    const c = Math.max(-999, Math.min(999, rounded));
    num = c >= 0 && c < 10 ? `00${c}` : c >= 0 && c < 100 ? `0${c}` : String(c);
  }
  return `${prefix}${num}${suffix}`;
}

export function selectCollection(meta, vw, vh, variant = null) {
  if (!meta?.collections) return null;
  if (variant && meta.collections[variant]) return meta.collections[variant];
  const aspect = vw / Math.max(1, vh);
  return aspect >= 1.5
    ? meta.collections.wide ?? meta.collections.narrow
    : meta.collections.narrow ?? meta.collections.wide;
}

export function isBinocularsActive(hud) {
  if (!hud) return true;
  if (hud.alive === false) return false;
  if (hud.binoculars === false) return false;
  const zl = hud.zoom_level ?? hud.player?.zoom_level;
  if (zl !== undefined && zl < 0) return false;
  return true;
}

export function wrapSegments(offset, span) {
  const start = ((offset % 1) + 1) % 1;
  const segs = [];
  let rem = Math.max(0, span);
  let destFrac = 0;
  let cur = start;
  while (rem > 1e-6) {
    const take = Math.min(rem, 1 - cur);
    segs.push([cur, take, destFrac, take / span]);
    rem -= take;
    destFrac += take / span;
    cur = 0;
  }
  return segs;
}

function zoomDepthScale(z, virtualSpec) {
  // render_cameras.cpp:240-270 & chud_util.fx:130-132
  if (!z || Math.abs(z) < 1e-5) return 1;
  const curv = virtualSpec?.curvature;
  if (!curv) return 1;
  const tx = Math.tan(curv.fov * curv.aspect);
  const ty = Math.tan(curv.fov);
  const rpp = (2 * Math.atan2(tx, Math.hypot(1, ty))) / Math.max(1, virtualSpec.width);
  const factor = 1 + z * rpp;
  const denom = Math.max(curv.depth + factor, 0.01);
  return Math.max(0.25, Math.min(3, (factor * (curv.depth + 1)) / denom));
}

function resolveExternalInput(name, inputs) {
  switch (name) {
    case "one":
      return 1;
    case "camera yaw":
      return inputs.yaw;
    case "camera pitch":
      return inputs.pitch;
    case "flava tgt. distance":
      return inputs.distanceMeters ?? 0;
    case "autoaim":
      return inputs.autoaim;
    default:
      return 0;
  }
}

function evalWidgetAnimation(anim, elapsedMs, extA, extB) {
  if (!anim) return { alpha: 1, pos: [0, 0, 0], texture: null };
  const period = anim.ms || 0;
  let time = 0;
  if (anim.input === 0) time = elapsedMs;
  else if (anim.input === 1) time = extA * 1000;
  else if (anim.input === 2) time = extB * 1000;
  if (period <= 0) time = 0;
  else if (anim.repeat) time = time % period;
  else if (anim.ping_pong) {
    const cycle = period * 2;
    time = time % cycle;
    if (time >= period) time = cycle - time;
  }
  if (anim.flags & 1) {
    time = period - Math.min(time, period);
  }
  if (!(time >= 0)) time = 0;
  const fraction = period > 0 ? Math.max(0, Math.min(1, time / period)) : 0;
  const tracks = anim.tracks || {};
  return {
    alpha: evalChudTrack(tracks.alpha, fraction, period, 1),
    pos: evalChudTrack(tracks.position, fraction, period, [0, 0, 0]),
    texture: tracks.texture ? evalChudTrack(tracks.texture, fraction, period, [1, 1, 0, 0]) : null,
  };
}

function resolveTextColor(widget, scalarA) {
  const cols = widget.colors || ["#ffffff", "#fb2a2a", "#00ff00"];
  if (widget.shader === 5) {
    // chud_crosshair.hlsl:52-64
    if (scalarA >= 1) return cols[1];
    if (scalarA <= -1) return cols[2];
    return cols[0];
  }
  // chud_simple.hlsl on white glyph (g=1, b=1): result.rgb = A + C
  if (cols[2] && cols[2] !== "#000000") return cols[2];
  return cols[0] || "#000000";
}

function computeFrame(virtualSpec, vw, vh) {
  const [safeX, safeY] = virtualSpec.safe || [1, 1];
  const left = vw * (1 - safeX) * 0.5;
  const top = vh * (1 - safeY) * 0.5;
  const right = vw - left;
  const bottom = vh - top;
  const unit = (bottom - top) / virtualSpec.height;
  return { vw, vh, left, top, right, bottom, unit };
}

function resolveAnchor(frame, anchorType, aimY) {
  switch (anchorType) {
    case 0:
      return [frame.left, frame.top];
    case 1:
      return [frame.right, frame.top];
    case 2:
      return [frame.right, frame.bottom];
    case 3:
      return [frame.left, frame.bottom];
    case 4:
      return [frame.vw * 0.5, aimY ?? frame.vh * 0.5];
    case 5:
      return [frame.vw * 0.5, frame.top];
    case 13:
      return [frame.vw * 0.5, frame.vh * 0.5];
    case 23:
      return [frame.vw * 0.5, frame.bottom];
    default:
      return [frame.vw * 0.5, frame.vh * 0.5];
  }
}

export function evaluateBinocularsState(meta, vw, vh, hud, opts = {}) {
  const col = selectCollection(meta, vw, vh, opts.variant ?? null);
  if (!col) return null;
  const frame = computeFrame(col.virtual, vw, vh);
  const wasm = opts.wasm ?? null;
  // chud.cpp:3264 reads action.look.yaw directly (localNorth is AR compass only, objects.cpp:4150).
  void opts.localNorth;
  const yaw = facingYawInput(opts.camYaw ?? 0, wasm);
  const pitch = facingPitchInput(opts.camPitch ?? 0, wasm);
  const meters = distanceMeters(opts.distanceWU, wasm);
  const autoaim = hud?.red_reticle ? 1 : hud?.friendly_reticle ? -1 : 0;
  const inputs = { yaw, pitch, distanceMeters: meters, autoaim };
  const elapsedMs = Math.max(0, opts.elapsedMs ?? 0);

  const [pax, pay] = resolveAnchor(frame, col.parent.anchor, opts.aimY);
  const psx = col.parent.scale[0] || 1;
  const psy = col.parent.scale[1] || 1;
  const parentOriginX = pax + col.parent.offset[0] * frame.unit;
  const parentOriginY = pay + col.parent.offset[1] * frame.unit;

  const bitmaps = col.bitmaps.map(w => {
    const extA = resolveExternalInput(w.external_inputs?.[0], inputs);
    const extB = resolveExternalInput(w.external_inputs?.[1], inputs);
    const anim = evalWidgetAnimation(w.animation, elapsedMs, extA, extB);
    const useParent = w.anchor === 12;
    const [bx, by] = useParent
      ? [parentOriginX, parentOriginY]
      : resolveAnchor(frame, w.anchor, opts.aimY);
    const sxMul = useParent ? psx : 1;
    const syMul = useParent ? psy : 1;
    const zScale = zoomDepthScale(anim.pos[2], col.virtual);
    return {
      widget: w,
      rect: meta.rects[w.image],
      anchorX: bx + (w.offset[0] * sxMul + anim.pos[0]) * frame.unit,
      anchorY: by + (w.offset[1] * syMul + anim.pos[1]) * frame.unit,
      scaleX: w.scale[0] * sxMul * frame.unit * zScale,
      scaleY: w.scale[1] * syMul * frame.unit * zScale,
      alpha: anim.alpha,
      texture: anim.texture,
    };
  });

  const texts = [];
  for (const tw of col.texts) {
    if ((tw.state?.["misc state"] ?? 0) & 2) {
      if (meters == null) continue;
    }
    const extA = resolveExternalInput(tw.external_inputs?.[0], inputs);
    const extB = resolveExternalInput(tw.external_inputs?.[1], inputs);
    const anim = evalWidgetAnimation(tw.animation, elapsedMs, extA, extB);
    const text = tw.is_number ? formatDistanceText(extA, tw) : tw.text ?? "";
    if (!text) continue;
    const useParent = tw.anchor === 12;
    const [bx, by] = useParent
      ? [parentOriginX, parentOriginY]
      : resolveAnchor(frame, tw.anchor, opts.aimY);
    const sxMul = useParent ? psx : 1;
    const syMul = useParent ? psy : 1;
    const scalarA = tw.scalar_outputs?.[0] === 1 ? extB : extA;
    texts.push({
      widget: tw,
      text,
      color: resolveTextColor(tw, scalarA),
      x: bx + (tw.offset[0] * sxMul + anim.pos[0]) * frame.unit,
      y: by + (tw.offset[1] * syMul + anim.pos[1]) * frame.unit,
      fontPx: TERMINAL_BASE_EM * tw.scale[1] * syMul * frame.unit,
      align: tw.origin[0] < -0.5 ? "left" : tw.origin[0] > 0.5 ? "right" : "center",
      baseline: tw.origin[1] < -0.5 ? "top" : tw.origin[1] > 0.5 ? "bottom" : "middle",
      alpha: anim.alpha,
    });
  }

  return { collection: col, frame, inputs, elapsedMs, bitmaps, texts };
}

export class Binoculars {
  constructor(meta = null, atlas = null) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    this._zoomStart = null;
    if (meta && atlas) this.load(meta, atlas);
  }

  static load(meta, atlas) {
    return new Binoculars().load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta;
    this.atlas = atlas;
    this.ready = Boolean(meta && atlas && meta.format === "H3BN1" && meta.collections?.wide);
    return this;
  }

  reset() {
    this._zoomStart = null;
  }

  dispose() {
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.ready = false;
    this._zoomStart = null;
  }

  draw(ctx, vw, vh, hud, opts = {}) {
    if (!this.ready || !ctx || vw <= 0 || vh <= 0) return false;
    if (!isBinocularsActive(hud)) {
      this._zoomStart = null;
      return false;
    }

    let elapsedMs;
    if (Number.isFinite(opts.elapsedMs)) {
      elapsedMs = Math.max(0, opts.elapsedMs);
    } else if (Number.isFinite(opts.timeSec)) {
      if (this._zoomStart === null || opts.timeSec < this._zoomStart) this._zoomStart = opts.timeSec;
      elapsedMs = Math.max(0, (opts.timeSec - this._zoomStart) * 1000);
    } else {
      elapsedMs = 1000;
    }

    const state = evaluateBinocularsState(this.meta, vw, vh, hud, { ...opts, elapsedMs });
    if (!state) return false;

    const dpr = typeof ctx.getTransform === "function" ? Math.abs(ctx.getTransform().a) || 1 : 1;
    const snap = v => Math.round(v * dpr) / dpr;

    ctx.save();
    for (const item of state.bitmaps) {
      if (!item.rect || item.alpha <= 0.001) continue;
      const [sx, sy, rw, rh] = item.rect;
      const w = item.widget;
      const flags = w.flags || 0;
      const mirrorH = flags & 1;
      const mirrorV = (flags >> 1) & 1;
      const extend = (flags & 4) !== 0;
      const wrap = (flags & 16) !== 0 && item.texture != null;

      const drawW = extend ? snap(rw * item.scaleX) : rw * item.scaleX;
      const drawH = extend ? snap(rh * item.scaleY) : rh * item.scaleY;
      const ox = -0.5 * (w.origin[0] + 1) * drawW;
      const oy = -0.5 * (w.origin[1] + 1) * drawH;
      const ax = extend ? snap(item.anchorX) : item.anchorX;
      const ay = extend ? snap(item.anchorY) : item.anchorY;

      for (let j = 0; j <= mirrorV; j++) {
        for (let i = 0; i <= mirrorH; i++) {
          ctx.save();
          ctx.globalAlpha *= item.alpha;
          ctx.translate(ax, ay);
          if (i || j) ctx.scale(i ? -1 : 1, j ? -1 : 1);
          if (wrap) {
            const [uScale, vScale, uOff, vOff] = item.texture;
            const uSegs = wrapSegments(uOff, uScale);
            const vSegs = wrapSegments(vOff, vScale);
            for (const [u0, uLen, dxFrac, dwFrac] of uSegs) {
              for (const [v0, vLen, dyFrac, dhFrac] of vSegs) {
                ctx.drawImage(
                  this.atlas,
                  sx + u0 * rw,
                  sy + v0 * rh,
                  uLen * rw,
                  vLen * rh,
                  ox + dxFrac * drawW,
                  oy + dyFrac * drawH,
                  dwFrac * drawW,
                  dhFrac * drawH
                );
              }
            }
          } else {
            ctx.drawImage(this.atlas, sx, sy, rw, rh, ox, oy, drawW, drawH);
            if (extend) {
              const right = sx + rw - 1;
              const bottom = sy + rh - 1;
              const extW = vw + drawW;
              const extH = vh + drawH;
              ctx.drawImage(this.atlas, right, sy, 1, rh, ox + drawW, oy, extW, drawH);
              ctx.drawImage(this.atlas, sx, bottom, rw, 1, ox, oy + drawH, drawW, extH);
              ctx.drawImage(this.atlas, right, bottom, 1, 1, ox + drawW, oy + drawH, extW, extH);
            }
          }
          ctx.restore();
        }
      }
    }

    const font = opts.font ?? null;
    for (const item of state.texts) {
      if (item.alpha <= 0.001) continue;
      ctx.save();
      ctx.globalAlpha *= item.alpha;
      ctx.fillStyle = item.color;
      ctx.textAlign = item.align;
      ctx.textBaseline = item.baseline;
      ctx.font = `700 ${Math.max(9, Math.round(item.fontPx))}px Consolas, 'Segoe UI', monospace`;
      if (!font?.draw(ctx, item.text, item.x, item.y, item.fontPx)) {
        ctx.fillText(item.text, item.x, item.y);
      }
      ctx.restore();
    }
    ctx.restore();
    return true;
  }
}
