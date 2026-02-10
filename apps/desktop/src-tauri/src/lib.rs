// 本项目桌面端（Tauri v2）Rust 后端：
// - 管理“库文件”（SQLite）：创建/列出/选择
// - 导入 /sharing 导出的 JSON/CSV
// - 本地检索（SQLite FTS5）与记录编辑（notes/tags/favorite）
//
// 设计原则：默认只打开一个库；支持勾选多个库做跨库搜索（增强功能）。

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use sha2::Digest;
use sysinfo::System;
use tauri::{AppHandle, Emitter, Manager};

pub mod agent;
pub mod ai;
pub mod digest;
pub mod gemini_fetch;
mod net;
mod meili;
mod qdrant;
mod spell;
mod synonyms_cfg;
mod tantivy_mod;
pub mod storage;
mod store;
mod system;
mod vector;

fn open_db_ensured(state: &tauri::State<AppState>, path: &Path) -> Result<storage::Db, String> {
    let db = storage::Db::open(path)?;

    let key = path.to_string_lossy().to_string();
    let need = {
        let cache = state
            .db_schema_ok
            .lock()
            .map_err(|_| "db_schema_ok lock poisoned".to_string())?;
        !cache.contains(&key)
    };

    if need {
        db.ensure_schema()?;
        let mut cache = state
            .db_schema_ok
            .lock()
            .map_err(|_| "db_schema_ok lock poisoned".to_string())?;
        cache.insert(key);
    }

    Ok(db)
}

// 摘要监控（用于 UI 可视化：按 Provider 统计 + 最近事件）
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestProviderMonitor {
    provider_id: String,
    provider_name: String,
    model: String,
    ok: u64,
    failed: u64,
    retried: u64,
    rate_limited: u64,
    timeout: u64,
    connect: u64,
    other: u64,
    last_title: String,
    last_err_class: String,
    last_err: String,
    last_elapsed_ms: u64,
    min_interval_ms: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestMonitorEvent {
    at: String,
    kind: String, // start|ok|retry|fail|skip
    provider_id: String,
    provider_name: String,
    title: String,
    attempt_no: i64,
    elapsed_ms: u64,
    err_class: String,
    err: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestMonitorSnapshot {
    providers: Vec<DigestProviderMonitor>,
    events: Vec<DigestMonitorEvent>,
}

#[derive(Debug, Default)]
struct DigestMonitorRuntime {
    providers: HashMap<String, DigestProviderMonitor>,
    events: VecDeque<DigestMonitorEvent>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct UniverseBuildStatus {
    running: bool,
    message: String,
    started_at: String,
    finished_at: String,
    current_library_id: String,
    done_libraries: u32,
    total_libraries: u32,
}

#[derive(Debug, Default)]
struct UniverseBuildRuntime {
    stop: bool,
    status: UniverseBuildStatus,
}

// 摘要 Provider 自适应探测（用于“主动跑一遍”找到合适 minIntervalMs 并写入记忆）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct SummarizeAutotuneItem {
    provider_id: String,
    provider_name: String,
    model: String,
    floor_min_interval_ms: u32,
    best_min_interval_ms: u32,
    last_elapsed_ms: u64,
    last_err_class: String,
    last_err: String,
    done: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct SummarizeAutotuneStatus {
    running: bool,
    queued: u32,
    done: u32,
    current_provider: String,
    message: String,
    started_at: String,
    finished_at: String,
    items: Vec<SummarizeAutotuneItem>,
}

#[derive(Debug, Default)]
struct SummarizeAutotuneRuntime {
    stop: bool,
    status: SummarizeAutotuneStatus,
}

#[derive(Default)]
struct AppState {
    store: Mutex<store::AppStore>,
    qdrant: Mutex<qdrant::QdrantRuntime>,
    meili: Mutex<meili::MeiliRuntime>,
    gemini_fetch: Mutex<gemini_fetch::GeminiFetchRuntime>,
    digest: Mutex<digest::DigestRuntime>,
    digest_monitor: Mutex<DigestMonitorRuntime>,
    universe_build: Mutex<UniverseBuildRuntime>,
    summarize_autotune: Mutex<SummarizeAutotuneRuntime>,
    tantivy: Mutex<tantivy_mod::TantivyRuntime>,
    // Cache: which SQLite library files have been migrated to the latest schema during this run.
    db_schema_ok: Mutex<HashSet<String>>,
    // Cache: per-library SymSpell dictionaries (built from FTS vocab) for typo correction.
    symspell_cache: Mutex<HashMap<String, spell::SymspellCacheEntry>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportResult {
    library_id: String,
    file_name: String,
    imported: u64,
    updated: u64,
    skipped: u64,
    message: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportResult {
    library_id: String,
    library_name: String,
    file_name: String,
    content: String,
    count: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportSelectedResult {
    file_name: String,
    content: String,
    count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportSelectedOptions {
    #[serde(default = "default_true")]
    include_notes: bool,
    #[serde(default = "default_true")]
    include_tags: bool,
    #[serde(default = "default_true")]
    include_favorite: bool,
    #[serde(default)]
    include_body_text: bool,
    #[serde(default)]
    include_body_json: bool,
    #[serde(default)]
    include_body_meta: bool,
    #[serde(default)]
    include_digest_text: bool,
    #[serde(default)]
    include_digest_meta: bool,
    #[serde(default = "default_true")]
    include_library_info: bool,
}

fn default_true() -> bool {
    true
}

impl Default for ExportSelectedOptions {
    fn default() -> Self {
        Self {
            include_notes: true,
            include_tags: true,
            include_favorite: true,
            include_body_text: false,
            include_body_json: false,
            include_body_meta: false,
            include_digest_text: false,
            include_digest_meta: false,
            include_library_info: true,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportSelectedRequest {
    picks: Vec<gemini_fetch::GeminiFetchJob>,
    file_label: String,
    #[serde(default)]
    options: ExportSelectedOptions,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    library_id: String,
    library_name: String,
    id: i64,
    account: String,
    title: String,
    url: String,
    created_text: String,
    scraped_at: String,
    notes: String,
    tags: String,
    favorite: bool,
    body_status: String,
    body_fetched_at: String,
    body_error: String,
    digest_status: String,
    digest_fetched_at: String,
    digest_error: String,
    digest_text: String,
    digest_one_liner: String,
    digest_keywords: String,
    // FTS rank: smaller is better. For non-FTS queries we can set to null.
    rank: Option<f64>,
    /// 命中解释（可选）：用于 UI 展示“为什么会搜到它”（来源/匹配字段等）。
    #[serde(skip_serializing_if = "Option::is_none", default)]
    explain: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchRequest {
    query: String,
    library_ids: Vec<String>,
    limit: u32,
    favorite_only: bool,
    /// "fts" | "tantivy" | "meili"（可选）。为空/未知 => fts
    #[serde(default)]
    keyword_engine: String,
    /// 当 keyword_engine=tantivy 时使用（"jieba" | "lindera"）。为空 => jieba
    #[serde(default)]
    keyword_tokenizer: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DigestStartOptions {
    /// Picked provider IDs from `ai_summarize_providers`. Empty => use all available.
    #[serde(default)]
    provider_ids: Vec<String>,
    /// 0 or missing => auto (min(available providers, networkProfile.maxConcurrency)).
    #[serde(default)]
    max_concurrency: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsListRequest {
    library_ids: Vec<String>,
    limit: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiSetConfigRequest {
    /// "bigmodel" | "gemini" | "hash" | "fastembed"(需编译 feature)
    embed_provider: Option<String>,
    bigmodel_embed_model: Option<String>,
    gemini_embed_model: Option<String>,
    summarize_auto_tune_enabled: Option<bool>,
    /// Empty => all providers. Only used when summarizeAutoTuneEnabled=true.
    summarize_auto_tune_provider_ids: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountStat {
    account: String,
    count: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetTestResult {
    ok: bool,
    status: u16,
    elapsed_ms: u64,
    message: String,
    used_profile_id: String,
    used_profile_name: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LicenseFetchRequest {
    /// Base URL of licensing backend, e.g. https://xxx.workers.dev
    base_url: String,
    /// Path, e.g. /v1/license/slots
    path: String,
    /// GET | POST
    method: String,
    /// Optional license key (sent as X-License-Key).
    license_key: Option<String>,
    /// Optional admin key (sent as X-Admin-Key).
    admin_key: Option<String>,
    /// Optional JSON body for POST.
    body: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateLinkRequest {
    library_id: String,
    id: i64,
    notes: Option<String>,
    tags: Option<String>,
    favorite: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkBodyResponse {
    url: String,
    title: String,
    body_status: String,
    body_fetched_at: String,
    body_error: String,
    body_text: String,
    body_json: String,
    digest_text: String,
    digest_one_liner: String,
    digest_keywords: String,
}

#[derive(Debug, Serialize)]
struct ExportFileOut {
    kind: String,
    version: u32,
    account: String,
    scraped_at: String,
    library_id: String,
    library_name: String,
    items: Vec<ExportItemOut>,
}

#[derive(Debug, Serialize)]
struct ExportItemOut {
    account: String,
    title: String,
    url: String,
    created_text: String,
    scraped_at: String,
    // Keep similar to Gemini /sharing export.
    raw_text: String,
    // Extended fields (incremental evolution): keep names consistent for future.
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    favorite: Option<bool>,
    // Body fields (optional; can be huge).
    #[serde(skip_serializing_if = "Option::is_none")]
    body_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_fetched_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_json: Option<String>,

    // Digest fields (optional; designed to be small and portable).
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_fetched_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_one_liner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest_keywords: Option<String>,
}

fn safe_filename(name: &str) -> String {
    // Cross-platform-ish filename sanitizer:
    // - Keeps most Unicode (so Chinese library names remain readable)
    // - Replaces Windows-forbidden characters and path separators with `_`
    // - Trims trailing dots/spaces (Windows doesn't like them)
    let mut out = String::with_capacity(name.len());
    let mut last_was_us = false;

    for ch in name.trim().chars() {
        let forbidden =
            matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control();
        let mapped = if forbidden {
            '_'
        } else if ch.is_whitespace() {
            '_'
        } else {
            ch
        };
        if mapped == '_' {
            if last_was_us {
                continue;
            }
            last_was_us = true;
            out.push('_');
        } else {
            last_was_us = false;
            out.push(mapped);
        }
    }

    let trimmed = out
        .trim_matches('_')
        .trim_end_matches(&['.', ' '])
        .to_string();
    if trimmed.is_empty() {
        "library".to_string()
    } else {
        trimmed
    }
}

fn now_stamp() -> String {
    // YYYYMMDD-HHMMSS (local time)
    let now = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    let fmt = time::format_description::parse("[year][month][day]-[hour][minute][second]").unwrap();
    now.format(&fmt).unwrap_or_else(|_| "unknown".to_string())
}

fn now_iso_utc() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

fn normalize_id_list(mut ids: Vec<String>) -> Vec<String> {
    // Keep stable order for cache keys; trim + drop empties + unique.
    let mut out: Vec<String> = Vec::new();
    for s in ids.drain(..) {
        let it = s.trim().to_string();
        if it.is_empty() {
            continue;
        }
        out.push(it);
    }
    out.sort();
    out.dedup();
    out
}

fn universe_scene_cache_key_simple(library_ids: &[String]) -> String {
    if library_ids.len() == 1 {
        return format!("lib.{}", safe_filename(&library_ids[0]));
    }
    let joined = library_ids.join("|");
    let mut h = sha2::Sha256::new();
    h.update(joined.as_bytes());
    let hex = hex::encode(h.finalize());
    // Keep file names short.
    format!("mix.{}", &hex[..16])
}

fn universe_scene_cache_key_with_build(library_ids: &[String], build_key: &str) -> String {
    let base = universe_scene_cache_key_simple(library_ids);
    let mut h = sha2::Sha256::new();
    h.update(build_key.as_bytes());
    let hex = hex::encode(h.finalize());
    format!("{base}.cfg.{}", &hex[..16])
}

fn universe_scene_cache_path_legacy(
    app: &AppHandle,
    library_ids: &[String],
) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let dir = data_dir.join("universe").join("scene_cache");
    ensure_dir(&dir)?;

    let key = universe_scene_cache_key_simple(library_ids);
    Ok(dir.join(format!("scene_cache.v1.{key}.json")))
}

fn universe_scene_cache_path(
    app: &AppHandle,
    library_ids: &[String],
    build_key: &str,
) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let dir = data_dir.join("universe").join("scene_cache");
    ensure_dir(&dir)?;

    let key = universe_scene_cache_key_with_build(library_ids, build_key);
    Ok(dir.join(format!("scene_cache.v1.{key}.json")))
}

fn universe_common_cache_path(app: &AppHandle, library_id: &str) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let dir = data_dir.join("universe").join("common_cache");
    ensure_dir(&dir)?;
    Ok(dir.join(format!(
        "common_cache.v1.lib.{}.json",
        safe_filename(library_id)
    )))
}

fn file_mtime_ms(p: &Path) -> Result<u64, String> {
    let meta = std::fs::metadata(p).map_err(|e| format!("metadata failed: {e}"))?;
    let m = meta
        .modified()
        .map_err(|e| format!("modified time failed: {e}"))?;
    let ms = m
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("mtime before unix epoch: {e}"))?
        .as_millis();
    Ok(ms.min(u64::MAX as u128) as u64)
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(parent).map_err(|e| format!("create_dir_all failed: {e}"))?;
    Ok(())
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("create_dir_all failed: {e}"))?;
    Ok(())
}

fn unique_path_in_dir(dir: &Path, file_name: &str) -> PathBuf {
    let mut candidate = dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    // If name conflicts, add a numeric suffix before extension.
    let base = Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let ext = Path::new(file_name)
        .extension()
        .map(|s| s.to_string_lossy().to_string());
    for i in 1..10_000u32 {
        let f = match &ext {
            Some(e) => format!("{base}.{i}.{e}"),
            None => format!("{base}.{i}"),
        };
        candidate = dir.join(f);
        if !candidate.exists() {
            return candidate;
        }
    }
    // Fallback: timestamp.
    dir.join(format!("{base}.{}.bak", now_stamp()))
}

fn move_file(src: &Path, dst: &Path) -> Result<(), String> {
    // Try fast move first.
    if let Err(e) = std::fs::rename(src, dst) {
        // Cross-device rename can fail; fall back to copy + remove.
        std::fs::copy(src, dst)
            .map_err(|ce| format!("copy failed after rename error {e}: {ce}"))?;
        std::fs::remove_file(src).map_err(|re| format!("remove src failed after copy: {re}"))?;
    }
    Ok(())
}

fn delete_file_if_under(p: &Path, allowed_dir: &Path) -> Result<(), String> {
    if p.exists() {
        if !is_under_dir(p, allowed_dir) {
            return Err("出于安全考虑：仅允许删除应用目录内的文件。".to_string());
        }
        std::fs::remove_file(p).map_err(|e| format!("删除文件失败：{e}"))?;
    }
    Ok(())
}

fn auto_clean_trash(app: &AppHandle, st: &mut store::AppStore) -> Result<u32, String> {
    let days = st.trash_auto_clean_days();
    if days == 0 {
        return Ok(0);
    }

    let now = time::OffsetDateTime::now_utc();
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let trash_dir = data_dir.join("trash");

    let mut kept: Vec<store::TrashedLibraryInfo> = Vec::new();
    let mut removed = 0u32;
    for t in st.take_all_trash().into_iter() {
        // If deleted_at can't be parsed, keep it (avoid surprising deletions).
        let deleted_at = match time::OffsetDateTime::parse(
            &t.deleted_at,
            &time::format_description::well_known::Rfc3339,
        ) {
            Ok(v) => v,
            Err(_) => {
                kept.push(t);
                continue;
            }
        };
        let age_days = (now - deleted_at).whole_days();
        if age_days >= days as i64 {
            // Best-effort delete file; if it fails, keep the entry so user can retry.
            let p = PathBuf::from(&t.path);
            match delete_file_if_under(&p, &trash_dir) {
                Ok(_) => {
                    removed += 1;
                }
                Err(_) => kept.push(t),
            }
        } else {
            kept.push(t);
        }
    }

    st.set_trash(kept);
    Ok(removed)
}

fn load_store_on_start(app: &AppHandle) -> Result<store::AppStore, String> {
    let cfg_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("app_config_dir: {e}"))?;
    let cfg_path = cfg_dir.join("libraries.json");
    ensure_parent_dir(&cfg_path)?;
    store::AppStore::load_or_init(&cfg_path)
}

fn save_store(app: &AppHandle, st: &store::AppStore) -> Result<(), String> {
    let cfg_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("app_config_dir: {e}"))?;
    let cfg_path = cfg_dir.join("libraries.json");
    ensure_parent_dir(&cfg_path)?;
    st.save(&cfg_path)
}

fn default_library_path(app: &AppHandle, library_name: &str) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let file = format!("{}.{}.sqlite3", safe_filename(library_name), now_stamp());
    Ok(data_dir.join("libraries").join(file))
}

fn is_under_dir(child: &Path, parent: &Path) -> bool {
    // Best-effort guard. If canonicalization fails (non-existent path), fall back to prefix check.
    let child = child.canonicalize().unwrap_or_else(|_| child.to_path_buf());
    let parent = parent
        .canonicalize()
        .unwrap_or_else(|_| parent.to_path_buf());
    child.starts_with(parent)
}

#[tauri::command]
async fn app_bootstrap(
    app: AppHandle,
    _state: tauri::State<'_, AppState>,
) -> Result<store::BootstrapResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Disk IO (trash cleanup / config) can block; run off UI thread.
        let state2: tauri::State<AppState> = app.state();

        let mut guard = state2
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        // Ensure config loaded (setup already does, but keep idempotent).
        if guard.config_path().is_none() {
            let loaded = load_store_on_start(&app)?;
            *guard = loaded;
        }

        // Auto-clean recycle bin (best-effort). If it errors, keep going; user can always clean manually.
        if auto_clean_trash(&app, &mut guard).is_ok() {
            let _ = save_store(&app, &guard);
        }
        Ok::<_, String>(guard.bootstrap_response(&app))
    })
    .await
    .map_err(|e| format!("启动初始化任务失败：{e}"))?
}

#[tauri::command]
fn libraries_list(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<Vec<store::LibraryInfo>, String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    // Keep it simple: return config order.
    let _ = app; // reserved for future: enrich with file size/mtime.
    Ok(guard.libraries().to_vec())
}

#[tauri::command]
fn library_create(
    app: AppHandle,
    state: tauri::State<AppState>,
    name: String,
) -> Result<store::LibraryInfo, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("库名不能为空".to_string());
    }

    let path = default_library_path(&app, &name)?;
    ensure_parent_dir(&path)?;

    // Create DB file + schema.
    storage::Db::open(&path)?.ensure_schema()?;

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let lib = guard.add_library(&name, &path)?;
    save_store(&app, &guard)?;
    Ok(lib)
}

#[tauri::command]
fn library_set_default(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
) -> Result<(), String> {
    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    guard.set_default_library(&library_id)?;
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn library_delete(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
    delete_file: bool,
) -> Result<(), String> {
    // Delete semantics:
    // - delete_file=false => move to app recycle bin (recoverable)
    // - delete_file=true  => permanently delete file (irrecoverable, restricted to app data dirs)
    //
    // We intentionally do NOT provide a "remove mapping only" UI action anymore.

    // Read the library info first (for path), then operate on disk, then update config.
    let lib = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard
            .find_library(&library_id)
            .cloned()
            .ok_or_else(|| "找不到库".to_string())?
    };

    let p = PathBuf::from(&lib.path);
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let libraries_dir = data_dir.join("libraries");
    let trash_dir = data_dir.join("trash");

    if delete_file {
        // Permanent delete.
        if p.exists() {
            // Safety: only allow deleting library files under app_data_dir/libraries.
            if !is_under_dir(&p, &libraries_dir) {
                return Err(
          "出于安全考虑：仅允许删除应用数据目录下 libraries/ 内的库文件。若你是手动添加的库文件，请先把库放入回收站再彻底删除，或自行手动删除文件。"
            .to_string(),
        );
            }
            std::fs::remove_file(&p).map_err(|e| format!("删除库文件失败：{e}"))?;
        }
    } else {
        // Move to recycle bin.
        if !p.exists() {
            return Err("库文件不存在，无法放入回收站。".to_string());
        }
        if !is_under_dir(&p, &libraries_dir) {
            return Err(
                "出于安全考虑：仅允许将应用数据目录 libraries/ 内的库文件放入回收站。".to_string(),
            );
        }
        ensure_dir(&trash_dir)?;
        let file_name = p
            .file_name()
            .ok_or_else(|| "无法解析库文件名".to_string())?
            .to_string_lossy()
            .to_string();
        let dst = unique_path_in_dir(&trash_dir, &file_name);
        move_file(&p, &dst)?;

        let mut guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let removed = guard.remove_library(&library_id)?;
        guard.push_trash(store::TrashedLibraryInfo {
            id: removed.id,
            name: removed.name,
            path: dst.to_string_lossy().to_string(),
            original_path: removed.path,
            created_at: removed.created_at,
            last_opened_at: removed.last_opened_at,
            deleted_at: now_iso_utc(),
        });
        save_store(&app, &guard)?;
        return Ok(());
    }

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let _removed = guard.remove_library(&library_id)?;
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn trash_set_auto_clean_days(
    app: AppHandle,
    state: tauri::State<AppState>,
    days: u32,
) -> Result<u32, String> {
    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    guard.set_trash_auto_clean_days(days);
    let _ = auto_clean_trash(&app, &mut guard)?;
    save_store(&app, &guard)?;
    Ok(guard.trash_auto_clean_days())
}

#[tauri::command]
fn trash_empty(app: AppHandle, state: tauri::State<AppState>) -> Result<u32, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let trash_dir = data_dir.join("trash");

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let items = guard.take_all_trash();

    let mut kept: Vec<store::TrashedLibraryInfo> = Vec::new();
    let mut removed = 0u32;
    for t in items.into_iter() {
        let p = PathBuf::from(&t.path);
        match delete_file_if_under(&p, &trash_dir) {
            Ok(_) => removed += 1,
            Err(_) => kept.push(t),
        }
    }
    guard.set_trash(kept);
    save_store(&app, &guard)?;
    Ok(removed)
}

#[tauri::command]
fn trash_restore(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
) -> Result<(), String> {
    // Lookup first (without mutating store) so we can fail safely before changing config.
    let tr = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard
            .find_trashed(&library_id)
            .cloned()
            .ok_or_else(|| "回收站中找不到该库".to_string())?
    };

    let src = PathBuf::from(&tr.path);
    if !src.exists() {
        return Err("回收站中的库文件不存在，无法还原。".to_string());
    }

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let libraries_dir = data_dir.join("libraries");
    let trash_dir = data_dir.join("trash");

    if !is_under_dir(&src, &trash_dir) {
        return Err("出于安全考虑：仅允许还原应用回收站目录中的库文件。".to_string());
    }

    ensure_dir(&libraries_dir)?;

    let original = PathBuf::from(&tr.original_path);
    let preferred_name = original
        .file_name()
        .or_else(|| src.file_name())
        .ok_or_else(|| "无法解析库文件名".to_string())?
        .to_string_lossy()
        .to_string();
    let dst = unique_path_in_dir(&libraries_dir, &preferred_name);
    move_file(&src, &dst)?;

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let tr2 = guard.take_trash(&library_id)?;
    let info = store::LibraryInfo {
        id: tr2.id,
        name: tr2.name,
        path: dst.to_string_lossy().to_string(),
        created_at: tr2.created_at,
        last_opened_at: now_iso_utc(),
    };
    guard.add_library_with_id(info)?;
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn trash_delete(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
) -> Result<(), String> {
    let tr = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard
            .find_trashed(&library_id)
            .cloned()
            .ok_or_else(|| "回收站中找不到该库".to_string())?
    };

    let p = PathBuf::from(&tr.path);
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    let trash_dir = data_dir.join("trash");
    if p.exists() {
        if !is_under_dir(&p, &trash_dir) {
            return Err("出于安全考虑：仅允许删除应用回收站目录中的库文件。".to_string());
        }
        std::fs::remove_file(&p).map_err(|e| format!("删除回收站库文件失败：{e}"))?;
    }

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let _ = guard.take_trash(&library_id)?;
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn import_data(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
    file_name: String,
    content: String,
) -> Result<ImportResult, String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let lib = guard
        .find_library(&library_id)
        .ok_or_else(|| "找不到库".to_string())?;
    let db_path = PathBuf::from(lib.path.clone());
    drop(guard);

    let mut db = storage::Db::open(&db_path)?;
    db.ensure_schema()?;

    let lower = file_name.to_lowercase();
    let (imported, updated, skipped) = if lower.ends_with(".json") {
        db.import_export_json(&content)?
    } else if lower.ends_with(".csv") {
        db.import_export_csv(&content)?
    } else if lower.ends_with(".sqlite") || lower.ends_with(".sqlite3") {
        return Err("SQLite 文件请作为“库文件”添加（数据合并导入暂未实现）".to_string());
    } else {
        return Err("不支持的文件类型（仅支持 .json/.csv）".to_string());
    };

    let mut store_guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    store_guard.touch_library(&library_id);
    save_store(&app, &store_guard)?;

    Ok(ImportResult {
        library_id,
        file_name,
        imported,
        updated,
        skipped,
        message: format!("导入完成：新增 {imported}，更新 {updated}，跳过 {skipped}"),
    })
}

#[tauri::command]
fn export_library(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
    options: Option<ExportSelectedOptions>,
) -> Result<ExportResult, String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let lib = guard
        .find_library(&library_id)
        .cloned()
        .ok_or_else(|| "找不到库".to_string())?;
    drop(guard);

    let db_path = PathBuf::from(lib.path.clone());
    let db = storage::Db::open(&db_path)?;
    db.ensure_schema()?;
    let rows = db.list_all()?;
    let opts = options.unwrap_or_default();

    let mut account_single: Option<String> = None;
    for r in &rows {
        let a = r.account.trim().to_string();
        if a.is_empty() {
            continue;
        }
        match &account_single {
            None => account_single = Some(a),
            Some(x) => {
                if x != &a {
                    account_single = Some(String::new()); // mark as mixed
                    break;
                }
            }
        }
    }
    let file_account = account_single.unwrap_or_default();
    let file_account = if file_account.is_empty() {
        "".to_string()
    } else {
        file_account
    };

    let mut items: Vec<ExportItemOut> = Vec::new();
    for r in rows {
        let mut body_source: Option<String> = None;
        let mut body_text: Option<String> = None;
        let mut body_json: Option<String> = None;
        let mut digest_source: Option<String> = None;

        if opts.include_body_meta
            || opts.include_body_text
            || opts.include_body_json
            || opts.include_digest_meta
            || opts.include_digest_text
        {
            if let Some(er) = db.get_export_row_by_id(r.id)? {
                if opts.include_body_meta && !er.body_source.trim().is_empty() {
                    body_source = Some(er.body_source);
                }
                if opts.include_body_text && !er.body_text.trim().is_empty() {
                    body_text = Some(er.body_text);
                }
                if opts.include_body_json && !er.body_json.trim().is_empty() {
                    body_json = Some(er.body_json);
                }
                if opts.include_digest_meta && !er.digest_source.trim().is_empty() {
                    digest_source = Some(er.digest_source);
                }
            }
        }

        items.push(ExportItemOut {
            raw_text: {
                let t = r.title.trim().to_string();
                let u = r.url.trim().to_string();
                let c = r.created_text.trim().to_string();
                if c.is_empty() {
                    format!("{t} {u} Opens in a new window")
                } else {
                    format!("{t} {u} Opens in a new window {c}")
                }
            },
            account: r.account,
            title: r.title,
            url: r.url,
            created_text: r.created_text,
            scraped_at: r.scraped_at,
            notes: if opts.include_notes {
                Some(r.notes)
            } else {
                None
            },
            tags: if opts.include_tags {
                Some(r.tags)
            } else {
                None
            },
            favorite: if opts.include_favorite {
                Some(r.favorite)
            } else {
                None
            },
            body_status: if opts.include_body_meta {
                Some(r.body_status)
            } else {
                None
            },
            body_fetched_at: if opts.include_body_meta {
                Some(r.body_fetched_at)
            } else {
                None
            },
            body_error: if opts.include_body_meta {
                Some(r.body_error)
            } else {
                None
            },
            body_source,
            body_text,
            body_json,
            digest_status: if opts.include_digest_meta {
                Some(r.digest_status)
            } else {
                None
            },
            digest_fetched_at: if opts.include_digest_meta {
                Some(r.digest_fetched_at)
            } else {
                None
            },
            digest_error: if opts.include_digest_meta {
                Some(r.digest_error)
            } else {
                None
            },
            digest_source,
            digest_text: if opts.include_digest_text && !r.digest_text.trim().is_empty() {
                Some(r.digest_text)
            } else {
                None
            },
            digest_one_liner: if opts.include_digest_text && !r.digest_one_liner.trim().is_empty() {
                Some(r.digest_one_liner)
            } else {
                None
            },
            digest_keywords: if opts.include_digest_text && !r.digest_keywords.trim().is_empty() {
                Some(r.digest_keywords)
            } else {
                None
            },
        });
    }

    let out = ExportFileOut {
        kind: "gemini-public-links".to_string(),
        version: 4,
        account: file_account.clone(),
        scraped_at: now_iso_utc(),
        library_id: lib.id.clone(),
        library_name: lib.name.clone(),
        items,
    };

    let content =
        serde_json::to_string_pretty(&out).map_err(|e| format!("序列化 JSON 失败：{e}"))?;

    let label = if !file_account.trim().is_empty() {
        safe_filename(&file_account)
    } else {
        safe_filename(&lib.name)
    };
    let file_name = format!("gemini-public-links.{label}.{}.json", now_stamp());

    let _ = app;
    Ok(ExportResult {
        library_id: lib.id,
        library_name: lib.name,
        file_name,
        content,
        count: out.items.len() as u64,
    })
}

#[tauri::command]
fn export_selected(
    _app: AppHandle,
    state: tauri::State<AppState>,
    req: ExportSelectedRequest,
) -> Result<ExportSelectedResult, String> {
    if req.picks.is_empty() {
        return Err("未选择任何记录".to_string());
    }

    // Build library map first.
    let lib_map = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut m: HashMap<String, (String, String)> = HashMap::new(); // id -> (name, path)
        for p in &req.picks {
            if m.contains_key(&p.library_id) {
                continue;
            }
            if let Some(lib) = guard.find_library(&p.library_id) {
                m.insert(p.library_id.clone(), (lib.name.clone(), lib.path.clone()));
            }
        }
        m
    };

    // Deduplicate picks while preserving order; drop unknown libraries.
    let mut seen: std::collections::HashSet<(String, i64)> = std::collections::HashSet::new();
    let mut picks: Vec<gemini_fetch::GeminiFetchJob> = Vec::new();
    for p in req.picks {
        if !lib_map.contains_key(&p.library_id) {
            continue;
        }
        let key = (p.library_id.clone(), p.row_id);
        if seen.insert(key) {
            picks.push(p);
        }
    }
    if picks.is_empty() {
        return Err("没有可导出的记录（库不存在或为空）".to_string());
    }

    let opts = req.options;

    // Open DBs lazily per library.
    let mut db_map: HashMap<String, storage::Db> = HashMap::new();
    let mut items: Vec<serde_json::Value> = Vec::new();
    let mut accounts: Vec<String> = Vec::new();

    for p in picks {
        let Some((lib_name, lib_path)) = lib_map.get(&p.library_id) else {
            continue;
        };
        let db = match db_map.get_mut(&p.library_id) {
            Some(d) => d,
            None => {
                let d = storage::Db::open(Path::new(lib_path))?;
                d.ensure_schema()?;
                db_map.insert(p.library_id.clone(), d);
                db_map.get_mut(&p.library_id).unwrap()
            }
        };

        let Some(row) = db.get_export_row_by_id(p.row_id)? else {
            continue;
        };
        if !row.account.trim().is_empty() {
            accounts.push(row.account.clone());
        }

        let title = row.title.trim().to_string();
        let url = row.url.trim().to_string();
        let created = row.created_text.trim().to_string();
        let raw_text = if created.is_empty() {
            format!("{title} {url} Opens in a new window")
        } else {
            format!("{title} {url} Opens in a new window {created}")
        };

        let mut m = serde_json::Map::<String, serde_json::Value>::new();
        m.insert(
            "account".to_string(),
            serde_json::Value::String(row.account),
        );
        m.insert("title".to_string(), serde_json::Value::String(row.title));
        m.insert("url".to_string(), serde_json::Value::String(row.url));
        m.insert(
            "created_text".to_string(),
            serde_json::Value::String(row.created_text),
        );
        m.insert(
            "scraped_at".to_string(),
            serde_json::Value::String(row.scraped_at),
        );
        m.insert("raw_text".to_string(), serde_json::Value::String(raw_text));

        if opts.include_notes {
            m.insert("notes".to_string(), serde_json::Value::String(row.notes));
        }
        if opts.include_tags {
            m.insert("tags".to_string(), serde_json::Value::String(row.tags));
        }
        if opts.include_favorite {
            m.insert(
                "favorite".to_string(),
                serde_json::Value::Bool(row.favorite),
            );
        }

        if opts.include_body_meta {
            m.insert(
                "body_status".to_string(),
                serde_json::Value::String(row.body_status),
            );
            m.insert(
                "body_fetched_at".to_string(),
                serde_json::Value::String(row.body_fetched_at),
            );
            m.insert(
                "body_error".to_string(),
                serde_json::Value::String(row.body_error),
            );
            m.insert(
                "body_source".to_string(),
                serde_json::Value::String(row.body_source),
            );
        }
        if opts.include_body_text {
            m.insert(
                "body_text".to_string(),
                serde_json::Value::String(row.body_text),
            );
        }
        if opts.include_body_json {
            m.insert(
                "body_json".to_string(),
                serde_json::Value::String(row.body_json),
            );
        }

        if opts.include_digest_meta {
            m.insert(
                "digest_status".to_string(),
                serde_json::Value::String(row.digest_status),
            );
            m.insert(
                "digest_fetched_at".to_string(),
                serde_json::Value::String(row.digest_fetched_at),
            );
            m.insert(
                "digest_error".to_string(),
                serde_json::Value::String(row.digest_error),
            );
            m.insert(
                "digest_source".to_string(),
                serde_json::Value::String(row.digest_source),
            );
        }
        if opts.include_digest_text {
            m.insert(
                "digest_text".to_string(),
                serde_json::Value::String(row.digest_text),
            );
            m.insert(
                "digest_one_liner".to_string(),
                serde_json::Value::String(row.digest_one_liner),
            );
            m.insert(
                "digest_keywords".to_string(),
                serde_json::Value::String(row.digest_keywords),
            );
        }

        if opts.include_library_info {
            m.insert(
                "library_id".to_string(),
                serde_json::Value::String(p.library_id.clone()),
            );
            m.insert(
                "library_name".to_string(),
                serde_json::Value::String(lib_name.clone()),
            );
        }

        items.push(serde_json::Value::Object(m));
    }

    // account: if single, keep; else empty.
    let mut account_single: Option<String> = None;
    for a in accounts {
        let a = a.trim().to_string();
        if a.is_empty() {
            continue;
        }
        match &account_single {
            None => account_single = Some(a),
            Some(x) => {
                if x != &a {
                    account_single = Some(String::new());
                    break;
                }
            }
        }
    }
    let account = account_single.unwrap_or_default();
    let account = if account.trim().is_empty() {
        "".to_string()
    } else {
        account
    };

    let count = items.len() as u64;

    let mut root = serde_json::Map::<String, serde_json::Value>::new();
    root.insert(
        "kind".to_string(),
        serde_json::Value::String("gemini-public-links".to_string()),
    );
    root.insert(
        "version".to_string(),
        serde_json::Value::Number(serde_json::Number::from(4)),
    );
    root.insert("account".to_string(), serde_json::Value::String(account));
    root.insert(
        "scraped_at".to_string(),
        serde_json::Value::String(now_iso_utc()),
    );
    root.insert("items".to_string(), serde_json::Value::Array(items));

    let content = serde_json::to_string_pretty(&serde_json::Value::Object(root))
        .map_err(|e| format!("序列化 JSON 失败：{e}"))?;

    let label = safe_filename(&req.file_label);
    let file_name = format!("gemini-public-links.{label}.{}.json", now_stamp());

    Ok(ExportSelectedResult {
        file_name,
        content,
        count,
    })
}

#[tauri::command]
async fn search(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: SearchRequest,
) -> Result<Vec<SearchHit>, String> {
    let limit = req.limit.clamp(1, 200) as usize;
    let q = req.query.trim().to_string();
    let favorite_only = req.favorite_only;
    let keyword_engine = {
        let t = req.keyword_engine.trim().to_lowercase();
        if t == "tantivy" {
            "tantivy".to_string()
        } else if t == "meili" || t == "meilisearch" {
            "meili".to_string()
        } else {
            "fts".to_string()
        }
    };
    let keyword_tokenizer = {
        let t = req.keyword_tokenizer.trim().to_lowercase();
        if t.is_empty() {
            "jieba".to_string()
        } else {
            t
        }
    };

    let libs = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.resolve_libraries_for_search(&req.library_ids)?
    };

    tauri::async_runtime::spawn_blocking(move || {
        // Off the UI thread: SQLite can block on IO / schema migrations.
        let state2: tauri::State<AppState> = app.state();

        // Optional keyword engine clients.
        let meili_port: Option<u16> = if keyword_engine == "meili" {
            let mut rt = state2
                .meili
                .lock()
                .map_err(|_| "meili lock poisoned".to_string())?;
            meili::start_local_if_installed(&app, &mut rt, 7700)?;
            Some(rt.local_port.unwrap_or(7700))
        } else {
            None
        };
        let meili_http: Option<reqwest::blocking::Client> = if meili_port.is_some() {
            Some(
                reqwest::blocking::Client::builder()
                    .no_proxy()
                    .timeout(std::time::Duration::from_secs(15))
                    .build()
                    .map_err(|e| format!("初始化 Meilisearch 客户端失败：{e}"))?,
            )
        } else {
            None
        };

        let mut out: Vec<SearchHit> = Vec::new();
        for lib in libs {
            let db = open_db_ensured(&state2, Path::new(&lib.path))?;
            if q.is_empty() {
                let hits = db.list_recent(limit, favorite_only)?;
                out.extend(hits.into_iter().map(|h| SearchHit {
                    library_id: lib.id.clone(),
                    library_name: lib.name.clone(),
                    id: h.id,
                    account: h.account,
                    title: h.title,
                    url: h.url,
                    created_text: h.created_text,
                    scraped_at: h.scraped_at,
                    notes: h.notes,
                    tags: h.tags,
                    favorite: h.favorite,
                    body_status: h.body_status,
                    body_fetched_at: h.body_fetched_at,
                    body_error: h.body_error,
                    digest_status: h.digest_status,
                    digest_fetched_at: h.digest_fetched_at,
                    digest_error: h.digest_error,
                    digest_text: h.digest_text,
                    digest_one_liner: h.digest_one_liner,
                    digest_keywords: h.digest_keywords,
                    rank: h.rank,
                    explain: None,
                }));
                continue;
            }

            // Keyword engine: default SQLite FTS; optional Tantivy (when compiled & indexed).
            if keyword_engine == "tantivy" {
                let mut rt = state2
                    .tantivy
                    .lock()
                    .map_err(|_| "tantivy lock poisoned".to_string())?;
                let per_lib = (limit * 5).clamp(20, 200);
                let doc_hits =
                    rt.search(&app, &lib.id, &q, per_lib, &keyword_tokenizer)
                        .unwrap_or_default();
                drop(rt);

                if !doc_hits.is_empty() {
                    let mut score_map: std::collections::HashMap<i64, (f64, String)> =
                        std::collections::HashMap::new();
                    let mut ids: Vec<i64> = Vec::new();
                    for dh in doc_hits {
                        ids.push(dh.id);
                        // Tantivy score: larger is better. We store as negative rank to reuse existing sorter.
                        score_map.insert(dh.id, (dh.score, dh.snippet));
                    }
                    let rows = db.get_hit_rows_by_ids(&ids, favorite_only)?;
                    for h in rows {
                        let (score, snip) = score_map
                            .get(&h.id)
                            .cloned()
                            .unwrap_or((0.0, String::new()));
                        let snip_plain = snip.replace("<b>", "").replace("</b>", "");
                        let mut explain = "来源: 关键词(Tantivy)".to_string();
                        if !snip_plain.trim().is_empty() {
                            explain.push_str(" | 片段: ");
                            explain.push_str(snip_plain.trim());
                        }

                        out.push(SearchHit {
                            library_id: lib.id.clone(),
                            library_name: lib.name.clone(),
                            id: h.id,
                            account: h.account,
                            title: h.title,
                            url: h.url,
                            created_text: h.created_text,
                            scraped_at: h.scraped_at,
                            notes: h.notes,
                            tags: h.tags,
                            favorite: h.favorite,
                            body_status: h.body_status,
                            body_fetched_at: h.body_fetched_at,
                            body_error: h.body_error,
                            digest_status: h.digest_status,
                            digest_fetched_at: h.digest_fetched_at,
                            digest_error: h.digest_error,
                            digest_text: h.digest_text,
                            digest_one_liner: h.digest_one_liner,
                            digest_keywords: h.digest_keywords,
                            rank: Some(-score),
                            explain: Some(explain),
                        });
                    }
                    continue;
                }
                // If Tantivy yields 0 hits (or is unavailable), fall back to SQLite FTS.
            }

            if keyword_engine == "meili" {
                let Some(port) = meili_port else {
                    return Err("Meilisearch 未启动".to_string());
                };
                let client = meili_http.as_ref().ok_or_else(|| "Meilisearch client 未初始化".to_string())?;
                let per_lib = (limit * 5).clamp(20, 200);
                let doc_hits =
                    meili::search_index(client, port, &lib.id, &q, per_lib, favorite_only)
                        .unwrap_or_default();

                if !doc_hits.is_empty() {
                    let mut score_map: std::collections::HashMap<i64, (f64, String)> =
                        std::collections::HashMap::new();
                    let mut ids: Vec<i64> = Vec::new();
                    for dh in doc_hits {
                        ids.push(dh.id);
                        score_map.insert(dh.id, (dh.score, dh.snippet));
                    }
                    let rows = db.get_hit_rows_by_ids(&ids, favorite_only)?;
                    for h in rows {
                        let (score, snip) = score_map
                            .get(&h.id)
                            .cloned()
                            .unwrap_or((0.0, String::new()));
                        let mut explain = "来源: 关键词(Meilisearch)".to_string();
                        let sn = snip.trim();
                        if !sn.is_empty() {
                            explain.push_str(" | 片段: ");
                            explain.push_str(sn);
                        }
                        out.push(SearchHit {
                            library_id: lib.id.clone(),
                            library_name: lib.name.clone(),
                            id: h.id,
                            account: h.account,
                            title: h.title,
                            url: h.url,
                            created_text: h.created_text,
                            scraped_at: h.scraped_at,
                            notes: h.notes,
                            tags: h.tags,
                            favorite: h.favorite,
                            body_status: h.body_status,
                            body_fetched_at: h.body_fetched_at,
                            body_error: h.body_error,
                            digest_status: h.digest_status,
                            digest_fetched_at: h.digest_fetched_at,
                            digest_error: h.digest_error,
                            digest_text: h.digest_text,
                            digest_one_liner: h.digest_one_liner,
                            digest_keywords: h.digest_keywords,
                            rank: Some(-score),
                            explain: Some(explain),
                        });
                    }
                    continue;
                }
                // If Meili yields 0 hits (or index missing), fall back to SQLite FTS.
            }

            let hits = db.search_fts(&q, limit, favorite_only)?;
            out.extend(hits.into_iter().map(|h| SearchHit {
                library_id: lib.id.clone(),
                library_name: lib.name.clone(),
                id: h.id,
                account: h.account,
                title: h.title,
                url: h.url,
                created_text: h.created_text,
                scraped_at: h.scraped_at,
                notes: h.notes,
                tags: h.tags,
                favorite: h.favorite,
                body_status: h.body_status,
                body_fetched_at: h.body_fetched_at,
                body_error: h.body_error,
                digest_status: h.digest_status,
                digest_fetched_at: h.digest_fetched_at,
                digest_error: h.digest_error,
                digest_text: h.digest_text,
                digest_one_liner: h.digest_one_liner,
                digest_keywords: h.digest_keywords,
                rank: h.rank,
                explain: None,
            }));
        }

        // Merge sort: FTS rank first (smaller better). If rank missing, fall back to id desc.
        if q.is_empty() {
            out.sort_by(|a, b| b.id.cmp(&a.id));
        } else {
            out.sort_by(|a, b| match (a.rank, b.rank) {
                (Some(ra), Some(rb)) => ra.partial_cmp(&rb).unwrap_or(std::cmp::Ordering::Equal),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => b.id.cmp(&a.id),
            });
        }
        out.truncate(limit);
        Ok::<_, String>(out)
    })
    .await
    .map_err(|e| format!("搜索任务失败：{e}"))?
}

#[tauri::command]
async fn tantivy_index_rebuild(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_id: String,
    tokenizer: Option<String>,
) -> Result<tantivy_mod::TantivyIndexResult, String> {
    let tok = tokenizer.unwrap_or_else(|| "jieba".to_string());
    let lib = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard
            .find_library(&library_id)
            .cloned()
            .ok_or_else(|| "找不到库".to_string())?
    };
    let db_path = PathBuf::from(lib.path);

    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();
        // Ensure schema migrated before reading.
        let _ = open_db_ensured(&state2, &db_path)?;
        let mut rt = state2
            .tantivy
            .lock()
            .map_err(|_| "tantivy lock poisoned".to_string())?;
        rt.rebuild_index(&app, &library_id, &db_path, &tok)
    })
    .await
    .map_err(|e| format!("索引构建任务失败：{e}"))?
}

