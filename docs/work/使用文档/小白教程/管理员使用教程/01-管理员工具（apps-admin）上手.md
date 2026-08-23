# 管理员工具（apps/admin）上手

## 1) 准备

- 管理员密钥文件（实体文件）：
  - 开发模式默认读取：`secrets/admin.secrets.local.json`
  - 文件内需要包含：`licenseBackend.baseUrl` + `licenseBackend.adminApiKey`

## 2) 启动

```bash
npm -C apps/admin run tauri dev
```

## 3) 后端可达性测试（重要）

1. 打开管理员工具后，找到「后端可达性（产品化）」面板
2. baseUrl 可留空（会使用 secrets 中的默认值）
3. 如果你当前网络直连 `*.workers.dev` 不稳定：
   - 在 proxyUrl 一栏点击「HTTP 7890」
4. 点击「测试」
   - 期望看到：`可达`，并且状态灯为绿色

## 4) 模拟一笔“已付款订单”（用于联调/测试）

1. 找到「模拟“已付款订单”（联调用）」面板
2. 填写 email（可选，但建议填；可用于领取时校验）
3. 点击「创建」
4. 记下输出的：
   - `provider=manual`
   - `orderId=...`

## 5) 让用户领取 License Key

把 `provider=manual` 和 `orderId` 发给用户，让他在桌面端「授权」页里填写并点击「领取并保存」。

## 6) 常见问题

- 测试按钮报 “不可达 / 请求失败”：
  - 先点「HTTP 7890」再测（或手动填 `http://127.0.0.1:7890`）
  - 仍失败再检查：本机代理是否真的在监听 7890

