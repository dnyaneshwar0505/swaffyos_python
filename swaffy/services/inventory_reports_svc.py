"""Inventory Alerts, Reorder Intelligence & 14-Report Analytics Engine."""
from __future__ import annotations

import csv
import io
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import func

from ..constants import MOVEMENT_TYPE_LABELS
from ..extensions import db
from ..models import (
    CompanyProduct,
    GoodsReceiptNote,
    InventoryBalance,
    InventoryMovement,
    InventoryMovementCost,
    InventorySerialNumber,
    InventoryValuation,
    Project,
    ProjectMaterialReservation,
    PurchaseOrder,
    PurchaseReturn,
    Supplier,
    SupplierBill,
    User,
    Warehouse,
    WarrantyRecord,
)

REPORT_DEFINITIONS: tuple[tuple[str, str], ...] = (
    ("current_stock", "1. Current Stock Report"),
    ("warehouse_wise", "2. Warehouse-Wise Inventory"),
    ("product_wise", "3. Product-Wise Inventory"),
    ("stock_movements", "4. Stock Movement History"),
    ("purchase_history", "5. Purchase History"),
    ("supplier_purchases", "6. Supplier Purchase Report"),
    ("valuation", "7. Inventory Valuation"),
    ("stock_ageing", "8. Stock Ageing"),
    ("low_stock", "9. Low-Stock & Reorder Report"),
    ("damaged_stock", "10. Damaged Inventory"),
    ("project_consumption", "11. Project-Wise Material Consumption"),
    ("material_returns", "12. Material Returns"),
    ("pending_pos", "13. Pending Purchase Orders"),
    ("stock_adjustments", "14. Stock Adjustment History"),
)


def _d(v: Any) -> Decimal:
    return Decimal(str(v or 0))


def compute_inventory_alerts(cid: uuid.UUID) -> dict[str, Any]:
    """Compute real-time alerts using available_qty = on_hand_qty - reserved_qty (never counting reserved as available)."""
    today = date.today()
    soon = today + timedelta(days=90)
    balances = db.session.query(InventoryBalance).filter_by(company_id=cid).all()

    out_of_stock: list[dict[str, Any]] = []
    below_reorder: list[dict[str, Any]] = []
    excess_stock: list[dict[str, Any]] = []
    damaged_items: list[dict[str, Any]] = []

    for b in balances:
        prod = b.company_product
        wh = b.warehouse
        if not prod or not wh or not prod.is_active or not wh.is_active:
            continue
        avail = _d(b.on_hand_qty) - _d(b.reserved_qty)
        eff_min = _d(b.min_stock_level) if _d(b.min_stock_level) > 0 else _d(prod.min_stock_level)
        eff_reorder = _d(b.reorder_level) if _d(b.reorder_level) > 0 else _d(prod.reorder_level)
        eff_sugg = _d(b.suggested_reorder_qty) if _d(b.suggested_reorder_qty) > 0 else _d(prod.suggested_reorder_qty)
        pref_sup_id = b.preferred_supplier_id or prod.preferred_supplier_id
        pref_sup = db.session.get(Supplier, pref_sup_id) if pref_sup_id else None

        item_payload = {
            "balance": b,
            "product": prod,
            "warehouse": wh,
            "available_qty": avail,
            "reserved_qty": _d(b.reserved_qty),
            "on_hand_qty": _d(b.on_hand_qty),
            "min_stock_level": eff_min,
            "reorder_level": eff_reorder,
            "max_stock_level": _d(b.max_stock_level),
            "suggested_reorder_qty": eff_sugg if eff_sugg > 0 else max(Decimal("1"), eff_reorder - avail),
            "preferred_supplier": pref_sup,
        }
        if avail <= 0:
            out_of_stock.append(item_payload)
        elif (eff_min > 0 and avail < eff_min) or (eff_reorder > 0 and avail <= eff_reorder):
            below_reorder.append(item_payload)
        if _d(b.max_stock_level) > 0 and avail > _d(b.max_stock_level):
            excess_stock.append(item_payload)
        if _d(b.damaged_qty) > 0:
            damaged_items.append(item_payload)

    open_pos = (
        db.session.query(PurchaseOrder)
        .filter(PurchaseOrder.company_id == cid, PurchaseOrder.status.in_(("approved", "sent", "partially_received")))
        .order_by(PurchaseOrder.expected_date.asc())
        .all()
    )
    delayed_pos = [po for po in open_pos if po.expected_date and po.expected_date < today]

    expiring_serials = (
        db.session.query(InventorySerialNumber)
        .filter(
            InventorySerialNumber.company_id == cid,
            InventorySerialNumber.warranty_expires_on.isnot(None),
            InventorySerialNumber.warranty_expires_on <= soon,
            InventorySerialNumber.status.in_(("available", "reserved", "issued_to_project", "installed")),
        )
        .order_by(InventorySerialNumber.warranty_expires_on.asc())
        .limit(30)
        .all()
    )
    expiring_warranties = (
        db.session.query(WarrantyRecord)
        .filter(
            WarrantyRecord.company_id == cid,
            WarrantyRecord.expires_on <= soon,
            WarrantyRecord.status == "active",
        )
        .order_by(WarrantyRecord.expires_on.asc())
        .limit(30)
        .all()
    )

    return {
        "out_of_stock": out_of_stock,
        "below_reorder": below_reorder,
        "excess_stock": excess_stock,
        "delayed_pos": delayed_pos,
        "pending_grns": open_pos,
        "damaged_items": damaged_items,
        "expiring_serials": expiring_serials,
        "expiring_warranties": expiring_warranties,
        "total_alert_count": (
            len(out_of_stock)
            + len(below_reorder)
            + len(excess_stock)
            + len(delayed_pos)
            + len(damaged_items)
            + len(expiring_serials)
        ),
    }


