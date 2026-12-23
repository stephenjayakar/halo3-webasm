# Local pack formats

See [BUILD.md](../BUILD.md) for setup and verification. The examples below describe Guardian. The extractor builds one set of level packs for each of the 11 maps. The browser requests only the chosen map at match start.

## Pack layout

All numbers are little endian. Only the skin header has explicit alignment padding. Use DataView or explicit byte reads. Inflate `guardian_render.bin` and `models.bin` once with zlib, e.g. browser DecompressionStream("deflate"). Read `guardian_collision.bin` directly. See [verify_assets.py](verify_assets.py) for a reader.

Each geometry pack begins with four ASCII bytes, u16 mesh count and u16 transform count. Mesh records follow in index order, then transforms. A mesh begins with three u16 values V, T, R for vertices, triangles and material runs. An empty render mesh has only its six-byte header.

| Magic | Vertex data for one mesh |
| --- | --- |
| H3C1 | V interleaved XYZ triples of f32, in local world units. Mesh 0 is the static world. |
| H3R1 | Five f32 centers and five f32 steps in XYZUV order. Read five planes of V signed i16 samples. Value = center + sample × step. Then three planes of V signed i8 normals, divided by 127. |
| H3M2 | Same vertex layout as H3R1, with full 16-bit precision on all five planes. The header replaces the older H3M1 bounds and delta-coded positions. |

Every mesh ends with 3T delta-coded u16 indices in triangle order and R pairs of u16 (triangle count, material). Start the index accumulator at zero for each mesh. Add each word modulo 65536. XYZUV and normal samples are absolute. Runs cover T triangles in sequence. H3C1 stores material in the low byte (255 unassigned) and surface flags in the high byte. Render materials index the corresponding JSON materials array.

Each 54-byte transform is u16 mesh index and thirteen f32 values for scale, forward XYZ, left XYZ, up XYZ, position XYZ. World point = position + scale × (x forward + y left + z up). Use f64 intermediates and round world positions to f32 to reproduce the collision checks. Draw Guardian's listed cluster indices once in world space, then the 479 render transforms. Collision has its own transforms. Models have none.

## Model detail and textures

The model catalog uses the 23 first-person weapon render tags, four full support weapon models with the `_weapon` suffix and the four grenade render tags. The legacy Spartan includes body, helmet and both shoulder sections. No distant weapon impostors are used. The model packer can shift its quantization origin by a fraction of a step to keep thin triangles from becoming collinear. Winding follows the authored normals. Welding respects normal, UV and skin seams.

`models_manifest.json` maps IDs to mesh index, source tag, section list, vertex and triangle counts. For material index i, use column i % atlas_cols and row floor(i / atlas_cols), starting at the upper left of `models_atlas.png`. The 16 by 11 grid uses 128-pixel tiles. Wrap UVs within the tile and inset by half a texel when filtering. Only sample if `has_texture` is true. Otherwise use the linear `rgb` swatch from a shader color key or reflection bitmap. An alpha-only mask supplies no RGB. Model materials also retain available illumination and albedo colors as byte triples. The atlas stores a static preview of each shader.

Only the 27 weapons and four grenades pass through [simplify.py](simplify.py). The endpoint quadric error metric uses face planes and open boundary constraints. Collapses move all copies of a point together, follow matching UV charts within each material run, and reject reversed faces. Small runs, counters and lenses are protected. Edge-connected faces share area-weighted normals up to a 32-degree crease. The first 61 model IDs and packed mesh records are unchanged. Mesh 61 (`fp_arms`) appends the legacy FP body section 0 in original vertex order, with 2,948 vertices and 3,660 triangles. Its two 128-pixel, ten-color metal and rubber tiles follow the original 167 materials, including light-only variants. The 27 weapons and four grenades still total 20,797 triangles.

Weapon, grenade and equipment tiles use a median filter and an adaptive, dither-free palette. Illumination maps contribute separate accent colors. Where a mixed shader covers metal and lights, faces inside the bright mask can use a light-only material appended after the original shader list. The AR and BR counters use the 32 and 36 full-magazine frames from the numbers plate bitmap. The asset pack carries no live ammunition state. Guardian has a separate atlas and unchanged sampling.

