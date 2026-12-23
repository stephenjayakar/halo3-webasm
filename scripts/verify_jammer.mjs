import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HudWidgets } from "../web/src/widgets.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function readPngDimensions(buf) {
  assert.equal(buf.toString("ascii", 12, 16), "IHDR");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function createMockCtx(atlasW, atlasH) {
  const stack = [];
  let mat = [1, 0, 0, 1, 0, 0];
  let alpha = 1;
  const draws = [];
  const texts = [];

  const transformPoint = (x, y) => [
    mat[0] * x + mat[2] * y + mat[4],
    mat[1] * x + mat[3] * y + mat[5],
  ];

  return {
    draws,
    texts,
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
      mat = [mat[0] * sx, mat[1] * sx, mat[2] * sy, mat[3] * sy, mat[4], mat[5]];
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    clip() {},
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      assert.ok(img, "missing atlas");
      assert.ok(
        sx >= -1e-3 && sy >= -1e-3 && sx + sw <= atlasW + 1e-3 && sy + sh <= atlasH + 1e-3,
        `drawImage src [${sx},${sy},${sw},${sh}] out of atlas`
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
      const p = transformPoint(x, y);
      texts.push({ text, x: p[0], y: p[1], color: this.fillStyle, alpha });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced save/restore: ${stack.length}`);
    },
  };
}

// 1. Verify H3EK tag extraction via tools/jammer_data.py
const tagJson = execFileSync(
  "python",
  [path.join(root, "tools", "jammer_data.py"), "--check", "--json"],
  { encoding: "utf8" }
);
const tagData = JSON.parse(tagJson);
assert.equal(tagData.jammer.deployed.orbit.arm_time, 1.0);
assert.equal(tagData.jammer.deployed.orbit.noise_radius, 20.0);
assert.equal(tagData.jammer.deployed.orbit.noise_count, 20);
assert.equal(tagData.jammer.deployed.orbit.flash_radius, 10.0);
assert.equal(tagData.jammer.deployed.proximity_mine.self_destruct_time, 20.0);
assert.deepEqual(tagData.chud.origin, [55.0, 661.0]);
assert.equal(tagData.chud.sensor_radius, 58.0);
assert.equal(tagData.chud.blip_forward_scale, 4.0);
assert.ok(tagData.chud.jammer_flash_skins.every((s) => s.damage_effect === null));

// 2. Verify HudWidgets native motion_sensor quad rendering
const meta = JSON.parse(readFileSync(path.join(assetsDir, "widgets.json"), "utf8"));
const pngBuf = readFileSync(path.join(assetsDir, "widgets.png"));
const pngSize = readPngDimensions(pngBuf);
const mockAtlas = { width: pngSize.width, height: pngSize.height };
const widgets = new HudWidgets(meta, mockAtlas);
const ms = meta.motion_sensor;

// 2a. Empty native history (stationary / crouched local player, no contacts):
// Draws ONLY body + range_25m (no ping at t=2.4s, and NO static self dot).
{
  const ctx = createMockCtx(pngSize.width, pngSize.height);
  const ok = widgets.drawMotionSensor(ctx, 1280, 720, { quads: [] }, 0, false, 2.4);
  assert.equal(ok, true);
  ctx.assertBalanced();
  assert.equal(ctx.draws.length, 2, "empty native sensor must draw only body + 25m");
  assert.equal(ctx.texts.length, 0);
}

// 2b. 10-layer history fade + size expansion + orientation parity at 1280x720
{
  const quads = [];
  for (let layer = 0; layer < 10; layer++) {
    const f = (layer + 1) * 0.1;
    quads.push({
      x: 0.5,
      y: -0.25,
      radius: 1.0 * (2.0 * (1.0 - f) + f) * 4.0,
      alpha: Math.floor(f * f * 255),
      intensity: 3, // enemy
      size: 0,
      shape: 0,
      history_layer: layer,
    });
  }
  const ctx = createMockCtx(pngSize.width, pngSize.height);
  widgets.drawMotionSensor(ctx, 1280, 720, { quads }, 0, false, 2.4);
  ctx.assertBalanced();
  // 2 base sprites (body + 25m) + 10 history quads
  assert.equal(ctx.draws.length, 12);
  const frame = widgets.computeFrame(1280, 720);
  const cx = frame.left + ms.origin[0] * frame.unit;
  const cy = frame.bottom - (meta.virtual.height - ms.origin[1]) * frame.unit;
  const discR = ms.radius * frame.unit;
  const enemyRect = meta.rects[ms.blips.enemy[0]];

  for (let i = 0; i < 10; i++) {
    const d = ctx.draws[2 + i];
    const q = quads[i];
    const expectedCx = cx + q.x * discR;
    const expectedCy = cy + q.y * discR;
    const expectedHalf = q.radius * frame.unit;
    assert.equal(d.sx, enemyRect[0]);
    assert.equal(d.sy, enemyRect[1]);
    assert.ok(Math.abs((d.x0 + d.x1) * 0.5 - expectedCx) < 1e-3, `layer ${i} cx`);
    assert.ok(Math.abs((d.y0 + d.y1) * 0.5 - expectedCy) < 1e-3, `layer ${i} cy`);
    assert.ok(Math.abs((d.x1 - d.x0) * 0.5 - expectedHalf) < 1e-3, `layer ${i} radius`);
    assert.ok(Math.abs(d.alpha - q.alpha / 255) < 1e-3, `layer ${i} alpha`);
  }
}

// 2c. Active jammer via HudWidgets.draw: real + fake contacts coexist, NO "JAMMED" text
{
  const quads = [
    { x: 0.0, y: 0.0, radius: 4.0, alpha: 255, intensity: 1, shape: 0 }, // self
    { x: -0.3, y: -0.2, radius: 4.0, alpha: 255, intensity: 2, shape: 0 }, // friend
    { x: 0.2, y: 0.3, radius: 7.2, alpha: 255, intensity: 4, shape: 0 }, // empty vehicle (large)
    { x: -0.3, y: -0.2, radius: 4.0, alpha: 255, intensity: 7, shape: 3 }, // spawn grace ping ring
  ];
  for (let k = 0; k < 12; k++) {
    quads.push({
      x: Math.cos(k) * 0.7,
      y: Math.sin(k) * 0.7,
      radius: 4.0,
      alpha: 255,
      intensity: 3,
      shape: 0,
    });
  }
  for (const [vw, vh] of [
    [1280, 720],
    [1920, 1080],
    [2560, 1080],
  ]) {
    const ctx = createMockCtx(pngSize.width, pngSize.height);
    const ok = widgets.draw(ctx, vw, vh, {
      hud: {
        weapon: { id: "battle_rifle", mag: 36, mag_max: 36, reserve: 108, uses_battery: false },
        grenades: [2, 0, 0, 0],
        active_grenade: 0,
        equipment: { id: "jammer" },
        jammed: true, // Even if legacy flag is set, native motion_sensor never renders "JAMMED"
        motion_sensor: { quads },
      },
      shield: 1.0,
      overshield: 0,
      camYaw: 0,
      timeSec: 2.4,
    });
    assert.equal(ok, true);
    ctx.assertBalanced();
    assert.equal(
      ctx.texts.filter((t) => t.text === "JAMMED").length,
      0,
      "Halo 3 radar jammer must never render a JAMMED banner"
    );
    const selfRect = meta.rects[ms.blips.self[0]];
    const friendRect = meta.rects[ms.blips.friend[0]];
    const pingRect = meta.rects[ms.blips.ping[3]];
    const enemyRect = meta.rects[ms.blips.enemy[0]];
    assert.ok(ctx.draws.some((d) => d.sx === selfRect[0] && d.sy === selfRect[1]), "self blip");
    assert.equal(
      ctx.draws.filter((d) => d.sx === friendRect[0] && d.sy === friendRect[1]).length,
      2,
      "friend + neutral empty vehicle"
    );
    assert.ok(ctx.draws.some((d) => d.sx === pingRect[0] && d.sy === pingRect[1]), "ping ring");
    assert.equal(
      ctx.draws.filter((d) => d.sx === enemyRect[0] && d.sy === enemyRect[1]).length,
      12,
      "12 jammer false enemy blips"
    );
  }
}

console.log(
  `PASS verify_jammer: tags verified (noise_r=${tagData.jammer.deployed.orbit.noise_radius}, ` +
    `count=${tagData.jammer.deployed.orbit.noise_count}, self_destruct=${tagData.jammer.deployed.proximity_mine.self_destruct_time}s), ` +
    `native 10-layer motion sensor & jammer HUD verified`
);
