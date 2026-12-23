//! Build selected routines from the supplied C++ tree. Keep both platforms on
//! the same implementation, even in native cargo tests. No source is vendored.
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn main() {
    let mut templates = Vec::new();
    for name in ["bridge.cpp.in", "item_toss.cpp.in", "map_phantom.cpp.in", "vehicle_bots.cpp.in", "bot_navigation.cpp.in", "bot_loadout.cpp.in", "vehicle_flip.cpp.in", "camera_fx.cpp.in", "impulse_audio.cpp.in", "vehicle_drive.cpp.in", "vehicle_flight.cpp.in", "follow_obstacle.cpp.in", "orbit.cpp.in", "vehicle_scout.cpp.in", "vehicle_chopper.cpp.in", "vehicle_vtol.cpp.in","limb_motors.cpp.in","corpse_contacts.cpp.in","corpse_response.cpp.in","jammer.cpp.in","boarding.cpp.in","vehicle_entry.cpp.in","seat_ik.cpp.in","seat_motion.cpp.in","animation_events.cpp.in","seat_root.cpp.in","moving_ground.cpp.in","seat_camera.cpp.in","turret_aim.cpp.in","player_look.cpp.in","seat_detach.cpp.in","gamepad.cpp.in","stick_tracking.cpp.in","binoculars.cpp.in","swat.cpp.in","variant_editor.cpp.in","ammo_traits.cpp.in","network_world.cpp.in","network_action.cpp.in","playlist_map.cpp.in","impact_materials.cpp.in","impact_particles.cpp.in","projectile_effects.cpp.in","impact_decals.cpp.in","network_packets.cpp.in","network_time.cpp.in","network_prediction.cpp.in","particle_visibility.cpp.in","listener_audio.cpp.in","scripted_slayer.cpp.in","pickup_target.cpp.in","pickup_swap.cpp.in","powerup_traits.cpp.in",
        "objective_frame.cpp.in", "match_events.cpp.in", "objective_zones.cpp.in",
        "objective_ctf.cpp.in", "objective_oddball.cpp.in", "objective_king.cpp.in",
        "objective_vip.cpp.in", "objective_juggernaut.cpp.in", "objective_territories.cpp.in",
        "objective_assault.cpp.in", "objective_infection.cpp.in",
        "objective_bots.cpp.in", "match_rounds.cpp.in", "starting_weapons.cpp.in", "match_spawns.cpp.in", "match_navpoints.cpp.in", "match_boundaries.cpp.in", "match_cloth.cpp.in",
    ] {
        templates.push(name);
    }
    compile(Path::new("native"), &templates);
}

