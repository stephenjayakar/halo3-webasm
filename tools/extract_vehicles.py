"""Build the multiplayer vehicle, mounted inventory and Forge data from local tags."""
import json
import mmap
import struct
from functools import lru_cache
from itertools import combinations
from pathlib import Path

import numpy as np
import vehicle_layers
import vehicle_scout
from animation_graph import Graph, blend_screen_entry
from blam import BASE, Tag, compact
from catalog import EQUIPMENT, GRENADES, WEAPONS
from extract_physics import compound_body, material_properties, quaternion
from extract_vehicle_models import quat_to_mat3
from stage import ASSETS, MCC, ROOT, STAGE
from vehicle_chopper import processed_chopper
from vehicle_vtol import processed_vtol


@lru_cache(None)
def tag(path):
    return Tag(BASE / path).parse()


def flip_defaults():
    """Read the cache postprocess defaults from the matching physics blocks.

    The editing tags store 0 for an unset limit. The processed build supplies
    both limits. Locate the block via authored friction and seat parameters
    (havok_vehicle_physics.h, vehicle_definitions.h) without fixed map offsets.
    """
    values = set()
    with (MCC / "halo3/maps/riverworld.map").open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
        for name in ("warthog", "mongoose"):
            vehicle = tag(f"objects/vehicles/{name}/{name}.vehicle")
            raw = vehicle["havok vehicle physics"]
            sig = struct.pack("<4f", *(raw[k] for k in (
                "ground friction", "ground depth", "ground damp factor", "ground moving friction")))
            tail = struct.pack("<5f", *(vehicle[k] for k in (
                "crouch transition time", "HOOJYTSU", "seat enterance acceleration scale",
                "seat exit accelersation scale", "blur speed")))
            at = level.find(sig)
            found = set()
            while at >= 0:
                if level[at + 104:at + 124] == tail:
                    found.add(struct.unpack_from("<2f", level, at + 96))
                at = level.find(sig, at + 1)
            assert len(found) == 1, (name, found)
            values.update(found)
    assert len(values) == 1, values
    lo, hi = values.pop()
    assert 0 < lo <= hi
    return lo, hi


@lru_cache(None)
def processed_friction_limit(name):
    """havok_vehicle_physics.h, maximum_friction_acceleration after Tool.

    The Behemoth has zero in the editing tag. The processed physics block
    stores cosines in the two slope fields and fills the missing force cap.
    Verify those fields and the trailing seat parameters before accepting it.
    """
    obj = tag(f"objects/levels/multi/shrine/{name}/{name}.vehicle")
    physics = obj["havok vehicle physics"]
    signature = struct.pack("<4f", *(physics[k] for k in (
        "ground friction", "ground depth", "ground damp factor", "ground moving friction")))
    slopes = np.cos(np.deg2rad([physics[f"ground maximum slope {i}"] for i in (0, 1)]))
    tail = struct.pack("<5f", *(obj[k] for k in (
        "crouch transition time", "HOOJYTSU", "seat enterance acceleration scale",
        "seat exit accelersation scale", "blur speed")))
    matches = set()
    with (MCC / "halo3/maps/shrine.map").open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
        at = level.find(signature)
        while at >= 0:
            hi, lo, limit = struct.unpack_from("<3f", level, at + 16)
            if level[at + 104:at + 124] == tail and np.allclose(slopes, (hi, lo), rtol=0, atol=1e-6):
                matches.add(limit)
            at = level.find(signature, at + 1)
    assert len(matches) == 1 and min(matches) > 0, (name, matches)
    return matches.pop()


def matrix(entry, index):
    if index == -1:
        return np.eye(4)
    return np.array(entry["bind_transforms"]).reshape(-1, 4, 4)[index].T


def marker(entry, row):
    tr = np.eye(4)
    tr[:3, 3] = row["translation"]
    tr[:3, :3] = quat_to_mat3(row["rotation"])
    return matrix(entry, row["node"]) @ tr


def markers(entry, key, attach):
    return [(attach @ marker(entry, m))[:3, 3].tolist() for m in entry["markers"].get(key, [])]


