// 对话摘要/压缩（V1）
//
// 目标：
// - 基于已抓取的 Gemini share 正文（messages/body_text），生成短摘要字段：
//   - one_liner（<=120字）
//   - digest（<=1000字）
//   - keywords（10~20）
//
// 设计原则：
// - “回看/导出”保留原始正文；“检索/向量化”使用摘要/分块，降低成本并提高检索稳定性
// - 允许多轮 LLM 压缩，但必须有护栏：有限重试 + 最终硬性截断，避免任务卡死

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai;
use crate::gemini_fetch::GeminiMessage;

pub const DEFAULT_BIGMODEL_CHAT_MODEL: &str = "glm-4.7-flash";

const ONE_LINER_MAX_CHARS: usize = 120;
const DIGEST_MAX_CHARS: usize = 1000;

const PER_MSG_MAX_CHARS: usize = 4000;
const CHUNK_MAX_CHARS: usize = 6000;
const SINGLE_SHOT_MAX_CHARS: usize = 16000;
// Guardrail for extremely long chats: sample a fixed number of chunks to avoid
// "never ending" batches and rate-limit storms on free-tier providers.
//
// 用户约束：最多只允许 16 个 chunk（超长对话也必须可控）。
const MAX_CHUNKS_PER_DOC: usize = 16;

// Some providers require extra auth handshakes (e.g. Baidu access_token) or signed requests (Tencent TC3).
// We keep tiny in-process caches here to avoid repeated handshakes during batch digest.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone)]
struct BaiduAccessToken {
    token: String,
    expires_at: std::time::Instant,
}

static BAIDU_TOKEN_CACHE: OnceLock<Mutex<HashMap<String, BaiduAccessToken>>> = OnceLock::new();

fn baidu_token_cache() -> &'static Mutex<HashMap<String, BaiduAccessToken>> {
    BAIDU_TOKEN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Default)]
pub struct ApiThrottle {
    pub min_interval_ms: u32,
    last_at: Option<std::time::Instant>,
    cooldown_until: Option<std::time::Instant>,
}

impl ApiThrottle {
    pub fn new(min_interval_ms: u32) -> Self {
        Self {
            min_interval_ms,
            last_at: None,
            cooldown_until: None,
        }
    }

    /// Force a minimum cooldown (best-effort) before the next request.
    /// If multiple cooldowns are requested, the longest wins.
    pub fn cooldown_ms(&mut self, ms: u64) {
        if ms == 0 {
            return;
        }
        let until = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        self.cooldown_until = Some(match self.cooldown_until {
            Some(prev) if prev > until => prev,
            _ => until,
        });
    }

    /// Returns how long `wait()` would sleep (cooldown_ms, interval_ms) at this moment.
    /// Best-effort only; actual sleep time may differ slightly due to scheduling.
    pub fn peek_wait_ms(&self) -> (u64, u64) {
        let now = std::time::Instant::now();
        let cooldown_ms = match self.cooldown_until {
            Some(until) if until > now => until.duration_since(now).as_millis() as u64,
            _ => 0,
        };
        let interval_ms = if self.min_interval_ms == 0 {
            0
        } else if let Some(t0) = self.last_at {
            let elapsed = t0.elapsed().as_millis() as u32;
            if elapsed < self.min_interval_ms {
                (self.min_interval_ms - elapsed) as u64
            } else {
                0
            }
        } else {
            0
        };
        (cooldown_ms, interval_ms)
    }

    pub fn wait(&mut self) {
        // If we previously detected rate limiting (429), enforce a longer cooldown.
        if let Some(until) = self.cooldown_until.take() {
            let now = std::time::Instant::now();
            if until > now {
                std::thread::sleep(until.duration_since(now));
            }
        }

        let ms = self.min_interval_ms;
        if ms == 0 {
            self.last_at = Some(std::time::Instant::now());
            return;
        }
        if let Some(t0) = self.last_at {
            let elapsed = t0.elapsed().as_millis() as u32;
            if elapsed < ms {
                std::thread::sleep(std::time::Duration::from_millis((ms - elapsed) as u64));
            }
        }
        self.last_at = Some(std::time::Instant::now());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestJob {
    pub library_id: String,
    pub row_id: i64,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DigestStatus {
    pub running: bool,
    pub queued: u64,
    pub done: u64,
    pub ok: u64,
    pub failed: u64,
    pub skipped: u64,
    pub current_title: String,
    pub current_url: String,
    pub message: String,
    pub started_at: String,
    pub finished_at: String,
}

#[derive(Debug, Default)]
pub struct DigestRuntime {
    pub stop: bool,
    pub status: DigestStatus,
}

#[derive(Debug, Clone)]
pub struct DigestOut {
    pub one_liner: String,
    pub digest: String,
    pub keywords: Vec<String>,
    pub source: String,
}

fn now_iso_utc() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return "".to_string();
    }
    let n = char_len(s);
    if n <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn is_http_429(err: &str) -> bool {
    err.starts_with("HTTP 429") || err.contains("429 Too Many Requests")
}

fn safe_reqwest_send_err(prefix: &str, e: reqwest::Error) -> String {
    // Avoid leaking secrets in URLs (e.g. ?key=... / ?access_token=...).
    let mut msg = prefix.to_string();
    if e.is_timeout() {
        msg.push_str("：超时");
    } else if e.is_connect() {
        msg.push_str("：连接失败");
    } else {
        msg.push_str("：请求失败");
    }
    if let Some(u) = e.url() {
        let mut u2 = u.clone();
        u2.set_query(None);
        msg.push_str(&format!(" url={}", u2));
    }
    msg
}

fn normalize_keywords(arr: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();
    for v in arr {
        let Some(s) = v.as_str() else { continue };
        let t = s.trim();
        if t.is_empty() {
            continue;
        }
        let key = t.to_lowercase();
        if seen.insert(key) {
            out.push(t.to_string());
        }
        if out.len() >= 20 {
            break;
        }
    }
    out
}

fn extract_json_object(s: &str) -> Result<Value, String> {
    let t = s.trim();
    if t.is_empty() {
        return Err("模型返回为空".to_string());
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        return Ok(v);
    }
    // Best-effort: find first {...} block.
    let start = t
        .find('{')
        .ok_or_else(|| "返回内容未找到 JSON 对象".to_string())?;
    let end = t
        .rfind('}')
        .ok_or_else(|| "返回内容未找到 JSON 结尾".to_string())?;
    if end <= start {
        return Err("返回内容 JSON 边界异常".to_string());
    }
    let sub = &t[start..=end];
    serde_json::from_str::<Value>(sub).map_err(|e| format!("解析 JSON 失败：{e}"))
}

fn strip_code_fences(raw: &str) -> String {
    let t = raw.trim();
    if !t.starts_with("```") {
        return t.to_string();
    }
    // Common pattern: ```json\n{...}\n```
    let mut lines = t.lines();
    let first = lines.next().unwrap_or("");
    if !first.trim_start().starts_with("```") {
        return t.to_string();
    }
    let mut inner = lines.collect::<Vec<&str>>().join("\n");
    if let Some(pos) = inner.rfind("```") {
        inner = inner[..pos].to_string();
    }
    inner.trim().to_string()
}

fn split_keywords_like(s: &str, max: usize) -> Vec<String> {
    let max = max.max(1).min(64);
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    // Try JSON array first: ["a","b"]
    let st = s.trim();
    if st.starts_with('[') && st.ends_with(']') {
        if let Ok(v) = serde_json::from_str::<Value>(st) {
            if let Some(arr) = v.as_array() {
                for it in normalize_keywords(arr) {
                    let k = it.trim();
                    if k.is_empty() {
                        continue;
                    }
                    let key = k.to_lowercase();
                    if seen.insert(key) {
                        out.push(k.to_string());
                    }
                    if out.len() >= max {
                        break;
                    }
                }
                return out;
            }
        }
    }

    for part in st.split(|ch: char| {
        matches!(
            ch,
            ',' | '，' | ';' | '；' | '、' | '|' | '/' | '\\' | '\n' | '\t' | '\r'
        ) || ch.is_whitespace()
    }) {
        let w = part.trim();
        if w.is_empty() {
            continue;
        }
        let key = w.to_lowercase();
        if seen.insert(key) {
            out.push(w.to_string());
        }
        if out.len() >= max {
            break;
        }
    }
    out
}

fn extract_keywords_fallback(raw: &str, max: usize) -> Vec<String> {
    for line in raw.lines() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        let lower = l.to_lowercase();
        if lower.starts_with("keywords") || l.starts_with("关键词") {
            let rest = l
                .splitn(2, |c| c == ':' || c == '：')
                .nth(1)
                .unwrap_or("")
                .trim();
            if rest.is_empty() {
                continue;
            }
            return split_keywords_like(rest, max);
        }
    }
    Vec::new()
}

fn extract_first_line_fallback(raw: &str) -> String {
    for line in raw.lines() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        // Remove common label prefixes.
        let l2 = l
            .trim_start_matches("one_liner")
            .trim_start_matches("one-liner")
            .trim_start_matches("一句话")
            .trim_start_matches("摘要")
            .trim()
            .trim_start_matches(|c: char| c == ':' || c == '：' || c == '-' || c == '—')
            .trim();
        if !l2.is_empty() {
            return l2.to_string();
        }
        return l.to_string();
    }
    raw.trim().to_string()
}

