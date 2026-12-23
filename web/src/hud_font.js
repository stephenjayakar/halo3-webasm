// text/font_group.cpp and text/font_package_types.h. Packed glyph coverage
// is decoded by tools/extract_fonts.py. The DOM uses separate scalable
// fonts so selects, keyboard navigation and text selection remain native.
export class HudFont {
  constructor(meta, atlas, makeCanvas) {
    if (meta?.format !== "H3FT1" || !meta.faces?.hud) throw new Error("Invalid UI font pack");
    this.face = meta.faces.hud;
    this.em = this.face.ascent + this.face.descent;
    this.atlas = atlas;
    this.makeCanvas = makeCanvas;
    this.cache = new Map();
  }

  width(text, px) {
    let advance = 0;
    for (const char of text) {
      const row = this.face.glyphs[char];
      if (!row) return null;
      advance += row[6];
    }
    return px * advance / this.em;
  }

  // Cache at the original size so animation, display scale and the fade
  // alpha never change the rasterization. Align on advances, not ink bounds.
  label(text, rgb, width) {
    const key = rgb + "\n" + text;
    const saved = this.cache.get(key);
    if (saved) {
      this.cache.delete(key);
      this.cache.set(key, saved);
      return saved;
    }
    const canvas = this.cache.size < 128 ? this.makeCanvas() : this.cache.values().next().value;
    if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value);
    const pad = 4;
    canvas.width = width + 2*pad;
    canvas.height = this.em + 2*pad;
    const ctx = canvas.getContext("2d");
    let x = pad;
    for (const char of text) {
      const [u,v,w,h,left,top,advance] = this.face.glyphs[char];
      if (w && h) ctx.drawImage(this.atlas,u,v,w,h,x+left,pad+this.face.ascent-top,w,h);
      x += advance;
    }
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = rgb;
    ctx.fillRect(0,0,canvas.width,canvas.height);
    this.cache.set(key, canvas);
    return canvas;
  }

  draw(ctx,text,x,y,px,maxWidth=Infinity) {
    const advance = this.width(text,this.em);
    if (!advance || advance>4096 || typeof ctx.fillStyle!=="string") return false;
    const scaled = Math.min(maxWidth,advance*px/this.em);
    const color = ctx.fillStyle;
    const rgba = /^rgba\(([\d, ]+),\s*([\d.]+)\)$/.exec(color);
    const image = this.label(text,rgba ? "rgb("+rgba[1]+")" : color,advance);
    const dx = ctx.textAlign==="center" ? scaled/2 : /^(right|end)$/.test(ctx.textAlign) ? scaled : 0;
    const dy = ctx.textBaseline==="middle" ? px/2 : ctx.textBaseline==="bottom" ? px :
      ctx.textBaseline==="alphabetic" ? px*this.face.ascent/this.em : 0;
    const sx = scaled/advance, sy = px/this.em;
    const alpha = ctx.globalAlpha;
    if (rgba) ctx.globalAlpha = alpha*Number(rgba[2]);
    ctx.drawImage(image,x-dx-(image.width-advance)*sx/2,y-dy-(image.height-this.em)*sy/2,
      image.width*sx,image.height*sy);
    if (rgba) ctx.globalAlpha = alpha;
    return true;
  }
}
