#!/usr/bin/env node
// Standalone verification for Halo 3 common round lifecycle, scoring,
// overtime/sudden death, and team rotation (crates/h3-sim/native/match_rounds.cpp.in
// and crates/h3-sim/src/match_rounds.rs).
//
// 1. Decodes all 35 installed MCC halo3/game_variants/*-?_010.bin variants.
// 2. Expands @source directives with build.rs rules and compiles with -Werror
//    on x86_64-pc-windows-msvc and wasm32-unknown-unknown:
//    - standalone (objective_frame.cpp.in + match_rounds.cpp.in)
//    - combined with all build.rs templates
//    - combined with all build.rs templates + all objective_*.cpp.in templates
// 3. Compiles and runs a native C++ behavioral test suite covering all 35
//    variants and all lifecycle/scoring/overtime/rotation/lives/tie rules.
// 4. Compiles and runs a native Rust test binary directly against
//    crates/h3-sim/src/match_rounds.rs and standalone_x86_64.lib.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const NATIVE_DIR = path.join(ROOT, "crates", "h3-sim", "native");
const BUILD_RS = path.join(ROOT, "crates", "h3-sim", "build.rs");
const SCRATCH = path.join(ROOT, "work", "match_rounds");
fs.mkdirSync(SCRATCH, { recursive: true });

function findH3Source() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const local = path.join(ROOT, "ref", "halo-3");
  if (fs.existsSync(path.join(local, "source"))) return local;
  return path.join(os.homedir(), "tmp", "halo3-decomp-ref");
}

function findLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const local = path.join(os.homedir(), "tools", "emsdk", "upstream", "bin");
  if (fs.existsSync(local)) return local;
  return "";
}

const H3_SOURCE = findH3Source();
const LLVM_BIN = findLlvmBin();
const CLANG = LLVM_BIN ? path.join(LLVM_BIN, "clang++.exe") : "clang++";
const LLVM_AR = LLVM_BIN ? path.join(LLVM_BIN, "llvm-ar.exe") : "llvm-ar";
const PYTHON = process.env.PYTHON || "python";

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    ...opts,
  });
}

let cachedReclaimerCpp = null;
function expandTemplates(templates) {
  const out = [];
  for (const name of templates) {
    const full = path.join(NATIVE_DIR, name);
    out.push(`#line 1 "${name}"\n`);
    const lines = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line === "// @reclaimer-modes") {
        if (cachedReclaimerCpp === null) {
          cachedReclaimerCpp = run(PYTHON, [path.join(ROOT, "tools", "reclaimer_modes.py"), "--cpp"], { capture: true });
        }
        out.push(cachedReclaimerCpp);
        out.push(`#line ${idx + 2} "${name}"\n`);
      } else if (line.startsWith("// @source ")) {
        const fields = line.slice("// @source ".length).split("|");
        const [relPath, start, end] = fields;
        const srcPath = path.join(H3_SOURCE, relPath);
        const body = fs.readFileSync(srcPath, "utf8").replace(/\r\n/g, "\n");
        let count = 0;
        let pos = -1;
        let idxSearch = 0;
        while ((idxSearch = body.indexOf(start, idxSearch)) !== -1) {
          if (pos === -1) pos = idxSearch;
          count++;
          idxSearch += start.length;
        }
        if (count !== 1) {
          throw new Error(`expected 1 match for ${JSON.stringify(start)} in ${relPath}, got ${count}`);
        }
        const rest = body.slice(pos);
        let n;
        if (end === "}") {
          const close = rest.indexOf("\n}");
          if (close === -1) throw new Error(`missing closing brace for ${start} in ${relPath}`);
          n = close + 2;
        } else if (end === "block") {
          const lastNl = body.lastIndexOf("\n", pos - 1);
          const indent = body.slice(lastNl + 1, pos);
          if (indent.trim() !== "") throw new Error(`unaligned ${start} in ${relPath}`);
          const marker = `\n${indent}}`;
          const close = rest.indexOf(marker);
          if (close === -1) throw new Error(`unclosed ${start} in ${relPath}`);
          n = close + marker.length;
        } else if (end === ";") {
          const close = rest.indexOf(";");
          if (close === -1) throw new Error(`missing ';' after ${start} in ${relPath}`);
          n = close + 1;
        } else if (end === "") {
          const close = rest.indexOf("\n");
          n = close === -1 ? rest.length : close;
        } else {
          const close = rest.indexOf(end);
          if (close === -1) throw new Error(`missing ${JSON.stringify(end)} after ${start} in ${relPath}`);
          n = close;
        }
        const startLine = body.slice(0, pos).split("\n").length;
        out.push(`#line ${startLine} "${relPath}"\n${rest.slice(0, n)}\n#line ${idx + 2} "${name}"\n`);
      } else {
        out.push(line + "\n");
      }
    }
  }
  return out.join("");
}

