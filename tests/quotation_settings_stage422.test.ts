import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: {
      id: "11111111-1111-4111-8111-111111111111",
      email: "owner@swaffysolar.in",
    },
    role: "owner" as string,
    status: "active" as "active" | "suspended",
    companyId: "22222222-2222-4222-8222-222222222222",
    businessType: "both" as "residential" | "commercial" | "both",
    queriedTables: [] as string[],
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    rpcError: null as { message: string } | null,
    companyRow: {
      id: "22222222-2222-4222-8222-222222222222",
      logo_url: null as string | null,
      primary_color: null as string | null,
    },
    companySettingsRow: {
      id: "settings-1",
      company_id: "22222222-2222-4222-8222-222222222222",
      quotation_defaults: {} as Record<string, unknown>,
      calculator_defaults: { residential: { energyTariffPerKwh: 8.5 } },
      business_config: { contact_email: "hello@swaffysolar.in" },
    },
    businessProfileRow: null as Record<string, unknown> | null,
    financialProfileRow: null as Record<string, unknown> | null,
    companySettingsUpdates: [] as Array<{
      payload: Record<string, unknown>;
      eqFilters: Array<[string, unknown]>;
    }>,
    eqCallsByTable: [] as Array<{
      table: string;
      col: string;
      val: unknown;
    }>,
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: vi.fn(async () => ({
    status: "ready",
    workspace: {
      company: {
        id: mockState.companyId,
        name: "Swaffy Solar Test Co",
        businessType: mockState.businessType,
      },
      membership: {
        id: "mem-1",
        role: mockState.role,
        status: mockState.status,
      },
    },
    authContext: {
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: mockState.role,
      status: mockState.status,
    },
  })),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({
        data: { user: mockState.user },
        error: null,
      }),
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      mockState.rpcCalls.push({ fn, args });
      if (mockState.rpcError) {
        return { data: null, error: mockState.rpcError };
      }
      return { data: mockState.companyId, error: null };
    },
    from(table: string) {
      mockState.queriedTables.push(table);

      const eqFilters: Array<[string, unknown]> = [];
      let updatePayload: Record<string, unknown> | null = null;

      const builder = {
        select() {
          return builder;
        },
        update(payload: Record<string, unknown>) {
          updatePayload = payload;
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilters.push([col, val]);
          mockState.eqCallsByTable.push({ table, col, val });
          return builder;
        },
        async maybeSingle() {
          if (updatePayload && table === "company_settings") {
            mockState.companySettingsUpdates.push({
              payload: updatePayload,
              eqFilters,
            });
            mockState.companySettingsRow = {
              ...mockState.companySettingsRow,
              ...updatePayload,
            };
            return { data: { id: mockState.companySettingsRow.id }, error: null };
          }
          if (table === "companies") {
            return { data: mockState.companyRow, error: null };
          }
          if (table === "company_settings") {
            return { data: mockState.companySettingsRow, error: null };
          }
          if (table === "company_business_profiles") {
            return { data: mockState.businessProfileRow, error: null };
          }
          if (table === "company_financial_profiles") {
            return { data: mockState.financialProfileRow, error: null };
          }
          return { data: null, error: null };
        },
      };

      return builder;
    },
  })),
}));

import { isProtectedRoute } from "@/lib/auth/redirect";
import { AuthorizationError } from "@/lib/permissions/guards";
import { COMPANY_ROLES } from "@/lib/permissions/roles";
import {
  saveCompanyBusinessProfileAction,
  saveQuotationDefaultsAction,
} from "@/lib/quotations/settingsActions";
import { getCompanyQuotationSettings } from "@/lib/quotations/settingsQueries";
import {
  companyBusinessProfileSchema,
  computeQuotationSettingsReadiness,
  paymentMilestonesListSchema,
  quotationDefaultsSchema,
  resolveCompanyBusinessProfile,
  resolveCompanyQuotationDefaults,
  validateMilestonesTotal,
} from "@/schemas/quotationSettings";

const MIGRATION_0011 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261209000011_company_quotation_settings.sql"
  ),
  "utf8"
);

