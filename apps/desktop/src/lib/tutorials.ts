// 本模块集中维护桌面端本地教程、标注位置和帮助中心导航事件。
export type TutorialId = "search" | "import" | "assistant" | "layout" | "network" | "vector" | "license" | "trash";

export type TutorialMarker = {
  x: number;
  y: number;
  label?: string;
  kind?: "label" | "box" | "highlight" | "focus";
  width?: number;
  height?: number;
  color?: string;
};

export type TutorialMedia = {
  type: "image" | "gif" | "video";
  src: string;
  poster?: string;
  alt: string;
  caption?: string;
  markers?: TutorialMarker[];
};

export type Tutorial = {
  id: TutorialId;
  category: string;
  title: string;
  summary: string;
  imageSrc: string;
  animationSrc?: string;
  imageAlt: string;
  markers: TutorialMarker[];
  steps: string[];
  media?: TutorialMedia[];
};

export const TUTORIALS: Tutorial[] = [
  {
    id: "import",
    category: "开始使用",
    title: "导入第一个链接库",
    summary: "选择目标库和 JSON/CSV 文件，把 Gemini 分享链接加入本地库。",
    imageSrc: "/tutorials/import.png",
    imageAlt: "导入页面操作位置",
    markers: [
      { x: 24, y: 36, label: "1 选择文件" },
      { x: 16, y: 41, label: "2 导入到库" },
    ],
    steps: ["先创建或选中一个链接库。", "选择从 Gemini 导出的 JSON/CSV 文件。", "点击“导入到库”，等待完成提示。"],
  },
  {
    id: "search",
    category: "开始使用",
    title: "搜索并查看对话",
    summary: "输入关键词后搜索，选中结果即可查看完整详情。",
    imageSrc: "/tutorials/search.png",
    imageAlt: "搜索与详情页面操作位置",
    markers: [
      { x: 58, y: 4, label: "1 输入关键词" },
      { x: 45, y: 16, label: "2 选择结果" },
      { x: 75, y: 10, label: "3 查看详情" },
    ],
    steps: ["确认左侧已勾选需要检索的库。", "输入标题、标签或备注关键词并搜索。", "点击中间结果，在右侧查看详情和后续操作。"],
  },
  {
    id: "assistant",
    category: "智能工具",
    title: "使用 AI 助手检索",
    summary: "选择检索库和模型，用自然语言查找曾经保存的对话。",
    imageSrc: "/tutorials/assistant.png",
    imageAlt: "AI 助手操作位置",
    markers: [
      { x: 17, y: 15, label: "1 选择库" },
      { x: 53, y: 87, label: "2 输入问题" },
      { x: 67, y: 91, label: "3 发送" },
    ],
    steps: ["在左侧勾选一个或多个链接库。", "确认 AI Provider 可用。", "输入你记得的内容并发送，右侧会列出引用结果。"],
  },
  {
    id: "layout",
    category: "个性化",
    title: "调整工作区布局",
    summary: "在宽窗口中拖动分隔线，调整库、结果和详情区域。",
    imageSrc: "/tutorials/layout.png",
    animationSrc: "/tutorials/layout.gif",
    imageAlt: "工作区布局调整位置",
    markers: [
      { x: 35, y: 48, label: "1 拖动库分隔线" },
      { x: 66, y: 48, label: "2 拖动结果分隔线" },
      { x: 97, y: 3, label: "3 完成" },
    ],
    steps: ["从“我的 > 布局与显示”进入布局调整模式。", "拖动两条竖向分隔线调整面板宽度。", "点击“完成”，布局会自动保存在当前设备。"],
    media: [
      {
        type: "image",
        src: "/tutorials/layout.png",
        alt: "工作区布局调整位置",
        caption: "先确认两条面板分隔线的位置。",
        markers: [
          { x: 31, y: 44, label: "1 拖动库分隔线", kind: "focus", width: 8, height: 14 },
          { x: 62, y: 44, label: "2 拖动结果分隔线", kind: "focus", width: 8, height: 14 },
        ],
      },
      {
        type: "gif",
        src: "/tutorials/layout.gif",
        alt: "拖动分隔线的动态演示",
        caption: "拖动分隔线后，详情区会自动填充剩余空间。",
      },
    ],
  },
  {
    id: "network",
    category: "配置",
    title: "配置网络与代理",
    summary: "为下载、向量服务和 AI 请求分别选择网络策略。",
    imageSrc: "/tutorials/network.png",
    imageAlt: "网络代理配置页面",
    markers: [
      { x: 52, y: 19, label: "1 选择 Profile" },
      { x: 17, y: 45, label: "2 测试连接" },
      { x: 94, y: 4, label: "3 保存" },
    ],
    steps: ["先选择或新增一个网络 Profile。", "为需要的模块选择 Profile 并测试。", "确认测试成功后保存配置。"],
  },
  {
    id: "vector",
    category: "配置",
    title: "启用语义检索",
    summary: "配置 Qdrant 和 Embedding Provider，然后为链接库构建索引。",
    imageSrc: "/tutorials/vector.png",
    imageAlt: "向量设置页面",
    markers: [
      { x: 10, y: 17, label: "1 选择模式" },
      { x: 12, y: 47, label: "2 选择模型" },
      { x: 90, y: 91, label: "3 重建索引" },
    ],
    steps: ["选择本地托管或远程 Qdrant。", "选择可用的 Embedding Provider。", "保存后选择链接库并重建语义索引。"],
    media: [
      {
        type: "image",
        src: "/tutorials/vector-qdrant.png",
        alt: "Qdrant 向量数据库设置",
        caption: "先决定使用本地 Qdrant，还是填写远程 Qdrant 地址和 API Key。",
        markers: [
          { x: 2, y: 24, label: "1 选择本地或远程", kind: "highlight", width: 96, height: 20 },
          { x: 2, y: 44, label: "2 填写连接配置", kind: "focus", width: 96, height: 38 },
        ],
      },
      {
        type: "image",
        src: "/tutorials/vector-embedding.png",
        alt: "Embedding 向量模型设置",
        caption: "Embedding 模型把文本转换成向量，选择后保存并刷新状态。",
        markers: [
          { x: 2, y: 27, label: "1 选择提供方", kind: "highlight", width: 96, height: 31 },
          { x: 2, y: 61, label: "2 保存并刷新状态", kind: "focus", width: 96, height: 17 },
        ],
      },
      {
        type: "image",
        src: "/tutorials/vector-ai-keys-bigmodel.png",
        alt: "BigModel AI Key 配置",
        caption: "需要填写 BigModel 或 Gemini Key 时，从向量页面打开 AI 服务与密钥。",
        markers: [{ x: 2, y: 36, label: "服务地址与 API Key", kind: "box", width: 96, height: 58 }],
      },
      {
        type: "image",
        src: "/tutorials/vector-ai-keys-gemini.png",
        alt: "Gemini AI Key 配置",
        caption: "不同 Provider 分开保存地址、Key 和默认模型，便于后续切换。",
        markers: [{ x: 2, y: 36, label: "Gemini 配置", kind: "box", width: 96, height: 58 }],
      },
    ],
  },
  {
    id: "license",
    category: "账户",
    title: "授权与设备管理",
    summary: "配置授权服务、绑定 License，并查看当前设备槽位。",
    imageSrc: "/tutorials/license.png",
    imageAlt: "授权页面操作位置",
    markers: [
      { x: 27, y: 21, label: "1 填写 License" },
      { x: 13, y: 29, label: "2 刷新授权" },
      { x: 78, y: 77, label: "3 查看槽位" },
    ],
    steps: ["填写后端地址和 License Key。", "保存并刷新授权状态。", "检查有效期和已绑定设备槽位。"],
    media: [
      {
        type: "image",
        src: "/tutorials/license-payment.png",
        alt: "授权购买页面",
        caption: "普通用户优先使用应用内二维码支付，不需要手动填写订单号。",
        markers: [
          { x: 2, y: 35, label: "1 选择套餐和支付方式", kind: "highlight", width: 96, height: 18 },
          { x: 2, y: 56, label: "2 填写购买邮箱", kind: "focus", width: 96, height: 18 },
        ],
      },
      {
        type: "image",
        src: "/tutorials/license-payment-qrcode.png",
        alt: "授权支付二维码",
        caption: "点击生成二维码后扫码付款，订单状态会显示在同一面板中。",
        markers: [{ x: 2, y: 44, label: "扫码付款并刷新订单", kind: "box", width: 52, height: 42 }],
      },
      {
        type: "gif",
        src: "/tutorials/license-payment.gif",
        alt: "授权支付流程动态演示",
        caption: "动态演示：生成二维码、查看订单，再展开高级领取入口。",
      },
      {
        type: "video",
        src: "/tutorials/license-payment.mp4",
        poster: "/tutorials/license-payment-qrcode.png",
        alt: "授权支付流程视频演示",
        caption: "视频版本适合逐帧确认支付状态和订单字段。",
      },
      {
        type: "image",
        src: "/tutorials/license-payment-advanced.png",
        alt: "授权高级订单领取设置",
        caption: "高级入口用于人工订单、旧支付链接或异常领取；provider 只能选择后台提供的渠道。",
        markers: [
          { x: 2, y: 72, label: "1 展开高级入口", kind: "highlight", width: 96, height: 4.5 },
          { x: 2, y: 87, label: "2 选择订单渠道", kind: "box", width: 96, height: 5 },
          { x: 2, y: 93, label: "3 填写订单号后领取", kind: "focus", width: 96, height: 5 },
        ],
      },
    ],
  },
  {
    id: "trash",
    category: "数据管理",
    title: "使用回收站",
    summary: "恢复误删的链接库，或永久清理不再需要的数据。",
    imageSrc: "/tutorials/trash.png",
    imageAlt: "回收站页面操作位置",
    markers: [
      { x: 80, y: 18, label: "1 刷新" },
      { x: 75, y: 32, label: "2 还原" },
    ],
    steps: ["删除的链接库会先进入回收站。", "选择条目并点击“还原”恢复。", "永久删除前请确认数据不再需要。"],
  },
];

export function getTutorial(id: TutorialId): Tutorial {
  return TUTORIALS.find((item) => item.id === id) ?? TUTORIALS[0];
}

export function getTutorialMedia(tutorial: Tutorial): TutorialMedia[] {
  if (tutorial.media?.length) return tutorial.media;
  const media: TutorialMedia[] = [
    {
      type: "image",
      src: tutorial.imageSrc,
      alt: tutorial.imageAlt,
      markers: tutorial.markers,
    },
  ];
  if (tutorial.animationSrc) {
    media.push({ type: "gif", src: tutorial.animationSrc, alt: `${tutorial.title}动态演示` });
  }
  return media;
}

export function openHelpTopic(id: TutorialId) {
  window.dispatchEvent(new CustomEvent("zys:open-help", { detail: { tutorialId: id } }));
}