fn shorten_msg_text(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() {
        return "".to_string();
    }
    if char_len(t) <= PER_MSG_MAX_CHARS {
        return t.to_string();
    }
    truncate_chars(t, PER_MSG_MAX_CHARS)
}

fn messages_total_chars(msgs: &[GeminiMessage]) -> usize {
    msgs.iter().map(|m| char_len(m.text.trim())).sum()
}

fn render_messages(msgs: &[GeminiMessage]) -> String {
    let mut out = String::new();
    for m in msgs {
        let role = if m.role.trim() == "user" {
            "用户"
        } else {
            "Gemini"
        };
        let text = shorten_msg_text(&m.text);
        if text.trim().is_empty() {
            continue;
        }
        out.push_str(role);
        out.push_str("：");
        out.push_str(text.trim());
        out.push_str("\n\n");
    }
    out
}

fn split_into_chunks(msgs: &[GeminiMessage], chunk_max_chars: usize) -> Vec<String> {
    fn split_text_by_chars(s: &str, max_chars: usize) -> Vec<String> {
        if max_chars == 0 {
            return vec![s.to_string()];
        }
        let mut out: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut n: usize = 0;
        for ch in s.chars() {
            cur.push(ch);
            n += 1;
            if n >= max_chars {
                out.push(cur);
                cur = String::new();
                n = 0;
            }
        }
        if !cur.is_empty() {
            out.push(cur);
        }
        out
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    for m in msgs {
        let role = if m.role.trim() == "user" {
            "用户"
        } else {
            "Gemini"
        };
        let text = shorten_msg_text(&m.text);
        if text.trim().is_empty() {
            continue;
        }
        let piece = format!("{role}：{text}\n\n");
        // If a single message is already too long, we must hard-split it;
        // otherwise provider-specific chunkMax has no effect (e.g. Qianfan 5120 token limit).
        if char_len(&piece) > chunk_max_chars {
            if !cur.trim().is_empty() {
                chunks.push(cur);
                cur = String::new();
            }
            for seg in split_text_by_chars(&piece, chunk_max_chars) {
                if !seg.trim().is_empty() {
                    chunks.push(seg);
                }
            }
            continue;
        }
        if !cur.is_empty() && char_len(&cur) + char_len(&piece) > chunk_max_chars {
            chunks.push(cur);
            cur = String::new();
        }
        cur.push_str(&piece);
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    chunks
}

#[derive(Debug, Clone)]
struct Anchors {
    first_user: String,
    last_user: String,
    last_asst: String,
}

fn extract_anchors(msgs: &[GeminiMessage]) -> Anchors {
    let mut first_user = String::new();
    let mut last_user = String::new();
    let mut last_asst = String::new();

    for m in msgs {
        if m.role.trim() == "user" && first_user.is_empty() {
            first_user = shorten_msg_text(&m.text);
        }
        if m.role.trim() == "user" {
            last_user = shorten_msg_text(&m.text);
        } else {
            last_asst = shorten_msg_text(&m.text);
        }
    }

    Anchors {
        first_user: truncate_chars(first_user.trim(), 1200),
        last_user: truncate_chars(last_user.trim(), 1200),
        last_asst: truncate_chars(last_asst.trim(), 2400),
    }
}

fn build_openai_chat_request(model: &str, system: &str, user: &str) -> Value {
    serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ],
        "temperature": 0.2
    })
}

fn chat_raw_openai_compat(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if provider.api_key.trim().is_empty() {
        return Err("未配置摘要 API 的 apiKey（secrets/ai.secrets.local.json）".to_string());
    }
    let model = provider.model.trim();
    if model.is_empty() {
        return Err("摘要模型为空（chatModel）".to_string());
    }
    let base = provider.base_url.trim().trim_end_matches('/');
    let url = format!("{base}/chat/completions");
    let body = build_openai_chat_request(model, system_prompt, user_prompt);

    // Singleflight must cover the whole request lifecycle (including reading body),
    // otherwise providers with strict "concurrency" limits may still return 429.
    let lock_id = ai::lock_id_for_api_key("ai_key", provider.api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header(
                "Authorization",
                format!("Bearer {}", provider.api_key.trim()),
            )
            .json(&body)
            .send()
            .map_err(|e| format!("摘要 API 请求失败：{e}"))?;

        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取摘要 API 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        let mut msg = format!("HTTP {}: {}", status.as_u16(), snippet.trim());
        // Volcengine Ark (Doubao) commonly requires creating an Endpoint and using the Endpoint ID (ep-xxx) as `model`
        // for the OpenAI-compatible Chat Completions API.
        if base.contains("volces.com") || base.contains("volcengine") || base.contains("ark.") {
            msg.push_str("\n提示：火山 Ark（Doubao）可能需要先在控制台创建推理 Endpoint，并把 Endpoint ID（ep-xxxx）填到 chatModel；或先开通/激活目标模型后再试。");
        }
        return Err(msg);
    }

    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("解析摘要 API 返回失败：{e}"))?;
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
        return Err("摘要 API 返回为空（choices[0].message.content 为空）".to_string());
    }
    Ok(content)
}

