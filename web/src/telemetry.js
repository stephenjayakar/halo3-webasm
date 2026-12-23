// Local frame diagnostics. No network traffic, player identifiers, or input log.
// All CPU numbers are submission time. GPU time comes only from completed
// EXT_disjoint_timer_query_webgl2 queries, never a synchronous pipeline drain.
const FIELDS=["timeMs","gapMs","rafMs","cpuMs","simulationMs","physicsMs","sceneMs",
  "hudMs","gpuMs","ticks","blend","draws","triangles","vehicle","cameraStep",
  "bodyStep","cameraArm","mode","width","height","sceneGpuMs","postGpuMs","hudGpuMs"];
// Alternate entire frames with individual passes. Query intervals never overlap.
const GPU_COLUMNS = ["gpuMs","sceneGpuMs","postGpuMs","hudGpuMs"].map(k=>FIELDS.indexOf(k));
const N=FIELDS.length, CAP=4096, WINDOW=3000;
const round=n=>Math.round(n*1000)/1000;

export function distribution(samples) {
  if (!samples.length) return null;
  const a=samples.slice().sort((x,y)=>x-y);
  const mean=a.reduce((t,n)=>t+n,0)/a.length;
  const quantile=p=>a[Math.ceil(a.length*p)-1];
  const tail=a.slice(-Math.ceil(a.length*.01));
  return {count:a.length,mean:round(mean),median:round(quantile(.5)),
    p95:round(quantile(.95)),p99:round(quantile(.99)),max:round(a.at(-1)),
    worstPercentMean:round(tail.reduce((t,n)=>t+n,0)/tail.length)};
}

class GpuTimer {
  constructor(gl) {
    this.gl=gl;
    this.ext=gl.getExtension("EXT_disjoint_timer_query_webgl2");
    this.pending=[];
    this.free=[];
  }

  begin(i,trace,column) {
    if (!this.ext) return;
    const {gl,ext,pending,free}=this;
    // Never wait for an earlier frame. Skip instrumentation under pressure.
    const head=pending[0];
    if (head && gl.getQueryParameter(head.q,gl.QUERY_RESULT_AVAILABLE)) {
      if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
        this.clear();
      } else {
        const ns=gl.getQueryParameter(head.q,gl.QUERY_RESULT);
        if (i-head.i<CAP && ns>0 && Number.isFinite(ns)) trace[(head.i%CAP)*N+head.column]=ns/1e6;
        free.push(pending.shift().q);
      }
    }
    if (pending.length>=4) return;
    const q=free.pop()||gl.createQuery();
    if (!q) return;
    gl.beginQuery(ext.TIME_ELAPSED_EXT,q);
    this.active={q,i,column};
  }

  end() {
    if (!this.active) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.active);
    this.active=null;
  }

  clear() {
    this.end();
    for (const {q} of this.pending) this.gl.deleteQuery(q);
    for (const q of this.free) this.gl.deleteQuery(q);
    this.free.length=this.pending.length=0;
  }
}

export class FrameStats {
  constructor(panel,now=()=>performance.now()) {
    this.panel=panel;
    this.now=now;
    this.enabled=false;
    this.camera=new Float32Array(3);
    this.body=new Float32Array(3);
    this.reset();
  }

  reset() {
    this.timer?.clear();
    this.timer=null;
    this.total=0;
    this.start=this.lastUi=this.now();
    this.latest=null;
    this.lastVehicle=-1;
    this.lastTime=null;
    this.lastStamp=null;
    if (this.panel) this.panel.textContent="";
  }

  setEnabled(v) {
    if (this.enabled===v) return;
    this.enabled=v;
    if (v) {
      this.trace??=new Float64Array(N*CAP);
      this.reset();
    } else {
      this.timer?.clear();
      this.timer=null;
    }
    if (this.panel) this.panel.hidden=!v;
  }

  suspend() {
    this.lastTime=this.lastStamp=null;
    this.lastVehicle=-1;
  }

