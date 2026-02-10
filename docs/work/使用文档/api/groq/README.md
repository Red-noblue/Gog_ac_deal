# Groq API（调研）

更新时间：2026-02-03

本目录关注：
- Free plan 是否存在、限速是什么
- 是否 OpenAI 兼容（便于多 provider 接入）
- 适合本项目的用法：AI 助手/摘要（偏 chat），embedding 需另选

## 1) 结论（与本项目直接相关）

- Groq 对外提供 LLM 推理 API，并在文档中列出 Free plan 的 rate limits。
- Groq 提供 OpenAI 兼容 API（chat/completions 等），因此非常适合本项目作为“AI 助手/摘要”的可选 provider（尤其你强调“免费/有额度优先”）。
- Groq 侧重点是超低延迟推理；但 embedding 不是它的主要能力（语义向量建议用 Gemini embedding / Cloudflare embeddings / 本地小模型等）。

## 2) 官方入口

- Rate limits（含 Free plan）：https://console.groq.com/docs/rate-limits  
- OpenAI 兼容 API： https://console.groq.com/docs/openai

## 3) 最小调用（OpenAI 兼容接口示例）

```bash
curl -sS 'https://api.groq.com/openai/v1/chat/completions' \
  -H "Authorization: Bearer $GROQ_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "llama-3.1-8b-instant",
    "messages": [
      { "role": "system", "content": "你是中文助手。" },
      { "role": "user", "content": "根据以下检索结果，给出最相关的对话链接列表（含理由）。" }
    ],
    "temperature": 0.2
  }'
```

## 4) 在本项目中的建议用法

- AI 助手对话（RAG）：检索 → 组装上下文 → Groq chat 输出“链接 + 理由 + 澄清问题”。
- 摘要/压缩：用于 chunk summary / final digest（需结合我们的节流/重试护栏）。

