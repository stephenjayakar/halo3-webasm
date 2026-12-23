// CTF/Territories flag widget. All wind, integration, tension, attachment,
// normal and distance-LOD decisions are made by objects/widgets/cloth.cpp.
import { ENV_GLSL, ENV_UNIFORM_NAMES } from "./environment.js";
import { MATERIAL_FS, MATERIAL_UNIFORMS, materialTable } from "./model_materials.js";
import { evaluate } from "./plasma.js";
import { createMat4, fromBasis, mul } from "./mat4.js";

const slots=8, vertices=64, stride=8, indexCount=294;
const channelNames=["u_base","u_masks","u_normalMap","u_detail","u_detailBump","u_height"];
const units=[0,6,7,8,9,10];

export function decodeCloth(buffer) {
  const raw=new Uint8Array(buffer);
  const d=new DataView(raw.buffer,raw.byteOffset,raw.byteLength);
  if (d.getUint32(0)!==0x4833434c) throw new Error("Invalid flag pack");
  let offset=8+d.getUint32(4,true);
  const meta=JSON.parse(new TextDecoder().decode(raw.subarray(8,offset)));
  function take(n) { const a=raw.subarray(offset,offset+n); offset+=n; return a; }
  const tag=take(4032).slice();
  const indices=new Uint16Array(tag.buffer,148+20*vertices,indexCount);
  const layers=[...[4,3,2].map(n=>take(n*384*768)),...[4,2,1].map(n=>take(n*256*256))];
  if (offset!==raw.byteLength || indices.some(i=>i>=vertices) || meta.markers.length!==4)
    throw new Error("Invalid flag geometry");
  return {meta,tag,indices,layers};
}

export function zoneMatrix(z,mat) {
  const [x,y,h]=z.forward, [u,v,w]=z.up;
  fromBasis(mat,z.pos,z.forward,[v*h-w*y,w*x-u*h,u*y-v*x],z.up);
  return mat;
}

function transform(out,i,m,p) {
  const [x,y,z]=p;
  for (let j=0;j<3;j++) out[i+j]=x*m[j]+y*m[4+j]+z*m[8+j]+m[12+j];
}

export class ClothWidgets {
  constructor(data) {
    this.meta=data.meta;
    this.tag=data.tag;
    this.poses=Array.from({length:slots},createMat4);
    this.teams=new Int32Array(slots);
    this.base=createMat4();
    this.mask=0;
  }
  reset(sim,seed) {
    this.sim=sim;
    const tag=sim.sim_cloth_tag_ptr();
    new Uint8Array(sim.memory.buffer,tag,this.tag.length).set(this.tag);
    this.ptr=sim.sim_cloth_reset(seed);
    if (!this.ptr) throw new Error("Invalid clwd");
    this.mask=0;
  }
  begin(state) {
    this.mask=0;
    this.state=state;
    if (state?.engine===8) {
      let index=0;
      for(const z of state.zones) if(z.kind===20 && index<slots) {
        const slot=index++;
        if(z.owner>=0) this.add(slot,z.owner,this.attached(z));
      }
    }
  }
  attached(zone) {
    return mul(this.base,zoneMatrix(zone,this.base),this.meta.attachment);
  }
  pickup(handle,mat,velocity) {
    const item=this.state?.items.find(it=>it.kind===1 && it.handle===Math.abs(handle));
    if (!item) return mat;
    const z=item.state===1 && this.state.zones.find(z=>z.id===item.home);
    const model=z ? this.attached(z) : mat;
    this.add(item.id===8?0:item.id,item.team,model,velocity);
    return model;
  }
  carrier(unit,model) {
    const it=this.state?.items.find(it=>it.kind===1 && it.state===2 && it.carrier===unit);
    if (it) this.add(it.id===8?0:it.id,it.team,model,it.velocity);
  }
  add(index,team,m,velocity) {
    if (index<0 || index>=slots) return;
    const dst=new Float32Array(this.sim.memory.buffer,this.ptr+index*72,18);
    this.mask|=1<<index;
    this.teams[index]=team;
    this.poses[index].set(m);
    transform(dst,0,m,this.meta.center);
    if (velocity) dst.set(velocity,3); else dst.fill(0,3,6);
    for (let j=0;j<4;j++) transform(dst,6+j*3,m,this.meta.markers[j]);
  }
  frame(tick,eye,fovScale) {
    const sim=this.sim;
    const ptr=sim.sim_cloth_frame(tick,this.mask,eye[0],eye[1],eye[2],fovScale);
    if(!ptr) throw new Error("Flag widget was not initialized");
    return new Float32Array(sim.memory.buffer,ptr,vertices*stride*slots);
  }
}

