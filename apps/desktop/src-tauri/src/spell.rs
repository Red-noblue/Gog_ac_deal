// 拼写纠错（SymSpell）
//
// 目标：
// - 针对英文/数字/缩写的轻微拼写错误，做一次“低成本”的本地纠错（例如 WSDN -> WSDM）。
// - 作为 FTS/混合检索的前置 query 改写，减少“全库兜底扫描”的概率，提高速度与命中率。
//
// 设计取舍：
// - 仅对 ASCII token 生效（中文不做纠错，避免误伤）。
// - 词典来源优先复用 SQLite FTS 的 vocab（title/notes/tags），构建一次后缓存到内存。

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use symspell::{AsciiStringStrategy, SymSpell, SymSpellBuilder, Verbosity};

use crate::storage::Db;

#[derive(Clone)]
pub struct SymspellCacheEntry {
    pub db_mtime_ms: u64,
    pub built_at: String,
    pub term_count: usize,
    pub symspell: Arc<SymSpell<AsciiStringStrategy>>,
}

fn file_mtime_ms(p: &Path) -> u64 {
    let Ok(meta) = std::fs::metadata(p) else {
        return 0;
    };
    let Ok(mt) = meta.modified() else {
        return 0;
    };
    let Ok(dur) = mt.duration_since(UNIX_EPOCH) else {
        return 0;
    };
    dur.as_millis() as u64
}

fn now_iso() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Seconds-level ISO-ish is enough for debug; keep it ASCII.
    format!("{now}")
}

/// Get or build a SymSpell dictionary for a given SQLite library file.
///
/// Dictionary entries must be lowercase (SymSpell requirement).
pub fn get_or_build_symspell(
    cache: &mut HashMap<String, SymspellCacheEntry>,
    db_path: &Path,
    db: &Db,
) -> Result<Arc<SymSpell<AsciiStringStrategy>>, String> {
    let key = db_path.to_string_lossy().to_string();
    let mtime = file_mtime_ms(db_path);
    if let Some(e) = cache.get(&key) {
        if e.db_mtime_ms == mtime && e.term_count > 0 {
            return Ok(e.symspell.clone());
        }
    }

    // Build from FTS vocab (ASCII-only terms). Keep it bounded to avoid memory blow-up.
    let terms = db.list_fts_vocab_ascii_terms(80_000)?;

    let mut sym: SymSpell<AsciiStringStrategy> = SymSpellBuilder::default()
        .max_dictionary_edit_distance(2)
        .prefix_length(7)
        .count_threshold(1)
        .build()
        .map_err(|e| format!("构建 SymSpell 失败：{e:?}"))?;

    for (t, doc) in &terms {
        let term = t.trim().to_lowercase();
        if term.is_empty() {
            continue;
        }
        // load_dictionary_line expects "<term> <count>".
        let line = format!("{term} {}", (*doc).max(1));
        let _ = sym.load_dictionary_line(&line, 0, 1, " ");
    }

    let sym = Arc::new(sym);
    cache.insert(
        key,
        SymspellCacheEntry {
            db_mtime_ms: mtime,
            built_at: now_iso(),
            term_count: terms.len(),
            symspell: sym.clone(),
        },
    );
    Ok(sym)
}

fn is_ascii_word_token(t: &str) -> bool {
    let s = t.trim();
    if s.len() < 3 {
        return false;
    }
    if s.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Correct ASCII tokens in a query using SymSpell.
///
/// Returns None when no change is made.
pub fn correct_query_ascii_tokens(
    sym: &SymSpell<AsciiStringStrategy>,
    query: &str,
) -> Option<String> {
    let q = query.trim();
    if q.is_empty() {
        return None;
    }

    let mut changed = false;
    let mut out: Vec<String> = Vec::new();
    for raw in q.split_whitespace() {
        let t = raw
            .trim_matches('"')
            .trim_matches('\'')
            .trim_end_matches('*')
            .trim()
            .to_string();
        if t.is_empty() {
            continue;
        }
        if !is_ascii_word_token(&t) {
            out.push(raw.to_string());
            continue;
        }
        let low = t.to_lowercase();
        let sug = sym.lookup(&low, Verbosity::Top, 2).into_iter().next();
        if let Some(s) = sug {
            if s.distance > 0 && !s.term.trim().is_empty() && s.term != low {
                out.push(s.term);
                changed = true;
                continue;
            }
        }
        out.push(raw.to_string());
    }

    if changed {
        Some(out.join(" "))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage;

    fn make_temp_db_path() -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "gemini-links-spell-test-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        p
    }

    fn new_test_db() -> (storage::Db, std::path::PathBuf) {
        let p = make_temp_db_path();
        let db = storage::Db::open(&p).expect("open temp db");
        db.ensure_schema().expect("ensure schema");
        (db, p)
    }

    #[test]
    fn symspell_can_correct_simple_typo_from_library_vocab() {
        let (mut db, p) = new_test_db();
        let content = serde_json::json!({
            "kind": "gemini-public-links",
            "version": 2,
            "account": "acc",
            "scraped_at": "2026-02-05T00:00:00Z",
            "items": [
                {
                    "account": "acc",
                    "title": "WSDM 2026 registration guide",
                    "url": "https://gemini.google.com/share/aaa",
                    "created_text": "",
                    "scraped_at": "2026-02-05T00:00:00Z",
                    "raw_text": "",
                    "notes": "",
                    "tags": "",
                    "favorite": false
                }
            ]
        })
        .to_string();
        let _ = db.import_export_json(&content).expect("import");

        // Build symspell from vocab and correct.
        let terms = db.list_fts_vocab_ascii_terms(1000).expect("vocab");
        assert!(terms.iter().any(|(t, _)| t == "wsdm"));

        let mut cache: HashMap<String, SymspellCacheEntry> = HashMap::new();
        let sym = get_or_build_symspell(&mut cache, &p, &db).expect("symspell");
        let corrected =
            correct_query_ascii_tokens(&sym, "WSDN 2026 regstration").expect("corrected");
        assert!(corrected.to_lowercase().contains("wsdm"));
        assert!(corrected.to_lowercase().contains("registration"));

        let _ = std::fs::remove_file(p);
    }
}
