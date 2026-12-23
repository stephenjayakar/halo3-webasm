// Browser host for physics/havok_component.cpp. The local Havok WASM API
// exposes 6-DOF angular limits instead of the legacy cone constraint.
// All internal distances are world units, with Z up, like the source data.
import { SpartanAnimator, unitAnimationState } from "./anim.js";
import HavokPhysics from "../assets/havok/HavokPhysics_es.js";
import { LimbMotorController,precomputeRelaxationTargets } from "./limb_motors.js";
import { CORPSE_CMD_STRIDE, applyCorpseCommands, sampleCorpseSnapshot } from "./corpse_response.js";
import { mat4FromPosQuat } from "./anim.js";
import { createMat4, fromPosYawPitchRoll, mul } from "./mat4.js";
import { PICKUP_STRIDE, UNIT_STRIDE, VEHICLE_STRIDE } from "./packs.js";

// physics/havok.cpp::havok_initialize_collision_tolerance scales the
// solver's meter-sized tolerance by 0.328 for game units. This Havok API
// has no tolerance setting. Convert lengths only at its boundary.
const METERS = 1 / 0.328;
const metric = a=>[a[0]*METERS,a[1]*METERS,a[2]*METERS];
const worldUnits = a=>[a[0]/METERS,a[1]/METERS,a[2]/METERS];
const metricMass = ([p,m,s,q])=>[metric(p),m,s.map(i=>i*METERS*METERS),q];
const metricPose = ([p,q])=>[metric(p),q];
function readPose(hp,body) {
  const [p,q]=ok(hp.HP_Body_GetQTransform(body));
  return [worldUnits(p),q];
}
const STEP = 1 / 30;
// This WebAssembly Havok binding does not expose legacy critical/continuous
// motion quality. Resolve thin edges between the 30 Hz game ticks.
const SUBSTEPS = 4;
const matrix = (array, i) => array.subarray(i * 16, i * 16 + 16);

function inverseRigid(m) {
  const a = createMat4();
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 3; i++) a[4*j+i] = m[4*i+j];
    a[12+j] = -(m[j*4]*m[12]+m[j*4+1]*m[13]+m[j*4+2]*m[14]);
  }
  a[15]=1;
  return a;
}

function orientation(m) {
  const trace = m[0]+m[5]+m[10];
  const q = [0,0,0,0];
  if (trace > 0) {
    const k = Math.sqrt(1+trace)*2;
    q[3]=k/4; q[0]=(m[6]-m[9])/k; q[1]=(m[8]-m[2])/k; q[2]=(m[1]-m[4])/k;
  } else {
    const i=m[0]>m[5] ? (m[0]>m[10] ? 0 : 2) : (m[5]>m[10] ? 1 : 2);
    const j=(i+1)%3, k=(i+2)%3;
    const s=2*Math.sqrt(1+m[5*i]-m[5*j]-m[5*k]);
    q[i]=s/4; q[j]=(m[4*i+j]+m[4*j+i])/s; q[k]=(m[4*i+k]+m[4*k+i])/s;
    q[3]=(m[4*j+k]-m[4*k+j])/s;
  }
  const n = Math.hypot(...q);
  return q.map(v=>v/n);
}

function sampleRigid(dst, prev, next, t) {
  const [p,q] = prev, [b,r] = next;
  const sign = q[0]*r[0]+q[1]*r[1]+q[2]*r[2]+q[3]*r[3] < 0 ? -1 : 1;
  const x=q[0]*(1-t)+r[0]*t*sign, y=q[1]*(1-t)+r[1]*t*sign;
  const z=q[2]*(1-t)+r[2]*t*sign, w=q[3]*(1-t)+r[3]*t*sign;
  const inv=1/Math.hypot(x,y,z,w);
  mat4FromPosQuat(dst, 0, p[0]+(b[0]-p[0])*t, p[1]+(b[1]-p[1])*t, p[2]+(b[2]-p[2])*t,
    x*inv,y*inv,z*inv,w*inv);
}

// Position of a body-space point under the Havok quaternion transform.
function centerOfMass([[x,y,z],[a,b,c,w]], [i,j,k]) {
  const u=2*(b*k-c*j), v=2*(c*i-a*k), t=2*(a*j-b*i);
  return [x+i+w*u+b*t-c*v, y+j+w*v+c*u-a*t, z+k+w*t+a*v-b*u];
}

// Check the embind result codes during construction. Silent invalid handles
// make visual failures particularly hard to distinguish from bad tag data.
function ok(result) {
  const code = Array.isArray(result) ? result[0] : result;
  if (code.value !== 0) throw new Error("Havok call failed, result " + code.value);
  return result[1];
}

function surface(hp, vertices) {
  const n = vertices.length / 3;
  const vp = hp._malloc(12*n), ip = hp._malloc(4*n);
  try {
    hp.HEAPF32.set(vertices.map(x=>x*METERS), vp>>2);
    const indices = hp.HEAPU32.subarray(ip>>2,(ip>>2)+n);
    for (let i=0; i<n; i++) indices[i] = i;
    return ok(hp.HP_Shape_CreateMesh(vp, n, ip, n/3));
  } finally {
    hp._free(ip); hp._free(vp);
  }
}

// Legacy hkpConvexVerticesShape stores a shrunken core plus a convex
// radius. HP_Shape_CreateConvexHull has no radius parameter. Sample the
// support of the original rounded shape before passing it to the solver.
function roundedHull(vertices,radius) {
  if (!radius) return vertices;
  const points=[];
  for(let x=-1;x<=1;x++) for(let y=-1;y<=1;y++) for(let z=-1;z<=1;z++) {
    if (!x&&!y&&!z) continue;
    const scale=radius/Math.hypot(x,y,z);
    for(let j=0;j<vertices.length;j+=3) {
      points.push(vertices[j]+x*scale,vertices[j+1]+y*scale,vertices[j+2]+z*scale);
    }
  }
  return points;
}