beforeEach(() => {
  mockRevalidatePath.mockReset();
  mockState.role = "owner";
  mockState.status = "active";
  mockState.companyId = "22222222-2222-4222-8222-222222222222";
  mockState.businessType = "both";
  mockState.queriedTables = [];
  mockState.rpcCalls = [];
  mockState.rpcError = null;
  mockState.companyRow = {
    id: mockState.companyId,
    logo_url: null,
    primary_color: null,
  };
  mockState.companySettingsRow = {
    id: "settings-1",
    company_id: mockState.companyId,
    quotation_defaults: {},
    calculator_defaults: { residential: { energyTariffPerKwh: 8.5 } },
    business_config: { contact_email: "hello@swaffysolar.in" },
  };
  mockState.businessProfileRow = null;
  mockState.financialProfileRow = {
    company_id: mockState.companyId,
    pan: "AABCS1234F",
    bank_account_holder_name: "Swaffy Solar Energy Pvt Ltd",
    bank_name: "HDFC Bank",
    bank_account_number: "50200012345678",
    bank_ifsc_code: "HDFC0001234",
    bank_branch: "Baner Road, Pune",
  };
  mockState.companySettingsUpdates = [];
  mockState.eqCallsByTable = [];
});

describe("Stage 4.2.2 schemas & format validation", () => {
  it("keeps /settings/quotations behind authentication protection", () => {
    expect(isProtectedRoute("/settings/quotations")).toBe(true);
  });

  it("validates valid and invalid GSTIN, PAN, PIN code, IFSC, and brand formats", () => {
    const valid = companyBusinessProfileSchema.safeParse({
      legalName: "Swaffy Solar Energy Pvt. Ltd.",
      gstin: " 27aabcs1234f1z5 ",
      pan: " aabcs1234f ",
      registeredAddress: "Plot 42, MIDC Phase II, Pune",
      city: "Pune",
      state: "Maharashtra",
      pinCode: "411001",
      contactEmail: "Sales@SwaffySolar.in",
      contactPhone: "+91 98765 43210",
      signatoryName: "Rohan Deshmukh",
      signatoryDesignation: "Director",
      bankAccountHolderName: "Swaffy Solar Energy Pvt Ltd",
      bankName: "HDFC Bank",
      bankAccountNumber: "5020 0012 3456 78",
      bankIfscCode: "hdfc0001234",
      bankBranch: "Baner",
      logoUrl: "https://cdn.swaffysolar.in/logo.png",
      primaryColor: "#D97706",
    });

    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.gstin).toBe("27AABCS1234F1Z5");
      expect(valid.data.pan).toBe("AABCS1234F");
      expect(valid.data.bankAccountNumber).toBe("50200012345678");
      expect(valid.data.bankIfscCode).toBe("HDFC0001234");
      expect(valid.data.contactEmail).toBe("sales@swaffysolar.in");
    }

    const badGstin = companyBusinessProfileSchema.safeParse({
      legalName: "Swaffy Solar",
      gstin: "27INVALID1234",
    });
    expect(badGstin.success).toBe(false);

    const badPan = companyBusinessProfileSchema.safeParse({
      legalName: "Swaffy Solar",
      pan: "12345ABCDE",
    });
    expect(badPan.success).toBe(false);

    const badPin = companyBusinessProfileSchema.safeParse({
      legalName: "Swaffy Solar",
      pinCode: "011001",
    });
    expect(badPin.success).toBe(false);

    const badIfsc = companyBusinessProfileSchema.safeParse({
      legalName: "Swaffy Solar",
      bankAccountHolderName: "Swaffy Solar",
      bankName: "SBI",
      bankAccountNumber: "1234567890",
      bankIfscCode: "SBIN1001234",
    });
    expect(badIfsc.success).toBe(false);
  });

  it("enforces required vs optional fields and prevents half-configured bank accounts", () => {
    const missingLegalName = companyBusinessProfileSchema.safeParse({
      legalName: "  ",
    });
    expect(missingLegalName.success).toBe(false);

    const minimalLegalOnly = companyBusinessProfileSchema.safeParse({
      legalName: "SunPeak Solar LLP",
      gstin: "",
      pan: "",
      bankAccountHolderName: "",
      bankName: "",
      bankAccountNumber: "",
      bankIfscCode: "",
      bankBranch: "",
    });
    expect(minimalLegalOnly.success).toBe(true);

    const partialBank = companyBusinessProfileSchema.safeParse({
      legalName: "SunPeak Solar LLP",
      bankAccountNumber: "123456789012",
    });
    expect(partialBank.success).toBe(false);
  });

  it("validates payment milestones (unconfigured empty allowed, non-negative, exact 100% total)", () => {
    expect(paymentMilestonesListSchema.safeParse([]).success).toBe(true);
    expect(validateMilestonesTotal([]).ok).toBe(true);

    const validDecimal = paymentMilestonesListSchema.safeParse([
      { label: "Booking Advance", percentage: 33.33 },
      { label: "Material Dispatch", percentage: 33.33 },
      { label: "Commissioning", percentage: 33.34 },
    ]);
    expect(validDecimal.success).toBe(true);

    const validZeroMilestone = paymentMilestonesListSchema.safeParse([
      { label: "Site Survey", percentage: 0 },
      { label: "Booking & Supply", percentage: 80 },
      { label: "Net Metering Handover", percentage: 20 },
    ]);
    expect(validZeroMilestone.success).toBe(true);

    const negativePct = paymentMilestonesListSchema.safeParse([
      { label: "Booking", percentage: -5 },
      { label: "Final", percentage: 105 },
    ]);
    expect(negativePct.success).toBe(false);

    const under100 = paymentMilestonesListSchema.safeParse([
      { label: "Advance", percentage: 50 },
      { label: "Final", percentage: 40 },
    ]);
    expect(under100.success).toBe(false);

    const over100 = paymentMilestonesListSchema.safeParse([
      { label: "Advance", percentage: 60 },
      { label: "Final", percentage: 50 },
    ]);
    expect(over100.success).toBe(false);
  });

  it("validates required prefix/validity and optional quotation defaults cleanly", () => {
    const validDefaults = quotationDefaultsSchema.safeParse({
      quotationPrefix: "qt",
      defaultValidityDays: "30",
      residentialTermsAndConditions: "",
      commercialTermsAndConditions: null,
      residentialPaymentMilestones: [],
      commercialPaymentMilestones: [],
      defaultCustomerNotes: "",
      defaultInternalReviewInstructions: "",
      defaultFooterText: "",
    });
    expect(validDefaults.success).toBe(true);
    if (validDefaults.success) {
      expect(validDefaults.data.quotationPrefix).toBe("QT");
      expect(validDefaults.data.defaultValidityDays).toBe(30);
    }

    const missingValidity = quotationDefaultsSchema.safeParse({
      quotationPrefix: "QT",
      defaultValidityDays: "",
    });
    expect(missingValidity.success).toBe(false);

    const badPrefix = quotationDefaultsSchema.safeParse({
      quotationPrefix: "-INVALID!",
      defaultValidityDays: 15,
    });
    expect(badPrefix.success).toBe(false);
  });

  it("does not invent missing GSTIN, PAN, bank details, or commitments when empty", () => {
    const defaults = resolveCompanyQuotationDefaults({});
    expect(defaults).toEqual({
      quotationPrefix: "QT",
      defaultValidityDays: null,
      residentialTermsAndConditions: null,
      commercialTermsAndConditions: null,
      residentialPaymentMilestones: [],
      commercialPaymentMilestones: [],
      defaultCustomerNotes: null,
      defaultInternalReviewInstructions: null,
      defaultFooterText: null,
    });

    const profile = resolveCompanyBusinessProfile(null, {
      logoUrl: null,
      primaryColor: null,
    });
    expect(profile.legalName).toBeNull();
    expect(profile.gstin).toBeNull();
    expect(profile.registeredAddress).toBeNull();

    const readiness = computeQuotationSettingsReadiness({
      businessProfile: profile,
      bankDetails: null,
      quotationDefaults: defaults,
      canViewBankDetails: true,
      availableSegments: ["residential", "commercial"],
    });
    expect(readiness.isProfileConfigured).toBe(false);
    expect(readiness.isBankConfigured).toBe(false);
    expect(readiness.isDefaultsConfigured).toBe(false);
    expect(readiness.missingBankFields).toContain("Company PAN");
    expect(readiness.missingBankFields).toContain("Bank account details");
  });
});