  begin(stamp) {
    const t=this.now();
    this.frameStart=t;
    const k=this.k=this.total%CAP*N;
    const data=this.trace;
    data[k]=t-this.start;
    data[k+1]=this.lastTime===null?0:t-this.lastTime;
    data[k+2]=this.lastStamp===null?0:stamp-this.lastStamp;
    this.lastTime=t;
    this.lastStamp=stamp;
    for(const column of GPU_COLUMNS) data[k+column]=-1;
    this.simTime=this.physicsTime=0;
  }

  beforeScene(gl) {
    this.timer??=new GpuTimer(gl);
    this.slot=(this.total&3)===0 ? ((this.total>>>2)&3) : -1;
    if(this.slot===0||this.slot===1) this.timer.begin(this.total,this.trace,GPU_COLUMNS[this.slot]);
    this.sceneStart=this.now();
  }

  beforePostprocess() {
    if(this.slot===1) this.timer.end();
    if(this.slot===2) this.timer.begin(this.total,this.trace,GPU_COLUMNS[2]);
  }

  afterScene() {
    if(this.slot===1||this.slot===2) this.timer.end();
    if(this.slot===3) this.timer.begin(this.total,this.trace,GPU_COLUMNS[3]);
    this.hudStart=this.now();
  }

  finish(app,ticks,mode=0) {
    this.timer.end();
    const now=this.now(),data=this.trace,k=this.k;
    const {renderer,wasm,physics,lastRenderPtr}=app;
    const gl=renderer.gl,r=renderer.hdrScene?renderer.postprocess:null;
    data[k+3]=now-this.frameStart;
    data[k+4]=this.simTime;
    data[k+5]=this.physicsTime;
    data[k+6]=this.hudStart-this.sceneStart;
    data[k+7]=now-this.hudStart;
    data[k+9]=ticks;
    data[k+10]=wasm.sim_display_fraction();
    data[k+11]=renderer.drawCalls;
    data[k+12]=renderer.totalTris;
    const vehicle=mode===1?null:app.lastHud?.vehicle;
    const handle=vehicle?.handle??0;
    const mat=handle?physics.vehicles.get(handle)?.mat:null;
    const offset=new Uint32Array(wasm.memory.buffer,lastRenderPtr,3)[2];
    const cam=new Float32Array(wasm.memory.buffer,lastRenderPtr+offset*4,3);
    const previous=handle===this.lastVehicle;
    data[k+13]=vehicle?.class??-1;
    data[k+14]=previous?Math.hypot(cam[0]-this.camera[0],cam[1]-this.camera[1],cam[2]-this.camera[2]):-1;
    data[k+15]=previous && mat?Math.hypot(mat[12]-this.body[0],mat[13]-this.body[1],mat[14]-this.body[2]):-1;
    data[k+16]=mat?Math.hypot(cam[0]-mat[12],cam[1]-mat[13],cam[2]-mat[14]):-1;
    this.camera.set(cam);
    if (mat) for (let i=0;i<3;++i) this.body[i]=mat[12+i];
    this.lastVehicle=handle;
    data[k+17]=mode;
    data[k+18]=r?.width||gl.drawingBufferWidth;
    data[k+19]=r?.height||gl.drawingBufferHeight;
    ++this.total;
    if (now-this.lastUi>=500) {
      this.lastUi=now;
      this.context={map:app.map,bots:Number(app.bots),mode:mode===1?"Forge":vehicle?.id||"on foot",
        width:data[k+18],height:data[k+19],displayWidth:gl.drawingBufferWidth,displayHeight:gl.drawingBufferHeight,
        ...renderer.display,outputWidth:gl.drawingBufferWidth,outputHeight:gl.drawingBufferHeight,
        hudWidth:app.hudCanvas?.width,hudHeight:app.hudCanvas?.height,
        scale:renderer.postprocess?.renderScale||"auto",samples:r?.samples??1,gpuQueries:!!this.timer.ext};
      this.latest=this.summary(WINDOW);
      if (this.panel) this.draw(this.latest);
    }
  }

