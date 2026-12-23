export const REPLACED_WIDGETS = Object.freeze({
  shield: true,
  weapon: true,
  grenades: true,
  equipment: true,
  radar: true,
  retainedInHud: [
    "reticle",
    "scope",
    "vignettes",
    "scoreBar",
    "feedAndMedals",
    "promptsAndRespawn",
    "scoreboard",
  ],
});

const RADAR_MAX_WU = 8.2021;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function evalKeyframes(frames, tMs) {
  if (!frames || frames.length === 0) return 0;
  if (tMs <= frames[0][0]) return frames[0][1];
  for (let i = 0; i < frames.length - 1; i++) {
    const [t0, v0] = frames[i];
    const [t1, v1] = frames[i + 1];
    if (tMs <= t1) {
      const span = t1 - t0;
      return span > 0 ? v0 + ((tMs - t0) / span) * (v1 - v0) : v1;
    }
  }
  return frames[frames.length - 1][1];
}

function normalizeEquipId(eq) {
  if (!eq) return null;
  const raw = typeof eq === "string" ? eq : eq.id;
  if (!raw) return null;
  return raw.replace(/_equipment$/, "");
}

function mergeRowRects(rects, count) {
  const runs = [];
  for (let i = 0; i < count; i++) {
    const [x, y, w, h] = rects[i];
    const prev = runs.length > 0 ? runs[runs.length - 1] : null;
    if (prev && prev[1] === y && prev[3] === h) {
      const left = Math.min(prev[0], x);
      const right = Math.max(prev[0] + prev[2], x + w);
      if (right - left <= prev[2] + w + 2) {
        prev[0] = left;
        prev[2] = right - left;
        continue;
      }
    }
    runs.push([x, y, w, h]);
  }
  return runs;
}