fn baidu_model_to_suffix(model: &str) -> String {
    // Ported from songquanpeng/one-api (relay/adaptor/baidu/adaptor.go).
    let m = model.trim();
    if m.is_empty() {
        return "chat/completions".to_string();
    }
    let mut suffix = "chat/".to_string();
    match m {
        "ERNIE-4.0" | "ERNIE-Bot-4" | "ERNIE-4.0-8K" => suffix.push_str("completions_pro"),
        "ERNIE-Bot" => suffix.push_str("completions"),
        "ERNIE-Bot-turbo" => suffix.push_str("eb-instant"),
        "ERNIE-Speed" | "ERNIE-Speed-8K" => suffix.push_str("ernie_speed"),
        "ERNIE-Speed-128K" => suffix.push_str("ernie-speed-128k"),
        "ERNIE-3.5-8K" => suffix.push_str("completions"),
        "ERNIE-3.5-8K-0205" => suffix.push_str("ernie-3.5-8k-0205"),
        "ERNIE-3.5-8K-1222" => suffix.push_str("ernie-3.5-8k-1222"),
        "ERNIE-Bot-8K" => suffix.push_str("ernie_bot_8k"),
        "ERNIE-3.5-4K-0205" => suffix.push_str("ernie-3.5-4k-0205"),
        "ERNIE-Lite-8K-0922" => suffix.push_str("eb-instant"),
        "ERNIE-Lite-8K-0308" => suffix.push_str("ernie-lite-8k"),
        "ERNIE-Tiny-8K" => suffix.push_str("ernie-tiny-8k"),
        "BLOOMZ-7B" => suffix.push_str("bloomz_7b1"),
        other => suffix.push_str(&other.to_lowercase()),
    }
    suffix
}

fn baidu_get_access_token(
    client: &reqwest::blocking::Client,
    api_key_combo: &str,
) -> Result<String, String> {
    // api_key_combo format: "<apiKey>|<secretKey>"
    let parts: Vec<&str> = api_key_combo.split('|').collect();
    if parts.len() != 2 {
        return Err("Baidu apikey 格式错误：需要 \"apiKey|secretKey\"".to_string());
    }
    let client_id = parts[0].trim();
    let client_secret = parts[1].trim();
    if client_id.is_empty() || client_secret.is_empty() {
        return Err("Baidu apikey 为空：需要 \"apiKey|secretKey\"".to_string());
    }

    // Cache key (hashed) to avoid keeping raw credentials as map key.
    let cache_key = ai::lock_id_for_api_key("baidu_token", api_key_combo);

    // Fast path: valid cached token.
    if let Ok(map) = baidu_token_cache().lock() {
        if let Some(t) = map.get(&cache_key) {
            // Refresh if expiring soon (<= 5 minutes).
            if t.expires_at > std::time::Instant::now() + std::time::Duration::from_secs(300) {
                return Ok(t.token.clone());
            }
        }
    }

    // Singleflight per credential (avoid racing token refresh).
    let lock_id = ai::lock_id_for_api_key("baidu_token_sf", api_key_combo);
    ai::with_singleflight(&lock_id, || {
        // Re-check cache after acquiring lock.
        if let Ok(map) = baidu_token_cache().lock() {
            if let Some(t) = map.get(&cache_key) {
                if t.expires_at > std::time::Instant::now() + std::time::Duration::from_secs(300) {
                    return Ok(t.token.clone());
                }
            }
        }

        let resp = client
            .post("https://aip.baidubce.com/oauth/2.0/token")
            .header("Accept", "application/json")
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", client_id),
                ("client_secret", client_secret),
            ])
            .send()
            .map_err(|e| safe_reqwest_send_err("Baidu 获取 access_token 失败", e))?;

        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Baidu access_token 响应失败：{e}"))?;
        if !status.is_success() {
            let snippet: String = text.chars().take(260).collect();
            return Err(format!(
                "Baidu access_token HTTP {}: {}",
                status.as_u16(),
                snippet.trim()
            ));
        }

        let v: Value = serde_json::from_str(&text)
            .map_err(|e| format!("解析 Baidu access_token 返回失败：{e}"))?;
        if let Some(err) = v.get("error").and_then(|x| x.as_str()) {
            let desc = v
                .get("error_description")
                .and_then(|x| x.as_str())
                .unwrap_or("");
            return Err(format!("Baidu access_token error: {err} {desc}")
                .trim()
                .to_string());
        }

        let token = v
            .get("access_token")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let expires_in = v.get("expires_in").and_then(|x| x.as_i64()).unwrap_or(0);
        if token.is_empty() || expires_in <= 0 {
            let snippet: String = text.chars().take(260).collect();
            return Err(format!("Baidu access_token 返回异常：{}", snippet.trim()));
        }

        let expires_at =
            std::time::Instant::now() + std::time::Duration::from_secs(expires_in as u64);
        if let Ok(mut map) = baidu_token_cache().lock() {
            map.insert(
                cache_key.clone(),
                BaiduAccessToken {
                    token: token.clone(),
                    expires_at,
                },
            );
        }

        Ok(token)
    })
}

fn chat_raw_baidu_wenxin(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if provider.api_key.trim().is_empty() {
        return Err(
            "未配置 Baidu Wenxin apiKey/secretKey（secrets/ai.secrets.local.json）".to_string(),
        );
    }
    let model = provider.model.trim();
    if model.is_empty() {
        return Err("Baidu Wenxin chatModel 为空".to_string());
    }
    let base = provider.base_url.trim().trim_end_matches('/');
    let suffix = baidu_model_to_suffix(model);
    let token = baidu_get_access_token(client, provider.api_key.trim())?;
    let url = format!("{base}/rpc/2.0/ai_custom/v1/wenxinworkshop/{suffix}?access_token={token}");

    let body = serde_json::json!({
        "messages": [
            { "role": "user", "content": user_prompt }
        ],
        "system": system_prompt,
        "stream": false,
        "temperature": 0.2
    });

    // Baidu chat uses access_token; we still singleflight by credential string for stability.
    let lock_id = ai::lock_id_for_api_key("ai_key", provider.api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .json(&body)
            .send()
            .map_err(|e| safe_reqwest_send_err("Baidu Wenxin 请求失败", e))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Baidu Wenxin 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet.trim()));
    }

    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 Baidu Wenxin 返回失败：{e}"))?;
    let err_code = v.get("error_code").and_then(|x| x.as_i64()).unwrap_or(0);
    if err_code != 0 {
        let msg = v.get("error_msg").and_then(|x| x.as_str()).unwrap_or("");
        return Err(format!("Baidu Wenxin error_code={err_code}: {msg}")
            .trim()
            .to_string());
    }
    let content = v
        .get("result")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "Baidu Wenxin 返回为空（result 为空）。raw={}",
            snippet.trim()
        ));
    }
    Ok(content)
}

