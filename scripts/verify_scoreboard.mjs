import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import {
  SCOREBOARD_FORMAT,
  Scoreboard,
  buildScoreboardRows,
  computeScoreboardFrame,
  formatMatchTime,
  formatPlace,
  mapRect,
  resolveRowPalette,
} from "../web/src/scoreboard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function decodePngRgba(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    assert.equal(buf[i], sig[i], `PNG signature byte ${i}`);
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  assert.equal(bitDepth, 8, "scoreboard.png must be 8-bit");
  assert.equal(colorType, 6, "scoreboard.png must be RGBA");
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = new Uint8Array(width * height * 4);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcOff + i];
      const a = i >= 4 ? out[dstOff + i - 4] : 0;
      const b = y > 0 ? out[dstOff - stride + i] : 0;
      const c = y > 0 && i >= 4 ? out[dstOff - stride + i - 4] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 255;
      else if (filter === 2) v = (x + b) & 255;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 255;
      out[dstOff + i] = v;
    }
  }
  return { width, height, pixels: out };
}

function spriteHasVisiblePixels(png, rect) {
  const [rx, ry, rw, rh] = rect;
  for (let y = ry; y < ry + rh; y++) {
    for (let x = rx; x < rx + rw; x++) {
      if (png.pixels[(y * png.width + x) * 4 + 3] > 0) return true;
    }
  }
  return false;
}

