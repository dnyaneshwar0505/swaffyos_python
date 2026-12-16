"""Products, restricted purchase costs, and Supplier services."""
from __future__ import annotations

import uuid
from decimal import Decimal

from ..constants import SUPPLIER_CATEGORIES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import CompanyProduct, CompanyProductCost, SharedProduct, Supplier, User
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..validators import GSTIN_PATTERN, PAN_PATTERN, parse_uuid


class CatalogServiceError(Exception):
    pass


SPEC_NUMERIC_KEYS = (
    "ratedWattageW",
    "efficiencyPct",
    "ratedCapacityKw",
    "mpptCount",
    "capacityValue",
    "usableCapacityKwh",
    "warrantyYears",
)
SPEC_STRING_KEYS = ("cellTechnology", "phase")


def _extract_product_specs(data: dict) -> dict:
    specs: dict = {}
    for k in SPEC_NUMERIC_KEYS:
        raw = str(data.get(f"spec_{k}") or data.get(k) or "").strip()
        if raw:
            try:
                num = float(raw)
                specs[k] = int(num) if k in ("mpptCount", "warrantyYears") and num.is_integer() else num
            except ValueError as exc:
                raise CatalogServiceError(f"Invalid numeric value for {k}.") from exc
    for k in SPEC_STRING_KEYS:
        raw = str(data.get(f"spec_{k}") or data.get(k) or "").strip()[:64]
        if raw:
            specs[k] = raw
    return specs


