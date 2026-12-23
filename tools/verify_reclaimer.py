"""Read-only measurements against the supplied 1080p PC recordings.

Run scripts/verify_framing.mjs and scripts/verify_hud_view.mjs first. The
screenshots exercise the full GPU path. Projected marker coordinates cover
every sample of the idle animation, including the samples between stills.
"""

import argparse
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image
from stage import ROOT

DEFAULT = ROOT / "runs"
VIEW = re.compile(
    rb"ViewCamera \{ field_of_view: ([\d.]+), near: ([\d.]+), far: ([\d.]+) \}"
)


def frame_set(runs, name, first, last):
    return [runs / name / f"frame-{i:03d}.jpg" for i in range(first, last + 1)]


def load(paths):
    # Store a small set of regions. The runs have different background maps.
    boxes = {
        "sight": (1160, 523, 1450, 995),
        "shield": (740, 70, 1180, 145),
        "magazine": (1585, 104, 1836, 159),
        "aim": (912, 492, 1008, 706),
    }
    result = {k: [] for k in boxes}
    for path in paths:
        with Image.open(path) as image:
            assert image.size == (1920, 1080)
            for k, box in boxes.items():
                result[k].append(
                    np.array(image.crop(box).convert("RGB"), dtype=np.int16)
                )
    return result


def box_sum(a, n):
    h = n // 2
    ii = np.pad(a, ((h + 1, h), (h + 1, h))).cumsum(axis=0).cumsum(axis=1)
    return ii[n:, n:] + ii[:-n, :-n] - ii[:-n, n:] - ii[n:, :-n]


def sight(rgb):
    r, g, b = rgb.transpose(2, 0, 1)
    orange = (r > 185) & (g > 104) & (r > g + 14) & (g > b + 39)
    core = box_sum(orange, 13)
    # Reject larger orange areas in the scene. Select two isolated dots.
    scores = core - 0.65 * (box_sum(orange, 23) - core)
    best = None
    for separation in range(38, 45):
        pair = np.minimum(scores[:, :-separation], scores[:, separation:])
        y, x = np.unravel_index(np.argmax(pair), pair.shape)
        if not best or pair[y, x] > best[0]:
            best = pair[y, x], y, x, separation
    confidence, y, x, delta = best
    assert confidence >= 21, confidence
    # Use luminous pixel centroids, independent of the search window.
    centers = []
    for center in (x, x + delta):
        l, t = max(0, center - 8), max(0, y - 8)
        ys, xs = np.nonzero(orange[t : y + 9, l : center + 9])
        assert xs.size > 0
        centers.append([1160.5 + l + xs.mean(), 523.5 + t + ys.mean()])
    return np.mean(centers, axis=0)


def masked_bounds(images, min_col, min_row, x, y):
    r, g, b = np.median(images, axis=0).transpose(2, 0, 1)
    active = (g > r + 23) & (b > g + 17) & (b > r + 63) & (b > 155)
    cols = np.flatnonzero(active.sum(axis=0) >= min_col)
    rows = np.flatnonzero(active.sum(axis=1) >= min_row)
    return np.array([x + cols[0], y + rows[0], x + cols[-1], y + rows[-1]])


def ring(images):
    # Find the center and radius with the strongest annular response. The
    # sight has four inward ticks, so the circumference is more robust than
    # a rectangle around all blue pixels (the background also has blue).
    rgb = np.median(images, axis=0)
    r, g, b = rgb.transpose(2, 0, 1)
    active = (b > 224) & (b > g + 29) & (g > r + 50) & (r < 157)
    theta = np.arange(128) * np.pi / 64
    radii = np.arange(14, 43, 0.25)
    xs = np.floor(48 + radii[:, None] * np.cos(theta)).astype(int)
    dys = np.floor(radii[:, None] * np.sin(theta)).astype(int)
    best = []
    for y in range(43, len(active) - 43):
        hits = active[y + dys, xs].mean(axis=1)
        score = hits - np.roll(hits, 16) * 0.4 - np.roll(hits, -16) * 0.4
        best.append((score.max(), y, hits, score))
    confidence, row, hits, score = max(best, key=lambda k: k[0])
    assert confidence > 0.65, confidence
    ring = (hits > 0.6) & (np.abs(radii - radii[np.argmax(score)]) < 4)
    return np.array([492 + row, 2 * radii[ring].mean()])