def supporting_planes(vertices, radius):
    """Recover the half-spaces of a local convex child for simulation queries."""
    points = np.unique(np.reshape(vertices, (-1, 3)), axis=0)
    triangles = points[np.array(list(combinations(range(len(points)), 3)))]
    n = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    n = n[np.linalg.norm(n, axis=1) > 1e-9]
    n /= np.linalg.norm(n, axis=1, keepdims=True)
    n = np.vstack([n, -n])
    projections = n @ points.T
    distance = projections.max(axis=1)
    valid = (projections >= distance[:, None] - 1e-6).sum(axis=1) >= 3
    planes = np.column_stack([n, distance + radius])[valid]
    planes = planes[np.unique(planes.round(5), axis=0, return_index=True)[1]]
    if len(planes) < 4:
        raise ValueError("Degenerate vehicle hull")
    return planes.round(7).tolist()


@lru_cache(None)
def processed_bodies(signatures):
    """Look up the full physics_model rigid-body array, including permutations.

    Cache records align the vector fields to 16 bytes. Require all the node
    indices, regions, permutations, bounds, motion types and shape references
    to agree. Never infer a body just from a matching radius.
    """
    stride = 192
    matches = set()
    with (MCC / "halo3/maps/shrine.map").open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
        first = signatures[0][1]
        at = level.find(first)
        while at != -1:
            base = at - 8
            at = level.find(first, at + 1)
            if base < 0 or base + stride * len(signatures) > len(level):
                continue
            result = []
            for index, (ids, bounds, motion, shape) in enumerate(signatures):
                off = base + stride * index
                if (level[off:off+6] != ids or level[off+8:off+24] != bounds
                        or level[off+26:off+28] != motion or level[off+88:off+92] != shape):
                    break
                linear_damping, angular_damping = struct.unpack_from("<2f", level, off + 36)
                mass, *data = struct.unpack_from("<f12x3f4x3f4x3f4x3f", level, off + 96)
                if mass <= 0 or not np.isfinite([mass, linear_damping, angular_damping, *data]).all():
                    break
                size, = struct.unpack_from("<h", level, off + 30)
                result.append((mass, tuple(data[:3]), tuple(data[3:]), linear_damping, angular_damping, size))
            else:
                matches.add(tuple(result))
    if len(matches) > 1:
        raise ValueError("Conflicting processed vehicle inertia tensors")
    return next(iter(matches), None)


def body_signatures(d):
    return tuple((
        struct.pack("<3h", r["node"], r["region"], r["permutattion"]),
        struct.pack("<4f", *r["bouding sphere offset"], r["bounding sphere radius"]),
        struct.pack("<h", r["motion type"]),
        struct.pack("<2h", r["shape reference"]["shape type"], r["shape reference"]["shape"]),
    ) for r in d["rigid bodies"])


def collision(entry, d, materials, layers=None):
    # physics/havok_component.cpp. Build a chassis in model space from the
    # undamaged permutation. The solver receives each convex child separately.
    bodies = []
    pieces = []
    processed = processed_bodies(body_signatures(d))
    for index, body in enumerate(d["rigid bodies"]):
        if body["permutattion"] > 0:
            continue
        node = body["node"]
        if node >= 0:
            node = entry["node_names"].index(d["nodes"][node]["name"])
        xf = matrix(entry, node)
        rot = xf[:3, :3]
        pos = xf[:3, 3]

        def point(p, rot=rot, pos=pos):
            return (rot @ p + pos).tolist()

        part = compound_body(d, body, materials)
        if processed:
            mass, p, tensor, _, _, _ = processed[index]
            local = np.reshape(tensor, (3, 3)) / mass
            assert np.allclose(local, local.T, atol=1e-6) and np.linalg.eigvalsh(local).min() > 0
            tensor = rot @ local @ rot.T
        else:
            p, mass, moments, q = part["inertia"]
            p = np.array(p) + body["center off mass offset"]
            axes = rot @ quat_to_mat3(q)
            tensor = axes @ np.diag(moments) @ axes.T * (body["inertia tensor scale"] or 1)
        bodies.append((np.array(point(p)), mass, tensor))
        for child, s in enumerate(part["shapes"]):
            if layers is not None:
                layer, phantom = layers[index][child]
                if phantom >= 0:
                    continue
                if layer >= 0:
                    s["layer"] = layer
            if "pill" in s:
                a, b, r = s["pill"]
                s["pill"] = [point(a), point(b), r]
            elif "sphere" in s:
                a, r = s["sphere"]
                s["sphere"] = [point(a), r]
            else:
                vertices = np.reshape(s["vertices"], (-1, 3))
                s["vertices"] = (vertices @ rot.T + pos).ravel().tolist()
            pieces.append(s)
    total = sum(m for p, m, t in bodies)
    center = sum(m*p for p, m, t in bodies) / total
    tensor = np.zeros((3, 3))
    for p, m, t in bodies:
        v = p - center
        tensor += (t + (v @ v)*np.eye(3) - np.outer(v, v)) * (m/total)
    moments, axes = np.linalg.eigh(tensor)
    if np.linalg.det(axes) < 0:
        axes[:, 2] *= -1
    # Only intact rigid bodies contribute to the spawned vehicle.
    main_index, main = max(
        ((i, body) for i, body in enumerate(d["rigid bodies"]) if body["permutattion"] == 0),
        key=lambda pair: pair[1]["bounding sphere radius"],
    )
    linear = processed[main_index][3] if processed else main["linear damping"]
    angular = processed[main_index][4] if processed else main["angular damping"]
    planes = [supporting_planes(p["vertices"], p["radius"]) for p in pieces]
    # entity_belongs_in_phantom uses the maximum size of all live bodies.
    size = max(processed[i][5] if processed else b["size"] for i, b in enumerate(d["rigid bodies"])
               if b["permutattion"] <= 0)
    return {"inertia": [center.tolist(), d["mass"] or total, moments.tolist(), quaternion(axes)],
                "body_size": size, "object_type": 1,
                "processed_inertia": bool(processed), "planes": planes,
                "linear": linear, "angular": angular,
                "radius": main["bounding sphere radius"], "shapes": pieces}


