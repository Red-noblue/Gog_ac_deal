// 系统相关能力：
// - 自动检测本机已安装的浏览器（跨平台：macOS / Windows / Linux）
// - 支持“指定 Chrome/Chromium Profile 打开”（用于多账号隔离）
//
// 说明：
// - “指定 Google 账号打开”本质上依赖浏览器的 Cookie/Profile，URL 本身无法指定账号。
// - 因此我们实现的是：选择浏览器 + 选择 Profile（Profile 里登录不同账号）。

use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(target_os = "windows")]
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedBrowserProfile {
    /// Chromium profile directory, e.g. "Default", "Profile 1".
    pub id: String,
    /// Human name shown in the browser (best-effort, read from "Local State").
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedBrowser {
    /// Stable id such as "chrome", "firefox", "safari".
    pub id: String,
    /// Display name.
    pub name: String,
    /// How this browser should be opened on current platform:
    /// - "mac_app"   => target is macOS app name for `open -a`
    /// - "win_exe"   => target is full exe path
    /// - "linux_cmd" => target is command name available in PATH
    pub kind: String,
    /// Platform-specific open target.
    pub target: String,
    /// Whether this browser supports Chromium profiles (best-effort).
    pub supports_profiles: bool,
    /// Detected profiles (only for Chromium family).
    pub profiles: Vec<DetectedBrowserProfile>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUrlRequest {
    pub url: String,
    /// "system" | "mac_app" | "win_exe" | "linux_cmd"
    pub kind: String,
    pub target: Option<String>,
    /// Chromium profile directory, e.g. "Default" / "Profile 1".
    pub profile_directory: Option<String>,
    pub new_window: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUrlsRequest {
    pub urls: Vec<String>,
    /// "system" | "mac_app" | "win_exe" | "linux_cmd"
    pub kind: String,
    pub target: Option<String>,
    /// Chromium profile directory, e.g. "Default" / "Profile 1".
    pub profile_directory: Option<String>,
    /// Whether to create a new window for the first URL (best-effort, depends on browser).
    pub new_window: Option<bool>,
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn is_executable(p: &Path) -> bool {
    if !p.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return p
            .metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var("HOME").ok().map(PathBuf::from)
}

#[cfg(target_os = "windows")]
fn local_app_data() -> Option<PathBuf> {
    std::env::var("LOCALAPPDATA").ok().map(PathBuf::from)
}

#[cfg(target_os = "windows")]
fn program_files() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(v) = std::env::var("PROGRAMFILES") {
        out.push(PathBuf::from(v));
    }
    if let Ok(v) = std::env::var("PROGRAMFILES(X86)") {
        out.push(PathBuf::from(v));
    }
    out
}

fn detect_chromium_profiles(user_data_dir: &Path) -> Vec<DetectedBrowserProfile> {
    let local_state = user_data_dir.join("Local State");
    if !local_state.is_file() {
        return Vec::new();
    }
    let raw = match std::fs::read_to_string(&local_state) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let v: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    // profile.info_cache is a dict where keys are profile dirs ("Default", "Profile 1", ...).
    let cache = v
        .get("profile")
        .and_then(|p| p.get("info_cache"))
        .and_then(|c| c.as_object());

    let Some(cache) = cache else {
        return Vec::new();
    };

    // Default profile dir is almost always "Default". Still keep a best-effort marker.
    let default_dir = v
        .get("profile")
        .and_then(|p| p.get("last_used"))
        .and_then(|x| x.as_str())
        .unwrap_or("Default")
        .to_string();

    let mut out: Vec<DetectedBrowserProfile> = Vec::new();
    for (dir, info) in cache.iter() {
        let profile_name = info
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or(dir)
            .to_string();
        // `user_name` is usually the primary signed-in account email for this profile (very useful for "multi-account").
        let user_name = info
            .get("user_name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let gaia_name = info
            .get("gaia_name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        // Prefer user_name (email) as the display, then fall back to profile_name.
        // Also keep profile_name in the string if it adds information.
        let mut display = if !user_name.is_empty() {
            user_name.clone()
        } else if !gaia_name.is_empty() {
            gaia_name.clone()
        } else {
            profile_name.clone()
        };
        if !profile_name.is_empty() && display != profile_name && !display.contains(&profile_name) {
            display = format!("{display} · {profile_name}");
        }
        out.push(DetectedBrowserProfile {
            id: dir.to_string(),
            name: display,
            is_default: dir == &default_dir || dir == "Default",
        });
    }

    // Sort: default first, then by directory name.
    out.sort_by(|a, b| match (a.is_default, b.is_default) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.id.cmp(&b.id),
    });
    out
}

#[cfg(target_os = "macos")]
fn detect_macos() -> Vec<DetectedBrowser> {
    let mut out = Vec::new();
    let home = home_dir().unwrap_or_else(|| PathBuf::from(""));
    let app = |p: &str| Path::new(p).to_path_buf();

    // Some apps may live in:
    // - /Applications
    // - /System/Applications
    // - ~/Applications
    // Prefer a best-effort existence check; LaunchServices can still open apps by name,
    // but we want detection to show them even if not in /Applications.
    let exists_any = |name: &str| -> bool {
        let candidates = [
            format!("/Applications/{name}.app"),
            format!("/System/Applications/{name}.app"),
            format!("{}/Applications/{}.app", home.to_string_lossy(), name),
        ];
        candidates.iter().any(|p| Path::new(p).exists())
    };

    // id, name, .app path, open target for `open -a`, optional user data dir (for profiles)
    let candidates: Vec<(&str, &str, PathBuf, &str, Option<PathBuf>)> = vec![
        (
            "safari",
            "Safari",
            app("/Applications/Safari.app"),
            "Safari",
            None,
        ),
        (
            "chrome",
            "Google Chrome",
            app("/Applications/Google Chrome.app"),
            "Google Chrome",
            Some(home.join("Library/Application Support/Google/Chrome")),
        ),
        (
            "chrome-beta",
            "Google Chrome Beta",
            app("/Applications/Google Chrome Beta.app"),
            "Google Chrome Beta",
            Some(home.join("Library/Application Support/Google/Chrome Beta")),
        ),
        (
            "chrome-dev",
            "Google Chrome Dev",
            app("/Applications/Google Chrome Dev.app"),
            "Google Chrome Dev",
            Some(home.join("Library/Application Support/Google/Chrome Dev")),
        ),
        (
            "chrome-canary",
            "Google Chrome Canary",
            app("/Applications/Google Chrome Canary.app"),
            "Google Chrome Canary",
            Some(home.join("Library/Application Support/Google/Chrome Canary")),
        ),
        (
            "chromium",
            "Chromium",
            app("/Applications/Chromium.app"),
            "Chromium",
            Some(home.join("Library/Application Support/Chromium")),
        ),
        (
            "edge",
            "Microsoft Edge",
            app("/Applications/Microsoft Edge.app"),
            "Microsoft Edge",
            Some(home.join("Library/Application Support/Microsoft Edge")),
        ),
        (
            "edge-beta",
            "Microsoft Edge Beta",
            app("/Applications/Microsoft Edge Beta.app"),
            "Microsoft Edge Beta",
            Some(home.join("Library/Application Support/Microsoft Edge Beta")),
        ),
        (
            "edge-dev",
            "Microsoft Edge Dev",
            app("/Applications/Microsoft Edge Dev.app"),
            "Microsoft Edge Dev",
            Some(home.join("Library/Application Support/Microsoft Edge Dev")),
        ),
        (
            "edge-canary",
            "Microsoft Edge Canary",
            app("/Applications/Microsoft Edge Canary.app"),
            "Microsoft Edge Canary",
            Some(home.join("Library/Application Support/Microsoft Edge Canary")),
        ),
        (
            "brave",
            "Brave Browser",
            app("/Applications/Brave Browser.app"),
            "Brave Browser",
            Some(home.join("Library/Application Support/BraveSoftware/Brave-Browser")),
        ),
        (
            "brave-beta",
            "Brave Browser Beta",
            app("/Applications/Brave Browser Beta.app"),
            "Brave Browser Beta",
            Some(home.join("Library/Application Support/BraveSoftware/Brave-Browser-Beta")),
        ),
        (
            "brave-nightly",
            "Brave Browser Nightly",
            app("/Applications/Brave Browser Nightly.app"),
            "Brave Browser Nightly",
            Some(home.join("Library/Application Support/BraveSoftware/Brave-Browser-Nightly")),
        ),
        (
            "firefox",
            "Firefox",
            app("/Applications/Firefox.app"),
            "Firefox",
            None,
        ),
        (
            "firefox-developer",
            "Firefox Developer Edition",
            app("/Applications/Firefox Developer Edition.app"),
            "Firefox Developer Edition",
            None,
        ),
        (
            "firefox-nightly",
            "Firefox Nightly",
            app("/Applications/Firefox Nightly.app"),
            "Firefox Nightly",
            None,
        ),
        ("arc", "Arc", app("/Applications/Arc.app"), "Arc", None),
        (
            "vivaldi",
            "Vivaldi",
            app("/Applications/Vivaldi.app"),
            "Vivaldi",
            None,
        ),
        (
            "opera",
            "Opera",
            app("/Applications/Opera.app"),
            "Opera",
            None,
        ),
        (
            "opera-gx",
            "Opera GX",
            app("/Applications/Opera GX.app"),
            "Opera GX",
            None,
        ),
    ];

    for (id, name, app_path, target, user_data) in candidates {
        // Prefer checking known paths, but also accept if it exists in common app folders by name.
        if !app_path.exists() && !exists_any(target) {
            continue;
        }
        let profiles = user_data
            .as_ref()
            .map(|d| detect_chromium_profiles(d))
            .unwrap_or_default();
        out.push(DetectedBrowser {
            id: id.to_string(),
            name: name.to_string(),
            kind: "mac_app".to_string(),
            target: target.to_string(),
            supports_profiles: user_data.is_some(),
            profiles,
        });
    }

    // Extra scan: include other browser-looking apps under common folders.
    // This makes detection feel "complete" even if we don't have a curated list entry.
    let mut scanned = scan_macos_browser_apps(&home);
    out.append(&mut scanned);

    // De-dup by (kind,target)
    let mut uniq: std::collections::BTreeMap<(String, String), DetectedBrowser> =
        std::collections::BTreeMap::new();
    for b in out.into_iter() {
        let key = (b.kind.clone(), b.target.clone());
        match uniq.get(&key) {
            None => {
                uniq.insert(key, b);
            }
            Some(existing) => {
                // Prefer "better" entries:
                // - supports_profiles=true over false
                // - more detected profiles over fewer
                // - curated ids over the generic "browser" id
                let better = (!existing.supports_profiles && b.supports_profiles)
                    || (b.profiles.len() > existing.profiles.len())
                    || (existing.id == "browser" && b.id != "browser");
                if better {
                    uniq.insert(key, b);
                }
            }
        }
    }
    uniq.into_values().collect()
}

#[cfg(target_os = "macos")]
fn scan_macos_browser_apps(home: &Path) -> Vec<DetectedBrowser> {
    fn scan_dir(dir: &Path, out: &mut Vec<DetectedBrowser>) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) != Some("app") {
                continue;
            }
            let name = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string();
            if name.is_empty() {
                continue;
            }
            let lower = name.to_lowercase();
            let looks_like_browser = [
                "chrome",
                "chromium",
                "edge",
                "brave",
                "firefox",
                "safari",
                "opera",
                "vivaldi",
                "arc",
                "browser",
                "duckduckgo",
                "orion",
                "sigma",
            ]
            .iter()
            .any(|k| lower.contains(k));
            if !looks_like_browser {
                continue;
            }

            out.push(DetectedBrowser {
                id: "browser".to_string(),
                name: name.clone(),
                kind: "mac_app".to_string(),
                target: name,
                supports_profiles: false,
                profiles: Vec::new(),
            });
        }
    }

    let mut out = Vec::new();
    scan_dir(Path::new("/Applications"), &mut out);
    scan_dir(Path::new("/System/Applications"), &mut out);
    scan_dir(&home.join("Applications"), &mut out);
    out
}

#[cfg(target_os = "windows")]
fn detect_windows() -> Vec<DetectedBrowser> {
    let mut out = Vec::new();
    let lad = local_app_data();
    let pfs = program_files();

    // Helper: push if exe exists.
    let mut push_exe = |id: &str, name: &str, exe: PathBuf, user_data: Option<PathBuf>| {
        if !is_executable(&exe) {
            return;
        }
        let profiles = user_data
            .as_ref()
            .map(|d| detect_chromium_profiles(d))
            .unwrap_or_default();
        out.push(DetectedBrowser {
            id: id.to_string(),
            name: name.to_string(),
            kind: "win_exe".to_string(),
            target: exe.to_string_lossy().to_string(),
            supports_profiles: user_data.is_some(),
            profiles,
        });
    };

    // Chrome
    if let Some(lad) = lad.as_ref() {
        push_exe(
            "chrome",
            "Google Chrome",
            lad.join("Google/Chrome/Application/chrome.exe"),
            Some(lad.join("Google/Chrome/User Data")),
        );
        push_exe(
            "edge",
            "Microsoft Edge",
            lad.join("Microsoft/Edge/Application/msedge.exe"),
            Some(lad.join("Microsoft/Edge/User Data")),
        );
        push_exe(
            "brave",
            "Brave Browser",
            lad.join("BraveSoftware/Brave-Browser/Application/brave.exe"),
            Some(lad.join("BraveSoftware/Brave-Browser/User Data")),
        );
    }

    for pf in pfs.iter() {
        push_exe(
            "chrome",
            "Google Chrome",
            pf.join("Google/Chrome/Application/chrome.exe"),
            lad.as_ref().map(|d| d.join("Google/Chrome/User Data")),
        );
        push_exe(
            "edge",
            "Microsoft Edge",
            pf.join("Microsoft/Edge/Application/msedge.exe"),
            lad.as_ref().map(|d| d.join("Microsoft/Edge/User Data")),
        );
        push_exe(
            "firefox",
            "Firefox",
            pf.join("Mozilla Firefox/firefox.exe"),
            None,
        );
    }

    // De-dup by (kind,target)
    let mut uniq: BTreeMap<(String, String), DetectedBrowser> = BTreeMap::new();
    for b in out.into_iter() {
        uniq.insert((b.kind.clone(), b.target.clone()), b);
    }
    let mut merged: Vec<DetectedBrowser> = uniq.into_values().collect();

    // Extra: read StartMenuInternet registry keys (more complete than fixed paths).
    // Best-effort; if it fails, we just keep the fixed-path list.
    if let Ok(mut reg_list) = detect_windows_from_registry() {
        merged.append(&mut reg_list);
    }

    // De-dup again (registry can overlap with fixed paths).
    let mut uniq2: BTreeMap<(String, String), DetectedBrowser> = BTreeMap::new();
    for b in merged.into_iter() {
        uniq2.insert((b.kind.clone(), b.target.clone()), b);
    }
    uniq2.into_values().collect()
}

#[cfg(target_os = "windows")]
fn detect_windows_from_registry() -> Result<Vec<DetectedBrowser>, String> {
    fn reg_query(key: &str) -> Result<String, String> {
        let out = Command::new("reg")
            .args(["query", key])
            .output()
            .map_err(|e| format!("reg query failed: {e}"))?;
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    fn reg_query_value(key: &str) -> Result<String, String> {
        let out = Command::new("reg")
            .args(["query", key, "/ve"])
            .output()
            .map_err(|e| format!("reg query /ve failed: {e}"))?;
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    fn parse_subkeys(raw: &str) -> Vec<String> {
        raw.lines()
            .map(|l| l.trim().to_string())
            .filter(|l| l.starts_with("HKEY_") && !l.contains("\\shell\\"))
            .collect()
    }

    fn extract_exe(command: &str) -> Option<String> {
        // Typical value: "\"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" -- \"%1\""
        let s = command.trim();
        if s.starts_with('"') {
            let end = s[1..].find('"')?;
            return Some(s[1..1 + end].to_string());
        }
        // Otherwise: first token.
        let mut it = s.split_whitespace();
        it.next().map(|x| x.to_string())
    }

    let mut out: Vec<DetectedBrowser> = Vec::new();
    let hives = [
        "HKCU\\Software\\Clients\\StartMenuInternet",
        "HKLM\\SOFTWARE\\Clients\\StartMenuInternet",
    ];

    let lad = local_app_data();

    for root in hives {
        let raw = match reg_query(root) {
            Ok(v) => v,
            Err(_) => continue,
        };
        for sub in parse_subkeys(&raw).into_iter() {
            let name = reg_query_value(&sub).ok().and_then(|v| {
                // Line contains: "(Default)    REG_SZ    Google Chrome"
                v.lines()
                    .find(|l| l.contains("REG_SZ"))
                    .and_then(|l| l.split("REG_SZ").nth(1))
                    .map(|s| s.trim().to_string())
            });

            let cmd_key = format!("{sub}\\shell\\open\\command");
            let cmd_raw = match reg_query_value(&cmd_key) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let cmd_line = cmd_raw
                .lines()
                .find(|l| l.contains("REG_SZ"))
                .and_then(|l| l.split("REG_SZ").nth(1))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let exe = match extract_exe(&cmd_line) {
                Some(v) => v,
                None => continue,
            };
            if !Path::new(&exe).exists() {
                continue;
            }

            let lower = exe.to_lowercase();
            let (id, supports_profiles, profiles) = if lower.ends_with("\\chrome.exe") {
                let profiles = lad
                    .as_ref()
                    .map(|d| detect_chromium_profiles(&d.join("Google/Chrome/User Data")))
                    .unwrap_or_default();
                ("chrome".to_string(), true, profiles)
            } else if lower.ends_with("\\msedge.exe") {
                let profiles = lad
                    .as_ref()
                    .map(|d| detect_chromium_profiles(&d.join("Microsoft/Edge/User Data")))
                    .unwrap_or_default();
                ("edge".to_string(), true, profiles)
            } else if lower.ends_with("\\brave.exe") {
                let profiles = lad
                    .as_ref()
                    .map(|d| {
                        detect_chromium_profiles(&d.join("BraveSoftware/Brave-Browser/User Data"))
                    })
                    .unwrap_or_default();
                ("brave".to_string(), true, profiles)
            } else if lower.ends_with("\\firefox.exe") {
                ("firefox".to_string(), false, Vec::new())
            } else {
                ("browser".to_string(), false, Vec::new())
            };

            out.push(DetectedBrowser {
                id,
                name: name.unwrap_or_else(|| "浏览器".to_string()),
                kind: "win_exe".to_string(),
                target: exe,
                supports_profiles,
                profiles,
            });
        }
    }

    Ok(out)
}

#[cfg(target_os = "linux")]
fn which(cmd: &str) -> Option<String> {
    let path = std::env::var("PATH").ok()?;
    for dir in path.split(':') {
        let p = Path::new(dir).join(cmd);
        if is_executable(&p) {
            return Some(cmd.to_string());
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn detect_linux() -> Vec<DetectedBrowser> {
    let mut out = Vec::new();
    let home = home_dir().unwrap_or_else(|| PathBuf::from(""));

    // id, name, command, optional user data dir
    let candidates: Vec<(&str, &str, &str, Option<PathBuf>)> = vec![
        (
            "chrome",
            "Google Chrome",
            "google-chrome",
            Some(home.join(".config/google-chrome")),
        ),
        (
            "chrome-stable",
            "Google Chrome (stable)",
            "google-chrome-stable",
            Some(home.join(".config/google-chrome")),
        ),
        (
            "chromium",
            "Chromium",
            "chromium",
            Some(home.join(".config/chromium")),
        ),
        (
            "chromium-browser",
            "Chromium",
            "chromium-browser",
            Some(home.join(".config/chromium")),
        ),
        (
            "brave",
            "Brave Browser",
            "brave-browser",
            Some(home.join(".config/BraveSoftware/Brave-Browser")),
        ),
        (
            "edge",
            "Microsoft Edge",
            "microsoft-edge",
            Some(home.join(".config/microsoft-edge")),
        ),
        ("firefox", "Firefox", "firefox", None),
    ];

    for (id, name, cmd, user_data) in candidates {
        let Some(cmd) = which(cmd) else { continue };
        let profiles = user_data
            .as_ref()
            .map(|d| detect_chromium_profiles(d))
            .unwrap_or_default();
        out.push(DetectedBrowser {
            id: id.to_string(),
            name: name.to_string(),
            kind: "linux_cmd".to_string(),
            target: cmd,
            supports_profiles: user_data.is_some(),
            profiles,
        });
    }
    // Extra: scan .desktop entries for WebBrowser categories / http handlers.
    out.extend(detect_linux_from_desktop_entries(&home));
    // De-dup by target.
    let mut uniq: std::collections::BTreeMap<String, DetectedBrowser> =
        std::collections::BTreeMap::new();
    for b in out.into_iter() {
        uniq.insert(format!("{}:{}", b.kind, b.target), b);
    }
    uniq.into_values().collect()
}

#[cfg(target_os = "linux")]
fn detect_linux_from_desktop_entries(home: &Path) -> Vec<DetectedBrowser> {
    fn read_small(p: &Path) -> Option<String> {
        let raw = std::fs::read(p).ok()?;
        let max = 64 * 1024;
        let slice = if raw.len() > max {
            &raw[..max]
        } else {
            &raw[..]
        };
        Some(String::from_utf8_lossy(slice).to_string())
    }

    fn parse_line(raw: &str, key: &str) -> Option<String> {
        raw.lines()
            .find(|l| l.starts_with(key))
            .and_then(|l| l.splitn(2, '=').nth(1))
            .map(|v| v.trim().to_string())
    }

    fn exec_to_cmd(exec: &str) -> Option<String> {
        // Exec might be like: "google-chrome-stable %U"
        // or: "\"/usr/bin/brave-browser\" %U"
        let s = exec.trim();
        if s.starts_with('"') {
            let end = s[1..].find('"')?;
            return Some(s[1..1 + end].to_string());
        }
        s.split_whitespace().next().map(|v| v.to_string())
    }

    let dirs = vec![
        PathBuf::from("/usr/share/applications"),
        PathBuf::from("/usr/local/share/applications"),
        home.join(".local/share/applications"),
    ];
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let p = ent.path();
            if p.extension().and_then(|e| e.to_str()) != Some("desktop") {
                continue;
            }
            let Some(raw) = read_small(&p) else { continue };
            let mime =
                raw.contains("x-scheme-handler/http") || raw.contains("x-scheme-handler/https");
            let cat = raw.contains("WebBrowser") || raw.contains("webbrowser");
            if !mime && !cat {
                continue;
            }
            let name = parse_line(&raw, "Name=").unwrap_or_else(|| "浏览器".to_string());
            let exec = parse_line(&raw, "Exec=").unwrap_or_default();
            let Some(cmd) = exec_to_cmd(&exec) else {
                continue;
            };
            let cmd_name = Path::new(&cmd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&cmd)
                .to_string();
            out.push(DetectedBrowser {
                id: "browser".to_string(),
                name,
                kind: "linux_cmd".to_string(),
                target: cmd_name,
                supports_profiles: false,
                profiles: Vec::new(),
            });
        }
    }
    out
}

pub fn detect_browsers() -> Vec<DetectedBrowser> {
    #[cfg(target_os = "macos")]
    {
        return detect_macos();
    }
    #[cfg(target_os = "windows")]
    {
        return detect_windows();
    }
    #[cfg(target_os = "linux")]
    {
        return detect_linux();
    }
    #[allow(unreachable_code)]
    Vec::new()
}

pub fn open_url(req: OpenUrlRequest) -> Result<(), String> {
    let url = req.url.trim().to_string();
    if url.is_empty() {
        return Err("URL 不能为空".to_string());
    }

    // Keep it simple: allow http/https only to avoid weird edge cases.
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持 http/https URL".to_string());
    }

    let new_window = req.new_window.unwrap_or(true);
    let profile = req.profile_directory.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    // Debug aid: print to stdout so `tauri dev` terminal can show the exact request.
    // (No secrets are included here; only the URL and profile directory name.)
    println!(
        "[system_open_url] kind={} target={:?} profile={:?} new_window={} url={}",
        req.kind,
        req.target.as_deref(),
        profile.as_deref(),
        new_window,
        url
    );

    #[cfg(target_os = "macos")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();

        let mut cmd = Command::new("/usr/bin/open");
        if kind == "system" || (kind != "mac_app" && target.trim().is_empty()) {
            cmd.arg(&url);
        } else {
            // If we pass `--args`, we must launch a new instance; otherwise macOS may just activate
            // the already-running app and ignore argv entirely.
            if profile.is_some() {
                cmd.arg("-n");
            }
            cmd.arg("-a").arg(target.trim());
            if let Some(profile_dir) = profile {
                cmd.arg("--args");
                if new_window {
                    cmd.arg("--new-window");
                }
                // Chromium expects value form. Keep it as one argv to preserve spaces like "Profile 1".
                cmd.arg(format!("--profile-directory={profile_dir}"));
                cmd.arg(&url);
            } else {
                cmd.arg(&url);
            }
        }
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();
        if kind == "system" || (kind != "win_exe" && target.trim().is_empty()) {
            // `start` needs cmd.exe and has special quoting rules.
            Command::new("cmd")
                .args(["/C", "start", "", &url])
                .spawn()
                .map_err(|e| format!("打开失败：{e}"))?;
            return Ok(());
        }

        let mut cmd = Command::new(target.trim());
        if let Some(profile_dir) = profile {
            if new_window {
                cmd.arg("--new-window");
            }
            cmd.arg(format!("--profile-directory={profile_dir}"));
        }
        cmd.arg(&url);
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();
        if kind == "system" || (kind != "linux_cmd" && target.trim().is_empty()) {
            Command::new("xdg-open")
                .arg(&url)
                .spawn()
                .map_err(|e| format!("打开失败：{e}"))?;
            return Ok(());
        }

        let mut cmd = Command::new(target.trim());
        if let Some(profile_dir) = profile {
            if new_window {
                cmd.arg("--new-window");
            }
            cmd.arg(format!("--profile-directory={profile_dir}"));
        }
        cmd.arg(&url);
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Err("当前平台暂不支持外置打开".to_string())
}

pub fn open_urls(req: OpenUrlsRequest) -> Result<(), String> {
    let mut urls: Vec<String> = req
        .urls
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .collect();

    urls.retain(|u| u.starts_with("http://") || u.starts_with("https://"));
    if urls.is_empty() {
        return Err("没有可打开的 URL（仅支持 http/https）".to_string());
    }

    let new_window_first = req.new_window.unwrap_or(true);
    let profile = req.profile_directory.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });

    println!(
        "[system_open_urls] kind={} target={:?} profile={:?} new_window_first={} urls={}",
        req.kind,
        req.target.as_deref(),
        profile.as_deref(),
        new_window_first,
        urls.len()
    );

    #[cfg(target_os = "macos")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();

        if kind == "system" || (kind != "mac_app" && target.trim().is_empty()) {
            // System default browser can usually accept multiple URLs in a single `open` call.
            // Doing it in one shot is also more reliable than N sequential opens.
            let mut cmd = Command::new("/usr/bin/open");
            for u in urls {
                cmd.arg(&u);
            }
            cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
            return Ok(());
        }

        // mac_app
        let app_name = target.trim().to_string();

        if let Some(profile_dir) = profile {
            // IMPORTANT (fix for "sometimes only 1 tab opens"):
            // When we use `open -n -a ... --args --profile-directory=...`,
            // subsequent `open -a ... url` calls may target a different running Chrome instance,
            // causing URLs to be lost / opened in the wrong profile.
            //
            // Solution: open all URLs in ONE launch so they become tabs in the same new window.
            let mut cmd = Command::new("/usr/bin/open");
            cmd.arg("-n").arg("-a").arg(&app_name);
            cmd.arg("--args");
            if new_window_first {
                cmd.arg("--new-window");
            }
            cmd.arg(format!("--profile-directory={profile_dir}"));
            for u in urls {
                cmd.arg(&u);
            }
            cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
            return Ok(());
        }

        // No profile: open all URLs in one shot (best-effort; depends on the app).
        let mut cmd = Command::new("/usr/bin/open");
        cmd.arg("-a").arg(&app_name);
        for u in urls {
            cmd.arg(&u);
        }
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();
        if kind == "system" || (kind != "win_exe" && target.trim().is_empty()) {
            for u in urls {
                Command::new("cmd")
                    .args(["/C", "start", "", &u])
                    .spawn()
                    .map_err(|e| format!("打开失败：{e}"))?;
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            return Ok(());
        }

        let exe = target.trim().to_string();
        // Open in one process so URLs become multiple tabs in one window (Chromium family works well).
        // This also avoids race conditions where some URLs fail to open.
        let mut cmd = Command::new(&exe);
        if let Some(ref profile_dir) = profile {
            cmd.arg(format!("--profile-directory={profile_dir}"));
        }
        if new_window_first {
            cmd.arg("--new-window");
        }
        for u in urls {
            cmd.arg(&u);
        }
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let kind = req.kind.as_str();
        let target = req.target.unwrap_or_default();
        if kind == "system" || (kind != "linux_cmd" && target.trim().is_empty()) {
            for u in urls {
                Command::new("xdg-open")
                    .arg(&u)
                    .spawn()
                    .map_err(|e| format!("打开失败：{e}"))?;
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
            return Ok(());
        }

        let cmd_name = target.trim().to_string();
        // Open in one process so URLs become multiple tabs in one window (Chromium family works well).
        let mut cmd = Command::new(&cmd_name);
        if let Some(ref profile_dir) = profile {
            cmd.arg(format!("--profile-directory={profile_dir}"));
        }
        if new_window_first {
            cmd.arg("--new-window");
        }
        for u in urls {
            cmd.arg(&u);
        }
        cmd.spawn().map_err(|e| format!("打开失败：{e}"))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Err("当前平台暂不支持批量外置打开".to_string())
}
