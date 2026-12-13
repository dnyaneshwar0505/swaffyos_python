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
  getTransferOperationContext,
  getWarehouseTransferDetail,
  listTransferAvailableSerials,
  listTransferLineInTransitSerials,
  listWarehouseTransfers,
} from "@/lib/inventory/transferQueries";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const USER_OPS = "33333333-3333-4333-8333-333333333333";
const USER_FOREIGN = "55555555-5555-4555-8555-555555555555";
const WH_SRC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WH_DST = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROD_SERIAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROD_BULK = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const TRANSFER_1 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const LINE_1 = "12121212-1212-4121-8121-121212121212";
const SERIAL_1 = "34343434-3434-4343-8343-343434343434";
const SERIAL_LINK_1 = "56565656-5656-4565-8565-565656565656";
const MOV_OUT = "78787878-7878-4787-8787-787878787878";

function makeContext(
  role: WorkspaceAuthorizationContext["role"] = "operations",
  overrides: Partial<WorkspaceAuthorizationContext> = {}
): WorkspaceAuthorizationContext {
  return {
    userId: USER_OPS,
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
  inventory_transfers: new Set([
    "id",
    "company_id",
    "transfer_number",
    "source_warehouse_id",
    "destination_warehouse_id",
    "transfer_mode",
    "status",
    "reason",
    "notes",
    "dispatched_by",
    "dispatched_at",
    "last_received_by",
    "last_received_at",
    "completed_at",
    "cancelled_by",
    "cancelled_at",
    "cancellation_reason",
    "created_by",
    "updated_by",
    "created_at",
    "updated_at",
  ]),
  inventory_transfer_lines: new Set([
    "id",
    "company_id",
    "transfer_id",
    "company_product_id",
    "dispatched_qty",
    "received_good_qty",
    "damaged_in_transit_qty",
    "cancelled_remaining_qty",
    "notes",
    "created_at",
    "updated_at",
  ]),
  inventory_transfer_serials: new Set([
    "id",
    "company_id",
    "transfer_line_id",
    "company_product_id",
    "serial_id",
    "disposition",
    "movement_out_id",
    "movement_in_id",
    "damage_movement_id",
    "settled_by",
    "settled_at",
    "created_at",
    "updated_at",
  ]),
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

function assertValidTableColumn(table: string, col: string, clause: string) {
  const whitelist = TABLE_COLUMN_WHITELISTS[table];
  if (!whitelist) {
    throw new Error(
      `Schema-aware mock does not have a whitelist for table "${table}".`
    );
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
          const parsedCols = columns
            .split(",")
            .map((col) => col.trim())
            .filter(Boolean);
          if (parsedCols.length === 0) {
            throw new Error(
              `Schema-aware mock rejected empty select list on "${table}".`
            );
          }
          for (const col of parsedCols) {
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

describe("Stage 2H Step 2 — Transfer Queries", () => {
  describe("Permissions and fail-closed tenant context", () => {
    it("allows owner, company_admin, operations, and finance to read transfers without reading costs", async () => {
      for (const role of [
        "owner",
        "company_admin",
        "operations",
        "finance",
      ] as const) {
        const { client, calls } = createMockSupabase(() => ({
          data: [],
          error: null,
          count: 0,
        }));

        const res = await listWarehouseTransfers(
          makeContext(role),
          {},
          { supabase: client }
        );
        expect(res.ok).toBe(true);
        expect(
          calls.some(
            (c) =>
              c.table === "inventory_valuations" ||
              c.table === "inventory_movement_costs" ||
              c.table === "company_product_costs"
          )
        ).toBe(false);
      }
    });

    it("denies non-inventory roles on listWarehouseTransfers and getWarehouseTransferDetail", async () => {
      for (const role of [
        "project_manager",
        "sales_manager",
        "sales_executive",
        "surveyor",
        "service",
      ] as const) {
        await expect(
          listWarehouseTransfers(makeContext(role))
        ).rejects.toBeInstanceOf(AuthorizationError);
        await expect(
          getWarehouseTransferDetail(makeContext(role), TRANSFER_1)
        ).rejects.toBeInstanceOf(AuthorizationError);
      }
    });

    it("denies finance on operational transfer preparation queries (requires inventory:manage_transfers)", async () => {
      await expect(
        getTransferOperationContext(makeContext("finance"))
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        listTransferAvailableSerials(makeContext("finance"), {
          warehouseId: WH_SRC,
          companyProductId: PROD_SERIAL,
        })
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        listTransferLineInTransitSerials(makeContext("finance"), LINE_1)
      ).rejects.toBeInstanceOf(AuthorizationError);
    });

    it("fails closed when membership is not active or companyId is missing", async () => {
      await expect(
        listWarehouseTransfers(
          makeContext("operations", { status: "suspended" })
        )
      ).rejects.toThrow();

      await expect(
        listWarehouseTransfers(makeContext("operations", { companyId: "" }))
      ).rejects.toThrow();
    });
  });

  describe("listWarehouseTransfers", () => {
    it("applies company scope, filters, search, pagination, line totals, and tenant-safe actor resolution", async () => {
      const queriedProfileIds: string[] = [];

      const { client, calls } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          return {
            data: [
              {
                id: TRANSFER_1,
                company_id: COMPANY_A,
                transfer_number: "TRF-2026-0001",
                source_warehouse_id: WH_SRC,
                destination_warehouse_id: WH_DST,
                transfer_mode: "two_step",
                status: "partially_received",
                reason: "Site stock replenishment",
                notes: "Handle panels upright",
                dispatched_by: USER_OPS,
                dispatched_at: "2026-12-10T08:00:00.000Z",
                last_received_by: USER_FOREIGN,
                last_received_at: "2026-12-10T11:00:00.000Z",
                completed_at: null,
                cancelled_by: null,
                cancelled_at: null,
                cancellation_reason: null,
                created_by: USER_OPS,
                updated_by: USER_OPS,
                created_at: "2026-12-10T08:00:00.000Z",
                updated_at: "2026-12-10T11:00:00.000Z",
              },
            ],
            error: null,
            count: 1,
          };
        }

        if (call.table === "inventory_transfer_lines") {
          return {
            data: [
              {
                id: LINE_1,
                company_id: COMPANY_A,
                transfer_id: TRANSFER_1,
                company_product_id: PROD_SERIAL,
                dispatched_qty: 10,
                received_good_qty: 4,
                damaged_in_transit_qty: 1,
                cancelled_remaining_qty: 0,
              },
            ],
            error: null,
          };
        }

        if (call.table === "warehouses") {
          return {
            data: [
              {
                id: WH_SRC,
                company_id: COMPANY_A,
                name: "Pune Hub",
                code: "PUN",
                warehouse_type: "main",
                is_active: true,
              },
              {
                id: WH_DST,
                company_id: COMPANY_A,
                name: "Nashik Depot",
                code: "NSK",
                warehouse_type: "branch",
                is_active: true,
              },
            ],
            error: null,
          };
        }

        if (call.table === "company_memberships") {
          return {
            data: [{ company_id: COMPANY_A, user_id: USER_OPS }],
            error: null,
          };
        }

        if (call.table === "profiles") {
          const inFilter = call.filters.find(
            (f) => f.op === "in" && f.args[0] === "id"
          );
          if (inFilter && Array.isArray(inFilter.args[1])) {
            queriedProfileIds.push(...(inFilter.args[1] as string[]));
          }
          return {
            data: [
              { id: USER_OPS, full_name: "Aarav Operations" },
              { id: USER_FOREIGN, full_name: "Cross-Tenant Should Ignore" },
            ],
            error: null,
          };
        }

        return { data: [], error: null };
      });

      const res = await listWarehouseTransfers(
        makeContext("finance"),
        {
          status: "partially_received",
          transferMode: "two_step",
          sourceWarehouseId: WH_SRC,
          destinationWarehouseId: WH_DST,
          query: "TRF-2026",
          dateFrom: "2026-12-01",
          dateTo: "2026-12-12",
          page: 1,
          pageSize: 10,
        },
        { supabase: client }
      );

      expect(res.ok).toBe(true);
      expect(res.capabilities.canReadValuation).toBe(true);
      expect(res.capabilities.canManageTransfers).toBe(false);
      expect(res.data.pagination).toMatchObject({
        page: 1,
        pageSize: 10,
        totalCount: 1,
        totalPages: 1,
      });
      expect(res.data.items).toHaveLength(1);
      expect(res.data.items[0]).toMatchObject({
        transferNumber: "TRF-2026-0001",
        status: "partially_received",
        statusLabel: "Partially Received",
        transferModeLabel: "Two-Step Dispatch & Receipt",
        createdByName: "Aarav Operations",
        dispatchedByName: "Aarav Operations",
        lastReceivedByName: null,
        lineCount: 1,
        totalDispatchedQty: 10,
        totalReceivedGoodQty: 4,
        totalDamagedInTransitQty: 1,
        totalCancelledRemainingQty: 0,
        totalRemainingQty: 5,
      });

      // Profiles query only receives company_memberships-verified user IDs
      expect(queriedProfileIds).toEqual([USER_OPS]);

      const transferCall = calls.find(
        (c) => c.table === "inventory_transfers"
      );
      expect(transferCall?.filters).toEqual(
        expect.arrayContaining([
          { op: "eq", args: ["company_id", COMPANY_A] },
          { op: "eq", args: ["status", "partially_received"] },
          { op: "eq", args: ["transfer_mode", "two_step"] },
          { op: "eq", args: ["source_warehouse_id", WH_SRC] },
          { op: "eq", args: ["destination_warehouse_id", WH_DST] },
          { op: "gte", args: ["dispatched_at", "2026-12-01T00:00:00.000Z"] },
          { op: "lte", args: ["dispatched_at", "2026-12-12T23:59:59.999Z"] },
          {
            op: "or",
            args: ["transfer_number.ilike.%TRF-2026%,reason.ilike.%TRF-2026%"],
          },
          { op: "range", args: [0, 9] },
        ])
      );
    });

    it("rejects cross-tenant rows returned unexpectedly from inventory_transfers", async () => {
      const { client } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          return {
            data: [
              {
                id: TRANSFER_1,
                company_id: COMPANY_B,
                transfer_number: "TRF-FOREIGN",
                source_warehouse_id: WH_SRC,
                destination_warehouse_id: WH_DST,
                transfer_mode: "direct",
                status: "received",
                reason: "Foreign",
                notes: null,
                dispatched_by: USER_OPS,
                dispatched_at: "2026-12-10T08:00:00.000Z",
                last_received_by: USER_OPS,
                last_received_at: "2026-12-10T08:00:00.000Z",
                completed_at: "2026-12-10T08:00:00.000Z",
                cancelled_by: null,
                cancelled_at: null,
                cancellation_reason: null,
                created_by: USER_OPS,
                updated_by: USER_OPS,
                created_at: "2026-12-10T08:00:00.000Z",
                updated_at: "2026-12-10T08:00:00.000Z",
              },
            ],
            error: null,
            count: 1,
          };
        }
        return { data: [], error: null };
      });

      const res = await listWarehouseTransfers(
        makeContext("operations"),
        {},
        { supabase: client }
      );
      expect(res.ok).toBe(false);
      expect(res.data.items).toEqual([]);
      expect(res.error).toContain("Cross-tenant");
    });

    it("surfaces schemaPending when Migration 0021 table is absent", async () => {
      const { client } = createMockSupabase(() => ({
        data: null,
        error: {
          code: "42P01",
          message: 'relation "public.inventory_transfers" does not exist',
        },
        count: null,
      }));

      const res = await listWarehouseTransfers(
        makeContext("operations"),
        {},
        { supabase: client }
      );
      expect(res.ok).toBe(false);
      expect(res.schemaPending).toBe(true);
    });

    it("rejects invalid filter inputs without querying Supabase", async () => {
      const { client, calls } = createMockSupabase(() => ({
        data: [],
        error: null,
        count: 0,
      }));

      const res = await listWarehouseTransfers(
        makeContext("operations"),
        { dateFrom: "2026-12-15", dateTo: "2026-12-01" },
        { supabase: client }
      );
      expect(res.ok).toBe(false);
      expect(calls).toHaveLength(0);
    });
  });

  describe("getWarehouseTransferDetail", () => {
    it("fails closed with notFound when transfer belongs to another company or does not exist", async () => {
      const { client } = createMockSupabase(() => ({
        data: null,
        error: null,
      }));

      const res = await getWarehouseTransferDetail(
        makeContext("operations"),
        TRANSFER_1,
        { supabase: client }
      );
      expect(res.ok).toBe(false);
      expect(res.notFound).toBe(true);
      expect(res.data).toBeNull();
    });

    it("loads complete operational detail, serial dispositions, and movements without cost tables", async () => {
      const { client, calls } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          return {
            data: {
              id: TRANSFER_1,
              company_id: COMPANY_A,
              transfer_number: "TRF-2026-0002",
              source_warehouse_id: WH_SRC,
              destination_warehouse_id: WH_DST,
              transfer_mode: "two_step",
              status: "dispatched",
              reason: "Branch stock transfer",
              notes: "2 inverters",
              dispatched_by: USER_OPS,
              dispatched_at: "2026-12-11T09:00:00.000Z",
              last_received_by: null,
              last_received_at: null,
              completed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              cancellation_reason: null,
              created_by: USER_OPS,
              updated_by: USER_OPS,
              created_at: "2026-12-11T09:00:00.000Z",
              updated_at: "2026-12-11T09:00:00.000Z",
            },
            error: null,
          };
        }
        if (call.table === "inventory_transfer_lines") {
          return {
            data: [
              {
                id: LINE_1,
                company_id: COMPANY_A,
                transfer_id: TRANSFER_1,
                company_product_id: PROD_SERIAL,
                dispatched_qty: 1,
                received_good_qty: 0,
                damaged_in_transit_qty: 0,
                cancelled_remaining_qty: 0,
                notes: "Check seal",
                created_at: "2026-12-11T09:00:00.000Z",
                updated_at: "2026-12-11T09:00:00.000Z",
              },
            ],
            error: null,
          };
        }
        if (call.table === "inventory_transfer_serials") {
          return {
            data: [
              {
                id: SERIAL_LINK_1,
                company_id: COMPANY_A,
                transfer_line_id: LINE_1,
                company_product_id: PROD_SERIAL,
                serial_id: SERIAL_1,
                disposition: "in_transit",
                movement_out_id: null,
                movement_in_id: null,
                damage_movement_id: null,
                settled_by: null,
                settled_at: null,
                created_at: "2026-12-11T09:00:00.000Z",
                updated_at: "2026-12-11T09:00:00.000Z",
              },
            ],
            error: null,
          };
        }
        if (call.table === "warehouses") {
          return {
            data: [
              {
                id: WH_SRC,
                company_id: COMPANY_A,
                name: "Pune Hub",
                code: "PUN",
                warehouse_type: "main",
                is_active: true,
              },
              {
                id: WH_DST,
                company_id: COMPANY_A,
                name: "Nashik Depot",
                code: "NSK",
                warehouse_type: "branch",
                is_active: true,
              },
            ],
            error: null,
          };
        }
        if (call.table === "inventory_movements") {
          return {
            data: [
              {
                id: MOV_OUT,
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_SRC,
                source_warehouse_id: WH_SRC,
                destination_warehouse_id: WH_DST,
                transfer_group_id: TRANSFER_1,
                project_id: null,
                movement_type: "warehouse_transfer_out",
                quantity: 1,
                reference_type: "warehouse_transfer",
                reference_id: TRANSFER_1,
                reason: "Branch stock transfer",
                notes: null,
                created_by: USER_OPS,
                created_at: "2026-12-11T09:00:00.000Z",
              },
              {
                id: "79797979-7979-4797-8797-797979797979",
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_DST,
                source_warehouse_id: WH_SRC,
                destination_warehouse_id: WH_DST,
                transfer_group_id: TRANSFER_1,
                project_id: null,
                movement_type: "warehouse_transfer_in",
                quantity: 1,
                reference_type: "warehouse_transfer",
                reference_id: TRANSFER_1,
                reason: "Branch stock transfer",
                notes: null,
                created_by: USER_OPS,
                created_at: "2026-12-11T10:00:00.000Z",
              },
              {
                id: "7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a",
                company_id: COMPANY_A,
                company_product_id: PROD_SERIAL,
                warehouse_id: WH_DST,
                source_warehouse_id: null,
                destination_warehouse_id: null,
                transfer_group_id: null,
                project_id: null,
                movement_type: "damage_mark",
                quantity: 1,
                reference_type: "warehouse_transfer",
                reference_id: TRANSFER_1,
                reason: "Damaged in transit",
                notes: null,
                created_by: USER_OPS,
                created_at: "2026-12-11T10:05:00.000Z",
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
                name: "Sungrow 5kW Inverter",
                sku: "SG-5K",
                category: "inverter",
                product_type: "on_grid",
                brand: "Sungrow",
                model_number: "SG5.0RS",
                unit_of_measure: "nos",
                is_archived: false,
                is_serial_tracked: true,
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
                serial_number: "SN-SG-0001",
                status: "in_transit",
              },
            ],
            error: null,
          };
        }
        if (call.table === "company_memberships") {
          return {
            data: [{ company_id: COMPANY_A, user_id: USER_OPS }],
            error: null,
          };
        }
        if (call.table === "profiles") {
          return {
            data: [{ id: USER_OPS, full_name: "Aarav Operations" }],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await getWarehouseTransferDetail(
        makeContext("operations"),
        TRANSFER_1,
        { supabase: client }
      );

      expect(res.ok).toBe(true);
      expect(res.data?.transfer.transferNumber).toBe("TRF-2026-0002");
      expect(res.data?.lines[0]).toMatchObject({
        dispatchedQty: 1,
        remainingQty: 1,
        isClosed: false,
      });
      expect(res.data?.lines[0]?.serials[0]).toMatchObject({
        serialId: SERIAL_1,
        serialNumber: "SN-SG-0001",
        disposition: "in_transit",
        dispositionLabel: "In Transit",
      });
      expect(res.data?.movements).toHaveLength(3);
      expect(res.data?.movements[0]).toMatchObject({
        companyProductId: PROD_SERIAL,
        movementType: "warehouse_transfer_out",
        direction: "out",
        quantity: 1,
        createdBy: USER_OPS,
        createdByName: "Aarav Operations",
      });
      expect(res.data?.movements[1]).toMatchObject({
        movementType: "warehouse_transfer_in",
        direction: "in",
        quantity: 1,
        createdByName: "Aarav Operations",
      });
      expect(res.data?.movements[2]).toMatchObject({
        movementType: "damage_mark",
        direction: "quarantine",
        quantity: 1,
      });

      const productSelect =
        calls.find((c) => c.table === "company_products")?.selectColumns ?? "";
      expect(productSelect).not.toContain("purchase_cost");
      expect(productSelect).not.toContain("selling_price");
      expect(
        calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);
    });
  });

  describe("getTransferOperationContext", () => {
    it("subtracts reserved_qty and excludes fully reserved or archived stock", async () => {
      const { client, calls } = createMockSupabase((call) => {
        if (call.table === "warehouses") {
          return {
            data: [
              {
                id: WH_SRC,
                company_id: COMPANY_A,
                name: "Main Warehouse",
                code: "MAIN",
                warehouse_type: "main",
                is_default: true,
                is_active: true,
                city: "Pune",
                state: "MH",
              },
              {
                id: WH_DST,
                company_id: COMPANY_A,
                name: "Nashik Depot",
                code: "NSK",
                warehouse_type: "branch",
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
                name: "DC Cable",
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
        if (call.table === "inventory_balances") {
          return {
            data: [
              {
                id: "bal-null-reorder",
                company_id: COMPANY_A,
                warehouse_id: WH_SRC,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 10,
                reserved_qty: 4,
                damaged_qty: 1,
                reorder_level: null,
                updated_at: "2026-12-11T09:00:00.000Z",
              },
              {
                id: "bal-zero-reorder",
                company_id: COMPANY_A,
                warehouse_id: WH_DST,
                company_product_id: PROD_SERIAL,
                on_hand_qty: 8,
                reserved_qty: 1,
                damaged_qty: 0,
                reorder_level: 0,
                updated_at: "2026-12-11T09:00:00.000Z",
              },
              {
                id: "bal-positive-reorder",
                company_id: COMPANY_A,
                warehouse_id: WH_DST,
                company_product_id: PROD_BULK,
                on_hand_qty: 12,
                reserved_qty: 2,
                damaged_qty: 0,
                reorder_level: 5,
                updated_at: "2026-12-11T09:00:00.000Z",
              },
              {
                id: "bal-fully-reserved",
                company_id: COMPANY_A,
                warehouse_id: WH_SRC,
                company_product_id: PROD_BULK,
                on_hand_qty: 5,
                reserved_qty: 5,
                damaged_qty: 0,
                reorder_level: 0,
                updated_at: "2026-12-11T09:00:00.000Z",
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await getTransferOperationContext(makeContext("operations"), {
        supabase: client,
      });

      expect(res.ok).toBe(true);
      expect(res.data.sourceBalances).toHaveLength(3);
      expect(res.data.sourceBalances[0]).toMatchObject({
        companyProductId: PROD_SERIAL,
        onHandQty: 10,
        reservedQty: 4,
        availableQty: 6,
        reorderLevel: null,
      });
      expect(res.data.sourceBalances[1]).toMatchObject({
        warehouseId: WH_DST,
        companyProductId: PROD_SERIAL,
        availableQty: 7,
        reorderLevel: 0,
      });
      expect(res.data.sourceBalances[2]).toMatchObject({
        warehouseId: WH_DST,
        companyProductId: PROD_BULK,
        availableQty: 10,
        reorderLevel: 5,
      });
      const balanceCall = calls.find((c) => c.table === "inventory_balances");
      expect(balanceCall?.selectColumns).toContain("company_product_id");
      expect(balanceCall?.selectColumns).not.toMatch(/\bproduct_id\b/);
      expect(balanceCall?.filters).toEqual(
        expect.arrayContaining([
          { op: "order", args: ["company_product_id", { ascending: true }] },
        ])
      );
      expect(
        calls.some(
          (c) =>
            c.table === "inventory_valuations" ||
            c.table === "inventory_movement_costs"
        )
      ).toBe(false);
    });

    it("rejects nonexistent columns via schema-aware mock across select and order", () => {
      const { client } = createMockSupabase(() => ({ data: [], error: null }));

      expect(() =>
        (client as unknown as { from: (t: string) => { select: (c: string) => void } })
          .from("inventory_movements")
          .select("id, product_id, quantity_delta, performed_by")
      ).toThrow(/nonexistent column/i);

      expect(() =>
        (client as unknown as { from: (t: string) => { select: (c: string) => void } })
          .from("inventory_balances")
          .select("id, product_id")
      ).toThrow(/nonexistent column "product_id"/i);

      expect(() =>
        (client as unknown as { from: (t: string) => { order: (c: string) => void } })
          .from("inventory_balances")
          .order("product_id")
      ).toThrow(/nonexistent column "product_id"/i);
    });
  });

  describe("Actor profile chunking and clamped pagination", () => {
    it("skips membership/profile queries when actor IDs are empty and merges 100 vs >100 chunks deterministically", async () => {
      // Case 1: Empty UUID actor IDs -> zero membership/profile calls
      const { client: emptyClient, calls: emptyCalls } = createMockSupabase(
        (call) => {
          if (call.table === "inventory_transfers") {
            return {
              data: [
                {
                  id: TRANSFER_1,
                  company_id: COMPANY_A,
                  transfer_number: "TRF-EMPTY-ACTOR",
                  source_warehouse_id: WH_SRC,
                  destination_warehouse_id: WH_DST,
                  transfer_mode: "two_step",
                  status: "dispatched",
                  reason: "Check empty actor",
                  notes: null,
                  dispatched_by: "not-a-uuid",
                  dispatched_at: "2026-12-10T08:00:00.000Z",
                  last_received_by: null,
                  last_received_at: null,
                  completed_at: null,
                  cancelled_by: null,
                  cancelled_at: null,
                  cancellation_reason: null,
                  created_by: "not-a-uuid",
                  updated_by: USER_OPS,
                  created_at: "2026-12-10T08:00:00.000Z",
                  updated_at: "2026-12-10T08:00:00.000Z",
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
                  id: WH_SRC,
                  company_id: COMPANY_A,
                  name: "Src",
                  code: "S1",
                  warehouse_type: "main",
                  is_active: true,
                },
                {
                  id: WH_DST,
                  company_id: COMPANY_A,
                  name: "Dst",
                  code: "D1",
                  warehouse_type: "branch",
                  is_active: true,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        }
      );

      const emptyRes = await listWarehouseTransfers(
        makeContext("operations"),
        {},
        { supabase: emptyClient }
      );
      expect(emptyRes.ok).toBe(true);
      expect(
        emptyCalls.some(
          (c) => c.table === "company_memberships" || c.table === "profiles"
        )
      ).toBe(false);

      // Case 2: Exactly 100 verified IDs -> 1 profile chunk of 100
      const makeActorUuid = (idx: number) =>
        `00000000-0000-4000-8000-${idx.toString(16).padStart(12, "0")}`;
      const exactly100Actors = Array.from({ length: 100 }, (_, i) =>
        makeActorUuid(i + 1)
      );

      const profileChunkSizes100: number[] = [];
      const { client: client100 } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          return {
            data: exactly100Actors.map((actorId, i) => ({
              id: `10000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
              company_id: COMPANY_A,
              transfer_number: `TRF-100-${i + 1}`,
              source_warehouse_id: WH_SRC,
              destination_warehouse_id: WH_DST,
              transfer_mode: "two_step",
              status: "dispatched",
              reason: "100 actor check",
              notes: null,
              dispatched_by: actorId,
              dispatched_at: "2026-12-10T08:00:00.000Z",
              last_received_by: null,
              last_received_at: null,
              completed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              cancellation_reason: null,
              created_by: actorId,
              updated_by: actorId,
              created_at: "2026-12-10T08:00:00.000Z",
              updated_at: "2026-12-10T08:00:00.000Z",
            })),
            error: null,
            count: 100,
          };
        }
        if (call.table === "company_memberships") {
          const inArg = call.filters.find((f) => f.op === "in")?.args[1] as
            | string[]
            | undefined;
          return {
            data: (inArg ?? []).map((userId) => ({
              company_id: COMPANY_A,
              user_id: userId,
            })),
            error: null,
          };
        }
        if (call.table === "profiles") {
          const inArg = call.filters.find((f) => f.op === "in")?.args[1] as
            | string[]
            | undefined;
          const chunk = inArg ?? [];
          profileChunkSizes100.push(chunk.length);
          return {
            data: chunk.map((id) => ({ id, full_name: `User ${id.slice(-4)}` })),
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res100 = await listWarehouseTransfers(
        makeContext("operations"),
        { pageSize: 100 },
        { supabase: client100 }
      );
      expect(res100.ok).toBe(true);
      expect(profileChunkSizes100).toEqual([100]);

      // Case 3: >100 verified IDs (150 verified + 1 unverified foreign) and 1 failed profile chunk
      const actors150 = Array.from({ length: 150 }, (_, i) =>
        makeActorUuid(i + 200)
      );
      const profileChunkCalls: string[][] = [];
      let profileCallIndex = 0;

      const { client: client150 } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          return {
            data: actors150.slice(0, 75).map((actorA, i) => ({
              id: `20000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
              company_id: COMPANY_A,
              transfer_number: `TRF-150-${i + 1}`,
              source_warehouse_id: WH_SRC,
              destination_warehouse_id: WH_DST,
              transfer_mode: "two_step",
              status: "dispatched",
              reason: "Multi-chunk actors",
              notes: null,
              dispatched_by: actors150[i + 75],
              dispatched_at: "2026-12-10T08:00:00.000Z",
              last_received_by: USER_FOREIGN,
              last_received_at: null,
              completed_at: null,
              cancelled_by: null,
              cancelled_at: null,
              cancellation_reason: null,
              created_by: actorA,
              updated_by: actorA,
              created_at: "2026-12-10T08:00:00.000Z",
              updated_at: "2026-12-10T08:00:00.000Z",
            })),
            error: null,
            count: 75,
          };
        }
        if (call.table === "company_memberships") {
          const inArg = call.filters.find((f) => f.op === "in")?.args[1] as
            | string[]
            | undefined;
          return {
            data: (inArg ?? [])
              .filter((id) => id !== USER_FOREIGN)
              .map((userId) => ({ company_id: COMPANY_A, user_id: userId })),
            error: null,
          };
        }
        if (call.table === "profiles") {
          const inArg = (call.filters.find((f) => f.op === "in")?.args[1] ??
            []) as string[];
          profileChunkCalls.push(inArg);
          const idx = profileCallIndex++;
          if (idx === 1) {
            return {
              data: null,
              error: { code: "57014", message: "transient chunk failure" },
            };
          }
          return {
            data: [
              ...inArg.map((id) => ({ id, full_name: `Verified ${id.slice(-4)}` })),
              { id: USER_FOREIGN, full_name: "Foreign Should Never Leak" },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res150 = await listWarehouseTransfers(
        makeContext("operations"),
        { pageSize: 100 },
        { supabase: client150 }
      );
      expect(res150.ok).toBe(true);
      expect(profileChunkCalls.map((c) => c.length)).toEqual([100, 50]);
      // Unverified USER_FOREIGN never passed to profiles .in()
      expect(profileChunkCalls.flat()).not.toContain(USER_FOREIGN);
      expect(res150.data.items[0]?.lastReceivedByName).toBeNull();
      // First chunk (first 100 sorted IDs) resolved, second chunk fell back cleanly to null
      expect(res150.data.items[0]?.createdByName).toBe(
        `Verified ${actors150[0]!.slice(-4)}`
      );
      expect(res150.data.items[25]?.dispatchedByName).toBeNull();
    });

    it("clamps requested page > totalPages and re-queries the clamped range", async () => {
      const requestedRanges: Array<[number, number]> = [];
      let transferCalls = 0;

      const { client } = createMockSupabase((call) => {
        if (call.table === "inventory_transfers") {
          transferCalls += 1;
          const rangeArg = call.filters.find((f) => f.op === "range")?.args as
            | [number, number]
            | undefined;
          if (rangeArg) {
            requestedRanges.push(rangeArg);
          }
          return {
            data:
              transferCalls === 1
                ? []
                : [
                    {
                      id: TRANSFER_1,
                      company_id: COMPANY_A,
                      transfer_number: "TRF-PAGE-2",
                      source_warehouse_id: WH_SRC,
                      destination_warehouse_id: WH_DST,
                      transfer_mode: "direct",
                      status: "received",
                      reason: "Clamped page transfer",
                      notes: null,
                      dispatched_by: USER_OPS,
                      dispatched_at: "2026-12-10T08:00:00.000Z",
                      last_received_by: USER_OPS,
                      last_received_at: "2026-12-10T08:00:00.000Z",
                      completed_at: "2026-12-10T08:00:00.000Z",
                      cancelled_by: null,
                      cancelled_at: null,
                      cancellation_reason: null,
                      created_by: USER_OPS,
                      updated_by: USER_OPS,
                      created_at: "2026-12-10T08:00:00.000Z",
                      updated_at: "2026-12-10T08:00:00.000Z",
                    },
                  ],
            error: null,
            count: 15,
          };
        }
        return { data: [], error: null };
      });

      const res = await listWarehouseTransfers(
        makeContext("operations"),
        { page: 5, pageSize: 10 },
        { supabase: client }
      );

      expect(res.ok).toBe(true);
      expect(requestedRanges).toEqual([
        [40, 49],
        [10, 19],
      ]);
      expect(res.data.pagination).toMatchObject({
        page: 2,
        pageSize: 10,
        totalCount: 15,
        totalPages: 2,
      });
      expect(res.data.items).toHaveLength(1);
      expect(res.data.items[0]?.transferNumber).toBe("TRF-PAGE-2");
    });
  });

  describe("Serial helper queries", () => {
    it("listTransferAvailableSerials returns only available source-warehouse serials", async () => {
      const { client } = createMockSupabase((call) => {
        if (call.table === "warehouses") {
          return {
            data: { id: WH_SRC, company_id: COMPANY_A, is_active: true },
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
        if (call.table === "inventory_serial_numbers") {
          return {
            data: [
              {
                id: SERIAL_1,
                company_id: COMPANY_A,
                warehouse_id: WH_SRC,
                company_product_id: PROD_SERIAL,
                serial_number: "SN-001",
                status: "available",
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await listTransferAvailableSerials(
        makeContext("operations"),
        { warehouseId: WH_SRC, companyProductId: PROD_SERIAL },
        { supabase: client }
      );
      expect(res.ok).toBe(true);
      expect(res.items).toEqual([
        { id: SERIAL_1, serialNumber: "SN-001", status: "available" },
      ]);
    });

    it("listTransferLineInTransitSerials returns in_transit serials and fails closed on missing lines", async () => {
      const { client: missingClient } = createMockSupabase(() => ({
        data: null,
        error: null,
      }));
      const missingRes = await listTransferLineInTransitSerials(
        makeContext("operations"),
        LINE_1,
        { supabase: missingClient }
      );
      expect(missingRes.ok).toBe(false);
      expect(missingRes.notFound).toBe(true);

      const { client } = createMockSupabase((call) => {
        if (call.table === "inventory_transfer_lines") {
          return {
            data: {
              id: LINE_1,
              company_id: COMPANY_A,
              transfer_id: TRANSFER_1,
              company_product_id: PROD_SERIAL,
            },
            error: null,
          };
        }
        if (call.table === "inventory_transfer_serials") {
          return {
            data: [
              {
                id: SERIAL_LINK_1,
                company_id: COMPANY_A,
                transfer_line_id: LINE_1,
                company_product_id: PROD_SERIAL,
                serial_id: SERIAL_1,
                disposition: "in_transit",
                movement_out_id: null,
                movement_in_id: null,
                damage_movement_id: null,
                settled_by: null,
                settled_at: null,
                created_at: "2026-12-11T09:00:00.000Z",
                updated_at: "2026-12-11T09:00:00.000Z",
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
                serial_number: "SN-001",
                status: "in_transit",
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await listTransferLineInTransitSerials(
        makeContext("operations"),
        LINE_1,
        { supabase: client }
      );
      expect(res.ok).toBe(true);
      expect(res.items).toEqual([
        {
          id: SERIAL_LINK_1,
          serialId: SERIAL_1,
          serialNumber: "SN-001",
          disposition: "in_transit",
          updatedAt: "2026-12-11T09:00:00.000Z",
        },
      ]);
    });
  });
});
