// The game_options and UI tag extracts supply the hierarchy, labels and
// choices. Changes are parameter IDs for c_game_variant in the simulation.
// The browser owns only the menu, named local copies and draft selection.
import {modeInfo} from "./catalog.js";
import {schema} from "./variant_schema.js";
import {canEdit, cleanRuleName, ruleIds, validateRules} from "./variant_rules.js";

const get = id=>document.getElementById(id);
const storageKey = "h3.variants.1";
const makeId = ()=>Array.from(crypto.getRandomValues(new Uint32Array(4)), v=>v.toString(16).padStart(8,"0")).join("");
const byName = (a,b)=>a.rules.name.localeCompare(b.rules.name,undefined,{numeric:true,sensitivity:"base"});
const same = (a,b)=>a===b || (a && b && a.name===b.name && JSON.stringify(a.changes)===JSON.stringify(b.changes));

export function parseSaves(text) {
  const saves=[];
  if(!text)return saves;
  const data=JSON.parse(text);
  if(!Array.isArray(data))throw new Error("Invalid saved variants");
  const ids=new Set();
  for(const item of data){
    if(!/^[0-9a-f]{32}$/.test(item?.id) || ids.has(item.id))continue;
    const rules=validateRules(item.mode,item.rules);
    if(!rules)continue;
    saves.push({id:item.id,mode:item.mode,rules});
    ids.add(item.id);
  }
  return saves.sort(byName);
}

// Highlight changes relative to the existing preset, including authored
// overrides in SWAT and the two scripted Slayer modes.
export function optionTree(data, mode) {
  const engine=schema.modes[mode];
  const ids=ruleIds(mode), defaults=data?.defaults?.[mode];
  if(data?.version!==schema.version || !engine || defaults?.length!==ids.length)
    throw new Error("Game options do not match this build. Reload the page.");
  const baseline=new Map(ids.map((id,i)=>[id,defaults[i]]));
  const fields=[], sections=[];
  function add(title, description, items, parent) {
    const section={title,description,parent,fields:[],children:[],ids:[],
      path: parent ? [...parent.path,title] : [], index:sections.length};
    sections.push(section);
    for(const [key,info,children] of items) {
      if(children) {
        const child=add(key,info,children,section);
        section.children.push(child);
        section.ids.push(...child.ids);
        continue;
      }
      const [label,help,choices]=data.rows[info];
      const editable=canEdit(mode,key);
      const fallback=baseline.get(key);
      if(!baseline.has(key) || !Number.isInteger(fallback))
        throw new Error("A default game setting is missing. Reload the page.");
      const field={id:key,label,help,choices,section,editable,fallback,
        terms:[...section.path,label,help].join(" ").toLowerCase()};
      fields.push(field);
      section.fields.push(field);
      section.ids.push(key);
    }
    section.ids=[...new Set(section.ids)];
    return section;
  }
  const root=add("Overview","",data.roots[engine],null);
  // Keep the original nested pages and surface the often-used match and
  // starting loadout settings on the overview as well.
  for(const id of [2,3,52,53]) {
    const field=fields.find(f=>f.id===id);
    if(field)root.fields.push(field);
  }
  return {root,sections,fields,baseline};
}

function element(tag,text,cls) {
  const el=document.createElement(tag);
  if(text!==undefined)el.textContent=text;
  if(cls)el.className=cls;
  return el;
}

function button(label,action,cls) {
  const el=element("button",label,cls);
  el.type="button";
  el.onclick=action;
  return el;
}

