use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::Proxy;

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

fn extract_baidu_qianfan_token(raw: &str) -> Option<String> {
    // bce-v3/... token as used by Qianfan ModelBuilder V2 OpenAI-compatible endpoint.
    let re = regex::Regex::new(r"\bbce-v3/[0-9A-Za-z\-_]+/[0-9A-Za-z\-_]+\b").ok()?;
    re.find(raw).map(|m| m.as_str().trim().to_string())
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

fn truncate(s: &str, max_chars: usize) -> String {
    let t = s.trim();
    if t.chars().count() <= max_chars {
        return t.to_string();
    }
    let mut out: String = t.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn main() {
    let proxy_url = std::env::var("PROXY_URL")
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut b = Client::builder()
        .user_agent("google_account_deal/ai_providers_smoke")
        .connect_timeout(Duration::from_millis(12_000))
        .timeout(Duration::from_millis(60_000));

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

    let v = match load_secrets_json() {
        Ok(x) => x,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let md = read_keys_md().unwrap_or_default();

    let mut providers: Vec<desktop_lib::ai::SummarizeProviderSecret> = Vec::new();

    // BigModel
    let bm_base = pick_string(&v, &["bigmodel", "baseUrl"]);
    let bm_model = pick_string(&v, &["bigmodel", "chatModel"]);
    let mut bm_keys = pick_string_vec(&v, &["bigmodel", "apiKeys"]);
    if bm_keys.is_empty() {
        let one = pick_string(&v, &["bigmodel", "apiKey"]);
        if !one.is_empty() {
            bm_keys.push(one);
        }
    }
    if bm_keys.is_empty() && !md.is_empty() {
        for k in extract_bigmodel_keys(&md) {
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
        providers.push(desktop_lib::ai::SummarizeProviderSecret {
            id: format!("bigmodel:{}", i + 1),
            name: format!("BigModel #{}", i + 1),
            kind: "openai_compat".to_string(),
            base_url: bm_base.clone(),
            api_key: k.clone(),
            model: bm_model.clone(),
        });
    }

    // Gemini
    let gm_base = pick_string(&v, &["gemini", "baseUrl"]);
    let gm_model = pick_string(&v, &["gemini", "chatModel"]);
    let mut gm_keys = pick_string_vec(&v, &["gemini", "apiKeys"]);
    if gm_keys.is_empty() {
        let one = pick_string(&v, &["gemini", "apiKey"]);
        if !one.is_empty() {
            gm_keys.push(one);
        }
    }
    if gm_keys.is_empty() && !md.is_empty() {
        for k in extract_gemini_keys(&md) {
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
        providers.push(desktop_lib::ai::SummarizeProviderSecret {
            id: format!("gemini:{}", i + 1),
            name: format!("Gemini #{}", i + 1),
            kind: "gemini".to_string(),
            base_url: gm_base.clone(),
            api_key: k.clone(),
            model: gm_model.clone(),
        });
    }

    // Cloudflare Workers AI
    let cf_base = pick_string(&v, &["cloudflareWorkersAi", "baseUrl"]);
    let cf_acct = pick_string(&v, &["cloudflareWorkersAi", "accountId"]);
    let cf_model = pick_string(&v, &["cloudflareWorkersAi", "chatModel"]);
    let mut cf_tokens = pick_string_vec(&v, &["cloudflareWorkersAi", "apiTokens"]);
    if cf_tokens.is_empty() {
        let one = pick_string(&v, &["cloudflareWorkersAi", "apiToken"]);
        if !one.is_empty() {
            cf_tokens.push(one);
        }
    }
    let mut cf_acct = cf_acct;
    if cf_acct.is_empty() && !md.is_empty() {
        cf_acct = extract_cloudflare_account_id(&md).unwrap_or_default();
    }
    if cf_tokens.is_empty() && !md.is_empty() {
        if let Some(tok) = extract_cloudflare_token(&md) {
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
            providers.push(desktop_lib::ai::SummarizeProviderSecret {
                id: format!("cloudflareWorkersAi:{}", i + 1),
                name: format!("Cloudflare Workers AI #{}", i + 1),
                kind: "cloudflare_workers_ai".to_string(),
                base_url: acct_base.clone(),
                api_key: t.clone(),
                model: cf_model.clone(),
            });
        }
    }

    // Baidu Wenxin
    let bd_base = pick_string(&v, &["baiduWenxin", "baseUrl"]);
    let bd_model = pick_string(&v, &["baiduWenxin", "chatModel"]);
    let bd_api = pick_string(&v, &["baiduWenxin", "apiKey"]);
    let bd_sk = pick_string(&v, &["baiduWenxin", "secretKey"]);
    if !bd_api.is_empty() && !bd_sk.is_empty() {
        let bd_base = if bd_base.is_empty() {
            "https://aip.baidubce.com".to_string()
        } else {
            bd_base.trim_end_matches('/').to_string()
        };
        let bd_model = if bd_model.is_empty() {
            "ERNIE-Lite-8K-0308".to_string()
        } else {
            bd_model
        };
        providers.push(desktop_lib::ai::SummarizeProviderSecret {
            id: "baiduWenxin:1".to_string(),
            name: "Baidu Wenxin #1".to_string(),
            kind: "baidu_wenxin".to_string(),
            base_url: bd_base,
            api_key: format!("{bd_api}|{bd_sk}"),
            model: bd_model,
        });
    }

    // Baidu Qianfan (ModelBuilder V2, OpenAI-compatible) from keys md.
    let has_qianfan = providers
        .iter()
        .any(|p| p.base_url.contains("qianfan.baidubce.com"));
    if !has_qianfan && !md.is_empty() {
        if let Some(tok) = extract_baidu_qianfan_token(&md) {
            providers.push(desktop_lib::ai::SummarizeProviderSecret {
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
    let tx_base = pick_string(&v, &["tencentHunyuan", "baseUrl"]);
    let tx_model = pick_string(&v, &["tencentHunyuan", "chatModel"]);
    let tx_app = pick_string(&v, &["tencentHunyuan", "appId"]);
    let tx_sid = pick_string(&v, &["tencentHunyuan", "secretId"]);
    let tx_sk = pick_string(&v, &["tencentHunyuan", "secretKey"]);
    let mut tx_sid = tx_sid;
    let mut tx_sk = tx_sk;
    if (tx_sid.is_empty() || tx_sk.is_empty()) && !md.is_empty() {
        if let Some((sid, sk)) = extract_tencent_secret_pair(&md) {
            if tx_sid.is_empty() {
                tx_sid = sid;
            }
            if tx_sk.is_empty() {
                tx_sk = sk;
            }
        }
    }
    if !tx_sid.is_empty() && !tx_sk.is_empty() {
        let tx_base = if tx_base.is_empty() {
            "https://hunyuan.tencentcloudapi.com".to_string()
        } else {
            tx_base.trim_end_matches('/').to_string()
        };
        let tx_model = if tx_model.is_empty() {
            "hunyuan-standard".to_string()
        } else {
            tx_model
        };
        let combo = if tx_app.is_empty() {
            format!("{tx_sid}|{tx_sk}")
        } else {
            format!("{tx_app}|{tx_sid}|{tx_sk}")
        };
        providers.push(desktop_lib::ai::SummarizeProviderSecret {
            id: "tencentHunyuan:1".to_string(),
            name: "Tencent Hunyuan #1".to_string(),
            kind: "tencent_hunyuan".to_string(),
            base_url: tx_base,
            api_key: combo,
            model: tx_model,
        });
    }

    // OpenAI-compatible providers (user-defined)
    if let Some(arr) = v.get("openaiCompat").and_then(|x| x.as_array()) {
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
            providers.push(desktop_lib::ai::SummarizeProviderSecret {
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

    // Volcengine Ark (Doubao) from keys md: add as openaiCompat-like entry if missing.
    let has_volc = providers
        .iter()
        .any(|p| p.id.contains("volc_ark") || p.base_url.contains("volces.com"));
    if !has_volc && !md.is_empty() {
        if let Some(tok) = extract_volc_uuid(&md) {
            providers.push(desktop_lib::ai::SummarizeProviderSecret {
                id: "openaiCompat:volc_ark".to_string(),
                name: "火山引擎 Ark（Doubao）".to_string(),
                kind: "openai_compat".to_string(),
                base_url: "https://ark.cn-beijing.volces.com/api/v3".to_string(),
                api_key: tok,
                // Prefer a model ID that appears in official docs; users can override via secrets.
                model: "doubao-seed-1-6-250615".to_string(),
            });
        }
    }

    if providers.is_empty() {
        eprintln!("No providers detected. Fill secrets/ai.secrets.local.json first.");
        std::process::exit(2);
    }

    println!("Providers detected: {}", providers.len());
    let system = "You are a helpful assistant. Reply with exactly one word: OK";
    let user = "ping";

    for p in providers {
        let mut throttle = desktop_lib::digest::ApiThrottle::new(0);
        let t0 = Instant::now();
        let res = desktop_lib::digest::provider_chat(&client, &p, system, user, &mut throttle, 1);
        let ms = t0.elapsed().as_millis();
        match res {
            Ok(x) => {
                println!(
                    "[OK] {:<28} kind={} model={} {}ms reply={}",
                    p.id,
                    p.kind,
                    p.model,
                    ms,
                    truncate(&x, 80)
                );
            }
            Err(e) => {
                println!(
                    "[FAIL] {:<28} kind={} model={} {}ms err={}",
                    p.id,
                    p.kind,
                    p.model,
                    ms,
                    truncate(&e, 160)
                );
            }
        }
    }
}
