// Two independent WebAssembly games and WebGL contexts, through the loopback
// server and real room socket. No server or simulation methods are mocked.
import assert from "node:assert/strict";
import {modeInfo} from "../web/src/catalog.js";
import {inBrowser,observeApp} from "./browser_session.mjs";
import {CdpClient,setupSession,loadPageAndWaitReady,keyDown,keyUp,mouseDown,mouseUp,sleep} from "./verify_browser.mjs";

const click=(p,id)=>p.evaluate("document.getElementById("+JSON.stringify(id)+").click()");
const set=(p,id,value)=>p.evaluate("(()=>{const e=document.getElementById("+JSON.stringify(id)+
  ");e.value="+JSON.stringify(String(value))+";e.dispatchEvent(new Event('change',{bubbles:true}));})()");
const report=p=>p.evaluate("(()=>{const a=window.testApp, d=id=>document.getElementById(id),s=window.__HALO3_DEBUG__.getStats();return {net:s.multiplayer,rules:a.room?.state?.settings?.rules?.name,waiting:!d('network-wait').hidden,tick:s.hud?.tick,mode:Number(d('mode-select').value),map:a.map,alive:s.hud?.player?.alive,lobby:s.inLobby,loading:d('load-text').textContent,notice:d('room-notice').textContent,error:d('multiplayer').open && !a.room.connecting && d('room-error').textContent,focus:document.visibilityState,paused:s.paused,score:s.hud?.scoreboard?.map(x=>[x.name,x.is_local,x.score])}})()");
async function wait(page,test,note,timeout=30000) {
  const end=Date.now()+timeout;
  let value;
  do {
    value=await report(page);
    if(test(value))return value;
    if (value.error || value.notice.includes("sync") || value.notice.includes("Could not")) break;
    await sleep(75);
  } while (Date.now()<end);
  throw new Error(note+" failed "+JSON.stringify(value));
}


