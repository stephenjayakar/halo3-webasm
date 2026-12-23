// Gamepad API 'standard' slots -> XINPUT_GAMEPAD.wButtons. Triggers are
// separate unsigned bytes. The game handles thresholds and profile selection.
const GAMEPAD_BUTTONS = ["LT","RT","D-pad up","D-pad down","D-pad left","D-pad right","Start","Back","LS","RS","A","B","X","Y","LB","RB"];
const XINPUT = [0x1000,0x2000,0x4000,0x8000,0x100,0x200,0,0,0x20,0x10,0x40,0x80,1,2,4,8];
const triggerByte = b => Math.round(255 * (b?.value ?? Number(!!b?.pressed)));
const stickWord = n => Math.round(n < 0 ? n * 32768 : n * 32767);

export const BTN = {
  FIRE_PRIMARY: 1 << 0,
  FIRE_SECONDARY: 1 << 1,
  JUMP: 1 << 2,
  CROUCH: 1 << 3,
  MELEE: 1 << 4,
  THROW_GRENADE: 1 << 5,
  RELOAD: 1 << 6,
  SWAP_WEAPON: 1 << 7,
  INTERACT_PICKUP: 1 << 8,
  USE_EQUIPMENT: 1 << 9,
  ZOOM: 1 << 10,
  DUAL_WIELD_PICKUP: 1 << 11,
  BOOST: 1 << 12,
  RELOAD_RIGHT: 1 << 13,
  RELOAD_LEFT: 1 << 14,
};

// An iframe's Permissions Policy can disable the Gamepad API even when the
// method exists. Keep keyboard and mouse input available in that case.
let denied=false;
export function readGamepads() {
  if (denied) return [];
  try { return navigator.getGamepads?.() ?? []; }
  catch (err) {
    if (err?.name==="SecurityError") denied=true;
    return [];
  }
}

export class InputController {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.keys = new Set();
    this.mouseButtons = 0;
    this.mouseLeft = false;
    this.mouseRight = false;
    this.primaryDownEdge = false;
    this.secondaryDownEdge = false;
    this.latchedButtons = 0;
    this.yaw = 0;
    this.pitch = 0;
    this.sensitivity = 1;
    this.rawDx = this.rawDy = 0;
    this.sim = null;
    this.invertY = false;
    this.switchGrenadeDelta = 0;
    this.pendingWeaponIdx = -1;
    this.pendingEquipIdx = -1;
    this.gameplayActive = false;
    this.pointerLocked = false;
    this.freeCursor = false;
    this.requestingLock = false;
    this.discardedMouseSamples = 0;
    this.layout = 0; // Recon
    this.sticks = 0;
    this.lookLevel = 2; // Profile levels are zero-based.
    this.zoomSpeed = this.vehicleSpeed = 1;
    this.invertStick = this.flightStick = false;
    this.keyActionStart = [null,null];
    this.padIndex = null;
    this.usingPad = false;
    this.padMilliseconds = 0;
    this.padStart = this.padScoreboard = false;
    this.touchActive = false;
    this._lastTouchAt = 0;
    this.touchMoveFwd = 0;
    this.touchMoveRight = 0;
    this.touchButtons = 0;
    this.touchLatched = 0;
    this.touchFirePrimary = false;
    this.touchFireEdge = false;
    this.touchFireSecondary = false;
    this.touchFireSecondaryEdge = false;
    this.touchZoomPulse = false;
    this.touchCrouch = false;
    this.touchActionStart = [null, null];
    this.touchActionHeld = [false, false];
    this.touchScoreboard = false;