def ensure_default_shared_products() -> None:
    if db.session.query(SharedProduct.id).limit(1).first():
        return
    defaults = [
        {
            "name": "Mono PERC / TOPCon 550Wp Solar Module",
            "brand": "Waaree / Adani",
            "model_number": "WSM-550-TOPCON",
            "category": "solar_panel",
            "product_type": "equipment",
            "unit_of_measure": "panel",
            "segment_compatibility": "both",
            "hsn_code": "85414300",
            "default_gst_rate_pct": Decimal("12.00"),
            "specs": {"ratedWattageW": 550, "efficiencyPct": 21.8, "cellTechnology": "N-Type TOPCon", "warrantyYears": 25},
        },
        {
            "name": "Bifacial 580Wp N-Type Solar Module",
            "brand": "Vikram / Tata",
            "model_number": "BF-580-NT",
            "category": "solar_panel",
            "product_type": "equipment",
            "unit_of_measure": "panel",
            "segment_compatibility": "commercial",
            "hsn_code": "85414300",
            "default_gst_rate_pct": Decimal("12.00"),
            "specs": {"ratedWattageW": 580, "efficiencyPct": 22.4, "cellTechnology": "Bifacial TOPCon", "warrantyYears": 30},
        },
        {
            "name": "5 kW Single-Phase On-Grid Solar Inverter",
            "brand": "Growatt / Sungrow",
            "model_number": "SG-5K-1PH",
            "category": "inverter",
            "product_type": "equipment",
            "unit_of_measure": "unit",
            "segment_compatibility": "residential",
            "hsn_code": "85044090",
            "default_gst_rate_pct": Decimal("12.00"),
            "specs": {"ratedCapacityKw": 5.0, "mpptCount": 2, "phase": "1-Phase", "efficiencyPct": 97.6, "warrantyYears": 10},
        },
        {
            "name": "10 kW Three-Phase On-Grid Solar Inverter",
            "brand": "Sungrow / Deye",
            "model_number": "SG-10RT-3PH",
            "category": "inverter",
            "product_type": "equipment",
            "unit_of_measure": "unit",
            "segment_compatibility": "both",
            "hsn_code": "85044090",
            "default_gst_rate_pct": Decimal("12.00"),
            "specs": {"ratedCapacityKw": 10.0, "mpptCount": 2, "phase": "3-Phase", "efficiencyPct": 98.4, "warrantyYears": 10},
        },
        {
            "name": "5.12 kWh LFP Lithium Solar Battery",
            "brand": "Deye / Loom",
            "model_number": "LFP-48V-100AH",
            "category": "battery",
            "product_type": "equipment",
            "unit_of_measure": "unit",
            "segment_compatibility": "both",
            "hsn_code": "85076000",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {"capacityValue": 5.12, "usableCapacityKwh": 4.6, "warrantyYears": 10},
        },
        {
            "name": "Hot-Dip Galvanized Elevated Mounting Structure (per kW)",
            "brand": "Standard EPC",
            "model_number": "HDG-ELEV-1KW",
            "category": "mounting_structure",
            "product_type": "material",
            "unit_of_measure": "kw",
            "segment_compatibility": "both",
            "hsn_code": "73089090",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {"warrantyYears": 15},
        },
        {
            "name": "5 kW Hybrid Solar Inverter (48V)",
            "brand": "Deye / Growatt",
            "model_number": "SUN-5K-SG04LP1",
            "category": "hybrid_inverter",
            "product_type": "equipment",
            "unit_of_measure": "unit",
            "segment_compatibility": "residential",
            "hsn_code": "85044090",
            "default_gst_rate_pct": Decimal("12.00"),
            "specs": {"ratedCapacityKw": 5.0, "mpptCount": 2, "phase": "1-Phase", "efficiencyPct": 97.6, "warrantyYears": 5},
        },
        {
            "name": "4 sq.mm Tinned Copper Solar DC Cable (Red/Black)",
            "brand": "Polycab / Siechem",
            "model_number": "DC-4SQMM-1KV",
            "category": "dc_cable",
            "product_type": "electrical_component",
            "unit_of_measure": "meter",
            "segment_compatibility": "both",
            "hsn_code": "85444999",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {"warrantyYears": 25},
        },
        {
            "name": "4C x 6 sq.mm Armoured AC Cable",
            "brand": "Polycab / Havells",
            "model_number": "AC-4C6SQMM",
            "category": "ac_cable",
            "product_type": "electrical_component",
            "unit_of_measure": "meter",
            "segment_compatibility": "both",
            "hsn_code": "85446090",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {},
        },
        {
            "name": "2-In 2-Out Solar DCDB (1000V SPD + Fuse)",
            "brand": "L&T / Hensel",
            "model_number": "DCDB-2IN2OUT-1000V",
            "category": "dcdb",
            "product_type": "electrical_component",
            "unit_of_measure": "unit",
            "segment_compatibility": "both",
            "hsn_code": "85371000",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {"warrantyYears": 2},
        },
        {
            "name": "Three-Phase ACDB with Type-2 SPD & MCB",
            "brand": "Schneider / ABB",
            "model_number": "ACDB-3PH-32A",
            "category": "acdb",
            "product_type": "electrical_component",
            "unit_of_measure": "unit",
            "segment_compatibility": "both",
            "hsn_code": "85371000",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {"phase": "3-Phase", "warrantyYears": 2},
        },
        {
            "name": "Copper Bonded Earthing Kit (3m Rod + Backfill)",
            "brand": "TruePower / Ashlok",
            "model_number": "EARTH-CB-3M",
            "category": "earthing",
            "product_type": "electrical_component",
            "unit_of_measure": "set",
            "segment_compatibility": "both",
            "hsn_code": "85359090",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {},
        },
        {
            "name": "ESE / Conventional Copper Lightning Arrester",
            "brand": "Indelec / TruePower",
            "model_number": "LA-CU-SPIKE",
            "category": "lightning_protection",
            "product_type": "electrical_component",
            "unit_of_measure": "unit",
            "segment_compatibility": "both",
            "hsn_code": "85354020",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {},
        },
        {
            "name": "MC4 Solar Connector Pair (IP68, 1500V)",
            "brand": "Staubli / Elmex",
            "model_number": "MC4-1500V-PAIR",
            "category": "connectors",
            "product_type": "accessory",
            "unit_of_measure": "set",
            "segment_compatibility": "both",
            "hsn_code": "85369090",
            "default_gst_rate_pct": Decimal("18.00"),
            "specs": {},
        },
    ]
    with portable_atomic():
        for row in defaults:
            db.session.add(SharedProduct(**row))


