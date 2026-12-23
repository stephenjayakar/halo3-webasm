// c_curved_hud_test (render_cameras.cpp) and chud_util_fx::chud_transform.
// Keyboard prompts and inventory share a virtual canvas. The reticle and scope
// keep their projected aim anchor and the full scoreboard stays in screen space.
//
// The fullscreen PC capture occupies 90% of the viewport. The editing tags
// carry the TV safe area (87%). The extracted layout stays unchanged. Apply
// this display adjustment once for all screen-space CHUD layers. Tested in
// tools/verify_reclaimer.py using shield edges and magazine positions.
export function displayLayout(meta) {
  return {...meta, virtual: {...meta.virtual, safe: [.90, .90]}};
}

// chud_draw.cpp::c_curved_hud_test::inverse_transform at an aim anchor
// on the center meridian. Intersect the viewing ray with the visor. The
// derivatives of hudProjection at that latitude give the two pixel scales.
// Draw the small sight mask directly at the projected center to avoid a
// second bilinear resample of thin strokes on the HUD render target.
export function sightScale({safe, curvature}, inHelmet, aimFraction) {
  const angle = inHelmet ? curvature.fov : .017453292;
  const distance = inHelmet ? curvature.depth : -.9;
  const tx = Math.tan(angle * curvature.aspect), ty = Math.tan(angle);
  const scale = 1 + distance * Math.hypot(1, tx, ty);
  const dy = (1 - 2 * aimFraction) * ty / (scale * safe[1]);
  const t = (distance + Math.sqrt(1 + (1 - distance*distance)*dy*dy)) / (1 + dy*dy);
  const z = t - distance;
  const arc = Math.atan2(tx, Math.hypot(1, ty));
  return [
    safe[1] * arc * scale * z / (tx * t * Math.cos(angle)),
    safe[1] * angle * scale * (1 + distance*z) / (ty * t*t),
  ];
}

export function hudProjection({safe, curvature}, amount) {
  const angle = (1 - amount) * .017453292 + curvature.fov * amount;
  const distance = curvature.depth * amount - (1 - amount) * .9;
  const tx = Math.tan(angle * curvature.aspect), ty = Math.tan(angle);
  const scale = 1 + distance * Math.hypot(1, tx, ty);
  const arc = Math.atan2(tx, Math.hypot(1, ty));
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return (u,v) => {
    // The four corners are mirror pairs. Horizontal great-circle interpolation
    // leaves the top and bottom at equal, opposite latitudes. Interpolate along
    // their common meridian, exactly as the two HLSL normals_interpolate calls.
    const longitude = (2 * u - 1) * arc / safe[0];
    const x = Math.sin(longitude), z = Math.cos(longitude) * cos;
    const latitude = (2 * v - 1) / safe[1] * Math.asin(Math.cos(longitude) * sin);
    const lateral = Math.cos(latitude) / Math.hypot(x,z);
    const factor = scale / Math.max(distance + z * lateral, .00001);
    return [safe[0] * x * lateral * factor / tx, -safe[1] * Math.sin(latitude) * factor / ty];
  };
}

export function hudMesh(spec, amount, columns = 80, rows = 48) {
  const point = hudProjection(spec, amount);
  const vertices = new Float32Array((columns+1) * (rows+1) * 4);
  const indices = new Uint16Array(columns * rows * 6);
  let index = 0;
  for (let j=0; j<=rows; j++) {
    for (let i=0; i<=columns; i++) {
      const u = i / columns, v = j / rows;
      const [x,y] = point(u,v);
      const n = j * (columns+1) + i;
      vertices.set([x,y,u,v],n*4);
      if (i && j) {
        indices.set([n-columns-2,n-1,n,n-columns-2,n,n-columns-1],index);
        index += 6;
      }
    }
  }
  return { vertices, indices };
}

const VS = '#version 300 es\n' +
  'layout(location=0) in vec4 vertex; out vec2 uv;\n' +
  'void main(){gl_Position=vec4(vertex.xy,0.,1.);uv=vertex.zw;}';
const FS = '#version 300 es\n' +
  'precision highp float; in vec2 uv; uniform sampler2D u_layer; out vec4 color;\n' +
  'void main(){color=texture(u_layer,uv);}';

const OP_DRAW_IMAGE = 1;
const OP_FILL_RECT = 2;
const OP_STROKE_RECT = 3;
const OP_FILL_TEXT = 4;
const OP_STROKE_TEXT = 5;
const OP_FILL_PATH = 6;
const OP_STROKE_PATH = 7;
const OP_CLEAR_RECT = 8;

const FULL_CANVAS_BLENDS = new Set([
  "copy",
  "source-in",
  "source-out",
  "destination-in",
  "destination-atop",
]);

class RecordedGradient {
  constructor(kind, params) {
    this.kind = kind;
    this.params = params;
    this.stops = [];
  }

  addColorStop(offset, color) {
    this.stops.push(Number(offset), String(color));
  }
}

function styleEquals(a, b) {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string" || !a || !b) return false;
  if (a.kind !== b.kind) return false;
  const pa = a.params, pb = b.params;
  if (pa.length !== pb.length) return false;
  for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return false;
  const sa = a.stops, sb = b.stops;
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
  return true;
}

function materializeStyle(ctx, style) {
  if (typeof style === "string") return style;
  const p = style.params;
  const g = style.kind === "radial"
    ? ctx.createRadialGradient(p[0], p[1], p[2], p[3], p[4], p[5])
    : ctx.createLinearGradient(p[0], p[1], p[2], p[3]);
  const s = style.stops;
  for (let i = 0; i < s.length; i += 2) g.addColorStop(s[i], s[i + 1]);
  return g;
}

function arrayEquals(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function clipsEquals(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i], cb = b[i];
    if (
      ca.fillRule !== cb.fillRule ||
      ca.a !== cb.a || ca.b !== cb.b || ca.c !== cb.c ||
      ca.d !== cb.d || ca.e !== cb.e || ca.f !== cb.f ||
      !arrayEquals(ca.path, cb.path)
    ) return false;
  }
  return true;
}

