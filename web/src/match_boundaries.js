// A transient WebGL sink for implicit_geometry_render_primitive. The game
// chooses which volumes are drawn and which team's or player's color to use.
import { evaluate } from "./plasma.js";
import { SCENE_STORAGE } from "./postprocess.js";

const STRIP_BUFFER = 32*128*5;
const vs = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_world;
layout(location=1) in vec2 a_uv;
uniform mat4 u_viewProj;
uniform vec3 u_eye, u_color;
out vec2 v_uv;
out vec3 v_light, v_view;
void main() {
  // implicit_hill.hlsl::default_vs. The PC shader reads untransformed UVs.
  gl_Position = u_viewProj*vec4(a_world,1.);
  v_uv = a_uv;
  v_view = u_eye-a_world;
  v_light = u_color*(1.-exp(-dot(v_view,v_view*.1)));
}
`;
const fs = `#version 300 es
precision highp float;
${SCENE_STORAGE}
uniform sampler2D u_warpTex, u_baseTex, u_detailTex, u_overlayTex;
uniform vec4 u_xform[5], u_illum, u_overlay, u_edge;
uniform vec3 u_center;
uniform vec2 u_amount;
in vec2 v_uv;
in vec3 v_light, v_view;
vec2 uv(vec2 p,vec4 t) {return p*t.xy+t.zw;}
void main() {
  // warp.fx, self_illumination.fx, overlays.fx, additive static SH entry.
  vec2 tc = v_uv+texture(u_warpTex,uv(v_uv,u_xform[0])).rr*u_amount;
  float mask = texture(u_baseTex,uv(tc,u_xform[1])).r;
  float detail = texture(u_detailTex,uv(tc,u_xform[2])).r;
  vec3 light = (mask*detail*detail*4.59479)*u_illum.rgb*u_illum.a;
  float lines = texture(u_overlayTex,uv(tc,u_xform[3])).r;
  float pattern = texture(u_baseTex,uv(tc,u_xform[4])).r;
  light += lines*pattern*4.59479*u_overlay.rgb*u_overlay.a;
  float fade=pow(abs(normalize(v_view).z),u_edge.w);
  light *= mix(u_edge.rgb,u_center,fade)*v_light;
  writeScene(vec4(light,0.));
}
`;

export function decodeBoundaries(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const h = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if (h.getUint32(0)!==0x4833495a) throw Error("Invalid implicit geometry pack");
  const end=8+h.getUint32(4,true);
  const meta=JSON.parse(new TextDecoder().decode(bytes.subarray(8,end)));
  let pos=end;
  const images=meta.images.map(([w,h])=>{
    const pixels=bytes.subarray(pos,pos+w*h);
    pos+=w*h;
    return {w,h,pixels};
  });
  if(pos!==bytes.length || images.length!==4)throw Error("Invalid boundary textures");
  return {meta,images};
}

export function drawBoundaryStrips(wasm, ptr, zone, tick, rgb) {
  const io=new Float32Array(wasm.memory.buffer,ptr,24+STRIP_BUFFER);
  io.set(zone.pos); io.set(zone.forward,3); io.set(zone.up,6);
  io.set(zone.size,9); io.set(rgb,13);
  wasm.sim_boundary_draw(zone.shape,zone.flags,tick,0);
  return io.subarray(0,24+io[0]*io[1]*5);
}

export class Boundaries {
  constructor(gl, linkProgram, buffer) {
    this.gl=gl;
    const {meta,images}=decodeBoundaries(buffer);
    this.meta=meta;
    this.program=linkProgram(gl,vs,fs,["u_viewProj","u_color","u_eye","u_warpTex","u_baseTex",
      "u_detailTex","u_overlayTex","u_xform[0]","u_edge","u_center","u_amount","u_overlay","u_illum"]);
    this.vao=gl.createVertexArray();
    this.vbo=gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER,STRIP_BUFFER*4,gl.STREAM_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0,3,gl.FLOAT,false,20,0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1,2,gl.FLOAT,false,20,12);
    gl.bindVertexArray(null);
    this.textures=images.map(({w,h,pixels})=>{
      const t=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,t);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.R8,w,h,0,gl.RED,gl.UNSIGNED_BYTE,pixels);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
      return t;
    });
    this.xform=new Float32Array(20);
  }

  bind(wasm) {
    this.wasm=wasm;
    // Allocate before the renderer borrows any typed views into game memory.
    this.ptr=wasm.sim_boundary_ptr();
  }

  color(code,hud,renderer) {
    if (code<2) return this.meta.neutral;
    if (code<10) return this.meta.team[code-2];
    const i=code-10;
    const index=renderer.profileColors?.[i] ?? (i===renderer.localSlot ? renderer.localColor :
      hud.scoreboard.find(p=>p.player_index===i)?.armor_color);
    return renderer.profileInfo.colors[index]?.linear ?? this.meta.neutral;
  }

  draw(renderer,hud,eye) {
    const zones=hud?.objectives?.state?.zones;
    if (!zones?.some(z=>z.draw)) return;
    const {gl,meta,program:{p,u},xform}=this;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.vbo);
    const units=["u_warpTex","u_baseTex","u_detailTex","u_overlayTex"];
    for(let i=0;i<this.textures.length;i++){
      gl.activeTexture(gl.TEXTURE0+i);
      gl.bindTexture(gl.TEXTURE_2D,this.textures[i]);
      gl.uniform1i(u[units[i]],i);
    }
    gl.uniformMatrix4fv(u.u_viewProj,false,renderer.viewProj);
    gl.uniform3fv(u.u_eye,eye);
    gl.uniform4fv(u.u_edge,meta.edge);
    gl.uniform3fv(u.u_center,meta.center);
    gl.uniform2fv(u.u_amount,meta.warp);
    gl.uniform4fv(u.u_overlay,meta.overlay);
    gl.uniform4fv(u.u_illum,meta.illum);
    for(const [index,channel,period,fn] of meta.tracks)
      xform[index*4+channel]=evaluate(fn,hud.tick/30,period,"",meta.tables);
    gl.uniform4fv(u["u_xform[0]"],xform);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE,gl.ONE);
    gl.depthMask(false);
    for(const z of zones) {
      if(!z.draw)continue;
      const data=drawBoundaryStrips(this.wasm,this.ptr,z,hud.tick,this.color(z.draw,hud,renderer));
      const count=data[0],n=data[1];
      if(!count)continue;
      gl.uniform3fv(u.u_color,data,4,3);
      gl.bufferSubData(gl.ARRAY_BUFFER,0,data,24);
      for(let i=0;i<count;i++)gl.drawArrays(gl.TRIANGLE_STRIP,i*n,n);
      renderer.drawCalls+=count;
      renderer.totalTris+=count*(n-2);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
  }
}
