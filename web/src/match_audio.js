// WebAudio adapter for the local sound/looping_sound groups. The game
// generates trigger events, the listener updates continuous tracks by tick.
const clamp01=value=>Math.max(0,Math.min(1,value));

export function mixManifests(base,extra) {
  if(!extra)return base;
  const clips={...base.clips};
  for(const [key,clip] of Object.entries(extra.clips))
    clips[key]={...clip,file:extra.base_url+clip.file};
  const groups={...base.groups,...extra.groups};
  return {clips,groups};
}

export class MatchAudio {
  constructor(engine,pack,defs,meta,mapAudio=null) {
    this.engine=engine;
    this.pack=pack;
    this.defs=defs;
    this.meta=meta;
    this.mapAudio=mapAudio;
    this.loops=new Map();
    this.seats=new Map();
    this.equipByKind=new Map();
    this.equipState=new Map();
    this._detailTimers=new Map();
    this._consumedDeployThisTick=new Set();
    this.serial=0;
    for(const v of Object.values(pack.vehicles||{})) {
      for(const [key,seat] of Object.entries(v.seats||{}))this.seats.set(key,seat);
    }
    for(const [id,rec] of Object.entries(pack.events?.deployed_equipment||{})) {
      if(Number.isInteger(rec?.kind))this.equipByKind.set(rec.kind,{id,...rec});
    }
  }

  stop() {
    for(const v of this.loops.values()) {
      if(v.inSrc){
        if(typeof v.inSrc.disconnect==="function")v.inSrc.disconnect();
        try{v.inSrc.stop();}catch(_){}
      }
      if(typeof v.src.disconnect==="function")v.src.disconnect();
      try{v.src.stop();}catch(_){}
    }
    this.loops.clear();
    this.equipState.clear();
    this._detailTimers.clear();
    this._consumedDeployThisTick.clear();
    this.prev=null;
    this.frame=null;
    this.horn=this.boost=this.spinning=false;
  }

  play(key,pos,eye,yaw,gain) {
    if(key.startsWith("zoom/")){
      const cue=this.pack.events.zoom?.[key];
      if(cue)this.engine.playKey(cue);
      return true;
    }
    if(this._consumedDeployThisTick.delete(key))return true;
    if(key==="gravlift"){
      for(const st of this.equipState.values()){
        if(st.kind===3&&st.spawnSerial===this.serial)st.startedTracks.add("loop");
      }
    }
    if(!key.startsWith("vehicle/"))return false;
    const [,kind,id,index,barrel]=key.split("/");
    const d=this.defs[id];
    if(kind==="fire"){
      const audio=this.pack.weapons[d.seats[index].weapon]?.barrels?.[barrel];
      if(audio?.fire)this.engine.playKey(audio.fire,pos,eye,yaw,gain);
      if(audio?.fire_animation) this.engine.playKey(audio.fire_animation,pos,eye,yaw,gain,
        null,(audio.fire_animation_frame_30hz||0)/30);
    } else if(kind==="death") {
      const det=this.pack.vehicles[d.path]?.detonation;
      for(const cue of [det?.primary,det?.secondary])if(cue)this.engine.playKey(cue,pos,eye,yaw,gain);
    }
    return true;
  }

