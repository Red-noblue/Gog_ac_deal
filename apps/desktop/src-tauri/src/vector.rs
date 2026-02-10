// 向量检索（V1）：
// - 向量库：Qdrant（本地托管 / 远程）
// - Embedding：轻量“哈希向量”（无需下载模型、无需 API Key）
// - 文本来源：title + tags + notes（正文暂为空）
//
// 说明：
// - 这是 V1 的“可用版本”，主要目标是：零配置可跑通「建索引 + 语义/近似检索」流程。
// - 后续可以在不改 UI 的前提下，把 embed_hash() 替换为真实 embedding API / 本地小模型。

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::ai;
use crate::{qdrant, storage, store};

// 512：同时兼容 BigModel embedding-3 的 dimensions=512，以及 Gemini 的 outputDimensionality=512。
const EMBED_DIM: usize = 512;
const MAX_TEXT_CHARS: usize = 4000;

#[derive(Debug, Clone)]
pub struct QdrantEndpoint {
    pub base_url: String,
    pub api_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorIndexResult {
    pub library_id: String,
    pub collection: String,
    pub indexed: u64,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorSearchRequest {
    pub query: String,
    pub library_ids: Vec<String>,
    pub limit: u32,
    pub favorite_only: bool,
}

#[derive(Debug, Clone)]
pub struct VectorHit {
    pub url: String,
    pub score: f64,
}

fn trim_url(u: &str) -> String {
    let t = u.trim().trim_end_matches('/').to_string();
    t
}

pub fn ensure_qdrant_endpoint(
    app: &AppHandle,
    cfg: &store::QdrantSettings,
    rt: &mut qdrant::QdrantRuntime,
    qdrant_download_client: Option<&Client>,
) -> Result<QdrantEndpoint, String> {
    let mode = cfg.mode.trim();
    if mode == "local" {
        if let Some(c) = qdrant_download_client {
            qdrant::start_local_with_client(app, rt, cfg.local_port, c)?;
        } else {
            qdrant::start_local(app, rt, cfg.local_port)?;
        }
        return Ok(QdrantEndpoint {
            base_url: format!("http://127.0.0.1:{}", cfg.local_port),
            api_key: cfg.api_key.trim().to_string(),
        });
    }
    if mode == "remote" {
        let url = trim_url(&cfg.remote_url);
        if url.is_empty() {
            return Err("Qdrant 远程模式未配置 URL（请在“向量设置”里填写）".to_string());
        }
        return Ok(QdrantEndpoint {
            base_url: url,
            api_key: cfg.api_key.trim().to_string(),
        });
    }
    Err("Qdrant mode 仅支持 local/remote".to_string())
}

pub fn collection_name_for_library(library_id: &str, embed_provider: &str) -> String {
    // Qdrant collection name: prefer ASCII + safe chars.
    // - library_id is UUID => contains '-' which is safe.
    // - include provider + dim so switching provider won't mix incompatible vectors.
    let p = embed_provider.trim().to_lowercase();
    let p = match p.as_str() {
        "bigmodel" => "bm",
        "gemini" => "gm",
        "hash" => "hash",
        "fastembed" => "fe",
        _ => "unk",
    };
    format!("gemini_links_v2_{p}_{EMBED_DIM}_{}", library_id.trim())
}

fn with_api_key(
    mut req: reqwest::blocking::RequestBuilder,
    api_key: &str,
) -> reqwest::blocking::RequestBuilder {
    let k = api_key.trim();
    if k.is_empty() {
        return req;
    }
    // Qdrant Cloud uses `api-key`.
    req = req.header("api-key", k);
    req
}

fn qdrant_put_json(
    client: &Client,
    ep: &QdrantEndpoint,
    path: &str,
    body: serde_json::Value,
) -> Result<(), String> {
    let url = format!("{}{}", trim_url(&ep.base_url), path);
    let req = client.put(url).json(&body);
    let req = with_api_key(req, &ep.api_key);
    req.send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Qdrant 请求失败：{e}"))?;
    Ok(())
}

fn qdrant_post_json(
    client: &Client,
    ep: &QdrantEndpoint,
    path: &str,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let url = format!("{}{}", trim_url(&ep.base_url), path);
    let req = client.post(url).json(&body);
    let req = with_api_key(req, &ep.api_key);
    let resp = req
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Qdrant 请求失败：{e}"))?;
    resp.json::<serde_json::Value>()
        .map_err(|e| format!("解析 Qdrant 返回失败：{e}"))
}

pub fn ensure_collection(
    client: &Client,
    ep: &QdrantEndpoint,
    collection: &str,
) -> Result<(), String> {
    // If exists, OK. If 404, create.
    let path = format!("/collections/{}", collection);
    let url = format!("{}{}", trim_url(&ep.base_url), path);
    let req = client.get(url);
    let req = with_api_key(req, &ep.api_key);
    let resp = req.send().map_err(|e| format!("Qdrant 请求失败：{e}"))?;
    if resp.status().is_success() {
        return Ok(());
    }
    if resp.status().as_u16() != 404 {
        return Err(format!(
            "Qdrant 查询 collection 失败：HTTP {}",
            resp.status()
        ));
    }

    // Create collection (Cosine distance).
    let create_body = serde_json::json!({
        "vectors": { "size": EMBED_DIM as u64, "distance": "Cosine" }
    });
    qdrant_put_json(client, ep, &path, create_body)?;
    Ok(())
}

fn hash64(s: &str) -> u64 {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let out = h.finalize();
    let mut b = [0u8; 8];
    b.copy_from_slice(&out[..8]);
    u64::from_le_bytes(b)
}

fn add_hashed(vec: &mut [f32], token: &str, weight: f32) {
    if token.is_empty() {
        return;
    }
    let h = hash64(token);
    let idx = (h % (EMBED_DIM as u64)) as usize;
    let sign = if (h >> 63) == 0 { 1.0 } else { -1.0 };
    vec[idx] += sign * weight;
}

fn embed_hash(text: &str) -> Vec<f32> {
    let mut v = vec![0f32; EMBED_DIM];
    let t = text.trim();
    if t.is_empty() {
        return v;
    }
    // Limit length to avoid very long notes dominating / slowing down.
    let mut chars: Vec<char> = Vec::new();
    for ch in t.chars() {
        if chars.len() >= MAX_TEXT_CHARS {
            break;
        }
        if ch.is_whitespace() {
            continue;
        }
        chars.push(ch);
    }

    // Char n-grams (1/2/3) work reasonably well for both CJK + Latin without external tokenizers.
    for i in 0..chars.len() {
        let c1 = chars[i];
        let tok1 = c1.to_string();
        add_hashed(&mut v, &tok1, 1.0);

        if i + 1 < chars.len() {
            let tok2 = format!("{}{}", chars[i], chars[i + 1]);
            add_hashed(&mut v, &tok2, 1.0);
        }
        if i + 2 < chars.len() {
            let tok3 = format!("{}{}{}", chars[i], chars[i + 1], chars[i + 2]);
            add_hashed(&mut v, &tok3, 1.0);
        }
    }

    // L2 normalize to make cosine stable.
    let mut sumsq: f32 = 0.0;
    for x in &v {
        sumsq += x * x;
    }
    if sumsq > 0.0 {
        let inv = 1.0 / sumsq.sqrt();
        for x in &mut v {
            *x *= inv;
        }
    }
    v
}

fn doc_text(row: &storage::HitRow) -> String {
    // 语义检索文本来源（V1）：
    // - 优先使用 digest_text（由摘要任务生成，<=1000字，信息密度更高、成本更低）
    // - 若 digest 为空，则回退到可编辑字段：title/tags/notes
    let mut parts: Vec<&str> = Vec::new();
    if !row.digest_text.trim().is_empty() {
        parts.push(row.digest_text.trim());
    }
    if !row.title.trim().is_empty() {
        parts.push(row.title.trim());
    }
    if !row.tags.trim().is_empty() {
        parts.push(row.tags.trim());
    }
    if !row.notes.trim().is_empty() {
        parts.push(row.notes.trim());
    }
    parts.join("\n")
}

pub fn rebuild_index_for_library(
    ep: &QdrantEndpoint,
    library_id: &str,
    embed_provider: &str,
    ai_settings: &store::AiSettings,
    ai_secrets: Option<&ai::AiSecrets>,
    qdrant_client: &Client,
    ai_client: Option<&Client>,
    rows: &[storage::HitRow],
) -> Result<u64, String> {
    let collection = collection_name_for_library(library_id, embed_provider);
    ensure_collection(qdrant_client, ep, &collection)?;

    // Batch upsert to keep payload size reasonable.
    let mut total: u64 = 0;
    let mut batch_points: Vec<serde_json::Value> = Vec::new();
    let mut batch_texts: Vec<String> = Vec::new();
    let mut batch_rows: Vec<&storage::HitRow> = Vec::new();
    let flush = |ep: &QdrantEndpoint,
                 collection: &str,
                 points: &mut Vec<serde_json::Value>|
     -> Result<(), String> {
        if points.is_empty() {
            return Ok(());
        }
        let body = serde_json::json!({ "points": points });
        let path = format!("/collections/{}/points?wait=true", collection);
        qdrant_put_json(qdrant_client, ep, &path, body)?;
        points.clear();
        Ok(())
    };

    let provider = embed_provider.trim().to_lowercase();
    for r in rows {
        let url = r.url.trim();
        if url.is_empty() {
            continue;
        }
        batch_texts.push(doc_text(r));
        batch_rows.push(r);
        if batch_texts.len() >= 64 {
            let vecs: Vec<Vec<f32>> = if provider == "hash" {
                batch_texts.iter().map(|t| embed_hash(t)).collect()
            } else if provider == "fastembed" {
                embed_fastembed_texts(&batch_texts, "passage")?
            } else {
                let sec = ai_secrets.ok_or_else(|| "AI secrets 未加载".to_string())?;
                let client = ai_client.ok_or_else(|| "AI client 未初始化".to_string())?;
                ai::embed_texts(client, &provider, EMBED_DIM, &batch_texts, ai_settings, sec)?
            };
            if vecs.len() != batch_rows.len() {
                return Err(format!(
                    "embeddings 返回数量不匹配：texts={}, vecs={}",
                    batch_rows.len(),
                    vecs.len()
                ));
            }
            for (i, row) in batch_rows.iter().enumerate() {
                let url = row.url.trim();
                let pid = hash64(url);
                batch_points.push(serde_json::json!({
                    "id": pid,
                    "vector": vecs[i],
                    "payload": {
                        "url": url,
                        "favorite": row.favorite,
                        "account": row.account,
                        "title": row.title,
                        "created_text": row.created_text,
                        "scraped_at": row.scraped_at,
                        "notes": row.notes,
                        "tags": row.tags,
                    }
                }));
                total += 1;
                if batch_points.len() >= 64 {
                    flush(ep, &collection, &mut batch_points)?;
                }
            }
            batch_texts.clear();
            batch_rows.clear();
        }
    }

    // Flush remaining.
    if !batch_texts.is_empty() {
        let vecs: Vec<Vec<f32>> = if provider == "hash" {
            batch_texts.iter().map(|t| embed_hash(t)).collect()
        } else if provider == "fastembed" {
            embed_fastembed_texts(&batch_texts, "passage")?
        } else {
            let sec = ai_secrets.ok_or_else(|| "AI secrets 未加载".to_string())?;
            let client = ai_client.ok_or_else(|| "AI client 未初始化".to_string())?;
            ai::embed_texts(client, &provider, EMBED_DIM, &batch_texts, ai_settings, sec)?
        };
        if vecs.len() != batch_rows.len() {
            return Err(format!(
                "embeddings 返回数量不匹配：texts={}, vecs={}",
                batch_rows.len(),
                vecs.len()
            ));
        }
        for (i, row) in batch_rows.iter().enumerate() {
            let url = row.url.trim();
            let pid = hash64(url);
            batch_points.push(serde_json::json!({
                "id": pid,
                "vector": vecs[i],
                "payload": {
                    "url": url,
                    "favorite": row.favorite,
                    "account": row.account,
                    "title": row.title,
                    "created_text": row.created_text,
                    "scraped_at": row.scraped_at,
                    "notes": row.notes,
                    "tags": row.tags,
                }
            }));
            total += 1;
            if batch_points.len() >= 64 {
                flush(ep, &collection, &mut batch_points)?;
            }
        }
    }

    flush(ep, &collection, &mut batch_points)?;
    Ok(total)
}

pub fn vector_search_in_collection(
    ep: &QdrantEndpoint,
    collection: &str,
    query: &str,
    embed_provider: &str,
    ai_settings: &store::AiSettings,
    ai_secrets: Option<&ai::AiSecrets>,
    qdrant_client: &Client,
    ai_client: Option<&Client>,
    limit: usize,
    favorite_only: bool,
) -> Result<Vec<VectorHit>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let provider = embed_provider.trim().to_lowercase();
    let qv = if provider == "hash" {
        embed_hash(query)
    } else if provider == "fastembed" {
        let vecs = embed_fastembed_texts(&[query.to_string()], "query")?;
        vecs.into_iter()
            .next()
            .unwrap_or_else(|| vec![0f32; EMBED_DIM])
    } else {
        let sec = ai_secrets.ok_or_else(|| "AI secrets 未加载".to_string())?;
        let client = ai_client.ok_or_else(|| "AI client 未初始化".to_string())?;
        let vecs = ai::embed_texts(
            client,
            &provider,
            EMBED_DIM,
            &[query.to_string()],
            ai_settings,
            sec,
        )?;
        vecs.into_iter()
            .next()
            .unwrap_or_else(|| vec![0f32; EMBED_DIM])
    };

    let filter = if favorite_only {
        serde_json::json!({
            "must": [ { "key": "favorite", "match": { "value": true } } ]
        })
    } else {
        serde_json::Value::Null
    };

    let body = if favorite_only {
        serde_json::json!({
            "vector": qv,
            "limit": limit as u64,
            "with_payload": true,
            "filter": filter
        })
    } else {
        serde_json::json!({
            "vector": qv,
            "limit": limit as u64,
            "with_payload": true
        })
    };

    let path = format!("/collections/{}/points/search", collection);
    let v = qdrant_post_json(qdrant_client, ep, &path, body)?;

    let arr = v
        .get("result")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out: Vec<VectorHit> = Vec::new();
    for it in arr {
        let score = it.get("score").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let url = it
            .get("payload")
            .and_then(|p| p.get("url"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if url.is_empty() {
            continue;
        }
        out.push(VectorHit { url, score });
    }
    Ok(out)
}

#[cfg(feature = "fastembed")]
fn fastembed_prefix(kind: &str, text: &str) -> String {
    let k = kind.trim();
    if k.is_empty() {
        return text.trim().to_string();
    }
    format!("{k}: {}", text.trim())
}

#[cfg(feature = "fastembed")]
fn embed_fastembed_texts(texts: &[String], kind: &str) -> Result<Vec<Vec<f32>>, String> {
    use fastembed::{EmbeddingModel, TextEmbedding, TextInitOptions};
    use std::sync::OnceLock;

    static MODEL: OnceLock<std::sync::Mutex<Option<TextEmbedding>>> = OnceLock::new();

    let m = MODEL.get_or_init(|| std::sync::Mutex::new(None));
    let mut guard = m
        .lock()
        .map_err(|_| "fastembed model lock poisoned".to_string())?;

    if guard.is_none() {
        // 中文优先：bge-small-zh-v1.5（dim=512，和本项目 EMBED_DIM 对齐）。
        let opts = TextInitOptions::new(EmbeddingModel::BGESmallZHV15)
            .with_show_download_progress(false);
        let model = TextEmbedding::try_new(opts)
            .map_err(|e| format!("初始化 fastembed 失败：{e}"))?;
        *guard = Some(model);
    }

    let model = guard.as_mut().unwrap();
    let mut in_texts: Vec<String> = Vec::with_capacity(texts.len());
    for t in texts {
        in_texts.push(fastembed_prefix(kind, t));
    }
    let vecs = model
        .embed(&in_texts, Some(64))
        .map_err(|e| format!("fastembed 生成 embeddings 失败：{e}"))?;
    for (i, v) in vecs.iter().enumerate() {
        if v.len() != EMBED_DIM {
            return Err(format!(
                "fastembed embeddings 维度不匹配：expect {EMBED_DIM}, got {} (i={i})",
                v.len()
            ));
        }
    }
    Ok(vecs)
}

#[cfg(not(feature = "fastembed"))]
fn embed_fastembed_texts(_texts: &[String], _kind: &str) -> Result<Vec<Vec<f32>>, String> {
    Err("当前后端未启用 fastembed（需要编译 feature=fastembed）".to_string())
}
