import { BTN } from "./input.js";

export function isTouchDevice() {
  if (typeof window === "undefined") return false;
  return Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
}

export function isPhoneViewport() {
  if (typeof window === "undefined") return false;
  const w = window.visualViewport?.width || window.innerWidth || 0;
  const h = window.visualViewport?.height || window.innerHeight || 0;
  return isTouchDevice() && Math.min(w, h) <= 650;
}

const STICK_RADIUS = 56;
const STICK_DEADZONE = 0.08;
const MOVE_ZONE_FRACTION = 0.44;
const DRAG_AIM_DEADZONE_PX = 4.5;
const HYBRID_ADS_HOLD_MS = 220;
const GRENADE_SWIPE_PX = 22;
const WEAPON_SWIPE_PX = 24;
const CENTER_TAP_MAX_MOVE_PX = 18;
const CENTER_TAP_MAX_MS = 230;
const CENTER_DOUBLE_TAP_MS = 320;
const CENTER_DOUBLE_TAP_DIST_PX = 72;

// Only auto-ADS on Halo 3 weapons with real optic scopes (never binoculars).
const SCOPED_WEAPONS = new Set([
  "battle_rifle",
  "covenant_carbine",
  "sniper_rifle",
  "beam_rifle",
  "magnum",
  "rocket_launcher",
  "spartan_laser",
  "fuel_rod_gun",
]);

const MELEE_WEAPONS = new Set([
  "energy_sword",
  "gravity_hammer",
]);

const GRENADE_TYPES = [
  { key: "frag", label: "FRAG" },
  { key: "plasma", label: "PLAS" },
  { key: "spike", label: "SPIKE" },
  { key: "fire", label: "FIRE" },
];

const SHORT_WEAPON_NAMES = {
  assault_rifle: "AR",
  battle_rifle: "BR",
  smg: "SMG",
  magnum: "MAGNUM",
  shotgun: "SHOTGUN",
  sniper_rifle: "SNIPER",
  rocket_launcher: "ROCKETS",
  spartan_laser: "LASER",
  plasma_pistol: "P. PISTOL",
  plasma_rifle: "P. RIFLE",
  needler: "NEEDLER",
  covenant_carbine: "CARBINE",
  beam_rifle: "BEAM",
  energy_sword: "SWORD",
  gravity_hammer: "HAMMER",
  spiker: "SPIKER",
  mauler: "MAULER",
  brute_shot: "BRUTE SHOT",
  fuel_rod_gun: "FUEL ROD",
  sentinel_beam: "SENTINEL",
  flamethrower: "FLAMER",
  missile_pod: "MISSILES",
  plasma_cannon: "P. CANNON",
  machine_gun_turret: "TURRET",
};

const SVG = {
  fire: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M5 18L13 10M13 10L16 7C17.8 5.2 19.6 4.8 20 5C20.2 5.4 19.8 7.2 18 9L15 12M13 10L15 12M8.5 14.5L10.5 16.5" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 13H8M11 4V7M6 7L8 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity=".8"/></svg>`,
  hipFire: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M7 17L15 9C16.6 7.4 18.2 7 18.5 7.3C18.8 7.6 18.4 9.2 16.8 10.8L9 18.6Z" fill="currentColor"/><path d="M5 9H9M15 19V15" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" opacity=".75"/></svg>`,
  ads: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><circle cx="12" cy="12" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.5V7M12 17V21.5M2.5 12H7M17 12H21.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/></svg>`,
  jump: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M12 5L6.5 11.5H10V18.5H14V11.5H17.5L12 5Z" fill="currentColor"/></svg>`,
  crouch: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><circle cx="13.5" cy="6.5" r="2.1" fill="currentColor"/><path d="M8 18.5H17.5M9.5 15.5L12 11.5L15.5 13L14.5 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  boost: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M7 16L12 10L17 16M7 11L12 5L17 11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  reload: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M19 12A7 7 0 1 1 16.5 6.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M17 3.8V7.6H13.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  melee: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><path d="M18.5 5.5L11.5 12.5M18.5 5.5L16.2 12.2L12.8 13.8L10.2 11.2L11.8 7.8L18.5 5.5ZM9.5 12.5L11.5 14.5M8 14L5.5 16.5L7.5 18.5L10 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  grenade: `<svg viewBox="0 0 24 24" class="tc-ico" aria-hidden="true"><ellipse cx="12" cy="14" rx="5.2" ry="6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10 8V5.5H14V8M14 6.5H16.8L17.8 9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M7.5 14H16.5" stroke="currentColor" stroke-width="1.4" opacity=".65"/></svg>`,
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function haptic(ms = 8) {
  try { navigator.vibrate?.(ms); } catch {}
}

function cleanItemName(raw) {
  return String(raw || "")
    .replace(/_flip$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shortWeaponName(w) {
  if (!w) return "";
  if (w.id && SHORT_WEAPON_NAMES[w.id]) return SHORT_WEAPON_NAMES[w.id];
  const clean = cleanItemName(w.name || w.id || "").toUpperCase();
  return clean.length > 10 ? clean.slice(0, 10) : clean;
}

function weaponAmmoText(w) {
  if (!w) return "";
  if (w.uses_battery) {
    const pct = Math.round(clamp(w.battery ?? 1, 0, 1) * 100);
    return `${pct}%`;
  }
  const mag = Number.isFinite(w.mag) ? w.mag : 0;
  return w.infinite_reserve ? `${mag}` : `${mag}/${Math.max(0, w.reserve ?? 0)}`;
}

function promptLabel(prompt, mounted) {
  const text = (typeof prompt === "string" ? prompt : (prompt?.text || prompt?.label || "")).trim();
  if (!text) return mounted ? "EXIT" : "USE";

  let m = text.match(/^\[[^\]]+\]\s+Swap for\s+(.+)$/i);
  if (m) return `SWAP: ${cleanItemName(m[1]).toUpperCase()}`;

  m = text.match(/^\[[^\]]+\]\s+Pick up\s+(.+)$/i);
  if (m) return `PICK UP: ${cleanItemName(m[1]).toUpperCase()}`;

  m = text.match(/^\[[^\]]+\]\s+Board\s+(.+)$/i);
  if (m) return `BOARD ${cleanItemName(m[1]).toUpperCase()}`;

  m = text.match(/^\[[^\]]+\]\s+Flip\s+(.+)$/i);
  if (m) return `FLIP ${cleanItemName(m[1]).toUpperCase()}`;

  m = text.match(/^\[[^\]]+\]\s+(Drive|Operate|Ride)\s+(.+)$/i);
  if (m) {
    const role = m[1].toLowerCase();
    const verb = role === "operate" ? "GUNNER:" : role === "ride" ? "RIDE" : "DRIVE";
    return `${verb} ${cleanItemName(m[2]).toUpperCase()}`;
  }

  m = text.match(/^\[[^\]]+\]\s+Exit\s+([^[\n]+?)(?:\s{2,}\[|$)/i);
  if (m) {
    const veh = cleanItemName(m[1]).toUpperCase();
    return veh ? `EXIT ${veh}` : "EXIT";
  }

  const stripped = text.replace(/^\[[^\]]+\]\s*/, "").replace(/\s{2,}.*$/, "").trim();
  if (stripped) return stripped.toUpperCase();
  return mounted ? "EXIT" : "USE";
}

