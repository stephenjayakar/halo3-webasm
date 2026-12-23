import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const manifestPath = path.join(root, "crates", "network_world", "Cargo.toml");
const templatePath = path.join(root, "crates", "h3-sim", "native", "network_world.cpp.in");
const rustPath = path.join(root, "crates", "h3-sim", "src", "network_world.rs");

assert.ok(existsSync(templatePath), "missing crates/h3-sim/native/network_world.cpp.in");
assert.ok(existsSync(rustPath), "missing crates/h3-sim/src/network_world.rs");
assert.ok(existsSync(manifestPath), "missing crates/network_world/Cargo.toml");

// 1. Verify required @source directives are present in network_world.cpp.in.
const templateText = readFileSync(templatePath, "utf8");
for (const required of [
  "source/simulation/player_action.h|struct player_action|",
  "source/game/players.cpp|bool player_is_action_valid(",
  "source/simulation/simulation_world.cpp|void c_simulation_world::process_input(",
  "source/simulation/simulation_view.cpp|bool c_simulation_view::handle_synchronous_actions(",
  "source/simulation/simulation_view.cpp|void c_simulation_view::dispatch_synchronous_actions(",
  "source/simulation/simulation_world.cpp|void c_simulation_player::handle_local_input(",
  "source/simulation/simulation_players.cpp|bool c_simulation_player::generate_action(",
  "source/simulation/simulation_world.cpp|extern \"C\" bool simulation_world_handle_synchronous_update(",
  "source/simulation/simulation.cpp|extern \"C\" void simulation_build_player_and_actor_update(",
]) {
  assert.ok(templateText.includes(required), `missing @source directive: ${required}`);
}

// 2. Native 64-bit build (combined all current templates + network_world.cpp.in with -Werror) + tests.
execFileSync("cargo", ["test", "--manifest-path", manifestPath], {
  cwd: root,
  stdio: "inherit",
});

// 3. Isolated wasm32-unknown-unknown release build (combined all current templates + network_world.cpp.in).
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

// 4. Instantiate and run the isolated wasm32 binary directly in Node.js (no web/ outputs).
const wasmPath = path.join(
  root,
  "crates",
  "network_world",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "network_world_harness.wasm"
);
assert.ok(existsSync(wasmPath), `missing compiled wasm at ${wasmPath}`);

const wasmBytes = readFileSync(wasmPath);
const module = await WebAssembly.compile(wasmBytes);
const imports = WebAssembly.Module.imports(module);
assert.equal(imports.length, 0, `expected zero host imports in freestanding wasm, got ${imports.length}`);

const instance = await WebAssembly.instantiate(module, {});
const exports = instance.exports;
assert.equal(typeof exports.wasm_verify_network_world, "function");
assert.equal(typeof exports.wasm_verify_edge_cases, "function");

const rcMain = exports.wasm_verify_network_world();
assert.equal(rcMain, 0, `wasm_verify_network_world failed with code ${rcMain}`);

const rcEdge = exports.wasm_verify_edge_cases();
assert.equal(rcEdge, 0, `wasm_verify_edge_cases failed with code ${rcEdge}`);

console.log(
  `verify_network_world OK: native 64-bit + wasm32 (${wasmBytes.length} bytes, 0 imports) passed all synchronous authority/view/player checks`
);
