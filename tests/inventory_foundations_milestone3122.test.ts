import { describe, expect, it } from "vitest";
import {
  classifyInventoryDbError,
  isInventoryMigrationPendingError,
  mapInventoryDbError,
} from "@/lib/inventory/errors";
import {
  aggregateWarehouseQuantities,
  classifyStockHealth,
  computeAvailableQuantity,
  computeAvgUnitCostInr,
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
  formatMovementType,
  formatStockHealthLabel,
  formatWarehouseType,
  getMovementDirection,
  hasDamagedStock,
  INVALID_INVENTORY_DISPLAY,
  isLowStock,
  isOutOfStock,
  milliUnitsToNumber,
  paiseToInrNumber,
  qtyToMilliUnits,
  sumInventoryCurrencyInr,
} from "@/lib/inventory/presentation";
import {
  buildInventoryIlikeOrFilter,
  createWarehouseSchema,
  escapeSqlLikePattern,
  INVENTORY_MOVEMENT_TYPES,
  inventoryFilterSchema,
  isValidIsoCalendarDate,
  movementFilterSchema,
  productStockDetailFilterSchema,
  reorderLevelInputSchema,
  setDefaultWarehouseSchema,
  updateWarehouseSchema,
  warehouseFilterSchema,
  warehouseIdSchema,
} from "@/schemas/inventory";

const IDS = {
  wh1: "11111111-1111-4111-8111-111111111111",
  wh2: "22222222-2222-4222-8222-222222222222",
  prod: "33333333-3333-4333-8333-333333333333",
  proj: "44444444-4444-4444-8444-444444444444",
};

