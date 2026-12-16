"""Quotations, Settings, Official PDF, and Public Proposal Sharing blueprint."""
from __future__ import annotations

import csv
import io
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from flask import Blueprint, Response, current_app, flash, g, jsonify, redirect, render_template, request
from sqlalchemy import or_

from ..constants import CHARGE_CATEGORIES, QUOTATION_STATUSES, QUOTATION_TAX_MODES
from ..db_utils import paginate_query, parse_page_arg, portable_atomic
from ..extensions import db
from ..models import (
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    CompanyProduct,
    Customer,
    Lead,
    Quotation,
    QuotationCustomCharge,
    QuotationCustomerResponse,
    QuotationLineItem,
    QuotationPdfDocument,
    QuotationShareEvent,
    QuotationShareLink,
    SalesOrder,
    SiteSurvey,
    SolarCalculation,
)
from ..security import AuthorizationError, any_permission_required, permission_required
from ..services.letterhead_svc import (
    amount_in_words_inr,
    get_letterhead_config,
    list_branding_presets,
    serialize_branding_preset,
)
from ..services.quote_svc import (
    QuotationServiceError,
    add_custom_charge,
    add_line_item,
    add_payment_milestone,
    build_official_pdf_snapshot,
    build_safe_pdf_filename,
    check_public_rate_limit,
    create_draft_quotation,
    create_quotation_revision,
    create_share_link,
    generate_and_store_official_pdf,
    get_visible_quotation_or_raise,
    hash_client_ip,
    read_verified_pdf_bytes,
    recalculate_quotation_totals,
    record_public_customer_response,
    remove_payment_milestone,
    render_official_quotation_pdf_bytes,
    resolve_active_share_link,
    sanitize_json_snapshot,
    transition_quotation_status,
    update_draft_quotation_header,
    update_quotation_company_branding,
    visible_quotations_query,
)
from ..validators import GSTIN_PATTERN, IFSC_PATTERN, PAN_PATTERN, PIN_CODE_PATTERN, parse_uuid

quotations_bp = Blueprint("quotations", __name__)


def _client_ip() -> str:
    xff = request.headers.get("X-Forwarded-For")
    return xff.split(",")[0].strip() if xff else (request.remote_addr or "0.0.0.0")


@quotations_bp.after_request
def apply_public_proposal_headers(response):
    path = request.path or ""
    if path.startswith("/proposal/") or path.startswith("/api/public/proposals/"):
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "private, no-store, max-age=0"
    return response


@quotations_bp.route("/settings/quotations", methods=["GET", "POST"])
@any_permission_required(("company:manage_settings", "finance:read", "quotations:read_all", "quotations:read_assigned"))
def quotation_settings():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_edit = ctx.has("company:manage_settings")
    can_view_bank = ctx.has_any(("company:manage_settings", "finance:read"))

    bp = db.session.get(CompanyBusinessProfile, cid)
    if not bp:
        with portable_atomic():
            bp = CompanyBusinessProfile(
                company_id=cid,
                legal_name=g.active_company.name,
                contact_email=g.active_company.contact_email,
                contact_phone=g.active_company.contact_phone,
                city=g.active_company.city,
                state=g.active_company.state,
            )
            db.session.add(bp)
    fp = db.session.get(CompanyFinancialProfile, cid) if can_view_bank else None
    if can_view_bank and not fp:
        with portable_atomic():
            fp = CompanyFinancialProfile(company_id=cid)
            db.session.add(fp)

    if request.method == "POST":
        if not can_edit:
            flash("Permission denied.", "danger")
            return redirect("/settings/quotations")
        target = request.form.get("form_target", "bp")
        try:
            with portable_atomic():
                if target == "bp":
                    gstin = (request.form.get("gstin") or "").strip().upper()
                    if gstin and not GSTIN_PATTERN.match(gstin):
                        raise QuotationServiceError("Enter a valid 15-character GSTIN.")
                    pin = (request.form.get("pin_code") or "").strip()
                    if pin and not PIN_CODE_PATTERN.match(pin):
                        raise QuotationServiceError("Enter a valid 6-digit PIN code.")
                    bp.legal_name = (request.form.get("legal_name") or g.active_company.name).strip()[:160]
                    bp.gstin = gstin or None
                    bp.registered_address = (request.form.get("registered_address") or "").strip()[:400] or None
                    bp.city = (request.form.get("city") or "").strip()[:80] or None
                    bp.state = (request.form.get("state") or "").strip()[:80] or None
                    bp.pin_code = pin or None
                    bp.contact_email = (request.form.get("contact_email") or "").strip() or None
                    bp.contact_phone = (request.form.get("contact_phone") or "").strip()[:20] or None
                    bp.signatory_name = (request.form.get("signatory_name") or "").strip()[:120] or None
                    bp.signatory_designation = (request.form.get("signatory_designation") or "").strip()[:120] or None
                    bp.quotation_prefix = ((request.form.get("quotation_prefix") or "QT").strip().upper())[:12]
                    bp.residential_terms_and_conditions = request.form.get("residential_terms_and_conditions") or ""
                    bp.commercial_terms_and_conditions = request.form.get("commercial_terms_and_conditions") or ""
                    bp.default_customer_notes = request.form.get("default_customer_notes") or ""
                    flash("Company business profile saved.", "success")
                elif target == "fp" and fp:
                    pan = (request.form.get("pan") or "").strip().upper()
                    if pan and not PAN_PATTERN.match(pan):
                        raise QuotationServiceError("Enter a valid 10-character PAN.")
                    ifsc = (request.form.get("bank_ifsc_code") or "").strip().upper()
                    if ifsc and not IFSC_PATTERN.match(ifsc):
                        raise QuotationServiceError("Enter a valid 11-character IFSC.")
                    fp.pan = pan or None
                    fp.bank_account_holder_name = (request.form.get("bank_account_holder_name") or "").strip() or None
                    fp.bank_name = (request.form.get("bank_name") or "").strip() or None
                    fp.bank_account_number = (request.form.get("bank_account_number") or "").replace(" ", "").strip() or None
                    fp.bank_ifsc_code = ifsc or None
                    fp.bank_branch = (request.form.get("bank_branch") or "").strip() or None
                    fp.updated_by_id = g.current_user.id
                    flash("Banking & PAN details saved.", "success")
            return redirect("/settings/quotations")
        except QuotationServiceError as exc:
            flash(str(exc), "danger")

    return render_template(
        "quotations/settings.html",
        active_nav="settings_quote",
        page_title="Quotation & Company Settings",
        bp=bp,
        fp=fp,
        can_edit=can_edit,
        can_view_bank=can_view_bank,
    )