#[tauri::command]
fn vector_index_rebuild(
    app: AppHandle,
    state: tauri::State<AppState>,
    library_id: String,
) -> Result<vector::VectorIndexResult, String> {
    // Read library + qdrant config first (avoid holding locks during network/process ops).
    let (lib, qcfg, aicfg, netcfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let lib = guard
            .find_library(&library_id)
            .cloned()
            .ok_or_else(|| "找不到库".to_string())?;
        (
            lib,
            guard.qdrant_settings().clone(),
            guard.ai_settings().clone(),
            guard.network_settings().clone(),
        )
    };

    let db_path = PathBuf::from(lib.path.clone());
    let db = storage::Db::open(&db_path)?;
    db.ensure_schema()?;
    let rows = db.list_all()?;

    let (qdrant_download_http, _qdrant_download_prof) = if qcfg.mode.trim() == "local" {
        let (c, p) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
        (Some(c), Some(p))
    } else {
        (None, None)
    };

    let mut rt = state
        .qdrant
        .lock()
        .map_err(|_| "qdrant lock poisoned".to_string())?;
    let ep = vector::ensure_qdrant_endpoint(&app, &qcfg, &mut rt, qdrant_download_http.as_ref())?;
    drop(rt);

    let provider = aicfg.embed_provider.trim().to_lowercase();
    let need_remote_embed = matches!(provider.as_str(), "bigmodel" | "gemini");
    let secrets = if need_remote_embed {
        Some(ai::load_secrets(&app)?.0)
    } else {
        None
    };

    let qdrant_http = if qcfg.mode.trim() == "local" {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| format!("初始化 Qdrant 客户端失败：{e}"))?
    } else {
        net::build_client_for_module(&netcfg, net::MODULE_QDRANT_REMOTE)?.0
    };
    let ai_http = if need_remote_embed {
        Some(net::build_client_for_module(&netcfg, net::MODULE_AI_EMBED)?.0)
    } else {
        None
    };

    let t0 = std::time::Instant::now();
    let indexed = vector::rebuild_index_for_library(
        &ep,
        &lib.id,
        &provider,
        &aicfg,
        secrets.as_ref(),
        &qdrant_http,
        ai_http.as_ref(),
        &rows,
    )?;
    let ms = t0.elapsed().as_millis();

    Ok(vector::VectorIndexResult {
        library_id: lib.id.clone(),
        collection: vector::collection_name_for_library(&lib.id, &provider),
        indexed,
        message: format!("已重建向量索引：{indexed} 条（{ms} ms，provider={provider}）"),
    })
}

fn vector_search_impl(
    app: &AppHandle,
    state: &tauri::State<AppState>,
    req: vector::VectorSearchRequest,
) -> Result<Vec<SearchHit>, String> {
    let limit = req.limit.clamp(1, 200) as usize;
    let q = req.query.trim().to_string();

    let (libs, qcfg, aicfg, netcfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let libs = guard.resolve_libraries_for_search(&req.library_ids)?;
        (
            libs,
            guard.qdrant_settings().clone(),
            guard.ai_settings().clone(),
            guard.network_settings().clone(),
        )
    };

    if q.is_empty() {
        // 空查询：回退到“最近”列表，保持体验一致。
        let mut out: Vec<SearchHit> = Vec::new();
        for lib in libs {
            let db = open_db_ensured(state, Path::new(&lib.path))?;
            let hits = db.list_recent(limit, req.favorite_only)?;
            out.extend(hits.into_iter().map(|h| SearchHit {
                library_id: lib.id.clone(),
                library_name: lib.name.clone(),
                id: h.id,
                account: h.account,
                title: h.title,
                url: h.url,
                created_text: h.created_text,
                scraped_at: h.scraped_at,
                notes: h.notes,
                tags: h.tags,
                favorite: h.favorite,
                body_status: h.body_status,
                body_fetched_at: h.body_fetched_at,
                body_error: h.body_error,
                digest_status: h.digest_status,
                digest_fetched_at: h.digest_fetched_at,
                digest_error: h.digest_error,
                digest_text: h.digest_text,
                digest_one_liner: h.digest_one_liner,
                digest_keywords: h.digest_keywords,
                rank: None,
                explain: None,
            }));
        }
        out.sort_by(|a, b| b.id.cmp(&a.id));
        out.truncate(limit);
        return Ok(out);
    }

    let (qdrant_download_http, _qdrant_download_prof) = if qcfg.mode.trim() == "local" {
        let (c, p) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
        (Some(c), Some(p))
    } else {
        (None, None)
    };

    // Ensure qdrant ready (auto start local if needed).
    let mut rt = state
        .qdrant
        .lock()
        .map_err(|_| "qdrant lock poisoned".to_string())?;
    let ep = vector::ensure_qdrant_endpoint(app, &qcfg, &mut rt, qdrant_download_http.as_ref())?;
    drop(rt);

    let provider = aicfg.embed_provider.trim().to_lowercase();
    let need_remote_embed = matches!(provider.as_str(), "bigmodel" | "gemini");
    let secrets = if need_remote_embed {
        Some(ai::load_secrets(app)?.0)
    } else {
        None
    };

    let qdrant_http = if qcfg.mode.trim() == "local" {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| format!("初始化 Qdrant 客户端失败：{e}"))?
    } else {
        net::build_client_for_module(&netcfg, net::MODULE_QDRANT_REMOTE)?.0
    };
    let ai_http = if need_remote_embed {
        Some(net::build_client_for_module(&netcfg, net::MODULE_AI_EMBED)?.0)
    } else {
        None
    };

    // Query each library collection and merge results by score.
    let per_lib_limit = (limit * 3).clamp(10, 200);
    let mut merged: Vec<(String, String, String, f64)> = Vec::new(); // (lib_id, lib_name, url, score)
    for lib in &libs {
        let collection = vector::collection_name_for_library(&lib.id, &provider);
        // Ensure collection exists (empty collection is fine).
        vector::ensure_collection(&qdrant_http, &ep, &collection)?;
        let hits = vector::vector_search_in_collection(
            &ep,
            &collection,
            &q,
            &provider,
            &aicfg,
            secrets.as_ref(),
            &qdrant_http,
            ai_http.as_ref(),
            per_lib_limit,
            req.favorite_only,
        )?;
        for h in hits {
            merged.push((lib.id.clone(), lib.name.clone(), h.url, h.score));
        }
    }

    // Sort by score desc, then stable-ish tie-breakers.
    merged.sort_by(|a, b| {
        b.3.partial_cmp(&a.3)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.2.cmp(&b.2))
    });

    // Dedupe by (lib_id, url) and keep top N.
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    let mut picked: Vec<(String, String, String, f64)> = Vec::new();
    for it in merged {
        if picked.len() >= limit {
            break;
        }
        let key = (it.0.clone(), it.2.clone());
        if seen.insert(key) {
            picked.push(it);
        }
    }

    // Fetch full rows from SQLite (so UI fields are consistent with本地库).
    let mut by_lib: HashMap<String, Vec<String>> = HashMap::new();
    for (lib_id, _lib_name, url, _score) in &picked {
        by_lib.entry(lib_id.clone()).or_default().push(url.clone());
    }

    let mut row_map: HashMap<(String, String), storage::HitRow> = HashMap::new();
    for lib in &libs {
        let Some(urls) = by_lib.get(&lib.id) else {
            continue;
        };
        let db = open_db_ensured(state, Path::new(&lib.path))?;
        let rows = db.get_by_urls(urls)?;
        for r in rows {
            row_map.insert((lib.id.clone(), r.url.clone()), r);
        }
    }

    let mut out: Vec<SearchHit> = Vec::new();
    for (lib_id, lib_name, url, score) in picked {
        let Some(r) = row_map.get(&(lib_id.clone(), url.clone())) else {
            continue;
        };
        out.push(SearchHit {
            library_id: lib_id,
            library_name: lib_name,
            id: r.id,
            account: r.account.clone(),
            title: r.title.clone(),
            url: r.url.clone(),
            created_text: r.created_text.clone(),
            scraped_at: r.scraped_at.clone(),
            notes: r.notes.clone(),
            tags: r.tags.clone(),
            favorite: r.favorite,
            body_status: r.body_status.clone(),
            body_fetched_at: r.body_fetched_at.clone(),
            body_error: r.body_error.clone(),
            digest_status: r.digest_status.clone(),
            digest_fetched_at: r.digest_fetched_at.clone(),
            digest_error: r.digest_error.clone(),
            digest_text: r.digest_text.clone(),
            digest_one_liner: r.digest_one_liner.clone(),
            digest_keywords: r.digest_keywords.clone(),
            // Reuse `rank` field to carry vector distance. Smaller is better.
            rank: Some(-score),
            explain: None,
        });
    }

    Ok(out)
}

#[tauri::command]
async fn vector_search(
    app: AppHandle,
    _state: tauri::State<'_, AppState>,
    req: vector::VectorSearchRequest,
) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Qdrant/network/embeddings may block; do it off the UI thread.
        let state2: tauri::State<AppState> = app.state();
        vector_search_impl(&app, &state2, req)
    })
    .await
    .map_err(|e| format!("语义搜索任务失败：{e}"))?
}

#[tauri::command]
async fn accounts_list(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: AccountsListRequest,
) -> Result<Vec<AccountStat>, String> {
    let limit = req.limit.clamp(1, 10_000) as usize;

    let libs = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.resolve_libraries_for_search(&req.library_ids)?
    };

    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();

        let mut merged: HashMap<String, u64> = HashMap::new();
        for lib in libs {
            let db = open_db_ensured(&state2, Path::new(&lib.path))?;
            let rows = db.list_accounts(limit)?;
            for (account, n) in rows {
                let k = account.trim().to_string();
                if k.is_empty() {
                    continue;
                }
                *merged.entry(k).or_insert(0) += n;
            }
        }

        let mut out: Vec<AccountStat> = merged
            .into_iter()
            .map(|(account, count)| AccountStat { account, count })
            .collect();
        out.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| a.account.cmp(&b.account))
        });
        out.truncate(limit);

        Ok::<_, String>(out)
    })
    .await
    .map_err(|e| format!("账号统计任务失败：{e}"))?
}

#[tauri::command]
fn link_update(
    app: AppHandle,
    state: tauri::State<AppState>,
    req: UpdateLinkRequest,
) -> Result<(), String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let lib = guard
        .find_library(&req.library_id)
        .ok_or_else(|| "找不到库".to_string())?;
    let db_path = PathBuf::from(lib.path.clone());
    drop(guard);

    let mut db = storage::Db::open(&db_path)?;
    db.ensure_schema()?;
    db.update_link(
        req.id,
        req.notes.as_deref(),
        req.tags.as_deref(),
        req.favorite,
    )?;

    let _ = app;
    Ok(())
}

#[tauri::command]
async fn link_get_body(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_id: String,
    id: i64,
) -> Result<LinkBodyResponse, String> {
    let lib_path = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let lib = guard
            .find_library(&library_id)
            .ok_or_else(|| "找不到库".to_string())?;
        lib.path.clone()
    };

    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();
        let db = open_db_ensured(&state2, Path::new(&lib_path))?;
        let row = db
            .get_body_row_by_id(id)?
            .ok_or_else(|| "记录不存在".to_string())?;
        Ok::<_, String>(LinkBodyResponse {
            url: row.url,
            title: row.title,
            body_status: row.body_status,
            body_fetched_at: row.body_fetched_at,
            body_error: row.body_error,
            body_text: row.body_text,
            body_json: row.body_json,
            digest_text: row.digest_text,
            digest_one_liner: row.digest_one_liner,
            digest_keywords: row.digest_keywords,
        })
    })
    .await
    .map_err(|e| format!("读取正文任务失败：{e}"))?
}

#[tauri::command]
async fn system_detect_browsers() -> Result<Vec<system::DetectedBrowser>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok::<_, String>(system::detect_browsers()))
        .await
        .map_err(|e| format!("检测浏览器任务失败：{e}"))?
}

#[tauri::command]
fn system_open_url(req: system::OpenUrlRequest) -> Result<(), String> {
    system::open_url(req)
}

#[tauri::command]
fn system_open_urls(req: system::OpenUrlsRequest) -> Result<(), String> {
    system::open_urls(req)
}

#[tauri::command]
fn ai_status(app: AppHandle, state: tauri::State<AppState>) -> Result<ai::AiStatus, String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    ai::status(&app, &guard)
}