def import_shared_product_to_company(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    shared_product_id: str,
    selling_price_inr: Decimal = Decimal("0"),
) -> CompanyProduct:
    require_active_workspace_permission(ctx, "products:manage")
    spid = parse_uuid(shared_product_id)
    if not spid:
        raise CatalogServiceError("Invalid shared product ID.")
    sp = db.session.get(SharedProduct, spid)
    if not sp or not sp.is_active:
        raise CatalogServiceError("Shared product not found.")
    cid = uuid.UUID(ctx.company_id)
    dup_shared = db.session.query(CompanyProduct).filter_by(company_id=cid, shared_product_id=sp.id).first()
    if dup_shared:
        raise CatalogServiceError(f"Shared product '{sp.name}' is already in your company catalog.")
    clean_sku = sp.model_number[:64]
    if clean_sku and db.session.query(CompanyProduct).filter_by(company_id=cid, sku=clean_sku).first():
        raise CatalogServiceError(f"SKU '{clean_sku}' already exists in your company catalog.")
    with portable_atomic():
        product = CompanyProduct(
            company_id=cid,
            shared_product_id=sp.id,
            sku=clean_sku,
            name=sp.name,
            brand=sp.brand,
            model_number=sp.model_number,
            category=sp.category,
            product_type=sp.product_type,
            unit_of_measure=sp.unit_of_measure,
            segment_compatibility=sp.segment_compatibility,
            hsn_code=sp.hsn_code,
            gst_rate_pct=sp.default_gst_rate_pct,
            base_selling_price_inr=max(Decimal("0"), selling_price_inr),
            specs=dict(sp.specs or {}),
            is_active=True,
            created_by_id=actor.id,
        )
        db.session.add(product)
    return product


def create_company_product_with_cost(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict,
    purchase_cost_inr: Decimal | None = None,
    internal_pricing_notes: str = "",
) -> CompanyProduct:
    require_active_workspace_permission(ctx, "products:manage")
    if purchase_cost_inr is not None or internal_pricing_notes.strip():
        require_active_workspace_permission(ctx, "products:manage_pricing")

    cid = uuid.UUID(ctx.company_id)
    clean_sku = (data.get("sku") or "").strip()[:64]
    if clean_sku and db.session.query(CompanyProduct).filter_by(company_id=cid, sku=clean_sku).first():
        raise CatalogServiceError(f"SKU '{clean_sku}' already exists in your catalog.")
    specs = _extract_product_specs(data)
    custom_unit = (data.get("unit_of_measure_custom") or "").strip()[:24]
    eff_unit = custom_unit if custom_unit else (data.get("unit_of_measure") or "piece").strip()[:24]
    warranty_months = int(data.get("default_warranty_months") or (int(specs.get("warrantyYears", 5)) * 12 if specs.get("warrantyYears") else 60))
    with portable_atomic():
        product = CompanyProduct(
            company_id=cid,
            preferred_supplier_id=parse_uuid(data.get("preferred_supplier_id")),
            sku=clean_sku,
            name=data["name"].strip()[:160],
            brand=(data.get("brand") or "").strip()[:80],
            model_number=(data.get("model_number") or "").strip()[:80],
            category=data["category"],
            product_type=data.get("product_type") or "equipment",
            unit_of_measure=eff_unit or "piece",
            segment_compatibility=data.get("segment_compatibility") or "both",
            hsn_code=(data.get("hsn_code") or "").strip()[:16],
            gst_rate_pct=Decimal(str(data.get("gst_rate_pct") or "12")),
            base_selling_price_inr=Decimal(str(data.get("base_selling_price_inr") or "0")),
            is_serial_tracked=bool(data.get("is_serial_tracked")),
            default_warranty_months=max(0, warranty_months),
            min_stock_level=max(Decimal("0"), Decimal(str(data.get("min_stock_level") or "0"))),
            reorder_level=max(Decimal("0"), Decimal(str(data.get("reorder_level") or "0"))),
            suggested_reorder_qty=max(Decimal("0"), Decimal(str(data.get("suggested_reorder_qty") or "0"))),
            specs=specs,
            description=(data.get("description") or "").strip(),
            is_active=bool(data.get("is_active", True)),
            created_by_id=actor.id,
        )
        db.session.add(product)
        db.session.flush()
        if purchase_cost_inr is not None or internal_pricing_notes.strip():
            db.session.add(
                CompanyProductCost(
                    company_id=cid,
                    company_product_id=product.id,
                    purchase_cost_inr=purchase_cost_inr,
                    internal_pricing_notes=internal_pricing_notes.strip(),
                    updated_by_id=actor.id,
                )
            )
    return product


