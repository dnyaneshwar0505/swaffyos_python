import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  classifyInventoryDbError,
  mapInventoryDbError,
} from "@/lib/inventory/errors";
import {
  computeAvailableDamagedQuantity,
  computeTransferLineSettlement,
  formatDamageRecoveryFinancialSummary,
  formatDamageRecoveryRequestStatus,
  formatInventoryTransferMode,
  formatInventoryTransferSerialDisposition,
  formatInventoryTransferStatus,
  INVALID_INVENTORY_DISPLAY,
  formatInventoryCurrency,
  redactFinancialDamageFields,
} from "@/lib/inventory/presentation";
import {
  ROLE_PERMISSIONS,
  hasPermission,
} from "@/lib/permissions/permissions";
import {
  buildSubmissionTokenSignature,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/utils/submissionToken";
import {
  ALL_INVENTORY_ACTION_NAMES,
  INVENTORY_DAMAGE_RECOVERY_STATUSES,
  INVENTORY_TRANSFER_MODES,
  INVENTORY_TRANSFER_SERIAL_DISPOSITIONS,
  INVENTORY_TRANSFER_STATUSES,
  TRANSFER_AND_DAMAGE_ACTION_NAMES,
  TRANSFER_AND_DAMAGE_PERMISSION_MATRIX,
  cancelDamageRecoveryRequestSchema,
  cancelWarehouseTransferSchema,
  directWarehouseTransferSchema,
  dispatchWarehouseTransferSchema,
  markInventoryDamagedSchema,
  receiveWarehouseTransferSchema,
  recoverDamagedInventorySchema,
  rejectDamageRecoveryRequestSchema,
  requestDamageRecoveryReviewSchema,
  writeOffDamagedInventorySchema,
} from "@/schemas/inventory";

const SRC_WAREHOUSE_ID = "11111111-1111-4111-8111-111111111111";
const DST_WAREHOUSE_ID = "22222222-2222-4222-8222-222222222222";
const PRODUCT_ID_A = "33333333-3333-4333-8333-333333333333";
const PRODUCT_ID_B = "44444444-4444-4444-8444-444444444444";
const TRANSFER_ID = "55555555-5555-4555-8555-555555555555";
const LINE_ID_A = "66666666-6666-4666-8666-666666666666";
const LINE_ID_B = "77777777-7777-4777-8777-777777777777";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const TOKEN_A = "99999999-9999-4999-8999-999999999999";
const REF_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type CompanyRoleKey = keyof typeof ROLE_PERMISSIONS;
const ALL_ROLES = Object.keys(ROLE_PERMISSIONS) as CompanyRoleKey[];

describe("Milestone 3.1.3.4 Stage 2F — Permission Separation & Contract Alignment", () => {
  it("enforces exact role matrix for warehouse transfers vs damage operations vs financial valuation", () => {
    // Warehouse transfers: owner, company_admin, operations
    for (const role of ALL_ROLES) {
      const expectedTransfer =
        role === "owner" || role === "company_admin" || role === "operations";
      expect(hasPermission(role, "inventory:manage_transfers")).toBe(
        expectedTransfer
      );
    }

    // Operational damage reporting & recovery review requests: owner, company_admin, operations, finance
    for (const role of ALL_ROLES) {
      const expectedDamage =
        role === "owner" ||
        role === "company_admin" ||
        role === "operations" ||
        role === "finance";
      expect(hasPermission(role, "inventory:manage_damage")).toBe(
        expectedDamage
      );
    }

    // Financial recovery/reject/writeoff & valuation gates exclude operations
    expect(hasPermission("operations", "inventory:read_valuation")).toBe(false);
    expect(hasPermission("operations", "inventory:manage_valuation")).toBe(
      false
    );
    expect(
      hasPermission("operations", "inventory:manage_financial_stock")
    ).toBe(false);

    expect(hasPermission("finance", "inventory:read_valuation")).toBe(true);
    expect(hasPermission("finance", "inventory:manage_valuation")).toBe(true);
    expect(hasPermission("finance", "inventory:manage_financial_stock")).toBe(
      true
    );
    expect(hasPermission("finance", "inventory:manage_transfers")).toBe(false);
  });

  it("matches every action entry in TRANSFER_AND_DAMAGE_PERMISSION_MATRIX to ROLE_PERMISSIONS", () => {
    expect(TRANSFER_AND_DAMAGE_ACTION_NAMES).toHaveLength(10);
    expect(ALL_INVENTORY_ACTION_NAMES).toHaveLength(14);

    for (const action of TRANSFER_AND_DAMAGE_ACTION_NAMES) {
      const contract = TRANSFER_AND_DAMAGE_PERMISSION_MATRIX[action];
      for (const role of ALL_ROLES) {
        const hasAllPerms = contract.requiredPermissions.every((perm) =>
          ROLE_PERMISSIONS[role].includes(perm)
        );
        const isListedRole = (contract.allowedRoles as readonly string[]).includes(
          role
        );
        expect(hasAllPerms).toBe(isListedRole);
      }
    }
  });

  it("aligns ALL_INVENTORY_ACTION_NAMES with Migration 0021 idempotency check constraint", () => {
    const migrationSql = readFileSync(
      path.join(
        process.cwd(),
        "supabase",
        "migrations",
        "20261212000021_inventory_transfers_and_damage_lifecycle.sql"
      ),
      "utf8"
    );
    for (const action of ALL_INVENTORY_ACTION_NAMES) {
      expect(migrationSql).toContain(`'${action}'`);
    }
  });
});

describe("Milestone 3.1.3.4 Stage 2F — Warehouse Transfer Schemas", () => {
  it("validates dispatch and direct warehouse transfers including serialized line parity", () => {
    const validPayload = {
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        {
          companyProductId: PRODUCT_ID_A,
          quantity: 2,
          serialNumbers: ["INV-001", "INV-002"],
          notes: "Checked by store team",
        },
        {
          companyProductId: PRODUCT_ID_B,
          quantity: "12.345",
          serialNumbers: null,
        },
      ],
      reason: "Move stock to Pune site store",
      notes: "Dispatched via morning truck",
      submissionToken: TOKEN_A,
    };

    expect(dispatchWarehouseTransferSchema.safeParse(validPayload).success).toBe(
      true
    );
    expect(directWarehouseTransferSchema.safeParse(validPayload).success).toBe(
      true
    );
  });

  it("rejects same source and destination warehouse, duplicate products, cumulative overflow, and serial mismatches", () => {
    const sameWh = dispatchWarehouseTransferSchema.safeParse({
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: SRC_WAREHOUSE_ID.toUpperCase(),
      lines: [{ companyProductId: PRODUCT_ID_A, quantity: 1 }],
      reason: "Same warehouse attempt",
    });
    expect(sameWh.success).toBe(false);

    const dupProduct = dispatchWarehouseTransferSchema.safeParse({
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        { companyProductId: PRODUCT_ID_A, quantity: 1 },
        { companyProductId: PRODUCT_ID_A.toUpperCase(), quantity: 2 },
      ],
      reason: "Duplicate line product",
    });
    expect(dupProduct.success).toBe(false);

    const cumulativeOverflow = directWarehouseTransferSchema.safeParse({
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        { companyProductId: PRODUCT_ID_A, quantity: 600_000_000 },
        { companyProductId: PRODUCT_ID_B, quantity: 600_000_000 },
      ],
      reason: "Cumulative quantity overflow",
    });
    expect(cumulativeOverflow.success).toBe(false);

    const badSerialCount = dispatchWarehouseTransferSchema.safeParse({
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        {
          companyProductId: PRODUCT_ID_A,
          quantity: 2,
          serialNumbers: ["INV-001"],
        },
      ],
      reason: "Serial parity check",
    });
    expect(badSerialCount.success).toBe(false);

    const dupSerial = dispatchWarehouseTransferSchema.safeParse({
      sourceWarehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        {
          companyProductId: PRODUCT_ID_A,
          quantity: 2,
          serialNumbers: ["INV-001", "inv-001"],
        },
      ],
      reason: "Duplicate serial check",
    });
    expect(dupSerial.success).toBe(false);
  });

  it("validates receive_warehouse_transfer_atomic payload, good/damaged split, and serial exclusivity", () => {
    const validSplit = receiveWarehouseTransferSchema.safeParse({
      transferId: TRANSFER_ID,
      lineReceipts: [
        {
          transferLineId: LINE_ID_A,
          receivedGoodQty: 1,
          damagedInTransitQty: 1,
          goodSerialNumbers: ["INV-001"],
          damagedSerialNumbers: ["INV-002"],
        },
        {
          transferLineId: LINE_ID_B,
          damagedInTransitQty: 3.5,
        },
      ],
      notes: "One inverter dented in transit",
      submissionToken: TOKEN_A,
    });
    expect(validSplit.success).toBe(true);
    if (validSplit.success) {
      expect(validSplit.data.lineReceipts[1]?.receivedGoodQty).toBe(0);
    }

    const zeroTotal = receiveWarehouseTransferSchema.safeParse({
      transferId: TRANSFER_ID,
      lineReceipts: [
        {
          transferLineId: LINE_ID_A,
          receivedGoodQty: 0,
          damagedInTransitQty: 0,
        },
      ],
    });
    expect(zeroTotal.success).toBe(false);

    const serialOverlap = receiveWarehouseTransferSchema.safeParse({
      transferId: TRANSFER_ID,
      lineReceipts: [
        {
          transferLineId: LINE_ID_A,
          receivedGoodQty: 1,
          damagedInTransitQty: 1,
          goodSerialNumbers: ["SN-100"],
          damagedSerialNumbers: ["sn-100"],
        },
      ],
    });
    expect(serialOverlap.success).toBe(false);

    const serialsWhenQtyZero = receiveWarehouseTransferSchema.safeParse({
      transferId: TRANSFER_ID,
      lineReceipts: [
        {
          transferLineId: LINE_ID_A,
          receivedGoodQty: 2,
          damagedInTransitQty: 0,
          damagedSerialNumbers: ["SN-200"],
        },
      ],
    });
    expect(serialsWhenQtyZero.success).toBe(false);

    const dupLine = receiveWarehouseTransferSchema.safeParse({
      transferId: TRANSFER_ID,
      lineReceipts: [
        { transferLineId: LINE_ID_A, receivedGoodQty: 1 },
        { transferLineId: LINE_ID_A.toUpperCase(), receivedGoodQty: 1 },
      ],
    });
    expect(dupLine.success).toBe(false);

    // Reject empty and >100 transfer lines / line receipts and non-integer qty with serials
    expect(
      dispatchWarehouseTransferSchema.safeParse({
        sourceWarehouseId: SRC_WAREHOUSE_ID,
        destinationWarehouseId: DST_WAREHOUSE_ID,
        lines: [],
        reason: "Empty lines invalid",
      }).success
    ).toBe(false);

    expect(
      dispatchWarehouseTransferSchema.safeParse({
        sourceWarehouseId: SRC_WAREHOUSE_ID,
        destinationWarehouseId: DST_WAREHOUSE_ID,
        lines: [
          {
            companyProductId: PRODUCT_ID_A,
            quantity: 1.5,
            serialNumbers: ["SN-1"],
          },
        ],
        reason: "Fractional serialized dispatch",
      }).success
    ).toBe(false);

    expect(
      receiveWarehouseTransferSchema.safeParse({
        transferId: TRANSFER_ID,
        lineReceipts: [],
      }).success
    ).toBe(false);

    const manyReceipts = Array.from({ length: 101 }, (_, idx) => ({
      transferLineId: `66666666-6666-4666-8666-${String(idx).padStart(12, "0")}`,
      receivedGoodQty: 1,
    }));
    expect(
      receiveWarehouseTransferSchema.safeParse({
        transferId: TRANSFER_ID,
        lineReceipts: manyReceipts,
      }).success
    ).toBe(false);
  });

  it("validates cancel_warehouse_transfer_atomic contract", () => {
    expect(
      cancelWarehouseTransferSchema.safeParse({
        transferId: TRANSFER_ID,
        reason: "Site installation postponed",
      }).success
    ).toBe(true);

    expect(
      cancelWarehouseTransferSchema.safeParse({
        transferId: TRANSFER_ID,
        reason: "ab",
      }).success
    ).toBe(false);
  });
});