function dualPromptLabel(prompt) {
  const text = (typeof prompt === "string" ? prompt : (prompt?.text || prompt?.label || "")).trim();
  if (!text) return "DUAL";
  const m = text.match(/^\[[^\]]+\]\s+(?:Dual-?Wield|Swap dual-?wield for)\s+(.+)$/i);
  if (m) return `DUAL: ${cleanItemName(m[1]).toUpperCase()}`;
  return "DUAL";
}

const FIRE_MODE_LABELS = {
  hip: "HIP",
  ads: "1-TAP",
  auto: "AUTO",
};

export class TouchControls {
  constructor(app) {
    this.app = app;
    this.root = document.getElementById("touch-controls");
    this.rotateEl = document.getElementById("rotate-prompt");

    this.mode = "auto";      // "auto" | "on" | "off"
    this.fireMode = "hip";   // "hip" | "ads" (CODM 1-Tap ADS) | "auto" (CODM Simple Mode)
    this.adsMode = "hybrid"; // "hybrid" | "tap" | "hold"
    this.aimCurve = "accel"; // "accel" (CODM Speed Acceleration) | "fixed"
    this.gyroMode = "off";   // "off" | "scoped" | "always"
    this.sensitivity = 1.4;

    this.hasTouched = false;
    this.portraitDismissed = false;
    this.active = false;
    this.visible = false;

    this._moveTouchId = null;
    this._moveOrigin = { x: 0, y: 0 };

    this._lookTouchId = null;
    this._lookLast = { x: 0, y: 0, t: 0 };

    this._fireTouchId = null;
    this._fireStart = { x: 0, y: 0 };
    this._fireLast = { x: 0, y: 0, t: 0 };
    this._fireDragging = false;
    this._fireAutoZoomed = false;
    this._fireLeftTouchId = null;

    this._adsTouchId = null;
    this._adsStart = { x: 0, y: 0, t: 0 };
    this._adsLast = { x: 0, y: 0, t: 0 };
    this._adsDragging = false;
    this._adsEnteredByPress = false;
    this._secTouchId = null;
    this._pendingUnzoom = 0;

    this._nadeTouchId = null;
    this._nadeStart = { x: 0, y: 0 };
    this._nadeSwiped = false;

    this._dockTouchId = null;
    this._dockStartX = 0;

    this._tapTracks = new Map();
    this._lastTap = null;

    this._useTouchId = null;
    this._dualTouchId = null;
    this._boostTouchId = null;
    this._jumpTouchId = null;

    this._crouchOn = false;
    this._mounted = false;
    this._isDual = false;
    this._zoomed = false;
    this._weaponId = "";
    this._scoresOn = false;
    this._autoFireHeld = false;
    this._lastRedReticleAt = 0;
    this._smoothSpeed = 0;
    this._gyroBound = false;
    this._lastUiSig = "";

    this._buildDom();
    this._bindEvents();
    this.syncRotatePrompt();
  }

