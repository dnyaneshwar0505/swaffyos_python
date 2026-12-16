"""Solar Calculator & Versioned Calculator Settings blueprint (Sales & CRM)."""
from __future__ import annotations

import copy
import re
import uuid
from datetime import date

from flask import Blueprint, flash, g, jsonify, redirect, render_template, request

from ..constants import ROOF_TILT_ORIENTATIONS, ROOF_TYPES, SOLAR_SEGMENTS, SOLAR_SETTLEMENT_MODES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import Company, CompanyMembership, Lead, SiteSurvey, SolarCalculation, SolarCalculatorConfigVersion, User
from ..security import any_permission_required, permission_required
from ..services.calc_engine import (
    MAHARASHTRA_LOCATIONS,
    CalculatorValidationError,
    calculate_solar_assessment,
    get_active_calculator_config,
    merge_company_calculator_defaults,
    save_calculator_config_version,
)
from ..services.crm_svc import visible_leads_query
from ..services.india_tariffs import (
    INDIA_DISCOMS,
    INDIA_STATES_UTS,
    detect_discom_from_bill_or_city,
    get_discoms_for_state,
    get_tariffs_for_discom,
    resolve_state_code,
)
from ..sockets import emit_workspace_event
from ..validators import parse_uuid

calc_bp = Blueprint("calculator", __name__)


def _company_defaults(company_id: str) -> tuple[dict, dict]:
    cfg_info = get_active_calculator_config(company_id)
    return merge_company_calculator_defaults(cfg_info["config"])


def _sorted_states_list() -> list[tuple[str, dict]]:
    return sorted(INDIA_STATES_UTS.items(), key=lambda kv: kv[1]["name"])


def _match_discom_from_name(raw_name: str | None, state_code: str, city: str) -> str:
    txt = (raw_name or "").strip().lower()
    if txt:
        for dcode, dmeta in INDIA_DISCOMS.items():
            if dcode == "other_state_discom":
                continue
            if dcode in txt or txt in dmeta["name"].lower() or dmeta["name"].split(" (")[0].lower() in txt:
                if not state_code or dmeta["state"] == state_code:
                    return dcode
    if state_code:
        return detect_discom_from_bill_or_city(state_code, city, None)
    return "other_state_discom"


def _payload_from_form(form) -> dict:
    return {
        "segment": form.get("segment") or "residential",
        "stateCode": (form.get("stateCode") or "").strip(),
        "cityName": (form.get("cityName") or "").strip(),
        "districtName": (form.get("districtName") or "").strip(),
        "discomCode": (form.get("discomCode") or "").strip(),
        "customDiscomName": (form.get("customDiscomName") or "").strip(),
        "billConsumerNumber": (form.get("billConsumerNumber") or "").strip(),
        "tariffCategory": (form.get("tariffCategory") or "").strip(),
        "locationKey": (form.get("locationKey") or "").strip(),
        "tiltOrientation": form.get("tiltOrientation") or "south_optimal",
        "roofType": form.get("roofType") or "rcc_flat",
        "settlementMode": form.get("settlementMode") or "net_metering",
        "inputMode": form.get("inputMode") or "bill",
        "monthlyBillInr": form.get("monthlyBillInr") or None,
        "monthlyConsumptionKwh": form.get("monthlyConsumptionKwh") or None,
        "annualConsumptionKwh": form.get("annualConsumptionKwh") or None,
        "manualCapacityKw": form.get("manualCapacityKw") or None,
        "panelWattageW": form.get("panelWattageW") or None,
        "inverterCapacityKw": form.get("inverterCapacityKw") or None,
        "availableRoofAreaSqft": form.get("availableRoofAreaSqft") or None,
        "sanctionedLoadKw": form.get("sanctionedLoadKw") or None,
        "contractDemandOrSanctionedLoadKw": form.get("contractDemandOrSanctionedLoadKw") or None,
        "contractDemandKva": form.get("contractDemandKva") or None,
        "selfConsumptionRatioPct": form.get("selfConsumptionRatioPct") or None,
        "shadingLossPct": form.get("shadingLossPct") or None,
        "energyTariffPerKwh": form.get("energyTariffPerKwh") or None,
        "exportTariffPerKwh": form.get("exportTariffPerKwh") or None,
        "facPerKwh": form.get("facPerKwh") or None,
        "omCostPerKwYearInr": form.get("omCostPerKwYearInr") or None,
        "tariffEscalationPct": form.get("tariffEscalationPct") or None,
        "dealerMarginPct": form.get("dealerMarginPct") or None,
        "discountInr": form.get("discountInr") or None,
        "gstRatePct": form.get("gstRatePct") or None,
        "applyPmSuryaGharSubsidy": form.get("applyPmSuryaGharSubsidy") == "on",
        "isRwaCommonArea": form.get("isRwaCommonArea") == "on",
        "includeInverterReplacement": form.get("includeInverterReplacement") == "on",
    }


