import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "11111111-1111-4111-8111-111111111111", email: "ops@solar.in" },
    role: "operations" as string,
    status: "active" as "active" | "suspended",
    companyId: "22222222-2222-4222-8222-222222222222",
    queriedTables: [] as string[],
    companyProductsRows: [] as Array<Record<string, unknown>>,
    companyCostRows: [] as Array<Record<string, unknown>>,
    sharedProductsRows: [] as Array<Record<string, unknown>>,
    supplierRows: [] as Array<Record<string, unknown>>,
    skuConflictRow: null as { id: string } | null,
    supplierLookupRow: {
      id: "55555555-5555-4555-8555-555555555555",
      is_archived: false,
    } as { id: string; is_archived: boolean } | null,
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    rpcError: null as { message: string } | null,
    insertedProducts: [] as Array<Record<string, unknown>>,
    upsertedCosts: [] as Array<Record<string, unknown>>,
    updatedProducts: [] as Array<Record<string, unknown>>,
    insertedSuppliers: [] as Array<Record<string, unknown>>,
    updatedSuppliers: [] as Array<Record<string, unknown>>,
    updateProductReturnRow: {
      id: "33333333-3333-4333-8333-333333333333",
      preferred_supplier_id: null,
    } as Record<string, unknown> | null,
    updateSupplierReturnRow: {
      id: "55555555-5555-4555-8555-555555555555",
    } as { id: string } | null,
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
        name: "Swaffy Product Test Co",
        businessType: "both",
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
      const returnedId =
        typeof args.p_product_id === "string"
          ? args.p_product_id
          : "33333333-3333-4333-8333-333333333333";
      return { data: returnedId, error: null };
    },
    from(table: string) {
      mockState.queriedTables.push(table);

      if (table === "company_products") {
        let eqFilters: Array<[string, unknown]> = [];
        let inFilters: Array<[string, unknown[]]> = [];
        let neqId: string | null = null;
        let ilikeSku: string | null = null;

        const builder = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return builder;
          },
          in(col: string, vals: unknown[]) {
            inFilters.push([col, vals]);
            return builder;
          },
          neq(col: string, val: unknown) {
            if (col === "id") neqId = String(val);
            return builder;
          },
          ilike(col: string, val: unknown) {
            if (col === "sku") ilikeSku = String(val).toLowerCase();
            return builder;
          },
          not() {
            return builder;
          },
          order() {
            return builder;
          },
          limit() {
            return builder;
          },
          async maybeSingle() {
            if (ilikeSku !== null) {
              if (neqId && mockState.skuConflictRow?.id === neqId) {
                return { data: null, error: null };
              }
              return { data: mockState.skuConflictRow, error: null };
            }
            const idFilter = eqFilters.find(([c]) => c === "id")?.[1];
            const compFilter = eqFilters.find(([c]) => c === "company_id")?.[1];
            const matched = mockState.companyProductsRows.find(
              (r) =>
                (!idFilter || r.id === idFilter) &&
                (!compFilter || r.company_id === compFilter)
            );
            return { data: matched ?? null, error: null };
          },
          insert(payload: Record<string, unknown>) {
            mockState.insertedProducts.push(payload);
            return {
              select() {
                return {
                  single: async () => ({
                    data: { id: "33333333-3333-4333-8333-333333333333" },
                    error: null,
                  }),
                };
              },
            };
          },
          update(payload: Record<string, unknown>) {
            mockState.updatedProducts.push(payload);
            return {
              eq() {
                return {
                  eq() {
                    return {
                      select() {
                        return {
                          maybeSingle: async () => ({
                            data: mockState.updateProductReturnRow,
                            error: null,
                          }),
                        };
                      },
                    };
                  },
                };
              },
            };
          },
          then(
            resolve: (v: {
              data: Array<Record<string, unknown>>;
              error: null;
            }) => unknown
          ) {
            let rows = [...mockState.companyProductsRows];
            for (const [col, val] of eqFilters) {
              rows = rows.filter((r) => r[col] === val);
            }
            for (const [col, vals] of inFilters) {
              rows = rows.filter((r) => vals.includes(r[col]));
            }
            eqFilters = [];
            inFilters = [];
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return builder;
      }

      if (table === "company_product_costs") {
        const eqFilters: Array<[string, unknown]> = [];
        const builder = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return builder;
          },
          in() {
            return builder;
          },
          async maybeSingle() {
            const prodId = eqFilters.find(([c]) => c === "company_product_id")?.[1];
            const matched = mockState.companyCostRows.find(
              (r) => !prodId || r.company_product_id === prodId
            );
            return { data: matched ?? null, error: null };
          },
          upsert: async (payload: Record<string, unknown>) => {
            mockState.upsertedCosts.push(payload);
            return { error: null };
          },
          then(
            resolve: (v: {
              data: Array<Record<string, unknown>>;
              error: null;
            }) => unknown
          ) {
            return Promise.resolve({
              data: mockState.companyCostRows,
              error: null,
            }).then(resolve);
          },
        };
        return builder;
      }

      if (table === "suppliers") {
        let eqFilters: Array<[string, unknown]> = [];
        const builder = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return builder;
          },
          in() {
            return builder;
          },
          order() {
            return builder;
          },
          async maybeSingle() {
            const compFilter = eqFilters.find(([c]) => c === "company_id")?.[1];
            const idFilter = eqFilters.find(([c]) => c === "id")?.[1];
            if (
              mockState.supplierLookupRow &&
              (!idFilter || mockState.supplierLookupRow.id === idFilter) &&
              compFilter === mockState.companyId
            ) {
              return { data: mockState.supplierLookupRow, error: null };
            }
            const matched = mockState.supplierRows.find(
              (s) =>
                (!idFilter || s.id === idFilter) &&
                (!compFilter || s.company_id === compFilter)
            );
            return { data: matched ?? null, error: null };
          },
          insert(payload: Record<string, unknown>) {
            mockState.insertedSuppliers.push(payload);
            return {
              select() {
                return {
                  single: async () => ({
                    data: { id: "55555555-5555-4555-8555-555555555555" },
                    error: null,
                  }),
                };
              },
            };
          },
          update(payload: Record<string, unknown>) {
            mockState.updatedSuppliers.push(payload);
            return {
              eq() {
                return {
                  eq() {
                    return {
                      select() {
                        return {
                          maybeSingle: async () => ({
                            data: mockState.updateSupplierReturnRow,
                            error: null,
                          }),
                        };
                      },
                    };
                  },
                };
              },
            };
          },
          then(
            resolve: (v: {
              data: Array<Record<string, unknown>>;
              error: null;
            }) => unknown
          ) {
            let rows = [...mockState.supplierRows];
            for (const [col, val] of eqFilters) {
              rows = rows.filter((r) => r[col] === val);
            }
            eqFilters = [];
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return builder;
      }

      if (table === "shared_products") {
        let eqFilters: Array<[string, unknown]> = [];
        const builder = {
          select() {
            return builder;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return builder;
          },
          order() {
            return builder;
          },
          async maybeSingle() {
            const idFilter = eqFilters.find(([c]) => c === "id")?.[1];
            const matched = mockState.sharedProductsRows.find(
              (r) => r.id === idFilter && r.is_active === true
            );
            return { data: matched ?? null, error: null };
          },
          then(
            resolve: (v: {
              data: Array<Record<string, unknown>>;
              error: null;
            }) => unknown
          ) {
            let rows = [...mockState.sharedProductsRows];
            for (const [col, val] of eqFilters) {
              rows = rows.filter((r) => r[col] === val);
            }
            eqFilters = [];
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return builder;
      }

      throw new Error(`Unexpected mocked table: ${table}`);
    },
  })),
}));

