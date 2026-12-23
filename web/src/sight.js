// Anchor the HUD to the same bone transforms used in the model draw pass.
// The view supplies positions only. All selection and eligibility tests live
// in the simulation, so interpolation never changes a subsequent shot.
export class SightMarkers {
  constructor(targets) {
    this.targets = targets;
    this.stride = targets.length * 6;
    this.points = new Float32Array();
  }

  begin(count, eye, yaw, pitch) {
    if (count * this.stride !== this.points.length) {
      this.points = new Float32Array(this.stride * count);
    }
    this.eye = eye;
    this.yaw = yaw;
    this.pitch = pitch;
  }

  capture(unit, model, nodes) {
    let row = unit * this.stride;
    for (const target of this.targets) {
      for (let j = 0; j < target.points.length; ++j) {
        const {node,offset:[x,y,z]} = target.points[j];
        const i = node * 16;
        const a = nodes[i]*x + nodes[i+4]*y + nodes[i+8]*z + nodes[i+12];
        const b = nodes[i+1]*x + nodes[i+5]*y + nodes[i+9]*z + nodes[i+13];
        const c = nodes[i+2]*x + nodes[i+6]*y + nodes[i+10]*z + nodes[i+14];
        const o = row + j * 3;
        for (let k = 0; k < 3; ++k) {
          this.points[o+k] = model[k]*a + model[4+k]*b + model[8+k]*c + model[12+k];
        }
      }
      row += 6;
    }
  }

  apply(sim, hud, renderer) {
    if (!this.points.length || !hud?.player?.alive) return;
    const target = hud.tracking_target;
    const point = target && renderer?.rigs?.targetPosition(target);
    hud.lock_uv = point ? projectTrackingPoint(renderer.viewProj,point) : null;
    const ptr = sim.sim_sight_buffer(this.points.length / 3);
    if (!ptr) throw new Error("Player marker count differs from the active map");
    const buffer = sim.memory.buffer;
    if (this.view?.buffer !== buffer || this.view.byteOffset !== ptr || this.view.length !== this.points.length) {
      this.view = new Float32Array(buffer, ptr, this.points.length);
    }
    this.view.set(this.points);
    const flags = sim.sim_view_reticle(this.eye[0],this.eye[1],this.eye[2],this.yaw,this.pitch);
    if (hud.binoculars) {
      const distance=sim.sim_view_target_range();
      hud.target_distance=distance<0 ? null : distance;
    }
    hud.red_reticle = Boolean(flags & 1);
    hud.friendly_reticle = Boolean(flags & 2);
    hud.headshot_reticle = Boolean(flags & 4);
    hud.plasma_lock = Boolean(flags & 8);
  }
}

// chud.cpp::update_weapon_state supplies a world point. Defer multiplication
// by viewport size until the HUD knows its current device-pixel scale.
export function projectTrackingPoint(m,[x,y,z]) {
  const w=m[3]*x+m[7]*y+m[11]*z+m[15];
  if (!(w>0))return null;
  const u=(m[0]*x+m[4]*y+m[8]*z+m[12])/w;
  const v=(m[1]*x+m[5]*y+m[9]*z+m[13])/w;
  return {x:(1+u)*0.5,y:(1-v)*0.5};
}