export class HudWidgets {
  constructor(meta = null, atlas = null) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    this.replaces = REPLACED_WIDGETS;
    if (meta && atlas) this.load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta;
    this.atlas = atlas;
    this.ready = Boolean(meta && atlas && meta.format === "H3WD1");
  }

  dispose() {
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.ready = false;
  }

  // interface/chud/chud.cpp:4772-4845 safe frame mapping for 1280x720 virtual space.
  computeFrame(vw, vh) {
    const [safeX, safeY] = this.meta.virtual.safe;
    const left = vw * (1 - safeX) * 0.5;
    const top = vh * (1 - safeY) * 0.5;
    const right = vw - left;
    const bottom = vh - top;
    const unit = (bottom - top) / this.meta.virtual.height;
    return { vw, vh, left, top, right, bottom, unit };
  }

  // interface/chud/chud_draw.cpp chud_compute_anchor_basis.
  _anchor(frame, anchorType, eqOffsetY = 0) {
    switch (anchorType) {
      case 0:
        return [frame.left, frame.top];
      case 1:
        return [frame.right, frame.top];
      case 2:
        return [frame.right, frame.bottom];
      case 3:
        return [frame.left, frame.bottom];
      case 4:
        return [frame.vw * 0.5, frame.vh * 0.5];
      case 10:
        return [frame.right,frame.bottom-(this.meta.editor?.spacing||0)*frame.unit];
      case 5:
        return [frame.vw * 0.5, frame.top];
      case 6:
      case 7:
      case 8:
      case 9:
        return [
          frame.left + (anchorType - 6) * this.meta.config.grenade_offset * frame.unit,
          frame.top,
        ];
      case 13:
        return [frame.vw * 0.5, frame.vh * 0.5];
      case 15:
        return [frame.left, frame.top + eqOffsetY * frame.unit];
      case 23:
        return [frame.vw * 0.5, frame.bottom];
      default:
        return [frame.left, frame.top];
    }
  }

  // interface/chud/chud_draw.cpp chud_compute_geometry_common & chud_geometry_build_transform.
  _withWidgetSpace(ctx, frame, parent, widget, sw, sh, fn, eqOffsetY = 0, extraScale = 1) {
    const [ax, ay] = this._anchor(frame, parent.anchor, eqOffsetY);
    const ox = 0.5 * (widget.origin[0] + 1) * sw;
    const oy = 0.5 * (widget.origin[1] + 1) * sh;
    const flags = widget.flags || 0;
    const hReps = (flags & 1) + 1;
    const vReps = ((flags >> 1) & 1) + 1;
    const tx = (parent.offset[0] + widget.offset[0]) * frame.unit;
    const ty = (parent.offset[1] + widget.offset[1]) * frame.unit;
    const sx = widget.scale[0] * frame.unit * extraScale;
    const sy = widget.scale[1] * frame.unit * extraScale;

    for (let j = 0; j < vReps; j++) {
      for (let i = 0; i < hReps; i++) {
        ctx.save();
        ctx.translate(ax, ay);
        if (i || j) ctx.scale(i ? -1 : 1, j ? -1 : 1);
        ctx.translate(tx, ty);
        ctx.scale(sx, sy);
        ctx.translate(-ox, -oy);
        fn();
        ctx.restore();
      }
    }
  }

  _drawSprite(ctx, frame, parent, widget, key, eqOffsetY = 0, extraScale = 1) {
    const rect = this.meta.rects[key];
    if (!rect) return;
    const [rx, ry, rw, rh] = rect;
    this._withWidgetSpace(
      ctx,
      frame,
      parent,
      widget,
      rw,
      rh,
      () => {
        ctx.drawImage(this.atlas, rx, ry, rw, rh, 0, 0, rw, rh);
      },
      eqOffsetY,
      extraScale
    );
  }

  _drawText(ctx, frame, parent, widget, text, fontPx, color, eqOffsetY = 0) {
    const [ax, ay] = this._anchor(frame, parent.anchor, eqOffsetY);
    const x = ax + (parent.offset[0] + widget.offset[0]) * frame.unit;
    const y = ay + (parent.offset[1] + widget.offset[1]) * frame.unit;
    ctx.save();
    ctx.font = `700 ${Math.max(10, Math.round(fontPx * frame.unit))}px Consolas, 'Segoe UI', monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    const px = (this.font?.em ?? fontPx) * frame.unit * widget.scale[1];
    if (!this.font?.draw(ctx,text,x,y,px)) ctx.fillText(text, x, y);
    ctx.restore();
  }

  // interface/chud/chud.cpp:3187-3210 shield & 3 overshield layers.
  drawVisor(ctx, vw, vh) {
    const frame = this.computeFrame(vw, vh);
    // The edge images span the full virtual width. The other inventory
    // widgets are anchored to the safe frame and keep square pixels.
    const stretch = vw * this.meta.virtual.height / (vh * this.meta.virtual.width);
    ctx.save();
    ctx.translate(vw * .5, vh * .5);
    ctx.scale(stretch,1);
    ctx.translate(-vw * .5, -vh * .5);
    for (const {parent,placement,key} of this.meta.visor) {
      this._drawSprite(ctx,frame,parent,placement,key);
    }
    ctx.restore();
  }

  drawShield(ctx, vw, vh, shield, overshield = 0, timeSec = 0) {
    if (!this.ready) return false;
    const frame = this.computeFrame(vw, vh);
    const sh = this.meta.shield;
    const frac = clamp(shield ?? 1, 0, 1);
    const os = Math.max(0, overshield ?? 0);
    const low = frac < 0.28 && os <= 0.01;
    const pulse = low ? 0.45 + 0.55 * Math.sin(timeSec * 14) : 1;

    ctx.save();
    if (low) {
      ctx.globalAlpha = pulse;
      this._drawSprite(ctx, frame, sh.parent, sh.bleed, sh.bleed.image);
      ctx.globalAlpha = 1;
    }

    const [xMin, xMax] = sh.fill_range;
    const fillSpan = xMax - xMin;
    const [ex, ey, ew, eh] = this.meta.rects[sh.meter.empty];
    this._withWidgetSpace(ctx, frame, sh.parent, sh.meter, ew, eh, () => {
      ctx.drawImage(this.atlas, ex, ey, ew, eh, 0, 0, ew, eh);
      if (frac > 0.001) {
        const fillKey = low ? sh.meter.low : sh.meter.fill;
        const [fx, fy] = this.meta.rects[fillKey];
        const w = fillSpan * frac;
        if (low) ctx.globalAlpha = pulse;
        ctx.drawImage(this.atlas, fx + xMin, fy, w, eh, xMin, 0, w, eh);
        ctx.globalAlpha = 1;
      }
      if (os > 0.005) {
        const layers = [
          clamp(os * 2, 0, 1),
          clamp(os * 2 - 1, 0, 1),
          clamp(os * 2 - 2, 0, 1),
        ];
        for (let k = 0; k < layers.length; k++) {
          const lf = layers[k];
          if (lf <= 0.005) continue;
          const osKey = sh.meter.overshields[k];
          const [ox, oy] = this.meta.rects[osKey];
          const w = fillSpan * lf;
          ctx.drawImage(this.atlas, ox + xMin, oy, w, eh, xMin, 0, w, eh);
        }
      }
    });

    const borderKey = low ? sh.border.flash : sh.border.image;
    if (low) ctx.globalAlpha = pulse;
    this._drawSprite(ctx, frame, sh.parent, sh.border, borderKey);
    ctx.restore();
    return true;
  }

  _drawBallisticMeter(ctx, frame, parent, meter, mag, magMax, isLow, timeSec) {
    const layout = this.meta.ballistic[meter.seq];
    const [ex, ey, ew, eh] = this.meta.rects[meter.empty];
    const fillKey = isLow ? meter.flash : meter.fill;
    const [fx, fy] = this.meta.rects[fillKey];
    const count = layout.count;
    const filled =
      magMax > 0 && magMax !== count
        ? clamp(Math.round((mag / magMax) * count), 0, count)
        : clamp(Math.round(mag), 0, count);
    const pulse = isLow ? 0.55 + 0.45 * Math.sin(timeSec * 12) : 1;

    this._withWidgetSpace(ctx, frame, parent, meter, ew, eh, () => {
      ctx.drawImage(this.atlas, ex, ey, ew, eh, 0, 0, ew, eh);
      if (filled <= 0) return;
      ctx.save();
      if (isLow) ctx.globalAlpha = pulse;
      if (layout.kind === "rects") {
        const runs = mergeRowRects(layout.rects, filled);
        for (let i = 0; i < runs.length; i++) {
          const [rx, ry, rw, rh] = runs[i];
          ctx.drawImage(this.atlas, fx + rx, fy + ry, rw, rh, rx, ry, rw, rh);
        }
      } else {
        const cut = layout.cuts[filled - 1];
        const topX = cut;
        const botX = cut + layout.slope * eh;
        ctx.beginPath();
        ctx.moveTo(topX, 0);
        ctx.lineTo(ew, 0);
        ctx.lineTo(ew, eh);
        ctx.lineTo(botX, eh);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(this.atlas, fx, fy, ew, eh, 0, 0, ew, eh);
      }
      ctx.restore();
    });
  }

  _drawEnergyMeter(ctx, frame, parent, meter, frac) {
    const [ex, ey, ew, eh] = this.meta.rects[meter.empty];
    const [fx, fy] = this.meta.rects[meter.fill];
    const [xMin, xMax] = meter.fill_range;
    const f = clamp(frac, 0, 1);

    this._withWidgetSpace(ctx, frame, parent, meter, ew, eh, () => {
      ctx.drawImage(this.atlas, ex, ey, ew, eh, 0, 0, ew, eh);
      if (f > 0.005) {
        const w = (xMax - xMin) * f;
        ctx.drawImage(this.atlas, fx + xMin, fy, w, eh, xMin, 0, w, eh);
      }
    });
  }

  _drawWeaponSlot(ctx, frame, slot, weaponState, timeSec) {
    if (!slot) return;
    const isEnergy = Boolean(weaponState.uses_battery ?? weaponState.is_energy);
    const mag = weaponState.mag ?? 0;
    const magMax = Math.max(1, weaponState.mag_max ?? 1);
    const reserve = weaponState.reserve ?? 0;
    const rawBat = weaponState.battery ?? (isEnergy ? 1 : 0);
    const battery = clamp(rawBat > 1 ? rawBat / 100 : rawBat, 0, 1);
    const heat = clamp(weaponState.heat ?? 0, 0, 1);

    if (slot.schematic) {
      this._drawSprite(ctx, frame, slot.parent, slot.schematic, slot.schematic.image);
    }
    if (slot.divider) {
      this._drawSprite(ctx, frame, slot.parent, slot.divider, slot.divider.image);
    }

    let warn = false;
    if (slot.meter) {
      if (slot.meter.kind === "ballistic") {
        warn = mag <= Math.max(1, Math.floor(magMax * 0.25));
        this._drawBallisticMeter(ctx, frame, slot.parent, slot.meter, mag, magMax, warn, timeSec);
      } else {
        let frac = heat;
        if (slot.meter.source === "battery") {
          frac = battery;
          warn = battery <= 0.2;
        } else if (slot.meter.source === "loaded") {
          const denom = Math.max(1, weaponState.mag_max || slot.meter.max_val || 1);
          frac = clamp(mag / denom, 0, 1);
          warn = frac <= 0.25;
        } else {
          frac = heat;
          warn = heat >= 0.8 || battery <= 0.2;
        }
        if (slot.border) {
          this._drawSprite(ctx, frame, slot.parent, slot.border, slot.border.image);
        }
        this._drawEnergyMeter(ctx, frame, slot.parent, slot.meter, frac);
        if (warn && slot.border_flash) {
          ctx.save();
          ctx.globalAlpha = 0.45 + 0.55 * Math.sin(timeSec * 14);
          this._drawSprite(ctx, frame, slot.parent, slot.border_flash, slot.border_flash.image);
          ctx.restore();
        }
      }
    }

    if (slot.text) {
      let label;
      let textWarn = false;
      if (slot.text.source === "battery") {
        label = weaponState.infinite_age ? "\ue065" : String(Math.round(battery * 100));
        textWarn = !weaponState.infinite_age && battery <= 0.2;
      } else if (slot.text.source === "loaded") {
        label = String(Math.max(0, Math.round(mag)));
        textWarn = mag <= Math.max(1, Math.floor(magMax * 0.25));
      } else {
        label = weaponState.infinite_reserve ? "\ue065" : String(Math.max(0, Math.round(reserve)));
        textWarn = !weaponState.infinite_reserve && reserve === 0;
      }
      const color = textWarn ? this.meta.colors.flash : slot.text.color;
      this._drawText(ctx, frame, slot.parent, slot.text, label, 23, color);
    }
  }

  drawWeapon(ctx, vw, vh, hud, timeSec = 0) {
    if (!this.ready || !hud) return false;
    const frame = this.computeFrame(vw, vh);
    const w = hud.weapon || {};
    const id = w.id || hud.weapon_id || "assault_rifle";
    const def = this.meta.weapons[id] || this.meta.weapons.assault_rifle;
    if (!def) return false;

    this._drawWeaponSlot(ctx, frame, def.right, w, timeSec);

    if (hud.dual_weapon) {
      const dw = hud.dual_weapon;
      const dualDef = this.meta.weapons[dw.id];
      if (dualDef?.left) {
        this._drawWeaponSlot(ctx, frame, dualDef.left, dw, timeSec);
      }
    } else if (hud.secondary) {
      const secId = typeof hud.secondary === "string" ? hud.secondary : hud.secondary.id;
      const secDef = this.meta.weapons[secId];
      if (secDef?.backpack) {
        ctx.save();
        ctx.globalAlpha = 0.72;
        this._drawSprite(
          ctx,
          frame,
          secDef.backpack.parent,
          secDef.backpack.schematic,
          secDef.backpack.schematic.image
        );
        ctx.restore();
      }
    }
    return true;
  }

  drawGrenades(ctx, vw, vh, hud, timeSec = 0) {
    if (!this.ready || !hud) return false;
    if (hud.dual_weapon) return true;
    const frame = this.computeFrame(vw, vh);
    const counts = hud.grenades || [0, 0, 0, 0];
    const active = hud.active_grenade ?? 0;

    for (let i = 0; i < this.meta.grenades.length; i++) {
      const g = this.meta.grenades[i];
      const count = counts[i] || 0;
      const isActive = i === active;
      if (count <= 0 && !isActive) continue;

      ctx.save();
      if (count <= 0) ctx.globalAlpha = 0.45 + 0.25 * Math.sin(timeSec * 10);
      if (isActive) {
        this._drawSprite(ctx, frame, g.parent, g.highlight, g.highlight.image);
      }
      this._drawSprite(ctx, frame, g.parent, g.schematic, g.schematic.image);
      const col = count <= 0 ? this.meta.colors.flash : g.count.color;
      this._drawText(ctx, frame, g.parent, g.count, String(count), 18, col);
      ctx.restore();
    }
    return true;
  }

  // interface/chud/chud.cpp:2686-2691 equipment anchor vertical offset.
  drawEquipment(ctx, vw, vh, hud) {
    if (!this.ready || !hud) return false;
    const eid = normalizeEquipId(hud.equipment);
    if (!eid) return true;
    const def = this.meta.equipment[eid];
    if (!def) return false;
    const frame = this.computeFrame(vw, vh);
    const eqOffsetY = hud.dual_weapon
      ? this.meta.config.equip_y_dual
      : this.meta.config.equip_y_single;
    this._drawSprite(ctx, frame, def.parent, def.schematic, def.schematic.image, eqOffsetY);
    return true;
  }

  // Monitor and sandbox CHUD states. The budget reports active quotas.
  drawEditor(ctx,vw,vh,state,timeSec,menuOpen=false) {
    if(!this.meta?.editor) return;
    const frame=this.computeFrame(vw,vh);
    const {groups,spacing,fill,text}=this.meta.editor;
    const group=name=>{
      const {parent,layers}=groups[name];
      for(const layer of layers) {
        const basis=parent || {anchor:layer.anchor,offset:[0,0]};
        this._drawSprite(ctx,frame,basis,layer,layer.image);
      }
    };
    group("in_helmet_full");
    group("shield_meter");
    this.drawMotionSensor(ctx,vw,vh,[],0,false,timeSec);
    group(!state.valid?"crosshair_no":state.holding?"crosshair_holding":
      state.selected?"crosshair_active":"crosshair_default");
    if(menuOpen)return; // The creation menu carries its own live budget.
    const meter=groups.budget_bar,w=meter.layers[0];
    const [x,y,width,height]=this.meta.rects[w.image];
    const fraction=state.budget>0 ? state.spent/state.budget : 0;
    this._withWidgetSpace(ctx,frame,meter.parent,w,width,height,()=>{
      ctx.globalAlpha=.45;
      ctx.drawImage(this.atlas,x,y,width,height,0,0,width,height);
      ctx.globalAlpha=1;
      ctx.drawImage(this.atlas,x,y,width*fraction,height,0,0,width*fraction,height);
    });
    const u=frame.unit;
    const title=text.budget_meter_name.offset;
    const num=text.running_cost.offset;
    const base=frame.bottom-spacing*u;
    ctx.save();
    ctx.font="bold "+Math.max(12,17*u)+"px 'Segoe UI', sans-serif";
    ctx.textAlign="right";ctx.textBaseline="middle";
    ctx.fillStyle=state.spent>=state.budget?fill:"#c6eafe";
    ctx.shadowColor="#011129";ctx.shadowBlur=4;
    const label=(value,x,y)=>{
      if(!this.font?.draw(ctx,value,x,y,17*u)) ctx.fillText(value,x,y);
    };
    label("Budget",frame.right+title[0]*u,base+title[1]*u);
    label("$"+(state.budget-state.spent),frame.right+(meter.parent.offset[0]+num[0])*u,
      base+(num[1]-height/2)*u);
    ctx.restore();
  }

  // interface/chud/chud_draw.cpp c_chud_motion_sensor::draw & blip_build_geometry.
  drawMotionSensor(ctx, vw, vh, blips, camYaw = 0, jammed = false, timeSec = 0) {
    if (!this.ready) return false;
    const frame = this.computeFrame(vw, vh);
    const ms = this.meta.motion_sensor;

    this._drawSprite(ctx, frame, ms.parent, ms.body, ms.body.image);

    const anim = ms.ping_anim;
    if (anim && anim.period_ms > 0) {
      const tMs = (((timeSec * 1000) % anim.period_ms) + anim.period_ms) % anim.period_ms;
      const pScale = evalKeyframes(anim.scale, tMs);
      const pAlpha = evalKeyframes(anim.alpha, tMs);
      if (pScale > 0.01 && pAlpha > 0.01) {
        ctx.save();
        ctx.globalAlpha = pAlpha * 0.45;
        this._drawSprite(ctx, frame, ms.parent, ms.ping, ms.ping.image, 0, pScale);
        ctx.restore();
      }
    }

    const range = ms["range_" + (blips?.range_m ?? 25) + "m"];
    if (range) this._drawSprite(ctx, frame, ms.parent, range, range.image);

    const cx = frame.left + ms.origin[0] * frame.unit;
    const cy = frame.bottom - (this.meta.virtual.height - ms.origin[1]) * frame.unit;
    const radius = ms.radius * frame.unit;

    // Native Halo 3 c_chud_motion_sensor::draw() 10-layer history quads:
    // x/y are pre-rotated normalized sensor coordinates, radius is in virtual
    // 1280x720 px, alpha is 0..255, intensity is e_blip_type (1..7), shape 0..3.
    const nativeQuads =
      blips && !Array.isArray(blips) && Array.isArray(blips.quads)
        ? blips.quads
        : Array.isArray(blips) && blips.length > 0 && typeof blips[0].x === "number"
          ? blips
          : null;
    if (nativeQuads !== null) {
      for (let i = 0; i < nativeQuads.length; i++) {
        const q = nativeQuads[i];
        const alpha = (q.alpha ?? q.a ?? 255) / 255;
        if (alpha <= 0) continue;
        const half = (q.radius ?? q.r ?? ms.blip_radius) * frame.unit;
        if (!(half > 0)) continue;
        const px = cx + q.x * radius;
        const py = cy + q.y * radius;
        const intensity = q.intensity ?? q.t ?? 3;
        const shape = (q.shape ?? q.s ?? 0) & 3;
        let role = "enemy";
        if (intensity === 1) role = "self";
        else if (intensity === 2 || intensity === 4) role = "friend";
        else if (intensity === 7) role = ms.blips.ping ? "ping" : "self";
        const seqList = ms.blips[role] || ms.blips.enemy;
        const rect = this.meta.rects[seqList[shape] || seqList[0]];
        if (!rect) continue;
        ctx.save();
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.drawImage(
          this.atlas,
          rect[0],
          rect[1],
          rect[2],
          rect[3],
          px - half,
          py - half,
          half * 2,
          half * 2
        );
        ctx.restore();
      }
      return true;
    }

    const blipHalf = ms.blip_radius * ms.blip_scales[0] * 1.45 * frame.unit;

    const selfRect = this.meta.rects[ms.blips.self[0]];
    if (selfRect) {
      const sHalf = blipHalf * 0.78;
      ctx.drawImage(
        this.atlas,
        selfRect[0],
        selfRect[1],
        selfRect[2],
        selfRect[3],
        cx - sHalf,
        cy - sHalf,
        sHalf * 2,
        sHalf * 2
      );
    }

    if (jammed) {
      ctx.save();
      ctx.fillStyle = this.meta.colors.flash;
      ctx.font = `700 ${Math.max(10, Math.round(11 * frame.unit))}px 'Segoe UI', sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (!this.font?.draw(ctx,"JAMMED",cx,cy+radius*.42,13*frame.unit)) {
        ctx.fillText("JAMMED", cx, cy + radius * 0.42);
      }
      ctx.restore();
      return true;
    }

    const list = blips || [];
    const sy = Math.sin(camYaw);
    const cyaw = Math.cos(camYaw);
    const maxDrawR = radius - blipHalf * 0.75;

    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const fwdDist = b.dx * cyaw + b.dy * sy;
      const rightDist = b.dx * sy - b.dy * cyaw;
      const dist = Math.hypot(fwdDist, rightDist);
      if (dist >= RADAR_MAX_WU) continue;

      const px = cx + (rightDist / RADAR_MAX_WU) * maxDrawR;
      const py = cy - (fwdDist / RADAR_MAX_WU) * maxDrawR;
      const role = b.enemy === false ? "friend" : "enemy";
      const dz = b.dz || 0;

      ctx.save();
      ctx.translate(px, py);
      let seq = 0;
      if (dz > 0.7) {
        seq = 2;
        ctx.scale(1, -1);
      } else if (dz < -0.7) {
        seq = 2;
        ctx.globalAlpha = 0.68;
      }
      const rect = this.meta.rects[ms.blips[role][seq]];
      ctx.drawImage(
        this.atlas,
        rect[0],
        rect[1],
        rect[2],
        rect[3],
        -blipHalf,
        -blipHalf,
        blipHalf * 2,
        blipHalf * 2
      );
      ctx.restore();
    }
    return true;
  }

  draw(ctx, vw, vh, state) {
    if (!this.ready || !state) return false;
    const hud = state.hud;
    if (!hud) return false;
    const shield = state.shield ?? hud.shield_frac ?? hud.shield ?? 1;
    const overshield = state.overshield ?? hud.overshield_frac ?? hud.overshield ?? 0;
    const timeSec = state.timeSec ?? 0;
    const blips = hud.motion_sensor ?? state.blips ?? hud.radar_blips ?? [];
    const camYaw = state.camYaw ?? 0;
    const jammed = Boolean(state.jammed ?? hud.jammed);

    if (state.inHelmet && (hud.zoom_level ?? -1) < 0) this.drawVisor(ctx, vw, vh);
    if (!state.hideBinoculars && hud.has_shields!==false) this.drawShield(ctx, vw, vh, shield, overshield, timeSec);
    if (!state.hideInventory) {
      this.drawWeapon(ctx, vw, vh, hud, timeSec);
      if (!state.hideBinoculars) this.drawGrenades(ctx, vw, vh, hud, timeSec);
      this.drawEquipment(ctx, vw, vh, hud);
    }
    if (hud.tracker_enabled!==false) this.drawMotionSensor(ctx, vw, vh, blips, camYaw, jammed, timeSec);
    return true;
  }
}
