import assert from "node:assert/strict";
import { FRAME_VERSION } from "../web/src/packs.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytes, frame, hud, json, transfer } from "./wasm_test.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "work", "scenery-test");
const WASM_PATH = path.join(ROOT, "web", "pkg", "h3_sim.wasm");
const DT = 1 / 30;
const SEED = 117;
const BTN_FIRE_PRIMARY = 1 << 0;

const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const round3 = (v) => v.map((x) => Number(x.toFixed(4)));

function distPointToAabb(p, min, max) {
  let sq = 0;
  for (let i = 0; i < 3; i++) {
    if (p[i] < min[i]) sq += (min[i] - p[i]) ** 2;
    else if (p[i] > max[i]) sq += (p[i] - max[i]) ** 2;
  }
  return Math.sqrt(sq);
}

function crateAabb(s, idx) {
  const n = s.sim_surface_vertices(idx);
  assert(n > 0, `scenery ${idx} has no collision surface vertices`);
  const verts = new Float32Array(s.memory.buffer, s.sim_surface_ptr(), n * 3);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < n; k++) {
    for (let a = 0; a < 3; a++) {
      const val = verts[k * 3 + a];
      if (val < min[a]) min[a] = val;
      if (val > max[a]) max[a] = val;
    }
  }
  s.sim_surface_vertices(-2);
  return {
    vertices: n,
    min,
    max,
    mid: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
  };
}

// Two recessed power cores have backing panels *inside* their model AABB.
// Require an actual triangle on the permanent level mesh for that case.
function hitsBackstop(s,p) {
  const n=s.sim_surface_vertices(-1);
  const a=new Float32Array(s.memory.buffer,s.sim_surface_ptr(),n*3);
  const dot=(x,y)=>x[0]*y[0]+x[1]*y[1]+x[2]*y[2];
  const eps=0.0001;
  let found=false;
  for(let i=0;i<a.length;i+=9) {
    if(p.some((v,k)=>v<Math.min(a[i+k],a[i+3+k],a[i+6+k])-eps ||
        v>Math.max(a[i+k],a[i+3+k],a[i+6+k])+eps)) continue;
    const u=p.map((_,k)=>a[i+3+k]-a[i+k]),v=p.map((_,k)=>a[i+6+k]-a[i+k]),w=p.map((x,k)=>x-a[i+k]);
    const uu=dot(u,u),vv=dot(v,v),uv=dot(u,v),uw=dot(u,w),vw=dot(v,w);
    const det=uu*vv-uv*uv;
    if (det<1e-16) continue;
    const b=(uw*vv-vw*uv)/det,c=(vw*uu-uw*uv)/det;
    if (b>=-eps && c>=-eps && b+c<=1+eps && Math.hypot(...w.map((x,k)=>x-u[k]*b-v[k]*c))<eps) {
      found=true; break;
    }
  }
  s.sim_surface_vertices(-2);
  return found;
}

function readVfx(fr) {
  const count = fr.h[11];
  const off = fr.h[12];
  const out = [];
  for (let i = 0; i < count; i++) {
    const o = off + i * 13;
    out.push({
      pos: [fr.f[o], fr.f[o + 1], fr.f[o + 2]],
      end: [fr.f[o + 3], fr.f[o + 4], fr.f[o + 5]],
      color: [fr.f[o + 6], fr.f[o + 7], fr.f[o + 8]],
      radius: fr.f[o + 9],
      age: fr.f[o + 10],
      kind: Math.round(fr.f[o + 11]),
      emitter: Math.round(fr.f[o + 12]),
    });
  }
  return out;
}

function readScenery(fr, idx) {
  const count = fr.h[16];
  const off = fr.h[17];
  assert(idx < count, `scenery index ${idx} out of range (${count})`);
  return { vis: fr.f[off + idx * 2], vitality: fr.f[off + idx * 2 + 1] };
}

async function initSimWithSpawn(wasmBytes, packs, baseMeta, spawnPos, spawnYaw) {
  const meta = structuredClone(baseMeta);
  meta.spawns = [
    {
      kind: "slayer_initial_spawn_point",
      team: 0,
      position: spawnPos,
      yaw: spawnYaw,
    },
  ];
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const s = instance.exports;
  const ptrs = [packs.coll, metaBytes, packs.sandbox, packs.models].map((b) =>
    transfer(s, b)
  );
  const rc = s.sim_init(...ptrs.flat(), 0, 0, SEED);
  for (const pair of ptrs) s.sim_free(...pair);
  if (rc !== 0) {
    const msg = new TextDecoder().decode(
      new Uint8Array(s.memory.buffer, s.sim_last_error_ptr(), s.sim_last_error_len())
    );
    throw new Error(`sim_init failed (${rc}): ${msg}`);
  }
  return s;
}

