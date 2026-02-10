use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::Proxy;
use serde::Deserialize;

use desktop_lib::ai::SummarizeProviderSecret;
use desktop_lib::digest::{provider_chat_with_purpose, ApiThrottle};
use desktop_lib::storage::Db;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibrariesFile {
    default_library_id: Option<String>,
    libraries: Vec<LibraryItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryItem {
    id: String,
    name: String,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretsFile {
    #[serde(default)]
    cloudflare_workers_ai: Option<CloudflareWorkersAiEntry>,
}

#[derive(Debug, Deserialize)]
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

fn parse_args() -> std::collections::HashMap<String, String> {
    let mut out: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        if !a.starts_with("--") {
            continue;
        }
        let raw = a.trim_start_matches("--");
        let (k, v) = if let Some((k, v)) = raw.split_once('=') {
            (k.to_string(), v.to_string())
        } else {
            (raw.to_string(), it.next().unwrap_or_default())
        };
        out.insert(k, v);
    }
    out
}

fn read_text(p: &std::path::Path) -> Option<String> {
    std::fs::read_to_string(p).ok()
}

fn default_libraries_json() -> std::path::PathBuf {
    // macOS dev default for this project:
    // ~/Library/Application Support/com.zys.gemini.links/libraries.json
    if let Ok(home) = std::env::var("HOME") {
        return std::path::PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("com.zys.gemini.links")
            .join("libraries.json");
    }
    std::path::PathBuf::from("libraries.json")
}

fn extract_cloudflare_account_id_from_text(raw: &str) -> Option<String> {
    let re = regex::Regex::new(r"/accounts/([0-9a-fA-F]{32})/").ok()?;
    let cap = re.captures(raw)?;
    let id = cap.get(1)?.as_str().trim().to_lowercase();
    if id.len() == 32 {
        Some(id)
    } else {
        None
    }
}

fn extract_cloudflare_token_from_text(raw: &str) -> Option<String> {
    if let Ok(re) = regex::Regex::new(r"Authorization:\s*Bearer\s+([0-9A-Za-z\-_]{20,})") {
        if let Some(cap) = re.captures(raw) {
            let tok = cap.get(1)?.as_str().trim().to_string();
            if !tok.is_empty() {
                return Some(tok);
            }
        }
    }
    None
}

fn load_cloudflare_provider() -> Option<SummarizeProviderSecret> {
    let repo_root = std::path::PathBuf::from("../../../");
    let secrets_path = repo_root.join("secrets").join("ai.secrets.local.json");
    let md_path = repo_root.join("0ys-files").join("temp").join("密钥.md");

    let mut acct = String::new();
    let mut toks: Vec<String> = Vec::new();
    let mut base = "https://api.cloudflare.com/client/v4".to_string();
    let mut model = "@cf/meta/llama-3.1-8b-instruct".to_string();

    if secrets_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&secrets_path) {
            if let Ok(parsed) = serde_json::from_str::<SecretsFile>(&raw) {
                if let Some(cf) = parsed.cloudflare_workers_ai {
                    if !cf.account_id.trim().is_empty() {
                        acct = cf.account_id.trim().to_string();
                    }
                    if !cf.base_url.trim().is_empty() {
                        base = cf.base_url.trim().trim_end_matches('/').to_string();
                    }
                    if !cf.chat_model.trim().is_empty() {
                        model = cf.chat_model.trim().to_string();
                    }
                    let mut tmp: Vec<String> = cf
                        .api_tokens
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                    if tmp.is_empty() && !cf.api_token.trim().is_empty() {
                        tmp.push(cf.api_token.trim().to_string());
                    }
                    toks.extend(tmp);
                }
            }
        }
    }

    if (acct.trim().is_empty() || toks.is_empty()) && md_path.is_file() {
        if let Some(md) = read_text(&md_path) {
            if acct.trim().is_empty() {
                acct = extract_cloudflare_account_id_from_text(&md).unwrap_or_default();
            }
            if toks.is_empty() {
                if let Some(tok) = extract_cloudflare_token_from_text(&md) {
                    toks.push(tok);
                }
            }
        }
    }

    if acct.trim().is_empty() || toks.is_empty() {
        return None;
    }

    let acct_base = format!("{}/accounts/{}", base.trim_end_matches('/'), acct.trim());
    let tok = toks[0].trim().to_string();
    if tok.is_empty() {
        return None;
    }

    Some(SummarizeProviderSecret {
        id: "cloudflareWorkersAi:1".to_string(),
        name: "Cloudflare Workers AI #1".to_string(),
        kind: "cloudflare_workers_ai".to_string(),
        base_url: acct_base,
        api_key: tok,
        model,
    })
}

