import type {
  PostgrestFilterBuilder,
  PostgrestQueryBuilder,
} from "@supabase/postgrest-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AllInventoryActionName,
  DamageRecoveryRequestStatus,
  InventoryTransferMode,
  InventoryTransferSerialDisposition,
  InventoryTransferStatus,
  TransferAndDamageActionName,
} from "@/schemas/inventory";
import type { Database, Json } from "@/types/database";

export type {
  AllInventoryActionName,
  DamageRecoveryRequestStatus,
  InventoryTransferMode,
  InventoryTransferSerialDisposition,
  InventoryTransferStatus,
  TransferAndDamageActionName,
};

export type InventoryTransfersRow = {
  id: string;
  company_id: string;
  transfer_number: string;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  transfer_mode: InventoryTransferMode;
  status: InventoryTransferStatus;
  reason: string;
  notes: string | null;
  dispatched_by: string;
  dispatched_at: string;
  last_received_by: string | null;
  last_received_at: string | null;
  completed_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
};

export type InventoryTransferLinesRow = {
  id: string;
  company_id: string;
  transfer_id: string;
  company_product_id: string;
  dispatched_qty: number;
  received_good_qty: number;
  damaged_in_transit_qty: number;
  cancelled_remaining_qty: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

export type InventoryTransferSerialsRow = {
  id: string;
  company_id: string;
  transfer_line_id: string;
  company_product_id: string;
  serial_id: string;
  disposition: InventoryTransferSerialDisposition;
  movement_out_id: string | null;
  movement_in_id: string | null;
  damage_movement_id: string | null;
  settled_by: string | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
};

export type InventoryDamageRecoveryRequestsRow = {
  id: string;
  company_id: string;
  warehouse_id: string;
  company_product_id: string;
  requested_qty: number;
  status: DamageRecoveryRequestStatus;
  request_reason: string;
  request_notes: string;
  requested_by: string;
  requested_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  recovery_movement_id: string | null;
  created_at: string;
  updated_at: string;
};

export type InventoryDamageRecoveryRequestSerialsRow = {
  id: string;
  company_id: string;
  request_id: string;
  company_product_id: string;
  serial_id: string;
  is_pending: boolean;
  created_at: string;
};

export type Migration0021Tables = {
  inventory_transfers: {
    Row: InventoryTransfersRow;
    Insert: never;
    Update: never;
    Relationships: [
      {
        foreignKeyName: "inventory_transfers_src_warehouse_fk";
        columns: ["company_id", "source_warehouse_id"];
        isOneToOne: false;
        referencedRelation: "warehouses";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_transfers_dst_warehouse_fk";
        columns: ["company_id", "destination_warehouse_id"];
        isOneToOne: false;
        referencedRelation: "warehouses";
        referencedColumns: ["company_id", "id"];
      },
    ];
  };
  inventory_transfer_lines: {
    Row: InventoryTransferLinesRow;
    Insert: never;
    Update: never;
    Relationships: [
      {
        foreignKeyName: "inventory_transfer_lines_transfer_fk";
        columns: ["company_id", "transfer_id"];
        isOneToOne: false;
        referencedRelation: "inventory_transfers";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_transfer_lines_product_fk";
        columns: ["company_id", "company_product_id"];
        isOneToOne: false;
        referencedRelation: "company_products";
        referencedColumns: ["company_id", "id"];
      },
    ];
  };
  inventory_transfer_serials: {
    Row: InventoryTransferSerialsRow;
    Insert: never;
    Update: never;
    Relationships: [
      {
        foreignKeyName: "inventory_transfer_serials_line_fk";
        columns: ["company_id", "transfer_line_id", "company_product_id"];
        isOneToOne: false;
        referencedRelation: "inventory_transfer_lines";
        referencedColumns: ["company_id", "id", "company_product_id"];
      },
      {
        foreignKeyName: "inventory_transfer_serials_serial_fk";
        columns: ["company_id", "company_product_id", "serial_id"];
        isOneToOne: false;
        referencedRelation: "inventory_serial_numbers";
        referencedColumns: ["company_id", "company_product_id", "id"];
      },
      {
        foreignKeyName: "inventory_transfer_serials_mov_out_fk";
        columns: ["company_id", "movement_out_id"];
        isOneToOne: false;
        referencedRelation: "inventory_movements";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_transfer_serials_mov_in_fk";
        columns: ["company_id", "movement_in_id"];
        isOneToOne: false;
        referencedRelation: "inventory_movements";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_transfer_serials_mov_dmg_fk";
        columns: ["company_id", "damage_movement_id"];
        isOneToOne: false;
        referencedRelation: "inventory_movements";
        referencedColumns: ["company_id", "id"];
      },
    ];
  };
  inventory_damage_recovery_requests: {
    Row: InventoryDamageRecoveryRequestsRow;
    Insert: never;
    Update: never;
    Relationships: [
      {
        foreignKeyName: "inventory_damage_recovery_requests_wh_fk";
        columns: ["company_id", "warehouse_id"];
        isOneToOne: false;
        referencedRelation: "warehouses";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_damage_recovery_requests_prod_fk";
        columns: ["company_id", "company_product_id"];
        isOneToOne: false;
        referencedRelation: "company_products";
        referencedColumns: ["company_id", "id"];
      },
      {
        foreignKeyName: "inventory_damage_recovery_requests_mov_fk";
        columns: ["company_id", "recovery_movement_id"];
        isOneToOne: false;
        referencedRelation: "inventory_movements";
        referencedColumns: ["company_id", "id"];
      },
    ];
  };
  inventory_damage_recovery_request_serials: {
    Row: InventoryDamageRecoveryRequestSerialsRow;
    Insert: never;
    Update: never;
    Relationships: [
      {
        foreignKeyName: "inventory_damage_recovery_req_serials_req_fk";
        columns: ["company_id", "request_id", "company_product_id"];
        isOneToOne: false;
        referencedRelation: "inventory_damage_recovery_requests";
        referencedColumns: ["company_id", "id", "company_product_id"];
      },
      {
        foreignKeyName: "inventory_damage_recovery_req_serials_serial_fk";
        columns: ["company_id", "company_product_id", "serial_id"];
        isOneToOne: false;
        referencedRelation: "inventory_serial_numbers";
        referencedColumns: ["company_id", "company_product_id", "id"];
      },
    ];
  };
};

export type ExactNumericInrValue = number | string;

export interface DispatchWarehouseTransferRpcResponse {
  transferId: string;
  transferNumber: string;
  status: "dispatched";
  transferMode: "two_step";
  lineCount: number;
  totalDispatchedQty: number;
  alreadyApplied: boolean;
}

export interface DirectTransferSettledLineRpcItem {
  transferLineId: string;
  companyProductId: string;
  quantity: number;
  movementOutId: string;
  movementInId: string;
}

export interface DirectWarehouseTransferRpcResponse {
  transferId: string;
  transferNumber: string;
  status: "received";
  transferMode: "direct";
  settledLines: DirectTransferSettledLineRpcItem[];
  alreadyApplied: boolean;
}

export interface ReceiveTransferSettledLineRpcItem {
  transferLineId: string;
  receivedGoodQty: number;
  damagedInTransitQty: number;
  movementOutId: string;
  movementInId: string;
  damageMovementId: string | null;
}

export interface ReceiveWarehouseTransferRpcResponse {
  transferId: string;
  transferNumber: string;
  status: "partially_received" | "received";
  settledLines: ReceiveTransferSettledLineRpcItem[];
  remainingTotalQty: number;
  alreadyApplied: boolean;
}

export interface CancelWarehouseTransferRpcResponse {
  transferId: string;
  transferNumber: string;
  status: "cancelled" | "closed_short";
  releasedQty: number;
  alreadyApplied: boolean;
}

export interface MarkInventoryDamagedRpcResponse {
  balanceId: string;
  movementId: string;
  movementType: "damage_mark";
  quantity: number;
  onHandQtyAfter: number;
  damagedQtyAfter: number;
  alreadyApplied: boolean;
}

export interface RequestDamageRecoveryReviewRpcResponse {
  requestId: string;
  status: "pending";
  requestedQty: number;
  alreadyApplied: boolean;
}

export interface CancelDamageRecoveryRequestRpcResponse {
  requestId: string;
  status: "cancelled";
  releasedQty: number;
  alreadyApplied: boolean;
}

export interface RejectDamageRecoveryRequestRpcResponse {
  requestId: string;
  status: "rejected";
  releasedQty: number;
  alreadyApplied: boolean;
}

export interface RecoverDamagedInventoryRpcResponse {
  balanceId: string;
  movementId: string;
  movementType: "damage_recovery";
  quantity: number;
  recoveredValueInr: ExactNumericInrValue;
  impairmentLossInr: ExactNumericInrValue;
  damagedBasisRemovedInr: ExactNumericInrValue;
  onHandQtyAfter: number;
  damagedQtyAfter: number;
  usableValueAfterInr: ExactNumericInrValue;
  avgUnitCostAfterInr: ExactNumericInrValue;
  recoveryRequestId: string | null;
  alreadyApplied: boolean;
}

export interface WriteOffDamagedInventoryRpcResponse {
  balanceId: string;
  movementId: string;
  movementType: "damage_writeoff";
  quantity: number;
  writeoffExpenseInr: ExactNumericInrValue;
  damagedQtyAfter: number;
  damagedBasisAfterInr: ExactNumericInrValue;
  cumulativeWriteoffAfterInr: ExactNumericInrValue;
  alreadyApplied: boolean;
}

export type Migration0021Functions = {
  dispatch_warehouse_transfer_atomic: {
    Args: {
      p_company_id: string;
      p_source_warehouse_id: string;
      p_destination_warehouse_id: string;
      p_lines: Json;
      p_reason: string;
      p_notes?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  transfer_inventory_direct_atomic: {
    Args: {
      p_company_id: string;
      p_source_warehouse_id: string;
      p_destination_warehouse_id: string;
      p_lines: Json;
      p_reason: string;
      p_notes?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  receive_warehouse_transfer_atomic: {
    Args: {
      p_company_id: string;
      p_transfer_id: string;
      p_line_receipts: Json;
      p_notes?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  cancel_warehouse_transfer_atomic: {
    Args: {
      p_company_id: string;
      p_transfer_id: string;
      p_reason: string;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  mark_inventory_damaged_atomic: {
    Args: {
      p_company_id: string;
      p_warehouse_id: string;
      p_company_product_id: string;
      p_quantity: number;
      p_reason: string;
      p_notes: string;
      p_serial_numbers?: string[] | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  request_damage_recovery_review_atomic: {
    Args: {
      p_company_id: string;
      p_warehouse_id: string;
      p_company_product_id: string;
      p_quantity: number;
      p_reason: string;
      p_notes: string;
      p_serial_numbers?: string[] | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  cancel_damage_recovery_request_atomic: {
    Args: {
      p_company_id: string;
      p_request_id: string;
      p_notes?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  reject_damage_recovery_request_atomic: {
    Args: {
      p_company_id: string;
      p_request_id: string;
      p_review_notes: string;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  recover_damaged_inventory_atomic: {
    Args: {
      p_company_id: string;
      p_warehouse_id: string;
      p_company_product_id: string;
      p_quantity: number;
      p_recovered_value_inr: ExactNumericInrValue;
      p_reason: string;
      p_notes: string;
      p_serial_numbers?: string[] | null;
      p_recovery_request_id?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
  write_off_damaged_inventory_atomic: {
    Args: {
      p_company_id: string;
      p_warehouse_id: string;
      p_company_product_id: string;
      p_quantity: number;
      p_reason: string;
      p_notes: string;
      p_serial_numbers?: string[] | null;
      p_reference_type?: string | null;
      p_reference_id?: string | null;
      p_submission_token?: string | null;
    };
    Returns: Json;
  };
};

export type Migration0021TableName = keyof Migration0021Tables;
export type Migration0021TableRow<TName extends Migration0021TableName> =
  Migration0021Tables[TName]["Row"];

export type Migration0021RpcName = keyof Migration0021Functions;
export type Migration0021RpcArgs<FnName extends Migration0021RpcName> =
  Migration0021Functions[FnName]["Args"];

type Migration0021PublicSchema = {
  Tables: Migration0021Tables;
  Views: Record<string, never>;
  Functions: Migration0021Functions;
  Enums: Record<string, never>;
  CompositeTypes: Record<string, never>;
};

export type InventoryStage2HDatabase = {
  public: Migration0021PublicSchema;
};

type DefaultMigration0021ClientOptions = {
  PostgrestVersion: string;
};

type Migration0021QueryBuilder<TName extends Migration0021TableName> =
  PostgrestQueryBuilder<
    DefaultMigration0021ClientOptions,
    Migration0021PublicSchema,
    Migration0021Tables[TName],
    TName
  >;

type Migration0021RpcFilterBuilder<FnName extends Migration0021RpcName> =
  PostgrestFilterBuilder<
    DefaultMigration0021ClientOptions,
    Migration0021PublicSchema,
    Record<string, never>,
    Migration0021Functions[FnName]["Returns"],
    FnName,
    never,
    "RPC"
  >;

/**
 * Narrow typed query adapter for the 5 Migration 0021 tables (`SELECT` only per
 * RLS policies) without modifying frozen `src/types/database.ts` and without
 * casting the full `SupabaseClient<Database>` to `any` or `unknown`.
 */
export function fromMigration0021Table<TName extends Migration0021TableName>(
  client: Pick<SupabaseClient<Database>, "from">,
  table: TName
): Migration0021QueryBuilder<TName> {
  // Single documented method-level bridge because frozen Database['public']['Tables']
  // predates Migration 0021; `client` retains original RLS & session context.
  const narrowFrom = client.from as unknown as (
    relation: TName
  ) => Migration0021QueryBuilder<TName>;
  return narrowFrom.call(client, table);
}

/**
 * Narrow typed RPC bridge for the 10 Migration 0021 atomic RPCs without
 * modifying frozen `src/types/database.ts` and without broad client casts.
 */
export function callMigration0021Rpc<FnName extends Migration0021RpcName>(
  client: Pick<SupabaseClient<Database>, "rpc">,
  fn: FnName,
  args: Migration0021RpcArgs<FnName>
): Migration0021RpcFilterBuilder<FnName> {
  // Single documented method-level bridge because frozen Database['public']['Functions']
  // predates Migration 0021; preserves caller's cookie-bound SSR session & RLS.
  const narrowRpc = client.rpc as unknown as (
    fnName: FnName,
    fnArgs: Migration0021RpcArgs<FnName>
  ) => Migration0021RpcFilterBuilder<FnName>;
  return narrowRpc.call(client, fn, args);
}