function checkAudioManifest(key) {
  const manifest = json("audio/manifest.json");
  const entry = manifest.clips?.[key];
  if (!entry) return { ok: false, reason: `audio manifest missing clip "${key}"` };
  const filePath = path.join(ROOT, "web", "assets", "audio", entry.file);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    return { ok: false, reason: `audio file missing or empty: ${entry.file}` };
  }
  return { ok: true, file: entry.file, duration: entry.duration };
}

async function testObject(wasmBytes, packs, baseMeta, setup) {
  const crate = baseMeta.crates[setup.index];
  const damageCenter = crate.damage.center;
  const failures = [];

  const approxYaw = Math.atan2(
    crate.position[1] - setup.spawnPos[1],
    crate.position[0] - setup.spawnPos[0]
  );
  const s = await initSimWithSpawn(
    wasmBytes,
    packs,
    baseMeta,
    setup.spawnPos,
    approxYaw
  );

  const aabb = crateAabb(s, setup.index);
  const initFrame = frame(s);
  assert.equal(initFrame.h[1], FRAME_VERSION, "H3RF version mismatch");
  assert.equal(initFrame.h[16], baseMeta.crates.length, "H3RF scenery count mismatch");

  for (let t = 0; t < 6; t++) {
    s.sim_set_player_input(0, 0, approxYaw, 0, 0, 0, -1, -1);
    s.sim_step(DT);
    const h = hud(s);
    const preSounds = (h.audio_events || []).filter((e) => e.key === "cov_damage_large");
    if (preSounds.length > 0) {
      failures.push(`unexpected pre-fire cov_damage_large audio on settle tick ${t + 1}`);
    }
  }

  const settleFrame = frame(s);
  const settleHud = hud(s);
  const u0Pos = [
    settleFrame.f[settleFrame.u],
    settleFrame.f[settleFrame.u + 1],
    settleFrame.f[settleFrame.u + 2],
  ];
  const camPos = [settleFrame.cam[0], settleFrame.cam[1], settleFrame.cam[2]];
  const settleDrift = dist3(u0Pos, setup.spawnPos);
  const preState = readScenery(settleFrame, setup.index);

  if (!settleHud.player.alive) failures.push("player dead after settle");
  if (!settleHud.player.grounded) failures.push("player not grounded on walkable spawn");
  if (settleHud.player.shield < 0.999 || settleHud.player.body < 0.999) {
    failures.push(
      `pre-existing overlap/settle damage: shield=${settleHud.player.shield}, body=${settleHud.player.body}`
    );
  }
  if (settleDrift > 0.05) {
    failures.push(`excessive settle drift ${settleDrift.toFixed(4)} WU`);
  }
  if (preState.vis !== 1 || preState.vitality !== 1) {
    failures.push(`scenery not intact before firing: vis=${preState.vis}, vit=${preState.vitality}`);
  }
  if (readVfx(settleFrame).some((v) => v.kind === 3)) {
    failures.push("pre-existing explosion VFX before firing");
  }

  const dx = aabb.mid[0] - camPos[0];
  const dy = aabb.mid[1] - camPos[1];
  const dz = aabb.mid[2] - camPos[2];
  const yaw = Math.atan2(dy, dx);
  const pitch = Math.atan2(dz, Math.hypot(dx, dy));

  const impacts = [];
  const explosionVfx = [];
  const explosionAudio = [];
  let minVitality = preState.vitality;
  let destroyedTick = -1;
  let shotsAtDestroy = 0;
  let prevFireSeq = settleHud.player.fire_seq;

  for (let t = 1; t <= 150; t++) {
    s.sim_set_player_input(0, 0, yaw, pitch, BTN_FIRE_PRIMARY, 0, -1, -1);
    s.sim_step(DT);
    const fr = frame(s);
    const h = hud(s);
    const sc = readScenery(fr, setup.index);
    if (sc.vitality < minVitality) minVitality = sc.vitality;

    for (const v of readVfx(fr)) {
      if (v.kind === 0 && v.age < 0.1) {
        const last = impacts[impacts.length - 1];
        if (!last || dist3(last.pos, v.end) > 1e-4 || last.tick !== t) {
          impacts.push({
            tick: t,
            pos: v.end,
            distFromCam: dist3(camPos, v.end),
            distToCrateAabb: distPointToAabb(v.end, aabb.min, aabb.max),
          });
        }
      }
      if (v.kind === 3 && dist3(v.pos, damageCenter) < 0.1) {
        explosionVfx.push({ tick: t, pos: v.pos, radius: v.radius, color: v.color });
      }
    }

    for (const ev of h.audio_events || []) {
      if (ev.key === "cov_damage_large" && ev.pos && dist3(ev.pos, damageCenter) < 0.1) {
        explosionAudio.push({ tick: t, key: ev.key, pos: ev.pos, gain: ev.gain });
      }
    }

    if (h.player.fire_seq > prevFireSeq) prevFireSeq = h.player.fire_seq;

    if (sc.vis <= 0) {
      destroyedTick = t;
      shotsAtDestroy = h.player.fire_seq;
      break;
    }
  }

  const endHud = hud(s);
  const endFrame = frame(s);
  const endScenery = readScenery(endFrame, setup.index);
  const totalShots = destroyedTick > 0 ? shotsAtDestroy : endHud.player.fire_seq;

  if (totalShots === 0) {
    failures.push("weapon failed to fire with held primary action");
  }
  if (destroyedTick < 0) {
    failures.push(
      `object was not destroyed after ${totalShots} shots (minVitality=${minVitality.toFixed(3)}, endVis=${endScenery.vis})`
    );
  } else {
    if (endScenery.vis !== 0) {
      failures.push(`render visibility not cleared after destruction (vis=${endScenery.vis})`);
    }
    if (endScenery.vitality !== 0) {
      failures.push(`vitality not zero after destruction (vitality=${endScenery.vitality})`);
    }
    if (explosionVfx.length === 0) {
      failures.push("missing explosion VFX (VfxKind::Explosion / kind=3) near damage.center");
    } else if (!explosionVfx.some((v) => v.radius > 0)) {
      failures.push("explosion VFX had non-positive radius");
    }
    if (explosionAudio.length === 0) {
      failures.push('missing "cov_damage_large" audio event near damage.center');
    }
  }

  const firstImpact = impacts[0] || null;
  const lastImpact = impacts[impacts.length - 1] || null;
  const crateHits = impacts.filter((imp) => imp.distToCrateAabb <= 0.005);
  if (crateHits.length === 0) {
    failures.push(
      firstImpact
        ? `no projectile impacted crate collision AABB; first impact at [${round3(firstImpact.pos).join(", ")}] is ${firstImpact.distToCrateAabb.toFixed(4)} WU outside crate AABB`
        : "no projectile tracer impacts observed"
    );
  }

  let probeImpact = null;
  if (destroyedTick > 0) {
    for (let t = 0; t < 6; t++) {
      s.sim_set_player_input(0, 0, yaw, pitch, 0, 0, -1, -1);
      s.sim_step(DT);
    }
    const beforeProbeSeq = hud(s).player.fire_seq;
    let probeFired = false;
    for (let t = 1; t <= 45; t++) {
      const btn = probeFired ? 0 : BTN_FIRE_PRIMARY;
      s.sim_set_player_input(0, 0, yaw, pitch, btn, 0, -1, -1);
      s.sim_step(DT);
      const fr = frame(s);
      const h = hud(s);
      if (!probeFired && h.player.fire_seq > beforeProbeSeq) {
        probeFired = true;
      }
      if (probeFired) {
        const tracer = readVfx(fr).find((v) => v.kind === 0);
        if (tracer) {
          probeImpact = {
            pos: tracer.end,
            distFromCam: dist3(camPos, tracer.end),
            distToCrateAabb: distPointToAabb(tracer.end, aabb.min, aabb.max),
          };
          break;
        }
      }
    }
    if (!probeImpact) {
      failures.push("post-destruction probe shot did not produce a terminating tracer");
    } else if (
      firstImpact &&
      (probeImpact.distFromCam <= firstImpact.distFromCam + 0.15 ||
        (probeImpact.distToCrateAabb <= 0.02 && !hitsBackstop(s,probeImpact.pos)))
    ) {
      failures.push(
        `collision not removed after destruction: pre-dist=${firstImpact.distFromCam.toFixed(3)}, post-dist=${probeImpact.distFromCam.toFixed(3)}, postDistToAabb=${probeImpact.distToCrateAabb.toFixed(4)}`
      );
    }
  }

  return {
    index: setup.index,
    id: crate.id,
    instance: crate.damage.instances[0],
    setup: {
      source: setup.source,
      spawnPos: round3(setup.spawnPos),
      settledPos: round3(u0Pos),
      camPos: round3(camPos),
      targetMid: round3(aabb.mid),
      damageCenter: round3(damageCenter),
      crateAabbMin: round3(aabb.min),
      crateAabbMax: round3(aabb.max),
      distToTarget: Number(dist3(camPos, aabb.mid).toFixed(4)),
      distToDamageCenter: Number(dist3(u0Pos, damageCenter).toFixed(4)),
      yaw: Number(yaw.toFixed(4)),
      pitch: Number(pitch.toFixed(4)),
      weapon: settleHud.player.weapon_id,
      grounded: settleHud.player.grounded,
      settleDrift: Number(settleDrift.toFixed(4)),
    },
    shotsFired: totalShots,
    impactsRecorded: impacts.length,
    crateHits: crateHits.length,
    firstImpact: firstImpact
      ? {
          pos: round3(firstImpact.pos),
          distFromCam: Number(firstImpact.distFromCam.toFixed(4)),
          distToCrateAabb: Number(firstImpact.distToCrateAabb.toFixed(4)),
        }
      : null,
    lastImpact: lastImpact
      ? {
          pos: round3(lastImpact.pos),
          distFromCam: Number(lastImpact.distFromCam.toFixed(4)),
          distToCrateAabb: Number(lastImpact.distToCrateAabb.toFixed(4)),
        }
      : null,
    probeImpactAfterDestroy: probeImpact
      ? {
          pos: round3(probeImpact.pos),
          distFromCam: Number(probeImpact.distFromCam.toFixed(4)),
          distToCrateAabb: Number(probeImpact.distToCrateAabb.toFixed(4)),
        }
      : null,
    minVitality: Number(minVitality.toFixed(4)),
    destroyedTick,
    endVis: endScenery.vis,
    explosionVfxCount: explosionVfx.length,
    explosionVfxSample: explosionVfx[0]
      ? {
          tick: explosionVfx[0].tick,
          pos: round3(explosionVfx[0].pos),
          radius: explosionVfx[0].radius,
        }
      : null,
    explosionAudioCount: explosionAudio.length,
    explosionAudioSample: explosionAudio[0]
      ? {
          tick: explosionAudio[0].tick,
          key: explosionAudio[0].key,
          pos: round3(explosionAudio[0].pos),
        }
      : null,
    passed: failures.length === 0,
    failures,
  };
}

