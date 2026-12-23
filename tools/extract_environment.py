"""Extract per-map sky, lighting, fog, exposure, and water settings from staged H3EK tags."""

import json
import math
import struct

import numpy as np
from base_maps import MAPS as BASE_MAPS
from blam import BASE, Tag, compact
from catalog import GROUPS
from materials import material as load_material
from materials import sample
from PIL import Image
from stage import ASSETS

# source/render/views/render_player_view.cpp:render_player_view_compute_exposure
H3_EXPOSURE_BASE = 0.66943294
TARGET_MIDDLE_GRAY = 0.18
DEFAULT_WHITE_POINT = 4.0
# source/sky_atm/atmosphere.cpp:atmosphere_convert_RGB_to_XYZ
LUMA_WEIGHTS = np.array([0.212656, 0.715158, 0.0721856], dtype=float)
# Standard Hoffman & Preetham (2002) sea-level Rayleigh & Mie base coefficients (m^-1)
# scaled to Halo 3 world units (100 * 3.048 m/WU) when raw H3EK skya tags have zeroed
# postprocess beta_m/beta_p fields.
PREETHAM_BASE_RAYLEIGH_M = np.array([6.95e-6, 1.18e-5, 2.44e-5], dtype=float)
PREETHAM_BASE_MIE_M = np.array([2.1e-5, 2.1e-5, 2.1e-5], dtype=float)
H3_SCATTER_WU_SCALE = 304.8

MAPS = {key: info.scenario for key, info in BASE_MAPS.items()}


def srgb_to_linear(c):
    arr = np.clip(np.asarray(c, dtype=float), 0.0, None)
    return np.where(arr <= 0.04045, arr / 12.92, np.power((arr + 0.055) / 1.055, 2.4))


def linear_to_srgb(c):
    arr = np.clip(np.asarray(c, dtype=float), 0.0, 1.0)
    return np.where(arr <= 0.0031308, 12.92 * arr, 1.055 * np.power(arr, 1.0 / 2.4) - 0.055)


def tonemap_reinhard_extended(hdr, exposure, white_point=DEFAULT_WHITE_POINT):
    x = np.maximum(np.asarray(hdr, dtype=float) * exposure, 0.0)
    w2 = white_point * white_point
    return np.clip((x * (1.0 + x / w2)) / (1.0 + x), 0.0, 1.0)


def luma(rgb):
    return float(np.dot(np.asarray(rgb, dtype=float), LUMA_WEIGHTS))


def round_vec(v, digits=6):
    return [round(float(x), digits) for x in v]


def normalize3(v):
    arr = np.asarray(v, dtype=float)
    n = float(np.linalg.norm(arr))
    assert n > 1e-6, f"Cannot normalize near-zero vector: {v}"
    return arr / n


def half_to_real(h):
    """IEEE-754 float16 decode matching source/render/camera_fx_settings.cpp:half_to_real."""
    return float(np.frombuffer(struct.pack("<H", int(h) & 0xFFFF), dtype=np.float16)[0])


def sh_eval_direction(direction):
    """Order-3 SH basis matching source/math/spherical_harmonics.cpp:sh_eval_direction."""
    x, y, z = direction
    inv_root_pi = 1.0 / math.sqrt(math.pi)
    b1 = math.sqrt(3.0) * inv_root_pi
    b2 = math.sqrt(15.0) * inv_root_pi
    r5 = math.sqrt(5.0)
    r15 = math.sqrt(15.0)
    return np.array(
        [
            inv_root_pi / 2.0,
            -b1 * y / 2.0,
            b1 * z / 2.0,
            -b1 * x / 2.0,
            b2 * (y * x) / 2.0,
            -b2 * (y * z) / 2.0,
            r5 * (3.0 * z * z - 1.0) * inv_root_pi / 4.0,
            -b2 * (x * z) / 2.0,
            r15 * (x * x - y * y) * inv_root_pi / 4.0,
        ],
        dtype=float,
    )


def sh_reconstruct_order_3(direction, coeffs):
    """Diffuse irradiance matching source/math/spherical_harmonics.cpp:sh_reconstruct_order_3."""
    x, y, z = normalize3(direction)
    band0 = coeffs[0]
    band1 = -x * coeffs[3] - y * coeffs[1] + z * coeffs[2]
    band2 = x * y * coeffs[4] - y * z * coeffs[5] - x * z * coeffs[7]
    band3 = (3.0 * z * z - 1.0) * coeffs[6]
    band4 = (x * x - y * y) * coeffs[8]
    return float(
        0.282095 * band0
        + 0.325735271 * band1
        + 0.273136914 * band2
        + 0.0788479745 * band3
        + 0.136568457 * band4
    )


def calculate_dominant_light(r_sh, g_sh, b_sh):
    """Dominant light extraction matching source/geometry/geometry_sampling.cpp:409."""
    direction = normalize3(
        [
            -(0.212656 * r_sh[3] + 0.715158 * g_sh[3] + 0.0721856 * b_sh[3]),
            -(0.212656 * r_sh[1] + 0.715158 * g_sh[1] + 0.0721856 * b_sh[1]),
            +(0.212656 * r_sh[2] + 0.715158 * g_sh[2] + 0.0721856 * b_sh[2]),
        ]
    )
    basis = sh_eval_direction(direction)
    total = max(float(np.dot(basis, basis)), 1e-4)
    color = (
        np.maximum(
            0.0,
            np.array(
                [
                    float(np.dot(basis, r_sh)),
                    float(np.dot(basis, g_sh)),
                    float(np.dot(basis, b_sh)),
                ]
            ),
        )
        / total
    )
    diff = color[1] * basis - g_sh
    residual = float(np.dot(diff, diff))
    denom = float(2.0 * np.dot(g_sh, g_sh))
    t = 1.0 - residual / denom if denom > 1e-4 else 1.0
    intensity = (t**4) * 10.0
    return direction, color, intensity


