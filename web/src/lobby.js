import { modeInfo } from "./catalog.js";
import { usesTeams } from "./variant_rules.js";
import { MenuClock } from "./menu_clock.js";
// Adapt pregame_lobby_{multiplayer,mapeditor} to HTML controls. Both the
// hit targets and the artwork use the GUI tag's 1152 x 640 coordinate space.
import { MenuSkin, mapRect, resolveFocusState } from "./menu_skin.js";

const get = id => document.getElementById(id);
function labelText(id,text) {
  const element=get(id);
  if (element.textContent!==text) element.textContent=text;
}
const entries = {
  switch_lobby: "switch-lobby", select_network_mode: "bot-row",
  switch_multiplayer_game: "mode-row", switch_multiplayer_map: "map-row",
  switch_mapeditor_map: "map-row", start_game: "play-btn",
};

function place(element, {x, y, w, h}) {
  Object.assign(element.style, {left:x+"px", top:y+"px", width:w+"px", height:h+"px"});
}

export class Lobby {
  constructor(app, menus, atlas, names) {
    this.app=app;
    this.clock=new MenuClock();
    this.skin=new MenuSkin(menus,atlas);
    this.screen=get("lobby-screen");
    this.strings=menus.strings.pregame_lobby;
    this.canvas=get("lobby-skin");
    this.ctx=this.canvas.getContext("2d");
    this.names=names.slice(0,get("bot-select").options.length);
    this.roster=this.names.map(name=>{
      const li=document.createElement("li");
      li.textContent=name;
      get("lobby-roster").append(li);
      return li;
    });
    this.mapImage=null;
    this.mode=get("mode-select");
    this.bots=get("bot-select");
    this.difficulty=get("difficulty-select");
    this.lastGame=this.mode.value==="5"?"0":this.mode.value;
    this.focused="play-btn";
    this.screen.style.setProperty("--text",menus.colors.default_text.hex);
    this.screen.style.setProperty("--focus",resolveFocusState(menus,"lobby_item","focused").textColor.css);
    this.screen.style.setProperty("--edge",menus.colors.presets.ice.hex);
    get("switch-lobby").onclick=()=>{
      if(this.app.room?.joined)return this.app.room.open();
      if(this.mode.value==="5") {
        this.app.gameOptions?.select(Number(this.lastGame),this.lastRules);
        if(!this.app.gameOptions)this.mode.value=this.lastGame;
      } else {
        this.lastRules=this.app.gameOptions?.rules;
        this.mode.value="5";
      }
      this.changeMode();
    };
    this.mode.onchange=()=>this.changeMode();
    this.bots.onchange=this.difficulty.onchange=()=>{if(!this.app.room?.change())this.app.saveLobby(); this.draw();};
    get("settings-btn").onclick=()=>get("settings").showModal();
    get("armor-btn").addEventListener("focus",()=>this.draw());
    const rows=get("lobby-rows");
    for(const row of rows.children){
      const focus=()=>{
        if(this.focused===row.id)return;
        this.focused=row.id;
        this.draw();
      };
      row.onpointerenter=focus;
      row.onfocusin=focus;
    }
    rows.onpointerleave=()=>{
      this.focused=document.activeElement.closest(".lobby-row")?.id ?? "play-btn";
      this.draw();
    };
    // Leave arrow keys alone within native selects. Tab and Shift+Tab
    // stay available on all layouts, including the compact browser view.
    rows.onkeydown=e=>{
      if(e.target.tagName==="SELECT" || !["ArrowDown","ArrowUp"].includes(e.key))return;
      e.preventDefault();
      const list=this.items.map(el=>el.querySelector("select") || el);
      const i=list.indexOf(e.target);
      list[(i+(e.key==="ArrowDown"?1:-1)+list.length)%list.length].focus();
    };
    window.addEventListener("resize",()=>{if(app.inLobby)this.draw();});
  }

  setPreview(image) {
    const canvas=get("lobby-background");
    canvas.width=image?.width || 1;
    canvas.height=image?.height || 1;
    if (image) canvas.getContext("2d").drawImage(image,0,0);
    this.mapImage=image?canvas:null;
    // The app owns these bitmaps for the lifetime of the lobby.
    this.draw();
  }

  show() {
    // Keep the previewed bot profiles for this match, including playtests.
    if(!this.app.room?.joined)this.app.appearance.assignBots((Date.now()&0xffff)||117,this.roster.length-1);
    this.clock.open();
    get("lobby-overlay").classList.remove("hidden");
    this.focused="play-btn";
    this.draw();
    get(get("play-btn").disabled?"room-info":"play-btn").focus({preventScroll:true});
  }

  changeMode() {
    this.app.gameOptions?.fromSelection();
    if(!this.app.room?.change())this.app.saveLobby();
    if(this.mode.value!=="5")this.lastGame=this.mode.value;
    const moveFocus=this.mode===document.activeElement && this.mode.value==="5";
    this.draw();
    if(moveFocus)get("play-btn").focus();
  }

