import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";

vi.mock("server-only", () => ({}));

const {
  mockRevalidatePath,
  mockGetUser,
  mockCreateSupabaseServerClient,
  mockGetActiveModuleContext,
  mockRpc,
} = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockGetUser: vi.fn(),
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetActiveModuleContext: vi.fn(),
  mockRpc: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateSupabaseServerClient,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

import {
  cancelWarehouseTransferAction,
  dispatchWarehouseTransferAction,
  receiveWarehouseTransferAction,
  transferInventoryDirectAction,
} from "@/lib/inventory/transferActions";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const SRC_WH_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DST_WH_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PRODUCT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TRANSFER_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const LINE_ID = "12121212-1212-4121-8121-121212121212";
const MOV_OUT_ID = "78787878-7878-4787-8787-787878787878";
const MOV_IN_ID = "89898989-8989-4898-8898-898989898989";
const MOV_DMG_ID = "90909090-9090-4909-8909-909090909090";
const SUBMISSION_TOKEN = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";

function mockSessionAs(
  role: WorkspaceAuthorizationContext["role"] | null,
  status: "ready" | "no_user" | "no_company" = "ready"
) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: mockGetUser },
    rpc: mockRpc,
  });

  if (status === "no_user" || !role) {
    mockGetUser.mockResolvedValue({
      data: { user: null },
      error: { message: "Not signed in" },
    });
    return;
  }

  const fakeUser = { id: USER_ID, email: "ops@swaffysolar.test" };
  mockGetUser.mockResolvedValue({
    data: { user: fakeUser },
    error: null,
  });

  if (status === "no_company") {
    mockGetActiveModuleContext.mockResolvedValue({
      status: "needs_onboarding",
    });
    return;
  }

  mockGetActiveModuleContext.mockResolvedValue({
    status: "ready",
    authContext: {
      userId: USER_ID,
      companyId: COMPANY_ID,
      role,
      status: "active",
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Stage 2H Step 2 — Transfer Server Actions (Mocked Supabase)", () => {
  describe("Authorization & server-derived tenant boundary", () => {
    it("denies unauthenticated users across all 4 transfer actions without calling RPC", async () => {
      mockSessionAs(null, "no_user");

      const dispatchRes = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 2 }],
        reason: "Stock rebalance",
      });
      const directRes = await transferInventoryDirectAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 2 }],
        reason: "Direct handover",
      });
      const receiveRes = await receiveWarehouseTransferAction({
        transferId: TRANSFER_ID,
        lineReceipts: [{ transferLineId: LINE_ID, receivedGoodQty: 2 }],
      });
      const cancelRes = await cancelWarehouseTransferAction({
        transferId: TRANSFER_ID,
        reason: "Vehicle unavailable",
      });

      for (const res of [dispatchRes, directRes, receiveRes, cancelRes]) {
        expect(res.status).toBe("error");
        if (res.status === "error") {
          expect(res.errorCode).toBe("permission_denied");
        }
      }
      expect(mockRpc).not.toHaveBeenCalled();
    });

    it("denies finance and non-inventory roles from mutating transfers", async () => {
      for (const role of [
        "finance",
        "project_manager",
        "sales_manager",
        "sales_executive",
        "surveyor",
        "service",
      ] as const) {
        mockSessionAs(role);

        const res = await dispatchWarehouseTransferAction({
          sourceWarehouseId: SRC_WH_ID,
          destinationWarehouseId: DST_WH_ID,
          lines: [{ companyProductId: PRODUCT_ID, quantity: 1 }],
          reason: "Unauthorized attempt",
        });

        expect(res.status).toBe("error");
        if (res.status === "error") {
          expect(res.errorCode).toBe("permission_denied");
        }
        expect(mockRpc).not.toHaveBeenCalled();
      }
    });

    it("permits owner, company_admin, and operations roles", async () => {
      for (const role of ["owner", "company_admin", "operations"] as const) {
        vi.clearAllMocks();
        mockSessionAs(role);
        mockRpc.mockResolvedValue({
          data: {
            transferId: TRANSFER_ID,
            transferNumber: "TRF-2026-0100",
            status: "dispatched",
            transferMode: "two_step",
            lineCount: 1,
            totalDispatchedQty: 2,
            alreadyApplied: false,
          },
          error: null,
        });

        const res = await dispatchWarehouseTransferAction({
          sourceWarehouseId: SRC_WH_ID,
          destinationWarehouseId: DST_WH_ID,
          lines: [{ companyProductId: PRODUCT_ID, quantity: 2 }],
          reason: "Authorized dispatch",
        });

        expect(res.status).toBe("ok");
        expect(mockRpc).toHaveBeenCalledWith(
          "dispatch_warehouse_transfer_atomic",
          expect.objectContaining({ p_company_id: COMPANY_ID })
        );
      }
    });
  });

  describe("dispatchWarehouseTransferAction", () => {
    it("returns validation_error when warehouses match or serial counts mismatch", async () => {
      mockSessionAs("operations");

      const sameWh = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: SRC_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 1 }],
        reason: "Invalid same warehouse",
      });
      expect(sameWh.status).toBe("validation_error");

      const badSerialCount = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [
          {
            companyProductId: PRODUCT_ID,
            quantity: 2,
            serialNumbers: ["SN-001"],
          },
        ],
        reason: "Mismatched serials",
      });
      expect(badSerialCount.status).toBe("validation_error");
      expect(mockRpc).not.toHaveBeenCalled();
    });

    it("passes explicit or deterministic fallback submissionToken, swallows revalidatePath throws, and exposes zero financial fields", async () => {
      mockSessionAs("operations");
      mockRevalidatePath.mockImplementation(() => {
        throw new Error("cache disabled in unit test");
      });

      mockRpc.mockResolvedValue({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0101",
          status: "dispatched",
          transferMode: "two_step",
          lineCount: 1,
          totalDispatchedQty: 2,
          alreadyApplied: false,
        },
        error: null,
      });

      const payload = {
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [
          {
            companyProductId: PRODUCT_ID,
            quantity: 2,
            serialNumbers: ["SN-001", "SN-002"],
            notes: "Boxed",
          },
        ],
        reason: "Dispatch to Nashik",
        notes: "Truck #4",
      };

      const res1 = await dispatchWarehouseTransferAction(payload);
      const res2 = await dispatchWarehouseTransferAction(payload);

      expect(res1.status).toBe("ok");
      expect(res2.status).toBe("ok");

      const firstToken = mockRpc.mock.calls[0]?.[1]?.p_submission_token;
      const secondToken = mockRpc.mock.calls[1]?.[1]?.p_submission_token;
      expect(typeof firstToken).toBe("string");
      expect(firstToken).not.toBe(secondToken);

      const explicitRes = await dispatchWarehouseTransferAction({
        ...payload,
        submissionToken: SUBMISSION_TOKEN,
      });
      expect(explicitRes.status).toBe("ok");
      expect(mockRpc.mock.calls[2]?.[1]?.p_submission_token).toBe(
        SUBMISSION_TOKEN
      );
      expect(JSON.stringify(explicitRes)).not.toContain("cost");
      expect(JSON.stringify(explicitRes)).not.toContain("valuation");
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory/transfers");
      expect(mockRevalidatePath).toHaveBeenCalledWith(
        `/inventory/transfers/${TRANSFER_ID}`
      );
    });

    it("maps DB errors accurately via Stage 2F error classifier", async () => {
      mockSessionAs("operations");
      mockRpc.mockResolvedValue({
        data: null,
        error: {
          code: "P0001",
          message:
            "Insufficient available stock in source warehouse to dispatch transfer.",
        },
      });

      const res = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 999 }],
        reason: "Excess qty",
      });

      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.errorCode).toBe("validation_error");
      }
    });

    it("maps 23505 submission-token payload conflicts and rejects malformed dispatch RPC payloads", async () => {
      mockSessionAs("operations");
      mockRpc.mockResolvedValueOnce({
        data: null,
        error: {
          code: "23505",
          message:
            "Submission token was already used with a different transfer payload.",
        },
      });

      const conflictRes = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 1 }],
        reason: "Retry with altered payload",
        submissionToken: SUBMISSION_TOKEN,
      });

      expect(conflictRes.status).toBe("error");
      if (conflictRes.status === "error") {
        expect(conflictRes.errorCode).toBe("conflict");
      }

      mockRpc.mockResolvedValueOnce({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-BAD",
          status: "dispatched",
          transferMode: "two_step",
          lineCount: 0,
          totalDispatchedQty: 1,
          alreadyApplied: false,
        },
        error: null,
      });

      const malformedDispatch = await dispatchWarehouseTransferAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 1 }],
        reason: "Malformed reply test",
      });

      expect(malformedDispatch.status).toBe("error");
      if (malformedDispatch.status === "error") {
        expect(malformedDispatch.errorCode).toBe("unexpected");
      }
    });
  });

  describe("transferInventoryDirectAction", () => {
    it("calls transfer_inventory_direct_atomic once and parses settledLines", async () => {
      mockSessionAs("company_admin");
      mockRpc.mockResolvedValue({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0102",
          status: "received",
          transferMode: "direct",
          settledLines: [
            {
              transferLineId: LINE_ID,
              companyProductId: PRODUCT_ID,
              quantity: 5,
              movementOutId: MOV_OUT_ID,
              movementInId: MOV_IN_ID,
            },
          ],
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await transferInventoryDirectAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 5 }],
        reason: "Walk-in depot pickup",
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.data.transferMode).toBe("direct");
        expect(res.data.settledLines).toHaveLength(1);
      }
      expect(mockRpc).toHaveBeenCalledTimes(1);
      expect(mockRpc.mock.calls[0]?.[0]).toBe("transfer_inventory_direct_atomic");
    });

    it("rejects malformed direct transfer RPC responses cleanly", async () => {
      mockSessionAs("operations");
      mockRpc.mockResolvedValue({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-BAD",
          status: "received",
          transferMode: "direct",
          settledLines: [],
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await transferInventoryDirectAction({
        sourceWarehouseId: SRC_WH_ID,
        destinationWarehouseId: DST_WH_ID,
        lines: [{ companyProductId: PRODUCT_ID, quantity: 1 }],
        reason: "Bad RPC response check",
      });

      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.errorCode).toBe("unexpected");
      }
    });
  });

  describe("receiveWarehouseTransferAction", () => {
    it("supports split good + damaged-in-transit receipts with separate serial lists", async () => {
      mockSessionAs("operations");
      mockRpc.mockResolvedValue({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0103",
          status: "partially_received",
          settledLines: [
            {
              transferLineId: LINE_ID,
              receivedGoodQty: 1,
              damagedInTransitQty: 1,
              movementOutId: MOV_OUT_ID,
              movementInId: MOV_IN_ID,
              damageMovementId: MOV_DMG_ID,
            },
          ],
          remainingTotalQty: 2,
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await receiveWarehouseTransferAction({
        transferId: TRANSFER_ID,
        lineReceipts: [
          {
            transferLineId: LINE_ID,
            receivedGoodQty: 1,
            damagedInTransitQty: 1,
            goodSerialNumbers: ["SN-GOOD-1"],
            damagedSerialNumbers: ["SN-DMG-1"],
          },
        ],
        notes: "One inverter cracked during unloading",
        submissionToken: SUBMISSION_TOKEN,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.data.status).toBe("partially_received");
        expect(res.data.remainingTotalQty).toBe(2);
        expect(res.data.settledLines[0]?.damageMovementId).toBe(MOV_DMG_ID);
      }
      expect(mockRpc).toHaveBeenCalledWith("receive_warehouse_transfer_atomic", {
        p_company_id: COMPANY_ID,
        p_transfer_id: TRANSFER_ID,
        p_line_receipts: [
          {
            transferLineId: LINE_ID,
            receivedGoodQty: 1,
            damagedInTransitQty: 1,
            goodSerialNumbers: ["SN-GOOD-1"],
            damagedSerialNumbers: ["SN-DMG-1"],
          },
        ],
        p_notes: "One inverter cracked during unloading",
        p_submission_token: SUBMISSION_TOKEN,
      });
    });

    it("rejects overlapping good/damaged serials and missing damageMovementId in RPC reply", async () => {
      mockSessionAs("operations");

      const overlap = await receiveWarehouseTransferAction({
        transferId: TRANSFER_ID,
        lineReceipts: [
          {
            transferLineId: LINE_ID,
            receivedGoodQty: 1,
            damagedInTransitQty: 1,
            goodSerialNumbers: ["SN-DUP"],
            damagedSerialNumbers: ["SN-DUP"],
          },
        ],
      });
      expect(overlap.status).toBe("validation_error");
      expect(mockRpc).not.toHaveBeenCalled();

      mockRpc.mockResolvedValue({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0103",
          status: "received",
          settledLines: [
            {
              transferLineId: LINE_ID,
              receivedGoodQty: 0,
              damagedInTransitQty: 1,
              movementOutId: MOV_OUT_ID,
              movementInId: MOV_IN_ID,
              damageMovementId: null,
            },
          ],
          remainingTotalQty: 0,
          alreadyApplied: false,
        },
        error: null,
      });

      const invalidRpc = await receiveWarehouseTransferAction({
        transferId: TRANSFER_ID,
        lineReceipts: [
          {
            transferLineId: LINE_ID,
            receivedGoodQty: 0,
            damagedInTransitQty: 1,
          },
        ],
      });
      expect(invalidRpc.status).toBe("error");
      if (invalidRpc.status === "error") {
        expect(invalidRpc.errorCode).toBe("unexpected");
      }
    });
  });

  describe("cancelWarehouseTransferAction", () => {
    it("handles cancelled and closed_short outcomes cleanly", async () => {
      mockSessionAs("owner");
      mockRpc.mockResolvedValueOnce({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0104",
          status: "cancelled",
          releasedQty: 4,
          alreadyApplied: false,
        },
        error: null,
      });
      mockRpc.mockResolvedValueOnce({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0105",
          status: "closed_short",
          releasedQty: 2,
          alreadyApplied: true,
        },
        error: null,
      });

      const cancelled = await cancelWarehouseTransferAction({
        transferId: TRANSFER_ID,
        reason: "Order cancelled by site",
      });
      const closedShort = await cancelWarehouseTransferAction({
        transferId: TRANSFER_ID,
        reason: "Remaining units cancelled",
        submissionToken: SUBMISSION_TOKEN,
      });

      expect(cancelled.status).toBe("ok");
      if (cancelled.status === "ok") {
        expect(cancelled.data.status).toBe("cancelled");
        expect(cancelled.data.releasedQty).toBe(4);
      }

      expect(closedShort.status).toBe("ok");
      if (closedShort.status === "ok") {
        expect(closedShort.data.status).toBe("closed_short");
        expect(closedShort.data.alreadyApplied).toBe(true);
      }
    });

    it("rejects malformed cancellation RPC responses", async () => {
      mockSessionAs("operations");
      mockRpc.mockResolvedValueOnce({
        data: {
          transferId: TRANSFER_ID,
          transferNumber: "TRF-2026-0106",
          status: "cancelled",
          releasedQty: 0,
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await cancelWarehouseTransferAction({
        transferId: TRANSFER_ID,
        reason: "Invalid zero release",
      });

      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.errorCode).toBe("unexpected");
      }
    });
  });
});
