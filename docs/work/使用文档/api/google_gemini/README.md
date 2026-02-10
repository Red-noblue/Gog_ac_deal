# Google Gemini Developer API（调研）

更新时间：2026-02-03

本目录关注：
- 免费层（free tier）是否存在、限制是什么
- 适合本项目的用法：AI 助手对话 / 摘要压缩 / 向量 embedding（可选）

## 1) 结论（与本项目直接相关）

- Gemini Developer API 提供 `generateContent` 等能力，可用于本项目的“AI 助手对话”。参考：官方 API 参考。  
- Gemini 有明确的 rate limits（按模型分类），免费层通常也会有 RPM/TPM/RPD 等限制；接入时要做重试/节流（我们项目已支持在“网络”页给不同模块绑定 Profile，并配置超时/重试/最小间隔）。  
- 语义检索（embedding）如果要走 Gemini，需要选对 embedding 模型，并注意额度/限速；也可以继续用本地 hash embedding 或其它提供方的 embedding。

## 2) 官方入口

- Gemini API 参考（含 `generateContent` 等）：https://ai.google.dev/api  
- Rate limits（按模型分类表格）：https://ai.google.dev/gemini-api/docs/quota
- Pricing（费用/免费层说明）：https://ai.google.dev/pricing

## 3) 最小调用（HTTP）

Gemini API 常见是 `models/<model>:generateContent`：

```bash
curl -sS 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent' \
  -H 'Content-Type: application/json' \
  -H "x-goog-api-key: $GEMINI_API_KEY" \
  -d '{
    "contents": [
      { "role": "user", "parts": [ { "text": "用 120 字总结：为什么需要先摘要再做向量检索？" } ] }
    ]
  }'
```

提示：
- `x-goog-api-key` 可以避免把 key 放到 URL query 上（更安全、更不易被日志记录）。
- 真实可用模型名以官方文档为准（并可能随时间变化）。

## 4) 在本项目中的建议用法

- AI 助手（对话检索）：把“用户问题 + 检索到的对话摘要/标题/标签/备注”拼成上下文，交给 Gemini 生成“可操作回答 + 链接列表”。
- 摘要压缩：也可用 Gemini 来做 chunk→merge→final 的多轮压缩，但需要做节流与失败重试。