export class GameOptions {
  constructor(app) {
    this.app=app;
    this.mode=get("mode-select");
    this.dialog=get("game-options");
    this.entry=get("game-options-btn");
    this.search=get("game-search");
    this.name=get("game-name");
    this.list=get("game-rules");
    this.status=get("game-status");
    this.saved=[];
    this.readLocal();
    const mode=Number(this.mode.value);
    const saved=this.saved.find(s=>s.mode===mode && s.id===app.lobbyPrefs?.variant);
    this.select(mode,saved?.rules);
    this.entry.onclick=()=>this.open();
    get("game-cancel").onclick=()=>this.close();
    this.dialog.onclose=()=>{
      if(this.app.inLobby && !this.entry.hidden)this.entry.focus({preventScroll:true});
    };
    this.dialog.addEventListener("keydown",e=>{
      e.stopPropagation();
      if(e.key==="Enter" && e.target===this.name){e.preventDefault();this.apply("save");}
      if(e.key==="Escape" && this.search.value) {
        e.preventDefault();
        this.search.value="";
        this.renderList();
      }
    });
    get("game-reset").onclick=()=>{
      this.draft.changes.clear();
      this.renderList();
    };
    this.search.oninput=()=>this.renderList();
    this.name.oninput=()=>this.count();
    get("game-save").onclick=()=>this.apply("save");
    get("game-use").onclick=()=>this.apply("once");
    get("game-copy").onclick=()=>this.apply("copy");
    get("game-delete").onclick=()=>this.remove();
  }

  readLocal() {
    try {
      this.saved=parseSaves(localStorage.getItem(storageKey));
      this.storageError=false;
    } catch {this.storageError=true;}
  }

  writeLocal(saves) {
    try {
      if(this.storageError)throw new Error();
      localStorage.setItem(storageKey,JSON.stringify(saves));
      this.saved=saves.sort(byName);
      return true;
    } catch {
      this.status.textContent="Couldn’t save in this browser. Use once to play without saving.";
      return false;
    }
  }

  get guest() {return this.app.room?.joined && !this.app.room.me?.leader;}
  get current() {return this.selections.get(this.mode.selectedOptions[0]);}
  get rules() {return this.current?.rules;}
  get savedId() {return this.current?.id;}

  // The established mode number still selects all assets and base traits.
  // Select a particular named copy by its option, never by label or by a
  // duplicate value. A guest's room variant does not overwrite local saves.
  select(mode, incoming) {
    const rules=incoming && validateRules(mode,incoming);
    const signature=JSON.stringify([mode,rules]);
    if(this.dialog.open && (this.draft?.signature!==signature || !!this.guest!==this.draft?.guest))
      this.close();
    this.mode.querySelectorAll("optgroup[data-variants]").forEach(group=>group.remove());
    this.mode.value=String(mode);
    this.selections=new Map();
    const group=document.createElement("optgroup");
    group.label="Saved games";
    group.dataset.variants="";
    const append=data=>{
      const opt=new Option(data.rules.name,String(data.mode));
      opt.title=modeInfo(data.mode).name;
      this.selections.set(opt,data);
      group.append(opt);
      return opt;
    };
    let match;
    for(const data of this.saved) {
      const opt=append(data);
      if(data.mode===mode && same(data.rules,rules))match=opt;
    }
    if(rules && !match) {
      match=append({mode,rules});
      match.textContent=rules.name+(this.app.room?.joined?" (Room)":" (Unsaved)");
    }
    if(group.childElementCount)this.mode.append(group);
    if(match)match.selected=true;
    this.fromSelection();
  }

  fromSelection() {
    this.entry.hidden=!ruleIds(Number(this.mode.value));
    this.entry.querySelector(".room-detail").textContent=this.guest ? "View rules" :
      this.savedId ? "Edit saved game" : "Edit rules";
  }

  close() {
    this.draft=null;
    if(this.dialog.open)this.dialog.close();
  }

  async open() {
    const mode=Number(this.mode.value);
    if(this.dialog.open || !ruleIds(mode))return;
    const rules=this.rules;
    const guest=!!this.guest;
    const draft=this.draft={
      mode, rules, savedId:this.savedId, guest, signature:JSON.stringify([mode,rules]),
      changes:new Map(rules?.changes ?? []), confirmDelete:false,
    };
    const base=modeInfo(mode).name;
    get("game-base").textContent=base;
    this.name.value=rules?.name ?? this.uniqueName("Custom "+base.replace(/ \(10 min\)$/,""));
    this.search.value="";
    get("game-sections").replaceChildren();
    this.list.replaceChildren();
    get("game-hint").textContent="";
    get("game-section").textContent="Loading game options…";
    get("game-save").textContent=guest?"Save a copy":"Save & use";
    get("game-use").hidden=guest;
    get("game-cancel").textContent=guest?"Close":"Cancel";
    get("game-copy").hidden=get("game-delete").hidden=!draft.savedId || guest;
    get("game-reset").hidden=guest;
    this.name.readOnly=guest;
    this.status.textContent="";
    this.setReady(false);
    this.dialog.showModal();
    try {
      // No game-specific preload in the lobby and no assets from another map.
      if(!this.data) {
        const r=await fetch("/assets/game_options.json");
        if(!r.ok)throw new Error("Couldn’t load game options. Close and try again.");
        this.data=await r.json();
      }
      if(this.draft!==draft)return;
      draft.tree=optionTree(this.data,mode);
      this.setReady(true);
      this.visit(draft.tree.root);
    } catch(error) {
      if(this.draft===draft) {
        get("game-section").textContent="Game options unavailable";
        this.status.textContent=error.message;
      }
    }
  }

