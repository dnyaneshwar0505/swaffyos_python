"""Quotation Settings, Quotation Builder/Detail, Official PDF, and Public Proposal views."""
from __future__ import annotations

import json
from decimal import Decimal

from django.conf import settings
from django.contrib import messages
from django.db.models import Q
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST

from apps.calculator.models import SolarCalculation
from apps.catalog.models import CompanyProduct
from apps.core.decorators import (
    workspace_any_permission_required,
    workspace_permission_required,
)
from apps.core.permissions import AuthorizationError
from apps.crm.models import Lead

from .engine import build_official_pdf_snapshot, recalculate_quotation_totals
from .forms import (
    CompanyBusinessProfileForm,
    CompanyFinancialProfileForm,
    QuotationCreateForm,
    QuotationCustomChargeForm,
)
from .models import (
    QUOTATION_STATUSES,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    Quotation,
    QuotationCustomCharge,
    QuotationLineItem,
    QuotationPdfDocument,
    QuotationShareEvent,
    QuotationShareLink,
)
from .services import (
    QuotationServiceError,
    add_custom_charge,
    add_line_item,
    build_safe_pdf_filename,
    check_public_rate_limit,
    create_draft_quotation,
    create_share_link,
    generate_and_store_official_pdf,
    hash_client_ip,
    read_verified_pdf_bytes,
    record_public_customer_response,
    resolve_active_share_link,
    transition_quotation_status,
)


def _client_ip(request: HttpRequest) -> str:
    xff = request.META.get("HTTP_X_FORWARDED_FOR")
    if xff:
        return xff.split(",")[0].strip()
    return request.META.get("REMOTE_ADDR", "0.0.0.0")


@workspace_any_permission_required(
    ("company:manage_settings", "finance:read", "quotations:read_all", "quotations:read_assigned")
)
def quotation_settings_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    can_edit_profile = ctx.has("company:manage_settings")
    can_view_bank = ctx.has_any(("company:manage_settings", "finance:read"))

    bp, _ = CompanyBusinessProfile.objects.get_or_create(
        company_id=ctx.company_id,
        defaults={
            "legal_name": request.active_company.name,
            "contact_email": request.active_company.contact_email,
            "contact_phone": request.active_company.contact_phone,
            "city": request.active_company.city,
            "state": request.active_company.state,
        },
    )
    fp = (
        CompanyFinancialProfile.objects.get_or_create(company_id=ctx.company_id)[0]
        if can_view_bank
        else None
    )

    bp_form = CompanyBusinessProfileForm(request.POST or None, instance=bp, prefix="bp")
    fp_form = (
        CompanyFinancialProfileForm(request.POST or None, instance=fp, prefix="fp")
        if fp is not None
        else None
    )

    if request.method == "POST":
        if not can_edit_profile:
            messages.error(request, "You do not have permission to modify quotation settings.")
            return redirect("/settings/quotations/")
        form_target = request.POST.get("form_target", "bp")
        if form_target == "bp" and bp_form.is_valid():
            bp_form.save()
            messages.success(request, "Company quotation profile saved.")
            return redirect("/settings/quotations/")
        if form_target == "fp" and fp_form is not None and fp_form.is_valid():
            obj = fp_form.save(commit=False)
            obj.updated_by = request.user
            obj.save()
            messages.success(request, "Banking & PAN details saved.")
            return redirect("/settings/quotations/")

    return render(
        request,
        "quotations/settings.html",
        {
            "active_nav": "settings",
            "page_title": "Quotation & Company Settings",
            "bp_form": bp_form,
            "fp_form": fp_form,
            "can_edit": can_edit_profile,
            "can_view_bank": can_view_bank,
        },
    )


@workspace_any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotations_list_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    qs = Quotation.objects.filter(company_id=ctx.company_id).select_related("lead", "created_by")
    if not ctx.has("quotations:read_all"):
        qs = qs.filter(Q(created_by=request.user) | Q(lead__assigned_to=request.user))

    status_filter = (request.GET.get("status") or "").strip()
    if status_filter:
        qs = qs.filter(status=status_filter)

    return render(
        request,
        "quotations/list.html",
        {
            "active_nav": "quotations",
            "page_title": "Quotations",
            "quotations": qs[:100],
            "statuses": QUOTATION_STATUSES,
            "status_filter": status_filter,
            "can_draft": ctx.has("quotations:draft"),
        },
    )


