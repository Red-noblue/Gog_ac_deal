// Tantivy 关键词检索（可选模块）
//
// 目标：
// - 作为 SQLite FTS5 的可选替代：更强的中文分词/前缀/高亮片段（snippet）。
// - 仅索引短字段（title/notes/tags/digest_one_liner/digest_keywords），不索引正文。
// - 默认不启用：需要编译时开启 `--features tantivy`。
//
// 设计取舍：
// - 先做“可用且稳定”的版本：按库全量重建索引（后续可做增量）。
// - 搜索时若索引不存在/未启用，调用方应回退到 SQLite FTS5。

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TantivyIndexResult {
    pub ok: bool,
    pub message: String,
    pub library_id: String,
    pub index_dir: String,
    pub tokenizer: String,
    pub doc_count: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TantivyDocHit {
    pub id: i64,
    pub score: f64,
    pub snippet: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TantivyIndexMeta {
    version: u32,
    tokenizer: String,
    built_at: String,
    doc_count: u64,
}

#[derive(Default)]
pub struct TantivyRuntime {
    // Cache: per-library opened index + reader.
    cache: HashMap<String, CacheEntry>,
}

#[cfg(feature = "tantivy")]
#[derive(Clone)]
struct CacheEntry {
    index_dir: PathBuf,
    meta: TantivyIndexMeta,
    index: tantivy::Index,
    reader: tantivy::IndexReader,
    schema: tantivy::schema::Schema,
    fields: Fields,
}

#[cfg(feature = "tantivy")]
#[derive(Clone)]
struct Fields {
    id: tantivy::schema::Field,
    title: tantivy::schema::Field,
    notes: tantivy::schema::Field,
    tags: tantivy::schema::Field,
    d1: tantivy::schema::Field,
    dk: tantivy::schema::Field,
}

#[cfg(not(feature = "tantivy"))]
#[derive(Clone, Default)]
struct CacheEntry;

impl TantivyRuntime {
    pub fn available(&self) -> bool {
        cfg!(feature = "tantivy")
    }

    pub fn index_dir(app: &AppHandle, library_id: &str) -> Result<PathBuf, String> {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("app_data_dir: {e}"))?;
        Ok(data_dir
            .join("search_indexes")
            .join("tantivy")
            .join(safe_filename(library_id)))
    }

    pub fn rebuild_index(
        &mut self,
        app: &AppHandle,
        library_id: &str,
        db_path: &Path,
        tokenizer: &str,
    ) -> Result<TantivyIndexResult, String> {
        let t0 = std::time::Instant::now();
        self.cache.remove(library_id);
        rebuild_index_impl(app, library_id, db_path, tokenizer)?;
        // Warm up cache so the first query is fast.
        let _ = self.open_or_load(app, library_id, tokenizer);
        let mut r = read_index_result(app, library_id, tokenizer)?;
        r.elapsed_ms = t0.elapsed().as_millis() as u64;
        Ok(r)
    }

    pub fn search(
        &mut self,
        app: &AppHandle,
        library_id: &str,
        query: &str,
        limit: usize,
        tokenizer_hint: &str,
    ) -> Result<Vec<TantivyDocHit>, String> {
        if !cfg!(feature = "tantivy") {
            return Err("Tantivy 未启用（需要重新编译并开启 features=tantivy）".to_string());
        }
        let ent = self.open_or_load(app, library_id, tokenizer_hint)?;
        search_impl(&ent, query, limit)
    }

    fn open_or_load(
        &mut self,
        app: &AppHandle,
        library_id: &str,
        tokenizer_hint: &str,
    ) -> Result<CacheEntry, String> {
        if let Some(ent) = self.cache.get(library_id) {
            // Cheap clone: index/reader are reference-counted internally.
            return Ok(ent.clone());
        }
        let dir = Self::index_dir(app, library_id)?;
        let meta = read_meta(&dir).unwrap_or_else(|_| TantivyIndexMeta {
            version: 1,
            tokenizer: tokenizer_hint.trim().to_string(),
            built_at: "".to_string(),
            doc_count: 0,
        });

        let ent = open_index_from_dir(&dir, &meta.tokenizer)?;
        self.cache.insert(library_id.to_string(), ent.clone());
        Ok(ent)
    }
}

fn safe_filename(s: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "x".to_string()
    } else {
        out
    }
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("create_dir_all failed: {e}"))?;
    Ok(())
}

