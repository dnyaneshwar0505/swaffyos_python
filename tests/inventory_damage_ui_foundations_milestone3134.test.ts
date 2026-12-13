import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { InventorySubNav } from "@/components/inventory/InventorySubNav";
import {
  DamageRecoveryStatusBadge,
  MovementDirectionBadge,
  StockHealthBadge,
} from "@/components/ui/StatusBadge";
import {
  buildDamageOverviewFilterUrl,
  buildDamageWorkspaceUrl,
  buildRecoveryRequestFilterUrl,
  executeDamageOperationWithLifecycle,
  getAvailableDamageBalanceActions,
  getAvailableRecoveryRequestActions,
  hasCapabilitiesForDamageAction,
  normalizeDamageInrInput,
  prepareDamageOperationToken,
  reconcileSubmissionTokenAfterResult,
  resolveDamageCapabilitiesForRole,
  STAGE2H_DAMAGE_ACTION_NAMES,
} from "@/lib/inventory/damageUi";
import {
  parseDamageOverviewSearchParams,
  parseRecoveryRequestSearchParams,
  type DamageOverviewFilterInput,
  type RecoveryRequestFilterInput,
} from "@/lib/inventory/transferDamageFilters";
import type { InventoryCapabilities } from "@/lib/inventory/queries";
import { COMPANY_ROLES, type CompanyRole } from "@/lib/permissions";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { resolveActiveSectionTitle } from "@/lib/workspace/navigation";
import { recoverDamagedInventorySchema } from "@/schemas/inventory";

const IDS = {
  wh1: "11111111-1111-4111-8111-111111111111",
  wh2: "22222222-2222-4222-8222-222222222222",
  prod1: "33333333-3333-4333-8333-333333333333",
  req1: "44444444-4444-4444-8444-444444444444",
  userRequester: "55555555-5555-4555-8555-555555555555",
  userOtherOps: "66666666-6666-4666-8666-666666666666",
};

