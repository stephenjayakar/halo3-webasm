import { parseFpAnims, parseH3R1, parseModelsPack, parseSpartanAnims, parseSpartanSkin } from "./packs.js";
import { Effects } from "./effects.js";
import { SightMarkers } from "./sight.js";
import { maps, modes, modeInfo } from "./catalog.js";
import { createEnvironment } from "./environment.js";
import { FrameStats } from "./telemetry.js";
import { AudioEngine } from "./audio.js";
import { InputController } from "./input.js";
import { TouchControls, isTouchDevice } from "./touch.js";
import { bindControlSettings } from "./settings.js";
import { HudFont } from "./hud_font.js";
import { displayLayout } from "./curved_hud.js";
import { parseArmor } from "./armor.js";
import { Lobby } from "./lobby.js";
import { GameOptions } from "./game_options.js";
import { startVariant } from "./variant_rules.js";
import { Rooms } from "./rooms.js";
import { simulationRevision } from "./network.js";
import { Appearance } from "./appearance.js";
import { ForgeEditor } from "./forge.js";
import { parseSeats,SeatPoseEvaluator } from "./seats.js";
import { parseBoarding,BoardingPoseEvaluator } from "./boarding.js";
import { SeatIkSolver } from "./seat_ik.js";
import { SeatRootAdapter } from "./seat_root.js";
import { decodeTerrain,uploadTerrain } from "./terrain.js";
import { FRAME_VERSION, inflateZlib } from "./packs.js";
import { createWater } from "./water.js";
import { decodeSky } from "./sky.js";
import { decodeSurfaces } from "./surfaces.js";
import { decodeReflections } from "./reflections.js";
import { decodeMaterialInputs } from "./model_materials.js";
import { decodePlasma } from "./plasma.js";
import { decodeBaked, validateBakedAlignment } from "./baked.js";

const WEAPON_LIST = [
  ["assault_rifle", "Assault Rifle"],
  ["battle_rifle", "Battle Rifle"],
  ["covenant_carbine", "Covenant Carbine"],
  ["smg", "SMG"],
  ["smg_silenced", "Silenced SMG"],
  ["magnum", "Magnum"],
  ["automag", "Automag"],
  ["shotgun", "Shotgun"],
  ["sniper_rifle", "Sniper Rifle"],
  ["beam_rifle", "Beam Rifle"],
  ["plasma_pistol", "Plasma Pistol"],
  ["plasma_rifle", "Plasma Rifle"],
  ["plasma_rifle_red", "Brute Plasma Rifle"],
  ["spike_rifle", "Spiker"],
  ["excavator", "Mauler"],
  ["needler", "Needler"],
  ["brute_shot", "Brute Shot"],
  ["rocket_launcher", "Rocket Launcher"],
  ["spartan_laser", "Spartan Laser"],
  ["flak_cannon", "Fuel Rod Cannon"],
  ["sentinel_gun", "Sentinel Beam"],
  ["energy_blade", "Energy Sword"],
  ["gravity_hammer", "Gravity Hammer"],
  ["flamethrower", "Flamethrower"],
  ["machinegun_turret", "Machinegun Turret"],
  ["plasma_cannon", "Plasma Cannon"],
  ["missile_pod", "Missile Pod"],
  ["golf_club", "Golf Club"],
];

const EQUIP_LIST = [
  ["bubbleshield", "Bubble Shield"],
  ["regenerator", "Regenerator"],
  ["powerdrain", "Power Drain"],
  ["gravlift", "Grav Lift"],
  ["tripmine", "Trip Mine"],
  ["instantcover", "Deployable Cover"],
  ["superflare", "Flare"],
  ["jammer", "Radar Jammer"],
  ["autoturret", "Auto-Turret"],
  ["powerup_blue", "Active Camo"],
  ["powerup_red", "Overshield"],
  ["powerup_yellow", "Custom Powerup"],
];

const $ = (id) => document.getElementById(id);

async function fetchTracked(url, asType, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  if (asType === "bitmap") {
    const blob = await res.blob();
    onBytes(blob.size);
    // The model atlas carries reflectance in alpha. Even a perfectly matte
    // texel can have nonzero RGB. Particle palettes and separate alpha
    // masks also require independent channels even when alpha is zero.
    return url.endsWith("/models_atlas.png") || url.endsWith("/impact_particles.png")
      ? createImageBitmap(blob,{premultiplyAlpha:"none",colorSpaceConversion:"none"})
      : createImageBitmap(blob);
  }
  const buf = await res.arrayBuffer();
  onBytes(buf.byteLength);
  if (asType === "text") return new TextDecoder().decode(buf);
  if (asType === "json") return JSON.parse(new TextDecoder().decode(buf));
  return buf;
}

class Halo3App {
  constructor() {
    this.lobbyPrefs = {};
    try { this.lobbyPrefs = JSON.parse(localStorage.getItem("h3.lobby.1")) || {}; } catch {}
    const selected = new URL(location.href).searchParams.get("map") ?? this.lobbyPrefs.map;
    const choice = maps.find(m => m.key === selected) ?? maps.find(m => m.key === "guardian");
    this.map = choice.key;
    this.mapName = choice.name;
    this.glCanvas = $("gl-canvas");
    this.glCanvas.addEventListener("webglcontextlost",()=>{
      this.stopMatch(new Error("The browser lost its graphics context. Reload to return to the lobby."));
    });
    this.hudCanvas = $("hud-canvas");
    this.renderer = null;
    this.hud = null;
    this.starting = false;
    this.previews = new Map();
    this.audio = new AudioEngine();
    this.stats = new FrameStats($("frame-stats"));
    document.addEventListener("visibilitychange",()=>{
      this.stats.suspend();
      this.lastTime=performance.now();
      this.room?.visibilityChanged();
    });

    this.wasm = null;
    this.simReady = false;
    this.inLobby = true;
    this.paused = false;
    this.arsenalOpen = false;
    this.fullscreenPref = false;
    this._pausedByUnlockAt = 0;
    this.lastHud = null;
    this.lastRenderPtr = 0;
    this.lastTime = performance.now();
    this.payloadBytes = 0;
    this._pendingSwitchGrenade = 0;
    this._pendingGiveWeaponIdx = -1;
    this._pendingGiveEquipIdx = -1;
    this._lastSpawnSeq = null;
    this._wasAlive = false;

    this.input = new InputController(this.glCanvas, {
      onUserGesture: () => this.audio.unlock(),
      onLockAttempt: locked=>this.capturePrompt(locked),
      onPointerLockChange: (locked) => {
        this.capturePrompt(locked);
        if (!locked && !this.inLobby && !this.arsenalOpen && !this.forge?.menu && !this.paused) {
          this._pausedByUnlockAt = performance.now();
          this.setPaused(true);
        }
      },
      onToggleMute: () => {
        const m = !this.audio.muted;
        this.audio.setMuted(m);
        try { localStorage.setItem("h3.muted.1",m?"1":"0"); } catch {}
        $("mute-btn").textContent = m ? "Unmute (M)" : "Mute (M)";
      },
      onToggleArsenal: () => {
        if (this.inLobby || this.paused || this.forge?.editing || this.room?.joined || this.lastHud?.round_limit) return;
        this.setArsenal(!this.arsenalOpen);
      },
      onToggleScoreboard: (show) => {
        if (this.hud) this.hud.showScoreboard = show;
      },
      onEscape: () => {
        if ($("settings").open) return;
        if (this.appearance?.open) return this.appearance.close();
        if (this.arsenalOpen) this.setArsenal(false);
        else if (!this.inLobby) {
          if (this.paused && performance.now() - this._pausedByUnlockAt < 100) return;
          this.setPaused(!this.paused);
        }
      },
    });

    $("capture-hint").onclick=()=>{
      // This click is a user gesture even if loading outlasted the original
      // Start click. Consume it here so it never fires the player's weapon.
      this.audio.unlock();
      this.input.usingPad=false;
      this.input.takeMouseControl();
      this.capturePrompt();
    };
    this.touch = new TouchControls(this);
    this._buildUi();
  }

  capturePrompt(locked=this.input.pointerLocked) {
    const el=$("capture-hint");
    const hidden=locked || this.input.freeCursor || this.inLobby || this.paused || this.arsenalOpen ||
        this.input.usingPad || this.input.touchActive || this.touch?.active || !this.input.gameplayActive || !!this.forge?.menu;
    if(el.hidden!==hidden)el.hidden=hidden;
  }

