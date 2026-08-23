// ==UserScript==
// @name         Gemini 批量分享 + 导出公开链接
// @namespace    https://local.tools/
// @version      0.1.6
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

  const RUNTIME_MARKER_ID = 'gemini-bulk-share-runtime-v1';
  if (document.getElementById(RUNTIME_MARKER_ID)) return;
  const runtimeMarker = document.createElement('meta');
  runtimeMarker.id = RUNTIME_MARKER_ID;
  document.documentElement.appendChild(runtimeMarker);

  // Cheap signal to confirm the userscript is running (check DevTools Console).
  // eslint-disable-next-line no-console
  console.log('[GeminiBulkShare] userscript loaded:', location.href);

  const STORAGE_KEY = '__gemini_bulk_share_v1';
  const PANEL_MODE_KEY = '__gemini_extension_panel_mode_v1';
  const LIST_FILTER_STORAGE_KEY = '__gemini_bulk_share_list_filter_v1';
  const IMPORT_LEGACY_STORAGE_KEY = '__gemini_bulk_import_v1';

  function getPanelMode() {
    return localStorage.getItem(PANEL_MODE_KEY) === 'import' ? 'import' : 'share';
  }

  function setPanelMode(mode) {
    localStorage.setItem(PANEL_MODE_KEY, mode === 'import' ? 'import' : 'share');
    window.dispatchEvent(new CustomEvent('gemini-extension-panel-mode-change'));
  }

  function isExtensionOpenRequest() {
    try {
      return new URL(location.href).searchParams.get('gemini_extension_open') === '1';
    } catch {
      return false;
    }
  }

  function normalizeListFilter(value) {
    return ['all', 'ok', 'fail'].includes(value) ? value : 'all';
  }

  function getListFilter(store) {
    const saved = localStorage.getItem(LIST_FILTER_STORAGE_KEY);
    return normalizeListFilter(saved || store?.ui?.list_filter);
  }

  function setListFilter(value) {
    localStorage.setItem(LIST_FILTER_STORAGE_KEY, normalizeListFilter(value));
  }

  function enableImportPanelState() {
    try {
      const raw = localStorage.getItem(IMPORT_LEGACY_STORAGE_KEY);
      if (!raw) return;
      const value = JSON.parse(raw);
      value.ui ||= {};
      value.ui.panel_closed = false;
      localStorage.setItem(IMPORT_LEGACY_STORAGE_KEY, JSON.stringify(value));
    } catch {
      // ignore malformed legacy state
    }
  }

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
    shareUrlNeedles: ['gemini.google.com/share/', 'share.gemini.google/'],

    // Timing knobs (ms)
    uiPollIntervalMs: 200,
    menuOpenTimeoutMs: 5000,
    dialogTimeoutMs: 60000,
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
    const payload = {
      ...next,
      ui: { ...(next?.ui || {}), list_filter: getListFilter(next) },
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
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

  function containsShareNeedle(value) {
    const text = String(value || '').toLowerCase();
    return CFG.shareUrlNeedles.some((needle) => text.includes(needle));
  }

  function isGeminiShareUrl(value) {
    try {
      const url = new URL(String(value || '').trim(), location.origin);
      if (url.hostname === 'gemini.google.com') return /^\/share\/[^/]+/i.test(url.pathname);
      if (url.hostname === 'share.gemini.google') return /^\/[^/]+/i.test(url.pathname);
    } catch {
      // ignore malformed URLs
    }
    return false;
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

  function getSelectionConfig(store) {
    const control = store?.run_control || {};
    return {
      active: control.selection_active === true,
      keys: Array.isArray(control.selection_keys) ? control.selection_keys.filter(Boolean) : [],
      items: Array.isArray(control.selection_items) ? control.selection_items : [],
      cachedAt: String(control.selection_cached_at || ''),
    };
  }

  function normalizeSelectionItems(items) {
    const uniqueItems = [];
    const seen = new Set();
    for (const item of items || []) {
      const key = item.key || item.href || item.title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      uniqueItems.push({ key, href: item.href || '', title: item.title || '(无标题)' });
    }
    return uniqueItems;
  }

  function getCachedSelectionItems(store) {
    const selection = getSelectionConfig(store);
    if (!selection.cachedAt) return [];
    return normalizeSelectionItems(selection.items);
  }

  function cacheSelectionItems(items) {
    const next = loadStore();
    next.run_control ||= {};
    const normalized = normalizeSelectionItems(items);
    next.run_control.selection_items = normalized;
    next.run_control.selection_cached_at = nowIso();
    saveStore(next);
    return normalized;
  }

  function shareUrlId(value) {
    const text = String(value || '').trim();
    const match = text.match(/(?:gemini\.google\.com\/share\/|share\.gemini\.google\/)([^/?#]+)/i);
    return match ? match[1] : '';
  }

  function filterSharingItemsBySelection(items, store) {
    const selection = getSelectionConfig(store);
    if (!selection.active) return items;

    const map = store.processed?.[store.accountLabel] || {};
    const selectedIds = new Set(
      selection.keys
        .map((key) => shareUrlId(map[key]?.share_url))
        .filter(Boolean),
    );
    if (selectedIds.size) return items.filter((item) => selectedIds.has(shareUrlId(item.url)));

    const selectedTitles = new Set(
      selection.items.map((item) => normalizeText(item.title)).filter(Boolean),
    );
    return items.filter((item) => selectedTitles.has(normalizeText(item.title)));
  }

  function removeSelectionDialog() {
    document.getElementById('gemini-bulk-share-selection')?.remove();
  }

  // 仅允许拖动标题栏空白处，避免抢占按钮和输入控件的交互。
  function makeWindowDraggable(windowEl, dragHandle) {
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;
    dragHandle.style.cursor = 'grab';
    dragHandle.style.touchAction = 'none';

    const place = (left, top) => {
      const rect = windowEl.getBoundingClientRect();
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
      const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
      windowEl.style.left = `${Math.round(Math.min(Math.max(left, margin), maxLeft))}px`;
      windowEl.style.top = `${Math.round(Math.min(Math.max(top, margin), maxTop))}px`;
    };

    dragHandle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || (event.target instanceof Element && event.target.closest('button, input, select, textarea, label, a'))) return;
      const rect = windowEl.getBoundingClientRect();
      windowEl.style.position = 'fixed';
      windowEl.style.right = 'auto';
      windowEl.style.bottom = 'auto';
      windowEl.style.transform = 'none';
      place(rect.left, rect.top);
      offsetX = event.clientX - rect.left;
      offsetY = event.clientY - rect.top;
      dragging = true;
      dragHandle.style.cursor = 'grabbing';
      dragHandle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    dragHandle.addEventListener('pointermove', (event) => {
      if (dragging) place(event.clientX - offsetX, event.clientY - offsetY);
    });
    const stopDragging = (event) => {
      if (!dragging) return;
      dragging = false;
      dragHandle.style.cursor = 'grab';
      if (dragHandle.hasPointerCapture(event.pointerId)) dragHandle.releasePointerCapture(event.pointerId);
    };
    dragHandle.addEventListener('pointerup', stopDragging);
    dragHandle.addEventListener('pointercancel', stopDragging);
  }

  function removeTextInputDialog() {
    document.getElementById('gemini-bulk-text-input-dialog')?.remove();
  }

  function requestTextInput({ title, hint, initialValue = '', placeholder = '', submitLabel = '确定', danger = false, allowEmpty = true, onInput } = {}) {
    removeTextInputDialog();
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.id = 'gemini-bulk-text-input-dialog';
      overlay.style.position = 'fixed';
      overlay.style.inset = '0';
      overlay.style.zIndex = '2147483647';
      overlay.style.display = 'flex';
      overlay.style.alignItems = 'center';
      overlay.style.justifyContent = 'center';
      overlay.style.padding = '12px';
      overlay.style.background = 'rgba(0,0,0,0.48)';

      const dialog = document.createElement('section');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.style.width = 'min(460px, calc(100vw - 24px))';
      dialog.style.padding = '16px';
      dialog.style.color = '#fff';
      dialog.style.background = 'rgba(25,25,25,0.98)';
      dialog.style.border = '1px solid rgba(255,255,255,0.2)';
      dialog.style.borderRadius = '10px';
      dialog.style.boxShadow = '0 18px 60px rgba(0,0,0,0.45)';
      overlay.appendChild(dialog);

      const heading = document.createElement('div');
      heading.textContent = title || '输入内容';
      heading.style.fontSize = '16px';
      heading.style.fontWeight = '700';
      heading.style.marginBottom = '8px';
      dialog.appendChild(heading);

      const hintEl = document.createElement('div');
      hintEl.textContent = hint || '';
      hintEl.style.marginBottom = '10px';
      hintEl.style.color = 'rgba(255,255,255,0.68)';
      hintEl.style.fontSize = '12px';
      hintEl.style.lineHeight = '1.45';
      dialog.appendChild(hintEl);

      const input = document.createElement('input');
      input.type = 'text';
      input.value = initialValue;
      input.placeholder = placeholder;
      input.style.width = '100%';
      input.style.boxSizing = 'border-box';
      input.style.padding = '9px 10px';
      input.style.border = '1px solid rgba(255,255,255,0.25)';
      input.style.borderRadius = '8px';
      input.style.color = '#fff';
      input.style.background = 'rgba(255,255,255,0.08)';
      dialog.appendChild(input);

      const status = document.createElement('div');
      status.style.minHeight = '18px';
      status.style.marginTop = '6px';
      status.style.color = 'rgba(255,255,255,0.62)';
      status.style.fontSize = '11px';
      dialog.appendChild(status);

      const footer = document.createElement('div');
      footer.style.display = 'flex';
      footer.style.justifyContent = 'flex-end';
      footer.style.gap = '8px';
      footer.style.marginTop = '10px';
      dialog.appendChild(footer);

      const cancel = document.createElement('button');
      cancel.textContent = '取消';
      const submit = document.createElement('button');
      submit.textContent = submitLabel;
      for (const button of [cancel, submit]) {
        button.style.padding = '7px 10px';
        button.style.border = '1px solid rgba(255,255,255,0.22)';
        button.style.borderRadius = '8px';
        button.style.color = '#fff';
        button.style.cursor = 'pointer';
      }
      cancel.style.background = 'rgba(255,255,255,0.08)';
      submit.style.background = danger ? '#b3261e' : '#1a73e8';
      footer.appendChild(cancel);
      footer.appendChild(submit);

      const finish = (value) => {
        overlay.remove();
        resolve(value);
      };
      const update = () => {
        const value = input.value.trim();
        submit.disabled = !allowEmpty && !value;
        submit.style.opacity = submit.disabled ? '0.5' : '1';
        status.textContent = typeof onInput === 'function' ? (onInput(value) || '') : '';
      };
      cancel.addEventListener('click', () => finish(null));
      submit.addEventListener('click', () => {
        const value = input.value.trim();
        if (!allowEmpty && !value) return;
        finish(value);
      });
      input.addEventListener('input', update);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') finish(null);
        if (event.key === 'Enter' && !event.isComposing) submit.click();
      });
      overlay.addEventListener('mousedown', (event) => {
        if (event.target === overlay) finish(null);
      });

      document.body.appendChild(overlay);
      update();
      input.focus();
      input.select();
    });
  }

  function openChatSelectionDialog(items, { selectedKeys } = {}) {
    removeSelectionDialog();
    const uniqueItems = normalizeSelectionItems(items);
    if (!uniqueItems.length) return;

    const store = loadStore();
    const previous = getSelectionConfig(store);
    const previousKeys = new Set(selectedKeys || (previous.active ? previous.keys : uniqueItems.map((item) => item.key)));
    const selected = new Set(uniqueItems.filter((item) => previousKeys.has(item.key)).map((item) => item.key));

    const overlay = document.createElement('div');
    overlay.id = 'gemini-bulk-share-selection';
    overlay.style.position = 'fixed';
    overlay.style.inset = '0';
    overlay.style.zIndex = '2147483646';
    overlay.style.display = 'flex';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';
    overlay.style.padding = '12px';
    overlay.style.background = 'rgba(0,0,0,0.48)';

    const dialog = document.createElement('section');
    dialog.style.width = 'min(680px, calc(100vw - 24px))';
    dialog.style.maxHeight = 'min(760px, calc(100vh - 24px))';
    dialog.style.display = 'flex';
    dialog.style.flexDirection = 'column';
    dialog.style.padding = '16px';
    dialog.style.color = '#fff';
    dialog.style.background = 'rgba(25,25,25,0.98)';
    dialog.style.border = '1px solid rgba(255,255,255,0.2)';
    dialog.style.borderRadius = '12px';
    dialog.style.boxShadow = '0 18px 60px rgba(0,0,0,0.45)';
    overlay.appendChild(dialog);

    const header = document.createElement('div');
    header.style.display = 'flex';
    header.style.alignItems = 'center';
    header.style.justifyContent = 'space-between';
    header.style.gap = '10px';
    header.style.marginBottom = '8px';
    dialog.appendChild(header);

    const heading = document.createElement('div');
    heading.textContent = '选择要分享的对话';
    heading.style.fontSize = '16px';
    heading.style.fontWeight = '700';
    header.appendChild(heading);

    const countText = document.createElement('div');
    countText.style.color = 'rgba(255,255,255,0.7)';
    countText.style.fontSize = '12px';
    header.appendChild(countText);
    makeWindowDraggable(dialog, header);

    const hint = document.createElement('div');
    hint.textContent = '只会处理勾选的对话；选择范围会保存到本机，刷新后仍然有效。';
    hint.style.marginBottom = '10px';
    hint.style.color = 'rgba(255,255,255,0.68)';
    hint.style.fontSize = '12px';
    dialog.appendChild(hint);

    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = '搜索对话标题';
    search.style.width = '100%';
    search.style.boxSizing = 'border-box';
    search.style.marginBottom = '8px';
    search.style.padding = '8px 10px';
    search.style.border = '1px solid rgba(255,255,255,0.25)';
    search.style.borderRadius = '8px';
    search.style.color = '#fff';
    search.style.background = 'rgba(255,255,255,0.08)';
    dialog.appendChild(search);

    const controls = document.createElement('div');
    controls.style.display = 'flex';
    controls.style.flexWrap = 'wrap';
    controls.style.gap = '6px';
    controls.style.marginBottom = '8px';
    dialog.appendChild(controls);

    const makeButton = (label, onClick, kind = 'normal') => {
      const button = document.createElement('button');
      button.textContent = label;
      button.title = label;
      button.style.padding = '6px 9px';
      button.style.border = '1px solid rgba(255,255,255,0.22)';
      button.style.borderRadius = '8px';
      button.style.color = '#fff';
      button.style.background = kind === 'primary' ? '#1a73e8' : kind === 'danger' ? '#b3261e' : 'rgba(255,255,255,0.08)';
      button.style.cursor = 'pointer';
      button.addEventListener('click', onClick);
      return button;
    };

    const list = document.createElement('div');
    list.style.flex = '1';
    list.style.minHeight = '120px';
    list.style.overflow = 'auto';
    list.style.padding = '6px';
    list.style.border = '1px solid rgba(255,255,255,0.14)';
    list.style.borderRadius = '8px';
    list.style.background = 'rgba(0,0,0,0.22)';
    dialog.appendChild(list);

    const renderList = () => {
      const query = normalizeText(search.value).toLowerCase();
      list.replaceChildren();
      const visible = uniqueItems.filter((item) => !query || item.title.toLowerCase().includes(query));
      countText.textContent = `已选择 ${selected.size} / ${uniqueItems.length} 条`;
      if (!visible.length) {
        const empty = document.createElement('div');
        empty.textContent = '没有匹配的对话';
        empty.style.padding = '14px 8px';
        empty.style.color = 'rgba(255,255,255,0.62)';
        list.appendChild(empty);
        return;
      }
      for (const item of visible) {
        const row = document.createElement('div');
        row.style.display = 'flex';
        row.style.alignItems = 'flex-start';
        row.style.gap = '6px';
        row.style.borderBottom = '1px solid rgba(255,255,255,0.08)';

        const label = document.createElement('label');
        label.style.display = 'flex';
        label.style.alignItems = 'flex-start';
        label.style.gap = '8px';
        label.style.padding = '7px 4px';
        label.style.cursor = 'pointer';
        label.style.flex = '1';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = selected.has(item.key);
        checkbox.style.marginTop = '2px';
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(item.key);
          else selected.delete(item.key);
          countText.textContent = `已选择 ${selected.size} / ${uniqueItems.length} 条`;
        });
        label.appendChild(checkbox);

        const text = document.createElement('span');
        text.textContent = item.title;
        text.style.lineHeight = '1.35';
        label.appendChild(text);

        const renameBtn = makeButton('✎', async () => {
          const nextTitle = await requestTextInput({
            title: '重命名 Gemini 对话',
            hint: '名称会直接修改当前 Gemini 账号中的对话。',
            initialValue: item.title,
            placeholder: '输入新的对话名称',
            submitLabel: '保存名称',
            allowEmpty: false,
          });
          if (nextTitle == null || nextTitle === item.title) return;
          renameBtn.disabled = true;
          renameBtn.textContent = '...';
          try {
            await renameGeminiConversation(item, nextTitle);
            item.title = nextTitle;
            updateCachedConversationTitle(item, nextTitle);
            renderList();
          } catch (error) {
            alert(`重命名失败：${String(error?.message || error)}`);
          } finally {
            if (document.body.contains(renameBtn)) {
              renameBtn.disabled = false;
              renameBtn.textContent = '✎';
            }
          }
        });
        renameBtn.title = '重命名此 Gemini 对话';
        renameBtn.setAttribute('aria-label', renameBtn.title);
        renameBtn.style.minWidth = '28px';
        renameBtn.style.padding = '4px 6px';
        renameBtn.style.marginTop = '4px';
        row.appendChild(label);
        row.appendChild(renameBtn);
        list.appendChild(row);
      }
    };

    controls.appendChild(makeButton('全选当前结果', () => {
      const query = normalizeText(search.value).toLowerCase();
      for (const item of uniqueItems) {
        if (!query || item.title.toLowerCase().includes(query)) selected.add(item.key);
      }
      renderList();
    }));
    controls.appendChild(makeButton('清空当前结果', () => {
      const query = normalizeText(search.value).toLowerCase();
      for (const item of uniqueItems) {
        if (!query || item.title.toLowerCase().includes(query)) selected.delete(item.key);
      }
      renderList();
    }));
    controls.appendChild(makeButton('恢复全部对话', () => {
      const next = loadStore();
      next.run_control ||= {};
      next.run_control.selection_active = false;
      next.run_control.selection_keys = [];
      saveStore(next);
      renderAccount();
      removeSelectionDialog();
    }));
    const refreshBtn = makeButton('重新获取', async () => {
      if (state.running) return;
      const currentSelectedKeys = [...selected];
      state.running = true;
      state.stopRequested = false;
      refreshBtn.disabled = true;
      refreshBtn.textContent = '正在获取...';
      refreshBtn.style.opacity = '0.65';
      try {
        const chats = await collectAllChatsFromSidebar({ mode: 'selection' });
        if (state.stopRequested) return;
        if (!chats.length) {
          countText.textContent = '未能获取对话列表，请确认左侧栏已展开后重试。';
          return;
        }
        const cached = cacheSelectionItems(chats);
        renderAccount();
        openChatSelectionDialog(cached, { selectedKeys: currentSelectedKeys });
      } finally {
        state.running = false;
        state.stopRequested = false;
        if (document.body.contains(refreshBtn)) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '重新获取';
          refreshBtn.style.opacity = '1';
        }
      }
    });
    refreshBtn.title = '重新读取 Gemini 侧栏中的全部对话，并保留当前勾选状态';
    controls.appendChild(refreshBtn);
    search.addEventListener('input', renderList);

    const footer = document.createElement('div');
    footer.style.display = 'flex';
    footer.style.justifyContent = 'flex-end';
    footer.style.gap = '8px';
    footer.style.marginTop = '10px';
    dialog.appendChild(footer);
    footer.appendChild(makeButton('取消', removeSelectionDialog));
    footer.appendChild(makeButton('应用选择', () => {
      if (!selected.size) {
        alert('请至少选择一条对话，或点击“恢复全部对话”。');
        return;
      }
      const next = loadStore();
      next.run_control ||= {};
      next.run_control.selection_active = true;
      next.run_control.selection_keys = uniqueItems.filter((item) => selected.has(item.key)).map((item) => item.key);
      next.run_control.selection_items = uniqueItems;
      next.run_control.selection_updated_at = nowIso();
      saveStore(next);
      renderAccount();
      removeSelectionDialog();
    }, 'primary'));

    document.body.appendChild(overlay);
    renderList();
    search.focus();
  }

  function closeSharePanel() {
    if (state.running) state.stopRequested = true;
    const store = loadStore();
    store.ui ||= {};
    store.ui.panel_closed = true;
    saveStore(store);
    removeSelectionDialog();
    document.getElementById('gemini-bulk-share-panel')?.remove();
  }

  function switchToImportMode() {
    if (state.running) state.stopRequested = true;
    enableImportPanelState();
    setPanelMode('import');
    const store = loadStore();
    store.ui ||= {};
    store.ui.panel_closed = true;
    saveStore(store);
    removeSelectionDialog();
    document.getElementById('gemini-bulk-share-panel')?.remove();
  }

  function ensurePanel() {
    try {
      if (getPanelMode() !== 'share') return null;
      const store = loadStore();
      if (store.ui?.panel_closed) return null;
      const existing = document.getElementById('gemini-bulk-share-panel');
      if (existing) return existing;

      const panel = document.createElement('div');
      panel.id = 'gemini-bulk-share-panel';
      panel.style.position = 'fixed';
      panel.style.top = '12px';
      panel.style.right = '12px';
      panel.style.width = '348px';
      panel.style.zIndex = '2147483647';
      panel.style.background = 'rgba(20, 20, 20, 0.92)';
      panel.style.color = '#fff';
      panel.style.fontSize = '12px';
      panel.style.fontFamily = 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial';
      panel.style.border = '1px solid rgba(255,255,255,0.18)';
      panel.style.borderRadius = '10px';
      panel.style.boxShadow = '0 10px 30px rgba(0,0,0,0.35)';
      panel.style.padding = '12px';

    function mkBtn(label, onClick, { small, title, kind = 'normal' } = {}) {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.padding = small ? '4px 6px' : '6px 8px';
      b.style.borderRadius = '8px';
      b.style.border = '1px solid rgba(255,255,255,0.22)';
      b.style.background = kind === 'primary' ? 'rgba(26,115,232,0.9)' : kind === 'danger' ? 'rgba(169,53,53,0.75)' : 'rgba(255,255,255,0.08)';
      b.style.color = '#fff';
      b.style.cursor = 'pointer';
      b.style.lineHeight = '1.2';
      b.style.fontWeight = kind === 'normal' ? '400' : '600';
      b.style.minHeight = small ? '26px' : '32px';
      b.title = title || label;
      b.setAttribute('aria-label', title || label);
      b.addEventListener('click', onClick);
      return b;
    }

    function addSectionLabel(text) {
      const label = document.createElement('div');
      label.textContent = text;
      label.style.margin = '10px 0 6px';
      label.style.color = 'rgba(255,255,255,0.68)';
      label.style.fontSize = '11px';
      label.style.fontWeight = '600';
      label.style.letterSpacing = '0.02em';
      return label;
    }

    const headerRow = document.createElement('div');
    headerRow.style.display = 'flex';
    headerRow.style.alignItems = 'center';
    headerRow.style.justifyContent = 'space-between';
    headerRow.style.gap = '8px';
    headerRow.style.marginBottom = '8px';
    panel.appendChild(headerRow);

    const title = document.createElement('div');
    title.textContent = '公开链接管理';
    title.style.fontWeight = '700';
    title.style.userSelect = 'none';
    headerRow.appendChild(title);

    const headerBtns = document.createElement('div');
    headerBtns.style.display = 'flex';
    headerBtns.style.gap = '6px';
    headerRow.appendChild(headerBtns);
    makeWindowDraggable(panel, headerRow);

    const collapseBtn = mkBtn(
      '⌃',
      () => {
        const store = loadStore();
        store.ui ||= {};
        store.ui.collapsed = store.ui.collapsed ? false : true;
        saveStore(store);
        renderCollapsed();
      },
      { small: true, title: '收起面板内容' },
    );
    collapseBtn.id = 'gemini-bulk-share-collapse-btn';
    collapseBtn.style.minWidth = '30px';
    collapseBtn.style.fontSize = '17px';
    headerBtns.appendChild(collapseBtn);

    headerBtns.appendChild(
      mkBtn('切换到导入', switchToImportMode, {
        small: true,
        title: '切换到目标账号导入模式，分享面板将隐藏',
      }),
    );

    const closeBtn = mkBtn('×', closeSharePanel, {
      small: true,
      kind: 'danger',
      title: '关闭面板；如需再次打开，请点击浏览器扩展程序图标中的 Gemini 链接助手',
    });
    closeBtn.style.minWidth = '30px';
    closeBtn.style.fontSize = '18px';
    closeBtn.style.lineHeight = '1';
    headerBtns.appendChild(closeBtn);

    const bodyWrap = document.createElement('div');
    bodyWrap.id = 'gemini-bulk-share-body';
    panel.appendChild(bodyWrap);

    const accountLine = document.createElement('div');
    accountLine.id = 'gemini-bulk-share-account';
    accountLine.style.opacity = '0.9';
    accountLine.style.marginBottom = '8px';
    bodyWrap.appendChild(accountLine);

    const accountHint = document.createElement('div');
    accountHint.textContent = '账号标识只用于区分断点，实际 Google 账号由当前 Chrome 配置文件决定。当前为源账号分享模式。';
    accountHint.style.margin = '-4px 0 8px';
    accountHint.style.color = 'rgba(255,255,255,0.58)';
    accountHint.style.fontSize = '11px';
    accountHint.style.lineHeight = '1.4';
    bodyWrap.appendChild(accountHint);
    bodyWrap.appendChild(addSectionLabel(isOnAppPage() ? '当前页面操作' : '公开链接导出'));

    const btnRow = document.createElement('div');
    btnRow.style.display = 'grid';
    btnRow.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
    btnRow.style.gap = '6px';
    btnRow.style.marginBottom = '8px';
    bodyWrap.appendChild(btnRow);

    btnRow.appendChild(
      mkBtn('设置账号标识', async () => {
        const store = loadStore();
        const next = await requestTextInput({
          title: '设置账号标识',
          hint: '用于区分本机处理记录，不会切换当前 Google 账号。',
          initialValue: store.accountLabel || '',
          placeholder: '例如：Michael',
          submitLabel: '保存',
        });
        if (next == null) return;
        const latest = loadStore();
        latest.accountLabel = next;
        saveStore(latest);
        state.accountLabel = latest.accountLabel;
        renderAccount();
      }, { title: '设置用于区分处理记录的账号标识，不会切换 Google 账号' }),
    );

    if (isOnAppPage()) {
      const selectChatsBtn = mkBtn('获取全部并选择', async () => {
        if (state.running) return;
        const cached = getCachedSelectionItems(loadStore());
        if (cached.length) {
          openChatSelectionDialog(cached);
          return;
        }
        state.running = true;
        state.stopRequested = false;
        selectChatsBtn.disabled = true;
        selectChatsBtn.textContent = '正在获取...';
        selectChatsBtn.style.opacity = '0.65';
        try {
          const chats = await collectAllChatsFromSidebar({ mode: 'selection' });
          if (state.stopRequested) return;
          if (!chats.length) {
            alert('未能获取对话列表，请确认左侧栏已展开后重试。');
            return;
          }
          const saved = cacheSelectionItems(chats);
          renderAccount();
          openChatSelectionDialog(saved);
        } finally {
          state.running = false;
          state.stopRequested = false;
          if (document.body.contains(selectChatsBtn)) {
            selectChatsBtn.disabled = false;
            selectChatsBtn.style.opacity = '1';
            renderSelectionButton();
          }
        }
      }, { title: '加载完整对话列表，然后勾选本次要创建公开链接的对话' });
      selectChatsBtn.id = 'gemini-bulk-share-select-chats-btn';
      btnRow.appendChild(selectChatsBtn);

      const autoReloadBtn = mkBtn(`故障自动刷新：${store.run_control?.auto_reload === false ? '关' : '开'}`, () => {
        const store = loadStore();
        store.run_control ||= {};
        store.run_control.auto_reload = store.run_control.auto_reload === false ? true : false;
        saveStore(store);
        renderAccount();
        log(`自动刷新（autoReload）已${store.run_control.auto_reload === false ? '关闭' : '开启'}`);
      }, { title: '控制分享界面卡住、按钮灰色或未获取链接时，是否自动刷新并继续任务；正常完成不会额外刷新' });
      autoReloadBtn.id = 'gemini-bulk-share-auto-reload-btn';
      btnRow.appendChild(autoReloadBtn);

      btnRow.appendChild(
        mkBtn('开始自动分享', async () => {
          if (state.running) return;
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标识」。');
            return;
          }
          const selection = getSelectionConfig(store);
          if (selection.active && !selection.keys.length) {
            alert('当前选择范围为空，请先点击「获取全部并选择」。');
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
        }, { kind: 'primary', title: '按当前选择范围逐个创建公开链接，并保存处理进度' }),
      );

      btnRow.appendChild(
        mkBtn('检查缺失链接', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标识」。');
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
        }, { title: '检查当前对话列表中缺少公开链接或状态异常的项目' }),
      );

      btnRow.appendChild(
        mkBtn('重试检查出的缺失项', () => {
          const store = loadStore();
          const account = store.accountLabel;
          if (!account) {
            alert('请先点击「设置账号标识」。');
            return;
          }
          const needs = store.run_control?.last_recheck?.needs || [];
          if (!needs.length) {
            alert('没有可重置的复检结果：请先点「检查缺失链接」。');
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
          log(`已重置复检缺失：实际清空 ${removed}/${needs.length} 条记录。请再点「开始自动分享」重跑。`);
          renderAccount();
        }, { title: '清除上一次检查发现的缺失项记录，允许重新创建链接' }),
      );
    }

    if (isOnSharingPage()) {
      btnRow.appendChild(
        mkBtn('加载全部公开链接', async () => {
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }, { title: '滚动公开链接页，直到已加载全部链接' }),
      );
      btnRow.appendChild(
        mkBtn('下载当前范围 JSON', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标识」。');
            return;
          }
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
            const payload = scrapeSharingPage(store.accountLabel);
            payload.items = filterSharingItemsBySelection(payload.items, store);
            payload.selection_active = getSelectionConfig(store).active;
            downloadFile(
              `gemini-public-links.${safeFilename(store.accountLabel)}.${dateStamp()}.json`,
              JSON.stringify(payload, null, 2),
              'application/json',
            );
            log(`已导出当前范围 JSON：${payload.items.length} 条链接`);
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }, { title: '下载当前选择范围内的公开链接 JSON；未设置范围时导出全部' }),
      );
      btnRow.appendChild(
        mkBtn('下载当前范围 CSV', async () => {
          const store = loadStore();
          if (!store.accountLabel) {
            alert('请先点击「设置账号标识」。');
            return;
          }
          if (state.running) return;
          state.running = true;
          state.stopRequested = false;
          try {
            await autoScrollSharingPage();
            const payload = scrapeSharingPage(store.accountLabel);
            payload.items = filterSharingItemsBySelection(payload.items, store);
            payload.selection_active = getSelectionConfig(store).active;
            downloadFile(
              `gemini-public-links.${safeFilename(store.accountLabel)}.${dateStamp()}.csv`,
              toCsv(payload.items),
              'text/csv',
            );
            log(`已导出当前范围 CSV：${payload.items.length} 条链接`);
          } finally {
            state.running = false;
            state.stopRequested = false;
          }
        }, { title: '下载当前选择范围内的公开链接 CSV；未设置范围时导出全部' }),
      );
    }

    btnRow.appendChild(
      mkBtn('停止当前任务', () => {
        state.stopRequested = true;
        log('已请求停止…');
      }, { kind: 'danger', title: '停止当前自动分享或页面加载任务' }),
    );

    const maintenance = document.createElement('details');
    maintenance.style.margin = '2px 0 8px';
    const maintenanceSummary = document.createElement('summary');
    maintenanceSummary.textContent = '进度维护（清空/重置）';
    maintenanceSummary.style.cursor = 'pointer';
    maintenanceSummary.style.color = 'rgba(255,255,255,0.72)';
    maintenanceSummary.style.fontSize = '11px';
    maintenance.appendChild(maintenanceSummary);
    const maintenanceRow = document.createElement('div');
    maintenanceRow.style.display = 'grid';
    maintenanceRow.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
    maintenanceRow.style.gap = '6px';
    maintenanceRow.style.marginTop = '6px';
    maintenance.appendChild(maintenanceRow);
    bodyWrap.appendChild(maintenance);

    maintenanceRow.appendChild(
      mkBtn('清空所有账号记录', () => {
        const store = loadStore();
        const ok = confirm('这会清空所有账号的处理记录（所有断点/标记都会消失）。继续吗？');
        if (!ok) return;
        store.processed = {};
        saveStore(store);
        log('已重置：全部账号进度已清空。');
        renderAccount();
      }),
    );

      maintenanceRow.appendChild(
        mkBtn('清空本账号记录', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标识」。');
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

    maintenanceRow.appendChild(
      mkBtn('清除失败记录', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标识」。');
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

    maintenanceRow.appendChild(
      mkBtn('按标题清除记录', async () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标识」。');
          return;
        }
        const records = store.processed?.[account] || {};
        const kw = await requestTextInput({
          title: '按标题清除记录',
          hint: '清除后这些对话会在下次批量分享时重新处理。',
          placeholder: '输入对话标题中的关键词',
          submitLabel: '清除匹配记录',
          danger: true,
          allowEmpty: false,
          onInput: (value) => {
            if (!value) return '请输入关键词以查看匹配数量。';
            const count = Object.values(records).filter((item) => String(item?.title || '').includes(value)).length;
            return count ? `将清除 ${count} 条匹配记录。` : '没有匹配记录。';
          },
        });
        if (!kw) return;
        const latest = loadStore();
        const m = latest.processed?.[account] || {};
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
        latest.processed[account] = next;
        saveStore(latest);
        log(`已按关键词重置：账号「${account}」，关键词="${kw}"，移除=${removed}。`);
        renderAccount();
      }),
    );

    maintenanceRow.appendChild(
      mkBtn('清除重复链接记录', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标识」。');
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

    maintenanceRow.appendChild(
      mkBtn('清除无效链接记录', () => {
        const store = loadStore();
        const account = store.accountLabel;
        if (!account) {
          alert('请先点击「设置账号标识」。');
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
            if (!isGeminiShareUrl(u)) {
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
    statsTitle.textContent = '任务进度';
    statsTitle.style.fontWeight = '600';
    statsHeader.appendChild(statsTitle);

    const statsControls = document.createElement('div');
    statsControls.style.display = 'flex';
    statsControls.style.gap = '6px';
    statsHeader.appendChild(statsControls);

    const statsCollapseBtn = mkBtn(
      '收起',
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
    listTitle.textContent = '处理记录';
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
      setListFilter(filterSel.value);
      const store = loadStore();
      store.ui ||= {};
      store.ui.list_filter = getListFilter(store);
      saveStore(store);
      renderProcessedList();
    });
    listControls.appendChild(filterSel);

    const refreshListBtn = mkBtn(
      '刷新记录',
      () => {
        renderAccount();
      },
      { small: true },
    );
    listControls.appendChild(refreshListBtn);

    const listCollapseBtn = mkBtn(
      '收起',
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
        msg.textContent = '公开链接管理（面板渲染失败）';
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
    const autoReloadBtn = document.getElementById('gemini-bulk-share-auto-reload-btn');
    if (autoReloadBtn) {
      autoReloadBtn.textContent = `故障自动刷新：${autoReload === 'on' ? '开' : '关'}`;
      autoReloadBtn.title = '控制分享界面卡住、按钮灰色或未获取链接时，是否自动刷新并继续任务；正常完成不会额外刷新';
      autoReloadBtn.setAttribute('aria-label', autoReloadBtn.title);
    }
    const selection = getSelectionConfig(store);
    const scope = selection.active ? `选择范围: ${selection.keys.length} 条` : '选择范围: 全部对话';
    el.textContent = `账号: ${account} | 已标记: ${processedCount} | ${scope} | 故障刷新: ${autoReload === 'on' ? '开' : '关'}`;

    // Keep dependent UI sections in sync.
    renderSelectionButton();
    renderCollapsed();
    renderSectionCollapsed();
    renderStats();
    renderProcessedList();
    renderLog();
  }

  function renderSelectionButton() {
    const button = document.getElementById('gemini-bulk-share-select-chats-btn');
    if (!button || button.disabled) return;
    const cached = getCachedSelectionItems(loadStore());
    button.textContent = cached.length ? '查看全部并选择' : '获取全部并选择';
    button.title = cached.length
      ? `查看已缓存的 ${cached.length} 条对话；可在弹窗内重新获取。`
      : '加载完整对话列表，然后勾选本次要创建公开链接的对话';
    button.setAttribute('aria-label', button.title);
  }

  function renderCollapsed() {
    const store = loadStore();
    const collapsed = !!store.ui?.collapsed;
    const body = document.getElementById('gemini-bulk-share-body');
    const btn = document.getElementById('gemini-bulk-share-collapse-btn');
    if (body) body.style.display = collapsed ? 'none' : 'block';
    if (btn) {
      btn.textContent = collapsed ? '⌄' : '⌃';
      btn.title = collapsed ? '展开面板内容' : '收起面板内容';
      btn.setAttribute('aria-label', btn.title);
    }
  }

  function renderSectionCollapsed() {
    const store = loadStore();
    const statsCollapsed = !!store.ui?.stats_collapsed;
    const listCollapsed = !!store.ui?.list_collapsed;

    const statsBox = document.getElementById('gemini-bulk-share-stats');
    const statsBtn = document.getElementById('gemini-bulk-share-stats-collapse-btn');
    if (statsBox) statsBox.style.display = statsCollapsed ? 'none' : 'block';
    if (statsBtn) statsBtn.textContent = statsCollapsed ? '展开' : '收起';

    const listBox = document.getElementById('gemini-bulk-share-list');
    const listBtn = document.getElementById('gemini-bulk-share-list-collapse-btn');
    if (listBox) listBox.style.display = listCollapsed ? 'none' : 'block';
    if (listBtn) listBtn.textContent = listCollapsed ? '展开' : '收起';
  }

  function isOkWithValidUrl(v) {
    if (!v || v.status !== 'ok') return false;
    const u = String(v.share_url || '').trim();
    return isGeminiShareUrl(u);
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
      box.textContent = '任务进度：请先设置账号标识。';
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
        if (isGeminiShareUrl(u)) urlCounts[u] = (urlCounts[u] || 0) + 1;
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
    const selection = getSelectionConfig(store);
    const selectionLine = selection.active
      ? `本次范围：已选择 ${selection.keys.length} 条对话`
      : '本次范围：全部对话';

    const lines = [
      `统计（账号="${account}"）`,
      selectionLine,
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
      box.textContent = '请先设置账号标识，然后这里会显示处理记录。';
      return;
    }

    const filter = getListFilter(store);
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
      .filter(({ a, href }) => isGeminiShareUrl(a.href || href))
      .map(({ a }) => a);

    const itemsByUrl = new Map();
    for (const a of anchors) {
      const absUrl = a.href || '';
      if (!isGeminiShareUrl(absUrl)) continue;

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
      const shareCount = Array.from(parent.querySelectorAll('a[href]')).filter((a) => isGeminiShareUrl(a.href)).length;
      const looksLikeItem = !!findShareUrlInText(text) && shareCount <= 2;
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
      containsShareNeedle(l);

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
    return Array.from(document.querySelectorAll('a[href]')).filter((a) => isGeminiShareUrl(a.href)).length;
  }

  function isSpecificGeminiAppHref(href) {
    const h = String(href || '');
    if (!(h.startsWith('/app/') || h.startsWith('https://gemini.google.com/app/'))) return false;
    return h !== '/app' && h !== '/app/' && h.length > '/app/'.length;
  }

  function conversationAnchorFromNode(node) {
    if (!node) return null;
    if (node.matches?.('a[href]')) return node;
    return node.querySelector?.('a[href]') || null;
  }

  function extractChatEntries() {
    // Prefer the left sidebar list entries, which usually have this test id.
    // This avoids accidentally picking up unrelated /app/... links from elsewhere in the page.
    // Gemini currently puts data-test-id="conversation" on <gem-nav-list-item>, not on the <a>.
    const preferred = Array.from(document.querySelectorAll('[data-test-id="conversation"]'))
      .map(conversationAnchorFromNode)
      .filter(Boolean)
      .filter((a) => {
        const href = a.getAttribute('href') || '';
        return isSpecificGeminiAppHref(href);
      });

    // Fallback: heuristic scan.
    const anchors = preferred.length
      ? preferred
      : Array.from(document.querySelectorAll('a[href]'))
          .filter((a) => {
            const href = a.getAttribute('href') || '';
            return isSpecificGeminiAppHref(href);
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
    const label = mode === 'selection' ? '选择列表滚动' : '复检滚动';
    log(`${label}：开始（可见=${first.visible}，累计唯一=${first.unique}）。`);

    let noNew = 0;
    let steps = 0;
    const maxNoNew = mode === 'selection' ? 6 : Number(CFG.maxNoNewAfterScroll || 12);
    const maxSteps = Number(CFG.maxScrollSteps || 2000);
    const waitBaseMs = mode === 'selection' ? 5000 : CFG.scrollDetectTimeoutMs;
    const waitLimitMs = mode === 'selection' ? 12000 : 30000;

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

      const waitMs = Math.min(waitBaseMs + noNew * (mode === 'selection' ? 2000 : 4000), waitLimitMs);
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
        log(`${label}：未加载到新对话（${noNew}/${maxNoNew}），等待=${waitMs}ms，累计唯一=${after}。`);
      } else {
        noNew = 0;
        log(`${label}：加载更多（${before} -> ${after}），可见=${increased.visible}。`);
      }

      // Be kind to the UI.
      if (mode === 'recheck') await sleep(150);
    }

    log(`${label}：完成（steps=${steps}，累计唯一=${seen.size}）。`);
    return Array.from(seen.values());
  }

  function countChatAnchors(root) {
    if (!root) return 0;
    return Array.from(root.querySelectorAll('a[href]')).filter((a) => {
      const href = a.getAttribute('href') || '';
      return isSpecificGeminiAppHref(href);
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
    // Current Gemini sidebar: <gem-nav-list-item data-test-id="conversation"><a ...>
    const conversationItem = anchor.closest('[data-test-id="conversation"]');
    if (conversationItem && countChatAnchors(conversationItem) <= 1) return conversationItem;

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
    const byTestId = root.querySelector('[data-test-id="actions-menu-button"]');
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

  function findRenameMenuItem(menuRoot) {
    if (!menuRoot) return null;
    const actionable = Array.from(menuRoot.querySelectorAll('[role="menuitem"], button, [role="button"], li'));
    const byTestId = Array.from(menuRoot.querySelectorAll('[data-test-id]'))
      .filter((el) => (el.getAttribute('data-test-id') || '').toLowerCase().includes('rename'))
      .map((el) => el.closest('[role="menuitem"], button, [role="button"], li') || el)
      .find(isVisible);
    if (byTestId) return byTestId;
    const candidates = actionable
      .map((el) => ({ el, text: normalizeText(el.innerText).toLowerCase() }))
      .filter(({ text }) => text === 'rename' || text === '重命名' || text.includes('rename conversation') || text.includes('重命名对话'))
      .sort((left, right) => left.text.length - right.text.length);
    return candidates[0]?.el || null;
  }

  function sameConversationHref(left, right) {
    try {
      return new URL(left, location.origin).pathname === new URL(right, location.origin).pathname;
    } catch {
      return String(left || '') === String(right || '');
    }
  }

  async function findConversationAnchorByHref(href) {
    const find = () => extractChatEntries().find((entry) => sameConversationHref(entry.href || entry.getAttribute('href'), href));
    const direct = find();
    if (direct) return direct;

    const entries = extractChatEntries();
    const scrollContainer = findScrollContainerFor(entries);
    try {
      scrollContainer.scrollTop = 0;
    } catch {
      // ignore
    }
    await sleep(300);

    let previousLastHref = '';
    let unchanged = 0;
    for (let step = 0; step < 120 && unchanged < 6; step += 1) {
      const current = extractChatEntries();
      const hit = find();
      if (hit) return hit;
      const last = current[current.length - 1];
      const lastHref = last?.href || last?.getAttribute('href') || '';
      if (lastHref && lastHref === previousLastHref) unchanged += 1;
      else unchanged = 0;
      previousLastHref = lastHref;
      try {
        last?.scrollIntoView({ block: 'end' });
        scrollContainer.scrollTop += Math.floor(scrollContainer.clientHeight * 0.85);
      } catch {
        // ignore
      }
      await sleep(300);
    }
    return null;
  }

  function findRenameEditorInput() {
    const roots = [
      ...Array.from(document.querySelectorAll('.cdk-overlay-pane')).filter(isVisible),
      ...Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible),
    ].reverse();
    for (const root of roots) {
      const input = Array.from(root.querySelectorAll('input:not([type="hidden"]), textarea')).find(isVisible);
      if (input) return input;
    }
    return null;
  }

  function setInputValue(input, value) {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function findRenameSaveButton(input) {
    const root = input.closest('.cdk-overlay-pane, [role="dialog"]') || document;
    const buttons = Array.from(root.querySelectorAll('button, [role="button"]')).filter(isVisible);
    const byTestId = buttons.find((button) => {
      const testId = (button.getAttribute('data-test-id') || '').toLowerCase();
      return !/cancel|close|dismiss/.test(testId) && /rename|save|confirm|submit/.test(testId);
    });
    if (byTestId) return byTestId;
    return buttons.find((button) => {
      const text = normalizeText(button.innerText).toLowerCase();
      return ['save', 'rename', '保存', '重命名', '确定', '确认'].includes(text);
    }) || null;
  }

  async function renameGeminiConversation(item, nextTitle) {
    const anchor = await findConversationAnchorByHref(item.href);
    if (!anchor) throw new Error('未在 Gemini 侧栏中定位到该对话，请先点击“重新获取”后重试。');
    const row = findChatRow(anchor);
    hoverElement(row);
    await sleep(120);
    const trigger = findMenuTriggerIn(row) || findMenuTrigger(row);
    if (!trigger) throw new Error('未找到该对话的更多操作菜单。');
    trigger.click();
    const menu = await waitFor(findOpenMenu, { timeoutMs: 5000, intervalMs: CFG.uiPollIntervalMs });
    const renameItem = findRenameMenuItem(menu);
    if (!renameItem) throw new Error('Gemini 菜单中未找到“重命名”。');
    renameItem.click();
    const input = await waitFor(findRenameEditorInput, { timeoutMs: 5000, intervalMs: CFG.uiPollIntervalMs });
    if (!input) throw new Error('Gemini 未显示重命名输入框。');
    setInputValue(input, nextTitle);
    const saveButton = await waitFor(() => findRenameSaveButton(input), { timeoutMs: 3000, intervalMs: CFG.uiPollIntervalMs });
    if (saveButton) saveButton.click();
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));

    const renamed = await waitFor(() => {
      const current = extractChatEntries().find((entry) => sameConversationHref(entry.href || entry.getAttribute('href'), item.href));
      return !isVisible(input) || normalizeText(current?.innerText || current?.getAttribute('aria-label')) === nextTitle;
    }, { timeoutMs: 15000, intervalMs: 300 });
    if (!renamed) throw new Error('Gemini 未确认名称已保存。');
    log(`已重命名对话：${item.title} -> ${nextTitle}`);
  }

  function updateCachedConversationTitle(item, nextTitle) {
    const store = loadStore();
    store.run_control ||= {};
    for (const cached of store.run_control.selection_items || []) {
      if (cached.key === item.key || sameConversationHref(cached.href, item.href)) cached.title = nextTitle;
    }
    const map = store.processed?.[store.accountLabel] || {};
    for (const [key, record] of Object.entries(map)) {
      if (record && typeof record === 'object' && (key === item.key || sameConversationHref(record.href, item.href))) {
        record.title = nextTitle;
      }
    }
    saveStore(store);
    renderAccount();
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
      if (containsShareNeedle(t) || t.toLowerCase().includes('shareable public link')) return d;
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
      t.match(/https?:\/\/(?:gemini\.google\.com\/share\/|share\.gemini\.google\/)[a-z0-9_-]+/i) ||
      t.match(/(?:gemini\.google\.com\/share\/|share\.gemini\.google\/)[a-z0-9_-]+/i);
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
        if (findShareUrlInText(v)) return findShareUrlInText(v);
      }

      // Some copy buttons store the URL in an attribute.
      const attrEls = Array.from(overlay.querySelectorAll('[data-clipboard-text], [data-share-url]'));
      for (const el of attrEls) {
        const v = (el.getAttribute('data-clipboard-text') || el.getAttribute('data-share-url') || '').trim();
        if (findShareUrlInText(v)) return findShareUrlInText(v);
      }

      // Try explicit anchors first.
      const a = Array.from(overlay.querySelectorAll('a[href]')).find((x) => isGeminiShareUrl(x.href));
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
      log('如需让脚本重跑这些条目：打开“进度维护”清除记录，再点“开始自动分享”。');
    }
    renderAccount();
  }

  async function runBulkShare() {
    const store = loadStore();
    const account = store.accountLabel;
    store.processed[account] ||= {};
    const selection = getSelectionConfig(store);
    const selectedKeys = new Set(selection.keys);
    if (selection.active && !selectedKeys.size) {
      log('当前选择范围为空，未开始分享。');
      return;
    }

    patchClipboardWriteText();
    try {
      log(`开始自动分享。账号="${account}"，范围=${selection.active ? `${selectedKeys.size} 条已选择对话` : '全部对话'}`);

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

      if (selection.active) {
        const hasPendingSelection = [...selectedKeys].some((key) => {
          const prev = store.processed[account][key];
          if (isOkWithValidUrl(prev)) return false;
          return Number(prev?.tries || 0) < CFG.maxRetriesPerChat;
        });
        if (!hasPendingSelection) {
          log(`已完成当前选择范围：${selectedKeys.size} 条对话。`);
          break;
        }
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
          if (selection.active && !selectedKeys.has(x.key)) return false;
          const prev = store.processed[account][x.key];
          if (!prev) return true;
          if (prev.status === 'ok') {
            const u = String(prev.share_url || '').trim();
            // Backward-compat: older script versions might have stored ok without a URL.
            if (!isGeminiShareUrl(u)) return true;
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

      log('自动分享已结束。');
    } finally {
      unpatchClipboardWriteText();
    }
  }

  // Init
  try {
    if (isExtensionOpenRequest()) {
      setPanelMode('share');
      const store = loadStore();
      store.ui ||= {};
      store.ui.panel_closed = false;
      saveStore(store);
    }
    if (isOnSharingPage()) {
      const wasImportMode = getPanelMode() === 'import';
      setPanelMode('share');
      if (wasImportMode) {
        const store = loadStore();
        store.ui ||= {};
        store.ui.panel_closed = false;
        saveStore(store);
      }
    }
    ensurePanel();
    // Keep the panel alive across SPA navigations / re-renders.
    setInterval(() => {
      try {
        const panel = document.getElementById('gemini-bulk-share-panel');
        if (getPanelMode() !== 'share') {
          panel?.remove();
        } else if (!panel) ensurePanel();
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
