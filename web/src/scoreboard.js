export const SCOREBOARD_FORMAT = "H3SB1";

const BODY_FONT_FAMILY = "'Local Body', 'Segoe UI', 'Helvetica Neue', Arial, sans-serif";
const SCOREBOARD_TEAM_COUNT = 8;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function toFiniteInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// interface/interface_constants.cpp:15,159-168 & interface/gui_animation.cpp:57-77
export function computeScoreboardFrame(meta, vw, vh) {
  const authoredWidth = meta?.authored?.width || 1152;
  const authoredHeight = meta?.authored?.height || 640;
  const safeW = Math.max(1, Number(vw) || authoredWidth);
  const safeH = Math.max(1, Number(vh) || authoredHeight);
  const scale = Math.min(safeW / authoredWidth, safeH / authoredHeight);
  const originX = safeW * 0.5;
  const originY = safeH * 0.5;
  const width = authoredWidth * scale;
  const height = authoredHeight * scale;
  return {
    vw: safeW,
    vh: safeH,
    authoredWidth,
    authoredHeight,
    scale,
    originX,
    originY,
    left: originX - width * 0.5,
    top: originY - height * 0.5,
    width,
    height,
  };
}

export function mapRect(frame, rect) {
  const x0 = frame.originX + rect[0] * frame.scale;
  const y0 = frame.originY + rect[1] * frame.scale;
  const x1 = frame.originX + rect[2] * frame.scale;
  const y1 = frame.originY + rect[3] * frame.scale;
  return {
    x: x0,
    y: y0,
    w: x1 - x0,
    h: y1 - y0,
    x0,
    y0,
    x1,
    y1,
  };
}

function offsetRect(rect, dx, dy) {
  return [rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy];
}

// game/game_engine_display.cpp:116-148 game_engine_get_time_string
export function formatMatchTime(seconds) {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const minutes = Math.floor(s / 60);
  const rem = s - minutes * 60;
  const mm = minutes === 0 ? " " : String(minutes);
  const ss = rem <= 9 ? `0${rem}` : String(rem);
  return `${mm}:${ss}`;
}

// game/game_engine_display.cpp:150-157 game_engine_get_place_string
export function formatPlace(zeroBasedRank, places = null) {
  const idx = Math.trunc(zeroBasedRank);
  if (!Number.isFinite(idx) || idx < 0 || idx > 15) return "";
  if (Array.isArray(places)) {
    return typeof places[idx] === "string" ? places[idx] : "";
  }
  return String(idx + 1);
}

// game/game_engine_util.cpp:90-136,556-727 build_multiplayer_string & parse_multiplayer_string_token
function buildMultiplayerString(template, tokens = {}) {
  if (typeof template !== "string" || template.length === 0) return "";
  let out = "";
  let i = 0;
  const len = template.length;
  while (i < len) {
    const hash = template.indexOf("#", i);
    if (hash === -1) {
      out += template.slice(i);
      break;
    }
    out += template.slice(i, hash);
    let end = hash + 1;
    while (end < len) {
      const ch = template.charCodeAt(end);
      if ((ch >= 97 && ch <= 122) || ch === 95) end++;
      else break;
    }
    const tok = template.slice(hash, end);
    if (Object.prototype.hasOwnProperty.call(tokens, tok)) {
      const val = tokens[tok] == null ? "" : String(tokens[tok]);
      out += val;
      i = val.length === 0 && end < len ? end + 1 : end;
    } else {
      out += tok;
      i = end;
    }
  }
  return out;
}

function resolveBlendOp(blend) {
  switch (blend) {
    case "additive":
      return "lighter";
    case "multiply":
    case "double_multiply":
      return "multiply";
    default:
      return "source-over";
  }
}

function rgbaCss(colorObj, fallback = "rgba(235,235,235,1)") {
  if (!colorObj) return fallback;
  if (typeof colorObj === "string") return colorObj;
  const rgba = colorObj.rgba;
  if (Array.isArray(rgba) && rgba.length >= 4) {
    return `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3]})`;
  }
  return colorObj.hex || fallback;
}