function urlToSearchRecord(url: string): Record<string, string> {
  const parsed = new URL(url, "https://swaffy.test");
  const record: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

describe("Stage 3.1.3.4.2H Step 3C-1 — Navigation, Status Badges & Damage UI Foundations", () => {
  it("keeps damageUi strictly client-safe with zero server-only or server-action imports", () => {
    const src = readFileSync(
      path.join(process.cwd(), "src/lib/inventory/damageUi.ts"),
      "utf8"
    );
    expect(src).not.toContain('"server-only"');
    expect(src).not.toContain("'server-only'");
    expect(src).not.toContain("@/lib/supabase/server");
    expect(src).not.toContain("@/lib/inventory/damageActions");
    expect(src).not.toContain("@/lib/inventory/damageQueries");
  });

  it("1. renders InventorySubNav tabs preserving existing tabs, Damage & Recovery active state, permission hiding, and excluding Transfers", () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(InventorySubNav, { activeTab: "damage" })
    );

    expect(defaultHtml).toContain("Stock Overview");
    expect(defaultHtml).toContain('href="/inventory"');
    expect(defaultHtml).toContain("Warehouses");
    expect(defaultHtml).toContain('href="/inventory/warehouses"');
    expect(defaultHtml).toContain("Stock Movements");
    expect(defaultHtml).toContain('href="/inventory/movements"');
    expect(defaultHtml).toContain("Damage &amp; Recovery");
    expect(defaultHtml).toContain('href="/inventory/damage"');
    expect(defaultHtml).toContain('aria-current="page"');
    expect(defaultHtml).not.toContain("/inventory/transfers");
    expect(defaultHtml).not.toContain("Transfers");

    const hiddenDamageHtml = renderToStaticMarkup(
      createElement(InventorySubNav, {
        activeTab: "overview",
        canManageDamage: false,
      })
    );
    expect(hiddenDamageHtml).toContain("Stock Overview");
    expect(hiddenDamageHtml).not.toContain("Damage &amp; Recovery");
    expect(hiddenDamageHtml).not.toContain("/inventory/damage");
  });

  it("2. resolves Damage & Recovery header title for /inventory/damage and nested detail routes without changing unrelated routes", () => {
    expect(resolveActiveSectionTitle("inventory", "/inventory/damage")).toBe(
      "Damage & Recovery"
    );
    expect(
      resolveActiveSectionTitle(
        "inventory",
        `/inventory/damage/${IDS.req1}`
      )
    ).toBe("Damage & Recovery");
    expect(
      resolveActiveSectionTitle("inventory", "/inventory/warehouses")
    ).toBe("Warehouses");
    expect(
      resolveActiveSectionTitle("inventory", "/inventory/movements")
    ).toBe("Stock Movements");
    expect(resolveActiveSectionTitle("inventory", "/inventory")).toBe(
      "Inventory"
    );
    expect(
      resolveActiveSectionTitle("settings", "/settings/quotations")
    ).toBe("Quotation & Company Settings");
  });

  it("3. renders all four DamageRecoveryStatusBadge labels and color intents while preserving existing StatusBadge exports", () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(DamageRecoveryStatusBadge, { status: "pending" })
    );
    const approvedHtml = renderToStaticMarkup(
      createElement(DamageRecoveryStatusBadge, { status: "approved" })
    );
    const rejectedHtml = renderToStaticMarkup(
      createElement(DamageRecoveryStatusBadge, { status: "rejected" })
    );
    const cancelledHtml = renderToStaticMarkup(
      createElement(DamageRecoveryStatusBadge, { status: "cancelled" })
    );

    expect(pendingHtml).toContain("Pending Review");
    expect(pendingHtml).toContain("bg-[#FEF6E6]");
    expect(approvedHtml).toContain("Approved");
    expect(approvedHtml).toContain("bg-[#EAF4EE]");
    expect(rejectedHtml).toContain("Rejected");
    expect(rejectedHtml).toContain("bg-rose-50/90");
    expect(cancelledHtml).toContain("Cancelled");
    expect(cancelledHtml).toContain("bg-[#F5F2EB]");

    // Existing exports preserved
    const healthHtml = renderToStaticMarkup(
      createElement(StockHealthBadge, { status: "in_stock" })
    );
    const dirHtml = renderToStaticMarkup(
      createElement(MovementDirectionBadge, { direction: "in" })
    );
    expect(healthHtml).toContain("In Stock");
    expect(dirHtml).toContain("Inflow");
  });

  it("4-7. enforces exact role matrix across owner, company_admin, finance, operations, and roles without damage permissions", () => {
    const fullRoles: CompanyRole[] = ["owner", "company_admin", "finance"];
    for (const role of fullRoles) {
      const caps = resolveDamageCapabilitiesForRole(role);
      const balanceActions = getAvailableDamageBalanceActions(caps);
      expect(balanceActions.canViewFinancials).toBe(true);
      expect(balanceActions.canMarkDamaged).toBe(true);
      expect(balanceActions.canRequestRecoveryReview).toBe(true);
      expect(balanceActions.canRecover).toBe(true);
      expect(balanceActions.canWriteOff).toBe(true);
      expect(balanceActions.actions.map((a) => a.id)).toEqual([
        "damage_mark",
        "damage_recovery_request",
        "damage_recovery",
        "damage_writeoff",
      ]);

      const requestActions = getAvailableRecoveryRequestActions(caps, {
        status: "pending",
        warehouseIsActive: true,
        requestedBy: IDS.userRequester,
        currentUserId: IDS.userOtherOps,
      });
      expect(requestActions.canViewFinancials).toBe(true);
      expect(requestActions.canCancel).toBe(true);
      expect(requestActions.canReject).toBe(true);
      expect(requestActions.canRecover).toBe(true);

      // Inactive warehouse permits write-off but blocks mark/request/recover
      const inactiveBalanceActions = getAvailableDamageBalanceActions(caps, {
        warehouseIsActive: false,
        availableUsableQty: 5,
        availableDamagedQty: 2,
      });
      expect(inactiveBalanceActions.canMarkDamaged).toBe(false);
      expect(inactiveBalanceActions.canRequestRecoveryReview).toBe(false);
      expect(inactiveBalanceActions.canRecover).toBe(false);
      expect(inactiveBalanceActions.canWriteOff).toBe(true);
    }

    // Operations: mark + request + cancel any pending request ONLY; NO reject, recover, writeoff, or financials
    const opsCaps = resolveDamageCapabilitiesForRole("operations");
    const opsBalance = getAvailableDamageBalanceActions(opsCaps);
    expect(opsBalance.canViewFinancials).toBe(false);
    expect(opsBalance.canMarkDamaged).toBe(true);
    expect(opsBalance.canRequestRecoveryReview).toBe(true);
    expect(opsBalance.canRecover).toBe(false);
    expect(opsBalance.canWriteOff).toBe(false);
    expect(opsBalance.actions.map((a) => a.id)).toEqual([
      "damage_mark",
      "damage_recovery_request",
    ]);

    // Any operations user can cancel a pending request created by someone else
    const opsReqActions = getAvailableRecoveryRequestActions(opsCaps, {
      status: "pending",
      warehouseIsActive: true,
      requestedBy: IDS.userRequester,
      currentUserId: IDS.userOtherOps,
    });
    expect(opsReqActions.canViewFinancials).toBe(false);
    expect(opsReqActions.canCancel).toBe(true);
    expect(opsReqActions.canReject).toBe(false);
    expect(opsReqActions.canRecover).toBe(false);
    expect(opsReqActions.actions.map((a) => a.id)).toEqual([
      "damage_recovery_cancel",
    ]);

    // Terminal states allow zero request actions
    for (const terminalStatus of ["approved", "rejected", "cancelled"] as const) {
      const doneActions = getAvailableRecoveryRequestActions(
        resolveDamageCapabilitiesForRole("owner"),
        { status: terminalStatus, warehouseIsActive: true }
      );
      expect(doneActions.actions).toHaveLength(0);
      expect(doneActions.canCancel).toBe(false);
      expect(doneActions.canReject).toBe(false);
      expect(doneActions.canRecover).toBe(false);
    }

    // Overflow damaged balance blocks request, recover, and writeoff
    const overflowActions = getAvailableDamageBalanceActions(
      resolveDamageCapabilitiesForRole("finance"),
      {
        availableUsableQty: 4,
        availableDamagedQty: 2,
        hasReservationOverflow: true,
      }
    );
    expect(overflowActions.canMarkDamaged).toBe(true);
    expect(overflowActions.canRequestRecoveryReview).toBe(false);
    expect(overflowActions.canRecover).toBe(false);
    expect(overflowActions.canWriteOff).toBe(false);

    // Non-damage roles receive zero actions
    const deniedRoles = COMPANY_ROLES.filter(
      (r) => !["owner", "company_admin", "finance", "operations"].includes(r)
    );
    expect(deniedRoles.length).toBeGreaterThan(0);
    for (const role of deniedRoles) {
      const caps = resolveDamageCapabilitiesForRole(role);
      expect(getAvailableDamageBalanceActions(caps).actions).toHaveLength(0);
      expect(
        getAvailableRecoveryRequestActions(caps, { status: "pending" }).actions
      ).toHaveLength(0);
      for (const actionName of STAGE2H_DAMAGE_ACTION_NAMES) {
        expect(hasCapabilitiesForDamageAction(caps, actionName)).toBe(false);
      }
    }
  });

  it("8. round-trips overview and recovery request URL builders cleanly through transferDamageFilters parsers", () => {
    expect(
      buildDamageOverviewFilterUrl({
        warehouseId: "all",
        onlyUnreservedDamaged: false,
        onlySerialTracked: false,
        query: "   ",
        page: 1,
        pageSize: 20,
      })
    ).toBe("/inventory/damage");

    const overviewUrl = buildDamageOverviewFilterUrl({
      warehouseId: IDS.wh1,
      onlyUnreservedDamaged: true,
      onlySerialTracked: true,
      query: "  INV-5K ",
      page: 2,
      pageSize: 50,
    });
    expect(overviewUrl).toContain("/inventory/damage?");
    expect(overviewUrl).not.toContain("tab=");

    const parsedOverview: DamageOverviewFilterInput =
      parseDamageOverviewSearchParams(urlToSearchRecord(overviewUrl));
    expect(parsedOverview).toEqual({
      warehouseId: IDS.wh1,
      onlyUnreservedDamaged: true,
      onlySerialTracked: true,
      query: "INV-5K",
      page: 2,
      pageSize: 50,
    });

    expect(
      buildRecoveryRequestFilterUrl({
        status: "all",
        warehouseId: "all",
        companyProductId: "",
        dateFrom: " ",
        dateTo: null,
        query: "",
        page: 1,
        pageSize: 20,
      })
    ).toBe("/inventory/damage?tab=requests");

    const requestsUrl = buildRecoveryRequestFilterUrl({
      status: "pending",
      warehouseId: IDS.wh2,
      companyProductId: IDS.prod1,
      dateFrom: "2026-12-01",
      dateTo: "2026-12-12",
      query: "panel crack",
      page: 3,
      pageSize: 25,
    });
    const parsedRequests: RecoveryRequestFilterInput =
      parseRecoveryRequestSearchParams(urlToSearchRecord(requestsUrl));
    expect(parsedRequests).toEqual({
      status: "pending",
      warehouseId: IDS.wh2,
      companyProductId: IDS.prod1,
      dateFrom: "2026-12-01",
      dateTo: "2026-12-12",
      query: "panel crack",
      page: 3,
      pageSize: 25,
    });
  });

  it("9. switches workspace tabs cleanly and never generates unsupported movement filters", () => {
    const movUrl = buildDamageWorkspaceUrl({
      tab: "movements",
      movements: {
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod1,
        page: 2,
        pageSize: 20,
      },
      preserveParams: {
        q: "should-be-stripped",
        dateFrom: "2026-12-01",
        dateTo: "2026-12-10",
        movementType: "damage_mark",
        projectId: IDS.req1,
        status: "pending",
        unreservedOnly: "true",
        serialOnly: "true",
        unknownParam: "evil",
      },
    });

    const params = new URL(movUrl, "https://swaffy.test").searchParams;
    expect(params.get("tab")).toBe("movements");
    expect(params.get("warehouseId")).toBe(IDS.wh1);
    expect(params.get("companyProductId")).toBe(IDS.prod1);
    expect(params.get("page")).toBe("2");
    expect(params.has("pageSize")).toBe(false);
    expect(params.has("q")).toBe(false);
    expect(params.has("dateFrom")).toBe(false);
    expect(params.has("dateTo")).toBe(false);
    expect(params.has("movementType")).toBe(false);
    expect(params.has("projectId")).toBe(false);
    expect(params.has("status")).toBe(false);
    expect(params.has("unreservedOnly")).toBe(false);
    expect(params.has("serialOnly")).toBe(false);
    expect(params.has("unknownParam")).toBe(false);

    // Overview URL preserves unrelated supported request filters without keeping arbitrary junk
    const overviewWithPreserved = buildDamageWorkspaceUrl({
      tab: "balances",
      overview: { warehouseId: IDS.wh1 },
      preserveParams: {
        status: "pending",
        dateFrom: "2026-12-01",
        unknownParam: "ignored",
      },
    });
    const ovParams = new URL(overviewWithPreserved, "https://swaffy.test")
      .searchParams;
    expect(ovParams.get("warehouseId")).toBe(IDS.wh1);
    expect(ovParams.get("status")).toBe("pending");
    expect(ovParams.get("dateFrom")).toBe("2026-12-01");
    expect(ovParams.has("unknownParam")).toBe(false);
  });

  it("10-13. preserves stable tokens on retry, rotates on payload edits, retains on errors, clears only on ok, and blocks duplicate in-flight submits", async () => {
    const tokenRef: { current: StableSubmissionTokenState | null } = {
      current: null,
    };
    const inFlightRef = { current: false };

    const basePayload = {
      warehouseId: IDS.wh1,
      companyProductId: IDS.prod1,
      quantity: 2,
      recoveredValueInr: "15000.50",
      reason: "Vendor credit recovery",
      notes: "Confirmed credit note from OEM",
      serialNumbers: ["SN-01", "SN-02"],
      recoveryRequestId: IDS.req1,
    };

    // Initial validation/conflict failure keeps token intact
    const conflictOutcome = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: basePayload,
      invokeAction: async () => ({
        status: "error",
        errorCode: "conflict",
        isMigrationPending: false,
        message: "Concurrent update detected.",
      }),
    });
    expect(conflictOutcome.skippedDuplicate).toBe(false);
    if (!conflictOutcome.skippedDuplicate && "result" in conflictOutcome) {
      expect(conflictOutcome.result.status).toBe("error");
    }
    const firstToken = tokenRef.current?.token;
    expect(firstToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(inFlightRef.current).toBe(false);

    // Thrown network error also preserves the exact same token and releases inFlightRef
    const networkOutcome = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: basePayload,
      invokeAction: async () => {
        throw new Error("Connection reset");
      },
    });
    expect(networkOutcome.skippedDuplicate).toBe(false);
    if (!networkOutcome.skippedDuplicate && "networkError" in networkOutcome) {
      expect(networkOutcome.tokenUsed).toBe(firstToken);
    }
    expect(tokenRef.current?.token).toBe(firstToken);
    expect(inFlightRef.current).toBe(false);

    // Duplicate in-flight guard drops re-entrant calls without mutating token or invoking action
    inFlightRef.current = true;
    const invokeSpy = vi.fn();
    const skipped = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: basePayload,
      invokeAction: invokeSpy,
    });
    expect(skipped).toEqual({ skippedDuplicate: true });
    expect(invokeSpy).not.toHaveBeenCalled();
    expect(tokenRef.current?.token).toBe(firstToken);
    inFlightRef.current = false;

    // Editing payload rotates token cleanly (via prepareDamageOperationToken AND inside lifecycle)
    const editedPayload = {
      ...basePayload,
      recoveredValueInr: "16000.50",
    };
    const prepRotated = prepareDamageOperationToken(
      tokenRef.current,
      "damage_recovery",
      editedPayload
    );
    expect(prepRotated.token).not.toBe(firstToken);

    // Success clears tokenRef.current to null and used a rotated token
    const okOutcome = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: editedPayload,
      invokeAction: async (payloadWithToken) => {
        expect(payloadWithToken.submissionToken).not.toBe(firstToken);
        return {
          status: "ok",
          alreadyApplied: false,
          message: "Recovered",
          data: { recovered: true },
        };
      },
    });
    expect(okOutcome.skippedDuplicate).toBe(false);
    expect(okOutcome).not.toHaveProperty("networkError");
    if (!okOutcome.skippedDuplicate && "result" in okOutcome) {
      expect(okOutcome.result.status).toBe("ok");
      expect(okOutcome.tokenUsed).not.toBe(firstToken);
    }
    expect(tokenRef.current).toBeNull();
    expect(inFlightRef.current).toBe(false);

    // Direct check of reconcileSubmissionTokenAfterResult
    const held: StableSubmissionTokenState = {
      signature: "sig",
      token: IDS.req1,
    };
    expect(
      reconcileSubmissionTokenAfterResult(held, {
        status: "error",
        errorCode: "validation_error",
        isMigrationPending: false,
        message: "Invalid",
      })
    ).toBe(held);
    expect(
      reconcileSubmissionTokenAfterResult(held, {
        status: "ok",
        alreadyApplied: false,
        message: "Done",
        data: {},
      })
    ).toBeNull();
  });

  it("14. normalizes exact non-negative INR values with BigInt paise precision and rejects malformed inputs", () => {
    expect(normalizeDamageInrInput("0")).toEqual({
      ok: true,
      canonicalString: "0",
      paise: 0n,
      schemaValue: 0,
    });
    expect(normalizeDamageInrInput(" 001250.5 ")).toEqual({
      ok: true,
      canonicalString: "1250.50",
      paise: 125_050n,
      schemaValue: 1250.5,
    });
    expect(normalizeDamageInrInput("1250.00")).toEqual({
      ok: true,
      canonicalString: "1250",
      paise: 125_000n,
      schemaValue: 1250,
    });

    // High numeric(16,2) value above Number.MAX_SAFE_INTEGER paise stays exact string
    const highValue = normalizeDamageInrInput("95000000000000.99");
    expect(highValue.ok).toBe(true);
    if (highValue.ok) {
      expect(highValue.canonicalString).toBe("95000000000000.99");
      expect(highValue.paise).toBe(9_500_000_000_000_099n);
      expect(typeof highValue.schemaValue).toBe("string");
      expect(highValue.schemaValue).toBe("95000000000000.99");

      const schemaParsed = recoverDamagedInventorySchema.safeParse({
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod1,
        quantity: 1,
        recoveredValueInr: highValue.schemaValue,
        reason: "Insurance recovery claim",
        notes: "High value transformer settlement",
      });
      expect(schemaParsed.success).toBe(true);
    }

    const malformedInputs: Array<string | number> = [
      "",
      "   ",
      "-1",
      "-0.01",
      "+50",
      "1,000.00",
      "10.123",
      "10.",
      ".50",
      "1e5",
      "abc",
      "100000000000000.00",
      -1,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      90_071_992_547_410,
    ];
    for (const bad of malformedInputs) {
      expect(normalizeDamageInrInput(bad).ok).toBe(false);
    }

    // Exact numeric(16,2) ceiling and safe-number boundary checks
    const exactMax = normalizeDamageInrInput("99999999999999.99");
    expect(exactMax).toEqual({
      ok: true,
      canonicalString: "99999999999999.99",
      paise: 9_999_999_999_999_999n,
      schemaValue: "99999999999999.99",
    });
    if (exactMax.ok) {
      expect(
        recoverDamagedInventorySchema.safeParse({
          warehouseId: IDS.wh1,
          companyProductId: IDS.prod1,
          quantity: 1,
          recoveredValueInr: exactMax.schemaValue,
          reason: "Ceiling recovery check",
          notes: "Testing numeric(16,2) exact ceiling",
        }).success
      ).toBe(true);
    }
    expect(normalizeDamageInrInput("100000000000000.00").ok).toBe(false);

    const exactSafeBoundary = normalizeDamageInrInput("90071992547409.91");
    expect(exactSafeBoundary).toEqual({
      ok: true,
      canonicalString: "90071992547409.91",
      paise: 9_007_199_254_740_991n,
      schemaValue: 90_071_992_547_409.91,
    });

    const justAboveSafeBoundary = normalizeDamageInrInput("90071992547409.92");
    expect(justAboveSafeBoundary).toEqual({
      ok: true,
      canonicalString: "90071992547409.92",
      paise: 9_007_199_254_740_992n,
      schemaValue: "90071992547409.92",
    });
  });

  it("15. fails closed on null, undefined, non-object, missing-property capabilities and invalid quantities", () => {
    const invalidCapabilityInputs: unknown[] = [
      null,
      undefined,
      "owner",
      42,
      true,
      [],
      {},
      { canReadValuation: true, canManageDamage: true }, // canReadBalances missing
    ];

    for (const invalidCap of invalidCapabilityInputs) {
      const castCap = invalidCap as InventoryCapabilities;
      for (const actionName of STAGE2H_DAMAGE_ACTION_NAMES) {
        expect(hasCapabilitiesForDamageAction(castCap, actionName)).toBe(false);
      }

      const bal = getAvailableDamageBalanceActions(castCap);
      expect(bal.actions).toEqual([]);
      expect(bal.canViewFinancials).toBe(false);
      expect(bal.canMarkDamaged).toBe(false);
      expect(bal.canRequestRecoveryReview).toBe(false);
      expect(bal.canRecover).toBe(false);
      expect(bal.canWriteOff).toBe(false);

      const req = getAvailableRecoveryRequestActions(castCap, {
        status: "pending",
        warehouseIsActive: true,
      });
      expect(req.actions).toEqual([]);
      expect(req.canViewFinancials).toBe(false);
      expect(req.canCancel).toBe(false);
      expect(req.canReject).toBe(false);
      expect(req.canRecover).toBe(false);
    }

    const financeCaps = resolveDamageCapabilitiesForRole("finance");
    const invalidQuantities = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -2,
      0,
    ];
    for (const badQty of invalidQuantities) {
      const bal = getAvailableDamageBalanceActions(financeCaps, {
        availableUsableQty: badQty,
        availableDamagedQty: badQty,
        warehouseIsActive: true,
      });
      expect(bal.canMarkDamaged).toBe(false);
      expect(bal.canRequestRecoveryReview).toBe(false);
      expect(bal.canRecover).toBe(false);
      expect(bal.canWriteOff).toBe(false);
      expect(bal.actions).toEqual([]);
    }
  });

  it("16. exercises lifecycle retry, cross-action rotation, error retention, and success clearing across all six Stage 2H damage actions", async () => {
    for (const actionName of STAGE2H_DAMAGE_ACTION_NAMES) {
      const tokenRef: { current: StableSubmissionTokenState | null } = {
        current: null,
      };
      const inFlightRef = { current: false };
      const payload = {
        actionMarker: actionName,
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod1,
        quantity: 1,
      };

      const firstErr = await executeDamageOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName,
        payloadBody: payload,
        invokeAction: async () => ({
          status: "error",
          errorCode: "conflict",
          isMigrationPending: false,
          message: "Retryable conflict",
        }),
      });
      expect(firstErr.skippedDuplicate).toBe(false);
      const retainedToken = tokenRef.current?.token;
      expect(retainedToken).toMatch(/^[0-9a-f-]{36}$/i);

      // Same action + unchanged payload reuses exact token
      const retrySuccess = await executeDamageOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName,
        payloadBody: payload,
        invokeAction: async (submitted) => {
          expect(submitted.submissionToken).toBe(retainedToken);
          return {
            status: "ok",
            alreadyApplied: false,
            message: "Succeeded on retry",
            data: { ok: true },
          };
        },
      });
      expect(retrySuccess.skippedDuplicate).toBe(false);
      expect(tokenRef.current).toBeNull();
    }

    // Cross-action switch rotates token even if payloadBody is identical
    const reqPrep = prepareDamageOperationToken(
      null,
      "damage_recovery_request",
      {
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod1,
        quantity: 2,
      }
    );
    const recoverPrep = prepareDamageOperationToken(
      reqPrep.nextState,
      "damage_recovery",
      {
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod1,
        quantity: 2,
      }
    );
    expect(recoverPrep.token).not.toBe(reqPrep.token);
  });

  it("17. validates preserved URL parameters cleanly by keeping valid UUIDs/leap dates and dropping malformed ones", () => {
    const cleanUrl = buildDamageOverviewFilterUrl({
      warehouseId: IDS.wh1,
      preserveParams: {
        tab: "requests",
        status: "pending",
        companyProductId: IDS.prod1,
        dateFrom: "2024-02-29", // valid leap day
        dateTo: "2026-12-12",
      },
    });
    const cleanParams = new URL(cleanUrl, "https://swaffy.test").searchParams;
    expect(cleanParams.get("companyProductId")).toBe(IDS.prod1);
    expect(cleanParams.get("dateFrom")).toBe("2024-02-29");
    expect(cleanParams.get("dateTo")).toBe("2026-12-12");

    const sanitizedUrl = buildDamageOverviewFilterUrl({
      warehouseId: IDS.wh1,
      preserveParams: {
        companyProductId: "not-a-uuid",
        dateFrom: "2026-02-31", // impossible Feb 31
        dateTo: "2025-02-29", // non-leap year Feb 29
        status: "invalid_status",
        movementType: "damage_mark",
      },
    });
    const sanitizedParams = new URL(sanitizedUrl, "https://swaffy.test")
      .searchParams;
    expect(sanitizedParams.get("warehouseId")).toBe(IDS.wh1);
    expect(sanitizedParams.has("companyProductId")).toBe(false);
    expect(sanitizedParams.has("dateFrom")).toBe(false);
    expect(sanitizedParams.has("dateTo")).toBe(false);
    expect(sanitizedParams.has("status")).toBe(false);
    expect(sanitizedParams.has("movementType")).toBe(false);

    // Movements workspace strips invalid preserved UUIDs and keeps only valid supported ones
    const movInvalidPreserved = buildDamageWorkspaceUrl({
      tab: "movements",
      preserveParams: {
        warehouseId: "bad-wh-id",
        companyProductId: IDS.prod1,
        dateFrom: "2024-02-29",
        q: "ignored",
      },
    });
    const movParams = new URL(movInvalidPreserved, "https://swaffy.test")
      .searchParams;
    expect(movParams.get("tab")).toBe("movements");
    expect(movParams.has("warehouseId")).toBe(false);
    expect(movParams.get("companyProductId")).toBe(IDS.prod1);
    expect(movParams.has("dateFrom")).toBe(false);
    expect(movParams.has("q")).toBe(false);
  });
});
