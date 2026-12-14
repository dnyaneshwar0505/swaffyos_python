"""Workspace onboarding, user registration, and team membership services."""
from __future__ import annotations

from decimal import Decimal
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from flask import current_app
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from sqlalchemy.exc import IntegrityError

from ..constants import BUSINESS_TYPES, COMPANY_ROLES, MEMBERSHIP_STATUSES
from ..portals import TENANT_PORTAL_KEYS
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    BrandingPreset,
    Company,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    CompanyMembership,
    CompanySettings,
    Profile,
    SystemSetting,
    User,
)
from ..security import (
    WorkspaceAuthorizationContext,
    can_manage_target_role,
    hash_password,
    require_active_workspace_permission,
    verify_password,
)
from ..sockets import emit_workspace_event
from ..validators import (
    GSTIN_PATTERN,
    IFSC_PATTERN,
    PAN_PATTERN,
    PIN_CODE_PATTERN,
    derive_base_company_slug,
    generate_slug_suffix,
    is_valid_company_slug,
    is_valid_media_url,
    is_valid_phone,
    parse_uuid,
)


class WorkspaceServiceError(Exception):
    pass


def register_user(*, email: str, password: str, full_name: str, phone: str = "") -> User:
    clean_email = email.strip().lower()
    if not clean_email or "@" not in clean_email:
        raise WorkspaceServiceError("Enter a valid work email address.")
    if len(password) < 8:
        raise WorkspaceServiceError("Password must be at least 8 characters.")
    if len(full_name.strip()) < 2:
        raise WorkspaceServiceError("Full name must be at least 2 characters.")

    with portable_atomic():
        if db.session.query(User).filter_by(email=clean_email).first():
            raise WorkspaceServiceError("An account with this work email already exists.")
        user = User(email=clean_email, password_hash=hash_password(password), is_active=True)
        db.session.add(user)
        db.session.flush()
        db.session.add(
            Profile(
                user_id=user.id,
                full_name=full_name.strip()[:120],
                email=clean_email,
                phone=phone.strip()[:20] or None,
            )
        )
    return user


