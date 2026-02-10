# Tauri v2 入门与工程化（给“全平台检索工具”用）

本篇目标：让你理解 Tauri 的工作方式、你需要准备什么环境、以及它在你的“本地检索 + 付费授权”项目里适合承担什么角色。

---

## 1) Tauri 是什么（用一句话理解）

Tauri 用 **系统 WebView** 渲染 UI（因此 UI 用 Web 技术栈：HTML/CSS/JS/TS），同时提供一个 **Rust Core** 来做本地能力（数据库、文件、加密、系统 API），并打包成桌面应用。官方页面也强调它可以构建适用于 major desktop 和 mobile platforms 的软件。  
参考：
- https://tauri.app/start/

一个重要特点：Tauri 的“最小应用体积”可以非常小，官方举例 **< 600KB**（这是很多人选择它的关键原因）。  
参考：
- https://tauri.app/start/

---

## 2) 你做这个项目，Tauri 适合承担什么？

把你的需求拆成 4 层，Tauri 都能覆盖：

1) **UI 层**
- 搜索框、筛选器、列表、详情页、导入向导、设置页（授权状态/设备管理）

2) **本地数据层**
- 本地 SQLite 数据库（导入 JSON、建索引、写入标签/备注）
- 本地全文检索（FTS5）
- 本地向量检索（sqlite-vec）

3) **联网能力（付费版）**
- 周期性联网验证授权/刷新 token
- 拉取云端语义检索结果、或调用云端 rerank

4) **系统集成**
- 右键菜单/系统托盘/开机启动（可选）
- 本地文件选择器（导入 JSON）

---

## 3) 开发环境与依赖（你需要准备什么）

Tauri v2 官方“Prerequisites”明确提到：

- 需要 **Rust**
- 需要 **Node.js**（因为 UI 往往用前端构建工具）
- 各平台有额外依赖

参考：
- https://tauri.app/start/prerequisites/

### macOS
常见是 Xcode 相关的构建工具（按官方 prerequisites 配置即可）。

### Linux
官方列出需要安装与 WebKitGTK/SSL 等相关包（不同发行版命令不同）。  
参考：
- https://tauri.app/start/prerequisites/

### Windows
官方列出：
- MSVC C++ build tools（用于构建 Rust 依赖）
- WebView2（Microsoft Edge WebView2 Runtime）
- Node.js / Rust
参考：
- https://tauri.app/start/prerequisites/

---

## 4) 工程化建议（你后续会踩的坑提前避开）

### 4.1 把“本地数据能力”集中在 Rust Core

建议把这些放在 Rust 层，UI 只做展示：
- SQLite 读写、FTS5 建索引、向量表写入
- 导入 JSON（解析、去重、合并）
- 本地加密（如果你做付费版的“本地加密存储”）

这样做的好处：
- 付费版“不可轻易破解”的关键逻辑不在前端 JS
- 性能更稳定

### 4.2 付费版策略：高级能力尽量服务端化

你想“高级版收费、限制 3 台设备、周期性联网”，建议：
- 客户端只保存短期 token
- 授权判断、设备数限制放服务端
- 客户端反编译也拿不到“万能密钥”

授权部分可以参考：
- `07-授权与设备限制-Keygen-机器激活与周期性联网.md`
- `09-开源免费版-付费高级版-反破解与联网策略.md`

---

## 5) 你可以怎么快速体验（不要求你现在立刻上手）

如果你愿意做一个最小验证（MVP 方向）：

1) 先用你现有的 `scripts/gemini_links_db.py` 生成/维护 SQLite
2) 先用“简单前端页面 + 本地 API”做：
   - 导入 JSON
   - 搜索标题
   - 点击打开 share 链接
3) 等 MVP 好用，再加：
   - sqlite-vec（语义检索）
   - 授权系统（Keygen/LicenseSpring）

---

## 参考链接

- Tauri Start（What is Tauri, app size 等）：https://tauri.app/start/
- Tauri v2.0.0 release notes：https://tauri.app/release/tauri/v2.0.0/
- Tauri Prerequisites：https://tauri.app/start/prerequisites/

