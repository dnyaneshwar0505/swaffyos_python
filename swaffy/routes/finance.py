"""Finance blueprint: Invoice & Billing Studio, Universal Letterhead Studio, Presets & Vector PDFs."""
from __future__ import annotations

import csv
import io
import uuid
from datetime import date
from decimal import Decimal, InvalidOperation
from urllib.parse import quote_plus

import qrcode
from flask import Blueprint, Response, flash, g, jsonify, redirect, render_template, request

from ..constants import (
    ACCOUNT_TYPES,
    EXPENSE_CATEGORIES,
    INDIAN_STATE_CODES,
    INVOICE_ACCOUNT_TYPES,
    INVOICE_CLIENT_CATEGORIES,
    INVOICE_DOC_TYPES,
    INVOICE_PAYMENT_TERMS,
    INVOICE_STATUSES,
    INVOICE_TDS_SECTIONS,
    PAYMENT_MODES,
    QUOTATION_TAX_MODES,
)
from ..db_utils import paginate_query, parse_page_arg
from ..extensions import db, limiter
from ..models import (
    Account,
    AuditLog,
    BankCashAccount,
    BankStatementLine,
    CompanyProduct,
    Customer,
    Expense,
    Invoice,
    JournalEntry,
    PaymentReceipt,
    Project,
    Quotation,
    Supplier,
    SupplierBill,
)
from ..security import AuthorizationError, any_permission_required, permission_required
from ..services.accounting_svc import (
    AccountingServiceError,
    add_bank_statement_line,
    build_gstr1_csv,
    build_gstr1_summary,
    build_tally_xml,
    compute_financial_statements,
    create_account,
    create_bank_cash_account,
    create_manual_journal,
    ensure_default_coa,
    import_bank_statement_csv,
    reconcile_bank_statement_line,
    record_expense,
    reverse_journal_entry,
    unreconcile_bank_statement_line,
    void_expense,
)
from ..services.finance_svc import (
    FinanceServiceError,
    create_invoice,
    create_studio_invoice,
    list_studio_invoices,
    record_payment_receipt,
    render_gst_invoice_pdf_bytes,
    render_payment_receipt_pdf_bytes,
    serialize_studio_invoice,
    soft_delete_studio_invoice,
    update_studio_invoice,
    void_invoice,
    void_payment_receipt,
)
from ..services.letterhead_svc import (
    LetterheadServiceError,
    amount_in_words_inr,
    delete_branding_preset,
    get_letterhead_config,
    list_branding_presets,
    reset_letterhead_config,
    sanitize_stationery_payload,
    save_branding_preset,
    save_letterhead_config,
    save_stationery_asset,
    serialize_branding_preset,
    set_default_branding_preset,
)
from ..validators import parse_uuid

finance_bp = Blueprint("finance", __name__)


