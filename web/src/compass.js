// Assault rifle compass evaluation:
// - source/objects/objects.cpp::_string_id_compass (compiled in WASM sim_compass)
// - source/render_methods/render_method_submit.cpp::render_method_submit_update_animated_state
// - source/render_methods/render_method_definitions.cpp::query_texture_transform (case 7)
// - source/math/function_definitions.cpp::c_function_definition::{evaluate_legacy,map_to_output_range_legacy}
// - source/math/periodic_functions.cpp::transition_function_evaluate

const f32 = Math.fround;

export function modelWorldForward(mat, bones, basis) {
  const bx = bones ? bones[0] : 1;
  const by = bones ? bones[1] : 0;
  const bz = bones ? bones[2] : 0;
  const mx = mat[0] * bx + mat[4] * by + mat[8] * bz;
  const my = mat[1] * bx + mat[5] * by + mat[9] * bz;
  const mz = mat[2] * bx + mat[6] * by + mat[10] * bz;
  const wx = basis[0] * mx + basis[3] * my + basis[6] * mz;
  const wy = basis[1] * mx + basis[4] * my + basis[7] * mz;
  const wz = basis[2] * mx + basis[5] * my + basis[8] * mz;
  const len = Math.hypot(wx, wy, wz);
  return len > 1e-6 ? [wx / len, wy / len, wz / len] : [1, 0, 0];
}

export function evaluateType7Frame(inputValue, fn) {
  const count = fn.count | 0;
  if (count <= 1) return 0;
  let value = f32(inputValue);
  if (fn.type === 2) {
    if (fn.transition_type !== 0) {
      throw new Error(`Unsupported transition type ${fn.transition_type}`);
    }
    const t = Math.min(1, Math.max(0, value));
    value = f32(f32(t * f32(fn.transition_upper - fn.transition_lower)) + fn.transition_lower);
  } else if (fn.type === 1) {
    value = 0;
  } else if (fn.type !== 0) {
    throw new Error(`Unsupported compass function type ${fn.type}`);
  }
  if ((fn.flags & 8) && !(value <= fn.excluded_lower)) {
    value = f32(f32(fn.excluded_upper - fn.excluded_lower) + value);
  }
  if (fn.flags & 4) {
    value = Math.min(1, Math.max(0, value));
  }
  if (!fn.constant) {
    if (fn.flags & 4) value = Math.min(1, Math.max(0, value));
    value = f32(fn.lower + f32(f32(fn.upper - fn.lower) * value));
  }
  const rem = f32(value % count);
  const index = Math.trunc(f32(Math.floor(rem)) + 0.5);
  return index < 0 ? 0 : index >= count ? count - 1 : index;
}

export function computeCompassFrame(sim, localNorth, forward, fn) {
  const value = sim.sim_compass(localNorth, forward[0], forward[1], forward[2]);
  return { value, frame: evaluateType7Frame(value, fn) };
}

export function selectModelTile(vMat, vFlags, rounds, digitStart, compassFrame, compassStart) {
  const screenMode = vFlags & 48;
  if (screenMode === 48) {
    if (compassStart >= 0 && compassFrame >= 0) return compassStart + compassFrame;
    return vMat;
  }
  if (rounds >= 0 && screenMode !== 0) {
    const digit = screenMode === 16 ? Math.trunc(rounds / 10) : rounds;
    return digitStart + (digit % 10);
  }
  return vMat;
}