  loop(id,key,gain=1,speed=0,pos=null,opts=null) {
    if(!key||gain<=0||this.engine.muted)return false;
    const {ctx}=this.engine,groups=this.engine.manifest.groups??this.pack.groups;
    const group=groups[key]??this.pack.groups[key];
    if(!ctx||!group)return false;
    let item=this.loops.get(id);
    const variant=item?.key===key ? item.variant :
      (opts?.attachment && group.variants.length>1 ? this.engine.chooseVariant(key,group) : group.variants[0]);
    const clip=this.engine.manifest.clips[variant.key];
    if(!clip)return false;
    let pan=0;
    if(pos){
      const dOv=opts?.distOverride;
      if(dOv&&(dOv[0]>0||dOv[1]>0)){
        const dx=pos[0]-this.eye[0],dy=pos[1]-this.eye[1],dz=pos[2]-this.eye[2];
        const dist=Math.hypot(dx,dy,dz);
        const minD=dOv[0]>0?dOv[0]:(group.min_distance??0);
        const maxD=dOv[1]>0?dOv[1]:(group.max_distance??24);
        if(dist>=maxD)return false;
        const scale=Math.max(0,Math.min(1,(maxD-dist)/Math.max(0.0001,maxD-minD)));
        const m=Math.max(minD,0.0001);
        gain*=(m/Math.max(minD,Math.max(dist,0.0001)))*scale;
        if(gain<=0.0005)return false;
        if(dist>1e-3)pan=Math.max(-1,Math.min(1,(dx*Math.sin(this.yaw)-dy*Math.cos(this.yaw))/dist));
      }else if(group.distance_model==="h3"&&typeof this.engine._computeSpatial==="function"){
        const sp=this.engine._computeSpatial(group,pos,this.eye,this.yaw);
        if(!sp)return false;
        gain*=sp.distGain;
        pan=sp.pan;
      }else{
        const dx=pos[0]-this.eye[0],dy=pos[1]-this.eye[1];
        const dist=Math.hypot(dx,dy,pos[2]-this.eye[2]);
        const minD=group.max_distance>group.min_distance ? group.min_distance : 1.0;
        const maxD=group.max_distance>group.min_distance ? group.max_distance : 8.0;
        gain*=1-clamp01((dist-minD)/(maxD-minD));
        if(gain<=0)return false;
        if(dist>1e-3)pan=(dx*Math.sin(this.yaw)-dy*Math.cos(this.yaw))/dist;
      }
    }
    const buffer=this.engine.buffers.get(clip.file);
    if(!buffer){
      this.engine._loadFile(clip.file);
      if(opts?.playIn&&opts.inKey){
        const inGrp=groups[opts.inKey]??this.pack.groups[opts.inKey];
        const inClip=inGrp&&this.engine.manifest.clips[inGrp.variants[0].key];
        if(inClip&&!this.engine.buffers.get(inClip.file))this.engine._loadFile(inClip.file);
      }
      return false;
    }
    const now=ctx.currentTime;
    let startedIn=false;
    if(item?.key!==key){
      let inBuf=null;
      if(opts?.playIn&&opts.inKey){
        const inGrp=groups[opts.inKey]??this.pack.groups[opts.inKey];
        const inClip=inGrp&&this.engine.manifest.clips[inGrp.variants[0].key];
        if(inClip){
          inBuf=this.engine.buffers.get(inClip.file)||null;
          if(!inBuf){
            this.engine._loadFile(inClip.file);
            return false;
          }
        }
      }
      if(item)this.retire(item,false);
      const src=ctx.createBufferSource(),volume=ctx.createGain();
      src.buffer=buffer;
      src.loop=true;
      src.loopStart=clip.loop_start_sec??0;
      src.loopEnd=clip.loop_end_sec??buffer.duration;
      if(!group.scale_pitch&&group.random_pitch_bounds&&(group.random_pitch_bounds[0]!==0||group.random_pitch_bounds[1]!==0)){
        const [lo,hi]=group.random_pitch_bounds;
        const cents=lo+Math.random()*(hi-lo);
        src.playbackRate.value=2**(cents/1200);
      }
      const panner=ctx.createStereoPanner?.();
      if(panner)panner.pan.value=pan;
      volume.gain.value=0;
      let inSrc=null;
      let loopStartTime=now;
      if(inBuf){
        inSrc=ctx.createBufferSource();
        inSrc.buffer=inBuf;
        inSrc.loop=false;
        inSrc.connect(volume);
        loopStartTime=now+inBuf.duration;
        startedIn=true;
      }else if(opts?.playIn&&opts.startDelaySec>0){
        loopStartTime=now+opts.startDelaySec;
      }
      src.connect(volume);
      if(panner)volume.connect(panner).connect(this.engine.master);
      else volume.connect(this.engine.master);
      if(inSrc)inSrc.start(now);
      src.start(loopStartTime);
      item={
        src,inSrc,loopStartTime,volume,panner,key,variant,
        attachment:!!opts?.attachment,sourceId:opts?.sourceId,
        fade:opts?.fadeOutSec ?? group.fade_out_sec ?? 0,
        outKey:opts?.outKey||null,
        equipInst:opts?.equipInst||null,
        lastPos:pos?[pos[0],pos[1],pos[2]]:null,
      };
      this.loops.set(id,item);
      if(opts?.attachment){
        this.engine.lastVariant.set(key,variant.key);
        // looping_sound_manager.cpp:1668-1731. When bit 0 is set the
        // intro is a separate impulse alongside the fading loop.
        if(opts.impulse)this.engine.playKey(opts.impulse,pos,this.eye,this.yaw,1,null,0,opts.sourceId);
      }
    }
    item.serial=this.serial;
    if(pos)item.lastPos=[pos[0],pos[1],pos[2]];
    const volume=gain*(group.gain??1)*(variant.gain??1);
    if(item.volumeTarget!==volume){
      const fade=item.volumeTarget===undefined?(opts?.fadeInSec ?? group.fade_in_sec):1/30;
      item.volume.gain.setTargetAtTime(volume,now,Math.max(.001,(fade||0)/3));
      item.volumeTarget=volume;
    }
    if(item.panner)item.panner.pan.setTargetAtTime(pan,now,1/30);
    if(group.scale_pitch){
      const [lo,hi]=group.scale_pitch;
      let cents=lo+(hi-lo)*speed;
      if(group.bend_bounds){
        const [min,max]=group.bend_bounds;
        if(min<max)cents=Math.max(min,Math.min(max,cents));
      }
      item.src.playbackRate.setTargetAtTime(2**((cents-(group.natural_pitch||0))/1200),now,1/30);
    }
    return startedIn?"in":true;
  }