def camera_acceleration(seat):
    # unit_camera.h field order. Tool calls the first factor "k" in the
    # editor. The runtime reads it as axis.scale before exponentiation.
    rows = seat["unit camera"]["camera acceleration"]
    if not rows:
        return None
    keys = ("k", "scale", "power", "maximum", "camera scale (axial)", "camera scale (perpendicular)")
    result = []
    for axis in "ijk":
        values = rows[0]["velocity " + axis]
        result.extend(values[k] for k in keys[:4])
        # Legacy four-field camera axes (e.g. behemoth_turret) predate
        # alignment weighting. A zero pair selects the unweighted path.
        result.extend(values.get(k, 0.) for k in keys[4:])
    return result + [rows[0]["maximum displacment velocity"]]


def camera(seat):
    tracks = seat["unit camera"]["camera tracks"]
    if not tracks or not tracks[0]["track"]:
        return []
    path = tracks[0]["track"]["path"]+".camera_track"
    rows = tag(path)["control points"]
    # camera/following_camera.cpp::camera_track_splut rotates +X at each
    # control point. Resolve this constant part before sampling the spline.
    return [[*quat_to_mat3(r["orientation"])[:, 0], *r["position"]] for r in rows]


def mount_aim(model, entry, weapon, attach):
    """Retain the exact gun and camera marker parentage, including turrets on
    child vehicle objects. Bind matrices are in component space. Only the
    sparse channel keys change per simulation tick.
    """
    graph = vehicle_graph(model["animation"]["path"])
    assert graph.names == entry["node_names"]
    aim = next((clip for clip in graph.clips if clip["name"].endswith(":aim_still_up")), None)
    clip = impulse_clip(graph, aim) if aim else None

    def transform(m):
        return [*m[:3, 0], *m[:3, 1], *m[:3, 2], *m[:3, 3]]

    groups = ("primary_trigger", "secondary_trigger")
    nodes = entry["nodes"]
    weapon_tag = tag(weapon + ".weapon")
    assert all(not b["optional barrel marker name"] for b in weapon_tag["barrels"])
    return {
        "attach": transform(attach),
        "joints": [[n["parent"], transform(matrix(entry, i))] for i, n in enumerate(nodes)],
        "markers": [[[m["node"], (attach @ marker(entry, m))[:3, 0].tolist()]
                     for m in entry["markers"].get(name, [])] for name in groups],
        "clip": clip,
        "camera_node": -1,
    }