function boneShape(hp, b) {
  if (b.sphere) return ok(hp.HP_Shape_CreateSphere(metric(b.sphere[0]),b.sphere[1]*METERS));
  if (b.pill) return ok(hp.HP_Shape_CreateCapsule(metric(b.pill[0]),metric(b.pill[1]),b.pill[2]*METERS));
  const vertices=roundedHull(b.vertices,b.radius);
  const ptr = hp._malloc(vertices.length * 4);
  try {
    hp.HEAPF32.set(vertices.map(x=>x*METERS), ptr>>2);
    return ok(hp.HP_Shape_CreateConvexHull(ptr,vertices.length/3));
  } finally {
    hp._free(ptr);
  }
}

// physics/havok_collision_filter.cpp::havok_initialize_collision_filter.
// Apply both halves of the layer test, including the leaves of a compound.
// Group changes do not affect explicit damage impulses or lift volumes.
function filtered(hp,shape,filter) {
  ok(hp.HP_Shape_SetFilterInfo(shape,filter));
  return shape;
}

function compoundShape(hp, pieces, filter, create=boneShape, layers=null) {
  const group=pieces.length>1 ? ok(hp.HP_Shape_CreateContainer()) : null;
  const mix=hp.MaterialCombine.GEOMETRIC_MEAN;
  for (const piece of pieces) {
    // havok_collision_filter_try_and_get_primitive_collision replaces
    // the body layer on individual convex leaves (Elephant hull vs deck).
    const child=filtered(hp,create(hp,piece),layers?.[piece.layer] ?? filter);
    ok(hp.HP_Shape_SetMaterial(child,[piece.friction,piece.friction,piece.restitution,mix,mix]));
    if (!group) return child;
    ok(hp.HP_Shape_AddChild(group,child,[[0,0,0],[0,0,0,1],[1,1,1]]));
    ok(hp.HP_Shape_Release(child));
  }
  // HP_Shape_SetFilterInfo is a leaf-only operation. Havok container
  // collisions query the child shape that provided the contact.
  return group;
}

function constrain(hp, bones, j) {
  const c = ok(hp.HP_Constraint_Create());
  const [a,b] = j.nodes.map(n=>bones[n].body);
  ok(hp.HP_Constraint_SetParentBody(c,a));
  ok(hp.HP_Constraint_SetChildBody(c,b));
  ok(hp.HP_Constraint_SetAnchorInParent(c,metric(j.frames[0][0]),...j.frames[0].slice(1)));
  ok(hp.HP_Constraint_SetAnchorInChild(c,metric(j.frames[1][0]),...j.frames[1].slice(1)));
  ok(hp.HP_Constraint_SetCollisionsEnabled(c,0));
  const mode = hp.ConstraintAxisLimitMode, axis = hp.ConstraintAxis;
  for (const linear of [axis.LINEAR_X,axis.LINEAR_Y,axis.LINEAR_Z]) {
    ok(hp.HP_Constraint_SetAxisMode(c,linear,mode.LOCKED));
  }
  [axis.ANGULAR_X,axis.ANGULAR_Y,axis.ANGULAR_Z].forEach((angular,i)=>{
    const [lo,hi] = j.limits[i];
    ok(hp.HP_Constraint_SetAxisMode(c,angular,lo===hi ? mode.LOCKED : mode.LIMITED));
    if (lo !== hi) {
      ok(hp.HP_Constraint_SetAxisMinLimit(c,angular,lo));
      ok(hp.HP_Constraint_SetAxisMaxLimit(c,angular,hi));
      ok(hp.HP_Constraint_SetAxisFriction(c,angular,j.friction*METERS*METERS));
    }
  });
  ok(hp.HP_Constraint_SetEnabled(c,1));
  return c;
}

class BodyChain {
  constructor({hp,world,definition,shapes,skin,wasm,relaxation}, f, o, pose) {
    const model = fromPosYawPitchRoll(createMat4(), f[o], f[o+1], f[o+2], f[o+3], 0, 0);
    const velocity = [f[o+21],f[o+22],f[o+23]];
    this.bones = [];
    this.parts = [];
    this.contacts = [];
    this.contactState = new Float32Array(8);
    for (const d of definition.bodies) {
      const initial = mul(createMat4(), model, matrix(pose.nodeMatrices,d.node));
      const current = [[initial[12],initial[13],initial[14]],orientation(initial)];
      const body = ok(hp.HP_Body_Create());
      ok(hp.HP_Body_SetShape(body,shapes[d.node]));
      ok(hp.HP_Body_SetEventMask(body,hp.EventType.COLLISION_STARTED.value | hp.EventType.COLLISION_CONTINUED.value));
      ok(hp.HP_Body_SetMotionType(body,hp.MotionType.DYNAMIC));
      ok(hp.HP_Body_SetMassProperties(body,metricMass(d.inertia)));
      ok(hp.HP_Body_SetAngularDamping(body,d.angular));
      ok(hp.HP_Body_SetLinearDamping(body,d.linear));
      ok(hp.HP_Body_SetQTransform(body,metricPose(current)));
      ok(hp.HP_Body_SetLinearVelocity(body,metric(velocity)));
      ok(hp.HP_World_AddBody(world,body,false));
      const part = { body, previous:current, current, mat:createMat4(), inverse:inverseRigid(initial),
        inertia:d.inertia, objectType:0, bodySize:d.body_size, capsule:d.pill, biped:true, radius:d.pill?.[2] ?? Math.cbrt(3*d.volume/(4*Math.PI)) };
      this.bones[d.node] = part;
      this.parts.push(part);
    }
    this.joints = definition.joints.map(j=>constrain(hp,this.bones,j));
    this.limbMotors = new LimbMotorController({
      hp,wasm,joints:this.joints,definitions:definition.joints,
      pelvisBody:this.bones[0].body,relaxationPoses:relaxation,
    });
    this.binds = [];
    this.boneMatrices = new Float32Array(pose.boneMatrices.length);
    this.nodeMatrices = new Float32Array(pose.nodeMatrices.length);
    // A physics body can span multiple animation nodes. Store rotations
    // relative to the nearest simulated ancestor, then reconnect the skin
    // through its own full parent chain before applying inverse binds.
    for (let i=0; i<skin.parents.length; i++) {
      let parent=i;
      while (parent>=0 && !this.bones[parent]) parent=skin.parents[parent];
      const part = this.bones[parent];
      const bind = mul(createMat4(), model, matrix(pose.nodeMatrices,i));
      const p=skin.parents[i];
      this.binds.push({
        part, relative:mul(bind,part.inverse,bind),
        node:matrix(this.nodeMatrices,i), parent:p<0?null:matrix(this.nodeMatrices,p),
        local:skin.bindPos.subarray(3*i,3*i+3), inv:matrix(skin.invBindMat4,i),
        out:matrix(this.boneMatrices,i),
      });
    }
  }

