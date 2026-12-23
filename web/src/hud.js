import { aimHeight } from "./projection.js";
import { isMobileGpu } from "./postprocess.js";
import { sightScale, CanvasRecorder } from "./curved_hud.js";
import { Binoculars } from "./binoculars.js";
import { HudWidgets } from "./widgets.js";
import { Navpoints } from "./navpoints.js";
import { MatchHud } from "./match_hud.js";
import { HudMessages } from "./messages.js";
import { Scoreboard } from "./scoreboard.js";

// chud_draw.cpp::chud_apply_widget_animation_definition_template. Evaluate
// the input curve before interpolating the surrounding millisecond keys.
export function chudValue(track, fraction, period, fallback) {
  if (!track) return fallback;
  const x = Math.max(0, Math.min(1, fraction));
  let t = 0;
  for (const coefficient of track.curve) t = t*x + coefficient;
  t *= period;
  const keys = track.keys;
  for (let i = 1; i < keys.length; ++i) {
    const [a, va] = keys[i-1], [b, vb] = keys[i];
    if (t <= b) return va + (vb-va) * Math.max(0,(t-a)/(b-a));
  }
  return keys.at(-1)[1];
}

export class HudOverlay {
  constructor(canvas, curved = null) {
    this.curved = curved;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this._rawClearRect = this.ctx.clearRect.bind(this.ctx);
    this._overlay = new CanvasRecorder(this.ctx);
    this.ctx.clearRect = (x, y, w, h) => {
      if (x <= 0 && y <= 0 && w >= this.canvas.width && h >= this.canvas.height) {
        this._overlay.markCleared(this.canvas.width, this.canvas.height);
      } else {
        this._overlay.invalidate(false);
      }
      return this._rawClearRect(x, y, w, h);
    };
    this.showScoreboard = false;
    this.widgets = new HudWidgets();
    this.navpoints = new Navpoints();
    this.binoculars = new Binoculars();
    this.matchHud = new MatchHud();
    this.scoreboard = new Scoreboard();
    this.messages = new HudMessages();
  }