  setReady(ready) {
    for(const id of ["search","save","delete","copy","reset","use","name"])
      get("game-"+id).disabled=!ready;
  }

  uniqueName(suggestion,exceptId) {
    const base=cleanRuleName(suggestion);
    const used=new Set(this.saved.filter(s=>s.id!==exceptId).map(s=>s.rules.name.toLowerCase()));
    let name=base;
    for(let n=2;used.has(name.toLowerCase());n++){
      const suffix=" "+n;
      name=[...base].slice(0,32-suffix.length).join("").trimEnd()+suffix;
    }
    return name;
  }

  visit(section,focus=false) {
    this.search.value="";
    this.draft.section=section;
    this.renderList();
    if(focus)this.list.querySelector("select:enabled,button:enabled")?.focus({preventScroll:true});
  }

  renderNav() {
    const {tree,section,changes}=this.draft;
    const nav=get("game-sections");
    const fragment=document.createDocumentFragment();
    // Keep top-level options visible. Expand ancestors of the open category.
    const active=new Set();
    for(let s=section;s;s=s.parent)active.add(s);
    const add=(s,depth)=>{
      const item=button(s.title,()=>this.visit(s,true));
      item.dataset.section=s.index;
      item.style.setProperty("--indent",depth);
      if(section===s && !this.search.value.trim())item.setAttribute("aria-current","page");
      const n=s.ids.filter(i=>changes.has(i)).length;
      if(n)item.append(element("span",n,"rule-count"));
      fragment.append(item);
      if(s!==tree.root && active.has(s)) for(const child of s.children)add(child,depth+1);
    };
    add(tree.root,0);
    for(const s of tree.root.children)add(s,0);
    nav.replaceChildren(fragment);
    nav.querySelector("[aria-current]")?.scrollIntoView({block:"nearest",inline:"nearest"});
  }

  renderList() {
    const draft=this.draft;
    if(!draft?.tree)return;
    const query=this.search.value.trim().toLowerCase();
    const {tree,section}=draft;
    const terms=query.split(/\s+/);
    // Primary and secondary weapons occur in two original pages. Each
    // points to the same parameter. Show one result per parameter in search.
    const matches=query ? [...new Map(tree.fields.filter(f=>terms.every(t=>f.terms.includes(t)))
      .map(f=>[f.id,f])).values()] : section.fields;
    const fragment=document.createDocumentFragment();
    get("game-section").textContent=query ? matches.length+" matching "+(matches.length===1?"setting":"settings") :
      section.title;
    const hint=get("game-hint");
    hint.textContent=query?"":section.description || matches[0]?.help || "";
    let group;
    for(const field of matches) {
      if(query && field.section!==group) {
        group=field.section;
        fragment.append(element("h3",group.path.join(" / ")||group.title));
      }
      fragment.append(this.fieldRow(field));
    }
    if(query && !matches.length)fragment.append(element("p","Try another search or choose a category.","no-rules"));
    if(!query && section!==tree.root)for(const child of section.children){
      const next=button(child.title,()=>this.visit(child,true),"rule-submenu");
      next.append(element("span","›"));
      next.onpointerenter=next.onfocus=()=>{hint.textContent=child.description;};
      fragment.append(next);
    }
    this.list.replaceChildren(fragment);
    this.list.scrollTop=0;
    this.renderNav();
    this.count();
  }

