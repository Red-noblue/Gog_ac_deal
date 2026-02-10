# sqlite-vec：在 SQLite 里做“向量检索 / 语义检索”

本篇目标：让你理解“向量检索是什么、为什么要用、以及 sqlite-vec 怎么在你的项目里落地”。

---

## 1) 向量检索解决什么问题？

你现在的记录只有标题（title），但你经常会遇到：

- 你想到的关键词和标题差异很大
- 你想搜“意思相近/主题相关”的对话

这时传统关键词检索（FTS5）容易漏掉结果。向量检索的核心思路是：

1) 把文本（标题/摘要/备注）用 embedding 模型变成一个向量（很多维数字）
2) 查询时也变成向量
3) 在向量空间里找“距离最近/最相似”的记录（相似度常用余弦相似度）

概念入门参考：
- https://en.wikipedia.org/wiki/Word_embedding
- https://en.wikipedia.org/wiki/Cosine_similarity

---

## 2) sqlite-vec 是什么？为什么适合你的项目？

sqlite-vec 是一个 SQLite 扩展，用来在 SQLite 里做向量存储与 KNN（近邻）查询。它的 README 里强调：

- 用 C 写的 SQLite 扩展（可编译成原生库，也可编译到 WASM）
- “no dependencies”、“runs anywhere sqlite runs”
- 提供 `vec0` 虚拟表
- 目前是 “pre-v1”

参考：
- https://github.com/asg017/sqlite-vec

---

## 3) sqlite-vec 与 sqlite-vss 的关系（避免踩坑）

sqlite-vss 是更早期的方案，但官方仓库明确写了：项目未在活跃开发，并建议使用 sqlite-vec 作为替代。  
参考：
- https://github.com/asg017/sqlite-vss

结论：**新项目优先用 sqlite-vec**。

---

## 4) 在你的项目里怎么落地（推荐数据结构）

你最终会有两类表：

1) `gemini_links`（主表）：一条记录 = 一个 share_url（你已经有了）
2) `gemini_links_vec`（向量表）：一条记录 = 对应主表的一条 embedding

向量表通常需要存：
- 主表 id（rowid / link_id）
- embedding 向量
- （可选）embedding 的版本、模型名（方便未来重算/升级）

你可以把“要向量化的文本”定义为：

```
embedding_text = title + "\n" + notes + "\n" + tags + "\n" + (可选摘要/抓取内容)
```

---

## 5) 检索策略（建议“FTS 召回 + 向量重排”）

为什么不只用向量检索？
- 语义检索更贵（需要 embedding）
- 对精确关键词（例如具体型号/缩写）FTS 更可靠

常见工业组合是：

1) 先用 FTS5 MATCH 召回 200 条候选（很快）
2) 再对候选做向量相似度排序（更准）

这会让“检索既快又准”，并且节省 embedding 计算与向量查询成本。

---

## 6) 下一步你需要决定的点

1) embedding 用哪家模型？
- 免费版：可以支持 “用户自带 key”（BYOK），你不提供服务
- 付费版：用你的服务端统一算 embedding/重排（更容易做设备限制与反破解）

2) embedding 的文本从哪里来？
- 仅标题：最容易，但语义效果有限
- 标题 + 备注：推荐（你可以在检索工具里让自己写备注）
- 标题 + 抓取 share 页内容：效果最好，但要做网页抓取/清洗（工程量更大）

建议看：
- `10-数据来源策略-Gemini导出-索引文本从哪里来.md`