  _buildDom() {
    if (!this.root) return;
    this.root.innerHTML = `
      <div class="touch-top-bar" data-touch-ui="1">
        <button type="button" class="touch-pill" id="tc-pause" aria-label="Pause">MENU</button>
        <button type="button" class="touch-pill" id="tc-scores" aria-label="Scoreboard">SCORES</button>
        <button type="button" class="touch-pill" id="tc-fire-mode" aria-label="Switch CODM fire mode">HIP</button>
        <button type="button" class="touch-pill" id="tc-fs" aria-label="Fullscreen" hidden>FULL</button>
      </div>

      <div class="touch-stick-hint" id="tc-stick-hint" aria-hidden="true">
        <div class="touch-stick-knob-hint"></div>
      </div>
      <div class="touch-stick" id="tc-stick" hidden aria-hidden="true">
        <div class="touch-stick-knob" id="tc-stick-knob"></div>
      </div>

      <button type="button" class="touch-btn touch-fire-left" id="tc-fire-left" data-touch-ui="1" aria-label="Hip fire">
        ${SVG.hipFire}
      </button>

      <div class="touch-context" id="tc-context" data-touch-ui="1">
        <button type="button" class="touch-ctx-btn" id="tc-use" hidden>USE</button>
        <button type="button" class="touch-ctx-btn" id="tc-dual" hidden>DUAL</button>
        <button type="button" class="touch-ctx-btn equip" id="tc-equip" hidden>EQUIP</button>
      </div>

      <div class="touch-weapon-dock" id="tc-weapon-dock" data-touch-ui="1" aria-label="Weapons">
        <div class="touch-wpn-slot is-active" id="tc-wpn-primary">
          <span class="tc-wpn-name" id="tc-wpn-p-name">AR</span>
          <span class="tc-wpn-ammo" id="tc-wpn-p-ammo">32</span>
        </div>
        <button type="button" class="touch-wpn-slot" id="tc-swap" aria-label="Swap weapon or seat">
          <span class="tc-wpn-name" id="tc-wpn-s-name">SWAP</span>
          <span class="tc-wpn-ammo" id="tc-wpn-s-ammo"></span>
        </button>
      </div>

      <div class="touch-right-cluster" data-touch-ui="1">
        <button type="button" class="touch-btn touch-fire" id="tc-fire" aria-label="Fire and aim">
          ${SVG.fire}
          <span class="tc-sub" id="tc-fire-sub"></span>
        </button>
        <button type="button" class="touch-btn touch-zoom" id="tc-zoom" aria-label="ADS scope or secondary fire">
          ${SVG.ads}
          <span class="tc-sub" id="tc-zoom-sub">ADS</span>
        </button>
        <button type="button" class="touch-btn touch-jump" id="tc-jump" aria-label="Jump">
          ${SVG.jump}
        </button>
        <button type="button" class="touch-btn touch-melee" id="tc-melee" aria-label="Melee">
          ${SVG.melee}
        </button>
        <button type="button" class="touch-btn touch-grenade" id="tc-grenade" aria-label="Throw grenade or swipe to cycle">
          ${SVG.grenade}
          <span class="tc-badge" id="tc-nade-count">2</span>
        </button>
        <button type="button" class="touch-btn touch-nade-cycle" id="tc-nade-cycle" aria-label="Switch grenade type">↻</button>
        <button type="button" class="touch-btn touch-reload" id="tc-reload" aria-label="Reload">
          ${SVG.reload}
        </button>
        <button type="button" class="touch-btn touch-crouch" id="tc-crouch" aria-label="Crouch or boost">
          <span id="tc-crouch-ico">${SVG.crouch}</span>
        </button>
      </div>
    `;

    this.el = {
      stickHint: document.getElementById("tc-stick-hint"),
      stick: document.getElementById("tc-stick"),
      knob: document.getElementById("tc-stick-knob"),
      pause: document.getElementById("tc-pause"),
      scores: document.getElementById("tc-scores"),
      fireMode: document.getElementById("tc-fire-mode"),
      fs: document.getElementById("tc-fs"),
      fire: document.getElementById("tc-fire"),
      fireSub: document.getElementById("tc-fire-sub"),
      fireLeft: document.getElementById("tc-fire-left"),
      zoom: document.getElementById("tc-zoom"),
      zoomSub: document.getElementById("tc-zoom-sub"),
      jump: document.getElementById("tc-jump"),
      melee: document.getElementById("tc-melee"),
      grenade: document.getElementById("tc-grenade"),
      nadeCount: document.getElementById("tc-nade-count"),
      nadeCycle: document.getElementById("tc-nade-cycle"),
      reload: document.getElementById("tc-reload"),
      swap: document.getElementById("tc-swap"),
      weaponDock: document.getElementById("tc-weapon-dock"),
      wpnPrimary: document.getElementById("tc-wpn-primary"),
      wpnPName: document.getElementById("tc-wpn-p-name"),
      wpnPAmmo: document.getElementById("tc-wpn-p-ammo"),
      wpnSName: document.getElementById("tc-wpn-s-name"),
      wpnSAmmo: document.getElementById("tc-wpn-s-ammo"),
      crouch: document.getElementById("tc-crouch"),
      crouchIco: document.getElementById("tc-crouch-ico"),
      use: document.getElementById("tc-use"),
      dual: document.getElementById("tc-dual"),
      equip: document.getElementById("tc-equip"),
    };

    if (this.rotateEl) {
      const dismiss = document.getElementById("rotate-dismiss");
      const enter = document.getElementById("rotate-enter");
      if (dismiss) {
        dismiss.onclick = () => {
          this.portraitDismissed = true;
          this.syncRotatePrompt();
        };
      }
      if (enter) {
        enter.onclick = async () => {
          this.app.audio?.unlock?.();
          await this.app.enterFullscreen?.();
          try { await screen.orientation?.lock?.("landscape"); } catch {}
          this.syncRotatePrompt();
        };
      }
    }
  }

  _shouldEnable() {
    if (this.mode === "off") return false;
    if (this.mode === "on") return true;
    if (this.app.input?.usingPad) return false;
    return this.hasTouched || isTouchDevice();
  }

  setConfig({ mode, sensitivity, fireMode, adsMode, aimCurve, gyroMode, requestGyroPermission } = {}) {
    if (mode === "auto" || mode === "on" || mode === "off") this.mode = mode;
    if (Number.isFinite(sensitivity)) this.sensitivity = clamp(sensitivity, 0.3, 3.5);
    if (fireMode === "hip" || fireMode === "ads" || fireMode === "auto") this.fireMode = fireMode;
    if (adsMode === "hybrid" || adsMode === "tap" || adsMode === "hold") this.adsMode = adsMode;
    if (aimCurve === "accel" || aimCurve === "fixed") this.aimCurve = aimCurve;
    if (gyroMode === "off" || gyroMode === "scoped" || gyroMode === "always") {
      this.gyroMode = gyroMode;
      this._syncGyroListener(Boolean(requestGyroPermission));
    }
    this._syncFireModeBadge();
    this._syncVisibility();
  }

  _syncFireModeBadge() {
    if (this.el?.fireMode) {
      this.el.fireMode.textContent = FIRE_MODE_LABELS[this.fireMode] || "HIP";
      this.el.fireMode.classList.toggle("is-on", this.fireMode !== "hip");
    }
    if (this.el?.fireSub) {
      this.el.fireSub.textContent = this.fireMode === "ads" ? "ADS" : this.fireMode === "auto" ? "AUTO" : "";
    }
  }

  _syncGyroListener(requestPermission = false) {
    if (this.gyroMode === "off") return;
    if (requestPermission && typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
      DeviceMotionEvent.requestPermission().catch(() => {});
    }
    if (this._gyroBound || typeof window === "undefined") return;
    this._gyroBound = true;
    window.addEventListener("devicemotion", (e) => {
      if (!this.visible || this.gyroMode === "off") return;
      if (this.gyroMode === "scoped" && !this._zoomed) return;
      const rr = e.rotationRate;
      if (!rr) return;
      const dt = clamp((e.interval || 16.6) / 1000, 0.004, 0.05);
      // Map physical phone rotation rates cleanly to landscape yaw/pitch.
      const angle = window.screen?.orientation?.angle ?? window.orientation ?? 90;
      const sign = angle === 270 || angle === -90 ? -1 : 1;
      const yawDeg = (rr.alpha || 0) * dt * sign;
      const pitchDeg = (rr.beta || 0) * dt * sign;
      if (Math.abs(yawDeg) < 0.01 && Math.abs(pitchDeg) < 0.01) return;
      const gain = (this._zoomed ? 1.8 : 2.8) * this.sensitivity;
      this.app.input?.addTouchLook?.(-yawDeg * gain, -pitchDeg * gain);
    }, { passive: true });
  }

