import { ExposureMeter } from "./exposure.js";

// screen_postprocess_xenon.cpp, prepare_bloom_surfaces and
// postprocess_bloom_buffer. Blend directly in linear floating point when
// possible. Without renderable floats, use both targets from
// render_target_fx. WebGL's sRGB attachments perform the conversion after
// blending and undo it on sampling, so alpha and additive light stay linear.
export const DARK_COLOR_MULTIPLIER=128;
export const SCENE_STORAGE=`
uniform float u_sceneRange;
layout(location=0) out vec4 outColor;
layout(location=1) out vec4 outDark;
void writeScene(vec4 color) {
  outColor=color;
  outDark=vec4(color.rgb/${DARK_COLOR_MULTIPLIER}.,color.a);
}
`;
// Postprocessing has no fixed-function blends, so gamma-2 encoding can
// retain dim glow in the lower-precision intermediate buffers.
const BLOOM_STORAGE=`
uniform float u_sceneRange;
vec3 storeLight(vec3 c) {
  c=max(c,vec3(0.));
  return u_sceneRange>1. ? sqrt(c/u_sceneRange) : c;
}
vec3 loadLight(vec3 c) {
  return u_sceneRange>1. ? c*c*u_sceneRange : c;
}
`;
const fullScreen = `#version 300 es
out vec2 uv;
void main() {
  uv=vec2(gl_VertexID==1?2.:0.,gl_VertexID==2?2.:0.);
  gl_Position=vec4(uv*2.-1.,0.,1.);
}`;

const quad = `#version 300 es
precision highp float;
${BLOOM_STORAGE}
in vec2 uv;
out vec4 outColor;
uniform highp sampler2D src;
uniform highp sampler2D lower;
uniform vec2 stepUV;
uniform vec3 scale;
vec3 readSource(vec2 p){return loadLight(texture(src,p).rgb);}
vec3 readLower(vec2 p){return loadLight(texture(lower,p).rgb);}
// Preserve the .00001 floor from exposure_downsample with eight bits
// of alpha. A gamma-2 alpha leaves only three levels below 1/64 light.
vec4 storeBloom(vec4 c) {
  if(u_sceneRange<=1.)return c;
  float meter=log2(1.+max(c.a,0.)*1e5)/log2(1.+u_sceneRange*1e5);
  return vec4(storeLight(c.rgb),meter);
}
vec4 readBloom(vec2 p) {
  vec4 c=texture(src,p);
  if(u_sceneRange<=1.)return c;
  float level=(exp2(c.a*log2(1.+u_sceneRange*1e5))-1.)*1e-5;
  return vec4(loadLight(c.rgb),level);
}
`;

// final_composite_base_hlsl default_combine. Prefer full precision in
// unsaturated channels. Scaling the darker target amplifies its rounding
// error over these channels, particularly close to the black point.
const sceneRead = `
uniform highp sampler2D darkScene;
vec3 readScene(vec2 p) {
  vec3 c=texture(src,p).rgb;
  if(u_sceneRange>1.) {
    vec3 dark=texture(darkScene,p).rgb*u_sceneRange;
    c=mix(c,max(c,dark),greaterThanEqual(c,vec3(1.)));
  }
  return c;
}
`;

// port/shaders/hlsl_2007/downsample_4x4_block_bloom_new.hlsl. Apply
// the curve before averaging the four taps so thin detail contributes.
const extract = quad + sceneRead + `
vec4 tap(vec2 offset) {
  vec3 c=readScene(uv+offset);
  float l=dot(c,vec3(.299,.587,.114));
  return vec4(c*max(scale.y,1.-scale.x/max(1e-8,l)),l);
}
void main() {
  vec2 d=.7*stepUV;
  outColor=storeBloom(.25*(tap(d)+tap(-d)+tap(vec2(-d.x,d.y))+tap(vec2(d.x,-d.y))));
}`;

const reduce = quad + `
void main() {
  vec2 d=stepUV, r=vec2(d.x,-d.y);
  outColor=storeBloom(.25*(readBloom(uv-d)+readBloom(uv+d)+readBloom(uv-r)+readBloom(uv+r)));
}`;

// horizontal_gaussian_blur_hlsl and vertical_gaussian_blur_hlsl. Pair
// adjacent taps using linear filtering, preserving all 11 coefficients.
export const kernel=[252,210,120,45,10,1];
const pair=(i)=>{
  const sum=kernel[i]+kernel[i+1];
  return `  c+=${sum}.*both(${i+kernel[i+1]/sum});`;
};
const blur = quad + `
vec3 both(float at) {
  return readSource(uv-at*stepUV)+readSource(uv+at*stepUV);
}
void main() {
  vec3 c=252.*readSource(uv);
${pair(1)}
${pair(3)}
  c+=both(5.);
  c/=1024.;
  outColor=vec4(storeLight(c*scale),1.);
}`;

