import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => "/quotations",
}));

import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { LeadQuotationsSection } from "@/components/leads/LeadQuotationsSection";
import { QuotationSummaryCard } from "@/components/quotations/QuotationSummaryCard";
import { QuotationStatusBadge } from "@/components/ui/StatusBadge";
import { isProtectedRoute } from "@/lib/auth/redirect";
import {
  applySegmentChangeToDraftHeader,
  buildDraftHeaderUpdatePayload,
  canViewInternalReviewNotes,
  computeQuotationBuilderPreview,
  computeSafeLinePreview,
  createDraftHeaderEditState,
  filterQuotationActivities,
  formatQuotationCurrency,
  getAvailableQuotationTransitions,
  parsePaymentMilestonesSnapshot,
  parsePreviewNumberInput,
  resolveBuilderPrefillLinks,
  resolveLeadQuotationPrefillHref,
  resolveStableSubmissionToken,
  sanitizeQuotationForRole,
} from "@/lib/quotations/presentation";
import {
  createDraftQuotationSchema,
  rejectQuotationSchema,
  updateDraftQuotationHeaderSchema,
} from "@/schemas/quotations";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";
import type { CompanyRole } from "@/lib/permissions/roles";
import type { Tables } from "@/types/database";

function buildWorkspace(role: CompanyRole): ActiveWorkspaceSummary {
  return {
    company: {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Swaffy Solar Pvt Ltd",
      slug: "swaffy-solar",
      businessType: "both",
      primaryColor: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
    membership: {
      role,
      joinedAt: "2026-01-01T00:00:00Z",
    },
    settings: {
      currencyCode: "INR",
      timezone: "Asia/Kolkata",
      contact: {
        defaultSegment: null,
        contactEmail: null,
        contactPhone: null,
        city: "Pune",
        state: "Maharashtra",
      },
    },
    profile: {
      id: "33333333-3333-4333-8333-333333333333",
      email: "user@swaffysolar.test",
      fullName: "Test User",
      phone: "9876543210",
      emailConfirmedAt: "2026-01-01T00:00:00Z",
    },
  };
}

describe("Stage 4.2.5 route protection and navigation visibility", () => {
  it("protects /quotations routes cleanly", () => {
    expect(isProtectedRoute("/quotations")).toBe(true);
    expect(isProtectedRoute("/quotations/new")).toBe(true);
    expect(isProtectedRoute("/quotations/abc-123")).toBe(true);
  });

  it("shows Quotations nav item for permitted roles and hides it for surveyor/service", () => {
    const execHtml = renderToStaticMarkup(
      createElement(
        WorkspaceShell,
        {
          workspace: buildWorkspace("sales_executive"),
          activeNav: "quotations",
        } as ComponentProps<typeof WorkspaceShell>,
        createElement("div", null, "Child")
      )
    );
    expect(execHtml).toContain('href="/quotations"');

    const surveyorHtml = renderToStaticMarkup(
      createElement(
        WorkspaceShell,
        {
          workspace: buildWorkspace("surveyor"),
          activeNav: "workspace",
        } as ComponentProps<typeof WorkspaceShell>,
        createElement("div", null, "Child")
      )
    );
    expect(surveyorHtml).not.toContain('href="/quotations"');

    const serviceHtml = renderToStaticMarkup(
      createElement(
        WorkspaceShell,
        {
          workspace: buildWorkspace("service"),
          activeNav: "workspace",
        } as ComponentProps<typeof WorkspaceShell>,
        createElement("div", null, "Child")
      )
    );
    expect(serviceHtml).not.toContain('href="/quotations"');
  });
});

describe("Stage 4.2.5 privacy & role-based visibility", () => {
  it("strips internal_review_notes for unauthorized roles while keeping it for drafters/approvers", () => {
    const row = {
      id: "q1",
      internal_review_notes: "Confidential sales review margin memo",
    };

    expect(canViewInternalReviewNotes("sales_executive")).toBe(true);
    expect(canViewInternalReviewNotes("sales_manager")).toBe(true);
    expect(canViewInternalReviewNotes("owner")).toBe(true);
    expect(canViewInternalReviewNotes("project_manager")).toBe(false);
    expect(canViewInternalReviewNotes("operations")).toBe(false);
    expect(canViewInternalReviewNotes("finance")).toBe(false);

    expect(sanitizeQuotationForRole(row, "sales_manager").internal_review_notes).toBe(
      "Confidential sales review margin memo"
    );
    expect(sanitizeQuotationForRole(row, "project_manager").internal_review_notes).toBeNull();
    expect(sanitizeQuotationForRole(row, "finance").internal_review_notes).toBeNull();
  });

  it("never renders confidential margin or banking instructions to sales roles or draft statuses", () => {
    const salesHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        subtotalInr: 250000,
        discountInr: 0,
        taxableAmountInr: 250000,
        cgstInr: 17250,
        sgstInr: 17250,
        igstInr: 0,
        totalTaxInr: 34500,
        grandTotalInr: 284500,
        advanceAmountInr: 85350,
        balanceAmountInr: 199150,
        indicativeSubsidyInr: 78000,
        subsidyEligibilityConfirmed: true,
        milestones: [{ label: "Booking Advance", percentage: 30, amountInr: 85350 }],
        canViewCost: false,
        confidentialMarginSummary: {
          totalPurchaseCostInr: 190000,
          totalTaxableSellingInr: 250000,
          grossProfitInr: 60000,
          grossMarginPct: 24,
          markupPct: 31.58,
          uncostedProductItemCount: 0,
          customLineItemCount: 0,
        },
        canViewPaymentInstructions: false,
        paymentInstructions: {
          quotation_id: "q1",
          company_id: "c1",
          bank_account_holder_name: "Swaffy Secret Bank Holder",
          bank_name: "HDFC Bank",
          bank_account_number: "999988887777",
          bank_ifsc_code: "HDFC0000123",
          bank_branch: "Pune Main",
          payment_instructions_note: null,
          created_by: "u1",
          updated_by: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        quotationStatus: "approved",
      })
    );

    expect(salesHtml).toContain("Indicative PM Surya Ghar Subsidy");
    expect(salesHtml).toContain("Net Outlay After Indicative Subsidy");
    expect(salesHtml).not.toContain("1,90,000");
    expect(salesHtml).not.toContain("999988887777");
    expect(salesHtml).not.toContain("HDFC0000123");

    const ownerApprovedHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "commercial",
        taxMode: "inter_state_igst",
        subtotalInr: 500000,
        discountInr: 0,
        taxableAmountInr: 500000,
        cgstInr: 0,
        sgstInr: 0,
        igstInr: 90000,
        totalTaxInr: 90000,
        grandTotalInr: 590000,
        advanceAmountInr: 177000,
        balanceAmountInr: 413000,
        indicativeSubsidyInr: 78000,
        milestones: [],
        canViewCost: true,
        confidentialMarginSummary: {
          totalPurchaseCostInr: 400000,
          totalTaxableSellingInr: 500000,
          grossProfitInr: 100000,
          grossMarginPct: 20,
          markupPct: 25,
          uncostedProductItemCount: 0,
          customLineItemCount: 0,
        },
        canViewPaymentInstructions: true,
        paymentInstructions: {
          quotation_id: "q1",
          company_id: "c1",
          bank_account_holder_name: "Swaffy Commercial Account",
          bank_name: "HDFC Bank",
          bank_account_number: "123456789012",
          bank_ifsc_code: "HDFC0000123",
          bank_branch: "Pune Main",
          payment_instructions_note: null,
          created_by: "u1",
          updated_by: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        quotationStatus: "approved",
      })
    );

    expect(ownerApprovedHtml).toContain("Confidential Margin Analysis");
    expect(ownerApprovedHtml).toContain("123456789012");
    expect(ownerApprovedHtml).toContain("Commercial / Industrial segment: PM Surya Ghar residential subsidy is ₹0");
    expect(ownerApprovedHtml).not.toContain("Net Outlay After Indicative Subsidy");

    const draftWithPaymentHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        subtotalInr: 100000,
        discountInr: 0,
        taxableAmountInr: 100000,
        cgstInr: 6900,
        sgstInr: 6900,
        igstInr: 0,
        totalTaxInr: 13800,
        grandTotalInr: 113800,
        advanceAmountInr: 0,
        balanceAmountInr: 113800,
        indicativeSubsidyInr: 0,
        milestones: [],
        canViewPaymentInstructions: true,
        paymentInstructions: null,
        quotationStatus: "draft",
      })
    );
    expect(draftWithPaymentHtml).not.toContain("Payment Instructions Snapshot");
  });
});

