// 应用配置（libraries.json）与“库管理”逻辑：
// - 一个库（Library）= 一个 SQLite 文件（可包含多个账号的 links）
// - 默认只打开一个库；跨库搜索时勾选多个库

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: String,
    pub last_opened_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedLibraryInfo {
    pub id: String,
    pub name: String,
    // Current location (inside app recycle bin directory).
    pub path: String,
    // Where the file used to live before being moved to recycle bin.
    pub original_path: String,
    pub created_at: String,
    pub last_opened_at: String,
    pub deleted_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResponse {
    pub libraries: Vec<LibraryInfo>,
    pub trash: Vec<TrashedLibraryInfo>,
    // 0 = never auto-clean.
    pub trash_auto_clean_days: u32,
    pub default_library_id: Option<String>,
    #[serde(default)]
    pub capabilities: AppCapabilities,
    #[serde(default)]
    pub qdrant: QdrantSettings,
    #[serde(default)]
    pub ai: AiSettings,
    #[serde(default)]
    pub network: NetworkSettings,
    pub app_config_dir: String,
    pub app_data_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCapabilities {
    pub tantivy: bool,
    pub tantivy_lindera: bool,
    pub fastembed: bool,
}

impl Default for AppCapabilities {
    fn default() -> Self {
        Self {
            tantivy: cfg!(feature = "tantivy"),
            tantivy_lindera: cfg!(feature = "tantivy_lindera"),
            fastembed: cfg!(feature = "fastembed"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QdrantSettings {
    /// "remote" | "local"
    pub mode: String,
    /// When mode=remote, use this URL.
    pub remote_url: String,
    /// Optional API key (for Qdrant Cloud / secured instances).
    pub api_key: String,
    /// When mode=local, bind this port.
    pub local_port: u16,
}

impl Default for QdrantSettings {
    fn default() -> Self {
        Self {
            // 默认使用本地托管：零配置即可用（首次使用会自动下载 Qdrant 官方二进制）。
            mode: "local".to_string(),
            remote_url: "".to_string(),
            api_key: "".to_string(),
            local_port: 6333,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    /// "bigmodel" | "gemini" | "hash" | "fastembed"(需编译 feature)
    pub embed_provider: String,

    /// BigModel embedding model name, e.g. "embedding-3".
    pub bigmodel_embed_model: String,

    /// Gemini embedding model id, e.g. "gemini-embedding-001" (without "models/").
    pub gemini_embed_model: String,

    /// 是否启用“摘要 Provider 自适应限流记忆”（跨批次生效）。
    /// - 运行时的即时 backoff（429/timeout）始终开启（稳定性护栏）
    /// - 该开关仅控制：是否读取/写入 summarize_tuning（也就是“下次默认间隔”）
    #[serde(default = "default_true")]
    pub summarize_auto_tune_enabled: bool,

    /// 当该列表非空时：只对这些 Provider 启用“记忆/自适应”（按 providerId 粒度，等价于“按 key”）。
    /// 为空表示：对全部 Provider 启用。
    #[serde(default)]
    pub summarize_auto_tune_provider_ids: Vec<String>,

    /// Provider 级“模型覆盖”（不改 secrets；便于 UI 下拉选择模型）。
    #[serde(default)]
    pub summarize_model_overrides: Vec<AiProviderModelOverride>,

    /// Provider 级“网络 Profile 覆盖”（不改网络 bindings；允许某些 Provider 直连，某些走代理）。
    #[serde(default)]
    pub summarize_profile_overrides: Vec<AiProviderProfileOverride>,

    /// Auto-tuned throttling for summarization providers (per-provider id).
    /// This is updated by runtime based on 429/latency and used as the next run's default.
    #[serde(default)]
    pub summarize_tuning: Vec<AiSummarizeTuning>,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            // 用户偏好：默认 BigModel；如果未配置 key，会在运行时提示并回退到 hash。
            embed_provider: "bigmodel".to_string(),
            bigmodel_embed_model: "embedding-3".to_string(),
            gemini_embed_model: "gemini-embedding-001".to_string(),
            summarize_auto_tune_enabled: true,
            summarize_auto_tune_provider_ids: Vec::new(),
            summarize_model_overrides: Vec::new(),
            summarize_profile_overrides: Vec::new(),
            summarize_tuning: Vec::new(),
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSummarizeTuning {
    pub provider_id: String,
    pub min_interval_ms: u32,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderModelOverride {
    pub provider_id: String,
    pub model: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderProfileOverride {
    pub provider_id: String,
    pub profile_id: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSettings {
    #[serde(default)]
    pub profiles: Vec<NetProfile>,
    #[serde(default)]
    pub bindings: NetBindings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetProfile {
    /// Stable id used by bindings.
    pub id: String,
    pub name: String,
    /// "direct" | "system" | "manual"
    pub mode: String,
    /// For mode=manual: proxy URL, supports:
    /// - http://127.0.0.1:7890
    /// - socks5://127.0.0.1:7891
    /// - socks5h://127.0.0.1:7891
    pub proxy_url: String,

    // Flow control / resiliency (V1: mainly stored; some fields are used by HTTP client timeouts/retry wrappers)
    pub timeout_ms: u32,
    pub connect_timeout_ms: u32,
    pub retries: u32,
    pub min_interval_ms: u32,
    pub max_concurrency: u32,
}

fn default_system_profile_id() -> String {
    "system".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetBindings {
    pub qdrant_download_profile_id: String,
    pub qdrant_remote_profile_id: String,
    pub ai_embed_profile_id: String,
    pub ai_chat_profile_id: String,
    #[serde(default = "default_system_profile_id")]
    pub ai_summarize_profile_id: String,
    pub gemini_fetch_profile_id: String,
    #[serde(default = "default_system_profile_id")]
    pub license_backend_profile_id: String,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        let profiles = vec![
            NetProfile {
                id: "system".to_string(),
                name: "系统代理/VPN".to_string(),
                mode: "system".to_string(),
                proxy_url: "".to_string(),
                timeout_ms: 45_000,
                connect_timeout_ms: 15_000,
                retries: 2,
                min_interval_ms: 0,
                max_concurrency: 4,
            },
            NetProfile {
                id: "direct".to_string(),
                name: "直连（不走代理）".to_string(),
                mode: "direct".to_string(),
                proxy_url: "".to_string(),
                timeout_ms: 45_000,
                connect_timeout_ms: 15_000,
                retries: 2,
                min_interval_ms: 0,
                max_concurrency: 4,
            },
        ];

        Self {
            profiles,
            bindings: NetBindings::default(),
        }
    }
}

impl Default for NetBindings {
    fn default() -> Self {
        // 默认策略：
        // - AI 类模块：默认直连（更符合大多数用户的网络/代理习惯；需要代理时再在【网络】绑定）
        // - Gemini 抓取/授权/Qdrant：默认系统代理/VPN（更稳，兼容被墙/公司网络等）
        Self {
            qdrant_download_profile_id: "system".to_string(),
            qdrant_remote_profile_id: "system".to_string(),
            ai_embed_profile_id: "direct".to_string(),
            ai_chat_profile_id: "direct".to_string(),
            ai_summarize_profile_id: "direct".to_string(),
            gemini_fetch_profile_id: "system".to_string(),
            license_backend_profile_id: "system".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppStoreFile {
    pub version: u32,
    pub default_library_id: Option<String>,
    pub libraries: Vec<LibraryInfo>,
    #[serde(default)]
    pub trash: Vec<TrashedLibraryInfo>,
    #[serde(default)]
    pub trash_auto_clean_days: u32,
    #[serde(default)]
    pub qdrant: QdrantSettings,
    #[serde(default)]
    pub ai: AiSettings,
    #[serde(default)]
    pub network: NetworkSettings,
}

#[derive(Debug, Default)]
pub struct AppStore {
    config_path: Option<PathBuf>,
    version: u32,
    default_library_id: Option<String>,
    libraries: Vec<LibraryInfo>,
    trash: Vec<TrashedLibraryInfo>,
    trash_auto_clean_days: u32,
    qdrant: QdrantSettings,
    ai: AiSettings,
    network: NetworkSettings,
}

fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

impl AppStore {
    pub fn load_or_init(config_path: &Path) -> Result<Self, String> {
        if config_path.exists() {
            let raw = std::fs::read_to_string(config_path)
                .map_err(|e| format!("read config failed: {e}"))?;
            let f: AppStoreFile =
                serde_json::from_str(&raw).map_err(|e| format!("parse config json failed: {e}"))?;
            Ok(Self {
                config_path: Some(config_path.to_path_buf()),
                version: f.version,
                default_library_id: f.default_library_id,
                libraries: f.libraries,
                trash: f.trash,
                trash_auto_clean_days: f.trash_auto_clean_days,
                qdrant: f.qdrant,
                ai: f.ai,
                network: f.network,
            })
        } else {
            let st = Self {
                config_path: Some(config_path.to_path_buf()),
                version: 1,
                default_library_id: None,
                libraries: Vec::new(),
                trash: Vec::new(),
                trash_auto_clean_days: 0,
                qdrant: QdrantSettings::default(),
                ai: AiSettings::default(),
                network: NetworkSettings::default(),
            };
            st.save(config_path)?;
            Ok(st)
        }
    }

    pub fn save(&self, config_path: &Path) -> Result<(), String> {
        let f = AppStoreFile {
            version: self.version.max(1),
            default_library_id: self.default_library_id.clone(),
            libraries: self.libraries.clone(),
            trash: self.trash.clone(),
            trash_auto_clean_days: self.trash_auto_clean_days,
            qdrant: self.qdrant.clone(),
            ai: self.ai.clone(),
            network: self.network.clone(),
        };
        let raw = serde_json::to_string_pretty(&f)
            .map_err(|e| format!("serialize config failed: {e}"))?;
        std::fs::write(config_path, raw).map_err(|e| format!("write config failed: {e}"))?;
        Ok(())
    }

    pub fn config_path(&self) -> Option<&PathBuf> {
        self.config_path.as_ref()
    }

    pub fn libraries(&self) -> &[LibraryInfo] {
        &self.libraries
    }

    pub fn trash(&self) -> &[TrashedLibraryInfo] {
        &self.trash
    }

    pub fn trash_auto_clean_days(&self) -> u32 {
        self.trash_auto_clean_days
    }

    pub fn set_trash_auto_clean_days(&mut self, days: u32) {
        self.trash_auto_clean_days = days;
    }

    pub fn qdrant_settings(&self) -> &QdrantSettings {
        &self.qdrant
    }

    pub fn set_qdrant_settings(&mut self, v: QdrantSettings) {
        self.qdrant = v;
    }

    pub fn ai_settings(&self) -> &AiSettings {
        &self.ai
    }

    pub fn set_ai_settings(&mut self, v: AiSettings) {
        self.ai = v;
    }

    pub fn network_settings(&self) -> &NetworkSettings {
        &self.network
    }

    pub fn set_network_settings(&mut self, v: NetworkSettings) {
        self.network = v;
    }

    pub fn find_library(&self, id: &str) -> Option<&LibraryInfo> {
        self.libraries.iter().find(|l| l.id == id)
    }

    pub fn find_trashed(&self, id: &str) -> Option<&TrashedLibraryInfo> {
        self.trash.iter().find(|l| l.id == id)
    }

    pub fn add_library(&mut self, name: &str, path: &Path) -> Result<LibraryInfo, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let info = LibraryInfo {
            id: id.clone(),
            name: name.to_string(),
            path: path.to_string_lossy().to_string(),
            created_at: now_iso(),
            last_opened_at: now_iso(),
        };
        self.libraries.push(info.clone());
        if self.default_library_id.is_none() {
            self.default_library_id = Some(id);
        }
        Ok(info)
    }

    pub fn add_library_with_id(&mut self, info: LibraryInfo) -> Result<(), String> {
        if self.find_library(&info.id).is_some() {
            return Err("库 ID 已存在".to_string());
        }
        self.libraries.push(info);
        if self.default_library_id.is_none() {
            self.default_library_id = Some(self.libraries[0].id.clone());
        }
        Ok(())
    }

    pub fn remove_library(&mut self, id: &str) -> Result<LibraryInfo, String> {
        let Some(pos) = self.libraries.iter().position(|l| l.id == id) else {
            return Err("找不到库".to_string());
        };
        let removed = self.libraries.remove(pos);

        if self.default_library_id.as_deref() == Some(id) {
            self.default_library_id = self.libraries.first().map(|l| l.id.clone());
        }
        Ok(removed)
    }

    pub fn push_trash(&mut self, info: TrashedLibraryInfo) {
        self.trash.push(info);
    }

    pub fn take_trash(&mut self, id: &str) -> Result<TrashedLibraryInfo, String> {
        let Some(pos) = self.trash.iter().position(|l| l.id == id) else {
            return Err("回收站中找不到该库".to_string());
        };
        Ok(self.trash.remove(pos))
    }

    pub fn take_all_trash(&mut self) -> Vec<TrashedLibraryInfo> {
        std::mem::take(&mut self.trash)
    }

    pub fn set_trash(&mut self, items: Vec<TrashedLibraryInfo>) {
        self.trash = items;
    }

    pub fn touch_library(&mut self, id: &str) {
        if let Some(lib) = self.libraries.iter_mut().find(|l| l.id == id) {
            lib.last_opened_at = now_iso();
        }
    }

    pub fn set_default_library(&mut self, id: &str) -> Result<(), String> {
        if self.find_library(id).is_none() {
            return Err("找不到库".to_string());
        }
        self.default_library_id = Some(id.to_string());
        self.touch_library(id);
        Ok(())
    }

    pub fn resolve_libraries_for_search(&self, ids: &[String]) -> Result<Vec<LibraryInfo>, String> {
        if self.libraries.is_empty() {
            return Err("还没有任何库，请先创建一个库".to_string());
        }

        // If user didn't pick anything, default to the default library (or first one).
        if ids.is_empty() {
            if let Some(id) = &self.default_library_id {
                return Ok(vec![self.find_library(id).unwrap().clone()]);
            }
            return Ok(vec![self.libraries[0].clone()]);
        }

        let mut out = Vec::new();
        for id in ids {
            let Some(lib) = self.find_library(id) else {
                continue;
            };
            out.push(lib.clone());
        }
        if out.is_empty() {
            return Err("未选择有效的库".to_string());
        }
        Ok(out)
    }

    pub fn bootstrap_response(&self, app: &AppHandle) -> BootstrapResponse {
        let app_config_dir = app
            .path()
            .app_config_dir()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let app_data_dir = app
            .path()
            .app_data_dir()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        BootstrapResponse {
            libraries: self.libraries.clone(),
            trash: self.trash.clone(),
            trash_auto_clean_days: self.trash_auto_clean_days,
            default_library_id: self.default_library_id.clone(),
            capabilities: AppCapabilities::default(),
            qdrant: self.qdrant.clone(),
            ai: self.ai.clone(),
            network: self.network.clone(),
            app_config_dir,
            app_data_dir,
        }
    }
}