fn meta_path(index_dir: &Path) -> PathBuf {
    index_dir.join("meta.json")
}

fn read_meta(index_dir: &Path) -> Result<TantivyIndexMeta, String> {
    let raw =
        std::fs::read_to_string(meta_path(index_dir)).map_err(|e| format!("read meta: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse meta json: {e}"))
}

fn write_meta(index_dir: &Path, meta: &TantivyIndexMeta) -> Result<(), String> {
    ensure_dir(index_dir)?;
    let raw = serde_json::to_string_pretty(meta).map_err(|e| format!("serialize meta: {e}"))?;
    std::fs::write(meta_path(index_dir), raw).map_err(|e| format!("write meta: {e}"))?;
    Ok(())
}

fn now_iso_utc() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "unknown".to_string())
}

fn read_index_result(
    app: &AppHandle,
    library_id: &str,
    tokenizer: &str,
) -> Result<TantivyIndexResult, String> {
    let dir = TantivyRuntime::index_dir(app, library_id)?;
    let meta = read_meta(&dir).unwrap_or_default();
    Ok(TantivyIndexResult {
        ok: true,
        message: "Tantivy 索引已就绪".to_string(),
        library_id: library_id.to_string(),
        index_dir: dir.to_string_lossy().to_string(),
        tokenizer: if meta.tokenizer.trim().is_empty() {
            tokenizer.to_string()
        } else {
            meta.tokenizer
        },
        doc_count: meta.doc_count,
        elapsed_ms: 0,
    })
}

#[cfg(not(feature = "tantivy"))]
fn rebuild_index_impl(
    _app: &AppHandle,
    _library_id: &str,
    _db_path: &Path,
    _tokenizer: &str,
) -> Result<(), String> {
    Err("Tantivy 未启用（需要重新编译并开启 features=tantivy）".to_string())
}

#[cfg(not(feature = "tantivy"))]
fn open_index_from_dir(_index_dir: &Path, _tokenizer: &str) -> Result<CacheEntry, String> {
    Err("Tantivy 未启用（需要重新编译并开启 features=tantivy）".to_string())
}

#[cfg(not(feature = "tantivy"))]
fn search_impl(_ent: &CacheEntry, _query: &str, _limit: usize) -> Result<Vec<TantivyDocHit>, String> {
    Err("Tantivy 未启用（需要重新编译并开启 features=tantivy）".to_string())
}