fn main() {
    let args = parse_args();
    let query = args
        .get("query")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "找一找关于 WSDM 2026 注册的对话，链接给我".to_string());

    let libraries_json = args
        .get("librariesJson")
        .map(|s| std::path::PathBuf::from(s))
        .unwrap_or_else(default_libraries_json);

    let raw = std::fs::read_to_string(&libraries_json).unwrap_or_else(|e| {
        panic!(
            "read libraries.json failed: {e} path={}",
            libraries_json.display()
        )
    });
    let libs: LibrariesFile =
        serde_json::from_str(&raw).unwrap_or_else(|e| panic!("parse libraries.json failed: {e}"));

    let lib_id = args
        .get("libraryId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| libs.default_library_id.clone())
        .unwrap_or_else(|| panic!("no libraryId and libraries.json missing defaultLibraryId"));

    let lib = libs
        .libraries
        .iter()
        .find(|l| l.id == lib_id)
        .unwrap_or_else(|| panic!("library not found: {lib_id}"));

    let db = Db::open(std::path::Path::new(&lib.path))
        .unwrap_or_else(|e| panic!("open sqlite failed: {e}"));
    db.ensure_schema()
        .unwrap_or_else(|e| panic!("ensure_schema failed: {e}"));

    // Retrieval (FTS + LIKE fallback)
    let fts_query = desktop_lib::agent::extract_keywords_for_fts(&query);
    let per_lib_limit = 20usize;
    let mut rows = db
        .search_fts(&fts_query, per_lib_limit, false)
        .unwrap_or_default();
    if rows.is_empty() && !fts_query.trim().is_empty() && fts_query.trim() != query.trim() {
        rows = db
            .search_fts(&query, per_lib_limit, false)
            .unwrap_or_default();
    }
    if rows.is_empty() {
        let toks: Vec<String> = if !fts_query.trim().is_empty() {
            fts_query
                .split_whitespace()
                .map(|s| s.to_string())
                .collect()
        } else {
            query.split_whitespace().map(|s| s.to_string()).collect()
        };
        rows = db
            .search_like_tokens(&toks, per_lib_limit, false)
            .unwrap_or_default();
    }

    println!("Query: {query}");
    println!("Library: {} ({})", lib.name, lib.id);
    println!(
        "FTS keywords: {}",
        if fts_query.trim().is_empty() {
            "(empty)"
        } else {
            fts_query.trim()
        }
    );
    println!("Hits: {}", rows.len());
    for (i, r) in rows.iter().take(8).enumerate() {
        println!("[{}] {} | {}", i + 1, r.title.trim(), r.url.trim());
    }

    // LLM (best-effort): use Cloudflare Workers AI, because it is usually free and stable.
    let Some(provider) = load_cloudflare_provider() else {
        println!("No Cloudflare Workers AI token detected; skip LLM answer.");
        return;
    };

    let proxy_url = std::env::var("PROXY_URL")
        .unwrap_or_default()
        .trim()
        .to_string();
    let mut b = Client::builder()
        .user_agent("google_account_deal/agent_demo")
        .connect_timeout(Duration::from_millis(12_000))
        .timeout(Duration::from_millis(60_000));
    if !proxy_url.is_empty() {
        b = b.no_proxy();
        b = b.proxy(Proxy::all(&proxy_url).unwrap_or_else(|e| {
            eprintln!("Invalid PROXY_URL: {e}");
            std::process::exit(2);
        }));
    }
    let client = b
        .build()
        .unwrap_or_else(|e| panic!("build http client failed: {e}"));

    let mut ctx = String::new();
    for (i, r) in rows.iter().take(8).enumerate() {
        ctx.push_str(&format!(
            "[{}] 标题：{}\n链接：{}\n\n",
            i + 1,
            r.title.trim(),
            r.url.trim()
        ));
    }
    if ctx.trim().is_empty() {
        ctx = "(没有命中任何对话)".to_string();
    }

    let sys = "你是一个中文桌面助手，帮助用户在“Gemini 链接库”里通过自然语言找到相关对话并给出可操作答案。\n\
输出要求：\n\
1) 先给出 3~8 条最相关对话建议（按相关度排序），每条格式：`[编号] 标题 — 链接`。\n\
2) 不要编造不存在的链接；只能基于“检索结果上下文”。\n\
3) 全程中文，尽量简洁。";

    let user = format!(
        "用户问题：\n{query}\n\n检索结果上下文：\n{ctx}\n\n请按要求输出。",
        query = query.trim(),
        ctx = ctx.trim()
    );

    let mut throttle = ApiThrottle::new(0);
    let answer =
        provider_chat_with_purpose(&client, &provider, sys, &user, &mut throttle, 1, "AI 对话")
            .unwrap_or_else(|e| format!("(LLM 调用失败：{e})"));

    println!(
        "\n--- AI Answer (provider={}) ---\n{}",
        provider.id,
        answer.trim()
    );
}