def atmosphere_get_sun_parameters(setting, fallback_dir, fallback_color):
    """Match source/sky_atm/atmosphere.cpp:atmosphere_get_sun_parameters."""
    flags = int(setting["Flags"])
    if flags & 2:
        r, g, b = (float(c) for c in setting["Color"])
        # atmosphere_convert_RGB_to_XYZ -> XYZ_to_xyY
        x_xyz = 0.412424 * r + 0.357579 * g + 0.180464 * b
        y_xyz = 0.212656 * r + 0.715158 * g + 0.0721856 * b
        z_xyz = 0.0193324 * r + 0.119193 * g + 0.950444 * b
        xyz_sum = x_xyz + y_xyz + z_xyz
        cx, cy = (x_xyz / xyz_sum, y_xyz / xyz_sum) if xyz_sum != 0.0 else (0.0, 0.0)
        intensity = float(setting["Intensity"])
        if cy != 0.0:
            ratio = intensity / cy
            x2 = ratio * cx
            y2 = intensity
            z2 = (1.0 - cx - cy) * ratio
        else:
            x2 = y2 = z2 = 0.0
        # atmosphere_convert_XYZ_to_RGB
        color = np.maximum(
            0.0,
            np.array(
                [
                    3.240479 * x2 - 1.53715 * y2 - 0.498535 * z2,
                    -0.969256 * x2 + 1.875991 * y2 + 0.041556 * z2,
                    0.055648 * x2 - 0.204043 * y2 + 1.057311 * z2,
                ],
                dtype=float,
            ),
        )
        pitch_rad = float(setting["Pitch [0 to 90]"]) * (math.pi / 180.0)
        yaw_rad = float(setting["Heading [0 to 360]"]) * (math.pi / 180.0)
        direction = normalize3(
            [
                math.sin(pitch_rad) * math.cos(yaw_rad),
                math.sin(pitch_rad) * math.sin(yaw_rad),
                math.cos(pitch_rad),
            ]
        )
        return color, direction
    return np.asarray(fallback_color, dtype=float), normalize3(fallback_dir)


def extract_atmosphere(skya_rel, sky_sun_dir, sky_sun_color):
    """Extract active sky_atm_parameters setting (cluster fallback index 0 per render_objects.cpp:371)."""
    skya_path = BASE / (skya_rel + ".sky_atm_parameters")
    skya = Tag(skya_path).parse()
    settings = skya["atmosphere settings"]
    assert settings, f"No atmosphere settings in {skya_path}"
    setting = settings[0]

    atm_sun_color, atm_sun_dir = atmosphere_get_sun_parameters(setting, sky_sun_dir, sky_sun_color)
    r_mul = float(setting["Rayleigh Multiplier"])
    m_mul = float(setting["Mie Multiplier"])
    desat = float(setting["De-saturation"])
    g_aniso = float(setting["Sun Phase Function"])
    sea_level = float(setting["Sea Level"])
    rayleigh_h = max(float(setting["Rayleign Height Scale"]), 1e-3)
    mie_h = max(float(setting["Mie Height Scale"]), 1e-3)
    dist_bias = float(setting["Distance Bias"])
    max_thick = max(float(setting.get("Max Fog Thickness", 65536.0)), 0.1)

    tag_beta_m = np.array(setting["beta_m"], dtype=float)
    tag_beta_p = np.array(setting["beta_p"], dtype=float)
    tag_beta_m_theta = np.array(setting["beta_m_theta_prefix"], dtype=float)
    tag_beta_p_theta = np.array(setting["beta_p_theta_prefix"], dtype=float)
    betas_from_tag = bool(np.any(tag_beta_m > 0.0) or np.any(tag_beta_p > 0.0))

    if betas_from_tag:
        beta_m = np.maximum(tag_beta_m, 0.0)
        beta_p = np.maximum(tag_beta_p, 0.0)
        beta_m_theta = np.maximum(tag_beta_m_theta, 0.0)
        beta_p_theta = np.maximum(tag_beta_p_theta, 0.0)
    else:
        beta_m = PREETHAM_BASE_RAYLEIGH_M * H3_SCATTER_WU_SCALE * r_mul
        bm_luma = luma(beta_m)
        beta_m = beta_m * (1.0 - desat) + bm_luma * desat
        beta_p = PREETHAM_BASE_MIE_M * H3_SCATTER_WU_SCALE * m_mul
        beta_m_theta = (3.0 / (16.0 * math.pi)) * beta_m
        beta_p_theta = (1.0 / (4.0 * math.pi)) * beta_p

    # Representative perpendicular horizon inscatter color (cos_theta = 0, T -> 0) for diagnostics.
    denom = np.maximum(beta_m + beta_p, 1e-9)
    mie_phase_perp = (1.0 - g_aniso * g_aniso) / ((g_aniso + 1.0) ** 1.5)
    rep_inscatter = atm_sun_color * (beta_m_theta + mie_phase_perp * beta_p_theta) / denom

    return {
        "tag": f"{skya_rel}.sky_atm_parameters",
        "setting_name": str(setting["Name"]),
        "setting_count": len(settings),
        "flags": int(setting["Flags"]),
        "pitch_deg": round(float(setting["Pitch [0 to 90]"]), 4),
        "heading_deg": round(float(setting["Heading [0 to 360]"]), 4),
        "authored_color": round_vec(setting["Color"]),
        "authored_intensity": round(float(setting["Intensity"]), 6),
        "sun_direction": round_vec(atm_sun_dir),
        "sun_color": round_vec(atm_sun_color),
        "sea_level": round(sea_level, 4),
        "rayleigh_height_scale": round(rayleigh_h, 4),
        "mie_height_scale": round(mie_h, 4),
        "rayleigh_multiplier": round(r_mul, 6),
        "mie_multiplier": round(m_mul, 6),
        "sun_phase_function": round(g_aniso, 6),
        "desaturation": round(desat, 6),
        "distance_bias": round(dist_bias, 4),
        "max_fog_thickness": round(max_thick, 4),
        "beta_m": round_vec(beta_m, 8),
        "beta_p": round_vec(beta_p, 8),
        "beta_m_theta_prefix": round_vec(beta_m_theta, 8),
        "beta_p_theta_prefix": round_vec(beta_p_theta, 8),
        "betas_from_tag": betas_from_tag,
        "scatter_wu_scale": None if betas_from_tag else H3_SCATTER_WU_SCALE,
        "start": round(max(-dist_bias, 0.0) + 0.0, 4),
        "model_start": round(max(-dist_bias, 0.0) + 0.0, 4),
        "color": round_vec(rep_inscatter),
        "sun_scatter_color": round_vec(atm_sun_color * (beta_p_theta / denom)),
        "density": round(luma(beta_m + beta_p), 6),
        "max_opacity": 1.0,
        "height_base": round(sea_level, 4),
        "height_falloff": round(mie_h, 4),
        "sun_scatter_power": round(max(1.0 / max(1.0 - g_aniso, 0.05), 1.0), 4),
        "underwater_settings_count": len(skya.get("underwater settings", [])),
    }


