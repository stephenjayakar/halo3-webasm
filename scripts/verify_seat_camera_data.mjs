import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "seat_camera_data");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

const EXPECTED_CAMERA_FIELDS = [
  "camera",
  "pitch",
  "camera_flags",
  "acceleration",
  "anchor",
  "pitch_auto_level",
  "pitch_springs",
  "component",
  "anchor_node",
];

function resolveH3Source() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const local = path.resolve(root, "ref", "halo-3");
  if (existsSync(path.join(local, "source"))) return local;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const fallback = path.join(home, "tmp", "halo3-decomp-ref");
  if (existsSync(path.join(fallback, "source"))) return fallback;
  throw new Error("Set H3_SOURCE to the supplied C++ checkout (see README.md)");
}

function resolveLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const local = path.join(home, "tools", "emsdk", "upstream", "bin");
  if (existsSync(local)) return local;
  return "";
}

function extractSourceSlice(h3Source, relPath, start, end) {
  const filePath = path.join(h3Source, relPath);
  const body = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  let matches = 0;
  let pos = 0;
  while ((pos = body.indexOf(start, pos)) !== -1) {
    matches++;
    pos += start.length;
  }
  assert.equal(matches, 1, `expected one "${start}" in ${relPath}, found ${matches}`);
  const offset = body.indexOf(start);
  const rest = body.slice(offset);
  let n;
  if (end === "}") {
    n = rest.indexOf("\n}") + 2;
  } else {
    n = rest.indexOf(end);
    assert.ok(n >= 0, `missing "${end}" after "${start}" in ${relPath}`);
  }
  return rest.slice(0, n);
}

// Compile Halo 3's exact wind_interpolate_vector + camera_track_splut + compute_t_from_pitch
// into a tiny standalone wasm32 harness inside work/seat_camera_data/.
async function buildOriginalTrackEvaluator() {
  mkdirSync(workDir, { recursive: true });
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;

  const windComp = extractSourceSlice(
    h3Source,
    "source/scenario/wind.cpp",
    "static __forceinline float wind_interpolate_component(",
    "}"
  );
  const windVec = extractSourceSlice(
    h3Source,
    "source/scenario/wind.cpp",
    "extern \"C\" void wind_interpolate_vector(",
    "}"
  );
  const splutBody = extractSourceSlice(
    h3Source,
    "source/camera/following_camera.cpp",
    "if (track && track->control_points.count() >= 4)",
    "    else"
  );
  const computeT = extractSourceSlice(
    h3Source,
    "source/camera/following_camera.cpp",
    "float compute_t_from_pitch(const s_unit_camera *camera, float pitch, bool tight)",
    "}"
  );

  const cppSrc = `
extern "C" float js_atan2(float y, float x);
extern "C" float js_sqrt(float x);
static inline float sqrtf(float x) { return js_sqrt(x); }
static inline double atan2(double y, double x) { return (double)js_atan2((float)y, (float)x); }

${windComp}
${windVec}

union real_vector3d { struct { float i, j, k; }; float n[3]; };
using real_point3d = real_vector3d;
using real_quaternion = real_vector3d;
struct real_euler_angles2d { float yaw, pitch; };
struct point { real_quaternion orientation; real_point3d position; };
struct point_block {
    const point *data;
    int size;
    int count() const { return size; }
    const point &operator[](int i) const { return data[i]; }
};
struct s_unit_camera { point_block control_points; };
static void quaternion_transform_point(const real_quaternion *axis, const real_point3d *, real_point3d *out) {
    *out = *axis;
}
static void camera_track_splut(const s_unit_camera *camera, float time, real_vector3d *forward, real_vector3d *position, bool) {
    const auto *track = camera;
    ${splutBody}
}
${computeT}

static point g_points[32];
static float g_out[7];

extern "C" float *eval_points_ptr() { return (float *)g_points; }
extern "C" float *eval_out_ptr() { return g_out; }
extern "C" void eval_track(int count, float pitch) {
    s_unit_camera cam{{g_points, count}};
    float t = compute_t_from_pitch(&cam, pitch, false);
    real_vector3d fwd{{0, 0, 0}};
    real_vector3d pos{{0, 0, 0}};
    camera_track_splut(&cam, t, &fwd, &pos, false);
    g_out[0] = t;
    g_out[1] = fwd.i; g_out[2] = fwd.j; g_out[3] = fwd.k;
    g_out[4] = pos.i; g_out[5] = pos.j; g_out[6] = pos.k;
}
`;

  const cppPath = path.join(workDir, "track_eval.cpp");
  const objPath = path.join(workDir, "track_eval.o");
  const wasmPath = path.join(workDir, "track_eval.wasm");
  writeFileSync(cppPath, cppSrc);

  execFileSync(
    clang,
    [
      "--target=wasm32-unknown-unknown",
      "-c",
      "-O2",
      "-std=c++17",
      "-ffreestanding",
      "-fno-exceptions",
      "-fno-rtti",
      "-ffp-contract=off",
      "-fno-stack-protector",
      "-fms-extensions",
      cppPath,
      "-o",
      objPath,
    ],
    { stdio: "pipe" }
  );
  execFileSync(
    wasmLd,
    [
      "--no-entry",
      "--allow-undefined",
      "--export-memory",
      "--export=eval_points_ptr",
      "--export=eval_out_ptr",
      "--export=eval_track",
      objPath,
      "-o",
      wasmPath,
    ],
    { stdio: "pipe" }
  );

  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {
    env: {
      js_atan2: Math.atan2,
      js_sqrt: Math.sqrt,
    },
  });
  const mem = instance.exports.memory;
  const ptsPtr = instance.exports.eval_points_ptr();
  const outPtr = instance.exports.eval_out_ptr();

  return function evalTrack(points, pitch) {
    assert.ok(points.length >= 4 && points.length <= 32, `bad control point count ${points.length}`);
    const ptsView = new Float32Array(mem.buffer, ptsPtr, points.length * 6);
    for (let i = 0; i < points.length; i++) {
      for (let j = 0; j < 6; j++) ptsView[i * 6 + j] = points[i][j];
    }
    instance.exports.eval_track(points.length, pitch);
    const out = new Float32Array(mem.buffer, outPtr, 7);
    const pos = [out[4], out[5], out[6]];
    return {
      t: out[0],
      forward: [out[1], out[2], out[3]],
      pos,
      dist: Math.hypot(pos[0], pos[1], pos[2]),
    };
  };
}