def _append_config_expiry_warning(result: dict, cfg_info: dict) -> None:
    if cfg_info.get("isExpired"):
        result.setdefault("warnings", []).insert(
            0,
            {
                "code": "TARIFF_OR_POLICY_EXPIRED",
                "severity": "warning",
                "message": (
                    f"Tariff/policy config v{cfg_info['versionNumber']} expired on {cfg_info['validUntil']}. "
                    "Review and renew rates in Admin Calculator Settings before issuing binding quotations."
                ),
            },
        )
    elif not cfg_info.get("isVerified", True):
        result.setdefault("warnings", []).insert(
            0,
            {
                "code": "CONFIG_UNVERIFIED",
                "severity": "warning",
                "message": "Active tariff/pricing configuration is marked unverified. Confirm against official MSEDCL/MNRE schedules.",
            },
        )


@calc_bp.route("/calculator", methods=["GET", "POST"])
@permission_required("calculator:use")
def calculator_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    cfg_info = get_active_calculator_config(cid)
    full_cfg = cfg_info["config"]

    company = db.session.get(Company, cid)
    init_state = resolve_state_code(request.args.get("state") or (company.state if company else ""))
    init_city = (request.args.get("city") or (company.city if company else "") or "").strip()
    init_discom = detect_discom_from_bill_or_city(init_state, init_city, None) if init_state else "other_state_discom"

    prefill: dict = {
        "segment": "commercial" if ctx.business_type == "commercial" else "residential",
        "monthlyBillInr": 4500,
        "stateCode": init_state,
        "cityName": init_city,
        "districtName": "",
        "discomCode": init_discom,
        "customDiscomName": "",
        "billConsumerNumber": "",
        "locationKey": "",
        "tiltOrientation": "south_optimal",
        "roofType": "rcc_flat",
        "settlementMode": "net_metering",
        "tariffCategory": "",
    }
    lead_id = parse_uuid(request.args.get("lead_id"))
    survey_id = parse_uuid(request.args.get("survey_id"))
    if lead_id:
        lead = db.session.query(Lead).filter_by(id=lead_id, company_id=cid).first()
        if lead:
            prefill["segment"] = lead.requirement_type if lead.requirement_type in ("residential", "commercial", "industrial") else "residential"
            if lead.customer_type == "industrial":
                prefill["segment"] = "industrial"
            if lead.state:
                l_st = resolve_state_code(lead.state)
                if l_st:
                    prefill["stateCode"] = l_st
            if lead.city:
                prefill["cityName"] = lead.city.strip()
            if prefill["stateCode"]:
                prefill["discomCode"] = detect_discom_from_bill_or_city(prefill["stateCode"], prefill["cityName"], None)
            else:
                prefill["discomCode"] = "other_state_discom"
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
            if survey.roof_type:
                prefill["roofType"] = survey.roof_type
            if survey.consumer_number:
                prefill["billConsumerNumber"] = survey.consumer_number
            if survey.discom_name:
                matched_dc = _match_discom_from_name(survey.discom_name, prefill["stateCode"], prefill["cityName"])
                prefill["discomCode"] = matched_dc
                if matched_dc == "other_state_discom":
                    prefill["customDiscomName"] = survey.discom_name
            elif prefill["stateCode"] and survey.consumer_number:
                prefill["discomCode"] = detect_discom_from_bill_or_city(prefill["stateCode"], prefill["cityName"], survey.consumer_number)

    # Pick segment tariff ONLY from selected DISCOM (never force MSEDCL when another/blank state)
    init_discoms = get_discoms_for_state(prefill["stateCode"], prefill["cityName"]) if prefill["stateCode"] else [copy.deepcopy(INDIA_DISCOMS["other_state_discom"])]
    init_tariffs = get_tariffs_for_discom(prefill["discomCode"], state_code=prefill["stateCode"], all_tariffs=full_cfg["tariffs"])
    seg_t = [t for t in init_tariffs if t["code"] != "custom_flat" and t.get("segment") == prefill["segment"]]
    prefill["tariffCategory"] = seg_t[0]["code"] if seg_t else "custom_flat"

    if request.method == "POST":
        payload = _payload_from_form(request.form)
        try:
            result = calculate_solar_assessment(payload, full_config=full_cfg, strict_validate=True)
            _append_config_expiry_warning(result, cfg_info)
        except CalculatorValidationError as exc:
            for err_msg in exc.errors:
                flash(err_msg, "danger")
            prefill.update(payload)
            initial_result = calculate_solar_assessment(prefill, full_config=full_cfg, strict_validate=False)
            _append_config_expiry_warning(initial_result, cfg_info)
            saved = db.session.query(SolarCalculation).filter_by(company_id=cid).order_by(SolarCalculation.created_at.desc()).limit(20).all()
            leads = visible_leads_query(ctx, g.current_user).limit(50).all()
            post_st = resolve_state_code(prefill.get("stateCode"))
            post_discoms = get_discoms_for_state(post_st, prefill.get("cityName")) if post_st else [copy.deepcopy(INDIA_DISCOMS["other_state_discom"])]
            post_tariffs = get_tariffs_for_discom(prefill.get("discomCode"), state_code=post_st, all_tariffs=full_cfg["tariffs"])
            return render_template(
                "calculator/workspace.html",
                active_nav="calculator",
                page_title="Solar Calculator",
                prefill=prefill,
                initial_result=initial_result,
                saved_calculations=saved,
                leads=leads,
                selected_lead_id=request.form.get("lead_id") or "",
                selected_survey_id=request.form.get("survey_id") or "",
                submission_token=str(uuid.uuid4()),
                cfg_info=cfg_info,
                full_cfg=full_cfg,
                solar_segments=SOLAR_SEGMENTS,
                settlement_modes=SOLAR_SETTLEMENT_MODES,
                tilt_orientations=ROOF_TILT_ORIENTATIONS,
                roof_types=ROOF_TYPES,
                states_uts=_sorted_states_list(),
                discoms=post_discoms,
                tariffs=post_tariffs,
            ), 400

        sub_tok = parse_uuid(request.form.get("submission_token"))
        seg = result["segment"]
        sel_lead_id = parse_uuid(request.form.get("lead_id"))
        sel_survey_id = parse_uuid(request.form.get("survey_id"))
        cfg_ver_uuid = parse_uuid(cfg_info.get("versionId"))

        with portable_atomic():
            if sub_tok and db.session.query(SolarCalculation).filter_by(company_id=cid, submission_token=sub_tok).first():
                flash("Assessment already saved.", "info")
                return redirect("/calculator")
            calc = SolarCalculation(
                company_id=cid,
                lead_id=sel_lead_id,
                survey_id=sel_survey_id,
                config_version_id=cfg_ver_uuid,
                title=(request.form.get("title") or "").strip()[:160],
                segment=seg,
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

            if sel_lead_id and request.form.get("sync_to_lead", "on") == "on":
                lead_obj = db.session.query(Lead).filter_by(id=sel_lead_id, company_id=cid).first()
                if lead_obj:
                    lead_obj.expected_capacity_kw = result["sizing"]["recommendedSystemKw"]
                    lead_obj.monthly_bill_inr = result["consumption"]["monthlyBillInr"]
                    lead_obj.monthly_consumption_kwh = result["consumption"]["estimatedMonthlyConsumptionKwh"]
        emit_workspace_event(ctx.company_id, "calculation_saved", f"Solar estimate: {calc.recommended_system_kw} kWp", calc.segment)
        flash("Solar assessment saved.", "success")
        return redirect("/calculator")

    initial_result = calculate_solar_assessment(prefill, full_config=full_cfg, strict_validate=False)
    _append_config_expiry_warning(initial_result, cfg_info)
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
        cfg_info=cfg_info,
        full_cfg=full_cfg,
        solar_segments=SOLAR_SEGMENTS,
        settlement_modes=SOLAR_SETTLEMENT_MODES,
        tilt_orientations=ROOF_TILT_ORIENTATIONS,
        roof_types=ROOF_TYPES,
        states_uts=_sorted_states_list(),
        discoms=init_discoms,
        tariffs=init_tariffs,
    )


