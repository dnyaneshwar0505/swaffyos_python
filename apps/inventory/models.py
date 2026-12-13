"""Warehouses, Stock Balances, Ledger Movements, Valuations, Serials, Transfers & Damage models."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.catalog.models import CompanyProduct
from apps.core.models import Company

WAREHOUSE_TYPES = (
    ("main", "Main Warehouse"),
    ("site", "Site Store"),
    ("transit", "Transit"),
)

INVENTORY_MOVEMENT_TYPES = (
    ("opening_stock", "Opening Stock"),
    ("grn_receipt", "GRN Receipt"),
    ("project_issue", "Project Issue"),
    ("project_return_good", "Project Return (Good)"),
    ("project_return_damaged", "Project Return (Damaged)"),
    ("supplier_return_usable", "Supplier Return (Usable)"),
    ("supplier_return_damaged", "Supplier Return (Damaged)"),
    ("warehouse_transfer_out", "Warehouse Transfer Out"),
    ("warehouse_transfer_in", "Warehouse Transfer In"),
    ("stock_adjustment_in", "Stock Adjustment In"),
    ("stock_adjustment_out", "Stock Adjustment Out"),
    ("damage_mark", "Mark Damaged"),
    ("damage_recovery", "Damage Recovery"),
    ("damage_writeoff", "Damage Write-Off"),
)

SERIAL_STATUSES = (
    ("available", "Available"),
    ("reserved", "Reserved"),
    ("damaged", "Damaged"),
    ("issued", "Issued"),
    ("supplier_returned", "Supplier Returned"),
    ("written_off", "Written Off"),
    ("adjusted_out", "Adjusted Out"),
)

TRANSFER_MODES = (
    ("two_step", "Two-Step Dispatch & Receive"),
    ("direct", "Direct Transfer"),
)

TRANSFER_STATUSES = (
    ("dispatched", "Dispatched"),
    ("partially_received", "Partially Received"),
    ("received", "Received"),
    ("closed_short", "Closed Short"),
    ("cancelled", "Cancelled"),
)

TRANSFER_SERIAL_DISPOSITIONS = (
    ("in_transit", "In Transit"),
    ("received_good", "Received Good"),
    ("damaged_in_transit", "Damaged In Transit"),
    ("cancelled_returned", "Cancelled / Returned"),
)

DAMAGE_RECOVERY_STATUSES = (
    ("pending", "Pending Review"),
    ("approved", "Approved"),
    ("rejected", "Rejected"),
    ("cancelled", "Cancelled"),
)


class Warehouse(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="warehouses")
    code = models.CharField(max_length=24)
    name = models.CharField(max_length=120)
    warehouse_type = models.CharField(max_length=16, choices=WAREHOUSE_TYPES, default="main")
    city = models.CharField(max_length=80, blank=True, default="")
    state = models.CharField(max_length=80, blank=True, default="")
    pin_code = models.CharField(max_length=6, blank=True, default="")
    address = models.CharField(max_length=300, blank=True, default="")
    is_default = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "warehouses"
        ordering = ["-is_default", "name"]
        constraints = [
            models.UniqueConstraint(fields=["company", "code"], name="uq_warehouse_company_code"),
            models.UniqueConstraint(
                fields=["company"],
                condition=models.Q(is_default=True),
                name="uq_warehouse_single_default",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.code} — {self.name}"


class InventoryBalance(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="inventory_balances")
    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE, related_name="balances")
    company_product = models.ForeignKey(
        CompanyProduct, on_delete=models.CASCADE, related_name="inventory_balances"
    )
    on_hand_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    reserved_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    damaged_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    in_transit_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    reorder_level = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "inventory_balances"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "warehouse", "company_product"],
                name="uq_inv_balance_wh_prod",
            )
        ]

    @property
    def available_qty(self):
        return self.on_hand_qty - self.reserved_qty


class InventoryValuation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE)
    company_product = models.ForeignKey(CompanyProduct, on_delete=models.CASCADE)
    weighted_avg_unit_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    total_stock_value_inr = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "inventory_valuations"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "warehouse", "company_product"],
                name="uq_inv_val_wh_prod",
            )
        ]


class InventoryMovement(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="inventory_movements")
    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE)
    company_product = models.ForeignKey(CompanyProduct, on_delete=models.CASCADE)
    movement_type = models.CharField(max_length=32, choices=INVENTORY_MOVEMENT_TYPES)
    qty_delta = models.DecimalField(max_digits=14, decimal_places=3)
    damaged_qty_delta = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    reference_type = models.CharField(max_length=40, blank=True, default="")
    reference_id = models.UUIDField(null=True, blank=True)
    reason = models.CharField(max_length=500, blank=True, default="")
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "inventory_movements"
        ordering = ["-created_at"]


class InventoryMovementCost(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    movement = models.OneToOneField(
        InventoryMovement, on_delete=models.CASCADE, related_name="cost_record"
    )
    unit_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    total_cost_inr = models.DecimalField(max_digits=16, decimal_places=2, default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "inventory_movement_costs"


class InventorySerialNumber(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    company_product = models.ForeignKey(CompanyProduct, on_delete=models.CASCADE)
    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE)
    serial_number = models.CharField(max_length=120)
    status = models.CharField(max_length=24, choices=SERIAL_STATUSES, default="available")
    unit_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    notes = models.CharField(max_length=300, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "inventory_serial_numbers"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "company_product", "serial_number"],
                name="uq_inv_serial_company_prod_sn",
            )
        ]

    def __str__(self) -> str:
        return f"{self.serial_number} [{self.status}]"


class InventoryMovementSerial(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    movement = models.ForeignKey(InventoryMovement, on_delete=models.CASCADE, related_name="serial_links")
    serial = models.ForeignKey(InventorySerialNumber, on_delete=models.CASCADE)

    class Meta:
        db_table = "inventory_movement_serials"


class InventoryActionIdempotency(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    action_name = models.CharField(max_length=64)
    submission_token = models.UUIDField()
    request_fingerprint = models.CharField(max_length=64, blank=True, default="")
    resource_id = models.UUIDField(null=True, blank=True)
    response_message = models.CharField(max_length=300, blank=True, default="")
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "inventory_action_idempotency"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "submission_token"],
                name="uq_inv_idemp_company_token",
            )
        ]


class InventoryReorderAuditLog(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    balance = models.ForeignKey(InventoryBalance, on_delete=models.CASCADE)
    previous_level = models.DecimalField(max_digits=14, decimal_places=3)
    new_level = models.DecimalField(max_digits=14, decimal_places=3)
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "inventory_reorder_audit_logs"


class CompanyTransferCounter(models.Model):
    company = models.OneToOneField(
        Company, on_delete=models.CASCADE, primary_key=True, related_name="transfer_counter"
    )
    last_number = models.PositiveIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_transfer_counters"


class InventoryTransfer(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="inventory_transfers")
    transfer_number = models.CharField(max_length=40)
    from_warehouse = models.ForeignKey(
        Warehouse, on_delete=models.PROTECT, related_name="outgoing_transfers"
    )
    to_warehouse = models.ForeignKey(
        Warehouse, on_delete=models.PROTECT, related_name="incoming_transfers"
    )
    mode = models.CharField(max_length=16, choices=TRANSFER_MODES, default="two_step")
    status = models.CharField(max_length=24, choices=TRANSFER_STATUSES, default="dispatched")
    notes = models.CharField(max_length=500, blank=True, default="")
    dispatched_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="dispatched_transfers",
    )
    dispatched_at = models.DateTimeField(auto_now_add=True)
    received_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="received_transfers",
    )
    received_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "inventory_transfers"
        ordering = ["-dispatched_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "transfer_number"], name="uq_inv_transfer_company_number"
            )
        ]


class InventoryTransferLine(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    transfer = models.ForeignKey(InventoryTransfer, on_delete=models.CASCADE, related_name="lines")
    company_product = models.ForeignKey(CompanyProduct, on_delete=models.PROTECT)
    dispatched_qty = models.DecimalField(max_digits=14, decimal_places=3)
    received_good_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)
    damaged_in_transit_qty = models.DecimalField(max_digits=14, decimal_places=3, default=0)

    class Meta:
        db_table = "inventory_transfer_lines"


class InventoryTransferSerial(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    transfer_line = models.ForeignKey(
        InventoryTransferLine, on_delete=models.CASCADE, related_name="serials"
    )
    serial = models.ForeignKey(InventorySerialNumber, on_delete=models.CASCADE)
    disposition = models.CharField(
        max_length=24, choices=TRANSFER_SERIAL_DISPOSITIONS, default="in_transit"
    )

    class Meta:
        db_table = "inventory_transfer_serials"


class InventoryDamageRecoveryRequest(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="damage_requests")
    warehouse = models.ForeignKey(Warehouse, on_delete=models.PROTECT)
    company_product = models.ForeignKey(CompanyProduct, on_delete=models.PROTECT)
    qty = models.DecimalField(max_digits=14, decimal_places=3)
    status = models.CharField(max_length=24, choices=DAMAGE_RECOVERY_STATUSES, default="pending")
    reason = models.CharField(max_length=500)
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="damage_recovery_requests",
    )
    reviewed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="reviewed_damage_recovery_requests",
    )
    review_notes = models.CharField(max_length=500, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "inventory_damage_recovery_requests"
        ordering = ["-created_at"]


class InventoryDamageRecoveryRequestSerial(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    recovery_request = models.ForeignKey(
        InventoryDamageRecoveryRequest, on_delete=models.CASCADE, related_name="serials"
    )
    serial = models.ForeignKey(InventorySerialNumber, on_delete=models.CASCADE)

    class Meta:
        db_table = "inventory_damage_recovery_request_serials"