describe("Stage 4.2.5 lifecycle action transitions and preview math", () => {
  it("computes accurate action visibility per role and quotation status", () => {
    const execDraft = getAvailableQuotationTransitions({
      status: "draft",
      isLatestRevision: true,
      actorRole: "sales_executive",
      createdBy: "u-exec",
      actorUserId: "u-exec",
      hasRevisionHistory: false,
    });
    expect(execDraft.canEditDraft).toBe(true);
    expect(execDraft.canSubmitForReview).toBe(true);
    expect(execDraft.canApprove).toBe(false);
    expect(execDraft.canDeleteDraft).toBe(true);

    const mgrInReview = getAvailableQuotationTransitions({
      status: "in_review",
      isLatestRevision: true,
      actorRole: "sales_manager",
      createdBy: "u-exec",
      actorUserId: "u-mgr",
      hasRevisionHistory: false,
    });
    expect(mgrInReview.canEditDraft).toBe(false);
    expect(mgrInReview.canApprove).toBe(true);
    expect(mgrInReview.canReturnToDraft).toBe(true);
    expect(mgrInReview.canDeleteDraft).toBe(false);

    const pmReadOnly = getAvailableQuotationTransitions({
      status: "approved",
      isLatestRevision: true,
      actorRole: "project_manager",
      createdBy: "u-exec",
      actorUserId: "u-pm",
      hasRevisionHistory: false,
    });
    expect(pmReadOnly.canEditDraft).toBe(false);
    expect(pmReadOnly.canMarkSent).toBe(false);
    expect(pmReadOnly.canCreateRevision).toBe(false);

    const supersededSent = getAvailableQuotationTransitions({
      status: "sent",
      isLatestRevision: false,
      actorRole: "owner",
      createdBy: "u-exec",
      actorUserId: "u-owner",
      hasRevisionHistory: true,
    });
    expect(supersededSent.canCreateRevision).toBe(false);
  });

  it("computes client preview totals using integer-paise math without modifying taxable totals by subsidy", () => {
    const resPreview = computeQuotationBuilderPreview({
      segment: "residential",
      taxMode: "intra_state_cgst_sgst",
      lineItems: [
        { quantity: 10, unitSellingPriceInr: 15000, discountPct: 0, taxRatePct: 12 },
      ],
      customCharges: [
        { quantity: 1, unitPriceInr: 20000, discountPct: 0, taxRatePct: 18 },
      ],
      indicativeSubsidyInr: 78000,
      paymentMilestones: [
        { label: "Booking", percentage: 20 },
        { label: "Completion", percentage: 80 },
      ],
    });

    expect(resPreview.isPreviewOnly).toBe(true);
    expect(resPreview.hasCalculationError).toBe(false);
    expect(resPreview.totals.taxableAmountInr).toBe(170000);
    expect(resPreview.totals.cgstInr).toBe(10800);
    expect(resPreview.totals.sgstInr).toBe(10800);
    expect(resPreview.totals.igstInr).toBe(0);
    expect(resPreview.totals.grandTotalInr).toBe(191600);
    expect(resPreview.totals.indicativeSubsidyInr).toBe(78000);
    expect(resPreview.totals.netOutlayAfterSubsidyInr).toBe(113600);
    expect(resPreview.milestones).toHaveLength(2);

    const commPreview = computeQuotationBuilderPreview({
      segment: "commercial",
      taxMode: "inter_state_igst",
      lineItems: [
        { quantity: 1, unitSellingPriceInr: 100000, discountPct: 10, taxRatePct: 18 },
      ],
      customCharges: [],
      indicativeSubsidyInr: 50000,
    });
    expect(commPreview.totals.indicativeSubsidyInr).toBe(0);
    expect(commPreview.totals.igstInr).toBe(16200);
    expect(commPreview.totals.grandTotalInr).toBe(106200);
  });
});