def seats_and_attachments(rigs, path, seats, targets, attach=None, component=0):
    entry = rigs[path]
    vehicle = tag(path+".vehicle")
    unit = vehicle["unit"]
    if attach is None:
        attach = np.eye(4)
    # game/aim_assist.cpp::aim_assist_compute_target_from_model. The child
    # turret has its own .model and marker space even without a separate seat.
    model = tag(unit["object"]["model"]["path"] + ".model")
    if not (unit["flags"] & (1 << 21)):
        for index, target in enumerate(model["targets"]):
            if not target["targeting relevance"]:
                continue
            rows = entry["markers"].get(target["marker name"], [])
            if not 1 <= len(rows) <= 2 or target["variant"] != -1:
                raise ValueError((path, target["marker name"], len(rows), target["variant"]))
            transforms = [attach @ marker(entry, row) for row in rows]
            targets.append(dict(component=component, model_target=index, name=target["marker name"],
                                points=[{"bind": m[:3, 3].tolist()} for m in transforms],
                                forward=transforms[0][:3, 0].tolist(), radius=target["size"],
                                cone=target["cone angle"], relevance=target["targeting relevance"],
                                teamless=bool(vehicle["flags"] & 4), **target["lock-on data"]))
    weapon = next((r["tag"] for r in entry["weapons"]), "")
    triggers = [markers(entry, key, attach) for key in ("primary_trigger", "secondary_trigger")]
    hud = ""
    if weapon:
        chud = tag(weapon+".weapon")["player interface"]["chud interface"]
        hud = Path(chud["path"]).name if chud else ""
    aim = mount_aim(model, entry, weapon, attach) if weapon and not weapon.endswith("_horn") else None
    start = len(seats)
    for s in unit["seats"]:
        flags = s["flags"]
        if flags & 0x800:  # boarding action, not a permanent ride slot
            continue
        pivot = markers(entry, s["marker name"], attach)[0]
        entries = [attach @ marker(entry, row) for row in entry["markers"].get(s["entry marker(s) name"], [])]
        entry_points = [m[:3, 3].tolist() for m in entries]
        anchor = markers(entry, s["unit camera"]["camera marker name"], attach)
        gun = weapon if flags & 0x8 or flags & 4 else ""
        interface = s["unit hud interface"]
        indicator = Path(interface[0]["chud interface"]["path"]).name if interface and interface[0]["chud interface"] else ""
        seats.append({"label": s["label"], "pos": pivot, "entries": entry_points or [pivot],
                          "entry_forward": [m[:3, 0].tolist() for m in entries],
                          "driver": bool(flags & 4), "gunner": bool(flags & 8),
                          "turnover": s["turnover time"],
                          "radius": s["entry radius"], "speed": s["maximum relative velocity"],
                          "flags": flags, "camera": camera(s), "pitch": s["unit camera"]["pitch range"],
                          "camera_flags": s["unit camera"]["flags"], "acceleration": camera_acceleration(s),
                          "anchor": anchor[0] if anchor and flags & 20 != 20 else None,
                          "component": component, "weapon": gun, "hud": (hud if gun else "") or indicator,
                          "triggers": triggers if gun else [[], []]})
        if gun and aim:
            camera_rows = entry["markers"].get(s["unit camera"]["camera marker name"], [])
            node = camera_rows[0]["node"] if seats[-1]["anchor"] and camera_rows else -1
            seats[-1]["mount"] = dict(aim, camera_node=node)
    if start == len(seats) and weapon and seats:
        # A seatless turret is operated by the parent driver.
        driver = next(s for s in seats if s["driver"])
        driver.update(weapon=weapon, triggers=triggers, component=component, gunner=True, hud=hud)
        if aim:
            driver["mount"] = aim
    for index, mount in enumerate(entry["attachments"]):
        if not mount.get("child_vehicle"):
            continue
        child = rigs[mount["child_vehicle"]]
        parent_bind = marker(entry, entry["markers"][mount["parent_marker"]][0])
        child_bind = (marker(child, child["markers"][mount["child_marker"]][0])
                      if mount["child_marker"] else np.eye(4))
        seats_and_attachments(rigs, mount["child_vehicle"], seats, targets,
                              attach @ parent_bind @ np.linalg.inv(child_bind), index+1)


def gearing(t):
    engine = t.get("engine", {})
    gears = []
    for gear in engine.get("gears", []):
        flat = []
        for curve in ("loaded torque curve", "cruising torque curve"):
            flat.extend(gear[curve][k] for k in ("min torque", "max torque", "peak torque scale",
                                                "past peak torque exponent", "torque at max angular velocity",
                                                "torque at 2x max angular velocity"))
        flat.extend(gear[k] for k in ("min time to upshift", "engine up-shift scale", "gear ratio",
                                      "min time to downshift", "engine down-shift scale"))
        gears.append(flat)
    return {"gears": gears, "engine": [engine.get("engine moment", 0), engine.get("engine max angular velocity", 0)]}


