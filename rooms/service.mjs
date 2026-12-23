// Platform boundary shared by the private Worker and the local development server.
// The System Link membership, joins, bot slots, team assignment, leadership,
// countdown and map start gates run in the original C++ session, in session.mjs.
import {maps, modes} from "../web/src/catalog.js";
import {usesTeams, validateRules} from "../web/src/variant_rules.js";
import {NetworkLobby,makeAddr,makePlayerId,makeXuid} from "./session.mjs";

export const ROOM_PATH = /^\/multiplayer\/([A-HJ-KM-NP-Z2-9]{5})$/;
export const MAX_MESSAGE = 4096;
const MAPS = new Map(maps.map(m => [m.key, m.id]));
const MODES = new Set(modes.filter(m => m.engine !== "sandbox").map(m => m.id));
const MAX_PEERS = 8;
const VERSION = 1;
const random = () => crypto.getRandomValues(new Uint32Array(1))[0] || 1;

// Only pass cosmetic selections and a display name. The game also checks
// palette indexes against the local asset pack before binding a profile.
function appearance(value) {
  const byte = n => Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
  const config = {};
  for(const part of ["helmet","leftshoulder","rightshoulder","chest"]) {
    const id = value?.config?.[part];
    if (typeof id==="string" && /^[a-z0-9_]{1,40}$/i.test(id)) config[part]=id;
  }
  const style = value?.style;
  const raw = typeof value?.name === "string" ? value.name : "";
  const name = [...raw.normalize().replace(/[\p{C}<>]/gu,"").trim()].slice(0,15).join("");
  return {name,config,style:{colors:Array.from({length:6},(_,i)=>byte(style?.colors?.[i])),
    icon:byte(style?.icon),background:byte(style?.background),alternate:style?.alternate===true}};
}
function settings(value) {
  if (!MAPS.has(value?.map) || !MODES.has(value?.mode) || !Number.isInteger(value?.bots) ||
      value.bots < 0 || value.bots >= MAX_PEERS) return null;
  const difficulty=value.difficulty ?? -1;
  if (!Number.isInteger(difficulty) || difficulty < -1 || difficulty > 4) return null;
  const result={map:value.map,mode:value.mode,bots:value.bots,difficulty};
  if(value.rules!==undefined) {
    const rules=validateRules(value.mode,value.rules);
    if(!rules)return null;
    result.rules=rules;
  }
  return result;
}
function send(socket, data) {
  if(socket.readyState!==1)return;
  try {
    if (socket.bufferedAmount > 1024*1024) socket.close(4008,"Connection stalled");
    else socket.send(data);
  } catch { /* disconnect event removes membership */ }
}
function reply(socket, message) { send(socket,JSON.stringify(message)); }
function reject(socket, error, close=false) {
  reply(socket,{type:"error",error});
  if(close && socket.readyState===1)socket.close(4000,error);
}

// Client input and authoritative update packets are opaque here. The game
// verifies the native bitstreams. Never trust a client-supplied sender slot.
export class LobbyRoom {
  constructor(module, changed=()=>{}) {
    this.lobby = new NetworkLobby(module);
    this.changed = changed;
    this.members = new Map();
    this.phase="lobby";
    this.match=0;
    this.settings=null;
    this.born=Date.now();
    this.serial=0;
    this.timeout=null;
  }

  now() { return (Date.now()-this.born+1) >>> 0; }
  call(name,...args) { return this.lobby.e["h3_lobby_"+name](this.lobby.roomPtr,...args); }
  get size(){ return this.members.size; }
  summary(code) {
    if (!this.size || !this.settings) return null;
    const roster = this.roster();
    const humans = roster.filter(p => !p.bot);
    const leaderRow = roster.find(p => p.leader) || humans[0];
    return {
      code,
      leader: leaderRow?.profile?.name || "Player 1",
      map: this.settings.map,
      mode: this.settings.mode,
      variantName: this.settings.rules?.name || "",
      humans: humans.length,
      bots: this.settings.bots || 0,
      players: roster.length,
      maxPlayers: MAX_PEERS,
      phase: this.phase,
      updatedAt: Date.now(),
    };
  }
  destroy(reason = "This room was deleted.") {
    clearTimeout(this.timeout);
    this.timeout = null;
    const entries = Array.from(this.members.entries());
    this.members.clear();
    for (const [, member] of entries) {
      this.call("leave_peer", member.peer, this.now());
    }
    this.phase = "lobby";
    this.settings = null;
    this.call("return_to_pregame", this.now());
    for (const [ws] of entries) {
      try {
        reply(ws, { type: "error", error: reason });
        ws.close(4001, reason);
      } catch { /* already closed */ }
    }
    this.changed(this);
  }
  snapshot(){
    return {pod:this.lobby.snapshot(),settings:this.settings,phase:this.phase,match:this.match,
      born:this.born,serial:this.serial,seed:this.seed,startTime:this.startTime,
      members:Array.from(this.members.values())};
  }
  restore(data,sockets) {
    this.lobby.restore(data.pod);
    if(!this.call("validate"))throw new Error("Lobby format changed");
    for(const key of ["settings","phase","match","born","serial","seed","startTime"])this[key]=data[key];
    for(const m of data.members) {
      const ws=sockets.get(m.id);
      if(ws)this.members.set(ws,m);
    }
    for(const m of data.members) if(!sockets.has(m.id)){
      this.call("leave_peer",m.peer,this.now());
      this.back();
    }
    if(this.size!==data.members.length)this.publish("A player disconnected.");
    this.schedule();
  }