describe("Stage 4.2.5 Lead detail integration & validation", () => {
  it("resolves preferred approved survey and latest calculation into /quotations/new query params", () => {
    const href = resolveLeadQuotationPrefillHref({
      leadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      surveys: [
        { id: "s-cancelled", status: "cancelled" },
        { id: "s-sched", status: "scheduled" },
        { id: "s-approved", status: "approved" },
      ],
      calculations: [
        { id: "c-latest" },
        { id: "c-older" },
      ],
    });

    expect(href).toBe(
      "/quotations/new?leadId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&surveyId=s-approved&calculationId=c-latest"
    );
  });

  it("renders LeadQuotationsSection empty and populated states with permission-gated Create CTA", () => {
    const emptyExec = renderToStaticMarkup(
      createElement(LeadQuotationsSection, {
        quotations: [],
        createQuotationHref: "/quotations/new?leadId=lead-1",
        canDraftQuotations: true,
      })
    );
    expect(emptyExec).toContain("No quotations created for this lead yet.");
    expect(emptyExec).toContain('href="/quotations/new?leadId=lead-1"');

    const emptyPm = renderToStaticMarkup(
      createElement(LeadQuotationsSection, {
        quotations: [],
        createQuotationHref: "/quotations/new?leadId=lead-1",
        canDraftQuotations: false,
      })
    );
    expect(emptyPm).not.toContain("Create Quotation");
  });

  it("enforces createDraftQuotationSchema and rejectQuotationSchema constraints", () => {
    const invalidCommercial = createDraftQuotationSchema.safeParse({
      leadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      segment: "commercial",
      title: "Commercial Solar Plant",
      indicativeSubsidyInr: 78000,
    });
    expect(invalidCommercial.success).toBe(false);

    const invalidMilestones = createDraftQuotationSchema.safeParse({
      leadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      segment: "residential",
      title: "Home Rooftop",
      paymentMilestones: [
        { label: "Booking", percentage: 40 },
        { label: "Final", percentage: 40 },
      ],
    });
    expect(invalidMilestones.success).toBe(false);

    const badReject = rejectQuotationSchema.safeParse({
      quotationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      rejectionReason: " ",
    });
    expect(badReject.success).toBe(false);

    expect(formatQuotationCurrency(284500)).toBe("₹2,84,500");
    expect(
      parsePaymentMilestonesSnapshot([{ label: "Booking", percentage: 30, amount_inr: 30000 }])
    ).toEqual([{ label: "Booking", percentage: 30, amountInr: 30000 }]);

    const badgeHtml = renderToStaticMarkup(
      createElement(QuotationStatusBadge, { status: "in_review" })
    );
    expect(badgeHtml).toContain("In Review");
  });
});