def fit_cycle(samples, timestamps, measured):
    # The in-game frame clock is unavailable for these JPGs. Compare their
    # observed intervals at the authored frame rate, fitting only the initial
    # phase. No per-frame registration or translation is allowed.
    n = len(samples)
    lookup = (np.arange(0, n, 0.125)[:, None] + timestamps[None, :]) % n
    i = lookup.astype(np.int32)
    trajectory = samples[i] + (lookup - i)[:, :, None] * (
        samples[(i + 1) % n] - samples[i]
    )
    errors = np.sqrt(np.mean((trajectory - measured) ** 2, axis=(1, 2)))
    return float(errors.min())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=Path, default=DEFAULT)
    runs = parser.parse_args().runs
    poses = json.loads((ROOT / "framing/pose.json").read_text())
    cameras = [
        v
        for log in runs.glob("*/host.log")
        for v in [VIEW.search(log.read_bytes())]
        if v
    ]
    values = np.array([list(map(float, v.groups())) for v in cameras])
    assert len(values) > 0
    names = {"af_emission": (10, 16), "arc_release": (5, 17), "af_faces_orig": (10, 37)}
    static = []
    for name, bounds in names.items():
        assert json.loads((runs / name / "final-settings.json").read_text())[
            "centered_crosshair"
        ]
        paths = frame_set(runs, name, *bounds)
        static.append((paths, load(paths)))
    centered = load(
        frame_set(runs, "arc_timing_checks", 6, 23) + static[0][0] + static[1][0]
    )
    lowered = load(
        frame_set(runs, "playgates", 23, 28) + frame_set(runs, "playreverse", 26, 30)
    )
    report = {"camera_records": len(values), "views": []}
    for view in poses["views"]:
        center = view["centered"]
        assert np.allclose(values, [view["world"], 1 / 128, 10240], rtol=1e-6)
        path = ROOT / "presentation" / f"calibration-magnum-{int(center)}.png"
        rendered = load([path])
        observed = centered if center else lowered
        sight_gpu = sight(rendered["sight"][0])
        sights = np.array(view["samples"])
        assert len(sights) == poses["frames"]
        assert np.abs(sight_gpu - sights.mean(axis=0)).max() < 11
        ref = ring(observed["aim"])
        web = ring(rendered["aim"])
        assert abs(ref[1] - web[1]) < 2, (ref, web)
        assert abs(ref[0] - web[0]) <= (1 if center else 5), (ref, web)
        mag = [
            masked_bounds(d["magazine"], 8, 23, 1585, 104) for d in (observed, rendered)
        ]
        assert np.abs(mag[0] - mag[1]).max() <= 2, mag
        ref_data = (
            np.vstack([np.array([sight(a) for a in d["sight"]]) for _, d in static])
            if center
            else np.array([sight(a) for a in lowered["sight"][:6]])
        )
        assert np.abs(np.median(ref_data, axis=0) - np.median(sights, axis=0)).max() < 7
        entry = {
            "centered": center,
            "aim_ref": ref.tolist(),
            "aim_web": web.tolist(),
            "median_ref": np.median(ref_data, axis=0).tolist(),
            "median_web": np.median(sights, axis=0).tolist(),
            "gpu_sights": sight_gpu.tolist(),
            "ammo": [a.tolist() for a in mag],
        }
        if center:
            shield = [
                masked_bounds(d["shield"], 6, 180, 740, 70)
                for d in (observed, rendered)
            ]
            assert np.abs(shield[0] - shield[1]).max() <= 6, shield
            assert np.abs(shield[0][::2] - shield[1][::2]).max() <= 1, shield
            assert np.abs(np.ptp(ref_data, axis=0) - np.ptp(sights, axis=0)).max() < 2
            rms = []
            for paths, d in static:
                ts = np.array([p.stat().st_mtime for p in paths])
                measured = np.array([sight(a) for a in d["sight"]])
                rms.append(fit_cycle(sights, (ts - ts[0]) * poses["fps"], measured))
            assert np.mean(rms) < 3.0 and max(rms) < 4, (rms, paths)
            entry.update(
                shield=[a.tolist() for a in shield],
                rms=rms,
                swing_ref=np.ptp(ref_data, axis=0).tolist(),
                swing_web=np.ptp(sights, axis=0).tolist(),
            )
        report["views"].append(entry)
        print(json.dumps(entry))
    (ROOT / "framing/report.json").write_text(json.dumps(report, indent=2))
    print(
        "PC comparison passed",
        len(values),
        "camera records",
        poses["frames"],
        "idle frames",
    )


if __name__ == "__main__":
    main()