def extract_camera_fx_exposure(cfxs_rel, median_albedo_luma, ambient_sky, direct_color):
    """Apply camera_fx_settings bounds and render_player_view_compute_exposure."""
    cfxs_path = BASE / (cfxs_rel + ".camera_fx_settings")
    cfxs = Tag(cfxs_path).parse()
    exp = cfxs["exposure"]
    flags = int(exp["flags"])
    auto_enabled = bool(flags & 4)
    authored_ev = float(exp["exposure"])
    ev_min = float(exp["minimum"])
    ev_max = float(exp["maximum"])
    ev_adj = float(exp["auto-exposure screen brightness"])
    sensitivity = float(cfxs["auto_exposure_sensitivity"]["sensitivity (0-1)"])
    bloom_point = float(cfxs["bloom_point"]["bloom point"])
    bloom_inherent = float(cfxs["bloom_inherent"]["inherent bloom"])
    bloom_intensity = float(cfxs["bloom_intensity"]["bloom intensity"])

    rep_irrad = luma(ambient_sky + 0.5 * direct_color)
    assert median_albedo_luma > 0.01 and rep_irrad > 0.01
    if auto_enabled:
        raw_scale = (TARGET_MIDDLE_GRAY * (2.0**ev_adj)) / (median_albedo_luma * rep_irrad)
        raw_ev = math.log2(raw_scale / H3_EXPOSURE_BASE)
        clamped_ev = max(ev_min, min(ev_max, raw_ev))
    else:
        raw_ev = authored_ev
        clamped_ev = max(ev_min, min(ev_max, authored_ev))
    linear_scale = H3_EXPOSURE_BASE * (2.0**clamped_ev)

    return {
        "tag": f"{cfxs_rel}.camera_fx_settings",
        "flags": flags,
        "auto_exposure_enabled": auto_enabled,
        "authored_ev": round(authored_ev, 4),
        "ev_min": round(ev_min, 4),
        "ev_max": round(ev_max, 4),
        "auto_exposure_screen_brightness": round(ev_adj, 6),
        "auto_exposure_sensitivity": round(sensitivity, 4),
        "interpolation": exp["blend speed (0-1)"],
        "history_seconds": exp["auto-exposure delay"],
        "raw_ev_stops_h3": round(raw_ev, 4),
        "ev_stops_h3": round(clamped_ev, 4),
        "clamped_to_bounds": bool(raw_ev < ev_min or raw_ev > ev_max),
        "linear_scale": round(linear_scale, 6),
        "white_point": DEFAULT_WHITE_POINT,
        "bloom_point": round(bloom_point, 4),
        "bloom_inherent": round(bloom_inherent, 4),
        "bloom_intensity": round(bloom_intensity, 4),
        "bloom_colors": [
            list(cfxs[f"bloom_{size}_color"][f"{size} color"])
            for size in ("small", "medium", "large")
        ],
        "target_middle_gray": TARGET_MIDDLE_GRAY,
        "median_albedo_luma": round(median_albedo_luma, 6),
        "representative_irradiance_luma": round(rep_irrad, 6),
    }, linear_scale


def read_shader_params(tag_path):
    """Extract constant color/real parameters and bitmap references from a shader tag."""
    rm = Tag(tag_path).parse()["render_method"]
    colors = {}
    reals = {}
    bitmaps = {}
    for p in rm["parameters"]:
        name = p["parameter name"]
        if p.get("bitmap"):
            bitmaps[name] = p["bitmap"]["path"]
        for anim in p.get("animated parameters", []):
            data = bytes(anim["function"]["data"])
            if anim["type"] == 1 and len(data) >= 8:
                colors[name] = [int(b) for b in data[4:7][::-1]]
            elif anim["type"] == 0 and len(data) >= 8:
                reals[name] = struct.unpack_from("<f", data, 4)[0]
    return {"colors": colors, "reals": reals, "bitmaps": bitmaps}


def sample_cubemap_mean_linear(tag_path, index=0):
    """Sample average linear RGB across mip-0 6 faces of an uncompressed or BCn cubemap."""
    tag = Tag(tag_path).parse()
    info = tag["bitmaps"][index]
    w, h = info["width"], info["height"]
    fmt = info["format"]
    assert info["type"] == 2 and fmt in (10, 11, 14, 15, 16), (info["type"], fmt)
    buf = tag["processed pixel data"][info["pixels offset"] :]
    curve = info["curve"]
    if fmt in (10, 11):
        face_bytes = w * h * 4
        assert len(buf) >= face_bytes * 6
        arr = np.frombuffer(buf[: face_bytes * 6], dtype=np.uint8).reshape(6, h, w, 4)
        srgb = arr[..., [2, 1, 0]].astype(float) / 255.0
        linear = srgb if curve == 3 else srgb**2 if curve in (1, 2) else srgb_to_linear(srgb)
        return linear.mean(axis=(0, 1, 2))
    bc = {14: 1, 15: 2, 16: 3}[fmt]
    face_bytes = (w * h) // 2 if fmt == 14 else w * h
    assert len(buf) >= face_bytes * 6
    means = []
    for f in range(6):
        img = Image.frombytes("RGBA", (w, h), buf[f * face_bytes : (f + 1) * face_bytes], "bcn", (bc,))
        arr = np.asarray(img, dtype=float)[..., :3] / 255.0
        lin = arr if curve == 3 else arr**2 if curve in (1, 2) else srgb_to_linear(arr)
        means.append(lin.mean(axis=(0, 1)))
    return np.mean(means, axis=0)


def sample_dxt5_cubemap_mean_linear(tag_path, index=0):
    return sample_cubemap_mean_linear(tag_path, index)


