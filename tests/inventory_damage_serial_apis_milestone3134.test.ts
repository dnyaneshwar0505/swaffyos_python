import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ROLES,
  ROLE_PERMISSIONS,
  type CompanyRole,
} from "@/lib/permissions";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";

vi.mock("server-only", () => ({}));

const { mockState, mockCreateServerClient, mockGetActiveModuleContext } =
  vi.hoisted(() => ({
    mockState: {
      user: { id: "33333333-3333-4333-8333-333333333333", email: "ops@swaffy.in" } as {
        id: string;
        email: string;
      } | null,
      authError: null as { message: string } | null,
      moduleContextStatus: "ready" as "ready" | "needs_onboarding" | "error",
      authContext: {
        userId: "33333333-3333-4333-8333-333333333333",
        companyId: "11111111-1111-4111-8111-111111111111",
        role: "operations" as CompanyRole,
        status: "active" as WorkspaceAuthorizationContext["status"],
      },
      throwAuth: false,
      throwDbError: false,
      schemaPendingError: false,
    },
    mockCreateServerClient: vi.fn(),
    mockGetActiveModuleContext: vi.fn(),
  }));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateServerClient,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

import { GET as getDamagedSerialsRoute } from "@/app/api/inventory/damage/damaged-serials/route";
import { GET as getUsableSerialsRoute } from "@/app/api/inventory/damage/usable-serials/route";

const IDS = {
  companyA: "11111111-1111-4111-8111-111111111111",
  companyB: "22222222-2222-4222-8222-222222222222",
  user: "33333333-3333-4333-8333-333333333333",
  whActiveA: "44444444-4444-4444-8444-444444444444",
  whInactiveA: "44444444-4444-4444-8444-444444444445",
  whOtherB: "44444444-4444-4444-8444-444444444446",
  prodTrackedA: "55555555-5555-4555-8555-555555555555",
  prodUntrackedA: "55555555-5555-4555-8555-555555555556",
  prodArchivedA: "55555555-5555-4555-8555-555555555557",
  prodOtherB: "55555555-5555-4555-8555-555555555558",
  reqPendingA: "66666666-6666-4666-8666-666666666666",
};

const TABLE_SCHEMAS: Record<string, ReadonlySet<string>> = {
  warehouses: new Set(["id", "company_id", "is_active", "name", "code"]),
  company_products: new Set([
    "id",
    "company_id",
    "is_archived",
    "is_serial_tracked",
    "name",
  ]),
  inventory_serial_numbers: new Set([
    "id",
    "company_id",
    "company_product_id",
    "warehouse_id",
    "serial_number",
    "status",
    "notes",
  ]),
  inventory_damage_recovery_request_serials: new Set([
    "id",
    "company_id",
    "request_id",
    "company_product_id",
    "serial_id",
    "is_pending",
    "created_at",
  ]),
};

