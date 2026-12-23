// shader.render_method_definition: self_illumination plasma, option 3.
// The compact arrays contain the same red noise and alpha mask samples as
// the original samplers. Each material keeps its own texture transforms.
import { inflateZlib } from "./packs.js";
import { samplePeriodic } from "./sky.js";

const CHANNELS = ["noise_map_a","noise_map_b","alpha_mask_map"];
const BANDS = ["color_wide","color_medium","color_sharp"];
const STRIDE=28, CAPACITY=4;
export const PLASMA_UNIFORMS=["u_plasmaLayers","u_plasma[0]","u_plasmaFade[0]"];

export async function decodePlasma(buffer) {
  const raw=await inflateZlib(buffer);
  const dv=new DataView(raw);
  if (dv.getUint32(0,true)!==0x4c503348) throw new Error("Invalid H3PL magic");
  const size=dv.getUint32(4,true);
  const meta=JSON.parse(new TextDecoder().decode(new Uint8Array(raw,8,size)));
  const pixels=new Uint8Array(raw,8+size);
  if (pixels.length!==meta.side*meta.side*meta.layers.length) throw new Error("Invalid plasma channels");
  for (const row of Object.values(meta.materials)) {
    if (!row.textures.every(t=>t>=0 && t<meta.layers.length)) throw new Error("Invalid plasma texture");
  }
  return {meta,pixels};
}

// render_methods/render_method_submit.cpp evaluate_function and
// math/function_definitions.cpp evaluate_legacy. Periodic tables run on
// unwrapped time. Only a non-periodic curve wraps to a repeating phase.
export function evaluate(fn,time,period,source,tables,active,health) {
  let input=source==="age"||source==="bloom"?time:
    source==="blade_activate"?Number(active):source==="health"?health:
    source==="stowed"||period<=0?0:time/period;
  let v=0;
  if (fn.type===2) {
    if (!source) input-=Math.trunc(input);
    v=fn.line[0]+input*(fn.line[1]-fn.line[0]);
  } else if (fn.type===3) {
    const [frequency,phase,lo,hi]=fn.wave;
    const p=fn.mode?samplePeriodic(tables[fn.mode],frequency*input+phase,fn.mode):1;
    v=lo+(hi-lo)*p;
  } else if (fn.type===8) {
    if (!source) input-=Math.trunc(input);
    for (const [limit,slope,offset] of fn.lines) {
      if (input<=limit) { v=slope*input+offset; break; }
    }
  }
  if (fn.palette || fn.clamp) v=Math.max(0,Math.min(1,v));
  return fn.palette ? v : fn.range[0]+(fn.range[1]-fn.range[0])*v;
}

export function samplePlasma(meta,row,time,active,health,out,base=0) {
  if (row.simple) {
    // The physical bubble uses simple self-illumination on a constant image.
    // Its object function "bloom" maps equipment age to emission intensity.
    const bloom=evaluate(row.bloom,time,0,"age");
    out.fill(0,base,base+STRIDE);
    out[base]=-1;
    out[base+3]=evaluate(row.intensity,bloom,0,"bloom");
    out.set(row.simple,base+16);
    return out;
  }
  out.set(row.textures,base);
  out[base+3]=meta.intensity;
  for (let i=0;i<3;i++) {
    const s=base+4+i*4;
    out[s]=out[s+1]=1; out[s+2]=out[s+3]=0;
    out[s+12]=out[s+13]=out[s+14]=0;
    out[s+15]=meta.thinness[i];
  }
  for (const [key,kind,source,period,fn] of row.tracks) {
    const v=evaluate(fn,time,period,source,meta.tables,active,health);
    if (kind===0) out[base+3]=v;
    else if (kind===1) {
      const k=base+16+4*BANDS.indexOf(key);
      // map_to_color_range_legacy interpolates packed RGB before the shader.
      const p=fn.palette, t=v*(p.length-1), a=Math.floor(t), b=Math.min(a+1,p.length-1);
      for (let ch=0;ch<3;ch++) {
        const value=Math.round(p[a][ch]+(p[b][ch]-p[a][ch])*(t-a));
        out[k+ch]=value/255;
      }
    } else if (kind===8) {
      // Animated color alpha multiplies the corresponding band.
      const k=base+16+4*BANDS.indexOf(key);
      for (let ch=0;ch<3;ch++) out[k+ch]*=v;
    } else {
      const k=base+4+4*CHANNELS.indexOf(key);
      if (kind===2) out[k]=out[k+1]=v;
      else out[k+kind-3]=v;
    }
  }
  return out;
}

