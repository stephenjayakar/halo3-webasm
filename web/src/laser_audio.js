// WebAudio adapter for Halo 3 Spartan Laser charging and firing audio.
// Sources:
//   objects/weapons/support_high/spartan_laser/spartan_laser.weapon
//     - attachment[0]: sound/weapons/spartan_laser/charging/charging.sound_looping
//       (primary_scale = primary_charged, track gain = -5 dB, flags = 2, fade_out = 0.0 s)
//       in.sound (FSB 9226, 4.775 s stereo) -> loop.sound (FSB 9227, 1.028 s stereo)
//       out.sound (FSB 9228, 0.263 s stereo impulse on both interrupted and completed charge)
//     - barrel[1] (flags = 32768, shots_per_fire = 5, shot_count = [1, 1]) -> fx/firing.effect
//       event[0] parts: spartan_laser_overheat (-8 dB, [3, 25]), fire (0 dB, [8, 65]),
//       spartan_laser_lod_far (-9 dB, silence = 6, attack = 45, [50, 100])
//   source/sound/looping_sound_manager.cpp (track flags bit 1 impulse out + fade_out = 0.0)
//   source/items/weapons.cpp:4475 (_string_id_primary_charged) & :5057 (barrel bit 15)

export const SPARTAN_LASER_WEAPON_KEY =
  "objects\\weapons\\support_high\\spartan_laser\\spartan_laser";

export const SPARTAN_LASER_PRELOAD_GROUPS = [
  "spartan_laser_charge_in",
  "spartan_laser_charge_loop",
  "spartan_laser_charge_out",
  "spartan_laser_fire_main",
  "spartan_laser_overheat",
  "spartan_laser_lod_far",
  "spartan_laser_ready",
  "spartan_laser_zoom_in",
  "spartan_laser_zoom_out",
];

const UNIT_STRIDE = 30;
const WORLD_FALLBACK_MATCH_RADIUS = 2.5;

export class LaserAudio {
  constructor(engine) {
    this.engine = engine;
    this.chargeConfig = null;
    this.fireLayers = null;
    this.charges = new Map();
    this._stoppedTick = new Map();
    this._tick = 0;
    this._nextWorldId = 1;
  }

  configure(match) {
    const rec = match?.weapons?.[SPARTAN_LASER_WEAPON_KEY] || null;
    this.chargeConfig = rec?.charge_loop || null;
    this.fireLayers = rec?.fire_layers || null;
  }

  get enabled() {
    return !!(this.chargeConfig && this.fireLayers?.length);
  }

  beginTick() {
    this._tick++;
  }

  stopAll() {
    for (const slot of this.charges.values()) {
      this._hardRetireSlotVoices(slot);
    }
    this.charges.clear();
    this._stoppedTick.clear();
  }

  _hardRetireSlotVoices(slot) {
    if (slot.inSrc) {
      if (typeof slot.inSrc.disconnect === "function") slot.inSrc.disconnect();
      this.engine._retire(slot.inSrc);
      slot.inSrc = null;
    }
    if (slot.loopSrc) {
      if (typeof slot.loopSrc.disconnect === "function") slot.loopSrc.disconnect();
      this.engine._retire(slot.loopSrc);
      slot.loopSrc = null;
    }
  }

  _slotKey(isWorld, sourceId) {
    if (sourceId != null) return `${isWorld ? "world" : "local"}:src:${sourceId}`;
    return isWorld ? `world:${this._nextWorldId++}` : "local";
  }

  _findSlot(isWorld, pos, sourceId, skipSameTick = false) {
    if (sourceId != null) {
      const exact = this.charges.get(`${isWorld ? "world" : "local"}:src:${sourceId}`);
      if (exact) return exact;
      if (!isWorld) {
        const localFallback = this.charges.get("local");
        if (localFallback) return localFallback;
      }
      return null;
    }
    if (!isWorld) {
      const direct = this.charges.get("local");
      if (direct) return direct;
      for (const candidate of this.charges.values()) {
        if (!candidate.isWorld) return candidate;
      }
      return null;
    }
    if (!pos) return null;
    let best = null;
    let bestDist = WORLD_FALLBACK_MATCH_RADIUS;
    for (const candidate of this.charges.values()) {
      if (!candidate.isWorld || candidate.sourceId != null) continue;
      if (skipSameTick && candidate.lastEventTick === this._tick) continue;
      const d = Math.hypot(
        candidate.pos[0] - pos[0],
        candidate.pos[1] - pos[1],
        candidate.pos[2] - pos[2]
      );
      if (d <= bestDist) {
        bestDist = d;
        best = candidate;
      }
    }
    return best;
  }

  _wasStoppedThisTick(isWorld, sourceId) {
    if (sourceId != null) {
      const key = `${isWorld ? "world" : "local"}:src:${sourceId}`;
      if (this._stoppedTick.get(key) === this._tick) return true;
    }
    if (!isWorld && this._stoppedTick.get("local") === this._tick) return true;
    return false;
  }

