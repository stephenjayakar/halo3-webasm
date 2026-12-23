// Match-level verification of the shipping WASM, including the WebSocket
// framing, the original multiplayer clocks and the browser's Havok callback.
// Compare tick endpoints, never a camera rendered at another client's rate.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {frame,hud,json,bytes,loadSim,buffer} from "./wasm_test.mjs";
import {MatchLink,createCode,roomCode,simulationRevision} from "../web/src/network.js";
import {PhysicsHost} from "../web/src/havok.js";
import {parseSpartanAnims,parseSpartanSkin,PICKUP_STRIDE,PROJECTILE_STRIDE,UNIT_STRIDE} from "../web/src/packs.js";
import {BTN} from "../web/src/input.js";
import {floor} from "./vehicle_fixture.mjs";
import {approach} from "./vehicle_approach.mjs";

const meta=json("spartan_anims.json");
const skin=parseSpartanSkin(buffer("spartan_skin.bin"));
const anims=await parseSpartanAnims(buffer("spartan_anims.bin"),meta);
const ragdoll={...json("ragdoll.json"),vehicles:json("vehicles.json").classes};
const meshNames=new Map();
for(const [name,info] of Object.entries(json("models_manifest.json").models)) {
  if(!meshNames.has(info.mesh)||!name.endsWith("_equipment"))meshNames.set(info.mesh,name);
}

for(let i=0;i<256;i++) {
  const code=createCode();
  assert.equal(code.length,5);
  assert.equal(roomCode("https://example.invalid/#join="+code.toLowerCase()),code);
  assert.equal(roomCode(code.slice(0,2)+"-"+code.slice(2)),code);
}
for(const bad of ["","12345","Aaa00","A!ABB","ACDE","A".repeat(6),"A".repeat(8)])assert.equal(roomCode(bad),"");
const version=await simulationRevision(["abc",new Uint8Array([1,2,3])]);
assert.equal(version.length,64);
assert.notEqual(version,await simulationRevision(["abc",new Uint8Array([3,2,1])]));

function capture(s,physics,index) {
  const h=frame(s).h;
  const n=h[3];
  const rows=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),n*UNIT_STRIDE).slice();
  for(let i=0;i<n;i++) {
    const k=i*UNIT_STRIDE+16;
    assert.equal(rows[k],Number(index===i),"local camera flag");
    rows[k]=0;
  }
  const bodies=[
    ...Array.from(physics.vehicles.values(),p=>p.current),
    ...Array.from(physics.loose.values(),p=>p.current),
    ...Array.from(physics.corpses.values(),c=>c.parts.map(p=>p.current)),
  ];
  return {rows,digest:createHash("sha256").update(rows).update(JSON.stringify(bodies)).digest("hex")};
}

async function play({map,mode,bots,count=2,level,collision,duration,control,sample,present,rules,delay=0,jitter=.5,hz=[120,60],outage=0,interrupted="both",drain=0,expectedPause=0,teams,finished}) {
  const roster=Array.from({length:bots+count},(_,i)=>({team:teams?.[i]??([1,6].includes(mode)?i%2:-1),bot:i>=count}));
  const names=roster.map((_,i)=>"Player "+(i+1));
  const states=new Map(), pipes=[];
  let now=0, compared=0, maxLag=0, deliveries=0, maxQueue=0;
  const nodes=await Promise.all(Array.from({length:count},async(_,i)=>{
    const s=await loadSim(map,1,0,5000+i,level,collision);
    const link=new MatchLink(s,{match:143,seed:12897,local:i,roster,settings:{mode,rules}},names,packet=>{
      for(let target=0;target<count;target++) {
        if((target===0)===(i===0))continue;
        const previous=pipes.findLast(p=>p.to===target&&p.from===i)?.at ?? 0;
        // Ordered delivery. Vary latency but never let the next packet overtake this one.
        // Tests with greater than five ticks of one-way latency can also
      // check recovery by returning to a clear path at the end of the run.
      const lag=drain && now>=duration-drain ? 0 : delay*(1+jitter*Math.sin(3+deliveries++*7));
      let at=Math.max(previous,now+lag);
        if(outage && now>1500 && now<1500+outage &&
           (interrupted==="both" || interrupted===(i?"up":"down")))at=Math.max(at,1500+outage);
        pipes.push({to:target,from:i,at,packet});
      }
    });
    const v=hud(s);
    assert.equal(v.local_index,i);
    assert.equal(v.scoreboard.filter(p=>p.is_local)[0].name,names[i]);
    assert.equal(v.scoreboard.length,roster.length);
    const physics=await PhysicsHost.init(s,skin,ragdoll,{wasmBinary:bytes("havok/HavokPhysics.wasm")});
    physics.beginNetwork(i,anims,meshNames);
    const update=physics.update.bind(physics);
    physics.update=(...args)=>{
      update(...args);
      if(!args[0])return;
      const tick=frame(s).h[14];
      const current=capture(s,physics,i);
      if(i===0) {
        states.set(tick,current);
        states.delete(tick-160);
      } else {
        const expected=states.get(tick);
        assert(expected,"guest advanced beyond authority");
        if(expected.digest!==current.digest) {
          const mismatches=Array.from(current.rows.entries()).filter(([j,x])=>x!==expected.rows[j]).slice(0,4);
          assert.fail(map+" guest "+i+" diverged at tick "+tick+" "+
            (mismatches.length?mismatches.map(([j,x])=>j+"="+x+"/"+expected.rows[j]):"in rigid body state"));
        }
        compared++;
      }
      sample?.(i,tick,s,current.rows,physics);
    };
    return {s,link,physics,index:i,next:0,hz:hz[i%hz.length]};
  }));
  try {
    for(const {link} of nodes) {
      assert(!link.receive(new ArrayBuffer(6)));
      assert(!link.receive(new ArrayBuffer(4097)));
      const stale=new DataView(new ArrayBuffer(10));
      stale.setUint8(0,link.slot?2:1);
      stale.setUint32(2,142,true);
      assert(!link.receive(stale.buffer));
    }
    while(now<duration && !finished?.()) {
      now=Math.min(...nodes.map(n=>n.next));
      for(let i=0;i<pipes.length;) {
        if(pipes[i].at>now) {i++;continue;}
        const {to,from,packet}=pipes.splice(i,1)[0];
        const link=nodes[to].link;
        assert(link.receive(packet),"rejected packet from "+from+" at "+now);
        maxQueue=Math.max(link.queued,maxQueue);
      }
      for(const n of nodes) {
        if(n.next>now)continue;
        const {index:i,s,link,physics}=n;
        const [forward=0,right=0,yaw=0,pitch=0,buttons=0,grenade=0]=control(i,now,s);
        // An attempted developer grant must never be applied, even by the host.
        s.sim_set_player_input(forward,right,yaw,pitch,buttons,grenade,17,6);
        link.input(Math.round(now));
        physics.step(1/n.hz,[],null,link);
        present?.(i,now,s,link);
        n.next+=1000/n.hz;
        assert(!link.failed,"sync error on "+map+" at "+now+"ms, slot "+i);
      }
      const ticks=nodes.map(x=>frame(x.s).h[14]);
      maxLag=Math.max(maxLag,Math.max(...ticks)-Math.min(...ticks));
    }
    const ticks=nodes.map(x=>frame(x.s).h[14]);
    assert(Math.min(...ticks)>(now-expectedPause)*.025,"unexpected simulation stall "+ticks);
    assert(compared>=Math.min(...ticks)*(count-1));
    assert(Math.max(...ticks)-Math.min(...ticks)<6,"did not catch up "+ticks);
    for(const {link} of nodes)assert.equal(link.rejected,0);
    console.log("PASS",map,mode,"players",count,"bots",bots,"rates",hz,"ticks",ticks,
      "compared",compared,"peak queued",maxQueue,"max lag",maxLag);
    return nodes.map(({s})=>hud(s));
  } finally {
    for(const n of nodes){n.link.close();n.physics.dispose();}
  }
}

