import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CurvedHud, displayLayout, sightScale } from "../web/src/curved_hud.js";
import { HudOverlay } from "../web/src/hud.js";
import { HudFont } from "../web/src/hud_font.js";
import { sceneSize } from "../web/src/postprocess.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function loadJson(name) {
  return JSON.parse(readFileSync(path.join(assetsDir, name), "utf8"));
}

function readPngSize(name) {
  const buf = readFileSync(path.join(assetsDir, name));
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function makePatternAtlas(width, height, seed, sparse = false) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const h = ((x * 73856093) ^ (y * 19349663) ^ (seed * 83492791)) >>> 0;
      const a = sparse ? (((x + y + seed) & 3) === 0 ? 0 : 120 + (h & 135)) : 160 + (h & 95);
      data[i] = 40 + ((h >>> 8) & 191);
      data[i + 1] = 40 + ((h >>> 16) & 191);
      data[i + 2] = 40 + ((h >>> 24) & 191);
      data[i + 3] = a;
    }
  }
  return { width, height, data, close() {} };
}

function parseColor(str) {
  if (typeof str !== "string") return [255, 255, 255, 255];
  const s = str.trim();
  if (s === "transparent") return [0, 0, 0, 0];
  if (s[0] === "#") {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) : 255,
      ];
    }
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(s);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
      m[4] !== undefined ? Math.max(0, Math.min(255, Math.round(Number(m[4]) * 255))) : 255,
    ];
  }
  return [200, 200, 200, 255];
}

class SwGradient {
  constructor(kind, params) {
    this.kind = kind;
    this.params = params;
    this.stops = [];
  }
  addColorStop(offset, color) {
    this.stops.push([Number(offset), parseColor(color)]);
    this.stops.sort((a, b) => a[0] - b[0]);
  }
  sample(lx, ly) {
    let t = 0;
    if (this.kind === "radial") {
      const [x0, y0, r0, x1, y1, r1] = this.params;
      const dist = Math.hypot(lx - x1, ly - y1);
      const span = Math.max(1e-6, r1 - r0);
      t = Math.max(0, Math.min(1, (dist - r0) / span));
      void x0; void y0;
    } else {
      const [x0, y0, x1, y1] = this.params;
      const dx = x1 - x0, dy = y1 - y0;
      const len2 = dx * dx + dy * dy;
      t = len2 > 0 ? Math.max(0, Math.min(1, ((lx - x0) * dx + (ly - y0) * dy) / len2)) : 0;
    }
    if (this.stops.length === 0) return [0, 0, 0, 0];
    if (t <= this.stops[0][0]) return this.stops[0][1];
    for (let i = 1; i < this.stops.length; i++) {
      const [t0, c0] = this.stops[i - 1];
      const [t1, c1] = this.stops[i];
      if (t <= t1) {
        const f = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
        return [
          Math.round(c0[0] + (c1[0] - c0[0]) * f),
          Math.round(c0[1] + (c1[1] - c0[1]) * f),
          Math.round(c0[2] + (c1[2] - c0[2]) * f),
          Math.round(c0[3] + (c1[3] - c0[3]) * f),
        ];
      }
    }
    return this.stops[this.stops.length - 1][1];
  }
}