const VS=`#version 300 es
layout(location=0) in vec3 a_pos;
layout(location=1) in vec3 a_normal;
layout(location=2) in vec2 a_uv;
uniform mat4 u_vp;
out vec2 uv;
out vec3 n, pos;
void main(){
  pos=a_pos; n=a_normal; uv=a_uv;
  gl_Position=u_vp*vec4(pos,1.);
}`;

const FS=`#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_base,u_masks,u_normalMap,u_detail,u_detailBump,u_height;
uniform vec4 u_detailUV,u_detailNormalUV;
uniform float u_heightScale,u_flare;
uniform vec3 u_color,u_eye;
in vec2 uv;
in vec3 n, pos;
${ENV_GLSL.model}
${MATERIAL_FS}

// shaders/parallax_fx.hlsl_include::calc_parallax_interpolated_ps.
// Height and detail use identical texture transforms in flag_cloth_new.
vec2 parallax(vec3 view) {
  vec2 tex=uv*u_detailUV.xy+u_detailUV.zw;
  float h1=(texture(u_height,tex).r-.5)*u_heightScale;
  vec2 stepOffset=h1*view.xy;
  float cur=h1*view.z;
  float h2=(texture(u_height,tex+stepOffset).r-.5)*u_heightScale;
  if (sign(h2-cur)!=sign(h1-cur))
    tex+=stepOffset*(h1/(cur-h2+h1));
  else tex+=stepOffset+(h2-cur)*view.xy;
  return (tex-u_detailUV.zw)/u_detailUV.xy;
}
void main() {
  vec3 dp1=dFdx(pos), dp2=dFdy(pos);
  vec2 du=dFdx(uv), dv=dFdy(uv);
  float orient=sign(du.x*dv.y-du.y*dv.x);
  vec3 N=normalize(n);
  vec3 T=normalize((dp1*dv.y-dp2*du.y)*orient);
  vec3 B=normalize((dp2*du.x-dp1*dv.x)*orient);
  vec3 V=normalize(u_eye-pos);
  vec2 p=parallax(vec3(dot(T,V),dot(B,V),abs(dot(N,V))));
  vec3 masks=texture(u_masks,p).rgb;
  vec4 base=texture(u_base,p);
  vec4 detail=texture(u_detail,p*u_detailUV.xy+u_detailUV.zw);
  vec2 xy=texture(u_normalMap,p).xy*2.-1.;
  xy+=texture(u_detailBump,p*u_detailNormalUV.xy+u_detailNormalUV.zw).xy*2.-1.;
  if(masks.b<.5) discard;
  N=normalize(N*sqrt(max(0.,1.-dot(xy,xy)))+T*xy.x+B*xy.y);
  if(!gl_FrontFacing) N=-N;
  // albedo_fx::calc_albedo_two_change_color_ps. The secondary mask is
  // zero throughout flag_test_cc. Only the pole's primary color changes.
  vec3 albedo=4.59479*base.rgb*detail.rgb*mix(vec3(1.),u_color,masks.r);
  vec3 lit=shadeMetal(0,albedo,base.a*detail.a,N,V);
  writeScene(vec4(h3FinalizeModel(lit,pos,u_eye,u_flare),1.));
}`;

