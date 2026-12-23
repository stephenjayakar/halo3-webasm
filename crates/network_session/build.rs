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
    for rs in [
        "network_world.rs",
        "network_action.rs",
        "network_packets.rs",
        "network_session.rs",
    ] {
        println!("cargo:rerun-if-changed={}", sim_dir.join("src").join(rs).display());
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

    let mut net_unit = String::new();
    for name in [
        "network_world.cpp.in",
        "network_action.cpp.in",
        "network_packets.cpp.in",
    ] {
        expand_template(&root, &native_dir, name, &mut net_unit);
    }
    let net_cpp = out.join("network_session_port.cpp");
    let net_obj = out.join("network_session_port.o");
    let net_lib = out.join(if target.ends_with("msvc") {
        "network_session_port.lib"
    } else {
        "libnetwork_session_port.a"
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
        "failed to compile network_session C++ stack for {target}"
    );

    let status = Command::new(bin.join("llvm-ar"))
        .arg("rcs")
        .arg(&net_lib)
        .arg(&net_obj)
        .status()
        .expect("H3_LLVM_BIN must contain llvm-ar");
    assert!(status.success());

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=network_session_port");
}