import { isProtectedRoute } from "@/lib/auth/redirect";
import { hasPermission } from "@/lib/permissions";
import { COMPANY_ROLES } from "@/lib/permissions/roles";
import {
  archiveCompanyProductAction,
  archiveSupplierAction,
  cloneSharedProductToCompanyAction,
  createCompanyProductAction,
  createSupplierAction,
  updateCompanyProductAction,
  updateCompanyProductPricingAction,
  updateSupplierAction,
} from "@/lib/products/actions";
import {
  buildQuotationLineItemTemplate,
  computeConfidentialCostMetrics,
  computePublicPricingSummary,
  isProductSelectableForQuotation,
} from "@/lib/products/pricing";
import {
  getCompanyProductDetail,
  listCompanyProducts,
  listSharedCatalogueProducts,
} from "@/lib/products/queries";
import {
  companyProductFormSchema,
  supplierFormSchema,
  validateSpecificationsForCategory,
} from "@/schemas/products";

const MIGRATION_0010 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261209000010_products_pricing_suppliers.sql"
  ),
  "utf8"
);

const SUPPLIER_UUID = "55555555-5555-4555-8555-555555555555";
const PRODUCT_UUID = "33333333-3333-4333-8333-333333333333";
const SHARED_UUID = "66666666-6666-4666-8666-666666666666";

