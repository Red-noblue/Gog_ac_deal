// AI 相关能力（V1）：
// - Embeddings：BigModel / Gemini
// - 摘要/压缩：支持多 Provider 池（BigModel/OpenAI 兼容 + Gemini + Cloudflare Workers AI + Baidu Wenxin + Tencent Hunyuan）
// - AI 助手/Agent：已实现基础对话，但后续会继续增强
// - 密钥不写入 libraries.json；从项目内的 secrets 文件读取（并通过 .gitignore 排除提交）
//
// secrets 文件约定：
// - 优先：<repo>/secrets/ai.secrets.local.json
// - 其次：app_config_dir/ai.secrets.local.json（便于打包后也能用）
//
// 注意：本模块不会把密钥打印到日志/返回给前端。

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager};

use crate::store;

const DEFAULT_BIGMODEL_BASE: &str = "https://open.bigmodel.cn/api/paas/v4";
const DEFAULT_GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";

// 免费/低配额度经常会限制“并发数”。为了提升稳定性，我们做“按 key 单飞”的保护：
// - 同一把 key：同一时间只允许 1 个请求（摘要 / Embedding / AI 助手共享）
// - 多把 key：允许并行（用于加速批量摘要/索引），但仍会受账号/IP 的总体限制影响
static SINGLEFLIGHT_LOCKS: OnceLock<Mutex<std::collections::HashMap<String, Arc<Mutex<()>>>>> =
    OnceLock::new();

