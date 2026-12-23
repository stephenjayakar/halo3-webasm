// player_view_render_distortion, particle_render_hlsl and displacement_hlsl.
// Only systems tagged specialized_rendering=distortion enter this pass.
// Use the existing particle VAO and scene resolves. A signed texture carries
// the sum of the offsets so neither the atlas nor a debug color hits the scene.
import { FrameCopy } from "./postprocess.js";

const vertex = `#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec4 a_uv;
layout(location=2) in vec4 a_frame;
layout(location=3) in vec4 a_basis;
layout(location=4) in vec4 a_opts;
layout(location=5) in vec3 a_render;
uniform mat4 u_viewProj;
uniform highp sampler2D u_materials;
out vec2 v_uv;
flat out vec4 v_rect;
flat out vec4 v_basis;
flat out vec2 v_soft;
out float v_opacity;
void main() {
  gl_Position = u_viewProj * vec4(a_pos,1.);
  v_uv = a_uv.zw;
  v_rect = texelFetch(u_materials,ivec2(0,int(a_frame.w)),0);
  v_basis = a_basis * a_render.x;
  v_soft = a_opts.xy;
  v_opacity = a_render.y;
  if (a_opts.z > 0.) v_opacity *= clamp(a_opts.z * (gl_Position.w - a_opts.w), 0., 1.);
}
`;