describe("Milestone 3.1.3.4 Stage 2F — Damage Lifecycle & Recovery Schemas", () => {
  it("validates quarantine and operational recovery request schemas", () => {
    const valid = {
      warehouseId: SRC_WAREHOUSE_ID,
      companyProductId: PRODUCT_ID_A,
      quantity: 2,
      reason: "Glass cracked during unloading",
      notes: "Documented with warehouse supervisor photo inspection.",
      serialNumbers: ["MOD-101", "MOD-102"],
    };

    expect(markInventoryDamagedSchema.safeParse(valid).success).toBe(true);
    expect(requestDamageRecoveryReviewSchema.safeParse(valid).success).toBe(
      true
    );

    const shortNotes = markInventoryDamagedSchema.safeParse({
      ...valid,
      notes: "1234",
    });
    expect(shortNotes.success).toBe(false);
  });

  it("validates cancel & finance reject recovery request contracts", () => {
    expect(
      cancelDamageRecoveryRequestSchema.safeParse({
        requestId: REQUEST_ID,
        notes: "Duplicate request raised by mistake.",
      }).success
    ).toBe(true);

    expect(
      rejectDamageRecoveryRequestSchema.safeParse({
        requestId: REQUEST_ID,
        reviewNotes: "Structural micro-cracks cannot be repaired safely.",
      }).success
    ).toBe(true);

    expect(
      rejectDamageRecoveryRequestSchema.safeParse({
        requestId: REQUEST_ID,
        reviewNotes: "No",
      }).success
    ).toBe(false);
  });

  it("requires explicit non-negative 2-decimal recoveredValueInr on damage recovery", () => {
    expect(
      recoverDamagedInventorySchema.safeParse({
        warehouseId: SRC_WAREHOUSE_ID,
        companyProductId: PRODUCT_ID_A,
        quantity: 1,
        recoveredValueInr: 0,
        reason: "Salvaged spare parts",
        notes: "Approved by finance controller after inspection.",
        recoveryRequestId: REQUEST_ID,
      }).success
    ).toBe(true);

    expect(
      recoverDamagedInventorySchema.safeParse({
        warehouseId: SRC_WAREHOUSE_ID,
        companyProductId: PRODUCT_ID_A,
        quantity: 1,
        recoveredValueInr: "14500.75",
        reason: "OEM repair completed",
        notes: "Approved with vendor credit note verified.",
      }).success
    ).toBe(true);

    // Reject missing, negative, >2 decimals, above numeric(16,2) max, and unsafe high JS numbers
    for (const badValue of [
      undefined,
      null,
      "",
      -1,
      "12.345",
      12.345,
      "99999999999999.999",
      "100000000000000",
      "100000000000000.00",
      95_000_000_000_000.12,
      99_999_999_999_999.99,
    ]) {
      expect(
        recoverDamagedInventorySchema.safeParse({
          warehouseId: SRC_WAREHOUSE_ID,
          companyProductId: PRODUCT_ID_A,
          quantity: 1,
          recoveredValueInr: badValue,
          reason: "OEM repair completed",
          notes: "Approved with vendor credit note verified.",
        }).success
      ).toBe(false);
    }

    // Database numeric(16,2) maximum accepted as exact decimal string without float rounding
    const maxParsed = recoverDamagedInventorySchema.safeParse({
      warehouseId: SRC_WAREHOUSE_ID,
      companyProductId: PRODUCT_ID_A,
      quantity: 1,
      recoveredValueInr: "99999999999999.99",
      reason: "Maximum boundary valuation check",
      notes: "Exact numeric(16,2) boundary verified with finance.",
    });
    expect(maxParsed.success).toBe(true);
    if (maxParsed.success) {
      expect(maxParsed.data.recoveredValueInr).toBe("99999999999999.99");
    }

    // Ordinary INR strings up to safe integer paise preserve numeric output
    const ordinaryStringParsed = recoverDamagedInventorySchema.safeParse({
      warehouseId: SRC_WAREHOUSE_ID,
      companyProductId: PRODUCT_ID_A,
      quantity: 1,
      recoveredValueInr: "14500.75",
      reason: "Ordinary recovery check",
      notes: "Ordinary string value converted cleanly.",
    });
    expect(ordinaryStringParsed.success).toBe(true);
    if (ordinaryStringParsed.success) {
      expect(ordinaryStringParsed.data.recoveredValueInr).toBe(14500.75);
    }
  });

  it("validates write-off referenceType/referenceId coupling", () => {
    expect(
      writeOffDamagedInventorySchema.safeParse({
        warehouseId: SRC_WAREHOUSE_ID,
        companyProductId: PRODUCT_ID_A,
        quantity: 1,
        reason: "Irreparable storm damage",
        notes: "Insurance surveyor report approved write-off.",
        referenceType: "insurance_claim",
        referenceId: REF_ID,
      }).success
    ).toBe(true);

    // referenceId without referenceType must fail
    const missingRefType = writeOffDamagedInventorySchema.safeParse({
      warehouseId: SRC_WAREHOUSE_ID,
      companyProductId: PRODUCT_ID_A,
      quantity: 1,
      reason: "Irreparable storm damage",
      notes: "Insurance surveyor report approved write-off.",
      referenceId: REF_ID,
    });
    expect(missingRefType.success).toBe(false);
  });
});

