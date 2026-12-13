"""Solar Calculator & Calculator Settings views + JSON preview endpoint."""
from __future__ import annotations

import json
import uuid

from django.contrib import messages
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import redirect, render
from django.views.decorators.http import require_POST

from apps.core.decorators import (
    workspace_any_permission_required,
    workspace_permission_required,
)
from apps.core.models import CompanySettings
from apps.crm.models import Lead, SiteSurvey
from apps.crm.services import visible_leads_queryset

from .defaults import merge_company_calculator_defaults
from .engine import calculate_solar_assessment
from .models import SolarCalculation


def _get_company_defaults(company_id: str) -> tuple[dict, dict]:
    settings_obj = CompanySettings.objects.filter(company_id=company_id).first()
    return merge_company_calculator_defaults(
        settings_obj.calculator_defaults_json if settings_obj else None
    )


@workspace_permission_required("calculator:use")
def calculator_workspace_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    res_defaults, com_defaults = _get_company_defaults(ctx.company_id)

    lead_id = (request.GET.get("lead_id") or "").strip()
    survey_id = (request.GET.get("survey_id") or "").strip()
    prefill: dict[str, object] = {
        "segment": "commercial" if ctx.business_type == "commercial" else "residential",
        "monthlyBillInr": 4500,
    }
    selected_lead = None
    if lead_id:
        selected_lead = visible_leads_queryset(ctx, request.user).filter(id=lead_id).first()
        if selected_lead:
            prefill["segment"] = selected_lead.requirement_type
            if selected_lead.monthly_bill_inr:
                prefill["monthlyBillInr"] = float(selected_lead.monthly_bill_inr)
            if selected_lead.monthly_consumption_kwh:
                prefill["monthlyConsumptionKwh"] = float(selected_lead.monthly_consumption_kwh)

    if survey_id:
        survey = SiteSurvey.objects.filter(company_id=ctx.company_id, id=survey_id).first()
        if survey:
            if survey.shadow_free_area_sqft:
                prefill["availableRoofAreaSqft"] = float(survey.shadow_free_area_sqft)
            if survey.sanctioned_load_kw:
                prefill["sanctionedLoadKw"] = float(survey.sanctioned_load_kw)
                prefill["contractDemandOrSanctionedLoadKw"] = float(survey.sanctioned_load_kw)

    if request.method == "POST":
        segment = request.POST.get("segment") or "residential"
        input_payload = {
            "segment": segment,
            "inputMode": request.POST.get("inputMode") or "bill",
            "monthlyBillInr": request.POST.get("monthlyBillInr") or None,
            "monthlyConsumptionKwh": request.POST.get("monthlyConsumptionKwh") or None,
            "energyTariffPerKwh": request.POST.get("energyTariffPerKwh") or None,
            "monthlyFixedChargeInr": request.POST.get("monthlyFixedChargeInr") or None,
            "monthlyFixedDemandChargeInr": request.POST.get("monthlyFixedDemandChargeInr") or None,
            "manualCapacityKw": request.POST.get("manualCapacityKw") or None,
            "availableRoofAreaSqft": request.POST.get("availableRoofAreaSqft") or None,
            "sanctionedLoadKw": request.POST.get("sanctionedLoadKw") or None,
            "contractDemandOrSanctionedLoadKw": request.POST.get("contractDemandOrSanctionedLoadKw") or None,
            "selfConsumptionRatioPct": request.POST.get("selfConsumptionRatioPct") or None,
            "applyPmSuryaGharSubsidy": request.POST.get("applyPmSuryaGharSubsidy") == "on",
        }
        result = calculate_solar_assessment(
            input_payload,
            residential_defaults=res_defaults,
            commercial_defaults=com_defaults,
        )
        target_lead = None
        req_lead_id = (request.POST.get("lead_id") or "").strip()
        if req_lead_id:
            target_lead = Lead.objects.filter(company_id=ctx.company_id, id=req_lead_id).first()

        sub_tok = (request.POST.get("submission_token") or "").strip() or None
        parsed_tok = None
        if sub_tok:
            try:
                parsed_tok = uuid.UUID(sub_tok)
            except ValueError:
                parsed_tok = None

        if parsed_tok:
            existing = SolarCalculation.objects.filter(
                company_id=ctx.company_id, submission_token=parsed_tok
            ).first()
            if existing:
                messages.info(request, "Assessment already saved.")
                return redirect("/calculator/")

        SolarCalculation.objects.create(
            company_id=ctx.company_id,
            lead=target_lead,
            title=(request.POST.get("title") or "").strip()[:160],
            segment=segment if segment in ("residential", "commercial") else "residential",
            recommended_system_kw=result["sizing"]["recommendedSystemKw"],
            gross_cost_inr=result["financials"]["grossCostInr"],
            subsidy_inr=result["financials"]["subsidyInr"],
            net_cost_inr=result["financials"]["netCostInr"],
            payback_years=result["financials"]["paybackYears"],
            inputs_snapshot=input_payload,
            assumptions_snapshot=result["assumptions"],
            outputs_snapshot=result,
            submission_token=parsed_tok,
            created_by=request.user,
        )
        messages.success(request, "Solar assessment snapshot saved.")
        return redirect("/calculator/")

    initial_result = calculate_solar_assessment(
        prefill,
        residential_defaults=res_defaults,
        commercial_defaults=com_defaults,
    )
    saved_calculations = (
        SolarCalculation.objects.filter(company_id=ctx.company_id)
        .select_related("lead")
        .order_by("-created_at")[:20]
    )
    leads = visible_leads_queryset(ctx, request.user)[:50]

    return render(
        request,
        "calculator/workspace.html",
        {
            "active_nav": "calculator",
            "page_title": "Solar Calculator",
            "prefill": prefill,
            "initial_result": initial_result,
            "res_defaults": res_defaults,
            "com_defaults": com_defaults,
            "saved_calculations": saved_calculations,
            "leads": leads,
            "selected_lead": selected_lead,
            "submission_token": str(uuid.uuid4()),
        },
    )