function cmdEquals(a, b) {
  if (
    a.op !== b.op ||
    a.a !== b.a || a.b !== b.b || a.c !== b.c ||
    a.d !== b.d || a.e !== b.e || a.f !== b.f ||
    a.alpha !== b.alpha ||
    a.blend !== b.blend ||
    a.shadowBlur !== b.shadowBlur ||
    a.shadowOffsetX !== b.shadowOffsetX ||
    a.shadowOffsetY !== b.shadowOffsetY ||
    a.shadowColor !== b.shadowColor ||
    a.smoothing !== b.smoothing ||
    !clipsEquals(a.clips, b.clips)
  ) return false;

  switch (a.op) {
    case OP_DRAW_IMAGE:
      return (
        a.img === b.img &&
        a.imgW === b.imgW &&
        a.imgH === b.imgH &&
        a.argCount === b.argCount &&
        a.sx === b.sx && a.sy === b.sy && a.sw === b.sw && a.sh === b.sh &&
        a.dx === b.dx && a.dy === b.dy && a.dw === b.dw && a.dh === b.dh
      );
    case OP_FILL_RECT:
      return (
        a.dx === b.dx && a.dy === b.dy && a.dw === b.dw && a.dh === b.dh &&
        styleEquals(a.style, b.style)
      );
    case OP_STROKE_RECT:
      return (
        a.dx === b.dx && a.dy === b.dy && a.dw === b.dw && a.dh === b.dh &&
        a.lineWidth === b.lineWidth && a.lineCap === b.lineCap &&
        a.lineJoin === b.lineJoin && a.miterLimit === b.miterLimit &&
        styleEquals(a.style, b.style) &&
        arrayEquals(a.lineDash, b.lineDash)
      );
    case OP_CLEAR_RECT:
      return a.dx === b.dx && a.dy === b.dy && a.dw === b.dw && a.dh === b.dh;
    case OP_FILL_TEXT:
      return (
        a.text === b.text && a.dx === b.dx && a.dy === b.dy && a.maxW === b.maxW &&
        a.font === b.font && a.align === b.align && a.baseline === b.baseline &&
        styleEquals(a.style, b.style)
      );
    case OP_STROKE_TEXT:
      return (
        a.text === b.text && a.dx === b.dx && a.dy === b.dy && a.maxW === b.maxW &&
        a.font === b.font && a.align === b.align && a.baseline === b.baseline &&
        a.lineWidth === b.lineWidth && a.lineCap === b.lineCap &&
        a.lineJoin === b.lineJoin && a.miterLimit === b.miterLimit &&
        styleEquals(a.style, b.style) &&
        arrayEquals(a.lineDash, b.lineDash)
      );
    case OP_FILL_PATH:
      return (
        a.fillRule === b.fillRule &&
        styleEquals(a.style, b.style) &&
        arrayEquals(a.path, b.path)
      );
    case OP_STROKE_PATH:
      return (
        a.lineWidth === b.lineWidth && a.lineCap === b.lineCap &&
        a.lineJoin === b.lineJoin && a.miterLimit === b.miterLimit &&
        styleEquals(a.style, b.style) &&
        arrayEquals(a.lineDash, b.lineDash) &&
        arrayEquals(a.path, b.path)
      );
    default:
      return false;
  }
}

function replayPath(ctx, ops) {
  ctx.beginPath();
  for (let i = 0; i < ops.length; ) {
    const t = ops[i++];
    if (t === 0) {
      ctx.moveTo(ops[i], ops[i + 1]);
      i += 2;
    } else if (t === 1) {
      ctx.lineTo(ops[i], ops[i + 1]);
      i += 2;
    } else if (t === 2) {
      ctx.closePath();
    } else if (t === 3) {
      ctx.rect(ops[i], ops[i + 1], ops[i + 2], ops[i + 3]);
      i += 4;
    } else if (t === 4) {
      ctx.arc(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5]);
      i += 6;
    } else if (t === 5) {
      ctx.quadraticCurveTo(ops[i], ops[i + 1], ops[i + 2], ops[i + 3]);
      i += 4;
    } else if (t === 6) {
      ctx.bezierCurveTo(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5]);
      i += 6;
    } else if (t === 7) {
      ctx.ellipse(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5], ops[i + 6], ops[i + 7]);
      i += 8;
    }
  }
}

function hasActiveShadow(color, blur, ox, oy) {
  if (blur === 0 && ox === 0 && oy === 0) return false;
  return Boolean(color && color !== "rgba(0, 0, 0, 0)" && color !== "rgba(0,0,0,0)" && color !== "transparent");
}

function diffCommands(prev, prevLen, curr, currLen, out) {
  out.length = 0;
  let prefix = 0;
  const minLen = prevLen < currLen ? prevLen : currLen;
  while (prefix < minLen && cmdEquals(prev[prefix], curr[prefix])) prefix++;
  if (prefix === prevLen && prefix === currLen) return;

  if (prevLen === currLen) {
    for (let i = prefix; i < prevLen; i++) {
      if (!cmdEquals(prev[i], curr[i])) {
        out.push(prev[i], curr[i]);
      }
    }
    return;
  }

  let suffix = 0;
  while (
    prefix + suffix < prevLen &&
    prefix + suffix < currLen &&
    cmdEquals(prev[prevLen - 1 - suffix], curr[currLen - 1 - suffix])
  ) {
    suffix++;
  }

  const pStart = prefix, pEnd = prevLen - suffix;
  const cStart = prefix, cEnd = currLen - suffix;
  const aLen = pEnd - pStart;
  const bLen = cEnd - cStart;

  if (aLen === 0) {
    for (let j = cStart; j < cEnd; j++) out.push(curr[j]);
    return;
  }
  if (bLen === 0) {
    for (let i = pStart; i < pEnd; i++) out.push(prev[i]);
    return;
  }

  if (aLen * bLen <= 4096) {
    const cols = bLen + 1;
    const dp = new Uint16Array((aLen + 1) * cols);
    for (let i = aLen - 1; i >= 0; i--) {
      const pi = prev[pStart + i];
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = bLen - 1; j >= 0; j--) {
        if (cmdEquals(pi, curr[cStart + j])) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const d = dp[nextRow + j];
          const r = dp[row + j + 1];
          dp[row + j] = d >= r ? d : r;
        }
      }
    }
    let i = 0, j = 0;
    while (i < aLen && j < bLen) {
      if (cmdEquals(prev[pStart + i], curr[cStart + j])) {
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        out.push(prev[pStart + i]);
        i++;
      } else {
        out.push(curr[cStart + j]);
        j++;
      }
    }
    while (i < aLen) out.push(prev[pStart + i++]);
    while (j < bLen) out.push(curr[cStart + j++]);
    return;
  }

  for (let i = pStart; i < pEnd; i++) out.push(prev[i]);
  for (let j = cStart; j < cEnd; j++) out.push(curr[j]);
}

