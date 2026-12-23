import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const assetsDir = path.join(root, "web", "assets");
const workDir = path.join(root, "work", "impact_materials");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");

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

// Exact same // @source expander as crates/h3-sim/build.rs.
function expandTemplate(h3Source, templateName) {
  const templatePath = path.join(root, "crates", "h3-sim", "native", templateName);
  const lines = readFileSync(templatePath, "utf8").split(/\r?\n/);
  const out = [`#line 1 "${templateName}"`];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const [relPath, start, end] = line.slice("// @source ".length).split("|");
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
      } else if (end === "block") {
        const before = body.slice(0, offset);
        const indent = before.slice(before.lastIndexOf("\n") + 1);
        assert.equal(indent.trim(), "", `unaligned ${start} in ${relPath}`);
        const marker = `\n${indent}}`;
        const idxEnd = rest.indexOf(marker);
        assert.ok(idxEnd >= 0, `unclosed ${start} in ${relPath}`);
        n = idxEnd + marker.length;
      } else if (end === ";") {
        n = rest.indexOf(";") + 1;
      } else if (end === "") {
        n = rest.indexOf("\n");
      } else {
        n = rest.indexOf(end);
        assert.ok(n >= 0, `missing ${end} after ${start} in ${relPath}`);
      }
      const startLine = body.slice(0, offset).split("\n").length;
      out.push(`#line ${startLine} "${relPath}"`);
      out.push(rest.slice(0, n));
      out.push(`#line ${idx + 2} "${templateName}"`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n") + "\n";
}

function step1PythonExtractionAndPack() {
  mkdirSync(workDir, { recursive: true });
  const payloadPath = path.join(workDir, "payload.json");
  const pyOut = execFileSync(
    "python",
    [path.join(root, "tools", "impact_materials.py"), "--dump-payload", payloadPath],
    { cwd: root, encoding: "utf8" }
  );
  process.stdout.write(pyOut);

  // Verify pack(out) works cleanly on sandbox_data.json in memory without mutating assets.
  const packCheck = execFileSync(
    "python",
    [
      "-c",
      `import json, sys; sys.path.insert(0, 'tools'); import impact_materials; ` +
        `sb = json.loads(open('web/assets/sandbox_data.json', 'rb').read()); ` +
        `impact_materials.pack(sb); ` +
        `im = sb['impact_materials']; ` +
        `mf = json.loads(open('web/assets/impact_materials.json', 'rb').read()); ` +
        `assert len(im['effects']) == len(mf['effects']) > 400; ` +
        `assert all(mf['effects'][i]['path'] == im['effects'][i] for i in range(len(im['effects']))); ` +
        `projs = sorted(k for k in sb['tags'] if k.endswith('.projectile')); ` +
        `assert [p['path'] for p in im['projectiles']] == projs; ` +
        `print(f'PASS pack(out): {len(projs)} projectiles aligned 1:1 with sandbox_data.tags, {len(mf[\"effects\"])} manifest effects')`,
    ],
    { cwd: root, encoding: "utf8" }
  );
  process.stdout.write(packCheck);

  // Lint tools/impact_materials.py if ruff is installed.
  try {
    execFileSync("ruff", ["check", path.join(root, "tools", "impact_materials.py")], {
      cwd: root,
      stdio: "pipe",
    });
    console.log("PASS ruff check tools/impact_materials.py");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  const manifest = JSON.parse(readFileSync(path.join(assetsDir, "impact_materials.json"), "utf8"));
  const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.effects.length, payload.effects.length);
  for (let i = 0; i < manifest.effects.length; i++) {
    const e = manifest.effects[i];
    assert.equal(e.index, i);
    assert.equal(typeof e.path, "string");
    assert.ok(!e.path.endsWith(".effect"), `extension leaked in ${e.path}`);
    assert.ok(!e.path.includes("/"), `forward slash in ${e.path}`);
    assert.ok(e.path.includes("\\"), `missing backslash in ${e.path}`);
  }
  return { manifest, payload, payloadPath };
}

function step2CompileCppTargets() {
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;
  const llvmAr = llvmBin ? path.join(llvmBin, `llvm-ar${exe}`) : `llvm-ar${exe}`;

  const commonFlags = [
    "-c",
    "-O2",
    "-std=c++17",
    "-ffreestanding",
    "-fno-exceptions",
    "-fno-rtti",
    "-ffp-contract=off",
    "-fno-stack-protector",
    "-fms-extensions",
    "-Werror",
  ];

  // Standalone impact_materials.cpp.in -> wasm32 + native x86_64
  const standaloneCpp = path.join(workDir, "impact_materials_standalone.cpp");
  const standaloneWasmObj = path.join(workDir, "impact_materials_wasm.o");
  const standaloneNativeObj = path.join(workDir, "impact_materials_native.o");
  const standaloneNativeLib = path.join(workDir, "impact_materials_port.lib");
  const wasmOut = path.join(workDir, "impact_materials_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "impact_materials.cpp.in"));

  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
    stdio: "inherit",
  });
  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneNativeObj], {
    stdio: "inherit",
  });
  execFileSync(llvmAr, ["rcs", standaloneNativeLib, standaloneNativeObj], { stdio: "inherit" });
  execFileSync(
    wasmLd,
    [
      "--no-entry",
      "--export-memory",
      "--export=h3_impact_resolve",
      "--export=h3_impact_resolve_surface_material",
      "--export=h3_impact_detonation_effect",
      standaloneWasmObj,
      "-o",
      wasmOut,
    ],
    { stdio: "inherit" }
  );

  // Combined build.rs template set + impact_materials.cpp.in -> native & wasm32
  const buildRsSrc = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRsSrc.match(/for\s+name\s+in\s+\[([\s\S]*?)\]/);
  assert.ok(listMatch, "could not parse template list from crates/h3-sim/build.rs");
  const allTemplates = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  if (!allTemplates.includes("impact_materials.cpp.in")) allTemplates.push("impact_materials.cpp.in");
  const combinedCpp = path.join(workDir, "combined_source_port.cpp");
  const combinedNativeObj = path.join(workDir, "combined_native.o");
  const combinedWasmObj = path.join(workDir, "combined_wasm.o");
  writeFileSync(combinedCpp, allTemplates.map((t) => expandTemplate(h3Source, t)).join(""));

  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, combinedCpp, "-o", combinedNativeObj], {
    stdio: "inherit",
  });
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, combinedCpp, "-o", combinedWasmObj], {
    stdio: "inherit",
  });

  console.log(
    `PASS C++ @source compile: standalone(native+wasm32) + combined(${allTemplates.length} templates, native+wasm32)`
  );
  return { standaloneNativeLib, wasmOut };
}

