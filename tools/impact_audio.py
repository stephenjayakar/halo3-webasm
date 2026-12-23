"""Extract original Halo 3 projectile-to-surface impact audio into web/assets/impact_audio/."""

import hashlib
import json
import struct
import subprocess
import tempfile
import wave
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import impact_materials
import numpy as np
from bank import samples
from blam import BASE, Tag, compact
from extract_match_audio import (
    batch_extract,
    db_to_gain,
    index_sfx,
    load_archive_index,
    open_tag,
    resolve_perm_row,
)
from stage import ASSETS, PC, atomic_output
from vorbis import decode

OUT = ASSETS / "impact_audio"
SOUND_CLASSES_TAG = "sound/sound_classes.sound_classes"
IMPACT_EFFECT_TYPES = (15, 16, 17, 18, 19, 20)
EFFECT_TYPE_FALLBACK = {16: 15, 17: 15, 19: 16, 20: 19}
SHORT_CLIP_MAX_VARIANTS = 3
LONG_CLIP_MAX_VARIANTS = 2
LONG_CLIP_THRESHOLD_SEC = 1.8
AUDIBLE_PEAK_DB = -45.0
AUDIBLE_RMS_DB = -80.0


def norm_tag(path):
    return path.replace("\\", "/").lower()


def norm_effect_path(path):
    return path.replace("/", "\\").lower().removesuffix(".effect")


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
                "64k" if channels == 2 else "32k",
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


def _open_effect_tag(eff_path):
    rel = eff_path.replace("\\", "/") + ".effect"
    p = BASE / rel
    if not p.is_file():
        p = impact_materials.EXTRA_TAGS / rel
    return Tag(p).parse()


def _open_foot_tag(foot_path):
    rel = foot_path.replace("\\", "/") + ".material_effects"
    p = BASE / rel
    if not p.is_file():
        p = impact_materials.EXTRA_TAGS / rel
    return Tag(p).parse()


def _resolve_sound_metadata(sound_path, temp_dir, by_dir_stem, by_dir, sound_classes):
    """Extract .sound metadata with independent per-field class distance inheritance.

    Matches source/sound/sound_definitions.cpp::sound_definition_get_*_distance.
    """
    norm = norm_tag(sound_path)
    st, tag_src = open_tag(norm + ".sound", temp_dir)
    pb = st["playback"]
    sc = st.get("scale", {})
    parent = norm
    pitch_ranges = st.get("pitch ranges", [])
    if not pitch_ranges:
        return None, [{"reason": "no_pitch_ranges", "sound": norm}]
    chosen_pr = pitch_ranges[0]

    perms = []
    omitted = []
    for perm in chosen_pr.get("permutations", []):
        skip_frac = float(perm.get("skip fraction", 0.0))
        weight = 1.0 - skip_frac
        if weight <= 0.0:
            omitted.append(
                {
                    "sound": norm,
                    "permutation": perm["name"],
                    "reason": "skip_fraction_1",
                    "skip_fraction": round(skip_frac, 6),
                }
            )
            continue
        try:
            row = resolve_perm_row(parent, chosen_pr.get("name", ""), perm["name"], by_dir_stem, by_dir)
        except KeyError as exc:
            omitted.append(
                {
                    "sound": norm,
                    "permutation": perm["name"],
                    "reason": "missing_in_fsb",
                    "detail": str(exc),
                }
            )
            continue
        perms.append(
            {
                "name": perm["name"],
                "row": row,
                "weight": round(weight, 6),
                "gain_db": round(float(perm.get("gain", 0.0)), 3),
            }
        )

    if not perms:
        return None, omitted

    sclass_idx = int(st.get("class", -1))
    sclass = sound_classes[sclass_idx] if sound_classes and 0 <= sclass_idx < len(sound_classes) else None

    silence_dist = float(pb.get("don't play distance", 0.0))
    attack_dist = float(pb.get("attack distance", 0.0))
    min_dist = float(pb.get("minimum distance", 0.0))
    max_dist = float(pb.get("maximum distance", 0.0))
    if sclass is not None:
        cls_sil, cls_atk = (float(x) for x in sclass["attack bounds"])
        cls_min, cls_max = (float(x) for x in sclass["distance bounds"])
        if silence_dist == 0.0:
            silence_dist = cls_sil
        if attack_dist == 0.0:
            attack_dist = cls_atk
        if min_dist == 0.0:
            min_dist = cls_min
        if max_dist == 0.0:
            max_dist = cls_max

    out = {
        "sound_tag": norm + ".sound",
        "tag_source": tag_src,
        "sound_class": sclass_idx,
        "gain_base_db": round(float(pb.get("gain base", 0.0)), 3),
        "gain_variance_db": round(float(pb.get("gain variance", 0.0)), 3),
        "skip_fraction": round(float(pb.get("skip fraction", 0.0)), 6),
        "random_pitch_bounds": [int(x) for x in pb.get("random pitch bounds", (0, 0))],
        "silence_distance": round(silence_dist, 3),
        "attack_distance": round(attack_dist, 3),
        "min_distance": round(min_dist, 3),
        "max_distance": round(max_dist, 3),
        "scale_pitch": [int(x) for x in sc.get("pitch modifier", (0, 0))],
        "scale_gain": [round(float(x), 3) for x in sc.get("gain modifier", (0.0, 0.0))],
        "permutations": perms,
    }
    if sclass is not None:
        out["max_per_object"] = int(sclass["max sounds per object [1,16]"])
        out["max_per_tag"] = int(sclass["max sounds per tag [1,16]"])
        out["preemption_ms"] = int(sclass["preemption time"])
    return out, omitted


