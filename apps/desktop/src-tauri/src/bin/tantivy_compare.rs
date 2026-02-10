// Tantivy tokenizer 对比工具（jieba vs lindera）
//
// 用途：
// - 在真实库（SQLite）上对比中文 tokenizer 的检索效果与延迟。
// - 输出两套 TopN 命中 + snippet，并统计 overlap（重叠率）便于人工评估。
//
// 说明：
// - 该工具仅用于本地调研，不影响桌面端默认构建。
// - 需要启用 features：`tantivy_lindera`（包含 jieba + lindera/cc-cedict）。

#[cfg(not(feature = "tantivy_lindera"))]
fn main() {
    eprintln!("该工具需要启用 Cargo feature：tantivy_lindera");
    eprintln!(
        "示例：cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml --bin tantivy_compare --features tantivy_lindera -- <db.sqlite3> <query> [limit]"
    );
}

#[cfg(feature = "tantivy_lindera")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use lindera::dictionary::load_dictionary;
    use lindera::mode::Mode;
    use lindera::segmenter::Segmenter;
    use lindera_tantivy::tokenizer::LinderaTokenizer;
    use rusqlite::Connection;
    use std::collections::HashSet;
    use std::path::PathBuf;
    use tantivy::collector::TopDocs;
    use tantivy::doc;
    use tantivy::query::QueryParser;
    use tantivy::schema::{
        IndexRecordOption, Schema, TextFieldIndexing, TextOptions, Value, STORED, STRING,
    };
    use tantivy::snippet::SnippetGenerator;
    use tantivy::{Index, TantivyDocument};

    let mut args = std::env::args().skip(1).collect::<Vec<String>>();
    if args.len() < 2 {
        eprintln!("用法：tantivy_compare <db.sqlite3> <query> [limit]");
        return Ok(());
    }
    let db_path = PathBuf::from(args.remove(0));
    let query_str = args.remove(0);
    let limit: usize = args
        .get(0)
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(10)
        .clamp(1, 20);

    let conn = Connection::open(&db_path)?;

    #[derive(Clone)]
    struct IndexPack {
        name: &'static str,
        index: Index,
        schema: tantivy::schema::Schema,
        fields: Fields,
        doc_count: usize,
    }

    #[derive(Clone)]
    struct Fields {
        id: tantivy::schema::Field,
        url: tantivy::schema::Field,
        title: tantivy::schema::Field,
        notes: tantivy::schema::Field,
        tags: tantivy::schema::Field,
        d1: tantivy::schema::Field,
        dk: tantivy::schema::Field,
    }

    fn build_schema(tokenizer_name: &str) -> (Schema, Fields) {
        let mut sb = Schema::builder();
        let id = sb.add_i64_field("id", STORED);
        let url = sb.add_text_field("url", STRING | STORED);

        let indexing = TextFieldIndexing::default()
            .set_tokenizer(tokenizer_name)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions);
        let text = TextOptions::default().set_indexing_options(indexing).set_stored();

        let title = sb.add_text_field("title", text.clone());
        let notes = sb.add_text_field("notes", text.clone());
        let tags = sb.add_text_field("tags", text.clone());
        let d1 = sb.add_text_field("digest_one_liner", text.clone());
        let dk = sb.add_text_field("digest_keywords", text.clone());
        let schema = sb.build();
        (
            schema,
            Fields {
                id,
                url,
                title,
                notes,
                tags,
                d1,
                dk,
            },
        )
    }

    fn build_index_from_db(
        conn: &Connection,
        name: &'static str,
        tokenizer_name: &str,
        register: impl FnOnce(&Index) -> Result<(), Box<dyn std::error::Error>>,
    ) -> Result<IndexPack, Box<dyn std::error::Error>> {
        let (schema, fields) = build_schema(tokenizer_name);
        let index = Index::create_in_ram(schema.clone());
        register(&index)?;

        let mut writer = index.writer(80_000_000)?;

        let mut stmt = conn.prepare(
            r#"
SELECT id, url, title, notes, tags, digest_one_liner, digest_keywords
FROM links
ORDER BY id ASC
        "#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        })?;

        let mut n = 0usize;
        for row in rows {
            let (id, url, title, notes, tags, d1, dk) = row?;
            writer.add_document(doc!(
                fields.id => id,
                fields.url => url,
                fields.title => title,
                fields.notes => notes,
                fields.tags => tags,
                fields.d1 => d1,
                fields.dk => dk,
            ))?;
            n += 1;
        }
        writer.commit()?;

        Ok(IndexPack {
            name,
            index,
            schema,
            fields,
            doc_count: n,
        })
    }

    fn run_query(pack: &IndexPack, query_str: &str, limit: usize) -> Result<Vec<(String, String, String)>, Box<dyn std::error::Error>> {
        let reader = pack.index.reader()?;
        let searcher = reader.searcher();

        let mut qp = QueryParser::for_index(
            &pack.index,
            vec![pack.fields.title, pack.fields.tags, pack.fields.d1, pack.fields.dk, pack.fields.notes],
        );
        qp.set_conjunction_by_default();
        qp.set_field_boost(pack.fields.title, 3.0);
        qp.set_field_boost(pack.fields.tags, 2.0);
        qp.set_field_boost(pack.fields.dk, 2.5);
        qp.set_field_boost(pack.fields.d1, 2.0);
        qp.set_field_boost(pack.fields.notes, 1.0);

        let q = qp.parse_query(query_str)?;
        let top_docs = searcher.search(&q, &TopDocs::with_limit(limit))?;
        let snip = SnippetGenerator::create(&searcher, &q, pack.fields.d1).ok();

        let mut out = Vec::new();
        for (_score, addr) in top_docs {
            let doc: TantivyDocument = searcher.doc(addr)?;
            let title = doc
                .get_first(pack.fields.title)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let url = doc
                .get_first(pack.fields.url)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut snippet = String::new();
            if let Some(g) = &snip {
                snippet = g.snippet_from_doc(&doc).to_html();
            }
            if snippet.len() > 240 {
                snippet.truncate(240);
                snippet.push_str("…");
            }
            out.push((title, url, snippet));
        }
        Ok(out)
    }

    // Build indexes.
    let t0 = std::time::Instant::now();
    let jieba = build_index_from_db(&conn, "jieba", "jieba", |idx| {
        idx.tokenizers()
            .register("jieba", tantivy_jieba::JiebaTokenizer::new());
        Ok(())
    })?;
    let t_jieba_build_ms = t0.elapsed().as_millis() as u64;

    let t1 = std::time::Instant::now();
    let lindera = build_index_from_db(&conn, "lindera(cc-cedict)", "lindera", |idx| {
        let dict = load_dictionary("embedded://cc-cedict")?;
        let seg = Segmenter::new(Mode::Normal, dict, None);
        let tok = LinderaTokenizer::from_segmenter(seg);
        idx.tokenizers().register("lindera", tok);
        Ok(())
    })?;
    let t_lindera_build_ms = t1.elapsed().as_millis() as u64;

    // Query.
    let t2 = std::time::Instant::now();
    let r1 = run_query(&jieba, &query_str, limit)?;
    let t_jieba_q_ms = t2.elapsed().as_millis() as u64;

    let t3 = std::time::Instant::now();
    let r2 = run_query(&lindera, &query_str, limit)?;
    let t_lindera_q_ms = t3.elapsed().as_millis() as u64;

    println!("DB: {}", db_path.display());
    println!("Docs: {}", jieba.doc_count);
    println!("Query: {query_str}");
    println!();

    println!("== jieba == build={}ms query={}ms", t_jieba_build_ms, t_jieba_q_ms);
    for (i, (title, url, snippet)) in r1.iter().enumerate() {
        println!("[{}] {}", i + 1, title);
        println!("     {}", url);
        if !snippet.trim().is_empty() {
            println!("     {}", snippet);
        }
    }
    println!();

    println!(
        "== lindera(cc-cedict) == build={}ms query={}ms",
        t_lindera_build_ms, t_lindera_q_ms
    );
    for (i, (title, url, snippet)) in r2.iter().enumerate() {
        println!("[{}] {}", i + 1, title);
        println!("     {}", url);
        if !snippet.trim().is_empty() {
            println!("     {}", snippet);
        }
    }
    println!();

    // Overlap stats (by url).
    let mut a: HashSet<String> = HashSet::new();
    for (_t, url, _s) in &r1 {
        if !url.trim().is_empty() {
            a.insert(url.trim().to_string());
        }
    }
    let mut b: HashSet<String> = HashSet::new();
    for (_t, url, _s) in &r2 {
        if !url.trim().is_empty() {
            b.insert(url.trim().to_string());
        }
    }
    let inter = a.intersection(&b).count();
    let denom = std::cmp::min(limit, std::cmp::min(a.len(), b.len())).max(1);
    println!(
        "overlap@{}: {} / {} ({}%)",
        limit,
        inter,
        denom,
        ((inter as f64) / (denom as f64) * 100.0).round()
    );

    Ok(())
}