@lru_cache(None)
def vehicle_graph(path):
    return Graph(BASE / (path + ".model_animation_graph"))


def impulse_clip(graph, clip):
    """Sparse vehicle overlays. The object transform owns the hull root."""
    assert clip.get("animation type", clip.get("type")) == 1, clip["name"]
    count = clip["frame count"]
    tracks = []
    # animation_compute_orientations.cpp only applies the static flags
    # for type 0 base clips. Overlay clips only supply animated deltas.
    for masks, keys in graph.channels(clip)[1:]:
        for kind, mask, values in zip("qps", masks, keys):
            ids = [n for n in range(len(graph.names)) if mask & (1 << n)]
            for node, samples in zip(ids, values, strict=True):
                a = samples.astype(float)
                assert len(a) in (1, count) and np.isfinite(a).all()
                if kind == "q":
                    lengths = np.linalg.norm(a, axis=-1, keepdims=True)
                    assert np.max(np.abs(lengths - 1)) < .0001
                    a /= lengths
                tracks.append([node,kind,a.flatten().round(7).tolist()])
    screen = clip["blend screen"]
    bounds = blend_screen_entry(graph.graph["definitions"]["blend screens"][screen]) if screen >= 0 else None
    return {"source": clip["name"],"frames": count,"screen": bounds,"tracks": tracks}


def drive_animation(model, entry, info):
    # animation_manager.cpp::find_next_vehicle_suspension uses array order,
    # which is not the friction point order (and can have a different length).
    graph = vehicle_graph(model["animation"]["path"])
    assert entry["node_names"] == graph.names
    springs = []
    overlays = {}
    if not (info["params"]["flags"] & 1):
        for i, s in enumerate(graph.graph["content"]["vehicle suspension"]):
            ref = s["animation"]
            assert ref["graph index"] == -1 and ref["animation"] >= 0
            source = graph.clips[ref["animation"]]
            name = s["marker name"]
            rows = entry["markers"][name]
            assert len(rows) == 1 and rows[0]["node"] == 0
            start = marker(entry,rows[0])[:3,3].tolist()
            # animation_definition_types.h::s_vehicle_suspension.
            springs.append([start,s["mass point offset"],s["full extension ground_depth"],
                            s["full compression ground_depth"]])
            overlays[str(i)] = impulse_clip(graph, source)
    assert len(springs) <= 16
    for clip in graph.clips:
        if clip["name"].startswith("vehicle:") or ':acc_' in clip['name']:
            overlays[clip["name"].rsplit(":",1)[1]] = impulse_clip(graph,clip)
    return {"suspension": springs, "motion": overlays}


def processed_fighter(t, unit):
    """Read the runtime block with angles in radians and Tool's torque default.

    Match on all unchanged fields so a cache from an incompatible version
    cannot silently replace tuning. The tag's authored torque is zero.
    """
    speed_keys = ("maximum forward speed", "maximum reverse speed", "speed acceleration",
                  "speed deceleration", "maximum left slide", "maximum right slide",
                  "slide acceleration", "slide deceleration")
    tail_keys = ("fixed gun yaw", "fixed gun pitch", "maximum trick frequency", "loop trick duration",
                 "roll trick duration", "zero gravity speed", "full gravity speed", "strafe boost scale",
                 "off stick deceleration scale", "cruising throttle", "dive speed scale")
    tail = struct.pack("<11f", *(t[k] for k in tail_keys))
    speeds = struct.pack("<8f", *(t[k] for k in speed_keys))
    steering = t["steering control"]
    turn = t["turning control"]
    controls = [np.deg2rad(steering["overdampen cusp angle"]), steering["overdampen exponent"],
                *[np.deg2rad(turn[k]) for k in ("maximum left turn", "maximum right turn (negative)", "turn rate")]]
    matches = set()
    with (MCC / "halo3/maps/riverworld.map").open("rb") as fd, mmap.mmap(fd.fileno(), 0, access=mmap.ACCESS_READ) as level:
        pos = level.find(tail)
        while pos >= 0:
            if pos >= 56 and level[pos - 36:pos - 4] == speeds:
                data = struct.unpack_from("<25f", level, pos - 56)
                if np.allclose(data[:5], controls, rtol=1e-6, atol=1e-8) and data[13] > 0:
                    matches.add(data)
            pos = level.find(tail, pos + 1)
    if len(matches) != 1:
        raise ValueError(f"Expected one processed fighter tuning block, got {len(matches)}")
    return {"fighter": matches.pop(), "unit_flags": unit["flags"] & 0xffffffff,
                "boost_params": [unit["boost"][k] for k in ("boost peak power", "boost rise power",
                                                        "boost peak time", "boost fall power", "dead time")]}