function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1];
    const xj = poly[j], yj = poly[j + 1];
    if (((yi > py) !== (yj > py)) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function blendPixel(dst, idx, sr, sg, sb, sa, op) {
  if (op === "source-in") {
    const da = dst[idx + 3];
    const na = Math.round((sa * da) / 255);
    dst[idx] = sr;
    dst[idx + 1] = sg;
    dst[idx + 2] = sb;
    dst[idx + 3] = na;
    return;
  }
  if (sa <= 0) return;
  const a = sa / 255;
  const dr = dst[idx], dg = dst[idx + 1], db = dst[idx + 2], da = dst[idx + 3] / 255;
  if (op === "lighter") {
    dst[idx] = Math.min(255, Math.round(dr * da + sr * a));
    dst[idx + 1] = Math.min(255, Math.round(dg * da + sg * a));
    dst[idx + 2] = Math.min(255, Math.round(db * da + sb * a));
    dst[idx + 3] = Math.min(255, Math.round((da + a) * 255));
    return;
  }
  if (op === "multiply") {
    const mr = (sr * dr) / 255;
    const mg = (sg * dg) / 255;
    const mb = (sb * db) / 255;
    const outA = a + da * (1 - a);
    if (outA <= 0) return;
    dst[idx] = Math.round((mr * a * da + sr * a * (1 - da) + dr * da * (1 - a)) / outA);
    dst[idx + 1] = Math.round((mg * a * da + sg * a * (1 - da) + dg * da * (1 - a)) / outA);
    dst[idx + 2] = Math.round((mb * a * da + sb * a * (1 - da) + db * da * (1 - a)) / outA);
    dst[idx + 3] = Math.round(outA * 255);
    return;
  }
  const outA = a + da * (1 - a);
  if (outA <= 0) return;
  dst[idx] = Math.round((sr * a + dr * da * (1 - a)) / outA);
  dst[idx + 1] = Math.round((sg * a + dg * da * (1 - a)) / outA);
  dst[idx + 2] = Math.round((sb * a + db * da * (1 - a)) / outA);
  dst[idx + 3] = Math.round(outA * 255);
}

class SoftwareCanvas {
  constructor(width = 1, height = 1, pixelMode = true) {
    this._width = width;
    this._height = height;
    this.clientWidth = width;
    this.clientHeight = height;
    this.pixelMode = pixelMode;
    this.data = pixelMode ? new Uint8ClampedArray(width * height * 4) : null;
    this._ctx = null;
  }

  get width() { return this._width; }
  set width(v) {
    const nv = Math.max(0, Math.floor(v));
    this._width = nv;
    if (this.pixelMode) this.data = new Uint8ClampedArray(Math.max(1, nv * this._height) * 4);
    this._ctx?._resetOnResize();
  }

  get height() { return this._height; }
  set height(v) {
    const nv = Math.max(0, Math.floor(v));
    this._height = nv;
    if (this.pixelMode) this.data = new Uint8ClampedArray(Math.max(1, this._width * nv) * 4);
    this._ctx?._resetOnResize();
  }

  getContext(kind) {
    if (kind !== "2d") return null;
    if (!this._ctx) this._ctx = new SoftwareCtx2D(this);
    return this._ctx;
  }
}

class SoftwareCtx2D {
  constructor(canvas) {
    this.canvas = canvas;
    this.metrics = { clearCalls: 0, clearedPixels: 0, drawCalls: 0 };
    this._resetOnResize();
  }

  resetMetrics() {
    this.metrics.clearCalls = 0;
    this.metrics.clearedPixels = 0;
    this.metrics.drawCalls = 0;
  }

  _resetOnResize() {
    this._stack = [];
    this._a = 1; this._b = 0; this._c = 0; this._d = 1; this._e = 0; this._f = 0;
    this._alpha = 1;
    this.globalCompositeOperation = "source-over";
    this.fillStyle = "#000000";
    this.strokeStyle = "#000000";
    this.lineWidth = 1;
    this.lineCap = "butt";
    this.lineJoin = "miter";
    this.miterLimit = 10;
    this.font = "10px sans-serif";
    this.textAlign = "start";
    this.textBaseline = "alphabetic";
    this.shadowColor = "rgba(0, 0, 0, 0)";
    this.shadowBlur = 0;
    this.shadowOffsetX = 0;
    this.shadowOffsetY = 0;
    this.imageSmoothingEnabled = true;
    this._clips = [];
    this._path = [];
  }

  get globalAlpha() { return this._alpha; }
  set globalAlpha(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && n <= 1) this._alpha = n;
  }

  save() {
    this._stack.push({
      a: this._a, b: this._b, c: this._c, d: this._d, e: this._e, f: this._f,
      alpha: this._alpha,
      op: this.globalCompositeOperation,
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      font: this.font,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
      shadowColor: this.shadowColor,
      shadowBlur: this.shadowBlur,
      shadowOffsetX: this.shadowOffsetX,
      shadowOffsetY: this.shadowOffsetY,
      clips: this._clips.slice(),
    });
  }

  restore() {
    const s = this._stack.pop();
    if (!s) return;
    this._a = s.a; this._b = s.b; this._c = s.c; this._d = s.d; this._e = s.e; this._f = s.f;
    this._alpha = s.alpha;
    this.globalCompositeOperation = s.op;
    this.fillStyle = s.fillStyle;
    this.strokeStyle = s.strokeStyle;
    this.lineWidth = s.lineWidth;
    this.font = s.font;
    this.textAlign = s.textAlign;
    this.textBaseline = s.textBaseline;
    this.shadowColor = s.shadowColor;
    this.shadowBlur = s.shadowBlur;
    this.shadowOffsetX = s.shadowOffsetX;
    this.shadowOffsetY = s.shadowOffsetY;
    this._clips = s.clips;
  }

  getTransform() {
    return { a: this._a, b: this._b, c: this._c, d: this._d, e: this._e, f: this._f };
  }

  setTransform(a, b, c, d, e, f) {
    this._a = a; this._b = b; this._c = c; this._d = d; this._e = e; this._f = f;
  }

  translate(tx, ty) {
    this._e += this._a * tx + this._c * ty;
    this._f += this._b * tx + this._d * ty;
  }

  scale(sx, sy) {
    this._a *= sx; this._b *= sx; this._c *= sy; this._d *= sy;
  }

  rotate(rad) {
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const a = this._a, b = this._b, c = this._c, d = this._d;
    this._a = a * cos + c * sin;
    this._b = b * cos + d * sin;
    this._c = -a * sin + c * cos;
    this._d = -b * sin + d * cos;
  }

  setLineDash() {}

  createRadialGradient(x0, y0, r0, x1, y1, r1) {
    return new SwGradient("radial", [x0, y0, r0, x1, y1, r1]);
  }

  createLinearGradient(x0, y0, x1, y1) {
    return new SwGradient("linear", [x0, y0, x1, y1]);
  }

  measureText(text) {
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const px = m ? Number(m[1]) : 16;
    return { width: String(text).length * px * 0.6 };
  }

  beginPath() {
    this._path = [];
  }

  moveTo(x, y) {
    this._path.push([0, this._a * x + this._c * y + this._e, this._b * x + this._d * y + this._f]);
  }

  lineTo(x, y) {
    this._path.push([1, this._a * x + this._c * y + this._e, this._b * x + this._d * y + this._f]);
  }

  rect(x, y, w, h) {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  closePath() {
    this._path.push([2]);
  }

  clip() {
    const poly = [];
    for (const seg of this._path) {
      if (seg[0] === 0 || seg[0] === 1) poly.push(seg[1], seg[2]);
    }
    if (poly.length >= 6) this._clips.push(poly);
  }

  _clippedOut(px, py) {
    for (let i = 0; i < this._clips.length; i++) {
      if (!pointInPoly(px, py, this._clips[i])) return true;
    }
    return false;
  }

  _rectDevBounds(x, y, w, h) {
    const p0x = this._a * x + this._c * y + this._e;
    const p0y = this._b * x + this._d * y + this._f;
    const ux = this._a * w, uy = this._b * w;
    const vx = this._c * h, vy = this._d * h;
    const minX = Math.max(0, Math.floor(p0x + Math.min(0, ux) + Math.min(0, vx)));
    const maxX = Math.min(this.canvas.width, Math.ceil(p0x + Math.max(0, ux) + Math.max(0, vx)));
    const minY = Math.max(0, Math.floor(p0y + Math.min(0, uy) + Math.min(0, vy)));
    const maxY = Math.min(this.canvas.height, Math.ceil(p0y + Math.max(0, uy) + Math.max(0, vy)));
    return [minX, minY, maxX, maxY];
  }

  clearRect(x, y, w, h) {
    const [x0, y0, x1, y1] = this._rectDevBounds(x, y, w, h);
    const rw = Math.max(0, x1 - x0);
    const rh = Math.max(0, y1 - y0);
    this.metrics.clearCalls++;
    this.metrics.clearedPixels += rw * rh;
    if (!this.canvas.pixelMode || rw === 0 || rh === 0) return;
    const dst = this.canvas.data;
    const W = this.canvas.width;
    for (let py = y0; py < y1; py++) {
      const row = py * W;
      for (let px = x0; px < x1; px++) {
        if (this._clips.length && this._clippedOut(px + 0.5, py + 0.5)) continue;
        const idx = (row + px) * 4;
        dst[idx] = 0; dst[idx + 1] = 0; dst[idx + 2] = 0; dst[idx + 3] = 0;
      }
    }
  }

  fillRect(x, y, w, h) {
    this.metrics.drawCalls++;
    if (!this.canvas.pixelMode) return;
    const [x0, y0, x1, y1] = this._rectDevBounds(x, y, w, h);
    const det = this._a * this._d - this._b * this._c;
    if (Math.abs(det) < 1e-12 || x1 <= x0 || y1 <= y0) return;
    const invDet = 1 / det;
    const dst = this.canvas.data;
    const W = this.canvas.width;
    const isGrad = this.fillStyle instanceof SwGradient;
    const solid = isGrad ? null : parseColor(this.fillStyle);
    const alpha = this._alpha;
    const op = this.globalCompositeOperation;
    const hasClips = this._clips.length > 0;
    for (let py = y0; py < y1; py++) {
      const cy = py + 0.5 - this._f;
      const row = py * W;
      for (let px = x0; px < x1; px++) {
        if (hasClips && this._clippedOut(px + 0.5, py + 0.5)) continue;
        const cx = px + 0.5 - this._e;
        const lx = (this._d * cx - this._c * cy) * invDet;
        const ly = (-this._b * cx + this._a * cy) * invDet;
        if (lx < x || lx >= x + w || ly < y || ly >= y + h) continue;
        const col = isGrad ? this.fillStyle.sample(lx, ly) : solid;
        blendPixel(dst, (row + px) * 4, col[0], col[1], col[2], Math.round(col[3] * alpha), op);
      }
    }
  }

  drawImage(img, a1, a2, a3, a4, a5, a6, a7, a8) {
    this.metrics.drawCalls++;
    if (!this.canvas.pixelMode || !img?.data) return;
    let sx = 0, sy = 0, sw = img.width, sh = img.height, dx, dy, dw, dh;
    if (arguments.length >= 9) {
      sx = a1; sy = a2; sw = a3; sh = a4; dx = a5; dy = a6; dw = a7; dh = a8;
    } else if (arguments.length >= 5) {
      dx = a1; dy = a2; dw = a3; dh = a4;
    } else {
      dx = a1; dy = a2; dw = img.width; dh = img.height;
    }
    if (sw <= 0 || sh <= 0 || dw === 0 || dh === 0) return;
    const [x0, y0, x1, y1] = this._rectDevBounds(dx, dy, dw, dh);
    const det = this._a * this._d - this._b * this._c;
    if (Math.abs(det) < 1e-12 || x1 <= x0 || y1 <= y0) return;
    const invDet = 1 / det;
    const dst = this.canvas.data;
    const src = img.data;
    const W = this.canvas.width;
    const SW = img.width, SH = img.height;
    const alpha = this._alpha;
    const op = this.globalCompositeOperation;
    const hasClips = this._clips.length > 0;
    const hasShadow = this.shadowBlur > 0 && parseColor(this.shadowColor)[3] > 0;
    const shCol = hasShadow ? parseColor(this.shadowColor) : null;
    const shOx = Math.round(this.shadowOffsetX);
    const shOy = Math.round(this.shadowOffsetY);

    for (let py = y0; py < y1; py++) {
      const cy = py + 0.5 - this._f;
      const row = py * W;
      for (let px = x0; px < x1; px++) {
        if (hasClips && this._clippedOut(px + 0.5, py + 0.5)) continue;
        const cx = px + 0.5 - this._e;
        const lx = (this._d * cx - this._c * cy) * invDet;
        const ly = (-this._b * cx + this._a * cy) * invDet;
        const u = (lx - dx) / dw;
        const v = (ly - dy) / dh;
        if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
        const ix = Math.max(0, Math.min(SW - 1, Math.floor(sx + u * sw)));
        const iy = Math.max(0, Math.min(SH - 1, Math.floor(sy + v * sh)));
        const si = (iy * SW + ix) * 4;
        const sa = Math.round(src[si + 3] * alpha);
        if (sa <= 0) continue;
        if (hasShadow) {
          const spx = px + shOx, spy = py + shOy;
          if (spx >= 0 && spx < W && spy >= 0 && spy < this.canvas.height && (!hasClips || !this._clippedOut(spx + 0.5, spy + 0.5))) {
            blendPixel(dst, (spy * W + spx) * 4, shCol[0], shCol[1], shCol[2], Math.round((shCol[3] * sa) / 255), op);
          }
        }
        blendPixel(dst, (row + px) * 4, src[si], src[si + 1], src[si + 2], sa, op);
      }
    }
  }

  fillText(text, x, y, maxWidth) {
    this.metrics.drawCalls++;
    if (!this.canvas.pixelMode || !text) return;
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const px = m ? Number(m[1]) : 14;
    const str = String(text);
    const rawW = str.length * px * 0.6;
    const w = maxWidth && maxWidth > 0 ? Math.min(maxWidth, rawW) : rawW;
    const h = px * 0.8;
    const lx = this.textAlign === "center" ? x - w * 0.5 : (this.textAlign === "right" || this.textAlign === "end") ? x - w : x;
    const ly = this.textBaseline === "middle" ? y - h * 0.5 : this.textBaseline === "bottom" ? y - h : this.textBaseline === "top" ? y : y - h * 0.8;
    let hash = 0;
    for (let i = 0; i < str.length; i++) hash = ((hash * 31) + str.charCodeAt(i)) >>> 0;
    const [x0, y0, x1, y1] = this._rectDevBounds(lx, ly, w, h);
    const col = parseColor(this.fillStyle);
    const sa = Math.round(col[3] * this._alpha);
    const dst = this.canvas.data;
    const W = this.canvas.width;
    const op = this.globalCompositeOperation;
    const hasClips = this._clips.length > 0;
    for (let py = y0; py < y1; py++) {
      const row = py * W;
      for (let px0 = x0; px0 < x1; px0++) {
        if (hasClips && this._clippedOut(px0 + 0.5, py + 0.5)) continue;
        if (((px0 ^ py ^ hash) & 3) === 0) {
          blendPixel(dst, (row + px0) * 4, col[0], col[1], col[2], sa, op);
        }
      }
    }
  }

  fill() {
    this.metrics.drawCalls++;
    if (!this.canvas.pixelMode || this._path.length < 3) return;
    const poly = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const seg of this._path) {
      if (seg[0] === 0 || seg[0] === 1) {
        poly.push(seg[1], seg[2]);
        if (seg[1] < minX) minX = seg[1];
        if (seg[1] > maxX) maxX = seg[1];
        if (seg[2] < minY) minY = seg[2];
        if (seg[2] > maxY) maxY = seg[2];
      }
    }
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(this.canvas.width, Math.ceil(maxX));
    const y1 = Math.min(this.canvas.height, Math.ceil(maxY));
    const col = parseColor(this.fillStyle);
    const sa = Math.round(col[3] * this._alpha);
    const dst = this.canvas.data;
    const W = this.canvas.width;
    const op = this.globalCompositeOperation;
    const hasClips = this._clips.length > 0;
    for (let py = y0; py < y1; py++) {
      const row = py * W;
      for (let px = x0; px < x1; px++) {
        if (hasClips && this._clippedOut(px + 0.5, py + 0.5)) continue;
        if (pointInPoly(px + 0.5, py + 0.5, poly)) {
          blendPixel(dst, (row + px) * 4, col[0], col[1], col[2], sa, op);
        }
      }
    }
  }

  stroke() {
    this.metrics.drawCalls++;
    if (!this.canvas.pixelMode || this._path.length < 2) return;
    const col = parseColor(this.strokeStyle);
    const sa = Math.round(col[3] * this._alpha);
    const scale = Math.max(Math.hypot(this._a, this._b), Math.hypot(this._c, this._d));
    const half = Math.max(0.5, this.lineWidth * scale * 0.5);
    const half2 = half * half;
    const dst = this.canvas.data;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const op = this.globalCompositeOperation;
    const hasClips = this._clips.length > 0;
    let cx = 0, cy = 0;
    for (const seg of this._path) {
      if (seg[0] === 0) { cx = seg[1]; cy = seg[2]; continue; }
      if (seg[0] !== 1) continue;
      const nx = seg[1], ny = seg[2];
      const dx = nx - cx, dy = ny - cy;
      const len2 = dx * dx + dy * dy;
      const x0 = Math.max(0, Math.floor(Math.min(cx, nx) - half - 1));
      const y0 = Math.max(0, Math.floor(Math.min(cy, ny) - half - 1));
      const x1 = Math.min(W, Math.ceil(Math.max(cx, nx) + half + 1));
      const y1 = Math.min(H, Math.ceil(Math.max(cy, ny) + half + 1));
      for (let py = y0; py < y1; py++) {
        const row = py * W;
        for (let px = x0; px < x1; px++) {
          if (hasClips && this._clippedOut(px + 0.5, py + 0.5)) continue;
          const t = len2 > 0 ? Math.max(0, Math.min(1, ((px + 0.5 - cx) * dx + (py + 0.5 - cy) * dy) / len2)) : 0;
          const ex = px + 0.5 - (cx + t * dx);
          const ey = py + 0.5 - (cy + t * dy);
          if (ex * ex + ey * ey <= half2) {
            blendPixel(dst, (row + px) * 4, col[0], col[1], col[2], sa, op);
          }
        }
      }
      cx = nx; cy = ny;
    }
  }
}

