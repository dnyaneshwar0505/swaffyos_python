import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  MAX_CURRENCY_PAISE,
  authorizeQuotationTransition,
  buildCompanyNonBankingSnapshot,
  buildCustomerSnapshot,
  buildSubsidySnapshot,
  canCreateRevision,
  computeLineAmountsPaise,
  computeQuotationHeaderTotals,
  divRoundHalfUp,
  hasForbiddenSnapshotKey,
  paiseToInr,
  resolveCompanyProductLineItem,
  sanitizeJsonSnapshot,
  signedDivRoundHalfUp,
} from "@/lib/quotations/engine";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import { COMPANY_ROLES } from "@/lib/permissions/roles";
import {
  createDraftQuotationSchema,
  quotationCustomChargeInputSchema,
  quotationCustomLineItemInputSchema,
  quotationProductLineItemInputSchema,
  rejectQuotationSchema,
} from "@/schemas/quotations";
import type { Tables } from "@/types/database";

const VALID_UUID_1 = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";

const SAMPLE_PANEL: Tables<"company_products"> = {
  id: VALID_UUID_2,
  company_id: VALID_UUID_1,
  shared_product_id: null,
  preferred_supplier_id: null,
  name: "550W Mono PERC Half-Cut Panel",
  sku: "PNL-550",
  category: "solar_panel",
  product_type: "equipment",
  brand: "Swaffy Solar",
  model_number: "SW-550M",
  description: "Pan-India 25-year performance warranty.",
  unit_of_measure: "panel",
  segment_compatibility: "residential",
  image_url: null,
  specifications: { wattage: 550, cell_technology: "Mono PERC" },
  is_available: true,
  is_archived: false,
  is_serial_tracked: false,
  currency_code: "INR",
  selling_price_inr: 18000,
  gst_rate_pct: 12,
  default_discount_pct: 5,
  min_selling_price_inr: 16500,
  price_updated_at: null,
  created_by: VALID_UUID_1,
  updated_by: VALID_UUID_1,
  created_at: "2026-12-09T00:00:00Z",
  updated_at: "2026-12-09T00:00:00Z",
};

