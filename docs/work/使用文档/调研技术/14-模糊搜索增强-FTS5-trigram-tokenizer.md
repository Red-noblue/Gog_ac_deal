# 模糊搜索增强：FTS5 trigram tokenizer（子串匹配/一定程度容错）

本篇目标：调研 SQLite FTS5 的 trigram tokenizer，并解释它能解决什么、代价是什么、以及在你这个“中文标题 + 多账号对话库”项目里怎么用。

---

## 1) 你现在的“模糊搜索”为什么会有边界？

你当前用的是 FTS5 的 prefix match（类似 `美*`）。

它能解决：
- 记得前缀（例如标题以“美赛…”开头）就能搜到

但它不擅长：
- 只记得中间某个字/词（例如只记得“美赛”的“赛”，或者记得“串口”但不在标题开头）
- 轻微拼写错误/漏字

---

## 2) trigram tokenizer 是什么？

trigram tokenizer 会把文本切成连续的 3 字符片段（trigram），并用于索引。这样做的效果是：
- 子串更容易命中（因为“中间那段”也会变成 trigram）
- 对少量错字/漏字有一定容错（取决于相邻 trigram 是否还能匹配到）

SQLite 官方文档（FTS5）里专门有一节介绍 trigram tokenizer。  
参考：
- https://www.sqlite.org/fts5.html#the_trigram_tokenizer

---

## 3) 基本用法长什么样？

官方文档给出的核心用法是：创建 FTS5 表时指定 tokenizer：

```sql
CREATE VIRTUAL TABLE ft USING fts5(x, tokenize="trigram");
```

参考：
- https://www.sqlite.org/fts5.html#the_trigram_tokenizer

然后用正常的 `MATCH` 查询即可。

---

## 4) 代价是什么？（你要提前知道）

trigram 的典型代价：
- 索引更大（因为一个长文本会产生很多 trigram）
- 写入/更新更慢（需要维护更多 token）

但你的场景可能仍然合适：
- 你每条记录文本量不大（主要是 title/notes/tags）
- 你更在意“搜得到/好用”，而不是极限性能

---

## 5) 在本项目里怎么落地（推荐方案）

建议把 trigram 作为“可选增强”，而不是直接替换当前 FTS：

### 方案 A（推荐）：双索引（标准 FTS + trigram FTS）
- 保留现有 `links_fts`（BM25 排序，成本低）
- 新增 `links_fts_trigram`（tokenize="trigram"）
- UI 增加开关：
  - 默认：标准 FTS（快）
  - 开关打开：trigram（更“包含匹配”）

### 方案 B（更省表）：标准 FTS + LIKE fallback
- 当 FTS 返回 0 条时，做一次 `LIKE '%xxx%'` 作为兜底
- 这个对大数据量性能一般，但工程非常省

---

## 6) 和“语义检索/向量检索”的关系

一句话：
- trigram 解决“字面包含/轻微错字”
- 向量检索解决“意思相近但字面差很多”

所以它们是互补关系，不是替代关系。

相关参考：
- `11-AI辅助检索-功能拆解与落地路线.md`
- `13-向量存储与检索-sqlite-vec-落地到本项目.md`