@workspace_permission_required("quotations:draft")
def quotation_create_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    initial: dict[str, object] = {
        "segment": "commercial" if ctx.business_type == "commercial" else "residential",
        "tax_mode": "intra_state_cgst_sgst",
    }
    lead_id = (request.GET.get("lead_id") or "").strip()
    calc_id = (request.GET.get("calculation_id") or "").strip()

    if lead_id:
        lead = Lead.objects.filter(company_id=ctx.company_id, id=lead_id).first()
        if lead:
            initial["lead"] = lead.id
            initial["segment"] = lead.requirement_type
            initial["customer_name"] = lead.customer_name
            initial["customer_phone"] = lead.phone
            initial["customer_email"] = lead.email or ""
            initial["customer_address"] = ", ".join(p for p in (lead.address, lead.city, lead.state) if p)
            initial["customer_gstin"] = lead.gst_number
            initial["title"] = f"{lead.customer_name} Solar Proposal"
            if lead.expected_capacity_kw:
                initial["system_capacity_kw"] = lead.expected_capacity_kw

    if calc_id:
        calc = SolarCalculation.objects.filter(company_id=ctx.company_id, id=calc_id).first()
        if calc:
            initial["calculation"] = calc.id
            initial["segment"] = calc.segment
            initial["system_capacity_kw"] = calc.recommended_system_kw
            initial["subsidy_inr"] = calc.subsidy_inr
            if calc.lead_id and "lead" not in initial:
                initial["lead"] = calc.lead_id

    form = QuotationCreateForm(request.POST or None, initial=initial, company_id=ctx.company_id)
    if request.method == "POST" and form.is_valid():
        try:
            quotation = create_draft_quotation(ctx=ctx, actor=request.user, data=form.cleaned_data)
            messages.success(request, f"Draft quotation {quotation.quotation_number} created.")
            return redirect(f"/quotations/{quotation.id}/")
        except (AuthorizationError, QuotationServiceError) as exc:
            form.add_error(None, str(exc))

    return render(
        request,
        "quotations/new.html",
        {
            "active_nav": "quotations",
            "page_title": "New Quotation",
            "form": form,
        },
    )


