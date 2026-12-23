// Render-model marker transforms and rigid animation bindings. The collision
// pose remains in the host. Bind-space vertex positions use node deltas.
import {createMat4,identity,fromPosYawPitchRoll,mul} from "./mat4.js";
import {mat4FromPosQuat} from "./anim.js";
import {blendScreenFrames} from "./blend_screen.js";
import {UNIT_STRIDE,VEHICLE_STRIDE} from "./packs.js";
import {buildSeatModelMatrix} from "./seats.js";

function inverse(m) {
  const out=createMat4();
  for(let i=0;i<3;i++){
    for(let j=0;j<3;j++) out[4*j+i]=m[4*i+j];
    out[12+i]=-m[4*i]*m[12]-m[4*i+1]*m[13]-m[4*i+2]*m[14];
  }
  return out;
}

function marker(entry,name,index=0) {
  if(!name) return {node:-1,mat:createMat4()};
  const m=entry.markers[name][index];
  const mat=createMat4();
  mat4FromPosQuat(mat,0,...m.translation,...m.rotation);
  if(m.node>=0) mul(mat,entry.bind_transforms.slice(m.node*16,m.node*16+16),mat);
  return {node:m.node,mat};
}

const REAL_EPSILON=1e-4;
const clamp=(v,a,b)=>v<a?a:v>b?b:v;

// Supplemental per-vehicle float channels exposed beside the 48-stride H3RF row
// via VehicleRigs.setChannels(handle, Float32Array) before update().
export const VEHICLE_CHANNEL_STRIDE=9;
export const VEHICLE_CHANNEL=Object.freeze({
  LIFT_LEFT_YAW:0,      // vtol.left_angles2[0] (lift_i)
  LIFT_LEFT_PITCH:1,    // vtol.left_angles2[1] (lift_j)
  LIFT_RIGHT_YAW:2,     // vtol.right_angles2[0] (lower_i)
  LIFT_RIGHT_PITCH:3,   // vtol.right_angles2[1] (lower_j)
  GEAR_POSITION:4,      // vtol.lift / scout.gear_position in [0, 1)
  SEAT_POWER:5,         // driver_seat_power in [0, 1]
  ACCEL_FRONT_BACK:6,   // unit.seat_acceleration.i in [-1, 1]
  ACCEL_LEFT_RIGHT:7,   // unit.seat_acceleration.j in [-1, 1]
  ACCEL_UP_DOWN:8,      // unit.seat_acceleration.k in [-1, 1]
});

function sampleQuat(out,keys,frame,last,snap) {
  let a=Math.floor(frame),t=frame-a;
  if(a<0){a=0;t=0;}else if(a>=last){a=last;t=0;}
  if(snap){
    if(t>1-REAL_EPSILON){a=Math.min(a+1,last);t=0;}
    else if(t<REAL_EPSILON)t=0;
  }
  const b=t>0?Math.min(a+1,last):a;
  const i=a*4,j=b*4;
  const dot=keys[i]*keys[j]+keys[i+1]*keys[j+1]+keys[i+2]*keys[j+2]+keys[i+3]*keys[j+3];
  const u=1-t,v=dot<0?-t:t;
  const x=u*keys[i]+v*keys[j],y=u*keys[i+1]+v*keys[j+1];
  const z=u*keys[i+2]+v*keys[j+2],w=u*keys[i+3]+v*keys[j+3];
  const r=1/(Math.hypot(x,y,z,w)||1);
  out[0]=x*r;out[1]=y*r;out[2]=z*r;out[3]=w*r;
}

function sampleVec3(out,keys,frame,last,snap) {
  let a=Math.floor(frame),t=frame-a;
  if(a<0){a=0;t=0;}else if(a>=last){a=last;t=0;}
  if(snap){
    if(t>1-REAL_EPSILON){a=Math.min(a+1,last);t=0;}
    else if(t<REAL_EPSILON)t=0;
  }
  const b=t>0?Math.min(a+1,last):a;
  const i=a*3,j=b*3,u=1-t;
  out[0]=keys[i]*u+keys[j]*t;
  out[1]=keys[i+1]*u+keys[j+1]*t;
  out[2]=keys[i+2]*u+keys[j+2]*t;
}