const FIXTURE_ROWS: Record<string, Array<Record<string, unknown>>> = {
  warehouses: [
    { id: IDS.whActiveA, company_id: IDS.companyA, is_active: true },
    { id: IDS.whInactiveA, company_id: IDS.companyA, is_active: false },
    { id: IDS.whOtherB, company_id: IDS.companyB, is_active: true },
  ],
  company_products: [
    {
      id: IDS.prodTrackedA,
      company_id: IDS.companyA,
      is_archived: false,
      is_serial_tracked: true,
    },
    {
      id: IDS.prodUntrackedA,
      company_id: IDS.companyA,
      is_archived: false,
      is_serial_tracked: false,
    },
    {
      id: IDS.prodArchivedA,
      company_id: IDS.companyA,
      is_archived: true,
      is_serial_tracked: true,
    },
    {
      id: IDS.prodOtherB,
      company_id: IDS.companyB,
      is_archived: false,
      is_serial_tracked: true,
    },
  ],
  inventory_serial_numbers: [
    {
      id: "77777777-7777-4777-8777-777777777701",
      company_id: IDS.companyA,
      warehouse_id: IDS.whActiveA,
      company_product_id: IDS.prodTrackedA,
      serial_number: "SWF-AVAIL-01",
      status: "available",
      notes: null,
    },
    {
      id: "77777777-7777-4777-8777-777777777702",
      company_id: IDS.companyA,
      warehouse_id: IDS.whActiveA,
      company_product_id: IDS.prodTrackedA,
      serial_number: "SWF-RES-01",
      status: "reserved",
      notes: "Reserved for project",
    },
    {
      id: "77777777-7777-4777-8777-777777777703",
      company_id: IDS.companyA,
      warehouse_id: IDS.whActiveA,
      company_product_id: IDS.prodTrackedA,
      serial_number: "SWF-DMG-OPEN-01",
      status: "damaged",
      notes: "Corner frame dent",
    },
    {
      id: "77777777-7777-4777-8777-777777777704",
      company_id: IDS.companyA,
      warehouse_id: IDS.whActiveA,
      company_product_id: IDS.prodTrackedA,
      serial_number: "SWF-DMG-LOCKED-02",
      status: "damaged",
      notes: "Pending OEM review",
    },
    {
      id: "77777777-7777-4777-8777-777777777705",
      company_id: IDS.companyA,
      warehouse_id: IDS.whInactiveA,
      company_product_id: IDS.prodTrackedA,
      serial_number: "SWF-INACT-DMG-01",
      status: "damaged",
      notes: "Decommissioned depot damaged unit",
    },
    {
      id: "77777777-7777-4777-8777-777777777706",
      company_id: IDS.companyB,
      warehouse_id: IDS.whOtherB,
      company_product_id: IDS.prodOtherB,
      serial_number: "OTHER-TENANT-SN",
      status: "available",
      notes: null,
    },
  ],
  inventory_damage_recovery_request_serials: [
    {
      id: "88888888-8888-4888-8888-888888888801",
      company_id: IDS.companyA,
      request_id: IDS.reqPendingA,
      company_product_id: IDS.prodTrackedA,
      serial_id: "77777777-7777-4777-8777-777777777704",
      is_pending: true,
      created_at: "2026-12-12T10:00:00Z",
    },
  ],
};

function createSchemaAwareSupabaseMock() {
  const fromCalls: string[] = [];

  const client = {
    auth: {
      getUser: vi.fn(async () => {
        if (mockState.throwAuth) {
          throw new Error("Auth backend timeout SQLSTATE 08006");
        }
        return {
          data: { user: mockState.user },
          error: mockState.authError,
        };
      }),
    },
    from: vi.fn((table: string) => {
      fromCalls.push(table);
      const allowedCols = TABLE_SCHEMAS[table];
      if (!allowedCols) {
        throw new Error(`Unexpected or forbidden table queried: ${table}`);
      }

      const eqFilters: Array<[string, unknown]> = [];
      const inFilters: Array<[string, unknown[]]> = [];
      const orderBys: Array<{ col: string; ascending: boolean }> = [];
      let selectedCols: string[] = [];
      let isMaybeSingle = false;
      let rangeWindow: [number, number] | null = null;

      const execute = () => {
        if (mockState.schemaPendingError) {
          return {
            data: null,
            error: {
              message: `Could not find the table 'public.${table}' in the schema cache`,
              code: "PGRST205",
            },
          };
        }
        if (mockState.throwDbError) {
          return {
            data: null,
            error: {
              message:
                "DETAIL: Postgres internal relation inventory_serial_numbers constraint violation",
              code: "XX000",
            },
          };
        }

        const sourceRows = FIXTURE_ROWS[table] ?? [];
        let filtered = sourceRows.filter((row) => {
          for (const [col, val] of eqFilters) {
            if (row[col] !== val) return false;
          }
          for (const [col, list] of inFilters) {
            if (!list.includes(row[col])) return false;
          }
          return true;
        });

        if (orderBys.length > 0) {
          filtered = [...filtered].sort((a, b) => {
            for (const o of orderBys) {
              const av = String(a[o.col] ?? "");
              const bv = String(b[o.col] ?? "");
              const cmp = av.localeCompare(bv);
              if (cmp !== 0) return o.ascending ? cmp : -cmp;
            }
            return 0;
          });
        }

        if (rangeWindow) {
          const [fromIdx, toIdx] = rangeWindow;
          filtered = filtered.slice(fromIdx, toIdx + 1);
        }

        const projected = filtered.map((row) => {
          const out: Record<string, unknown> = {};
          for (const col of selectedCols) {
            out[col] = row[col];
          }
          return out;
        });

        if (isMaybeSingle) {
          return { data: projected[0] ?? null, error: null };
        }
        return { data: projected, error: null };
      };

      const chain = {
        select: vi.fn((cols: string) => {
          selectedCols = cols
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean);
          for (const c of selectedCols) {
            if (!allowedCols.has(c)) {
              throw new Error(`Invalid column "${c}" on table "${table}"`);
            }
          }
          return chain;
        }),
        eq: vi.fn((col: string, val: unknown) => {
          if (!allowedCols.has(col)) {
            throw new Error(`Invalid eq column "${col}" on table "${table}"`);
          }
          eqFilters.push([col, val]);
          return chain;
        }),
        in: vi.fn((col: string, vals: unknown[]) => {
          if (!allowedCols.has(col)) {
            throw new Error(`Invalid in column "${col}" on table "${table}"`);
          }
          inFilters.push([col, vals]);
          return chain;
        }),
        order: vi.fn((col: string, opts?: { ascending?: boolean }) => {
          orderBys.push({ col, ascending: opts?.ascending !== false });
          return chain;
        }),
        range: vi.fn((fromIdx: number, toIdx: number) => {
          rangeWindow = [fromIdx, toIdx];
          return Promise.resolve(execute());
        }),
        maybeSingle: vi.fn(() => {
          isMaybeSingle = true;
          return Promise.resolve(execute());
        }),
        then: (
          onFulfilled?: (val: unknown) => unknown,
          onRejected?: (err: unknown) => unknown
        ) => Promise.resolve(execute()).then(onFulfilled, onRejected),
      };

      return chain;
    }),
  };

  return { client, fromCalls };
}