class SoftwareWebGL2 {
  constructor(width, height, pixelMode = true) {
    this.drawingBufferWidth = width;
    this.drawingBufferHeight = height;
    this.pixelMode = pixelMode;
    this.TEXTURE0 = 0x84c0;
    this.TEXTURE_2D = 0x0de1;
    this.TEXTURE_MAG_FILTER = 0x2800;
    this.TEXTURE_MIN_FILTER = 0x2801;
    this.TEXTURE_WRAP_S = 0x2802;
    this.TEXTURE_WRAP_T = 0x2803;
    this.LINEAR = 0x2601;
    this.CLAMP_TO_EDGE = 0x812f;
    this.ARRAY_BUFFER = 0x8892;
    this.ELEMENT_ARRAY_BUFFER = 0x8893;
    this.STATIC_DRAW = 0x88e4;
    this.FLOAT = 0x1406;
    this.RGBA = 0x1908;
    this.UNSIGNED_BYTE = 0x1401;
    this.UNSIGNED_SHORT = 0x1403;
    this.TRIANGLES = 0x0004;
    this.DEPTH_TEST = 0x0b71;
    this.CULL_FACE = 0x0b44;
    this.BLEND = 0x0be2;
    this.ONE = 1;
    this.ONE_MINUS_SRC_ALPHA = 0x0303;
    this.UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0x9241;
    this.UNPACK_SKIP_PIXELS = 0x0cf4;
    this.UNPACK_SKIP_ROWS = 0x0cf3;
    this._premul = false;
    this._skipX = 0;
    this._skipY = 0;
    this.texWidth = 0;
    this.texHeight = 0;
    this.texData = null;
    this.metrics = {
      texImageCalls: 0,
      texSubImageCalls: 0,
      uploadedPixels: 0,
      drawElementsCalls: 0,
    };
  }

  resetMetrics() {
    this.metrics.texImageCalls = 0;
    this.metrics.texSubImageCalls = 0;
    this.metrics.uploadedPixels = 0;
    this.metrics.drawElementsCalls = 0;
  }

  createTexture() { return {}; }
  activeTexture() {}
  bindTexture() {}
  texParameteri() {}
  createVertexArray() { return {}; }
  deleteVertexArray() {}
  bindVertexArray() {}
  createBuffer() { return {}; }
  deleteBuffer() {}
  bindBuffer() {}
  bufferData() {}
  enableVertexAttribArray() {}
  vertexAttribPointer() {}
  useProgram() {}
  uniform1i() {}
  disable() {}
  enable() {}
  blendFunc() {}

  pixelStorei(pname, param) {
    if (pname === this.UNPACK_PREMULTIPLY_ALPHA_WEBGL) this._premul = Boolean(param);
    else if (pname === this.UNPACK_SKIP_PIXELS) this._skipX = param | 0;
    else if (pname === this.UNPACK_SKIP_ROWS) this._skipY = param | 0;
  }

  texImage2D(target, level, internalformat, format, type, source) {
    void target; void level; void internalformat; void format; void type;
    const w = source.width, h = source.height;
    this.texWidth = w;
    this.texHeight = h;
    this.metrics.texImageCalls++;
    this.metrics.uploadedPixels += w * h;
    if (!this.pixelMode) return;
    this.texData = new Uint8ClampedArray(w * h * 4);
    this._copyFromCanvas(source, 0, 0, 0, 0, w, h);
  }

  texSubImage2D(target, level, xoff, yoff, a5, a6, a7, a8, a9) {
    void target; void level;
    let w, h, source;
    if (arguments.length >= 9) {
      w = a5; h = a6; source = a9;
      void a7; void a8;
    } else {
      source = a7;
      w = source.width;
      h = source.height;
      void a5; void a6;
    }
    assert.ok(xoff >= 0 && yoff >= 0 && w > 0 && h > 0, `invalid texSubImage2D rect ${xoff},${yoff} ${w}x${h}`);
    assert.ok(xoff + w <= this.texWidth && yoff + h <= this.texHeight, `texSubImage2D out of texture bounds`);
    assert.ok(this._skipX + w <= source.width && this._skipY + h <= source.height, `texSubImage2D skip out of source bounds`);
    this.metrics.texSubImageCalls++;
    this.metrics.uploadedPixels += w * h;
    if (!this.pixelMode) return;
    this._copyFromCanvas(source, this._skipX, this._skipY, xoff, yoff, w, h);
  }