describe("Milestone 3.1.2.2 — Inventory Presentation Utilities", () => {
  it("computes exact available quantities and rejects negative inputs", () => {
    expect(computeAvailableQuantity({ onHandQty: 25, reservedQty: 10 })).toEqual({
      availableQty: 15,
      availableMilli: 15_000n,
      hasReservationOverflow: false,
    });

    // Decimal subtraction free of IEEE-754 drift (10.3 - 0.1 === 10.2)
    expect(
      computeAvailableQuantity({ onHandQty: 10.3, reservedQty: 0.1 })
    ).toEqual({
      availableQty: 10.2,
      availableMilli: 10_200n,
      hasReservationOverflow: false,
    });

    // Zero balances
    expect(computeAvailableQuantity({ onHandQty: 0, reservedQty: 0 })).toEqual({
      availableQty: 0,
      availableMilli: 0n,
      hasReservationOverflow: false,
    });

    // Reserved exceeding on-hand clamps cleanly to 0 and flags overflow
    expect(computeAvailableQuantity({ onHandQty: 4, reservedQty: 7 })).toEqual({
      availableQty: 0,
      availableMilli: 0n,
      hasReservationOverflow: true,
    });

    expect(() => qtyToMilliUnits(-0.001)).toThrow(/negative/i);
    expect(() => qtyToMilliUnits(-0.0001)).toThrow(/negative/i);
    expect(() => qtyToMilliUnits("-0.0001")).toThrow(/negative/i);
    expect(() => qtyToMilliUnits(Number.NaN)).toThrow(/finite/i);
    expect(() => qtyToMilliUnits(Number.POSITIVE_INFINITY)).toThrow(/finite/i);

    // Invalid stock inputs in availability & health helpers must never silently become 0
    expect(() =>
      computeAvailableQuantity({ onHandQty: -5, reservedQty: 0 })
    ).toThrow(/negative/i);
    expect(() =>
      computeAvailableQuantity({ onHandQty: 10, reservedQty: -2 })
    ).toThrow(/negative/i);
    expect(() =>
      computeAvailableQuantity({ onHandQty: Number.NaN, reservedQty: 0 })
    ).toThrow(/finite/i);
    expect(() =>
      computeAvailableQuantity({
        onHandQty: 10,
        reservedQty: Number.POSITIVE_INFINITY,
      })
    ).toThrow(/finite/i);
    expect(() => isOutOfStock({ onHandQty: -1, reservedQty: 0 })).toThrow(
      /negative/i
    );
  });

  it("evaluates low-stock boundaries, out-of-stock, and damaged-stock classifications", () => {
    // Low-stock boundary conditions
    expect(
      isLowStock({ onHandQty: 15, reservedQty: 5, reorderLevel: null })
    ).toBe(false);
    expect(
      isLowStock({ onHandQty: 0, reservedQty: 0, reorderLevel: 0 })
    ).toBe(false);
    expect(
      isLowStock({ onHandQty: 15, reservedQty: 5, reorderLevel: 10 })
    ).toBe(true); // available 10 === reorderLevel 10
    expect(
      isLowStock({ onHandQty: 15.001, reservedQty: 5, reorderLevel: 10 })
    ).toBe(false); // available 10.001 > 10
    expect(
      isLowStock({ onHandQty: 12, reservedQty: 5, reorderLevel: 10 })
    ).toBe(true); // available 7 < 10

    // Invalid reorderLevel or stock quantities fail explicitly
    expect(() =>
      isLowStock({ onHandQty: 10, reservedQty: 0, reorderLevel: -1 })
    ).toThrow(/negative/i);
    expect(() =>
      isLowStock({ onHandQty: 10, reservedQty: 0, reorderLevel: Number.NaN })
    ).toThrow(/finite/i);
    expect(() =>
      isLowStock({
        onHandQty: -1,
        reservedQty: 0,
        reorderLevel: null,
      })
    ).toThrow(/negative/i);

    // Out-of-stock & health classification priority
    expect(isOutOfStock({ onHandQty: 5, reservedQty: 5 })).toBe(true);
    expect(isOutOfStock({ onHandQty: 5, reservedQty: 4.999 })).toBe(false);

    expect(
      classifyStockHealth({ onHandQty: 0, reservedQty: 0, reorderLevel: 5 })
    ).toBe("out_of_stock");
    expect(
      classifyStockHealth({ onHandQty: 8, reservedQty: 3, reorderLevel: 5 })
    ).toBe("low_stock");
    expect(
      classifyStockHealth({ onHandQty: 8.1, reservedQty: 3, reorderLevel: 5 })
    ).toBe("in_stock");
    expect(formatStockHealthLabel("low_stock")).toBe("Low Stock");

    // Damaged stock classification
    expect(hasDamagedStock(0)).toBe(false);
    expect(hasDamagedStock(0.5)).toBe(true);
    expect(() => hasDamagedStock(-1)).toThrow(/negative/i);
    expect(() => hasDamagedStock(Number.NaN)).toThrow(/finite/i);
    expect(() => hasDamagedStock(Number.POSITIVE_INFINITY)).toThrow(/finite/i);
  });

  it("aggregates stock quantities across warehouses without floating-point drift", () => {
    const summary = aggregateWarehouseQuantities([
      { onHandQty: 10.1, reservedQty: 0.2, damagedQty: 1, reorderLevel: 10 }, // avail 9.9 -> low
      { onHandQty: 0.2, reservedQty: 0.2, damagedQty: 0, reorderLevel: 2 }, // avail 0 -> out of stock
      { onHandQty: 5.5, reservedQty: 1.1, damagedQty: 0.25, reorderLevel: 3 }, // avail 4.4 -> ok
    ]);

    expect(summary).toEqual({
      totalOnHandQty: 15.8,
      totalReservedQty: 1.5,
      totalAvailableQty: 14.3,
      totalDamagedQty: 1.25,
      warehouseCount: 3,
      lowStockWarehouseCount: 1,
      outOfStockWarehouseCount: 1,
      damagedWarehouseCount: 2,
      reservationOverflowWarehouseCount: 0,
    });

    // Reserved stock is deducted once per warehouse and overflow is flagged cleanly
    const withOverflow = aggregateWarehouseQuantities([
      { onHandQty: 10, reservedQty: 2, damagedQty: 0, reorderLevel: null }, // avail 8
      { onHandQty: 4, reservedQty: 7, damagedQty: 0, reorderLevel: null }, // avail 0, overflow
    ]);
    expect(withOverflow).toEqual({
      totalOnHandQty: 14,
      totalReservedQty: 9,
      totalAvailableQty: 8,
      totalDamagedQty: 0,
      warehouseCount: 2,
      lowStockWarehouseCount: 0,
      outOfStockWarehouseCount: 1,
      damagedWarehouseCount: 0,
      reservationOverflowWarehouseCount: 1,
    });

    // Invalid warehouse row quantities must throw rather than being masked as 0
    expect(() =>
      aggregateWarehouseQuantities([
        { onHandQty: 5, reservedQty: 0, damagedQty: 0 },
        { onHandQty: -2, reservedQty: 0, damagedQty: 0 },
      ])
    ).toThrow(/negative/i);
    expect(() =>
      aggregateWarehouseQuantities([
        { onHandQty: 5, reservedQty: Number.NaN, damagedQty: 0 },
      ])
    ).toThrow(/finite/i);
    expect(() =>
      aggregateWarehouseQuantities([
        { onHandQty: 5, reservedQty: 0, damagedQty: Number.POSITIVE_INFINITY },
      ])
    ).toThrow(/finite/i);
    expect(() =>
      aggregateWarehouseQuantities([
        { onHandQty: 0, reservedQty: 0, damagedQty: 0, reorderLevel: -1 },
      ])
    ).toThrow(/negative/i);
  });

  it("formats INR values, unit costs, quantities, and computes exact half-up WAC with overflow safety", () => {
    expect(sumInventoryCurrencyInr([0.1, 0.2, -0.05])).toBe(0.25);
    expect(formatInventoryCurrency(125000)).toBe("₹1,25,000");
    expect(formatInventoryCurrency(-450.5)).toBe("-₹450.50");
    expect(formatInventoryCurrency(Number.NaN)).toBe(INVALID_INVENTORY_DISPLAY);
    expect(formatInventoryCurrency(Number.POSITIVE_INFINITY)).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(formatInventoryCurrency(Number.NEGATIVE_INFINITY)).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(formatInventoryCurrency(1e16)).toBe(INVALID_INVENTORY_DISPLAY);

    // Safe-integer protections on BigInt -> Number conversions and multi-row sums
    expect(() => milliUnitsToNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(
      /precision range/i
    );
    expect(() => paiseToInrNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(
      /precision range/i
    );
    expect(
      sumInventoryCurrencyInr([
        9_000_000_000_000,
        9_000_000_000_000,
        9_000_000_000_000,
      ])
    ).toBe(27_000_000_000_000);
    expect(() =>
      sumInventoryCurrencyInr(Array.from({ length: 10 }, () => 9_100_000_000_000))
    ).toThrow(/precision range/i);

    // Half-away-from-zero 4-decimal WAC precision
    expect(
      computeAvgUnitCostInr({ usableValueInr: 100, onHandQty: 3 })
    ).toBe(33.3333);
    expect(
      computeAvgUnitCostInr({ usableValueInr: 200, onHandQty: 3 })
    ).toBe(66.6667);
    expect(
      computeAvgUnitCostInr({ usableValueInr: 0, onHandQty: 0 })
    ).toBe(0);
    expect(
      computeAvgUnitCostInr({ usableValueInr: 9_000_000_000_000, onHandQty: 100 })
    ).toBe(90_000_000_000);

    // Negative valuation, zero stock with positive value, and precision overflow must throw
    expect(() =>
      computeAvgUnitCostInr({ usableValueInr: -100, onHandQty: 5 })
    ).toThrow(/negative/i);
    expect(() =>
      computeAvgUnitCostInr({ usableValueInr: -0.01, onHandQty: 0 })
    ).toThrow(/negative/i);
    expect(() =>
      computeAvgUnitCostInr({ usableValueInr: 500, onHandQty: 0 })
    ).toThrow(/zero/i);
    expect(() =>
      computeAvgUnitCostInr({
        usableValueInr: 1_000_000_000_000,
        onHandQty: 0.001,
      })
    ).toThrow(/precision range/i);

    expect(formatInventoryUnitCost(33.3333)).toBe("₹33.3333");
    expect(formatInventoryUnitCost(-33.3333)).toBe("-₹33.3333");
    expect(formatInventoryUnitCost(1250.5)).toBe("₹1,250.50");
    expect(formatInventoryUnitCost(0)).toBe("₹0");
    expect(formatInventoryUnitCost(Number.NaN)).toBe(INVALID_INVENTORY_DISPLAY);
    expect(formatInventoryUnitCost(Number.POSITIVE_INFINITY)).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(formatInventoryUnitCost(1e16)).toBe(INVALID_INVENTORY_DISPLAY);

    expect(formatInventoryQuantity(12.5, "meter")).toBe("12.5 Meter");
    expect(formatInventoryQuantity(20, "panel")).toBe("20 Panel");
    expect(formatInventoryQuantity(-5, "unit")).toBe("-5 Unit");
    expect(formatInventoryQuantity(Number.NaN, "unit")).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(formatInventoryQuantity(Number.NEGATIVE_INFINITY)).toBe(
      INVALID_INVENTORY_DISPLAY
    );
    expect(formatInventoryQuantity(1e10)).toBe(INVALID_INVENTORY_DISPLAY);

    expect(formatWarehouseType("main")).toBe("Main Warehouse");
    expect(formatMovementType("warehouse_transfer_out")).toBe(
      "Warehouse Transfer Out"
    );

    const expectedDirections: Record<
      (typeof INVENTORY_MOVEMENT_TYPES)[number],
      "in" | "out" | "internal"
    > = {
      opening_stock: "in",
      grn_receipt: "in",
      project_return_good: "in",
      project_return_damaged: "in",
      warehouse_transfer_in: "in",
      stock_adjustment_in: "in",
      damage_recovery: "in",
      project_issue: "out",
      supplier_return_usable: "out",
      supplier_return_damaged: "out",
      warehouse_transfer_out: "out",
      stock_adjustment_out: "out",
      damage_writeoff: "out",
      damage_mark: "internal",
    };
    for (const movementType of INVENTORY_MOVEMENT_TYPES) {
      expect(getMovementDirection(movementType)).toBe(
        expectedDirections[movementType]
      );
    }
  });
});

describe("Milestone 3.1.2.2 — Inventory Zod Schemas", () => {
  it("validates warehouse creation, updates, defaults, and rejects invalid PINs or inactive/non-main defaults", () => {
    expect(warehouseIdSchema.safeParse(IDS.wh1).success).toBe(true);
    expect(warehouseIdSchema.safeParse("not-a-uuid").success).toBe(false);

    const validCreate = createWarehouseSchema.safeParse({
      name: "  Pune Main Depot  ",
      code: " pune-01 ",
      warehouseType: "main",
      city: "Pune",
      state: "Maharashtra",
      pinCode: "411001",
      isDefault: true,
      isActive: true,
    });
    expect(validCreate.success).toBe(true);
    if (validCreate.success) {
      expect(validCreate.data.name).toBe("Pune Main Depot");
      expect(validCreate.data.code).toBe("PUNE-01");
    }

    // Default warehouse cannot be inactive
    const inactiveDefault = createWarehouseSchema.safeParse({
      name: "Pune Hub",
      warehouseType: "main",
      isDefault: true,
      isActive: false,
    });
    expect(inactiveDefault.success).toBe(false);

    // Partial/valid warehouse update with defaults & optional omitted fields
    const validUpdate = updateWarehouseSchema.safeParse({
      warehouseId: IDS.wh1,
      name: "  Site Depot North  ",
      code: "",
      city: "Nagpur",
      pinCode: "",
    });
    expect(validUpdate.success).toBe(true);
    if (validUpdate.success) {
      expect(validUpdate.data.name).toBe("Site Depot North");
      expect(validUpdate.data.code).toBeNull();
      expect(validUpdate.data.pinCode).toBeNull();
      expect(validUpdate.data.warehouseType).toBe("site");
      expect(validUpdate.data.isDefault).toBe(false);
      expect(validUpdate.data.isActive).toBe(true);
    }

    // Default warehouse cannot be site or transit
    const siteDefault = updateWarehouseSchema.safeParse({
      warehouseId: IDS.wh1,
      name: "Site Store",
      warehouseType: "site",
      isDefault: true,
      isActive: true,
    });
    expect(siteDefault.success).toBe(false);

    // Invalid Indian PIN (leading 0 or wrong length)
    expect(
      createWarehouseSchema.safeParse({
        name: "Bad Pin Depot",
        pinCode: "011001",
      }).success
    ).toBe(false);

    expect(
      setDefaultWarehouseSchema.safeParse({ warehouseId: IDS.wh2 }).success
    ).toBe(true);
  });

  it("validates inventory filters, movement filters, product detail filters, and reorder levels", () => {
    const invFilter = inventoryFilterSchema.safeParse({
      warehouseId: "all",
      category: "solar_panel",
      health: "low_stock",
      query: "  550W Mono  ",
      page: 2,
      pageSize: 50,
    });
    expect(invFilter.success).toBe(true);
    if (invFilter.success) {
      expect(invFilter.data.warehouseId).toBeNull();
      expect(invFilter.data.query).toBe("550W Mono");
    }

    // Legitimate solar SKUs/models containing '.' and '_' remain searchable
    expect(warehouseFilterSchema.safeParse({ query: "5.5kW" }).success).toBe(
      true
    );
    expect(inventoryFilterSchema.safeParse({ query: "MONO_550" }).success).toBe(
      true
    );
    expect(escapeSqlLikePattern("MONO_550")).toBe("MONO\\_550");
    expect(
      buildInventoryIlikeOrFilter(["sku", "model_number"], "5.5kW")
    ).toBe("sku.ilike.%5.5kW%,model_number.ilike.%5.5kW%");
    expect(
      buildInventoryIlikeOrFilter(["sku", "model_number"], "MONO_550")
    ).toBe("sku.ilike.%MONO\\_550%,model_number.ilike.%MONO\\_550%");

    // Rejects PostgREST wildcard/operator injection characters in search
    expect(
      warehouseFilterSchema.safeParse({ query: "main,warehouse%" }).success
    ).toBe(false);
    expect(
      warehouseFilterSchema.safeParse({ query: "(id.eq.1)" }).success
    ).toBe(false);
    expect(
      warehouseFilterSchema.safeParse({ query: "panel*" }).success
    ).toBe(false);
    expect(() =>
      buildInventoryIlikeOrFilter(["sku"], "main,warehouse%")
    ).toThrow(/cannot include commas/i);

    // Calendar date validation: impossible dates, leap-year dates, and range ordering
    expect(isValidIsoCalendarDate("2024-02-29")).toBe(true);
    expect(isValidIsoCalendarDate("2000-02-29")).toBe(true);
    expect(isValidIsoCalendarDate("2026-02-29")).toBe(false);
    expect(isValidIsoCalendarDate("1900-02-29")).toBe(false);
    expect(isValidIsoCalendarDate("2026-02-31")).toBe(false);
    expect(isValidIsoCalendarDate("2026-13-01")).toBe(false);

    expect(
      movementFilterSchema.safeParse({
        dateFrom: "2024-02-29",
        dateTo: "2024-03-01",
      }).success
    ).toBe(true);
    expect(
      movementFilterSchema.safeParse({
        dateFrom: "2026-02-31",
      }).success
    ).toBe(false);
    expect(
      movementFilterSchema.safeParse({
        dateTo: "2026-13-01",
      }).success
    ).toBe(false);
    expect(
      movementFilterSchema.safeParse({
        warehouseId: IDS.wh1,
        productId: IDS.prod,
        projectId: IDS.proj,
        movementType: "project_issue",
        dateFrom: "2026-12-10",
        dateTo: "2026-12-01",
      }).success
    ).toBe(false);

    expect(
      productStockDetailFilterSchema.safeParse({
        productId: IDS.prod,
        warehouseId: "",
      }).success
    ).toBe(true);

    // Reorder level: allows null, "", 0, "0", max (999_999_999.999), <= 3 decimals
    const reorderOk = reorderLevelInputSchema.safeParse({
      warehouseId: IDS.wh1,
      companyProductId: IDS.prod,
      reorderLevel: "12.375",
    });
    expect(reorderOk.success).toBe(true);
    if (reorderOk.success) {
      expect(reorderOk.data.reorderLevel).toBe(12.375);
    }

    const reorderZeroNum = reorderLevelInputSchema.safeParse({
      warehouseId: IDS.wh1,
      companyProductId: IDS.prod,
      reorderLevel: 0,
    });
    expect(reorderZeroNum.success).toBe(true);
    if (reorderZeroNum.success) {
      expect(reorderZeroNum.data.reorderLevel).toBe(0);
    }

    const reorderZeroStr = reorderLevelInputSchema.safeParse({
      warehouseId: IDS.wh1,
      companyProductId: IDS.prod,
      reorderLevel: "0",
    });
    expect(reorderZeroStr.success).toBe(true);
    if (reorderZeroStr.success) {
      expect(reorderZeroStr.data.reorderLevel).toBe(0);
    }

    const reorderCleared = reorderLevelInputSchema.safeParse({
      warehouseId: IDS.wh1,
      companyProductId: IDS.prod,
      reorderLevel: "   ",
    });
    expect(reorderCleared.success).toBe(true);
    if (reorderCleared.success) {
      expect(reorderCleared.data.reorderLevel).toBeNull();
    }

    expect(
      reorderLevelInputSchema.safeParse({
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod,
        reorderLevel: 999_999_999.999,
      }).success
    ).toBe(true);

    expect(
      reorderLevelInputSchema.safeParse({
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod,
        reorderLevel: 1_000_000_000,
      }).success
    ).toBe(false);
    expect(
      reorderLevelInputSchema.safeParse({
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod,
        reorderLevel: -1,
      }).success
    ).toBe(false);
    expect(
      reorderLevelInputSchema.safeParse({
        warehouseId: IDS.wh1,
        companyProductId: IDS.prod,
        reorderLevel: "1.2345",
      }).success
    ).toBe(false);
  });
});

describe("Milestone 3.1.2.2 — Inventory Error Handling", () => {
  it("distinguishes migration-pending errors from missing warehouses, movements, and ordinary failures", () => {
    expect(
      isInventoryMigrationPendingError(
        'relation "public.inventory_balances" does not exist',
        "42P01"
      )
    ).toBe(true);
    expect(
      isInventoryMigrationPendingError(
        "function public.set_default_warehouse_atomic(uuid, uuid) does not exist",
        "42883"
      )
    ).toBe(true);
    expect(
      isInventoryMigrationPendingError(
        "Could not find the table 'public.warehouses' in the schema cache",
        "PGRST205"
      )
    ).toBe(true);
    expect(
      isInventoryMigrationPendingError(
        "Something about schema cache lookup failed"
      )
    ).toBe(true);
    expect(
      isInventoryMigrationPendingError(
        'function "custom_fn" does not exist'
      )
    ).toBe(true);

    // Business "does not exist in [this] company" must NOT be flagged as migration pending
    expect(
      isInventoryMigrationPendingError(
        "Target warehouse does not exist in this company."
      )
    ).toBe(false);
    expect(
      isInventoryMigrationPendingError(
        "Referenced inventory movement 11111111-1111-4111-8111-111111111111 does not exist in company 22222222-2222-4222-8222-222222222222."
      )
    ).toBe(false);

    const migErr = classifyInventoryDbError(
      'relation "public.warehouses" does not exist',
      "42P01"
    );
    expect(migErr.code).toBe("migration_pending");
    expect(migErr.isMigrationPending).toBe(true);
    expect(migErr.message).toMatch(/Migration 0018/i);

    const permErr = classifyInventoryDbError(
      "Only company owners or admins may change default status or warehouse type.",
      "42501"
    );
    expect(permErr.code).toBe("permission_denied");
    expect(permErr.isMigrationPending).toBe(false);

    const notFoundErr = classifyInventoryDbError(
      "Target warehouse does not exist in this company."
    );
    expect(notFoundErr.code).toBe("not_found");
    expect(notFoundErr.isMigrationPending).toBe(false);

    const missingMovementErr = classifyInventoryDbError(
      "Referenced inventory movement 11111111-1111-4111-8111-111111111111 does not exist in company 22222222-2222-4222-8222-222222222222."
    );
    expect(missingMovementErr.code).toBe("not_found");
    expect(missingMovementErr.isMigrationPending).toBe(false);
    expect(missingMovementErr.message).not.toMatch(/11111111|22222222/);

    const dupCodeErr = classifyInventoryDbError(
      'duplicate key value violates unique constraint "warehouses_company_code_unique_idx"',
      "23505"
    );
    expect(dupCodeErr.code).toBe("conflict");
    expect(dupCodeErr.message).toMatch(/warehouse code/i);

    const defaultValidationErr = classifyInventoryDbError(
      "Default warehouse must be an active main warehouse.",
      "P0001"
    );
    expect(defaultValidationErr.code).toBe("validation_error");

    expect(mapInventoryDbError(undefined)).toMatch(/Please try again/i);
  });
});
