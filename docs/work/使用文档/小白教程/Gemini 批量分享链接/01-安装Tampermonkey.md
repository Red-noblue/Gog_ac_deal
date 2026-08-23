# 01 - 安装 Tampermonkey（Chrome）

目标：把 Tampermonkey 装好，并确保它“允许在 gemini.google.com 运行脚本”。

## 1. 打开官网并安装

1) 打开官网：`https://www.tampermonkey.net/index.php?ext=dhdg&updated=true&version=5.4.1`
2) 点击对应浏览器的安装入口（Chrome 通常会跳转到 Chrome Web Store）
3) 安装完成后，把 Tampermonkey 图标固定到浏览器工具栏（方便后续操作）

截图位：`images/01-01-官网入口.png`

## 2. 重要：设置 Tampermonkey 的站点权限（否则脚本可能不运行）

在 Chrome：

1) 打开 `chrome://extensions/`
2) 找到 Tampermonkey → 点「详情」
3) 找到「网站访问权限 / Site access」
4) 选择其一：
   - 推荐：允许在所有网站运行（On all sites）
   - 或：只允许在特定网站运行，并把 `https://gemini.google.com/*` 加进去

截图位：
- `images/01-02-扩展详情.png`
- `images/01-03-站点权限.png`

## 2.5 重要（Chrome 常见坑）：开启「允许运行用户脚本」

在 Chrome 扩展详情页里（同上：`chrome://extensions/` → Tampermonkey → 详情），找到并开启：

- `允许运行用户脚本`
  - 这是 Chrome 对“用户脚本运行”的额外开关，不开启的话，即使 Tampermonkey 里显示脚本已安装，也可能在网页上完全不生效（你就看不到右上角面板）。

可选（一般不必开，但你已经开了也没问题）：

- `允许访问文件网址`

截图位：`images/01-03b-允许运行用户脚本.png`

## 3. 验证安装成功

打开 `https://gemini.google.com/app`，你应当能在浏览器工具栏看到 Tampermonkey 图标（可点击）。

如果图标不见：
- 点浏览器右上角“拼图”图标（扩展列表）→ 找到 Tampermonkey → 固定到工具栏

截图位：`images/01-04-固定扩展.png`