  resize() {
    const rawDpr = (typeof window !== "undefined" ? window.devicePixelRatio : globalThis.devicePixelRatio) || 1;
    const dpr = Math.min(rawDpr, isMobileGpu() ? 1.5 : 2);
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this._overlay.invalidate(true);
    }
    return { w, h, dpr };
  }

  drawEditor(state,timeSec,menuOpen=false) {
    const {w,h,dpr}=this.resize();
    const rec=this._overlay.begin(w,h,dpr,dpr);
    this.widgets.drawEditor(rec,w/dpr,h/dpr,state,timeSec,menuOpen);
    this._overlay.commit(this.ctx,this._rawClearRect,w,h);
  }

  draw(hud, memBuffer, renderPtr, timeSec, gameplayActive, worldFovY = 0.75920335, ownColor, navCamera) {
    const { w, h, dpr } = this.resize();
    const rec = this._overlay.begin(w, h, dpr, dpr);
    if (!hud) {
      this._overlay.commit(this.ctx, this._rawClearRect, w, h);
      return;
    }

    const vw = w / dpr;
    const vh = h / dpr;

    // chud.cpp::chud_can_draw_for_user suppresses the in-helmet HUD
    // for the entire time the scoreboard screen is displayed.
    if (this.showScoreboard || hud.match_over || hud.round_over || hud.waiting_for_next_round) {
      this.scoreboard.draw(rec, vw, vh, hud, {timeSec,ownColor,mapName:this.mapName,emblems:this.emblems,controls:this.controlHints});
      this._overlay.commit(this.ctx, this._rawClearRect, w, h);
      return;
    }

    // Extract camera/local unit fallbacks from H3RF
    let localShield = hud.shield_frac ?? hud.shield ?? 1;
    let localOvershield = hud.overshield_frac ?? hud.overshield ?? 0;
    let localAlive = hud.alive ?? true;
    let zoomLevel = hud.zoom_level ?? -1;
    let dmgFlash = hud.damage_flash ?? 0;
    let flareAlpha = 0;
    let camYaw = 0, camPitch = 0, camX = 0, camY = 0, camZ = 0;
    const fallbackBlips = [];
    this.aimY = vh * 0.5;
    let inHelmet = false;

    if (memBuffer && renderPtr) {
      const hdr = new Uint32Array(memBuffer, renderPtr, 16);
      if (hdr[0] === 0x46523348) {
        const f = new Float32Array(memBuffer, renderPtr, hdr[13]);
        const camOff = hdr[2];
        camX = f[camOff]; camY = f[camOff + 1]; camZ = f[camOff + 2];
        camYaw = f[camOff + 3];
        camPitch = f[camOff + 4];
        inHelmet = !f[camOff + 7];
        this.aimY = aimHeight(vh, f[camOff + 30], f[camOff + 33]);
        if (hud.zoom_level === undefined) zoomLevel = f[camOff + 6];
        flareAlpha = f[camOff + 10];
        if (hud.damage_flash === undefined) dmgFlash = f[camOff + 11];

        const uc = hdr[3], uo = hdr[4];
        let localTeam = hud.team ?? -1;
        for (let i = 0; i < uc; i++) {
          const o = uo + i * 30;
          if (f[o + 16] > 0.5) {
            localShield = f[o + 11];
            localOvershield = f[o + 12];
            localAlive = f[o + 8] > 0.5;
            localTeam = Math.round(f[o + 6]);
            break;
          }
        }
        if (hud.radar_blips == null && hud.motion_sensor == null) {
          for (let i = 0; i < uc; i++) {
            const o = uo + i * 30;
            if (f[o + 16] > 0.5 || f[o + 8] < 0.5 || f[o + 13] > 0.45) continue;
            const dx = f[o] - camX, dy = f[o + 1] - camY, dz = f[o + 2] - (camZ - 0.55);
            const enemy = localTeam < 0 || Math.round(f[o + 6]) !== localTeam;
            fallbackBlips.push({ dx, dy, dz, enemy });
          }
        }
      }
    }

    // Screen damage / shield / flare / low-shield vignettes
    if (dmgFlash > 0.02) {
      const g = rec.createRadialGradient(vw * 0.5, vh * 0.5, vh * 0.25, vw * 0.5, vh * 0.5, vw * 0.7);
      g.addColorStop(0, "rgba(255,30,20,0)");
      g.addColorStop(1, `rgba(220,25,15,${Math.min(0.6, dmgFlash * 0.55)})`);
      rec.fillStyle = g;
      rec.fillRect(0, 0, vw, vh);
    }
    if (hud.has_shields !== false && localShield < 0.26 && localAlive) {
      const pulse = 0.14 + 0.12 * Math.sin(timeSec * 12);
      const g = rec.createRadialGradient(vw * 0.5, vh * 0.5, vh * 0.35, vw * 0.5, vh * 0.5, vw * 0.72);
      g.addColorStop(0, "rgba(255,35,25,0)");
      g.addColorStop(1, `rgba(255,40,30,${pulse})`);
      rec.fillStyle = g;
      rec.fillRect(0, 0, vw, vh);
    }
    if (flareAlpha > 0.02) {
      rec.fillStyle = `rgba(255,252,240,${Math.min(0.92, flareAlpha)})`;
      rec.fillRect(0, 0, vw, vh);
    }

    const weaponId = hud.weapon?.id || hud.player?.weapon_id || "";
    if (weaponId !== this._lastWeapon || zoomLevel !== this._lastZoom) {
      this._lastWeapon = weaponId;
      this._lastZoom = zoomLevel;
      this._zoomStart = timeSec;
    }
    this._zoomMs = Math.max(0, (timeSec - this._zoomStart) * 1000);
    // CHUD unit misc bit 6 selects the biped binoculars when
    // weapon_rotate_zoom_level has no weapon-specific zoom level.
    const binocs=inHelmet && localAlive && hud.binoculars && zoomLevel>=0;
    if (binocs) {
      this.binoculars.draw(rec,vw,vh,hud,{camYaw,camPitch,timeSec,elapsedMs:this._zoomMs,
        distanceWU:hud.target_distance,aimY:this.aimY,wasm:this.wasm,font:this.widgets.font});
    } else if (zoomLevel >= 0 && localAlive) {
      this._drawScope(rec, vw, vh, zoomLevel, weaponId);
    }

    const mount=this.matchHud.resolveMount(hud);
    if (gameplayActive && localAlive && !binocs) {
      this.sightScale = sightScale(this.widgets.meta.virtual, inHelmet, this.aimY/vh);
      if (mount.hasMountReticle) this.matchHud.drawMountReticle(rec,vw,vh,hud,{reticleAnchor:[vw*0.5,this.aimY], sightScale:this.sightScale});
      else if(!mount.hidesCarriedReticle) this._drawReticle(rec, vw, vh, hud, timeSec);
    }

    this.navpoints.draw(rec,vw,vh,hud,this.widgets,navCamera,this.wasm);
    const layer = this.curved?.begin(w,h,dpr) ?? rec;
    if(localAlive) {
      this.widgets.draw(layer,vw,vh,{hud,inHelmet,hideBinoculars:binocs,shield:localShield,overshield:localOvershield,
        blips:hud.radar_blips ?? fallbackBlips,camYaw,jammed:hud.jammed,timeSec,hideInventory:mount.hidesCarriedWeapon});
    }
    this.matchHud.drawScorePanel(layer,vw,vh,hud,{timeSec,ownColor});
    this.messages.draw(layer, vw, vh, hud, { timeSec, localAlive, controls:this.controlHints });
    this._overlay.commit(this.ctx, this._rawClearRect, w, h);
    this.curved?.composite(inHelmet);
  }

  loadReticles(meta, atlas) {
    this.chud = meta;
    // One decoded alpha atlas, tinted once per HUD color, with no pixel
    // readbacks or intermediate canvases in the frame loop.
    this.reticles = [...meta.colors, "#000000"].map(color => {
      const image = document.createElement("canvas");
      image.width = atlas.width;
      image.height = atlas.height;
      const c = image.getContext("2d");
      c.drawImage(atlas, 0, 0);
      c.globalCompositeOperation = "source-in";
      c.fillStyle = color;
      c.fillRect(0, 0, image.width, image.height);
      return image;
    });
    atlas.close?.();
    this._overlay.invalidate(false);
  }

  // interface/chud/chud_draw.cpp chud_compute_geometry_common and
  // chud_bitmap_widget_compute_geometry. Anchor 4 follows the projected aim.
  _drawWidget(ctx, vw, vh, row, tint, input=0, anchor=null) {
    const [sx, sy, width, height] = this.chud.rects[row.image];
    const units = vh / this.chud.height;
    // Adjacent mirrored mask quads must end on the same device pixel.
    // Otherwise Canvas antialiases each edge independently, leaving a
    // light stripe across the scope. Keep the actual crosshair subpixel.
    const dpr = row.flags & 4 ? ctx.getTransform().a : 0;
    const snap = v => dpr ? Math.round(v * dpr) / dpr : v;
    const w = snap(width * units * row.scale[0]), h = snap(height * units * row.scale[1]);
    const x = row.offset[0] * units - (row.origin[0] + 1) * w * 0.5;
    const y = row.offset[1] * units - (row.origin[1] + 1) * h * 0.5;
    const image = this.reticles[tint];
    let rotation=0, scale=1, alpha=1;
    if (row.animation) {
      const {ms,repeat,tracks} = row.animation;
      const elapsed = this._zoomMs ?? 0;
      const fraction = row.input === 1 ? input : (repeat ? elapsed % ms : elapsed) / ms;
      rotation = chudValue(tracks.rotation,fraction,ms,0);
      scale = chudValue(tracks.scale,fraction,ms,1);
      alpha = chudValue(tracks.alpha,fraction,ms,1);
    }
    // CHUD bitmap flip flags repeat the quad across the reticle axes.
    for (let i = 0; i <= (row.flags & 1); i++) {
      for (let j = 0; j <= ((row.flags >> 1) & 1); j++) {
        ctx.save();
        ctx.translate(snap(anchor?.x ?? vw*0.5), snap(anchor?.y ?? this.aimY ?? vh*0.5));
        if (row.role === "reticle" && this.sightScale) ctx.scale(...this.sightScale);
        if (rotation) ctx.rotate(rotation);
        ctx.globalAlpha *= alpha;
        ctx.scale(i ? -scale : scale, j ? -scale : scale);
        ctx.drawImage(image, sx, sy, width, height, x, y, w, h);
        if (row.flags & 4) {
          // Extend the edge texels of the mask beyond the viewport.
          const right = sx + width - 1, bottom = sy + height - 1;
          ctx.drawImage(image, right, sy, 1, height, x+w, y, vw, h);
          ctx.drawImage(image, sx, bottom, width, 1, x, y+h, w, vh);
          ctx.drawImage(image, right, bottom, 1, 1, x+w, y+h, vw, vh);
        }
        ctx.restore();
      }
    }
  }

  _drawReticle(ctx, vw, vh, hud, timeSec) {
    const cx = vw * 0.5, cy = this.aimY ?? vh * 0.5;
    const anchor=hud.lock_uv ? {x:hud.lock_uv.x*vw,y:hud.lock_uv.y*vh} : hud.lock_anchor;
    const id = hud.weapon?.id ?? hud.player?.weapon_id ?? hud.weapon_id;
    const tint = hud.red_reticle ? 1 : hud.friendly_reticle ? 2 : 0;
    const zoom = 1 << ((hud.zoom_level ?? hud.player?.zoom_level ?? -1) + 1);
    ctx.save();
    for (const row of this.chud.groups[id] || []) {
      if (row.role === "scope" || row.role === "detail") continue;
      if (row.zoom && !(row.zoom & zoom)) continue;
      if (row.state === 8 && !hud.headshot_reticle) continue;
      // chud.cpp, active_flags_4 bit 7 is the charged lock graphic.
      if (row.state === 128 && !hud.plasma_lock) continue;
      if (row.state === 127 && hud.plasma_lock) continue;
      if (row.misc === 2 && !hud.locked || row.misc === 4 && hud.locked) continue;
      if (row.tracking && !anchor || row.lock_flash && !hud.locking) continue;
      this._drawWidget(ctx, vw, vh, row, row.misc === 2 ? 1 : tint, hud.weapon?.charge ?? 0,
        row.tracking ? anchor : null);
    }

    // Hitmarker / Killmarker
    if ((hud.hit_marker || 0) > 0 || (hud.kill_marker || 0) > 0) {
      const isKill = (hud.kill_marker || 0) > 0;
      ctx.strokeStyle = isKill ? "#ff3b30" : "#ffffff";
      ctx.lineWidth = isKill ? 2.4 : 1.8;
      const s = isKill ? 12 : 8;
      ctx.beginPath();
      ctx.moveTo(cx - s, cy - s); ctx.lineTo(cx - 4, cy - 4);
      ctx.moveTo(cx + s, cy - s); ctx.lineTo(cx + 4, cy - 4);
      ctx.moveTo(cx - s, cy + s); ctx.lineTo(cx - 4, cy + 4);
      ctx.moveTo(cx + s, cy + s); ctx.lineTo(cx + 4, cy + 4);
      ctx.stroke();
    }

    // Directional damage indicator
    if (hud.damage_angle !== undefined && hud.damage_angle !== null && (hud.damage_flash || 0) > 0.05) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(hud.damage_angle);
      ctx.fillStyle = `rgba(255, 45, 35, ${Math.min(0.9, hud.damage_flash)})`;
      ctx.beginPath();
      ctx.moveTo(0, -110);
      ctx.lineTo(-14, -84);
      ctx.lineTo(14, -84);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    void timeSec;
    ctx.restore();
  }

  _drawScope(ctx, vw, vh, zoomLevel, weaponId) {
    const groups = this.chud.groups[weaponId] || [];
    const zoom = 1 << (zoomLevel+1);
    for (const row of groups) {
      if (row.zoom && !(row.zoom & zoom)) continue;
      if (row.role === "scope") this._drawWidget(ctx, vw, vh, row, 3);
      if (row.role === "detail") this._drawWidget(ctx, vw, vh, row, 0);
    }
  }
}
