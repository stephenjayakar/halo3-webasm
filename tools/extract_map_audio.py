"""Extract per-map Halo 3 ambient background sound, cluster acoustics, and 3D sound scenery.

Outputs web/assets/<map>_audio/manifest.json and Opus clips for each of the 11 base maps.
Because filenames start with '<map>_', each map's audio is lazy-loaded only when that map
is played and counted strictly against that map's <100 MB cold-start budget.
"""

import subprocess
import wave
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from bank import samples
from base_maps import MAPS
from blam import BASE, Tag, compact
from extract_match_audio import (
    OPUS_PRESKIP_SEC,
    batch_extract,
    db_to_gain,
    extract_sound_group,
    index_sfx,
    load_archive_index,
    open_tag,
)
from stage import ASSETS, PC, ROOT, atomic_output
from vorbis import decode


def _norm(p):
    return p.replace("\\", "/").removeprefix("tags/")


def _slug(path):
    parts = [s for s in _norm(path).split("/") if s]
    name = parts[-1]
    if name in ("in", "loop", "out", "track1", "track2", "detail"):
        name = "_".join(parts[-3:])
    return name.lower().replace("-", "_").replace(" ", "_")


def _encode(job):
    out_path, src_wav, ch, bitrate = job
    with atomic_output(out_path) as temp:
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(src_wav),
                "-ac",
                str(ch),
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
                str(temp),
            ],
            check=True,
        )