#[cfg(feature = "tantivy")]
fn rebuild_index_impl(
    app: &AppHandle,
    library_id: &str,
    db_path: &Path,
    tokenizer: &str,
) -> Result<(), String> {
    use rusqlite::Connection;
    use tantivy::doc;
    use tantivy::schema::{IndexRecordOption, Schema, TextFieldIndexing, TextOptions, STORED, TEXT};
    use tantivy::Index;

    let t0 = std::time::Instant::now();
    let tokenizer = normalize_tokenizer(tokenizer);

    let index_dir = TantivyRuntime::index_dir(app, library_id)?;
    // Full rebuild: remove old index directory.
    if index_dir.exists() {
        std::fs::remove_dir_all(&index_dir)
            .map_err(|e| format!("删除旧索引目录失败：{e}"))?;
    }
    ensure_dir(&index_dir)?;

    let mut schema_builder = Schema::builder();
    let id_f = schema_builder.add_i64_field("id", STORED);

    let indexing = TextFieldIndexing::default()
        .set_tokenizer(&tokenizer)
        .set_index_option(IndexRecordOption::WithFreqsAndPositions);
    let text = TextOptions::default().set_indexing_options(indexing).set_stored();
    let title_f = schema_builder.add_text_field("title", text.clone());
    let notes_f = schema_builder.add_text_field("notes", text.clone());
    let tags_f = schema_builder.add_text_field("tags", text.clone());
    let d1_f = schema_builder.add_text_field("digest_one_liner", text.clone());
    let dk_f = schema_builder.add_text_field("digest_keywords", text.clone());
    // A low-cost catch-all field to improve recall (still short fields).
    let all_f = schema_builder.add_text_field("all", TEXT);

    let schema = schema_builder.build();
    let index = Index::create_in_dir(&index_dir, schema.clone())
        .map_err(|e| format!("创建索引失败：{e}"))?;
    register_tokenizers(&index, &tokenizer)?;

    // Keep memory bounded; index size is small (short fields only).
    let mut writer = index
        .writer(80_000_000)
        .map_err(|e| format!("创建 writer 失败：{e}"))?;

    let conn = Connection::open(db_path).map_err(|e| format!("打开库失败：{e}"))?;
    let mut stmt = conn
        .prepare(
            r#"
SELECT id, title, notes, tags, digest_one_liner, digest_keywords
FROM links
ORDER BY id ASC
        "#,
        )
        .map_err(|e| format!("prepare sqlite failed: {e}"))?;

    let mut rows = stmt
        .query([])
        .map_err(|e| format!("query sqlite failed: {e}"))?;

    let mut doc_count: u64 = 0;
    while let Some(r) = rows
        .next()
        .map_err(|e| format!("read sqlite row failed: {e}"))?
    {
        let id: i64 = r.get(0).unwrap_or(0);
        let title: String = r.get(1).unwrap_or_default();
        let notes: String = r.get(2).unwrap_or_default();
        let tags: String = r.get(3).unwrap_or_default();
        let d1: String = r.get(4).unwrap_or_default();
        let dk: String = r.get(5).unwrap_or_default();

        // Keep "all" short-ish: only include already-short fields; avoid正文.
        let all = format!("{title}\n{tags}\n{d1}\n{dk}\n{notes}");

        writer
            .add_document(doc!(
                id_f => id,
                title_f => title,
                notes_f => notes,
                tags_f => tags,
                d1_f => d1,
                dk_f => dk,
                all_f => all,
            ))
            .map_err(|e| format!("add_document failed: {e}"))?;
        doc_count += 1;
    }
    writer.commit().map_err(|e| format!("commit failed: {e}"))?;

    let meta = TantivyIndexMeta {
        version: 1,
        tokenizer: tokenizer.clone(),
        built_at: now_iso_utc(),
        doc_count,
    };
    write_meta(&index_dir, &meta)?;

    let _elapsed_ms = t0.elapsed().as_millis() as u64;
    Ok(())
}

#[cfg(feature = "tantivy")]
fn normalize_tokenizer(tokenizer: &str) -> String {
    let t = tokenizer.trim().to_lowercase();
    if t == "lindera" && cfg!(feature = "tantivy_lindera") {
        "lindera".to_string()
    } else {
        // Default.
        "jieba".to_string()
    }
}

#[cfg(feature = "tantivy")]
fn register_tokenizers(index: &tantivy::Index, tokenizer: &str) -> Result<(), String> {
    let t = tokenizer.trim().to_lowercase();
    if t == "lindera" {
        #[cfg(feature = "tantivy_lindera")]
        {
            use lindera::dictionary::load_dictionary;
            use lindera::mode::Mode;
            use lindera::segmenter::Segmenter;
            use lindera_tantivy::tokenizer::LinderaTokenizer;
            let dictionary = load_dictionary("embedded://cc-cedict")
                .map_err(|e| format!("加载 lindera 字典失败：{e:?}"))?;
            let segmenter = Segmenter::new(Mode::Normal, dictionary, None);
            let tok = LinderaTokenizer::from_segmenter(segmenter);
            index.tokenizers().register("lindera", tok);
            return Ok(());
        }
        #[cfg(not(feature = "tantivy_lindera"))]
        {
            return Err("未启用 tantivy_lindera（无法使用 Lindera tokenizer）".to_string());
        }
    }

    // Default: jieba
    index
        .tokenizers()
        .register("jieba", tantivy_jieba::JiebaTokenizer::new());
    Ok(())
}

