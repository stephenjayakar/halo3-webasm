// Test-only JS numerical equivalence oracle mirroring the Halo 3 C++ @source routines
// in crates/h3-sim/native/impact_decals.cpp.in. Never imported by production web/src code.

const DEG_TO_RAD = 0.017453292;
const EPS = 0.0001;

export function randomSeedNext(state) {
  state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
  return state.seed;
}

export function realRandomRange(state, lower, upper) {
  randomSeedNext(state);
  const fraction = (state.seed >>> 16) * 1.5259022e-5;
  return lower + (upper - lower) * fraction;
}

export function realRandomRangeRotl(state, lower, upper) {
  randomSeedNext(state);
  const s = state.seed;
  const rot = ((s << 16) | (s >>> 16)) >>> 0;
  return lower + (upper - lower) * ((rot & 0xffff) * 1.5259022e-5);
}

export function randomRangeInt(state, lower, upper) {
  randomSeedNext(state);
  return lower + ((((upper - lower) * (state.seed >>> 16)) >>> 16) | 0);
}

function normalize3(v, fallback = null) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (Math.abs(len) >= EPS) {
    const inv = 1 / len;
    v[0] *= inv;
    v[1] *= inv;
    v[2] *= inv;
    return len;
  }
  if (fallback) {
    v[0] = fallback[0];
    v[1] = fallback[1];
    v[2] = fallback[2];
  }
  return 0;
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b, out) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

function matrix4x3RotationFromAxisAngle(axis, s, c) {
  const ax = axis[0], ay = axis[1], az = axis[2];
  const xx = ax * ax, yy = ay * ay, zz = az * az;
  const sx = s * ax, sy = s * ay, sz = s * az;
  const xy = ax * ay * (1 - c);
  const zx = az * ax * (1 - c);
  const yz = ay * az * (1 - c);
  return {
    scale: 1,
    fwd: [xx + c * (1 - xx), xy + sz, zx - sy],
    left: [xy - sz, yy + c * (1 - yy), yz + sx],
    up: [zx + sy, yz - sx, zz + c * (1 - zz)],
    pos: [0, 0, 0],
  };
}

function matrix4x3Multiply(m1, m2) {
  const mulV = (m, v) => [
    m.fwd[0] * v[0] + m.left[0] * v[1] + m.up[0] * v[2],
    m.fwd[1] * v[0] + m.left[1] * v[1] + m.up[1] * v[2],
    m.fwd[2] * v[0] + m.left[2] * v[1] + m.up[2] * v[2],
  ];
  const tp = mulV(m1, m2.pos);
  return {
    scale: m1.scale * m2.scale,
    fwd: mulV(m1, m2.fwd),
    left: mulV(m1, m2.left),
    up: mulV(m1, m2.up),
    pos: [
      m1.pos[0] + m1.scale * tp[0],
      m1.pos[1] + m1.scale * tp[1],
      m1.pos[2] + m1.scale * tp[2],
    ],
  };
}

export function oracleResolveImpactDirection(locationId, partFlags, normal, direction) {
  if (partFlags & 1) return [0, 0, -1];
  const n = [normal[0], normal[1], normal[2]];
  normalize3(n, [0, 0, 1]);
  const d = direction ? [direction[0], direction[1], direction[2]] : [-n[0], -n[1], -n[2]];
  normalize3(d, [-n[0], -n[1], -n[2]]);
  switch (locationId) {
    case 0: return n;
    case 1: return d;
    case 2: return [-d[0], -d[1], -d[2]];
    case 3: {
      const s = 2 * dot3(d, n);
      const r = [d[0] - s * n[0], d[1] - s * n[1], d[2] - s * n[2]];
      normalize3(r, n);
      return r;
    }
    case 4: return [0, 0, -1];
    case 5:
    case 6: return [0, 0, 1];
    default: return d;
  }
}

export function oracleBuildSystemProjection(defFlags, point, forward, upOpt, seedState) {
  const fwd = [forward[0], forward[1], forward[2]];
  normalize3(fwd, [1, 0, 0]);
  const up = upOpt
    ? [upOpt[0], upOpt[1], upOpt[2]]
    : Math.abs(fwd[2]) > 0.9999
      ? [0, 1, 0]
      : [0, 0, 1];
  normalize3(up, [0, 0, 1]);
  const left = [0, 0, 0];
  cross3(up, fwd, left);
  normalize3(left, [0, 1, 0]);
  cross3(fwd, left, up);

  let sysFlags = 0;
  let rotation = 0;
  if (defFlags & 1) rotation = realRandomRange(seedState, 0, 6.2831855);
  if (defFlags & 2) {
    randomSeedNext(seedState);
    if ((seedState.seed >>> 31) & 1) sysFlags |= 2;
  }
  if (defFlags & 4) {
    randomSeedNext(seedState);
    if ((seedState.seed >>> 31) & 1) sysFlags |= 4;
  }

  const rot = matrix4x3RotationFromAxisAngle([1, 0, 0], Math.sin(rotation), Math.cos(rotation));
  if (sysFlags & 2) {
    rot.left[0] = -rot.left[0];
    rot.left[1] = -rot.left[1];
    rot.left[2] = -rot.left[2];
  }
  if (sysFlags & 4) {
    rot.up[0] = -rot.up[0];
    rot.up[1] = -rot.up[1];
    rot.up[2] = -rot.up[2];
  }
  const base = { scale: 1, fwd, left, up, pos: [point[0], point[1], point[2]] };
  return {
    matrix: matrix4x3Multiply(base, rot),
    flags: sysFlags,
    rotation,
  };
}

export function oracleEvaluateDecalFunction(fn, input) {
  if (!fn) return 0;
  let val = 0;
  if (fn.type === 1) {
    val = 0;
  } else if (fn.type === 8 && fn.parts) {
    for (const part of fn.parts) {
      if (input <= part.domain_max) {
        if (part.type === 4) {
          val = part.slope * input + part.offset;
        } else if (part.type === 7) {
          const [c0, c1, c2, c3] = part.coeff;
          const x2 = input * input;
          val = c0 * x2 * input + c1 * x2 + c2 * input + c3;
        }
        break;
      }
    }
  }
  if (fn.clamp) val = Math.min(1, Math.max(0, val));
  if (fn.colors) {
    const cols = fn.colors;
    if (cols.length <= 1) return cols[0] ? cols[0].slice() : [1, 1, 1];
    const scaled = val * (cols.length - 1);
    const i0 = Math.min(cols.length - 2, Math.max(0, Math.floor(scaled)));
    const f = scaled - i0;
    const a = cols[i0], b = cols[i0 + 1];
    return [
      a[0] + (b[0] - a[0]) * f,
      a[1] + (b[1] - a[1]) * f,
      a[2] + (b[2] - a[2]) * f,
    ];
  }
  if (fn.constant) return val;
  const [lo, hi] = fn.range || [0, 1];
  return lo + (hi - lo) * val;
}

export function oracleEvaluateDecalFade(age, lifespan, fadeTime, nearDist, farDist, center, camPos) {
  const denom = fadeTime > 0 ? fadeTime : 1e-6;
  const timeFade = Math.min(1, Math.max(0, (lifespan - age) / denom));
  let distFade = 1;
  if (camPos && farDist > nearDist) {
    const d = Math.hypot(
      camPos[0] - center[0],
      camPos[1] - center[1],
      camPos[2] - center[2]
    );
    distFade = Math.min(1, Math.max(0, (farDist - d) / (farDist - nearDist)));
  }
  return timeFade * distFade;
}

export { DEG_TO_RAD };
