use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

fn expand_template(root: &Path, native_dir: &Path, name: &str, unit: &mut String) {
    let template = native_dir.join(name);
    println!("cargo:rerun-if-changed={}", template.display());
    unit.push_str(&format!("#line 1 \"{name}\"\n"));
    for (idx, line) in fs::read_to_string(&template).unwrap().lines().enumerate() {
        if let Some(args) = line.strip_prefix("// @source ") {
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
                "expected one {start:?} in {path}"
            );
            let offset = body.find(start).unwrap();
            let rest = &body[offset..];
            let n = match end {
                "}" => rest.find("\n}").unwrap() + 2,
                "block" => {
                    let indent = body[..offset].rsplit('\n').next().unwrap();
                    assert!(indent.trim().is_empty(), "unaligned {start:?} in {path}");
                    let marker = format!("\n{indent}}}");
                    rest.find(&marker)
                        .unwrap_or_else(|| panic!("unclosed {start:?} in {path}"))
                        + marker.len()
                }
                ";" => rest.find(';').unwrap() + 1,
                "" => rest.find('\n').unwrap(),
                s => rest
                    .find(s)
                    .unwrap_or_else(|| panic!("missing {s:?} after {start:?} in {path}")),
            };
            let fragment = &rest[..n];
            let start_line = body[..offset].lines().count() + 1;
            unit.push_str(&format!(
                "#line {start_line} \"{path}\"\n{fragment}\n#line {} \"{name}\"\n",
                idx + 2
            ));
        } else {
            unit.push_str(line);
            unit.push('\n');
        }
    }
}

fn parse_h3_sim_templates(build_rs_path: &Path) -> Vec<String> {
    let text = fs::read_to_string(build_rs_path).expect("read crates/h3-sim/build.rs");
    let anchor = "for name in [";
    let start = text.find(anchor).expect("template list in h3-sim/build.rs") + anchor.len();
    let end = text[start..].find(']').expect("closing bracket") + start;
    let slice = &text[start..end];
    let mut out = Vec::new();
    let mut rest = slice;
    while let Some(q1) = rest.find('"') {
        rest = &rest[q1 + 1..];
        let q2 = rest.find('"').expect("closing quote");
        out.push(rest[..q2].to_string());
        rest = &rest[q2 + 1..];
    }
    assert!(!out.is_empty(), "parsed empty template list");
    out
}

fn main() {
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
        .expect("Set H3_SOURCE to the supplied C++ checkout");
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
    let sim_dir = PathBuf::from("../../crates/h3-sim").canonicalize().unwrap();
    let native_dir = sim_dir.join("native");
    let build_rs_path = sim_dir.join("build.rs");
    println!("cargo:rerun-if-changed={}", build_rs_path.display());

    let mut templates = parse_h3_sim_templates(&build_rs_path);
    for extra in [
        "network_world.cpp.in",
        "network_action.cpp.in",
        "network_packets.cpp.in",
    ] {
        if native_dir.join(extra).is_file() && !templates.iter().any(|t| t == extra) {
            templates.push(extra.to_string());
        }
    }

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let target = env::var("TARGET").unwrap();
    let flags = [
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

    // 1. Full combined TU (all current crates/h3-sim/build.rs templates + network_packets.cpp.in)
    //    compiled with exact build.rs flags (-Werror) to prove zero symbol/macro/type collisions.
    let mut combined = String::new();
    for name in &templates {
        expand_template(&root, &native_dir, name, &mut combined);
    }
    let combined_cpp = out.join("source_port_combined.cpp");
    let combined_obj = out.join("source_port_combined.o");
    fs::write(&combined_cpp, combined).unwrap();
    let status = Command::new(bin.join("clang++"))
        .arg(format!("--target={target}"))
        .args(flags)
        .arg(&combined_cpp)
        .arg("-o")
        .arg(&combined_obj)
        .status()
        .expect("H3_LLVM_BIN must contain clang++");
    assert!(
        status.success(),
        "failed to compile combined templates + network_packets.cpp.in for {target}"
    );

    // 2. Network-stack TU (network_world + network_action + network_packets) linked into
    //    this isolated harness so native & wasm32 tests execute real NetworkWorld + codecs
    //    with zero host imports.
    let mut net_unit = String::new();
    for name in [
        "network_world.cpp.in",
        "network_action.cpp.in",
        "network_packets.cpp.in",
    ] {
        expand_template(&root, &native_dir, name, &mut net_unit);
    }
    let net_cpp = out.join("network_packets_port.cpp");
    let net_obj = out.join("network_packets_port.o");
    let net_lib = out.join(if target.ends_with("msvc") {
        "network_packets_port.lib"
    } else {
        "libnetwork_packets_port.a"
    });
    fs::write(&net_cpp, net_unit).unwrap();
    let status = Command::new(bin.join("clang++"))
        .arg(format!("--target={target}"))
        .args(flags)
        .arg(&net_cpp)
        .arg("-o")
        .arg(&net_obj)
        .status()
        .expect("H3_LLVM_BIN must contain clang++");
    assert!(
        status.success(),
        "failed to compile network_packets TU for {target}"
    );

    let status = Command::new(bin.join("llvm-ar"))
        .arg("rcs")
        .arg(&net_lib)
        .arg(&net_obj)
        .status()
        .expect("H3_LLVM_BIN must contain llvm-ar");
    assert!(status.success());

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=network_packets_port");
}