  fieldRow(field) {
    const {changes,guest}=this.draft;
    const {id,label,help,editable,fallback}=field;
    const row=element("div",undefined,"rule-field");
    const name=element("label",label);
    const select=element("select");
    select.id=name.htmlFor="rule-"+id;
    select.setAttribute("aria-describedby","game-hint");
    select.disabled=!editable||guest;
    const data=new Map();
    for(const [v,title,detail] of field.choices) {
      select.add(new Option(title,String(v)));
      data.set(v,[title,detail]);
    }
    // Gun Game's stock 24-point score isn't a normal Slayer choice. Selecting
    // it again clears the override, so it never goes over the wire.
    if(!data.has(fallback))select.add(new Option(String(fallback),String(fallback)));
    select.value=String(changes.get(id) ?? fallback);
    const reset=button("↶",()=>{
      select.value=String(fallback);
      select.focus({preventScroll:true});
      select.onchange();
    },"rule-undo");
    reset.title="Reset "+label;
    reset.setAttribute("aria-label",reset.title);
    const hint=()=>{
      const [title,detail]=data.get(Number(select.value)) ?? ["",""];
      const description=detail?.replaceAll("<current-name/>",title);
      get("game-hint").textContent=[
        description||help, !editable?"This rule is fixed by the game type.":""
      ].filter(Boolean).join(" ");
    };
    const mark=()=>{
      row.classList.toggle("modified",changes.has(id));
      reset.hidden=guest||!changes.has(id);
    };
    row.onpointerenter=select.onfocus=hint;
    select.onchange=()=>{
      const v=Number(select.value);
      if(v===fallback)changes.delete(id);else changes.set(id,v);
      mark();
      hint();
      this.renderNav();
      this.count();
    };
    mark();
    row.append(name,select,reset);
    return row;
  }

  count() {
    const draft=this.draft;
    draft.confirmDelete=false;
    get("game-delete").textContent="Delete";
    const n=draft.changes.size;
    get("game-reset").disabled=!n;
    this.status.textContent=draft.guest ? "Only the leader can change room rules." :
      n ? n+" "+(n===1?"rule changed":"rules changed") : "Using preset rules";
  }

  remove() {
    const d=this.draft;
    if(!d?.savedId||d.guest)return;
    if(!d.confirmDelete) {
      get("game-delete").textContent="Confirm delete";
      this.status.textContent="Remove “"+d.rules.name+"” from this browser?";
      d.confirmDelete=true;
      return;
    }
    this.readLocal();
    if(!this.writeLocal(this.saved.filter(s=>s.id!==d.savedId)))return;
    this.close();
    this.select(d.mode);
    this.app.lobby.changeMode();
  }

  apply(action) {
    const d=this.draft;
    if(!d?.tree || this.guest && !d.guest)return;
    const editing=action==="save" && !d.guest ? d.savedId : undefined;
    const save=action!=="once";
    if(save)this.readLocal();
    let name=cleanRuleName(this.name.value);
    if(!name) {
      this.status.textContent="Enter a variant name.";
      this.name.focus();
      return;
    }
    if(action==="copy" || d.guest) name=this.uniqueName(name);
    else if(save && name!==this.uniqueName(name,editing)) {
      this.status.textContent="That name is already saved. Choose another.";
      this.name.select();
      return;
    }
    const rules=validateRules(d.mode,{version:schema.version,name,changes:[...d.changes].sort(([a],[b])=>a-b)});
    if(!rules) {
      this.status.textContent="Invalid game options. Reset the rules and try again.";
      return;
    }
    if(save) {
      const existing=this.saved.find(s=>s.id===editing);
      if(editing && !same(existing?.rules,d.rules)) {
        this.status.textContent="This game changed in another tab. Save a copy to keep your edits.";
        return;
      }
      const saves=this.saved.filter(s=>s.id!==editing);
      saves.push({id:editing||makeId(),mode:d.mode,rules});
      if(!this.writeLocal(saves))return;
    }
    this.close();
    if(d.guest) {
      this.select(d.mode,d.rules);
      this.app.room.notice("Saved “"+name+"” in this browser.");
      return;
    }
    this.select(d.mode,rules);
    this.app.lobby.changeMode();
  }
}
