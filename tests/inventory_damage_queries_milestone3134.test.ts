import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthorizationError,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";

vi.mock("server-only", () => ({}));

const { mockCreateSupabaseServerClient } = vi.hoisted(() => ({
  mockCreateSupabaseServerClient: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}));

import {
  getDamageOperationContext,
  getDamageRecoveryRequestDetail,
  listDamageMovements,
  listDamageRecoveryRequests,
  listDamagedInventoryOverview,
  listWarehouseProductDamagedSerials,
  listWarehouseProductUsableSerialsForDamage,
} from "@/lib/inventory/damageQueries";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const USER_OPS = "33333333-3333-4333-8333-333333333333";
const USER_FIN = "44444444-4444-4444-8444-444444444444";
const USER_FOREIGN = "55555555-5555-4555-8555-555555555555";
const WH_ACTIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WH_INACTIVE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROD_SERIAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROD_BULK = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const PROD_MISSING = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const REQ_1 = "12121212-1212-4121-8121-121212121212";
const REQ_2 = "23232323-2323-4232-8232-232323232323";
const REQ_3 = "34343434-3434-4343-8343-343434343434";
const SERIAL_1 = "45454545-4545-4454-8454-454545454545";
const SERIAL_2 = "56565656-5656-4565-8565-565656565656";
const MOV_DMG_REC = "67676767-6767-4676-8676-676767676767";
const MOV_WRITEOFF = "78787878-7878-4787-8787-787878787878";

function makeContext(
  role: WorkspaceAuthorizationContext["role"] = "operations",
  overrides: Partial<WorkspaceAuthorizationContext> = {}
): WorkspaceAuthorizationContext {
  return {
    userId: role === "finance" ? USER_FIN : USER_OPS,
    companyId: COMPANY_A,
    role,
    status: "active",
    ...overrides,
  };
}

type QueryResponse = {
  data: unknown;
  error: { message: string; code?: string } | null;
  count?: number | null;
};

interface RecordedCall {
  table: string;
  selectColumns: string;
  filters: Array<{ op: string; args: unknown[] }>;
}