// Final display conversion happens once, after all additive and alpha
// surfaces and the three scales of bloom. Use the same display curve and
// transfer function as the direct path on non-float WebGL implementations.
const composite = display => quad + sceneRead + display + `
void main() {
  vec3 radiance=readScene(uv)+readLower(uv);
  outColor=vec4(h3DisplayColor(radiance,scale.z,scale.x,scale.y),1.);
}`;

export function isMobileGpu() {
  if (typeof window === "undefined") return false;
  if (!window.matchMedia?.("(pointer: coarse)")?.matches) return false;
  const vw = window.visualViewport?.width || window.innerWidth || 0;
  const vh = window.visualViewport?.height || window.innerHeight || 0;
  const shortSide = Math.min(vw || 9999, vh || 9999);
  return shortSide <= 650;
}

// w and h are the physical dimensions of the viewport, before scaling.
// The scene, water resolve, bloom composite and curved visor share a grid.
// Desktop UI and the reticle are independent of this setting.
export function sceneSize(w,h,dpr,setting="auto") {
  const fixed=Number(setting)/100;
  const density=Math.min(2,Math.max(1,dpr||1));
  const budget=isMobileGpu()
    ? Math.min(960*540, w*h)
    : Math.min(2560*1440,Math.max(1920*1200,w*h/(density*density)));
  const ratio=fixed>=0.25 && fixed<=1 ? fixed : Math.min(1,Math.sqrt(budget/(w*h)));
  return [Math.max(1,Math.round(w*ratio)),Math.max(1,Math.round(h*ratio))];
}

export function bloomDimensions(width,height) {
  // rasterizer_main.cpp k_render_surface_group_descriptions[26,30,34,38]
  // and rasterizer_render_targets.cpp rasterizer_render_targets_scaled_size.
  const factor=Math.min(640/height,1);
  const size=(n,div)=>Math.max(1,Math.round(n/div));
  return [[size(width,4),size(height,4)],...[4,16,64].map(
    d=>[size(width*factor,d),size(height*factor,d)])];
}

export class Postprocess {
  constructor(gl,link,colorFunctions) {
    this.gl=gl;
    this.link=link;
    this.targets=[];
    this.enabled=true;
    const floating=!!gl.getExtension("EXT_color_buffer_float");
    // Preserve MSAA on hardware which exposes multisampled HDR renderbuffers.
    const supported=format=>gl.getInternalformatParameter(gl.RENDERBUFFER,format,gl.SAMPLES);
    const depth=supported(gl.DEPTH24_STENCIL8);
    const formats=floating?[gl.R11F_G11F_B10F,gl.RGBA16F]:[];
    const samplePrefs = isMobileGpu() ? [2, 4] : [4, 2];
    for (const format of [...formats,gl.SRGB8_ALPHA8,gl.RGB10_A2,gl.RGBA8]) {
      const color=supported(format);
      const samples=samplePrefs.find(n=>depth.includes(n)&&color.includes(n));
      if (samples) {
        this.format=format;
        this.samples=samples;
        this.range=formats.includes(format)?1:DARK_COLOR_MULTIPLIER;
        break;
      }
    }
    if (!this.format) {
      this.enabled=false;
      return;
    }
    const program=fragment=>{
      const prog=link(gl,fullScreen,fragment,["src","lower","darkScene","scale","stepUV","u_sceneRange"]);
      gl.useProgram(prog.p);
      gl.uniform1f(prog.u.u_sceneRange,this.range);
      gl.uniform1i(prog.u.src,0);
      gl.uniform1i(prog.u.lower,1);
      gl.uniform1i(prog.u.darkScene,2);
      return prog;
    };
    this.extract=program(extract);
    this.reduce=program(reduce);
    this.blur=program(blur);
    // bloom_add_alpha1_hlsl and add_hlsl. The preceding pass supplies
    // alpha=1. Weight the original before adding the coarser level.
    this.combine=program(quad+`
      void main(){ outColor=vec4(storeLight(readSource(uv)*scale+readLower(uv)),1.); }
    `);
    this.composite=program(composite(colorFunctions));
    this.vao=gl.createVertexArray();
    gl.useProgram(null);
  }

  setMeter(env,wasm) {
    this.meter?.dispose();
    this.meter=this.enabled ? new ExposureMeter(this.gl,this.link,fullScreen,env,wasm) : null;
  }

