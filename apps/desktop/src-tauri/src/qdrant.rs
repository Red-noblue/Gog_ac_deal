// Qdrant 本地托管（可选）：
// - 远程模式：用户提供 QDRANT_URL（软件只做 HTTP 调用）
// - 本地托管：首次从 qdrant/qdrant 官方 GitHub Releases 下载对应平台二进制，然后在本机启动
//
// 设计目标：
// - 不要求用户手工配置下载地址（使用公开开源发布源）
// - 跨平台（Win/macOS/Linux）
// - 最小侵入：暂不实现“向量检索”，只实现 install/start/stop/status 与配置存储

use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

use flate2::read::GzDecoder;
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;
use tauri::{AppHandle, Manager};
use zip::ZipArchive;

use crate::store;

#[derive(Debug, Clone)]
struct QdrantPaths {
    base: PathBuf,
    bin: PathBuf,
    config: PathBuf,
    logs_dir: PathBuf,
    tmp_dir: PathBuf,
    storage_dir: PathBuf,
    snapshots_dir: PathBuf,
}

#[derive(Debug, Default)]
pub struct QdrantRuntime {
    child: Option<Child>,
    local_port: Option<u16>,
    log_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QdrantStatus {
    pub mode: String, // "remote" | "local"
    pub effective_url: String,
    pub installed: bool,
    pub installed_version: String,
    pub running: bool,
    pub running_managed: bool,
    pub pid: Option<u32>,
    pub log_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QdrantInstallResult {
    pub installed: bool,
    pub tag: String,
    pub asset_name: String,
    pub bytes: u64,
    pub sha256: String,
    pub bin_path: String,
    pub version: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QdrantSetConfigRequest {
    /// "remote" | "local"
    pub mode: String,
    pub remote_url: Option<String>,
    pub api_key: Option<String>,
    pub local_port: Option<u16>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

fn ensure_dir(p: &Path) -> Result<(), String> {
    fs::create_dir_all(p).map_err(|e| format!("创建目录失败：{e}"))?;
    Ok(())
}

fn qdrant_paths_from_base(base: PathBuf) -> Result<QdrantPaths, String> {
    let bin_dir = base.join("bin");
    let name = if cfg!(target_os = "windows") {
        "qdrant.exe"
    } else {
        "qdrant"
    };
    let bin = bin_dir.join(name);
    let config = base.join("config.yaml");
    let logs_dir = base.join("logs");
    let tmp_dir = base.join("tmp");
    let storage_dir = base.join("storage");
    let snapshots_dir = base.join("snapshots");

    // Ensure the core directories exist (best-effort; errors propagated).
    ensure_dir(&base)?;
    ensure_dir(&bin_dir)?;
    ensure_dir(&logs_dir)?;
    ensure_dir(&tmp_dir)?;
    ensure_dir(&storage_dir)?;
    ensure_dir(&snapshots_dir)?;

    Ok(QdrantPaths {
        base,
        bin,
        config,
        logs_dir,
        tmp_dir,
        storage_dir,
        snapshots_dir,
    })
}

fn qdrant_paths(app: &AppHandle) -> Result<QdrantPaths, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    qdrant_paths_from_base(data_dir.join("qdrant"))
}

fn now_stamp() -> String {
    let d = time::OffsetDateTime::now_utc();
    // Keep it filename-friendly (avoid ':')
    d.format(&time::format_description::parse("[year][month][day]-[hour][minute][second]").unwrap())
        .unwrap_or_else(|_| "now".to_string())
}

fn desired_asset_name() -> Result<&'static str, String> {
    let arch = std::env::consts::ARCH;
    #[cfg(target_os = "macos")]
    {
        return match arch {
            "aarch64" => Ok("qdrant-aarch64-apple-darwin.tar.gz"),
            "x86_64" => Ok("qdrant-x86_64-apple-darwin.tar.gz"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[cfg(target_os = "windows")]
    {
        return match arch {
            "x86_64" => Ok("qdrant-x86_64-pc-windows-msvc.zip"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[cfg(target_os = "linux")]
    {
        return match arch {
            "aarch64" => Ok("qdrant-aarch64-unknown-linux-musl.tar.gz"),
            "x86_64" => Ok("qdrant-x86_64-unknown-linux-musl.tar.gz"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[allow(unreachable_code)]
    Err("当前平台暂不支持 Qdrant 本地托管".to_string())
}

fn github_latest_release(client: &Client) -> Result<GitHubRelease, String> {
    let url = "https://api.github.com/repos/qdrant/qdrant/releases/latest";
    client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("获取 Qdrant Releases 信息失败：{e}"))?
        .json::<GitHubRelease>()
        .map_err(|e| format!("解析 Qdrant Releases 信息失败：{e}"))
}

fn download_to_file(client: &Client, url: &str, out: &Path) -> Result<(u64, String), String> {
    // GitHub Releases 在部分网络环境下容易抖动；做少量重试提升成功率。
    let mut last_err: Option<String> = None;
    for attempt in 1..=3 {
        if out.exists() {
            let _ = fs::remove_file(out);
        }

        // 下载往往比普通 API 请求更慢；允许单次下载更长时间（覆盖 client 默认 timeout）。
        let resp = client.get(url).timeout(Duration::from_secs(300)).send();
        let mut resp = match resp.and_then(|r| r.error_for_status()) {
            Ok(v) => v,
            Err(e) => {
                last_err = Some(format!("下载失败：{e}"));
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(600 * attempt as u64));
                    continue;
                }
                return Err(last_err.unwrap_or_else(|| "下载失败".to_string()));
            }
        };

        let mut f = fs::File::create(out).map_err(|e| format!("创建文件失败：{e}"))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut total: u64 = 0;
        loop {
            let n = resp
                .read(&mut buf)
                .map_err(|e| format!("下载读取失败：{e}"))?;
            if n == 0 {
                break;
            }
            f.write_all(&buf[..n])
                .map_err(|e| format!("写入文件失败：{e}"))?;
            hasher.update(&buf[..n]);
            total += n as u64;
        }
        if total == 0 {
            last_err = Some("下载结果为空".to_string());
            if attempt < 3 {
                std::thread::sleep(Duration::from_millis(600 * attempt as u64));
                continue;
            }
            return Err(last_err.unwrap_or_else(|| "下载结果为空".to_string()));
        }

        let sha = hex::encode(hasher.finalize());
        return Ok((total, sha));
    }

    Err(last_err.unwrap_or_else(|| "下载失败".to_string()))
}

fn default_download_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("gemini-links-desktop/0.1")
        // 保守一点：GitHub 在部分地区/网络会慢；给足时间，失败再提示用户配置代理。
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("初始化网络客户端失败：{e}"))
}

fn find_file_recursive(dir: &Path, file_name: &str) -> Option<PathBuf> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let it = match fs::read_dir(&cur) {
            Ok(v) => v,
            Err(_) => continue,
        };
        for ent in it.flatten() {
            let p = ent.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            if p.is_file() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name == file_name {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn extract_tar_gz(archive_path: &Path, out_bin_path: &Path) -> Result<(), String> {
    let f = fs::File::open(archive_path).map_err(|e| format!("打开压缩包失败：{e}"))?;
    let dec = GzDecoder::new(f);
    let mut ar = Archive::new(dec);
    let out_dir = out_bin_path
        .parent()
        .ok_or_else(|| "无法确定 bin 目录".to_string())?;
    ar.unpack(out_dir)
        .map_err(|e| format!("解压 tar.gz 失败：{e}"))?;

    // Some releases may include nested directories; ensure the expected binary path exists.
    if out_bin_path.is_file() {
        return Ok(());
    }
    let want = out_bin_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无法确定二进制文件名".to_string())?;
    let found = find_file_recursive(out_dir, want)
        .ok_or_else(|| format!("解压后未找到可执行文件：{want}"))?;
    fs::rename(&found, out_bin_path).map_err(|e| format!("移动可执行文件失败：{e}"))?;
    Ok(())
}

fn extract_zip(archive_path: &Path, out_bin_path: &Path) -> Result<(), String> {
    let f = fs::File::open(archive_path).map_err(|e| format!("打开压缩包失败：{e}"))?;
    let mut zip = ZipArchive::new(f).map_err(|e| format!("解析 zip 失败：{e}"))?;
    let want = out_bin_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("qdrant.exe");
    let mut found = false;
    for i in 0..zip.len() {
        let mut file = zip
            .by_index(i)
            .map_err(|e| format!("读取 zip 条目失败：{e}"))?;
        let name = file.name().to_string();
        if name.ends_with(want) {
            let mut out =
                fs::File::create(out_bin_path).map_err(|e| format!("创建二进制失败：{e}"))?;
            std::io::copy(&mut file, &mut out).map_err(|e| format!("写入二进制失败：{e}"))?;
            found = true;
            break;
        }
    }
    if !found {
        return Err(format!("zip 中未找到可执行文件：{want}"));
    }
    Ok(())
}

#[cfg(unix)]
fn chmod_exec(p: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(p)
        .map_err(|e| format!("读取权限失败：{e}"))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(p, perms).map_err(|e| format!("设置权限失败：{e}"))?;
    Ok(())
}

#[cfg(not(unix))]
fn chmod_exec(_p: &Path) -> Result<(), String> {
    Ok(())
}

fn detect_installed_version(bin: &Path) -> Result<String, String> {
    if !bin.is_file() {
        return Ok("".to_string());
    }
    let out = Command::new(bin)
        .arg("--version")
        .output()
        .map_err(|e| format!("运行 qdrant --version 失败：{e}"))?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !s.is_empty() {
        return Ok(s);
    }
    Ok(String::from_utf8_lossy(&out.stderr).trim().to_string())
}

pub fn install_if_needed(app: &AppHandle) -> Result<QdrantInstallResult, String> {
    let paths = qdrant_paths(app)?;
    install_if_needed_in(&paths)
}

fn install_if_needed_in(paths: &QdrantPaths) -> Result<QdrantInstallResult, String> {
    let client = default_download_client()?;
    install_if_needed_in_with_client(paths, &client)
}

pub fn install_if_needed_with_client(
    app: &AppHandle,
    client: &Client,
) -> Result<QdrantInstallResult, String> {
    let paths = qdrant_paths(app)?;
    install_if_needed_in_with_client(&paths, client)
}

fn install_if_needed_in_with_client(
    paths: &QdrantPaths,
    client: &Client,
) -> Result<QdrantInstallResult, String> {
    let bin = &paths.bin;
    if bin.is_file() {
        let v = detect_installed_version(bin)?;
        return Ok(QdrantInstallResult {
            installed: true,
            tag: "".to_string(),
            asset_name: "".to_string(),
            bytes: 0,
            sha256: "".to_string(),
            bin_path: bin.to_string_lossy().to_string(),
            version: v,
        });
    }

    let rel = github_latest_release(client)?;
    let asset_name = desired_asset_name()?;
    let asset = rel
        .assets
        .iter()
        .find(|a| a.name == asset_name)
        .ok_or_else(|| format!("找不到对应平台的发布包：{asset_name}"))?
        .clone();

    let download_path = paths
        .tmp_dir
        .join(format!("{}.{}", rel.tag_name, asset.name));
    if download_path.exists() {
        let _ = fs::remove_file(&download_path);
    }

    let (bytes, sha) = download_to_file(client, &asset.browser_download_url, &download_path)?;
    if bytes == 0 {
        return Err("下载结果为空".to_string());
    }

    // Extract
    if asset.name.ends_with(".tar.gz") {
        extract_tar_gz(&download_path, bin)?;
    } else if asset.name.ends_with(".zip") {
        extract_zip(&download_path, bin)?;
    } else {
        return Err(format!("不支持的压缩格式：{}", asset.name));
    }

    chmod_exec(bin)?;

    // Best-effort cleanup.
    let _ = fs::remove_file(&download_path);

    let v = detect_installed_version(bin)?;
    Ok(QdrantInstallResult {
        installed: bin.is_file(),
        tag: rel.tag_name,
        asset_name: asset.name,
        bytes,
        sha256: sha,
        bin_path: bin.to_string_lossy().to_string(),
        version: v,
    })
}

fn write_local_config(paths: &QdrantPaths, port: u16) -> Result<PathBuf, String> {
    ensure_dir(&paths.base)?;
    ensure_dir(&paths.storage_dir)?;
    ensure_dir(&paths.snapshots_dir)?;

    let cfg = paths.config.clone();
    let content = format!(
        r#"log_level: INFO
storage:
  storage_path: ./storage
  snapshots_path: ./snapshots
service:
  host: 127.0.0.1
  http_port: {port}
  grpc_port: null
cluster:
  enabled: false
"#
    );
    fs::write(&cfg, content).map_err(|e| format!("写入 config.yaml 失败：{e}"))?;
    Ok(cfg)
}

fn probe_ready(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/readyz");
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(700))
        .build()
    {
        Ok(v) => v,
        Err(_) => return false,
    };
    match client.get(url).send() {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}

pub fn start_local(app: &AppHandle, rt: &mut QdrantRuntime, port: u16) -> Result<(), String> {
    let paths = qdrant_paths(app)?;
    start_local_in(&paths, rt, port)
}

fn start_local_in(paths: &QdrantPaths, rt: &mut QdrantRuntime, port: u16) -> Result<(), String> {
    let client = default_download_client()?;
    start_local_in_with_client(paths, rt, port, &client)
}

pub fn start_local_with_client(
    app: &AppHandle,
    rt: &mut QdrantRuntime,
    port: u16,
    download_client: &Client,
) -> Result<(), String> {
    let paths = qdrant_paths(app)?;
    start_local_in_with_client(&paths, rt, port, download_client)
}

fn start_local_in_with_client(
    paths: &QdrantPaths,
    rt: &mut QdrantRuntime,
    port: u16,
    download_client: &Client,
) -> Result<(), String> {
    if rt.child.is_some() {
        // Already started in this session.
        return Ok(());
    }

    let bin = &paths.bin;
    if !bin.is_file() {
        // Ensure installed.
        let _ = install_if_needed_in_with_client(paths, download_client)?;
    }
    if !bin.is_file() {
        return Err("Qdrant 尚未安装".to_string());
    }

    // If something is already running on this port, treat as running (but unmanaged).
    if probe_ready(port) {
        return Ok(());
    }

    let cfg = write_local_config(paths, port)?;
    let log_path = paths.logs_dir.join(format!("qdrant-{}.log", now_stamp()));
    let log_file = fs::File::create(&log_path).map_err(|e| format!("创建日志文件失败：{e}"))?;
    let log_file_err = log_file
        .try_clone()
        .map_err(|e| format!("创建日志文件失败：{e}"))?;

    let mut cmd = Command::new(bin);
    cmd.current_dir(&paths.base);
    cmd.arg("--config-path").arg(cfg);
    cmd.arg("--disable-telemetry");
    cmd.stdout(Stdio::from(log_file));
    cmd.stderr(Stdio::from(log_file_err));

    let mut child = cmd.spawn().map_err(|e| format!("启动 Qdrant 失败：{e}"))?;

    // Wait for readiness (best-effort).
    let mut ok = false;
    for _ in 0..30 {
        if probe_ready(port) {
            ok = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
        if let Ok(Some(_status)) = child.try_wait() {
            break;
        }
    }
    if !ok {
        // Keep process for debugging, but surface error.
        rt.child = Some(child);
        rt.local_port = Some(port);
        rt.log_path = Some(log_path);
        return Err("Qdrant 启动后未就绪（可能端口被占用或启动失败）。可查看日志。".to_string());
    }

    rt.child = Some(child);
    rt.local_port = Some(port);
    rt.log_path = Some(log_path);
    Ok(())
}

pub fn stop_local(rt: &mut QdrantRuntime) -> Result<(), String> {
    if let Some(mut child) = rt.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    rt.local_port = None;
    rt.log_path = None;
    Ok(())
}

pub fn get_status(
    app: &AppHandle,
    rt: &mut QdrantRuntime,
    st: &store::AppStore,
) -> Result<QdrantStatus, String> {
    let paths = qdrant_paths(app)?;
    get_status_in(&paths, rt, st)
}

fn get_status_in(
    paths: &QdrantPaths,
    rt: &mut QdrantRuntime,
    st: &store::AppStore,
) -> Result<QdrantStatus, String> {
    // Clean up finished child.
    if let Some(child) = rt.child.as_mut() {
        if let Ok(Some(_)) = child.try_wait() {
            rt.child = None;
            rt.local_port = None;
        }
    }

    let cfg = st.qdrant_settings().clone();
    let mode = cfg.mode.clone();
    let port = cfg.local_port;
    let local_url = format!("http://127.0.0.1:{port}");
    let effective_url = if mode == "local" {
        local_url.clone()
    } else {
        cfg.remote_url.trim().to_string()
    };

    let bin = &paths.bin;
    let installed = bin.is_file();
    let installed_version = if installed {
        detect_installed_version(bin).unwrap_or_default()
    } else {
        "".to_string()
    };

    let mut running_managed = false;
    let mut pid: Option<u32> = None;
    if let Some(child) = rt.child.as_ref() {
        running_managed = true;
        pid = Some(child.id());
    }

    let running = if mode == "local" {
        running_managed || probe_ready(port)
    } else {
        // Remote: we do not probe here (avoid surprising network calls); show false as "unknown".
        false
    };

    Ok(QdrantStatus {
        mode,
        effective_url,
        installed,
        installed_version,
        running,
        running_managed,
        pid,
        log_path: rt
            .log_path
            .as_ref()
            .map(|p| p.to_string_lossy().to_string()),
    })
}

pub fn set_config(st: &mut store::AppStore, req: QdrantSetConfigRequest) -> Result<(), String> {
    let mut cur = st.qdrant_settings().clone();
    let mode = req.mode.trim().to_string();
    if mode != "remote" && mode != "local" {
        return Err("mode 仅支持 remote/local".to_string());
    }
    cur.mode = mode;
    if let Some(v) = req.remote_url {
        cur.remote_url = v.trim().to_string();
    }
    if let Some(v) = req.api_key {
        cur.api_key = v.trim().to_string();
    }
    if let Some(v) = req.local_port {
        if v == 0 {
            return Err("local_port 不能为 0".to_string());
        }
        cur.local_port = v;
    }
    st.set_qdrant_settings(cur);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{storage, store, vector};
    use std::net::TcpListener;

    fn pick_free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .expect("bind ephemeral port")
            .local_addr()
            .expect("local_addr")
            .port()
    }

    // 网络 + 下载 + 启动外部进程：默认不跑，手动 `cargo test -- --ignored` 才会执行。
    #[test]
    #[ignore]
    fn qdrant_local_install_start_stop_smoke() {
        let base =
            std::env::temp_dir().join(format!("gemini-links-qdrant-{}", uuid::Uuid::new_v4()));
        let paths = qdrant_paths_from_base(base).expect("paths");

        let _ = install_if_needed_in(&paths).expect("install");

        let port = pick_free_port();
        let mut rt = QdrantRuntime::default();
        let res = start_local_in(&paths, &mut rt, port);
        if res.is_err() {
            // Ensure we don't leave a child process around on failures.
            let _ = stop_local(&mut rt);
            panic!("start_local failed: {:?}", res);
        }

        assert!(probe_ready(port));

        let _ = stop_local(&mut rt);
        // Wait a bit for the port to be released.
        for _ in 0..20 {
            if !probe_ready(port) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        assert!(!probe_ready(port));
        let _ = std::fs::remove_dir_all(&paths.base);
    }

    // 简单端到端：Qdrant 启动后，构建一小批向量并搜索。
    #[test]
    #[ignore]
    fn qdrant_vector_index_and_search_smoke() {
        let base =
            std::env::temp_dir().join(format!("gemini-links-qdrant-{}", uuid::Uuid::new_v4()));
        let paths = qdrant_paths_from_base(base).expect("paths");

        let _ = install_if_needed_in(&paths).expect("install");

        let port = pick_free_port();
        let mut rt = QdrantRuntime::default();
        start_local_in(&paths, &mut rt, port).expect("start");
        assert!(probe_ready(port));

        let ep = vector::QdrantEndpoint {
            base_url: format!("http://127.0.0.1:{port}"),
            api_key: "".to_string(),
        };

        let mut aicfg = store::AiSettings::default();
        aicfg.embed_provider = "hash".to_string();

        let qdrant_http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("http client");

        let rows = vec![
            storage::HitRow {
                id: 1,
                account: "acc".to_string(),
                title: "0130-美赛Q2品鉴".to_string(),
                url: "https://gemini.google.com/share/aaa111".to_string(),
                created_text: "".to_string(),
                scraped_at: "".to_string(),
                notes: "".to_string(),
                tags: "数学, MCM".to_string(),
                favorite: false,
                body_status: "".to_string(),
                body_fetched_at: "".to_string(),
                body_error: "".to_string(),
                digest_status: "".to_string(),
                digest_fetched_at: "".to_string(),
                digest_error: "".to_string(),
                digest_text: "".to_string(),
                digest_one_liner: "".to_string(),
                digest_keywords: "".to_string(),
                rank: None,
            },
            storage::HitRow {
                id: 2,
                account: "acc".to_string(),
                title: "LEO 卫星轨道误差与时间同步研究".to_string(),
                url: "https://gemini.google.com/share/bbb222".to_string(),
                created_text: "".to_string(),
                scraped_at: "".to_string(),
                notes: "时间同步".to_string(),
                tags: "卫星".to_string(),
                favorite: true,
                body_status: "".to_string(),
                body_fetched_at: "".to_string(),
                body_error: "".to_string(),
                digest_status: "".to_string(),
                digest_fetched_at: "".to_string(),
                digest_error: "".to_string(),
                digest_text: "".to_string(),
                digest_one_liner: "".to_string(),
                digest_keywords: "".to_string(),
                rank: None,
            },
        ];

        let indexed = vector::rebuild_index_for_library(
            &ep,
            "testlib",
            "hash",
            &aicfg,
            None,
            &qdrant_http,
            None,
            &rows,
        )
        .expect("index");
        assert_eq!(indexed, rows.len() as u64);

        let collection = vector::collection_name_for_library("testlib", "hash");
        let hits = vector::vector_search_in_collection(
            &ep,
            &collection,
            "美赛",
            "hash",
            &aicfg,
            None,
            &qdrant_http,
            None,
            5,
            false,
        )
        .expect("search");
        assert!(hits
            .iter()
            .any(|h| h.url == "https://gemini.google.com/share/aaa111"));

        let fav_hits = vector::vector_search_in_collection(
            &ep,
            &collection,
            "卫星",
            "hash",
            &aicfg,
            None,
            &qdrant_http,
            None,
            5,
            true,
        )
        .expect("search fav");
        assert!(fav_hits
            .iter()
            .any(|h| h.url == "https://gemini.google.com/share/bbb222"));

        let _ = stop_local(&mut rt);
        let _ = std::fs::remove_dir_all(&paths.base);
    }
}
