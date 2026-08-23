// 本组件提供桌面端主导航，并记住用户主动选择的展开/折叠状态。
import type { ReactNode } from "react";
import { useState } from "react";
import { IconChevronLeft, IconChevronRight } from "./icons";

export type NavItem = {
  id: string;
  label: string;
  icon: ReactNode;
  onClick: () => void | Promise<void>;
  badge?: string;
  active?: boolean;
};

const NAV_COLLAPSED_KEY = "zys_nav_collapsed_v1";

function readNavCollapsedPreference(): boolean {
  try {
    const raw = localStorage.getItem(NAV_COLLAPSED_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // ignore
  }
  return false;
}

export function NavRail(props: { items: NavItem[] }) {
  const [collapsed, setCollapsed] = useState(readNavCollapsedPreference);

  function toggle() {
    setCollapsed((v) => {
      const next = !v;
      try {
        localStorage.setItem(NAV_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  const navClass = collapsed ? "navrail navrail-collapsed" : "navrail";

  return (
    <nav className={navClass} aria-label="导航">
      <div className="navrail-top">
        {props.items.map((it) => (
          <button
            key={it.id}
            className={`nav-item ${it.active ? "nav-item-active" : ""}`}
            onClick={() => it.onClick()}
            type="button"
            aria-label={it.label}
            aria-current={it.active ? "page" : undefined}
            title={collapsed ? it.label : undefined}
          >
            {!collapsed ? <span className="nav-label">{it.label}</span> : null}
            <span className="nav-icon">{it.icon}</span>
            {it.badge ? <span className="nav-badge">{it.badge}</span> : null}
            {collapsed ? <span className="nav-tooltip">{it.label}</span> : null}
          </button>
        ))}
      </div>

      <div className="navrail-bottom">
        <button
          className="nav-toggle"
          onClick={toggle}
          type="button"
          title={collapsed ? "展开导航" : "折叠导航"}
          aria-label={collapsed ? "展开导航" : "折叠导航"}
        >
          <span className="nav-icon">{collapsed ? <IconChevronRight /> : <IconChevronLeft />}</span>
          {!collapsed ? <span className="nav-label">折叠</span> : null}
          {collapsed ? <span className="nav-tooltip">展开/折叠</span> : null}
        </button>
      </div>
    </nav>
  );
}