function createMockCtx(atlasW, atlasH) {
  const stack = [];
  let alpha = 1;
  let comp = "source-over";
  const draws = [];
  const texts = [];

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
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1.0001, `invalid globalAlpha ${v}`);
      alpha = v;
    },
    get globalCompositeOperation() {
      return comp;
    },
    set globalCompositeOperation(v) {
      comp = v;
    },
    save() {
      stack.push({
        alpha,
        comp,
        font: this.font,
        textAlign: this.textAlign,
        textBaseline: this.textBaseline,
        fillStyle: this.fillStyle,
      });
    },
    restore() {
      assert.ok(stack.length > 0, "restore underflow");
      const prev = stack.pop();
      alpha = prev.alpha;
      comp = prev.comp;
      this.font = prev.font;
      this.textAlign = prev.textAlign;
      this.textBaseline = prev.textBaseline;
      this.fillStyle = prev.fillStyle;
    },
    measureText(text) {
      const m = /(\d+)px/.exec(this.font);
      const px = m ? Number(m[1]) : 14;
      return { width: text.length * px * 0.56 };
    },
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      assert.ok(img, "drawImage missing atlas");
      for (const [k, v] of Object.entries({ sx, sy, sw, sh, dx, dy, dw, dh })) {
        assert.ok(Number.isFinite(v), `drawImage ${k}=${v} not finite`);
      }
      assert.ok(sw > 0 && sh > 0, `non-positive src ${sw}x${sh}`);
      assert.ok(dw > 0 && dh > 0, `non-positive dst ${dw}x${dh}`);
      assert.ok(
        sx >= -1e-3 && sy >= -1e-3 && sx + sw <= atlasW + 1e-3 && sy + sh <= atlasH + 1e-3,
        `src [${sx},${sy},${sw},${sh}] out of atlas ${atlasW}x${atlasH}`
      );
      draws.push({ sx, sy, sw, sh, x0: dx, y0: dy, x1: dx + dw, y1: dy + dh, alpha, comp });
    },
    fillText(text, x, y) {
      assert.equal(typeof text, "string");
      assert.ok(text.length > 0, "empty fillText");
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `fillText(${x}, ${y})`);
      texts.push({
        text,
        x,
        y,
        color: this.fillStyle,
        align: this.textAlign,
        baseline: this.textBaseline,
        font: this.font,
        alpha,
      });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced save/restore: ${stack.length}`);
    },
  };
}

function assertAllOnscreen(ctx, vw, vh, label) {
  ctx.assertBalanced();
  assert.ok(ctx.draws.length > 0, `${label}: no sprites drawn`);
  assert.ok(ctx.texts.length > 0, `${label}: no texts drawn`);
  for (const d of ctx.draws) {
    assert.ok(
      d.x0 >= -0.5 && d.y0 >= -0.5 && d.x1 <= vw + 0.5 && d.y1 <= vh + 0.5,
      `${label}: sprite rect [${d.x0.toFixed(1)},${d.y0.toFixed(1)},${d.x1.toFixed(1)},${d.y1.toFixed(1)}] outside ${vw}x${vh}`
    );
  }
  for (const t of ctx.texts) {
    assert.ok(
      t.x >= -0.5 && t.y >= -0.5 && t.x <= vw + 0.5 && t.y <= vh + 0.5,
      `${label}: text '${t.text}' at (${t.x.toFixed(1)},${t.y.toFixed(1)}) outside ${vw}x${vh}`
    );
  }
}

const meta = JSON.parse(readFileSync(path.join(assetsDir, "scoreboard.json"), "utf8"));
const png = decodePngRgba(readFileSync(path.join(assetsDir, "scoreboard.png")));
const mockAtlas = { width: png.width, height: png.height };

assert.equal(meta.format, SCOREBOARD_FORMAT);
assert.equal(meta.authored.width, 1152);
assert.equal(meta.authored.height, 640);
assert.equal(meta.screen.list.visible_count, 18);
assert.equal(meta.screen.list.step_y, 28);
assert.equal(meta.colors.team_palettes.length, 8);
assert.equal(meta.colors.ffa_palettes.length, 30);

for (const [key, rect] of Object.entries(meta.rects)) {
  assert.equal(rect.length, 4, `rect ${key}`);
  const [x, y, w, h] = rect;
  assert.ok(w > 0 && h > 0, `rect ${key} non-positive size`);
  assert.ok(x >= 0 && y >= 0 && x + w <= png.width && y + h <= png.height, `rect ${key} out of atlas bounds`);
  assert.ok(spriteHasVisiblePixels(png, rect), `rect ${key} has no visible pixels`);
}

for (const [pkey, pal] of Object.entries(meta.colors.palettes)) {
  assert.ok(meta.rects[pal.player_bar], `missing player_bar for ${pkey}`);
  assert.ok(meta.rects[pal.team_bar], `missing team_bar for ${pkey}`);
}
// Staged multiplayer string lists & provenance verification
const PUA_RE = /[\uE000-\uF8FF]/;
assert.ok(
  meta.provenance.string_lists.includes("multiplayer/team_names.multilingual_unicode_string_list"),
  "missing team_names provenance"
);
assert.ok(
  meta.provenance.string_lists.includes("multiplayer/global_multiplayer_messages.multilingual_unicode_string_list"),
  "missing global_multiplayer_messages provenance"
);
assert.ok(
  meta.provenance.string_lists.includes("multiplayer/in_game_multiplayer_messages.multilingual_unicode_string_list"),
  "missing in_game_multiplayer_messages provenance"
);
assert.ok(
  !meta.provenance.gaps.some((g) => g.includes("team_names") && g.includes("not staged")),
  "stale gap claiming team_names is not staged must be removed"
);
assert.deepEqual(meta.strings.team_names, [
  "Red Team",
  "Blue Team",
  "Green Team",
  "Orange Team",
  "Purple Team",
  "Gold Team",
  "Brown Team",
  "Pink Team",
]);
assert.equal(meta.strings.observer_team, "Observers");
assert.deepEqual(
  meta.strings.places,
  Array.from({ length: 16 }, (_, i) => String(i + 1))
);
assert.equal(meta.strings.mp_game_over, "GAME OVER");
assert.equal(meta.strings.mp_round_over, "ROUND OVER");
assert.equal(meta.strings.mp_waiting_for_next_round, "WAITING FOR NEXT ROUND");
assert.equal(meta.strings.mp_round_progress, "Round #current_round of #total_rounds");
assert.equal(meta.button_key_strings.back, "Hold [H] to activate.");
assert.equal(meta.button_key_strings.scoreboard_busy_start_game, "Starting Game...");
assert.equal(meta.button_key_strings.scoreboard_busy_end_game, "Connecting...");
for (const [k, v] of Object.entries(meta.strings)) {
  if (typeof v === "string") assert.ok(!PUA_RE.test(v), `PUA glyph in strings.${k}`);
  else if (Array.isArray(v)) {
    for (const item of v) assert.ok(!PUA_RE.test(item), `PUA glyph in strings.${k}`);
  }
}
for (const [k, v] of Object.entries(meta.button_key_strings)) {
  assert.ok(!PUA_RE.test(v), `PUA glyph in button_key_strings.${k}`);
}
for (const [sid, entry] of Object.entries(meta.state_responses)) {
  assert.ok(entry.ffa && !PUA_RE.test(entry.ffa), `invalid state_responses[${sid}].ffa`);
  assert.ok(entry.team && !PUA_RE.test(entry.team), `invalid state_responses[${sid}].team`);
}

// game_engine_get_time_string (game_engine_display.cpp:116-148)
assert.equal(formatMatchTime(-5), " :00");
assert.equal(formatMatchTime(0), " :00");
assert.equal(formatMatchTime(9), " :09");
assert.equal(formatMatchTime(59), " :59");
assert.equal(formatMatchTime(65), "1:05");
assert.equal(formatMatchTime(599), "9:59");
assert.equal(formatMatchTime(Number.NaN), " :00");

// game_engine_get_place_string (game_engine_display.cpp:150-157)
assert.equal(formatPlace(0, meta.strings.places), "1");
assert.equal(formatPlace(1, meta.strings.places), "2");
assert.equal(formatPlace(2, meta.strings.places), "3");
assert.equal(formatPlace(3, meta.strings.places), "4");
assert.equal(formatPlace(10, meta.strings.places), "11");
assert.equal(formatPlace(15, meta.strings.places), "16");
assert.equal(formatPlace(-1, meta.strings.places), "");
assert.equal(formatPlace(16, meta.strings.places), "");
assert.equal(formatPlace(0), "1");
assert.equal(formatPlace(10), "11");

const sb = new Scoreboard();
assert.equal(sb.draw(createMockCtx(png.width, png.height), 1280, 720, {}), false, "unloaded draw returns false");
assert.equal(sb.load(meta, mockAtlas), true, "load returns true");
assert.equal(sb.draw(createMockCtx(png.width, png.height), 1280, 720, null), false, "null hud returns false");

const ffaRowsInput = [
  { name: "Caboose", team: -1, kills: 4, deaths: 9, assists: 1, score: 4, is_local: false },
  { name: "Master Chief", team: -1, kills: 12, deaths: 3, assists: 2, score: 12, is_local: true },
  { name: "Church", team: -1, kills: 12, deaths: 5, assists: 4, score: 12, is_local: false },
  { name: "Tucker", team: -1, kills: 9, deaths: 4, assists: 3, score: 9, is_local: false, service_tag: "TKR" },
  { name: "Simmons", team: -1, kills: 9, deaths: 4, assists: 5, score: 9, is_local: false },
  { name: "Grif", team: -1, kills: 6, deaths: 6, assists: 1, score: 6, is_local: false },
  { name: "Sarge", team: -1, kills: 14, deaths: 7, assists: 0, score: 14, is_local: false },
  { name: "Donut", team: -1, kills: 2, deaths: 10, assists: 0, score: 2, is_local: false, alive: false },
];
const ffaHud = {
  mode: 0,
  time_remaining: 312,
  score_to_win: 25,
  alive: false,
  match_over: false,
  scoreboard: ffaRowsInput,
};
const snapshotBefore = JSON.stringify(ffaHud);
const ffaBuilt = buildScoreboardRows(ffaHud, { meta, ownColor: 2, playerName: "Sierra-117" });
assert.equal(JSON.stringify(ffaHud), snapshotBefore, "input HUD must not be mutated");
assert.equal(ffaBuilt.isTeam, false);
assert.equal(ffaBuilt.rows.length, 8);
assert.deepEqual(
  ffaBuilt.rows.map((r) => r.name),
  ["Sarge", "Sierra-117", "Church", "Simmons", "Tucker", "Grif", "Caboose", "Donut"]
);
assert.deepEqual(
  ffaBuilt.rows.map((r) => r.placeText),
  ["1", "2", "2", "4", "4", "6", "7", "8"]
);
assert.equal(ffaBuilt.rows[1].isLocal, true);
assert.equal(ffaBuilt.rows[1].dead, true, "local dead flag propagated");
assert.equal(ffaBuilt.rows[4].serviceTag, "TKR", "explicit service_tag preserved");
assert.equal(ffaBuilt.rows[1].serviceTag, "", "service_tag stays empty without explicit service_tag");
assert.equal(resolveRowPalette(meta, ffaBuilt.rows[1], { ownColor: 2 }).key, "ffa_2");

const teamHud = {
  mode: 1,
  team: 0,
  team_scores: [14, 18],
  time_remaining: 145,
  score_to_win: 50,
  alive: true,
  match_over: false,
  scoreboard: [
    { name: "Master Chief", team: 0, kills: 6, deaths: 3, assists: 2, score: 6, is_local: true },
    { name: "Church", team: 1, kills: 8, deaths: 2, assists: 1, score: 8, is_local: false },
    { name: "Sarge", team: 0, kills: 5, deaths: 4, assists: 1, score: 5, is_local: false },
    { name: "Tucker", team: 1, kills: 5, deaths: 3, assists: 3, score: 5, is_local: false },
    { name: "Simmons", team: 0, kills: 2, deaths: 5, assists: 2, score: 2, is_local: false },
    { name: "Caboose", team: 1, kills: 3, deaths: 6, assists: 0, score: 3, is_local: false },
    { name: "Grif", team: 0, kills: 1, deaths: 4, assists: 1, score: 1, is_local: false },
    { name: "Tex", team: 1, kills: 2, deaths: 1, assists: 2, score: 2, is_local: false },
  ],
};
const teamBuilt = buildScoreboardRows(teamHud, { meta });
assert.equal(teamBuilt.isTeam, true);
assert.equal(teamBuilt.rows.length, 10, "2 team headers + 8 players");
assert.equal(teamBuilt.rows[0].type, 1);
assert.equal(teamBuilt.rows[0].name, "Blue Team");
assert.equal(teamBuilt.rows[0].placeText, "1");
assert.equal(teamBuilt.rows[0].scoreText, "18");
assert.deepEqual(
  teamBuilt.rows.slice(1, 5).map((r) => [r.type, r.name, r.placeText]),
  [
    [0, "Church", ""],
    [0, "Tucker", ""],
    [0, "Caboose", ""],
    [0, "Tex", ""],
  ]
);
assert.equal(teamBuilt.rows[5].type, 1);
assert.equal(teamBuilt.rows[5].name, "Red Team");
assert.equal(teamBuilt.rows[5].placeText, "2");
assert.equal(teamBuilt.rows[5].scoreText, "14");
assert.deepEqual(
  teamBuilt.rows.slice(6, 10).map((r) => [r.type, r.name, r.isLocal]),
  [
    [0, "Master Chief", true],
    [0, "Sarge", false],
    [0, "Simmons", false],
    [0, "Grif", false],
  ]
);

const singleHud = { mode: 0, kills: 3, score_self: 3, alive: true, time_limit_s: 600, match_time_s: 45 };
const singleBuilt = buildScoreboardRows(singleHud, { meta, playerName: "Chief" });
assert.equal(singleBuilt.rows.length, 1);
assert.equal(singleBuilt.rows[0].name, "Chief");
assert.equal(singleBuilt.rows[0].placeText, "1");

const endHud = {
  ...teamHud,
  match_over: true,
  winner_name: "Blue Team",
  time_remaining: 0,
  alive: false,
};

// Status, round over, multi-round, match over, score-to-win, unlimited time, and busy footer checks
assert.equal(sb.resolveState(ffaHud, { mapName: "Guardian" }).messageText, "");
assert.equal(sb.resolveState(ffaHud, { mapName: "Guardian" }).footerText, "");
assert.equal(sb.resolveState({ ...ffaHud, round_limit: 3, round_index: 1 }).messageText, "Round 2 of 3");
assert.equal(sb.resolveState({ ...ffaHud, round_over: true }).messageText, "ROUND OVER");
assert.equal(sb.resolveState({ ...ffaHud, waiting_for_next_round: true }).messageText, "WAITING FOR NEXT ROUND");
assert.equal(sb.resolveState(endHud).messageText, "Blue Team wins!");
assert.equal(sb.resolveState(endHud).timeText, " :00");
assert.equal(sb.resolveState(endHud).footerText, "");
assert.equal(sb.resolveState({ ...ffaHud, match_over: true }).messageText, "Sarge wins!");
assert.equal(sb.resolveState({ ...teamHud, team_scores: [18, 18], match_over: true }).messageText, "Tie game!");
assert.equal(
  sb.resolveState({
    mode: 0,
    match_over: true,
    scoreboard: [
      { name: "Sarge", team: -1, score: 15, is_local: false },
      { name: "Master Chief", team: -1, score: 15, is_local: true },
    ],
  }).messageText,
  "Tie game!"
);
assert.equal(sb.resolveState({ mode: 0, match_over: true, scoreboard: [] }).messageText, "GAME OVER");
assert.equal(sb.resolveState({ ...teamHud, game_engine_state: 0 }).messageText, "Losing with 14 of 50");
assert.equal(
  sb.resolveState({ ...teamHud, game_engine_state: 0, team_scores: [20, 18] }).messageText,
  "Winning with 20 of 50"
);
assert.equal(
  sb.resolveState({ ...teamHud, game_engine_state: 0, team_scores: [18, 18] }).messageText,
  "Tied with 18 of 50"
);
assert.equal(
  sb.resolveState({ ...teamHud, game_engine_state: 0, score_to_win: 0, team_scores: [20, 18] }).messageText,
  "Winning with 20"
);
assert.equal(
  sb.resolveState({
    mode: 0,
    game_engine_state: 0,
    score_to_win: 25,
    scoreboard: [
      { name: "Sarge", team: -1, score: 15, is_local: false },
      { name: "Church", team: -1, score: 15, is_local: false },
      { name: "Master Chief", team: -1, score: 12, is_local: true },
    ],
  }).messageText,
  "",
  "non-leader during top tie leaves state unset per game_engine.cpp:2537-2548"
);
assert.equal(sb.resolveState({ mode: 0, time_limit_s: 0, match_time_s: 75, kills: 1 }).timeText, "1:15");
assert.equal(sb.resolveState({ ...ffaHud, scoreboard_busy: "start_game" }).footerText, "Starting Game...");
assert.equal(sb.resolveState({ ...ffaHud, scoreboard_busy: "end_game" }).footerText, "Connecting...");

// Prove zero hardcoded English fallback by mutating extracted metadata on a cloned instance
{
  const mutated = structuredClone(meta);
  mutated.strings.team_names[1] = "Cobalt Squad";
  mutated.strings.places[0] = "#1";
  mutated.state_responses["10"].team = "Winner: #winning_team";
  const sbMut = new Scoreboard(mutated, mockAtlas);
  const st = sbMut.resolveState(endHud);
  assert.equal(st.rows[0].name, "Cobalt Squad");
  assert.equal(st.rows[0].placeText, "#1");
  assert.equal(st.messageText, "Winner: Cobalt Squad");
}
const viewports = [
  ["4:3 640x480", 640, 480],
  ["4:3 1024x768", 1024, 768],
  ["16:9 1280x720", 1280, 720],
  ["desktop 1920x1080", 1920, 1080],
  ["wide 2560x1080", 2560, 1080],
  ["ultrawide 3440x1440", 3440, 1440],
];

for (const [label, vw, vh] of viewports) {
  const frame = computeScoreboardFrame(meta, vw, vh);
  const screenBox = mapRect(frame, meta.screen.bounds);
  assert.ok(screenBox.x0 >= 0 && screenBox.x1 <= vw, `${label} screen box X out of bounds`);
  assert.ok(screenBox.y0 >= 0 && screenBox.y1 <= vh, `${label} screen box Y out of bounds`);

  for (const [modeLabel, hudCase, opts] of [
    ["1-row", singleHud, { timeSec: 0.5, ownColor: 2, mapName: "Guardian", playerName: "Chief" }],
    ["8-row FFA", ffaHud, { timeSec: 1.25, ownColor: 2, mapName: "Guardian", playerName: "Sierra-117" }],
    ["8-row Team", teamHud, { timeSec: 2.0, ownColor: 0, mapName: "Valhalla" }],
    ["round-over", { ...teamHud, round_over: true }, { timeSec: 2.5, ownColor: 0, mapName: "Valhalla" }],
    ["end-of-match", endHud, { timeSec: 3.0, ownColor: 0, mapName: "Valhalla" }],
  ]) {
    const ctx = createMockCtx(png.width, png.height);
    const drawn = sb.draw(ctx, vw, vh, hudCase, opts);
    assert.equal(drawn, true, `${label} ${modeLabel} returned false`);
    assertAllOnscreen(ctx, vw, vh, `${label} ${modeLabel}`);

    for (const t of ctx.texts) {
      assert.ok(!/Score to Win:|Match Complete|Game Over —|Slayer —/.test(t.text), `unexpected fallback text: ${t.text}`);
    }

    if (modeLabel === "8-row FFA") {
      const ringRect = meta.rects.ringspeak_ui_0;
      const hiliteRect = meta.rects.scoreboard_ui_1;
      const deadRect = meta.rects.dead_player_ui;
      assert.ok(ctx.draws.some((d) => d.sx === ringRect[0] && d.sy === ringRect[1]), `${label} missing ring_of_light`);
      assert.equal(
        ctx.draws.filter((d) => d.sx === hiliteRect[0] && d.sy === hiliteRect[1]).length,
        2,
        `${label} expected top+bottom hilite`
      );
      assert.equal(
        ctx.draws.filter((d) => d.sx === deadRect[0] && d.sy === deadRect[1]).length,
        2,
        `${label} expected 2 dead icons`
      );
      assert.ok(ctx.texts.some((t) => t.text === "5:12"), `${label} missing formatted time 5:12`);
      assert.ok(ctx.texts.some((t) => t.text === "1"), `${label} missing staged place '1'`);
    }

    if (modeLabel === "8-row Team") {
      const blueTeamBar = meta.rects[meta.colors.palettes.team_1.team_bar];
      const redTeamBar = meta.rects[meta.colors.palettes.team_0.team_bar];
      const blueBarDraw = ctx.draws.find((d) => d.sx === blueTeamBar[0] && d.sy === blueTeamBar[1]);
      const redBarDraw = ctx.draws.find((d) => d.sx === redTeamBar[0] && d.sy === redTeamBar[1]);
      assert.ok(blueBarDraw && redBarDraw, `${label} missing team header bars`);
      assert.ok(blueBarDraw.y1 < redBarDraw.y0, `${label} winning Blue Team bar must sit above Red Team bar`);
      assert.ok(ctx.texts.some((t) => t.text === "Blue Team"), `${label} missing Blue Team label`);
      assert.ok(ctx.texts.some((t) => t.text === "Red Team"), `${label} missing Red Team label`);
    }

    if (modeLabel === "round-over") {
      assert.ok(ctx.texts.some((t) => t.text === "ROUND OVER"), `${label} missing ROUND OVER text`);
    }

    if (modeLabel === "end-of-match") {
      const deadRect = meta.rects.dead_player_ui;
      assert.equal(
        ctx.draws.filter((d) => d.sx === deadRect[0] && d.sy === deadRect[1]).length,
        0,
        `${label} dead icons suppressed at end of match`
      );
      assert.ok(ctx.texts.some((t) => t.text === "Blue Team wins!"), `${label} missing staged winner text`);
      assert.ok(ctx.texts.some((t) => t.text === " :00"), `${label} missing game_engine_get_time_string ' :00'`);
    }
  }
}

console.log(
  `verify_scoreboard OK: ${Object.keys(meta.rects).length} sprites (${png.width}x${png.height}), ` +
    `staged team/place/status/round/time formatting, ${viewports.length} viewports x 5 scenarios verified, 0 offscreen placements`
);