fn get_singleflight_lock(id: &str) -> Result<Arc<Mutex<()>>, String> {
    let map = SINGLEFLIGHT_LOCKS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut g = map
        .lock()
        .map_err(|_| "singleflight locks lock poisoned".to_string())?;
    Ok(g.entry(id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone())
}

/// Run a closure with a keyed singleflight lock.
pub fn with_singleflight<T>(id: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let lock = get_singleflight_lock(id)?;
    let _g = lock
        .lock()
        .map_err(|_| "singleflight lock poisoned".to_string())?;
    f()
}

pub fn lock_id_for_api_key(kind: &str, api_key: &str) -> String {
    // Hash to avoid keeping raw keys as lock-map identifiers.
    // (Keys are still stored in memory elsewhere; this just avoids accidental logging.)
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(api_key.as_bytes());
    let hex = hex::encode(h.finalize());
    format!("{kind}:{}", &hex[..16])
}

#[derive(Debug, Clone)]
pub struct AiSecrets {
    pub bigmodel_api_key: String,
    pub bigmodel_api_keys: Vec<String>,
    pub bigmodel_base_url: String,
    pub bigmodel_chat_model: String,
    pub gemini_api_keys: Vec<String>,
    pub gemini_api_key: String,
    pub gemini_base_url: String,
    pub gemini_chat_model: String,
    pub cloudflare_workers_ai_tokens: Vec<String>,
    pub cloudflare_workers_ai_account_id: String,
    pub cloudflare_workers_ai_base_url: String,
    pub cloudflare_workers_ai_chat_model: String,
    pub baidu_wenxin_api_key: String,
    pub baidu_wenxin_secret_key: String,
    pub baidu_wenxin_base_url: String,
    pub baidu_wenxin_chat_model: String,
    pub tencent_hunyuan_app_id: String,
    pub tencent_hunyuan_secret_id: String,
    pub tencent_hunyuan_secret_key: String,
    pub tencent_hunyuan_base_url: String,
    pub tencent_hunyuan_chat_model: String,
    pub openai_compat: Vec<OpenAiCompatProvider>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub embed_provider: String,
    pub has_bigmodel_key: bool,
    pub has_gemini_key: bool,
    pub secrets_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretsFile {
    #[serde(default)]
    bigmodel: Option<SecretsEntry>,
    #[serde(default)]
    gemini: Option<SecretsEntry>,
    #[serde(default)]
    cloudflare_workers_ai: Option<CloudflareWorkersAiEntry>,
    #[serde(default)]
    baidu_wenxin: Option<BaiduWenxinEntry>,
    #[serde(default)]
    tencent_hunyuan: Option<TencentHunyuanEntry>,
    #[serde(default)]
    openai_compat: Vec<OpenAiCompatProvider>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretsEntry {
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    api_keys: Vec<String>,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    chat_model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudflareWorkersAiEntry {
    #[serde(default)]
    api_token: String,
    #[serde(default)]
    api_tokens: Vec<String>,
    #[serde(default)]
    account_id: String,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    chat_model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaiduWenxinEntry {
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    secret_key: String,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    chat_model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TencentHunyuanEntry {
    #[serde(default)]
    app_id: String,
    #[serde(default)]
    secret_id: String,
    #[serde(default)]
    secret_key: String,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    chat_model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAiCompatProvider {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub chat_model: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeProviderInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct SummarizeProviderSecret {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

fn trim_url(u: &str) -> String {
    u.trim().trim_end_matches('/').to_string()
}

fn candidate_paths(app: &AppHandle) -> Vec<std::path::PathBuf> {
    let mut out: Vec<std::path::PathBuf> = Vec::new();

    // 1) project root (dev)
    if let Some(repo_root) = find_repo_root_from_exe() {
        out.push(repo_root.join("secrets").join("ai.secrets.local.json"));
    }

    // 2) app config dir (prod-friendly)
    if let Ok(cfg) = app.path().app_config_dir() {
        out.push(cfg.join("ai.secrets.local.json"));
    }

    out
}

fn try_read_keys_md(repo_root: &Path) -> Option<String> {
    let p = repo_root.join("0ys-files").join("temp").join("密钥.md");
    if !p.is_file() {
        return None;
    }
    std::fs::read_to_string(&p).ok()
}

fn extract_bigmodel_keys_from_text(raw: &str) -> Vec<String> {
    // BigModel key example: 32-hex "." suffix (alnum)
    // e.g. 7f45845b19164520b28c87429dee6ce5.NLnWBrd8Cf2JyEBh
    fn is_hex32(s: &str) -> bool {
        s.len() == 32
            && s.bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'))
    }
    fn is_token_suffix(s: &str) -> bool {
        let n = s.len();
        if n < 8 {
            return false;
        }
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }

    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    let mut tok = String::new();
    for ch in raw.chars().chain(std::iter::once(' ')) {
        let ok = ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.';
        if ok {
            tok.push(ch);
            continue;
        }
        if tok.is_empty() {
            continue;
        }
        if let Some((a, b)) = tok.split_once('.') {
            if is_hex32(a) && is_token_suffix(b) {
                let k = tok.clone();
                if seen.insert(k.clone()) {
                    out.push(k);
                }
            }
        }
        tok.clear();
    }

    out
}

fn extract_gemini_keys_from_text(raw: &str) -> Vec<String> {
    // Gemini API key example: AIza... (typically 39 chars total, but allow longer)
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    // Best-effort regex: AIza + 20+ chars (base64url-ish)
    let re = regex::Regex::new(r"AIza[0-9A-Za-z\-_]{20,}").ok();
    if let Some(re) = re {
        for m in re.find_iter(raw) {
            let k = m.as_str().trim().to_string();
            if k.is_empty() {
                continue;
            }
            if seen.insert(k.clone()) {
                out.push(k);
            }
        }
    }
    out
}

fn extract_cloudflare_account_id_from_text(raw: &str) -> Option<String> {
    // e.g. https://api.cloudflare.com/client/v4/accounts/<32-hex>/tokens/verify
    let re = regex::Regex::new(r"/accounts/([0-9a-fA-F]{32})/").ok()?;
    let cap = re.captures(raw)?;
    let id = cap.get(1)?.as_str().trim().to_lowercase();
    if id.len() == 32 {
        Some(id)
    } else {
        None
    }
}

fn extract_cloudflare_tokens_from_text(raw: &str) -> Vec<String> {
    // Prefer: -H "Authorization: Bearer <TOKEN>"
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    if let Ok(re) = regex::Regex::new(r"Authorization:\s*Bearer\s+([0-9A-Za-z\-_]{20,})") {
        for cap in re.captures_iter(raw) {
            let tok = cap
                .get(1)
                .map(|m| m.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if tok.is_empty() {
                continue;
            }
            if seen.insert(tok.clone()) {
                out.push(tok);
            }
        }
    }

    if !out.is_empty() {
        return out;
    }

    // Fallback (best-effort): token line near the "Account API tokens" section.
    // We avoid scanning the whole file to reduce false positives (e.g. other providers' keys/UUIDs).
    let mut in_section = false;
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            if in_section {
                break;
            }
            continue;
        }
        if t.to_lowercase().contains("account api tokens") {
            in_section = true;
            continue;
        }
        if !in_section {
            continue;
        }
        if t.starts_with("http://") || t.starts_with("https://") || t.starts_with("curl ") {
            continue;
        }
        if t.len() >= 20
            && t.len() <= 120
            && t.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            out.push(t.to_string());
            break;
        }
    }

    out
}

fn extract_tencent_secret_pair_from_text(raw: &str) -> Option<(String, String)> {
    // lines like: SecretId:xxxx  SecretKey:yyyy
    fn cap(re: &regex::Regex, raw: &str) -> Option<String> {
        let cap = re.captures(raw)?;
        let v = cap.get(1)?.as_str().trim().to_string();
        if v.is_empty() {
            None
        } else {
            Some(v)
        }
    }

    let re_id = regex::Regex::new(r"(?m)^\s*SecretId\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$").ok()?;
    let re_key = regex::Regex::new(r"(?m)^\s*SecretKey\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$").ok()?;
    let sid = cap(&re_id, raw)?;
    let sk = cap(&re_key, raw)?;
    Some((sid, sk))
}

fn extract_baidu_qianfan_bearer_token_from_text(raw: &str) -> Option<String> {
    // Qianfan ModelBuilder (V2 OpenAI-compatible) bearer token format:
    // bce-v3/ALTAK-xxxx/xxxxxxxx...
    // We accept a broad base64url-ish charset.
    let re = regex::Regex::new(r"\bbce-v3/[0-9A-Za-z\-_]+/[0-9A-Za-z\-_]+\b").ok()?;
    re.find(raw).map(|m| m.as_str().trim().to_string())
}

fn extract_volc_ark_uuid_from_text(raw: &str) -> Option<String> {
    // The user's md file stores the Ark token as a UUID on a standalone line under the Volcengine section.
    let uuid_re =
        regex::Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
            .ok()?;

    let lines: Vec<&str> = raw.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        if !line.to_lowercase().contains("volcengine") && !line.contains("火山") {
            continue;
        }
        // Look ahead for a UUID-like token on subsequent lines.
        for j in (i + 1)..lines.len().min(i + 12) {
            let t = lines[j].trim();
            if t.is_empty() || t.starts_with("http://") || t.starts_with("https://") {
                continue;
            }
            if let Some(m) = uuid_re.find(t) {
                return Some(m.as_str().to_string());
            }
        }
    }

    // Fallback: first UUID in file (last resort).
    uuid_re.find(raw).map(|m| m.as_str().to_string())
}

fn find_repo_root_from_exe() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let mut cur = exe.parent()?.to_path_buf();

    // Walk up to find `tauri.conf.json` (dev build under apps/desktop/src-tauri/target/...).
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

fn repo_root_from_secrets_path(p: &Path) -> Option<std::path::PathBuf> {
    // If secrets is loaded from <repo>/secrets/ai.secrets.local.json, infer <repo>.
    let file = p.file_name()?.to_string_lossy().to_string();
    if file != "ai.secrets.local.json" && file != "ai.secrets.example.json" {
        return None;
    }
    let secrets_dir = p.parent()?;
    if secrets_dir.file_name()?.to_string_lossy() != "secrets" {
        return None;
    }
    Some(secrets_dir.parent()?.to_path_buf())
}

pub fn load_secrets(app: &AppHandle) -> Result<(AiSecrets, String), String> {
    let mut tried: Vec<String> = Vec::new();
    for p in candidate_paths(app) {
        tried.push(p.to_string_lossy().to_string());
        if !p.is_file() {
            continue;
        }
        let raw = std::fs::read_to_string(&p).map_err(|e| format!("读取 secrets 失败：{e}"))?;
        let parsed: SecretsFile =
            serde_json::from_str(&raw).map_err(|e| format!("解析 secrets JSON 失败：{e}"))?;

        let bm = parsed.bigmodel.unwrap_or(SecretsEntry {
            api_key: "".to_string(),
            api_keys: Vec::new(),
            base_url: "".to_string(),
            chat_model: "".to_string(),
        });
        let gm = parsed.gemini.unwrap_or(SecretsEntry {
            api_key: "".to_string(),
            api_keys: Vec::new(),
            base_url: "".to_string(),
            chat_model: "".to_string(),
        });
        let cf = parsed
            .cloudflare_workers_ai
            .unwrap_or(CloudflareWorkersAiEntry {
                api_token: "".to_string(),
                api_tokens: Vec::new(),
                account_id: "".to_string(),
                base_url: "".to_string(),
                chat_model: "".to_string(),
            });
        let bd = parsed.baidu_wenxin.unwrap_or(BaiduWenxinEntry {
            api_key: "".to_string(),
            secret_key: "".to_string(),
            base_url: "".to_string(),
            chat_model: "".to_string(),
        });
        let tx = parsed.tencent_hunyuan.unwrap_or(TencentHunyuanEntry {
            app_id: "".to_string(),
            secret_id: "".to_string(),
            secret_key: "".to_string(),
            base_url: "".to_string(),
            chat_model: "".to_string(),
        });

        let mut bm_keys: Vec<String> = bm
            .api_keys
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if bm_keys.is_empty() && !bm.api_key.trim().is_empty() {
            bm_keys.push(bm.api_key.trim().to_string());
        }

        let primary_bm = bm.api_key.trim().to_string().trim().to_string();
        let primary_bm = if !primary_bm.is_empty() {
            primary_bm
        } else {
            bm_keys.first().cloned().unwrap_or_default()
        };

        let mut secrets = AiSecrets {
            bigmodel_api_key: primary_bm,
            bigmodel_api_keys: bm_keys,
            bigmodel_base_url: {
                let u = trim_url(&bm.base_url);
                if u.is_empty() {
                    DEFAULT_BIGMODEL_BASE.to_string()
                } else {
                    u
                }
            },
            bigmodel_chat_model: {
                let m = bm.chat_model.trim().to_string();
                if m.is_empty() {
                    // Default used by digest.rs previously.
                    "glm-4.7-flash".to_string()
                } else {
                    m
                }
            },
            gemini_api_keys: {
                let mut keys: Vec<String> = gm
                    .api_keys
                    .iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if keys.is_empty() && !gm.api_key.trim().is_empty() {
                    keys.push(gm.api_key.trim().to_string());
                }
                keys
            },
            gemini_api_key: gm.api_key.trim().to_string(),
            gemini_base_url: {
                let u = trim_url(&gm.base_url);
                if u.is_empty() {
                    DEFAULT_GEMINI_BASE.to_string()
                } else {
                    u
                }
            },
            gemini_chat_model: {
                let m = gm.chat_model.trim().to_string();
                if m.is_empty() {
                    "gemini-2.0-flash".to_string()
                } else {
                    m
                }
            },
            cloudflare_workers_ai_tokens: {
                let mut toks: Vec<String> = cf
                    .api_tokens
                    .iter()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
                if toks.is_empty() && !cf.api_token.trim().is_empty() {
                    toks.push(cf.api_token.trim().to_string());
                }
                toks
            },
            cloudflare_workers_ai_account_id: cf.account_id.trim().to_string(),
            cloudflare_workers_ai_base_url: {
                let u = trim_url(&cf.base_url);
                if u.is_empty() {
                    "https://api.cloudflare.com/client/v4".to_string()
                } else {
                    u
                }
            },
            cloudflare_workers_ai_chat_model: {
                let m = cf.chat_model.trim().to_string();
                if m.is_empty() {
                    "@cf/meta/llama-3.1-8b-instruct".to_string()
                } else {
                    m
                }
            },
            baidu_wenxin_api_key: bd.api_key.trim().to_string(),
            baidu_wenxin_secret_key: bd.secret_key.trim().to_string(),
            baidu_wenxin_base_url: {
                let u = trim_url(&bd.base_url);
                if u.is_empty() {
                    "https://aip.baidubce.com".to_string()
                } else {
                    u
                }
            },
            baidu_wenxin_chat_model: {
                let m = bd.chat_model.trim().to_string();
                if m.is_empty() {
                    "ERNIE-Lite-8K-0308".to_string()
                } else {
                    m
                }
            },
            tencent_hunyuan_app_id: tx.app_id.trim().to_string(),
            tencent_hunyuan_secret_id: tx.secret_id.trim().to_string(),
            tencent_hunyuan_secret_key: tx.secret_key.trim().to_string(),
            tencent_hunyuan_base_url: {
                let u = trim_url(&tx.base_url);
                if u.is_empty() {
                    "https://hunyuan.tencentcloudapi.com".to_string()
                } else {
                    u
                }
            },
            tencent_hunyuan_chat_model: {
                let m = tx.chat_model.trim().to_string();
                if m.is_empty() {
                    "hunyuan-standard".to_string()
                } else {
                    m
                }
            },
            openai_compat: parsed.openai_compat,
        };

        // Keep embedding key in sync if only apiKeys is provided.
        if secrets.gemini_api_key.trim().is_empty() {
            secrets.gemini_api_key = secrets.gemini_api_keys.first().cloned().unwrap_or_default();
        }
        return Ok((secrets, p.to_string_lossy().to_string()));
    }
    Err(format!(
        "未找到 secrets 文件：ai.secrets.local.json（已尝试：{}）",
        tried.join(" | ")
    ))
}

pub fn list_summarize_providers(app: &AppHandle) -> Result<Vec<SummarizeProviderInfo>, String> {
    let (sec, _path) = load_secrets(app)?;
    let mut out: Vec<SummarizeProviderInfo> = Vec::new();

    // BigModel keys (can be multiple).
    for (idx, _k) in sec.bigmodel_api_keys.iter().enumerate() {
        out.push(SummarizeProviderInfo {
            id: format!("bigmodel:{}", idx + 1),
            name: format!("智谱 BigModel #{}", idx + 1),
            kind: "openai_compat".to_string(),
            base_url: sec.bigmodel_base_url.clone(),
            model: sec.bigmodel_chat_model.clone(),
        });
    }

    // User-defined OpenAI-compatible providers.
    for p in &sec.openai_compat {
        let id = p.id.trim();
        if id.is_empty() {
            continue;
        }
        let name = if p.name.trim().is_empty() {
            id.to_string()
        } else {
            p.name.trim().to_string()
        };
        let base_url = trim_url(&p.base_url);
        if base_url.is_empty() {
            continue;
        }
        let model = p.chat_model.trim().to_string();
        if model.is_empty() {
            continue;
        }
        out.push(SummarizeProviderInfo {
            id: format!("openaiCompat:{}", id),
            name,
            kind: "openai_compat".to_string(),
            base_url,
            model,
        });
    }

    // Gemini API providers (non-OpenAI).
    if !sec.gemini_api_keys.is_empty() {
        for (idx, k) in sec.gemini_api_keys.iter().enumerate() {
            if k.trim().is_empty() {
                continue;
            }
            out.push(SummarizeProviderInfo {
                id: format!("gemini:{}", idx + 1),
                name: format!("Google Gemini #{}", idx + 1),
                kind: "gemini".to_string(),
                base_url: sec.gemini_base_url.clone(),
                model: sec.gemini_chat_model.clone(),
            });
        }
    }

    // Cloudflare Workers AI providers (non-OpenAI).
    if !sec.cloudflare_workers_ai_tokens.is_empty()
        && !sec.cloudflare_workers_ai_account_id.trim().is_empty()
        && !sec.cloudflare_workers_ai_base_url.trim().is_empty()
        && !sec.cloudflare_workers_ai_chat_model.trim().is_empty()
    {
        let base = trim_url(&sec.cloudflare_workers_ai_base_url);
        let acct = sec.cloudflare_workers_ai_account_id.trim();
        let acct_base = format!("{base}/accounts/{acct}");
        for (idx, tok) in sec.cloudflare_workers_ai_tokens.iter().enumerate() {
            if tok.trim().is_empty() {
                continue;
            }
            out.push(SummarizeProviderInfo {
                id: format!("cloudflareWorkersAi:{}", idx + 1),
                name: format!("Cloudflare Workers AI #{}", idx + 1),
                kind: "cloudflare_workers_ai".to_string(),
                base_url: acct_base.clone(),
                model: sec.cloudflare_workers_ai_chat_model.clone(),
            });
        }
    }

    // Baidu Wenxin (ERNIE) provider (non-OpenAI).
    if !sec.baidu_wenxin_api_key.trim().is_empty() && !sec.baidu_wenxin_secret_key.trim().is_empty()
    {
        out.push(SummarizeProviderInfo {
            id: "baiduWenxin:1".to_string(),
            name: "百度文心 #1".to_string(),
            kind: "baidu_wenxin".to_string(),
            base_url: sec.baidu_wenxin_base_url.clone(),
            model: sec.baidu_wenxin_chat_model.clone(),
        });
    }

    // Tencent Hunyuan provider (non-OpenAI; TC3 signature).
    if !sec.tencent_hunyuan_secret_id.trim().is_empty()
        && !sec.tencent_hunyuan_secret_key.trim().is_empty()
    {
        out.push(SummarizeProviderInfo {
            id: "tencentHunyuan:1".to_string(),
            name: "腾讯混元 #1".to_string(),
            kind: "tencent_hunyuan".to_string(),
            base_url: sec.tencent_hunyuan_base_url.clone(),
            model: sec.tencent_hunyuan_chat_model.clone(),
        });
    }

    Ok(out)
}

pub fn resolve_summarize_providers(
    app: &AppHandle,
    picked_ids: &[String],
) -> Result<Vec<SummarizeProviderSecret>, String> {
    let (sec, _path) = load_secrets(app)?;
    let all = list_summarize_providers(app)?;

    let picked: Vec<String> = picked_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let use_all = picked.is_empty();
    let mut want: std::collections::HashSet<String> = std::collections::HashSet::new();
    if !use_all {
        want.extend(picked.into_iter());
    }

    let mut out: Vec<SummarizeProviderSecret> = Vec::new();
    for info in all {
        if !use_all && !want.contains(&info.id) {
            continue;
        }

        if info.id.starts_with("bigmodel:") {
            // bigmodel:1 => key index 0
            let idx: usize = info
                .id
                .split(':')
                .nth(1)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if idx == 0 || idx > sec.bigmodel_api_keys.len() {
                continue;
            }
            let api_key = sec.bigmodel_api_keys[idx - 1].trim().to_string();
            if api_key.is_empty() {
                continue;
            }
            out.push(SummarizeProviderSecret {
                id: info.id.clone(),
                name: info.name.clone(),
                kind: info.kind.clone(),
                base_url: info.base_url.clone(),
                api_key,
                model: info.model.clone(),
            });
            continue;
        }

        if info.id.starts_with("openaiCompat:") {
            let raw_id = info.id.trim_start_matches("openaiCompat:").to_string();
            let hit = sec.openai_compat.iter().find(|p| p.id.trim() == raw_id);
            if let Some(p) = hit {
                let api_key = p.api_key.trim().to_string();
                if api_key.is_empty() {
                    continue;
                }
                out.push(SummarizeProviderSecret {
                    id: info.id.clone(),
                    name: info.name.clone(),
                    kind: info.kind.clone(),
                    base_url: info.base_url.clone(),
                    api_key,
                    model: info.model.clone(),
                });
            }
            continue;
        }

        if info.id.starts_with("gemini:") {
            let idx: usize = info
                .id
                .split(':')
                .nth(1)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if idx == 0 || idx > sec.gemini_api_keys.len() {
                continue;
            }
            let api_key = sec.gemini_api_keys[idx - 1].trim().to_string();
            if api_key.is_empty() {
                continue;
            }
            out.push(SummarizeProviderSecret {
                id: info.id.clone(),
                name: info.name.clone(),
                kind: info.kind.clone(),
                base_url: info.base_url.clone(),
                api_key,
                model: info.model.clone(),
            });
            continue;
        }

        if info.id.starts_with("cloudflareWorkersAi:") {
            let idx: usize = info
                .id
                .split(':')
                .nth(1)
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if idx == 0 || idx > sec.cloudflare_workers_ai_tokens.len() {
                continue;
            }
            let api_key = sec.cloudflare_workers_ai_tokens[idx - 1].trim().to_string();
            if api_key.is_empty() {
                continue;
            }
            out.push(SummarizeProviderSecret {
                id: info.id.clone(),
                name: info.name.clone(),
                kind: info.kind.clone(),
                base_url: info.base_url.clone(),
                api_key,
                model: info.model.clone(),
            });
            continue;
        }

        if info.id == "baiduWenxin:1" {
            let api_key = sec.baidu_wenxin_api_key.trim();
            let secret_key = sec.baidu_wenxin_secret_key.trim();
            if api_key.is_empty() || secret_key.is_empty() {
                continue;
            }
            out.push(SummarizeProviderSecret {
                id: info.id.clone(),
                name: info.name.clone(),
                kind: info.kind.clone(),
                base_url: info.base_url.clone(),
                api_key: format!("{api_key}|{secret_key}"),
                model: info.model.clone(),
            });
            continue;
        }

        if info.id == "tencentHunyuan:1" {
            let sid = sec.tencent_hunyuan_secret_id.trim();
            let sk = sec.tencent_hunyuan_secret_key.trim();
            if sid.is_empty() || sk.is_empty() {
                continue;
            }
            // NOTE: Tencent Hunyuan is signed (TC3). Some accounts require AppId.
            // We accept both formats:
            // - "secretId|secretKey"
            // - "appId|secretId|secretKey"
            let app_id = sec.tencent_hunyuan_app_id.trim();
            let combo = if app_id.is_empty() {
                format!("{sid}|{sk}")
            } else {
                format!("{app_id}|{sid}|{sk}")
            };
            out.push(SummarizeProviderSecret {
                id: info.id.clone(),
                name: info.name.clone(),
                kind: info.kind.clone(),
                base_url: info.base_url.clone(),
                api_key: combo,
                model: info.model.clone(),
            });
            continue;
        }
    }

    Ok(out)
}

pub fn status(app: &AppHandle, st: &store::AppStore) -> Result<AiStatus, String> {
    let cfg = st.ai_settings().clone();
    match load_secrets(app) {
        Ok((sec, path)) => Ok(AiStatus {
            embed_provider: cfg.embed_provider,
            has_bigmodel_key: !sec.bigmodel_api_keys.is_empty()
                || !sec.bigmodel_api_key.trim().is_empty(),
            has_gemini_key: !sec.gemini_api_keys.is_empty()
                || !sec.gemini_api_key.trim().is_empty(),
            secrets_path: path,
        }),
        Err(e) => Ok(AiStatus {
            embed_provider: cfg.embed_provider,
            has_bigmodel_key: false,
            has_gemini_key: false,
            secrets_path: format!("(missing) {e}"),
        }),
    }
}

pub fn embed_texts(
    client: &Client,
    provider: &str,
    dim: usize,
    texts: &[String],
    st: &store::AiSettings,
    secrets: &AiSecrets,
) -> Result<Vec<Vec<f32>>, String> {
    let p = provider.trim().to_lowercase();
    match p.as_str() {
        "bigmodel" => embed_bigmodel(client, dim, texts, st, secrets),
        "gemini" => embed_gemini(client, dim, texts, st, secrets),
        "hash" => Err("hash 不支持远程 embeddings（应由 vector 模块本地生成）".to_string()),
        _ => Err(format!("不支持的 embed_provider：{provider}")),
    }
}

fn embed_bigmodel(
    client: &Client,
    dim: usize,
    texts: &[String],
    st: &store::AiSettings,
    secrets: &AiSecrets,
) -> Result<Vec<Vec<f32>>, String> {
    if secrets.bigmodel_api_key.trim().is_empty() {
        return Err("未配置 BigModel apiKey（secrets/ai.secrets.local.json）".to_string());
    }
    let model = st.bigmodel_embed_model.trim();
    if model.is_empty() {
        return Err("BigModel embed model 为空".to_string());
    }
    let base = trim_url(&secrets.bigmodel_base_url);
    let url = format!("{}/embeddings", base);
    let body = serde_json::json!({
        "model": model,
        "input": texts,
        "dimensions": dim as u64
    });

    let lock_id = lock_id_for_api_key("ai_key", secrets.bigmodel_api_key.trim());
    let text = with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header(
                "Authorization",
                format!("Bearer {}", secrets.bigmodel_api_key.trim()),
            )
            .json(&body)
            .send()
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("BigModel embeddings 请求失败：{e}"))?;
        resp.text()
            .map_err(|e| format!("读取 BigModel embeddings 响应失败：{e}"))
    })?;

    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析 BigModel embeddings 返回失败：{e}"))?;

    let arr = v
        .get("data")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    if arr.is_empty() {
        return Err("BigModel embeddings 返回为空（data=[]）".to_string());
    }

    let mut out: Vec<Vec<f32>> = Vec::new();
    for it in arr {
        let emb = it
            .get("embedding")
            .and_then(|x| x.as_array())
            .ok_or_else(|| "BigModel embeddings 缺少 embedding 字段".to_string())?;
        let mut vec: Vec<f32> = Vec::with_capacity(emb.len());
        for x in emb {
            let f = x.as_f64().unwrap_or(0.0) as f32;
            vec.push(f);
        }
        if vec.len() != dim {
            return Err(format!(
                "BigModel embeddings 维度不匹配：expect {dim}, got {}",
                vec.len()
            ));
        }
        out.push(vec);
    }

    Ok(out)
}

fn embed_gemini(
    client: &Client,
    dim: usize,
    texts: &[String],
    st: &store::AiSettings,
    secrets: &AiSecrets,
) -> Result<Vec<Vec<f32>>, String> {
    if secrets.gemini_api_key.trim().is_empty() {
        return Err("未配置 Gemini apiKey（secrets/ai.secrets.local.json）".to_string());
    }
    let model = st.gemini_embed_model.trim();
    if model.is_empty() {
        return Err("Gemini embed model 为空".to_string());
    }

    let base = trim_url(&secrets.gemini_base_url);
    let url = format!("{}/models/{}:batchEmbedContents", base, model);

    let requests: Vec<serde_json::Value> = texts
        .iter()
        .map(|t| {
            serde_json::json!({
                "model": format!("models/{}", model),
                "content": { "parts": [ { "text": t } ] },
                "outputDimensionality": dim as u64
            })
        })
        .collect();
    let body = serde_json::json!({ "requests": requests });

    let lock_id = lock_id_for_api_key("ai_key", secrets.gemini_api_key.trim());
    let text = with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header("x-goog-api-key", secrets.gemini_api_key.trim())
            .json(&body)
            .send()
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("Gemini embeddings 请求失败：{e}"))?;
        resp.text()
            .map_err(|e| format!("读取 Gemini embeddings 响应失败：{e}"))
    })?;

    let v: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 Gemini embeddings 返回失败：{e}"))?;

    let arr = v
        .get("embeddings")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    if arr.is_empty() {
        return Err("Gemini embeddings 返回为空（embeddings=[]）".to_string());
    }

    let mut out: Vec<Vec<f32>> = Vec::new();
    for it in arr {
        let values = it
            .get("values")
            .and_then(|x| x.as_array())
            .ok_or_else(|| "Gemini embeddings 缺少 values 字段".to_string())?;
        let mut vec: Vec<f32> = Vec::with_capacity(values.len());
        for x in values {
            let f = x.as_f64().unwrap_or(0.0) as f32;
            vec.push(f);
        }
        if vec.len() != dim {
            return Err(format!(
                "Gemini embeddings 维度不匹配：expect {dim}, got {}",
                vec.len()
            ));
        }
        out.push(vec);
    }

    Ok(out)
}
