// Browser counterpart to render/render_water.cpp::render_shading.
// Keep the sampled scene separate from the current draw target.
export const WATER_SCENE_UNIFORMS = [
  "u_waterScene", "u_waterSceneDepth", "u_waterInvViewProj", "u_waterResolved",
];

// H3W1 follows the BSP cluster and triangle order. Render and water vertices
// use separate index buffers. Join corners before deduplicating lightmap seams.
export function indexWaterDepth(water, h3r, meta) {
  if (!water?.present) return null;
  const g = water.pack.geometry;
  const depths = new Map();
  let cursor = 0;
  for (const meshIndex of meta.clusters) {
    const mesh = h3r.meshes[meshIndex];
    let corner = 0;
    for (const run of mesh.runs) {
      const end = corner + run.triCount * 3;
      if (water.materialIndices.includes(run.material)) {
        let values = depths.get(meshIndex);
        if (!values) {
          values = new Float32Array(mesh.vCount).fill(-1);
          depths.set(meshIndex, values);
        }
        for (let i = corner; i < end; ++i) {
          const vi = mesh.indices[i], wi = g.indices[cursor++];
          // Quantization comes from two independent bounding boxes.
          if (wi === undefined || Math.hypot(
            g.positions[wi*3] - mesh.positions[vi*3],
            g.positions[wi*3+1] - mesh.positions[vi*3+1],
            g.positions[wi*3+2] - mesh.positions[vi*3+2]) > .006 ||
            (values[vi] >= 0 && values[vi] !== g.depths[wi])) {
            throw new Error("Water depth and BSP corner mismatch in cluster " + meshIndex);
          }
          values[vi] = g.depths[wi];
        }
      }
      corner = end;
    }
  }
  if (cursor !== g.indices.length) throw new Error("Unused water triangles");
  return depths;
}

export class WaterScene {
  constructor(gl, vao, values) {
    this.gl = gl;
    this.width = this.height = 0;
    this.resolves = 0;
    this.buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 1, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  releaseTarget() {
    const gl = this.gl;
    if (this.target) gl.deleteFramebuffer(this.target);
    if (this.color) gl.deleteTexture(this.color);
    if (this.depth) gl.deleteTexture(this.depth);
    this.target = this.color = this.depth = null;
  }

  dispose() {
    this.releaseTarget();
    this.gl.deleteBuffer(this.buffer);
  }

  resize(width, height, format) {
    const gl = this.gl;
    this.releaseTarget();
    this.width = width;
    this.height = height;
    this.format = format;
    if (!width || !height) return;
    const target = this.target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
    gl.activeTexture(gl.TEXTURE0 + 11);
    const attach = (format, point, filter) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, point, gl.TEXTURE_2D, t, 0);
      return t;
    };
    // A multisample resolve requires the exact format of the drawing buffer.
    this.color = attach(format, gl.COLOR_ATTACHMENT0, gl.LINEAR);
    this.depth = attach(gl.DEPTH24_STENCIL8, gl.DEPTH_STENCIL_ATTACHMENT, gl.NEAREST);
    const ready = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    if (!ready || gl.getParameter(gl.DEPTH_BITS) !== 24) this.releaseTarget();
  }

  resolve(scene=null) {
    const gl = this.gl;
    const w = scene?.width ?? gl.drawingBufferWidth, h = scene?.height ?? gl.drawingBufferHeight;
    const format=scene?.format??gl.RGB8;
    if (w !== this.width || h !== this.height || this.format !== format) this.resize(w, h, format);
    if (!this.target) {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,scene?.fb??null);
      return false;
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.target);
    gl.blitFramebuffer(0,0,w,h,0,0,w,h,gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT,gl.NEAREST);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,scene?.fb??null);
    ++this.resolves;
    return true;
  }

  bind(uniforms, invViewProj) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0+11);
    gl.bindTexture(gl.TEXTURE_2D, this.color);
    gl.activeTexture(gl.TEXTURE0+12);
    gl.bindTexture(gl.TEXTURE_2D, this.depth);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(uniforms.u_waterScene, 11);
    gl.uniform1i(uniforms.u_waterSceneDepth, 12);
    gl.uniformMatrix4fv(uniforms.u_waterInvViewProj, false, invViewProj);
  }
}
