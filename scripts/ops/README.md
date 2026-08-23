# 运维脚本（付费授权后端）

本目录用于“单主后端 + 备份 + 可迁移”：

- 主后端：`apps/backend`（Cloudflare Workers + D1）
- 备份：用 `wrangler d1 export` 导出 SQL
- 迁移：导出的 SQL 可用于恢复到新 D1，或导入到其他 SQLite 兼容服务（如 Turso）

## 备份（远端 D1）

```bash
bash scripts/ops/d1_backup_remote.sh gemini_public_links
```

默认输出到 `data/backups/`（如不存在会自动创建）。

## 每 7 天远端备份（可选离线复制）

```bash
# 只做远端备份
bash scripts/ops/backup_weekly_remote.sh gemini_public_links

# 同时复制到离线目录（例如外接硬盘）
OFFLINE_DIR="/Volumes/YourDisk/zys-backups" bash scripts/ops/backup_weekly_remote.sh gemini_public_links
```

> `OFFLINE_DIR` 需要是已存在的目录（脚本不会自动创建，避免误创建挂载点）。

## 备份（本地 D1 / wrangler dev）

```bash
bash scripts/ops/d1_backup_local.sh gemini_public_links
```

## 生成并落盘保存密钥（实体文件）

```bash
# 只生成并写入本地文件（+ 可选写 .dev.vars）
bash scripts/ops/cf_rotate_backend_secrets.sh --no-sync --write-dev-vars

# 网络畅通时，生成并同步写入 Cloudflare secrets
bash scripts/ops/cf_rotate_backend_secrets.sh --sync
```

## 从实体文件恢复/同步 secrets（不旋转）

```bash
bash scripts/ops/cf_sync_backend_secrets_from_file.sh data/secrets/cf-backend-secrets-YYYYMMDD-HHMMSS.json --write-dev-vars
```

## 冒烟测试（本地）

```bash
bash scripts/ops/smoke_backend_local.sh
```

## 冒烟测试（远端 Worker，但通过本机代理访问）

当你的网络无法直连 `*.workers.dev`（超时）时，可以用本机代理来验证生产后端是否正常（推荐 socks5h，让代理解析域名）：

```bash
bash scripts/ops/smoke_backend_remote_via_http_proxy.sh
```

默认脚本使用：`socks5h://127.0.0.1:7891`（如 Clash/Shadowrocket 等通常会同时提供 HTTP(7890) + SOCKS(7891) 端口）。

该冒烟测试会覆盖：
- `/health`/核心授权流程（grant-pro、slots、bind、checkin）
- `/.well-known/jwks.json`（离线验签公钥）
- `mock-paid-order -> payment/claim`（最小支付领取闭环）

## 发放 Pro（管理员接口）

```bash
bash scripts/ops/grant_pro.sh --base-url https://xxx.workers.dev --license-key "YOUR-LICENSE-KEY" --email "a@b.com" --days 365
```

如果需要走本机代理（例如 `127.0.0.1:7890`）：

```bash
PROXY_URL="http://127.0.0.1:7890" bash scripts/ops/grant_pro.sh --base-url https://xxx.workers.dev --license-key "YOUR-LICENSE-KEY"
```

## 付款 -> 领取（测试用：模拟订单）

```bash
# 1) 管理员创建一条“已付款订单”（仅用于联调）
bash scripts/ops/mock_paid_order.sh --email you@x.com --days 365

# 2) 在桌面端“授权/Pro”页面里填写：provider=manual + orderId，然后点“领取并保存”
```

## 校验备份（可选）

```bash
python3 scripts/ops/verify_backup_sql.py data/backups/xxx.sql
```

## 恢复 / 迁移（闭环）

推荐做法：**新建 D1 + 导入备份 + 切换绑定**（安全，不覆盖旧库）：

```bash
# 1) 新建并恢复到新库
bash scripts/ops/d1_create_from_backup.sh gemini_public_links_new data/backups/xxx.sql --update-config

# 2) 部署 Worker，让线上指向新库
npm -C apps/backend exec -- wrangler deploy
```

如果你必须覆盖现有远端库（危险）：

```bash
bash scripts/ops/d1_restore_remote_from_sql.sh gemini_public_links data/backups/xxx.sql --force
```

## （可选）只新增 PAYMENT_CLAIM_SECRET（不旋转其他 key）

```bash
# 生成新的 secrets 文件（保留 ADMIN/TICKET），并同步到 Cloudflare
bash scripts/ops/cf_add_payment_claim_secret.sh --sync --write-dev-vars
```

## 导出 Admin 工具的最小 secrets（可选）

`apps/admin` 只需要 `ADMIN_API_KEY + baseUrl`。为了避免把 `TICKET_PRIVATE_JWK` 放在 admin 工具的 secrets 文件里，可以从最新备份导出最小文件：

```bash
bash scripts/ops/export_admin_secrets.sh
```

默认输出：`secrets/admin.secrets.local.json`（已被 `.gitignore` 排除）。