#[tauri::command]
fn ai_summarize_providers(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<Vec<ai::SummarizeProviderInfo>, String> {
    let mut list = ai::list_summarize_providers(&app)?;
    let cfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.ai_settings().clone()
    };

    // Apply model overrides (per providerId).
    if !cfg.summarize_model_overrides.is_empty() {
        let mut map: HashMap<String, String> = HashMap::new();
        for it in &cfg.summarize_model_overrides {
            let pid = it.provider_id.trim();
            let m = it.model.trim();
            if pid.is_empty() || m.is_empty() {
                continue;
            }
            map.insert(pid.to_string(), m.to_string());
        }
        if !map.is_empty() {
            for p in &mut list {
                if let Some(m) = map.get(p.id.trim()) {
                    p.model = m.clone();
                }
            }
        }
    }
    Ok(list)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AiSecretsRaw {
    path: String,
    content: String,
}

fn find_repo_root_from_exe_for_secrets() -> Option<std::path::PathBuf> {
    // Mirror the logic in ai.rs so the UI can manage secrets without relying on implicit parsing.
    let exe = std::env::current_exe().ok()?;
    let mut cur = exe.parent()?.to_path_buf();
    for _ in 0..12 {
        if cur.join("tauri.conf.json").is_file() {
            // cur = apps/desktop/src-tauri
            let desktop = cur.parent()?.to_path_buf(); // apps/desktop
            let apps = desktop.parent()?.to_path_buf(); // apps
            let root = apps.parent()?.to_path_buf(); // repo root
            return Some(root);
        }
        let parent = cur.parent()?.to_path_buf();
        if parent == cur {
            break;
        }
        cur = parent;
    }
    None
}

#[tauri::command]
fn ai_secrets_read(app: AppHandle) -> Result<AiSecretsRaw, String> {
    let mut tried: Vec<String> = Vec::new();
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();

    if let Some(root) = find_repo_root_from_exe_for_secrets() {
        candidates.push(root.join("secrets").join("ai.secrets.local.json"));
        candidates.push(root.join("secrets").join("ai.secrets.example.json"));
    }
    if let Ok(cfg) = app.path().app_config_dir() {
        candidates.push(cfg.join("ai.secrets.local.json"));
    }

    for p in candidates {
        tried.push(p.to_string_lossy().to_string());
        if !p.is_file() {
            continue;
        }
        let content = std::fs::read_to_string(&p).map_err(|e| format!("读取 secrets 失败：{e}"))?;
        return Ok(AiSecretsRaw {
            path: p.to_string_lossy().to_string(),
            content,
        });
    }

    // Fallback: minimal template
    Ok(AiSecretsRaw {
        path: "(new)".to_string(),
        content: r#"{
  "bigmodel": { "apiKeys": ["YOUR_BIGMODEL_API_KEY"], "baseUrl": "https://open.bigmodel.cn/api/paas/v4", "chatModel": "glm-4.7-flash" },
  "gemini": { "apiKeys": ["YOUR_GEMINI_API_KEY"], "baseUrl": "https://generativelanguage.googleapis.com/v1beta", "chatModel": "gemini-2.0-flash" },
  "cloudflareWorkersAi": { "apiTokens": ["YOUR_CF_TOKEN"], "accountId": "YOUR_CF_ACCOUNT_ID", "baseUrl": "https://api.cloudflare.com/client/v4", "chatModel": "@cf/meta/llama-3.1-8b-instruct" },
  "tencentHunyuan": { "secretId": "YOUR_SECRET_ID", "secretKey": "YOUR_SECRET_KEY", "baseUrl": "https://hunyuan.tencentcloudapi.com", "chatModel": "hunyuan-standard" },
  "openaiCompat": []
}
"#
        .to_string(),
    })
}

