// AI 助手对话（V1）
//
// 目标：
// - 用户输入自然语言 → 后端自动检索（向量/关键词） → 组装上下文 → 调用 LLM 生成“可操作答案”
// - 重点输出：相关对话链接 + 简要理由（支持继续追问）
//
// 设计取舍（V1）：
// - 先做“检索增强对话（RAG）”，不做复杂 tool-calling（后续再扩展）
// - 默认 BigModel（免费 flash 模型），也支持 Gemini Developer API（如果用户配置了 key）
// - 不在日志/返回里泄露任何密钥

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    /// "user" | "assistant"
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatRequest {
    /// 会话历史（前端维护）；后端会以“最后一条 user”为本次检索 query。
    pub messages: Vec<AgentMessage>,
    /// 勾选的库（允许跨库检索）；为空则会报错（避免误用）。
    pub library_ids: Vec<String>,
    /// "vector" | "fts" | "hybrid"
    #[serde(default)]
    pub retrieval: String,
    /// 最多引用多少条对话作为上下文（建议 6~12）
    #[serde(default)]
    pub limit: u32,
    #[serde(default)]
    pub favorite_only: bool,
    /// 强制“只做本地检索并返回链接列表”（跳过 LLM）。
    /// 用于斜杠命令等显式模式切换，避免依赖启发式判断。
    #[serde(default)]
    pub force_local_links: bool,
    /// 启用“拼写容错/模糊匹配”重排（主要用于英文/数字拼写错误、少量字符偏差）。
    /// 该功能仅在候选集合上做轻量重排，不会全库扫描（保持速度）。
    #[serde(default)]
    pub fuzzy_rerank: bool,
    /// 启用“同义词扩展”（本地词典），提高“报名/注册/registration”等表达差异的召回。
    #[serde(default)]
    pub synonym_expand: bool,
    /// AI Provider（推荐用 providerId；兼容旧值：bigmodel/gemini）
    ///
    /// - providerId 示例：bigmodel:1 / gemini:1 / cloudflareWorkersAi:1 / openaiCompat:baidu_qianfan
    /// - 旧值示例：bigmodel / gemini（会映射到 :1）
    #[serde(default)]
    pub provider: String,
    /// 具体模型名（不同 provider 解释不同）
    #[serde(default)]
    pub model: String,
}

