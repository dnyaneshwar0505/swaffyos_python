"""Products & Suppliers blueprint."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal

from flask import Blueprint, flash, g, redirect, render_template, request
from sqlalchemy import func, or_

from ..constants import INVOICE_TDS_SECTIONS, PRODUCT_CATEGORIES, PRODUCT_SEGMENTS, PRODUCT_TYPES, PRODUCT_UNITS, SUPPLIER_CATEGORIES
from ..db_utils import paginate_query, parse_page_arg
from ..extensions import db
from ..models import (
    CompanyProduct,
    CompanyProductCost,
    GoodsReceiptLine,
    GoodsReceiptNote,
    InventoryBalance,
    PurchaseOrder,
    SharedProduct,
    Supplier,
    SupplierBill,
    SupplierPayment,
    SupplierPriceHistory,
)
from ..security import AuthorizationError, permission_required
from ..services.catalog_svc import (
    CatalogServiceError,
    create_company_product_with_cost,
    create_supplier,
    ensure_default_shared_products,
    import_shared_product_to_company,
    update_company_product_with_cost,
    update_supplier,
)
from ..validators import parse_uuid

catalog_bp = Blueprint("catalog", __name__)


@catalog_bp.get("/products")
@permission_required("products:read")
def products_list():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(CompanyProduct).filter(CompanyProduct.company_id == cid)
    cat = (request.args.get("category") or "").strip()
    search = (request.args.get("q") or "").strip()
    status_filter = (request.args.get("status") or "active").strip()
    if status_filter == "active":
        q = q.filter(CompanyProduct.is_active.is_(True))
    elif status_filter == "archived":
        q = q.filter(CompanyProduct.is_active.is_(False))
    if cat:
        q = q.filter(CompanyProduct.category == cat)
    if search:
        like = f"%{search}%"
        q = q.filter(or_(CompanyProduct.name.ilike(like), CompanyProduct.brand.ilike(like), CompanyProduct.sku.ilike(like)))

    pg = paginate_query(q.order_by(CompanyProduct.name), page=parse_page_arg(request.args.get("page")))
    p_ids = [p.id for p in pg.items]
    stock_rows = (
        db.session.query(
            InventoryBalance.company_product_id,
            func.coalesce(func.sum(InventoryBalance.on_hand_qty), 0),
            func.coalesce(func.sum(InventoryBalance.reserved_qty), 0),
        )
        .filter(InventoryBalance.company_id == cid, InventoryBalance.company_product_id.in_(p_ids))
        .group_by(InventoryBalance.company_product_id)
        .all()
        if p_ids
        else []
    )
    stock_map = {pid: {"on_hand": oh, "reserved": rs, "available": (oh or 0) - (rs or 0)} for pid, oh, rs in stock_rows}
    return render_template(
        "catalog/products_list.html",
        active_nav="products",
        page_title="Products",
        products=pg.items,
        stock_map=stock_map,
        pagination=pg,
        categories=PRODUCT_CATEGORIES,
        category_labels=dict(PRODUCT_CATEGORIES),
        category_filter=cat,
        status_filter=status_filter,
        query=search,
        can_manage=ctx.has("products:manage"),
    )


@catalog_bp.route("/products/shared", methods=["GET", "POST"])
@permission_required("products:read")
def shared_products_browse():
    ctx = g.workspace_ctx
    ensure_default_shared_products()
    if request.method == "POST":
        if not ctx.has("products:manage"):
            flash("Missing products:manage permission.", "danger")
            return redirect("/products/shared")
        try:
            price_raw = (request.form.get("base_selling_price_inr") or "0").strip()
            prod = import_shared_product_to_company(
                ctx=ctx,
                actor=g.current_user,
                shared_product_id=request.form.get("shared_product_id") or "",
                selling_price_inr=Decimal(price_raw or "0"),
            )
            flash(f"Imported '{prod.name}' to your company catalog.", "success")
            return redirect(f"/products/{prod.id}")
        except (AuthorizationError, CatalogServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    cat = (request.args.get("category") or "").strip()
    search = (request.args.get("q") or "").strip()
    q = db.session.query(SharedProduct).filter_by(is_active=True)
    if cat:
        q = q.filter(SharedProduct.category == cat)
    if search:
        like = f"%{search}%"
        q = q.filter(or_(SharedProduct.name.ilike(like), SharedProduct.brand.ilike(like), SharedProduct.model_number.ilike(like)))

    return render_template(
        "catalog/shared_products.html",
        active_nav="products",
        page_title="Shared Solar Master Catalog",
        shared_products=q.order_by(SharedProduct.category, SharedProduct.name).all(),
        categories=PRODUCT_CATEGORIES,
        category_labels=dict(PRODUCT_CATEGORIES),
        category_filter=cat,
        query=search,
        can_manage=ctx.has("products:manage"),
    )


@catalog_bp.route("/products/new", methods=["GET", "POST"])
@permission_required("products:manage")
def product_create():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_pricing = ctx.has("products:manage_pricing")
    error = None

    if request.method == "POST":
        try:
            cost_raw = (request.form.get("purchase_cost_inr") or "").strip()
            prod = create_company_product_with_cost(
                ctx=ctx,
                actor=g.current_user,
                data={
                    **request.form.to_dict(),
                    "is_serial_tracked": request.form.get("is_serial_tracked") == "on",
                    "is_active": True,
                },
                purchase_cost_inr=Decimal(cost_raw) if (can_pricing and cost_raw) else None,
                internal_pricing_notes=(request.form.get("internal_pricing_notes") or "") if can_pricing else "",
            )
            flash(f"Product '{prod.name}' created.", "success")
            return redirect(f"/products/{prod.id}")
        except (AuthorizationError, CatalogServiceError) as exc:
            error = str(exc)

    return render_template(
        "catalog/product_form.html",
        active_nav="products",
        page_title="New Product",
        error=error,
        categories=PRODUCT_CATEGORIES,
        product_types=PRODUCT_TYPES,
        units=PRODUCT_UNITS,
        segments=PRODUCT_SEGMENTS,
        suppliers=db.session.query(Supplier).filter_by(company_id=cid, is_active=True).all(),
        can_manage_pricing=can_pricing,
    )


@catalog_bp.route("/products/<product_id>", methods=["GET", "POST"])
@permission_required("products:read")
def product_detail(product_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    pid = parse_uuid(product_id)
    product = db.session.query(CompanyProduct).filter_by(id=pid, company_id=cid).first() if pid else None
    if not product:
        flash("Product not found.", "danger")
        return redirect("/products")

    can_manage = ctx.has("products:manage")
    can_view_cost = ctx.has("products:view_cost")
    can_pricing = ctx.has("products:manage_pricing")
    cost_rec = db.session.get(CompanyProductCost, product.id) if can_view_cost else None

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect(f"/products/{product.id}")
        try:
            cost_raw = (request.form.get("purchase_cost_inr") or "").strip()
            update_company_product_with_cost(
                ctx=ctx,
                actor=g.current_user,
                product=product,
                data={
                    **request.form.to_dict(),
                    "is_serial_tracked": request.form.get("is_serial_tracked") == "on",
                    "is_active": request.form.get("is_active") == "on",
                },
                purchase_cost_inr=Decimal(cost_raw) if cost_raw else None,
                internal_pricing_notes=request.form.get("internal_pricing_notes") or "",
                update_cost=can_pricing,
            )
            flash("Product updated.", "success")
            return redirect(f"/products/{product.id}")
        except (AuthorizationError, CatalogServiceError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "catalog/product_detail.html",
        active_nav="products",
        page_title=product.name,
        product=product,
        specs=product.specs or {},
        cost_record=cost_rec,
        categories=PRODUCT_CATEGORIES,
        product_types=PRODUCT_TYPES,
        units=PRODUCT_UNITS,
        segments=PRODUCT_SEGMENTS,
        suppliers=db.session.query(Supplier).filter_by(company_id=cid, is_active=True).all(),
        can_manage=can_manage,
        can_view_cost=can_view_cost,
        can_manage_pricing=can_pricing,
    )


@catalog_bp.get("/suppliers")
@permission_required("suppliers:read")
def suppliers_list():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_view_sup_fin = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock", "finance:read"))

    search = (request.args.get("q") or "").strip()
    cat_filter = (request.args.get("category") or "").strip()
    status_filter = (request.args.get("status") or "all").strip()
    sort_by = (request.args.get("sort") or "name").strip()

    q = db.session.query(Supplier).filter(Supplier.company_id == cid)
    if status_filter == "active":
        q = q.filter(Supplier.is_active.is_(True))
    elif status_filter == "inactive":
        q = q.filter(Supplier.is_active.is_(False))
    if cat_filter:
        q = q.filter(Supplier.supplier_category == cat_filter)
    if search:
        like = f"%{search}%"
        q = q.filter(
            or_(
                Supplier.name.ilike(like),
                Supplier.contact_person.ilike(like),
                Supplier.phone.ilike(like),
                Supplier.email.ilike(like),
                Supplier.gstin.ilike(like),
                Supplier.products_supplied.ilike(like),
                Supplier.city.ilike(like),
            )
        )
    suppliers = q.order_by(Supplier.name).all()

    ap_map: dict[uuid.UUID, Decimal] = {}
    if can_view_sup_fin:
        ap_rows = (
            db.session.query(SupplierBill.supplier_id, func.coalesce(func.sum(SupplierBill.balance_due_inr), 0))
            .filter(
                SupplierBill.company_id == cid,
                SupplierBill.status.in_(("unpaid", "partially_paid", "overdue")),
                SupplierBill.balance_due_inr > 0,
            )
            .group_by(SupplierBill.supplier_id)
            .all()
        )
        ap_map = {sid: Decimal(str(amt or 0)) for sid, amt in ap_rows}

    po_rows = (
        db.session.query(PurchaseOrder.supplier_id, func.count(PurchaseOrder.id))
        .filter(PurchaseOrder.company_id == cid)
        .group_by(PurchaseOrder.supplier_id)
        .all()
    )
    po_count_map = {sid: int(cnt or 0) for sid, cnt in po_rows}

    if sort_by == "open_ap" and can_view_sup_fin:
        suppliers.sort(key=lambda s: ap_map.get(s.id, Decimal("0")), reverse=True)
    elif sort_by == "po_count":
        suppliers.sort(key=lambda s: po_count_map.get(s.id, 0), reverse=True)
    elif sort_by == "newest":
        suppliers.sort(key=lambda s: s.created_at, reverse=True)

    return render_template(
        "catalog/suppliers_list.html",
        active_nav="suppliers",
        page_title="Suppliers & Vendors",
        suppliers=suppliers,
        ap_map=ap_map,
        po_count_map=po_count_map,
        supplier_categories=SUPPLIER_CATEGORIES,
        category_labels=dict(SUPPLIER_CATEGORIES),
        q_filter=search,
        cat_filter=cat_filter,
        status_filter=status_filter,
        sort_by=sort_by,
        can_view_sup_fin=can_view_sup_fin,
        can_manage=ctx.has("suppliers:manage"),
    )


@catalog_bp.route("/suppliers/new", methods=["GET", "POST"])
@permission_required("suppliers:manage")
def supplier_create():
    ctx = g.workspace_ctx
    can_view_sup_fin = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock", "finance:read"))
    error = None
    if request.method == "POST":
        try:
            sup = create_supplier(ctx=ctx, actor=g.current_user, data=request.form.to_dict())
            flash(f"Supplier '{sup.name}' added.", "success")
            return redirect(f"/suppliers/{sup.id}")
        except (AuthorizationError, CatalogServiceError) as exc:
            error = str(exc)
    return render_template(
        "catalog/supplier_form.html",
        active_nav="suppliers",
        page_title="New Supplier",
        supplier_categories=SUPPLIER_CATEGORIES,
        tds_sections=INVOICE_TDS_SECTIONS,
        can_view_sup_fin=can_view_sup_fin,
        error=error,
    )


@catalog_bp.route("/suppliers/<supplier_id>", methods=["GET", "POST"])
@permission_required("suppliers:read")
def supplier_detail(supplier_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    sid = parse_uuid(supplier_id)
    sup = db.session.query(Supplier).filter_by(id=sid, company_id=cid).first() if sid else None
    if not sup:
        flash("Supplier not found.", "danger")
        return redirect("/suppliers")

    can_manage = ctx.has("suppliers:manage")
    can_view_sup_fin = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock", "finance:read"))
    error = None
    if request.method == "POST":
        if not can_manage:
            flash("Missing suppliers:manage permission.", "danger")
            return redirect(f"/suppliers/{sup.id}")
        try:
            update_supplier(
                ctx=ctx,
                supplier=sup,
                data={
                    **request.form.to_dict(),
                    "is_active": request.form.get("is_active") == "on",
                    "tds_applicable": request.form.get("tds_applicable") == "on",
                },
            )
            flash("Supplier updated.", "success")
            return redirect(f"/suppliers/{sup.id}")
        except (AuthorizationError, CatalogServiceError) as exc:
            error = str(exc)

    purchase_orders = (
        db.session.query(PurchaseOrder)
        .filter_by(company_id=cid, supplier_id=sup.id)
        .order_by(PurchaseOrder.order_date.desc(), PurchaseOrder.created_at.desc())
        .limit(40)
        .all()
    )
    pending_pos = [po for po in purchase_orders if po.status in ("approved", "sent", "partially_received")]
    grns = (
        db.session.query(GoodsReceiptNote)
        .filter_by(company_id=cid, supplier_id=sup.id)
        .order_by(GoodsReceiptNote.receipt_date.desc(), GoodsReceiptNote.created_at.desc())
        .limit(40)
        .all()
    )
    supplied_products = (
        db.session.query(CompanyProduct)
        .filter_by(company_id=cid, preferred_supplier_id=sup.id, is_active=True)
        .order_by(CompanyProduct.name)
        .all()
    )

    sup_bills = []
    sup_payments = []
    price_history = []
    open_ap_inr = Decimal("0.00")
    total_purchased_inr = Decimal("0.00")
    if can_view_sup_fin:
        sup_bills = (
            db.session.query(SupplierBill)
            .filter_by(company_id=cid, supplier_id=sup.id)
            .order_by(SupplierBill.bill_date.desc())
            .limit(30)
            .all()
        )
        sup_payments = (
            db.session.query(SupplierPayment)
            .filter_by(company_id=cid, supplier_id=sup.id)
            .order_by(SupplierPayment.payment_date.desc())
            .limit(20)
            .all()
        )
        open_ap_inr = sum(
            (Decimal(str(b.balance_due_inr or 0)) for b in sup_bills if b.status in ("unpaid", "partially_paid", "overdue")),
            Decimal("0.00"),
        )
        total_purchased_inr = sum((Decimal(str(g.total_value_inr or 0)) for g in grns), Decimal("0.00"))
        price_history = (
            db.session.query(SupplierPriceHistory)
            .filter_by(company_id=cid, supplier_id=sup.id)
            .order_by(SupplierPriceHistory.recorded_at.desc())
            .limit(30)
            .all()
        )

    # Supplier Performance Metrics (non-financial delivery & quality stats)
    today = date.today()
    delayed_pos = sum(1 for po in pending_pos if po.expected_date and po.expected_date < today)
    grn_ids = [g.id for g in grns]
    grn_lines = db.session.query(GoodsReceiptLine).filter(GoodsReceiptLine.grn_id.in_(grn_ids)).all() if grn_ids else []
    tot_acc = sum((Decimal(str(l.received_qty or 0)) for l in grn_lines), Decimal("0"))
    tot_dmg_rej = sum((Decimal(str(l.damaged_qty or 0)) + Decimal(str(l.rejected_qty or 0)) for l in grn_lines), Decimal("0"))
    tot_inspected = tot_acc + tot_dmg_rej
    acceptance_rate_pct = ((tot_acc / tot_inspected) * Decimal("100")).quantize(Decimal("0.1")) if tot_inspected > 0 else Decimal("100.0")

    po_count = db.session.query(PurchaseOrder).filter_by(company_id=cid, supplier_id=sup.id).count()
    return render_template(
        "catalog/supplier_detail.html",
        active_nav="suppliers",
        page_title=sup.name,
        supplier=sup,
        supplier_categories=SUPPLIER_CATEGORIES,
        category_labels=dict(SUPPLIER_CATEGORIES),
        tds_sections=INVOICE_TDS_SECTIONS,
        purchase_orders=purchase_orders,
        pending_pos=pending_pos,
        grns=grns,
        supplied_products=supplied_products,
        sup_bills=sup_bills,
        sup_payments=sup_payments,
        open_ap_inr=open_ap_inr,
        total_purchased_inr=total_purchased_inr,
        po_count=po_count,
        delayed_pos=delayed_pos,
        acceptance_rate_pct=acceptance_rate_pct,
        tot_dmg_rej=tot_dmg_rej,
        price_history=price_history,
        can_manage=can_manage,
        can_view_sup_fin=can_view_sup_fin,
        error=error,
    )