#[tauri::command]
fn ai_secrets_write(app: AppHandle, content: String) -> Result<String, String> {
    // Validate JSON first to avoid corrupting the secrets file.
    serde_json::from_str::<serde_json::Value>(&content)
        .map_err(|e| format!("secrets 不是合法 JSON：{e}"))?;

    let target = if let Some(root) = find_repo_root_from_exe_for_secrets() {
        let p = root.join("secrets").join("ai.secrets.local.json");
        if p.parent().map(|d| d.is_dir()).unwrap_or(false) {
            p
        } else {
            // fallback to app config dir if repo layout is unexpected
            app.path()
                .app_config_dir()
                .map_err(|e| format!("定位 app_config_dir 失败：{e}"))?
                .join("ai.secrets.local.json")
        }
    } else {
        app.path()
            .app_config_dir()
            .map_err(|e| format!("定位 app_config_dir 失败：{e}"))?
            .join("ai.secrets.local.json")
    };

    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    std::fs::write(&target, content).map_err(|e| format!("写入 secrets 失败：{e}"))?;
    Ok(target.to_string_lossy().to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SynonymsReadRequest {
    /// "global" | "library"
    scope: String,
    /// Required when scope="library"
    library_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SynonymsWriteRequest {
    /// "global" | "library"
    scope: String,
    /// Required when scope="library"
    library_id: Option<String>,
    content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SynonymsReadResult {
    path: String,
    content: String,
}

fn parse_syn_scope(scope: &str, lib_id: &Option<String>) -> Result<Option<String>, String> {
    let s = scope.trim().to_lowercase();
    match s.as_str() {
        "global" => Ok(None),
        "library" => {
            let id = lib_id
                .as_ref()
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .ok_or_else(|| "scope=library 时必须提供 libraryId".to_string())?;
            Ok(Some(id))
        }
        _ => Err("scope 必须是 global 或 library".to_string()),
    }
}

#[tauri::command]
fn synonyms_read(app: AppHandle, req: SynonymsReadRequest) -> Result<SynonymsReadResult, String> {
    let lib_id = parse_syn_scope(&req.scope, &req.library_id)?;
    let id_ref = lib_id.as_deref();
    let p = synonyms_cfg::synonyms_path(&app, id_ref)?;
    let f = synonyms_cfg::load_synonyms(&app, id_ref)?;
    let content =
        serde_json::to_string_pretty(&f).map_err(|e| format!("序列化同义词文件失败：{e}"))?;
    Ok(SynonymsReadResult {
        path: p.to_string_lossy().to_string(),
        content,
    })
}

#[tauri::command]
fn synonyms_write(app: AppHandle, req: SynonymsWriteRequest) -> Result<SynonymsReadResult, String> {
    let lib_id = parse_syn_scope(&req.scope, &req.library_id)?;
    let id_ref = lib_id.as_deref();
    let p = synonyms_cfg::save_synonyms(&app, id_ref, &req.content)?;
    // Read back normalized content.
    let f = synonyms_cfg::load_synonyms(&app, id_ref)?;
    let content =
        serde_json::to_string_pretty(&f).map_err(|e| format!("序列化同义词文件失败：{e}"))?;
    Ok(SynonymsReadResult {
        path: p.to_string_lossy().to_string(),
        content,
    })
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AiSummarizeProviderSmokeItem {
    id: String,
    name: String,
    kind: String,
    base_url: String,
    model: String,
    ok: bool,
    elapsed_ms: u64,
    err_class: String,
    err: String,
    floor_min_interval_ms: u32,
    tuned_min_interval_ms: u32,
    suggest_min_interval_ms: u32,
}

fn classify_provider_err(e: &str) -> String {
    let t = e.trim().to_lowercase();
    if t.is_empty() {
        return "other".to_string();
    }
    // "exceeded your current quota ... billing details" 可能是配额/限流（可等待恢复），不一定是欠费/未开通计费。
    // 所以这里仅对更“硬”的信号归类为 quota_exhausted。
    if t.contains("insufficient_quota")
        || t.contains("insufficient quota")
        || t.contains("余额不足")
        || t.contains("配额不足")
        || t.contains("配额耗尽")
        || t.contains("额度不足")
        || t.contains("账号欠费")
        || t.contains("欠费")
    {
        return "quota_exhausted".to_string();
    }
    if t.contains("http 429") || t.contains("限流") || t.contains("rate limit") {
        return "rate_limit(429)".to_string();
    }
    if t.contains("超时") || t.contains("timeout") {
        return "timeout".to_string();
    }
    if t.contains("连接失败") || t.contains("error sending request") || t.contains("connect") {
        return "connect".to_string();
    }
    if t.contains("http 401")
        || t.contains("http 403")
        || t.contains("unauthorized")
        || t.contains("forbidden")
    {
        return "auth".to_string();
    }
    if t.contains("servicenotactivated") || t.contains("服务未开通") {
        return "service_not_activated".to_string();
    }
    if t.contains("modelnotopen") || t.contains("not open") {
        return "model_not_open".to_string();
    }
    if t.contains("http 404") || t.contains("not found") {
        return "not_found(404)".to_string();
    }
    if t.contains("http 500")
        || t.contains("http 502")
        || t.contains("http 503")
        || t.contains("http 504")
    {
        return "http_5xx".to_string();
    }
    "other".to_string()
}

fn truncate_err(s: &str, max: usize) -> String {
    let t = s.trim();
    if t.is_empty() {
        return "".to_string();
    }
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut out: String = t.chars().take(max).collect();
    out.push('…');
    out
}

fn digest_monitor_snapshot_from_runtime(rt: &DigestMonitorRuntime) -> DigestMonitorSnapshot {
    let mut providers: Vec<DigestProviderMonitor> = rt.providers.values().cloned().collect();
    providers.sort_by(|a, b| {
        a.provider_name
            .cmp(&b.provider_name)
            .then(a.provider_id.cmp(&b.provider_id))
    });
    let events: Vec<DigestMonitorEvent> = rt.events.iter().cloned().collect();
    DigestMonitorSnapshot { providers, events }
}

fn digest_monitor_bump_err(p: &mut DigestProviderMonitor, err_class: &str) {
    let cls = err_class.trim();
    if cls.is_empty() || cls == "ok" {
        return;
    }
    if cls.starts_with("rate_limit") {
        p.rate_limited += 1;
        return;
    }
    if cls == "timeout" {
        p.timeout += 1;
        return;
    }
    if cls == "connect" {
        p.connect += 1;
        return;
    }
    p.other += 1;
}

fn digest_monitor_record(
    app: &AppHandle,
    provider: &ai::SummarizeProviderSecret,
    kind: &str,
    title: &str,
    attempt_no: i64,
    elapsed_ms: u64,
    err_class: &str,
    err: &str,
    min_interval_ms: u32,
) {
    let state: tauri::State<AppState> = app.state();
    let mut rt = match state.digest_monitor.lock() {
        Ok(g) => g,
        Err(_) => return,
    };

    let pid = provider.id.trim().to_string();
    let name = provider.name.trim().to_string();
    let model = provider.model.trim().to_string();
    let title2 = title.trim().to_string();

    let p = rt
        .providers
        .entry(pid.clone())
        .or_insert_with(|| DigestProviderMonitor {
            provider_id: pid.clone(),
            provider_name: name.clone(),
            model: model.clone(),
            ..Default::default()
        });
    // Keep metadata fresh (model overrides can change during the app lifecycle).
    p.provider_name = name.clone();
    p.model = model.clone();

    p.min_interval_ms = min_interval_ms;
    if !title2.is_empty() {
        p.last_title = title2.clone();
    }
    if elapsed_ms > 0 {
        p.last_elapsed_ms = elapsed_ms;
    }
    if !err_class.trim().is_empty() {
        p.last_err_class = err_class.trim().to_string();
    }
    if !err.trim().is_empty() {
        p.last_err = truncate_err(err, 200);
    }

    match kind {
        "ok" => p.ok += 1,
        "retry" => {
            p.retried += 1;
            digest_monitor_bump_err(p, err_class);
        }
        "fail" => {
            p.failed += 1;
            digest_monitor_bump_err(p, err_class);
        }
        "skip" => {
            digest_monitor_bump_err(p, err_class);
        }
        _ => {}
    }

    rt.events.push_back(DigestMonitorEvent {
        at: now_iso_utc(),
        kind: kind.to_string(),
        provider_id: pid,
        provider_name: name,
        title: title2,
        attempt_no,
        elapsed_ms,
        err_class: err_class.trim().to_string(),
        err: truncate_err(err, 220),
    });
    while rt.events.len() > 200 {
        rt.events.pop_front();
    }

    let snap = digest_monitor_snapshot_from_runtime(&rt);
    drop(rt);
    let _ = app.emit("zys:digest-monitor", snap);
}

#[tauri::command]
fn digest_monitor_status(
    _app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<DigestMonitorSnapshot, String> {
    let rt = state
        .digest_monitor
        .lock()
        .map_err(|_| "digest_monitor lock poisoned".to_string())?;
    Ok(digest_monitor_snapshot_from_runtime(&rt))
}

#[tauri::command]
async fn digest_filter_jobs(
    _app: AppHandle,
    state: tauri::State<'_, AppState>,
    jobs: Vec<digest::DigestJob>,
) -> Result<Vec<digest::DigestJob>, String> {
    if jobs.is_empty() {
        return Ok(Vec::new());
    }

    // Snapshot library paths first (avoid holding store lock during SQLite I/O).
    let lib_paths: HashMap<String, String> = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut m: HashMap<String, String> = HashMap::new();
        for j in &jobs {
            if m.contains_key(&j.library_id) {
                continue;
            }
            if let Some(lib) = guard.find_library(&j.library_id) {
                m.insert(j.library_id.clone(), lib.path.clone());
            }
        }
        m
    };

    tauri::async_runtime::spawn_blocking(move || {
        let mut seen: HashSet<(String, i64)> = HashSet::new();
        let mut db_map: HashMap<String, storage::Db> = HashMap::new();
        let mut out: Vec<digest::DigestJob> = Vec::new();

        for j in jobs {
            let key = (j.library_id.clone(), j.row_id);
            if !seen.insert(key) {
                continue;
            }
            let Some(path) = lib_paths.get(&j.library_id) else {
                continue;
            };

            let db = match db_map.get_mut(&j.library_id) {
                Some(d) => d,
                None => {
                    let d = storage::Db::open(Path::new(path))?;
                    d.ensure_schema()?;
                    db_map.insert(j.library_id.clone(), d);
                    db_map.get_mut(&j.library_id).unwrap()
                }
            };

            let Some((body_fetched_at, body_status, digest_fetched_at, digest_status)) =
                db.get_digest_flags_by_id(j.row_id)?
            else {
                continue;
            };

            let body_ok = body_status.trim() == "ok" && !body_fetched_at.trim().is_empty();
            if !body_ok {
                continue;
            }

            let digest_ok = digest_status.trim() == "ok" && !digest_fetched_at.trim().is_empty();
            if !j.force && digest_ok {
                continue;
            }

            out.push(j);
        }

        Ok::<_, String>(out)
    })
    .await
    .map_err(|e| format!("过滤任务失败：{e}"))?
}

#[tauri::command]
async fn ai_summarize_providers_smoke(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<AiSummarizeProviderSmokeItem>, String> {
    // Run the probe off the UI thread to avoid macOS beachball.
    let (netcfg, ai_cfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        (
            guard.network_settings().clone(),
            guard.ai_settings().clone(),
        )
    };

    tauri::async_runtime::spawn_blocking(move || {
        // Build a "probe" client with shorter timeouts (still respecting proxy mode).
        let mut prof = net::resolve_profile_for_module(&netcfg, net::MODULE_AI_SUMMARIZE).clone();
        prof.connect_timeout_ms = prof.connect_timeout_ms.min(6000).max(1500);
        prof.timeout_ms = prof.timeout_ms.min(15000).max(3000);
        let client = net::build_client_for_profile(&prof)?;

        let floor_ms: u32 = prof.min_interval_ms.max(1200);

        let auto_tune_enabled = ai_cfg.summarize_auto_tune_enabled;
        let auto_tune_allow: HashSet<String> = ai_cfg
            .summarize_auto_tune_provider_ids
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let mut tuned: HashMap<String, u32> = HashMap::new();
        if auto_tune_enabled {
            for it in &ai_cfg.summarize_tuning {
                let id = it.provider_id.trim();
                if id.is_empty() {
                    continue;
                }
                if !auto_tune_allow.is_empty() && !auto_tune_allow.contains(id) {
                    continue;
                }
                tuned.insert(id.to_string(), it.min_interval_ms.max(1));
            }
        }

        // Resolve providers (from secrets); then apply model overrides from app settings.
        let mut providers = ai::resolve_summarize_providers(&app, &Vec::new())?;
        if providers.is_empty() {
            return Err("未检测到可用摘要 API。请检查 secrets/ai.secrets.local.json".to_string());
        }

        let model_overrides: HashMap<String, String> = ai_cfg
            .summarize_model_overrides
            .iter()
            .filter_map(|it| {
                let pid = it.provider_id.trim();
                let m = it.model.trim();
                if pid.is_empty() || m.is_empty() {
                    None
                } else {
                    Some((pid.to_string(), m.to_string()))
                }
            })
            .collect();
        if !model_overrides.is_empty() {
            for p in providers.iter_mut() {
                if let Some(m) = model_overrides.get(p.id.trim()) {
                    p.model = m.clone();
                }
            }
        }

        let system = "你是一个中文助手。请只回复一个词：OK";
        let user = "ping";

        let mut out: Vec<AiSummarizeProviderSmokeItem> = Vec::new();
        for p in providers {
            let mut throttle = digest::ApiThrottle::new(0);
            let t0 = std::time::Instant::now();
            let res = digest::provider_chat_with_purpose(
                &client,
                &p,
                system,
                user,
                &mut throttle,
                0,
                "探测",
            );
            let elapsed_ms = t0.elapsed().as_millis() as u64;
            let allow_tune = auto_tune_enabled
                && (auto_tune_allow.is_empty() || auto_tune_allow.contains(p.id.trim()));
            match res {
                Ok(_) => {
                    let tuned_ms = if allow_tune {
                        tuned.get(p.id.trim()).copied().unwrap_or(0)
                    } else {
                        0
                    };
                    let suggest_ms = tuned_ms.max(floor_ms).max(1);
                    out.push(AiSummarizeProviderSmokeItem {
                        id: p.id.clone(),
                        name: p.name.clone(),
                        kind: p.kind.clone(),
                        base_url: p.base_url.clone(),
                        model: p.model.clone(),
                        ok: true,
                        elapsed_ms,
                        err_class: "ok".to_string(),
                        err: "".to_string(),
                        floor_min_interval_ms: floor_ms,
                        tuned_min_interval_ms: tuned_ms,
                        suggest_min_interval_ms: suggest_ms,
                    })
                }
                Err(e) => {
                    let err_class = classify_provider_err(&e);
                    let tuned_ms = if allow_tune {
                        tuned.get(p.id.trim()).copied().unwrap_or(0)
                    } else {
                        0
                    };
                    let mut suggest_ms = tuned_ms.max(floor_ms).max(1);
                    if err_class.starts_with("rate_limit") {
                        suggest_ms = suggest_ms.max(2500);
                    }
                    out.push(AiSummarizeProviderSmokeItem {
                        id: p.id.clone(),
                        name: p.name.clone(),
                        kind: p.kind.clone(),
                        base_url: p.base_url.clone(),
                        model: p.model.clone(),
                        ok: false,
                        elapsed_ms,
                        err_class,
                        err: truncate_err(&e, 220),
                        floor_min_interval_ms: floor_ms,
                        tuned_min_interval_ms: tuned_ms,
                        suggest_min_interval_ms: suggest_ms,
                    })
                }
            }
        }
        Ok::<_, String>(out)
    })
    .await
    .map_err(|e| format!("测试任务失败：{e}"))?
}

fn summarize_autotune_should_stop(state: &tauri::State<AppState>) -> bool {
    match state.summarize_autotune.lock() {
        Ok(rt) => rt.stop,
        Err(_) => true,
    }
}

fn summarize_autotune_update_and_emit(
    app: &AppHandle,
    state: &tauri::State<AppState>,
    f: impl FnOnce(&mut SummarizeAutotuneStatus),
) {
    if let Ok(mut rt) = state.summarize_autotune.lock() {
        f(&mut rt.status);
        let _ = app.emit("zys:summarize-autotune-status", rt.status.clone());
    }
}

#[tauri::command]
fn ai_summarize_autotune_status(
    _app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<SummarizeAutotuneStatus, String> {
    let rt = state
        .summarize_autotune
        .lock()
        .map_err(|_| "summarize_autotune lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

#[tauri::command]
fn ai_summarize_autotune_stop(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<SummarizeAutotuneStatus, String> {
    let mut rt = state
        .summarize_autotune
        .lock()
        .map_err(|_| "summarize_autotune lock poisoned".to_string())?;
    rt.stop = true;
    if rt.status.running {
        rt.status.message = "正在停止…".to_string();
        let _ = app.emit("zys:summarize-autotune-status", rt.status.clone());
    }
    Ok(rt.status.clone())
}

fn run_summarize_autotune_worker(
    app: AppHandle,
    client: reqwest::blocking::Client,
    prof: store::NetProfile,
    providers: Vec<ai::SummarizeProviderSecret>,
) {
    let state: tauri::State<AppState> = app.state();

    let floor_ms: u32 = prof.min_interval_ms.max(1200);

    // Load existing tuning as a "safe start" to reduce unnecessary 429 during probing.
    let tuned_start: HashMap<String, u32> = (|| {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let cfg = guard.ai_settings().clone();
        let mut m: HashMap<String, u32> = HashMap::new();
        for it in &cfg.summarize_tuning {
            let pid = it.provider_id.trim();
            if pid.is_empty() {
                continue;
            }
            m.insert(pid.to_string(), it.min_interval_ms.max(1));
        }
        Ok::<_, String>(m)
    })()
    .unwrap_or_default();

    // Candidate list (ms): stable-first, not aiming for the absolute minimum.
    let base_candidates: Vec<u32> = vec![
        1200, 1500, 2000, 2500, 3000, 3500, 4000, 5000, 6500, 8000, 10_000, 15_000,
    ];

    for p in providers {
        if summarize_autotune_should_stop(&state) {
            break;
        }

        let pid = p.id.trim().to_string();
        summarize_autotune_update_and_emit(&app, &state, |st| {
            st.current_provider = p.name.clone();
            st.message = format!("探测：{}…", p.name);
        });

        let start_base = tuned_start
            .get(pid.trim())
            .copied()
            .unwrap_or(0)
            .max(floor_ms);
        let mut candidates: Vec<u32> = base_candidates
            .iter()
            .copied()
            .filter(|x| *x >= start_base)
            .collect();
        if candidates.first().copied().unwrap_or(0) != start_base {
            candidates.insert(0, start_base);
        }
        candidates.sort();
        candidates.dedup();

        let system = "你是一个中文助手。请只回复一个词：OK";
        let user = "ping";

        // V1（快速版）：每个候选点只做 1 次 ping（节省配额、避免卡在某个 Provider 的长等待）。
        // 真正跑摘要任务时仍会有运行时 backoff + 记忆更新，进一步收敛。
        let mut best: u32 = 0;
        let mut last_elapsed_ms: u64 = 0;
        let mut last_err_class: String = "".to_string();
        let mut last_err: String = "".to_string();

        for (idx, cand) in candidates.iter().copied().enumerate() {
            if summarize_autotune_should_stop(&state) {
                break;
            }

            summarize_autotune_update_and_emit(&app, &state, |st| {
                st.message = format!(
                    "探测：{}（{}/{}, minIntervalMs={}）",
                    p.name,
                    idx + 1,
                    candidates.len(),
                    cand
                );
            });

            let mut throttle = digest::ApiThrottle::new(cand.max(1));
            let t0 = std::time::Instant::now();
            let res = digest::provider_chat_with_purpose(
                &client,
                &p,
                system,
                user,
                &mut throttle,
                0,
                "自适应探测",
            );
            last_elapsed_ms = t0.elapsed().as_millis() as u64;
            match res {
                Ok(_) => {
                    best = cand;
                    last_err_class = "ok".to_string();
                    last_err.clear();
                    summarize_autotune_update_and_emit(&app, &state, |st| {
                        if let Some(it) = st
                            .items
                            .iter_mut()
                            .find(|x| x.provider_id.trim() == pid.trim())
                        {
                            it.last_elapsed_ms = last_elapsed_ms;
                            it.last_err_class = "ok".to_string();
                            it.last_err.clear();
                        }
                    });
                    break;
                }
                Err(e) => {
                    last_err_class = classify_provider_err(&e);
                    last_err = truncate_err(&e, 260);
                    summarize_autotune_update_and_emit(&app, &state, |st| {
                        if let Some(it) = st
                            .items
                            .iter_mut()
                            .find(|x| x.provider_id.trim() == pid.trim())
                        {
                            it.last_elapsed_ms = last_elapsed_ms;
                            it.last_err_class = last_err_class.clone();
                            it.last_err = last_err.clone();
                        }
                    });

                    // 429/1302：直接给一个更保守的建议值，避免自适应卡在这里。
                    if last_err_class.starts_with("rate_limit") {
                        let hit_1302 = e.contains("\"code\":\"1302\"")
                            || e.contains("\"code\":1302")
                            || e.contains("1302");
                        best = (cand.max(floor_ms)).max(if hit_1302 { 8000 } else { 4000 });
                    } else if last_err_class == "timeout" {
                        best = (cand.max(floor_ms)).max(5000);
                    } else {
                        // 其它错误（auth/404/服务未开通等）调大间隔也没用；保留 floor 即可。
                        best = cand.max(floor_ms);
                    }
                    break;
                }
            }
        }

        if best == 0 {
            best = start_base.max(floor_ms).max(2500);
        }

        // Persist tuning.
        let now = now_iso_utc();
        if let Ok(mut guard) = state.store.lock() {
            let mut cfg = guard.ai_settings().clone();
            if let Some(it) = cfg
                .summarize_tuning
                .iter_mut()
                .find(|x| x.provider_id.trim() == pid.trim())
            {
                it.min_interval_ms = best.max(1);
                it.updated_at = now.clone();
            } else {
                cfg.summarize_tuning.push(store::AiSummarizeTuning {
                    provider_id: pid.clone(),
                    min_interval_ms: best.max(1),
                    updated_at: now.clone(),
                });
            }
            guard.set_ai_settings(cfg);
            let _ = save_store(&app, &guard);
        }

        summarize_autotune_update_and_emit(&app, &state, |st| {
            st.done = st.done.saturating_add(1);
            if let Some(it) = st
                .items
                .iter_mut()
                .find(|x| x.provider_id.trim() == pid.trim())
            {
                it.best_min_interval_ms = best;
                it.last_elapsed_ms = last_elapsed_ms;
                it.last_err_class = last_err_class.clone();
                it.last_err = last_err.clone();
                it.done = true;
            }
            st.message = format!("已更新：{}（minIntervalMs={}）", p.name, best);
        });
    }

    // Mark finished.
    if let Ok(mut rt) = state.summarize_autotune.lock() {
        let stopped = rt.stop;
        rt.status.running = false;
        rt.status.finished_at = now_iso_utc();
        rt.status.current_provider.clear();
        if stopped {
            rt.status.message = "已停止".to_string();
        } else {
            rt.status.message = format!(
                "完成：已更新 {}/{} 个 Provider",
                rt.status.done, rt.status.queued
            );
        }
        let _ = app.emit("zys:summarize-autotune-status", rt.status.clone());
    };
}

#[tauri::command]
async fn ai_summarize_autotune_start(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<SummarizeAutotuneStatus, String> {
    // Avoid concurrent digest/autotune runs; both will compete for the same (often limited) quotas.
    {
        let rt = state
            .digest
            .lock()
            .map_err(|_| "digest lock poisoned".to_string())?;
        if rt.status.running {
            return Err("摘要任务运行中，请先停止摘要再启动自适应探测".to_string());
        }
    }

    let (netcfg, ai_cfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        (
            guard.network_settings().clone(),
            guard.ai_settings().clone(),
        )
    };

    if !ai_cfg.summarize_auto_tune_enabled {
        return Err("请先在【批量设置】开启“自适应限流（记忆）”，再启动自适应探测".to_string());
    }

    // Decide which providers to tune: allowlist empty => all.
    let allow: HashSet<String> = ai_cfg
        .summarize_auto_tune_provider_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    // IMPORTANT: do not create/drop reqwest::blocking::Client in async context.
    // We'll create the client inside spawn_blocking to avoid tokio "drop runtime in async" panics.
    let prof = net::resolve_profile_for_module(&netcfg, net::MODULE_AI_SUMMARIZE).clone();

    // Resolve providers (from secrets); then apply model overrides.
    let mut providers = ai::resolve_summarize_providers(&app, &Vec::new())?;
    if providers.is_empty() {
        return Err("未检测到可用摘要 API。请检查 secrets/ai.secrets.local.json".to_string());
    }
    let model_overrides: HashMap<String, String> = ai_cfg
        .summarize_model_overrides
        .iter()
        .filter_map(|it| {
            let pid = it.provider_id.trim();
            let m = it.model.trim();
            if pid.is_empty() || m.is_empty() {
                None
            } else {
                Some((pid.to_string(), m.to_string()))
            }
        })
        .collect();
    if !model_overrides.is_empty() {
        for p in providers.iter_mut() {
            if let Some(m) = model_overrides.get(p.id.trim()) {
                p.model = m.clone();
            }
        }
    }

    if !allow.is_empty() {
        providers.retain(|p| allow.contains(p.id.trim()));
    }
    if providers.is_empty() {
        return Err("没有可探测的 Provider（allowlist 过滤后为空）".to_string());
    }

    // Ensure only one autotune worker at a time.
    {
        let mut rt = state
            .summarize_autotune
            .lock()
            .map_err(|_| "summarize_autotune lock poisoned".to_string())?;
        if rt.status.running {
            return Err("自适应探测正在进行中，请先停止或等待完成".to_string());
        }
        rt.stop = false;
        rt.status = SummarizeAutotuneStatus {
            running: true,
            queued: providers.len() as u32,
            done: 0,
            current_provider: "".to_string(),
            message: format!("开始自适应探测…（网络：{}）", prof.name),
            started_at: now_iso_utc(),
            finished_at: "".to_string(),
            items: providers
                .iter()
                .map(|p| SummarizeAutotuneItem {
                    provider_id: p.id.clone(),
                    provider_name: p.name.clone(),
                    model: p.model.clone(),
                    floor_min_interval_ms: prof.min_interval_ms.max(1200),
                    best_min_interval_ms: 0,
                    last_elapsed_ms: 0,
                    last_err_class: "".to_string(),
                    last_err: "".to_string(),
                    done: false,
                })
                .collect(),
        };
        let _ = app.emit("zys:summarize-autotune-status", rt.status.clone());
    }

    let app2 = app.clone();
    let prof2 = prof.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let client = match net::build_client_for_profile(&prof2) {
            Ok(c) => c,
            Err(e) => {
                let state2: tauri::State<AppState> = app2.state();
                if let Ok(mut rt) = state2.summarize_autotune.lock() {
                    rt.status.running = false;
                    rt.status.finished_at = now_iso_utc();
                    rt.status.current_provider.clear();
                    rt.status.message = format!("初始化网络失败：{e}");
                    let _ = app2.emit("zys:summarize-autotune-status", rt.status.clone());
                }
                return;
            }
        };
        run_summarize_autotune_worker(app2, client, prof2, providers);
    });

    let rt = state
        .summarize_autotune
        .lock()
        .map_err(|_| "summarize_autotune lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

#[tauri::command]
fn ai_set_summarize_model_override(
    app: AppHandle,
    state: tauri::State<AppState>,
    provider_id: String,
    model: String,
) -> Result<(), String> {
    let pid = provider_id.trim().to_string();
    if pid.is_empty() {
        return Err("providerId 不能为空".to_string());
    }
    let m = model.trim().to_string();

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let mut cfg = guard.ai_settings().clone();

    cfg.summarize_model_overrides
        .retain(|x| x.provider_id.trim() != pid);
    if !m.is_empty() {
        cfg.summarize_model_overrides
            .push(store::AiProviderModelOverride {
                provider_id: pid,
                model: m,
                updated_at: now_iso_utc(),
            });
    }

    guard.set_ai_settings(cfg);
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
async fn ai_summarize_provider_models(
    app: AppHandle,
    _state: tauri::State<'_, AppState>,
    provider_id: String,
) -> Result<Vec<String>, String> {
    fn trim_url(u: &str) -> String {
        u.trim().trim_end_matches('/').to_string()
    }

    fn parse_openai_models(v: serde_json::Value) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Some(arr) = v.get("data").and_then(|x| x.as_array()) {
            for it in arr {
                if let Some(id) = it.get("id").and_then(|x| x.as_str()) {
                    let t = id.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
            }
        } else if let Some(arr) = v.get("models").and_then(|x| x.as_array()) {
            for it in arr {
                if let Some(id) = it.get("id").and_then(|x| x.as_str()) {
                    let t = id.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        out
    }

    fn is_probably_chat_model(id: &str) -> bool {
        let s = id.trim().to_lowercase();
        if s.is_empty() {
            return false;
        }
        // Filter out non-chat endpoints that frequently appear in /models lists.
        // (We can still accept manual input if a provider uses unusual naming.)
        let banned = [
            "embedding",
            "rerank",
            "tts",
            "whisper",
            "audio",
            "asr",
            "transcrib",
            "speech",
            "moderation",
            "image",
            "vision-embedding",
        ];
        if banned.iter().any(|k| s.contains(k)) {
            return false;
        }
        true
    }

    fn fetch_openai_models(
        client: &reqwest::blocking::Client,
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<String>, String> {
        let base = trim_url(base_url);
        let mut last_err: Option<String> = None;
        for path in ["/models", "/v1/models"] {
            let url = format!("{base}{path}");
            let resp = client
                .get(&url)
                .header("Authorization", format!("Bearer {}", api_key.trim()))
                .send()
                .map_err(|e| format!("请求失败：{e}"))?;
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                last_err = Some(format!(
                    "HTTP {}: {}",
                    status.as_u16(),
                    text.chars().take(160).collect::<String>()
                ));
                continue;
            }
            let v: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| format!("解析 models 失败：{e}"))?;
            let mut models = parse_openai_models(v);
            models.retain(|m| is_probably_chat_model(m));
            if !models.is_empty() {
                return Ok(models);
            }
            last_err = Some("响应不含 data/models 列表".to_string());
        }
        Err(last_err.unwrap_or_else(|| "models 拉取失败".to_string()))
    }

    fn fetch_gemini_models(
        client: &reqwest::blocking::Client,
        base_url: &str,
        api_key: &str,
    ) -> Result<Vec<String>, String> {
        let base = trim_url(base_url);
        let url = format!("{base}/models");
        let resp = client
            .get(&url)
            .header("x-goog-api-key", api_key.trim())
            .send()
            .map_err(|e| format!("请求失败：{e}"))?;
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(format!(
                "HTTP {}: {}",
                status.as_u16(),
                text.chars().take(180).collect::<String>()
            ));
        }
        let v: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("解析 models 失败：{e}"))?;
        let mut out: Vec<String> = Vec::new();
        if let Some(arr) = v.get("models").and_then(|x| x.as_array()) {
            for it in arr {
                // Only include models that can generate text.
                let methods_ok = it
                    .get("supportedGenerationMethods")
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().any(|m| m.as_str() == Some("generateContent")))
                    .unwrap_or(true); // fallback: older responses may omit this
                if !methods_ok {
                    continue;
                }
                if let Some(name) = it.get("name").and_then(|x| x.as_str()) {
                    let t = name.trim();
                    if t.is_empty() {
                        continue;
                    }
                    let t2 = t.strip_prefix("models/").unwrap_or(t);
                    if is_probably_chat_model(t2) {
                        out.push(t2.to_string());
                    }
                }
            }
        }
        out.sort();
        out.dedup();
        Ok(out)
    }

    let pid = provider_id.trim().to_string();
    if pid.is_empty() {
        return Err("providerId 不能为空".to_string());
    }

    // Run blocking network requests off UI thread (prevents macOS beachball).
    let pid2 = pid.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app2.state();
        // Resolve provider secret (so we can reuse its baseUrl/key/kind).
        let mut picked = Vec::new();
        picked.push(pid2.clone());
        let mut providers = ai::resolve_summarize_providers(&app2, &picked)?;
        if providers.is_empty() {
            return Err(format!("未找到 Provider：{pid2}"));
        }
        let p = providers.remove(0);

        // Build network client (uses the module binding for now).
        let netcfg = {
            let guard = state2
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            guard.network_settings().clone()
        };
        let (client, _prof) = net::build_client_for_module(&netcfg, net::MODULE_AI_SUMMARIZE)?;

        let kind = p.kind.trim();
        if kind == "openai_compat" || kind == "bigmodel" {
            return fetch_openai_models(&client, &p.base_url, &p.api_key);
        }
        if kind == "gemini" {
            return fetch_gemini_models(&client, &p.base_url, &p.api_key);
        }
        Err("该 Provider 暂不支持自动拉取 models（请手动填写模型名）".to_string())
    })
    .await
    .map_err(|e| format!("models 获取任务失败：{e}"))?
}

#[tauri::command]
fn ai_set_config(
    app: AppHandle,
    state: tauri::State<AppState>,
    req: AiSetConfigRequest,
) -> Result<(), String> {
    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let mut cfg = guard.ai_settings().clone();

    if let Some(v) = req.embed_provider {
        let t = v.trim().to_lowercase();
        if !matches!(t.as_str(), "bigmodel" | "gemini" | "hash" | "fastembed") {
            return Err("embed_provider 仅支持 bigmodel/gemini/hash/fastembed".to_string());
        }
        if t == "fastembed" && !cfg!(feature = "fastembed") {
            return Err("当前后端未启用 fastembed（需要编译 feature=fastembed）".to_string());
        }
        cfg.embed_provider = t;
    }
    if let Some(v) = req.bigmodel_embed_model {
        let t = v.trim().to_string();
        if !t.is_empty() {
            cfg.bigmodel_embed_model = t;
        }
    }
    if let Some(v) = req.gemini_embed_model {
        let t = v.trim().to_string();
        if !t.is_empty() {
            cfg.gemini_embed_model = t;
        }
    }

    if let Some(v) = req.summarize_auto_tune_enabled {
        cfg.summarize_auto_tune_enabled = v;
    }
    if let Some(v) = req.summarize_auto_tune_provider_ids {
        // Empty => all providers; otherwise treat as allowlist (dedup + trim).
        let mut seen = std::collections::HashSet::<String>::new();
        let mut out: Vec<String> = Vec::new();
        for raw in v.into_iter() {
            let id = raw.trim().to_string();
            if id.is_empty() {
                continue;
            }
            if seen.insert(id.clone()) {
                out.push(id);
            }
        }
        cfg.summarize_auto_tune_provider_ids = out;
    }

    guard.set_ai_settings(cfg);
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn net_set_settings(
    app: AppHandle,
    state: tauri::State<AppState>,
    network: store::NetworkSettings,
) -> Result<store::NetworkSettings, String> {
    let fixed = net::validate_and_fix(network)?;

    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    guard.set_network_settings(fixed.clone());
    save_store(&app, &guard)?;
    Ok(fixed)
}

#[tauri::command]
async fn net_test(
    _app: AppHandle,
    state: tauri::State<'_, AppState>,
    module: String,
    url: String,
) -> Result<NetTestResult, String> {
    let url = url.trim().to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持 http/https URL".to_string());
    }

    let net_cfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.network_settings().clone()
    };

    net_test_impl(net_cfg, module, url).await
}

#[tauri::command]
async fn net_test_with_settings(
    _app: AppHandle,
    _state: tauri::State<'_, AppState>,
    network: store::NetworkSettings,
    module: String,
    url: String,
) -> Result<NetTestResult, String> {
    let url = url.trim().to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持 http/https URL".to_string());
    }
    let fixed = net::validate_and_fix(network)?;
    net_test_impl(fixed, module, url).await
}

async fn net_test_impl(
    net_cfg: store::NetworkSettings,
    module: String,
    url: String,
) -> Result<NetTestResult, String> {
    // Run blocking network request off the UI thread (prevents macOS beachball).
    let module_trim = module.trim().to_string();
    let url_trim = url.trim().to_string();

    // Resolve which profile will be used (for UI display).
    let prof = net::resolve_profile_for_module(&net_cfg, &module_trim).clone();

    let used_profile_id = prof.id.clone();
    let used_profile_name = prof.name.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let client = net::build_client_for_profile(&prof)?;
        let t0 = std::time::Instant::now();
        let resp = client.get(&url_trim).send();
        let elapsed_ms = t0.elapsed().as_millis() as u64;

        match resp {
            Ok(r) => Ok(NetTestResult {
                ok: r.status().is_success(),
                status: r.status().as_u16(),
                elapsed_ms,
                message: format!("HTTP {}", r.status()),
                used_profile_id,
                used_profile_name,
            }),
            Err(e) => Ok(NetTestResult {
                ok: false,
                status: 0,
                elapsed_ms,
                message: format!("请求失败：{e}"),
                used_profile_id,
                used_profile_name,
            }),
        }
    })
    .await
    .map_err(|e| format!("测试任务失败：{e}"))?
}

#[tauri::command]
async fn agent_chat(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: agent::AgentChatRequest,
) -> Result<agent::AgentChatResponse, String> {
    if req.library_ids.is_empty() {
        return Err("请至少勾选 1 个库（用于检索）".to_string());
    }

    let user_question =
        agent::last_user_query(&req.messages).ok_or_else(|| "请先输入你的问题".to_string())?;
    let retrieval_query =
        agent::pick_retrieval_query(&req.messages).unwrap_or_else(|| user_question.clone());
    let fts_query = agent::extract_keywords_for_fts(&retrieval_query);
    let retrieval = agent::normalize_retrieval(&req.retrieval);
    let provider = agent::normalize_provider(&req.provider);
    let model_override = req.model.trim().to_string();
    let limit = if req.limit == 0 { 8 } else { req.limit }.clamp(1, 20) as usize;
    let favorite_only = req.favorite_only;
    let force_local_links = req.force_local_links;
    let fuzzy_rerank = req.fuzzy_rerank;
    let synonym_expand = req.synonym_expand;

    // Snapshot required config first (avoid holding locks during long network calls).
    let (libs, netcfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let libs = guard.resolve_libraries_for_search(&req.library_ids)?;
        (libs, guard.network_settings().clone())
    };

    // Run blocking retrieval + LLM call off UI thread.
    let req_messages = req.messages.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();
        let mut used_retrieval = retrieval.clone();

        // Load user-defined synonyms (global). Per-library overrides are loaded inside the loop.
        let syn_global: HashMap<String, Vec<String>> = if synonym_expand {
            synonyms_cfg::load_synonyms(&app, None)
                .map(|f| f.synonyms)
                .unwrap_or_default()
        } else {
            HashMap::new()
        };

        // 1) 检索：vector / fts / hybrid
        let mut vector_hits: Vec<SearchHit> = Vec::new();
        let mut fts_hits: Vec<SearchHit> = Vec::new();
        // Track sources for per-hit explain.
        let mut vec_keys = std::collections::HashSet::<(String, String)>::new();
        let mut fts_keys = std::collections::HashSet::<(String, String)>::new();
        let mut symspell_keys = std::collections::HashSet::<(String, String)>::new();

        if used_retrieval == "vector" || used_retrieval == "hybrid" {
            // Use existing vector_search implementation (keeps Qdrant auto-start logic consistent).
                let vreq = vector::VectorSearchRequest {
                    query: retrieval_query.clone(),
                    library_ids: req.library_ids.clone(),
                    // For hybrid/fuzzy rerank we want a slightly larger candidate pool.
                    limit: (limit * 3).clamp(1, 200) as u32,
                    favorite_only,
                };
            match vector_search_impl(&app, &state2, vreq) {
                Ok(vhits) => {
                    for h in &vhits {
                        vec_keys.insert((h.library_id.clone(), h.url.clone()));
                    }
                    vector_hits.extend(vhits)
                }
                Err(e) => {
                    if used_retrieval == "vector" {
                        // Fallback: if vector fails (e.g. no key/quota/network), degrade to FTS.
                        used_retrieval = "fts".to_string();
                        let _ = e; // keep silent for V1; answer will mention fallback briefly.
                    }
                }
            }

            // If vector returns 0 hits, also fall back to FTS (new users may not have built the index yet).
            if used_retrieval == "vector" && vector_hits.is_empty() {
                used_retrieval = "fts".to_string();
            }
        }

        if used_retrieval == "fts" || used_retrieval == "hybrid" {
            // Keyword search (SQLite FTS) is always available and cheap.
            let mut out: Vec<SearchHit> = Vec::new();
            let per_lib_limit = (limit * 3).clamp(10, 200);
            for lib in &libs {
                let db = open_db_ensured(&state2, Path::new(&lib.path))?;
                let q2 = if fts_query.trim().is_empty() {
                    retrieval_query.clone()
                } else {
                    fts_query.clone()
                };
                let syn_lib: HashMap<String, Vec<String>> = if synonym_expand {
                    synonyms_cfg::load_synonyms(&app, Some(&lib.id))
                        .map(|f| f.synonyms)
                        .unwrap_or_default()
                } else {
                    HashMap::new()
                };
                let mut rows = if q2.trim().is_empty() {
                    db.list_recent(per_lib_limit, favorite_only)?
                } else {
                    db.search_fts(&q2, per_lib_limit, favorite_only)?
                };
                // Fallback: if the extracted keywords are too strict, try the original query.
                if rows.is_empty()
                    && !q2.trim().is_empty()
                    && q2.trim() != retrieval_query.trim()
                {
                    rows = db.search_fts(&retrieval_query, per_lib_limit, favorite_only)?;
                }

                // Optional: synonym expansion (multi-query merge) to improve recall.
                // Example: "报名" -> "注册"/"registration" etc.
                if synonym_expand
                    && !q2.trim().is_empty()
                    && rows.len() < per_lib_limit.min(limit * 2)
                {
                    let qs = agent::expand_fts_queries_with_synonyms_opts(
                        &q2,
                        &retrieval_query,
                        Some(&syn_global),
                        Some(&syn_lib),
                    );
                    if qs.len() > 1 {
                        let mut seen_url: std::collections::HashSet<String> =
                            rows.iter().map(|r| r.url.clone()).collect();
                        for alt in qs.into_iter().skip(1) {
                            if seen_url.len() >= per_lib_limit {
                                break;
                            }
                            let more = db.search_fts(&alt, per_lib_limit, favorite_only)?;
                            for r in more {
                                if seen_url.len() >= per_lib_limit {
                                    break;
                                }
                                if seen_url.insert(r.url.clone()) {
                                    rows.push(r);
                                }
                            }
                        }
                    }
                }

                // Optional: SymSpell typo correction (ASCII-only) for cases like WSDN->WSDM.
                // Only try when still empty; best-effort (failure should not break search).
                let mut used_symspell = false;
                if rows.is_empty() && !q2.trim().is_empty() {
                    let corrected: Option<String> = (|| -> Result<Option<String>, String> {
                        let mut cache = state2
                            .symspell_cache
                            .lock()
                            .map_err(|_| "symspell_cache lock poisoned".to_string())?;
                        let sym = spell::get_or_build_symspell(
                            &mut cache,
                            Path::new(&lib.path),
                            &db,
                        )?;
                        Ok(spell::correct_query_ascii_tokens(&sym, &q2))
                    })()
                    .unwrap_or(None);

                    if let Some(cq) = corrected {
                        let more = db.search_fts(&cq, per_lib_limit, favorite_only)?;
                        if !more.is_empty() {
                            rows = more;
                            used_symspell = true;
                        }
                    }
                }

                // Final fallback: LIKE fuzzy by tokens.
                // This helps cases where FTS tokenization misses middle substrings (common for Chinese).
                if rows.is_empty() && !retrieval_query.trim().is_empty() {
                    let mut toks = agent::expand_tokens_for_search_opts(
                        &q2,
                        synonym_expand,
                        Some(&syn_global),
                        Some(&syn_lib),
                    );
                    if toks.is_empty() && q2.trim() != retrieval_query.trim() {
                        toks = agent::expand_tokens_for_search_opts(
                            &retrieval_query,
                            synonym_expand,
                            Some(&syn_global),
                            Some(&syn_lib),
                        );
                    }
                    if !toks.is_empty() {
                        rows = db.search_like_tokens(&toks, per_lib_limit, favorite_only)?;
                    }
                    // As a last-resort, try a raw substring match on the full sentence.
                    if rows.is_empty() {
                        rows = db.search_like_fallback(&retrieval_query, per_lib_limit, favorite_only)?;
                    }
                }
                for h in rows {
                    let hit = SearchHit {
                        library_id: lib.id.clone(),
                        library_name: lib.name.clone(),
                        id: h.id,
                        account: h.account,
                        title: h.title,
                        url: h.url,
                        created_text: h.created_text,
                        scraped_at: h.scraped_at,
                        notes: h.notes,
                        tags: h.tags,
                        favorite: h.favorite,
                        body_status: h.body_status,
                        body_fetched_at: h.body_fetched_at,
                        body_error: h.body_error,
                        digest_status: h.digest_status,
                        digest_fetched_at: h.digest_fetched_at,
                        digest_error: h.digest_error,
                        digest_text: h.digest_text,
                        digest_one_liner: h.digest_one_liner,
                        digest_keywords: h.digest_keywords,
                        rank: h.rank,
                        explain: None,
                    };
                    if used_symspell {
                        symspell_keys.insert((hit.library_id.clone(), hit.url.clone()));
                    }
                    out.push(hit);
                }
            }
            // Merge sort: FTS rank first (smaller better).
            out.sort_by(|a, b| match (a.rank, b.rank) {
                (Some(ra), Some(rb)) => ra.partial_cmp(&rb).unwrap_or(std::cmp::Ordering::Equal),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => b.id.cmp(&a.id),
            });
            // Keep a larger candidate pool; final truncation happens after optional fuzzy rerank.
            out.truncate(per_lib_limit);

            for h in &out {
                fts_keys.insert((h.library_id.clone(), h.url.clone()));
            }
            fts_hits = out;
        }

        // Merge (vector + fts) for final candidate pool.
        //
        // For hybrid retrieval we use RRF (Reciprocal Rank Fusion) instead of simple concatenation.
        // This makes ranking more stable across "vector strong" vs "FTS strong" queries.
        let keep_cap = (limit * 8).clamp(20, 400);
        let mut hits: Vec<SearchHit> = if used_retrieval == "vector" {
            vector_hits
        } else if used_retrieval == "fts" {
            fts_hits
        } else {
            // hybrid
            if vector_hits.is_empty() {
                fts_hits
            } else if fts_hits.is_empty() {
                vector_hits
            } else {
                use std::collections::HashMap;

                struct RrfEntry {
                    hit: SearchHit,
                    score: f64,
                    rank_vec: Option<usize>,
                    rank_fts: Option<usize>,
                }

                let k: f64 = 60.0;
                let mut map: HashMap<(String, String), RrfEntry> = HashMap::new();

                // Prefer vector hit as the canonical record when duplicated.
                for (i, h) in vector_hits.into_iter().enumerate() {
                    let rank = i + 1;
                    let key = (h.library_id.clone(), h.url.clone());
                    let e = map.entry(key).or_insert(RrfEntry {
                        hit: h,
                        score: 0.0,
                        rank_vec: None,
                        rank_fts: None,
                    });
                    e.rank_vec = Some(rank);
                    e.score += 1.0 / (k + rank as f64);
                }

                for (i, h) in fts_hits.into_iter().enumerate() {
                    let rank = i + 1;
                    let key = (h.library_id.clone(), h.url.clone());
                    if let Some(e) = map.get_mut(&key) {
                        e.rank_fts = Some(rank);
                        e.score += 1.0 / (k + rank as f64);
                    } else {
                        let mut e = RrfEntry {
                            hit: h,
                            score: 0.0,
                            rank_vec: None,
                            rank_fts: Some(rank),
                        };
                        e.score += 1.0 / (k + rank as f64);
                        map.insert(key, e);
                    }
                }

                let mut merged: Vec<RrfEntry> = map.into_values().collect();
                merged.sort_by(|a, b| {
                    b.score
                        .partial_cmp(&a.score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| {
                            let sc_a = (a.rank_vec.is_some() as u8) + (a.rank_fts.is_some() as u8);
                            let sc_b = (b.rank_vec.is_some() as u8) + (b.rank_fts.is_some() as u8);
                            sc_b.cmp(&sc_a)
                        })
                        .then_with(|| {
                            let sum_a = a.rank_vec.unwrap_or(9_999) + a.rank_fts.unwrap_or(9_999);
                            let sum_b = b.rank_vec.unwrap_or(9_999) + b.rank_fts.unwrap_or(9_999);
                            sum_a.cmp(&sum_b)
                        })
                        .then_with(|| b.hit.id.cmp(&a.hit.id))
                });

                let mut out: Vec<SearchHit> = merged.into_iter().map(|e| e.hit).collect();
                out.truncate(keep_cap);
                out
            }
        };

        // Keep a larger candidate pool; final truncation happens after optional fuzzy rerank.
        hits.truncate(keep_cap);

        // Optional: fuzzy rerank (typo-tolerant) on the candidate pool.
        // This is a fast, local-only step (no network), designed to improve "拼错/打错" cases.
        if fuzzy_rerank && !hits.is_empty() && !retrieval_query.trim().is_empty() {
            use rapidfuzz::distance::jaro_winkler;
            use rapidfuzz::fuzz;

            // Use a compact query (remove口语壳) to reduce noise.
            let mut fq = agent::extract_keywords_for_fts(&retrieval_query);
            if fq.trim().is_empty() {
                fq = retrieval_query.clone();
            }
            let q = fq.trim().to_lowercase();

            fn sim(q: &str, s: &str) -> f64 {
                let s = s.trim();
                if q.is_empty() || s.is_empty() {
                    return 0.0;
                }
                let s2 = s.to_lowercase();
                if s2.contains(q) || q.contains(&s2) {
                    return 1.0;
                }
                // `ratio` is edit-based; Jaro-Winkler is strong on small typos/prefixes.
                let r = fuzz::ratio(q.chars(), s2.chars());
                let jw = jaro_winkler::similarity(q.chars(), s2.chars());
                r.max(jw)
            }

            let mut scored: Vec<(SearchHit, f64)> = hits
                .into_iter()
                .map(|h| {
                    let mut best: f64 = 0.0;
                    best = best.max(sim(&q, &h.title) * 1.00);
                    best = best.max(sim(&q, &h.digest_one_liner) * 0.97);
                    best = best.max(sim(&q, &h.digest_keywords) * 0.95);
                    best = best.max(sim(&q, &h.tags) * 0.92);
                    best = best.max(sim(&q, &h.notes) * 0.90);
                    (h, best)
                })
                .collect();

            scored.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.0.id.cmp(&a.0.id))
            });
            hits = scored.into_iter().map(|x| x.0).collect();
        }

        // Apply the user-facing limit after retrieval/rerank.
        hits.truncate(limit);

        // If we still have 0 hits and user enabled fuzzy rerank, do a lightweight local fallback scan.
        // This helps pure-typo cases where FTS/LIKE return 0 (e.g. "WSDN" vs "WSDM").
        if hits.is_empty() && fuzzy_rerank && !retrieval_query.trim().is_empty() {
            use rapidfuzz::distance::jaro_winkler;
            use rapidfuzz::fuzz;

            let mut fq = agent::extract_keywords_for_fts(&retrieval_query);
            if fq.trim().is_empty() {
                fq = retrieval_query.clone();
            }
            let q = fq.trim().to_lowercase();

            fn sim(q: &str, s: &str) -> f64 {
                let s = s.trim();
                if q.is_empty() || s.is_empty() {
                    return 0.0;
                }
                let s2 = s.to_lowercase();
                if s2.contains(q) || q.contains(&s2) {
                    return 1.0;
                }
                let r = fuzz::ratio(q.chars(), s2.chars());
                let jw = jaro_winkler::similarity(q.chars(), s2.chars());
                r.max(jw)
            }

            // Scan a bounded number of recent rows per library to keep it fast.
            let scan_limit = 8000usize;
            let mut scored: Vec<(SearchHit, f64)> = Vec::new();
            for lib in &libs {
                let db = open_db_ensured(&state2, Path::new(&lib.path))?;
                let rows = db.list_recent(scan_limit, favorite_only)?;
                for r in rows {
                    let h = SearchHit {
                        library_id: lib.id.clone(),
                        library_name: lib.name.clone(),
                        id: r.id,
                        account: r.account,
                        title: r.title,
                        url: r.url,
                        created_text: r.created_text,
                        scraped_at: r.scraped_at,
                        notes: r.notes,
                        tags: r.tags,
                        favorite: r.favorite,
                        body_status: r.body_status,
                        body_fetched_at: r.body_fetched_at,
                        body_error: r.body_error,
                        digest_status: r.digest_status,
                        digest_fetched_at: r.digest_fetched_at,
                        digest_error: r.digest_error,
                        digest_text: r.digest_text,
                        digest_one_liner: r.digest_one_liner,
                        digest_keywords: r.digest_keywords,
                        rank: None,
                        explain: None,
                    };

                    let mut best: f64 = 0.0;
                    best = best.max(sim(&q, &h.title) * 1.00);
                    best = best.max(sim(&q, &h.digest_one_liner) * 0.97);
                    best = best.max(sim(&q, &h.digest_keywords) * 0.95);
                    best = best.max(sim(&q, &h.tags) * 0.92);
                    best = best.max(sim(&q, &h.notes) * 0.90);
                    // A small threshold to avoid pulling in everything.
                    if best >= 0.55 {
                        scored.push((h, best));
                    }
                }
            }

            scored.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.0.id.cmp(&a.0.id))
            });

            let mut seen = std::collections::HashSet::<(String, String)>::new();
            let mut picked: Vec<SearchHit> = Vec::new();
            for (h, _s) in scored {
                let key = (h.library_id.clone(), h.url.clone());
                if seen.insert(key) {
                    picked.push(h);
                }
                if picked.len() >= limit {
                    break;
                }
            }
            hits = picked;
        }

        // If still empty, return a deterministic, local-first answer (avoid hallucinating external info).
        if hits.is_empty() {
            let hint =
                if !fts_query.trim().is_empty() && fts_query.trim() != retrieval_query.trim() {
                format!("我尝试把你的问题提炼为关键词：`{}`，但仍未命中。", fts_query.trim())
            } else {
                "我没有在已选库里命中相关对话。".to_string()
            };
            let answer = format!(
                "{hint}\n\n你可以尝试：\n\
1) 把问题改成更短的关键词（例如只保留名词/型号/年份）：`WSDM 2026 注册` / `WSDM 注册`。\n\
2) 把左侧“检索方式”切换为“混合（向量 + 关键词）”或“关键词（FTS）”。\n\
3) 确认你已勾选包含该对话的库，并且该库已导入对应账号的分享链接 JSON。\n\
4) 如果你想用语义检索：先到“向量”页对目标库点一次“重建索引”。"
            );
            return Ok::<_, String>(agent::AgentChatResponse {
                answer,
                used_provider: provider,
                used_model: model_override.clone(),
                used_retrieval,
                hits,
            });
        }

        // Attach per-hit explanation (local-only; for UI/debugging).
        // Note: We avoid putting raw正文 into explain; only source + matched short fields.
        {
            let mut toks = agent::expand_tokens_for_search(&retrieval_query);
            if toks.is_empty() && !retrieval_query.trim().is_empty() {
                toks.push(retrieval_query.trim().to_string());
            }

            fn contains_any(field: &str, toks: &[String]) -> bool {
                let s = field.trim();
                if s.is_empty() {
                    return false;
                }
                let s2 = s.to_lowercase();
                for t in toks {
                    let tt = t.trim();
                    if tt.is_empty() {
                        continue;
                    }
                    let t2 = tt.to_lowercase();
                    if s2.contains(&t2) {
                        return true;
                    }
                }
                false
            }

            for h in hits.iter_mut() {
                let key = (h.library_id.clone(), h.url.clone());
                let mut srcs: Vec<&str> = Vec::new();
                if vec_keys.contains(&key) {
                    srcs.push("向量");
                }
                if fts_keys.contains(&key) {
                    srcs.push("关键词");
                }

                let src = if !srcs.is_empty() {
                    srcs.join("+")
                } else if used_retrieval == "vector" {
                    "向量".to_string()
                } else if used_retrieval == "fts" {
                    "关键词".to_string()
                } else if fuzzy_rerank {
                    // Only happens when both vector/fts return 0 then we do fallback scan.
                    "兜底扫描".to_string()
                } else {
                    used_retrieval.clone()
                };

                let mut parts: Vec<String> = Vec::new();
                parts.push(format!("来源: {src}"));
                if used_retrieval == "hybrid" && srcs.len() >= 2 {
                    parts.push("融合: RRF".to_string());
                }
                if synonym_expand && (used_retrieval == "fts" || used_retrieval == "hybrid") {
                    parts.push("扩展: 同义词".to_string());
                }
                if symspell_keys.contains(&key) {
                    parts.push("纠错: SymSpell".to_string());
                }
                if fuzzy_rerank {
                    parts.push("重排: 模糊".to_string());
                }

                let mut fields: Vec<&str> = Vec::new();
                if contains_any(&h.title, &toks) {
                    fields.push("标题");
                }
                if contains_any(&h.digest_one_liner, &toks) {
                    fields.push("一句话");
                }
                if contains_any(&h.digest_keywords, &toks) {
                    fields.push("关键词");
                }
                if contains_any(&h.tags, &toks) {
                    fields.push("标签");
                }
                if contains_any(&h.notes, &toks) {
                    fields.push("备注");
                }
                if !fields.is_empty() {
                    parts.push(format!("命中: {}", fields.join(",")));
                }

                h.explain = Some(parts.join(" · "));
            }
        }

        fn short(s: &str, max: usize) -> String {
            let t = s.trim();
            if t.is_empty() {
                return "".to_string();
            }
            if t.chars().count() <= max {
                return t.to_string();
            }
            let mut out: String = t.chars().take(max).collect();
            out.push('…');
            out
        }

        // 如果用户明确指定“只要链接列表”（斜杠命令等），或启发式判断用户只想要链接：
        // 则直接返回本地结果（无需调用 LLM）。
        // 这样在 Provider 限流/失败时也能保证“命中了就能给链接”。
        if force_local_links || agent::is_simple_link_request(&user_question) {
            let mut answer = String::new();
            answer.push_str("我在已选库里找到这些对话链接：\n");
            for (i, h) in hits.iter().take(8).enumerate() {
                let title = if h.title.trim().is_empty() {
                    "(无标题)".to_string()
                } else {
                    short(h.title.trim(), 80)
                };
                let url = h.url.trim();
                answer.push_str(&format!("[{}] {} — {}\n", i + 1, title, url));
                // Best-effort: use bounded digest fields as "reason"; otherwise keep generic.
                let reason = if !h.digest_one_liner.trim().is_empty() {
                    short(h.digest_one_liner.trim(), 120)
                } else if !h.digest_keywords.trim().is_empty() {
                    format!("关键词：{}", short(h.digest_keywords.trim(), 120))
                } else if !h.tags.trim().is_empty() {
                    format!("标签：{}", short(h.tags.trim(), 120))
                } else {
                    "标题/备注/摘要命中关键词".to_string()
                };
                answer.push_str(&format!("  - {}\n", reason));
            }
            if hits.len() > 8 {
                answer.push_str(&format!("\n（仅展示前 8 条，共命中 {} 条）", hits.len()));
            }
            return Ok::<_, String>(agent::AgentChatResponse {
                answer,
                used_provider: "local".to_string(),
                used_model: "".to_string(),
                used_retrieval,
                hits,
            });
        }

        // 2) 组装上下文（RAG）
        let mut ctx = String::new();
        for (i, h) in hits.iter().enumerate() {
            ctx.push_str(&format!(
                "[{}] 标题：{}\n链接：{}\n短摘要：{}\n关键词：{}\n标签：{}\n备注：{}\n\n",
                i + 1,
                short(h.title.trim(), 120),
                h.url.trim(),
                // Agent V2: do NOT include full正文 or 长摘要，只用短摘要（one-liner）+关键词/标签/备注。
                short(h.digest_one_liner.trim(), 160),
                short(h.digest_keywords.trim(), 120),
                short(h.tags.trim(), 120),
                short(h.notes.trim(), 160),
            ));
            // Avoid huge prompt (defensive).
            if ctx.chars().count() > 10_000 {
                ctx.push_str("[...已截断检索上下文]\n");
                break;
            }
        }

        // Conversation history is expensive. Only include it when the *current* question is low-signal
        // (e.g. "继续/给我链接") and retrieval_query was picked from earlier messages.
        let need_hist =
            agent::extract_keywords_for_fts(&user_question).trim().is_empty()
                && user_question.trim() != retrieval_query.trim();
        let mut hist = String::new();
        if need_hist {
            let max_turns = 4usize;
            let mut recent: Vec<agent::AgentMessage> = req_messages.clone();
            if recent.len() > max_turns * 2 {
                recent = recent[recent.len() - max_turns * 2..].to_vec();
            }
            for m in &recent {
                let role = if m.role.trim() == "user" { "用户" } else { "助手" };
                let t = m.content.trim();
                if t.is_empty() {
                    continue;
                }
                hist.push_str(role);
                hist.push_str("：");
                hist.push_str(t);
                hist.push_str("\n\n");
                if hist.chars().count() > 2000 {
                    hist.push_str("[...已截断历史]\n");
                    break;
                }
            }
        }

        // 3) 调用 LLM（复用“摘要 API 池”的 Provider 逻辑：openai_compat/gemini/cloudflare/等）
        let (client, prof) = net::build_client_for_module(&netcfg, net::MODULE_AI_CHAT)?;

        // 兼容旧值：bigmodel/gemini => :1；新值：直接传 providerId（含冒号）。
        let provider_id = if provider.contains(':') {
            provider.clone()
        } else {
            match provider.trim().to_lowercase().as_str() {
                "gemini" => "gemini:1".to_string(),
                _ => "bigmodel:1".to_string(),
            }
        };

        // 失败自动兜底：免费/额度型 API 经常会 429/超时，因此这里按“优先 Provider + 其他可用 Provider”轮询一次。
        // （最终 usedProvider/usedModel 会返回给前端，便于用户知道实际使用了哪个。）
        let mut candidates = ai::resolve_summarize_providers(&app, &Vec::new())?;
        if candidates.is_empty() {
            return Err(
                "未检测到可用 AI Provider（请检查 secrets/ai.secrets.local.json）".to_string(),
            );
        }

        // Apply model overrides (so AI 助手默认模型与“批量摘要/模型覆盖”一致).
        let model_overrides: HashMap<String, String> = (|| {
            let guard = state2
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            let cfg = guard.ai_settings().clone();
            let mut m: HashMap<String, String> = HashMap::new();
            for it in &cfg.summarize_model_overrides {
                let pid = it.provider_id.trim();
                let model = it.model.trim();
                if pid.is_empty() || model.is_empty() {
                    continue;
                }
                m.insert(pid.to_string(), model.to_string());
            }
            Ok::<_, String>(m)
        })()
        .unwrap_or_default();
        if !model_overrides.is_empty() {
            for p in candidates.iter_mut() {
                if let Some(m) = model_overrides.get(p.id.trim()) {
                    p.model = m.clone();
                }
            }
        }
        // Put the user's chosen provider first (if exists).
        if let Some(pos) = candidates.iter().position(|p| p.id == provider_id) {
            let first = candidates.remove(pos);
            candidates.insert(0, first);
        }
        // Reorder fallbacks for better UX: prefer “更稳定/免费”的 Provider 先试，减少无谓等待。
        // (Keep index 0 as user's chosen provider.)
        if candidates.len() > 1 {
            fn rank(id: &str) -> u32 {
                let id = id.trim();
                if id.starts_with("cloudflareWorkersAi:") {
                    10
                } else if id.starts_with("gemini:") {
                    20
                } else if id.starts_with("bigmodel:") {
                    30
                } else if id.starts_with("openaiCompat:") {
                    40
                } else if id.starts_with("baiduWenxin:") {
                    50
                } else if id.starts_with("tencentHunyuan:") {
                    60
                } else {
                    99
                }
            }
            let first = candidates.remove(0);
            candidates.sort_by_key(|p| rank(&p.id));
            candidates.insert(0, first);
        }

        let sys = "你是一个中文桌面助手，帮助用户在“Gemini 链接库”里通过自然语言找到相关对话并给出可操作答案。\n\
输出要求：\n\
1) 先给出 3~8 条最相关对话建议（按相关度排序），每条格式：`[编号] 标题 — 链接`，并用 1 句话说明为什么相关。\n\
2) 如果检索结果不足以回答，先提出最多 2 个澄清问题，再给可行动的搜索建议。\n\
3) 不要编造不存在的链接/内容；只能基于“检索结果上下文”回答。\n\
4) 不要建议用户去搜索引擎/官网；你的任务是“从库里找对话链接”。如果命中不足，请追问用户补充关键词/年份/账号等信息。\n\
4) 全程中文，尽量简洁。";

        let user = if hist.trim().is_empty() {
            format!(
                "用户问题：\n{query}\n\n本次检索关键词（供参考）：\n{kw}\n\n检索结果上下文（按相关度排序）：\n{ctx}\n\n请按要求输出。",
                query = user_question.trim(),
                kw = short(fts_query.trim(), 200),
                ctx = ctx.trim()
            )
        } else {
            format!(
                "用户问题：\n{query}\n\n最近对话（可能有助于理解上下文）：\n{hist}\n\n本次检索关键词（供参考）：\n{kw}\n\n检索结果上下文（按相关度排序）：\n{ctx}\n\n请按要求输出。",
                query = user_question.trim(),
                hist = hist.trim(),
                kw = short(fts_query.trim(), 200),
                ctx = ctx.trim()
            )
        };

        let retries = prof.retries.max(2);

        let mut last_err: Option<String> = None;
        for (idx, mut prov) in candidates.into_iter().enumerate() {
            if idx == 0 && !model_override.trim().is_empty() {
                prov.model = model_override.trim().to_string();
            }
            let used_provider = prov.id.clone();
            let used_model = prov.model.clone();
            let mut throttle = digest::ApiThrottle::new(prof.min_interval_ms.max(1200));
            match digest::provider_chat_with_purpose(
                &client,
                &prov,
                &sys,
                &user,
                &mut throttle,
                retries,
                "AI 对话",
            ) {
                Ok(answer) => {
                    return Ok::<_, String>(agent::AgentChatResponse {
                        answer,
                        used_provider,
                        used_model,
                        used_retrieval,
                        hits,
                    });
                }
                Err(e) => {
                    last_err = Some(format!(
                        "{}：{}",
                        used_provider,
                        e.chars().take(220).collect::<String>()
                    ));
                    continue;
                }
            }
        }

        // Provider 全部失败：降级为本地“链接列表”回答（避免用户什么都拿不到）。
        let mut answer = String::new();
        answer.push_str("AI 对话失败（所有 Provider 均失败）。但我已经在本地命中了这些对话链接：\n");
        for (i, h) in hits.iter().take(8).enumerate() {
            let title = if h.title.trim().is_empty() {
                "(无标题)"
            } else {
                h.title.trim()
            };
            answer.push_str(&format!("[{}] {} — {}\n", i + 1, title, h.url.trim()));
        }
        if let Some(e) = last_err {
            answer.push_str(&format!("\n最近错误：{e}"));
        }
        return Ok::<_, String>(agent::AgentChatResponse {
            answer,
            used_provider: "local-fallback".to_string(),
            used_model: "".to_string(),
            used_retrieval,
            hits,
        });

        // unreachable
    })
    .await
    .map_err(|e| format!("AI 任务失败：{e}"))?
}