describe("Milestone 3.1.3.4 Stage 2F — Migration 0021 Error Classification", () => {
  it("classifies transfer and damage concurrency/status conflicts without leaking raw SQL", () => {
    const conflicts = [
      "Recovery quantity conflicts with other pending recovery review request(s).",
      'Serial number "SN-INTERNAL-77" is reserved by another pending recovery request.',
      "Settled transfer serial disposition (received_good) is terminal and immutable.",
      "Released recovery request serial cannot be re-opened.",
      "Transfer is in terminal status (cancelled) and cannot receive further stock.",
      "Only pending recovery requests can be rejected.",
    ];

    for (const msg of conflicts) {
      const classified = classifyInventoryDbError(msg, "P0001");
      expect(classified.code).toBe("conflict");
      expect(classified.message).not.toContain("SN-INTERNAL-77");
      expect(classified.message).not.toContain("P0001");
    }
  });

  it("classifies Migration 0021 validation errors cleanly and strips UUIDs", () => {
    const cases: Array<[string, string, string]> = [
      [
        "Duplicate product 33333333-3333-4333-8333-333333333333 in transfer lines.",
        "33333333",
        "Each product can only appear once per transfer.",
      ],
      [
        "Duplicate transferLineId 66666666-6666-4666-8666-666666666666 in receipt payload.",
        "66666666",
        "Each transfer line can only appear once per receipt.",
      ],
      [
        "Source valuation record is missing for balance 11111111.",
        "11111111",
        "Inventory valuation record is missing",
      ],
      [
        "Source reserved balance is insufficient for transfer receipt.",
        "postgres",
        "Source warehouse reserved stock balance",
      ],
      [
        "Explicit non-negative recovered INR value (up to 2 decimals) is required.",
        "numeric",
        "Recovered value (INR)",
      ],
      [
        "Recovered serial numbers must match the serials attached to the recovery request.",
        "SELECT",
        "Recovery details must match",
      ],
      [
        "Reference type is required when reference ID is provided.",
        "table",
        "Reference type is required",
      ],
    ];

    for (const [rawMessage, forbiddenLeak, expectedSubstring] of cases) {
      const result = classifyInventoryDbError(rawMessage, "22023");
      expect(result.code).toBe("validation_error");
      expect(result.message).toContain(expectedSubstring);
      expect(result.message).not.toContain(forbiddenLeak);

      // Same Migration 0021 validation phrases must also classify cleanly without SQLSTATE
      const withoutCode = classifyInventoryDbError(rawMessage);
      expect(withoutCode.code).toBe("validation_error");
      expect(withoutCode.message).toContain(expectedSubstring);
      expect(withoutCode.message).not.toContain(forbiddenLeak);
    }

    // Verify additional SQLSTATE-less Migration 0021 phrases & recovery stock shortage
    const sqlstatelessValidation: Array<[string, string]> = [
      [
        "Transfer cannot be received because the destination warehouse is inactive.",
        "destination warehouse is inactive",
      ],
      [
        "Recovery quantity exceeds available damaged stock.",
        "exceeds available damaged stock",
      ],
      [
        "Source and destination warehouses must be different.",
        "must be different",
      ],
      [
        "Between 1 and 100 transfer line items are required.",
        "1 and 100 transfer line items",
      ],
      [
        "Between 1 and 100 line receipts are required.",
        "1 and 100 line receipts",
      ],
      [
        "Source reserved balance is insufficient to release remaining transfer quantity.",
        "reserved stock balance",
      ],
      [
        "Recovery request does not match warehouse or product.",
        "Recovery details must match",
      ],
      [
        "Recovery quantity (2) must match requested quantity (3).",
        "Recovery details must match",
      ],
      [
        "Transfer reason is required (3 to 300 characters).",
        "reason and notes",
      ],
      [
        "Detailed damage notes are required (5 to 2000 characters).",
        "reason and notes",
      ],
      [
        "Review notes are required to reject a recovery request (3 to 2000 characters).",
        "reason and notes",
      ],
    ];
    for (const [rawMessage, expectedSubstring] of sqlstatelessValidation) {
      const noCode = classifyInventoryDbError(rawMessage);
      expect(noCode.code).toBe("validation_error");
      expect(noCode.message).toContain(expectedSubstring);
    }

    // Plural not-found error with and without SQLSTATE 23503
    expect(
      classifyInventoryDbError("One or more products do not exist in this company.").code
    ).toBe("not_found");
    expect(
      classifyInventoryDbError(
        "One or more products do not exist in this company.",
        "23503"
      ).code
    ).toBe("not_found");

    // Unrelated error mentioning generic words like "notes" must stay unexpected
    expect(
      classifyInventoryDbError('column "notes" violates unrelated constraint', "XX000").code
    ).toBe("unexpected");

    const mapped = mapInventoryDbError(
      "Recovered value cannot exceed damaged carrying cost basis."
    );
    expect(mapped).toBe(
      "Recovered value cannot exceed the damaged stock cost basis."
    );
  });

  it("maps unrecognized internal errors to safe generic message without leaks", () => {
    const unknown = classifyInventoryDbError(
      'relation "private.inventory_valuations" violates internal invariant on row 999',
      "XX000"
    );
    expect(unknown.code).toBe("unexpected");
    expect(unknown.message).not.toContain("private.inventory_valuations");
    expect(unknown.message).not.toContain("XX000");
  });
});