fn chat_raw_gemini(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    fn extract_first_url(s: &str) -> Option<String> {
        let pos = s.find("https://").or_else(|| s.find("http://"))?;
        let tail = &s[pos..];
        let mut end = tail.len();
        for (i, ch) in tail.char_indices() {
            if ch.is_whitespace() || ch == '"' || ch == '\'' {
                end = i;
                break;
            }
        }
        let mut url = tail[..end].trim().to_string();
        // Trim trailing punctuation (best-effort).
        while url.ends_with('.') || url.ends_with(',') || url.ends_with(')') || url.ends_with('…')
        {
            url.pop();
        }
        if url.is_empty() {
            None
        } else {
            Some(url)
        }
    }

    if provider.api_key.trim().is_empty() {
        return Err("未配置 Gemini API key（secrets/ai.secrets.local.json）".to_string());
    }
    let model = provider.model.trim();
    if model.is_empty() {
        return Err("Gemini chatModel 为空".to_string());
    }
    let base = provider.base_url.trim().trim_end_matches('/');
    // Use header-based API key to avoid leaking it in URLs/logs.
    let url = format!("{base}/models/{model}:generateContent");
    let body = serde_json::json!({
        "systemInstruction": { "parts": [ { "text": system_prompt } ] },
        "contents": [
            { "role": "user", "parts": [ { "text": user_prompt } ] }
        ],
        "generationConfig": { "temperature": 0.2 }
    });

    let lock_id = ai::lock_id_for_api_key("ai_key", provider.api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header("x-goog-api-key", provider.api_key.trim())
            .json(&body)
            .send()
            .map_err(|e| safe_reqwest_send_err("Gemini 请求失败", e))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Gemini 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        // Try to keep the most helpful part (full error.message and the "head to:" link).
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(msg) = v
                .get("error")
                .and_then(|x| x.get("message"))
                .and_then(|x| x.as_str())
            {
                let m = msg.trim();
                let snippet = truncate_chars(m, 300);
                let mut extra = String::new();
                if let Some(url) = extract_first_url(m) {
                    extra = format!("\n官方提示链接：{url}");
                }
                return Err(format!("HTTP {}: {}{}", status.as_u16(), snippet, extra));
            }
        }

        let snippet: String = text.chars().take(300).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet.trim()));
    }

    let v: Value = serde_json::from_str(&text).map_err(|e| format!("解析 Gemini 返回失败：{e}"))?;

    // candidates[0].content.parts[].text
    let mut out = String::new();
    if let Some(parts) = v
        .get("candidates")
        .and_then(|x| x.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            if let Some(t) = p.get("text").and_then(|x| x.as_str()) {
                if !t.trim().is_empty() {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(t.trim());
                }
            }
        }
    }
    if out.trim().is_empty() {
        // Sometimes Gemini returns promptFeedback / block reasons. Keep a small snippet for debugging.
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "Gemini 返回为空（candidates/parts 无 text）。raw={}",
            snippet.trim()
        ));
    }
    Ok(out)
}

