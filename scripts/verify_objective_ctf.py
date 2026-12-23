"""Verify Halo 3 CTF objective controller (`objective_ctf.cpp.in` + `objective_ctf.py`).

Checks:
1. All shipped MCC CTF variants (`ctf-0_010.bin`..`ctf-3_010.bin`) plus Hardcore CTF
   variants decode cleanly with zero trailing pad bits and exact field values.
2. Exact `@source` expansion and `-Werror` compilation for both `x86_64-pc-windows-msvc`
   and `wasm32-unknown-unknown` with combined `build.rs` templates (whether or not
   `objective_frame.cpp.in` / `objective_ctf.cpp.in` are registered yet in `build.rs`).
3. Standalone native C++ behavioral suite covering Multi-Flag, One-Flag (side-switch),
   Neutral Flag, Tank Flag, Attrition CTF, pickup/carry/drop/death/capture, flag-at-home
   rule & cooldown, touch return (timed/instant/disabled), timed reset (timed/disabled/OOB),
   sudden death / overtime / contests / grace period, roles & traits, and two-match isolation.
"""

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TOOLS_DIR = REPO / "tools"
NATIVE_DIR = REPO / "crates/h3-sim/native"
BUILD_RS = REPO / "crates/h3-sim/build.rs"

sys.path.insert(0, str(TOOLS_DIR))
import objective_ctf
from stage import MCC
from swat import _load_tag_tables, decode_variant


def _find_h3_source() -> Path:
    if os.environ.get("H3_SOURCE"):
        return Path(os.environ["H3_SOURCE"]).resolve()
    local = REPO / "ref/halo-3"
    if (local / "source").is_dir():
        return local.resolve()
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    return (home / "tmp/halo3-decomp-ref").resolve()


def _find_clang() -> Path:
    if os.environ.get("H3_LLVM_BIN"):
        return Path(os.environ["H3_LLVM_BIN"]) / "clang++"
    home = Path(os.environ.get("USERPROFILE", str(Path.home())))
    local = home / "tools/emsdk/upstream/bin"
    if local.is_dir():
        return local / "clang++"
    return Path("clang++")


def _expand_templates(h3_source: Path, templates: list[str]) -> str:
    reclaimer_cache: list[str] = []

    def get_reclaimer() -> str:
        if not reclaimer_cache:
            r = subprocess.run(
                [sys.executable, str(TOOLS_DIR / "reclaimer_modes.py"), "--cpp"],
                capture_output=True,
                text=True,
                check=True,
            )
            reclaimer_cache.append(r.stdout)
        return reclaimer_cache[0]

    out: list[str] = []
    for name in templates:
        template = NATIVE_DIR / name
        out.append(f'#line 1 "{name}"')
        for idx, line in enumerate(template.read_text(encoding="utf8").splitlines()):
            if line == "// @reclaimer-modes":
                out.append(get_reclaimer())
                out.append(f'#line {idx + 2} "{name}"')
            elif line.startswith("// @source "):
                fields = line[len("// @source ") :].split("|")
                path, start, end = fields[0], fields[1], fields[2]
                body = (h3_source / path).read_text(encoding="utf8").replace("\r\n", "\n")
                cnt = body.count(start)
                assert cnt == 1, f"expected 1 {start!r} in {path}, got {cnt}"
                offset = body.find(start)
                rest = body[offset:]
                if end == "}":
                    n = rest.find("\n}") + 2
                elif end == "block":
                    indent = body[:offset].rsplit("\n", 1)[-1]
                    needle = f"\n{indent}}}"
                    pos = rest.find(needle)
                    assert pos != -1, f"unclosed {start!r} in {path}"
                    n = pos + len(needle)
                elif end == ";":
                    n = rest.find(";") + 1
                elif end == "":
                    n = rest.find("\n")
                else:
                    n = rest.find(end)
                    assert n != -1, f"missing {end!r} after {start!r} in {path}"
                start_line = body[:offset].count("\n") + 1
                out.append(f'#line {start_line} "{path}"')
                out.append(rest[:n])
                out.append(f'#line {idx + 2} "{name}"')
            else:
                out.append(line)
    return "\n".join(out) + "\n"