describe("Stage 4.1 migration 0010 schema, RLS invariants, and routes", () => {
  it("defines normalized tables, composite FKs, active SKU index, and strict RLS", () => {
    for (const identifier of [
      "public.shared_products",
      "public.suppliers",
      "public.company_products",
      "public.company_product_costs",
      "company_products_company_active_sku_unique_idx",
      "suppliers_company_active_name_unique_idx",
      "FOREIGN KEY (company_id, preferred_supplier_id)",
      "FOREIGN KEY (company_id, company_product_id)",
      "GRANT SELECT ON public.shared_products TO authenticated;",
      "company_product_costs_select_financial_only",
      "private.guard_company_product_write()",
      "private.is_valid_media_url(image_url)",
      "NEW.id IS DISTINCT FROM OLD.id",
      "NEW.created_at IS DISTINCT FROM OLD.created_at",
      "NEW.updated_by := auth.uid()",
      "OR NEW.currency_code IS DISTINCT FROM OLD.currency_code",
      "NEW.price_updated_at := OLD.price_updated_at",
      "NEW.last_cost_updated_at := OLD.last_cost_updated_at",
      "Archived suppliers cannot be newly linked to products.",
      "Inactive or unknown shared catalogue products cannot be linked.",
      "SECURITY INVOKER",
      "public.create_company_product_with_cost",
      "public.update_company_product_with_cost",
      "public.update_company_product_pricing_with_cost",
    ]) {
      expect(MIGRATION_0010).toContain(identifier);
    }

    // Discounted selling floor & zero selling price checks at DB level
    expect(MIGRATION_0010).toContain("min_selling_price_inr <= selling_price_inr");
    expect(MIGRATION_0010).toContain("1.0 - (default_discount_pct / 100.0)");

    // Shared products must NEVER grant write privileges to authenticated or anon,
    // and must restrict active-member SELECT away from non-product roles like service
    expect(MIGRATION_0010).not.toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON public.shared_products"
    );
    expect(MIGRATION_0010).toContain(
      "REVOKE ALL ON public.shared_products FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0010).toContain(
      "cm.status = 'active'\n        AND cm.role IN ("
    );

    // Unsafe image_url length-only checks must be replaced
    expect(MIGRATION_0010).not.toContain("shared_products_image_url_length_chk");
    expect(MIGRATION_0010).not.toContain("company_products_image_url_length_chk");

    expect(isProtectedRoute("/products")).toBe(true);
    expect(isProtectedRoute("/products/new")).toBe(true);
    expect(isProtectedRoute("/suppliers")).toBe(true);
    expect(isProtectedRoute("/suppliers/new")).toBe(true);
  });

  it("enforces role permissions separating catalogue reading, product management, cost visibility, and supplier access", () => {
    const readRoles = new Set([
      "owner",
      "company_admin",
      "operations",
      "finance",
      "sales_manager",
      "sales_executive",
      "surveyor",
      "project_manager",
    ]);
    const manageRoles = new Set(["owner", "company_admin", "operations"]);
    const costRoles = new Set(["owner", "company_admin", "operations", "finance"]);
    const supplierManageRoles = new Set(["owner", "company_admin", "operations"]);

    for (const role of COMPANY_ROLES) {
      expect(hasPermission(role, "products:read")).toBe(readRoles.has(role));
      expect(hasPermission(role, "products:manage")).toBe(manageRoles.has(role));
      expect(hasPermission(role, "products:view_cost")).toBe(costRoles.has(role));
      expect(hasPermission(role, "products:manage_pricing")).toBe(
        costRoles.has(role)
      );
      expect(hasPermission(role, "suppliers:read")).toBe(costRoles.has(role));
      expect(hasPermission(role, "suppliers:manage")).toBe(
        supplierManageRoles.has(role)
      );
    }
  });
});