describe("Milestone 3.1.3.4 Stage 2F — Submission Token Compatibility", () => {
  it("produces deterministic signatures for nested transfer lines, receipts, and serials", () => {
    const sig1 = buildSubmissionTokenSignature({
      action: "dispatch_transfer",
      warehouseId: SRC_WAREHOUSE_ID,
      destinationWarehouseId: DST_WAREHOUSE_ID,
      lines: [
        {
          companyProductId: PRODUCT_ID_A,
          quantity: 2,
          serialNumbers: ["SN-1", "SN-2"],
        },
      ],
      reason: "Move stock",
    });

    const sig2 = buildSubmissionTokenSignature({
      reason: "Move stock",
      lines: [
        {
          serialNumbers: ["SN-1", "SN-2"],
          quantity: 2,
          companyProductId: PRODUCT_ID_A,
        },
      ],
      destinationWarehouseId: DST_WAREHOUSE_ID,
      warehouseId: SRC_WAREHOUSE_ID,
      action: "dispatch_transfer",
    });

    expect(sig1).toBe(sig2);

    const state1: StableSubmissionTokenState = resolveStableSubmissionToken(
      null,
      sig1
    );
    expect(state1.token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );

    // Retry on failed/pending same payload reuses identical token
    const retried = resolveStableSubmissionToken(state1, sig2);
    expect(retried).toBe(state1);
    expect(retried.token).toBe(state1.token);

    // Payload change rotates to a fresh token
    const receiptSig = buildSubmissionTokenSignature({
      action: "receive_transfer",
      transferId: TRANSFER_ID,
      lineReceipts: [
        {
          transferLineId: LINE_ID_A,
          receivedGoodQty: 1,
          damagedInTransitQty: 1,
          goodSerialNumbers: ["SN-1"],
          damagedSerialNumbers: ["SN-2"],
        },
      ],
    });
    const changed = resolveStableSubmissionToken(state1, receiptSig);
    expect(changed.token).not.toBe(state1.token);
    expect(changed.signature).toBe(receiptSig);

    // Clearing token after success allocates a fresh token on next identical submit
    const afterSuccess = resolveStableSubmissionToken(null, sig1);
    expect(afterSuccess.token).not.toBe(state1.token);
  });
});