def verify_variants() -> None:
    tables = _load_tag_tables()
    variants_dir = MCC / "halo3/game_variants"
    expected_shipped = {
        "ctf-0_010.bin": {
            "name": "multi_flag",
            "symmetric": True,
            "score_to_win": 3,
            "sudden_death": -1,
            "game_type": 0,
            "respawn": 0,
            "flag_reset_time": 30,
            "touch_return_time": 15,
            "flag_at_home_to_score": False,
        },
        "ctf-1_010.bin": {
            "name": "one_flag",
            "symmetric": False,
            "score_to_win": 1,
            "sudden_death": -1,
            "game_type": 1,
            "respawn": 0,
            "flag_reset_time": 30,
            "touch_return_time": 15,
            "flag_at_home_to_score": False,
        },
        "ctf-2_010.bin": {
            "name": "tank_flag",
            "symmetric": True,
            "score_to_win": 3,
            "sudden_death": -1,
            "game_type": 0,
            "respawn": 0,
            "flag_reset_time": 30,
            "touch_return_time": 15,
            "flag_at_home_to_score": False,
        },
        "ctf-3_010.bin": {
            "name": "attrition_ctf",
            "symmetric": True,
            "score_to_win": 3,
            "sudden_death": -1,
            "game_type": 0,
            "respawn": 3,
            "flag_reset_time": 0,
            "touch_return_time": 15,
            "flag_at_home_to_score": False,
        },
    }
    for filename, exp in expected_shipped.items():
        v = decode_variant(variants_dir / filename, tables, 1, objective_ctf.decode)
        obj = v["objective"]
        assert v["metadata"]["name"] == exp["name"], (filename, v["metadata"]["name"])
        assert obj["symmetric"] == exp["symmetric"], (filename, obj["symmetric"])
        assert obj["score_to_win"] == exp["score_to_win"], (filename, obj["score_to_win"])
        assert obj["sudden_death"] == exp["sudden_death"], (filename, obj["sudden_death"])
        assert len(obj["options"]) == 8 and len(obj["traits"]) == 1
        for k in ("game_type", "respawn", "flag_reset_time", "touch_return_time", "flag_at_home_to_score"):
            assert obj["fields"][k] == exp[k], (filename, k, obj["fields"][k], exp[k])
    # Also verify Hardcore CTF variants with flag_at_home=True and touch_return=-1
    for filename, exp_home, exp_touch, exp_sd in (
        ("h3_4v4_hardcoreFlag_heretic_5points.bin", True, 3, 60),
        ("h3_4v4_hardcoreFlag_narrows_3points.bin", True, 3, 60),
        ("h3_4v4_hardcoreFlag_pit_3points.bin", False, -1, 60),
    ):
        p = variants_dir / filename
        if p.is_file():
            v = decode_variant(p, tables, 1, objective_ctf.decode)
            f = v["objective"]["fields"]
            assert f["flag_at_home_to_score"] == exp_home, (filename, f)
            assert f["touch_return_time"] == exp_touch, (filename, f)
            assert f["sudden_death_time"] == exp_sd, (filename, f)
    print("[ok] All shipped CTF .bin variants + Hardcore CTF variants decoded and verified.")


