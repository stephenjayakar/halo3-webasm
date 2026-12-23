export const MESSAGES_FORMAT = "H3MS1";

export const REPLACED_MESSAGE_WIDGETS = Object.freeze({
  killFeed: true,
  medals: true,
  prompts: true,
  respawn: true,
});

const K_MESSAGE_COUNT = 5;
const K_MEDAL_COUNT = 4;
const K_STATE_COUNT = 4;
const TICK_HZ = 30;
const BASE_FONT_VIRT_PX = 18;
const SYSTEM_FONT_STACK = "'Segoe UI', system-ui, -apple-system, sans-serif";

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseHexRgb(hex) {
  const clean = typeof hex === "string" ? hex.replace(/^#/, "") : "5da9ff";
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return [93, 169, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function blendRgbCss(c0, c1, t, alpha) {
  const f = clamp(t, 0, 1);
  const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
  const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
  const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
  const a = clamp(alpha, 0, 1);
  return `rgba(${r},${g},${b},${a.toFixed(4)})`;
}

function normalizeId(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function titleWords(text) {
  return String(text || "")
    .replace(/_/g, " ")
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

// interface/chud/chud_draw.cpp:303-325 chud_apply_widget_animation_definition_template.
function evalChudTrack(track, timeMs, periodMs, fallback) {
  if (!track || !track.keys || track.keys.length === 0) return fallback;
  const keys = track.keys;
  if (keys.length === 1) return keys[0][1];
  const fracInput = periodMs > 0 ? clamp(timeMs / periodMs, 0, 1) : 1;
  let fnVal = 0;
  for (const coeff of track.curve) fnVal = fnVal * fracInput + coeff;
  const evalMs = fnVal * periodMs;
  let idx = 0;
  for (let i = keys.length - 2; i >= 0; i--) {
    if (!(keys[i][0] > timeMs) || i === 0) {
      idx = i;
      break;
    }
  }
  const [t0, v0] = keys[idx];
  const [t1, v1] = keys[idx + 1];
  const span = t1 - t0;
  const f = span > 0 ? clamp((evalMs - t0) / span, 0, 1) : 1;
  return v0 + (v1 - v0) * f;
}

function findSequenceOverlap(prevKeys, nextKeys) {
  const maxOverlap = Math.min(prevKeys.length, nextKeys.length);
  for (let len = maxOverlap; len > 0; len--) {
    let matched = true;
    const prevStart = prevKeys.length - len;
    for (let i = 0; i < len; i++) {
      if (prevKeys[prevStart + i] !== nextKeys[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return len;
  }
  return 0;
}

// game/game_engine_util.cpp:90-136,556-727 build_multiplayer_string & parse_multiplayer_string_token.
export function buildMultiplayerString(template, tokens = {}) {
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

function toFiniteInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function feedEntryKey(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return `${item.event ?? ""}|${item.cause || ""}|${item.text || ""}|${item.killer || ""}|${item.victim || ""}|${item.weapon || ""}`;
}

function medalEntryKey(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return `${item.id || ""}|${item.label || item.name || ""}`;
}

function resolveVehicleFamily(rawName) {
  const id = normalizeId(rawName);
  if (!id) return "";
  if (id.startsWith("warthog")) return "warthog";
  if (id.startsWith("hornet")) return "hornet";
  if (id.startsWith("ghost")) return "ghost";
  if (id.startsWith("mongoose")) return "mongoose";
  if (id.startsWith("scorpion")) return "scorpion";
  if (id.startsWith("wraith")) return "wraith";
  if (id === "chopper" || id === "brute_chopper") return "brute_chopper";
  if (id === "prowler" || id === "mauler") return "mauler";
  if (id === "elephant" || id === "behemoth") return "behemoth";
  if (id.startsWith("machinegun") || id === "turret") return "machinegun_turret";
  if (id.startsWith("plasma_cannon") || id.startsWith("plasma_turret")) return "plasma_cannon";
  return id;
}

export class HudMessages {
  constructor(meta = null, atlas = null) {
    this.meta = null;
    this.atlas = null;
    this.ready = false;
    this.replaces = REPLACED_MESSAGE_WIDGETS;
    this._palette = null;
    this._messages = [];
    this._medals = [];
    this._stateMessages = [];
    this._lastTimeSec = null;
    this._prevFeedKeys = [];
    this._prevMedalKeys = [];
    this.reset();
    if (meta && atlas) this.load(meta, atlas);
  }

  load(meta, atlas) {
    this.meta = meta;
    this.atlas = atlas;
    this.ready = Boolean(meta && atlas && meta.format === MESSAGES_FORMAT && meta.layout && meta.colors && meta.rects);
    if (this.ready) {
      const c = meta.colors;
      const primaryRgb = parseHexRgb(c.primary);
      this._palette = {
        base: parseHexRgb(c.base),
        shadow: `rgba(${primaryRgb[0]},${primaryRgb[1]},${primaryRgb[2]},0.82)`,
        flash: [
          parseHexRgb(c.flash_self),
          parseHexRgb(c.flash_friend),
          parseHexRgb(c.flash_enemy),
          parseHexRgb(c.flash_neutral),
        ],
      };
    } else {
      this._palette = null;
    }
    this.reset();
  }

  // interface/chud/chud_messaging_manager.h:77-86 & chud_messaging.cpp:465-476.
  reset() {
    this._messages = Array.from({ length: K_MESSAGE_COUNT }, () => ({
      active: false,
      text: "",
      context: 3,
      startTime: 0,
      targetRow: 0,
      currentRow: 0,
      offset: 0,
      alpha: 0,
      height: 1,
      scale: 0,
    }));
    this._medals = Array.from({ length: K_MEDAL_COUNT }, () => ({
      active: false,
      spriteKey: null,
      displayTime: 0,
      target: 0,
      value: 0,
      eased: 0,
      alpha: 0,
    }));
    this._stateMessages = Array.from({ length: K_STATE_COUNT }, () => ({
      active: false,
      text: "",
      startTime: 0,
      scale: 1,
      offset: 0,
      alpha: 1,
    }));
    this._lastTimeSec = null;
    this._prevFeedKeys = [];
    this._prevMedalKeys = [];
  }

  dispose() {
    if (typeof this.atlas?.close === "function") this.atlas.close();
    this.atlas = null;
    this.meta = null;
    this.ready = false;
    this._palette = null;
    this.reset();
  }

  // interface/chud/chud.cpp:4772-4845 safe frame mapping for 1280x720 virtual space.
  computeFrame(vw, vh) {
    const [safeX, safeY] = this.meta.virtual.safe;
    const left = vw * (1 - safeX) * 0.5;
    const top = vh * (1 - safeY) * 0.5;
    const right = vw - left;
    const bottom = vh - top;
    const safeW = right - left;
    const safeH = bottom - top;
    const unit = safeH / this.meta.virtual.height;
    return { vw, vh, left, top, right, bottom, safeW, safeH, unit };
  }

  // interface/chud/chud_draw.cpp:2770-2797,3782-3809 anchors 22, 25, 26, 27, 28.
  _anchor(frame, anchorType) {
    const lay = this.meta.layout;
    switch (anchorType) {
      case 22:
        return [
          frame.left + (lay.message_anchor_h_offset || 0) * frame.safeW,
          frame.top + lay.notification_v_offset * frame.safeH,
        ];
      case 25:
        return [frame.right, frame.top + lay.state_lr_v_offset * frame.safeH];
      case 26:
        return [frame.left, frame.top + lay.state_lr_v_offset * frame.safeH];
      case 27:
        return [frame.vw * 0.5, frame.top + lay.bottom_state_v_offset * frame.safeH];
      case 28:
        return [frame.vw * 0.5, frame.top + lay.bottom_primary_v_offset * frame.safeH];
      default:
        return [frame.left, frame.top];
    }
  }

  _boardContext(hud) {
    const board = Array.isArray(hud?.scoreboard) ? hud.scoreboard : [];
    let localName = null;
    let localTeam = typeof hud?.team === "number" ? hud.team : -1;
    let localScore = toFiniteInt(hud?.score_self ?? hud?.kills, 0);
    const teamByName = new Map();
    for (const row of board) {
      if (!row || !row.name) continue;
      const t = typeof row.team === "number" ? row.team : -1;
      teamByName.set(row.name, t);
      if (row.is_local) {
        localName = row.name;
        if (typeof row.team === "number") localTeam = row.team;
        if (row.score !== undefined && row.score !== null) localScore = toFiniteInt(row.score, localScore);
        else if (row.kills !== undefined && row.kills !== null) localScore = toFiniteInt(row.kills, localScore);
      }
    }
    const hasTeamScores = Array.isArray(hud?.team_scores) && hud.team_scores.length > 0;
    const hasPlayerTeams = board.some((r) => typeof r?.team === "number" && r.team >= 0);
    const isTeam = (hud?.has_teams ?? hud?.mode === 1) ? (hasTeamScores || hasPlayerTeams || localTeam >= 0) : localTeam >= 0 && hasPlayerTeams;
    return { board, localName, localTeam, localScore, teamByName, isTeam };
  }

  _stateTemplate(stateIndex, isTeam) {
    const entry = this.meta?.multiplayer?.state_responses?.[String(stateIndex)];
    if (!entry) return "";
    return isTeam ? entry.team_text || "" : entry.ffa_text || "";
  }

  // game/game_engine.cpp:905-926 game_engine_get_player_winning_status.
  _resolveWinningStatus(hud, ctx) {
    const teamNames = this.meta?.multiplayer?.team_names || [];
    const explicitWinner =
      (typeof hud?.winner_name === "string" && hud.winner_name.trim()) ||
      (typeof hud?.winner === "string" && hud.winner.trim()) ||
      "";

    if (ctx.isTeam) {
      const scoresByTeam = new Map();
      const hasExplicitTeamScores = Array.isArray(hud?.team_scores) && hud.team_scores.length > 0;
      if (hasExplicitTeamScores) {
        for (let t = 0; t < hud.team_scores.length; t++) {
          scoresByTeam.set(t, toFiniteInt(hud.team_scores[t], 0));
        }
      }
      for (const row of ctx.board) {
        if (typeof row?.team === "number" && row.team >= 0) {
          if (!hasExplicitTeamScores) {
            const prev = scoresByTeam.get(row.team) ?? 0;
            scoresByTeam.set(row.team, prev + toFiniteInt(row.score ?? row.kills, 0));
          } else if (!scoresByTeam.has(row.team)) {
            scoresByTeam.set(row.team, 0);
          }
        }
      }
      if (scoresByTeam.size === 0 && ctx.localTeam >= 0) {
        scoresByTeam.set(ctx.localTeam, ctx.localScore);
      }
      const entries = Array.from(scoresByTeam.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      const localTeamScore = ctx.localTeam >= 0 ? (scoresByTeam.get(ctx.localTeam) ?? 0) : 0;
      if (entries.length === 0) {
        return { code: 1, winningPlayer: "", winningTeam: explicitWinner, localScore: ctx.localScore, localTeamScore };
      }
      const topScore = entries[0][1];
      const tiedTop = entries.length > 1 && entries[1][1] === topScore;
      const winningTeamIdx = tiedTop ? 8 : entries[0][0];
      let code = 1;
      if (!tiedTop && winningTeamIdx === ctx.localTeam) code = 0;
      else if (tiedTop) code = localTeamScore === topScore ? 3 : 2;
      const winningTeam =
        winningTeamIdx >= 0 && winningTeamIdx < teamNames.length ? teamNames[winningTeamIdx] : explicitWinner;
      return { code, winningPlayer: "", winningTeam, localScore: ctx.localScore, localTeamScore };
    }

    const players = ctx.board.length
      ? ctx.board.map((r) => ({
          name: r?.name || "",
          isLocal: Boolean(r?.is_local),
          score: toFiniteInt(r?.score ?? r?.kills, 0),
        }))
      : ctx.localName || hud?.score_self !== undefined || hud?.kills !== undefined
        ? [{ name: ctx.localName || explicitWinner, isLocal: true, score: ctx.localScore }]
        : [];
    players.sort((a, b) => b.score - a.score);
    if (players.length === 0) {
      return { code: 1, winningPlayer: explicitWinner, winningTeam: "", localScore: ctx.localScore, localTeamScore: 0 };
    }
    const topScore = players[0].score;
    const tiedTop = players.length > 1 && players[1].score === topScore;
    let code = 1;
    if (!tiedTop && players[0].isLocal) code = 0;
    else if (tiedTop) code = ctx.localScore === topScore ? 3 : 2;
    const winningPlayer = tiedTop ? "" : players[0].name || explicitWinner;
    return { code, winningPlayer, winningTeam: "", localScore: ctx.localScore, localTeamScore: 0 };
  }

  // multiplayer/multiplayer_globals.multiplayer_globals general events
  // game/game_engine_simulation.cpp:420-611 & game/game_engine_notifications.cpp:830-898.
  resolveFeedEvent(entry, hud) {
    if (typeof entry === "string") {
      const text = entry.trim();
      return text ? { text, context: 3, stringId: null, eventId: null } : null;
    }
    if (!entry || typeof entry !== "object") return null;

    const mp = this.meta?.multiplayer;
    if (entry.context != null && entry.text) {
      // multiplayer_globals response already selected for this screen by the engine.
      return { text: entry.text, context: entry.context, stringId: null, eventId: null };
    }
    const events = mp?.general_events;
    const teamNames = mp?.team_names || [];
    const ctx = this._boardContext(hud);
    const causePlayer = typeof entry.killer === "string" ? entry.killer : "";
    const effectPlayer = typeof entry.victim === "string" ? entry.victim : "";
    const causeTeam =
      typeof entry.cause_team === "number"
        ? entry.cause_team
        : causePlayer && ctx.teamByName.has(causePlayer)
          ? ctx.teamByName.get(causePlayer)
          : -1;
    const effectTeam =
      typeof entry.effect_team === "number"
        ? entry.effect_team
        : effectPlayer && ctx.teamByName.has(effectPlayer)
          ? ctx.teamByName.get(effectPlayer)
          : -1;

    let eventId = null;
    if (Number.isInteger(entry.event)) {
      eventId = entry.event;
    } else if (causePlayer || effectPlayer) {
      const isGuardians = !causePlayer || causePlayer === "Guardians";
      if (isGuardians) {
        const isFall = entry.cause === "falling" || /\bfell\b/i.test(entry.text || "");
        eventId = isFall ? 35 : 13;
      } else if (causePlayer === effectPlayer) {
        eventId = 1;
      } else if (causeTeam >= 0 && causeTeam === effectTeam) {
        eventId = 2;
      } else if (entry.assassination) {
        eventId = 44;
      } else if (entry.splatter) {
        eventId = 36;
      } else if (entry.sticky) {
        eventId = 42;
      } else if (entry.sniper_headshot) {
        eventId = 43;
      } else {
        const w = typeof entry.weapon === "string" ? entry.weapon : "";
        if (w === "Melee") eventId = 37;
        else if (w === "Spartan Laser") eventId = 54;
        else if (w === "Flamethrower" || w === "Firebomb Grenade") eventId = 55;
        else eventId = 0;
      }
    } else if (typeof entry.text === "string" && entry.text.trim()) {
      return { text: entry.text.trim(), context: 3, stringId: null, eventId: null };
    } else {
      return null;
    }

    const responses = events?.[String(eventId)];
    if (!Array.isArray(responses) || responses.length === 0) return null;

    const findForAudience = (aud) => {
      for (const r of responses) {
        if (r.audience !== aud) continue;
        let valid = true;
        switch (r.required_field) {
          case 1:
            valid = causePlayer.length > 0;
            break;
          case 2:
            valid = causeTeam >= 0;
            break;
          case 3:
            valid = effectPlayer.length > 0;
            break;
          case 4:
            valid = effectTeam >= 0;
            break;
          default:
            break;
        }
        if (!valid) continue;
        switch (r.excluded_audience) {
          case 1:
            valid = !ctx.localName || causePlayer !== ctx.localName;
            break;
          case 2:
            valid = ctx.localTeam < 0 || causeTeam !== ctx.localTeam;
            break;
          case 3:
            valid = !ctx.localName || effectPlayer !== ctx.localName;
            break;
          case 4:
            valid = ctx.localTeam < 0 || effectTeam !== ctx.localTeam;
            break;
          default:
            break;
        }
        if (valid) return r;
      }
      return null;
    };

    let matched = null;
    if (ctx.localName && causePlayer === ctx.localName) matched = findForAudience(0);
    if (!matched && ctx.localName && effectPlayer === ctx.localName) matched = findForAudience(2);
    if (!matched && ctx.localTeam >= 0 && causeTeam === ctx.localTeam) matched = findForAudience(1);
    if (!matched && ctx.localTeam >= 0 && effectTeam === ctx.localTeam) matched = findForAudience(3);
    if (!matched) matched = findForAudience(4);
    if (!matched || (matched.flags & 1)) return null;

    const text = buildMultiplayerString(matched.text, {
      "#cause_player": causePlayer,
      "#effect_player": effectPlayer,
      "#cause_team": causeTeam >= 0 && causeTeam < teamNames.length ? teamNames[causeTeam] : "",
      "#effect_team": effectTeam >= 0 && effectTeam < teamNames.length ? teamNames[effectTeam] : "",
    });
    if (!text) return null;
    return {
      text,
      context: clamp(matched.context ?? 3, 0, 3),
      stringId: matched.string_id || null,
      eventId,
    };
  }

  // multiplayer/multiplayer_globals.multiplayer_globals general events & game_engine_simulation.cpp:607-610.
  resolveFeedContext(entry, hud) {
    const resolved = this.resolveFeedEvent(entry, hud);
    return resolved ? resolved.context : 3;
  }

  // interface/chud/chud_draw.cpp:3877-3895 chud_draw_get_medal_sequence_index.
  resolveMedalKey(medal) {
    const med = this.meta?.medals;
    if (!med) return null;
    const candidates = [];
    if (typeof medal === "string") {
      candidates.push(normalizeId(medal));
    } else if (medal && typeof medal === "object") {
      if (medal.id) candidates.push(normalizeId(medal.id));
      if (medal.label) candidates.push(normalizeId(medal.label));
      if (medal.name) candidates.push(normalizeId(medal.name));
    }
    for (const cand of candidates) {
      if (!cand) continue;
      const canonical = med.aliases[cand] || (med.sprites[cand] ? cand : null);
      if (canonical && med.sprites[canonical]) {
        const key = med.sprites[canonical].key;
        if (this.meta.rects[key]) return key;
      }
    }
    return null;
  }

  // interface/chud/chud_messaging.cpp:581-807, ui/hud/hud_messages.unic & web/src/input.js:189-203.
  formatPrompt(rawPrompt, slot = 0) {
    if (typeof rawPrompt !== "string") return "";
    const trimmed = rawPrompt.trim();
    if (!trimmed) return "";

    const pr = this.meta?.prompts;
    const templates = pr?.templates || {};
    const vehicles = pr?.vehicles || {};
    const flip = trimmed.match(/^\[E\] Flip (\w+_flip)$/);
    if (flip && pr?.flip?.[flip[1]]) return pr.flip[flip[1]];

    let m = trimmed.match(/^\[[^\]]+\]\s+Swap for\s+(.+)$/i);
    if (m) {
      const tpl = templates.weapon_swap || "Hold [E] to swap for\n{item}";
      return tpl.replace("{item}", m[1].trim());
    }

    m = trimmed.match(/^\[[^\]]+\]\s+Pick up\s+(.+)$/i);
    if (m) {
      const tpl = templates.equipment_swap || "Hold [E] to swap for {item}";
      return tpl.replace("{item}", m[1].trim());
    }

    m = trimmed.match(/^\[[^\]]+\]\s+Dual-?Wield\s+(.+)$/i);
    if (m) {
      const tpl = templates.weapon_dual || "Hold [V] to dual-wield\n{item}";
      return tpl.replace("{item}", m[1].trim());
    }

    m = trimmed.match(/^\[[^\]]+\]\s+(Drive|Operate|Ride)\s+(.+)$/i);
    if (m) {
      const role = m[1].toLowerCase();
      const rawVeh = m[2].trim();
      const family = resolveVehicleFamily(rawVeh);
      const entry = vehicles[family];
      if (entry) {
        if (entry[role]) return entry[role];
        const fallback = entry.drive || entry.operate || entry.ride;
        if (fallback) return fallback;
      }
      const verb = role === "ride" ? "ride in" : role;
      return `Hold [E] to ${verb} ${titleWords(rawVeh)}`;
    }

    m = trimmed.match(/^\[[^\]]+\]\s+Exit\s+(.+?)(?:\s{2,}\[([^\]]+)\]\s+Detach\s+(.+?))?(?:\s{2,}\[([^\]]+)\]\s+Change seat)?$/i);
    if (m) {
      const vehTitle = titleWords(m[1]);
      const base = `Press [E] to exit ${vehTitle}`;
      if (m[2]) {
        const family = resolveVehicleFamily(m[3].trim());
        const detachLine = vehicles[family]?.detach || `Press [${m[2]}] to detach ${titleWords(m[3])}`;
        return `${detachLine}\n${base}`;
      }
      if (m[4]) return `${base}\nPress [Tab] to change seat`;
      return base;
    }

    void slot;
    return trimmed;
  }

  // game/game_engine.cpp:655-663,2511-2520, game_engine_display.cpp:275-335, game_engine_util.cpp:689-698.
  formatRespawn(hud, alive) {
    if (alive || hud?.match_over) return "";
    const failureKey = hud?.respawn_failure;
    if (failureKey && this.meta?.prompts?.respawn_failures?.[failureKey]) {
      return this.meta.prompts.respawn_failures[failureKey];
    }
    const isTeam = (hud?.has_teams ?? hud?.mode === 1);
    if (hud?.out_of_lives || hud?.lives === 0) {
      return this._stateTemplate(4, isTeam);
    }
    if (hud?.sitting_out) {
      return this._stateTemplate(3, isTeam);
    }
    const rawTimer = hud?.respawn_timer;
    if (typeof rawTimer === "number" && Number.isFinite(rawTimer) && rawTimer > 0) {
      const ticks = Math.round(rawTimer * TICK_HZ);
      if (ticks > 0) {
        const respawnSeconds = clamp(Math.trunc(ticks / TICK_HZ), 0, 0x3ff);
        const tpl = this._stateTemplate(2, isTeam);
        return tpl ? buildMultiplayerString(tpl, { "#local_spawn_time": String(respawnSeconds) }) : "";
      }
    }
    return this._stateTemplate(0, isTeam);
  }

  // game/game_engine_display.cpp:206-339 game_engine_hud_get_state_message & game/game_engine.cpp:2474-2551.
  formatStateMessage(hud, alive, { forHud = true } = {}) {
    const mp = this.meta?.multiplayer;
    if (!mp || !hud) return "";
    const matchOver = Boolean(hud.match_over);
    const engineState = Number.isInteger(hud.game_engine_state)
      ? hud.game_engine_state
      : hud.waiting_for_next_round
        ? 3
        : hud.round_over || matchOver
          ? 2
          : 1;

    if (engineState === 2 && !matchOver) {
      return mp.universal_strings?.mp_round_over || "";
    }
    if (engineState === 3) {
      return mp.universal_strings?.mp_waiting_for_next_round || "";
    }
    if (engineState === 1 && !forHud) {
      const totalRounds = toFiniteInt(hud.total_rounds ?? hud.round_limit, 1);
      if (totalRounds <= 1) return "";
      const currentRound =
        hud.current_round !== undefined ? toFiniteInt(hud.current_round, 1) : toFiniteInt(hud.round_index, 0) + 1;
      return mp.round_progress
        ? buildMultiplayerString(mp.round_progress, {
            "#current_round": String(currentRound),
            "#total_rounds": String(totalRounds),
          })
        : "";
    }

    const ctx = this._boardContext(hud);
    if (matchOver) {
      const win = this._resolveWinningStatus(hud, ctx);
      const stateIdx = win.code === 0 ? 8 : win.code === 3 ? 9 : win.code === 1 ? 10 : 11;
      const tpl = this._stateTemplate(stateIdx, ctx.isTeam);
      if (tpl) {
        if (stateIdx === 9 || stateIdx === 11) return tpl;
        const winnerStr = ctx.isTeam ? win.winningTeam : win.winningPlayer;
        if (winnerStr) {
          return buildMultiplayerString(tpl, {
            "#winning_player": win.winningPlayer,
            "#winning_team": win.winningTeam,
          });
        }
      }
      return mp.universal_strings?.mp_game_over || "";
    }

    if (!alive) {
      return this.formatRespawn(hud, false);
    }

    if (
      hud.recently_started === true ||
      (typeof hud.match_time_s === "number" && Number.isFinite(hud.match_time_s) && hud.match_time_s >= 0 && hud.match_time_s < 3)
    ) {
      return this._stateTemplate(19, ctx.isTeam);
    }

    if (forHud) return "";

    const scoreToWin = Number(hud.score_to_win);
    const unlimited = !(Number.isFinite(scoreToWin) && scoreToWin > 0);
    const win = this._resolveWinningStatus(hud, ctx);
    const offset = unlimited ? 21 : 0;
    const stateIdx = win.code === 0 ? offset + 5 : win.code === 3 ? offset + 6 : win.code === 1 ? offset + 7 : -1;
    if (stateIdx === -1) return "";
    const tpl = this._stateTemplate(stateIdx, ctx.isTeam);
    return tpl
      ? buildMultiplayerString(tpl, {
          "#local_player_score": String(win.localScore),
          "#local_team_score": String(win.localTeamScore),
          "#score_to_win": unlimited ? "0" : String(Math.trunc(scoreToWin)),
        })
      : "";
  }

  _allocateMessageSlot(now) {
    let oldestIdx = 0;
    let oldestTime = Infinity;
    for (let i = 0; i < K_MESSAGE_COUNT; i++) {
      if (!this._messages[i].active) return i;
      if (this._messages[i].startTime < oldestTime) {
        oldestTime = this._messages[i].startTime;
        oldestIdx = i;
      }
    }
    void now;
    return oldestIdx;
  }

  _postMessage(text, context, now, settled) {
    if (!text) return;
    for (let i = 0; i < K_MESSAGE_COUNT; i++) {
      const msg = this._messages[i];
      if (msg.active) {
        msg.targetRow += 1;
        if (settled) msg.currentRow = msg.targetRow;
      }
    }
    const idx = this._allocateMessageSlot(now);
    const slot = this._messages[idx];
    slot.active = true;
    slot.text = text;
    slot.context = clamp(context, 0, 3);
    slot.startTime = settled ? now - 0.5 : now;
    slot.targetRow = 0;
    slot.currentRow = 0;
    slot.offset = 0;
    slot.alpha = 1;
    slot.height = 1;
    slot.scale = settled ? 0 : 1;
  }

  // cutscene/cinematics.cpp:1618-1694 chud_messaging_manager_update_messages.
  _syncAndUpdateFeed(hud, now, dt, settled) {
    const feed = Array.isArray(hud.kill_feed) ? hud.kill_feed : [];
    const nextKeys = feed.map(feedEntryKey);

    if (nextKeys.length === 0) {
      if (this._prevFeedKeys.length > 0) {
        for (const msg of this._messages) msg.active = false;
      }
      this._prevFeedKeys = [];
    } else {
      const overlap = findSequenceOverlap(this._prevFeedKeys, nextKeys);
      const startIdx = Math.max(overlap, nextKeys.length - K_MESSAGE_COUNT);
      for (let i = startIdx; i < feed.length; i++) {
        const resolved = this.resolveFeedEvent(feed[i], hud);
        if (!resolved || !resolved.text) continue;
        this._postMessage(resolved.text, resolved.context, now, settled);
      }
      this._prevFeedKeys = nextKeys;
    }

    const rowDelta = this.meta.layout.message_count_delta || 0;
    const wholeLimit = rowDelta + 2;
    const maxRow = rowDelta + 4;
    const step = dt > 0 ? dt / 0.25 : 0;

    for (let i = 0; i < K_MESSAGE_COUNT; i++) {
      const entry = this._messages[i];
      if (!entry.active) continue;
      if (entry.currentRow < entry.targetRow && step > 0) {
        entry.currentRow = Math.min(entry.currentRow + step, entry.targetRow, maxRow);
      }
      const wholeVal = Math.floor(entry.currentRow);
      const fraction = entry.currentRow - wholeVal;
      entry.offset = Math.sqrt(Math.max(0, fraction)) + wholeVal;

      let rowAlpha = 1;
      if (wholeVal === wholeLimit) rowAlpha = 1 - fraction;
      else if (wholeVal > wholeLimit) rowAlpha = 0;

      const elapsed = Math.max(0, now - entry.startTime);
      const fade = Math.min(elapsed / 0.15, 1);
      entry.height = fade * 0.8 + 0.2;
      const eased = Math.sqrt(fade) * 0.8 + 0.2;
      const scaled = eased * rowAlpha;

      const ramp = clamp((elapsed - 3.5) / 1.5, 0, 1);
      entry.alpha = (1 - ramp) * scaled;
      entry.scale = 1 - Math.min(elapsed / 0.5, 1);

      if (entry.alpha < 0.0001) {
        entry.active = false;
      }
    }
  }

  _allocateMedalSlot() {
    let oldestIdx = 0;
    let oldestTime = Infinity;
    for (let i = 0; i < K_MEDAL_COUNT; i++) {
      if (!this._medals[i].active) return i;
      if (this._medals[i].displayTime < oldestTime) {
        oldestTime = this._medals[i].displayTime;
        oldestIdx = i;
      }
    }
    return oldestIdx;
  }

  _postMedal(spriteKey, now, settled) {
    if (!spriteKey) return;
    for (let i = 0; i < K_MEDAL_COUNT; i++) {
      const m = this._medals[i];
      if (m.active) {
        m.target += 1;
        if (settled) m.value = m.target;
      }
    }
    const idx = this._allocateMedalSlot();
    const slot = this._medals[idx];
    slot.active = true;
    slot.spriteKey = spriteKey;
    slot.displayTime = settled ? now - 0.75 : now;
    slot.target = 0;
    slot.value = 0;
    slot.eased = 0;
    slot.alpha = 1;
  }

  // interface/chud/chud_messaging.cpp:121-177 c_chud_messaging_manager::update_medals.
  _syncAndUpdateMedals(hud, now, dt, settled) {
    const medals = Array.isArray(hud.medals) ? hud.medals : [];
    const nextKeys = medals.map(medalEntryKey);

    if (nextKeys.length === 0) {
      if (this._prevMedalKeys.length > 0) {
        for (const m of this._medals) {
          if (m.active && now - m.displayTime < 3.5) m.active = false;
        }
      }
      this._prevMedalKeys = [];
    } else {
      const overlap = findSequenceOverlap(this._prevMedalKeys, nextKeys);
      const startIdx = Math.max(overlap, nextKeys.length - K_MEDAL_COUNT);
      for (let i = startIdx; i < medals.length; i++) {
        const key = this.resolveMedalKey(medals[i]);
        if (key) this._postMedal(key, now, settled);
      }
      this._prevMedalKeys = nextKeys;
    }

    const maximum = 4;
    const limit = maximum + 1;
    const step = dt > 0 ? dt / 0.25 : 0;

    for (let i = 0; i < K_MEDAL_COUNT; i++) {
      const medal = this._medals[i];
      if (!medal.active) continue;
      if (medal.value < medal.target && step > 0) {
        medal.value = Math.min(medal.value + step, medal.target, limit);
      }
      const whole = Math.floor(medal.value);
      const fraction = medal.value - whole;
      medal.eased = Math.sqrt(Math.max(0, fraction)) + whole;

      let slotAlpha = 1;
      if (whole === maximum) slotAlpha = 1 - fraction;
      else if (whole > maximum) slotAlpha = 0;

      const progress = clamp((now - medal.displayTime - 3.5) / 1.5, 0, 1);
      medal.alpha = (1 - progress) * slotAlpha;
      if (!(medal.alpha >= 0.0001)) {
        medal.active = false;
      }
    }
  }

  // interface/chud/chud_messaging.cpp:93-106,179-224 chud_messaging_set_text & update_state_messages.
  _setStateText(index, text, now, settled) {
    const entry = this._stateMessages[index];
    if (entry.active && entry.text === text) return;
    entry.text = text;
    entry.active = text.length > 0;
    entry.startTime = settled ? now - 0.2 : now;
  }

  _syncAndUpdateStates(hud, alive, now, settled, controls) {
    const keys = text => controls ? text.replace(/\[(E|V|Tab|Q|F)\]/g, (token,key) =>
      controls[key] ? "["+controls[key]+"]" : token) : text;
    const primary = alive ? this.formatPrompt(hud.pickup_prompt, 0) : "";
    const secondary = alive ? this.formatPrompt(hud.dual_prompt, 1) : "";
    const stateMsg = this.formatStateMessage(hud, alive, { forHud: true });

    this._setStateText(0, keys(primary), now, settled);
    this._setStateText(1, keys(secondary), now, settled);
    this._setStateText(2, stateMsg, now, settled);
    this._setStateText(3, "", now, settled);

    for (let i = 0; i < K_STATE_COUNT; i++) {
      const entry = this._stateMessages[i];
      if (!entry.active) continue;
      if (i < 2) {
        const elapsed = Math.max(0, now - entry.startTime);
        const progress = Math.min(elapsed / 0.15, 1);
        entry.scale = 1 + (1 - progress);
        entry.offset = 1 - progress;
      } else {
        entry.scale = 1;
        entry.offset = 0;
      }
      entry.alpha = 1;
    }
  }

  _measureLineWidth(ctx, text, fontPx) {
    const measured = this.font?.width(text,fontPx);
    if (measured != null) return measured;
    if (typeof ctx.measureText === "function") {
      const m = ctx.measureText(text);
      if (m && Number.isFinite(m.width) && m.width > 0) return m.width;
    }
    return text.length * fontPx * 0.56;
  }

  _drawMultilineText(ctx, frame, x, y, text, align, baseline, fontPx, fillStyle, maxWidth, popScale = 1) {
    const lines = text.split("\n").filter((l) => l.length > 0);
    if (lines.length === 0) return;

    ctx.save();
    let px = Math.max(10, Math.round(fontPx));
    ctx.font = `600 ${px}px ${SYSTEM_FONT_STACK}`;

    let widest = 0;
    for (const line of lines) {
      const w = this._measureLineWidth(ctx, line, px);
      if (w > widest) widest = w;
    }
    if (maxWidth > 0 && widest > maxWidth) {
      px = Math.max(9, Math.floor(px * (maxWidth / widest)));
      ctx.font = `600 ${px}px ${SYSTEM_FONT_STACK}`;
    }

    const lineStep = px * 1.2;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillStyle = fillStyle;
    ctx.shadowColor = this._palette.shadow;
    ctx.shadowBlur = Math.max(1, 2 * frame.unit);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.max(0.5, frame.unit);

    const visualScale = 1 + (popScale - 1) * 0.12;
    const drawLine = (line, x, y, width) => {
      if (!this.font?.draw(ctx,line,x,y,px,width)) ctx.fillText(line,x,y,width);
    };
    if (Math.abs(visualScale - 1) > 0.002) {
      ctx.translate(x, y);
      ctx.scale(visualScale, visualScale);
      for (let i = 0; i < lines.length; i++) {
        drawLine(lines[i], 0, i * lineStep, maxWidth > 0 ? maxWidth / visualScale : undefined);
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        drawLine(lines[i], x, y + i * lineStep, maxWidth > 0 ? maxWidth : undefined);
      }
    }
    ctx.restore();
  }

  // interface/chud/chud_draw.cpp:3897-4041 c_chud_messaging_manager::draw.
  draw(ctx, vw, vh, hud, { timeSec, localAlive, controls } = {}) {
    if (!this.ready || !ctx || !hud || !(vw > 0) || !(vh > 0)) return false;

    const stateless = typeof timeSec !== "number" || !Number.isFinite(timeSec);
    if (stateless || (this._lastTimeSec !== null && timeSec < this._lastTimeSec - 1e-4)) {
      this.reset();
    }

    const coldStart = stateless || this._lastTimeSec === null;
    const now = stateless ? 10 : timeSec;
    const dt = coldStart ? 0 : Math.max(0, now - this._lastTimeSec);
    const alive = localAlive !== undefined ? Boolean(localAlive) : (hud.alive ?? hud.player?.alive ?? true);

    this._syncAndUpdateFeed(hud, now, dt, coldStart);
    this._syncAndUpdateMedals(hud, now, dt, coldStart);
    this._syncAndUpdateStates(hud, alive, now, coldStart, controls);

    if (!stateless) this._lastTimeSec = now;

    const frame = this.computeFrame(vw, vh);
    const lay = this.meta.layout;
    const [msgAx, msgAy] = this._anchor(frame, 22);

    // 1. Feed messages (m_messages, anchor 22, chud_draw.cpp:3905-3931).
    const maxFeedWidth = Math.max(120, Math.min(frame.safeW * 0.62, frame.safeW - 12));
    for (let i = 0; i < K_MESSAGE_COUNT; i++) {
      const message = this._messages[i];
      if (!message.active || message.alpha < 0.0001) continue;
      const y = msgAy + (message.offset + 0.5) * lay.message_height * frame.unit;
      const fontPx = (this.font?.em ?? BASE_FONT_VIRT_PX) * lay.message_scale * message.height * frame.unit;
      const flashRgb = this._palette.flash[message.context] || this._palette.flash[3];
      const fill = blendRgbCss(this._palette.base, flashRgb, message.scale, message.alpha);
      this._drawMultilineText(ctx, frame, msgAx, y, message.text, "left", "middle", fontPx, fill, maxFeedWidth, 1);
    }

    // 2. State messages (m_state_messages[0..3], anchors 25..28, chud_draw.cpp:3935-3973).
    const bothPrompts = this._stateMessages[0].active && this._stateMessages[1].active;
    const sideMaxWidth = Math.max(110, bothPrompts ? frame.safeW * 0.46 : frame.safeW * 0.88);
    const centerMaxWidth = Math.max(140, frame.safeW * 0.94);

    for (let stateIdx = 0; stateIdx < K_STATE_COUNT; stateIdx++) {
      const state = this._stateMessages[stateIdx];
      if (!state.active || state.alpha < 0.0001) continue;
      const [sx, sy] = this._anchor(frame, stateIdx + 25);
      const align = stateIdx === 0 ? "right" : stateIdx === 1 ? "left" : "center";
      const maxW = stateIdx < 2 ? sideMaxWidth : centerMaxWidth;
      const fontPx = (this.font?.em ?? BASE_FONT_VIRT_PX) * lay.state_text_scale * frame.unit;
      const fill = blendRgbCss(this._palette.base, this._palette.flash[3], state.offset, state.alpha);
      this._drawMultilineText(ctx, frame, sx, sy, state.text, align, "top", fontPx, fill, maxW, state.scale);
    }

    // 3. Medals (m_medals, anchor 22, chud_draw.cpp:3977-4040).
    const medalAnim = this.meta.medals?.animation;
    const periodMs = medalAnim?.ms || 700;
    const tracks = medalAnim?.tracks || {};
    const medalUnit = Math.min(frame.unit, frame.safeW / (K_MEDAL_COUNT * lay.medal_width));

    for (let i = 0; i < K_MEDAL_COUNT; i++) {
      const medal = this._medals[i];
      if (!medal.active || medal.alpha < 0.0001) continue;
      const rect = this.meta.rects[medal.spriteKey];
      if (!rect) continue;

      const elapsedMs = Math.max(0, (now - medal.displayTime) * 1000);
      const animRot = evalChudTrack(tracks.rotation, elapsedMs, periodMs, 0);
      const animScale = evalChudTrack(tracks.scale, elapsedMs, periodMs, 1);
      const animAlpha = evalChudTrack(tracks.alpha, elapsedMs, periodMs, 1);
      const totalAlpha = clamp(medal.alpha * animAlpha, 0, 1);
      if (totalAlpha < 0.0001) continue;

      const [rx, ry, rw, rh] = rect;
      const cx = msgAx + (medal.eased + 0.5) * lay.medal_width * medalUnit;
      const cy = msgAy - 0.5 * lay.medal_width * medalUnit;
      const s = lay.medal_scale * animScale * medalUnit;

      ctx.save();
      ctx.globalAlpha = totalAlpha;
      ctx.translate(cx, cy);
      if (Math.abs(animRot) > 1e-4) ctx.rotate(animRot);
      ctx.scale(s, s);
      ctx.drawImage(this.atlas, rx, ry, rw, rh, -rw * 0.5, -rh * 0.5, rw, rh);
      ctx.restore();
    }

    return true;
  }
}