def build_inventory_report(
    cid: uuid.UUID,
    report_type: str,
    *,
    can_view_cost: bool,
    can_view_sup_fin: bool,
    date_from: date | None = None,
    date_to: date | None = None,
    product_id: uuid.UUID | None = None,
    supplier_id: uuid.UUID | None = None,
    warehouse_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    movement_type: str = "",
) -> dict[str, Any]:
    title_map = dict(REPORT_DEFINITIONS)
    if report_type not in title_map:
        report_type = "current_stock"
    title = title_map[report_type]
    today = date.today()

    dt_from = datetime.combine(date_from, datetime.min.time(), tzinfo=timezone.utc) if date_from else None
    dt_to = datetime.combine(date_to, datetime.max.time(), tzinfo=timezone.utc) if date_to else None

    if report_type == "valuation" and not can_view_cost:
        return {
            "report_type": report_type,
            "title": title,
            "restricted": True,
            "columns": ["Notice"],
            "rows": [["Inventory valuation requires financial/cost viewing permission."]],
            "summary": {},
        }
    if report_type == "supplier_purchases" and not can_view_sup_fin:
        return {
            "report_type": report_type,
            "title": title,
            "restricted": True,
            "columns": ["Notice"],
            "rows": [["Supplier financial purchase report requires cost/finance viewing permission."]],
            "summary": {},
        }

    # 1. Current Stock Report
    if report_type == "current_stock":
        q = db.session.query(InventoryBalance).filter_by(company_id=cid)
        if warehouse_id:
            q = q.filter(InventoryBalance.warehouse_id == warehouse_id)
        if product_id:
            q = q.filter(InventoryBalance.company_product_id == product_id)
        balances = q.all()
        cols = ["SKU", "Product", "Category", "Warehouse", "Unit", "On Hand", "Reserved", "Available", "In Transit", "Damaged", "Reorder Level"]
        rows = []
        tot_avail = Decimal("0")
        tot_res = Decimal("0")
        for b in balances:
            p, w = b.company_product, b.warehouse
            avail = _d(b.on_hand_qty) - _d(b.reserved_qty)
            tot_avail += avail
            tot_res += _d(b.reserved_qty)
            rows.append([
                p.sku or "-", p.name, p.category, w.code, p.unit_of_measure,
                f"{b.on_hand_qty}", f"{b.reserved_qty}", f"{avail}",
                f"{b.in_transit_qty}", f"{b.damaged_qty}", f"{b.reorder_level}",
            ])
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"lines": len(rows), "total_available": str(tot_avail), "total_reserved": str(tot_res)}}

    # 2. Warehouse-Wise Inventory
    if report_type == "warehouse_wise":
        whs = db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.name).all()
        if warehouse_id:
            whs = [w for w in whs if w.id == warehouse_id]
        vals = {v.warehouse_id: Decimal("0") for v in db.session.query(InventoryValuation).filter_by(company_id=cid).all()}
        for v in db.session.query(InventoryValuation).filter_by(company_id=cid).all():
            if product_id and v.company_product_id != product_id:
                continue
            vals[v.warehouse_id] = vals.get(v.warehouse_id, Decimal("0")) + _d(v.total_stock_value_inr)

        cols = ["Warehouse Code", "Warehouse Name", "Type", "Status", "SKU Lines", "Available Qty", "Reserved Qty", "In Transit", "Damaged Qty"]
        if can_view_cost:
            cols.append("Valuation (INR)")
        rows = []
        for w in whs:
            bq = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=w.id)
            if product_id:
                bq = bq.filter(InventoryBalance.company_product_id == product_id)
            bals = bq.all()
            avail = sum((_d(b.on_hand_qty) - _d(b.reserved_qty) for b in bals), Decimal("0"))
            res = sum((_d(b.reserved_qty) for b in bals), Decimal("0"))
            tr = sum((_d(b.in_transit_qty) for b in bals), Decimal("0"))
            dmg = sum((_d(b.damaged_qty) for b in bals), Decimal("0"))
            row = [w.code, w.name, w.warehouse_type, "Active" if w.is_active else "Inactive", len(bals), f"{avail}", f"{res}", f"{tr}", f"{dmg}"]
            if can_view_cost:
                row.append(f"{vals.get(w.id, Decimal('0.00')):.2f}")
            rows.append(row)
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"warehouses": len(rows)}}

    # 3. Product-Wise Inventory
    if report_type == "product_wise":
        pq = db.session.query(CompanyProduct).filter_by(company_id=cid)
        if product_id:
            pq = pq.filter(CompanyProduct.id == product_id)
        prods = pq.order_by(CompanyProduct.name).all()
        cols = ["SKU", "Product", "Category", "Unit", "Warehouses", "On Hand", "Reserved", "Available", "Damaged"]
        if can_view_cost:
            cols.append("Total Value (INR)")
        rows = []
        for p in prods:
            bq = db.session.query(InventoryBalance).filter_by(company_id=cid, company_product_id=p.id)
            if warehouse_id:
                bq = bq.filter(InventoryBalance.warehouse_id == warehouse_id)
            bals = bq.all()
            if warehouse_id and not bals:
                continue
            oh = sum((_d(b.on_hand_qty) for b in bals), Decimal("0"))
            res = sum((_d(b.reserved_qty) for b in bals), Decimal("0"))
            avail = oh - res
            dmg = sum((_d(b.damaged_qty) for b in bals), Decimal("0"))
            row = [p.sku or "-", p.name, p.category, p.unit_of_measure, len(bals), f"{oh}", f"{res}", f"{avail}", f"{dmg}"]
            if can_view_cost:
                vq = db.session.query(func.coalesce(func.sum(InventoryValuation.total_stock_value_inr), 0)).filter_by(company_id=cid, company_product_id=p.id)
                if warehouse_id:
                    vq = vq.filter(InventoryValuation.warehouse_id == warehouse_id)
                row.append(f"{_d(vq.scalar()):.2f}")
            rows.append(row)
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"products": len(rows)}}

    # 4. Stock Movement History
    if report_type == "stock_movements":
        mq = db.session.query(InventoryMovement).filter_by(company_id=cid)
        if warehouse_id:
            mq = mq.filter(InventoryMovement.warehouse_id == warehouse_id)
        if product_id:
            mq = mq.filter(InventoryMovement.company_product_id == product_id)
        if project_id:
            mq = mq.filter(InventoryMovement.project_id == project_id)
        if movement_type:
            mq = mq.filter(InventoryMovement.movement_type == movement_type)
        if dt_from:
            mq = mq.filter(InventoryMovement.created_at >= dt_from)
        if dt_to:
            mq = mq.filter(InventoryMovement.created_at <= dt_to)
        mvs = mq.order_by(InventoryMovement.created_at.desc()).limit(300).all()
        mv_ids = [m.id for m in mvs]
        cost_map = {c.movement_id: c for c in (db.session.query(InventoryMovementCost).filter(InventoryMovementCost.movement_id.in_(mv_ids)).all() if (mv_ids and can_view_cost) else [])}
        actor_ids = {m.actor_user_id for m in mvs if m.actor_user_id}
        umap = {u.id: u.email for u in (db.session.query(User).filter(User.id.in_(actor_ids)).all() if actor_ids else [])}
        proj_ids = {m.project_id for m in mvs if m.project_id}
        pmap = {p.id: p.project_number for p in (db.session.query(Project).filter(Project.id.in_(proj_ids)).all() if proj_ids else [])}

        cols = ["Timestamp", "Warehouse", "Product", "Movement Type", "Qty Delta", "Damaged Delta", "Project", "Employee", "Reason"]
        if can_view_cost:
            cols.extend(["Unit Cost (INR)", "Cost Impact (INR)"])
        rows = []
        for m in mvs:
            row = [
                m.created_at.strftime("%Y-%m-%d %H:%M"),
                m.warehouse.code if m.warehouse else "-",
                m.company_product.name if m.company_product else "-",
                MOVEMENT_TYPE_LABELS.get(m.movement_type, m.movement_type),
                f"{m.qty_delta}",
                f"{m.damaged_qty_delta}",
                pmap.get(m.project_id, "-") if m.project_id else "-",
                umap.get(m.actor_user_id, "-") if m.actor_user_id else "-",
                m.reason or "-",
            ]
            if can_view_cost:
                mc = cost_map.get(m.id)
                row.extend([f"{mc.unit_cost_inr:.2f}" if mc else "-", f"{mc.total_cost_inr:.2f}" if mc else "-"])
            rows.append(row)
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"movements": len(rows)}}

    # 5. Purchase History
    if report_type == "purchase_history":
        pq = db.session.query(PurchaseOrder).filter_by(company_id=cid)
        if supplier_id:
            pq = pq.filter(PurchaseOrder.supplier_id == supplier_id)
        if warehouse_id:
            pq = pq.filter(PurchaseOrder.warehouse_id == warehouse_id)
        if project_id:
            pq = pq.filter(PurchaseOrder.project_id == project_id)
        if date_from:
            pq = pq.filter(PurchaseOrder.order_date >= date_from)
        if date_to:
            pq = pq.filter(PurchaseOrder.order_date <= date_to)
        pos = pq.order_by(PurchaseOrder.order_date.desc()).limit(200).all()
        cols = ["PO #", "Order Date", "Expected Date", "Supplier", "Warehouse", "Project", "Status", "Lines"]
        if can_view_cost:
            cols.extend(["Subtotal (INR)", "GST (INR)", "Total (INR)"])
        rows = []
        tot_po = Decimal("0.00")
        for po in pos:
            if product_id and not any(ln.company_product_id == product_id for ln in po.lines):
                continue
            tot_po += _d(po.total_amount_inr)
            row = [
                po.po_number, po.order_date.isoformat(), po.expected_date.isoformat() if po.expected_date else "-",
                po.supplier.name if po.supplier else "-", po.warehouse.code if po.warehouse else "-",
                po.project.project_number if po.project else "-", po.status.replace("_", " ").title(), len(po.lines),
            ]
            if can_view_cost:
                row.extend([f"{po.subtotal_inr:.2f}", f"{po.gst_amount_inr:.2f}", f"{po.total_amount_inr:.2f}"])
            rows.append(row)
        summary = {"orders": len(rows)}
        if can_view_cost:
            summary["total_value_inr"] = f"{tot_po:.2f}"
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": summary}

    # 6. Supplier Purchase Report
    if report_type == "supplier_purchases":
        sq = db.session.query(Supplier).filter_by(company_id=cid)
        if supplier_id:
            sq = sq.filter(Supplier.id == supplier_id)
        sups = sq.order_by(Supplier.name).all()
        cols = ["Supplier", "Category", "GSTIN", "PO Count", "PO Value (INR)", "GRN Count", "GRN Received Value (INR)", "Billed (INR)", "Open AP (INR)"]
        rows = []
        for s in sups:
            po_q = db.session.query(PurchaseOrder).filter_by(company_id=cid, supplier_id=s.id)
            grn_q = db.session.query(GoodsReceiptNote).filter_by(company_id=cid, supplier_id=s.id)
            bill_q = db.session.query(SupplierBill).filter(SupplierBill.company_id == cid, SupplierBill.supplier_id == s.id, SupplierBill.status != "void")
            if date_from:
                po_q = po_q.filter(PurchaseOrder.order_date >= date_from)
                grn_q = grn_q.filter(GoodsReceiptNote.receipt_date >= date_from)
                bill_q = bill_q.filter(SupplierBill.bill_date >= date_from)
            if date_to:
                po_q = po_q.filter(PurchaseOrder.order_date <= date_to)
                grn_q = grn_q.filter(GoodsReceiptNote.receipt_date <= date_to)
                bill_q = bill_q.filter(SupplierBill.bill_date <= date_to)
            pos = po_q.all()
            grns = grn_q.all()
            bills = bill_q.all()
            po_val = sum((_d(p.total_amount_inr) for p in pos if p.status != "cancelled"), Decimal("0.00"))
            grn_val = sum((_d(g.total_value_inr) for g in grns), Decimal("0.00"))
            bill_val = sum((_d(b.total_amount_inr) for b in bills), Decimal("0.00"))
            ap_due = sum((_d(b.balance_due_inr) for b in bills), Decimal("0.00"))
            rows.append([s.name, s.supplier_category, s.gstin or "-", len(pos), f"{po_val:.2f}", len(grns), f"{grn_val:.2f}", f"{bill_val:.2f}", f"{ap_due:.2f}"])
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"suppliers": len(rows)}}

    # 7. Inventory Valuation
    if report_type == "valuation":
        vq = db.session.query(InventoryValuation).filter_by(company_id=cid)
        if warehouse_id:
            vq = vq.filter(InventoryValuation.warehouse_id == warehouse_id)
        if product_id:
            vq = vq.filter(InventoryValuation.company_product_id == product_id)
        vals = vq.all()
        cols = ["Warehouse", "Product", "SKU", "On Hand", "Available", "Reserved", "Weighted Avg Cost (INR)", "Total Stock Value (INR)"]
        rows = []
        grand_val = Decimal("0.00")
        for v in vals:
            bal = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=v.warehouse_id, company_product_id=v.company_product_id).first()
            wh = db.session.get(Warehouse, v.warehouse_id)
            prod = db.session.get(CompanyProduct, v.company_product_id)
            oh = _d(bal.on_hand_qty) if bal else Decimal("0")
            res = _d(bal.reserved_qty) if bal else Decimal("0")
            avail = oh - res
            tot_v = _d(v.total_stock_value_inr)
            grand_val += tot_v
            rows.append([
                wh.code if wh else "-", prod.name if prod else "-", (prod.sku if prod else "") or "-",
                f"{oh}", f"{avail}", f"{res}", f"{v.weighted_avg_unit_cost_inr:.2f}", f"{tot_v:.2f}",
            ])
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"total_valuation_inr": f"{grand_val:.2f}"}}

    # 8. Stock Ageing
    if report_type == "stock_ageing":
        bq = db.session.query(InventoryBalance).filter(InventoryBalance.company_id == cid, InventoryBalance.on_hand_qty > 0)
        if warehouse_id:
            bq = bq.filter(InventoryBalance.warehouse_id == warehouse_id)
        if product_id:
            bq = bq.filter(InventoryBalance.company_product_id == product_id)
        bals = bq.all()
        cols = ["Product", "Warehouse", "On Hand", "Available", "Last Inbound Date", "Age (Days)", "Ageing Bucket"]
        if can_view_cost:
            cols.append("Stock Value (INR)")
        rows = []
        for b in bals:
            last_in = (
                db.session.query(InventoryMovement.created_at)
                .filter(
                    InventoryMovement.company_id == cid,
                    InventoryMovement.warehouse_id == b.warehouse_id,
                    InventoryMovement.company_product_id == b.company_product_id,
                    InventoryMovement.qty_delta > 0,
                )
                .order_by(InventoryMovement.created_at.desc())
                .first()
            )
            in_dt = last_in[0].date() if last_in and last_in[0] else b.updated_at.date()
            age_days = max(0, (today - in_dt).days)
            if age_days <= 30:
                bucket = "0-30 Days"
            elif age_days <= 60:
                bucket = "31-60 Days"
            elif age_days <= 90:
                bucket = "61-90 Days"
            else:
                bucket = "90+ Days"
            avail = _d(b.on_hand_qty) - _d(b.reserved_qty)
            row = [b.company_product.name, b.warehouse.code, f"{b.on_hand_qty}", f"{avail}", in_dt.isoformat(), age_days, bucket]
            if can_view_cost:
                val = db.session.query(InventoryValuation).filter_by(company_id=cid, warehouse_id=b.warehouse_id, company_product_id=b.company_product_id).first()
                row.append(f"{_d(val.total_stock_value_inr) if val else Decimal('0.00'):.2f}")
            rows.append(row)
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"items": len(rows)}}

    # 9. Low-Stock Report (strictly uses available_qty, never reserved_qty)
    if report_type == "low_stock":
        alerts = compute_inventory_alerts(cid)
        items = alerts["out_of_stock"] + alerts["below_reorder"]
        if warehouse_id:
            items = [i for i in items if i["warehouse"].id == warehouse_id]
        if product_id:
            items = [i for i in items if i["product"].id == product_id]
        if supplier_id:
            items = [i for i in items if i["preferred_supplier"] and i["preferred_supplier"].id == supplier_id]
        cols = ["Product", "SKU", "Warehouse", "On Hand", "Reserved", "Available", "Min Stock", "Reorder Level", "Suggested Reorder", "Preferred Supplier", "Alert"]
        rows = []
        for it in items:
            avail = it["available_qty"]
            status_lbl = "OUT OF STOCK" if avail <= 0 else "BELOW REORDER"
            rows.append([
                it["product"].name, it["product"].sku or "-", it["warehouse"].code,
                f"{it['on_hand_qty']}", f"{it['reserved_qty']}", f"{avail}",
                f"{it['min_stock_level']}", f"{it['reorder_level']}", f"{it['suggested_reorder_qty']}",
                it["preferred_supplier"].name if it["preferred_supplier"] else "-", status_lbl,
            ])
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"low_stock_items": len(rows)}}

    # 10. Damaged Inventory
    if report_type == "damaged_stock":
        bq = db.session.query(InventoryBalance).filter(InventoryBalance.company_id == cid, InventoryBalance.damaged_qty > 0)
        if warehouse_id:
            bq = bq.filter(InventoryBalance.warehouse_id == warehouse_id)
        if product_id:
            bq = bq.filter(InventoryBalance.company_product_id == product_id)
        bals = bq.all()
        cols = ["Product", "SKU", "Warehouse", "Damaged Qty", "Unit", "Available Good Qty"]
        rows = [[b.company_product.name, b.company_product.sku or "-", b.warehouse.code, f"{b.damaged_qty}", b.company_product.unit_of_measure, f"{b.available_qty}"] for b in bals]
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"damaged_lines": len(rows)}}

    # 11. Project-Wise Material Consumption
    if report_type == "project_consumption":
        rq = db.session.query(ProjectMaterialReservation).filter_by(company_id=cid)
        if project_id:
            rq = rq.filter(ProjectMaterialReservation.project_id == project_id)
        if warehouse_id:
            rq = rq.filter(ProjectMaterialReservation.warehouse_id == warehouse_id)
        if product_id:
            rq = rq.filter(ProjectMaterialReservation.company_product_id == product_id)
        allocs = rq.all()
        cols = ["Project", "Customer", "Product", "Warehouse", "Required", "Reserved", "Issued", "Consumed", "Returned", "Damaged", "Pending"]
        if can_view_cost:
            cols.append("Material Cost (INR)")
        rows = []
        tot_cost = Decimal("0.00")
        for a in allocs:
            net_iss = _d(a.issued_qty) - _d(a.returned_qty)
            pending = max(Decimal("0"), _d(a.planned_qty) - net_iss)
            row = [
                a.project.project_number if a.project else "-",
                a.project.customer_name if a.project else "-",
                a.company_product.name if a.company_product else "-",
                a.warehouse.code if a.warehouse else "-",
                f"{a.planned_qty}", f"{a.reserved_qty}", f"{a.issued_qty}",
                f"{a.installed_qty}", f"{a.returned_qty}", f"{a.damaged_qty}", f"{pending}",
            ]
            if can_view_cost:
                mc = _d(a.material_cost_inr)
                tot_cost += mc
                row.append(f"{mc:.2f}")
            rows.append(row)
        summary = {"allocations": len(rows)}
        if can_view_cost:
            summary["total_material_cost_inr"] = f"{tot_cost:.2f}"
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": summary}

    # 12. Material Returns (Project Returns + Supplier Purchase Returns)
    if report_type == "material_returns":
        mq = db.session.query(InventoryMovement).filter(
            InventoryMovement.company_id == cid,
            InventoryMovement.movement_type.in_(("project_return_good", "project_return_damaged", "supplier_return")),
        )
        if warehouse_id:
            mq = mq.filter(InventoryMovement.warehouse_id == warehouse_id)
        if product_id:
            mq = mq.filter(InventoryMovement.company_product_id == product_id)
        if project_id:
            mq = mq.filter(InventoryMovement.project_id == project_id)
        if dt_from:
            mq = mq.filter(InventoryMovement.created_at >= dt_from)
        if dt_to:
            mq = mq.filter(InventoryMovement.created_at <= dt_to)
        mvs = mq.order_by(InventoryMovement.created_at.desc()).limit(250).all()
        cols = ["Date", "Return Type", "Warehouse", "Product", "Qty", "Damaged Qty", "Reason"]
        rows = [
            [
                m.created_at.strftime("%Y-%m-%d %H:%M"),
                MOVEMENT_TYPE_LABELS.get(m.movement_type, m.movement_type),
                m.warehouse.code if m.warehouse else "-",
                m.company_product.name if m.company_product else "-",
                f"{abs(_d(m.qty_delta))}",
                f"{abs(_d(m.damaged_qty_delta))}",
                m.reason or "-",
            ]
            for m in mvs
        ]
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"returns": len(rows)}}

    # 13. Pending Purchase Orders
    if report_type == "pending_pos":
        pq = db.session.query(PurchaseOrder).filter(
            PurchaseOrder.company_id == cid,
            PurchaseOrder.status.in_(("draft", "pending_approval", "approved", "sent", "partially_received")),
        )
        if supplier_id:
            pq = pq.filter(PurchaseOrder.supplier_id == supplier_id)
        if warehouse_id:
            pq = pq.filter(PurchaseOrder.warehouse_id == warehouse_id)
        if project_id:
            pq = pq.filter(PurchaseOrder.project_id == project_id)
        pos = pq.order_by(PurchaseOrder.expected_date.asc(), PurchaseOrder.order_date.asc()).all()
        cols = ["PO #", "Order Date", "Expected Date", "Delay Status", "Supplier", "Warehouse", "Status", "Ordered Qty", "Received Qty", "Pending Qty"]
        if can_view_cost:
            cols.append("Total Amount (INR)")
        rows = []
        for po in pos:
            if product_id and not any(ln.company_product_id == product_id for ln in po.lines):
                continue
            ord_q = sum((_d(l.ordered_qty) for l in po.lines), Decimal("0"))
            rec_q = sum((_d(l.received_qty) for l in po.lines), Decimal("0"))
            pen_q = max(Decimal("0"), ord_q - rec_q)
            delayed = "DELAYED" if (po.expected_date and po.expected_date < today and po.status in ("approved", "sent", "partially_received")) else "On Track"
            row = [
                po.po_number, po.order_date.isoformat(), po.expected_date.isoformat() if po.expected_date else "-",
                delayed, po.supplier.name if po.supplier else "-", po.warehouse.code if po.warehouse else "-",
                po.status.replace("_", " ").title(), f"{ord_q}", f"{rec_q}", f"{pen_q}",
            ]
            if can_view_cost:
                row.append(f"{po.total_amount_inr:.2f}")
            rows.append(row)
        return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"pending_pos": len(rows)}}

    # 14. Stock Adjustment History
    mq = db.session.query(InventoryMovement).filter(
        InventoryMovement.company_id == cid,
        InventoryMovement.movement_type.in_(("opening_stock", "stock_adjustment_in", "stock_adjustment_out")),
    )
    if warehouse_id:
        mq = mq.filter(InventoryMovement.warehouse_id == warehouse_id)
    if product_id:
        mq = mq.filter(InventoryMovement.company_product_id == product_id)
    if dt_from:
        mq = mq.filter(InventoryMovement.created_at >= dt_from)
    if dt_to:
        mq = mq.filter(InventoryMovement.created_at <= dt_to)
    mvs = mq.order_by(InventoryMovement.created_at.desc()).limit(250).all()
    actor_ids = {m.actor_user_id for m in mvs if m.actor_user_id}
    umap = {u.id: u.email for u in (db.session.query(User).filter(User.id.in_(actor_ids)).all() if actor_ids else [])}
    cost_map = {c.movement_id: c for c in (db.session.query(InventoryMovementCost).filter(InventoryMovementCost.movement_id.in_([m.id for m in mvs])).all() if (mvs and can_view_cost) else [])}
    cols = ["Timestamp", "Warehouse", "Product", "Adjustment Type", "Qty Delta", "Reference", "Employee", "Reason"]
    if can_view_cost:
        cols.append("Cost Impact (INR)")
    rows = []
    for m in mvs:
        row = [
            m.created_at.strftime("%Y-%m-%d %H:%M"),
            m.warehouse.code if m.warehouse else "-",
            m.company_product.name if m.company_product else "-",
            MOVEMENT_TYPE_LABELS.get(m.movement_type, m.movement_type),
            f"{m.qty_delta}",
            m.reference_type or "manual",
            umap.get(m.actor_user_id, "-") if m.actor_user_id else "-",
            m.reason or "-",
        ]
        if can_view_cost:
            mc = cost_map.get(m.id)
            row.append(f"{mc.total_cost_inr:.2f}" if mc else "-")
        rows.append(row)
    return {"report_type": report_type, "title": title, "restricted": False, "columns": cols, "rows": rows, "summary": {"adjustments": len(rows)}}


def report_to_csv_bytes(report: dict[str, Any]) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(report["columns"])
    for row in report["rows"]:
        writer.writerow(row)
    return buf.getvalue().encode("utf-8-sig")