def _find_foot_row(ft, block_key, et, target_mid, mats):
    cur_et = et
    resolved_et = None
    while cur_et is not None:
        if cur_et < len(ft["effects"]) and len(ft["effects"][cur_et].get(block_key, [])) > 0:
            resolved_et = cur_et
            break
        cur_et = EFFECT_TYPE_FALLBACK.get(cur_et)
    if resolved_et is None:
        return None
    rows = ft["effects"][resolved_et].get(block_key, [])
    cur_mid = target_mid
    while cur_mid >= 0:
        cur_name = mats[cur_mid]["name"]
        for r in rows:
            if (r.get("material name") or "") == cur_name:
                return r
        cur_mid = mats[cur_mid]["parent"]
    return None


def _make_group_key(sound_rel, used_keys):
    parts = sound_rel.split("/")
    stem = parts[-1]
    base = f"imp_{stem}"
    if base not in used_keys:
        used_keys.add(base)
        return base
    parent = parts[-2] if len(parts) >= 2 else "snd"
    cand = f"imp_{parent}_{stem}"
    if cand not in used_keys:
        used_keys.add(cand)
        return cand
    i = 2
    while f"{cand}_{i}" in used_keys:
        i += 1
    final = f"{cand}_{i}"
    used_keys.add(final)
    return final