function makeRequest(
  endpoint: "usable-serials" | "damaged-serials",
  queryString: string
) {
  return new Request(
    `https://swaffy.test/api/inventory/damage/${endpoint}${queryString}`
  );
}

function assertNoStoreHeaders(res: Response) {
  const cc = res.headers.get("Cache-Control") ?? "";
  expect(cc.toLowerCase()).toContain("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
}

describe("Stage 3.1.3.4.2H Step 3C-2 — Authenticated Damage Serial-Picker API Routes", () => {
  let mockDb: ReturnType<typeof createSchemaAwareSupabaseMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockState.user = { id: IDS.user, email: "ops@swaffy.in" };
    mockState.authError = null;
    mockState.moduleContextStatus = "ready";
    mockState.authContext = {
      userId: IDS.user,
      companyId: IDS.companyA,
      role: "operations",
      status: "active",
    };
    mockState.throwAuth = false;
    mockState.throwDbError = false;
    mockState.schemaPendingError = false;

    mockDb = createSchemaAwareSupabaseMock();
    mockCreateServerClient.mockResolvedValue(mockDb.client);
    mockGetActiveModuleContext.mockImplementation(async () => {
      if (mockState.moduleContextStatus === "ready") {
        return {
          status: "ready",
          authContext: { ...mockState.authContext },
        };
      }
      if (mockState.moduleContextStatus === "needs_onboarding") {
        return { status: "needs_onboarding" };
      }
      return {
        status: "error",
        message: "Internal DB membership lookup failure",
      };
    });
  });

  it("rejects unauthenticated, missing-workspace, invalid-workspace, and unexpected auth exceptions with 401/403/500 and no-store headers", async () => {
    // 1. Unauthenticated user -> 401
    mockState.user = null;
    for (const handler of [getUsableSerialsRoute, getDamagedSerialsRoute]) {
      const res = await handler(
        new Request(
          `https://swaffy.test/api/inventory/damage/x?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
        )
      );
      expect(res.status).toBe(401);
      assertNoStoreHeaders(res);
      expect(mockDb.fromCalls).toHaveLength(0);
    }

    // 2. Missing workspace (needs_onboarding) & invalid workspace (error) -> 403
    mockState.user = { id: IDS.user, email: "ops@swaffy.in" };
    for (const badStatus of ["needs_onboarding", "error"] as const) {
      mockState.moduleContextStatus = badStatus;
      for (const handler of [getUsableSerialsRoute, getDamagedSerialsRoute]) {
        const res = await handler(
          new Request(
            `https://swaffy.test/api/inventory/damage/x?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
          )
        );
        expect(res.status).toBe(403);
        assertNoStoreHeaders(res);
        expect(mockDb.fromCalls).toHaveLength(0);
      }
    }

    // 3. Thrown auth backend error -> 500 without leaking raw internal message
    mockState.throwAuth = true;
    const errRes = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(errRes.status).toBe(500);
    assertNoStoreHeaders(errRes);
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody.error).not.toContain("08006");
  });

  it("enforces both inventory:read_balances and inventory:manage_damage across authorized and prohibited roles", async () => {
    const allowedRoles: CompanyRole[] = [
      "owner",
      "company_admin",
      "operations",
      "finance",
    ];
    const deniedRoles = COMPANY_ROLES.filter(
      (role) => !allowedRoles.includes(role)
    );
    expect(deniedRoles).toContain("project_manager");

    for (const role of deniedRoles) {
      mockState.authContext.role = role;
      const rUsable = await getUsableSerialsRoute(
        makeRequest(
          "usable-serials",
          `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
        )
      );
      const rDamaged = await getDamagedSerialsRoute(
        makeRequest(
          "damaged-serials",
          `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
        )
      );
      expect(rUsable.status).toBe(403);
      expect(rDamaged.status).toBe(403);
      assertNoStoreHeaders(rUsable);
      assertNoStoreHeaders(rDamaged);
      const bodyUsable = (await rUsable.json()) as { error: string };
      expect(bodyUsable.error).not.toContain(role);
    }
    expect(mockDb.fromCalls).toHaveLength(0);

    // Explicitly verify missing inventory:read_balances OR missing inventory:manage_damage individually returns 403
    const originalOpsPermissions = ROLE_PERMISSIONS.operations;
    try {
      for (const missingPerm of [
        "inventory:read_balances",
        "inventory:manage_damage",
      ] as const) {
        ROLE_PERMISSIONS.operations = originalOpsPermissions.filter(
          (perm) => perm !== missingPerm
        );
        mockState.authContext.role = "operations";
        const r1 = await getUsableSerialsRoute(
          makeRequest(
            "usable-serials",
            `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
          )
        );
        const r2 = await getDamagedSerialsRoute(
          makeRequest(
            "damaged-serials",
            `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
          )
        );
        expect(r1.status).toBe(403);
        expect(r2.status).toBe(403);
      }
    } finally {
      ROLE_PERMISSIONS.operations = originalOpsPermissions;
    }

    for (const role of allowedRoles) {
      mockState.authContext.role = role;
      const rUsable = await getUsableSerialsRoute(
        makeRequest(
          "usable-serials",
          `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
        )
      );
      const rDamaged = await getDamagedSerialsRoute(
        makeRequest(
          "damaged-serials",
          `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
        )
      );
      expect(rUsable.status).toBe(200);
      expect(rDamaged.status).toBe(200);
      assertNoStoreHeaders(rUsable);
      assertNoStoreHeaders(rDamaged);
    }
  });

  it("validates required, invalid, duplicate, and unsupported query parameters with 400", async () => {
    const invalidQueries = [
      "", // missing both
      `?warehouseId=${IDS.whActiveA}`, // missing productId
      `?companyProductId=${IDS.prodTrackedA}`, // missing warehouseId
      `?warehouseId=not-a-uuid&companyProductId=${IDS.prodTrackedA}`,
      `?warehouseId=${IDS.whActiveA}&companyProductId=bad-product`,
      `?warehouseId=${IDS.whActiveA}&warehouseId=${IDS.whInactiveA}&companyProductId=${IDS.prodTrackedA}`, // duplicate warehouseId
      `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}&companyProductId=${IDS.prodUntrackedA}`, // duplicate productId
      `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}&companyId=${IDS.companyB}`, // untrusted companyId rejected
      `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}&extra=1`, // unknown param rejected
    ];

    for (const qs of invalidQueries) {
      for (const handler of [getUsableSerialsRoute, getDamagedSerialsRoute]) {
        const res = await handler(
          new Request(`https://swaffy.test/api/inventory/damage/x${qs}`)
        );
        expect(res.status).toBe(400);
        assertNoStoreHeaders(res);
      }
    }
    expect(mockDb.fromCalls).toHaveLength(0);
  });

  it("enforces strict tenant isolation against cross-company warehouses, products, and mismatched ownership", async () => {
    // Cross-company warehouse
    const rCrossWhUsable = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whOtherB}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    const rCrossWhDamaged = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whOtherB}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(rCrossWhUsable.status).toBe(404);
    expect(rCrossWhDamaged.status).toBe(404);
    assertNoStoreHeaders(rCrossWhUsable);
    assertNoStoreHeaders(rCrossWhDamaged);

    // Cross-company product
    const rCrossProdUsable = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodOtherB}`
      )
    );
    const rCrossProdDamaged = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodOtherB}`
      )
    );
    expect(rCrossProdUsable.status).toBe(404);
    expect(rCrossProdDamaged.status).toBe(404);

    // Both foreign
    const rBothForeign = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whOtherB}&companyProductId=${IDS.prodOtherB}`
      )
    );
    expect(rBothForeign.status).toBe(404);
    const foreignJson = (await rBothForeign.json()) as { items: unknown[] };
    expect(foreignJson.items).toEqual([]);
  });

  it("returns only eligible usable/damaged serials preserving inactive-warehouse, untracked, reserved, and pending-lock contracts", async () => {
    // Usable serials on active warehouse + tracked product: ONLY available serials, never reserved/damaged/other-tenant
    const usableRes = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(usableRes.status).toBe(200);
    const usableBody = (await usableRes.json()) as {
      ok: boolean;
      items: Array<Record<string, unknown>>;
    };
    expect(usableBody.ok).toBe(true);
    expect(usableBody.items).toEqual([
      {
        id: "77777777-7777-4777-8777-777777777701",
        serialNumber: "SWF-AVAIL-01",
        status: "available",
      },
    ]);

    // Damaged serials on active warehouse + tracked product: both damaged serials with accurate pending reservation lock
    const damagedRes = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(damagedRes.status).toBe(200);
    const damagedBody = (await damagedRes.json()) as {
      ok: boolean;
      items: Array<Record<string, unknown>>;
    };
    expect(damagedBody.ok).toBe(true);
    expect(damagedBody.items).toEqual([
      {
        id: "77777777-7777-4777-8777-777777777704",
        serialNumber: "SWF-DMG-LOCKED-02",
        status: "damaged",
        notes: "Pending OEM review",
        isReservedByPendingRequest: true,
        pendingRequestId: IDS.reqPendingA,
      },
      {
        id: "77777777-7777-4777-8777-777777777703",
        serialNumber: "SWF-DMG-OPEN-01",
        status: "damaged",
        notes: "Corner frame dent",
        isReservedByPendingRequest: false,
        pendingRequestId: null,
      },
    ]);

    // Inactive warehouse: usable-serials rejects (404), damaged-serials remains allowed (write-off contract)
    const inactiveUsable = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whInactiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(inactiveUsable.status).toBe(404);

    const inactiveDamaged = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whInactiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(inactiveDamaged.status).toBe(200);
    const inactiveBody = (await inactiveDamaged.json()) as {
      items: Array<{ serialNumber: string }>;
    };
    expect(inactiveBody.items.map((i) => i.serialNumber)).toEqual([
      "SWF-INACT-DMG-01",
    ]);

    // Untracked product returns empty array cleanly
    const untrackedRes = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodUntrackedA}`
      )
    );
    expect(untrackedRes.status).toBe(200);
    expect(((await untrackedRes.json()) as { items: unknown[] }).items).toEqual(
      []
    );
  });

  it("never queries financial tables, omits cost/valuation fields, and maps schemaPending / DB errors safely", async () => {
    const res = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(res.status).toBe(200);
    assertNoStoreHeaders(res);

    expect(mockDb.fromCalls).not.toContain("inventory_valuations");
    expect(mockDb.fromCalls).not.toContain("inventory_movement_costs");
    expect(mockDb.fromCalls).not.toContain("inventory_movements");

    const rawText = JSON.stringify(await res.json());
    expect(rawText).not.toContain("Cost");
    expect(rawText).not.toContain("Value");
    expect(rawText).not.toContain("Inr");
    expect(rawText).not.toContain("company_id");

    // Schema pending -> 503 with schemaPending: true and no-store headers
    mockState.schemaPendingError = true;
    const pendingRes = await getUsableSerialsRoute(
      makeRequest(
        "usable-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(pendingRes.status).toBe(503);
    assertNoStoreHeaders(pendingRes);
    const pendingBody = (await pendingRes.json()) as {
      schemaPending: boolean;
      items: unknown[];
    };
    expect(pendingBody.schemaPending).toBe(true);
    expect(pendingBody.items).toEqual([]);

    // Raw DB error -> 500 without leaking raw Postgres constraint/DETAIL strings
    mockState.schemaPendingError = false;
    mockState.throwDbError = true;
    const dbErrRes = await getDamagedSerialsRoute(
      makeRequest(
        "damaged-serials",
        `?warehouseId=${IDS.whActiveA}&companyProductId=${IDS.prodTrackedA}`
      )
    );
    expect(dbErrRes.status).toBe(500);
    assertNoStoreHeaders(dbErrRes);
    const dbErrBody = (await dbErrRes.json()) as { error: string };
    expect(dbErrBody.error).not.toContain("Postgres");
    expect(dbErrBody.error).not.toContain("XX000");
  });
});