fn agent_chat_bigmodel(
    client: &reqwest::blocking::Client,
    secrets: &ai::AiSecrets,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if secrets.bigmodel_api_key.trim().is_empty() {
        return Err("未配置 BigModel apiKey（secrets/ai.secrets.local.json）".to_string());
    }
    let base = secrets.bigmodel_base_url.trim().trim_end_matches('/');
    let url = format!("{base}/chat/completions");
    let body = serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ],
        "temperature": 0.2
    });

    let lock_id = ai::lock_id_for_api_key("ai_key", secrets.bigmodel_api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header(
                "Authorization",
                format!("Bearer {}", secrets.bigmodel_api_key.trim()),
            )
            .json(&body)
            .send()
            .map_err(|e| format!("BigModel chat 请求失败：{e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 BigModel chat 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "BigModel chat HTTP {}: {}",
            status.as_u16(),
            snippet.trim()
        ));
    }

    let v: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 BigModel chat 返回失败：{e}"))?;
    let content = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|x| x.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if content.trim().is_empty() {
        return Err("BigModel chat 返回为空（choices[0].message.content 为空）".to_string());
    }
    Ok(content)
}

fn agent_chat_gemini(
    client: &reqwest::blocking::Client,
    secrets: &ai::AiSecrets,
    model: &str,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if secrets.gemini_api_key.trim().is_empty() {
        return Err("未配置 Gemini apiKey（secrets/ai.secrets.local.json）".to_string());
    }
    // Gemini Developer API (AI Studio): POST .../models/<model>:generateContent
    let base = secrets.gemini_base_url.trim().trim_end_matches('/');
    let url = format!("{base}/models/{model}:generateContent");
    let body = serde_json::json!({
        "contents": [
            { "role": "user", "parts": [ { "text": format!("[SYSTEM]\n{}\n\n[USER]\n{}", system_prompt, user_prompt) } ] }
        ],
        "generationConfig": {
            "temperature": 0.2
        }
    });

    let lock_id = ai::lock_id_for_api_key("ai_key", secrets.gemini_api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header("x-goog-api-key", secrets.gemini_api_key.trim())
            .json(&body)
            .send()
            .map_err(|e| format!("Gemini chat 请求失败：{e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Gemini chat 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "Gemini chat HTTP {}: {}",
            status.as_u16(),
            snippet.trim()
        ));
    }
    let v: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 Gemini chat 返回失败：{e}"))?;
    let content = v
        .get("candidates")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|x| x.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
        .and_then(|a| a.first())
        .and_then(|p| p.get("text"))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if content.trim().is_empty() {
        return Err("Gemini chat 返回为空（candidates[0].content.parts[0].text 为空）".to_string());
    }
    Ok(content)
}

#[tauri::command]
async fn gemini_fetch_start_jobs(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    jobs: Vec<gemini_fetch::GeminiFetchJob>,
) -> Result<gemini_fetch::GeminiFetchStatus, String> {
    if jobs.is_empty() {
        return Err("未选择任何对话".to_string());
    }

    // Snapshot config & library paths.
    let (netcfg, lib_paths) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut lib_paths: HashMap<String, String> = HashMap::new();
        for j in &jobs {
            if lib_paths.contains_key(&j.library_id) {
                continue;
            }
            if let Some(lib) = guard.find_library(&j.library_id) {
                lib_paths.insert(j.library_id.clone(), lib.path.clone());
            }
        }
        (guard.network_settings().clone(), lib_paths)
    };

    // Deduplicate jobs while preserving order; drop jobs with unknown library.
    let mut seen: std::collections::HashSet<(String, i64)> = std::collections::HashSet::new();
    let mut effective: Vec<gemini_fetch::GeminiFetchJob> = Vec::new();
    for j in jobs {
        if !lib_paths.contains_key(&j.library_id) {
            continue;
        }
        let key = (j.library_id.clone(), j.row_id);
        if seen.insert(key) {
            effective.push(j);
        }
    }
    if effective.is_empty() {
        return Err("没有可抓取的任务（库不存在或为空）".to_string());
    }

    // Ensure only one worker at a time (V1).
    {
        let mut rt = state
            .gemini_fetch
            .lock()
            .map_err(|_| "gemini_fetch lock poisoned".to_string())?;
        if rt.status.running {
            return Err("正文抓取正在进行中，请先停止或等待完成".to_string());
        }
        rt.stop = false;
        rt.status = gemini_fetch::GeminiFetchStatus {
            running: true,
            queued: effective.len() as u64,
            done: 0,
            ok: 0,
            failed: 0,
            skipped: 0,
            current_title: "".to_string(),
            current_url: "".to_string(),
            message: "开始抓取正文…".to_string(),
            started_at: now_iso_utc(),
            finished_at: "".to_string(),
        };
        let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
    }

    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        run_gemini_fetch_worker(app2, effective, lib_paths, netcfg);
    });

    let rt = state
        .gemini_fetch
        .lock()
        .map_err(|_| "gemini_fetch lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

#[tauri::command]
async fn gemini_fetch_start_missing(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_id: String,
) -> Result<gemini_fetch::GeminiFetchStatus, String> {
    let lib = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard
            .find_library(&library_id)
            .cloned()
            .ok_or_else(|| "找不到库".to_string())?
    };

    // List missing bodies in a blocking task (avoid UI freeze on huge DB).
    let lib_id = lib.id.clone();
    let lib_path = lib.path.clone();
    let missing: Vec<i64> = tauri::async_runtime::spawn_blocking(move || {
        let db = storage::Db::open(Path::new(&lib_path))?;
        db.ensure_schema()?;
        let rows = db.list_missing_bodies(50_000)?;
        Ok::<_, String>(rows.into_iter().map(|(id, _url, _title)| id).collect())
    })
    .await
    .map_err(|e| format!("列出缺失正文失败：{e}"))??;

    let jobs: Vec<gemini_fetch::GeminiFetchJob> = missing
        .into_iter()
        .map(|id| gemini_fetch::GeminiFetchJob {
            library_id: lib_id.clone(),
            row_id: id,
            force: false,
        })
        .collect();

    gemini_fetch_start_jobs(app, state, jobs).await
}

#[tauri::command]
async fn gemini_fetch_start_missing_for_libraries(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_ids: Vec<String>,
) -> Result<gemini_fetch::GeminiFetchStatus, String> {
    if library_ids.is_empty() {
        return Err("未选择任何库".to_string());
    }

    // Snapshot library info for scanning (avoid holding the store lock during IO).
    let libs: Vec<(String, String, String)> = {
        // (id, name, path)
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut out: Vec<(String, String, String)> = Vec::new();
        let mut seen = std::collections::HashSet::<String>::new();
        for id in library_ids {
            let id = id.trim().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            if let Some(lib) = guard.find_library(&id) {
                out.push((lib.id.clone(), lib.name.clone(), lib.path.clone()));
            }
        }
        out
    };

    if libs.is_empty() {
        return Err("找不到库（可能已被删除）".to_string());
    }

    // List missing bodies in a blocking task (avoid UI freeze on huge DB / many libs).
    let scan: (Vec<gemini_fetch::GeminiFetchJob>, Vec<String>) =
        tauri::async_runtime::spawn_blocking(move || {
            let mut jobs: Vec<gemini_fetch::GeminiFetchJob> = Vec::new();
            let mut errs: Vec<String> = Vec::new();
            for (lib_id, lib_name, lib_path) in libs {
                let db = match storage::Db::open(Path::new(&lib_path)) {
                    Ok(x) => x,
                    Err(e) => {
                        errs.push(format!("库「{lib_name}」打开失败：{e}"));
                        continue;
                    }
                };
                if let Err(e) = db.ensure_schema() {
                    errs.push(format!("库「{lib_name}」初始化结构失败：{e}"));
                    continue;
                }
                let missing = match db.list_missing_bodies(50_000) {
                    Ok(v) => v,
                    Err(e) => {
                        errs.push(format!("库「{lib_name}」扫描缺失正文失败：{e}"));
                        continue;
                    }
                };
                for (id, _url, _title) in missing {
                    jobs.push(gemini_fetch::GeminiFetchJob {
                        library_id: lib_id.clone(),
                        row_id: id,
                        force: false,
                    });
                }
            }
            Ok::<_, String>((jobs, errs))
        })
        .await
        .map_err(|e| format!("扫描任务失败：{e}"))??;

    let jobs = scan.0;
    let errs = scan.1;

    if jobs.is_empty() {
        if errs.is_empty() {
            return Err("没有需要抓取的正文（选中的库可能都已抓取完成）".to_string());
        }
        return Err(format!("没有可抓取的任务：{}", errs.join("；")));
    }

    let st = gemini_fetch_start_jobs(app.clone(), state.clone(), jobs).await?;

    // If some libraries failed to scan, surface it as a hint (but still proceed).
    if !errs.is_empty() {
        let hint = if errs.len() == 1 {
            format!("提示：有 1 个库扫描失败：{}", errs[0])
        } else {
            format!(
                "提示：有 {} 个库扫描失败（仅显示首个）：{}",
                errs.len(),
                errs[0]
            )
        };
        let mut rt = state
            .gemini_fetch
            .lock()
            .map_err(|_| "gemini_fetch lock poisoned".to_string())?;
        rt.status.message = format!("{} | {}", rt.status.message, hint);
        let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
        return Ok(rt.status.clone());
    }

    Ok(st)
}

#[tauri::command]
fn gemini_fetch_stop(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<gemini_fetch::GeminiFetchStatus, String> {
    let mut rt = state
        .gemini_fetch
        .lock()
        .map_err(|_| "gemini_fetch lock poisoned".to_string())?;
    if !rt.status.running {
        rt.status.message = "当前没有在抓取".to_string();
        return Ok(rt.status.clone());
    }
    rt.stop = true;
    rt.status.message = "已请求停止（会在当前任务结束后停止）".to_string();
    let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
    Ok(rt.status.clone())
}

#[tauri::command]
fn gemini_fetch_status(
    _app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<gemini_fetch::GeminiFetchStatus, String> {
    let rt = state
        .gemini_fetch
        .lock()
        .map_err(|_| "gemini_fetch lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

fn run_gemini_fetch_worker(
    app: AppHandle,
    jobs: Vec<gemini_fetch::GeminiFetchJob>,
    lib_paths: HashMap<String, String>,
    netcfg: store::NetworkSettings,
) {
    let state: tauri::State<AppState> = app.state();

    let (client, prof) = match net::build_client_for_module(&netcfg, net::MODULE_GEMINI_FETCH) {
        Ok(v) => v,
        Err(e) => {
            if let Ok(mut rt) = state.gemini_fetch.lock() {
                rt.status.running = false;
                rt.status.finished_at = now_iso_utc();
                rt.status.message = format!("初始化网络失败：{e}");
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
            }
            return;
        }
    };

    // Surface which network profile is being used (helps debug proxy/VPN issues).
    if let Ok(mut rt) = state.gemini_fetch.lock() {
        if rt.status.running {
            rt.status.message = format!("开始抓取正文…（网络：{}）", prof.name.trim());
            let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
        }
    }

    let retries = prof.retries;
    let min_interval_ms = prof.min_interval_ms;

    let mut db_map: HashMap<String, storage::Db> = HashMap::new();
    let mut last_req_at: Option<std::time::Instant> = None;
    let mut last_failed: Option<(String, String)> = None; // (title, err)

    for j in jobs {
        // Stop requested?
        {
            let mut rt = match state.gemini_fetch.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if rt.stop {
                rt.status.running = false;
                rt.status.finished_at = now_iso_utc();
                rt.status.message = "已停止".to_string();
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                return;
            }
        }

        let Some(db_path) = lib_paths.get(&j.library_id) else {
            if let Ok(mut rt) = state.gemini_fetch.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message =
                    format!("跳过：找不到库（{}/{}）", rt.status.done, rt.status.queued);
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
            }
            continue;
        };

        let db = match db_map.get_mut(&j.library_id) {
            Some(d) => d,
            None => {
                let d = match storage::Db::open(Path::new(db_path)) {
                    Ok(x) => x,
                    Err(e) => {
                        if let Ok(mut rt) = state.gemini_fetch.lock() {
                            rt.status.done += 1;
                            rt.status.failed += 1;
                            rt.status.message = format!("打开库失败：{e}");
                            let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                        }
                        continue;
                    }
                };
                if let Err(e) = d.ensure_schema() {
                    if let Ok(mut rt) = state.gemini_fetch.lock() {
                        rt.status.done += 1;
                        rt.status.failed += 1;
                        rt.status.message = format!("初始化库结构失败：{e}");
                        let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                    }
                    continue;
                }
                db_map.insert(j.library_id.clone(), d);
                db_map.get_mut(&j.library_id).unwrap()
            }
        };

        let info = match db.get_link_basic_by_id(j.row_id) {
            Ok(v) => v,
            Err(e) => {
                if let Ok(mut rt) = state.gemini_fetch.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!("读取记录失败：{e}");
                    let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                }
                continue;
            }
        };
        let Some((url, title, _account, body_fetched_at, body_status)) = info else {
            if let Ok(mut rt) = state.gemini_fetch.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message = format!("跳过：记录不存在（id={}）", j.row_id);
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
            }
            continue;
        };

        // Skip already fetched unless user explicitly asks to force refresh.
        if !j.force && !body_fetched_at.trim().is_empty() && body_status.trim() == "ok" {
            if let Ok(mut rt) = state.gemini_fetch.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message =
                    format!("跳过：已抓取（{}/{}）", rt.status.done, rt.status.queued);
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
            }
            continue;
        }

        {
            if let Ok(mut rt) = state.gemini_fetch.lock() {
                rt.status.current_title = title.clone();
                rt.status.current_url = url.clone();
                rt.status.message = format!(
                    "抓取中：{}（{}/{}）",
                    title,
                    rt.status.done + 1,
                    rt.status.queued
                );
                let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
            }
        }

        // Enforce min interval (simple global throttle).
        if min_interval_ms > 0 {
            if let Some(t0) = last_req_at {
                let elapsed = t0.elapsed().as_millis() as u32;
                if elapsed < min_interval_ms {
                    std::thread::sleep(std::time::Duration::from_millis(
                        (min_interval_ms - elapsed) as u64,
                    ));
                }
            }
        }
        last_req_at = Some(std::time::Instant::now());

        // Mark running + bump attempts.
        let _ = db.mark_body_running(j.row_id);

        let share_id = match gemini_fetch::extract_share_id(&url) {
            Some(x) => x,
            None => {
                let _ = db.set_body_error(j.row_id, "URL 不是 gemini share 链接");
                if let Ok(mut rt) = state.gemini_fetch.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!(
                        "失败：URL 无法解析 share_id（{}/{}）",
                        rt.status.done, rt.status.queued
                    );
                    let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                }
                continue;
            }
        };

        let mut last_err: Option<String> = None;
        let mut body: Option<gemini_fetch::GeminiBody> = None;
        for attempt in 0..=retries {
            match gemini_fetch::fetch_share_body(&client, &share_id) {
                Ok(b) => {
                    body = Some(b);
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < retries {
                        // Small backoff; keep it simple for V1.
                        std::thread::sleep(std::time::Duration::from_millis(
                            600 * (attempt as u64 + 1),
                        ));
                    }
                }
            }
        }

        match body {
            Some(b) => {
                let fetched_at = now_iso_utc();
                let body_json =
                    serde_json::to_string(&b.messages).unwrap_or_else(|_| "[]".to_string());
                let _ = db.set_body_success(
                    j.row_id,
                    &fetched_at,
                    &b.source,
                    &b.full_text,
                    &body_json,
                    "",
                );
                if let Ok(mut rt) = state.gemini_fetch.lock() {
                    rt.status.done += 1;
                    rt.status.ok += 1;
                    rt.status.message =
                        format!("成功：{}（{}/{}）", title, rt.status.done, rt.status.queued);
                    let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                }
            }
            None => {
                let e = last_err.unwrap_or_else(|| "未知错误".to_string());
                let _ = db.set_body_error(j.row_id, &e);
                if let Ok(mut rt) = state.gemini_fetch.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    let hint = if prof.mode.trim() == "system" {
                        "提示：当前模块使用“系统代理/VPN”Profile；如果系统代理未开启，请到【网络】把“Gemini 正文抓取”绑定到手动代理（如 http://127.0.0.1:7890 或 socks5h://127.0.0.1:7890）。"
                    } else if prof.mode.trim() == "manual" {
                        "提示：请确认 proxyUrl 协议正确（http:// 或 socks5h://）且本机代理端口可用。"
                    } else {
                        "提示：直连可能无法访问 Gemini；请到【网络】配置代理/VPN。"
                    };
                    rt.status.message = format!(
                        "失败：{} | {}（{}/{}） | {}",
                        title, e, rt.status.done, rt.status.queued, hint
                    );
                    let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
                }
                last_failed = Some((title.clone(), e));
            }
        }
    }

    if let Ok(mut rt) = state.gemini_fetch.lock() {
        rt.status.running = false;
        rt.status.finished_at = now_iso_utc();
        rt.status.current_title = "".to_string();
        rt.status.current_url = "".to_string();
        let mut msg = format!(
            "完成：ok={} failed={} skipped={}",
            rt.status.ok, rt.status.failed, rt.status.skipped
        );
        if rt.status.failed > 0 {
            if let Some((t, e)) = last_failed.take() {
                msg = format!("{msg} | 最近失败：{t} | {e}");
            }
        }
        rt.status.message = msg;
        let _ = app.emit("zys:gemini-fetch-status", rt.status.clone());
    };
}