def _processed_playback(groups, shared, external):
    """Use the processed scale and playback blocks, as read by sound_manager.cpp.

    The editing tag holds a center and a symmetric gain variance. The sound
    cache stores the upper bound and the signed offset to the lower bound.
    Also validate playback and scale indices for shared sound definitions.
    """
    from base_maps import MAPS
    from stage import MCC
    from verify_contacts import MCCMap

    pending = {record["sound_tag"].removesuffix(".sound").replace("/", "\\"): k
               for k, record in {**groups, **external}.items()}
    # The common references are present on Guardian. Scan additional
    # scenarios only for definitions absent from the first cache.
    for level in dict.fromkeys(["guardian", "valhalla", *MAPS]):
        if not pending:
            break
        cache = MCCMap(MCC / "halo3/maps" / (MAPS[level].scenario + ".map"))
        root = cache.tag_offset("ugh!", next(n for t, n in cache.by_key if t == "ugh!"))
        # MCC adds a 4-byte header to s_sound_cache_file_gestalt_definition.
        n_play, playback = cache.block(root + 4 + 0x0C)
        n_scale, scales = cache.block(root + 4 + 0x18)
        for path, key in list(pending.items()):
            if ("snd!", path) not in cache.by_key:
                continue
            ref = cache.tag_offset("snd!", path)
            p, s = struct.unpack_from("<hh", cache.data, ref + 0xC)
            assert 0 <= p < n_play and 0 <= s < n_scale, (path, p, s)
            # sound_cache_file_gestalt.h, s_sound_playback_parameters and s_sound_scale_modifiers
            skip, _, upper, variance, pitch0, pitch1 = struct.unpack_from(
                "<4f2h", cache.data, playback + p * 0x44 + 0x14
            )
            g0, g1, c0, c1, s0, s1 = struct.unpack_from("<2f2h2f", cache.data, scales + s * 0x14)
            row = groups[key] if key in groups else shared[key]
            if key in groups:
                assert abs(row["gain_db"] + row.get("gain_variance_db", 0) - upper) < 0.001, path
            assert abs(variance + 2 * row.get("gain_variance_db", 0)) < 0.001, path
            assert abs(row.get("skip_fraction", 0) - skip) < 1e-6, path
            assert row.get("random_pitch_bounds", [0, 0]) == [pitch0, pitch1], path
            assert (s0, s1) == (1.0, 1.0), (path, s0, s1)
            row.update(gain_db=upper, gain=db_to_gain(upper), gain_variance_db=variance)
            if g0 or g1:
                row["scale_gain"] = [g0, g1]
            if c0 or c1:
                row["scale_pitch"] = [c0, c1]
            del pending[path]
        del cache
    assert not pending, ("MCC playback unavailable", sorted(pending))


