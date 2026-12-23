// screen_postprocess_prepare_bloom_surfaces reads a single half-float.
// Even after a pixel-pack fence signals, getBufferSubData can wait several
// milliseconds for newer draws. WebGL2 visibility queries return asynchronous
// booleans. Use one single-pixel query per bit, preserving the original 16
// bits for the native exposure controller without synchronizing the GPU.
const meterShader=`#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D src;
uniform highp sampler2D weights;
uniform vec2 pixel;
uniform float sensitivity;
uniform float exposure;
uniform float rangeScale;
uniform int bitIndex;
out vec4 outColor;
void main() {
  // exposure_downsample_hlsl. Accumulate both log(I) and I before mixing.
  vec3 average=vec3(0.);
  for (int x=-3;x<=3;x+=2) for(int y=-7;y<=7;y+=2) {
    vec2 tc=.5+vec2(x,y)*pixel;
    float weight=texture(weights,vec2(tc.x,1.-tc.y)).r;
    float alpha=texture(src,tc).a;
    float level=rangeScale>1.?(exp2(alpha*log2(1.+rangeScale*1e5))-1.)*1e-5:alpha;
    float intensity=level*exposure;
    average+=weight*vec3(log2(.00001+intensity),intensity,1.);
  }
  average.xy/=max(.00001,average.z);
  float level=mix(average.x,log2(.00001+average.y),sensitivity);
  uint bits=packHalf2x16(vec2(level,0.));
  if ((bits & (1u<<uint(bitIndex)))==0u) discard;
  outColor=vec4(1.);
}`;

export function unpackMeter(bits) {
  const e=(bits>>10)&31, m=bits&1023;
  if (e===31) return NaN;
  return (bits&32768?-1:1)*(e===0?m*2**-24:(1+m/1024)*2**(e-15));
}

export class ExposureMeter {
  constructor(gl,link,vertex,env,wasm) {
    this.gl=gl;
    this.settings=env.cameraFx;
    this.wasm=wasm;
    this.prog=link(gl,vertex,meterShader,["src","weights","pixel","sensitivity","exposure","rangeScale","bitIndex"]);
    const {p,u}=this.prog;
    gl.useProgram(p);
    gl.uniform1i(u.src,0);
    gl.uniform1i(u.weights,1);
    gl.uniform1f(u.sensitivity,this.settings.auto_exposure_sensitivity);
    const make=(width,height,format,layout,data)=>{
      const t=gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D,t);
      gl.texImage2D(gl.TEXTURE_2D,0,format,width,height,0,layout,gl.UNSIGNED_BYTE,data);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      return t;
    };
    gl.activeTexture(gl.TEXTURE0);
    const {width,height,weights}=env.meter;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);
    this.weights=make(width,height,gl.R8,gl.RED,new Uint8Array(weights));
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,4);
    this.pixel=make(1,1,gl.RGBA8,gl.RGBA,null);
    this.fb=gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,this.pixel,0);
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    this.slots=Array.from({length:8},()=>({
      bits:Array.from({length:16},()=>gl.createQuery()),ev:0,
    }));
    gl.bindTexture(gl.TEXTURE_2D,null);
    gl.useProgram(null);
    this.startEv=null;
    this.warming=false;
    this.reset();
  }

  beginMatch() {
    if (this.warming) {
      // The lobby can stay open for a while after the last loading frame.
      // Accept late warm-up results before dropping the old readback queue.
      const samples=this.count;
      for(let i=0;i<samples;i++) this.advance((this.interval+1.5)/30,true);
      if (this.startEv===null && this.count) {
        // First-frame shader compilation (especially on packed MRT targets)
        // can outlast the loading screen's non-blocking poll window. Flush
        // once at the loading->match boundary so warm-up queries can retire.
        this.gl.finish();
        this.frame=Math.max(this.frame,this.slots[this.head].frame+2);
        const remaining=this.count;
        for(let i=0;i<remaining;i++) this.advance((this.interval+1.5)/30,true);
      }
      this.warming=false;
      if (this.startEv===null && this.settings.auto_exposure_enabled &&
          Number.isFinite(this.settings.ev_stops_h3)) {
        this.startEv=this.settings.ev_stops_h3;
      }
    }
    this.reset();
  }

  reset() {
    this.head=0;
    this.count=0;
    this.completed=0;
    this.skipped=0;
    this.interval=-1;
    this.frame=0;
    this.requested=false;
    this.lastLog=null;
    // render_view.cpp c_camera_fx_values::set initializes the history.
    this.ev=this.startEv??this.settings.authored_ev;
    this.wasm.sim_exposure_start(this.ev);
    this.scale=this.wasm.sim_exposure_scale(this.ev);
  }

  // camera_fx_settings.cpp: one adaptation interval at 30 Hz regardless
  // of refresh rate. Honor the two-render delay even for instant resolves.
  advance(seconds,warming=false) {
    const interval=Math.floor(seconds*30);
    if(interval<this.interval) this.reset();
    this.warming=warming;
    ++this.frame;
    if(interval===this.interval) return;
    this.interval=interval;
    const gl=this.gl, fx=this.settings;
    if(!fx.auto_exposure_enabled) return;
    if(this.count && this.frame-this.slots[this.head].frame>=2) {
      const slot=this.slots[this.head];
      // A later query may be ready on another tile first. Never ask for
      // QUERY_RESULT on a query whose availability has not been observed.
      if (slot.bits.every(q=>gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE))) {
        this.head=(this.head+1)%this.slots.length;
        --this.count;
        let bits=0;
        for (let i=0;i<16;++i)
          if (gl.getQueryParameter(slot.bits[i],gl.QUERY_RESULT)) bits|=1<<i;
        const log=unpackMeter(bits);
        if(Number.isFinite(log)) {
          const instant=warming || (this.startEv===null && this.completed===0);
            this.ev=this.wasm.sim_exposure_tick(log,slot.ev,fx.flags,fx.authored_ev,
              fx.auto_exposure_screen_brightness,fx.ev_min,fx.ev_max,fx.interpolation,fx.history_seconds,instant);
            if (warming) this.startEv=this.ev;
            this.scale=this.wasm.sim_exposure_scale(this.ev);
            this.lastLog=log;
            ++this.completed;
          }
      }
    }
    this.requested=this.count<this.slots.length;
    if(!this.requested) ++this.skipped;
  }

  measure(source,range) {
    if(!this.requested) return false;
    this.requested=false;
    const gl=this.gl,{p,u}=this.prog;
    const slot=this.slots[(this.head+this.count)%this.slots.length];
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.fb);
    gl.viewport(0,0,1,1);
    gl.useProgram(p);
    gl.uniform1f(u.rangeScale,range);
    gl.uniform1f(u.exposure,this.scale);
    gl.uniform2f(u.pixel,1/source.width,1/source.height);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D,this.weights);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,source.tex);
    for (let bit=0;bit<16;bit++) {
      gl.uniform1i(u.bitIndex,bit);
      gl.beginQuery(gl.ANY_SAMPLES_PASSED,slot.bits[bit]);
      gl.drawArrays(gl.TRIANGLES,0,3);
      gl.endQuery(gl.ANY_SAMPLES_PASSED);
    }
    slot.ev=this.ev;
    slot.frame=this.frame;
    ++this.count;
    return 16;
  }

  dispose() {
    this.reset();
    const gl=this.gl;
    for(const slot of this.slots) for(const q of slot.bits) gl.deleteQuery(q);
    gl.deleteProgram(this.prog.p);
    gl.deleteTexture(this.weights);
    gl.deleteTexture(this.pixel);
    gl.deleteFramebuffer(this.fb);
  }
}