function sampleScalar(keys,frame,last,snap) {
  let a=Math.floor(frame),t=frame-a;
  if(a<0){a=0;t=0;}else if(a>=last){a=last;t=0;}
  if(snap){
    if(t>1-REAL_EPSILON){a=Math.min(a+1,last);t=0;}
    else if(t<REAL_EPSILON)t=0;
  }
  const b=t>0?Math.min(a+1,last):a;
  return keys[a]*(1-t)+keys[b]*t;
}

// units/vehicles.cpp::vehicle_process_animation_channels and
// animation_compute_orientations.cpp::compute_node_orientations_from_blend_screen.
// Vehicle impulses are sparse additive clips. Translation is in the parent basis
// and rotation is postmultiplied in the animated node's local frame. Static bind
// keys are base-pose only. 2D blend screens interpolate yaw inside each row and
// blend the two rows by pitch fraction before applying to the node.
function overlay(part,clip,value,pitch=0) {
  if(!clip||!clip.frames)return;
  if(!Number.isFinite(value))value=0;
  if(!Number.isFinite(pitch))pitch=0;
  const last=clip.frames-1;
  let f0,f1=0,blend=0;
  if(clip.screen){
    const bs=blendScreenFrames(clip.screen,value,pitch);
    if(bs.frac<REAL_EPSILON){
      f0=bs.frame0;
    }else if(1-bs.frac<REAL_EPSILON){
      f0=bs.frame1;
    }else{
      f0=bs.frame0;f1=bs.frame1;blend=bs.frac;
    }
  }else{
    f0=last*clamp(value,0,1);
  }
  const snap=blend===0;
  for(const [index,kind,keys] of clip.tracks){
    const bone=part.nodes[index],m=bone.motion;
    if(!bone.animated){
      m.set(bone.bind);
      bone.animated=true;
    }
    if(kind==="q"){
      sampleQuat(part.q0,keys,f0,last,snap);
      let x=part.q0[0],y=part.q0[1],z=part.q0[2],w=part.q0[3];
      if(blend>0){
        sampleQuat(part.q1,keys,f1,last,false);
        const dot=x*part.q1[0]+y*part.q1[1]+z*part.q1[2]+w*part.q1[3];
        const u=1-blend,v=dot<0?-blend:blend;
        x=u*x+v*part.q1[0];y=u*y+v*part.q1[1];
        z=u*z+v*part.q1[2];w=u*w+v*part.q1[3];
        const r=1/(Math.hypot(x,y,z,w)||1);
        x*=r;y*=r;z*=r;w*=r;
      }
      mat4FromPosQuat(part.tmp,0,0,0,0,x,y,z,w);
      mul(m,m,part.tmp);
    }else if(kind==="p"){
      sampleVec3(part.v0,keys,f0,last,snap);
      let x=part.v0[0],y=part.v0[1],z=part.v0[2];
      if(blend>0){
        sampleVec3(part.v1,keys,f1,last,false);
        const u=1-blend;
        x=u*x+blend*part.v1[0];
        y=u*y+blend*part.v1[1];
        z=u*z+blend*part.v1[2];
      }
      const p=part.nodes[bone.parent]?.bind;
      if(p){
        for(let k=0;k<3;k++)m[12+k]+=p[k]*x+p[4+k]*y+p[8+k]*z;
      }else{m[12]+=x;m[13]+=y;m[14]+=z;}
    }else if(kind==="s"){
      let scale=sampleScalar(keys,f0,last,snap);
      if(blend>0)scale=(1-blend)*scale+blend*sampleScalar(keys,f1,last,false);
      for(let k=0;k<12;k++)m[k]*=scale;
    }
  }
}

function channelVal(ch,slot,fallback=0) {
  return ch&&Number.isFinite(ch[slot])?ch[slot]:fallback;
}