@calc_bp.get("/api/calculator/discoms")
@permission_required("calculator:use")
def calculator_discoms_api():
    state_raw = request.args.get("state") or ""
    city = (request.args.get("city") or "").strip()
    bill_no = (request.args.get("bill_no") or "").strip()
    req_discom = (request.args.get("discom") or "").strip().lower()
    st_code = resolve_state_code(state_raw)
    all_tariffs = get_active_calculator_config(g.workspace_ctx.company_id)["config"]["tariffs"]

    if st_code:
        discoms = get_discoms_for_state(st_code, city)
        detected = req_discom if any(d["code"] == req_discom for d in discoms) else detect_discom_from_bill_or_city(st_code, city, bill_no)
    else:
        discoms = [copy.deepcopy(INDIA_DISCOMS["other_state_discom"])]
        detected = "other_state_discom"

    tariffs_by_discom = {
        d["code"]: get_tariffs_for_discom(d["code"], state_code=st_code, all_tariffs=all_tariffs)
        for d in discoms
    }
    return jsonify(
        {
            "stateCode": st_code,
            "stateMeta": INDIA_STATES_UTS.get(st_code),
            "discoms": discoms,
            "detectedDiscom": detected,
            "tariffsByDiscom": tariffs_by_discom,
        }
    )


