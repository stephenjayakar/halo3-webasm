export function createMat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function identity(out) {
  out.fill(0);
  out[0] = out[5] = out[10] = out[15] = 1;
  return out;
}

export function perspective(out, fovyRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovyRad * 0.5);
  const nf = 1.0 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

// Z-up right-handed view matrix
export function lookAtZUp(out, ex, ey, ez, tx, ty, tz) {
  let fx = tx - ex, fy = ty - ey, fz = tz - ez;
  let fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;

  // right = forward x up(0,0,1) = (fy, -fx, 0)
  let rx = fy, ry = -fx, rz = 0;
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-6) {
    rx = 1; ry = 0; rz = 0;
  } else {
    rx /= rl; ry /= rl;
  }

  // camUp = right x forward
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  out[0] = rx;  out[1] = ux;  out[2] = -fx; out[3] = 0;
  out[4] = ry;  out[5] = uy;  out[6] = -fy; out[7] = 0;
  out[8] = rz;  out[9] = uz;  out[10] = -fz; out[11] = 0;
  out[12] = -(rx * ex + ry * ey + rz * ez);
  out[13] = -(ux * ex + uy * ey + uz * ez);
  out[14] = fx * ex + fy * ey + fz * ez;
  out[15] = 1;
  return out;
}

export function mul(out, a, b) {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];

  for (let c = 0; c < 4; c++) {
    const o = c * 4;
    const b0 = b[o], b1 = b[o + 1], b2 = b[o + 2], b3 = b[o + 3];
    out[o]     = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[o + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[o + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[o + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
  return out;
}

export function fromBasis(out, pos, fwd, left, up, scale = 1) {
  out[0] = fwd[0] * scale;  out[1] = fwd[1] * scale;  out[2] = fwd[2] * scale;  out[3] = 0;
  out[4] = left[0] * scale; out[5] = left[1] * scale; out[6] = left[2] * scale; out[7] = 0;
  out[8] = up[0] * scale;   out[9] = up[1] * scale;   out[10] = up[2] * scale;  out[11] = 0;
  out[12] = pos[0];         out[13] = pos[1];         out[14] = pos[2];         out[15] = 1;
  return out;
}

// Rz(yaw) * Ry(pitch) * Rx(roll) with non-uniform or uniform scale
export function fromPosYawPitchRoll(out, px, py, pz, yaw, pitch, roll, sx = 1, sy = sx, sz = sx) {
  const cz = Math.cos(yaw), szz = Math.sin(yaw);
  const cy = Math.cos(pitch), syy = -Math.sin(pitch);
  const cx = Math.cos(roll), sxx = Math.sin(roll);

  out[0] = (cz * cy) * sx;
  out[1] = (szz * cy) * sx;
  out[2] = (-syy) * sx;
  out[3] = 0;

  out[4] = (cz * syy * sxx - szz * cx) * sy;
  out[5] = (szz * syy * sxx + cz * cx) * sy;
  out[6] = (cy * sxx) * sy;
  out[7] = 0;

  out[8] = (cz * syy * cx + szz * sxx) * sz;
  out[9] = (szz * syy * cx - cz * sxx) * sz;
  out[10] = (cy * cx) * sz;
  out[11] = 0;

  out[12] = px;
  out[13] = py;
  out[14] = pz;
  out[15] = 1;
  return out;
}

export function fromPosScale(out, px, py, pz, sx, sy = sx, sz = sx) {
  out.fill(0);
  out[0] = sx;
  out[5] = sy;
  out[10] = sz;
  out[12] = px;
  out[13] = py;
  out[14] = pz;
  out[15] = 1;
  return out;
}
