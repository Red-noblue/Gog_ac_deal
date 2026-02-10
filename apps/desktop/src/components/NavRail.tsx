import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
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

export function NavRail(props: { items: NavItem[] }) {
  const [collapsed, setCollapsed] = useState(true);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(NAV_COLLAPSED_KEY);
      if (raw === "0") setCollapsed(false);
      if (raw === "1") setCollapsed(true);
    } catch {
      // ignore
    }
  }, []);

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

  const navClass = useMemo(() => (collapsed ? "navrail navrail-collapsed" : "navrail"), [collapsed]);

  return (
    <nav className={navClass} aria-label="导航">
      <div className="navrail-top">
        {props.items.map((it) => (
          <button
            key={it.id}
            className={`nav-item ${it.active ? "nav-item-active" : ""}`}
            onClick={() => it.onClick()}
            type="button"
          >
            {/* Expanded: label at left of icon; Collapsed: icon only */}
            {!collapsed ? <span className="nav-label">{it.label}</span> : null}
            <span className="nav-icon">{it.icon}</span>
            {it.badge ? <span className="nav-badge">{it.badge}</span> : null}
            {collapsed ? <span className="nav-tooltip">{it.label}</span> : null}
          </button>
        ))}
      </div>

      <div className="navrail-bottom">
        <button className="nav-toggle" onClick={toggle} type="button" title={collapsed ? "展开" : "折叠"}>
          <span className="nav-icon">{collapsed ? <IconChevronRight /> : <IconChevronLeft />}</span>
          {!collapsed ? <span className="nav-label">折叠</span> : null}
          {collapsed ? <span className="nav-tooltip">展开/折叠</span> : null}
        </button>
      </div>
    </nav>
  );
}