@quotations_bp.get("/quotations")
@any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotations_list():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    base_q = visible_quotations_query(ctx, g.current_user)
    all_rows = base_q.all()

    ist_now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    month_quoted = Decimal("0.00")
    month_count = 0
    pending_total = Decimal("0.00")
    pending_count = 0
    pipeline_total = Decimal("0.00")
    pipeline_count = 0
    accepted_total = Decimal("0.00")
    accepted_count = 0

    for item in all_rows:
        gt = Decimal(str(item.grand_total_inr or 0))
        if item.created_at and item.created_at.year == ist_now.year and item.created_at.month == ist_now.month:
            month_quoted += gt
            month_count += 1
        if item.status in ("draft", "in_review"):
            pending_total += gt
            pending_count += 1
        elif item.status in ("approved", "sent"):
            pipeline_total += gt
            pipeline_count += 1
        elif item.status in ("accepted", "converted"):
            accepted_total += gt
            accepted_count += 1

    kpis = {
        "month_quoted": month_quoted,
        "month_count": month_count,
        "pending_total": pending_total,
        "pending_count": pending_count,
        "pipeline_total": pipeline_total,
        "pipeline_count": pipeline_count,
        "accepted_total": accepted_total,
        "accepted_count": accepted_count,
    }

    q = visible_quotations_query(ctx, g.current_user)
    status_f = (request.args.get("status") or "").strip()
    segment_f = (request.args.get("segment") or "").strip()
    search_f = (request.args.get("search") or "").strip()

    if status_f == "pending_group":
        q = q.filter(Quotation.status.in_(["draft", "in_review"]))
    elif status_f == "active_group":
        q = q.filter(Quotation.status.in_(["approved", "sent"]))
    elif status_f == "won_group":
        q = q.filter(Quotation.status.in_(["accepted", "converted"]))
    elif status_f:
        q = q.filter(Quotation.status == status_f)

    if segment_f in ("residential", "commercial", "industrial"):
        q = q.filter(Quotation.segment == segment_f)

    if search_f:
        like_pat = f"%{search_f}%"
        q = q.filter(
            or_(
                Quotation.quotation_number.ilike(like_pat),
                Quotation.customer_name.ilike(like_pat),
                Quotation.customer_phone.ilike(like_pat),
                Quotation.title.ilike(like_pat),
            )
        )

    if (request.args.get("export") or "").lower() == "csv":
        rows = q.all()
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "Quotation Number", "Revision", "Title", "Customer", "Phone",
                "Segment", "Capacity kW", "Taxable INR", "GST INR",
                "Grand Total INR", "Subsidy INR", "Net Payable INR", "Valid Until", "Status",
            ]
        )
        for r in rows:
            writer.writerow(
                [
                    r.quotation_number, f"R{r.revision_number}", r.title,
                    r.customer_name, r.customer_phone, r.segment,
                    r.system_capacity_kw, r.taxable_amount_inr, r.total_tax_inr,
                    r.grand_total_inr, r.subsidy_inr, r.net_customer_payable_inr,
                    r.valid_until.isoformat() if r.valid_until else "", r.status,
                ]
            )
        resp = Response(buf.getvalue(), mimetype="text/csv; charset=utf-8")
        resp.headers["Content-Disposition"] = 'attachment; filename="quotations_ledger.csv"'
        return resp

    pg = paginate_query(q, page=parse_page_arg(request.args.get("page")))
    return render_template(
        "quotations/list.html",
        active_nav="quotations",
        page_title="Quotation & Proposal Studio",
        quotations=pg.items,
        pagination=pg,
        kpis=kpis,
        statuses=QUOTATION_STATUSES,
        status_filter=status_f,
        segment_filter=segment_f,
        search_filter=search_f,
        can_draft=ctx.has("quotations:draft"),
    )


