// Exercise the local room relay without any external accounts.
import {strict as assert} from "node:assert";
import http from "node:http";
import https from "node:https";
import {once} from "node:events";
import WebSocket from "ws";
import {modeInfo} from "../web/src/catalog.js";
import {SERVER_URL,launchServer,stopChild,waitForHttpOk,sleep} from "./verify_browser.mjs";

const peers=new Set();
const opts={map:"valhalla",mode:6,bots:7};
const code=()=>Array.from(crypto.getRandomValues(new Uint8Array(5)),n=>"ABCDEFGHJKMNPQRSTUVWXYZ23456789"[n%31]).join("");
const url=(base,id)=>base.replace(/^http/,"ws")+"/multiplayer/"+id;
async function open(base,id,create=false,name="Test") {
  const ws=new WebSocket(url(base,id),{origin:base});
  peers.add(ws);
  const inbox=[];
  ws.on("message",(data,binary)=>inbox.push(binary?new Uint8Array(data):JSON.parse(data)));
  await once(ws,"open");
  const send=(type,other={})=>ws.send(JSON.stringify({type,...other}));
  async function wait(test,ms=14000) {
    const until=Date.now()+ms;
    while(Date.now()<until) {
      const idx=inbox.findIndex(test);
      if(idx!==-1)return inbox.splice(0,idx+1).at(-1);
      await sleep(8);
    }
    assert.fail(name+" timed out waiting for "+test+"; state "+ws.readyState+" recent "+JSON.stringify(inbox.slice(-3)));
  }
  send("open",{v:1,create,settings:opts,profile:{name,config:{helmet:"mark_vi"},style:{icon:4}}});
  const state=phase=>wait(v=>v.phase===phase);
  return {send,inbox,ws,wait,state};
}

