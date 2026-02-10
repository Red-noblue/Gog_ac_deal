// ==UserScript==
// @name         Gemini 批量分享 + 导出公开链接
// @namespace    https://local.tools/
// @version      0.1.5
// @description  批量触发“分享对话”并导出 /sharing 公共链接清单（个人账号）。
// @match        https://gemini.google.com/app*
// @match        https://gemini.google.com/sharing*
// @run-at       document-idle
// ==/UserScript==

/*
  Notes:
  - This is UI automation. Gemini DOM/labels may change and break selectors.
  - For /app: the script tries to locate chat entries in the left sidebar, open the "..." menu,
    click "Share conversation", wait for the share dialog, then close it.
  - For /sharing: the script scrapes "Your public links" list and exports JSON/CSV.
*/

(function () {
  'use strict';

  // Cheap signal to confirm the userscript is running (check DevTools Console).
  // eslint-disable-next-line no-console
  console.log('[GeminiBulkShare] userscript loaded:', location.href);

  const STORAGE_KEY = '__gemini_bulk_share_v1';

  const CFG = {
    // Used to locate the menu action. Add more variants if your UI language differs.
    shareMenuTexts: [
      'Share conversation',
      'Share',
      'Share chat',
      '分享对话',
      '分享聊天',
    ],
    // Used to detect that share dialog is shown.
    shareUrlNeedle: 'gemini.google.com/share/',

    // Timing knobs (ms)
    uiPollIntervalMs: 200,
    menuOpenTimeoutMs: 5000,
    dialogTimeoutMs: 30000,
    perChatCooldownMs: 600,
    scrollCooldownMs: 1200,
    scrollDetectTimeoutMs: 8000,

    // Safety caps
    maxChatsPerRun: 2000,
    maxNoNewAfterScroll: 12,
    maxScrollSteps: 2000,
    maxRetriesPerChat: 3,

    // /sharing auto-scroll caps
    maxSharingScrollSteps: 500,
    maxSharingNoNew: 8,
  };

  const state = {
    running: false,
    stopRequested: false,
    accountLabel: '',
    logLines: [],
    lastDetectedShareUrl: '',
  };

  const clipboardPatch = {
    originalWriteText: null,
    active: false,
    lastText: '',
    lastAt: 0,
  };

  function nowIso() {
    return new Date().toISOString();
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { accountLabel: '', processed: {}, runs: [], run_control: {}, ui: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { accountLabel: '', processed: {}, runs: [], run_control: {}, ui: {} };
      parsed.processed ||= {};
      parsed.runs ||= [];
      parsed.run_control ||= {};
      parsed.ui ||= {};
      return parsed;
    } catch {
      return { accountLabel: '', processed: {}, runs: [], run_control: {}, ui: {} };
    }
  }

  function saveStore(next) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }

  function log(line) {
    const msg = `[${new Date().toLocaleTimeString()}] ${line}`;
    state.logLines.push(msg);
    if (state.logLines.length > 120) state.logLines.splice(0, state.logLines.length - 120);
    renderLog();
    // Also mirror to devtools for debugging.
    // eslint-disable-next-line no-console
    console.log('[GeminiBulkShare]', line);
  }

  function patchClipboardWriteText() {
    // Gemini's "Share conversation" flow may try to copy the link to clipboard first.
    // When triggered by automation (synthetic click), navigator.clipboard.writeText can reject
    // because it isn't a user gesture. If that rejection isn't handled by the app, the share UI
    // may never open. We patch writeText to *not reject* in those cases.
    try {
      if (clipboardPatch.active) return;
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;

      clipboardPatch.originalWriteText = navigator.clipboard.writeText;
      navigator.clipboard.writeText = function (text) {
        try {
          clipboardPatch.lastText = String(text || '');
          clipboardPatch.lastAt = Date.now();
        } catch {
          // ignore
        }

        try {
          const p = clipboardPatch.originalWriteText.call(navigator.clipboard, text);
          if (p && typeof p.then === 'function') {
            return p.catch(() => Promise.resolve());
          }
          return Promise.resolve();
        } catch {
          return Promise.resolve();
        }
      };
      clipboardPatch.active = true;
      log('已修补 navigator.clipboard.writeText（自动化点击时忽略 NotAllowedError，避免分享流程被中断）');
    } catch {
      // ignore
    }
  }

  function getShareUrlFromClipboardSince(sinceAt) {
    if (!clipboardPatch.active) return null;
    if (clipboardPatch.lastAt <= sinceAt) return null;
    const url = findShareUrlInText(clipboardPatch.lastText || '');
    return url || null;
  }

  function unpatchClipboardWriteText() {
    try {
      if (!clipboardPatch.active) return;
      if (clipboardPatch.originalWriteText && navigator.clipboard) {
        navigator.clipboard.writeText = clipboardPatch.originalWriteText;
      }
    } catch {
      // ignore
    } finally {
      clipboardPatch.originalWriteText = null;
      clipboardPatch.active = false;
      clipboardPatch.lastText = '';
      clipboardPatch.lastAt = 0;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeText(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  async function waitFor(fn, { timeoutMs, intervalMs } = {}) {
    const timeout = timeoutMs ?? 5000;
    const interval = intervalMs ?? 200;
    const start = Date.now();
    while (Date.now() - start <= timeout) {
      if (state.stopRequested) return null;
      const v = fn();
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function isOnAppPage() {
    return location.pathname.startsWith('/app');
  }

  function isOnSharingPage() {
    return location.pathname.startsWith('/sharing');
  }

  function ensurePanel() {
    try {
      const existing = document.getElementById('gemini-bulk-share-panel');
      if (existing) return existing;

      const panel = document.createElement('div');
      panel.id = 'gemini-bulk-share-panel';
      panel.style.position = 'fixed';
      panel.style.top = '12px';
      panel.style.right = '12px';
      panel.style.width = '320px';
      panel.style.zIndex = '2147483647';
      panel.style.background = 'rgba(20, 20, 20, 0.92)';
      panel.style.color = '#fff';
      panel.style.fontSize = '12px';
      panel.style.fontFamily = 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial';
      panel.style.border = '1px solid rgba(255,255,255,0.18)';
      panel.style.borderRadius = '10px';
      panel.style.boxShadow = '0 10px 30px rgba(0,0,0,0.35)';
      panel.style.padding = '10px';

    function mkBtn(label, onClick, { small } = {}) {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.padding = small ? '4px 6px' : '6px 8px';
      b.style.borderRadius = '8px';
      b.style.border = '1px solid rgba(255,255,255,0.22)';
      b.style.background = 'rgba(255,255,255,0.08)';
      b.style.color = '#fff';
      b.style.cursor = 'pointer';
      b.style.lineHeight = '1.2';
      b.addEventListener('click', onClick);
      return b;
    }

    const headerRow = document.createElement('div');
    headerRow.style.display = 'flex';
    headerRow.style.alignItems = 'center';
    headerRow.style.justifyContent = 'space-between';
    headerRow.style.gap = '8px';
    headerRow.style.marginBottom = '8px';
    panel.appendChild(headerRow);

    const title = document.createElement('div');
    title.textContent = 'Gemini 批量分享';
    title.style.fontWeight = '700';
    title.style.userSelect = 'none';
    headerRow.appendChild(title);

    const headerBtns = document.createElement('div');
    headerBtns.style.display = 'flex';
    headerBtns.style.gap = '6px';
    headerRow.appendChild(headerBtns);

    const collapseBtn = mkBtn(
      '折叠',
      () => {
        const store = loadStore();
        store.ui ||= {};
        store.ui.collapsed = store.ui.collapsed ? false : true;
        saveStore(store);
        renderCollapsed();
      },
      { small: true },
    );
    collapseBtn.id = 'gemini-bulk-share-collapse-btn';
    headerBtns.appendChild(collapseBtn);

    const bodyWrap = document.createElement('div');
    bodyWrap.id = 'gemini-bulk-share-body';
    panel.appendChild(bodyWrap);

    const accountLine = document.createElement('div');
    accountLine.id = 'gemini-bulk-share-account';
    accountLine.style.opacity = '0.9';
    accountLine.style.marginBottom = '8px';
    bodyWrap.appendChild(accountLine);

    const btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.flexWrap = 'wrap';
    btnRow.style.gap = '6px';
    btnRow.style.marginBottom = '8px';
    bodyWrap.appendChild(btnRow);

    btnRow.appendChild(
      mkBtn('设置账号标签', () => {
        const store = loadStore();
        const next = prompt('账号标签（建议：邮箱/昵称，用于区分不同账号）：', store.accountLabel || '');
        if (next == null) return;
        store.accountLabel = next.trim();
        saveStore(store);
        state.accountLabel = store.accountLabel;
        renderAccount();
      }),
    );

    if (isOnAppPage()) {
      btnRow.appendChild(
        mkBtn('切换自动刷新', () => {
          const store = loadStore();
          store.run_control ||= {};
          store.run_control.auto_reload = store.run_control.auto_reload === false ? true : false;
          saveStore(store);
          renderAccount();
          log(`自动刷新（autoReload）已${store.run_control.auto_reload === false ? '关闭' : '开启'}`);
        }),
      );

      btnRow.appendChild(
        mkBtn('开始批量分享', async () => {
          if (state.running) return;
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标签」。');
            return;
          }
          state.accountLabel = store.accountLabel;
          state.running = true;
          state.stopRequested = false;
          store.run_control ||= {};
          if (store.run_control.auto_reload !== false) store.run_control.auto_reload = true;
          store.run_control.resume_after_reload = false;
          store.run_control.reload_streak = 0;
          store.run_control.account = store.accountLabel;
          saveStore(store);
          try {
            await runBulkShare();
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }),
      );

      btnRow.appendChild(
        mkBtn('复检当前列表', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标签」。');
            return;
          }
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await recheckCurrentAppList();
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }),
      );

      btnRow.appendChild(
        mkBtn('重置复检缺失', () => {
          const store = loadStore();
          const account = store.accountLabel;
          if (!account) {
            alert('请先点击「设置账号标签」。');
            return;
          }
          const needs = store.run_control?.last_recheck?.needs || [];
          if (!needs.length) {
            alert('没有可重置的复检结果：请先点「复检当前列表」。');
            return;
          }
          const ok = confirm(`将清空 ${needs.length} 条“复检发现缺失/失败”的记录，并允许重新分享。继续吗？`);
          if (!ok) return;
          store.processed ||= {};
          store.processed[account] ||= {};
          let removed = 0;
          for (const it of needs) {
            const key = it.key || it.href || it.title;
            if (key && store.processed[account][key]) {
              delete store.processed[account][key];
              removed += 1;
            }
          }
          saveStore(store);
          log(`已重置复检缺失：实际清空 ${removed}/${needs.length} 条记录。请再点「开始批量分享」重跑。`);
          renderAccount();
        }),
      );
    }

    if (isOnSharingPage()) {
      btnRow.appendChild(
        mkBtn('加载全部（滚动）', async () => {
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }),
      );
      btnRow.appendChild(
        mkBtn('导出 JSON', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标签」。');
            return;
          }
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
            const payload = scrapeSharingPage(store.accountLabel);
            downloadFile(
              `gemini-public-links.${safeFilename(store.accountLabel)}.${dateStamp()}.json`,
              JSON.stringify(payload, null, 2),
              'application/json',
            );
            log(`已导出 JSON：${payload.items.length} 条链接`);
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }),
      );
      btnRow.appendChild(
        mkBtn('导出 CSV', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标签」。');
            return;
          }
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
            const payload = scrapeSharingPage(store.accountLabel);
            downloadFile(
              `gemini-public-links.${safeFilename(store.accountLabel)}.${dateStamp()}.csv`,
              toCsv(payload.items),
              'text/csv',
            );
            log(`已导出 CSV：${payload.items.length} 条链接`);
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }),
      );
    }

    btnRow.appendChild(
      mkBtn('停止', () => {
        state.stopRequested = true;
        log('已请求停止…');
      }),
    );

    btnRow.appendChild(
      mkBtn('重置进度（全部）', () => {
        const store = loadStore();
        const ok = confirm('这会清空所有账号的处理记录（所有断点/标记都会消失）。继续吗？');
        if (!ok) return;
        store.processed = {};
        saveStore(store);
        log('已重置：全部账号进度已清空。');
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn('重置本账号', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标签」。');
          return;
        }
        const ok = confirm(`清空账号「${account}」的全部处理记录？`);
        if (!ok) return;
        store.processed ||= {};
        store.processed[account] = {};
        saveStore(store);
        log(`已重置：账号「${account}」进度已清空。`);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn('仅重置失败项', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标签」。');
          return;
        }
        const ok = confirm(`清空账号「${account}」里所有非 ok 的条目（失败/跳过/进行中）？`);
        if (!ok) return;
        const m = store.processed?.[account] || {};
        const next = {};
        let removed = 0;
        for (const [k, v] of Object.entries(m)) {
          if (v && v.status === 'ok') next[k] = v;
          else removed += 1;
        }
        store.processed[account] = next;
        saveStore(store);
        log(`已重置失败项：账号「${account}」，移除=${removed}。`);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn('按关键词重置', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标签」。');
          return;
        }
        const kw = prompt('请输入关键词（匹配对话标题，用于重试某几条对话）：', '');
        if (!kw) return;
        const m = store.processed?.[account] || {};
        const next = {};
        let removed = 0;
        for (const [k, v] of Object.entries(m)) {
          const title = (v && v.title) || '';
          if (title.includes(kw)) {
            removed += 1;
            continue;
          }
          next[k] = v;
        }
        store.processed[account] = next;
        saveStore(store);
        log(`已按关键词重置：账号「${account}」，关键词="${kw}"，移除=${removed}。`);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn('重置重复链接', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标签」。');
          return;
        }
        const ok = confirm(`清空账号「${account}」里 share_url 重复的 ok 记录，让脚本重新获取这些可疑条目？`);
        if (!ok) return;
        const m = store.processed?.[account] || {};
        const counts = {};
        for (const v of Object.values(m)) {
          if (!v || v.status !== 'ok') continue;
          const u = (v.share_url || '').trim();
          if (!u) continue;
          counts[u] = (counts[u] || 0) + 1;
        }
        const dups = new Set(Object.entries(counts).filter(([, n]) => n > 1).map(([u]) => u));
        if (!dups.size) {
          log(`未发现 share_url 重复：账号「${account}」。`);
          return;
        }
        const next = {};
        let removed = 0;
        for (const [k, v] of Object.entries(m)) {
          if (v && v.status === 'ok') {
            const u = (v.share_url || '').trim();
            if (u && dups.has(u)) {
              removed += 1;
              continue;
            }
          }
          next[k] = v;
        }
        store.processed[account] = next;
        saveStore(store);
        log(`已重置重复链接：账号「${account}」，移除=${removed}，重复URL数=${dups.size}。`);
        renderAccount();
      }),
    );

    btnRow.appendChild(
      mkBtn('重置空链接', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标签」。');
          return;
        }
        const ok = confirm(`清空账号「${account}」里 share_url 为空/无效 的 ok 记录，让脚本重新获取？`);
        if (!ok) return;
        const m = store.processed?.[account] || {};
        const next = {};
        let removed = 0;
        for (const [k, v] of Object.entries(m)) {
          if (v && v.status === 'ok') {
            const u = String(v.share_url || '').trim();
            if (!u || !u.includes('/share/')) {
              removed += 1;
              continue;
            }
          }
          next[k] = v;
        }
        store.processed[account] = next;
        saveStore(store);
        log(`已重置空链接：账号「${account}」，移除=${removed}。`);
        renderAccount();
      }),
    );

    const logBox = document.createElement('pre');
    logBox.id = 'gemini-bulk-share-log';
    logBox.style.margin = '0';
    logBox.style.padding = '8px';
    logBox.style.background = 'rgba(0,0,0,0.35)';
    logBox.style.borderRadius = '8px';
    logBox.style.maxHeight = '220px';
    logBox.style.overflow = 'auto';
    logBox.style.whiteSpace = 'pre-wrap';
    logBox.style.wordBreak = 'break-word';
    // Stats
    const statsWrap = document.createElement('div');
    statsWrap.id = 'gemini-bulk-share-stats-wrap';
    statsWrap.style.marginBottom = '8px';
    bodyWrap.appendChild(statsWrap);

    const statsHeader = document.createElement('div');
    statsHeader.style.display = 'flex';
    statsHeader.style.alignItems = 'center';
    statsHeader.style.justifyContent = 'space-between';
    statsHeader.style.gap = '6px';
    statsHeader.style.marginBottom = '6px';
    statsWrap.appendChild(statsHeader);

    const statsTitle = document.createElement('div');
    statsTitle.textContent = '统计';
    statsTitle.style.fontWeight = '600';
    statsHeader.appendChild(statsTitle);

    const statsControls = document.createElement('div');
    statsControls.style.display = 'flex';
    statsControls.style.gap = '6px';
    statsHeader.appendChild(statsControls);

    const statsCollapseBtn = mkBtn(
      '折叠',
      () => {
        const store = loadStore();
        store.ui ||= {};
        store.ui.stats_collapsed = store.ui.stats_collapsed ? false : true;
        saveStore(store);
        renderSectionCollapsed();
      },
      { small: true },
    );
    statsCollapseBtn.id = 'gemini-bulk-share-stats-collapse-btn';
    statsControls.appendChild(statsCollapseBtn);

    const statsBox = document.createElement('div');
    statsBox.id = 'gemini-bulk-share-stats';
    statsBox.style.padding = '8px';
    statsBox.style.background = 'rgba(0,0,0,0.25)';
    statsBox.style.borderRadius = '8px';
    statsBox.style.whiteSpace = 'pre-wrap';
    statsBox.style.wordBreak = 'break-word';
    statsWrap.appendChild(statsBox);

    // Processed list
    const listWrap = document.createElement('div');
    listWrap.id = 'gemini-bulk-share-list-wrap';
    listWrap.style.marginBottom = '8px';
    bodyWrap.appendChild(listWrap);

    const listHeader = document.createElement('div');
    listHeader.style.display = 'flex';
    listHeader.style.alignItems = 'center';
    listHeader.style.justifyContent = 'space-between';
    listHeader.style.gap = '6px';
    listHeader.style.marginBottom = '6px';
    listWrap.appendChild(listHeader);

    const listTitle = document.createElement('div');
    listTitle.textContent = '已处理列表';
    listTitle.style.fontWeight = '600';
    listHeader.appendChild(listTitle);

    const listControls = document.createElement('div');
    listControls.style.display = 'flex';
    listControls.style.gap = '6px';
    listHeader.appendChild(listControls);

    const filterSel = document.createElement('select');
    filterSel.id = 'gemini-bulk-share-list-filter';
    filterSel.style.fontSize = '12px';
    filterSel.style.borderRadius = '8px';
    filterSel.style.border = '1px solid rgba(255,255,255,0.22)';
    filterSel.style.background = 'rgba(255,255,255,0.08)';
    filterSel.style.color = '#fff';
    filterSel.style.padding = '4px 6px';
    // Avoid innerHTML due to Trusted Types enforcement on some Gemini pages.
    for (const opt of [
      { value: 'all', text: '全部' },
      { value: 'ok', text: '成功' },
      { value: 'fail', text: '失败/跳过' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      filterSel.appendChild(o);
    }
    filterSel.addEventListener('change', () => {
      const store = loadStore();
      store.ui ||= {};
      store.ui.list_filter = filterSel.value;
      saveStore(store);
      renderProcessedList();
    });
    listControls.appendChild(filterSel);

    const refreshListBtn = mkBtn(
      '刷新',
      () => {
        renderAccount();
      },
      { small: true },
    );
    listControls.appendChild(refreshListBtn);

    const listCollapseBtn = mkBtn(
      '折叠',
      () => {
        const store = loadStore();
        store.ui ||= {};
        store.ui.list_collapsed = store.ui.list_collapsed ? false : true;
        saveStore(store);
        renderSectionCollapsed();
      },
      { small: true },
    );
    listCollapseBtn.id = 'gemini-bulk-share-list-collapse-btn';
    listControls.appendChild(listCollapseBtn);

    const listBox = document.createElement('div');
    listBox.id = 'gemini-bulk-share-list';
    listBox.style.padding = '8px';
    listBox.style.background = 'rgba(0,0,0,0.25)';
    listBox.style.borderRadius = '8px';
    listBox.style.maxHeight = '160px';
    listBox.style.overflow = 'auto';
    listBox.style.whiteSpace = 'pre-wrap';
    listBox.style.wordBreak = 'break-word';
    listWrap.appendChild(listBox);

    bodyWrap.appendChild(logBox);

      const host = document.body || document.documentElement;
      if (!host) {
        // Extremely rare, but avoid throwing during early SPA boot.
        setTimeout(() => {
          try {
            ensurePanel();
          } catch {
            // ignore
          }
        }, 500);
        return null;
      }
      host.appendChild(panel);
      renderCollapsed();
      renderSectionCollapsed();
      renderAccount();
      return panel;
    } catch (e) {
      // If UI construction fails (DOM changes / browser quirk), still show a minimal panel
      // so the user can see that the script is running and inspect the error.
      // eslint-disable-next-line no-console
      console.error('[GeminiBulkShare] ensurePanel failed:', e);
      try {
        const existing = document.getElementById('gemini-bulk-share-panel');
        if (existing) return existing;

        const panel = document.createElement('div');
        panel.id = 'gemini-bulk-share-panel';
        panel.style.position = 'fixed';
        panel.style.top = '12px';
        panel.style.right = '12px';
        panel.style.zIndex = '2147483647';
        panel.style.background = 'rgba(20, 20, 20, 0.92)';
        panel.style.color = '#fff';
        panel.style.fontSize = '12px';
        panel.style.fontFamily = 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial';
        panel.style.border = '1px solid rgba(255,255,255,0.18)';
        panel.style.borderRadius = '10px';
        panel.style.boxShadow = '0 10px 30px rgba(0,0,0,0.35)';
        panel.style.padding = '10px';
        panel.style.maxWidth = '320px';

        const msg = document.createElement('div');
        msg.style.fontWeight = '700';
        msg.style.marginBottom = '6px';
        msg.textContent = 'Gemini 批量分享（面板渲染失败）';
        panel.appendChild(msg);

        const detail = document.createElement('pre');
        detail.style.margin = '0';
        detail.style.whiteSpace = 'pre-wrap';
        detail.style.wordBreak = 'break-word';
        detail.textContent =
          '请打开 DevTools Console 查看具体报错。\n' +
          `错误：${String((e && (e.stack || e.message)) || e)}`;
        panel.appendChild(detail);

        const host = document.body || document.documentElement;
        if (host) host.appendChild(panel);
        return panel;
      } catch {
        return null;
      }
    }
  }

  function renderAccount() {
    const store = loadStore();
    const el = document.getElementById('gemini-bulk-share-account');
    if (!el) return;
    const account = store.accountLabel ? store.accountLabel : '(未设置)';
    const processedCount = Object.keys(store.processed?.[store.accountLabel] || {}).length;
    const autoReload = store.run_control?.auto_reload === false ? 'off' : 'on';
    el.textContent = `账号: ${account} | 已标记: ${processedCount} | 自动刷新: ${autoReload === 'on' ? '开' : '关'}`;

    // Keep dependent UI sections in sync.
    renderCollapsed();
    renderSectionCollapsed();
    renderStats();
    renderProcessedList();
    renderLog();
  }

  function renderCollapsed() {
    const store = loadStore();
    const collapsed = !!store.ui?.collapsed;
    const body = document.getElementById('gemini-bulk-share-body');
    const btn = document.getElementById('gemini-bulk-share-collapse-btn');
    if (body) body.style.display = collapsed ? 'none' : 'block';
    if (btn) btn.textContent = collapsed ? '展开' : '折叠';
  }

  function renderSectionCollapsed() {
    const store = loadStore();
    const statsCollapsed = !!store.ui?.stats_collapsed;
    const listCollapsed = !!store.ui?.list_collapsed;

    const statsBox = document.getElementById('gemini-bulk-share-stats');
    const statsBtn = document.getElementById('gemini-bulk-share-stats-collapse-btn');
    if (statsBox) statsBox.style.display = statsCollapsed ? 'none' : 'block';
    if (statsBtn) statsBtn.textContent = statsCollapsed ? '展开' : '折叠';

    const listBox = document.getElementById('gemini-bulk-share-list');
    const listBtn = document.getElementById('gemini-bulk-share-list-collapse-btn');
    if (listBox) listBox.style.display = listCollapsed ? 'none' : 'block';
    if (listBtn) listBtn.textContent = listCollapsed ? '展开' : '折叠';
  }

  function isOkWithValidUrl(v) {
    if (!v || v.status !== 'ok') return false;
    const u = String(v.share_url || '').trim();
    return !!u && u.includes('/share/');
  }

  function statusToZh(status) {
    const s = String(status || '');
    const m = {
      ok: '成功',
      trying: '进行中',
      no_share_url: '未获取链接',
      share_disabled: '分享按钮灰',
      no_menu: '找不到三点',
      no_share_item: '找不到分享菜单',
      menu_click_failed: '菜单点击失败',
      unknown: '未知',
      missing: '缺失',
    };
    return m[s] || s;
  }

  function getAccountMap(store) {
    const account = store.accountLabel || '';
    const m = store.processed?.[account] || {};
    return { account, map: m };
  }

  function renderStats() {
    const box = document.getElementById('gemini-bulk-share-stats');
    if (!box) return;
    const store = loadStore();
    const { account, map } = getAccountMap(store);
    if (!account) {
      box.textContent = '统计：请先设置账号标签。';
      return;
    }

    const vals = Object.values(map || {});
    let ok = 0;
    let okInvalid = 0;
    const byStatus = {};
    const urlCounts = {};
    for (const v of vals) {
      const s = (v && v.status) || 'unknown';
      byStatus[s] = (byStatus[s] || 0) + 1;
      if (v && v.status === 'ok') {
        if (isOkWithValidUrl(v)) ok += 1;
        else okInvalid += 1;
        const u = String(v.share_url || '').trim();
        if (u && u.includes('/share/')) urlCounts[u] = (urlCounts[u] || 0) + 1;
      }
    }
    const dupUrls = Object.values(urlCounts).filter((n) => n > 1).length;
    const fail =
      (byStatus.no_share_url || 0) +
      (byStatus.share_disabled || 0) +
      (byStatus.no_menu || 0) +
      (byStatus.no_share_item || 0) +
      (byStatus.menu_click_failed || 0);
    const trying = byStatus.trying || 0;

    const lastRecheck = store.run_control?.last_recheck;
    const recheckLine = lastRecheck
      ? `复检：总数=${lastRecheck.total || 0}，需重试=${(lastRecheck.needs || []).length}（${lastRecheck.at || ''}）`
      : '复检：未运行';

    const lines = [
      `统计（账号="${account}"）`,
      `已标记=${vals.length} | 成功=${ok} | 成功但链接异常=${okInvalid} | 失败/跳过≈${fail} | 进行中=${trying}`,
      `可疑：重复链接数=${dupUrls} | autoReload=${store.run_control?.auto_reload === false ? '关' : '开'} | reloadStreak=${Number(store.run_control?.reload_streak || 0)}`,
      `参数：maxNoNewAfterScroll=${CFG.maxNoNewAfterScroll} | scrollDetectTimeoutMs=${CFG.scrollDetectTimeoutMs} | dialogTimeoutMs=${CFG.dialogTimeoutMs}`,
      recheckLine,
    ];
    box.textContent = lines.join('\n');
  }

  function renderProcessedList() {
    const box = document.getElementById('gemini-bulk-share-list');
    const sel = document.getElementById('gemini-bulk-share-list-filter');
    if (!box) return;
    const store = loadStore();
    const { account, map } = getAccountMap(store);
    if (!account) {
      box.textContent = '请先设置账号标签，然后这里会显示已处理记录。';
      return;
    }

    const filter = String(store.ui?.list_filter || 'all');
    if (sel && sel.value !== filter) sel.value = filter;

    const items = Object.entries(map || {}).map(([key, v]) => {
      const at = v?.at || v?.last_try_at || '';
      return { key, at, v: v || {} };
    });
    items.sort((a, b) => String(b.at).localeCompare(String(a.at)));

    const filtered = items.filter((it) => {
      const v = it.v;
      if (filter === 'ok') return isOkWithValidUrl(v);
      if (filter === 'fail') return !isOkWithValidUrl(v);
      return true;
    });

    const top = filtered.slice(0, 30);
    if (!top.length) {
      box.textContent = '（暂无记录）';
      return;
    }

    const lines = top.map((it) => {
      const v = it.v;
      const title = String(v.title || '').trim() || '(无标题)';
      const status = statusToZh(v.status || 'unknown');
      const url = isOkWithValidUrl(v) ? ` ${String(v.share_url || '').trim()}` : '';
      const at = v.at || v.last_try_at || '';
      const atShort = at ? ` @${at.replace('T', ' ').replace('Z', '')}` : '';
      return `[${status}] ${title}${url}${atShort}`;
    });
    box.textContent = lines.join('\n');
  }

  function renderLog() {
    const el = document.getElementById('gemini-bulk-share-log');
    if (!el) return;
    el.textContent = state.logLines.slice(-60).join('\n');
  }

  function safeFilename(s) {
    return (s || 'account').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'account';
  }

  function dateStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function toCsv(items) {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['account', 'title', 'url', 'created_text', 'scraped_at'].map(esc).join(',');
    const lines = items.map((it) =>
      [it.account, it.title, it.url, it.created_text || '', it.scraped_at].map(esc).join(','),
    );
    return `${header}\n${lines.join('\n')}\n`;
  }

  function scrapeSharingPage(accountLabel) {
    // Heuristic: find anchors that point to gemini share links.
    const anchors = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => ({ a, href: a.getAttribute('href') || '' }))
      .filter(({ href }) => href.includes('/share/'))
      .map(({ a }) => a);

    const itemsByUrl = new Map();
    for (const a of anchors) {
      const absUrl = a.href || '';
      if (!absUrl.includes('/share/')) continue;
      if (!absUrl.includes('gemini.google.com')) continue;

      const container = findSharingItemContainer(a);
      const raw = normalizeText(container ? container.innerText : a.innerText);
      const createdText = pickCreatedText(container ? container.innerText : '');
      const title = pickTitleFromSharingText(container ? container.innerText : '', absUrl);

      const item = {
        account: accountLabel,
        title: title || '(无标题)',
        url: absUrl,
        created_text: createdText || '',
        scraped_at: nowIso(),
        raw_text: raw,
      };
      itemsByUrl.set(absUrl, item);
    }

    const items = Array.from(itemsByUrl.values()).sort((x, y) => (x.created_text || '').localeCompare(y.created_text || ''));
    return { kind: 'gemini_public_links_export', version: 1, account: accountLabel, scraped_at: nowIso(), items };
  }

  function findSharingItemContainer(anchor) {
    // Walk up to find the smallest ancestor that still looks like a single item:
    // includes the share URL and seems to contain only one share link (avoid capturing the whole page).
    let el = anchor;
    for (let i = 0; i < 10; i++) {
      const parent = el?.parentElement;
      if (!parent) break;
      const text = parent.innerText || '';
      const shareCount = (text.match(/gemini\.google\.com\/share\//g) || []).length;
      const looksLikeItem = text.includes(CFG.shareUrlNeedle) && shareCount <= 2;
      if (looksLikeItem && text.length < 1200) return parent;
      el = parent;
    }
    // Fallback: a slightly bigger chunk but still not whole page.
    return anchor.closest('li, [role="listitem"], article, section, div') || anchor.parentElement;
  }

  function pickCreatedText(text) {
    const lines = String(text || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return (
      lines.find((l) => l.startsWith('Created ') || l.includes('Created ')) ||
      lines.find((l) => l.startsWith('创建') || l.includes('创建')) ||
      ''
    );
  }

  function pickTitleFromSharingText(text, url) {
    const lines = String(text || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const bad = (l) =>
      l.includes('Your public links') ||
      l.includes('Your links are publicly available') ||
      l.includes('Gemini Apps Activity') ||
      l.includes('Opens in a new window') ||
      l.includes('Learn more') ||
      l.includes('公开链接') ||
      l.includes('链接将公开') ||
      l.includes('Gemini 应用') ||
      l.startsWith('Created ') ||
      l.startsWith('创建') ||
      l.includes(url) ||
      l.includes(CFG.shareUrlNeedle);

    // In most cases, the first non-bad line is the title.
    const title = lines.find((l) => !bad(l));
    return title || '';
  }

  async function autoScrollSharingPage() {
    // Many UIs load items lazily; make a best-effort pass to scroll and load all share links.
    if (!isOnSharingPage()) return;

    const scrollEl = document.scrollingElement || document.documentElement;
    let lastCount = countShareAnchors();
    let noNew = 0;
    let steps = 0;

    log(`公开链接页自动滚动：开始（当前链接数=${lastCount}）`);

    while (!state.stopRequested && steps < CFG.maxSharingScrollSteps && noNew < CFG.maxSharingNoNew) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      steps += 1;
      await sleep(CFG.scrollCooldownMs);

      const c = countShareAnchors();
      if (c <= lastCount) {
        noNew += 1;
        log(`公开链接页自动滚动：未加载到新条目（${noNew}/${CFG.maxSharingNoNew}），链接数=${c}`);
      } else {
        noNew = 0;
        log(`公开链接页自动滚动：加载更多（${lastCount} -> ${c}）`);
      }
      lastCount = c;
    }

    log(`公开链接页自动滚动：完成（链接数=${lastCount}，滚动步数=${steps}）`);
  }

  function countShareAnchors() {
    return Array.from(document.querySelectorAll('a[href]')).filter((a) => (a.getAttribute('href') || '').includes('/share/')).length;
  }

  function extractChatEntries() {
    // Prefer the left sidebar list entries, which usually have this test id.
    // This avoids accidentally picking up unrelated /app/... links from elsewhere in the page.
    const preferred = Array.from(document.querySelectorAll('a[data-test-id="conversation"][href]'))
      .filter((a) => {
        const href = a.getAttribute('href') || '';
        return href.startsWith('/app/') || href.startsWith('https://gemini.google.com/app/');
      })
      .filter((a) => {
        const href = a.getAttribute('href') || '';
        return href !== '/app' && href !== '/app/' && href.length > '/app/'.length;
      });

    // Fallback: heuristic scan.
    const anchors = preferred.length
      ? preferred
      : Array.from(document.querySelectorAll('a[href]'))
          .filter((a) => {
            const href = a.getAttribute('href') || '';
            return href.startsWith('/app/') || href.startsWith('https://gemini.google.com/app/');
          })
          .filter((a) => {
            const href = a.getAttribute('href') || '';
            // Ignore base /app, keep /app/<something>.
            return href !== '/app' && href !== '/app/' && href.length > '/app/'.length;
          });

    const uniq = new Map();
    for (const a of anchors) {
      const href = a.href || a.getAttribute('href') || '';
      if (!href) continue;
      if (!uniq.has(href)) uniq.set(href, a);
    }
    return Array.from(uniq.values());
  }

  async function collectAllChatsFromSidebar({ mode } = {}) {
    // Collect chat entries by auto-scrolling the left sidebar.
    // This is used by "复检" to ensure we compare against the *full* loaded list (not only visible items).
    const initialEntries = await waitFor(
      () => {
        const e = extractChatEntries();
        return e.length ? e : null;
      },
      { timeoutMs: 60000, intervalMs: 500 },
    );
    if (!initialEntries) return [];

    const scrollContainer = findScrollContainerFor(initialEntries);
    try {
      // Start from the top so we don't miss earlier items.
      scrollContainer.scrollTop = 0;
    } catch {
      // ignore
    }
    await sleep(600);

    const seen = new Map();
    const absorbVisible = () => {
      const es = extractChatEntries();
      let added = 0;
      for (const a of es) {
        const href = a.href || a.getAttribute('href') || '';
        const title = normalizeText(a.innerText) || normalizeText(a.getAttribute('aria-label')) || '(无标题)';
        const key = href || title;
        if (!key) continue;
        if (!seen.has(key)) {
          seen.set(key, { key, href, title });
          added += 1;
        }
      }
      return { visible: es.length, added, unique: seen.size };
    };

    const first = absorbVisible();
    log(`复检滚动：开始（可见=${first.visible}，累计唯一=${first.unique}）。`);

    let noNew = 0;
    let steps = 0;
    const maxNoNew = Number(CFG.maxNoNewAfterScroll || 12);
    const maxSteps = Number(CFG.maxScrollSteps || 2000);

    while (!state.stopRequested && steps < maxSteps && noNew < maxNoNew) {
      const es = extractChatEntries();
      if (!es.length) break;
      const before = seen.size;

      // Scroll down a bit.
      try {
        es[es.length - 1].scrollIntoView({ block: 'end' });
      } catch {
        // ignore
      }
      try {
        scrollContainer.scrollTop = scrollContainer.scrollTop + Math.floor(scrollContainer.clientHeight * 0.85);
      } catch {
        // ignore
      }
      steps += 1;
      await sleep(CFG.scrollCooldownMs);

      const waitMs = Math.min(CFG.scrollDetectTimeoutMs + noNew * 4000, 30000);
      const increased = await waitFor(
        () => {
          const cur = absorbVisible();
          return cur.unique > before ? cur : null;
        },
        { timeoutMs: waitMs, intervalMs: 500 },
      );

      const after = seen.size;
      if (!increased) {
        noNew += 1;
        log(`复检滚动：未加载到新对话（${noNew}/${maxNoNew}），等待=${waitMs}ms，累计唯一=${after}。`);
      } else {
        noNew = 0;
        log(`复检滚动：加载更多（${before} -> ${after}），可见=${increased.visible}。`);
      }

      // Be kind to the UI.
      if (mode === 'recheck') await sleep(150);
    }

    log(`复检滚动：完成（steps=${steps}，累计唯一=${seen.size}）。`);
    return Array.from(seen.values());
  }

  function countChatAnchors(root) {
    if (!root) return 0;
    return Array.from(root.querySelectorAll('a[href]')).filter((a) => {
      const href = a.getAttribute('href') || '';
      return href.startsWith('/app/') || href.startsWith('https://gemini.google.com/app/');
    }).length;
  }

  function findScrollContainerFor(entries) {
    if (!entries.length) return document.scrollingElement || document.documentElement;
    // Prefer a scrollable ancestor that contains the first entry.
    let el = entries[0].parentElement;
    while (el && el !== document.body) {
      const style = window.getComputedStyle(el);
      const overflowY = style.overflowY;
      const scrollable = (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20;
      if (scrollable) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function findChatRow(anchor) {
    // Prefer list-item-like containers (usually one conversation per container).
    const listItem = anchor.closest('li, [role="listitem"], mat-list-item');
    if (listItem) return listItem;

    // Otherwise, walk up to find a container that still seems to represent a single chat row.
    // Avoid returning very large containers that include many chats (mis-click risk).
    let el = anchor.parentElement;
    for (let i = 0; i < 12 && el; i++) {
      if (countChatAnchors(el) <= 1) return el;
      el = el.parentElement;
    }

    return anchor.parentElement || anchor;
  }

  function findMenuTriggerIn(root) {
    if (!root) return null;
    // Gemini currently uses this test id for the "..." actions menu.
    const byTestId = root.querySelector('button[data-test-id="actions-menu-button"]');
    if (byTestId) return byTestId;
    // Prefer any element that explicitly opens a menu.
    const haspopup = Array.from(root.querySelectorAll('[aria-haspopup="menu"]'));
    if (haspopup.length) {
      const btn = haspopup.find((el) => el.tagName === 'BUTTON');
      return btn || haspopup[0];
    }

    // Otherwise, try aria-label heuristics on clickable elements.
    const clickables = Array.from(root.querySelectorAll('button, [role="button"]'));
    const byAria = clickables.find((el) => {
      const al = (el.getAttribute('aria-label') || '').toLowerCase();
      return al.includes('more') || al.includes('options') || al.includes('menu');
    });
    if (byAria) return byAria;

    // Fallback: last button in the row is often the "..." menu.
    const buttons = clickables.filter((el) => el.tagName === 'BUTTON');
    return buttons.length ? buttons[buttons.length - 1] : null;
  }

  function findMenuTrigger(row) {
    return findMenuTriggerIn(row);
  }

  function hoverElement(el) {
    if (!el) return;
    try {
      el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, view: window }));
    } catch {
      // ignore
    }
  }

  function findOpenMenu() {
    // Prefer the *visible* (most recently opened) menu in the overlay.
    const menus = Array.from(document.querySelectorAll('[role="menu"]')).filter(isVisible);
    if (menus.length) return menus[menus.length - 1];

    // Fallbacks for UI variants.
    const mdcPanels = Array.from(document.querySelectorAll('mat-menu-panel, .mat-mdc-menu-panel, .mdc-menu')).filter(isVisible);
    if (mdcPanels.length) return mdcPanels[mdcPanels.length - 1];

    const listboxes = Array.from(document.querySelectorAll('.cdk-overlay-container [role="listbox"]')).filter(isVisible);
    if (listboxes.length) return listboxes[listboxes.length - 1];

    return null;
  }

  function findShareMenuItem(menuRoot) {
    if (!menuRoot) return null;
    const byTestId = Array.from(menuRoot.querySelectorAll('[data-test-id]')).find((el) => {
      const v = (el.getAttribute('data-test-id') || '').toLowerCase();
      return v.includes('share');
    });
    if (byTestId) return byTestId;

    const candidates = Array.from(menuRoot.querySelectorAll('[role="menuitem"], button, [role="button"], li, div'))
      .map((el) => ({ el, text: normalizeText(el.innerText) }))
      .filter((x) => x.text);

    // Prefer more specific labels first (needle priority), not DOM order.
    for (const needle of CFG.shareMenuTexts) {
      const hit = candidates.find((x) => x.text.toLowerCase().includes(needle.toLowerCase()));
      if (hit) return hit.el;
    }
    // Fallback: search by partial "share" in any language.
    const alt = candidates.find((x) => x.text.toLowerCase().includes('share'));
    return alt ? alt.el : null;
  }

  function isDisabledEl(el) {
    if (!el) return false;
    if (el.disabled === true) return true;
    const ariaDisabled = (el.getAttribute && el.getAttribute('aria-disabled')) || '';
    if (ariaDisabled === 'true') return true;
    const cls = String(el.className || '');
    if (cls.includes('disabled') || cls.includes('mdc-list-item--disabled') || cls.includes('mat-mdc-menu-item-disabled')) return true;
    const style = window.getComputedStyle(el);
    if (style && style.pointerEvents === 'none') return true;
    return false;
  }

  function findShareDialog() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    if (!dialogs.length) return null;
    // Prefer the most recent dialog containing the share URL needle.
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      const t = d.innerText || '';
      if (t.includes(CFG.shareUrlNeedle) || t.toLowerCase().includes('shareable public link')) return d;
    }
    return dialogs[dialogs.length - 1];
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function findShareUrlInText(text) {
    const t = String(text || '');
    const m =
      t.match(/https?:\/\/gemini\.google\.com\/share\/[a-z0-9]+/i) ||
      t.match(/gemini\.google\.com\/share\/[a-z0-9]+/i);
    if (!m) return null;
    const u = m[0];
    return u.startsWith('http') ? u : `https://${u}`;
  }

  function findShareUrlFromOverlays() {
    const overlay = findActiveOverlayRoot();
    if (overlay) {
      // Many UIs render the link inside an <input> value (not in innerText).
      const inputs = Array.from(overlay.querySelectorAll('input, textarea'));
      for (const el of inputs) {
        const v = (el.value || '').trim();
        if (!v) continue;
        if (v.includes('/share/')) return findShareUrlInText(v) || v;
      }

      // Some copy buttons store the URL in an attribute.
      const attrEls = Array.from(overlay.querySelectorAll('[data-clipboard-text], [data-share-url]'));
      for (const el of attrEls) {
        const v = (el.getAttribute('data-clipboard-text') || el.getAttribute('data-share-url') || '').trim();
        if (v.includes('/share/')) return findShareUrlInText(v) || v;
      }

      // Try explicit anchors first.
      const a = overlay.querySelector('a[href*="/share/"]');
      if (a && a.href) return a.href;

      // Then scan overlay text.
      const url = findShareUrlInText(overlay.innerText || '');
      if (url) return url;
    }

    return null;
  }

  function findActiveOverlayRoot() {
    // Prefer the last visible overlay pane (Angular CDK overlays).
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane')).filter(isVisible);
    if (panes.length) return panes[panes.length - 1];

    // Fallback: visible dialogs.
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible);
    if (dialogs.length) return dialogs[dialogs.length - 1];

    return null;
  }

  // NOTE: we intentionally do not treat "copied to clipboard" toasts as success.
  // The authoritative proof of success is: a /share/ URL is present in the share UI,
  // and later appears on https://gemini.google.com/sharing.

  function closeDialog(dialog) {
    if (!dialog) return;
    const closeBtn =
      dialog.querySelector('button[aria-label*="Close"]') ||
      dialog.querySelector('button[aria-label*="Dismiss"]');
    if (closeBtn) {
      closeBtn.click();
      return;
    }
    // Fallback: ESC key.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
  }

  function closeAnyOverlay() {
    // Share UI might be dialog, bottom-sheet, or just a transient overlay.
    // Best-effort close order: close button -> backdrop click -> ESC.
    try {
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible).slice(-1)[0];
      if (dialog) closeDialog(dialog);
    } catch {
      // ignore
    }

    try {
      const backdrops = Array.from(document.querySelectorAll('.cdk-overlay-backdrop')).filter(isVisible);
      if (backdrops.length) backdrops[backdrops.length - 1].click();
    } catch {
      // ignore
    }

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
  }

  function requestSoftReset(reason) {
    // Some Gemini UI bugs "stick" (e.g. Share action becomes disabled across chats).
    // A full reload usually clears the state. We only auto-reload if enabled.
    try {
      const store = loadStore();
      store.run_control ||= {};
      if (store.run_control.auto_reload === false) return false;

      store.run_control.resume_after_reload = true;
      store.run_control.resume_reason = reason || '';
      store.run_control.reload_streak = Number(store.run_control.reload_streak || 0) + 1;
      store.run_control.last_reload_at = nowIso();
      saveStore(store);

      log(`触发自动刷新：原因=${reason || ''}，连续刷新次数=${store.run_control.reload_streak}`);

      // Avoid infinite loops.
      if (store.run_control.reload_streak > 6) {
        log('自动刷新次数过多，已自动关闭 autoReload。请手动刷新页面后再继续，并检查网络/界面是否异常。');
        store.run_control.auto_reload = false;
        store.run_control.resume_after_reload = false;
        saveStore(store);
        return false;
      }

      setTimeout(() => {
        try {
          // Empirically, Gemini can get "stuck" if we reload while staying on a specific chat URL.
          // Navigating back to the app home ("/app") before reloading is more stable.
          const appHome = 'https://gemini.google.com/app';
          const isOnHome = location.pathname === '/app' || location.pathname === '/app/';
          if (!isOnHome) {
            location.replace(appHome);
            return;
          }
          // Already on home: do a hard reload to clear sticky UI state.
          location.reload();
        } catch {
          // ignore
        }
      }, 400);
      return true;
    } catch {
      return false;
    }
  }

  async function recheckCurrentAppList() {
    if (!isOnAppPage()) return;
    const store = loadStore();
    const account = store.accountLabel;
    if (!account) return;
    store.processed ||= {};
    store.processed[account] ||= {};

    log(`开始复检：将自动向下滚动加载对话列表，并对比“已成功分享”的记录是否有缺失。账号="${account}"`);

    const chats = await collectAllChatsFromSidebar({ mode: 'recheck' });
    if (!chats.length) {
      log('复检失败：未能收集到任何对话条目。请确认左侧栏已展开/可见，然后重试。');
      return;
    }

    const map = store.processed[account] || {};

    const findPrev = ({ key, href, title }) => {
      if (map[key]) return { foundKey: key, v: map[key] };
      if (href) {
        for (const [k, v] of Object.entries(map)) {
          if (v && v.href === href) return { foundKey: k, v };
        }
      }
      if (title) {
        let best = null;
        for (const [k, v] of Object.entries(map)) {
          if (!v) continue;
          if (String(v.title || '').trim() !== title) continue;
          if (!best) best = { foundKey: k, v };
          if (isOkWithValidUrl(v)) return { foundKey: k, v };
        }
        return best;
      }
      return null;
    };

    const needs = [];
    let okCount = 0;
    for (const it of chats) {
      const href = it.href || '';
      const title = it.title || '(无标题)';
      const key = it.key || href || title;
      const prev = findPrev({ key, href, title });
      const v = prev ? prev.v : null;
      if (isOkWithValidUrl(v)) {
        okCount += 1;
        continue;
      }
      needs.push({
        key: (prev && prev.foundKey) || key,
        href,
        title,
        prev_status: v ? String(v.status || '') : 'missing',
      });
    }

    store.run_control ||= {};
    store.run_control.last_recheck = {
      at: nowIso(),
      total: chats.length,
      ok: okCount,
      needs,
    };
    saveStore(store);

    log(`复检完成：总数=${chats.length}，已成功=${okCount}，需重试=${needs.length}。`);
    if (needs.length) {
      const sample = needs
        .slice(0, 8)
        .map((x) => `- ${x.title}（${statusToZh(x.prev_status || 'missing')}）`)
        .join('\n');
      log(`需重试示例（最多 8 条）：\n${sample}`);
      log('如需让脚本重跑这些条目：点击「重置复检缺失」→ 再点「开始批量分享」。');
    }
    renderAccount();
  }

  async function runBulkShare() {
    const store = loadStore();
    const account = store.accountLabel;
    store.processed[account] ||= {};

    patchClipboardWriteText();
    try {
      log(`开始批量分享。账号="${account}"`);

      // After reload, Gemini may need time to render the left chat list. Wait instead of exiting early.
      const initialEntries = await waitFor(
        () => {
          const e = extractChatEntries();
          return e.length ? e : null;
        },
        { timeoutMs: 60000, intervalMs: 500 },
      );
      if (!initialEntries) {
        log('暂未检测到左侧对话列表。请确认左侧栏已展开/可见，然后重试。');
        return;
      }

    let processedInThisRun = 0;
    let lastCount = 0;
    let noNewAfterScroll = 0;
    let scrollSteps = 0;

    while (!state.stopRequested) {
      if (processedInThisRun >= CFG.maxChatsPerRun) {
        log(`达到单次上限 maxChatsPerRun=${CFG.maxChatsPerRun}，停止。`);
        break;
      }
      if (scrollSteps >= CFG.maxScrollSteps) {
        log(`达到滚动上限 maxScrollSteps=${CFG.maxScrollSteps}，停止。`);
        break;
      }

      const entries = extractChatEntries();
      const totalSeen = entries.length;

      if (!entries.length) {
        log('暂未检测到左侧对话列表。请确认左侧栏已展开/可见，然后重试。');
        break;
      }

      const scrollContainer = findScrollContainerFor(entries);

      const todo = entries
        .map((a) => {
          const href = a.href || a.getAttribute('href') || '';
          const title = normalizeText(a.innerText) || normalizeText(a.getAttribute('aria-label')) || '(无标题)';
          const key = href || title;
          return { a, href, title, key };
        })
        .filter((x) => {
          const prev = store.processed[account][x.key];
          if (!prev) return true;
          if (prev.status === 'ok') {
            const u = String(prev.share_url || '').trim();
            // Backward-compat: older script versions might have stored ok without a URL.
            if (!u || !u.includes('/share/')) return true;
            return false;
          }
          const tries = Number(prev.tries || 0);
          return tries < CFG.maxRetriesPerChat;
        });

      if (!todo.length) {
        // Scroll for more items.
        try {
          // scrollIntoView is often more reliable than manually scrolling the container,
          // because it targets the correct scrollable ancestor (sidebar list).
          entries[entries.length - 1].scrollIntoView({ block: 'end' });
        } catch {
          // ignore
        }
        try {
          scrollContainer.scrollTop = scrollContainer.scrollTop + Math.floor(scrollContainer.clientHeight * 0.85);
        } catch {
          // ignore
        }
        scrollSteps += 1;
        await sleep(CFG.scrollCooldownMs);

        // Slow network can delay sidebar list hydration; wait a bit for the count to increase.
        const waitMs = Math.min(CFG.scrollDetectTimeoutMs + noNewAfterScroll * 4000, 30000);
        const increasedTo = await waitFor(
          () => {
            const n = extractChatEntries().length;
            return n > lastCount ? n : null;
          },
          { timeoutMs: waitMs, intervalMs: 500 },
        );
        const totalSeen2 = increasedTo || extractChatEntries().length;
        if (!increasedTo) {
          noNewAfterScroll += 1;
          log(`滚动加载：未加载到新对话（${noNewAfterScroll}/${CFG.maxNoNewAfterScroll}），等待=${waitMs}ms。`);
        } else {
          noNewAfterScroll = 0;
          log(`滚动加载：已加载更多对话（${lastCount} -> ${totalSeen2}）。`);
        }
        lastCount = Math.max(lastCount, totalSeen2);

        if (noNewAfterScroll >= CFG.maxNoNewAfterScroll) {
          log('滚动到底部仍未加载到新对话，认为已处理完可见范围。');
          break;
        }
        continue;
      }

      const next = todo[0];
      next.a.scrollIntoView({ block: 'center' });
      await sleep(150);

      // Track tries so we can retry transient failures without resetting everything.
      const prev = store.processed[account][next.key] || {};
      const tries = Number(prev.tries || 0) + 1;
      store.processed[account][next.key] = {
        ...prev,
        status: 'trying',
        title: next.title,
        href: next.href,
        tries,
        last_try_at: nowIso(),
      };
      store.run_control ||= {};
      store.run_control.last_target = { title: next.title, href: next.href, key: next.key, tries, at: nowIso() };
      saveStore(store);
      renderAccount();

      log(`准备分享：(${processedInThisRun + 1}) "${next.title}"（尝试 ${tries}/${CFG.maxRetriesPerChat}）`);

      const row = findChatRow(next.a);
      // Some UIs only render the "..." button on hover.
      hoverElement(row);
      await sleep(120);

      let trigger = findMenuTriggerIn(row) || findMenuTrigger(row);
      if (!trigger && row && row.parentElement && countChatAnchors(row.parentElement) <= 1) {
        // Sometimes the row container is a nested wrapper; allow a *safe* one-level fallback.
        hoverElement(row.parentElement);
        await sleep(120);
        trigger = findMenuTriggerIn(row.parentElement);
      }
      if (!trigger) {
        const buttonsInRow = row ? row.querySelectorAll('button').length : 0;
        const roleButtonsInRow = row ? row.querySelectorAll('[role="button"]').length : 0;
        const anchorsInRow = row ? countChatAnchors(row) : 0;
        log(
          `跳过：找不到“三个点/更多”按钮，标题="${next.title}"（buttons=${buttonsInRow}, roleButtons=${roleButtonsInRow}, chatAnchors=${anchorsInRow}）`,
        );
        store.processed[account][next.key] = {
          status: 'no_menu',
          title: next.title,
          href: next.href,
          at: nowIso(),
          tries,
          debug: {
            buttons: buttonsInRow,
            roleButtons: roleButtonsInRow,
            chatAnchors: anchorsInRow,
            rowTag: row ? row.tagName : '',
          },
        };
        saveStore(store);
        renderAccount();
        continue;
      }

      try {
        trigger.click();
      } catch (e) {
        log(`跳过：点击“三个点/更多”按钮失败，标题="${next.title}"（${String(e)}）`);
        store.processed[account][next.key] = { status: 'menu_click_failed', title: next.title, href: next.href, at: nowIso(), tries };
        saveStore(store);
        renderAccount();
        continue;
      }

      const menu = await waitFor(findOpenMenu, { timeoutMs: CFG.menuOpenTimeoutMs, intervalMs: CFG.uiPollIntervalMs });
      const shareItem = menu ? findShareMenuItem(menu) : null;
      if (!shareItem) {
        // Try to close any opened menu via ESC.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
        log(`跳过：菜单里找不到“分享对话”选项，标题="${next.title}"`);
        store.processed[account][next.key] = { status: 'no_share_item', title: next.title, href: next.href, at: nowIso(), tries };
        saveStore(store);
        renderAccount();
        continue;
      }

      const shareDisabled = isDisabledEl(shareItem);
      if (shareDisabled) {
        log(`警告：分享按钮看起来是灰色/不可点，标题="${next.title}"（仍会尝试；若无链接则自动刷新重试）`);
      }

      log(`点击菜单项：${normalizeText(shareItem.innerText)}（标题="${next.title}"）`);
      const armAt = Date.now();
      try {
        shareItem.click();
      } catch {
        // ignore
      }

      // Proof-oriented: treat as success only after we observe a /share/ URL written *after* this click.
      // Primary signal: navigator.clipboard.writeText argument (captured via patchClipboardWriteText).
      // Fallback: visible overlay contains a /share/ URL (and it's not the stale previous one).
      const dialogWaitMs = shareDisabled ? 6000 : Math.min(CFG.dialogTimeoutMs + (tries - 1) * 20000, 120000);
      const shareFound = await waitFor(
        () => {
          const clipUrl = getShareUrlFromClipboardSince(armAt);
          if (clipUrl) return { url: clipUrl, via: 'clipboard' };

          const uiUrl = findShareUrlFromOverlays();
          if (!uiUrl) return null;
          const urlChanged = uiUrl !== state.lastDetectedShareUrl;
          // We prefer URL change as the proof signal. overlayChanged alone is too weak and can lead to duplicates.
          if (urlChanged) return { url: uiUrl, via: 'ui' };
          return null;
        },
        { timeoutMs: dialogWaitMs, intervalMs: CFG.uiPollIntervalMs },
      );
      if (!shareFound) {
        if (state.stopRequested) break;
        if (shareDisabled) {
          log(`警告：分享按钮灰色且未检测到链接，标题="${next.title}"（将自动刷新后重试）`);
          closeAnyOverlay();
          store.processed[account][next.key] = { status: 'share_disabled', title: next.title, href: next.href, at: nowIso(), tries };
          saveStore(store);
          renderAccount();
          if (!state.stopRequested && requestSoftReset('share_disabled')) return;
          continue;
        }

        log(`警告：未检测到分享链接，标题="${next.title}"（将重试；必要时自动刷新）`);
        closeAnyOverlay();
        store.processed[account][next.key] = { status: 'no_share_url', title: next.title, href: next.href, at: nowIso(), tries };
        saveStore(store);
        renderAccount();
        if (!state.stopRequested && requestSoftReset('no_share_url')) return;
        continue;
      }

      state.lastDetectedShareUrl = shareFound.url;
      log(`检测到分享链接（${shareFound.via}）：${shareFound.url}`);
      closeAnyOverlay();
      await sleep(180);

      store.processed[account][next.key] = {
        status: 'ok',
        title: next.title,
        href: next.href,
        at: nowIso(),
        tries,
        share_url: shareFound.url,
      };
      // A successful share is a good signal that UI state is healthy again.
      store.run_control ||= {};
      store.run_control.reload_streak = 0;
      saveStore(store);
      renderAccount();
      processedInThisRun += 1;

      log(`已分享（本次第 ${processedInThisRun} 条）："${next.title}"`);
      await sleep(CFG.perChatCooldownMs);
    }

      log('批量分享已结束。');
    } finally {
      unpatchClipboardWriteText();
    }
  }

  // Init
  try {
    ensurePanel();
    // Keep the panel alive across SPA navigations / re-renders.
    setInterval(() => {
      try {
        if (!document.getElementById('gemini-bulk-share-panel')) ensurePanel();
      } catch {
        // ignore
      }
    }, 1000);

    // Auto-resume only when the script itself requested a reload.
    if (isOnAppPage()) {
      const store = loadStore();
      store.run_control ||= {};
      if (store.run_control.resume_after_reload) {
        store.run_control.resume_after_reload = false;
        saveStore(store);
        setTimeout(() => {
          try {
            if (state.running) return;
            if (!store.accountLabel) return;
            state.running = true;
            state.stopRequested = false;
            const last = store.run_control?.last_target?.title ? `，上次卡住="${store.run_control.last_target.title}"` : '';
            log(`自动续跑：刷新后继续（原因=${store.run_control.resume_reason || ''}${last}）`);
            runBulkShare().finally(() => {
              state.running = false;
              state.stopRequested = false;
            });
          } catch {
            // ignore
          }
        }, 1200);
      }
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[GeminiBulkShare] init failed:', e);
  }
})();