  advance(hp) {
    for (const p of this.parts) {
      p.previous=p.current;
      p.current=readPose(hp,p.body);
    }
  }

  sample(alpha) {
    for (const p of this.parts) sampleRigid(p.mat,p.previous,p.current,alpha);
    for (const {part,relative,node,parent,local,inv,out} of this.binds) {
      mul(node,part.mat,relative);
      if (parent) {
        for (let a=0;a<3;a++) {
          node[12+a] = parent[12+a]+parent[a]*local[0]+parent[4+a]*local[1]+parent[8+a]*local[2];
        }
      }
      mul(out,node,inv);
    }
    return this.bones[0].mat;
  }

  remove(hp,world) {
    for (const c of this.joints) {
      ok(hp.HP_Constraint_SetEnabled(c,0));
      ok(hp.HP_Constraint_Release(c));
    }
    for (const p of this.parts) {
      ok(hp.HP_World_RemoveBody(world,p.body));
      ok(hp.HP_Body_Release(p.body));
      p.removed=true;
    }
  }
}

export class PhysicsHost {
  static async init(wasm, skin, definition, options = {}) {
    const hp = await HavokPhysics(options);
    return new PhysicsHost(hp,wasm,skin,definition);
  }

  constructor(hp, wasm, skin, definition) {
    this.hp=hp; this.wasm=wasm; this.skin=skin; this.definition=definition;
    this.relaxation=precomputeRelaxationTargets(definition.joints,definition.relaxation_poses,wasm);
    this.world=ok(hp.HP_World_Create());
    ok(hp.HP_World_SetIdealStepTime(this.world,STEP/SUBSTEPS));
    ok(hp.HP_World_SetGravity(this.world,[0,0,-METERS*wasm.sim_gravity()]));
    this.filters=Array.from({length:32},(_,i)=>[(1<<i)>>>0,wasm.sim_collision_mask(i)>>>0]);
    this.shapes=[]; this.surfaces=[]; this.chains=new Map();
    this.remains=new Set();
    this.corpses=new Map();
    this.nextCorpseId=1;
    this.dynamic=[];
    this.players=new Map();
    this.loose=new Map();
    this.itemShapes=new Map();
    this.vehicles=new Map();
    this.vehicleShapes=new Map();
    this.vehicleTick=0;
    this.pickupTick=0;
    this.radius=wasm.sim_biped_radius();
    this.standing=wasm.sim_biped_height(0);
    this.capsule=ok(hp.HP_Shape_CreateCapsule(metric([0,0,this.radius]),metric([0,0,this.standing-this.radius]),this.radius*METERS));
    filtered(hp,this.capsule,this.filters[11]);
    // havok_get_object_collision_group assigns the ragdoll layers 13
    // and 14. Only group 9 distinguishes them, absent on these maps.
    for (const d of definition.bodies) this.shapes[d.node]=compoundShape(hp,[d],this.filters[14]);
    const parts = new Uint32Array(wasm.memory.buffer,wasm.sim_render_ptr(),20)[16];
    for (let part=-1; part<parts; part++) {
      const n = wasm.sim_surface_vertices(part);
      if (!n) continue;
      // H3C1 triangles are grouped by contact material. Keep all the leaves
      // of a destructible in one rigid body for atomic removal and respawn.
      const points=new Float32Array(wasm.memory.buffer,wasm.sim_surface_ptr(),n*3);
      const count=wasm.sim_surface_group_count();
      const rows=new Float32Array(wasm.memory.buffer,wasm.sim_surface_groups(),count*4);
      const groups=[];
      let end=0;
      for(let i=0;i<rows.length;i+=4) {
        const start=rows[i],size=rows[i+1];
        if(start!==end || size%3 || !size) throw Error("Invalid collision mesh batch");
        end=start+size;
        groups.push({vertices:points.subarray(start*3,end*3),friction:rows[i+2],restitution:rows[i+3]});
      }
      if(end!==n) throw Error("Incomplete contact material table");
      const shape=compoundShape(hp,groups,this.filters[1],(engine,b)=>surface(engine,b.vertices));
      const body = ok(hp.HP_Body_Create());
      ok(hp.HP_Body_SetShape(body,shape));
      ok(hp.HP_Body_SetMotionType(body,hp.MotionType.STATIC));
      ok(hp.HP_World_AddBody(this.world,body,true));
      ok(hp.HP_Shape_Release(shape));
      this.surfaces.push({part,body,active:true});
    }
    this.levelBodies=new Set(this.surfaces.filter(s=>s.part<0).map(s=>s.body[0]));
    wasm.sim_surface_vertices(-2);
    // havok_component.cpp::update_phantoms_which_intersect_shape_phantom.
    // Keep level phmo hulls in Havok. A point/bounds test at the COM misses
    // wheels on a launcher and spuriously launches long vehicles beside it.
    this.phantoms=[];
    this.phantomHits=new Map();
    this.phantomCollector=ok(hp.HP_QueryCollector_Create(64));
    this.phantomCapacity=64;
    for (let i=0; ; i++) {
      const p=wasm.sim_phantom_shape(i);
      if (!p) break;
      const [count,radius,x,y,z]=new Float32Array(wasm.memory.buffer,p,5);
      const vertices=new Float32Array(wasm.memory.buffer,p+20,count*3);
      const shape=boneShape(hp,{vertices});
      this.phantoms.push(this.phantomFilter(shape,[x,y,z],radius));
    }
  }

