use std::collections::HashMap;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::Proxy;
use serde::Serialize;

use desktop_lib::ai::SummarizeProviderSecret;
use desktop_lib::digest::{provider_chat, summarize_messages_with_provider, ApiThrottle};
use desktop_lib::gemini_fetch::GeminiMessage;

fn now_ts() -> String {
    // Avoid adding chrono dep; keep it simple.
    // Example: 20260203-235959
    let t = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    let fmt = time::format_description::parse("[year][month][day]-[hour][minute][second]").unwrap();
    t.format(&fmt).unwrap_or_else(|_| "unknown".to_string())
}

fn truncate(s: &str, max_chars: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max_chars {
        return t.to_string();
    }
    let mut out: String = t.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn is_http_status(err: &str, code: u16) -> bool {
    err.contains(&format!("HTTP {code}"))
        || err.contains(&format!("HTTP {}:", code))
        || err.contains(&format!("status {code}"))
}

fn classify_err(err: &str) -> String {
    let e = err.to_lowercase();
    if is_http_status(err, 401)
        || is_http_status(err, 403)
        || e.contains("unauthorized")
        || e.contains("forbidden")
    {
        return "auth(401/403)".to_string();
    }
    if is_http_status(err, 429) || e.contains(" 429") {
        return "rate_limit(429)".to_string();
    }
    if is_http_status(err, 404) || e.contains("notfound") || e.contains("not found") {
        return "not_found(404)".to_string();
    }
    if e.contains("timeout") || err.contains("超时") {
        return "timeout".to_string();
    }
    if e.contains("servicenotactivated") || err.contains("服务未开通") {
        return "service_not_activated".to_string();
    }
    "other".to_string()
}

fn load_secrets_json() -> Result<serde_json::Value, String> {
    // When running from apps/desktop/src-tauri, repo root is ../../../
    let p = std::path::PathBuf::from("../../../secrets/ai.secrets.local.json");
    let raw = std::fs::read_to_string(&p).map_err(|e| format!("read secrets failed: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse secrets json failed: {e}"))
}

fn read_keys_md() -> Option<String> {
    // V2: 不再从密钥.md 自动注入 Provider；统一以 secrets/ai.secrets.local.json 为准。
    None
}

fn pick_string(v: &serde_json::Value, path: &[&str]) -> String {
    let mut cur = v;
    for k in path {
        cur = match cur.get(k) {
            Some(x) => x,
            None => return "".to_string(),
        };
    }
    cur.as_str().unwrap_or("").trim().to_string()
}

fn pick_string_vec(v: &serde_json::Value, path: &[&str]) -> Vec<String> {
    let mut cur = v;
    for k in path {
        cur = match cur.get(k) {
            Some(x) => x,
            None => return Vec::new(),
        };
    }
    let Some(arr) = cur.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn uniq_push(vec: &mut Vec<String>, v: String) {
    if v.trim().is_empty() {
        return;
    }
    if vec.iter().any(|x| x.trim() == v.trim()) {
        return;
    }
    vec.push(v);
}

fn extract_gemini_keys(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(re) = regex::Regex::new(r"AIza[0-9A-Za-z\-_]{20,}") {
        for m in re.find_iter(raw) {
            uniq_push(&mut out, m.as_str().trim().to_string());
        }
    }
    out
}

fn extract_bigmodel_keys(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(re) = regex::Regex::new(r"\b[0-9a-fA-F]{32}\.[0-9A-Za-z_-]{8,}\b") {
        for m in re.find_iter(raw) {
            uniq_push(&mut out, m.as_str().trim().to_string());
        }
    }
    out
}

fn extract_cloudflare_account_id(raw: &str) -> Option<String> {
    let re = regex::Regex::new(r"/accounts/([0-9a-fA-F]{32})/").ok()?;
    let cap = re.captures(raw)?;
    let id = cap.get(1)?.as_str().trim().to_lowercase();
    if id.len() == 32 {
        Some(id)
    } else {
        None
    }
}

fn extract_cloudflare_token(raw: &str) -> Option<String> {
    if let Ok(re) = regex::Regex::new(r"Authorization:\s*Bearer\s+([0-9A-Za-z\-_]{20,})") {
        if let Some(cap) = re.captures(raw) {
            let tok = cap.get(1)?.as_str().trim().to_string();
            if !tok.is_empty() {
                return Some(tok);
            }
        }
    }
    // Fallback: token line near "Account API tokens"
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
            return Some(t.to_string());
        }
    }
    None
}

