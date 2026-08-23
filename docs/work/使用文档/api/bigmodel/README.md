# BigModel（智谱）在本项目中的用法（调研）

本目录用于记录：BigModel（智谱）可用模型、上下文限制、以及我们在“Gemini 对话正文抓取 → 压缩/摘要 → 检索”链路中如何使用 BigModel。

更新时间：2026-02-03

## 1. “无限免费模型”结论（先说结论）

BigModel 文档里有一个“免费模型”分类，但**是否“无限”取决于平台当时的速率限制/并发限制**（通常仍会有限制，只是按 token 计费为 0）。

建议你把本项目里的“免费模型”理解为：
- Token 计费为 0（官方标注为“免费模型”）
- 仍需要 API Key
- 仍可能存在 QPS/并发/日配额等限制（以控制台/权益页面为准）

## 2. 本项目建议使用的免费文本模型（用于摘要/压缩）

优先推荐（文本对话）：
- `glm-4.7-flash`：上下文 200K，最大输出 128K（适合超长对话的“分块→合并→再压缩”流程）
- `glm-4-flash-250414`：上下文 128K，最大输出 16K（也可用，输出上限更小）

注意：`glm-4.5-flash` 官方说明已于 2026-01-30 下线，请求会自动路由到 `glm-4.7-flash`。

## 3. 调用方式（最小可用）

BigModel 对话模型的典型调用是：
- `POST https://open.bigmodel.cn/api/paas/v4/chat/completions`
- Header：`Authorization: Bearer <YOUR_API_KEY>`
- Body：`{ "model": "...", "messages": [...] }`

更完整示例见：`02_对话模型API用法.md`。

## 4. 在本项目中的“多轮压缩/摘要”策略（建议）

我们建议把“回看/导出”与“检索”分层：

1) 原始层（用于回看、跨设备导出、再加工）
- `body_json`：结构化 messages（user/assistant）
- `body_text`：拼接全文（可截断）

2) 检索层（默认用于 embedding/向量检索 / 关键词索引）
- `body_digest`：<= 1000 中文字符（主检索文本）
- `body_one_liner`：<= 120 中文字符（列表提示）
- `body_keywords`：10~20 个关键词（辅助过滤/标签建议）

多轮压缩建议采用：
- 超长对话：先分块对每块做摘要（<=200字），再把块摘要合并做全局摘要（<=1000字）
- 再把“首条用户问题 + 最近一轮用户需求 + 最近一轮助手答案”作为锚点注入，做一次最终摘要，以提高检索定位准确度

详细流程见：`03_多轮压缩与长度约束方案.md`。

## 5. 参考链接（官方）

- 模型概览（含免费模型表格）：https://docs.bigmodel.cn/cn/guide/start/model-overview
- 免费模型（GLM-4.7-Flash）：https://docs.bigmodel.cn/cn/guide/models/free/glm-4.7-flash
- 免费模型（GLM-4-Flash-250414）：https://docs.bigmodel.cn/cn/guide/models/free/glm-4-flash-250414
- 免费模型（GLM-4.5-Flash，下线说明）：https://docs.bigmodel.cn/cn/guide/models/free/glm-4.5-flash
- API 调用（对话模型）：https://docs.bigmodel.cn/cn/guide/api/chatglm
- 向量模型（Embedding-3，价格/上下文/维度）：https://docs.bigmodel.cn/cn/guide/models/embedding/embedding-3