function applyChannel(part,clips,entry,def,f,o,ch) {
  const clip=clips[entry.clip];
  if(!clip)return;
  switch(entry.source){
    case "gear_position":
      overlay(part,clip,channelVal(ch,VEHICLE_CHANNEL.GEAR_POSITION,def.kind==="vtol"?f[o+47]:0));
      break;
    case "driver_seat_power":
      overlay(part,clip,channelVal(ch,VEHICLE_CHANNEL.SEAT_POWER,0));
      break;
    case "ground_speed":
      overlay(part,clip,f[o+24]);
      break;
    case "ground_speed_rear":
      overlay(part,clip,f[o+25]);
      break;
    case "steering":
      overlay(part,clip,f[o+19]);
      break;
    case "left_lift":
      // units/vehicle_type_vtol.cpp::process_animation_channels passes (-lift_i, -lift_j).
      overlay(part,clip,-channelVal(ch,VEHICLE_CHANNEL.LIFT_LEFT_YAW,0),-channelVal(ch,VEHICLE_CHANNEL.LIFT_LEFT_PITCH,0));
      break;
    case "right_lift":
      // units/vehicle_type_vtol.cpp::process_animation_channels passes (-lower_i, -lower_j).
      overlay(part,clip,-channelVal(ch,VEHICLE_CHANNEL.LIFT_RIGHT_YAW,0),-channelVal(ch,VEHICLE_CHANNEL.LIFT_RIGHT_PITCH,0));
      break;
    case "acc_front_back":
    case "acc_left_right":
    case "acc_up_down":{
      // units/vehicles.cpp::vehicle_process_animation_channels: ratio = PIN(accel * 0.5 + 0.5, 0, 1).
      const axis=entry.axis??(entry.source==="acc_front_back"?0:entry.source==="acc_left_right"?1:2);
      const val=channelVal(ch,VEHICLE_CHANNEL.ACCEL_FRONT_BACK+axis,0);
      overlay(part,clip,clamp(val*0.5+0.5,0,1));
      break;
    }
  }
}

// Exact evaluation order from objects/objects.cpp::internal_object_compute_animated_node_orientations
// and units/vehicles.cpp::vehicle_process_animation_channels:
// 1. object function overlays (object_apply_function_overlay_node_orientations)
// 2. vehicle-type animation channels (vehicle_process_type_animation_channels)
// 3. vehicle suspension channels (vehicles_process_suspension_channels)
// 4. seat acceleration overlays (screen_ids[0..2])
function drivePose(part,def,f,o,ch){
  const clips=def.motion;
  if(!clips)return;
  const channels=def.channels;
  if(channels){
    for(const entry of channels) if(entry.phase==="object_overlay"&&(entry.mode??0)===0) applyChannel(part,clips,entry,def,f,o,ch);
    for(const entry of channels) if(entry.phase==="vehicle_type") applyChannel(part,clips,entry,def,f,o,ch);
    for(let i=0;i<def.suspension.length;i++) overlay(part,clips[i],f[o+26+i]);
    for(const entry of channels) if(entry.phase==="accel_overlay") applyChannel(part,clips,entry,def,f,o,ch);
    return;
  }
  // Fallback when running against packs generated prior to vehicle_channels.extract.
  if(def.kind==="vtol"){
    if(clips.rotate_fans) overlay(part,clips.rotate_fans,channelVal(ch,VEHICLE_CHANNEL.GEAR_POSITION,f[o+47]));
    overlay(part,clips.l_lift_aim,-channelVal(ch,VEHICLE_CHANNEL.LIFT_LEFT_YAW,0),-channelVal(ch,VEHICLE_CHANNEL.LIFT_LEFT_PITCH,0));
    overlay(part,clips.r_lift_aim,-channelVal(ch,VEHICLE_CHANNEL.LIFT_RIGHT_YAW,0),-channelVal(ch,VEHICLE_CHANNEL.LIFT_RIGHT_PITCH,0));
  }else if(def.kind==="alien_scout"){
    if(clips.rotate_gears) overlay(part,clips.rotate_gears,channelVal(ch,VEHICLE_CHANNEL.GEAR_POSITION,0));
  }else if(def.kind==="turret"){
    if(clips.floating) overlay(part,clips.floating,channelVal(ch,VEHICLE_CHANNEL.SEAT_POWER,0));
  }
  if(def.kind==="human_jeep" || def.kind==="chopper"){
    overlay(part,clips.ground_speed,f[o+24]);
    overlay(part,clips.ground_speed_rear,f[o+25]);
  }
  if(def.kind!=="vtol") overlay(part,clips.steering,f[o+19]);
  for(let i=0;i<def.suspension.length;i++)overlay(part,clips[i],f[o+26+i]);
  if(clips.acc_front_back) overlay(part,clips.acc_front_back,clamp(channelVal(ch,VEHICLE_CHANNEL.ACCEL_FRONT_BACK,0)*0.5+0.5,0,1));
  if(clips.acc_left_right) overlay(part,clips.acc_left_right,clamp(channelVal(ch,VEHICLE_CHANNEL.ACCEL_LEFT_RIGHT,0)*0.5+0.5,0,1));
  if(clips.acc_up_down) overlay(part,clips.acc_up_down,clamp(channelVal(ch,VEHICLE_CHANNEL.ACCEL_UP_DOWN,0)*0.5+0.5,0,1));
}