  _copyFromCanvas(source, sx, sy, dx, dy, w, h) {
    const src = source.data;
    const dst = this.texData;
    const SW = source.width;
    const DW = this.texWidth;
    for (let row = 0; row < h; row++) {
      const sRow = (sy + row) * SW;
      const dRow = (dy + row) * DW;
      for (let col = 0; col < w; col++) {
        const si = (sRow + sx + col) * 4;
        const di = (dRow + dx + col) * 4;
        const a = src[si + 3];
        if (this._premul) {
          dst[di] = Math.round((src[si] * a) / 255);
          dst[di + 1] = Math.round((src[si + 1] * a) / 255);
          dst[di + 2] = Math.round((src[si + 2] * a) / 255);
          dst[di + 3] = a;
        } else {
          dst[di] = src[si];
          dst[di + 1] = src[si + 1];
          dst[di + 2] = src[si + 2];
          dst[di + 3] = a;
        }
      }
    }
  }

  drawElements() {
    assert.equal(this._premul, false, "UNPACK_PREMULTIPLY_ALPHA_WEBGL leaked true");
    assert.equal(this._skipX, 0, "UNPACK_SKIP_PIXELS leaked non-zero");
    assert.equal(this._skipY, 0, "UNPACK_SKIP_ROWS leaked non-zero");
    this.metrics.drawElementsCalls++;
  }
}

const fakeLink = () => ({ p: {}, u: { u_layer: {} } });

const reticlesMeta = loadJson("reticles.json");
const widgetsMeta = loadJson("widgets.json");
const matchMeta = loadJson("match_hud.json");
const messagesMeta = loadJson("messages.json");
const scoreboardMeta = loadJson("scoreboard.json");
const fontsMeta = loadJson("fonts.json");

const reticlesPng = readPngSize("reticles.png");
const widgetsPng = readPngSize("widgets.png");
const matchPng = readPngSize("match_hud.png");
const messagesPng = readPngSize("messages.png");
const scoreboardPng = readPngSize("scoreboard.png");
const fontsPng = readPngSize("fonts.png");

const reticlesAtlas = makePatternAtlas(reticlesPng.width, reticlesPng.height, 1, true);
const widgetsAtlas = makePatternAtlas(widgetsPng.width, widgetsPng.height, 2, true);
const matchAtlas = makePatternAtlas(matchPng.width, matchPng.height, 3, true);
const messagesAtlas = makePatternAtlas(messagesPng.width, messagesPng.height, 4, true);
const scoreboardAtlas = makePatternAtlas(scoreboardPng.width, scoreboardPng.height, 5, true);
const fontsAtlas = makePatternAtlas(fontsPng.width, fontsPng.height, 6, true);

let pixelModeForCreate = true;
globalThis.window = { devicePixelRatio: 2 };
globalThis.document = {
  createElement(tag) {
    assert.equal(tag, "canvas");
    return new SoftwareCanvas(1, 1, pixelModeForCreate);
  },
};

function createH3rfBuffer({ camYaw = 0, inHelmet = true, fovY = 0.75920335, aimErr = 0.1, flareAlpha = 0, dmgFlash = 0, shield = 1, overshield = 0, alive = true, enemies = [] } = {}) {
  const ptr = 64;
  const camOff = 16;
  const uo = camOff + 40;
  const uc = 1 + enemies.length;
  const totalFloats = uo + uc * 30;
  const buf = new ArrayBuffer(ptr + totalFloats * 4);
  const hdr = new Uint32Array(buf, ptr, 16);
  const f = new Float32Array(buf, ptr, totalFloats);
  hdr[0] = 0x46523348;
  hdr[2] = camOff;
  hdr[3] = uc;
  hdr[4] = uo;
  hdr[13] = totalFloats;
  f[camOff] = 0; f[camOff + 1] = 0; f[camOff + 2] = 1.5;
  f[camOff + 3] = camYaw;
  f[camOff + 6] = -1;
  f[camOff + 7] = inHelmet ? 0 : 1;
  f[camOff + 10] = flareAlpha;
  f[camOff + 11] = dmgFlash;
  f[camOff + 30] = fovY;
  f[camOff + 33] = aimErr;

  f[uo + 6] = 0;
  f[uo + 8] = alive ? 1 : 0;
  f[uo + 11] = shield;
  f[uo + 12] = overshield;
  f[uo + 16] = 1;
  for (let i = 0; i < enemies.length; i++) {
    const o = uo + (i + 1) * 30;
    const e = enemies[i];
    f[o] = e.x; f[o + 1] = e.y; f[o + 2] = e.z;
    f[o + 6] = 1;
    f[o + 8] = 1;
    f[o + 13] = 0;
    f[o + 16] = 0;
  }
  return { buf, ptr };
}

function makeHarness(cssW, cssH, dpr, scaleSetting, pixelMode) {
  pixelModeForCreate = pixelMode;
  globalThis.window.devicePixelRatio = dpr;
  const dispW = Math.max(1, Math.round(cssW * dpr));
  const dispH = Math.max(1, Math.round(cssH * dpr));
  const [glW, glH] = sceneSize(dispW, dispH, dpr, scaleSetting);
  const gl = new SoftwareWebGL2(glW, glH, pixelMode);
  const curved = new CurvedHud(gl, fakeLink);
  const hudCanvas = new SoftwareCanvas(Math.floor(cssW * dpr), Math.floor(cssH * dpr), pixelMode);
  hudCanvas.clientWidth = cssW;
  hudCanvas.clientHeight = cssH;
  const overlay = new HudOverlay(hudCanvas, curved);
  const font = new HudFont(fontsMeta, fontsAtlas, () => new SoftwareCanvas(1, 1, pixelMode));
  overlay.widgets.font = overlay.matchHud.font = overlay.messages.font = font;
  overlay.loadReticles(reticlesMeta, reticlesAtlas);
  overlay.widgets.load(displayLayout(widgetsMeta), widgetsAtlas);
  curved.load(overlay.widgets.meta.virtual);
  overlay.matchHud.load(displayLayout(matchMeta), matchAtlas);
  overlay.messages.load(displayLayout(messagesMeta), messagesAtlas);
  overlay.scoreboard.load(scoreboardMeta, scoreboardAtlas);
  overlay.mapName = "Guardian";
  return { gl, curved, hudCanvas, overlay, font };
}