// Apply delivery delay at the WebSocket send boundary. Keep the real lobby,
// two game loops and renderers, original clocks and unmodified wire frames.
// Measure display submissions on the guest's clock to avoid clock skew.
async function delayedRoom(host,guest) {
  await set(host,"mode-select",0);
  await set(host,"bot-select",0);
  await wait(guest,s=>s.net?.players===2 && s.mode===0,"two players, no bots");
  await click(host,"play-btn");
  for (const page of [host,guest])
    await wait(page,s=>!s.lobby && s.alive && s.tick>40,"start delayed match",90000);
  for (const page of [host,guest]) await page.evaluate(`(()=>{
    const link=testApp.room.link;
    const deliver=link.send;
    link.send=function(packet){
      setTimeout(()=>{if(testApp.room.link===link)deliver.call(link,packet)},85);
    };
  })()`);
  await sleep(700);
  await guest.evaluate(`(()=>{
    const a=testApp,s=a.wasm,r=a.renderer,draw=r.renderFrame;
    const offset=a.room.link.slot*30;
    const rows=()=>new Float32Array(s.memory.buffer,s.sim_network_unit_rows()+4*offset,30);
    let test;
    window.shots=[];
    function begin(source){
      const u=rows();
      test={source,at:performance.now(),x:u[0],y:u[1],seq:u[25]};
      shots.push(test);
    }
    addEventListener('keydown',e=>{
      if(e.code!=='KeyW'||e.repeat)return;
      begin("edge");
      // Force both edges to fall within a single callback. Exercise real
      // browser presses and releases independently below.
      a.input.primaryDownEdge=true;
    });
    a.input.canvas.addEventListener("mousedown",e=>{
      if(e.isTrusted && e.button===0)begin("mouse");
    });
    addEventListener("mouseup",e=>{
      if(test?.source==="mouse" && e.isTrusted && e.button===0)
        test.released=Math.round(performance.now()-test.at);
    });
    r.renderFrame=function(...args){
      if(test) {
        const time=Math.round(performance.now()-test.at);
        const p=s.sim_render_ptr(),h=new Uint32Array(s.memory.buffer,p,20);
        const view=new Float32Array(s.memory.buffer,p+4*(h[4]+offset),30);
        const raw=rows();
        if(Math.hypot(view[0]-test.x,view[1]-test.y)>.002)test.walk??=time;
        if(view[25]>test.seq)test.fire??=time;
        if(raw[25]>test.seq)test.confirmed??=time;
        test.accepted=raw[25]-test.seq;
      }
      return draw.apply(this,args);
    };
  })()`);
  for(let i=0;i<3;i++){
    await keyDown(guest,"KeyW");
    await sleep(150);
    await keyUp(guest,"KeyW");
    await sleep(650);
  }
  const trials=await guest.evaluate("shots.map(({walk,fire,confirmed,accepted})=>({walk,fire,confirmed,accepted}))");
  console.log("DELAYED_ROOM_MS",JSON.stringify(trials));
  assert.equal(trials.length,3);
  for(const t of trials) {
    assert(t.confirmed>=165 && t.walk<t.confirmed && t.fire<t.confirmed,
      "guest display waited for the round trip "+JSON.stringify(t));
    assert.equal(t.accepted,1,"completed click must fire exactly once");
  }
  // Press and release over the actual canvas, through the browser's normal
  // mouse listeners. The capture prompt consumes its own click.
  const hint=await guest.evaluate(`(()=>{
    const el=document.getElementById("capture-hint");
    if(el.hidden)return null;
    const r=el.getBoundingClientRect();
    return [r.left+r.width/2,r.top+r.height/2];
  })()`);
  if(hint){
    await mouseDown(guest,"left",...hint);
    await mouseUp(guest,"left",...hint);
    await sleep(250);
    assert.equal(await guest.evaluate("shots.length"),3,"capture click reached the gun");
  }
  for(let i=0;i<3;i++){
    await mouseDown(guest);
    await mouseUp(guest);
    await sleep(650);
  }
  const mouse=await guest.evaluate("shots.slice(3).map(({released,fire,confirmed,accepted})=>({released,fire,confirmed,accepted}))");
  console.log("MOUSE_ROOM_MS",JSON.stringify(mouse));
  assert.equal(mouse.length,3);
  for(const t of mouse){
    assert(t.released>=0 && t.confirmed>=165 && t.fire<t.confirmed,
      "guest mouse did not fire before confirmation "+JSON.stringify(t));
    assert.equal(t.accepted,1,"mouse click must fire exactly once");
  }
  for(const page of [host,guest]){
    const state=await report(page);
    assert(state.alive && state.net.rejected===0);
    assert.equal(await page.evaluate("testApp.renderer.gl.getError()"),0);
  }
  await host.evaluate("testApp.setPaused(true)");
  await click(host,"lobby-btn");
  for(const page of [host,guest])await wait(page,s=>s.lobby&&s.net?.phase==="lobby","return");
  await click(guest,"leave-room");
  await click(host,"leave-room");
  console.log("PASS two real browser clients, 85 ms added each way, guest walk and fire before confirmation");
}