function assertFiniteVec(v, len, label) {
  assert.ok(Array.isArray(v) && v.length === len, `${label}: expected len ${len}`);
  for (let i = 0; i < len; i++) {
    assert.ok(Number.isFinite(v[i]), `${label}[${i}] not finite: ${v[i]}`);
  }
}

// 1. Run Python exporter + MCC verifier and load audit output.
const pyOut = execFileSync(
  "python",
  [path.join(root, "tools", "seat_camera_data.py"), "--write"],
  { cwd: root, encoding: "utf8" }
).trim();
assert.ok(pyOut.startsWith("PASS seat_camera_data:"), `exporter failed: ${pyOut}`);

const audit = JSON.parse(readFileSync(path.join(workDir, "audit.json"), "utf8"));
const vehiclesJson = JSON.parse(readFileSync(path.join(assetsDir, "vehicles.json"), "utf8"));
const boardingJson = JSON.parse(readFileSync(path.join(assetsDir, "boarding.json"), "utf8"));
const sandboxJson = JSON.parse(readFileSync(path.join(assetsDir, "sandbox.json"), "utf8"));

assert.deepEqual(audit.camera_fields, EXPECTED_CAMERA_FIELDS);
assert.equal(audit.ride_audit_diffs.length, 0, "existing vehicles.json ride camera must have 0 diffs");
assert.equal(audit.counts.vehicles, vehiclesJson.classes.length);
assert.equal(audit.counts.ride_player_valid, 48);
assert.equal(audit.counts.board_supported, 49);
assert.equal(audit.counts.mcc_seats_unmatched_tag, 0);
assert.equal(audit.counts.mcc_seats_verified, 97);
assert.equal(audit.counts.mcc_tracks_verified, 23);

