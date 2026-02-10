# Gemini 对话公开链接：批量导出 + 本地检索（Tampermonkey + Tauri + SQLite）

如果你在找这些关键词/同义词：**Gemini 对话导出 / 聊天记录导出 / 对话备份 / 分享对话 / public share link / /sharing 导出 / Tampermonkey 脚本 / 本地知识库 / 语义检索 / 模糊搜索** —— 这个项目就是为此做的。

它通过 **Tampermonkey 用户脚本**在 `gemini.google.com` 上批量生成并导出公开分享链接（JSON/CSV），再用 **跨平台桌面端 App（Tauri + SQLite）**把链接导入本地库，支持标签/备注/收藏与快速检索（关键词/模糊/语义）。

This repo helps you **export Gemini public share links in bulk** (via Tampermonkey userscripts) and **search/manage them locally** with a cross‑platform desktop app (Tauri + SQLite): tags, notes, favorites, fast keyword/fuzzy/semantic retrieval.

完整文档：
- 中文：./README.zh.md
- English: ./README.en.md

开发进度（2026-02）
- 当前状态：已基本可用（批量导出/导入/本地检索/批量操作已打通），仍在持续优化体验与稳定性。
- 说明：开发者目前比较忙，更新节奏可能不稳定；但欢迎提 Issue/反馈复现信息，我们会优先修复影响流程的 bug。