const screen = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}
`;

const resolve = `
uniform highp sampler2D u_scene, u_dark;
layout(location=0) out vec4 outColor;
layout(location=1) out vec4 outDark;
void displace(vec2 uv, vec2 offset) {
  if (dot(offset,offset) == 0.) discard;
  // GL and the original viewport have opposite Y directions.
  vec2 target = uv + vec2(offset.x,-offset.y);
  outColor = textureLod(u_scene,target,0.);
  outDark = textureLod(u_dark,target,0.);
}
`;

const sampleRing = `
uniform highp sampler2D u_atlas;
uniform vec3 u_screen;
in vec2 v_uv;
flat in vec4 v_rect;
flat in vec4 v_basis;
flat in vec2 v_soft;
uniform highp sampler2D u_depth;
uniform vec2 u_depthProjection, u_depthScale;
float separation(vec2 xy) {
  ivec2 pt = clamp(ivec2(xy),ivec2(0),textureSize(u_depth,0)-1);
  float z=texelFetch(u_depth,pt,0).r;
  return u_depthProjection.y/(2.*z-1.+u_depthProjection.x) - 1./gl_FragCoord.w;
}
in float v_opacity;
vec2 displacement() {
  vec2 inset = .5 / vec2(textureSize(u_atlas,0));
  vec2 uv = v_rect.xy + clamp(fract(v_uv)*v_rect.zw, inset, v_rect.zw-inset);
  // The expensively depth-tested shield uses an unsigned sRGB diffuse
  // bitmap, with black at rest. Only the DXN shockwaves were biased to
  // unsigned bytes by the atlas encoder. Unpack those as signed normals.
  vec2 raw = textureLod(u_atlas,uv,0.).rg;
  vec2 delta = v_soft.y > 0.
    ? mix(raw/12.92, pow((raw+.055)/1.055,vec2(2.4)),step(.04045,raw))
    : (raw*255. - 128.) / 127.;
  delta.y = -delta.y;
  vec2 frame = vec2(dot(v_basis.xy,delta), dot(v_basis.zw,delta));
  // H3EK PC normalization. For an untiled viewport the two render
  // passes' 0.5 * 2 factors cancel. Store the difference from neutral
  // directly, so clear=0 replaces the 128/255 bias in displacement_ps.
  float opacity = v_opacity;
  vec2 source = gl_FragCoord.xy*u_depthScale;
  if (u_depthProjection.y != 0. && v_soft.x > 0.) {
    opacity *= clamp(separation(source)/v_soft.x,0.,1.);
  }
  vec2 d = (1024. / 32767.) * frame * u_screen.z * opacity * gl_FragCoord.w;
  // particle_render_hlsl::compute_normalized_distortion rejects a sample
  // that would pull a foreground object into the refracted background.
  if (v_soft.y > 0. && u_depthProjection.y != 0. && separation(source+vec2(d.x,-d.y)) <= 0.) discard;
  return d*u_screen.xy;
}
`;

const vectors = `#version 300 es
precision highp float;
${sampleRing}
layout(location=0) out vec2 outOffset;
void main() {
  // The two ring tags have zero depth-fade range. Compare against the
  // resolved world depth before the view model clears it.
  float depth = texelFetch(u_depth,ivec2(gl_FragCoord.xy*u_depthScale),0).r;
  if (gl_FragCoord.z >= depth) discard;
  outOffset = displacement();
}
`;

const composite = `#version 300 es
precision highp float;
${resolve}
uniform highp sampler2D u_offset;
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(u_scene,0));
  displace(uv,textureLod(u_offset,uv,0.).xy);
}
`;

const direct = `#version 300 es
precision highp float;
${resolve}
${sampleRing}
void main() {
  displace(gl_FragCoord.xy / vec2(textureSize(u_scene,0)), displacement());
}
`;

const CLEAR = new Float32Array(4);
export class ParticleDisplacement {
  constructor(gl, link) {
    this.gl = gl;
    this.link = link;
    this.floating = !!gl.getExtension("EXT_color_buffer_float");
    this.captures = 0;
  }

  _allocate(w, h) {
    const gl = this.gl;
    if (this.target && this.width === w && this.height === h) return;
    if (!this.target) this.target = gl.createFramebuffer();
    if (this.offset) gl.deleteTexture(this.offset);
    this.width = w;
    this.height = h;
    this.offset = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,this.offset);
    gl.texStorage2D(gl.TEXTURE_2D,1,gl.RG16F,w,h);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.target);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,this.offset,0);
    this.floating = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  }

  draw(bucket, floatsPerQuad, maxQuads, atlas, viewProj, fovY, post, depth, depthProjection) {
    const gl = this.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    let calls = 0;
    const submit = () => {
      if (bucket.count) {
        gl.bufferSubData(gl.ARRAY_BUFFER,0,bucket.verts,0,bucket.count*floatsPerQuad);
        gl.drawElements(gl.TRIANGLES,bucket.count*6,gl.UNSIGNED_SHORT,0);
        ++calls;
      }
      const capacity = Math.floor(maxQuads*4/3)*3, stride = floatsPerQuad/4;
      for (let start=0;start<bucket.vertexCount;start+=capacity) {
        const n=Math.min(capacity,bucket.vertexCount-start);
        gl.bufferSubData(gl.ARRAY_BUFFER,0,bucket.triangles,start*stride,n*stride);
        gl.drawArrays(gl.TRIANGLES,0,n);
        ++calls;
      }
    };
    const scene = post ? post.resolveColor(true) : (this.copy ??= new FrameCopy()).capture(gl);
    ++this.captures;
    if (post && depth && this.floating) {
      // render_player_view.cpp scales the half-size bounds according to MSAA.
      gl.activeTexture(gl.TEXTURE3);
      this._allocate(post.samples >= 4 ? w : Math.max(1,w>>1),post.samples >= 2 ? h : Math.max(1,h>>1));
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,post.fb);
    }
    const accumulate = this.accumulated = !!(post && depth && this.floating);
    const p = accumulate
      ? this.vectors ??= this.link(gl,vertex,vectors,["u_screen","u_depthScale"])
      : this.direct ??= this.link(gl,vertex,direct,["u_screen","u_scene","u_dark","u_depthScale"]);
    gl.useProgram(p.p);
    gl.uniformMatrix4fv(p.u_viewProj,false,viewProj);
    gl.uniform1i(p.u_atlas,0);
    gl.uniform1i(p.u_materials,1);
    // render_method_submit.cpp::_render_method_extern_screen_constants
    gl.uniform3f(p.u_screen,1/w,1/h,h/(2*Math.tan(fovY*.5)));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,atlas);
    gl.uniform1i(p.u_depth,2);
    gl.uniform2f(p.u_depthProjection,depth ? depthProjection[0] : 0,depth ? depthProjection[1] : 0);
    gl.uniform2f(p.u_depthScale,accumulate ? w/this.width : 1,accumulate ? h/this.height : 1);
    let sample = p;
    if (accumulate) {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.target);
      gl.viewport(0,0,this.width,this.height);
      gl.disable(gl.DEPTH_TEST);

      gl.clearBufferfv(gl.COLOR,0,CLEAR);
      gl.blendFunc(gl.ONE,gl.ONE);
      submit();
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,post.fb);
      gl.viewport(0,0,w,h);
      sample = this.composite ??= this.link(gl,screen,composite,["u_scene","u_dark","u_offset"]);
      gl.useProgram(sample.p);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D,this.offset);
      gl.uniform1i(sample.u_offset,3);
    }
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D,scene);
    gl.uniform1i(sample.u_scene,4);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D,post?.dark?.tex ?? scene);
    gl.uniform1i(sample.u_dark,5);
    if (accumulate) {
      gl.drawArrays(gl.TRIANGLES,0,3);
      gl.enable(gl.DEPTH_TEST);
    } else {
      // With no signed color target sample the scene directly for each
      // depth-tested sprite. Coincident rings cannot accumulate here.
      submit();
    }
    gl.activeTexture(gl.TEXTURE0);
    return calls + Number(accumulate);
  }

  dispose() {
    const gl = this.gl;
    for (const p of [this.vectors,this.direct,this.composite]) if (p) gl.deleteProgram(p.p);
    if (this.target) gl.deleteFramebuffer(this.target);
    if (this.offset) gl.deleteTexture(this.offset);
    this.copy?.dispose(gl);
  }
}
