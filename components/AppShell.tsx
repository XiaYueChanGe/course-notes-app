"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

type IconName = "library" | "queue" | "notes" | "settings";

const navigation: { href: string; label: string; icon: IconName }[] = [
  { href: "/", label: "课程库", icon: "library" },
  { href: "/queue", label: "转写队列", icon: "queue" },
  { href: "/notes", label: "我的笔记", icon: "notes" },
  { href: "/settings", label: "设置", icon: "settings" },
];

const iconPaths: Record<IconName, ReactNode> = {
  library: (
    <>
      <path d="M12 6.5C10.5 5.3 8.5 4.8 5 5v13c3.5-.2 5.5.3 7 1.5 1.5-1.2 3.5-1.7 7-1.5V5c-3.5-.2-5.5.3-7 1.5z" />
      <path d="M12 6.5v13" />
    </>
  ),
  queue: (
    <>
      <path d="M3 12h2l2-5 3 10 3-8 2 5h2" />
      <circle cx="19" cy="12" r="2" />
    </>
  ),
  notes: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4M9 12h6M9 16h6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v2M12 20v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M2 12h2M20 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4" />
    </>
  ),
};

function NavIcon({ name }: { name: IconName }) {
  return (
    <span className="nav-icon" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {iconPaths[name]}
      </svg>
    </span>
  );
}

export default function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const currentPage = pathname.endsWith("/transcript")
    ? "转写校对"
    : pathname.includes("/notes/")
      ? "笔记整理"
      : navigation.find((item) => item.href === pathname)?.label ?? "课程库";

  if (pathname.startsWith("/print/")) return children;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="logo" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--gold-500)"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5 4.5h9l5 5V20H5z" />
              <path d="M14 4.5V10h5" />
              <path d="M8.5 14h7M8.5 17.5h5" />
              <circle cx="17.5" cy="17" r="2.3" fill="var(--gold-500)" stroke="none" />
            </svg>
          </div>
          <div className="brand-copy">
            <b>拾页</b>
            <small>SHIYE</small>
          </div>
          <span className="tag tag-gold">测试版</span>
        </div>
        <nav className="nav" aria-label="主导航">
          {navigation.map((item) => {
            const isActive =
              pathname === item.href ||
              (item.href === "/" && pathname.startsWith("/courses/")) ||
              (item.href === "/notes" && pathname.includes("/notes/"));
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`nav-item${isActive ? " active" : ""}`}
                aria-current={isActive ? "page" : undefined}
              >
                <NavIcon name={item.icon} />
                <span className="nav-label">{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="side-foot">本地数据 · 未登录</div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="crumb">
            拾页（测试版） / <b>{currentPage}</b>
          </div>
          <div className="top-actions" />
        </header>
        <main className={`content${pathname.endsWith("/transcript") ? " transcript-content" : ""}`}>{children}</main>
      </div>
    </div>
  );
}