function mergeDirtyRects(cmds, canvasW, canvasH) {
  if (cmds.length === 0) return { full: false, rects: [] };
  const fullArea = canvasW * canvasH;
  const rects = [];
  for (let i = 0; i < cmds.length; i++) {
    const c = cmds[i];
    if (c.x1 <= c.x0 || c.y1 <= c.y0) continue;
    if ((c.x1 - c.x0) * (c.y1 - c.y0) >= fullArea * 0.55) {
      return { full: true, rects: [{ x: 0, y: 0, w: canvasW, h: canvasH }] };
    }
    rects.push({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 });
  }
  if (rects.length === 0) return { full: false, rects: [] };

  let merged = true;
  while (merged && rects.length > 1) {
    merged = false;
    for (let i = 0; i < rects.length && !merged; i++) {
      const a = rects[i];
      const areaA = (a.x1 - a.x0) * (a.y1 - a.y0);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        const overlaps = a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
        const ux0 = a.x0 < b.x0 ? a.x0 : b.x0;
        const uy0 = a.y0 < b.y0 ? a.y0 : b.y0;
        const ux1 = a.x1 > b.x1 ? a.x1 : b.x1;
        const uy1 = a.y1 > b.y1 ? a.y1 : b.y1;
        const unionArea = (ux1 - ux0) * (uy1 - uy0);
        const areaB = (b.x1 - b.x0) * (b.y1 - b.y0);
        if (overlaps || unionArea <= (areaA + areaB) * 1.25 + 4096) {
          a.x0 = ux0; a.y0 = uy0; a.x1 = ux1; a.y1 = uy1;
          rects.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }

  while (rects.length > 4) {
    let bestI = 0, bestJ = 1, bestWaste = Infinity;
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i], areaA = (a.x1 - a.x0) * (a.y1 - a.y0);
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j], areaB = (b.x1 - b.x0) * (b.y1 - b.y0);
        const ux0 = a.x0 < b.x0 ? a.x0 : b.x0;
        const uy0 = a.y0 < b.y0 ? a.y0 : b.y0;
        const ux1 = a.x1 > b.x1 ? a.x1 : b.x1;
        const uy1 = a.y1 > b.y1 ? a.y1 : b.y1;
        const waste = (ux1 - ux0) * (uy1 - uy0) - areaA - areaB;
        if (waste < bestWaste) { bestWaste = waste; bestI = i; bestJ = j; }
      }
    }
    const a = rects[bestI], b = rects[bestJ];
    a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0);
    a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1);
    rects.splice(bestJ, 1);
    let overlapPass = true;
    while (overlapPass && rects.length > 1) {
      overlapPass = false;
      for (let i = 0; i < rects.length && !overlapPass; i++) {
        const p = rects[i];
        for (let j = i + 1; j < rects.length; j++) {
          const q = rects[j];
          if (p.x0 <= q.x1 && q.x0 <= p.x1 && p.y0 <= q.y1 && q.y0 <= p.y1) {
            p.x0 = Math.min(p.x0, q.x0); p.y0 = Math.min(p.y0, q.y0);
            p.x1 = Math.max(p.x1, q.x1); p.y1 = Math.max(p.y1, q.y1);
            rects.splice(j, 1);
            overlapPass = true;
            break;
          }
        }
      }
    }
  }

  let totalArea = 0;
  const out = [];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    totalArea += w * h;
    out.push({ x: r.x0, y: r.y0, w, h });
  }
  if (totalArea >= fullArea * 0.55) {
    return { full: true, rects: [{ x: 0, y: 0, w: canvasW, h: canvasH }] };
  }
  return { full: false, rects: out };
}

export class CanvasRecorder {
  constructor(realCtx) {
    this._realCtx = realCtx;
    this._prev = [];
    this._prevLen = 0;
    this._curr = [];
    this._currLen = 0;
    this._diffBuf = [];
    this._valid = false;
    this._lastW = 0;
    this._lastH = 0;
    this._w = 0;
    this._h = 0;
    this._stack = [];
    this._stackLen = 0;
    this._lastMeasureFont = null;
    this._path = [];
    this._pathMinX = Infinity;
    this._pathMinY = Infinity;
    this._pathMaxX = -Infinity;
    this._pathMaxY = -Infinity;
    this._pathWorld = false;
    this._pathA = 1; this._pathB = 0; this._pathC = 0;
    this._pathD = 1; this._pathE = 0; this._pathF = 0;
    this._resetState(1, 1);
  }

  _resetState(sx, sy) {
    this._a = sx; this._b = 0; this._c = 0;
    this._d = sy; this._e = 0; this._f = 0;
    this._alpha = 1;
    this._blend = "source-over";
    this._fillStyle = "#000000";
    this._strokeStyle = "#000000";
    this._lineWidth = 1;
    this._lineCap = "butt";
    this._lineJoin = "miter";
    this._miterLimit = 10;
    this._lineDash = null;
    this._font = "10px sans-serif";
    this._textAlign = "start";
    this._textBaseline = "alphabetic";
    this._shadowColor = "rgba(0, 0, 0, 0)";
    this._shadowBlur = 0;
    this._shadowOffsetX = 0;
    this._shadowOffsetY = 0;
    this._smoothing = true;
    this._clips = null;
    this._stackLen = 0;
    this._path.length = 0;
    this._pathMinX = Infinity;
    this._pathMinY = Infinity;
    this._pathMaxX = -Infinity;
    this._pathMaxY = -Infinity;
    this._pathWorld = false;
  }

  begin(width, height, scaleX = 1, scaleY = 1) {
    this._w = width;
    this._h = height;
    this._currLen = 0;
    this._resetState(scaleX, scaleY);
    return this;
  }

  invalidate(resized = false) {
    this._valid = false;
    if (resized) {
      this._prevLen = 0;
      this._lastW = 0;
      this._lastH = 0;
    }
  }

  markCleared(width, height) {
    this._prevLen = 0;
    this._valid = true;
    this._lastW = width;
    this._lastH = height;
  }

  isEmpty() {
    return this._currLen === 0;
  }