function drawReference(ref, mode, args) {
  const { overlay, hudCanvas, curved, gl } = ref;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.floor(hudCanvas.clientWidth * dpr));
  const h = Math.max(1, Math.floor(hudCanvas.clientHeight * dpr));
  if (hudCanvas.width !== w || hudCanvas.height !== h) {
    hudCanvas.width = w;
    hudCanvas.height = h;
  }
  const ctx = hudCanvas.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (mode === "editor") {
    const { state, timeSec, menuOpen } = args;
    ctx.save();
    ctx.scale(dpr, dpr);
    overlay.widgets.drawEditor(ctx, w / dpr, h / dpr, state, timeSec, menuOpen);
    ctx.restore();
    return;
  }

  const { hud, memBuffer, renderPtr, timeSec, gameplayActive, ownColor } = args;
  if (!hud) return;
  const vw = w / dpr;
  const vh = h / dpr;
  ctx.save();
  ctx.scale(dpr, dpr);
  if (overlay.showScoreboard || hud.match_over) {
    overlay.scoreboard.draw(ctx, vw, vh, hud, { timeSec, ownColor, mapName: overlay.mapName, emblems: overlay.emblems });
    ctx.restore();
    return;
  }

  let localShield = hud.shield_frac ?? hud.shield ?? 1;
  let localOvershield = hud.overshield_frac ?? hud.overshield ?? 0;
  let localAlive = hud.alive ?? true;
  let zoomLevel = hud.zoom_level ?? -1;
  let dmgFlash = hud.damage_flash ?? 0;
  let flareAlpha = 0;
  let camYaw = 0, camX = 0, camY = 0, camZ = 0;
  const fallbackBlips = [];
  overlay.aimY = vh * 0.5;
  let inHelmet = false;

  if (memBuffer && renderPtr) {
    const hdr = new Uint32Array(memBuffer, renderPtr, 16);
    if (hdr[0] === 0x46523348) {
      const f = new Float32Array(memBuffer, renderPtr, hdr[13]);
      const camOff = hdr[2];
      camX = f[camOff]; camY = f[camOff + 1]; camZ = f[camOff + 2];
      camYaw = f[camOff + 3];
      inHelmet = !f[camOff + 7];
      overlay.aimY = vh * 0.5 * (1 + f[camOff + 33] / Math.tan(f[camOff + 30] * 0.5));
      if (hud.zoom_level === undefined) zoomLevel = f[camOff + 6];
      flareAlpha = f[camOff + 10];
      if (hud.damage_flash === undefined) dmgFlash = f[camOff + 11];
      const uc = hdr[3], uo = hdr[4];
      let localTeam = hud.team ?? -1;
      for (let i = 0; i < uc; i++) {
        const o = uo + i * 30;
        if (f[o + 16] > 0.5) {
          localShield = f[o + 11];
          localOvershield = f[o + 12];
          localAlive = f[o + 8] > 0.5;
          localTeam = Math.round(f[o + 6]);
          break;
        }
      }
      for (let i = 0; i < uc; i++) {
        const o = uo + i * 30;
        if (f[o + 16] > 0.5 || f[o + 8] < 0.5 || f[o + 13] > 0.45) continue;
        const dx = f[o] - camX, dy = f[o + 1] - camY, dz = f[o + 2] - (camZ - 0.55);
        const enemy = localTeam < 0 || Math.round(f[o + 6]) !== localTeam;
        fallbackBlips.push({ dx, dy, dz, enemy });
      }
    }
  }

  if (dmgFlash > 0.02) {
    const g = ctx.createRadialGradient(vw * 0.5, vh * 0.5, vh * 0.25, vw * 0.5, vh * 0.5, vw * 0.7);
    g.addColorStop(0, "rgba(255,30,20,0)");
    g.addColorStop(1, `rgba(220,25,15,${Math.min(0.6, dmgFlash * 0.55)})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, vw, vh);
  }
  if (localShield < 0.26 && localAlive) {
    const pulse = 0.14 + 0.12 * Math.sin(timeSec * 12);
    const g = ctx.createRadialGradient(vw * 0.5, vh * 0.5, vh * 0.35, vw * 0.5, vh * 0.5, vw * 0.72);
    g.addColorStop(0, "rgba(255,35,25,0)");
    g.addColorStop(1, `rgba(255,40,30,${pulse})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, vw, vh);
  }
  if (flareAlpha > 0.02) {
    ctx.fillStyle = `rgba(255,252,240,${Math.min(0.92, flareAlpha)})`;
    ctx.fillRect(0, 0, vw, vh);
  }

  const weaponId = hud.weapon?.id || hud.player?.weapon_id || "";
  if (weaponId !== overlay._lastWeapon || zoomLevel !== overlay._lastZoom) {
    overlay._lastWeapon = weaponId;
    overlay._lastZoom = zoomLevel;
    overlay._zoomStart = timeSec;
  }
  overlay._zoomMs = Math.max(0, (timeSec - overlay._zoomStart) * 1000);
  if (zoomLevel >= 0 && localAlive) {
    overlay._drawScope(ctx, vw, vh, zoomLevel, weaponId);
  }

  const mount = overlay.matchHud.resolveMount(hud);
  if (gameplayActive && localAlive) {
    overlay.sightScale = sightScale(overlay.widgets.meta.virtual, inHelmet, overlay.aimY / vh);
    if (mount.hasMountReticle) overlay.matchHud.drawMountReticle(ctx, vw, vh, hud, { reticleAnchor: [vw * 0.5, overlay.aimY], sightScale: overlay.sightScale });
    else if (!mount.hidesCarriedReticle) overlay._drawReticle(ctx, vw, vh, hud, timeSec);
  }

  const cw = gl.drawingBufferWidth, ch = gl.drawingBufferHeight;
  if (curved.canvas.width !== cw || curved.canvas.height !== ch) {
    curved.canvas.width = cw;
    curved.canvas.height = ch;
  }
  const layer = curved.canvas.getContext("2d");
  layer.setTransform(cw * dpr / w, 0, 0, ch * dpr / h, 0, 0);
  layer.clearRect(0, 0, vw, vh);
  if (localAlive) {
    overlay.widgets.draw(layer, vw, vh, {
      hud, inHelmet, shield: localShield, overshield: localOvershield,
      blips: hud.radar_blips ?? fallbackBlips, camYaw, jammed: hud.jammed,
      timeSec, hideInventory: mount.hidesCarriedWeapon,
    });
  }
  overlay.matchHud.drawScorePanel(layer, vw, vh, hud, { timeSec, ownColor });
  overlay.messages.draw(layer, vw, vh, hud, { timeSec, localAlive });

  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, curved.canvas);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  ctx.restore();
}

function assertBuffersEqual(a, b, w, h, label) {
  assert.equal(a.length, b.length, `${label}: buffer length mismatch ${a.length} vs ${b.length}`);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      const px = (i >> 2) % w;
      const py = Math.floor((i >> 2) / w);
      const ch = i & 3;
      assert.fail(`${label}: pixel mismatch at (${px},${py}) ch=${ch}: got ${a[i]}, expected ${b[i]}`);
    }
  }
}

function countNonZeroAlpha(buf, w, h, l, t, r, b) {
  let count = 0;
  const x0 = Math.floor(l * w), x1 = Math.ceil(r * w);
  const y0 = Math.floor(t * h), y1 = Math.ceil(b * h);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (buf[(y * w + x) * 4 + 3] > 0) count++;
    }
  }
  return count;
}

function baseHud(overrides = {}) {
  return {
    mode: 0,
    score_to_win: 25,
    score_self: 8,
    score_leader: 6,
    kills: 8,
    team: 0,
    team_scores: [8, 6],
    time_remaining: 420,
    alive: true,
    shield_frac: 1,
    overshield_frac: 0,
    zoom_level: -1,
    damage_flash: 0,
    damage_angle: null,
    hit_marker: 0,
    kill_marker: 0,
    red_reticle: false,
    friendly_reticle: false,
    headshot_reticle: false,
    plasma_lock: false,
    locked: false,
    locking: false,
    jammed: false,
    weapon: { id: "battle_rifle", mag: 36, mag_max: 36, reserve: 108, heat: 0, charge: 0, uses_battery: false },
    secondary: { id: "assault_rifle" },
    grenades: [2, 1, 0, 0],
    active_grenade: 0,
    equipment: { id: "bubbleshield" },
    radar_blips: [],
    kill_feed: [],
    medals: [],
    pickup_prompt: "",
    dual_prompt: "",
    scoreboard: [
      { name: "Chief", is_local: true, team: 0, kills: 8, deaths: 2, score: 8, player_index: 0 },
      { name: "Bot1", is_local: false, team: 1, kills: 6, deaths: 4, score: 6, player_index: 1 },
    ],
    ...overrides,
  };
}

// --- PART 1: EXACT PIXEL-BY-PIXEL EQUIVALENCE ACROSS ALL SCENARIOS ---
const opt = makeHarness(480, 270, 2, "50", true);
const ref = makeHarness(480, 270, 2, "50", true);

let pixelFramesChecked = 0;

function stepAndVerify(label, mode, args, checkCurved = true) {
  opt.hudCanvas.getContext("2d").resetMetrics();
  opt.curved.canvas.getContext("2d").resetMetrics();
  opt.gl.resetMetrics();

  if (mode === "editor") {
    opt.overlay.drawEditor(args.state, args.timeSec, args.menuOpen);
    drawReference(ref, "editor", args);
  } else {
    opt.overlay.draw(args.hud, args.memBuffer, args.renderPtr, args.timeSec, args.gameplayActive, 0.75920335, args.ownColor);
    drawReference(ref, "draw", args);
  }

  assert.equal(opt.hudCanvas.width, ref.hudCanvas.width, `${label}: hudCanvas width`);
  assert.equal(opt.hudCanvas.height, ref.hudCanvas.height, `${label}: hudCanvas height`);
  assertBuffersEqual(opt.hudCanvas.data, ref.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, `${label} #hud-canvas`);
  if (checkCurved && mode === "draw" && args.hud && !opt.overlay.showScoreboard && !args.hud.match_over) {
    assert.equal(opt.curved.canvas.width, ref.curved.canvas.width, `${label}: curved width`);
    assert.equal(opt.curved.canvas.height, ref.curved.canvas.height, `${label}: curved height`);
    assertBuffersEqual(opt.curved.canvas.data, ref.curved.canvas.data, opt.curved.canvas.width, opt.curved.canvas.height, `${label} curved.canvas`);
    assertBuffersEqual(opt.gl.texData, ref.gl.texData, opt.gl.texWidth, opt.gl.texHeight, `${label} curved.texture`);
  }
  pixelFramesChecked++;
  return {
    hud: { ...opt.hudCanvas.getContext("2d").metrics },
    curved: { ...opt.curved.canvas.getContext("2d").metrics },
    gl: { ...opt.gl.metrics },
  };
}

