import { MenuClock } from "./menu_clock.js";
// Input, menu, persistence and frame plumbing for the local map editor.
// The WASM module owns object selection, quotas, poses and variant validation.
import { BTN } from "./input.js";
import { mapRect, resolveColor, resolveFocusState } from "./menu_skin.js";

const $=id=>document.getElementById(id);
const vehicleNames={
  warthog_gauss:"Gauss Warthog",brute_chopper:"Chopper",mauler:"Prowler",
  machinegun_turret:"Machine Gun Turret",plasma_cannon:"Plasma Cannon",
  behemoth:"Elephant",wraith_anti_air:"Anti-Air Wraith",hornet_lite:"Transport Hornet",
  warthog_troop:"Troop Warthog",warthog_wrecked_turret:"Warthog (Damaged Turret)",
  shade:"Shade Turret"
};
const categories=["weapon","vehicle","equipment","variant"];
const listKeys={weapon:"category_weapons",vehicle:"category_vehicles",equipment:"category_equipment"};
const fallbackTitles={weapon:"WEAPONS",vehicle:"VEHICLES",equipment:"EQUIPMENT",variant:"MAP VARIANTS"};
const action={grab:0,create:1,duplicate:2,remove:3,cancel:4,undo:5,redo:6,reset:7,clear:8,time:9};
const pretty=id=>id.replaceAll("_"," ").replace(/\b\w/g,c=>c.toUpperCase());
const stripColor=text=>String(text||"").replace(/<color[^>]*>[\s\S]*?<\/color>/gi,"").trim();
const decoder=new TextDecoder();
const encode=new TextEncoder();
function place(el,{x,y,w,h}) {
  Object.assign(el.style,{left:x+"px",top:y+"px",width:w+"px",height:h+"px"});
}
function row(list,...values) {
  const b=document.createElement("button");
  for(const v of values) {
    const span=document.createElement("span");
    span.textContent=v;
    b.append(span);
  }
  list.append(b);
  return b;
}

export class ForgeEditor {
  constructor(app,{monitor,palette},labels,map=app.map) {
    this.app=app;
    this.s=app.wasm;
    this.clock=new MenuClock();
    this.catalog={monitor,palette};
    this.labels=new Map([...labels,["claymore_grenade","Spike Grenade"]]);
    this.enabled=false;
    this.editing=false;
    this.menu=false;
    this.category="weapon";
    this.wheel=0;
    this.noticedUntil=0;
    this.prefix="h3web.forge.v1."+map+".";
    this.ctx=null;
    this._skinReady=false;
    this._laidOut=false;
    this._rowHeight=25;
    this._visibleCount=9;
    this._compactBounds={dx:-329,dy:-26,w:336,h:428};
    this._focusedBtn=null;
    this._lastDrawKey="";
    this._bind();
  }

  bindMap(sim,map,{monitor,palette}) {
    // Map changes inside a room keep the same page and DOM listeners.
    this.s=sim;
    this.catalog={monitor,palette};
    this.prefix="h3web.forge.v1."+map+".";
    this._lastDrawKey="";
  }

  label(entry) {
    if(entry.kind!=="vehicle") return this.labels.get(entry.id) || pretty(entry.id);
    const base=entry.id.replace(/_snow$/,"");
    return (vehicleNames[base] || pretty(base))+(entry.id===base?"":" (Snow)");
  }

  _read(save=false) {
    const s=this.s,n=s.sim_forge_json(save);
    if(!n) throw Error("Forge data is unavailable");
    return JSON.parse(decoder.decode(new Uint8Array(s.memory.buffer,s.sim_forge_ptr(),n)));
  }

  _load(data,variant) {
    const bytes=encode.encode(JSON.stringify(data)),ptr=this.s.sim_alloc(bytes.length);
    if(!ptr) throw Error("Could not allocate the map variant");
    try {
      new Uint8Array(this.s.memory.buffer,ptr,bytes.length).set(bytes);
      return this._result(this.s.sim_forge_load(ptr,bytes.length,variant));
    } finally {
      this.s.sim_free(ptr,bytes.length);
    }
  }