async function main() {
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const baseMeta = json("guardian_meta.json");
  assert.equal(baseMeta.crates.length, 6, "expected 6 Guardian destructible crates");

  const audioCheck = checkAudioManifest("cov_damage_large");
  assert(audioCheck.ok, audioCheck.reason);

  const packs = {
    coll: bytes("guardian_collision.bin"),
    sandbox: bytes("sandbox_data.json"),
    models: bytes("models_manifest.json"),
  };

  const setups = [
    { index: 0, source: "guardian_meta.spawns[48]", spawnPos: baseMeta.spawns[48].position },
    { index: 1, source: "walkable_floor_near_crate_1", spawnPos: [-2.501, -18.748, 18.989] },
    { index: 2, source: "walkable_floor_near_crate_2", spawnPos: [6.546, -11.436, 19.694] },
    { index: 3, source: "guardian_meta.spawns[47]", spawnPos: baseMeta.spawns[47].position },
    { index: 4, source: "guardian_meta.spawns[47]", spawnPos: baseMeta.spawns[47].position },
    { index: 5, source: "guardian_meta.spawns[53]", spawnPos: baseMeta.spawns[53].position },
  ];

  const results = [];
  for (const setup of setups) {
    results.push(await testObject(wasmBytes, packs, baseMeta, setup));
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const report = {
    wasmPath: "web/pkg/h3_sim.wasm",
    seed: SEED,
    audioAsset: audioCheck,
    passedCount: results.filter((r) => r.passed).length,
    totalCount: results.length,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));

  for (const r of results) {
    const tag = r.passed ? "PASS" : "FAIL";
    console.log(
      `[${tag}] crate[${r.index}] ${r.id} (inst ${r.instance}) | spawn=${r.setup.source} [${r.setup.spawnPos.join(", ")}] -> target [${r.setup.targetMid.join(", ")}] (${r.setup.distToTarget} WU)`
    );
    console.log(
      `       shots=${r.shotsFired} crateHits=${r.crateHits}/${r.impactsRecorded} minVit=${r.minVitality} destroyedTick=${r.destroyedTick} endVis=${r.endVis} vfx=${r.explosionVfxCount} audio=${r.explosionAudioCount}`
    );
    if (r.firstImpact) {
      console.log(
        `       firstImpact=[${r.firstImpact.pos.join(", ")}] (dCam=${r.firstImpact.distFromCam}, dAabb=${r.firstImpact.distToCrateAabb})`
      );
    }
    if (r.probeImpactAfterDestroy) {
      console.log(
        `       postDestroyProbe=[${r.probeImpactAfterDestroy.pos.join(", ")}] (dCam=${r.probeImpactAfterDestroy.distFromCam}, dAabb=${r.probeImpactAfterDestroy.distToCrateAabb})`
      );
    }
    for (const f of r.failures) {
      console.log(`       FAILURE: ${f}`);
    }
  }

  console.log(
    `\nSummary: ${report.passedCount}/${report.totalCount} Guardian destructible objects passed (report written to work/scenery-test/report.json)`
  );
  if (report.passedCount !== report.totalCount) {
    process.exitCode = 1;
  }
}

await main();