fn chat_raw_cloudflare_workers_ai(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if provider.api_key.trim().is_empty() {
        return Err(
            "未配置 Cloudflare Workers AI API token（secrets/ai.secrets.local.json）".to_string(),
        );
    }
    let model = provider.model.trim();
    if model.is_empty() {
        return Err("Cloudflare Workers AI chatModel 为空".to_string());
    }
    let base = provider.base_url.trim().trim_end_matches('/');
    let url = format!("{base}/ai/run/{model}");

    // Workers AI REST API uses a simple {prompt} for LLMs.
    let prompt = format!("{system_prompt}\n\n{user_prompt}");
    let body = serde_json::json!({ "prompt": prompt });

    let lock_id = ai::lock_id_for_api_key("ai_key", provider.api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header(
                "Authorization",
                format!("Bearer {}", provider.api_key.trim()),
            )
            .json(&body)
            .send()
            .map_err(|e| format!("Cloudflare Workers AI 请求失败：{e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Cloudflare Workers AI 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet.trim()));
    }

    let v: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析 Cloudflare Workers AI 返回失败：{e}"))?;
    let content = v
        .get("result")
        .and_then(|x| x.get("response"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "Cloudflare Workers AI 返回为空（result.response 为空）。raw={}",
            snippet.trim()
        ));
    }
    Ok(content)
}

fn tencent_host_from_base(base_url: &str) -> String {
    let b = base_url.trim();
    let b = b
        .strip_prefix("https://")
        .or_else(|| b.strip_prefix("http://"))
        .unwrap_or(b);
    b.split('/').next().unwrap_or("").trim().to_string()
}

fn sha256_hex(s: &str) -> String {
    use sha2::Digest;
    let mut h = sha2::Sha256::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    type HmacSha256 = Hmac<sha2::Sha256>;
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC can take key of any size");
    mac.update(msg);
    mac.finalize().into_bytes().to_vec()
}

fn tencent_tc3_sign(
    secret_id: &str,
    secret_key: &str,
    timestamp: i64,
    host: &str,
    action: &str,
    payload: &str,
) -> String {
    // Ported from songquanpeng/one-api (relay/adaptor/tencent/main.go + adaptor.go).
    let action_lower = action.to_lowercase();
    let canonical_headers =
        format!("content-type:application/json\nhost:{host}\nx-tc-action:{action_lower}\n");
    let signed_headers = "content-type;host;x-tc-action";
    let hashed_payload = sha256_hex(payload);
    let canonical_request =
        format!("POST\n/\n\n{canonical_headers}\n{signed_headers}\n{hashed_payload}");

    let t = time::OffsetDateTime::from_unix_timestamp(timestamp)
        .unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    let date = format!("{:04}-{:02}-{:02}", t.year(), t.month() as u8, t.day());
    let credential_scope = format!("{date}/hunyuan/tc3_request");
    let string_to_sign = format!(
        "TC3-HMAC-SHA256\n{timestamp}\n{credential_scope}\n{}",
        sha256_hex(&canonical_request)
    );

    let secret_date = hmac_sha256(format!("TC3{secret_key}").as_bytes(), date.as_bytes());
    let secret_service = hmac_sha256(&secret_date, b"hunyuan");
    let secret_signing = hmac_sha256(&secret_service, b"tc3_request");
    let signature = hex::encode(hmac_sha256(&secret_signing, string_to_sign.as_bytes()));

    format!(
        "TC3-HMAC-SHA256 Credential={secret_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    )
}

fn chat_raw_tencent_hunyuan(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    // api_key format:
    // - "secretId|secretKey" OR
    // - "appId|secretId|secretKey" (appId may be required for some accounts)
    let parts: Vec<&str> = provider.api_key.split('|').collect();
    let (secret_id, secret_key) = match parts.as_slice() {
        [sid, sk] => (sid.trim(), sk.trim()),
        [_, sid, sk] => (sid.trim(), sk.trim()),
        _ => return Err("Tencent Hunyuan 密钥格式错误：需要 \"secretId|secretKey\" 或 \"appId|secretId|secretKey\"".to_string()),
    };
    if secret_id.is_empty() || secret_key.is_empty() {
        return Err("Tencent Hunyuan secretId/secretKey 为空".to_string());
    }

    let model = provider.model.trim();
    if model.is_empty() {
        return Err("Tencent Hunyuan chatModel 为空".to_string());
    }

    let base = provider.base_url.trim().trim_end_matches('/');
    let url = format!("{base}/");
    let host = tencent_host_from_base(base);
    if host.is_empty() {
        return Err("Tencent Hunyuan baseUrl 无法解析 host".to_string());
    }

    let timestamp = time::OffsetDateTime::now_utc().unix_timestamp();
    let action = "ChatCompletions";
    let version = "2023-09-01";

    let body = serde_json::json!({
        "Model": model,
        "Messages": [
            { "Role": "system", "Content": system_prompt },
            { "Role": "user", "Content": user_prompt }
        ],
        "Stream": false,
        "Temperature": 0.2
    });
    let payload =
        serde_json::to_string(&body).map_err(|e| format!("序列化 Tencent 请求失败：{e}"))?;
    let auth = tencent_tc3_sign(secret_id, secret_key, timestamp, &host, action, &payload);

    let lock_id = ai::lock_id_for_api_key("ai_key", provider.api_key.trim());
    let (status, text) = ai::with_singleflight(&lock_id, || {
        let resp = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Authorization", auth)
            .header("X-TC-Action", action)
            .header("X-TC-Version", version)
            .header("X-TC-Timestamp", timestamp.to_string())
            .body(payload.clone())
            .send()
            .map_err(|e| format!("Tencent Hunyuan 请求失败：{e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| format!("读取 Tencent Hunyuan 响应失败：{e}"))?;
        Ok((status, text))
    })?;
    if !status.is_success() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet.trim()));
    }

    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 Tencent Hunyuan 返回失败：{e}"))?;
    let resp_obj = v
        .get("Response")
        .ok_or_else(|| "Tencent 返回缺少 Response 字段".to_string())?;
    if let Some(code) = resp_obj
        .get("Error")
        .and_then(|x| x.get("Code"))
        .and_then(|x| x.as_str())
    {
        if !code.trim().is_empty() {
            let msg = resp_obj
                .get("Error")
                .and_then(|x| x.get("Message"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            return Err(format!("Tencent Hunyuan error {code}: {msg}")
                .trim()
                .to_string());
        }
    }
    let content = resp_obj
        .get("Choices")
        .and_then(|x| x.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("Message"))
        .and_then(|m| m.get("Content"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        let snippet: String = text.chars().take(260).collect();
        return Err(format!(
            "Tencent Hunyuan 返回为空（Choices[0].Message.Content 为空）。raw={}",
            snippet.trim()
        ));
    }
    Ok(content)
}

fn provider_chat_raw(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    match provider.kind.trim() {
        "openai_compat" => chat_raw_openai_compat(client, provider, system_prompt, user_prompt),
        "gemini" => chat_raw_gemini(client, provider, system_prompt, user_prompt),
        "cloudflare_workers_ai" => {
            chat_raw_cloudflare_workers_ai(client, provider, system_prompt, user_prompt)
        }
        "baidu_wenxin" => chat_raw_baidu_wenxin(client, provider, system_prompt, user_prompt),
        "tencent_hunyuan" => chat_raw_tencent_hunyuan(client, provider, system_prompt, user_prompt),
        other => Err(format!("不支持的摘要 provider.kind：{other}")),
    }
}

fn summarize_chunk_json(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    chunk_text: &str,
) -> Result<(String, Vec<String>), String> {
    let mut noop = |_msg: String, _min_interval_ms: u32| {};
    summarize_chunk_json_inner(client, provider, throttle, retries, chunk_text, &mut noop)
}

fn summarize_chunk_json_inner<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    chunk_text: &str,
    on_log: &mut F,
) -> Result<(String, Vec<String>), String> {
    let system = "你是一个中文助手，任务是把很长的 Gemini 对话压缩为“可检索摘要”。只输出 JSON。";
    let user = format!(
        "你将收到一段对话片段（按顺序，包含“用户：.../Gemini：...”）。\n\
请输出严格 JSON（不要输出解释），格式：\n\
{{\"chunk_summary\":\"...\",\"chunk_keywords\":[\"...\"]}}\n\
要求：\n\
- chunk_summary：<=200字\n\
- chunk_keywords：1~8 个关键词/短语\n\
\n\
对话片段：\n<<<\n{chunk_text}\n>>>"
    );

    let raw0 = provider_chat_with_purpose_inner(
        client,
        provider,
        system,
        &user,
        throttle,
        retries,
        "摘要/分块",
        on_log,
    )?;
    let raw = strip_code_fences(&raw0);
    match extract_json_object(&raw) {
        Ok(v) => {
            let summary = v
                .get("chunk_summary")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let keywords = v
                .get("chunk_keywords")
                .and_then(|x| x.as_array())
                .map(|a| normalize_keywords(a))
                .unwrap_or_default();
            if summary.is_empty() {
                return Err("chunk_summary 为空".to_string());
            }
            Ok((truncate_chars(&summary, 260), keywords))
        }
        Err(_) => {
            // Fallback: if provider didn't return valid JSON, keep a best-effort summary
            // instead of failing the whole job (common on free tiers / openai-compat backends).
            let summary = truncate_chars(raw.trim(), 260);
            let keywords = extract_keywords_fallback(&raw, 8);
            if summary.trim().is_empty() {
                return Err("chunk_summary 为空".to_string());
            }
            Ok((summary, keywords))
        }
    }
}

fn summarize_final_json(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    anchors: &Anchors,
    material: &str,
) -> Result<DigestOut, String> {
    let mut noop = |_msg: String, _min_interval_ms: u32| {};
    summarize_final_json_inner(
        client, provider, throttle, retries, anchors, material, &mut noop,
    )
}

fn summarize_final_json_inner<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    anchors: &Anchors,
    material: &str,
    on_log: &mut F,
) -> Result<DigestOut, String> {
    let system = "你是一个中文助手，帮助用户把长对话压缩成“检索摘要”。只输出 JSON。";
    let user = format!(
        "为“对话检索”生成摘要。\n\
请输出严格 JSON（不要输出解释），格式：\n\
{{\"one_liner\":\"...\",\"digest\":\"...\",\"keywords\":[\"...\"]}}\n\
要求：\n\
- one_liner：<= {ONE_LINER_MAX_CHARS} 字\n\
- digest：<= {DIGEST_MAX_CHARS} 字（包含关键名词/结论/步骤/数字，便于语义检索）\n\
- keywords：10~20 个关键词/短语\n\
\n\
锚点（用于提升检索准确度）：\n\
- 首条用户问题：{first}\n\
- 最近一轮用户需求：{last_u}\n\
- 最近一轮 Gemini 回答：{last_a}\n\
\n\
材料（可能是“对话全文”或“分块摘要列表”）：\n<<<\n{material}\n>>>",
        first = anchors.first_user,
        last_u = anchors.last_user,
        last_a = anchors.last_asst
    );

    let raw0 = provider_chat_with_purpose_inner(
        client,
        provider,
        system,
        &user,
        throttle,
        retries,
        "摘要/汇总",
        on_log,
    )?;
    let raw = strip_code_fences(&raw0);
    let source = format!(
        "ai:{}:{}@{}",
        provider.kind.trim(),
        provider.model.trim(),
        now_iso_utc()
    );
    match extract_json_object(&raw) {
        Ok(v) => {
            let one_liner = v
                .get("one_liner")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let digest = v
                .get("digest")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let keywords = v
                .get("keywords")
                .and_then(|x| x.as_array())
                .map(|a| normalize_keywords(a))
                .unwrap_or_default();

            if digest.trim().is_empty() && one_liner.trim().is_empty() {
                return Err("模型未返回 digest/one_liner".to_string());
            }

            Ok(DigestOut {
                one_liner: truncate_chars(one_liner.trim(), ONE_LINER_MAX_CHARS),
                digest: truncate_chars(digest.trim(), DIGEST_MAX_CHARS),
                keywords,
                source,
            })
        }
        Err(_) => {
            // Fallback: treat the raw model output as digest text.
            let digest = truncate_chars(raw.trim(), DIGEST_MAX_CHARS);
            let one_liner = truncate_chars(
                extract_first_line_fallback(&raw).trim(),
                ONE_LINER_MAX_CHARS,
            );
            let keywords = extract_keywords_fallback(&raw, 20);
            if digest.trim().is_empty() && one_liner.trim().is_empty() {
                return Err("模型返回为空".to_string());
            }
            Ok(DigestOut {
                one_liner,
                digest,
                keywords,
                source: format!("{source}|fmt=fallback_text"),
            })
        }
    }
}

fn refine_to_limits(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    anchors: &Anchors,
    prev: &DigestOut,
) -> Result<DigestOut, String> {
    let mut noop = |_msg: String, _min_interval_ms: u32| {};
    refine_to_limits_inner(
        client, provider, throttle, retries, anchors, prev, &mut noop,
    )
}

fn refine_to_limits_inner<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    anchors: &Anchors,
    prev: &DigestOut,
    on_log: &mut F,
) -> Result<DigestOut, String> {
    let system = "你是一个中文助手，任务是把摘要进一步压缩到严格字数上限。只输出 JSON。";
    let user = format!(
        "请把下面 JSON 压缩到严格上限，并保持 JSON 格式不变（不要输出解释）。\n\
上限：one_liner<= {ONE_LINER_MAX_CHARS} 字，digest<= {DIGEST_MAX_CHARS} 字，keywords 10~20。\n\
注意：摘要要围绕锚点组织。\n\
\n\
锚点：\n- 首条用户问题：{first}\n- 最近一轮用户需求：{last_u}\n- 最近一轮 Gemini 回答：{last_a}\n\
\n\
输入 JSON：\n{json}",
        first = anchors.first_user,
        last_u = anchors.last_user,
        last_a = anchors.last_asst,
        json = serde_json::json!({
            "one_liner": prev.one_liner,
            "digest": prev.digest,
            "keywords": prev.keywords
        })
    );

    let raw0 = provider_chat_with_purpose_inner(
        client,
        provider,
        system,
        &user,
        throttle,
        retries,
        "摘要/压缩",
        on_log,
    )?;
    let raw = strip_code_fences(&raw0);
    let v = extract_json_object(&raw)?;
    let one_liner = v
        .get("one_liner")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let digest = v
        .get("digest")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let keywords = v
        .get("keywords")
        .and_then(|x| x.as_array())
        .map(|a| normalize_keywords(a))
        .unwrap_or_else(|| prev.keywords.clone());

    Ok(DigestOut {
        one_liner: truncate_chars(one_liner.trim(), ONE_LINER_MAX_CHARS),
        digest: truncate_chars(digest.trim(), DIGEST_MAX_CHARS),
        keywords,
        source: prev.source.clone(),
    })
}

fn provider_chat_with_purpose_inner<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
    throttle: &mut ApiThrottle,
    retries: u32,
    purpose: &str,
    on_log: &mut F,
) -> Result<String, String> {
    fn quota_help_text(provider: &ai::SummarizeProviderSecret) -> &'static str {
        if provider.id.starts_with("gemini:") || provider.kind == "gemini" {
            // Official links surfaced by Gemini API errors:
            // - https://ai.google.dev/gemini-api/docs/rate-limits
            // - https://ai.dev/usage?tab=rate-limit
            "相关链接（Gemini 配额/限流/免费额度）：\n\
- API Key：https://aistudio.google.com/app/apikey\n\
- 用量/限流面板：https://ai.dev/usage?tab=rate-limit\n\
- Quota/Rate limit 文档：https://ai.google.dev/gemini-api/docs/rate-limits\n"
        } else {
            ""
        }
    }

    fn is_quota_exhausted(provider: &ai::SummarizeProviderSecret, err: &str) -> bool {
        // 429 但本质是“余额/配额不足/未开通计费”，继续重试通常无意义。
        // 注意：不同厂商文案不同，做 best-effort 匹配。
        let t = err.trim().to_lowercase();
        if t.is_empty() {
            return false;
        }
        let is_gemini = provider.id.starts_with("gemini:") || provider.kind.trim() == "gemini";
        if is_gemini && t.contains("exceeded your current quota") {
            // Gemini 免费层经常会把“免费额度耗尽/配额超限”也描述成 plan/billing。
            // 对批量摘要来说，这通常是“短时间内不会恢复”的情况，因此视为不可恢复（跳过该 Provider）。
            return true;
        }
        // OpenAI-style
        // NOTE: "You exceeded your current quota, please check your plan and billing details"
        // also appears in some *rate limit/quota* scenarios (e.g. Gemini free tier).
        // So we only treat it as "quota/billing exhausted" when there is a stronger signal.
        if t.contains("insufficient_quota") || t.contains("insufficient quota") {
            return true;
        }
        if t.contains("billing is not enabled")
            || t.contains("enable billing")
            || t.contains("billing account")
            || t.contains("no billing")
        {
            return true;
        }
        // 中文常见文案
        if t.contains("余额不足")
            || t.contains("配额不足")
            || t.contains("配额耗尽")
            || t.contains("额度不足")
            || t.contains("账号欠费")
            || t.contains("欠费")
        {
            return true;
        }
        false
    }

    fn is_code_1302(err: &str) -> bool {
        // BigModel: code=1302 usually means concurrency/QPS limit.
        // We only have a snippet of the body, so do best-effort matching.
        err.contains("\"code\":\"1302\"")
            || err.contains("\"code\":1302")
            || err.contains("1302")
                && (err.contains("并发") || err.contains("concurrency") || err.contains("limit"))
    }

    let mut last_err: Option<String> = None;
    let is_bigmodel = provider.id.starts_with("bigmodel:")
        || provider
            .base_url
            .to_lowercase()
            .contains("open.bigmodel.cn");
    for attempt in 0..=retries {
        // Best-effort: log upcoming waits (cooldown / min-interval).
        let (cooldown_ms, interval_ms) = throttle.peek_wait_ms();
        if cooldown_ms > 0 || interval_ms > 0 {
            on_log(
                format!(
                    "[{purpose}] 等待：cooldown={}ms interval={}ms（minIntervalMs={}）",
                    cooldown_ms, interval_ms, throttle.min_interval_ms
                ),
                throttle.min_interval_ms,
            );
        }
        on_log(
            format!(
                "[{purpose}] 请求：attempt {}/{}（model={}）",
                attempt + 1,
                retries + 1,
                provider.model.trim()
            ),
            throttle.min_interval_ms,
        );

        throttle.wait();
        match provider_chat_raw(client, provider, system_prompt, user_prompt) {
            Ok(x) => return Ok(x),
            Err(e) => {
                let hit_429 = is_http_429(&e);
                let hit_1302 = hit_429 && is_bigmodel && is_code_1302(&e);
                let quota = hit_429 && is_quota_exhausted(provider, &e);
                on_log(
                    format!(
                        "[{purpose}] 错误：attempt {}/{} | {}",
                        attempt + 1,
                        retries + 1,
                        truncate_chars(e.trim(), 180)
                    ),
                    throttle.min_interval_ms,
                );
                last_err = Some(e.clone());
                // Adaptive backoff:
                // - 429: rate/concurrency limit; slow down aggressively and keep the cooldown for subsequent jobs.
                // - other errors: small linear backoff.
                if attempt < retries {
                    if hit_429 {
                        if quota {
                            // 不可恢复：直接返回，让上层把该 Provider 视为“当前不可用”。
                            on_log(
                                format!(
                                    "[{purpose}] 判定：quota/计费问题（429）-> 本次不再重试，将自动跳过该 Provider"
                                ),
                                throttle.min_interval_ms,
                            );
                            return Err(format!(
                                "{purpose} API 配额耗尽/不可用（HTTP 429 quota）。系统将自动跳过该 Provider。\n{}\n原始错误：{e}",
                                quota_help_text(provider).trim()
                            ));
                        }

                        // Once we hit 429, increase spacing between calls to reduce repeated throttling.
                        // 1302 (BigModel) often needs much larger gaps; make this *adaptive* (not a fixed cap).
                        let base = if hit_1302 { 2500u32 } else { 1800u32 };
                        let prev = throttle.min_interval_ms.max(base);
                        let next = if throttle.min_interval_ms < base {
                            base
                        } else {
                            // multiplicative backoff finds a stable interval fast without user tuning
                            let factor = if hit_1302 { 1.6f64 } else { 1.4f64 };
                            let mut n = ((prev as f64) * factor).round() as u32;
                            // ensure progress even when rounding
                            n = n.max(prev.saturating_add(200));
                            n
                        };
                        // Cap depends on provider: BigModel 1302 sometimes needs much larger spacing
                        // than the generic 15s cap.
                        let cap = if hit_1302 { 60_000u32 } else { 15_000u32 };
                        throttle.min_interval_ms = next.min(cap);

                        // 对 429：不要在单次调用里做长时间指数退避（会导致 UI 误以为“卡死”）。
                        // 交给上层队列做“跨 Provider 迁移 + 运行时记忆/自适应”。
                        let mut ms = if hit_1302 { 60_000u64 } else { 30_000u64 };
                        // attempt 越大，说明同一段逻辑里已多次碰到 429；稍微更保守。
                        ms = ms.saturating_add((attempt as u64) * 5_000).min(120_000);
                        throttle.cooldown_ms(ms);
                        on_log(
                            format!(
                                "[{purpose}] 自适应：命中 429{} -> minIntervalMs={} + cooldown={}ms（本次立即返回，交由队列重试/迁移）",
                                if hit_1302 { "(1302)" } else { "" },
                                throttle.min_interval_ms,
                                ms
                            ),
                            throttle.min_interval_ms,
                        );
                        let help = quota_help_text(provider).trim();
                        let base_msg = format!(
                            "{purpose} API 触发限流（HTTP 429）。系统已自动执行：\n- 提高该 Provider 的 minIntervalMs\n- 增加冷却时间（cooldown）\n并会在后续任务中自动重试/迁移。\n原始错误：{e}"
                        );
                        let msg = if help.is_empty() {
                            base_msg
                        } else {
                            format!("{base_msg}\n{help}")
                        };
                        return Err(msg);
                    } else {
                        let ms = 600 * (attempt as u64 + 1);
                        throttle.cooldown_ms(ms);
                        on_log(
                            format!(
                                "[{purpose}] 自适应：cooldown={}ms（minIntervalMs={}）",
                                ms, throttle.min_interval_ms
                            ),
                            throttle.min_interval_ms,
                        );
                    }
                }
            }
        }
    }
    let e = last_err.unwrap_or_else(|| format!("{purpose} API 未知错误"));
    if is_http_429(&e) {
        if is_quota_exhausted(provider, &e) {
            return Err(format!(
                "{purpose} API 配额耗尽/不可用（HTTP 429 quota）。系统将自动跳过该 Provider。\n{}\n原始错误：{e}",
                quota_help_text(provider).trim()
            ));
        }
        // Ensure subsequent jobs won't immediately hit 429 again.
        throttle.min_interval_ms = throttle.min_interval_ms.max(2500);
        throttle.cooldown_ms(60_000);
        on_log(
            format!(
                "[{purpose}] 自适应：最终判定 429 -> minIntervalMs={} + cooldown=60000ms（该任务将交由队列自动重试/迁移）",
                throttle.min_interval_ms
            ),
            throttle.min_interval_ms,
        );
        let help = quota_help_text(provider).trim();
        let base_msg = format!(
            "{purpose} API 触发限流（HTTP 429）。系统已自动执行：\n- 提高该 Provider 的 minIntervalMs\n- 增加冷却时间（cooldown）\n并会在后续任务中自动重试/迁移。\n原始错误：{e}"
        );
        let msg = if help.is_empty() {
            base_msg
        } else {
            format!("{base_msg}\n{help}")
        };
        return Err(msg);
    }
    Err(e)
}