  retire(item,playOut=false) {
    const now=this.engine.ctx.currentTime;
    item.volume.gain.cancelScheduledValues(now);
    item.volume.gain.setTargetAtTime(0,now,Math.max(.001,item.fade/4));
    const stopAt=now+item.fade;
    if(item.inSrc){
      try{item.inSrc.stop(stopAt);}catch(_){}
    }
    if(item.loopStartTime>stopAt){
      if(typeof item.src.disconnect==="function")item.src.disconnect();
      try{item.src.stop();}catch(_){}
    }else{
      try{item.src.stop(stopAt);}catch(_){}
    }
    if(playOut&&item.outKey&&(item.attachment||item.lastPos)&&!this.engine.muted){
      this.engine.playKey(item.outKey,item.lastPos,this.eye,this.yaw,1.0,null,0,item.sourceId);
    }
  }

  _listenerTracks(hud) {
    for(const [bit,key] of [[1,"shield_recharge"],[4,"shield_low"],[8,"shield_depleted"]]){
      if(hud.shield_sounds&bit)this.loop("hud:"+key,key);
    }
    for(const voice of hud.weapon_sounds||[]){
      const t=this.engine.tracks?.[voice.key];
      if(!t)continue;
      const impulse=t.flags&1;
      this.loop("weapon:"+voice.key+":"+voice.id,t.loop,1,voice.scale,voice.pos,{
        attachment:true, sourceId:voice.id, playIn:!impulse, inKey:t.in,
        impulse:impulse?t.in:null, outKey:t.out,
      });
    }
  }

  _stepDetails(prefix, details, anchorPos, nowSec) {
    if (!details?.length) return;
    for (let i = 0; i < details.length; i++) {
      const d = details[i];
      const tid = `${prefix}:${i}`;
      let nextAt = this._detailTimers.get(tid);
      const lo = Math.max(1.0, d.period?.[0] ?? 4.0);
      const hi = Math.max(lo, d.period?.[1] ?? lo + 6.0);
      if (nextAt === undefined) {
        this._detailTimers.set(tid, nowSec + Math.random() * hi);
        continue;
      }
      if (nowSec >= nextAt) {
        this._detailTimers.set(tid, nowSec + lo + Math.random() * (hi - lo));
        let pos = anchorPos;
        if (!pos && this.eye) {
          const az = Math.random() * Math.PI * 2;
          const r = 10.0;
          pos = [this.eye[0] + Math.cos(az) * r, this.eye[1] + Math.sin(az) * r, this.eye[2] + 1.5];
        }
        const soundKey = d.sound || d.key;
        if (soundKey) this.engine.playKey(soundKey, pos, this.eye, this.yaw, d.gain ?? 0.65);
      }
    }
  }