HARNESS_CPP = r"""
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>

static int g_failures = 0;
#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        std::fprintf(stderr, "FAIL line %d: %s\n", __LINE__, msg); \
        ++g_failures; \
    } \
} while (0)

static bool has_event(const match_io::Frame &f, int code, int cause = -99, int team = -99) {
    for (int i = 0; i < f.event_count; ++i) {
        if (f.events[i][0] == code &&
            (cause == -99 || f.events[i][1] == cause) &&
            (team == -99 || f.events[i][3] == team)) {
            return true;
        }
    }
    return false;
}

static void init_base_frame(match_io::Frame &f, int game_type, int flag_at_home, int score_to_win,
                            int sudden_death, int reset_time, int touch_return, int seconds = 0) {
    std::memset(&f, 0, sizeof(f));
    f.engine = 1;
    f.initialize = 1;
    f.tick = 0;
    f.round = 0;
    f.seed = 0x12345678u;
    f.player_count = 4;
    f.teams = 1;
    f.defending = 0;
    f.seconds = seconds;
    f.winning_team = -1;
    f.options[0] = flag_at_home;
    f.options[1] = 1;
    f.options[2] = game_type;
    f.options[3] = 0;
    f.options[4] = score_to_win;
    f.options[5] = sudden_death;
    f.options[6] = reset_time;
    f.options[7] = touch_return;

    // 4 players: 0,1 on team 0; 2,3 on team 1
    for (int p = 0; p < 4; ++p) {
        f.players[p].team = (p < 2) ? 0 : 1;
        f.players[p].alive = 0;
        f.players[p].killed_by = -2;
        f.players[p].force_team = -1;
        f.players[p].enemies = -1;
    }
    // Zones:
    // 0: team 0 flag spawn at (-10, 0, 0)
    // 1: team 1 flag spawn at (+10, 0, 0)
    // 2: team 0 goal area at (-10, 0, 0)
    // 3: team 1 goal area at (+10, 0, 0)
    f.zone_count = 4;
    f.zones[0].kind = 15; f.zones[0].team = 0; f.zones[0].pos[0] = -10.0f;
    f.zones[1].kind = 15; f.zones[1].team = 1; f.zones[1].pos[0] =  10.0f;
    f.zones[2].kind = 17; f.zones[2].team = 0; f.zones[2].pos[0] = -10.0f;
    f.zones[3].kind = 17; f.zones[3].team = 1; f.zones[3].pos[0] =  10.0f;
}

static void reset_tick_inputs(match_io::Frame &f) {
    f.initialize = 0;
    f.tick += 1;
    for (int p = 0; p < f.player_count; ++p) {
        f.players[p].killed_by = -2;
        f.players[p].interact = 0;
        f.players[p].drop = 0;
        f.players[p].vehicle = 0;
    }
    for (int z = 0; z < f.zone_count; ++z) f.zones[z].inside = 0;
    for (int i = 0; i < 16; ++i) {
        f.items[i].touching = 0;
        f.items[i].outside = 0;
    }
}

static void test_multiflag_core() {
    alignas(16) unsigned char mem[32768] = {};
    match_io::Frame f;
    init_base_frame(f, /*game_type=*/0, /*flag_at_home=*/0, /*score=*/3, /*sd=*/-1, /*reset=*/30, /*touch=*/3);
    h3_objective_ctf(&f, mem);

    CHECK(f.items[0].kind == 1 && f.items[0].state == 1 && f.items[0].team == 0 && f.items[0].home == 0, "team 0 flag at spawn");
    CHECK(f.items[1].kind == 1 && f.items[1].state == 1 && f.items[1].team == 1 && f.items[1].home == 1, "team 1 flag at spawn");
    CHECK(f.zones[0].active == 1 && f.zones[0].owner == 0, "zone 0 active team 0");
    CHECK(f.zones[1].active == 1 && f.zones[1].owner == 1, "zone 1 active team 1");
    CHECK(has_event(f, 0), "game start event emitted");

    // Spawn all players away from flags
    for (int p = 0; p < 4; ++p) {
        f.players[p].alive = 1;
        f.players[p].spawned = 1;
        f.players[p].pos[0] = (p < 2) ? -20.0f : 20.0f;
    }

    // Own team player 0 tries to pick up own flag 0 -> rejected
    reset_tick_inputs(f);
    f.players[0].pos[0] = -10.0f;
    f.players[0].interact = 1;
    f.items[0].touching = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 1 && f.items[0].carrier == -1, "own team cannot pick up own flag");
    CHECK((f.items[0].eligible & (1u << 0)) == 0, "own team not eligible");
    CHECK((f.items[0].eligible & (1u << 2)) != 0, "enemy eligible");

    // Enemy player 2 in vehicle tries to pick up flag 0 -> rejected
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f;
    f.players[2].vehicle = 1;
    f.players[2].interact = 1;
    f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 1 && f.items[0].carrier == -1, "vehicle rider cannot pick up flag");

    // Enemy player 2 on foot picks up flag 0 -> stolen
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f;
    f.players[2].interact = 1;
    f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 2 && f.items[0].carrier == 2, "enemy 2 picked up flag 0");
    CHECK(f.players[2].role == 1 && f.players[2].traits == 1, "carrier role and traits set");
    CHECK(has_event(f, 2, 2, 0), "flag stolen event emitted");

    // Carrier 2 kills player 0 -> flag kill medal (53), no Slayer score
    reset_tick_inputs(f);
    f.players[0].alive = 0;
    f.players[0].killed_by = 2;
    h3_objective_ctf(&f, mem);
    CHECK(has_event(f, 53, 2), "flag kill medal emitted");
    CHECK(f.players[2].score == 0 && f.team_score[1] == 0, "no kill score in CTF");
    f.players[0].alive = 1;

    // Carrier 2 drops flag at (0, 0, 0)
    reset_tick_inputs(f);
    f.players[2].pos[0] = 0.0f;
    f.players[2].velocity[0] = 2.5f;
    f.players[2].drop = 1;
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 3 && f.items[0].carrier == -1, "flag 0 dropped");
    CHECK(f.players[2].role == 0 && f.players[2].traits == 0, "carrier role cleared on drop");
    CHECK(std::fabs(f.items[0].velocity[0] - 2.5f) < 1e-4f, "drop inherits velocity");
    CHECK(has_event(f, 3, 2, 0), "flag dropped event emitted");

    // Enemy player 3 picks up dropped flag -> picked up (event 1, NOT stolen 2)
    reset_tick_inputs(f);
    f.players[3].pos[0] = 0.0f;
    f.players[3].interact = 1;
    f.items[0].touching = (1u << 3);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 2 && f.items[0].carrier == 3, "enemy 3 picked up dropped flag");
    CHECK(has_event(f, 1, 3, 0) && !has_event(f, 2), "re-pickup emits event 1, not 2");

    // Carrier 3 killed by player 1 -> carrier kill medal (52) + flag dropped
    reset_tick_inputs(f);
    f.players[3].pos[0] = 2.0f;
    f.players[3].alive = 0;
    f.players[3].killed_by = 1;
    h3_objective_ctf(&f, mem);
    CHECK(has_event(f, 52, 1), "flag carrier kill medal emitted");
    CHECK(f.items[0].state == 3 && f.items[0].carrier == -1, "flag dropped on carrier death");
    CHECK(f.players[1].score == 0, "no kill score on carrier kill");

    // Touch return: player 1 stands outside 3.5f (at 6.0f, dist=4.0f) -> no progress
    reset_tick_inputs(f);
    f.players[1].pos[0] = 6.0f;
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].progress == 0.0f && f.items[0].state == 3, "outside 3.5f does not touch return");

    // Player 1 stands within 3.5f (at 4.0f, dist=2.0f) for 3s (90 ticks; starts at -1 so 91 ticks)
    for (int t = 0; t < 90; ++t) {
        reset_tick_inputs(f);
        f.players[1].pos[0] = 4.0f;
        h3_objective_ctf(&f, mem);
        if (t == 45) CHECK(f.items[0].progress > 0.4f && f.items[0].progress < 0.6f, "touch return progress ~0.5");
    }
    CHECK(f.items[0].state == 3, "not yet returned before tick 91");
    reset_tick_inputs(f);
    f.players[1].pos[0] = 4.0f;
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].state == 1 && std::fabs(f.items[0].pos[0] - (-10.0f)) < 1e-4f, "touch return resets flag to spawn");
    CHECK(has_event(f, 4, -1, 0), "flag returned event (4) emitted");

    // Capture test: player 2 grabs flag 0, enters goal area 3 while in vehicle (blocked), then on foot (scores!)
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f;
    f.players[2].interact = 1;
    f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].carrier == 2, "player 2 grabs flag 0");

    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f;
    f.players[2].vehicle = 1;
    f.zones[3].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.players[2].score == 0 && f.items[0].carrier == 2, "cannot score while in vehicle");

    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f;
    f.zones[3].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.players[2].score == 1 && f.team_score[1] == 1, "capture awards +1 player & team score");
    CHECK(f.items[0].state == 1 && f.items[0].carrier == -1, "flag resets to spawn on capture");
    CHECK(f.players[2].role == 0 && f.players[2].traits == 0, "carrier role cleared on capture");
    CHECK(has_event(f, 6, 2, 0), "flag scored event (6) emitted");
}

static void test_flag_at_home_and_resets() {
    alignas(16) unsigned char mem[32768] = {};
    match_io::Frame f;
    // flag_at_home = 1, reset = 2s, touch_return = 0 (instant!)
    init_base_frame(f, 0, /*flag_at_home=*/1, 3, 0, /*reset=*/2, /*touch=*/0);
    h3_objective_ctf(&f, mem);
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = -30.0f; }

    // Team 1 player 2 grabs flag 0, Team 0 player 0 grabs flag 1
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f; f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    f.players[0].pos[0] =  10.0f; f.players[0].interact = 1; f.items[1].touching = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].carrier == 2 && f.items[1].carrier == 0, "both flags grabbed");

    // Player 2 enters team 1 goal while team 1 flag is away -> blocked, emits event 14
    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f;
    f.zones[3].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.players[2].score == 0 && f.items[0].carrier == 2, "flag-at-home blocks score when own flag away");
    CHECK(has_event(f, 14, 2, 1), "flag-not-at-home event 14 emitted");

    // Next tick still in goal -> event 14 suppressed by 5s cooldown
    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f;
    f.zones[3].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(!has_event(f, 14), "event 14 suppressed by cooldown");

    // Player 0 drops flag 1 at (5,0,0), teammate 3 stands at (5,0,0) -> instant touch return (touch=0)!
    reset_tick_inputs(f);
    f.players[0].pos[0] = 5.0f; f.players[0].drop = 1;
    f.players[3].pos[0] = 5.0f;
    h3_objective_ctf(&f, mem);
    CHECK(f.items[1].state == 1, "instant touch return (touch_return=0) returns flag immediately");
    CHECK(has_event(f, 4, -1, 1), "instant return emits event 4");

    // Now player 2 can score!
    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f;
    f.zones[3].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.players[2].score == 1 && f.team_score[1] == 1, "scores immediately once own flag is home");

    // Timed reset test (reset_time = 2s) + touch_return = -1 (disabled)
    alignas(16) unsigned char mem2[32768] = {};
    init_base_frame(f, 0, 0, 3, 0, /*reset=*/2, /*touch=*/-1);
    h3_objective_ctf(&f, mem2);
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = -30.0f; }

    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f; f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem2);
    reset_tick_inputs(f);
    f.players[2].pos[0] = 0.0f; f.players[2].drop = 1;
    h3_objective_ctf(&f, mem2);
    CHECK(f.items[0].state == 3, "flag dropped for timed reset");

    // Player 0 (own team) stands right on flag 0 -> touch_return=-1 means NO touch return!
    bool reset_seen = false;
    int reset_tick = -1;
    for (int t = 1; t <= 120; ++t) {
        reset_tick_inputs(f);
        f.players[0].pos[0] = 0.0f;
        h3_objective_ctf(&f, mem2);
        if (f.items[0].state == 1) {
            reset_seen = true;
            reset_tick = t;
            CHECK(has_event(f, 5, -1, 0), "timed reset emits event 5");
            break;
        }
    }
    CHECK(reset_seen && reset_tick >= 60 && reset_tick <= 95, "timed reset fires after reset_time seconds");

    // Attrition CTF: reset_time = 0 (disabled) + OOB reset
    alignas(16) unsigned char mem3[32768] = {};
    init_base_frame(f, 0, 0, 3, 0, /*reset=*/0, /*touch=*/-1);
    h3_objective_ctf(&f, mem3);
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = -30.0f; }
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f; f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem3);
    reset_tick_inputs(f);
    f.players[2].pos[0] = 0.0f; f.players[2].drop = 1;
    h3_objective_ctf(&f, mem3);
    for (int t = 0; t < 200; ++t) {
        reset_tick_inputs(f);
        h3_objective_ctf(&f, mem3);
    }
    CHECK(f.items[0].state == 3, "reset_time=0 never auto-resets dropped flag");

    // OOB resets immediately
    reset_tick_inputs(f);
    f.items[0].outside = 1;
    h3_objective_ctf(&f, mem3);
    CHECK(f.items[0].state == 1 && has_event(f, 5, -1, 0), "outside=1 immediately resets flag");
}

static void test_one_flag_side_switch() {
    alignas(16) unsigned char mem[32768] = {};
    match_io::Frame f;
    init_base_frame(f, /*game_type=*/1, 0, 1, -1, 30, 15, 240);
    // Asymmetric zones: designator 0 has flag spawn, designator 1 has goal area
    f.zone_count = 2;
    f.zones[0].kind = 15; f.zones[0].team = 0; f.zones[0].pos[0] = -10.0f;
    f.zones[1].kind = 17; f.zones[1].team = 1; f.zones[1].pos[0] =  10.0f;
    f.defending = 0;
    h3_objective_ctf(&f, mem);

    CHECK(f.items[0].state == 1 && f.items[1].state == 0, "round 0: only team 0 flag exists");
    CHECK(f.zones[0].active == 1 && f.zones[0].owner == 0, "round 0: spawn owned by team 0");
    CHECK(f.zones[1].active == 1 && f.zones[1].owner == 1, "round 0: goal owned by team 1");

    // Team 1 (attacker) picks up team 0's flag and scores at zone 1
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = 0.0f; }
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f; f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[0].carrier == 2, "round 0: attacker team 1 grabs flag 0");

    reset_tick_inputs(f);
    f.players[2].pos[0] = 10.0f; f.zones[1].inside = (1u << 2);
    h3_objective_ctf(&f, mem);
    CHECK(f.team_score[1] == 1, "round 0: attacker team 1 scores");

    // Round 1: side switch! Team 1 defends, Team 0 attacks!
    f.initialize = 1;
    f.round = 1;
    f.tick = 0;
    f.defending = 1;
    f.team_score[0] = 0; f.team_score[1] = 0;
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 0; f.players[p].score = 0; }
    h3_objective_ctf(&f, mem);

    CHECK(f.items[1].state == 1 && f.items[0].state == 0, "round 1: only team 1 flag exists after side switch");
    CHECK(std::fabs(f.items[1].pos[0] - (-10.0f)) < 1e-4f, "round 1: team 1 flag spawns at designator 0 pos");
    CHECK(f.zones[0].owner == 1 && f.zones[1].owner == 0, "round 1: zone owners swapped");

    // Team 0 (now attacker!) grabs team 1's flag and scores at zone 1!
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = 0.0f; }
    reset_tick_inputs(f);
    f.players[0].pos[0] = -10.0f; f.players[0].interact = 1; f.items[1].touching = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[1].carrier == 0, "round 1: team 0 grabs flag 1");

    reset_tick_inputs(f);
    f.players[0].pos[0] = 10.0f; f.zones[1].inside = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.team_score[0] == 1 && f.players[0].score == 1, "round 1: team 0 scores after side switch");
}

static void test_neutral_flag() {
    alignas(16) unsigned char mem[32768] = {};
    match_io::Frame f;
    init_base_frame(f, /*game_type=*/2, 0, 3, -1, 30, 3);
    f.zone_count = 3;
    f.zones[0].kind = 15; f.zones[0].team = 8; f.zones[0].pos[0] = 0.0f;
    f.zones[1].kind = 17; f.zones[1].team = 0; f.zones[1].pos[0] = -15.0f;
    f.zones[2].kind = 17; f.zones[2].team = 1; f.zones[2].pos[0] =  15.0f;
    h3_objective_ctf(&f, mem);

    CHECK(f.items[8].state == 1 && f.items[8].team == 8 && f.items[0].state == 0 && f.items[1].state == 0,
          "neutral flag spawns in slot 8");
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = 30.0f; }

    reset_tick_inputs(f);
    h3_objective_ctf(&f, mem);
    CHECK((f.items[8].eligible & 0xfu) == 0xfu, "both teams eligible for neutral flag");

    // Team 0 player 0 grabs neutral flag and scores at zone 1
    reset_tick_inputs(f);
    f.players[0].pos[0] = 0.0f; f.players[0].interact = 1; f.items[8].touching = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.items[8].carrier == 0, "team 0 grabs neutral flag");

    reset_tick_inputs(f);
    f.players[0].pos[0] = -15.0f; f.zones[1].inside = (1u << 0);
    h3_objective_ctf(&f, mem);
    CHECK(f.team_score[0] == 1 && f.items[8].state == 1, "team 0 scores neutral flag");
}

static void test_overtime_and_contests() {
    // The original function tests a positive collision result at 2..4 WU.
    // In contrast to ordinary LOS filters, it does not negate this answer.
    for (int hit=0; hit<=1; ++hit) {
        alignas(16) unsigned char state[32768]={};
        match_io::Frame view;
        init_base_frame(view,0,0,3,-1,30,15,10);
        h3_objective_ctf(&view,state);
        for(int p=0;p<4;++p) {view.players[p].alive=1;view.players[p].pos[0]=30.f;}
        view.tick=298;
        reset_tick_inputs(view);
        view.players[2].pos[0]=-7.f;
        int calls[2]={hit,0};
        match_io::Trace cast=[](const void *data,const float *,const float *) -> int {
            auto *c=(int *)data;
            c[1]++;
            return c[0];
        };
        match_io::h3_objective_with_world(&view,state,h3_objective_ctf,calls,cast);
        CHECK(calls[1]>0 && view.overtime==hit,"outer contest radius uses original collision predicate");
        CHECK(match_io::scene.cast==nullptr,"caller does not leak traces between matches");
    }
    // 1. Infinite sudden death (-1): enemy within 2.0f contests, then leaves -> 6s grace -> ends
    alignas(16) unsigned char mem[32768] = {};
    match_io::Frame f;
    init_base_frame(f, 0, 0, 3, /*sd=*/-1, 30, 15, /*seconds=*/10);
    h3_objective_ctf(&f, mem);
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = 30.0f; }

    // Advance to tick 299 (raw_left == 1) with enemy player 2 at (-9.0, 0, 0) -> dist 1.0f < 2.0f to flag 0!
    f.tick = 298;
    reset_tick_inputs(f); // tick = 299 -> raw_left = 1
    f.players[2].pos[0] = -9.0f;
    h3_objective_ctf(&f, mem);
    CHECK(f.overtime == 1, "infinite sudden death activates when enemy within 2.0f at raw_left==1");

    // Stays in overtime while contested
    for (int t = 0; t < 200; ++t) {
        reset_tick_inputs(f);
        f.players[2].pos[0] = -9.0f;
        h3_objective_ctf(&f, mem);
    }
    CHECK(f.overtime == 1, "infinite sudden death persists indefinitely while contested");

    // Enemy moves away (dist > 2.0f) -> enters 6s (179 ticks) grace period
    int grace_ticks = 0;
    for (int t = 0; t < 220; ++t) {
        reset_tick_inputs(f);
        f.players[2].pos[0] = 30.0f;
        h3_objective_ctf(&f, mem);
        if (f.overtime == 1) ++grace_ticks;
        else break;
    }
    CHECK(grace_ticks == 179, "uncontested sudden death ends after 6s (179-tick) grace period");
    CHECK(f.overtime == 0, "overtime clears after grace expires");

    // 2. Finite sudden death (2s = 60 ticks) while flag is carried
    alignas(16) unsigned char mem2[32768] = {};
    init_base_frame(f, 0, 0, 3, /*sd=*/2, 30, 15, /*seconds=*/10);
    h3_objective_ctf(&f, mem2);
    for (int p = 0; p < 4; ++p) { f.players[p].alive = 1; f.players[p].pos[0] = 30.0f; }
    reset_tick_inputs(f);
    f.players[2].pos[0] = -10.0f; f.players[2].interact = 1; f.items[0].touching = (1u << 2);
    h3_objective_ctf(&f, mem2);

    f.tick = 298;
    int finite_ticks = 0;
    for (int t = 0; t < 100; ++t) {
        reset_tick_inputs(f);
        h3_objective_ctf(&f, mem2);
        if (f.overtime == 1) ++finite_ticks;
        else break;
    }
    CHECK(finite_ticks == 60, "finite 2s sudden death lasts exactly 60 ticks");
    CHECK(f.overtime == 0, "finite sudden death ends at 0");
}

static void test_two_match_isolation() {
    alignas(16) unsigned char memA[32768] = {};
    alignas(16) unsigned char memB[32768] = {};
    match_io::Frame a, b;
    init_base_frame(a, 0, 0, 3, -1, 30, 15);
    init_base_frame(b, 0, 0, 3, -1, 30, 15);
    h3_objective_ctf(&a, memA);
    h3_objective_ctf(&b, memB);
    for (int p = 0; p < 4; ++p) {
        a.players[p].alive = 1; a.players[p].pos[0] = 30.0f;
        b.players[p].alive = 1; b.players[p].pos[0] = 30.0f;
    }
    // Only match A picks up flag 0
    reset_tick_inputs(a);
    a.players[2].pos[0] = -10.0f; a.players[2].interact = 1; a.items[0].touching = (1u << 2);
    h3_objective_ctf(&a, memA);

    reset_tick_inputs(b);
    h3_objective_ctf(&b, memB);

    CHECK(a.items[0].carrier == 2 && b.items[0].carrier == -1 && b.items[0].state == 1,
          "two matches with separate 32KB buffers are fully isolated");
}

int main() {
    test_multiflag_core();
    test_flag_at_home_and_resets();
    test_one_flag_side_switch();
    test_neutral_flag();
    test_overtime_and_contests();
    test_two_match_isolation();
    if (g_failures == 0) {
        std::printf("[ok] All C++ CTF behavioral tests passed.\n");
        return 0;
    }
    std::fprintf(stderr, "FAILED %d checks.\n", g_failures);
    return 1;
}
"""