fn synonyms_for_token(tok_lower: &str) -> &'static [&'static str] {
    match tok_lower {
        // conference registration
        "注册" => &[
            "报名",
            "registration",
            "注册费",
            "费用",
            "缴费",
            "早鸟",
            "early",
            "earlybird",
            "early-bird",
        ],
        "报名" => &[
            "注册",
            "registration",
            "注册费",
            "费用",
            "缴费",
            "早鸟",
            "early",
            "earlybird",
            "early-bird",
        ],
        "registration" => &[
            "注册",
            "报名",
            "注册费",
            "费用",
            "缴费",
            "早鸟",
            "early",
            "earlybird",
            "early-bird",
        ],
        "费用" => &["注册费", "缴费", "支付", "fee", "payment"],
        "缴费" => &["费用", "注册费", "支付", "fee", "payment"],
        "早鸟" => &["early", "earlybird", "early-bird", "early bird"],
        // proxy / network
        "代理" => &["proxy", "vpn", "翻墙"],
        "vpn" => &["代理", "proxy"],
        "proxy" => &["代理", "vpn"],
        // install / setup
        "安装" => &["install", "setup", "配置"],
        "配置" => &["setup", "config", "安装"],
        "setup" => &["安装", "配置"],
        "install" => &["安装", "配置"],
        // download
        "下载" => &["download", "获取", "脚本"],
        "download" => &["下载", "获取"],
        _ => &[],
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatResponse {
    pub answer: String,
    pub used_provider: String,
    pub used_model: String,
    pub used_retrieval: String,
    /// 本次检索引用的对话（供前端展示“引用/一键打开”）
    pub hits: Vec<crate::SearchHit>,
}

pub fn last_user_query(messages: &[AgentMessage]) -> Option<String> {
    for m in messages.iter().rev() {
        if m.role.trim() == "user" {
            let q = m.content.trim();
            if !q.is_empty() {
                return Some(q.to_string());
            }
        }
    }
    None
}

/// Pick a better query string for retrieval.
///
/// Motivation:
/// - In real conversations, the last user message is often low-signal ("给我链接"/"继续"/"那个呢").
/// - Retrieval should use the most recent high-signal user message instead, while the LLM still answers
///   the *current* user request using full history.
pub fn pick_retrieval_query(messages: &[AgentMessage]) -> Option<String> {
    // Scan from newest to oldest, pick the first user message that yields non-empty keywords.
    for m in messages.iter().rev() {
        if m.role.trim() != "user" {
            continue;
        }
        let q = m.content.trim();
        if q.is_empty() {
            continue;
        }
        let kw = extract_keywords_for_fts(q);
        if !kw.trim().is_empty() {
            return Some(q.to_string());
        }
        // Fallback: if query is longer, still treat as usable (even if keyword extraction fails).
        if q.chars().count() >= 8 {
            return Some(q.to_string());
        }
    }
    last_user_query(messages)
}

pub fn normalize_provider(p: &str) -> String {
    let t = p.trim();
    if t.is_empty() {
        return "bigmodel".to_string();
    }
    // providerId（含冒号）保持原样；旧值 bigmodel/gemini 转为小写以统一处理。
    if t.contains(':') {
        return t.to_string();
    }
    t.to_lowercase()
}

pub fn normalize_retrieval(r: &str) -> String {
    let t = r.trim().to_lowercase();
    match t.as_str() {
        "fts" | "vector" | "hybrid" => t,
        "" => "vector".to_string(),
        _ => "vector".to_string(),
    }
}

pub fn default_model_for_provider(provider: &str) -> String {
    let p = provider.trim().to_lowercase();
    match p.as_str() {
        // BigModel 免费 flash：适合长上下文 RAG
        "bigmodel" => "glm-4.7-flash".to_string(),
        // Gemini：默认给一个常见可用模型名，用户可在 UI 里改
        "gemini" => "gemini-2.0-flash".to_string(),
        _ => "glm-4.7-flash".to_string(),
    }
}

fn is_cjk(ch: char) -> bool {
    // Basic CJK Unified Ideographs
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn is_ascii_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '/')
}

fn push_token(out: &mut Vec<String>, seen: &mut HashSet<String>, tok: &str) {
    let t = tok.trim();
    if t.is_empty() {
        return;
    }
    let key = t.to_lowercase();
    if seen.insert(key) {
        out.push(t.to_string());
    }
}

fn is_cn_stopword(t: &str) -> bool {
    // Very small heuristic stoplist for "natural language" queries.
    // This is only used to build FTS keywords, not for LLM answering.
    matches!(
        t,
        "帮我"
            | "帮忙"
            | "请"
            | "一下"
            | "给我"
            | "链接"
            | "对话"
            | "记录"
            | "关于"
            | "相关"
            | "找一下"
            | "找一找"
            | "找找"
            | "查找"
            | "查询"
            | "找出"
            | "找一找关于"
            | "链接给我"
    )
}

/// 从用户的自然语言里提取“更像关键词”的字符串，用于 SQLite FTS 查询。
///
/// 设计目标：
/// - 让用户可以直接说“帮我找一下 XXX 的对话”，也能命中 title/tags/notes
/// - 避免把“帮我/链接/给我/对话”等口语词当成硬性匹配条件（FTS 默认 AND，会导致 0 命中）
pub fn extract_keywords_for_fts(query: &str) -> String {
    let q = query.trim();
    if q.is_empty() {
        return "".to_string();
    }

    let mut ascii: Vec<String> = Vec::new();
    let mut cn: Vec<String> = Vec::new();
    let mut seen_ascii: HashSet<String> = HashSet::new();
    let mut seen_cn: HashSet<String> = HashSet::new();

    // 1) ASCII tokens (WSDM / 2026 / NuScenes / etc.)
    let mut cur = String::new();
    for ch in q.chars() {
        if is_ascii_token_char(ch) {
            cur.push(ch);
        } else {
            if cur.len() >= 2 {
                push_token(&mut ascii, &mut seen_ascii, &cur);
            }
            cur.clear();
        }
    }
    if cur.len() >= 2 {
        push_token(&mut ascii, &mut seen_ascii, &cur);
    }

    // 2) CJK sequences, then split by '的' to avoid "注册的对话" becoming a single hard token.
    let mut cur_cn = String::new();
    for ch in q.chars() {
        if is_cjk(ch) {
            cur_cn.push(ch);
        } else {
            if cur_cn.chars().count() >= 2 {
                for part in cur_cn.split('的') {
                    let p = part.trim();
                    if p.chars().count() < 2 {
                        continue;
                    }
                    if is_cn_stopword(p) {
                        continue;
                    }
                    push_token(&mut cn, &mut seen_cn, p);
                }
            }
            cur_cn.clear();
        }
    }
    if cur_cn.chars().count() >= 2 {
        for part in cur_cn.split('的') {
            let p = part.trim();
            if p.chars().count() < 2 {
                continue;
            }
            if is_cn_stopword(p) {
                continue;
            }
            push_token(&mut cn, &mut seen_cn, p);
        }
    }

    // Prefer keeping ASCII tokens (they are high-signal). Add at most a few CJK tokens as supplements.
    let mut out: Vec<String> = Vec::new();
    out.extend(ascii);
    if !cn.is_empty() {
        // If no ASCII tokens, keep more CJK tokens; otherwise keep only the first few.
        let keep = if out.is_empty() { 6 } else { 2 };
        out.extend(cn.into_iter().take(keep));
    }

    out.join(" ")
}

/// 判断用户是否“只想要链接列表”（无需 LLM 总结）。
///
/// 目的：减少 API 调用 + 避免因为 Provider 限流导致“明明命中了却回答失败/空”。
pub fn is_simple_link_request(query: &str) -> bool {
    let q = query.trim();
    if q.is_empty() {
        return false;
    }
    let lower = q.to_lowercase();
    let want_link = q.contains("链接") || lower.contains("link") || lower.contains("url");
    if !want_link {
        return false;
    }
    // If user asks for summarization/explanation, still let the LLM answer.
    let forbid = [
        "总结",
        "概括",
        "摘要",
        "分析",
        "解释",
        "原因",
        "为什么",
        "怎么做",
        "步骤",
        "提炼",
        "提取",
        "对比",
        "翻译",
    ];
    if forbid.iter().any(|k| q.contains(k)) {
        return false;
    }
    true
}

/// 为“兜底检索（LIKE tokens）”生成一组更鲁棒的 token（包含少量同义词/英文对应词）。
///
/// 设计目标（Agent V2）：
/// - 仅用于本地 LIKE tokens 的兜底（FTS/向量未命中时），尽量提高命中率；
/// - 控制 token 数量，避免把结果拉得过宽；
/// - 不依赖 LLM，避免增加成本与不确定性。
pub fn expand_tokens_for_search(query: &str) -> Vec<String> {
    expand_tokens_for_search_opts(query, true, None, None)
}

/// `expand_tokens_for_search` 的可配置版本：
/// - enable_synonyms=false 时，仅做“去口语壳 + token 拆分/清洗”，不做同义词扩展。
/// - extra_* 用于加载用户自定义同义词（全局/按库）。
pub fn expand_tokens_for_search_opts(
    query: &str,
    enable_synonyms: bool,
    extra_global: Option<&std::collections::HashMap<String, Vec<String>>>,
    extra_lib: Option<&std::collections::HashMap<String, Vec<String>>>,
) -> Vec<String> {
    fn norm(t: &str) -> String {
        t.trim()
            .trim_end_matches('*')
            .trim_matches('"')
            .trim_matches('\'')
            .replace(
                [
                    '，', '。', '；', ',', '.', '!', '！', '?', '？', ':', '：', '(', ')', '[',
                    ']', '{', '}', ' ',
                ],
                "",
            )
            .trim()
            .to_string()
    }

    fn push_syns(
        tok_lower: &str,
        enable: bool,
        extra_global: Option<&std::collections::HashMap<String, Vec<String>>>,
        extra_lib: Option<&std::collections::HashMap<String, Vec<String>>>,
        out: &mut Vec<String>,
        seen: &mut HashSet<String>,
    ) {
        if !enable {
            return;
        }
        for s in synonyms_for_token(tok_lower) {
            let s2 = norm(s);
            if s2.is_empty() {
                continue;
            }
            let sk = s2.to_lowercase();
            if seen.insert(sk) {
                out.push(s2);
            }
            if out.len() >= 10 {
                return;
            }
        }
        if let Some(m) = extra_global {
            if let Some(arr) = m.get(tok_lower) {
                for s in arr {
                    let s2 = norm(s);
                    if s2.is_empty() {
                        continue;
                    }
                    let sk = s2.to_lowercase();
                    if seen.insert(sk) {
                        out.push(s2);
                    }
                    if out.len() >= 10 {
                        return;
                    }
                }
            }
        }
        if let Some(m) = extra_lib {
            if let Some(arr) = m.get(tok_lower) {
                for s in arr {
                    let s2 = norm(s);
                    if s2.is_empty() {
                        continue;
                    }
                    let sk = s2.to_lowercase();
                    if seen.insert(sk) {
                        out.push(s2);
                    }
                    if out.len() >= 10 {
                        return;
                    }
                }
            }
        }
    }

    // Prefer our keyword extractor first (removes many stopwords).
    let base = extract_keywords_for_fts(query);
    let mut raw: Vec<String> = base
        .split_whitespace()
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect();
    if raw.is_empty() {
        raw = query
            .split_whitespace()
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect();
    }

    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for t in raw {
        let t2 = norm(&t);
        if t2.is_empty() {
            continue;
        }
        let k = t2.to_lowercase();
        if seen.insert(k.clone()) {
            out.push(t2.clone());
        }
        push_syns(&k, enable_synonyms, extra_global, extra_lib, &mut out, &mut seen);
        // Keep it small: we don't want an overly broad OR query.
        if out.len() >= 10 {
            break;
        }
    }
    out
}

/// 为 FTS 检索生成“同义词扩展”的备选查询（多次查询 + 合并结果）。
///
/// 说明：
/// - 我们避免把 OR/括号等高级语法直接塞进 FTS `MATCH`，因为当前 `Db::search_fts`
///   会对输入做 prefix 化与清洗；因此这里采用“生成多条普通 query”的方式实现扩展。
/// - token 数量很小（extract_keywords_for_fts 已做压缩），扩展条数也会被限制，
///   所以仍然很快。
pub fn expand_fts_queries_with_synonyms(fts_query: &str, raw_query: &str) -> Vec<String> {
    expand_fts_queries_with_synonyms_opts(fts_query, raw_query, None, None)
}

pub fn expand_fts_queries_with_synonyms_opts(
    fts_query: &str,
    raw_query: &str,
    extra_global: Option<&std::collections::HashMap<String, Vec<String>>>,
    extra_lib: Option<&std::collections::HashMap<String, Vec<String>>>,
) -> Vec<String> {
    let base = if !fts_query.trim().is_empty() {
        fts_query.trim().to_string()
    } else {
        extract_keywords_for_fts(raw_query).trim().to_string()
    };
    if base.is_empty() {
        return Vec::new();
    }

    let toks: Vec<String> = base
        .split_whitespace()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if toks.is_empty() {
        return Vec::new();
    }

    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let base_key = toks.join(" ").to_lowercase();
    if seen.insert(base_key) {
        out.push(toks.join(" "));
    }

    // Generate small set of variations by replacing one token with one synonym each time.
    // Cap total expansions to keep it predictable and fast.
    const MAX_OUT: usize = 8;
    for (i, t) in toks.iter().enumerate() {
        if out.len() >= MAX_OUT {
            break;
        }
        let lower = t.to_lowercase();
        let mut syns: Vec<String> = Vec::new();
        syns.extend(synonyms_for_token(&lower).iter().map(|s| s.to_string()));
        if let Some(m) = extra_global {
            if let Some(arr) = m.get(&lower) {
                syns.extend(arr.iter().cloned());
            }
        }
        if let Some(m) = extra_lib {
            if let Some(arr) = m.get(&lower) {
                syns.extend(arr.iter().cloned());
            }
        }
        if syns.is_empty() {
            continue;
        }
        for s in syns {
            if out.len() >= MAX_OUT {
                break;
            }
            let s = s.trim();
            if s.is_empty() {
                continue;
            }
            let mut v = toks.clone();
            v[i] = s.to_string();
            let q = v.join(" ");
            let k = q.to_lowercase();
            if seen.insert(k) {
                out.push(q);
            }
        }
    }

    out
}