  get globalAlpha() { return this._alpha; }
  set globalAlpha(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && n <= 1) this._alpha = n;
  }

  get globalCompositeOperation() { return this._blend; }
  set globalCompositeOperation(v) {
    if (typeof v === "string" && v) this._blend = v;
  }

  get fillStyle() { return this._fillStyle; }
  set fillStyle(v) {
    if (typeof v === "string" || v instanceof RecordedGradient) this._fillStyle = v;
  }

  get strokeStyle() { return this._strokeStyle; }
  set strokeStyle(v) {
    if (typeof v === "string" || v instanceof RecordedGradient) this._strokeStyle = v;
  }

  get lineWidth() { return this._lineWidth; }
  set lineWidth(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) this._lineWidth = n;
  }

  get lineCap() { return this._lineCap; }
  set lineCap(v) { if (typeof v === "string") this._lineCap = v; }

  get lineJoin() { return this._lineJoin; }
  set lineJoin(v) { if (typeof v === "string") this._lineJoin = v; }

  get miterLimit() { return this._miterLimit; }
  set miterLimit(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) this._miterLimit = n;
  }

  get font() { return this._font; }
  set font(v) { if (typeof v === "string") this._font = v; }

  get textAlign() { return this._textAlign; }
  set textAlign(v) { if (typeof v === "string") this._textAlign = v; }

  get textBaseline() { return this._textBaseline; }
  set textBaseline(v) { if (typeof v === "string") this._textBaseline = v; }

  get shadowColor() { return this._shadowColor; }
  set shadowColor(v) { if (typeof v === "string") this._shadowColor = v; }

  get shadowBlur() { return this._shadowBlur; }
  set shadowBlur(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) this._shadowBlur = n;
  }

  get shadowOffsetX() { return this._shadowOffsetX; }
  set shadowOffsetX(v) {
    const n = Number(v);
    if (Number.isFinite(n)) this._shadowOffsetX = n;
  }

  get shadowOffsetY() { return this._shadowOffsetY; }
  set shadowOffsetY(v) {
    const n = Number(v);
    if (Number.isFinite(n)) this._shadowOffsetY = n;
  }

  get imageSmoothingEnabled() { return this._smoothing; }
  set imageSmoothingEnabled(v) { this._smoothing = Boolean(v); }

  setLineDash(segments) {
    this._lineDash = Array.isArray(segments) && segments.length > 0 ? segments.map(Number) : null;
  }

  getLineDash() {
    return this._lineDash ? this._lineDash.slice() : [];
  }

  createRadialGradient(x0, y0, r0, x1, y1, r1) {
    return new RecordedGradient("radial", [x0, y0, r0, x1, y1, r1]);
  }

  createLinearGradient(x0, y0, x1, y1) {
    return new RecordedGradient("linear", [x0, y0, x1, y1]);
  }

  measureText(text) {
    if (typeof this._realCtx?.measureText === "function") {
      if (this._lastMeasureFont !== this._font) {
        this._realCtx.font = this._font;
        this._lastMeasureFont = this._font;
      }
      return this._realCtx.measureText(text);
    }
    const m = /(\d+(?:\.\d+)?)px/.exec(this._font);
    const px = m ? Number(m[1]) : 16;
    return { width: String(text).length * px * 0.6 };
  }

  save() {
    let slot = this._stack[this._stackLen];
    if (!slot) {
      slot = {};
      this._stack[this._stackLen] = slot;
    }
    slot.a = this._a; slot.b = this._b; slot.c = this._c;
    slot.d = this._d; slot.e = this._e; slot.f = this._f;
    slot.alpha = this._alpha;
    slot.blend = this._blend;
    slot.fillStyle = this._fillStyle;
    slot.strokeStyle = this._strokeStyle;
    slot.lineWidth = this._lineWidth;
    slot.lineCap = this._lineCap;
    slot.lineJoin = this._lineJoin;
    slot.miterLimit = this._miterLimit;
    slot.lineDash = this._lineDash;
    slot.font = this._font;
    slot.textAlign = this._textAlign;
    slot.textBaseline = this._textBaseline;
    slot.shadowColor = this._shadowColor;
    slot.shadowBlur = this._shadowBlur;
    slot.shadowOffsetX = this._shadowOffsetX;
    slot.shadowOffsetY = this._shadowOffsetY;
    slot.smoothing = this._smoothing;
    slot.clips = this._clips;
    this._stackLen++;
  }

  restore() {
    if (this._stackLen <= 0) return;
    const slot = this._stack[--this._stackLen];
    this._a = slot.a; this._b = slot.b; this._c = slot.c;
    this._d = slot.d; this._e = slot.e; this._f = slot.f;
    this._alpha = slot.alpha;
    this._blend = slot.blend;
    this._fillStyle = slot.fillStyle;
    this._strokeStyle = slot.strokeStyle;
    this._lineWidth = slot.lineWidth;
    this._lineCap = slot.lineCap;
    this._lineJoin = slot.lineJoin;
    this._miterLimit = slot.miterLimit;
    this._lineDash = slot.lineDash;
    this._font = slot.font;
    this._textAlign = slot.textAlign;
    this._textBaseline = slot.textBaseline;
    this._shadowColor = slot.shadowColor;
    this._shadowBlur = slot.shadowBlur;
    this._shadowOffsetX = slot.shadowOffsetX;
    this._shadowOffsetY = slot.shadowOffsetY;
    this._smoothing = slot.smoothing;
    this._clips = slot.clips;
  }

  getTransform() {
    return { a: this._a, b: this._b, c: this._c, d: this._d, e: this._e, f: this._f };
  }

  setTransform(a, b, c, d, e, f) {
    if (typeof a === "object" && a !== null) {
      this._a = a.a; this._b = a.b; this._c = a.c;
      this._d = a.d; this._e = a.e; this._f = a.f;
    } else {
      this._a = a; this._b = b; this._c = c;
      this._d = d; this._e = e; this._f = f;
    }
  }

  resetTransform() {
    this._a = 1; this._b = 0; this._c = 0;
    this._d = 1; this._e = 0; this._f = 0;
  }

  transform(ta, tb, tc, td, te, tf) {
    const a = this._a, b = this._b, c = this._c, d = this._d, e = this._e, f = this._f;
    this._a = a * ta + c * tb;
    this._b = b * ta + d * tb;
    this._c = a * tc + c * td;
    this._d = b * tc + d * td;
    this._e = a * te + c * tf + e;
    this._f = b * te + d * tf + f;
  }

  translate(tx, ty) {
    this._e += this._a * tx + this._c * ty;
    this._f += this._b * tx + this._d * ty;
  }

  scale(sx, sy) {
    this._a *= sx; this._b *= sx;
    this._c *= sy; this._d *= sy;
  }

  rotate(rad) {
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const a = this._a, b = this._b, c = this._c, d = this._d;
    this._a = a * cos + c * sin;
    this._b = b * cos + d * sin;
    this._c = -a * sin + c * cos;
    this._d = -b * sin + d * cos;
  }

  beginPath() {
    this._path.length = 0;
    this._pathMinX = Infinity;
    this._pathMinY = Infinity;
    this._pathMaxX = -Infinity;
    this._pathMaxY = -Infinity;
    this._pathWorld = false;
    this._pathA = this._a; this._pathB = this._b; this._pathC = this._c;
    this._pathD = this._d; this._pathE = this._e; this._pathF = this._f;
  }

  _checkPathTransform() {
    if (this._path.length === 0) {
      this._pathA = this._a; this._pathB = this._b; this._pathC = this._c;
      this._pathD = this._d; this._pathE = this._e; this._pathF = this._f;
      return;
    }
    if (
      !this._pathWorld &&
      (this._pathA !== this._a || this._pathB !== this._b || this._pathC !== this._c ||
       this._pathD !== this._d || this._pathE !== this._e || this._pathF !== this._f)
    ) {
      this._pathWorld = true;
    }
  }

  _expandPathPoint(x, y) {
    const px = this._a * x + this._c * y + this._e;
    const py = this._b * x + this._d * y + this._f;
    if (px < this._pathMinX) this._pathMinX = px;
    if (px > this._pathMaxX) this._pathMaxX = px;
    if (py < this._pathMinY) this._pathMinY = py;
    if (py > this._pathMaxY) this._pathMaxY = py;
  }

  moveTo(x, y) {
    this._checkPathTransform();
    this._path.push(0, x, y);
    this._expandPathPoint(x, y);
  }

  lineTo(x, y) {
    this._checkPathTransform();
    this._path.push(1, x, y);
    this._expandPathPoint(x, y);
  }

  closePath() {
    this._path.push(2);
  }

  rect(x, y, w, h) {
    this._checkPathTransform();
    this._path.push(3, x, y, w, h);
    this._expandPathPoint(x, y);
    this._expandPathPoint(x + w, y);
    this._expandPathPoint(x, y + h);
    this._expandPathPoint(x + w, y + h);
  }

  arc(x, y, r, s, e, ccw = false) {
    this._checkPathTransform();
    this._path.push(4, x, y, r, s, e, Boolean(ccw));
    this._expandPathPoint(x - r, y - r);
    this._expandPathPoint(x + r, y - r);
    this._expandPathPoint(x - r, y + r);
    this._expandPathPoint(x + r, y + r);
  }

  quadraticCurveTo(cpx, cpy, x, y) {
    this._checkPathTransform();
    this._path.push(5, cpx, cpy, x, y);
    this._expandPathPoint(cpx, cpy);
    this._expandPathPoint(x, y);
  }

  bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
    this._checkPathTransform();
    this._path.push(6, cp1x, cp1y, cp2x, cp2y, x, y);
    this._expandPathPoint(cp1x, cp1y);
    this._expandPathPoint(cp2x, cp2y);
    this._expandPathPoint(x, y);
  }

  ellipse(x, y, rx, ry, rot, s, e, ccw = false) {
    this._checkPathTransform();
    this._path.push(7, x, y, rx, ry, rot, s, e, Boolean(ccw));
    const r = Math.max(Math.abs(rx), Math.abs(ry));
    this._expandPathPoint(x - r, y - r);
    this._expandPathPoint(x + r, y - r);
    this._expandPathPoint(x - r, y + r);
    this._expandPathPoint(x + r, y + r);
  }

  clip(fillRule) {
    const entry = {
      a: this._pathA, b: this._pathB, c: this._pathC,
      d: this._pathD, e: this._pathE, f: this._pathF,
      path: this._path.slice(),
      fillRule: typeof fillRule === "string" ? fillRule : "",
    };
    this._clips = this._clips ? [...this._clips, entry] : [entry];
  }

  _allocCmd(op) {
    let cmd = this._curr[this._currLen];
    if (!cmd) {
      cmd = {
        op: 0,
        a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
        alpha: 1, blend: "source-over",
        shadowColor: "rgba(0, 0, 0, 0)", shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
        smoothing: true, clips: null,
        x0: 0, y0: 0, x1: 0, y1: 0,
        img: null, imgW: 0, imgH: 0, argCount: 0,
        sx: 0, sy: 0, sw: 0, sh: 0,
        dx: 0, dy: 0, dw: 0, dh: 0,
        style: "", text: "", font: "", align: "", baseline: "", maxW: 0,
        lineWidth: 1, lineCap: "butt", lineJoin: "miter", miterLimit: 10, lineDash: null,
        fillRule: "", path: null,
      };
      this._curr[this._currLen] = cmd;
    }
    this._currLen++;
    cmd.op = op;
    cmd.a = this._a; cmd.b = this._b; cmd.c = this._c;
    cmd.d = this._d; cmd.e = this._e; cmd.f = this._f;
    cmd.alpha = this._alpha;
    cmd.blend = this._blend;
    cmd.shadowColor = this._shadowColor;
    cmd.shadowBlur = this._shadowBlur;
    cmd.shadowOffsetX = this._shadowOffsetX;
    cmd.shadowOffsetY = this._shadowOffsetY;
    cmd.smoothing = this._smoothing;
    cmd.clips = this._clips;
    return cmd;
  }

  _setBounds(cmd, minX, minY, maxX, maxY, extraPad = 2) {
    if (
      FULL_CANVAS_BLENDS.has(cmd.blend) ||
      !Number.isFinite(minX) || !Number.isFinite(minY) ||
      !Number.isFinite(maxX) || !Number.isFinite(maxY)
    ) {
      cmd.x0 = 0; cmd.y0 = 0; cmd.x1 = this._w; cmd.y1 = this._h;
      return;
    }
    let padL = extraPad, padR = extraPad, padT = extraPad, padB = extraPad;
    if (hasActiveShadow(cmd.shadowColor, cmd.shadowBlur, cmd.shadowOffsetX, cmd.shadowOffsetY)) {
      const scaleMax = Math.max(1, Math.hypot(cmd.a, cmd.b), Math.hypot(cmd.c, cmd.d));
      const blur = Math.ceil(cmd.shadowBlur * 2 * scaleMax) + 2;
      const ox = cmd.shadowOffsetX * scaleMax;
      const oy = cmd.shadowOffsetY * scaleMax;
      padL += blur + (ox < 0 ? Math.ceil(-ox) : 0);
      padR += blur + (ox > 0 ? Math.ceil(ox) : 0);
      padT += blur + (oy < 0 ? Math.ceil(-oy) : 0);
      padB += blur + (oy > 0 ? Math.ceil(oy) : 0);
    }
    const x0 = Math.max(0, Math.floor(minX) - padL);
    const y0 = Math.max(0, Math.floor(minY) - padT);
    const x1 = Math.min(this._w, Math.ceil(maxX) + padR);
    const y1 = Math.min(this._h, Math.ceil(maxY) + padB);
    cmd.x0 = x0; cmd.y0 = y0;
    cmd.x1 = x1 > x0 ? x1 : x0;
    cmd.y1 = y1 > y0 ? y1 : y0;
  }

  _setRectBounds(cmd, x, y, w, h, extraPad = 2) {
    const px = cmd.a * x + cmd.c * y + cmd.e;
    const py = cmd.b * x + cmd.d * y + cmd.f;
    const ux = cmd.a * w, uy = cmd.b * w;
    const vx = cmd.c * h, vy = cmd.d * h;
    const minX = px + (ux < 0 ? ux : 0) + (vx < 0 ? vx : 0);
    const maxX = px + (ux > 0 ? ux : 0) + (vx > 0 ? vx : 0);
    const minY = py + (uy < 0 ? uy : 0) + (vy < 0 ? vy : 0);
    const maxY = py + (uy > 0 ? uy : 0) + (vy > 0 ? vy : 0);
    this._setBounds(cmd, minX, minY, maxX, maxY, extraPad);
  }

  drawImage(img, a1, a2, a3, a4, a5, a6, a7, a8) {
    if (!img) return;
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const argc = arguments.length;
    let sx = 0, sy = 0, sw = 0, sh = 0, dx, dy, dw, dh;
    if (argc >= 9) {
      sx = a1; sy = a2; sw = a3; sh = a4;
      dx = a5; dy = a6; dw = a7; dh = a8;
      if (sw === 0 || sh === 0 || dw === 0 || dh === 0) return;
    } else if (argc >= 5) {
      dx = a1; dy = a2; dw = a3; dh = a4;
      if (dw === 0 || dh === 0) return;
    } else {
      dx = a1; dy = a2;
      dw = img.width || 0; dh = img.height || 0;
      if (dw === 0 || dh === 0) return;
    }
    const cmd = this._allocCmd(OP_DRAW_IMAGE);
    cmd.img = img;
    cmd.imgW = img.width || 0;
    cmd.imgH = img.height || 0;
    cmd.argCount = argc >= 9 ? 9 : argc >= 5 ? 5 : 3;
    cmd.sx = sx; cmd.sy = sy; cmd.sw = sw; cmd.sh = sh;
    cmd.dx = dx; cmd.dy = dy; cmd.dw = dw; cmd.dh = dh;
    this._setRectBounds(cmd, dx, dy, dw, dh, 2);
  }

  fillRect(x, y, w, h) {
    if (w === 0 || h === 0) return;
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const cmd = this._allocCmd(OP_FILL_RECT);
    cmd.dx = x; cmd.dy = y; cmd.dw = w; cmd.dh = h;
    cmd.style = this._fillStyle;
    this._setRectBounds(cmd, x, y, w, h, 2);
  }

  strokeRect(x, y, w, h) {
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const cmd = this._allocCmd(OP_STROKE_RECT);
    cmd.dx = x; cmd.dy = y; cmd.dw = w; cmd.dh = h;
    cmd.style = this._strokeStyle;
    cmd.lineWidth = this._lineWidth;
    cmd.lineCap = this._lineCap;
    cmd.lineJoin = this._lineJoin;
    cmd.miterLimit = this._miterLimit;
    cmd.lineDash = this._lineDash;
    const scaleMax = Math.max(Math.hypot(cmd.a, cmd.b), Math.hypot(cmd.c, cmd.d));
    const pad = Math.ceil(this._lineWidth * scaleMax * 2) + 4;
    this._setRectBounds(cmd, x, y, w, h, pad);
  }

  clearRect(x, y, w, h) {
    if (w === 0 || h === 0) return;
    const cmd = this._allocCmd(OP_CLEAR_RECT);
    cmd.dx = x; cmd.dy = y; cmd.dw = w; cmd.dh = h;
    this._setRectBounds(cmd, x, y, w, h, 2);
  }

  _recordText(op, text, x, y, maxWidth) {
    const str = String(text);
    if (!str) return;
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const cmd = this._allocCmd(op);
    cmd.text = str;
    cmd.dx = x; cmd.dy = y;
    cmd.maxW = maxWidth !== undefined && Number.isFinite(Number(maxWidth)) ? Number(maxWidth) : -1;
    cmd.font = this._font;
    cmd.align = this._textAlign;
    cmd.baseline = this._textBaseline;
    cmd.style = op === OP_FILL_TEXT ? this._fillStyle : this._strokeStyle;
    if (op === OP_STROKE_TEXT) {
      cmd.lineWidth = this._lineWidth;
      cmd.lineCap = this._lineCap;
      cmd.lineJoin = this._lineJoin;
      cmd.miterLimit = this._miterLimit;
      cmd.lineDash = this._lineDash;
    }
    const m = /(\d+(?:\.\d+)?)px/.exec(this._font);
    const fontPx = m ? Number(m[1]) : 16;
    const measured = this.measureText(str).width;
    const w = cmd.maxW > 0 ? Math.min(cmd.maxW, measured) : measured;
    const padX = fontPx;
    const padY = fontPx * 0.75;
    let lx, rx;
    if (this._textAlign === "center") {
      lx = x - w * 0.5 - padX; rx = x + w * 0.5 + padX;
    } else if (this._textAlign === "right" || this._textAlign === "end") {
      lx = x - w - padX; rx = x + padX;
    } else {
      lx = x - padX; rx = x + w + padX;
    }
    let ty, by;
    if (this._textBaseline === "top" || this._textBaseline === "hanging") {
      ty = y - padY; by = y + fontPx * 1.5 + padY;
    } else if (this._textBaseline === "bottom" || this._textBaseline === "ideographic") {
      ty = y - fontPx * 1.5 - padY; by = y + padY;
    } else if (this._textBaseline === "middle") {
      ty = y - fontPx - padY; by = y + fontPx + padY;
    } else {
      ty = y - fontPx * 1.4 - padY; by = y + fontPx * 0.6 + padY;
    }
    const strokePad = op === OP_STROKE_TEXT
      ? Math.ceil(this._lineWidth * Math.max(Math.hypot(cmd.a, cmd.b), Math.hypot(cmd.c, cmd.d)) * 2) + 4
      : 2;
    this._setRectBounds(cmd, lx, ty, rx - lx, by - ty, strokePad);
  }

  fillText(text, x, y, maxWidth) {
    this._recordText(OP_FILL_TEXT, text, x, y, maxWidth);
  }

  strokeText(text, x, y, maxWidth) {
    this._recordText(OP_STROKE_TEXT, text, x, y, maxWidth);
  }

  fill(fillRule) {
    if (this._path.length === 0) return;
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const cmd = this._allocCmd(OP_FILL_PATH);
    cmd.style = this._fillStyle;
    cmd.fillRule = typeof fillRule === "string" ? fillRule : "";
    cmd.path = this._path.slice();
    if (this._pathWorld) {
      cmd.x0 = 0; cmd.y0 = 0; cmd.x1 = this._w; cmd.y1 = this._h;
    } else {
      this._setBounds(cmd, this._pathMinX, this._pathMinY, this._pathMaxX, this._pathMaxY, 3);
    }
  }

  stroke() {
    if (this._path.length === 0) return;
    if (this._alpha === 0 && (this._blend === "source-over" || this._blend === "lighter")) return;
    const cmd = this._allocCmd(OP_STROKE_PATH);
    cmd.style = this._strokeStyle;
    cmd.lineWidth = this._lineWidth;
    cmd.lineCap = this._lineCap;
    cmd.lineJoin = this._lineJoin;
    cmd.miterLimit = this._miterLimit;
    cmd.lineDash = this._lineDash;
    cmd.path = this._path.slice();
    if (this._pathWorld) {
      cmd.x0 = 0; cmd.y0 = 0; cmd.x1 = this._w; cmd.y1 = this._h;
    } else {
      const scaleMax = Math.max(Math.hypot(cmd.a, cmd.b), Math.hypot(cmd.c, cmd.d));
      const pad = Math.ceil(this._lineWidth * scaleMax * 2) + 4;
      this._setBounds(cmd, this._pathMinX, this._pathMinY, this._pathMaxX, this._pathMaxY, pad);
    }
  }

  _replaySubset(ctx, rawClearRect, rx, ry, rw, rh, full) {
    const cmds = this._curr;
    const len = this._currLen;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    rawClearRect(rx, ry, rw, rh);
    if (!full) {
      ctx.beginPath();
      ctx.rect(rx, ry, rw, rh);
      ctx.clip();
    }
    const rx1 = rx + rw, ry1 = ry + rh;
    let curAlpha = 1;
    let curBlend = "source-over";
    let curShadowColor = "rgba(0, 0, 0, 0)";
    let curShadowBlur = 0;
    let curShadowOX = 0;
    let curShadowOY = 0;
    let curSmoothing = true;
    let drawn = 0;

    for (let i = 0; i < len; i++) {
      const c = cmds[i];
      if (!full && (c.x1 <= rx || c.x0 >= rx1 || c.y1 <= ry || c.y0 >= ry1)) continue;
      drawn++;
      const clipped = c.clips !== null;
      if (clipped) {
        ctx.save();
        for (let k = 0; k < c.clips.length; k++) {
          const cl = c.clips[k];
          ctx.setTransform(cl.a, cl.b, cl.c, cl.d, cl.e, cl.f);
          replayPath(ctx, cl.path);
          if (cl.fillRule) ctx.clip(cl.fillRule);
          else ctx.clip();
        }
      }

      ctx.setTransform(c.a, c.b, c.c, c.d, c.e, c.f);
      if (clipped || c.alpha !== curAlpha) { ctx.globalAlpha = c.alpha; if (!clipped) curAlpha = c.alpha; }
      if (clipped || c.blend !== curBlend) { ctx.globalCompositeOperation = c.blend; if (!clipped) curBlend = c.blend; }
      if (clipped || c.smoothing !== curSmoothing) { ctx.imageSmoothingEnabled = c.smoothing; if (!clipped) curSmoothing = c.smoothing; }
      if (
        clipped ||
        c.shadowBlur !== curShadowBlur ||
        c.shadowOffsetX !== curShadowOX ||
        c.shadowOffsetY !== curShadowOY ||
        c.shadowColor !== curShadowColor
      ) {
        ctx.shadowColor = c.shadowColor;
        ctx.shadowBlur = c.shadowBlur;
        ctx.shadowOffsetX = c.shadowOffsetX;
        ctx.shadowOffsetY = c.shadowOffsetY;
        if (!clipped) {
          curShadowColor = c.shadowColor;
          curShadowBlur = c.shadowBlur;
          curShadowOX = c.shadowOffsetX;
          curShadowOY = c.shadowOffsetY;
        }
      }

      switch (c.op) {
        case OP_DRAW_IMAGE:
          if (c.argCount === 9) ctx.drawImage(c.img, c.sx, c.sy, c.sw, c.sh, c.dx, c.dy, c.dw, c.dh);
          else if (c.argCount === 5) ctx.drawImage(c.img, c.dx, c.dy, c.dw, c.dh);
          else ctx.drawImage(c.img, c.dx, c.dy);
          break;
        case OP_FILL_RECT:
          ctx.fillStyle = materializeStyle(ctx, c.style);
          ctx.fillRect(c.dx, c.dy, c.dw, c.dh);
          break;
        case OP_STROKE_RECT:
          ctx.strokeStyle = materializeStyle(ctx, c.style);
          ctx.lineWidth = c.lineWidth;
          ctx.lineCap = c.lineCap;
          ctx.lineJoin = c.lineJoin;
          ctx.miterLimit = c.miterLimit;
          if (typeof ctx.setLineDash === "function") ctx.setLineDash(c.lineDash || []);
          ctx.strokeRect(c.dx, c.dy, c.dw, c.dh);
          break;
        case OP_CLEAR_RECT:
          rawClearRect(c.dx, c.dy, c.dw, c.dh);
          break;
        case OP_FILL_TEXT:
          ctx.font = c.font;
          ctx.textAlign = c.align;
          ctx.textBaseline = c.baseline;
          ctx.fillStyle = materializeStyle(ctx, c.style);
          if (c.maxW > 0) ctx.fillText(c.text, c.dx, c.dy, c.maxW);
          else ctx.fillText(c.text, c.dx, c.dy);
          break;
        case OP_STROKE_TEXT:
          ctx.font = c.font;
          ctx.textAlign = c.align;
          ctx.textBaseline = c.baseline;
          ctx.strokeStyle = materializeStyle(ctx, c.style);
          ctx.lineWidth = c.lineWidth;
          ctx.lineCap = c.lineCap;
          ctx.lineJoin = c.lineJoin;
          ctx.miterLimit = c.miterLimit;
          if (typeof ctx.setLineDash === "function") ctx.setLineDash(c.lineDash || []);
          if (c.maxW > 0) ctx.strokeText(c.text, c.dx, c.dy, c.maxW);
          else ctx.strokeText(c.text, c.dx, c.dy);
          break;
        case OP_FILL_PATH:
          ctx.fillStyle = materializeStyle(ctx, c.style);
          replayPath(ctx, c.path);
          if (c.fillRule) ctx.fill(c.fillRule);
          else ctx.fill();
          break;
        case OP_STROKE_PATH:
          ctx.strokeStyle = materializeStyle(ctx, c.style);
          ctx.lineWidth = c.lineWidth;
          ctx.lineCap = c.lineCap;
          ctx.lineJoin = c.lineJoin;
          ctx.miterLimit = c.miterLimit;
          if (typeof ctx.setLineDash === "function") ctx.setLineDash(c.lineDash || []);
          replayPath(ctx, c.path);
          ctx.stroke();
          break;
      }

      if (clipped) {
        ctx.restore();
      }
    }

    ctx.restore();
    this._lastMeasureFont = null;
    return drawn;
  }

  commit(realCtx, rawClearRect, width, height) {
    const resized = !this._valid || this._lastW !== width || this._lastH !== height;
    if (resized) {
      const drawnCommands = this._replaySubset(realCtx, rawClearRect, 0, 0, width, height, true);
      const tmp = this._prev;
      this._prev = this._curr;
      this._curr = tmp;
      this._prevLen = this._currLen;
      this._valid = true;
      this._lastW = width;
      this._lastH = height;
      return {
        changed: true,
        full: true,
        rects: [{ x: 0, y: 0, w: width, h: height }],
        clearedPixels: width * height,
        drawnCommands,
      };
    }

    diffCommands(this._prev, this._prevLen, this._curr, this._currLen, this._diffBuf);
    if (this._diffBuf.length === 0) {
      return { changed: false, full: false, rects: [], clearedPixels: 0, drawnCommands: 0 };
    }

    const { full, rects } = mergeDirtyRects(this._diffBuf, width, height);
    if (!full && rects.length === 0) {
      const tmp = this._prev;
      this._prev = this._curr;
      this._curr = tmp;
      this._prevLen = this._currLen;
      return { changed: false, full: false, rects: [], clearedPixels: 0, drawnCommands: 0 };
    }
    let clearedPixels = 0;
    let drawnCommands = 0;
    if (full) {
      drawnCommands = this._replaySubset(realCtx, rawClearRect, 0, 0, width, height, true);
      clearedPixels = width * height;
    } else {
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        drawnCommands += this._replaySubset(realCtx, rawClearRect, r.x, r.y, r.w, r.h, false);
        clearedPixels += r.w * r.h;
      }
    }

    const tmp = this._prev;
    this._prev = this._curr;
    this._curr = tmp;
    this._prevLen = this._currLen;
    return { changed: true, full, rects, clearedPixels, drawnCommands };
  }
}