  _result(rc) {
    if(rc===0) return true;
    const s=this.s;
    this.notice(decoder.decode(new Uint8Array(s.memory.buffer,s.sim_last_error_ptr(),s.sim_last_error_len())));
    return false;
  }

  notice(message) {
    $("forge-notice").textContent=message;
    $("forge-notice").classList.remove("hidden");
    this.noticedUntil=performance.now()+2450;
  }

  _draft() {
    try {localStorage.setItem(this.prefix+"draft",JSON.stringify(this._read(true)));}
    catch {this.notice("Automatic save unavailable in this browser");}
  }

  _saves() {
    try {
      const data=JSON.parse(localStorage.getItem(this.prefix+"maps")||"[]");
      if(Array.isArray(data)) return data.filter(s=>s && typeof s.name==="string" && s.variant?.map===this.app.map);
    } catch {this.notice("Could not read local variants");}
    return [];
  }

  save(name) {
    const label=name.trim().slice(0,32)||this.app.mapName;
    const maps=this._saves().filter(m=>m.name!==label);
    maps.unshift({name:label,variant:this._read(true)});
    try {localStorage.setItem(this.prefix+"maps",JSON.stringify(maps));}
    catch {this.notice("Could not save to this browser");return;}
    $("variant-name").value=label;
    this.notice("Saved "+label);
    if(this.menu) this.showList();
  }

  load(saved) {
    if(!this._load(saved.variant,true)) return;
    this.app.physics.reset();
    this._draft();
    this.readState();
    $("variant-name").value=saved.name;
    this.showMenu(false);
    this.notice("Loaded "+saved.name);
  }

  start(bots,seed) {
    this.bots=bots;
    this.seed=seed;
    this.enabled=this.editing=this._load(this.catalog,false);
    if(!this.enabled) return;
    $("variant-name").value=this.app.mapName;
    try {
      const draft=localStorage.getItem(this.prefix+"draft");
      if(draft && this._load(JSON.parse(draft),true)) this.notice("Restored local Forge draft");
    } catch {this.notice("Could not restore the draft");}
    this.wheel=0;
    this.yaw=this.app.input.yaw;
    this.pitch=this.app.input.pitch;
    this.readState();
    this.hints();
  }

  end() {
    this.enabled=this.editing=this.menu=false;
    this.state=null;
    this._focusedBtn=null;
    this._lastDrawKey="";
    for(const id of ["forge-menu","forge-hints","forge-notice"]) $(id).classList.add("hidden");
  }

  readState() {
    this.state=this._read();
    this.focus=this.s.sim_forge_focus();
    this.hints();
  }

  command(command,arg=0) {
    const wasHeld=!!this.state.holding;
    const rc=this.s.sim_forge_command(command,arg);
    this.readState();
    if(!this._result(rc))return false;
    if([action.remove,action.undo,action.redo,action.time,action.reset,action.clear].includes(command)
        || (wasHeld && (command===action.grab || command===action.duplicate)))this._draft();
    if(this.menu && command!==action.create) this.showList();
    return true;
  }

  toggle() {
    if(!this._result(this.s.sim_forge_toggle(this.bots,this.seed)))return;
    this.editing=!this.editing;
    const app=this.app;
    app.audio.beginMatch();
    app.physics.reset();
    app.renderer.surfaceHits.reset();
    app.renderer.animator.states.clear();
    app.renderer._unitPoses.length=0;
    app.lastHud=null;
    app._pendingSwitchGrenade=0;
    app._lastSpawnSeq=null;
    app._wasAlive=true;
    app._syncLookFromFrame();
    app.input._clearState();
    this.wheel=0;
    if(this.menu)this.showMenu(false);
    if(this.editing)this.readState();
    else this._draft();
    this.hints();
  }

