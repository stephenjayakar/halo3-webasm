import {maps, modeInfo} from "./catalog.js";
import {usesTeams} from "./variant_rules.js";
import {createCode, roomCode, MatchLink} from "./network.js";

const get = id=>document.getElementById(id);
const MAP_NAMES = new Map(maps.map(m => [m.key, m.name]));
const memberName = "h3.name.1";
const leader = state=>state?.roster[state.local]?.leader;
const hasTeams = state=>usesTeams(state?.settings);
const teamName = team=>team===0 ? "Red" : "Blue";
const roomUrl = code=>new URL("/#join="+code,location.origin).href;

// A private session uses the same pregame screen and settings as offline play.
// The room's compiled membership controller owns the slot order and start gate.
export class Rooms {
  constructor(app) {
    this.app=app;
    this.panel=get("multiplayer");
    this.name=get("player-name");
    this.entry=get("join-code");
    this.state=this.link=this.socket=null;
    try {this.name.value=localStorage.getItem(memberName) || "";} catch {}
    get("multiplayer-btn").onclick=get("room-info").onclick=()=>this.open();
    get("room-close").onclick=()=>this.panel.close();
    this.panel.onclose=()=>{
      clearInterval(this.roomsPoll);
      this.roomsPoll = null;
      if(this.connecting)this.disconnect();
      if(this.app.inLobby)get(this.joined?"room-info":"multiplayer-btn").focus({preventScroll:true});
    };
    get("create-room").onclick=()=>this.connect(true);
    get("refresh-rooms").onclick=()=>this.loadRooms();
    get("delete-room").onclick=()=>this.deleteRoom(this.code, true);
    get("room-form").onsubmit=e=>{
      e.preventDefault();
      if(this.joined) {
        this.updateProfile();
        this.panel.close();
      } else this.connect(false);
    };
    get("leave-room").onclick=()=>this.disconnect("You left the room.");
    get("cancel-start").onclick=()=>this.back();
    get("room-team").onclick=()=>{
      if(this.state)this.send({type:"team",team:1-this.state.roster[this.state.local].team});
    };
    get("balance-teams").onclick=()=>this.send({type:"balance"});
    get("room-copy-link").onclick=get("copy-invite").onclick=()=>this.copy();
    app.appearance.onProfileClose=()=>this.updateProfile();
    window.addEventListener("pagehide",()=>this.disconnect());
    window.addEventListener("offline",()=>{
      if(this.socket)this.disconnect("Connection lost. Rejoin when you're back online.");
    });
    const invite=roomCode(location.hash);
    if(invite) {
      // Keep invites out of requests, persistent settings and subsequent reloads.
      this.entry.value=invite;
      history.replaceState(null,"",location.pathname+location.search);
      this.open();
    }
  }

  get joined(){return !!this.state;}
  get me(){return this.state?.roster[this.state.local];}
  get connecting(){return !!this.socket&&!this.state;}

  profile() {
    const {style,config}=this.app.appearance;
    return {name:this.name.value.trim(),style,config};
  }

  updateProfile() {
    if(this.joined && this.state.phase==="lobby") {
      this.send({type:"profile",profile:this.profile()});
      this.rememberName();
    }
  }

  rememberName() {
    try {localStorage.setItem(memberName,this.name.value.trim());} catch {}
  }

  settings() {
    return {mode:Number(get("mode-select").value),map:get("map-select").value, rules:this.app.gameOptions?.rules,
      bots:Number(get("bot-select").value),difficulty:Number(get("difficulty-select").value)};
  }

  change() {
    if(!this.joined)return false;
    if(this.me.leader && this.state.phase==="lobby")this.send({type:"settings",settings:this.settings()});
    return true;
  }

  notice(message) {
    get(this.panel.open?"room-error":"room-notice").textContent=message || "";
  }

  open() {
    this.refresh();
    get("room-error").textContent="";
    if(!this.panel.open)this.panel.showModal();
    if(this.joined)this.name.value=this.me.profile.name;
    else {
      this.loadRooms();
      clearInterval(this.roomsPoll);
      this.roomsPoll = setInterval(() => {
        if (this.panel.open && !this.joined && !this.connecting) this.loadRooms();
      }, 4000);
    }
    (this.entry.value && !this.joined ? get("join-room") : this.name).focus();
  }