def controls(v, entry):
    kind, t = next(((k[5:], a[0]) for k, a in v["physics types"].items() if a), ("turret", {}))
    params = {k: v for k, v in t.items() if isinstance(v, (float, int))}
    for sub in ("turning control", "steering control"):
        params.update(t.get(sub, {}))
    params.update({k: q for k, q in v["unit"]["boost"].items() if isinstance(q, (float, int))})
    hp = v["havok vehicle physics"]
    params.update({k: q for k, q in hp.items() if isinstance(q, (float, int))})
    wheels, hover = [], []
    for k, rows in (("friction points", wheels), ("anti gravity points", hover)):
        for p in hp[k]:
            xyz = markers(entry, p["marker name"], np.eye(4))[0]
            rows.append({"pos": xyz, "radius": p["radius"], "flags": p["flags"],
                             "marker": p["marker name"],
                             "friction": [p.get(key, 0) for key in (
                                 "fraction of total mass", "moving friction velocity diff",
                                 "e-brake moving friction", "e-brake friction", "e-brake moving friction vel diff")],
                             "height": p.get("antigrav height", 0), "offset": p.get("antigrav offset", 0),
                             "slope": [p.get("antigrav normal k0", 0), p.get("antigrav normal k1", 1)],
                             "strength": p.get("antigrav strength", 0), "damping": p.get("antigrav damp factor", 0)})
    result = dict(kind=kind, params=params, wheels=wheels, hover=hover, **gearing(t))
    if kind == "alien_fighter":
        if wheels or hover:
            raise ValueError("Fighter adapter requires a free-flight physics definition")
        result.update(processed_fighter(t, v["unit"]))
    if kind == "vtol":
        result.update(processed_vtol(v, t, entry))
    if kind == "chopper":
        result.update(processed_chopper(v, t, entry))
    return result


def forge_palette():
    items = {}
    for rel in (ROOT / "runtime_inputs.txt").read_text().splitlines():
        if not rel.endswith(".scenario"):
            continue
        sc = Tag(STAGE / rel).parse()
        for key in ("vehicle", "weapon", "equipment"):
            for p in sc.get(f"mv {key} palette", []):
                ref = p["name"]
                if not ref:
                    continue
                category = {"vehi": "vehicle", "weap": "weapon", "eqip": "equipment"}.get(ref["group"])
                if not category:
                    continue
                path = ref["path"]
                name = Path(path).name
                if category=="equipment":
                    name = name.removesuffix("_equipment")
                    if name not in EQUIPMENT + GRENADES:
                        continue
                if category=="weapon" and name not in WEAPONS:
                    continue
                item = items.setdefault((category, name), {"kind": category, "id": name,
                                        "path": path, "name": p["display_name"], "maps": {}})
                item["maps"][Path(rel).stem] = [p["price per instance"], p["maximum allowed"]]
    # The detached machine-gun is a legal carried weapon. Its Forge entry
    # supplies the mounted vehicle instead. Keep both available for testing.
    for name in WEAPONS:
        if ("weapon", name) not in items:
            attached = items["vehicle", name]
            items["weapon", name] = {"kind": "weapon", "id": name, "name": name, "maps": attached["maps"],
                                          "path": rf"objects\weapons\turret\{name}\{name}"}
    # game_engine_sandbox_get_object_radius and c_sandbox_engine::manipulate_object.
    # Use the model's authoring sphere rather than the vehicle's physical center of mass.
    for item in items.values():
        kind = item["kind"]
        root = tag(item["path"] + "." + kind)
        obj = root["unit" if kind == "vehicle" else "item"]["object"]
        model = tag(obj["model"]["path"] + ".model")
        radius, offset = obj["bounding radius"], obj["bounding offset"]
        data = model["model object data"]
        if data and data[0]["radius"] >= radius:
            radius, offset = data[0]["radius"], data[0]["offset"]
        mp = obj["multiplayer object"][0]
        item.update(radius=radius if radius >= .0001 else 1, offset=offset,
                    respawn=mp["default spawn time"], abandon=mp["default abandonment time"])
    return list(items.values())