  hints() {
    const show=this.enabled&&!this.menu&&!this.app.paused&&!this.app.inLobby;
    $("forge-hints").classList.toggle("hidden",!show);
    if(!show) return;
    const {holding,selected,palette,valid}=this.state;
    const title=selected ? this.label(palette[selected.entry]) : "Forge";
    $("forge-mode").textContent=this.editing ? title : "Playtest";
    let groups=[[["T","Return to editor"]]];
    if(this.editing) {
      if(holding) {
        groups=[
          [[valid?"Click":"",valid?"Place":"Move into open space"],["Right click","Cancel"]],
          [["R + mouse","Rotate"],["Wheel","Distance"]],
          [["Q / F","Roll"],["X","Delete"]],
        ];
      } else if(selected) {
        groups=[
          [["Click","Grab"],["V","Duplicate"],["X","Delete"]],
          [["P","Respawn ? "+(selected.respawn ? selected.respawn+" s" : "Never")]],
          [["B","Object menu"],["T","Playtest"]],
        ];
      } else {
        groups=[
          [["B","Object menu"],["T","Playtest"]],
          [["Space / Ctrl","Rise / descend"]],
        ];
      }
    }
    const help=$("forge-help");
    help.replaceChildren();
    for(const items of groups) {
      const line=document.createElement("div");
      line.className="forge-hint-row";
      for(const [key,label] of items) {
        const item=document.createElement("span");
        item.className="forge-hint";
        if(key) {
          const k=document.createElement("b");
          k.textContent=key;
          item.append(k," ");
        }
        item.append(label);
        line.append(item);
      }
      help.append(line);
    }
  }

  _skin() {
    const skin=this.app.lobby?.skin;
    return skin?.ready ? skin : null;
  }

  _categoryLabel(cat) {
    const key=listKeys[cat];
    const raw=key ? this._skin()?.meta?.strings?.sandbox_ui?.[key] : null;
    return raw ? stripColor(raw) : fallbackTitles[cat];
  }

  _initSkin(skin) {
    if(this._skinReady || !skin) return;
    this._skinReady=true;
    const meta=skin.meta,screen=$("forge-screen");
    const focused=resolveFocusState(meta,"forge_item","focused");
    const unfocused=resolveFocusState(meta,"forge_item","unfocused");
    const disabled=resolveFocusState(meta,"forge_item","disabled");
    if(unfocused?.textColor) screen.style.setProperty("--forge-text",unfocused.textColor.css);
    if(unfocused?.countColor) screen.style.setProperty("--forge-count",unfocused.countColor.css);
    if(unfocused?.costColor) screen.style.setProperty("--forge-cost",unfocused.costColor.css);
    if(focused?.textColor) screen.style.setProperty("--forge-focus-text",focused.textColor.css);
    if(focused?.countColor) screen.style.setProperty("--forge-focus-count",focused.countColor.css);
    if(focused?.costColor) screen.style.setProperty("--forge-focus-cost",focused.costColor.css);
    if(disabled?.text_color) screen.style.setProperty("--forge-disabled",resolveColor(meta,disabled.text_color,1).css);
    screen.style.setProperty("--forge-edge",resolveColor(meta,"ice",1).css);
    screen.style.setProperty("--forge-header",resolveColor(meta,"default_text",1).css);
    screen.style.setProperty("--forge-shadow",resolveColor(meta,"shadow",1).css);
    const ui=meta.strings?.sandbox_ui;
    if(ui) {
      if(ui.number) $("forge-col-number").textContent=ui.number;
      if(ui.object) $("forge-col-object").textContent=ui.object;
      if(ui.cost) $("forge-col-cost").textContent=ui.cost;
    }
    for(const b of $("forge-tabs").children) b.textContent=this._categoryLabel(b.dataset.category);
  }