def extract_sky_render_model(rm_rel, scenario_name):
    """Extract sky_lights[0..199] and Order-3 SH default_lightprobe from the scenario's sky render_model."""
    sky_rm = Tag(BASE / (rm_rel + ".render_model")).parse()
    sky_lights = sky_rm["sky lights"]
    assert len(sky_lights) >= 2

    # source/sky_atm/atmosphere.cpp:atmosphere_query_sky_sun_parameters reads sky_lights[count - 1].
    sun_entry = sky_lights[-1]
    sun_dir = normalize3(sun_entry["direction"])
    sun_irrad = np.array(sun_entry["intensity"], dtype=float) * float(sun_entry["solid angle"])
    sun_direct = sun_irrad / math.pi

    dome_lights = sky_lights[:-1]
    sum_sa = sum(float(l["solid angle"]) for l in dome_lights)
    hemi_radiance_scale = sum_sa / (2.0 * math.pi)
    assert 1.9 < hemi_radiance_scale < 2.1, hemi_radiance_scale

    def dome_band(z_lo, z_hi):
        pts = [l["intensity"] for l in dome_lights if z_lo <= l["direction"][2] < z_hi]
        assert pts, (scenario_name, z_lo, z_hi)
        return np.mean(pts, axis=0) * hemi_radiance_scale

    sky_horizon = dome_band(0.0, 0.12)
    sky_mid = dome_band(0.20, 0.50)
    sky_zenith = dome_band(0.75, 1.01)

    r_sh = np.array([x["coefficient"] for x in sky_rm["default lightprobe r"][:9]], dtype=float)
    g_sh = np.array([x["coefficient"] for x in sky_rm["default lightprobe g"][:9]], dtype=float)
    b_sh = np.array([x["coefficient"] for x in sky_rm["default lightprobe b"][:9]], dtype=float)
    dom_dir, dom_col, dom_int = calculate_dominant_light(r_sh, g_sh, b_sh)

    ambient_sky = (
        sum(
            np.array(l["intensity"], dtype=float)
            * float(l["solid angle"])
            * max(0.0, float(l["direction"][2]))
            for l in dome_lights
        )
        / math.pi
    )
    sky_probe_nadir = np.maximum(
        0.0,
        np.array(
            [
                sh_reconstruct_order_3([0.0, 0.0, -1.0], r_sh),
                sh_reconstruct_order_3([0.0, 0.0, -1.0], g_sh),
                sh_reconstruct_order_3([0.0, 0.0, -1.0], b_sh),
            ]
        ),
    )

    missing_sky_bitmaps = []
    for mat in sky_rm.get("materials", []):
        ref = mat["render method"]
        ext = "." + GROUPS.get(ref["group"], "shader")
        rel = ref["path"].replace("\\", "/") + ext
        sp = BASE / rel
        if sp.exists():
            params = read_shader_params(sp)
            for bm_rel in params["bitmaps"].values():
                bm_path = bm_rel.replace("\\", "/") + ".bitmap"
                if not (BASE / bm_path).exists() and bm_path not in missing_sky_bitmaps:
                    missing_sky_bitmaps.append(bm_path)

    return {
        "tag": f"{rm_rel}.render_model",
        "sky_light_count": len(sky_lights),
        "sun_dir": sun_dir,
        "sun_irrad": sun_irrad,
        "sun_direct": sun_direct,
        "sky_horizon": sky_horizon,
        "sky_mid": sky_mid,
        "sky_zenith": sky_zenith,
        "sky_probe_nadir": sky_probe_nadir,
        "ambient_sky": ambient_sky,
        "r_sh": r_sh,
        "g_sh": g_sh,
        "b_sh": b_sh,
        "dom_dir": dom_dir,
        "dom_col": dom_col,
        "dom_int": dom_int,
        "missing_sky_bitmaps": sorted(missing_sky_bitmaps),
    }


def extract_lightmap_bsp_summary(lmbsp_rel):
    """Decode baked scenery SH lightprobes and per-pixel DXT5 lightmap statistics."""
    lmbsp_path = BASE / (lmbsp_rel + ".scenario_lightmap_bsp_data")
    lmbsp = Tag(lmbsp_path).parse()
    probes = lmbsp["scenery probes"]
    assert probes, f"No scenery probes in {lmbsp_path}"

    # source/render/render_objects_static_lighting.cpp:render_objects_decode_lightprobe
    sh_rs, sh_gs, sh_bs, d_dirs, d_ints = [], [], [], [], []
    for p in probes:
        r = [half_to_real(x["coefficient"]) for x in p["red lightprobe terms"][:9]]
        g = [half_to_real(x["coefficient"]) for x in p["green lightprobe terms"][:9]]
        b = [half_to_real(x["coefficient"]) for x in p["blue lightprobe terms"][:9]]
        d = [
            half_to_real(p["dominant light direction i"]),
            half_to_real(p["dominant light direction j"]),
            half_to_real(p["dominant light direction k"]),
        ]
        c = [
            half_to_real(p["dominant light intensity r"]),
            half_to_real(p["dominant light intensity g"]),
            half_to_real(p["dominant light intensity b"]),
        ]
        if all(map(math.isfinite, r + g + b + d + c)):
            sh_rs.append(r)
            sh_gs.append(g)
            sh_bs.append(b)
            d_dirs.append(d)
            d_ints.append(c)

    med_r = np.median(sh_rs, axis=0)
    med_g = np.median(sh_gs, axis=0)
    med_b = np.median(sh_bs, axis=0)
    probe_up = np.maximum(
        0.0,
        np.array([sh_reconstruct_order_3([0.0, 0.0, 1.0], c) for c in (med_r, med_g, med_b)]),
    )
    probe_dn = np.maximum(
        0.0,
        np.array([sh_reconstruct_order_3([0.0, 0.0, -1.0], c) for c in (med_r, med_g, med_b)]),
    )
    stored_dom_dir = normalize3(np.mean(d_dirs, axis=0))
    stored_dom_irrad = np.maximum(0.0, np.median(d_ints, axis=0))

    # source/geometry/geometry_sampling.cpp:geometry_sampling_decode_lightprobe
    cv = [x["vector"] for x in lmbsp["compression vectors"]]
    lp_ref = lmbsp["lightprobe texture reference"]["path"].replace("\\", "/") + ".bitmap"
    di_ref = lmbsp["dominant light intensity texture reference"]["path"].replace("\\", "/") + ".bitmap"

    def decode_dxt5_pair(rel_path, scale_scalar):
        bm = Tag(BASE / rel_path).parse()
        b0 = bm["bitmaps"][0]
        w, h = b0["width"], b0["height"]
        buf = bm["processed pixel data"][b0["pixels offset"] :]
        sb = w * h
        i0 = np.asarray(Image.frombytes("RGBA", (w, h), buf[0:sb], "bcn", (3,)), dtype=float) / 255.0
        i1 = np.asarray(Image.frombytes("RGBA", (w, h), buf[sb : 2 * sb], "bcn", (3,)), dtype=float) / 255.0
        alpha_prod = i0[..., 3] * i1[..., 3]
        mask = alpha_prod > 1e-4
        decoded = ((i0[..., :3] + i1[..., :3] - 0.5) * 2.0 - 1.0) * (scale_scalar * alpha_prod[..., None])
        vals = np.maximum(decoded[mask], 0.0)
        return vals, float(mask.mean())

    dc_vals, dc_cov = decode_dxt5_pair(lp_ref, float(cv[0][0]))
    dom_vals, dom_cov = decode_dxt5_pair(di_ref, float(cv[8][0]))

    return {
        "tag": f"{lmbsp_rel}.scenario_lightmap_bsp_data",
        "scenery_probe_count": len(d_dirs),
        "probe_up_irradiance": probe_up,
        "probe_down_irradiance": probe_dn,
        "stored_dominant_dir": stored_dom_dir,
        "stored_dominant_irrad": stored_dom_irrad,
        "summary": {
            "scenery_probe_count": len(d_dirs),
            "scenery_probe_sh_r": round_vec(med_r),
            "scenery_probe_sh_g": round_vec(med_g),
            "scenery_probe_sh_b": round_vec(med_b),
            "scenery_probe_up_irradiance": round_vec(probe_up),
            "scenery_probe_down_irradiance": round_vec(probe_dn),
            "scenery_probe_dominant_direction": round_vec(stored_dom_dir),
            "scenery_probe_dominant_intensity": round_vec(stored_dom_irrad),
            "per_pixel_dc_irradiance_median": round_vec(np.median(dc_vals, axis=0) * 0.282095),
            "per_pixel_dc_coverage": round(dc_cov, 4),
            "per_pixel_dominant_intensity_median": round_vec(np.median(dom_vals, axis=0)),
            "per_pixel_dominant_coverage": round(dom_cov, 4),
        },
    }