  add(id,bot) {
    return this.lobby.joinPeer(makeAddr(id,bot),makePlayerId(id,bot),makeXuid(id,bot),
      {nowMs:this.now(),isBot:+bot});
  }
  roster() {
    const s=this.lobby.summary(), rows=[];
    for(let i=0;i<16;i++) {
      if(!(s.validPlayerMask & (1<<i)))continue;
      const p=this.lobby.playerInfo(i);
      const member=Array.from(this.members.values()).find(m=>m.player===i);
      rows.push({player:i,peer:p.peerIndex,host:p.isHost,leader:p.isLeader,team:usesTeams(this.settings)?p.teamIndex:-1,
        bot:p.isBot,ready:p.isReady,progress:p.mapProgress,profile:member?.profile});
    }
    // The synchronous simulation numbers its authority as machine 0 and
    // tracks only humans. Preserve this ordering throughout a match.
    rows.sort((a,b)=>Number(b.host)-Number(a.host)||Number(a.bot)-Number(b.bot)||a.player-b.player);
    return rows;
  }
  publish(notice="") {
    if (this.size) {
      const roster=this.roster(), s=this.lobby.summary();
      const state={type:"state",phase:this.phase,match:this.match,seed:this.seed,roster,settings:this.settings,
        countdown:s.countdownSeconds,loaded:s.mapLoadProgress,notice};
      for (const [ws,m] of this.members) {
        m.slot=roster.findIndex(p=>p.peer===m.peer);
        reply(ws,{...state,local:m.slot});
      }
    }
    this.changed(this);
  }
  setBots(count) {
    const want=Math.min(MAX_PEERS-this.size,count);
    const live=this.roster().filter(p=>p.bot);
    for(let i=live.length-1;i>=want;i--) this.call("leave_peer",live[i].peer,this.now());
    for(let i=live.length;i<want;i++) {
      const id=++this.serial;
      if(this.add(id,true).refuse!==0)break;
    }
    this.settings.bots=this.lobby.summary().playerCount-this.size;
  }
  configure(changes) {
    this.settings=changes;
    this.lobby.configure({privacyMode:2,mapId:MAPS.get(changes.map),teamsEnabled:+usesTeams(changes),
      maxTeams:usesTeams(changes)?2:8,nowMs:this.now()});
    this.setBots(changes.bots);
    for(const p of this.roster()) this.mapStatus(p.peer,4,100,true);
  }
  mapStatus(peer,status,progress,ready) {
    this.call("set_peer_map_status",peer,MAPS.get(this.settings.map),status,progress,+ready);
  }
  join(ws,msg) {
    if(msg?.type!=="open" || msg.v!==VERSION) return reject(ws,"Refresh the game to join.",true);
    if(msg.create===true) {
      if(this.size)return reject(ws,"This room code is in use.",true);
      const opts=settings(msg.settings);
      if(!opts)return reject(ws,"Choose a multiplayer game.",true);
      this.settings=opts;
      this.born=Date.now();
      this.lobby.reset({nowMs:this.now(),rngSeed:random(),mapId:MAPS.get(opts.map),
        teamsEnabled:+usesTeams(opts),maxTeams:usesTeams(opts)?2:8,maxPlayers:MAX_PEERS});
    } else if(!this.size)return reject(ws,"Room not found. Check the invite code.",true);
    if(this.phase!=="lobby")return reject(ws,"This game has already started.",true);
    const id=++this.serial;
    const r=this.add(id,false);
    if(r.refuse)return reject(ws,r.refuse===7?"This lobby is full.":"The lobby declined this join.",true);
    const profile=appearance(msg.profile);
    if(!profile.name)profile.name="Player "+(r.playerIndex+1);
    this.members.set(ws,{id,peer:r.peerIndex,player:r.playerIndex,profile});
    if(msg.create)this.configure(this.settings);
    else this.settings.bots=this.lobby.summary().playerCount-this.size;
    this.publish();
  }