describe("Stage 4.2.4 Quotation Engine — Precision-Safe Paise Math & Tax Rules", () => {
  it("computes integer-paise line totals identically to PostgreSQL round(..., 2) without binary float drift", () => {
    const line = computeLineAmountsPaise({
      quantity: 3,
      unitPriceInr: 100.33,
      discountPct: 7.5,
      taxRatePct: 18,
    });

    // 3 * 100.33 = 300.99; 7.5% discount = 22.57425 -> 22.57; sub = 278.42; 18% GST = 50.1156 -> 50.12; total = 328.54
    expect(line.grossPaise).toBe(30099n);
    expect(line.discountAmountPaise).toBe(2257n);
    expect(line.subtotalPaise).toBe(27842n);
    expect(line.taxAmountPaise).toBe(5012n);
    expect(line.totalPaise).toBe(32854n);
    expect(line.totalInr).toBe(328.54);

    // Classic float trap: 1.005 * 100 === 100.49999999999999 in JS IEEE-754
    const floatTrap = computeLineAmountsPaise({
      quantity: 1,
      unitPriceInr: 1.005 * 10, // 10.05 -> exact paise 1005
      discountPct: 0,
      taxRatePct: 5,
    });
    expect(floatTrap.grossPaise).toBe(1005n);
    expect(floatTrap.taxAmountPaise).toBe(50n); // 10.05 * 5% = 0.5025 -> 0.50
  });

  it("splits intra-state CGST + SGST symmetrically (even for odd paise) and supports inter-state IGST", () => {
    const lineOddTax = computeLineAmountsPaise({
      quantity: 1,
      unitPriceInr: 100,
      discountPct: 0,
      taxRatePct: 5.01, // ₹5.01 = 501 paise
    });

    const intra = computeQuotationHeaderTotals({
      segment: "residential",
      taxMode: "intra_state_cgst_sgst",
      lineAmounts: [lineOddTax],
      chargeAmounts: [],
      indicativeSubsidyInr: 78000,
      paymentMilestones: [{ label: "Booking", percentage: 20 }],
    });

    expect(intra.totalTaxPaise).toBe(501n);
    expect(intra.cgstPaise + intra.sgstPaise).toBe(501n);
    expect(intra.cgstPaise - intra.sgstPaise).toBe(1n); // ₹2.51 + ₹2.50
    expect(intra.igstPaise).toBe(0n);
    expect(intra.advanceAmountPaise + intra.balanceAmountPaise).toBe(
      intra.grandTotalPaise
    );
    // Subsidy never alters EPC taxable/grand total
    expect(intra.grandTotalInr).toBe(105.01);
    expect(intra.indicativeSubsidyInr).toBe(78000);
    expect(intra.netOutlayAfterSubsidyInr).toBe(0);

    const inter = computeQuotationHeaderTotals({
      segment: "commercial",
      taxMode: "inter_state_igst",
      lineAmounts: [lineOddTax],
      chargeAmounts: [],
      indicativeSubsidyInr: 0,
    });

    expect(inter.cgstPaise).toBe(0n);
    expect(inter.sgstPaise).toBe(0n);
    expect(inter.igstPaise).toBe(501n);
    expect(inter.indicativeSubsidyInr).toBe(0);
  });

  it("computes signed half-away-from-zero gross profit, margin, and markup ratios safely (HIGH-1)", () => {
    expect(signedDivRoundHalfUp(25_000n * 10_000n, 100_000n)).toBe(2500n); // +25.00%
    expect(signedDivRoundHalfUp(0n, 100_000n)).toBe(0n); // 0.00%
    expect(signedDivRoundHalfUp(-25_000n * 10_000n, 100_000n)).toBe(-2500n); // -25.00%
    expect(signedDivRoundHalfUp(-1n, 2n)).toBe(-1n); // -0.5 rounds away from zero -> -1
    expect(() => signedDivRoundHalfUp(-10n, 0n)).toThrow(/positive/i);
    expect(() => divRoundHalfUp(-10n, 2n)).toThrow(/non-negative/i);
  });

  it("enforces MAX_CURRENCY_PAISE bounds on computed lines, header aggregates, and paiseToInr (LOW-2)", () => {
    // At exact ₹1,000 Cr boundary (single line within limit)
    const boundaryLine = computeLineAmountsPaise({
      quantity: 100,
      unitPriceInr: 100_000_000, // 100 * 10 Cr = 1,000 Cr = MAX_CURRENCY_PAISE
      discountPct: 0,
      taxRatePct: 0,
    });
    expect(boundaryLine.totalPaise).toBe(MAX_CURRENCY_PAISE);
    expect(boundaryLine.totalInr).toBe(10_000_000_000);

    // Line gross / total above ₹1,000 Cr overflows safely with error
    expect(() =>
      computeLineAmountsPaise({
        quantity: 200,
        unitPriceInr: 100_000_000, // 2,000 Cr > ₹1,000 Cr limit
        discountPct: 0,
        taxRatePct: 0,
      })
    ).toThrow(/maximum quotation limit/i);

    expect(() =>
      computeLineAmountsPaise({
        quantity: 100,
        unitPriceInr: 100_000_000, // gross = 1,000 Cr, + 18% GST = 1,180 Cr > limit
        discountPct: 0,
        taxRatePct: 18,
      })
    ).toThrow(/maximum quotation limit/i);

    // Aggregate across multiple valid lines exceeding ₹1,000 Cr throws
    expect(() =>
      computeQuotationHeaderTotals({
        segment: "commercial",
        taxMode: "inter_state_igst",
        lineAmounts: [boundaryLine, boundaryLine],
        chargeAmounts: [],
        indicativeSubsidyInr: 0,
      })
    ).toThrow(/maximum quotation limit/i);

    // Unsafe BigInt -> Number conversion guard in paiseToInr
    expect(() => paiseToInr(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(
      /safe presentation precision/i
    );
    expect(() => paiseToInr(-(BigInt(Number.MAX_SAFE_INTEGER) + 1n))).toThrow(
      /safe presentation precision/i
    );
  });

  it("rejects non-zero subsidy on commercial quotations", () => {
    expect(() =>
      computeQuotationHeaderTotals({
        segment: "commercial",
        taxMode: "intra_state_cgst_sgst",
        lineAmounts: [],
        chargeAmounts: [],
        indicativeSubsidyInr: 50000,
      })
    ).toThrow(/Commercial quotations cannot include residential solar subsidy/i);

    const commercialSub = buildSubsidySnapshot({
      segment: "commercial",
      grandTotalInr: 500000,
      indicativeSubsidyInr: 0,
      subsidyEligibilityConfirmed: false,
    }) as Record<string, unknown>;
    expect(commercialSub.applicable).toBe(false);
    expect(commercialSub.indicative_subsidy_inr).toBe(0);
  });
});

describe("Stage 4.2.4 Product Eligibility, Role Pricing & Input Validation", () => {
  it("blocks archived, unavailable, wrong-segment, and below-min-price products", () => {
    expect(
      resolveCompanyProductLineItem({
        product: { ...SAMPLE_PANEL, is_archived: true },
        quotationSegment: "residential",
        actorRole: "owner",
        quantity: 10,
        requestedDiscountPct: null,
        requestedUnitSellingPriceInr: null,
        requestedTaxRatePct: null,
      }).ok
    ).toBe(false);

    expect(
      resolveCompanyProductLineItem({
        product: { ...SAMPLE_PANEL, is_available: false },
        quotationSegment: "residential",
        actorRole: "owner",
        quantity: 10,
        requestedDiscountPct: null,
        requestedUnitSellingPriceInr: null,
        requestedTaxRatePct: null,
      }).ok
    ).toBe(false);

    expect(
      resolveCompanyProductLineItem({
        product: SAMPLE_PANEL,
        quotationSegment: "commercial",
        actorRole: "owner",
        quantity: 10,
        requestedDiscountPct: null,
        requestedUnitSellingPriceInr: null,
        requestedTaxRatePct: null,
      }).ok
    ).toBe(false);

    // 10% discount on 18,000 => 16,200 < min 16,500 -> rejected even for owner
    const belowMin = resolveCompanyProductLineItem({
      product: SAMPLE_PANEL,
      quotationSegment: "residential",
      actorRole: "owner",
      quantity: 10,
      requestedDiscountPct: 10,
      requestedUnitSellingPriceInr: null,
      requestedTaxRatePct: null,
    });
    expect(belowMin.ok).toBe(false);
    if (!belowMin.ok) {
      expect(belowMin.error).toContain("minimum selling price");
    }
  });

  it("prevents sales_executive price/GST/discount overrides while permitting authorized manager overrides within min floor", () => {
    const execPriceOverride = resolveCompanyProductLineItem({
      product: SAMPLE_PANEL,
      quotationSegment: "residential",
      actorRole: "sales_executive",
      quantity: 10,
      requestedDiscountPct: null,
      requestedUnitSellingPriceInr: 17500,
      requestedTaxRatePct: null,
    });
    expect(execPriceOverride.ok).toBe(false);

    const execDiscountExceed = resolveCompanyProductLineItem({
      product: SAMPLE_PANEL,
      quotationSegment: "residential",
      actorRole: "sales_executive",
      quantity: 10,
      requestedDiscountPct: 7, // default ceiling is 5%
      requestedUnitSellingPriceInr: null,
      requestedTaxRatePct: null,
    });
    expect(execDiscountExceed.ok).toBe(false);

    const mgrValid = resolveCompanyProductLineItem({
      product: SAMPLE_PANEL,
      quotationSegment: "residential",
      actorRole: "sales_manager",
      quantity: 10,
      requestedDiscountPct: 7, // 18,000 * 0.93 = 16,740 >= 16,500 min
      requestedUnitSellingPriceInr: null,
      requestedTaxRatePct: null,
    });
    expect(mgrValid.ok).toBe(true);
  });

  it("rejects invalid quantities, negative discounts, missing custom GST rates, and commercial subsidy via Zod", () => {
    expect(
      quotationProductLineItemInputSchema.safeParse({
        companyProductId: VALID_UUID_2,
        quantity: 0,
      }).success
    ).toBe(false);

    expect(
      quotationProductLineItemInputSchema.safeParse({
        companyProductId: VALID_UUID_2,
        quantity: -2,
      }).success
    ).toBe(false);

    // Custom line items and charges must supply an explicit GST rate (never invented)
    expect(
      quotationCustomLineItemInputSchema.safeParse({
        productName: "Earthing Kit",
        unitOfMeasure: "kit",
        quantity: 1,
        unitSellingPriceInr: 4500,
      }).success
    ).toBe(false);

    expect(
      quotationCustomChargeInputSchema.safeParse({
        chargeCategory: "installation",
        name: "Civil Foundation",
        quantity: 1,
        unitPriceInr: 8000,
        discountPct: -5,
        taxRatePct: 18,
      }).success
    ).toBe(false);

    expect(
      createDraftQuotationSchema.safeParse({
        leadId: VALID_UUID_1,
        segment: "commercial",
        title: "50 kW Factory Solar",
        indicativeSubsidyInr: 78000,
      }).success
    ).toBe(false);

    expect(
      rejectQuotationSchema.safeParse({
        quotationId: VALID_UUID_1,
        rejectionReason: "",
      }).success
    ).toBe(false);
  });
});

describe("Stage 4.2.4 Snapshot Privacy & Lifecycle RBAC Guards", () => {
  it("strips confidential cost, margin, PAN, bank, and internal notes keys from snapshots without blocking safe customer text", () => {
    expect(hasForbiddenSnapshotKey({ purchase_cost_inr: 12000 })).toBe(true);
    expect(hasForbiddenSnapshotKey({ nested: { "net margin pct": 15 } })).toBe(true);
    expect(hasForbiddenSnapshotKey({ companyIfsc: "HDFC0001234" })).toBe(true);
    expect(
      hasForbiddenSnapshotKey({
        warranty: "Pan-India support and 25-year performance output",
      })
    ).toBe(false);

    const sanitized = sanitizeJsonSnapshot({
      wattage: 550,
      purchase_cost_inr: 11000,
      marginPct: 22,
      notes: "Mono PERC",
    }) as Record<string, unknown>;
    expect(sanitized).toEqual({ wattage: 550, notes: "Mono PERC" });

    const companySnap = buildCompanyNonBankingSnapshot({
      company: {
        id: VALID_UUID_1,
        name: "Alpha Solar Pvt Ltd",
        business_type: "both",
        logo_url: null,
        primary_color: "#F59E0B",
      },
      businessProfile: {
        legalName: "Alpha Solar Energy Pvt Ltd",
        gstin: "27AABCU9603R1ZM",
        registeredAddress: "100 MG Road",
        city: "Pune",
        state: "Maharashtra",
        pinCode: "411001",
        contactEmail: "sales@alphasolar.in",
        contactPhone: "9876543210",
        signatoryName: "R. Sharma",
        signatoryDesignation: "Director",
        logoUrl: null,
        primaryColor: "#F59E0B",
      },
    });
    expect(hasForbiddenSnapshotKey(companySnap)).toBe(false);

    const customerSnap = buildCustomerSnapshot({
      id: VALID_UUID_1,
      company_id: VALID_UUID_2,
      customer_name: "Ramesh Kulkarni",
      phone: "9876543210",
      email: "ramesh@example.com",
      city: "Pune",
      state: "Maharashtra",
      address: "Baner",
      customer_type: "homeowner",
      requirement_type: "residential",
      monthly_bill_inr: 5000,
      monthly_consumption_kwh: null,
      expected_capacity_kw: 5,
      commercial_business_name: null,
      gst_number: null,
      roof_ownership: "owned",
      lead_source: "manual",
      status: "qualified",
      assigned_to: null,
      created_by: VALID_UUID_1,
      follow_up_at: null,
      notes: null,
      lost_reason: null,
      created_at: "2026-12-09T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
    });
    expect(hasForbiddenSnapshotKey(customerSnap)).toBe(false);
  });

  it("enforces role and state-machine rules across all 9 company roles", () => {
    // Only owner, company_admin, sales_manager can approve or send
    for (const role of COMPANY_ROLES) {
      const canApprove = ["owner", "company_admin", "sales_manager"].includes(role);
      const approveRes = authorizeQuotationTransition({
        fromStatus: "in_review",
        toStatus: "approved",
        actorRole: role,
        actorUserId: VALID_UUID_1,
        quotationCreatedBy: VALID_UUID_2,
      });
      expect(approveRes.ok).toBe(canApprove);

      const sendRes = authorizeQuotationTransition({
        fromStatus: "approved",
        toStatus: "sent",
        actorRole: role,
        actorUserId: VALID_UUID_1,
        quotationCreatedBy: VALID_UUID_2,
      });
      expect(sendRes.ok).toBe(canApprove);
    }

    // Creator sales_executive can return own in_review draft to draft, but not someone else's
    expect(
      authorizeQuotationTransition({
        fromStatus: "in_review",
        toStatus: "draft",
        actorRole: "sales_executive",
        actorUserId: VALID_UUID_1,
        quotationCreatedBy: VALID_UUID_1,
      }).ok
    ).toBe(true);
    expect(
      authorizeQuotationTransition({
        fromStatus: "in_review",
        toStatus: "draft",
        actorRole: "sales_executive",
        actorUserId: VALID_UUID_1,
        quotationCreatedBy: VALID_UUID_2,
      }).ok
    ).toBe(false);

    // Unsupported jumps always fail
    expect(
      authorizeQuotationTransition({
        fromStatus: "draft",
        toStatus: "sent",
        actorRole: "owner",
        actorUserId: VALID_UUID_1,
        quotationCreatedBy: VALID_UUID_1,
      }).ok
    ).toBe(false);

    // Revisions only allowed from latest approved/sent/rejected/expired quotations
    expect(
      canCreateRevision({
        status: "draft",
        isLatestRevision: true,
        actorRole: "owner",
      }).ok
    ).toBe(false);
    expect(
      canCreateRevision({
        status: "approved",
        isLatestRevision: false,
        actorRole: "owner",
      }).ok
    ).toBe(false);
    expect(
      canCreateRevision({
        status: "rejected",
        isLatestRevision: true,
        actorRole: "sales_executive",
      }).ok
    ).toBe(true);
  });

  it("maps PostgreSQL concurrency, RLS, and product errors safely without leaking internals", () => {
    expect(mapQuotationDbError("could not obtain lock", "55P03")).toContain(
      "retry in a moment"
    );
    expect(mapQuotationDbError("new row violates row-level security")).toContain(
      "do not have permission"
    );
    expect(mapQuotationDbError("relation public.quotations does not exist")).toContain(
      "migration 0012"
    );
  });
});