  _applyLayout(layout) {
    const {frame,regions,listItems,prevArrow,nextArrow}=layout;
    const win=mapRect(frame,regions.window);
    const header=mapRect(frame,regions.header_bar);
    const colsBg=mapRect(frame,regions.columns_bg);
    const listBox=mapRect(frame,regions.object_list);
    const lbBox=mapRect(frame,regions.lb);
    const rbBox=mapRect(frame,regions.rb);
    const titleBox=mapRect(frame,regions.category_title);
    const colNum=mapRect(frame,regions.col_number);
    const colObj=mapRect(frame,regions.col_object);
    const colCost=mapRect(frame,regions.col_cost);
    const keyBox=mapRect(frame,regions.button_key);
    const topY=win.y-88;
    this._compactBounds={
      dx:frame.authoredWidth*0.5-(win.x+win.w*0.5),
      dy:frame.authoredHeight*0.5-((topY+win.y1)*0.5),
      w:win.w+16,
      h:(win.y1-topY)+20,
    };
    place($("forge-status"),{x:win.x,y:topY,w:win.w,h:24});
    place($("forge-detail"),{x:win.x,y:win.y-62,w:win.w,h:32});
    place($("forge-tabs"),{x:win.x,y:win.y-28,w:win.w,h:26});
    const bumperW=Math.min(34,lbBox.w,rbBox.w);
    place($("forge-prev-cat"),{x:lbBox.x,y:header.y,w:bumperW,h:header.h});
    place($("forge-title"),{x:titleBox.x,y:header.y,w:titleBox.w,h:header.h});
    place($("forge-next-cat"),{x:rbBox.x1-bumperW,y:header.y,w:bumperW,h:header.h});
    place($("forge-col-number"),{x:colNum.x,y:colsBg.y,w:colNum.w,h:colsBg.h});
    place($("forge-col-object"),{x:colObj.x,y:colsBg.y,w:colObj.w,h:colsBg.h});
    place($("forge-col-cost"),{x:colCost.x,y:colsBg.y,w:colCost.w,h:colsBg.h});
    place($("forge-variants-head"),{x:colNum.x,y:colsBg.y,w:win.x1-colNum.x-10,h:colsBg.h});
    const list=$("forge-list");
    place(list,listBox);
    place($("forge-variants"),listBox);
    if(listItems.length>0 && listItems[0].bar) {
      const first=listItems[0],bar=first.bar.screen;
      const stepY=listItems.length>1 ? listItems[1].bar.screen.y-bar.y : bar.h;
      this._rowHeight=stepY;
      this._visibleCount=listItems.length;
      list.style.setProperty("--row-h",stepY+"px");
      if(first.texts.items_left) {
        list.style.setProperty("--col-count-x",(first.texts.items_left.screen.x-bar.x)+"px");
        list.style.setProperty("--col-count-w",first.texts.items_left.screen.w+"px");
      }
      if(first.texts.name && first.texts.item_cost) {
        const nameX=first.texts.name.screen.x-bar.x;
        const costRight=bar.x1-first.texts.item_cost.screen.x1;
        const costW=50;
        const nameW=Math.max(80,first.texts.item_cost.screen.x1-first.texts.name.screen.x-costW-4);
        list.style.setProperty("--col-name-x",nameX+"px");
        list.style.setProperty("--col-name-w",nameW+"px");
        list.style.setProperty("--col-cost-right",costRight+"px");
        list.style.setProperty("--col-cost-w",costW+"px");
      }
    }
    if(prevArrow) place($("forge-prev-arrow"),prevArrow);
    if(nextArrow) place($("forge-next-arrow"),nextArrow);
    const footTop=Math.min(keyBox.y,win.y1-28);
    place($("forge-footer"),{
      x:keyBox.x,
      y:footTop,
      w:Math.min(keyBox.w,win.x1-keyBox.x-8),
      h:Math.max(24,win.y1-footTop-2),
    });
  }