const TABLE_COLUMN_WHITELISTS: Record<string, ReadonlySet<string>> = {
  warehouses: new Set([
    "id",
    "company_id",
    "name",
    "code",
    "warehouse_type",
    "address",
    "city",
    "state",
    "pin_code",
    "is_default",
    "is_active",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  company_products: new Set([
    "id",
    "company_id",
    "shared_product_id",
    "preferred_supplier_id",
    "name",
    "sku",
    "category",
    "product_type",
    "brand",
    "model_number",
    "description",
    "unit_of_measure",
    "segment_compatibility",
    "image_url",
    "specifications",
    "is_available",
    "is_archived",
    "is_serial_tracked",
    "currency_code",
    "selling_price_inr",
    "gst_rate_pct",
    "default_discount_pct",
    "min_selling_price_inr",
    "price_updated_at",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  inventory_balances: new Set([
    "id",
    "company_id",
    "warehouse_id",
    "company_product_id",
    "on_hand_qty",
    "reserved_qty",
    "damaged_qty",
    "reorder_level",
    "last_movement_at",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  inventory_valuations: new Set([
    "id",
    "company_id",
    "warehouse_id",
    "company_product_id",
    "usable_value_inr",
    "avg_unit_cost_inr",
    "damaged_cost_basis_inr",
    "cumulative_writeoff_inr",
    "cumulative_impairment_inr",
    "currency_code",
    "last_valued_at",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  inventory_movements: new Set([
    "id",
    "company_id",
    "company_product_id",
    "warehouse_id",
    "source_warehouse_id",
    "destination_warehouse_id",
    "transfer_group_id",
    "movement_type",
    "quantity",
    "project_id",
    "reference_type",
    "reference_id",
    "reason",
    "notes",
    "created_by",
    "created_at",
  ]),
  inventory_movement_costs: new Set([
    "id",
    "company_id",
    "movement_id",
    "source_issue_movement_id",
    "qty_before",
    "qty_after",
    "damaged_qty_before",
    "damaged_qty_after",
    "unit_cost_inr",
    "usable_value_before_inr",
    "usable_value_after_inr",
    "usable_value_delta_inr",
    "damaged_basis_before_inr",
    "damaged_basis_after_inr",
    "damaged_basis_delta_inr",
    "recovered_value_inr",
    "writeoff_expense_inr",
    "impairment_loss_inr",
    "currency_code",
    "created_by",
    "created_at",
  ]),
  inventory_serial_numbers: new Set([
    "id",
    "company_id",
    "company_product_id",
    "warehouse_id",
    "serial_number",
    "normalized_serial",
    "status",
    "notes",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  inventory_damage_recovery_requests: new Set([
    "id",
    "company_id",
    "warehouse_id",
    "company_product_id",
    "requested_qty",
    "status",
    "request_reason",
    "request_notes",
    "requested_by",
    "requested_at",
    "reviewed_by",
    "reviewed_at",
    "review_notes",
    "recovery_movement_id",
    "created_at",
    "updated_at",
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
  company_memberships: new Set([
    "id",
    "company_id",
    "user_id",
    "role",
    "status",
    "joined_at",
    "created_at",
    "updated_at",
  ]),
  profiles: new Set([
    "id",
    "full_name",
    "email",
    "avatar_url",
    "phone",
    "created_at",
    "updated_at",
  ]),
};

const POSTGREST_FILTER_OPERATORS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "like",
  "ilike",
  "match",
  "imatch",
  "is",
  "in",
  "cs",
  "cd",
  "ov",
  "sl",
  "sr",
  "nxr",
  "nxl",
  "adj",
  "fts",
  "plfts",
  "phfts",
  "wfts",
  "not",
]);

function splitTopLevelOrClauses(expr: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      if (current.trim().length > 0) {
        clauses.push(current.trim());
      }
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) {
    clauses.push(current.trim());
  }
  return clauses;
}

function assertValidOrExpression(table: string, expr: string) {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error(
      `Schema-aware mock rejected empty or() filter on "${table}".`
    );
  }
  const clauses = splitTopLevelOrClauses(trimmed);
  if (clauses.length === 0) {
    throw new Error(
      `Schema-aware mock rejected invalid or() filter "${expr}" on "${table}".`
    );
  }
  for (const clause of clauses) {
    if (
      (clause.startsWith("and(") || clause.startsWith("or(")) &&
      clause.endsWith(")")
    ) {
      const innerStart = clause.indexOf("(") + 1;
      assertValidOrExpression(table, clause.slice(innerStart, -1));
      continue;
    }
    const parts = clause.split(".");
    if (parts.length < 3) {
      throw new Error(
        `Schema-aware mock rejected malformed or() clause "${clause}" on "${table}".`
      );
    }
    const col = parts[0]!.trim();
    const opOrNot = parts[1]!.trim();
    if (!POSTGREST_FILTER_OPERATORS.has(opOrNot)) {
      throw new Error(
        `Schema-aware mock rejected unsupported or() operator "${opOrNot}" on "${table}".`
      );
    }
    if (
      opOrNot === "not" &&
      (parts.length < 4 || !POSTGREST_FILTER_OPERATORS.has(parts[2]!.trim()))
    ) {
      throw new Error(
        `Schema-aware mock rejected malformed negated or() clause "${clause}" on "${table}".`
      );
    }
    assertValidTableColumn(table, col, "or()");
  }
}

function assertValidTableColumn(table: string, col: string, clause: string) {
  const whitelist = TABLE_COLUMN_WHITELISTS[table];
  if (!whitelist) {
    throw new Error(`Schema-aware mock has no whitelist for table "${table}".`);
  }
  if (!whitelist.has(col)) {
    throw new Error(
      `Schema-aware mock rejected nonexistent column "${col}" in ${clause} on "${table}".`
    );
  }
}

function createMockSupabase(
  responder: (call: RecordedCall) => QueryResponse | Promise<QueryResponse>
) {
  const calls: RecordedCall[] = [];

  const client = {
    from(table: string) {
      if (!TABLE_COLUMN_WHITELISTS[table]) {
        throw new Error(
          `Schema-aware mock rejected unwhitelisted table "${table}".`
        );
      }

      const state: RecordedCall = {
        table,
        selectColumns: "",
        filters: [],
      };

      const execute = () => Promise.resolve(responder(state));

      const builder: Record<string, unknown> = {
        select(columns: string, options?: unknown) {
          const cols = columns
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean);
          if (cols.length === 0) {
            throw new Error(
              `Schema-aware mock rejected empty select list on "${table}".`
            );
          }
          for (const col of cols) {
            assertValidTableColumn(table, col, "select()");
          }
          state.selectColumns = columns;
          if (options) {
            state.filters.push({ op: "selectOptions", args: [options] });
          }
          return builder;
        },
        eq(col: string, val: unknown) {
          assertValidTableColumn(table, col, "eq()");
          state.filters.push({ op: "eq", args: [col, val] });
          return builder;
        },
        gt(col: string, val: unknown) {
          assertValidTableColumn(table, col, "gt()");
          state.filters.push({ op: "gt", args: [col, val] });
          return builder;
        },
        gte(col: string, val: unknown) {
          assertValidTableColumn(table, col, "gte()");
          state.filters.push({ op: "gte", args: [col, val] });
          return builder;
        },
        lte(col: string, val: unknown) {
          assertValidTableColumn(table, col, "lte()");
          state.filters.push({ op: "lte", args: [col, val] });
          return builder;
        },
        in(col: string, val: unknown[]) {
          assertValidTableColumn(table, col, "in()");
          state.filters.push({ op: "in", args: [col, val] });
          return builder;
        },
        or(expr: string) {
          assertValidOrExpression(table, expr);
          state.filters.push({ op: "or", args: [expr] });
          return builder;
        },
        order(col: string, opts?: unknown) {
          assertValidTableColumn(table, col, "order()");
          state.filters.push({ op: "order", args: [col, opts] });
          return builder;
        },
        range(from: number, to: number) {
          state.filters.push({ op: "range", args: [from, to] });
          return builder;
        },
        maybeSingle() {
          state.filters.push({ op: "maybeSingle", args: [] });
          calls.push(state);
          return execute();
        },
        then(
          onFulfilled?: (v: QueryResponse) => unknown,
          onRejected?: (e: unknown) => unknown
        ) {
          calls.push(state);
          return execute().then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
  };

  return { client: client as never, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Stage 2H Step 3A — Damage & Recovery Queries", () => {
  describe("Schema-aware mock integrity & permission boundaries", () => {
    it("rejects nonexistent columns across select, eq, gt, gte, lte, in, order, and or()", () => {
      const { client } = createMockSupabase(() => ({ data: [], error: null }));
      const raw = client as unknown as {
        from: (t: string) => {
          select: (c: string) => unknown;
          eq: (c: string, v: unknown) => unknown;
          gt: (c: string, v: unknown) => unknown;
          gte: (c: string, v: unknown) => unknown;
          lte: (c: string, v: unknown) => unknown;
          in: (c: string, v: unknown[]) => unknown;
          or: (expr: string) => unknown;
          order: (c: string) => unknown;
        };
      };

      expect(() =>
        raw.from("inventory_movements").select("id, quantity_delta, performed_by")
      ).toThrow(/nonexistent column/i);
      expect(() =>
        raw.from("inventory_balances").select("id, product_id")
      ).toThrow(/nonexistent column "product_id"/i);
      expect(() =>
        raw.from("inventory_balances").order("product_id")
      ).toThrow(/nonexistent column "product_id"/i);
      expect(() =>
        raw.from("inventory_damage_recovery_requests").eq("bad_col", 1)
      ).toThrow(/nonexistent column "bad_col"/i);
      expect(() =>
        raw.from("inventory_balances").gt("bad_gt", 0)
      ).toThrow(/nonexistent column "bad_gt"/i);
      expect(() =>
        raw
          .from("inventory_damage_recovery_requests")
          .gte("bad_gte", "2026-01-01")
      ).toThrow(/nonexistent column "bad_gte"/i);
      expect(() =>
        raw
          .from("inventory_damage_recovery_requests")
          .lte("bad_lte", "2026-01-02")
      ).toThrow(/nonexistent column "bad_lte"/i);
      expect(() =>
        raw.from("inventory_valuations").in("bad_in", ["a"])
      ).toThrow(/nonexistent column "bad_in"/i);
      expect(() =>
        raw
          .from("inventory_damage_recovery_requests")
          .or("request_reason.ilike.%ok%,bad_or_col.ilike.%fail%")
      ).toThrow(/nonexistent column "bad_or_col"/i);
      expect(() =>
        raw
          .from("inventory_damage_recovery_requests")
          .or("and(bad_nested.eq.1,request_notes.ilike.%ok%)")
      ).toThrow(/nonexistent column "bad_nested"/i);
      expect(() =>
        raw
          .from("inventory_damage_recovery_requests")
          .or("request_reason.ilike.%ok%,request_notes.ilike.%ok%")
      ).not.toThrow();
    });

    it("denies non-inventory roles across all damage query functions and rejects inactive contexts", async () => {
      for (const role of [
        "project_manager",
        "sales_manager",
        "sales_executive",
        "surveyor",
        "service",
      ] as const) {
        await expect(
          listDamagedInventoryOverview(makeContext(role))
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          listDamageRecoveryRequests(makeContext(role))
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          getDamageRecoveryRequestDetail(makeContext(role), REQ_1)
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          getDamageOperationContext(makeContext(role))
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          listWarehouseProductUsableSerialsForDamage(makeContext(role), {
            warehouseId: WH_ACTIVE,
            companyProductId: PROD_SERIAL,
          })
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          listWarehouseProductDamagedSerials(makeContext(role), {
            warehouseId: WH_ACTIVE,
            companyProductId: PROD_SERIAL,
          })
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          listDamageMovements(makeContext(role))
        ).rejects.toBeInstanceOf(AuthorizationError);
      }

      await expect(
        listDamagedInventoryOverview(
          makeContext("operations", { status: "suspended" })
        )
      ).rejects.toThrow();
      await expect(
        listDamagedInventoryOverview(
          makeContext("operations", { companyId: "" })
        )
      ).rejects.toThrow();
    });
  });

  describe("listDamagedInventoryOverview & financial separation", () => {
    it("handles empty damaged inventory cleanly without querying valuation tables", async () => {
      const { client, calls } = createMockSupabase(() => ({
        data: [],
        error: null,
      }));

      const res = await listDamagedInventoryOverview(
        makeContext("operations"),
        {},
        { supabase: client }
      );
      expect(res.ok).toBe(true);
      expect(res.data.items).toEqual([]);
      expect(res.data.pagination.totalCount).toBe(0);
      expect(
        calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);
    });

    it("computes exact milli-unit pending reservations, enforces operations zero valuation queries, and preserves exact high-precision INR for finance/owner/admin", async () => {
      const makeOverviewResponder = () =>
        createMockSupabase((call) => {
          if (call.table === "inventory_balances") {
            return {
              data: [
                {
                  id: "bal-active-partial",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  on_hand_qty: 10,
                  reserved_qty: 2,
                  damaged_qty: 1,
                  reorder_level: 1,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
                {
                  id: "bal-fractional-exact",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  on_hand_qty: 20,
                  reserved_qty: 0,
                  damaged_qty: 1.5,
                  reorder_level: 0,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
                {
                  id: "bal-inactive-missing-prod",
                  company_id: COMPANY_A,
                  warehouse_id: WH_INACTIVE,
                  company_product_id: PROD_MISSING,
                  on_hand_qty: 0,
                  reserved_qty: 0,
                  damaged_qty: 2,
                  reorder_level: null,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_requests") {
            return {
              data: [
                // 0.1 + 0.2 = 0.3 exactly without IEEE-754 float drift
                {
                  id: REQ_1,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  requested_qty: 0.1,
                  status: "pending",
                },
                {
                  id: REQ_2,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  requested_qty: 0.2,
                  status: "pending",
                },
                // Fully reserves bal-active-partial (1 - 1 = 0)
                {
                  id: REQ_3,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  requested_qty: 1,
                  status: "pending",
                },
              ],
              error: null,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_active: true,
                },
                {
                  id: WH_INACTIVE,
                  company_id: COMPANY_A,
                  name: "Old Annex",
                  code: "OLD",
                  warehouse_type: "site",
                  is_active: false,
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            // Missing PROD_MISSING intentionally to test fallback product metadata
            return {
              data: [
                {
                  id: PROD_SERIAL,
                  company_id: COMPANY_A,
                  name: "Sungrow Inverter",
                  sku: "SG_5K",
                  category: "inverter",
                  product_type: "on_grid",
                  brand: "Sungrow",
                  model_number: "SG5.0RS",
                  unit_of_measure: "nos",
                  is_archived: false,
                  is_serial_tracked: true,
                },
                {
                  id: PROD_BULK,
                  company_id: COMPANY_A,
                  name: "DC Cable 4mm",
                  sku: "CAB-4",
                  category: "cable",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "m",
                  is_archived: false,
                  is_serial_tracked: false,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            return {
              data: [
                {
                  id: "val-1",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  usable_value_inr: "95071992547409.99",
                  avg_unit_cost_inr: "950719925474.1234",
                  damaged_cost_basis_inr: "95071992547409.99",
                  cumulative_writeoff_inr: 0,
                  cumulative_impairment_inr: "1200.50",
                },
                {
                  id: "val-2",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  usable_value_inr: 5000,
                  avg_unit_cost_inr: 250,
                  damaged_cost_basis_inr: 375,
                  cumulative_writeoff_inr: 0,
                  cumulative_impairment_inr: 0,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      // Operations: ZERO valuation queries & financial fields strictly null
      const opsMock = makeOverviewResponder();
      const opsRes = await listDamagedInventoryOverview(
        makeContext("operations"),
        { pageSize: 2, page: 1 },
        { supabase: opsMock.client }
      );
      expect(opsRes.ok).toBe(true);
      expect(opsRes.capabilities.canReadValuation).toBe(false);
      expect(
        opsMock.calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);
      expect(opsRes.data.pagination).toMatchObject({
        page: 1,
        pageSize: 2,
        totalCount: 3,
        totalPages: 2,
      });
      // Sorted by damagedQty desc: WH_INACTIVE(2) -> PROD_BULK(1.5) -> PROD_SERIAL(1)
      expect(opsRes.data.items[0]).toMatchObject({
        companyProductId: PROD_MISSING,
        product: { name: "Unknown product" },
        canRequestRecoveryReview: false,
        canRecover: false,
        canWriteOff: false,
        financial: null,
        financialSummary: { visible: false, carryingCostDisplay: null },
      });
      expect(opsRes.data.items[1]).toMatchObject({
        companyProductId: PROD_BULK,
        damagedQty: 1.5,
        pendingRecoveryRequestedQty: 0.3,
        availableDamagedQty: 1.2,
        pendingRequestCount: 2,
        financial: null,
      });
      const opsJson = JSON.stringify(opsRes);
      expect(opsJson).not.toContain("95071992547409.99");
      expect(opsJson).not.toContain("damagedCostBasisInr");

      // Filters & clamped pagination (> totalPages)
      const unreservedOnlyRes = await listDamagedInventoryOverview(
        makeContext("operations"),
        { onlyUnreservedDamaged: true, page: 9 },
        { supabase: makeOverviewResponder().client }
      );
      expect(unreservedOnlyRes.ok).toBe(true);
      expect(unreservedOnlyRes.data.pagination.page).toBe(1);
      expect(unreservedOnlyRes.data.items.map((i) => i.companyProductId)).toEqual([
        PROD_MISSING,
        PROD_BULK,
      ]);

      // Finance, Owner, Company Admin can access exact high-precision INR strings
      for (const role of ["finance", "owner", "company_admin"] as const) {
        const finMock = makeOverviewResponder();
        const finRes = await listDamagedInventoryOverview(
          makeContext(role),
          { onlySerialTracked: true },
          { supabase: finMock.client }
        );
        expect(finRes.ok).toBe(true);
        expect(finRes.data.items).toHaveLength(1);
        expect(finRes.data.items[0]?.financial).toEqual({
          damagedCostBasisInr: "95071992547409.99",
          usableValueInr: "95071992547409.99",
          avgUnitCostInr: "950719925474.1234",
          cumulativeWriteoffInr: 0,
          cumulativeImpairmentInr: 1200.5,
        });
        expect(finRes.data.items[0]?.financialSummary.visible).toBe(true);
        expect(
          finMock.calls.some((c) => c.table === "inventory_valuations")
        ).toBe(true);
      }
    });
  });

  describe("listDamageRecoveryRequests & actor chunking", () => {
    it("enforces company scope, rejects cross-tenant rows, handles >100 actors + partial profile failure cleanly, and gates financial costs", async () => {
      const makeActorUuid = (idx: number) =>
        `00000000-0000-4000-8000-${idx.toString(16).padStart(12, "0")}`;
      const actors150 = Array.from({ length: 150 }, (_, i) =>
        makeActorUuid(i + 1)
      );
      const profileChunkCalls: string[][] = [];
      let profileChunkIdx = 0;

      const buildMock = () =>
        createMockSupabase((call) => {
          if (call.table === "inventory_damage_recovery_requests") {
            return {
              data: actors150.slice(0, 75).map((reqBy, i) => ({
                id: `90000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                requested_qty: 1,
                status: i === 0 ? "approved" : "pending",
                request_reason: "Repackaging recovery",
                request_notes: "Inspection passed",
                requested_by: reqBy,
                requested_at: "2026-12-10T10:00:00.000Z",
                reviewed_by: i === 0 ? USER_FOREIGN : actors150[i + 75],
                reviewed_at: i === 0 ? "2026-12-11T10:00:00.000Z" : null,
                review_notes: i === 0 ? "Approved" : null,
                recovery_movement_id: i === 0 ? MOV_DMG_REC : null,
                created_at: "2026-12-10T10:00:00.000Z",
                updated_at: "2026-12-10T10:00:00.000Z",
              })),
              error: null,
              count: 75,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_active: true,
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_SERIAL,
                  company_id: COMPANY_A,
                  name: "Inverter",
                  sku: "INV-1",
                  category: "inverter",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "nos",
                  is_archived: false,
                  is_serial_tracked: true,
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_memberships") {
            const inArg = (call.filters.find((f) => f.op === "in")?.args[1] ??
              []) as string[];
            return {
              data: inArg
                .filter((id) => id !== USER_FOREIGN)
                .map((user_id) => ({ company_id: COMPANY_A, user_id })),
              error: null,
            };
          }
          if (call.table === "profiles") {
            const inArg = (call.filters.find((f) => f.op === "in")?.args[1] ??
              []) as string[];
            profileChunkCalls.push(inArg);
            const idx = profileChunkIdx++;
            if (idx === 1) {
              return {
                data: null,
                error: { code: "57014", message: "chunk failure" },
              };
            }
            return {
              data: [
                ...inArg.map((id) => ({ id, full_name: `Actor ${id.slice(-4)}` })),
                { id: USER_FOREIGN, full_name: "Foreign Should Not Leak" },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_movement_costs") {
            return {
              data: [
                {
                  id: "cost-1",
                  company_id: COMPANY_A,
                  movement_id: MOV_DMG_REC,
                  unit_cost_inr: 500,
                  usable_value_delta_inr: 500,
                  damaged_basis_before_inr: 1000,
                  damaged_basis_after_inr: 0,
                  damaged_basis_delta_inr: -1000,
                  recovered_value_inr: 500,
                  writeoff_expense_inr: 0,
                  impairment_loss_inr: 500,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            return {
              data: [
                {
                  id: "val-1",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  usable_value_inr: 2000,
                  avg_unit_cost_inr: 500,
                  damaged_cost_basis_inr: 1000,
                  cumulative_writeoff_inr: 0,
                  cumulative_impairment_inr: 0,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      const opsMock = buildMock();
      const opsRes = await listDamageRecoveryRequests(
        makeContext("operations"),
        { pageSize: 100 },
        { supabase: opsMock.client }
      );
      expect(opsRes.ok).toBe(true);
      expect(profileChunkCalls.map((c) => c.length)).toEqual([100, 49]);
      expect(profileChunkCalls.flat()).not.toContain(USER_FOREIGN);
      expect(opsRes.data.items[0]?.reviewedByName).toBeNull();
      expect(opsRes.data.items[0]?.requestedByName).toBe("Actor 0001");
      expect(opsRes.data.items[26]?.reviewedByName).toBeNull();
      expect(
        opsMock.calls.some(
          (c) =>
            c.table === "inventory_movement_costs" ||
            c.table === "inventory_valuations"
        )
      ).toBe(false);
      expect(opsRes.data.items[0]?.canCancel).toBe(false);
      expect(opsRes.data.items[1]?.canCancel).toBe(true);
      expect(opsRes.data.items[1]?.canReject).toBe(false);
      expect(opsRes.data.items[1]?.canRecover).toBe(false);
      expect(opsRes.data.items[0]?.financial).toBeNull();

      profileChunkCalls.length = 0;
      profileChunkIdx = 0;
      const finMock = buildMock();
      const finRes = await listDamageRecoveryRequests(
        makeContext("finance"),
        { pageSize: 100 },
        { supabase: finMock.client }
      );
      expect(finRes.ok).toBe(true);
      expect(finRes.data.items[0]?.financial).toMatchObject({
        recoveredValueInr: 500,
        impairmentLossInr: 500,
        damagedBasisRemovedInr: -1000,
      });
      expect(finRes.data.items[1]?.canReject).toBe(true);
      expect(finRes.data.items[1]?.canRecover).toBe(true);

      // Cross-tenant row rejected cleanly
      const { client: foreignClient } = createMockSupabase((call) => {
        if (call.table === "inventory_damage_recovery_requests") {
          return {
            data: [
              {
                id: REQ_1,
                company_id: COMPANY_B,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                requested_qty: 1,
                status: "pending",
                request_reason: "Foreign",
                request_notes: "Foreign notes",
                requested_by: USER_OPS,
                requested_at: "2026-12-10T10:00:00.000Z",
                reviewed_by: null,
                reviewed_at: null,
                review_notes: null,
                recovery_movement_id: null,
                created_at: "2026-12-10T10:00:00.000Z",
                updated_at: "2026-12-10T10:00:00.000Z",
              },
            ],
            error: null,
            count: 1,
          };
        }
        return { data: [], error: null };
      });
      const foreignRes = await listDamageRecoveryRequests(
        makeContext("operations"),
        {},
        { supabase: foreignClient }
      );
      expect(foreignRes.ok).toBe(false);
      expect(foreignRes.error).toContain("Cross-tenant");
    });

    it("clamps requested page > totalPages and re-queries the clamped range", async () => {
      const ranges: Array<[number, number]> = [];
      let callCount = 0;

      const { client } = createMockSupabase((call) => {
        if (call.table === "inventory_damage_recovery_requests") {
          callCount += 1;
          const rangeArg = call.filters.find((f) => f.op === "range")?.args as
            | [number, number]
            | undefined;
          if (rangeArg) {
            ranges.push(rangeArg);
          }
          return {
            data:
              callCount === 1
                ? []
                : [
                    {
                      id: REQ_1,
                      company_id: COMPANY_A,
                      warehouse_id: WH_ACTIVE,
                      company_product_id: PROD_SERIAL,
                      requested_qty: 1,
                      status: "pending",
                      request_reason: "Clamped page",
                      request_notes: "Valid notes here",
                      requested_by: USER_OPS,
                      requested_at: "2026-12-10T10:00:00.000Z",
                      reviewed_by: null,
                      reviewed_at: null,
                      review_notes: null,
                      recovery_movement_id: null,
                      created_at: "2026-12-10T10:00:00.000Z",
                      updated_at: "2026-12-10T10:00:00.000Z",
                    },
                  ],
            error: null,
            count: 12,
          };
        }
        if (call.table === "company_memberships" || call.table === "profiles") {
          return { data: [], error: null };
        }
        return { data: [], error: null };
      });

      const res = await listDamageRecoveryRequests(
        makeContext("operations"),
        { page: 4, pageSize: 10 },
        { supabase: client }
      );
      expect(res.ok).toBe(true);
      expect(ranges).toEqual([
        [30, 39],
        [10, 19],
      ]);
      expect(res.data.pagination.page).toBe(2);
      expect(res.data.items).toHaveLength(1);
    });
  });

  describe("getDamageRecoveryRequestDetail", () => {
    it("fails closed with notFound for missing/foreign IDs and separates financial details between operations and finance", async () => {
      const { client: missingClient } = createMockSupabase(() => ({
        data: null,
        error: null,
      }));
      const missingRes = await getDamageRecoveryRequestDetail(
        makeContext("operations"),
        REQ_1,
        { supabase: missingClient }
      );
      expect(missingRes.ok).toBe(false);
      expect(missingRes.notFound).toBe(true);

      const makeDetailClient = () =>
        createMockSupabase((call) => {
          if (call.table === "inventory_damage_recovery_requests") {
            const hasStatusFilter = call.filters.some(
              (f) => f.op === "eq" && f.args[0] === "status"
            );
            if (hasStatusFilter) {
              return { data: [], error: null };
            }
            return {
              data: {
                id: REQ_1,
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                requested_qty: 1,
                status: "approved",
                request_reason: "Minor dent repaired",
                request_notes: "Verified serial test passed",
                requested_by: USER_OPS,
                requested_at: "2026-12-10T09:00:00.000Z",
                reviewed_by: USER_FIN,
                reviewed_at: "2026-12-11T12:00:00.000Z",
                review_notes: "Recovered with partial impairment",
                recovery_movement_id: MOV_DMG_REC,
                created_at: "2026-12-10T09:00:00.000Z",
                updated_at: "2026-12-11T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: {
                id: WH_ACTIVE,
                company_id: COMPANY_A,
                name: "Pune Hub",
                code: "PUN",
                warehouse_type: "main",
                is_active: true,
              },
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: {
                id: PROD_SERIAL,
                company_id: COMPANY_A,
                name: "Sungrow Inverter",
                sku: "SG-5K",
                category: "inverter",
                product_type: "on_grid",
                brand: "Sungrow",
                model_number: "SG5.0RS",
                unit_of_measure: "nos",
                is_archived: false,
                is_serial_tracked: true,
              },
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_request_serials") {
            return {
              data: [
                {
                  id: "link-1",
                  company_id: COMPANY_A,
                  request_id: REQ_1,
                  company_product_id: PROD_SERIAL,
                  serial_id: SERIAL_1,
                  is_pending: false,
                  created_at: "2026-12-10T09:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_serial_numbers") {
            return {
              data: [
                {
                  id: SERIAL_1,
                  company_id: COMPANY_A,
                  company_product_id: PROD_SERIAL,
                  warehouse_id: WH_ACTIVE,
                  serial_number: "SN-SG-1",
                  status: "available",
                  notes: null,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_balances") {
            return {
              data: {
                id: "bal-1",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 10,
                reserved_qty: 0,
                damaged_qty: 0,
                reorder_level: 1,
                updated_at: "2026-12-11T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (call.table === "inventory_movements") {
            return {
              data: {
                id: MOV_DMG_REC,
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_ACTIVE,
                movement_type: "damage_recovery",
                quantity: 1,
                reference_type: "damage_recovery_request",
                reference_id: REQ_1,
                reason: "Recovered",
                notes: "Repaired",
                created_by: USER_FIN,
                created_at: "2026-12-11T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            return {
              data: {
                id: "val-1",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                usable_value_inr: 25000,
                avg_unit_cost_inr: 2500,
                damaged_cost_basis_inr: 0,
                cumulative_writeoff_inr: 0,
                cumulative_impairment_inr: 400,
              },
              error: null,
            };
          }
          if (call.table === "inventory_movement_costs") {
            return {
              data: {
                id: "cost-1",
                company_id: COMPANY_A,
                movement_id: MOV_DMG_REC,
                unit_cost_inr: 2100,
                usable_value_delta_inr: 2100,
                damaged_basis_before_inr: 2500,
                damaged_basis_after_inr: 0,
                damaged_basis_delta_inr: -2500,
                recovered_value_inr: 2100,
                writeoff_expense_inr: 0,
                impairment_loss_inr: 400,
              },
              error: null,
            };
          }
          if (call.table === "company_memberships") {
            return {
              data: [
                { company_id: COMPANY_A, user_id: USER_OPS },
                { company_id: COMPANY_A, user_id: USER_FIN },
              ],
              error: null,
            };
          }
          if (call.table === "profiles") {
            return {
              data: [
                { id: USER_OPS, full_name: "Ops User" },
                { id: USER_FIN, full_name: "Finance Reviewer" },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      const opsDetail = makeDetailClient();
      const opsRes = await getDamageRecoveryRequestDetail(
        makeContext("operations"),
        REQ_1,
        { supabase: opsDetail.client }
      );
      expect(opsRes.ok).toBe(true);
      expect(opsRes.data?.request.requestedByName).toBe("Ops User");
      expect(opsRes.data?.request.reviewedByName).toBe("Finance Reviewer");
      expect(opsRes.data?.linkedMovement).toMatchObject({
        companyProductId: PROD_SERIAL,
        movementType: "damage_recovery",
        direction: "in",
        quantity: 1,
        createdBy: USER_FIN,
        createdByName: "Finance Reviewer",
        financial: null,
      });
      expect(
        opsDetail.calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);

      const finDetail = makeDetailClient();
      const finRes = await getDamageRecoveryRequestDetail(
        makeContext("finance"),
        REQ_1,
        { supabase: finDetail.client }
      );
      expect(finRes.ok).toBe(true);
      expect(finRes.data?.request.financial).toEqual({
        damagedCostBasisInr: 0,
        recoveredValueInr: 2100,
        impairmentLossInr: 400,
        damagedBasisRemovedInr: -2500,
      });
      expect(finRes.data?.linkedMovement?.financial).toMatchObject({
        recoveredValueInr: 2100,
        impairmentLossInr: 400,
      });
    });
  });

  describe("getDamageOperationContext, serial helpers, & listDamageMovements", () => {
    it("separates active/inactive warehouses cleanly in getDamageOperationContext and gates valuations", async () => {
      const buildOpMock = () =>
        createMockSupabase((call) => {
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_default: true,
                  is_active: true,
                  city: "Pune",
                  state: "MH",
                },
                {
                  id: WH_INACTIVE,
                  company_id: COMPANY_A,
                  name: "Closed Depot",
                  code: "CLS",
                  warehouse_type: "site",
                  is_default: false,
                  is_active: false,
                  city: "Pune",
                  state: "MH",
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_SERIAL,
                  company_id: COMPANY_A,
                  name: "Inverter",
                  sku: "INV-1",
                  category: "inverter",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "nos",
                  is_archived: false,
                  is_serial_tracked: true,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_balances") {
            return {
              data: [
                {
                  id: "bal-active",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  on_hand_qty: 8,
                  reserved_qty: 3,
                  damaged_qty: 4,
                  reorder_level: 1,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
                {
                  id: "bal-inactive-dmg",
                  company_id: COMPANY_A,
                  warehouse_id: WH_INACTIVE,
                  company_product_id: PROD_SERIAL,
                  on_hand_qty: 2,
                  reserved_qty: 0,
                  damaged_qty: 2,
                  reorder_level: null,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_requests") {
            return {
              data: [
                {
                  id: REQ_1,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  requested_qty: 1,
                  status: "pending",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_request_serials") {
            return {
              data: [
                {
                  id: "rser-1",
                  company_id: COMPANY_A,
                  request_id: REQ_1,
                  company_product_id: PROD_SERIAL,
                  serial_id: SERIAL_1,
                  is_pending: true,
                  created_at: "2026-12-11T10:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            return {
              data: [
                {
                  id: "val-active",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  usable_value_inr: 40000,
                  avg_unit_cost_inr: 5000,
                  damaged_cost_basis_inr: 20000,
                  cumulative_writeoff_inr: 0,
                  cumulative_impairment_inr: 0,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      const opsMock = buildOpMock();
      const opsCtx = await getDamageOperationContext(makeContext("operations"), {
        supabase: opsMock.client,
      });
      expect(opsCtx.ok).toBe(true);
      // Only active warehouse on_hand > 0 is usable for quarantine
      expect(opsCtx.data.usableBalances).toHaveLength(1);
      expect(opsCtx.data.usableBalances[0]).toMatchObject({
        warehouseId: WH_ACTIVE,
        availableQty: 5,
      });
      // Both active and inactive damaged balances appear; lifecycle flags obey SQL warehouse rules
      expect(opsCtx.data.damagedBalances).toHaveLength(2);
      expect(opsCtx.data.damagedBalances[0]).toMatchObject({
        warehouseId: WH_ACTIVE,
        availableDamagedQty: 3,
        reservedSerialIds: [SERIAL_1],
        canRequestRecoveryReview: true,
        canRecover: false,
        canWriteOff: false,
        financial: null,
      });
      expect(opsCtx.data.damagedBalances[1]).toMatchObject({
        warehouseId: WH_INACTIVE,
        warehouseIsActive: false,
        canRequestRecoveryReview: false,
        canRecover: false,
        canWriteOff: false,
      });
      expect(
        opsMock.calls.some((c) => c.table === "inventory_valuations")
      ).toBe(false);

      const finMock = buildOpMock();
      const finCtx = await getDamageOperationContext(makeContext("finance"), {
        supabase: finMock.client,
      });
      expect(finCtx.ok).toBe(true);
      expect(finCtx.data.damagedBalances[0]).toMatchObject({
        canRecover: true,
        canWriteOff: true,
        financial: { damagedCostBasisInr: 20000 },
      });
      expect(finCtx.data.damagedBalances[1]).toMatchObject({
        warehouseIsActive: false,
        canRecover: false,
        canWriteOff: true,
      });
    });

    it("enforces active warehouse for usable serials and annotates reserved pending serials across multiple pending requests", async () => {
      // Inactive warehouse rejected for marking new damage
      const { client: inactiveClient } = createMockSupabase((call) => {
        if (call.table === "warehouses") {
          return {
            data: { id: WH_INACTIVE, company_id: COMPANY_A, is_active: false },
            error: null,
          };
        }
        if (call.table === "company_products") {
          return {
            data: {
              id: PROD_SERIAL,
              company_id: COMPANY_A,
              is_archived: false,
              is_serial_tracked: true,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      });
      const inactiveUsable = await listWarehouseProductUsableSerialsForDamage(
        makeContext("operations"),
        { warehouseId: WH_INACTIVE, companyProductId: PROD_SERIAL },
        { supabase: inactiveClient }
      );
      expect(inactiveUsable.ok).toBe(false);
      expect(inactiveUsable.error).toContain("Active warehouse");

      // Inactive warehouse ALLOWED for inspecting damaged serials & pending request locks
      const { client: damagedClient } = createMockSupabase((call) => {
        if (call.table === "warehouses") {
          return {
            data: { id: WH_INACTIVE, company_id: COMPANY_A, is_active: false },
            error: null,
          };
        }
        if (call.table === "company_products") {
          return {
            data: {
              id: PROD_SERIAL,
              company_id: COMPANY_A,
              is_serial_tracked: true,
            },
            error: null,
          };
        }
        if (call.table === "inventory_serial_numbers") {
          return {
            data: [
              {
                id: SERIAL_1,
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_INACTIVE,
                serial_number: "SN-D-01",
                status: "damaged",
                notes: "Cracked frame",
              },
              {
                id: SERIAL_2,
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_INACTIVE,
                serial_number: "SN-D-02",
                status: "damaged",
                notes: null,
              },
            ],
            error: null,
          };
        }
        if (call.table === "inventory_damage_recovery_request_serials") {
          return {
            data: [
              {
                id: "link-pending",
                company_id: COMPANY_A,
                request_id: REQ_2,
                company_product_id: PROD_SERIAL,
                serial_id: SERIAL_1,
                is_pending: true,
                created_at: "2026-12-11T10:00:00.000Z",
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const dmgRes = await listWarehouseProductDamagedSerials(
        makeContext("finance"),
        { warehouseId: WH_INACTIVE, companyProductId: PROD_SERIAL },
        { supabase: damagedClient }
      );
      expect(dmgRes.ok).toBe(true);
      expect(dmgRes.items).toEqual([
        {
          id: SERIAL_1,
          serialNumber: "SN-D-01",
          status: "damaged",
          notes: "Cracked frame",
          isReservedByPendingRequest: true,
          pendingRequestId: REQ_2,
        },
        {
          id: SERIAL_2,
          serialNumber: "SN-D-02",
          status: "damaged",
          notes: null,
          isReservedByPendingRequest: false,
          pendingRequestId: null,
        },
      ]);
    });

    it("lists damage movements using real columns and excludes movement costs for operations", async () => {
      const buildMovMock = () =>
        createMockSupabase((call) => {
          if (call.table === "inventory_movements") {
            return {
              data: [
                {
                  id: MOV_WRITEOFF,
                  company_id: COMPANY_A,
                  company_product_id: PROD_BULK,
                  warehouse_id: WH_ACTIVE,
                  movement_type: "damage_writeoff",
                  quantity: 3,
                  reference_type: "damage_incident",
                  reference_id: null,
                  reason: "Water damage",
                  notes: "Unsalvageable",
                  created_by: USER_FIN,
                  created_at: "2026-12-12T08:00:00.000Z",
                },
              ],
              error: null,
              count: 1,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_active: true,
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_BULK,
                  company_id: COMPANY_A,
                  name: "DC Cable 4mm",
                  sku: "CAB-4",
                  category: "cable",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "m",
                  is_archived: false,
                  is_serial_tracked: false,
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_memberships") {
            return {
              data: [{ company_id: COMPANY_A, user_id: USER_FIN }],
              error: null,
            };
          }
          if (call.table === "profiles") {
            return {
              data: [{ id: USER_FIN, full_name: "Finance Team" }],
              error: null,
            };
          }
          if (call.table === "inventory_movement_costs") {
            return {
              data: [
                {
                  id: "cost-wo",
                  company_id: COMPANY_A,
                  movement_id: MOV_WRITEOFF,
                  unit_cost_inr: 100,
                  usable_value_delta_inr: 0,
                  damaged_basis_before_inr: 300,
                  damaged_basis_after_inr: 0,
                  damaged_basis_delta_inr: -300,
                  recovered_value_inr: null,
                  writeoff_expense_inr: 300,
                  impairment_loss_inr: 0,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      const opsMock = buildMovMock();
      const opsRes = await listDamageMovements(
        makeContext("operations"),
        {},
        { supabase: opsMock.client }
      );
      expect(opsRes.ok).toBe(true);
      expect(opsRes.data.items[0]).toMatchObject({
        movementType: "damage_writeoff",
        direction: "out",
        quantity: 3,
        createdByName: "Finance Team",
        financial: null,
      });
      expect(
        opsMock.calls.some((c) => c.table === "inventory_movement_costs")
      ).toBe(false);

      const finMock = buildMovMock();
      const finRes = await listDamageMovements(
        makeContext("finance"),
        {},
        { supabase: finMock.client }
      );
      expect(finRes.ok).toBe(true);
      expect(finRes.data.items[0]?.financial).toMatchObject({
        writeoffExpenseInr: 300,
        damagedBasisDeltaInr: -300,
      });
    });
  });

  describe("Step 3A-R audit remediation regressions (M-01, L-01, L-02, L-03)", () => {
    it("M-01: computes request-level partial recovery carrying cost and netImpairment matching SQL impairment_loss_inr", async () => {
      const makePartialClient = (costOverrides: Record<string, unknown> = {}) =>
        createMockSupabase((call) => {
          if (call.table === "inventory_damage_recovery_requests") {
            const hasStatusFilter = call.filters.some(
              (f) => f.op === "eq" && f.args[0] === "status"
            );
            if (hasStatusFilter) {
              return { data: [], error: null };
            }
            const reqRow = {
              id: REQ_1,
              company_id: COMPANY_A,
              warehouse_id: WH_ACTIVE,
              company_product_id: PROD_SERIAL,
              requested_qty: 1,
              status: "approved",
              request_reason: "Partial pool recovery",
              request_notes: "Recovered 1 out of 5 damaged inverters",
              requested_by: USER_OPS,
              requested_at: "2026-12-10T09:00:00.000Z",
              reviewed_by: USER_FIN,
              reviewed_at: "2026-12-11T12:00:00.000Z",
              review_notes: "Verified partial recovery",
              recovery_movement_id: MOV_DMG_REC,
              created_at: "2026-12-10T09:00:00.000Z",
              updated_at: "2026-12-11T12:00:00.000Z",
            };
            const isMaybeSingle = call.filters.some(
              (f) => f.op === "maybeSingle"
            );
            return {
              data: isMaybeSingle ? reqRow : [reqRow],
              error: null,
              count: isMaybeSingle ? undefined : 1,
            };
          }
          if (call.table === "warehouses") {
            const wh = {
              id: WH_ACTIVE,
              company_id: COMPANY_A,
              name: "Pune Hub",
              code: "PUN",
              warehouse_type: "main",
              is_active: true,
            };
            const isMaybeSingle = call.filters.some(
              (f) => f.op === "maybeSingle"
            );
            return { data: isMaybeSingle ? wh : [wh], error: null };
          }
          if (call.table === "company_products") {
            const prod = {
              id: PROD_SERIAL,
              company_id: COMPANY_A,
              name: "Sungrow Inverter",
              sku: "SG-5K",
              category: "inverter",
              product_type: "on_grid",
              brand: "Sungrow",
              model_number: "SG5.0RS",
              unit_of_measure: "nos",
              is_archived: false,
              is_serial_tracked: true,
            };
            const isMaybeSingle = call.filters.some(
              (f) => f.op === "maybeSingle"
            );
            return { data: isMaybeSingle ? prod : [prod], error: null };
          }
          if (call.table === "inventory_balances") {
            return {
              data: {
                id: "bal-1",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 1,
                reserved_qty: 0,
                damaged_qty: 4,
                reorder_level: 1,
                updated_at: "2026-12-11T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (call.table === "inventory_movements") {
            return {
              data: {
                id: MOV_DMG_REC,
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_ACTIVE,
                movement_type: "damage_recovery",
                quantity: 1,
                reference_type: "damage_recovery_request",
                reference_id: REQ_1,
                reason: "Recovered",
                notes: "Partial pool recovery",
                created_by: USER_FIN,
                created_at: "2026-12-11T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            const val = {
              id: "val-1",
              company_id: COMPANY_A,
              warehouse_id: WH_ACTIVE,
              company_product_id: PROD_SERIAL,
              usable_value_inr: 18000,
              avg_unit_cost_inr: 18000,
              damaged_cost_basis_inr: 80000,
              cumulative_writeoff_inr: 0,
              cumulative_impairment_inr: 2000,
            };
            const isMaybeSingle = call.filters.some(
              (f) => f.op === "maybeSingle"
            );
            return { data: isMaybeSingle ? val : [val], error: null };
          }
          if (call.table === "inventory_movement_costs") {
            const cost = {
              id: "cost-1",
              company_id: COMPANY_A,
              movement_id: MOV_DMG_REC,
              unit_cost_inr: 18000,
              usable_value_delta_inr: 18000,
              damaged_basis_before_inr: 100000,
              damaged_basis_after_inr: 80000,
              damaged_basis_delta_inr: -20000,
              recovered_value_inr: 18000,
              writeoff_expense_inr: 0,
              impairment_loss_inr: 2000,
              ...costOverrides,
            };
            const isMaybeSingle = call.filters.some(
              (f) => f.op === "maybeSingle"
            );
            return { data: isMaybeSingle ? cost : [cost], error: null };
          }
          if (call.table === "company_memberships") {
            return {
              data: [
                { company_id: COMPANY_A, user_id: USER_OPS },
                { company_id: COMPANY_A, user_id: USER_FIN },
              ],
              error: null,
            };
          }
          if (call.table === "profiles") {
            return {
              data: [
                { id: USER_OPS, full_name: "Ops" },
                { id: USER_FIN, full_name: "Fin" },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      // 1. Partial recovery (100000 pool before -> -20000 delta, 18000 recovered, 2000 impairment)
      const listPartial = await listDamageRecoveryRequests(
        makeContext("finance"),
        {},
        { supabase: makePartialClient().client }
      );
      expect(listPartial.ok).toBe(true);
      expect(listPartial.data.items[0]?.financialSummary).toEqual({
        visible: true,
        carryingCostDisplay: "₹20,000",
        recoveredValueDisplay: "₹18,000",
        netImpairmentInr: 2000,
        netImpairmentDisplay: "₹2,000",
      });

      const detailPartial = await getDamageRecoveryRequestDetail(
        makeContext("finance"),
        REQ_1,
        { supabase: makePartialClient().client }
      );
      expect(detailPartial.ok).toBe(true);
      expect(detailPartial.data?.request.financialSummary).toEqual({
        visible: true,
        carryingCostDisplay: "₹20,000",
        recoveredValueDisplay: "₹18,000",
        netImpairmentInr: 2000,
        netImpairmentDisplay: "₹2,000",
      });
      expect(
        detailPartial.data?.request.financialSummary.netImpairmentInr
      ).toBe(detailPartial.data?.request.financial?.impairmentLossInr);

      // 2. Full recovery (0 impairment)
      const fullRec = await getDamageRecoveryRequestDetail(
        makeContext("finance"),
        REQ_1,
        {
          supabase: makePartialClient({
            damaged_basis_before_inr: 2500,
            damaged_basis_after_inr: 0,
            damaged_basis_delta_inr: -2500,
            recovered_value_inr: 2500,
            impairment_loss_inr: 0,
          }).client,
        }
      );
      expect(fullRec.ok).toBe(true);
      expect(fullRec.data?.request.financialSummary.netImpairmentInr).toBe(0);

      // 3. Zero recovered value (100% impairment)
      const zeroRec = await getDamageRecoveryRequestDetail(
        makeContext("finance"),
        REQ_1,
        {
          supabase: makePartialClient({
            damaged_basis_before_inr: 5000,
            damaged_basis_after_inr: 3000,
            damaged_basis_delta_inr: -2000,
            recovered_value_inr: 0,
            impairment_loss_inr: 2000,
          }).client,
        }
      );
      expect(zeroRec.ok).toBe(true);
      expect(zeroRec.data?.request.financialSummary).toEqual({
        visible: true,
        carryingCostDisplay: "₹2,000",
        recoveredValueDisplay: "₹0",
        netImpairmentInr: 2000,
        netImpairmentDisplay: "₹2,000",
      });

      // 4. High-precision exact decimal strings
      const highPrec = await getDamageRecoveryRequestDetail(
        makeContext("finance"),
        REQ_1,
        {
          supabase: makePartialClient({
            damaged_basis_before_inr: "99999999999999.99",
            damaged_basis_after_inr: "4928007452590.00",
            damaged_basis_delta_inr: "-95071992547409.99",
            recovered_value_inr: "90000000000000.00",
            impairment_loss_inr: "5071992547409.99",
          }).client,
        }
      );
      expect(highPrec.ok).toBe(true);
      expect(highPrec.data?.request.financial).toMatchObject({
        recoveredValueInr: 90000000000000,
        impairmentLossInr: 5071992547409.99,
        damagedBasisRemovedInr: "-95071992547409.99",
      });
      expect(highPrec.data?.request.financialSummary).toEqual({
        visible: true,
        carryingCostDisplay: "₹9,50,71,99,25,47,409.99",
        recoveredValueDisplay: "₹9,00,00,00,00,00,000",
        netImpairmentInr: 5071992547409.99,
        netImpairmentDisplay: "₹50,71,99,25,47,409.99",
      });

      // 5. Rejects positive delta, malformed delta, null recovered_value_inr, and conservation mismatch cleanly
      for (const badCost of [
        { damaged_basis_delta_inr: 500 },
        { damaged_basis_delta_inr: "not-inr" },
        { recovered_value_inr: null },
        { impairment_loss_inr: 999 },
      ]) {
        const finErr = await listDamageRecoveryRequests(
          makeContext("finance"),
          {},
          { supabase: makePartialClient(badCost).client }
        );
        expect(finErr.ok).toBe(false);
        expect(finErr.schemaPending).toBe(false);
        expect(finErr.error).toBeTruthy();

        const opsOk = await listDamageRecoveryRequests(
          makeContext("operations"),
          {},
          { supabase: makePartialClient(badCost).client }
        );
        expect(opsOk.ok).toBe(true);
        expect(opsOk.data.items[0]?.financial).toBeNull();
      }
    });

    it("L-01: parses numeric(16,2)/(16,4) boundary strings safely and converts invalid/unsafe INR figures into structured errors without throwing", async () => {
      const makeValClient = (valOverrides: Record<string, unknown>) =>
        createMockSupabase((call) => {
          if (call.table === "inventory_balances") {
            return {
              data: [
                {
                  id: "bal-1",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  on_hand_qty: 1,
                  reserved_qty: 0,
                  damaged_qty: 1,
                  reorder_level: null,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_default: true,
                  is_active: true,
                  city: "Pune",
                  state: "MH",
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_SERIAL,
                  company_id: COMPANY_A,
                  name: "Inverter",
                  sku: "INV-1",
                  category: "inverter",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "nos",
                  is_archived: false,
                  is_serial_tracked: false,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            return {
              data: [
                {
                  id: "val-1",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  usable_value_inr: "99999999999999.99",
                  avg_unit_cost_inr: "999999999999.9999",
                  damaged_cost_basis_inr: "99999999999999.99",
                  cumulative_writeoff_inr: "0.00",
                  cumulative_impairment_inr: "0.00",
                  ...valOverrides,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      // Maximum valid numeric(16,2) & numeric(16,4) database values succeed
      const maxRes = await listDamagedInventoryOverview(
        makeContext("finance"),
        {},
        { supabase: makeValClient({}).client }
      );
      expect(maxRes.ok).toBe(true);
      expect(maxRes.data.items[0]?.financial).toEqual({
        damagedCostBasisInr: "99999999999999.99",
        usableValueInr: "99999999999999.99",
        avgUnitCostInr: "999999999999.9999",
        cumulativeWriteoffInr: 0,
        cumulativeImpairmentInr: 0,
      });

      // Unsafe JS numbers, malformed strings, and null required fields fail through structured envelope
      const invalidCases = [
        { damaged_cost_basis_inr: 95071992547409.99 },
        { avg_unit_cost_inr: 950719925474.1234 },
        { usable_value_inr: "123.456" },
        { damaged_cost_basis_inr: "not-a-number" },
        { damaged_cost_basis_inr: null },
        { damaged_cost_basis_inr: -50 },
      ];
      for (const badVal of invalidCases) {
        const overviewErr = await listDamagedInventoryOverview(
          makeContext("finance"),
          {},
          { supabase: makeValClient(badVal).client }
        );
        expect(overviewErr.ok).toBe(false);
        expect(overviewErr.schemaPending).toBe(false);
        expect(overviewErr.error).toBeTruthy();

        const opCtxErr = await getDamageOperationContext(
          makeContext("finance"),
          { supabase: makeValClient(badVal).client }
        );
        expect(opCtxErr.ok).toBe(false);
        expect(opCtxErr.schemaPending).toBe(false);
        expect(opCtxErr.error).toBeTruthy();

        // Operations still succeeds without touching malformed valuation data
        const opsOk = await getDamageOperationContext(
          makeContext("operations"),
          { supabase: makeValClient(badVal).client }
        );
        expect(opsOk.ok).toBe(true);
      }

      // listDamageMovements structured error on malformed movement cost row
      const { client: badMovClient } = createMockSupabase((call) => {
        if (call.table === "inventory_movements") {
          return {
            data: [
              {
                id: MOV_DMG_REC,
                company_id: COMPANY_A,
                company_product_id: PROD_BULK,
                warehouse_id: WH_ACTIVE,
                movement_type: "damage_recovery",
                quantity: 1,
                reference_type: null,
                reference_id: null,
                reason: "Recovered",
                notes: "Bad cost test",
                created_by: USER_FIN,
                created_at: "2026-12-12T08:00:00.000Z",
              },
            ],
            error: null,
            count: 1,
          };
        }
        if (call.table === "warehouses") {
          return {
            data: [
              {
                id: WH_ACTIVE,
                company_id: COMPANY_A,
                name: "Pune Hub",
                code: "PUN",
                warehouse_type: "main",
                is_active: true,
              },
            ],
            error: null,
          };
        }
        if (call.table === "company_products") {
          return {
            data: [
              {
                id: PROD_BULK,
                company_id: COMPANY_A,
                name: "Cable",
                sku: "CAB-1",
                category: "cable",
                product_type: null,
                brand: null,
                model_number: null,
                unit_of_measure: "m",
                is_archived: false,
                is_serial_tracked: false,
              },
            ],
            error: null,
          };
        }
        if (call.table === "inventory_movement_costs") {
          return {
            data: [
              {
                id: "cost-bad",
                company_id: COMPANY_A,
                movement_id: MOV_DMG_REC,
                unit_cost_inr: 100,
                usable_value_delta_inr: 100,
                damaged_basis_before_inr: 100,
                damaged_basis_after_inr: 0,
                damaged_basis_delta_inr: -100,
                recovered_value_inr: null,
                writeoff_expense_inr: 0,
                impairment_loss_inr: 0,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });
      const movErr = await listDamageMovements(
        makeContext("finance"),
        {},
        { supabase: badMovClient }
      );
      expect(movErr.ok).toBe(false);
      expect(movErr.error).toBeTruthy();
    });

    it("L-02: scopes valuation queries to exact page/damaged warehouse-product pairs and consistently populates historical request valuations", async () => {
      const WH_SIBLING = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const makeMultiWhClient = (options: { filterWarehouseId?: string } = {}) =>
        createMockSupabase((call) => {
          if (call.table === "inventory_balances") {
            const rows = [
              {
                id: "bal-wh1-p1",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 5,
                reserved_qty: 0,
                damaged_qty: 3,
                reorder_level: 1,
                updated_at: "2026-12-11T10:00:00.000Z",
              },
              {
                id: "bal-wh1-p2",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_BULK,
                on_hand_qty: 5,
                reserved_qty: 0,
                damaged_qty: 2,
                reorder_level: 1,
                updated_at: "2026-12-11T10:00:00.000Z",
              },
              {
                id: "bal-wh2-p1",
                company_id: COMPANY_A,
                warehouse_id: WH_INACTIVE,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 0,
                reserved_qty: 0,
                damaged_qty: 1,
                reorder_level: null,
                updated_at: "2026-12-11T10:00:00.000Z",
              },
            ];
            return {
              data: options.filterWarehouseId
                ? rows.filter((r) => r.warehouse_id === options.filterWarehouseId)
                : rows,
              error: null,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_default: true,
                  is_active: true,
                  city: "Pune",
                  state: "MH",
                },
                {
                  id: WH_INACTIVE,
                  company_id: COMPANY_A,
                  name: "Old Annex",
                  code: "OLD",
                  warehouse_type: "site",
                  is_default: false,
                  is_active: false,
                  city: "Pune",
                  state: "MH",
                },
                {
                  id: WH_SIBLING,
                  company_id: COMPANY_A,
                  name: "Sibling Depot (no damaged page items)",
                  code: "SIB",
                  warehouse_type: "site",
                  is_default: false,
                  is_active: true,
                  city: "Nashik",
                  state: "MH",
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_SERIAL,
                  company_id: COMPANY_A,
                  name: "Inverter",
                  sku: "INV-1",
                  category: "inverter",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "nos",
                  is_archived: false,
                  is_serial_tracked: true,
                },
                {
                  id: PROD_BULK,
                  company_id: COMPANY_A,
                  name: "Cable",
                  sku: "CAB-1",
                  category: "cable",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "m",
                  is_archived: false,
                  is_serial_tracked: false,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_requests") {
            const hasPendingEq = call.filters.some(
              (f) => f.op === "eq" && f.args[0] === "status" && f.args[1] === "pending"
            );
            if (hasPendingEq) {
              return { data: [], error: null };
            }
            // Page of purely historical requests across different warehouses/products (no pending rows)
            return {
              data: [
                {
                  id: REQ_1,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_SERIAL,
                  requested_qty: 1,
                  status: "approved",
                  request_reason: "Approved reason",
                  request_notes: "Approved notes here",
                  requested_by: USER_OPS,
                  requested_at: "2026-12-10T10:00:00.000Z",
                  reviewed_by: USER_FIN,
                  reviewed_at: "2026-12-11T10:00:00.000Z",
                  review_notes: "Approved",
                  recovery_movement_id: MOV_DMG_REC,
                  created_at: "2026-12-10T10:00:00.000Z",
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
                {
                  id: REQ_2,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  requested_qty: 1,
                  status: "rejected",
                  request_reason: "Rejected reason",
                  request_notes: "Rejected notes here",
                  requested_by: USER_OPS,
                  requested_at: "2026-12-09T10:00:00.000Z",
                  reviewed_by: USER_FIN,
                  reviewed_at: "2026-12-10T10:00:00.000Z",
                  review_notes: "Rejected",
                  recovery_movement_id: null,
                  created_at: "2026-12-09T10:00:00.000Z",
                  updated_at: "2026-12-10T10:00:00.000Z",
                },
                {
                  id: REQ_3,
                  company_id: COMPANY_A,
                  warehouse_id: WH_INACTIVE,
                  company_product_id: PROD_SERIAL,
                  requested_qty: 1,
                  status: "cancelled",
                  request_reason: "Cancelled reason",
                  request_notes: "Cancelled notes here",
                  requested_by: USER_OPS,
                  requested_at: "2026-12-08T10:00:00.000Z",
                  reviewed_by: USER_OPS,
                  reviewed_at: "2026-12-08T11:00:00.000Z",
                  review_notes: "Withdrawn",
                  recovery_movement_id: null,
                  created_at: "2026-12-08T10:00:00.000Z",
                  updated_at: "2026-12-08T11:00:00.000Z",
                },
              ],
              error: null,
              count: 3,
            };
          }
          if (call.table === "inventory_movement_costs") {
            return {
              data: [
                {
                  id: "cost-hist",
                  company_id: COMPANY_A,
                  movement_id: MOV_DMG_REC,
                  unit_cost_inr: 1000,
                  usable_value_delta_inr: 1000,
                  damaged_basis_before_inr: 3000,
                  damaged_basis_after_inr: 2000,
                  damaged_basis_delta_inr: -1000,
                  recovered_value_inr: 1000,
                  writeoff_expense_inr: 0,
                  impairment_loss_inr: 0,
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_valuations") {
            const whEq = call.filters.find(
              (f) => f.op === "eq" && f.args[0] === "warehouse_id"
            )?.args[1] as string | undefined;
            const prodIn = (call.filters.find(
              (f) => f.op === "in" && f.args[0] === "company_product_id"
            )?.args[1] ?? []) as string[];

            const allVals = [
              {
                id: "v-1",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_SERIAL,
                usable_value_inr: 5000,
                avg_unit_cost_inr: 1000,
                damaged_cost_basis_inr: 2000,
                cumulative_writeoff_inr: 0,
                cumulative_impairment_inr: 0,
              },
              {
                id: "v-2",
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_BULK,
                usable_value_inr: 1000,
                avg_unit_cost_inr: 200,
                damaged_cost_basis_inr: 400,
                cumulative_writeoff_inr: 0,
                cumulative_impairment_inr: 0,
              },
              {
                id: "v-3",
                company_id: COMPANY_A,
                warehouse_id: WH_INACTIVE,
                company_product_id: PROD_SERIAL,
                usable_value_inr: 0,
                avg_unit_cost_inr: 0,
                damaged_cost_basis_inr: 900,
                cumulative_writeoff_inr: 0,
                cumulative_impairment_inr: 0,
              },
            ];
            return {
              data: allVals.filter(
                (v) =>
                  (!whEq || v.warehouse_id === whEq) &&
                  prodIn.includes(v.company_product_id)
              ),
              error: null,
            };
          }
          return { data: [], error: null };
        });

      // Explicit warehouse filter restricts valuations strictly to WH_ACTIVE
      const filteredOv = makeMultiWhClient({ filterWarehouseId: WH_ACTIVE });
      const filteredRes = await listDamagedInventoryOverview(
        makeContext("finance"),
        { warehouseId: WH_ACTIVE },
        { supabase: filteredOv.client }
      );
      expect(filteredRes.ok).toBe(true);
      const filteredValCalls = filteredOv.calls.filter(
        (c) => c.table === "inventory_valuations"
      );
      expect(filteredValCalls).toHaveLength(1);
      expect(filteredValCalls[0]?.filters).toEqual(
        expect.arrayContaining([
          { op: "eq", args: ["company_id", COMPANY_A] },
          { op: "eq", args: ["warehouse_id", WH_ACTIVE] },
        ])
      );

      // Multi-warehouse page queries each warehouse's exact product IDs without touching WH_SIBLING or WH_INACTIVE for PROD_BULK
      const multiOv = makeMultiWhClient();
      const multiRes = await listDamagedInventoryOverview(
        makeContext("finance"),
        {},
        { supabase: multiOv.client }
      );
      expect(multiRes.ok).toBe(true);
      const multiValCalls = multiOv.calls.filter(
        (c) => c.table === "inventory_valuations"
      );
      expect(multiValCalls).toHaveLength(2);
      for (const c of multiValCalls) {
        const wh = c.filters.find((f) => f.op === "eq" && f.args[0] === "warehouse_id")?.args[1];
        const prods = c.filters.find((f) => f.op === "in" && f.args[0] === "company_product_id")?.args[1] as string[];
        expect(wh).not.toBe(WH_SIBLING);
        if (wh === WH_INACTIVE) {
          expect(prods).toEqual([PROD_SERIAL]);
        }
      }

      // Historical approved, rejected, and cancelled requests consistently populate current damagedCostBasisInr even with zero pending requests on the page
      const reqMock = makeMultiWhClient();
      const reqRes = await listDamageRecoveryRequests(
        makeContext("finance"),
        {},
        { supabase: reqMock.client }
      );
      expect(reqRes.ok).toBe(true);
      expect(reqRes.data.items.map((i) => i.financial?.damagedCostBasisInr)).toEqual([
        2000,
        400,
        900,
      ]);
      // Approved gets costRow summary; rejected & cancelled do not misattribute pool carrying basis
      expect(reqRes.data.items[0]?.financialSummary.recoveredValueDisplay).toBe("₹1,000");
      expect(reqRes.data.items[1]?.financialSummary.carryingCostDisplay).toBeNull();
      expect(reqRes.data.items[2]?.financialSummary.carryingCostDisplay).toBeNull();

      // Operations issues zero financial queries on historical requests & operation context
      const opsReqMock = makeMultiWhClient();
      await listDamageRecoveryRequests(
        makeContext("operations"),
        {},
        { supabase: opsReqMock.client }
      );
      expect(
        opsReqMock.calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);
    });

    it("L-03: validates overflow reservations, overview search + >1000-row batching, all request/movement filters, and 42P01 migration-pending normalization", async () => {
      // 1. hasReservationOverflow === true disables recovery/writeOff capabilities & hides in onlyUnreservedDamaged
      const overflowClient = () =>
        createMockSupabase((call) => {
          if (call.table === "inventory_balances") {
            return {
              data: [
                {
                  id: "bal-ovf",
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  on_hand_qty: 5,
                  reserved_qty: 0,
                  damaged_qty: 1,
                  reorder_level: null,
                  updated_at: "2026-12-11T10:00:00.000Z",
                },
              ],
              error: null,
            };
          }
          if (call.table === "inventory_damage_recovery_requests") {
            return {
              data: [
                {
                  id: REQ_1,
                  company_id: COMPANY_A,
                  warehouse_id: WH_ACTIVE,
                  company_product_id: PROD_BULK,
                  requested_qty: 1.5,
                  status: "pending",
                },
              ],
              error: null,
            };
          }
          if (call.table === "warehouses") {
            return {
              data: [
                {
                  id: WH_ACTIVE,
                  company_id: COMPANY_A,
                  name: "Pune Hub",
                  code: "PUN",
                  warehouse_type: "main",
                  is_default: true,
                  is_active: true,
                  city: "Pune",
                  state: "MH",
                },
              ],
              error: null,
            };
          }
          if (call.table === "company_products") {
            return {
              data: [
                {
                  id: PROD_BULK,
                  company_id: COMPANY_A,
                  name: "Solar DC Cable",
                  sku: "CAB-SOLAR",
                  category: "cable",
                  product_type: null,
                  brand: null,
                  model_number: null,
                  unit_of_measure: "m",
                  is_archived: false,
                  is_serial_tracked: false,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        });

      const ovfRes = await listDamagedInventoryOverview(
        makeContext("finance"),
        {},
        { supabase: overflowClient().client }
      );
      expect(ovfRes.ok).toBe(true);
      expect(ovfRes.data.items[0]).toMatchObject({
        hasReservationOverflow: true,
        availableDamagedQty: 0,
        canRequestRecoveryReview: false,
        canRecover: false,
        canWriteOff: false,
      });

      const ovfFiltered = await listDamagedInventoryOverview(
        makeContext("finance"),
        { onlyUnreservedDamaged: true },
        { supabase: overflowClient().client }
      );
      expect(ovfFiltered.data.items).toHaveLength(0);

      // 2. Multi-batch (>1000 rows) + overview query filtering
      const batchRanges: Array<[number, number]> = [];
      const { client: batchClient } = createMockSupabase((call) => {
        if (call.table === "inventory_balances") {
          const r = call.filters.find((f) => f.op === "range")?.args as [
            number,
            number,
          ];
          batchRanges.push(r);
          if (r[0] === 0) {
            return {
              data: Array.from({ length: 1000 }, (_, i) => ({
                id: `b-${i}`,
                company_id: COMPANY_A,
                warehouse_id: WH_ACTIVE,
                company_product_id: PROD_BULK,
                on_hand_qty: 1,
                reserved_qty: 0,
                damaged_qty: 1,
                reorder_level: null,
                updated_at: "2026-12-11T10:00:00.000Z",
              })),
              error: null,
            };
          }
          return {
            data: Array.from({ length: 5 }, (_, i) => ({
              id: `b-${1000 + i}`,
              company_id: COMPANY_A,
              warehouse_id: WH_ACTIVE,
              company_product_id: PROD_SERIAL,
              on_hand_qty: 1,
              reserved_qty: 0,
              damaged_qty: 2,
              reorder_level: null,
              updated_at: "2026-12-11T10:00:00.000Z",
            })),
            error: null,
          };
        }
        if (call.table === "warehouses") {
          return {
            data: [
              {
                id: WH_ACTIVE,
                company_id: COMPANY_A,
                name: "Pune Hub",
                code: "PUN",
                warehouse_type: "main",
                is_active: true,
              },
            ],
            error: null,
          };
        }
        if (call.table === "company_products") {
          return {
            data: [
              {
                id: PROD_BULK,
                company_id: COMPANY_A,
                name: "Bulk Cable",
                sku: "CAB-1",
                category: "cable",
                product_type: null,
                brand: null,
                model_number: null,
                unit_of_measure: "m",
                is_archived: false,
                is_serial_tracked: false,
              },
              {
                id: PROD_SERIAL,
                company_id: COMPANY_A,
                name: "Alpha Inverter",
                sku: "ALF-5K",
                category: "inverter",
                product_type: null,
                brand: "Alpha",
                model_number: "ALF5.0",
                unit_of_measure: "nos",
                is_archived: false,
                is_serial_tracked: true,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const batchSearch = await listDamagedInventoryOverview(
        makeContext("operations"),
        { query: "ALF-5K" },
        { supabase: batchClient }
      );
      expect(batchSearch.ok).toBe(true);
      expect(batchRanges).toEqual([
        [0, 999],
        [1000, 1999],
      ]);
      expect(batchSearch.data.pagination.totalCount).toBe(5);
      expect(batchSearch.data.items[0]?.product.sku).toBe("ALF-5K");

      // 3. Recovery request filters (status, warehouseId, companyProductId, dateFrom, dateTo, query) & invalid date range
      const reqFilterMock = createMockSupabase(() => ({
        data: [],
        error: null,
        count: 0,
      }));
      const filteredReqRes = await listDamageRecoveryRequests(
        makeContext("operations"),
        {
          status: "pending",
          warehouseId: WH_ACTIVE,
          companyProductId: PROD_SERIAL,
          dateFrom: "2026-12-01",
          dateTo: "2026-12-12",
          query: "SG_5K",
        },
        { supabase: reqFilterMock.client }
      );
      expect(filteredReqRes.ok).toBe(true);
      expect(reqFilterMock.calls[0]?.filters).toEqual(
        expect.arrayContaining([
          { op: "eq", args: ["company_id", COMPANY_A] },
          { op: "eq", args: ["status", "pending"] },
          { op: "eq", args: ["warehouse_id", WH_ACTIVE] },
          { op: "eq", args: ["company_product_id", PROD_SERIAL] },
          { op: "gte", args: ["requested_at", "2026-12-01T00:00:00.000Z"] },
          { op: "lte", args: ["requested_at", "2026-12-12T23:59:59.999Z"] },
          {
            op: "or",
            args: [
              "request_reason.ilike.%SG\\_5K%,request_notes.ilike.%SG\\_5K%",
            ],
          },
        ])
      );

      const badDateRange = await listDamageRecoveryRequests(
        makeContext("operations"),
        { dateFrom: "2026-12-15", dateTo: "2026-12-01" },
        { supabase: reqFilterMock.client }
      );
      expect(badDateRange.ok).toBe(false);

      // 4. listDamageMovements filters, UUID validation & out-of-range page clamping
      const badWhMov = await listDamageMovements(makeContext("operations"), {
        warehouseId: "not-uuid",
      });
      expect(badWhMov.ok).toBe(false);
      expect(badWhMov.error).toContain("Warehouse ID");

      const badProdMov = await listDamageMovements(makeContext("operations"), {
        companyProductId: "not-uuid",
      });
      expect(badProdMov.ok).toBe(false);
      expect(badProdMov.error).toContain("Product ID");

      let movCall = 0;
      const movRanges: Array<[number, number]> = [];
      const movClampMock = createMockSupabase((call) => {
        if (call.table === "inventory_movements") {
          movCall += 1;
          movRanges.push(
            call.filters.find((f) => f.op === "range")?.args as [number, number]
          );
          return {
            data:
              movCall === 1
                ? []
                : [
                    {
                      id: MOV_WRITEOFF,
                      company_id: COMPANY_A,
                      company_product_id: PROD_BULK,
                      warehouse_id: WH_ACTIVE,
                      movement_type: "damage_mark",
                      quantity: 1,
                      reference_type: null,
                      reference_id: null,
                      reason: "Water",
                      notes: "Wet box",
                      created_by: USER_OPS,
                      created_at: "2026-12-12T08:00:00.000Z",
                    },
                  ],
            error: null,
            count: 25,
          };
        }
        return { data: [], error: null };
      });
      const clampedMov = await listDamageMovements(
        makeContext("operations"),
        { warehouseId: WH_ACTIVE, companyProductId: PROD_BULK, page: 8, pageSize: 10 },
        { supabase: movClampMock.client }
      );
      expect(clampedMov.ok).toBe(true);
      expect(movClampMock.calls[0]?.filters).toEqual(
        expect.arrayContaining([
          { op: "eq", args: ["warehouse_id", WH_ACTIVE] },
          { op: "eq", args: ["company_product_id", PROD_BULK] },
        ])
      );
      expect(movRanges).toEqual([
        [70, 79],
        [20, 29],
      ]);
      expect(clampedMov.data.pagination.page).toBe(3);

      // 5. 42P01 migration-pending normalization
      const { client: pendingSchemaClient } = createMockSupabase(() => ({
        data: null,
        error: {
          code: "42P01",
          message:
            'relation "public.inventory_damage_recovery_requests" does not exist',
        },
      }));
      const schemaPendingRes = await listDamageRecoveryRequests(
        makeContext("operations"),
        {},
        { supabase: pendingSchemaClient }
      );
      expect(schemaPendingRes.ok).toBe(false);
      expect(schemaPendingRes.schemaPending).toBe(true);
    });
  });
});