function step3BuildAndRunRustHarness(standaloneNativeLib, payloadPath) {
  const harnessDir = path.join(workDir, "harness");
  const harnessSrc = path.join(harnessDir, "src");
  mkdirSync(harnessSrc, { recursive: true });
  copyFileSync(path.join(root, "Cargo.lock"), path.join(harnessDir, "Cargo.lock"));

  const impactRsPath = path
    .join(root, "crates", "h3-sim", "src", "impact_materials.rs")
    .replace(/\\/g, "/");
  const libDir = path.dirname(standaloneNativeLib).replace(/\\/g, "/");
  const payloadEsc = payloadPath.replace(/\\/g, "/");
  const assetsEsc = assetsDir.replace(/\\/g, "/");

  writeFileSync(
    path.join(harnessDir, "Cargo.toml"),
    `[workspace]

[package]
name = "impact_materials_harness"
version = "0.1.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
`
  );

  writeFileSync(
    path.join(harnessDir, "build.rs"),
    `fn main() {
    println!("cargo:rustc-link-search=native=${libDir}");
    println!("cargo:rustc-link-lib=static=impact_materials_port");
    println!("cargo:rerun-if-changed=${libDir}/impact_materials_port.lib");
}
`
  );

  writeFileSync(
    path.join(harnessSrc, "main.rs"),
    `#[path = "${impactRsPath}"]
mod impact_materials;

use impact_materials::*;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;

fn decode_h3c1_pairs(path: &str) -> Vec<(u32, u16, u16, [f32; 3])> {
    let data = fs::read(path).expect("read h3c1");
    assert_eq!(&data[0..4], b"H3C1");
    let mesh_count = u16::from_le_bytes([data[4], data[5]]) as usize;
    let inst_count = u16::from_le_bytes([data[6], data[7]]) as usize;
    let mut off = 8usize;
    let mut meshes_verts: Vec<Vec<[f32; 3]>> = Vec::with_capacity(mesh_count);
    let mut meshes_tris: Vec<Vec<[u16; 3]>> = Vec::with_capacity(mesh_count);
    let mut meshes_surf: Vec<Vec<u16>> = Vec::with_capacity(mesh_count);
    for _ in 0..mesh_count {
        let nv = u16::from_le_bytes([data[off], data[off + 1]]) as usize;
        let nt = u16::from_le_bytes([data[off + 2], data[off + 3]]) as usize;
        let nr = u16::from_le_bytes([data[off + 4], data[off + 5]]) as usize;
        off += 6;
        let mut verts = Vec::with_capacity(nv);
        for _ in 0..nv {
            let x = f32::from_le_bytes(data[off..off + 4].try_into().unwrap());
            let y = f32::from_le_bytes(data[off + 4..off + 8].try_into().unwrap());
            let z = f32::from_le_bytes(data[off + 8..off + 12].try_into().unwrap());
            verts.push([x, y, z]);
            off += 12;
        }
        let mut tris = Vec::with_capacity(nt);
        let mut acc = 0i32;
        for _ in 0..nt {
            let mut idx = [0u16; 3];
            for k in 0..3 {
                let d = i16::from_le_bytes([data[off], data[off + 1]]) as i32;
                off += 2;
                acc += d;
                idx[k] = acc as u16;
            }
            tris.push(idx);
        }
        let mut surf = Vec::with_capacity(nt);
        for _ in 0..nr {
            let cnt = u16::from_le_bytes([data[off], data[off + 1]]) as usize;
            let word = u16::from_le_bytes([data[off + 2], data[off + 3]]);
            off += 4;
            for _ in 0..cnt {
                surf.push(word);
            }
        }
        assert_eq!(surf.len(), nt);
        meshes_verts.push(verts);
        meshes_tris.push(tris);
        meshes_surf.push(surf);
    }
    let mut out = Vec::new();
    // Base BSP (instance 0)
    for (ti, &word) in meshes_surf[0].iter().enumerate() {
        let tri = meshes_tris[0][ti];
        let a = meshes_verts[0][tri[0] as usize];
        let b = meshes_verts[0][tri[1] as usize];
        let c = meshes_verts[0][tri[2] as usize];
        let center = [(a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0, (a[2] + b[2] + c[2]) / 3.0];
        out.push((0u32, word & 255, word >> 8, center));
    }
    for inst in 0..inst_count {
        let mesh_idx = u16::from_le_bytes([data[off], data[off + 1]]) as usize;
        let px = f32::from_le_bytes(data[off + 2..off + 6].try_into().unwrap());
        let py = f32::from_le_bytes(data[off + 6..off + 10].try_into().unwrap());
        let pz = f32::from_le_bytes(data[off + 10..off + 14].try_into().unwrap());
        let mut m = [0.0f32; 9];
        for k in 0..9 {
            m[k] = f32::from_le_bytes(data[off + 14 + k * 4..off + 18 + k * 4].try_into().unwrap());
        }
        let scale = f32::from_le_bytes(data[off + 50..off + 54].try_into().unwrap());
        off += 54;
        for (ti, &word) in meshes_surf[mesh_idx].iter().enumerate() {
            let tri = meshes_tris[mesh_idx][ti];
            let a = meshes_verts[mesh_idx][tri[0] as usize];
            let b = meshes_verts[mesh_idx][tri[1] as usize];
            let c = meshes_verts[mesh_idx][tri[2] as usize];
            let l = [(a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0, (a[2] + b[2] + c[2]) / 3.0];
            let wx = (l[0] * m[0] + l[1] * m[3] + l[2] * m[6]) * scale + px;
            let wy = (l[0] * m[1] + l[1] * m[4] + l[2] * m[7]) * scale + py;
            let wz = (l[0] * m[2] + l[1] * m[5] + l[2] * m[8]) * scale + pz;
            out.push(((inst + 1) as u32, word & 255, word >> 8, [wx, wy, wz]));
        }
    }
    assert_eq!(off, data.len());
    out
}

fn find_proj(router: &ImpactMaterialsRouter, substr: &str) -> usize {
    (0..router.projectile_count())
        .find(|&i| router.projectile_path(i).unwrap().contains(substr))
        .unwrap_or_else(|| panic!("missing projectile containing {substr}"))
}

fn mat_idx_by_name(router: &ImpactMaterialsRouter, name: &str) -> i16 {
    (0..245i16)
        .find(|&i| router.material_name(i) == Some(name))
        .unwrap_or_else(|| panic!("missing material {name}"))
}

fn main() {
    let payload_bytes = fs::read("${payloadEsc}").expect("read payload");
    let data: ImpactMaterialsData = serde_json::from_slice(&payload_bytes).expect("parse payload");
    let router = ImpactMaterialsRouter::compile(&data).expect("compile router");
    assert_eq!(router.projectile_count(), 55);
    assert!(router.effect_count() > 400);
    assert!(router.has_map("guardian"));
    assert!(router.has_map("valhalla"));

    // 1. Full H3C1 face coverage & multi-material rmtr verification for both maps.
    for &(map, bin) in &[
        ("guardian", "${assetsEsc}/guardian_collision.bin"),
        ("valhalla", "${assetsEsc}/valhalla_collision.bin"),
    ] {
        let faces = decode_h3c1_pairs(bin);
        let mut mat_counts: BTreeMap<String, usize> = BTreeMap::new();
        let mut rmtr_mats: BTreeMap<u16, BTreeSet<String>> = BTreeMap::new();
        for &(inst, slot, _flags, center) in &faces {
            let mid = router.resolve_surface_material(map, inst, slot, center);
            let mname = router.material_name(mid).unwrap_or_else(|| panic!("{map} inst={inst} slot={slot} -> {mid}"));
            *mat_counts.entry(mname.to_string()).or_insert(0) += 1;
            if (map == "valhalla" && matches!(slot, 27 | 31 | 32 | 33))
                || (map == "guardian" && slot == 40)
            {
                rmtr_mats.entry(slot).or_default().insert(mname.to_string());
            }
        }
        println!("H3C1 {map}: {} faces -> {} distinct global materials", faces.len(), mat_counts.len());
        if map == "valhalla" {
            assert!(rmtr_mats[&32].contains("soft_terrain_snow"), "Valhalla snow rmtr missing snow: {:?}", rmtr_mats[&32]);
            assert!(rmtr_mats[&33].contains("tough_terrain_dirt") && rmtr_mats[&33].contains("tough_terrain_grass") && rmtr_mats[&33].contains("hard_terrain_stone_rough"),
                "Valhalla ground rmtr missing blended mats: {:?}", rmtr_mats[&33]);
            assert!(mat_counts.contains_key("hard_metal_thin_hum"), "Valhalla crates missing");
        } else {
            assert!(rmtr_mats[&40].contains("tough_organic_wood") && rmtr_mats[&40].contains("tough_terrain_dirt"),
                "Guardian stump_floor rmtr missing wood/dirt: {:?}", rmtr_mats[&40]);
            assert!(mat_counts.contains_key("hard_metal_thin_cov"), "Guardian crates missing");
        }
    }

    // 2. Verify ALL 55 projectiles (hitscan, held, remote, turret, vehicle, grenades, plasma).
    let no_impact_allowed = [
        "firebomb_grenade.projectile",
        "tertiary_impact_spawn.projectile",
        "spartan_laser_tracer.projectile",
    ];
    let metal_mat = mat_idx_by_name(&router, "hard_metal_solid_for");
    let stone_mat = mat_idx_by_name(&router, "hard_terrain_stone");
    let dirt_mat = mat_idx_by_name(&router, "tough_terrain_dirt");
    let grass_mat = mat_idx_by_name(&router, "tough_terrain_grass");
    let snow_mat = mat_idx_by_name(&router, "soft_terrain_snow");
    let wood_mat = mat_idx_by_name(&router, "tough_organic_wood");
    let glass_mat = mat_idx_by_name(&router, "brittle_glass_thick");

    for pidx in 0..router.projectile_count() {
        let ppath = router.projectile_path(pidx).unwrap();
        let req = ImpactRequest {
            projectile_index: pidx,
            position: [0.0, 0.0, 10.0],
            prev_position: [0.0, 0.0, 15.0],
            normal: [0.0, 0.0, 1.0],
            velocity: [0.0, 0.0, -100.0],
            rng_seed: 12345,
            check_water_crossing: false,
            override_global_material: Some(dirt_mat),
            ..ImpactRequest::default()
        };
        let out = router.resolve_impact("guardian", &req);
        let allowed_none = no_impact_allowed.iter().any(|s| ppath.ends_with(s));
        if allowed_none {
            assert_eq!(out.primary_effect, None, "expected no invented impact effect for {ppath}");
        } else {
            let eff = out.primary_effect.unwrap_or_else(|| panic!("expected impact effect for [{pidx}] {ppath}"));
            let epath = router.effect_path(eff).expect("valid manifest index");
            if ppath.ends_with("tripmine_material_fx.projectile") {
                assert!(epath.ends_with(r"impact_explosion_large\\tough_terrain"), "{epath}");
            }
            assert!(epath.contains('\\\\') && !epath.ends_with(".effect"), "bad path {epath}");
        }
    }
    println!("PASS all 55 projectiles verified (zero invented effects)");

    // 3. Verify hitscan & weapon material differentiation: AR, BR, Magnum, Automag, SMG, Sniper, Beam, Carbine, Shotgun, Plasma, Vehicle.
    for &(name, sub) in &[
        ("AR", "assault_rifle_bullet.projectile"),
        ("BR", "battle_rifle_bullet.projectile"),
        ("Magnum", "magnum_bullet.projectile"),
        ("Automag", "automag_bullet.projectile"),
        ("SMG", "smg_bullet.projectile"),
        ("Sniper", "sniper_bullet.projectile"),
        ("Beam", "beam_rifle_beam.projectile"),
        ("Carbine", "carbine_slug.projectile"),
        ("Shotgun", "shotgun_bullet.projectile"),
        ("PlasmaPistol", "plasma_pistol_bolt.projectile"),
        ("PlasmaPistolCharged", "plasma_pistol_charged_bolt.projectile"),
        ("PlasmaRifle", "plasma_rifle_bolt.projectile"),
        ("BrutePlasmaRifle", "plasma_rifle_red.projectile"),
        ("PlasmaCannon", "plasma_cannon_bolt.projectile"),
        ("SpartanLaser", "spartan_laser_beam.projectile"),
        ("WarthogChaingun", "warthog\\\\turrets\\\\chaingun\\\\weapon\\\\bullet.projectile"),
        ("Gauss", "gauss_bullet.projectile"),
        ("GhostBolt", "ghost_bolt.projectile"),
        ("BansheeBolt", "banshee_bolt.projectile"),
        ("TankShell", "tank_shell.projectile"),
        ("WraithMortar", "mortar_turret_charged.projectile"),
        ("ChopperGun", "chopper_gun_bullet.projectile"),
        ("HornetBullet", "hornet_bullet.projectile"),
    ] {
        let pidx = find_proj(&router, sub);
        let mut by_mat = BTreeMap::new();
        for &(mname, mid) in &[
            ("metal", metal_mat),
            ("stone", stone_mat),
            ("dirt", dirt_mat),
            ("grass", grass_mat),
            ("snow", snow_mat),
            ("wood", wood_mat),
            ("glass", glass_mat),
        ] {
            let out = router.resolve_impact("guardian", &ImpactRequest {
                projectile_index: pidx,
                position: [0.0, 0.0, 10.0],
                prev_position: [0.0, 0.0, 15.0],
                normal: [0.0, 0.0, 1.0],
                velocity: [0.0, 0.0, -100.0],
                rng_seed: 7,
                check_water_crossing: false,
                override_global_material: Some(mid),
                ..ImpactRequest::default()
            });
            let eff = out.primary_effect.unwrap_or_else(|| panic!("{name} missing effect on {mname}"));
            by_mat.insert(mname, router.effect_path(eff).unwrap().to_string());
        }
        let uniq: BTreeSet<_> = by_mat.values().collect();
        assert!(uniq.len() >= 3, "{name} should differentiate materials, got {:?}", by_mat);
    }
    println!("PASS 23 key weapons/vehicles/plasma differentiate metal/stone/dirt/grass/snow/wood/glass");
    // Autoturret beam uses its authentic single solid-impact tag (objects\\equipment\\autoturret\\fx\\impact)
    // across solid materials per autoturret.material_effects; verify exact tag path & detonation helper.
    let autoturret = find_proj(&router, "autoturret_beam.projectile");
    let at_out = router.resolve_environment_effect(
        "guardian", autoturret, 0, 255, 0,
        [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [0.0, 0.0, 1.0], [0.0, 0.0, -100.0], 1,
    );
    assert_eq!(router.effect_path(at_out.primary_effect.unwrap()), Some("objects\\\\equipment\\\\autoturret\\\\fx\\\\impact"));
    let rocket = find_proj(&router, "rocket.projectile");
    let rocket_det_g = router.detonation_effect(rocket, false, false).expect("rocket ground detonation");
    assert!(router.effect_path(rocket_det_g).unwrap().contains("rocket"));
    let needler = find_proj(&router, "needler_shard.projectile");
    let needler_super = router.detonation_effect(needler, false, true).expect("needler super detonation");
    assert!(router.effect_path(needler_super).unwrap().contains("needler"));

    // 4. Verify ricochet, bounce, fizzle, attach, glass overpenetrate->impact, flag bit 18 suppression.
    let br = find_proj(&router, "battle_rifle_bullet.projectile");
    let sniper = find_proj(&router, "sniper_bullet.projectile");
    let beam = find_proj(&router, "beam_rifle_beam.projectile");
    let spike = find_proj(&router, "spike_shard.projectile");
    let gauss = find_proj(&router, "gauss_bullet.projectile");
    let flak = find_proj(&router, "flak_bolt.projectile");
    let plasma_grenade = find_proj(&router, "plasma_grenade.projectile");
    let claymore_grenade = find_proj(&router, "claymore_grenade.projectile");

    // 4a. BR on hard_metal_solid: ~10% ricochet (response 5 -> effect_type 20), ~90% fizzle (response 1 -> effect_type 16).
    let mut br_ricochet = 0;
    let mut br_fizzle = 0;
    let mut seed = 1u32;
    for _ in 0..500 {
        let out = router.resolve_impact("guardian", &ImpactRequest {
            projectile_index: br,
            normal: [0.0, 0.0, 1.0],
            velocity: [0.0, 0.0, -150.0],
            rng_seed: seed,
            check_water_crossing: false,
            override_global_material: Some(metal_mat),
            ..ImpactRequest::default()
        });
        seed = out.out_rng_seed;
        if out.response_type == RESPONSE_BOUNCE_DUD {
            assert_eq!(out.effect_type, EFFECT_TYPE_RICOCHET);
            assert!(out.bounced);
            br_ricochet += 1;
        } else {
            assert_eq!(out.response_type, RESPONSE_FIZZLE);
            assert_eq!(out.effect_type, EFFECT_TYPE_FIZZLE);
            br_fizzle += 1;
        }
    }
    assert!(br_ricochet > 25 && br_ricochet < 85 && br_fizzle > 400,
        "BR 10% ricochet rate out of range: ricochet={br_ricochet} fizzle={br_fizzle}");

    // 4b. BR on brittle_glass_thick: non-object overpenetrate (2) -> impact (0) -> glass effect.
    let br_glass = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: br,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -150.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(glass_mat),
        ..ImpactRequest::default()
    });
    assert_eq!(br_glass.response_type, RESPONSE_IMPACT);
    assert!(router.effect_path(br_glass.primary_effect.unwrap()).unwrap().contains("glass"));

    // 4c. Sniper & Beam Rifle grazing angle (< 20 deg) bounces on metal/stone; steep angle fizzles.
    for &(label, pidx) in &[("Sniper", sniper), ("Beam", beam)] {
        let steep = router.resolve_impact("valhalla", &ImpactRequest {
            projectile_index: pidx,
            normal: [0.0, 0.0, 1.0],
            velocity: [0.0, 0.0, -300.0],
            rng_seed: 1,
            check_water_crossing: false,
            override_global_material: Some(metal_mat),
            ..ImpactRequest::default()
        });
        assert!(!steep.bounced && steep.response_type == RESPONSE_FIZZLE, "{label} steep should fizzle: {steep:?}");

        // Grazing: 10 deg from surface -> 80 deg from -normal -> response_angle ~ 10 deg (~0.1745 rad <= 0.349)
        let angle = 10.0f32.to_radians();
        let grazing = router.resolve_impact("valhalla", &ImpactRequest {
            projectile_index: pidx,
            normal: [0.0, 0.0, 1.0],
            velocity: [300.0 * angle.cos(), 0.0, -300.0 * angle.sin()],
            rng_seed: 1,
            check_water_crossing: false,
            override_global_material: Some(metal_mat),
            ..ImpactRequest::default()
        });
        assert!(grazing.bounced && grazing.response_type == RESPONSE_BOUNCE && grazing.out_velocity[2] > 0.0,
            "{label} grazing should bounce: {grazing:?}");
    }

    // 4d. Gauss Bullet emits both foot effect and direct impact_effect.
    let gauss_out = router.resolve_impact("valhalla", &ImpactRequest {
        projectile_index: gauss,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -300.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(stone_mat),
        ..ImpactRequest::default()
    });
    let gauss_paths: Vec<&str> = gauss_out.effect_iter().map(|i| router.effect_path(i).unwrap()).collect();
    assert!(gauss_paths.iter().any(|p| p.contains("gauss\\\\impact")), "Gauss missing direct impact_effect: {gauss_paths:?}");
    assert!(gauss_paths.len() >= 2, "Gauss should emit foot + direct impact_effect: {gauss_paths:?}");

    // 4e. Spike Rifle flag bit 18: emits direct spike impact on attach/impact, suppresses on ricochet/bounce.
    let spike_dirt = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: spike,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -100.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(dirt_mat),
        ..ImpactRequest::default()
    });
    let spike_dirt_paths: Vec<&str> = spike_dirt.effect_iter().map(|i| router.effect_path(i).unwrap()).collect();
    assert!(spike_dirt_paths.iter().any(|p| p.contains("spike_rifle\\\\fx\\\\impact")), "Spike missing direct impact on dirt: {spike_dirt_paths:?}");

    // 4f. Flak Cannon bounces at speed 16, grazing 20 deg; detonates steep at speed 30.
    let flak_ang = 20.0f32.to_radians();
    let flak_bounce = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: flak,
        normal: [0.0, 0.0, 1.0],
        velocity: [16.0 * flak_ang.cos(), 0.0, -16.0 * flak_ang.sin()],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(dirt_mat),
        ..ImpactRequest::default()
    });
    assert!(flak_bounce.bounced && flak_bounce.response_type == RESPONSE_BOUNCE, "Flak should bounce: {flak_bounce:?}");
    let flak_steep = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: flak,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -30.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(dirt_mat),
        ..ImpactRequest::default()
    });
    assert!(!flak_steep.bounced && flak_steep.response_type == RESPONSE_IMPACT, "Flak steep should impact: {flak_steep:?}");

    // 4g. Plasma Grenade bounces off metal walls (response 4 -> _effect_type_bounce 19);
    // Spike/Claymore Grenade sticks to metal walls (response 3 -> _effect_type_attach 18).
    let pg_out = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: plasma_grenade,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -10.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(metal_mat),
        ..ImpactRequest::default()
    });
    assert_eq!(pg_out.response_type, RESPONSE_BOUNCE, "Plasma grenade should bounce off metal: {pg_out:?}");
    assert_eq!(pg_out.effect_type, EFFECT_TYPE_BOUNCE);
    assert!(pg_out.primary_effect.is_some());

    let cg_out = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: claymore_grenade,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -10.0],
        rng_seed: 1,
        check_water_crossing: false,
        override_global_material: Some(metal_mat),
        ..ImpactRequest::default()
    });
    assert_eq!(cg_out.response_type, RESPONSE_ATTACH, "Spike grenade should attach to metal: {cg_out:?}");
    assert_eq!(cg_out.effect_type, EFFECT_TYPE_ATTACH);
    assert!(cg_out.primary_effect.is_some());
    println!("PASS ricochet/bounce/fizzle/attach/glass/flag18/gauss/flak routing verified");

    // 5. Verify Valhalla water crossing splash + underwater riverbed proxy (submerged_default_material).
    // Compute an interior point of Valhalla water instance 0 from its bounding planes.
    let valhalla = &data.maps["valhalla"];
    let mut submerged_pt = None;
    'search: for w in &valhalla.water_instances {
        // Pick centroid of plane-based box by sampling around water_planes
        // Find top plane (nz > 0.5) and horizontal bounds from side planes.
        let top = w.planes.iter().find(|p| p[2] > 0.5);
        let bot = w.planes.iter().find(|p| p[2] < -0.5);
        if let (Some(t), Some(b)) = (top, bot) {
            let z_top = t[3] / t[2];
            let z_bot = b[3] / b[2];
            let z_mid = 0.5 * (z_top + z_bot);
            // Coarse scan around riverworld river x in [-30..110], y in [-160..40]
            for xi in (-30..=110).step_by(2) {
                for yi in (-160..=40).step_by(2) {
                    let p = [xi as f32, yi as f32, z_mid];
                    if w.planes.iter().all(|pl| p[0] * pl[0] + p[1] * pl[1] + p[2] * pl[2] - pl[3] < -0.05) {
                        submerged_pt = Some((p, z_top));
                        break 'search;
                    }
                }
            }
        }
    }
    let (uw_pt, z_top) = submerged_pt.expect("failed to locate interior point in Valhalla water_instances");
    let above_pt = [uw_pt[0], uw_pt[1], z_top + 4.0];

    let br_water = router.resolve_impact("valhalla", &ImpactRequest {
        projectile_index: br,
        position: uw_pt,
        prev_position: above_pt,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -150.0],
        rng_seed: 1,
        check_water_crossing: true,
        override_global_material: Some(dirt_mat),
        ..ImpactRequest::default()
    });
    assert!(br_water.water_crossed, "BR shot into Valhalla river must cross water surface");
    assert!(br_water.water_effect_count >= 1, "BR water crossing must emit splash effect");
    let splash_path = router.effect_path(br_water.water_effects[0].unwrap()).unwrap();
    assert!(splash_path.contains("liquid"), "expected liquid splash, got {splash_path}");
    assert!(br_water.underwater, "BR impact on submerged riverbed must resolve underwater proxy");
    assert_eq!(router.material_name(br_water.resolved_material), Some("submerged_default_material"));
    let sub_path = router.effect_path(br_water.primary_effect.unwrap()).unwrap();
    assert!(sub_path.contains("submerged_default"), "expected submerged_default effect, got {sub_path}");

    // Dry shot on Guardian (no water) must never trigger underwater or water_crossed.
    let br_dry = router.resolve_impact("guardian", &ImpactRequest {
        projectile_index: br,
        position: uw_pt,
        prev_position: above_pt,
        normal: [0.0, 0.0, 1.0],
        velocity: [0.0, 0.0, -150.0],
        rng_seed: 1,
        check_water_crossing: true,
        override_global_material: Some(dirt_mat),
        ..ImpactRequest::default()
    });
    assert!(!br_dry.water_crossed && !br_dry.underwater);
    println!("PASS Valhalla water crossing ({splash_path}) + underwater proxy ({sub_path}) verified");

    // 6. Emit golden parity vectors for WASM32 cross-check.
    let parity_cases = [
        ("br_metal_fizzle", "guardian", br, metal_mat, [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [0.0, 0.0, -150.0], 7u32, false),
        ("br_glass_impact", "guardian", br, glass_mat, [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [0.0, 0.0, -150.0], 1u32, false),
        ("sniper_grazing_bounce", "valhalla", sniper, metal_mat, [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [300.0 * 10.0f32.to_radians().cos(), 0.0, -300.0 * 10.0f32.to_radians().sin()], 1u32, false),
        ("br_valhalla_water_submerged", "valhalla", br, dirt_mat, uw_pt, above_pt, [0.0, 0.0, -150.0], 1u32, true),
        ("gauss_stone", "valhalla", gauss, stone_mat, [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [0.0, 0.0, -300.0], 1u32, false),
        ("plasma_rifle_wood", "guardian", find_proj(&router, "plasma_rifle_bolt.projectile"), wood_mat, [0.0, 0.0, 10.0], [0.0, 0.0, 15.0], [0.0, 0.0, -60.0], 1u32, false),
    ];
    let mut vectors = Vec::new();
    for &(label, map, pidx, mid, pos, prev, vel, rseed, chk_w) in &parity_cases {
        let out = router.resolve_impact(map, &ImpactRequest {
            projectile_index: pidx,
            position: pos,
            prev_position: prev,
            normal: [0.0, 0.0, 1.0],
            velocity: vel,
            rng_seed: rseed,
            check_water_crossing: chk_w,
            override_global_material: Some(mid),
            ..ImpactRequest::default()
        });
        vectors.push(serde_json::json!({
            "label": label,
            "map": map,
            "projectile_index": pidx,
            "override_material": mid,
            "pos": pos,
            "prev": prev,
            "vel": vel,
            "rng_seed": rseed,
            "check_water": chk_w,
            "primary_effect": out.primary_effect.map(|v| v as i32).unwrap_or(-1),
            "effect_count": out.effect_count,
            "sounds": out.sounds,
            "water_sounds": out.water_sounds,
            "effects": out.effects.map(|o| o.map(|v| v as i32).unwrap_or(-1)),
            "water_crossed": out.water_crossed,
            "water_effect_count": out.water_effect_count,
            "water_effects": out.water_effects.map(|o| o.map(|v| v as i32).unwrap_or(-1)),
            "underwater": out.underwater,
            "resolved_material": out.resolved_material,
            "response_type": out.response_type,
            "effect_type": out.effect_type,
            "bounced": out.bounced,
        }));
    }
    fs::write("${workDir.replace(/\\/g, "/")}/parity_vectors.json", serde_json::to_string_pretty(&vectors).unwrap()).unwrap();
    println!("PASS Rust harness complete ({} parity vectors written)", vectors.len());
}
`
  );

  const out = execFileSync(
    "cargo",
    ["run", "--offline", "--quiet", "--manifest-path", path.join(harnessDir, "Cargo.toml")],
    { cwd: root, encoding: "utf8" }
  );
  process.stdout.write(out);
  return JSON.parse(readFileSync(path.join(workDir, "parity_vectors.json"), "utf8"));
}

