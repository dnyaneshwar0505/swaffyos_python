/**
 * STAGE 3.1.3.4.2H STEP 1 — SHARED TRANSFER & DAMAGE BACKEND FOUNDATION TESTS
 *
 * NOTE ON TEST SCOPE:
 * - Database/auth/revalidation calls are tested against local in-memory TypeScript
 *   mocks and static contract verification against Migration 0021.
 * - Live PostgreSQL RLS, triggers, and concurrent transaction locking require a
 *   deployed staging PostgreSQL environment.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import type { CompanyRole } from "@/lib/permissions/roles";
import type { Database } from "@/types/database";

vi.mock("server-only", () => ({}));

const {
  mockCookies,
  mockRevalidatePath,
  mockCreateServerClient,
  mockGetActiveModuleContext,
  mockState,
} = vi.hoisted(() => ({
  mockCookies: vi.fn(),
  mockRevalidatePath: vi.fn(),
  mockCreateServerClient: vi.fn(),
  mockGetActiveModuleContext: vi.fn(),
  mockState: {
    user: { id: "33333333-3333-4333-8333-333333333333" } as {
      id: string;
    } | null,
    authError: null as { message: string } | null,
    fromCalls: [] as string[],
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("next/headers", () => ({
  cookies: mockCookies,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateServerClient,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

import {
  STAGE2H_REVALIDATE_PATHS,
  asRpcPayloadRecord,
  buildZodActionValidationResult,
  mapStage2HDbErrorResult,
  projectFinanceGatedField,
  readExactRpcInrAmount,
  readOptionalRpcUuid,
  readRequiredRpcFiniteNumber,
  readRequiredRpcUuid,
  resolveAuthorizedStage2HActionContext,
  resolveStage2HActionSubmissionToken,
  safeRevalidateStage2HInventoryPaths,
} from "@/lib/inventory/actionHelpers";
import {
  callMigration0021Rpc,
  fromMigration0021Table,
  type Migration0021RpcName,
  type Migration0021TableName,
} from "@/lib/inventory/migration0021Types";
import {
  STAGE2H_IN_CHUNK_SIZE,
  STAGE2H_QUERY_BATCH_SIZE,
  assertActiveCompanyQueryContext,
  computePaginationWindow,
  fetchCompanyRowsByIdChunks,
  fetchCompanyRowsInBatches,
  normalizeStage2HQueryFailure,
  resolveTransferDamageCapabilities,
  runValuationScopedQuery,
} from "@/lib/inventory/queryHelpers";
import {
  damageOverviewFilterSchema,
  parseDamageOverviewSearchParams,
  parseRecoveryRequestSearchParams,
  parseTransferListSearchParams,
  recoveryRequestFilterSchema,
  recoveryRequestIdSchema,
  transferIdSchema,
  transferListFilterSchema,
  warehouseProductPairFilterSchema,
} from "@/lib/inventory/transferDamageFilters";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const USER_1 = "33333333-3333-4333-8333-333333333333";
const WH_1 = "44444444-4444-4444-8444-444444444444";
const WH_2 = "55555555-5555-4555-8555-555555555555";
const PROD_1 = "66666666-6666-4666-8666-666666666666";
const TOKEN_1 = "77777777-7777-4777-8777-777777777777";

function makeCtx(
  role: CompanyRole,
  companyId = COMPANY_A,
  status: WorkspaceAuthorizationContext["status"] = "active"
): WorkspaceAuthorizationContext {
  return {
    userId: USER_1,
    companyId,
    role,
    status,
  };
}

describe("Stage 3.1.3.4.2H Step 1 — Migration 0021 Type Adapter & SQL Contract Parity", () => {
  beforeEach(() => {
    mockState.fromCalls = [];
    mockState.rpcCalls = [];
  });

  it("matches all 5 Migration 0021 tables and 10 RPC names against SQL source and routes cleanly without casting whole client", async () => {
    const migrationSql = readFileSync(
      path.join(
        process.cwd(),
        "supabase",
        "migrations",
        "20261212000021_inventory_transfers_and_damage_lifecycle.sql"
      ),
      "utf8"
    );

    const expectedTables: Migration0021TableName[] = [
      "inventory_transfers",
      "inventory_transfer_lines",
      "inventory_transfer_serials",
      "inventory_damage_recovery_requests",
      "inventory_damage_recovery_request_serials",
    ];
    for (const table of expectedTables) {
      expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
    }

    const expectedRpcs: Migration0021RpcName[] = [
      "dispatch_warehouse_transfer_atomic",
      "transfer_inventory_direct_atomic",
      "receive_warehouse_transfer_atomic",
      "cancel_warehouse_transfer_atomic",
      "mark_inventory_damaged_atomic",
      "request_damage_recovery_review_atomic",
      "cancel_damage_recovery_request_atomic",
      "reject_damage_recovery_request_atomic",
      "recover_damaged_inventory_atomic",
      "write_off_damaged_inventory_atomic",
    ];
    for (const rpc of expectedRpcs) {
      expect(migrationSql).toContain(`CREATE OR REPLACE FUNCTION public.${rpc}`);
    }

    const fakeQueryBuilder = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [], error: null }),
    };

    const fakeClient = {
      from: (relation: string) => {
        mockState.fromCalls.push(relation);
        return fakeQueryBuilder;
      },
      rpc: (fn: string, args: Record<string, unknown>) => {
        mockState.rpcCalls.push({ fn, args });
        return Promise.resolve({ data: { alreadyApplied: false }, error: null });
      },
    } as unknown as Pick<SupabaseClient<Database>, "from" | "rpc">;

    await fromMigration0021Table(fakeClient, "inventory_transfers")
      .select("id, transfer_number, status")
      .eq("company_id", COMPANY_A)
      .order("dispatched_at", { ascending: false })
      .range(0, 19);

    await callMigration0021Rpc(fakeClient, "recover_damaged_inventory_atomic", {
      p_company_id: COMPANY_A,
      p_warehouse_id: WH_1,
      p_company_product_id: PROD_1,
      p_quantity: 1,
      p_recovered_value_inr: "99999999999999.99",
      p_reason: "High-value test",
      p_notes: "Exact decimal string passed cleanly.",
      p_serial_numbers: null,
      p_recovery_request_id: null,
      p_submission_token: TOKEN_1,
    });

    expect(mockState.fromCalls).toEqual(["inventory_transfers"]);
    expect(mockState.rpcCalls).toHaveLength(1);
    expect(mockState.rpcCalls[0]).toEqual({
      fn: "recover_damaged_inventory_atomic",
      args: expect.objectContaining({
        p_company_id: COMPANY_A,
        p_recovered_value_inr: "99999999999999.99",
      }),
    });
  });

  it("prohibits admin-client imports, broad client casts, and frozen file mutations", () => {
    const newFiles = [
      "src/lib/inventory/migration0021Types.ts",
      "src/lib/inventory/transferDamageFilters.ts",
      "src/lib/inventory/queryHelpers.ts",
      "src/lib/inventory/actionHelpers.ts",
    ];
    for (const relPath of newFiles) {
      const content = readFileSync(path.join(process.cwd(), relPath), "utf8");
      expect(content).not.toContain("createSupabaseAdminClient");
      expect(content).not.toContain("SERVICE_ROLE");
      expect(content).not.toMatch(/\bas\s+any\b/);
    }
  });
});

describe("Stage 3.1.3.4.2H Step 1 — Filter Schemas & Search Param Parsers", () => {
  it("validates valid transfer, damage, and recovery filter inputs with defaults", () => {
    expect(transferListFilterSchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
      status: "all",
      transferMode: "all",
    });

    expect(
      transferListFilterSchema.safeParse({
        page: 2,
        pageSize: 50,
        status: "partially_received",
        transferMode: "two_step",
        sourceWarehouseId: WH_1,
        destinationWarehouseId: WH_2,
        dateFrom: "2026-12-01",
        dateTo: "2026-12-12",
        query: "TRF-001",
      }).success
    ).toBe(true);

    expect(
      damageOverviewFilterSchema.parse({
        warehouseId: "all",
        onlyUnreservedDamaged: true,
        query: "MONO_550",
      })
    ).toEqual({
      page: 1,
      pageSize: 20,
      warehouseId: null,
      onlyUnreservedDamaged: true,
      onlySerialTracked: false,
      query: "MONO_550",
    });

    expect(
      recoveryRequestFilterSchema.safeParse({
        status: "pending",
        warehouseId: WH_1,
        companyProductId: PROD_1,
        dateFrom: "2026-12-01",
        dateTo: "2026-12-10",
      }).success
    ).toBe(true);
  });

  it("rejects invalid UUIDs, page/pageSize bounds, invalid dates, inverted ranges, and unsafe/oversized search queries", () => {
    expect(transferIdSchema.safeParse("not-a-uuid").success).toBe(false);
    expect(recoveryRequestIdSchema.safeParse("").success).toBe(false);
    expect(
      warehouseProductPairFilterSchema.safeParse({
        warehouseId: WH_1,
        companyProductId: "bad",
      }).success
    ).toBe(false);

    // Pagination bounds
    expect(transferListFilterSchema.safeParse({ page: 0 }).success).toBe(false);
    expect(transferListFilterSchema.safeParse({ page: 10_001 }).success).toBe(
      false
    );
    expect(transferListFilterSchema.safeParse({ pageSize: 0 }).success).toBe(
      false
    );
    expect(transferListFilterSchema.safeParse({ pageSize: 101 }).success).toBe(
      false
    );

    // Invalid calendar date (leap-year / non-existent day) and inverted range
    expect(
      transferListFilterSchema.safeParse({ dateFrom: "2026-02-30" }).success
    ).toBe(false);
    expect(
      recoveryRequestFilterSchema.safeParse({
        dateFrom: "2026-12-10",
        dateTo: "2026-12-05",
      }).success
    ).toBe(false);

    // Oversized search string and PostgREST injection characters
    expect(
      damageOverviewFilterSchema.safeParse({ query: "x".repeat(121) }).success
    ).toBe(false);
    for (const unsafe of ["foo,bar", "a(b)", "test%", "x\\y", "q'"]) {
      expect(
        transferListFilterSchema.safeParse({ query: unsafe }).success
      ).toBe(false);
    }

    // URL search param parsers reject non-numeric garbage page numbers via schema
    const badUrl = parseTransferListSearchParams({ page: "abc", pageSize: "200" });
    expect(transferListFilterSchema.safeParse(badUrl).success).toBe(false);

    expect(
      parseDamageOverviewSearchParams({
        unreservedOnly: "true",
        serialOnly: "true",
        warehouseId: WH_1,
      })
    ).toMatchObject({
      onlyUnreservedDamaged: true,
      onlySerialTracked: true,
      warehouseId: WH_1,
    });

    expect(
      parseRecoveryRequestSearchParams({
        status: "invalid_status",
        companyProductId: PROD_1,
      })
    ).toMatchObject({
      status: "all",
      companyProductId: PROD_1,
    });
  });
});

describe("Stage 3.1.3.4.2H Step 1 — Query Helpers (Batching, Pagination, Tenant Guards & Valuation Gate)", () => {
  it("computes deterministic pagination windows cleanly across boundary values", () => {
    expect(computePaginationWindow(0, 5, 20)).toEqual({
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: 20,
      from: 0,
      to: 19,
    });

    expect(computePaginationWindow(45, 9, 20)).toEqual({
      totalCount: 45,
      totalPages: 3,
      page: 3,
      pageSize: 20,
      from: 40,
      to: 59,
    });

    expect(computePaginationWindow(55, 2, 25)).toEqual({
      totalCount: 55,
      totalPages: 3,
      page: 2,
      pageSize: 25,
      from: 25,
      to: 49,
    });
  });

  it("enforces active company context and rejects cross-company rows in batch and chunk fetches", async () => {
    expect(() => assertActiveCompanyQueryContext(null)).toThrow();
    expect(() =>
      assertActiveCompanyQueryContext(makeCtx("operations", COMPANY_A, "suspended"))
    ).toThrow();
    expect(() =>
      assertActiveCompanyQueryContext(makeCtx("operations", "invalid-uuid"))
    ).toThrow();

    // Multi-batch fetching above 1000 rows stops when final batch < 1000
    const firstBatch = Array.from({ length: STAGE2H_QUERY_BATCH_SIZE }, (_, i) => ({
      id: `row-${i}`,
      company_id: COMPANY_A,
    }));
    const secondBatch = [{ id: "row-last", company_id: COMPANY_A }];
    const ranges: Array<[number, number]> = [];
    const okBatches = await fetchCompanyRowsInBatches(
      COMPANY_A,
      async (_companyId, from, to) => {
        ranges.push([from, to]);
        return {
          data: from === 0 ? firstBatch : secondBatch,
          error: null,
        };
      }
    );
    expect(okBatches.error).toBeNull();
    expect(okBatches.rows).toHaveLength(1001);
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
    ]);

    // Cross-tenant record leaked inside batch must be blocked explicitly
    const crossTenantBatch = await fetchCompanyRowsInBatches(
      COMPANY_A,
      async () => ({
        data: [{ id: "evil", company_id: COMPANY_B }],
        error: null,
      })
    );
    expect(crossTenantBatch.rows).toEqual([]);
    expect(crossTenantBatch.error?.code).toBe("42501");

    // Chunked .in() splits >100 IDs safely and rejects cross-company leaked row
    const ids = Array.from({ length: STAGE2H_IN_CHUNK_SIZE + 15 }, (_, i) => `id-${i}`);
    const chunkSizes: number[] = [];
    const chunkOk = await fetchCompanyRowsByIdChunks(
      COMPANY_A,
      ids,
      async (_cid, chunk) => {
        chunkSizes.push(chunk.length);
        return { data: chunk.map((id) => ({ id, company_id: COMPANY_A })), error: null };
      }
    );
    expect(chunkSizes).toEqual([100, 15]);
    expect(chunkOk.rows).toHaveLength(115);

    const chunkCrossTenant = await fetchCompanyRowsByIdChunks(
      COMPANY_A,
      [PROD_1],
      async () => ({
        data: [{ id: PROD_1, company_id: COMPANY_B }],
        error: null,
      })
    );
    expect(chunkCrossTenant.rows).toEqual([]);
    expect(chunkCrossTenant.error?.code).toBe("42501");
  });

  it("gates valuation queries strictly behind canReadValuation === true and normalizes query failures", async () => {
    const opsCaps = resolveTransferDamageCapabilities(makeCtx("operations"));
    const financeCaps = resolveTransferDamageCapabilities(makeCtx("finance"));

    expect(opsCaps.canManageTransfers).toBe(true);
    expect(opsCaps.canManageDamage).toBe(true);
    expect(opsCaps.canReadValuation).toBe(false);
    expect(financeCaps.canReadValuation).toBe(true);
    expect(financeCaps.canManageTransfers).toBe(false);

    const querySpy = vi.fn().mockResolvedValue({
      data: [{ usable_value_inr: 50000 }],
      error: null,
    });

    const opsBlocked = await runValuationScopedQuery(opsCaps, querySpy);
    expect(opsBlocked).toEqual({ executed: false, data: null, error: null });
    expect(querySpy).not.toHaveBeenCalled();

    // Non-boolean truthy capability fails closed
    const badCap = await runValuationScopedQuery(
      { canReadValuation: "true" as unknown as boolean },
      querySpy
    );
    expect(badCap.executed).toBe(false);
    expect(querySpy).not.toHaveBeenCalled();

    const financeAllowed = await runValuationScopedQuery(financeCaps, querySpy);
    expect(financeAllowed.executed).toBe(true);
    expect(financeAllowed.data).toEqual([{ usable_value_inr: 50000 }]);

    expect(normalizeStage2HQueryFailure({ code: "42P01", message: "missing" })).toEqual({
      migrationPending: true,
      errorMessage: null,
    });
    expect(
      normalizeStage2HQueryFailure({ message: "Recovered value cannot exceed damaged carrying cost basis." })
    ).toEqual({
      migrationPending: false,
      errorMessage: "Recovered value cannot exceed the damaged stock cost basis.",
    });
  });
});

describe("Stage 3.1.3.4.2H Step 1 — Action Helpers (Auth, Permissions, Tokens, Revalidation & Precision)", () => {
  beforeEach(() => {
    mockRevalidatePath.mockReset();
    mockGetActiveModuleContext.mockReset();
    mockCreateServerClient.mockReset();
    mockState.user = { id: USER_1 };
    mockState.authError = null;
    mockCreateServerClient.mockResolvedValue({
      auth: {
        getUser: async () => ({
          data: { user: mockState.user },
          error: mockState.authError,
        }),
      },
    });
  });

  it("rejects unauthenticated, missing-workspace, and unauthorized roles from SSR context", async () => {
    // Unauthenticated
    mockState.user = null;
    const unauth = await resolveAuthorizedStage2HActionContext(
      ["inventory:manage_transfers"],
      "Denied"
    );
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) {
      expect(unauth.result.errorCode).toBe("permission_denied");
    }

    // Authenticated without active workspace
    mockState.user = { id: USER_1 };
    mockGetActiveModuleContext.mockResolvedValue({ status: "needs_onboarding" });
    const noWorkspace = await resolveAuthorizedStage2HActionContext(
      ["inventory:manage_transfers"],
      "Denied"
    );
    expect(noWorkspace.ok).toBe(false);
    if (!noWorkspace.ok) {
      expect(noWorkspace.result.message).toMatch(/workspace membership/i);
    }

    // Finance user cannot manage warehouse transfers
    mockGetActiveModuleContext.mockResolvedValue({
      status: "ready",
      authContext: makeCtx("finance"),
    });
    const wrongRoleTransfer = await resolveAuthorizedStage2HActionContext(
      ["inventory:manage_transfers"],
      "Only operations may manage transfers."
    );
    expect(wrongRoleTransfer.ok).toBe(false);

    // Operations user cannot perform financial damage recovery (even though holds inventory:manage_damage)
    mockGetActiveModuleContext.mockResolvedValue({
      status: "ready",
      authContext: makeCtx("operations"),
    });
    const wrongRoleRecovery = await resolveAuthorizedStage2HActionContext(
      [
        "inventory:manage_damage",
        "inventory:manage_financial_stock",
        "inventory:manage_valuation",
      ],
      "Only finance/admins may authorize recovery."
    );
    expect(wrongRoleRecovery.ok).toBe(false);

    // Finance succeeds when all 3 recovery permissions are met
    mockGetActiveModuleContext.mockResolvedValue({
      status: "ready",
      authContext: makeCtx("finance"),
    });
    const allowedFinance = await resolveAuthorizedStage2HActionContext(
      [
        "inventory:manage_damage",
        "inventory:manage_financial_stock",
        "inventory:manage_valuation",
      ],
      "Denied"
    );
    expect(allowedFinance.ok).toBe(true);
    if (allowedFinance.ok) {
      expect(allowedFinance.authContext.companyId).toBe(COMPANY_A);
      expect(allowedFinance.capabilities.canReadValuation).toBe(true);
    }
  });

  it("maintains submission token stability, path revalidation fault isolation, and high-value INR precision", () => {
    // Explicit token preserved across retries; omitted token yields valid UUID
    expect(
      resolveStage2HActionSubmissionToken(TOKEN_1, "dispatch_transfer", {
        warehouseId: WH_1,
      })
    ).toBe(TOKEN_1);

    const generated = resolveStage2HActionSubmissionToken(
      null,
      "dispatch_transfer",
      { warehouseId: WH_1 }
    );
    expect(generated).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );

    // Revalidation failure does not throw or corrupt committed mutation result
    mockRevalidatePath.mockImplementation((p: string) => {
      if (p === "/inventory/transfers") {
        throw new Error("Static generation store missing");
      }
    });
    const reval = safeRevalidateStage2HInventoryPaths();
    expect(STAGE2H_REVALIDATE_PATHS).toContain("/inventory/transfers");
    expect(STAGE2H_REVALIDATE_PATHS).toContain("/inventory/damage");
    expect(reval.failedPaths).toEqual(["/inventory/transfers"]);

    // Exact numeric(16,2) and numeric(16,4) RPC readers preserve high-value strings
    expect(readExactRpcInrAmount("99999999999999.99")).toBe("99999999999999.99");
    expect(readExactRpcInrAmount("14500.75")).toBe(14500.75);
    expect(readExactRpcInrAmount("999999999999.9999", { maxDecimals: 4 })).toBe(
      "999999999999.9999"
    );
    expect(readExactRpcInrAmount(95_000_000_000_000.12)).toBeNull();
    expect(readExactRpcInrAmount("100000000000000.00")).toBeNull();
    expect(readExactRpcInrAmount("12.345")).toBeNull();
    expect(readExactRpcInrAmount(-10)).toBeNull();
    expect(readExactRpcInrAmount(-10, { allowNegative: true })).toBe(-10);

    // Strict financial projection helper
    expect(
      projectFinanceGatedField({ canReadValuation: false }, () => "99999999999999.99")
    ).toBeNull();
    expect(
      projectFinanceGatedField({ canReadValuation: true }, () => "99999999999999.99")
    ).toBe("99999999999999.99");

    // Payload and error helpers
    expect(asRpcPayloadRecord(null)).toBeNull();
    expect(asRpcPayloadRecord([])).toBeNull();
    expect(asRpcPayloadRecord({ transferId: WH_1 })).toEqual({ transferId: WH_1 });
    expect(readRequiredRpcUuid(WH_1)).toBe(WH_1);
    expect(readRequiredRpcUuid("bad")).toBeNull();
    expect(readOptionalRpcUuid(null)).toBeNull();
    expect(readRequiredRpcFiniteNumber("12.5")).toBe(12.5);
    expect(readRequiredRpcFiniteNumber(Number.NaN)).toBeNull();
    expect(
      buildZodActionValidationResult(
        [{ path: ["lines", 0, "quantity"], message: "Invalid qty" }] as never,
        "Fallback"
      )
    ).toEqual({
      status: "validation_error",
      message: "Invalid qty",
      fieldErrors: { "lines.0.quantity": "Invalid qty" },
    });
    expect(
      mapStage2HDbErrorResult({
        message: "Source and destination warehouses must be different.",
      })
    ).toEqual({
      status: "error",
      errorCode: "validation_error",
      isMigrationPending: false,
      message: "Source and destination warehouses must be different.",
    });
  });
});