pub fn provider_chat_with_purpose(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
    throttle: &mut ApiThrottle,
    retries: u32,
    purpose: &str,
) -> Result<String, String> {
    let mut noop = |_msg: String, _min_interval_ms: u32| {};
    provider_chat_with_purpose_inner(
        client,
        provider,
        system_prompt,
        user_prompt,
        throttle,
        retries,
        purpose,
        &mut noop,
    )
}

pub fn provider_chat(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    system_prompt: &str,
    user_prompt: &str,
    throttle: &mut ApiThrottle,
    retries: u32,
) -> Result<String, String> {
    provider_chat_with_purpose(
        client,
        provider,
        system_prompt,
        user_prompt,
        throttle,
        retries,
        "摘要",
    )
}

pub fn summarize_messages_with_provider(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    msgs: &[GeminiMessage],
) -> Result<DigestOut, String> {
    let mut noop = |_msg: String, _min_interval_ms: u32| {};
    summarize_messages_with_provider_inner(client, provider, throttle, retries, msgs, &mut noop)
}

pub fn summarize_messages_with_provider_with_log<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    msgs: &[GeminiMessage],
    on_log: &mut F,
) -> Result<DigestOut, String> {
    summarize_messages_with_provider_inner(client, provider, throttle, retries, msgs, on_log)
}