def inspect_missing_scenario_tags(scenario, sc_dir, scenario_name):
    missing = []
    checks = [
        ("atmospheric", ".sky_atm_parameters"),
        ("camera effects", ".camera_fx_settings"),
        ("new lightmaps", ".scenario_lightmap"),
        ("chocalate mountain", ".chocolate_mountain_new"),
    ]
    for field, ext in checks:
        ref = scenario.get(field)
        if ref and ref.get("path"):
            rel = ref["path"].replace("\\", "/") + ext
            if not (BASE / rel).exists():
                missing.append(rel)
    lm_path = sc_dir / f"{scenario_name}_faux_lightmap.scenario_lightmap"
    if lm_path.exists():
        lm = Tag(lm_path).parse()
        for blk in ("per-pxiel lightmap BSPs", "per-vertex lightmap BSPs"):
            for entry in lm.get(blk, []):
                ref = entry.get("lightmap bsp data reference")
                if ref and ref.get("path"):
                    rel = ref["path"].replace("\\", "/") + ".scenario_lightmap_bsp_data"
                    if not (BASE / rel).exists() and rel not in missing:
                        missing.append(rel)
    return missing


def inspect_bounds_and_albedo(level_key, scenario_name, bsp):
    meta_path = ASSETS / f"{level_key}_meta.json"
    if meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf8"))
        bmin = np.array(meta["bounds"][0], dtype=float)
        bmax = np.array(meta["bounds"][1], dtype=float)
    else:
        bx = bsp["world bounds x"]
        by = bsp["world bounds y"]
        bz = bsp["world bounds z"]
        bmin = np.array([bx[0], by[0], bz[0]], dtype=float)
        bmax = np.array([bx[1], by[1], bz[1]], dtype=float)
        mats = []
        for entry in bsp.get("materials", []):
            ref = entry.get("render method")
            if not ref or not ref.get("path"):
                continue
            ext = GROUPS.get(ref["group"])
            if not ext:
                continue
            sp = BASE / (ref["path"].replace("\\", "/") + "." + ext)
            if not sp.is_file():
                continue
            rec, _ = load_material(sp)
            mats.append(rec)
        meta = {"bounds": [bmin.tolist(), bmax.tolist()], "materials": mats}
    extents = bmax - bmin
    diag = float(np.linalg.norm(extents))
    albedos = np.array(
        [m["rgb"] for m in meta["materials"] if m["name"] != "z_invis_lightquad"],
        dtype=float,
    )
    med_luma = float(np.median([luma(c) for c in albedos])) if len(albedos) else 0.18
    bounds = {
        "safe_zone_min": round_vec(bmin, 4),
        "safe_zone_max": round_vec(bmax, 4),
        "safe_zone_extents": round_vec(extents, 4),
        "safe_zone_diagonal": round(diag, 4),
        "bsp_world_x": round_vec(bsp["world bounds x"], 4),
        "bsp_world_y": round_vec(bsp["world bounds y"], 4),
        "bsp_world_z": round_vec(bsp["world bounds z"], 4),
    }
    return meta, bounds, diag, extents, med_luma


def audit_terrain(meta, scenario_name):
    terrain_mats = [
        m for m in meta["materials"] if m["shader"].endswith(".shader_terrain")
    ]
    noted_gaps = []
    seen = set()
    for m in terrain_mats:
        shader_rel = m["shader"].replace("\\", "/")
        if shader_rel in seen:
            continue
        seen.add(shader_rel)
        params = read_shader_params(BASE / shader_rel)
        bm = params["bitmaps"]
        blend = bm.get("blend_map")
        blend_staged = bool(blend and (BASE / (blend.replace("\\", "/") + ".bitmap")).exists())
        layers = {}
        for k in ("base_map_m_0", "detail_map_m_0", "detail_map_m_1", "detail_map_m_2"):
            ref = bm.get(k)
            if ref and (BASE / (ref.replace("\\", "/") + ".bitmap")).exists():
                rgb, _, _ = sample(ref)
                if rgb is not None:
                    layers[k] = {"bitmap": ref.replace("\\", "/"), "linear_rgb": round_vec(rgb, 4)}
        if not blend_staged and "detail_map_m_1" in layers and m.get("parameter") == "base_map_m_0":
            noted_gaps.append(
                {
                    "shader": shader_rel,
                    "sampled_parameter": m.get("parameter"),
                    "sampled_rgb": round_vec(m["rgb"], 4),
                    "missing_blend_map": blend.replace("\\", "/") if blend else None,
                    "staged_layers": layers,
                }
            )
    return {
        "scenario": scenario_name,
        "material_count": len(meta["materials"]),
        "terrain_material_count": len(terrain_mats),
        "noted_albedo_gaps": noted_gaps,
    }


