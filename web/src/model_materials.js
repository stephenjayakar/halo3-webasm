// Tag constants, kept per material rather than duplicated for every model vertex.
// Units 0 and 1 stay with the albedo and character profile atlases.
import {inflateZlib} from "./packs.js";

export const MATERIAL_UNIFORMS = ["u_response","u_cubeNow","u_cubeLast","u_cubeBlend",
  "u_materialCube[0]","u_glossy","u_sh[0]"];
const CUBE_UNITS=new Int32Array([11,12,13,14]);

export async function decodeMaterialInputs(buffer) {
  const raw=await inflateZlib(buffer);
  const dv=new DataView(raw);
  if (dv.getUint32(0,true)!==0x464d3348) throw new Error("Invalid model lighting header");
  const count=dv.getUint32(4,true);
  if (!count || count>CUBE_UNITS.length) throw new Error("Invalid model cube count");
  const glossy=new Uint16Array(raw,8,3*32*32*4);
  let offset=8+glossy.byteLength;
  const cubes=[];
  for (let i=0;i<count;i++) {
    const w=dv.getUint16(offset,true), curve=dv.getUint16(offset+2,true);
    if (!(w===128||w===64) || curve>1) throw new Error("Invalid material cube");
    offset+=4;
    const faces=[];
    for (let j=0;j<6;j++,offset+=4*w*w)
      faces.push(new Uint8Array(raw,offset,4*w*w));
    cubes.push({w,curve,faces});
  }
  if (offset!==raw.byteLength) throw new Error("Model lighting pack length");
  return {cubes,glossy};
}

export function materialTable({materials,reflection_cubes:keys},cubes) {
  if (keys.length!==cubes.length) throw new Error("Material cube mismatch");
  const n=materials.length, data=new Float32Array(6*n*4);
  for (let i=0;i<n;i++) {
    const m=materials[i], phong=m.two_lobe_phong, c=m.cook_torrance??phong;
    if (!c) continue;
    const color = name => (c[name] ?? [0,0,0]).map(x=>x/255);
    const cube=c.cube?keys.indexOf(c.cube):-1;
    if (c.cube && cube<0) throw new Error("Unresolved reflection cube "+c.cube);
    data.set([c.diffuse_coefficient,c.specular_coefficient,c.roughness??c.normal_specular_power,
      c.albedo_blend??c.albedo_specular_tint_blend],4*i);
    data.set([c.area_specular_contribution,c.analytical_specular_contribution,
      m.options[5]===2 || cube>=0 ? c.environment_map_specular_contribution : 0,
      c.env_roughness_scale??0],4*(i+n));
    data.set([...color(phong?"normal_specular_tint":"specular_tint"),Number(c.order3)],4*(i+2*n));
    data.set([...color(phong?"glancing_specular_tint":"fresnel_color"),cube+1],4*(i+3*n));
    data.set([...color("env_tint_color"),cubes[cube]?.curve??0],4*(i+4*n));
    data.set([Number(!!phong),c.glancing_specular_power??0,c.fresnel_curve_steepness??0,0],4*(i+5*n));
  }
  if (!data.every(Number.isFinite)) throw new Error("Invalid material constants");
  return data;
}

function clamp(gl,target,filter) {
  gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,filter);
  gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,filter);
  gl.texParameteri(target,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(target,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
}

export function uploadMaterialTable(gl,program,manifest,inputs,sh) {
  const texture=gl.createTexture(), target=gl.TEXTURE_2D;
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(target,texture);
  gl.texImage2D(target,0,gl.RGBA32F,manifest.materials.length,6,0,gl.RGBA,gl.FLOAT,
    materialTable(manifest,inputs.cubes));
  clamp(gl,target,gl.NEAREST);
  const glossy=gl.createTexture();
  gl.activeTexture(gl.TEXTURE15);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY,glossy);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA16F,32,32,3,0,gl.RGBA,gl.HALF_FLOAT,inputs.glossy);
  clamp(gl,gl.TEXTURE_2D_ARRAY,gl.LINEAR);
  const cubes=inputs.cubes.map(({w,faces},i)=>{
    const cube=gl.createTexture();
    gl.activeTexture(gl.TEXTURE0+CUBE_UNITS[i]);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP,cube);
    for (let j=0;j<6;j++) gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X+j,0,gl.RGBA8,w,w,0,gl.RGBA,gl.UNSIGNED_BYTE,faces[j]);
    clamp(gl,gl.TEXTURE_CUBE_MAP,gl.LINEAR);
    return cube;
  });
  gl.useProgram(program.p);
  if(sh)gl.uniform3fv(program.u["u_sh[0]"],sh);
  gl.uniform1i(program.u.u_response,2);
  gl.uniform1i(program.u.u_cubeNow,3);
  gl.uniform1i(program.u.u_cubeLast,4);
  // The armor preview exists before any map. Use a model cubemap until the
  // first in-world pass binds the paired, position-dependent reflections.
  for (const unit of [gl.TEXTURE3,gl.TEXTURE4]) {
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP,cubes[0]);
  }
  gl.uniform1iv(program.u["u_materialCube[0]"],CUBE_UNITS.map((u,i)=>i<cubes.length?u:CUBE_UNITS[0]));
  gl.uniform1i(program.u.u_glossy,15);
  gl.activeTexture(gl.TEXTURE0);
  return {
    texture,
    dispose() { for (const tex of [texture,glossy,...cubes]) gl.deleteTexture(tex); },
  };
}

