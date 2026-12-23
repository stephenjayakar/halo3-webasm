import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hudMesh, hudProjection } from "../web/src/curved_hud.js";
import { HudWidgets, REPLACED_WIDGETS } from "../web/src/widgets.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

const CANONICAL_WEAPONS = [
  "assault_rifle",
  "battle_rifle",
  "covenant_carbine",
  "smg",
  "smg_silenced",
  "magnum",
  "automag",
  "shotgun",
  "sniper_rifle",
  "beam_rifle",
  "plasma_pistol",
  "plasma_rifle",
  "plasma_rifle_red",
  "spike_rifle",
  "excavator",
  "needler",
  "brute_shot",
  "rocket_launcher",
  "spartan_laser",
  "flak_cannon",
  "sentinel_gun",
  "energy_blade",
  "gravity_hammer",
  "flamethrower",
  "machinegun_turret",
  "plasma_cannon",
  "missile_pod",
  "golf_club",
];

const DUAL_WEAPONS = [
  "smg",
  "magnum",
  "plasma_pistol",
  "plasma_rifle",
  "plasma_rifle_red",
  "spike_rifle",
  "excavator",
];

const DEPLOYABLE_EQUIPMENT = [
  "bubbleshield",
  "regenerator",
  "powerdrain",
  "gravlift",
  "tripmine",
  "instantcover",
  "superflare",
  "jammer",
  "autoturret",
];

const CANONICAL_GRENADES = [
  "frag_grenade",
  "plasma_grenade",
  "claymore_grenade",
  "firebomb_grenade",
];

