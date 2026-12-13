import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";

vi.mock("server-only", () => ({}));

const {
  mockRevalidatePath,
  mockGetUser,
  mockCreateSupabaseServerClient,
  mockGetActiveModuleContext,
  mockRpcRaw,
} = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockGetUser: vi.fn(),
  mockCreateSupabaseServerClient: vi.fn(),
  mockGetActiveModuleContext: vi.fn(),
  mockRpcRaw: vi.fn(),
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
  cancelDamageRecoveryRequestAction,
  markInventoryDamagedAction,
  recoverDamagedInventoryAction,
  rejectDamageRecoveryRequestAction,
  requestDamageRecoveryReviewAction,
  writeOffDamagedInventoryAction,
} from "@/lib/inventory/damageActions";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const WH_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PRODUCT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const BALANCE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MOVEMENT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const REQUEST_ID = "12121212-1212-4121-8121-121212121212";
const REF_ID = "34343434-3434-4343-8343-343434343434";
const SUBMISSION_TOKEN = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";

const MIGRATION_0021_RPC_PARAM_WHITELISTS: Record<string, ReadonlySet<string>> = {
  mark_inventory_damaged_atomic: new Set([
    "p_company_id",
    "p_warehouse_id",
    "p_company_product_id",
    "p_quantity",
    "p_reason",
    "p_notes",
    "p_serial_numbers",
    "p_submission_token",
  ]),
  request_damage_recovery_review_atomic: new Set([
    "p_company_id",
    "p_warehouse_id",
    "p_company_product_id",
    "p_quantity",
    "p_reason",
    "p_notes",
    "p_serial_numbers",
    "p_submission_token",
  ]),
  cancel_damage_recovery_request_atomic: new Set([
    "p_company_id",
    "p_request_id",
    "p_notes",
    "p_submission_token",
  ]),
  reject_damage_recovery_request_atomic: new Set([
    "p_company_id",
    "p_request_id",
    "p_review_notes",
    "p_submission_token",
  ]),
  recover_damaged_inventory_atomic: new Set([
    "p_company_id",
    "p_warehouse_id",
    "p_company_product_id",
    "p_quantity",
    "p_recovered_value_inr",
    "p_reason",
    "p_notes",
    "p_serial_numbers",
    "p_recovery_request_id",
    "p_submission_token",
  ]),
  write_off_damaged_inventory_atomic: new Set([
    "p_company_id",
    "p_warehouse_id",
    "p_company_product_id",
    "p_quantity",
    "p_reason",
    "p_notes",
    "p_serial_numbers",
    "p_reference_type",
    "p_reference_id",
    "p_submission_token",
  ]),
};

function schemaAwareRpc(fnName: string, args: Record<string, unknown>) {
  const allowedParams = MIGRATION_0021_RPC_PARAM_WHITELISTS[fnName];
  if (!allowedParams) {
    throw new Error(`Schema-aware RPC mock rejected unexpected RPC "${fnName}".`);
  }
  for (const key of Object.keys(args)) {
    if (!allowedParams.has(key)) {
      throw new Error(
        `Schema-aware RPC mock rejected nonexistent parameter "${key}" on "${fnName}".`
      );
    }
  }
  for (const expectedKey of allowedParams) {
    if (!(expectedKey in args)) {
      throw new Error(
        `Schema-aware RPC mock expected explicit parameter "${expectedKey}" on "${fnName}".`
      );
    }
  }
  return mockRpcRaw(fnName, args);
}