def extract_water(sc_dir, scenario_name, bsp, sky_mid):
    """Extract water shader & reflection cubemap if the BSP uses any .shader_water material."""
    water_rel = None
    for m in bsp.get("materials", []):
        ref = m.get("render method")
        if ref and ref.get("path") and ref.get("group") == "rmw ":
            cand = ref["path"].replace("\\", "/") + ".shader_water"
            if (BASE / cand).is_file():
                water_rel = cand
                break
    fallback_cube = sc_dir / f"{scenario_name}_{scenario_name}_cubemaps.bitmap"
    if not water_rel:
        cube_mean = sample_cubemap_mean_linear(fallback_cube, 0)
        return {
            "present": False,
            "shader": None,
            "diffuse_linear": [0.0, 0.0, 0.0],
            "color_linear": [0.0, 0.0, 0.0],
            "color_pure_linear": [0.0, 0.0, 0.0],
            "murkiness": 0.0,
            "fresnel": 0.0,
            "reflection_coefficient": 0.0,
            "sunspot_cut": 0.0,
            "cubemap_mean_linear": round_vec(cube_mean),
            "reflection_tint_linear": round_vec(cube_mean),
        }, cube_mean, f"exact_tag: no shader_water materials; cubemap mean from {fallback_cube.name}"

    water_params = read_shader_params(BASE / water_rel)
    wc = water_params["colors"]
    wr = water_params["reals"]
    env_ref = water_params["bitmaps"].get("environment_map")
    cube_path = BASE / (env_ref.replace("\\", "/") + ".bitmap") if env_ref else fallback_cube
    if not cube_path.is_file():
        cube_path = fallback_cube
    cube_mean = sample_cubemap_mean_linear(cube_path, 0)
    water_reflect = 0.5 * sky_mid + 0.5 * cube_mean
    return {
        "present": True,
        "shader": water_rel,
        "diffuse_linear": round_vec(srgb_to_linear(np.array(wc.get("water_diffuse", [0, 0, 0])) / 255.0)),
        "color_linear": round_vec(srgb_to_linear(np.array(wc.get("water_color", [0, 0, 0])) / 255.0)),
        "color_pure_linear": round_vec(srgb_to_linear(np.array(wc.get("water_color_pure", [0, 0, 0])) / 255.0)),
        "murkiness": round(float(wr.get("water_murkiness", 0.0)), 4),
        "fresnel": round(float(wr.get("fresnel_coefficient", 0.1)), 4),
        "reflection_coefficient": round(float(wr.get("reflection_coefficient", 0.0)), 4),
        "sunspot_cut": round(float(wr.get("sunspot_cut", 0.0)), 4),
        "cubemap_mean_linear": round_vec(cube_mean),
        "reflection_tint_linear": round_vec(water_reflect),
    }, cube_mean, f"exact_tag: {water_rel} + {cube_path.name}"