// Compare visual response time and the accepted authoritative action separately.
if(process.argv.includes("--latency")){
  const level=json("valhalla_meta.json");
  const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point",yaw:0};
  level.spawns=[{...spawn,position:[-4,-3,.02]},{...spawn,position:[-4,3,.02]}];
  for(const k of ["weapons","vehicles","crates","equipment","lifts"])level[k]=[];
  level.kill_drop_top_z=-30;
  for(const delay of [0,25,50,85]){
    const t0=1100, t1=2100, samples=[[],[]];
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:3400,hz:[120,120],
      delay,jitter:0,
      control:(i,t)=>t>=t0&&t<t1 ? [1,0,.12,0,t<t0+80?BTN.FIRE_PRIMARY:0] : [],
      present(i,t,s){
        const {cam,h,f,u}=frame(s);
        const r=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE),index=i*UNIT_STRIDE;
        samples[i].push({t,tick:h[14],x:cam[0],y:cam[1],yaw:cam[3],recoil:cam[8],auth:r[index],fires:r[index+25],
          shown:f[u+index+25],mag:f[u+index+17], audio:hud(s).audio_events.filter(e=>e.source_id===2*i).map(e=>e.key)});
      }});
    const report=samples.map(rows=>{
      const base=rows.findLast(r=>r.t<t0);
      const start=rows.find(r=>r.t>=t0).t;
      const lag=(key,eps=.00001)=>Math.round((rows.find(r=>r.t>=t0&&Math.abs(r[key]-base[key])>eps)?.t??NaN)-start);
      const maxStep=Math.max(...rows.slice(1).map((r,i)=>r.t>=t0?Math.abs(r.x-rows[i].x):0));
      const end=rows.at(-1);
      if (process.env.TRACE_INPUT) console.log(rows.filter(r=>r.t>1030&&r.t<2500 && (r.audio.length || r.tick!==rows[rows.indexOf(r)-1].tick)).map(r=>[Math.round(r.t),r.tick,r.x.toFixed(3),r.auth.toFixed(3),r.shown,r.fires,r.mag,r.audio.join(",")].join(" ")).join("\n"));
      assert(Math.abs(end.auth-end.x)<.02,JSON.stringify(end));
      return {turn:lag("yaw"),move:lag("x"),body:lag("auth"),kick:lag("recoil"),shot:lag("fires"),shown:lag("shown"),sounds:rows.flatMap(r=>r.audio),maxStep:+maxStep.toFixed(4)};
    });
    // The view and gun react in one 30 Hz step, while damage still waits
    // for an accepted update. A second sound on receipt would echo here.
    for(const r of report) {
      assert(r.turn===0 && r.move<=34 && r.kick<=34 && r.shown<=34,JSON.stringify(r));
      assert.equal(r.sounds.filter(s=>s==="assault_rifle_fire").length,1);
    }
    if(delay>=25)assert(report[1].shot>report[1].shown && report[1].body>report[1].move);
    console.log("LATENCY_MS",delay*2,JSON.stringify(report));
  }
  process.exit(0);
}

if (process.argv.includes("--scope-delay")) {
  const level=json("valhalla_meta.json");
  const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point",yaw:0};
  level.spawns=[{...spawn,position:[-4,-3,.02]},{...spawn,position:[-4,3,.02]}];
  for(const k of ["weapons","vehicles","crates","equipment","lifts"])level[k]=[];
  level.kill_drop_top_z=-30;
  for(const mode of [0,6]){
    const samples=[[],[]];
    await play({map:"valhalla",mode,bots:0,level,collision:floor(),duration:3900,hz:[120,144],
      delay:70,jitter:.5,
      control:(i,t)=>[0,0,0,0,((t>=1120&&t<1180)||(t>=1750&&t<1800)||(t>=2370&&t<2382)||(t>=3070&&t<3110))?BTN.ZOOM:0],
      present(i,t,s){
        const {cam,h}=frame(s);
        const tick=h[14],level=cam[6];
        const result=hud(s);
        const audio=result.audio_events.map(e=>e.key);
        const previous=samples[i].at(-1);
        if (level!==previous?.level||audio.length)samples[i].push({t:Math.round(t),tick,level,audio});
      }});
    for (const events of samples) {
      const times=[1120,1750,2370,3070];
      assert.deepEqual(events.map(e=>e.level),[-1,0,-1,0,-1]);
      for(const [i,e] of events.slice(1).entries()) {
        const state=i%2?"out":"in";
        assert(e.t-times[i] <= 35 && e.t>=times[i]);
        assert.deepEqual(e.audio,[mode===0?"binocs_"+state+"_click":"zoom/battle_rifle/"+state]);
      }
    }
    console.log("SCOPE",mode,JSON.stringify(samples));
  }
  // The secondary barrel holds the weapon at full heat without firing
  // the unzoom request until all five beam updates have completed.
  for(const jitter of [0, .6]) {
    const frames=[];
    await play({map:"valhalla",mode:0,bots:0,level:shootingRange(),collision:floor(),
      duration:5000,hz:[120,144],delay:85,jitter,
      rules:{version:1,name:"Scoped laser",changes:[[52,16]]},
      control:(i,t)=>i ? [0,0,0,0,t>=1050 && t<1110 ? BTN.ZOOM : t>=1300 && t<3890 ? BTN.FIRE_PRIMARY : 0]:[],
      present(i,t,s){
        if (!i || t<1000) return;
        const {cam,h,f,u}=frame(s),o=u+UNIT_STRIDE;
        const local=hud(s);
        const rows=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        let flash=0;
        for(let j=0;j<h[11];j++) {
          const k=h[12]+j*13;
          if(f[k+12]===3 && f[k+11]===1) flash++;
        }
        frames.push({time:Math.round(t),seq:f[o+25],confirmed:rows[UNIT_STRIDE+25],
          zoom:cam[6],flash,audio:local.audio_events.map(e=>e.key)});
      }});
    const shot=frames.find(x=>x.seq>0);
    const confirmed=frames.find(x=>x.confirmed>0);
    const transitions=frames.filter((f,j)=>f.zoom!==frames[j-1]?.zoom);
    console.log("SCOPED_LASER",JSON.stringify({jitter,shot,confirmed,transitions}));
    assert.deepEqual(transitions.map(r=>r.zoom),[-1,0,-1]);
    assert(shot.time<confirmed.time && shot.zoom===0);
    assert(transitions[2].time-shot.time>=5*1000/30-8);
    assert.equal(frames.filter(x=>x.zoom>=0&&x.flash>0).length,0);
    assert.deepEqual(frames.flatMap(x=>x.audio).filter(key=>key.startsWith("zoom/")),
      ["zoom/spartan_laser/in","zoom/spartan_laser/out"]);
  }
  process.exit(0);
}

