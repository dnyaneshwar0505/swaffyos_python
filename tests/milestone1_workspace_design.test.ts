import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/workspace",
}));

import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import {
  LeadStatusBadge,
  QuotationStatusBadge,
  SurveyStatusBadge,
} from "@/components/ui/StatusBadge";
import {
  buildWorkspaceSetupChecklist,
  computeExecutiveLeadMetrics,
  computeExecutiveQuotationMetrics,
} from "@/lib/dashboard/metrics";
import type { CompanyRole } from "@/lib/permissions/roles";
import {
  DEFAULT_TENANT_ACCENT_HEX,
  deriveCompanyMonogram,
  formatWorkspaceSegmentBadge,
  resolveSafeBrandAccent,
  sanitizeBrandHttpsLogoUrl,
} from "@/lib/workspace/branding";
import { resolveWorkspaceNavGroups } from "@/lib/workspace/navigation";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";

function makeWorkspace(overrides: {
  role?: CompanyRole;
  name?: string;
  businessType?: "residential" | "commercial" | "both";
  logoUrl?: string | null;
  primaryColor?: string | null;
} = {}): ActiveWorkspaceSummary {
  return {
    company: {
      id: "11111111-1111-4111-8111-111111111111",
      name: overrides.name ?? "SuryaGrid Energy Pvt Ltd",
      slug: "suryagrid-energy",
      businessType: overrides.businessType ?? "commercial",
      logoUrl: overrides.logoUrl ?? null,
      primaryColor: overrides.primaryColor ?? null,
      createdAt: "2026-12-01T00:00:00Z",
    },
    membership: {
      role: overrides.role ?? "owner",
      joinedAt: "2026-12-01T00:00:00Z",
    },
    settings: {
      currencyCode: "INR",
      timezone: "Asia/Kolkata",
      contact: {
        defaultSegment: "commercial",
        contactEmail: "team@suryagrid.in",
        contactPhone: "9876543210",
        city: "Pune",
        state: "Maharashtra",
      },
    },
    profile: {
      id: "22222222-2222-4222-8222-222222222222",
      fullName: "Asha Kulkarni",
      email: "asha@suryagrid.in",
      phone: "9876543210",
      emailConfirmedAt: "2026-12-01T00:00:00Z",
    },
  };
}