  drawSkin(force=false) {
    if(!this.menu) return;
    const skin=this._skin();
    if(!skin) return;
    this._initSkin(skin);
    const screen=$("forge-screen"),canvas=$("forge-skin"),list=$("forge-list");
    if(!this.ctx) this.ctx=canvas.getContext("2d");
    const authoredW=skin.meta.authored?.width || 1152;
    const authoredH=skin.meta.authored?.height || 640;
    const vw=window.innerWidth,vh=window.innerHeight,dpr=window.devicePixelRatio || 1;
    const variants=this.category==="variant";
    const listKey=listKeys[this.category] || "category_weapons";

    const applyTransform=()=>{
      const narrow=vw<720 || vw/Math.max(1,vh)<1.23;
      const b=this._compactBounds;
      const scale=narrow
        ? Math.min(Math.max(1,vw-16)/b.w,Math.max(1,vh-16)/b.h)
        : Math.min(vw/authoredW,vh/authoredH);
      screen.classList.toggle("compact",narrow);
      screen.style.transform=narrow
        ? `translate(-50%,-50%) scale(${scale}) translate(${b.dx}px,${b.dy}px)`
        : `translate(-50%,-50%) scale(${scale})`;
      const ratio=Math.min(3,Math.max(1,scale*dpr));
      const cw=Math.round(authoredW*ratio),ch=Math.round(authoredH*ratio);
      if(canvas.width!==cw || canvas.height!==ch) {
        canvas.width=cw;
        canvas.height=ch;
      }
      this.ctx.setTransform(cw/authoredW,0,0,ch/authoredH,0,0);
    };

    if(!this._laidOut) {
      applyTransform();
      this.ctx.clearRect(0,0,authoredW,authoredH);
      const init=skin.drawForgeMenu(this.ctx,authoredW,authoredH,{
        category:listKey,focusedSlot:-1,hasPrev:false,hasNext:false,
      });
      if(!init) return;
      this._applyLayout(init);
      this._laidOut=true;
      force=true;
    }

    const rowH=this._rowHeight || 25;
    const visibleCount=this._visibleCount || 9;
    let focusedSlot=-1,hasPrev=false,hasNext=false;
    if(!variants) {
      hasPrev=list.scrollTop>1;
      hasNext=list.scrollTop+list.clientHeight<list.scrollHeight-1;
      if(this._focusedBtn && this._focusedBtn.parentElement===list && !this._focusedBtn.disabled) {
        const rel=this._focusedBtn.offsetTop-list.scrollTop;
        if(rel>=-1 && rel+rowH<=list.clientHeight+1) {
          const slot=Math.round(rel/rowH);
          if(slot>=0 && slot<visibleCount) focusedSlot=slot;
        }
      }
    }

    const drawKey=`${listKey}|${variants?1:0}|${focusedSlot}|${hasPrev?1:0}|${hasNext?1:0}|${vw}x${vh}@${dpr}`;
    if(!force && this._lastDrawKey===drawKey) return;
    this._lastDrawKey=drawKey;

    applyTransform();
    this.ctx.clearRect(0,0,authoredW,authoredH);
    const motion=this.clock.sample(focusedSlot);
    const layout=skin.drawForgeMenu(this.ctx,authoredW,authoredH,{
      category:listKey,focusedSlot,hasPrev,hasNext,...motion,
    });
    this.clock.update(screen,motion,layout);
    const animations=layout.regionAnimations;
    // The editor screen uses authored opacity transitions with a stationary
    // list. Keep the native scroll and form hit boxes in the same locations.
    const opacity=animations?.window?.alpha ?? 1;
    screen.style.setProperty("--entry-alpha",opacity);
    list.style.opacity=animations?.object_list?.alpha ?? opacity;
    $("forge-title").style.opacity=animations?.category_title?.alpha ?? opacity;
    $("forge-footer").style.opacity=animations?.button_key?.alpha ?? opacity;
    $("forge-prev-arrow").classList.toggle("hidden",!hasPrev);
    $("forge-next-arrow").classList.toggle("hidden",!hasNext);
    list.dataset.focusedSlot=String(focusedSlot);
    list.dataset.hasPrev=String(hasPrev);
    list.dataset.hasNext=String(hasNext);
  }

  cycleCategory(delta) {
    const next=(categories.indexOf(this.category)+delta+categories.length)%categories.length;
    this.category=categories[next];
    this.showList();
  }

