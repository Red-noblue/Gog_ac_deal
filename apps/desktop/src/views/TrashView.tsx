import { useCallback, useEffect, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { asErrorMessage } from "../lib/errors";
import { api } from "../lib/tauri";
import type { BootstrapResponse } from "../lib/types";

type ConfirmState = null | {
  title: string;
  message: string;
  confirmText: string;
  danger?: boolean;
  action: () => void | Promise<void>;
};

export function TrashView() {
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const [days, setDays] = useState<number>(0);
  const [confirm, setConfirm] = useState<ConfirmState>(null);

  const refresh = useCallback(async () => {
    const b = await api.bootstrap();
    setBoot(b);
    setDays(typeof b.trashAutoCleanDays === "number" ? b.trashAutoCleanDays : 0);
  }, []);

  const notifyMainChanged = useCallback(async (reason: string) => {
    try {
      const cur = getCurrentWebviewWindow();
      await cur.emitTo("main", "zys:store-changed", { reason, ts: Date.now() });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refresh().catch((e) => setErr(asErrorMessage(e)));
  }, [refresh]);

  async function setAutoCleanDays() {
    const v = Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0;
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const newDays = await api.trashSetAutoCleanDays(v);
      setDays(newDays);
      await refresh();
      setStatus(newDays === 0 ? "已设置：永不自动清理" : `已设置：${newDays} 天自动清理`);
      await notifyMainChanged("trash_set_auto_clean_days");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function emptyTrash() {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const removed = await api.trashEmpty();
      await refresh();
      setStatus(`已清空回收站：删除 ${removed} 项`);
      await notifyMainChanged("trash_empty");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function restore(id: string) {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      await api.trashRestore(id);
      await refresh();
      setStatus("已还原");
      await notifyMainChanged("trash_restore");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function hardDelete(id: string) {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      await api.trashDelete(id);
      await refresh();
      setStatus("已彻底删除");
      await notifyMainChanged("trash_delete");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // Trap ESC so it doesn't accidentally close the recycle-bin window.
  // - ESC: close confirm dialog if open; otherwise close this window.
  // - Enter: confirm the dangerous action when confirm dialog is open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (confirm && !busy) {
          setConfirm(null);
          return;
        }
        try {
          getCurrentWebviewWindow().close();
        } catch {
          // ignore
        }
        return;
      }
      if (e.key === "Enter" && confirm && !busy) {
        e.preventDefault();
        const action = confirm.action;
        setConfirm(null);
        void action();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirm, busy]);

  return (
    <div className="app trash-only utility-page trash-settings-page">
      <header className="topbar">
        <div className="topbar-title">回收站</div>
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

      <div className="trash-only-body trash-settings-body">
        <section className="panel">
          <div className="panel-title">设置</div>
          <div className="row">
            <div className="field inline">
              <div className="field-label">自动清理（天）</div>
              <input
                type="number"
                min={0}
                step={1}
                value={days}
                onChange={(e) => setDays(Number(e.currentTarget.value))}
                disabled={busy}
                title="0 表示永不自动清理"
              />
              <div className="small">0=永不</div>
            </div>
            <button className="btn-secondary" disabled={busy} onClick={setAutoCleanDays}>
              保存
            </button>
            <button
              className="lib-delete"
              disabled={busy || (boot?.trash?.length ?? 0) === 0}
              onClick={() =>
                setConfirm({
                  title: "清空回收站（危险）",
                  message: "确定要清空回收站吗？\n\n注意：此操作不可恢复。\n提示：按回车可直接执行。",
                  confirmText: "清空",
                  danger: true,
                  action: () => emptyTrash(),
                })
              }
            >
              清空回收站
            </button>
            <button className="btn-secondary" disabled={busy} onClick={() => refresh()}>
              刷新
            </button>
          </div>
          <div className="footer">
            {busy ? <span className="pill">处理中…</span> : null}
            {status ? <span className="pill pill-ok">{status}</span> : null}
            {err ? <span className="pill pill-err">{err}</span> : null}
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">条目（{boot?.trash?.length ?? 0}）</div>
          <div className="trash-list">
            {(boot?.trash ?? []).map((t) => (
              <div key={t.id} className="trash-item">
                <div className="trash-name" title={t.path}>
                  <div className="truncate">
                    <strong>{t.name}</strong>
                  </div>
                  <div className="small">
                    删除时间：{t.deletedAt?.slice(0, 19).replace("T", " ")} | 原路径：
                    <span className="mono"> {t.originalPath}</span>
                  </div>
                </div>
                <div className="trash-buttons">
                  <button className="btn-secondary" disabled={busy} onClick={() => restore(t.id)}>
                    还原
                  </button>
                  <button
                    className="lib-delete"
                    disabled={busy}
                    onClick={() =>
                      setConfirm({
                        title: "彻底删除（危险）",
                        message: `确定要从回收站彻底删除「${t.name}」吗？\n\n注意：此操作不可恢复。\n提示：按回车可直接执行。`,
                        confirmText: "彻底删除",
                        danger: true,
                        action: () => hardDelete(t.id),
                      })
                    }
                  >
                    彻底删除
                  </button>
                </div>
              </div>
            ))}
            {!boot || (boot.trash ?? []).length === 0 ? <div className="empty">回收站为空。</div> : null}
          </div>
        </section>
      </div>

      {confirm ? (
        <div className="modal-backdrop" onClick={() => !busy && setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">{confirm.title}</div>
            <div className="modal-body">
              {confirm.message.split("\n").map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="modal-cancel" disabled={busy} onClick={() => setConfirm(null)}>
                取消
              </button>
              <button
                className={`modal-ok ${confirm.danger ? "modal-danger" : ""}`}
                disabled={busy}
                onClick={async () => {
                  const action = confirm.action;
                  setConfirm(null);
                  await action();
                }}
              >
                {confirm.confirmText}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