describe("Stage 4.1 pricing math, margin vs markup distinction, and category specs", () => {
  it("computes margin % (of selling price) vs markup % (of cost) cleanly without confusing them", () => {
    const pub = computePublicPricingSummary({
      sellingPriceInr: 20000,
      gstRatePct: 12,
      defaultDiscountPct: 10,
      minSellingPriceInr: 17000,
    });
    expect(pub.discountedSellingPriceInr).toBe(18000);
    expect(pub.gstAmountInr).toBe(2160);
    expect(pub.customerTotalInclGstInr).toBe(20160);
    expect(pub.discountViolatesFloor).toBe(false);

    // Purchase cost ₹15,000, List selling ₹20,000 -> profit ₹5,000 -> Margin = 25%, Markup = 33.33%
    const cost = computeConfidentialCostMetrics({
      purchaseCostInr: 15000,
      sellingPriceInr: 20000,
      defaultDiscountPct: 10,
    });
    expect(cost.grossProfitInr).toBe(5000);
    expect(cost.grossMarginPct).toBe(25);
    expect(cost.markupPct).toBe(33.33);
    expect(cost.discountedGrossProfitInr).toBe(3000);

    // Zero cost / zero selling avoid division by zero
    const zeroCost = computeConfidentialCostMetrics({
      purchaseCostInr: 0,
      sellingPriceInr: 0,
      defaultDiscountPct: 0,
    });
    expect(zeroCost.grossMarginPct).toBeNull();
    expect(zeroCost.markupPct).toBeNull();
  });

  it("blocks archived or unavailable products from quotation selection and builds immutable snapshots", () => {
    expect(
      isProductSelectableForQuotation({ isArchived: false, isAvailable: true })
    ).toBe(true);
    expect(
      isProductSelectableForQuotation({ isArchived: true, isAvailable: true })
    ).toBe(false);
    expect(
      isProductSelectableForQuotation({ isArchived: false, isAvailable: false })
    ).toBe(false);

    const snapshot = buildQuotationLineItemTemplate({
      id: PRODUCT_UUID,
      sharedProductId: null,
      sku: "PAN-550",
      name: "550W Solar Module",
      category: "solar_panel",
      productType: "equipment",
      brand: "TestBrand",
      modelNumber: "TB-550",
      description: "High efficiency module",
      unitOfMeasure: "panel",
      segmentCompatibility: "both",
      specifications: { ratedWattageW: 550 },
      sellingPriceInr: 16500,
      gstRatePct: 12,
      defaultDiscountPct: 0,
      currencyCode: "INR",
    });
    expect(snapshot.unitPriceExGstInr).toBe(16500);
    expect(snapshot.specifications).toEqual({ ratedWattageW: 550 });
  });

  it("validates category-specific specs and rejects invalid specs, prices, GST, and GSTIN", () => {
    expect(
      validateSpecificationsForCategory("solar_panel", {
        ratedWattageW: 550,
        efficiencyPct: 21.4,
      }).ok
    ).toBe(true);

    // Reject inverter field on a solar panel
    expect(
      validateSpecificationsForCategory("solar_panel", {
        ratedCapacityKw: 5,
      }).ok
    ).toBe(false);

    // Reject unrealistic panel wattage
    expect(
      validateSpecificationsForCategory("solar_panel", {
        ratedWattageW: 5,
      }).ok
    ).toBe(false);

    // Reject decimal MPPT count on inverter
    expect(
      validateSpecificationsForCategory("on_grid_inverter", {
        ratedCapacityKw: 5,
        mpptCount: 2.5,
      }).ok
    ).toBe(false);

    // Reject negative purchase cost, GST > 28%, and discount breaching min floor
    expect(
      companyProductFormSchema.safeParse({
        name: "5 kW Inverter",
        category: "on_grid_inverter",
        sellingPriceInr: 40000,
        gstRatePct: 35,
      }).success
    ).toBe(false);

    expect(
      companyProductFormSchema.safeParse({
        name: "5 kW Inverter",
        category: "on_grid_inverter",
        sellingPriceInr: 40000,
        gstRatePct: 18,
        purchaseCostInr: -100,
      }).success
    ).toBe(false);

    expect(
      companyProductFormSchema.safeParse({
        name: "5 kW Inverter",
        category: "on_grid_inverter",
        sellingPriceInr: 40000,
        gstRatePct: 18,
        defaultDiscountPct: 25,
        minSellingPriceInr: 35000, // 40k * 0.75 = 30k < 35k floor
      }).success
    ).toBe(false);

    expect(
      supplierFormSchema.safeParse({
        supplierName: "Sun Distributors",
        gstin: "INVALID-15-CHARS",
      }).success
    ).toBe(false);

    expect(
      supplierFormSchema.safeParse({
        supplierName: "Sun Distributors",
        gstin: "99INVALIDGSTIN1",
      }).success
    ).toBe(false);

    // Reject unsafe image URLs & zero selling price paired with non-zero floor
    expect(
      companyProductFormSchema.safeParse({
        name: "Unsafe Image Product",
        category: "solar_panel",
        sellingPriceInr: 15000,
        gstRatePct: 12,
        imageUrl: "javascript:alert(1)",
      }).success
    ).toBe(false);

    expect(
      companyProductFormSchema.safeParse({
        name: "Zero Price With Floor",
        category: "solar_panel",
        sellingPriceInr: 0,
        minSellingPriceInr: 500,
        gstRatePct: 12,
      }).success
    ).toBe(false);

    const floorViolated = computePublicPricingSummary({
      sellingPriceInr: 0,
      gstRatePct: 12,
      defaultDiscountPct: 0,
      minSellingPriceInr: 500,
    });
    expect(floorViolated.discountViolatesFloor).toBe(true);
  });
});