  _scrollRows(delta) {
    const list=$("forge-list");
    const step=this._rowHeight || 25;
    const maxTop=Math.max(0,list.scrollHeight-list.clientHeight);
    const next=Math.min(maxTop,Math.max(0,Math.round(list.scrollTop/step)*step+delta*step));
    if(next!==list.scrollTop) {
      list.scrollTop=next;
      this.clock.arrow(delta);
      this.drawSkin(true);
    }
  }

  showMenu(open,category=this.category) {
    if(open && this.state.holding) {
      this.notice("Place or cancel the held object first");
      return;
    }
    if (open && !this.menu) this.clock.open();
    this.menu=open;
    this.category=category;
    $("forge-menu").classList.toggle("hidden",!open);
    this.app.input.setGameplayActive(!open && !this.app.paused && !this.app.inLobby);
    if(open){
      this.readState();
      this.showList();
    }else{
      this.app.input.requestLock();
    }
    this.hints();
  }

  showList() {
    const {budget,spent,undo,redo,palette}=this.state;
    const variants=this.category==="variant";
    const skin=this._skin();
    if(skin) this._initSkin(skin);
    const idx=categories.indexOf(this.category);
    const titleEl=$("forge-title");
    titleEl.textContent="";
    titleEl.append(this._categoryLabel(this.category)+" ");
    const badge=document.createElement("span");
    badge.className="forge-cat-index";
    badge.textContent=`(${idx+1} of ${categories.length})`;
    titleEl.append(badge);
    $("forge-map-label").textContent=this.app.mapName;
    $("forge-budget").textContent="$"+(budget-spent)+" / $"+budget;
    for(const b of $("forge-tabs").children) b.setAttribute("aria-pressed",String(b.dataset.category===this.category));
    for(const id of ["forge-col-number","forge-col-object","forge-col-cost"]) $(id).classList.toggle("hidden",variants);
    $("forge-variants-head").classList.toggle("hidden",!variants);
    $("forge-variants-head").textContent=this.app.mapName+" · Local Saves";
    const list=$("forge-list"),detail=$("forge-detail");
    list.classList.toggle("hidden",variants);
    $("forge-variants").classList.toggle("hidden",!variants);
    this._focusedBtn=null;
    this._lastDrawKey="";
    if(variants) {
      const selected=this.state.selected;
      $("forge-properties").classList.toggle("hidden",!selected);
      if(selected) {
        $("forge-variants-head").textContent=this.label(palette[selected.entry]);
        $("forge-respawn").value=String(selected.respawn);
        this._delayLabel();
      }
      $("forge-undo").disabled=!undo;
      $("forge-redo").disabled=!redo;
      $("forge-clear").disabled=!this.state.count;
      const saves=$("forge-saves");
      saves.replaceChildren();
      for(const saved of this._saves()) {
        const b=row(saves,saved.name,"Load");
        b.type="button";
        b.onclick=()=>this.load(saved);
      }
      detail.textContent=selected
        ? "Respawn delay in seconds. Set 0 for Never. Changes apply to this object only."
        : "Saved on this device. Restoring or clearing a layout can be undone with Ctrl + Z.";
      this.drawSkin(true);
      return;
    }
    list.replaceChildren();
    palette.forEach((p,i)=>{
      if(p.kind!==this.category)return;
      const count=p.limit-p.placed;
      const button=row(list,String(count),this.label(p),"$"+p.price);
      button.type="button";
      button.dataset.entry=p.id;
      button.disabled=!count || spent+p.price>budget;
      const focus=()=>{
        if(button.disabled || this._focusedBtn===button) return;
        this._focusedBtn?.classList.remove("current");
        button.classList.add("current");
        this._focusedBtn=button;
        const src=p.source==="riverworld"?"Valhalla":pretty(p.source);
        detail.textContent=this.label(p)+" · "+count+" / "+p.limit+" available · "+src+" limits";
        this.drawSkin();
      };
      button.onpointerenter=button.onfocus=focus;
      button.onclick=()=>{
        if(this.command(action.create,i))this.showMenu(false);
      };
    });
    list.scrollTop=0;
    const first=list.querySelector("button:enabled");
    if(first) first.onfocus();
    else {
      detail.textContent="No objects available within the remaining budget.";
      this.drawSkin(true);
    }
  }