describe("Stage 4.2.2 authorization, tenant isolation, and bank privacy", () => {
  it("allows owner and company_admin to save business profile and quotation defaults scoped to active companyId", async () => {
    for (const allowedRole of ["owner", "company_admin"] as const) {
      mockState.role = allowedRole;
      mockState.rpcCalls = [];
      mockState.companySettingsUpdates = [];

      const profileRes = await saveCompanyBusinessProfileAction({
        legalName: "Swaffy Solar Energy Pvt Ltd",
        gstin: "27AABCS1234F1Z5",
        pan: "AABCS1234F",
        bankAccountHolderName: "Swaffy Solar Energy Pvt Ltd",
        bankName: "HDFC Bank",
        bankAccountNumber: "50200012345678",
        bankIfscCode: "HDFC0001234",
      });
      expect(profileRes.status).toBe("ok");
      expect(mockState.rpcCalls[0]?.fn).toBe("save_company_quotation_profile");
      expect(mockState.rpcCalls[0]?.args.p_company_id).toBe(mockState.companyId);

      const defaultsRes = await saveQuotationDefaultsAction({
        quotationPrefix: "SOL",
        defaultValidityDays: 21,
        residentialTermsAndConditions: "Standard 5-year workmanship warranty.",
        residentialPaymentMilestones: [
          { label: "Booking", percentage: 20 },
          { label: "Supply", percentage: 60 },
          { label: "Handover", percentage: 20 },
        ],
      });
      expect(defaultsRes.status).toBe("ok");
      expect(mockState.companySettingsUpdates).toHaveLength(1);
      expect(mockState.companySettingsUpdates[0]?.eqFilters).toContainEqual([
        "company_id",
        mockState.companyId,
      ]);
      expect(
        Object.keys(mockState.companySettingsUpdates[0]?.payload ?? {})
      ).toEqual(["quotation_defaults"]);
      // Verify unrelated settings remain untouched
      expect(mockState.companySettingsRow.calculator_defaults).toEqual({
        residential: { energyTariffPerKwh: 8.5 },
      });
      expect(mockState.companySettingsRow.business_config).toEqual({
        contact_email: "hello@swaffysolar.in",
      });
    }
  });

  it("rejects sales executives and all unauthorized roles from modifying company settings", async () => {
    const unauthorizedRoles = COMPANY_ROLES.filter(
      (r) => r !== "owner" && r !== "company_admin"
    );

    for (const role of unauthorizedRoles) {
      mockState.role = role;
      mockState.rpcCalls = [];
      mockState.companySettingsUpdates = [];

      const profRes = await saveCompanyBusinessProfileAction({
        legalName: "Tamper Solar Co",
      });
      expect(profRes.status).toBe("error");
      expect(mockState.rpcCalls).toHaveLength(0);

      const defRes = await saveQuotationDefaultsAction({
        quotationPrefix: "HACK",
        defaultValidityDays: 10,
      });
      expect(defRes.status).toBe("error");
      expect(mockState.companySettingsUpdates).toHaveLength(0);
    }

    mockState.role = "company_admin";
    mockState.status = "suspended";
    const suspendedRes = await saveQuotationDefaultsAction({
      quotationPrefix: "QT",
      defaultValidityDays: 15,
    });
    expect(suspendedRes.status).toBe("error");
  });

  it("preserves hidden segment defaults when company workspace is residential-only", async () => {
    mockState.role = "owner";
    mockState.businessType = "residential";
    mockState.companySettingsRow.quotation_defaults = {
      quotation_prefix: "QT",
      default_validity_days: 30,
      commercial_terms_and_conditions: "Preserve C&I CEIG inspection terms.",
      commercial_payment_milestones: [
        { label: "Advance", percentage: 30 },
        { label: "Dispatch", percentage: 70 },
      ],
    };

    const res = await saveQuotationDefaultsAction({
      quotationPrefix: "RES",
      defaultValidityDays: 15,
      residentialTermsAndConditions: "Residential MNRE terms.",
      commercialTermsAndConditions: "",
      residentialPaymentMilestones: [],
      commercialPaymentMilestones: [],
    });

    expect(res.status).toBe("ok");
    const saved = mockState.companySettingsRow
      .quotation_defaults as Record<string, unknown>;
    expect(saved.quotation_prefix).toBe("RES");
    expect(saved.residential_terms_and_conditions).toBe("Residential MNRE terms.");
    expect(saved.commercial_terms_and_conditions).toBe(
      "Preserve C&I CEIG inspection terms."
    );
    expect(saved.commercial_payment_milestones).toEqual([
      { label: "Advance", percentage: 30 },
      { label: "Dispatch", percentage: 70 },
    ]);
  });

  it("never queries or leaks bank details / PAN to unauthorized roles", async () => {
    // Sales roles, operations, and project_manager can view non-banking settings read-only
    // but must NEVER query company_financial_profiles or receive bankDetails.
    for (const nonFinancialRole of [
      "sales_manager",
      "sales_executive",
      "operations",
      "project_manager",
    ] as const) {
      mockState.queriedTables = [];
      const data = await getCompanyQuotationSettings({
        userId: mockState.user.id,
        companyId: mockState.companyId,
        role: nonFinancialRole,
        status: "active",
      });

      expect(data.canConfigure).toBe(false);
      expect(data.canViewBankDetails).toBe(false);
      expect(data.bankDetails).toBeNull();
      expect(mockState.queriedTables).not.toContain(
        "company_financial_profiles"
      );
    }

    // Finance can view bank details read-only, while cannot configure settings
    mockState.queriedTables = [];
    const financeData = await getCompanyQuotationSettings({
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: "finance",
      status: "active",
    });
    expect(financeData.canConfigure).toBe(false);
    expect(financeData.canViewBankDetails).toBe(true);
    expect(financeData.bankDetails?.bankAccountNumber).toBe("50200012345678");
    expect(mockState.queriedTables).toContain("company_financial_profiles");

    // Surveyor & service are rejected outright
    for (const blockedRole of ["surveyor", "service"] as const) {
      await expect(
        getCompanyQuotationSettings({
          userId: mockState.user.id,
          companyId: mockState.companyId,
          role: blockedRole,
          status: "active",
        })
      ).rejects.toBeInstanceOf(AuthorizationError);
    }
  });

  it("binds all company_settings and profile queries to the caller's active companyId", async () => {
    const activeCompany = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    mockState.companyRow.id = activeCompany;

    await getCompanyQuotationSettings({
      userId: mockState.user.id,
      companyId: activeCompany,
      role: "owner",
      status: "active",
    });

    const settingsEq = mockState.eqCallsByTable.find(
      (c) => c.table === "company_settings" && c.col === "company_id"
    );
    const bizEq = mockState.eqCallsByTable.find(
      (c) => c.table === "company_business_profiles" && c.col === "company_id"
    );
    const finEq = mockState.eqCallsByTable.find(
      (c) => c.table === "company_financial_profiles" && c.col === "company_id"
    );
    expect(settingsEq?.val).toBe(activeCompany);
    expect(bizEq?.val).toBe(activeCompany);
    expect(finEq?.val).toBe(activeCompany);
  });
});