  updateOverride(name, value) {
    const url = new URL(location.href);
    if (!url.searchParams.has(name)) return;
    url.searchParams.set(name, value);
    history.replaceState(null, "", url);
  }

  saveLobby() {
    if (this.room?.joined) return;
    const prefs = { map:$("map-select").value, mode:$("mode-select").value, bots:$("bot-select").value, difficulty:$("difficulty-select").value };
    if(this.gameOptions?.savedId) prefs.variant=this.gameOptions.savedId;
    this.lobbyPrefs=prefs;
    for (const [name,value] of Object.entries(prefs)) if(name!=="variant")this.updateOverride(name,value);
    try { localStorage.setItem("h3.lobby.1",JSON.stringify(prefs)); } catch {}
  }

  _buildUi() {
    try {
      if (localStorage.getItem("h3.muted.1")==="1") {
        this.audio.setMuted(true);
        $("mute-btn").textContent = "Unmute (M)";
      }
    } catch {}
    document.title = this.mapName+" · Halo 3";
    for (const id of ["lobby-map","pause-map"]) $(id).textContent = this.mapName;
    $("map-select").replaceChildren(...maps.map(m => new Option(m.name, m.key)));
    $("mode-select").replaceChildren(...modes.map(m => new Option(m.name, String(m.id))));
    $("map-select").value = this.map;
    const url = new URL(location.href);
    if(url.searchParams.get("mode")==="forge")url.searchParams.set("mode","5");
    for (const [param,id] of [["mode","mode-select"],["bots","bot-select"],["difficulty","difficulty-select"]]) {
      const value = url.searchParams.get(param) ?? this.lobbyPrefs[param];
      if (Array.from($(id).options).some(o=>o.value===value)) $(id).value=value;
    }
    $("map-select").onchange = () => {
      if(this.room?.change())return;
      this.saveLobby();
      const url = new URL(location.href);
      url.searchParams.set("map",$("map-select").value);
      url.searchParams.set("mode",$("mode-select").value);
      url.searchParams.set("bots",$("bot-select").value);
      url.searchParams.set("difficulty",$("difficulty-select").value);
      // The previous world stays idle until prepareMatch starts the next
      // one, just as it does on a leader's map change in a private room.
      history.replaceState(null,"",url);
      this.useLobbyMap();
    };
    const wGrid = $("arsenal-weapons");
    WEAPON_LIST.forEach(([id, label], idx) => {
      const btn = document.createElement("button");
      btn.className = "arsenal-btn";
      btn.textContent = label;
      btn.dataset.id = id;
      btn.onclick = () => {
        this.input.pendingWeaponIdx = idx;
        this.setArsenal(false);
      };
      wGrid.appendChild(btn);
    });

    const eGrid = $("arsenal-equipment");
    EQUIP_LIST.forEach(([id, label], idx) => {
      const btn = document.createElement("button");
      btn.className = "arsenal-btn equip";
      btn.textContent = label;
      btn.dataset.id = id;
      btn.onclick = () => {
        this.input.pendingEquipIdx = idx;
        this.setArsenal(false);
      };
      eGrid.appendChild(btn);
    });

    $("retry-load").onclick = () => location.reload();
    const play = () => {
      if ((this.touch?.active || isTouchDevice()) && !document.fullscreenElement && this.fullscreenSupported()) {
        this.enterFullscreen();
      } else {
        this.honorFullscreenPref();
      }
      this.startMatch().catch(err => this.stopMatch(err));
    };
    $("play-btn").onclick = play;
    $("resume-btn").onclick = () => {
      const enteringFs = this.fullscreenPref && !document.fullscreenElement && this.fullscreenSupported();
      const fsPromise = this.honorFullscreenPref();
      this.setPaused(false);
      if (enteringFs && fsPromise?.finally) {
        fsPromise.finally(() => {
          if (!this.paused && !this.inLobby && !this.arsenalOpen && !this.input.pointerLocked) {
            this.input.requestLock();
          }
        });
      }
    };
    $("fullscreen-btn").onclick = () => {
      this.toggleFullscreen();
    };
    $("restart-btn").onclick = play;
    $("lobby-btn").onclick = () => this.room?.joined ? this.room.back() : this.returnLobby();
    $("arsenal-close").onclick = () => this.setArsenal(false);
    $("mute-btn").onclick = () => this.input.callbacks.onToggleMute();
    document.addEventListener("click", (e) => {
      if (!this.inLobby && !this.paused && !this.arsenalOpen) return;
      const el = e.target?.closest?.("button, .map-card, .mode-btn");
      if (!el || !this.audio?.ctx || this.audio.muted) return;
      const id = el.id || "";
      const key = (id === "play-btn" || id === "resume-btn") ? "ui_start_button"
        : (id === "lobby-btn" || id === "arsenal-close") ? "ui_b_button"
        : "ui_a_button";
      this.audio.playKey(key, null, null, 0, 0.55);
    });

    const onFsChange = () => {
      const active = this.isFullscreen();
      if (active) {
        this._lockEscape();
        if (this.touch?.active || isTouchDevice()) {
          try { screen.orientation?.lock?.("landscape")?.catch?.(() => {}); } catch {}
        }
      } else {
        this._unlockEscape();
      }
      this.setFullscreenPreference?.(active, true);
      this.syncFullscreenUi();
      this.touch?._syncVisibility();
      this._resizeDisplay();
      requestAnimationFrame(() => this._resizeDisplay());
      if (active && !this.inLobby && !this.paused && !this.arsenalOpen && this.input.gameplayActive && !this.input.pointerLocked) {
        this.input.requestLock();
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    document.addEventListener("fullscreenerror", () => this.syncFullscreenUi());
    document.addEventListener("webkitfullscreenerror", () => this.syncFullscreenUi());
    window.addEventListener("resize", () => this._resizeDisplay());
    window.visualViewport?.addEventListener("resize", () => this._resizeDisplay());
    window.addEventListener("orientationchange", () => setTimeout(() => this._resizeDisplay(), 60));
    this.syncFullscreenUi();

    const scale=$("render-scale"), stats=$("stats-toggle");
    const useScale=value=>{
      if (Array.from(scale.options).some(o=>o.value===value)) scale.value=value;
      if (this.renderer) this.renderer.postprocess.renderScale=scale.value;
    };
    const useStats=value=>{
      stats.checked=value;
      this.stats.setEnabled(value);
      $("export-stats").hidden=!value;
    };
    try {
      useScale(localStorage.getItem("h3.scale.1"));
      useStats(localStorage.getItem("h3.stats.1")==="1");
    } catch {}
    useScale(url.searchParams.get("scale"));
    if (url.searchParams.has("stats")) useStats(url.searchParams.get("stats")==="1");
    scale.onchange=()=>{
      useScale(scale.value);
      this.updateOverride("scale",scale.value);
      try {localStorage.setItem("h3.scale.1",scale.value);}catch{}
    };
    stats.onchange=()=>{
      useStats(stats.checked);
      this.updateOverride("stats",stats.checked?"1":"0");
      try {localStorage.setItem("h3.stats.1",stats.checked?"1":"0");}catch{}
    };
    $("export-stats").onclick=()=>this.stats.download();
    $("display-btn").onclick=()=>$("settings").showModal();
    window.addEventListener("keydown",e=>{
      if(e.code!=="F3" || e.ctrlKey || e.altKey || e.metaKey)return;
      e.preventDefault();
      if(e.repeat)return;
      if(e.shiftKey)this.stats.download();
      else { stats.checked = !this.stats.enabled; stats.onchange(); }
    },true);
  }

  useLobbyMap() {
    const select=$("map-select");
    if(this.map===select.value)return;
    this.map=select.value;
    this.mapName=select.selectedOptions[0].text;
    document.title=this.mapName+" · Halo 3";
    $("pause-map").textContent=this.mapName;
    this.lobby.setPreview(this.previews.get(this.map));
  }

  returnLobby() {
    this.inLobby=true;
    this.paused=false;
    this.arsenalOpen=false;
    this._matchOverAt=0;
    this.input.setGameplayActive(false);
    this.touch?._syncVisibility();
    if(document.pointerLockElement) document.exitPointerLock?.();
    this.audio.beginMatch();
    if(this.forge?.enabled) {
      this.forge.end();
      this.physics.reset();
      this.wasm.sim_reset_match(5,0,1337);
    }
    this.lastHud=null;
    this.useProfiles();
    $("capture-hint").hidden=true;
    for(const id of ["loading-overlay","pause-overlay","arsenal-overlay"])$(id).classList.add("hidden");
    this.lobby.show();
  }

  useProfiles(state=null) {
    if(!this.renderer)return;
    const people=state?this.room.profiles:this.appearance;
    this.renderer.localSlot=state?.local ?? 0;
    this.renderer.profileColors=people.colors;
    this.renderer.styles=people.styles;
    this.renderer.armorParts=people.armorParts;
    this.renderer.localColor=state?people.colors[state.local]:this.appearance.color;
    if(this.hud)this.hud.emblems=people.emblems;
  }

  isStandaloneFullscreen() {
    return Boolean(
      window.navigator?.standalone === true ||
      window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)")?.matches
    );
  }

  isFullscreen() {
    return Boolean(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      this.isStandaloneFullscreen()
    );
  }

  fullscreenSupported() {
    const el = document.documentElement;
    const std = document.fullscreenEnabled !== false && typeof el?.requestFullscreen === "function";
    const wk = document.webkitFullscreenEnabled !== false &&
      (typeof el?.webkitRequestFullscreen === "function" || typeof el?.webkitRequestFullScreen === "function");
    const mz = document.mozFullScreenEnabled !== false && typeof el?.mozRequestFullScreen === "function";
    return std || wk || mz;
  }

  _lockEscape() {
    try {
      return Promise.resolve(navigator.keyboard?.lock?.(["Escape"])).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  _unlockEscape() {
    try {
      navigator.keyboard?.unlock?.();
    } catch {}
  }

  syncFullscreenUi() {
    const supported = this.fullscreenSupported();
    const standalone = this.isStandaloneFullscreen();
    const active = this.isFullscreen();
    const btn = $("fullscreen-btn");
    if (btn) {
      btn.disabled = !supported;
      if (standalone && !supported) {
        btn.textContent = "Fullscreen: Home Screen";
      } else if (!supported && (this.touch?.active || isTouchDevice())) {
        btn.textContent = "Fullscreen: Add to Home Screen";
        btn.title = "iOS browsers block tab fullscreen — use Share -> Add to Home Screen or Hide Toolbar.";
      } else {
        btn.textContent = active ? "Fullscreen: On" : "Fullscreen: Off";
        btn.title = "";
      }
      btn.setAttribute("aria-pressed", String(active));
    }
    const toggle = $("fullscreen-toggle");
    if (toggle) {
      toggle.disabled = !supported;
      if (!supported) toggle.checked = standalone;
    }
    const iosHint = $("fullscreen-ios-hint");
    if (iosHint) {
      iosHint.hidden = supported || standalone || !(this.touch?.active || isTouchDevice());
    }
  }

  enterFullscreen() {
    if (!this.fullscreenSupported()) return Promise.resolve(this.isStandaloneFullscreen());
    if (this.isFullscreen()) {
      this._lockEscape();
      this.syncFullscreenUi();
      return Promise.resolve(true);
    }
    const el = document.documentElement;
    const wkReq = el.webkitRequestFullscreen?.bind(el) || el.webkitRequestFullScreen?.bind(el);
    const mzReq = el.mozRequestFullScreen?.bind(el);
    const onOk = () => {
      this._lockEscape();
      if (this.touch?.active || isTouchDevice()) {
        try { screen.orientation?.lock?.("landscape")?.catch?.(() => {}); } catch {}
      }
      this.syncFullscreenUi();
      this.touch?._syncVisibility();
      return true;
    };
    const onFail = () => {
      this.syncFullscreenUi();
      this.touch?._syncVisibility();
      return false;
    };
    try {
      if (typeof el.requestFullscreen === "function") {
        let req;
        try { req = el.requestFullscreen({ navigationUI: "hide" }); }
        catch { req = el.requestFullscreen(); }
        return Promise.resolve(req).then(onOk, () => {
          if (wkReq) {
            try { return Promise.resolve(wkReq()).then(onOk, onFail); }
            catch { return onFail(); }
          }
          return onFail();
        });
      }
      if (wkReq) return Promise.resolve(wkReq()).then(onOk, onFail);
      if (mzReq) return Promise.resolve(mzReq()).then(onOk, onFail);
      return Promise.resolve(false);
    } catch {
      return Promise.resolve(onFail());
    }
  }

  exitFullscreen() {
    this._unlockEscape();
    if (!document.fullscreenElement && !document.webkitFullscreenElement && !document.mozFullScreenElement) {
      this.syncFullscreenUi();
      return Promise.resolve(false);
    }
    const exit = document.exitFullscreen?.bind(document)
      || document.webkitExitFullscreen?.bind(document)
      || document.webkitCancelFullScreen?.bind(document)
      || document.mozCancelFullScreen?.bind(document);
    if (!exit) {
      this.syncFullscreenUi();
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(exit()).then(
        () => {
          this.syncFullscreenUi();
          this.touch?._syncVisibility();
          return true;
        },
        () => {
          this.syncFullscreenUi();
          this.touch?._syncVisibility();
          return false;
        }
      );
    } catch {
      this.syncFullscreenUi();
      return Promise.resolve(false);
    }
  }

  setFullscreen(enabled, { fromSetting = false } = {}) {
    if (enabled) {
      if (!this.fullscreenSupported()) {
        this.setFullscreenPreference?.(false, false);
        this.syncFullscreenUi();
        return Promise.resolve(false);
      }
      return this.enterFullscreen().then((entered) => {
        if (entered) this.setFullscreenPreference?.(true, true);
        else if (!fromSetting) this.syncFullscreenUi();
        return entered;
      });
    }
    if (!fromSetting) this.setFullscreenPreference?.(false, true);
    return this.exitFullscreen();
  }

  toggleFullscreen() {
    return this.setFullscreen(!this.isFullscreen());
  }

  honorFullscreenPref() {
    if (!this.fullscreenPref) return Promise.resolve(false);
    if (this.isFullscreen()) {
      this._lockEscape();
      return Promise.resolve(true);
    }
    if (!this.fullscreenSupported()) return Promise.resolve(false);
    return this.enterFullscreen();
  }

  _resizeDisplay() {
    if (this.renderer && !this.renderer.gl?.isContextLost?.()) {
      this.renderer.resize(!!this.appearance?.open);
      const gl = this.renderer.gl;
      const bw = gl?.drawingBufferWidth || 0;
      const bh = gl?.drawingBufferHeight || 0;
      if (this.renderer.postprocess?.enabled && bw > 0 && bh > 0 &&
          (this.renderer.postprocess.width !== bw || this.renderer.postprocess.height !== bh)) {
        this.renderer.postprocess.resize(bw, bh);
      }
      if (this.renderer.curvedHud) {
        this.renderer.curvedHud._rec?.invalidate?.(true);
        this.renderer.curvedHud._forceUpload = true;
      }
    }
    if (this.hud) {
      this.hud.resize();
      this.hud._overlay?.invalidate?.(true);
    }
    if (this.inLobby) this.lobby?.draw();
    if (this.forge?.menu) this.forge.drawSkin(true);
    this.touch?.syncRotatePrompt();
  }

  setPaused(p) {
    $("capture-hint").hidden=true;
    if (p) this.audio.match?.stop();
    else this._pausedByUnlockAt = 0;
    this.paused = p;
    this.stats.suspend();
    this.lastTime=performance.now();
    if(this.forge?.enabled)this.forge.hints();
    if (p) {
      this._pendingSwitchGrenade = 0;
      this.syncFullscreenUi();
    }
    $("pause-overlay").classList.toggle("hidden", !p);
    this.input.setGameplayActive(!p && !this.inLobby && !this.arsenalOpen);
    this.touch?._syncVisibility();
    if (!p && !this.inLobby && !this.arsenalOpen) {
      if (document.fullscreenElement) this._lockEscape();
      this.input.takeMouseControl();
    }
  }

  setArsenal(open) {
    this.arsenalOpen = open;
    $("arsenal-overlay").classList.toggle("hidden", !open);
    this.input.setGameplayActive(!open && !this.inLobby && !this.paused);
    this.touch?._syncVisibility();
    if (!open && !this.inLobby && !this.paused) {
      this.input.requestLock();
    }
  }

  async boot() {
    const {multiplayer, previews} = await import("/local-options.js");
    const bump=bytes=>this._progress(bytes);
    const {controls,menus,menuAtlas,armorInfo,profileAtlas,names}=await this._fetchAll({
      controls: fetchTracked("/assets/controls.json","json",bump),
      names: fetchTracked("/roster.txt","text",bump),
      menus: fetchTracked("/assets/menus.deflate","bin",bump)
        .then(inflateZlib).then(bytes=>JSON.parse(new TextDecoder().decode(bytes))),
      previews: Promise.all(maps.map(async ({key})=>{
        // Static thumbnails only. A missing thumbnail uses the atlas fallback.
        if (!previews.includes(key)) return;
        try {
          this.previews.set(key,await fetchTracked("/assets/menu_"+key+".webp","bitmap",bump));
        } catch (error) { console.warn("Map preview unavailable",key,error); }
      })),
      menuAtlas: fetchTracked("/assets/menus.png","bitmap",bump),
      armorInfo: fetchTracked("/assets/armor.json", "json", bump),
      profileAtlas: fetchTracked("/assets/profile.png", "bitmap", bump),
    });
    bindControlSettings(this, controls);
    this.appearance=new Appearance(armorInfo,profileAtlas,()=>{
      $("armor-stage").setAttribute("aria-busy","true");
      this._previewModel().then(()=>$("armor-stage").removeAttribute("aria-busy"), err=>this._loadError(err));
    });
    this.lobby=new Lobby(this,menus,menuAtlas,names.trim().split(/\r?\n/));
    this.gameOptions=new GameOptions(this);
    this.lobby.setPreview(this.previews.get(this.map));
    $("loading-overlay").classList.add("hidden");
    this.lobby.show();
    if (multiplayer) this.room=new Rooms(this);
    else $("multiplayer-btn").hidden=true;
    this._exposeDebug();
    this.nextFrame();
  }

  _progress(bytes) {
    this.payloadBytes+=bytes;
    if (!this.starting) return;
    const pct=Math.min(100,Math.round(100*++this.filesDone/this.fileCount));
    $("load-bar").style.width=pct+"%";
    $("load-text").textContent="Loading "+this.mapName+" ("+((this.payloadBytes-this.startBytes)/1048576).toFixed(2)+" MB)…";
  }

  async _fetchAll(requests) {
    if (this.starting) this.fileCount+=Object.values(requests).filter(v=>v?.then).length;
    return Object.fromEntries(await Promise.all(
      Object.entries(requests).map(async ([key,result])=>[key,await result])
    ));
  }

  _previewModel() {
    // Load the original texture-camera widget only when customization opens.
    // No map, simulation, or Havok download is needed to turn the player.
    const read=(name,kind="bin")=>fetchTracked("/assets/"+name,kind,b=>this._progress(b));
    return this.previewPromise ??= Promise.all([
      this._models(),import("./preview_pose.js"),
      read("preview_widget.wasm").then(bytes=>WebAssembly.instantiate(bytes)),
      read("preview_pose.bin"),read("preview_pose.json","json")
    ]).then(async ([{spartanSkin}, {createPreviewPose}, {instance}, binary, meta])=>{
      const preview=await createPreviewPose(spartanSkin,binary,meta,instance.exports);
      this.renderer.setPreview(preview);
      this.appearance.attachPreview(preview);
      return preview;
    });
  }

  _models() {
    return this.modelPromise ??= this._loadModels();
  }

  async _loadModels() {
    const bump=bytes=>this._progress(bytes);
    const {renderModule,modelsBuf,modelLighting,plasma,modelsAtlasBmp,modelsManifestText,
      spartanSkinBuf,spartanAnimsBuf,spartanAnimsMeta,fpArmsSkinBuf,fpAnimsBuf,fpAnimsMeta,armorBuf,surfaces}=await this._fetchAll({
      renderModule: import("./renderer.js"),
      modelsBuf: fetchTracked("/assets/models.bin", "bin", bump),
      modelLighting: fetchTracked("/assets/model_lighting.bin", "bin", bump).then(decodeMaterialInputs),
      plasma: fetchTracked("/assets/plasma.bin", "bin", bump).then(decodePlasma),
      modelsAtlasBmp: fetchTracked("/assets/models_atlas.png", "bitmap", bump),
      modelsManifestText: fetchTracked("/assets/models_manifest.json", "text", bump),
      spartanSkinBuf: fetchTracked("/assets/spartan_skin.bin", "bin", bump),
      spartanAnimsBuf: fetchTracked("/assets/spartan_anims.bin", "bin", bump),
      spartanAnimsMeta: fetchTracked("/assets/spartan_anims.json", "json", bump),
      fpArmsSkinBuf: fetchTracked("/assets/fp_arms_skin.bin", "bin", bump),
      fpAnimsBuf: fetchTracked("/assets/fp_anims.bin", "bin", bump),
      fpAnimsMeta: fetchTracked("/assets/fp_anims.json", "json", bump),
      armorBuf: fetchTracked("/assets/armor.bin", "bin", bump),
      surfaces: Promise.all([import("./armor_surfaces.js"),
        fetchTracked("/assets/armor_surfaces.bin","bin",bump),
        fetchTracked("/assets/armor_surfaces.json","json",bump)])
        .then(([m,buf,meta])=>m.decodeArmorSurfaces(buf,meta)),
    });
    const modelsManifest=JSON.parse(modelsManifestText);
    const [h3m,spartanAnims,fpAnims,armor]=await Promise.all([
      parseModelsPack(modelsBuf),
      parseSpartanAnims(spartanAnimsBuf,spartanAnimsMeta),
      parseFpAnims(fpAnimsBuf,fpAnimsMeta),
      parseArmor(armorBuf,this.appearance.pack),
    ]);
    const spartanSkin=parseSpartanSkin(spartanSkinBuf);
    const fpArmsSkin=parseSpartanSkin(fpArmsSkinBuf);
    this.renderer=new renderModule.Renderer(this.glCanvas);
    this.renderer.postprocess.renderScale=$("render-scale").value;
    this.renderer.armorOffset=h3m.meshes.length;
    h3m.meshes.push(...armor.meshes);
    this.renderer.uploadModels(h3m,modelsManifest,modelsAtlasBmp,spartanSkin,spartanAnims,fpArmsSkin,fpAnims,modelLighting,plasma,surfaces);
    this.appearance.attachRenderer(this.renderer);
    return {spartanSkin,spartanAnimsMeta,modelsManifestText};
  }

  async _loadMatch(map,mapName) {
    const bump=bytes=>this._progress(bytes);
    const water = fetchTracked("/assets/"+map+"_water.json","json",bump);
    const requests={
      environment: fetchTracked("/assets/"+map+"_environment.json","json",bump),
      physicsModule: import("./havok.js"),
      surfaceAssets: import("./surface_hits.js").then(async ({SurfaceHits,loadSurfaceAssets,ImpactAudio}) => ({
        SurfaceHits, ImpactAudio,
        assets: await loadSurfaceAssets((file,type) => fetchTracked("/assets/"+file,type,bump)),
      })),
      hudModule: import("./hud.js"),
      models: this._models(),
      fonts: fetchTracked("/assets/fonts.json", "json", bump),
      fontAtlas: fetchTracked("/assets/fonts.png", "bitmap", bump),
      wasmBuf: fetchTracked("/pkg/h3_sim.wasm", "bin", bump),
      collBuf: fetchTracked("/assets/"+map+"_collision.bin", "bin", bump),
      renderBuf: fetchTracked("/assets/"+map+"_render.bin", "bin", bump),
      atlasBmp: fetchTracked("/assets/"+map+"_atlas.png", "bitmap", bump),
      metaText: fetchTracked("/assets/"+map+"_level.json", "text", bump),
      sandboxText: fetchTracked("/assets/sandbox_common.json", "text", bump),
      audioManifest: fetchTracked("/assets/audio/manifest.json", "json", bump),
      chud: fetchTracked("/assets/reticles.json", "json", bump),
      reticles: fetchTracked("/assets/reticles.png", "bitmap", bump),
      ragdoll: fetchTracked("/assets/ragdoll.json", "json", bump),
      havokBinary: fetchTracked("/assets/havok/HavokPhysics.wasm", "bin", bump),
      effects: fetchTracked("/assets/effects.json", "json", bump),
      widgets: fetchTracked("/assets/widgets.json", "json", bump),
      widgetAtlas: fetchTracked("/assets/widgets.png", "bitmap", bump),
      binoculars: fetchTracked("/assets/binoculars.json","json",bump),
      binocularAtlas: fetchTracked("/assets/binoculars.png","bitmap",bump),
      messages: fetchTracked("/assets/messages.json", "json", bump),
      messageAtlas: fetchTracked("/assets/messages.png", "bitmap", bump),
      scores: fetchTracked("/assets/scoreboard.json", "json", bump),
      scoreAtlas: fetchTracked("/assets/scoreboard.png", "bitmap", bump),
      matchWidgets: fetchTracked("/assets/match_hud.json", "json", bump),
      matchAtlas: fetchTracked("/assets/match_hud.png", "bitmap", bump),
      matchAudio: fetchTracked("/assets/match_audio/manifest.json", "json", bump),
      seatAudio: fetchTracked("/assets/seat_audio/manifest.json", "json", bump),
      mapAudio: fetchTracked("/assets/"+map+"_audio/manifest.json", "json", bump).catch(() => null),
      vehicles: fetchTracked("/assets/vehicles.json", "json", bump),
      vehicleBuf: fetchTracked("/assets/vehicle_models.bin", "bin", bump),
      vehicleManifest: fetchTracked("/assets/vehicle_models.json", "json", bump),
      vehicleAtlas: fetchTracked("/assets/vehicle_atlas.png", "bitmap", bump),
      seatsBuf: fetchTracked("/assets/seats.bin", "bin", bump),
      seatsMeta: fetchTracked("/assets/seats.json", "json", bump),
      seatIkData: fetchTracked("/assets/seat_ik.json", "json", bump),
      boardingBuf: fetchTracked("/assets/boarding.bin", "bin", bump),
      boardingMeta: fetchTracked("/assets/boarding.json", "json", bump),
      boundaries: this.renderer?.boundaries ? null : fetchTracked("/assets/implicit.bin","bin",bump).then(inflateZlib),
      objectPack: fetchTracked("/assets/"+map+"_objects.bin","bin",bump).then(parseModelsPack),
      objectManifest: fetchTracked("/assets/"+map+"_objects.json","json",bump),
      objectAtlas: fetchTracked("/assets/"+map+"_objects.png","bitmap",bump),
      surfaceBuf: fetchTracked("/assets/"+map+"_surfaces.bin", "bin", bump),
      reflections: fetchTracked("/assets/"+map+"_reflections.bin", "bin", bump).then(decodeReflections),
      skyBuf: fetchTracked("/assets/"+map+"_sky.bin", "bin", bump),
      skyMesh: fetchTracked("/assets/"+map+"_sky_render.bin", "bin", bump),
      baked: fetchTracked("/assets/"+map+"_baked.bin", "bin", bump).then(decodeBaked),
      terrainBuf: fetchTracked("/assets/"+map+"_terrain.bin", "bin", bump),
      waterMeta: water,
      waterBuf: water.then(data => data.maps[map].present
        ? fetchTracked("/assets/"+map+"_water.bin","bin",bump).then(inflateZlib) : null),
    };
    const {
      physicsModule:{PhysicsHost},hudModule:{HudOverlay},models:{spartanSkin,spartanAnimsMeta,modelsManifestText},environment,
      surfaceAssets,wasmBuf,collBuf,renderBuf,atlasBmp,metaText,sandboxText,audioManifest,chud,reticles,ragdoll,havokBinary,
      effects,widgets,widgetAtlas,binoculars,binocularAtlas,fonts,fontAtlas,matchWidgets,matchAtlas,messages,messageAtlas,scores,scoreAtlas,
      matchAudio,seatAudio,mapAudio,vehicles,vehicleBuf,vehicleManifest,vehicleAtlas,seatsBuf,seatsMeta,seatIkData,boardingBuf,boardingMeta,
      terrainBuf,surfaceBuf,skyBuf,skyMesh,baked,reflections,waterMeta,waterBuf,
      objectPack,objectManifest,objectAtlas,boundaries,
    }=await this._fetchAll(requests);
    $("load-bar").style.width="100%";
    // The host and guests must agree on the actual simulation and map packs,
    // even if a browser cached the shell during a rolling deploy.
    this.revision=crypto.subtle ? await simulationRevision([
      "room-1", wasmBuf, havokBinary, collBuf, metaText, sandboxText,
      modelsManifestText, vehicles, ragdoll, spartanAnimsMeta,
    ]) : null;
    this.hud??=new HudOverlay(this.hudCanvas,this.renderer.curvedHud);
    this.renderer.setEnvironment(createEnvironment(environment,map));
    this.renderer.effects?.dispose();
    this.renderer.surfaceHits?.dispose();
    const meta = JSON.parse(metaText);
    const {tags,biped,impact_materials} = JSON.parse(sandboxText);
    this.renderer.sight = new SightMarkers(biped.targets);
    this.renderer.effects = new Effects(this.renderer.gl, effects, tags);
    for (const crate of meta.crates ?? []) {
      const rgb=tags[crate.damage?.visual]?.flash?.rgb;
      if (rgb) crate.flashColor=rgb.map(channel=>channel/255);
    }

    $("load-text").textContent = "Preparing "+mapName+"…";
    const [h3r,vehicleModels,seats,boarding,terrain,sky,surfaces]=await Promise.all([
      parseH3R1(renderBuf),
      parseModelsPack(vehicleBuf),
      parseSeats(seatsBuf,seatsMeta),
      parseBoarding(boardingBuf,boardingMeta),
      decodeTerrain(terrainBuf,meta.materials.length),
      decodeSky(skyBuf,skyMesh),
      decodeSurfaces(surfaceBuf,meta.materials.length),
    ]);
    validateBakedAlignment(baked, h3r, meta);
    this.renderer.water?.dispose();
    this.renderer.water=createWater(this.renderer.gl,waterMeta,waterBuf,map);
    this.renderer.uploadMap(h3r, meta, atlasBmp, baked, sky, surfaces, reflections, biped["bounding radius"]);
    this.renderer.bindTerrain?.dispose?.();
    this.renderer.bindTerrain=uploadTerrain(this.renderer.gl,terrain);
    this.vehicles=vehicles;
    this.renderer.uploadVehicles(vehicleModels,vehicleManifest,vehicleAtlas,vehicles.classes);
    this.renderer.uploadObjects(objectPack,objectManifest,objectAtlas,meta);
    this.renderer.seatPoses=new SeatPoseEvaluator(spartanSkin,seats,spartanAnimsMeta.weapon_markers);
    this.renderer.boardPoses=new BoardingPoseEvaluator(spartanSkin,boarding,spartanAnimsMeta.weapon_markers);
    ragdoll.vehicles=vehicles.classes;
    const glyphs = new HudFont(fonts,fontAtlas,()=>document.createElement("canvas"));
    this.hud.widgets.font = this.hud.matchHud.font = this.hud.messages.font = glyphs;
    this.hud.loadReticles(chud, reticles);
    this.hud.binoculars.load(binoculars,binocularAtlas);
    this.hud.widgets.load(displayLayout(widgets),widgetAtlas);
    this.renderer.curvedHud.load(this.hud.widgets.meta.virtual);
    this.hud.matchHud.load(displayLayout(matchWidgets),matchAtlas);
    this.hud.messages.load(displayLayout(messages), messageAtlas);
    this.hud.scoreboard.load(scores,scoreAtlas);
    this.hud.emblems=this.appearance.emblems;
    this.hud.mapName = mapName;
    await this.audio.init(audioManifest,matchAudio,vehicles.classes,meta,seatAudio,mapAudio);
    const impactAudio=new surfaceAssets.ImpactAudio(this.audio,surfaceAssets.assets.audio);
    this.audio.prepare();

    // Instantiate WASM simulation
    const { instance } = await WebAssembly.instantiate(wasmBuf, {});
    this.wasm = instance.exports;
    this.audio.soundSim = this.wasm;
    this.hud.wasm = this.wasm;
    this.renderer.sim = this.wasm;
    this.renderer.setBoundaries(boundaries);
    this.renderer.seatIk=new SeatIkSolver(spartanSkin,seatIkData,{wasm:this.wasm});
    this.renderer.seatRoot=new SeatRootAdapter(spartanSkin,boarding.bindRoot,this.wasm);
    if(!this.renderer.seatRoot.wasm)throw new Error("Missing compiled seat transitions. Reload the current build.");
    this.renderer.postprocess.setMeter(this.renderer.environment,this.wasm);
    if (this.wasm.sim_version?.() !== FRAME_VERSION) {
      throw new Error('The simulation and renderer versions differ. Reload the page to get the current build.');
    }

    const requiredSimExports = [
      "sim_init",
      "sim_set_player_input",
      "sim_player_look_step", "sim_set_look_angles", "sim_set_look_settings",
      "sim_set_input_profile", "sim_pad_sample", "sim_clear_pad", "sim_pad_binding",
      "sim_facing_yaw", "sim_facing_pitch",
      "sim_step",
      "sim_begin_frame",
      "sim_continue_frame",
      "sim_render_ptr",
      "sim_render_len",
      "sim_build_hud_json",
      "sim_hud_json_ptr",
      "sim_hud_json_len",
    ];
    const hasSimExports = requiredSimExports.every((name) => typeof this.wasm[name] === "function");

    if (!hasSimExports) throw new Error("Incomplete simulation module. Rebuild the browser version.");
    {
      const allocs = [];
      const allocCopy = (bytes) => {
        const u8 = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
        const ptr = this.wasm.sim_alloc(u8.byteLength);
        if (!ptr) {
          throw new Error(`sim_alloc(${u8.byteLength}) returned null pointer`);
        }
        allocs.push([ptr, u8.byteLength]);
        new Uint8Array(this.wasm.memory.buffer, ptr, u8.byteLength).set(u8);
        return [ptr, u8.byteLength];
      };
      let rc = -1;
      try {
        const [cp, cl] = allocCopy(collBuf);
        const [mp, ml] = allocCopy(metaText);
        const [sp, sl] = allocCopy(sandboxText);
        const [mmp, mml] = allocCopy(modelsManifestText);

        rc = this.wasm.sim_init(cp, cl, mp, ml, sp, sl, mmp, mml, 1, 0, 1337);
      } finally {
        for (const [ptr, len] of allocs) {
          if (ptr && typeof this.wasm.sim_free === "function") {
            this.wasm.sim_free(ptr, len);
          }
        }
      }

      if (rc !== 0) {
        let err = `sim_init returned ${rc}`;
        if (typeof this.wasm.sim_last_error_ptr === "function") {
          const ep = this.wasm.sim_last_error_ptr();
          const el = this.wasm.sim_last_error_len();
          err = new TextDecoder().decode(new Uint8Array(this.wasm.memory.buffer, ep, el));
        }
        throw new Error(err);
      }
      this.wasm.sim_set_centered_crosshair($("centered-crosshair").checked);
      this.renderer.surfaceHits=new surfaceAssets.SurfaceHits(this.renderer.gl,this.wasm,
        impact_materials.effects,surfaceAssets.assets,h3r,meta,surfaces,impactAudio);
      const sh = this.renderer.environment.uniforms.sh;
      this.wasm.sim_impact_particles_set_probe(sh[0],sh[1],sh[2]);
      this.makePhysics = () => PhysicsHost.init(this.wasm, spartanSkin, ragdoll,
        { wasmBinary: new Uint8Array(havokBinary) });
      await this.freshPhysics();
      if(!this.forge)this.forge = new ForgeEditor(this,vehicles,[...WEAPON_LIST,...EQUIP_LIST],map);
      else this.forge.bindMap(this.wasm,map,vehicles);
      this.simReady = true;
      this.input.bindSimulation(this.wasm);
    }
    $("load-text").textContent = "Preparing " + mapName + "...";
    await this._prepareFirstFrame();
  }

  async freshPhysics() {
    // Discard offline and warmup broadphase history before joining a shared world.
    this.physics?.dispose();
    this.physics=null;
    this.physics=await this.makePhysics();
    this.renderer.chains=this.physics.chains;
    this.renderer.loose=this.physics.loose;
    this.renderer.vehicles=this.physics.vehicles;
    this.renderer.remains=this.physics.remains;
  }

  async _prepareFirstFrame() {
    // Warm up only after an explicit start. A single bot initializes the skin pass.
    // Run the first Havok broadphase, font raster and GPU uploads behind
    // the loading overlay. Always discard this scene before actual play.
    const { wasm, renderer, physics, hud } = this;
    for (let i=0; i<5; i++) {
      // Let the GPU and decoder drain between batches. The load path must
      // also finish if a background tab is throttling animation callbacks.
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve,0));
      physics.step(1/30,renderer._unitPoses);
      const ptr=wasm.sim_render_ptr(), data=this._readHud();
      renderer.postprocess.meter?.advance(i/30,true);
      renderer.renderFrame(wasm.memory.buffer,ptr,i/30,data.player,null,data);
      hud.draw(data,wasm.memory.buffer,ptr,i/30,true,renderer.lastWorldFovY,renderer.localColor,renderer.navCamera);
      if (i===0) physics.prepareBody(renderer._unitPoses[1]);
      renderer.gl.flush();
    }
    // Loading only waits for local startup cues. Browsers that cannot
    // decode audio until a gesture can still enter play.
    if (this.audio.ctx?.state === "running") await this.audio.preloading;
    // Chrome may still be compiling the first terrain shaders. Keep the
    // first exposure measurement on the loading screen, with a bounded wait
    // for background tabs where WebGL query results can be deferred.
    const meter=renderer.postprocess.meter, deadline=performance.now()+350;
    while (meter?.count && !meter.completed && performance.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,12));
      meter.advance((meter.interval+1.5)/30,true);
    }
    hud.ctx.clearRect(0,0,hud.canvas.width,hud.canvas.height);
    hud.messages.reset();
    physics.reset();
    renderer.surfaceHits.reset();
    renderer.fpAnimator.reset();
    renderer.animator.states.clear();
    renderer.seatRoot.reset();
    renderer._unitPoses.length=0;
  }

  resetRoundPresentation() {
    this.audio.beginMatch();
    this.hud.messages.reset();
    this.renderer.surfaceHits.reset();
    this.renderer.flagCloth?.reset(this.wasm,this.appearance.seed);
    this.renderer.animator.states.clear();
    this.renderer.seatRoot.reset();
    this.renderer._unitPoses.length=0;
    this._lastSpawnSeq=null;
    this._wasAlive=true;
  }

  refreshMatchHud() {
    // Hidden multiplayer clients also advance rounds. Reset old handles
    // before new spawns reuse the same sequence numbers in the next round.
    const previous=this.lastHud?.round_start;
    this.lastHud=this._readHud();
    if(previous!=null && previous!==this.lastHud.round_start)this.resetRoundPresentation();
  }

  _readHud() {
    const length=this.wasm.sim_build_hud_json();
    const bytes=new Uint8Array(this.wasm.memory.buffer,this.wasm.sim_hud_json_ptr(),length);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  _syncLookFromFrame() {
    if (!this.simReady) return;
    // A director transition deliberately trails the control direction.
    // The Forge monitor is the only free camera that owns its heading.
    if (!this.forge?.editing) {
      this.input.setLook(this.wasm.sim_facing_yaw(),this.wasm.sim_facing_pitch());
      return;
    }
    const ptr = this.wasm.sim_render_ptr();
    if (!ptr) return;
    const hdr = new Uint32Array(this.wasm.memory.buffer, ptr, 16);
    if (hdr[0] === 0x46523348) {
      const cam = new Float32Array(this.wasm.memory.buffer, ptr + hdr[2] * 4, 20);
      this.input.setLook(cam[3], cam[4]);
    }
  }

  stopMatch(err) {
    if(this.stopped)return;
    this.stopped=true;
    // A failed animation callback otherwise leaves the last frame visible.
    // Release our slot so other players can return to the lobby.
    this.inLobby=true;
    try { this.room?.disconnect(); }
    finally { this._loadError(err); }
  }

  _loadError(err) {
    console.error(err);
    this.starting=false;
    this._unlockEscape();
    this.input.setGameplayActive(false);
    $("capture-hint").hidden=true;
    $("cancel-start").hidden=true;
    $("network-wait").hidden=true;
    $("lobby-overlay").classList.add("hidden");
    $("pause-overlay").classList.add("hidden");
    $("loading-overlay").classList.remove("hidden");
    $("load-text").textContent="Error: "+(err?.message ?? String(err));
    $("retry-load").classList.remove("hidden");
  }

  needsFlagCloth() {
    const engine=modeInfo(Number($("mode-select").value))?.engine;
    return (engine==="ctf" || engine==="territories") && !this.renderer?.flagCloth;
  }

  async prepareMatch(online=false) {
    // A leader may cancel this load, switch maps and start again before
    // any one browser finishes. Bind the entire load to the original map.
    const {map,mapName}=this;
    const socket=this.room?.socket, match=this.room?.state?.match;
    const current=()=>map===this.map && (!online || (socket===this.room?.socket &&
      match===this.room?.state?.match && this.room?.state?.phase==="loading"));
    $("retry-load").classList.add("hidden");
    $("loading-map").textContent=this.mapName;
    $("load-text").textContent="Loading "+this.mapName+"…";
    $("load-bar").style.width="0%";
    $("loading-overlay").classList.remove("hidden");
    $("lobby-overlay").classList.add("hidden");
    while(this.preparing) {
      // Earlier loads own their own errors. A replacement may still succeed.
      try {await this.preparing;} catch {}
      if(!current())return;
    }
    if(!current())return;
    this.starting=true;
    this.startBytes=this.payloadBytes;
    this.fileCount=this.filesDone=0;
    this.preparing=(async()=>{
      if(!this.simReady || this.loadedMap!==map) {
        this.simReady=false;
        await this._loadMatch(map,mapName);
        this.loadedMap=map;
      }
      if(!current())return;
      if(this.needsFlagCloth()) {
        this.fileCount++;
        const bytes=await fetchTracked("/assets/flag_cloth.bin","bin",n=>this._progress(n));
        this.renderer.uploadFlagCloth(await inflateZlib(bytes));
        if(!current())return;
      }
      if(online) {
        if(!this.revision)throw new Error("Use HTTPS or localhost for multiplayer.");
        await this.freshPhysics();
      }
      $("load-bar").style.width="100%";
    })();
    try {await this.preparing;}
    finally {this.starting=false;this.preparing=null;}
  }

  async startMatch(state=null) {
    if(this.room?.joined && !state)return this.room.start();
    if (!this.lobby || (this.starting && !this.preparing)) return;
    this.audio.unlock();
    if (this.preparing || !this.simReady || this.loadedMap!==this.map || this.needsFlagCloth()) {
      if(state)throw new Error("Room map is not ready.");
      this.input.requestLock(true);
      try { await this.prepareMatch(); }
      catch(err){ this._loadError(err); return false; }
    }
    if(this.stopped || !this.simReady || this.loadedMap!==this.map || !this.renderer)return false;
    $("loading-overlay").classList.add("hidden");
    $("restart-btn").hidden=!!state;
    $("pause-status").textContent=state?"MULTIPLAYER · MATCH IN PROGRESS":"SIMULATION PAUSED";
    $("lobby-btn").textContent=state&&!this.room.me.leader?"Leave Room":"Return to Lobby";
    this.resetRoundPresentation();
    this.hud.showScoreboard = false;
    this._pendingSwitchGrenade = 0;
    this._pendingGiveWeaponIdx = -1;
    this._pendingGiveEquipIdx = -1;
    const bots = this.bots = parseInt($("bot-select").value, 10);
    this.stats.reset();
    const mode = parseInt($("mode-select").value, 10);
    if (this.simReady && typeof this.wasm.sim_reset_match === "function") {
      this.physics.reset();
      this.renderer.postprocess.meter?.beginMatch();
      const seed=state?.seed ?? this.appearance.seed;
      if(!state)this.appearance.assignBots(seed,bots);
      this.useProfiles(state);
      this.forge.end();
      const difficulty=Number($("difficulty-select").value);
      if (this.wasm.sim_set_bot_difficulty(difficulty) !== 0) throw new Error("Invalid bot difficulty");
      if(state) {
        this.physics.beginNetwork(state.local,this.renderer.spartanAnims,this.renderer.meshIdxToName);
      } else if (this.gameOptions.rules) {
        startVariant(this.wasm,bots,mode,seed,this.gameOptions.rules);
      } else this.wasm.sim_reset_match(mode===5?0:bots,mode===5?0:mode,seed);
      if(mode===5)this.forge.start(bots,seed);
      this.lastHud = null;
      this._syncLookFromFrame();
    }
    this.lastTime=performance.now();
    this.inLobby = false;
    this.paused = false;
    this.arsenalOpen = false;
    this._matchOverAt = 0;
    $("lobby-overlay").classList.add("hidden");
    $("pause-overlay").classList.add("hidden");
    $("arsenal-overlay").classList.add("hidden");
    if(this.forge.enabled)this.forge.hints();
    this.input.setGameplayActive(true);
    this.touch?._syncVisibility();
    if (document.fullscreenElement) this._lockEscape();
    this.room?.visibilityChanged();
    this.capturePrompt();
    if(!navigator.userActivation || navigator.userActivation.isActive)this.input.requestLock();
    return true;
  }

  // The PC build advances game_time_update independently of render submission
  // (main.cpp::main_loop_body). A missed paint must not hold the room back.
  // Incoming packets and a timer wake this on the browser thread. Normal
  // high refresh rendering still samples the controls on every display frame.
  serviceMatch() {
    const link=this.room?.link;
    if(!link || this.inLobby || this.stopped)return;
    const now=performance.now();
    if(now<=this.lastTime)return;
    try {
      if(document.hidden)this.backgroundMatch(now,link);
      else if(now-this.lastTime>=1000/30) this._matchFrame(now,null,false);
    } catch(err) {this.stopMatch(err);}
  }

  // Never keep applying the last pressed controls to a hidden player.
  backgroundMatch(nowMs,link) {
    const dt=(nowMs-this.lastTime)/1000;
    this.lastTime=nowMs;
    this._pendingSwitchGrenade=0;
    this.wasm.sim_set_player_input(0,0,this.input.yaw,this.input.pitch,0,0,-1,-1);
    link.input(nowMs);
    const ticks=this.physics.step(dt,this.renderer._unitPoses,null,link);
    this.room.checkSync();
    this.room.progress(nowMs,ticks);
    if(ticks) {
      this.lastRenderPtr=this.wasm.sim_render_ptr();
      this.refreshMatchHud();
    }
  }

  nextFrame() {
    requestAnimationFrame(t=>{
      if(this.stopped)return;
      try { this._loop(t); }
      catch (err) { this.stopMatch(err); }
    });
  }

  _loop(nowMs) {
    if(document.hidden && this.room?.link) {
      this.serviceMatch();
      this.nextFrame();
      return;
    }
    // A display timestamp can predate the most recent network callback.
    if (this.room?.link) nowMs = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastTime) / 1000));
    if (this.inLobby || !this.room?.link) this.lastTime = nowMs;
    const timeSec = nowMs * 0.001;
    const stats=this.stats.enabled && !this.inLobby && !this.paused && !document.hidden ? this.stats : null;
    if (stats) stats.begin(nowMs);
    if(this.forge?.enabled && nowMs>this.forge.noticedUntil)$("forge-notice").classList.add("hidden");
    if(this.forge?.editing && !this.inLobby){
      this.forge.update(dt,timeSec,stats);
      this.nextFrame();
      return;
    }
    if (this.appearance?.open) {
      this.appearance.draw(dt);
      this.nextFrame();
      return;
    }

    if (this.inLobby && this.lobby?.clock.animating) this.lobby.draw();
    if (!this.inLobby) this._matchFrame(nowMs,stats,true,dt);
    this.nextFrame();
  }

  _matchFrame(nowMs,stats,draw,dt) {
    let elapsed = dt;
    const link=this.room?.link;
    if (link) {
      // main_time_update bounds the elapsed time. Keep the input sample
      // bounded separately from the amount of match time to service.
      elapsed = Math.min(10, Math.max(0,(nowMs-this.lastTime)*.001));
      dt = Math.min(.1,elapsed);
      this.lastTime = nowMs;
    }
    const isDual = !!(this.lastHud?.player?.dual_weapon_id || this.lastHud?.dual_weapon);
    const sampling = !this.inLobby && !this.paused && !this.arsenalOpen;
    const observing=this.lastHud?.player?.alive===false;
    const inp = this.input.sample(sampling ? dt : 0, isDual,!!this.lastHud?.vehicle,observing);
    const gameplayActive = sampling && !this.paused && !this.arsenalOpen;
    if(observing) {
      // Orbit uses relative mouse/stick motion. Leave pitch limits and
      // movement to the camera, so reversing at an elevation limit works.
      this.wasm.sim_dead_camera_look(gameplayActive?inp.yaw:0,gameplayActive?inp.pitch:0);
      this.input.yaw = this.input.pitch = 0;
    }
    if (inp.giveWeaponIdx >= 0) this._pendingGiveWeaponIdx = inp.giveWeaponIdx;
    if (inp.giveEquipIdx >= 0) this._pendingGiveEquipIdx = inp.giveEquipIdx;

    if (gameplayActive) {
      // The sim accumulates button and wheel edges until the next game tick.
      // Passing the same delta again every repaint cycles by the refresh rate.
      this._pendingSwitchGrenade = inp.switchGrenade;
      this.wasm.sim_set_player_input(
        inp.moveFwd,
        inp.moveRight,
        inp.yaw,
        inp.pitch,
        inp.buttons,
        this._pendingSwitchGrenade,
        this._pendingGiveWeaponIdx,
        this._pendingGiveEquipIdx
      );
      if (inp.clicks) {
        // Report the release to the game's input latch before advancing
        // any ticks. Do not submit wheel motion or inventory grants twice.
        this.wasm.sim_set_player_input(
          inp.moveFwd, inp.moveRight, inp.yaw, inp.pitch, inp.buttons & ~inp.clicks, 0, -1, -1
        );
      }
    } else {
      this._pendingSwitchGrenade = 0;
      this.wasm.sim_set_player_input(0, 0, this.input.yaw, this.input.pitch, 0, 0, this._pendingGiveWeaponIdx, this._pendingGiveEquipIdx);
    }

    this.touch?.update(this.lastHud, { isDual, mounted: !!this.lastHud?.vehicle, observing });
    this.capturePrompt();
    let ticks = 0;
    if (link) {
      // Sample and dispatch once even if timers, socket callbacks and the
      // display all arrived together. A synthetic press here would turn a
      // tap into a burst or switch grenades once per missed callback.
      link.input(nowMs);
      if (link.slot) this._pendingSwitchGrenade = 0;
      // game_time_update limits the host to two ticks per invocation.
      // Service missed 30 Hz callbacks through the same clock and Havok
      // path. Stop when the synchronous window or guest prediction runs
      // out. Never spin on a disconnected room or draw the missed frames.
      const step=1/30;
      while (elapsed>2*step) {
        const advanced=this._stepMatch(step,link,null);
        ticks+=advanced;
        elapsed-=step;
        if (!advanced && !(link.slot && this.wasm.sim_network_view_changed())) break;
      }
      dt=Math.min(.1,elapsed);
    }
    ticks+=this._stepMatch(dt,link,stats);
    if (link) {
      this.room.checkSync();
      this.room.progress(nowMs,ticks);
    }
    if (ticks > 0) {
      this._pendingSwitchGrenade = 0;
      this._pendingGiveWeaponIdx = -1;
      this._pendingGiveEquipIdx = -1;
    }
    if (!draw) return;
    stats?.beforeScene(this.renderer.gl);
    if (this.lastRenderPtr>0) {
      if (!this.paused || link) this.renderer.postprocess.meter?.advance(this.renderTime);
      this.renderer.surfaceHits.follow(this.renderTime || 0);
      this.renderer.renderFrame(this.wasm.memory.buffer, this.lastRenderPtr, this.renderTime || 0, this.lastHud?.player || null,stats,this.lastHud);
      if (!this.inLobby && !this.paused) this.renderer.sight.apply(this.wasm, this.lastHud, this.renderer);
    }
    stats?.afterScene();
    this.hud.controlHints = this.input.controlHints;
    this.hud.draw(
      this.lastHud,
      this.wasm.memory.buffer,
      this.lastRenderPtr,
      nowMs*.001,
      !this.inLobby && !this.paused && !this.arsenalOpen,
      this.renderer.lastWorldFovY,this.renderer.localColor,this.renderer.navCamera
    );
    stats?.finish(this,ticks);
  }

  // Consume each slice's events before sim_begin_frame starts a new set.
  _stepMatch(dt,link,stats) {
    let ticks=0;
    if (this.paused && !link) this.physics.update(0,this.renderer._unitPoses);
    else ticks=this.physics.step(dt,this.renderer._unitPoses,stats,link);
    this.lastRenderPtr = this.wasm.sim_render_ptr();
    // HUD and sound events are tick data. Avoid serializing the entire
    // scoreboard and catalogs, or replaying a sound, on sub-tick frames.
    const hasEvents=ticks>0 || !this.lastHud || (link?.slot && this.wasm.sim_network_view_changed());
    if (hasEvents) {
      const before=this.lastHud?.vehicle;
      this.refreshMatchHud();
      const after=this.lastHud?.vehicle;
      if (this.lastHud?.player?.alive && (before?.handle!==after?.handle ||
          before?.seat!==after?.seat || before?.boarding!==after?.boarding ||
          (after?.motor_action===184 && before?.motor_action!==184))) {
        this._syncLookFromFrame();
      }
    }

    if (this.lastHud && this.lastHud.player) {
      const seq = this.lastHud.player.spawn_seq ?? null;
      const isAlive = !!this.lastHud.player.alive;
      if ((seq !== null && seq !== this._lastSpawnSeq) || (!this._wasAlive && isAlive)) {
        this._syncLookFromFrame();
        this.renderer.fpAnimator.reset();
      }
      if (seq !== null) this._lastSpawnSeq = seq;
      if (this._wasAlive && !isAlive) this.input.setLook(0,0);
      this._wasAlive = isAlive;
    }

    if (this.lastRenderPtr>0) {
      if (!this.paused || link) this.renderTime=(this.renderTime || 0)+dt;
      if (ticks && this.lastHud) this.renderer.surfaceHits.consume(this.lastHud.tick,this.renderTime,
        this.lastRenderPtr,this.glCanvas.width/this.glCanvas.height,hasEvents && !this.paused && !this.inLobby);
    }
    if (hasEvents && this.lastHud?.audio_events && !this.paused && !this.inLobby) {
      const hdr = new Uint32Array(this.wasm.memory.buffer, this.lastRenderPtr, 24);
      const cam = new Float32Array(this.wasm.memory.buffer, this.lastRenderPtr + hdr[2] * 4, 5);
      if(this.audio.ctx && !this.audio.muted)
        this.audio.match.update(this.lastHud,cam,cam[3],hdr,new Float32Array(this.wasm.memory.buffer,this.lastRenderPtr,hdr[13]));
      this.audio.playEvents(this.lastHud.audio_events, [cam[0], cam[1], cam[2]], cam[3]);
    }

    if (!this.inLobby && this.lastHud?.match_over) {
      if (!this._matchOverAt) this._matchOverAt = nowMs;
      else if (nowMs - this._matchOverAt >= 5000) {
        if (this.room?.joined) this.room.finishMatch();
        else this.returnLobby();
      }
    } else {
      this._matchOverAt = 0;
    }

    return ticks;
  }

  _exposeDebug() {
    window.__HALO3_DEBUG__ = {
      performanceReport: () => this.stats.report(),
      getStats: () => ({
        telemetry:this.stats.enabled?this.stats.latest:null,
        map: this.map,
        armor: this.appearance.armorParts,
        roster: this.lobby.names,
        starting: this.starting,
        simVersion: this.wasm?.sim_version(),
        multiplayer:this.room?.state ? {
          phase:this.room.state.phase, slot:this.room.state.local, players:this.room.state.roster.length,
          leader:!!this.room.me.leader, sent:this.room.link?.sent, received:this.room.link?.received,
          rejected:this.room.link?.rejected, queued:this.room.link?.queued,
        } : null,
        forge: this.forge?.enabled ? {editing:this.forge.editing,menu:this.forge.menu,...this.forge.state} : null,
        simReady: this.simReady,
        inLobby: this.inLobby,
        paused: this.paused,
        fullscreen: this.isFullscreen(),
        fullscreenPref: this.fullscreenPref,
        touch: {
          active: Boolean(this.touch?.active),
          visible: Boolean(this.touch?.visible),
          mode: this.touch?.mode ?? "auto",
        },
        canvasSize: [this.glCanvas.width, this.glCanvas.height],
        payloadBytes: this.payloadBytes,
        render: this.renderer?.getDebugStats() ?? null,
        ragdolls: this.physics?.chains.size || 0,
        audio: this.audio.getStats(),
        hud: this.lastHud,
      }),
      startMatch: (mode = 0, bots = 5) => {
        $("mode-select").value = String(mode);
        $("bot-select").value = String(bots);
        return this.startMatch();
      },
      equipWeapon: (idx) => {
        this.input.pendingWeaponIdx = idx;
      },
      equipEquipment: (idx) => {
        this.input.pendingEquipIdx = idx;
      },
    };
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const app = new Halo3App();
  app.boot().catch(err=>app._loadError(err));
});
