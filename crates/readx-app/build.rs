use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../assets/readx.ico");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let icon_src = manifest_dir.join("../../assets/readx.ico");
    if !icon_src.is_file() {
        panic!("Missing Windows app icon at {}", icon_src.display());
    }

    // Copy icon into OUT_DIR so rc.exe/windres only ever sees an ASCII relative filename.
    let icon_dst = out_dir.join("readx.ico");
    fs::copy(&icon_src, &icon_dst).expect("failed to copy readx.ico into OUT_DIR");

    let version = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
    let (major, minor, patch) = parse_version_triple(&version);
    let rc_content = format!(
        "1 ICON \"readx.ico\"\r\n\
         \r\n\
         1 VERSIONINFO\r\n\
         FILEVERSION {major},{minor},{patch},0\r\n\
         PRODUCTVERSION {major},{minor},{patch},0\r\n\
         FILEFLAGSMASK 0x3fL\r\n\
         FILEFLAGS 0x0L\r\n\
         FILEOS 0x40004L\r\n\
         FILETYPE 0x1L\r\n\
         FILESUBTYPE 0x0L\r\n\
         BEGIN\r\n\
             BLOCK \"StringFileInfo\"\r\n\
             BEGIN\r\n\
                 BLOCK \"040904b0\"\r\n\
                 BEGIN\r\n\
                     VALUE \"CompanyName\", \"ReadX\"\r\n\
                     VALUE \"FileDescription\", \"ReadX\"\r\n\
                     VALUE \"FileVersion\", \"{version}\"\r\n\
                     VALUE \"InternalName\", \"ReadX\"\r\n\
                     VALUE \"OriginalFilename\", \"ReadX.exe\"\r\n\
                     VALUE \"ProductName\", \"ReadX\"\r\n\
                     VALUE \"ProductVersion\", \"{version}\"\r\n\
                 END\r\n\
             END\r\n\
             BLOCK \"VarFileInfo\"\r\n\
             BEGIN\r\n\
                 VALUE \"Translation\", 0x0409, 1200\r\n\
             END\r\n\
         END\r\n"
    );

    let rc_path = out_dir.join("readx.rc");
    fs::write(&rc_path, rc_content).expect("failed to write readx.rc");

    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let compiled = if target_env == "gnu" {
        compile_with_windres(&out_dir)
    } else {
        compile_with_rc(&out_dir)
    };

    match compiled {
        Ok(obj_path) => {
            println!("cargo:rustc-link-arg-bins={}", obj_path.display());
        }
        Err(err) => {
            if env::var_os("CI").is_some() {
                panic!("Failed to embed Windows icon resource: {err}");
            }
            println!("cargo:warning=Failed to embed Windows icon resource: {err}");
        }
    }
}

fn parse_version_triple(version: &str) -> (u32, u32, u32) {
    let clean = version.split(['-', '+']).next().unwrap_or("0.0.0");
    let mut parts = clean.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn compile_with_rc(out_dir: &Path) -> Result<PathBuf, String> {
    let rc_exe = find_rc_exe().ok_or_else(|| "rc.exe not found in PATH or Windows Kits".to_string())?;
    let res_path = out_dir.join("readx.res");
    let status = Command::new(&rc_exe)
        .current_dir(out_dir)
        .args(["/nologo", "/fo", "readx.res", "readx.rc"])
        .status()
        .map_err(|e| format!("failed to run {}: {e}", rc_exe.display()))?;
    if !status.success() {
        return Err(format!("{} exited with {status}", rc_exe.display()));
    }
    let meta = fs::metadata(&res_path)
        .map_err(|e| format!("missing compiled resource {}: {e}", res_path.display()))?;
    if meta.len() == 0 {
        return Err("compiled readx.res is empty".to_string());
    }
    Ok(res_path)
}

fn compile_with_windres(out_dir: &Path) -> Result<PathBuf, String> {
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let candidates: &[&str] = if target_arch == "x86_64" {
        &["windres", "x86_64-w64-mingw32-windres"]
    } else if target_arch == "aarch64" {
        &["windres", "aarch64-w64-mingw32-windres"]
    } else {
        &["windres", "i686-w64-mingw32-windres"]
    };

    let mut last_err = String::from("windres not found");
    let obj_path = out_dir.join("readx_res.o");
    for tool in candidates {
        match Command::new(tool)
            .current_dir(out_dir)
            .args(["-i", "readx.rc", "-o", "readx_res.o", "-O", "coff"])
            .status()
        {
            Ok(status) if status.success() => {
                let meta = fs::metadata(&obj_path)
                    .map_err(|e| format!("missing {}: {e}", obj_path.display()))?;
                if meta.len() == 0 {
                    return Err("compiled readx_res.o is empty".to_string());
                }
                return Ok(obj_path);
            }
            Ok(status) => last_err = format!("{tool} exited with {status}"),
            Err(e) => last_err = format!("failed to run {tool}: {e}"),
        }
    }
    Err(last_err)
}

fn find_rc_exe() -> Option<PathBuf> {
    if let Ok(output) = Command::new("where.exe").arg("rc.exe").output() {
        if output.status.success() {
            if let Some(line) = String::from_utf8_lossy(&output.stdout).lines().next() {
                let p = PathBuf::from(line.trim());
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }

    let host_arch_dir = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        "x86"
    };

    if let (Ok(sdk_dir), Ok(sdk_ver)) = (env::var("WindowsSdkDir"), env::var("WindowsSDKVersion")) {
        let p = PathBuf::from(sdk_dir)
            .join("bin")
            .join(sdk_ver.trim_end_matches(['\\', '/']))
            .join(host_arch_dir)
            .join("rc.exe");
        if p.is_file() {
            return Some(p);
        }
    }

    for env_key in ["ProgramFiles(x86)", "ProgramFiles"] {
        let Some(base) = env::var_os(env_key) else {
            continue;
        };
        let kits_bin = PathBuf::from(base).join("Windows Kits").join("10").join("bin");
        let Ok(entries) = fs::read_dir(&kits_bin) else {
            continue;
        };
        let mut versions: Vec<(Vec<u32>, PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if !path.is_dir() {
                    return None;
                }
                let name = path.file_name()?.to_string_lossy().to_string();
                let nums: Vec<u32> = name
                    .split('.')
                    .filter_map(|s| s.parse::<u32>().ok())
                    .collect();
                if nums.is_empty() {
                    return None;
                }
                let candidate = path.join(host_arch_dir).join("rc.exe");
                if candidate.is_file() {
                    Some((nums, candidate))
                } else {
                    None
                }
            })
            .collect();
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((_, best)) = versions.into_iter().next() {
            return Some(best);
        }
    }

    None
}
