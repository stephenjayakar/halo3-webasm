# Local build

## Prerequisites

Use a short checkout path on 64-bit Windows, for example `C:\src\h3`. Run the commands below from that directory in PowerShell. A first build reads a large solid archive many times. Allow space for extracted tags, intermediate files and Cargo output.

- Install **Git**, **Python 3.12 x64**, **Node.js 22** with npm, **Rust stable** (MSVC, tested with 1.98.1), Visual Studio C++ Build Tools with Windows SDK, and **FFmpeg** with `libopus` and `ffprobe` on PATH.
- Install LLVM with the WebAssembly target or the Emscripten SDK. Set `H3_LLVM_BIN` to the directory containing `clang++.exe`, `llvm-ar.exe` and `wasm-ld.exe`. The build uses `wasm-opt.exe` there if available.
- Install the **Halo 3 Editing Kit** and **Halo 3 in MCC** with English audio. Keep `H3EK.7z`, `bin\x64\7zr.exe` and `bin\x64\libfsbvorbis64.dll` in the kit. The extractor reads MCC's `halo3\maps`, `game_variants`, `hopper_game_variants`, `hopper_map_variants` and `fmod\pc` (sfx and english FSBs with their .info files). Point `H3_MCC` at the parent of `halo3`. The build does not launch or change the game.
- Supply the [upstream source](https://github.com/summers-aaron/halo-3) at the exact revision below. Review [LICENSE](LICENSE), including its additional condition. Upstream source remains in an ignored checkout. If you already have that revision elsewhere, set `H3_SOURCE` to its absolute path instead of cloning.

```powershell
git clone --no-checkout https://github.com/summers-aaron/halo-3.git ref/halo-3
git -C ref/halo-3 checkout --detach fd0106503afb9ebc39af7321254bc7f27a9335b3
rustup target add wasm32-unknown-unknown
py -3.12 -m venv .venv
$env:Path = "$PWD\.venv\Scripts;$env:Path"
python -m pip install -r requirements.txt

# Adjust these examples for your installation.
$env:H3_LLVM_BIN = 'C:\emsdk\upstream\bin'
$env:H3_EK = 'C:\Program Files (x86)\Steam\steamapps\common\H3EK'
$env:H3_MCC = 'D:\SteamLibrary\steamapps\common\Halo The Master Chief Collection'
python build.py
python scripts/serve.py
```

Keep environment variables set for subsequent commands. In a fresh shell, repeat the Path and installation settings. Leave Python assertions enabled. Use a WebGL2 browser at [localhost:8088](http://localhost:8088). Press Ctrl+C to stop. Use `--port 8090` for another port.

## Optional inputs

- **Gun Game and One in the Chamber** are off by default. Set `$env:H3_RECLAIMER_MODES` to a folder containing your compatible Project Reclaimer `gun-game.rmeg` and `one-in-the-chamber.rmeg`. Run the full build. To disable, run `Remove-Item Env:H3_RECLAIMER_MODES` and rebuild. A script change needs both the simulation and the generated catalog.
- **Fonts** default to locally rasterized DejaVu Sans from Matplotlib. To use compatible PC revision 4 UI fonts, set `$env:H3_FONT_PACKAGE` to your `font_package.bin` before building. Unset it to restore DejaVu.
- **Map thumbnails** use the menu atlas unless captured. Run `python build.py --previews` on the first build or `node scripts/capture_lobby_previews.mjs` afterwards. This requires Chrome. Set `CHROME_PATH` for a nonstandard install.

## Local rooms

The default server binds to loopback and starts the Node relay on demand. Open two windows on the same origin. In Multiplayer, create a room in one window and join it from Active lobbies in the other. The first player's browser hosts the match. Humans can replace bots. The lobby supports eight slots. Keep tabs active and use identical builds. Forge is local only.

There is no authentication service here. Anyone with access to the server can list, join and delete rooms and download the local files it serves. Keep it on loopback. For a multi-device test, use your own access-controlled HTTPS reverse proxy with WebSocket upgrades, preserving Host and Origin. Non-local HTTP lacks the secure context needed for multiplayer. Do not expose the development server publicly. The `--solo` switch disables the room routes while keeping bots available.

## Rebuild and verify

`python build.py` installs locked npm dependencies without lifecycle scripts, builds both Rust crates and the lobby module, extracts your assets, and checks them. The Rust simulation calls C++ routines imported by `crates/h3-sim/build.rs` from the pinned checkout. It requires both source trees. [Pack layout](tools/README.md) describes the local formats.

- Use `python build.py --wasm-only` after simulation changes or `python build.py --assets-only` after extractor changes. Ordinary changes in `web/src` need only a reload. Restart the server after relay changes.
- Keep `work/`, `target/`, `ref/`, `web/assets/`, `web/pkg/`, and generated `web/src/catalog.js` and `web/src/variant_schema.js` untracked. For a completely fresh extraction, start from a new checkout. If the C++ importer reports a missing delimiter, verify the exact upstream commit.
- Run these from the same environment after building. Browser checks use a separate Chrome profile and should run one at a time.

```powershell
cargo test --workspace --locked
node scripts/verify_bot_skill.mjs
node scripts/verify_rooms.mjs
node scripts/verify_multiplayer.mjs
node scripts/verify_disc_network.mjs
node scripts/verify_solo.mjs
node scripts/verify_multiplayer_view.mjs --delay-room
```

The private hosting service, accounts, deployment tools and keys are excluded. The [upstream notice](LICENSE) is preserved verbatim for the derived port. It grants no rights to game assets. Separately installed dependencies retain their own licenses.