@quotations_bp.route("/quotations/new", methods=["GET", "POST"])
@permission_required("quotations:draft")
def quotation_create():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    prefill = {"segment": "commercial" if ctx.business_type == "commercial" else "residential", "tax_mode": "intra_state_cgst_sgst", "system_capacity_kw": "3.00", "subsidy_inr": "0.00"}

    lead_id = parse_uuid(request.args.get("lead_id"))
    survey_id = parse_uuid(request.args.get("survey_id"))
    calc_id = parse_uuid(request.args.get("calculation_id"))
    if survey_id:
        survey = db.session.query(SiteSurvey).filter_by(id=survey_id, company_id=cid).first()
        if survey:
            prefill["survey_id"] = str(survey.id)
            if survey.recommended_capacity_kw:
                prefill["system_capacity_kw"] = str(survey.recommended_capacity_kw)
            if not lead_id:
                lead_id = survey.lead_id
    if lead_id:
        lead = db.session.query(Lead).filter_by(id=lead_id, company_id=cid).first()
        if lead:
            prefill.update({"lead_id": str(lead.id), "segment": lead.requirement_type, "customer_name": lead.customer_name, "customer_phone": lead.phone, "customer_email": lead.email or "", "customer_address": ", ".join(p for p in (lead.address, lead.city, lead.state) if p), "customer_gstin": lead.gst_number, "title": f"{lead.customer_name} Solar Proposal"})
            if lead.expected_capacity_kw and not survey_id:
                prefill["system_capacity_kw"] = str(lead.expected_capacity_kw)
    prefill_items: list[dict] = []
    if calc_id:
        calc = db.session.query(SolarCalculation).filter_by(id=calc_id, company_id=cid).first()
        if calc:
            out = calc.outputs_snapshot or {}
            cb = out.get("costBreakdown") or {}
            sz = out.get("sizing") or {}
            sub_val = "0.00" if calc.segment in ("commercial", "industrial") else str(calc.subsidy_inr)
            prefill.update(
                {
                    "calculation_id": str(calc.id),
                    "segment": calc.segment,
                    "system_capacity_kw": str(sz.get("actualDcCapacityKwp") or calc.recommended_system_kw),
                    "subsidy_inr": sub_val,
                    "discount_inr": str(cb.get("discountInr") or "0.00"),
                }
            )
            if calc.lead_id and "lead_id" not in prefill:
                prefill["lead_id"] = str(calc.lead_id)
            if cb.get("baseProjectCostInr"):
                gst_p = float(cb.get("gstRatePct") or 8.9)
                margin_inr = float(cb.get("dealerMarginInr") or 0)
                prefill_items = [
                    {
                        "item_name": f"Solar PV Array ({sz.get('estimatedPanelCount', 0)} x {int(float(sz.get('panelWattageW') or 550))}Wp Modules = {sz.get('actualDcCapacityKwp', calc.recommended_system_kw)} kWp)",
                        "hsn_code": "85414300",
                        "unit_of_measure": "set",
                        "quantity": 1,
                        "unit_price_inr": round(float(cb.get("panelsCostInr") or 0), 2),
                        "gst_rate_pct": gst_p,
                    },
                    {
                        "item_name": f"Solar Inverter ({sz.get('estimatedInverterKw', 0)} kW AC)",
                        "hsn_code": "85044090",
                        "unit_of_measure": "unit",
                        "quantity": 1,
                        "unit_price_inr": round(float(cb.get("inverterCostInr") or 0), 2),
                        "gst_rate_pct": gst_p,
                    },
                    {
                        "item_name": "Mounting Structure, DC/AC Cables, Earthing & Protection (DCDB/ACDB/LA)",
                        "hsn_code": "73089090",
                        "unit_of_measure": "lot",
                        "quantity": 1,
                        "unit_price_inr": round(float(cb.get("structureCostInr") or 0) + float(cb.get("bosCablesProtectionCostInr") or 0), 2),
                        "gst_rate_pct": gst_p,
                    },
                    {
                        "item_name": "Engineering, Installation, Net-Metering Coordination & Commissioning",
                        "hsn_code": "995461",
                        "unit_of_measure": "lot",
                        "quantity": 1,
                        "unit_price_inr": round(float(cb.get("installationTransportCostInr") or 0) + float(cb.get("otherExpensesInr") or 0) + margin_inr, 2),
                        "gst_rate_pct": gst_p,
                    },
                ]

    error = None
    if request.method == "POST":
        try:
            data = request.form.to_dict()
            raw_valid = (data.get("valid_until") or "").strip()
            data["valid_until"] = date.fromisoformat(raw_valid) if raw_valid else None
            q = create_draft_quotation(
                ctx=ctx,
                actor=g.current_user,
                data=data,
                submission_token=request.form.get("submission_token"),
            )
            # Optional inline Line Items JSON from New Quotation Studio
            raw_items = (request.form.get("line_items_json") or "").strip()
            if raw_items:
                try:
                    parsed_items = json.loads(raw_items)
                except ValueError:
                    parsed_items = []
                if isinstance(parsed_items, list):
                    for item in parsed_items:
                        if not isinstance(item, dict):
                            continue
                        nm = str(item.get("item_name") or "").strip()
                        qty = Decimal(str(item.get("quantity") or "0"))
                        rate = Decimal(str(item.get("unit_price_inr") or "0"))
                        if nm and qty > 0 and rate >= 0:
                            cp_id = parse_uuid(item.get("company_product_id"))
                            cp_obj = db.session.query(CompanyProduct).filter_by(id=cp_id, company_id=cid).first() if cp_id else None
                            add_line_item(
                                ctx=ctx,
                                quotation=q,
                                company_product=cp_obj,
                                item_name=nm,
                                description=str(item.get("description") or ""),
                                hsn_code=str(item.get("hsn_code") or ""),
                                unit_of_measure=str(item.get("unit_of_measure") or "piece"),
                                quantity=qty,
                                unit_price_inr=rate,
                                gst_rate_pct=Decimal(str(item.get("gst_rate_pct") or "12")),
                            )
            if any(data.get(k) for k in ("discount_inr", "customer_notes", "terms_and_conditions")):
                update_draft_quotation_header(ctx=ctx, quotation=q, data=data)
            if data.get("branding_edited") == "1" or (request.files.get("logo_file") and request.files["logo_file"].filename):
                update_quotation_company_branding(
                    ctx=ctx,
                    quotation=q,
                    data=data,
                    logo_file=request.files.get("logo_file"),
                    save_as_company_default=False,
                )
            flash(f"Draft quotation {q.quotation_number} created.", "success")
            return redirect(f"/quotations/{q.id}")
        except (AuthorizationError, QuotationServiceError, ValueError) as exc:
            error = str(exc)

    leads = db.session.query(Lead).filter_by(company_id=cid).limit(50).all()
    return render_template(
        "quotations/new.html",
        active_nav="quotations",
        page_title="New Quotation Studio",
        prefill=prefill,
        error=error,
        tax_modes=QUOTATION_TAX_MODES,
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        leads=leads,
        leads_data=[
            {
                "id": str(l.id),
                "name": l.customer_name,
                "phone": l.phone or "",
                "email": l.email or "",
                "gstin": l.gst_number or "",
                "segment": l.requirement_type or "residential",
                "capacity": str(l.expected_capacity_kw or "3.00"),
                "address": ", ".join(p for p in (l.address, l.city, l.state) if p),
            }
            for l in leads
        ],
        surveys=db.session.query(SiteSurvey).filter_by(company_id=cid).order_by(SiteSurvey.created_at.desc()).limit(50).all(),
        calculations=db.session.query(SolarCalculation).filter_by(company_id=cid).order_by(SolarCalculation.created_at.desc()).limit(30).all(),
        prefill_items=prefill_items,
        letterhead_config=get_letterhead_config(cid),
        presets_data=[serialize_branding_preset(p) for p in list_branding_presets(cid)],
        submission_token=str(uuid.uuid4()),
    )