#[tauri::command]
async fn digest_start_jobs(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    jobs: Vec<digest::DigestJob>,
    opts: Option<DigestStartOptions>,
) -> Result<digest::DigestStatus, String> {
    if jobs.is_empty() {
        return Err("未选择任何对话".to_string());
    }

    // Snapshot config & library paths.
    let (netcfg, lib_paths) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut lib_paths: HashMap<String, String> = HashMap::new();
        for j in &jobs {
            if lib_paths.contains_key(&j.library_id) {
                continue;
            }
            if let Some(lib) = guard.find_library(&j.library_id) {
                lib_paths.insert(j.library_id.clone(), lib.path.clone());
            }
        }
        (guard.network_settings().clone(), lib_paths)
    };

    // Deduplicate jobs while preserving order; drop jobs with unknown library.
    let mut seen: std::collections::HashSet<(String, i64)> = std::collections::HashSet::new();
    let mut effective: Vec<digest::DigestJob> = Vec::new();
    for j in jobs {
        if !lib_paths.contains_key(&j.library_id) {
            continue;
        }
        let key = (j.library_id.clone(), j.row_id);
        if seen.insert(key) {
            effective.push(j);
        }
    }
    if effective.is_empty() {
        return Err("没有可生成摘要的任务（库不存在或为空）".to_string());
    }

    // Ensure only one worker at a time (V1).
    {
        let mut rt = state
            .digest
            .lock()
            .map_err(|_| "digest lock poisoned".to_string())?;
        if rt.status.running {
            return Err("摘要生成正在进行中，请先停止或等待完成".to_string());
        }
        rt.stop = false;
        rt.status = digest::DigestStatus {
            running: true,
            queued: effective.len() as u64,
            done: 0,
            ok: 0,
            failed: 0,
            skipped: 0,
            current_title: "".to_string(),
            current_url: "".to_string(),
            message: "开始生成摘要…".to_string(),
            started_at: now_iso_utc(),
            finished_at: "".to_string(),
        };
        let _ = app.emit("zys:digest-status", rt.status.clone());
    }
    // Reset monitor for this run.
    {
        let mut m = state
            .digest_monitor
            .lock()
            .map_err(|_| "digest_monitor lock poisoned".to_string())?;
        m.providers.clear();
        m.events.clear();
    }
    let _ = app.emit("zys:digest-monitor", DigestMonitorSnapshot::default());

    let app2 = app.clone();
    let opts2 = opts.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        run_digest_worker(app2, effective, lib_paths, netcfg, opts2);
    });

    let rt = state
        .digest
        .lock()
        .map_err(|_| "digest lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

#[tauri::command]
async fn digest_start_missing_for_libraries(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_ids: Vec<String>,
    opts: Option<DigestStartOptions>,
) -> Result<digest::DigestStatus, String> {
    if library_ids.is_empty() {
        return Err("未选择任何库".to_string());
    }

    // Snapshot library info for scanning (avoid holding the store lock during IO).
    let libs: Vec<(String, String, String)> = {
        // (id, name, path)
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut out: Vec<(String, String, String)> = Vec::new();
        let mut seen = std::collections::HashSet::<String>::new();
        for id in library_ids {
            let id = id.trim().to_string();
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            if let Some(lib) = guard.find_library(&id) {
                out.push((lib.id.clone(), lib.name.clone(), lib.path.clone()));
            }
        }
        out
    };

    if libs.is_empty() {
        return Err("找不到库（可能已被删除）".to_string());
    }

    // List missing digests in a blocking task (avoid UI freeze on huge DB / many libs).
    let scan: (Vec<digest::DigestJob>, Vec<String>) =
        tauri::async_runtime::spawn_blocking(move || {
            let mut jobs: Vec<digest::DigestJob> = Vec::new();
            let mut errs: Vec<String> = Vec::new();
            for (lib_id, lib_name, lib_path) in libs {
                let db = match storage::Db::open(Path::new(&lib_path)) {
                    Ok(x) => x,
                    Err(e) => {
                        errs.push(format!("库「{lib_name}」打开失败：{e}"));
                        continue;
                    }
                };
                if let Err(e) = db.ensure_schema() {
                    errs.push(format!("库「{lib_name}」初始化结构失败：{e}"));
                    continue;
                }
                let missing = match db.list_missing_digests(50_000) {
                    Ok(v) => v,
                    Err(e) => {
                        errs.push(format!("库「{lib_name}」扫描缺失摘要失败：{e}"));
                        continue;
                    }
                };
                for (id, _url, _title) in missing {
                    jobs.push(digest::DigestJob {
                        library_id: lib_id.clone(),
                        row_id: id,
                        force: false,
                    });
                }
            }
            Ok::<_, String>((jobs, errs))
        })
        .await
        .map_err(|e| format!("扫描任务失败：{e}"))??;

    let jobs = scan.0;
    let errs = scan.1;

    if jobs.is_empty() {
        if errs.is_empty() {
            return Err(
                "没有需要生成摘要的对话（选中的库可能都已生成完成，或尚未抓取正文）".to_string(),
            );
        }
        return Err(format!("没有可生成摘要的任务：{}", errs.join("；")));
    }

    let st = digest_start_jobs(app.clone(), state.clone(), jobs, opts).await?;

    // If some libraries failed to scan, surface it as a hint (but still proceed).
    if !errs.is_empty() {
        let hint = if errs.len() == 1 {
            format!("提示：有 1 个库扫描失败：{}", errs[0])
        } else {
            format!(
                "提示：有 {} 个库扫描失败（仅显示首个）：{}",
                errs.len(),
                errs[0]
            )
        };
        let mut rt = state
            .digest
            .lock()
            .map_err(|_| "digest lock poisoned".to_string())?;
        rt.status.message = format!("{} | {}", rt.status.message, hint);
        let _ = app.emit("zys:digest-status", rt.status.clone());
        return Ok(rt.status.clone());
    }

    Ok(st)
}

#[tauri::command]
fn digest_stop(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<digest::DigestStatus, String> {
    let mut rt = state
        .digest
        .lock()
        .map_err(|_| "digest lock poisoned".to_string())?;
    if !rt.status.running {
        rt.status.message = "当前没有在生成摘要".to_string();
        return Ok(rt.status.clone());
    }
    rt.stop = true;
    rt.status.message = "已请求停止（会在当前任务结束后停止）".to_string();
    let _ = app.emit("zys:digest-status", rt.status.clone());
    Ok(rt.status.clone())
}

#[tauri::command]
fn digest_status(
    _app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<digest::DigestStatus, String> {
    let rt = state
        .digest
        .lock()
        .map_err(|_| "digest lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

fn run_digest_worker_thread(
    app: AppHandle,
    client: reqwest::blocking::Client,
    provider: ai::SummarizeProviderSecret,
    workers_total: u32,
    jobs: Arc<Mutex<VecDeque<digest::DigestJob>>>,
    run_attempts: Arc<Mutex<HashMap<String, u32>>>,
    lib_paths: HashMap<String, String>,
    last_failed: Arc<Mutex<Option<(String, String)>>>,
    retries: u32,
    min_interval_floor_ms: u32,
    start_interval_ms: u32,
    allow_tune: bool,
    tuned_out: Arc<Mutex<HashMap<String, u32>>>,
) {
    let state: tauri::State<AppState> = app.state();
    let mon = |kind: &str,
               title: &str,
               attempt_no: i64,
               elapsed_ms: u64,
               err_class: &str,
               err: &str,
               min_interval_ms: u32| {
        digest_monitor_record(
            &app,
            &provider,
            kind,
            title,
            attempt_no,
            elapsed_ms,
            err_class,
            err,
            min_interval_ms,
        );
    };

    fn short_err(s: &str, max_chars: usize) -> String {
        let t = s.trim();
        if t.is_empty() {
            return "".to_string();
        }
        if t.chars().count() <= max_chars {
            return t.to_string();
        }
        let mut out: String = t.chars().take(max_chars).collect();
        out.push('…');
        out
    }

    fn is_transient_digest_err(e: &str) -> bool {
        let t = e.trim().to_lowercase();
        if t.is_empty() {
            return false;
        }
        // Non-transient: quota/billing issues (won't recover by waiting).
        //
        // 注意："You exceeded your current quota, please check your plan and billing details"
        // 可能出现在“配额/限流”场景（例如 Gemini 免费层），这类通常仍可通过等待/降速恢复，
        // 因此不要仅凭该文案判定为“不可恢复”。
        if t.contains("insufficient_quota")
            || t.contains("insufficient quota")
            || t.contains("余额不足")
            || t.contains("配额不足")
            || t.contains("配额耗尽")
            || t.contains("额度不足")
            || t.contains("账号欠费")
            || t.contains("欠费")
        {
            return false;
        }
        // Non-transient: misconfiguration / service disabled / no access / 404 etc.
        if t.contains("servicenotactivated")
            || t.contains("服务未开通")
            || t.contains("modelnotopen")
            || t.contains("not open")
            || t.contains("http 401")
            || t.contains("http 403")
            || t.contains("http 404")
            || t.contains("not found")
        {
            return false;
        }
        // Transient: throttling / timeouts / network blips / 5xx.
        if t.contains("http 429")
            || t.contains("限流")
            || t.contains("rpm_rate_limit")
            || t.contains("rate limit")
            || t.contains("超时")
            || t.contains("timeout")
            || t.contains("连接失败")
            || t.contains("error sending request")
            || t.contains("http 500")
            || t.contains("http 502")
            || t.contains("http 503")
            || t.contains("http 504")
        {
            return true;
        }
        false
    }

    const MAX_TRANSIENT_ATTEMPTS: i64 = 6;

    let mut db_map: HashMap<String, storage::Db> = HashMap::new();
    let mut throttle = digest::ApiThrottle::new(start_interval_ms.max(1));
    let mut provider_disabled_reason: Option<String> = None;
    let provider_id = provider.id.clone();
    let record_tune = |ms: u32, tuned_out: &Arc<Mutex<HashMap<String, u32>>>| {
        if !allow_tune {
            return;
        }
        if let Ok(mut m) = tuned_out.lock() {
            m.insert(provider_id.clone(), ms);
        }
    };

    loop {
        // Stop requested?
        {
            let rt = match state.digest.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if rt.stop {
                record_tune(throttle.min_interval_ms, &tuned_out);
                return;
            }
        }

        // If this provider is deemed unusable (quota/auth/service/etc.), keep the worker alive
        // but do not consume jobs. This allows cross-provider migration to finish the batch.
        if provider_disabled_reason.is_some() {
            let done_all = if let Ok(rt) = state.digest.lock() {
                rt.stop || (!rt.status.running) || (rt.status.done >= rt.status.queued)
            } else {
                true
            };
            if done_all {
                record_tune(throttle.min_interval_ms, &tuned_out);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            continue;
        }

        // Important: if this provider is in a long cooldown due to rate limiting (429),
        // do NOT pop a new job and then sleep for tens of seconds while holding it.
        // Instead, wait out the cooldown here so other providers can continue processing.
        loop {
            let (cooldown_ms, interval_ms) = throttle.peek_wait_ms();
            let wait_ms = cooldown_ms.max(interval_ms);
            if wait_ms == 0 {
                break;
            }
            // Stop requested while cooling down?
            {
                let rt = match state.digest.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if rt.stop {
                    record_tune(throttle.min_interval_ms, &tuned_out);
                    return;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(wait_ms.min(300)));
        }

        let j = {
            let mut q = match jobs.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            q.pop_front()
        };
        let Some(j) = j else {
            // Important: other workers may requeue transient failures *after* we observe an empty queue.
            // If we exit immediately, "cross-provider migration" won't happen near the end of a batch.
            // So we keep idle workers alive until (done >= queued) or stop requested.
            let done_all = if let Ok(rt) = state.digest.lock() {
                rt.stop || (!rt.status.running) || (rt.status.done >= rt.status.queued)
            } else {
                true
            };
            if done_all {
                record_tune(throttle.min_interval_ms, &tuned_out);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            continue;
        };

        // Per-run attempt counter (do NOT rely on DB's digest_attempts which accumulates across runs).
        let run_attempt_no: i64 = {
            let key = format!("{}:{}", j.library_id.trim(), j.row_id);
            if let Ok(mut m) = run_attempts.lock() {
                let e = m.entry(key).or_insert(0);
                *e = e.saturating_add(1);
                (*e) as i64
            } else {
                1
            }
        };

        let Some(db_path) = lib_paths.get(&j.library_id) else {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message =
                    format!("跳过：找不到库（{}/{}）", rt.status.done, rt.status.queued);
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            mon(
                "skip",
                "",
                0,
                0,
                "missing_library",
                &format!("找不到库：{}", j.library_id),
                throttle.min_interval_ms,
            );
            continue;
        };

        let db = match db_map.get_mut(&j.library_id) {
            Some(d) => d,
            None => {
                let d = match storage::Db::open(Path::new(db_path)) {
                    Ok(x) => x,
                    Err(e) => {
                        if let Ok(mut rt) = state.digest.lock() {
                            rt.status.done += 1;
                            rt.status.failed += 1;
                            rt.status.message = format!("打开库失败：{e}");
                            let _ = app.emit("zys:digest-status", rt.status.clone());
                        }
                        continue;
                    }
                };
                if let Err(e) = d.ensure_schema() {
                    if let Ok(mut rt) = state.digest.lock() {
                        rt.status.done += 1;
                        rt.status.failed += 1;
                        rt.status.message = format!("初始化库结构失败：{e}");
                        let _ = app.emit("zys:digest-status", rt.status.clone());
                    }
                    continue;
                }
                db_map.insert(j.library_id.clone(), d);
                db_map.get_mut(&j.library_id).unwrap()
            }
        };

        let row = match db.get_digest_input_by_id(j.row_id) {
            Ok(v) => v,
            Err(e) => {
                if let Ok(mut rt) = state.digest.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!("读取记录失败：{e}");
                    let _ = app.emit("zys:digest-status", rt.status.clone());
                }
                mon(
                    "fail",
                    "",
                    0,
                    0,
                    "db",
                    &format!("读取记录失败：{e}"),
                    throttle.min_interval_ms,
                );
                continue;
            }
        };
        let Some((
            url,
            title,
            body_text,
            body_json,
            digest_fetched_at,
            digest_status,
            _digest_text,
        )) = row
        else {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message = format!("跳过：记录不存在（id={}）", j.row_id);
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            mon(
                "skip",
                "",
                0,
                0,
                "missing_record",
                &format!("记录不存在：id={}", j.row_id),
                throttle.min_interval_ms,
            );
            continue;
        };

        // Skip already digested unless user explicitly asks to force regenerate.
        if !j.force && !digest_fetched_at.trim().is_empty() && digest_status.trim() == "ok" {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.done += 1;
                rt.status.skipped += 1;
                rt.status.message = format!(
                    "跳过：已生成摘要（{}/{}）",
                    rt.status.done, rt.status.queued
                );
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            mon(
                "skip",
                &title,
                0,
                0,
                "already_ok",
                "已生成摘要",
                throttle.min_interval_ms,
            );
            continue;
        }

        {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.current_title = title.clone();
                rt.status.current_url = url.clone();
                rt.status.message = format!(
                    "生成中（{}）：{}（{}/{}）",
                    provider.name,
                    title,
                    rt.status.done + 1,
                    rt.status.queued
                );
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
        }

        if body_text.trim().is_empty() || body_json.trim().is_empty() {
            let _ = db.set_digest_error(j.row_id, "尚未抓取正文（请先抓取正文再生成摘要）");
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.done += 1;
                rt.status.failed += 1;
                rt.status.message = format!(
                    "失败：未抓取正文（{}/{}）",
                    rt.status.done, rt.status.queued
                );
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            if let Ok(mut lf) = last_failed.lock() {
                *lf = Some((title.clone(), "尚未抓取正文".to_string()));
            }
            mon(
                "fail",
                &title,
                0,
                0,
                "missing_body",
                "尚未抓取正文",
                throttle.min_interval_ms,
            );
            continue;
        }

        let _db_attempt_no = match db.mark_digest_running(j.row_id) {
            Ok(n) => n,
            Err(e) => {
                if let Ok(mut rt) = state.digest.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!(
                        "失败：{} | 标记摘要 running 失败（{}/{}）",
                        title, rt.status.done, rt.status.queued
                    );
                    let _ = app.emit("zys:digest-status", rt.status.clone());
                }
                if let Ok(mut lf) = last_failed.lock() {
                    *lf = Some((title.clone(), format!("标记摘要 running 失败：{e}")));
                }
                mon(
                    "fail",
                    &title,
                    0,
                    0,
                    "db",
                    &format!("标记摘要 running 失败：{e}"),
                    throttle.min_interval_ms,
                );
                continue;
            }
        };

        let msgs: Vec<gemini_fetch::GeminiMessage> = match serde_json::from_str(&body_json) {
            Ok(v) => v,
            Err(e) => {
                let _ = db.set_digest_error(j.row_id, &format!("解析 body_json 失败：{e}"));
                if let Ok(mut rt) = state.digest.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!(
                        "失败：{} | 解析正文失败（{}/{}）",
                        title, rt.status.done, rt.status.queued
                    );
                    let _ = app.emit("zys:digest-status", rt.status.clone());
                }
                if let Ok(mut lf) = last_failed.lock() {
                    *lf = Some((title.clone(), format!("解析 body_json 失败：{e}")));
                }
                mon(
                    "fail",
                    &title,
                    run_attempt_no,
                    0,
                    "bad_body_json",
                    &format!("解析 body_json 失败：{e}"),
                    throttle.min_interval_ms,
                );
                continue;
            }
        };

        // Monitor: task begins (attempt number already allocated).
        mon(
            "start",
            &title,
            run_attempt_no,
            0,
            "",
            "",
            throttle.min_interval_ms,
        );

        let t0 = std::time::Instant::now();
        let mut on_log = |msg: String, min_interval_ms: u32| {
            let elapsed_ms = t0.elapsed().as_millis() as u64;
            mon(
                "step",
                &title,
                run_attempt_no,
                elapsed_ms,
                "log",
                msg.trim(),
                min_interval_ms,
            );
        };
        match digest::summarize_messages_with_provider_with_log(
            &client,
            &provider,
            &mut throttle,
            retries,
            &msgs,
            &mut on_log,
        ) {
            Ok(out) => {
                let elapsed_ms = t0.elapsed().as_millis() as u64;
                let fetched_at = now_iso_utc();
                let keywords = out.keywords.join(", ");
                let source = format!("{}|{}", provider.id, out.source);
                let _ = db.set_digest_success(
                    j.row_id,
                    &fetched_at,
                    &source,
                    &out.digest,
                    &out.one_liner,
                    &keywords,
                );
                if let Ok(mut rt) = state.digest.lock() {
                    rt.status.done += 1;
                    rt.status.ok += 1;
                    rt.status.message = format!(
                        "成功（{}）：{}（{}/{}）",
                        provider.name, title, rt.status.done, rt.status.queued
                    );
                    let _ = app.emit("zys:digest-status", rt.status.clone());
                }
                mon(
                    "ok",
                    &title,
                    run_attempt_no,
                    elapsed_ms,
                    "ok",
                    "",
                    throttle.min_interval_ms,
                );

                // If we've been throttled previously, slowly "probe" back towards the floor.
                if throttle.min_interval_ms > min_interval_floor_ms {
                    let next = ((throttle.min_interval_ms as f64) * 0.97) as u32;
                    throttle.min_interval_ms = next.max(min_interval_floor_ms);
                }
            }
            Err(e) => {
                let elapsed_ms = t0.elapsed().as_millis() as u64;
                // Transient errors (429/timeout/etc.) are common on free tiers.
                // We requeue the job a few times so another provider/worker can take it.
                let transient = is_transient_digest_err(&e);
                let err_class = classify_provider_err(&e);
                let fatal_provider = matches!(
                    err_class.as_str(),
                    "quota_exhausted"
                        | "auth"
                        | "service_not_activated"
                        | "model_not_open"
                        | "not_found(404)"
                ) || e.contains("系统将自动跳过该 Provider")
                    || e.contains("自动跳过该 Provider")
                    || e.contains("跳过该 Provider");

                // Provider-level fatal error: migrate the job to other providers (if any),
                // and disable this worker so it stops consuming jobs.
                if fatal_provider && workers_total > 1 && run_attempt_no < MAX_TRANSIENT_ATTEMPTS {
                    let reason = format!(
                        "已停用 Provider「{}」：{}（任务将迁移到其他 API）",
                        provider.name,
                        short_err(&e, 120)
                    );
                    provider_disabled_reason = Some(reason.clone());

                    let msg = format!(
                        "暂时失败（将迁移/重试 {}/{}）：{} | {}",
                        run_attempt_no,
                        MAX_TRANSIENT_ATTEMPTS,
                        title,
                        short_err(&e, 120)
                    );
                    let _ = db.set_digest_running_error(j.row_id, &msg);
                    if let Ok(mut rt) = state.digest.lock() {
                        rt.status.message = msg;
                        let _ = app.emit("zys:digest-status", rt.status.clone());
                    }
                    if let Ok(mut q) = jobs.lock() {
                        q.push_back(j.clone());
                    }
                    if let Ok(mut lf) = last_failed.lock() {
                        *lf = Some((title.clone(), short_err(&e, 200)));
                    }
                    mon(
                        "retry",
                        &title,
                        run_attempt_no,
                        elapsed_ms,
                        &err_class,
                        &e,
                        throttle.min_interval_ms,
                    );
                    // Also write a monitor step so UI users understand why this provider stops progressing.
                    mon(
                        "step",
                        &title,
                        run_attempt_no,
                        elapsed_ms,
                        "log",
                        &reason,
                        throttle.min_interval_ms,
                    );
                    continue;
                }
                if transient && run_attempt_no < MAX_TRANSIENT_ATTEMPTS {
                    let msg = format!(
                        "暂时失败（将重试 {}/{}）：{} | {}",
                        run_attempt_no,
                        MAX_TRANSIENT_ATTEMPTS,
                        title,
                        short_err(&e, 120)
                    );
                    let _ = db.set_digest_running_error(j.row_id, &msg);
                    if let Ok(mut rt) = state.digest.lock() {
                        rt.status.message = msg;
                        let _ = app.emit("zys:digest-status", rt.status.clone());
                    }
                    if let Ok(mut q) = jobs.lock() {
                        q.push_back(j.clone());
                    }
                    if let Ok(mut lf) = last_failed.lock() {
                        *lf = Some((title.clone(), short_err(&e, 200)));
                    }
                    mon(
                        "retry",
                        &title,
                        run_attempt_no,
                        elapsed_ms,
                        &err_class,
                        &e,
                        throttle.min_interval_ms,
                    );
                    continue;
                }

                let _ = db.set_digest_error(j.row_id, &e);
                if let Ok(mut rt) = state.digest.lock() {
                    rt.status.done += 1;
                    rt.status.failed += 1;
                    rt.status.message = format!(
                        "失败（{}）：{} | {}（{}/{}）",
                        provider.name, title, e, rt.status.done, rt.status.queued
                    );
                    let _ = app.emit("zys:digest-status", rt.status.clone());
                }
                if let Ok(mut lf) = last_failed.lock() {
                    *lf = Some((title.clone(), e.clone()));
                }
                mon(
                    "fail",
                    &title,
                    run_attempt_no,
                    elapsed_ms,
                    &err_class,
                    &e,
                    throttle.min_interval_ms,
                );
            }
        }
    }
}

fn run_digest_worker(
    app: AppHandle,
    jobs: Vec<digest::DigestJob>,
    lib_paths: HashMap<String, String>,
    netcfg: store::NetworkSettings,
    opts: DigestStartOptions,
) {
    let state: tauri::State<AppState> = app.state();

    let (client, prof) = match net::build_client_for_module(&netcfg, net::MODULE_AI_SUMMARIZE) {
        Ok(v) => v,
        Err(e) => {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.running = false;
                rt.status.finished_at = now_iso_utc();
                rt.status.message = format!("初始化网络失败：{e}");
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            return;
        }
    };

    let mut providers = match ai::resolve_summarize_providers(&app, &opts.provider_ids) {
        Ok(v) => v,
        Err(e) => {
            if let Ok(mut rt) = state.digest.lock() {
                rt.status.running = false;
                rt.status.finished_at = now_iso_utc();
                rt.status.message = format!("加载摘要 API 失败：{e}");
                let _ = app.emit("zys:digest-status", rt.status.clone());
            }
            return;
        }
    };

    if providers.is_empty() {
        if let Ok(mut rt) = state.digest.lock() {
            rt.status.running = false;
            rt.status.finished_at = now_iso_utc();
            rt.status.message =
                "未检测到可用摘要 API。请检查：\n- secrets/ai.secrets.local.json（bigmodel.apiKeys / openaiCompat 等）"
                    .to_string();
            let _ = app.emit("zys:digest-status", rt.status.clone());
        }
        return;
    }

    // Apply model overrides (so probe / digest use the same effective model as UI).
    let model_overrides: HashMap<String, String> = (|| {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let cfg = guard.ai_settings().clone();
        let mut m: HashMap<String, String> = HashMap::new();
        for it in &cfg.summarize_model_overrides {
            let pid = it.provider_id.trim();
            let model = it.model.trim();
            if pid.is_empty() || model.is_empty() {
                continue;
            }
            m.insert(pid.to_string(), model.to_string());
        }
        Ok::<_, String>(m)
    })()
    .unwrap_or_default();
    if !model_overrides.is_empty() {
        for p in providers.iter_mut() {
            if let Some(m) = model_overrides.get(p.id.trim()) {
                p.model = m.clone();
            }
        }
    }

    // Best-effort probe: filter out providers that are clearly unusable right now
    // (auth/service-not-activated/404). This avoids a bad provider occupying a worker slot
    // and causing avoidable failures when concurrency is small.
    let mut bad: Vec<(String, String)> = Vec::new();
    let mut ok: Vec<ai::SummarizeProviderSecret> = Vec::new();
    let mut maybe: Vec<ai::SummarizeProviderSecret> = Vec::new();
    for p in providers.into_iter() {
        let mut throttle = digest::ApiThrottle::new(0);
        let t0 = std::time::Instant::now();
        let res = digest::provider_chat_with_purpose(
            &client,
            &p,
            "你是一个助手。只回复一个词：OK",
            "ping",
            &mut throttle,
            0,
            "探测",
        );
        let _ms = t0.elapsed().as_millis() as u64;
        match res {
            Ok(_) => ok.push(p),
            Err(e) => {
                let e2 = e.to_lowercase();
                let is_auth = e2.contains("http 401")
                    || e2.contains("http 403")
                    || e2.contains("unauthorized")
                    || e2.contains("forbidden");
                let is_404 =
                    e2.contains("http 404") || e2.contains("not_found") || e2.contains("not found");
                let is_service = e2.contains("servicenotactivated") || e2.contains("服务未开通");
                // "exceeded your current quota ... billing details" 可能是配额/限流（可等待恢复），不一定是欠费/未开通计费。
                // 探测阶段只把更确定的“欠费/配额耗尽”归为 bad，避免误杀可用 Provider（例如 Gemini 免费层 429）。
                let is_quota = e2.contains("insufficient_quota")
                    || e2.contains("insufficient quota")
                    || e2.contains("余额不足")
                    || e2.contains("配额不足")
                    || e2.contains("配额耗尽")
                    || e2.contains("额度不足")
                    || e2.contains("账号欠费")
                    || e2.contains("欠费");
                if is_auth || is_404 || is_service || is_quota {
                    bad.push((p.id.clone(), e.chars().take(120).collect()));
                } else {
                    // 429/timeout/etc: treat as transient, keep it (it may work after backoff / different network).
                    maybe.push(p);
                }
            }
        }
    }
    let mut providers: Vec<ai::SummarizeProviderSecret> = Vec::new();
    providers.extend(ok);
    providers.extend(maybe);

    if providers.is_empty() {
        if let Ok(mut rt) = state.digest.lock() {
            rt.status.running = false;
            rt.status.finished_at = now_iso_utc();
            let mut msg = "没有可用摘要 API（探测全部失败）。".to_string();
            if !bad.is_empty() {
                let head = bad
                    .iter()
                    .take(3)
                    .map(|(id, e)| format!("{id}({e})"))
                    .collect::<Vec<String>>()
                    .join("；");
                msg = format!("{msg}\n示例：{head}");
            }
            rt.status.message = msg;
            let _ = app.emit("zys:digest-status", rt.status.clone());
        }
        return;
    }

    // Concurrency: user preference (0 => auto) + network profile cap + provider pool size.
    let mut conc = opts.max_concurrency;
    if conc == 0 {
        conc = providers.len() as u32;
    }
    conc = conc.max(1);
    conc = conc.min(prof.max_concurrency.max(1));
    conc = conc.min(providers.len() as u32).max(1);

    // Retries: respect user profile (default=2). Too many retries + backoff may look like "卡死".
    let retries = prof.retries.min(8);
    let floor_min_interval_ms = prof.min_interval_ms.max(1200);

    // Load persisted auto-tuning policy + values (best-effort).
    // - tuned value is per-providerId (which is also per-key for BigModel/Gemini/Cloudflare pools)
    // - allowlist non-empty => only those providers participate in "remembered tuning"
    let (tuned, auto_tune_enabled, auto_tune_allow): (HashMap<String, u32>, bool, HashSet<String>) =
        (|| {
            let guard = state
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            let cfg = guard.ai_settings().clone();
            let enabled = cfg.summarize_auto_tune_enabled;
            let mut allow: HashSet<String> = HashSet::new();
            for raw in cfg.summarize_auto_tune_provider_ids {
                let id = raw.trim().to_string();
                if !id.is_empty() {
                    allow.insert(id);
                }
            }
            let mut m: HashMap<String, u32> = HashMap::new();
            if enabled {
                for it in &cfg.summarize_tuning {
                    let id = it.provider_id.trim();
                    if id.is_empty() {
                        continue;
                    }
                    if !allow.is_empty() && !allow.contains(id) {
                        continue;
                    }
                    m.insert(id.to_string(), it.min_interval_ms.max(1));
                }
            }
            Ok::<_, String>((m, enabled, allow))
        })()
        .unwrap_or((HashMap::new(), true, HashSet::new()));

    if let Ok(mut rt) = state.digest.lock() {
        if rt.status.running {
            let mut msg = format!(
                "开始生成摘要…（网络：{}；API：{}；并发：{}）",
                prof.name.trim(),
                providers.len(),
                conc
            );
            if !bad.is_empty() {
                let head = bad
                    .iter()
                    .take(3)
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<String>>()
                    .join("、");
                msg = format!("{msg} | 已跳过不可用 Provider：{head}");
            }
            rt.status.message = msg;
            let _ = app.emit("zys:digest-status", rt.status.clone());
        }
    }

    let queue: Arc<Mutex<VecDeque<digest::DigestJob>>> = Arc::new(Mutex::new(VecDeque::from(jobs)));
    let run_attempts: Arc<Mutex<HashMap<String, u32>>> = Arc::new(Mutex::new(HashMap::new()));
    let last_failed: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
    let tuned_out: Arc<Mutex<HashMap<String, u32>>> = Arc::new(Mutex::new(HashMap::new()));

    let mut handles: Vec<std::thread::JoinHandle<()>> = Vec::new();
    for idx in 0..(conc as usize) {
        let app2 = app.clone();
        let client2 = client.clone();
        let provider = providers[idx].clone();
        let pid = provider.id.trim().to_string();
        let allow_tune = auto_tune_enabled
            && (auto_tune_allow.is_empty() || auto_tune_allow.contains(pid.trim()));
        let start_interval_ms = if allow_tune {
            tuned
                .get(pid.trim())
                .copied()
                .unwrap_or(0)
                .max(floor_min_interval_ms)
        } else {
            floor_min_interval_ms
        };
        let jobs2 = queue.clone();
        let run_attempts2 = run_attempts.clone();
        let lib_paths2 = lib_paths.clone();
        let last_failed2 = last_failed.clone();
        let tuned_out2 = tuned_out.clone();

        handles.push(std::thread::spawn(move || {
            run_digest_worker_thread(
                app2,
                client2,
                provider,
                conc,
                jobs2,
                run_attempts2,
                lib_paths2,
                last_failed2,
                retries,
                floor_min_interval_ms,
                start_interval_ms,
                allow_tune,
                tuned_out2,
            );
        }));
    }
    for h in handles {
        let _ = h.join();
    }

    // Persist updated tuning (best-effort).
    // Note: runtime backoff is always enabled; this persistence is the "remembered tuning" part.
    if auto_tune_enabled {
        if let Ok(m) = tuned_out.lock() {
            if !m.is_empty() {
                if let Ok(mut guard) = state.store.lock() {
                    let mut ai_cfg = guard.ai_settings().clone();
                    let now = now_iso_utc();
                    for (pid, ms) in m.iter() {
                        let pid = pid.trim();
                        if pid.is_empty() {
                            continue;
                        }
                        if !auto_tune_allow.is_empty() && !auto_tune_allow.contains(pid) {
                            continue;
                        }
                        let ms = (*ms).max(1);
                        if let Some(it) = ai_cfg
                            .summarize_tuning
                            .iter_mut()
                            .find(|x| x.provider_id.trim() == pid)
                        {
                            it.min_interval_ms = ms;
                            it.updated_at = now.clone();
                        } else {
                            ai_cfg.summarize_tuning.push(store::AiSummarizeTuning {
                                provider_id: pid.to_string(),
                                min_interval_ms: ms,
                                updated_at: now.clone(),
                            });
                        }
                    }
                    guard.set_ai_settings(ai_cfg);
                    let _ = save_store(&app, &guard);
                }
            }
        }
    }

    if let Ok(mut rt) = state.digest.lock() {
        let stopped = rt.stop;
        rt.status.running = false;
        rt.status.finished_at = now_iso_utc();
        rt.status.current_title = "".to_string();
        rt.status.current_url = "".to_string();
        let mut msg = if stopped {
            format!(
                "已停止：ok={} failed={} skipped={}",
                rt.status.ok, rt.status.failed, rt.status.skipped
            )
        } else {
            format!(
                "完成：ok={} failed={} skipped={}",
                rt.status.ok, rt.status.failed, rt.status.skipped
            )
        };
        if rt.status.failed > 0 {
            if let Ok(mut lf) = last_failed.lock() {
                if let Some((t, e)) = lf.take() {
                    msg = format!("{msg} | 最近失败：{t} | {e}");
                }
            }
        }
        rt.status.message = msg;
        let _ = app.emit("zys:digest-status", rt.status.clone());
    };
}

#[tauri::command]
async fn license_fetch_json(
    _app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: LicenseFetchRequest,
) -> Result<serde_json::Value, String> {
    let base_url = req.base_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() {
        return Err("baseUrl 不能为空".to_string());
    }
    if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
        return Err("baseUrl 必须以 http:// 或 https:// 开头".to_string());
    }

    let path = req.path.trim();
    if path.is_empty() {
        return Err("path 不能为空".to_string());
    }
    let path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };

    let method = req.method.trim().to_uppercase();
    if method != "GET" && method != "POST" {
        return Err("method 仅支持 GET/POST".to_string());
    }

    let net_cfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.network_settings().clone()
    };

    // Run blocking network request off the UI thread (prevents macOS beachball).
    // NOTE: reqwest::blocking is kept for now; we isolate it via spawn_blocking.
    let license_key = req.license_key.clone();
    let admin_key = req.admin_key.clone();
    let body = req.body.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (client, prof) =
            net::build_client_for_module(&net_cfg, net::MODULE_LICENSE_BACKEND)?;
        let url = format!("{base_url}{path}");

        let mut rb = if method == "GET" {
            client.get(&url)
        } else {
            client.post(&url)
        };

        if let Some(k) = license_key.as_ref() {
            let v = k.trim();
            if !v.is_empty() {
                rb = rb.header("x-license-key", v);
            }
        }
        if let Some(k) = admin_key.as_ref() {
            let v = k.trim();
            if !v.is_empty() {
                rb = rb.header("x-admin-key", v);
            }
        }
        if let Some(body) = body.as_ref() {
            rb = rb.json(body);
        }

        let resp = rb
            .send()
            .map_err(|e| format!("请求失败：{e}（profile={})", prof.name))?;
        let status = resp.status();

        // Parse JSON (backend always returns JSON for API endpoints; keep a safe fallback anyway).
        let text = resp
            .text()
            .map_err(|e| format!("读取响应失败：{e}（profile={})", prof.name))?;
        let json: serde_json::Value = serde_json::from_str(&text).unwrap_or_else(|_| {
            serde_json::json!({
                "raw": text
            })
        });

        if status.is_success() {
            return Ok(json);
        }

        // Match frontend error formatting: "error | meta=..."
        let mut err_msg = json
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));

        // If backend returned non-JSON (e.g. Cloudflare/proxy HTML page), show a short raw preview to aid debugging.
        if err_msg.starts_with("HTTP ") {
            if let Some(raw) = json.get("raw").and_then(|v| v.as_str()) {
                let t = raw.trim();
                if !t.is_empty() {
                    let mut preview = t
                        .replace('\r', " ")
                        .replace('\n', " ")
                        .replace('\t', " ");
                    // Collapse whitespace and keep it short.
                    preview = preview
                        .split_whitespace()
                        .collect::<Vec<&str>>()
                        .join(" ");
                    if preview.len() > 160 {
                        preview.truncate(160);
                        preview.push_str("...");
                    }
                    err_msg = format!("{err_msg} | raw={preview}");
                }
            }
        }

        let meta = json.get("meta");
        if let Some(meta) = meta {
            return Err(format!("{err_msg} | meta={meta}（profile={}）", prof.name));
        }
        Err(format!("{err_msg}（profile={}）", prof.name))
    })
    .await
    .map_err(|e| format!("请求任务失败：{e}"))?
}