def editor_monitor():
    biped = tag("objects/characters/monitor/monitor_editor.biped")
    fly = biped["physics"]["flying physics"]
    return {"radius": biped["physics"]["radius"], "fov": biped["unit"]["camera field of view"],
                "speed": fly["max velocity"], "strafe": fly["max sidestep velocity"],
                "accel": fly["acceleration"], "decel": fly["deceleration"],
                "precision": fly["crouch velocity modifier"], "flags": fly["flags"]}


def collision_damage(path):
    defaults = tag("globals/collision_damage/default.collision_damage")
    profile = tag(path + ".collision_damage")
    return [profile.get(k) or v for k, v in defaults.items()]


def damage_state(obj, damage):
    body = damage["body"]
    candidates = [r.get("transition effect (generic)") for section in damage["damage sections"]
                  for r in section["instant responses"] if r["damage threshold"] == 0]
    death = next((e["path"] + ".effect" for e in candidates
                  if (e or {}).get("path") and (BASE / (e["path"] + ".effect")).is_file()), "")
    return {"visual": death, "recharge": body["recharge time"], "recharge_max": body["recharge fraction"],
                "stun": body["stun time"], "collision": collision_damage(obj["collision damage"]["path"]),
                "biped_collision": collision_damage("globals/collision_damage/biped_player")}


def build():
    manifest = json.loads((ASSETS / "vehicle_models.json").read_bytes())
    rigs = manifest["models"]
    materials = material_properties()
    defs = []
    flip_low, flip_high = flip_defaults()
    for path in manifest["palette_vehicles"]:
        entry = rigs[path]
        v = tag(path+".vehicle")
        obj = v["unit"]["object"]
        model = tag(obj["model"]["path"]+".model")
        d = tag(model["physics_model"]["path"]+".physics_model")
        damage = model["new damage info"][0]
        seats = []
        targets = []
        seats_and_attachments(rigs, path, seats, targets)
        info = controls(v, entry)
        info["vehicle_flags"] = v["flags"]
        if info["kind"] == "alien_scout":
            info.update(vehicle_scout.extract(v, entry, model))
        # havok_utilities.cpp::havok_get_object_collision_group.
        info["layer"] = 16 if v["flags"] & (1 << 11) else 15
        info.update(drive_animation(model, entry, info))
        import vehicle_channels
        info.update(vehicle_channels.extract(v, entry, model, info))
        import flight_controls
        info.update(flight_controls.extract(v, entry, model, info))
        import seat_motion
        info.update(seat_motion.extract(v, entry, model, info))
        if info["wheels"] and not info["params"]["maximum normal force contribution"]:
            info["params"]["maximum normal force contribution"] = processed_friction_limit(Path(path).name)
        layers = vehicle_layers.collision_layers(d, model["physics_model"]["path"])
        part = collision(entry, d, materials, layers)
        if layers is not None:
            info["proxy_layers"] = [p.get("layer", info["layer"]) for p in part["shapes"]]
        if obj.get("early mover OBB"):
            info["early_mover"] = obj["early mover OBB"]
        for seat in seats:
            if seat["anchor"] is None:
                seat["anchor"] = seat["pos"] if seat["component"] and not seat["driver"] else part["inertia"][0]
        assert seats and all(seat["radius"] > 0 for seat in seats), path
        defs.append(dict(id=Path(path).name,path=path,seats=seats, targets=targets, bounds=entry["bounds"],
                         flip_speed=[v["minimum flipping angular velocity"] or flip_low,
                                     v["maximum flipping angular velocity"] or flip_high],
                         flip_message=v["flip message"], object_radius=obj["bounding radius"],
                         object_offset=obj["bounding offset"],
                         vitality=damage["body"]["maximum vitality"],
                         emp_stun_time=v["unit"].get("emp disabled time", 0.0),
                         material=damage["global indirect material name"],
                         scale=obj["acceleration scale"], **part, **info, **damage_state(obj, damage)))
    return {"classes": defs, "palette": forge_palette(), "monitor": editor_monitor()}


if __name__ == "__main__":
    data = build()
    compact(ASSETS / "vehicles.json",data)
    print(len(data["classes"]), "vehicles", sum(len(v["seats"]) for v in data["classes"]), "seats",
          len(data["palette"]), "Forge palette entries")