  phantomFilter(shape,position,radius) {
    // Level triangles and character proxies are never dynamic launch
    // targets. Other eligibility is decided by the original controller.
    filtered(this.hp,shape,[0xffffffff,(~((1<<1)|(1<<11)))>>>0]);
    return [shape,metric(position),[0,0,0,1],radius*METERS,false,[0n]];
  }

  collectPhantom(index,query) {
    const {hp,world,phantomHits}=this;
    let count;
    for (;;) {
      ok(hp.HP_World_ShapeProximityWithCollector(world,this.phantomCollector,query));
      count=ok(hp.HP_QueryCollector_GetNumHits(this.phantomCollector));
      if (count<this.phantomCapacity) break;
      ok(hp.HP_QueryCollector_Release(this.phantomCollector));
      this.phantomCapacity*=2;
      this.phantomCollector=ok(hp.HP_QueryCollector_Create(this.phantomCapacity));
    }
    for (let i=0; i<count; i++) {
      const hit=ok(hp.HP_QueryCollector_GetShapeProximityResult(this.phantomCollector,i));
      const body=hit[2][0][0];
      const indices=phantomHits.get(body);
      // The engine updates a rigid body once even if several leaves touch.
      if (!indices) phantomHits.set(body,[index]);
      else if (indices[indices.length-1]!==index) indices.push(index);
    }
  }

  collectFields() {
    const {hp,wasm}=this;
    this.phantomHits.clear();
    for (let i=0; i<this.phantoms.length; i++) this.collectPhantom(i,this.phantoms[i]);
    const p=wasm.sim_phantom_devices();
    if (!p) return;
    const count=new Float32Array(wasm.memory.buffer,p,1)[0];
    const entries=new Float32Array(wasm.memory.buffer,p+4,count*8);
    for (let o=0;o<entries.length;o+=8) {
      const a=entries.subarray(o+1,o+4), b=entries.subarray(o+4,o+7);
      const end=[b[0]-a[0],b[1]-a[1],b[2]-a[2]];
      const shape=ok(hp.HP_Shape_CreateCapsule([0,0,0],metric(end),entries[o+7]*METERS));
      try {
        this.collectPhantom(entries[o],this.phantomFilter(shape,a,0));
      } finally { ok(hp.HP_Shape_Release(shape)); }
    }
  }

  applyField(part) {
    const {hp,wasm}=this;
    const hits=this.phantomHits.get(part.body[0]);
    if (!hits && !part.phantomFlags) return;
    const center=centerOfMass(part.current,part.inertia[0]);
    const v=worldUnits(ok(hp.HP_Body_GetLinearVelocity(part.body)));
    const p=wasm.sim_phantom_query(...center,...v,part.inertia[1],part.objectType,
      part.bodySize,part.phantomFlags??0);
    if (hits) for (const index of hits) wasm.sim_phantom_apply(index);
    part.phantomFlags=new Uint32Array(wasm.memory.buffer,p+48,1)[0];
    const next=new Float32Array(wasm.memory.buffer,p,3);
    if (next.some((n,i)=>n!==Math.fround(v[i]))) {
      ok(hp.HP_Body_SetActivationState(part.body,hp.ActivationState.ACTIVE));
      ok(hp.HP_Body_SetLinearVelocity(part.body,metric(next)));
    }
  }

  publishPart(part, corpseId=0) {
    const a=centerOfMass(part.current,part.capsule?.[0] ?? part.inertia[0]);
    const b=part.capsule ? centerOfMass(part.current,part.capsule[1]) : a;
    const id=this.dynamic.push(part);
    this.wasm.sim_add_dynamic(id,...a,...b,part.radius,part.scale ?? 1,!!part.biped,corpseId);
  }

  applyImpulses(tick=0) {
    const {hp,wasm}=this, n=wasm.sim_impulse_count();
    if (n) {
      const data=new Float32Array(wasm.memory.buffer,wasm.sim_impulses_ptr(),7*n);
      for (let i=0;i<data.length;i+=7) {
        const target=this.dynamic[data[i]-1];
        if (!target || target.fixed || target.removed) continue;
        const m=target.inertia[1]*METERS;
        ok(hp.HP_Body_ApplyImpulse(target.body,metric(data.subarray(i+1,i+4)),
          [data[i+4]*m,data[i+5]*m,data[i+6]*m]));
      }
    }
    const cn=wasm.sim_corpse_command_count?.() ?? 0;
    if (cn) {
      const cmds=new Float32Array(wasm.memory.buffer,wasm.sim_corpse_commands_ptr(),CORPSE_CMD_STRIDE*cn);
      applyCorpseCommands(hp,this.corpses,cmds,tick);
    }
  }

  // These proxies represent the walking character in Havok. The native
  // layer table excludes ordinary carried items and dead bipeds.
  syncPlayers(header,f) {
    const {hp,world,wasm}=this;
    const movements=[];
    for (let i=0;i<header[3];i++) {
      const o=header[4]+i*UNIT_STRIDE;
      const player=this.players.get(i);
      if (!f[o+8] || f[o+9]<0) {
        if (player) {
          ok(hp.HP_World_RemoveBody(world,player));
          ok(hp.HP_Body_Release(player));
          this.players.delete(i);
        }
        continue;
      }
      const q=[metric([f[o],f[o+1],f[o+2]+wasm.sim_biped_height(f[o+5])-this.standing]),[0,0,0,1]];
      if (player) movements.push([player,ok(hp.HP_Body_GetQTransform(player))[0],q]);
      else {
        const body=ok(hp.HP_Body_Create());
        ok(hp.HP_Body_SetMotionType(body,hp.MotionType.KINEMATIC));
        ok(hp.HP_Body_SetShape(body,this.capsule));
        ok(hp.HP_Body_SetQTransform(body,q));
        ok(hp.HP_World_AddBody(world,body,false));
        this.players.set(i,body);
      }
    }
    return movements;
  }