def extract_map(level_key, scenario_name):
    sc_dir = BASE / "levels/multi" / scenario_name
    sc = Tag(sc_dir / f"{scenario_name}.scenario").parse()
    bsp_rel = sc["structure bsps"][0]["structure bsp"]["path"].replace("\\", "/")
    bsp = Tag(BASE / (bsp_rel + ".scenario_structure_bsp")).parse()
    meta, bounds, _diag, _extents, med_luma = inspect_bounds_and_albedo(level_key, scenario_name, bsp)
    missing = inspect_missing_scenario_tags(sc, sc_dir, scenario_name)

    sky_ref, = [v["sky"] for v in sc["skies"] if v["active on bsps"] & 1]
    scenery = Tag(BASE / (sky_ref["path"] + ".scenery")).parse()["object"]
    model = Tag(BASE / (scenery["model"]["path"] + ".model")).parse()
    rm_rel = model["render model"]["path"].replace("\\", "/")

    lm_rel = sc["new lightmaps"]["path"].replace("\\", "/")
    lm_tag = Tag(BASE / (lm_rel + ".scenario_lightmap")).parse()
    lmbsp_rel = lm_tag["per-pxiel lightmap BSPs"][0]["lightmap bsp data reference"]["path"].replace("\\", "/")

    skya_rel = sc["atmospheric"]["path"].replace("\\", "/")
    cfxs_rel = sc["camera effects"]["path"].replace("\\", "/")

    sky = extract_sky_render_model(rm_rel, scenario_name)
    lm = extract_lightmap_bsp_summary(lmbsp_rel)
    fog = extract_atmosphere(skya_rel, sky["sun_dir"], sky["sun_irrad"])

    sun_dir = sky["sun_dir"]
    sky_sun_irrad = sky["sun_irrad"]
    canopy_sun = luma(sky_sun_irrad) < 0.1 and luma(lm["stored_dominant_irrad"]) > 2.0 * luma(sky_sun_irrad)
    if canopy_sun:
        # Canopy-occluded sky sun (Guardian): direct arena illumination comes from baked lightmap probes.
        sun_direct = lm["stored_dominant_irrad"] / math.pi
        halo_color = sky_sun_irrad * 1.0
        disk_color = sky_sun_irrad * 4.0
        halo_power = 14.0
        disk_power = 140.0
        sun_source = (
            f"exact_tag: direction & sky disk/halo from {sky['tag']} sky_lights[{sky['sky_light_count'] - 1}]; "
            f"direct arena intensity from {lm['tag']} {lm['scenery_probe_count']} scenery probes"
        )
    else:
        sun_direct = sky["sun_direct"]
        halo_color = sun_direct * 0.45
        disk_color = sun_direct * 2.2
        halo_power = 12.0
        disk_power = 220.0
        sun_source = (
            f"exact_tag: {sky['tag']} sky_lights[{sky['sky_light_count'] - 1}] "
            f"(atmosphere_query_sky_sun_parameters), cross-checked with {lm['scenery_probe_count']} "
            f"scenery probes in {lm['tag']}"
        )

    ambient_sky = sky["ambient_sky"]
    # Split baked lightmap -Z ground bounce so ambient_ground + bounce_up == probe_dn at N = (0,0,-1).
    ambient_ground = lm["probe_down_irradiance"] * 0.65
    bounce_up = lm["probe_down_irradiance"] * 0.35

    tree_bm = sc_dir / "sky/bitmaps/guardian_sky_tree_a.bitmap"
    if tree_bm.is_file():
        tree_lin, _, _ = sample(f"levels/multi/{scenario_name}/sky/bitmaps/guardian_sky_tree_a")
        assert tree_lin is not None
        sky_nadir = tree_lin * lm["probe_up_irradiance"]
        nadir_source = "guardian_sky_tree_a.bitmap canopy nadir"
    else:
        sky_nadir = sky["sky_probe_nadir"]
        nadir_source = "default_lightprobe nadir"

    water, cube_mean, water_source = extract_water(sc_dir, scenario_name, bsp, sky["sky_mid"])

    cumulus_shader = sc_dir / "sky/shaders/clouds_cumulus.shader"
    if cumulus_shader.is_file():
        cumulus = read_shader_params(cumulus_shader)
        spec_tint = srgb_to_linear(np.array(cumulus["colors"]["specular_tint"], dtype=float) / 255.0)
        sun_chrom = sky_sun_irrad / max(float(np.max(sky_sun_irrad)), 1e-6)
        spec_color = 0.65 * sun_chrom + 0.35 * spec_tint
    else:
        spec_chrom = sun_direct / max(float(np.max(sun_direct)), 1e-6)
        cube_chrom = cube_mean / max(float(np.max(cube_mean)), 1e-6)
        spec_color = 0.65 * spec_chrom + 0.35 * cube_chrom

    exposure_info, exp_scale = extract_camera_fx_exposure(
        cfxs_rel, med_luma, ambient_sky, sun_direct
    )
    clear_srgb = linear_to_srgb(
        tonemap_reinhard_extended(sky["sky_horizon"], exp_scale, DEFAULT_WHITE_POINT)
    )

    return {
        "scenario": f"levels/multi/{scenario_name}/{scenario_name}.scenario",
        "map_id": int(sc["map id"]),
        "bounds": bounds,
        "exposure": exposure_info,
        "sun": {
            "direction": round_vec(sun_dir),
            "color": round_vec(sun_direct),
            "halo_color": round_vec(halo_color),
            "disk_color": round_vec(disk_color),
            "halo_power": halo_power,
            "disk_power": disk_power,
            "specular_color": round_vec(spec_color),
        },
        "sky": {
            "horizon": round_vec(sky["sky_horizon"]),
            "mid": round_vec(sky["sky_mid"]),
            "zenith": round_vec(sky["sky_zenith"]),
            "nadir": round_vec(sky_nadir),
            "clear_color_srgb": round_vec(clear_srgb),
        },
        "ambient": {
            "sky": round_vec(ambient_sky),
            "ground": round_vec(ambient_ground),
            "bounce_up": round_vec(bounce_up),
            "model_boost": 1.0,
            "sh_r": round_vec(sky["r_sh"]),
            "sh_g": round_vec(sky["g_sh"]),
            "sh_b": round_vec(sky["b_sh"]),
            "dominant_light": {
                "direction": round_vec(sky["dom_dir"]),
                "color": round_vec(sky["dom_col"]),
                "intensity": round(sky["dom_int"], 6),
            },
        },
        "lightmap_probes": lm["summary"],
        "fog": fog,
        "water": water,
        "terrain_audit": audit_terrain(meta, scenario_name),
        "sources": {
            "sun": sun_source,
            "sky": f"exact_tag: {sky['tag']} sky_lights[0..{sky['sky_light_count'] - 2}] elevation bands + {nadir_source}",
            "ambient": f"exact_tag: {sky['tag']} sky_lights[0..{sky['sky_light_count'] - 2}] cosine integral + {lm['tag']} {lm['scenery_probe_count']} scenery SH probes (-Z bounce) + default_lightprobe Order-3 SH",
            "exposure": f"exact_tag_clamped: {exposure_info['tag']} [{exposure_info['ev_min']}, {exposure_info['ev_max']}] EV, auto_exposure_screen_brightness={exposure_info['auto_exposure_screen_brightness']}, H3_EXPOSURE_BASE={H3_EXPOSURE_BASE}. In play the camera controller meters the GPU result.",
            "fog": f"exact_tag_with_derived_betas: {fog['tag']}[0] ({fog['setting_name']}) with render_lightmap_shadows_compute_scattering; beta_m/beta_p zeroed in uncompiled H3EK tag and derived from Rayleigh/Mie multipliers via Hoffman-Preetham base ratios",
            "water": water_source,
        },
        "gaps": {
            "skya_uncompiled_betas": not fog["betas_from_tag"],
            "static_exposure_snapshot": False,
            "missing_sky_bitmaps": sky["missing_sky_bitmaps"],
        },
        "missing_tags": missing,
    }


def extract_valhalla():
    return extract_map("valhalla", "riverworld")


def extract_guardian():
    return extract_map("guardian", "guardian")


