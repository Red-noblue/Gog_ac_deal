use std::env;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::Proxy;

fn read_bigmodel_key() -> Result<(String, String), String> {
    // Dev-friendly: read from repo secrets file.
    // When running from apps/desktop/src-tauri, repo root is ../../../
    let p = std::path::PathBuf::from("../../../secrets/ai.secrets.local.json");
    let raw = std::fs::read_to_string(&p).map_err(|e| format!("read secrets failed: {e}"))?;
    let v: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("parse secrets json failed: {e}"))?;
    let api_key = v
        .get("bigmodel")
        .and_then(|x| {
            // Prefer apiKeys[0] if present; fall back to apiKey for backward compatibility.
            x.get("apiKeys")
                .and_then(|k| k.as_array())
                .and_then(|arr| arr.first())
                .and_then(|x| x.as_str())
                .or_else(|| x.get("apiKey").and_then(|x| x.as_str()))
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let base_url = v
        .get("bigmodel")
        .and_then(|x| x.get("baseUrl"))
        .and_then(|x| x.as_str())
        .unwrap_or("https://open.bigmodel.cn/api/paas/v4")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if api_key.is_empty() {
        return Err("missing bigmodel.apiKey/apiKeys in secrets/ai.secrets.local.json".to_string());
    }
    Ok((api_key, base_url))
}

fn main() {
    let share_url = env::args().nth(1).unwrap_or_default();
    if share_url.trim().is_empty() {
        eprintln!("Usage: cargo run -p desktop --bin digest_smoke -- <share_url>\nEnv: PROXY_URL=http://127.0.0.1:7890");
        std::process::exit(2);
    }

    let proxy_url = env::var("PROXY_URL").unwrap_or_default().trim().to_string();

    let mut b = Client::builder()
        .user_agent("google_account_deal/digest_smoke")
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

    // 1) fetch share body (anonymous).
    let share_id = match desktop_lib::gemini_fetch::extract_share_id(&share_url) {
        Some(x) => x,
        None => {
            eprintln!("Not a gemini share url: {share_url}");
            std::process::exit(2);
        }
    };

    let body = match desktop_lib::gemini_fetch::fetch_share_body(&client, &share_id) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("fetch share failed: {e}");
            std::process::exit(1);
        }
    };

    // 2) summarize via BigModel.
    let (api_key, base_url) = match read_bigmodel_key() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };

    let provider = desktop_lib::ai::SummarizeProviderSecret {
        id: "bigmodel:1".to_string(),
        name: "BigModel #1".to_string(),
        kind: "openai_compat".to_string(),
        base_url,
        api_key,
        model: desktop_lib::digest::DEFAULT_BIGMODEL_CHAT_MODEL.to_string(),
    };

    let mut throttle = desktop_lib::digest::ApiThrottle::new(0);
    let out = match desktop_lib::digest::summarize_messages_with_provider(
        &client,
        &provider,
        &mut throttle,
        1,
        &body.messages,
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("digest failed: {e}");
            std::process::exit(1);
        }
    };

    println!("ok share_id={}", body.share_id);
    println!("one_liner={}", out.one_liner);
    println!("keywords={}", out.keywords.join(", "));
    println!("digest_chars={}", out.digest.chars().count());
    println!("digest=\n{}\n", out.digest);
}
