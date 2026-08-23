// 同义词词典（可配置）
//
// 目标：
// - 让用户可以自定义“同义词扩展”词典，用于提升找回（召回率）。
// - 支持全局词典 + 按库词典（同一台机器上的多个库可各自定制）。
//
// 存储位置（app_config_dir）：
// - 全局：<config>/synonyms/global.json
// - 按库：<config>/synonyms/<libraryId>.json
//
// 文件格式（两种都接受，保存时会规范化为第 1 种）：
// 1) { "version": 1, "synonyms": { "注册": ["报名", "registration"] } }
// 2) { "注册": ["报名", "registration"] }

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SynonymsFile {
    pub version: u32,
    pub synonyms: HashMap<String, Vec<String>>,
}

fn cfg_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("获取 app_config_dir 失败：{e}"))
}

pub fn synonyms_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(cfg_dir(app)?.join("synonyms"))
}

pub fn synonyms_path(app: &AppHandle, library_id: Option<&str>) -> Result<PathBuf, String> {
    let dir = synonyms_dir(app)?;
    let file = match library_id {
        None => "global.json".to_string(),
        Some(id) => format!("{id}.json"),
    };
    Ok(dir.join(file))
}

fn norm_key(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() {
        return "".to_string();
    }
    // For ASCII we normalize to lowercase to match agent token behavior.
    if t.is_ascii() {
        t.to_lowercase()
    } else {
        t.to_string()
    }
}

fn norm_val(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() {
        return "".to_string();
    }
    if t.is_ascii() {
        t.to_lowercase()
    } else {
        t.to_string()
    }
}

fn normalize_map(m: &HashMap<String, Vec<String>>) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for (k, vs) in m {
        let kk = norm_key(k);
        if kk.is_empty() {
            continue;
        }
        let mut uniq: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for v in vs {
            let vv = norm_val(v);
            if vv.is_empty() {
                continue;
            }
            if vv == kk {
                continue;
            }
            if seen.insert(vv.clone()) {
                uniq.push(vv);
            }
            if uniq.len() >= 32 {
                break;
            }
        }
        if uniq.is_empty() {
            continue;
        }
        out.insert(kk, uniq);
    }
    out
}

fn parse_content(content: &str) -> Result<SynonymsFile, String> {
    let raw = content.trim();
    if raw.is_empty() {
        return Ok(SynonymsFile {
            version: 1,
            synonyms: HashMap::new(),
        });
    }

    // Accept two formats.
    let v: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("解析 JSON 失败：{e}"))?;
    if let Some(obj) = v.as_object() {
        if obj.contains_key("synonyms") {
            let f: SynonymsFile = serde_json::from_value(v)
                .map_err(|e| format!("解析同义词文件失败（需要 {{version,synonyms}}）：{e}"))?;
            let mut f2 = f.clone();
            f2.version = 1;
            f2.synonyms = normalize_map(&f.synonyms);
            return Ok(f2);
        }
        // Treat the whole object as synonyms map.
        let m: HashMap<String, Vec<String>> = serde_json::from_value(v)
            .map_err(|e| format!("解析同义词映射失败（需要 {{key:[...]}}）：{e}"))?;
        return Ok(SynonymsFile {
            version: 1,
            synonyms: normalize_map(&m),
        });
    }
    Err("同义词文件必须是 JSON 对象（例如 {\"注册\":[\"报名\"]}）".to_string())
}

pub fn load_synonyms(app: &AppHandle, library_id: Option<&str>) -> Result<SynonymsFile, String> {
    let p = synonyms_path(app, library_id)?;
    if !p.exists() {
        return Ok(SynonymsFile {
            version: 1,
            synonyms: HashMap::new(),
        });
    }
    let content =
        std::fs::read_to_string(&p).map_err(|e| format!("读取同义词文件失败：{}：{e}", p.display()))?;
    parse_content(&content)
}

pub fn save_synonyms(
    app: &AppHandle,
    library_id: Option<&str>,
    content: &str,
) -> Result<PathBuf, String> {
    let p = synonyms_path(app, library_id)?;
    let dir = p.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("创建同义词目录失败：{}：{e}", dir.display()))?;
    let f = parse_content(content)?;
    let text = serde_json::to_string_pretty(&f).map_err(|e| format!("序列化同义词文件失败：{e}"))?;
    std::fs::write(&p, text)
        .map_err(|e| format!("写入同义词文件失败：{}：{e}", p.display()))?;
    Ok(p)
}