  async loadRooms() {
    const list = get("active-rooms");
    const empty = get("rooms-empty");
    if (!list || !empty) return;
    try {
      const resp = await fetch("/multiplayer/rooms", { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const rooms = Array.isArray(data?.rooms) ? data.rooms : [];
      this.renderRooms(rooms);
    } catch {
      list.replaceChildren();
      empty.hidden = false;
      empty.textContent = "Unable to load active lobbies.";
    }
  }

  renderRooms(rooms) {
    const list = get("active-rooms");
    const empty = get("rooms-empty");
    if (!list || !empty) return;
    if (!rooms.length) {
      list.replaceChildren();
      empty.hidden = false;
      empty.textContent = "No active lobbies yet — create one above.";
      return;
    }
    empty.hidden = true;
    list.replaceChildren(...rooms.map(room => {
      const li = document.createElement("li");
      li.className = "active-room-item";
      const meta = document.createElement("div");
      meta.className = "room-meta";
      const title = document.createElement("strong");
      const mapName = MAP_NAMES.get(room.map) || room.map;
      const modeName = room.variantName || modeInfo(room.mode)?.name || "Multiplayer";
      title.textContent = `${room.leader} · ${mapName} · ${modeName}`;
      const sub = document.createElement("small");
      const humans = room.humans ?? 1;
      const maxP = room.maxPlayers ?? 8;
      const status = room.phase === "lobby" ? (humans >= maxP ? "Full" : "In lobby") : "In game";
      sub.textContent = `${humans}/${maxP} players${room.bots ? ` + ${room.bots} bots` : ""} · ${status} · ${room.code}`;
      meta.append(title, sub);

      const actions = document.createElement("div");
      actions.className = "room-actions";
      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.className = "room-join-btn";
      const canJoin = room.phase === "lobby" && humans < maxP && !this.connecting;
      joinBtn.disabled = !canJoin;
      joinBtn.textContent = room.phase !== "lobby" ? "In game" : humans >= maxP ? "Full" : "Join";
      joinBtn.onclick = () => this.connect(false, room.code);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "room-del-btn";
      delBtn.textContent = "Delete";
      delBtn.disabled = this.connecting;
      delBtn.onclick = () => this.deleteRoom(room.code, false);

      actions.append(joinBtn, delBtn);
      li.append(meta, actions);
      return li;
    }));
  }

  async deleteRoom(code, fromInside = false) {
    if (!code) return;
    try {
      const resp = await fetch("/multiplayer/" + code, { method: "DELETE" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      if (fromInside && this.code === code) {
        this.disconnect("Room deleted.");
        this.loadRooms();
      } else {
        this.notice(`Deleted room ${code}.`);
        await this.loadRooms();
      }
    } catch {
      this.notice("Could not delete room.");
    }
  }

  async copy() {
    if(!this.state)return;
    try {
      await navigator.clipboard.writeText(roomUrl(this.code));
      this.notice("Invite link copied.");
    } catch {
      if(!this.panel.open)this.open();
      get("room-url").select();
      this.notice("Copy the selected link to invite a player.");
    }
  }

  send(message) {
    if(this.socket?.readyState!==WebSocket.OPEN)return;
    if(this.socket.bufferedAmount>1024*1024) {
      this.disconnect("Connection stalled. Rejoin the room.");
      return;
    }
    this.socket.send(message instanceof ArrayBuffer ? message : JSON.stringify(message));
  }

  connect(create, explicitCode = null) {
    if(this.socket)return;
    const code=create ? createCode() : (explicitCode || roomCode(this.entry.value));
    if(!code)return this.notice("Enter a 5-character room code or invite link.");
    const settings=this.settings();
    if(settings.mode===5)settings.mode=Number(this.app.lobby.lastGame);
    this.offline=this.settings();
    this.code=code;
    this.rememberName();
    const url=new URL("/multiplayer/"+code,location.origin);
    url.protocol=url.protocol==="https:"?"wss:":"ws:";
    const ws=this.socket=new WebSocket(url);
    ws.binaryType="arraybuffer";
    this.refresh();
    this.notice(create ? "Creating room…" : "Joining room…");
    this.timeout=setTimeout(()=>{
      if(ws===this.socket && this.connecting)this.disconnect("No response from the room. Try again.");
    },15000);
    ws.onopen=()=>{
      if(ws!==this.socket)return;
      this.send({type:"open",v:1,create,profile:this.profile(),settings});
    };
    ws.onmessage=({data})=>{
      if(ws!==this.socket)return;
      if(typeof data!=="string") {
        if(this.link) {
          this.link.receive(data);
          this.app.serviceMatch();
          this.checkSync();
        }
        return;
      }
      const msg=JSON.parse(data);
      if(msg.type==="error") {
        if(this.connecting)this.disconnect(msg.error);
        else this.notice(msg.error);
      } else if(msg.type==="state")this.enter(msg);
    };
    ws.onclose=()=>{
      if(this.socket===ws)this.disconnect(this.joined?
        "Disconnected. Rejoin using the invite code.":"Unable to reach multiplayer. Refresh and try again.");
    };
  }

  disconnect(message="") {
    const ws=this.socket, joined=this.joined;
    clearTimeout(this.timeout);
    clearInterval(this.keepalive);
    this.socket=this.state=null;
    this.clearMatch();
    if(ws) {
      ws.onclose=ws.onmessage=ws.onopen=null;
      ws.close();
    }
    if(joined) {
      this.applySettings(this.offline);
      this.app.returnLobby();
    }
    this.refresh();
    this.notice(message);
  }

  visibilityChanged() {
    clearInterval(this.background);
    if(!this.link)return;
    if(document.hidden)this.app.audio.match?.stop();
    // Browsers may throttle timers. Incoming match packets also wake this path.
    this.background=setInterval(()=>this.app.serviceMatch(),1000/30);
  }

  clearMatch() {
    clearInterval(this.background);
    get("network-wait").hidden=true;
    this.link?.close();
    this.link=null;
    this.syncFailed=false;
    this.loading=null;
    this.finishedMatch=null;
  }

  applySettings(settings) {
    if(!settings)return;
    for(const [key,id] of [["mode","mode-select"],["map","map-select"],["bots","bot-select"],["difficulty","difficulty-select"]])
      get(id).value=String(settings[key]);
    this.app.gameOptions?.select(settings.mode,settings.rules);
    this.app.useLobbyMap();
    if(settings.mode!==5)this.app.lobby.lastGame=String(settings.mode);
  }

  enter(state) {
    const old=this.state;
    // Closing the dialog can restore focus, and applying a different map
    // immediately redraws its preview. Both paths need this roster's
    // colors and emblems before the new room state becomes observable.
    if(!old || state.phase==="lobby" || state.phase==="loading") {
      this.names=state.roster.map((row,i)=>row.profile?.name || this.app.lobby.names[i]);
      this.profiles=this.app.appearance.roomProfiles(state.roster,state.seed || 117);
    }
    this.state=state;
    if(!old) {
      clearTimeout(this.timeout);
      clearInterval(this.roomsPoll);
      this.roomsPoll = null;
      this.panel.close();
      this.entry.value="";
      this.keepalive=setInterval(()=>this.send({type:"ping",time:Date.now()}),15000);
    }
    this.applySettings(state.settings);
    this.refresh();
    if(state.phase==="lobby") {
      if(old && old.phase!=="lobby") {
        this.clearMatch();
        this.app.returnLobby();
      }
      this.app.lobby.draw();
      this.notice(state.notice || (this.me.leader ?
        "Share the invite link, then start the game." :
        "Waiting for "+state.roster.find(p=>p.leader)?.profile?.name+" to start the game."));
      return;
    }

    if(state.phase==="loading" && this.loading!==state.match) {
      this.loading=state.match;
      this.load(state);
    } else if(state.phase==="countdown") {
      get("load-text").textContent="Starting in "+state.countdown+"…";
    } else if(state.phase==="playing" && !this.link) {
      try {
        this.link=new MatchLink(this.app.wasm,state,this.names,packet=>this.send(packet));
        this.lastProgress=performance.now();
        this.app.startMatch(state).catch(err=>this.failure(err));
      } catch(err) {this.failure(err);}
    }
  }

  async load(state) {
    if(this.panel.open)this.panel.close();
    if(get("settings").open)get("settings").close();
    this.app.gameOptions?.close();
    if(this.app.appearance.open)this.app.appearance.close();
    const ws=this.socket;
    try {
      await this.app.prepareMatch(true);
      if(this.socket!==ws || this.loading!==state.match)return;
      if(this.app.wasm.sim_set_bot_difficulty(state.settings.difficulty)!==0)
        throw new Error("Invalid bot difficulty");
      get("load-text").textContent="Waiting for players to load…";
      this.send({type:"ready",match:state.match,version:this.app.revision});
    } catch(err) {
      if(this.socket!==ws || this.loading!==state.match)return;
      console.error(err);
      this.send({type:"ready",match:state.match,version:null});
      this.disconnect("Could not load the match. "+err.message);
    }
  }

  failure(error) {
    console.error(error);
    if(this.state && !this.syncFailed) {
      this.syncFailed=true;
      this.send({type:"sync_error",match:this.state.match});
    }
  }

  progress(now,ticks) {
    if(!this.link)return;
    // Presentation only. The synchronous world stays in charge of which
    // updates may run. network_configuration.cpp observer.channel_activity_timeout.
    if(ticks)this.lastProgress=now;
    const wait=get("network-wait");
    if(this.app.paused || ticks || now-this.lastProgress<2000) {
      if(!wait.hidden)wait.hidden=true;
      return;
    }
    if(wait.hidden) {
      wait.textContent=(this.state.local===0 ? "Waiting for players" : "Waiting for the host")+
        " · Esc for menu";
      wait.hidden=false;
    }
  }

  checkSync() {
    if(!this.syncFailed && this.link?.failed)this.failure(new Error("Lost synchronous game updates."));
  }

  start() {
    if(!this.joined || !this.me.leader || this.state.phase!=="lobby")return;
    this.app.audio.unlock();
    this.send({type:"start"});
  }

  back() {
    if(!this.state)return;
    if(this.me.leader)this.send({type:"return",match:this.state.match});
    else this.disconnect("You left the room.");
  }

  finishMatch() {
    if(!this.state || this.state.phase!=="playing" || !this.me.leader)return;
    if(this.finishedMatch===this.state.match)return;
    this.finishedMatch=this.state.match;
    this.send({type:"match_over",match:this.state.match});
  }

  refresh() {
    const state=this.state, online=!!state, lead=leader(state);
    get("multiplayer-btn").hidden=get("room-setup").hidden=online;
    get("room-tools").hidden=get("room-details").hidden=!online;
    get("create-room").disabled=get("join-room").disabled=this.connecting;
    get("multiplayer-title").textContent=online ? "Private room" : "Multiplayer";
    get("room-team").hidden=!hasTeams(state);
    get("balance-teams").hidden=!lead || !hasTeams(state);
    get("cancel-start").hidden=!online;
    get("cancel-start").textContent=lead?"Cancel start":"Leave room";
    for(const id of ["map-select","mode-select","difficulty-select","bot-select","play-btn"])
      get(id).disabled=online && !lead;
    get("mode-select").querySelector('[value="5"]').disabled=online;
    const humans=state?.roster.filter(p=>!p.bot).length ?? 1;
    for (const opt of get("bot-select").options)opt.disabled=Number(opt.value)>8-humans;
    if(!online)return;
    get("room-url").value=roomUrl(this.code);
    get("room-code").textContent=this.code;
    get("room-team").textContent=teamName(this.me.team)+" ⇄";
    get("room-team").title="Switch to "+teamName(1-this.me.team)+" team";
    get("room-players").replaceChildren(...state.roster.map((p,i)=>{
      const li=document.createElement("li"),tag=document.createElement("small");
      li.append(this.names[i],tag);
      tag.textContent=[p.leader?"Leader":p.bot?"Bot":"",i===state.local?"You":"",
        hasTeams(state)?teamName(p.team):""].filter(Boolean).join(" · ");
      return li;
    }));
  }
}
