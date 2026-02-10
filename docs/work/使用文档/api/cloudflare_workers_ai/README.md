# Cloudflare Workers AI（调研）

更新时间：2026-02-03

本目录关注：
- “免费额度/免费层”是否稳定（按日/按月重置）
- 是否支持 embeddings（向量化）与 chat（对话）
- 是否支持 OpenAI 兼容接口（方便接入/迁移）

## 1) 结论（与本项目直接相关）

- Workers AI 支持在 Cloudflare 的 AI 平台上运行模型，并提供定价与免费额度说明。
- 官方说明里包含“每天免费 neurons”的额度；非常适合做本项目的“向量化/摘要/AI 助手”备选方案（尤其是你希望“永久免费或每月/每日有额度”）。
- Workers AI 提供 OpenAI 兼容接口（chat/embeddings 等），对我们后续做多 provider 适配很友好。

## 2) 官方入口

- Workers AI 定价（含 daily free neurons）：https://developers.cloudflare.com/workers-ai/platform/pricing/  
- Workers AI API（总览）：https://developers.cloudflare.com/workers-ai/api/  
- OpenAI 兼容 API： https://developers.cloudflare.com/workers-ai/api/openai/

## 3) 最小调用（OpenAI 兼容接口示例）

注意：Cloudflare 的认证与 endpoint 需要你的 Cloudflare 账号/Worker AI 配置；示例仅展示形态。

Chat（示意）：

```bash
curl -sS 'https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1/chat/completions' \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "@cf/meta/llama-3.1-8b-instruct",
    "messages": [
      { "role": "system", "content": "你是中文助手。" },
      { "role": "user", "content": "把这段对话压缩成 200 字摘要。" }
    ]
  }'
```

Embeddings（示意）：

```bash
curl -sS 'https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1/embeddings' \
  -H "Authorization: Bearer $CF_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "@cf/baai/bge-small-en-v1.5",
    "input": ["hello world"]
  }'
```

## 4) 在本项目中的建议用法

- 向量化（Embedding）：用 Workers AI embeddings 做真正语义向量，配合 Qdrant 本地/远程存储，实现“跨设备一致”的语义检索。
- AI 助手/摘要：用 Workers AI 的 chat 模型做“检索增强对话（RAG）”与“多轮压缩”。