// game/game_engine.cpp:1490-1547 game_engine_compare_players & crates/h3-sim/src/game.rs:3418-3426
function comparePlayers(a, b) {
  if (a.engineRank!=null && b.engineRank!=null && a.engineRank!==b.engineRank)
    return a.engineRank-b.engineRank;
  if (b.score !== a.score) return b.score - a.score;
  if (b.kills !== a.kills) return b.kills - a.kills;
  if (a.deaths !== b.deaths) return a.deaths - b.deaths;
  if (b.assists !== a.assists) return b.assists - a.assists;
  return a.origIndex - b.origIndex;
}

// game/game_engine.cpp:1550-1586 game_engine_compare_teams & gui_screen_scoreboard.cpp:326-332
function compareTeams(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.kills !== a.kills) return b.kills - a.kills;
  if (a.deaths !== b.deaths) return a.deaths - b.deaths;
  if (b.assists !== a.assists) return b.assists - a.assists;
  return a.teamIndex - b.teamIndex;
}

function normalizePlayers(hud, options) {
  const overrideName =
    typeof options.playerName === "string" && options.playerName.trim() ? options.playerName.trim() : null;
  const matchOver = Boolean(hud.match_over);
  const localAlive = hud.alive ?? hud.player?.alive;

  if (Array.isArray(hud.scoreboard)) {
    return hud.scoreboard.map((raw, idx) => {
      const isLocal = Boolean(raw?.is_local);
      const hasKills = raw?.kills !== undefined && raw?.kills !== null && Number.isFinite(Number(raw.kills));
      const hasDeaths = raw?.deaths !== undefined && raw?.deaths !== null && Number.isFinite(Number(raw.deaths));
      const kills = hasKills ? toFiniteInt(raw.kills) : 0;
      const deaths = hasDeaths ? toFiniteInt(raw.deaths) : 0;
      const assists = toFiniteInt(raw?.assists, 0);
      const score = raw?.score !== undefined && raw?.score !== null ? toFiniteInt(raw.score) : kills;
      const team = raw?.team !== undefined && raw?.team !== null ? toFiniteInt(raw.team, -1) : -1;
      const dead =
        !matchOver &&
        (raw?.dead === true || raw?.alive === false || (isLocal && localAlive === false));
      const baseName = typeof raw?.name === "string" ? raw.name : "";
      const serviceTag =
        typeof raw?.service_tag === "string" && raw.service_tag.trim().length > 0
          ? raw.service_tag.trim()
          : "";
      return {
        type: 0,
        origIndex: toFiniteInt(raw?.player_index,idx),
        engineRank: raw?.engine_rank,
        name: isLocal && overrideName ? overrideName : baseName,
        team,
        kills,
        deaths,
        assists,
        score,
        isLocal,
        dead,
        serviceTag,
        colorSpec: isLocal
          ? (options.ownColor ?? hud.player_color ?? hud.player?.color ?? raw?.color ?? raw?.armor_color)
          : (raw?.color ?? raw?.armor_color),
      };
    });
  }

  if (hud.score_self !== undefined || hud.kills !== undefined) {
    const kills = toFiniteInt(hud.kills, 0);
    const score = hud.score_self !== undefined ? toFiniteInt(hud.score_self) : kills;
    const team = toFiniteInt(hud.team ?? hud.player?.team, -1);
    return [
      {
        type: 0,
        origIndex: 0,
        name: overrideName || "",
        team,
        kills,
        deaths: 0,
        assists: 0,
        score,
        isLocal: true,
        dead: !matchOver && localAlive === false,
        serviceTag: "",
        colorSpec: options.ownColor ?? hud.player_color ?? hud.player?.color,
      },
    ];
  }

  return [];
}