#[cfg(feature = "tantivy")]
fn open_index_from_dir(index_dir: &Path, tokenizer_hint: &str) -> Result<CacheEntry, String> {
    use tantivy::Index;
    let index = Index::open_in_dir(index_dir).map_err(|e| format!("打开索引失败：{e}"))?;

    let meta = read_meta(index_dir).unwrap_or_else(|_| TantivyIndexMeta {
        version: 1,
        tokenizer: normalize_tokenizer(tokenizer_hint),
        built_at: "".to_string(),
        doc_count: 0,
    });
    register_tokenizers(&index, &meta.tokenizer)?;

    let schema = index.schema();
    let fields = Fields {
        id: schema
            .get_field("id")
            .map_err(|_| "索引缺少字段：id".to_string())?,
        title: schema
            .get_field("title")
            .map_err(|_| "索引缺少字段：title".to_string())?,
        notes: schema
            .get_field("notes")
            .map_err(|_| "索引缺少字段：notes".to_string())?,
        tags: schema
            .get_field("tags")
            .map_err(|_| "索引缺少字段：tags".to_string())?,
        d1: schema
            .get_field("digest_one_liner")
            .map_err(|_| "索引缺少字段：digest_one_liner".to_string())?,
        dk: schema
            .get_field("digest_keywords")
            .map_err(|_| "索引缺少字段：digest_keywords".to_string())?,
    };

    let reader = index.reader().map_err(|e| format!("reader failed: {e}"))?;
    Ok(CacheEntry {
        index_dir: index_dir.to_path_buf(),
        meta,
        index,
        reader,
        schema,
        fields,
    })
}

#[cfg(feature = "tantivy")]
fn search_impl(ent: &CacheEntry, query: &str, limit: usize) -> Result<Vec<TantivyDocHit>, String> {
    use tantivy::collector::TopDocs;
    use tantivy::query::QueryParser;
    use tantivy::schema::Value;
    use tantivy::snippet::SnippetGenerator;

    let limit = limit.clamp(1, 200);
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }

    let searcher = ent.reader.searcher();

    let mut qp = QueryParser::for_index(
        &ent.index,
        vec![
            ent.fields.title,
            ent.fields.tags,
            ent.fields.d1,
            ent.fields.dk,
            ent.fields.notes,
        ],
    );
    qp.set_conjunction_by_default();
    // Boost important fields.
    qp.set_field_boost(ent.fields.title, 3.0);
    qp.set_field_boost(ent.fields.tags, 2.0);
    qp.set_field_boost(ent.fields.dk, 2.5);
    qp.set_field_boost(ent.fields.d1, 2.0);
    qp.set_field_boost(ent.fields.notes, 1.0);

    let query = qp.parse_query(q).map_err(|e| format!("解析查询失败：{e}"))?;
    let top_docs = searcher
        .search(&query, &TopDocs::with_limit(limit))
        .map_err(|e| format!("搜索失败：{e}"))?;

    // Prefer digest_one_liner snippet; fall back to title.
    let snip_d1 = SnippetGenerator::create(&searcher, &query, ent.fields.d1).ok();
    let snip_title = SnippetGenerator::create(&searcher, &query, ent.fields.title).ok();

    let mut out: Vec<TantivyDocHit> = Vec::new();
    for (score, addr) in top_docs {
        let doc: tantivy::schema::TantivyDocument = searcher
            .doc(addr)
            .map_err(|e| format!("读取文档失败：{e}"))?;
        let id = doc
            .get_first(ent.fields.id)
            .and_then(|v| v.as_i64())
            .unwrap_or(0);

        let mut snippet = String::new();
        if let Some(g) = &snip_d1 {
            snippet = g.snippet_from_doc(&doc).to_html();
        }
        if snippet.trim().is_empty() {
            if let Some(g) = &snip_title {
                snippet = g.snippet_from_doc(&doc).to_html();
            }
        }
        // Trim snippet (keep it short; UI also truncates).
        if snippet.len() > 240 {
            snippet.truncate(240);
            snippet.push_str("…");
        }

        out.push(TantivyDocHit {
            id,
            score: score as f64,
            snippet,
        });
    }
    Ok(out)
}