// Controlled sight lines for delayed-shot and sustained-fire room tests.
function shootingRange() {
  const level=json("valhalla_meta.json");
  const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point",yaw:0};
  level.spawns=[{...spawn,position:[-4,-3,.02]},{...spawn,position:[-4,3,.02]}];
  for(const k of ["weapons","vehicles","crates","equipment","lifts","multiplayer_objects","object_colliders","safe_zones","kill_zones"])level[k]=[];
  level.kill_drop_top_z=-30;
  return level;
}

if (process.argv.includes("--shot-delay")) {
  const level=shootingRange();
  // Single rounds, both Plasma Pistol barrels, targeting and firing the
  // Spartan Laser, jittered automatic fire, then two confirmed hits.
  for(const [weapon,hold=60,hz=120,jitter=0,aim=false] of [
    [1],[0],[8],[2],[4],[7],[10],[12],[11],[13],[16],[16,2650],[2,1900],
    [1,1250,144,.6],[8,580,60,.55],[12,60,120,0,true],[11,60,120,0,true]
  ]) {
    const rules={version:1,name:"Prediction",changes:[[52,weapon]]};
    const sides=[[],[]];
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:2750+hold,hz:[120,hz],delay:85,jitter,rules,
      control:(i,t)=>i ? [0,0,aim?-Math.PI/2:0,aim?-.035:0,(t>=1100&&t<1100+hold)?BTN.FIRE_PRIMARY:0]:[],
      present(i,t,s){
        if(t<1000)return;
        const {f,u,h}=frame(s),o=u+UNIT_STRIDE;
        const r=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        const x={shot:f[o+25],confirmed:r[UNIT_STRIDE+25],rounds:h[7],first:0,flash:0,ray:0,hit: +(f[u+11]<1||!f[u+8])};
        for(let j=0;j<h[7];j++)if(f[h[8]+j*PROJECTILE_STRIDE+15]===3)x.first++;
        for(let j=0;j<h[11];j++) {
          const k=h[12]+j*13;
          if(f[k+12]===3) {
            const kind=f[k+11];
            x.flash+=+(kind===1);
            x.ray+=+(kind===0||kind===6);
          }
        }
        sides[i].push({t:Math.round(t-1100),...x,tag:hud(s).weapon.id});
      }
    });
    const stats=frames=>{
      const start=k=>frames.find(f=>f[k])?.t;
      const count=k=>frames.reduce((n,f,i)=>n+Math.max(0,f[k]-(frames[i-1]?.[k]||0)),0);
      return {hit:start("hit"),shot:start("shot"),host:start("confirmed"),flash:start("flash"),
        ray:start("ray"),rounds:start("rounds"),first:start("first"),rays:count("ray"),launches:count("first")};
    };
    const [host,guest]=sides.map(stats);
    const name=sides[1][0].tag;
    const visual=guest.first??guest.ray;
    console.log("SHOT",JSON.stringify({weapon,hold,hz,aim,name,guest,host}));
    if(weapon===10 || (weapon===2 && hold>1000)) {
      // These two use a replicated barrel. A local flash is allowed but
      // creating a local missile would result in two apparent launches.
      assert(guest.host>guest.flash && guest.first===guest.host,name);
    } else if (weapon===16) {
      assert(guest.ray>=0 && guest.ray<=34,name);
      if(hold>1000)assert(guest.shot<guest.host);
    } else {
      assert(guest.shot>=0 && guest.shot<guest.host,name);
      assert.equal(visual,guest.shot,name+" first shot");
      assert.equal(guest.flash,guest.shot,name+" muzzle");
    }
    if(aim) {
      assert.equal(guest.hit,guest.host,name+" never apply speculative damage");
      assert(guest.hit>guest.ray && guest.hit>host.hit);
    }
    assert.equal(guest.rays,host.rays,name+" tracer count");
    assert.equal(guest.launches,host.launches,name+" launch count");
    assert.equal(guest.launches+guest.rays>0,true);
    if(weapon===11)assert.equal(guest.rays,15);
  }
  process.exit(0);
}

