import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  COMPANY_ROLES,
  hasPermission,
  type CompanyRole,
  type Permission,
} from "@/lib/permissions";
import {
  classifyInventoryDbError,
  isInventoryMigrationPendingError,
  mapInventoryDbError,
} from "@/lib/inventory/errors";
import {
  createClientSubmissionToken as createQuotationSubmissionToken,
  resolveStableSubmissionToken as resolveQuotationSubmissionToken,
} from "@/lib/quotations/presentation";
import {
  buildSubmissionTokenSignature,
  createClientSubmissionToken,
  resolveStableSubmissionToken,
} from "@/lib/utils/submissionToken";

vi.mock("server-only", () => ({}));

import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("Milestone 3.1.3.4.2B — Inventory Stock Operations Shared Foundations", () => {
  describe("9-role permission matrix", () => {
    const expectedMatrix: Record<
      CompanyRole,
      {
        manageReorderLevels: boolean;
        manageFinancialStock: boolean;
        manageTransfers: boolean;
        manageDamage: boolean;
        readValuation: boolean;
        manageValuation: boolean;
        readBalances: boolean;
        readAvailability: boolean;
        viewProductCost: boolean;
      }
    > = {
      owner: {
        manageReorderLevels: true,
        manageFinancialStock: true,
        manageTransfers: true,
        manageDamage: true,
        readValuation: true,
        manageValuation: true,
        readBalances: true,
        readAvailability: true,
        viewProductCost: true,
      },
      company_admin: {
        manageReorderLevels: true,
        manageFinancialStock: true,
        manageTransfers: true,
        manageDamage: true,
        readValuation: true,
        manageValuation: true,
        readBalances: true,
        readAvailability: true,
        viewProductCost: true,
      },
      operations: {
        manageReorderLevels: true,
        manageFinancialStock: false,
        manageTransfers: true,
        manageDamage: true,
        readValuation: false,
        manageValuation: false,
        readBalances: true,
        readAvailability: true,
        viewProductCost: true,
      },
      finance: {
        manageReorderLevels: true,
        manageFinancialStock: true,
        manageTransfers: false,
        manageDamage: true,
        readValuation: true,
        manageValuation: true,
        readBalances: true,
        readAvailability: true,
        viewProductCost: true,
      },
      project_manager: {
        manageReorderLevels: false,
        manageFinancialStock: false,
        manageTransfers: false,
        manageDamage: false,
        readValuation: false,
        manageValuation: false,
        readBalances: false,
        readAvailability: true,
        viewProductCost: false,
      },
      sales_manager: {
        manageReorderLevels: false,
        manageFinancialStock: false,
        manageTransfers: false,
        manageDamage: false,
        readValuation: false,
        manageValuation: false,
        readBalances: false,
        readAvailability: false,
        viewProductCost: false,
      },
      sales_executive: {
        manageReorderLevels: false,
        manageFinancialStock: false,
        manageTransfers: false,
        manageDamage: false,
        readValuation: false,
        manageValuation: false,
        readBalances: false,
        readAvailability: false,
        viewProductCost: false,
      },
      surveyor: {
        manageReorderLevels: false,
        manageFinancialStock: false,
        manageTransfers: false,
        manageDamage: false,
        readValuation: false,
        manageValuation: false,
        readBalances: false,
        readAvailability: false,
        viewProductCost: false,
      },
      service: {
        manageReorderLevels: false,
        manageFinancialStock: false,
        manageTransfers: false,
        manageDamage: false,
        readValuation: false,
        manageValuation: false,
        readBalances: false,
        readAvailability: false,
        viewProductCost: false,
      },
    };

    it("enforces all inventory permission boundaries across all nine roles", () => {
      expect(COMPANY_ROLES).toHaveLength(9);

      for (const role of COMPANY_ROLES) {
        const expected = expectedMatrix[role];
        expect(hasPermission(role, "inventory:manage_reorder_levels")).toBe(
          expected.manageReorderLevels
        );
        expect(hasPermission(role, "inventory:manage_financial_stock")).toBe(
          expected.manageFinancialStock
        );
        expect(hasPermission(role, "inventory:manage_transfers")).toBe(
          expected.manageTransfers
        );
        expect(hasPermission(role, "inventory:manage_damage")).toBe(
          expected.manageDamage
        );
        expect(hasPermission(role, "inventory:read_valuation")).toBe(
          expected.readValuation
        );
        expect(hasPermission(role, "inventory:manage_valuation")).toBe(
          expected.manageValuation
        );
        expect(hasPermission(role, "inventory:read_balances")).toBe(
          expected.readBalances
        );
        expect(hasPermission(role, "inventory:read_availability")).toBe(
          expected.readAvailability
        );
        expect(hasPermission(role, "products:view_cost")).toBe(
          expected.viewProductCost
        );
      }
    });

    it("keeps products:view_cost separate from inventory valuation and enforces guards on denied roles", () => {
      expect(hasPermission("operations", "products:view_cost")).toBe(true);
      expect(hasPermission("operations", "inventory:read_valuation")).toBe(false);
      expect(hasPermission("operations", "inventory:manage_valuation")).toBe(false);
      expect(hasPermission("operations", "inventory:manage_financial_stock")).toBe(
        false
      );

      const deniedChecks: Array<{ role: CompanyRole; permission: Permission }> = [
        { role: "operations", permission: "inventory:manage_financial_stock" },
        { role: "operations", permission: "inventory:read_valuation" },
        { role: "finance", permission: "inventory:manage_transfers" },
        { role: "finance", permission: "inventory:manage_warehouses" },
        { role: "project_manager", permission: "inventory:read_balances" },
        { role: "project_manager", permission: "inventory:manage_transfers" },
        { role: "project_manager", permission: "inventory:manage_damage" },
        { role: "sales_manager", permission: "inventory:manage_reorder_levels" },
        { role: "surveyor", permission: "inventory:manage_damage" },
        { role: "service", permission: "inventory:read_balances" },
      ];

      for (const { role, permission } of deniedChecks) {
        expect(() =>
          requireActiveWorkspacePermission(
            {
              userId: "user-1",
              companyId: "company-1",
              role,
              status: "active",
            },
            permission
          )
        ).toThrowError(AuthorizationError);
      }
    });
  });

  describe("reusable submission-token utility", () => {
    it("generates valid RFC 4122 v4 UUIDs, reuses identical attempts, and regenerates on payload change", () => {
      const tokenA = createClientSubmissionToken();
      const tokenB = createClientSubmissionToken();
      expect(tokenA).toMatch(UUID_REGEX);
      expect(tokenB).toMatch(UUID_REGEX);
      expect(tokenA).not.toBe(tokenB);

      const firstSig = buildSubmissionTokenSignature({
        warehouseId: "wh-1",
        productId: "prod-1",
        quantity: "5.000",
        serials: ["SN-1", "SN-2"],
      });
      const reorderedSig = buildSubmissionTokenSignature({
        serials: ["SN-1", "SN-2"],
        quantity: "5.000",
        productId: "prod-1",
        warehouseId: "wh-1",
      });
      expect(reorderedSig).toBe(firstSig);

      const firstState = resolveStableSubmissionToken(null, firstSig);
      expect(firstState.token).toMatch(UUID_REGEX);

      const retryState = resolveStableSubmissionToken(firstState, reorderedSig);
      expect(retryState).toBe(firstState);
      expect(retryState.token).toBe(firstState.token);

      const editedSig = buildSubmissionTokenSignature({
        warehouseId: "wh-1",
        productId: "prod-1",
        quantity: "6.000",
        serials: ["SN-1", "SN-2"],
      });
      const nextState = resolveStableSubmissionToken(retryState, editedSig);
      expect(nextState.token).toMatch(UUID_REGEX);
      expect(nextState.token).not.toBe(firstState.token);
    });

    it("serializes nested objects/arrays deterministically, preserves primitive distinctions, and rejects unsupported/circular values", () => {
      // Nested object key order invariance and omitted undefined vs explicit null/0/false/""
      const nestedA = buildSubmissionTokenSignature({
        z: 1,
        a: {
          d: false,
          c: 0,
          b: "",
          n: null,
          omitted: undefined,
          list: [1, { y: "two", x: null, skip: undefined }, [true, false]],
        },
      });
      const nestedB = buildSubmissionTokenSignature({
        a: {
          list: [1, { x: null, y: "two" }, [true, false]],
          n: null,
          b: "",
          c: 0,
          d: false,
        },
        z: 1,
      });
      expect(nestedA).toBe(nestedB);

      // Distinguishes null vs omitted property vs 0 vs false vs ""
      const omittedSig = buildSubmissionTokenSignature({ val: undefined });
      const nullSig = buildSubmissionTokenSignature({ val: null });
      const zeroSig = buildSubmissionTokenSignature({ val: 0 });
      const falseSig = buildSubmissionTokenSignature({ val: false });
      const emptyStrSig = buildSubmissionTokenSignature({ val: "" });
      expect(new Set([omittedSig, nullSig, zeroSig, falseSig, emptyStrSig]).size).toBe(5);

      // Shared non-circular object references succeed deterministically
      const shared = { id: "item-1", qty: 2 };
      expect(buildSubmissionTokenSignature({ first: shared, second: shared })).toBe(
        '{"first":{"id":"item-1","qty":2},"second":{"id":"item-1","qty":2}}'
      );

      // Root undefined and array undefined elements rejected
      expect(() => buildSubmissionTokenSignature(undefined)).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature([1, undefined])).toThrow(TypeError);

      // Non-finite numbers rejected (cannot collide with "NaN"/"Infinity" strings)
      expect(() => buildSubmissionTokenSignature(Number.NaN)).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(Number.POSITIVE_INFINITY)).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(Number.NEGATIVE_INFINITY)).toThrow(TypeError);
      expect(buildSubmissionTokenSignature("NaN")).toBe('"NaN"');
      expect(buildSubmissionTokenSignature("Infinity")).toBe('"Infinity"');

      // Unsupported primitives and non-plain objects rejected explicitly
      expect(() => buildSubmissionTokenSignature(10n)).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(() => {})).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(Symbol("x"))).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(new Map([["a", 1]]))).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(new Set(["a"]))).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(/abc/i)).toThrow(TypeError);
      expect(() => buildSubmissionTokenSignature(new Date("2026-01-01T00:00:00Z"))).toThrow(
        TypeError
      );

      class CustomBox {
        value = 1;
      }
      expect(() => buildSubmissionTokenSignature(new CustomBox())).toThrow(TypeError);

      // Circular object & circular array references rejected without stack overflow
      const circularObj: Record<string, unknown> = { name: "loop" };
      circularObj.self = circularObj;
      expect(() => buildSubmissionTokenSignature(circularObj)).toThrow(TypeError);

      const circularArr: unknown[] = [];
      circularArr.push(circularArr);
      expect(() => buildSubmissionTokenSignature(circularArr)).toThrow(TypeError);
    });

    it("preserves full compatibility with quotation exports and stays runtime-agnostic", () => {
      expect(createQuotationSubmissionToken).toBe(createClientSubmissionToken);
      expect(resolveQuotationSubmissionToken).toBe(resolveStableSubmissionToken);

      const source = fs.readFileSync(
        path.resolve(import.meta.dirname, "../src/lib/utils/submissionToken.ts"),
        "utf8"
      );
      expect(source).not.toContain("server-only");
      expect(source).not.toContain('"use client"');
      expect(source).not.toContain("window.");
      expect(source).not.toContain("document.");
    });
  });

  describe("inventory database error classification", () => {
    it("distinguishes every opening-stock failure condition accurately without collision", () => {
      const inactiveWh = classifyInventoryDbError(
        "Opening stock cannot be recorded for an inactive warehouse.",
        "22023"
      );
      expect(inactiveWh.code).toBe("validation_error");
      expect(inactiveWh.message).toMatch(/inactive warehouse/i);
      expect(inactiveWh.message).not.toMatch(/already exist/i);

      const archivedProd = classifyInventoryDbError(
        "Opening stock cannot be recorded for an archived product.",
        "22023"
      );
      expect(archivedProd.code).toBe("validation_error");
      expect(archivedProd.message).toMatch(/archived product/i);
      expect(archivedProd.message).not.toMatch(/already exist/i);

      const existingBalance = classifyInventoryDbError(
        "Opening stock can only be recorded before non-zero stock exists for this warehouse product.",
        "22023"
      );
      expect(existingBalance.code).toBe("validation_error");
      expect(existingBalance.message).toMatch(/non-zero stock balance/i);

      const existingMovements = classifyInventoryDbError(
        "Opening stock cannot be recorded because stock movements already exist for this warehouse product.",
        "22023"
      );
      expect(existingMovements.code).toBe("validation_error");
      expect(existingMovements.message).toMatch(/stock movements already exist/i);

      const genericOpening = classifyInventoryDbError(
        "Opening stock cannot be recorded under unknown rule.",
        "22023"
      );
      expect(genericOpening.code).toBe("validation_error");
      expect(genericOpening.message).not.toMatch(/unknown rule/i);
    });

    it("classifies Stage A and Migration 0021 validation, conflict, overflow, and permission errors safely", () => {
      // Inactive warehouse & archived product for non-opening operations
      expect(
        classifyInventoryDbError(
          "Stock adjustments cannot be recorded for an inactive warehouse.",
          "22023"
        ).message
      ).toMatch(/inactive warehouse/i);

      expect(
        classifyInventoryDbError(
          "Cannot configure a positive or zero reorder level for an archived product.",
          "22023"
        ).message
      ).toMatch(/archived product/i);

      // Quantity zero/negative vs upper-bound overflow vs valuation overflow
      const zeroOrNegQty = classifyInventoryDbError(
        "Adjustment quantity must be greater than zero and within supported limits.",
        "22023"
      );
      expect(zeroOrNegQty.code).toBe("validation_error");
      expect(zeroOrNegQty.message).toMatch(/greater than zero and within supported limits/i);

      const qtyOverflow = classifyInventoryDbError(
        "Resulting stock quantity exceeds maximum supported limit (999,999,999.999).",
        "22023"
      );
      expect(qtyOverflow.code).toBe("validation_error");
      expect(qtyOverflow.message).toMatch(/stock quantity exceeds/i);

      const valOverflow = classifyInventoryDbError(
        "Resulting usable stock value exceeds maximum supported INR limit.",
        "22023"
      );
      expect(valOverflow.code).toBe("validation_error");
      expect(valOverflow.message).toMatch(/valuation exceeds/i);

      // Reachability both with SQLSTATE 22023 and with code omitted
      const transferActiveMsg =
        "Transfers require both source and destination warehouses to be active.";
      const transferWithCode = classifyInventoryDbError(transferActiveMsg, "22023");
      const transferWithoutCode = classifyInventoryDbError(transferActiveMsg);
      expect(transferWithCode.code).toBe("validation_error");
      expect(transferWithoutCode).toEqual(transferWithCode);
      expect(transferWithoutCode.message).toMatch(/source and destination warehouses to be active/i);

      const unsettledMsg =
        "Receipt quantity exceeds remaining unsettled quantity on transfer line.";
      const unsettledWithCode = classifyInventoryDbError(unsettledMsg, "22023");
      const unsettledWithoutCode = classifyInventoryDbError(unsettledMsg);
      expect(unsettledWithCode.code).toBe("validation_error");
      expect(unsettledWithoutCode).toEqual(unsettledWithCode);
      expect(unsettledWithoutCode.message).toMatch(/remaining unsettled quantity/i);

      // Available stock and missing valuation
      expect(
        classifyInventoryDbError(
          "Adjusted quantity exceeds available unreserved stock.",
          "22023"
        ).code
      ).toBe("validation_error");

      const missingVal = classifyInventoryDbError(
        "Inventory valuation record is missing for positive usable stock.",
        "23514"
      );
      expect(missingVal.code).toBe("validation_error");
      expect(missingVal.message).toMatch(/valuation record is missing/i);

      // Reorder level validation
      expect(
        classifyInventoryDbError(
          "Reorder level must be between 0 and 999999999.999.",
          "22023"
        ).message
      ).toMatch(/reorder level/i);

      // Serial errors without leaking submitted serial tokens
      const missingSerial = classifyInventoryDbError(
        'Serial number "MOD-SECRET-999" does not exist for this product.',
        "23503"
      );
      expect(missingSerial.code).toBe("validation_error");
      expect(missingSerial.message).toMatch(/serial numbers do not exist/i);
      expect(missingSerial.message).not.toContain("MOD-SECRET-999");

      const wrongWhSerial = classifyInventoryDbError(
        'Serial number "MOD-SECRET-001" is not located in the selected warehouse.',
        "22023"
      );
      expect(wrongWhSerial.code).toBe("validation_error");
      expect(wrongWhSerial.message).toMatch(/not located in the selected warehouse/i);
      expect(wrongWhSerial.message).not.toContain("MOD-SECRET-001");

      const badStatusSerial = classifyInventoryDbError(
        'Serial number "MOD-SECRET-002" is not available (current status: reserved).',
        "22023"
      );
      expect(badStatusSerial.code).toBe("validation_error");
      expect(badStatusSerial.message).toMatch(/compatible status/i);
      expect(badStatusSerial.message).not.toContain("MOD-SECRET-002");

      const dupSerial = classifyInventoryDbError(
        'Duplicate serial number "MOD-DUP-1" submitted in request.',
        "23505"
      );
      expect(dupSerial.code).toBe("conflict");
      expect(dupSerial.message).not.toContain("MOD-DUP-1");

      // Unrelated 23503 foreign key must NOT masquerade as serial error
      const unrelatedFk = classifyInventoryDbError(
        'insert or update on table "inventory_balances" violates foreign key constraint "inventory_balances_company_warehouse_fkey"',
        "23503"
      );
      expect(unrelatedFk.code).toBe("validation_error");
      expect(unrelatedFk.message).not.toMatch(/serial/i);
      expect(unrelatedFk.message).not.toContain("inventory_balances");

      // Idempotency token reuse conflict without UUID leak
      const idemConflict = classifyInventoryDbError(
        "Submission token 11111111-1111-4111-8111-111111111111 has already been used for a different inventory action or parameters.",
        "23505"
      );
      expect(idemConflict.code).toBe("conflict");
      expect(idemConflict.message).toMatch(/submission token/i);
      expect(idemConflict.message).not.toContain("11111111");

      // Migration 0021 transfer / damage / cost-basis classifications
      expect(
        classifyInventoryDbError(
          'duplicate key value violates unique constraint "inventory_damage_recovery_req_serials_one_pending_idx"',
          "23505"
        ).code
      ).toBe("conflict");
      expect(
        classifyInventoryDbError(
          "Transfer TRF-0001 is in received status and cannot receive further stock.",
          "22023"
        ).code
      ).toBe("conflict");
      expect(
        classifyInventoryDbError(
          "Recovered INR value cannot exceed damaged carrying cost basis.",
          "22023"
        ).message
      ).toMatch(/cost basis/i);
      expect(
        classifyInventoryDbError(
          "Only company owners, admins, or operations users can execute warehouse transfers.",
          "P0001"
        ).code
      ).toBe("permission_denied");
    });

    it("keeps unknown errors safe without exposing raw SQL or internal details", () => {
      expect(isInventoryMigrationPendingError("unexpected syntax error at foo")).toBe(
        false
      );

      const unknown = classifyInventoryDbError(
        'ERROR: column "internal_cost_paise" does not qualify in subquery cost_table_42',
        "XX000"
      );
      expect(unknown.code).toBe("unexpected");
      expect(unknown.isMigrationPending).toBe(false);
      expect(unknown.message).not.toContain("internal_cost_paise");
      expect(unknown.message).not.toContain("cost_table_42");
      expect(mapInventoryDbError(undefined)).toMatch(/try again/i);
    });
  });
});
