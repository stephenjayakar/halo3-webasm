import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HudMessages, MESSAGES_FORMAT, REPLACED_MESSAGE_WIDGETS, buildMultiplayerString } from "../web/src/messages.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");

function readPngDimensions(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "invalid PNG signature");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function mulMat(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function applyMat(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function createMockCtx(atlasW, atlasH) {
  const stack = [];
  let state = {
    mat: [1, 0, 0, 1, 0, 0],
    globalAlpha: 1,
    font: "600 16px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    fillStyle: "#ffffff",
    shadowColor: "transparent",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
  };
  const images = [];
  const texts = [];
  let rectCalls = 0;
  let arcCalls = 0;

  function fontSizePx(fontStr) {
    const m = String(fontStr).match(/(\d+(?:\.\d+)?)px/);
    return m ? Number(m[1]) : 16;
  }

  const ctx = {
    images,
    texts,
    get rectCalls() {
      return rectCalls;
    },
    get arcCalls() {
      return arcCalls;
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(v) {
      state.globalAlpha = v;
    },
    get font() {
      return state.font;
    },
    set font(v) {
      state.font = v;
    },
    get textAlign() {
      return state.textAlign;
    },
    set textAlign(v) {
      state.textAlign = v;
    },
    get textBaseline() {
      return state.textBaseline;
    },
    set textBaseline(v) {
      state.textBaseline = v;
    },
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(v) {
      state.fillStyle = v;
    },
    get shadowColor() {
      return state.shadowColor;
    },
    set shadowColor(v) {
      state.shadowColor = v;
    },
    get shadowBlur() {
      return state.shadowBlur;
    },
    set shadowBlur(v) {
      state.shadowBlur = v;
    },
    get shadowOffsetX() {
      return state.shadowOffsetX;
    },
    set shadowOffsetX(v) {
      state.shadowOffsetX = v;
    },
    get shadowOffsetY() {
      return state.shadowOffsetY;
    },
    set shadowOffsetY(v) {
      state.shadowOffsetY = v;
    },
    save() {
      stack.push({ ...state, mat: [...state.mat] });
    },
    restore() {
      assert.ok(stack.length > 0, "ctx.restore underflow");
      state = stack.pop();
    },
    translate(x, y) {
      state.mat = mulMat(state.mat, [1, 0, 0, 1, x, y]);
    },
    scale(sx, sy) {
      state.mat = mulMat(state.mat, [sx, 0, 0, sy, 0, 0]);
    },
    rotate(rad) {
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      state.mat = mulMat(state.mat, [c, s, -s, c, 0, 0]);
    },
    measureText(str) {
      return { width: String(str).length * fontSizePx(state.font) * 0.58 };
    },
    fillRect() {
      rectCalls++;
    },
    strokeRect() {
      rectCalls++;
    },
    arc() {
      arcCalls++;
    },
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      assert.ok(img && img.width === atlasW && img.height === atlasH, "unexpected atlas");
      assert.ok(sx >= 0 && sy >= 0 && sw > 0 && sh > 0, `invalid src rect [${sx},${sy},${sw},${sh}]`);
      assert.ok(sx + sw <= atlasW && sy + sh <= atlasH, `src rect out of atlas bounds [${sx},${sy},${sw},${sh}]`);
      const corners = [
        applyMat(state.mat, dx, dy),
        applyMat(state.mat, dx + dw, dy),
        applyMat(state.mat, dx + dw, dy + dh),
        applyMat(state.mat, dx, dy + dh),
      ];
      const xs = corners.map((p) => p[0]);
      const ys = corners.map((p) => p[1]);
      const rot = Math.atan2(state.mat[1], state.mat[0]);
      const scaleX = Math.hypot(state.mat[0], state.mat[1]);
      images.push({
        sx,
        sy,
        sw,
        sh,
        alpha: state.globalAlpha,
        rot,
        scaleX,
        x0: Math.min(...xs),
        x1: Math.max(...xs),
        y0: Math.min(...ys),
        y1: Math.max(...ys),
      });
    },
    fillText(str, x, y, maxWidth) {
      const px = fontSizePx(state.font);
      const rawW = ctx.measureText(str).width;
      const w = maxWidth !== undefined ? Math.min(rawW, maxWidth) : rawW;
      const [px0, py0] = applyMat(state.mat, x, y);
      const scaleX = Math.hypot(state.mat[0], state.mat[1]);
      const drawW = w * scaleX;
      let left = px0;
      let right = px0 + drawW;
      if (state.textAlign === "right") {
        left = px0 - drawW;
        right = px0;
      } else if (state.textAlign === "center") {
        left = px0 - drawW * 0.5;
        right = px0 + drawW * 0.5;
      }
      texts.push({
        text: String(str),
        x: px0,
        y: py0,
        left,
        right,
        fontPx: px * scaleX,
        align: state.textAlign,
        baseline: state.textBaseline,
        fillStyle: state.fillStyle,
      });
    },
    assertBalanced() {
      assert.equal(stack.length, 0, `unbalanced ctx.save/restore stack=${stack.length}`);
      assert.equal(rectCalls, 0, "placeholder fillRect/strokeRect must not be used");
      assert.equal(arcCalls, 0, "placeholder arc circles must not be used");
    },
  };
  return ctx;
}

function buildScoreboard(playerCount, teamMode = false) {
  const rows = [];
  for (let i = 0; i < playerCount; i++) {
    rows.push({
      name: i === 0 ? "Master Chief" : `Spartan-${String(i).padStart(2, "0")}`,
      team: teamMode ? i % 2 : -1,
      kills: Math.max(0, 12 - i),
      deaths: i,
      assists: i % 3,
      score: Math.max(0, 12 - i),
      is_local: i === 0,
    });
  }
  return rows;
}

// 1. Pack bounds & schema verification
const meta = JSON.parse(readFileSync(path.join(assetsDir, "messages.json"), "utf8"));
const pngBuf = readFileSync(path.join(assetsDir, "messages.png"));
const pngSize = readPngDimensions(pngBuf);

assert.equal(meta.format, MESSAGES_FORMAT);
assert.equal(meta.virtual.width, 1280);
assert.equal(meta.virtual.height, 720);
assert.deepEqual(meta.virtual.safe, [0.87, 0.87]);
assert.equal(meta.layout.notification_v_offset, 0.72);
assert.equal(meta.layout.state_lr_v_offset, 0.15);
assert.equal(meta.layout.bottom_state_v_offset, 0.07);
assert.equal(meta.layout.medal_scale, 1);
assert.equal(meta.layout.medal_width, 58);
assert.equal(meta.layout.state_text_scale, 1.25);
assert.equal(meta.layout.message_scale, 1);
assert.equal(meta.layout.message_height, 25);
assert.equal(meta.layout.message_count_delta, 0);
// Linear CHUD palette (5da9ff, 00ff22, 00ff09) in Canvas sRGB space.
assert.equal(meta.colors.base, "#a3d5ff");
assert.equal(meta.colors.flash_self, "#00ff66");
assert.equal(meta.colors.flash_friend, "#00ff35");
assert.equal(meta.colors.flash_enemy, "#ff0000");
assert.equal(meta.colors.flash_neutral, "#ffffff");
assert.ok(pngSize.width > 0 && pngSize.height > 0);

const rectEntries = Object.entries(meta.rects);
assert.ok(rectEntries.length >= 60, `expected >=60 medal rects, got ${rectEntries.length}`);
for (const [key, rect] of rectEntries) {
  assert.equal(rect.length, 4, `rect ${key} must have 4 elements`);
  const [x, y, w, h] = rect;
  assert.ok(w > 0 && h > 0, `rect ${key} must have positive size`);
  assert.ok(x >= 0 && y >= 0 && x + w <= pngSize.width && y + h <= pngSize.height, `rect ${key} out of atlas bounds`);
}

// 1b. Staged multiplayer unicode string lists & zero private-use glyphs
const PUA_RE = /[\uE000-\uF8FF]/;
assert.equal(meta.multiplayer.in_game_text_ref, "multiplayer/in_game_multiplayer_messages");
assert.equal(
  meta.multiplayer.sources.in_game_text,
  "multiplayer/in_game_multiplayer_messages.multilingual_unicode_string_list"
);
assert.equal(
  meta.multiplayer.sources.multiplayer_text,
  "multiplayer/global_multiplayer_messages.multilingual_unicode_string_list"
);
assert.equal(meta.multiplayer.sources.team_names, "multiplayer/team_names.multilingual_unicode_string_list");
assert.deepEqual(meta.multiplayer.team_names, [
  "Red Team",
  "Blue Team",
  "Green Team",
  "Orange Team",
  "Purple Team",
  "Gold Team",
  "Brown Team",
  "Pink Team",
]);
assert.equal(meta.multiplayer.observer_team, "Observers");
assert.equal(meta.multiplayer.universal_strings.mp_game_over, "GAME OVER");
assert.equal(meta.multiplayer.universal_strings.mp_round_over, "ROUND OVER");
assert.equal(meta.multiplayer.universal_strings.mp_waiting_for_next_round, "WAITING FOR NEXT ROUND");
assert.equal(meta.multiplayer.round_progress, "Round #current_round of #total_rounds");
assert.equal(meta.multiplayer.state_responses["0"].ffa_text, "Waiting for space to clear");
assert.equal(meta.multiplayer.state_responses["2"].ffa_text, "Respawn in #local_spawn_time");
assert.equal(meta.multiplayer.state_responses["5"].ffa_text, "Winning with #local_player_score of #score_to_win");
assert.equal(meta.multiplayer.state_responses["5"].team_text, "Winning with #local_team_score of #score_to_win");
assert.equal(meta.multiplayer.state_responses["8"].ffa_text, "#winning_player wins!");
assert.equal(meta.multiplayer.state_responses["8"].team_text, "#winning_team wins!");
assert.equal(meta.multiplayer.state_responses["9"].ffa_text, "Tie game!");
assert.equal(meta.multiplayer.state_responses["26"].ffa_text, "Winning with #local_player_score");
assert.ok(Object.keys(meta.multiplayer.general_events).length >= 25, "expected extracted general_events");
for (const [sid, entry] of Object.entries(meta.multiplayer.state_responses)) {
  assert.ok(entry.ffa_text && !PUA_RE.test(entry.ffa_text), `invalid state_response[${sid}].ffa_text`);
  assert.ok(entry.team_text && !PUA_RE.test(entry.team_text), `invalid state_response[${sid}].team_text`);
}
for (const [evKey, list] of Object.entries(meta.multiplayer.general_events)) {
  assert.ok(Array.isArray(list) && list.length > 0, `empty general_events[${evKey}]`);
  for (const row of list) {
    assert.ok(row.text && !PUA_RE.test(row.text), `invalid general_events[${evKey}].text`);
    assert.ok(row.audience >= 0 && row.audience <= 4, `invalid audience on general_events[${evKey}]`);
    assert.ok(row.context >= 0 && row.context <= 3, `invalid context on general_events[${evKey}]`);
  }
}
for (const val of Object.values(meta.prompts.templates)) assert.ok(!PUA_RE.test(val), `PUA glyph in prompt ${val}`);
for (const grp of Object.values(meta.prompts.vehicles)) {
  for (const val of Object.values(grp)) assert.ok(!PUA_RE.test(val), `PUA glyph in vehicle prompt ${val}`);
}
for (const val of Object.values(meta.prompts.respawn_failures)) {
  assert.ok(!PUA_RE.test(val), `PUA glyph in respawn failure ${val}`);
}

// 1c. buildMultiplayerString token parser (game_engine_util.cpp:90-136)
assert.equal(buildMultiplayerString("Respawn in #local_spawn_time", { "#local_spawn_time": 3 }), "Respawn in 3");
assert.equal(buildMultiplayerString("You killed #effect_player", { "#effect_player": "Sarge" }), "You killed Sarge");
assert.equal(buildMultiplayerString("#unknown_tok stays", {}), "#unknown_tok stays");
assert.equal(buildMultiplayerString("#cause_player killed you", { "#cause_player": "" }), "killed you");

// 2. Unloaded safety
const unloaded = new HudMessages();
assert.equal(unloaded.ready, false);
assert.equal(unloaded.replaces, REPLACED_MESSAGE_WIDGETS);
const emptyCtx = createMockCtx(pngSize.width, pngSize.height);
assert.equal(unloaded.draw(emptyCtx, 1280, 720, { kill_feed: ["test"] }), false);
assert.equal(emptyCtx.images.length, 0);
assert.equal(emptyCtx.texts.length, 0);
emptyCtx.assertBalanced();

// 3. Medal mappings for every Rust-emitted medal + extended Halo 3 medals
const mockAtlas = { width: pngSize.width, height: pngSize.height };
const hm = new HudMessages(meta, mockAtlas);
assert.equal(hm.ready, true);

const expectedMedals = [
  ["double_kill", 2],
  ["triple_kill", 3],
  ["overkill", 4],
  ["killtacular", 5],
  ["killing_spree", 11],
  ["running_riot", 13],
  ["bulltrue", 33],
  ["splatter", 34],
  ["laser_kill", 39],
  ["grenade_stick", 40],
  ["sniper_kill", 41],
  ["assassination", 42],
  ["beat_down", 43],
  ["headshot", 59],
  ["assist", 60],
  ["extermination", 0],
  ["perfection", 1],
];
for (const [id, expectedSeq] of expectedMedals) {
  const key = hm.resolveMedalKey({ id, label: id.toUpperCase().replace(/_/g, " ") });
  assert.equal(key, `medal_${String(expectedSeq).padStart(2, "0")}`, `wrong sequence for medal ${id}`);
  assert.ok(meta.rects[key], `missing atlas rect for medal ${id}`);
}

// 4. Prompt formatting with browser key bindings
assert.equal(hm.formatPrompt("[E] Swap for Battle Rifle", 0), "Hold [E] to swap for\nBattle Rifle");
assert.equal(hm.formatPrompt("[E] Pick up Bubble Shield", 0), "Hold [E] to swap for Bubble Shield");
assert.equal(hm.formatPrompt("[V] Dual-Wield SMG", 1), "Hold [V] to dual-wield\nSMG");
assert.equal(hm.formatPrompt("[E] Drive warthog gauss snow", 0), "Hold [E] to drive Warthog");
assert.equal(hm.formatPrompt("[E] Flip warthog_flip"), "Hold [E] to flip Warthog");
assert.equal(hm.formatPrompt("[E] Flip hornet_flip"), "Press [E] to flip Hornet");
assert.equal(hm.formatPrompt("[E] Flip behemoth_flip"), meta.prompts.flip.behemoth_flip);
assert.equal(hm.formatPrompt("[E] Operate warthog", 0), "Hold [E] to operate Warthog turret");
assert.equal(hm.formatPrompt("[E] Drive hornet lite", 0), "Hold [E] to pilot Hornet");
assert.equal(hm.formatPrompt("[E] Drive brute chopper", 0), "Hold [E] to drive Chopper");
assert.equal(hm.formatPrompt("[E] Operate plasma cannon", 0), "Hold [E] to operate Plasma Cannon");
assert.equal(
  hm.formatPrompt("[E] Exit warthog   [Tab] Change seat", 0),
  "Press [E] to exit Warthog\nPress [Tab] to change seat"
);
assert.equal(hm.formatPrompt("[E] Exit ghost", 0), "Press [E] to exit Ghost");

// 5. Respawn timing (game_engine.cpp:655-663,2511-2520 & state_respawning_soon / state_waiting_for_space_to_clear)
assert.equal(hm.formatRespawn({ respawn_timer: 5.0 }, false), "Respawn in 5");
assert.equal(hm.formatRespawn({ respawn_timer: 3.0 }, false), "Respawn in 3");
assert.equal(hm.formatRespawn({ respawn_timer: 2.0 }, false), "Respawn in 2");
assert.equal(hm.formatRespawn({ respawn_timer: 1.0 }, false), "Respawn in 1");
assert.equal(hm.formatRespawn({ respawn_timer: 0.9 }, false), "Respawn in 0");
assert.equal(hm.formatRespawn({ respawn_timer: 0.25 }, false), "Respawn in 0");
assert.equal(hm.formatRespawn({ respawn_timer: 40000 }, false), "Respawn in 1023");
assert.equal(hm.formatRespawn({ respawn_timer: 0.0 }, false), "Waiting for space to clear");
assert.equal(hm.formatRespawn({ respawn_timer: 3.0, out_of_lives: true }, false), "You are out of lives");
assert.equal(hm.formatRespawn({ respawn_timer: 3.0, sitting_out: true }, false), "You are sitting out");
assert.equal(hm.formatRespawn({ respawn_timer: 3.0 }, true), "");
assert.equal(hm.formatRespawn({ respawn_timer: 3.0, match_over: true }, false), "");
assert.equal(
  hm.formatRespawn({ respawn_timer: 0.0, respawn_failure: "combat" }, false),
  "Waiting to respawn (teammate in combat)"
);

// 5b. State messages (game_engine_display.cpp:206-339 & game_engine.cpp:2474-2551)
const board4Ffa = buildScoreboard(4, false);
assert.equal(hm.formatStateMessage({ round_over: true, match_over: false }, true, { forHud: true }), "ROUND OVER");
assert.equal(
  hm.formatStateMessage({ waiting_for_next_round: true, match_over: false }, true, { forHud: true }),
  "WAITING FOR NEXT ROUND"
);
assert.equal(
  hm.formatStateMessage({ match_time_s: 1.25, match_over: false, scoreboard: board4Ffa }, true, { forHud: true }),
  "Welcome!"
);
assert.equal(
  hm.formatStateMessage({ match_time_s: 5.0, score_to_win: 25, match_over: false, scoreboard: board4Ffa }, true, {
    forHud: true,
  }),
  "",
  "CHUD suppresses playing_winning/tied/losing states per game_engine_display.cpp:300-307"
);
assert.equal(
  hm.formatStateMessage(
    {
      game_engine_state: 0,
      score_to_win: 25,
      match_over: false,
      scoreboard: [
        { name: "Master Chief", team: -1, score: 12, is_local: true },
        { name: "Spartan-01", team: -1, score: 9, is_local: false },
      ],
    },
    true,
    { forHud: false }
  ),
  "Winning with 12 of 25"
);
assert.equal(
  hm.formatStateMessage(
    {
      game_engine_state: 0,
      score_to_win: 0,
      match_over: false,
      scoreboard: [
        { name: "Master Chief", team: -1, score: 12, is_local: true },
        { name: "Spartan-01", team: -1, score: 12, is_local: false },
      ],
    },
    true,
    { forHud: false }
  ),
  "Tied with 12"
);
assert.equal(
  hm.formatStateMessage(
    {
      mode: 1,
      team: 0,
      team_scores: [14, 18],
      match_over: true,
      scoreboard: buildScoreboard(4, true),
    },
    false,
    { forHud: true }
  ),
  "Blue Team wins!"
);
assert.equal(
  hm.formatStateMessage(
    {
      mode: 1,
      team: 0,
      team_scores: [18, 18],
      match_over: true,
      scoreboard: buildScoreboard(4, true),
    },
    false,
    { forHud: true }
  ),
  "Tie game!"
);

// 6. Ordinary game feed formatting & audience filtering (game_engine_simulation.cpp:420-611)
const board8Team = buildScoreboard(8, true);
const board8Ffa = buildScoreboard(8, false);
const teamHudCtx = { mode: 1, team: 0, scoreboard: board8Team };
const ffaHudCtx = { mode: 0, team: -1, scoreboard: board8Ffa };

assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", weapon: "Battle Rifle" }, teamHudCtx),
  { text: "You killed Spartan-01", context: 0, stringId: "gen_kill_cause_player", eventId: 0 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-01", victim: "Master Chief", weapon: "Battle Rifle" }, teamHudCtx),
  { text: "Spartan-01 killed you", context: 0, stringId: "gen_kill_effect_player", eventId: 0 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-02", victim: "Spartan-01", weapon: "Battle Rifle" }, teamHudCtx),
  { text: "Spartan-02 killed Spartan-01", context: 1, stringId: "gen_kill_cause_team", eventId: 0 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-01", victim: "Spartan-02", weapon: "Battle Rifle" }, teamHudCtx),
  { text: "Spartan-01 killed Spartan-02", context: 2, stringId: "gen_kill_effect_team", eventId: 0 }
);
assert.equal(
  hm.resolveFeedEvent({ killer: "Spartan-01", victim: "Spartan-03", weapon: "Battle Rifle" }, ffaHudCtx),
  null,
  "FFA third-party kill has no aud=4 response in multiplayer_globals"
);
assert.equal(hm.resolveFeedContext({ killer: "Master Chief", victim: "Spartan-01" }, teamHudCtx), 0);
assert.equal(hm.resolveFeedContext({ killer: "Spartan-02", victim: "Spartan-01" }, teamHudCtx), 1);
assert.equal(hm.resolveFeedContext({ killer: "Spartan-01", victim: "Spartan-02" }, teamHudCtx), 2);
assert.equal(hm.resolveFeedContext({ killer: "Spartan-01", victim: "Spartan-03" }, ffaHudCtx), 3);

// Suicide, betrayal, falling, Guardians, unambiguous weapon events, explicit general events
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Master Chief", weapon: "Rocket Launcher" }, ffaHudCtx),
  { text: "You committed suicide", context: 0, stringId: "gen_suicide_cause_player", eventId: 1 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-02", victim: "Spartan-02", weapon: "Rocket Launcher" }, teamHudCtx),
  { text: "Spartan-02 committed suicide", context: 2, stringId: "gen_suicide_cause_team", eventId: 1 }
);
assert.equal(
  hm.resolveFeedEvent({ killer: "Spartan-01", victim: "Spartan-01", weapon: "Rocket Launcher" }, teamHudCtx),
  null,
  "enemy suicide suppressed (no aud=4)"
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-02", weapon: "Frag Grenade" }, teamHudCtx),
  { text: "You betrayed Spartan-02", context: 0, stringId: "gen_kill_teammate_cause_player", eventId: 2 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-02", victim: "Master Chief", weapon: "Frag Grenade" }, teamHudCtx),
  { text: "Spartan-02 betrayed you", context: 0, stringId: "gen_kill_teammate_effect_player", eventId: 2 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-02", victim: "Spartan-04", weapon: "Frag Grenade" }, teamHudCtx),
  { text: "Spartan-02 betrayed Spartan-04", context: 2, stringId: "gen_kill_teammate_cause_team", eventId: 2 }
);
assert.deepEqual(
  hm.resolveFeedEvent(
    { killer: "Guardians", victim: "Master Chief", text: "Master Chief fell to their death" },
    ffaHudCtx
  ),
  { text: "You fell to your death", context: 0, stringId: "gen_killed_by_falling_effect_player", eventId: 35 }
);
assert.equal(
  hm.resolveFeedEvent({ killer: "Guardians", victim: "Spartan-01", text: "Spartan-01 fell to their death" }, teamHudCtx),
  null,
  "non-local falling death suppressed (no aud=3/4)"
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Guardians", victim: "Master Chief", weapon: "Guardians" }, ffaHudCtx),
  { text: "Killed by the Guardians", context: 0, stringId: "gen_killed_by_unknown_effect_player", eventId: 13 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", weapon: "Melee" }, ffaHudCtx),
  { text: "You beat down Spartan-01", context: 0, stringId: "gen_kill_melee_cause_player", eventId: 37 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", weapon: "Spartan Laser" }, ffaHudCtx),
  { text: "You lasered Spartan-01", context: 0, stringId: "gen_kill_spartanlaser_cause_player", eventId: 54 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Spartan-01", victim: "Master Chief", weapon: "Spartan Laser" }, ffaHudCtx),
  { text: "Spartan-01 lasered you", context: 2, stringId: "gen_kill_spartanlaser_effect_player", eventId: 54 }
);
assert.deepEqual(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", weapon: "Flamethrower" }, ffaHudCtx),
  { text: "You incinerated Spartan-01", context: 0, stringId: "gen_kill_flame_cause_player", eventId: 55 }
);
assert.equal(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", weapon: "Sniper Rifle" }, ffaHudCtx).text,
  "You killed Spartan-01",
  "Sniper kill without headshot flag must not fabricate 'sniped'"
);
assert.equal(
  hm.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01", event: 43 }, ffaHudCtx).text,
  "You sniped Spartan-01"
);
assert.equal(hm.resolveFeedEvent({ event: 19 }, ffaHudCtx).text, "Game over");
assert.equal(hm.resolveFeedEvent({ event: 32 }, ffaHudCtx).text, "Round over");
assert.equal(hm.resolveFeedEvent({ event: 17 }, ffaHudCtx).text, "1 minute remaining");
assert.equal(hm.resolveFeedEvent({ event: 33 }, ffaHudCtx).text, "30 seconds remaining");
assert.equal(hm.resolveFeedEvent({ event: 34 }, ffaHudCtx).text, "10 seconds remaining");

// 6b. Prove zero hardcoded English fallback by mutating extracted metadata on a cloned instance
{
  const mutated = structuredClone(meta);
  mutated.multiplayer.state_responses["2"].ffa_text = "Spawn T-#local_spawn_time";
  mutated.multiplayer.general_events["0"].find((r) => r.audience === 0).text = "Fragged #effect_player";
  const hmMut = new HudMessages(mutated, mockAtlas);
  assert.equal(hmMut.formatRespawn({ respawn_timer: 4.0 }, false), "Spawn T-4");
  assert.equal(
    hmMut.resolveFeedEvent({ killer: "Master Chief", victim: "Spartan-01" }, ffaHudCtx).text,
    "Fragged Spartan-01"
  );
}
// 7. Animation lifecycle & non-repetition on steady inputs
{
  hm.reset();
  const baseHud = {
    alive: true,
    team: -1,
    scoreboard: buildScoreboard(4, false),
    kill_feed: [],
    medals: [],
    pickup_prompt: null,
    dual_prompt: null,
    respawn_timer: 0,
  };
  const c0 = createMockCtx(pngSize.width, pngSize.height);
  assert.equal(hm.draw(c0, 1280, 720, baseHud, { timeSec: 0, localAlive: true }), true);
  assert.equal(c0.texts.length, 0);
  assert.equal(c0.images.length, 0);
  c0.assertBalanced();

  const eventHud = {
    ...baseHud,
    kill_feed: [{ text: "Master Chief [Battle Rifle] Spartan-01", killer: "Master Chief", victim: "Spartan-01", weapon: "Battle Rifle" }],
    medals: [{ id: "double_kill", label: "DOUBLE KILL" }],
    pickup_prompt: "[E] Swap for Sniper Rifle",
    dual_prompt: "[V] Dual-Wield Plasma Rifle",
  };

  // t = 1.0s: arrival (medal anim starts at alpha=0, prompt flashes white)
  const cArrive = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cArrive, 1280, 720, eventHud, { timeSec: 1.0, localAlive: true });
  assert.equal(cArrive.images.length, 0, "medal starts at alpha=0 at 0ms per medal_animation");
  assert.equal(cArrive.texts.length, 5, "1 feed + 2 lines primary prompt + 2 lines dual prompt");
  assert.ok(cArrive.texts.some((t) => t.text === "You killed Spartan-01"), "feed uses staged in_game string");
  assert.ok(cArrive.texts.some((t) => t.fillStyle.startsWith("rgba(255,255,255,")), "prompt flashes white on arrival");
  cArrive.assertBalanced();

  // t = 1.125s: mid pop-in (125ms: alpha ~0.5, scale ~0.75, rot > 0)
  const cMid = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cMid, 1280, 720, eventHud, { timeSec: 1.125, localAlive: true });
  assert.equal(cMid.images.length, 1);
  assert.ok(cMid.images[0].alpha > 0.45 && cMid.images[0].alpha < 0.55);
  assert.ok(cMid.images[0].rot > 0.5, "medal rotates during first 250ms");
  cMid.assertBalanced();

  // t = 1.55s: pulse peak (550ms: scale 1.5x, rot 0, alpha 1)
  const cPeak = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cPeak, 1280, 720, eventHud, { timeSec: 1.55, localAlive: true });
  assert.equal(cPeak.images.length, 1);
  assert.ok(Math.abs(cPeak.images[0].alpha - 1) < 1e-3);
  assert.ok(Math.abs(cPeak.images[0].rot) < 1e-3);
  const unit720 = (720 * 0.87) / 720;
  assert.ok(Math.abs(cPeak.images[0].scaleX - 1.5 * unit720) < 0.02, "medal scale hits 1.5x at 550ms");
  cPeak.assertBalanced();

  // t = 2.0s and t = 3.0s: settled, animation must NOT repeat on unchanged hud!
  const cSettle1 = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cSettle1, 1280, 720, eventHud, { timeSec: 2.0, localAlive: true });
  const cSettle2 = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cSettle2, 1280, 720, eventHud, { timeSec: 3.0, localAlive: true });
  assert.ok(Math.abs(cSettle1.images[0].scaleX - unit720) < 0.01);
  assert.ok(Math.abs(cSettle2.images[0].scaleX - unit720) < 0.01);
  assert.ok(Math.abs(cSettle2.images[0].rot) < 1e-4, "medal must not re-rotate on later frames");
  for (const t of cSettle2.texts) {
    assert.ok(t.fillStyle.startsWith("rgba(163,213,255,"), `settled text must stay base #a3d5ff, got ${t.fillStyle}`);
  }
  cSettle1.assertBalanced();
  cSettle2.assertBalanced();

  // t = 6.2s: both feed & medal expired cleanly after 3.5s + 1.5s = 5.0s
  const cExpired = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cExpired, 1280, 720, eventHud, { timeSec: 6.2, localAlive: true });
  assert.equal(cExpired.images.length, 0, "medal must fade out after 5.0s");
  assert.equal(cExpired.texts.length, 4, "feed expired; only 2+2 prompt lines remain");
  cExpired.assertBalanced();

  // Death -> respawn transition: suppresses prompts while dead, shows steady respawn countdown, clears on revive
  const deadHud = { ...eventHud, alive: false, respawn_timer: 3.0 };
  const cDead3 = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cDead3, 1280, 720, deadHud, { timeSec: 7.0, localAlive: false });
  assert.deepEqual(
    cDead3.texts.map((t) => t.text),
    ["Respawn in 3"],
    "dead state must suppress pickup/dual prompts and draw staged respawn state"
  );
  assert.ok(cDead3.texts[0].fillStyle.startsWith("rgba(163,213,255,"), "respawn state must not flash");
  cDead3.assertBalanced();

  const cDead1 = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cDead1, 1280, 720, { ...deadHud, respawn_timer: 1.0 }, { timeSec: 9.0, localAlive: false });
  assert.deepEqual(cDead1.texts.map((t) => t.text), ["Respawn in 1"]);
  cDead1.assertBalanced();

  const cDead0 = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cDead0, 1280, 720, { ...deadHud, respawn_timer: 0.9 }, { timeSec: 9.1, localAlive: false });
  assert.deepEqual(cDead0.texts.map((t) => t.text), ["Respawn in 0"]);
  cDead0.assertBalanced();

  const cRevived = createMockCtx(pngSize.width, pngSize.height);
  hm.draw(cRevived, 1280, 720, { ...baseHud, alive: true, respawn_timer: 0 }, { timeSec: 10.1, localAlive: true });
  assert.equal(cRevived.texts.length, 0, "revived state clears respawn message");
  cRevived.assertBalanced();
}