  back() {
    clearTimeout(this.timeout);
    this.timeout=null;
    this.phase="lobby";
    this.call("return_to_pregame",this.now());
    if(this.size) for(const p of this.roster()) this.mapStatus(p.peer,4,100,true);
  }
  disconnect(ws) {
    const member=this.members.get(ws);
    if(!member)return;
    this.members.delete(ws);
    this.call("leave_peer",member.peer,this.now());
    if(!this.size || this.phase!=="lobby")this.back();
    this.publish(member.profile.name+" left.");
  }
  schedule() {
    clearTimeout(this.timeout);
    if(this.phase==="loading") {
      this.timeout=setTimeout(()=>{
        this.back();
        this.publish("A player took too long to load the map.");
      },Math.max(1,120000-(Date.now()-this.startTime)));
    } else if(this.phase==="countdown") {
      this.timeout=setTimeout(()=>this.tick(),1000);
    }
  }
  tick() {
    if(this.phase!=="countdown")return;
    const state=this.call("tick",this.now());
    if(state===2)this.phase="playing";
    else if(!this.lobby.summary().countdownRunning)this.back();
    this.publish();
    this.schedule();
  }
  begin(ws,m) {
    const s=this.lobby.summary();
    if(this.phase==="countdown") {
      // gui_screen_pregame_lobby.cpp allows the leader to advance the countdown.
      if(this.call("start_countdown",m.peer,6,4,this.now()))this.publish();
      return;
    }
    if(this.phase!=="lobby"||m.peer!==s.leaderPeerIndex)return reject(ws,"Only the leader can start a game.");
    this.seed=random();
    this.match=(this.match+1)>>>0;
    this.phase="loading";
    this.startTime=Date.now();
    for(const member of this.members.values()) {
      member.version=null;
      this.mapStatus(member.peer,2,0,false);
    }
    this.publish();
    this.schedule();
  }
  ready(ws,m,msg) {
    if(this.phase!=="loading" || this.match!==msg.match || m.version)return;
    if(typeof msg.version!=="string" || !/^[a-f0-9]{32,64}$/.test(msg.version)){
      this.back();this.publish("Map loading failed.");return;
    }
    m.version=msg.version;
    this.mapStatus(m.peer,4,100,true);
    const s=this.lobby.summary();
    if(s.allPeersSquadReady) {
      if(Array.from(this.members.values()).some(x=>x.version!==m.version)) {
        this.back();this.publish("Game versions differ. Everyone should refresh and rejoin.");return;
      }
      if(!this.call("start_countdown",s.leaderPeerIndex,6,4,this.now())) {
        this.back();this.publish("The game could not start. Check the roster.");return;
      }
      this.phase="countdown";
      this.schedule();
    }
    this.publish();
  }
  message(ws,data) {
    const m=this.members.get(ws);
    if(typeof data!=="string") {
      if(m)this.packet(m,data);
      return;
    }
    if(data.length>MAX_MESSAGE)return reject(ws,"Message too large.",true);
    let msg;
    try {msg=JSON.parse(data);} catch {return reject(ws,"Invalid message.",true);}
    if(!m)return this.join(ws,msg);
    if(!msg || typeof msg!=="object")return;
    const leader=m.peer===this.lobby.summary().leaderPeerIndex;
    switch(msg.type) {
      case "ping": return reply(ws,{type:"pong",time:Number(msg.time)});
      case "start": return this.begin(ws,m);
      case "ready": return this.ready(ws,m,msg);
      case "sync_error":
        if(msg.match===this.match&&this.phase!=="lobby"){
          this.back();
          this.publish("The game fell out of sync. Back in the lobby.");
        }
        return;
      case "return":
        if(leader && this.phase!=="lobby" && msg.match===this.match) {
          if(this.phase==="countdown")this.call("stop_countdown",m.peer,this.now());
          this.back();
          this.publish("The leader returned to the lobby.");
        }
        return;
      case "match_over":
        if(leader && this.phase==="playing" && msg.match===this.match) {
          this.back();
          this.publish("Match complete. Back in the lobby.");
        }
        return;
    }
    if(this.phase!=="lobby")return;
    if(msg.type==="profile") {
      const profile=appearance(msg.profile);
      if(!profile.name)profile.name=m.profile.name;
      m.profile=profile;
    } else if(msg.type==="settings" && leader) {
      const changes=settings(msg.settings);
      if(!changes)return reject(ws,"Choose a multiplayer game.");
      this.configure(changes);
    } else if(msg.type==="team" && usesTeams(this.settings) && [0,1].includes(msg.team)) {
      this.call("set_player_desired_team",m.player,msg.team);
    } else if(msg.type==="balance" && leader && usesTeams(this.settings)) {
      this.call("pick_balanced_teams",2,4,this.lobby.summary().playerCount%2,0,1,1);
    } else return;
    this.publish();
  }
  packet(m,data) {
    if(this.phase!=="playing" || data.byteLength<7 || data.byteLength>MAX_MESSAGE)return;
    const bytes=new Uint8Array(data);
    if(new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(2,true)!==this.match)return;
    const host=m.slot===0;
    if(bytes[0]!== (host?2:1))return;
    bytes[1]=m.slot;
    for(const [ws,p] of this.members)if((p.slot===0)!==host)send(ws,bytes);
  }
}

// Bound the network transport independently of the game's 30 Hz packet clock.
export function acceptMessage(bucket,binary) {
  const now=Date.now();
  if(!bucket.start||now-bucket.start>=1000)Object.assign(bucket,{start:now,text:0,binary:0});
  return binary ? ++bucket.binary<=150 : ++bucket.text<=24;
}