async function discMatches(host,guest,capture) {
  const mapsToTest={guardian:12,construct:11,epitaph:15,high_ground:23,isolation:16,
    last_resort:14,narrows:13,sandtrap:10,snowbound:17,the_pit:19,valhalla:10};
  const clients=[host,guest];
  const requests=clients.map(p=>{
    const sent=[];
    p.on("Network.requestWillBeSent", r=>{
      if (r.request?.url.startsWith("http"))sent.push(new URL(r.request.url).pathname);
    });
    return sent;
  });
  for(const [map,mode] of Object.entries(mapsToTest)) {
    if(process.env.MAPS && !process.env.MAPS.split(",").includes(map))continue;
    requests.forEach(list=>list.length=0);
    await set(host,"map-select",map);
    await wait(guest,s=>s.map===map,"guest map "+map);
    await set(host,"mode-select",mode);
    await wait(guest,s=>s.mode===mode,"guest mode "+mode);
    await wait(host,s=>s.mode===mode && s.map===map,"host settings");
    assert(requests.every(list=>!list.some(p=>p.endsWith("_level.json"))));
    await click(host,"play-btn");
    await Promise.all(clients.map(async(p,i)=>{
      const started=await wait(p,s=>!s.lobby && s.net?.phase==="playing" && s.tick>45,map+" "+mode+" joined by "+i,90000);
      assert.equal(started.net.rejected,0);
      assert.equal(started.map,map);
      assert.equal(started.score.length,3);
      const status=await p.evaluate("(()=>{const a=testApp,h=a.lastHud;return {slot:h.local_index,mode:h.mode,player:h.scoreboard.find(p=>p.is_local)?.name,round:h.objectives?.state.round,nav:h.navpoints?.length,gl:a.renderer.gl.getError()}})()");
      assert.equal(status.slot,i);
      assert.equal(status.player,i?"Nova":"Atlas");
      assert.equal(status.mode,mode);
      assert.equal(status.round,0);
      assert(Number.isInteger(status.nav));
      assert.equal(status.gl,0);
      for(const asset of ["_level.json","_collision.bin","_baked.bin","_reflections.bin"]) {
        assert.deepEqual(requests[i].filter(n=>n.endsWith(asset)),["/assets/"+map+asset]);
      }
    }));
    await capture("room-"+map);
    const h=await report(host);
    const g=await wait(guest,s=>s.tick>=h.tick+20,"guest advances on "+map);
    assert.equal(g.net.rejected,0);
    assert(g.alive!==undefined);
    await host.evaluate("testApp.setPaused(true)");
    await click(host,"lobby-btn");
    for (const p of clients) await wait(p,s=>s.lobby&&s.net?.phase==="lobby","lobby after "+map);
    console.log("PASS two-client match, advance and return",map,mode,h.tick,g.tick);
  }
}

