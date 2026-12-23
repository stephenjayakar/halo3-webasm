// The UI texture camera has its own light list and default SH probe, independent
// of the multiplayer map. Pack the five DX11 float4s per simple light.
export function previewLights(widget,meta) {
  const {lighting}=meta;
  const lights=new Float32Array(2*20);
  for(const [i,l] of lighting.lights.entries()) {
    const ptr=widget.preview_pose_light(...l.chief_relative_position,...l.effective_color_rgb,
      l.distance_diffusion,l.maximum_distance,...l.direction,l.frustum_fov_rad,
      l.angular_smoothness,l.percent_spherical);
    const x=new Float32Array(widget.memory.buffer,ptr,17);
    lights.set(x.subarray(0,12),i*20);
    lights.set([x[14],x[12],x[15],x[13],x[16]],i*20+12);
  }
  const sh=lighting.fallback_lightprobe_sh;
  const probe=new Float32Array(sh.red.flatMap((r,i)=>[r,sh.green[i],sh.blue[i]]));
  const fx=lighting.camera_fx;
  return {lights,probe,exposure:fx.texture_camera_exposure*fx.texture_camera_exposure_multiplier};
}

export const PREVIEW_FS = `
uniform float u_previewExposure;
uniform vec4 u_previewLight[10];
uniform vec3 u_previewSh[9];
// spherical_harmonics_fx.hlsl_include, pack_constants_texture_array and ravi_order_3
vec3 previewProbe(vec3 n) {
  vec3 a=n.xyz*n.yzx;
  vec3 x1=n.x*u_previewSh[3]+n.y*u_previewSh[1]-n.z*u_previewSh[2];
  vec3 x2=-a.x*u_previewSh[4]+a.y*u_previewSh[5]+a.z*u_previewSh[7];
  vec3 x3=(n.y*n.y-n.x*n.x)*u_previewSh[8]+(1./3.-n.z*n.z)*1.732050808*u_previewSh[6];
  return (0.886227*u_previewSh[0]-2.*0.511664*x1-2.*0.429043*x2-0.429043*x3)/3.1415926535;
}
// simple_lights_fx.hlsl_include, calculate_simple_light
vec3 previewLight(int idx,vec3 position,out vec3 L) {
  int i=5*idx;
  vec4 p=u_previewLight[i],d=u_previewLight[i+1],c=u_previewLight[i+2],f=u_previewLight[i+3];
  vec3 offset=p.xyz-position;
  float r2=dot(offset,offset);
  L=offset*inversesqrt(max(r2,1e-12));
  if (r2>=u_previewLight[i+4].x) return vec3(0.);
  vec2 falloff=max(vec2(.0001),vec2(1./(p.w+r2),dot(L,d.xyz))*f.xy+f.zw);
  falloff.y=pow(falloff.y,c.w)+d.w;
  return c.rgb*min(falloff.x,1.)*clamp(falloff.y,0.,1.);
}
vec3 previewDiffuse(vec3 position, vec3 n) {
  vec3 light=previewProbe(n);
  for(int i=0;i<2;i++){
    vec3 L;
    vec3 radiance=previewLight(i,position,L);
    light+=radiance*max(.05,dot(n,L));
  }
  return max(light,vec3(0.));
}
`;
