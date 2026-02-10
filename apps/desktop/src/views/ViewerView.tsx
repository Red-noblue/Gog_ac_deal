import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { asErrorMessage } from "../lib/errors";
import { loadOpenPrefs, loadViewerPayload, openExternal, openInternalViewer, saveViewerPayload, type ViewerPayload } from "../lib/open";
import { api } from "../lib/tauri";
import type { GeminiFetchStatus, LinkBody } from "../lib/types";

type Msg = {
  role: string; // "user" | "assistant" (best-effort)
  text: string;
};

function parseMessages(bodyJson: string): Msg[] {
  const raw = (bodyJson || "").trim();
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as any;
    if (!Array.isArray(v)) return [];
    const out: Msg[] = [];
    for (const it of v) {
      const role = typeof it?.role === "string" ? it.role : "";
      const text = typeof it?.text === "string" ? it.text : "";
      if (!text.trim()) continue;
      out.push({ role, text });
    }
    return out;
  } catch {
    return [];
  }
}

export function ViewerView() {
  const win = useMemo(() => getCurrentWebviewWindow(), []);
  const windowLabel = win.label;

  const [payload, setPayload] = useState<ViewerPayload | null>(null);
  const [body, setBody] = useState<LinkBody | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [fetchStatus, setFetchStatus] = useState<GeminiFetchStatus | null>(null);

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");

  const autoReloadRef = useRef(false);
  const prevFetchRunningRef = useRef(false);

  const reload = useCallback(
    async (next: ViewerPayload) => {
      setBusy(true);
      setErr("");
      setStatus("");
      try {
        saveViewerPayload(windowLabel, next);
        setPayload(next);

        if (!next.libraryId || !next.rowId) {
          setBody(null);
          setMessages([]);
          setStatus("提示：该窗口没有绑定库记录，无法离线读取正文。建议从主页面打开，或用外置浏览器打开链接。");
          return;
        }

        const row = await api.linkGetBody(next.libraryId, next.rowId);
        setBody(row);
        const msgs = parseMessages(row.bodyJson);
        setMessages(msgs);

        if (row.bodyStatus === "ok" && row.bodyFetchedAt) {
          setStatus("已加载离线正文");
        } else if (row.bodyStatus === "error") {
          setStatus("正文抓取失败（可重试抓取）");
        } else {
          setStatus("尚未抓取正文（可点击“抓取正文”）");
        }
      } catch (e) {
        setErr(asErrorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [windowLabel],
  );

  // Initial load + listen for loads from main window.
  useEffect(() => {
    const cached = loadViewerPayload(windowLabel);
    if (cached) reload(cached).catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        unlisten = await win.listen<ViewerPayload>("zys:viewer-load", (e) => {
          reload(e.payload).catch((err) => setErr(asErrorMessage(err)));
        });
      } catch {
        // ignore
      }
    })();
    return () => {
      try {
        unlisten?.();
      } catch {
        // ignore
      }
    };
  }, [reload, win, windowLabel]);

  // Track global fetch status (so we can auto-reload after “抓取正文” completes).
  useEffect(() => {
    api
      .geminiFetchStatus()
      .then((st) => setFetchStatus(st))
      .catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        unlisten = await win.listen<GeminiFetchStatus>("zys:gemini-fetch-status", (e) => {
          setFetchStatus(e.payload);
        });
      } catch {
        // ignore
      }
    })();

    return () => {
      try {
        unlisten?.();
      } catch {
        // ignore
      }
    };
  }, [win]);

  // Auto reload after fetch worker finishes.
  useEffect(() => {
    const running = !!fetchStatus?.running;
    const prev = prevFetchRunningRef.current;
    prevFetchRunningRef.current = running;
    if (!prev || running) return;
    if (!autoReloadRef.current) return;
    autoReloadRef.current = false;

    if (payload) {
      reload(payload).catch(() => {});
    }
  }, [fetchStatus?.running, payload, reload]);

  // ESC closes the viewer window.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      try {
        win.close();
      } catch {
        // ignore
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [win]);

  async function copyUrl() {
    if (!payload?.url) return;
    setErr("");
    setStatus("");
    try {
      await navigator.clipboard.writeText(payload.url);
      setStatus("已复制链接");
    } catch (e) {
      setErr(`复制失败：${asErrorMessage(e)}`);
    }
  }

  async function openOutside() {
    if (!payload?.url) return;
    setErr("");
    setStatus("");
    try {
      await openExternal(payload.url, loadOpenPrefs());
      setStatus("已在外置浏览器打开");
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function detach() {
    if (!payload?.url) return;
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      await openInternalViewer(
        { url: payload.url, title: payload.title, libraryId: payload.libraryId, rowId: payload.rowId },
        { forceNewWindow: true },
      );
      setStatus("已分离为新窗口");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function fetchBodyNow(force: boolean) {
    if (!payload?.libraryId || !payload?.rowId) {
      setErr("该窗口没有绑定库记录，无法在此处抓取正文。请回到主页面操作。");
      return;
    }
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.geminiFetchStartJobs([{ libraryId: payload.libraryId, rowId: payload.rowId, force }]);
      setFetchStatus(st);
      autoReloadRef.current = true;
      setStatus(force ? "已开始重新抓取正文…完成后会自动刷新" : "已开始抓取正文…完成后会自动刷新");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const title = payload?.title || body?.title || "对话阅读器";
  const url = payload?.url || body?.url || "";

  return (
    <div className="viewer-shell">
      <div className="viewer-toolbar">
        <div className="viewer-left">
          <div className="viewer-title truncate" title={title || url || ""}>
            {title}
          </div>
          {url ? <div className="viewer-sub truncate">{url}</div> : <div className="viewer-sub">等待加载…</div>}
          <div className="viewer-sub">提示：按 ESC 关闭窗口。</div>
        </div>

        <div className="viewer-actions">
          <button className="btn-secondary" disabled={!url || busy} onClick={openOutside} title="用外置浏览器打开 share 链接">
            外置打开
          </button>
          <button className="btn-secondary" disabled={!url || busy} onClick={copyUrl} title="复制 share 链接">
            复制链接
          </button>
          <button
            className="btn-secondary"
            disabled={!payload?.libraryId || !payload?.rowId || busy}
            onClick={() => {
              const already = !!body && body.bodyStatus === "ok" && !!body.bodyFetchedAt;
              if (already) {
                const at = (body?.bodyFetchedAt || "").trim();
                const ok = window.confirm(`该对话已有正文（${at || "未知时间"}）。重新抓取会覆盖旧正文。\n\n继续？`);
                if (!ok) return;
              }
              void fetchBodyNow(already);
            }}
            title="抓取正文并离线阅读（需要网络/代理可访问 gemini.google.com）"
          >
            抓取正文
          </button>
          <button className="btn-secondary" disabled={!url || busy} onClick={detach} title="把当前对话分离为一个独立窗口">
            分离
          </button>
          <button
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              try {
                win.close();
              } catch {
                // ignore
              }
            }}
          >
            关闭
          </button>
        </div>

        <div className="viewer-status">
          {busy ? <span className="pill">处理中…</span> : null}
          {status ? <span className="pill pill-ok">{status}</span> : null}
          {err ? <span className="pill pill-err">{err}</span> : null}
        </div>
      </div>

      <div className="viewer-body">
        {body?.digestOneLiner || body?.digestText ? (
          <div className="panel">
            <div className="panel-title">摘要</div>
            {body?.digestOneLiner ? <div className="viewer-digest-one">{body.digestOneLiner}</div> : null}
            {body?.digestText ? <div className="viewer-digest-text pre">{body.digestText}</div> : null}
            {body?.digestKeywords ? <div className="viewer-digest-kws small">关键词：{body.digestKeywords}</div> : null}
          </div>
        ) : null}

        {body ? (
          <div className="panel">
            <div className="panel-title">
              正文{body.bodyStatus === "ok" && body.bodyFetchedAt ? <span className="pill pill-ok">已抓取</span> : null}
              {body.bodyStatus === "error" ? <span className="pill pill-err">失败</span> : null}
              {body.bodyFetchedAt ? <span className="pill">{body.bodyFetchedAt}</span> : null}
            </div>
            {body.bodyError ? <div className="small" style={{ color: "#b91c1c", marginBottom: 8 }}>{body.bodyError}</div> : null}

            {messages.length > 0 ? (
              <div className="viewer-messages">
                {messages.map((m, idx) => {
                  const isUser = (m.role || "").trim() === "user";
                  const label = isUser ? "用户" : "Gemini";
                  return (
                    <div key={idx} className={`viewer-msg ${isUser ? "viewer-msg-user" : "viewer-msg-assistant"}`}>
                      <div className="viewer-msg-role">{label}</div>
                      <div className="viewer-msg-text pre">{m.text}</div>
                    </div>
                  );
                })}
              </div>
            ) : body.bodyText ? (
              <div className="pre viewer-raw">{body.bodyText}</div>
            ) : (
              <div className="empty">暂无离线正文。可以点击上方“抓取正文”。</div>
            )}
          </div>
        ) : (
          <div className="panel">
            <div className="empty">未加载到离线正文。请从主页面打开，或先抓取正文。</div>
          </div>
        )}
      </div>
    </div>
  );
}