// models.cpp::model_select_initial_permutation and render_models.cpp.
// A hitch is the parent marker times the inverse of the child's marker.
// In particular, neither the Prowler nor the AA mount attaches at zero.
class RigPart {
  constructor(library,entry,key,component,offset,parent=null,mount=null) {
    const variant=entry.variants[key] || entry.variants[entry.default_variant];
    this.entry=entry;
    this.mesh=offset+variant.mesh;
    this.component=component;
    this.parent=parent;
    this.mat=createMat4();
    this.tmp=createMat4();
    this.q0=new Float32Array(4);
    this.q1=new Float32Array(4);
    this.v0=new Float32Array(3);
    this.v1=new Float32Array(3);
    this.color=entry.change_colors[0]?.permutations.find(c=>c.variant===key)?.lower;
    if(parent){
      const a=marker(parent.entry,mount.parent_marker);
      this.node=a.node;
      this.bind=mul(createMat4(),a.mat,inverse(marker(entry,mount.child_marker).mat));
    }
    this.bones=new Float32Array(entry.nodes.length*16);
    this.nodes=entry.nodes.map((n,i)=>({
      ...n,delta:this.bones.subarray(16*i,16*i+16),
      bind:entry.bind_transforms.slice(16*i,16*i+16),
      inverse:entry.inverse_bind.slice(16*i,16*i+16),
      motion:createMat4(),animated:false,
    }));
    this.aim=null;
    this.triggers=["primary_trigger","secondary_trigger"].map(name=>
      (entry.markers[name]??[]).map((_,i)=>marker(entry,name,i)));
    this.children=[];
    for(const [i,m] of variant.attachments.entries()){
      if(!m.child_vehicle) continue;
      const child=library.models[m.child_vehicle];
      this.children.push(new RigPart(library,child,m.child_variant,i+1,offset,this,m));
    }
  }

  update(def,root,f,o,ch) {
    const parent=this.parent,mat=this.mat;
    if(parent){
      const delta=parent.nodes[this.node]?.delta;
      if(delta) mul(mat,parent.mat,delta); else mat.set(parent.mat);
      mul(mat,mat,this.bind);
    } else mat.set(root);

    const seat=def.seats.find(s=>s.component===this.component&&s.mount);
    const active=this.aim || (f[o+18]===this.component && f[o+20]);
    if(!parent)drivePose(this,def,f,o,ch);
    // unit_animation.cpp::unit_animation_rotate_components. The authored
    // graph rotates the actual joint chain, including gunner camera markers.
    if(active && seat?.mount.clip){
      const y0=this.aim?.yaw??f[o+16],p0=this.aim?.pitch??f[o+17];
      const cp=Math.cos(p0),x=cp*Math.cos(y0),y=cp*Math.sin(y0),z=Math.sin(p0);
      const lx=mat[0]*x+mat[1]*y+mat[2]*z,ly=mat[4]*x+mat[5]*y+mat[6]*z,lz=mat[8]*x+mat[9]*y+mat[10]*z;
      overlay(this,seat.mount.clip,Math.atan2(ly,lx),Math.atan2(lz,Math.hypot(lx,ly)));
    }
    for(const n of this.nodes) {
      const out=n.delta;
      if(n.parent<0) identity(out); else out.set(this.nodes[n.parent].delta);
      if(n.animated){
        mul(out,out,n.motion);
        mul(out,out,n.inverse);
        n.animated=false;
      }
    }
    for(const c of this.children) c.update(def,root,f,o,ch);
  }

