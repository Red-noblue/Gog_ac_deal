# 全平台客户端选型概览：Tauri vs Flutter

你要做的工具核心是“本地检索 + 体验流畅 + 可拓展 + 未来可选上手机”，所以客户端框架要同时满足：

- Windows/macOS/Linux 桌面可用（优先）
- UI 足够成熟、可做“应用级”体验（搜索、筛选、详情、批量导入）
- 能稳定访问本地 SQLite（读写、索引、向量表）
- 未来想上手机时，迁移成本尽量低（可选）

下面用“你要做的这个项目”的角度对比两条成熟路线：Tauri 与 Flutter。

---

## 1) Tauri（v2）是什么？适合什么人？

一句话：**用 Web 前端做 UI（HTML/CSS/JS/TS），用 Rust（或少量原生）做本地能力**，打包成桌面应用，体积很小，调用系统 WebView 渲染。官方介绍也强调“构建适用于 major desktop 和 mobile platforms 的软件”。  
参考：
- https://tauri.app/start/
- https://tauri.app/release/tauri/v2.0.0/

优点（贴合你项目）：
- **体积小**：官方给出“最小 Tauri app < 600KB”（对比 Electron 往往更大）。  
  参考：https://tauri.app/start/
- **本地能力强**：Rust 生态做 SQLite/加密/本地索引很方便（适合做“本地数据库 + 付费版加密存储”）。
- UI 走 Web 技术：如果你/合作伙伴熟前端，上手快。

注意点：
- 你需要准备 Rust + Node + 平台依赖（不同系统依赖不同）。  
  参考：https://tauri.app/start/prerequisites/
- “未来上手机”在 Tauri v2 路线里是方向之一，但实际落地体验、插件生态、上架流程需要进一步评估（建议先把桌面版做好）。

---

## 2) Flutter 是什么？适合什么人？

一句话：**一套 Dart 代码跑多端**，UI 自己绘制（不依赖系统 WebView），官方文档明确支持桌面端（Windows/macOS/Linux）。  
参考：
- https://docs.flutter.dev/platform-integration/desktop

优点（贴合你项目）：
- **未来上手机最自然**：同一套 Flutter 代码可以扩展到 Android/iOS（如果你后续真的想做移动端）。
- UI 体验一致：跨平台视觉一致性强（不被各平台 WebView 差异影响）。

注意点：
- Flutter 做“本地 SQLite + 向量检索”也完全可行，但你需要选好数据库绑定方式/插件（工程化要做得更规范）。
- 团队需要学习 Dart/Flutter 体系（如果你现在是 JS/TS 熟练，学习成本略高于 Tauri）。

---

## 3) 推荐你怎么选（简单决策法）

如果你优先级是：

1) **先把桌面版做好，体积小，开发快，后端可控（Rust）**  
→ 先选 **Tauri**（桌面 MVP 更快）

2) **未来大概率要上手机，想“一套 UI 代码多端复用”**  
→ 先选 **Flutter**（长线更省）

3) 你“不懂 Tauri/Flutter”，想先降低风险  
→ 建议先做一个“纯本地 MVP”：
- 能导入你导出的 JSON
- 能模糊搜索（SQLite FTS5）
- 能打开 share 链接
等 MVP 跑通，再决定是否上语义检索/付费授权/移动端。

---

## 4) 和“语义检索文本来源”的关系

无论 Tauri 还是 Flutter：
- 都能读本地 SQLite
- 都能调用本地/云端的 embedding 模型做向量化

真正决定语义检索效果的，不是 UI 框架，而是 **你拿来做 embedding 的文本质量**（仅标题 vs 标题+备注 vs 标题+内容）。这部分建议看：
- `10-数据来源策略-Gemini导出-索引文本从哪里来.md`