  _delayLabel() {
    const value=$("forge-respawn").valueAsNumber;
    $("forge-delay-unit").textContent=value===0?"Never":value===1?"second":"seconds";
  }

  _bind(){
    for(const b of $("forge-tabs").children)b.onclick=()=>{
      this.category=b.dataset.category;
      this.showList();
    };
    $("forge-prev-cat").onclick=()=>this.cycleCategory(-1);
    $("forge-next-cat").onclick=()=>this.cycleCategory(1);
    $("forge-prev-arrow").onclick=()=>this._scrollRows(-1);
    $("forge-next-arrow").onclick=()=>this._scrollRows(1);
    const list=$("forge-list");
    list.addEventListener("scroll",()=>{if(this.menu)this.drawSkin();},{passive:true});
    list.addEventListener("wheel",e=>{
      if(!this.menu || this.category==="variant" || !e.deltaY) return;
      e.preventDefault();
      this._scrollRows(Math.sign(e.deltaY));
    },{passive:false});
    window.addEventListener("resize",()=>{if(this.menu)this.drawSkin(true);});
    $("forge-respawn").oninput=()=>this._delayLabel();
    $("forge-properties").onsubmit=e=>{
      e.preventDefault();
      const field=$("forge-respawn");
      if(!this.state.selected || !field.reportValidity())return;
      const rate=field.valueAsNumber;
      if(rate!==this.state.selected.respawn && this.command(action.time,rate))
        this.notice(rate ? "Respawn after "+rate+" s" : "Respawn disabled");
    };
    $("forge-save").onsubmit=e=>{e.preventDefault();this.save($("variant-name").value);};
    $("forge-close").onclick=()=>this.showMenu(false);
    $("forge-test").onclick=()=>this.toggle();
    $("forge-undo").onclick=()=>this.command(action.undo);
    $("forge-redo").onclick=()=>this.command(action.redo);
    $("forge-revert").onclick=()=>this.command(action.reset);
    $("forge-clear").onclick=()=>this.command(action.clear);
    window.addEventListener("keydown",e=>{
      if(!this.enabled || this.app.inLobby || this.app.paused || this.app.arsenalOpen)return;
      const key=e.code,mod=e.ctrlKey||e.metaKey;
      const stop=()=>{e.preventDefault();e.stopImmediatePropagation();};
      if(this.menu && e.target instanceof HTMLInputElement && key!=="Escape"){
        e.stopImmediatePropagation();
        return;
      }
      if(key==="KeyT" && !mod){
        stop();if(!e.repeat)this.toggle();
        return;
      }
      if(!this.editing)return;
      if(key==="KeyB" || this.menu && key==="Escape"){
        stop();if(!e.repeat)this.showMenu(!this.menu);
        return;
      }
      if(this.menu) {
        if(key==="ArrowLeft" || key==="ArrowRight"){
          stop();
          this.cycleCategory(key==="ArrowLeft"?-1:1);
        }else if((key==="ArrowUp"||key==="ArrowDown")&&this.category!=="variant"){
          stop();
          const buttons=Array.from($("forge-list").querySelectorAll("button:enabled"));
          if(!buttons.length) return;
          let n=buttons.indexOf(document.activeElement);
          if(n<0) n=buttons.indexOf(this._focusedBtn);
          const target=buttons[n<0?0:(n+(key==="ArrowDown"?1:-1)+buttons.length)%buttons.length];
          target.scrollIntoView({block:"nearest"});
          target.focus({preventScroll:true});
        }else if(key==="Enter" && this.category!=="variant"){
          const active=document.activeElement;
          if(!active || active===document.body || active.closest("#forge-list")){
            const target=active?.closest("#forge-list button:enabled") || (this._focusedBtn?.disabled?null:this._focusedBtn);
            if(target){
              stop();
              target.click();
            }
          }
        }else e.stopImmediatePropagation();
        return;
      }
      if(key==="KeyP" && !mod && !e.repeat){
        stop();
        if(!this.state.selected || this.state.holding) {
          this.notice("Aim at a placed object to edit its respawn delay");
        } else {
          this.showMenu(true,"variant");
          $("forge-respawn").focus();
          $("forge-respawn").select();
        }
        return;
      }
      const op=mod?({KeyZ:e.shiftKey?action.redo:action.undo,KeyY:action.redo})[key]:
        ({KeyE:action.grab,KeyX:action.remove,Delete:action.remove,KeyV:action.duplicate,Backspace:action.cancel})[key];
      if(op!==undefined){
        stop();if(!e.repeat)this.command(op);
      }else if(mod && (key==="KeyS"||key==="KeyO")){
        stop();if(e.repeat)return;
        if(key==="KeyS")this.save($("variant-name").value);
        else this.showMenu(true,"variant");
      }
    },true);
    this.app.glCanvas.addEventListener("mousedown",e=>{
      if(!this.editing||this.app.paused||this.app.inLobby||this.menu)return;
      if(!this.app.input.pointerLocked){
        this.app.input.requestLock();
        return;
      }
      e.preventDefault();e.stopImmediatePropagation();
      if(e.button===0)this.command(action.grab);
      if(e.button===2){
        if(this.state.holding)this.command(action.cancel);
        else this.showMenu(true);
      }
    },true);
    window.addEventListener("wheel",e=>{
      if(this.editing && this.state.holding && this.app.input.pointerLocked){
        this.wheel-=Math.sign(e.deltaY);
        e.stopImmediatePropagation();
      }
    },{capture:true,passive:true});
  }

