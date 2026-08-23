# BigModel 对话模型 API 用法（调研 + 本项目约定）

更新时间：2026-02-03

## 1) 最小调用（HTTP）

要点：
- Endpoint（对话）：`POST https://open.bigmodel.cn/api/paas/v4/chat/completions`
- 认证：`Authorization: Bearer <YOUR_BIGMODEL_API_KEY>`
- 参数：`model` + `messages`

示例（cURL）：

```bash
curl --request POST \
  --url https://open.bigmodel.cn/api/paas/v4/chat/completions \
  --header 'Content-Type: application/json' \
  --header "Authorization: Bearer $ZHIPUAI_API_KEY" \
  --data '{
    "model": "glm-4.7-flash",
    "messages": [
      { "role": "user", "content": "用 120 字总结：为什么需要把长对话做摘要再做向量检索？" }
    ]
  }'
```

## 2) 本项目推荐的返回格式（方便自动化）

为了方便“程序自动检查字数 + 失败重试 + 落库”，建议让模型输出结构化 JSON（文本中只包含 JSON）。

示例（让模型返回一个 JSON 对象）：

```json
{
  "one_liner": "（<=120字）",
  "digest": "（<=1000字）",
  "keywords": ["关键词1", "关键词2", "关键词3"]
}
```

程序侧流程建议：
- 先尝试 parse JSON
- 校验长度/字段存在
- 若不满足：进行一次“再压缩”重试
- 最终兜底：硬性截断（避免流程卡死）

## 3) 选择模型建议（与本项目关系）

摘要/提取优先用免费文本模型：
- `glm-4.7-flash`：适合超长正文，尤其是“分块→合并→再压缩”
- `glm-4-flash-250414`：也可用，但输出上限更低

## 4) 上下文限制（如何理解）

上下文窗口（例如 200K）通常指：
- 输入所有 messages 的 token 总和
- + 本次输出 token

因此即使模型上下文很大，也建议：
- 优先用“分块摘要”（降低每次输入体积）
- 强制输出短（<=1000字/<=120字）

## 参考链接（官方）

- API 调用（对话模型）：https://docs.bigmodel.cn/cn/guide/api/chatglm
- 免费模型（GLM-4.7-Flash，含示例）：https://docs.bigmodel.cn/cn/guide/models/free/glm-4.7-flash