// Universe offline caches (V1):
// - common_cache: per-library “raw features” cache for fast recombination (keywords/tags/metadata; later vectors).
// - scene_cache: per-selection final scene (nodes/edges) for offline rendering.

const UNIVERSE_SCENE_LIMIT_DEFAULT: u32 = 2000;
const UNIVERSE_TOPICS_STRATEGY_DEFAULT: &str = "keywords_plus_tags";
const UNIVERSE_TAG_TOPIC_WEIGHT_DEFAULT: f64 = 0.7;
const UNIVERSE_TAG_TOPIC_MAX_DEFAULT: u32 = 8;
const UNIVERSE_LAYOUT_MODE_DEFAULT: &str = "split"; // "split" | "mix"

fn quantize_3(v: f64) -> f64 {
    // Keep cache keys stable across float representations.
    (v * 1000.0).round() / 1000.0
}

fn universe_scene_build_key(
    limit: u32,
    topics_strategy: &str,
    tag_topic_weight: f64,
    tag_topic_max: u32,
    layout_mode: &str,
) -> String {
    let lim = limit.max(10).min(200_000);
    let ts = {
        let t = topics_strategy.trim();
        if t.is_empty() {
            UNIVERSE_TOPICS_STRATEGY_DEFAULT
        } else {
            t
        }
    };
    let w = quantize_3(tag_topic_weight.clamp(0.0, 5.0));
    let tm = tag_topic_max.clamp(0, 30);
    let lm = match layout_mode.trim() {
        "mix" => "mix",
        "split" => "split",
        _ => UNIVERSE_LAYOUT_MODE_DEFAULT,
    };
    // Include a tiny algo id so future algorithm changes won't collide.
    format!(
        "v1|algo=topics_v1_filament|limit={lim}|topicsStrategy={ts}|tagTopicWeight={w:.3}|tagTopicMax={tm}|layoutMode={lm}"
    )
}

struct UniverseBuildThrottle {
    // Target CPU duty in terms of active compute time per 1s window (single-threaded).
    // 0 = disabled, 1000 = 100% of one core.
    budget_ms_per_sec: u32,
    check_every: usize,
    since_check: usize,
    window_start: std::time::Instant,
    last_tick: std::time::Instant,
    active_ms: u32,
    adaptive_cpu: Option<UniverseAdaptiveCpuThrottle>,
}

impl UniverseBuildThrottle {
    fn new(budget_ms_per_sec: u32, check_every: usize) -> Self {
        let now = std::time::Instant::now();
        Self {
            budget_ms_per_sec: budget_ms_per_sec.min(1000),
            check_every: check_every.max(1).min(10_000),
            since_check: 0,
            window_start: now,
            last_tick: now,
            active_ms: 0,
            adaptive_cpu: None,
        }
    }

    fn enabled(&self) -> bool {
        self.budget_ms_per_sec > 0 && self.budget_ms_per_sec < 1000
    }

    fn set_adaptive_cpu(
        &mut self,
        max_pct: u32,
        hysteresis_pct: u32,
        check_every_ms: u32,
        sleep_slice_ms: u32,
    ) {
        let max_pct = max_pct.min(100);
        if max_pct == 0 || max_pct >= 100 {
            self.adaptive_cpu = None;
            return;
        }
        self.adaptive_cpu = Some(UniverseAdaptiveCpuThrottle::new(
            max_pct,
            hysteresis_pct,
            check_every_ms,
            sleep_slice_ms,
        ));
    }

    fn note_work(&mut self, units: usize) {
        if !self.enabled() {
            return;
        }
        self.since_check = self.since_check.saturating_add(units);
        if self.since_check < self.check_every {
            return;
        }
        self.since_check = 0;
        self.tick();
    }

    fn tick(&mut self) {
        if !self.enabled() {
            return;
        }
        let now = std::time::Instant::now();
        let dt = now.duration_since(self.last_tick).as_millis() as u32;
        self.last_tick = now;
        self.active_ms = self.active_ms.saturating_add(dt);

        let elapsed = now.duration_since(self.window_start).as_millis() as u32;
        if elapsed >= 1000 {
            // New window; don't sleep.
            self.window_start = now;
            self.active_ms = 0;
            return;
        }

        if self.active_ms >= self.budget_ms_per_sec {
            let sleep_ms = 1000u32.saturating_sub(elapsed);
            if sleep_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(sleep_ms as u64));
            }
            let now2 = std::time::Instant::now();
            self.window_start = now2;
            self.last_tick = now2;
            self.active_ms = 0;
        }
    }

    fn maybe_pause(&mut self, should_stop: &dyn Fn() -> bool) -> Result<(), String> {
        let Some(mut ad) = self.adaptive_cpu.take() else {
            return Ok(());
        };
        let out = ad.maybe_pause(self, should_stop);
        self.adaptive_cpu = Some(ad);
        out
    }
}

struct UniverseAdaptiveCpuThrottle {
    // Pause build when any single CPU core usage exceeds `max_pct`.
    max_pct: u32,
    resume_pct: u32,
    check_every_ms: u32,
    sleep_slice_ms: u32,
    last_check: std::time::Instant,
    paused: bool,
    sys: System,
}

impl UniverseAdaptiveCpuThrottle {
    fn new(max_pct: u32, hysteresis_pct: u32, check_every_ms: u32, sleep_slice_ms: u32) -> Self {
        let max_pct = max_pct.min(100);
        let hysteresis_pct = hysteresis_pct.min(30);
        let resume_pct = max_pct.saturating_sub(hysteresis_pct).min(max_pct);
        let check_every_ms = check_every_ms.clamp(80, 10_000);
        let sleep_slice_ms = sleep_slice_ms.clamp(20, 2000);
        let mut sys = System::new();
        // Prime the internal deltas; the first read can be 0 if refresh interval is too short.
        sys.refresh_cpu();
        let now = std::time::Instant::now();
        Self {
            max_pct,
            resume_pct,
            check_every_ms,
            sleep_slice_ms,
            last_check: now,
            paused: false,
            sys,
        }
    }

    fn max_core_pct(&mut self) -> u32 {
        self.sys.refresh_cpu();
        let mut max_u = 0.0f32;
        for c in self.sys.cpus() {
            let u = c.cpu_usage();
            if u > max_u {
                max_u = u;
            }
        }
        max_u.round().clamp(0.0, 100.0) as u32
    }