  unlinkParent(child) {
    if (!child.parentFilter) return;
    const c=child.parentFilter;
    ok(this.hp.HP_Constraint_SetEnabled(c,0));
    ok(this.hp.HP_Constraint_Release(c));
    child.parentPart.children.delete(child);
    child.parentPart=null;
    child.parentFilter=null;
  }

  removePart(part) {
    if (part.children) for (const child of part.children) this.unlinkParent(child);
    this.unlinkParent(part);
    part.removed=true;
    const {body}=part;
    ok(this.hp.HP_World_RemoveBody(this.world,body));
    ok(this.hp.HP_Body_Release(body));
  }

  makeDynamic(d,shape,current,velocity,fixed=false) {
    const {hp,world}=this;
    const body=ok(hp.HP_Body_Create());
    ok(hp.HP_Body_SetShape(body,shape));
    ok(hp.HP_Body_SetMotionType(body,fixed?hp.MotionType.STATIC:hp.MotionType.DYNAMIC));
    if (!fixed) {
      ok(hp.HP_Body_SetMassProperties(body,metricMass(d.inertia)));
      ok(hp.HP_Body_SetAngularDamping(body,d.angular));
      ok(hp.HP_Body_SetLinearDamping(body,d.linear));
      ok(hp.HP_Body_SetLinearVelocity(body,metric(velocity)));
    }
    ok(hp.HP_Body_SetQTransform(body,metricPose(current)));
    ok(hp.HP_World_AddBody(world,body,fixed));
    return {body,fixed,current,previous:current,mat:createMat4(),inertia:d.inertia,
      objectType:d.object_type,bodySize:d.body_size,
      bounds:d.radius,scale:d.scale,capsule:d.proxy,radius:d.proxy?.[2] ?? d.radius};
  }

  // The editor's handle zero is a real moving body while held. Keep
  // contact response but take its gravity, velocity and orientation
  // from the editor controller. Restore normal gravity on release.
  manipulate(part,f,o,velocity) {
    const {hp}=this;
    const m=fromPosYawPitchRoll(part.mat,0,0,0,f[o+3],f[o+4],f[o+5]);
    const pose=[[f[o],f[o+1],f[o+2]],orientation(m)];
    if(Math.hypot(...pose[0].map((x,i)=>x-part.current[0][i]))>1)part.previous=part.current=pose;
    ok(hp.HP_Body_SetQTransform(part.body,metricPose(pose)));
    ok(hp.HP_Body_SetGravityFactor(part.body,0));
    ok(hp.HP_Body_SetLinearVelocity(part.body,metric(velocity)));
    ok(hp.HP_Body_SetAngularVelocity(part.body,[0,0,0]));
  }

  syncPickups(header,f,poses) {
    const tick=++this.pickupTick;
    for(let i=0;i<header[5];i++) {
      const o=header[6]+i*PICKUP_STRIDE, mesh=f[o+6], id=f[o+10];
      if (id<0) continue;
      const d=this.definition.pickups?.[mesh];
      if (!d) continue;
      let part=this.loose.get(id);
      if(part && part.mesh!==mesh){
        this.removePart(part);
        this.loose.delete(id);
        part=null;
      }
      if (!part) {
        if (!this.itemShapes.has(mesh)) this.itemShapes.set(mesh,compoundShape(this.hp,d.shapes,this.filters[d.layer]));
        const matrix=createMat4(), hand=f[o+14], unit=(Math.abs(hand)&255)-1;
        const pose=poses[unit], markers=pose?.dropMarkers;
        // units.cpp::unit_toss_item, defaults to "drop" or "right_hand".
        const marker=hand<0 ? markers?.drop_left : hand&256 ? markers?.drop_right :
          (markers?.drop ?? markers?.right_hand);
        if(hand && marker && pose.nodeMatrices && unit<header[3]) {
          const u=header[4]+unit*UNIT_STRIDE;
          fromPosYawPitchRoll(matrix,f[u],f[u+1],f[u+2],f[u+3],0,0);
          mul(matrix,matrix,pose.nodeMatrices.subarray(16*marker.node,16*marker.node+16));
          mul(matrix,matrix,marker.local);
        } else {
          fromPosYawPitchRoll(matrix,f[o],f[o+1],f[o+2],f[o+3],f[o+4],f[o+5]);
        }
        const current=[[matrix[12],matrix[13],matrix[14]],orientation(matrix)];
        part=this.makeDynamic(d,this.itemShapes.get(mesh),current,[f[o+11],f[o+12],f[o+13]]);
        part.mesh=mesh;
        if (d.cloth) part.clothVelocity=[f[o+11],f[o+12],f[o+13]];
        this.loose.set(id,part);
      }
      if(id===0)this.manipulate(part,f,o,f.subarray(o+11,o+14));
      part.tick=tick;
    }
    for(const [id,part] of this.loose) {
      if (part.tick===tick) continue;
      this.removePart(part);
      this.loose.delete(id);
    }
  }