  _updateMapAmbience() {
    const ma = this.mapAudio;
    if (!ma || !this.eye || !this.engine.ctx) return;
    const [ex, ey, ez] = this.eye;
    const nowSec = this.engine.ctx.currentTime;

    // 1. Acoustic zone selection via BSP cluster AABBs [x0, x1, y0, y1, z0, z1] (smallest-volume first).
    let acIdx = -1;
    for (const c of ma.clusters || []) {
      const b = c.bounds;
      if (ex >= b[0] && ex <= b[1] && ey >= b[2] && ey <= b[3] && ez >= b[4] && ez <= b[5]) {
        acIdx = c.acoustics;
        break;
      }
    }
    if (acIdx < 0 && ma.acoustics?.length) acIdx = 0;
    const ac = acIdx >= 0 ? ma.acoustics?.[acIdx] : null;
    if (ac?.ambience) {
      const fade = Math.max(0.4, ac.interpolation_time || 0.5);
      for (let ti = 0; ti < (ac.ambience.tracks || []).length; ti++) {
        const tr = ac.ambience.tracks[ti];
        const loopKey = typeof tr === "string" ? tr : tr.loop;
        if (loopKey) this.loop(`amb:${acIdx}:${ti}`, loopKey, 1.0, 0, null, { fadeInSec: fade, fadeOutSec: fade });
      }
      this._stepDetails(`amb:${acIdx}`, ac.ambience.details, null, nowSec);
    }

    // 2. Positional 3D sound_scenery emitters (distance-culled).
    const groups = this.engine.manifest?.groups;
    for (let ei = 0; ei < (ma.emitters || []).length; ei++) {
      const em = ma.emitters[ei];
      const p = em.pos;
      const dx = p[0] - ex, dy = p[1] - ey, dz = p[2] - ez;
      const d2 = dx * dx + dy * dy + dz * dz;
      const ovMax = em.dist_override?.[1] > 0 ? em.dist_override[1] : 0;
      let anyInRange = false;
      for (let ti = 0; ti < (em.tracks || []).length; ti++) {
        const tr = em.tracks[ti];
        const loopKey = typeof tr === "string" ? tr : tr.loop;
        if (!loopKey) continue;
        const grp = groups?.[loopKey];
        const maxD = ovMax || grp?.max_distance || 24;
        if (d2 >= maxD * maxD) continue;
        anyInRange = true;
        this.loop(`ssce:${ei}:${ti}`, loopKey, 1.0, 0, p, { distOverride: em.dist_override });
      }
      if (anyInRange && em.details?.length) {
        this._stepDetails(`ssce:${ei}`, em.details, p, nowSec);
      }
    }
  }

  _updateEquipment(header,f) {
    const activeInsts=new Set();
    if(header&&f&&header[9]>0&&header[10]+header[9]*10<=f.length){
      const count=header[9],base=header[10];
      for(let i=0;i<count;i++){
        const o=base+i*10;
        const kind=Math.round(f[o+4]);
        const spec=this.equipByKind.get(kind);
        if(!spec)continue;
        const pos=[f[o],f[o+1],f[o+2]];
        const rem=f[o+6];
        const active=f[o+8]>0.5;
        const handle=f[o+9];
        const instKey=Number.isFinite(handle)&&handle>0?`eq:${handle}`:`eq:row:${i}:${kind}`;
        activeInsts.add(instKey);
        let st=this.equipState.get(instKey);
        if(!st){
          st={kind,firstRem:rem,prevRem:rem,pos,spawnSerial:this.serial,startedTracks:new Set(),firedCues:new Set(),wasActive:false};
          this.equipState.set(instKey,st);
        }else{
          st.pos=pos;
        }
        if(spec.active_cue&&active&&!st.wasActive&&!st.firedCues.has(spec.active_cue)){
          st.firedCues.add(spec.active_cue);
          this.engine.playKey(spec.active_cue,pos,this.eye,this.yaw,1.0);
        }
        st.wasActive=active;
        if(spec.delayed_cues){
          const age=spec.duration_sec>0?Math.max(0,spec.duration_sec-rem):Math.max(0,st.firstRem-rem);
          for(const dc of spec.delayed_cues){
            if(st.firedCues.has(dc.cue))continue;
            const eligible=spec.duration_sec>0?st.firstRem>spec.duration_sec-dc.delay_sec:true;
            if(eligible&&age>=dc.delay_sec){
              st.firedCues.add(dc.cue);
              this.engine.playKey(dc.cue,pos,this.eye,this.yaw,1.0);
            }
          }
        }
        st.prevRem=rem;
        for(const tr of spec.tracks||[]){
          if(tr.attach==="active"&&!active)continue;
          const loopId=`${instKey}:${tr.id}`;
          const playIn=!st.startedTracks.has(tr.id);
          const res=this.loop(loopId,tr.loop,1,0,pos,{
            inKey:tr.in||null,
            outKey:tr.out||null,
            startDelaySec:tr.start_delay_sec||0,
            playIn,
            equipInst:instKey,
          });
          if(res){
            st.startedTracks.add(tr.id);
            if(res==="in"&&spec.deploy_shared_with_in&&spec.deploy){
              this._consumedDeployThisTick.add(spec.deploy);
            }
          }
        }
      }
    }
    for(const instKey of Array.from(this.equipState.keys())){
      if(!activeInsts.has(instKey))this.equipState.delete(instKey);
    }
    return activeInsts;
  }

