use std::env;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::Proxy;
use serde_json::json;

fn main() {
    let base_url = env::var("BASE_URL").unwrap_or_else(|_| {
        "https://gemini-public-links-backend.zhangyansong920.workers.dev".to_string()
    });
    let base_url = base_url.trim().trim_end_matches('/').to_string();

    let proxy_url = env::var("PROXY_URL").unwrap_or_else(|_| "http://127.0.0.1:7890".to_string());
    let proxy_url = proxy_url.trim().to_string();

    let admin_key = env::var("ADMIN_API_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    if admin_key.is_empty() {
        eprintln!("Missing ADMIN_API_KEY env var");
        std::process::exit(1);
    }

    let license_key = format!("PROXY-TEST-{}", uuid::Uuid::new_v4());
    let fp = format!("fp-{}", uuid::Uuid::new_v4());

    let mut b = Client::builder()
        .user_agent("google_account_deal/backend_smoke")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(25));

    // For smoke tests we want deterministic routing: ignore env proxy vars and only use provided proxy.
    if !proxy_url.is_empty() {
        b = b.no_proxy();
        b = b.proxy(Proxy::all(&proxy_url).unwrap_or_else(|e| {
            eprintln!("Invalid PROXY_URL: {e}");
            std::process::exit(1);
        }));
    }

    let client = b.build().unwrap_or_else(|e| {
        eprintln!("Failed to build HTTP client: {e}");
        std::process::exit(1);
    });

    // 1) Probe reachability. We intentionally allow 401 here (no license key).
    // This checks: DNS + TCP + TLS + HTTP via the proxy.
    let probe_url = format!("{base_url}/v1/license/slots");
    let probe = client.get(&probe_url).send();
    match probe {
        Ok(_resp) => {
            // Any HTTP status means "reachable".
        }
        Err(e) => {
            eprintln!("probe request failed: {e:?}");
            std::process::exit(1);
        }
    }

    // 2) grant-pro
    let grant_url = format!("{base_url}/v1/admin/grant-pro");
    let grant_body = json!({
        "email": "proxy-smoke@test.local",
        "licenseKey": license_key,
        "periodDays": 30
    });
    let grant = client
        .post(&grant_url)
        .header("content-type", "application/json")
        .header("x-admin-key", admin_key)
        .json(&grant_body)
        .send();

    let grant_json: serde_json::Value = match grant {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                eprintln!("grant-pro failed: HTTP {status} body={text}");
                std::process::exit(1);
            }
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Err(e) => {
            eprintln!("grant-pro request failed: {e}");
            std::process::exit(1);
        }
    };
    let customer_id = grant_json
        .get("customerId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if customer_id.is_empty() {
        eprintln!("grant-pro response missing customerId: {grant_json}");
        std::process::exit(1);
    }

    // 3) slots
    let slots_url = format!("{base_url}/v1/license/slots");
    let slots = client
        .get(&slots_url)
        .header("x-license-key", &license_key)
        .send();
    let slots_json: serde_json::Value = match slots {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                eprintln!("slots failed: HTTP {status} body={text}");
                std::process::exit(1);
            }
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Err(e) => {
            eprintln!("slots request failed: {e}");
            std::process::exit(1);
        }
    };
    let slots_count = slots_json
        .get("slots")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if slots_count != 3 {
        eprintln!("unexpected slots count ({slots_count}): {slots_json}");
        std::process::exit(1);
    }

    // 4) bind
    let bind_url = format!("{base_url}/v1/license/bind");
    let bind_body = json!({
        "slotNo": 1,
        "fingerprint": fp,
        "deviceName": "ProxyDevice",
        "platform": "proxy"
    });
    let bind = client
        .post(&bind_url)
        .header("content-type", "application/json")
        .header("x-license-key", &license_key)
        .json(&bind_body)
        .send();
    let bind_json: serde_json::Value = match bind {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                eprintln!("bind failed: HTTP {status} body={text}");
                std::process::exit(1);
            }
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Err(e) => {
            eprintln!("bind request failed: {e}");
            std::process::exit(1);
        }
    };
    let ticket_len = bind_json
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(|s| s.len())
        .unwrap_or(0);
    if ticket_len < 40 {
        eprintln!("unexpected bind ticket len ({ticket_len}): {bind_json}");
        std::process::exit(1);
    }

    // 5) check-in
    let checkin_url = format!("{base_url}/v1/license/checkin");
    let check_body = json!({ "fingerprint": bind_body["fingerprint"] });
    let checkin = client
        .post(&checkin_url)
        .header("content-type", "application/json")
        .header("x-license-key", &license_key)
        .json(&check_body)
        .send();
    let check_json: serde_json::Value = match checkin {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().unwrap_or_default();
            if !status.is_success() {
                eprintln!("checkin failed: HTTP {status} body={text}");
                std::process::exit(1);
            }
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Err(e) => {
            eprintln!("checkin request failed: {e}");
            std::process::exit(1);
        }
    };
    let check_ticket_len = check_json
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(|s| s.len())
        .unwrap_or(0);
    if check_ticket_len < 40 {
        eprintln!("unexpected checkin ticket len ({check_ticket_len}): {check_json}");
        std::process::exit(1);
    }

    println!("[smoke] remote via proxy ok");
    println!("[smoke] base_url={base_url}");
    println!("[smoke] proxy={proxy_url}");
    println!("[smoke] customer_id={customer_id}");
    let last4 = &license_key[license_key.len().saturating_sub(4)..];
    println!("[smoke] license_key_last4=****{last4}");
}