describe("Milestone 1: Tenant Branding, Navigation Permissions & Dashboard Metrics", () => {
  describe("1. Tenant branding safety & fallbacks", () => {
    it("accepts safe HTTPS logo URLs and rejects unsafe/non-HTTPS values", () => {
      expect(sanitizeBrandHttpsLogoUrl("https://cdn.example.com/logo.png")).toBe(
        "https://cdn.example.com/logo.png"
      );
      expect(sanitizeBrandHttpsLogoUrl("javascript:alert(1)")).toBeNull();
      expect(sanitizeBrandHttpsLogoUrl("http://insecure.example.com/a.png")).toBeNull();
      expect(sanitizeBrandHttpsLogoUrl("11111111-1111-4111-8111-111111111111/logo.png")).toBeNull();
      expect(sanitizeBrandHttpsLogoUrl("  ")).toBeNull();
    });

    it("enforces readable brand accent contrast and falls back for invalid/pale hex colors", () => {
      const darkAccent = resolveSafeBrandAccent("#0F3F22");
      expect(darkAccent).toEqual({
        accentHex: "#0F3F22",
        contrastTextHex: "#FFFFFF",
        isFallback: false,
      });

      const amberAccent = resolveSafeBrandAccent("#F59E0B");
      expect(amberAccent).toEqual({
        accentHex: "#F59E0B",
        contrastTextHex: "#1A1D1B",
        isFallback: false,
      });

      const tooPale = resolveSafeBrandAccent("#FFFFFF");
      expect(tooPale.accentHex).toBe(DEFAULT_TENANT_ACCENT_HEX);
      expect(tooPale.isFallback).toBe(true);

      const invalid = resolveSafeBrandAccent("not-a-color");
      expect(invalid.accentHex).toBe(DEFAULT_TENANT_ACCENT_HEX);
      expect(invalid.isFallback).toBe(true);
    });

    it("derives crisp 2-letter monograms and segment labels", () => {
      expect(deriveCompanyMonogram("VayuGrid Solar EPC")).toBe("VS");
      expect(deriveCompanyMonogram("Helios")).toBe("HE");
      expect(deriveCompanyMonogram("   ")).toBe("SO");

      expect(formatWorkspaceSegmentBadge("residential")).toBe("Residential");
      expect(formatWorkspaceSegmentBadge("commercial")).toBe("Commercial / C&I");
      expect(formatWorkspaceSegmentBadge("both")).toBe("Hybrid");
    });
  });

  describe("2. Role-scoped sidebar navigation (no broad access:all leakage or nonexistent routes)", () => {
    it("gates every group and link strictly by ROLE_PERMISSIONS", () => {
      const ownerLinks = resolveWorkspaceNavGroups("owner").flatMap((g) =>
        g.items.map((i) => i.href)
      );
      expect(ownerLinks).toEqual([
        "/workspace",
        "/leads",
        "/surveys",
        "/calculator",
        "/products",
        "/suppliers",
        "/quotations",
        "/projects",
        "/inventory",
        "/settings/calculator",
        "/settings/quotations",
      ]);

      // Finance cannot view Leads, Site Surveys, Solar Calculator, or Calculator Settings
      const financeLinks = resolveWorkspaceNavGroups("finance").flatMap((g) =>
        g.items.map((i) => i.href)
      );
      expect(financeLinks).toEqual([
        "/workspace",
        "/products",
        "/suppliers",
        "/quotations",
        "/projects",
        "/inventory",
        "/settings/quotations",
      ]);
      expect(financeLinks).not.toContain("/leads");
      expect(financeLinks).not.toContain("/surveys");
      expect(financeLinks).not.toContain("/calculator");

      // Project managers have availability-only rights and must NOT see the general Inventory route
      const pmLinks = resolveWorkspaceNavGroups("project_manager").flatMap(
        (g) => g.items.map((i) => i.href)
      );
      expect(pmLinks).toContain("/projects");
      expect(pmLinks).not.toContain("/inventory");

      // After-sales service sees Overview (Dashboard) and Management (Projects), omitting empty groups
      const serviceGroups = resolveWorkspaceNavGroups("service");
      expect(serviceGroups).toHaveLength(2);
      expect(serviceGroups.map((g) => g.label)).toEqual([
        "Overview",
        "Management",
      ]);
      expect(
        serviceGroups.flatMap((g) => g.items.map((i) => i.href))
      ).toEqual(["/workspace", "/projects"]);

      // No unimplemented placeholder routes exist in navigation
      for (const forbidden of [
        "/admin",
        "/finance",
        "/reports",
        "/settings/team",
        "/settings/billing",
      ]) {
        expect(ownerLinks).not.toContain(forbidden);
      }
    });
  });

  describe("3. WorkspaceShell tenant identity rendering", () => {
    it("displays company logo, name, segment label, and Swaffy attribution without hijacking tenant brand", () => {
      const htmlWithLogo = renderToStaticMarkup(
        createElement(
          WorkspaceShell,
          {
            workspace: makeWorkspace({
              name: "VayuGrid C&I Solar",
              businessType: "commercial",
              logoUrl: "https://cdn.example.com/vayugrid.png",
              primaryColor: "#D97706",
            }),
            activeNav: "workspace",
          } as ComponentProps<typeof WorkspaceShell>,
          createElement("div", null, "Content")
        )
      );

      expect(htmlWithLogo).toContain("VayuGrid C&amp;I Solar");
      expect(htmlWithLogo).toContain("Commercial / C&amp;I");
      expect(htmlWithLogo).toContain("https://cdn.example.com/vayugrid.png");
      expect(htmlWithLogo).toContain('referrerPolicy="no-referrer"');
      expect(htmlWithLogo).toContain("Powered by Swaffy Solar OS");

      // Unsafe or missing logo safely falls back to monogram (no <img>)
      const htmlFallback = renderToStaticMarkup(
        createElement(
          WorkspaceShell,
          {
            workspace: makeWorkspace({
              name: "Helios Green Power",
              businessType: "residential",
              logoUrl: "javascript:alert(1)",
              primaryColor: "#FFFFFF",
            }),
            activeNav: "leads",
          } as ComponentProps<typeof WorkspaceShell>,
          createElement("div", null, "Content")
        )
      );

      expect(htmlFallback).not.toContain("<img");
      expect(htmlFallback).toContain("HG");
      expect(htmlFallback).toContain("Residential");
      expect(htmlFallback).toContain(DEFAULT_TENANT_ACCENT_HEX);
    });
  });

  describe("4. Executive dashboard metrics & confidential checklist boundaries", () => {
    it("computes real active leads and quotation INR pipeline without fabricating zeroes", () => {
      const leadMetrics = computeExecutiveLeadMetrics(
        [
          { status: "new", follow_up_at: null },
          { status: "qualified", follow_up_at: "2026-12-09T10:00:00Z" },
          { status: "won", follow_up_at: null },
          { status: "lost", follow_up_at: null },
        ],
        [
          { status: "scheduled" },
          { status: "in_progress" },
          { status: "completed" },
        ],
        new Date("2026-12-10T12:00:00Z")
      );

      expect(leadMetrics.activeLeads).toBe(2);
      expect(leadMetrics.totalLeads).toBe(4);
      expect(leadMetrics.newLeads).toBe(1);
      expect(leadMetrics.wonLeads).toBe(1);
      expect(leadMetrics.surveysScheduled).toBe(2);
      expect(leadMetrics.followUpsDue).toBe(1);

      const quoteMetrics = computeExecutiveQuotationMetrics([
        { status: "draft", grand_total_inr: 150000.25, is_latest_revision: true },
        { status: "sent", grand_total_inr: 425000.5, is_latest_revision: true },
        { status: "sent", grand_total_inr: 999999, is_latest_revision: false },
        { status: "accepted", grand_total_inr: 510000, is_latest_revision: true },
        { status: "converted", grand_total_inr: 880000, is_latest_revision: true },
        { status: "rejected", grand_total_inr: 200000, is_latest_revision: true },
      ]);

      expect(quoteMetrics.openCount).toBe(2);
      expect(quoteMetrics.sentCount).toBe(1);
      expect(quoteMetrics.openValueInr).toBe(575000.75);
      expect(quoteMetrics.sentValueInr).toBe(425000.5);
      expect(quoteMetrics.acceptedCount).toBe(1);
      expect(quoteMetrics.acceptedValueInr).toBe(510000);
    });

    it("withholds confidential bank/PAN readiness items unless canViewBankDetails is true", () => {
      const readiness = {
        missingProfileFields: ["GSTIN"],
        missingBankFields: ["Company PAN", "Bank account details"],
        missingDefaultFields: [],
        isProfileConfigured: false,
        isBankConfigured: false,
        isDefaultsConfigured: true,
      };

      const nonFinanceItems = buildWorkspaceSetupChecklist({
        logoUrl: null,
        readiness,
        canViewBankDetails: false,
        settingsMigrationPending: false,
      });
      expect(nonFinanceItems.map((i) => i.id)).not.toContain("payment-details");

      const adminItems = buildWorkspaceSetupChecklist({
        logoUrl: "https://cdn.example.com/logo.png",
        readiness,
        canViewBankDetails: true,
        settingsMigrationPending: false,
      });
      expect(adminItems.map((i) => i.id)).toContain("payment-details");
      expect(adminItems.find((i) => i.id === "logo")?.completed).toBe(true);
    });
  });

  describe("5. Shared UI primitives", () => {
    it("exposes all 5 button variants and restrained semantic badges/alerts", () => {
      for (const variant of [
        "primary",
        "secondary",
        "outline",
        "ghost",
        "destructive",
      ] as const) {
        expect(buttonClasses({ variant }).length).toBeGreaterThan(10);
      }

      const badgesHtml = renderToStaticMarkup(
        createElement(
          "div",
          null,
          createElement(LeadStatusBadge, { status: "won" }),
          createElement(SurveyStatusBadge, { status: "scheduled" }),
          createElement(QuotationStatusBadge, { status: "rejected" }),
          createElement(
            Alert,
            {
              tone: "success",
              title: "Ready",
            } as ComponentProps<typeof Alert>,
            "Saved"
          )
        )
      );
      expect(badgesHtml).toContain("Won");
      expect(badgesHtml).toContain("Scheduled");
      expect(badgesHtml).toContain("Rejected");
      expect(badgesHtml).toContain("Saved");
    });
  });
});