export const SH_GLSL = `
uniform vec3 u_sh[9];

// lighting_interface.cpp, calculate_and_set_ravi_constants_internal. Packed
// products expanded by channel so each direction lights all of RGB together.
vec3 sh312(vec3 p) { return u_sh[3]*p.x+u_sh[1]*p.y-u_sh[2]*p.z; }
vec3 sh457(vec3 p) { return -u_sh[4]*p.x+u_sh[5]*p.y+u_sh[7]*p.z; }
vec3 sh8866(vec3 p,float w) { return (p.y-p.x)*u_sh[8]+(w-p.z)*sqrt(3.0)*u_sh[6]; }
vec3 raviOrder0() { return (0.886227 * u_sh[0]) / 3.14159265; }
// spherical_harmonics_fx::ravi_order_3 using packed u_sh[9] from lighting_interface.cpp.
vec3 raviOrder3(vec3 N) {
  vec3 x1 = sh312(N);
  vec3 x2 = sh457(N * N.yzx);
  vec3 x3 = sh8866(N * N, 1.0 / 3.0);
  const float c1 = 0.429043;
  const float c2 = 0.511664;
  const float c4 = 0.886227;
  return (c4 * u_sh[0] + (-2.0 * c2) * x1 + (-2.0 * c1) * x2 - c1 * x3) / 3.14159265;
}
`;

