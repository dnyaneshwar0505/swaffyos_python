export type InventoryErrorCode =
  | "migration_pending"
  | "permission_denied"
  | "not_found"
  | "validation_error"
  | "conflict"
  | "unexpected";

export interface ClassifiedInventoryError {
  code: InventoryErrorCode;
  message: string;
  isMigrationPending: boolean;
}

/**
 * Distinguishes missing Migration 0018–0021 inventory tables/functions/schema-cache
 * errors from runtime business validation or unexpected failures.
 */
export function isInventoryMigrationPendingError(
  message: string | undefined,
  code?: string
): boolean {
  if (code === "42P01" || code === "42883" || code === "PGRST205") {
    return true;
  }
  if (!message) {
    return false;
  }

  const normalized = message.toLowerCase();
  if (
    normalized.includes("schema cache") ||
    normalized.includes("does not exist in this company") ||
    normalized.includes("do not exist in this company") ||
    normalized.includes("does not exist in company") ||
    normalized.includes("do not exist in company")
  ) {
    return normalized.includes("schema cache");
  }

  return (
    (normalized.includes("relation") ||
      normalized.includes("table") ||
      normalized.includes("function")) &&
    normalized.includes("does not exist")
  );
}

function classifyOpeningStockValidation(normalized: string): ClassifiedInventoryError {
  if (normalized.includes("inactive warehouse")) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message: "Opening stock cannot be recorded for an inactive warehouse.",
    };
  }
  if (normalized.includes("archived product")) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message: "Opening stock cannot be recorded for an archived product.",
    };
  }
  if (normalized.includes("stock movements already exist")) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "Opening stock cannot be recorded because stock movements already exist for this warehouse product.",
    };
  }
  if (normalized.includes("before non-zero stock exists")) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "Opening stock can only be recorded before a non-zero stock balance exists for this warehouse product.",
    };
  }
  return {
    code: "validation_error",
    isMigrationPending: false,
    message:
      "Opening stock input is invalid or this warehouse product is no longer eligible for opening stock.",
  };
}