describe("Milestone 3.1.3.4 Stage 2F — Presentation & Financial Privacy", () => {
  it("formats transfer modes, statuses, serial dispositions, and recovery statuses cleanly", () => {
    for (const mode of INVENTORY_TRANSFER_MODES) {
      expect(formatInventoryTransferMode(mode).length).toBeGreaterThan(3);
    }
    for (const status of INVENTORY_TRANSFER_STATUSES) {
      expect(formatInventoryTransferStatus(status).length).toBeGreaterThan(3);
    }
    for (const disposition of INVENTORY_TRANSFER_SERIAL_DISPOSITIONS) {
      expect(
        formatInventoryTransferSerialDisposition(disposition).length
      ).toBeGreaterThan(3);
    }
    for (const reqStatus of INVENTORY_DAMAGE_RECOVERY_STATUSES) {
      expect(
        formatDamageRecoveryRequestStatus(reqStatus).length
      ).toBeGreaterThan(3);
    }
  });

  it("computes transfer line settlement and available damaged stock without float drift", () => {
    const settlement = computeTransferLineSettlement({
      dispatchedQty: "10.500",
      receivedGoodQty: "4.125",
      damagedInTransitQty: "1.375",
    });
    expect(settlement).toEqual({
      dispatchedQty: 10.5,
      receivedGoodQty: 4.125,
      damagedInTransitQty: 1.375,
      settledQty: 5.5,
      remainingQty: 5,
      isFullySettled: false,
      hasSettlementOverflow: false,
    });

    const damagedAvail = computeAvailableDamagedQuantity({
      damagedQty: "3.300",
      pendingRecoveryRequestedQty: "1.100",
    });
    expect(damagedAvail).toEqual({
      damagedQty: 3.3,
      pendingRecoveryRequestedQty: 1.1,
      availableDamagedQty: 2.2,
      hasReservationOverflow: false,
    });

    expect(() =>
      computeAvailableDamagedQuantity({
        damagedQty: -1,
        pendingRecoveryRequestedQty: 0,
      })
    ).toThrow();
  });

  it("enforces valuation permission gating and financial field redaction for operational roles", () => {
    // Non-true capability inputs fail closed
    for (const badCap of [
      false,
      undefined,
      null,
      0,
      "",
      "true",
      {},
    ] as unknown[]) {
      const hidden = formatDamageRecoveryFinancialSummary({
        canReadValuation: badCap as boolean,
        carryingCostInr: 45000,
        recoveredValueInr: 30000,
      });
      expect(hidden).toEqual({
        visible: false,
        carryingCostDisplay: null,
        recoveredValueDisplay: null,
        netImpairmentInr: null,
        netImpairmentDisplay: null,
      });
    }

    const visible = formatDamageRecoveryFinancialSummary({
      canReadValuation: true,
      carryingCostInr: 45000,
      recoveredValueInr: 30000,
    });
    expect(visible.visible).toBe(true);
    expect(visible.carryingCostDisplay).toBe("₹45,000");
    expect(visible.recoveredValueDisplay).toBe("₹30,000");
    expect(visible.netImpairmentInr).toBe(15000);
    expect(visible.netImpairmentDisplay).toBe("₹15,000");

    // High-value numeric(16,2) strings format accurately without float loss
    const highValueSummary = formatDamageRecoveryFinancialSummary({
      canReadValuation: true,
      carryingCostInr: "99999999999999.99",
      recoveredValueInr: "99999999999999.00",
    });
    expect(highValueSummary.visible).toBe(true);
    expect(highValueSummary.carryingCostDisplay).toBe("₹9,99,99,99,99,99,999.99");
    expect(highValueSummary.recoveredValueDisplay).toBe("₹9,99,99,99,99,99,999");
    expect(highValueSummary.netImpairmentInr).toBe(0.99);
    expect(highValueSummary.netImpairmentDisplay).toBe("₹0.99");
    expect(formatInventoryCurrency("99999999999999.99")).toBe(
      "₹9,99,99,99,99,99,999.99"
    );
    expect(formatInventoryCurrency(95_000_000_000_000.12)).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(() =>
      formatDamageRecoveryFinancialSummary({
        canReadValuation: true,
        carryingCostInr: "12.345",
        recoveredValueInr: 0,
      })
    ).toThrow(/2 decimal/i);
    expect(() =>
      formatDamageRecoveryFinancialSummary({
        canReadValuation: true,
        carryingCostInr: 95_000_000_000_000.12,
        recoveredValueInr: 0,
      })
    ).toThrow(/decimal strings/i);

    // Exhaustive recursive redaction covering all real snake_case + camelCase DB/RPC financial fields
    const rawRow = {
      id: REQUEST_ID,
      quantity: 2,
      reason: "Damaged inverter",
      serialNumbers: ["SN-1", "SN-2"],
      damaged_carrying_cost_inr: 45000,
      damaged_cost_basis_inr: 45000,
      damaged_basis_before_inr: 45000,
      damaged_basis_after_inr: 0,
      damaged_basis_delta_inr: -45000,
      cumulative_impairment_inr: 15000,
      cumulative_writeoff_inr: 0,
      usable_value_before_inr: 90000,
      usable_value_after_inr: 120000,
      usable_value_delta_inr: 30000,
      unit_cost_inr: 22500,
      total_cost_inr: 45000,
      avg_unit_cost_inr: 22500,
      usable_value_inr: 120000,
      recovered_value_inr: 30000,
      impairment_loss_inr: 15000,
      writeoff_expense_inr: 0,
      nested: {
        label: "Keep operational label",
        unitCostInr: 22500,
        unitCostAppliedInr: 22500,
        totalCostInr: 45000,
        avgUnitCostInr: 22500,
        avgUnitCostAfterInr: 22500,
        usableValueInr: 120000,
        usableValueBeforeInr: 90000,
        usableValueAfterInr: 120000,
        usableValueDeltaInr: 30000,
        deepArray: [
          {
            lineNumber: 1,
            carryingCostInr: 45000,
            recoveredValueInr: 30000,
            impairmentLossInr: 15000,
            writeoffExpenseInr: 0,
            damagedBasisBeforeInr: 45000,
            damagedBasisAfterInr: 0,
            damagedBasisRemovedInr: 45000,
            damagedBasisDeltaInr: -45000,
            cumulativeImpairmentInr: 15000,
            cumulativeWriteoffAfterInr: 0,
          },
        ],
      },
    };

    const opsView = redactFinancialDamageFields(rawRow, false);
    expect(opsView.id).toBe(REQUEST_ID);
    expect(opsView.quantity).toBe(2);
    expect(opsView.serialNumbers).toEqual(["SN-1", "SN-2"]);
    expect(opsView.damaged_carrying_cost_inr).toBeNull();
    expect(opsView.damaged_cost_basis_inr).toBeNull();
    expect(opsView.damaged_basis_before_inr).toBeNull();
    expect(opsView.damaged_basis_after_inr).toBeNull();
    expect(opsView.damaged_basis_delta_inr).toBeNull();
    expect(opsView.cumulative_impairment_inr).toBeNull();
    expect(opsView.cumulative_writeoff_inr).toBeNull();
    expect(opsView.usable_value_before_inr).toBeNull();
    expect(opsView.usable_value_after_inr).toBeNull();
    expect(opsView.usable_value_delta_inr).toBeNull();
    expect(opsView.unit_cost_inr).toBeNull();
    expect(opsView.total_cost_inr).toBeNull();
    expect(opsView.avg_unit_cost_inr).toBeNull();
    expect(opsView.usable_value_inr).toBeNull();
    expect(opsView.recovered_value_inr).toBeNull();
    expect(opsView.impairment_loss_inr).toBeNull();
    expect(opsView.writeoff_expense_inr).toBeNull();

    expect(opsView.nested.label).toBe("Keep operational label");
    expect(opsView.nested.unitCostInr).toBeNull();
    expect(opsView.nested.unitCostAppliedInr).toBeNull();
    expect(opsView.nested.avgUnitCostAfterInr).toBeNull();
    expect(opsView.nested.deepArray[0]?.lineNumber).toBe(1);
    expect(opsView.nested.deepArray[0]?.damagedBasisAfterInr).toBeNull();
    expect(opsView.nested.deepArray[0]?.damagedBasisRemovedInr).toBeNull();
    expect(opsView.nested.deepArray[0]?.cumulativeImpairmentInr).toBeNull();
    expect(opsView.nested.deepArray[0]?.cumulativeWriteoffAfterInr).toBeNull();

    // Original input must NOT be mutated
    expect(rawRow.damaged_cost_basis_inr).toBe(45000);
    expect(rawRow.nested.deepArray[0]?.damagedBasisAfterInr).toBe(0);

    // Non-true malformed capability fails closed
    const badCapView = redactFinancialDamageFields(
      rawRow,
      "true" as unknown as boolean
    );
    expect(badCapView.damaged_cost_basis_inr).toBeNull();

    const financeView = redactFinancialDamageFields(rawRow, true);
    expect(financeView.damaged_cost_basis_inr).toBe(45000);
    expect(financeView.recovered_value_inr).toBe(30000);
    expect(financeView.nested.deepArray[0]?.cumulativeImpairmentInr).toBe(15000);
  });
});