await inBrowser(async({cdp:host,load,capture})=>{
  const telemetry={totalTransferredBytes:0,consoleErrors:[],consoleWarnings:[],pageExceptions:[],failedRequests:[]};
  const origin=process.env.H3_ROOM_ORIGIN;
  const {targetId}=await host.send("Target.createTarget",{url:"about:blank",newWindow:true});
  const peer=(await (await fetch("http://127.0.0.1:19222/json/list")).json()).find(t=>t.id===targetId);
  const guest=new CdpClient(peer.webSocketDebuggerUrl);
  await guest.connect();
  try {
    await setupSession(guest,telemetry);
    for (const p of [host,guest])await observeApp(p);
    // The invitee starts on a different map. In FFA the first preview draw
    // needs the actual guest's color, even before the lobby has animated.
    const query="?map=valhalla&mode=0&bots=1&scale=50";
    await load(query,origin);
    await capture("multiplayer-entry");
    await click(host,"multiplayer-btn");
    await capture("multiplayer-dialog");
    await set(host,"player-name","Atlas");
    await click(host,"create-room");
    await wait(host,s=>s.net?.leader && s.net.players===2,"create");
    const code=await host.evaluate("document.getElementById('room-code').textContent");
    assert.match(code,/^[A-HJ-KM-NP-Z2-9]{5}$/);
    await loadPageAndWaitReady(guest,telemetry,"?map=guardian&scale=50#join="+code,origin);
    assert(await guest.evaluate("document.getElementById('multiplayer').open"));
    await set(guest,"player-name","Nova");
    await click(guest,"join-room");
    await wait(guest,s=>s.net?.slot===1,"join");
    await wait(host,s=>s.net?.players===3,"roster");
    await sleep(120);
    assert.deepEqual(telemetry.pageExceptions,[]);
    assert.deepEqual(telemetry.consoleErrors,[]);
    assert.equal(await guest.evaluate("testApp.room.profiles.colors.length"),3);
    assert.equal((await report(guest)).map,"valhalla");
    assert.equal(await guest.evaluate("document.getElementById('map-select').disabled"),true);
    await set(host,"mode-select",1);
    await set(host,"map-select","guardian");
    await wait(guest,s=>s.mode===1 && s.map==="guardian","change to Team Slayer");
    const initialTeam=await guest.evaluate("testApp.room.me.team");
    await click(guest,"room-team");
    await sleep(150);
    assert.equal(await guest.evaluate("testApp.room.me.team"),1-initialTeam);
    await click(host,"room-info");
    await click(host,"balance-teams");
    await click(host,"room-close");
    await set(host,"difficulty-select",0);
    await wait(guest,s=>s.net?.players===3,"difficulty replicated");
    await set(host,"map-select","valhalla");
    await wait(guest,s=>s.map==="valhalla","map replicated");
    assert.equal(await guest.evaluate("testApp.room.state.settings.difficulty"),0);
    await set(host,"map-select","guardian");
    await wait(guest,s=>s.map==="guardian","map restored");
    for(const p of [host,guest]) {
      assert.deepEqual(await p.evaluate("performance.getEntriesByType('resource').map(r=>r.name).filter(n=>/(_collision\\.bin|_render\\.bin|h3_sim\\.wasm|sandbox_data\\.json)/.test(n))"),[]);
    }
    await capture("multiplayer-roster");
    console.log("Room created, guest joined, roster/teams/map replicated. No level requests.");
    if (process.argv.includes("--delay-room")) {
      await delayedRoom(host,guest);
      assert.deepEqual(telemetry.pageExceptions,[]);
      assert.deepEqual(telemetry.consoleErrors,[]);
      return;
    }
    if (process.argv.includes("--options")) {
      // Start with a generic Slayer base, add teams only through an edited
      // parameter. Guest permissions and team assignment must use the edit.
      await set(host,"mode-select",0);
      await wait(guest,s=>s.mode===0,"FFA base");
      await host.evaluate("testApp.gameOptions.open()");
      // A remote playtest origin can still hold saves from an earlier run.
      // Don't overwrite them or mistake a rejected name for network lag.
      const title=await host.evaluate('testApp.gameOptions.uniqueName("Double Team")');
      if(title!=="Double Team")console.log("Existing playtest variant detected, testing a new name");
      await set(host,"game-name",title);
      await set(host,"rule-136",10);
      await set(host,"rule-0",1);
      await set(host,"rule-52",0);
      await click(host,"game-save");
      assert.equal(await host.evaluate('document.getElementById("game-options").open'),false,
        "host could not save rules: "+await host.evaluate('document.getElementById("game-status").textContent'));
      const edits=[[0,1],[52,0],[136,10]];
      await wait(guest,s=>s.rules===title,"guest receives saved game");
      for(const p of [host,guest]) {
        assert.deepEqual(await p.evaluate("testApp.room.state.settings.rules.changes"),edits);
        assert.ok(await p.evaluate("!document.getElementById('room-team').hidden"));
        assert.equal(await p.evaluate("testApp.gameOptions.rules.name"),title);
      }
      await guest.evaluate("testApp.gameOptions.open()");
      assert.equal(await guest.evaluate("document.getElementById('rule-136').value"),"10");
      assert.equal(await guest.evaluate("document.getElementById('rule-136').disabled"),true);
      await click(guest,"game-save");
      await wait(guest,s=>s.notice.includes("Saved"),"guest local copy");
      assert.equal(await host.evaluate("testApp.room.state.settings.rules.name"),title);
      await click(host,"play-btn");
      for(const p of [host,guest]) {
        await wait(p,s=>!s.lobby && s.tick>30,"custom rule match",90000);
        const r=await p.evaluate("(()=>{const h=window.__HALO3_DEBUG__.getStats().hud;return [h.variant_name,h.score_to_win,h.has_teams,h.player.weapon_id]})()");
        assert.deepEqual(r,[title,10,true,"battle_rifle"]);
      }
      console.log("PASS host saved variant, guest read-only copy and both live team loadouts");
      await host.evaluate("testApp.setPaused(true)");
      await click(host,"lobby-btn");
      for(const p of [host,guest])await wait(p,s=>s.lobby&&s.net?.phase==="lobby","return");
      await set(host,"mode-select",0);
      await wait(guest,s=>!s.rules && s.mode===0,"clear variant while keeping same base");
      assert.equal(await guest.evaluate("document.getElementById('room-team').hidden"),true);
      await click(host,"play-btn");
      for(const p of [host,guest]) {
        await wait(p,s=>!s.lobby && s.tick>30,"stock rematch",60000);
        const r=await p.evaluate("(()=>{const h=window.__HALO3_DEBUG__.getStats().hud;return [h.score_to_win,h.has_teams,h.player.weapon_id]})()");
        assert.deepEqual(r,[25,false,"assault_rifle"]);
      }
      await host.evaluate("testApp.setPaused(true)");
      await click(host,"lobby-btn");
      for(const p of [host,guest])await wait(p,s=>s.lobby&&s.net?.phase==="lobby","stock return");
      await click(host,"leave-room");
      await wait(guest,s=>s.net?.leader,"leader migration");
      await click(guest,"leave-room");
      assert.deepEqual(telemetry.pageExceptions,[]);
      assert.deepEqual(telemetry.consoleErrors,[]);
      console.log("PASS same-base stock rematch clears edits and team assignments");
      return;
    }
    if (process.argv.includes("--join-only")) {
      await click(host,"leave-room");
      await wait(guest,s=>s.net?.leader,"leader migration");
      await click(guest,"leave-room");
      assert.deepEqual(telemetry.pageExceptions,[]);
      assert.deepEqual(telemetry.consoleErrors,[]);
      return;
    }
    if (process.argv.includes("--disc")) {
      await discMatches(host,guest,capture);
      await click(host,"leave-room");
      await wait(guest,s=>s.net?.leader && s.net.slot===0,"leader migration");
      await click(guest,"leave-room");
      assert.deepEqual(telemetry.pageExceptions,[]);
      assert.deepEqual(telemetry.consoleErrors,[]);
      return;
    }
    // Cancel an in-flight load, choose a different map, then immediately start.
    await set(host,"map-select","valhalla");
    await wait(host,s=>s.map==="valhalla","select Valhalla");
    await click(host,"play-btn");
    await wait(guest,s=>s.net?.phase==="loading","load started");
    await click(host,"cancel-start");
    await wait(host,s=>s.net?.phase==="lobby","abort in flight");
    await set(host,"map-select","guardian");
    await wait(guest,s=>s.map==="guardian","replacement map");
    await click(host,"play-btn");
    await wait(host,s=>s.net?.phase==="countdown","waiting on both maps",90000);
    await capture("multiplayer-countdown");
    const live=await Promise.all([host,guest].map(p=>wait(p,s=>!s.lobby && s.tick>30,"play",30000)));
    for(const [i,s] of live.entries()){
      assert.equal(s.net.slot,i);
      assert.equal(await [host,guest][i].evaluate("testApp.loadedMap"),"guardian");
      assert.equal(await [host,guest][i].evaluate("testApp.lastHud.bot_difficulty"),0);
      assert.equal(s.net.rejected,0);
      assert(s.net.received>0);
      assert.equal(s.score.find(x=>x[1])[0],i?"Nova":"Atlas");
      console.log("Playing",i,s.net,s.tick,s.focus);
    }
    const position=p=>p.evaluate("(()=>{const s=testApp.wasm;return Array.from(new Float32Array(s.memory.buffer,s.sim_network_unit_rows()+30*4,3))})()");
    const before=await position(host);
    let held=0;
    if(!origin) {
      // Preserve all ordered packets but withhold confirmations on the guest.
      // Local movement must appear while Havok and the scoreboard stay put.
      await guest.evaluate(`(()=>{
        const a=testApp,l=a.room.link;
        l.pending=[];l.deliver=l.receive;l.receive=p=>l.pending.push(p);
        // Tap fire with updates withheld. Inspect at the actual display
        // boundary so a one-tick tracer cannot be missed between CDP calls.
        const step=a.physics.step;
        l.shot={launch:false,muzzle:false,accepted:false};
        a.physics.step=function(...args){
          const ticks=step.apply(this,args);
          const s=a.wasm,p=s.sim_render_ptr(),h=new Uint32Array(s.memory.buffer,p,20);
          const f=new Float32Array(s.memory.buffer,p,h[13]);
          l.shot.accepted ||= !!new Float32Array(s.memory.buffer,s.sim_network_unit_rows()+4*(30+25),1)[0];
          for(let i=0;i<h[7];++i)l.shot.launch ||= f[h[8]+i*17+15]===3;
          for(let i=0;i<h[11];++i){
            const off=h[12]+i*13;
            if(f[off+12]!==3)continue;
            l.shot.launch ||= f[off+11]===0;
            l.shot.muzzle ||= f[off+11]===1;
          }
          return ticks;
        };
        l.restore=()=>{a.physics.step=step;};
        a.input.primaryDownEdge=true;
      })()`);
      await sleep(120);
    }
    await keyDown(guest,"KeyW");
    if(!origin) {
      await sleep(220);
      const details=await guest.evaluate(`(()=>{
        const a=testApp,s=a.wasm,l=a.room.link, ptr=s.sim_render_ptr();
        const h=new Uint32Array(s.memory.buffer,ptr,20);
        const display=new Float32Array(s.memory.buffer,ptr+h[4]*4+30*4,3);
        const accepted=new Float32Array(s.memory.buffer,s.sim_network_unit_rows()+30*4,3);
        const pos=Array.from(display),auth=Array.from(accepted),count=l.pending.length;
        l.receive=l.deliver;
        for (const packet of l.pending) l.receive(packet);
        delete l.pending;delete l.deliver;
        l.restore();
        const shot=l.shot;
        delete l.restore;delete l.shot;
        return {pos,auth,count,shot};
      })()`);
      held=220;
      assert(details.count>0, JSON.stringify(details));
      assert.deepEqual(details.shot,{launch:true,muzzle:true,accepted:false},
        "guest fire before confirmations "+JSON.stringify(details.shot));
      assert(Math.hypot(...details.pos.map((v,j)=>v-details.auth[j]))>.015,
        "the local display waited for the host "+JSON.stringify(details));
      console.log("PASS guest moved and fired before receiving",details.count,"pending server packets");
    }
    await sleep(950-held);
    await keyUp(guest,"KeyW");
    await sleep(300);
    const [a,b]=await Promise.all([position(host),position(guest)]);
    const distance=(p,q)=>Math.hypot(...p.map((x,i)=>x-q[i]));
    assert(distance(before,a)>.05,"guest movement did not reach host "+JSON.stringify({before,a}));
    assert(distance(a,b)<.25,"guest movement did not converge "+JSON.stringify({a,b}));
    await capture("multiplayer-game");
    for(const p of [host,guest]) {
      const v=await report(p);
      assert(v.tick>live[0].tick+4,JSON.stringify(v));
      assert.equal(v.net.rejected,0);
      assert.equal(await p.evaluate("testApp.renderer.gl.getError()"),0);
    }
    if (!origin) {
      for (const busy of [false,true]) {
        if (!process.argv.includes(busy ? "--busy-host" : "--slow-host")) continue;
        for (const [role,slow,fast] of [["host",host,guest],["guest",guest,host]]) {
          // Late presentation alone still leaves the timer and incoming
          // callbacks. Also withhold those wakeups to model the browser
          // coalescing several callbacks behind a single slow frame.
          const start=await slow.evaluate(`(()=>{
            const app=testApp;
            app.frames=0;
            app.faster=app.nextFrame;
            app.originalService=app.serviceMatch;
            if (${busy}) {
              app.serviceMatch=()=>{};
              const input=app.input, l=app.room.link, s=app.wasm;
              const sample=input.sample, dispatch=l.input;
              const shots=()=>new Float32Array(s.memory.buffer,s.sim_network_unit_rows()+4*(30*l.slot+25),1)[0];
              const initial=shots(), seq=l.sent;
              let reads=0, sends=0;
              input.sample=function(...args) {
                if (++reads===5) this.primaryDownEdge=true;
                return sample.apply(this,args);
              };
              l.input=function(...args) {
                ++sends;
                return dispatch.apply(this,args);
              };
              app.endMeasure=()=>{
                input.sample=sample;
                l.input=dispatch;
                delete app.endMeasure;
                return {samples:reads,dispatch:sends,packets:l.sent-seq,shots:shots()-initial};
              };
            }
            const schedule=app.faster.bind(app);
            app.nextFrame=function() {++app.frames;setTimeout(schedule,125)};
            return [performance.now(),app.lastHud.tick];
          })()`);
          await sleep(3100);
          const end=await slow.evaluate(`(()=>{
            const app=testApp;
            app.nextFrame=app.faster;
            app.serviceMatch=app.originalService;
            delete app.originalService;
            delete app.faster;
            return [performance.now(),app.lastHud.tick,app.frames,app.endMeasure?.()];
          })()`);
          const delta=(end[0]-start[0])/1000;
          const rate=(end[1]-start[1])/delta;
          const other=await report(fast);
          console.log(busy?"BUSY_PLAYER":"SLOW_PLAYER",role,JSON.stringify({fps:end[2]/delta,rate,peer:other.tick,local:end[1]}));
          assert(end[2]/delta<10 && rate>=27 && rate<32,"slow "+role+" changed game speed "+rate);
          assert(Math.abs(other.tick-end[1])<12 && other.net.rejected===0);
          if (busy) {
            const stats=end[3];
            console.log("BUSY_INPUT",role,JSON.stringify(stats));
            assert.equal(stats.samples,end[2],"one control sample per service");
            assert.equal(stats.dispatch,stats.samples,"one dispatch per sample");
            assert.equal(stats.shots,1,"one tap fired more than one round");
          }
        }
      }
      // Suspend just the outgoing guest datagrams on loopback. Both views
      // should explain a stalled update stream, then recover without a reset.
      await guest.evaluate("(()=>{const l=testApp.room.link;l.resumeSend=l.send;l.send=()=>{};})()");
      const stalled=await Promise.all([host,guest].map(p=>wait(p,s=>s.waiting,"stall notification",12000)));
      await guest.evaluate("(()=>{const l=testApp.room.link;l.send=l.resumeSend;delete l.resumeSend;})()");
      for (const [i,p] of [host,guest].entries()) {
        const recover=await wait(p,s=>!s.waiting && s.tick>stalled[i].tick+12,"resume after interruption",10000);
        assert.equal(recover.net.rejected,0);
      }
      console.log("PASS both clients flagged a stalled match and recovered");
    }
    await host.evaluate("testApp.setPaused(true)");
    // A switch to another tab suspends rAF. The room still needs updates.
    const cover=await host.send("Target.createTarget",{url:"about:blank"});
    try {
      const pages=await Promise.all([host,guest].map(report));
      const i=pages.findIndex(p=>p.focus==="hidden");
      assert(i!==-1,"Expected a hidden match window");
      const hidden=[host,guest][i],other=[guest,host][i];
      const later=await wait(other,s=>s.tick>pages[1-i].tick+65,"other player while hidden",12000);
      const background=await report(hidden);
      assert(background.tick>pages[i].tick+30,JSON.stringify(background));
      assert(Math.abs(later.tick-background.tick)<12);
      assert.equal(background.net.rejected,0);
      console.log("PASS hidden client",i,"advanced",background.tick-pages[i].tick,"ticks");
    } finally {await host.send("Target.closeTarget",{targetId:cover.targetId});}
    const paused=(await report(host)).tick;
    await wait(guest,s=>s.tick>paused+10,"host pause should keep game running");
    await click(host,"lobby-btn");
    await wait(guest,s=>s.lobby&&s.net?.phase==="lobby","return");
    await wait(host,s=>s.lobby&&s.net?.phase==="lobby","host return");
    await set(host,"mode-select",7);
    await set(host,"map-select","valhalla");
    await wait(guest,s=>s.map==="valhalla","switch map");
    await click(host,"play-btn");
    await wait(guest,s=>s.net?.phase==="countdown","rematch map load",90000);
    await click(host,"cancel-start");
    await wait(guest,s=>s.lobby&&s.net?.phase==="lobby","countdown cancel");
    await wait(host,s=>s.lobby&&s.net?.phase==="lobby","countdown cancel on host");
    await click(host,"play-btn");
    for(const p of [host,guest]) {
      const running=await wait(p,s=>!s.lobby&&s.tick>45,"Valhalla rematch",45000);
      assert.equal(running.map,"valhalla");
      assert.equal(running.net.rejected,0);
      assert.equal(await p.evaluate("testApp.lastHud.mode"),7);
      assert.equal(await p.evaluate("testApp.renderer.gl.getError()"),0);
    }
    await capture("multiplayer-rematch");
    console.log("PASS guest motion, game and level change, cancellation and Valhalla SWAT rematch.");
    await host.evaluate("testApp.setPaused(true)");
    await click(host,"lobby-btn");
    await wait(host,s=>s.lobby&&s.net?.phase==="lobby","return after rematch");
    for(const [mode,weapon] of [[8,"spartan_laser"],[9,"magnum"]]) {
      if (!modeInfo(mode)) continue;
      await set(host,"mode-select",mode);
      await wait(guest,s=>s.lobby&&s.mode===mode,"sync scripted mode selection");
      await click(host,"play-btn");
      for(const p of [host,guest]) {
        const running=await wait(p,s=>!s.lobby&&s.tick>18,"scripted rematch "+mode,45000);
        assert.equal(running.net.rejected,0);
        const start=await p.evaluate("(()=>{const h=testApp.lastHud;return [h.mode,h.player.weapon_id,h.round_limit,h.lives_per_round]})()");
        assert.equal(start[0],mode);
        assert.equal(start[1],weapon);
        assert.equal(start[2],mode===8?3:1);
        if(mode===9)assert.equal(start[3],3);
        assert.equal(await p.evaluate("testApp.renderer.gl.getError()"),0);
      }
      await capture("multiplayer-mode-"+mode);
      await host.evaluate("testApp.setPaused(true)");
      await click(host,"lobby-btn");
      for(const p of [host,guest])await wait(p,s=>s.lobby&&s.net?.phase==="lobby","return from "+mode);
      console.log("PASS room selection, rematch and return",mode,weapon);
    }
    await click(host,"leave-room");
    await wait(guest,s=>s.net?.leader && s.net.slot===0,"leader migration");
    await click(guest,"leave-room");
    assert.equal((await report(host)).net,null);
    assert.equal((await report(guest)).net,null);
    assert.deepEqual(telemetry.pageExceptions,[]);
    assert.deepEqual(telemetry.consoleErrors,[]);
    console.log("PASS two Chrome clients, distinct players, real input, host pause, lobby return, leader migration.");
  } catch(error) {
    console.log("Guest",await report(guest).catch(()=>null));
    console.log("Host",await report(host).catch(()=>null));
    await capture("multiplayer-error");
    throw error;
  } finally { guest.close(); await host.send("Target.closeTarget",{targetId}).catch(()=>{}); }
});