export function classifyInventoryDbError(
  message: string | undefined,
  code?: string
): ClassifiedInventoryError {
  if (isInventoryMigrationPendingError(message, code)) {
    return {
      code: "migration_pending",
      isMigrationPending: true,
      message:
        "Inventory database tables or functions are not deployed yet. Apply Migration 0018–0021 first.",
    };
  }

  if (!message) {
    return {
      code: "unexpected",
      isMigrationPending: false,
      message: "Could not complete the inventory request right now. Please try again.",
    };
  }

  const normalized = message.toLowerCase();

  if (
    code === "42501" ||
    normalized.includes("permission denied") ||
    normalized.includes("row-level security") ||
    normalized.includes("only company owners or admins") ||
    normalized.includes("only company owners, admins, or finance") ||
    normalized.includes("only company owners, company admins, or finance") ||
    normalized.includes("only company owners, admins, or operations") ||
    normalized.includes("only company owners, company admins, or operations") ||
    normalized.includes("only authorized inventory operators") ||
    normalized.includes("authentication required")
  ) {
    return {
      code: "permission_denied",
      isMigrationPending: false,
      message:
        "You do not have permission to perform this inventory operation in your active workspace.",
    };
  }

  if (
    code === "PGRST116" ||
    normalized.includes("target warehouse does not exist") ||
    normalized.includes("source or destination warehouse does not exist") ||
    normalized.includes("warehouse was not found") ||
    normalized.includes("warehouse transfer does not exist in this company") ||
    normalized.includes("recovery request does not exist in this company") ||
    (normalized.includes("transfer line ") &&
      normalized.includes("does not belong to this transfer")) ||
    normalized.includes("does not exist in this company") ||
    normalized.includes("do not exist in this company") ||
    normalized.includes("does not exist in company") ||
    normalized.includes("do not exist in company") ||
    normalized.includes("not found in this company")
  ) {
    return {
      code: "not_found",
      isMigrationPending: false,
      message:
        "The requested warehouse, product, transfer, or inventory record was not found in this workspace.",
    };
  }

  // Serial-number missing / wrong-warehouse / incompatible-status errors
  // (checked before broad 23503/23505 handling so serial errors never masquerade as unrelated FKs)
  if (
    normalized.includes("does not exist for this product") ||
    normalized.includes("supplied serial numbers do not exist")
  ) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "One or more supplied serial numbers do not exist for this product in your workspace.",
    };
  }

  if (
    normalized.includes("not located in the selected warehouse") ||
    normalized.includes("not located at source warehouse")
  ) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "One or more supplied serial numbers are not located in the selected warehouse.",
    };
  }

  if (
    normalized.includes("is not available (current status") ||
    normalized.includes("is not available (status:") ||
    normalized.includes("is not in damaged status") ||
    normalized.includes("could not be matched to available warehouse units") ||
    normalized.includes("serial number on transfer line has already been settled") ||
    normalized.includes("must match in-transit serials on this transfer line")
  ) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "One or more supplied serial numbers are not in a compatible status for this operation.",
    };
  }

  if (normalized.includes("must match the serials attached to the recovery request")) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "Recovery details must match the selected pending recovery request (warehouse, product, quantity, and serials).",
    };
  }

  if (
    normalized.includes("serial numbers must match") ||
    normalized.includes("serial-tracked products require") ||
    normalized.includes("serial numbers cannot be supplied") ||
    normalized.includes("serial numbers cannot contain null") ||
    normalized.includes("more than 10,000 serial numbers") ||
    normalized.includes("between 1 and 120 non-whitespace characters")
  ) {
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "Submitted serial numbers do not match the product serial-tracking rules or movement quantity.",
    };
  }

  // Explicit opening-stock eligibility distinction (inactive warehouse vs archived product vs balance vs movement history)
  if (
    normalized.includes("opening stock can only be recorded") ||
    normalized.includes("opening stock cannot be recorded")
  ) {
    return classifyOpeningStockValidation(normalized);
  }

  if (
    normalized.includes("inventory_damage_recovery_req_serials_one_pending_idx") ||
    normalized.includes("already reserved by a pending recovery review request") ||
    normalized.includes("reserved by a pending recovery review request") ||
    normalized.includes("reserved by pending recovery review request(s)") ||
    normalized.includes("conflicts with other pending recovery review request") ||
    normalized.includes("reserved by another pending recovery request")
  ) {
    return {
      code: "conflict",
      isMigrationPending: false,
      message:
        "One or more damaged units or serial numbers are already reserved by a pending recovery review request.",
    };
  }

  if (
    normalized.includes("terminal transfer status") ||
    normalized.includes("invalid transfer transition") ||
    normalized.includes("cannot receive further stock") ||
    normalized.includes("cannot be cancelled") ||
    normalized.includes("recovery request is not pending") ||
    normalized.includes("only pending recovery requests can be cancelled") ||
    normalized.includes("only pending recovery requests can be rejected") ||
    normalized.includes("terminal and immutable") ||
    normalized.includes("released recovery request serial cannot be re-opened") ||
    normalized.includes("cannot change status")
  ) {
    return {
      code: "conflict",
      isMigrationPending: false,
      message:
        "This record has already transitioned to a different status. Refresh and review the latest state.",
    };
  }

  if (
    code === "23505" ||
    normalized.includes("duplicate key") ||
    normalized.includes("already exists") ||
    normalized.includes("duplicate serial number") ||
    normalized.includes("warehouses_company_name_unique_idx") ||
    normalized.includes("warehouses_company_code_unique_idx") ||
    normalized.includes("warehouses_company_single_default_idx") ||
    normalized.includes("must maintain exactly one active main default warehouse")
  ) {
    if (normalized.includes("warehouses_company_code_unique_idx")) {
      return {
        code: "conflict",
        isMigrationPending: false,
        message: "Another warehouse in this company already uses that warehouse code.",
      };
    }
    if (normalized.includes("warehouses_company_name_unique_idx")) {
      return {
        code: "conflict",
        isMigrationPending: false,
        message: "A warehouse with this name already exists in your company.",
      };
    }
    if (
      normalized.includes("warehouses_company_single_default_idx") ||
      normalized.includes("exactly one active main default warehouse")
    ) {
      return {
        code: "conflict",
        isMigrationPending: false,
        message: "Each company must keep exactly one active main default warehouse.",
      };
    }
    if (
      normalized.includes("inventory_serial_numbers_company_product_serial_unique") ||
      normalized.includes("duplicate serial number")
    ) {
      return {
        code: "conflict",
        isMigrationPending: false,
        message: "Duplicate serial number detected for this product in your company.",
      };
    }
    if (normalized.includes("submission token")) {
      return {
        code: "conflict",
        isMigrationPending: false,
        message:
          "This submission token was already used for a different inventory action or parameters.",
      };
    }
    return {
      code: "conflict",
      isMigrationPending: false,
      message:
        "A conflicting inventory or warehouse record already exists. Please refresh and retry.",
    };
  }

  if (
    code === "22003" ||
    code === "22023" ||
    code === "23514" ||
    code === "23503" ||
    code === "P0001" ||
    normalized.includes("numeric field overflow") ||
    normalized.includes("exceeds maximum supported inr limit") ||
    normalized.includes("exceeds maximum supported limit") ||
    normalized.includes("exceeds supported inr limit") ||
    normalized.includes("exceeds supported limit") ||
    normalized.includes("inactive warehouse") ||
    normalized.includes("destination warehouse is inactive") ||
    normalized.includes("both source and destination warehouses to be active") ||
    normalized.includes("archived product") ||
    normalized.includes("reorder level") ||
    normalized.includes("exceeds available unreserved stock") ||
    normalized.includes("exceeds unreserved damaged stock") ||
    normalized.includes("exceeds available damaged stock") ||
    normalized.includes("exceeds damaged stock") ||
    normalized.includes("exceeds remaining unsettled quantity") ||
    normalized.includes("no damaged stock exists") ||
    normalized.includes("inventory valuation record is missing") ||
    normalized.includes("source valuation record is missing") ||
    normalized.includes("cannot exceed damaged carrying cost basis") ||
    normalized.includes("source and destination warehouses must be different") ||
    normalized.includes("between 1 and 100 transfer line items") ||
    (normalized.includes("duplicate product") && normalized.includes("transfer lines")) ||
    normalized.includes("between 1 and 100 line receipts") ||
    normalized.includes("duplicate transferlineid") ||
    normalized.includes("source balance is missing") ||
    normalized.includes("source reserved balance is insufficient") ||
    normalized.includes("each transfer line requires a positive quantity") ||
    normalized.includes("each receipt line requires non-negative quantities") ||
    normalized.includes("quarantine quantity must be positive") ||
    normalized.includes("requested recovery quantity must be positive") ||
    normalized.includes("recovery quantity must be positive") ||
    normalized.includes("write-off quantity must be positive") ||
    normalized.includes("explicit non-negative recovered inr value") ||
    normalized.includes("recovery request does not match warehouse or product") ||
    normalized.includes("must match requested quantity") ||
    normalized.includes("reference type is required when reference id is provided") ||
    normalized.includes("reference type must be between") ||
    normalized.includes("reason is required (3 to 300 characters)") ||
    normalized.includes("notes are required (5 to 2000 characters)") ||
    normalized.includes("review notes are required") ||
    normalized.includes("notes must be 2000 characters or fewer") ||
    normalized.includes("default warehouse must be an active main warehouse") ||
    normalized.includes("warehouses_default_must_be_active_chk") ||
    normalized.includes("warehouses_pin_code_chk") ||
    normalized.includes("warehouses_code_chk") ||
    normalized.includes("warehouses_name_length_chk") ||
    normalized.includes("cannot be modified") ||
    normalized.includes("cannot be changed after stock balances") ||
    normalized.includes("foreign key")
  ) {
    if (normalized.includes("quantity must be greater than zero and within supported limits")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Quantity must be greater than zero and within supported limits.",
      };
    }
    if (
      normalized.includes("stock quantity exceeds") ||
      normalized.includes("damaged quantity exceeds")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Resulting stock quantity exceeds the supported maximum limit.",
      };
    }
    if (
      code === "22003" ||
      normalized.includes("numeric field overflow") ||
      normalized.includes("exceeds maximum supported inr limit") ||
      normalized.includes("exceeds supported inr limit") ||
      normalized.includes("exceeds maximum supported limit") ||
      normalized.includes("exceeds supported limit")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Quantity, unit cost, or resulting stock valuation exceeds the supported numeric limit.",
      };
    }
    if (normalized.includes("destination warehouse is inactive")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Transfer stock cannot be received because the destination warehouse is inactive.",
      };
    }
    if (normalized.includes("both source and destination warehouses to be active")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Warehouse transfers require both source and destination warehouses to be active.",
      };
    }
    if (normalized.includes("inactive warehouse")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "This inventory operation cannot be performed on an inactive warehouse.",
      };
    }
    if (normalized.includes("archived product")) {
      if (normalized.includes("reorder level")) {
        return {
          code: "validation_error",
          isMigrationPending: false,
          message:
            "Cannot set a reorder threshold for an archived product. Clear the threshold instead.",
        };
      }
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Archived products cannot be used for this inventory operation.",
      };
    }
    if (normalized.includes("reorder level")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Reorder level must be empty (cleared) or a non-negative number with up to 3 decimal places.",
      };
    }
    if (normalized.includes("exceeds available unreserved stock")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Requested quantity exceeds available unreserved stock at this warehouse.",
      };
    }
    if (normalized.includes("exceeds available damaged stock")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Recovery quantity exceeds available damaged stock at this warehouse.",
      };
    }
    if (
      normalized.includes("exceeds unreserved damaged stock") ||
      normalized.includes("exceeds damaged stock") ||
      normalized.includes("no damaged stock exists")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Requested quantity exceeds available unreserved damaged stock at this warehouse.",
      };
    }
    if (
      normalized.includes("inventory valuation record is missing") ||
      normalized.includes("source valuation record is missing")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Inventory valuation record is missing for this balance. Contact Finance or an administrator.",
      };
    }
    if (normalized.includes("cannot exceed damaged carrying cost basis")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Recovered value cannot exceed the damaged stock cost basis.",
      };
    }
    if (normalized.includes("exceeds remaining unsettled quantity")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Receipt quantity exceeds the remaining unsettled quantity on this transfer line.",
      };
    }
    if (normalized.includes("source and destination warehouses must be different")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Source and destination warehouses must be different.",
      };
    }
    if (normalized.includes("between 1 and 100 transfer line items")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Between 1 and 100 transfer line items are required.",
      };
    }
    if (normalized.includes("duplicate product") && normalized.includes("transfer lines")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Each product can only appear once per transfer.",
      };
    }
    if (normalized.includes("between 1 and 100 line receipts")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Between 1 and 100 line receipts are required.",
      };
    }
    if (normalized.includes("duplicate transferlineid")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Each transfer line can only appear once per receipt.",
      };
    }
    if (
      normalized.includes("source balance is missing") ||
      normalized.includes("source reserved balance is insufficient")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Source warehouse reserved stock balance is insufficient or missing for this transfer.",
      };
    }
    if (
      normalized.includes("each transfer line requires a positive quantity") ||
      normalized.includes("each receipt line requires non-negative quantities") ||
      normalized.includes("quarantine quantity must be positive") ||
      normalized.includes("requested recovery quantity must be positive") ||
      normalized.includes("recovery quantity must be positive") ||
      normalized.includes("write-off quantity must be positive")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Quantity must be valid and within supported limits (up to 3 decimal places).",
      };
    }
    if (normalized.includes("explicit non-negative recovered inr value")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Recovered value (INR) must be zero or greater with up to 2 decimal places.",
      };
    }
    if (
      normalized.includes("recovery request does not match warehouse or product") ||
      normalized.includes("must match requested quantity") ||
      normalized.includes("must match the serials attached to the recovery request")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Recovery details must match the selected pending recovery request (warehouse, product, quantity, and serials).",
      };
    }
    if (
      normalized.includes("reference type is required when reference id is provided") ||
      normalized.includes("reference type must be between")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Reference type is required when linking a reference ID and must be 2–64 characters.",
      };
    }
    if (
      normalized.includes("reason is required (3 to 300 characters)") ||
      normalized.includes("notes are required (5 to 2000 characters)") ||
      normalized.includes("review notes are required") ||
      normalized.includes("notes must be 2000 characters or fewer")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Please provide valid reason and notes within the required character limits.",
      };
    }
    if (
      normalized.includes("warehouses_default_must_be_active_chk") ||
      normalized.includes("default warehouse must be an active main")
    ) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "Only an active main warehouse can be marked as the default warehouse.",
      };
    }
    if (normalized.includes("warehouses_pin_code_chk")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message: "PIN code must be a valid 6-digit Indian PIN.",
      };
    }
    if (normalized.includes("warehouses_code_chk")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Warehouse code must be 2–24 alphanumeric characters, hyphens, or underscores.",
      };
    }
    if (code === "23503" || normalized.includes("foreign key")) {
      return {
        code: "validation_error",
        isMigrationPending: false,
        message:
          "Referenced warehouse, product, or inventory record is missing or cannot be linked in this workspace.",
      };
    }
    return {
      code: "validation_error",
      isMigrationPending: false,
      message:
        "Inventory input failed database validation. Please review your values and try again.",
    };
  }

  return {
    code: "unexpected",
    isMigrationPending: false,
    message: "Could not complete the inventory request right now. Please try again.",
  };
}

export function mapInventoryDbError(
  message: string | undefined,
  code?: string
): string {
  return classifyInventoryDbError(message, code).message;
}
