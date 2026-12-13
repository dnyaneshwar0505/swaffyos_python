"""Solar Calculator & Calculator Settings blueprint."""
from __future__ import annotations

import uuid

from flask import Blueprint, flash, g, jsonify, redirect, render_template, request

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import CompanySettings, Lead, SiteSurvey, SolarCalculation
from ..security import any_permission_required, permission_required
from ..services.calc_engine import calculate_solar_assessment, merge_company_calculator_defaults
from ..services.crm_svc import visible_leads_query
from ..sockets import emit_workspace_event
from ..validators import parse_uuid

calc_bp = Blueprint("calculator", __name__)


def _company_defaults(company_id: str) -> tuple[dict, dict]:
    cid = uuid.UUID(company_id)
    cs = db.session.get(CompanySettings, cid)
    return merge_company_calculator_defaults(cs.calculator_defaults_json if cs else None)


@calc_bp.route("/calculator", methods=["GET", "POST"])
@permission_required("calculator:use")
def calculator_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    res_def, com_def = _company_defaults(ctx.company_id)

    prefill = {"segment": "commercial" if ctx.business_type == "commercial" else "residential", "monthlyBillInr": 4500}
    lead_id = parse_uuid(request.args.get("lead_id"))
    survey_id = parse_uuid(request.args.get("survey_id"))
    if lead_id:
        lead = db.session.query(Lead).filter_by(id=lead_id, company_id=cid).first()
        if lead:
            prefill["segment"] = lead.requirement_type
            if lead.monthly_bill_inr:
                prefill["monthlyBillInr"] = float(lead.monthly_bill_inr)
            if lead.monthly_consumption_kwh:
                prefill["monthlyConsumptionKwh"] = float(lead.monthly_consumption_kwh)
    if survey_id:
        survey = db.session.query(SiteSurvey).filter_by(id=survey_id, company_id=cid).first()
        if survey:
            if survey.shadow_free_area_sqft:
                prefill["availableRoofAreaSqft"] = float(survey.shadow_free_area_sqft)
            if survey.sanctioned_load_kw:
                prefill["sanctionedLoadKw"] = float(survey.sanctioned_load_kw)
                prefill["contractDemandOrSanctionedLoadKw"] = float(survey.sanctioned_load_kw)

    if request.method == "POST":
        seg = request.form.get("segment") or "residential"
        payload = {
            "segment": seg,
            "inputMode": request.form.get("inputMode") or "bill",
            "monthlyBillInr": request.form.get("monthlyBillInr") or None,
            "monthlyConsumptionKwh": request.form.get("monthlyConsumptionKwh") or None,
            "manualCapacityKw": request.form.get("manualCapacityKw") or None,
            "availableRoofAreaSqft": request.form.get("availableRoofAreaSqft") or None,
            "sanctionedLoadKw": request.form.get("sanctionedLoadKw") or None,
            "contractDemandOrSanctionedLoadKw": request.form.get("contractDemandOrSanctionedLoadKw") or None,
            "selfConsumptionRatioPct": request.form.get("selfConsumptionRatioPct") or None,
            "applyPmSuryaGharSubsidy": request.form.get("applyPmSuryaGharSubsidy") == "on",
        }
        result = calculate_solar_assessment(payload, residential_defaults=res_def, commercial_defaults=com_def)
        sub_tok = parse_uuid(request.form.get("submission_token"))

        with portable_atomic():
            if sub_tok and db.session.query(SolarCalculation).filter_by(company_id=cid, submission_token=sub_tok).first():
                flash("Assessment already saved.", "info")
                return redirect("/calculator")
            calc = SolarCalculation(
                company_id=cid,
                lead_id=parse_uuid(request.form.get("lead_id")),
                survey_id=parse_uuid(request.form.get("survey_id")),
                title=(request.form.get("title") or "").strip()[:160],
                segment=seg if seg in ("residential", "commercial") else "residential",
                recommended_system_kw=result["sizing"]["recommendedSystemKw"],
                gross_cost_inr=result["financials"]["grossCostInr"],
                subsidy_inr=result["financials"]["subsidyInr"],
                net_cost_inr=result["financials"]["netCostInr"],
                payback_years=result["financials"]["paybackYears"],
                inputs_snapshot=payload,
                assumptions_snapshot=result["assumptions"],
                outputs_snapshot=result,
                submission_token=sub_tok,
                created_by_id=g.current_user.id,
            )
            db.session.add(calc)
        emit_workspace_event(ctx.company_id, "calculation_saved", f"Solar estimate: {calc.recommended_system_kw} kW", calc.segment)
        flash("Solar assessment saved.", "success")
        return redirect("/calculator")

    initial_result = calculate_solar_assessment(prefill, residential_defaults=res_def, commercial_defaults=com_def)
    saved = db.session.query(SolarCalculation).filter_by(company_id=cid).order_by(SolarCalculation.created_at.desc()).limit(20).all()
    leads = visible_leads_query(ctx, g.current_user).limit(50).all()

    return render_template(
        "calculator/workspace.html",
        active_nav="calculator",
        page_title="Solar Calculator",
        prefill=prefill,
        initial_result=initial_result,
        saved_calculations=saved,
        leads=leads,
        selected_lead_id=str(lead_id) if lead_id else "",
        selected_survey_id=str(survey_id) if survey_id else "",
        submission_token=str(uuid.uuid4()),
    )


