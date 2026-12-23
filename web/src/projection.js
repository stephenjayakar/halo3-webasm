// The compiled observer already resolved the camera and first-person FOVs.
// WebGL uses right, up, -forward, while the engine uses forward, left, up.
// Local Reclaimer ViewCamera captures at the default field of view.
export const NEAR_CLIP=1/128, FAR_CLIP=10240;

export function observerView(out, x, y, z, yaw, pitch) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  // Preserve the observer's up axis as pitch + crosshair offset passes 90 degrees.
  out[0] = sy;  out[1] = -sp * cy; out[2] = -cp * cy; out[3] = 0;
  out[4] = -cy; out[5] = -sp * sy; out[6] = -cp * sy; out[7] = 0;
  out[8] = 0;   out[9] = cp;       out[10] = -sp;     out[11] = 0;
  out[12] = -sy * x + cy * y;
  out[13] = sp * (cy * x + sy * y) - cp * z;
  out[14] = cp * (cy * x + sy * y) + sp * z;
  out[15] = 1;
  return out;
}

// chud_draw.cpp, _chud_draw_anchor_crosshair/_chud_draw_anchor_reticle.
// Project (0, -observer.direction_error, -1) into the current viewport.
export function aimHeight(height, fovY, error) {
  return height * 0.5 * (1 + error / Math.tan(fovY * 0.5));
}

// Recover the world basis of the first-person pass. Both views are rigid,
// so inverse(worldView) is its transpose after removing the translations.
// Only marker projection uses the FOV ratio. Surface normals never use it.
export function firstPersonBasis(out, fpView, worldView) {
  for (let col=0;col<3;col++) {
    for (let row=0;row<3;row++) {
      const a=4*row, b=4*col;
      out[3*col+row]=worldView[a]*fpView[b] + worldView[a+1]*fpView[b+1] + worldView[a+2]*fpView[b+2];
    }
  }
  return out;
}

// Convert a marker from the first-person matrices to a world-space point
// whose projected xy is unchanged when the two passes use different FOVs.
export function markerToWorld(marker, fpView, worldView, eye, ratio) {
  const [x,y,z] = marker;
  const right = ratio * (fpView[0] * x + fpView[4] * y + fpView[8] * z);
  const up = ratio * (fpView[1] * x + fpView[5] * y + fpView[9] * z);
  const back = fpView[2] * x + fpView[6] * y + fpView[10] * z;
  return [
    eye[0] + right * worldView[0] + up * worldView[1] + back * worldView[2],
    eye[1] + right * worldView[4] + up * worldView[5] + back * worldView[6],
    eye[2] + right * worldView[8] + up * worldView[9] + back * worldView[10],
  ];
}