fn extract_baidu_qianfan_token(raw: &str) -> Option<String> {
    let re = regex::Regex::new(r"\bbce-v3/[0-9A-Za-z\-_]+/[0-9A-Za-z\-_]+\b").ok()?;
    re.find(raw).map(|m| m.as_str().trim().to_string())
}

fn extract_tencent_secret_pair(raw: &str) -> Option<(String, String)> {
    let re_id = regex::Regex::new(r"(?m)^\s*SecretId\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$").ok()?;
    let re_key = regex::Regex::new(r"(?m)^\s*SecretKey\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$").ok()?;
    let sid = re_id.captures(raw)?.get(1)?.as_str().trim().to_string();
    let sk = re_key.captures(raw)?.get(1)?.as_str().trim().to_string();
    if sid.is_empty() || sk.is_empty() {
        None
    } else {
        Some((sid, sk))
    }
}

fn extract_volc_uuid(raw: &str) -> Option<String> {
    let uuid_re =
        regex::Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
            .ok()?;
    let lines: Vec<&str> = raw.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        if !line.to_lowercase().contains("volcengine") && !line.contains("火山") {
            continue;
        }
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
    uuid_re.find(raw).map(|m| m.as_str().to_string())
}

fn detect_providers(secrets: &serde_json::Value, md: &str) -> Vec<SummarizeProviderSecret> {
    let mut out: Vec<SummarizeProviderSecret> = Vec::new();

    // BigModel (OpenAI-compatible)
    let bm_base = pick_string(secrets, &["bigmodel", "baseUrl"]);
    let bm_model = pick_string(secrets, &["bigmodel", "chatModel"]);
    let mut bm_keys = pick_string_vec(secrets, &["bigmodel", "apiKeys"]);
    if bm_keys.is_empty() {
        let one = pick_string(secrets, &["bigmodel", "apiKey"]);
        if !one.is_empty() {
            bm_keys.push(one);
        }
    }
    if bm_keys.is_empty() && !md.is_empty() {
        for k in extract_bigmodel_keys(md) {
            uniq_push(&mut bm_keys, k);
        }
    }
    let bm_base = if bm_base.is_empty() {
        "https://open.bigmodel.cn/api/paas/v4".to_string()
    } else {
        bm_base.trim_end_matches('/').to_string()
    };
    let bm_model = if bm_model.is_empty() {
        desktop_lib::digest::DEFAULT_BIGMODEL_CHAT_MODEL.to_string()
    } else {
        bm_model
    };
    for (i, k) in bm_keys.iter().enumerate() {
        out.push(SummarizeProviderSecret {
            id: format!("bigmodel:{}", i + 1),
            name: format!("智谱 BigModel #{}", i + 1),
            kind: "openai_compat".to_string(),
            base_url: bm_base.clone(),
            api_key: k.clone(),
            model: bm_model.clone(),
        });
    }

    // Gemini (non-OpenAI)
    let gm_base = pick_string(secrets, &["gemini", "baseUrl"]);
    let gm_model = pick_string(secrets, &["gemini", "chatModel"]);
    let mut gm_keys = pick_string_vec(secrets, &["gemini", "apiKeys"]);
    if gm_keys.is_empty() {
        let one = pick_string(secrets, &["gemini", "apiKey"]);
        if !one.is_empty() {
            gm_keys.push(one);
        }
    }
    if gm_keys.is_empty() && !md.is_empty() {
        for k in extract_gemini_keys(md) {
            uniq_push(&mut gm_keys, k);
        }
    }
    let gm_base = if gm_base.is_empty() {
        "https://generativelanguage.googleapis.com/v1beta".to_string()
    } else {
        gm_base.trim_end_matches('/').to_string()
    };
    let gm_model = if gm_model.is_empty() {
        "gemini-2.0-flash".to_string()
    } else {
        gm_model
    };
    for (i, k) in gm_keys.iter().enumerate() {
        out.push(SummarizeProviderSecret {
            id: format!("gemini:{}", i + 1),
            name: format!("Google Gemini #{}", i + 1),
            kind: "gemini".to_string(),
            base_url: gm_base.clone(),
            api_key: k.clone(),
            model: gm_model.clone(),
        });
    }

    // Cloudflare Workers AI (non-OpenAI)
    let cf_base = pick_string(secrets, &["cloudflareWorkersAi", "baseUrl"]);
    let cf_acct = pick_string(secrets, &["cloudflareWorkersAi", "accountId"]);
    let cf_model = pick_string(secrets, &["cloudflareWorkersAi", "chatModel"]);
    let mut cf_tokens = pick_string_vec(secrets, &["cloudflareWorkersAi", "apiTokens"]);
    if cf_tokens.is_empty() {
        let one = pick_string(secrets, &["cloudflareWorkersAi", "apiToken"]);
        if !one.is_empty() {
            cf_tokens.push(one);
        }
    }
    let mut cf_acct = cf_acct;
    if cf_acct.is_empty() && !md.is_empty() {
        cf_acct = extract_cloudflare_account_id(md).unwrap_or_default();
    }
    if cf_tokens.is_empty() && !md.is_empty() {
        if let Some(tok) = extract_cloudflare_token(md) {
            cf_tokens.push(tok);
        }
    }
    let cf_base = if cf_base.is_empty() {
        "https://api.cloudflare.com/client/v4".to_string()
    } else {
        cf_base.trim_end_matches('/').to_string()
    };
    let cf_model = if cf_model.is_empty() {
        "@cf/meta/llama-3.1-8b-instruct".to_string()
    } else {
        cf_model
    };
    if !cf_acct.is_empty() {
        let acct_base = format!("{cf_base}/accounts/{cf_acct}");
        for (i, t) in cf_tokens.iter().enumerate() {
            out.push(SummarizeProviderSecret {
                id: format!("cloudflareWorkersAi:{}", i + 1),
                name: format!("Cloudflare Workers AI #{}", i + 1),
                kind: "cloudflare_workers_ai".to_string(),
                base_url: acct_base.clone(),
                api_key: t.clone(),
                model: cf_model.clone(),
            });
        }
    }

    // Baidu Qianfan (OpenAI-compatible via bearer token)
    let has_qianfan = out
        .iter()
        .any(|p| p.base_url.contains("qianfan.baidubce.com"));
    if !has_qianfan && !md.is_empty() {
        if let Some(tok) = extract_baidu_qianfan_token(md) {
            out.push(SummarizeProviderSecret {
                id: "openaiCompat:baidu_qianfan".to_string(),
                name: "百度千帆（OpenAI兼容）".to_string(),
                kind: "openai_compat".to_string(),
                base_url: "https://qianfan.baidubce.com/v2".to_string(),
                api_key: tok,
                // Use a lighter default to reduce free-tier TPM throttling.
                model: "ernie-3.5-8k".to_string(),
            });
        }
    }

    // Tencent Hunyuan
    if !md.is_empty() {
        if let Some((sid, sk)) = extract_tencent_secret_pair(md) {
            out.push(SummarizeProviderSecret {
                id: "tencentHunyuan:1".to_string(),
                name: "腾讯混元 #1".to_string(),
                kind: "tencent_hunyuan".to_string(),
                base_url: "https://hunyuan.tencentcloudapi.com".to_string(),
                api_key: format!("{sid}|{sk}"),
                model: "hunyuan-standard".to_string(),
            });
        }
    }

    // Volcengine Ark (OpenAI-compatible). NOTE: may require endpoint permission.
    let has_volc = out
        .iter()
        .any(|p| p.id.contains("volc_ark") || p.base_url.contains("volces.com"));
    if !has_volc && !md.is_empty() {
        if let Some(tok) = extract_volc_uuid(md) {
            out.push(SummarizeProviderSecret {
                id: "openaiCompat:volc_ark".to_string(),
                name: "火山引擎 Ark（Doubao）".to_string(),
                kind: "openai_compat".to_string(),
                base_url: "https://ark.cn-beijing.volces.com/api/v3".to_string(),
                api_key: tok,
                // Prefer a model ID that appears in official docs; accounts may still need to activate it.
                model: "doubao-seed-1-6-250615".to_string(),
            });
        }
    }

    // User-defined OpenAI-compatible providers (if any)
    if let Some(arr) = secrets.get("openaiCompat").and_then(|x| x.as_array()) {
        for it in arr {
            let id = it.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let api_key = it
                .get("apiKey")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim();
            let base_url = it
                .get("baseUrl")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim();
            let model = it
                .get("chatModel")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim();
            if api_key.is_empty() || base_url.is_empty() || model.is_empty() {
                continue;
            }
            let name = it.get("name").and_then(|x| x.as_str()).unwrap_or("").trim();
            out.push(SummarizeProviderSecret {
                id: format!("openaiCompat:{id}"),
                name: if name.is_empty() {
                    id.to_string()
                } else {
                    name.to_string()
                },
                kind: "openai_compat".to_string(),
                base_url: base_url.trim_end_matches('/').to_string(),
                api_key: api_key.to_string(),
                model: model.to_string(),
            });
        }
    }

    out
}

