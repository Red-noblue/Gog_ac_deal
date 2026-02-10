import { useEffect, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { SearchHit } from "../lib/types";

const DETAIL_PAYLOAD_KEY = "zys_detail_payload_v1";

export function DetailView() {
  const [hit, setHit] = useState<SearchHit | null>(null);

  useEffect(() => {
    // 1) Load last payload (best-effort)
    try {
      const raw = localStorage.getItem(DETAIL_PAYLOAD_KEY);
      if (raw) setHit(JSON.parse(raw));
    } catch {
      // ignore
    }

    // 2) Listen for future updates from the main window
    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const cur = getCurrentWebviewWindow();
        unlisten = await cur.listen<SearchHit>("zys:detail", (e) => {
          setHit(e.payload);
          try {
            localStorage.setItem(DETAIL_PAYLOAD_KEY, JSON.stringify(e.payload));
          } catch {
            // ignore
          }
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
  }, []);

  // ESC closes this secondary window (desktop efficiency-app convention).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      try {
        getCurrentWebviewWindow().close();
      } catch {
        // ignore
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return (
    <div className="app detail-only">
      <header className="topbar">
        <div className="topbar-title">Gemini 记录详情</div>
        <div className="topbar-search">
          <button
            className="btn-secondary"
            onClick={() => {
              try {
                getCurrentWebviewWindow().close();
              } catch {
                // ignore
              }
            }}
          >
            关闭
          </button>
        </div>
      </header>

      <div className="detail-only-body">
        {!hit ? (
          <div className="panel">
            <div className="empty">未加载到详情。请从主窗口点击“展开/新窗口查看”。</div>
          </div>
        ) : (
          <div className="panel">
            <div className="detail-title full">{hit.title || "(无标题)"}</div>
            <div className="detail-meta">
              <span className="pill">{hit.libraryName}</span>
              {hit.account ? <span className="pill">{hit.account}</span> : null}
              {hit.createdText ? <span className="pill">{hit.createdText}</span> : null}
              {hit.favorite ? <span className="pill pill-star">★</span> : null}
            </div>
            <div className="detail-row">
              <button onClick={() => openUrl(hit.url)} disabled={!hit.url}>
                打开链接
              </button>
            </div>
            <div className="detail-row">
              <div className="field">
                <div className="field-label">URL</div>
                <div className="mono wrap">{hit.url}</div>
              </div>
            </div>
            <div className="detail-row">
              <div className="field">
                <div className="field-label">标签</div>
                <div className="wrap">{hit.tags || "-"}</div>
              </div>
            </div>
            <div className="detail-row">
              <div className="field">
                <div className="field-label">备注</div>
                <div className="wrap pre">{hit.notes || "-"}</div>
              </div>
            </div>
            <div className="detail-row small">{hit.scrapedAt ? <div>导出时间：{hit.scrapedAt}</div> : null}</div>
          </div>
        )}
      </div>
    </div>
  );
}