  draw(drawModel,pass,flare,alpha) {
    drawModel(this.mesh,this.mat,{bones:this.bones,armor:this.color,tintStrength:this.color?1:0,
      pass,flare,alpha});
    for(const c of this.children)c.draw(drawModel,pass,flare,alpha);
  }
}

export class VehicleRigs {
  constructor(library,definitions,offset) {
    this.library=library;
    this.definitions=definitions;
    this.offset=offset;
    this.active=new Map();
    this.channels=new Map();
    this.serial=0;
  }
  setChannels(handle,values) {
    if(!values){this.channels.delete(handle);return;}
    let buf=this.channels.get(handle);
    if(!buf){
      buf=new Float32Array(VEHICLE_CHANNEL_STRIDE);
      this.channels.set(handle,buf);
    }
    const n=Math.min(buf.length,values.length);
    for(let i=0;i<n;i++) buf[i]=values[i];
    for(let i=n;i<buf.length;i++) buf[i]=NaN;
  }
  update(header,f,physics) {
    const serial=++this.serial;
    for(let i=0;i<header[18];i++) {
      const o=header[19]+VEHICLE_STRIDE*i;
      const id=f[o+13],index=f[o+12],d=this.definitions[index];
      if(i<header[20]){
        const first=header[21]+VEHICLE_CHANNEL_STRIDE*i;
        this.setChannels(id,f.subarray(first,first+VEHICLE_CHANNEL_STRIDE));
      }
      let rig=this.active.get(id);
      if(!rig||rig.def!==d){
        const e=this.library.models[d.path];
        rig=new RigPart(this.library,e,e.default_variant,0,this.offset);
        rig.def=d;
        this.active.set(id,rig);
      }
      const body=physics?.get(id);
      const m=body?.mat??fromPosYawPitchRoll(rig.mat,f[o],f[o+1],f[o+2],f[o+3],f[o+4],f[o+5]);
      rig.serial=serial;
      rig.shot=f[o+22];
      if(rig.tick!==header[14]){
        const elapsed=(header[14]-rig.tick)/30;
        const next=[f[o+6],f[o+7],f[o+8]];
        rig.accel=elapsed>0 ? next.map((v,i)=>(v-rig.velocity[i])/elapsed) : [0,0,0];
        rig.velocity=next;
        rig.tick=header[14];
      }
      // H3RF has one compact aim pair on each vehicle, plus the
      // interpolated view of *each* rider in the unit rows. A Scorpion's
      // cannon and machine gun can point in different directions.
      rig.aim=null;
      for(const child of rig.children)child.aim=null;
      if(f[o+20]) for(let ui=0;ui<header[3];ui++){
        const p=header[4]+ui*UNIT_STRIDE;
        if(f[p+9]!==-id || !f[p+8])continue;
        const seat=d.seats[-1-f[p+10]];
        if(!seat?.mount)continue;
        const part=seat.component?rig.children.find(c=>c.component===seat.component):rig;
        if(!part)continue;
        const own=f[o+18]===seat.component;
        part.aim={ui,yaw:own?f[o+16]:f[p+3],pitch:own?f[o+17]:f[p+4]};
      }
      rig.update(d,m,f,o,this.channels.get(id));
    }
    for(const [k,r] of this.active) if(r.serial!==serial){
      this.active.delete(k);
      this.channels.delete(k);
    }
  }
  // Same slot layout as vehicles.rs. A flash follows the animated tip
  // for its whole lifetime and a new tracer starts there on its first tick.
  writeMuzzles(out) {
    for(const rig of this.active.values()){
      for(const part of [rig,...rig.children]){
        if(!part.aim)continue;
        for(const [alt,markers] of part.triggers.entries()){
          for(const [i,m] of markers.entries()){
            const delta=part.nodes[m.node]?.delta,world=part.tmp;
            if(delta)mul(world,part.mat,delta);else world.set(part.mat);
            mul(world,world,m.mat);
            out[64+part.aim.ui*16+alt*8+i]=[world[12],world[13],world[14]];
          }
        }
      }
    }
  }
  // aim_assist_get_target_position uses the first marker's world transform.
  // Use the same interpolated chassis, child attachment and node as draw().
  targetPosition({handle,marker:index}) {
    const rig=this.active.get(handle);
    const target=rig?.def.targets?.[index];
    if(!target)return null;
    const part=target.component?rig.children.find(c=>c.component===target.component):rig;
    if(!part)return null;
    const cache=rig.targetMarkers??=[];
    const local=cache[index]??=marker(part.entry,target.name);
    const delta=part.nodes[local.node]?.delta;
    const world=part.tmp;
    if(delta)mul(world,part.mat,delta);else world.set(part.mat);
    mul(world,world,local.mat);
    return [world[12],world[13],world[14]];
  }
  transit(evaluator,old,handle,seatIndex,f,o,weaponName,p) {
    const rig=this.active.get(handle);
    if(!rig||!evaluator)return null;
    const key={vehicleId:rig.def.id,seatIndex,boardingSeatIndex:f[p+1]<0?null:f[p+1]};
    const seat=evaluator.getSeatDefinition(key);
    const action=evaluator.actionNames.get(f[p+2]);
    if(!seat||!action)return null;
    const base=seat.component ? rig.children.find(c=>c.component===seat.component) : rig;
    if(!base)return null;
    const node=base.nodes[seat.node];
    const m=base.mat;
    let seatMat=null;
    if(node) {
      mul(base.tmp,m,node.delta);
      mul(base.tmp,base.tmp,node.bind);
      seatMat=this._seatTmp??=new Float32Array(16);
      buildSeatModelMatrix(seatMat,base.tmp,seat.node_local_pos,seat.node_local_quat);
    }
    const relative=f[o+3]-Math.atan2(m[1],m[0]);
    const passenger=key.boardingSeatIndex==null&&!seat.gunner&&!seat.driver;
    const pose=evaluator.evaluate(key,{
      action,timeSec:f[p+3]/30,vehicleMat4:rig.mat,seatMat4:seatMat,
      weaponClass:f[o+24],weaponName:passenger?weaponName:null,
      lookYaw:Math.atan2(Math.sin(relative),Math.cos(relative)),
      lookPitch:f[o+4]-Math.atan2(m[2],Math.hypot(m[0],m[1])),
    },old?.rootWorldMat?old:null);
    if(!pose)return null;
    pose.passenger=passenger;
    return pose;
  }
  occupant(evaluator,old,handle,seatIndex,timeSec,f,o,weaponName) {
    const rig=this.active.get(handle);
    if(!rig||!evaluator)return null;
    const key={vehicleId:rig.def.id,seatIndex};
    const seat=evaluator.getSeatDefinition(key);
    if(!seat?.player_valid)return null;
    const base=seat.component ? rig.children.find(c=>c.component===seat.component) : rig;
    if(!base)return null;
    const passenger=!seat.gunner&&!seat.driver;
    const fire=passenger?f[o+25]:rig.shot;
    const previous=old?.seat===seat?old:null;
    const started=previous && fire!==previous.fire ? timeSec : previous?.started;
    const m=base.mat;
    const relative=f[o+3]-Math.atan2(m[1],m[0]);
    const yaw=Math.atan2(Math.sin(relative),Math.cos(relative));
    const pitch=f[o+4]-Math.atan2(m[2],Math.hypot(m[0],m[1]));
    const accel=seat.accel_range.map((v,i)=>{
      const j=4*i,a=rig.accel;
      return v>0?(m[j]*a[0]+m[j+1]*a[1]+m[j+2]*a[2])/v:0;
    });
    const pose=evaluator.evaluate(key,{
      vehicleMat4:rig.mat,timeSec,accel,aimYaw:yaw,aimPitch:pitch,
      lookYaw:yaw,lookPitch:pitch,weaponClass:passenger?f[o+24]:"unarmed",
      weaponName:passenger?weaponName:null,fireTimeSec:started===undefined?-1:timeSec-started,
    },previous);
    if(!pose)return null;
    pose.started=started;
    pose.fire=fire;
    pose.passenger=passenger;
    const node=base.nodes[seat.node];
    if(node){
      mul(base.tmp,m,node.delta);
      mul(base.tmp,base.tmp,node.bind);
      buildSeatModelMatrix(pose.seatMat,base.tmp,seat.node_local_pos,seat.node_local_quat);
    }
    return pose;
  }
  draw(drawModel,pass,flare) {
    for(const rig of this.active.values()) rig.draw(drawModel,pass,flare,1);
  }
}