    fn maybe_pause(
        &mut self,
        throttle: &mut UniverseBuildThrottle,
        should_stop: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        // Only check periodically (sysinfo sampling is not free).
        let now = std::time::Instant::now();
        let since = now.duration_since(self.last_check).as_millis() as u32;
        if since < self.check_every_ms {
            return Ok(());
        }
        self.last_check = now;

        let cpu = self.max_core_pct();
        if !self.paused {
            if cpu < self.max_pct {
                return Ok(());
            }
            self.paused = true;
        } else if cpu <= self.resume_pct {
            self.paused = false;
            return Ok(());
        }

        // Paused: sleep in small slices so cancel is responsive.
        loop {
            if should_stop() {
                return Err("已取消".to_string());
            }

            std::thread::sleep(std::time::Duration::from_millis(self.sleep_slice_ms as u64));

            let now2 = std::time::Instant::now();
            // Don't let budget throttling treat our sleep as "active compute time".
            throttle.last_tick = now2;
            let elapsed = now2.duration_since(throttle.window_start).as_millis() as u32;
            if elapsed >= 1000 {
                throttle.window_start = now2;
                throttle.active_ms = 0;
            }

            let cpu2 = self.max_core_pct();
            if cpu2 <= self.resume_pct {
                self.paused = false;
                self.last_check = now2;
                break;
            }
        }

        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UniverseCommonCacheV1 {
    kind: String, // "common_cache"
    version: u32, // 1
    saved_at: String,
    library_id: String,
    // How many items were cached for this library (list_recent limit).
    limit: u32,
    items: Vec<UniverseCommonCacheItemV1>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UniverseCommonCacheItemV1 {
    // SQLite row id.
    id: i64,
    url: String,
    favorite: bool,
    created_text: String,
    scraped_at: String,
    // Split forms (ready for multiple “topics策略”组合).
    tags: Vec<String>,
    keywords: Vec<String>,
}

fn universe_common_cache_load_if_fresh(
    app: &AppHandle,
    lib: &store::LibraryInfo,
    needed: usize,
) -> Result<Option<UniverseCommonCacheV1>, String> {
    let path = universe_common_cache_path(app, &lib.id)?;
    if !path.exists() {
        return Ok(None);
    }

    // If the underlying SQLite file has been modified after cache, treat as stale.
    let cache_ms = file_mtime_ms(&path).unwrap_or(u64::MAX);
    let db_ms = file_mtime_ms(Path::new(&lib.path)).unwrap_or(0);
    if cache_ms < db_ms {
        return Ok(None);
    }

    let text =
        std::fs::read_to_string(&path).map_err(|e| format!("读取 common_cache 失败：{e}"))?;
    let cache: UniverseCommonCacheV1 =
        serde_json::from_str(&text).map_err(|e| format!("解析 common_cache 失败：{e}"))?;
    if cache.kind != "common_cache" || cache.version != 1 || cache.library_id != lib.id {
        return Ok(None);
    }
    if cache.items.len() < needed {
        return Ok(None);
    }
    Ok(Some(cache))
}

fn universe_common_cache_build_for_library(
    app: &AppHandle,
    state: &tauri::State<AppState>,
    lib: &store::LibraryInfo,
    limit: usize,
    throttle: &mut UniverseBuildThrottle,
    should_stop: &dyn Fn() -> bool,
) -> Result<UniverseCommonCacheV1, String> {
    let limit = limit.max(10).min(200_000);
    let db = open_db_ensured(state, Path::new(&lib.path))?;
    let rows = db.list_recent(limit, false)?;

    // Cache enough raw tokens so future “topics策略”切换不需要重新扫 DB。
    let mut items: Vec<UniverseCommonCacheItemV1> = Vec::with_capacity(rows.len());
    for r in rows.into_iter() {
        if should_stop() {
            return Err("已取消".to_string());
        }
        items.push(UniverseCommonCacheItemV1 {
            id: r.id,
            url: r.url,
            favorite: r.favorite,
            created_text: r.created_text,
            scraped_at: r.scraped_at,
            tags: split_keywords_max(&r.tags, 64),
            keywords: split_keywords_max(&r.digest_keywords, 32),
        });
        throttle.note_work(1);
        throttle.maybe_pause(should_stop)?;
    }

    let saved_at = now_iso_utc();
    let cache = UniverseCommonCacheV1 {
        kind: "common_cache".to_string(),
        version: 1,
        saved_at,
        library_id: lib.id.clone(),
        limit: limit as u32,
        items,
    };

    let path = universe_common_cache_path(app, &lib.id)?;
    ensure_parent_dir(&path)?;
    let text =
        serde_json::to_string(&cache).map_err(|e| format!("序列化 common_cache 失败：{e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("写入 common_cache 失败：{e}"))?;
    Ok(cache)
}

fn universe_common_cache_items_for_library(
    app: &AppHandle,
    state: &tauri::State<AppState>,
    lib: &store::LibraryInfo,
    needed: usize,
    throttle: &mut UniverseBuildThrottle,
    should_stop: &dyn Fn() -> bool,
) -> Result<Vec<UniverseCommonCacheItemV1>, String> {
    if needed == 0 {
        return Ok(Vec::new());
    }
    if let Some(cache) = universe_common_cache_load_if_fresh(app, lib, needed)? {
        return Ok(cache.items.into_iter().take(needed).collect());
    }
    let cache =
        universe_common_cache_build_for_library(app, state, lib, needed, throttle, should_stop)?;
    Ok(cache.items.into_iter().take(needed).collect())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UniverseSceneCacheReq {
    library_ids: Vec<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    topics_strategy: Option<String>,
    #[serde(default)]
    tag_topic_weight: Option<f64>,
    #[serde(default)]
    tag_topic_max: Option<u32>,
    #[serde(default)]
    layout_mode: Option<String>, // "split" | "mix"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UniverseSceneCacheWriteDemoReq {
    library_ids: Vec<String>,
    node_count: u32,
}

struct Mulberry32 {
    t: u32,
}

impl Mulberry32 {
    fn new(seed: u32) -> Self {
        Self { t: seed }
    }

    fn next_f64(&mut self) -> f64 {
        // Ported from the TS demo: fast deterministic RNG for visuals.
        self.t = self.t.wrapping_add(0x6d2b79f5);
        let mut x = self.t;
        x = (x ^ (x >> 15)).wrapping_mul(x | 1);
        x ^= x.wrapping_add((x ^ (x >> 7)).wrapping_mul(x | 61));
        let out = x ^ (x >> 14);
        (out as f64) / 4294967296.0
    }
}

fn gaussian(rng: &mut Mulberry32) -> f64 {
    // Box-Muller.
    let mut u = 0.0;
    let mut v = 0.0;
    while u == 0.0 {
        u = rng.next_f64();
    }
    while v == 0.0 {
        v = rng.next_f64();
    }
    (-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()
}

#[tauri::command]
fn universe_scene_cache_get(
    app: AppHandle,
    req: UniverseSceneCacheReq,
) -> Result<Option<serde_json::Value>, String> {
    let state2: tauri::State<AppState> = app.state();
    let ids = normalize_id_list(req.library_ids);
    if ids.is_empty() {
        return Ok(None);
    }
    let limit = req
        .limit
        .unwrap_or(UNIVERSE_SCENE_LIMIT_DEFAULT)
        .max(10)
        .min(200_000);
    let topics_strategy = req
        .topics_strategy
        .unwrap_or_else(|| UNIVERSE_TOPICS_STRATEGY_DEFAULT.to_string());
    let tag_topic_weight = quantize_3(
        req.tag_topic_weight
            .unwrap_or(UNIVERSE_TAG_TOPIC_WEIGHT_DEFAULT)
            .clamp(0.0, 5.0),
    );
    let tag_topic_max = req
        .tag_topic_max
        .unwrap_or(UNIVERSE_TAG_TOPIC_MAX_DEFAULT)
        .clamp(0, 30);
    let layout_mode = req
        .layout_mode
        .unwrap_or_else(|| UNIVERSE_LAYOUT_MODE_DEFAULT.to_string());
    let build_key = universe_scene_build_key(
        limit,
        &topics_strategy,
        tag_topic_weight,
        tag_topic_max,
        &layout_mode,
    );

    let path = universe_scene_cache_path(&app, &ids, &build_key)?;
    let mut json: Option<serde_json::Value> = None;

    if path.exists() {
        // If any underlying SQLite file is newer than the cache file, treat cache as stale.
        let cache_ms = file_mtime_ms(&path).unwrap_or(u64::MAX);
        {
            let guard = state2
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            for id in &ids {
                let Some(lib) = guard.find_library(id) else {
                    return Ok(None);
                };
                let db_ms = file_mtime_ms(Path::new(&lib.path)).unwrap_or(0);
                if cache_ms < db_ms {
                    return Ok(None);
                }
            }
        }
        let text =
            std::fs::read_to_string(&path).map_err(|e| format!("读取 scene_cache 失败：{e}"))?;
        let v: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("解析 scene_cache 失败：{e}"))?;
        json = Some(v);
    } else {
        // Backward compatibility: old cache naming didn't include build params.
        // Only accept legacy caches for the default build parameters, then migrate to the new file name.
        let is_default = limit == UNIVERSE_SCENE_LIMIT_DEFAULT
            && topics_strategy.trim() == UNIVERSE_TOPICS_STRATEGY_DEFAULT
            && tag_topic_weight == UNIVERSE_TAG_TOPIC_WEIGHT_DEFAULT
            && tag_topic_max == UNIVERSE_TAG_TOPIC_MAX_DEFAULT;
        if is_default {
            let legacy = universe_scene_cache_path_legacy(&app, &ids)?;
            if legacy.exists() {
                let cache_ms = file_mtime_ms(&legacy).unwrap_or(u64::MAX);
                {
                    let guard = state2
                        .store
                        .lock()
                        .map_err(|_| "store lock poisoned".to_string())?;
                    for id in &ids {
                        let Some(lib) = guard.find_library(id) else {
                            return Ok(None);
                        };
                        let db_ms = file_mtime_ms(Path::new(&lib.path)).unwrap_or(0);
                        if cache_ms < db_ms {
                            return Ok(None);
                        }
                    }
                }
                let text = std::fs::read_to_string(&legacy)
                    .map_err(|e| format!("读取 scene_cache(legacy) 失败：{e}"))?;
                let mut v: serde_json::Value = serde_json::from_str(&text)
                    .map_err(|e| format!("解析 scene_cache(legacy) 失败：{e}"))?;

                // Best-effort migrate: attach build info and write to new path.
                if let Some(obj) = v.as_object_mut() {
                    if !obj.contains_key("build") {
                        obj.insert(
                            "build".to_string(),
                            serde_json::json!({
                                "limit": limit,
                                "topicsStrategy": topics_strategy.trim(),
                                "tagTopicWeight": tag_topic_weight,
                                "tagTopicMax": tag_topic_max,
                                "layoutMode": layout_mode.trim(),
                                "source": "legacy_migrated",
                            }),
                        );
                    }
                }
                ensure_parent_dir(&path)?;
                let text2 = serde_json::to_string(&v)
                    .map_err(|e| format!("序列化 scene_cache(migrated) 失败：{e}"))?;
                let _ = std::fs::write(&path, text2);
                json = Some(v);
            }
        }
    }

    let Some(json) = json else {
        return Ok(None);
    };

    // Best-effort validation: ignore unknown formats silently.
    if json.get("kind").and_then(|v| v.as_str()) != Some("scene_cache") {
        return Ok(None);
    }
    if json.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return Ok(None);
    }
    Ok(Some(json))
}

#[tauri::command]
fn universe_scene_cache_write_demo(
    app: AppHandle,
    req: UniverseSceneCacheWriteDemoReq,
) -> Result<serde_json::Value, String> {
    let ids = normalize_id_list(req.library_ids);
    if ids.is_empty() {
        return Err("libraryIds 不能为空".to_string());
    }
    let node_count = req.node_count.max(10).min(200_000);

    let saved_at = now_iso_utc();
    let built_at = saved_at.clone();
    let limit = node_count;
    let topics_strategy = UNIVERSE_TOPICS_STRATEGY_DEFAULT;
    let tag_topic_weight = UNIVERSE_TAG_TOPIC_WEIGHT_DEFAULT;
    let tag_topic_max = UNIVERSE_TAG_TOPIC_MAX_DEFAULT;
    let layout_mode = UNIVERSE_LAYOUT_MODE_DEFAULT;
    let build_key = universe_scene_build_key(
        limit,
        topics_strategy,
        tag_topic_weight,
        tag_topic_max,
        layout_mode,
    );
    let path = universe_scene_cache_path(&app, &ids, &build_key)?;

    let mut rng = Mulberry32::new(20260204);
    let centers: Vec<(f64, f64, f64)> = (0..ids.len())
        .map(|i| {
            let x = (i as f64 - (ids.len().saturating_sub(1) as f64) / 2.0) * 90.0;
            (x, 0.0, 0.0)
        })
        .collect();

    let per_lib = node_count / (ids.len() as u32);
    let mut remain = node_count - per_lib * (ids.len() as u32);

    let mut nodes: Vec<serde_json::Value> = Vec::with_capacity(node_count as usize);
    for (idx, lib_id) in ids.iter().enumerate() {
        let mut n = per_lib;
        if remain > 0 {
            n += 1;
            remain -= 1;
        }
        let (cx, cy, cz) = centers[idx];
        for j in 0..n {
            let x = cx + gaussian(&mut rng) * 62.0;
            let y = cy + gaussian(&mut rng) * 26.0;
            let z = cz + gaussian(&mut rng) * 62.0;

            let k = 1 + (rng.next_f64() * 8.0).floor() as u32;
            let mut topics: Vec<serde_json::Value> = Vec::with_capacity(k as usize);
            for t in 0..k {
                // Intentionally unnormalized, so the renderer must normalize on read.
                let w = rng.next_f64().powf(2.2) * 10.0 + 0.05;
                topics.push(serde_json::json!({ "key": format!("t{}", t), "weight": w }));
            }

            let weight = 0.2 + 0.8 * rng.next_f64().powf(0.65);
            nodes.push(serde_json::json!({
                "id": format!("{}:{}", lib_id, j),
                "pos": [x, y, z],
                "group": format!("lib:{}", lib_id),
                "libraryId": lib_id,
                "weight": weight,
                "topics": topics,
            }));
        }
    }

    let cache = serde_json::json!({
        "kind": "scene_cache",
        "version": 1,
        "savedAt": saved_at,
        "build": {
            "limit": limit,
            "topicsStrategy": topics_strategy,
            "tagTopicWeight": tag_topic_weight,
            "tagTopicMax": tag_topic_max,
            "layoutMode": layout_mode,
            "source": "demo",
        },
        "scene": {
            "meta": {
                "version": 1,
                "builtAt": built_at,
                "libraryIds": ids,
            },
            "nodes": nodes,
        }
    });

    ensure_parent_dir(&path)?;
    let text =
        serde_json::to_string(&cache).map_err(|e| format!("序列化 scene_cache 失败：{e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("写入 scene_cache 失败：{e}"))?;

    Ok(cache)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UniverseSceneCacheBuildFromLibrariesReq {
    library_ids: Vec<String>,
    // Total node limit (will be split across libraries).
    limit: u32,
    #[serde(default)]
    topics_strategy: Option<String>,
    #[serde(default)]
    tag_topic_weight: Option<f64>,
    #[serde(default)]
    tag_topic_max: Option<u32>,
    #[serde(default)]
    layout_mode: Option<String>, // "split" | "mix"
    // Gentle CPU throttle for background build (0 = disabled, 1000 = 100% of one core).
    #[serde(default)]
    throttle_budget_ms_per_sec: Option<u32>,
    // How many items between throttle checks (smaller => more responsive throttling).
    #[serde(default)]
    throttle_check_every: Option<u32>,
    // Adaptive pause: when any CPU core usage exceeds this percentage, pause (0 = disabled).
    #[serde(default)]
    adaptive_cpu_max_pct: Option<u32>,
    // Resume when usage goes below (maxPct - hysteresisPct).
    #[serde(default)]
    adaptive_cpu_hysteresis_pct: Option<u32>,
    // How often to sample CPU usage.
    #[serde(default)]
    adaptive_cpu_check_every_ms: Option<u32>,
    // Sleep slice while paused (smaller => more responsive cancel).
    #[serde(default)]
    adaptive_cpu_sleep_slice_ms: Option<u32>,
}

fn split_keywords_max(raw: &str, max: usize) -> Vec<String> {
    let max = max.max(1).min(256);
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for part in raw.split(|ch: char| {
        matches!(
            ch,
            ',' | '，' | ';' | '；' | '、' | '|' | '/' | '\\' | '\n' | '\t' | '\r'
        )
    }) {
        let s = part.trim();
        if s.is_empty() {
            continue;
        }
        let key = s.to_string();
        if seen.contains(&key) {
            continue;
        }
        seen.insert(key.clone());
        out.push(key);
        if out.len() >= max {
            break;
        }
    }
    out
}

fn entropy01_from_weights(weights: &[f64]) -> f64 {
    if weights.len() <= 1 {
        return 0.0;
    }
    let mut sum = 0.0;
    for &w0 in weights {
        if w0.is_finite() && w0 > 0.0 {
            sum += w0;
        }
    }
    if sum <= 0.0 {
        return 0.0;
    }
    let mut h = 0.0;
    for &w0 in weights {
        let w = if w0.is_finite() && w0 > 0.0 { w0 } else { 0.0 };
        if w <= 0.0 {
            continue;
        }
        let p = w / sum;
        h -= p * p.ln();
    }
    let k = weights.len() as f64;
    let hmax = k.ln();
    if hmax <= 0.0 {
        return 0.0;
    }
    (h / hmax).clamp(0.0, 1.0)
}

fn topic_center_cached(
    cache: &mut HashMap<String, (f64, f64, f64)>,
    topic: &str,
) -> (f64, f64, f64) {
    if let Some(v) = cache.get(topic) {
        return *v;
    }
    let mut h = sha2::Sha256::new();
    h.update(topic.as_bytes());
    let bytes = h.finalize();
    let u0 = u64::from_le_bytes(bytes[0..8].try_into().unwrap_or([0u8; 8]));
    let u1 = u64::from_le_bytes(bytes[8..16].try_into().unwrap_or([0u8; 8]));
    let u2 = u64::from_le_bytes(bytes[16..24].try_into().unwrap_or([0u8; 8]));
    let a = (u0 as f64) / (u64::MAX as f64);
    let b = (u1 as f64) / (u64::MAX as f64);
    let c = (u2 as f64) / (u64::MAX as f64);
    let theta = a * std::f64::consts::PI * 2.0;
    let phi = b * std::f64::consts::PI * 2.0;
    let r = 60.0 + c * 140.0;
    let x = theta.cos() * r;
    let z = theta.sin() * r;
    let y = phi.cos() * 18.0 + phi.sin() * 10.0;
    let v = (x, y, z);
    cache.insert(topic.to_string(), v);
    v
}

#[derive(Clone, Copy, Debug)]
struct UniverseV3 {
    x: f64,
    y: f64,
    z: f64,
}

impl UniverseV3 {
    fn add(self, b: UniverseV3) -> UniverseV3 {
        UniverseV3 {
            x: self.x + b.x,
            y: self.y + b.y,
            z: self.z + b.z,
        }
    }

    fn sub(self, b: UniverseV3) -> UniverseV3 {
        UniverseV3 {
            x: self.x - b.x,
            y: self.y - b.y,
            z: self.z - b.z,
        }
    }

    fn mul(self, k: f64) -> UniverseV3 {
        UniverseV3 {
            x: self.x * k,
            y: self.y * k,
            z: self.z * k,
        }
    }

    fn len(self) -> f64 {
        (self.x * self.x + self.y * self.y + self.z * self.z).sqrt()
    }

    fn norm(self) -> UniverseV3 {
        let l = self.len();
        if l <= 1e-9 {
            UniverseV3 {
                x: 1.0,
                y: 0.0,
                z: 0.0,
            }
        } else {
            self.mul(1.0 / l)
        }
    }
}

fn universe_v3_lerp(a: UniverseV3, b: UniverseV3, t: f64) -> UniverseV3 {
    let tt = t.clamp(0.0, 1.0);
    UniverseV3 {
        x: a.x + (b.x - a.x) * tt,
        y: a.y + (b.y - a.y) * tt,
        z: a.z + (b.z - a.z) * tt,
    }
}

fn universe_hash_u32(s: &str) -> u32 {
    let mut h = sha2::Sha256::new();
    h.update(s.as_bytes());
    let b = h.finalize();
    u32::from_le_bytes(b[0..4].try_into().unwrap_or([0u8; 4]))
}

fn universe_sample_polyline(pts: &[UniverseV3], t: f64) -> UniverseV3 {
    if pts.is_empty() {
        return UniverseV3 {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        };
    }
    if pts.len() == 1 {
        return pts[0];
    }
    let tt = t.clamp(0.0, 1.0);
    let seg_f = tt * ((pts.len() - 1) as f64);
    let mut i = seg_f.floor() as isize;
    if i < 0 {
        i = 0;
    }
    if i as usize >= pts.len() - 1 {
        i = (pts.len() - 2) as isize;
    }
    let j = i as usize;
    let local = seg_f - (j as f64);
    universe_v3_lerp(pts[j], pts[j + 1], local)
}

#[tauri::command]
async fn universe_scene_cache_build_from_libraries(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    req: UniverseSceneCacheBuildFromLibrariesReq,
) -> Result<serde_json::Value, String> {
    let ids = normalize_id_list(req.library_ids);
    if ids.is_empty() {
        return Err("libraryIds 不能为空".to_string());
    }
    let total_libraries = ids.len() as u32;
    let limit = req.limit.max(10).min(200_000);
    let topics_strategy = req
        .topics_strategy
        .unwrap_or_else(|| "keywords_plus_tags".to_string());
    let tag_topic_weight = req.tag_topic_weight.unwrap_or(0.7).clamp(0.0, 5.0);
    let tag_topic_max_u32 = req.tag_topic_max.unwrap_or(8).clamp(0, 30);
    let tag_topic_max = tag_topic_max_u32 as usize;
    let layout_mode = req
        .layout_mode
        .unwrap_or_else(|| UNIVERSE_LAYOUT_MODE_DEFAULT.to_string());
    let throttle_budget_ms_per_sec = req.throttle_budget_ms_per_sec.unwrap_or(0).min(1000);
    let throttle_check_every = req.throttle_check_every.unwrap_or(200).clamp(1, 10_000) as usize;
    let adaptive_cpu_max_pct = req.adaptive_cpu_max_pct.unwrap_or(0).min(100);
    let adaptive_cpu_hysteresis_pct = req.adaptive_cpu_hysteresis_pct.unwrap_or(8).min(30);
    let adaptive_cpu_check_every_ms = req
        .adaptive_cpu_check_every_ms
        .unwrap_or(600)
        .clamp(80, 10_000);
    let adaptive_cpu_sleep_slice_ms = req
        .adaptive_cpu_sleep_slice_ms
        .unwrap_or(120)
        .clamp(20, 2000);

    {
        let mut rt = state
            .universe_build
            .lock()
            .map_err(|_| "universe_build lock poisoned".to_string())?;
        if rt.status.running {
            return Err("星云索引正在生成中，请先取消或等待完成".to_string());
        }
        rt.stop = false;
        rt.status = UniverseBuildStatus {
            running: true,
            message: "开始生成星云索引…".to_string(),
            started_at: now_iso_utc(),
            finished_at: "".to_string(),
            current_library_id: "".to_string(),
            done_libraries: 0,
            total_libraries,
        };
        let _ = app.emit("zys:universe-build-status", rt.status.clone());
    }

    let app2 = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();
        let should_stop = || -> bool {
            if let Ok(rt) = state2.universe_build.lock() {
                rt.stop
            } else {
                false
            }
        };
        let update = |app: &AppHandle,
                      state: &tauri::State<AppState>,
                      cur_lib: &str,
                      done: u32,
                      msg: &str| {
            if let Ok(mut rt) = state.universe_build.lock() {
                rt.status.current_library_id = cur_lib.to_string();
                rt.status.done_libraries = done;
                rt.status.total_libraries = total_libraries;
                rt.status.message = msg.to_string();
                let _ = app.emit("zys:universe-build-status", rt.status.clone());
            }
        };

        let mut throttle =
            UniverseBuildThrottle::new(throttle_budget_ms_per_sec, throttle_check_every);
        throttle.set_adaptive_cpu(
            adaptive_cpu_max_pct,
            adaptive_cpu_hysteresis_pct,
            adaptive_cpu_check_every_ms,
            adaptive_cpu_sleep_slice_ms,
        );

        // Resolve libraries first (avoid holding locks during DB IO).
        let libs = {
            let guard = state2
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            let mut out: Vec<store::LibraryInfo> = Vec::new();
            for id in ids.iter() {
                let lib = guard
                    .find_library(id)
                    .cloned()
                    .ok_or_else(|| format!("找不到库：{id}"))?;
                out.push(lib);
            }
            out
        };

        let saved_at = now_iso_utc();
        let built_at = saved_at.clone();
        let build_key = universe_scene_build_key(
            limit,
            &topics_strategy,
            tag_topic_weight,
            tag_topic_max_u32,
            &layout_mode,
        );
        let path = universe_scene_cache_path(&app, &ids, &build_key)?;

        let per_lib = limit / (libs.len() as u32);
        let mut remain = limit - per_lib * (libs.len() as u32);

        let mut topic_cache: HashMap<String, (f64, f64, f64)> = HashMap::new();
        let mut nodes: Vec<serde_json::Value> = Vec::with_capacity(limit as usize);

        for (idx, lib) in libs.iter().enumerate() {
            if should_stop() {
                return Err("已取消".to_string());
            }
            update(
                &app,
                &state2,
                &lib.id,
                idx as u32,
                &format!("正在生成星云索引…（{}/{total_libraries}）", idx + 1),
            );

            let mut n = per_lib;
            if remain > 0 {
                n += 1;
                remain -= 1;
            }
            let items = universe_common_cache_items_for_library(
                &app,
                &state2,
                lib,
                n as usize,
                &mut throttle,
                &should_stop,
            )?;

            // Offset each library slightly to help separation in split mode.
            // In mix mode we avoid artificial separation so topics can blend more naturally.
            let lib_off_x = match layout_mode.trim() {
                "mix" => 0.0,
                _ => (idx as f64 - (libs.len().saturating_sub(1) as f64) / 2.0) * 110.0,
            };

            // Build a deterministic "filament skeleton" per library so the rendered
            // conversation nodes look more like real nebula (knots + filaments + haze),
            // instead of collapsing into a single blob around origin.
            let node_count = items.len().max(1);
            let filament_count = (6usize + (node_count / 500)).clamp(6, 24);
            let filament_seed = universe_hash_u32(&format!("universe_filament_v1|{}", lib.id));
            let mut frng = Mulberry32::new(filament_seed);
            let center = UniverseV3 {
                x: lib_off_x,
                y: 0.0,
                z: 0.0,
            };
            let mut filaments: Vec<Vec<UniverseV3>> = Vec::with_capacity(filament_count);
            for _ in 0..filament_count {
                let steps = 6usize + (frng.next_f64() * 5.0).floor() as usize; // 6..10
                let step_len = 22.0 + frng.next_f64() * 18.0; // 22..40
                let mut pts: Vec<UniverseV3> = Vec::with_capacity(steps + 1);
                let mut p = UniverseV3 {
                    x: center.x + gaussian(&mut frng) * 18.0,
                    y: center.y + gaussian(&mut frng) * 9.0,
                    z: center.z + gaussian(&mut frng) * 18.0,
                };
                pts.push(p);
                let mut dir = UniverseV3 {
                    x: frng.next_f64() - 0.5,
                    y: (frng.next_f64() - 0.5) * 0.55,
                    z: frng.next_f64() - 0.5,
                }
                .norm();
                for _ in 0..steps {
                    // Direction jitter + gentle pull toward the center.
                    dir.x += gaussian(&mut frng) * 0.35;
                    dir.y += gaussian(&mut frng) * 0.18;
                    dir.z += gaussian(&mut frng) * 0.35;
                    dir = dir.add(center.sub(p).mul(0.12)).norm();
                    p = p.add(dir.mul(step_len * (0.72 + frng.next_f64() * 0.55)));
                    pts.push(p);
                }
                filaments.push(pts);
            }

            for r in items.into_iter() {
                if should_stop() {
                    return Err("已取消".to_string());
                }
                let kws = r.keywords;
                let tags_all: Vec<String> = r.tags;

                let add_weight = |m: &mut HashMap<String, f64>, key: &str, w: f64| {
                    let k = key.trim();
                    if k.is_empty() {
                        return;
                    }
                    if !w.is_finite() || w <= 0.0 {
                        return;
                    }
                    *m.entry(k.to_string()).or_insert(0.0) += w;
                };

                let mut wmap: HashMap<String, f64> = HashMap::new();
                // keywords
                if topics_strategy.trim() != "tags_only" {
                    for (i, k) in kws.iter().enumerate() {
                        let w = 1.0 / ((i + 1) as f64);
                        add_weight(&mut wmap, k, w);
                    }
                }

                // tags -> topics
                let tags_for_topics: Vec<String> = if tag_topic_max == 0 {
                    Vec::new()
                } else {
                    tags_all.iter().take(tag_topic_max).cloned().collect()
                };
                match topics_strategy.trim() {
                    "keywords_only" => {}
                    "keywords_plus_tags" => {
                        for (i, t) in tags_for_topics.iter().enumerate() {
                            let w = tag_topic_weight / ((i + 1) as f64);
                            add_weight(&mut wmap, t, w);
                        }
                    }
                    "keywords_boost_tags" => {
                        for (i, t) in tags_for_topics.iter().enumerate() {
                            if wmap.contains_key(t) {
                                add_weight(&mut wmap, t, tag_topic_weight);
                            } else {
                                let w = tag_topic_weight / ((i + 1) as f64);
                                add_weight(&mut wmap, t, w);
                            }
                        }
                    }
                    "tags_only" => {
                        wmap.clear();
                        for (i, t) in tags_for_topics.iter().enumerate() {
                            let w = tag_topic_weight / ((i + 1) as f64);
                            add_weight(&mut wmap, t, w);
                        }
                    }
                    _ => {
                        // Default: keywords + tags.
                        for (i, t) in tags_for_topics.iter().enumerate() {
                            let w = tag_topic_weight / ((i + 1) as f64);
                            add_weight(&mut wmap, t, w);
                        }
                    }
                }

                let mut topics: Vec<(String, f64)> = wmap.into_iter().collect();
                topics.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

                let entropy01 = if topics.is_empty() {
                    0.5
                } else {
                    let weights: Vec<f64> = topics.iter().map(|(_, w)| *w).collect();
                    entropy01_from_weights(&weights)
                };

                // Deterministic per-node jitter.
                let mut h = sha2::Sha256::new();
                h.update(lib.id.as_bytes());
                h.update(r.id.to_le_bytes());
                let hb = h.finalize();
                let seed = u32::from_le_bytes(hb[0..4].try_into().unwrap_or([0u8; 4]));
                let mut rng = Mulberry32::new(seed);

                // Filament-based placement:
                // - choose a filament by the top topic key (stable semantic grouping)
                // - low entropy => tighter "knots" on filaments
                // - high entropy => more diffuse "haze" around filaments
                let top_topic = topics.first().map(|(k, _)| k.as_str()).unwrap_or("unknown");
                let fi = if filaments.is_empty() {
                    0usize
                } else {
                    (universe_hash_u32(top_topic) as usize) % filaments.len()
                };
                let base = if !filaments.is_empty() {
                    universe_sample_polyline(&filaments[fi], rng.next_f64())
                } else {
                    center
                };

                // Small semantic offset so different top topics occupy different regions.
                let (tx, ty, tz) = topic_center_cached(&mut topic_cache, top_topic);
                let sx = 0.25;
                let sy = 0.18;
                let sz = 0.25;

                let s = entropy01.clamp(0.0, 1.0);
                let p_cloud = (0.18 + 0.72 * s).clamp(0.0, 0.95);
                let is_cloud = rng.next_f64() < p_cloud;

                let ang = rng.next_f64() * std::f64::consts::PI * 2.0;
                let rr = gaussian(&mut rng).abs() * (4.0 + 22.0 * s);
                let mut x = base.x + ang.cos() * rr + tx * sx;
                let mut y = base.y + gaussian(&mut rng) * (2.0 + 12.0 * s) + ty * sy;
                let mut z = base.z + ang.sin() * rr + tz * sz;

                if is_cloud {
                    let sigma_xz = 10.0 + 70.0 * s;
                    let sigma_y = 6.0 + 32.0 * s;
                    x += gaussian(&mut rng) * sigma_xz;
                    y += gaussian(&mut rng) * sigma_y;
                    z += gaussian(&mut rng) * sigma_xz;
                }

                let w = if r.favorite { 0.92 } else { 0.55 };
                let group = topics
                    .first()
                    .map(|(k, _)| k.clone())
                    .unwrap_or_else(|| "unknown".to_string());

                let tags: Vec<String> = tags_all;
                let topics_json: Vec<serde_json::Value> = topics
                    .iter()
                    .map(|(k, w)| serde_json::json!({ "key": k, "weight": w }))
                    .collect();

                nodes.push(serde_json::json!({
                    "id": format!("{}:{}", lib.id, r.id),
                    "pos": [x, y, z],
                    "group": group,
                    "weight": w,
                    "libraryId": lib.id,
                    "tags": tags,
                    "topics": topics_json,
                    "topicEntropy01": entropy01,
                }));
                throttle.note_work(1);
                throttle.maybe_pause(&should_stop)?;
            }

            update(
                &app,
                &state2,
                &lib.id,
                (idx + 1) as u32,
                &format!("正在生成星云索引…（{}/{total_libraries}）", idx + 1),
            );
        }

        let cache = serde_json::json!({
            "kind": "scene_cache",
            "version": 1,
            "savedAt": saved_at,
            "build": {
                "limit": limit,
                "topicsStrategy": topics_strategy,
                "tagTopicWeight": tag_topic_weight,
                "tagTopicMax": tag_topic_max_u32,
                "layoutMode": layout_mode,
                "source": "common_cache_v1",
            },
            "scene": {
                "meta": {
                    "version": 1,
                    "builtAt": built_at,
                    "libraryIds": ids,
                },
                "nodes": nodes,
            }
        });

        ensure_parent_dir(&path)?;
        let text =
            serde_json::to_string(&cache).map_err(|e| format!("序列化 scene_cache 失败：{e}"))?;
        std::fs::write(&path, text).map_err(|e| format!("写入 scene_cache 失败：{e}"))?;
        Ok::<_, String>(cache)
    })
    .await
    .map_err(|e| format!("构建星云索引失败：{e}"))?;

    {
        let mut rt = state
            .universe_build
            .lock()
            .map_err(|_| "universe_build lock poisoned".to_string())?;
        rt.stop = false;
        rt.status.running = false;
        rt.status.finished_at = now_iso_utc();
        match &out {
            Ok(_) => {
                rt.status.message = "完成：星云索引已生成".to_string();
                rt.status.current_library_id = "".to_string();
                rt.status.done_libraries = total_libraries;
            }
            Err(e) => {
                if e.trim() == "已取消" {
                    rt.status.message = "已取消：星云索引生成已停止".to_string();
                } else {
                    rt.status.message = format!("失败：{e}");
                }
            }
        }
        let _ = app2.emit("zys:universe-build-status", rt.status.clone());
    }

    out
}

#[tauri::command]
fn universe_scene_cache_build_status(
    _app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<UniverseBuildStatus, String> {
    let rt = state
        .universe_build
        .lock()
        .map_err(|_| "universe_build lock poisoned".to_string())?;
    Ok(rt.status.clone())
}

#[tauri::command]
fn universe_scene_cache_build_stop(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<UniverseBuildStatus, String> {
    let mut rt = state
        .universe_build
        .lock()
        .map_err(|_| "universe_build lock poisoned".to_string())?;
    if !rt.status.running {
        rt.status.message = "当前没有在生成星云索引".to_string();
        return Ok(rt.status.clone());
    }
    rt.stop = true;
    rt.status.message = "已请求取消（会在当前批次结束后停止）".to_string();
    let _ = app.emit("zys:universe-build-status", rt.status.clone());
    Ok(rt.status.clone())
}

#[tauri::command]
fn qdrant_set_config(
    app: AppHandle,
    state: tauri::State<AppState>,
    req: qdrant::QdrantSetConfigRequest,
) -> Result<(), String> {
    let mut guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    qdrant::set_config(&mut guard, req)?;
    save_store(&app, &guard)?;
    Ok(())
}

#[tauri::command]
fn qdrant_install_if_needed(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<qdrant::QdrantInstallResult, String> {
    let netcfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.network_settings().clone()
    };
    let (http, _prof) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
    qdrant::install_if_needed_with_client(&app, &http)
}

#[tauri::command]
fn qdrant_start(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<qdrant::QdrantStatus, String> {
    // Read config first (avoid holding the lock during download/start).
    let (cfg, netcfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        (
            guard.qdrant_settings().clone(),
            guard.network_settings().clone(),
        )
    };
    if cfg.mode != "local" {
        return Err("当前 Qdrant 模式不是本地托管（local）".to_string());
    }

    let (http, _prof) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
    let mut rt = state
        .qdrant
        .lock()
        .map_err(|_| "qdrant lock poisoned".to_string())?;
    qdrant::start_local_with_client(&app, &mut rt, cfg.local_port, &http)?;

    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    qdrant::get_status(&app, &mut rt, &guard)
}

#[tauri::command]
fn qdrant_stop(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<qdrant::QdrantStatus, String> {
    let mut rt = state
        .qdrant
        .lock()
        .map_err(|_| "qdrant lock poisoned".to_string())?;
    qdrant::stop_local(&mut rt)?;
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    qdrant::get_status(&app, &mut rt, &guard)
}

#[tauri::command]
fn qdrant_status(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<qdrant::QdrantStatus, String> {
    let mut rt = state
        .qdrant
        .lock()
        .map_err(|_| "qdrant lock poisoned".to_string())?;
    let guard = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    qdrant::get_status(&app, &mut rt, &guard)
}

#[tauri::command]
fn meili_install_if_needed(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<meili::MeiliInstallResult, String> {
    let netcfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.network_settings().clone()
    };
    // Reuse the "binary download" profile binding to keep UI surface minimal.
    let (http, _prof) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
    meili::install_if_needed_with_client(&app, &http)
}

#[tauri::command]
fn meili_start(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<meili::MeiliStatus, String> {
    let netcfg = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        guard.network_settings().clone()
    };
    let (http, _prof) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;
    let mut rt = state
        .meili
        .lock()
        .map_err(|_| "meili lock poisoned".to_string())?;
    meili::start_local_with_client(&app, &mut rt, 7700, &http)?;
    meili::get_status(&app, &mut rt)
}

#[tauri::command]
fn meili_stop(app: AppHandle, state: tauri::State<AppState>) -> Result<meili::MeiliStatus, String> {
    let mut rt = state
        .meili
        .lock()
        .map_err(|_| "meili lock poisoned".to_string())?;
    meili::stop(&mut rt)?;
    meili::get_status(&app, &mut rt)
}

#[tauri::command]
fn meili_status(app: AppHandle, state: tauri::State<AppState>) -> Result<meili::MeiliStatus, String> {
    let mut rt = state
        .meili
        .lock()
        .map_err(|_| "meili lock poisoned".to_string())?;
    meili::get_status(&app, &mut rt)
}

#[tauri::command]
async fn meili_index_rebuild(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    library_id: String,
) -> Result<meili::MeiliIndexResult, String> {
    // Snapshot config (avoid holding locks).
    let (lib, netcfg) = {
        let guard = state
            .store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let lib = guard
            .find_library(&library_id)
            .cloned()
            .ok_or_else(|| "找不到库".to_string())?;
        (lib, guard.network_settings().clone())
    };

    tauri::async_runtime::spawn_blocking(move || {
        let state2: tauri::State<AppState> = app.state();
        let (http, _prof) = net::build_client_for_module(&netcfg, net::MODULE_QDRANT_DOWNLOAD)?;

        // Ensure Meili running (explicit operation: allowed to auto-download).
        let port = {
            let mut rt = state2
                .meili
                .lock()
                .map_err(|_| "meili lock poisoned".to_string())?;
            meili::start_local_with_client(&app, &mut rt, 7700, &http)?;
            rt.local_port.unwrap_or(7700)
        };

        let mut rt = state2
            .meili
            .lock()
            .map_err(|_| "meili lock poisoned".to_string())?;
        let _st = meili::get_status(&app, &mut rt)?;
        drop(rt);

        let db = open_db_ensured(&state2, Path::new(&lib.path))?;
        let rows = db.list_all()?;

        let meili_http = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| format!("初始化 Meilisearch 客户端失败：{e}"))?;

        meili::rebuild_index_for_library(&meili_http, port, &lib.id, &rows)
    })
    .await
    .map_err(|e| format!("构建索引任务失败：{e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|app| {
            let store = load_store_on_start(app.handle())?;
            let state: tauri::State<AppState> = app.state();
            let mut guard = state
                .store
                .lock()
                .map_err(|_| "store lock poisoned".to_string())?;
            *guard = store;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_bootstrap,
            libraries_list,
            library_create,
            library_set_default,
            library_delete,
            trash_set_auto_clean_days,
            trash_empty,
            trash_restore,
            trash_delete,
            import_data,
            export_library,
            export_selected,
            search,
            tantivy_index_rebuild,
            vector_search,
            vector_index_rebuild,
            accounts_list,
            link_update,
            link_get_body,
            system_detect_browsers,
            system_open_url,
            system_open_urls,
            ai_status,
            ai_secrets_read,
            ai_secrets_write,
            synonyms_read,
            synonyms_write,
            ai_summarize_providers,
            ai_summarize_providers_smoke,
            ai_summarize_autotune_start,
            ai_summarize_autotune_stop,
            ai_summarize_autotune_status,
            ai_summarize_provider_models,
            ai_set_summarize_model_override,
            ai_set_config,
            net_set_settings,
            net_test,
            net_test_with_settings,
            agent_chat,
            gemini_fetch_start_jobs,
            gemini_fetch_start_missing,
            gemini_fetch_start_missing_for_libraries,
            gemini_fetch_stop,
            gemini_fetch_status,
            digest_start_jobs,
            digest_start_missing_for_libraries,
            digest_stop,
            digest_status,
            digest_monitor_status,
            digest_filter_jobs,
            license_fetch_json,
            universe_scene_cache_get,
            universe_scene_cache_write_demo,
            universe_scene_cache_build_from_libraries,
            universe_scene_cache_build_status,
            universe_scene_cache_build_stop,
            meili_install_if_needed,
            meili_start,
            meili_stop,
            meili_status,
            meili_index_rebuild,
            qdrant_set_config,
            qdrant_install_if_needed,
            qdrant_start,
            qdrant_stop,
            qdrant_status
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