@workspace_any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotation_detail_view(request: HttpRequest, quotation_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    quotation = get_object_or_404(Quotation, id=quotation_id, company_id=ctx.company_id)
    if (
        not ctx.has("quotations:read_all")
        and quotation.created_by_id != request.user.id
        and (not quotation.lead or quotation.lead.assigned_to_id != request.user.id)
    ):
        return render(request, "core/forbidden.html", {"message": "Access denied."}, status=403)

    charge_form = QuotationCustomChargeForm()
    new_share_url: str | None = None

    if request.method == "POST":
        action = request.POST.get("action", "")
        try:
            if action == "add_line_item":
                prod_id = (request.POST.get("company_product") or "").strip()
                product = (
                    CompanyProduct.objects.filter(company_id=ctx.company_id, id=prod_id).first()
                    if prod_id
                    else None
                )
                add_line_item(
                    ctx=ctx,
                    quotation=quotation,
                    company_product=product,
                    item_name=request.POST.get("item_name", ""),
                    description=request.POST.get("description", ""),
                    hsn_code=request.POST.get("hsn_code", ""),
                    unit_of_measure=request.POST.get("unit_of_measure", "piece"),
                    quantity=Decimal(request.POST.get("quantity") or "1"),
                    unit_price_inr=Decimal(request.POST.get("unit_price_inr") or "0"),
                    gst_rate_pct=Decimal(request.POST.get("gst_rate_pct") or "0"),
                )
                messages.success(request, "Line item added.")
                return redirect(f"/quotations/{quotation.id}/")

            if action == "remove_line_item":
                ctx_guard = ctx.has("quotations:draft")
                if not ctx_guard or quotation.status not in ("draft", "in_review"):
                    raise QuotationServiceError("Cannot modify line items in this state.")
                QuotationLineItem.objects.filter(
                    id=request.POST.get("item_id"), quotation=quotation, company_id=ctx.company_id
                ).delete()
                recalculate_quotation_totals(quotation)
                messages.success(request, "Line item removed.")
                return redirect(f"/quotations/{quotation.id}/")

            if action == "add_charge":
                charge_form = QuotationCustomChargeForm(request.POST)
                if charge_form.is_valid():
                    add_custom_charge(
                        ctx=ctx,
                        quotation=quotation,
                        category=charge_form.cleaned_data["category"],
                        label=charge_form.cleaned_data["label"],
                        amount_inr=charge_form.cleaned_data["amount_inr"],
                        gst_rate_pct=charge_form.cleaned_data["gst_rate_pct"],
                    )
                    messages.success(request, "Additional charge added.")
                    return redirect(f"/quotations/{quotation.id}/")

            if action == "remove_charge":
                if not ctx.has("quotations:draft") or quotation.status not in ("draft", "in_review"):
                    raise QuotationServiceError("Cannot modify charges in this state.")
                QuotationCustomCharge.objects.filter(
                    id=request.POST.get("charge_id"), quotation=quotation, company_id=ctx.company_id
                ).delete()
                recalculate_quotation_totals(quotation)
                messages.success(request, "Charge removed.")
                return redirect(f"/quotations/{quotation.id}/")

            if action == "transition":
                target = request.POST.get("target_status", "")
                transition_quotation_status(
                    ctx=ctx, actor=request.user, quotation=quotation, target_status=target
                )
                messages.success(request, f"Quotation status updated to {target}.")
                return redirect(f"/quotations/{quotation.id}/")

            if action == "generate_pdf":
                doc, reused = generate_and_store_official_pdf(
                    ctx=ctx, actor=request.user, quotation=quotation
                )
                messages.success(
                    request,
                    "Official PDF is already up to date." if reused else f"Official PDF generated ({doc.file_size_bytes} bytes).",
                )
                return redirect(f"/quotations/{quotation.id}/")

            if action == "create_share_link":
                days = int(request.POST.get("expires_in_days") or 15)
                _, raw_token = create_share_link(
                    ctx=ctx, actor=request.user, quotation=quotation, expires_in_days=days
                )
                new_share_url = f"{settings.APP_BASE_URL}/proposal/{raw_token}/"
                messages.success(request, "Customer proposal share link created (copy it now).")

            if action == "revoke_share_link":
                if not ctx.has("quotations:send"):
                    raise AuthorizationError("Missing permission quotations:send.")
                QuotationShareLink.objects.filter(
                    id=request.POST.get("link_id"), quotation=quotation, company_id=ctx.company_id
                ).update(revoked_at=timezone.now())
                messages.info(request, "Share link revoked.")
                return redirect(f"/quotations/{quotation.id}/")
        except (AuthorizationError, QuotationServiceError, ValueError) as exc:
            messages.error(request, str(exc))

    products = CompanyProduct.objects.filter(company_id=ctx.company_id, is_active=True).order_by("name")
    pdf_docs = quotation.pdf_documents.all()[:10]
    share_links = quotation.share_links.all()[:10]
    responses = quotation.customer_responses.all()[:10]

    return render(
        request,
        "quotations/detail.html",
        {
            "active_nav": "quotations",
            "page_title": f"{quotation.quotation_number} R{quotation.revision_number}",
            "quotation": quotation,
            "line_items": quotation.line_items.all(),
            "custom_charges": quotation.custom_charges.all(),
            "products": products,
            "charge_form": charge_form,
            "pdf_docs": pdf_docs,
            "share_links": share_links,
            "responses": responses,
            "new_share_url": new_share_url,
            "can_draft": ctx.has("quotations:draft"),
            "can_approve": ctx.has("quotations:approve"),
            "can_send": ctx.has("quotations:send"),
            "can_convert": ctx.has("projects:manage") and quotation.status == "accepted",
        },
    )


@require_GET
@workspace_any_permission_required(("quotations:read_all", "quotations:read_assigned"))
def quotation_pdf_download_view(request: HttpRequest, quotation_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    quotation = get_object_or_404(Quotation, id=quotation_id, company_id=ctx.company_id)
    if quotation.status not in ("approved", "sent", "accepted", "converted"):
        return JsonResponse(
            {"error": "Official PDFs are only available once approved."}, status=403
        )

    doc_id = (request.GET.get("documentId") or "").strip()
    if doc_id:
        doc = QuotationPdfDocument.objects.filter(
            id=doc_id, quotation=quotation, company_id=ctx.company_id
        ).first()
    else:
        doc = QuotationPdfDocument.objects.filter(
            quotation=quotation, company_id=ctx.company_id, is_current=True
        ).first()

    if not doc:
        return JsonResponse({"error": "No official PDF document found."}, status=404)

    try:
        pdf_bytes = read_verified_pdf_bytes(doc, ctx.company_id)
    except QuotationServiceError as exc:
        return JsonResponse({"error": str(exc)}, status=409)

    disposition = "attachment" if request.GET.get("download") == "1" else "inline"
    filename = build_safe_pdf_filename(quotation.quotation_number, doc.revision_number)
    resp = HttpResponse(pdf_bytes, content_type="application/pdf")
    resp["Content-Disposition"] = f'{disposition}; filename="{filename}"'
    resp["Cache-Control"] = "private, no-store, max-age=0"
    resp["X-Content-Type-Options"] = "nosniff"
    return resp


@require_GET
def public_proposal_view(request: HttpRequest, token: str) -> HttpResponse:
    ip_hash = hash_client_ip(_client_ip(request))
    if not check_public_rate_limit(scope_key=f"view:{ip_hash}", max_requests=60, window_seconds=60):
        return render(request, "quotations/public_unavailable.html", {"reason": "Too many requests."}, status=429)

    link = resolve_active_share_link(token)
    if not link:
        return render(
            request,
            "quotations/public_unavailable.html",
            {"reason": "This proposal link is invalid, expired, or has been revoked."},
            status=404,
        )

    QuotationShareEvent.objects.create(
        company_id=link.company_id,
        quotation=link.quotation,
        share_link=link,
        event_type="viewed",
        ip_hash=ip_hash,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:300],
    )
    snapshot = build_official_pdf_snapshot(link.quotation)
    has_pdf = QuotationPdfDocument.objects.filter(
        company_id=link.company_id, quotation=link.quotation, is_current=True
    ).exists()

    return render(
        request,
        "quotations/public_proposal.html",
        {
            "token": token,
            "quotation": link.quotation,
            "snapshot": snapshot,
            "has_pdf": has_pdf,
            "responses": link.quotation.customer_responses.all()[:5],
        },
    )


@require_GET
def public_proposal_pdf_view(request: HttpRequest, token: str) -> HttpResponse:
    ip_hash = hash_client_ip(_client_ip(request))
    if not check_public_rate_limit(scope_key=f"pdf:{ip_hash}", max_requests=30, window_seconds=60):
        return JsonResponse({"error": "Rate limit exceeded."}, status=429)

    link = resolve_active_share_link(token)
    if not link:
        return JsonResponse({"error": "Proposal link is invalid or expired."}, status=404)

    doc = QuotationPdfDocument.objects.filter(
        company_id=link.company_id, quotation=link.quotation, is_current=True
    ).first()
    if not doc:
        return JsonResponse({"error": "Official PDF is not available yet."}, status=404)

    try:
        pdf_bytes = read_verified_pdf_bytes(doc, str(link.company_id))
    except QuotationServiceError as exc:
        return JsonResponse({"error": str(exc)}, status=500)

    QuotationShareEvent.objects.create(
        company_id=link.company_id,
        quotation=link.quotation,
        share_link=link,
        event_type="pdf_downloaded",
        ip_hash=ip_hash,
        user_agent=request.META.get("HTTP_USER_AGENT", "")[:300],
    )
    filename = build_safe_pdf_filename(link.quotation.quotation_number, doc.revision_number)
    resp = HttpResponse(pdf_bytes, content_type="application/pdf")
    resp["Content-Disposition"] = f'inline; filename="{filename}"'
    return resp


@csrf_exempt
@require_POST
def public_proposal_respond_api(request: HttpRequest, token: str) -> JsonResponse:
    ip_hash = hash_client_ip(_client_ip(request))
    if not check_public_rate_limit(
        scope_key=f"respond:{ip_hash}:{token[:12]}", max_requests=10, window_seconds=60
    ):
        return JsonResponse({"error": "Too many responses. Try again shortly."}, status=429)

    if len(request.body) > 16 * 1024:
        return JsonResponse({"error": "Payload exceeds 16 KB limit."}, status=413)

    link = resolve_active_share_link(token)
    if not link:
        return JsonResponse({"error": "Proposal link is invalid or expired."}, status=404)

    try:
        payload = json.loads(request.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return JsonResponse({"error": "Invalid JSON body."}, status=400)

    try:
        resp_obj = record_public_customer_response(
            link=link,
            response_type=str(payload.get("responseType") or ""),
            responder_name=str(payload.get("responderName") or ""),
            responder_comment=str(payload.get("responderComment") or ""),
            ip_hash=ip_hash,
            user_agent=request.META.get("HTTP_USER_AGENT", ""),
        )
    except QuotationServiceError as exc:
        return JsonResponse({"error": str(exc)}, status=400)

    return JsonResponse(
        {
            "status": "ok",
            "responseType": resp_obj.response_type,
            "quotationStatus": link.quotation.status,
        }
    )