// 8. Viewport bounds & 1-8 player stress across standard, narrow, and wide viewports
const viewports = [
  [1280, 720],
  [1920, 1080],
  [480, 720],
  [640, 480],
  [800, 600],
  [2560, 1080],
  [3440, 1440],
];

for (const playerCount of [1, 4, 8]) {
  const board = buildScoreboard(playerCount, playerCount >= 4);
  const feed = Array.from({ length: 6 }, (_, i) => ({
    text: `Spartan-0${(i % Math.max(1, playerCount - 1)) + 1} [Particle Beam Rifle] Master Chief`,
    killer: playerCount === 1 ? "Master Chief" : `Spartan-0${(i % (playerCount - 1)) + 1}`,
    victim: "Master Chief",
    weapon: "Particle Beam Rifle",
  }));
  const medals = [
    { id: "double_kill", label: "DOUBLE KILL" },
    { id: "headshot", label: "HEADSHOT" },
    { id: "sniper_kill", label: "SNIPER KILL" },
    { id: "killing_spree", label: "KILLING SPREE" },
    { id: "assassination", label: "ASSASSINATION" },
  ];
  const busyHud = {
    alive: true,
    team: playerCount >= 4 ? 0 : -1,
    scoreboard: board,
    kill_feed: feed,
    medals,
    pickup_prompt: "[E] Swap for Spartan Laser",
    dual_prompt: "[V] Dual-Wield Plasma Pistol",
    respawn_timer: 0,
  };

  for (const [vw, vh] of viewports) {
    hm.reset();
    const ctx = createMockCtx(pngSize.width, pngSize.height);
    assert.equal(hm.draw(ctx, vw, vh, busyHud, { localAlive: true }), true);
    ctx.assertBalanced();

    // 4 medals max (k_chud_message_medal_count = 4), 3 feed rows max (message_count_delta + 3 = 3)
    assert.equal(ctx.images.length, 4, `expected 4 medals at ${vw}x${vh} (${playerCount}p)`);
    assert.equal(ctx.texts.length, 7, `expected 3 feed + 2 primary + 2 dual lines at ${vw}x${vh} (${playerCount}p)`);

    const frame = hm.computeFrame(vw, vh);
    const radarTop = frame.top + (meta.layout.sensor_origin[1] - meta.layout.sensor_radius) * frame.unit;

    for (const img of ctx.images) {
      assert.ok(img.x0 >= 0 && img.x1 <= vw, `medal X out of viewport at ${vw}x${vh}: [${img.x0}, ${img.x1}]`);
      assert.ok(img.y0 >= 0 && img.y1 <= vh, `medal Y out of viewport at ${vw}x${vh}: [${img.y0}, ${img.y1}]`);
      assert.ok(img.y1 < radarTop, `medal overlaps radar at ${vw}x${vh}: y1=${img.y1} >= radarTop=${radarTop}`);
    }

    const leftPromptLines = ctx.texts.filter((t) => t.align === "left" && t.baseline === "top");
    const rightPromptLines = ctx.texts.filter((t) => t.align === "right" && t.baseline === "top");
    const feedLines = ctx.texts.filter((t) => t.align === "left" && t.baseline === "middle");
    assert.equal(feedLines.length, 3, `expected 3 visible feed rows at ${vw}x${vh}`);
    assert.equal(leftPromptLines.length, 2);
    assert.equal(rightPromptLines.length, 2);

    for (const t of ctx.texts) {
      assert.ok(t.left >= -1 && t.right <= vw + 1, `text "${t.text}" X out of bounds at ${vw}x${vh}: [${t.left}, ${t.right}]`);
      assert.ok(t.y >= 0 && t.y <= vh, `text "${t.text}" Y out of bounds at ${vw}x${vh}: y=${t.y}`);
    }
    for (const fl of feedLines) {
      assert.ok(fl.y < radarTop, `feed line overlaps radar at ${vw}x${vh}: y=${fl.y} >= radarTop=${radarTop}`);
    }
    const leftPromptMaxX = Math.max(...leftPromptLines.map((t) => t.right));
    const rightPromptMinX = Math.min(...rightPromptLines.map((t) => t.left));
    assert.ok(
      leftPromptMaxX < rightPromptMinX,
      `dual & primary prompts overlap at ${vw}x${vh}: leftMax=${leftPromptMaxX} >= rightMin=${rightPromptMinX}`
    );

    // Dead state on same viewport
    const deadCtx = createMockCtx(pngSize.width, pngSize.height);
    assert.equal(
      hm.draw(deadCtx, vw, vh, { ...busyHud, alive: false, respawn_timer: 2.0 }, { localAlive: false }),
      true
    );
    deadCtx.assertBalanced();
    const respawnLines = deadCtx.texts.filter((t) => t.align === "center");
    assert.equal(respawnLines.length, 1);
    assert.equal(respawnLines[0].text, "Respawn in 2");
    assert.ok(respawnLines[0].left >= 0 && respawnLines[0].right <= vw);
  }
}

console.log(
  `verify_messages PASS: ${rectEntries.length} medal sprites on ${pngSize.width}x${pngSize.height} atlas, ` +
    `${expectedMedals.length} medal mappings, staged respawn/status/feed formatting, keyboard prompts, ` +
    `animation lifecycle, and 1/4/8 players across ${viewports.length} viewports verified`
);