  _updateSlotSpatial(slot, camEye, camYaw) {
    const group = this.engine.manifest?.groups?.[this.chargeConfig.in];
    if (!group || !slot.gainNode) return;
    const now = this.engine.ctx.currentTime;
    const spatial = this.engine._computeSpatial(group, slot.pos, camEye, camYaw);
    if (!spatial) {
      slot.gainNode.gain.setTargetAtTime(0, now, 1 / 90);
      return;
    }
    const targetGain = Math.max(
      0.0001,
      Math.min(1.0, spatial.distGain * slot.gainScale * slot.baseGain)
    );
    slot.gainNode.gain.setTargetAtTime(targetGain, now, 1 / 90);
    if (slot.panner) slot.panner.pan.setTargetAtTime(spatial.pan, now, 1 / 90);
  }

  startCharge(pos, camEye, camYaw, gainScale = 0.7, sourceId = null) {
    if (!this.chargeConfig) return false;
    const engine = this.engine;
    const isWorld = !!pos;
    const existing = this._findSlot(isWorld, pos, sourceId, sourceId == null);
    if (existing) {
      existing.pos = pos ? [pos[0], pos[1], pos[2]] : null;
      existing.gainScale = gainScale;
      existing.lastEventTick = this._tick;
      this._updateSlotSpatial(existing, camEye, camYaw);
      return true;
    }

    const inGroup = engine.manifest?.groups?.[this.chargeConfig.in];
    const loopGroup = engine.manifest?.groups?.[this.chargeConfig.loop];
    if (!inGroup || !loopGroup) return false;

    const spatial = engine._computeSpatial(inGroup, pos, camEye, camYaw);
    if (!spatial) return true;

    const inClipKey = inGroup.variants[0]?.key ?? this.chargeConfig.in;
    const loopClipKey = loopGroup.variants[0]?.key ?? this.chargeConfig.loop;
    const inEntry = engine.manifest.clips[inClipKey];
    const loopEntry = engine.manifest.clips[loopClipKey];
    if (!inEntry || !loopEntry) return false;

    const inBuf = engine.buffers.get(inEntry.file);
    const loopBuf = engine.buffers.get(loopEntry.file);
    if (!inBuf || !loopBuf) {
      if (!inBuf) engine._loadFile(inEntry.file);
      if (!loopBuf) engine._loadFile(loopEntry.file);
      return true;
    }

    if (isWorld && engine.activeVoices >= engine.maxVoices) return true;

    const now = engine.ctx.currentTime;
    const baseGain = (inGroup.gain ?? 1) * (inGroup.variants[0]?.gain ?? 1);
    const gainNode = engine.ctx.createGain();
    gainNode.gain.value = Math.max(
      0.0001,
      Math.min(1.0, spatial.distGain * gainScale * baseGain)
    );

    let panner = null;
    if (typeof engine.ctx.createStereoPanner === "function") {
      panner = engine.ctx.createStereoPanner();
      panner.pan.value = spatial.pan;
      gainNode.connect(panner);
      panner.connect(engine.master);
    } else {
      gainNode.connect(engine.master);
    }

    const inSrc = engine.ctx.createBufferSource();
    inSrc.buffer = inBuf;
    inSrc.loop = false;
    inSrc.connect(gainNode);
    engine._registerSource(inSrc, isWorld);
    inSrc.start(now);

    const loopStartTime = now + inBuf.duration;
    const loopSrc = engine.ctx.createBufferSource();
    loopSrc.buffer = loopBuf;
    loopSrc.loop = true;
    loopSrc.loopStart = loopEntry.loop_start_sec ?? 0;
    loopSrc.loopEnd = loopEntry.loop_end_sec ?? loopBuf.duration;
    loopSrc.connect(gainNode);
    engine._registerSource(loopSrc, isWorld);
    loopSrc.start(loopStartTime);

    const id = this._slotKey(isWorld, sourceId);
    this.charges.set(id, {
      id,
      isWorld,
      sourceId,
      pos: pos ? [pos[0], pos[1], pos[2]] : null,
      gainScale,
      baseGain,
      fadeOutSec: loopGroup.fade_out_sec ?? 0,
      gainNode,
      panner,
      inSrc,
      loopSrc,
      loopStartTime,
      lastEventTick: this._tick,
    });

    engine.totalPlayedCount++;
    engine.lastPlayedKeys.push("spartan_laser_charge");
    if (engine.lastPlayedKeys.length > 16) engine.lastPlayedKeys.shift();
    return true;
  }