function readPngDimensions(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    assert.equal(buf[i], sig[i], `PNG signature byte ${i}`);
  }
  assert.equal(buf.toString("ascii", 12, 16), "IHDR");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function createMockCtx(atlasW, atlasH) {
  const stack = [];
  let mat = [1, 0, 0, 1, 0, 0];
  let alpha = 1;
  const draws = [];
  const texts = [];
  const clips = [];

  const transformPoint = (x, y) => [
    mat[0] * x + mat[2] * y + mat[4],
    mat[1] * x + mat[3] * y + mat[5],
  ];

  return {
    draws,
    texts,
    clips,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    fillStyle: "#ffffff",
    get globalAlpha() {
      return alpha;
    },
    set globalAlpha(v) {
      assert.ok(Number.isFinite(v), `non-finite globalAlpha ${v}`);
      alpha = v;
    },
    save() {
      stack.push({ mat: mat.slice(), alpha });
    },
    restore() {
      assert.ok(stack.length > 0, "restore underflow");
      const prev = stack.pop();
      mat = prev.mat;
      alpha = prev.alpha;
    },
    translate(tx, ty) {
      assert.ok(Number.isFinite(tx) && Number.isFinite(ty), `translate(${tx}, ${ty})`);
      mat = [
        mat[0],
        mat[1],
        mat[2],
        mat[3],
        mat[0] * tx + mat[2] * ty + mat[4],
        mat[1] * tx + mat[3] * ty + mat[5],
      ];
    },
    scale(sx, sy) {
      assert.ok(Number.isFinite(sx) && Number.isFinite(sy), `scale(${sx}, ${sy})`);
      mat = [mat[0] * sx, mat[1] * sx, mat[2] * sy, mat[3] * sy, mat[4], mat[5]];
    },
    beginPath() {},
    moveTo(x, y) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
    },
    lineTo(x, y) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
    },
    closePath() {},
    clip() {
      clips.push(mat.slice());
    },
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      assert.ok(img, "drawImage missing atlas");
      for (const [k, v] of Object.entries({ sx, sy, sw, sh, dx, dy, dw, dh })) {
        assert.ok(Number.isFinite(v), `drawImage ${k}=${v} not finite`);
      }
      assert.ok(sw > 0 && sh > 0, `drawImage non-positive src size ${sw}x${sh}`);
      assert.ok(
        sx >= -1e-3 && sy >= -1e-3 && sx + sw <= atlasW + 1e-3 && sy + sh <= atlasH + 1e-3,
        `drawImage src [${sx},${sy},${sw},${sh}] out of atlas ${atlasW}x${atlasH}`
      );
      const p0 = transformPoint(dx, dy);
      const p1 = transformPoint(dx + dw, dy + dh);
      draws.push({
        sx,
        sy,
        sw,
        sh,
        x0: Math.min(p0[0], p1[0]),
        y0: Math.min(p0[1], p1[1]),
        x1: Math.max(p0[0], p1[0]),
        y1: Math.max(p0[1], p1[1]),
        alpha,
      });
    },
    fillText(text, x, y) {
      assert.equal(typeof text, "string");
      assert.ok(text.length > 0, "empty fillText");
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `fillText(${x}, ${y})`);
      const p = transformPoint(x, y);
      texts.push({ text, x: p[0], y: p[1], color: this.fillStyle, alpha });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced save/restore: ${stack.length}`);
    },
  };
}

const meta = JSON.parse(readFileSync(path.join(assetsDir, "widgets.json"), "utf8"));
const pngBuf = readFileSync(path.join(assetsDir, "widgets.png"));
const pngSize = readPngDimensions(pngBuf);

assert.equal(meta.format, "H3WD1");
assert.equal(meta.virtual.width, 1280);
assert.equal(meta.virtual.height, 720);
assert.ok(pngSize.width > 0 && pngSize.height > 0);
assert.ok(Object.keys(meta.rects).length >= 100);

for (const [key, rect] of Object.entries(meta.rects)) {
  assert.equal(rect.length, 4, `rect ${key}`);
  const [x, y, w, h] = rect;
  assert.ok(w > 0 && h > 0, `rect ${key} non-positive size`);
  assert.ok(
    x >= 0 && y >= 0 && x + w <= pngSize.width && y + h <= pngSize.height,
    `rect ${key} out of bounds`
  );
}

const assertSprite = (key, label) => {
  assert.equal(typeof key, "string", `${label} sprite key not string`);
  assert.ok(meta.rects[key], `${label} undefined sprite '${key}'`);
};

// Verify shield refs
assertSprite(meta.shield.border.image, "shield.border.image");
assertSprite(meta.shield.border.flash, "shield.border.flash");
assertSprite(meta.shield.meter.empty, "shield.meter.empty");
assertSprite(meta.shield.meter.fill, "shield.meter.fill");
assertSprite(meta.shield.meter.low, "shield.meter.low");
assert.equal(meta.shield.meter.overshields.length, 3);
for (const k of meta.shield.meter.overshields) assertSprite(k, "shield.overshield");
assertSprite(meta.shield.bleed.image, "shield.bleed");

// Verify motion sensor refs
assertSprite(meta.motion_sensor.body.image, "motion_sensor.body");
assertSprite(meta.motion_sensor.ping.image, "motion_sensor.ping");
assertSprite(meta.motion_sensor.range_25m.image, "motion_sensor.range_25m");
for (const role of ["enemy", "friend", "self"]) {
  assert.equal(meta.motion_sensor.blips[role].length, 4);
  for (const k of meta.motion_sensor.blips[role]) assertSprite(k, `blip.${role}`);
}

// Verify grenades
assert.deepEqual(
  meta.grenades.map((g) => g.id),
  CANONICAL_GRENADES
);
for (const g of meta.grenades) {
  assertSprite(g.schematic.image, `grenade.${g.id}.schematic`);
  assertSprite(g.highlight.image, `grenade.${g.id}.highlight`);
}

// Verify equipment
for (const eid of DEPLOYABLE_EQUIPMENT) {
  assert.ok(meta.equipment[eid], `missing equipment ${eid}`);
  assertSprite(meta.equipment[eid].schematic.image, `equipment.${eid}`);
}

// Verify all 28 weapons + ballistic layouts
for (const wid of CANONICAL_WEAPONS) {
  const w = meta.weapons[wid];
  assert.ok(w, `missing weapon ${wid}`);
  assert.ok(w.right, `missing right slot for ${wid}`);
  for (const side of ["right", "left"]) {
    const slot = w[side];
    if (!slot) continue;
    assertSprite(slot.schematic.image, `${wid}.${side}.schematic`);
    if (slot.divider) assertSprite(slot.divider.image, `${wid}.${side}.divider`);
    if (slot.border) assertSprite(slot.border.image, `${wid}.${side}.border`);
    if (slot.border_flash) assertSprite(slot.border_flash.image, `${wid}.${side}.border_flash`);
    assert.ok(slot.meter, `missing meter for ${wid}.${side}`);
    assertSprite(slot.meter.fill, `${wid}.${side}.meter.fill`);
    assertSprite(slot.meter.empty, `${wid}.${side}.meter.empty`);
    if (slot.meter.kind === "ballistic") {
      assertSprite(slot.meter.flash, `${wid}.${side}.meter.flash`);
      const layout = meta.ballistic[slot.meter.seq];
      assert.ok(layout && layout.count > 0, `missing ballistic layout ${slot.meter.seq}`);
      const [, , sw, sh] = meta.rects[slot.meter.fill];
      if (layout.kind === "rects") {
        assert.equal(layout.rects.length, layout.count);
        for (const [rx, ry, rw, rh] of layout.rects) {
          assert.ok(rx >= 0 && ry >= 0 && rw > 0 && rh > 0 && rx + rw <= sw && ry + rh <= sh);
        }
      } else {
        assert.equal(layout.kind, "slant");
        assert.equal(layout.cuts.length, layout.count);
        assert.ok(Number.isFinite(layout.slope));
      }
    }
  }
  if (w.backpack) assertSprite(w.backpack.schematic.image, `${wid}.backpack`);
}
for (const wid of DUAL_WEAPONS) {
  assert.ok(meta.weapons[wid].left, `dual weapon ${wid} missing left slot`);
}

// Verify unloaded HudWidgets returns false cleanly
const unloaded = new HudWidgets();
assert.equal(unloaded.ready, false);
assert.equal(unloaded.replaces, REPLACED_WIDGETS);
const emptyCtx = createMockCtx(pngSize.width, pngSize.height);
assert.equal(unloaded.draw(emptyCtx, 1280, 720, { hud: {} }), false);
assert.equal(emptyCtx.draws.length, 0);

// Exercise loaded HudWidgets across viewports and states
const mockAtlas = { width: pngSize.width, height: pngSize.height };
const widgets = new HudWidgets(meta, mockAtlas);
assert.equal(widgets.ready, true);
assert.equal(meta.visor.length,4);
assert.equal(meta.visor.filter(x => x.placement.flags & 1).length,3);
for (const [width,height] of [[640,480],[1280,720],[2560,1080],[3440,1440]]) {
  const ctx = createMockCtx(pngSize.width,pngSize.height);
  widgets.drawVisor(ctx,width,height);
  ctx.assertBalanced();
  assert.equal(ctx.draws.length,7);
  const edges = ctx.draws;
  assert.ok(Math.min(...edges.map(d => d.x0)) <= .01 * width);
  assert.ok(Math.max(...edges.map(d => d.x1)) >= .99 * width);
  for (const d of edges) {
    assert.ok(d.y1 < .32 * height || d.y0 > .6 * height, "visor covers aim");
  }
}
// Independent reference for chud_util_fx::normals_interpolate. Check the
// projected mesh, including the part of the visor outside the safe frame.
const normalize = a => a.map(x => x/Math.hypot(...a));
function spherical(a,b,t) {
  const angle = Math.acos(a.reduce((sum,x,i) => sum+x*b[i],0));
  return a.map((x,i) => (x*Math.sin((1-t)*angle)+b[i]*Math.sin(t*angle))/Math.sin(angle));
}
for (const amount of [0,1]) {
  const {vertices,indices} = hudMesh(meta.virtual,amount);
  const {curvature:{fov,aspect,depth},safe:[sx,sy]}=meta.virtual;
  const tangent = amount ? fov : .017453292;
  const [tx,ty,tz] = normalize([Math.tan(tangent*aspect),Math.tan(tangent),1]);
  const d = amount ? depth : -.9;
  assert.ok(indices.every(i => i*4 < vertices.length));
  for(let i=0;i<vertices.length;i+=4) {
    const u = (vertices[i+2]-.5)/sx+.5, v = (vertices[i+3]-.5)/sy+.5;
    const top = spherical([-tx,ty,tz],[tx,ty,tz],u);
    const bottom = spherical([-tx,-ty,tz],[tx,-ty,tz],u);
    const [x,y,z] = normalize(spherical(top,bottom,v));
    assert.ok(Math.abs(vertices[i]-sx*x*(tz+d)/tx/(z+d)) < 1e-6);
    assert.ok(Math.abs(vertices[i+1]-sy*y*(tz+d)/ty/(z+d)) < 1e-6);
  }
  const project = hudProjection(meta.virtual,amount);
  assert.ok(Math.hypot(...project(.5,.5)) < 1e-8);
  const corner = project(.5+.5*sx,.5-.5*sy);
  assert.ok(Math.hypot(corner[0]-sx,corner[1]-sy) < 1e-7);
}

for (const [vw, vh] of [
  [1280, 720],
  [1920, 1080],
  [1024, 768],
  [2560, 1080],
]) {
  const ctx = createMockCtx(pngSize.width, pngSize.height);
  const ok = widgets.draw(ctx, vw, vh, {
    hud: {
      weapon: { id: "assault_rifle", mag: 24, mag_max: 32, reserve: 160, uses_battery: false },
      secondary: { id: "battle_rifle" },
      grenades: [2, 1, 0, 2],
      active_grenade: 0,
      equipment: { id: "bubbleshield" },
      radar_blips: [
        { dx: 3, dy: 2, dz: 0, enemy: true },
        { dx: -2, dy: 4, dz: 1.5, enemy: false },
        { dx: 1, dy: -3, dz: -1.4, enemy: true },
        { dx: 20, dy: 20, dz: 0, enemy: true },
      ],
    },
    shield: 0.75,
    overshield: 0,
    camYaw: 0.4,
    jammed: false,
    timeSec: 0.6,
  });
  assert.equal(ok, true);
  ctx.assertBalanced();
  assert.ok(ctx.draws.length >= 16, `expected >=16 sprite draws at ${vw}x${vh}, got ${ctx.draws.length}`);
  assert.ok(ctx.texts.length >= 4, `expected >=4 text draws at ${vw}x${vh}, got ${ctx.texts.length}`);
  for (const d of ctx.draws) {
    assert.ok(d.x0 >= -20 && d.x1 <= vw + 20 && d.y0 >= -20 && d.y1 <= vh + 20, `draw out of ${vw}x${vh}: ${JSON.stringify(d)}`);
  }
}

// Exercise every single weapon (including needler slant clip, energy heat/battery, turrets, golf club)
for (const wid of CANONICAL_WEAPONS) {
  const slot = meta.weapons[wid].right;
  const isEnergy = slot.meter.kind === "energy" && slot.meter.source !== "loaded";
  for (const frac of [1.0, 0.45, 0.12, 0.0]) {
    const ctx = createMockCtx(pngSize.width, pngSize.height);
    const wState = isEnergy
      ? { id: wid, uses_battery: true, battery: frac, heat: 1 - frac }
      : { id: wid, uses_battery: false, mag: Math.round(32 * frac), mag_max: 32, reserve: Math.round(96 * frac) };
    assert.equal(widgets.drawWeapon(ctx, 1280, 720, { weapon: wState, secondary: { id: "magnum" } }, 0.4), true);
    ctx.assertBalanced();
    assert.ok(ctx.draws.length >= 3, `${wid} frac=${frac} drew ${ctx.draws.length}`);
    if (wid === "needler" && frac > 0) {
      assert.equal(ctx.clips.length, 1, "needler should use slant polygon clip");
    }
  }
}

// Exercise dual-wielding + equipment vertical shift
for (const wid of DUAL_WEAPONS) {
  const ctxSingle = createMockCtx(pngSize.width, pngSize.height);
  const ctxDual = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawEquipment(ctxSingle, 1280, 720, { equipment: { id: "bubbleshield" } });
  widgets.drawEquipment(ctxDual, 1280, 720, {
    equipment: { id: "bubbleshield" },
    dual_weapon: { id: wid, mag: 10, mag_max: 20, reserve: 40 },
  });
  const expectedShift = meta.config.equip_y_dual * widgets.computeFrame(1280, 720).unit;
  assert.ok(
    Math.abs(ctxDual.draws[0].y0 - ctxSingle.draws[0].y0 - expectedShift) < 0.01,
    `dual equipment shift mismatch for ${wid}`
  );
  const ctxDW = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawWeapon(
    ctxDW,
    1280,
    720,
    {
      weapon: { id: wid, mag: 12, mag_max: 20, reserve: 40, battery: 0.7, heat: 0.35 },
      dual_weapon: { id: wid, mag: 8, mag_max: 20, reserve: 40, battery: 0.5, heat: 0.6 },
    },
    0.5
  );
  ctxDW.assertBalanced();
  assert.ok(ctxDW.draws.length >= 6, `dual ${wid} drew ${ctxDW.draws.length}`);
  const ctxGr = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawGrenades(ctxGr, 1280, 720, { grenades: [2, 2, 2, 2], dual_weapon: { id: wid } }, 0.5);
  assert.equal(ctxGr.draws.length, 0, "grenades hidden during dual-wield");
}

// Exercise low shield bleed + overshields 1..3
{
  const ctxLow = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawShield(ctxLow, 1280, 720, 0.15, 0, 0.1);
  ctxLow.assertBalanced();
  // Bleed has flags=1 (2 mirrored quads) + empty + low fill + flash border = 5 draws
  assert.equal(ctxLow.draws.length, 5, `low shield draws: ${ctxLow.draws.length}`);

  const ctxOS = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawShield(ctxOS, 1280, 720, 1.0, 1.25, 0.1);
  ctxOS.assertBalanced();
  // Empty + fill + 3 overshield layers + normal border = 6 draws
  assert.equal(ctxOS.draws.length, 6, `overshield draws: ${ctxOS.draws.length}`);
}

// Exercise all deployable equipment + powerup graceful fallback
for (const eid of DEPLOYABLE_EQUIPMENT) {
  const ctx = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(widgets.drawEquipment(ctx, 1280, 720, { equipment: `${eid}_equipment` }), true);
  assert.equal(ctx.draws.length, 1);
}
{
  const ctx = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(widgets.drawEquipment(ctx, 1280, 720, { equipment: { id: "powerup_blue" } }), false);
  assert.equal(ctx.draws.length, 0);
}

// Exercise motion sensor ping cycle + jammed state
{
  const ctxPing = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawMotionSensor(ctxPing, 1280, 720, [], 0, false, 0.9);
  const ctxQuiet = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawMotionSensor(ctxQuiet, 1280, 720, [], 0, false, 2.4);
  assert.equal(ctxPing.draws.length, 4); // body + ping + 25m + self
  assert.equal(ctxQuiet.draws.length, 3); // body + 25m + self

  const ctxJam = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawMotionSensor(
    ctxJam,
    1280,
    720,
    [{ dx: 2, dy: 2, dz: 0, enemy: true }],
    0,
    true,
    2.4
  );
  assert.equal(ctxJam.draws.length, 3);
  assert.equal(ctxJam.texts.length, 1);
  assert.equal(ctxJam.texts[0].text, "JAMMED");
}

console.log(
  `PASS verify_widgets: ${CANONICAL_WEAPONS.length} weapons, ${CANONICAL_GRENADES.length} grenades, ` +
    `${DEPLOYABLE_EQUIPMENT.length} equipment, ${Object.keys(meta.rects).length} sprites (${pngSize.width}x${pngSize.height})`
);