if (process.argv.includes("--ammo-delay")) {
  const level=shootingRange();
  for(const [weapon,delay,jitter,hz] of [
    [1,115,.8,60], [1,90,.8,90], [1,115,.4,120], [1,115,.8,240],
    [0,50,.8,45], [7,90,.55,120], [11,70,.45,60], [4,70,.6,90], [2,90,.5,120]
  ]) {
    const rules={version:1,name:"Prediction",changes:[[52,weapon]]};
    const samples=[];
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:7900,drain:500,hz:[90,hz],
      delay,jitter,rules,
      control:(i,t)=>i ? [t>=1080&&t<3390?1:0,0,0,0,
        ((t>=1080&&t<3390&&(weapon===1 || weapon===4 || weapon===2 || t%625<170))?BTN.FIRE_PRIMARY:0) |
        (t>=4050 && t<4290 && weapon!==2 ? BTN.RELOAD:0)]:[],
      present(i,t,s){
        if(!i)return;
        const {f,u}=frame(s),o=u+UNIT_STRIDE, w=hud(s).weapon;
        const r=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        samples.push({t,alive:f[o+8],x:f[o],mag:f[o+17],battery:w.battery,authoritative:r[UNIT_STRIDE+17],shots:r[UNIT_STRIDE+25],
          shown:f[o+25],tag:w.id,display:w.mag});
      }
    });
    const active=samples.filter(r=>r.t>=1080&&r.t<4000);
    const gained=active.filter((r,i)=>i && r.mag>active[i-1].mag);
    const released=samples.find(r=>r.t>=3950), end=samples.at(-1);
    const result={weapon,delay,jitter,hz,tag:end.tag,shots:end.shots,seen:end.shown,
      alive:samples.every(r=>r.alive===1),x:end.x,start:samples[0].mag,released:released.mag,final:end.mag,host:end.authoritative,
      battery:end.battery,corrections:gained.length};
    console.log("AMMO",JSON.stringify(result));
    assert(result.alive && result.shots>0);
    assert.equal(result.seen,result.shots);
    assert.equal(result.corrections,0,"replay gave the guest back an unspent round");
    assert.equal(result.final,result.host);
    if (weapon===2) {
      assert(result.battery>0 && result.battery<1);
      for(const [i,r] of active.entries()) {
        if(i)assert(r.battery<=active[i-1].battery,"charging increased battery");
      }
    } else {
      assert(result.released<result.start && result.final===result.start,"reload failed");
      assert(active.every(r=>r.mag===r.display),"HUD diverged from displayed weapon");
    }
    if(process.env.TRACE_AMMO)console.log(samples.filter((r,i)=>!i||r.mag!==samples[i-1].mag||r.shown!==samples[i-1].shown)
      .map(r=>[Math.round(r.t),r.mag,r.authoritative,r.shots,r.shown,r.display].join("/")).join(" "));
  }
  process.exit(0);
}

// Check the other player's interpolated pose in both directions as well as
// the local, predicted camera. During stable movement, a delayed update can
// hold the last pose, but should never make the player move backwards.
async function remoteMotion(level,hz,delay,jitter) {
  const frames=[[],[]];
  await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:4900,drain:500,
    hz:[90,hz],delay,jitter,
    control:(i,t)=>[t>=500 && t<4100 ? 1 : 0,0,0,0,0],
    present(i,t,s){
      if(t<1200 || t>=4050)return;
      const {f,u}=frame(s);
      frames[i].push({t,x:f[u+(1-i)*UNIT_STRIDE]});
    }});
  const stats=rows=>{
    let held=0,freeze=0,min=Infinity,max=-Infinity;
    for(let i=1;i<rows.length;i++){
      const dt=rows[i].t-rows[i-1].t;
      const speed=(rows[i].x-rows[i-1].x)*1000/dt;
      min=Math.min(min,speed);
      max=Math.max(max,speed);
      held=Math.abs(speed)<.01 ? held+dt : 0;
      freeze=Math.max(freeze,held);
    }
    const mean=(rows.at(-1).x-rows[0].x)*1000/(rows.at(-1).t-rows[0].t);
    return {min,max,mean,freeze};
  };
  const [host,guest]=frames.map(stats);
  const report=JSON.stringify({hz,delay,jitter,host,guest});
  console.log("REMOTE",report);
  assert(host.mean>0 && host.min>0,"host lost remote motion "+report);
  assert(guest.min>=0,"guest saw backwards motion "+report);
  assert(guest.freeze<1000/30,"remote pose held for a game tick "+report);
  assert(Math.abs(host.mean-guest.mean)<.02,"different movement rates "+report);
  if(!jitter)assert.equal(guest.freeze,0,report);
}

if (process.argv.includes("--motion-delay") || process.argv.includes("--remote-motion")) {
  const level=shootingRange();
  const grid=process.argv.includes("--grid");
  // Alternate a sustained run under fire with a reversal and a stop.
  // These cases previously turned a bundled receipt into a backward step.
  const cases=grid?[30,45,60,90,120,144,240].flatMap(hz=>
    [0,.4,.8].flatMap(jitter=>[25,50,70,90,115].map(delay=>[hz,delay,jitter]))):
    [[45,50,.8],[60,50,.8],[144,25,.8],[60,115,.8],[90,90,.8],[90,115,.8],[90,50,0],[90,115,0],[144,115,.4],[240,50,0]];
  for(const [hz,delay,jitter] of cases) {
    if(process.argv.includes("--remote-motion")) {
      await remoteMotion(level,hz,delay,jitter);
      continue;
    }
    const frames=[];
    // One-way jitter reaches 207 ms, longer than the catch-up check's
    // five-tick allowance. Measure first, then drain all delayed traffic.
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:7360,drain:500,hz:[90,hz],
      delay,jitter,
      control:(i,t)=>!i?[]:t>=1080&&t<3390 ? [1,0,0,0,BTN.FIRE_PRIMARY]:
        t>=4530&&t<5150 ? [1,0,0,0,0]:t>=5150&&t<5740 ? [-1,0,0,0,0]:[],
      present(i,t,s) {
        if (!i)return;
        const {f,u,cam}=frame(s);
        const auth=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        frames.push({t,x:cam[0],mag:f[u+UNIT_STRIDE+17],shown:f[u+UNIT_STRIDE+25],
          accepted:auth[UNIT_STRIDE+25],position:auth[UNIT_STRIDE],rounds:auth[UNIT_STRIDE+17]});
      }
    });
    const steps=frames.slice(1).map((f,i)=>({t:f.t,v:(f.x-frames[i].x)*hz,gain:f.mag>frames[i].mag}));
    const run=steps.filter(f=>f.t>1220 && f.t<3240);
    const min=Math.min(...run.map(f=>f.v)),max=Math.max(...run.map(f=>f.v));
    // Timings include 30 Hz motor acceleration and one display interval.
    // Reject a false turn where an older command pushes the view forward again.
    const turn=steps.filter(f=>f.t>=5150&&f.t<5700);
    const response=turn.find(f=>f.v<2)?.t-5150;
    const reversal=turn.find(f=>f.v<0)?.t-5150;
    const lastForward=turn.findLastIndex(f=>f.v>.001);
    const stable=turn.find((f,i)=>i>lastForward && f.v<0)?.t-5150;
    const settled=frames.find(f=>f.t>4450),end=frames.findLast(f=>f.t<6860);
    const corrections=steps.filter(f=>f.t<4490&&f.gain).length;
    const err=Math.max(...[settled,end,frames.at(-1)].map(f=>Math.abs(f.position-f.x)));
    const result={hz,delay,jitter,min,max,response,reversal,stable,err,corrections,
      shown:end.shown,accepted:end.accepted,rounds:end.rounds,mag:end.mag};
    const report=JSON.stringify(result);
    console.log("MOTION",report);
    assert(min>0,"held forward stalled or reversed "+report);
    assert(response<=1000/30+1000/hz+.01,"turn input delayed "+report);
    assert(stable<=8*1000/30+1000/hz+.01,"direction corrected too late "+report);
    assert(err<.001,"camera did not settle at the host position "+report);
    assert.equal(end.mag,end.rounds,"unconfirmed magazine "+report);
    assert(end.shown>=end.accepted && end.shown<=end.accepted+1,report);
    // A final trigger sampled across a tick boundary can be rejected
    // after release. An echoed confirmation must never add another round.
    assert.equal(corrections,end.shown-end.accepted,report);
  }
  process.exit(0);
}