  // Keep the wheel contact geometry in the physics scene. The gameplay
  // controller supplies lateral traction, steering, hover and drive torque.
  syncVehicles(header,f) {
    const {hp,vehicles,vehicleShapes}=this;
    const tick=++this.vehicleTick;
    for(let i=0;i<header[18];i++) {
      const o=header[19]+i*VEHICLE_STRIDE;
      const id=f[o+13],index=f[o+12],mode=f[o+15];
      if(id<0 || (id===0 && mode===2))continue;
      const d=this.definition.vehicles?.[index];
      if(!d) continue;
      let part=vehicles.get(id);
      if(part && part.index!==index){
        this.removePart(part);
        vehicles.delete(id);
        part=null;
      }
      // havok_component.cpp::update_contact_point_properties. Independent
      // shared shapes keep an empty vehicle's friction when its twin moves.
      const occupantMask=f[o+20]|0;
      const driven=occupantMask!==0 && d.seats.some((s,j)=>s.driver && (occupantMask&(1<<j)));
      const sliding=driven && this.wasm.sim_vehicle_contact_override(index,true);
      const key=sliding?~index:index;
      if(!vehicleShapes.has(key)){
        // The wheel solver in vehicle_drive supplies spring and tire forces.
        const children=d.kind==="human_jeep"||d.kind==="human_tank"||d.kind==="chopper" ? d.shapes : d.shapes.concat(d.wheels.map(w=>({
          sphere:[w.pos,w.radius],friction:0,restitution:0,
        })));
        const hull=sliding?children.map(child=>({...child,friction:0})):children;
        vehicleShapes.set(key,compoundShape(hp,hull,this.filters[d.layer],boneShape,this.filters));
      }
      if(!part) {
        const m=fromPosYawPitchRoll(createMat4(),0,0,0,f[o+3],f[o+4],f[o+5]);
        part=this.makeDynamic(d,vehicleShapes.get(key),
          [[f[o],f[o+1],f[o+2]],orientation(m)],f.subarray(o+6,o+9),mode===2);
        part.index=index;
        vehicles.set(id,part);
      } else if(part.shapeKey!==key) {
        ok(hp.HP_Body_SetShape(part.body,vehicleShapes.get(key)));
        ok(hp.HP_Body_SetMassProperties(part.body,metricMass(d.inertia)));
      }
      part.shapeKey=key;
      part.tick=tick;
      if(part.fixed) continue;
      if(id===0){
        this.manipulate(part,f,o,f.subarray(o+6,o+9));
        continue;
      }
      // vehicle_motor_program.cpp uses the active Havok contact iterator.
      // Request events only for occupied chassis. A sleeping occupied body
      // may stop generating continued events but still rests on the ground.
      const observe=f[o+20]!==0;
      if (observe!==!!part.observeContacts) {
        const types=hp.EventType;
        const mask=observe ? types.COLLISION_STARTED.value | types.COLLISION_CONTINUED.value : 0;
        ok(hp.HP_Body_SetEventMask(part.body,mask));
        part.observeContacts=observe;
      }
      if(part.gravity!==f[o+21]) {
        part.gravity=f[o+21];
        ok(hp.HP_Body_SetGravityFactor(part.body,part.gravity));
      }
      if(mode===1) {
        ok(hp.HP_Body_SetLinearVelocity(part.body,metric(f.subarray(o+6,o+9))));
        ok(hp.HP_Body_SetAngularVelocity(part.body,[f[o+9],f[o+10],f[o+11]]));
      }
    }
    // A fixed child shares the parent's collision group in the game.
    // Havok Web exposes per-pair suppression through a constraint. Leave
    // its six axes free, as the game supplies the child pose every tick.
    for (const [id,part] of vehicles) {
      if (!part.fixed || part.tick!==tick) continue;
      const parentId=this.wasm.sim_vehicle_parent(id);
      const parent=parentId ? vehicles.get(parentId) : null;
      if (part.parentPart===parent || (!parent && !part.parentPart)) continue;
      this.unlinkParent(part);
      if (parent) {
        const c=ok(hp.HP_Constraint_Create());
        ok(hp.HP_Constraint_SetParentBody(c,parent.body));
        ok(hp.HP_Constraint_SetChildBody(c,part.body));
        ok(hp.HP_Constraint_SetCollisionsEnabled(c,0));
        ok(hp.HP_Constraint_SetEnabled(c,1));
        part.parentFilter=c;
        part.parentPart=parent;
        (parent.children??=new Set()).add(part);
      }
    }
    for (const [id,part] of vehicles) {
      if (part.tick===tick) continue;
      this.removePart(part);
      vehicles.delete(id);
    }
  }

  // The game iterates the current contact manifold after physics. Read
  // the last substep of each tick once for both vehicle and corpse callers.
  readContacts(bodies) {
    const {hp,wasm,world}=this;
    if (!this.vehicles.size && !bodies.length) return null;
    const touching=new Set();
    const owner=new Map();
    for (const chain of bodies) {
      chain.contacts.length=0;
      for(const p of chain.parts) owner.set(p.body[0],chain);
    }
    // HP_Event_AsCollision supplies outward normals on each participant.
    // A support normal therefore comes from the *other* body. Suppress
    // contacts within a single skeleton, as in the component iterator.
    // In this binding the end of an empty event list is RESULT_FAIL + 0.
    const events=hp.HP_World_GetCollisionEvents(world);
    const first=events[0].value===hp.Result.RESULT_FAIL.value && !events[1]?0:ok(events);
    for(let event=first;event;
        event=hp.HP_World_GetNextCollisionEvent(world,event)) {
      const [,a,b]=ok(hp.HP_Event_AsCollision(event));
      const ia=a[0][0], ib=b[0][0], ca=owner.get(ia), cb=owner.get(ib);
      touching.add(ia);
      touching.add(ib);
      if(ca===cb) continue;
      if(ca) ca.contacts.push(b);
      if(cb) cb.contacts.push(a);
    }
    for(const chain of bodies) {
      const active=chain.parts.some(p=>ok(hp.HP_Body_GetActivationState(p.body)).value===hp.ActivationState.ACTIVE.value);
      const velocity=worldUnits(ok(hp.HP_Body_GetLinearVelocity(chain.bones[0].body)));
      for(const contact of chain.contacts) {
        const [x,y,z]=contact[4];
        // Only the structure has no object. The browser does not create
        // early-mover parents, so no dynamic object is accepted physics.
        wasm.sim_dead_contact(x,y,z,this.levelBodies.has(contact[0][0])?-1:0);
      }
      const state=chain.contactState;
      const ptr=wasm.sim_dead_move(state[0],state[1],state[2],state[3],state[4],state[5],
        state[6],active,wasm.sim_gravity(),...velocity);
      state.set(new Float32Array(wasm.memory.buffer,ptr,8));
    }
    return touching;
  }

