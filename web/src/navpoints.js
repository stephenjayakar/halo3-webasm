// CHUD keeps one tracker per waypoint. The game chooses the targets, icons,
// fades, range label, size, sticky turning direction and screen clipping.
// Canvas records the original sprite and glyph stack in the flat HUD layer.
export class Navpoints {
  constructor() {
    this.turns = new Map();
    this.lastTick = -1;
  }

  project(wasm, camera, vw, vh, points) {
    const n = Math.min(20, points.length);
    if (!n || !camera || !wasm?.sim_nav_scratch) return null;
    const ptr = wasm.sim_nav_scratch();
    const buf = new Float32Array(wasm.memory.buffer, ptr, 24 + n * 8);
    buf.set(camera.view, 0);
    buf.set(camera.eye, 16);
    buf[19] = camera.near;
    buf[20] = Math.round(vw);
    buf[21] = Math.round(vh);
    buf[22] = camera.sx;
    buf[23] = camera.sy;
    for (let i = 0; i < n; ++i) {
      const j = 24 + i * 8, p = points[i];
      buf.set(p.point, j);
      buf[j+3] = this.turns.get(p.id) ?? 0;
      buf[j+4] = p.show ? 1 : 0;
    }
    wasm.sim_nav_project(n);
    this.turns.clear();
    for (let i = 0; i < n; ++i) this.turns.set(points[i].id, buf[27+i*8]);
    return buf.subarray(24);
  }

  draw(ctx, vw, vh, hud, widgets, camera, wasm) {
    const points = hud.navpoints;
    const meta = widgets.meta, colors = meta?.navpoints;
    if (!points?.length || !colors || !widgets.atlas) {
      this.turns.clear();
      return;
    }
    if (hud.tick < this.lastTick || this.round !== hud.round_index) this.turns.clear();
    this.round = hud.round_index;
    this.lastTick = hud.tick;
    const rows = this.project(wasm, camera, vw, vh, points);
    if (!rows) return;
    const {unit} = widgets.computeFrame(vw, vh);
    const {font, atlas} = widgets;
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    for (let j = 0; j < rows.length; j += 8) {
      const p = points[j/8];
      const x = rows[j+5], offscreen = rows[j+7] !== 0;
      let y = rows[j+6];
      if (!Number.isFinite(x+y) || p.alpha <= 0 || (offscreen && !p.show)) continue;
      ctx.globalAlpha = p.alpha;
      const scale = unit * p.scale;
      const sprite = (slot, seq, idx) => {
        const rect = meta.rects['nav_' + slot + '_' + seq + '_' + idx];
        if (!rect) return;
        const [sx,sy,w,h] = rect;
        y -= h*scale;
        ctx.drawImage(atlas,sx,sy,w,h,x-w*scale/2,y,w*scale,h*scale);
      };
      const label = (text, progress, fromRight) => {
        if (!font || !text || progress <= 0) return;
        const px = font.em * scale;
        const w = font.width(text, px);
        if (progress < 1) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x-w/2+(fromRight ? w*(1-progress) : 0), y-px, w*progress, px);
          ctx.clip();
        }
        ctx.fillStyle = colors[p.text_color];
        font.draw(ctx,text,x,y,px);
        if (progress < 1) ctx.restore();
        y -= px;
      };
      if (p.arrow !== -1) sprite(p.color, 1, p.arrow);
      if (offscreen) continue;
      if (p.progress > 0) label(p.distance.toFixed(1)+"m",p.progress,false);
      const target = p.selected > 0 && hud.scoreboard?.find(s=>s.player_index===p.id);
      if (target) label(target.name + (p.label ? "-"+p.label : ""),p.selected,true);
      else if (p.label) label(p.label,1,false);
      if (p.icon !== -1) sprite(p.text_color,0,p.icon);
    }
    ctx.restore();
  }
}
