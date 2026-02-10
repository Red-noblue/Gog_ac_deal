// Tantivy Spike（实验工具）
//
// 用途：
// - 验证 Tantivy + 中文分词（jieba）在本项目语料上是否优于 SQLite FTS5。
// - 输出：Top N 命中 + snippet（高亮片段），用于人工评估“召回/排序/可解释性”。
//
// 说明：
// - 默认不编译该工具：需要 `--features tantivy` 才会启用真正实现。
// - 这是“实验台”，不影响桌面端默认构建与体积。

#[cfg(not(feature = "tantivy"))]
fn main() {
    eprintln!("该工具需要启用 Cargo feature：tantivy");
    eprintln!("示例：cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml --bin tantivy_spike --features tantivy -- <db.sqlite3> <query> [limit]");
}

#[cfg(feature = "tantivy")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use rusqlite::Connection;
    use std::path::PathBuf;

    use tantivy::collector::TopDocs;
    use tantivy::query::QueryParser;
    use tantivy::schema::{
        IndexRecordOption, Schema, TantivyDocument, TextFieldIndexing, TextOptions, Value, STORED,
        STRING,
    };
    use tantivy::snippet::SnippetGenerator;
    use tantivy::{doc, Index};

    let mut args = std::env::args().skip(1).collect::<Vec<String>>();
    if args.len() < 2 {
        eprintln!("用法：tantivy_spike <db.sqlite3> <query> [limit]");
        return Ok(());
    }
    let db_path = PathBuf::from(args.remove(0));
    let query_str = args.remove(0);
    let limit: usize = args
        .get(0)
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(10)
        .clamp(1, 50);

    let conn = Connection::open(&db_path)?;

    // Build schema: multi-field text search + stored fields for display/snippet.
    let mut schema_builder = Schema::builder();
    let url_f = schema_builder.add_text_field("url", STRING | STORED);

    let indexing = TextFieldIndexing::default()
        .set_tokenizer("jieba")
        .set_index_option(IndexRecordOption::WithFreqsAndPositions);
    let text = TextOptions::default().set_indexing_options(indexing).set_stored();
    let title_f = schema_builder.add_text_field("title", text.clone());
    let notes_f = schema_builder.add_text_field("notes", text.clone());
    let tags_f = schema_builder.add_text_field("tags", text.clone());
    let d1_f = schema_builder.add_text_field("digest_one_liner", text.clone());
    let dk_f = schema_builder.add_text_field("digest_keywords", text.clone());
    let schema = schema_builder.build();

    // In-RAM index for spike.
    let index = Index::create_in_ram(schema.clone());
    index
        .tokenizers()
        .register("jieba", tantivy_jieba::JiebaTokenizer::new());

    let mut writer = index.writer(50_000_000)?; // 50MB

    let mut stmt = conn.prepare(
        r#"
SELECT url, title, notes, tags,
       digest_one_liner, digest_keywords
FROM links
ORDER BY id ASC
        "#,
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
        ))
    })?;

    let mut n = 0usize;
    for row in rows {
        let (url, title, notes, tags, d1, dk) = row?;
        // Skip non-share urls just in case.
        if !url.contains("gemini.google.com/share/") {
            continue;
        }
        writer.add_document(doc!(
            url_f => url,
            title_f => title,
            notes_f => notes,
            tags_f => tags,
            d1_f => d1,
            dk_f => dk,
        ))?;
        n += 1;
    }
    writer.commit()?;

    let reader = index.reader()?;
    let searcher = reader.searcher();

    let mut qp = QueryParser::for_index(&index, vec![title_f, notes_f, tags_f, d1_f, dk_f]);
    qp.set_conjunction_by_default();
    let query = qp.parse_query(&query_str)?;

    let top_docs = searcher.search(&query, &TopDocs::with_limit(limit))?;

    println!("DB: {}", db_path.display());
    println!("Indexed docs: {n}");
    println!("Query: {query_str}");
    println!("Top: {}", top_docs.len());
    println!();

    let snippet_f = title_f;
    let snippet_gen = SnippetGenerator::create(&searcher, &query, snippet_f)?;

    for (i, (score, addr)) in top_docs.into_iter().enumerate() {
        let retrieved: TantivyDocument = searcher.doc(addr)?;
        let url = retrieved
            .get_first(url_f)
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let title = retrieved
            .get_first(title_f)
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let snippet = snippet_gen.snippet_from_doc(&retrieved).to_html();
        println!("[{}] score={:.4}", i + 1, score);
        println!("title: {title}");
        println!("url: {url}");
        if !snippet.trim().is_empty() {
            println!("snippet: {snippet}");
        }
        println!();
    }

    Ok(())
}