@calc_bp.post("/api/calculator/preview")
@permission_required("calculator:use")
def calculator_preview_api():
    payload = request.get_json(silent=True) or {}
    cfg_info = get_active_calculator_config(g.workspace_ctx.company_id)
    try:
        res = calculate_solar_assessment(payload, full_config=cfg_info["config"], strict_validate=True)
        _append_config_expiry_warning(res, cfg_info)
        return jsonify(res)
    except CalculatorValidationError as exc:
        return jsonify({"ok": False, "errors": exc.errors}), 400


@calc_bp.route("/settings/calculator", methods=["GET", "POST"])
@any_permission_required(("calculator:use", "calculator:configure"))
def calculator_settings():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_edit = ctx.has("calculator:configure")
    cfg_info = get_active_calculator_config(cid)
    full_cfg = copy.deepcopy(cfg_info["config"])

    if request.method == "POST":
        if not can_edit:
            flash("Permission denied.", "danger")
            return redirect("/settings/calculator")

        def _num(name: str, fb: float) -> float:
            try:
                raw = (request.form.get(name) or "").strip()
                if not raw:
                    return fb
                val = float(raw)
                return val if val >= 0 else fb
            except (TypeError, ValueError):
                return fb

        new_cfg = copy.deepcopy(full_cfg)
        # Residential benchmarks & PM Surya Ghar subsidy
        r = new_cfg["residential"]
        r["energyTariffPerKwh"] = _num("res_tariff", r["energyTariffPerKwh"])
        r["generationFactorKwhPerKwMonth"] = _num("res_gen", r["generationFactorKwhPerKwMonth"])
        r["costPerKwInr"] = _num("res_cost", r["costPerKwInr"])
        r["roofAreaPerKwSqft"] = _num("res_area", r["roofAreaPerKwSqft"])
        r["panelWattageW"] = _num("res_watt", r["panelWattageW"])
        r["omCostPerKwYearInr"] = _num("res_om", r.get("omCostPerKwYearInr", 650.0))
        r["gstRatePct"] = _num("res_gst", r.get("gstRatePct", 8.9))
        r["dealerMarginPct"] = _num("res_margin", r.get("dealerMarginPct", 0.0))
        r["tariffEscalationPct"] = _num("res_esc", r.get("tariffEscalationPct", 0.0))
        r["exportTariffPerKwh"] = _num("res_export", r.get("exportTariffPerKwh", 3.10))
        r["subsidy"]["tier1CapKw"] = _num("sub_t1_kw", r["subsidy"]["tier1CapKw"])
        r["subsidy"]["tier1RatePerKwInr"] = _num("sub_t1_rate", r["subsidy"]["tier1RatePerKwInr"])
        r["subsidy"]["tier2CapKw"] = _num("sub_t2_kw", r["subsidy"]["tier2CapKw"])
        r["subsidy"]["tier2RatePerKwInr"] = _num("sub_t2_rate", r["subsidy"]["tier2RatePerKwInr"])
        r["subsidy"]["maxCentralSubsidyInr"] = _num("sub_max_inr", r["subsidy"]["maxCentralSubsidyInr"])
        r["subsidy"]["rwaRatePerKwInr"] = _num("sub_rwa_rate", r["subsidy"].get("rwaRatePerKwInr", 18000.0))

        # Commercial benchmarks
        c = new_cfg["commercial"]
        c["energyTariffPerKwh"] = _num("com_tariff", c["energyTariffPerKwh"])
        c["generationFactorKwhPerKwMonth"] = _num("com_gen", c["generationFactorKwhPerKwMonth"])
        c["costPerKwInr"] = _num("com_cost", c["costPerKwInr"])
        c["roofAreaPerKwSqft"] = _num("com_area", c["roofAreaPerKwSqft"])
        c["defaultSelfConsumptionPct"] = _num("com_self_cons", c["defaultSelfConsumptionPct"])
        c["omCostPerKwYearInr"] = _num("com_om", c.get("omCostPerKwYearInr", 550.0))
        c["gstRatePct"] = _num("com_gst", c.get("gstRatePct", 8.9))
        c["dealerMarginPct"] = _num("com_margin", c.get("dealerMarginPct", 0.0))

        # Industrial benchmarks
        ind = new_cfg["industrial"]
        ind["energyTariffPerKwh"] = _num("ind_tariff", ind["energyTariffPerKwh"])
        ind["generationFactorKwhPerKwMonth"] = _num("ind_gen", ind["generationFactorKwhPerKwMonth"])
        ind["costPerKwInr"] = _num("ind_cost", ind["costPerKwInr"])
        ind["roofAreaPerKwSqft"] = _num("ind_area", ind["roofAreaPerKwSqft"])
        ind["defaultSelfConsumptionPct"] = _num("ind_self_cons", ind["defaultSelfConsumptionPct"])
        ind["omCostPerKwYearInr"] = _num("ind_om", ind.get("omCostPerKwYearInr", 500.0))
        ind["gstRatePct"] = _num("ind_gst", ind.get("gstRatePct", 8.9))
        ind["dealerMarginPct"] = _num("ind_margin", ind.get("dealerMarginPct", 0.0))

        # Editable Pan-India DISCOM Tariff Schedules
        for tcode, tdata in new_cfg["tariffs"].items():
            if tcode == "custom_flat":
                continue
            tdata["fixedChargeInr"] = _num(f"tf_{tcode}_fixed", float(tdata.get("fixedChargeInr") or 0))
            if "fixedChargePerKwInr" in tdata or request.form.get(f"tf_{tcode}_fixed_kw"):
                tdata["fixedChargePerKwInr"] = _num(f"tf_{tcode}_fixed_kw", float(tdata.get("fixedChargePerKwInr") or 0))
            tdata["demandChargePerKvaInr"] = _num(f"tf_{tcode}_demand", float(tdata.get("demandChargePerKvaInr") or 0))
            tdata["wheelingChargePerKwh"] = _num(f"tf_{tcode}_wheeling", float(tdata.get("wheelingChargePerKwh") or 0))
            tdata["electricityDutyPct"] = _num(f"tf_{tcode}_ed", float(tdata.get("electricityDutyPct") or 0))
            tdata["facPerKwh"] = _num(f"tf_{tcode}_fac", float(tdata.get("facPerKwh") or 0))
            tdata["exportAppcPerKwh"] = _num(f"tf_{tcode}_export", float(tdata.get("exportAppcPerKwh") or 3.10))
            if request.form.get(f"tf_{tcode}_src"):
                tdata["sourceNote"] = request.form.get(f"tf_{tcode}_src", "").strip()[:180]
            for idx, slab in enumerate(tdata.get("slabs") or []):
                slab["ratePerKwh"] = _num(f"tf_{tcode}_slab_{idx}", float(slab.get("ratePerKwh") or 0))

        # Optional: Add / Register a custom DISCOM tariff schedule for any Indian State without code changes
        new_tf_label = (request.form.get("new_tf_label") or "").strip()
        new_tf_discom = (request.form.get("new_tf_discom") or "").strip().lower()
        new_tf_state = resolve_state_code(request.form.get("new_tf_state"))
        if new_tf_label and new_tf_discom:
            new_tf_seg = (request.form.get("new_tf_seg") or "residential").strip().lower()
            if new_tf_seg not in ("residential", "commercial", "industrial"):
                new_tf_seg = "residential"
            raw_code = (request.form.get("new_tf_code") or f"{new_tf_discom}_{new_tf_seg}_{len(new_cfg['tariffs'])}").strip().lower()
            safe_code = re.sub(r"[^a-z0-9_]+", "_", raw_code).strip("_") or f"custom_{len(new_cfg['tariffs'])}"
            flat_rate = _num("new_tf_rate", 7.0)
            new_cfg["tariffs"][safe_code] = {
                "code": safe_code,
                "state": new_tf_state or INDIA_DISCOMS.get(new_tf_discom, {}).get("state", "ANY"),
                "discom": new_tf_discom,
                "label": new_tf_label[:120],
                "segment": new_tf_seg,
                "fixedChargeInr": _num("new_tf_fixed", 0.0),
                "fixedChargePerKwInr": _num("new_tf_fixed_kw", 0.0),
                "demandChargePerKvaInr": _num("new_tf_demand", 0.0),
                "wheelingChargePerKwh": _num("new_tf_wheeling", 0.0),
                "electricityDutyPct": _num("new_tf_ed", 0.0),
                "facPerKwh": _num("new_tf_fac", 0.0),
                "exportAppcPerKwh": _num("new_tf_export", 3.00),
                "slabs": [{"upToKwh": None, "ratePerKwh": flat_rate}],
                "effectiveDate": (request.form.get("new_tf_eff_date") or date.today().isoformat()).strip()[:30],
                "sourceNote": (request.form.get("new_tf_source") or "Admin-configured DISCOM tariff schedule").strip()[:180],
                "verified": True,
            }

        eff_raw = (request.form.get("effective_from") or "").strip()
        val_raw = (request.form.get("valid_until") or "").strip()
        try:
            eff_dt = date.fromisoformat(eff_raw) if eff_raw else None
        except ValueError:
            eff_dt = None
        try:
            val_dt = date.fromisoformat(val_raw) if val_raw else None
        except ValueError:
            val_dt = None

        ver = save_calculator_config_version(
            company_id=cid,
            actor=g.current_user,
            config_json=new_cfg,
            effective_from=eff_dt,
            valid_until=val_dt,
            policy_source_note=(request.form.get("policy_source_note") or "").strip(),
            change_notes=(request.form.get("change_notes") or "").strip(),
            is_verified=request.form.get("is_verified") == "on",
        )
        flash(f"Calculator configuration v{ver.version_number} saved cleanly (Effective {ver.effective_from}).", "success")
        return redirect("/settings/calculator")

    versions = (
        db.session.query(SolarCalculatorConfigVersion)
        .filter_by(company_id=cid)
        .order_by(SolarCalculatorConfigVersion.version_number.desc())
        .limit(20)
        .all()
    )
    users_map = {
        u.id: u
        for u in db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(CompanyMembership.company_id == cid).all()
    }
    return render_template(
        "calculator/settings.html",
        active_nav="settings_calc",
        page_title="Calculator Settings & Tariff Schedules",
        res_defaults=full_cfg["residential"],
        com_defaults=full_cfg["commercial"],
        ind_defaults=full_cfg["industrial"],
        tariffs=full_cfg["tariffs"],
        states_uts=_sorted_states_list(),
        india_discoms=INDIA_DISCOMS,
        cfg_info=cfg_info,
        versions=versions,
        users_map=users_map,
        can_edit=can_edit,
    )