// 1. Quiet radar ping phase: idle gameplay should do zero work on both canvases and zero texture uploads
const quietFrame = createH3rfBuffer({ camYaw: 0.4 });
stepAndVerify("idle-init", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 2.0, gameplayActive: true });
assert.ok(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0.35, 0.35, 0.65, 0.75) > 20, "reticle visible");
assert.ok(countNonZeroAlpha(opt.gl.texData, opt.gl.texWidth, opt.gl.texHeight, 0.38, 0, 0.62, 0.18) > 50, "shield visible in curved texture");
assert.ok(countNonZeroAlpha(opt.gl.texData, opt.gl.texWidth, opt.gl.texHeight, 0, 0.6, 0.3, 1.0) > 50, "radar visible in curved texture");

const idle2 = stepAndVerify("idle-quiet-2", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 2.1, gameplayActive: true });
assert.equal(idle2.hud.clearCalls, 0, "idle #hud-canvas should skip clearRect");
assert.equal(idle2.hud.drawCalls, 0, "idle #hud-canvas should skip draws");
assert.equal(idle2.curved.clearCalls, 0, "idle quiet curved should skip clearRect");
assert.equal(idle2.curved.drawCalls, 0, "idle quiet curved should skip draws");
assert.equal(idle2.gl.texImageCalls + idle2.gl.texSubImageCalls, 0, "idle quiet curved should skip GPU upload");

// 2. Active radar ping phase: #hud-canvas zero work, curved does partial upload only
const ping1 = stepAndVerify("radar-ping-1", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 3.3, gameplayActive: true });
const ping2 = stepAndVerify("radar-ping-2", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 3.4, gameplayActive: true });
assert.equal(ping2.hud.clearCalls, 0, "radar ping must not dirty #hud-canvas");
assert.equal(ping2.gl.texSubImageCalls, 1, "radar ping should do 1 sub-rect upload");
assert.ok(ping2.gl.uploadedPixels < opt.gl.texWidth * opt.gl.texHeight * 0.15, `radar ping upload too large: ${ping2.gl.uploadedPixels}`);
void ping1;

// 3. Per-frame camYaw with legacy radar blips + new native motion_sensor 10-layer quads + jammer
const blips = [{ dx: 3.0, dy: 2.0, dz: 0.0, enemy: true }, { dx: -2.0, dy: 4.0, dz: 1.5, enemy: false }];
for (let i = 0; i < 4; i++) {
  const yawFrame = createH3rfBuffer({ camYaw: 0.4 + i * 0.25 });
  const m = stepAndVerify(`yaw-blips-${i}`, "draw", {
    hud: baseHud({ radar_blips: blips }),
    memBuffer: yawFrame.buf,
    renderPtr: yawFrame.ptr,
    timeSec: 5.0 + i * 0.016,
    gameplayActive: true,
  });
  if (i > 0) {
    assert.equal(m.hud.clearCalls, 0, "camYaw change must not dirty #hud-canvas");
    assert.ok(m.gl.uploadedPixels > 0 && m.gl.uploadedPixels < opt.gl.texWidth * opt.gl.texHeight * 0.15, "camYaw blip move should partial-upload");
  }
}

for (let i = 0; i < 3; i++) {
  const nativeQuads = {
    quads: [
      { x: 0, y: 0, r: 5, a: 255, t: 1, s: 0 },
      { x: 0.3 * Math.cos(i), y: 0.3 * Math.sin(i), r: 6, a: 220 - i * 20, t: 3, s: i & 3 },
      { x: -0.4, y: 0.2, r: 5.5, a: 180, t: 2, s: 1 },
    ],
  };
  const m = stepAndVerify(`native-jammer-quads-${i}`, "draw", {
    hud: baseHud({ motion_sensor: nativeQuads }),
    memBuffer: quietFrame.buf,
    renderPtr: quietFrame.ptr,
    timeSec: 5.2 + i * 0.033,
    gameplayActive: true,
  });
  assert.ok(m.gl.uploadedPixels > 0 && m.gl.uploadedPixels < opt.gl.texWidth * opt.gl.texHeight * 0.15, "native motion_sensor quads should partial-upload");
}