def _dec(raw: str | None, fallback: str = "0") -> Decimal:
    try:
        return Decimal((raw or fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _opt_date(raw: str | None) -> date | None:
    if not raw or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


def _client_ip() -> str:
    fwd = (request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return fwd or (request.remote_addr or "")


def _json_body() -> dict:
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


# ---------------------------------------------------------------------------
# MPA Studio Pages
# ---------------------------------------------------------------------------

@finance_bp.route("/finance", methods=["GET", "POST"])
@finance_bp.route("/finance/invoices", methods=["GET", "POST"])
@permission_required("finance:read")
def finance_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_invoice = ctx.has("finance:manage_invoices")
    can_pay = ctx.has("finance:record_payments")

    if request.method == "POST":
        action = request.form.get("action", "create_invoice")
        try:
            if action == "record_payment":
                inv = db.session.query(Invoice).filter_by(id=parse_uuid(request.form.get("invoice_id")), company_id=cid, is_deleted=False).first()
                if not inv:
                    raise FinanceServiceError("Invoice not found.")
                rct = record_payment_receipt(
                    ctx=ctx,
                    actor=g.current_user,
                    invoice=inv,
                    amount_inr=_dec(request.form.get("amount_inr")),
                    payment_mode=request.form.get("payment_mode") or "upi",
                    bank_account_id=request.form.get("bank_account_id"),
                    tds_deducted_inr=_dec(request.form.get("tds_deducted_inr")),
                    reference_no=request.form.get("reference_no") or "",
                    payment_date=_opt_date(request.form.get("payment_date")),
                    notes=request.form.get("notes") or "",
                    ip_address=_client_ip(),
                )
                flash(f"Payment receipt {rct.receipt_number} recorded.", "success")
            else:
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                if not cust:
                    raise FinanceServiceError("Select a valid customer.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                quot = db.session.query(Quotation).filter_by(id=parse_uuid(request.form.get("quotation_id")), company_id=cid).first()
                inv = create_invoice(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    project=proj,
                    quotation=quot,
                    milestone_label=request.form.get("milestone_label") or "Solar EPC Milestone",
                    subtotal_inr=_dec(request.form.get("subtotal_inr")),
                    gst_rate_pct=_dec(request.form.get("gst_rate_pct"), "12"),
                    tax_mode=request.form.get("tax_mode") or "intra_state_cgst_sgst",
                    issue_date=_opt_date(request.form.get("issue_date")),
                    due_date=_opt_date(request.form.get("due_date")),
                    notes=request.form.get("notes") or "",
                )
                flash(f"Invoice {inv.invoice_number} issued.", "success")
                return redirect(f"/invoices/{inv.id}")
            return redirect("/finance")
        except (AuthorizationError, FinanceServiceError) as exc:
            flash(str(exc), "danger")

    customers = db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all()
    customers_payload = [
        {
            "id": str(c.id),
            "code": c.customer_code,
            "name": c.customer_name,
            "phone": c.phone or "",
            "email": c.email or "",
            "gstin": c.gstin or "",
            "address": c.address or "",
        }
        for c in customers
    ]
    presets = [serialize_branding_preset(p) for p in list_branding_presets(cid)]
    letterhead_cfg = get_letterhead_config(cid)
    studio_items, kpis = list_studio_invoices(cid)

    bank_accounts = (
        db.session.query(BankCashAccount)
        .filter_by(company_id=cid, is_active=True)
        .order_by(BankCashAccount.account_name)
        .all()
    )
    bank_accounts_payload = [
        {"id": str(b.id), "name": b.account_name, "kind": b.account_kind, "balance": float(b.current_balance_inr or 0)}
        for b in bank_accounts
    ]
    products = (
        db.session.query(CompanyProduct)
        .filter_by(company_id=cid, is_active=True)
        .order_by(CompanyProduct.name)
        .all()
    )
    products_payload = [
        {
            "id": str(p.id),
            "name": p.name,
            "hsn_code": p.hsn_code or "854143",
            "uom": p.unit_of_measure or "unit",
            "rate": float(p.base_selling_price_inr or 0),
            "gst_rate_pct": float(p.gst_rate_pct or 12),
        }
        for p in products
    ]

    return render_template(
        "finance/overview.html",
        active_nav="finance",
        page_title="Invoice & Billing Studio",
        invoices_data=studio_items,
        kpis=kpis,
        presets_data=presets,
        letterhead_config=letterhead_cfg,
        customers=customers,
        customers_data=customers_payload,
        bank_accounts=bank_accounts,
        bank_accounts_data=bank_accounts_payload,
        products_data=products_payload,
        doc_types=INVOICE_DOC_TYPES,
        statuses=INVOICE_STATUSES,
        client_categories=INVOICE_CLIENT_CATEGORIES,
        state_codes=INDIAN_STATE_CODES,
        payment_terms=INVOICE_PAYMENT_TERMS,
        tds_sections=INVOICE_TDS_SECTIONS,
        account_types=INVOICE_ACCOUNT_TYPES,
        payment_modes=PAYMENT_MODES,
        tax_modes=QUOTATION_TAX_MODES,
        can_invoice=can_invoice,
        can_pay=can_pay,
        can_manage_settings=ctx.has("company:manage_settings"),
        edit_invoice_id=request.args.get("edit") or "",
        initial_mode=request.args.get("view") or "ledger",
    )


@finance_bp.get("/settings/letterhead")
@any_permission_required(("company:manage_settings", "finance:read"))
def letterhead_settings_page():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    cfg = get_letterhead_config(cid)
    presets = [serialize_branding_preset(p) for p in list_branding_presets(cid)]
    return render_template(
        "finance/letterhead_settings.html",
        active_nav="settings_letterhead",
        page_title="Universal Letterhead Studio",
        letterhead_config=cfg,
        presets_data=presets,
        state_codes=INDIAN_STATE_CODES,
        account_types=INVOICE_ACCOUNT_TYPES,
        can_manage_settings=ctx.has("company:manage_settings"),
    )


@finance_bp.route("/invoices/<invoice_id>", methods=["GET", "POST"])
@permission_required("finance:read")
def invoice_detail(invoice_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    iid = parse_uuid(invoice_id)
    inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
    if not inv:
        flash("Invoice not found.", "danger")
        return redirect("/finance")

    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "record_payment":
                rct = record_payment_receipt(
                    ctx=ctx,
                    actor=g.current_user,
                    invoice=inv,
                    amount_inr=_dec(request.form.get("amount_inr")),
                    payment_mode=request.form.get("payment_mode") or "upi",
                    bank_account_id=request.form.get("bank_account_id"),
                    tds_deducted_inr=_dec(request.form.get("tds_deducted_inr")),
                    reference_no=request.form.get("reference_no") or "",
                    payment_date=_opt_date(request.form.get("payment_date")),
                    notes=request.form.get("notes") or "",
                    ip_address=_client_ip(),
                )
                flash(f"Payment receipt {rct.receipt_number} recorded.", "success")
            elif action == "void":
                void_invoice(ctx=ctx, invoice=inv, actor=g.current_user)
                flash(f"Invoice {inv.invoice_number} voided.", "info")
            elif action == "void_payment":
                void_payment_receipt(ctx=ctx, actor=g.current_user, receipt_id=request.form.get("receipt_id") or "")
                flash("Payment receipt voided and reversed.", "info")
            return redirect(f"/invoices/{inv.id}")
        except (AuthorizationError, FinanceServiceError) as exc:
            flash(str(exc), "danger")

    bank_accounts = (
        db.session.query(BankCashAccount)
        .filter_by(company_id=cid, is_active=True)
        .order_by(BankCashAccount.account_name)
        .all()
    )
    return render_template(
        "finance/invoice_detail.html",
        active_nav="finance",
        page_title=inv.invoice_number,
        invoice=inv,
        bank_accounts=bank_accounts,
        bank_account_map={str(b.id): b.account_name for b in bank_accounts},
        payment_modes=PAYMENT_MODES,
        can_invoice=ctx.has("finance:manage_invoices"),
        can_pay=ctx.has("finance:record_payments"),
    )


# ---------------------------------------------------------------------------
# Invoice & Billing REST APIs (/api/finance/*)
# ---------------------------------------------------------------------------

@finance_bp.get("/api/finance/invoices")
@permission_required("finance:read")
def api_finance_invoices_list():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    search = request.args.get("search") or ""
    doc_type = request.args.get("doc_type") or "all"
    status = request.args.get("status") or "all"
    client_category = request.args.get("client_category") or "all"

    items, kpis = list_studio_invoices(
        cid,
        search=search,
        doc_type=doc_type,
        status=status,
        client_category=client_category,
    )

    if (request.args.get("export") or "").lower() == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "Invoice Number", "Doc Type", "Client", "Phone", "GSTIN",
                "Scope", "Issue Date", "Due Date", "Subtotal INR", "Tax INR",
                "TDS INR", "Total INR", "Paid INR", "Balance Due INR", "Status",
            ]
        )
        for row in items:
            cs = row.get("client_snapshot") or {}
            writer.writerow(
                [
                    row["invoice_number"], row["doc_type"], row["client_name"],
                    cs.get("phone", ""), cs.get("gstin", ""), row["milestone_label"],
                    row["issue_date"], row["due_date"], row["subtotal_inr"],
                    row["total_tax_inr"], row["tds_amount_inr"], row["total_amount_inr"],
                    row["paid_amount_inr"], row["balance_due_inr"], row["status"],
                ]
            )
        resp = Response(buf.getvalue(), mimetype="text/csv; charset=utf-8")
        resp.headers["Content-Disposition"] = 'attachment; filename="invoices_ledger.csv"'
        return resp

    return jsonify({"invoices": items, "kpis": kpis})


@finance_bp.post("/api/finance/invoices")
@permission_required("finance:manage_invoices")
@limiter.limit("120 per minute")
def api_finance_invoices_create():
    ctx = g.workspace_ctx
    data = _json_body()
    try:
        inv = create_studio_invoice(ctx=ctx, actor=g.current_user, data=data, ip_address=_client_ip())
        return jsonify({"invoice": serialize_studio_invoice(inv)}), 201
    except (FinanceServiceError, LetterheadServiceError) as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.get("/api/finance/invoices/<invoice_id>")
@permission_required("finance:read")
def api_finance_invoices_get(invoice_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    iid = parse_uuid(invoice_id)
    inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
    if not inv:
        return jsonify({"error": "Invoice not found."}), 404
    return jsonify({"invoice": serialize_studio_invoice(inv)})


@finance_bp.put("/api/finance/invoices/<invoice_id>")
@permission_required("finance:manage_invoices")
def api_finance_invoices_update(invoice_id: str):
    ctx = g.workspace_ctx
    data = _json_body()
    try:
        inv = update_studio_invoice(ctx=ctx, actor=g.current_user, invoice_id=invoice_id, data=data, ip_address=_client_ip())
        return jsonify({"invoice": serialize_studio_invoice(inv)})
    except (FinanceServiceError, LetterheadServiceError) as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.delete("/api/finance/invoices/<invoice_id>")
@permission_required("finance:manage_invoices")
def api_finance_invoices_delete(invoice_id: str):
    ctx = g.workspace_ctx
    try:
        soft_delete_studio_invoice(ctx=ctx, actor=g.current_user, invoice_id=invoice_id, ip_address=_client_ip())
        return jsonify({"ok": True})
    except FinanceServiceError as exc:
        code = 404 if "not found" in str(exc).lower() else 400
        return jsonify({"error": str(exc)}), code


@finance_bp.post("/api/finance/invoices/<invoice_id>/void")
@permission_required("finance:manage_invoices")
def api_finance_invoices_void(invoice_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    iid = parse_uuid(invoice_id)
    inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
    if not inv:
        return jsonify({"error": "Invoice not found."}), 404
    try:
        void_invoice(ctx=ctx, invoice=inv, actor=g.current_user)
        return jsonify({"invoice": serialize_studio_invoice(inv)})
    except FinanceServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.post("/api/finance/invoices/<invoice_id>/payments")
@permission_required("finance:record_payments")
def api_finance_invoices_payment(invoice_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    iid = parse_uuid(invoice_id)
    inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
    if not inv:
        return jsonify({"error": "Invoice not found."}), 404
    data = _json_body()
    try:
        rct = record_payment_receipt(
            ctx=ctx,
            actor=g.current_user,
            invoice=inv,
            amount_inr=_dec(str(data.get("amount_inr") or "0")),
            payment_mode=str(data.get("payment_mode") or "upi"),
            bank_account_id=data.get("bank_account_id"),
            tds_deducted_inr=_dec(str(data.get("tds_deducted_inr") or "0")),
            reference_no=str(data.get("reference_no") or ""),
            payment_date=_opt_date(data.get("payment_date")),
            notes=str(data.get("notes") or ""),
            ip_address=_client_ip(),
        )
        return jsonify(
            {
                "receipt": {
                    "id": str(rct.id),
                    "receipt_number": rct.receipt_number,
                    "amount_inr": float(rct.amount_inr),
                    "payment_mode": rct.payment_mode,
                    "reference_no": rct.reference_no,
                    "payment_date": rct.payment_date.isoformat(),
                },
                "invoice": serialize_studio_invoice(inv),
            }
        ), 201
    except FinanceServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.post("/api/finance/payments/<receipt_id>/void")
@permission_required("finance:record_payments")
def api_finance_payment_void(receipt_id: str):
    try:
        inv = void_payment_receipt(ctx=g.workspace_ctx, actor=g.current_user, receipt_id=receipt_id)
        return jsonify({"invoice": serialize_studio_invoice(inv)})
    except FinanceServiceError as exc:
        code = 404 if "not found" in str(exc).lower() else 400
        return jsonify({"error": str(exc)}), code


@finance_bp.get("/api/finance/payments/<receipt_id>/pdf")
@permission_required("finance:read")
def api_finance_payment_pdf(receipt_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    rid = parse_uuid(receipt_id)
    rct = db.session.query(PaymentReceipt).filter_by(id=rid, company_id=cid).first() if rid else None
    if not rct:
        return {"error": "Payment receipt not found."}, 404
    pdf_bytes = render_payment_receipt_pdf_bytes(rct)
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="{rct.receipt_number}.pdf"'
    return resp


@finance_bp.get("/api/invoices/<invoice_id>/pdf")
@finance_bp.get("/api/finance/invoices/<invoice_id>/pdf")
@permission_required("finance:read")
def invoice_pdf_download(invoice_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    iid = parse_uuid(invoice_id)
    inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
    if not inv:
        return {"error": "Invoice not found."}, 404
    preprinted = request.args.get("preprinted") in ("1", "true", "yes")
    landscape_mode = request.args.get("orientation") == "landscape"
    pdf_bytes = render_gst_invoice_pdf_bytes(inv, preprinted=preprinted, landscape_mode=landscape_mode)
    disp = "attachment" if request.args.get("download") == "1" else "inline"
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'{disp}; filename="{inv.invoice_number}.pdf"'
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@finance_bp.get("/api/finance/upi-qr")
@permission_required("finance:read")
def api_finance_upi_qr():
    pa = (request.args.get("pa") or "").strip()
    if not pa or "@" not in pa:
        return jsonify({"error": "Valid UPI VPA is required."}), 400
    pn = (request.args.get("pn") or "Payee").strip()[:40]
    am = _dec(request.args.get("am"), "0")
    tn = (request.args.get("tn") or "Invoice").strip()[:40]
    uri = f"upi://pay?pa={quote_plus(pa)}&pn={quote_plus(pn)}&am={max(Decimal('0.00'), am):.2f}&tn={quote_plus(tn)}&cu=INR"
    qr = qrcode.QRCode(box_size=5, border=1)
    qr.add_data(uri)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#1b2432", back_color="white")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    resp = Response(buf.getvalue(), mimetype="image/png")
    resp.headers["Cache-Control"] = "no-store"
    return resp


# ---------------------------------------------------------------------------
# Branding Presets & Stationery Upload APIs (/api/finance/branding-presets/*)
# ---------------------------------------------------------------------------

@finance_bp.get("/api/finance/branding-presets")
@permission_required("finance:read")
def api_branding_presets_list():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    return jsonify({"presets": [serialize_branding_preset(p) for p in list_branding_presets(cid)]})


@finance_bp.post("/api/finance/branding-presets")
@permission_required("finance:manage_invoices")
def api_branding_presets_create():
    data = _json_body()
    try:
        p = save_branding_preset(ctx=g.workspace_ctx, actor=g.current_user, data=data, ip_address=_client_ip())
        return jsonify({"preset": serialize_branding_preset(p)}), 201
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.put("/api/finance/branding-presets/<preset_id>")
@permission_required("finance:manage_invoices")
def api_branding_presets_update(preset_id: str):
    data = _json_body()
    try:
        p = save_branding_preset(ctx=g.workspace_ctx, actor=g.current_user, data=data, preset_id=preset_id, ip_address=_client_ip())
        return jsonify({"preset": serialize_branding_preset(p)})
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.post("/api/finance/branding-presets/<preset_id>/default")
@permission_required("finance:manage_invoices")
def api_branding_presets_set_default(preset_id: str):
    try:
        p = set_default_branding_preset(ctx=g.workspace_ctx, actor=g.current_user, preset_id=preset_id, ip_address=_client_ip())
        return jsonify({"preset": serialize_branding_preset(p)})
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 404


@finance_bp.delete("/api/finance/branding-presets/<preset_id>")
@permission_required("finance:manage_invoices")
def api_branding_presets_delete(preset_id: str):
    try:
        delete_branding_preset(ctx=g.workspace_ctx, actor=g.current_user, preset_id=preset_id, ip_address=_client_ip())
        return jsonify({"ok": True})
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.post("/api/finance/branding-presets/upload")
@any_permission_required(("finance:manage_invoices", "company:manage_settings"))
def api_branding_stationery_upload():
    kind = request.form.get("kind") or "logo"
    file_storage = request.files.get("file")
    try:
        url = save_stationery_asset(company_id=g.workspace_ctx.company_id, file_storage=file_storage, kind=kind)
        return jsonify({"url": url}), 201
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400


# ---------------------------------------------------------------------------
# Universal Letterhead Configuration APIs (/api/system/letterhead-config)
# ---------------------------------------------------------------------------

@finance_bp.get("/api/system/letterhead-config")
@any_permission_required(("company:manage_settings", "finance:read"))
def api_system_letterhead_get():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    return jsonify({"config": get_letterhead_config(cid)})


@finance_bp.post("/api/system/letterhead-config")
@permission_required("company:manage_settings")
def api_system_letterhead_save():
    data = _json_body()
    try:
        cfg = save_letterhead_config(ctx=g.workspace_ctx, actor=g.current_user, data=data, ip_address=_client_ip())
        return jsonify({"config": cfg})
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400


@finance_bp.post("/api/system/letterhead-config/reset")
@permission_required("company:manage_settings")
def api_system_letterhead_reset():
    cfg = reset_letterhead_config(ctx=g.workspace_ctx, actor=g.current_user, ip_address=_client_ip())
    return jsonify({"config": cfg})


@finance_bp.post("/api/system/letterhead-config/preview-pdf")
@any_permission_required(("company:manage_settings", "finance:read"))
def api_system_letterhead_preview_pdf():
    data = _json_body()
    cid = g.workspace_ctx.company_id
    base = get_letterhead_config(cid)
    try:
        stationery = sanitize_stationery_payload(dict(data.get("config") or {}), base, cid)
    except LetterheadServiceError as exc:
        return jsonify({"error": str(exc)}), 400

    doc_type = str(data.get("doc_type") or "invoice")
    sample_invoice = {
        "invoice_number": f"SAMPLE-2026-0001",
        "doc_type": doc_type,
        "status": "issued",
        "client_name": "Meridian Infra Developers Pvt. Ltd.",
        "client_snapshot": {
            "name": "Meridian Infra Developers Pvt. Ltd.",
            "gstin": "27AABCM9876K1Z8",
            "address": "Level 7, Solaris Tower, BKC, Mumbai - 400051",
            "phone": "+91 98200 11223",
            "email": "accounts@meridianinfra.in",
        },
        "issue_date": date.today().isoformat(),
        "due_date": date.today().isoformat(),
        "payment_terms": "Net 15",
        "place_of_supply": stationery.get("state_code") or "27-MH",
        "line_items": [
            {"description": "10 kWp On-Grid Solar PV Plant Turnkey Supply", "qty": 1, "rate": 420000, "amount": 420000},
            {"description": "Elevated GI Structure, ACDB/DCDB & Net Metering I&C", "qty": 1, "rate": 65000, "amount": 65000},
        ],
        "subtotal_inr": 485000,
        "discount_pct": 0,
        "discount_amount_inr": 0,
        "lut_export": False,
        "tax_mode": "intra_state_cgst_sgst",
        "gst_rate_pct": 12,
        "cgst_inr": 29100,
        "sgst_inr": 29100,
        "igst_inr": 0,
        "tds_section": "none",
        "tds_amount_inr": 0,
        "total_amount_inr": 543200,
        "paid_amount_inr": 0,
        "balance_due_inr": 543200,
        "amount_in_words": amount_in_words_inr(543200),
        "notes": "Sample preview generated from Universal Letterhead Studio.",
        "stationery_snapshot": stationery,
    }
    pdf_bytes = render_gst_invoice_pdf_bytes(
        sample_invoice,
        letterhead_override=stationery,
        preprinted=bool(data.get("preprinted")),
        landscape_mode=data.get("orientation") == "landscape",
    )
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = 'attachment; filename="letterhead_preview.pdf"'
    return resp


@finance_bp.get("/api/finance/audit-logs")
@permission_required("finance:read")
def api_finance_audit_logs():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    logs = (
        db.session.query(AuditLog)
        .filter_by(company_id=cid)
        .order_by(AuditLog.created_at.desc())
        .limit(50)
        .all()
    )
    return jsonify(
        {
            "logs": [
                {
                    "id": str(l.id),
                    "entity_type": l.entity_type,
                    "entity_id": l.entity_id,
                    "action": l.action,
                    "summary": l.summary,
                    "actor_email": l.actor_email,
                    "created_at": l.created_at.isoformat() if l.created_at else "",
                }
                for l in logs
            ]
        }
    )


# ---------------------------------------------------------------------------
# Accounting & General Ledger Helpers + Separated Finance Portal Views
# ---------------------------------------------------------------------------
def _execute_accounting_post(ctx, cid: uuid.UUID, redirect_to: str):
    """Shared handler for Chart of Accounts, Journals, Bank Reco & Expense POSTs."""
    action = request.form.get("action", "")
    try:
        if action == "create_account":
            create_account(
                ctx=ctx,
                code=request.form.get("code") or "",
                name=request.form.get("name") or "",
                account_type=request.form.get("account_type") or "expense",
                sub_type=request.form.get("sub_type") or "general",
            )
            flash("GL account created.", "success")
        elif action == "create_journal":
            proj_id = parse_uuid(request.form.get("project_id"))
            narr = request.form.get("narration") or ""
            line_accts = request.form.getlist("line_account_id")
            line_drs = request.form.getlist("line_debit_inr")
            line_crs = request.form.getlist("line_credit_inr")
            line_descs = request.form.getlist("line_description")
            j_lines = []
            if line_accts:
                for idx, aid in enumerate(line_accts):
                    dr_v = _dec(line_drs[idx] if idx < len(line_drs) else "0")
                    cr_v = _dec(line_crs[idx] if idx < len(line_crs) else "0")
                    if not aid or (dr_v == 0 and cr_v == 0):
                        continue
                    row_d = {
                        "account_id": aid,
                        "project_id": proj_id,
                        "description": (line_descs[idx] if idx < len(line_descs) else "") or narr,
                    }
                    if dr_v > 0:
                        row_d["debit_inr"] = dr_v
                    if cr_v > 0:
                        row_d["credit_inr"] = cr_v
                    j_lines.append(row_d)
            else:
                dr_acct = request.form.get("debit_account_id")
                cr_acct = request.form.get("credit_account_id")
                amt = _dec(request.form.get("amount_inr"))
                j_lines = [
                    {"account_id": dr_acct, "debit_inr": amt, "project_id": proj_id, "description": narr},
                    {"account_id": cr_acct, "credit_inr": amt, "project_id": proj_id, "description": narr},
                ]
            create_manual_journal(
                ctx=ctx,
                actor=g.current_user,
                entry_date=_opt_date(request.form.get("entry_date")),
                narration=narr,
                lines=j_lines,
            )
            flash("Journal entry posted.", "success")
        elif action == "reverse_journal":
            je = db.session.query(JournalEntry).filter_by(id=parse_uuid(request.form.get("entry_id")), company_id=cid).first()
            if not je:
                raise AccountingServiceError("Journal entry not found.")
            reverse_journal_entry(ctx=ctx, actor=g.current_user, entry=je, reason=request.form.get("reason") or "")
            flash(f"Journal {je.entry_number} reversed.", "info")
        elif action == "create_bank_account":
            create_bank_cash_account(
                ctx=ctx,
                account_name=request.form.get("account_name") or "",
                account_kind=request.form.get("account_kind") or "bank",
                bank_name=request.form.get("bank_name") or "",
                account_number_masked=request.form.get("account_number_masked") or "",
                ifsc=request.form.get("ifsc") or "",
                opening_balance_inr=_dec(request.form.get("opening_balance_inr")),
            )
            flash("Bank / Cash account added.", "success")
        elif action == "add_statement_line":
            ba = db.session.query(BankCashAccount).filter_by(id=parse_uuid(request.form.get("bank_account_id")), company_id=cid).first()
            if not ba:
                raise AccountingServiceError("Select a valid bank account.")
            add_bank_statement_line(
                ctx=ctx,
                bank_account=ba,
                txn_date=_opt_date(request.form.get("txn_date")) or date.today(),
                description=request.form.get("description") or "",
                reference_no=request.form.get("reference_no") or "",
                debit_inr=_dec(request.form.get("debit_inr")),
                credit_inr=_dec(request.form.get("credit_inr")),
            )
            flash("Bank statement line added.", "success")
        elif action == "import_statement_csv":
            ba = db.session.query(BankCashAccount).filter_by(id=parse_uuid(request.form.get("bank_account_id")), company_id=cid).first()
            if not ba:
                raise AccountingServiceError("Select a valid bank account.")
            f_obj = request.files.get("csv_file")
            raw_csv = f_obj.read().decode("utf-8", errors="replace") if f_obj and f_obj.filename else (request.form.get("csv_text") or "")
            cnt = import_bank_statement_csv(ctx=ctx, bank_account=ba, csv_text=raw_csv)
            flash(f"Imported {cnt} bank statement lines.", "success")
        elif action == "reconcile_statement_line":
            ln = db.session.query(BankStatementLine).filter_by(id=parse_uuid(request.form.get("line_id")), company_id=cid).first()
            if not ln:
                raise AccountingServiceError("Statement line not found.")
            reconcile_bank_statement_line(
                ctx=ctx,
                line=ln,
                journal_entry_id=parse_uuid(request.form.get("journal_entry_id")),
                actor=g.current_user,
            )
            flash("Statement line reconciled.", "success")
        elif action == "unreconcile_statement_line":
            ln = db.session.query(BankStatementLine).filter_by(id=parse_uuid(request.form.get("line_id")), company_id=cid).first()
            if not ln:
                raise AccountingServiceError("Statement line not found.")
            unreconcile_bank_statement_line(ctx=ctx, line=ln)
            flash("Statement line marked unmatched.", "info")
        elif action == "record_expense":
            proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
            ba = db.session.query(BankCashAccount).filter_by(id=parse_uuid(request.form.get("bank_account_id")), company_id=cid).first()
            record_expense(
                ctx=ctx,
                actor=g.current_user,
                expense_date=_opt_date(request.form.get("expense_date")),
                category=request.form.get("category") or "other",
                vendor_name=request.form.get("vendor_name") or "",
                supplier_id=parse_uuid(request.form.get("supplier_id")),
                vendor_gstin=request.form.get("vendor_gstin") or "",
                hsn_sac_code=request.form.get("hsn_sac_code") or "",
                tds_section=request.form.get("tds_section") or "none",
                amount_inr=_dec(request.form.get("amount_inr")),
                gst_amount_inr=_dec(request.form.get("gst_amount_inr")),
                project=proj,
                bank_account=ba,
                payment_mode=request.form.get("payment_mode") or "bank_transfer",
                reference_no=request.form.get("reference_no") or "",
                notes=request.form.get("notes") or "",
            )
            flash("Expense recorded and posted to GL.", "success")
        elif action == "void_expense":
            exp = db.session.query(Expense).filter_by(id=parse_uuid(request.form.get("expense_id")), company_id=cid).first()
            if not exp:
                raise AccountingServiceError("Expense not found.")
            void_expense(ctx=ctx, actor=g.current_user, expense=exp, reason=request.form.get("reason") or "")
            flash(f"Expense {exp.expense_number} voided and reversed.", "info")
        return redirect(redirect_to)
    except (AuthorizationError, AccountingServiceError) as exc:
        flash(str(exc), "danger")
        return None


def _compute_ar_aging(open_invoices: list[Invoice], today_dt: date) -> dict[str, Any]:
    buckets = {
        "current": {"label": "Current / Not Due", "count": 0, "amount": Decimal("0.00")},
        "d1_30": {"label": "1 - 30 Days Overdue", "count": 0, "amount": Decimal("0.00")},
        "d31_60": {"label": "31 - 60 Days Overdue", "count": 0, "amount": Decimal("0.00")},
        "d60_plus": {"label": "60+ Days Overdue", "count": 0, "amount": Decimal("0.00")},
    }
    rows: list[dict[str, Any]] = []
    for inv in open_invoices:
        bal = Decimal(str(inv.balance_due_inr or 0))
        if bal <= 0:
            continue
        due_dt = inv.due_date or inv.issue_date or today_dt
        days_past = (today_dt - due_dt).days
        if days_past <= 0:
            bkey = "current"
        elif days_past <= 30:
            bkey = "d1_30"
        elif days_past <= 60:
            bkey = "d31_60"
        else:
            bkey = "d60_plus"
        buckets[bkey]["count"] += 1
        buckets[bkey]["amount"] += bal
        rows.append({"invoice": inv, "days_overdue": max(0, days_past), "bucket": bkey})
    return {"buckets": buckets, "rows": rows}


@finance_bp.get("/finance/overview")
@any_permission_required(("finance:overview:read", "finance:read", "finance:manage_accounting"))
def finance_overview():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    ensure_default_coa(cid)
    today_dt = date.today()
    statements = compute_financial_statements(cid)
    all_invoices = (
        db.session.query(Invoice)
        .filter_by(company_id=cid, is_deleted=False)
        .order_by(Invoice.issue_date.desc(), Invoice.created_at.desc())
        .all()
    )
    open_invoices = [
        i for i in all_invoices
        if i.doc_type in ("invoice", "proforma")
        and i.status in ("issued", "partially_paid", "overdue")
        and Decimal(str(i.balance_due_inr or 0)) > 0
    ]
    aging = _compute_ar_aging(open_invoices, today_dt)
    ar_total = sum((Decimal(str(i.balance_due_inr or 0)) for i in open_invoices), Decimal("0.00"))
    overdue_invoices = [r for r in aging["rows"] if r["days_overdue"] > 0]
    overdue_invoices.sort(key=lambda r: r["days_overdue"], reverse=True)

    open_bills = (
        db.session.query(SupplierBill)
        .filter(
            SupplierBill.company_id == cid,
            SupplierBill.status.in_(("unpaid", "partially_paid")),
            SupplierBill.balance_due_inr > 0,
        )
        .order_by(SupplierBill.due_date.asc().nulls_last(), SupplierBill.bill_date.desc())
        .all()
    )
    ap_total = sum((Decimal(str(b.balance_due_inr or 0)) for b in open_bills), Decimal("0.00"))

    bank_accounts = (
        db.session.query(BankCashAccount)
        .filter_by(company_id=cid, is_active=True)
        .order_by(BankCashAccount.account_name)
        .all()
    )
    unmatched_stmt_count = (
        db.session.query(BankStatementLine)
        .filter_by(company_id=cid, reconciled=False)
        .count()
    )
    recent_receipts = (
        db.session.query(PaymentReceipt)
        .filter_by(company_id=cid)
        .order_by(PaymentReceipt.payment_date.desc(), PaymentReceipt.created_at.desc())
        .limit(8)
        .all()
    )
    recent_expenses = (
        db.session.query(Expense)
        .filter_by(company_id=cid, status="posted")
        .order_by(Expense.expense_date.desc(), Expense.created_at.desc())
        .limit(8)
        .all()
    )
    recent_journals = (
        db.session.query(JournalEntry)
        .filter_by(company_id=cid)
        .order_by(JournalEntry.entry_date.desc(), JournalEntry.created_at.desc())
        .limit(8)
        .all()
    )
    collected_total = sum(
        (Decimal(str(r.amount_inr or 0)) for r in db.session.query(PaymentReceipt).filter_by(company_id=cid).all()),
        Decimal("0.00"),
    )

    return render_template(
        "finance/command.html",
        active_nav="finance_overview",
        page_title="Finance Command Overview",
        statements=statements,
        ar_total=ar_total,
        ap_total=ap_total,
        collected_total=collected_total,
        aging=aging,
        overdue_invoices=overdue_invoices[:8],
        open_bills=open_bills[:8],
        bank_accounts=bank_accounts,
        unmatched_stmt_count=unmatched_stmt_count,
        recent_receipts=recent_receipts,
        recent_expenses=recent_expenses,
        recent_journals=recent_journals,
        can_invoice=ctx.has_any(("finance:invoices:write", "finance:manage_invoices")),
        can_collect=ctx.has_any(("finance:collections:write", "finance:record_payments")),
        can_manage=ctx.has_any(("finance:accounting:write", "finance:manage_accounting")),
    )


@finance_bp.route("/finance/collections", methods=["GET", "POST"])
@any_permission_required(("finance:collections:read", "finance:read"))
def finance_collections():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_collect = ctx.has_any(("finance:collections:write", "finance:record_payments", "finance:manage_invoices"))

    if request.method == "POST":
        if not can_collect:
            flash("Missing finance:collections:write permission.", "danger")
            return redirect("/finance/collections")
        action = request.form.get("action", "")
        try:
            if action == "record_payment":
                iid = parse_uuid(request.form.get("invoice_id"))
                inv = db.session.query(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False).first() if iid else None
                if not inv:
                    raise FinanceServiceError("Select a valid open invoice.")
                rct = record_payment_receipt(
                    ctx=ctx,
                    actor=g.current_user,
                    invoice=inv,
                    amount_inr=_dec(request.form.get("amount_inr")),
                    payment_mode=request.form.get("payment_mode") or "upi",
                    bank_account_id=request.form.get("bank_account_id") or None,
                    tds_deducted_inr=_dec(request.form.get("tds_deducted_inr")),
                    reference_no=request.form.get("reference_no") or "",
                    payment_date=_opt_date(request.form.get("payment_date")),
                    notes=request.form.get("notes") or "",
                    ip_address=_client_ip(),
                )
                flash(f"Receipt {rct.receipt_number} recorded against {inv.invoice_number}.", "success")
            elif action == "void_payment":
                rid = request.form.get("receipt_id") or ""
                inv = void_payment_receipt(
                    ctx=ctx,
                    actor=g.current_user,
                    receipt_id=rid,
                    reason=request.form.get("reason") or "",
                )
                flash(f"Payment receipt reversed; balance reopened on {inv.invoice_number}.", "info")
        except (AuthorizationError, FinanceServiceError) as exc:
            flash(str(exc), "danger")
        return redirect("/finance/collections")

    today_dt = date.today()
    mode_filter = (request.args.get("mode") or "all").strip()
    bucket_filter = (request.args.get("bucket") or "all").strip()
    search_q = (request.args.get("q") or "").strip().lower()

    open_invoices = (
        db.session.query(Invoice)
        .filter(
            Invoice.company_id == cid,
            Invoice.is_deleted.is_(False),
            Invoice.doc_type.in_(("invoice", "proforma")),
            Invoice.status.in_(("issued", "partially_paid", "overdue")),
            Invoice.balance_due_inr > 0,
        )
        .order_by(Invoice.due_date.asc().nulls_last(), Invoice.issue_date.desc())
        .all()
    )
    aging = _compute_ar_aging(open_invoices, today_dt)
    aging_rows = aging["rows"]
    if bucket_filter != "all":
        aging_rows = [r for r in aging_rows if r["bucket"] == bucket_filter]
    if search_q:
        aging_rows = [
            r for r in aging_rows
            if search_q in (r["invoice"].invoice_number or "").lower()
            or search_q in ((r["invoice"].customer.customer_name if r["invoice"].customer else "") or "").lower()
        ]

    receipts_q = db.session.query(PaymentReceipt).filter_by(company_id=cid)
    if mode_filter != "all":
        receipts_q = receipts_q.filter(PaymentReceipt.payment_mode == mode_filter)
    receipts = receipts_q.order_by(PaymentReceipt.payment_date.desc(), PaymentReceipt.created_at.desc()).limit(100).all()
    if search_q:
        receipts = [
            r for r in receipts
            if search_q in (r.receipt_number or "").lower()
            or search_q in (r.reference_no or "").lower()
            or search_q in ((r.invoice.invoice_number if r.invoice else "") or "").lower()
            or search_q in ((r.customer.customer_name if r.customer else "") or "").lower()
        ]

    total_collected = sum((Decimal(str(r.amount_inr or 0)) for r in receipts), Decimal("0.00"))
    total_tds = sum((Decimal(str(r.tds_deducted_inr or 0)) for r in receipts), Decimal("0.00"))
    total_ar = sum((Decimal(str(i.balance_due_inr or 0)) for i in open_invoices), Decimal("0.00"))
    overdue_ar = sum((Decimal(str(r["invoice"].balance_due_inr or 0)) for r in aging["rows"] if r["days_overdue"] > 0), Decimal("0.00"))
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all()

    return render_template(
        "finance/collections.html",
        active_nav="finance_collections",
        page_title="Collections & AR Aging",
        can_collect=can_collect,
        aging=aging,
        aging_rows=aging_rows,
        open_invoices=open_invoices,
        receipts=receipts,
        bank_accounts=bank_accounts,
        payment_modes=PAYMENT_MODES,
        total_collected=total_collected,
        total_tds=total_tds,
        total_ar=total_ar,
        overdue_ar=overdue_ar,
        mode_filter=mode_filter,
        bucket_filter=bucket_filter,
        search_q=request.args.get("q") or "",
        today_iso=today_dt.isoformat(),
    )


@finance_bp.route("/finance/expenses", methods=["GET", "POST"])
@any_permission_required(("finance:expenses:read", "finance:read", "finance:manage_accounting"))
def finance_expenses():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("finance:expenses:write", "finance:manage_accounting"))
    ensure_default_coa(cid)

    if request.method == "POST":
        if not can_manage:
            flash("Missing finance:expenses:write permission.", "danger")
            return redirect("/finance/expenses")
        res = _execute_accounting_post(ctx, cid, "/finance/expenses")
        if res is not None:
            return res

    cat_filter = (request.args.get("category") or "all").strip()
    status_filter = (request.args.get("status") or "all").strip()
    search_q = (request.args.get("q") or "").strip().lower()

    exp_q = db.session.query(Expense).filter_by(company_id=cid)
    if cat_filter != "all":
        exp_q = exp_q.filter(Expense.category == cat_filter)
    if status_filter != "all":
        exp_q = exp_q.filter(Expense.status == status_filter)
    expenses = exp_q.order_by(Expense.expense_date.desc(), Expense.created_at.desc()).limit(100).all()
    if search_q:
        expenses = [
            e for e in expenses
            if search_q in (e.expense_number or "").lower()
            or search_q in (e.vendor_name or "").lower()
            or search_q in (e.reference_no or "").lower()
        ]

    posted_exps = [e for e in expenses if e.status == "posted"]
    total_base = sum((Decimal(str(e.amount_inr or 0)) for e in posted_exps), Decimal("0.00"))
    total_gst_itc = sum((Decimal(str(e.gst_amount_inr or 0)) for e in posted_exps), Decimal("0.00"))
    total_tds = sum((Decimal(str(e.tds_amount_inr or 0)) for e in posted_exps), Decimal("0.00"))
    total_net_outflow = sum((Decimal(str(e.total_inr or 0)) for e in posted_exps), Decimal("0.00"))

    pending_bills = (
        db.session.query(SupplierBill)
        .filter(SupplierBill.company_id == cid, SupplierBill.status.in_(("unpaid", "partially_paid")))
        .order_by(SupplierBill.bill_date.desc())
        .limit(25)
        .all()
    )
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all()
    projects = db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all()
    suppliers = db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all()

    return render_template(
        "finance/expenses.html",
        active_nav="finance_expenses",
        page_title="Expenses & Vendor Payouts",
        can_manage=can_manage,
        expenses=expenses,
        pending_bills=pending_bills,
        bank_accounts=bank_accounts,
        projects=projects,
        suppliers=suppliers,
        expense_categories=EXPENSE_CATEGORIES,
        payment_modes=PAYMENT_MODES,
        tds_sections=INVOICE_TDS_SECTIONS,
        total_base=total_base,
        total_gst_itc=total_gst_itc,
        total_tds=total_tds,
        total_net_outflow=total_net_outflow,
        cat_filter=cat_filter,
        status_filter=status_filter,
        search_q=request.args.get("q") or "",
        today_iso=date.today().isoformat(),
    )


@finance_bp.route("/finance/banking", methods=["GET", "POST"])
@any_permission_required(("finance:banking:read", "finance:read", "finance:manage_accounting"))
def finance_banking():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("finance:banking:write", "finance:manage_accounting"))
    ensure_default_coa(cid)

    if request.method == "POST":
        if not can_manage:
            flash("Missing finance:banking:write permission.", "danger")
            return redirect("/finance/banking")
        res = _execute_accounting_post(ctx, cid, "/finance/banking")
        if res is not None:
            return res

    bank_filter_id = parse_uuid(request.args.get("bank_account_id"))
    recon_filter = (request.args.get("recon_status") or "all").strip()
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all()
    stmt_q = db.session.query(BankStatementLine).filter_by(company_id=cid)
    if bank_filter_id:
        stmt_q = stmt_q.filter(BankStatementLine.bank_account_id == bank_filter_id)
    if recon_filter == "unmatched":
        stmt_q = stmt_q.filter(BankStatementLine.reconciled.is_(False))
    elif recon_filter == "reconciled":
        stmt_q = stmt_q.filter(BankStatementLine.reconciled.is_(True))
    statement_lines = stmt_q.order_by(BankStatementLine.txn_date.desc(), BankStatementLine.created_at.desc()).limit(100).all()
    journals = db.session.query(JournalEntry).filter_by(company_id=cid, status="posted").order_by(JournalEntry.entry_date.desc()).limit(80).all()

    total_liquidity = sum((Decimal(str(b.current_balance_inr or 0)) for b in bank_accounts), Decimal("0.00"))
    unmatched_count = sum(1 for ln in statement_lines if not ln.reconciled)
    reconciled_count = sum(1 for ln in statement_lines if ln.reconciled)

    return render_template(
        "finance/banking.html",
        active_nav="finance_banking",
        page_title="Bank, Cash & Reconciliation",
        can_manage=can_manage,
        bank_accounts=bank_accounts,
        statement_lines=statement_lines,
        journals=journals,
        total_liquidity=total_liquidity,
        unmatched_count=unmatched_count,
        reconciled_count=reconciled_count,
        bank_filter_id=str(bank_filter_id) if bank_filter_id else "",
        recon_filter=recon_filter,
        today_iso=date.today().isoformat(),
    )


@finance_bp.get("/finance/statements")
@any_permission_required(("finance:statements:read", "finance:read", "finance:manage_accounting"))
def finance_statements():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    ensure_default_coa(cid)
    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    statements = compute_financial_statements(cid, start_date=start_dt, end_date=end_dt)
    tb_dr = sum((Decimal(str(r["debit"] or 0)) for r in statements["trial_balance"]), Decimal("0.00"))
    tb_cr = sum((Decimal(str(r["credit"] or 0)) for r in statements["trial_balance"]), Decimal("0.00"))
    return render_template(
        "finance/statements.html",
        active_nav="finance_statements",
        page_title="Financial Statements",
        statements=statements,
        tb_dr=tb_dr,
        tb_cr=tb_cr,
        start_date=start_dt.isoformat() if start_dt else "",
        end_date=end_dt.isoformat() if end_dt else "",
    )


@finance_bp.get("/finance/tax")
@any_permission_required(("finance:tax:read", "finance:read", "finance:manage_accounting"))
def finance_tax():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    gstr1 = build_gstr1_summary(cid, start_date=start_dt, end_date=end_dt)

    exp_q = db.session.query(Expense).filter_by(company_id=cid, status="posted")
    bill_q = db.session.query(SupplierBill).filter_by(company_id=cid)
    inv_q = db.session.query(Invoice).filter(
        Invoice.company_id == cid,
        Invoice.is_deleted.is_(False),
        Invoice.status.in_(("issued", "partially_paid", "paid", "overdue")),
    )
    if start_dt:
        exp_q = exp_q.filter(Expense.expense_date >= start_dt)
        bill_q = bill_q.filter(SupplierBill.bill_date >= start_dt)
        inv_q = inv_q.filter(Invoice.issue_date >= start_dt)
    if end_dt:
        exp_q = exp_q.filter(Expense.expense_date <= end_dt)
        bill_q = bill_q.filter(SupplierBill.bill_date <= end_dt)
        inv_q = inv_q.filter(Invoice.issue_date <= end_dt)

    posted_exps = exp_q.all()
    bills = bill_q.all()
    invoices = inv_q.all()

    output_gst = sum(
        (Decimal(str(i.cgst_inr or 0)) + Decimal(str(i.sgst_inr or 0)) + Decimal(str(i.igst_inr or 0)) for i in invoices if i.doc_type == "invoice"),
        Decimal("0.00"),
    ) - sum(
        (Decimal(str(i.cgst_inr or 0)) + Decimal(str(i.sgst_inr or 0)) + Decimal(str(i.igst_inr or 0)) for i in invoices if i.doc_type == "credit_note"),
        Decimal("0.00"),
    )
    input_gst = sum((Decimal(str(e.gst_amount_inr or 0)) for e in posted_exps), Decimal("0.00")) + sum(
        (Decimal(str(b.gst_amount_inr or 0)) for b in bills), Decimal("0.00")
    )
    tds_payable = sum((Decimal(str(e.tds_amount_inr or 0)) for e in posted_exps), Decimal("0.00")) + sum(
        (Decimal(str(b.tds_amount_inr or 0)) for b in bills), Decimal("0.00")
    )
    tds_receivable = sum((Decimal(str(i.tds_amount_inr or 0)) for i in invoices if i.doc_type == "invoice"), Decimal("0.00"))

    return render_template(
        "finance/tax.html",
        active_nav="finance_tax",
        page_title="GST, TDS & Tally Compliance",
        gstr1=gstr1,
        output_gst=output_gst,
        input_gst=input_gst,
        net_gst=output_gst - input_gst,
        tds_payable=tds_payable,
        tds_receivable=tds_receivable,
        posted_exps=posted_exps,
        start_date=start_dt.isoformat() if start_dt else "",
        end_date=end_dt.isoformat() if end_dt else "",
    )


@finance_bp.route("/finance/accounting", methods=["GET", "POST"])
@any_permission_required(("finance:accounting:read", "finance:read", "finance:manage_accounting"))
def accounting_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("finance:accounting:write", "finance:manage_accounting"))
    ensure_default_coa(cid)

    if request.method == "POST":
        if not can_manage:
            flash("Missing finance:manage_accounting permission.", "danger")
            return redirect("/finance/accounting")
        res = _execute_accounting_post(ctx, cid, "/finance/accounting")
        if res is not None:
            return res

    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    bank_filter_id = parse_uuid(request.args.get("bank_account_id"))
    recon_filter = (request.args.get("recon_status") or "all").strip()
    statements = compute_financial_statements(cid, start_date=start_dt, end_date=end_dt)
    gstr1 = build_gstr1_summary(cid, start_date=start_dt, end_date=end_dt)
    accounts = db.session.query(Account).filter_by(company_id=cid, is_active=True).order_by(Account.code).all()
    acct_bal_map = {str(r["account"].id): r["net"] for r in statements["trial_balance"]}
    journals = db.session.query(JournalEntry).filter_by(company_id=cid).order_by(JournalEntry.entry_date.desc(), JournalEntry.created_at.desc()).limit(50).all()
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all()
    stmt_q = db.session.query(BankStatementLine).filter_by(company_id=cid)
    if bank_filter_id:
        stmt_q = stmt_q.filter(BankStatementLine.bank_account_id == bank_filter_id)
    if recon_filter == "unmatched":
        stmt_q = stmt_q.filter(BankStatementLine.reconciled.is_(False))
    elif recon_filter == "reconciled":
        stmt_q = stmt_q.filter(BankStatementLine.reconciled.is_(True))
    stmt_lines = stmt_q.order_by(BankStatementLine.txn_date.desc()).limit(50).all()
    expenses = db.session.query(Expense).filter_by(company_id=cid).order_by(Expense.expense_date.desc(), Expense.created_at.desc()).limit(50).all()
    projects = db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all()
    suppliers = db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all()

    return render_template(
        "finance/accounting.html",
        active_nav="accounting",
        page_title="Journals & Chart of Accounts",
        can_manage=can_manage,
        statements=statements,
        gstr1=gstr1,
        accounts=accounts,
        acct_bal_map=acct_bal_map,
        journals=journals,
        bank_accounts=bank_accounts,
        statement_lines=stmt_lines,
        expenses=expenses,
        projects=projects,
        suppliers=suppliers,
        account_types=ACCOUNT_TYPES,
        expense_categories=EXPENSE_CATEGORIES,
        payment_modes=PAYMENT_MODES,
        tds_sections=INVOICE_TDS_SECTIONS,
        start_date=start_dt.isoformat() if start_dt else "",
        end_date=end_dt.isoformat() if end_dt else "",
        bank_filter_id=str(bank_filter_id) if bank_filter_id else "",
        recon_filter=recon_filter,
        today_iso=date.today().isoformat(),
    )


@finance_bp.get("/api/finance/export/gstr1.json")
@any_permission_required(("finance:read", "finance:manage_accounting"))
def export_gstr1_json():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    return jsonify(build_gstr1_summary(cid, start_date=_opt_date(request.args.get("from")), end_date=_opt_date(request.args.get("to"))))


@finance_bp.get("/api/finance/export/gstr1.csv")
@any_permission_required(("finance:read", "finance:manage_accounting"))
def export_gstr1_csv():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    csv_text = build_gstr1_csv(cid, start_date=_opt_date(request.args.get("from")), end_date=_opt_date(request.args.get("to")))
    resp = Response(csv_text, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = 'attachment; filename="gstr1_export.csv"'
    return resp


@finance_bp.get("/api/finance/export/tally.xml")
@any_permission_required(("finance:read", "finance:manage_accounting"))
def export_tally_xml():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    xml_text = build_tally_xml(cid, g.workspace_ctx.company_name, start_date=_opt_date(request.args.get("from")), end_date=_opt_date(request.args.get("to")))
    resp = Response(xml_text, mimetype="application/xml; charset=utf-8")
    resp.headers["Content-Disposition"] = 'attachment; filename="tally_vouchers.xml"'
    return resp