// interface/gui_screens/scoreboard/gui_screen_scoreboard.cpp:308-388,1305-1408
// game/game_engine_scoring.cpp:84-103,229-285
export function buildScoreboardRows(hud, options = {}) {
  const players = normalizePlayers(hud || {}, options);
  const teamNames = Array.isArray(options.teamNames)
    ? options.teamNames
    : Array.isArray(options.meta?.strings?.team_names)
      ? options.meta.strings.team_names
      : [];
  const places = Array.isArray(options.places)
    ? options.places
    : Array.isArray(options.meta?.strings?.places)
      ? options.meta.strings.places
      : null;
  const hasTeamScores = Array.isArray(hud?.team_scores) && hud.team_scores.length > 0;
  const hasPlayerTeams = players.some((p) => p.team >= 0 && p.team < SCOREBOARD_TEAM_COUNT);
  const isTeam = (hud?.has_teams ?? hud?.mode === 1) && (hasTeamScores || hasPlayerTeams);

  if (!isTeam) {
    const sorted = players.slice().sort(comparePlayers);
    let currentRank = 0;
    const rows = sorted.map((p, idx) => {
      if (p.engineRank!=null) currentRank=p.engineRank;
      else if (idx > 0 && p.score < sorted[idx - 1].score) {
        currentRank = idx;
      }
      return {
        ...p,
        isTeamMode: false,
        rank: currentRank,
        placeText: formatPlace(currentRank, places),
        scoreText: String(p.score),
      };
    });
    return { isTeam: false, rows };
  }

  const byTeam = new Map();
  for (const p of players) {
    const t = p.team >= 0 && p.team < SCOREBOARD_TEAM_COUNT ? p.team : 0;
    let bucket = byTeam.get(t);
    if (!bucket) {
      bucket = [];
      byTeam.set(t, bucket);
    }
    bucket.push({ ...p, team: t });
  }

  if (hasTeamScores) {
    for (let t = 0; t < Math.min(SCOREBOARD_TEAM_COUNT, hud.team_scores.length); t++) {
      if (!byTeam.has(t) && (players.length === 0 || Number(hud.team_scores[t]) !== 0)) {
        byTeam.set(t, []);
      }
    }
  }

  const teamEntries = [];
  for (const [teamIndex, members] of byTeam.entries()) {
    members.sort(comparePlayers);
    const sumScore = members.reduce((acc, m) => acc + m.score, 0);
    const sumKills = members.reduce((acc, m) => acc + m.kills, 0);
    const sumDeaths = members.reduce((acc, m) => acc + m.deaths, 0);
    const sumAssists = members.reduce((acc, m) => acc + m.assists, 0);
    const teamScore =
      hasTeamScores && teamIndex < hud.team_scores.length && hud.team_scores[teamIndex] !== undefined
        ? toFiniteInt(hud.team_scores[teamIndex], sumScore)
        : sumScore;
    teamEntries.push({
      teamIndex,
      name: typeof teamNames[teamIndex] === "string" ? teamNames[teamIndex] : "",
      score: teamScore,
      kills: sumKills,
      deaths: sumDeaths,
      assists: sumAssists,
      members,
    });
  }

  teamEntries.sort(compareTeams);

  const rows = [];
  let currentTeamRank = 0;
  for (let ti = 0; ti < teamEntries.length; ti++) {
    const entry = teamEntries[ti];
    if (ti > 0 && entry.score < teamEntries[ti - 1].score) {
      currentTeamRank = ti;
    }
    rows.push({
      type: 1,
      isTeamMode: true,
      team: entry.teamIndex,
      name: entry.name,
      score: entry.score,
      kills: entry.kills,
      deaths: entry.deaths,
      assists: entry.assists,
      isLocal: false,
      dead: false,
      serviceTag: "",
      rank: currentTeamRank,
      placeText: formatPlace(currentTeamRank, places),
      scoreText: String(entry.score),
    });
    for (const m of entry.members) {
      rows.push({
        ...m,
        type: 0,
        isTeamMode: true,
        rank: currentTeamRank,
        // gui_screen_scoreboard.cpp:914-915 place widget visible only on team_row in team games
        placeText: "",
        scoreText: String(m.score),
      });
    }
  }

  return { isTeam: true, rows };
}

