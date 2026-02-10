// fastembed Spike（本地 embedding 实验工具）
//
// 用途：
// - 验证在本机不依赖远程 API 的情况下，是否能生成可用的 embedding 向量。
// - 为后续“离线语义检索（fastembed + Qdrant/本地索引）”做可行性验证。
//
// 说明：
// - 默认不编译：需要 `--features fastembed` 才会启用真正实现。
// - 首次运行会下载 ONNX Runtime 及模型文件（取决于 fastembed/ort 的缓存策略）。

#[cfg(not(feature = "fastembed"))]
fn main() {
    eprintln!("该工具需要启用 Cargo feature：fastembed");
    eprintln!(
        "示例：cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml --bin fastembed_spike --features fastembed -- --model BGESmallZHV15 \"query: WSDM 2026 注册\" \"passage: 0125-WSDM 2026 会议注册指南\""
    );
}

#[cfg(feature = "fastembed")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};

    let args = std::env::args().skip(1).collect::<Vec<String>>();
    if args.is_empty() {
        eprintln!("用法：fastembed_spike [--model <EmbeddingModel>] [--progress] <text1> [text2] ...");
        eprintln!("示例：fastembed_spike --model BGESmallZHV15 \"query: 美赛\" \"passage: 0130-美赛Q2品鉴\"");
        return Ok(());
    }

    let mut model_id = EmbeddingModel::BGESmallZHV15;
    let mut progress = false;
    let mut texts: Vec<String> = Vec::new();

    let mut i = 0usize;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--model" && i + 1 < args.len() {
            let raw = args[i + 1].trim();
            if let Some(m) = parse_embedding_model(raw) {
                model_id = m;
            } else {
                eprintln!("无法解析 EmbeddingModel：{raw}");
                eprintln!("提示：可用值示例：bge-small-zh-v1.5 / bge-m3 / multilingual-e5-small / 或直接填 fastembed 的 model_code（含 / 的那个）。");
                return Ok(());
            }
            i += 2;
            continue;
        }
        if a == "--progress" {
            progress = true;
            i += 1;
            continue;
        }
        texts.push(args[i].clone());
        i += 1;
    }

    if texts.is_empty() {
        texts.push("query: WSDM 2026 注册".to_string());
        texts.push("passage: 0125-WSDM 2026 会议注册指南".to_string());
    }

    let mut model = TextEmbedding::try_new(
        InitOptions::new(model_id.clone()).with_show_download_progress(progress),
    )?;

    let t0 = std::time::Instant::now();
    let embeddings = model.embed(texts.clone(), None)?;
    let elapsed_ms = t0.elapsed().as_millis() as u64;

    println!("model: {model_id}");
    println!("texts: {}", texts.len());
    println!("dim: {}", embeddings.get(0).map(|v| v.len()).unwrap_or(0));
    println!("elapsed: {elapsed_ms}ms");

    if embeddings.len() >= 2 {
        let sim = cosine_similarity(&embeddings[0], &embeddings[1]);
        println!("cosine(text1, text2): {:.4}", sim);
    }

    Ok(())
}

#[cfg(feature = "fastembed")]
fn parse_embedding_model(raw: &str) -> Option<fastembed::EmbeddingModel> {
    use fastembed::EmbeddingModel;
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // fastembed 的 FromStr 默认按 model_code 解析（例如 "Qdrant/all-MiniLM-L6-v2-onnx"）。
    if let Ok(m) = s.parse::<EmbeddingModel>() {
        return Some(m);
    }
    let t = s.to_lowercase().replace(' ', "").replace('_', "").replace('-', "");
    match t.as_str() {
        // Chinese
        "bgesmallzhv15" | "bgesmallzh15" | "bgesmallzhv1.5" | "bgesmallzhv15q" | "bgesmallzh" | "zh" => {
            Some(EmbeddingModel::BGESmallZHV15)
        }
        "bgelargezhv15" | "bgelargezh" => Some(EmbeddingModel::BGELargeZHV15),
        "bgem3" | "bgem" | "m3" => Some(EmbeddingModel::BGEM3),

        // Multilingual E5
        "multilinguale5small" => Some(EmbeddingModel::MultilingualE5Small),
        "multilinguale5base" => Some(EmbeddingModel::MultilingualE5Base),
        "multilinguale5large" => Some(EmbeddingModel::MultilingualE5Large),

        // MiniLM
        "allminilml6v2" => Some(EmbeddingModel::AllMiniLML6V2),
        "allminilml12v2" => Some(EmbeddingModel::AllMiniLML12V2),

        _ => None,
    }
}

#[cfg(feature = "fastembed")]
fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    let n = std::cmp::min(a.len(), b.len());
    if n == 0 {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for i in 0..n {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if na <= 0.0 || nb <= 0.0 {
        return 0.0;
    }
    dot / (na.sqrt() * nb.sqrt())
}
