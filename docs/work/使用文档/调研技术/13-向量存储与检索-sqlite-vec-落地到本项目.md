# 向量存储与检索：sqlite-vec（落地到本项目）

本篇目标：调研 sqlite-vec，并给出“在本项目（Tauri + Rust + rusqlite bundled）里如何集成”的落地方案。

---

## 1) sqlite-vec 是什么？它解决什么问题？

sqlite-vec 是一个 SQLite 扩展，用于：
- 在 SQLite 里存储向量（embedding）
- 直接做向量 KNN 查询（相似度检索）

官方仓库（README + 文档）：
- https://github.com/asg017/sqlite-vec

它适合你的原因：
- 你已经用 SQLite 存主数据（links + FTS5）
- 你希望“离线 + 单文件库（每个库一个 .sqlite）”
- sqlite-vec 可以把“向量检索”也留在 SQLite 内，不引入额外服务

---

## 2) sqlite-vec 的基础用法（理解查询语法）

创建 `vec0` 虚拟表的示例（官方文档示例）：
- `create virtual table ... using vec0(embedding float[N], ...)`
- 查询时用：`where embedding match '[...]' and k = 10 order by distance`

参考：
- https://alexgarcia.xyz/sqlite-vec/sqlite-vec.html （官方站点：examples）

---

## 3) sqlite-vec 的进阶能力（你未来会用到）

sqlite-vec 文档提到：
- 支持 metadata columns（用于过滤/分组）
- 支持 binary quantization（用于降内存/提速，牺牲一点精度）

参考：
- https://alexgarcia.xyz/sqlite-vec/sqlite-vec.html （章节：metadata columns / binary quantization）

对你而言的意义：
- metadata：你可以按 `account` / `favorite` / `library` / `tag` 做过滤
- quantization：当你的库很大时再考虑（先不急）

---

## 4) 在 Rust（rusqlite）里怎么“靠谱集成”？

关键点：sqlite-vec 不是纯 SQL 功能，它是 SQLite 扩展，需要“注册/加载”。

sqlite-vec 的作者给了 Rust 集成示例（重点是 `sqlite3_auto_extension`）：
- 使用 `sqlite-vec` crate
- 在你打开任何连接之前，调用 `sqlite3_auto_extension(...)`
- 这样后续每个连接都会自动拥有 `vec0` 虚拟表能力

参考（官方文章）：
- https://alexgarcia.xyz/sqlite-vec/rust.html

与你项目现状的匹配：
- 你当前 `rusqlite = { features = ["bundled"] }` ✅
- 这条路线天然适配“桌面应用跨平台打包”

---

## 5) 本项目建议的表设计（每个库一个 SQLite）

你现在每个库文件里已经有：
- `links`（主表）
- `links_fts`（FTS5）

建议新增（第二阶段启用）：

### 5.1 向量表（vec0 虚拟表）
一个直观方案：
- `links_vec`：存每条 link 对应的 embedding（通常 1 条 link 1 个向量）
- 关键字段：
  - `link_id`：对应 `links.id`
  - `embedding`：float[N]
  - `model`：模型名（用于未来升级重算）
  - `text_hash`：embedding_text 的 hash（用于判断是否需要重算）
  - `updated_at`：最后一次计算时间

> 说明：vec0 支持额外列（metadata columns），可用于过滤。

### 5.2 embedding_text（不一定需要单独存）
推荐做法：
- 运行时拼接 `title + notes + tags`
- 计算 hash（例如 sha256 或简单 hash）
- 只有当 hash 变化时才重算 embedding

---

## 6) 检索策略（强烈建议“混合检索”）

默认推荐：
1) FTS5 召回 N 条候选（例如 200）
2) 对候选做向量相似度重排（取前 20/50）

原因：
- FTS 对精确关键词更可靠
- 纯向量检索对“缩写/型号/精确字符串”不一定最好

相关概念见：
- `06-语义检索基础-Embedding-相似度-BM25.md`

---

## 7) 你落地时最容易踩的坑（提前避坑）

1) **扩展注册时机**
- 必须在打开连接前完成（建议在应用启动时做一次全局 init）

2) **多库（多 SQLite 文件）**
- 每个库都是独立 SQLite：每个库都要有 `links_vec`
- 跨库搜索时：分别查询每个库，再在 Rust 侧合并排序

3) **向量维度与模型变更**
- 不同 embedding 模型的维度不同（例如 384/768/1024…）
- 最稳做法：把 model/维度写进表名或写进元数据，并提供“重建索引”按钮

