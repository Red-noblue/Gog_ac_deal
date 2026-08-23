// SQLite 存储层：
// - links 表：share_url + title + account + created_text + scraped_at + notes/tags/favorite
// - links_fts 表：FTS5 全文检索（title/notes/tags）
//
// 说明：本层不关心“库列表”，只负责对一个 SQLite 文件读写。

use std::path::Path;

use rusqlite::types::Value;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use std::collections::HashSet;

pub struct Db {
    conn: Connection,
}

#[derive(Debug, Clone)]
pub struct HitRow {
    pub id: i64,
    pub account: String,
    pub title: String,
    pub url: String,
    pub created_text: String,
    pub scraped_at: String,
    pub notes: String,
    pub tags: String,
    pub favorite: bool,
    pub body_status: String,
    pub body_fetched_at: String,
    pub body_error: String,
    pub digest_status: String,
    pub digest_fetched_at: String,
    pub digest_error: String,
    pub digest_text: String,
    pub digest_one_liner: String,
    pub digest_keywords: String,
    pub rank: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ExportRow {
    pub id: i64,
    pub account: String,
    pub title: String,
    pub url: String,
    pub created_text: String,
    pub scraped_at: String,
    pub notes: String,
    pub tags: String,
    pub favorite: bool,
    pub body_status: String,
    pub body_fetched_at: String,
    pub body_error: String,
    pub body_text: String,
    pub body_json: String,
    pub body_source: String,
    pub digest_status: String,
    pub digest_fetched_at: String,
    pub digest_error: String,
    pub digest_source: String,
    pub digest_text: String,
    pub digest_one_liner: String,
    pub digest_keywords: String,
}

#[derive(Debug, Clone)]
pub struct BodyRow {
    pub url: String,
    pub title: String,
    pub body_status: String,
    pub body_fetched_at: String,
    pub body_error: String,
    pub body_text: String,
    pub body_json: String,
    pub digest_text: String,
    pub digest_one_liner: String,
    pub digest_keywords: String,
}

#[derive(Debug, Deserialize)]
struct ExportFile {
    kind: Option<String>,
    version: Option<u32>,
    account: Option<String>,
    items: Vec<ExportItem>,
}

#[derive(Debug, Deserialize)]
struct ExportItem {
    account: Option<String>,
    title: Option<String>,
    url: Option<String>,
    #[serde(alias = "createdText")]
    created_text: Option<String>,
    #[serde(alias = "scrapedAt")]
    scraped_at: Option<String>,
    // Extended fields exported by this app (optional for backward compatibility).
    notes: Option<String>,
    tags: Option<String>,
    favorite: Option<bool>,
    #[serde(alias = "bodyStatus")]
    body_status: Option<String>,
    #[serde(alias = "bodyFetchedAt")]
    body_fetched_at: Option<String>,
    #[serde(alias = "bodyError")]
    body_error: Option<String>,
    #[serde(alias = "bodyText")]
    body_text: Option<String>,
    #[serde(alias = "bodyJson")]
    body_json: Option<String>,
    #[serde(alias = "bodySource")]
    body_source: Option<String>,
    #[serde(alias = "digestStatus")]
    digest_status: Option<String>,
    #[serde(alias = "digestFetchedAt")]
    digest_fetched_at: Option<String>,
    #[serde(alias = "digestError")]
    digest_error: Option<String>,
    #[serde(alias = "digestSource")]
    digest_source: Option<String>,
    #[serde(alias = "digestText")]
    digest_text: Option<String>,
    #[serde(alias = "digestOneLiner")]
    digest_one_liner: Option<String>,
    #[serde(alias = "digestKeywords")]
    digest_keywords: Option<String>,
}

fn normalize(s: Option<&str>) -> String {
    s.unwrap_or("").trim().to_string()
}

fn is_share_url(u: &str) -> bool {
    u.contains("gemini.google.com/share/") || u.contains("share.gemini.google/")
}

fn parse_tags(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for part in raw.split(|c: char| matches!(c, ',' | '，' | ';' | '；' | '|' | '、' | '\n' | '\t'))
    {
        let t = part.trim();
        if t.is_empty() {
            continue;
        }
        let key = t.to_lowercase();
        if seen.insert(key) {
            out.push(t.to_string());
        }
    }
    out
}

fn merge_tags(old: &str, add: &str) -> String {
    let mut out = parse_tags(old);
    if add.trim().is_empty() {
        return out.join(", ");
    }
    let mut seen: HashSet<String> = out.iter().map(|t| t.to_lowercase()).collect();
    for t in parse_tags(add) {
        let k = t.to_lowercase();
        if seen.insert(k) {
            out.push(t);
        }
    }
    out.join(", ")
}

fn merge_notes(old: &str, add: &str) -> String {
    let a = add.trim();
    if a.is_empty() {
        return old.to_string();
    }
    let o = old.trim();
    if o.is_empty() {
        return a.to_string();
    }
    if o.contains(a) {
        return o.to_string();
    }
    if a.contains(o) {
        return a.to_string();
    }
    format!("{o}\n\n---\n\n{a}")
}

fn make_fts_query(q: &str) -> Option<String> {
    let mut tokens: Vec<String> = Vec::new();
    for raw in q.split_whitespace() {
        let cleaned = raw
            .replace('"', " ")
            .replace('\'', " ")
            .replace(':', " ")
            .replace('；', " ")
            .replace(';', " ")
            .replace('，', " ")
            .replace(',', " ")
            .replace('(', " ")
            .replace(')', " ")
            .replace('[', " ")
            .replace(']', " ")
            .replace('{', " ")
            .replace('}', " ")
            .trim()
            .to_string();
        if cleaned.is_empty() {
            continue;
        }
        let n = cleaned.chars().count();
        // Prefix match to make it feel "fuzzy" (e.g. "美" -> "美*" / "NuScen" -> "NuScen*").
        //
        // Note: For CJK users, single-character queries are common. If we keep n>=2,
        // "美" won't match "美赛..." in FTS. The dataset size is small enough that
        // prefix searching for 1-char tokens is acceptable here.
        if n >= 1 && !cleaned.ends_with('*') {
            tokens.push(format!("{cleaned}*"));
        } else {
            tokens.push(cleaned);
        }
    }
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" "))
    }
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("open sqlite failed: {e}"))?;
        // With multiple background workers (fetch/digest/index), concurrent writes can happen.
        // Busy timeout reduces "database is locked" transient failures.
        let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));
        Ok(Self { conn })
    }

    pub fn ensure_schema(&self) -> Result<(), String> {
        // WAL improves concurrent reads and is generally good for desktop apps.
        // FTS5 must be enabled in the SQLite build; if it's missing, this will error.
        let ddl = r#"
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY,
  account TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL UNIQUE,
  created_text TEXT NOT NULL DEFAULT '',
  scraped_at TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  favorite INTEGER NOT NULL DEFAULT 0,

  -- Gemini 正文抓取（V1）：可用于向量检索/摘要/回看。
  body_status TEXT NOT NULL DEFAULT '',
  body_attempts INTEGER NOT NULL DEFAULT 0,
  body_error TEXT NOT NULL DEFAULT '',
  body_fetched_at TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  body_json TEXT NOT NULL DEFAULT '',
  body_source TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL DEFAULT '',

  -- 对话摘要/压缩（V1）：用于检索与降低向量/LLM 成本。
  digest_status TEXT NOT NULL DEFAULT '',
  digest_attempts INTEGER NOT NULL DEFAULT 0,
  digest_error TEXT NOT NULL DEFAULT '',
  digest_fetched_at TEXT NOT NULL DEFAULT '',
  digest_source TEXT NOT NULL DEFAULT '',
  digest_text TEXT NOT NULL DEFAULT '',
  digest_one_liner TEXT NOT NULL DEFAULT '',
  digest_keywords TEXT NOT NULL DEFAULT ''
);