export class PlasmaMaterials {
  constructor(gl,program,pack,manifest) {
    this.meta=pack.meta;
    for (const [index,row] of Object.entries(this.meta.materials)) {
      if (manifest.materials[index]?.name!==row.name) throw new Error("Plasma material drift");
    }
    this.values=new Float32Array(STRIDE*CAPACITY);
    this.edge=new Float32Array(8*CAPACITY);
    this.tex=gl.createTexture();
    const target=gl.TEXTURE_2D_ARRAY;
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(target,this.tex);
    const {side,layers}=this.meta;
    gl.texImage3D(target,0,gl.R8,side,side,layers.length,0,gl.RED,gl.UNSIGNED_BYTE,pack.pixels);
    gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(target,gl.TEXTURE_WRAP_S,gl.REPEAT);
    gl.texParameteri(target,gl.TEXTURE_WRAP_T,gl.REPEAT);
    gl.generateMipmap(target);
    gl.useProgram(program.p);
    gl.uniform1i(program.u.u_plasmaLayers,5);
    gl.activeTexture(gl.TEXTURE0);
  }
  bind(gl,u,rows,time,active=true,health=1,remaining=0) {
    if (rows.length>CAPACITY) throw new Error("Too many plasma layers on one model");
    for (let i=0;i<rows.length;i++) {
      const row=rows[i];
      samplePlasma(this.meta,row,row.simple ? row.duration-remaining : time,active,health,this.values,i*STRIDE);
      if (row.edge) this.edge.set(row.edge,i*8);
      else this.edge[i*8+7]=0;
    }
    gl.uniform4fv(u["u_plasmaFade[0]"],this.edge,0,rows.length*8);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY,this.tex);
    gl.uniform4fv(u["u_plasma[0]"],this.values,0,rows.length*STRIDE);
  }
  dispose(gl) { gl.deleteTexture(this.tex); }
}

export const PLASMA_FS=`
uniform highp sampler2DArray u_plasmaLayers;
uniform vec4 u_plasma[28];
uniform vec4 u_plasmaFade[8];

float plasmaChannel(float layer,vec2 uv,vec4 transform) {
  return texture(u_plasmaLayers,vec3(uv*transform.xy+transform.zw,layer)).r;
}

// self_illumination_fx, calc_self_illumination_plasma_ps.
vec3 plasmaRadiance(int slot,vec2 uv) {
  int i=slot*7;
  vec4 maps=u_plasma[i];
  if (maps.x<0.) return u_plasma[i+4].rgb*maps.w;
  float a=plasmaChannel(maps.x,uv,u_plasma[i+1]);
  float b=plasmaChannel(maps.y,uv,u_plasma[i+2]);
  float mask=plasmaChannel(maps.z,uv,u_plasma[i+3]);
  vec4 wide=u_plasma[i+4], medium=u_plasma[i+5], sharp=u_plasma[i+6];
  float d=1.0-abs(a-b);
  vec3 band=pow(vec3(d),vec3(wide.a,medium.a,sharp.a));
  vec3 color=wide.rgb*(band.x-band.y)+medium.rgb*(band.y-band.z)+sharp.rgb*band.z;
  return color*mask*maps.w;
}
`;