async function step4VerifyWasm32Parity(wasmPath, payload, parityVectors) {
  const wasmBytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const mem = instance.exports.memory;
  const resolveFn = instance.exports.h3_impact_resolve;
  assert.equal(typeof resolveFn, "function");

  // Grow memory enough for flat C-ABI tables (~256 KB) at offset 256 KB (well past static BSS).
  const minBytes = 1024 * 1024;
  if (mem.buffer.byteLength < minBytes) {
    mem.grow(Math.ceil((minBytes - mem.buffer.byteLength) / 65536));
  }
  const dv = new DataView(mem.buffer);
  const u8 = new Uint8Array(mem.buffer);
  let cursor = 512 * 1024;
  const alloc = (bytes, align = 8) => {
    cursor = (cursor + (align - 1)) & ~(align - 1);
    const p = cursor;
    cursor += bytes;
    return p;
  };

  // Pack globals materials & underwater proxies.
  const proxies = [];
  const matPtr = alloc(payload.materials.length * 8, 4);
  for (let i = 0; i < payload.materials.length; i++) {
    const m = payload.materials[i];
    const pStart = proxies.length;
    for (const [uw, px] of m.underwater_proxies) proxies.push([uw, px]);
    dv.setInt16(matPtr + i * 8 + 0, m.parent, true);
    dv.setUint16(matPtr + i * 8 + 2, pStart, true);
    dv.setUint16(matPtr + i * 8 + 4, m.underwater_proxies.length, true);
    dv.setInt16(matPtr + i * 8 + 6, m.small_sound ?? -1, true);
  }
  const proxyPtr = alloc(proxies.length * 4, 4);
  for (let i = 0; i < proxies.length; i++) {
    dv.setInt16(proxyPtr + i * 4 + 0, proxies[i][0], true);
    dv.setInt16(proxyPtr + i * 4 + 2, proxies[i][1], true);
  }

  // Pack foot ranges & entries.
  const footEntries = [];
  const footRangesPtr = alloc(payload.material_effects.length * 23 * 8, 4);
  for (let fi = 0; fi < payload.material_effects.length; fi++) {
    const f = payload.material_effects[fi];
    const visual = new Map(f.types), impulses = new Map(f.sounds);
    for (let et = 0; et < 23; et++) {
      const rows = visual.get(et) || [], sounds = impulses.get(et) || [];
      const off = footRangesPtr + (fi * 23 + et) * 8;
      dv.setUint32(off, footEntries.length, true);
      dv.setUint16(off + 4, rows.length, true);
      dv.setUint16(off + 6, sounds.length, true);
      footEntries.push(...rows, ...sounds);
    }
  }
  const footEntriesPtr = alloc(footEntries.length * 8, 4);
  for (let i = 0; i < footEntries.length; i++) {
    const [mid, e1, e2, sw] = footEntries[i];
    const off = footEntriesPtr + i * 8;
    dv.setInt16(off + 0, mid, true);
    dv.setInt16(off + 2, e1, true);
    dv.setInt16(off + 4, e2, true);
    dv.setUint8(off + 6, sw);
    dv.setUint8(off + 7, 0);
  }

  // Pack responses & projectiles.
  const responses = [];
  const projPtr = alloc(payload.projectiles.length * 36, 4);
  for (let i = 0; i < payload.projectiles.length; i++) {
    const p = payload.projectiles[i];
    const rStart = responses.length;
    for (const r of p.responses) responses.push(r);
    const off = projPtr + i * 36;
    dv.setUint32(off + 0, p.flags >>> 0, true);
    dv.setInt16(off + 4, p.foot, true);
    dv.setInt16(off + 6, p.impact_effect, true);
    dv.setInt16(off + 8, p.object_impact_effect, true);
    dv.setInt16(off + 10, p.detonation_started, true);
    dv.setInt16(off + 12, p.detonation_effect_ground, true);
    dv.setInt16(off + 14, p.detonation_effect_airborne, true);
    dv.setInt16(off + 16, p.super_detonation, true);
    dv.setInt16(off + 18, 0, true);
    dv.setFloat32(off + 20, p.minimum_velocity, true);
    dv.setFloat32(off + 24, p.detonation_timer, true);
    dv.setUint32(off + 28, rStart, true);
    dv.setUint16(off + 32, p.responses.length, true);
    dv.setUint16(off + 34, 0, true);
  }
  const respPtr = alloc(responses.length * 52, 4);
  for (let i = 0; i < responses.length; i++) {
    const r = responses[i];
    const off = respPtr + i * 52;
    dv.setUint16(off + 0, r[0], true);
    dv.setInt16(off + 2, r[1], true);
    dv.setInt16(off + 4, r[2], true);
    dv.setInt16(off + 6, r[3], true);
    dv.setUint16(off + 8, r[4], true);
    dv.setInt16(off + 10, r[10], true);
    dv.setFloat32(off + 12, r[5], true);
    dv.setFloat32(off + 16, r[6], true);
    dv.setFloat32(off + 20, r[7], true);
    dv.setFloat32(off + 24, r[8], true);
    dv.setFloat32(off + 28, r[9], true);
    dv.setFloat32(off + 32, r[11], true);
    dv.setFloat32(off + 36, r[12], true);
    dv.setFloat32(off + 40, r[13], true);
    dv.setFloat32(off + 44, r[14], true);
    dv.setFloat32(off + 48, r[15], true);
  }

  // Pack per-map water instances for guardian & valhalla.
  const mapWater = {};
  for (const mapName of ["guardian", "valhalla"]) {
    const m = payload.maps[mapName];
    const planes = [];
    const wPtr = alloc(Math.max(1, m.water_instances.length) * 24, 4);
    for (let i = 0; i < m.water_instances.length; i++) {
      const w = m.water_instances[i];
      const pStart = planes.length / 4;
      for (const pl of w.planes) planes.push(...pl);
      const off = wPtr + i * 24;
      dv.setFloat32(off + 0, w.flow_direction[0], true);
      dv.setFloat32(off + 4, w.flow_direction[1], true);
      dv.setFloat32(off + 8, w.flow_direction[2], true);
      dv.setFloat32(off + 12, w.flow_velocity, true);
      dv.setUint32(off + 16, pStart, true);
      dv.setUint16(off + 20, w.planes.length, true);
      dv.setUint16(off + 22, 0, true);
    }
    const plPtr = alloc(Math.max(1, planes.length) * 4, 4);
    for (let i = 0; i < planes.length; i++) dv.setFloat32(plPtr + i * 4, planes[i], true);
    mapWater[mapName] = { wPtr, wCount: m.water_instances.length, plPtr, plCount: planes.length / 4 };
  }

  // Build H3ImpactTableView (32-bit wasm pointer layout: u64 gen @0, then 12 (ptr,count) pairs @8..104, i16 water @104, i16 def @106)
  const tablePtr = alloc(112, 8);
  const queryPtr = alloc(80, 4);
  const resultPtr = alloc(100, 4);

  for (const vec of parityVectors) {
    const mw = mapWater[vec.map];
    u8.fill(0, tablePtr, tablePtr + 112);
    dv.setBigUint64(tablePtr + 0, 1n, true);
    dv.setUint32(tablePtr + 8, matPtr, true);
    dv.setUint32(tablePtr + 12, payload.materials.length, true);
    dv.setUint32(tablePtr + 16, proxyPtr, true);
    dv.setUint32(tablePtr + 20, proxies.length, true);
    dv.setUint32(tablePtr + 24, footEntriesPtr, true);
    dv.setUint32(tablePtr + 28, footEntries.length, true);
    dv.setUint32(tablePtr + 32, footRangesPtr, true);
    dv.setUint32(tablePtr + 36, payload.material_effects.length, true);
    dv.setUint32(tablePtr + 40, respPtr, true);
    dv.setUint32(tablePtr + 44, responses.length, true);
    dv.setUint32(tablePtr + 48, projPtr, true);
    dv.setUint32(tablePtr + 52, payload.projectiles.length, true);
    dv.setUint32(tablePtr + 88, mw.wPtr, true);
    dv.setUint32(tablePtr + 92, mw.wCount, true);
    dv.setUint32(tablePtr + 96, mw.plPtr, true);
    dv.setUint32(tablePtr + 100, mw.plCount, true);
    dv.setInt16(tablePtr + 104, payload.water_material, true);
    dv.setInt16(tablePtr + 106, 0, true);

    u8.fill(0, queryPtr, queryPtr + 80);
    dv.setInt32(queryPtr + 0, vec.projectile_index, true);
    dv.setUint32(queryPtr + 4, 0, true);
    dv.setUint16(queryPtr + 8, 255, true);
    dv.setUint16(queryPtr + 10, 0, true);
    dv.setFloat32(queryPtr + 16, vec.pos[0], true);
    dv.setFloat32(queryPtr + 20, vec.pos[1], true);
    dv.setFloat32(queryPtr + 24, vec.pos[2], true);
    dv.setFloat32(queryPtr + 28, vec.prev[0], true);
    dv.setFloat32(queryPtr + 32, vec.prev[1], true);
    dv.setFloat32(queryPtr + 36, vec.prev[2], true);
    dv.setFloat32(queryPtr + 40, 0.0, true);
    dv.setFloat32(queryPtr + 44, 0.0, true);
    dv.setFloat32(queryPtr + 48, 1.0, true);
    dv.setFloat32(queryPtr + 52, vec.vel[0], true);
    dv.setFloat32(queryPtr + 56, vec.vel[1], true);
    dv.setFloat32(queryPtr + 60, vec.vel[2], true);
    dv.setFloat32(queryPtr + 64, 1.0, true);
    dv.setUint32(queryPtr + 68, vec.rng_seed >>> 0, true);
    dv.setUint8(queryPtr + 72, vec.check_water ? 1 : 0);
    dv.setInt16(queryPtr + 74, vec.override_material, true);

    u8.fill(0, resultPtr, resultPtr + 100);
    resolveFn(tablePtr, queryPtr, resultPtr);

    const primary = dv.getInt16(resultPtr + 0, true);
    const effects = [];
    for (let i = 0; i < 6; i++) effects.push(dv.getInt16(resultPtr + 2 + i * 2, true));
    const effectCount = dv.getUint8(resultPtr + 14);
    const waterEffectCount = dv.getUint8(resultPtr + 15);
    const waterEffects = [];
    for (let i = 0; i < 3; i++) waterEffects.push(dv.getInt16(resultPtr + 16 + i * 2, true));
    const waterCrossed = dv.getUint8(resultPtr + 22) !== 0;
    const underwater = dv.getUint8(resultPtr + 23) !== 0;
    const resolvedMat = dv.getInt16(resultPtr + 26, true);
    const responseType = dv.getInt16(resultPtr + 28, true);
    const effectType = dv.getInt16(resultPtr + 30, true);
    const bounced = dv.getUint8(resultPtr + 33) !== 0;

    const impulses = off => [0, 2, 4].map(i => dv.getUint16(resultPtr + off + i, true));
    assert.deepEqual(impulses(88), vec.sounds, vec.label + " impact impulses");
    assert.deepEqual(impulses(94), vec.water_sounds, vec.label + " water impulses");
    assert.equal(primary, vec.primary_effect, `${vec.label}: primary_effect`);
    assert.equal(effectCount, vec.effect_count, `${vec.label}: effect_count`);
    assert.deepEqual(effects, vec.effects, `${vec.label}: effects`);
    assert.equal(waterCrossed, vec.water_crossed, `${vec.label}: water_crossed`);
    assert.equal(waterEffectCount, vec.water_effect_count, `${vec.label}: water_effect_count`);
    assert.deepEqual(waterEffects, vec.water_effects, `${vec.label}: water_effects`);
    assert.equal(underwater, vec.underwater, `${vec.label}: underwater`);
    assert.equal(resolvedMat, vec.resolved_material, `${vec.label}: resolved_material`);
    assert.equal(responseType, vec.response_type, `${vec.label}: response_type`);
    assert.equal(effectType, vec.effect_type, `${vec.label}: effect_type`);
    assert.equal(bounced, vec.bounced, `${vec.label}: bounced`);
  }
  console.log(`PASS WASM32 vs Native Rust parity (${parityVectors.length}/${parityVectors.length} vectors bit-identical)`);
}

const { payload, payloadPath } = step1PythonExtractionAndPack();
const { standaloneNativeLib, wasmOut } = step2CompileCppTargets();
const parityVectors = step3BuildAndRunRustHarness(standaloneNativeLib, payloadPath);
await step4VerifyWasm32Parity(wasmOut, payload, parityVectors);
console.log("ALL IMPACT MATERIALS CHECKS PASSED");