fn sample_short() -> Vec<GeminiMessage> {
    vec![
        GeminiMessage {
            role: "user".to_string(),
            text: "帮我找一下 WSDM 2026 的注册信息：注册入口、费用、early-bird 截止时间。".to_string(),
        },
        GeminiMessage {
            role: "assistant".to_string(),
            text: "我可以帮你整理。请告诉我你需要的是学生注册还是普通注册？如果你只需要会议注册入口，一般在官网的 Registration/Attend 页面。".to_string(),
        },
        GeminiMessage {
            role: "user".to_string(),
            text: "学生注册。也需要发票/报销信息。".to_string(),
        },
        GeminiMessage {
            role: "assistant".to_string(),
            text: "建议你先在官网找到 Registration 表格：通常包含学生价、Early Bird、On-site 价，以及发票/付款方式说明。若需要报销，重点关注付款凭证、抬头、税号/统一社会信用代码等字段。".to_string(),
        },
    ]
}

fn sample_long() -> Vec<GeminiMessage> {
    let mut out: Vec<GeminiMessage> = Vec::new();
    out.push(GeminiMessage {
        role: "user".to_string(),
        text: "我在做一个 NuScenes/BEVDet 相关项目，请帮我梳理训练流程、数据准备、常见报错排查，并给出可复现的命令。".to_string(),
    });
    // Make it long enough (> 16k chars) to trigger chunk summarization.
    for i in 0..60 {
        out.push(GeminiMessage {
            role: "assistant".to_string(),
            text: format!(
                "第{idx}轮：\n\
1) 数据：准备 train/val pkl；确认 nuScenes 数据路径；检查 sample_data/token 对齐。\n\
2) 训练：使用 dist_train.sh；设置 work_dir；从 baseline checkpoint 微调。\n\
3) 常见报错：registry not found / cudnn / OOM / find_unused_parameters / dataset empty。\n\
4) 排查：先跑 mini 集；对齐可视化；逐步打开增强。\n\
5) 记录：保存 config + logs + results json。\n\
补充：如果要做 Track-B（YOLO radar mask），需要先导出 boxes.json，再生成 lmdb，然后在 pipeline 里加载 mask。\n",
                idx = i + 1
            ),
        });
        out.push(GeminiMessage {
            role: "user".to_string(),
            text: format!(
                "补充问题({idx})：我遇到 429/1302 限流、以及 share 链接抓取超时。请给出并发/重试/间隔的建议。",
                idx = i + 1
            ),
        });
    }
    out.push(GeminiMessage {
        role: "assistant".to_string(),
        text: "总结：你需要把批处理拆成队列，按 provider/key 做单飞；遇到 429 要指数退避；网络侧要可配置代理，并把不同模块绑定不同 profile。".to_string(),
    });
    out
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DigestRunResult {
    ok: bool,
    elapsed_ms: u128,
    err_class: String,
    err: String,
    one_liner_chars: usize,
    digest_chars: usize,
    keywords_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PingIntervalResult {
    interval_ms: u64,
    calls: u32,
    ok: u32,
    failed: u32,
    err_class: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderBench {
    id: String,
    name: String,
    kind: String,
    base_url: String,
    model: String,
    ping_probe: Vec<PingIntervalResult>,
    digest_short: DigestRunResult,
    digest_long: DigestRunResult,
    sample_one_liner: String,
    sample_digest: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BenchReport {
    started_at: String,
    proxy_url: String,
    providers: Vec<ProviderBench>,
    notes: Vec<String>,
}

fn run_digest(
    client: &Client,
    p: &SummarizeProviderSecret,
    msgs: &[GeminiMessage],
    retries: u32,
) -> (DigestRunResult, String, String) {
    let t0 = Instant::now();
    let mut throttle = ApiThrottle::new(0);
    let res = summarize_messages_with_provider(client, p, &mut throttle, retries, msgs);
    let elapsed_ms = t0.elapsed().as_millis();
    match res {
        Ok(out) => {
            let one = out.one_liner.clone();
            let dig = out.digest.clone();
            (
                DigestRunResult {
                    ok: true,
                    elapsed_ms,
                    err_class: "".to_string(),
                    err: "".to_string(),
                    one_liner_chars: one.chars().count(),
                    digest_chars: dig.chars().count(),
                    keywords_count: out.keywords.len(),
                },
                one,
                dig,
            )
        }
        Err(e) => (
            DigestRunResult {
                ok: false,
                elapsed_ms,
                err_class: classify_err(&e),
                err: truncate(&e, 220),
                one_liner_chars: 0,
                digest_chars: 0,
                keywords_count: 0,
            },
            "".to_string(),
            "".to_string(),
        ),
    }
}

fn probe_ping(
    client: &Client,
    p: &SummarizeProviderSecret,
    intervals_ms: &[u64],
    calls: u32,
) -> Vec<PingIntervalResult> {
    let mut out: Vec<PingIntervalResult> = Vec::new();
    let system = "你是一个中文助手。请只回复一个词：OK";
    let user = "ping";

    for &ms in intervals_ms {
        let mut ok = 0u32;
        let mut failed = 0u32;
        let mut last_err_class = "".to_string();
        for i in 0..calls {
            let t0 = Instant::now();
            let mut throttle = ApiThrottle::new(0);
            let res = provider_chat(client, p, system, user, &mut throttle, 0);
            let _elapsed = t0.elapsed();
            match res {
                Ok(_) => ok += 1,
                Err(e) => {
                    failed += 1;
                    last_err_class = classify_err(&e);
                    // If we already hit 429/auth/etc., no need to keep hammering.
                    break;
                }
            }
            if i + 1 < calls {
                std::thread::sleep(Duration::from_millis(ms));
            }
        }
        out.push(PingIntervalResult {
            interval_ms: ms,
            calls,
            ok,
            failed,
            err_class: last_err_class,
        });
    }
    out
}

fn parse_args() -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        if !a.starts_with("--") {
            continue;
        }
        let raw = a.trim_start_matches("--");
        let (key, val) = if let Some((k, v)) = raw.split_once('=') {
            (k.to_string(), v.to_string())
        } else {
            let k = raw.to_string();
            let v = it.next().unwrap_or_else(|| "".to_string());
            (k, v)
        };
        out.insert(key, val);
    }
    out
}

fn main() {
    let args = parse_args();
    let proxy_url = std::env::var("PROXY_URL")
        .unwrap_or_default()
        .trim()
        .to_string();

    let retries: u32 = args
        .get("retries")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let skip_probe: bool = args
        .get("skipProbe")
        .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let skip_long: bool = args
        .get("skipLong")
        .map(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let calls: u32 = args
        .get("probeCalls")
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(2);
    let intervals_ms: Vec<u64> = args
        .get("probeIntervalsMs")
        .map(|s| {
            s.split(',')
                .filter_map(|x| x.trim().parse::<u64>().ok())
                .collect::<Vec<u64>>()
        })
        .unwrap_or_else(|| vec![2000, 1200, 800, 500]);

    let mut b = Client::builder()
        .user_agent("google_account_deal/ai_digest_benchmark")
        .connect_timeout(Duration::from_millis(12_000))
        .timeout(Duration::from_millis(90_000));

    if !proxy_url.is_empty() {
        b = b.no_proxy();
        b = b.proxy(Proxy::all(&proxy_url).unwrap_or_else(|e| {
            eprintln!("Invalid PROXY_URL: {e}");
            std::process::exit(2);
        }));
    }

    let client = b.build().unwrap_or_else(|e| {
        eprintln!("Failed to build HTTP client: {e}");
        std::process::exit(2);
    });

    let secrets = match load_secrets_json() {
        Ok(x) => x,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let md = read_keys_md().unwrap_or_default();
    let mut providers = detect_providers(&secrets, &md);
    if providers.is_empty() {
        eprintln!("No providers detected. Fill secrets/ai.secrets.local.json first.");
        std::process::exit(2);
    }

    println!(
        "Probe: enabled={} intervals={:?} calls={} retries={} skip_long={}",
        !skip_probe, intervals_ms, calls, retries, skip_long
    );

    // Optional: filter providers by id prefix, e.g. --only=bigmodel,cloudflare
    if let Some(raw) = args.get("only") {
        let want: Vec<String> = raw
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !want.is_empty() {
            providers = providers
                .into_iter()
                .filter(|p| want.iter().any(|w| p.id == *w || p.id.starts_with(w)))
                .collect();
        }
    }
    if providers.is_empty() {
        eprintln!("No providers after filtering. Check --only=... value.");
        std::process::exit(2);
    }

    println!("Providers: {}", providers.len());

    let short = sample_short();
    let long = sample_long();

    let mut benches: Vec<ProviderBench> = Vec::new();
    for p in providers {
        println!("\n== {} | {} ==", p.id, p.name);

        let ping = if skip_probe {
            Vec::new()
        } else {
            probe_ping(&client, &p, &intervals_ms, calls)
        };
        let (short_res, short_one, short_dig) = run_digest(&client, &p, &short, retries);
        println!(
            "digest_short ok={} {}ms err={}",
            short_res.ok, short_res.elapsed_ms, short_res.err_class
        );
        let (long_res, _long_one, _long_dig) = if skip_long {
            (
                DigestRunResult {
                    ok: false,
                    elapsed_ms: 0,
                    err_class: "skipped".to_string(),
                    err: "".to_string(),
                    one_liner_chars: 0,
                    digest_chars: 0,
                    keywords_count: 0,
                },
                "".to_string(),
                "".to_string(),
            )
        } else {
            let out = run_digest(&client, &p, &long, retries);
            println!(
                "digest_long  ok={} {}ms err={}",
                out.0.ok, out.0.elapsed_ms, out.0.err_class
            );
            out
        };

        benches.push(ProviderBench {
            id: p.id.clone(),
            name: p.name.clone(),
            kind: p.kind.clone(),
            base_url: p.base_url.clone(),
            model: p.model.clone(),
            ping_probe: ping,
            digest_short: short_res,
            digest_long: long_res,
            sample_one_liner: truncate(&short_one, 220),
            sample_digest: truncate(&short_dig, 420),
        });
    }

    let report = BenchReport {
        started_at: now_ts(),
        proxy_url,
        providers: benches,
        notes: vec![
            "说明：本工具用于比较“摘要路线”稳定性/限流。不会打印密钥。".to_string(),
            "ping_probe：用最小对话测试不同 interval 下的成功率（粗略估算限流）。".to_string(),
            "digest_*：调用项目内同一套摘要/压缩逻辑（含分块/合并）。".to_string(),
        ],
    };

    let out_dir = std::path::PathBuf::from("../../../0ys-files/temp");
    let _ = std::fs::create_dir_all(&out_dir);
    let out_path = out_dir.join(format!("ai-digest-benchmark.{}.json", report.started_at));
    if let Ok(text) = serde_json::to_string_pretty(&report) {
        let _ = std::fs::write(&out_path, text);
        println!("\nWrote report: {}", out_path.display());
    } else {
        println!("\nReport serialize failed.");
    }
}
