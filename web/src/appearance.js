// Browser profile storage and controls for the four supplied customization regions.
import {readGamepads} from "./input.js";
import {selectArmor,randomArmor} from "./armor.js";
import {palette, readStyle, prepareStyle, emblemPreview} from "./profile.js";

const get = id => document.getElementById(id);
const preference="h3.appearance.1";
const regions={helmet:"Helmet",leftshoulder:"Left shoulder",rightshoulder:"Right shoulder",chest:"Chest"};
const css=rgb=>"rgb("+rgb.map(x=>Math.round(x*255)).join(",")+")";

export class Appearance {
  constructor(pack, atlas, preparePreview) {
    const profile=pack.profile;
    this.preparePreview=preparePreview;
    this.palette=palette(profile);
    this.armorParts=[];
    this.styles=[];
    this.pack=pack;
    let saved={};
    try { saved=JSON.parse(localStorage.getItem(preference)) || {}; } catch {}
    this.config={...pack.defaults};
    this.open=false;
    this.preview=null;
    this.profile=profile;
    this.atlas=atlas;
    this.emblemCtx=get("profile-emblem").getContext("2d",{willReadFrequently:true});
    this.emblems=[this.emblemCtx.canvas];
    const imageRows=(_,id)=>({id});
    this.iconChoices={choices:{icon:profile.icons.map(imageRows),background:profile.backgrounds.map(imageRows)}};
    // c_player_profile.cpp initializes a random combination once, on profile creation.
    const fresh=()=>readStyle(profile,{},Math.floor(Math.random()*profile.icons.length),
        Math.floor(Math.random()*profile.backgrounds.length));
    const first=fresh();
    this.style=readStyle(profile,saved,first.icon,first.background);
    this.channel=0;
    this.page=0;
    const form=get("armor-pieces");
    this.controls={};
    for(const [key,title] of Object.entries(regions)) {
      const label=document.createElement("label");
      label.textContent=title;
      const select=this.controls[key]=document.createElement("select");
      select.id="piece-"+key;
      for(const {id,name} of pack.choices[key]) select.add(new Option(name,id));
      if (pack.choices[key].some(row=>row.id===saved[key])) this.config[key]=saved[key];
      select.value=this.config[key];
      select.onchange=()=>{this.config[key]=select.value; this.refresh();};
      label.appendChild(select);
      form.appendChild(label);
    }
    for(const [key,labels] of [["icon",profile.icons],["background",profile.backgrounds]]) {
      const select=get("emblem-"+key);
      labels.forEach((name,i)=>select.add(new Option(name,String(i))));
      select.onchange=()=>{this.style[key]=select.selectedIndex;this.refresh();};
    }
    get("emblem-alternate").onchange=e=>{
      this.style.alternate=e.currentTarget.checked;
      this.refresh();
    };
    get("custom-armor").onclick=()=>this.changePage(0);
    get("custom-emblem").onclick=()=>this.changePage(1);
    for (let i=0;i<3;i++) {
      const slot=document.createElement("button");
      slot.type="button";
      slot.onclick=()=>{this.channel=this.page*3+i;this.refresh();};
      get("color-channels").appendChild(slot);
    }
    // Display the tag's palette order without renumbering existing saved profiles.
    const swatches=profile.colors.map((c,i)=>({...c,slot:i})).sort((a,b)=>a.index-b.index);
    for (const {name,slot} of swatches) {
      const swatch=document.createElement("button");
      swatch.type="button";
      swatch.setAttribute("aria-label",name);
      swatch.title=name;
      swatch.dataset.slot=slot;
      swatch.style.backgroundColor=css(this.palette[slot]);
      swatch.onclick=()=>{this.style.colors[this.channel]=slot;this.refresh();};
      get("armor-colors").appendChild(swatch);
    }
    get("armor-btn").onclick=()=>this.show();
    get("armor-done").onclick=()=>this.close();
    get("armor-default").onclick=()=>{
      this.config={...pack.defaults};
      this.style=fresh();
      for (const [key,select] of Object.entries(this.controls)) select.value=this.config[key];
      this.refresh();
    };
    const stage=get("armor-stage");
    let previous=null;
    stage.onpointerdown=e=>{
      if (e.target.closest("button")) return;
      stage.setPointerCapture(e.pointerId);
      previous=e.clientX;
    };
    stage.onpointermove=e=>{
      if (previous!==null && stage.hasPointerCapture(e.pointerId)) {
        this.preview?.stepInput((previous-e.clientX)*360/stage.clientWidth,0);
        previous=e.clientX;
      }
    };
    stage.onlostpointercapture=()=>{previous=null;};
    stage.onwheel=e=>{
      if(!this.preview)return;
      e.preventDefault();
      this.preview.stepInput(0,e.deltaMode?e.deltaY:e.deltaY/10);
    };
    stage.onkeydown=e=>{
      const directions={ArrowRight:[1,0],ArrowLeft:[-1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
      if(directions[e.key]){
        this.preview?.stepInput(...directions[e.key]);
        e.preventDefault();
      }
    };
    get("armor-zoom").onclick=()=>{
      if (!this.preview || !this.lastPose)return;
      const el=this.preview.meta.widget.elements[0];
      const distance=el.distance_upper-el.distance_lower;
      this.preview.stepInput(0,(this.lastPose.zoom<distance/2?distance:-distance)/el.zoom_scale);
    };
    this.refresh();
  }

  attachPreview(widget) {
    this.preview=widget;
    get("armor-stage").style.setProperty("--widget-ratio",widget.meta.widget.texture_camera.aspect_ratio);
  }

  attachRenderer(renderer) {
    renderer.uploadProfile(this.profile,this.atlas);
    renderer.localColor=this.color;
    renderer.armorParts=this.armorParts;
    renderer.styles=this.styles;
    this.renderer=renderer;
  }

  show() {
    if (!this.preview) this.preparePreview();
    else this.preview.reset();
    this.open=true;
    get("lobby-overlay").classList.add("hidden");
    get("armor-overlay").classList.remove("hidden");
    get("hud-canvas").classList.add("hidden");
    get(this.page?"emblem-icon":"piece-helmet").focus();
  }

  close() {
    this.open=false;
    get("armor-overlay").classList.add("hidden");
    get("hud-canvas").classList.remove("hidden");
    get("lobby-overlay").classList.remove("hidden");
    get("armor-btn").focus();
    this.onProfileClose?.();
  }

  changePage(page) {
    this.page=page;
    this.channel=page*3;
    this.refresh();
  }

  refresh() {
    const profile=this.profile, style=this.style;
    this.color=style.colors[0];
    get("custom-armor").setAttribute("aria-pressed",String(!this.page));
    get("custom-emblem").setAttribute("aria-pressed",String(!!this.page));
    get("armor-pieces").hidden=!!this.page;
    get("emblem-pieces").hidden=!this.page;
    get("emblem-icon").selectedIndex=style.icon;
    get("emblem-background").selectedIndex=style.background;
    get("emblem-alternate").checked=style.alternate;
    Array.from(get("color-channels").children).forEach((button,i)=>{
      const slot=this.page*3+i;
      button.textContent=profile.labels[slot].split(" ").at(-1);
      button.setAttribute("aria-pressed",String(this.channel===slot));
      button.style.setProperty("--chip",css(this.palette[style.colors[slot]]));
    });
    get("color-role").textContent=profile.labels[this.channel];
    const selected=style.colors[this.channel];
    get("armor-color-name").textContent=profile.colors[selected].name;
    for(const btn of get("armor-colors").children)
      btn.setAttribute("aria-pressed",String(Number(btn.dataset.slot)===selected));
    if (this.renderer) this.renderer.localColor=this.color;
    this.styles[0]=prepareStyle(this.palette,style);
    emblemPreview(this.emblemCtx,this.atlas,this.palette,style);
    this.armorParts[0]=selectArmor(this.pack,this.config);
    try {localStorage.setItem(preference,JSON.stringify({...this.config,...style,color:this.color}));} catch {}
  }

  // Keep remote profiles separate from the local preview and preferences.
  roomProfiles(roster,seed) {
    const result={styles:[],armorParts:[],emblems:[],colors:[]};
    for (const [i,p] of roster.entries()) {
      const image=randomArmor(this.iconChoices,seed+":badge:"+i);
      const style=readStyle(this.profile,p.profile?.style,image.icon,image.background);
      const config=p.bot?randomArmor(this.pack,seed+":"+i):p.profile?.config;
      if(p.bot) style.colors[1]=style.colors[2]=i;
      const emblem=document.createElement("canvas");
      emblem.width=emblem.height=64;
      emblemPreview(emblem.getContext("2d",{willReadFrequently:true}),this.atlas,this.palette,style);
      result.emblems.push(emblem);
      result.styles.push(prepareStyle(this.palette,style));
      result.colors.push(p.bot?i:style.colors[0]);
      result.armorParts.push(selectArmor(this.pack,config));
    }
    return result;
  }

  assignBots(seed,n) {
    this.seed=seed;
    for(let i=1;i<=n;i++) {
      const chosen=randomArmor(this.pack,seed+":"+i);
      this.armorParts[i]=selectArmor(this.pack,chosen);
      // Reuse the seeded appearance chooser so previews and bodies agree.
      const image=randomArmor(this.iconChoices,seed+":badge:"+i);
      const style=readStyle(this.profile,{},image.icon,image.background);
      style.colors[1]=style.colors[2]=i;
      this.styles[i]=prepareStyle(this.palette,style);
      const emblem=this.emblems[i]??=document.createElement("canvas");
      emblem.width=emblem.height=64;
      emblemPreview(emblem.getContext("2d",{willReadFrequently:true}),this.atlas,this.palette,style);
    }
    this.armorParts.length=n+1;
    this.styles.length=n+1;
  }

  draw(dt) {
    if (!this.renderer || !this.preview) return;
    const rect=get("armor-viewport").getBoundingClientRect();
    for(const pad of readGamepads()) {
      if (!pad?.connected || pad.mapping!=="standard")continue;
      const key=i=>Number(!!pad.buttons[i]?.pressed);
      const x=key(15)-key(14),y=key(13)-key(12);
      if(x||y)this.preview.stepInput(x,y,dt);
      break;
    }
    this.lastPose=this.preview.evaluate(dt,rect.width/rect.height);
    const el=this.preview.meta.widget.elements[0];
    const caption=this.lastPose.zoom<(el.distance_upper-el.distance_lower)*.5?"Full body":"Close up";
    if(get("armor-zoom").textContent!==caption)get("armor-zoom").textContent=caption;
    this.renderer.previewArmor(rect,this.lastPose);
  }
}