describe("Stage 4.2.2 migration 0011 SQL security invariants", () => {
  it("enforces strict RLS, financial table isolation, SECURITY DEFINER triggers, and INVOKER RPC", () => {
    expect(MIGRATION_0011).toMatch(
      /ALTER TABLE public\.company_business_profiles ENABLE ROW LEVEL SECURITY;/
    );
    expect(MIGRATION_0011).toMatch(
      /ALTER TABLE public\.company_financial_profiles ENABLE ROW LEVEL SECURITY;/
    );
    expect(MIGRATION_0011).toMatch(
      /REVOKE ALL ON public\.company_financial_profiles FROM PUBLIC, anon, authenticated;/
    );
    expect(MIGRATION_0011).toMatch(
      /CREATE POLICY company_financial_profiles_select_financial_only[\s\S]*ARRAY\['owner', 'company_admin', 'finance'\]/
    );
    expect(MIGRATION_0011).toMatch(
      /CREATE OR REPLACE FUNCTION public\.save_company_quotation_profile[\s\S]*SECURITY INVOKER[\s\S]*SET search_path = ''/
    );
    expect(MIGRATION_0011).toMatch(
      /REVOKE ALL ON FUNCTION public\.save_company_quotation_profile[\s\S]*FROM PUBLIC, anon;/
    );
  });
});