// Other WASM modules can load independently of the game simulation while
// compiling the same source tree with exactly the same import checks.
pub fn compile(dir: &Path, templates: &[&str]) {
    for key in ["H3_SOURCE", "H3_LLVM_BIN", "USERPROFILE"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let home = PathBuf::from(env::var_os("USERPROFILE").unwrap_or_default());
    let root = env::var_os("H3_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let local = PathBuf::from("../../ref/halo-3");
            if local.join("source").is_dir() {
                local
            } else {
                home.join("tmp/halo3-decomp-ref")
            }
        })
        .canonicalize()
        .expect("Set H3_SOURCE to the supplied C++ checkout (see README.md)");
    let bin = env::var_os("H3_LLVM_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let local = home.join("tools/emsdk/upstream/bin");
            if local.is_dir() {
                local
            } else {
                PathBuf::new()
            }
        });
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let cpp = out.join("source_port.cpp");
    let obj = out.join("source_port.o");
    let target = env::var("TARGET").unwrap();
    let lib = out.join(if target.ends_with("msvc") {
        "source_port.lib"
    } else {
        "libsource_port.a"
    });
    let mut unit = String::new();
    for name in templates {
    let template = dir.join(name);
    println!("cargo:rerun-if-changed={}", template.display());
    unit.push_str(&format!("#line 1 \"{name}\"\n"));
    for (idx, line) in fs::read_to_string(template).unwrap().lines().enumerate() {
        if line == "// @reclaimer-modes" {
            unit.push_str(&compile_reclaimer_modes());
            unit.push_str(&format!("#line {} \"{name}\"\n", idx + 2));
        } else if let Some(args) = line.strip_prefix("// @source ") {
            // Exact, unique delimiters. Fail visibly on an incompatible revision.
            let mut fields = args.split('|');
            let path = fields.next().unwrap();
            let start = fields.next().unwrap();
            let end = fields.next().unwrap();
            let file = root.join(path);
            println!("cargo:rerun-if-changed={}", file.display());
            let body = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("{path}: {e}"))
                .replace("\r\n", "\n");
            assert_eq!(
                body.matches(start).count(),
                1,
                "expected one {start} in {path}"
            );
            let offset = body.find(start).unwrap();
            let rest = &body[offset..];
            let n = match end {
                "}" => rest.find("\n}").unwrap() + 2,
                    // Pull a nested statement together with its closing brace.
                    "block" => {
                        let indent = body[..offset].rsplit('\n').next().unwrap();
                        assert!(indent.trim().is_empty(), "unaligned {start} in {path}");
                        let end = format!("\n{indent}}}");
                        rest.find(&end).unwrap_or_else(|| panic!("unclosed {start} in {path}")) + end.len()
                    }
                ";" => rest.find(';').unwrap() + 1,
                "" => rest.find('\n').unwrap(),
                s => rest
                    .find(s)
                    .unwrap_or_else(|| panic!("missing {s} after {start} in {path}")),
            };
            let fragment = &rest[..n];
            let start_line = body[..offset].lines().count() + 1;
            unit.push_str(&format!(
                "#line {start_line} \"{path}\"\n{fragment}\n#line {} \"{name}\"\n",
                idx + 2
            ));
        } else {
            assert!(!line.trim_start().starts_with("// @source "), "indented import in {name} at line {}", idx+1);
            unit.push_str(line);
            unit.push('\n');
        }
    }
    }
    fs::write(&cpp, unit).unwrap();
    let status = Command::new(bin.join("clang++"))
        .arg(format!("--target={target}"))
        .args([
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
        ])
        .arg(&cpp)
        .arg("-o")
        .arg(&obj)
        .status()
        .expect("H3_LLVM_BIN must contain clang++");
    assert!(
        status.success(),
        "failed to compile the local reference routines"
    );
    let status = Command::new(bin.join("llvm-ar"))
        .arg("rcs")
        .arg(&lib)
        .arg(&obj)
        .status()
        .expect("H3_LLVM_BIN must contain llvm-ar");
    assert!(status.success());
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=source_port");
}

// Only the gameplay crate needs Reclaimer. The preview and lobby builds
// still expand their own @source templates independently.
fn compile_reclaimer_modes() -> String {
    println!("cargo:rerun-if-env-changed=H3_RECLAIMER_MODES");
    println!("cargo:rerun-if-env-changed=PYTHON");
    println!("cargo:rustc-check-cfg=cfg(reclaimer_modes)");
    let Some(folder) = env::var_os("H3_RECLAIMER_MODES").filter(|s| !s.is_empty()) else {
        return String::new();
    };
    println!("cargo:rustc-cfg=reclaimer_modes");
    let modes = PathBuf::from(folder);
    let dir = env::current_dir().unwrap();
    let compiler = dir.ancestors().map(|p| p.join("tools/reclaimer_modes.py"))
        .find(|p| p.is_file()).expect("missing tools/reclaimer_modes.py");
    println!("cargo:rerun-if-changed={}", compiler.display());
    for file in ["gun-game.rmeg", "one-in-the-chamber.rmeg"] {
        println!("cargo:rerun-if-changed={}", modes.join(file).display());
    }
    let result = Command::new(env::var_os("PYTHON").unwrap_or_else(|| "python".into()))
        .arg(compiler).arg("--cpp").env("H3_RECLAIMER_MODES", modes)
        .output().expect("Python 3.11 or newer is needed for the RMEG import");
    assert!(result.status.success(), "RMEG import failed: {}", String::from_utf8_lossy(&result.stderr));
    String::from_utf8(result.stdout).unwrap()
}