Each asset is written to a temporary file beside its destination and published with an atomic replacement. This protects individual files during a build. Reload after completion to read a matching set of model, atlas and manifest versions.

## Spartan skin and animations

All paths in this section are relative to `web/assets/`. Read skins directly. Inflate each animation binary once with zlib (`DecompressionStream("deflate")`). Use little-endian numbers, world units (WU), local XYZW quaternions and column vectors. For both animation formats, JSON `offset` starts at inflated byte zero. Each `source` is the resolved tag clip name. `frames` counts all samples at `fps` (30), with zero-based frame indices. `loop` is a playback recommendation. Use the authored `loop_frame` on wrap. `keyframes` preserves the tag's event list as `{type,frame}` entries. An event can occur after the last pose, e.g. the sword lunge event at 37 in a 35-frame clip. Clamp pose indices independently.

[animation_graph.py](animation_graph.py) checks the graph resource group, member, production checksum and sample counts. It reads static codec 1 and float codec 2 from each pageable `tgrc` member. A second compressed representation varies by clip. Where it is codec 3 the build cross-checks it against the raw tracks. No time decimation is applied. Decode packed rotations by dividing by 32767 and normalizing. Interpolate with shortest-path normalized lerp, including at a loop boundary.

### H3S1 skin layout

`spartan_skin.bin` uses B = 21 bones and V = 4,340 vertices. `fp_arms_skin.bin` uses B = 37 and V = 2,948. Both have length P + 92B + 8V, where P = `(8 + B + 3) & ~3`. For a shared JS reader, replace the fixed 21-bone guard and constant offsets with B and P.

| Offset | Body | Arms | Data |
| --- | ---: | ---: | --- |
| 0 | 0 | 0 | ASCII H3S1, u16 V, u16 B |
| 8 | 8 | 8 | i8 parent[B], root -1, zero padding to P |
| P | 32 | 48 | f32 bind_pos[B][3] |
| P + 12B | 284 | 492 | f32 bind_quat[B][4] |
| P + 28B | 620 | 1084 | f32 inv_bind_mat4[B][16], column-major |
| P + 92B | 1964 | 3452 | V records of u8 joints[4] then u8 weights[4] |

Divide weights by 255. They sum to one after duplicate merging and largest-remainder quantization. Body fingers 21–50 follow their parent chains to hands 19 and 20. FP fingers keep all their joints. Compose `world[i] = world[parent] * local[i]` with the root local as its world matrix. Skin with `world[i] * invBind[i]`. Source inverse transforms store scale before the basis despite their field labels.

### H3FP v1 first-person tracks

[extract_fp.py](extract_fp.py) writes `fp_anims.bin` and `fp_anims.json`. Use `g = meta.graphs[meta.weapons[weaponId]]`, then `c = g.clips[action]`. The 23 weapon IDs select 22 graphs. `plasma_rifle_red` uses `fp_plasma_rifle`, and `sentinel_gun` uses `fp_sentinel_beam`. Objective and posing clips are excluded. The 487 action keys reference 396 distinct records (309 base and 87 overlay) and 13,930 frames. Shared aliases have equal offsets. Cache decoded records by offset and keep per-action playback metadata separate.

| Inflated offset | Data |
| ---: | --- |
| 0 | ASCII H3FP |
| 4 | u16 version = 1 |
| 6 | u16 graph count = 22 |
| 8 | u32 distinct clip count = 396 |
| 12 | Consecutive clip payloads, no padding or embedded headers |

Each clip spans `[c.offset, c.offset + c.bytes)`. Read `c.static` with K = 1, then `c.animated` with K = `c.frames`. Each block contains the following three planes in order. Every mask is a JSON array of two unsigned 32-bit words [low, high]. Test node i with `(mask[i >>> 5] >>> (i & 31)) & 1`. Visit set bits in ascending node order independently for each plane. Store all K consecutive keys for one node before moving to the next. The keys have dense indices 0 through K − 1. Empty masks consume zero bytes.

| Mask in the block | One node track | Bytes per node |
| --- | --- | ---: |
| rot_mask | i16[K][4] XYZW | 8K |
| trans_mask | f32[K][3] XYZ | 12K |
| scale_mask | f32[K] uniform scale | 4K |

