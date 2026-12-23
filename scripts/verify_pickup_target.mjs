import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const workDir = path.join(root, "work", "pickup_target");
const nativeDir = path.join(root, "crates", "h3-sim", "native");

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

function expandTemplate(h3Source, templateName) {
  const templatePath = path.join(nativeDir, templateName);
  const lines = readFileSync(templatePath, "utf8").split(/\r?\n/);
  const out = [`#line 1 "${templateName}"`];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const fields = line.slice("// @source ".length).split("|");
      const relPath = fields[0];
      const start = fields[1];
      const end = fields[2];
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
        assert.ok(n >= 0, `missing "${end}" after "${start}" in ${relPath}`);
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

function buildNativeAndWasm() {
  mkdirSync(workDir, { recursive: true });
  const h3Source = resolveH3Source();
  const llvmBin = resolveLlvmBin();
  const exe = process.platform === "win32" ? ".exe" : "";
  const clang = llvmBin ? path.join(llvmBin, `clang++${exe}`) : `clang++${exe}`;
  const wasmLd = llvmBin ? path.join(llvmBin, `wasm-ld${exe}`) : `wasm-ld${exe}`;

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

  // 1. Standalone pickup_target.cpp.in -> native & wasm32 + linked .wasm
  const standaloneCpp = path.join(workDir, "pickup_target_standalone.cpp");
  const standaloneNativeObj = path.join(workDir, "pickup_target_standalone_native.o");
  const standaloneWasmObj = path.join(workDir, "pickup_target_standalone_wasm.o");
  const wasmOut = path.join(workDir, "pickup_target_port.wasm");
  writeFileSync(standaloneCpp, expandTemplate(h3Source, "pickup_target.cpp.in"));

  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, standaloneCpp, "-o", standaloneNativeObj], {
    stdio: "pipe",
  });
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, standaloneCpp, "-o", standaloneWasmObj], {
    stdio: "pipe",
  });

  const exportsList = [
    "h3_pickup_find_action_context",
    "h3_pickup_examine_nearby",
    "h3_pickup_can_access_object",
    "h3_pickup_compute_aim_score",
  ];
  execFileSync(
    wasmLd,
    ["--no-entry", "--export-memory", ...exportsList.map((e) => `--export=${e}`), standaloneWasmObj, "-o", wasmOut],
    { stdio: "pipe" }
  );

  // 2. Combined build.rs template set + pickup_target.cpp.in -> native & wasm32 (-Werror)
  const buildRsSrc = readFileSync(path.join(root, "crates", "h3-sim", "build.rs"), "utf8");
  const listMatch = buildRsSrc.match(/for\s+name\s+in\s+\[([\s\S]*?)\]/);
  assert.ok(listMatch, "could not parse template list from crates/h3-sim/build.rs");
  const allTemplates = [...listMatch[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map((m) => m[1]);
  assert.ok(allTemplates.includes("pickup_target.cpp.in"));

  const combinedCpp = path.join(workDir, "combined_source_port.cpp");
  const combinedNativeObj = path.join(workDir, "combined_source_port_native.o");
  const combinedWasmObj = path.join(workDir, "combined_source_port_wasm.o");
  writeFileSync(combinedCpp, allTemplates.map((t) => expandTemplate(h3Source, t)).join(""));

  execFileSync(clang, ["--target=x86_64-pc-windows-msvc", ...commonFlags, combinedCpp, "-o", combinedNativeObj], {
    stdio: "pipe",
  });
  execFileSync(clang, ["--target=wasm32-unknown-unknown", ...commonFlags, combinedCpp, "-o", combinedWasmObj], {
    stdio: "pipe",
  });

  console.log(`[PASS] C++ @source standalone + combined (${allTemplates.length} templates) built cleanly on native & wasm32 (-Werror)`);
  return { wasmOut };
}

async function verifyStandaloneWasm(wasmOut) {
  const bytes = readFileSync(wasmOut);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const { memory, h3_pickup_compute_aim_score, h3_pickup_can_access_object } = instance.exports;
  const view = new DataView(memory.buffer);
  const f32 = new Float32Array(memory.buffer);

  function callAimScore(cam, aim, target) {
    const base = 1024;
    const vals = [...cam, ...aim, ...target];
    for (let i = 0; i < vals.length; i++) f32[(base >> 2) + i] = vals[i];
    return h3_pickup_compute_aim_score(base);
  }

  // Halo 3 player_compute_aim_score exact formula check in WASM:
  // dist=0.5, dot=1.0 -> score = (1 - (1 - 0.93969262) * 16.5817184) * 0.25 ≈ 0
  const sDirect = callAimScore([0, 0, 0.6], [1, 0, 0], [0.5, 0, 0.6]);
  assert.ok(Math.abs(sDirect) < 1e-5, `direct look score expected ~0, got ${sDirect}`);

  // dist=0.5, dot=cos(10 deg) ≈ 0.98480775 -> strictly between 0 and 0.25
  const a10 = (10 * Math.PI) / 180;
  const s10 = callAimScore([0, 0, 0.6], [Math.cos(a10), Math.sin(a10), 0], [0.5, 0, 0.6]);
  const expected10 = (1 - (Math.cos(a10) - 0.93969262) * 16.5817184) * 0.25;
  assert.ok(Math.abs(s10 - expected10) < 1e-5, `10-deg score mismatch: ${s10} vs ${expected10}`);

  // dist=0.5, dot=cos(25 deg) < 0.93969262 -> unscaled dist^2 = 0.25
  const a25 = (25 * Math.PI) / 180;
  const s25 = callAimScore([0, 0, 0.6], [Math.cos(a25), Math.sin(a25), 0], [0.5, 0, 0.6]);
  assert.ok(Math.abs(s25 - 0.25) < 1e-6, `25-deg score expected 0.25, got ${s25}`);

  // dist=1.05 >= 1.0 even with dot=1.0 -> unscaled dist^2 = 1.1025
  const sFar = callAimScore([0, 0, 0.6], [1, 0, 0], [1.05, 0, 0.6]);
  assert.ok(Math.abs(sFar - 1.1025) < 1e-5, `far direct score expected 1.1025, got ${sFar}`);

  // Open-air access check with null callback returns 1
  const accBase = 2048;
  for (let i = 0; i < 64; i++) view.setUint8(accBase + i, 0);
  view.setFloat32(accBase + 16, 0.725, true);
  view.setFloat32(accBase + 20, 0.5, true);
  view.setFloat32(accBase + 24, 0.175, true);
  view.setInt32(accBase + 52, 2, true);
  assert.equal(h3_pickup_can_access_object(accBase), 1, "unobstructed access check in WASM must pass");

  console.log("[PASS] Standalone WASM module instantiated and verified (aim_score + access)");
}

const { wasmOut } = buildNativeAndWasm();
await verifyStandaloneWasm(wasmOut);
execFileSync("cargo", ["test", "--offline", "--test", "pickup_target", "--", "--nocapture"], {
  cwd: root, stdio: "inherit"
});
console.log("ALL pickup_target verifications PASSED.");