def main():
    index = load_archive_index()
    stage = ROOT / "map_audio_stage"
    wav_dir = ROOT / "wav_map_audio"
    stage.mkdir(exist_ok=True)
    wav_dir.mkdir(exist_ok=True)

    rows = samples("sfx")
    by_stem, by_dir = index_sfx(rows)
    batch_extract(index, ["sound/sound_classes.sound_classes", "sound/sound_mix.sound_mix"], stage)
    sound_classes = open_tag("sound/sound_classes.sound_classes", stage)[0]["sound classes"]
    sound_mix = open_tag("sound/sound_mix.sound_mix", stage)[0]
    rear_to_front_db = float(
        (sound_mix.get("global mix") or {}).get("rear surround to front stereo gain", -9.0)
    )

    def has_tag(rel):
        r = _norm(rel)
        return (BASE / r).exists() or (stage / "tags" / r).exists()

    def fetch(names):
        miss = sorted({
            _norm(n) for n in names
            if n and not has_tag(n) and (_norm(n) in index or ("tags/" + _norm(n)) in index)
        })
        if miss:
            batch_extract(index, miss, stage)

    def try_tag(rel):
        r = _norm(rel)
        if not has_tag(r):
            fetch([r])
        if not has_tag(r):
            return None
        return open_tag(r, stage)[0]

    # Pass 1: discover all sound_scenery and acoustics lsnd tags across all 11 maps.
    scenarios = {}
    ssce_tags = set()
    lsnd_tags = set()
    snd_tags = set()

    LSND_ALIASES = {
        "sound/ambience/zanzibar/zanzibar_ocean_loop/zanzibar_ocean_loop": "sound/levels/zanzibar/zanzibar_ocean_loop/zanzibar_ocean_loop",
    }
    ISOLATION_FALLBACK_LSND = "sound/levels/isolation/halo_ext/halo_ext"
    MAP_LIFT_LSND = {
        "construct": {
            "construct_lift_lg": (
                "sound/device_machines/doors_lifts/construct_main_activate/construct_main_activate",
                "sound/device_machines/doors_lifts/construct_main_activate/construct_main_activate",
            ),
            "construct_lift_sm": (
                "sound/device_machines/doors_lifts/construct_side_activate/construct_side_activate",
                "sound/device_machines/doors_lifts/construct_side_activate/construct_side_activate",
            ),
        },
        "epitaph": {
            "holy_jump_pad": (
                "sound/device_machines/doors_lifts/salvation_lift_side2/salvation_lift_side2/salvation_lift_side2",
                "sound/device_machines/doors_lifts/salvation_activate_lift_side/salvation_activate_lift_side",
            ),
            "holy_light_main": (
                "sound/device_machines/doors_lifts/salvation_lift_loop_main/salvation_lift_loop_main",
                "sound/device_machines/doors_lifts/salvation_activate_lift_main/salvation_activate_lift_main",
            ),
            "holy_light_side": (
                "sound/device_machines/doors_lifts/salvation_lift_loop_side/salvation_lift_loop_side",
                "sound/device_machines/doors_lifts/salvation_activate_lift_side/salvation_activate_lift_side",
            ),
        },
        "isolation": {
            "launch_tube": (
                "sound/device_machines/doors_lifts/isolation_lift/isolation_lift_loop",
                "sound/device_machines/doors_lifts/isolation_lift/isolation_lift_loop",
            ),
            "launch_tube_opp": (
                "sound/device_machines/doors_lifts/isolation_lift/isolation_lift_loop",
                "sound/device_machines/doors_lifts/isolation_lift/isolation_lift_loop",
            ),
        },
        "narrows": {
            "man_cannon_chill": (
                "sound/device_machines/doors_lifts/riverworld_lift_loop/riverworld_lift_loop",
                None,
            ),
        },
        "sandtrap": {
            "sand_jump_pad": (
                "sound/device_machines/doors_lifts/construct_main_activate/construct_main_activate",
                "sound/device_machines/doors_lifts/construct_main_activate/construct_main_activate",
            ),
        },
        "the_pit": {
            "cyber_pad": (
                "sound/device_machines/doors_lifts/cyberdine_fan_lift_activate/cyberdine_fan_lift_activate",
                "sound/device_machines/doors_lifts/cyberdine_fan_lift_activate/cyberdine_fan_lift_activate",
            ),
        },
        "valhalla": {
            "man_cannon_river": (
                "sound/device_machines/doors_lifts/riverworld_lift_loop/riverworld_lift_loop",
                None,
            ),
        },
    }

    def resolve_lsnd(path):
        p = _norm(path)
        return LSND_ALIASES.get(p, p)

    for level, info in MAPS.items():
        sc = Tag(BASE / f"levels/multi/{info.scenario}/{info.scenario}.scenario").parse()
        scenarios[level] = sc
        for a in sc.get("acoustics palette", []):
            bs = (a.get("ambience") or {}).get("background sound") or {}
            if bs.get("path"):
                lsnd_tags.add(resolve_lsnd(bs["path"]) + ".sound_looping")
        if level == "isolation" and not sc.get("acoustics palette"):
            lsnd_tags.add(ISOLATION_FALLBACK_LSND + ".sound_looping")
        for idle_lsnd, act_lsnd in MAP_LIFT_LSND.get(level, {}).values():
            if idle_lsnd:
                lsnd_tags.add(idle_lsnd + ".sound_looping")
            if act_lsnd:
                lsnd_tags.add(act_lsnd + ".sound_looping")
        for s in sc.get("sound scenery palette", []):
            r = s.get("name") or {}
            if r.get("path"):
                ssce_tags.add(_norm(r["path"]) + ".sound_scenery")

    fetch(list(ssce_tags | lsnd_tags))

    ssce_parsed = {}
    for sp in sorted(ssce_tags):
        t = try_tag(sp)
        if not t:
            continue
        ssce_parsed[sp] = t
        obj = t.get("object", t)
        for att in obj.get("attachments", []):
            r = att.get("type") or {}
            if not r.get("path"):
                continue
            if r.get("group") == "lsnd":
                lsnd_tags.add(_norm(r["path"]) + ".sound_looping")
            elif r.get("group") == "snd!":
                snd_tags.add(_norm(r["path"]) + ".sound")

    fetch(list(lsnd_tags))

    lsnd_parsed = {}
    for lp in sorted(lsnd_tags):
        t = try_tag(lp)
        if not t:
            continue
        lsnd_parsed[lp] = t
        for tr in t.get("tracks", []):
            for part in ("in", "loop", "out"):
                r = tr.get(part) or {}
                if r.get("group") == "snd!" and r.get("path"):
                    snd_tags.add(_norm(r["path"]) + ".sound")
        for det in t.get("detail sounds", []):
            r = det.get("sound") or {}
            if r.get("group") == "snd!" and r.get("path"):
                snd_tags.add(_norm(r["path"]) + ".sound")

    fetch(list(snd_tags))

    # Build each map's self-contained <level>_audio/ pack.
    def export_level(level, info):
        sc = scenarios[level]
        out_dir = ASSETS / f"{level}_audio"
        out_dir.mkdir(parents=True, exist_ok=True)

        clips = {}
        groups = {}
        selected = {}
        jobs = []
        sources = {}
        tag_to_group = {}

        def register_snd(source_rel, gain_db_offset=0.0, max_perms=2, continuous=False, stereo_ok=True, fade_in=0.0, fade_out=0.0, center_only=False):
            norm_s = _norm(source_rel)
            cache_key = (norm_s, round(gain_db_offset, 2), continuous, stereo_ok, center_only)
            if cache_key in tag_to_group:
                return tag_to_group[cache_key]
            if not has_tag(norm_s + ".sound"):
                return None
            try:
                g = extract_sound_group(norm_s, stage, by_stem, by_dir, max_perms=max_perms, sound_classes=sound_classes)
            except (KeyError, ValueError, FileNotFoundError, AssertionError):
                return None
            gkey = f"map_{_slug(norm_s)}"
            if gkey in groups:
                n = 2
                while f"{gkey}_{n}" in groups:
                    n += 1
                gkey = f"{gkey}_{n}"
            grp = {
                k: g[k]
                for k in (
                    "sound_tag",
                    "sound_class",
                    "min_distance",
                    "max_distance",
                    "silence_distance",
                    "attack_distance",
                    "max_per_object",
                    "max_per_tag",
                    "preemption_ms",
                    "gain_variance_db",
                    "random_pitch_bounds",
                )
                if k in g
            }
            sclass_idx = int(g.get("sound_class", -1))
            sclass = sound_classes[sclass_idx] if 0 <= sclass_idx < len(sound_classes) else None
            # source/sound/sound_manager.cpp::sound_definition_map_gain_db adds
            # sound_class_definition::scale_gain (gain_bounds[1] at fraction 1.0, e.g. -12 dB
            # for ambient_nature / ambient_machinery).
            class_gain_db = float(sclass["gain bounds"][1]) if sclass and "gain bounds" in sclass else 0.0
            grp.update(
                distance_model="h3",
                gain=round(db_to_gain(g["gain_base_db"] + gain_db_offset + class_gain_db), 6),
                fade_in_sec=round(float(fade_in), 4),
                fade_out_sec=round(float(fade_out), 4),
                variants=[],
            )
            for j, p in enumerate(g["permutations"]):
                i = p["row"]["i"]
                row = p["row"]
                ch = 1 if center_only else (2 if (stereo_ok and row["channels"] >= 2) else 1)
                alias = f"{gkey}_{i}" if j else gkey
                dedup = (i, ch, continuous, center_only)
                gain_comp = 1.0
                if dedup in sources:
                    prev_alias, gain_comp = sources[dedup]
                    if prev_alias is None:
                        continue
                    clips[alias] = clips[prev_alias]
                else:
                    with (PC / "sfx.fsb").open("rb") as f:
                        f.seek(row["offset"])
                        data = decode(f.read(row["length"]), row)
                    if center_only:
                        # source/sound/sound_xaudio_xenon_mix_master.cpp:545-555:
                        # On stereo output, output effect == 3 (c_lfe) pans channel 0 (center)
                        # at 0.707 and mutes channel 1 (LFE = 0.0). Skip pure-LFE silent tracks.
                        data = data[:, :1] * 0.70710678
                        if float(np.max(np.abs(data))) < 1e-4:
                            sources[dedup] = (None, 1.0)
                            continue
                    elif data.shape[1] == 4:
                        # Vorbis 4.0: FL, FR, RL, RR -> stereo.
                        data = np.stack([
                            (data[:, 0] + data[:, 2]) * 0.70710678,
                            (data[:, 1] + data[:, 3]) * 0.70710678,
                        ], axis=1)
                    elif data.shape[1] == 6:
                        # Vorbis 5.1: FL, C, FR, RL, RR, LFE -> stereo.
                        left = data[:, 0] + 0.70710678 * data[:, 1] + 0.70710678 * data[:, 3] + 0.5 * data[:, 5]
                        right = data[:, 2] + 0.70710678 * data[:, 1] + 0.70710678 * data[:, 4] + 0.5 * data[:, 5]
                        data = np.stack([left, right], axis=1)
                    peak = float(np.max(np.abs(data)))
                    if peak > 1.05:
                        data = data * (0.95 / peak)
                    sources[dedup] = (alias, 1.0)
                    rate = row["rate"]
                    if not continuous:
                        nz = np.flatnonzero(np.abs(data).max(1) > 0.0005)
                        end = int(nz[-1]) + 1 + rate // 25 if len(nz) else len(data)
                        data = data[: min(end, len(data))]
                    src_wav = wav_dir / f"{level}_{alias}.wav"
                    with wave.open(str(src_wav), "wb") as w:
                        w.setparams((data.shape[1], 2, rate, 0, "NONE", "NONE"))
                        w.writeframes(np.rint(np.clip(data, -1, 1) * 32767).astype("<i2").tobytes())
                    bitrate = "64k" if ch == 2 else "40k"
                    jobs.append((out_dir / f"{alias}.ogg", src_wav, ch, bitrate))
                    rec = {
                        "file": f"{alias}.ogg",
                        "bank": "sfx",
                        "index": i,
                        "path": row["label"],
                        "duration": round(len(data) / rate, 6),
                        "channels": ch,
                    }
                    if continuous:
                        rec["loop_start_sec"] = OPUS_PRESKIP_SEC
                    clips[alias] = rec
                selected[alias] = i
                var_gain = db_to_gain(p["gain_db"]) * gain_comp
                if grp["gain"] > 0 and grp["gain"] * var_gain > 1.0:
                    var_gain = 1.0 / grp["gain"]
                grp["variants"].append(
                    {
                        "key": alias,
                        "weight": p["weight"],
                        "gain": round(var_gain, 6),
                    }
                )
            if not grp["variants"]:
                tag_to_group[cache_key] = None
                return None
            groups[gkey] = grp
            tag_to_group[cache_key] = gkey
            return gkey

        def export_lsnd(lsnd_rel, stereo_ok=True):
            lp = _norm(lsnd_rel) + ".sound_looping"
            lt = lsnd_parsed.get(lp)
            if not lt:
                return None
            tracks = []
            for tr in lt.get("tracks", []):
                loop_ref = tr.get("loop") or {}
                if not loop_ref.get("path"):
                    continue
                gain_db = float(tr.get("gain", 0.0))
                out_eff = int(tr.get("output effect", 0))
                # source/sound/sound_xaudio_xenon_mix_master.cpp::source_get_output
                # On stereo output, output effect == 2 (rear speakers) is attenuated by
                # sound_mix.global_mix.rear_surround_to_front_stereo_gain (-9.0 dB),
                # and output effect == 3 (c_lfe) keeps center (ch 0) and mutes LFE (ch 1).
                if out_eff == 2:
                    gain_db += rear_to_front_db
                fi = float(tr.get("fade in duration", 0.5))
                fo = float(tr.get("fade out duration", 0.5))
                lkey = register_snd(
                    loop_ref["path"], gain_db, max_perms=1, continuous=True,
                    stereo_ok=stereo_ok, fade_in=fi, fade_out=fo, center_only=(out_eff == 3),
                )
                if lkey:
                    tracks.append({"loop": lkey, "flags": int(tr.get("flags", 0))})
            details = []
            for det in lt.get("detail sounds", []):
                sref = det.get("sound") or {}
                if not sref.get("path"):
                    continue
                dkey = register_snd(sref["path"], 0.0, max_perms=2, continuous=False, stereo_ok=False)
                if dkey:
                    period = det.get("random period bounds", (5.0, 15.0))
                    lo, hi = float(period[0]), float(period[1])
                    if hi < lo:
                        lo, hi = hi, lo
                    if hi <= 0.1:
                        lo, hi = 4.0, 12.0
                    details.append({"sound": dkey, "period": [round(lo, 2), round(hi, 2)]})
            if not tracks and not details:
                return None
            return {"source": lp, "tracks": tracks, "details": details}

        # 1. Acoustics palette (background ambience per zone) + cluster AABBs.
        acoustics = []
        for a in sc.get("acoustics palette", []):
            amb = a.get("ambience") or {}
            bs = amb.get("background sound") or {}
            lsnd_info = export_lsnd(resolve_lsnd(bs["path"]), stereo_ok=True) if bs.get("path") else None
            acoustics.append(
                {
                    "name": a.get("name", ""),
                    "ambience": lsnd_info,
                    "interpolation_time": round(float(amb.get("interpolation time", 0.5) or 0.5), 3),
                }
            )
        if level == "isolation" and not acoustics:
            lsnd_info = export_lsnd(ISOLATION_FALLBACK_LSND, stereo_ok=True)
            if lsnd_info:
                acoustics.append({"name": "halo_ext", "ambience": lsnd_info, "interpolation_time": 0.5})

        clusters = []
        cdata = sc.get("scenario cluster data", [])
        ac_rows = cdata[0].get("acoustics", []) if cdata else []
        if acoustics and ac_rows:
            bsp = Tag(BASE / f"levels/multi/{info.scenario}/{info.scenario}.scenario_structure_bsp").parse()
            for ci, c in enumerate(bsp.get("clusters", [])):
                if ci >= len(ac_rows):
                    break
                ac_idx = int(ac_rows[ci].get("type", -1))
                if not (0 <= ac_idx < len(acoustics)):
                    continue
                bx, by, bz = c["bounds x"], c["bounds y"], c["bounds z"]
                if bx[0] > 1e30 or bx[1] < bx[0] or by[1] < by[0] or bz[1] < bz[0]:
                    continue
                vol = max(0.001, (bx[1] - bx[0]) * (by[1] - by[0]) * (bz[1] - bz[0]))
                clusters.append(
                    {
                        "acoustics": ac_idx,
                        "bounds": [
                            round(float(bx[0]), 3), round(float(bx[1]), 3),
                            round(float(by[0]), 3), round(float(by[1]), 3),
                            round(float(bz[0]), 3), round(float(bz[1]), 3),
                        ],
                        "volume": round(float(vol), 2),
                    }
                )
            # Sort smallest volume first so indoor rooms take priority over the outer skybox cluster.
            clusters.sort(key=lambda r: r["volume"])

        # 2. Positional sound scenery emitters.
        pal_specs = []
        for entry in sc.get("sound scenery palette", []):
            r = entry.get("name") or {}
            sp = (_norm(r["path"]) + ".sound_scenery") if r.get("path") else ""
            st = ssce_parsed.get(sp)
            if not st:
                pal_specs.append(None)
                continue
            obj = st.get("object", st)
            loops = []
            details = []
            for att in obj.get("attachments", []):
                tr = att.get("type") or {}
                if not tr.get("path"):
                    continue
                if tr.get("group") == "lsnd":
                    info_l = export_lsnd(tr["path"], stereo_ok=False)
                    if info_l:
                        loops.extend(info_l["tracks"])
                        details.extend(info_l["details"])
                elif tr.get("group") == "snd!":
                    k = register_snd(tr["path"], 0.0, max_perms=2, continuous=False, stereo_ok=False)
                    if k:
                        details.append({"sound": k, "period": [4.0, 12.0]})
            pal_specs.append({"path": sp, "tracks": loops, "details": details} if (loops or details) else None)

        emitters = []
        for pl in sc.get("sound scenery", []):
            ti = int(pl.get("type", -1))
            if not (0 <= ti < len(pal_specs)) or pal_specs[ti] is None:
                continue
            pos = pl["object data"]["position"]
            ss = pl.get("sound_scenery") or {}
            ovr = ss.get("override distance bounds", (0.0, 0.0))
            rec = {
                "pos": [round(float(pos[0]), 3), round(float(pos[1]), 3), round(float(pos[2]), 3)],
                "tracks": [t["loop"] for t in pal_specs[ti]["tracks"]],
            }
            if pal_specs[ti]["details"]:
                rec["details"] = pal_specs[ti]["details"]
            if float(ovr[1]) > float(ovr[0]) and float(ovr[1]) > 0.0:
                rec["dist_override"] = [round(float(ovr[0]), 3), round(float(ovr[1]), 3)]
            emitters.append(rec)

        # 3. Map-specific lift idle & activation cues (lazy-loaded with the active map).
        lifts = {}
        for lid, (idle_lsnd, act_lsnd) in MAP_LIFT_LSND.get(level, {}).items():
            idle_info = export_lsnd(idle_lsnd, stereo_ok=False) if idle_lsnd else None
            act_info = export_lsnd(act_lsnd, stereo_ok=False) if act_lsnd else None
            idle_key = idle_info["tracks"][0]["loop"] if (idle_info and idle_info["tracks"]) else None
            act_key = act_info["tracks"][0]["loop"] if (act_info and act_info["tracks"]) else None
            if idle_key or act_key:
                rec = {}
                if idle_key:
                    rec["idle"] = idle_key
                if act_key:
                    rec["activate"] = act_key
                lifts[lid] = rec

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(_encode, jobs))

        referenced = {c["file"] for c in clips.values()}
        for old in out_dir.glob("*.ogg"):
            if old.name not in referenced:
                old.unlink()

        compact(
            out_dir / "manifest.json",
            {
                "map": level,
                "scenario": info.scenario,
                "base_url": f"/assets/{level}_audio/",
                "clips": clips,
                "groups": groups,
                "acoustics": acoustics,
                "clusters": clusters,
                "emitters": emitters,
                "lifts": lifts,
            },
        )
        sz = sum((out_dir / f).stat().st_size for f in referenced)
        print(
            f"  {level:12s}: {len(clips):3d} clips ({sz / 1e6:4.2f} MB), "
            f"{len(acoustics)} acoustics, {len(clusters):2d} clusters, {len(emitters):2d} emitters",
            flush=True,
        )

    for level, info in MAPS.items():
        export_level(level, info)


if __name__ == "__main__":
    main()