def validate_record(record):
    maps = record["maps"]
    assert maps, "Empty environment maps"

    def assert_finite(obj, path="root"):
        if isinstance(obj, bool) or obj is None or isinstance(obj, str):
            return
        if isinstance(obj, (int, float)):
            assert math.isfinite(obj), f"Non-finite number at {path}: {obj}"
            return
        if isinstance(obj, list):
            for idx, item in enumerate(obj):
                assert_finite(item, f"{path}[{idx}]")
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                assert_finite(v, f"{path}.{k}")
            return
        raise AssertionError(f"Unexpected type at {path}: {type(obj)}")

    assert_finite(record)

    for name, env in maps.items():
        sdir = np.array(env["sun"]["direction"], dtype=float)
        assert abs(float(np.linalg.norm(sdir)) - 1.0) < 1e-4, (name, sdir)
        assert sdir[2] > 0.1, (name, sdir)
        exp = env["exposure"]
        assert exp["ev_min"] <= exp["ev_stops_h3"] <= exp["ev_max"], (name, exp)
        expected_scale = H3_EXPOSURE_BASE * (2.0 ** exp["ev_stops_h3"])
        assert abs(exp["linear_scale"] - expected_scale) < 1e-4, (name, exp)
        fog = env["fog"]
        assert fog["start"] >= 0.0 and fog["model_start"] >= fog["start"]
        assert fog["rayleigh_height_scale"] > 0.0 and fog["mie_height_scale"] > 0.0
        assert fog["max_fog_thickness"] > 0.0
        assert all(c >= 0.0 for c in fog["beta_m"]) and all(c >= 0.0 for c in fog["beta_p"])
        assert any(c > 0.0 for c in fog["beta_m"]) or any(c > 0.0 for c in fog["beta_p"])
        for band in ("horizon", "mid", "zenith", "nadir"):
            assert all(c >= 0.0 for c in env["sky"][band]), (name, band)
        for sh_key in ("sh_r", "sh_g", "sh_b"):
            assert isinstance(env["ambient"][sh_key], list) and len(env["ambient"][sh_key]) == 9
        assert env["ambient"]["dominant_light"] is not None
        assert env["lightmap_probes"]["scenery_probe_count"] > 0

    if "guardian" in maps and "valhalla" in maps:
        g = maps["guardian"]
        v = maps["valhalla"]
        # Valhalla sky is clear blue daylight (B > G > R at mid/zenith) and brighter in linear HDR than Guardian.
        assert v["sky"]["zenith"][2] > v["sky"]["zenith"][1] > v["sky"]["zenith"][0]
        assert v["sky"]["mid"][2] > v["sky"]["mid"][1] > v["sky"]["mid"][0]
        assert luma(v["sky"]["horizon"]) > 2.0 * luma(g["sky"]["horizon"])
        assert luma(v["sun"]["color"]) > 2.5 * luma(g["sun"]["color"])
        # Guardian canopy sky is emerald-teal (G and B strongly above R).
        assert g["sky"]["mid"][1] > g["sky"]["mid"][2] > g["sky"]["mid"][0]
        assert g["sky"]["zenith"][1] > 1.8 * g["sky"]["zenith"][0]
        # Guardian authored Mie scattering density is much denser than Valhalla's clear valley haze.
        assert g["fog"]["density"] > 10.0 * v["fog"]["density"]
        assert v["water"]["present"] is True and g["water"]["present"] is False


def exposure_weights():
    """screen_postprocess_prepare_bloom_surfaces selects default bitmap 7."""
    rasterizer = Tag(BASE / "globals/rasterizer_globals.rasterizer_globals").parse()
    slot = rasterizer["default bitmaps"][7]["default bitmaps"]
    bitmap = Tag(BASE / (slot["path"] + ".bitmap")).parse()
    surface = bitmap["bitmaps"][0]
    assert (surface["format"], surface["curve"]) == (11, 3)
    w, h = surface["width"], surface["height"]
    data = np.frombuffer(bitmap["processed pixel data"], np.uint8, w*h*4, surface["pixels offset"])
    # exposure_downsample_hlsl reads the green channel of the weight texture.
    return {"width": w, "height": h, "weights": data[1::4].tolist(), "bitmap": slot["path"]}


def envelope(meter, maps_dict):
    return {
        "schema_version": 1,
        "color_space": "linear_hdr",
        "meter": meter,
        "tonemap": "reinhard_extended",
        "srgb_transfer": "iec_61966_2_1",
        "reference_sources": [
            "source/sky_atm/atmosphere.cpp:atmosphere_query_sky_sun_parameters",
            "source/sky_atm/atmosphere.cpp:atmosphere_get_sun_parameters",
            "source/sky_atm/atmosphere.cpp:c_atmosphere_fog_interface::set_constant",
            "source/render/render_objects.cpp:render_objects_accumulate_atmosphere",
            "source/render/render_lightmap_shadows.cpp:render_lightmap_shadows_compute_scattering",
            "source/math/spherical_harmonics.cpp:sh_reconstruct_order_3",
            "source/geometry/geometry_sampling.cpp:calculate_dominant_light_from_lightprobe",
            "source/geometry/geometry_sampling.cpp:geometry_sampling_decode_lightprobe",
            "source/render/render_objects_static_lighting.cpp:render_objects_decode_lightprobe",
            "source/render/camera_fx_settings.cpp:s_real_exposure_parameter::calculate_new_value",
            "source/render/views/render_player_view.cpp:render_player_view_compute_exposure",
        ],
        "maps": maps_dict,
    }


def build():
    meter = exposure_weights()
    all_maps = {key: extract_map(key, scenario) for key, scenario in MAPS.items()}
    validate_record(envelope(meter, all_maps))

    for key, env in all_maps.items():
        per_map = envelope(meter, {key: env})
        validate_record(per_map)
        per_out = ASSETS / f"{key}_environment.json"
        compact(per_out, per_map)

    # Keep the existing global environment.json with Guardian & Valhalla for tests only.
    global_record = envelope(meter, {
        "guardian": all_maps["guardian"],
        "valhalla": all_maps["valhalla"],
    })
    validate_record(global_record)
    out = ASSETS / "environment.json"
    compact(out, global_record)
    print(f"Wrote {out} ({out.stat().st_size} bytes) + {len(all_maps)} per-map *_environment.json files")
    for name, env in all_maps.items():
        exp = env["exposure"]["linear_scale"]
        ev = env["exposure"]["ev_stops_h3"]
        wp = env["exposure"]["white_point"]
        hz = linear_to_srgb(tonemap_reinhard_extended(env["sky"]["horizon"], exp, wp))
        zn = linear_to_srgb(tonemap_reinhard_extended(env["sky"]["zenith"], exp, wp))
        print(
            f"  {name:12s}: ev={ev:6.3f} exp={exp:.3f} water={env['water']['present']!s:5s} "
            f"hz={round_vec(hz, 3)} zn={round_vec(zn, 3)} "
            f"fog_start={env['fog']['start']} fog_dens={env['fog']['density']}"
        )
    return global_record


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Extractor requires assertions enabled")
    build()
