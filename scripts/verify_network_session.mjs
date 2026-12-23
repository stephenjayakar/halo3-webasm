import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const manifestPath = path.join(root, "crates", "network_session", "Cargo.toml");
const rustPath = path.join(root, "crates", "h3-sim", "src", "network_session.rs");
const physicsPath = path.join(root, "crates", "h3-sim", "src", "physics.rs");
const gamePath = path.join(root, "crates", "h3-sim", "src", "game.rs");

assert.equal(typeof globalThis.window, "undefined", "must run headless without DOM");
assert.equal(typeof globalThis.document, "undefined", "must run headless without DOM");
assert.ok(existsSync(rustPath), "missing crates/h3-sim/src/network_session.rs");
assert.ok(existsSync(manifestPath), "missing crates/network_session/Cargo.toml");

// 1. Verify exact public Rust contract in crates/h3-sim/src/network_session.rs.
const rustText = readFileSync(rustPath, "utf8");
for (const sig of [
  "pub struct Command",
  "pub input: PlayerInput,",
  "pub look: [f32; 2],",
  "pub struct Session",
  "pub fn new(local: usize, humans: usize) -> Option<Self>",
  "pub fn local(&self) -> usize",
  "pub fn humans(&self) -> usize",
  "pub fn queued(&self) -> usize",
  "pub fn failed(&self) -> bool",
  "pub fn dispatch(&mut self, now_ms: u32, local: Command) -> Option<Vec<u8>>",
  "pub fn receive(&mut self, sender: usize, bytes: &[u8]) -> bool",
  "pub fn host_tick(",
  "pub fn client_tick(&mut self, seed: u32) -> Option<[Option<Command>; MAX_HUMANS]>",
  "pub const MAX_PAYLOAD_BYTES: usize = 4090;",
]) {
  assert.ok(rustText.includes(sig), `missing expected Rust contract item: ${sig}`);
}

// 2. Verify button constants in harness match crates/h3-sim/src/{physics,game}.rs.
const physicsSrc = readFileSync(physicsPath, "utf8");
const gameSrc = readFileSync(gamePath, "utf8");
for (const [name, expr, src] of [
  ["BTN_FIRE_PRIMARY", "1 << 0", physicsSrc],
  ["BTN_JUMP", "1 << 1", physicsSrc],
  ["BTN_CROUCH", "1 << 2", physicsSrc],
  ["BTN_ZOOM", "1 << 3", physicsSrc],
  ["BTN_MELEE", "1 << 4", physicsSrc],
  ["BTN_RELOAD", "1 << 5", physicsSrc],
  ["BTN_GRENADE", "1 << 6", physicsSrc],
  ["BTN_SWITCH_WEAPON", "1 << 7", physicsSrc],
  ["BTN_FIRE_LEFT", "1 << 8", physicsSrc],
  ["BTN_EQUIP", "1 << 9", physicsSrc],
  ["BTN_RELOAD_LEFT", "1 << 10", physicsSrc],
  ["BTN_DUAL_WIELD", "1 << 11", physicsSrc],
  ["BTN_BOOST", "1 << 15", physicsSrc],
  ["BTN_PICKUP", "1 << 12", gameSrc],
]) {
  assert.ok(src.includes(`pub const ${name}: u32 = ${expr};`), `constant mismatch for ${name}`);
}

const envWithDenyWarnings = { ...process.env, RUSTFLAGS: "-D warnings" };

// 3. Native 64-bit build + full test suite (warnings denied).
execFileSync("cargo", ["test", "--manifest-path", manifestPath], {
  cwd: root,
  env: envWithDenyWarnings,
  stdio: "inherit",
});

// 4. Isolated wasm32-unknown-unknown release build (warnings denied).
execFileSync(
  "cargo",
  [
    "build",
    "--manifest-path",
    manifestPath,
    "--target",
    "wasm32-unknown-unknown",
    "--release",
  ],
  {
    cwd: root,
    env: envWithDenyWarnings,
    stdio: "inherit",
  }
);

// 5. Instantiate and run the freestanding wasm32 binary directly in Node.js (0 host imports).
const wasmPath = path.join(
  root,
  "crates",
  "network_session",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "network_session_harness.wasm"
);
assert.ok(existsSync(wasmPath), `missing compiled wasm at ${wasmPath}`);

const wasmBytes = readFileSync(wasmPath);
const module = await WebAssembly.compile(wasmBytes);
const imports = WebAssembly.Module.imports(module);
assert.equal(imports.length, 0, `expected zero host imports in freestanding wasm, got ${imports.length}`);

const instance = await WebAssembly.instantiate(module, {});
const exports = instance.exports;
for (const fnName of [
  "wasm_verify_players_2_to_8",
  "wasm_verify_high_hz_coalesced_held",
  "wasm_verify_security_determinism",
]) {
  assert.equal(typeof exports[fnName], "function", `missing wasm export ${fnName}`);
  const rc = exports[fnName]();
  assert.equal(rc, 0, `${fnName} failed with code ${rc}`);
}

console.log(
  `verify_network_session OK: native 64-bit + wasm32 (${wasmBytes.length} bytes, 0 imports) passed 2-8 player roundtrips, high-Hz throttle, coalesced/delayed/lost/held, switch_grenade edge, zoom/look ext, malformed/nonowner/stale/future, and verify_random checks`
);