export class CurvedHud {
  constructor(gl, linkProgram) {
    this.gl = gl;
    this.program = linkProgram(gl, VS, FS, ["u_layer"]);
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");
    this._rawClearRect = this.ctx.clearRect.bind(this.ctx);
    this._rec = new CanvasRecorder(this.ctx);
    this._began = false;
    this._forceUpload = true;
    this.ctx.clearRect = (x, y, w, h) => {
      this._forceUpload = true;
      if (x <= 0 && y <= 0 && w >= this.canvas.width && h >= this.canvas.height) {
        this._rec.markCleared(this.canvas.width, this.canvas.height);
      } else {
        this._rec.invalidate(false);
      }
      return this._rawClearRect(x, y, w, h);
    };
    this.texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    for (const setting of [gl.TEXTURE_MAG_FILTER,gl.TEXTURE_MIN_FILTER]) {
      gl.texParameteri(gl.TEXTURE_2D, setting, gl.LINEAR);
    }
    for (const setting of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) {
      gl.texParameteri(gl.TEXTURE_2D, setting, gl.CLAMP_TO_EDGE);
    }
    this.meshes = [];
  }

  load(spec) {
    const gl = this.gl;
    for (const old of this.meshes) {
      gl.deleteVertexArray(old.vao);
      gl.deleteBuffer(old.vbo);
      gl.deleteBuffer(old.ibo);
    }
    this.meshes = [0,1].map(amount => {
      const {vertices, indices} = hudMesh(spec, amount);
      const vao = gl.createVertexArray(), vbo = gl.createBuffer(), ibo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      return {vao,vbo,ibo,count:indices.length};
    });
    this._rec.invalidate(false);
    this._forceUpload = true;
  }