// 2. Verify in-memory pack(sandbox) produces exact Seat-compatible fields on all 48 ride + 49 board slots.
const packCheck = JSON.parse(
  execFileSync(
    "python",
    [
      "-c",
      `import json, sys; sys.path.insert(0, 'tools'); import seat_camera_data as scd
sb = json.loads(open('web/assets/sandbox.json', 'rb').read())
counts = scd.pack(sb)
fields = list(scd.CAMERA_FIELDS)
checked = {'ride': 0, 'board': 0}
for v in sb['vehicle_defs']:
    for kind in ('ride', 'board'):
        for s in v['seating'][kind]:
            if s is None:
                continue
            for k in fields:
                assert k in s, (v['id'], kind, s['label'], k)
            assert len(s['camera']) >= 4, (v['id'], kind, s['label'])
            checked[kind] += 1
assert 'biped_camera' in sb and len(sb['biped_camera']['camera']) == 13
print(json.dumps({'counts': counts, 'checked': checked, 'biped_track': sb['biped_camera']['track_path']}))`,
    ],
    { cwd: root, encoding: "utf8" }
  )
);
assert.deepEqual(packCheck.counts, { ride_seats: 48, board_seats: 49 });
assert.deepEqual(packCheck.checked, { ride: 48, board: 49 });
assert.equal(packCheck.biped_track, "camera\\biped_support_camera");

// 3. Build Halo 3's compiled track evaluator and exercise EVERY supported ride + boarding seat & biped_camera.
const evalTrack = await buildOriginalTrackEvaluator();

let evaluatedSeats = 0;
const trackMidDist = new Map();

for (const vClass of vehiclesJson.classes) {
  const vid = vClass.id;
  const vAudit = audit.vehicles[vid];
  const bVeh = boardingJson.vehicles[vid];
  const sbVeh = sandboxJson.vehicle_defs.find((v) => v.id === vid);
  assert.ok(vAudit && bVeh && sbVeh, `missing vehicle ${vid}`);
  assert.equal(vAudit.ride.length, bVeh.ride_seats.length);
  assert.equal(vAudit.board.length, bVeh.boarding_seats.length);

  for (const kind of ["ride", "board"]) {
    for (const s of vAudit[kind]) {
      if (!s.supported) continue;
      assert.ok(s.camera.length >= 4, `${vid}:${kind}:${s.label} missing camera track`);
      for (const pt of s.camera) {
        assertFiniteVec(pt, 6, `${vid}:${s.label}:pt`);
        const fNorm = Math.hypot(pt[0], pt[1], pt[2]);
        assert.ok(Math.abs(fNorm - 1.0) < 1e-4, `${vid}:${s.label} non-unit forward ${fNorm}`);
      }
      assertFiniteVec(s.pitch, 2, `${vid}:${s.label}:pitch`);
      assert.ok(s.pitch[0] <= s.pitch[1], `${vid}:${s.label} inverted pitch bounds`);
      assertFiniteVec(s.anchor, 3, `${vid}:${s.label}:anchor`);
      assertFiniteVec(s.pitch_springs, 3, `${vid}:${s.label}:pitch_springs`);
      assert.ok(Number.isFinite(s.pitch_auto_level));
      if (s.acceleration !== null) {
        assertFiniteVec(s.acceleration, 19, `${vid}:${s.label}:acceleration`);
      }

      // Evaluate Halo 3's camera_track_splut at pitch lower, auto-level, and upper
      const pitches = [s.pitch[0], s.pitch_auto_level, s.pitch[1]];
      for (const p of pitches) {
        const res = evalTrack(s.camera, p);
        const minDist = kind === "board" ? 1.0 : 0.01;
        const maxDist = kind === "board" ? 6.0 : 15.0;
        assert.ok(
          Number.isFinite(res.dist) && res.dist > minDist && res.dist < maxDist,
          `${vid}:${s.label} bad dist ${res.dist}`
        );
        assert.ok(res.t >= 0.0 && res.t <= 1.0);
      }
      if (!trackMidDist.has(s.track_path)) {
        trackMidDist.set(s.track_path, evalTrack(s.camera, 0.0).dist);
      }
      evaluatedSeats++;
    }
  }
}
assert.equal(evaluatedSeats, 97);

// Evaluate biped 3rd-person weapon track
const bipedEval = evalTrack(audit.biped_camera.camera, 0.0);
assert.ok(bipedEval.dist > 0.5 && bipedEval.dist < 5.0, `bad biped_support_camera dist ${bipedEval.dist}`);

// 4. Verify boarding track hierarchy & per-class assignments
const dSmall = trackMidDist.get("camera\\board_small_camera");
const dMed = trackMidDist.get("camera\\board_med_camera");
const dLarge = trackMidDist.get("camera\\board_large_camera");
const dChopper = trackMidDist.get("camera\\chopper_d_camera");
assert.ok(dSmall > 1.0 && dMed > dSmall && dLarge > dMed, `expected board_small(${dSmall}) < board_med(${dMed}) < board_large(${dLarge})`);
assert.ok(dChopper > 2.0, `expected chopper_d_camera dist > 2.0, got ${dChopper}`);