if (process.argv.includes("--interruption")) {
  const level=json("valhalla_meta.json");
  const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point",yaw:0};
  level.spawns=[{...spawn,position:[-4,-3,.02]},{...spawn,position:[-4,3,.02]}];
  for(const k of ["weapons","vehicles","crates","equipment","lifts"]) level[k]=[];
  level.kill_drop_top_z=-30;
  // With only the upstream path interrupted the guest still receives
  // ordered updates, all derived from the last accepted held command.
  // They spend the host's window, not a fresh window per received packet.
  for(const interrupted of ["both","up","down"]) for(const held of [false,true]) for(const outage of [500,1300,2800,5200]){
    const samples=[], recovery=1500+outage, move=recovery+1350;
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:move+3600,hz:[90,120],
      // The synchronous world stops advancing after its unacknowledged update limit.
      delay:50,jitter:.45,outage,interrupted,expectedPause:outage,
      control:(i,t)=>i? held&&t>=1080&&t<recovery+200?[1,0,0,0,BTN.FIRE_PRIMARY]:
        [t>=move && t<move+730?1:0,0,0,0,t>=move+250 && t<move+320?BTN.FIRE_PRIMARY:0]:[],
      present(i,t,s){
        if(!i)return;
        const {cam,h,f,u}=frame(s),o=u+UNIT_STRIDE;
        const r=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        samples.push({t,tick:h[14],x:cam[0],shown:f[o+25],mag:f[o+17],host:r[UNIT_STRIDE+25],auth:r[UNIT_STRIDE],audio:hud(s).audio_events.filter(e=>e.source_id===2).map(e=>e.key)});
      }});
    const final=samples.at(-1);
    const start=samples.find(r=>r.t>=move);
    const first=samples.find(r=>r.t>=move&&Math.abs(r.x-start.x)>.0001);
    const result={interrupted,held,outage, ticks:final.tick, movement:Math.round((first?.t??Infinity)-start.t),
      shot:Math.round(samples.find(r=>r.t>=move && r.shown!==start.shown)?.t-move-250),
      start:[start.shown,start.host,start.mag],auth:Math.round(samples.find(r=>r.t>=move && r.host!==start.host)?.t-move-250),
      fresh:samples.filter(r=>r.t>=move).flatMap(r=>r.audio).filter(k=>k.endsWith('_fire')).length,
      final:Math.abs(final.x-final.auth),shots:final.host,display:final.shown,
      audio:samples.flatMap(r=>r.audio).filter(k=>k.endsWith('_fire')).length,
      ahead:Math.max(...samples.map(r=>r.x-r.auth))};
    console.log("INTERRUPTION",JSON.stringify(result));
    assert(result.final<.001);
    // A stopped host cannot accept extra steps. These replays also check
    // that the next press is heard once and has a new animation.
    assert.equal(start.mag,32-start.host);
    assert.equal(final.mag,32-final.host);
    assert.equal(result.shots-start.host,1);
    assert.equal(result.display-start.shown,1);
    assert.equal(result.fresh,1);
    assert.equal(result.display,result.audio);
    assert.equal(result.display,result.shots,"feedback beyond host window");
    for (const [j,r] of samples.entries()) {
      if(!j || r.t>=move)continue;
      assert(r.mag<=samples[j-1].mag,"rollback of speculative ammunition");
      assert(r.x>=samples[j-1].x-0.001,"backwards snap after suspended link");
    }
    assert(result.movement<=67 && result.shot<=67 && result.auth>result.shot);
  }
  process.exit(0);
}

