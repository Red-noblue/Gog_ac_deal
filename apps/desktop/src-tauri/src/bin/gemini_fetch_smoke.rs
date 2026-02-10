use std::env;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::Proxy;

fn main() {
    let arg1 = env::args().nth(1).unwrap_or_default();
    let share_url = env::var("SHARE_URL").unwrap_or_default();
    let input = if !arg1.trim().is_empty() {
        arg1.trim().to_string()
    } else {
        share_url.trim().to_string()
    };
    if input.is_empty() {
        eprintln!("Usage: cargo run -p desktop --bin gemini_fetch_smoke -- <share_url>\nOr set env SHARE_URL=...");
        std::process::exit(2);
    }

    let proxy_url = env::var("PROXY_URL").unwrap_or_default().trim().to_string();

    let mut b = Client::builder()
        .user_agent("google_account_deal/gemini_fetch_smoke")
        .connect_timeout(Duration::from_millis(12_000))
        .timeout(Duration::from_millis(30_000));

    if !proxy_url.is_empty() {
        // Deterministic routing: ignore env proxy vars and only use provided proxy.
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

    let share_id = match desktop_lib::gemini_fetch::extract_share_id(&input) {
        Some(x) => x,
        None => {
            eprintln!("Not a gemini share url: {input}");
            std::process::exit(2);
        }
    };

    let body = match desktop_lib::gemini_fetch::fetch_share_body(&client, &share_id) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("fetch failed: {e}");
            std::process::exit(1);
        }
    };

    println!("ok share_id={}", body.share_id);
    println!("messages={}", body.messages.len());
    println!("source={}", body.source);
    println!("full_text_chars={}", body.full_text.chars().count());

    let preview_n = std::cmp::min(6, body.messages.len());
    for (i, m) in body.messages.iter().take(preview_n).enumerate() {
        let mut t = m.text.trim().to_string();
        const MAX: usize = 140;
        if t.chars().count() > MAX {
            t = t.chars().take(MAX).collect::<String>() + "...";
        }
        println!("[{}] {}: {}", i + 1, m.role, t.replace('\n', "\\n"));
    }
}
