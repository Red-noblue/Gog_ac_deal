// VectorView: Qdrant（本地/远程）配置 + 语义索引维护（V1）

import { useEffect, useMemo, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { asErrorMessage } from "../lib/errors";
import { api } from "../lib/tauri";
import type { AiSettings, AiStatus, BootstrapResponse, QdrantSettings, QdrantStatus } from "../lib/types";

export function VectorView(props: { embedded?: boolean } = {}) {
  const embedded = !!props.embedded;
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [err, setErr] = useState("");

  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [cfg, setCfg] = useState<QdrantSettings | null>(null);
  const [qStatus, setQStatus] = useState<QdrantStatus | null>(null);
  const [aiCfg, setAiCfg] = useState<AiSettings | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);

  const [indexLibId, setIndexLibId] = useState<string>("");
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [secretsDraft, setSecretsDraft] = useState("");
  const [secretsPath, setSecretsPath] = useState("");
  const [secretsDirty, setSecretsDirty] = useState(false);
  const [loadingSecrets, setLoadingSecrets] = useState(false);

  async function refreshBootstrap() {
    const b = await api.bootstrap();
    setBoot(b);
    setCfg((prev) => prev ?? b.qdrant);
    setAiCfg((prev) => prev ?? b.ai);
    setIndexLibId((prev) => {
      if (prev && b.libraries.some((l) => l.id === prev)) return prev;
      if (b.defaultLibraryId) return b.defaultLibraryId;
      return b.libraries[0]?.id ?? "";
    });
  }

  async function refreshQdrantStatus() {
    const s = await api.qdrantStatus();
    setQStatus(s);
  }

  async function refreshAiStatus() {
    const s = await api.aiStatus();
    setAiStatus(s);
  }

  useEffect(() => {
    refreshBootstrap()
      .then(() => Promise.all([refreshQdrantStatus(), refreshAiStatus()]).then(() => {}))
      .catch((e) => setErr(asErrorMessage(e)));
  }, []);

  const mode = cfg?.mode || "local";
  const effectiveUrl = qStatus?.effectiveUrl || (mode === "local" ? `http://127.0.0.1:${cfg?.localPort ?? 6333}` : cfg?.remoteUrl ?? "");

  const canSave = !!cfg && !busy;
  const canInstall = !busy;
  const canStart = !busy && mode === "local";
  const canStop = !busy && mode === "local";

  const selectedLibName = useMemo(() => {
    const id = indexLibId;
    return boot?.libraries?.find((l) => l.id === id)?.name ?? "";
  }, [boot?.libraries, indexLibId]);

  async function onSave() {
    if (!cfg) return;
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      await api.qdrantSetConfig({
        mode: cfg.mode,
        remoteUrl: cfg.remoteUrl,
        apiKey: cfg.apiKey,
        localPort: cfg.localPort,
      });
      setStatusText("已保存");
      await refreshBootstrap();
      await refreshQdrantStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onSaveAi() {
    if (!aiCfg) return;
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      await api.aiSetConfig({
        embedProvider: aiCfg.embedProvider,
        bigmodelEmbedModel: aiCfg.bigmodelEmbedModel,
        geminiEmbedModel: aiCfg.geminiEmbedModel,
      });
      setStatusText("已保存 AI 设置");
      await refreshBootstrap();
      await refreshAiStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onInstall() {
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      const r = await api.qdrantInstallIfNeeded();
      setStatusText(r.installed ? `已安装：${r.version || r.tag || "(unknown)"}` : "未安装");
      await refreshQdrantStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onStart() {
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      const s = await api.qdrantStart();
      setQStatus(s);
      setStatusText(s.running ? "已启动" : "启动状态未知（请看日志）");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onStop() {
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      const s = await api.qdrantStop();
      setQStatus(s);
      setStatusText("已停止");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function onRebuildIndex() {
    if (!indexLibId) {
      setErr("请选择要重建索引的库");
      return;
    }
    setBusy(true);
    setErr("");
    setStatusText("");
    try {
      const r = await api.vectorIndexRebuild(indexLibId);
      setStatusText(`${selectedLibName || r.libraryId}：${r.message}`);
      await refreshQdrantStatus();
      await refreshAiStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function loadSecretsIntoEditor() {
    setLoadingSecrets(true);
    setErr("");
    try {
      const r = await api.aiSecretsRead();
      setSecretsDraft(r.content || "");
      setSecretsPath(r.path || "");
      setSecretsDirty(false);
      setStatusText("已加载 secrets");
      await refreshAiStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setLoadingSecrets(false);
    }
  }

  async function saveSecretsFromEditor() {
    setLoadingSecrets(true);
    setErr("");
    try {
      const p = await api.aiSecretsWrite(secretsDraft);
      setSecretsPath(p);
      setSecretsDirty(false);
      setStatusText("已保存 secrets");
      await refreshAiStatus();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setLoadingSecrets(false);
    }
  }

  // ESC 关闭窗口
  useEffect(() => {
    if (embedded) return;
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
  }, [embedded]);

  return (
    <div className={embedded ? "app app-embedded license-only" : "app license-only"}>
      <header className="topbar">
        <div className="topbar-title">向量设置</div>
        <div className="topbar-search">
          <button className="btn-secondary" disabled={busy} onClick={() => refreshQdrantStatus()}>
            刷新状态
          </button>
          {!embedded ? (
            <button
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                try {
                  getCurrentWebviewWindow().close();
                } catch {
                  // ignore
                }
              }}
              title="ESC 也可以关闭"
            >
              关闭
            </button>
          ) : null}
        </div>
      </header>

      <div className="license-only-body">
        <section className="panel">
          <div className="panel-title">Qdrant</div>
          {!cfg ? <div className="empty">加载中…</div> : null}
          {cfg ? (
            <>
              <div className="field">
                <div className="field-label">模式</div>
                <label className="toggle">
                  <input
                    type="radio"
                    name="qdrant-mode"
                    checked={cfg.mode === "local"}
                    onChange={() => setCfg({ ...cfg, mode: "local" })}
                    disabled={busy}
                  />
                  本地托管（自动下载/启动）
                </label>
                <div style={{ height: 6 }} />
                <label className="toggle">
                  <input
                    type="radio"
                    name="qdrant-mode"
                    checked={cfg.mode === "remote"}
                    onChange={() => setCfg({ ...cfg, mode: "remote" })}
                    disabled={busy}
                  />
                  远程（自建/云）
                </label>
              </div>

              {cfg.mode === "local" ? (
                <div className="field">
                  <div className="field-label">本地端口</div>
                  <div className="row">
                    <input
                      value={String(cfg.localPort || 6333)}
                      onChange={(e) => setCfg({ ...cfg, localPort: Number(e.currentTarget.value || "0") })}
                      placeholder="6333"
                      disabled={busy}
                      inputMode="numeric"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <button className="btn-secondary" disabled={!canInstall} onClick={onInstall}>
                      安装/检查
                    </button>
                    <button className="btn-secondary" disabled={!canStart} onClick={onStart}>
                      启动
                    </button>
                    <button className="btn-secondary" disabled={!canStop} onClick={onStop}>
                      停止
                    </button>
                  </div>
                  <div className="small">提示：首次使用会从 Qdrant 官方 Releases 下载对应平台二进制。</div>
                </div>
              ) : (
                <div className="field">
                  <div className="field-label">远程 URL</div>
                  <input
                    value={cfg.remoteUrl}
                    onChange={(e) => setCfg({ ...cfg, remoteUrl: e.currentTarget.value })}
                    placeholder="例如：https://xxxx.qdrant.tech 或 http://127.0.0.1:6333"
                    disabled={busy}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <div style={{ height: 8 }} />
                  <div className="field-label">API Key（可选）</div>
                  <input
                    value={cfg.apiKey}
                    onChange={(e) => setCfg({ ...cfg, apiKey: e.currentTarget.value })}
                    placeholder="可留空"
                    disabled={busy}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
              )}

              <div className="row">
                <button className="btn-secondary" disabled={!canSave} onClick={onSave}>
                  保存
                </button>
              </div>
            </>
          ) : null}
        </section>

        <section className="panel">
          <div className="panel-title">Embedding / 语义检索</div>
          {!aiCfg ? <div className="empty">加载中…</div> : null}
          {aiCfg ? (
            <>
              <div className="field">
                <div className="field-label">Embedding 提供方</div>
                <label className="toggle">
                  <input
                    type="radio"
                    name="embed-provider"
                    checked={aiCfg.embedProvider === "bigmodel"}
                    onChange={() => setAiCfg({ ...aiCfg, embedProvider: "bigmodel" })}
                    disabled={busy}
                  />
                  BigModel（默认）
                </label>
                <div style={{ height: 6 }} />
                <label className="toggle">
                  <input
                    type="radio"
                    name="embed-provider"
                    checked={aiCfg.embedProvider === "gemini"}
                    onChange={() => setAiCfg({ ...aiCfg, embedProvider: "gemini" })}
                    disabled={busy}
                  />
                  Gemini
                </label>
                <div style={{ height: 6 }} />
                <label className="toggle">
                  <input
                    type="radio"
                    name="embed-provider"
                    checked={aiCfg.embedProvider === "hash"}
                    onChange={() => setAiCfg({ ...aiCfg, embedProvider: "hash" })}
                    disabled={busy}
                  />
                  本地 Hash（无 API Key，效果较弱）
                </label>
                {boot?.capabilities?.fastembed ? (
                  <>
                    <div style={{ height: 6 }} />
                    <label className="toggle">
                      <input
                        type="radio"
                        name="embed-provider"
                        checked={aiCfg.embedProvider === "fastembed"}
                        onChange={() => setAiCfg({ ...aiCfg, embedProvider: "fastembed" })}
                        disabled={busy}
                      />
                      本地 fastembed（bge-small-zh-v1.5，首次会下载模型）
                    </label>
                  </>
                ) : null}
              </div>

              {aiCfg.embedProvider === "bigmodel" ? (
                <div className="field">
                  <div className="field-label">BigModel embedding 模型</div>
                  <input
                    value={aiCfg.bigmodelEmbedModel}
                    onChange={(e) => setAiCfg({ ...aiCfg, bigmodelEmbedModel: e.currentTarget.value })}
                    placeholder="embedding-3"
                    disabled={busy}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
              ) : null}

              {aiCfg.embedProvider === "gemini" ? (
                <div className="field">
                  <div className="field-label">Gemini embedding 模型</div>
                  <input
                    value={aiCfg.geminiEmbedModel}
                    onChange={(e) => setAiCfg({ ...aiCfg, geminiEmbedModel: e.currentTarget.value })}
                    placeholder="gemini-embedding-001"
                    disabled={busy}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
              ) : null}

              <div className="row">
                <button className="btn-secondary" disabled={busy} onClick={onSaveAi}>
                  保存 AI 设置
                </button>
                <button className="btn-secondary" disabled={busy} onClick={() => refreshAiStatus()}>
                  刷新 AI 状态
                </button>
              </div>

              <div className="small">
                Key 状态：BigModel={aiStatus?.hasBigmodelKey ? "yes" : "no"}，Gemini={aiStatus?.hasGeminiKey ? "yes" : "no"}
              </div>
              <div className="small">
                secrets 路径：<span className="mono">{aiStatus?.secretsPath || "-"}</span>
              </div>
              <div className="small">提示：密钥默认读取 secrets/ai.secrets.local.json（项目内，已被 .gitignore 排除）。</div>
              <div className="row">
                <button
                  className="btn-secondary"
                  disabled={busy}
                  onClick={async () => {
                    setSecretsOpen(true);
                    // Lazy-load to avoid showing secrets unless user asks.
                    await loadSecretsIntoEditor();
                  }}
                  title="在应用内编辑 secrets 文件（不会上传；仅保存在本机）"
                >
                  编辑密钥
                </button>
              </div>
            </>
          ) : null}
        </section>

        <section className="panel">
          <div className="panel-title">状态</div>
          <div className="small">
            Effective URL：<span className="mono">{effectiveUrl || "-"}</span>
          </div>
          <div className="small">Installed：{qStatus?.installed ? "yes" : "no"} {qStatus?.installedVersion ? `(${qStatus.installedVersion})` : ""}</div>
          <div className="small">
            Running：{qStatus?.running ? "yes" : "no"} {qStatus?.runningManaged ? "(managed)" : ""}{" "}
            {qStatus?.pid ? `pid=${qStatus.pid}` : ""}
          </div>
          <div className="small">
            Log：<span className="mono">{qStatus?.logPath || "-"}</span>
          </div>
          <div className="footer">
            {busy ? <span className="pill">处理中…</span> : null}
            {statusText ? <span className="pill pill-ok">{statusText}</span> : null}
            {err ? <span className="pill pill-err">{err}</span> : null}
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">语义索引（V1）</div>
          <div className="small">当前文本来源：标题 + 标签 + 备注（正文暂为空）。</div>
          <div style={{ height: 8 }} />
          <div className="row">
            <select value={indexLibId} disabled={busy} onChange={(e) => setIndexLibId(e.currentTarget.value)}>
              {(boot?.libraries || []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
            <button className="btn-secondary" disabled={busy || !indexLibId} onClick={onRebuildIndex}>
              重建索引
            </button>
          </div>
        </section>
      </div>

      {secretsOpen ? (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            // Click outside to close
            if (e.target !== e.currentTarget) return;
            setSecretsOpen(false);
          }}
        >
          <div className="modal" style={{ width: 920, maxWidth: "92vw" }}>
            <div className="modal-title">AI 密钥（secrets）</div>
            <div className="small">
              说明：这里编辑的是本机 secrets 文件（JSON）。不会上传/不会写入库文件；请自行保管。
              <br />
              保存后可回到【批量设置】点击“刷新 API / 测试 API”。
            </div>
            <div style={{ height: 8 }} />
            <div className="small">
              文件：<span className="mono">{secretsPath || "-"}</span>
              {secretsDirty ? <span className="pill pill-warn" style={{ marginLeft: 8 }}>未保存</span> : null}
            </div>
            <div style={{ height: 8 }} />
            <textarea
              value={secretsDraft}
              onChange={(e) => {
                setSecretsDraft(e.currentTarget.value);
                setSecretsDirty(true);
              }}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              style={{ width: "100%", height: 420, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" }}
              disabled={loadingSecrets}
            />
            <div className="modal-actions">
              <button className="modal-cancel" disabled={loadingSecrets} onClick={() => setSecretsOpen(false)}>
                关闭
              </button>
              <button className="btn-secondary" disabled={loadingSecrets} onClick={loadSecretsIntoEditor}>
                重新加载
              </button>
              <button className="modal-ok" disabled={loadingSecrets || !secretsDirty} onClick={saveSecretsFromEditor}>
                保存
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
