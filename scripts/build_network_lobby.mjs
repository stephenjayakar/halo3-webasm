#!/usr/bin/env node
// Repeatable standalone builder for crates/h3-sim/native/network_lobby.cpp.in.
// Uses the exact same // @source <path>|<start>|<end> expander algorithm as
// crates/h3-sim/build.rs, then compiles freestanding wasm32-unknown-unknown
// (zero host imports) and optionally native x86_64 + build.rs integration checks.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "work/network_lobby");
const templatePath = path.join(repoRoot, "crates/h3-sim/native/network_lobby.cpp.in");

export function resolveSourceRoot() {
  if (process.env.H3_SOURCE) return path.resolve(process.env.H3_SOURCE);
  const localRef = path.join(repoRoot, "ref/halo-3");
  if (fs.existsSync(path.join(localRef, "source"))) return localRef;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const fallback = path.join(home, "tmp/halo3-decomp-ref");
  if (fs.existsSync(path.join(fallback, "source"))) return fallback;
  throw new Error("Set H3_SOURCE to the supplied Halo 3 decomp checkout");
}

export function resolveLlvmBin() {
  if (process.env.H3_LLVM_BIN) return path.resolve(process.env.H3_LLVM_BIN);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const emsdk = path.join(home, "tools/emsdk/upstream/bin");
  if (fs.existsSync(emsdk)) return emsdk;
  return "";
}

function toolPath(binDir, name) {
  if (!binDir) return name;
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const candidate = path.join(binDir, exe);
  return fs.existsSync(candidate) ? candidate : path.join(binDir, name);
}

// Exact match for crates/h3-sim/build.rs @source expander.
export function expandTemplate(templateFile, sourceRoot, labelName = path.basename(templateFile)) {
  const raw = fs.readFileSync(templateFile, "utf8").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  let unit = `#line 1 "${labelName}"\n`;
  let imports = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line.startsWith("// @source ")) {
      const args = line.slice("// @source ".length);
      const fields = args.split("|");
      const relPath = fields[0];
      const start = fields[1];
      const end = fields[2] ?? "";
      const fullPath = path.join(sourceRoot, relPath);
      const body = fs.readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");

      let count = 0;
      let pos = 0;
      while (true) {
        const hit = body.indexOf(start, pos);
        if (hit === -1) break;
        count++;
        pos = hit + start.length;
      }
      if (count !== 1) {
        throw new Error(`expected one ${JSON.stringify(start)} in ${relPath}, found ${count} (at ${labelName}:${idx + 1})`);
      }

      const offset = body.indexOf(start);
      const rest = body.slice(offset);
      let n;
      if (end === "}") {
        const close = rest.indexOf("\n}");
        if (close === -1) throw new Error(`missing \\n} after ${start} in ${relPath}`);
        n = close + 2;
      } else if (end === "block") {
        const prevNl = body.lastIndexOf("\n", offset - 1);
        const indent = body.slice(prevNl + 1, offset);
        if (indent.trim() !== "") throw new Error(`unaligned ${start} in ${relPath}`);
        const closeTok = `\n${indent}}`;
        const close = rest.indexOf(closeTok);
        if (close === -1) throw new Error(`unclosed ${start} in ${relPath}`);
        n = close + closeTok.length;
      } else if (end === ";") {
        const semi = rest.indexOf(";");
        if (semi === -1) throw new Error(`missing ; after ${start} in ${relPath}`);
        n = semi + 1;
      } else if (end === "") {
        const nl = rest.indexOf("\n");
        n = nl === -1 ? rest.length : nl;
      } else {
        const hit = rest.indexOf(end);
        if (hit === -1) throw new Error(`missing ${JSON.stringify(end)} after ${start} in ${relPath}`);
        n = hit;
      }

      const fragment = rest.slice(0, n);
      const startLine = body.slice(0, offset).split("\n").length;
      unit += `#line ${startLine} "${relPath}"\n${fragment}\n#line ${idx + 2} "${labelName}"\n`;
      imports++;
    } else {
      unit += `${line}\n`;
    }
  }

  return { unit, imports };
}

function runOrThrow(cmd, args, label) {
  const res = spawnSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${label} failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  return res;
}

