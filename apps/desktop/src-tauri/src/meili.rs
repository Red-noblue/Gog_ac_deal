// Meilisearch sidecar（可选，P2）：
// - 作为“关键词增强引擎”的一个备选实现（与 Tantivy 不同：Meili 是本地服务进程）
// - 默认关闭；用户手动启用 + 手动构建索引后才生效
//
// 设计目标：
// - 跨平台（Win/macOS/Linux）
// - 首次使用从官方 GitHub Releases 下载对应平台开源二进制（不需要用户配置下载地址）
// - 端口冲突自愈：默认从 7700 开始尝试
// - 可随时停止，不影响默认 SQLite FTS 路径

use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone)]
struct MeiliPaths {
    base: PathBuf,
    bin: PathBuf,
    logs_dir: PathBuf,
    tmp_dir: PathBuf,
    data_dir: PathBuf,
}

#[derive(Debug, Default)]
pub struct MeiliRuntime {
    pub child: Option<Child>,
    pub local_port: Option<u16>,
    pub log_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeiliStatus {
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
pub struct MeiliInstallResult {
    pub installed: bool,
    pub tag: String,
    pub asset_name: String,
    pub bytes: u64,
    pub sha256: String,
    pub bin_path: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeiliIndexResult {
    pub library_id: String,
    pub index_uid: String,
    pub doc_count: u64,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct MeiliDocHit {
    pub id: i64,
    pub score: f64,
    pub snippet: String,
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

fn meili_paths_from_base(base: PathBuf) -> Result<MeiliPaths, String> {
    let bin_dir = base.join("bin");
    let name = if cfg!(target_os = "windows") {
        "meilisearch.exe"
    } else {
        "meilisearch"
    };
    let bin = bin_dir.join(name);
    let logs_dir = base.join("logs");
    let tmp_dir = base.join("tmp");
    let data_dir = base.join("data");

    ensure_dir(&base)?;
    ensure_dir(&bin_dir)?;
    ensure_dir(&logs_dir)?;
    ensure_dir(&tmp_dir)?;
    ensure_dir(&data_dir)?;

    Ok(MeiliPaths {
        base,
        bin,
        logs_dir,
        tmp_dir,
        data_dir,
    })
}

fn meili_paths(app: &AppHandle) -> Result<MeiliPaths, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    meili_paths_from_base(data_dir.join("meilisearch"))
}

fn now_stamp() -> String {
    let d = time::OffsetDateTime::now_utc();
    d.format(&time::format_description::parse("[year][month][day]-[hour][minute][second]").unwrap())
        .unwrap_or_else(|_| "now".to_string())
}

fn desired_asset_name() -> Result<&'static str, String> {
    let arch = std::env::consts::ARCH;
    #[cfg(target_os = "macos")]
    {
        return match arch {
            "aarch64" => Ok("meilisearch-macos-apple-silicon"),
            "x86_64" => Ok("meilisearch-macos-amd64"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[cfg(target_os = "windows")]
    {
        return match arch {
            "x86_64" => Ok("meilisearch-windows-amd64.exe"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[cfg(target_os = "linux")]
    {
        return match arch {
            "aarch64" => Ok("meilisearch-linux-aarch64"),
            "x86_64" => Ok("meilisearch-linux-amd64"),
            _ => Err(format!("不支持的 CPU 架构：{arch}")),
        };
    }
    #[allow(unreachable_code)]
    Err("当前平台暂不支持 Meilisearch sidecar".to_string())
}

fn github_latest_release(client: &Client) -> Result<GitHubRelease, String> {
    let url = "https://api.github.com/repos/meilisearch/meilisearch/releases/latest";
    client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("获取 Meilisearch Releases 信息失败：{e}"))?
        .json::<GitHubRelease>()
        .map_err(|e| format!("解析 Meilisearch Releases 信息失败：{e}"))
}

fn download_to_file(client: &Client, url: &str, out: &Path) -> Result<(u64, String), String> {
    let mut last_err: Option<String> = None;
    for attempt in 1..=3 {
        if out.exists() {
            let _ = fs::remove_file(out);
        }

        // 二进制可能较大，允许更长超时。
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
        let mut total = 0u64;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = resp
                .read(&mut buf)
                .map_err(|e| format!("读取网络流失败：{e}"))?;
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
        .map_err(|e| format!("运行 meilisearch --version 失败：{e}"))?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !s.is_empty() {
        return Ok(s);
    }
    Ok(String::from_utf8_lossy(&out.stderr).trim().to_string())
}

pub fn install_if_needed_with_client(
    app: &AppHandle,
    download_client: &Client,
) -> Result<MeiliInstallResult, String> {
    let paths = meili_paths(app)?;
    install_if_needed_in_with_client(&paths, download_client)
}

fn install_if_needed_in_with_client(
    paths: &MeiliPaths,
    client: &Client,
) -> Result<MeiliInstallResult, String> {
    let bin = &paths.bin;
    if bin.is_file() {
        let v = detect_installed_version(bin)?;
        return Ok(MeiliInstallResult {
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

    let download_path = paths.tmp_dir.join(format!("{}.{}", rel.tag_name, asset.name));
    if download_path.exists() {
        let _ = fs::remove_file(&download_path);
    }

    let (bytes, sha) = download_to_file(client, &asset.browser_download_url, &download_path)?;
    if bytes == 0 {
        return Err("下载结果为空".to_string());
    }

    // Atomic-ish move to bin path.
    if let Some(parent) = bin.parent() {
        ensure_dir(parent)?;
    }
    if bin.exists() {
        let _ = fs::remove_file(bin);
    }
    fs::rename(&download_path, bin).map_err(|e| format!("移动二进制失败：{e}"))?;
    chmod_exec(bin)?;

    let v = detect_installed_version(bin)?;
    Ok(MeiliInstallResult {
        installed: bin.is_file(),
        tag: rel.tag_name,
        asset_name: asset.name,
        bytes,
        sha256: sha,
        bin_path: bin.to_string_lossy().to_string(),
        version: v,
    })
}

fn probe_health(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/health");
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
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

pub fn stop(rt: &mut MeiliRuntime) -> Result<(), String> {
    if let Some(mut c) = rt.child.take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    rt.local_port = None;
    Ok(())
}

fn refresh_child(rt: &mut MeiliRuntime) {
    if let Some(c) = rt.child.as_mut() {
        if let Ok(Some(_)) = c.try_wait() {
            // exited
            rt.child = None;
        }
    }
}

pub fn get_status(app: &AppHandle, rt: &mut MeiliRuntime) -> Result<MeiliStatus, String> {
    let paths = meili_paths(app)?;
    refresh_child(rt);

    let installed = paths.bin.is_file();
    let installed_version = if installed {
        detect_installed_version(&paths.bin).unwrap_or_default()
    } else {
        "".to_string()
    };

    let mut running = false;
    let mut running_managed = false;
    let mut pid: Option<u32> = None;
    let mut effective_url = "".to_string();

    if let Some(c) = rt.child.as_ref() {
        running = true;
        running_managed = true;
        pid = Some(c.id());
        if let Some(p) = rt.local_port {
            effective_url = format!("http://127.0.0.1:{p}");
        }
    } else if let Some(p) = rt.local_port {
        // Unmanaged but previously detected.
        if probe_health(p) {
            running = true;
            running_managed = false;
            effective_url = format!("http://127.0.0.1:{p}");
        }
    }

    Ok(MeiliStatus {
        effective_url,
        installed,
        installed_version,
        running,
        running_managed,
        pid,
        log_path: rt.log_path.as_ref().map(|p| p.to_string_lossy().to_string()),
    })
}

pub fn start_local_if_installed(app: &AppHandle, rt: &mut MeiliRuntime, port: u16) -> Result<(), String> {
    let paths = meili_paths(app)?;
    if !paths.bin.is_file() {
        return Err("Meilisearch 未安装（请先在高级设置中启动/安装）".to_string());
    }
    start_local_in(app, &paths, rt, port, None)
}

pub fn start_local_with_client(
    app: &AppHandle,
    rt: &mut MeiliRuntime,
    port: u16,
    download_client: &Client,
) -> Result<(), String> {
    let paths = meili_paths(app)?;
    start_local_in(app, &paths, rt, port, Some(download_client))
}

fn start_local_in(
    _app: &AppHandle,
    paths: &MeiliPaths,
    rt: &mut MeiliRuntime,
    port: u16,
    download_client: Option<&Client>,
) -> Result<(), String> {
    refresh_child(rt);
    if rt.child.is_some() {
        return Ok(());
    }

    let bin = &paths.bin;
    if !bin.is_file() {
        let Some(c) = download_client else {
            return Err("Meilisearch 未安装（缺少下载 client）".to_string());
        };
        let _ = install_if_needed_in_with_client(paths, c)?;
    }
    if !bin.is_file() {
        return Err("Meilisearch 尚未安装".to_string());
    }

    // If already running on this port, treat as running (unmanaged).
    if probe_health(port) {
        rt.local_port = Some(port);
        return Ok(());
    }

    ensure_dir(&paths.logs_dir)?;
    ensure_dir(&paths.data_dir)?;

    let log_path = paths.logs_dir.join(format!("meilisearch.{}.log", now_stamp()));
    let log = fs::File::create(&log_path).map_err(|e| format!("创建日志文件失败：{e}"))?;
    let log2 = log.try_clone().map_err(|e| format!("clone 日志失败：{e}"))?;

    // Try ports: port..port+20 (self-heal conflicts).
    for p in port..=port.saturating_add(20) {
        let mut cmd = Command::new(bin);
        cmd.arg("--http-addr")
            .arg(format!("127.0.0.1:{p}"))
            .arg("--db-path")
            .arg(paths.data_dir.to_string_lossy().to_string())
            .arg("--no-analytics")
            .stdout(Stdio::from(log.try_clone().map_err(|e| format!("clone log failed: {e}"))?))
            .stderr(Stdio::from(log2.try_clone().map_err(|e| format!("clone log failed: {e}"))?));

        let child = match cmd.spawn() {
            Ok(v) => v,
            Err(e) => {
                // Spawn can fail if the addr is reserved etc; try next.
                let _ = e;
                continue;
            }
        };

        rt.child = Some(child);
        rt.local_port = Some(p);
        rt.log_path = Some(log_path.clone());

        // Wait for ready (or exit).
        let t0 = std::time::Instant::now();
        loop {
            if probe_health(p) {
                return Ok(());
            }
            refresh_child(rt);
            if rt.child.is_none() {
                break;
            }
            if t0.elapsed() > Duration::from_secs(8) {
                break;
            }
            std::thread::sleep(Duration::from_millis(180));
        }

        // Failed: kill and try next port.
        let _ = stop(rt);
        // Continue to next port.
    }

    Err(format!(
        "Meilisearch 启动失败（已尝试端口 {}..{}），请查看日志：{}",
        port,
        port.saturating_add(20),
        log_path.to_string_lossy()
    ))
}

fn meili_base(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn meili_post_json(client: &Client, base: &str, path: &str, body: serde_json::Value) -> Result<serde_json::Value, String> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = client
        .post(url)
        .json(&body)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Meilisearch 请求失败：{e}"))?;
    resp.json::<serde_json::Value>()
        .map_err(|e| format!("解析 Meilisearch 返回失败：{e}"))
}

fn meili_delete(client: &Client, base: &str, path: &str) -> Result<Option<u64>, String> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = client.delete(url).send().map_err(|e| format!("Meilisearch 请求失败：{e}"))?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    let resp = resp.error_for_status().map_err(|e| format!("Meilisearch 请求失败：{e}"))?;
    let v = resp
        .json::<serde_json::Value>()
        .map_err(|e| format!("解析 Meilisearch 返回失败：{e}"))?;
    Ok(v.get("taskUid").and_then(|x| x.as_u64()))
}

fn meili_get_json(client: &Client, base: &str, path: &str) -> Result<serde_json::Value, String> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let resp = client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Meilisearch 请求失败：{e}"))?;
    resp.json::<serde_json::Value>()
        .map_err(|e| format!("解析 Meilisearch 返回失败：{e}"))
}

fn wait_task(client: &Client, base: &str, task_uid: u64, timeout: Duration) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    loop {
        let v = meili_get_json(client, base, &format!("/tasks/{task_uid}"))?;
        let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
        match status {
            "succeeded" => return Ok(()),
            "failed" => {
                let msg = v
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("task failed");
                return Err(format!("Meilisearch task 失败：{msg}"));
            }
            "canceled" => return Err("Meilisearch task 被取消".to_string()),
            _ => {}
        }
        if t0.elapsed() > timeout {
            return Err(format!("等待 Meilisearch task 超时（{task_uid}）"));
        }
        std::thread::sleep(Duration::from_millis(220));
    }
}

fn index_uid_for_library(library_id: &str) -> String {
    // Meili index uid should be ASCII; library_id is UUID so safe.
    format!("gemini_links_{}", library_id.trim())
}

pub fn rebuild_index_for_library(
    client: &Client,
    port: u16,
    library_id: &str,
    rows: &[crate::storage::HitRow],
) -> Result<MeiliIndexResult, String> {
    let base = meili_base(port);
    let uid = index_uid_for_library(library_id);

    // Drop index (best-effort) to keep it consistent with SQLite.
    if let Some(tid) = meili_delete(client, &base, &format!("/indexes/{uid}"))? {
        wait_task(client, &base, tid, Duration::from_secs(60))?;
    }

    // Create index (id as primary key).
    let _ = meili_post_json(
        client,
        &base,
        "/indexes",
        serde_json::json!({ "uid": uid, "primaryKey": "id" }),
    );

    // Settings: make favorite filterable; keep searchable fields compact.
    let settings_task = meili_post_json(
        client,
        &base,
        &format!("/indexes/{}/settings", index_uid_for_library(library_id)),
        serde_json::json!({
          "searchableAttributes": ["title","digestOneLiner","digestKeywords","tags","notes","account","createdText"],
          "filterableAttributes": ["favorite","account"],
          "displayedAttributes": ["id","url","title","account","tags","notes","favorite","digestOneLiner","digestKeywords","createdText","scrapedAt"],
        }),
    )
    .ok()
    .and_then(|v| v.get("taskUid").and_then(|x| x.as_u64()));

    // Add documents in batches.
    let mut last_task: Option<u64> = settings_task;
    let mut batch: Vec<serde_json::Value> = Vec::new();
    let mut doc_count: u64 = 0;

    for r in rows {
        let url = r.url.trim();
        if url.is_empty() {
            continue;
        }
        batch.push(serde_json::json!({
          "id": r.id,
          "url": url,
          "title": r.title,
          "account": r.account,
          "tags": r.tags,
          "notes": r.notes,
          "favorite": r.favorite,
          "createdText": r.created_text,
          "scrapedAt": r.scraped_at,
          "digestOneLiner": r.digest_one_liner,
          "digestKeywords": r.digest_keywords,
        }));
        doc_count += 1;
        if batch.len() >= 500 {
            let v = meili_post_json(
                client,
                &base,
                &format!("/indexes/{}/documents", index_uid_for_library(library_id)),
                serde_json::Value::Array(batch),
            )?;
            last_task = v.get("taskUid").and_then(|x| x.as_u64()).or(last_task);
            batch = Vec::new();
        }
    }

    if !batch.is_empty() {
        let v = meili_post_json(
            client,
            &base,
            &format!("/indexes/{}/documents", index_uid_for_library(library_id)),
            serde_json::Value::Array(batch),
        )?;
        last_task = v.get("taskUid").and_then(|x| x.as_u64()).or(last_task);
    }

    if let Some(tid) = last_task {
        // Indexing can take a while; keep a generous timeout.
        wait_task(client, &base, tid, Duration::from_secs(300))?;
    }

    Ok(MeiliIndexResult {
        library_id: library_id.to_string(),
        index_uid: index_uid_for_library(library_id),
        doc_count,
        message: format!("已构建 Meilisearch 索引：{doc_count} 条"),
    })
}

fn snippet_from_formatted(f: &serde_json::Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for key in ["title", "digestOneLiner", "digestKeywords", "tags", "notes"] {
        if let Some(v) = f.get(key).and_then(|x| x.as_str()) {
            let t = v.trim();
            if t.is_empty() {
                continue;
            }
            // Prefer shorter fields first.
            parts.push(t.to_string());
        }
    }
    let joined = parts.join(" | ");
    joined
        .replace("<b>", "")
        .replace("</b>", "")
        .trim()
        .to_string()
}

pub fn search_index(
    client: &Client,
    port: u16,
    library_id: &str,
    query: &str,
    limit: usize,
    favorite_only: bool,
) -> Result<Vec<MeiliDocHit>, String> {
    let base = meili_base(port);
    let uid = index_uid_for_library(library_id);

    // If index doesn't exist, treat as 0 hits.
    let exists = client
        .get(format!("{}/indexes/{}", base.trim_end_matches('/'), uid))
        .send()
        .map(|r| r.status().is_success())
        .unwrap_or(false);
    if !exists {
        return Ok(Vec::new());
    }

    let filter = if favorite_only {
        serde_json::Value::String("favorite = true".to_string())
    } else {
        serde_json::Value::Null
    };

    let body = serde_json::json!({
      "q": query,
      "offset": 0,
      "limit": limit as u64,
      "filter": filter,
      "attributes_to_retrieve": ["id"],
      "attributes_to_highlight": ["title","digestOneLiner","digestKeywords","tags","notes"],
      "highlight_pre_tag": "<b>",
      "highlight_post_tag": "</b>",
      "crop_length": 48,
      "show_matches_position": false,
      "show_ranking_score": true,
      "show_ranking_score_details": false,
      "show_performance_details": false,
      "retrieve_vectors": false,
      "matching_strategy": "last"
    });

    let v = meili_post_json(client, &base, &format!("/indexes/{uid}/search"), body)?;
    let hits = v.get("hits").and_then(|x| x.as_array()).cloned().unwrap_or_default();

    let mut out: Vec<MeiliDocHit> = Vec::new();
    for h in hits {
        let id = h.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
        if id == 0 {
            continue;
        }
        let score = h.get("_rankingScore").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let snip = h
            .get("_formatted")
            .map(snippet_from_formatted)
            .unwrap_or_default();
        out.push(MeiliDocHit {
            id,
            score,
            snippet: snip,
        });
    }
    Ok(out)
}