describe("Stage 4.2.5 Audit Remediation Regressions", () => {
  it("MEDIUM-1: derives payment milestone rupee amounts from grandTotalInr using half-up paise rounding while preserving explicit amounts", () => {
    const derived = parsePaymentMilestonesSnapshot(
      [
        { label: "Booking Advance", percentage: 30 },
        { label: "Commissioning", percentage: 70 },
      ],
      284500
    );
    expect(derived).toEqual([
      { label: "Booking Advance", percentage: 30, amountInr: 85350 },
      { label: "Commissioning", percentage: 70, amountInr: 199150 },
    ]);

    // Half-up integer-paise rounding: 100.01 * 33.35% = 33.353335 -> 33.35; 100.01 * 50% = 50.005 -> 50.01
    const rounded = parsePaymentMilestonesSnapshot(
      [
        { label: "Half Up Test", percentage: 50 },
        { label: "Lower Test", percentage: 33.35 },
      ],
      100.01
    );
    expect(rounded[0]?.amountInr).toBe(50.01);
    expect(rounded[1]?.amountInr).toBe(33.35);

    // Explicit amount_inr takes precedence
    const explicit = parsePaymentMilestonesSnapshot(
      [{ label: "Custom", percentage: 25, amount_inr: 45000 }],
      284500
    );
    expect(explicit).toEqual([{ label: "Custom", percentage: 25, amountInr: 45000 }]);

    // Missing / malformed / negative / zero totals handled safely
    expect(
      parsePaymentMilestonesSnapshot(
        [
          null,
          { label: "", percentage: 50 },
          { label: "Negative", percentage: -10 },
          { label: "Over", percentage: 120 },
          { label: "Valid Zero", percentage: 50 },
        ],
        0
      )
    ).toEqual([{ label: "Valid Zero", percentage: 50, amountInr: 0 }]);

    const summaryWithDerivedHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        subtotalInr: 250000,
        discountInr: 0,
        taxableAmountInr: 250000,
        cgstInr: 17250,
        sgstInr: 17250,
        igstInr: 0,
        totalTaxInr: 34500,
        grandTotalInr: 284500,
        advanceAmountInr: 85350,
        balanceAmountInr: 199150,
        indicativeSubsidyInr: 0,
        milestones: derived,
        quotationStatus: "draft",
      })
    );
    expect(summaryWithDerivedHtml).toContain("₹85,350");
    expect(summaryWithDerivedHtml).toContain("₹1,99,150");
  });

  it("MEDIUM-2 & LOW-3: preserves subsidyEligibilityConfirmed on header save, allows intentional toggle, and clears subsidy permanently when switching to commercial", () => {
    const baseQuote = {
      id: "11111111-1111-4111-8111-111111111111",
      company_id: "22222222-2222-4222-8222-222222222222",
      quotation_group_id: "33333333-3333-4333-8333-333333333333",
      parent_quotation_id: null,
      base_quotation_number: "QT-2026-0001",
      quotation_number: "QT-2026-0001",
      revision_number: 1,
      is_latest_revision: true,
      lead_id: "44444444-4444-4444-8444-444444444444",
      site_survey_id: null,
      solar_calculation_id: null,
      segment: "residential",
      title: "5 kW Home Solar",
      status: "draft",
      assigned_to: null,
      customer_name: "Asha Sharma",
      customer_contact_person: null,
      customer_email: null,
      customer_phone: null,
      customer_address: null,
      customer_city: null,
      customer_state: null,
      customer_gstin: null,
      customer_snapshot: {},
      company_legal_name: "Swaffy Solar",
      company_gstin: null,
      company_registered_address: null,
      company_contact_email: null,
      company_contact_phone: null,
      company_logo_url: null,
      company_primary_color: null,
      company_signatory_name: null,
      company_signatory_designation: null,
      company_snapshot: {},
      system_capacity_kw: 5,
      panel_summary: null,
      inverter_summary: null,
      estimated_monthly_generation_kwh: 600,
      estimated_annual_generation_kwh: 7200,
      technical_assumptions_snapshot: {},
      calculator_snapshot: {},
      site_survey_snapshot: {},
      currency_code: "INR",
      tax_mode: "intra_state_cgst_sgst",
      subtotal_inr: 250000,
      discount_inr: 0,
      taxable_amount_inr: 250000,
      cgst_inr: 17250,
      sgst_inr: 17250,
      igst_inr: 0,
      total_tax_inr: 34500,
      grand_total_inr: 284500,
      advance_amount_inr: 85350,
      balance_amount_inr: 199150,
      indicative_subsidy_inr: 78000,
      subsidy_snapshot: { eligibility_confirmed: true },
      payment_milestones_snapshot: [
        { label: "Advance", percentage: 30 },
        { label: "Completion", percentage: 70 },
      ],
      customer_notes: null,
      terms_and_conditions: null,
      footer_text: null,
      internal_review_notes: null,
      issue_date: null,
      valid_until: null,
      submitted_for_review_at: null,
      submitted_for_review_by: null,
      approved_at: null,
      approved_by: null,
      sent_at: null,
      sent_by: null,
      customer_responded_at: null,
      accepted_at: null,
      accepted_by: null,
      rejected_at: null,
      rejected_by: null,
      rejection_reason: null,
      expired_at: null,
      converted_at: null,
      converted_by: null,
      converted_project_id: null,
      created_by: "55555555-5555-4555-8555-555555555555",
      updated_by: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    } as Tables<"quotations">;

    const initialForm = createDraftHeaderEditState(baseQuote, true);
    expect(initialForm.subsidyEligibilityConfirmed).toBe(true);
    expect(initialForm.indicativeSubsidyInr).toBe("78000");

    // Saving title update preserves true without resetting
    const preservedPayload = buildDraftHeaderUpdatePayload({
      quotation: baseQuote,
      form: { ...initialForm, title: "5 kW Home Solar Updated" },
      canApprove: true,
      canViewInternalNotes: true,
      submissionToken: null,
    });
    const parsedPreserved = updateDraftQuotationHeaderSchema.parse(preservedPayload);
    expect(parsedPreserved.subsidyEligibilityConfirmed).toBe(true);
    expect(parsedPreserved.paymentMilestones).toHaveLength(2);

    // Intentional toggle to false sends false
    const toggledPayload = buildDraftHeaderUpdatePayload({
      quotation: baseQuote,
      form: { ...initialForm, subsidyEligibilityConfirmed: false },
      canApprove: true,
      canViewInternalNotes: true,
      submissionToken: null,
    });
    expect(
      updateDraftQuotationHeaderSchema.parse(toggledPayload)
        .subsidyEligibilityConfirmed
    ).toBe(false);

    // LOW-3: switching residential -> commercial clears subsidy, and returning -> residential keeps it cleared
    const commercialState = applySegmentChangeToDraftHeader(
      initialForm,
      "commercial"
    );
    expect(commercialState.indicativeSubsidyInr).toBe("0");
    expect(commercialState.subsidyEligibilityConfirmed).toBe(false);

    const commercialPayload = buildDraftHeaderUpdatePayload({
      quotation: baseQuote,
      form: commercialState,
      canApprove: true,
      canViewInternalNotes: true,
      submissionToken: null,
    });
    expect(commercialPayload.indicativeSubsidyInr).toBe(0);
    expect(commercialPayload.subsidyEligibilityConfirmed).toBe(false);

    const backToRes = applySegmentChangeToDraftHeader(
      commercialState,
      "residential"
    );
    expect(backToRes.indicativeSubsidyInr).toBe("0");
    expect(backToRes.subsidyEligibilityConfirmed).toBe(false);
  });

  it("MEDIUM-3: computeSafeLinePreview never throws on out-of-range discount, GST, quantity, or extreme currency inputs", () => {
    const valid = computeSafeLinePreview({
      quantity: 2,
      unitPriceInr: 15000,
      discountPct: 10,
      taxRatePct: 12,
    });
    expect(valid.ok).toBe(true);

    const badDiscount = computeSafeLinePreview({
      quantity: 2,
      unitPriceInr: 15000,
      discountPct: 150,
      taxRatePct: 12,
    });
    expect(badDiscount.ok).toBe(false);

    const badGst = computeSafeLinePreview({
      quantity: 2,
      unitPriceInr: 15000,
      discountPct: 0,
      taxRatePct: 40,
    });
    expect(badGst.ok).toBe(false);

    const extremeCurrency = computeSafeLinePreview({
      quantity: 10,
      unitPriceInr: 90_000_000_000,
      discountPct: 0,
      taxRatePct: 18,
    });
    expect(extremeCurrency.ok).toBe(false);
  });

  it("MEDIUM-4: filterQuotationActivities isolates events to the inspected quotation and excludes sibling quotations on the same lead", () => {
    const mkActivity = (
      id: string,
      activityType: Tables<"lead_activities">["activity_type"],
      summary: string,
      metadata: Tables<"lead_activities">["metadata"]
    ): Tables<"lead_activities"> => ({
      id,
      company_id: "c1",
      lead_id: "lead-1",
      actor_user_id: "u1",
      activity_type: activityType,
      summary,
      details: null,
      metadata,
      created_at: "2026-12-01T00:00:00Z",
    });

    const rows = [
      mkActivity("a1", "quotation_created", "Draft QT-2026-0001 created", {
        quotation_id: "q-1-rev2",
        quotation_number: "QT-2026-0001-R2",
        base_quotation_number: "QT-2026-0001",
      }),
      mkActivity("a2", "quotation_approved", "Quotation QT-2026-0001 approved", {
        quotation_id: "q-1-rev1",
        quotation_number: "QT-2026-0001",
      }),
      mkActivity("a3", "quotation_created", "Draft QT-2026-0002 created", {
        quotation_id: "q-2",
        quotation_number: "QT-2026-0002",
        base_quotation_number: "QT-2026-0002",
      }),
      mkActivity("a4", "quotation_sent", "Sent QT-2026-00010 to customer", {}),
      mkActivity("a5", "note_added", "Called customer about roof angle", {}),
    ];

    const filtered = filterQuotationActivities(rows, {
      quotationId: "q-1-rev2",
      quotationNumber: "QT-2026-0001-R2",
      baseQuotationNumber: "QT-2026-0001",
    });

    expect(filtered.map((r) => r.id)).toEqual(["a1", "a2"]);
  });

  it("LOW-1: resolveBuilderPrefillLinks rejects inconsistent cross-lead or invalid prefill combinations", () => {
    const leads = [{ id: "lead-a" }, { id: "lead-b" }];
    const surveys = [
      { id: "survey-a", leadId: "lead-a" },
      { id: "survey-b", leadId: "lead-b" },
    ];
    const calculations = [
      { id: "calc-a", leadId: "lead-a" },
      { id: "calc-b", leadId: "lead-b" },
      { id: "calc-standalone", leadId: null },
    ];

    // Cross-company or nonexistent leadId clears surveyId and calculationId
    expect(
      resolveBuilderPrefillLinks({
        leads,
        surveys,
        calculations,
        cleanLeadId: "lead-other-company",
        cleanSurveyId: "survey-a",
        cleanCalcId: "calc-a",
      })
    ).toEqual({
      initialLeadId: null,
      initialSurveyId: null,
      initialCalculationId: null,
    });

    // Valid leadId strips survey/calc belonging to another lead
    expect(
      resolveBuilderPrefillLinks({
        leads,
        surveys,
        calculations,
        cleanLeadId: "lead-a",
        cleanSurveyId: "survey-b",
        cleanCalcId: "calc-a",
      })
    ).toEqual({
      initialLeadId: "lead-a",
      initialSurveyId: null,
      initialCalculationId: "calc-a",
    });

    // Missing leadId + mismatched survey/calc clears all
    expect(
      resolveBuilderPrefillLinks({
        leads,
        surveys,
        calculations,
        cleanLeadId: null,
        cleanSurveyId: "survey-a",
        cleanCalcId: "calc-b",
      })
    ).toEqual({
      initialLeadId: null,
      initialSurveyId: null,
      initialCalculationId: null,
    });

    // Missing leadId + consistent survey & calc derives valid lead
    expect(
      resolveBuilderPrefillLinks({
        leads,
        surveys,
        calculations,
        cleanLeadId: null,
        cleanSurveyId: "survey-b",
        cleanCalcId: "calc-b",
      })
    ).toEqual({
      initialLeadId: "lead-b",
      initialSurveyId: "survey-b",
      initialCalculationId: "calc-b",
    });
  });

  it("LOW-2: resolveStableSubmissionToken reuses token on identical retries and rotates on payload change", () => {
    const first = resolveStableSubmissionToken(null, '{"qty":"2"}');
    const retry = resolveStableSubmissionToken(first, '{"qty":"2"}');
    expect(retry.token).toBe(first.token);

    const edited = resolveStableSubmissionToken(retry, '{"qty":"3"}');
    expect(edited.token).not.toBe(first.token);
  });

  it("LOW-4: never silently defaults blank/zero/negative quantities or negative prices, surfaces summary error state, and recovers cleanly", () => {
    const mkInput = (overrides: {
      qty?: string;
      price?: string;
      discount?: string;
      gst?: string;
      chargeQty?: string;
      chargePrice?: string;
    }) =>
      computeQuotationBuilderPreview({
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        lineItems: [
          {
            quantity: parsePreviewNumberInput(overrides.qty ?? "2"),
            unitSellingPriceInr: parsePreviewNumberInput(overrides.price ?? "15000"),
            discountPct: parsePreviewNumberInput(overrides.discount ?? "0"),
            taxRatePct: parsePreviewNumberInput(overrides.gst ?? "12"),
          },
          {
            quantity: parsePreviewNumberInput("1"),
            unitSellingPriceInr: parsePreviewNumberInput("10000"),
            discountPct: parsePreviewNumberInput("0"),
            taxRatePct: parsePreviewNumberInput("18"),
          },
        ],
        customCharges: [
          {
            quantity: parsePreviewNumberInput(overrides.chargeQty ?? "1"),
            unitPriceInr: parsePreviewNumberInput(overrides.chargePrice ?? "5000"),
            discountPct: parsePreviewNumberInput("0"),
            taxRatePct: parsePreviewNumberInput("18"),
          },
        ],
        indicativeSubsidyInr: 0,
      });

    // Blank, zero, negative quantity never become qty=1
    for (const badQty of ["", "   ", "0", "-3"]) {
      const res = mkInput({ qty: badQty });
      expect(res.hasCalculationError).toBe(true);
      expect(res.errorMessage).toContain("Quantity must be greater than zero");
    }

    // Blank / invalid custom charge quantity fails too
    const badChargeQty = mkInput({ chargeQty: "0" });
    expect(badChargeQty.hasCalculationError).toBe(true);
    expect(badChargeQty.errorMessage).toContain("Custom charge #1");

    // Negative price is never clamped to 0
    const negPrice = mkInput({ price: "-500" });
    expect(negPrice.hasCalculationError).toBe(true);
    expect(negPrice.errorMessage).toContain("Unit price must be zero or greater");

    const negChargePrice = mkInput({ chargePrice: "-250" });
    expect(negChargePrice.hasCalculationError).toBe(true);
    expect(negChargePrice.errorMessage).toContain("Custom charge #1");

    // Invalid discount & GST
    expect(mkInput({ discount: "120" }).hasCalculationError).toBe(true);
    expect(mkInput({ gst: "50" }).hasCalculationError).toBe(true);

    // Extreme monetary input
    const extreme = mkInput({ price: "90000000000" });
    expect(extreme.hasCalculationError).toBe(true);
    expect(extreme.errorMessage).toContain("maximum quotation limit");

    // Summary card hides ₹0 invoice total and displays error alert when hasCalculationError is true
    const errSummaryHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        subtotalInr: negPrice.totals.subtotalInr,
        discountInr: negPrice.totals.discountInr,
        taxableAmountInr: negPrice.totals.taxableAmountInr,
        cgstInr: negPrice.totals.cgstInr,
        sgstInr: negPrice.totals.sgstInr,
        igstInr: negPrice.totals.igstInr,
        totalTaxInr: negPrice.totals.totalTaxInr,
        grandTotalInr: negPrice.totals.grandTotalInr,
        advanceAmountInr: negPrice.totals.advanceAmountInr,
        balanceAmountInr: negPrice.totals.balanceAmountInr,
        indicativeSubsidyInr: negPrice.totals.indicativeSubsidyInr,
        milestones: negPrice.milestones,
        isPreviewOnly: true,
        hasCalculationError: negPrice.hasCalculationError,
        errorMessage: negPrice.errorMessage,
      })
    );
    expect(errSummaryHtml).toContain("Preview unavailable");
    expect(errSummaryHtml).toContain("Unit price must be zero or greater");
    expect(errSummaryHtml).not.toContain("Grand Total (EPC Invoice)");

    // Recovery after fixing invalid input produces accurate product + custom item + charge preview
    const recovered = mkInput({ qty: "2", price: "15000", chargeQty: "1", chargePrice: "5000" });
    expect(recovered.hasCalculationError).toBe(false);
    expect(recovered.errorMessage).toBeNull();
    // 2*15000 (12% GST -> 33600) + 1*10000 (18% GST -> 11800) + 5000 (18% GST -> 5900) = 51300
    expect(recovered.totals.subtotalInr).toBe(45000);
    expect(recovered.totals.totalTaxInr).toBe(6300);
    expect(recovered.totals.grandTotalInr).toBe(51300);

    const validSummaryHtml = renderToStaticMarkup(
      createElement(QuotationSummaryCard, {
        segment: "residential",
        taxMode: "intra_state_cgst_sgst",
        subtotalInr: recovered.totals.subtotalInr,
        discountInr: recovered.totals.discountInr,
        taxableAmountInr: recovered.totals.taxableAmountInr,
        cgstInr: recovered.totals.cgstInr,
        sgstInr: recovered.totals.sgstInr,
        igstInr: recovered.totals.igstInr,
        totalTaxInr: recovered.totals.totalTaxInr,
        grandTotalInr: recovered.totals.grandTotalInr,
        advanceAmountInr: recovered.totals.advanceAmountInr,
        balanceAmountInr: recovered.totals.balanceAmountInr,
        indicativeSubsidyInr: recovered.totals.indicativeSubsidyInr,
        milestones: recovered.milestones,
        isPreviewOnly: true,
        hasCalculationError: recovered.hasCalculationError,
        errorMessage: recovered.errorMessage,
      })
    );
    expect(validSummaryHtml).toContain("Grand Total (EPC Invoice)");
    expect(validSummaryHtml).toContain("₹51,300");
    expect(validSummaryHtml).not.toContain("Preview unavailable");
  });
});