def create_company_workspace(
    *,
    owner: User,
    company_name: str,
    business_type: str,
    contact_email: str,
    contact_phone: str,
    company_slug: str = "",
    city: str = "",
    state: str = "",
    owner_full_name: str = "",
    owner_phone: str = "",
    extra: dict[str, Any] | None = None,
    logo_file=None,
) -> Company:
    clean_name = company_name.strip()
    if not (2 <= len(clean_name) <= 120):
        raise WorkspaceServiceError("Company name must be between 2 and 120 characters.")
    if business_type not in BUSINESS_TYPES:
        raise WorkspaceServiceError("Select residential, commercial, or both.")
    if not is_valid_phone(contact_phone):
        raise WorkspaceServiceError("Company phone must be 7–20 valid phone characters.")

    clean_slug = company_slug.strip().lower()
    if clean_slug and not is_valid_company_slug(clean_slug):
        raise WorkspaceServiceError("Workspace slug must be 2–80 lowercase letters, numbers, and hyphens.")

    ex = extra or {}
    gstin = str(ex.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise WorkspaceServiceError("Enter a valid 15-character GSTIN (or leave blank to skip).")
    pin_code = str(ex.get("pin_code") or "").strip()
    if pin_code and not PIN_CODE_PATTERN.match(pin_code):
        raise WorkspaceServiceError("Enter a valid 6-digit PIN code (or leave blank to skip).")
    pan = str(ex.get("pan") or "").strip().upper()
    if pan and not PAN_PATTERN.match(pan):
        raise WorkspaceServiceError("Enter a valid 10-character PAN (or leave blank to skip).")
    ifsc = str(ex.get("ifsc") or "").strip().upper()
    if ifsc and not IFSC_PATTERN.match(ifsc):
        raise WorkspaceServiceError("Enter a valid 11-character IFSC code (or leave blank to skip).")

    raw_accent = str(ex.get("accent_color") or "#fc012e").strip()
    accent_color = raw_accent if re.match(r"^#[0-9a-fA-F]{6}$", raw_accent) else "#fc012e"
    legal_name = str(ex.get("legal_name") or clean_name).strip()[:160]
    tagline = str(ex.get("tagline") or "ENGINEERED ENERGY SYSTEMS").strip()[:200]
    cin = str(ex.get("cin") or "").strip().upper()[:32]
    reg_address = str(ex.get("registered_address") or "").strip()[:400]
    website = str(ex.get("website") or "").strip()[:254]
    state_code = str(ex.get("state_code") or "27-MH").strip()[:16]
    bank_name = str(ex.get("bank_name") or "").strip()[:120]
    beneficiary = str(ex.get("beneficiary_name") or legal_name).strip()[:160]
    account_no = str(ex.get("account_number") or "").strip()[:32]
    upi_vpa = str(ex.get("upi_vpa") or "").strip()[:120]
    sig_name = str(ex.get("signatory_name") or owner_full_name or "").strip()[:120]
    sig_desig = str(ex.get("signatory_designation") or "Authorized Signatory").strip()[:120]

    with portable_atomic():
        if clean_slug:
            if db.session.query(Company).filter_by(slug=clean_slug).first():
                raise WorkspaceServiceError("Workspace slug is already in use.")
            chosen_slug = clean_slug
        else:
            base = derive_base_company_slug(clean_name)
            chosen_slug = ""
            for attempt in range(6):
                candidate = base if attempt == 0 else f"{base}-{generate_slug_suffix()}"
                if not db.session.query(Company).filter_by(slug=candidate).first():
                    chosen_slug = candidate
                    break
            if not chosen_slug:
                raise WorkspaceServiceError("Could not allocate a unique company slug.")

        profile = db.session.get(Profile, owner.id)
        if not profile:
            profile = Profile(user_id=owner.id, email=owner.email)
            db.session.add(profile)
        if owner_full_name.strip():
            profile.full_name = owner_full_name.strip()[:120]
        if owner_phone.strip():
            profile.phone = owner_phone.strip()[:20]

        company = Company(
            name=clean_name,
            slug=chosen_slug,
            subtitle=(str(ex.get("subtitle") or "OPERATIONS PLATFORM").strip()[:120] or "OPERATIONS PLATFORM"),
            business_type=business_type,
            owner_user_id=owner.id,
            contact_email=contact_email.strip().lower(),
            contact_phone=contact_phone.strip(),
            city=city.strip()[:80],
            state=state.strip()[:80],
            hq_location=(str(ex.get("hq_location") or city or "PUNE").strip().upper()[:120] or "PUNE"),
            tagline=tagline,
            primary_color=accent_color,
            enabled_portals_json=list(TENANT_PORTAL_KEYS),
            status="active",
        )
        try:
            db.session.add(company)
            db.session.flush()
        except IntegrityError as exc:
            raise WorkspaceServiceError("Workspace slug is already in use.") from exc

        logo_url = ""
        if logo_file and getattr(logo_file, "filename", ""):
            from .letterhead_svc import LetterheadServiceError, save_stationery_asset

            try:
                logo_url = save_stationery_asset(company_id=str(company.id), file_storage=logo_file, kind="logo")
                company.logo_url = logo_url
            except LetterheadServiceError as exc:
                raise WorkspaceServiceError(str(exc)) from exc

        db.session.add(
            CompanyMembership(
                company_id=company.id,
                user_id=owner.id,
                role="owner",
                status="active",
                joined_at=datetime.now(timezone.utc),
            )
        )
        db.session.add(CompanySettings(company_id=company.id))

        db.session.add(
            CompanyBusinessProfile(
                company_id=company.id,
                legal_name=legal_name,
                gstin=gstin or None,
                registered_address=reg_address or None,
                city=city.strip()[:80] or None,
                state=state.strip()[:80] or None,
                pin_code=pin_code or None,
                contact_email=contact_email.strip().lower(),
                contact_phone=contact_phone.strip(),
                signatory_name=sig_name or None,
                signatory_designation=sig_desig or None,
                logo_url=logo_url or None,
                primary_color=accent_color,
            )
        )
        db.session.add(
            CompanyFinancialProfile(
                company_id=company.id,
                pan=pan or None,
                bank_account_holder_name=beneficiary or None,
                bank_name=bank_name or None,
                bank_account_number=account_no or None,
                bank_ifsc_code=ifsc or None,
                updated_by_id=owner.id,
            )
        )

        full_addr = ", ".join(p for p in (reg_address, city.strip(), state.strip(), pin_code) if p)
        lh_cfg = {
            "brand_name": clean_name,
            "legal_name": legal_name,
            "tagline": tagline,
            "cin": cin,
            "gstin": gstin,
            "pan": pan,
            "state_code": state_code,
            "address": full_addr,
            "phone": contact_phone.strip(),
            "support_phone": "",
            "website": website,
            "email": contact_email.strip().lower(),
            "footer_tagline": "PEOPLE | NETWORKS | POSSIBILITIES",
            "logo_url": logo_url,
            "watermark_url": logo_url,
            "watermark_enabled": True,
            "watermark_opacity": 0.08,
            "watermark_diameter": 320,
            "bank_name": bank_name,
            "bank_branch": "",
            "beneficiary_name": beneficiary,
            "account_number": account_no,
            "ifsc": ifsc,
            "account_type": "Current",
            "upi_vpa": upi_vpa,
            "signatory_name": sig_name,
            "signatory_designation": sig_desig,
            "accent_color": accent_color,
            "secondary_color": "#1b2432",
        }
        db.session.add(
            SystemSetting(
                company_id=company.id,
                setting_key="letterhead_config",
                setting_value=lh_cfg,
                updated_by_id=owner.id,
            )
        )
        db.session.add(
            BrandingPreset(
                company_id=company.id,
                preset_name=f"{clean_name} (Primary)",
                is_default=True,
                brand_name=clean_name,
                legal_name=legal_name,
                tagline=tagline,
                cin=cin,
                gstin=gstin,
                pan=pan,
                state_code=state_code,
                address=full_addr,
                phone=contact_phone.strip(),
                support_phone="",
                website=website,
                email=contact_email.strip().lower(),
                footer_tagline="PEOPLE | NETWORKS | POSSIBILITIES",
                logo_url=logo_url,
                watermark_url=logo_url,
                watermark_enabled=True,
                watermark_opacity=Decimal("0.08"),
                watermark_diameter=320,
                bank_name=bank_name,
                bank_branch="",
                beneficiary_name=beneficiary,
                account_number=account_no,
                ifsc=ifsc,
                account_type="Current",
                upi_vpa=upi_vpa,
                signatory_name=sig_name,
                signatory_designation=sig_desig,
                accent_color=accent_color,
                secondary_color="#1b2432",
                created_by_id=owner.id,
            )
        )
    return company


def add_or_update_company_member(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    target_email: str,
    target_role: str,
    target_status: str = "active",
    full_name: str = "",
    phone: str = "",
    initial_password: str = "",
) -> CompanyMembership:
    require_active_workspace_permission(ctx, "team:manage_members")
    if target_role not in COMPANY_ROLES or target_status not in MEMBERSHIP_STATUSES:
        raise WorkspaceServiceError("Invalid team role or status.")
    if not can_manage_target_role(ctx.role, target_role):
        raise WorkspaceServiceError(f"Role '{ctx.role}' cannot assign role '{target_role}'.")

    clean_email = target_email.strip().lower()
    if not clean_email or "@" not in clean_email:
        raise WorkspaceServiceError("Enter a valid team member email.")

    clean_name = full_name.strip()[:120]
    clean_phone = phone.strip()[:20]
    if clean_phone and not is_valid_phone(clean_phone):
        raise WorkspaceServiceError("Phone number must be 7–20 valid phone characters.")
    if initial_password and len(initial_password) < 8:
        raise WorkspaceServiceError("Initial password must be at least 8 characters.")

    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        target_user = db.session.query(User).filter_by(email=clean_email).first()
        if not target_user:
            target_user = User(
                email=clean_email,
                password_hash=hash_password(initial_password) if initial_password else "",
                is_active=True,
            )
            db.session.add(target_user)
            db.session.flush()
            db.session.add(
                Profile(
                    user_id=target_user.id,
                    email=clean_email,
                    full_name=clean_name or None,
                    phone=clean_phone or None,
                )
            )
        else:
            if initial_password:
                if target_user.password_hash:
                    raise WorkspaceServiceError(
                        "This email already has an active password. Leave Initial Password blank to update their role or status."
                    )
                target_user.password_hash = hash_password(initial_password)
            prof = db.session.get(Profile, target_user.id)
            if not prof:
                prof = Profile(user_id=target_user.id, email=clean_email)
                db.session.add(prof)
            if clean_name:
                prof.full_name = clean_name
            if clean_phone:
                prof.phone = clean_phone

        existing = db.session.execute(
            lock_select(
                db.select(CompanyMembership).filter_by(company_id=cid, user_id=target_user.id)
            )
        ).scalar_one_or_none()

        if existing:
            if existing.role == "owner":
                raise WorkspaceServiceError("Owner membership cannot be modified here.")
            if existing.role == "company_admin" and ctx.role != "owner":
                raise WorkspaceServiceError("Only workspace owner can modify Company Admin.")
            existing.role = target_role
            existing.status = target_status
            if target_status == "active" and existing.joined_at is None:
                existing.joined_at = datetime.now(timezone.utc)
            membership = existing
        else:
            comp_rec = db.session.get(Company, cid)
            if comp_rec and comp_rec.max_users:
                cur_count = db.session.query(CompanyMembership).filter_by(company_id=cid).count()
                if cur_count >= comp_rec.max_users:
                    raise WorkspaceServiceError(f"Company user limit ({comp_rec.max_users}) reached. Contact Platform Admin to upgrade.")
            membership = CompanyMembership(
                company_id=cid,
                user_id=target_user.id,
                role=target_role,
                status=target_status,
                invited_by_id=actor.id,
                joined_at=datetime.now(timezone.utc) if target_status == "active" else None,
            )
            db.session.add(membership)

    emit_workspace_event(ctx.company_id, "team_updated", f"Updated {clean_email}", f"Role: {target_role}")
    return membership


def create_signed_action_token(purpose: str, user_id: uuid.UUID) -> str:
    s = URLSafeTimedSerializer(current_app.config["SECRET_KEY"], salt=f"swaffy-{purpose}")
    return s.dumps(str(user_id))


def verify_signed_action_token(purpose: str, token: str, max_age_seconds: int = 3600) -> uuid.UUID | None:
    if not token or len(token) > 512:
        return None
    s = URLSafeTimedSerializer(current_app.config["SECRET_KEY"], salt=f"swaffy-{purpose}")
    try:
        raw = s.loads(token, max_age=max_age_seconds)
        return parse_uuid(raw)
    except (BadSignature, SignatureExpired):
        return None


def update_user_profile(*, user: User, full_name: str, phone: str, avatar_url: str = "") -> Profile:
    clean_avatar = avatar_url.strip()
    if clean_avatar and not is_valid_media_url(clean_avatar):
        raise WorkspaceServiceError("Avatar URL must be a valid HTTPS URL.")
    clean_phone = phone.strip()
    if clean_phone and not is_valid_phone(clean_phone):
        raise WorkspaceServiceError("Phone number must be 7–20 valid phone characters.")
    with portable_atomic():
        prof = db.session.get(Profile, user.id)
        if not prof:
            prof = Profile(user_id=user.id, email=user.email)
            db.session.add(prof)
        prof.full_name = full_name.strip()[:120] or None
        prof.phone = clean_phone[:20] or None
        prof.avatar_url = clean_avatar[:500] or None
    return prof


def change_user_password(*, user: User, current_password: str, new_password: str) -> None:
    if len(new_password) < 8:
        raise WorkspaceServiceError("New password must be at least 8 characters.")
    if user.password_hash and not verify_password(user.password_hash, current_password):
        raise WorkspaceServiceError("Current password is incorrect.")
    with portable_atomic():
        user.password_hash = hash_password(new_password)


def update_company_workspace_settings(*, ctx: WorkspaceAuthorizationContext, company: Company, data: dict, logo_file=None) -> Company:
    require_active_workspace_permission(ctx, "company:manage_settings")
    if str(company.id) != ctx.company_id:
        raise WorkspaceServiceError("Workspace not found.")
    clean_name = (data.get("name") or "").strip()
    if not (2 <= len(clean_name) <= 120):
        raise WorkspaceServiceError("Workspace name must be 2–120 characters.")
    btype = data.get("business_type") or company.business_type
    if btype not in BUSINESS_TYPES:
        raise WorkspaceServiceError("Invalid business type.")
    cphone = (data.get("contact_phone") or "").strip()
    if not is_valid_phone(cphone):
        raise WorkspaceServiceError("Contact phone must be 7–20 valid phone characters.")
    clear_logo = str(data.get("clear_logo") or "") == "1"
    logo = ""
    if logo_file and getattr(logo_file, "filename", ""):
        from .letterhead_svc import LetterheadServiceError, save_stationery_asset

        try:
            logo = save_stationery_asset(company_id=str(company.id), file_storage=logo_file, kind="logo")
        except LetterheadServiceError as exc:
            raise WorkspaceServiceError(str(exc)) from exc
    elif not clear_logo:
        logo = (data.get("logo_url") or "").strip()
        if logo and not (logo.startswith("/static/") or is_valid_media_url(logo)):
            raise WorkspaceServiceError("Logo URL must be a valid HTTPS URL or local /static/ upload.")

    with portable_atomic():
        company.name = clean_name
        company.subtitle = (data.get("subtitle") or company.subtitle or "OPERATIONS PLATFORM").strip()[:120]
        company.business_type = btype
        company.contact_email = (data.get("contact_email") or company.contact_email).strip().lower()[:254]
        company.contact_phone = cphone[:20]
        company.city = (data.get("city") or "").strip()[:80]
        company.state = (data.get("state") or "").strip()[:80]
        hq_in = (data.get("hq_location") or "").strip().upper()
        if hq_in:
            company.hq_location = hq_in[:120]
        elif company.city and not company.hq_location:
            company.hq_location = company.city.upper()[:120]
        tagline_in = (data.get("tagline") or "").strip().upper()
        if tagline_in:
            company.tagline = tagline_in[:200]
        raw_color = (data.get("primary_color") or "").strip()
        if re.match(r"^#[0-9a-fA-F]{6}$", raw_color):
            company.primary_color = raw_color
        company.logo_url = logo[:500] or None

        cs = db.session.get(CompanySettings, company.id)
        if not cs:
            cs = CompanySettings(company_id=company.id)
            db.session.add(cs)
        cs.currency_code = ((data.get("currency_code") or "INR").strip().upper() or "INR")[:8]
        cs.timezone = (data.get("timezone") or "Asia/Kolkata").strip()[:64] or "Asia/Kolkata"

        if raw_color or logo or clear_logo:
            bp = db.session.get(CompanyBusinessProfile, company.id)
            if not bp:
                bp = CompanyBusinessProfile(
                    company_id=company.id,
                    legal_name=company.name,
                    contact_email=company.contact_email,
                    contact_phone=company.contact_phone,
                    city=company.city,
                    state=company.state,
                )
                db.session.add(bp)
            if re.match(r"^#[0-9a-fA-F]{6}$", raw_color):
                bp.primary_color = raw_color[:7]
            if clear_logo:
                bp.logo_url = None
            elif logo:
                bp.logo_url = logo[:500]
    return company


def transfer_workspace_ownership(*, ctx: WorkspaceAuthorizationContext, actor: User, target_membership_id: str) -> CompanyMembership:
    if ctx.role != "owner":
        raise WorkspaceServiceError("Only the current workspace owner can transfer ownership.")
    mid = parse_uuid(target_membership_id)
    if not mid:
        raise WorkspaceServiceError("Select a valid team member.")
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        company = db.session.execute(lock_select(db.select(Company).filter_by(id=cid))).scalar_one()
        current_owner_m = db.session.execute(
            lock_select(db.select(CompanyMembership).filter_by(company_id=cid, user_id=actor.id, role="owner", status="active"))
        ).scalar_one_or_none()
        target_m = db.session.execute(
            lock_select(db.select(CompanyMembership).filter_by(id=mid, company_id=cid, status="active"))
        ).scalar_one_or_none()
        if not current_owner_m or not target_m:
            raise WorkspaceServiceError("Both current owner and target member must be active workspace members.")
        if target_m.id == current_owner_m.id:
            raise WorkspaceServiceError("Selected member is already the owner.")

        # Demote current owner BEFORE promoting new owner to satisfy partial unique index uq_company_single_active_owner
        current_owner_m.role = "company_admin"
        db.session.flush()
        target_m.role = "owner"
        company.owner_user_id = target_m.user_id

    emit_workspace_event(ctx.company_id, "team_updated", "Ownership transferred", str(target_m.user.email))
    return target_m


def _load_manageable_member_locked(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    membership_id: str,
) -> CompanyMembership:
    require_active_workspace_permission(ctx, "team:manage_members")
    mid = parse_uuid(membership_id)
    if not mid:
        raise WorkspaceServiceError("Invalid membership ID.")
    cid = uuid.UUID(ctx.company_id)
    m = db.session.execute(
        lock_select(db.select(CompanyMembership).filter_by(id=mid, company_id=cid))
    ).scalar_one_or_none()
    if not m:
        raise WorkspaceServiceError("Membership not found.")
    if m.role == "owner":
        raise WorkspaceServiceError("Workspace owner cannot be modified here. Transfer ownership first.")
    if m.user_id == actor.id:
        raise WorkspaceServiceError("You cannot modify your own membership here.")
    if not can_manage_target_role(ctx.role, m.role):
        raise WorkspaceServiceError(f"Role '{ctx.role}' cannot modify a '{m.role}'.")
    return m


def remove_company_member(*, ctx: WorkspaceAuthorizationContext, actor: User, membership_id: str) -> None:
    require_active_workspace_permission(ctx, "team:manage_members")
    with portable_atomic():
        m = _load_manageable_member_locked(ctx=ctx, actor=actor, membership_id=membership_id)
        db.session.delete(m)
    emit_workspace_event(ctx.company_id, "team_updated", "Team member removed", str(m.id))


def set_company_member_status(*, ctx: WorkspaceAuthorizationContext, actor: User, membership_id: str, target_status: str) -> CompanyMembership:
    require_active_workspace_permission(ctx, "team:manage_members")
    if target_status not in MEMBERSHIP_STATUSES:
        raise WorkspaceServiceError("Invalid status.")
    with portable_atomic():
        m = _load_manageable_member_locked(ctx=ctx, actor=actor, membership_id=membership_id)
        m.status = target_status
        if target_status == "active" and m.joined_at is None:
            m.joined_at = datetime.now(timezone.utc)
    emit_workspace_event(ctx.company_id, "team_updated", "Member status updated", f"Status: {target_status}")
    return m


def set_company_member_role(*, ctx: WorkspaceAuthorizationContext, actor: User, membership_id: str, target_role: str) -> CompanyMembership:
    require_active_workspace_permission(ctx, "team:manage_members")
    if target_role not in COMPANY_ROLES or not can_manage_target_role(ctx.role, target_role):
        raise WorkspaceServiceError(f"Role '{ctx.role}' cannot assign role '{target_role}'.")
    with portable_atomic():
        m = _load_manageable_member_locked(ctx=ctx, actor=actor, membership_id=membership_id)
        m.role = target_role
    emit_workspace_event(ctx.company_id, "team_updated", "Member role updated", f"Role: {target_role}")
    return m


def regenerate_member_invite_token(*, ctx: WorkspaceAuthorizationContext, actor: User, membership_id: str) -> tuple[str, str]:
    require_active_workspace_permission(ctx, "team:manage_members")
    with portable_atomic():
        m = _load_manageable_member_locked(ctx=ctx, actor=actor, membership_id=membership_id)
        if m.status == "suspended":
            raise WorkspaceServiceError("Activate suspended member before generating an invite link.")
        if m.user.password_hash:
            raise WorkspaceServiceError("This member has already set a password and can sign in directly.")
        email = m.user.email
        uid = m.user_id
    return email, create_signed_action_token("invite", uid)
