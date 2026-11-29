fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_macos_artifact_preview();
    }
    tauri_build::build();
}

fn build_macos_artifact_preview() {
    use std::{env, path::PathBuf, process::Command};

    let source = "src/commands/artifact_preview/macos.m";
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo build output directory"));
    let object = out.join("artifact_preview.o");
    let library = out.join("liborchestratex_artifact_preview.a");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("unsupported macOS architecture"),
    };

    println!("cargo:rerun-if-changed={source}");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    let compiled = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-arch",
            arch,
            "-fobjc-arc",
            "-c",
            source,
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("run the macOS Objective-C compiler");
    assert!(compiled.success(), "compile the macOS HTML preview");
    let archived = Command::new("xcrun")
        .args(["--sdk", "macosx", "ar", "rcs"])
        .arg(&library)
        .arg(&object)
        .status()
        .expect("run the macOS archiver");
    assert!(archived.success(), "archive the macOS HTML preview");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=orchestratex_artifact_preview");
    println!("cargo:rustc-link-lib=framework=WebKit");
}
