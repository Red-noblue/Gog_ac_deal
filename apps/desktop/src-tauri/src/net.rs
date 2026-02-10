// 网络/代理（V1）
// - 支持“Profile”（直连/系统/VPN/手动代理），并绑定到不同模块
// - 模块：Qdrant 下载、Qdrant 远程访问、AI Embedding、AI Chat、Gemini 正文抓取
//
// 说明：
// - 本模块只负责：根据配置构建 reqwest Client + 做基础校验。
// - 流量控制（并发/QPS/队列）会在后续“正文抓取任务”里使用；目前主要用于存储与 UI。

use reqwest::blocking::Client;
use reqwest::Proxy;

use crate::store;

pub const MODULE_QDRANT_DOWNLOAD: &str = "qdrant_download";
pub const MODULE_QDRANT_REMOTE: &str = "qdrant_remote";
pub const MODULE_AI_EMBED: &str = "ai_embed";
pub const MODULE_AI_CHAT: &str = "ai_chat";
pub const MODULE_AI_SUMMARIZE: &str = "ai_summarize";
pub const MODULE_GEMINI_FETCH: &str = "gemini_fetch";
pub const MODULE_LICENSE_BACKEND: &str = "license_backend";

fn normalize_module(m: &str) -> String {
    m.trim().to_lowercase()
}

fn profile_id_for_module(bindings: &store::NetBindings, module: &str) -> String {
    match normalize_module(module).as_str() {
        MODULE_QDRANT_DOWNLOAD => bindings.qdrant_download_profile_id.clone(),
        MODULE_QDRANT_REMOTE => bindings.qdrant_remote_profile_id.clone(),
        MODULE_AI_EMBED => bindings.ai_embed_profile_id.clone(),
        MODULE_AI_CHAT => bindings.ai_chat_profile_id.clone(),
        MODULE_AI_SUMMARIZE => bindings.ai_summarize_profile_id.clone(),
        MODULE_GEMINI_FETCH => bindings.gemini_fetch_profile_id.clone(),
        MODULE_LICENSE_BACKEND => bindings.license_backend_profile_id.clone(),
        _ => bindings.ai_embed_profile_id.clone(), // safe-ish fallback
    }
}

pub fn ensure_defaults(mut net: store::NetworkSettings) -> store::NetworkSettings {
    // Ensure builtin profiles exist.
    let has_system = net.profiles.iter().any(|p| p.id == "system");
    let has_direct = net.profiles.iter().any(|p| p.id == "direct");
    if !has_system || !has_direct {
        let def = store::NetworkSettings::default();
        if !has_system {
            if let Some(p) = def.profiles.iter().find(|p| p.id == "system") {
                net.profiles.insert(0, p.clone());
            }
        }
        if !has_direct {
            if let Some(p) = def.profiles.iter().find(|p| p.id == "direct") {
                net.profiles.push(p.clone());
            }
        }
    }
    net
}

pub fn validate_and_fix(mut net: store::NetworkSettings) -> Result<store::NetworkSettings, String> {
    net = ensure_defaults(net);

    // Validate unique profile ids.
    let mut seen = std::collections::HashSet::<String>::new();
    for p in &net.profiles {
        let id = p.id.trim().to_string();
        if id.is_empty() {
            return Err("网络 Profile 的 id 不能为空".to_string());
        }
        if !seen.insert(id.clone()) {
            return Err(format!("网络 Profile id 重复：{id}"));
        }
        let mode = p.mode.trim();
        if mode != "direct" && mode != "system" && mode != "manual" {
            return Err(format!(
                "网络 Profile({id}) mode 仅支持 direct/system/manual"
            ));
        }
        if mode == "manual" && p.proxy_url.trim().is_empty() {
            return Err(format!("网络 Profile({id}) 为 manual 时必须填写 proxyUrl"));
        }
    }

    // Fix bindings to existing profile ids; fallback to system.
    let exists = |id: &str| net.profiles.iter().any(|p| p.id == id);
    let b = &mut net.bindings;
    if !exists(&b.qdrant_download_profile_id) {
        b.qdrant_download_profile_id = "system".to_string();
    }
    if !exists(&b.qdrant_remote_profile_id) {
        b.qdrant_remote_profile_id = "system".to_string();
    }
    if !exists(&b.ai_embed_profile_id) {
        b.ai_embed_profile_id = "system".to_string();
    }
    if !exists(&b.ai_chat_profile_id) {
        b.ai_chat_profile_id = "system".to_string();
    }
    if !exists(&b.ai_summarize_profile_id) {
        b.ai_summarize_profile_id = "system".to_string();
    }
    if !exists(&b.gemini_fetch_profile_id) {
        b.gemini_fetch_profile_id = "system".to_string();
    }
    if !exists(&b.license_backend_profile_id) {
        b.license_backend_profile_id = "system".to_string();
    }

    Ok(net)
}

pub fn resolve_profile<'a>(
    net: &'a store::NetworkSettings,
    profile_id: &str,
) -> Option<&'a store::NetProfile> {
    let id = profile_id.trim();
    if id.is_empty() {
        return None;
    }
    net.profiles.iter().find(|p| p.id == id)
}

pub fn resolve_profile_for_module<'a>(
    net: &'a store::NetworkSettings,
    module: &str,
) -> &'a store::NetProfile {
    let want = profile_id_for_module(&net.bindings, module);
    if let Some(p) = resolve_profile(net, &want) {
        return p;
    }
    // Fallback: system > first
    if let Some(p) = resolve_profile(net, "system") {
        return p;
    }
    net.profiles.first().expect("profiles non-empty")
}

pub fn build_client_for_profile(profile: &store::NetProfile) -> Result<Client, String> {
    let mut b = Client::builder().user_agent("gemini-links-desktop/0.1");

    let ct = profile.connect_timeout_ms.max(1) as u64;
    let to = profile.timeout_ms.max(1) as u64;
    b = b.connect_timeout(std::time::Duration::from_millis(ct));
    b = b.timeout(std::time::Duration::from_millis(to));

    let mode = profile.mode.trim();
    if mode == "direct" {
        // Ignore env proxy vars.
        b = b.no_proxy();
    } else if mode == "manual" {
        let proxy_url = profile.proxy_url.trim();
        let proxy = Proxy::all(proxy_url).map_err(|e| format!("proxyUrl 无法解析：{e}"))?;
        // Avoid mixing with env proxies.
        b = b.no_proxy();
        b = b.proxy(proxy);
    } else {
        // system: best-effort (env proxies + OS routing/VPN)
    }

    b.build().map_err(|e| format!("初始化网络客户端失败：{e}"))
}

pub fn build_client_for_module(
    net: &store::NetworkSettings,
    module: &str,
) -> Result<(Client, store::NetProfile), String> {
    let p = resolve_profile_for_module(net, module).clone();
    let c = build_client_for_profile(&p)?;
    Ok((c, p))
}
