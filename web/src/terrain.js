// H3T1. One RGBA texture array protects the blend map's fourth channel
// from browser premultiplication and lets repeating details use mipmaps.
import {inflateZlib} from "./packs.js";

export async function decodeTerrain(buffer,materials) {
  const bytes=await inflateZlib(buffer);
  const [magic,count,layers,size]=new Uint32Array(bytes,0,4);
  const off=16+count*9*16;
  if(magic!==0x31543348||count!==materials||layers>256||
      size<1||bytes.byteLength!==off+layers*size*size*4) throw new Error("Terrain pack mismatch");
  return {layers,size,count,params:new Float32Array(bytes,16,count*9*4),
    pixels:new Uint8Array(bytes,off)};
}

export function uploadTerrain(gl,{params,count,layers,size,pixels}) {
  const info=gl.createTexture(),atlas=gl.createTexture();
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
  gl.bindTexture(gl.TEXTURE_2D,info);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,9,count,0,gl.RGBA,gl.FLOAT,params);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  const target=gl.TEXTURE_2D_ARRAY;
  gl.bindTexture(target,atlas);
  if(layers>0) {
    gl.texImage3D(target,0,gl.RGBA8,size,size,layers,0,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.generateMipmap(target);
  } else {
    gl.texImage3D(target,0,gl.RGBA8,1,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4));
    gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  }
  const bind=u=>{
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D,info);
    gl.uniform1i(u.u_terrainInfo,3);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(target,atlas);
    gl.uniform1i(u.u_terrain,4);
    gl.activeTexture(gl.TEXTURE0);
  };
  bind.dispose=()=>{ gl.deleteTexture(info); gl.deleteTexture(atlas); };
  return bind;
}

export const TERRAIN_FS=`
uniform highp sampler2DArray u_terrain;
uniform highp sampler2D u_terrainInfo;
vec3 terrainAlbedo(vec3 fallback,int index,vec2 uv) {
  vec4 mask=texelFetch(u_terrainInfo,ivec2(0,index),0);
  if(mask.w<0.5) return fallback;
  vec4 weights=texture(u_terrain,vec3(uv*mask.xy,mask.z));
  vec3 sum=vec3(0);
  float total=0.;
  vec2 dx=dFdx(uv),dy=dFdy(uv);
  for(int i=0;i<4;i++) {
    if(weights[i]<=0.)continue;
    vec4 b=texelFetch(u_terrainInfo,ivec2(1+i,index),0);
    vec4 d=texelFetch(u_terrainInfo,ivec2(5+i,index),0);
    if(b.w+d.w<.5)continue;
    vec3 base=b.w>0. ? textureGrad(u_terrain,vec3(uv*b.xy,b.z),dx*b.xy,dy*b.xy).rgb : vec3(.5);
    vec3 detail=d.w>0. ? textureGrad(u_terrain,vec3(uv*d.xy,d.z),dx*d.xy,dy*d.xy).rgb : vec3(.5);
    sum+=weights[i]*min(2.*base*detail,vec3(1.));
    total+=weights[i];
  }
  return total>0. ? sum/total : fallback;
}
`;