  publishVehicles(touching) {
    const {hp,wasm}=this;
    // Parent bodies must publish before their fixed children, including
    // after a respawn has changed the order of entries in this.vehicles.
    for(const fixed of [false,true]) for(const [id,p] of this.vehicles) {
      if(p.fixed!==fixed)continue;
      const m=p.mat;
      let linear=p.fixed?[0,0,0]:worldUnits(ok(hp.HP_Body_GetLinearVelocity(p.body)));
      let angular=p.fixed?[0,0,0]:ok(hp.HP_Body_GetAngularVelocity(p.body));
      const ptr=fixed && wasm.sim_vehicle_attachment(id);
      if(ptr){
        const pose=new Float32Array(wasm.memory.buffer,ptr,12);
        fromPosYawPitchRoll(m,...pose.subarray(0,6));
        p.previous=p.current;
        p.current=[Array.from(pose.subarray(0,3)),orientation(m)];
        linear=pose.subarray(6,9);
        angular=pose.subarray(9,12);
        ok(hp.HP_Body_SetQTransform(p.body,metricPose(p.current)));
      }
      sampleRigid(m,p.current,p.current,1);
      const handle=this.dynamic.push(p);
      const contact=p.observeContacts && (touching.has(p.body[0]) ||
        ok(hp.HP_Body_GetActivationState(p.body)).value===hp.ActivationState.INACTIVE.value);
      wasm.sim_update_vehicle(id,handle,...p.current[0],Math.atan2(m[1],m[0]),
        Math.atan2(m[2],Math.hypot(m[0],m[1])),Math.atan2(m[6],m[10]),...linear,...angular,contact?1:0);
    }
  }

  // Publish the current transform for grab/selection, leaving the user's
  // authored spawn transform untouched on disk.
  publishEditorBodies(parts) {
    for (const [id,p] of parts) {
      const m=p.mat;
      sampleRigid(m,p.current,p.current,1);
      const active=parts===this.vehicles && !p.fixed;
      const linear=active || id===0?worldUnits(ok(this.hp.HP_Body_GetLinearVelocity(p.body))):[0,0,0];
      const angular=active?ok(this.hp.HP_Body_GetAngularVelocity(p.body)):[0,0,0];
      this.wasm.sim_forge_body(id,...p.current[0],Math.atan2(m[1],m[0]),
        Math.atan2(m[2],Math.hypot(m[0],m[1])),Math.atan2(m[6],m[10]),...linear,...angular);
    }
  }

  // Compile the constraint solver on a fully skinned actor in the boot
  // scene. Reset removes all bodies and constraints before the menu opens.
  prepareBody(pose) {
    if (!pose?.nodeMatrices) return;
    const ptr = this.wasm.sim_render_ptr();
    const header = new Uint32Array(this.wasm.memory.buffer,ptr,20);
    if (header[3] < 2) return;
    const f = new Float32Array(this.wasm.memory.buffer,ptr,header[13]);
    const chain = new BodyChain(this,f,header[4]+UNIT_STRIDE,pose);
    chain.unit=1;
    chain.expires=Number.MAX_SAFE_INTEGER;
    chain.color=f[header[4]+UNIT_STRIDE+7];
    chain.team=f[header[4]+UNIT_STRIDE+6];
    this.remains.add(chain);
  }

  // One game_tick and one havok_update form a pair. During catch-up the
  // next controller must see the result of the preceding physical step.
  // Only the final pair needs to sample display poses and place the camera.
  step(dt,poses,stats=null,link=null) {
    const s=this.wasm;
    const start=stats?performance.now():0;
    const due=s.sim_begin_frame(dt);
    for (let tick=0;tick<Math.max(due,1);++tick) {
      if (tick) s.sim_continue_frame();
      // Each host update is complete before the next physics substep.
      if (due && link && !link.slot) link.flush();
      const at=stats?performance.now():0;
      this.update(due?1:0,poses,false,tick+1>=due);
      if (stats) stats.physicsTime+=performance.now()-at;
    }
    if (stats) stats.simTime=performance.now()-start-stats.physicsTime;
    return due;
  }

  beginNetwork(local,animations,meshNames) {
    this.localSlot=local;
    this.tickAnimator=new SpartanAnimator(this.skin,animations);
    this.tickPoses=[];
    this.meshNames=meshNames;
  }

