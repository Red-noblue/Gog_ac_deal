# Embedding 生成方案：本地优先（fastembed vs Ollama）

本篇目标：调研并解释两条“本地优先”的 embedding 落地路线，帮助你在本项目里实现：
- 离线可用（或尽量少依赖外网）
- 免费优先（不强制绑定某家付费 API）
- 允许用户选择/切换模型与提供者

---

## 1) 方案 A：应用内本地 embedding（Rust：fastembed）

核心思路：
- 你的桌面应用（Rust 后端）直接跑 embedding 模型
- 输入：`embedding_text`（例如 title+notes+tags）
- 输出：`Vec<f32>` 向量

fastembed（Rust crate）的定位是：给 Rust 提供“开箱即用”的 embedding（内部封装下载/缓存/推理细节）。  
参考：
- https://docs.rs/fastembed/latest/fastembed/

优点：
- 不需要用户安装额外软件（更像“单机工具”）
- 体验可控（不用担心 Ollama 没启动/端口不通）
- 适合做“默认可用”的 embedding Provider

缺点：
- 需要你处理模型文件的下载/缓存位置、以及打包体积
- 不同平台（Win/macOS/Linux）可能要注意运行时依赖与性能

适合：
- 你希望“装上就能用”的桌面效率软件体验

---

## 2) 方案 B：本地 AI 运行时（Ollama /api/embed）

核心思路：
- 用户本机安装并运行 Ollama（本地模型管理器）
- 你的应用通过 HTTP 调用 Ollama 生成 embedding

Ollama 提供 embedding API：
- `POST /api/embed`（推荐）
- `POST /api/embeddings`（官方文档标注为 deprecated）

参考：
- https://github.com/ollama/ollama/blob/main/docs/api.md （章节：Generate Embeddings）

优点：
- 用户可自由选择模型（你不需要把模型打进应用包）
- 你可以同时复用用户的本地 LLM（用于查询改写/摘要等）
- 很适合做“可选 Provider”（高级用户喜欢）

缺点：
- 依赖用户安装/启动 Ollama（以及本地模型）
- 需要处理“服务未启动/端口变更/模型不存在”的错误提示

适合：
- 你希望“允许用户自定义 AI 能力”，并且接受“需要安装 Ollama”

---

## 3) 模型选型：为什么很多人推荐 BGE 系列（尤其中文场景）

BGE 是北京智源研究院（BAAI）开源的一套 Embedding / Reranker 模型家族。

### BGE-M3（Embedding）
BGE-M3 的特点（官方文档）：
- 多语言（multilingual）
- 支持 dense / sparse / multi-vector（ColBERT）三种检索方式
- 支持最长 8192 tokens

参考：
- https://bge-model.com/tutorial.html （BGE-M3）

### BGE-Reranker（重排）
重排模型用于对候选结果“更精确打分排序”（通常比纯向量相似度更准，但更慢/更贵）。

参考：
- https://bge-model.com/tutorial.html （BGE-Reranker）

在你的项目里建议：
- 先只做 embedding（语义召回/重排中的“相似度排序”）
- reranker 作为第二阶段优化（尤其当你数据量变大、或者标题很短且相近时）

---

## 4) 本项目建议的 Provider 设计（允许用户自由切换）

建议把 embedding 抽象成统一接口（Provider）：

1) `FastembedProvider`（内置，默认）
- 目标：让用户开箱即用

2) `OllamaProvider`（可选）
- 目标：给高级用户更强可控性（自选模型、本地运行）

3) `RemoteApiProvider`（可选，BYOK）
- 目标：允许用户自己填 key（例如 OpenAI/Gemini 等），你不承担费用

UI 上的推荐交互：
- 设置页：选择 Provider（单选）
- 对每个 Provider：显示“连通性测试”“模型下拉/输入”“缓存位置/清理”

---

## 5) 工程提示：embedding_text 怎么定义才“最划算”

强烈建议先用：

```
embedding_text = title + "\n" + notes + "\n" + tags
```

原因：
- 不依赖抓取 share 正文（工程稳定）
- 你只要补 1 句 notes，就能让未来检索命中率大幅提升

后续再考虑：
- 抓取 share 页正文
- 或在浏览器脚本阶段顺手提取文本（工程上更难，但效果最好）

