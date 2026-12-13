"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils/cn";
import type { SafeBrandAccent } from "@/lib/workspace/branding";
import {
  resolveActiveSectionTitle,
  type WorkspaceNavGroup,
  type WorkspaceNavItem,
  type WorkspaceNavKey,
} from "@/lib/workspace/navigation";

interface WorkspaceChromeProps {
  companyName: string;
  segmentLabel: string;
  logoUrl: string | null;
  monogram: string;
  brandAccent: SafeBrandAccent;
  profileName: string;
  profileEmail: string;
  roleLabel: string;
  activeNav: WorkspaceNavKey;
  navGroups: WorkspaceNavGroup[];
  signOutSlot: ReactNode;
  children: ReactNode;
}

function NavIcon({ id, active }: { id: string; active: boolean }) {
  const cls = cn(
    "h-4 w-4 shrink-0 transition-colors",
    active ? "text-[#F59E0B]" : "text-[#6B706B] group-hover:text-[#1A1D1B]"
  );

  switch (id) {
    case "dashboard":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <rect x="3" y="3" width="7" height="9" rx="1.5" />
          <rect x="14" y="3" width="7" height="5" rx="1.5" />
          <rect x="14" y="12" width="7" height="9" rx="1.5" />
          <rect x="3" y="16" width="7" height="5" rx="1.5" />
        </svg>
      );
    case "leads":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case "surveys":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="M12 22s-7-5.5-7-12a7 7 0 0 1 14 0c0 6.5-7 12-7 12Z" />
          <circle cx="12" cy="10" r="2.5" />
        </svg>
      );
    case "calculator":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <rect x="4" y="2" width="16" height="20" rx="2" />
          <line x1="8" y1="6" x2="16" y2="6" />
          <line x1="8" y1="11" x2="8.01" y2="11" />
          <line x1="12" y1="11" x2="12.01" y2="11" />
          <line x1="16" y1="11" x2="16.01" y2="11" />
          <line x1="8" y1="15" x2="8.01" y2="15" />
          <line x1="12" y1="15" x2="12.01" y2="15" />
          <line x1="16" y1="15" x2="16.01" y2="15" />
        </svg>
      );
    case "products":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="m7.5 4.27 9 5.15" />
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
          <path d="m3.3 7 8.7 5 8.7-5" />
          <path d="M12 22V12" />
        </svg>
      );
    case "suppliers":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2" />
          <path d="M15 18H9" />
          <path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14" />
          <circle cx="17" cy="18" r="2" />
          <circle cx="7" cy="18" r="2" />
        </svg>
      );
    case "quotations":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
          <path d="M14 2v6h6" />
          <path d="M8 13h8" />
          <path d="M8 17h5" />
        </svg>
      );
    case "projects":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
          <path d="M9 13l2 2 4-4" />
        </svg>
      );
    case "inventory":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={cls} aria-hidden="true">
          <path d="M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z" />
          <path d="M6 18h12" />
          <path d="M6 14h12" />
          <rect x="6" y="10" width="12" height="12" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={cls} aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
        </svg>
      );
  }
}

