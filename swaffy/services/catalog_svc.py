"""Products, restricted purchase costs, and Supplier services."""
from __future__ import annotations

import uuid
from decimal import Decimal

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import CompanyProduct, CompanyProductCost, SharedProduct, Supplier, User
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..validators import GSTIN_PATTERN, parse_uuid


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
            unit_of_measure=data.get("unit_of_measure") or "piece",
            segment_compatibility=data.get("segment_compatibility") or "both",
            hsn_code=(data.get("hsn_code") or "").strip()[:16],
            gst_rate_pct=Decimal(str(data.get("gst_rate_pct") or "12")),
            base_selling_price_inr=Decimal(str(data.get("base_selling_price_inr") or "0")),
            is_serial_tracked=bool(data.get("is_serial_tracked")),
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
        for f in ("sku", "name", "brand", "model_number", "category", "product_type", "unit_of_measure", "segment_compatibility", "hsn_code", "description"):
            if f in data and data[f] is not None:
                setattr(product, f, str(data[f]).strip())
        product.specs = specs
        if "preferred_supplier_id" in data:
            product.preferred_supplier_id = parse_uuid(data["preferred_supplier_id"])
        if "gst_rate_pct" in data:
            product.gst_rate_pct = Decimal(str(data["gst_rate_pct"]))
        if "base_selling_price_inr" in data:
            product.base_selling_price_inr = Decimal(str(data["base_selling_price_inr"]))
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


def create_supplier(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict) -> Supplier:
    require_active_workspace_permission(ctx, "suppliers:manage")
    name = (data.get("name") or "").strip()
    if len(name) < 2:
        raise CatalogServiceError("Supplier name is required.")
    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise CatalogServiceError("Enter a valid 15-character Indian GSTIN.")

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
            city=(data.get("city") or "").strip()[:80],
            state=(data.get("state") or "").strip()[:80],
            address=(data.get("address") or "").strip()[:300],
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
    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise CatalogServiceError("Enter a valid 15-character Indian GSTIN.")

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
        supplier.contact_person = (data.get("contact_person") or "").strip()[:120]
        supplier.phone = (data.get("phone") or "").strip()[:20]
        supplier.email = (data.get("email") or "").strip()[:254]
        supplier.gstin = gstin
        supplier.city = (data.get("city") or "").strip()[:80]
        supplier.state = (data.get("state") or "").strip()[:80]
        supplier.address = (data.get("address") or "").strip()[:300]
        supplier.notes = (data.get("notes") or "").strip()
        if "is_active" in data:
            supplier.is_active = bool(data["is_active"])
    return supplier