  draw() {
    const game=modeInfo(Number(this.mode.value)), forge=game.engine==="sandbox";
    const kind=forge?"mapeditor":"multiplayer";
    const screen=this.skin.getScreen("pregame_lobby_"+kind);
    const actions=screen.lists.lobby_list.entries;
    this.items=actions.map(a=>get(entries[a.name]));
    get("mode-row").hidden=forge;
    const vw=window.visualViewport?.width || innerWidth;
    const vh=window.visualViewport?.height || innerHeight;
    const narrow=vw/vh<1.23;
    const scale=Math.min(vw/(narrow?505:1152),vh/640);
    this.screen.classList.toggle("compact",narrow);
    this.screen.style.transform="translate(-50%,-50%) scale("+scale+") translateX("+(narrow?271:0)+"px)";
    const ratio=Math.min(3,Math.max(1,scale*devicePixelRatio));
    const w=Math.round(1152*ratio),h=Math.round(640*ratio);
    if(this.canvas.width!==w || this.canvas.height!==h){
      this.canvas.width=w;
      this.canvas.height=h;
    }
    this.ctx.setTransform(w/1152,0,0,h/640,0,0);
    this.ctx.clearRect(0,0,1152,640);
    const room=this.app.room, state=room?.state, online=!!state;
    // The select changes immediately. Team indices belong to the last
    // roster acknowledged by the room, including during a mode switch.
    const team=usesTeams(online ? state.settings : {mode:game.id,rules:this.app.gameOptions?.rules});
    const count=state?.roster.length ?? 1+Number(this.bots.value);
    const roster=this.names.slice(0,count).map((_,i)=>{
      const color=online ? (team ? state.roster[i].team : room.profiles.colors[i]) :
        (team?i%2:(i||this.app.appearance.color));
      const tint=team?this.skin.meta.colors.tints.bitmap_team[color].rgba:
        [...this.app.appearance.palette[color].map(f=>Math.round(f*255)),1];
      return {tint,showRankTray:false};
    });
    const focusedIndex=this.items.findIndex(row=>row.id===this.focused);
    const motion=this.clock.sample(focusedIndex);
    const layout=this.skin.drawPregameLobby(this.ctx,1152,640,{
      mode:kind, gametype:game.engine, mapImage:this.mapImage, roster,
      focusedIndex, ...motion,
    });
    this.clock.update(this.screen,motion,layout);
    const {frame,regions,lobbyItems,rosterItems,regionAnimations}=layout;
    const s=this.strings;
    labelText("lobby-title",s["header_"+kind]);
    labelText("switch-lobby",online ? "Room options" : s.switch_lobby);
    get("switch-lobby").title=online ? "Players and invitations" : forge?s.header_multiplayer:s.header_mapeditor;
    labelText("play-btn",online && !room.me.leader?"Waiting for leader":s["start_"+kind]);
    labelText("lobby-count",count+(count===1?" player":" players")+(forge?" in test":""));
    const label=forge?s.mapeditor_map_name:s.multiplayer_game_name;
    labelText("lobby-map",label.replace("<lobby-multiplayer-game/>",this.mode.selectedOptions[0].text)
      .replace(/<lobby-(multiplayer|mapeditor)-map\/>/,this.app.mapName));
    for(const [id,key] of [["lobby-title","title"],["lobby-map","game_name"],
        ["lobby-count","players_in_game"],["lobby-options","button_key"]]){
      const animated=regionAnimations?.[key];
      place(get(id),animated?.screen ?? mapRect(frame,regions[key]));
      get(id).style.opacity=animated?.alpha ?? 1;
    }
    this.items.forEach((row,i)=>{
      const item=lobbyItems[i], anim=item.animation;
      place(row,anim?.screen ?? item.bar.screen);
      row.style.opacity=anim?.alpha ?? 1;
      row.style.color=anim?.textColor?.css ?? "";
      row.style.paddingLeft=(item.texts.name.screen.x-item.bar.screen.x)+"px";
      row.classList.toggle("selected",row.id===this.focused);
    });
    this.roster.forEach((li,i)=>{
      const item=rosterItems[i];
      li.hidden=!item;
      if(!item)return;
      const box=item.animation?.screen ?? item.bitmaps.base_color.screen;
      const badge=item.bitmaps.player_emblem.screen,base=item.bitmaps.base_color.screen;
      const image=online ? room.profiles.emblems[i] : this.app.appearance.emblems[i];
      const name=online?room.names[i]:this.names[i];
      if(li.textContent!==name)li.textContent=name;
      const entry=state?.roster[i];
      if(online)li.dataset.tag=entry.leader?"LEADER":entry.bot?"BOT":"";
      else delete li.dataset.tag;
      if (image) {
        this.ctx.globalAlpha=item.animation?.nameAlpha??1;
        this.ctx.drawImage(image,box.x+badge.x-base.x,box.y+badge.y-base.y,badge.w,badge.h);
        this.ctx.globalAlpha=1;
      }
      place(li,box);
      li.style.opacity=item.animation?.nameAlpha ?? 1;
      li.style.paddingLeft=((item.animation?.nameScreen ?? item.texts.name.screen).x-box.x)+"px";
      li.classList.toggle("local",i===(state?.local??0));
    });
  }
}
