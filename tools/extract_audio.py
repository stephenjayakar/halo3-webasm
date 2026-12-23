"""Tag-driven extraction of core Halo 3 SFX, weapon audio, footsteps, grenades, UI, and announcer lines."""

import subprocess
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from bank import samples
from blam import compact
from stage import ASSETS, PC, ROOT, atomic_output
from vorbis import decode
from weapon_audio import pack as pack_weapon_sounds

# Fallback single-sample clips only for legacy alias keys (smg_fire fallback,
# flamethrower_fire fallback, mancannon fallback, equipment fallbacks — the
# full tag-driven groups/tracks live in weapon_audio.py and match_audio).
FALLBACK_SFX = {
    "smg_fire": 5363,
    "flamethrower_fire": 11545,
    "spartan_laser_charge": 9226,
    "spartan_laser_charge_out": 9228,
    "mancannon": 9151,
    "frag_bounce": 4529,
    "plasma_stick": 5133,
    "frag_explosion": 4542,
    "rocket_explosion": 7839,
    "brute_explosion": 4101,
    "flak_explosion": 4489,
    "missile_explosion": 7699,
    "cov_damage_large": 3897,
    "plasma_explosion": 5122,
    "spike_explosion": 4170,
    "firebomb_explosion": 4444,
    "needler_supercombine": 5106,
    "bubbleshield": 4318,
    "regenerator": 4382,
    "powerdrain": 4377,
    "gravlift": 9146,
    "tripmine": 9162,
    "superflare": 4393,
    "instantcover": 4327,
    "jammer": 4343,
    "autoturret": 11540,
}

LINES = [
    "slayer",
    "double_kill",
    "triple_kill",
    "overkill",
    "killtacular",
    "killing_spree",
    "running_riot",
    "rampage",
    "untouchable",
    "invincible",
    "extermination",
    "perfection",
    "gained_the_lead",
    "game_over",
    "five_mins_remaining",
    "one_min_remaining",
    "thirty_seconds_remaining",
    "stuck",
    "assassination",
    "beat_down",
    "bulltrue",
    "sniper_kill",
    "headshot",
    "lost_the_lead",
    "tied_the_leader",
]

OUT = ASSETS / "audio"
WAV = ROOT / "wav"


def encode(job):
    key, src, channels, bitrate = job
    with atomic_output(OUT / (key + ".ogg")) as temp:
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                src,
                "-ac",
                str(channels),
                "-c:a",
                "libopus",
                "-b:a",
                bitrate,
                "-vbr",
                "on",
                "-fflags",
                "+bitexact",
                "-flags:a",
                "+bitexact",
                temp,
            ],
            check=True,
        )


def main():
    OUT.mkdir(exist_ok=True, parents=True)
    WAV.mkdir(exist_ok=True)
    rows = samples("sfx")
    eng_rows = samples("english")
    assert len(rows) == 16421 and rows[3978]["sid"] == "19103_b"
    lines = {
        Path(r["label"]).stem: r["i"]
        for r in rows
        if "\\multiplayer_en\\" in r["label"]
    }

    selected = {}
    groups = {}
    packed = pack_weapon_sounds(rows, eng_rows, selected, groups)
    clip_opts = packed["clip_opts"]

    for key, idx in FALLBACK_SFX.items():
        if key not in selected:
            selected[key] = ("sfx", idx)

    missing = []
    for k in LINES:
        stem = k.replace("seconds", "secs")
        i = lines.get(stem)
        if i is None:
            missing.append(k)
        elif k not in selected:
            selected[k] = ("sfx", i)

    clips = {}
    sources = {}
    jobs = []
    for key, pair in selected.items():
        bank, i = pair
        row = rows[i] if bank == "sfx" else eng_rows[i]
        opts = clip_opts.get(key, {})
        continuous = bool(opts.get("continuous"))
        preserve_stereo = opts.get("preserve_stereo", True)
        ch = 2 if (preserve_stereo and row["channels"] == 2) else 1
        bitrate = opts.get("bitrate") or ("96k" if ch == 2 else "48k")
        dedup_key = (bank, i, ch, continuous)
        if dedup_key in sources:
            clips[key] = clips[sources[dedup_key]]
            continue
        sources[dedup_key] = key

        with (PC / (bank + ".fsb")).open("rb") as f:
            f.seek(row["offset"])
            data = decode(f.read(row["length"]), row)
        rate = row["rate"]
        if not continuous:
            nz = np.flatnonzero(np.abs(data).max(1) > 0.0005)
            end = int(nz[-1]) + 1 + rate // 25 if len(nz) else len(data)
            data = data[: min(end, len(data))]
        src = WAV / (key + ".wav")
        with wave.open(str(src), "wb") as w:
            w.setparams((row["channels"], 2, rate, 0, "NONE", "NONE"))
            w.writeframes(np.rint(np.clip(data, -1, 1) * 32767).astype("<i2").tobytes())
        jobs.append((key, src, ch, bitrate))
        rec = {
            "file": key + ".ogg",
            "bank": bank,
            "index": i,
            "path": row["label"],
            "duration": len(data) / rate,
            "channels": ch,
        }
        if opts.get("loop_start_sec") is not None:
            rec["loop_start_sec"] = opts["loop_start_sec"]
        clips[key] = rec

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(encode, jobs))

    clips["sword_swing"] = clips["energy_blade_fire"]
    clips["hammer_blast"] = clips["gravity_hammer_fire"]
    clips["shield_recharge_start"] = clips["shield_recharge"]
    clips["shield_recharge_loop"] = clips["shield_recharge"]
    groups["sword_swing"] = groups["energy_blade_fire"]
    groups["hammer_blast"] = groups["gravity_hammer_fire"]

    # Prune any stale unreferenced .ogg files in web/assets/audio/.
    referenced = {c["file"] for c in clips.values()}
    for old in OUT.glob("*.ogg"):
        if old.name not in referenced:
            old.unlink()

    compact(
        OUT / "manifest.json",
        {
            "clips": clips,
            "groups": groups,
            "tracks": packed["tracks"],
            "fire_layers": packed["fire_layers"],
            "fp_ready": packed["fp_ready"],
            "fp_reload": packed["fp_reload"],
            "fp_melee": packed["fp_melee"],
            "fp_overheat": packed["fp_overheat"],
            "dryfire_map": packed["dryfire_map"],
            "grenades": packed["grenades"],
            "footsteps": packed["footsteps"],
            "unavailable": missing,
        },
    )
    total_bytes = sum((OUT / f).stat().st_size for f in referenced)
    print(
        f"{len(jobs)} unique clips ({len(groups)} H3 groups, {len(packed['tracks'])} tracks, "
        f"{total_bytes / 1e6:.2f} MB), unavailable announcer lines: {missing}"
    )


if __name__ == "__main__":
    main()
