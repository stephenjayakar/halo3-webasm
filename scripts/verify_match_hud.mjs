import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MATCH_HUD_FORMAT, MatchHud, REPLACED_MATCH_WIDGETS } from "../web/src/match_hud.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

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
      stack.push({ mat: mat.slice(), alpha, font: this.font });
    },
    restore() {
      assert.ok(stack.length > 0, "restore underflow");
      const prev = stack.pop();
      mat = prev.mat;
      alpha = prev.alpha;
      this.font = prev.font;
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
    measureText(text) {
      const m = /(\d+)px/.exec(this.font);
      const px = m ? Number(m[1]) : 16;
      return { width: text.length * px * 0.6 };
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
      texts.push({
        text,
        x: p[0],
        y: p[1],
        color: this.fillStyle,
        align: this.textAlign,
        baseline: this.textBaseline,
        alpha,
      });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced save/restore: ${stack.length}`);
    },
  };
}

const meta = JSON.parse(readFileSync(path.join(assetsDir, "match_hud.json"), "utf8"));
const pngBuf = readFileSync(path.join(assetsDir, "match_hud.png"));
const vehiclesJson = JSON.parse(readFileSync(path.join(assetsDir, "vehicles.json"), "utf8"));
const pngSize = readPngDimensions(pngBuf);

assert.equal(meta.format, MATCH_HUD_FORMAT);
assert.equal(meta.virtual.width, 1280);
assert.equal(meta.virtual.height, 720);
assert.deepEqual(meta.virtual.safe, [0.87, 0.87]);
assert.equal(meta.config.scoreboard_spacing, 26);
assert.ok(pngSize.width > 0 && pngSize.height > 0);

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

for (const [hid, rows] of Object.entries(meta.reticles)) {
  assert.ok(rows.length > 0, `empty reticle group ${hid}`);
  for (const row of rows) {
    assert.equal(row.images.length, 3, `${hid}.${row.name} tints`);
    for (const key of row.images) assertSprite(key, `${hid}.${row.name}`);
  }
}

const sb = meta.scoreboard;
assertSprite(sb.friendly.meter.edge, "friendly.edge");
assertSprite(sb.enemy.meter.edge, "enemy.edge");
assertSprite(sb.who_am_i.image, "who_am_i");
assert.equal(sb.team_palettes.length, 8);
assert.equal(sb.ffa_palettes.length, 30);
for (const [pkey, pal] of Object.entries(sb.palettes)) {
  assertSprite(pal.fill, `palette.${pkey}.fill`);
  assertSprite(pal.empty_friendly, `palette.${pkey}.empty_friendly`);
  assertSprite(pal.empty_enemy, `palette.${pkey}.empty_enemy`);
}

const unloaded = new MatchHud();
assert.equal(unloaded.ready, false);
assert.equal(unloaded.replaces, REPLACED_MATCH_WIDGETS);
const emptyCtx = createMockCtx(pngSize.width, pngSize.height);
assert.equal(unloaded.drawMountReticle(emptyCtx, 1280, 720, { vehicle: { id: "warthog", seat: 2, hud: "v_chaingun" } }), false);
assert.equal(unloaded.drawScorePanel(emptyCtx, 1280, 720, { mode: 0, score_self: 5 }), false);
assert.equal(emptyCtx.draws.length, 0);
emptyCtx.assertBalanced();

const mockAtlas = { width: pngSize.width, height: pngSize.height };
const mh = new MatchHud(meta, mockAtlas);
assert.equal(mh.ready, true);

let totalSeats = 0;
let mountedReticleSeats = 0;
let passengerSeats = 0;
let emptyNoWeaponSeats = 0;

for (let classIdx = 0; classIdx < vehiclesJson.classes.length; classIdx++) {
  const vcls = vehiclesJson.classes[classIdx];
  assert.ok(meta.vehicles[vcls.id], `missing vehicle class ${vcls.id}`);
  assert.equal(meta.vehicles[vcls.id].seats.length, vcls.seats.length, `seat count ${vcls.id}`);

  for (let seatIdx = 0; seatIdx < vcls.seats.length; seatIdx++) {
    totalSeats++;
    const seat = vcls.seats[seatIdx];
    const allowsWeapons = Boolean(seat.flags & (1 << 5));
    const vehicleState = {
      id: vcls.id,
      class: classIdx,
      seat: seatIdx,
      label: seat.label,
      hud: seat.hud,
      driver: seat.driver,
      gunner: seat.gunner,
      health: 0.78,
      speed: 4.5,
      gear: 2,
    };

    const hud = { vehicle: vehicleState, zoom_level: -1, red_reticle: false, friendly_reticle: false };
    const info = mh.resolveMount(hud);
    assert.equal(info.mounted, true);
    assert.equal(info.allowsWeapons, allowsWeapons, `${vcls.id}[${seatIdx}] allowsWeapons`);
    assert.equal(info.hidesCarriedWeapon, !allowsWeapons);
    assert.equal(info.hidesCarriedReticle, !allowsWeapons);

    const ctxCenter = createMockCtx(pngSize.width, pngSize.height);
    const drawnCenter = mh.drawMountReticle(ctxCenter, 1280, 720, hud);
    ctxCenter.assertBalanced();

    if (seat.hud) {
      mountedReticleSeats++;
      assert.equal(info.hasMountReticle, true, `${vcls.id}[${seatIdx}] (${seat.hud}) hasMountReticle`);
      assert.equal(drawnCenter, true, `${vcls.id}[${seatIdx}] (${seat.hud}) drew`);
      assert.ok(ctxCenter.draws.length >= 1);

      const expectedRow = meta.reticles[seat.hud][0];
      const d0 = ctxCenter.draws[0];
      const cx = (d0.x0 + d0.x1) * 0.5;
      const cy = (d0.y0 + d0.y1) * 0.5;
      assert.ok(Math.abs(cx - (640 + expectedRow.offset[0])) < 1e-3, `${vcls.id}[${seatIdx}] cx=${cx}`);
      assert.ok(Math.abs(cy - (360 + expectedRow.offset[1])) < 1e-3, `${vcls.id}[${seatIdx}] cy=${cy}`);

      const ctxOff = createMockCtx(pngSize.width, pngSize.height);
      const drawnOff = mh.drawMountReticle(ctxOff, 1280, 720, hud, { reticleAnchor: { x: 710, y: 405 } });
      ctxOff.assertBalanced();
      assert.equal(drawnOff, true);
      const dOff = ctxOff.draws[0];
      assert.ok(Math.abs((dOff.x0 + dOff.x1) * 0.5 - (710 + expectedRow.offset[0])) < 1e-3);
      assert.ok(Math.abs((dOff.y0 + dOff.y1) * 0.5 - (405 + expectedRow.offset[1])) < 1e-3);

      const ctxRed = createMockCtx(pngSize.width, pngSize.height);
      const ctxFriend = createMockCtx(pngSize.width, pngSize.height);
      assert.equal(mh.drawMountReticle(ctxRed, 1280, 720, { ...hud, red_reticle: true }), true);
      assert.equal(mh.drawMountReticle(ctxFriend, 1280, 720, { ...hud, friendly_reticle: true }), true);
      ctxRed.assertBalanced();
      ctxFriend.assertBalanced();
      assert.notEqual(
        `${ctxCenter.draws[0].sx},${ctxCenter.draws[0].sy}`,
        `${ctxRed.draws[0].sx},${ctxRed.draws[0].sy}`,
        `${seat.hud} enemy tint differs`
      );
      assert.notEqual(
        `${ctxCenter.draws[0].sx},${ctxCenter.draws[0].sy}`,
        `${ctxFriend.draws[0].sx},${ctxFriend.draws[0].sy}`,
        `${seat.hud} friendly tint differs`
      );

      const fallbackHud = { vehicle: { class: classIdx, seat: seatIdx, driver: seat.driver, gunner: seat.gunner } };
      const ctxFb = createMockCtx(pngSize.width, pngSize.height);
      assert.equal(mh.drawMountReticle(ctxFb, 1280, 720, fallbackHud), true, `${vcls.id}[${seatIdx}] class fallback`);
      ctxFb.assertBalanced();
    } else if (allowsWeapons) {
      passengerSeats++;
      assert.equal(info.hasMountReticle, false);
      assert.equal(drawnCenter, false);
      assert.equal(ctxCenter.draws.length, 0);
    } else {
      emptyNoWeaponSeats++;
      assert.equal(info.hasMountReticle, false);
      assert.equal(drawnCenter, false);
      assert.equal(ctxCenter.draws.length, 0);
    }
  }
}

assert.equal(totalSeats, 59);
assert.equal(mountedReticleSeats, 33);
assert.equal(passengerSeats, 25);
assert.equal(emptyNoWeaponSeats, 1);

{
  const ctxZoom = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(
    mh.drawMountReticle(ctxZoom, 1280, 720, {
      vehicle: { id: "machinegun_turret", seat: 0, hud: "t_machinegun" },
      zoom_level: 0,
    }),
    false
  );
  ctxZoom.assertBalanced();

  const ctxMissileUnlock = createMockCtx(pngSize.width, pngSize.height);
  const ctxMissileLock = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(
    mh.drawMountReticle(ctxMissileUnlock, 1280, 720, { vehicle: { hud: "t_missile" } }, { locked: false }),
    true
  );
  assert.equal(
    mh.drawMountReticle(ctxMissileLock, 1280, 720, { vehicle: { hud: "t_missile" } }, { locked: true }),
    true
  );
  assert.equal(ctxMissileUnlock.draws.length, 2);
  assert.equal(ctxMissileLock.draws.length, 1);
  ctxMissileUnlock.assertBalanced();
  ctxMissileLock.assertBalanced();
}

for (const [vw, vh] of [
  [1280, 720],
  [1920, 1080],
  [1024, 768],
  [2560, 1080],
]) {
  mh.reset();
  const teamLeadHud = {
    mode: 1,
    team: 0,
    team_scores: [32, 18],
    score_to_win: 50,
    time_remaining: 485,
  };
  const ctxTeamLead = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(mh.drawScorePanel(ctxTeamLead, vw, vh, teamLeadHud, { timeSec: 10.0 }), true);
  ctxTeamLead.assertBalanced();

  const frame = mh.computeFrame(vw, vh);
  const redFill = meta.rects[sb.palettes.team_0.fill];
  const blueFill = meta.rects[sb.palettes.team_1.fill];
  const redDraw = ctxTeamLead.draws.find((d) => d.sx === redFill[0] && d.sy === redFill[1]);
  const blueDraw = ctxTeamLead.draws.find((d) => d.sx === blueFill[0] && d.sy === blueFill[1]);
  assert.ok(redDraw && blueDraw, `team bars drawn at ${vw}x${vh}`);
  assert.ok(redDraw.y1 < blueDraw.y1, `leading Red bar above trailing Blue bar at ${vw}x${vh}`);
  assert.ok(
    Math.abs(blueDraw.y1 - redDraw.y1 - 26 * frame.unit) < 1e-2,
    `scoreboard spacing 26u at ${vw}x${vh}`
  );
  assert.ok(Math.abs(redDraw.sw - 136 * (32 / 50)) < 1e-3, `red fill width ratio at ${vw}x${vh}`);
  assert.ok(Math.abs(blueDraw.sw - 136 * (18 / 50)) < 1e-3, `blue fill width ratio at ${vw}x${vh}`);

  const texts = ctxTeamLead.texts.map((t) => t.text);
  assert.ok(texts.includes("8:05"), `time text in ${texts}`);
  assert.ok(texts.includes("TEAM SLAYER"), `variant text in ${texts}`);
  assert.ok(texts.includes("32") && texts.includes("18"), `team score texts in ${texts}`);

  const whoRect = meta.rects[sb.who_am_i.image];
  const whoDraw = ctxTeamLead.draws.find((d) => d.sx === whoRect[0] && d.sy === whoRect[1]);
  const ownScoreText = ctxTeamLead.texts.find((t) => t.text === "32");
  assert.ok(whoDraw && ownScoreText);
  assert.ok(whoDraw.x1 < ownScoreText.x, `who_am_i left of score text at ${vw}x${vh}`);

  const teamTrailHud = {
    mode: 1,
    team: 0,
    team_scores: [18, 35],
    score_to_win: 50,
    time_remaining: 25,
  };
  const ctxMid = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(mh.drawScorePanel(ctxMid, vw, vh, teamTrailHud, { timeSec: 10.25 }), true);
  ctxMid.assertBalanced();
  const ctxEnd = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(mh.drawScorePanel(ctxEnd, vw, vh, teamTrailHud, { timeSec: 10.6 }), true);
  ctxEnd.assertBalanced();
  const redEnd = ctxEnd.draws.find((d) => d.sx === redFill[0] && d.sy === redFill[1]);
  const blueEnd = ctxEnd.draws.find((d) => d.sx === blueFill[0] && d.sy === blueFill[1]);
  assert.ok(blueEnd.y1 < redEnd.y1, `after swap, Blue leads above Red at ${vw}x${vh}`);
  assert.ok(ctxEnd.texts.some((t) => t.text === ":25"), `sub-minute time format at ${vw}x${vh}`);

  mh.reset();
  const ffaLeadHud = {
    mode: 0,
    team: -1,
    score_self: 18,
    score_leader: 18,
    score_to_win: 25,
    time_remaining: 310,
    scoreboard: [
      { name: "Player", score: 18, kills: 18, deaths: 4, is_local: true },
      { name: "Bot 1", score: 14, kills: 14, deaths: 7, is_local: false },
      { name: "Bot 2", score: 9, kills: 9, deaths: 10, is_local: false },
    ],
  };
  const ffaState = mh.resolveScoreState(ffaLeadHud, { ownColor: 2 });
  assert.equal(ffaState.isTeam, false);
  assert.equal(ffaState.ownScore, 18);
  assert.equal(ffaState.rivalScore, 14);
  assert.equal(ffaState.leading, true);
  assert.equal(ffaState.ownPaletteKey, "ffa_2");
  assert.equal(ffaState.rivalPaletteKey, "ffa_0");

  const ctxFfa = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(mh.drawScorePanel(ctxFfa, vw, vh, ffaLeadHud, { timeSec: 20.0, ownColor: 2 }), true);
  ctxFfa.assertBalanced();
  assert.ok(ctxFfa.texts.some((t) => t.text === "SLAYER"));
  assert.ok(ctxFfa.texts.some((t) => t.text === "18"));
  assert.ok(ctxFfa.texts.some((t) => t.text === "14"));
  assert.ok(ctxFfa.texts.some((t) => t.text === "5:10"));
}

{
  mh.reset();
  const ctxZero = createMockCtx(pngSize.width, pngSize.height);
  const res = mh.draw(ctxZero, 1280, 720, {
    hud: {
      mode: 0,
      score_self: 0,
      score_leader: 0,
      score_to_win: 0,
      time_remaining: 0,
      vehicle: { id: "scorpion", class: 10, seat: 0, hud: "v_scorpion", driver: true, gunner: true, health: 1, speed: 0 },
    },
    alive: true,
    gameplayActive: true,
    reticleAnchor: [660, 345],
    timeSec: 0,
  });
  ctxZero.assertBalanced();
  assert.equal(res.mountDrawn, true);
  assert.equal(res.hidesCarriedWeapon, true);
  assert.equal(res.hidesCarriedReticle, true);
  assert.equal(res.scoreDrawn, true);
}

console.log(
  `verify_match_hud PASS: ${vehiclesJson.classes.length} classes, ${totalSeats} seats ` +
    `(${mountedReticleSeats} mount reticles, ${passengerSeats} passenger pass-through, ` +
    `${emptyNoWeaponSeats} empty driver), ${Object.keys(meta.reticles).length} CHUD defs, ` +
    `Team + FFA compact scoreboard verified on ${pngSize.width}x${pngSize.height} atlas`
);
