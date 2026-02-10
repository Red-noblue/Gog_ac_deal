# SQLite + FTS5：做“模糊搜索 / 关键词搜索”

你的数据目前是“分享链接清单”（title + share_url + created_time + account），最先落地、性价比最高的检索能力就是：

- **关键词搜索**（你记得某个词就能搜到）
- **模糊搜索**（标题里有多个词、顺序不同也能匹配）

这部分用 SQLite 的 **FTS5** 最成熟、跨平台、可离线。

---

## 1) FTS5 是什么？

SQLite 官方文档对 FTS5 的定位是：在数据库里提供全文检索（Full-Text Search）的扩展模块，支持创建 FTS 虚拟表、支持 `MATCH` 查询。  
参考：
- https://www.sqlite.org/fts5.html

你可以把它理解为“给文本字段建一个专用索引”，比 `LIKE '%xxx%'` 快很多、可用性也更好。

---

## 2) 你这个项目里，FTS5 应该索引哪些字段？

建议最小集合：

- `title`（对话标题）
- `notes`（你后续可以在工具里手写备注）
- `tags`（标签）
- （可选）`snippet_text`（你如果后续抓取 share 页内容或做摘要）

原因：
- **仅标题**：很多时候你想不起来原标题怎么写，命中率会低
- 加上 `notes/tags/摘要`：你在整理时补一句话，就会极大提升可搜性

---

## 3) 一个推荐的数据库结构（示例）

```sql
-- 主表：存你的“分享链接记录”
create table if not exists gemini_links (
  id integer primary key,
  account text not null,
  title text not null,
  url text not null unique,
  created_text text,
  scraped_at text,
  notes text default '',
  tags text default ''
);

-- FTS 索引表：专门给文本检索
create virtual table if not exists gemini_links_fts
using fts5(
  title,
  notes,
  tags,
  content='gemini_links',
  content_rowid='id'
);
```

> 说明：这是“content=外部表”的模式，FTS 表不重复存数据，只存索引（工程上更常用）。

---

## 4) 基础查询怎么写？

```sql
-- 基本 MATCH
select l.*
from gemini_links_fts f
join gemini_links l on l.id = f.rowid
where gemini_links_fts match 'NuScenes';
```

---

## 5) 排序（rank / bm25）怎么做？

FTS5 支持 `bm25()` 之类的排序函数，用于让更相关的结果排在前面（BM25 是信息检索里非常常见的相关性排序模型）。  
参考：
- https://www.sqlite.org/fts5.html （bm25 相关内容）
- https://en.wikipedia.org/wiki/Okapi_BM25 （BM25 概念）

示例：

```sql
select l.*, bm25(gemini_links_fts) as rank
from gemini_links_fts f
join gemini_links l on l.id = f.rowid
where gemini_links_fts match 'battery model'
order by rank
limit 50;
```

---

## 6) 什么时候需要再上“语义检索”？

当你遇到这种情况：

- 你想到的关键词和标题差异很大，但“意思相近”
- 你希望搜“相关主题”而不是精确词匹配

这时 FTS5 会力不从心，需要引入“向量检索/embedding”，建议看：

- `05-sqlite-vec-在SQLite里做向量检索.md`
- `06-语义检索基础-Embedding-相似度-BM25.md`