// interface/gui_screens/scoreboard/gui_screen_scoreboard.cpp:1127-1138
// interface/user_interface_utilities.cpp:108-159 tint_widget_to_change_color
export function resolveRowPalette(meta, row, options = {}) {
  const colors = meta?.colors;
  const palettes = colors?.palettes || {};
  const teamList = colors?.team_palettes || [];
  const ffaList = colors?.ffa_palettes || [];

  if (row.type === 1 || row.isTeamMode) {
    const idx = clamp(toFiniteInt(row.team, 0), 0, Math.max(0, teamList.length - 1));
    const key = teamList[idx];
    if (key && palettes[key]) return { key, ...palettes[key] };
  }

  const spec = row.isLocal ? (options.ownColor ?? row.colorSpec) : row.colorSpec;
  if (typeof spec === "string" && palettes[spec]) {
    return { key: spec, ...palettes[spec] };
  }
  if (Number.isInteger(spec) && ffaList.length > 0) {
    const idx = ((spec % ffaList.length) + ffaList.length) % ffaList.length;
    const key = ffaList[idx];
    if (key && palettes[key]) return { key, ...palettes[key] };
  }
  if (row.isLocal) {
    const defKey = colors?.default_ffa_self || ffaList[0];
    if (defKey && palettes[defKey]) return { key: defKey, ...palettes[defKey] };
  }
  if (ffaList.length > 0) {
    const idx = ((toFiniteInt(row.origIndex, 0) % ffaList.length) + ffaList.length) % ffaList.length;
    const key = ffaList[idx];
    if (key && palettes[key]) return { key, ...palettes[key] };
  }
  return {
    key: "fallback",
    color: { hex: "#6e6e6e", rgba: [110, 110, 110, 1] },
    text_color: colors?.default_text || { hex: "#ebebeb", rgba: [235, 235, 235, 1] },
    player_bar: "player_ui_0",
    team_bar: "scoreboard_ui_0",
  };
}

function fitText(ctx, text, maxWidth) {
  if (!text || !(maxWidth > 0) || typeof ctx.measureText !== "function") return text;
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  const ellW = ctx.measureText(ellipsis).width;
  if (ellW >= maxWidth) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid)).width + ellW <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + ellipsis : "";
}