  summary(span=Infinity) {
    const a=this.trace;
    if (this.total<2) return null;
    const cutoff=a[((this.total-1)%CAP)*N]-span;
    const gaps=[],cpu=[],sim=[],physics=[],scene=[],hud=[],gpu=GPU_COLUMNS.map(()=>[]),tickCpu=[],subCpu=[];
    let ticks=0,draws=0,late=0,catchup=0,clamped=0;
    for(let i=this.total-1;i>=Math.max(0,this.total-CAP);--i) {
      const k=(i%CAP)*N;
      if (a[k]<cutoff) break;
      if (a[k+1]<=0) continue;
      const dt=a[k+1], n=a[k+9];
      gaps.push(dt);
      cpu.push(a[k+3]);
      sim.push(a[k+4]);
      physics.push(a[k+5]);
      scene.push(a[k+6]);
      hud.push(a[k+7]);
      for(let j=0;j<gpu.length;j++) {
        const v=a[k+GPU_COLUMNS[j]];
        if(v>=0) gpu[j].push(v);
      }
      (n?tickCpu:subCpu).push(a[k+3]);
      draws+=a[k+11];
      ticks+=n;
      late+=dt>1000/30;
      catchup+=n>1;
      clamped+=a[k+2]>50;
    }
    if (!gaps.length) return null;
    const gapsMs=distribution(gaps);
    const elapsed=gaps.reduce((s,x)=>s+x,0);
    return {...this.context,frames:gaps.length,ms:round(elapsed),fps:round(1000*gaps.length/elapsed),
      low1:round(1000/gapsMs.worstPercentMean),ticksPerSecond:round(1000*ticks/elapsed),
      over33ms:late,catchup,clamped,draws:Math.round(draws/gaps.length),gapsMs,cpuMs:distribution(cpu),
      tickCpuMs:distribution(tickCpu),subframeCpuMs:distribution(subCpu),simulationMs:distribution(sim),
      physicsMs:distribution(physics),sceneMs:distribution(scene),hudMs:distribution(hud),gpuMs:distribution(gpu[0]),
      sceneGpuMs:distribution(gpu[1]),postGpuMs:distribution(gpu[2]),hudGpuMs:distribution(gpu[3])};
  }

  draw(s) {
    if(!s) return;
    const ms=v=>v?v.mean.toFixed(1):"—";
    const size=(w,h)=>w+"×"+h;
    this.panel.textContent=[
      Math.round(s.fps)+" FPS   1% low "+Math.round(s.low1)+"   3D "+size(s.width,s.height)+" "+(s.scale==="auto"?"Auto":s.scale+"%"),
      "CSS "+size(s.cssWidth,s.cssHeight)+"   "+round(s.dpr)+"×   Native "+size(s.displayWidth,s.displayHeight),
      "Frame p95 "+s.gapsMs.p95.toFixed(1)+" ms    >33 ms "+s.over33ms+"   "+s.draws+" draws",
      "CPU "+ms(s.cpuMs)+" ms   Sim "+ms(s.simulationMs)+"   Physics "+ms(s.physicsMs),
      "Scene "+ms(s.sceneMs)+"   HUD "+ms(s.hudMs)+"   GPU query "+ms(s.gpuMs)+" ms",
      "GPU scene "+ms(s.sceneGpuMs)+"   Post "+ms(s.postGpuMs)+"   HUD "+ms(s.hudGpuMs),
      Math.round(s.ticksPerSecond)+" ticks/s    "+s.catchup+" catch-up    "+s.mode,
    ].join("\n");
  }

  report() {
    const frames=[];
    for(let i=Math.max(0,this.total-CAP);i<this.total;i++){
      const k=i%CAP*N;
      frames.push(Array.from(this.trace.subarray(k,k+N),round));
    }
    return {version:2,summary:this.summary(),fields:FIELDS,frames};
  }

  download() {
    if (!this.total) return;
    const a=document.createElement("a");
    const url=URL.createObjectURL(new Blob([JSON.stringify(this.report())],{type:"application/json"}));
    a.href=url;
    a.download="frame-times-"+Date.now()+".json";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
}