// Verify boarding track assignments across representative hijack / takeover / plant vehicles
const boardTrackOf = (vid, label) =>
  audit.vehicles[vid].board.find((s) => s.label === label && s.supported);

assert.equal(boardTrackOf("ghost", "ghost_b_l").track_path, "camera\\board_small_camera");
assert.equal(boardTrackOf("ghost_snow", "ghost_b_b").track_path, "camera\\board_small_camera");
assert.equal(boardTrackOf("warthog", "warthog_b_d").track_path, "camera\\board_med_camera");
assert.equal(boardTrackOf("warthog", "warthog_b_g").track_path, "camera\\board_med_camera");
assert.equal(boardTrackOf("hornet", "hornet_b_d_l").track_path, "camera\\board_med_camera");
assert.equal(boardTrackOf("banshee", "banshee_b_d").track_path, "camera\\board_med_camera");
assert.equal(boardTrackOf("mauler", "mauler_g_b_l").track_path, "camera\\board_med_camera");
assert.equal(boardTrackOf("scorpion", "scorpion_b_d_l").track_path, "camera\\board_large_camera");
assert.equal(boardTrackOf("scorpion", "scorpion_b_b").track_path, "camera\\board_large_camera");
assert.equal(boardTrackOf("wraith", "wraith_b_l").track_path, "camera\\board_large_camera");
assert.equal(boardTrackOf("brute_chopper", "chopper_b_f").track_path, "camera\\chopper_d_camera");
assert.equal(boardTrackOf("brute_chopper", "chopper_b_b").track_path, "camera\\chopper_d_camera");

// Verify boarding acceleration presence/absence matches Halo 3 tags (e.g. scorpion_b_d_l=null, scorpion_b_b=19f)
assert.equal(boardTrackOf("scorpion", "scorpion_b_d_l").acceleration, null);
assert.equal(boardTrackOf("scorpion", "scorpion_b_b").acceleration.length, 19);
assert.equal(boardTrackOf("wraith", "wraith_b_l").acceleration, null);
assert.equal(boardTrackOf("warthog", "warthog_b_g").acceleration.length, 19);

// 5. Verify turret component seats (component > 0) including mauler missing-marker node0 resolution
assert.equal(audit.turret_seats.length, 18);

const maulerBL = boardTrackOf("mauler", "mauler_g_b_l");
const maulerBR = boardTrackOf("mauler", "mauler_g_b_r");
const maulerRideG = audit.vehicles.mauler.ride.find((s) => s.label === "mauler_g");
const maulerCom = vehiclesJson.classes.find((v) => v.id === "mauler").inertia[0];
assert.equal(maulerBL.component, 1);
assert.equal(maulerBL.anchor_source, "component_node0");
assert.equal(maulerBL.anchor_node, 0);
assert.equal(maulerBR.anchor_source, "component_node0");
assert.deepEqual(maulerBL.anchor, maulerBR.anchor);
const distToCom = Math.hypot(
  maulerBL.anchor[0] - maulerCom[0],
  maulerBL.anchor[1] - maulerCom[1],
  maulerBL.anchor[2] - maulerCom[2]
);
assert.ok(distToCom > 0.4, `mauler_g_b_l anchor must be comp1 node0, not root COM (dist=${distToCom})`);
assert.equal(maulerRideG.anchor_source, "marker");
assert.equal(maulerRideG.anchor_node, 0);

const hogBG = boardTrackOf("warthog", "warthog_b_g");
const hogG = audit.vehicles.warthog.ride.find((s) => s.label === "warthog_g");
assert.equal(hogBG.component, 1);
assert.equal(hogBG.anchor_source, "marker");
assert.equal(hogBG.anchor_node, 3);
assert.deepEqual(hogBG.anchor, hogG.anchor);

const gaussBG = boardTrackOf("warthog_gauss", "warthog_b_g");
assert.equal(gaussBG.component, 1);
assert.equal(gaussBG.anchor_source, "marker");
assert.equal(gaussBG.anchor_node, 1);

console.log(
  `PASS verify_seat_camera_data: 97/97 seats + biped_camera evaluated via Halo 3 camera_track_splut ` +
    `(board_small=${dSmall.toFixed(3)}, board_med=${dMed.toFixed(3)}, board_large=${dLarge.toFixed(3)}, ` +
    `chopper_b=${dChopper.toFixed(3)} WU), 18/18 turret seats & MCC .map parity verified`
);