  // A user may change the player's look between 30 Hz simulation ticks.
  // When rotating a held object route the same filtered deltas to the axes.
  update(dt,timeSec,stats=null) {
    let ticks=0;
    const app=this.app,input=app.input;
    const canMove=!this.menu && !app.paused;
    if (this.menu && this.clock.animating && !app.paused) this.drawSkin(true);
    if(canMove){
      const inp=input.sample(dt,false,false,false,true),keys=input.keys;
      let rx=0,ry=0,rz=0;
      if(this.state.holding) {
        if(keys.has("KeyR")){
          const x=inp.yaw-this.yaw;
          rx=-Math.atan2(Math.sin(x),Math.cos(x));
          ry=this.pitch-inp.pitch;
          input.setLook(this.yaw,this.pitch);
        }
        rz=(Number(keys.has("KeyQ"))-Number(keys.has("KeyF")))*.1*30*dt;
      }
      this.yaw=input.yaw;this.pitch=input.pitch;
      const up=Number(!!(inp.buttons&BTN.JUMP))-Number(!!(inp.buttons&BTN.CROUCH));
      const start=stats?performance.now():0;
      ticks=this.s.sim_forge_step(dt,inp.moveFwd,inp.moveRight,up,input.yaw,input.pitch,
        keys.has("ShiftLeft")||keys.has("ShiftRight"),this.wheel,rx,ry,rz);
      this.wheel=0;
      const physicsStart=stats?performance.now():0;
      app.physics.update(ticks,[],true);
      if (stats) {
        stats.simTime=physicsStart-start;
        stats.physicsTime=performance.now()-physicsStart;
      }
      if(this.s.sim_forge_focus()!==this.focus)this.readState();
      app.renderTime=(app.renderTime||0)+dt;
    }
    app.lastRenderPtr=this.s.sim_render_ptr();
    stats?.beforeScene(app.renderer.gl);
    app.renderer.renderFrame(this.s.memory.buffer,app.lastRenderPtr,app.renderTime||0,null,stats);
    stats?.afterScene();
    app.hud.drawEditor(this.state,timeSec,this.menu);
    stats?.finish(app,ticks,1);
  }
}