if(process.argv.includes("--jitter")){
  const analog=process.argv.includes("--analog");
  const level=json("valhalla_meta.json");
  const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point",yaw:0};
  level.spawns=[{...spawn,position:[-4,-3,.02]},{...spawn,position:[-4,3,.02]}];
  for(const k of ["weapons","vehicles","crates","equipment","lifts"])level[k]=[];
  level.kill_drop_top_z=-30;
  for(const [delay,jitter,outage,hz] of [[50,0,0,120],[60,.65,0,144],[75,.6,180,60],[65,.7,400,30]]){
    const samples=[];
    await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:7000,hz:[90,hz],
      delay,jitter,outage,
      control:(i,t)=>!i ? [] : [t>=1100&&t<2550?(analog?.73+.12*Math.cos(t*.002):1):t>=3200&&t<4050?-1:0,
        analog&&t>=1100&&t<2550?.28*Math.sin(t*.005):0,analog?.15*Math.sin(t*.003):.12,0,
        (t>=1100&&t<2500?BTN.FIRE_PRIMARY:0) | (t>=2880&&t<3080?BTN.JUMP:0) |
        (t>=3640&&t<3780?BTN.RELOAD:0) | ((t>=5700&&t<5790)||(t>=6350&&t<6450)?BTN.ZOOM:0)],
      present(i,t,s){
        if(!i)return;
        const {cam,h,f,u}=frame(s),o=u+UNIT_STRIDE;
        const r=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
        samples.push({t,tick:h[14],x:cam[0],z:cam[2],show:f[o+25],mag:f[o+17],zoom:cam[6],ago:r[UNIT_STRIDE+25],auth:r[UNIT_STRIDE],reload:f[o+27],audio:hud(s).audio_events.filter(e=>e.source_id===2||e.key.startsWith('binocs_')||e.key.startsWith('zoom/')).map(e=>e.key)});
      }});
    const diffs=samples.slice(1).map((r,j)=>({t:r.t,dx:r.x-samples[j].x, dz:r.z-samples[j].z,dmag:r.mag-samples[j].mag, dshot:r.show-samples[j].show,zoom:r.zoom-samples[j].zoom}));
    const sizes=r=>+(r*hz).toFixed(4);
    const worst=diffs.filter(r=>r.t>=1100&&r.t<2820);
    const last=samples.at(-1);
    const sounds=samples.flatMap(r=>r.audio);
    if(process.env.TRACE_STOP && hz===60) console.log("STOP",samples.filter(r=>r.t>2400&&r.t<3050).map(r=>[Math.round(r.t),r.tick,r.x.toFixed(4),r.auth.toFixed(4),r.z.toFixed(4)].join(" ")).join("\n"));
    const result={hz,delay,jitter,outage,shots:last.ago,display:last.show,audio:sounds.filter(k=>k.endsWith('_fire')).length,zoom:diffs.filter(r=>r.zoom).length,back:sizes(Math.min(...worst.map(r=>r.dx))),peak:sizes(Math.max(...worst.map(r=>r.dx))),drop:diffs.filter(r=>r.t<3600&&r.dmag>0).length,serial:diffs.filter(r=>r.dshot).length,final:Math.abs(last.x-last.auth),other:sounds.filter(k=>!k.endsWith('_fire')&&k!=='footstep')};
    console.log("JITTER",JSON.stringify(result));
    assert.equal(result.shots,14,"accepted shots");
    assert.equal(result.display,result.shots,"shot feedback should not double on receipt");
    assert.equal(result.audio,result.shots,"shot audio agrees with the host");
    assert.equal(result.drop,0,"ammunition cannot reappear between shots");
    assert.equal(result.serial,result.shots);
    assert(result.final<.001,"a released stick converges back to the host");
    for (const key of ["jump","reload"]) assert.equal(result.other.filter(k=>k===key).length,1,key);
    if(process.env.TRACE_INPUT) console.log(samples.filter((r,j)=>r.audio.length || j>0&&(r.mag!==samples[j-1].mag||r.show!==samples[j-1].show||r.zoom!==samples[j-1].zoom)).map(r=>[Math.round(r.t),r.tick,r.x.toFixed(3),r.z.toFixed(3),r.auth.toFixed(3),r.show,r.ago,r.mag,r.zoom,r.audio.join(",")].join(" ")).join("\n"));
  }
  process.exit(0);
}

const script=(i,t)=>[.6*Math.sin(t/880+i),.5*Math.cos(.1*i+t/700),.001*t+i,-.08,
  (t%340<100?BTN.FIRE_PRIMARY:0)|(t%2180<80?BTN.JUMP:0)|
  (t>5400&&t<5550?BTN.THROW_GRENADE:0)|(t>3170&&t<3260?BTN.ZOOM:0)];
await play({map:"guardian",mode:0,bots:3,duration:12500,hz:[120,144],control:script,delay:23,outage:405});
await play({map:"valhalla",mode:1,bots:4,count:4,duration:8400,hz:[60,90,144,30],control:script,delay:42,outage:230});

await play({map:"guardian",mode:0,bots:0,count:8,duration:4200,hz:[60,90,144,30],control:script,delay:24});

const level=json("valhalla_meta.json");
const vehicle=level.vehicles.find(v=>v.id==="warthog");
const spawn={...level.spawns[0],kind:"slayer_initial_spawn_point"};
level.spawns=[{...spawn,position:[-1.7,0,.02],yaw:0},{...spawn,position:[1.7,0,.02],yaw:Math.PI}];
level.weapons=[];level.vehicles=[];level.crates=[];level.equipment=[];level.lifts=[];level.kill_drop_top_z=-30;
// The victim's inventory is released on the authoritative tick. Compare the
// ordered mesh/velocity records, then the moving Havok bodies in capture().
function checkReleases(expected) {
  const first=[null,null];
  return {
    sample(i,s,h) {
      if(first[i])return;
      const {h:header,f}=frame(s), releases=[];
      for(let n=0;n<header[5];n++){
        const o=header[6]+PICKUP_STRIDE*n;
        if((Math.abs(f[o+14])&255)!==1)continue;
        const handle=f[o+10],mesh=f[o+6];
        assert.ok(h.loose.has(handle),"missing released pickup body "+mesh);
        releases.push([handle,mesh,...f.slice(o+11,o+15)]);
      }
      if(releases.length)first[i]=releases;
    },
    finish() {
      assert(first[0] && first[1],"both peers receive the drops");
      assert.deepEqual(first[1],first[0],"same item identities, markers and throws");
      assert.equal(new Set(first[0].map(row=>row[0])).size,expected.length);
      assert.deepEqual(first[0].map(row=>row[1]).sort((x,y)=>x-y),expected.slice().sort((x,y)=>x-y));
    }
  };
}
const models=json("models_manifest.json").models;
const swatDrops=checkReleases([models.battle_rifle.mesh,models.magnum.mesh]);
let dead=0,respawn=0,corpse=false;
const end=await play({map:"valhalla",mode:6,bots:0,level,collision:floor(),duration:8900,hz:[144,45],delay:33,
  control:(i,t)=>[0,0,i?Math.PI:0,0,i&&t>950&&t<2500&&(t%225)<110 ? BTN.FIRE_PRIMARY:0],
  sample(i,tick,s,f,h) {
    assert.equal(meshNames.get(f[9]),"battle_rifle");
    if(!f[8]) {dead ||= tick;corpse ||= h.corpses.size>0;swatDrops.sample(i,s,h);}
    else if(dead && tick>dead+2)respawn ||= tick;
  }});