function CompanyBrandBadge({
  companyName,
  logoUrl,
  monogram,
  brandAccent,
}: {
  companyName: string;
  logoUrl: string | null;
  monogram: string;
  brandAccent: SafeBrandAccent;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  if (logoUrl && !imgFailed) {
    return (
      <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[#E4E0D6] bg-white p-1">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={logoUrl}
          alt={`${companyName} logo`}
          referrerPolicy="no-referrer"
          className="h-full w-full object-contain"
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-black/10 text-xs font-semibold tracking-wide shadow-2xs"
      style={{
        backgroundColor: brandAccent.accentHex,
        color: brandAccent.contrastTextHex,
      }}
    >
      {monogram}
    </span>
  );
}

function isNavItemActive(
  item: WorkspaceNavItem,
  activeNav: WorkspaceNavKey,
  pathname: string | null
): boolean {
  if (item.key !== activeNav) {
    return false;
  }
  if (item.key !== "settings" || !pathname) {
    return true;
  }
  if (item.href === "/settings/calculator") {
    return pathname.startsWith("/settings/calculator");
  }
  if (item.href === "/settings/quotations") {
    return pathname.startsWith("/settings/quotations");
  }
  return true;
}

export function WorkspaceChrome({
  companyName,
  segmentLabel,
  logoUrl,
  monogram,
  brandAccent,
  profileName,
  profileEmail,
  roleLabel,
  activeNav,
  navGroups,
  signOutSlot,
  children,
}: WorkspaceChromeProps) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  const sectionTitle = resolveActiveSectionTitle(activeNav, pathname);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMobileOpen(false);
        setAccountMenuOpen(false);
      }
    }
    function handleClickOutside(e: MouseEvent) {
      if (
        accountMenuRef.current &&
        !accountMenuRef.current.contains(e.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  const renderSidebarBody = (onNavigate?: () => void) => (
    <div className="flex h-full flex-col bg-[#F5F2EB]">
      <div
        className="h-1 w-full shrink-0"
        style={{ backgroundColor: brandAccent.accentHex }}
        aria-hidden="true"
      />

      <div className="border-b border-[#E4E0D6] px-4 py-4">
        <Link
          href="/workspace"
          onClick={onNavigate}
          className="flex items-center gap-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]"
        >
          <CompanyBrandBadge
            companyName={companyName}
            logoUrl={logoUrl}
            monogram={monogram}
            brandAccent={brandAccent}
          />
          <div className="min-w-0 flex-1">
            <p
              className="truncate text-sm font-semibold tracking-tight text-[#1A1D1B]"
              title={companyName}
            >
              {companyName}
            </p>
            <span className="mt-1 inline-flex items-center rounded border border-[#DDD7CA] bg-white px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-[#6B706B]">
              {segmentLabel}
            </span>
          </div>
        </Link>
      </div>

      <nav
        aria-label="Workspace navigation"
        className="flex-1 space-y-5 overflow-y-auto px-3 py-4"
      >
        {navGroups.map((group) => (
          <div key={group.id}>
            <p className="px-2.5 text-[10px] font-semibold uppercase tracking-widest text-[#6B706B]">
              {group.label}
            </p>
            <ul className="mt-1.5 space-y-0.5">
              {group.items.map((item) => {
                const active = isNavItemActive(item, activeNav, pathname);
                return (
                  <li key={item.id}>
                    <Link
                      href={item.href}
                      onClick={onNavigate}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]",
                        active
                          ? "bg-[#164E33] text-white shadow-2xs"
                          : "text-[#353A36] hover:bg-[#EAE5DA] hover:text-[#1A1D1B]"
                      )}
                    >
                      <NavIcon id={item.id} active={active} />
                      <span className="truncate">{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="border-t border-[#E4E0D6] px-4 py-3">
        <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#6B706B]">
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 rounded-full bg-[#D97706]"
          />
          Powered by Swaffy Solar OS
        </p>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#FAF9F5] text-[#1A1D1B]">
      {/* Desktop persistent left sidebar */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-30 lg:flex lg:w-64 lg:flex-col lg:border-r lg:border-[#E4E0D6]">
        {renderSidebarBody()}
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileOpen ? (
        <div
          id="mobile-workspace-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Workspace navigation menu"
          className="fixed inset-0 z-50 flex lg:hidden"
        >
          <div
            className="fixed inset-0 bg-[#1A1D1B]/40 backdrop-blur-[1px]"
            aria-hidden="true"
            onClick={() => setMobileOpen(false)}
          />
          <div className="relative z-10 flex w-72 max-w-[85vw] flex-col border-r border-[#E4E0D6] bg-[#F5F2EB] shadow-xl">
            <div className="flex items-center justify-between border-b border-[#E4E0D6] px-4 py-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
                Menu
              </span>
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                aria-label="Close navigation menu"
                className="rounded-md p-1.5 text-[#6B706B] hover:bg-[#EAE5DA] hover:text-[#1A1D1B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {renderSidebarBody(() => setMobileOpen(false))}
            </div>
          </div>
        </div>
      ) : null}

      {/* Main workspace column */}
      <div className="flex min-h-screen flex-col lg:pl-64">
        <header className="sticky top-0 z-20 border-b border-[#E4E0D6] bg-white/95 backdrop-blur-xs">
          <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6 lg:px-8">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileOpen(true)}
                aria-expanded={mobileOpen}
                aria-controls="mobile-workspace-drawer"
                aria-label="Open navigation menu"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] text-[#1A1D1B] hover:bg-[#F5F2EB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33] lg:hidden"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className="h-4.5 w-4.5" aria-hidden="true">
                  <line x1="4" y1="6" x2="20" y2="6" />
                  <line x1="4" y1="12" x2="20" y2="12" />
                  <line x1="4" y1="18" x2="20" y2="18" />
                </svg>
              </button>

              <nav
                aria-label="Workspace breadcrumb"
                className="flex min-w-0 items-center gap-2 text-xs sm:text-sm"
              >
                <span className="hidden truncate font-medium text-[#6B706B] sm:inline">
                  {companyName}
                </span>
                <span className="hidden text-[#C8C2B4] sm:inline" aria-hidden="true">
                  /
                </span>
                <span className="truncate font-semibold text-[#1A1D1B]">
                  {sectionTitle}
                </span>
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-2.5" ref={accountMenuRef}>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setAccountMenuOpen((prev) => !prev)}
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="menu"
                  className="inline-flex items-center gap-2.5 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] px-2.5 py-1.5 text-left transition-colors hover:bg-[#F5F2EB] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]"
                >
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#164E33] text-[10px] font-semibold text-white">
                    {profileName.trim().slice(0, 1).toUpperCase() || "U"}
                  </span>
                  <span className="hidden sm:block">
                    <span className="block max-w-[140px] truncate text-xs font-semibold text-[#1A1D1B]">
                      {profileName}
                    </span>
                    <span className="block text-[10px] leading-tight text-[#6B706B]">
                      {roleLabel}
                    </span>
                  </span>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5 text-[#6B706B]" aria-hidden="true">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>

                {accountMenuOpen ? (
                  <div
                    role="menu"
                    aria-label="Account options"
                    className="absolute right-0 mt-1.5 w-60 rounded-xl border border-[#E4E0D6] bg-white p-2 shadow-lg"
                  >
                    <div className="border-b border-[#E4E0D6] px-2.5 py-2">
                      <p className="truncate text-xs font-semibold text-[#1A1D1B]">
                        {profileName}
                      </p>
                      <p className="truncate text-[11px] text-[#6B706B]">
                        {profileEmail}
                      </p>
                      <p className="mt-1 text-[10px] font-medium uppercase tracking-wider text-[#164E33]">
                        {roleLabel} · {companyName}
                      </p>
                    </div>
                    <div className="pt-2">{signOutSlot}</div>
                  </div>
                ) : null}
              </div>

              <div className="hidden md:block">{signOutSlot}</div>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 overflow-x-hidden px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