describe("Stage 4.1 actions & queries isolation, CRUD, search/filtering, and permissions (mocked DB)", () => {
  beforeEach(() => {
    mockRevalidatePath.mockClear();
    mockState.role = "operations";
    mockState.status = "active";
    mockState.queriedTables = [];
    mockState.companyProductsRows = [];
    mockState.companyCostRows = [];
    mockState.sharedProductsRows = [];
    mockState.supplierRows = [];
    mockState.skuConflictRow = null;
    mockState.supplierLookupRow = { id: SUPPLIER_UUID, is_archived: false };
    mockState.rpcCalls = [];
    mockState.rpcError = null;
    mockState.insertedProducts = [];
    mockState.upsertedCosts = [];
    mockState.updatedProducts = [];
    mockState.insertedSuppliers = [];
    mockState.updatedSuppliers = [];
    mockState.updateProductReturnRow = {
      id: PRODUCT_UUID,
      preferred_supplier_id: null,
    };
    mockState.updateSupplierReturnRow = { id: SUPPLIER_UUID };
  });

  it("creates, updates, archives company products and prevents duplicate SKUs and cross-company/archived suppliers", async () => {
    const validInput = {
      name: "Mono PERC 550W",
      sku: "PAN-550-01",
      category: "solar_panel" as const,
      productType: "equipment" as const,
      unitOfMeasure: "panel" as const,
      segmentCompatibility: "both" as const,
      preferredSupplierId: SUPPLIER_UUID,
      isAvailable: true,
      currencyCode: "INR" as const,
      sellingPriceInr: 18000,
      gstRatePct: 12,
      defaultDiscountPct: 0,
      purchaseCostInr: 14500,
      specifications: { ratedWattageW: 550, efficiencyPct: 21.5 },
    };

    const created = await createCompanyProductAction(validInput);
    expect(created.status).toBe("ok");
    expect(mockState.rpcCalls).toHaveLength(1);
    expect(mockState.rpcCalls[0]?.fn).toBe("create_company_product_with_cost");
    expect(mockState.rpcCalls[0]?.args.p_company_id).toBe(mockState.companyId);
    expect(mockState.rpcCalls[0]?.args.p_write_cost).toBe(true);
    expect(mockState.rpcCalls[0]?.args.p_purchase_cost_inr).toBe(14500);

    // Duplicate SKU rejected
    mockState.skuConflictRow = { id: "other-id" };
    const dupSku = await createCompanyProductAction(validInput);
    expect(dupSku.status).toBe("validation_error");

    // Cross-company or non-existent supplier rejected
    mockState.skuConflictRow = null;
    mockState.supplierLookupRow = null;
    const crossSupplier = await createCompanyProductAction(validInput);
    expect(crossSupplier.status).toBe("error");
    expect(crossSupplier.message).toContain("not found");

    // Newly assigning archived supplier rejected
    mockState.supplierLookupRow = { id: SUPPLIER_UUID, is_archived: true };
    const archivedSupplier = await createCompanyProductAction(validInput);
    expect(archivedSupplier.status).toBe("error");
    expect(archivedSupplier.message).toContain("Archived");

    // Atomic RPC failure must not leave partial direct-table writes
    mockState.supplierLookupRow = { id: SUPPLIER_UUID, is_archived: false };
    mockState.rpcError = {
      message: "new row violates row-level security policy",
    };
    const atomicFailure = await createCompanyProductAction(validInput);
    expect(atomicFailure.status).toBe("error");
    expect(mockState.insertedProducts).toHaveLength(0);
    expect(mockState.upsertedCosts).toHaveLength(0);

    // Edit & Archive product
    mockState.rpcError = null;
    mockState.rpcCalls = [];
    mockState.companyProductsRows = [
      { id: PRODUCT_UUID, company_id: mockState.companyId, preferred_supplier_id: null },
    ];
    const updated = await updateCompanyProductAction(PRODUCT_UUID, validInput);
    expect(updated.status).toBe("ok");
    expect(mockState.rpcCalls[0]?.fn).toBe("update_company_product_with_cost");

    const archived = await archiveCompanyProductAction(PRODUCT_UUID, true);
    expect(archived.status).toBe("ok");
    expect(mockState.updatedProducts.some((u) => u.is_archived === true)).toBe(
      true
    );
  });

  it("allows cloning active shared catalogue product atomically and rejects inactive shared items", async () => {
    mockState.sharedProductsRows = [
      {
        id: SHARED_UUID,
        catalog_code: "SYS-INV-5KW",
        name: "5 kW 1P On-Grid Inverter",
        category: "on_grid_inverter",
        product_type: "equipment",
        brand: "GenericSys",
        model_number: "GS-5000",
        description: "Standard inverter template",
        unit_of_measure: "unit",
        segment_compatibility: "residential",
        image_url: null,
        specifications: { ratedCapacityKw: 5, phase: "single_phase" },
        is_active: true,
      },
    ];

    const res = await cloneSharedProductToCompanyAction({
      sharedProductId: SHARED_UUID,
      sku: "MY-INV-5K",
      sellingPriceInr: 42000,
      purchaseCostInr: 34000,
      gstRatePct: 12,
    });
    expect(res.status).toBe("ok");
    expect(mockState.rpcCalls).toHaveLength(1);
    expect(mockState.rpcCalls[0]?.fn).toBe("create_company_product_with_cost");
    expect(mockState.rpcCalls[0]?.args.p_shared_product_id).toBe(SHARED_UUID);
    expect(mockState.rpcCalls[0]?.args.p_purchase_cost_inr).toBe(34000);

    // Inactive shared product must be rejected cleanly
    mockState.sharedProductsRows = [
      { ...mockState.sharedProductsRows[0]!, is_active: false },
    ];
    const inactiveClone = await cloneSharedProductToCompanyAction({
      sharedProductId: SHARED_UUID,
      sellingPriceInr: 42000,
      gstRatePct: 12,
    });
    expect(inactiveClone.status).toBe("error");
    expect(mockState.rpcCalls).toHaveLength(1);
  });

  it("hides purchase costs, margins, and suppliers from sales roles even in server queries", async () => {
    mockState.companyProductsRows = [
      {
        id: PRODUCT_UUID,
        company_id: mockState.companyId,
        shared_product_id: null,
        preferred_supplier_id: SUPPLIER_UUID,
        name: "550W Solar Module",
        sku: "PAN-550",
        category: "solar_panel",
        product_type: "equipment",
        brand: "SunCo",
        model_number: "SC-550",
        description: null,
        unit_of_measure: "panel",
        segment_compatibility: "both",
        image_url: null,
        specifications: { ratedWattageW: 550 },
        is_available: true,
        is_archived: false,
        currency_code: "INR",
        selling_price_inr: 18000,
        gst_rate_pct: 12,
        default_discount_pct: 0,
        min_selling_price_inr: null,
        price_updated_at: null,
        created_by: mockState.user.id,
        updated_by: null,
        created_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:00:00Z",
      },
    ];
    mockState.companyCostRows = [
      {
        company_product_id: PRODUCT_UUID,
        company_id: mockState.companyId,
        purchase_cost_inr: 14000,
        internal_pricing_notes: "Confidential dealer rebate",
        last_cost_updated_at: "2026-12-09T10:00:00Z",
      },
    ];

    const salesContext = {
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: "sales_executive" as const,
      status: "active" as const,
    };

    const listRes = await listCompanyProducts(salesContext);
    expect(listRes.canViewCost).toBe(false);
    expect(listRes.products[0]?.costMetrics).toBeNull();
    expect(listRes.products[0]?.supplierName).toBeNull();
    expect(mockState.queriedTables).not.toContain("company_product_costs");
    expect(mockState.queriedTables).not.toContain("suppliers");

    const detailRes = await getCompanyProductDetail(salesContext, PRODUCT_UUID);
    expect(detailRes?.costMetrics).toBeNull();
    expect(detailRes?.linkedSupplier).toBeNull();

    // Now finance inspects the same product and receives confidential cost + supplier
    mockState.queriedTables = [];
    const financeContext = {
      ...salesContext,
      role: "finance" as const,
    };
    const financeDetail = await getCompanyProductDetail(
      financeContext,
      PRODUCT_UUID
    );
    expect(financeDetail?.costMetrics?.purchaseCostInr).toBe(14000);
    expect(financeDetail?.costMetrics?.grossProfitInr).toBe(4000);
  });

  it("blocks unauthorized roles from product, pricing, and supplier mutations and handles supplier CRUD", async () => {
    mockState.role = "sales_executive";
    const salesPricingRes = await updateCompanyProductPricingAction({
      productId: PRODUCT_UUID,
      sellingPriceInr: 19000,
      gstRatePct: 12,
      defaultDiscountPct: 0,
    });
    expect(salesPricingRes.status).toBe("error");

    mockState.role = "service";
    const serviceSupplierRes = await createSupplierAction({
      supplierName: "Unauthorized Vendor",
    });
    expect(serviceSupplierRes.status).toBe("error");

    mockState.role = "finance";
    const financePricingRes = await updateCompanyProductPricingAction({
      productId: PRODUCT_UUID,
      sellingPriceInr: 19500,
      gstRatePct: 12,
      defaultDiscountPct: 0,
      purchaseCostInr: 15000,
    });
    expect(financePricingRes.status).toBe("ok");
    expect(mockState.rpcCalls.at(-1)?.fn).toBe(
      "update_company_product_pricing_with_cost"
    );
    expect(mockState.rpcCalls.at(-1)?.args.p_write_cost).toBe(true);

    const financeSellOnlyRes = await updateCompanyProductPricingAction({
      productId: PRODUCT_UUID,
      sellingPriceInr: 21000,
      gstRatePct: 12,
      defaultDiscountPct: 5,
    });
    expect(financeSellOnlyRes.status).toBe("ok");
    expect(mockState.rpcCalls.at(-1)?.args.p_write_cost).toBe(false);

    mockState.role = "operations";
    const supCreate = await createSupplierAction({
      supplierName: "Apex Solar Distributors",
      gstin: "27ABCDE1234F1Z5",
      phone: "+919876543210",
    });
    expect(supCreate.status).toBe("ok");
    const supUpdate = await updateSupplierAction(SUPPLIER_UUID, {
      supplierName: "Apex Solar Distributors LLP",
    });
    expect(supUpdate.status).toBe("ok");
    const supArchive = await archiveSupplierAction(SUPPLIER_UUID, true);
    expect(supArchive.status).toBe("ok");
  });

  it("supports search and filtering across category, segment compatibility, and archive status", async () => {
    mockState.companyProductsRows = [
      {
        id: "p1",
        company_id: mockState.companyId,
        shared_product_id: null,
        preferred_supplier_id: null,
        name: "Alpha Residential 5kW Inverter",
        sku: "INV-5K",
        category: "on_grid_inverter",
        product_type: "equipment",
        brand: "Alpha",
        model_number: "A5",
        description: null,
        unit_of_measure: "unit",
        segment_compatibility: "residential",
        image_url: null,
        specifications: {},
        is_available: true,
        is_archived: false,
        currency_code: "INR",
        selling_price_inr: 45000,
        gst_rate_pct: 12,
        default_discount_pct: 0,
        min_selling_price_inr: null,
        price_updated_at: null,
        created_by: mockState.user.id,
        updated_by: null,
        created_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:00:00Z",
      },
      {
        id: "p2",
        company_id: mockState.companyId,
        shared_product_id: null,
        preferred_supplier_id: null,
        name: "Universal 550W Panel",
        sku: "PAN-550",
        category: "solar_panel",
        product_type: "equipment",
        brand: "SunCo",
        model_number: "S550",
        description: null,
        unit_of_measure: "panel",
        segment_compatibility: "both",
        image_url: null,
        specifications: {},
        is_available: true,
        is_archived: true,
        currency_code: "INR",
        selling_price_inr: 17000,
        gst_rate_pct: 12,
        default_discount_pct: 0,
        min_selling_price_inr: null,
        price_updated_at: null,
        created_by: mockState.user.id,
        updated_by: null,
        created_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:00:00Z",
      },
    ];
    mockState.sharedProductsRows = [
      {
        id: SHARED_UUID,
        catalog_code: "SYS-CABLE-4MM",
        name: "4 sq.mm. DC Solar Cable",
        category: "dc_cable",
        product_type: "electrical_component",
        brand: null,
        model_number: null,
        description: null,
        unit_of_measure: "meter",
        segment_compatibility: "both",
        image_url: null,
        specifications: { crossSectionSqMm: 4 },
        is_active: true,
      },
    ];

    const opsContext = {
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: "operations" as const,
      status: "active" as const,
    };

    const resFiltered = await listCompanyProducts(opsContext, {
      segment: "residential",
      status: "all",
      query: "SunCo",
    });
    expect(resFiltered.products).toHaveLength(1);
    expect(resFiltered.products[0]?.product.id).toBe("p2");

    const sharedFiltered = await listSharedCatalogueProducts(opsContext, {
      query: "DC Solar",
      category: "dc_cable",
    });
    expect(sharedFiltered.items).toHaveLength(1);
    expect(sharedFiltered.items[0]?.sharedProduct.catalog_code).toBe(
      "SYS-CABLE-4MM"
    );
  });
});