export class FlagCloth extends ClothWidgets {
  constructor(gl,linkProgram,buffer) {
    const data=decodeCloth(buffer);
    super(data);
    const prog=this.program=linkProgram(gl,VS,FS,[...ENV_UNIFORM_NAMES.model,...MATERIAL_UNIFORMS,
      "u_vp","u_eye","u_flare","u_sceneRange","u_color","u_detailUV","u_detailNormalUV","u_heightScale",...channelNames]);
    gl.useProgram(prog.p);
    const u=prog.u;
    gl.uniform1i(u.u_response,2);
    gl.uniform1i(u.u_cubeNow,3); gl.uniform1i(u.u_cubeLast,4);
    gl.uniform1iv(u["u_materialCube[0]"],[11,11,11,11]);
    gl.uniform1i(u.u_glossy,15);
    gl.activeTexture(gl.TEXTURE0);
    const table=materialTable({materials:[{two_lobe_phong:data.meta.phong,options:{5:2}}],reflection_cubes:[]},[]);
    this.response=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,this.response);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,1,6,0,gl.RGBA,gl.FLOAT,table);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    const formats=[gl.RGBA,gl.RGB,gl.RG,gl.RGBA,gl.RG,gl.RED];
    const storage=[gl.RGBA8,gl.RGB8,gl.RG8,gl.RGBA8,gl.RG8,gl.R8];
    this.samplers=data.layers.map((pixels,i)=>{
      gl.uniform1i(u[channelNames[i]],units[i]);
      const tex=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,tex);
      gl.texImage2D(gl.TEXTURE_2D,0,storage[i],i<3?384:256,i<3?768:256,0,formats[i],gl.UNSIGNED_BYTE,pixels);
      if(i<3)for(const k of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])
        gl.texParameteri(gl.TEXTURE_2D,k,gl.CLAMP_TO_EDGE);
      gl.generateMipmap(gl.TEXTURE_2D);
      return tex;
    });
    this.vao=gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.vbo=gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER,vertices*stride*slots*4,gl.DYNAMIC_DRAW);
    for(let i=0;i<3;i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i,i===2?2:3,gl.FLOAT,false,stride*4,i*12);
    }
    const indices=new Uint16Array(indexCount*slots);
    for(let i=0;i<slots;i++)for(let j=0;j<indexCount;j++)
      indices[i*indexCount+j]=data.indices[j]+i*vertices;
    this.ebo=gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,this.ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,indices,gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    gl.useProgram(null);
    this.detail=new Float32Array([1,1,0,0]);
    this.detailNormal=new Float32Array([1,1,0,0]);
  }

  draw(renderer,tick,eye,scale,flare) {
    const geometry=this.frame(tick,eye,scale);
    if (!this.mask) return;
    const gl=renderer.gl,{p,u}=this.program;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER,0,geometry);
    const env=renderer.environment;
    if(this.env!==env){
      env.bind(gl,"model",u);
      gl.uniform3fv(u["u_sh[0]"],env.uniforms.sh);
      this.env=env;
    }
    gl.uniformMatrix4fv(u.u_vp,false,renderer.viewProj);
    gl.uniform3fv(u.u_eye,eye);
    gl.uniform1f(u.u_flare,flare);
    gl.uniform1f(u.u_sceneRange,renderer.sceneRange);
    for(const [key,kind,period,fn] of this.meta.tracks) {
      const v=evaluate(fn,tick/30,period,"",this.meta.tables);
      if(kind===0) gl.uniform1f(u.u_heightScale,v);
      else (key==="detail_map"?this.detail:this.detailNormal)[kind-3]=v;
    }
    gl.uniform4fv(u.u_detailUV,this.detail);
    gl.uniform4fv(u.u_detailNormalUV,this.detailNormal);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D,this.response);
    this.samplers.forEach((tex,i)=>{
      gl.activeTexture(gl.TEXTURE0+units[i]);
      gl.bindTexture(gl.TEXTURE_2D,tex);
    });
    gl.disable(gl.CULL_FACE);
    for(let i=0;i<slots;i++) if(this.mask & (1<<i)) {
      renderer.reflections.bind(gl,u,false,this.poses[i]);
      gl.uniform3fv(u.u_color,this.meta.team[this.teams[i]]??this.meta.neutral);
      gl.drawElements(gl.TRIANGLES,indexCount,gl.UNSIGNED_SHORT,i*indexCount*2);
      renderer.drawCalls++;
      renderer.totalTris+=indexCount/3;
    }
    gl.enable(gl.CULL_FACE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
  }
}
