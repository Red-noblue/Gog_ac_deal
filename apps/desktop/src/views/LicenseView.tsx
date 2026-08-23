// LicenseView: licensing/payment test page (3 slots + weekly check-in).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import QRCode from "qrcode";
import { asErrorMessage } from "../lib/errors";
import { IconRefresh } from "../components/icons";
import { api } from "../lib/tauri";
import {
  licenseApi,
  loadLicenseKey,
  loadLicensePrefs,
  loadOrCreateFingerprint,
  loadTicket,
  loadLocalTicketStatus,
  refreshJwksCache,
  saveLicenseKey,
  saveLicensePrefs,
  saveTicket,
  verifyLocalTicketWithCache,
  type LicenseSlotsResponse,
  type PaymentCreateResponse,
  type PaymentOrderResponse,
  type PaymentInfoResponse,
} from "../lib/license";
import { evaluateProGate } from "../lib/pro";
import type { NetProfile, NetworkSettings } from "../lib/types";

export function LicenseView(props: { embedded?: boolean } = {}) {
  const embedded = !!props.embedded;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const [netStatus, setNetStatus] = useState<"unknown" | "ok" | "fail">("unknown");
  const [netMeta, setNetMeta] = useState<null | { status: number; message: string; profileName: string }>(null);

  const [prefs, setPrefs] = useState(() => loadLicensePrefs());
  const [licenseKey, setLicenseKey] = useState(() => loadLicenseKey());
  const [fingerprint] = useState(() => loadOrCreateFingerprint());
  const [ticket, setTicket] = useState(() => loadTicket());
  const [localTicket, setLocalTicket] = useState(() => loadLocalTicketStatus());
  const [slots, setSlots] = useState<LicenseSlotsResponse | null>(null);
  const [paymentInfo, setPaymentInfo] = useState<PaymentInfoResponse | null>(null);
  const [claimProvider, setClaimProvider] = useState("");
  const [claimOrderId, setClaimOrderId] = useState("");
  const [claimEmail, setClaimEmail] = useState("");
  const [proTestResult, setProTestResult] = useState("");

  // XunhuPay in-app checkout (QR -> poll -> auto-claim).
  const [payEmail, setPayEmail] = useState(() => {
    try {
      return (localStorage.getItem("zys_pay_email_v1") || "").trim();
    } catch {
      return "";
    }
  });
  const [payChannel, setPayChannel] = useState<"alipay" | "wechat">("alipay");
  const [payProductId, setPayProductId] = useState("pro_test");
  const [payOrder, setPayOrder] = useState<null | PaymentCreateResponse>(null);
  const [payOrderStatus, setPayOrderStatus] = useState<null | PaymentOrderResponse>(null);
  const [payQrDataUrl, setPayQrDataUrl] = useState<string | null>(null);
  const [payClaimed, setPayClaimed] = useState(false);
  const [payBusy, setPayBusy] = useState(false);
  const [payErr, setPayErr] = useState("");
  const payPollInFlightRef = useRef(false);

  function nowId() {
    return `p_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
  }

  const safeProducts = useMemo(() => {
    const raw = (paymentInfo as any)?.products;
    return Array.isArray(raw) ? (raw as any[]) : [];
  }, [paymentInfo]);

  const providerOptions = useMemo(() => {
    const ids = Array.isArray(paymentInfo?.providers) ? paymentInfo.providers.map((id) => String(id || "").trim()).filter(Boolean) : [];
    return Array.from(new Set(ids));
  }, [paymentInfo]);

  const automaticPaymentProvider = String(paymentInfo?.create?.provider || "").trim();

  const providerLabel = useCallback(
    (provider: string) => paymentInfo?.providerLabels?.[provider] || provider,
    [paymentInfo?.providerLabels],
  );

  const entitlementText = useMemo(() => {
    const ent = slots?.entitlement;
    if (!ent) return "未开通 / 未识别 entitlement";
    const end = ent.currentPeriodEnd ? ent.currentPeriodEnd.slice(0, 19).replace("T", " ") : "(no end)";
    const grace = ent.graceUntil ? ent.graceUntil.slice(0, 19).replace("T", " ") : "(none)";
    return `${ent.plan} / ${ent.status} | end=${end} | grace=${grace}`;
  }, [slots?.entitlement]);

  const localTicketText = useMemo(() => {
    if (!localTicket.ok) return `无/不可用（${localTicket.error}）`;
    const exp = localTicket.claims.exp.slice(0, 19).replace("T", " ");
    const grace = localTicket.claims.graceUntil.slice(0, 19).replace("T", " ");
    const v = localTicket.verified === null ? "未验签" : localTicket.verified ? "验签OK" : "验签FAIL";
    const live = localTicket.expired ? (localTicket.inGrace ? "宽限期" : "已过期") : "有效";
    return `${localTicket.claims.plan} | ${live} | exp=${exp} | grace=${grace} | ${v}`;
  }, [localTicket]);

  const proGate = useMemo(() => evaluateProGate(localTicket), [localTicket]);

  useEffect(() => {
    // Always show current local ticket status (offline) even when backend is unreachable.
    setLocalTicket(loadLocalTicketStatus());
    verifyLocalTicketWithCache()
      .then((v) => setLocalTicket(v))
      .catch(() => {
        // ignore (verified stays null)
      });
  }, [ticket]);

  // Persist pay email (best-effort).
  useEffect(() => {
    try {
      localStorage.setItem("zys_pay_email_v1", (payEmail || "").trim());
    } catch {
      // ignore
    }
  }, [payEmail]);

  // Pick a default product when backend returns product list.
  useEffect(() => {
    const ids = safeProducts
      .map((p: any) => String(p?.id || "").trim())
      .filter(Boolean);
    if (!ids.length) return;
    if (ids.includes(payProductId)) return;
    setPayProductId(ids[0]);
  }, [safeProducts, payProductId]);

  // Keep payChannel aligned with backend-configured channels (avoid showing an option that will 500).
  useEffect(() => {
    const raw = (paymentInfo as any)?.xunhu?.channels;
    const chs = Array.isArray(raw) ? (raw as string[]) : undefined;
    if (!chs || !chs.length) return;
    if (chs.includes(payChannel)) return;
    const next = (chs.includes("alipay") ? "alipay" : chs[0]) as "alipay" | "wechat";
    setPayChannel(next);
  }, [paymentInfo, payChannel]);

  useEffect(() => {
    if (claimProvider && providerOptions.includes(claimProvider)) return;
    setClaimProvider(providerOptions[0] || "");
  }, [claimProvider, providerOptions]);

  const refresh = useCallback(async () => {
    setBusy(true);
    setErr("");
    setStatus("");
    let healthOk = false;
    try {
      setNetStatus("unknown");
      const baseUrl = (prefs.baseUrl || "").trim().replace(/\/+$/, "");
      if (!baseUrl) throw new Error("未设置后端地址（baseUrl）");
      // Use /health for reachability tests: stable, lightweight, no auth required.
      const testUrl = `${baseUrl}/health`;
      if (isTauri()) {
        const r = await api.netTest("license_backend", testUrl);
        setNetMeta({ status: r.status, message: r.message, profileName: r.usedProfileName });
        // Treat 5xx as unreachable for product UX. 4xx is still "reachable" (auth/config issues will be shown later).
        if (r.status === 0 || r.status >= 500) throw new Error(r.message || `HTTP ${r.status}`);
      } else {
        const resp = await fetch(testUrl);
        setNetMeta({ status: resp.status, message: `HTTP ${resp.status}`, profileName: "browser" });
        if (resp.status >= 500) throw new Error(`HTTP ${resp.status}`);
      }
      healthOk = true;
      setNetStatus("ok");

      // Load the payment capabilities together with the rest of the authorization status.
      try {
        setPaymentInfo(await licenseApi.paymentInfo(prefs));
      } catch {
        setPaymentInfo(null);
      }

      // Best-effort: refresh JWKS cache so offline ticket verification works.
      refreshJwksCache(prefs)
        .then(() => verifyLocalTicketWithCache().then((v) => setLocalTicket(v)))
        .catch(() => {
          // ignore
        });

      if (!licenseKey.trim()) {
        setSlots(null);
        setStatus("后端可达（未填写 license key）");
        return;
      }

      const data = await licenseApi.slots(prefs, licenseKey);
      setSlots(data);
      setStatus("已刷新授权状态");
    } catch (e) {
      if (!healthOk) setNetStatus("fail");
      if (!healthOk) {
        const msg = asErrorMessage(e);
        setNetMeta((prev) => prev ?? { status: 0, message: msg, profileName: "" });
      }
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [prefs, licenseKey]);

  useEffect(() => {
    // Generate QR image for payOrder.pay.qr (a URL string), so we don't depend on embedding 3rd-party pages.
    setPayQrDataUrl(null);
    const qrText = (payOrder?.pay?.qr || "").trim();
    if (!qrText) return;
    let cancelled = false;
    QRCode.toDataURL(qrText, { margin: 1, width: 260, errorCorrectionLevel: "M" })
      .then((dataUrl: string) => {
        if (cancelled) return;
        setPayQrDataUrl(dataUrl);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, [payOrder?.pay?.qr]);

  const pollPayOrder = useCallback(
    async (opts?: { sync?: boolean }) => {
      if (!payOrder) return;
      if (payClaimed) return;
      // Prevent overlapping polls (setInterval + manual click) from piling up and freezing UX.
      if (payPollInFlightRef.current) return;
      payPollInFlightRef.current = true;
      try {
        const r = await licenseApi.paymentOrder(prefs, {
          provider: payOrder.provider,
          orderId: payOrder.orderId,
          sync: !!opts?.sync,
          syncKey: payOrder.syncKey,
        });
        setPayOrderStatus(r);

        if (!r.canClaim) return;

        // Auto-claim (stable UX: no manual orderId).
        const email = payEmail.trim();
        const res = await licenseApi.paymentClaim(prefs, {
          provider: payOrder.provider,
          orderId: payOrder.orderId,
          syncKey: payOrder.syncKey,
          email: email || undefined,
        });
        setPayClaimed(true);
        setLicenseKey(res.licenseKey);
        saveLicenseKey(res.licenseKey);
        setStatus("支付成功，已自动领取并保存 License Key");
        try {
          const data = await licenseApi.slots(prefs, res.licenseKey);
          setSlots(data);
        } catch {
          // ignore (user can click refresh)
        }
      } catch (e) {
        setPayErr(asErrorMessage(e));
      } finally {
        payPollInFlightRef.current = false;
      }
    },
    [payOrder, payClaimed, prefs, payEmail]
  );

  useEffect(() => {
    // Auto-poll while pending (low pressure).
    if (!payOrder) return;
    if (payClaimed) return;
    let stopped = false;
    const run = async () => {
      if (stopped) return;
      await pollPayOrder();
    };
    void run();
    const t = window.setInterval(() => {
      void pollPayOrder();
    }, 4000);
    return () => {
      stopped = true;
      window.clearInterval(t);
    };
  }, [payOrder?.orderId, payClaimed, pollPayOrder]);

  async function openBuyUrl() {
    const url = (paymentInfo?.buyUrl || "").trim();
    if (!url) {
      setErr("后端未配置 buyUrl（/v1/payment/info）");
      return;
    }
    try {
      if (isTauri()) {
        await api.systemOpenUrl({ url, kind: "system", newWindow: true });
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function openPayUrl(url: string | null | undefined) {
    const u = String(url || "").trim();
    if (!u) return;
    try {
      if (isTauri()) {
        await api.systemOpenUrl({ url: u, kind: "system", newWindow: true });
      } else {
        window.open(u, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      setPayErr(asErrorMessage(e));
    }
  }

  async function createPayOrder() {
    if (!automaticPaymentProvider) {
      setPayErr("后端未提供自动支付渠道，请先配置并刷新授权服务");
      return;
    }
    setPayBusy(true);
    setPayErr("");
    try {
      const email = payEmail.trim();
      const res = await licenseApi.paymentCreate(prefs, {
        provider: automaticPaymentProvider,
        channel: payChannel,
        productId: payProductId,
        email: email || undefined,
      });
      setPayOrder(res);
      setPayOrderStatus(null);
      setPayClaimed(false);
      setPayErr("");
    } catch (e) {
      setPayErr(asErrorMessage(e));
    } finally {
      setPayBusy(false);
    }
  }

  async function claimLicenseKey() {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const provider = claimProvider.trim();
      const orderId = claimOrderId.trim();
      const email = claimEmail.trim();
      const res = await licenseApi.paymentClaim(prefs, { provider, orderId, email: email || undefined });
      setLicenseKey(res.licenseKey);
      saveLicenseKey(res.licenseKey);
      setStatus("已领取并保存 License Key");
      await refresh();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function bindLicenseBackendToLocalProxy() {
    if (!isTauri()) {
      setErr("当前不是桌面端环境（Tauri），无法修改出网 Profile 绑定");
      return;
    }
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const baseUrl = (prefs.baseUrl || "").trim().replace(/\/+$/, "");
      if (!baseUrl) throw new Error("请先填写后端地址（baseUrl）");
      const testUrl = `${baseUrl}/health`;

      const boot = await api.bootstrap();
      const netBase = boot.network as NetworkSettings;

      // Local dev backend (wrangler dev) should never be tested through a proxy:
      // - For HTTP proxy, many clients block CONNECT to 127.0.0.1
      // - For SOCKS5h, 127.0.0.1 resolves on the *proxy side*, not your machine
      try {
        const u = new URL(testUrl);
        const host = (u.hostname || "").toLowerCase();
        if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0") {
          const draft = JSON.parse(JSON.stringify(netBase)) as NetworkSettings;
          draft.bindings.licenseBackendProfileId = "direct";
          await api.netSetSettings(draft);
          setStatus(
            `检测到后端是本机地址（${u.hostname}），已将“授权后端”出网绑定为直连（direct）。如需访问线上后端，请先把 baseUrl 改为 workers.dev 地址后再绑定代理。`
          );
          await refresh();
          return;
        }
      } catch {
        // ignore URL parse errors and fall back to normal proxy binding logic
      }

      // Candidates cover Clash/Clash-Verge common setups:
      // - mixed-port: 7890 (supports both HTTP + SOCKS)
      // - socks-port: 7891 (optional, may not be enabled)
      const candidates: Array<{ name: string; proxyUrl: string }> = [
        { name: "Local Mixed SOCKS5h 7890", proxyUrl: "socks5h://127.0.0.1:7890" },
        { name: "Local Mixed SOCKS5 7890", proxyUrl: "socks5://127.0.0.1:7890" },
        { name: "Local HTTP 7890", proxyUrl: "http://127.0.0.1:7890" },
        { name: "Local SOCKS5h 7891", proxyUrl: "socks5h://127.0.0.1:7891" },
        { name: "Local SOCKS5 7891", proxyUrl: "socks5://127.0.0.1:7891" },
        { name: "Local HTTP 7891", proxyUrl: "http://127.0.0.1:7891" },
      ];

      type Attempt = {
        name: string;
        proxyUrl: string;
        ok: boolean;
        status: number;
        elapsedMs: number;
        message: string;
      };

      const attempts: Attempt[] = [];
      let chosen: { prof: NetProfile; net: NetworkSettings } | null = null;

      for (const c of candidates) {
        const draft = JSON.parse(JSON.stringify(netBase)) as NetworkSettings;
        let prof: NetProfile | undefined = draft.profiles.find(
          (p) => p.mode === "manual" && (p.proxyUrl || "").trim() === c.proxyUrl
        );
        if (!prof) {
          prof = {
            id: nowId(),
            name: c.name,
            mode: "manual",
            proxyUrl: c.proxyUrl,
            timeoutMs: 45000,
            connectTimeoutMs: 15000,
            retries: 2,
            minIntervalMs: 0,
            maxConcurrency: 4,
          };
          draft.profiles = [...draft.profiles, prof];
        }

        draft.bindings.licenseBackendProfileId = prof.id;

        try {
          const r = await api.netTestWithSettings(draft, "license_backend", testUrl);
          attempts.push({
            name: c.name,
            proxyUrl: c.proxyUrl,
            ok: r.ok,
            status: r.status,
            elapsedMs: r.elapsedMs,
            message: r.message,
          });
          // Treat 2xx-4xx as reachable; 0/5xx means proxy/network is not working for this backend.
          if (r.status >= 200 && r.status < 500) {
            chosen = { prof, net: draft };
            break;
          }
        } catch (e) {
          attempts.push({
            name: c.name,
            proxyUrl: c.proxyUrl,
            ok: false,
            status: 0,
            elapsedMs: 0,
            message: asErrorMessage(e),
          });
        }
      }

      if (!chosen) {
        const lines = attempts
          .map((a) => `- ${a.name}（${a.proxyUrl}）：status=${a.status} ${a.message}（${a.elapsedMs}ms）`)
          .join("\n");
        const has5xx = attempts.some((a) => a.status >= 500);
        const hint = has5xx
          ? "\n提示：代理端口有响应但返回 5xx（如 502），通常表示代理软件未连接可用节点/上游不可用。"
          : "";
        throw new Error(
          `本机代理测试失败（后端不可达）。\n${lines || "- （无测试结果）"}${hint}\n建议：确认本机代理软件已启用且节点可用；或在“网络/代理”里手动填写 proxyUrl 测试后再绑定。`
        );
      }

      await api.netSetSettings(chosen.net);
      setStatus(`已绑定授权出网到：${chosen.prof.name}（${chosen.prof.proxyUrl}）`);
      await refresh();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(() => {
    // Payment capabilities are public and should be visible even before a license key is entered.
    licenseApi
      .paymentInfo(prefs)
      .then((v) => setPaymentInfo(v))
      .catch(() => setPaymentInfo(null));
    // Best-effort auto refresh when window opens (only if licenseKey is set).
    // NOTE: Do NOT auto refresh on every prefs edit (baseUrl typing), otherwise UI may feel "locked".
    if (!licenseKey.trim()) return;
    refreshRef
      .current()
      .catch(() => {
        // ignore
      });
  }, [licenseKey]);

  async function onSaveSettings() {
    setErr("");
    setStatus("");
    try {
      saveLicensePrefs(prefs);
      saveLicenseKey(licenseKey);
      licenseApi
        .paymentInfo(prefs)
        .then((v) => setPaymentInfo(v))
        .catch(() => setPaymentInfo(null));
      setStatus("已保存");
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function bind(slotNo: number) {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const deviceName = navigator.platform || "Desktop";
      const platform = navigator.userAgent;
      const res = await licenseApi.bind(prefs, licenseKey, { slotNo, fingerprint, deviceName, platform });
      saveTicket(res.ticket);
      setTicket(res.ticket);
      setStatus(`已绑定 slot ${slotNo}（下次可切换：${res.nextChangeAt ? res.nextChangeAt.slice(0, 10) : "未知"}）`);
      await refresh();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function unbind(slotNo: number) {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const res = await licenseApi.unbind(prefs, licenseKey, { slotNo });
      setStatus(`已解绑 slot ${slotNo}（下次可切换：${res.nextChangeAt ? res.nextChangeAt.slice(0, 10) : "未知"}）`);
      await refresh();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function checkin() {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const res = await licenseApi.checkin(prefs, licenseKey, { fingerprint });
      saveTicket(res.ticket);
      setTicket(res.ticket);
      setStatus(`已续签：有效至 ${res.expiresAt.slice(0, 10)}（宽限至 ${res.graceUntil.slice(0, 10)}）`);
      await refresh();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // Trap ESC so it doesn't accidentally close without saving if user expects it to dismiss dialogs.
  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        try {
          getCurrentWebviewWindow().close();
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [embedded]);

  return (
    <div className={embedded ? "app app-embedded license-only license-settings-page" : "app license-only license-settings-page"}>
      <header className="topbar">
        <div className="topbar-title">授权</div>
        <div className="topbar-search">
          <div className="net-indicator">
            <button className="btn-secondary iconbtn" disabled={busy} onClick={() => refresh()} title="刷新">
              <IconRefresh size={18} />
            </button>
            <span
              className={`net-dot ${netStatus === "ok" ? "net-dot-ok" : netStatus === "fail" ? "net-dot-fail" : ""}`}
              title={
                netStatus === "ok"
                  ? `后端可达${netMeta ? `（${netMeta.message}${netMeta.profileName ? `, profile=${netMeta.profileName}` : ""}）` : ""}`
                  : netStatus === "fail"
                    ? `后端不可达${netMeta ? `（${netMeta.message}${netMeta.profileName ? `, profile=${netMeta.profileName}` : ""}）` : ""}`
                    : "未检测"
              }
            />
          </div>
          <button className="btn-secondary" disabled={busy} onClick={() => checkin()}>
            续签（check-in）
          </button>
          {!embedded ? (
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
          ) : null}
        </div>
      </header>

      <div className="license-only-body">
        <section className="panel">
          <div className="panel-title">配置</div>
          <div className="row">
            <input
              value={prefs.baseUrl}
              onChange={(e) => {
                // Never capture `e` inside a state-updater function:
                // React will null out `currentTarget` after the handler returns,
                // and the updater runs later during render (-> white screen).
                const v = e.currentTarget.value;
                setPrefs((p) => ({ ...p, baseUrl: v }));
              }}
              placeholder="后端地址（例如 https://xxx.workers.dev 或 http://127.0.0.1:8787）"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={busy}
            />
            <button className="btn-secondary" disabled={busy} onClick={onSaveSettings}>
              保存
            </button>
          </div>
          <div className="row">
            <button className="btn-secondary" disabled={busy} onClick={() => void bindLicenseBackendToLocalProxy()}>
              一键绑定授权到本机代理（自动探测 7890/7891）
            </button>
            <div className="small">
              提示：当 `*.workers.dev` 在当前网络不稳定时，建议给 “license_backend” 模块绑定到本机代理（优先 socks5h，让代理解析域名）。
            </div>
          </div>
          <div className="row">
            <input
              value={licenseKey}
              onChange={(e) => setLicenseKey(e.currentTarget.value)}
              placeholder="License Key（购买后获得）"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={busy}
            />
            <button className="btn-secondary" disabled={busy} onClick={() => saveLicenseKey(licenseKey)}>
              仅保存 Key
            </button>
          </div>
          <div className="small">
            指纹（本机）：<span className="mono">{fingerprint}</span>
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">购买 / 领取 License Key</div>
          <div className="small">
            推荐：直接在应用内生成二维码 → 扫码付款 → 自动领取 Key（无需手填 orderId）。
          </div>
          <div className="small">自动支付渠道：{automaticPaymentProvider ? providerLabel(automaticPaymentProvider) : "后端未提供"}</div>

          <div className="row">
            <select
              value={payProductId}
              disabled={busy || payBusy}
              onChange={(e) => setPayProductId(e.currentTarget.value)}
              title="选择套餐"
            >
              {(safeProducts.length
                ? safeProducts
                : [{ id: "pro_test", title: "pro_test", totalFee: "0.01", currency: "CNY", periodDays: 7 }]
              ).map((p: any) => (
                <option key={String(p?.id)} value={String(p?.id)}>
                  {String(p?.title || p?.id)}（{String(p?.totalFee || "0.01")} {String(p?.currency || "CNY")}）
                </option>
              ))}
            </select>
            <select
              value={payChannel}
              disabled={busy || payBusy}
              onChange={(e) => setPayChannel(e.currentTarget.value as "alipay" | "wechat")}
              title="支付方式"
            >
              {(() => {
                const raw = (paymentInfo as any)?.xunhu?.channels;
                const chs = Array.isArray(raw) ? (raw as string[]) : undefined;
                const allowAlipay = !chs || chs.includes("alipay");
                const allowWechat = !chs || chs.includes("wechat");
                return (
                  <>
                    {allowAlipay ? <option value="alipay">支付宝</option> : null}
                    {allowWechat ? <option value="wechat">微信</option> : null}
                  </>
                );
              })()}
            </select>
          </div>

          <div className="row">
            <input
              value={payEmail}
              onChange={(e) => setPayEmail(e.currentTarget.value)}
              placeholder="购买 email（用于订单校验/找回）"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={busy || payBusy}
            />
            <button className="btn-secondary" disabled={busy || payBusy || !automaticPaymentProvider} onClick={() => void createPayOrder()}>
              生成二维码
            </button>
          </div>

          {payErr ? (
            <div className="footer">
              <span className="pill pill-err">{payErr}</span>
              {payErr.includes("HTTP 502") ? (
                <div className="small" style={{ marginTop: 6 }}>
                  提示：这通常是网络/代理导致的后端不可达（`*.workers.dev`）。可先点本页的“ 一键绑定授权到本机代理 ”再重试，并检查本机代理端口是否可用（如 127.0.0.1:7890）。
                </div>
              ) : null}
            </div>
          ) : null}

          {payOrder ? (
            <div style={{ marginTop: 10 }}>
              <div className="small">
                订单：<span className="mono">{payOrder.orderId}</span> · 金额：{payOrder.totalFee} {payOrder.currency}
              </div>
              <div className="small">
                状态：<span className="mono">{payOrderStatus?.status || "pending"}</span>{" "}
                {payClaimed ? <span className="pill pill-ok">已领取</span> : null}
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn-secondary" disabled={busy || payBusy} onClick={() => void pollPayOrder()}>
                  刷新订单
                </button>
                <button
                  className="btn-secondary"
                  disabled={busy || payBusy || !payOrder.syncKey}
                  onClick={() => void pollPayOrder({ sync: true })}
                  title={!payOrder.syncKey ? "后端未提供 syncKey" : "用于 webhook 延迟时的手动同步"}
                >
                  同步订单
                </button>
                <button
                  className="btn-secondary"
                  disabled={busy || payBusy || !payOrder.pay?.payUrl}
                  onClick={() => void openPayUrl(payOrder.pay?.payUrl)}
                >
                  打开支付页
                </button>
              </div>

              {payQrDataUrl ? (
                <div style={{ marginTop: 10, display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
                  <img
                    src={payQrDataUrl}
                    width={260}
                    height={260}
                    style={{ borderRadius: 12, border: "1px solid rgba(255,255,255,0.12)" }}
                    alt="支付二维码"
                  />
                  <div className="small" style={{ maxWidth: 520 }}>
                    请用 {payChannel === "alipay" ? "支付宝" : "微信"} 扫码支付。支付完成后会自动领取并保存 License Key。
                  </div>
                </div>
              ) : (
                <div className="small" style={{ marginTop: 10 }}>
                  二维码生成中…（如长时间不出现，可点“刷新订单”或“打开支付页”）
                </div>
              )}
            </div>
          ) : null}

          <details className="payment-advanced">
            <summary>高级 / 调试：人工订单、旧支付链接和异常领取</summary>
            <div className="small">自动支付优先使用上方二维码流程。这里的 provider 只能从后端支持列表中选择。</div>
            <div className="small">buyUrl：{paymentInfo?.buyUrl || "未配置"}</div>
            <div className="row">
              <button className="btn-secondary" disabled={busy || !paymentInfo?.buyUrl} onClick={() => void openBuyUrl()}>
                打开购买页
              </button>
            </div>
            <div className="row payment-provider-row">
              <select value={claimProvider} onChange={(e) => setClaimProvider(e.currentTarget.value)} disabled={busy || !providerOptions.length} title="选择订单提供方">
                {providerOptions.length ? providerOptions.map((provider) => (
                  <option key={provider} value={provider}>
                    {providerLabel(provider)}
                  </option>
                )) : <option value="">后端未返回渠道</option>}
              </select>
            </div>
            <div className="row">
              <input
                value={claimOrderId}
                onChange={(e) => setClaimOrderId(e.currentTarget.value)}
                placeholder="orderId（付款成功后的订单号/Session ID）"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={busy}
              />
              <input
                value={claimEmail}
                onChange={(e) => setClaimEmail(e.currentTarget.value)}
                placeholder="email（如后端要求校验，可填写）"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={busy}
              />
              <button className="btn-secondary" disabled={busy || !claimProvider || !claimOrderId.trim()} onClick={() => void claimLicenseKey()}>
                领取并保存
              </button>
            </div>
          </details>
        </section>

        <section className="panel">
          <div className="panel-title">状态</div>
          <div className="small">Entitlement：{entitlementText}</div>
          <div className="small">本地票据：{localTicketText}</div>
          <div className="small">ServerTime：{slots?.serverTime ? slots.serverTime.slice(0, 19).replace("T", " ") : "-"}</div>
          <div className="footer">
            {busy ? <span className="pill">处理中…</span> : null}
            {status ? <span className="pill pill-ok">{status}</span> : null}
            {err ? <span className="pill pill-err">{err}</span> : null}
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">Pro Gate 测试（虚拟功能）</div>
          <div className="small">
            gate：{proGate.allowed ? "allowed" : "blocked"} {proGate.reason ? `（${proGate.reason}）` : ""}
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              className="btn-secondary"
              disabled={busy || !proGate.allowed}
              onClick={() => setProTestResult(`Pro test OK @ ${new Date().toISOString()}`)}
              title={!proGate.allowed ? proGate.reason : ""}
            >
              运行 Pro 测试
            </button>
            <button className="btn-secondary" disabled={busy || !proTestResult} onClick={() => setProTestResult("")}>
              清空
            </button>
          </div>
          <div className="small mono" style={{ marginTop: 8 }}>
            {proTestResult || "(no result)"}
          </div>
          <div className="small" style={{ marginTop: 8 }}>
            说明：这只是用于验证“本地票据 + JWKS 验签”的 gating 机制是否生效；不会影响当前任何正式功能（目前全部免费）。
          </div>
        </section>

        <section className="panel">
          <div className="panel-title">槽位（3）</div>
          {!slots ? <div className="empty">未加载，请先填写后端地址与 license key，然后点“刷新”。</div> : null}
          <div className="trash-list">
            {(Array.isArray((slots as any)?.slots) ? ((slots as any).slots as any[]) : []).map((s: any) => (
              <div key={s.slotNo} className="trash-item">
                <div className="trash-name">
                  <div className="truncate">
                    <strong>slot {s.slotNo}</strong> {s.deviceName ? `- ${s.deviceName}` : "- （未绑定）"}
                  </div>
                  <div className="small">
                    deviceId：<span className="mono">{s.deviceId || "-"}</span> | last_checkin：
                    <span className="mono"> {s.lastCheckinAt ? s.lastCheckinAt.slice(0, 19).replace("T", " ") : "-"}</span>
                  </div>
                  <div className="small">
                    next_change：
                    <span className="mono"> {s.nextChangeAt ? s.nextChangeAt.slice(0, 19).replace("T", " ") : "-"}</span>
                  </div>
                </div>
                <div className="trash-buttons">
                  <button className="btn-secondary" disabled={busy} onClick={() => bind(s.slotNo)}>
                    绑定到本机
                  </button>
                  <button className="lib-delete" disabled={busy || !s.deviceId} onClick={() => unbind(s.slotNo)}>
                    解绑
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