assert(dead && respawn && corpse,"guest did not score a kill "+JSON.stringify({dead,respawn,corpse}));
assert.deepEqual(end.map(h=>h.scoreboard.find(p=>p.name==="Player 2").score),[1,1]);
swatDrops.finish();
console.log("PASS guest SWAT kill, both weapon drops, corpse and respawn",dead,respawn);
{
  const frag=models.frag_grenade.mesh;
  const slayerDrops=checkReleases([models.assault_rifle.mesh,models.magnum.mesh,frag,frag]);
  await play({map:"valhalla",mode:0,bots:0,level,collision:floor(),duration:5500,hz:[45,144],delay:50,
    control:(i,t)=>[0,0,i?Math.PI:0,0,i&&t>500&&t<4400 ? BTN.FIRE_PRIMARY:0],
    sample(i,tick,s,f,h){if(!f[8])slayerDrops.sample(i,s,h);}
  });
  slayerDrops.finish();
  console.log("PASS two players, FFA Slayer, backpack, grenades and primary");
}

const scriptsEnabled=json("sandbox_common.json").swat.scripts.length===2;
if (scriptsEnabled) {
// Use real player inputs and identical match-start packets on two clients.
// The guest misses no shots. The host fires away from the guest, then tries
// to reload the empty Magnum. Only a kill or a new life restores its round.
let missed=false;
const chamber=await play({map:"valhalla",mode:9,bots:0,level,collision:floor(),duration:12950,hz:[120,45],delay:19,
  control:(i,t)=>i ? [0,0,Math.PI,-.082,t>950&&(t-950)%5420<130?BTN.FIRE_PRIMARY:0] :
    [0,0,Math.PI,0,t>180&&t<330?BTN.FIRE_PRIMARY:t>350&&t<780?BTN.RELOAD:0],
  sample(i,tick,s) {
    const h=hud(s);
    assert.equal(h.player.weapon_id,"magnum");
    if(!i && tick===25)missed=h.player.mag===0;
    if(i && h.score_self && tick%5===0) {
      const b=new Float32Array(s.memory.buffer,s.sim_network_unit_rows(),2*UNIT_STRIDE);
      // The client can already have displayed the following shot.
      // A refunded cartridge stays in the host magazine until acceptance.
      if(h.player.mag!==1) {
        assert.equal(h.player.mag,0);
        assert.equal(h.player.fire_seq,b[UNIT_STRIDE+25]+1);
      }
      assert.equal(b[UNIT_STRIDE+17],1,"one refund per life");
    }
  }});
assert(missed,"empty chamber should stay empty after reload");
for(const h of chamber) {
  assert(h.match_over);
  assert.equal(h.winner_name,"Player 2");
  assert.deepEqual(h.scoreboard.map(p=>[p.player_index,p.score,p.lives,p.out_of_lives]),[[1,3,3,false],[0,0,0,true]]);
}
const advanced=[false,false];
const ladder=await play({map:"valhalla",mode:8,bots:0,level,collision:floor(),duration:5700,hz:[120,45],delay:19,
  control:(i,t)=>[0,0,i?Math.PI:0,i?-.082:0,i&&t>950&&t<4500?BTN.FIRE_PRIMARY:0],
  sample(i,tick,s,f) {
    const weapon=meshNames.get(f[UNIT_STRIDE+9]);
    if(tick<50)assert.equal(weapon,"spartan_laser");
    advanced[i] ||= weapon==="rocket_launcher";
  }});
assert(advanced.every(Boolean),"remote player changed weapons on both peers");
for(const h of ladder) {
  assert.equal(h.round_limit,3);
  assert.equal(h.match_over,false);
  assert.equal(h.scoreboard.find(p=>p.player_index===1).score,1);
}
console.log("PASS guest Gun Game progression, One in the Chamber miss, refunds, elimination and winner");

// At melee range, exercise the real attack and damage path to the script.
// Host stays turned away while guest scores a melee kill with a full chamber.
level.spawns=[{...spawn,position:[-.29,0,.02],yaw:Math.PI},{...spawn,position:[.29,0,.02],yaw:Math.PI}];
const close={map:"valhalla",bots:0,level,collision:floor(),hz:[120,52],delay:20};
const bonus=await play({...close,mode:9,duration:1800,
  control:(i,t)=>[0,0,Math.PI,-.12,i&&t>770&&t<960?BTN.MELEE:0]});
assert.equal(bonus[1].player.mag,2);
assert.equal(bonus[0].lives,2);
// Guest discharges once, then turns away before the host respawns. A strike
// from behind demotes the guest but does not advance the host on the ladder.
const stages=[[],[]];
const demoted=await play({...close,mode:8,duration:15700,
  control:(i,t)=>[0,0,i&&t<5250?Math.PI:0,-.1,i?(t>950&&t<3555?BTN.FIRE_PRIMARY:0):
    (t>9200&&t<9470?BTN.MELEE:0)],
  sample(i,tick,s,f){
    if(!f[UNIT_STRIDE+8])return;
    const w=meshNames.get(f[UNIT_STRIDE+9]);
    if(w!==stages[i].at(-1))stages[i].push(w);
  }});
for(const [i,h] of demoted.entries()) {
  assert.deepEqual(stages[i],["spartan_laser","rocket_launcher","spartan_laser"]);
  assert(h.scoreboard.every(p=>p.kills===1&&p.score===0&&p.tied&&p.engine_rank===0));
}
console.log("PASS melee bonus, live guest demotion, respawn, tied ranks");

}
// One loose item and two players within reach at the same authoritative tick.
// Dispatch the same original held-key input on both machines.
const rifle={...json("valhalla_meta.json").weapons[0],id:"battle_rifle",position:[0,0,.15],rotation:[0,0,0],respawn:30};
const duel={...level,weapons:[rifle],spawns:[{...spawn,position:[-.4,0,.02],yaw:0},{...spawn,position:[.4,0,.02],yaw:Math.PI}]};
for(const human of [-1,1]){
const first=[0,0],prompt=[false,false],weapons=[new Set(),new Set()];
const result=await play({map:"valhalla",mode:0,bots:0,level:duel,collision:floor(),duration:1850,hz:[30,30],delay:0,
  control(i,t,s) {
    // Guest packets arrive at the next host step even at zero delay.
    const down=t-810+(i===1?1000/30:0);
    const elapsed=down>=0&&(human<0||i===human)?Math.round(down):-1;
    const input=s.sim_key_interactions(elapsed,-1,0);
    if(input&BTN.INTERACT_PICKUP && !first[i])first[i]=elapsed;
    return [0,0,i?Math.PI:0,-.55,input];
  },
  sample(i,tick,s,f) {
    const h=hud(s);
    if(tick<24)prompt[i]||=!!h.pickup_prompt;
    weapons[i].add(h.player.weapon_id);
  }});
  assert(prompt.every(Boolean),"both clients should see a prompt before the hold");
  for(const [i,ms] of first.entries()) {
    if(i!==human && human>=0)assert.equal(ms,0);
    else assert(ms>=100&&ms<134,"hold crosses the authored 100 ms threshold");
  }
  assert.equal(weapons.filter(set=>set.has("battle_rifle")).length,1);
  assert.deepEqual(result.map(h=>h.player.weapon_id),human<0?["battle_rifle","assault_rifle"]:["assault_rifle","battle_rifle"]);
}
console.log("PASS one claimant per item and direct guest pickup with original hold gate");

