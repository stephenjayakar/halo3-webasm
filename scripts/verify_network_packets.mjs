import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const manifestPath = path.join(root, "crates", "network_packets", "Cargo.toml");
const templatePath = path.join(root, "crates", "h3-sim", "native", "network_packets.cpp.in");
const rustPath = path.join(root, "crates", "h3-sim", "src", "network_packets.rs");

assert.ok(existsSync(templatePath), "missing crates/h3-sim/native/network_packets.cpp.in");
assert.ok(existsSync(rustPath), "missing crates/h3-sim/src/network_packets.rs");
assert.ok(existsSync(manifestPath), "missing crates/network_packets/Cargo.toml");

// 1. Verify required @source directives are present in network_packets.cpp.in.
const templateText = readFileSync(templatePath, "utf8");
for (const required of [
  "source/networking/messages/network_messages_simulation_synchronous.cpp|void network_message_synchronous_encode_actions(",
  "source/networking/messages/network_messages_simulation_synchronous.cpp|bool network_message_synchronous_decode_actions(",
  "source/networking/messages/network_messages_simulation_synchronous.cpp|void network_message_synchronous_encode_update(",
  "source/networking/messages/network_messages_simulation_synchronous.cpp|bool network_message_synchronous_decode_update(",
  "source/simulation/simulation_encoding.cpp|void simulation_update_encode(",
  "source/simulation/simulation_encoding.cpp|bool simulation_update_decode(",
  "source/simulation/simulation_encoding.cpp|bool c_simulation_queue::decode(",
  "source/simulation/simulation_update_types.h|struct simulation_update|",
  "source/networking/messages/network_message_handler_types.h|struct s_network_message_synchronous_actions|",
]) {
  assert.ok(templateText.includes(required), `missing @source directive: ${required}`);
}

// 2. Verify exact public Rust interface in crates/h3-sim/src/network_packets.rs.
const rustText = readFileSync(rustPath, "utf8");
for (const sig of [
  "pub fn encode_actions(m: &DispatchedActionMessage) -> Option<Vec<u8>>",
  "pub fn decode_actions(bytes: &[u8]) -> Option<DispatchedActionMessage>",
  "pub fn encode_update(t: &AuthorityTick) -> Option<Vec<u8>>",
  "pub fn decode_update(bytes: &[u8]) -> Option<AuthorityTick>",
]) {
  assert.ok(rustText.includes(sig), `missing expected Rust signature: ${sig}`);
}

// 3. Native 64-bit build (combined all h3-sim templates + network_packets.cpp.in with -Werror) + tests.
execFileSync("cargo", ["test", "--manifest-path", manifestPath], {
  cwd: root,
  stdio: "inherit",
});

// 4. Isolated wasm32-unknown-unknown release build (combined all h3-sim templates + network_packets.cpp.in).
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
    stdio: "inherit",
  }
);

// 5. Instantiate and run the isolated wasm32 binary directly in Node.js (zero host imports).
const wasmPath = path.join(
  root,
  "crates",
  "network_packets",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "network_packets_harness.wasm"
);
assert.ok(existsSync(wasmPath), `missing compiled wasm at ${wasmPath}`);

const wasmBytes = readFileSync(wasmPath);
const module = await WebAssembly.compile(wasmBytes);
const imports = WebAssembly.Module.imports(module);
assert.equal(imports.length, 0, `expected zero host imports in freestanding wasm, got ${imports.length}`);

const instance = await WebAssembly.instantiate(module, {});
const exports = instance.exports;
assert.equal(typeof exports.wasm_verify_network_packets_world, "function");
assert.equal(typeof exports.wasm_verify_network_packets_bad_bits, "function");

const rcWorld = exports.wasm_verify_network_packets_world();
assert.equal(rcWorld, 0, `wasm_verify_network_packets_world failed with code ${rcWorld}`);

const rcBadBits = exports.wasm_verify_network_packets_bad_bits();
assert.equal(rcBadBits, 0, `wasm_verify_network_packets_bad_bits failed with code ${rcBadBits}`);

console.log(
  `verify_network_packets OK: native 64-bit + wasm32 (${wasmBytes.length} bytes, 0 imports) passed NetworkWorld roundtrip, zero-init inactive slots, duplicate/out-of-order, and bad-bit checks`
);