def build():
    OUT.mkdir(parents=True, exist_ok=True)
    impact_materials.ensure_extra_tags()
    im_manifest = json.loads((ASSETS / "impact_materials.json").read_bytes())
    _, payload = impact_materials.build_data()

    mats = payload["materials"]
    mat_idx = {m["name"]: i for i, m in enumerate(mats)}
    effect_paths = [e["path"] for e in im_manifest["effects"]]
    assert effect_paths == payload["effects"], "impact_materials.json out of sync with impact_materials.py"
    effect_to_idx = {norm_effect_path(p): i for i, p in enumerate(effect_paths)}

    # Load existing audio manifests so we reuse groups and clips with zero duplication or collisions.
    existing_manifests = {}
    existing_keys = set()
    existing_group_by_tag = {}
    existing_clip_by_fsb = {}
    for name in ("audio", "match_audio", "seat_audio"):
        mf = json.loads((ASSETS / name / "manifest.json").read_bytes())
        existing_manifests[name] = mf
        existing_keys |= set(mf.get("clips", {})) | set(mf.get("groups", {}))
        for ck, clip in mf.get("clips", {}).items():
            if clip.get("bank") == "sfx" and "index" in clip:
                existing_clip_by_fsb.setdefault(clip["index"], (name, ck, clip))
        for gk, grp in mf.get("groups", {}).items():
            st = grp.get("sound_tag")
            if st:
                existing_group_by_tag.setdefault(norm_tag(st).removesuffix(".sound"), (name, gk, grp))

    # Extract globals.globals material small sweeteners (with parent inheritance).
    g = Tag(BASE / "globals/globals.globals").parse()
    gmats = g["materials"]
    sw_small_by_mat = [None] * len(gmats)
    for i in range(len(gmats)):
        cur = i
        while cur >= 0:
            sw = gmats[cur]["sweeteners"]
            ref = sw.get("sound sweetener (small)")
            if isinstance(ref, dict) and ref.get("path"):
                sw_small_by_mat[i] = norm_tag(ref["path"])
                break
            if int(sw.get("sweetener inheritance flags", 0)) & 1:
                break
            cur = mats[cur]["parent"]

    # Collect the materials used by each map, including water and submerged proxies.
    level_materials = {}
    all_level_mats = set()
    for lvl, mdata in sorted(payload["maps"].items()):
        used = {mdata["default_material"]}
        for s in mdata["slots"]:
            if s is not None:
                used.add(s)
        for ov in mdata["instance_overrides"].values():
            for mid in ov.values():
                used.add(mid)
        for r in mdata["rmtr"]:
            for mid in r["materials"]:
                if mid >= 0:
                    used.add(mid)
        if mdata["water_instances"]:
            used.add(payload["water_material"])
            proxies = {
                px
                for mid in used
                for uw, px in mats[mid]["underwater_proxies"]
                if uw == payload["water_material"]
            }
            used |= proxies
        level_materials[lvl] = sorted(used)
        all_level_mats |= used

    # Parse all material_effects (foot) tags referenced by projectiles.
    parsed_foots = [_open_foot_tag(f["path"]) for f in payload["material_effects"]]
    # Preserve every handle in the shared simulation table. A dynamic object or
    # an inherited material can produce a sound absent from the starting BSP.
    sound_tags = set()
    null_foot_sound_entries = 0

    for ft in parsed_foots:
        for et in IMPACT_EFFECT_TYPES:
            if et >= len(ft["effects"]):
                continue
            for row in ft["effects"][et].get("sounds", []):
                p_ref = row.get("tag (effect or sound)")
                s_ref = row.get("secondary tag (effect or sound)")
                has_any = False
                for ref in (p_ref, s_ref):
                    if isinstance(ref, dict) and ref.get("path"):
                        sound_tags.add(norm_tag(ref["path"]))
                        has_any = True
                if not has_any and int(row.get("sweetener mode", 0)) != 1:
                    null_foot_sound_entries += 1
        for mid in all_level_mats:
            for et in IMPACT_EFFECT_TYPES:
                sr = _find_foot_row(ft, "sounds", et, mid, mats)
                if sr and int(sr.get("sweetener mode", 0)) == 1 and sw_small_by_mat[mid]:
                    sound_tags.add(sw_small_by_mat[mid])

    # A shared material absent from every static placement can still be
    # encountered on a dynamic object. Keep these lower-frequency sounds
    # addressable with the two-variant cap used for long sounds.
    dynamic_only = {norm_tag(path) for path in im_manifest["sounds"]} - sound_tags
    sound_tags.update(dynamic_only)

    # Parse all .effect tags from impact_materials.json for embedded snd! / jpt! references.
    effect_sound_events = {}
    jpt_tags = set()
    effects_without_embedded_sound = 0
    for ep in effect_paths:
        t = _open_effect_tag(ep)
        parallel = bool(int(t.get("flags", 0)) & 2)
        ev_list = []
        for index, ev in enumerate(t.get("events", [])):
            sf = round(float(ev.get("skip fraction", 0.0)), 6)
            db = ev.get("delay bounds") or (0.0, 0.0)
            dmin = round(float(db[0]), 6)
            dmax = round(float(db[1]), 6)
            ev_snds = []
            for part in ev.get("parts", []):
                ref = part.get("type")
                if not isinstance(ref, dict) or not ref.get("path"):
                    continue
                grp = ref.get("group")
                rel = norm_tag(ref["path"])
                if grp == "snd!":
                    sound_tags.add(rel)
                    ev_snds.append(rel)
                elif grp == "jpt!":
                    jpt_tags.add(rel)
            if ev_snds:
                # effects.cpp::effect_start_event. Every authored sound event
                # here is at a fixed time. The only serial predecessor of a
                # sound has zero duration and delay (Wraith mortar impact).
                assert sf == 0 and dmin == dmax, (ep, index)
                if not parallel:
                    assert not any(any(e["delay bounds"] + e["duration bounds"])
                                   for e in t["events"][:index]), (ep, index)
                ev_list.append(
                    {
                        "skip_fraction": sf,
                        "delay_min": dmin,
                        "delay_max": dmax,
                        "sound_tags": ev_snds,
                    }
                )
        if ev_list:
            effect_sound_events[norm_effect_path(ep)] = {
                "parallel": parallel,
                "events": ev_list,
            }
        else:
            effects_without_embedded_sound += 1

    archive_index = load_archive_index()
    sfx_rows = samples("sfx")
    by_dir_stem, by_dir = index_sfx(sfx_rows)

    clips = {}
    groups = {}
    external_keys = {}
    shared_impulses = {}
    keys_by_tag = {}
    omitted_evidence = []
    reused_clip_refs = {}
    jpt_null_sounds = []
    deduped_fsb_refs = 0

    used_keys = set(existing_keys)

    with tempfile.TemporaryDirectory(prefix="h3_impact_audio_") as td:
        temp_dir = Path(td)
        wav_dir = temp_dir / "wav"
        wav_dir.mkdir()

        extract_list = (
            [SOUND_CLASSES_TAG]
            + [j + ".damage_effect" for j in sorted(jpt_tags)]
            + [s + ".sound" for s in sorted(sound_tags)]
        )
        batch_extract(archive_index, extract_list, temp_dir)
        sound_classes = open_tag(SOUND_CLASSES_TAG, temp_dir)[0]["sound classes"]

        for jp in sorted(jpt_tags):
            jt, _ = open_tag(jp + ".damage_effect", temp_dir)
            sr = jt.get("sound")
            if isinstance(sr, dict) and sr.get("path"):
                sound_tags.add(norm_tag(sr["path"]))
            else:
                jpt_null_sounds.append(jp + ".damage_effect")

        encoded_by_fsb = {}
        encoded_by_pcm = {}
        jobs = []

        with (PC / "sfx.fsb").open("rb") as fsb:
            for sp in sorted(sound_tags):
                if sp in existing_group_by_tag:
                    src_pack, existing_gkey, _ = existing_group_by_tag[sp]
                    # A reused cue can have raw zero distances in match_audio.
                    # Resolve the sound-class inheritance for this contact too,
                    # preserving its original shared buffers and permutations.
                    meta, _ = _resolve_sound_metadata(sp, temp_dir, by_dir_stem, by_dir, sound_classes)
                    assert meta, sp
                    shared_impulses[existing_gkey] = {
                        "distance_model": "h3",
                        **{k: meta[k] for k in (
                            "silence_distance", "attack_distance", "min_distance", "max_distance",
                            "max_per_object", "max_per_tag", "preemption_ms", "sound_class",
                            "gain_variance_db", "random_pitch_bounds", "skip_fraction",
                        )},
                    }
                    keys_by_tag[sp] = existing_gkey
                    external_keys[existing_gkey] = {
                        "pack": src_pack,
                        "sound_tag": sp + ".sound",
                    }
                    continue

                resolved, om = _resolve_sound_metadata(sp, temp_dir, by_dir_stem, by_dir, sound_classes)
                omitted_evidence.extend(om)
                if resolved is None:
                    omitted_evidence.append({"sound": sp, "reason": "no_usable_permutations"})
                    continue

                gkey = _make_group_key(sp, used_keys)
                keys_by_tag[sp] = gkey

                perms = resolved["permutations"]
                r0 = perms[0]["row"]
                first_dur = r0["frames"] / r0["rate"]
                cap = LONG_CLIP_MAX_VARIANTS if sp in dynamic_only or first_dur >= LONG_CLIP_THRESHOLD_SEC else SHORT_CLIP_MAX_VARIANTS

                # Prefer reusing existing-manifest FSB clips first, then remaining tag permutations up to cap.
                reused_p = [pm for pm in perms if pm["row"]["i"] in existing_clip_by_fsb]
                other_p = [pm for pm in perms if pm["row"]["i"] not in existing_clip_by_fsb]
                chosen_perms = (reused_p + other_p)[:cap]

                variants = []
                base_gain_db = resolved["gain_base_db"]

                for vidx, pm in enumerate(chosen_perms):
                    row = pm["row"]
                    row_idx = row["i"]
                    if row_idx in existing_clip_by_fsb:
                        src_pack, existing_ckey, existing_clip = existing_clip_by_fsb[row_idx]
                        reused_clip_refs[existing_ckey] = {
                            "pack": src_pack,
                            "index": row_idx,
                            "file": existing_clip["file"],
                            "used_by_group": gkey,
                        }
                        variants.append(
                            {
                                "key": existing_ckey,
                                "weight": pm["weight"],
                                "gain_db": pm["gain_db"],
                                "gain": db_to_gain(pm["gain_db"]),
                            }
                        )
                        continue

                    if row_idx in encoded_by_fsb:
                        clip_key = encoded_by_fsb[row_idx]
                        deduped_fsb_refs += 1
                        variants.append(
                            {
                                "key": clip_key,
                                "weight": pm["weight"],
                                "gain_db": pm["gain_db"],
                                "gain": db_to_gain(pm["gain_db"]),
                            }
                        )
                        continue

                    fsb.seek(row["offset"])
                    data = decode(fsb.read(row["length"]), row)
                    peak = float(np.abs(data).max())
                    rms = float(np.sqrt(np.mean(data**2)))
                    peak_db = 20.0 * np.log10(max(peak, 1e-12))
                    rms_db = 20.0 * np.log10(max(rms, 1e-12))
                    nz = np.flatnonzero(np.abs(data).max(1) > 0.001)
                    if len(nz) == 0 or peak_db <= AUDIBLE_PEAK_DB or rms_db <= AUDIBLE_RMS_DB:
                        omitted_evidence.append(
                            {
                                "sound": sp,
                                "permutation": pm["name"],
                                "index": row_idx,
                                "reason": "inaudible",
                                "peak_db": round(peak_db, 2),
                                "rms_db": round(rms_db, 2),
                            }
                        )
                        continue

                    rate = row["rate"]
                    channels = row["channels"]
                    end = min(len(data), int(nz[-1]) + 1 + rate // 25)
                    data = data[:end]
                    frames = len(data)
                    duration = frames / rate
                    pcm_bytes = np.rint(np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                    pcm_sig = (channels, rate, hashlib.sha256(pcm_bytes).hexdigest())
                    if pcm_sig in encoded_by_pcm:
                        clip_key = encoded_by_pcm[pcm_sig]
                        encoded_by_fsb[row_idx] = clip_key
                        deduped_fsb_refs += 1
                        variants.append(
                            {
                                "key": clip_key,
                                "weight": pm["weight"],
                                "gain_db": pm["gain_db"],
                                "gain": db_to_gain(pm["gain_db"]),
                            }
                        )
                        continue

                    clip_key = f"{gkey}_{row_idx}" if vidx > 0 else f"{gkey}_c{row_idx}"
                    assert clip_key not in used_keys, f"Key collision: {clip_key}"
                    used_keys.add(clip_key)

                    wav_path = wav_dir / f"{clip_key}.wav"
                    with wave.open(str(wav_path), "wb") as w:
                        w.setparams((channels, 2, rate, 0, "NONE", "NONE"))
                        w.writeframes(pcm_bytes)
                    jobs.append((clip_key, wav_path, channels))
                    clips[clip_key] = {
                        "file": clip_key + ".ogg",
                        "bank": "sfx",
                        "index": row_idx,
                        "path": row["label"],
                        "sound_tag": resolved["sound_tag"],
                        "channels": channels,
                        "rate": rate,
                        "frames": frames,
                        "duration": round(duration, 6),
                        "loop": False,
                    }
                    encoded_by_fsb[row_idx] = clip_key
                    encoded_by_pcm[pcm_sig] = clip_key
                    variants.append(
                        {
                            "key": clip_key,
                            "weight": pm["weight"],
                            "gain_db": pm["gain_db"],
                            "gain": db_to_gain(pm["gain_db"]),
                        }
                    )

                if not variants:
                    omitted_evidence.append({"sound": sp, "reason": "all_variants_omitted"})
                    keys_by_tag.pop(sp, None)
                    continue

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
                if resolved["skip_fraction"] > 0.0:
                    group_entry["skip_fraction"] = resolved["skip_fraction"]
                if any(resolved["random_pitch_bounds"]):
                    group_entry["random_pitch_bounds"] = resolved["random_pitch_bounds"]
                if any(resolved["scale_gain"]):
                    group_entry["scale_gain"] = resolved["scale_gain"]
                if any(resolved["scale_pitch"]):
                    group_entry["scale_pitch"] = resolved["scale_pitch"]
                if "max_per_object" in resolved:
                    group_entry["max_per_tag"] = resolved["max_per_tag"]
                    group_entry["max_per_object"] = resolved["max_per_object"]
                    group_entry["preemption_ms"] = resolved["preemption_ms"]
                groups[gkey] = group_entry

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(encode_opus, jobs))

    valid_files = {c["file"] for c in clips.values()}
    for existing in OUT.glob("*.ogg"):
        if existing.name not in valid_files:
            existing.unlink()

    # Build effect-embedded sound table using resolved group keys.
    effects_table = {}
    for ep, rec in sorted(effect_sound_events.items()):
        mapped_events = []
        for ev in rec["events"]:
            skeys = [keys_by_tag[st] for st in ev["sound_tags"] if st in keys_by_tag]
            if skeys:
                mapped_events.append(
                    {
                        "skip_fraction": ev["skip_fraction"],
                        "delay_min": ev["delay_min"],
                        "delay_max": ev["delay_max"],
                        "sounds": skeys,
                    }
                )
        if mapped_events:
            effects_table[ep] = {
                "parallel": rec["parallel"],
                "events": mapped_events,
            }

    # Build compact material_effects (foot) sound + effect tables for exact Halo 3 runtime lookup.
    foot_tables = []
    for frow, ft in zip(payload["material_effects"], parsed_foots):
        sound_types = {}
        effect_types = {}
        for et in IMPACT_EFFECT_TYPES:
            if et >= len(ft["effects"]):
                continue
            ev = ft["effects"][et]
            srows = []
            for row in ev.get("sounds", []):
                mname = row.get("material name") or ""
                mid = mat_idx.get(mname, -1)
                p_ref = row.get("tag (effect or sound)")
                s_ref = row.get("secondary tag (effect or sound)")
                k1 = keys_by_tag.get(norm_tag(p_ref["path"])) if (isinstance(p_ref, dict) and p_ref.get("path")) else None
                k2 = keys_by_tag.get(norm_tag(s_ref["path"])) if (isinstance(s_ref, dict) and s_ref.get("path")) else None
                sw = int(row.get("sweetener mode", 0))
                srows.append([mid, k1, k2, sw])
            if srows:
                sound_types[str(et)] = srows

            erows = []
            for row in ev.get("effects", []):
                mname = row.get("material name") or ""
                mid = mat_idx.get(mname, -1)
                e1_ref = row.get("tag (effect or sound)")
                e2_ref = row.get("secondary tag (effect or sound)")
                e1 = (
                    effect_to_idx.get(norm_effect_path(e1_ref["path"]), -1)
                    if (isinstance(e1_ref, dict) and e1_ref.get("path"))
                    else -1
                )
                e2 = (
                    effect_to_idx.get(norm_effect_path(e2_ref["path"]), -1)
                    if (isinstance(e2_ref, dict) and e2_ref.get("path"))
                    else -1
                )
                erows.append([mid, e1, e2])
            if erows:
                effect_types[str(et)] = erows

        foot_tables.append(
            {
                "path": frow["path"],
                "sound_types": sound_types,
                "effect_types": effect_types,
            }
        )

    # Compact projectile table aligned 1:1 with impact_materials.py / sandbox_data.json.
    projectiles_table = []
    for p in payload["projectiles"]:
        det_effects = []
        for field in (
            "detonation_started",
            "detonation_effect_ground",
            "detonation_effect_airborne",
            "super_detonation",
        ):
            ei = p[field]
            if ei >= 0 and ei not in det_effects:
                det_effects.append(ei)
        imp_effects = []
        for field in ("impact_effect", "object_impact_effect"):
            ei = p[field]
            if ei >= 0 and ei not in imp_effects:
                imp_effects.append(ei)
        responses = [[int(r[2]), int(r[1])] for r in p["responses"]]
        projectiles_table.append(
            {
                "path": p["path"],
                "foot": p["foot"],
                "impact_effects": imp_effects,
                "detonation_effects": det_effects,
                "responses": responses,
            }
        )

    # Compact materials table (245 entries) with parent index and resolved sweetener_small group key.
    materials_table = [
        {
            "name": m["name"],
            "parent": m["parent"],
            "sweetener_small": keys_by_tag.get(sw_small_by_mat[i]) if sw_small_by_mat[i] else None,
        }
        for i, m in enumerate(mats)
    ]

    # Purely tag-derived unambiguous effect-path fallback (when caller omits projectile & material).
    eff_sound_candidates = defaultdict(set)
    for p in payload["projectiles"]:
        fi = p["foot"]
        if fi < 0:
            continue
        ft = parsed_foots[fi]
        for mid in all_level_mats:
            er = _find_foot_row(ft, "effects", 15, mid, mats)
            sr = _find_foot_row(ft, "sounds", 15, mid, mats)
            if not er:
                continue
            eref = er.get("tag (effect or sound)")
            if not isinstance(eref, dict) or not eref.get("path"):
                continue
            ep_norm = norm_effect_path(eref["path"])
            cues = []
            if sr:
                p_ref = sr.get("tag (effect or sound)")
                s_ref = sr.get("secondary tag (effect or sound)")
                if isinstance(p_ref, dict) and p_ref.get("path"):
                    k1 = keys_by_tag.get(norm_tag(p_ref["path"]))
                    if k1:
                        cues.append(k1)
                if int(sr.get("sweetener mode", 0)) == 1 and materials_table[mid]["sweetener_small"]:
                    cues.append(materials_table[mid]["sweetener_small"])
                if isinstance(s_ref, dict) and s_ref.get("path"):
                    k2 = keys_by_tag.get(norm_tag(s_ref["path"]))
                    if k2:
                        cues.append(k2)
            eff_sound_candidates[ep_norm].add(tuple(cues))

    unambiguous_effect_sounds = {
        ep: list(next(iter(cands)))
        for ep, cands in sorted(eff_sound_candidates.items())
        if len(cands) == 1 and len(next(iter(cands))) > 0
    }

    total_kb = sum((OUT / c["file"]).stat().st_size for c in clips.values()) / 1024.0
    manifest = {
        "schema_version": 1,
        "base_url": "/assets/impact_audio/",
        "source_bank": "halo3/fmod/pc/sfx.fsb",
        "source_impact_materials": "web/assets/impact_materials.json",
        "water_material": payload["water_material"],
        "clips": clips,
        "groups": groups,
        "external_keys": dict(sorted(external_keys.items())),
        "shared_impulses": shared_impulses,
        # Index 0 means NONE in SurfaceHit. All other handles must resolve.
        "impulses": [None] + [keys_by_tag.get(norm_tag(path)) for path in im_manifest["sounds"]],
        "keys_by_tag": dict(sorted(keys_by_tag.items())),
        "materials": materials_table,
        "projectiles": projectiles_table,
        "material_effects": foot_tables,
        "effect_paths": effect_paths,
        "effects": effects_table,
        "unambiguous_effect_sounds": unambiguous_effect_sounds,
        "level_materials": level_materials,
        "audit": {
            "total_manifest_effects": len(effect_paths),
            "effects_with_embedded_sound": len(effects_table),
            "effects_without_embedded_sound": effects_without_embedded_sound,
            "null_foot_sound_entries": null_foot_sound_entries,
            "jpt_null_sounds": jpt_null_sounds,
            "total_sound_tags_resolved": len(keys_by_tag),
            "new_groups": len(groups),
            "new_clips": len(clips),
            "reused_external_groups": len(external_keys),
            "reused_existing_clip_refs": reused_clip_refs,
            "deduped_fsb_refs": deduped_fsb_refs,
            "omitted_evidence": omitted_evidence,
            "total_ogg_kb": round(total_kb, 1),
        },
    }
    assert all(manifest["impulses"][1:]), "Unresolved material sound"
    _processed_playback(groups, shared_impulses, external_keys)
    compact(OUT / "manifest.json", manifest)
    # Omit the human-readable lookup and audit tables. Only the simulation
    # reads material rows. The browser gets the selected sound handles.
    compact(OUT / "runtime.json", {k: manifest[k] for k in (
        "schema_version", "base_url", "clips", "groups", "impulses", "effects", "shared_impulses",
    )})
    manifest_kb = (OUT / "manifest.json").stat().st_size / 1024.0
    print(
        f"impact_audio: {len(groups)} new groups, {len(clips)} new clips ({total_kb:.1f} KB, "
        f"manifest {manifest_kb:.1f} KB), {len(external_keys)} reused groups, "
        f"{len(reused_clip_refs)} reused existing clips, {deduped_fsb_refs} deduped FSB refs, "
        f"{len(omitted_evidence)} omitted items documented"
    )


if __name__ == "__main__":
    build()
