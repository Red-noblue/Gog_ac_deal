# Keygen：机器激活、设备指纹、周期性联网（给“付费高级版”用）

本篇目标：把你想要的商业规则落到可实施的授权模型：

- 高级版收费
- 一个账号最多 3 台设备长期使用/同时使用（你可定义“激活”/“在线”）
- 必须“隔一段时间联网一次”（周期性验证/续期）

Keygen 是比较成熟的一类“授权/激活 API 服务”，适合做成：客户端 + 你自己的授权服务端。

---

## 1) 核心概念：机器（Machine）与设备指纹（Fingerprint）

Keygen 的机器对象通常包含 `fingerprint` 字段（设备指纹）。  
参考：
- https://keygen.sh/docs/api/machines/

在商业逻辑上，你可以把“一个设备 = 一个 fingerprint = 一台机器”。

---

## 2) “最多 3 台设备”怎么做？

Keygen 的 policy 里有 `maxMachines`（最大可激活机器数）字段。  
参考：
- https://keygen.sh/docs/api/policies/

你可以为“高级版”设置 policy：
- `maxMachines = 3`

这样：
- 第 4 台设备尝试激活时，会被服务端拒绝（或要求先解绑一台）

---

## 3) “必须隔一段时间联网一次”怎么做？

Keygen policy 里有 `checkInInterval`（以及类似心跳/在线相关的字段）。  
参考：
- https://keygen.sh/docs/api/policies/

典型做法：
- 客户端每隔 N 天调用一次“验证/续期”接口
- 如果超过 N 天没有 check-in，则认为“离线过期”，限制高级功能（但不影响免费功能）

---

## 4) 实现路线：不要把“管理员 token”塞进客户端

Keygen 的机器激活文档明确提醒：
- **不要把 product token / admin token / your secret keys 放到客户端**
- 应该通过你自己的服务端进行激活/验证

参考：
- https://keygen.sh/docs/activating-machines/

这条对“防破解”非常关键：
- 客户端反编译拿不到你的管理密钥
- 设备数限制、周期性联网验证都由服务端控制

---

## 5) 一个推荐的“付费版授权流程”（高层流程）

### 首次激活
1) 用户登录你的账号体系（或输入 License Key）
2) 客户端生成 fingerprint（设备指纹）
3) 客户端请求你的服务端 `/activate`
4) 你的服务端调用 Keygen API：创建/激活 machine（并检查 maxMachines）
5) 服务端返回给客户端一个短期 token（或你的 session）

### 周期性联网
1) 客户端定期请求你的服务端 `/validate`
2) 服务端向 Keygen 校验授权状态与 check-in 规则
3) 返回“允许高级功能”或“只允许基础功能”

---

## 6) 离线需求怎么处理？

你说“高级版必须一段时间联网一次”——这非常适合“短期离线可用、长期需联网续期”的模式：

- 本地缓存授权状态（带过期时间）
- 过期后必须联网刷新，否则降级为免费版能力

Keygen 也有“offline licensing”的文档入口（用于更严格的离线授权场景）。  
参考：
- https://keygen.sh/docs/offline-licensing/

---

## 参考链接

- Activating machines：https://keygen.sh/docs/activating-machines/
- Machines API（fingerprint 等字段）：https://keygen.sh/docs/api/machines/
- Policies API（maxMachines / checkInInterval）：https://keygen.sh/docs/api/policies/
- Offline licensing：https://keygen.sh/docs/offline-licensing/