export class Scoreboard {
  constructor(meta = null, atlas = null) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    if (meta && atlas) this.load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta || null;
    this.atlas = atlas || null;
    this.ready = Boolean(meta && atlas && meta.format === SCOREBOARD_FORMAT && meta.screen && meta.skin && meta.rects);
    return this.ready;
  }

  reset() {}

  dispose() {
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.ready = false;
  }

  computeFrame(vw, vh) {
    return computeScoreboardFrame(this.meta, vw, vh);
  }

  _stateTemplate(stateIndex, isTeam) {
    const entry = this.meta?.state_responses?.[String(stateIndex)];
    if (!entry) return "";
    return isTeam ? entry.team || "" : entry.ffa || "";
  }

  // game/game_engine.cpp:905-926,2474-2551 & game/game_engine_display.cpp:206-339
  _resolveMessageText(hud, isTeam, rows, matchOver, winner) {
    const strings = this.meta?.strings || {};
    const engineState = Number.isInteger(hud?.game_engine_state)
      ? hud.game_engine_state
      : hud?.waiting_for_next_round
        ? 3
        : hud?.round_over || matchOver
          ? 2
          : 1;

    if (engineState === 2 && !matchOver) {
      return strings.mp_round_over || "";
    }
    if (engineState === 3) {
      return strings.mp_waiting_for_next_round || "";
    }
    if (engineState === 1 && !matchOver) {
      if(hud?.lives_per_round>0) {
        if(hud.out_of_lives)return this._stateTemplate(4,isTeam);
        return buildMultiplayerString(this._stateTemplate(hud.lives===1 ? 25 : 23,isTeam),
          {"#local_lives_remaining":String(hud.lives)});
      }
      const totalRounds = toFiniteInt(hud?.total_rounds ?? hud?.round_limit, 1);
      if (totalRounds <= 1) return "";
      const currentRound =
        hud?.current_round !== undefined ? toFiniteInt(hud.current_round, 1) : toFiniteInt(hud?.round_index, 0) + 1;
      return strings.mp_round_progress
        ? buildMultiplayerString(strings.mp_round_progress, {
            "#current_round": String(currentRound),
            "#total_rounds": String(totalRounds),
          })
        : "";
    }

    const localPlayerRow = rows.find((r) => r.type === 0 && r.isLocal) || null;
    const localTeamIdx = localPlayerRow
      ? localPlayerRow.team
      : typeof hud?.team === "number"
        ? hud.team
        : -1;
    const localPlayerScore = localPlayerRow ? localPlayerRow.score : toFiniteInt(hud?.score_self ?? hud?.kills, 0);
    const teamRows = isTeam ? rows.filter((r) => r.type === 1) : [];
    const playerRows = !isTeam ? rows.filter((r) => r.type === 0) : [];
    const localTeamRow = isTeam ? teamRows.find((r) => r.team === localTeamIdx) || null : null;
    const localTeamScore = localTeamRow ? localTeamRow.score : 0;

    let code = 1;
    let winningPlayer = "";
    let winningTeam = "";
    if (isTeam) {
      if (teamRows.length > 0) {
        const tiedTop = teamRows.length > 1 && teamRows[0].score === teamRows[1].score;
        if (!tiedTop && teamRows[0].team === localTeamIdx) code = 0;
        else if (tiedTop) code = localTeamRow && localTeamRow.rank === 0 ? 3 : 2;
        else code = 1;
        winningTeam = tiedTop ? "" : teamRows[0].name || winner;
      } else {
        winningTeam = winner;
      }
    } else if (playerRows.length > 0) {
      const tiedTop = playerRows.length > 1 && playerRows[0].rank === playerRows[1].rank;
      if (!tiedTop && playerRows[0].isLocal) code = 0;
      else if (tiedTop) code = localPlayerRow && localPlayerRow.rank === 0 ? 3 : 2;
      else code = 1;
      winningPlayer = tiedTop ? "" : playerRows[0].name || winner;
    } else {
      winningPlayer = winner;
    }

    if (matchOver) {
      const stateIdx = code === 0 ? 8 : code === 3 ? 9 : code === 1 ? 10 : 11;
      const tpl = this._stateTemplate(stateIdx, isTeam);
      if (tpl) {
        if (stateIdx === 9 || stateIdx === 11) return tpl;
        const winnerStr = isTeam ? winningTeam : winningPlayer;
        if (winnerStr) {
          return buildMultiplayerString(tpl, {
            "#winning_player": winningPlayer,
            "#winning_team": winningTeam,
          });
        }
      }
      return strings.mp_game_over || "";
    }

    const scoreToWin = Number(hud?.score_to_win);
    const unlimited = !(Number.isFinite(scoreToWin) && scoreToWin > 0);
    const offset = unlimited ? 21 : 0;
    const stateIdx = code === 0 ? offset + 5 : code === 3 ? offset + 6 : code === 1 ? offset + 7 : -1;
    if (stateIdx === -1) return "";
    const tpl = this._stateTemplate(stateIdx, isTeam);
    return tpl
      ? buildMultiplayerString(tpl, {
          "#local_player_score": String(localPlayerScore),
          "#local_team_score": String(localTeamScore),
          "#score_to_win": unlimited ? "0" : String(Math.trunc(scoreToWin)),
        })
      : "";
  }

  resolveState(hud, options = {}) {
    const strings = this.meta?.strings || {};
    const buttonKeys = this.meta?.button_key_strings || {};
    const { isTeam, rows } = buildScoreboardRows(hud, { ...options, meta: this.meta });
    const maxSlots = this.meta?.screen?.list?.visible_count || 18;
    const visibleRows = rows.slice(0, maxSlots);

    const hasExplicitRemaining =
      hud?.time_remaining !== undefined && hud?.time_remaining !== null && Number.isFinite(Number(hud.time_remaining));
    const hasLimitCountdown =
      Number(hud?.time_limit_s) > 0 && hud?.match_time_s !== undefined && Number.isFinite(Number(hud.match_time_s));
    const hasUnlimitedElapsed =
      Number(hud?.time_limit_s) === 0 && hud?.match_time_s !== undefined && Number.isFinite(Number(hud.match_time_s));
    const hasTime = hasExplicitRemaining || hasLimitCountdown || hasUnlimitedElapsed;
    const timerSec = hasExplicitRemaining
      ? Number(hud.time_remaining)
      : hasLimitCountdown
        ? Math.max(0, Number(hud.time_limit_s) - Number(hud.match_time_s))
        : hasUnlimitedElapsed
          ? Math.max(0, Number(hud.match_time_s))
          : 0;
    const timeText = hasTime ? formatMatchTime(timerSec) : "";

    const variantName =
      (typeof hud?.variant_name === "string" && hud.variant_name.trim()) ||
      (isTeam
        ? strings.variant_name_team_slayer || strings.summary_slayer_title_team || ""
        : strings.variant_name_slayer || strings.summary_slayer_title || "");
    const mapName = typeof options.mapName === "string" && options.mapName.trim() ? options.mapName.trim() : "";
    const matchOver = Boolean(hud?.match_over);
    const winner =
      (typeof hud?.winner_name === "string" && hud.winner_name.trim()) ||
      (typeof hud?.winner === "string" && hud.winner.trim()) ||
      "";

    const messageText = this._resolveMessageText(hud, isTeam, rows, matchOver, winner);

    // interface/gui_screens/scoreboard/gui_screen_scoreboard.cpp:1482-1582 update_button_key
    const busyRaw = typeof hud?.scoreboard_busy === "string" ? hud.scoreboard_busy.trim() : "";
    const busyKey = busyRaw
      ? busyRaw.startsWith("scoreboard_busy_")
        ? busyRaw
        : `scoreboard_busy_${busyRaw}`
      : "";
    const footerText = busyKey && typeof buttonKeys[busyKey] === "string" ? buttonKeys[busyKey] : "";

    return {
      isTeam,
      matchOver,
      winner,
      variantName,
      mapName,
      messageText,
      timeText,
      titleText: strings.game || "",
      scoreHeaderText: strings.score || "",
      footerText,
      rows: visibleRows,
      localRowIndex: visibleRows.findIndex((r) => r.isLocal),
    };
  }

  _drawSprite(ctx, frame, spriteKey, authoredRect, blend = "alpha_blend", alpha = 1) {
    const atlasRect = this.meta.rects?.[spriteKey];
    if (!atlasRect || alpha <= 0) return false;
    const [rx, ry, rw, rh] = atlasRect;
    const dst = mapRect(frame, authoredRect);
    if (!(dst.w > 0 && dst.h > 0)) return false;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.globalCompositeOperation = resolveBlendOp(blend);
    ctx.drawImage(this.atlas, rx, ry, rw, rh, dst.x, dst.y, dst.w, dst.h);
    ctx.restore();
    return true;
  }

  _drawText(ctx, frame, text, authoredRect, options = {}) {
    if (!text) return;
    const dst = mapRect(frame, authoredRect);
    const pad = (options.padX ?? 4) * frame.scale;
    const availW = Math.max(0, dst.w - pad * 2);
    const fontPx = Math.max(8, Math.round(Math.min(22 * frame.scale, dst.h)));
    const align = options.align || "left";
    const cy = options.centerY !== undefined ? frame.originY + options.centerY * frame.scale : dst.y + dst.h * 0.5;

    ctx.save();
    ctx.font = `${fontPx}px ${BODY_FONT_FAMILY}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = align;

    const fitted = fitText(ctx, text, availW);
    if (!fitted) {
      ctx.restore();
      return;
    }

    const tx = align === "center" ? dst.x + dst.w * 0.5 : align === "right" ? dst.x + dst.w - pad : dst.x + pad;

    if (options.shadow !== "none") {
      const shOff = Math.max(1, Math.round(frame.scale));
      ctx.fillStyle = rgbaCss(this.meta.colors?.shadow, "rgba(0,0,0,0.5)");
      ctx.fillText(fitted, tx + shOff, cy + shOff);
    }

    ctx.fillStyle = options.color || rgbaCss(this.meta.colors?.default_text);
    ctx.fillText(fitted, tx, cy);
    ctx.restore();
  }

  // interface/gui_screens/scoreboard/gui_screen_scoreboard.cpp:868-964,1097-1168
  draw(ctx, vw, vh, hud, { timeSec, ownColor, mapName, playerName, emblems, controls } = {}) {
    if (!this.ready || !ctx || !hud) return false;

    const frame = this.computeFrame(vw, vh);
    const screen = this.meta.screen;
    const skin = this.meta.skin;
    const state = this.resolveState(hud, { timeSec, ownColor, mapName, playerName });
    const defaultTextColor = rgbaCss(this.meta.colors?.default_text, "rgba(235,235,235,1)");
    const dimColor = rgbaCss(this.meta.colors?.presets?.hilite || this.meta.colors?.default_text, defaultTextColor);

    const headerBitmaps = (screen.header_bitmaps || []).slice().sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
    for (const bm of headerBitmaps) {
      if (bm.sprite) {
        this._drawSprite(ctx, frame, bm.sprite, bm.rect, bm.blend);
      }
    }

    const msgRect = screen.message.rect;
    const msgCenterY = msgRect[1] + 12;
    if (state.timeText) {
      const timeBox = [msgRect[2] - 74, msgRect[1], msgRect[2], msgRect[3]];
      const leftBox = [msgRect[0], msgRect[1], msgRect[2] - 78, msgRect[3]];
      this._drawText(ctx, frame, state.messageText, leftBox, {
        align: "left",
        color: state.matchOver ? dimColor : defaultTextColor,
        shadow: screen.message.shadow,
        centerY: msgCenterY,
        padX: 2,
      });
      this._drawText(ctx, frame, state.timeText, timeBox, {
        align: "right",
        color: defaultTextColor,
        shadow: screen.message.shadow,
        centerY: msgCenterY,
        padX: 2,
      });
    } else {
      this._drawText(ctx, frame, state.messageText, msgRect, {
        align: "left",
        color: state.matchOver ? dimColor : defaultTextColor,
        shadow: screen.message.shadow,
        centerY: msgCenterY,
        padX: 2,
      });
    }

    const headerBg = headerBitmaps.find((b) => b.sprite === "black_25");
    const headerCenterY = headerBg ? (headerBg.rect[1] + headerBg.rect[3]) * 0.5 : screen.title.rect[1] + 13;
    this._drawText(ctx, frame, state.titleText, screen.title.rect, {
      align: screen.title.align,
      color: defaultTextColor,
      shadow: screen.title.shadow,
      centerY: headerCenterY,
      padX: 2,
    });
    this._drawText(ctx, frame, state.scoreHeaderText, screen.score_header.rect, {
      align: screen.score_header.align,
      color: defaultTextColor,
      shadow: screen.score_header.shadow,
      centerY: headerCenterY,
      padX: 2,
    });

    const list = screen.list;
    const baseBm = skin.bitmaps.base_color;
    const teamBm = skin.bitmaps.team_bar;
    const topHiliteBm = skin.bitmaps.top_hilite;
    const bottomHiliteBm = skin.bitmaps.bottom_hilite;
    const ringBm = skin.bitmaps.ring_of_light;
    const deadBm = skin.bitmaps.dead;
    const barH = baseBm ? baseBm.rect[3] - baseBm.rect[1] : 26;

    let lastValidY0 = list.origin[1] - list.step_y;
    for (let i = 0; i < state.rows.length; i++) {
      const row = state.rows[i];
      const [ox, oy] = i < list.items.length ? list.items[i] : [list.origin[0], list.origin[1] + i * list.step_y];
      lastValidY0 = oy;

      const palette = resolveRowPalette(this.meta, row, { ownColor });
      const textColor = rgbaCss(palette.text_color, defaultTextColor);
      const rowCenterY = oy + barH * 0.5;

      if (row.type === 1) {
        const barSprite = palette.team_bar || teamBm?.sprite || "scoreboard_ui_0";
        this._drawSprite(ctx, frame, barSprite, offsetRect(teamBm.rect, ox, oy), teamBm.blend);

        if (row.placeText && skin.texts.place) {
          this._drawText(ctx, frame, row.placeText, offsetRect(skin.texts.place.rect, ox, oy), {
            align: skin.texts.place.align,
            color: textColor,
            shadow: skin.texts.place.shadow,
            centerY: rowCenterY,
            padX: 1,
          });
        }
        if (skin.texts.team_bar) {
          this._drawText(ctx, frame, row.name, offsetRect(skin.texts.team_bar.rect, ox, oy), {
            align: skin.texts.team_bar.align,
            color: textColor,
            shadow: skin.texts.team_bar.shadow,
            centerY: rowCenterY,
            padX: 2,
          });
        }
        if (skin.texts.score) {
          this._drawText(ctx, frame, row.scoreText, offsetRect(skin.texts.score.rect, ox, oy), {
            align: skin.texts.score.align,
            color: textColor,
            shadow: skin.texts.score.shadow,
            centerY: rowCenterY,
            padX: 2,
          });
        }
      } else {
        const barSprite = palette.player_bar || baseBm?.sprite || "player_ui_0";
        this._drawSprite(ctx, frame, barSprite, offsetRect(baseBm.rect, ox, oy), baseBm.blend);

        if (row.isLocal) {
          const hiliteAlpha = Number.isFinite(timeSec) ? 0.88 + 0.12 * Math.sin(timeSec * 4) : 1;
          if (ringBm?.sprite) {
            this._drawSprite(ctx, frame, ringBm.sprite, offsetRect(ringBm.rect, ox, oy), ringBm.blend, 1);
          }
          if (topHiliteBm?.sprite) {
            this._drawSprite(ctx, frame, topHiliteBm.sprite, offsetRect(topHiliteBm.rect, ox, oy), topHiliteBm.blend, hiliteAlpha);
          }
          if (bottomHiliteBm?.sprite) {
            this._drawSprite(ctx, frame, bottomHiliteBm.sprite, offsetRect(bottomHiliteBm.rect, ox, oy), bottomHiliteBm.blend, hiliteAlpha);
          }
        }

        if (row.dead && deadBm?.sprite) {
          this._drawSprite(ctx, frame, deadBm.sprite, offsetRect(deadBm.rect, ox, oy), deadBm.blend);
        } else if (emblems?.[row.origIndex] && skin.bitmaps.player_emblem) {
          const box = mapRect(frame,offsetRect(skin.bitmaps.player_emblem.rect,ox,oy));
          ctx.drawImage(emblems[row.origIndex],box.x,box.y,box.w,box.h);
        }

        if (row.placeText && skin.texts.place) {
          this._drawText(ctx, frame, row.placeText, offsetRect(skin.texts.place.rect, ox, oy), {
            align: skin.texts.place.align,
            color: textColor,
            shadow: skin.texts.place.shadow,
            centerY: rowCenterY,
            padX: 1,
          });
        }
        if (skin.texts.name) {
          this._drawText(ctx, frame, row.name, offsetRect(skin.texts.name.rect, ox, oy), {
            align: skin.texts.name.align,
            color: textColor,
            shadow: skin.texts.name.shadow,
            centerY: rowCenterY,
            padX: 2,
          });
        }
        if (row.serviceTag && skin.texts.service_tag) {
          this._drawText(ctx, frame, row.serviceTag, offsetRect(skin.texts.service_tag.rect, ox, oy), {
            align: skin.texts.service_tag.align,
            color: textColor,
            shadow: skin.texts.service_tag.shadow,
            centerY: rowCenterY,
            padX: 1,
          });
        }
        if (skin.texts.score) {
          this._drawText(ctx, frame, row.scoreText, offsetRect(skin.texts.score.rect, ox, oy), {
            align: skin.texts.score.align,
            color: textColor,
            shadow: skin.texts.score.shadow,
            centerY: rowCenterY,
            padX: 2,
          });
        }
      }
    }

    // interface/gui_screens/scoreboard/gui_screen_scoreboard.cpp:1143-1167 dynamic footer translation
    if (state.footerText && screen.button_keys?.back) {
      const bk = screen.button_keys.back;
      const shiftY = lastValidY0 - list.last_slot_y0;
      const footerRect = [screen.bounds[0], bk.rect[1] + shiftY, screen.bounds[2], bk.rect[1] + shiftY + 26];
      const text = controls?.H ? state.footerText.replace("[H]","["+controls.H+"]") : state.footerText;
      this._drawText(ctx, frame, text, footerRect, {
        align: "left",
        color: defaultTextColor,
        shadow: "default",
        centerY: footerRect[1] + 12,
        padX: 2,
      });
    }

    return true;
  }
}