  syncRotatePrompt() {
    if (!this.rotateEl) return;
    const w = window.visualViewport?.width || window.innerWidth || 0;
    const h = window.visualViewport?.height || window.innerHeight || 0;
    const portraitPhone = (this.hasTouched || isTouchDevice()) && h > w && w <= 650;
    if (!portraitPhone) this.portraitDismissed = false;
    const show = portraitPhone && !this.portraitDismissed;
    if (this.rotateEl.hidden === show) this.rotateEl.hidden = !show;
    const enter = document.getElementById("rotate-enter");
    if (enter) enter.hidden = !this.app.fullscreenSupported?.();
  }

  _syncVisibility() {
    const enabled = this._shouldEnable();
    const gameplay = Boolean(
      enabled &&
      !this.app.inLobby &&
      !this.app.paused &&
      !this.app.arsenalOpen &&
      !this.app.appearance?.open &&
      !this.app.forge?.menu &&
      this.app.input?.gameplayActive
    );
    this.active = enabled;
    if (this.app.input) {
      this.app.input.touchActive = enabled && (this.hasTouched || isTouchDevice() || this.mode === "on");
    }
    if (this.visible !== gameplay) {
      this.visible = gameplay;
      if (this.root) this.root.hidden = !gameplay;
      if (!gameplay) this.resetInput();
      this.app.capturePrompt?.();
    }
    if (this.el?.fs) {
      const supported = Boolean(this.app.fullscreenSupported?.());
      if (this.el.fs.hidden === supported) this.el.fs.hidden = !supported;
      const isFs = Boolean(this.app.isFullscreen?.());
      this.el.fs.classList.toggle("is-on", isFs);
      this.el.fs.textContent = isFs ? "EXIT FS" : "FULL";
    }
    this._syncFireModeBadge();
  }

  _requestUnzoom() {
    if (this._zoomed) {
      this._pendingUnzoom = 3;
      this.app.input?.pulseTouchZoom?.();
    }
  }

  resetInput() {
    this._moveTouchId = null;
    this._lookTouchId = null;
    this._fireTouchId = null;
    this._fireDragging = false;
    this._fireAutoZoomed = false;
    this._fireLeftTouchId = null;
    this._adsTouchId = null;
    this._adsDragging = false;
    this._adsEnteredByPress = false;
    this._secTouchId = null;
    this._pendingUnzoom = 0;
    this._nadeTouchId = null;
    this._dockTouchId = null;
    this._tapTracks.clear();
    this._lastTap = null;
    this._useTouchId = null;
    this._dualTouchId = null;
    this._boostTouchId = null;
    this._jumpTouchId = null;
    this._crouchOn = false;
    this._scoresOn = false;
    this._autoFireHeld = false;
    this._smoothSpeed = 0;
    if (this.el?.stick) this.el.stick.hidden = true;
    if (this.el?.stickHint) this.el.stickHint.classList.remove("is-hidden");
    for (const key of ["fire", "fireLeft", "zoom", "jump", "melee", "grenade", "reload", "swap", "crouch", "use", "dual", "equip", "scores"]) {
      this.el?.[key]?.classList.remove("is-pressed", "is-on");
    }
    this.app.input?.clearTouchState?.();
  }

  // Call of Duty: Mobile Speed Acceleration vs Fixed Speed look curve.
  // Halo 3's sim_player_look_step already scales sensitivity authentically by
  // weapon zoom magnification and the user's Zoom multiplier setting.
  _lookDelta(dx, dy, dtMs = 16.6) {
    if (!dx && !dy) return;
    let curveMult = 1.0;
    if (this.aimCurve === "accel") {
      const dist = Math.hypot(dx, dy);
      const speed = dist / clamp(dtMs, 4, 60); // px / ms
      this._smoothSpeed = this._smoothSpeed * 0.45 + speed * 0.55;
      // Slow micro-tracking stays ultra-steady (~0.84x); fast flick ramps cleanly up to ~2.3x.
      const t = clamp((this._smoothSpeed - 0.25) / 1.35, 0, 1);
      curveMult = 0.84 + t * t * 1.46;
    }
    const scale = 2.05 * this.sensitivity * curveMult;
    this.app.input?.addTouchLook?.(dx * scale, dy * scale);
  }

