// ==UserScript==
// @name         Gemini 批量导入对话（Continue this chat）
// @namespace    https://local.tools/
// @version      0.1.1
// @description  从 share 链接批量点击“Continue this chat”，把对话导入到当前登录的 Gemini 账号（个人账号）。
// @match        https://gemini.google.com/app*
// @match        https://gemini.google.com/share/*
// @run-at       document-idle
// ==/UserScript==

/*
  说明（重要）：
  1) 这是 UI 自动化（Tampermonkey）。Gemini DOM/文案可能变化导致选择器失效。
  2) 该脚本无法“切换 Google 账号”。请使用独立浏览器 Profile 登录到目标账号后再跑。
  3) 导入机制基于 share 落地页按钮：button[data-test-id="continue-bard"]（Continue this chat）。
  4) 输入文件建议直接复用导出格式（与 userscripts/gemini_bulk_share.user.js 的 /sharing 导出一致）：
     {
       kind: "gemini_public_links_export",
       version: 1,
       account: "...",
       scraped_at: "...",
       items: [{ title, url, created_text, scraped_at, account, raw_text }]
     }
     你可以“选择性输出”一个同格式但 items 更少的 JSON，用于导入子集。
*/

(function () {
  "use strict";

  // eslint-disable-next-line no-console
  console.log("[GeminiBulkImport] userscript loaded:", location.href);

  const STORAGE_KEY = "__gemini_bulk_import_v1";

  const CFG = {
    uiPollIntervalMs: 200,

    // share 页：等待 Continue 按钮出现的超时
    continueBtnTimeoutMs: 45_000,
    // 点击 Continue 后：等待跳转到 /app 或出现可识别的“已继续”信号
    afterClickTimeoutMs: 90_000,

    // 每条之间的冷却（ms）。可适当加大，降低风控风险。
    betweenItemsMinDelayMs: 900,
    betweenItemsMaxJitterMs: 1200,

    // 连续失败过多时自动暂停（避免一直撞风控/异常状态）
    maxConsecutiveFails: 8,

    // 允许的最大条目数（安全阈值）
    maxItemsPerQueue: 5000,
  };

  const state = {
    logLines: [],
  };

  function nowIso() {
    return new Date().toISOString();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function jitterDelay() {
    const base = CFG.betweenItemsMinDelayMs;
    const jit = Math.floor(Math.random() * Math.max(0, CFG.betweenItemsMaxJitterMs));
    return base + jit;
  }

  function normalizeText(s) {
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  async function waitFor(fn, { timeoutMs, intervalMs } = {}) {
    const timeout = timeoutMs ?? 5000;
    const interval = intervalMs ?? 200;
    const start = Date.now();
    while (Date.now() - start <= timeout) {
      const v = fn();
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function safeJsonParse(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function defaultStore() {
    return {
      version: 1,
      // 目标账号标签（用于区分不同导入目标；不影响实际 Google 登录账号）
      target_label: "",
      // 当前导入队列（由 JSON/CSV 加载）
      queue: {
        source_file_name: "",
        loaded_at: "",
        items: [],
        cursor: 0,
      },
      // processed[target_label][share_url] = { status, title, tries, imported_at, app_url, last_error, last_at }
      processed: {},
      run_control: {
        running: false,
        started_at: "",
        last_nav_at: "",
        consecutive_fails: 0,
      },
      ui: {
        collapsed: false,
        // Persist logs across SPA navigations (/share -> /app -> /share ...).
        // Keep it short to avoid localStorage bloat.
        log_lines: [],
      },
    };
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultStore();
      const v = safeJsonParse(raw);
      if (!v || typeof v !== "object") return defaultStore();
      const st = { ...defaultStore(), ...v };
      st.queue ||= defaultStore().queue;
      st.queue.items ||= [];
      st.queue.cursor = Number(st.queue.cursor || 0);
      st.processed ||= {};
      st.run_control ||= defaultStore().run_control;
      st.ui ||= defaultStore().ui;
      st.ui.log_lines ||= [];
      return st;
    } catch {
      return defaultStore();
    }
  }

  function saveStore(st) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(st));
  }

  function hydrateLogFromStore() {
    try {
      const st = loadStore();
      const lines = Array.isArray(st.ui?.log_lines) ? st.ui.log_lines : [];
      state.logLines = lines.slice(-200);
    } catch {
      state.logLines = [];
    }
  }

  function log(line) {
    const msg = `[${new Date().toLocaleTimeString()}] ${line}`;
    state.logLines.push(msg);
    if (state.logLines.length > 200) state.logLines.splice(0, state.logLines.length - 200);

    // Persist to localStorage so logs survive SPA navigations.
    try {
      const st = loadStore();
      st.ui ||= {};
      st.ui.log_lines ||= [];
      st.ui.log_lines.push(msg);
      if (st.ui.log_lines.length > 200) st.ui.log_lines.splice(0, st.ui.log_lines.length - 200);
      saveStore(st);
    } catch {
      // ignore
    }

    renderLog();
    // eslint-disable-next-line no-console
    console.log("[GeminiBulkImport]", line);
  }

  function isOnAppPage() {
    return location.pathname.startsWith("/app");
  }

  function isOnSharePage() {
    return location.pathname.startsWith("/share/");
  }

  function normalizeShareUrl(u) {
    const s = String(u || "").trim();
    if (!s) return "";
    let abs = s;
    if (abs.startsWith("gemini.google.com/share/")) abs = `https://${abs}`;
    try {
      const url = new URL(abs, location.origin);
      // 只保留 origin + pathname，去掉 query/hash，确保去重稳定。
      const p = url.pathname.replace(/\/+$/, "");
      return `${url.origin}${p}`;
    } catch {
      return s;
    }
  }

  function getTargetLabel(st) {
    const x = normalizeText(st.target_label);
    return x || "(target-unknown)";
  }

  function getProcessedMap(st, targetLabel) {
    st.processed ||= {};
    st.processed[targetLabel] ||= {};
    return st.processed[targetLabel];
  }

  function isOk(v) {
    return v && v.status === "ok";
  }

  function calcStats(st) {
    const target = getTargetLabel(st);
    const map = getProcessedMap(st, target);
    const items = Array.isArray(st.queue?.items) ? st.queue.items : [];
    const total = items.length;
    let ok = 0;
    let fail = 0;
    let pending = 0;
    for (const it of items) {
      const u = normalizeShareUrl(it.url);
      if (!u) continue;
      const v = map[u];
      if (isOk(v)) ok += 1;
      else if (v && v.status && v.status !== "pending" && v.status !== "importing") fail += 1;
      else pending += 1;
    }
    return { target, total, ok, fail, pending };
  }

  function ensurePanel() {
    const existing = document.getElementById("gemini-bulk-import-panel");
    if (existing) return existing;

    const panel = document.createElement("div");
    panel.id = "gemini-bulk-import-panel";
    panel.style.position = "fixed";
    panel.style.top = "12px";
    panel.style.right = "12px";
    panel.style.bottom = "auto";
    panel.style.left = "auto";
    panel.style.width = "340px";
    panel.style.zIndex = "2147483647";
    panel.style.background = "rgba(20, 20, 20, 0.92)";
    panel.style.color = "#fff";
    panel.style.fontSize = "12px";
    panel.style.fontFamily = "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial";
    panel.style.border = "1px solid rgba(255,255,255,0.18)";
    panel.style.borderRadius = "10px";
    panel.style.boxShadow = "0 10px 30px rgba(0,0,0,0.35)";
    panel.style.padding = "10px";

    function mkBtn(label, onClick, { small } = {}) {
      const b = document.createElement("button");
      b.textContent = label;
      b.style.padding = small ? "4px 6px" : "6px 8px";
      b.style.borderRadius = "8px";
      b.style.border = "1px solid rgba(255,255,255,0.22)";
      b.style.background = "rgba(255,255,255,0.08)";
      b.style.color = "#fff";
      b.style.cursor = "pointer";
      b.style.lineHeight = "1.2";
      b.addEventListener("click", onClick);
      return b;
    }

    const headerRow = document.createElement("div");
    headerRow.style.display = "flex";
    headerRow.style.alignItems = "center";
    headerRow.style.justifyContent = "space-between";
    headerRow.style.gap = "8px";
    headerRow.style.marginBottom = "8px";
    panel.appendChild(headerRow);

    const title = document.createElement("div");
    title.textContent = "Gemini 批量导入";
    title.style.fontWeight = "700";
    title.style.userSelect = "none";
    headerRow.appendChild(title);

    const headerBtns = document.createElement("div");
    headerBtns.style.display = "flex";
    headerBtns.style.gap = "6px";
    headerRow.appendChild(headerBtns);

    const collapseBtn = mkBtn(
      "折叠",
      () => {
        const st = loadStore();
        st.ui ||= {};
        st.ui.collapsed = st.ui.collapsed ? false : true;
        saveStore(st);
        renderCollapsed();
      },
      { small: true },
    );
    collapseBtn.id = "gemini-bulk-import-collapse-btn";
    headerBtns.appendChild(collapseBtn);

    const bodyWrap = document.createElement("div");
    bodyWrap.id = "gemini-bulk-import-body";
    panel.appendChild(bodyWrap);

    const accountLine = document.createElement("div");
    accountLine.id = "gemini-bulk-import-account";
    accountLine.style.opacity = "0.9";
    accountLine.style.marginBottom = "8px";
    bodyWrap.appendChild(accountLine);

    const fileLine = document.createElement("div");
    fileLine.style.display = "flex";
    fileLine.style.alignItems = "center";
    fileLine.style.gap = "8px";
    fileLine.style.marginBottom = "8px";
    bodyWrap.appendChild(fileLine);

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,.csv,.txt";
    fileInput.style.flex = "1";
    fileInput.style.maxWidth = "220px";
    fileInput.style.fontSize = "12px";
    fileInput.style.color = "#fff";
    fileInput.style.background = "rgba(255,255,255,0.05)";
    fileInput.style.border = "1px solid rgba(255,255,255,0.18)";
    fileInput.style.borderRadius = "8px";
    fileInput.style.padding = "6px";
    fileLine.appendChild(fileInput);

    const loadBtn = mkBtn(
      "加载文件",
      async () => {
        const f = fileInput.files && fileInput.files[0];
        if (!f) {
          alert("请先选择一个 JSON/CSV 文件。");
          return;
        }
        await loadQueueFromFile(f);
      },
      { small: true },
    );
    fileLine.appendChild(loadBtn);

    const btnRow = document.createElement("div");
    btnRow.style.display = "flex";
    btnRow.style.flexWrap = "wrap";
    btnRow.style.gap = "6px";
    btnRow.style.marginBottom = "8px";
    bodyWrap.appendChild(btnRow);

    btnRow.appendChild(
      mkBtn("设置目标账号标签", () => {
        const st = loadStore();
        const next = prompt("目标账号标签（仅用于脚本记录区分；不影响实际登录账号）：", st.target_label || "");
        if (next == null) return;
        st.target_label = next.trim();
        saveStore(st);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn("开始/续跑", async () => {
        const st = loadStore();
        if (!st.queue?.items?.length) {
          alert("请先加载导入文件（JSON/CSV）。");
          return;
        }
        if (st.queue.items.length > CFG.maxItemsPerQueue) {
          alert(`队列条目过多（${st.queue.items.length}）。请拆分后再跑（上限 ${CFG.maxItemsPerQueue}）。`);
          return;
        }
        st.run_control ||= {};
        st.run_control.running = true;
        st.run_control.started_at ||= nowIso();
        st.run_control.consecutive_fails = Number(st.run_control.consecutive_fails || 0);
        saveStore(st);
        log("开始/续跑：将自动打开 share 链接并点击 Continue this chat。");
        kickRunner("manual_start");
      }),
    );

    btnRow.appendChild(
      mkBtn("停止", () => {
        const st = loadStore();
        st.run_control ||= {};
        st.run_control.running = false;
        saveStore(st);
        log("已停止（running=false）。");
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn("重置本目标进度", () => {
        const st = loadStore();
        const target = getTargetLabel(st);
        const ok = confirm(`将清空目标「${target}」的导入进度（不会清空队列）。继续吗？`);
        if (!ok) return;
        st.processed ||= {};
        st.processed[target] = {};
        st.run_control ||= {};
        st.run_control.consecutive_fails = 0;
        st.queue ||= defaultStore().queue;
        st.queue.cursor = 0;
        saveStore(st);
        log(`已重置目标「${target}」进度。`);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn("清空队列", () => {
        const st = loadStore();
        const ok = confirm("将清空当前导入队列（items），并停止运行。继续吗？");
        if (!ok) return;
        st.queue = defaultStore().queue;
        st.run_control ||= {};
        st.run_control.running = false;
        saveStore(st);
        log("已清空队列。");
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn("导出报告", () => {
        const st = loadStore();
        const target = getTargetLabel(st);
        const map = getProcessedMap(st, target);
        const items = Array.isArray(st.queue?.items) ? st.queue.items : [];
        const reportItems = items.map((it) => {
          const u = normalizeShareUrl(it.url);
          const v = map[u] || {};
          return {
            title: it.title || "",
            url: u,
            created_text: it.created_text || "",
            scraped_at: it.scraped_at || "",
            source_account: it.account || "",
            // result fields
            status: v.status || "pending",
            tries: Number(v.tries || 0),
            imported_at: v.imported_at || "",
            app_url: v.app_url || "",
            last_error: v.last_error || "",
            last_at: v.last_at || "",
          };
        });
        const payload = {
          kind: "gemini_bulk_import_report",
          version: 1,
          target_label: target,
          source_file_name: st.queue?.source_file_name || "",
          generated_at: nowIso(),
          stats: calcStats(st),
          items: reportItems,
        };
        downloadFile(
          `gemini-bulk-import-report.${safeFilename(target)}.${dateStamp()}.json`,
          JSON.stringify(payload, null, 2),
          "application/json",
        );
        log(`已导出报告：${reportItems.length} 条`);
      }),
    );

    btnRow.appendChild(
      mkBtn("补全 app_url", async () => {
        const st = loadStore();
        const target = getTargetLabel(st);
        if (!isOnAppPage()) {
          alert("请在 https://gemini.google.com/app 页面执行“补全 app_url”。");
          return;
        }
        if (!st.queue?.items?.length) {
          alert("请先加载导入文件（队列）。");
          return;
        }

        const map = getProcessedMap(st, target);
        const items = st.queue.items;

        // Detect duplicate app_url among ok items (likely wrong capture).
        const urlCounts = {};
        for (const it of items) {
          const u = normalizeShareUrl(it.url);
          const v = map[u];
          if (!v || v.status !== "ok") continue;
          const appUrl = normalizeText(v.app_url || "");
          if (!appUrl) continue;
          urlCounts[appUrl] = (urlCounts[appUrl] || 0) + 1;
        }
        const dupSet = new Set(Object.entries(urlCounts).filter(([, n]) => n > 1).map(([u]) => u));

        // Build a quick lookup from current sidebar (title -> href).
        const anchors = extractConversationAnchors();
        const titleToHref = new Map();
        for (const a of anchors) {
          const t = titleOfConversationAnchor(a);
          const href = a?.href || "";
          if (!t || !href) continue;
          if (!titleToHref.has(t)) titleToHref.set(t, href);
        }

        let fixed = 0;
        let tried = 0;
        for (const it of items) {
          const shareUrl = normalizeShareUrl(it.url);
          if (!shareUrl) continue;
          const v = map[shareUrl];
          if (!v || v.status !== "ok") continue;

          const curAppUrl = normalizeText(v.app_url || "");
          const suspicious = !curAppUrl || dupSet.has(curAppUrl);
          if (!suspicious) continue;

          tried += 1;
          const title = normalizeText(it.title || v.title || "");
          if (!title) continue;

          let nextAppUrl = titleToHref.get(title) || "";
          if (!nextAppUrl) {
            // Fallback: do a short active search (in case sidebar updated after we built the map).
            nextAppUrl = await resolveAppUrlFromSidebar(title, { timeoutMs: 3000 });
          }
          if (!nextAppUrl) continue;

          map[shareUrl] = { ...v, app_url: nextAppUrl, last_at: nowIso() };
          fixed += 1;
        }

        st.processed[target] = map;
        saveStore(st);
        log(`补全 app_url：尝试=${tried}，成功补全/修正=${fixed}。提示：若找不到标题，请先在左侧列表滚动确保已加载。`);
        renderAccount();
      }),
    );

    // Stats box
    const statsBox = document.createElement("pre");
    statsBox.id = "gemini-bulk-import-stats";
    statsBox.style.margin = "0 0 8px 0";
    statsBox.style.padding = "8px";
    statsBox.style.background = "rgba(0,0,0,0.35)";
    statsBox.style.borderRadius = "8px";
    statsBox.style.whiteSpace = "pre-wrap";
    statsBox.style.wordBreak = "break-word";
    bodyWrap.appendChild(statsBox);

    const logBox = document.createElement("pre");
    logBox.id = "gemini-bulk-import-log";
    logBox.style.margin = "0";
    logBox.style.padding = "8px";
    logBox.style.background = "rgba(0,0,0,0.35)";
    logBox.style.borderRadius = "8px";
    logBox.style.maxHeight = "220px";
    logBox.style.overflow = "auto";
    logBox.style.whiteSpace = "pre-wrap";
    logBox.style.wordBreak = "break-word";
    bodyWrap.appendChild(logBox);

    document.body.appendChild(panel);

    // Avoid overlapping with the export/share panel if it exists.
    // (We do not modify the original script; we only adjust our own position.)
    applyAutoPanelPosition(panel);

    renderAccount();
    renderCollapsed();
    renderStats();
    renderLog();

    return panel;
  }

  function applyAutoPanelPosition(panel) {
    try {
      if (!panel) return;
      // If the bulk share/export panel exists on /app or /sharing, place our panel right-below it.
      const sharePanel = document.getElementById("gemini-bulk-share-panel");
      const gap = 12;

      const setTopRight = () => {
        panel.style.left = "auto";
        panel.style.right = "12px";
        panel.style.bottom = "auto";
        panel.style.top = "12px";
      };

      const setBottomRight = () => {
        panel.style.left = "auto";
        panel.style.right = "12px";
        panel.style.top = "auto";
        panel.style.bottom = "12px";
      };

      if (!sharePanel || !isVisible(sharePanel)) {
        setTopRight();
        return;
      }

      const r = sharePanel.getBoundingClientRect();
      // Place below share panel.
      panel.style.left = "auto";
      panel.style.right = "12px";
      panel.style.bottom = "auto";
      panel.style.top = `${Math.round(r.bottom + gap)}px`;

      // If we don't have enough space, fall back to bottom-right.
      const pr = panel.getBoundingClientRect();
      if (pr.bottom > window.innerHeight - gap) {
        setBottomRight();
      }
    } catch {
      // ignore
    }
  }

  function renderAccount() {
    const el = document.getElementById("gemini-bulk-import-account");
    if (!el) return;
    const st = loadStore();
    const target = getTargetLabel(st);
    const running = !!st.run_control?.running;
    const src = st.queue?.source_file_name ? `文件=${st.queue.source_file_name}` : "未加载文件";
    el.textContent = `目标="${target}" | ${src} | running=${running ? "是" : "否"}`;
    renderStats();
  }

  function renderCollapsed() {
    const body = document.getElementById("gemini-bulk-import-body");
    const btn = document.getElementById("gemini-bulk-import-collapse-btn");
    if (!body || !btn) return;
    const st = loadStore();
    const collapsed = !!st.ui?.collapsed;
    body.style.display = collapsed ? "none" : "block";
    btn.textContent = collapsed ? "展开" : "折叠";
  }

  function renderStats() {
    const el = document.getElementById("gemini-bulk-import-stats");
    if (!el) return;
    const st = loadStore();
    const s = calcStats(st);
    const cursor = Number(st.queue?.cursor || 0);
    const running = !!st.run_control?.running;
    const consec = Number(st.run_control?.consecutive_fails || 0);
    const lines = [
      `统计（目标="${s.target}"）`,
      `队列：总数=${s.total} | 待处理≈${s.pending} | 成功=${s.ok} | 失败≈${s.fail}`,
      `游标：cursor=${cursor} | 连续失败=${consec}/${CFG.maxConsecutiveFails} | running=${running ? "是" : "否"}`,
      `当前页：${location.pathname}`,
    ];
    el.textContent = lines.join("\n");
  }

  function renderLog() {
    const el = document.getElementById("gemini-bulk-import-log");
    if (!el) return;
    el.textContent = state.logLines.slice(-60).join("\n");
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function safeFilename(s) {
    return (s || "target").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "target";
  }

  function dateStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  async function loadQueueFromFile(file) {
    const name = file?.name || "unknown";
    const text = await file.text();
    const st = loadStore();

    let items = [];
    if (name.toLowerCase().endsWith(".json")) {
      items = parseQueueJson(text);
    } else if (name.toLowerCase().endsWith(".csv")) {
      items = parseQueueCsv(text);
    } else {
      // txt：每行一个 share url
      items = parseQueueText(text);
    }

    if (!items.length) {
      alert("未从文件中解析到任何有效的 share 链接。");
      return;
    }
    if (items.length > CFG.maxItemsPerQueue) {
      alert(`队列条目过多（${items.length}）。请拆分后再加载（上限 ${CFG.maxItemsPerQueue}）。`);
      return;
    }

    st.queue = {
      source_file_name: name,
      loaded_at: nowIso(),
      items,
      cursor: 0,
    };
    // 加载新队列时，不自动清空 processed，方便你“增量补跑”。
    saveStore(st);
    log(`已加载队列：${items.length} 条（${name}）`);
    renderAccount();
  }

  function parseQueueJson(text) {
    const data = safeJsonParse(text);
    if (!data) return [];

    // 支持两种常见格式：
    // A) { items: [...] }（与 gemini_bulk_share 的导出一致）
    // B) [ {...}, {...} ]（简单数组）
    let rawItems = [];
    let fileAccount = "";
    if (Array.isArray(data)) {
      rawItems = data;
    } else if (data && typeof data === "object" && Array.isArray(data.items)) {
      rawItems = data.items;
      fileAccount = normalizeText(data.account || "");
    } else {
      return [];
    }

    const byUrl = new Map();
    for (const it of rawItems) {
      if (!it || typeof it !== "object") continue;
      const url = normalizeShareUrl(it.url);
      if (!url || !url.includes("/share/")) continue;
      const title = normalizeText(it.title || "") || "(无标题)";
      const created_text = normalizeText(it.created_text || "");
      const scraped_at = normalizeText(it.scraped_at || "");
      const account = normalizeText(it.account || "") || fileAccount;
      byUrl.set(url, { title, url, created_text, scraped_at, account });
    }
    return Array.from(byUrl.values());
  }

  function csvSplitLine(line) {
    // Simple CSV splitter with quote support.
    const out = [];
    let cur = "";
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"') {
          const next = line[i + 1];
          if (next === '"') {
            cur += '"';
            i++;
          } else {
            inQ = false;
          }
        } else {
          cur += ch;
        }
      } else {
        if (ch === ",") {
          out.push(cur);
          cur = "";
        } else if (ch === '"') {
          inQ = true;
        } else {
          cur += ch;
        }
      }
    }
    out.push(cur);
    return out;
  }

  function parseQueueCsv(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== "");
    if (lines.length < 2) return [];

    const header = csvSplitLine(lines[0]).map((h) => normalizeText(h).toLowerCase());
    const idx = (name) => header.indexOf(name);
    const iUrl = idx("url");
    const iTitle = idx("title");
    const iAccount = idx("account");
    const iCreated = idx("created_text");
    const iScraped = idx("scraped_at");
    if (iUrl < 0) return [];

    const byUrl = new Map();
    for (const line of lines.slice(1)) {
      const cols = csvSplitLine(line);
      const url = normalizeShareUrl(cols[iUrl]);
      if (!url || !url.includes("/share/")) continue;
      const title = normalizeText(cols[iTitle] || "") || "(无标题)";
      const account = normalizeText(cols[iAccount] || "");
      const created_text = normalizeText(cols[iCreated] || "");
      const scraped_at = normalizeText(cols[iScraped] || "");
      byUrl.set(url, { title, url, created_text, scraped_at, account });
    }
    return Array.from(byUrl.values());
  }

  function parseQueueText(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const byUrl = new Map();
    for (const l of lines) {
      const url = normalizeShareUrl(l);
      if (!url || !url.includes("/share/")) continue;
      byUrl.set(url, { title: "(unknown)", url, created_text: "", scraped_at: "", account: "" });
    }
    return Array.from(byUrl.values());
  }

  function findContinueButton() {
    // 主路径：你在 docs/gemini网页/导入过程.md 里给出的 selector。
    const byTestId = document.querySelector('button[data-test-id="continue-bard"]');
    if (byTestId && isVisible(byTestId)) return byTestId;

    // 备用：通过文本匹配（不同语言/AB 可能变化）
    const btns = Array.from(document.querySelectorAll("button"));
    const hit = btns.find((b) => {
      if (!isVisible(b)) return false;
      const t = normalizeText(b.innerText || "");
      if (!t) return false;
      const tt = t.toLowerCase();
      return tt.includes("continue this chat") || t.includes("继续") || t.includes("继续此聊天") || t.includes("继续此对话");
    });
    return hit || null;
  }

  function findAppLinkOnSharePage() {
    // 有些 UI 可能不跳转，而是在页面里给一个“打开/继续”链接
    const a = document.querySelector('a[href*="/app/"]');
    if (a && a.href && a.href.includes("gemini.google.com/app/")) return a.href;
    return null;
  }

  function extractConversationAnchors() {
    // Prefer the left sidebar list entries, similar to the export script.
    const preferred = Array.from(document.querySelectorAll('a[data-test-id="conversation"][href]'))
      .filter((a) => {
        const href = a.getAttribute("href") || "";
        return href.startsWith("/app/") || href.startsWith("https://gemini.google.com/app/");
      })
      .filter((a) => {
        const href = a.getAttribute("href") || "";
        return href !== "/app" && href !== "/app/" && href.length > "/app/".length;
      });

    const anchors = preferred.length
      ? preferred
      : Array.from(document.querySelectorAll("a[href]"))
          .filter((a) => {
            const href = a.getAttribute("href") || "";
            return href.startsWith("/app/") || href.startsWith("https://gemini.google.com/app/");
          })
          .filter((a) => {
            const href = a.getAttribute("href") || "";
            return href !== "/app" && href !== "/app/" && href.length > "/app/".length;
          });

    const uniq = new Map();
    for (const a of anchors) {
      const href = a.href || a.getAttribute("href") || "";
      if (!href) continue;
      if (!uniq.has(href)) uniq.set(href, a);
    }
    return Array.from(uniq.values());
  }

  function titleOfConversationAnchor(a) {
    const t1 = normalizeText(a?.innerText || "");
    if (t1) return t1;
    const t2 = normalizeText(a?.getAttribute?.("aria-label") || "");
    if (t2) return t2;
    return "";
  }

  function findConversationHrefByTitle(expectedTitle) {
    const want = normalizeText(expectedTitle);
    if (!want) return "";
    const wantLower = want.toLowerCase();

    const anchors = extractConversationAnchors();
    if (!anchors.length) return "";

    const pairs = anchors
      .map((a) => ({ a, title: titleOfConversationAnchor(a) }))
      .filter((x) => x.title);

    // 1) Exact match first (case-insensitive for English).
    const exact =
      pairs.find((x) => x.title === want) ||
      pairs.find((x) => x.title.toLowerCase() === wantLower);
    if (exact && exact.a && exact.a.href) return exact.a.href;

    // 2) Contains match (best-effort): prefer the shortest title that contains the query.
    const contains = pairs
      .filter((x) => x.title.includes(want) || x.title.toLowerCase().includes(wantLower))
      .sort((x, y) => x.title.length - y.title.length)[0];
    if (contains && contains.a && contains.a.href) return contains.a.href;

    // 3) Reverse contains (title is shorter / truncated).
    const rev = pairs
      .filter((x) => want.includes(x.title) || wantLower.includes(x.title.toLowerCase()))
      .sort((x, y) => y.title.length - x.title.length)[0];
    if (rev && rev.a && rev.a.href) return rev.a.href;

    return "";
  }

  function findChatListScrollContainer() {
    const a = document.querySelector('a[data-test-id="conversation"][href]') || document.querySelector('a[href^="/app/"]');
    if (!a) return null;
    let el = a.parentElement;
    for (let i = 0; i < 14 && el; i++) {
      if (el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return null;
  }

  async function resolveAppUrlFromSidebar(expectedTitle, { timeoutMs } = {}) {
    if (!isOnAppPage()) return "";
    const want = normalizeText(expectedTitle);
    if (!want) return "";

    // Try to make sure the sidebar list is near the top (recent items usually appear there).
    try {
      const c = findChatListScrollContainer();
      if (c) c.scrollTop = 0;
    } catch {
      // ignore
    }

    // Wait for the conversation list to render and (possibly) update after import.
    const maxWait = timeoutMs ?? 25_000;
    const start = Date.now();
    while (Date.now() - start <= maxWait) {
      const href = findConversationHrefByTitle(want);
      if (href) return href;
      await sleep(300);
    }
    return "";
  }

  function pickNextPendingIndex(st, map) {
    const items = Array.isArray(st.queue?.items) ? st.queue.items : [];
    if (!items.length) return -1;

    const start = Number(st.queue?.cursor || 0);
    for (let pass = 0; pass < 2; pass++) {
      const from = pass === 0 ? start : 0;
      const to = pass === 0 ? items.length : start;
      for (let i = from; i < to; i++) {
        const it = items[i];
        const url = normalizeShareUrl(it.url);
        if (!url) continue;
        const v = map[url];
        if (isOk(v)) continue;
        return i;
      }
    }
    return -1;
  }

  function kickRunner(reason) {
    const st = loadStore();
    if (!st.run_control?.running) return;
    const target = getTargetLabel(st);
    const map = getProcessedMap(st, target);
    const idx = pickNextPendingIndex(st, map);
    if (idx < 0) {
      st.run_control.running = false;
      saveStore(st);
      log("队列已处理完：全部条目均为 ok（或无有效链接）。已自动停止。");
      renderAccount();
      return;
    }

    const it = st.queue.items[idx];
    const url = normalizeShareUrl(it.url);
    st.queue.cursor = idx;
    st.run_control.last_nav_at = nowIso();
    saveStore(st);

    log(`导航到下一条（idx=${idx}/${st.queue.items.length}，原因=${reason}）：${it.title || ""} ${url}`);
    try {
      location.href = url;
    } catch {
      // ignore
    }
  }

  async function handleSharePageAuto() {
    const st0 = loadStore();
    if (!st0.run_control?.running) return;
    if (!st0.queue?.items?.length) return;

    const target = getTargetLabel(st0);
    const map = getProcessedMap(st0, target);
    const curUrl = normalizeShareUrl(location.href);

    // 如果当前 share url 不在队列里：仍允许继续跑（跳到下一个）。
    const inQueue = st0.queue.items.some((it) => normalizeShareUrl(it.url) === curUrl);
    if (!inQueue) {
      log(`当前 share 链接不在队列中：${curUrl}（将跳到下一条）`);
      await sleep(500);
      kickRunner("share_not_in_queue");
      return;
    }

    const prev = map[curUrl] || {};
    if (isOk(prev)) {
      log(`已是 ok，跳过：${curUrl}`);
      await sleep(jitterDelay());
      kickRunner("already_ok");
      return;
    }

    // 标记 importing
    const tries = Number(prev.tries || 0) + 1;
    map[curUrl] = {
      ...prev,
      status: "importing",
      tries,
      last_at: nowIso(),
      last_error: "",
    };
    st0.processed[target] = map;
    saveStore(st0);
    renderAccount();

    // 滚动到底部（部分布局按钮在底部更稳定）
    try {
      (document.scrollingElement || document.documentElement).scrollTop =
        (document.scrollingElement || document.documentElement).scrollHeight;
    } catch {
      // ignore
    }

    const btn = await waitFor(() => findContinueButton(), {
      timeoutMs: CFG.continueBtnTimeoutMs,
      intervalMs: CFG.uiPollIntervalMs,
    });

    if (!btn) {
      // 可能已经被继续过（页面显示 app link 或其它状态）
      const appLink = findAppLinkOnSharePage();
      if (appLink) {
        log(`未找到 Continue 按钮，但发现 app 链接：${appLink}（按成功处理）`);
        const st = loadStore();
        const m = getProcessedMap(st, target);
        m[curUrl] = {
          ...(m[curUrl] || {}),
          status: "ok",
          title: (st.queue.items.find((x) => normalizeShareUrl(x.url) === curUrl)?.title) || prev.title || "(无标题)",
          imported_at: nowIso(),
          app_url: appLink,
          last_at: nowIso(),
          last_error: "",
        };
        st.run_control.consecutive_fails = 0;
        saveStore(st);
        renderAccount();
        await sleep(jitterDelay());
        kickRunner("no_btn_but_has_app_link");
        return;
      }

      log(`失败：未检测到 Continue 按钮（超时 ${CFG.continueBtnTimeoutMs}ms）：${curUrl}`);
      const st = loadStore();
      const m = getProcessedMap(st, target);
      m[curUrl] = {
        ...(m[curUrl] || {}),
        status: "no_continue_button",
        tries: Number(m[curUrl]?.tries || tries),
        last_at: nowIso(),
        last_error: "continue button not found (timeout)",
      };
      st.run_control.consecutive_fails = Number(st.run_control.consecutive_fails || 0) + 1;
      if (st.run_control.consecutive_fails >= CFG.maxConsecutiveFails) {
        st.run_control.running = false;
        log(`连续失败过多（>=${CFG.maxConsecutiveFails}），已自动停止。请检查是否登录、是否遇到风控/验证码、或 UI 变化。`);
      }
      saveStore(st);
      renderAccount();
      await sleep(jitterDelay());
      if (st.run_control.running) kickRunner("no_continue_button");
      return;
    }

    log(`点击 Continue：${curUrl}`);
    try {
      btn.click();
    } catch {
      // ignore
    }

    const ok = await waitFor(
      () => {
        if (location.pathname.startsWith("/app")) {
          return { appUrl: location.href, via: "nav" };
        }
        const appLink = findAppLinkOnSharePage();
        if (appLink) return { appUrl: appLink, via: "link" };
        return null;
      },
      { timeoutMs: CFG.afterClickTimeoutMs, intervalMs: 300 },
    );

    if (!ok) {
      log(`失败：点击后未检测到 /app 跳转或 app 链接（超时 ${CFG.afterClickTimeoutMs}ms）：${curUrl}`);
      const st = loadStore();
      const m = getProcessedMap(st, target);
      m[curUrl] = {
        ...(m[curUrl] || {}),
        status: "after_click_timeout",
        last_at: nowIso(),
        last_error: "after click timeout: no /app navigation detected",
      };
      st.run_control.consecutive_fails = Number(st.run_control.consecutive_fails || 0) + 1;
      if (st.run_control.consecutive_fails >= CFG.maxConsecutiveFails) {
        st.run_control.running = false;
        log(`连续失败过多（>=${CFG.maxConsecutiveFails}），已自动停止。请检查是否登录、是否遇到风控/验证码、或 UI 变化。`);
      }
      saveStore(st);
      renderAccount();
      await sleep(jitterDelay());
      if (st.run_control.running) kickRunner("after_click_timeout");
      return;
    }

    log(`已检测到导入成功信号（via=${ok.via}）：${ok.appUrl}`);
    {
      const st = loadStore();
      const m = getProcessedMap(st, target);
      const title = (st.queue.items.find((x) => normalizeShareUrl(x.url) === curUrl)?.title) || prev.title || "(无标题)";
      // Best-effort: resolve the actual /app/<id> URL by matching the title in the left sidebar,
      // because Gemini may redirect to /app but keep you on the previously opened chat.
      let appUrl = "";
      if (ok.via === "link" && ok.appUrl) {
        appUrl = ok.appUrl;
      } else if (isOnAppPage()) {
        appUrl = await resolveAppUrlFromSidebar(title, { timeoutMs: 25_000 });
      }
      m[curUrl] = {
        ...(m[curUrl] || {}),
        status: "ok",
        title,
        imported_at: nowIso(),
        app_url: appUrl || "",
        last_at: nowIso(),
        last_error: "",
      };
      st.run_control.consecutive_fails = 0;
      saveStore(st);
      renderAccount();
    }

    // 留一点时间让对话完全落库/出现在列表里（经验值）
    await sleep(jitterDelay());
    kickRunner("import_ok");
  }

  async function handleAppPageAuto() {
    const st = loadStore();
    if (!st.run_control?.running) return;
    if (!st.queue?.items?.length) return;
    // 在 /app 页也可续跑：比如点击 Continue 后跳转到 /app/<id>，下一步直接跳下一条 share。
    await sleep(jitterDelay());
    kickRunner("on_app_page");
  }

  // Init
  try {
    // Persisted log: restore previous lines first so navigation doesn't "reset" the log view.
    hydrateLogFromStore();
    ensurePanel();

    // Keep the panel alive across SPA re-renders.
    setInterval(() => {
      try {
        const p = document.getElementById("gemini-bulk-import-panel");
        if (!p) {
          ensurePanel();
        } else {
          // Re-evaluate position because the export panel can appear later or be collapsed.
          applyAutoPanelPosition(p);
        }
      } catch {
        // ignore
      }
    }, 1000);

    // Auto-run when running=true (resume across navigations)
    if (isOnSharePage()) {
      handleSharePageAuto().catch((e) => {
        // eslint-disable-next-line no-console
        console.error("[GeminiBulkImport] share handler failed:", e);
      });
    } else if (isOnAppPage()) {
      handleAppPageAuto().catch(() => {});
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[GeminiBulkImport] init failed:", e);
  }
})();
