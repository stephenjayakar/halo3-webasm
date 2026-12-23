// animation_compute_orientations.cpp, compute_node_orientations_from_blend_screen.
// Yaw is interpolated inside one authored row, then pitch between the two rows.
const REAL_EPSILON=1e-4;
const clamp=(v,a,b)=>Math.max(a,Math.min(v,b));

export function blendScreenFrames(bounds,yaw,pitch) {
  const yawFrameCount = bounds.left_frames + bounds.right_frames + 1;
  const pitchFrameCount = bounds.up_frames + bounds.down_frames + 1;

  const yawPerFrame = yaw < 0 ? bounds.right_yaw : bounds.left_yaw;
  let realYaw = yawPerFrame < REAL_EPSILON ? 0 : yaw / yawPerFrame;
  realYaw = clamp(realYaw, -bounds.right_frames, bounds.left_frames) + bounds.right_frames;

  const pitchPerFrame = pitch < 0 ? bounds.down_pitch : bounds.up_pitch;
  let realPitch = pitchPerFrame < REAL_EPSILON ? 0 : pitch / pitchPerFrame;
  realPitch = clamp(realPitch, -bounds.down_frames, bounds.up_frames) + bounds.down_frames;

  const pIdx0 = clamp(Math.floor(realPitch), 0, pitchFrameCount - 1);
  const pIdx1 = clamp(Math.ceil(realPitch), 0, pitchFrameCount - 1);
  const frame0 = pIdx0 * yawFrameCount + realYaw;
  const frame1 = pIdx1 * yawFrameCount + realYaw;
  const frac = realPitch - pIdx0;
  return {frame0,frame1,frac};
}