Initialize a base pose from `g.bind[i]` (`pos`, `quat`, `scale`), then apply static and animated channels. For overlays apply only the animated deltas to the base. `g.nodes` and `g.parents` contain all `node_count` entries (40–53). Indices 0–36 match the arms. `weapon_root_node` is 37, parented to right hand 6. `camera_control_node` is last and uses an identity bind because the graph omits its default. Keep camera control separate from the weapon hierarchy.

For the packed rigid weapon use `world[37] * inverse(TRS(g.weapon_root_bind))`. The render model bind is distinct from a hand attachment. Apply the chosen `first_person_weapon_offset` or `first_person_weapon_offset_override` once to the whole arm/weapon assembly in camera space (+X forward, +Y left, +Z up). The override is a complete vector. As a frame-zero reference before placement or inverse bind, node 37 is near [0.081325, -0.037340, -0.068571] WU for AR and BR, and [0.226029, -0.040271, -0.038066] WU for Magnum. Both vectors and `zoom_time` come from the weapon tag.

Action keys without a variant suffix select the graph table entry. Extra fire and dual reload takes retain their `_varN` suffix and tag `weight`. SMG, silenced SMG, Magnum, plasma pistol, plasma rifle, spike rifle and Excavator each provide a single dual-wield skeleton with a `first_person:dual:` prefix. The `_right` and `_left` keys share those tracks. For `mirror_y: true` mirror the right-hand view across camera Y for left playback, accounting for reversed winding. No separate left take is authored. Shotgun `reload_empty` and `reload_full` both alias `reload_continue_empty`. Hammer `melee_dash` aliases `melee_lunge`.

### H3A2 third-person poses and attachments

[extract_animations.py](extract_animations.py) writes `spartan_anims.bin` and `spartan_anims.json`. Bytes 0–3 are ASCII H3A2, byte 4 starts u16 bone count 21 and byte 6 starts u16 clip count 53. Data begins at byte 8. Each `clips[key]` selects `frames` consecutive 180-byte records with no clip header. The 34 base clips, four overlays and 15 replacements contain 2,032 frames.

| Frame offset | Data |
| ---: | --- |
| 0 | f32 pelvis[3] WU |
| 12 | i16 local_rotation[21][4] XYZW |

Use JSON `bones` and `parents` in skin order. For base clips start from bind translations, set the pelvis from the frame and use `hand_translations` for bones 19 and 20. The 21 rotations include graph defaults where a channel is missing. Compose layers in local space before computing world matrices. In both animation packs `animation_type` is 0 for base, 1 for additive overlay and 2 for absolute replacement.

In H3A2, `rot_mask` and `trans_mask` are JSON unsigned 32-bit integers. Bit i selects bone i independently for each component. Base masks combine static and animated channels. Layers select only animated channels. Preserve every unselected component from the underlying pose. Multiply selected overlay rotations into the base, or blend toward selected absolute rotations for replacements. The separate `static_rot_mask`, `animated_rot_mask`, `static_trans_mask` and `animated_trans_mask` preserve the source flags truncated to 21 bones. For example `reload_1` selects rotation bits 0x1FC048 and no translations, leaving the running pelvis and legs intact.

Graph content resolves mode, class, weapon type and action. The rifle uses BR actions for fire, reload and strike. `melee` retains the older generic rifle clip. Pistol selects HP, dual reload selects SMG, missile selects RL and support selects BS. Sword, hammer and turret use their class actions. Death comes from the front/gut entry of the kill table. Airborne wraps to frame 40. Both rifle turns carry `turn_deltas[frame]` with authored [dx, dy, yaw radians]. The left turn is driven by these deltas with a static local pose. Skip root motion if simulation already controls actor heading.

For third-person placement use `world[hand.node] * TR(hand) * TR(weapon_markers[id].inverse)`. Use the hand world matrix before inverse bind. `hand_markers.right_hand` and `hand_markers.left_hand` contain the exact bone-local marker `node`, `pos` and `quat`. Weapon entries use `right_hand_mc` or `right_hand` when present and include the source marker's `local` transform. The exported inverse already includes the marker's bind-node chain. The 21 models without a right grip marker use the model origin (`source: null`, identity inverse). Rifle idle frame zero gives 0.045 degrees of marker yaw and 0.757 degrees of forward error.

