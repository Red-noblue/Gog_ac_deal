// ErrorBoundary: prevent full white-screen on unexpected runtime errors and provide a recovery path.

import React from "react";

type Props = { children: React.ReactNode };
type State = { error: string | null };

function asMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e && typeof (e as any).message === "string") return (e as any).message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: asMsg(error) };
  }

  componentDidCatch(error: unknown, info: unknown) {
    // eslint-disable-next-line no-console
    console.error("ErrorBoundary caught:", error, info);
  }

  private clearLicenseLocalStorage() {
    try {
      localStorage.removeItem("zys_license_prefs_v1");
      localStorage.removeItem("zys_license_key_v1");
      localStorage.removeItem("zys_license_ticket_v1");
      localStorage.removeItem("zys_license_ticket_jwks_cache_v1");
    } catch {
      // ignore
    }
  }

  render() {
    if (!this.state.error) return this.props.children;

    return (
      <div className="app">
        <div className="empty" style={{ textAlign: "left", maxWidth: 720 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>页面渲染失败（已拦截，避免白屏）</div>
          <div className="small mono" style={{ whiteSpace: "pre-wrap" }}>
            {this.state.error}
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn-secondary" onClick={() => window.location.reload()}>
              刷新
            </button>
            <button
              className="btn-secondary"
              onClick={() => {
                this.clearLicenseLocalStorage();
                window.location.reload();
              }}
              title="仅清空本机授权相关 localStorage（baseUrl/licenseKey/ticket 缓存）"
            >
              清空授权配置并刷新
            </button>
          </div>
          <div className="small" style={{ marginTop: 10 }}>
            提示：如果你刚刚在修改 baseUrl/网络代理时出现异常，通常清空授权配置即可恢复。
          </div>
        </div>
      </div>
    );
  }
}

