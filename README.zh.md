# Gemini 公开分享链接工具（个人账号）

本项目用于：在 `https://gemini.google.com/app` 批量为历史对话生成 “public share link”（公开分享链接），再从 `https://gemini.google.com/sharing` 批量导出 `对话标题 + 分享链接`，并导入到本地可检索的库（SQLite / 桌面端）中，方便你跨多个个人账号快速检索与复用。

重要说明：Gemini 的 `/sharing` 页面写明：公开链接仅在该对话仍保留在 Gemini Apps Activity 中时可用；若对话任意部分被删除，对应公开链接也会失效。因此请把它理解为“长期可用”，但不保证永久。

## 仓库包含什么

1）浏览器端自动化（Tampermonkey 用户脚本）
- `userscripts/gemini_bulk_share.user.js`
  - 在 `https://gemini.google.com/app`：批量触发“Share conversation / 分享对话”，为对话生成公开链接。
  - 在 `https://gemini.google.com/sharing`：自动滚动加载并导出公开链接清单 JSON/CSV。
- `userscripts/gemini_bulk_import.user.js`
  - 在 `https://gemini.google.com/share/*`：批量点击 “Continue this chat”，把共享对话导入到“当前已登录”的目标 Gemini 账号（建议用独立浏览器 Profile 登录目标账号）。

2）本地数据库导入/检索（Python 命令行）
- `scripts/gemini_links_db.py`
  - 将导出的 JSON/CSV 增量导入 SQLite（按 `url` 去重/更新）。
  - 支持按子串搜索（title/url）与查看账号列表。

3）桌面端应用（Tauri v2 + React）
- `apps/desktop`
  - 导入 JSON/CSV 到本地 SQLite 库。
  - 使用 SQLite FTS5 做本地全文检索（title/notes/tags），支持备注/标签/收藏。
  - 支持多库管理（一个库=一个 SQLite 文件），可选跨库检索。

小白教程（中文）：`docs/work/使用文档/小白教程/README.md`
技术调研/工程化笔记（中文）：`docs/work/使用文档/调研技术/README.md`

## 环境依赖

- 浏览器端自动化：Chrome/Edge 等浏览器 + Tampermonkey
- Python CLI：Python 3
- 桌面端（开发/打包）：Node.js + npm、Rust 工具链，以及 Tauri 所需的系统依赖

## 推荐流程（每个账号跑一遍）

对每个 Gemini 个人账号重复以下步骤：

1. 登录并打开 `https://gemini.google.com/app`
2. 安装 Tampermonkey，新建脚本，把 `userscripts/gemini_bulk_share.user.js` 全部内容粘贴进去并保存
3. 刷新页面；右上角应出现面板 “Gemini 批量分享”
4. 点击 “设置账号标签”（建议填邮箱/昵称，用于区分多个账号）
5. 点击 “开始批量分享”，并保持该标签页在前台直到结束
6. 打开 `https://gemini.google.com/sharing`，点击 “导出 JSON”（或 “导出 CSV”）
   - 脚本会先自动滚动加载更多条目（200+ 时需要等待一会儿）

随后在本地导入与检索（两种方式任选其一）：

### 方式 A：Python CLI + SQLite

```bash
python3 scripts/gemini_links_db.py init --db data/gemini_links.sqlite3
python3 scripts/gemini_links_db.py import --db data/gemini_links.sqlite3 --file /path/to/export.json
python3 scripts/gemini_links_db.py search --db data/gemini_links.sqlite3 --q "NuScenes"
python3 scripts/gemini_links_db.py accounts --db data/gemini_links.sqlite3
```

### 方式 B：桌面端 App

开发模式运行：

```bash
npm -C apps/desktop install
npm -C apps/desktop run tauri dev
```

然后在 App 界面里导入 JSON/CSV 并进行本地检索。

## 导出数据格式（/sharing）

导出的 JSON/CSV 至少包含：

- `account`：账号标签（面板里设置）
- `title`：对话标题
- `url`：`https://gemini.google.com/share/...`
- `created_text`：Gemini 页面显示的 “Created ...” 行（尽力抓取）
- `scraped_at`：导出时间

## 限制与注意事项

- 链接不保证永久（依赖 Apps Activity 保留策略与 Google 后续政策变化）。
- 这是 UI 自动化：Gemini 的 DOM/文案变化会导致选择器失效；运行时请尽量保持标签页在前台。
- “同一对话是否能生成多个分享链接”取决于 Gemini 当前产品策略，请自行验证。

## README 随项目更新的约定

本仓库维护两份完整 README：

- `README.zh.md`（中文）
- `README.en.md`（English）

当你修改功能、UI 文案、路径、命令、或新增/删除组件时，请同时更新两份 README，保证中英文内容一致（避免“文档落后于代码”）。