const WASM_EXPORTS = [
  "h3_lobby_state_size",
  "h3_lobby_state_align",
  "h3_lobby_scratch_ptr",
  "h3_lobby_scratch_capacity",
  "h3_lobby_validate",
  "h3_lobby_membership_checksum",
  "h3_lobby_reset",
  "h3_lobby_configure",
  "h3_lobby_set_bot_eviction",
  "h3_lobby_set_peer_joining_flag",
  "h3_lobby_get_invite_description",
  "h3_lobby_can_join",
  "h3_lobby_join_peer",
  "h3_lobby_set_peer_connection_state",
  "h3_lobby_set_peer_metrics",
  "h3_lobby_set_peer_map_status",
  "h3_lobby_select_best_host",
  "h3_lobby_migrate_host",
  "h3_lobby_leave_peer",
  "h3_lobby_boot_peer",
  "h3_lobby_delegate_leader",
  "h3_lobby_set_player_desired_team",
  "h3_lobby_pick_balanced_teams",
  "h3_lobby_start_countdown",
  "h3_lobby_stop_countdown",
  "h3_lobby_tick",
  "h3_lobby_return_to_pregame",
  "h3_lobby_get_summary",
  "h3_lobby_get_player_info",
  "h3_lobby_get_peer_player_index",
];

const CLANG_FLAGS = [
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

export function buildStandalone({ native = false, checkIntegration = false, quiet = false } = {}) {
  const sourceRoot = resolveSourceRoot();
  const binDir = resolveLlvmBin();
  const clangxx = toolPath(binDir, "clang++");
  const wasmLd = toolPath(binDir, "wasm-ld");

  fs.mkdirSync(outDir, { recursive: true });
  const expandedPath = path.join(outDir, "network_lobby.expanded.cpp");
  const wasmObjPath = path.join(outDir, "network_lobby.wasm.o");
  const wasmOutPath = path.join(outDir, "network_lobby.wasm");

  const { unit, imports } = expandTemplate(templatePath, sourceRoot);
  fs.writeFileSync(expandedPath, unit, "utf8");

  runOrThrow(
    clangxx,
    ["--target=wasm32-unknown-unknown", ...CLANG_FLAGS, "-D__H3_LOBBY_STANDALONE__", expandedPath, "-o", wasmObjPath],
    "clang++ wasm32-unknown-unknown",
  );

  runOrThrow(
    wasmLd,
    [
      "--no-entry",
      "--gc-sections",
      "--strip-debug",
      "-z",
      "stack-size=262144",
      ...WASM_EXPORTS.map((name) => `--export=${name}`),
      wasmObjPath,
      "-o",
      wasmOutPath,
    ],
    "wasm-ld",
  );

  const wasmSize = fs.statSync(wasmOutPath).size;
  if (!quiet) {
    console.log(`Expanded ${imports} @source slices -> ${path.relative(repoRoot, expandedPath)}`);
    console.log(`Built freestanding WASM -> ${path.relative(repoRoot, wasmOutPath)} (${wasmSize} bytes)`);
  }

  let nativeObjPath = null;
  if (native) {
    const target = process.platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu";
    nativeObjPath = path.join(outDir, "network_lobby.native.o");
    runOrThrow(
      clangxx,
      [`--target=${target}`, ...CLANG_FLAGS, expandedPath, "-o", nativeObjPath],
      `clang++ ${target}`,
    );
    if (!quiet) {
      console.log(`Compiled native object (${target}) -> ${path.relative(repoRoot, nativeObjPath)}`);
    }
  }

  if (checkIntegration) {
    // Verify concatenation compatibility with crates/h3-sim/build.rs without editing build.rs.
    const templateLoop = fs.readFileSync(path.join(repoRoot, "crates/h3-sim/build.rs"), "utf8").match(/for name in \[([\s\S]*?)\]/);
    const existingTemplates = [...templateLoop[1].matchAll(/"([^"]+\.cpp\.in)"/g)].map(m=>m[1]);
    if (!existingTemplates.includes("network_lobby.cpp.in")) existingTemplates.push("network_lobby.cpp.in");
    let combined = "";
    for (const name of existingTemplates) {
      const p = path.join(repoRoot, "crates/h3-sim/native", name);
      combined += expandTemplate(p, sourceRoot, name).unit;
    }
    const combinedPath = path.join(outDir, "combined_check.cpp");
    const combinedObj = path.join(outDir, "combined_check.wasm.o");
    fs.writeFileSync(combinedPath, combined, "utf8");
    runOrThrow(
      clangxx,
      ["--target=wasm32-unknown-unknown", ...CLANG_FLAGS, combinedPath, "-o", combinedObj],
      "clang++ combined source_port check (wasm32)",
    );
    if (native) {
      const target = process.platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu";
      const combinedNativeObj = path.join(outDir, "combined_check.native.o");
      runOrThrow(
        clangxx,
        [`--target=${target}`, ...CLANG_FLAGS, combinedPath, "-o", combinedNativeObj],
        `clang++ combined source_port check (${target})`,
      );
    }
    if (!quiet) {
      console.log("Verified full crates/h3-sim/build.rs concatenation compatibility.");
    }
  }

  return { wasmOutPath, wasmSize, imports, nativeObjPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  buildStandalone({
    native: args.has("--native"),
    checkIntegration: args.has("--check-integration"),
  });
}