  update(ticks, poses, editing=false, present=true) {
    const {hp,world,wasm,chains} = this;
    const round=wasm.sim_round_start_tick?.() ?? 0;
    if (round!==this.roundStart && round!==0) {
      // Round reset reuses handles, so no stale body can publish back into
      // the new map. Keep the same local slot, shared animator and socket.
      this.resetBodies();
      this.tickAnimator?.states.clear();
      if(this.tickPoses)this.tickPoses.length=0;
    }
    this.roundStart=round;
    const ptr=wasm.sim_render_ptr();
    const header=new Uint32Array(wasm.memory.buffer,ptr,20);
    let f=new Float32Array(wasm.memory.buffer,ptr,header[13]);
    if (this.tickAnimator) {
      // Never feed interpolated display coordinates to a shared physics world.
      // A hitch may run several of these steps between two displayed frames.
      poses=this.tickPoses;
      if (ticks) {
        const rows=wasm.sim_network_unit_rows();
        if (!rows) throw new Error("Missing network physics frame.");
        if (!this.tickFrame || this.tickFrame.length < f.length) this.tickFrame=new Float32Array(f.length);
        this.tickFrame.set(f);
        f=this.tickFrame;
        f.set(new Float32Array(wasm.memory.buffer,rows,header[3]*UNIT_STRIDE),header[4]);
      }
    }
    for (const s of this.surfaces) {
      const active = s.part<0 || f[header[17]+s.part*2]>0;
      if (active === s.active) continue;
      if (active) ok(hp.HP_World_AddBody(world,s.body,true));
      else ok(hp.HP_World_RemoveBody(world,s.body));
      s.active=active;
    }
    for (let i=0; i<header[3]; i++) {
      const o=header[4]+i*UNIT_STRIDE;
      if (f[o+8]>0) {
        if (chains.has(i)) {
          this.remains.add(chains.get(i));
          chains.delete(i);
        }
      } else if (!chains.has(i) && poses[i]?.nodeMatrices) {
        const chain=new BodyChain(this,f,o,poses[i]);
        chain.unit=i;
        chain.corpseId=this.nextCorpseId++;
        chain.color=f[o+7];
        chain.team=f[o+6];
        chain.expires=header[14]+wasm.sim_corpse_ticks(true);
        chains.set(i,chain);
        this.corpses.set(chain.corpseId,chain);
      }
    }
    for (const old of this.remains) {
      if (old.expires<=header[14]) {
        old.remove(hp,world);
        this.remains.delete(old);
        this.corpses.delete(old.corpseId);
      }
    }
    const movements=ticks>0 ? this.syncPlayers(header,f) : [];
    if (ticks>0) {
      this.syncVehicles(header,f);
      this.syncPickups(header,f,poses);
      // Keep the previous living grip through drop/death, then pose this tick
      // for the next release. The render animator advances independently.
      if (this.tickAnimator) for(let i=0;i<header[3];i++) {
        const o=header[4]+i*UNIT_STRIDE;
        if (!f[o+8]) { this.tickAnimator.states.delete(i); continue; }
        if (f[o+9]>=0) poses[i]=this.tickAnimator.evaluateUnit(i,unitAnimationState(f,o,this.meshNames),STEP);
      }
      // The previous proxy list may include objects that were destroyed
      // this tick. Never submit their queued impulses to a recycled body.
      this.applyImpulses(header[14]);
    }
    const bodies=[...chains.values(),...this.remains];
    let touching;
    for (let t=0; t<ticks; t++) {
      this.collectFields();
      for (const chain of bodies) {
        chain.limbMotors.step(header[14]-ticks+1+t,{airborneContact:chain.contactState[6]!==0});
        for(const part of chain.parts) this.applyField(part);
      }
      for (const [id,part] of this.loose) if(id!==0) this.applyField(part);
      for (const [id,part] of this.vehicles) if(id!==0 && !part.fixed) this.applyField(part);
      for(let step=1;step<=SUBSTEPS;step++) {
        const fraction=(t+step/SUBSTEPS)/ticks;
        for(const [actor,origin,[goal,orientation]] of movements) {
          const pos=origin.map((x,i)=>x+(goal[i]-x)*fraction);
          ok(hp.HP_Body_SetTargetQTransform(actor,[pos,orientation]));
        }
        ok(hp.HP_World_Step(world,STEP/SUBSTEPS));
      }
      touching=this.readContacts(bodies);
      for (const chain of bodies) chain.advance(hp);
      for (const p of this.vehicles.values()) {
        if(p.fixed) continue;
        p.previous=p.current;
        p.current=readPose(hp,p.body);
      }
      for (const part of this.loose.values()) {
        part.previous=part.current;
        part.current=readPose(hp,part.body);
      }
    }
    const alpha = wasm.sim_display_fraction();
    if (editing && ticks>0) {
      this.publishEditorBodies(this.loose);
      this.publishEditorBodies(this.vehicles);
    }
    for (const p of this.loose.values()) sampleRigid(p.mat,p.previous,p.current,alpha);
    for (const chain of bodies) {
      const p=chain.sample(alpha);
      if (chain===chains.get(this.localSlot ?? 0)) wasm.sim_dead_camera_focus(p[12],p[13],p[14]);
    }
    if (ticks>0 && !editing) {
      this.dynamic.length=0;
      wasm.sim_clear_dynamic();
      for (const chain of bodies) {
        if (chain.corpseId) {
          const s=sampleCorpseSnapshot(hp,chain,chain.corpseId);
          wasm.sim_add_corpse(
            s.corpseId,s.team,...s.pelvisCom,...s.pelvisVel,
            ...s.bodyMarkerPos,...s.bodyMarkerUp,...s.boundsMin,...s.boundsMax,
            s.atRest?1:0,s.hasContacts?1:0,s.anyActive?1:0,s.relaxationState,s.rigidBodyCount,
          );
        }
        for(const part of chain.parts) this.publishPart(part,chain.corpseId ?? 0);
      }
      for (const [id,p] of this.loose) {
        if (p.clothVelocity) p.clothVelocity=worldUnits(ok(hp.HP_Body_GetLinearVelocity(p.body)));
        if (wasm.sim_update_pickup(id,...p.current[0])) this.publishPart(p);
      }
      this.publishVehicles(touching);
    }
    if (!present) return;
    for(const p of this.vehicles.values()) {
      sampleRigid(p.mat,p.previous,p.current,alpha);
    }
    if(!editing) wasm.sim_vehicle_camera();
  }

  reset() {
    this.localSlot=0;
    this.tickAnimator=this.tickPoses=this.tickFrame=this.meshNames=null;
    this.roundStart=0;
    this.resetBodies();
  }

  resetBodies() {
    this.nextCorpseId=1;
    this.dynamic.length=0;
    this.wasm.sim_clear_dynamic();
    for (const player of this.players.values()) {
      ok(this.hp.HP_World_RemoveBody(this.world,player));
      ok(this.hp.HP_Body_Release(player));
    }
    this.players.clear();
    for (const part of this.loose.values()) this.removePart(part);
    this.loose.clear();
    for (const part of this.vehicles.values()) this.removePart(part);
    this.vehicles.clear();
    for (const chain of this.remains) chain.remove(this.hp,this.world);
    this.remains.clear();
    this.corpses.clear();
    for (const chain of this.chains.values()) chain.remove(this.hp,this.world);
    this.chains.clear();
  }

  dispose() {
    this.reset();
    const {hp,world}=this;
    for (const {active,body} of this.surfaces) {
      if (active) ok(hp.HP_World_RemoveBody(world,body));
      ok(hp.HP_Body_Release(body));
    }
    for (const shape of this.shapes) if (shape) ok(hp.HP_Shape_Release(shape));
    for (const shape of this.itemShapes.values()) ok(hp.HP_Shape_Release(shape));
    this.itemShapes.clear();
    for (const shape of this.vehicleShapes.values()) ok(hp.HP_Shape_Release(shape));
    this.vehicleShapes.clear();
    for (const [shape] of this.phantoms) ok(hp.HP_Shape_Release(shape));
    ok(hp.HP_QueryCollector_Release(this.phantomCollector));
    ok(hp.HP_Shape_Release(this.capsule));
    ok(hp.HP_World_Release(world));
  }
}