  _stopSlot(slot, camEye, camYaw, playOut = true) {
    this.charges.delete(slot.id);
    const engine = this.engine;
    const now = engine.ctx.currentTime;
    const fade = slot.fadeOutSec || 0;

    if (playOut && fade > 0) {
      slot.gainNode.gain.cancelScheduledValues(now);
      slot.gainNode.gain.setTargetAtTime(0, now, Math.max(0.001, fade / 4));
      const stopAt = now + fade;
      if (slot.inSrc && engine.sources.has(slot.inSrc)) {
        try {
          slot.inSrc.stop(stopAt);
        } catch (_) {}
      }
      if (slot.loopSrc && engine.sources.has(slot.loopSrc)) {
        if (stopAt <= slot.loopStartTime) {
          if (typeof slot.loopSrc.disconnect === "function") slot.loopSrc.disconnect();
          engine._retire(slot.loopSrc);
        } else {
          try {
            slot.loopSrc.stop(stopAt);
          } catch (_) {}
        }
      }
    } else {
      slot.gainNode.gain.cancelScheduledValues(now);
      slot.gainNode.gain.setValueAtTime(0, now);
      this._hardRetireSlotVoices(slot);
    }

    if (!playOut || !engine.ctx || engine.muted || !this.chargeConfig?.out) return;
    if (this._stoppedTick.get(slot.id) === this._tick) return;
    this._stoppedTick.set(slot.id, this._tick);
    if (!slot.isWorld) this._stoppedTick.set("local", this._tick);

    engine._playOneShot(
      this.chargeConfig.out,
      slot.pos,
      camEye,
      camYaw,
      slot.gainScale,
      null,
      0,
      false,
      slot.sourceId
    );
  }

  stopCharge(pos, camEye, camYaw, gainScale = null, sourceId = null, allowOrphanOut = false) {
    if (!this.chargeConfig) return false;
    const isWorld = !!pos;
    const slot = this._findSlot(isWorld, pos, sourceId, false);
    if (slot) {
      if (pos) slot.pos = [pos[0], pos[1], pos[2]];
      if (gainScale != null) slot.gainScale = gainScale;
      this._stopSlot(slot, camEye, camYaw, true);
      return true;
    }
    if (this._wasStoppedThisTick(isWorld, sourceId)) return true;
    if (allowOrphanOut && this.chargeConfig.out) {
      this.engine._playOneShot(
        this.chargeConfig.out,
        pos,
        camEye,
        camYaw,
        gainScale ?? 0.7,
        null,
        0,
        true,
        sourceId
      );
    }
    return true;
  }

  triggerFire(pos, camEye, camYaw, gainScale = 0.85, sourceId = null) {
    if (!this.fireLayers?.length) return false;
    const engine = this.engine;
    const isWorld = !!pos;
    const activeCharge = this._findSlot(isWorld, pos, sourceId, false);
    if (activeCharge) {
      if (pos) activeCharge.pos = [pos[0], pos[1], pos[2]];
      this._stopSlot(activeCharge, camEye, camYaw, true);
    }

    let played = false;
    for (const layerKey of this.fireLayers) {
      if (
        engine._playOneShot(layerKey, pos, camEye, camYaw, gainScale, null, 0, false, sourceId)
      ) {
        played = true;
      }
    }
    if (played) {
      engine.totalPlayedCount++;
      engine.lastPlayedKeys.push("spartan_laser_fire");
      if (engine.lastPlayedKeys.length > 16) engine.lastPlayedKeys.shift();
    }
    return true;
  }

  step(hud, frameData, camEye, camYaw) {
    if (this.charges.size === 0) return;
    const player = hud?.player || null;
    const hasWeaponObj = hud != null && hud.weapon !== undefined;

    for (const slot of Array.from(this.charges.values())) {
      if (!slot.isWorld) {
        if (hud) {
          const stillCharging = !!(
            player?.alive &&
            !hud.vehicle &&
            (hasWeaponObj
              ? hud.weapon?.id === "spartan_laser" && (hud.weapon?.charge ?? 0) > 0
              : player.weapon_id === "spartan_laser")
          );
          if (!stillCharging) {
            this._stopSlot(slot, camEye, camYaw, true);
          }
        }
        continue;
      }

      if (frameData?.header && frameData?.f && slot.sourceId != null) {
        const unitIdx = slot.sourceId >> 1;
        if (unitIdx > 0 && unitIdx < frameData.header[3]) {
          const base = frameData.header[4] + unitIdx * UNIT_STRIDE;
          const alive = frameData.f[base + 8] > 0.5;
          if (!alive) {
            this._stopSlot(slot, camEye, camYaw, true);
            continue;
          }
          slot.pos = [frameData.f[base], frameData.f[base + 1], frameData.f[base + 2]];
        }
      }
      this._updateSlotSpatial(slot, camEye, camYaw);
    }
  }

  activeLoopKeys() {
    if (!this.chargeConfig?.loop || this.charges.size === 0) return [];
    const out = [];
    for (let i = 0; i < this.charges.size; i++) out.push(this.chargeConfig.loop);
    return out;
  }
}