CREATE VIRTUAL TABLE IF NOT EXISTS links_fts
USING fts5(
  title,
  notes,
  tags,
  content='links',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS links_ai AFTER INSERT ON links BEGIN
  INSERT INTO links_fts(rowid, title, notes, tags)
  VALUES (new.id, new.title, new.notes, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS links_ad AFTER DELETE ON links BEGIN
  INSERT INTO links_fts(links_fts, rowid, title, notes, tags)
  VALUES('delete', old.id, old.title, old.notes, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS links_au AFTER UPDATE ON links BEGIN
  INSERT INTO links_fts(links_fts, rowid, title, notes, tags)
  VALUES('delete', old.id, old.title, old.notes, old.tags);
  INSERT INTO links_fts(rowid, title, notes, tags)
  VALUES (new.id, new.title, new.notes, new.tags);
END;

-- FTS vocab（用于拼写纠错/统计等；虚拟表，不会复制数据）
CREATE VIRTUAL TABLE IF NOT EXISTS links_fts_vocab
USING fts5vocab(links_fts, 'row');
"#;
        self.conn
            .execute_batch(ddl)
            .map_err(|e| format!("init schema failed (FTS5 unavailable?): {e}"))?;
        // Migration: add new columns if upgrading an existing DB.
        // SQLite doesn't support `ADD COLUMN IF NOT EXISTS`, so we probe via PRAGMA.
        let mut cols: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut stmt = self
            .conn
            .prepare("PRAGMA table_info(links)")
            .map_err(|e| format!("pragma table_info failed: {e}"))?;
        let mut rows = stmt
            .query(params![])
            .map_err(|e| format!("pragma query failed: {e}"))?;
        while let Some(r) = rows
            .next()
            .map_err(|e| format!("read pragma row failed: {e}"))?
        {
            let name: String = r.get(1).unwrap_or_default();
            if !name.trim().is_empty() {
                cols.insert(name);
            }
        }
        drop(rows);
        drop(stmt);

        let add_col = |conn: &Connection,
                       cols: &std::collections::HashSet<String>,
                       name: &str,
                       ddl: &str|
         -> Result<(), String> {
            if cols.contains(name) {
                return Ok(());
            }
            conn.execute_batch(ddl)
                .map_err(|e| format!("add column {name} failed: {e}"))?;
            Ok(())
        };

        add_col(
            &self.conn,
            &cols,
            "body_status",
            "ALTER TABLE links ADD COLUMN body_status TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_attempts",
            "ALTER TABLE links ADD COLUMN body_attempts INTEGER NOT NULL DEFAULT 0",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_error",
            "ALTER TABLE links ADD COLUMN body_error TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_fetched_at",
            "ALTER TABLE links ADD COLUMN body_fetched_at TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_text",
            "ALTER TABLE links ADD COLUMN body_text TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_json",
            "ALTER TABLE links ADD COLUMN body_json TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_source",
            "ALTER TABLE links ADD COLUMN body_source TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "body_html",
            "ALTER TABLE links ADD COLUMN body_html TEXT NOT NULL DEFAULT ''",
        )?;

        add_col(
            &self.conn,
            &cols,
            "digest_status",
            "ALTER TABLE links ADD COLUMN digest_status TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_attempts",
            "ALTER TABLE links ADD COLUMN digest_attempts INTEGER NOT NULL DEFAULT 0",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_error",
            "ALTER TABLE links ADD COLUMN digest_error TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_fetched_at",
            "ALTER TABLE links ADD COLUMN digest_fetched_at TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_source",
            "ALTER TABLE links ADD COLUMN digest_source TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_text",
            "ALTER TABLE links ADD COLUMN digest_text TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_one_liner",
            "ALTER TABLE links ADD COLUMN digest_one_liner TEXT NOT NULL DEFAULT ''",
        )?;
        add_col(
            &self.conn,
            &cols,
            "digest_keywords",
            "ALTER TABLE links ADD COLUMN digest_keywords TEXT NOT NULL DEFAULT ''",
        )?;

        Ok(())
    }

    pub fn import_export_json(&mut self, content: &str) -> Result<(u64, u64, u64), String> {
        let parsed: ExportFile =
            serde_json::from_str(content).map_err(|e| format!("parse export json failed: {e}"))?;

        // Prefer item.account; fallback to file.account; else empty.
        let file_account = parsed.account.unwrap_or_default();
        let mut imported = 0u64;
        let mut updated = 0u64;
        let mut skipped = 0u64;

        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("begin tx failed: {e}"))?;

        let mut sel = tx
      .prepare_cached("SELECT id, account, title, created_text, scraped_at, notes, tags, favorite, body_status, body_fetched_at, body_error, body_text, body_json, body_source, digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords, digest_source FROM links WHERE url = ?1")
      .map_err(|e| format!("prepare select failed: {e}"))?;
        let mut ins = tx
      .prepare_cached(
        "INSERT INTO links(account, title, url, created_text, scraped_at, notes, tags, favorite, body_status, body_fetched_at, body_error, body_text, body_json, body_source, body_html, digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords, digest_source) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
      )
      .map_err(|e| format!("prepare insert failed: {e}"))?;
        let mut upd = tx
      .prepare_cached(
        "UPDATE links SET account=?1, title=?2, created_text=?3, scraped_at=?4, notes=?5, tags=?6, favorite=?7, body_status=?8, body_fetched_at=?9, body_error=?10, body_text=?11, body_json=?12, body_source=?13, digest_status=?14, digest_fetched_at=?15, digest_error=?16, digest_text=?17, digest_one_liner=?18, digest_keywords=?19, digest_source=?20 WHERE url=?21",
      )
      .map_err(|e| format!("prepare update failed: {e}"))?;

        for it in parsed.items {
            let url = normalize(it.url.as_deref());
            if url.is_empty() || !is_share_url(&url) {
                skipped += 1;
                continue;
            }

            // For incremental imports, treat missing/empty fields as "no update" (keep old).
            let title_in = it.title.as_deref().map(|s| normalize(Some(s)));
            let title_opt = title_in.as_ref().and_then(|s| {
                if s.trim().is_empty() {
                    None
                } else {
                    Some(s.clone())
                }
            });

            let account_in = it.account.as_deref().map(|s| normalize(Some(s)));
            let mut account_opt = account_in.as_ref().and_then(|s| {
                if s.trim().is_empty() {
                    None
                } else {
                    Some(s.clone())
                }
            });
            if account_opt.is_none() && !file_account.trim().is_empty() {
                account_opt = Some(file_account.clone());
            }

            let created_in = it.created_text.as_deref().map(|s| normalize(Some(s)));
            let created_opt = created_in.as_ref().and_then(|s| {
                if s.trim().is_empty() {
                    None
                } else {
                    Some(s.clone())
                }
            });

            let scraped_in = it.scraped_at.as_deref().map(|s| normalize(Some(s)));
            let scraped_opt = scraped_in.as_ref().and_then(|s| {
                if s.trim().is_empty() {
                    None
                } else {
                    Some(s.clone())
                }
            });

            let in_notes = it.notes.as_deref().map(|s| normalize(Some(s)));
            let in_tags = it.tags.as_deref().map(|s| normalize(Some(s)));
            let in_fav = it.favorite;
            let in_body_status = it.body_status.as_deref().map(|s| normalize(Some(s)));
            let in_body_fetched_at = it.body_fetched_at.as_deref().map(|s| normalize(Some(s)));
            let in_body_error = it.body_error.as_deref().map(|s| normalize(Some(s)));
            let in_body_text = it.body_text.as_deref().map(|s| normalize(Some(s)));
            let in_body_json = it.body_json.as_deref().map(|s| normalize(Some(s)));
            let in_body_source = it.body_source.as_deref().map(|s| normalize(Some(s)));
            let in_digest_status = it.digest_status.as_deref().map(|s| normalize(Some(s)));
            let in_digest_fetched_at = it.digest_fetched_at.as_deref().map(|s| normalize(Some(s)));
            let in_digest_error = it.digest_error.as_deref().map(|s| normalize(Some(s)));
            let in_digest_text = it.digest_text.as_deref().map(|s| normalize(Some(s)));
            let in_digest_one_liner = it.digest_one_liner.as_deref().map(|s| normalize(Some(s)));
            let in_digest_keywords = it.digest_keywords.as_deref().map(|s| normalize(Some(s)));
            let in_digest_source = it.digest_source.as_deref().map(|s| normalize(Some(s)));

            let row: Option<(
                i64,
                String,
                String,
                String,
                String,
                String,
                String,
                i64,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
                String,
            )> = sel
                .query_row(params![url], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                        r.get(13)?,
                        r.get(14)?,
                        r.get(15)?,
                        r.get(16)?,
                        r.get(17)?,
                        r.get(18)?,
                        r.get(19)?,
                        r.get(20)?,
                    ))
                })
                .optional()
                .map_err(|e| format!("select failed: {e}"))?;

            match row {
                None => {
                    let notes = in_notes.unwrap_or_default();
                    let tags_raw = in_tags.unwrap_or_default();
                    let tags = merge_tags("", &tags_raw);
                    let fav = if in_fav.unwrap_or(false) { 1 } else { 0 };
                    let body_text = in_body_text.unwrap_or_default();
                    let body_json = in_body_json.unwrap_or_default();
                    let body_source = in_body_source.unwrap_or_default();
                    let body_fetched_at = in_body_fetched_at.unwrap_or_default();
                    let body_status_in = in_body_status.unwrap_or_default();
                    let body_error_in = in_body_error.unwrap_or_default();

                    let has_body = !body_text.trim().is_empty();
                    let body_status = if has_body {
                        "ok".to_string()
                    } else {
                        body_status_in
                    };
                    let body_error = if has_body {
                        "".to_string()
                    } else {
                        body_error_in
                    };

                    let digest_text = in_digest_text.unwrap_or_default();
                    let digest_one_liner = in_digest_one_liner.unwrap_or_default();
                    let digest_keywords = in_digest_keywords.unwrap_or_default();
                    let digest_source = in_digest_source.unwrap_or_default();
                    let digest_fetched_at = in_digest_fetched_at.unwrap_or_default();
                    let digest_status_in = in_digest_status.unwrap_or_default();
                    let digest_error_in = in_digest_error.unwrap_or_default();
                    let has_digest = !digest_text.trim().is_empty()
                        || !digest_one_liner.trim().is_empty()
                        || !digest_keywords.trim().is_empty();
                    let digest_status = if has_digest {
                        "ok".to_string()
                    } else {
                        digest_status_in
                    };
                    let digest_error = if has_digest {
                        "".to_string()
                    } else {
                        digest_error_in
                    };

                    ins.execute(params![
                        account_opt.unwrap_or_default(),
                        title_opt.unwrap_or_default(),
                        url,
                        created_opt.unwrap_or_default(),
                        scraped_opt.unwrap_or_default(),
                        notes,
                        tags,
                        fav,
                        body_status,
                        body_fetched_at,
                        body_error,
                        body_text,
                        body_json,
                        body_source,
                        "", // body_html (optional; default empty)
                        digest_status,
                        digest_fetched_at,
                        digest_error,
                        digest_text,
                        digest_one_liner,
                        digest_keywords,
                        digest_source,
                    ])
                    .map_err(|e| format!("insert failed: {e}"))?;
                    imported += 1;
                }
                Some((
                    _id,
                    old_account,
                    old_title,
                    old_created_text,
                    old_scraped_at,
                    old_notes,
                    old_tags,
                    old_fav,
                    old_body_status,
                    old_body_fetched_at,
                    old_body_error,
                    old_body_text,
                    old_body_json,
                    old_body_source,
                    old_digest_status,
                    old_digest_fetched_at,
                    old_digest_error,
                    old_digest_text,
                    old_digest_one_liner,
                    old_digest_keywords,
                    old_digest_source,
                )) => {
                    let new_account = account_opt.clone().unwrap_or_else(|| old_account.clone());
                    let new_title = title_opt.clone().unwrap_or_else(|| old_title.clone());
                    let new_created_text = created_opt
                        .clone()
                        .unwrap_or_else(|| old_created_text.clone());
                    let new_scraped_at = scraped_opt
                        .clone()
                        .unwrap_or_else(|| old_scraped_at.clone());

                    // Merge semantics for duplicates:
                    // - tags: union (dedupe by case-insensitive)
                    // - notes: append if different
                    // - favorite: OR (true wins; false won't clear)
                    let new_notes = if let Some(v) = in_notes.clone() {
                        if v.trim().is_empty() {
                            old_notes.clone()
                        } else {
                            merge_notes(&old_notes, &v)
                        }
                    } else {
                        old_notes.clone()
                    };

                    let new_tags = if let Some(v) = in_tags.clone() {
                        if v.trim().is_empty() {
                            old_tags.clone()
                        } else {
                            merge_tags(&old_tags, &v)
                        }
                    } else {
                        old_tags.clone()
                    };

                    let new_fav_bool = (old_fav != 0) || in_fav.unwrap_or(false);
                    let new_fav = if new_fav_bool { 1 } else { 0 };

                    // Body merge:
                    // - Only fill when old is empty (avoid overwriting already-fetched bodies).
                    let mut new_body_text = old_body_text.clone();
                    if new_body_text.trim().is_empty() {
                        if let Some(v) = in_body_text.clone() {
                            if !v.trim().is_empty() {
                                new_body_text = v;
                            }
                        }
                    }
                    let mut new_body_json = old_body_json.clone();
                    if new_body_json.trim().is_empty() {
                        if let Some(v) = in_body_json.clone() {
                            if !v.trim().is_empty() {
                                new_body_json = v;
                            }
                        }
                    }
                    let mut new_body_fetched_at = old_body_fetched_at.clone();
                    if new_body_fetched_at.trim().is_empty() {
                        if let Some(v) = in_body_fetched_at.clone() {
                            if !v.trim().is_empty() {
                                new_body_fetched_at = v;
                            }
                        }
                    }
                    let mut new_body_source = old_body_source.clone();
                    if new_body_source.trim().is_empty() {
                        if let Some(v) = in_body_source.clone() {
                            if !v.trim().is_empty() {
                                new_body_source = v;
                            }
                        }
                    }

                    let mut new_body_status = old_body_status.clone();
                    let has_body = !new_body_text.trim().is_empty();
                    if has_body {
                        new_body_status = "ok".to_string();
                    } else if new_body_status.trim().is_empty() {
                        if let Some(v) = in_body_status.clone() {
                            if !v.trim().is_empty() {
                                new_body_status = v;
                            }
                        }
                    }

                    let mut new_body_error = old_body_error.clone();
                    if has_body {
                        new_body_error = "".to_string();
                    } else if new_body_error.trim().is_empty() {
                        if let Some(v) = in_body_error.clone() {
                            if !v.trim().is_empty() {
                                new_body_error = v;
                            }
                        }
                    }

                    // Digest merge:
                    // - Only fill when old is empty (avoid overwriting user-customized summaries).
                    let mut new_digest_text = old_digest_text.clone();
                    if new_digest_text.trim().is_empty() {
                        if let Some(v) = in_digest_text.clone() {
                            if !v.trim().is_empty() {
                                new_digest_text = v;
                            }
                        }
                    }
                    let mut new_digest_one_liner = old_digest_one_liner.clone();
                    if new_digest_one_liner.trim().is_empty() {
                        if let Some(v) = in_digest_one_liner.clone() {
                            if !v.trim().is_empty() {
                                new_digest_one_liner = v;
                            }
                        }
                    }
                    let mut new_digest_keywords = old_digest_keywords.clone();
                    if new_digest_keywords.trim().is_empty() {
                        if let Some(v) = in_digest_keywords.clone() {
                            if !v.trim().is_empty() {
                                new_digest_keywords = v;
                            }
                        }
                    }
                    let mut new_digest_fetched_at = old_digest_fetched_at.clone();
                    if new_digest_fetched_at.trim().is_empty() {
                        if let Some(v) = in_digest_fetched_at.clone() {
                            if !v.trim().is_empty() {
                                new_digest_fetched_at = v;
                            }
                        }
                    }
                    let mut new_digest_source = old_digest_source.clone();
                    if new_digest_source.trim().is_empty() {
                        if let Some(v) = in_digest_source.clone() {
                            if !v.trim().is_empty() {
                                new_digest_source = v;
                            }
                        }
                    }

                    let mut new_digest_status = old_digest_status.clone();
                    let has_digest = !new_digest_text.trim().is_empty()
                        || !new_digest_one_liner.trim().is_empty()
                        || !new_digest_keywords.trim().is_empty();
                    if has_digest {
                        new_digest_status = "ok".to_string();
                    } else if new_digest_status.trim().is_empty() {
                        if let Some(v) = in_digest_status.clone() {
                            if !v.trim().is_empty() {
                                new_digest_status = v;
                            }
                        }
                    }

                    let mut new_digest_error = old_digest_error.clone();
                    if has_digest {
                        new_digest_error = "".to_string();
                    } else if new_digest_error.trim().is_empty() {
                        if let Some(v) = in_digest_error.clone() {
                            if !v.trim().is_empty() {
                                new_digest_error = v;
                            }
                        }
                    }

                    if old_account == new_account
                        && old_title == new_title
                        && old_created_text == new_created_text
                        && old_scraped_at == new_scraped_at
                        && old_notes == new_notes
                        && old_tags == new_tags
                        && old_fav == new_fav
                        && old_body_status == new_body_status
                        && old_body_fetched_at == new_body_fetched_at
                        && old_body_error == new_body_error
                        && old_body_text == new_body_text
                        && old_body_json == new_body_json
                        && old_body_source == new_body_source
                        && old_digest_status == new_digest_status
                        && old_digest_fetched_at == new_digest_fetched_at
                        && old_digest_error == new_digest_error
                        && old_digest_text == new_digest_text
                        && old_digest_one_liner == new_digest_one_liner
                        && old_digest_keywords == new_digest_keywords
                        && old_digest_source == new_digest_source
                    {
                        skipped += 1;
                    } else {
                        upd.execute(params![
                            new_account,
                            new_title,
                            new_created_text,
                            new_scraped_at,
                            new_notes,
                            new_tags,
                            new_fav,
                            new_body_status,
                            new_body_fetched_at,
                            new_body_error,
                            new_body_text,
                            new_body_json,
                            new_body_source,
                            new_digest_status,
                            new_digest_fetched_at,
                            new_digest_error,
                            new_digest_text,
                            new_digest_one_liner,
                            new_digest_keywords,
                            new_digest_source,
                            url
                        ])
                        .map_err(|e| format!("update failed: {e}"))?;
                        updated += 1;
                    }
                }
            }
        }

        // Drop cached statements before committing the transaction; otherwise `tx` is still borrowed.
        drop(sel);
        drop(ins);
        drop(upd);
        tx.commit().map_err(|e| format!("commit failed: {e}"))?;
        Ok((imported, updated, skipped))
    }

    pub fn import_export_csv(&mut self, content: &str) -> Result<(u64, u64, u64), String> {
        let mut rdr = csv::ReaderBuilder::new()
            .flexible(true)
            .from_reader(content.as_bytes());

        let headers = rdr
            .headers()
            .map_err(|e| format!("read csv headers failed: {e}"))?
            .clone();

        let idx = |name: &str| headers.iter().position(|h| h.eq_ignore_ascii_case(name));
        let i_account = idx("account");
        let i_title = idx("title");
        let i_url = idx("url");
        let i_created = idx("created_text");
        let i_scraped = idx("scraped_at");
        let i_notes = idx("notes");
        let i_tags = idx("tags");
        let i_fav = idx("favorite");

        if i_title.is_none() || i_url.is_none() {
            return Err("CSV 缺少必要列：title/url".to_string());
        }

        let mut imported = 0u64;
        let mut updated = 0u64;
        let mut skipped = 0u64;

        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("begin tx failed: {e}"))?;

        let mut sel = tx
      .prepare_cached("SELECT id, account, title, created_text, scraped_at, notes, tags, favorite FROM links WHERE url = ?1")
      .map_err(|e| format!("prepare select failed: {e}"))?;
        let mut ins = tx
      .prepare_cached(
        "INSERT INTO links(account, title, url, created_text, scraped_at, notes, tags, favorite) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      )
      .map_err(|e| format!("prepare insert failed: {e}"))?;
        let mut upd = tx
      .prepare_cached(
        "UPDATE links SET account=?1, title=?2, created_text=?3, scraped_at=?4, notes=?5, tags=?6, favorite=?7 WHERE url=?8",
      )
      .map_err(|e| format!("prepare update failed: {e}"))?;

        for rec in rdr.records() {
            let rec = rec.map_err(|e| format!("read csv record failed: {e}"))?;
            let url = normalize(i_url.and_then(|i| rec.get(i)));
            if url.is_empty() || !is_share_url(&url) {
                skipped += 1;
                continue;
            }
            let title = normalize(i_title.and_then(|i| rec.get(i)));
            let account = normalize(i_account.and_then(|i| rec.get(i)));
            let created_text = normalize(i_created.and_then(|i| rec.get(i)));
            let scraped_at = normalize(i_scraped.and_then(|i| rec.get(i)));
            let in_notes = i_notes
                .and_then(|i| rec.get(i))
                .map(|s| s.trim().to_string());
            let in_tags = i_tags
                .and_then(|i| rec.get(i))
                .map(|s| s.trim().to_string());
            let in_fav = i_fav.and_then(|i| rec.get(i)).map(|s| {
                let v = s.trim().to_lowercase();
                v == "1" || v == "true" || v == "yes" || v == "y" || v == "on" || v == "★"
            });

            let row: Option<(i64, String, String, String, String, String, String, i64)> = sel
                .query_row(params![url], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                })
                .optional()
                .map_err(|e| format!("select failed: {e}"))?;

            match row {
                None => {
                    let notes = in_notes.clone().unwrap_or_default();
                    let tags = merge_tags("", in_tags.clone().unwrap_or_default().as_str());
                    let fav = if in_fav.unwrap_or(false) { 1 } else { 0 };
                    ins.execute(params![
                        account,
                        title,
                        url,
                        created_text,
                        scraped_at,
                        notes,
                        tags,
                        fav
                    ])
                    .map_err(|e| format!("insert failed: {e}"))?;
                    imported += 1;
                }
                Some((
                    _id,
                    old_account,
                    old_title,
                    old_created_text,
                    old_scraped_at,
                    old_notes,
                    old_tags,
                    old_fav,
                )) => {
                    // Keep old values if CSV provides empty strings.
                    let new_account = if account.trim().is_empty() {
                        old_account.clone()
                    } else {
                        account.clone()
                    };
                    let new_title = if title.trim().is_empty() {
                        old_title.clone()
                    } else {
                        title.clone()
                    };
                    let new_created_text = if created_text.trim().is_empty() {
                        old_created_text.clone()
                    } else {
                        created_text.clone()
                    };
                    let new_scraped_at = if scraped_at.trim().is_empty() {
                        old_scraped_at.clone()
                    } else {
                        scraped_at.clone()
                    };

                    let new_notes = match in_notes.clone() {
                        Some(v) if !v.trim().is_empty() => merge_notes(&old_notes, &v),
                        _ => old_notes.clone(),
                    };
                    let new_tags = match in_tags.clone() {
                        Some(v) if !v.trim().is_empty() => merge_tags(&old_tags, &v),
                        _ => old_tags.clone(),
                    };
                    let new_fav_bool = (old_fav != 0) || in_fav.unwrap_or(false);
                    let new_fav = if new_fav_bool { 1 } else { 0 };

                    if old_account == new_account
                        && old_title == new_title
                        && old_created_text == new_created_text
                        && old_scraped_at == new_scraped_at
                        && old_notes == new_notes
                        && old_tags == new_tags
                        && old_fav == new_fav
                    {
                        skipped += 1;
                    } else {
                        upd.execute(params![
                            new_account,
                            new_title,
                            new_created_text,
                            new_scraped_at,
                            new_notes,
                            new_tags,
                            new_fav,
                            url
                        ])
                        .map_err(|e| format!("update failed: {e}"))?;
                        updated += 1;
                    }
                }
            }
        }

        // Drop cached statements before committing the transaction; otherwise `tx` is still borrowed.
        drop(sel);
        drop(ins);
        drop(upd);
        tx.commit().map_err(|e| format!("commit failed: {e}"))?;
        Ok((imported, updated, skipped))
    }

    pub fn search_fts(
        &self,
        query: &str,
        limit: usize,
        favorite_only: bool,
    ) -> Result<Vec<HitRow>, String> {
        let Some(fts_q) = make_fts_query(query) else {
            return self.search_like(query, limit, favorite_only);
        };
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT l.id, l.account, l.title, l.url, l.created_text, l.scraped_at, l.notes, l.tags, l.favorite,
       l.body_status, l.body_fetched_at, l.body_error,
       l.digest_status, l.digest_fetched_at, l.digest_error, l.digest_text, l.digest_one_liner, l.digest_keywords,
       bm25(links_fts) AS rank
FROM links_fts
JOIN links l ON l.id = links_fts.rowid
WHERE links_fts MATCH ?1
  AND (?2 = 0 OR l.favorite = 1)
ORDER BY rank
LIMIT ?3
        "#,
            )
            .map_err(|e| format!("prepare search failed: {e}"))?;

        let mut rows = stmt
            .query(params![
                fts_q,
                if favorite_only { 1 } else { 0 },
                limit as i64
            ])
            .map_err(|e| format!("query search failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: r.get(18).ok(),
            });
        }

        // FTS5 is fast, but it can return 0 for some "口语句子/短词/中文子串" queries.
        // When that happens, fallback to LIKE tokens (OR across tokens), then raw LIKE.
        if out.is_empty() && !query.trim().is_empty() {
            let mut toks: Vec<String> = Vec::new();
            for raw in query.split_whitespace() {
                let cleaned = raw
                    .replace('"', " ")
                    .replace('\'', " ")
                    .replace(':', " ")
                    .replace('；', " ")
                    .replace(';', " ")
                    .replace('，', " ")
                    .replace(',', " ")
                    .replace('(', " ")
                    .replace(')', " ")
                    .replace('[', " ")
                    .replace(']', " ")
                    .replace('{', " ")
                    .replace('}', " ")
                    .trim()
                    .to_string();
                if !cleaned.is_empty() {
                    toks.push(cleaned);
                }
            }
            if toks.is_empty() {
                toks.push(query.trim().to_string());
            }
            let mut like_rows = self.search_like_tokens(&toks, limit, favorite_only)?;
            if like_rows.is_empty() {
                like_rows = self.search_like(query, limit, favorite_only)?;
            }
            return Ok(like_rows);
        }

        Ok(out)
    }

    /// List ASCII-only terms from FTS vocab (title/notes/tags).
    ///
    /// Intended for local spell correction (SymSpell). We keep it bounded to avoid huge memory.
    pub fn list_fts_vocab_ascii_terms(&self, limit: usize) -> Result<Vec<(String, i64)>, String> {
        let limit = limit.clamp(1, 200_000);
        // Ensure vocab table exists even for older DBs (best-effort).
        let _ = self.conn.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS links_fts_vocab USING fts5vocab(links_fts, 'row');",
        );

        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT term, doc
