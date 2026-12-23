// Browser side of the local profile. See c_player_profile.cpp, objects/emblems.cpp
// and render_method_submit.cpp. The shader receives the same six colour roles
// on the customization screen, first person arms, live models and bodies.
export function palette(profile) {
  const toDisplay = x => x <= .0031308 ? x * 12.92 : 1.055 * x ** (1/2.4) - .055;
  return profile.colors.map(c => c.linear.map(toDisplay));
}

export function readStyle(info, saved={}, icon=0, background=0) {
  const valid=(v,rows,fallback)=>Number.isInteger(v) && v>=0 && v<rows.length ? v : fallback;
  const colors=info.defaults.map((value,i)=>
    valid(saved.colors?.[i] ?? (i===0 ? saved.color : undefined),info.colors,value));
  return {colors,icon:valid(saved.icon,info.icons,icon),
    background:valid(saved.background,info.backgrounds,background),alternate:saved.alternate===true};
}

export function prepareStyle(palette,style) {
  return {colors:style.colors.slice(),rgb:new Float32Array(style.colors.slice(1).flatMap(i=>palette[i])),
    emblem:new Int32Array([style.icon,style.background,style.alternate?1:0])};
}

export function bindStyle(gl,u,texture,style) {
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.uniform1i(u.u_profileLayers,1);
  gl.uniform3fv(u.u_profileColors,style.rgb);
  gl.uniform3iv(u.u_emblem,style.emblem);
  gl.activeTexture(gl.TEXTURE0);
}

// R/G select the two icon channels. B selects a background mask from a
// separate frame. No opaque rectangle should remain around an emblem.
export function emblemPreview(ctx,atlas,colors,style) {
  const tmp=ctx.canvas;
  const read=frame=>{
    ctx.drawImage(atlas,64*(frame%16),64*Math.floor(frame/16),64,64,0,0,64,64);
    return ctx.getImageData(0,0,64,64);
  };
  const foreground=read(style.icon),background=read(style.background);
  const [a,b,c]=style.colors.slice(3).map(i=>colors[i]);
  for(let i=0;i<foreground.data.length;i+=4) {
    const px=foreground.data;
    const first=px[i]/255,second=style.alternate ? 0 : px[i+1]/255;
    const third=Math.max(0,1-first-second)*background.data[i+2]/255;
    const coverage=first+second+third;
    for(let k=0;k<3;k++)px[i+k]=coverage?255*(a[k]*first+b[k]*second+c[k]*third)/coverage:0;
    px[i+3]=255*coverage;
  }
  ctx.clearRect(0,0,tmp.width,tmp.height);
  ctx.putImageData(foreground,0,0);
}

export const PROFILE_FS=`
uniform highp sampler2D u_profileLayers;
uniform vec3 u_profileColors[5];
uniform ivec3 u_emblem;
vec3 profileTile(vec2 uv, int i) {
  vec2 origin=vec2(float(i%16),float(i/16))*64.0;
  return texture(u_profileLayers,(origin+clamp(uv*64.0,vec2(.5),vec2(63.5)))/vec2(1024.0,576.0)).rgb;
}
// First-person arms still use the compact profile atlas. Apply change colors in linear light.
vec3 armorLinearProfileColor(vec2 uv, int flags, vec3 primaryLin, vec3 secondaryLin, vec3 tertiaryLin) {
  if ((flags & 64) != 0) {
    vec2 front = profileTile(uv, u_emblem.x).rg;
    if (u_emblem.z != 0) front.g = 0.0;
    float back = max(0.0, 1.0 - front.r - front.g) * profileTile(uv, u_emblem.y).b;
    float alpha = front.r + front.g + back;
    if (alpha < 0.5) discard;
    vec3 c0 = h3SrgbToLinear(u_profileColors[2]);
    vec3 c1 = h3SrgbToLinear(u_profileColors[3]);
    vec3 c2 = h3SrgbToLinear(u_profileColors[4]);
    return (c0 * front.r + c1 * front.g + c2 * back) / alpha;
  }
  vec2 texel = clamp(uv * 256.0, vec2(0.5), vec2(255.5)) + vec2((flags & 256) != 0 ? 512.0 : 0.0, 320.0);
  vec3 mask = texture(u_profileLayers, texel / vec2(1024.0, 576.0)).rgb;
  if ((flags & 128) != 0) {
    if (mask.b < 0.5) discard;
    return tertiaryLin;
  }
  vec3 baseLin = h3SrgbToLinear(texture(u_profileLayers, (texel + vec2(256.0, 0.0)) / vec2(1024.0, 576.0)).rgb);
  vec3 mLin = h3SrgbToLinear(mask);
  vec3 tint = ((1.0 - mLin.r) + mLin.r * primaryLin) * ((1.0 - mLin.g) + mLin.g * secondaryLin);
  if ((flags & 256) != 0) tint *= ((1.0 - mLin.b) + mLin.b * tertiaryLin);
  return baseLin * tint;
}

`;
