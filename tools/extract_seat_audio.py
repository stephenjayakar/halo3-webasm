"""Extract missing Halo 3 boarding, hijack, and seat-action audio cues into web/assets/seat_audio/."""

import json
import subprocess
import tempfile
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from bank import samples
from blam import compact
from extract_match_audio import (
    batch_extract,
    db_to_gain,
    extract_sound_group,
    index_sfx,
    load_archive_index,
    open_tag,
)
from stage import ASSETS, PC, atomic_output
from vorbis import decode

OUT = ASSETS / "seat_audio"
SOUND_CLASSES_TAG = "sound/sound_classes.sound_classes"


def encode_opus(job):
    key, wav_path, channels = job
    with atomic_output(OUT / (key + ".ogg")) as temp:
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-i",
                str(wav_path),
                "-ac",
                str(channels),
                "-c:a",
                "libopus",
                "-b:a",
                "96k" if channels == 2 else "48k",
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


def norm_tag(path):
    return path.replace("\\", "/").lower()


def collect_effect_audio(effect_rel, temp_dir, archive_index):
    tag, _ = open_tag(effect_rel + ".effect", temp_dir)
    sound_paths = []
    damage_paths = []
    for ev in tag.get("events", []):
        for part in ev.get("parts", []):
            ref = part.get("type")
            if not isinstance(ref, dict) or not ref.get("path"):
                continue
            grp = ref.get("group")
            rel = norm_tag(ref["path"])
            if grp == "snd!":
                sound_paths.append(rel)
            elif grp == "jpt!":
                damage_paths.append(rel)
    if damage_paths:
        batch_extract(archive_index, [p + ".damage_effect" for p in damage_paths], temp_dir)
        for dp in damage_paths:
            jpt, _ = open_tag(dp + ".damage_effect", temp_dir)
            sref = jpt.get("sound")
            if isinstance(sref, dict) and sref.get("path"):
                sound_paths.append(norm_tag(sref["path"]))
    return sound_paths