function parseBuildRsTemplates() {
  const text = fs.readFileSync(BUILD_RS, "utf8");
  const m = text.match(/for name in \[(.*?)\]/s);
  if (!m) throw new Error("could not find template list in build.rs");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function compileUnit(label, templates) {
  const cppPath = path.join(SCRATCH, `${label}.cpp`);
  fs.writeFileSync(cppPath, expandTemplates(templates), "utf8");
  const objs = {};
  for (const target of ["x86_64-pc-windows-msvc", "wasm32-unknown-unknown"]) {
    const objPath = path.join(SCRATCH, `${label}_${target}.o`);
    run(CLANG, [
      `--target=${target}`,
      "-c",
      "-O2",
      "-std=c++17",
      "-ffreestanding",
      "-fno-exceptions",
      "-fno-rtti",
      "-ffp-contract=off",
      "-fno-stack-protector",
      "-fms-extensions",
      "-Werror",
      cppPath,
      "-o",
      objPath,
    ]);
    objs[target] = objPath;
    console.log(`[ok] compile ${label} (${target}, -Werror)`);
  }
  return objs;
}

// 1. Decode all 35 MCC stock variants.
console.log("Decoding all 35 installed MCC halo3/game_variants/*-?_010.bin variants...");
const variantsJson = run(
  PYTHON,
  [
    "-c",
    `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "tools"))})
import stock_modes
rows = []
for r in stock_modes.variants():
    v = r["variant"]
    m = v["misc"]
    rs = v["respawn"]
    sl = v["slayer"]
    eng = r["engine"]
    name = v["metadata"]["display_name"]
    # Symmetric & sudden_death flags per Halo 3 variant options
    symmetric = True
    sudden_death = 0
    if eng == "ctf":
        symmetric = (name != "One Flag")
        sudden_death = -1
    elif eng == "assault":
        symmetric = (name != "One Bomb")
        sudden_death = -1
    elif eng == "territories":
        symmetric = (name != "Territories")
        sudden_death = -1
    elif eng == "vip":
        symmetric = (name not in ("One Sided VIP", "Escort"))
        sudden_death = 0
    rows.append({
        "mode": r["mode"],
        "engine": eng,
        "name": name,
        "engine_type": int(v["engine_type"]),
        "teams_enabled": int(bool(m["teams_enabled"])),
        "round_reset_players": int(bool(m["round_reset_players"])),
        "round_reset_map": int(bool(m["round_reset_map"])),
        "round_time_limit_minutes": int(m["round_time_limit_minutes"]),
        "round_limit": int(m["round_limit"]),
        "early_victory_win_count": int(m["early_victory_win_count"]),
        "team_scoring_method": int(m["team_scoring_method"]),
        "lives_per_round": int(rs["lives_per_round"]),
        "team_lives_per_round": int(rs["team_lives_per_round"]),
        "score_to_win": int(sl["score_to_win"]),
        "sudden_death": sudden_death,
        "symmetric": int(symmetric),
    })
assert len(rows) == 35, f"expected 35 variants, got {len(rows)}"
print(json.dumps(rows))
`,
  ],
  { capture: true }
);
const variants = JSON.parse(variantsJson);
console.log(`[ok] decoded ${variants.length} installed MCC variants`);

// 2. Compile standalone, combined with build.rs, and combined with all objective_*.cpp.in.
const standaloneObjs = compileUnit("standalone", ["objective_frame.cpp.in", "match_rounds.cpp.in"]);

const buildTemplates = parseBuildRsTemplates();
const combinedTemplates = [...buildTemplates];
for (const extra of ["objective_frame.cpp.in", "match_rounds.cpp.in"]) {
  if (!combinedTemplates.includes(extra)) combinedTemplates.push(extra);
}
compileUnit("combined_build", combinedTemplates);

const objectiveTemplates = fs
  .readdirSync(NATIVE_DIR)
  .filter((f) => f.startsWith("objective_") && f.endsWith(".cpp.in") && f !== "objective_frame.cpp.in")
  .sort();
const allTemplates = [...buildTemplates];
if (!allTemplates.includes("objective_frame.cpp.in")) allTemplates.push("objective_frame.cpp.in");
for (const o of objectiveTemplates) {
  if (!allTemplates.includes(o)) allTemplates.push(o);
}
if (!allTemplates.includes("match_rounds.cpp.in")) allTemplates.push("match_rounds.cpp.in");
compileUnit("combined_all_objectives", allTemplates);

// 3. Build and run native C++ behavioral test suite covering all 35 variants + edge cases.
const variantsHeader = path.join(SCRATCH, "variants_table.h");
const variantLines = variants.map(
  (v) =>
    `  { ${v.mode}, ${JSON.stringify(v.engine)}, ${JSON.stringify(v.name)}, ` +
    `${v.engine_type}, ${v.teams_enabled}, ${v.round_reset_players}, ${v.round_reset_map}, ` +
    `${v.round_time_limit_minutes}, ${v.round_limit}, ${v.early_victory_win_count}, ` +
    `${v.team_scoring_method}, ${v.lives_per_round}, ${v.team_lives_per_round}, ` +
    `${v.score_to_win}, ${v.sudden_death}, ${v.symmetric} },`
);
fs.writeFileSync(
  variantsHeader,
  `#pragma once
struct StockVariantRow {
    int mode;
    const char *engine;
    const char *name;
    int engine_type;
    int teams_enabled;
    int round_reset_players;
    int round_reset_map;
    int round_time_limit_minutes;
    int round_limit;
    int early_victory_win_count;
    int team_scoring_method;
    int lives_per_round;
    int team_lives_per_round;
    int score_to_win;
    int sudden_death;
    int symmetric;
};
static const StockVariantRow kStockVariants[] = {
${variantLines.join("\n")}
};
static constexpr int kStockVariantCount = (int)(sizeof(kStockVariants) / sizeof(kStockVariants[0]));
`,
  "utf8"
);

const cppTestPath = path.join(SCRATCH, "test_match_rounds.cpp");
// The standalone object owns the runtime callbacks. The harness only needs
// the frame ABI, otherwise both objects define h3_objective_with_world.
const objFrameSrc = expandTemplates(["objective_frame.cpp.in"]).match(
  /namespace match_io \{[\s\S]*?\} \/\/ namespace match_io/
)?.[0];
if (!objFrameSrc?.includes("struct Frame {")) throw new Error("Missing objective frame ABI");
fs.writeFileSync(
  cppTestPath,
  `#include <cstdio>
#include <cstdlib>
#include <cstring>
#include "variants_table.h"

${objFrameSrc}

struct MatchRoundsConfig {
    int engine_type, teams_enabled, round_reset_players, round_reset_map;
    int round_time_limit_minutes, round_limit, early_victory_win_count, team_scoring_method;
    int lives_per_round, team_lives_per_round, score_to_win, sudden_death_seconds;
    int symmetric, player_count, tick_rate;
    unsigned int seed;
};
struct MatchRoundsState {
    int data[222];
};
struct PlayerInput {
    int team, active, alive, died, lives, score, kills, deaths, assists;
};
struct RoundInput {
    int round, tick, custom_team_score, team_score[2], round_over, overtime, winning_team;
    PlayerInput players[16];
};
struct RoundOutput {
    int phase, engine_state, round_index, start_next_round, round_ended_this_tick;
    int match_finished, locked, in_overtime, reset_players, reset_map, defending_team;
    int team_mapping[9], round_winner, match_winner, match_tied, end_condition;
    int elapsed_ticks, remaining_ticks, state_timer_ticks;
    int player_score[16], player_total_score[16], player_rounds_won[16];
    int player_lives[16], player_eliminated[16], player_rank[16];
    int team_score[8], team_total_score[8], team_rounds_won[8], team_lives[8], team_rank[8];
};

extern "C" void h3_match_rounds_init(MatchRoundsState *state, const MatchRoundsConfig *config);
extern "C" void h3_match_rounds_tick(MatchRoundsState *state, const MatchRoundsConfig *config,
                                     const RoundInput *input, RoundOutput *out);
extern "C" void h3_match_rounds_from_frame(const match_io::Frame *frame, int sim_tick, RoundInput *out);

#define CHECK(cond) do { if (!(cond)) { \\
    std::fprintf(stderr, "FAIL at line %d: %s\\n", __LINE__, #cond); \\
    std::exit(1); \\
} } while (0)

static RoundInput make_input(int tick, int n, bool teams) {
    RoundInput in{};
    in.round = -1;
    in.tick = tick;
    in.winning_team = -1;
    for (int i = 0; i < n; ++i) {
        in.players[i].team = teams ? (i % 2) : i;
        in.players[i].active = 1;
        in.players[i].alive = 1;
        in.players[i].lives = -2;
    }
    return in;
}

static MatchRoundsConfig from_stock(const StockVariantRow &r, int players) {
    MatchRoundsConfig c{};
    c.engine_type = r.engine_type;
    c.teams_enabled = r.teams_enabled;
    c.round_reset_players = r.round_reset_players;
    c.round_reset_map = r.round_reset_map;
    c.round_time_limit_minutes = r.round_time_limit_minutes;
    c.round_limit = r.round_limit;
    c.early_victory_win_count = r.early_victory_win_count;
    c.team_scoring_method = r.team_scoring_method;
    c.lives_per_round = r.lives_per_round;
    c.team_lives_per_round = r.team_lives_per_round;
    c.score_to_win = r.score_to_win;
    c.sudden_death_seconds = r.sudden_death;
    c.symmetric = r.symmetric;
    c.player_count = players;
    c.tick_rate = 30;
    c.seed = 1;
    return c;
}

static const StockVariantRow &find_variant(const char *name) {
    for (int i = 0; i < kStockVariantCount; ++i) {
        if (std::strcmp(kStockVariants[i].name, name) == 0) return kStockVariants[i];
    }
    std::fprintf(stderr, "missing variant %s\\n", name);
    std::exit(1);
}

int main() {
    CHECK(kStockVariantCount == 35);

    // 1. Smoke + invariants across ALL 35 installed MCC variants.
    for (int i = 0; i < kStockVariantCount; ++i) {
        const auto &v = kStockVariants[i];
        auto cfg = from_stock(v, 4);
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        auto in = make_input(0, 4, v.teams_enabled != 0);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.phase == 1);
        CHECK(out.start_next_round == 1);
        CHECK(out.locked == 0);
        CHECK(out.match_finished == 0);
        CHECK(out.in_overtime == 0);
        if (v.round_time_limit_minutes == 0) {
            CHECK(out.remaining_ticks == -1);
            // Unlimited time must not expire even after 100k ticks and overtime=1.
            in.tick = 100000;
            in.overtime = 1;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.phase == 1);
            CHECK(out.match_finished == 0);
            CHECK(out.in_overtime == 0);
        } else {
            CHECK(out.remaining_ticks == v.round_time_limit_minutes * 60 * 30);
        }
        if (v.teams_enabled) {
            CHECK(out.defending_team == 0 || out.defending_team == 1);
            CHECK(out.team_mapping[0] == out.defending_team);
            CHECK(out.team_mapping[1] == (1 - out.defending_team));
        } else {
            CHECK(out.defending_team == -1);
        }
        if (v.score_to_win == 0) {
            // Unlimited score must not end round on high score.
            in.tick = 30;
            in.overtime = 0;
            in.players[0].score = 999;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.phase == 1);
            CHECK(out.round_ended_this_tick == 0);
        }
    }
    std::printf("[ok] all 35 installed MCC variants initialized & verified\\n");

    // 2. FFA Slayer (score_to_win = 25, rounds = 1, time = 0 unlimited).
    {
        auto cfg = from_stock(find_variant("Slayer"), 4);
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        auto in = make_input(0, 4, false);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.phase == 1 && out.start_next_round == 1);
        in.tick = 100;
        in.players[2].score = 24;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.phase == 1 && out.match_finished == 0);
        in.tick = 101;
        in.players[2].score = 25;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.round_ended_this_tick == 1);
        CHECK(out.match_finished == 1);
        CHECK(out.phase == 4);
        CHECK(out.locked == 1);
        CHECK(out.round_winner == 2);
        CHECK(out.match_winner == 2);
        CHECK(out.match_tied == 0);
        CHECK(out.player_rounds_won[2] == 1);
        CHECK(out.player_total_score[2] == 25);
    }
    std::printf("[ok] FFA Slayer score limit & match end\\n");

    // 3. Lowball (team_scoring_method = 1 minimum, score_to_win = 25).
    {
        auto cfg = from_stock(find_variant("Lowball"), 4);
        CHECK(cfg.team_scoring_method == 1);
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        auto in = make_input(0, 4, true);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        // Player 0 (team 0) scores 1..25 while teammate Player 2 stays at 0 -> team 0 score stays 0!
        for (int s = 1; s <= 25; ++s) {
            in.tick = s;
            in.players[0].score = s;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.team_score[0] == 0);
            CHECK(out.match_finished == 0);
        }
        // Now Player 2 (team 0) climbs 1..25 -> team 0 score climbs 1..25 and wins at 25!
        for (int s = 1; s <= 25; ++s) {
            in.tick = 30 + s;
            in.players[2].score = s;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.team_score[0] == s);
        }
        CHECK(out.match_finished == 1);
        CHECK(out.round_winner == 0);
        CHECK(out.match_winner == 0);
    }
    std::printf("[ok] Lowball team_scoring_method=minimum\\n");

    // 4. One Flag CTF (4 rounds, 4 min, asymmetric defender rotation 0->1->0->1, infinite sudden death).
    {
        auto cfg = from_stock(find_variant("One Flag"), 4);
        CHECK(cfg.round_limit == 4 && cfg.symmetric == 0 && cfg.sudden_death_seconds == -1);
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        int tick = 0;
        int expected_def[4] = {0, 1, 0, 1};
        for (int r = 0; r < 4; ++r) {
            auto in = make_input(tick, 4, true);
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            if (r == 0) {
                CHECK(out.start_next_round == 1);
                CHECK(out.round_index == 0);
                CHECK(out.defending_team == expected_def[0]);
            }
            // Advance to time limit (4 * 60 * 30 = 7200 ticks) with overtime=1 on round 0.
            if (r == 0) {
                in.tick = tick + 7200;
                in.overtime = 1;
                h3_match_rounds_tick(&st, &cfg, &in, &out);
                CHECK(out.phase == 1);
                CHECK(out.in_overtime == 1);
                CHECK(out.round_ended_this_tick == 0);
                // Stay in infinite sudden death for 1000 more ticks.
                in.tick = tick + 8200;
                in.overtime = 1;
                h3_match_rounds_tick(&st, &cfg, &in, &out);
                CHECK(out.phase == 1 && out.in_overtime == 1);
                // Team 1 scores 1 during overtime -> wins round 0!
                in.tick = tick + 8201;
                in.players[1].score = 1;
                h3_match_rounds_tick(&st, &cfg, &in, &out);
                CHECK(out.round_ended_this_tick == 1);
                CHECK(out.round_winner == 1);
                CHECK(out.phase == 2 && out.locked == 1 && out.state_timer_ticks == 150);
                tick = in.tick;
            } else {
                // Round r: team (r % 2) scores 1 (so team 1 wins r=0,1,3 -> 3-1 overall).
                int scorer = (r == 2) ? 0 : 1;
                in.tick = tick + 10;
                in.players[scorer].score = 1;
                h3_match_rounds_tick(&st, &cfg, &in, &out);
                CHECK(out.round_ended_this_tick == 1);
                CHECK(out.round_winner == (scorer % 2));
                tick = in.tick;
            }
            if (r < 3) {
                CHECK(out.match_finished == 0);
                // Step 150 ticks of RoundOver (state 2) + 30 ticks of RoundReset (state 3) = 180 ticks.
                for (int k = 1; k <= 180; ++k) {
                    tick++;
                    auto inter = make_input(tick, 4, true);
                    h3_match_rounds_tick(&st, &cfg, &inter, &out);
                    if (k < 150) CHECK(out.phase == 2 && out.locked == 1);
                    else if (k < 180) CHECK(out.phase == 3 && out.locked == 1 && out.round_index == r + 1);
                    else {
                        CHECK(out.phase == 1 && out.locked == 0 && out.start_next_round == 1);
                        CHECK(out.round_index == r + 1);
                        CHECK(out.defending_team == expected_def[r + 1]);
                        CHECK(out.team_mapping[0] == expected_def[r + 1]);
                        CHECK(out.team_mapping[1] == 1 - expected_def[r + 1]);
                        CHECK(out.reset_players == 1 && out.reset_map == 1);
                        CHECK(out.team_score[0] == 0 && out.team_score[1] == 0);
                    }
                }
            } else {
                CHECK(out.match_finished == 1 && out.phase == 4 && out.locked == 1);
                CHECK(out.team_rounds_won[1] == 3 && out.team_rounds_won[0] == 1);
                CHECK(out.team_total_score[1] == 3 && out.team_total_score[0] == 1);
                CHECK(out.match_winner == 1 && out.match_tied == 0);
            }
        }
    }
    std::printf("[ok] One Flag CTF 4-round rotation, infinite overtime & intermission\\n");

    // 5. Timed sudden death (10s = 300 ticks) + tie on expiration.
    {
        auto cfg = from_stock(find_variant("Elimination"), 4);
        cfg.sudden_death_seconds = 10;
        cfg.round_limit = 1;
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        auto in = make_input(0, 4, true);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        // Jump to time limit (3*60*30 = 5400) with overtime=1.
        in.tick = 5400;
        in.overtime = 1;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.phase == 1 && out.in_overtime == 1 && out.remaining_ticks == 300);
        for (int k = 1; k < 300; ++k) {
            in.tick = 5400 + k;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.phase == 1 && out.in_overtime == 1 && out.remaining_ticks == 300 - k);
        }
        // Tick 5700: timed sudden death expires -> 0-0 tie!
        in.tick = 5700;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.round_ended_this_tick == 1);
        CHECK(out.match_finished == 1);
        CHECK(out.round_winner == -1);
        CHECK(out.match_winner == -1);
        CHECK(out.match_tied == 1);
        CHECK(out.team_rounds_won[0] == 0 && out.team_rounds_won[1] == 0);
    }
    std::printf("[ok] timed sudden death (300 ticks) & tie detection\\n");

    // 6. Early victory (team: round_limit=5, early_victory_win_count=3).
    {
        auto cfg = from_stock(find_variant("Elimination"), 4);
        cfg.early_victory_win_count = 3;
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        int tick = 0;
        for (int r = 0; r < 3; ++r) {
            auto in = make_input(tick, 4, true);
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            tick += 5;
            in.tick = tick;
            in.players[0].score = 5;
            h3_match_rounds_tick(&st, &cfg, &in, &out);
            CHECK(out.round_winner == 0);
            if (r < 2) {
                CHECK(out.match_finished == 0);
                for (int k = 1; k <= 180; ++k) {
                    tick++;
                    auto inter = make_input(tick, 4, true);
                    h3_match_rounds_tick(&st, &cfg, &inter, &out);
                }
                CHECK(out.start_next_round == 1);
            } else {
                CHECK(out.match_finished == 1);
                CHECK(out.end_condition == 8); // game_engine_end_condition_game_end_rounds_team_early_victory
                CHECK(out.round_index == 2);
                CHECK(out.team_rounds_won[0] == 3);
                CHECK(out.match_winner == 0);
            }
        }
    }
    std::printf("[ok] team early victory (3 of 5 rounds)\\n");

    // 7. Limited lives & shared team lives (lives_per_round=1, team_lives_per_round=1).
    {
        auto cfg = from_stock(find_variant("Team Slayer"), 2);
        cfg.lives_per_round = 1;
        cfg.team_lives_per_round = 1;
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        RoundOutput out{};
        auto in = make_input(0, 2, true);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.player_lives[0] == 1 && out.player_lives[1] == 1);
        CHECK(out.team_lives[0] == 1 && out.team_lives[1] == 1);
        // Player 1 dies once: consumes shared team life, NOT eliminated!
        in.tick = 10;
        in.players[1].alive = 0;
        in.players[1].died = 1;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.player_lives[1] == 1);
        CHECK(out.team_lives[1] == 0);
        CHECK(out.player_eliminated[1] == 0);
        CHECK(out.match_finished == 0);
        // Player 1 respawns then dies again: lives -> 0, eliminated -> Team 0 wins!
        in.tick = 20;
        in.players[1].alive = 0;
        in.players[1].died = 1;
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.player_lives[1] == 0);
        CHECK(out.player_eliminated[1] == 1);
        CHECK(out.round_ended_this_tick == 1);
        CHECK(out.match_finished == 1);
        CHECK(out.round_winner == 0);
        CHECK(out.match_winner == 0);
    }
    std::printf("[ok] limited lives & shared team lives\\n");

    // 8. match_io::Frame bridge + custom_team_score + engine round_over/winning_team override.
    {
        auto cfg = from_stock(find_variant("Territories"), 4);
        MatchRoundsState st{};
        h3_match_rounds_init(&st, &cfg);
        match_io::Frame f{};
        f.engine = cfg.engine_type;
        f.round = 0;
        f.player_count = 4;
        f.teams = 1;
        f.winning_team = -1;
        for (int i = 0; i < 4; ++i) {
            f.players[i].team = i % 2;
            f.players[i].alive = 1;
            f.players[i].killed_by = -2;
        }
        RoundInput in{};
        RoundOutput out{};
        h3_match_rounds_from_frame(&f, 0, &in);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.phase == 1);
        // Territories updates custom team score & triggers round_over with winning_team = 1.
        f.custom_team_score = 1;
        f.team_score[0] = 2;
        f.team_score[1] = 5;
        f.round_over = 1;
        f.winning_team = 1;
        h3_match_rounds_from_frame(&f, 60, &in);
        h3_match_rounds_tick(&st, &cfg, &in, &out);
        CHECK(out.team_score[0] == 2 && out.team_score[1] == 5);
        CHECK(out.round_ended_this_tick == 1);
        CHECK(out.round_winner == 1);
        CHECK(out.team_rounds_won[1] == 1);
    }
    std::printf("[ok] match_io::Frame bridge, custom_team_score & engine round_over override\\n");

    std::printf("ALL C++ MATCH_ROUNDS TESTS PASSED!\\n");
    return 0;
}
`,
  "utf8"
);

const cppExe = path.join(SCRATCH, "test_match_rounds.exe");
run(CLANG, [
  "-O2",
  "-std=c++17",
  `-I${SCRATCH}`,
  cppTestPath,
  standaloneObjs["x86_64-pc-windows-msvc"],
  "-o",
  cppExe,
]);
run(cppExe, []);

// 4. Archive standalone object and compile + run a standalone Rust test directly
//    against crates/h3-sim/src/match_rounds.rs without touching existing crate files.
const staticLib = path.join(SCRATCH, "match_rounds_port.lib");
run(LLVM_AR, ["rcs", staticLib, standaloneObjs["x86_64-pc-windows-msvc"]]);

const rustHarness = path.join(SCRATCH, "test_match_rounds_rs.rs");
const matchRoundsRs = path.join(ROOT, "crates", "h3-sim", "src", "match_rounds.rs").replace(/\\/g, "/");
fs.writeFileSync(
  rustHarness,
  `#![allow(dead_code)]
mod clock {
    pub const TICK_HZ: u32 = 30;
}
mod swat {
    #[derive(Clone, Default)]
    pub struct SwatMiscOptions {
        pub teams_enabled: bool,
        pub round_reset_players: bool,
        pub round_reset_map: bool,
        pub round_time_limit_minutes: u8,
        pub round_time_limit_seconds: u32,
        pub round_limit: u8,
        pub early_victory_win_count: u8,
        pub team_scoring_method: u8,
    }
    #[derive(Clone, Default)]
    pub struct SwatRespawnOptions {
        pub lives_per_round: u8,
        pub team_lives_per_round: u8,
    }
    #[derive(Clone, Default)]
    pub struct SwatSlayerOptions {
        pub score_to_win: i16,
    }
    #[derive(Clone, Default)]
    pub struct SwatVariant {
        pub engine_type: u8,
        pub misc: SwatMiscOptions,
        pub respawn: SwatRespawnOptions,
        pub slayer: SwatSlayerOptions,
    }
    impl SwatVariant {
        pub fn score_to_win(&self) -> i32 {
            i32::from(self.slayer.score_to_win)
        }
    }
}

#[path = "${matchRoundsRs}"]
mod match_rounds;

use match_rounds::{EngineOverride, PlayerSnapshot, RoundPhase, Rounds};
use swat::{SwatMiscOptions, SwatRespawnOptions, SwatSlayerOptions, SwatVariant};

fn main() {
    let variant = SwatVariant {
        engine_type: 1, // One Flag CTF
        misc: SwatMiscOptions {
            teams_enabled: true,
            round_reset_players: true,
            round_reset_map: true,
            round_time_limit_minutes: 4,
            round_time_limit_seconds: 240,
            round_limit: 2,
            early_victory_win_count: 0,
            team_scoring_method: 0,
        },
        respawn: SwatRespawnOptions::default(),
        slayer: SwatSlayerOptions { score_to_win: 1 },
    };
    let mut rounds = Rounds::new(&variant, -1, false, 4);
    let mut players = [
        PlayerSnapshot::active(0, true, false, 0),
        PlayerSnapshot::active(1, true, false, 0),
        PlayerSnapshot::active(0, true, false, 0),
        PlayerSnapshot::active(1, true, false, 0),
    ];
    let o0 = rounds.tick(0, 0, &players, EngineOverride::default());
    assert_eq!(o0.phase(), RoundPhase::InRound);
    assert!(o0.start_next_round());
    assert_eq!(o0.defending_team(), Some(0));
    assert_eq!(o0.remaining_ticks(), Some(4 * 60 * 30));

    // Team 0 scores 1 -> wins round 0
    players[0].score = 1;
    let o1 = rounds.tick(0, 10, &players, EngineOverride::default());
    assert!(o1.round_ended_this_tick());
    assert_eq!(o1.phase(), RoundPhase::RoundOver);
    assert!(o1.locked());
    assert_eq!(o1.round_winner(), Some(0));
    assert!(!o1.match_finished());

    // Advance 180 ticks of intermission + reset
    let mut last = o1;
    players[0].score = 0;
    for k in 1..=180 {
        last = rounds.tick(-1, 10 + k, &players, EngineOverride::default());
    }
    assert_eq!(last.phase(), RoundPhase::InRound);
    assert!(last.start_next_round());
    assert_eq!(last.round_index, 1);
    assert_eq!(last.defending_team(), Some(1));
    assert_eq!(last.team_for_designator(0), Some(1));
    assert_eq!(last.team_for_designator(1), Some(0));

    // Team 0 scores 1 again -> wins round 1 and match 2-0!
    players[0].score = 1;
    let fin = rounds.tick(1, 200, &players, EngineOverride::default());
    assert!(fin.match_finished());
    assert_eq!(fin.phase(), RoundPhase::MatchOver);
    assert_eq!(fin.match_winner(), Some(0));
    assert!(!fin.match_tied());
    assert_eq!(fin.team_rounds_won[0], 2);
    assert_eq!(fin.team_total_score[0], 2);
    assert_eq!(fin.team_place(0), Some(0));
    assert_eq!(fin.team_place(1), Some(1));
    println!("[ok] Rust binding Rounds::new / tick / accessors passed!");
}
`,
  "utf8"
);

const rustExe = path.join(SCRATCH, "test_match_rounds_rs.exe");
run("rustc", [
  "--edition=2021",
  "-O",
  rustHarness,
  `-Lnative=${SCRATCH}`,
  "-lstatic=match_rounds_port",
  "-o",
  rustExe,
]);
run(rustExe, []);
console.log("ALL VERIFICATION CHECKS PASSED!");