  update(hud,eye,yaw,header,f) {
    this._consumedDeployThisTick.clear();
    if(this.engine.muted){
      if(this.loops.size||this.equipState.size)this.stop();
      return;
    }
    this.eye=eye;
    this.yaw=yaw;
    this.frame=header&&f?{header,f}:null;
    this.serial++;
    const p=this.prev,v=hud.vehicle,prior=p?.vehicle;
    const changed=prior?.handle!==v?.handle||prior?.seat!==v?.seat;
    const audio=ride=>ride&&this.pack.vehicles[this.defs[ride.class].path];
    const cue=key=>{if(key)this.engine.playKey(key);};
    // Rider sounds come from animation events in WASM. Seat changes here
    // only drive the vehicle assembly, canopy and engine.
    if(changed){
      if(prior){
        const old=audio(prior),s=old?.seats?.[prior.label]||this.seats.get(prior.label);
        cue(s?.canopy_open||s?.hatch_open);
        if(prior.driver)cue(old?.engine?.out);
      }
      if(v){
        const now=audio(v),s=now?.seats?.[v.label]||this.seats.get(v.label);
        cue(s?.canopy_close||s?.hatch_close);
        if(v.driver)cue(now?.engine?.in);
      }
      this.horn=this.boost=this.spinning=false;
    }
    if(v){
      const d=this.defs[v.class],vehicle=audio(v),e=vehicle?.engine||{};
      const seat=d.seats[v.seat],weapon=this.pack.weapons[seat.weapon];
      const horn=!!(vehicle?.horn&&v.driver&&v.trigger);
      if(horn&&!this.horn)cue(vehicle.horn.in);
      if(horn)this.loop("horn",vehicle.horn.loop);
      this.horn=horn;
      if(v.driver) {
        const speed=clamp01(d.engine[1]>0?v.rpm/d.engine[1]:v.speed/(d.params["maximum forward speed"]||d.params["maximum forward acceleration"]||1));
        this.loop("idle",e.loop_idle,e.loop_high?1-speed:1,speed);
        this.loop("motor",e.loop_high,speed,speed);
        this.loop("treads",e.treads_loop,speed,speed);
        if(!changed&&prior.gear!==v.gear)cue(e.gear_shift);
        if(v.boosting&&!this.boost)cue(e.boost_in);
        if(v.boosting)this.loop("boost",e.boost_loop);
        this.boost=v.boosting;
      }
      if(weapon?.spin){
        if(v.trigger)this.loop("spin",weapon.spin.loop);
        else if(this.spinning)cue(weapon.spin.out);
        this.spinning=v.trigger;
      }
    }
    const player=hud.player;
    this._listenerTracks(hud);
    if(!v&&player?.weapon_id&&(p?.player?.weapon_id!==player.weapon_id||prior)){
      if(player.weapon_id==="battle_rifle")cue("br_ready");
      else if(player.weapon_id==="spartan_laser")cue("spartan_laser_ready");
      else if(player.weapon_id==="energy_blade")cue("sword_equip");
      else {
        const ready=this.engine.core?.fp_ready?.[player.weapon_id];
        if(ready)cue(ready);
      }
    }
    if(player?.camo_active)this.loop("camo","invisibility_loop");
    this._updateMapAmbience();
    const activeEquip=this._updateEquipment(header,f);
    for(const [i,c] of (this.meta.crates||[]).entries()){
      if(i>=header[16]||f[header[17]+2*i]<=0)continue;
      const data=this.pack.events.guardian_explosives[c.id];
      if(data)this.loop("crate"+i,data.ambient_loop,1,0,c.damage.center);
    }
    for(const [i,l] of (this.meta.lifts||[]).entries()){
      const key=this.mapAudio?.lifts?.[l.id]?.idle||this.pack.events.guardian_lifts?.[l.id];
      if(key)this.loop("lift"+i,key,1,0,l.position);
    }
    for(const [id,item] of this.loops)if(item.serial!==this.serial){
      this.retire(item,item.attachment||!!(item.equipInst&&!activeEquip.has(item.equipInst)));
      this.loops.delete(id);
    }
    this.prev=hud;
  }
}