export const MATERIAL_FS = `
uniform highp sampler2D u_response;
uniform highp samplerCube u_cubeNow;
uniform highp samplerCube u_cubeLast;
uniform float u_cubeBlend;

// cook_torrance_fx, calc_material_analytic_specular_cook_torrance_ps.
// Original geometric, dielectric Fresnel and Beckmann terms. The epsilon
// also protects the browser from 0/0 on a back-facing or tangent normal.
vec3 specularAt(vec3 N, vec3 V, vec3 L, vec3 f0, float roughness) {
  float nl=dot(N,L), nv=dot(N,V);
  if (min(nl,nv)<=0.0) return vec3(0.00001);
  vec3 H=normalize(V+L);
  float nh=dot(N,H), vh=dot(V,H);
  float gTerm=clamp(2.0*nh*min(nl,nv)/(clamp(vh,0.0,1.0)+0.00001),0.0,1.0);
  vec3 root=sqrt(clamp(f0,0.0,0.999));
  vec3 eta=(1.0+root)/(1.0-root);
  vec3 g=sqrt(max(eta*eta+vh*vh-1.0,vec3(0.0)));
  vec3 a=g+vh, b=g-vh;
  vec3 r=(vh*a-1.0)/(vh*b+1.0);
  vec3 fresnel=0.5*b*b/(a*a+0.00001)*(1.0+r*r);
  float m=max(roughness,0.05);
  float c2=max(nh*nh,0.00001);
  float d=exp((c2-1.0)/(m*m*c2))/(m*m*c2*c2+0.00001);
  return min(d*gTerm/(3.14159265*nv+0.00001)*fresnel,vec3(nl+1.0))*u_envSunColor;
}

// environment_mapping_fx, calc_environment_map_dynamic_ps. Use the console
// roughness mip selection. The RGBW reflection alpha is the HDR multiplier.
vec3 probeReflection(vec3 direction, float lod) {
  direction.y=-direction.y;
  vec4 now=textureLod(u_cubeNow,direction,lod);
  vec4 prev=u_cubeBlend>=1.0 ? now : textureLod(u_cubeLast,direction,lod);
  return mix(prev.rgb*prev.rgb*prev.a,now.rgb*now.rgb*now.a,u_cubeBlend)*256.0;
}


uniform highp samplerCube u_materialCube[4];
uniform highp sampler2DArray u_glossy;
${SH_GLSL}

// calc_environment_map_per_pixel_ps. WebGL2 requires constant sampler
// indices. Curve 1 uses the engine's square transfer, curve 0 uses sRGB.
vec3 staticReflection(vec3 R, int index, float curve) {
  R.y=-R.y;
  vec4 c;
  if (index==1) c=textureLod(u_materialCube[0],R,0.0);
  else if (index==2) c=textureLod(u_materialCube[1],R,0.0);
  else if (index==3) c=textureLod(u_materialCube[2],R,0.0);
  else c=textureLod(u_materialCube[3],R,0.0);
  return (curve>0.5 ? c.rgb*c.rgb : h3SrgbToLinear(c.rgb))*c.a;
}

// cook_torrance_fx sh_glossy_ct_2 / sh_glossy_ct_3. Reconstruct the
// specular and Schlick integrals using the three supplied half-float maps.
vec3 ctArea(vec3 N,vec3 V,float roughness,float rDotL,vec3 reflectance,bool order3) {
  vec3 tangent=V-dot(V,N)*N;
  float len=length(tangent);
  vec3 X=len>0.00001 ? tangent/len :
    normalize(cross(abs(N.z)<0.9?vec3(0,0,1):vec3(0,1,0),N));
  vec3 Y=cross(N,X);
  vec2 uv=vec2(dot(V,X)+0.5/32.0,max(roughness,0.05));
  vec4 c=texture(u_glossy,vec3(uv,0.0));
  vec4 d=texture(u_glossy,vec3(uv,1.0));
  float r=max(rDotL,0.0)*0.65+0.35;
  vec3 local2=-r*sh312(N), local3=r*sh312(X);
  vec3 spec=c.x*u_sh[0]+c.y*local2+c.z*local3;
  vec3 schlick=d.x*u_sh[0]+d.y*local2+d.z*local3;
  if (order3) {
    vec3 local6=-sqrt(3.0)*r*(sh457(N.yzx*N)+0.5*sh8866(N*N,1.0/3.0));
    vec3 local7=r*(sh457(X*N.yzx+X.yzx*N)+sh8866(X*N,0.0));
    vec3 local8=-r*(sh457(X*X.yzx-Y*Y.yzx)+0.5*sh8866(X*X-Y*Y,0.0));
    vec4 p=texture(u_glossy,vec3(uv,2.0));
    spec+=c.w*local6+p.x*local7+p.y*local8;
    schlick+=d.w*local6+p.z*local7+p.w*local8;
  }
  return spec*reflectance+(1.0-reflectance)*schlick;
}

// two_lobe_phong_fx calculate_area_specular_phong_order_2 / order_3.
// Both functions explicitly use sh_lighting_coefficients[0].r as a scalar.
vec3 phongArea(vec3 R, vec3 tint, bool order3) {
  vec3 area=vec3(0.4231425*u_sh[0].r)-0.3805236*sh312(R);
  if (order3) area-=0.4018891*sh457(R*R.yzx)+0.2009446*sh8866(R*R,1.0/3.0);
  return area*tint;
}

vec3 shadeMetal(int index, vec3 base, float mask, vec3 N, vec3 V) {
  vec4 coeff=texelFetch(u_response,ivec2(index,0),0);
  vec4 scale=texelFetch(u_response,ivec2(index,1),0);
  vec4 t=texelFetch(u_response,ivec2(index,2),0);
  vec4 f=texelFetch(u_response,ivec2(index,3),0);
  vec4 params=texelFetch(u_response,ivec2(index,5),0);
  vec3 tint=h3SrgbToLinear(t.rgb);
  vec3 front=h3SrgbToLinear(f.rgb);
  vec3 L=u_envSunDir;
  vec3 R=reflect(-V,N);
  float rl=dot(R,L);
  vec3 direct,area;
  float rough=coeff.z;
  if (params.x>0.5) {
    // two_lobe_phong_fx calculate_fresnel and the normalized Phong lobe.
    float edge=pow(clamp(1.0-dot(N,V),0.0,1.0),params.z);
    float power=mix(coeff.z,params.y,edge);
    rough=max(0.01,1.01-power/200.0);
    tint=mix(mix(tint,front,edge),base,coeff.w);
    direct=rl>0.0 ? pow(rl,power)*((power+1.0)/6.2832)*tint*u_envSunColor : vec3(0.0);
    area=phongArea(R,tint,t.w>0.5);
  } else {
    vec3 f0=mix(front,base,coeff.w);
    direct=specularAt(N,V,L,f0,rough)*tint;
    area=ctArea(N,V,rough,rl,f0,t.w>0.5)*tint;
  }
  vec3 spec=scale.x*max(area,vec3(0.0))+scale.y*direct;
  if (scale.z>0.0) {
    vec4 env=texelFetch(u_response,ivec2(index,4),0);
    vec3 reflected=f.w>0.0 ? staticReflection(R,int(f.w),env.w) : probeReflection(R,rough*scale.w*4.0);
    spec+=scale.z*reflected*h3SrgbToLinear(env.rgb)*max(area,vec3(0.0));
  }
  vec3 ambient=mix(u_envAmbGround,u_envAmbSky,N.z*0.5+0.5)*u_envModelBoost;
  vec3 irradiance=ambient+max(dot(N,L),0.0)*u_envSunColor+max(-N.z,0.0)*u_envBounceUp;
  return coeff.x*base*irradiance+mask*coeff.y*spec;
}
`;
