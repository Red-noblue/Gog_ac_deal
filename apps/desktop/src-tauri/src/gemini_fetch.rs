// Gemini 正文抓取（V1）
//
// 目标：
// - 给定 gemini.google.com/share/<id>，通过 batchexecute 拉取对话内容
// - 解析为结构化 messages（user/assistant）+ full_text
//
// 说明：
// - share 页面是 SPA，静态 HTML 不包含正文；需要调用内部接口：
//   POST https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ujx1Bf&...
// - 该接口在公开 share 链接上可匿名使用（不需要登录 Cookie），但通常需要代理/VPN 才能访问。

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiFetchJob {
    pub library_id: String,
    pub row_id: i64,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GeminiFetchStatus {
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
pub struct GeminiFetchRuntime {
    pub stop: bool,
    pub status: GeminiFetchStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiMessage {
    pub role: String, // "user" | "assistant"
    pub text: String, // markdown/plain
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiBody {
    pub share_id: String,
    pub messages: Vec<GeminiMessage>,
    pub full_text: String,
    pub source: String,
}

fn now_iso_utc() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

pub fn extract_share_id(url: &str) -> Option<String> {
    let u = url.trim();
    let (pos, marker_len) = if let Some(pos) = u.find("/share/") {
        (pos, "/share/".len())
    } else if let Some(pos) = u.find("share.gemini.google/") {
        (pos + "share.gemini.google".len(), "/".len())
    } else {
        return None;
    };
    let id = &u[pos + marker_len..];
    let id = id
        .split(|c| c == '?' || c == '#' || c == '/')
        .next()
        .unwrap_or("");
    let id = id.trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

pub fn resolve_share_id(
    client: &reqwest::blocking::Client,
    url: &str,
) -> Result<String, String> {
    let initial = extract_share_id(url).ok_or_else(|| "URL 不是 gemini share 链接".to_string())?;
    if !url.to_ascii_lowercase().contains("share.gemini.google/") {
        return Ok(initial);
    }

    let response = client
        .get(url.trim())
        .send()
        .map_err(|e| format!("解析 Gemini 短链接失败：{e}"))?;
    let final_url = response.url().as_str();
    Ok(extract_share_id(final_url).unwrap_or(initial))
}

fn build_batchexecute_url(share_id: &str, hl: &str) -> String {
    // Encode source-path=/share/<id> as %2Fshare%2F<id>
    format!(
        "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ujx1Bf&source-path=%2Fshare%2F{}&hl={}&rt=c",
        share_id,
        hl
    )
}

fn build_f_req(share_id: &str) -> Result<String, String> {
    // NOTE: 第二个参数需要是“字符串形式的 JSON”，而不是内嵌 JSON。
    //
    // [[["ujx1Bf","[null,\"<share_id>\",[4]]",null,"generic"]]]
    let inner = serde_json::to_string(&serde_json::json!([Value::Null, share_id, [4]]))
        .map_err(|e| format!("serialize inner payload failed: {e}"))?;
    let outer = serde_json::to_string(&serde_json::json!([[[
        "ujx1Bf",
        inner,
        Value::Null,
        "generic"
    ]]]))
    .map_err(|e| format!("serialize f.req failed: {e}"))?;
    Ok(outer)
}

pub fn fetch_share_body(
    client: &reqwest::blocking::Client,
    share_id: &str,
) -> Result<GeminiBody, String> {
    let hl = "zh-CN";
    let url = build_batchexecute_url(share_id, hl);
    let f_req = build_f_req(share_id)?;

    let resp = client
        .post(url)
        .form(&[("f.req", f_req)])
        .send()
        .map_err(|e| format!("batchexecute 请求失败：{e}"))?;
    let text = resp
        .text()
        .map_err(|e| format!("读取 batchexecute 响应失败：{e}"))?;

    let inner = parse_batchexecute_inner(&text, "ujx1Bf")?;
    let messages = extract_messages_from_inner(&inner)?;

    let mut full_text = String::new();
    for m in &messages {
        let role = if m.role == "user" { "用户" } else { "Gemini" };
        full_text.push_str(role);
        full_text.push_str("：");
        full_text.push_str(m.text.trim());
        full_text.push_str("\n\n");
    }

    // Avoid saving extremely large blobs (some conversations can be huge).
    const MAX_CHARS: usize = 200_000;
    if full_text.chars().count() > MAX_CHARS {
        full_text = full_text.chars().take(MAX_CHARS).collect::<String>() + "\n\n[已截断]";
    }

    Ok(GeminiBody {
        share_id: share_id.to_string(),
        messages,
        full_text,
        source: format!("batchexecute:ujx1Bf@{}", now_iso_utc()),
    })
}

fn strip_batchexecute_prefix(raw: &str) -> &str {
    // Usually starts with: )]}'
    if raw.starts_with(")]}") {
        // Drop the first line.
        return raw.splitn(2, '\n').nth(1).unwrap_or(raw);
    }
    raw
}

fn parse_batchexecute_inner(raw: &str, want_rpcid: &str) -> Result<Value, String> {
    let raw2 = strip_batchexecute_prefix(raw);
    let json_line = raw2
        .lines()
        .find(|l| l.trim_start().starts_with("[["))
        .ok_or_else(|| "batchexecute 响应未找到 JSON 行".to_string())?;

    let outer: Value = serde_json::from_str(json_line.trim())
        .map_err(|e| format!("解析 batchexecute 外层 JSON 失败：{e}"))?;
    let Some(envs) = outer.as_array() else {
        return Err("batchexecute 外层 JSON 不是数组".to_string());
    };

    for env in envs {
        let Some(arr) = env.as_array() else {
            continue;
        };
        if arr.len() < 3 {
            continue;
        }
        let rpcid = arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
        if rpcid != want_rpcid {
            continue;
        }
        let payload = arr
            .get(2)
            .and_then(|v| v.as_str())
            .ok_or_else(|| "batchexecute payload 为空".to_string())?;
        let inner: Value = serde_json::from_str(payload)
            .map_err(|e| format!("解析 batchexecute payload JSON 失败：{e}"))?;
        return Ok(inner);
    }

    Err(format!("batchexecute 响应中未找到 rpcid={want_rpcid}"))
}

fn extract_messages_from_inner(inner: &Value) -> Result<Vec<GeminiMessage>, String> {
    // Observed structure:
    // inner[0][1] => turns (array), each turn is an array of len~5.
    //
    // Important: Some share links contain multiple turns (inner[0][1].len > 1).
    // The previous implementation only parsed inner[0][1][0], causing正文“只有一问一答”的问题。
    let turns = inner
        .get(0)
        .and_then(|v| v.as_array())
        .and_then(|v| v.get(1))
        .and_then(|v| v.as_array())
        .ok_or_else(|| "无法定位对话结构（inner[0][1]）".to_string())?;

    fn extract_user_text_from_turn(turn: &Value) -> Option<String> {
        let arr = turn.as_array()?;
        let u = arr.get(2)?;
        // Variants observed:
        // - u is ["<prompt>", ...]
        // - u is [[ "<prompt>", ... ], ...] (first element is a tuple-like array)
        match u {
            Value::String(s) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
            Value::Array(a) => {
                if let Some(Value::String(s)) = a.get(0) {
                    let t = s.trim();
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
                if let Some(Value::Array(first)) = a.get(0) {
                    if let Some(Value::String(s)) = first.get(0) {
                        let t = s.trim();
                        if !t.is_empty() {
                            return Some(t.to_string());
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    fn extract_asst_text_from_turn(turn: &Value) -> Option<String> {
        let arr = turn.as_array()?;
        let conv3 = arr.get(3)?;

        // Prefer conv[3][0] (observed as list of response roots).
        if let Some(roots) = conv3
            .as_array()
            .and_then(|a| a.get(0))
            .and_then(|v| v.as_array())
        {
            for resp in roots {
                if let Some(text) = extract_asst_text_from_resp_root(resp) {
                    let t = text.trim();
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
            }
        }

        // Fallback: deep scan for rc_ nodes.
        let mut assts: Vec<String> = Vec::new();
        scan_asst_texts(conv3, &mut assts);
        assts.into_iter().find(|s| !s.trim().is_empty())
    }

    let mut out: Vec<GeminiMessage> = Vec::new();
    for turn in turns {
        if let Some(u) = extract_user_text_from_turn(turn) {
            out.push(GeminiMessage {
                role: "user".to_string(),
                text: u,
            });
        }
        if let Some(a) = extract_asst_text_from_turn(turn) {
            out.push(GeminiMessage {
                role: "assistant".to_string(),
                text: a,
            });
        }
    }

    if out.is_empty() {
        return Err("未提取到任何对话文本（可能是 share 链接失效或 UI 协议变化）".to_string());
    }
    Ok(out)
}

fn extract_asst_text_from_resp_root(resp: &Value) -> Option<String> {
    let arr = resp.as_array()?;
    let id = arr.get(0)?.as_str()?;
    if !id.starts_with("rc_") {
        return None;
    }
    let text_arr = arr.get(1)?.as_array()?;
    // Some responses are split into multiple string chunks; join them.
    let mut out = String::new();
    for it in text_arr {
        if let Some(s) = it.as_str() {
            out.push_str(s);
        }
    }
    let t = out.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn scan_asst_texts(v: &Value, out: &mut Vec<String>) {
    let Some(arr) = v.as_array() else { return };
    if let Some(text) = extract_asst_text_from_resp_root(v) {
        out.push(text);
    }
    for child in arr {
        scan_asst_texts(child, out);
    }
}

#[cfg(test)]
mod tests {
    use super::extract_share_id;

    #[test]
    fn extract_share_id_supports_legacy_and_current_hosts() {
        assert_eq!(
            extract_share_id("https://gemini.google.com/share/legacy-id?hl=zh-CN"),
            Some("legacy-id".to_string())
        );
        assert_eq!(
            extract_share_id("https://share.gemini.google/current-id"),
            Some("current-id".to_string())
        );
        assert_eq!(extract_share_id("https://example.com/current-id"), None);
    }
}