`fp_timings.json` follows the Spartan first-person reference in each weapon tag. The 25 graphs include flag, ball and bomb. The red plasma rifle shares the plasma rifle graph. The four support weapons have no FP graph. Missing actions have null durations. `weapons[id].frames` preserves reload, ready and melee variants including dual wield. Durations are frame counts divided by 30 for reload_empty, ready and melee_strike_1. The shotgun's reload duration covers one 16-frame shell insertion. Its enter and exit clips add 14 and 34 frames respectively. These are authored animation lengths, independent of gameplay event timing.

## Size reporting

Run `python tools/verify_assets.py` for measured per-file sizes in `work/sizes.json` and conservative per-level startup totals in `work/cold-upper-bounds.json`.

## Metadata and provenance

- Guardian uses Z up, WU, radians and yaw/pitch/roll. Scenario resources are cross-checked against MCC for 191 placements and seven trigger boxes. Bounds come from safe_zone. The kill threshold is the top of kill_drop. Respawn values are authored spawn times. Four lifts have 12 fields. Use derived_world for world-space markers and axes. Polyhedron planes and vectors remain local. Their enclosing boxes alone are insufficient. Direction caps are field limits. Actual launch speeds depend on integration.
- The collision pass keeps the full base BSP and every collidable BSP instance, plus placed batteries, power cores and solid cannon surfaces. Phantom faces are excluded. Edge loops are triangulated against signed authored planes. At world f32 precision 10 reversed windings were found and 13 faces fell below area 1e-7. The verifier compares every exported triangle to the retained pre-pack geometry and checks upward ground under all spawns. This checks for packing losses. It cannot establish that Bungie's source is globally watertight or validate runtime movement.
- The Guardian atlas has 11 columns of 64×64 tiles, row-major from top left by material index. Wrap UVs inside each tile. RGB averages use full-resolution pixels with the bitmap curve (gamma 2 for xRGB, linear for curve 3, sRGB for unknown). Atlas pixels retain source encoding. Each material records the shader and sampled parameter. Terrain uses the first available layer. Guardian ground uses its dirt detail because its base is missing. Five invisible light quads use the authored black alpha-test map and have no triangles. Shader options drive alpha and emission, glass uses the glass name token plus blending. These are simplified previews of the source materials.
- Model IDs index models_manifest.json. Read mesh, sections and source for the selected bind pose. The sword model explicitly links fp_energy_blade. The Spartan uses legacy permutations, including the legacy helmet. These tags have no separate lower detail section for those permutations. Pickups with separate geometry have an additional _equipment ID.
- `sandbox_data.json` remains the simulation input. `sandbox.json` is a byte-identical copy. Each of the 27 weapon rows includes `first_person_weapon_offset`, `first_person_weapon_offset_override` and `zoom_time` alongside the original tag fields. Both files preserve tag field names and nonempty references. Resolve projectile, damage and visual paths including extensions in tags. Material response rows use material_response_columns. The two damage_table entries preserve archive order with 680 and 688 multipliers. The armor map preserves parent, general and specific selectors. The traits, enums and Slayer override options describe powerups. Inspect deployed, physics, damage and linked events for equipment. Shots with conical spread use projectile yaw and pitch counts. Effect profiles contain sampled RGB keys and scalar bounds, without animation playback. Unresolved contains the absent Needler ready effect referenced by the Spike Rifle. Authored zeros, including gravity scales, remain zeros. Engine constants, runtime defaults and shield transfer rules absent from these tags are not inferred.
- audio/manifest.json maps event names to files, FSB indices and paths. Mono Opus uses 48 kbps VBR and a 2.49 s PCM cap. The death vocal comes from english. The other clips come from sfx. Variants can share clips. The red plasma rifle shares the standard shot, the cannon uses its distant shot, launch uses gravlift up, the plasma stick cue uses the armed sound, and recharge uses a single source. Unavailable lists requested lines absent from multiplayer_en. No synthesized clips or substitute announcer lines are added.
