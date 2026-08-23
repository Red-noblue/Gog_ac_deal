# Flutter（桌面与移动）入门与工程化（给“全平台检索工具”用）

本篇目标：让你理解 Flutter 的基本形态、为什么它适合“未来可能上手机”的路线，以及做本地检索工具时要注意什么。

---

## 1) Flutter 是什么（用一句话理解）

Flutter 是 Google 的跨平台 UI 框架，你用同一套 Dart 代码，可以构建桌面应用（Windows/macOS/Linux）以及移动端（Android/iOS）。官方文档里有“Desktop support for Flutter”专门章节。  
参考：
- https://docs.flutter.dev/platform-integration/desktop

---

## 2) 你做这个项目，Flutter 的优势在哪里？

对你的项目来说，Flutter 的最大优势是：

1) **未来上手机更顺**
- 如果你后续真的想把“检索工具”做成手机可用（不一定一开始就做），Flutter 是迁移成本最低的路线之一。

2) UI 一致性强
- Flutter 自己绘制 UI，不依赖系统 WebView，所以跨平台体验更一致。

3) 桌面端是官方支持方向
- Windows/macOS/Linux 都有官方文档与构建流程。  
  参考：https://docs.flutter.dev/platform-integration/desktop

---

## 3) Flutter 做“本地检索工具”的典型架构

建议按分层设计：

1) 数据层（本地）
- SQLite：存账号、标题、分享链接、创建时间、标签、备注、（可选）摘要
- FTS5：标题/备注的模糊检索
- sqlite-vec：语义检索（向量）

2) 业务层
- 导入 JSON（你现在导出的 `gemini-public-links.*.json`）
- 去重策略（按 share_url 去重；同标题不同链接也保留）
- 复检/补齐策略（可选）

3) UI 层
- 搜索框：支持关键词 + 筛选
- 结果列表：标题、时间、账号、标签
- 详情页：一键打开 share 链接、复制链接、写备注/标签

---

## 4) 付费版/授权的落点（和 Flutter 无关，但和产品有关）

你提的要求是：“高级版需要一段时间联网一次，且一个账号最多 3 台设备长期使用/同时使用”。  
这部分建议放到“服务端授权系统”里（Keygen 或 LicenseSpring），Flutter 只是作为客户端调用 API。参考：

- `07-授权与设备限制-Keygen-机器激活与周期性联网.md`
- `08-授权与设备限制-LicenseSpring-设备指纹与离线授权.md`

---

## 5) Flutter vs Tauri：你可以怎么决定？

如果你对“未来上手机”非常在意，且愿意投入学习 Dart/Flutter：
- Flutter 更合适（长线最省）

如果你更想快速做一个桌面 MVP，且希望本地能力（加密/数据库/索引）更靠近系统层：
- Tauri 更合适（短线更快）

你也可以先做一个纯“本地 CLI + SQLite”的 MVP（你已经有 `gemini_links_db.py`），再决定 UI 技术栈。

---

## 参考链接

- Flutter Desktop support（官方文档）：https://docs.flutter.dev/platform-integration/desktop