@quotations_bp.route("/quotations/<quotation_id>", methods=["GET", "POST"])
@any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotation_detail(quotation_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    try:
        q = get_visible_quotation_or_raise(ctx, g.current_user, quotation_id)
    except QuotationServiceError as exc:
        flash(str(exc), "danger")
        return redirect("/quotations")

    new_share_url = None
    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "add_line_item":
                pid = parse_uuid(request.form.get("company_product"))
                prod = db.session.query(CompanyProduct).filter_by(id=pid, company_id=cid).first() if pid else None
                add_line_item(
                    ctx=ctx,
                    quotation=q,
                    company_product=prod,
                    item_name=request.form.get("item_name") or "",
                    description=request.form.get("description") or "",
                    hsn_code=request.form.get("hsn_code") or "",
                    unit_of_measure=request.form.get("unit_of_measure") or "piece",
                    quantity=Decimal(request.form.get("quantity") or "1"),
                    unit_price_inr=Decimal(request.form.get("unit_price_inr") or "0"),
                    gst_rate_pct=Decimal(request.form.get("gst_rate_pct") or "12"),
                )
                flash("Line item added.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "remove_line_item":
                if not ctx.has("quotations:draft") or q.status not in ("draft", "in_review"):
                    raise QuotationServiceError("Cannot modify line items in this status.")
                with portable_atomic():
                    db.session.query(QuotationLineItem).filter_by(id=parse_uuid(request.form.get("item_id")), quotation_id=q.id, company_id=cid).delete()
                    recalculate_quotation_totals(q)
                flash("Line item removed.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "add_charge":
                add_custom_charge(
                    ctx=ctx,
                    quotation=q,
                    category=request.form.get("category") or "installation",
                    label=request.form.get("label") or "",
                    amount_inr=Decimal(request.form.get("amount_inr") or "0"),
                    gst_rate_pct=Decimal(request.form.get("gst_rate_pct") or "18"),
                )
                flash("Additional charge added.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "remove_charge":
                if not ctx.has("quotations:draft") or q.status not in ("draft", "in_review"):
                    raise QuotationServiceError("Cannot modify charges in this status.")
                with portable_atomic():
                    db.session.query(QuotationCustomCharge).filter_by(id=parse_uuid(request.form.get("charge_id")), quotation_id=q.id, company_id=cid).delete()
                    recalculate_quotation_totals(q)
                flash("Charge removed.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "update_branding":
                update_quotation_company_branding(
                    ctx=ctx,
                    quotation=q,
                    data={
                        **request.form.to_dict(),
                        "clear_logo": request.form.get("clear_logo") == "on",
                    },
                    logo_file=request.files.get("logo_file"),
                    save_as_company_default=request.form.get("save_as_company_default") == "on",
                )
                flash("Company logo and quotation branding updated.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "update_header":
                raw_valid = (request.form.get("valid_until") or "").strip()
                header_data = request.form.to_dict()
                header_data["valid_until"] = date.fromisoformat(raw_valid) if raw_valid else None
                update_draft_quotation_header(ctx=ctx, quotation=q, data=header_data)
                flash("Quotation details updated.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "add_milestone":
                add_payment_milestone(
                    ctx=ctx,
                    quotation=q,
                    label=request.form.get("label") or "",
                    percentage=Decimal(request.form.get("percentage") or "0"),
                )
                flash("Payment milestone added.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "remove_milestone":
                remove_payment_milestone(ctx=ctx, quotation=q, milestone_id=request.form.get("milestone_id") or "")
                flash("Payment milestone removed.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "transition":
                transition_quotation_status(
                    ctx=ctx,
                    actor=g.current_user,
                    quotation=q,
                    target_status=request.form.get("target_status") or "",
                    submission_token=request.form.get("submission_token"),
                )
                flash(f"Quotation moved to {q.status}.", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "create_revision":
                rev_q = create_quotation_revision(ctx=ctx, actor=g.current_user, quotation=q)
                flash(f"Revision {rev_q.quotation_number} R{rev_q.revision_number} created.", "success")
                return redirect(f"/quotations/{rev_q.id}")

            if action == "generate_pdf":
                doc, reused = generate_and_store_official_pdf(
                    ctx=ctx,
                    actor=g.current_user,
                    quotation=q,
                    submission_token=request.form.get("submission_token"),
                )
                flash("Official PDF is up to date." if reused else f"Official PDF generated ({doc.file_size_bytes} bytes).", "success")
                return redirect(f"/quotations/{q.id}")

            if action == "create_share_link":
                _, raw_tok = create_share_link(ctx=ctx, actor=g.current_user, quotation=q, expires_in_days=int(request.form.get("expires_in_days") or 15))
                new_share_url = f"{current_app.config['APP_BASE_URL']}/proposal/{raw_tok}"
                flash("Proposal share link created.", "success")

            if action == "revoke_share_link":
                if not ctx.has("quotations:send"):
                    raise AuthorizationError("Missing quotations:send permission.")
                with portable_atomic():
                    link = db.session.query(QuotationShareLink).filter_by(id=parse_uuid(request.form.get("link_id")), quotation_id=q.id, company_id=cid).first()
                    if link:
                        link.revoked_at = datetime.now(timezone.utc)
                flash("Share link revoked.", "info")
                return redirect(f"/quotations/{q.id}")

            if action == "create_sales_order":
                from ..services.sales_ext_svc import SalesExtError, create_sales_order

                cust = db.session.query(Customer).filter_by(company_id=cid, lead_id=q.lead_id).first() if q.lead_id else None
                so = create_sales_order(ctx=ctx, actor=g.current_user, customer=cust, quotation=q)
                flash(f"Sales Order {so.so_number} created.", "success")
                return redirect("/sales/orders")

            if action == "create_invoice":
                from ..services.finance_svc import FinanceServiceError, create_studio_invoice

                cust = db.session.query(Customer).filter_by(company_id=cid, lead_id=q.lead_id).first() if q.lead_id else None
                q_lines = [
                    {
                        "company_product_id": str(li.company_product_id) if li.company_product_id else None,
                        "description": li.item_name,
                        "hsn_code": li.hsn_code or "854143",
                        "uom": li.unit_of_measure or "unit",
                        "qty": float(li.quantity),
                        "rate": float(li.unit_price_inr),
                    }
                    for li in q.line_items
                ] or [{"description": q.title, "qty": 1, "rate": float(q.grand_total_inr or 0)}]
                inv = create_studio_invoice(
                    ctx=ctx,
                    actor=g.current_user,
                    data={
                        "doc_type": "invoice",
                        "status": "draft",
                        "quotation_id": str(q.id),
                        "customer_id": str(cust.id) if cust else None,
                        "gst_rate_pct": float(q.line_items[0].gst_rate_pct) if q.line_items else 12,
                        "line_items": q_lines,
                        "client_snapshot": {
                            "name": q.customer_name,
                            "phone": q.customer_phone or "9999999999",
                            "email": q.customer_email or "",
                            "gstin": q.customer_gstin or "",
                            "address": q.customer_address or "",
                        },
                    },
                )
                flash(f"Draft Invoice {inv.invoice_number} created from {q.quotation_number}.", "success")
                return redirect(f"/finance/invoices?edit={inv.id}")
        except (AuthorizationError, QuotationServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    revisions = (
        db.session.query(Quotation)
        .filter_by(company_id=cid, quotation_number=q.quotation_number)
        .order_by(Quotation.revision_number.asc())
        .all()
    )
    share_events = (
        db.session.query(QuotationShareEvent)
        .filter_by(company_id=cid, quotation_id=q.id)
        .order_by(QuotationShareEvent.created_at.desc())
        .limit(20)
        .all()
    )
    customer_responses = (
        db.session.query(QuotationCustomerResponse)
        .filter_by(company_id=cid, quotation_id=q.id)
        .order_by(QuotationCustomerResponse.created_at.desc())
        .all()
    )
    linked_orders = db.session.query(SalesOrder).filter_by(company_id=cid, quotation_id=q.id).all()
    linked_calc = db.session.get(SolarCalculation, q.calculation_id) if q.calculation_id else None

    return render_template(
        "quotations/detail.html",
        active_nav="quotations",
        page_title=f"Quotation Studio - {q.quotation_number} R{q.revision_number}",
        quotation=q,
        revisions=revisions,
        share_events=share_events,
        customer_responses=customer_responses,
        linked_orders=linked_orders,
        linked_calc=linked_calc,
        linked_calc_out=(linked_calc.outputs_snapshot if linked_calc else None),
        tax_modes=QUOTATION_TAX_MODES,
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        charge_categories=CHARGE_CATEGORIES,
        letterhead_config=get_letterhead_config(cid),
        presets_data=[serialize_branding_preset(p) for p in list_branding_presets(cid)],
        amount_in_words=amount_in_words_inr(q.net_customer_payable_inr or 0),
        new_share_url=new_share_url,
        can_draft=ctx.has("quotations:draft"),
        can_approve=ctx.has("quotations:approve"),
        can_send=ctx.has("quotations:send"),
        can_manage_settings=ctx.has("company:manage_settings"),
        can_convert=ctx.has("projects:manage") and q.status == "accepted",
        submission_token=str(uuid.uuid4()),
    )


@quotations_bp.post("/api/quotations/preview-pdf")
@any_permission_required(("quotations:draft", "quotations:read_all", "quotations:read_assigned"))
def quotation_preview_pdf():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    data = request.get_json(silent=True) or {}
    lh = get_letterhead_config(cid)

    comp = sanitize_json_snapshot(
        {
            "legalName": data.get("legal_name") or lh.get("legal_name") or ctx.company_name,
            "gstin": data.get("gstin") or lh.get("gstin") or "",
            "registeredAddress": data.get("address") or lh.get("address") or "",
            "contactEmail": data.get("contact_email") or lh.get("email") or "",
            "contactPhone": data.get("contact_phone") or lh.get("phone") or "",
            "signatoryName": data.get("signatory_name") or lh.get("signatory_name") or "Authorized Signatory",
            "signatoryDesignation": data.get("signatory_designation") or lh.get("signatory_designation") or "Signatory",
            "logoUrl": data.get("logo_url") or lh.get("logo_url") or "",
            "primaryColor": data.get("primary_color") or lh.get("accent_color") or "#0085fe",
            "secondaryColor": lh.get("secondary_color") or "#1b2432",
            "footerTagline": lh.get("footer_tagline") or "PEOPLE | NETWORKS | POSSIBILITIES",
            "watermarkUrl": lh.get("watermark_url") or data.get("logo_url") or lh.get("logo_url") or "",
            "watermarkEnabled": lh.get("watermark_enabled", True),
            "watermarkOpacity": lh.get("watermark_opacity", 0.08),
            "watermarkDiameter": lh.get("watermark_diameter", 320),
        }
    )

    items_out = []
    sub_total = Decimal("0.00")
    raw_tax = Decimal("0.00")
    for raw in data.get("line_items") or []:
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("item_name") or "Solar Equipment").strip()[:160]
        try:
            qty = max(Decimal("0.00"), Decimal(str(raw.get("quantity") or "1")))
            rate = max(Decimal("0.00"), Decimal(str(raw.get("unit_price_inr") or "0")))
            gp = max(Decimal("0.00"), Decimal(str(raw.get("gst_rate_pct") or "12")))
        except Exception:
            continue
        base = (qty * rate).quantize(Decimal("0.01"))
        tx = (base * gp / Decimal("100")).quantize(Decimal("0.01"))
        sub_total += base
        raw_tax += tx
        items_out.append(
            {
                "item_name": name,
                "hsn_code": str(raw.get("hsn_code") or "-"),
                "quantity": str(qty),
                "unit_price_inr": str(rate.quantize(Decimal("0.01"))),
                "gst_rate_pct": str(gp),
                "line_total_inr": str((base + tx).quantize(Decimal("0.01"))),
            }
        )

    try:
        disc = min(sub_total, max(Decimal("0.00"), Decimal(str(data.get("discount_inr") or "0"))))
    except Exception:
        disc = Decimal("0.00")
    taxable = max(Decimal("0.00"), sub_total - disc)
    eff_tax = (raw_tax * (taxable / sub_total)).quantize(Decimal("0.01")) if sub_total > 0 and disc > 0 else raw_tax
    tax_mode = str(data.get("tax_mode") or "intra_state_cgst_sgst")
    cgst = Decimal("0.00") if tax_mode == "inter_state_igst" else (eff_tax / Decimal("2")).quantize(Decimal("0.01"))
    sgst = Decimal("0.00") if tax_mode == "inter_state_igst" else (eff_tax - cgst)
    igst = eff_tax if tax_mode == "inter_state_igst" else Decimal("0.00")
    grand = taxable + eff_tax
    try:
        subsidy = min(grand, max(Decimal("0.00"), Decimal(str(data.get("subsidy_inr") or "0"))))
    except Exception:
        subsidy = Decimal("0.00")
    net_pay = max(Decimal("0.00"), grand - subsidy)

    snapshot = {
        "quotationNumber": str(data.get("quotation_number") or "QT-DRAFT"),
        "revisionNumber": int(data.get("revision_number") or 1),
        "segment": str(data.get("segment") or "residential"),
        "taxMode": tax_mode,
        "title": str(data.get("title") or "Solar Rooftop Proposal"),
        "validUntil": str(data.get("valid_until") or "") or None,
        "systemCapacityKw": str(data.get("system_capacity_kw") or "3.00"),
        "customer": {
            "name": str(data.get("customer_name") or "Customer"),
            "phone": str(data.get("customer_phone") or ""),
            "email": str(data.get("customer_email") or ""),
            "address": str(data.get("customer_address") or ""),
            "gstin": str(data.get("customer_gstin") or ""),
        },
        "company": comp,
        "financials": {
            "subtotalInr": f"{sub_total:.2f}",
            "discountInr": f"{disc:.2f}",
            "taxableAmountInr": f"{taxable:.2f}",
            "cgstInr": f"{cgst:.2f}",
            "sgstInr": f"{sgst:.2f}",
            "igstInr": f"{igst:.2f}",
            "totalTaxInr": f"{eff_tax:.2f}",
            "grandTotalInr": f"{grand:.2f}",
            "subsidyInr": f"{subsidy:.2f}",
            "netCustomerPayableInr": f"{net_pay:.2f}",
        },
        "lineItems": items_out,
        "customCharges": [],
        "paymentMilestones": [],
        "customerNotes": str(data.get("customer_notes") or ""),
        "termsAndConditions": str(data.get("terms_and_conditions") or ""),
    }
    pdf_bytes = render_official_quotation_pdf_bytes(snapshot)
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = 'attachment; filename="quotation_preview.pdf"'
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@quotations_bp.get("/api/quotations/<quotation_id>/pdf")
@any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotation_pdf_download(quotation_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    try:
        q = get_visible_quotation_or_raise(ctx, g.current_user, quotation_id)
    except QuotationServiceError as exc:
        return jsonify({"error": str(exc)}), 404
    if request.args.get("preview") == "1":
        snap = build_official_pdf_snapshot(q)
        data = render_official_quotation_pdf_bytes(snap)
        resp = Response(data, mimetype="application/pdf")
        resp.headers["Content-Disposition"] = f'inline; filename="{build_safe_pdf_filename(q.quotation_number, q.revision_number)}"'
        resp.headers["Cache-Control"] = "private, no-store, max-age=0"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        return resp
    if q.status not in ("approved", "sent", "accepted", "converted"):
        return jsonify({"error": "Official PDFs require an approved quotation."}), 403
    doc_id = parse_uuid(request.args.get("doc_id"))
    if doc_id:
        doc = db.session.query(QuotationPdfDocument).filter_by(id=doc_id, quotation_id=q.id, company_id=cid).first()
    else:
        doc = db.session.query(QuotationPdfDocument).filter_by(quotation_id=q.id, company_id=cid, is_current=True).first()
    if not doc:
        return jsonify({"error": "No official PDF found."}), 404
    try:
        data = read_verified_pdf_bytes(doc, ctx.company_id)
    except QuotationServiceError as exc:
        return jsonify({"error": str(exc)}), 409

    disp = "attachment" if request.args.get("download") == "1" else "inline"
    resp = Response(data, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'{disp}; filename="{build_safe_pdf_filename(q.quotation_number, doc.revision_number)}"'
    resp.headers["Cache-Control"] = "private, no-store, max-age=0"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    return resp


@quotations_bp.get("/proposal/<token>")
def public_proposal_page(token: str):
    ip_h = hash_client_ip(_client_ip())
    if not check_public_rate_limit(scope_key=f"view:{ip_h}", max_requests=60, window_seconds=60):
        return render_template("quotations/public_unavailable.html", reason="Too many requests."), 429
    link = resolve_active_share_link(token)
    if not link:
        return render_template("quotations/public_unavailable.html", reason="This proposal link is invalid, expired, or revoked."), 404

    with portable_atomic():
        db.session.add(QuotationShareEvent(company_id=link.company_id, quotation_id=link.quotation_id, share_link_id=link.id, event_type="viewed", ip_hash=ip_h, user_agent=(request.headers.get("User-Agent") or "")[:300]))

    snapshot = build_official_pdf_snapshot(link.quotation)
    has_pdf = db.session.query(QuotationPdfDocument).filter_by(company_id=link.company_id, quotation_id=link.quotation_id, is_current=True).first() is not None
    return render_template("quotations/public_proposal.html", token=token, quotation=link.quotation, snapshot=snapshot, has_pdf=has_pdf)


@quotations_bp.get("/api/public/proposals/<token>/pdf")
def public_proposal_pdf(token: str):
    ip_h = hash_client_ip(_client_ip())
    if not check_public_rate_limit(scope_key=f"pdf:{ip_h}", max_requests=30, window_seconds=60):
        return jsonify({"error": "Rate limit exceeded."}), 429
    link = resolve_active_share_link(token)
    if not link:
        return jsonify({"error": "Invalid or expired proposal link."}), 404
    doc = db.session.query(QuotationPdfDocument).filter_by(company_id=link.company_id, quotation_id=link.quotation_id, is_current=True).first()
    if not doc:
        return jsonify({"error": "Official PDF not generated yet."}), 404
    try:
        data = read_verified_pdf_bytes(doc, str(link.company_id))
    except QuotationServiceError as exc:
        return jsonify({"error": str(exc)}), 500
    with portable_atomic():
        db.session.add(QuotationShareEvent(company_id=link.company_id, quotation_id=link.quotation_id, share_link_id=link.id, event_type="pdf_downloaded", ip_hash=ip_h, user_agent=(request.headers.get("User-Agent") or "")[:300]))
    resp = Response(data, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="{build_safe_pdf_filename(link.quotation.quotation_number, doc.revision_number)}"'
    return resp


@quotations_bp.post("/api/public/proposals/<token>/respond")
def public_proposal_respond(token: str):
    ip_h = hash_client_ip(_client_ip())
    if not check_public_rate_limit(scope_key=f"respond:{ip_h}:{token[:12]}", max_requests=10, window_seconds=60):
        return jsonify({"error": "Too many responses."}), 429
    if request.content_length and request.content_length > 16 * 1024:
        return jsonify({"error": "Payload exceeds 16 KB limit."}), 413
    link = resolve_active_share_link(token)
    if not link:
        return jsonify({"error": "Invalid or expired proposal link."}), 404
    try:
        payload = json.loads(request.get_data(as_text=True) or "{}")
    except json.JSONDecodeError:
        return jsonify({"error": "Invalid JSON body."}), 400
    try:
        resp_obj = record_public_customer_response(
            link=link,
            response_type=str(payload.get("responseType") or ""),
            responder_name=str(payload.get("responderName") or ""),
            responder_comment=str(payload.get("responderComment") or ""),
            ip_hash=ip_h,
            user_agent=request.headers.get("User-Agent") or "",
        )
    except QuotationServiceError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"status": "ok", "responseType": resp_obj.response_type, "quotationStatus": link.quotation.status})