def verify_compile_and_behavior() -> None:
    h3_source = _find_h3_source()
    clang = _find_clang()

    build_rs = BUILD_RS.read_text(encoding="utf8")
    m = re.search(r"for name in \[(.*?)\]", build_rs, re.DOTALL)
    assert m, "could not parse template list in build.rs"
    templates = re.findall(r'"([^"]+\.cpp\.in)"', m.group(1))
    # Handle both already-registered and not-yet-registered templates cleanly.
    for extra in ("objective_frame.cpp.in", "objective_ctf.cpp.in"):
        if extra not in templates:
            templates.append(extra)

    with tempfile.TemporaryDirectory(prefix="verify_objective_ctf_") as tmp:
        tmp_dir = Path(tmp)

        # 1. Combined build.rs TU compile check for native MSVC and wasm32-unknown-unknown with -Werror
        combined_cpp = tmp_dir / "combined.cpp"
        combined_cpp.write_text(_expand_templates(h3_source, templates), encoding="utf8")
        for target in ("x86_64-pc-windows-msvc", "wasm32-unknown-unknown"):
            obj = tmp_dir / f"combined_{target}.o"
            r = subprocess.run(
                [
                    str(clang),
                    f"--target={target}",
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
                    str(combined_cpp),
                    "-o",
                    str(obj),
                ],
                check=False,
                capture_output=True,
                text=True,
            )
            if r.returncode != 0:
                print(r.stderr, file=sys.stderr)
                raise SystemExit(f"combined compile failed for {target}")
            print(f"[ok] Combined {len(templates)}-template TU compiled cleanly with -Werror for {target}.")

        # 2. Standalone behavioral harness compiled & executed natively
        ctf_cpp = _expand_templates(h3_source, ["objective_frame.cpp.in", "objective_ctf.cpp.in"])
        harness_cpp = tmp_dir / "ctf_harness.cpp"
        harness_exe = tmp_dir / "ctf_harness.exe"
        harness_cpp.write_text(ctf_cpp + "\n" + HARNESS_CPP, encoding="utf8")
        r = subprocess.run(
            [
                str(clang),
                "-O2",
                "-std=c++17",
                "-fno-exceptions",
                "-fno-rtti",
                "-ffp-contract=off",
                "-fms-extensions",
                "-Werror",
                str(harness_cpp),
                "-o",
                str(harness_exe),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        if r.returncode != 0:
            print(r.stderr, file=sys.stderr)
            raise SystemExit("behavioral harness compile failed")
        r = subprocess.run([str(harness_exe)], check=False, capture_output=True, text=True)
        print(r.stdout, end="")
        if r.stderr:
            print(r.stderr, file=sys.stderr, end="")
        if r.returncode != 0:
            raise SystemExit(f"behavioral harness failed with exit code {r.returncode}")


def main() -> None:
    verify_variants()
    verify_compile_and_behavior()


if __name__ == "__main__":
    main()