    this._bind();
  }

  bindSimulation(sim) {
    this.sim = sim;
    this.applySettings();
  }

  applySettings() {
    this.sim?.sim_set_look_settings(this.sensitivity, this.invertY);
    this.sim?.sim_set_input_profile(this.layout ?? 0, this.sticks ?? 0, this.lookLevel ?? 2,
      this.zoomSpeed ?? 1, this.vehicleSpeed ?? 1, !!this.invertStick, !!this.flightStick);
    if (this.sim) {
      // e_input_action entries from input_abstraction_types.h. Drive prompts
      // from the same c_player_profile_interface table as the live controls.
      const name = action => GAMEPAD_BUTTONS[this.sim.sim_pad_binding(this.layout ?? 0,action)];
      this.padHints = {E:name(3), V:name(4), Tab:name(2), Q:name(5), F:name(5), H:"Back"};
    }
  }

  get controlHints() {
    return this.usingPad ? this.padHints : null;
  }

  _scoreboard() {
    this.callbacks?.onToggleScoreboard?.(
      !!this.padScoreboard || !!this.touchScoreboard || this.keys.has("KeyH") || this.keys.has("Backquote")
    );
  }

  clearTouchState() {
    this.touchMoveFwd = 0;
    this.touchMoveRight = 0;
    this.touchButtons = 0;
    this.touchLatched = 0;
    this.touchFirePrimary = false;
    this.touchFireEdge = false;
    this.touchFireSecondary = false;
    this.touchFireSecondaryEdge = false;
    this.touchZoomPulse = false;
    this.touchCrouch = false;
    this.touchActionStart.fill(null);
    this.touchActionHeld.fill(false);
    if (this.touchScoreboard) {
      this.touchScoreboard = false;
      this._scoreboard();
    }
  }

  setTouchMove(fwd, right) {
    this.touchMoveFwd = Math.max(-1, Math.min(1, Number(fwd) || 0));
    this.touchMoveRight = Math.max(-1, Math.min(1, Number(right) || 0));
    if (this.touchMoveFwd || this.touchMoveRight) this.usingPad = false;
  }

  addTouchLook(dx, dy) {
    if (!this.gameplayActive) return;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (dx || dy) {
      this.usingPad = false;
      this.rawDx += dx;
      this.rawDy += dy;
    }
  }

  setTouchFire(held, edge = false) {
    this.touchFirePrimary = !!held;
    if (edge) this.touchFireEdge = true;
    if (held) this.usingPad = false;
  }

  setTouchSecondary(held) {
    if (held && !this.touchFireSecondary) this.touchFireSecondaryEdge = true;
    this.touchFireSecondary = !!held;
    if (held) this.usingPad = false;
  }

  pulseTouchZoom() {
    this.touchZoomPulse = true;
    this.usingPad = false;
  }

  setTouchButton(bit, held) {
    if (held) {
      this.touchButtons |= bit;
      this.touchLatched |= bit;
      this.usingPad = false;
    } else {
      this.touchButtons &= ~bit;
    }
  }

  pulseTouchButton(bit) {
    this.touchLatched |= bit;
    this.usingPad = false;
  }

  setTouchCrouch(active) {
    this.touchCrouch = !!active;
    if (active) this.usingPad = false;
  }

  setTouchAction(slot, held) {
    if (slot !== 0 && slot !== 1) return;
    if (held) {
      if (!this.touchActionHeld[slot]) this.touchActionStart[slot] = performance.now();
      this.touchActionHeld[slot] = true;
      this.usingPad = false;
    } else {
      this.touchActionHeld[slot] = false;
    }
  }

  pulseSwitchGrenade(dir = 1) {
    this.switchGrenadeDelta = dir < 0 ? -1 : 1;
    this.usingPad = false;
  }

  setTouchScoreboard(show) {
    this.touchScoreboard = !!show;
    this._scoreboard();
  }

  _resetPad() {
    this.sim?.sim_clear_pad();
    this.usingPad = false;
    this.padMilliseconds = 0;
    if (this.padScoreboard) {
      this.padScoreboard = false;
      this._scoreboard();
    }
  }

  setLook(yaw, pitch) {
    if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) return;
    this.yaw = yaw;
    this.pitch = pitch;
    this.sim?.sim_set_look_angles(yaw, pitch);
  }

  _syncCursor() {
    const hide = this.gameplayActive && (this.pointerLocked || this.freeCursor);
    document.documentElement.classList.toggle("hide-cursor", hide);
  }

  _clearState() {
    this.freeCursor = false;
    this._syncCursor();
    this.callbacks.onToggleScoreboard?.(false);
    this.rawDx = this.rawDy = 0;
    this.keys.clear();
    this.keyActionStart.fill(null);
    this.mouseButtons = 0;
    this.mouseLeft = false;
    this.mouseRight = false;
    this.primaryDownEdge = false;
    this.secondaryDownEdge = false;
    this.latchedButtons = 0;
    this.switchGrenadeDelta = 0;
    this.clearTouchState();
    this._resetPad();
  }

  setGameplayActive(active) {
    this.gameplayActive = active;
    if (!active) {
      this._clearState();
      if (document.pointerLockElement === this.canvas) {
        document.exitPointerLock();
      }
    }
    this._syncCursor();
  }

  setActive(active) {
    this.setGameplayActive(active);
  }

  takeMouseControl() {
    if(!this.gameplayActive || this.pointerLocked || this.touchActive)return;
    // Use plain PointerEvent deltas over the game if the browser denies lock.
    // Both paths enter the same raw mouse accumulator and compiled look code.
    // Never opt in from an asynchronous countdown or while a dialog is open.
    this.freeCursor=true;
    this._syncCursor();
    this.requestLock();
  }

  async requestLock(starting = false) {
    if (this.touchActive) return;
    if (document.pointerLockElement === this.canvas) {
      this.pointerLocked = true;
      this.freeCursor = false;
      this._syncCursor();
      return;
    }
    if ((!this.gameplayActive && !starting) || this.requestingLock) return;
    this.requestingLock = true;
    this.canvas.focus?.({preventScroll:true});
    try {
      await this.canvas.requestPointerLock?.({ unadjustedMovement: true });
    } catch (_) {
      if ((this.gameplayActive || starting) && document.pointerLockElement !== this.canvas) {
        try { await this.canvas.requestPointerLock?.(); } catch (_) {}
      }
    } finally {
      this.requestingLock = false;
      this.pointerLocked = document.pointerLockElement === this.canvas;
      if (this.pointerLocked) this.freeCursor = false;
      this._syncCursor();
      this.callbacks.onLockAttempt?.(this.pointerLocked);
    }
  }

  _relativeMotion(e) {
    if (!this.gameplayActive) return;
    const locked=this.pointerLocked && document.pointerLockElement===this.canvas;
    if(!locked && !(this.freeCursor && e.target===this.canvas))return;
    if (e.pointerType && e.pointerType !== "mouse") return;
    // Preserve genuine fast turns by processing the raw samples separately.
    // Suppress a single recenter warp instead of integrating it into pitch.
    const samples=e.getCoalescedEvents?.();
    const boundX=Math.max(128,window.innerWidth/2);
    const boundY=Math.max(128,window.innerHeight/2);
    for (const {movementX:dx,movementY:dy} of samples?.length ? samples : [e]) {
      if (!Number.isFinite(dx) || !Number.isFinite(dy) ||
          Math.abs(dx)>=boundX || Math.abs(dy)>=boundY) {
        this.discardedMouseSamples++;
        continue;
      }
      if (dx || dy) this.usingPad = false;
      this.rawDx += dx;
      this.rawDy += dy;
    }
  }

  _bind() {
    document.addEventListener("pointerlockchange", () => {
      this.pointerLocked = document.pointerLockElement === this.canvas;
      if (this.pointerLocked) this.freeCursor=false;
      else this._clearState();
      this._syncCursor();
      this.callbacks.onPointerLockChange?.(this.pointerLocked);
    });

    document.addEventListener("pointerlockerror", () => {
      this.pointerLocked = document.pointerLockElement === this.canvas;
      this.requestingLock = false;
      this._syncCursor();
      this.callbacks.onLockAttempt?.(this.pointerLocked);
    });

    window.addEventListener(window.PointerEvent ? "pointermove" : "mousemove", (e) => this._relativeMotion(e));

    this.canvas.addEventListener("mousedown", (e) => {
      if (this.touchActive && performance.now() - this._lastTouchAt < 800) return;
      this.usingPad = false;
      this.callbacks.onUserGesture?.();
      if (!this.gameplayActive) return;
      if (!this.pointerLocked) {
        if (!this.freeCursor) this.takeMouseControl();
        else this.requestLock();
      }
      if (e.button === 0) {
        this.mouseButtons |= BTN.FIRE_PRIMARY;
        this.mouseLeft = true;
        this.primaryDownEdge = true;
      } else if (e.button === 2) {
        this.mouseButtons |= BTN.FIRE_SECONDARY;
        this.mouseRight = true;
        this.secondaryDownEdge = true;
      } else if (e.button === 1) {
        e.preventDefault();
        this.latchedButtons |= BTN.THROW_GRENADE;
      }
    });

    window.addEventListener("mouseup", (e) => {
      if (e.button === 0) {
        this.mouseButtons &= ~BTN.FIRE_PRIMARY;
        this.mouseLeft = false;
      } else if (e.button === 2) {
        this.mouseButtons &= ~BTN.FIRE_SECONDARY;
        this.mouseRight = false;
      }
    });

    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    window.addEventListener(
      "wheel",
      (e) => {
        if (!this.gameplayActive || !(this.pointerLocked || this.freeCursor)) return;
        if (Math.abs(e.deltaY) > 2) {
          this.usingPad = false;
          this.latchedButtons |= BTN.SWAP_WEAPON;
        }
      },
      { passive: true }
    );

    window.addEventListener("keydown", (e) => {
      this.usingPad = false;
      this.callbacks.onUserGesture?.();
      if (e.target?.closest?.("#multiplayer")) return;
      const code = e.code;

      if (code === "KeyM" && !e.repeat) {
        this.callbacks.onToggleMute?.();
        return;
      }
      if (code === "KeyB" && !e.repeat) {
        this.callbacks.onToggleArsenal?.();
        return;
      }
      if (this.gameplayActive && (code === "KeyH" || code === "Backquote") && !e.repeat) {
        this.keys.add(code);
        this._scoreboard();
        return;
      }
      if (code === "Escape" && !e.repeat) {
        this.callbacks.onEscape?.();
        return;
      }

      if (!this.gameplayActive) return;
      this.keys.add(code);

      if (!e.repeat) {
        if (code === "Space") this.latchedButtons |= BTN.JUMP;
        else if (code === "KeyQ" || code === "KeyF") this.latchedButtons |= BTN.MELEE;
        else if (code === "KeyG") {
          if (e.shiftKey) this.switchGrenadeDelta = 1;
          else this.latchedButtons |= BTN.THROW_GRENADE;
        } else if (code === "Digit2") this.switchGrenadeDelta = 1;
        else if (code === "KeyR") this.latchedButtons |= BTN.RELOAD;
        else if (code === "Tab" || code === "Digit1") {
          e.preventDefault();
          this.latchedButtons |= BTN.SWAP_WEAPON;
        } else if (code === "KeyE" || code === "KeyV") {
          this.keyActionStart[Number(code === "KeyV")] = e.timeStamp;
        }
        else if (code === "KeyX") this.latchedButtons |= BTN.USE_EQUIPMENT;
      }
    });

    window.addEventListener("keyup", (e) => {
      this.keys.delete(e.code);
      if (e.code === "KeyH" || e.code === "Backquote") {
        this._scoreboard();
      }
    });

    window.addEventListener("blur", () => {
      this._clearState();
    });
  }

  sample(dt, isDualWielding = false, mounted = false, observing = false, editing = false) {
    let fwd = 0;
    let right = 0;
    if (this.gameplayActive) {
      if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) fwd += 1;
      if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) fwd -= 1;
      if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) right += 1;
      if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) right -= 1;
      if (this.touchMoveFwd || this.touchMoveRight) {
        fwd = Math.max(-1, Math.min(1, fwd + this.touchMoveFwd));
        right = Math.max(-1, Math.min(1, right + this.touchMoveRight));
      }
    }

    let buttons = this.latchedButtons | (this.touchLatched || 0);
    this.latchedButtons = 0;
    this.touchLatched = 0;
    let clicks = 0;
    const primEdge = this.primaryDownEdge || !!this.touchFireEdge;
    this.primaryDownEdge = false;
    this.touchFireEdge = false;
    const secEdge = this.secondaryDownEdge || !!this.touchFireSecondaryEdge;
    this.secondaryDownEdge = false;
    this.touchFireSecondaryEdge = false;
    const touchZoomEdge = !!this.touchZoomPulse;
    this.touchZoomPulse = false;

    if (this.gameplayActive) {
      buttons |= (this.touchButtons || 0);
      if (this.keys.has("Space")) buttons |= BTN.JUMP;
      if ((mounted || observing) && (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight"))) buttons |= BTN.BOOST;
      if (this.keys.has("ControlLeft") || this.keys.has("ControlRight") || this.keys.has("KeyC") || (!mounted && this.touchCrouch)) {
        buttons |= BTN.CROUCH;
      }
      if (this.mouseLeft || this.touchFirePrimary || primEdge) buttons |= BTN.FIRE_PRIMARY;
      if (primEdge && !this.mouseLeft && !this.touchFirePrimary) clicks |= BTN.FIRE_PRIMARY;
      if (secEdge && !this.mouseRight && !this.touchFireSecondary) {
        clicks |= isDualWielding || mounted ? BTN.FIRE_SECONDARY : BTN.ZOOM;
      }
      if (this.mouseRight || this.touchFireSecondary || secEdge) {
        if (isDualWielding || mounted) {
          buttons |= BTN.FIRE_SECONDARY;
          buttons &= ~BTN.ZOOM;
        } else {
          buttons |= BTN.ZOOM;
        }
      }
      if (touchZoomEdge && !isDualWielding && !mounted) {
        buttons |= BTN.ZOOM;
        clicks |= BTN.ZOOM;
      }
    } else {
      buttons = 0;
    }

    let pad = null;
    // An unrecognized device can report a resting trigger as an axis at -1.
    for (const p of readGamepads()) {
      if (p?.connected && p.mapping === "standard") { pad = p; break; }
    }
    const device = pad ? pad.index ?? 0 : null;
    if (device !== (this.padIndex ?? null)) {
      this._resetPad();
      this.padIndex = device;
      this.padStart = false;
    }
    const start = !!pad?.buttons[9]?.pressed;
    const startPressed = start && !this.padStart;
    this.padStart = start;
    if (!this.gameplayActive && startPressed) this.callbacks?.onEscape?.();

    if (this.sim && this.gameplayActive && dt > 0) {
      const context = Number(isDualWielding) | (Number(mounted)<<1);
      // Send device time, including fractions of the first frame, to the
      // original hold test. A tap between frames can still flip or dismount.
      if (this.keyActionStart[0] != null || this.keyActionStart[1] != null ||
          this.touchActionStart?.[0] != null || this.touchActionStart?.[1] != null || this.keyActionsActive) {
        const now = performance.now();
        const held = (i, key) => {
          let dur = -1;
          const kStart = this.keyActionStart[i];
          if (kStart != null) {
            if (this.keys.has(key)) dur = Math.min(65535, Math.max(0, now - kStart));
            else {
              this.keyActionStart[i] = null;
              dur = Math.max(dur, 0);
            }
          }
          const tStart = this.touchActionStart?.[i];
          if (tStart != null) {
            if (this.touchActionHeld?.[i]) dur = Math.max(dur, Math.min(65535, Math.max(0, now - tStart)));
            else {
              this.touchActionStart[i] = null;
              dur = Math.max(dur, 0);
            }
          }
          return dur;
        };
        const primary = held(0,"KeyE"), secondary = held(1,"KeyV");
        buttons |= this.sim.sim_key_interactions(primary, secondary, context);
        this.keyActionsActive = primary >= 0 || secondary >= 0;
      }
      const axes = pad?.axes;
      const ptr=this.sim.sim_player_look_step(dt,this.rawDx,this.rawDy,
        stickWord(axes?.[0] || 0),stickWord(-(axes?.[1] || 0)),
        stickWord(axes?.[2] || 0),stickWord(-(axes?.[3] || 0)),
        !!pad,right,fwd,performance.now()>>>0,observing||editing);
      if (!ptr) throw new Error("Player control is unavailable");
      // player_look::StepResult. Consume before any further WASM calls.
      const result=new Float32Array(this.sim.memory.buffer,ptr,10);
      this.yaw=result[0];
      this.pitch=result[1];
      fwd=result[5];
      right=-result[6];
      if (pad) {
        let mask = 0;
        for (let i=0; i<XINPUT.length; ++i) if (pad.buttons[i]?.pressed) mask |= XINPUT[i];
        // Preserve fractional milliseconds at high refresh rates.
        this.padMilliseconds += dt * 1000;
        const elapsed = Math.floor(this.padMilliseconds);
        this.padMilliseconds -= elapsed;
        const actions = this.sim.sim_pad_sample(mask,triggerByte(pad.buttons[6]),
          triggerByte(pad.buttons[7]),elapsed,context);
        if (actions || mask || (!this.rawDx && !this.rawDy && !this.keys.size && (result[2] || result[3] || fwd || right))) {
          this.usingPad = true;
        }
        buttons |= actions & 0xffff;
        // A pad holding the same trigger still takes priority over a mouse release.
        clicks &= ~actions;
        if (actions & (1<<16)) this.switchGrenadeDelta = 1;
        const scores = !!(actions & (1<<18));
        if (scores !== this.padScoreboard) {
          this.padScoreboard = scores;
          this._scoreboard();
        }
        if (startPressed && (actions & (1<<17))) this.callbacks?.onEscape?.();
      }
    }
    this.rawDx=this.rawDy=0;

    const sw = this.switchGrenadeDelta;
    this.switchGrenadeDelta = 0;
    const giveW = this.pendingWeaponIdx;
    this.pendingWeaponIdx = -1;
    const giveE = this.pendingEquipIdx;
    this.pendingEquipIdx = -1;

    return {
      moveFwd: fwd,
      moveRight: right,
      yaw: this.yaw,
      pitch: this.pitch,
      buttons,
      clicks: clicks & buttons,
      switchGrenade: sw,
      giveWeaponIdx: giveW,
      giveEquipIdx: giveE,
    };
  }
}