def update_company_product_with_cost(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    product: CompanyProduct,
    data: dict,
    purchase_cost_inr: Decimal | None = None,
    internal_pricing_notes: str = "",
    update_cost: bool = False,
) -> CompanyProduct:
    require_active_workspace_permission(ctx, "products:manage")
    if str(product.company_id) != ctx.company_id:
        raise CatalogServiceError("Product not found.")
    if update_cost:
        require_active_workspace_permission(ctx, "products:manage_pricing")

    specs = _extract_product_specs(data)
    clean_sku = (data.get("sku") if "sku" in data else product.sku or "") or ""
    clean_sku = str(clean_sku).strip()[:64]
    if clean_sku and db.session.query(CompanyProduct).filter(
        CompanyProduct.company_id == product.company_id,
        CompanyProduct.sku == clean_sku,
        CompanyProduct.id != product.id,
    ).first():
        raise CatalogServiceError(f"SKU '{clean_sku}' already exists in your catalog.")
    with portable_atomic():
        for f in ("sku", "name", "brand", "model_number", "category", "product_type", "segment_compatibility", "hsn_code", "description"):
            if f in data and data[f] is not None:
                setattr(product, f, str(data[f]).strip())
        custom_unit = (data.get("unit_of_measure_custom") or "").strip()[:24]
        if custom_unit:
            product.unit_of_measure = custom_unit
        elif "unit_of_measure" in data and data["unit_of_measure"]:
            product.unit_of_measure = str(data["unit_of_measure"]).strip()[:24]
        product.specs = specs
        if "preferred_supplier_id" in data:
            product.preferred_supplier_id = parse_uuid(data["preferred_supplier_id"])
        if "gst_rate_pct" in data:
            product.gst_rate_pct = Decimal(str(data["gst_rate_pct"]))
        if "base_selling_price_inr" in data:
            product.base_selling_price_inr = Decimal(str(data["base_selling_price_inr"]))
        if "default_warranty_months" in data and str(data["default_warranty_months"]).strip():
            product.default_warranty_months = max(0, int(data["default_warranty_months"]))
        if "min_stock_level" in data and str(data["min_stock_level"]).strip():
            product.min_stock_level = max(Decimal("0"), Decimal(str(data["min_stock_level"])))
        if "reorder_level" in data and str(data["reorder_level"]).strip():
            product.reorder_level = max(Decimal("0"), Decimal(str(data["reorder_level"])))
        if "suggested_reorder_qty" in data and str(data["suggested_reorder_qty"]).strip():
            product.suggested_reorder_qty = max(Decimal("0"), Decimal(str(data["suggested_reorder_qty"])))
        if "is_serial_tracked" in data:
            product.is_serial_tracked = bool(data["is_serial_tracked"])
        if "is_active" in data:
            product.is_active = bool(data["is_active"])

        if update_cost:
            cost_row = db.session.get(CompanyProductCost, product.id)
            if not cost_row:
                cost_row = CompanyProductCost(company_id=product.company_id, company_product_id=product.id)
                db.session.add(cost_row)
            cost_row.purchase_cost_inr = purchase_cost_inr
            cost_row.internal_pricing_notes = internal_pricing_notes.strip()
            cost_row.updated_by_id = actor.id
    return product


def _validate_supplier_fields(data: dict) -> tuple[str, str, str, int]:
    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise CatalogServiceError("Enter a valid 15-character Indian GSTIN.")
    pan = (data.get("pan") or "").strip().upper()
    if pan and not PAN_PATTERN.match(pan):
        raise CatalogServiceError("Enter a valid 10-character PAN (e.g. AABCU9603R).")
    cat = (data.get("supplier_category") or "distributor").strip()
    if cat not in dict(SUPPLIER_CATEGORIES):
        cat = "distributor"
    try:
        terms = max(0, min(365, int(str(data.get("payment_terms_days") or "30").strip())))
    except ValueError:
        terms = 30
    return gstin, pan, cat, terms