  _updateStick(clientX, clientY) {
    const dx = clientX - this._moveOrigin.x;
    const dy = clientY - this._moveOrigin.y;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, STICK_RADIUS);
    const nx = dist > 0.001 ? (dx / dist) * (clamped / STICK_RADIUS) : 0;
    const ny = dist > 0.001 ? (dy / dist) * (clamped / STICK_RADIUS) : 0;
    const mag = Math.hypot(nx, ny);
    let outX = 0, outY = 0;
    if (mag > STICK_DEADZONE) {
      const scaled = (mag - STICK_DEADZONE) / (1 - STICK_DEADZONE);
      outX = (nx / mag) * scaled;
      outY = (ny / mag) * scaled;
    }
    if (this.el?.knob) {
      this.el.knob.style.transform = `translate3d(${(nx * STICK_RADIUS).toFixed(1)}px, ${(ny * STICK_RADIUS).toFixed(1)}px, 0)`;
    }
    this.app.input?.setTouchMove?.(-outY, outX);
  }

  _bindEvents() {
    if (!this.root) return;

    const markTouch = () => {
      if (!this.hasTouched) {
        this.hasTouched = true;
        this.syncRotatePrompt();
      }
      if (this.app.input) {
        this.app.input.usingPad = false;
        this.app.input._lastTouchAt = performance.now();
      }
      this.app.audio?.unlock?.();
      this._syncVisibility();
    };

    window.addEventListener("touchstart", markTouch, { passive: true, capture: true });
    window.addEventListener("touchend", () => {
      if (this.app.input) this.app.input._lastTouchAt = performance.now();
      this.app.audio?.unlock?.();
    }, { passive: true, capture: true });

    const yieldToDesktop = () => {
      if (this.mode !== "auto" || isTouchDevice() || !this.hasTouched) return;
      this.hasTouched = false;
      this._syncVisibility();
    };
    window.addEventListener("keydown", yieldToDesktop, { passive: true, capture: true });
    window.addEventListener("mousedown", () => {
      if (performance.now() - (this.app.input?._lastTouchAt || 0) < 800) return;
      yieldToDesktop();
    }, { passive: true, capture: true });

    const onResize = () => {
      this.syncRotatePrompt();
      this._syncVisibility();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", () => setTimeout(onResize, 60));
    window.visualViewport?.addEventListener("resize", onResize);

    const stop = e => {
      e.preventDefault();
      e.stopPropagation();
    };

    // --- Play-surface touch handlers (left floating stick + right CODM look pad + double-tap anywhere to jump) ---
    this.root.addEventListener("touchstart", (e) => {
      if (!this.visible) return;
      if (e.target.closest("[data-touch-ui]")) return;
      stop(e);
      markTouch();
      const vw = window.visualViewport?.width || window.innerWidth || 1;
      const vh = window.visualViewport?.height || window.innerHeight || 1;
      const now = performance.now();
      for (const t of e.changedTouches) {
        if (!this.root.classList.contains("is-dead")) {
          this._tapTracks.set(t.identifier, { x: t.clientX, y: t.clientY, t: now, moved: false });
        }
        if (t.clientX < vw * MOVE_ZONE_FRACTION && this._moveTouchId === null) {
          this._moveTouchId = t.identifier;
          const ox = clamp(t.clientX, STICK_RADIUS + 14, vw * MOVE_ZONE_FRACTION - 16);
          const oy = clamp(t.clientY, STICK_RADIUS + 14, vh - STICK_RADIUS - 14);
          this._moveOrigin = { x: ox, y: oy };
          if (this.el.stick) {
            this.el.stick.hidden = false;
            this.el.stick.style.left = `${ox}px`;
            this.el.stick.style.top = `${oy}px`;
          }
          this.el.stickHint?.classList.add("is-hidden");
          this._updateStick(t.clientX, t.clientY);
        } else if (this._lookTouchId === null) {
          this._lookTouchId = t.identifier;
          this._smoothSpeed = 0;
          this._lookLast = { x: t.clientX, y: t.clientY, t: now };
        }
      }
    }, { passive: false });

    this.root.addEventListener("touchmove", (e) => {
      if (!this.visible) return;
      let handled = false;
      const now = performance.now();
      for (const t of e.changedTouches) {
        const tap = this._tapTracks.get(t.identifier);
        if (tap && !tap.moved) {
          if (Math.hypot(t.clientX - tap.x, t.clientY - tap.y) >= CENTER_TAP_MAX_MOVE_PX) {
            tap.moved = true;
          }
        }
        if (t.identifier === this._moveTouchId) {
          this._updateStick(t.clientX, t.clientY);
          handled = true;
        } else if (t.identifier === this._lookTouchId) {
          this._lookDelta(t.clientX - this._lookLast.x, t.clientY - this._lookLast.y, now - this._lookLast.t);
          this._lookLast = { x: t.clientX, y: t.clientY, t: now };
          handled = true;
        } else if (t.identifier === this._fireTouchId) {
          // CODM tap-stabilized drag-to-aim while holding FIRE.
          if (!this._fireDragging) {
            const d0 = Math.hypot(t.clientX - this._fireStart.x, t.clientY - this._fireStart.y);
            if (d0 >= DRAG_AIM_DEADZONE_PX) {
              this._fireDragging = true;
              const keep = (d0 - DRAG_AIM_DEADZONE_PX) / d0;
              this._lookDelta((t.clientX - this._fireStart.x) * keep, (t.clientY - this._fireStart.y) * keep, now - this._fireLast.t);
              this._fireLast = { x: t.clientX, y: t.clientY, t: now };
            }
          } else {
            this._lookDelta(t.clientX - this._fireLast.x, t.clientY - this._fireLast.y, now - this._fireLast.t);
            this._fireLast = { x: t.clientX, y: t.clientY, t: now };
          }
          handled = true;
        } else if (t.identifier === this._adsTouchId || t.identifier === this._secTouchId) {
          // CODM drag-to-aim while holding ADS / L-FIRE button!
          if (!this._adsDragging) {
            const d0 = Math.hypot(t.clientX - this._adsStart.x, t.clientY - this._adsStart.y);
            if (d0 >= DRAG_AIM_DEADZONE_PX) {
              this._adsDragging = true;
              const keep = (d0 - DRAG_AIM_DEADZONE_PX) / d0;
              this._lookDelta((t.clientX - this._adsStart.x) * keep, (t.clientY - this._adsStart.y) * keep, now - this._adsLast.t);
              this._adsLast = { x: t.clientX, y: t.clientY, t: now };
            }
          } else {
            this._lookDelta(t.clientX - this._adsLast.x, t.clientY - this._adsLast.y, now - this._adsLast.t);
            this._adsLast = { x: t.clientX, y: t.clientY, t: now };
          }
          handled = true;
        } else if (t.identifier === this._nadeTouchId) {
          // CODM swipe left/right on Grenade button to cycle grenade type!
          const dx = t.clientX - this._nadeStart.x;
          if (!this._nadeSwiped && Math.abs(dx) >= GRENADE_SWIPE_PX) {
            this._nadeSwiped = true;
            haptic(8);
            this.app.input?.pulseSwitchGrenade?.(dx > 0 ? 1 : -1);
          }
          handled = true;
        } else if (t.identifier === this._dockTouchId) {
          const dx = t.clientX - this._dockStartX;
          if (Math.abs(dx) >= WEAPON_SWIPE_PX) {
            this._dockTouchId = null;
            haptic(8);
            this.app.input?.pulseTouchButton?.(BTN.SWAP_WEAPON);
          }
          handled = true;
        }
      }
      if (handled) e.preventDefault();
    }, { passive: false });

    const endTouch = (e) => {
      const now = performance.now();
      for (const t of e.changedTouches) {
        const tap = this._tapTracks.get(t.identifier);
        if (tap) {
          this._tapTracks.delete(t.identifier);
          if (
            e.type === "touchend" &&
            !tap.moved &&
            (now - tap.t) <= CENTER_TAP_MAX_MS &&
            !this.root.classList.contains("is-dead")
          ) {
            const prev = this._lastTap;
            if (
              prev &&
              (now - prev.t) <= CENTER_DOUBLE_TAP_MS &&
              Math.hypot(t.clientX - prev.x, t.clientY - prev.y) <= CENTER_DOUBLE_TAP_DIST_PX
            ) {
              this._lastTap = null;
              haptic(8);
              this.app.input?.pulseTouchButton?.(BTN.JUMP);
              this.el.jump?.classList.add("is-pressed");
              setTimeout(() => this.el.jump?.classList.remove("is-pressed"), 110);
            } else {
              this._lastTap = { x: t.clientX, y: t.clientY, t: now };
            }
          }
        }
        if (t.identifier === this._moveTouchId) {
          this._moveTouchId = null;
          if (this.el.stick) this.el.stick.hidden = true;
          if (this.el.knob) this.el.knob.style.transform = "translate3d(0,0,0)";
          this.el.stickHint?.classList.remove("is-hidden");
          this.app.input?.setTouchMove?.(0, 0);
        }
        if (t.identifier === this._lookTouchId) {
          this._lookTouchId = null;
        }
        if (t.identifier === this._fireTouchId) {
          this._fireTouchId = null;
          this._fireDragging = false;
          this.el.fire?.classList.remove("is-pressed");
          if (this._fireAutoZoomed) {
            this._fireAutoZoomed = false;
            this._requestUnzoom();
          }
          this._syncFire();
        }
        if (t.identifier === this._fireLeftTouchId) {
          this._fireLeftTouchId = null;
          this.el.fireLeft?.classList.remove("is-pressed");
          this._syncFire();
        }
        if (t.identifier === this._adsTouchId) {
          const heldMs = now - this._adsStart.t;
          const wasDrag = this._adsDragging;
          const entered = this._adsEnteredByPress;
          this._adsTouchId = null;
          this._adsDragging = false;
          this._adsEnteredByPress = false;
          this.el.zoom?.classList.remove("is-pressed");
          if (this.adsMode === "hold") {
            this._requestUnzoom();
          } else if (this.adsMode === "hybrid") {
            if (heldMs >= HYBRID_ADS_HOLD_MS || wasDrag) {
              this._requestUnzoom();
            } else if (!entered) {
              // Quick tap while already scoped cycles zoom / un-scopes cleanly.
              this.app.input?.pulseTouchZoom?.();
            }
          }
        }
        if (t.identifier === this._secTouchId) {
          this._secTouchId = null;
          this._adsDragging = false;
          this.el.zoom?.classList.remove("is-pressed");
          this.app.input?.setTouchSecondary?.(false);
        }
        if (t.identifier === this._nadeTouchId) {
          const swiped = this._nadeSwiped;
          this._nadeTouchId = null;
          this._nadeSwiped = false;
          this.el.grenade?.classList.remove("is-pressed");
          if (!swiped) {
            haptic(10);
            this.app.input?.pulseTouchButton?.(BTN.THROW_GRENADE);
          }
        }
        if (t.identifier === this._dockTouchId) {
          this._dockTouchId = null;
        }
        if (t.identifier === this._jumpTouchId) {
          this._jumpTouchId = null;
          this.el.jump?.classList.remove("is-pressed");
          this.app.input?.setTouchButton?.(BTN.JUMP, false);
        }
        if (t.identifier === this._boostTouchId) {
          this._boostTouchId = null;
          this.el.crouch?.classList.remove("is-pressed");
          this.app.input?.setTouchButton?.(BTN.BOOST, false);
        }
        if (t.identifier === this._useTouchId) {
          this._useTouchId = null;
          this.el.use?.classList.remove("is-pressed");
          this.app.input?.setTouchAction?.(0, false);
        }
        if (t.identifier === this._dualTouchId) {
          this._dualTouchId = null;
          this.el.dual?.classList.remove("is-pressed");
          this.app.input?.setTouchAction?.(1, false);
        }
      }
    };
    window.addEventListener("touchend", endTouch, { passive: true });
    window.addEventListener("touchcancel", endTouch, { passive: true });

    // --- Right Primary FIRE (supports CODM 1-Tap ADS + tap-stabilized drag-to-aim) ---
    this.el.fire.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._fireTouchId !== null) return;
      this._fireTouchId = t.identifier;
      this._fireStart = { x: t.clientX, y: t.clientY };
      this._fireLast = { x: t.clientX, y: t.clientY, t: performance.now() };
      this._fireDragging = false;
      this._fireAutoZoomed = false;
      this.el.fire.classList.add("is-pressed");
      haptic(8);
      if (
        this.fireMode === "ads" &&
        !this._mounted &&
        !this._isDual &&
        !this._zoomed &&
        SCOPED_WEAPONS.has(this._weaponId)
      ) {
        this._pendingUnzoom = 0;
        this._fireAutoZoomed = true;
        this.app.input?.pulseTouchZoom?.();
      }
      this._syncFire(true);
    }, { passive: false });

    // --- Left Dedicated Hip-Fire Button (CODM upper-left fire) ---
    this.el.fireLeft.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._fireLeftTouchId !== null) return;
      this._fireLeftTouchId = t.identifier;
      this.el.fireLeft.classList.add("is-pressed");
      haptic(8);
      this._syncFire(true);
    }, { passive: false });

    // --- CODM Hybrid ADS / Scope Button (Tap to toggle, OR Hold + Drag-to-Aim!) ---
    this.el.zoom.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t) return;
      const now = performance.now();
      if (this._isDual || this._mounted) {
        if (this._secTouchId !== null) return;
        this._secTouchId = t.identifier;
        this._adsStart = { x: t.clientX, y: t.clientY, t: now };
        this._adsLast = { x: t.clientX, y: t.clientY, t: now };
        this._adsDragging = false;
        this.el.zoom.classList.add("is-pressed");
        haptic(6);
        this.app.input?.setTouchSecondary?.(true);
        return;
      }
      if (this._adsTouchId !== null) return;
      this._adsTouchId = t.identifier;
      this._adsStart = { x: t.clientX, y: t.clientY, t: now };
      this._adsLast = { x: t.clientX, y: t.clientY, t: now };
      this._adsDragging = false;
      this._pendingUnzoom = 0;
      this.el.zoom.classList.add("is-pressed");
      haptic(6);
      if (this.adsMode === "tap") {
        this._adsEnteredByPress = !this._zoomed;
        this.app.input?.pulseTouchZoom?.();
      } else {
        // Hybrid or Hold: zoom immediately if not already scoped.
        this._adsEnteredByPress = !this._zoomed;
        if (!this._zoomed) this.app.input?.pulseTouchZoom?.();
      }
    }, { passive: false });

    // --- JUMP (hold + edge) ---
    this.el.jump.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._jumpTouchId !== null) return;
      this._jumpTouchId = t.identifier;
      this.el.jump.classList.add("is-pressed");
      haptic(6);
      this.app.input?.setTouchButton?.(BTN.JUMP, true);
    }, { passive: false });

    // --- GRENADE (CODM Tap to Throw, Swipe Left/Right to Cycle Type!) ---
    this.el.grenade.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._nadeTouchId !== null) return;
      this._nadeTouchId = t.identifier;
      this._nadeStart = { x: t.clientX, y: t.clientY };
      this._nadeSwiped = false;
      this.el.grenade.classList.add("is-pressed");
    }, { passive: false });

    // --- Tap buttons: MELEE, NADE CYCLE, RELOAD, SWAP, EQUIP ---
    const bindPulse = (el, fn) => {
      el.addEventListener("touchstart", (e) => {
        stop(e);
        markTouch();
        haptic(8);
        el.classList.add("is-pressed");
        setTimeout(() => el.classList.remove("is-pressed"), 120);
        fn();
      }, { passive: false });
    };
    bindPulse(this.el.melee, () => this.app.input?.pulseTouchButton?.(BTN.MELEE));
    bindPulse(this.el.nadeCycle, () => this.app.input?.pulseSwitchGrenade?.(1));
    bindPulse(this.el.reload, () => this.app.input?.pulseTouchButton?.(BTN.RELOAD));
    bindPulse(this.el.swap, () => this.app.input?.pulseTouchButton?.(BTN.SWAP_WEAPON));
    bindPulse(this.el.equip, () => this.app.input?.pulseTouchButton?.(BTN.USE_EQUIPMENT));

    // Swipe across the CODM bottom weapon dock also swaps weapon!
    this.el.weaponDock.addEventListener("touchstart", (e) => {
      if (e.target.closest("#tc-swap")) return;
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t) return;
      this._dockTouchId = t.identifier;
      this._dockStartX = t.clientX;
    }, { passive: false });

    // --- CROUCH (tap toggle on foot) / BOOST (hold in vehicle) ---
    this.el.crouch.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      haptic(6);
      if (this._mounted) {
        const t = e.changedTouches[0];
        if (!t || this._boostTouchId !== null) return;
        this._boostTouchId = t.identifier;
        this.el.crouch.classList.add("is-pressed");
        this.app.input?.setTouchButton?.(BTN.BOOST, true);
      } else {
        this._crouchOn = !this._crouchOn;
        this.el.crouch.classList.toggle("is-on", this._crouchOn);
        this.app.input?.setTouchCrouch?.(this._crouchOn);
      }
    }, { passive: false });

    // --- Context USE (E hold-compatible) & DUAL (V hold-compatible) ---
    this.el.use.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._useTouchId !== null) return;
      this._useTouchId = t.identifier;
      this.el.use.classList.add("is-pressed");
      haptic(8);
      this.app.input?.setTouchAction?.(0, true);
    }, { passive: false });

    this.el.dual.addEventListener("touchstart", (e) => {
      stop(e);
      markTouch();
      const t = e.changedTouches[0];
      if (!t || this._dualTouchId !== null) return;
      this._dualTouchId = t.identifier;
      this.el.dual.classList.add("is-pressed");
      haptic(8);
      this.app.input?.setTouchAction?.(1, true);
    }, { passive: false });

    // --- Top utility bar: PAUSE, SCOREBOARD, CODM FIRE MODE QUICK-TOGGLE, FULLSCREEN ---
    this.el.pause.addEventListener("click", (e) => {
      stop(e);
      markTouch();
      this.app.setPaused?.(true);
    });
    this.el.scores.addEventListener("click", (e) => {
      stop(e);
      markTouch();
      this._scoresOn = !this._scoresOn;
      this.el.scores.classList.toggle("is-on", this._scoresOn);
      this.app.input?.setTouchScoreboard?.(this._scoresOn);
    });
    this.el.fireMode.addEventListener("click", (e) => {
      stop(e);
      markTouch();
      const order = ["hip", "ads", "auto"];
      const next = order[(order.indexOf(this.fireMode) + 1) % order.length];
      this.fireMode = next;
      const sel = document.getElementById("touch-fire-mode");
      if (sel) {
        sel.value = next;
        sel.dispatchEvent(new Event("change"));
      } else {
        this._syncFireModeBadge();
      }
    });
    this.el.fs.addEventListener("click", async (e) => {
      stop(e);
      markTouch();
      await this.app.toggleFullscreen?.();
      if (this.app.isFullscreen?.()) {
        try { await screen.orientation?.lock?.("landscape"); } catch {}
      }
      this._syncVisibility();
    });
  }

  _syncFire(edge = false) {
    const manual = this._fireTouchId !== null || this._fireLeftTouchId !== null;
    const held = manual || this._autoFireHeld;
    this.app.input?.setTouchFire?.(held, edge);
  }

  update(hud, { isDual = false, mounted = false, observing = false } = {}) {
    this._syncVisibility();
    if (!this.visible) return;

    this._isDual = Boolean(isDual);
    this._mounted = Boolean(mounted);
    const zoomed = (hud?.zoom_level ?? -1) >= 0;
    this._zoomed = zoomed;
    const wpn = hud?.weapon || null;
    const sec = hud?.secondary || null;
    this._weaponId = wpn?.id || "";

    // Complete deterministic un-zoom across 1x and 2x (Sniper/Beam) scopes.
    if (this._pendingUnzoom > 0) {
      if (!zoomed) {
        this._pendingUnzoom = 0;
      } else {
        this._pendingUnzoom -= 1;
        this.app.input?.pulseTouchZoom?.();
      }
    }

    if (observing && this._crouchOn) {
      this._crouchOn = false;
      this.app.input?.setTouchCrouch?.(false);
    }

    // CODM Simple Mode (Auto-Fire) driven by Halo 3's authentic red reticle.
    const now = performance.now();
    const wantAutoFire =
      this.fireMode === "auto" &&
      !observing &&
      !mounted &&
      !MELEE_WEAPONS.has(this._weaponId) &&
      Boolean(hud?.red_reticle) &&
      !hud?.friendly_reticle;
    if (wantAutoFire) this._lastRedReticleAt = now;
    const nextAuto =
      this.fireMode === "auto" &&
      !observing &&
      !mounted &&
      !hud?.friendly_reticle &&
      (wantAutoFire || (this._autoFireHeld && (now - this._lastRedReticleAt) < 95));
    if (nextAuto !== this._autoFireHeld) {
      const rising = nextAuto && !this._autoFireHeld;
      this._autoFireHeld = nextAuto;
      this._syncFire(rising);
    }

    const hasUse = Boolean(!observing && (hud?.pickup_prompt || mounted));
    const useLabel = hasUse ? promptLabel(hud?.pickup_prompt, mounted) : "";
    const hasDual = Boolean(!observing && hud?.dual_prompt);
    const dualLabel = hasDual ? dualPromptLabel(hud?.dual_prompt) : "";
    const rawEquip = typeof hud?.equipment === "string"
      ? hud.equipment
      : (hud?.equipment?.id || hud?.player?.equipment_id || hud?.equipment_id || "");
    const equipName = typeof hud?.equipment === "object" && hud?.equipment?.name
      ? cleanItemName(hud.equipment.name).toUpperCase()
      : rawEquip ? cleanItemName(rawEquip).toUpperCase() : "";
    const hasEquip = Boolean(!observing && rawEquip && rawEquip !== "none");
    const zoomLabel = mounted ? "ALT" : isDual ? "L-FIRE" : "ADS";
    const pName = mounted ? "VEHICLE" : (shortWeaponName(wpn) || "PRIMARY");
    const pAmmo = mounted ? "" : weaponAmmoText(wpn);
    const sName = mounted ? "SEAT" : (sec ? shortWeaponName(sec) : "SWAP");
    const sAmmo = mounted ? "" : (sec ? weaponAmmoText(sec) : "");
    const gIdx = clamp(hud?.active_grenade ?? 0, 0, GRENADE_TYPES.length - 1);
    const gCount = Array.isArray(hud?.grenades) ? Math.max(0, hud.grenades[gIdx] ?? 0) : 0;
    const gKey = GRENADE_TYPES[gIdx].key;
    const lowAmmo = Boolean(
      !observing && !mounted && wpn && !wpn.uses_battery && wpn.mag_max > 0 &&
      wpn.mag <= Math.max(1, Math.floor(wpn.mag_max * 0.25)) &&
      (wpn.reserve > 0 || wpn.infinite_reserve)
    );
    const meleeHot = Boolean(!observing && !mounted && (MELEE_WEAPONS.has(this._weaponId) || (hud?.red_reticle && !hud?.friendly_reticle)));

    const sig = `${observing ? 1 : 0}|${mounted ? 1 : 0}|${hasUse ? 1 : 0}|${useLabel}|${hasDual ? 1 : 0}|${dualLabel}|${hasEquip ? 1 : 0}|${equipName}|${zoomLabel}|${zoomed ? 1 : 0}|${pName}|${pAmmo}|${sName}|${sAmmo}|${gKey}|${gCount}|${lowAmmo ? 1 : 0}|${meleeHot ? 1 : 0}|${this._crouchOn ? 1 : 0}|${this._autoFireHeld ? 1 : 0}`;
    if (sig === this._lastUiSig) return;
    this._lastUiSig = sig;

    this.root.classList.toggle("is-dead", Boolean(observing));
    this.el.use.hidden = !hasUse;
    if (hasUse && this.el.use.textContent !== useLabel) this.el.use.textContent = useLabel;
    this.el.dual.hidden = !hasDual;
    if (hasDual && this.el.dual.textContent !== dualLabel) this.el.dual.textContent = dualLabel;
    this.el.equip.hidden = !hasEquip;
    if (hasEquip) {
      const eqLabel = equipName ? `USE: ${equipName}` : "EQUIP";
      if (this.el.equip.textContent !== eqLabel) this.el.equip.textContent = eqLabel;
    }
    if (this.el.zoomSub && this.el.zoomSub.textContent !== zoomLabel) this.el.zoomSub.textContent = zoomLabel;
    this.el.zoom.classList.toggle("is-on", !mounted && !isDual && zoomed);
    this.el.fire.classList.toggle("is-auto-firing", this._autoFireHeld);

    this.el.wpnPrimary.hidden = mounted;
    if (this.el.wpnPName.textContent !== pName) this.el.wpnPName.textContent = pName;
    if (this.el.wpnPAmmo.textContent !== pAmmo) this.el.wpnPAmmo.textContent = pAmmo;
    if (this.el.wpnSName.textContent !== sName) this.el.wpnSName.textContent = sName;
    if (this.el.wpnSAmmo.textContent !== sAmmo) this.el.wpnSAmmo.textContent = sAmmo;

    this.el.grenade.dataset.nade = gKey;
    if (this.el.nadeCount) this.el.nadeCount.textContent = String(gCount);
    this.el.grenade.classList.toggle("is-empty", gCount === 0);

    this.el.reload.classList.toggle("is-low-ammo", lowAmmo);
    this.el.melee.classList.toggle("is-hot", meleeHot);

    if (this.el.crouchIco) {
      const nextIco = mounted ? SVG.boost : SVG.crouch;
      if (this.el.crouchIco.dataset.kind !== (mounted ? "boost" : "crouch")) {
        this.el.crouchIco.dataset.kind = mounted ? "boost" : "crouch";
        this.el.crouchIco.innerHTML = nextIco;
      }
    }
    this.el.crouch.classList.toggle("is-on", !mounted && this._crouchOn);
  }
}