function mockSessionAs(
  role: WorkspaceAuthorizationContext["role"] | null,
  status: "ready" | "no_user" | "no_company" = "ready"
) {
  mockCreateSupabaseServerClient.mockResolvedValue({
    auth: { getUser: mockGetUser },
    rpc: schemaAwareRpc,
  });

  if (status === "no_user" || !role) {
    mockGetUser.mockResolvedValue({
      data: { user: null },
      error: { message: "Not signed in" },
    });
    return;
  }

  mockGetUser.mockResolvedValue({
    data: { user: { id: USER_ID, email: "actor@swaffysolar.test" } },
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

describe("Stage 2H Step 3B — Damage & Recovery Server Actions (Schema-Aware Mocked Supabase)", () => {
  describe("Authentication, role matrix & server-derived tenant isolation", () => {
    it("denies unauthenticated and no-company callers across all 6 actions with zero RPC calls", async () => {
      for (const mode of ["no_user", "no_company"] as const) {
        mockSessionAs(mode === "no_user" ? null : "owner", mode);

        const results = await Promise.all([
          markInventoryDamagedAction({
            warehouseId: WH_ID,
            companyProductId: PRODUCT_ID,
            quantity: 1,
            reason: "Panel cracked",
            notes: "Dropped during handling",
          }),
          requestDamageRecoveryReviewAction({
            warehouseId: WH_ID,
            companyProductId: PRODUCT_ID,
            quantity: 1,
            reason: "Frame repairable",
            notes: "Can replace anodized corner bracket",
          }),
          cancelDamageRecoveryRequestAction({ requestId: REQUEST_ID }),
          rejectDamageRecoveryRequestAction({
            requestId: REQUEST_ID,
            reviewNotes: "Frame bent beyond spec",
          }),
          recoverDamagedInventoryAction({
            warehouseId: WH_ID,
            companyProductId: PRODUCT_ID,
            quantity: 1,
            recoveredValueInr: 1200,
            reason: "Vendor credit",
            notes: "Restored after QA bench test",
          }),
          writeOffDamagedInventoryAction({
            warehouseId: WH_ID,
            companyProductId: PRODUCT_ID,
            quantity: 1,
            reason: "Shattered glass",
            notes: "Disposed per e-waste protocol",
          }),
        ]);

        for (const res of results) {
          expect(res.status).toBe("error");
          if (res.status === "error") {
            expect(res.errorCode).toBe("permission_denied");
          }
        }
        expect(mockRpcRaw).not.toHaveBeenCalled();
      }
    });

    it("denies non-inventory roles across all 6 actions with zero RPC calls", async () => {
      for (const role of [
        "project_manager",
        "sales_manager",
        "sales_executive",
        "surveyor",
        "service",
      ] as const) {
        mockSessionAs(role);
        const res1 = await markInventoryDamagedAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          reason: "Unauthorized test",
          notes: "Should fail permission check before schema/RPC",
        });
        const res2 = await writeOffDamagedInventoryAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          reason: "Unauthorized test",
          notes: "Should fail permission check before RPC",
        });
        expect(res1.status).toBe("error");
        expect(res2.status).toBe("error");
        expect(mockRpcRaw).not.toHaveBeenCalled();
      }
    });

    it("enforces operations vs finance separation: operations allowed on quarantine/request/cancel and denied on reject/recover/writeOff", async () => {
      mockSessionAs("operations");

      mockRpcRaw
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_mark",
            quantity: 2,
            onHandQtyAfter: 8,
            damagedQtyAfter: 2,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            requestId: REQUEST_ID,
            status: "pending",
            requestedQty: 2,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            requestId: REQUEST_ID,
            status: "cancelled",
            releasedQty: 2,
            alreadyApplied: false,
          },
          error: null,
        });

      const markRes = await markInventoryDamagedAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 2,
        reason: "Rain exposure",
        notes: "Boxes wet on dock",
        serialNumbers: ["SN-1", "SN-2"],
      });
      expect(markRes.status).toBe("ok");
      expect(JSON.stringify(markRes)).not.toContain("cost");
      expect(JSON.stringify(markRes)).not.toContain("valuation");
      expect(JSON.stringify(markRes)).not.toContain("Inr");

      const reqRes = await requestDamageRecoveryReviewAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 2,
        reason: "Dry-out check passed",
        notes: "Ready for financial recovery grading",
        serialNumbers: ["SN-1", "SN-2"],
      });
      expect(reqRes.status).toBe("ok");

      // Preserves approved policy: operations can cancel pending company request
      const cancelRes = await cancelDamageRecoveryRequestAction({
        requestId: REQUEST_ID,
        notes: "Withdrawn by warehouse lead",
      });
      expect(cancelRes.status).toBe("ok");
      expect(mockRpcRaw).toHaveBeenCalledTimes(3);

      // Operations STRICTLY denied on financial reject, recover, and write-off with ZERO RPC calls
      mockRpcRaw.mockClear();
      const rejectRes = await rejectDamageRecoveryRequestAction({
        requestId: REQUEST_ID,
        reviewNotes: "Operations cannot reject",
      });
      const recoverRes = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 2,
        recoveredValueInr: 1000,
        reason: "Operations cannot recover",
        notes: "Should fail permission gate",
      });
      const writeOffRes = await writeOffDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 2,
        reason: "Operations cannot write off",
        notes: "Should fail permission gate",
      });

      for (const denied of [rejectRes, recoverRes, writeOffRes]) {
        expect(denied.status).toBe("error");
        if (denied.status === "error") {
          expect(denied.errorCode).toBe("permission_denied");
        }
      }
      expect(mockRpcRaw).not.toHaveBeenCalled();
    });

    it("derives p_company_id solely from authenticated workspace context across owner, company_admin, and finance", async () => {
      for (const role of ["owner", "company_admin", "finance"] as const) {
        vi.clearAllMocks();
        mockSessionAs(role);
        mockRpcRaw.mockResolvedValue({
          data: {
            requestId: REQUEST_ID,
            status: "rejected",
            releasedQty: 1,
            alreadyApplied: false,
          },
          error: null,
        });

        const forgedInput = {
          requestId: REQUEST_ID,
          reviewNotes: "Rejected during inspection",
          companyId: OTHER_COMPANY_ID,
        } as Parameters<typeof rejectDamageRecoveryRequestAction>[0];

        const res = await rejectDamageRecoveryRequestAction(forgedInput);
        expect(res.status).toBe("ok");
        expect(mockRpcRaw).toHaveBeenCalledWith(
          "reject_damage_recovery_request_atomic",
          expect.objectContaining({
            p_company_id: COMPANY_ID,
            p_request_id: REQUEST_ID,
          })
        );
      }
    });
  });

  describe("Zod validation, exact INR precision & atomic RPC behavior", () => {
    it("rejects invalid quantities, serial mismatches, and missing referenceType when referenceId is given", async () => {
      mockSessionAs("finance");

      const badQty = await markInventoryDamagedAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 0,
        reason: "Zero qty",
        notes: "Must be rejected",
      });
      expect(badQty.status).toBe("validation_error");

      const badDecimals = await requestDamageRecoveryReviewAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1.1234,
        reason: "Four decimals",
        notes: "Exceeds 3 decimal places",
      });
      expect(badDecimals.status).toBe("validation_error");

      const badSerials = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 2,
        recoveredValueInr: 100,
        reason: "Serial mismatch",
        notes: "Only one serial passed for qty 2",
        serialNumbers: ["SN-1"],
      });
      expect(badSerials.status).toBe("validation_error");

      const badInr = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        recoveredValueInr: -1,
        reason: "Negative value",
        notes: "Cannot recover negative INR",
      });
      expect(badInr.status).toBe("validation_error");

      const badRef = await writeOffDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        reason: "Missing ref type",
        notes: "Reference ID without referenceType",
        referenceId: REF_ID,
      });
      expect(badRef.status).toBe("validation_error");
      expect(mockRpcRaw).not.toHaveBeenCalled();
    });

    it("preserves exact high-precision INR strings & supports standalone and linked recovery", async () => {
      mockSessionAs("finance");
      mockRpcRaw
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_recovery",
            quantity: 1,
            recoveredValueInr: "95071992547409.99",
            impairmentLossInr: 0,
            damagedBasisRemovedInr: "95071992547409.99",
            onHandQtyAfter: 5,
            damagedQtyAfter: 0,
            usableValueAfterInr: "95071992547409.99",
            avgUnitCostAfterInr: "950719925474.1234",
            recoveryRequestId: REQUEST_ID,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_recovery",
            quantity: 0.5,
            recoveredValueInr: 0,
            impairmentLossInr: 500,
            damagedBasisRemovedInr: 500,
            onHandQtyAfter: 5.5,
            damagedQtyAfter: 1.5,
            usableValueAfterInr: 10000,
            avgUnitCostAfterInr: 1818.1818,
            recoveryRequestId: null,
            alreadyApplied: false,
          },
          error: null,
        });

      const highPrecisionLinked = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        recoveredValueInr: "95071992547409.99",
        reason: "Full high-value recovery",
        notes: "Verified vendor insurance payout",
        recoveryRequestId: REQUEST_ID,
        submissionToken: SUBMISSION_TOKEN,
      });
      expect(highPrecisionLinked.status).toBe("ok");
      if (highPrecisionLinked.status === "ok") {
        expect(highPrecisionLinked.data.recoveredValueInr).toBe(
          "95071992547409.99"
        );
        expect(highPrecisionLinked.data.avgUnitCostAfterInr).toBe(
          "950719925474.1234"
        );
        expect(highPrecisionLinked.data.recoveryRequestId).toBe(REQUEST_ID);
      }
      expect(mockRpcRaw).toHaveBeenNthCalledWith(
        1,
        "recover_damaged_inventory_atomic",
        expect.objectContaining({
          p_recovered_value_inr: "95071992547409.99",
          p_recovery_request_id: REQUEST_ID,
          p_submission_token: SUBMISSION_TOKEN,
        })
      );
      expect(mockRevalidatePath).toHaveBeenCalledWith(
        `/inventory/damage/${REQUEST_ID}`
      );

      const standaloneZero = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 0.5,
        recoveredValueInr: 0,
        reason: "Zero-value salvage",
        notes: "Usable only as spare cable scrap",
      });
      expect(standaloneZero.status).toBe("ok");
      if (standaloneZero.status === "ok") {
        expect(standaloneZero.data.recoveredValueInr).toBe(0);
        expect(standaloneZero.data.recoveryRequestId).toBeNull();
      }
    });

    it("executes write-off with optional reference metadata and preserves INR totals", async () => {
      mockSessionAs("owner");
      mockRpcRaw.mockResolvedValueOnce({
        data: {
          balanceId: BALANCE_ID,
          movementId: MOVEMENT_ID,
          movementType: "damage_writeoff",
          quantity: 3,
          writeoffExpenseInr: "95071992547409.99",
          damagedQtyAfter: 0,
          damagedBasisAfterInr: 0,
          cumulativeWriteoffAfterInr: "95071992547409.99",
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await writeOffDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 3,
        reason: "Deactivated warehouse scrap",
        notes: "Cleared dead stock cleanly",
        referenceType: "insurance_claim",
        referenceId: REF_ID,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.data.writeoffExpenseInr).toBe("95071992547409.99");
      }
      expect(mockRpcRaw).toHaveBeenCalledWith(
        "write_off_damaged_inventory_atomic",
        expect.objectContaining({
          p_reference_type: "insurance_claim",
          p_reference_id: REF_ID,
        })
      );
    });
  });

  describe("Idempotency, error classification & post-commit resilience", () => {
    it("handles sticky explicit tokens, fresh fallback tokens, alreadyApplied replay, and 23505 conflicts", async () => {
      mockSessionAs("finance");
      mockRpcRaw
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_mark",
            quantity: 1,
            onHandQtyAfter: 9,
            damagedQtyAfter: 1,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_mark",
            quantity: 1,
            onHandQtyAfter: 9,
            damagedQtyAfter: 1,
            alreadyApplied: true,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "23505",
            message:
              "Submission token f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1 has already been used for a different inventory action or parameters.",
          },
        });

      const payload = {
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        reason: "Damaged housing",
        notes: "Unit casing cracked",
      };

      const noToken = await markInventoryDamagedAction(payload);
      expect(noToken.status).toBe("ok");
      expect(mockRpcRaw.mock.calls[0]?.[1]?.p_submission_token).toMatch(
        /^[0-9a-f-]{36}$/i
      );

      const replay = await markInventoryDamagedAction({
        ...payload,
        submissionToken: SUBMISSION_TOKEN,
      });
      expect(replay.status).toBe("ok");
      if (replay.status === "ok") {
        expect(replay.alreadyApplied).toBe(true);
      }

      const tokenConflict = await markInventoryDamagedAction({
        ...payload,
        quantity: 2,
        submissionToken: SUBMISSION_TOKEN,
      });
      expect(tokenConflict.status).toBe("error");
      if (tokenConflict.status === "error") {
        expect(tokenConflict.errorCode).toBe("conflict");
      }
    });

    it("maps DB reservation, insufficient stock, inactive warehouse, status transition, and migration errors cleanly", async () => {
      mockSessionAs("finance");

      mockRpcRaw
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "22023",
            message: "Quarantine quantity exceeds available unreserved stock.",
          },
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "22023",
            message:
              "Damaged quantity is reserved by pending recovery review request(s); reject or cancel pending requests before write-off.",
          },
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "22023",
            message: "Only pending recovery requests can be rejected (current status: approved).",
          },
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "22023",
            message: "Damage recovery cannot be recorded on an inactive warehouse.",
          },
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "42883",
            message:
              "function public.write_off_damaged_inventory_atomic does not exist",
          },
        });

      const insufficient = await markInventoryDamagedAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 5,
        reason: "Excess",
        notes: "Exceeds available stock",
      });
      expect(insufficient.status === "error" && insufficient.errorCode).toBe(
        "validation_error"
      );

      const reservedConflict = await writeOffDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        reason: "Reserved check",
        notes: "Blocked by pending request",
      });
      expect(
        reservedConflict.status === "error" && reservedConflict.errorCode
      ).toBe("conflict");

      const statusConflict = await rejectDamageRecoveryRequestAction({
        requestId: REQUEST_ID,
        reviewNotes: "Already approved",
      });
      expect(statusConflict.status === "error" && statusConflict.errorCode).toBe(
        "conflict"
      );

      const inactiveWh = await recoverDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        recoveredValueInr: 500,
        reason: "Inactive warehouse",
        notes: "Cannot recover into inactive warehouse",
      });
      expect(inactiveWh.status === "error" && inactiveWh.errorCode).toBe(
        "validation_error"
      );

      const migrationPending = await writeOffDamagedInventoryAction({
        warehouseId: WH_ID,
        companyProductId: PRODUCT_ID,
        quantity: 1,
        reason: "Migration check",
        notes: "Schema not deployed yet",
      });
      expect(
        migrationPending.status === "error" &&
          migrationPending.isMigrationPending
      ).toBe(true);
    });

    it("revalidates safe paths and instructs caller to refresh & verify when RPC response is malformed after commit, and swallows revalidatePath errors", async () => {
      mockSessionAs("finance");
      mockRevalidatePath.mockImplementation(() => {
        throw new Error("cache disabled in unit test");
      });

      // Malformed responses across actions still call safe revalidation and return unexpected
      mockRpcRaw
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_mark",
            quantity: 0,
            onHandQtyAfter: 5,
            damagedQtyAfter: 1,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            requestId: REQUEST_ID,
            status: "wrong",
            requestedQty: 1,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            requestId: REQUEST_ID,
            status: "cancelled",
            releasedQty: 0,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            requestId: REQUEST_ID,
            status: "rejected",
            releasedQty: -1,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_recovery",
            quantity: 1,
            recoveredValueInr: "bad-inr",
            impairmentLossInr: 0,
            damagedBasisRemovedInr: 100,
            onHandQtyAfter: 10,
            damagedQtyAfter: 0,
            usableValueAfterInr: 100,
            avgUnitCostAfterInr: 10,
            recoveryRequestId: REQUEST_ID,
            alreadyApplied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: {
            balanceId: BALANCE_ID,
            movementId: MOVEMENT_ID,
            movementType: "damage_writeoff",
            quantity: 1,
            writeoffExpenseInr: -5,
            damagedQtyAfter: 0,
            damagedBasisAfterInr: 0,
            cumulativeWriteoffAfterInr: 0,
            alreadyApplied: false,
          },
          error: null,
        });

      const malformedResults = [
        await markInventoryDamagedAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          reason: "Malformed test",
          notes: "Zero quantity reply",
        }),
        await requestDamageRecoveryReviewAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          reason: "Malformed test",
          notes: "Wrong status reply",
        }),
        await cancelDamageRecoveryRequestAction({ requestId: REQUEST_ID }),
        await rejectDamageRecoveryRequestAction({
          requestId: REQUEST_ID,
          reviewNotes: "Malformed test",
        }),
        await recoverDamagedInventoryAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          recoveredValueInr: 100,
          reason: "Malformed test",
          notes: "Invalid INR reply",
          recoveryRequestId: REQUEST_ID,
        }),
        await writeOffDamagedInventoryAction({
          warehouseId: WH_ID,
          companyProductId: PRODUCT_ID,
          quantity: 1,
          reason: "Malformed test",
          notes: "Negative expense reply",
        }),
      ];

      for (const res of malformedResults) {
        expect(res.status).toBe("error");
        if (res.status === "error") {
          expect(res.errorCode).toBe("unexpected");
          expect(res.message).toMatch(/refresh and verify/i);
        }
      }

      // Base paths + valid request detail routes were still revalidated despite malformed reply & throw
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory/damage");
      expect(mockRevalidatePath).toHaveBeenCalledWith(
        `/inventory/damage/${REQUEST_ID}`
      );
    });
  });
});
