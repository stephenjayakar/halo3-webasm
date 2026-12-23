// active_camo_fx.hlsl_include::active_camo_ps. The vertex path shares the
// skinning and clip computation from MODEL_VS. The render context supplies
// the byte-quantized blend, and an untiled view has unit x/y multipliers.
import { FrameCopy, SCENE_STORAGE } from "./postprocess.js";

const FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_perturb;
uniform sampler2D u_scene;
uniform float u_fraction;
${SCENE_STORAGE}
void main() {
  // gl_FragCoord already supplies pixel centers. Screen Y increases
  // upwards in GL and downwards in the original rasterizer.
  vec2 uv=gl_FragCoord.xy / vec2(textureSize(u_scene,0));
  vec2 delta=v_perturb.xy * .25 * vec2(1./16., -1./9.);
  uv+=delta/max(.5,v_perturb.z);
  writeScene(vec4(texture(u_scene,uv).rgb,u_fraction));
}
`;

// c_object_renderer::render_active_camo_object_context resolves the scene
// once, before the first cloaked part. Partial camo draws the actual material
// first and uses read-only depth for the distortion. Full camo writes depth.
export class ActiveCamo {
  constructor(gl,linkProgram,modelVS) {
    this.gl=gl;
    const vs=modelVS.replace("#version 300 es","#version 300 es\n#define H3_CAMO");
    this.prog=linkProgram(gl,vs,FRAGMENT,["u_model","u_normalMat","u_viewProj","u_skinned",
      "u_bones","u_view","u_eye","u_fraction","u_scene"]);
    this.captures=0;
  }
  beginFrame() {
    this.scene=null;
  }
  capture(renderer) {
    if(this.scene)return;
    this.scene = renderer.hdrScene
      ? renderer.postprocess.resolveColor()
      : (this.copy ??= new FrameCopy()).capture(this.gl);
    this.captures++;
  }
  draw(renderer,mesh,mat,viewProj,eye,opts) {
    const gl=this.gl, {p,u}=this.prog;
    gl.useProgram(p);
    gl.bindVertexArray(mesh.vao);
    const skin=!!(opts.bones&&(mesh.skinned||mesh.armorRuns));
    gl.uniform1i(u.u_skinned,skin?1:0);
    if(skin)gl.uniformMatrix4fv(u.u_bones,false,opts.bones);
    renderer._setNormalMat3(renderer.normalMat,mat);
    gl.uniformMatrix3fv(u.u_normalMat,false,renderer.normalMat);
    gl.uniformMatrix4fv(u.u_view,false,viewProj===renderer.fpViewProj?renderer.fpView:renderer.view);
    gl.uniformMatrix4fv(u.u_model,false,mat);
    gl.uniformMatrix4fv(u.u_viewProj,false,viewProj);
    gl.uniform3fv(u.u_eye,eye);
    gl.uniform1f(u.u_fraction,opts.camo);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,this.scene);
    gl.uniform1i(u.u_scene,0);
    if(opts.mirrored)gl.frontFace(gl.CW);
    gl.depthMask(opts.camo>=1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const submit=(ebo,count)=>{
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,ebo);
      gl.drawElements(gl.TRIANGLES,count,gl.UNSIGNED_INT,0);
      renderer.drawCalls++;
      renderer.totalTris+=count/3;
    };
    if(mesh.opqCount&&opts.pass!=="translucent")submit(mesh.eboOpq,mesh.opqCount);
    if(opts.pass!=="opaque"){
      if(mesh.addCount)submit(mesh.eboAdd,mesh.addCount);
      if(mesh.trnCount)submit(mesh.eboTrn,mesh.trnCount);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    if(opts.mirrored)gl.frontFace(gl.CCW);
  }
}