def create_supplier(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict) -> Supplier:
    require_active_workspace_permission(ctx, "suppliers:manage")
    name = (data.get("name") or "").strip()
    if len(name) < 2:
        raise CatalogServiceError("Supplier name is required.")
    gstin, pan, sup_cat, terms_days = _validate_supplier_fields(data)

    cid = uuid.UUID(ctx.company_id)
    if db.session.query(Supplier).filter(Supplier.company_id == cid, Supplier.name.ilike(name)).first():
        raise CatalogServiceError(f"Supplier '{name}' already exists.")

    with portable_atomic():
        sup = Supplier(
            company_id=cid,
            name=name[:160],
            contact_person=(data.get("contact_person") or "").strip()[:120],
            phone=(data.get("phone") or "").strip()[:20],
            email=(data.get("email") or "").strip()[:254],
            gstin=gstin,
            pan=pan,
            supplier_category=sup_cat,
            products_supplied=(data.get("products_supplied") or "").strip()[:400],
            city=(data.get("city") or "").strip()[:80],
            state=(data.get("state") or "").strip()[:80],
            pin_code=(data.get("pin_code") or "").strip()[:10],
            address=(data.get("address") or "").strip()[:300],
            payment_terms_days=terms_days,
            tds_applicable=bool(data.get("tds_applicable") in (True, "on", "true", "1")),
            default_tds_section=(data.get("default_tds_section") or "none").strip()[:24],
            bank_name=(data.get("bank_name") or "").strip()[:120],
            bank_account_no=(data.get("bank_account_no") or "").strip()[:32],
            ifsc=(data.get("ifsc") or "").strip().upper()[:16],
            notes=(data.get("notes") or "").strip(),
            created_by_id=actor.id,
        )
        db.session.add(sup)
    return sup


def update_supplier(*, ctx: WorkspaceAuthorizationContext, supplier: Supplier, data: dict) -> Supplier:
    require_active_workspace_permission(ctx, "suppliers:manage")
    if str(supplier.company_id) != ctx.company_id:
        raise CatalogServiceError("Supplier not found.")
    name = (data.get("name") or "").strip()
    if len(name) < 2:
        raise CatalogServiceError("Supplier name is required.")
    merged = {
        "gstin": data["gstin"] if "gstin" in data else supplier.gstin,
        "pan": data["pan"] if "pan" in data else supplier.pan,
        "supplier_category": data["supplier_category"] if "supplier_category" in data else supplier.supplier_category,
        "payment_terms_days": data["payment_terms_days"] if "payment_terms_days" in data else supplier.payment_terms_days,
    }
    gstin, pan, sup_cat, terms_days = _validate_supplier_fields(merged)

    cid = uuid.UUID(ctx.company_id)
    dup = (
        db.session.query(Supplier)
        .filter(Supplier.company_id == cid, Supplier.name.ilike(name), Supplier.id != supplier.id)
        .first()
    )
    if dup:
        raise CatalogServiceError(f"Supplier '{name}' already exists.")

    with portable_atomic():
        supplier.name = name[:160]
        if "contact_person" in data:
            supplier.contact_person = (data.get("contact_person") or "").strip()[:120]
        if "phone" in data:
            supplier.phone = (data.get("phone") or "").strip()[:20]
        if "email" in data:
            supplier.email = (data.get("email") or "").strip()[:254]
        supplier.gstin = gstin
        supplier.pan = pan
        supplier.supplier_category = sup_cat
        if "products_supplied" in data:
            supplier.products_supplied = (data.get("products_supplied") or "").strip()[:400]
        if "city" in data:
            supplier.city = (data.get("city") or "").strip()[:80]
        if "state" in data:
            supplier.state = (data.get("state") or "").strip()[:80]
        if "pin_code" in data:
            supplier.pin_code = (data.get("pin_code") or "").strip()[:10]
        if "address" in data:
            supplier.address = (data.get("address") or "").strip()[:300]
        supplier.payment_terms_days = terms_days
        if "tds_applicable" in data:
            supplier.tds_applicable = bool(data.get("tds_applicable") in (True, "on", "true", "1"))
        if "default_tds_section" in data:
            supplier.default_tds_section = (data.get("default_tds_section") or "none").strip()[:24]
        if "bank_name" in data:
            supplier.bank_name = (data.get("bank_name") or "").strip()[:120]
        if "bank_account_no" in data:
            supplier.bank_account_no = (data.get("bank_account_no") or "").strip()[:32]
        if "ifsc" in data:
            supplier.ifsc = (data.get("ifsc") or "").strip().upper()[:16]
        if "notes" in data:
            supplier.notes = (data.get("notes") or "").strip()
        if "is_active" in data:
            supplier.is_active = bool(data["is_active"])
    return supplier