  begin(w,h,dpr) {
    const {canvas,gl} = this;
    const width=gl.drawingBufferWidth, height=gl.drawingBufferHeight;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      this._rec.invalidate(true);
      this._forceUpload = true;
    }
    // Keep widget coordinates in CSS pixels even at fractional zoom.
    this._began = true;
    return this._rec.begin(width, height, width*dpr/w, height*dpr/h);
  }

  composite(inHelmet) {
    const {gl,canvas,program} = this;
    const mesh = this.meshes[inHelmet ? 1 : 0];
    let commitInfo = { changed: false, full: false, rects: [] };
    if (this._began) {
      commitInfo = this._rec.commit(this.ctx, this._rawClearRect, canvas.width, canvas.height);
      this._began = false;
    }
    gl.useProgram(program.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    const needsAlloc = this.texWidth !== canvas.width || this.texHeight !== canvas.height;
    if (needsAlloc || this._forceUpload || commitInfo.changed) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      if (needsAlloc) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        this.texWidth = canvas.width;
        this.texHeight = canvas.height;
      } else if (
        this._forceUpload ||
        commitInfo.full ||
        gl.UNPACK_SKIP_PIXELS === undefined ||
        gl.UNPACK_SKIP_ROWS === undefined
      ) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      } else {
        for (let i = 0; i < commitInfo.rects.length; i++) {
          const r = commitInfo.rects[i];
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, r.x);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS, r.y);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        }
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      }
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      this._forceUpload = false;
    }
    gl.uniform1i(program.u.u_layer,0);
    gl.bindVertexArray(mesh.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElements(gl.TRIANGLES,mesh.count,gl.UNSIGNED_SHORT,0);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    gl.useProgram(null);
  }
}