const d=ragdoll.vehicles.find(v=>v.id==="warthog");
const position=[0,0,.35];
level.vehicles=[{...vehicle,position,rotation:[0,0,0]}];
const start=approach(d,d.seats.findIndex(s=>s.driver),position);
level.spawns=[{...spawn,position:[0,12,.02]}, {...spawn,position:start.position}];
const mounted=[false,false];
let travel=0;
await play({map:"valhalla",mode:1,bots:0,level,collision:floor(),duration:5600,hz:[144,60],delay:18,
  control:(i,t)=>i ? [t>1650?.9:0,0,t>1650?0:start.yaw,t>1650?0:start.pitch,
    t<320?BTN.INTERACT_PICKUP:0] : [],
  sample(i,tick,s,f,p) {
    mounted[i] ||= f[UNIT_STRIDE+9]<0;
    if(i===0)travel=Math.max(travel,Math.abs([...p.vehicles.values()][0]?.current[0][0]||0));
  }});
assert(mounted.every(Boolean) && travel>3,"guest could not enter and drive "+JSON.stringify({mounted,travel}));
console.log("PASS guest drove, distance",travel.toFixed(2));

// Both participants request the same driver seat on the same authoritative
// tick. The 30 Hz seat action order must be identical for both local views.
level.spawns=[-.27,.27].map(dx=>({...spawn,position:[start.position[0]+dx,...start.position.slice(1)],yaw:start.yaw}));
for(const allied of [true,false]) {
  const first=[],actions=[new Set(),new Set()];
  const race=await play({map:"valhalla",mode:1,bots:0,level,teams:allied?[0,0]:[0,1],
    collision:floor(),duration:3600,hz:[60,120],delay:3,
    control:(_i,t)=>[0,0,start.yaw,start.pitch,t<120?BTN.INTERACT_PICKUP:0],
    sample(i,tick,s) {
      const v=hud(s).vehicle;
      if(tick===1)first[i]=v;
      if(v)actions[i].add(v.motor_action);
    }});
  assert.equal(first.filter(v=>v?.driver).length,1);
  assert.equal(first[0].label,"warthog_d");
  if(allied) {
    assert(!first[1],"allied driver seat is occupied");
    assert(race[0].vehicle?.driver && !race[1].vehicle);
  } else {
    // An enemy can occupy the linked boarding position. Both are attached to
    // the same parent while only one is the driver. The Warthog ejects both.
    assert.equal(first[1].label,"warthog_b_d");
    assert(actions[1].has(184) && actions[0].has(185),"boarding and ejection");
    assert(race.every(v=>!v.vehicle));
  }
}
console.log("PASS simultaneous seat requests, friendly exclusion and enemy boarding with ejection");

// Two human drivers compete for one gunner. TeamMind favors the closer
// host until the guest holds the horn (mp_bots.cpp, human_honking_vehicle).
const cars=[-3,3].map(y=>[0,y,.35]);
const starts=cars.map(p=>approach(d,0,p));
const convoy={...level,
  vehicles:cars.map(position=>({...vehicle,position,rotation:[0,0,0]})),
  spawns:[...starts.map(x=>({...spawn,...x})),{...spawn,position:[-5,-.4,.02],yaw:0}]};
for (const horn of [-1,1,0]) {
  const joined=[false,false];
  await play({map:"valhalla",mode:1,level:convoy,collision:floor(),bots:1,teams:[0,0,0],
    duration:3900,hz:[60,60],delay:10,
    control:(i,t)=>[0,0,starts[i].yaw,t<230?starts[i].pitch:0,t<140?BTN.INTERACT_PICKUP:i===horn?BTN.FIRE_PRIMARY:0],
    sample(i,tick,s,f) {
      if(tick<90)return;
      const driver=horn===1?1:0;
      assert.equal(f[2*UNIT_STRIDE+9],f[driver*UNIT_STRIDE+9]);
      assert.equal(-1-f[2*UNIT_STRIDE+10],d.seats.findIndex(seat=>seat.gunner&&!seat.driver));
      joined[i]=true;
    }});
  assert(joined.every(Boolean));
}
console.log("PASS guest horn recruited allied bot over nearer host, silent and host controls");

// Longer run with the retail map, ticks, countdowns, physics and bot input.
// Leave the host and guest in the game across both automatic intermissions.
if(scriptsEnabled && process.env.H3_LONG_ROUNDS) {
  for(const mode of [9,8]){
    const n=mode===8?3:1, seen=[new Set(),new Set()], done=new Set();
    const result=await play({map:"guardian",mode,bots:6,hz:[30,36],delay:16,
      duration:mode===8?7200000:605000, finished:()=>done.size===2,
      control:()=>[0,0,0,0,0],
      sample(i,tick,s,f,p) {
        if(tick%15!==0)return;
        const h=hud(s);
        assert.equal(h.round_start,s.sim_round_start_tick());
        assert.equal(p.roundStart,h.round_start);
        assert.equal(p.localSlot,i);
        if(h.game_engine_state===1 && !seen[i].has(h.round_index)) {
          console.log("round",mode,i,h.round_index,h.round_start,tick);
          seen[i].add(h.round_index);
          if(h.round_index) {
            assert(p.tickAnimator&&p.tickPoses);
            assert.equal(h.score_self,0);
          }
        }
        if(h.match_over)done.add(i);
      }});
    assert.equal(done.size,2);
    assert.equal(result[0].winner_name,result[1].winner_name);
    assert.deepEqual(result[0].scoreboard.map(p=>[p.name,p.score,p.rounds_won,p.engine_rank]),
      result[1].scoreboard.map(p=>[p.name,p.score,p.rounds_won,p.engine_rank]));
    for(const rounds of seen)assert.deepEqual([...rounds],Array.from({length:n},(_,i)=>i));
    console.log("PASS match completed through private-room simulation",mode,result[0].winner_name);
  }
}
