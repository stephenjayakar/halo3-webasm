export const MATCH_HUD_FORMAT = "H3MH1";

export const REPLACED_MATCH_WIDGETS = Object.freeze({
  vehicleReticle: true,
  scoreBar: true,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseAnchor(anchor, vw, vh) {
  if (Array.isArray(anchor) && anchor.length >= 2) {
    const x = Number(anchor[0]);
    const y = Number(anchor[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  } else if (anchor && typeof anchor === "object") {
    const x = Number(anchor.x);
    const y = Number(anchor.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  return [vw * 0.5, vh * 0.5];
}

// game/game_engine_display.cpp:116-148 game_engine_get_time_string
function formatMatchTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(s / 60);
  const rem = s - minutes * 60;
  const ss = rem <= 9 ? `0${rem}` : String(rem);
  return minutes === 0 ? `:${ss}` : `${minutes}:${ss}`;
}

export class MatchHud {
  constructor(meta = null, atlas = null) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    this.replaces = REPLACED_MATCH_WIDGETS;
    this._byClass = new Map();
    this._leadingT = null;
    this._lastTimeSec = null;
    if (meta && atlas) this.load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta;
    this.atlas = atlas;
    this._byClass.clear();
    this.reset();
    const ok = Boolean(meta && atlas && meta.format === MATCH_HUD_FORMAT);
    if (ok && meta.vehicles) {
      for (const [id, entry] of Object.entries(meta.vehicles)) {
        if (Number.isInteger(entry.class)) {
          this._byClass.set(entry.class, { id, ...entry });
        }
      }
    }
    this.ready = ok;
  }

  reset() {
    this._leadingT = null;
    this._lastTimeSec = null;
  }

  dispose() {
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.ready = false;
    this._byClass.clear();
    this.reset();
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

  // interface/chud/chud.cpp:4181-4221 seat HUD selection and carried-weapon suppression.
  resolveMount(hud) {
    const v = hud?.vehicle ?? hud?.player?.vehicle ?? null;
    if (!v || typeof v !== "object") {
      return {
        mounted: false,
        vehicleId: null,
        seatIndex: -1,
        label: "",
        hudId: "",
        driver: false,
        gunner: false,
        allowsWeapons: true,
        hidesCarriedWeapon: false,
        hidesCarriedReticle: false,
        hasMountReticle: false,
        widgets: null,
      };
    }

    let classEntry = v.id && this.meta?.vehicles ? this.meta.vehicles[v.id] : null;
    let vehicleId = v.id || null;
    if (!classEntry && Number.isInteger(v.class)) {
      const found = this._byClass.get(v.class);
      if (found) {
        classEntry = found;
        vehicleId = vehicleId || found.id;
      }
    }

    let seatMeta = null;
    const seatIndex = Number.isInteger(v.seat) ? v.seat : -1;
    if (classEntry?.seats) {
      if (seatIndex >= 0 && seatIndex < classEntry.seats.length) {
        seatMeta = classEntry.seats[seatIndex];
      } else if (v.label) {
        seatMeta = classEntry.seats.find((s) => s.label === v.label) || null;
      }
    }

    const inMotion=v.motor_action!=null;
    const rawHud = inMotion ? "" :
      typeof v.hud === "string" && v.hud.length > 0
        ? v.hud
        : seatMeta?.hud || (typeof hud?.player?.vehicle_hud === "string" ? hud.player.vehicle_hud : "");
    const driver = Boolean(v.driver ?? seatMeta?.driver);
    const gunner = Boolean(v.gunner ?? seatMeta?.gunner);
    const allowsWeapons = inMotion ? false :
      seatMeta !== null
        ? Boolean(seatMeta.allows_weapons)
        : typeof v.allows_weapons === "boolean"
          ? v.allows_weapons
          : !driver && !gunner && !rawHud;
    const widgets = rawHud && this.meta?.reticles ? this.meta.reticles[rawHud] || null : null;

    return {
      mounted: true,
      vehicleId,
      seatIndex,
      label: v.label || seatMeta?.label || "",
      hudId: rawHud,
      driver,
      gunner,
      health: v.health,
      speed: v.speed,
      gear: v.gear,
      allowsWeapons,
      hidesCarriedWeapon: !allowsWeapons,
      hidesCarriedReticle: !allowsWeapons,
      hasMountReticle: Boolean(widgets && widgets.length > 0),
      widgets,
    };
  }

  // interface/chud/chud_draw.cpp:2149-2275, 2659-2700 anchor-4 crosshair placement.
  drawMountReticle(ctx, vw, vh, hud, options = {}) {
    if (!this.ready || !hud) return false;
    const mount = this.resolveMount(hud);
    if (!mount.hasMountReticle) return false;

    const anchorSource =
      options.reticleAnchor ?? options.anchor ?? hud.reticle_anchor ?? hud.vehicle?.reticle_anchor;
    const [ax, ay] = parseAnchor(anchorSource, vw, vh);
    const units = vh / this.meta.virtual.height;
    const tint = hud.red_reticle ? 1 : hud.friendly_reticle ? 2 : 0;
    const zoomLevel = hud.zoom_level ?? hud.player?.zoom_level ?? -1;
    const zoomBit = 1 << (zoomLevel + 1);
    const locked = Boolean(options.locked ?? hud.vehicle?.locked ?? hud.locked);

    let drawn = 0;
    for (let k = 0; k < mount.widgets.length; k++) {
      const row = mount.widgets[k];
      if (row.zoom && !(row.zoom & zoomBit)) continue;
      if (row.crosshair_state === 8 && !hud.headshot_reticle) continue;
      if (row.crosshair_state === 128 && !hud.red_reticle) continue;
      if (row.crosshair_state === 127 && hud.red_reticle) continue;
      if (row.misc_state === 2 && !locked) continue;
      if (row.misc_state === 4 && locked) continue;

      const key = row.images[tint] || row.images[0];
      const rect = this.meta.rects[key];
      if (!rect) continue;
      const [rx, ry, rw, rh] = rect;
      const px = row.parent ? row.parent.offset[0] : 0;
      const py = row.parent ? row.parent.offset[1] : 0;
      const w = rw * units * row.scale[0];
      const h = rh * units * row.scale[1];
      const dx = (px + row.offset[0]) * units - (row.origin[0] + 1) * w * 0.5;
      const dy = (py + row.offset[1]) * units - (row.origin[1] + 1) * h * 0.5;
      const hReps = (row.flags & 1) + 1;
      const vReps = ((row.flags >> 1) & 1) + 1;

      for (let j = 0; j < vReps; j++) {
        for (let i = 0; i < hReps; i++) {
          ctx.save();
          ctx.translate(ax, ay);
          if (options.sightScale) ctx.scale(...options.sightScale);
          if (i || j) ctx.scale(i ? -1 : 1, j ? -1 : 1);
          ctx.drawImage(this.atlas, rx, ry, rw, rh, dx, dy, w, h);
          ctx.restore();
        }
      }
      drawn++;
    }
    return drawn > 0;
  }

  _resolvePaletteKey(spec, fallbackKey) {
    const sb = this.meta.scoreboard;
    if (typeof spec === "string" && sb.palettes[spec]) return spec;
    if (Number.isInteger(spec) && sb.ffa_palettes.length > 0) {
      const idx = ((spec % sb.ffa_palettes.length) + sb.ffa_palettes.length) % sb.ffa_palettes.length;
      return sb.ffa_palettes[idx];
    }
    return fallbackKey;
  }

  _resolveTeamPaletteKey(teamIdx) {
    const list = this.meta.scoreboard.team_palettes;
    const idx = clamp(Math.trunc(teamIdx), 0, list.length - 1);
    return list[idx];
  }

  // game/game_engine.cpp:3368-3529 game_engine_get_hud_interface_state
  resolveScoreState(hud, options = {}) {
    const sb = this.meta.scoreboard;
    const isTeam = (hud.has_teams ?? hud.mode === 1) && Array.isArray(hud.team_scores) && hud.team_scores.length > 0;

    let ownScore = 0;
    let rivalScore = 0;
    let rivalValid = false;
    let ownPaletteKey;
    let rivalPaletteKey = null;

    if (isTeam) {
      const rawTeam = hud.team ?? hud.player?.team ?? 0;
      const ownTeam = rawTeam >= 0 && rawTeam < hud.team_scores.length ? Math.trunc(rawTeam) : 0;
      ownScore = Number(hud.team_scores[ownTeam] ?? 0);
      ownPaletteKey = this._resolveTeamPaletteKey(ownTeam);

      let bestTeam = -1;
      let bestScore = -Infinity;
      for (let t = 0; t < hud.team_scores.length; t++) {
        if (t === ownTeam) continue;
        const sc = Number(hud.team_scores[t] ?? 0);
        if (sc > bestScore) {
          bestTeam = t;
          bestScore = sc;
        }
      }
      if (bestTeam >= 0) {
        rivalValid = true;
        rivalScore = bestScore;
        rivalPaletteKey = this._resolveTeamPaletteKey(bestTeam);
      }
    } else {
      ownScore = Number(hud.score_self ?? hud.kills ?? 0);
      if (Array.isArray(hud.scoreboard) && hud.scoreboard.length > 0) {
        let bestScore = -Infinity;
        for (let i = 0; i < hud.scoreboard.length; i++) {
          const row = hud.scoreboard[i];
          if (row.is_local) continue;
          const sc = Number(row.score ?? row.kills ?? 0);
          if (sc > bestScore) bestScore = sc;
        }
        if (bestScore > -Infinity) {
          rivalValid = true;
          rivalScore = bestScore;
        }
      } else if (hud.score_leader !== undefined && hud.score_leader !== null) {
        rivalValid = true;
        rivalScore = Number(hud.score_leader);
      }

      const ownSpec = options.ownColor ?? hud.player_color ?? hud.player?.color;
      ownPaletteKey = this._resolvePaletteKey(ownSpec, sb.default_ffa_self);
      const rivalDefault =
        ownPaletteKey === sb.default_ffa_rival ? sb.default_ffa_rival_alt : sb.default_ffa_rival;
      const rivalSpec = options.rivalColor ?? hud.rival_color;
      rivalPaletteKey = this._resolvePaletteKey(rivalSpec, rivalDefault);
    }

    const leading = !rivalValid || ownScore > rivalScore;
    let scoreToWin = Number(hud.score_to_win ?? 0);
    if (!Number.isFinite(scoreToWin) || scoreToWin <= 0) {
      scoreToWin = Math.max(1, ownScore, rivalValid ? rivalScore : 1);
    }

    const hasTime =
      (hud.time_remaining !== undefined && hud.time_remaining !== null) ||
      (Number(hud.time_limit_s) > 0 && hud.match_time_s !== undefined);
    const timeSec =
      hud.time_remaining !== undefined && hud.time_remaining !== null
        ? Number(hud.time_remaining)
        : Math.max(0, Number(hud.time_limit_s ?? 0) - Number(hud.match_time_s ?? 0));

    return {
      isTeam,
      ownScore,
      rivalScore,
      rivalValid,
      leading,
      scoreToWin,
      ownFraction: clamp(ownScore / scoreToWin, 0, 1),
      rivalFraction: rivalValid ? clamp(rivalScore / scoreToWin, 0, 1) : 0,
      ownPaletteKey,
      rivalPaletteKey,
      variantName: hud.variant_name || (isTeam ? "TEAM SLAYER" : "SLAYER"),
      timeText: hasTime ? formatMatchTime(timeSec) : "",
    };
  }

  // interface/chud/chud.cpp:2719-2730 visible_opacity 1/15 step at 30 Hz (2.0/s).
  _stepLeadingT(leading, timeSec) {
    const target = leading ? 1 : 0;
    if (this._leadingT === null || !Number.isFinite(timeSec) || this._lastTimeSec === null) {
      this._leadingT = target;
      this._lastTimeSec = Number.isFinite(timeSec) ? timeSec : null;
      return this._leadingT;
    }
    const dt = timeSec - this._lastTimeSec;
    this._lastTimeSec = timeSec;
    if (dt < 0 || dt >= 2.0) {
      this._leadingT = target;
    } else if (dt > 0) {
      const step = dt * 2.0;
      if (target > this._leadingT) this._leadingT = Math.min(1, this._leadingT + step);
      else if (target < this._leadingT) this._leadingT = Math.max(0, this._leadingT - step);
    }
    return this._leadingT;
  }

  // interface/chud/chud_draw.cpp:2747-2769 scoreboard anchors 2, 10, 11, 29, 30.
  _scoreAnchor(frame, anchorType, leadingT, countTextWidth = 0) {
    const spacing = this.meta.config.scoreboard_spacing * frame.unit;
    switch (anchorType) {
      case 2:
        return [frame.right, frame.bottom];
      case 10:
        return [frame.right, frame.bottom - leadingT * spacing];
      case 11:
        return [frame.right, frame.bottom - (1 - leadingT) * spacing];
      case 29:
        return [frame.right - countTextWidth * frame.unit, frame.bottom - leadingT * spacing];
      case 30:
        return [frame.right - countTextWidth * frame.unit, frame.bottom - (1 - leadingT) * spacing];
      default:
        return [frame.right, frame.bottom];
    }
  }

  // source/rasterizer/hlsl/chud_meter_single_color.hlsl
  _drawScoreMeter(ctx, frame, ax, ay, parent, meter, palette, isFriendly, frac) {
    const fillRect = this.meta.rects[palette.fill];
    const emptyKey = isFriendly ? palette.empty_friendly : palette.empty_enemy;
    const emptyRect = this.meta.rects[emptyKey];
    const edgeRect = this.meta.rects[meter.edge];
    if (!fillRect || !emptyRect) return;

    const [fx, fy, mw, mh] = fillRect;
    const [ex, ey] = emptyRect;
    const ox = 0.5 * (meter.origin[0] + 1) * mw;
    const oy = 0.5 * (meter.origin[1] + 1) * mh;
    const tx = (parent.offset[0] + meter.offset[0]) * frame.unit;
    const ty = (parent.offset[1] + meter.offset[1]) * frame.unit;
    const sx = meter.scale[0] * frame.unit;
    const sy = meter.scale[1] * frame.unit;
    const fillW = clamp(frac, 0, 1) * mw;
    const emptyW = mw - fillW;

    ctx.save();
    ctx.translate(ax + tx, ay + ty);
    ctx.scale(sx, sy);
    ctx.translate(-ox, -oy);

    if (fillW > 0.01) {
      ctx.drawImage(this.atlas, fx, fy, fillW, mh, 0, 0, fillW, mh);
      if (edgeRect && fillW < mw - 0.01) {
        const [gx, gy, gw, gh] = edgeRect;
        const drawW = Math.min(gw, fillW);
        const srcOffset = gw - drawW;
        ctx.drawImage(this.atlas, gx + srcOffset, gy, drawW, gh, fillW - drawW, 0, drawW, gh);
      }
    }
    if (emptyW > 0.01) {
      ctx.drawImage(this.atlas, ex + fillW, ey, emptyW, mh, fillW, 0, emptyW, mh);
    }
    ctx.restore();
  }

  _drawAnchoredText(ctx, frame, ax, ay, parent, widget, text, fontVirtPx) {
    if (!text) return;
    const x = ax + (parent.offset[0] + widget.offset[0]) * frame.unit;
    const y = ay + (parent.offset[1] + widget.offset[1]) * frame.unit;
    const px = Math.max(10, Math.round(fontVirtPx * frame.unit));
    ctx.save();
    ctx.font = `700 ${px}px Consolas, 'Segoe UI', monospace`;
    ctx.textAlign = widget.origin[0] > 0.25 ? "right" : widget.origin[0] < -0.25 ? "left" : "center";
    ctx.textBaseline = widget.origin[1] > 0.25 ? "bottom" : widget.origin[1] < -0.25 ? "top" : "middle";
    ctx.fillStyle = widget.color;
    const size = (this.font?.em ?? fontVirtPx) * frame.unit * widget.scale[1];
    if (!this.font?.draw(ctx,text,x,y,size)) ctx.fillText(text, x, y);
    ctx.restore();
  }

  _measureVirtualWidth(ctx, frame, text, fontVirtPx) {
    if (!text) return 0;
    const measured = this.font?.width(text,this.font.em);
    if (measured != null) return measured;
    const px = Math.max(10, Math.round(fontVirtPx * frame.unit));
    if (typeof ctx.measureText === "function") {
      ctx.save();
      ctx.font = `700 ${px}px Consolas, 'Segoe UI', monospace`;
      const m = ctx.measureText(text);
      ctx.restore();
      if (m && Number.isFinite(m.width) && m.width > 0) {
        return m.width / Math.max(1e-6, frame.unit);
      }
    }
    return text.length * fontVirtPx * 0.6;
  }

  // interface/chud/chud.cpp:2711-2747 & ui/chud/scoreboard.chud_definition
  drawScorePanel(ctx, vw, vh, hud, options = {}) {
    if (!this.ready || !hud) return false;
    const frame = this.computeFrame(vw, vh);
    const sb = this.meta.scoreboard;
    const state = this.resolveScoreState(hud, options);
    const leadingT = this._stepLeadingT(state.leading, options.timeSec);

    const scoreFontVirt = 20;
    const ownText = String(Math.round(state.ownScore));
    const rivalText = state.rivalValid ? String(Math.round(state.rivalScore)) : "";
    const countTextWidth = Math.max(
      this._measureVirtualWidth(ctx, frame, ownText, scoreFontVirt),
      this._measureVirtualWidth(ctx, frame, rivalText, scoreFontVirt)
    );

    if (state.timeText) {
      const [tx, ty] = this._scoreAnchor(frame, sb.time_remaining.parent.anchor, leadingT);
      this._drawAnchoredText(
        ctx,
        frame,
        tx,
        ty,
        sb.time_remaining.parent,
        sb.time_remaining.text,
        state.timeText,
        16
      );
    }

    if (state.variantName) {
      const [vx, vy] = this._scoreAnchor(frame, sb.variant_name.parent.anchor, leadingT);
      this._drawAnchoredText(
        ctx,
        frame,
        vx,
        vy,
        sb.variant_name.parent,
        sb.variant_name.text,
        state.variantName,
        15
      );
    }

    const ownPalette = sb.palettes[state.ownPaletteKey];
    const [fx, fy] = this._scoreAnchor(frame, sb.friendly.parent.anchor, leadingT);
    this._drawScoreMeter(
      ctx,
      frame,
      fx,
      fy,
      sb.friendly.parent,
      sb.friendly.meter,
      ownPalette,
      true,
      state.ownFraction
    );
    this._drawAnchoredText(ctx, frame, fx, fy, sb.friendly.parent, sb.friendly.score, ownText, scoreFontVirt);

    const who = sb.who_am_i;
    const whoRect = this.meta.rects[who.image];
    if (whoRect) {
      const [wx, wy] = this._scoreAnchor(frame, who.anchor, leadingT, countTextWidth);
      const [rx, ry, rw, rh] = whoRect;
      const ox = 0.5 * (who.origin[0] + 1) * rw;
      const oy = 0.5 * (who.origin[1] + 1) * rh;
      ctx.save();
      ctx.translate(wx + who.offset[0] * frame.unit, wy + who.offset[1] * frame.unit);
      ctx.scale(who.scale[0] * frame.unit, who.scale[1] * frame.unit);
      ctx.translate(-ox, -oy);
      ctx.drawImage(this.atlas, rx, ry, rw, rh, 0, 0, rw, rh);
      ctx.restore();
    }

    if (state.rivalValid && state.rivalPaletteKey) {
      const rivalPalette = sb.palettes[state.rivalPaletteKey];
      const [ex, ey] = this._scoreAnchor(frame, sb.enemy.parent.anchor, leadingT);
      this._drawScoreMeter(
        ctx,
        frame,
        ex,
        ey,
        sb.enemy.parent,
        sb.enemy.meter,
        rivalPalette,
        false,
        state.rivalFraction
      );
      this._drawAnchoredText(ctx, frame, ex, ey, sb.enemy.parent, sb.enemy.score, rivalText, scoreFontVirt);
    }

    return true;
  }

  draw(ctx, vw, vh, state) {
    if (!this.ready || !state?.hud) {
      return {
        mountDrawn: false,
        hidesCarriedWeapon: false,
        hidesCarriedReticle: false,
        scoreDrawn: false,
      };
    }
    const hud = state.hud;
    const alive = state.alive ?? hud.alive ?? true;
    const gameplayActive = state.gameplayActive ?? true;
    const mount = this.resolveMount(hud);
    const mountDrawn =
      gameplayActive && alive
        ? this.drawMountReticle(ctx, vw, vh, hud, {
            reticleAnchor: state.reticleAnchor,
            locked: state.locked,
          })
        : false;
    const scoreDrawn = this.drawScorePanel(ctx, vw, vh, hud, {
      timeSec: state.timeSec,
      ownColor: state.ownColor,
      rivalColor: state.rivalColor,
    });
    return {
      mountDrawn,
      hidesCarriedWeapon: mount.hidesCarriedWeapon,
      hidesCarriedReticle: mount.hidesCarriedReticle,
      scoreDrawn,
    };
  }
}