fn summarize_messages_with_provider_inner<F: FnMut(String, u32)>(
    client: &reqwest::blocking::Client,
    provider: &ai::SummarizeProviderSecret,
    throttle: &mut ApiThrottle,
    retries: u32,
    msgs: &[GeminiMessage],
    on_log: &mut F,
) -> Result<DigestOut, String> {
    if msgs.is_empty() {
        return Err("messages 为空".to_string());
    }

    let anchors = extract_anchors(msgs);

    let total = messages_total_chars(msgs);
    let kind = provider.kind.trim();
    let base_lower = provider.base_url.trim().to_lowercase();
    let is_cloudflare = kind == "cloudflare_workers_ai";
    let is_qianfan =
        kind == "openai_compat" && (base_lower.contains("qianfan") || base_lower.contains("baidu"));

    let single_shot_limit = if is_cloudflare {
        // Workers AI models may return empty output when prompt tokens exceed their internal limits.
        // Use a more conservative threshold to force chunking earlier.
        8000usize
    } else if is_qianfan {
        // Baidu Qianfan OpenAI-compat sometimes returns "input token limit is 5120".
        // Be conservative to reduce 400 invalid_argument.
        8000usize
    } else {
        SINGLE_SHOT_MAX_CHARS
    };

    // Chunk size should also be provider-aware. Some providers have smaller effective context windows.
    let chunk_max_chars = if is_cloudflare {
        3500usize
    } else if is_qianfan {
        3000usize
    } else {
        CHUNK_MAX_CHARS
    };
    on_log(
        format!(
            "摘要：开始（messages={} total_chars={} model={} minIntervalMs={}）",
            msgs.len(),
            total,
            provider.model.trim(),
            throttle.min_interval_ms
        ),
        throttle.min_interval_ms,
    );

    let mut out = if total <= single_shot_limit {
        on_log(
            format!("摘要：单次模式（<= {single_shot_limit} chars）"),
            throttle.min_interval_ms,
        );
        let material = render_messages(msgs);
        summarize_final_json_inner(
            client, provider, throttle, retries, &anchors, &material, on_log,
        )?
    } else {
        let chunks = split_into_chunks(msgs, chunk_max_chars);
        let total_chunks = chunks.len();

        // If the chat is extremely long, we sample a fixed number of chunks instead of
        // summarizing every single one. This keeps cost and latency bounded.
        let indices: Vec<usize> = if total_chunks <= MAX_CHUNKS_PER_DOC {
            (0..total_chunks).collect()
        } else {
            let keep = MAX_CHUNKS_PER_DOC;
            // Evenly sample across the whole chat so "head/middle/tail" are all represented.
            // Indices are within [0, total_chunks-1] and monotonic.
            let denom = keep.saturating_sub(1).max(1);
            let last = total_chunks.saturating_sub(1);
            (0..keep).map(|i| (i * last) / denom).collect()
        };

        if total_chunks > indices.len() {
            on_log(
                format!(
                    "摘要：分块模式（chunks={} chunkMax={}）=> 采样 {} chunks（避免超长对话卡死）",
                    total_chunks,
                    chunk_max_chars,
                    indices.len()
                ),
                throttle.min_interval_ms,
            );
        } else {
            on_log(
                format!(
                    "摘要：分块模式（chunks={} chunkMax={}）",
                    total_chunks, chunk_max_chars
                ),
                throttle.min_interval_ms,
            );
        }
        let mut summaries: Vec<String> = Vec::new();
        let mut kws: Vec<String> = Vec::new();
        for (pos, idx) in indices.iter().copied().enumerate() {
            let ch = chunks.get(idx).map(|s| s.as_str()).unwrap_or("");
            on_log(
                format!(
                    "摘要：chunk {}/{} 开始（orig {}/{}, chars={}）",
                    pos + 1,
                    indices.len(),
                    idx + 1,
                    total_chunks,
                    char_len(ch)
                ),
                throttle.min_interval_ms,
            );
            let (s, k) =
                summarize_chunk_json_inner(client, provider, throttle, retries, ch, on_log)?;
            summaries.push(format!("({}/{}) {}", idx + 1, total_chunks, s));
            kws.extend(k);
        }
        // Merge keywords from chunks as a weak prior; final model will output its own.
        let mut uniq = std::collections::HashSet::<String>::new();
        kws.retain(|x| uniq.insert(x.to_lowercase()));
        kws.truncate(20);

        let material = summaries.join("\n");
        on_log(
            "摘要：汇总 chunk 摘要（final）".to_string(),
            throttle.min_interval_ms,
        );
        let mut o = summarize_final_json_inner(
            client, provider, throttle, retries, &anchors, &material, on_log,
        )?;
        if o.keywords.is_empty() {
            o.keywords = kws;
        }
        o
    };

    // Guardrail: if still over limit (model sometimes ignores), try once to refine.
    let need_refine =
        char_len(&out.one_liner) > ONE_LINER_MAX_CHARS || char_len(&out.digest) > DIGEST_MAX_CHARS;
    if need_refine {
        on_log(
            "摘要：超长，进入二次压缩（refine）".to_string(),
            throttle.min_interval_ms,
        );
        out = refine_to_limits_inner(client, provider, throttle, retries, &anchors, &out, on_log)
            .unwrap_or(out);
    }

    // Hard truncation as final safety.
    out.one_liner = truncate_chars(out.one_liner.trim(), ONE_LINER_MAX_CHARS);
    out.digest = truncate_chars(out.digest.trim(), DIGEST_MAX_CHARS);
    if out.keywords.len() > 20 {
        out.keywords.truncate(20);
    }
    if out.keywords.len() < 10 {
        // Keep it simple: allow fewer keywords; UI/检索层可容忍。
    }

    on_log(
        format!(
            "摘要：结束（one_liner_chars={} digest_chars={} keywords={}）",
            char_len(&out.one_liner),
            char_len(&out.digest),
            out.keywords.len()
        ),
        throttle.min_interval_ms,
    );
    Ok(out)
}