def build():
    OUT.mkdir(parents=True, exist_ok=True)
    boarding = json.loads((ASSETS / "boarding.json").read_bytes())
    match_manifest = json.loads((ASSETS / "match_audio/manifest.json").read_bytes())
    base_manifest = json.loads((ASSETS / "audio/manifest.json").read_bytes())

    existing_keys = set(base_manifest.get("clips", {})) | set(base_manifest.get("groups", {}))
    existing_keys |= set(match_manifest.get("clips", {})) | set(match_manifest.get("groups", {}))

    match_tag_to_key = {}
    for gkey, grp in match_manifest.get("groups", {}).items():
        stag = grp.get("sound_tag")
        if stag:
            norm = norm_tag(stag).removesuffix(".sound")
            match_tag_to_key.setdefault(norm, gkey)

    match_seats = {}
    for vrec in match_manifest.get("vehicles", {}).values():
        for label, srec in vrec.get("seats", {}).items():
            match_seats[label] = srec

    ride_labels = {
        s["label"]
        for v in boarding.get("vehicles", {}).values()
        for s in v.get("ride_seats", [])
    }

    sound_event_tags = set()
    effect_event_tags = set()
    null_sound_events = []

    for cname, clip in sorted(boarding["clips"].items()):
        for ev in clip.get("sound_events", []):
            raw = ev.get("sound")
            if not raw:
                null_sound_events.append({"clip": cname, "frame": int(ev["frame"])})
            else:
                sound_event_tags.add(norm_tag(raw))
        for ev in clip.get("effect_events", []):
            raw = ev.get("effect")
            if raw:
                effect_event_tags.add(norm_tag(raw))

    archive_index = load_archive_index()
    sfx_rows = samples("sfx")
    by_dir_stem, by_dir = index_sfx(sfx_rows)

    clips = {}
    groups = {}
    external_keys = {}
    effects_meta = {}
    tag_to_cue_key = {}

    with tempfile.TemporaryDirectory(prefix="h3_seat_audio_") as td:
        temp_dir = Path(td)
        wav_dir = temp_dir / "wav"
        wav_dir.mkdir()

        batch_extract(
            archive_index,
            [SOUND_CLASSES_TAG] + [e + ".effect" for e in sorted(effect_event_tags)],
            temp_dir,
        )
        sound_classes = open_tag(SOUND_CLASSES_TAG, temp_dir)[0]["sound classes"]

        effect_sounds = {}
        for erel in sorted(effect_event_tags):
            spaths = collect_effect_audio(erel, temp_dir, archive_index)
            effect_sounds[erel] = spaths

        all_sound_tags = sound_event_tags | {s for sp in effect_sounds.values() for s in sp}
        missing_tags = sorted(t for t in all_sound_tags if t not in match_tag_to_key)

        for t in sorted(all_sound_tags):
            if t in match_tag_to_key:
                mkey = match_tag_to_key[t]
                tag_to_cue_key[t] = mkey
                external_keys[mkey] = t + ".sound"

        for erel, spaths in sorted(effect_sounds.items()):
            effects_meta[erel + ".effect"] = {
                "sound_tags": [s + ".sound" for s in spaths],
                "keys": [
                    tag_to_cue_key.get(s, Path(s).name) for s in spaths
                ],
            }

        batch_extract(archive_index, [t + ".sound" for t in missing_tags], temp_dir)

        encoded_by_idx = {}
        jobs = []

        with (PC / "sfx.fsb").open("rb") as fsb:
            for sp in missing_tags:
                key = Path(sp).name
                assert key not in existing_keys, f"Key collision with existing audio manifests: {key}"
                assert key not in groups, f"Duplicate seat_audio key: {key}"
                tag_to_cue_key[sp] = key

                resolved = extract_sound_group(
                    sp,
                    temp_dir,
                    by_dir_stem,
                    by_dir,
                    None,
                    999,
                    sound_classes=sound_classes,
                )
                scale_gain_db = (
                    resolved["scale_gain"][0]
                    if resolved["scale_gain"][0] == resolved["scale_gain"][1]
                    else 0.0
                )
                base_gain_db = round(resolved["gain_base_db"] + scale_gain_db, 3)
                variants = []

                for vidx, perm in enumerate(resolved["permutations"]):
                    row = perm["row"]
                    row_idx = row["i"]
                    alias = f"{key}_{row_idx}" if vidx > 0 else key
                    total_perm_gain_db = round(base_gain_db + perm["gain_db"], 3)

                    if row_idx in encoded_by_idx:
                        clip_entry = dict(encoded_by_idx[row_idx])
                        clip_entry["sound_tag"] = resolved["sound_tag"]
                        clip_entry["gain_db"] = total_perm_gain_db
                        clip_entry["gain"] = db_to_gain(total_perm_gain_db)
                        clip_entry["min_distance"] = resolved["min_distance"]
                        clip_entry["max_distance"] = resolved["max_distance"]
                        clips[alias] = clip_entry
                    else:
                        fsb.seek(row["offset"])
                        data = decode(fsb.read(row["length"]), row)
                        rate = row["rate"]
                        channels = row["channels"]
                        nz = np.flatnonzero(np.abs(data).max(1) > 0.001)
                        assert len(nz) > 0, f"Silent decoded sample for {key} (idx={row_idx})"
                        end = min(len(data), int(nz[-1]) + 1 + rate // 25)
                        data = data[:end]
                        frames = len(data)
                        duration = frames / rate
                        wav_path = wav_dir / f"{alias}.wav"
                        with wave.open(str(wav_path), "wb") as w:
                            w.setparams((channels, 2, rate, 0, "NONE", "NONE"))
                            w.writeframes(
                                np.rint(np.clip(data, -1.0, 1.0) * 32767.0)
                                .astype("<i2")
                                .tobytes()
                            )
                        jobs.append((alias, wav_path, channels))
                        clip_entry = {
                            "file": alias + ".ogg",
                            "bank": "sfx",
                            "index": row_idx,
                            "path": row["label"],
                            "sound_tag": resolved["sound_tag"],
                            "channels": channels,
                            "rate": rate,
                            "frames": frames,
                            "duration": round(duration, 6),
                            "loop": False,
                            "gain_db": total_perm_gain_db,
                            "gain": db_to_gain(total_perm_gain_db),
                            "min_distance": resolved["min_distance"],
                            "max_distance": resolved["max_distance"],
                        }
                        encoded_by_idx[row_idx] = clip_entry
                        clips[alias] = clip_entry

                    variants.append(
                        {
                            "key": alias,
                            "weight": perm["weight"],
                            "gain_db": perm["gain_db"],
                            "gain": db_to_gain(perm["gain_db"]),
                        }
                    )

                group_entry = {
                    "variants": variants,
                    "gain_db": base_gain_db,
                    "gain": db_to_gain(base_gain_db),
                    "sound_tag": resolved["sound_tag"],
                    "loop": False,
                    "distance_model": "h3",
                    "silence_distance": resolved["silence_distance"],
                    "attack_distance": resolved["attack_distance"],
                    "min_distance": resolved["min_distance"],
                    "max_distance": resolved["max_distance"],
                    "sound_class": resolved["sound_class"],
                }
                if resolved["gain_variance_db"] != 0.0:
                    group_entry["gain_variance_db"] = resolved["gain_variance_db"]
                if any(resolved["random_pitch_bounds"]):
                    group_entry["random_pitch_bounds"] = resolved["random_pitch_bounds"]
                if "max_per_object" in resolved:
                    group_entry["max_per_object"] = resolved["max_per_object"]
                    group_entry["preemption_ms"] = resolved["preemption_ms"]
                groups[key] = group_entry

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(encode_opus, jobs))

    valid_files = {c["file"] for c in clips.values()}
    for existing in OUT.glob("*.ogg"):
        if existing.name not in valid_files:
            existing.unlink()

    clip_cues = {}
    local_ride_enter_overlap = []
    local_ride_exit_overlap = []
    non_overlapping_external = []
    effect_external_clips = []

    for cname, clip in sorted(boarding["clips"].items()):
        cues = []
        seen = set()
        for ev in clip.get("sound_events", []):
            raw = ev.get("sound")
            if not raw:
                continue
            frame = int(ev["frame"])
            ckey = tag_to_cue_key[norm_tag(raw)]
            pair = (frame, ckey)
            if pair not in seen:
                seen.add(pair)
                cues.append([frame, ckey])
        for ev in clip.get("effect_events", []):
            raw = ev.get("effect")
            if not raw:
                continue
            erel = norm_tag(raw)
            frame = int(ev["frame"])
            for sp in effect_sounds.get(erel, ()):
                ckey = tag_to_cue_key[sp]
                pair = (frame, ckey)
                if pair not in seen:
                    seen.add(pair)
                    cues.append([frame, ckey])
                    if ckey in external_keys and cname not in effect_external_clips:
                        effect_external_clips.append(cname)
        if not cues:
            continue
        cues.sort(key=lambda item: item[0])
        clip_cues[cname] = cues

        label = cname.split(":")[0]
        if label in ride_labels and label in match_seats:
            ma_s = match_seats[label]
            cue_keys = {k for _, k in cues}
            if ":enter" in cname and ma_s.get("enter") in cue_keys:
                local_ride_enter_overlap.append(cname)
            elif (
                ":exit" in cname
                and "exit_and_detach" not in cname
                and ma_s.get("exit") in cue_keys
            ):
                local_ride_exit_overlap.append(cname)
            elif cue_keys & set(external_keys):
                non_overlapping_external.append(cname)
        elif any(k in external_keys for _, k in cues) and cname not in effect_external_clips:
            non_overlapping_external.append(cname)

    manifest = {
        "schema_version": 1,
        "base_url": "/assets/seat_audio/",
        "source_bank": "halo3/fmod/pc/sfx.fsb",
        "source_boarding": "web/assets/boarding.json",
        "clips": clips,
        "groups": groups,
        "clip_cues": clip_cues,
        "keys_by_tag": dict(sorted(tag_to_cue_key.items())),
        "external_keys": dict(sorted(external_keys.items())),
        "match_audio_overlap": {
            "local_ride_seat_enter_clips": sorted(local_ride_enter_overlap),
            "local_ride_seat_exit_clips": sorted(local_ride_exit_overlap),
            "non_overlapping_external_clips": sorted(non_overlapping_external),
            "effect_external_clips": sorted(effect_external_clips),
        },
        "effects": effects_meta,
        "audit": {
            "boarding_clips_total": len(boarding["clips"]),
            "clips_with_cues": len(clip_cues),
            "new_groups": len(groups),
            "new_clips": len(clips),
            "external_match_audio_keys": len(external_keys),
            "null_sound_events": null_sound_events,
        },
    }
    compact(OUT / "manifest.json", manifest)
    total_kb = sum((OUT / c["file"]).stat().st_size for c in clips.values()) / 1024.0
    print(
        f"seat_audio: {len(groups)} new groups, {len(clips)} new clips ({total_kb:.1f} KB), "
        f"{len(external_keys)} external match_audio keys, {len(clip_cues)} clip cue maps"
    )


if __name__ == "__main__":
    build()