  release() {
    const gl=this.gl;
    for(const {fb,tex} of this.targets) {
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
    }
    this.targets.length=0;
    if (this.fb) gl.deleteFramebuffer(this.fb);
    if (this.depthSample) gl.deleteTexture(this.depthSample);
    this.depthSample=null;
    if (this.depth) gl.deleteRenderbuffer(this.depth);
    if (this.color) gl.deleteRenderbuffer(this.color);
    if (this.darkColor) gl.deleteRenderbuffer(this.darkColor);
    this.fb=this.depth=this.color=this.darkColor=this.dark=null;
    this.width=this.height=0;
  }

  dispose() {
    this.release();
    this.meter?.dispose();
    for(const prog of [this.extract,this.reduce,this.blur,this.combine,this.composite]) {
      if(prog) this.gl.deleteProgram(prog.p);
    }
    if (this.vao) this.gl.deleteVertexArray(this.vao);
    this.enabled=false;
  }

  resize(w,h) {
    const gl=this.gl;
    this.release();
    this.width=w;
    this.height=h;
    let ok=true;
    const check=()=>{
      ok=gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE && ok;
    };
    const ms=(format,attachment)=>{
      const rb=gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER,rb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER,this.samples,format,w,h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER,attachment,gl.RENDERBUFFER,rb);
      return rb;
    };
    this.fb=gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.fb);
    this.color=ms(this.format,gl.COLOR_ATTACHMENT0);
    if(this.range>1) {
      this.darkColor=ms(this.format,gl.COLOR_ATTACHMENT1);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0,gl.COLOR_ATTACHMENT1]);
    }
    this.depth=ms(gl.DEPTH24_STENCIL8,gl.DEPTH_STENCIL_ATTACHMENT);
    gl.bindRenderbuffer(gl.RENDERBUFFER,null);
    check();
    gl.activeTexture(gl.TEXTURE0);
    // The quarter-size target and its reductions retain raw luminance in
    // alpha even on devices using RGB-only storage for the large scene.
    const target=([width,height],format=this.range===1?gl.RGBA16F:gl.RGBA8)=>{
      const t={width,height,fb:gl.createFramebuffer(),tex:gl.createTexture()};
      gl.bindFramebuffer(gl.FRAMEBUFFER,t.fb);
      gl.bindTexture(gl.TEXTURE_2D,t.tex);
      gl.texStorage2D(gl.TEXTURE_2D,1,format,width,height);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,t.tex,0);
      this.targets.push(t);
      check();
      return t;
    };
    this.resolved=target([w,h],this.format);
    this.dark=this.darkColor ? target([w,h],this.format) : null;
    this.clearValue=new Float32Array(4);
    const [full,...sizes]=bloomDimensions(w,h);
    // Packed readback needs alpha for the meter. After that use RGB10_A2
    // for both blur directions so dim halos retain their intensity steps.
    this.pyramid=sizes.map(size=>{
      const a=target(size);
      if(this.range===1) return {a,b:target(size),scratch:a};
      return {a,b:target(size,gl.RGB10_A2),scratch:target(size,gl.RGB10_A2)};
    });
    this.quarter=full[0]===sizes[0][0] && full[1]===sizes[0][1] ? this.pyramid[0].a : target(full);
    gl.bindTexture(gl.TEXTURE_2D,null);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    if (!ok) {
      this.release();
      this.enabled=false;
    }
  }

  begin() {
    const gl=this.gl;
    if (!this.enabled || !gl.drawingBufferWidth || !gl.drawingBufferHeight) return false;
    const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight;
    if (w!==this.width || h!==this.height) this.resize(w,h);
    if (!this.fb) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.fb);
    gl.viewport(0,0,w,h);
    return true;
  }

  // particle_render_hlsl::compute_depth_fade reads the world depth before
  // first-person rendering clears it. Reuse the color resolve's framebuffer.
  resolveDepth() {
    const {gl,width:w,height:h}=this;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.resolved.fb);
    if (!this.depthSample) {
      this.depthSample=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,this.depthSample);
      gl.texStorage2D(gl.TEXTURE_2D,1,gl.DEPTH24_STENCIL8,w,h);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER,gl.DEPTH_STENCIL_ATTACHMENT,gl.TEXTURE_2D,this.depthSample,0);
    }
    gl.blitFramebuffer(0,0,w,h,0,0,w,h,gl.DEPTH_BUFFER_BIT,gl.NEAREST);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.fb);
    return this.depthSample;
  }

  // gl.clearColor applies a single value to all draw buffers. Match
  // convert_to_render_target for clears as well as rasterized fragments.
  clear(r,g,b,a=1) {
    const gl=this.gl;
    gl.clearColor(r,g,b,a);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if(this.dark) {
      const c=this.clearValue;
      c[0]=r/this.range;
      c[1]=g/this.range;
      c[2]=b/this.range;
      c[3]=a;
      gl.clearBufferfv(gl.COLOR,1,c);
    }
  }

  pass(prog,src,dst,x,y,a=1,b=1,c=1,lower=null) {
    const gl=this.gl, u=prog.u;
    gl.bindFramebuffer(gl.FRAMEBUFFER,dst?.fb??null);
    gl.viewport(0,0,dst?.width??gl.drawingBufferWidth,dst?.height??gl.drawingBufferHeight);
    gl.useProgram(prog.p);
    if(u.stepUV) gl.uniform2f(u.stepUV,x,y);
    if(u.scale) gl.uniform3f(u.scale,a,b,c);
    if(lower) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D,lower.tex);
      gl.activeTexture(gl.TEXTURE0);
    }
    gl.bindTexture(gl.TEXTURE_2D,src.tex);
    gl.drawArrays(gl.TRIANGLES,0,3);
    ++this.passes;
  }

  resolveColor(includeDark = false) {
    const gl=this.gl, w=this.width,h=this.height;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.resolved.fb);
    gl.blitFramebuffer(0,0,w,h,0,0,w,h,gl.COLOR_BUFFER_BIT,gl.NEAREST);
    if(includeDark && this.dark) {
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.dark.fb);
      gl.blitFramebuffer(0,0,w,h,0,0,w,h,gl.COLOR_BUFFER_BIT,gl.NEAREST);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,this.fb);
    return this.resolved.tex;
  }

  finish(env,flare) {
    const gl=this.gl, w=this.width,h=this.height;
    this.passes=0;
    this.resolveColor(true);
    const discard=[gl.COLOR_ATTACHMENT0,gl.DEPTH_ATTACHMENT,gl.STENCIL_ATTACHMENT];
    if(this.dark) discard.push(gl.COLOR_ATTACHMENT1);
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER,discard);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D,(this.dark??this.resolved).tex);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    const {point,inherent,intensity,colors}=env.bloom;
    const {whitePoint}=env.uniforms;
    const exposure=this.meter?.frame ? this.meter.scale : env.uniforms.exposure;
    // Radiance is unexposed in the browser target. Multiplying both the
    // threshold and taps by the same exposure cancels out of the ratio.
    this.pass(this.extract,this.resolved,this.quarter,1/w,1/h,point,inherent,1);
    let src=this.quarter;
    for(const {a} of this.pyramid) {
      if (src!==a) this.pass(this.reduce,src,a,0.25/a.width,0.25/a.height);
      src=a;
    }
    this.passes+=this.meter?.measure(src,this.range)||0;
    let lower=null;
    for(let i=2;i>=0;i--) {
      const {a,b,scratch}=this.pyramid[i];
      const tint=colors[i], r=tint[0]*intensity, g=tint[1]*intensity, blue=tint[2]*intensity;
      if (lower) {
        this.pass(this.combine,a,b,0,0,r,g,blue,lower);
        this.pass(this.blur,b,scratch,1/a.width,0);
        this.pass(this.blur,scratch,b,0,1/a.height);
        lower=b;
      } else {
        this.pass(this.blur,a,b,1/a.width,0);
        this.pass(this.blur,b,scratch,0,1/a.height,r,g,blue);
        lower=scratch;
      }
    }
    this.pass(this.composite,this.resolved,null,0,0,exposure,whitePoint,flare,lower);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.useProgram(null);
    return this.passes;
  }
}

// gl.copyTexImage2D reads the alpha-free default framebuffer on devices
// without an HDR target. Allocate lazily on the first visible distortion.
export class FrameCopy {
  capture(gl) {
    const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight;
    gl.activeTexture(gl.TEXTURE0);
    if(!this.fallback) {
      this.fallback=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,this.fallback);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    } else gl.bindTexture(gl.TEXTURE_2D,this.fallback);
    if(this.width!==w||this.height!==h) {
      // Renderer requests an alpha-free default framebuffer.
      gl.copyTexImage2D(gl.TEXTURE_2D,0,gl.RGB,0,0,w,h,0);
      this.width=w; this.height=h;
    } else gl.copyTexSubImage2D(gl.TEXTURE_2D,0,0,0,0,0,w,h);
    return this.fallback;
  }
  dispose(gl) {
    if (this.fallback) gl.deleteTexture(this.fallback);
    this.fallback=null;
    this.width=this.height=0;
  }
}