stepAndVerify("legacy-jammed-1", "draw", { hud: baseHud({ jammed: true }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.5, gameplayActive: true });
const jammedSteady = stepAndVerify("legacy-jammed-steady", "draw", { hud: baseHud({ jammed: true }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.55, gameplayActive: true });
assert.equal(jammedSteady.gl.texSubImageCalls, 0, "steady jammed radar during quiet ping skips upload");

// 4. Reticle dirty rect: tint, hitmarker, killmarker, damage arrow, charge rotation, mount reticle
const retTint = stepAndVerify("reticle-red", "draw", { hud: baseHud({ red_reticle: true }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.6, gameplayActive: true });
assert.ok(retTint.hud.clearedPixels > 0 && retTint.hud.clearedPixels < opt.hudCanvas.width * opt.hudCanvas.height * 0.08, `reticle tint cleared too much: ${retTint.hud.clearedPixels}`);

const hitM = stepAndVerify("reticle-hitmarker", "draw", { hud: baseHud({ red_reticle: true, hit_marker: 1, damage_angle: 0.7, damage_flash: 0.08 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.62, gameplayActive: true });
assert.ok(hitM.hud.clearedPixels > 0, "hitmarker + damage flash should redraw");

const hitMOff = stepAndVerify("reticle-hitmarker-off", "draw", { hud: baseHud({ red_reticle: false, hit_marker: 0, damage_angle: null, damage_flash: 0 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.64, gameplayActive: true });
assert.equal(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0, 0, 0.05, 0.05), 0, "damage vignette fully cleared at corners");
void hitMOff;

const laserCharge1 = stepAndVerify("laser-charge-1", "draw", { hud: baseHud({ weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0.4, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.66, gameplayActive: true });
const laserCharge2 = stepAndVerify("laser-charge-2", "draw", { hud: baseHud({ weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0.75, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.68, gameplayActive: true });
assert.ok(laserCharge2.hud.clearedPixels < opt.hudCanvas.width * opt.hudCanvas.height * 0.12, "laser charge update should use small dirty rect");
void laserCharge1;

// 5. Idle scope (BR), animated scope fade -> idle (Spartan Laser), repeating animation (Missile Pod)
stepAndVerify("br-scope-enter", "draw", { hud: baseHud({ zoom_level: 0 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.70, gameplayActive: true });
assert.ok(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0, 0, 0.05, 0.05) > 0, "scope corners masked");
const brScopeIdle = stepAndVerify("br-scope-idle", "draw", { hud: baseHud({ zoom_level: 0 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 5.75, gameplayActive: true });
assert.equal(brScopeIdle.hud.clearCalls, 0, "idle BR scope must skip #hud-canvas clear");
assert.equal(brScopeIdle.hud.drawCalls, 0, "idle BR scope must skip #hud-canvas draw");

stepAndVerify("laser-scope-fade-0", "draw", { hud: baseHud({ zoom_level: 0, weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.00, gameplayActive: true });
const laserFadeMid = stepAndVerify("laser-scope-fade-mid", "draw", { hud: baseHud({ zoom_level: 0, weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.08, gameplayActive: true });
assert.ok(laserFadeMid.hud.drawCalls > 0, "active 180ms scope fade must redraw");
stepAndVerify("laser-scope-fade-done", "draw", { hud: baseHud({ zoom_level: 0, weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.22, gameplayActive: true });
const laserFadeIdle = stepAndVerify("laser-scope-fade-idle", "draw", { hud: baseHud({ zoom_level: 0, weapon: { id: "spartan_laser", mag: 100, mag_max: 100, reserve: 0, battery: 1, heat: 0, charge: 0, uses_battery: true } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.30, gameplayActive: true });
assert.equal(laserFadeIdle.hud.clearCalls, 0, "finished non-repeating scope fade should become idle");

stepAndVerify("br-scope-exit", "draw", { hud: baseHud({ zoom_level: -1 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.35, gameplayActive: true });
assert.equal(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0, 0, 0.05, 0.05), 0, "scope exit must clear corners");

stepAndVerify("missile-pod-repeat-1", "draw", { hud: baseHud({ locking: true, weapon: { id: "missile_pod", mag: 8, mag_max: 8, reserve: 0, heat: 0, charge: 0, uses_battery: false } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.40, gameplayActive: true });
const mpAnim = stepAndVerify("missile-pod-repeat-2", "draw", { hud: baseHud({ locking: true, weapon: { id: "missile_pod", mag: 8, mag_max: 8, reserve: 0, heat: 0, charge: 0, uses_battery: false } }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.55, gameplayActive: true });
assert.ok(mpAnim.hud.drawCalls > 0, "repeating missile_pod lock-flash animation must redraw on phase flip");

const mountHud = baseHud({ vehicle: { id: "warthog", seat: 2, gunner: true, driver: false, hud: "warthog_turret" } });
stepAndVerify("mount-reticle-1", "draw", { hud: mountHud, memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.56, gameplayActive: true });
const mountIdle = stepAndVerify("mount-reticle-idle", "draw", { hud: mountHud, memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.57, gameplayActive: true });
assert.equal(mountIdle.hud.clearCalls, 0, "idle mount reticle skips #hud-canvas clear");

// 6. Damage flash sub-tick reuse + low shield pulse + flare fade
const flareH3 = createH3rfBuffer({ flareAlpha: 0.6 });
stepAndVerify("flare-1", "draw", { hud: baseHud({ damage_flash: 0.5 }), memBuffer: flareH3.buf, renderPtr: flareH3.ptr, timeSec: 8.50, gameplayActive: true });
const flareSubtick = stepAndVerify("flare-subtick", "draw", { hud: baseHud({ damage_flash: 0.5 }), memBuffer: flareH3.buf, renderPtr: flareH3.ptr, timeSec: 8.51, gameplayActive: true });
assert.equal(flareSubtick.hud.clearCalls, 0, "unchanged damage/flare sub-tick skips #hud-canvas clear");
const flareDecay = createH3rfBuffer({ flareAlpha: 0.25 });
stepAndVerify("flare-decay", "draw", { hud: baseHud({ damage_flash: 0.3 }), memBuffer: flareDecay.buf, renderPtr: flareDecay.ptr, timeSec: 8.55, gameplayActive: true });
stepAndVerify("flare-end", "draw", { hud: baseHud({ damage_flash: 0 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.60, gameplayActive: true });
assert.equal(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0, 0, 0.05, 0.05), 0, "flare/damage fade end clears corners");

const lowSh1 = createH3rfBuffer({ shield: 0.15 });
stepAndVerify("low-shield-1", "draw", { hud: baseHud({ shield_frac: 0.15 }), memBuffer: lowSh1.buf, renderPtr: lowSh1.ptr, timeSec: 8.65, gameplayActive: true });
const lowSh2 = stepAndVerify("low-shield-2", "draw", { hud: baseHud({ shield_frac: 0.15 }), memBuffer: lowSh1.buf, renderPtr: lowSh1.ptr, timeSec: 8.70, gameplayActive: true });
assert.ok(lowSh2.hud.drawCalls > 0, "low shield pulse must redraw every frame");
stepAndVerify("low-shield-recovered", "draw", { hud: baseHud({ shield_frac: 1.0 }), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 8.75, gameplayActive: true });
assert.equal(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0, 0, 0.05, 0.05), 0, "recovered shield clears low-shield vignette");

// 7. Variable dt: score lead swap animation, kill feed slide/fade, medal animation, prompt pop, ballistic cut-meter clip
const varTimes = [11.0, 11.007, 11.05, 11.18, 11.42, 11.95, 14.8, 16.5];
for (let i = 0; i < varTimes.length; i++) {
  const t = varTimes[i];
  const leadingFlipped = i >= 1;
  const h = baseHud({
    score_self: leadingFlipped ? 5 : 8,
    score_leader: leadingFlipped ? 9 : 6,
    time_remaining: Math.max(0, 420 - Math.floor(t - 11)),
    weapon: { id: "assault_rifle", mag: Math.max(1, 16 - i * 2), mag_max: 32, reserve: 128, heat: 0, charge: 0, uses_battery: false },
    kill_feed: i >= 1 && i < 6 ? [{ killer: "Chief", victim: "Bot1", weapon: "Battle Rifle" }] : [],
    medals: i >= 2 && i < 6 ? [{ id: "double_kill", label: "Double Kill" }] : [],
    pickup_prompt: i >= 1 && i < 5 ? "[E] Swap for Sniper Rifle" : "",
  });
  stepAndVerify(`var-dt-${i}`, "draw", { hud: h, memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: t, gameplayActive: true });
}

// 8. Scoreboard enter, highlight pulse (partial redraw!), and exit
opt.overlay.showScoreboard = ref.overlay.showScoreboard = true;
stepAndVerify("scoreboard-enter", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 17.0, gameplayActive: true }, false);
const sbPulse = stepAndVerify("scoreboard-pulse", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 17.1, gameplayActive: true }, false);
assert.ok(sbPulse.hud.clearedPixels > 0 && sbPulse.hud.clearedPixels < opt.hudCanvas.width * opt.hudCanvas.height * 0.25, `scoreboard pulse should partial-redraw local row, cleared ${sbPulse.hud.clearedPixels}`);
opt.overlay.showScoreboard = ref.overlay.showScoreboard = false;
stepAndVerify("scoreboard-exit", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 17.2, gameplayActive: true });

// 9. Forge editor transitions & idle quiet phase
const edState = { valid: true, holding: false, selected: false, budget: 1000, spent: 250 };
stepAndVerify("editor-enter", "editor", { state: edState, timeSec: 20.0, menuOpen: false }, false);
const edQuiet = stepAndVerify("editor-quiet", "editor", { state: edState, timeSec: 20.2, menuOpen: false }, false);
assert.equal(edQuiet.hud.clearCalls, 0, "editor quiet ping phase skips clear");
stepAndVerify("editor-ping", "editor", { state: edState, timeSec: 21.3, menuOpen: false }, false);
stepAndVerify("editor-menu-open", "editor", { state: { ...edState, holding: true, spent: 400 }, timeSec: 21.4, menuOpen: true }, false);
stepAndVerify("editor-to-gameplay", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 21.5, gameplayActive: true });

// 10. Death/respawn, !hud, external main.js:605 clearRect + messages.reset(), loadReticles, and resize
const deadFrame = createH3rfBuffer({ alive: false });
stepAndVerify("dead-1", "draw", { hud: baseHud({ alive: false, respawn_timer: 4.9 }), memBuffer: deadFrame.buf, renderPtr: deadFrame.ptr, timeSec: 23.0, gameplayActive: true });
const dead2 = stepAndVerify("dead-2", "draw", { hud: baseHud({ alive: false, respawn_timer: 4.8 }), memBuffer: deadFrame.buf, renderPtr: deadFrame.ptr, timeSec: 23.05, gameplayActive: true });
assert.equal(dead2.hud.clearCalls, 0, "dead #hud-canvas should stay clean without clear");
assert.equal(dead2.gl.texSubImageCalls, 0, "dead curved HUD between respawn seconds skips upload");

stepAndVerify("null-hud-1", "draw", { hud: null, memBuffer: null, renderPtr: 0, timeSec: 23.1, gameplayActive: false }, false);
const null2 = stepAndVerify("null-hud-2", "draw", { hud: null, memBuffer: null, renderPtr: 0, timeSec: 23.2, gameplayActive: false }, false);
assert.equal(null2.hud.clearCalls, 0, "repeated null hud skips clear");

// External clearRect + messages.reset() (simulating main.js _prepareFirstFrame cleanup)
stepAndVerify("pre-warmup-clear", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 23.3, gameplayActive: true });
opt.overlay.ctx.clearRect(0, 0, opt.hudCanvas.width, opt.hudCanvas.height);
opt.overlay.messages.reset();
ref.overlay.messages.reset();
stepAndVerify("post-warmup-clear", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 23.3, gameplayActive: true });
assert.ok(countNonZeroAlpha(opt.hudCanvas.data, opt.hudCanvas.width, opt.hudCanvas.height, 0.35, 0.35, 0.65, 0.75) > 20, "reticle must redraw after external clearRect");

// Reload reticles + resize viewport & curvedHud drawingBuffer
opt.overlay.loadReticles(reticlesMeta, reticlesAtlas);
ref.overlay.loadReticles(reticlesMeta, reticlesAtlas);
opt.hudCanvas.clientWidth = ref.hudCanvas.clientWidth = 520;
opt.hudCanvas.clientHeight = ref.hudCanvas.clientHeight = 290;
opt.gl.drawingBufferWidth = ref.gl.drawingBufferWidth = 640;
opt.gl.drawingBufferHeight = ref.gl.drawingBufferHeight = 360;
stepAndVerify("after-resize-reload", "draw", { hud: baseHud(), memBuffer: quietFrame.buf, renderPtr: quietFrame.ptr, timeSec: 23.4, gameplayActive: true });
assert.equal(opt.hudCanvas.width, 1040);
assert.equal(opt.hudCanvas.height, 580);
assert.equal(opt.curved.canvas.width, 640);
assert.equal(opt.curved.canvas.height, 360);
assert.equal(opt.curved.texWidth, 640);
assert.equal(opt.curved.texHeight, 360);

// 11. Standalone HudOverlay without CurvedHud (curved = null)
{
  pixelModeForCreate = true;
  globalThis.window.devicePixelRatio = 2;
  const standaloneCanvas = new SoftwareCanvas(960, 540, true);
  standaloneCanvas.clientWidth = 480;
  standaloneCanvas.clientHeight = 270;
  const standalone = new HudOverlay(standaloneCanvas, null);
  const sFont = new HudFont(fontsMeta, fontsAtlas, () => new SoftwareCanvas(1, 1, true));
  standalone.widgets.font = standalone.matchHud.font = standalone.messages.font = sFont;
  standalone.loadReticles(reticlesMeta, reticlesAtlas);
  standalone.widgets.load(displayLayout(widgetsMeta), widgetsAtlas);
  standalone.matchHud.load(displayLayout(matchMeta), matchAtlas);
  standalone.messages.load(displayLayout(messagesMeta), messagesAtlas);
  standalone.scoreboard.load(scoreboardMeta, scoreboardAtlas);
  standalone.draw(baseHud(), quietFrame.buf, quietFrame.ptr, 2.0, true);
  standaloneCanvas.getContext("2d").resetMetrics();
  standalone.draw(baseHud(), quietFrame.buf, quietFrame.ptr, 2.1, true);
  assert.equal(standaloneCanvas.getContext("2d").metrics.clearCalls, 0, "standalone idle skips clear");
}

// 12. Method-call spy compatibility (matching verify_hud_view.mjs expectations)
{
  const spyH = makeHarness(640, 360, 1, "100", false);
  const { overlay, curved } = spyH;
  const counts = {};
  for (const [name, obj, method] of [
    ["board", overlay.scoreboard, "draw"],
    ["feed", overlay.messages, "draw"],
    ["inventory", overlay.widgets, "draw"],
    ["reticle", overlay, "_drawReticle"],
    ["visor", overlay.widgets, "drawVisor"],
    ["panel", overlay.matchHud, "drawScorePanel"],
    ["scope", overlay, "_drawScope"],
    ["project", curved, "composite"],
  ]) {
    const orig = obj[method];
    counts[name] = 0;
    obj[method] = function (...a) {
      counts[name]++;
      return orig.apply(this, a);
    };
  }
  overlay.draw(baseHud({ zoom_level: 0 }), quietFrame.buf, quietFrame.ptr, 2.0, true);
  const z0 = { ...counts };
  overlay.draw(baseHud({ zoom_level: 0 }), quietFrame.buf, quietFrame.ptr, 2.1, true);
  assert.equal(counts.visor, z0.visor, "visor suppressed while zoomed");
  assert.ok(counts.scope > z0.scope && counts.reticle > z0.reticle, "scope & reticle hooks run while idle zoomed");

  overlay.showScoreboard = true;
  const sb0 = { ...counts };
  overlay.draw(baseHud(), quietFrame.buf, quietFrame.ptr, 2.2, true);
  assert.ok(counts.board > sb0.board, "scoreboard draw hook runs");
  for (const k of ["reticle", "visor", "inventory", "project", "panel", "feed"]) {
    assert.equal(counts[k], sb0[k], `${k} must not run during scoreboard`);
  }
  overlay.showScoreboard = false;

  const d0 = { ...counts };
  overlay.draw(baseHud({ alive: false, respawn_timer: 4.5 }), deadFrame.buf, deadFrame.ptr, 2.3, true);
  for (const k of ["reticle", "visor", "inventory"]) assert.equal(counts[k], d0[k], `${k} suppressed while dead`);
  assert.ok(counts.feed > d0.feed, "messages draw hook runs while dead");
}

// --- PART 2: HIGH-DPI RETINA DIMENSION CHECKS & COST BENCHMARK ---
const retinaScales = { auto: [1957, 1177], 100: [3488, 2098], 75: [2616, 1574], 50: [1744, 1049], 42: [1465, 881], 33: [1151, 692], 25: [872, 525] };
const bench = makeHarness(1744, 1049, 2, "auto", false);
for (const [setting, [expectedW, expectedH]] of Object.entries(retinaScales)) {
  const [sw, sh] = sceneSize(3488, 2098, 2, setting);
  assert.deepEqual([sw, sh], [expectedW, expectedH], `sceneSize(${setting})`);
  bench.gl.drawingBufferWidth = sw;
  bench.gl.drawingBufferHeight = sh;
  bench.overlay.draw(baseHud(), quietFrame.buf, quietFrame.ptr, 2.0, true);
  assert.deepEqual([bench.hudCanvas.width, bench.hudCanvas.height], [3488, 2098], `#hud-canvas native at ${setting}`);
  assert.deepEqual([bench.curved.canvas.width, bench.curved.canvas.height], [expectedW, expectedH], `curved canvas at ${setting}`);
  assert.deepEqual([bench.curved.texWidth, bench.curved.texHeight], [expectedW, expectedH], `curved texture at ${setting}`);
}

// 180-frame (3s @ 60Hz) Retina workload at scale="auto" (3488x2098 #hud-canvas, 1957x1177 curved)
bench.gl.drawingBufferWidth = 1957;
bench.gl.drawingBufferHeight = 1177;
bench.overlay.draw(baseHud(), quietFrame.buf, quietFrame.ptr, 0, true);
bench.hudCanvas.getContext("2d").resetMetrics();
bench.curved.canvas.getContext("2d").resetMetrics();
bench.gl.resetMetrics();

const FRAMES = 180;
const hudFullPx = 3488 * 2098;
const curvedFullPx = 1957 * 1177;
for (let i = 0; i < FRAMES; i++) {
  const t = (i + 1) / 60;
  // Realistic mix: 60 frames idle, 60 frames idle BR scope, 60 frames active combat (red reticle toggles + radar blips + turning)
  const zoomed = i >= 60 && i < 120;
  const combat = i >= 120;
  const h3 = createH3rfBuffer({ camYaw: combat ? i * 0.05 : 0.4 });
  const h = baseHud({
    zoom_level: zoomed ? 0 : -1,
    red_reticle: combat && (Math.floor(i / 10) % 2 === 0),
    radar_blips: combat ? blips : [],
    time_remaining: 420 - Math.floor(t),
  });
  bench.overlay.draw(h, h3.buf, h3.ptr, t, true);
}

const hudM = bench.hudCanvas.getContext("2d").metrics;
const curM = bench.curved.canvas.getContext("2d").metrics;
const glM = bench.gl.metrics;

const baselineHudClearPx = FRAMES * hudFullPx;
const baselineCurvedClearPx = FRAMES * curvedFullPx;
const baselineUploadPx = FRAMES * curvedFullPx;

const hudClearSavedPct = (1 - hudM.clearedPixels / baselineHudClearPx) * 100;
const curvedClearSavedPct = (1 - curM.clearedPixels / baselineCurvedClearPx) * 100;
const uploadSavedPct = (1 - glM.uploadedPixels / baselineUploadPx) * 100;
const skippedUploads = FRAMES - (glM.texImageCalls + glM.texSubImageCalls);

assert.ok(hudClearSavedPct > 90, `expected >90% #hud-canvas clear reduction, got ${hudClearSavedPct.toFixed(1)}%`);
assert.ok(curvedClearSavedPct > 85, `expected >85% curved clear reduction, got ${curvedClearSavedPct.toFixed(1)}%`);
assert.ok(uploadSavedPct > 85, `expected >85% curved GPU upload reduction, got ${uploadSavedPct.toFixed(1)}%`);

console.log(
  `PASS verify_hud_cost: ${pixelFramesChecked} pixel-exact frames (0 diffs), 7 Retina scales verified; ` +
  `180f Retina workload: #hud-canvas clear -${hudClearSavedPct.toFixed(1)}% (${hudM.clearCalls}/${FRAMES} clears), ` +
  `curved clear -${curvedClearSavedPct.toFixed(1)}%, GPU upload -${uploadSavedPct.toFixed(1)}% ` +
  `(${skippedUploads}/${FRAMES} uploads skipped, ${(glM.uploadedPixels * 4 / 1e6).toFixed(1)} MB vs ${(baselineUploadPx * 4 / 1e6).toFixed(1)} MB)`
);