@require_POST
@workspace_permission_required("calculator:use")
def calculator_preview_api(request: HttpRequest) -> JsonResponse:
    ctx = request.workspace_ctx
    try:
        payload = json.loads(request.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return JsonResponse({"error": "Invalid JSON body."}, status=400)

    res_defaults, com_defaults = _get_company_defaults(ctx.company_id)
    result = calculate_solar_assessment(
        payload,
        residential_defaults=res_defaults,
        commercial_defaults=com_defaults,
    )
    return JsonResponse(result)


@workspace_any_permission_required(("calculator:use", "calculator:configure"))
def calculator_settings_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    can_edit = ctx.has("calculator:configure")
    settings_obj, _ = CompanySettings.objects.get_or_create(company_id=ctx.company_id)
    res_defaults, com_defaults = merge_company_calculator_defaults(
        settings_obj.calculator_defaults_json
    )

    if request.method == "POST":
        if not can_edit:
            messages.error(request, "You do not have permission to configure calculator defaults.")
            return redirect("/settings/calculator/")

        def _f(name: str, fallback: float) -> float:
            try:
                return float(request.POST.get(name, fallback))
            except (TypeError, ValueError):
                return fallback

        settings_obj.calculator_defaults_json = {
            "residential": {
                "energyTariffPerKwh": _f("res_tariff", res_defaults["energyTariffPerKwh"]),
                "generationFactorKwhPerKwMonth": _f(
                    "res_gen", res_defaults["generationFactorKwhPerKwMonth"]
                ),
                "costPerKwInr": _f("res_cost", res_defaults["costPerKwInr"]),
                "roofAreaPerKwSqft": _f("res_area", res_defaults["roofAreaPerKwSqft"]),
                "panelWattageW": _f("res_watt", res_defaults["panelWattageW"]),
            },
            "commercial": {
                "energyTariffPerKwh": _f("com_tariff", com_defaults["energyTariffPerKwh"]),
                "generationFactorKwhPerKwMonth": _f(
                    "com_gen", com_defaults["generationFactorKwhPerKwMonth"]
                ),
                "costPerKwInr": _f("com_cost", com_defaults["costPerKwInr"]),
                "roofAreaPerKwSqft": _f("com_area", com_defaults["roofAreaPerKwSqft"]),
                "defaultSelfConsumptionPct": _f(
                    "com_self_cons", com_defaults["defaultSelfConsumptionPct"]
                ),
            },
        }
        settings_obj.save(update_fields=["calculator_defaults_json", "updated_at"])
        messages.success(request, "Company calculator benchmark defaults updated.")
        return redirect("/settings/calculator/")

    return render(
        request,
        "calculator/settings.html",
        {
            "active_nav": "settings",
            "page_title": "Calculator Settings",
            "res_defaults": res_defaults,
            "com_defaults": com_defaults,
            "can_edit": can_edit,
        },
    )
