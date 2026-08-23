# 管理员登陆（Wrangler / Cloudflare）

本项目的管理员工具（`apps/admin`）在执行 **“备份 / 迁移”** 时，会调用本机 `wrangler d1 export --remote` 去导出远端 D1 数据库。  
因此需要在这台机器上完成 `wrangler` 登录（OAuth Token）。

---

## 0. 先判断：其实可能已经登录了

先执行：

```bash
npm -C apps/backend exec -- wrangler whoami
```

如果看到类似输出（示例）：

```
You are logged in with an OAuth Token, associated with the email ...
Token Permissions: ... d1 (write) ...
```

说明 **已经登录成功**，可以直接跳过 `wrangler login`，继续测试管理员工具的“备份 / 迁移”。

---

## 1. 常见报错：浏览器提示 localhost 拒绝连接（ERR_CONNECTION_REFUSED）

现象：
- 运行 `wrangler login` 后浏览器被打开
- 最后浏览器页面提示：
  - “无法访问此网站”
  - “localhost 拒绝了我们的连接请求”
  - `ERR_CONNECTION_REFUSED`

原因（核心）：
`wrangler login` 会在本机启动一个临时回调服务（默认 `http://localhost:8976/...`），浏览器需要回跳到该地址完成 OAuth。
当回调端口无法访问/被代理劫持/在不同机器上执行时，就会出现 `ERR_CONNECTION_REFUSED`。

---

## 2. 修复方式（按顺序尝试）

### A) 强制回调使用 IPv4（最常用）

```bash
npm -C apps/backend exec -- wrangler login --callback-host 127.0.0.1
```

### B) 换一个回调端口（避免端口冲突/被拦截）

```bash
npm -C apps/backend exec -- wrangler login --callback-host 127.0.0.1 --callback-port 8977
```

### C) 代理/系统设置导致 localhost 不可达

如果你开启了系统代理（例如 7890），请确认：
- 代理设置里 **绕过**：`localhost, 127.0.0.1, ::1`
- 或临时关闭系统代理完成一次登录，再恢复

> 注意：`wrangler` 登录的回调是 **本机环回地址**，不应该走代理。

### D) 你在远端/SSH 机器跑了 login（浏览器在另一台机器）

这种情况会必然失败：
- `wrangler` 在远端启动回调服务
- 但浏览器在本机打开登录页并回跳 `localhost:8976`
- 结果回跳到的是 **本机** 的 8976（当然会拒绝）

解决：
- 在 **有浏览器的那台机器** 上执行 `wrangler login`
- 或使用端口转发把 8976 转回运行 `wrangler` 的机器（不推荐，易出错）

---

## 3. 与本项目的关系（你需要什么时候关心它）

需要 `wrangler` 登录的场景：
- 管理员工具里的“备份 / 迁移”（导出 D1 SQL）
- 手动执行：`wrangler d1 export/execute/migrations ... --remote`

不需要 `wrangler` 登录的场景：
- 管理员工具的后端可达性测试（`/health`）
- 支付/订单/退款申请队列/License 测试（这些走 HTTP API + `ADMIN_API_KEY`）