function refusedConnection(base,id,origin) {
  return new Promise((resolve,reject)=>{
    const req=(base.startsWith("https:")?https:http).get(base+"/multiplayer/"+id,{agent:false,
      headers:{Origin:origin,Upgrade:"websocket",Connection:"Upgrade","Sec-WebSocket-Key":"AQIDBAUGBwgJCgsMDQ4PEA==","Sec-WebSocket-Version":"13"}},
      res=>{res.resume();res.once("end",()=>resolve(res.statusCode));});
    req.once("upgrade",(_,socket)=>{socket.destroy();reject(new Error("Unexpected WebSocket admission"));});
    req.once("error",reject);
  });
}
async function exercise(base) {
  const id=code();
  assert.equal(await refusedConnection(base,id,"https://test.invalid"),403);
  const missing=await open(base,code());
  assert.match((await missing.wait(v=>v.error)).error,/not found/);
  const a=await open(base,id,true,"A");
  const first=await a.state("lobby");
  assert.equal(first.roster.length,8);
  assert.equal(first.local,0);
  assert(first.roster[0].host && first.roster.slice(1).every(q=>q.bot));

  // Active lobby directory lists the newly created room immediately.
  const listed=await (await fetch(base+"/multiplayer/rooms")).json();
  const entry=listed.rooms.find(r=>r.code===id);
  assert(entry, "created room must appear in GET /multiplayer/rooms");
  assert.equal(entry.leader, "A");
  assert.equal(entry.map, "valhalla");
  assert.equal(entry.phase, "lobby");
  assert.equal(entry.humans, 1);
  const b=await open(base,id,false,"<B>");
  const added=await b.state("lobby");
  assert.equal(added.local,1);
  assert.equal(added.roster[1].profile.name,"B");
  assert.equal(added.settings.bots,6);
  await a.state("lobby");
  b.send("start");
  assert.match((await b.wait(v=>v.error)).error,/leader/);
  b.send("settings",{settings:{...opts,mode:0}});
  a.send("settings",{settings:{...opts,bots:2}});
  const configured=await b.state("lobby");
  assert.equal(configured.settings.mode,6);
  assert.equal(configured.roster.length,4);
  a.send("balance");
  const balanced=await b.state("lobby");
  assert.equal(balanced.roster.filter(p=>p.team===0).length,2);
  a.send("start");
  const loadA=await a.state("loading");
  await b.state("loading");
  const ready=(p,match,digit="a")=>p.send("ready",{match,version:digit.repeat(64)});
  ready(a,loadA.match);
  const loading=await b.state("loading");
  assert(loading.roster[0].ready&&!loading.roster[1].ready);
  ready(b,loadA.match,"b");
  assert.match((await a.state("lobby")).notice,/versions/);
  a.send("start");
  const match=(await b.state("loading")).match;
  ready(a,match);ready(b,match);
  assert.equal((await a.state("countdown")).countdown,6);
  a.send("return",{match});
  await b.state("lobby");
  a.send("start");
  const round=(await b.state("loading")).match;
  ready(a,round);ready(b,round);
  await a.state("countdown");
  const joined=await open(base,id);
  assert.match((await joined.wait(v=>v.error)).error,/started/);
  const start=await a.state("playing");
  const other=await b.state("playing");
  assert.equal(start.seed,other.seed);
  assert.equal(other.match,round);
  assert.deepEqual(start.roster,other.roster);
  const packet=(p,kind,n)=>p.ws.send(Uint8Array.of(kind,99,n,0,0,0,21,220));
  packet(a,1,round);packet(b,2,round);packet(b,1,match);
  packet(b,1,round);
  const action=await a.wait(v=>v instanceof Uint8Array);
  assert.deepEqual([...action],[1,1,round,0,0,0,21,220]);
  packet(a,2,round);
  assert.deepEqual([...(await b.wait(v=>v instanceof Uint8Array))],[2,0,round,0,0,0,21,220]);
  a.send("return",{match:round});
  await b.state("lobby");
  a.ws.close();
  const promote=await b.wait(x=>x.phase==="lobby"&&x.local===0);
  assert.equal(promote.roster[0].profile.name,"B");
  assert(promote.roster[0].leader&&promote.roster[0].host);
  for(const mode of [7,8,9].filter(modeInfo)) {
    b.send("settings",{settings:{map:"guardian",mode,bots:0}});
    const reset=await b.state("lobby");
    assert.equal(reset.roster.length,1);
    assert.equal(reset.settings.mode,mode);
    assert.equal(reset.roster[0].team,-1);
  }
  b.ws.close();
  await once(b.ws,"close");

  // Exercise DELETE /multiplayer/<CODE>: rejects cross-origin, kicks live peer, removes from directory.
  const delId=code();
  const victim=await open(base,delId,true,"HostDel");
  await victim.state("lobby");
  const beforeDel=await (await fetch(base+"/multiplayer/rooms")).json();
  assert(beforeDel.rooms.some(r=>r.code===delId), "room to delete must appear in directory");
  const badDel=await fetch(base+"/multiplayer/"+delId,{method:"DELETE",headers:{Origin:"https://evil.invalid"}});
  assert.equal(badDel.status, 403, "cross-origin DELETE must be rejected");
  const closeWait=once(victim.ws,"close");
  const okDel=await fetch(base+"/multiplayer/"+delId,{method:"DELETE",headers:{Origin:base}});
  assert.equal(okDel.status, 200);
  assert.equal((await okDel.json()).deleted, true);
  await closeWait;
  const afterDel=await (await fetch(base+"/multiplayer/rooms")).json();
  assert(!afterDel.rooms.some(r=>r.code===delId), "deleted room must be removed from directory");
  const gone=await open(base,delId);
  assert.match((await gone.wait(v=>v.error)).error,/not found/);
  gone.ws.close();

  console.log("PASS",base,"private invite, directory list/delete, membership, bot eviction, teams, loading, version gate, countdown, packet flow, rematch and host handoff");
}

async function local() {
  const server=launchServer();
  try {
    await waitForHttpOk(SERVER_URL+"/");
    await exercise(SERVER_URL);
  } finally { await stopChild(server,"serve.py"); }
}
try {
  await local();
} finally {
  for(const ws of peers)if(ws.readyState===1)ws.terminate();
}