FROM links_fts_vocab
WHERE length(term) >= 3
  AND length(term) <= 32
  AND term NOT GLOB '*[^0-9a-z]*'
  AND term GLOB '*[a-z]*'
ORDER BY doc DESC
LIMIT ?1
        "#,
            )
            .map_err(|e| format!("prepare vocab failed: {e}"))?;

        let mut rows = stmt
            .query(params![limit as i64])
            .map_err(|e| format!("query vocab failed: {e}"))?;

        let mut out: Vec<(String, i64)> = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            let term: String = r.get(0).unwrap_or_default();
            let doc: i64 = r.get(1).unwrap_or(1);
            let t = term.trim().to_string();
            if t.is_empty() {
                continue;
            }
            out.push((t, doc.max(1)));
        }
        Ok(out)
    }

    fn search_like(
        &self,
        query: &str,
        limit: usize,
        favorite_only: bool,
    ) -> Result<Vec<HitRow>, String> {
        let like = format!("%{}%", query.trim());
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE (
  title LIKE ?1
  OR notes LIKE ?1
  OR tags LIKE ?1
  OR digest_text LIKE ?1
  OR digest_one_liner LIKE ?1
  OR digest_keywords LIKE ?1
)
  AND (?2 = 0 OR favorite = 1)
ORDER BY id DESC
LIMIT ?3
        "#,
            )
            .map_err(|e| format!("prepare like search failed: {e}"))?;

        let mut rows = stmt
            .query(params![
                like,
                if favorite_only { 1 } else { 0 },
                limit as i64
            ])
            .map_err(|e| format!("query like search failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            });
        }
        Ok(out)
    }

    /// Fuzzy fallback search (LIKE), useful when FTS returns 0 hits but user expects substring matches.
    pub fn search_like_fallback(
        &self,
        query: &str,
        limit: usize,
        favorite_only: bool,
    ) -> Result<Vec<HitRow>, String> {
        self.search_like(query, limit, favorite_only)
    }

    /// LIKE fuzzy search by token list (OR across tokens).
    ///
    /// This is especially useful for Chinese, where FTS tokenization may treat long phrases as one token
    /// (e.g. "会议注册指南") and prefix matching cannot hit middle substrings like "注册".
    pub fn search_like_tokens(
        &self,
        tokens: &[String],
        limit: usize,
        favorite_only: bool,
    ) -> Result<Vec<HitRow>, String> {
        // Deduplicate + keep a small cap to avoid building huge SQL strings.
        let mut uniq: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::<String>::new();
        for t in tokens.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let key = t.to_lowercase();
            if seen.insert(key) {
                uniq.push(t.to_string());
            }
            if uniq.len() >= 8 {
                break;
            }
        }
        if uniq.is_empty() {
            return Ok(Vec::new());
        }

        // Build query:
        // - WHERE: (cond(tok1) OR cond(tok2) OR ...)
        // - ORDER: score DESC (matched token count), then id DESC
        //
        // Use numbered parameters (?1,?2,...) so the same token placeholder can be reused in both
        // WHERE conditions and score expression.
        let mut sql = String::new();
        sql.push_str(
            r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE (
"#,
        );
        for i in 0..uniq.len() {
            let idx = i + 1;
            if i > 0 {
                sql.push_str("  OR ");
            }
            sql.push_str(&format!(
                "(title LIKE ?{idx} OR notes LIKE ?{idx} OR tags LIKE ?{idx} OR digest_text LIKE ?{idx} OR digest_one_liner LIKE ?{idx} OR digest_keywords LIKE ?{idx})\n"
            ));
        }
        let fav_idx = uniq.len() + 1;
        let lim_idx = uniq.len() + 2;

        // Score: how many tokens matched (0..n).
        sql.push_str(")\n  AND (?"); // close WHERE (
        sql.push_str(&format!("{fav_idx} = 0 OR favorite = 1)\n"));
        sql.push_str("ORDER BY (\n");
        for i in 0..uniq.len() {
            let idx = i + 1;
            if i > 0 {
                sql.push_str(" +\n");
            }
            sql.push_str(&format!(
                "(title LIKE ?{idx} OR notes LIKE ?{idx} OR tags LIKE ?{idx} OR digest_text LIKE ?{idx} OR digest_one_liner LIKE ?{idx} OR digest_keywords LIKE ?{idx})"
            ));
        }
        sql.push_str(&format!("\n) DESC, id DESC\nLIMIT ?{lim_idx}\n"));

        let mut params: Vec<Value> = Vec::new();
        for t in &uniq {
            params.push(Value::from(format!("%{}%", t)));
        }
        params.push(Value::from(if favorite_only { 1i64 } else { 0i64 }));
        params.push(Value::from(limit as i64));

        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| format!("prepare like_tokens search failed: {e}"))?;

        let mut rows = stmt
            .query(rusqlite::params_from_iter(params))
            .map_err(|e| format!("query like_tokens search failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            });
        }
        Ok(out)
    }

    pub fn list_recent(&self, limit: usize, favorite_only: bool) -> Result<Vec<HitRow>, String> {
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE (?1 = 0 OR favorite = 1)
ORDER BY id DESC
LIMIT ?2
        "#,
            )
            .map_err(|e| format!("prepare list_recent failed: {e}"))?;

        let mut rows = stmt
            .query(params![if favorite_only { 1 } else { 0 }, limit as i64])
            .map_err(|e| format!("query list_recent failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            });
        }
        Ok(out)
    }

    /// Fetch rows by ids (keeps input order; missing ids are skipped).
    ///
    /// Used by optional keyword engines (e.g. Tantivy) to map doc ids back to full rows for UI.
    pub fn get_hit_rows_by_ids(
        &self,
        ids: &[i64],
        favorite_only: bool,
    ) -> Result<Vec<HitRow>, String> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        // Bound to keep query size under control.
        let ids: Vec<i64> = ids.iter().copied().take(400).collect();

        let mut sql = String::new();
        sql.push_str(
            r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE id IN (
"#,
        );
        for (i, _id) in ids.iter().enumerate() {
            if i > 0 {
                sql.push_str(", ");
            }
            sql.push_str(&format!("?{}", i + 1));
        }
        let fav_idx = ids.len() + 1;
        sql.push_str(&format!(
            ")\n  AND (?{fav_idx} = 0 OR favorite = 1)\n"
        ));
        sql.push_str("ORDER BY id DESC\n");

        let mut params: Vec<Value> = Vec::new();
        for id in &ids {
            params.push(Value::from(*id));
        }
        params.push(Value::from(if favorite_only { 1i64 } else { 0i64 }));

        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| format!("prepare get_by_ids failed: {e}"))?;

        let mut rows = stmt
            .query(rusqlite::params_from_iter(params))
            .map_err(|e| format!("query get_by_ids failed: {e}"))?;

        let mut map: std::collections::HashMap<i64, HitRow> = std::collections::HashMap::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            let row = HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            };
            map.insert(row.id, row);
        }

        let mut out: Vec<HitRow> = Vec::new();
        for id in ids {
            if let Some(r) = map.remove(&id) {
                out.push(r);
            }
        }
        Ok(out)
    }

    pub fn list_all(&self) -> Result<Vec<HitRow>, String> {
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
ORDER BY id ASC
        "#,
            )
            .map_err(|e| format!("prepare list_all failed: {e}"))?;

        let mut rows = stmt
            .query(params![])
            .map_err(|e| format!("query list_all failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            });
        }
        Ok(out)
    }

    pub fn get_by_urls(&self, urls: &[String]) -> Result<Vec<HitRow>, String> {
        if urls.is_empty() {
            return Ok(Vec::new());
        }

        // Keep it simple: build an `IN (?, ?, ...)` list. Our callers cap results to <= 200.
        let placeholders = (0..urls.len()).map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!(
            r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error,
       digest_status, digest_fetched_at, digest_error, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE url IN ({placeholders})
            "#
        );

        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|e| format!("prepare get_by_urls failed: {e}"))?;

        let mut rows = stmt
            .query(rusqlite::params_from_iter(urls.iter()))
            .map_err(|e| format!("query get_by_urls failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            out.push(HitRow {
                id: r.get(0).unwrap_or_default(),
                account: r.get(1).unwrap_or_default(),
                title: r.get(2).unwrap_or_default(),
                url: r.get(3).unwrap_or_default(),
                created_text: r.get(4).unwrap_or_default(),
                scraped_at: r.get(5).unwrap_or_default(),
                notes: r.get(6).unwrap_or_default(),
                tags: r.get(7).unwrap_or_default(),
                favorite: r.get::<_, i64>(8).unwrap_or(0) != 0,
                body_status: r.get(9).unwrap_or_default(),
                body_fetched_at: r.get(10).unwrap_or_default(),
                body_error: r.get(11).unwrap_or_default(),
                digest_status: r.get(12).unwrap_or_default(),
                digest_fetched_at: r.get(13).unwrap_or_default(),
                digest_error: r.get(14).unwrap_or_default(),
                digest_text: r.get(15).unwrap_or_default(),
                digest_one_liner: r.get(16).unwrap_or_default(),
                digest_keywords: r.get(17).unwrap_or_default(),
                rank: None,
            });
        }
        Ok(out)
    }

    pub fn list_accounts(&self, limit: usize) -> Result<Vec<(String, u64)>, String> {
        let limit = limit.clamp(1, 10_000);
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT account, COUNT(*) AS n
FROM links
WHERE TRIM(account) <> ''
GROUP BY account
ORDER BY n DESC
LIMIT ?1
        "#,
            )
            .map_err(|e| format!("prepare list_accounts failed: {e}"))?;

        let mut rows = stmt
            .query(params![limit as i64])
            .map_err(|e| format!("query list_accounts failed: {e}"))?;

        let mut out: Vec<(String, u64)> = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            let account: String = r.get(0).unwrap_or_default();
            let n: i64 = r.get(1).unwrap_or(0);
            if account.trim().is_empty() {
                continue;
            }
            out.push((account, n.max(0) as u64));
        }
        Ok(out)
    }

    pub fn get_export_row_by_id(&self, id: i64) -> Result<Option<ExportRow>, String> {
        self.conn
            .query_row(
                r#"
SELECT id, account, title, url, created_text, scraped_at, notes, tags, favorite,
       body_status, body_fetched_at, body_error, body_text, body_json, body_source,
       digest_status, digest_fetched_at, digest_error, digest_source, digest_text, digest_one_liner, digest_keywords
FROM links
WHERE id=?1
                "#,
                params![id],
                |r| {
                    Ok(ExportRow {
                        id: r.get(0)?,
                        account: r.get(1)?,
                        title: r.get(2)?,
                        url: r.get(3)?,
                        created_text: r.get(4)?,
                        scraped_at: r.get(5)?,
                        notes: r.get(6)?,
                        tags: r.get(7)?,
                        favorite: r.get::<_, i64>(8)? != 0,
                        body_status: r.get(9)?,
                        body_fetched_at: r.get(10)?,
                        body_error: r.get(11)?,
                        body_text: r.get(12)?,
                        body_json: r.get(13)?,
                        body_source: r.get(14)?,
                        digest_status: r.get(15)?,
                        digest_fetched_at: r.get(16)?,
                        digest_error: r.get(17)?,
                        digest_source: r.get(18)?,
                        digest_text: r.get(19)?,
                        digest_one_liner: r.get(20)?,
                        digest_keywords: r.get(21)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("select export row failed: {e}"))
    }

    pub fn get_body_row_by_id(&self, id: i64) -> Result<Option<BodyRow>, String> {
        self.conn
            .query_row(
                r#"
SELECT url, title,
       body_status, body_fetched_at, body_error, body_text, body_json,
       digest_text, digest_one_liner, digest_keywords
FROM links
WHERE id=?1
                "#,
                params![id],
                |r| {
                    Ok(BodyRow {
                        url: r.get(0)?,
                        title: r.get(1)?,
                        body_status: r.get(2)?,
                        body_fetched_at: r.get(3)?,
                        body_error: r.get(4)?,
                        body_text: r.get(5)?,
                        body_json: r.get(6)?,
                        digest_text: r.get(7)?,
                        digest_one_liner: r.get(8)?,
                        digest_keywords: r.get(9)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format!("select body row failed: {e}"))
    }

    pub fn update_link(
        &mut self,
        id: i64,
        notes: Option<&str>,
        tags: Option<&str>,
        favorite: Option<bool>,
    ) -> Result<(), String> {
        let cur: Option<(String, String, i64)> = self
            .conn
            .query_row(
                "SELECT notes, tags, favorite FROM links WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| format!("select link failed: {e}"))?;

        let Some((old_notes, old_tags, old_fav)) = cur else {
            return Err("记录不存在".to_string());
        };

        let new_notes = notes.unwrap_or(&old_notes).to_string();
        let new_tags = tags.unwrap_or(&old_tags).to_string();
        let new_fav = favorite.unwrap_or(old_fav != 0);

        self.conn
            .execute(
                "UPDATE links SET notes=?1, tags=?2, favorite=?3 WHERE id=?4",
                params![new_notes, new_tags, if new_fav { 1 } else { 0 }, id],
            )
            .map_err(|e| format!("update failed: {e}"))?;
        Ok(())
    }

    pub fn mark_body_running(&mut self, id: i64) -> Result<i64, String> {
        let cur: Option<i64> = self
            .conn
            .query_row(
                "SELECT body_attempts FROM links WHERE id=?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("select body_attempts failed: {e}"))?;
        let Some(old) = cur else {
            return Err("记录不存在".to_string());
        };

        let next = old.saturating_add(1);
        self.conn
            .execute(
                "UPDATE links SET body_status='running', body_attempts=?1, body_error='' WHERE id=?2",
                params![next, id],
            )
            .map_err(|e| format!("mark running failed: {e}"))?;
        Ok(next)
    }

    pub fn set_body_success(
        &mut self,
        id: i64,
        fetched_at: &str,
        source: &str,
        body_text: &str,
        body_json: &str,
        body_html: &str,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE links SET body_status='ok', body_error='', body_fetched_at=?1, body_source=?2, body_text=?3, body_json=?4, body_html=?5 WHERE id=?6",
                params![fetched_at, source, body_text, body_json, body_html, id],
            )
            .map_err(|e| format!("set body success failed: {e}"))?;
        Ok(())
    }

    pub fn set_body_error(&mut self, id: i64, err: &str) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE links SET body_status='error', body_error=?1 WHERE id=?2",
                params![err, id],
            )
            .map_err(|e| format!("set body error failed: {e}"))?;
        Ok(())
    }

    pub fn get_link_basic_by_id(
        &self,
        id: i64,
    ) -> Result<Option<(String, String, String, String, String)>, String> {
        // (url, title, account, body_fetched_at, body_status)
        self.conn
            .query_row(
                "SELECT url, title, account, body_fetched_at, body_status FROM links WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(|e| format!("select link by id failed: {e}"))
    }

    pub fn list_missing_bodies(&self, limit: usize) -> Result<Vec<(i64, String, String)>, String> {
        let limit = limit.clamp(1, 50_000);
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT id, url, title
FROM links
WHERE TRIM(body_fetched_at) = ''
  AND (url LIKE '%gemini.google.com/share/%' OR url LIKE '%share.gemini.google/%')
ORDER BY id ASC
LIMIT ?1
        "#,
            )
            .map_err(|e| format!("prepare list_missing_bodies failed: {e}"))?;

        let mut rows = stmt
            .query(params![limit as i64])
            .map_err(|e| format!("query list_missing_bodies failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            let id: i64 = r.get(0).unwrap_or_default();
            let url: String = r.get(1).unwrap_or_default();
            let title: String = r.get(2).unwrap_or_default();
            out.push((id, url, title));
        }
        Ok(out)
    }

    pub fn mark_digest_running(&mut self, id: i64) -> Result<i64, String> {
        let cur: Option<i64> = self
            .conn
            .query_row(
                "SELECT digest_attempts FROM links WHERE id=?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("select digest_attempts failed: {e}"))?;
        let Some(old) = cur else {
            return Err("记录不存在".to_string());
        };

        let next = old.saturating_add(1);
        self.conn
            .execute(
                "UPDATE links SET digest_status='running', digest_attempts=?1, digest_error='' WHERE id=?2",
                params![next, id],
            )
            .map_err(|e| format!("mark digest running failed: {e}"))?;
        Ok(next)
    }

    pub fn set_digest_success(
        &mut self,
        id: i64,
        fetched_at: &str,
        source: &str,
        digest_text: &str,
        one_liner: &str,
        keywords: &str,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE links SET digest_status='ok', digest_error='', digest_fetched_at=?1, digest_source=?2, digest_text=?3, digest_one_liner=?4, digest_keywords=?5 WHERE id=?6",
                params![fetched_at, source, digest_text, one_liner, keywords, id],
            )
            .map_err(|e| format!("set digest success failed: {e}"))?;
        Ok(())
    }

    pub fn set_digest_error(&mut self, id: i64, err: &str) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE links SET digest_status='error', digest_error=?1 WHERE id=?2",
                params![err, id],
            )
            .map_err(|e| format!("set digest error failed: {e}"))?;
        Ok(())
    }

    /// Record a transient error but keep status as 'running' so the worker can retry later.
    pub fn set_digest_running_error(&mut self, id: i64, err: &str) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE links SET digest_status='running', digest_error=?1 WHERE id=?2",
                params![err, id],
            )
            .map_err(|e| format!("set digest running error failed: {e}"))?;
        Ok(())
    }

    pub fn get_digest_input_by_id(
        &self,
        id: i64,
    ) -> Result<Option<(String, String, String, String, String, String, String)>, String> {
        // (url, title, body_text, body_json, digest_fetched_at, digest_status, digest_text)
        self.conn
            .query_row(
                "SELECT url, title, body_text, body_json, digest_fetched_at, digest_status, digest_text FROM links WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .optional()
            .map_err(|e| format!("select digest input failed: {e}"))
    }

    pub fn get_digest_flags_by_id(
        &self,
        id: i64,
    ) -> Result<Option<(String, String, String, String)>, String> {
        // (body_fetched_at, body_status, digest_fetched_at, digest_status)
        self.conn
            .query_row(
                "SELECT body_fetched_at, body_status, digest_fetched_at, digest_status FROM links WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| format!("select digest flags failed: {e}"))
    }

    pub fn list_missing_digests(&self, limit: usize) -> Result<Vec<(i64, String, String)>, String> {
        let limit = limit.clamp(1, 50_000);
        let mut stmt = self
            .conn
            .prepare(
                r#"
SELECT id, url, title
FROM links
WHERE TRIM(digest_fetched_at) = ''
  AND TRIM(body_fetched_at) <> ''
  AND body_status = 'ok'
  AND (url LIKE '%gemini.google.com/share/%' OR url LIKE '%share.gemini.google/%')
ORDER BY id ASC
LIMIT ?1
        "#,
            )
            .map_err(|e| format!("prepare list_missing_digests failed: {e}"))?;

        let mut rows = stmt
            .query(params![limit as i64])
            .map_err(|e| format!("query list_missing_digests failed: {e}"))?;

        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| format!("read row failed: {e}"))? {
            let id: i64 = r.get(0).unwrap_or_default();
            let url: String = r.get(1).unwrap_or_default();
            let title: String = r.get(2).unwrap_or_default();
            out.push((id, url, title));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_regression_cases_from_md(md: &str) -> Vec<(String, String)> {
        let mut in_block = false;
        let mut out: Vec<(String, String)> = Vec::new();

        for raw in md.lines() {
            let line = raw.trim();
            if line == "<!-- BEGIN_SEARCH_REGRESSION_CASES -->" {
                in_block = true;
                continue;
            }
            if line == "<!-- END_SEARCH_REGRESSION_CASES -->" {
                break;
            }
            if !in_block {
                continue;
            }
            // Markdown table rows only.
            if !line.starts_with('|') {
                continue;
            }
            // Skip header/separator rows.
            let lower = line.to_lowercase();
            if lower.contains("query") && lower.contains("expect") {
                continue;
            }
            if line.contains("|---") {
                continue;
            }

            let cols: Vec<&str> = line
                .trim_matches('|')
                .split('|')
                .map(|s| s.trim())
                .collect();
            if cols.len() < 2 {
                continue;
            }
            let q = cols[0].trim().to_string();
            let expect = cols[1].trim().to_string();
            if q.is_empty() || expect.is_empty() {
                continue;
            }
            out.push((q, expect));
        }

        out
    }

    fn load_regression_cases() -> Vec<(String, String)> {
        let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(
            "../../../docs/work/堆栈/待办列表/0205-3-搜索增强/回归基准集.md",
        );
        let md = std::fs::read_to_string(&p)
            .unwrap_or_else(|e| panic!("read regression md failed: {}: {}", p.display(), e));
        let cases = parse_regression_cases_from_md(&md);
        assert!(
            !cases.is_empty(),
            "regression cases should not be empty: {}",
            p.display()
        );
        cases
    }

    fn make_temp_db_path() -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("gemini-links-test-{}.sqlite3", uuid::Uuid::new_v4()));
        p
    }

    fn new_test_db() -> (Db, std::path::PathBuf) {
        let p = make_temp_db_path();
        let db = Db::open(&p).expect("open temp db");
        db.ensure_schema().expect("ensure schema");
        (db, p)
    }

    fn insert_link(db: &Db, title: &str, url: &str) {
        db.conn
            .execute(
                "INSERT INTO links (account, title, url, created_text, scraped_at) VALUES (?1,?2,?3,'','')",
                params!["acc", title, url],
            )
            .expect("insert link");
    }

    #[test]
    fn search_fts_single_char_cjk_should_work() {
        let (db, p) = new_test_db();
        insert_link(
            &db,
            "0130-美赛Q2品鉴",
            "https://gemini.google.com/share/aaa",
        );

        let rows = db.search_fts("美", 20, false).expect("search");
        assert!(!rows.is_empty(), "expected at least one hit for single CJK char");

        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn search_fts_spoken_query_should_fallback_to_like_tokens() {
        let (db, p) = new_test_db();
        insert_link(
            &db,
            "0125-WSDM 2026 会议注册指南",
            "https://gemini.google.com/share/bbb",
        );

        // This query contains a spoken prefix that shouldn't become a hard FTS AND condition.
        // Our search_fts now falls back to LIKE tokens when FTS returns 0.
        let rows = db
            .search_fts("帮我找一下 WSDM 2026 注册", 20, false)
            .expect("search");
        assert!(
            rows.iter().any(|r| r.title.contains("WSDM 2026")),
            "expected fallback to find the WSDM registration guide"
        );

        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn search_regression_cases_from_markdown_should_hold() {
        let cases = load_regression_cases();
        let (db, p) = new_test_db();

        // Fixture dataset used by regression cases (keep this list small & stable).
        insert_link(
            &db,
            "0130-美赛Q2品鉴",
            "https://gemini.google.com/share/aaa",
        );
        insert_link(
            &db,
            "0125-WSDM 2026 会议注册指南",
            "https://gemini.google.com/share/bbb",
        );
        insert_link(
            &db,
            "Mac 存储空间分析与清理",
            "https://gemini.google.com/share/ccc",
        );
        insert_link(
            &db,
            "配置非官方 Codex API",
            "https://gemini.google.com/share/ddd",
        );

        for (q, expect) in cases {
            let rows = db.search_fts(&q, 20, false).unwrap_or_default();
            assert!(
                rows.iter().any(|r| r.title.contains(&expect)),
                "query {:?} expected a hit with title containing {:?}, got titles={:?}",
                q,
                expect,
                rows.iter().map(|r| r.title.clone()).collect::<Vec<_>>()
            );
        }

        let _ = std::fs::remove_file(p);
    }
}
