# API（调研与接入指南）

本目录用于记录：本项目可选的 AI API 提供方（免费/有额度优先）、它们的速率限制/计费、以及在本项目里的建议用法（摘要/向量/AI 助手）。

注意：
- 本目录**不存任何密钥**；密钥请放在 `secrets/ai.secrets.local.json`（已被 `.gitignore` 排除）。
- “免费”通常指：有免费额度/免费档位/按量计费为 0，但仍会有 RPM/TPM/RPD 等限速。

子目录：
- `bigmodel/`：智谱 BigModel（默认）
- `google_gemini/`：Google Gemini Developer API（AI Studio / Gemini API）
- `cloudflare_workers_ai/`：Cloudflare Workers AI（每日免费 neurons，可走 OpenAI 兼容接口）
- `groq/`：Groq（有 Free plan + OpenAI 兼容接口；速度快，适合 AI 助手/摘要）