@calc_bp.post("/api/calculator/preview")
@permission_required("calculator:use")
def calculator_preview_api():
    payload = request.get_json(silent=True) or {}
    res_def, com_def = _company_defaults(g.workspace_ctx.company_id)
    return jsonify(calculate_solar_assessment(payload, residential_defaults=res_def, commercial_defaults=com_def))


@calc_bp.route("/settings/calculator", methods=["GET", "POST"])
@any_permission_required(("calculator:use", "calculator:configure"))
def calculator_settings():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_edit = ctx.has("calculator:configure")
    cs = db.session.get(CompanySettings, cid)
    if not cs:
        with portable_atomic():
            cs = CompanySettings(company_id=cid)
            db.session.add(cs)
    res_def, com_def = merge_company_calculator_defaults(cs.calculator_defaults_json)

    if request.method == "POST":
        if not can_edit:
            flash("Permission denied.", "danger")
            return redirect("/settings/calculator")

        def _num(name: str, fb: float) -> float:
            try:
                return float(request.form.get(name, fb))
            except (TypeError, ValueError):
                return fb

        with portable_atomic():
            cs.calculator_defaults_json = {
                "residential": {
                    "energyTariffPerKwh": _num("res_tariff", res_def["energyTariffPerKwh"]),
                    "generationFactorKwhPerKwMonth": _num("res_gen", res_def["generationFactorKwhPerKwMonth"]),
                    "costPerKwInr": _num("res_cost", res_def["costPerKwInr"]),
                    "roofAreaPerKwSqft": _num("res_area", res_def["roofAreaPerKwSqft"]),
                    "panelWattageW": _num("res_watt", res_def["panelWattageW"]),
                },
                "commercial": {
                    "energyTariffPerKwh": _num("com_tariff", com_def["energyTariffPerKwh"]),
                    "generationFactorKwhPerKwMonth": _num("com_gen", com_def["generationFactorKwhPerKwMonth"]),
                    "costPerKwInr": _num("com_cost", com_def["costPerKwInr"]),
                    "roofAreaPerKwSqft": _num("com_area", com_def["roofAreaPerKwSqft"]),
                    "defaultSelfConsumptionPct": _num("com_self_cons", com_def["defaultSelfConsumptionPct"]),
                },
            }
        flash("Calculator benchmark defaults updated.", "success")
        return redirect("/settings/calculator")

    return render_template(
        "calculator/settings.html",
        active_nav="settings_calc",
        page_title="Calculator Settings",
        res_defaults=res_def,
        com_defaults=com_def,
        can_edit=can_edit,
    )
