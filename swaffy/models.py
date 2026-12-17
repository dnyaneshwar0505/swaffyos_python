"""Unified SQLAlchemy 2.0 domain models (SQLite dev + PostgreSQL prod portable)."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .extensions import db


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


# ==============================================================================
# 1. CORE IDENTITY, WORKSPACES & RBAC
# ==============================================================================
class User(db.Model):
    __tablename__ = "auth_users"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(254), unique=True, nullable=False, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_super_admin: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    default_company_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("companies.id", ondelete="SET NULL", use_alter=True, name="fk_auth_users_default_company_id"),
        nullable=True,
    )
    email_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    totp_secret_enc: Mapped[str] = mapped_column(Text, default="", nullable=False)
    totp_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    totp_backup_codes_hash: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    session_valid_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    failed_login_attempts: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    profile: Mapped["Profile | None"] = relationship(back_populates="user", uselist=False, cascade="all, delete-orphan")
    memberships: Mapped[list["CompanyMembership"]] = relationship(
        back_populates="user", foreign_keys="CompanyMembership.user_id", cascade="all, delete-orphan"
    )
    sessions: Mapped[list["UserSession"]] = relationship(back_populates="user", cascade="all, delete-orphan")


class UserSession(db.Model):
    __tablename__ = "user_sessions"
    __table_args__ = (Index("ix_user_sessions_user_active", "user_id", "revoked_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False)
    token_jti: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    ip_address: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    user_agent: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    user: Mapped["User"] = relationship(back_populates="sessions")


class Profile(db.Model):
    __tablename__ = "profiles"

    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), primary_key=True
    )
    full_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    email: Mapped[str | None] = mapped_column(String(254), nullable=True)
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    designation: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    city: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    avatar_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    user: Mapped["User"] = relationship(back_populates="profile")

    @property
    def display_name(self) -> str:
        if self.full_name and self.full_name.strip():
            return self.full_name.strip()
        if self.email:
            return self.email.split("@")[0]
        return "Team member"


class Company(db.Model):
    __tablename__ = "companies"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    slug: Mapped[str] = mapped_column(String(80), unique=True, nullable=False, index=True)
    subtitle: Mapped[str] = mapped_column(String(120), default="OPERATIONS PLATFORM", server_default="OPERATIONS PLATFORM", nullable=False)
    business_type: Mapped[str] = mapped_column(String(20), nullable=False)
    owner_user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="RESTRICT"), nullable=False
    )
    contact_email: Mapped[str] = mapped_column(String(254), nullable=False)
    contact_phone: Mapped[str] = mapped_column(String(20), nullable=False)
    city: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    hq_location: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    tagline: Mapped[str] = mapped_column(String(200), default="CONNECTING TEAMS FASTER", server_default="CONNECTING TEAMS FASTER", nullable=False)
    primary_color: Mapped[str] = mapped_column(String(7), default="#0085fe", server_default="#0085fe", nullable=False)
    enabled_portals_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    logo_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    subscription_tier: Mapped[str] = mapped_column(String(32), default="enterprise", server_default="enterprise", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", server_default="active", nullable=False)
    max_users: Mapped[int] = mapped_column(Integer, default=100, server_default="100", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_companies_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    memberships: Mapped[list["CompanyMembership"]] = relationship(back_populates="company", cascade="all, delete-orphan")
    settings: Mapped["CompanySettings | None"] = relationship(back_populates="company", uselist=False, cascade="all, delete-orphan")


class Role(db.Model):
    __tablename__ = "roles"
    __table_args__ = (
        UniqueConstraint("company_id", "slug", name="uq_roles_company_slug"),
        Index("ix_roles_company_active", "company_id", "is_deleted"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=True
    )
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(String(300), default="", server_default="", nullable=False)
    color: Mapped[str] = mapped_column(String(16), default="#0ea5e9", server_default="#0ea5e9", nullable=False)
    permissions_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    portals_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    is_system: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    is_deleted: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyMembership(db.Model):
    __tablename__ = "company_memberships"
    __table_args__ = (
        UniqueConstraint("company_id", "user_id", name="uq_company_membership_company_user"),
        Index("ix_company_memberships_user_status", "user_id", "status"),
        Index(
            "uq_company_single_active_owner",
            "company_id",
            unique=True,
            sqlite_where=text("role = 'owner' AND status = 'active'"),
            postgresql_where=text("role = 'owner' AND status = 'active'"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False
    )
    role: Mapped[str] = mapped_column(String(64), nullable=False)
    role_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("roles.id", ondelete="SET NULL", use_alter=True, name="fk_memberships_role_id"), nullable=True
    )
    status: Mapped[str] = mapped_column(String(16), default="active", nullable=False)
    permissions_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    portals_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    hidden_portals_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    hidden_pages_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    assigned_branch_id: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    assigned_store_id: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    assigned_department_id: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    invited_email: Mapped[str] = mapped_column(String(254), default="", server_default="", nullable=False)
    invited_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True
    )
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_memberships_updated_by_id"), nullable=True
    )
    joined_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    company: Mapped["Company"] = relationship(back_populates="memberships")
    user: Mapped["User"] = relationship(back_populates="memberships", foreign_keys=[user_id])


class CompanySettings(db.Model):
    __tablename__ = "company_settings"

    company_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True
    )
    currency_code: Mapped[str] = mapped_column(String(8), default="INR", nullable=False)
    timezone: Mapped[str] = mapped_column(String(64), default="Asia/Kolkata", nullable=False)
    financial_year_start_month: Mapped[int] = mapped_column(Integer, default=4, server_default="4", nullable=False)
    default_tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", server_default="intra_state_cgst_sgst", nullable=False)
    calculator_defaults_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    theme_mode: Mapped[str] = mapped_column(String(20), default="standard", server_default="standard", nullable=False)
    brand_palette_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_company_settings_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    company: Mapped["Company"] = relationship(back_populates="settings")


# ==============================================================================
# 2. CRM LEADS & SITE SURVEYS
# ==============================================================================
class Lead(db.Model):
    __tablename__ = "leads"
    __table_args__ = (
        Index("ix_leads_company_status", "company_id", "status"),
        Index("ix_leads_company_assigned", "company_id", "assigned_to_id"),
        Index("ix_leads_company_phone", "company_id", "phone"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    customer_name: Mapped[str] = mapped_column(String(120), nullable=False)
    phone: Mapped[str] = mapped_column(String(20), nullable=False)
    email: Mapped[str | None] = mapped_column(String(254), nullable=True)
    city: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    pin_code: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    address: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    customer_type: Mapped[str] = mapped_column(String(32), default="homeowner", nullable=False)
    requirement_type: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    monthly_bill_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    monthly_consumption_kwh: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    expected_capacity_kw: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    commercial_business_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    gst_number: Mapped[str] = mapped_column(String(15), default="", nullable=False)
    roof_ownership: Mapped[str | None] = mapped_column(String(16), nullable=True)
    lead_source: Mapped[str] = mapped_column(String(32), default="manual", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="new", nullable=False)
    lost_reason: Mapped[str] = mapped_column(String(300), default="", server_default="", nullable=False)
    converted_customer_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("customers.id", ondelete="SET NULL", use_alter=True, name="fk_leads_converted_customer_id"),
        nullable=True,
    )
    assigned_to_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_leads_updated_by_id"), nullable=True
    )
    next_follow_up_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    follow_up_note: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    campaign_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("campaigns.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    campaign: Mapped["Campaign | None"] = relationship(foreign_keys=[campaign_id])
    assigned_to: Mapped["User | None"] = relationship(foreign_keys=[assigned_to_id])
    created_by: Mapped["User | None"] = relationship(foreign_keys=[created_by_id])
    activities: Mapped[list["LeadActivity"]] = relationship(back_populates="lead", cascade="all, delete-orphan", order_by="LeadActivity.created_at.desc()")
    surveys: Mapped[list["SiteSurvey"]] = relationship(back_populates="lead", cascade="all, delete-orphan", order_by="SiteSurvey.created_at.desc()")


class LeadActivity(db.Model):
    __tablename__ = "lead_activities"
    __table_args__ = (Index("ix_lead_activities_lead_created", "company_id", "lead_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="CASCADE"), nullable=False)
    activity_type: Mapped[str] = mapped_column(String(64), nullable=False)
    summary: Mapped[str] = mapped_column(String(500), nullable=False)
    metadata_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    lead: Mapped["Lead"] = relationship(back_populates="activities")
    actor_user: Mapped["User | None"] = relationship(foreign_keys=[actor_user_id])


class SiteSurvey(db.Model):
    __tablename__ = "site_surveys"
    __table_args__ = (
        Index("ix_site_surveys_lead", "company_id", "lead_id"),
        Index("ix_site_surveys_surveyor", "company_id", "surveyor_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("projects.id", ondelete="SET NULL", use_alter=True, name="fk_site_surveys_project_id"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(String(24), default="scheduled", nullable=False)
    surveyor_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    scheduled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_site_surveys_approved_by_id"), nullable=True
    )
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    roof_type: Mapped[str] = mapped_column(String(24), default="rcc_flat", nullable=False)
    roof_condition: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    shadow_free_area_sqft: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    shading_assessment: Mapped[str] = mapped_column(String(24), default="unknown", nullable=False)
    connection_type: Mapped[str] = mapped_column(String(24), default="unknown", nullable=False)
    sanctioned_load_kw: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    discom_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    consumer_number: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    recommended_capacity_kw: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    tilt_angle_deg: Mapped[Decimal | None] = mapped_column(Numeric(5, 2), nullable=True)
    azimuth_deg: Mapped[Decimal | None] = mapped_column(Numeric(6, 2), nullable=True)
    earthing_status: Mapped[str] = mapped_column(String(40), default="", server_default="", nullable=False)
    latitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    longitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    lead: Mapped["Lead"] = relationship(back_populates="surveys")
    surveyor: Mapped["User | None"] = relationship(foreign_keys=[surveyor_id])
    attachments: Mapped[list["SiteSurveyAttachment"]] = relationship(back_populates="survey", cascade="all, delete-orphan")


class SiteSurveyAttachment(db.Model):
    __tablename__ = "site_survey_attachments"
    __table_args__ = (Index("ix_site_survey_att_survey", "survey_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    survey_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("site_surveys.id", ondelete="CASCADE"), nullable=False)
    attachment_kind: Mapped[str] = mapped_column(String(32), default="site_photo", nullable=False)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    file_url: Mapped[str] = mapped_column(String(2048), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    file_size_bytes: Mapped[int | None] = mapped_column(Integer, nullable=True)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    uploaded_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    survey: Mapped["SiteSurvey"] = relationship(back_populates="attachments")


# ==============================================================================
# 3. SOLAR CALCULATOR
# ==============================================================================
class SolarCalculatorConfigVersion(db.Model):
    __tablename__ = "solar_calculator_config_versions"
    __table_args__ = (
        UniqueConstraint("company_id", "version_number", name="uq_solar_calc_cfg_company_ver"),
        Index("ix_solar_calc_cfg_company_eff", "company_id", "effective_from"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    version_number: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    effective_from: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    valid_until: Mapped[date | None] = mapped_column(Date, nullable=True)
    policy_source_note: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    is_verified: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    config_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    change_notes: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class SolarCalculation(db.Model):
    __tablename__ = "solar_calculations"
    __table_args__ = (
        UniqueConstraint("company_id", "submission_token", name="uq_solar_calc_company_submission_token"),
        Index("ix_solar_calc_company_lead", "company_id", "lead_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="SET NULL"), nullable=True)
    survey_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("site_surveys.id", ondelete="SET NULL"), nullable=True)
    config_version_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("solar_calculator_config_versions.id", ondelete="SET NULL"), nullable=True
    )
    title: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    segment: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    recommended_system_kw: Mapped[Decimal] = mapped_column(Numeric(10, 2), default=0, nullable=False)
    gross_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    subsidy_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    net_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    payback_years: Mapped[Decimal | None] = mapped_column(Numeric(6, 1), nullable=True)
    inputs_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    assumptions_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    outputs_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    submission_token: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    lead: Mapped["Lead | None"] = relationship(foreign_keys=[lead_id])


# ==============================================================================
# 4. CATALOG & SUPPLIERS
# ==============================================================================
class SharedProduct(db.Model):
    __tablename__ = "shared_products"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    brand: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    model_number: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False)
    product_type: Mapped[str] = mapped_column(String(32), default="equipment", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", nullable=False)
    segment_compatibility: Mapped[str] = mapped_column(String(24), default="both", nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    default_gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    warranty_months: Mapped[int] = mapped_column(Integer, default=60, server_default="60", nullable=False)
    wattage_wp: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    specs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class Supplier(db.Model):
    __tablename__ = "suppliers"
    __table_args__ = (UniqueConstraint("company_id", "name", name="uq_supplier_company_name"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    contact_person: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    gstin: Mapped[str] = mapped_column(String(15), default="", nullable=False)
    pan: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    supplier_category: Mapped[str] = mapped_column(String(40), default="distributor", server_default="distributor", nullable=False)
    products_supplied: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    city: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    pin_code: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    address: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    payment_terms_days: Mapped[int] = mapped_column(Integer, default=30, server_default="30", nullable=False)
    tds_applicable: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    default_tds_section: Mapped[str] = mapped_column(String(24), default="none", server_default="none", nullable=False)
    bank_name: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    bank_account_no: Mapped[str] = mapped_column(String(32), default="", server_default="", nullable=False)
    ifsc: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_suppliers_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyProduct(db.Model):
    __tablename__ = "company_products"
    __table_args__ = (
        Index("ix_company_products_cat", "company_id", "category"),
        Index("ix_company_products_active", "company_id", "is_active"),
        Index(
            "uq_company_products_company_sku",
            "company_id",
            "sku",
            unique=True,
            sqlite_where=text("sku != ''"),
            postgresql_where=text("sku <> ''"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    shared_product_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("shared_products.id", ondelete="SET NULL"), nullable=True)
    preferred_supplier_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL"), nullable=True)
    sku: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    brand: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    model_number: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False)
    product_type: Mapped[str] = mapped_column(String(32), default="equipment", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", nullable=False)
    segment_compatibility: Mapped[str] = mapped_column(String(24), default="both", nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    base_selling_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    is_serial_tracked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    default_warranty_months: Mapped[int] = mapped_column(Integer, default=60, server_default="60", nullable=False)
    min_order_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=1, server_default="1", nullable=False)
    min_stock_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    reorder_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    suggested_reorder_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    specs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_company_products_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    preferred_supplier: Mapped["Supplier | None"] = relationship(foreign_keys=[preferred_supplier_id])
    cost_record: Mapped["CompanyProductCost | None"] = relationship(back_populates="product", uselist=False, cascade="all, delete-orphan")


class CompanyProductCost(db.Model):
    __tablename__ = "company_product_costs"

    company_product_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), primary_key=True
    )
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    purchase_cost_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    last_grn_cost_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    currency_code: Mapped[str] = mapped_column(String(8), default="INR", server_default="INR", nullable=False)
    internal_pricing_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    product: Mapped["CompanyProduct"] = relationship(back_populates="cost_record")


# ==============================================================================
# 5. QUOTATIONS, SETTINGS, PDF & PUBLIC SHARING
# ==============================================================================
class CompanyBusinessProfile(db.Model):
    __tablename__ = "company_business_profiles"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    legal_name: Mapped[str] = mapped_column(String(160), nullable=False)
    gstin: Mapped[str | None] = mapped_column(String(15), nullable=True)
    registered_address: Mapped[str | None] = mapped_column(String(400), nullable=True)
    city: Mapped[str | None] = mapped_column(String(80), nullable=True)
    state: Mapped[str | None] = mapped_column(String(80), nullable=True)
    state_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    pin_code: Mapped[str | None] = mapped_column(String(6), nullable=True)
    contact_email: Mapped[str | None] = mapped_column(String(320), nullable=True)
    contact_phone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    signatory_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    signatory_designation: Mapped[str | None] = mapped_column(String(120), nullable=True)
    logo_url: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    primary_color: Mapped[str | None] = mapped_column(String(7), nullable=True)
    quotation_prefix: Mapped[str] = mapped_column(String(12), default="QT", nullable=False)
    default_validity_days: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    residential_terms_and_conditions: Mapped[str] = mapped_column(Text, default="", nullable=False)
    commercial_terms_and_conditions: Mapped[str] = mapped_column(Text, default="", nullable=False)
    residential_payment_milestones: Mapped[list[Any]] = mapped_column(JSON, default=list, nullable=False)
    commercial_payment_milestones: Mapped[list[Any]] = mapped_column(JSON, default=list, nullable=False)
    default_customer_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    default_internal_review_instructions: Mapped[str] = mapped_column(Text, default="", nullable=False)
    default_footer_text: Mapped[str] = mapped_column(Text, default="", nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_biz_profile_updated_by_id"), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyFinancialProfile(db.Model):
    __tablename__ = "company_financial_profiles"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    pan: Mapped[str | None] = mapped_column(String(10), nullable=True)
    bank_account_holder_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    bank_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    bank_account_number: Mapped[str | None] = mapped_column(String(24), nullable=True)
    bank_ifsc_code: Mapped[str | None] = mapped_column(String(11), nullable=True)
    bank_branch: Mapped[str | None] = mapped_column(String(120), nullable=True)
    upi_vpa: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    tan: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyQuotationCounter(db.Model):
    __tablename__ = "company_quotation_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Quotation(db.Model):
    __tablename__ = "quotations"
    __table_args__ = (
        UniqueConstraint("company_id", "quotation_number", "revision_number", name="uq_quotation_company_number_rev"),
        Index("ix_quotations_company_status", "company_id", "status"),
        Index("ix_quotations_company_lead", "company_id", "lead_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("customers.id", ondelete="SET NULL", use_alter=True, name="fk_quotations_customer_id"),
        nullable=True,
    )
    survey_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("site_surveys.id", ondelete="SET NULL"), nullable=True)
    calculation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("solar_calculations.id", ondelete="SET NULL"), nullable=True)
    quotation_number: Mapped[str] = mapped_column(String(40), nullable=False)
    revision_number: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    parent_quotation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="SET NULL"), nullable=True)
    segment: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="draft", nullable=False)
    tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", nullable=False)
    place_of_supply: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    valid_until: Mapped[date | None] = mapped_column(Date, nullable=True)
    system_capacity_kw: Mapped[Decimal] = mapped_column(Numeric(10, 2), default=0, nullable=False)
    discount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    subsidy_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    subtotal_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    taxable_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    cgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    sgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    igst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_tax_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    grand_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    net_customer_payable_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    customer_name: Mapped[str] = mapped_column(String(120), nullable=False)
    customer_phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    customer_email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    customer_address: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    customer_gstin: Mapped[str] = mapped_column(String(15), default="", nullable=False)
    customer_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    terms_and_conditions: Mapped[str] = mapped_column(Text, default="", nullable=False)
    internal_review_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    company_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    customer_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    system_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_quotations_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    lead: Mapped["Lead | None"] = relationship(foreign_keys=[lead_id])
    line_items: Mapped[list["QuotationLineItem"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationLineItem.display_order")
    custom_charges: Mapped[list["QuotationCustomCharge"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationCustomCharge.display_order")
    payment_milestones: Mapped[list["QuotationPaymentInstruction"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationPaymentInstruction.display_order")
    pdf_documents: Mapped[list["QuotationPdfDocument"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationPdfDocument.created_at.desc()")
    share_links: Mapped[list["QuotationShareLink"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationShareLink.created_at.desc()")
    customer_responses: Mapped[list["QuotationCustomerResponse"]] = relationship(back_populates="quotation", cascade="all, delete-orphan", order_by="QuotationCustomerResponse.created_at.desc()")


class QuotationPaymentInstruction(db.Model):
    __tablename__ = "quotation_payment_instructions"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    display_order: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    label: Mapped[str] = mapped_column(String(120), nullable=False)
    percentage: Mapped[Decimal] = mapped_column(Numeric(5, 2), nullable=False)
    amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="payment_milestones")


class QuotationLineItem(db.Model):
    __tablename__ = "quotation_line_items"
    __table_args__ = (Index("ix_quote_lines_quotation", "quotation_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    source: Mapped[str] = mapped_column(String(16), default="product", nullable=False)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True)
    display_order: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    item_name: Mapped[str] = mapped_column(String(160), nullable=False)
    description: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", nullable=False)
    quantity: Mapped[Decimal] = mapped_column(Numeric(12, 3), default=1, nullable=False)
    unit_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    discount_pct: Mapped[Decimal] = mapped_column(Numeric(6, 2), default=0, server_default="0", nullable=False)
    warranty_months: Mapped[int | None] = mapped_column(Integer, nullable=True)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    taxable_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    tax_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    line_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="line_items")


class QuotationCustomCharge(db.Model):
    __tablename__ = "quotation_custom_charges"
    __table_args__ = (Index("ix_quote_charges_quotation", "quotation_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    display_order: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    category: Mapped[str] = mapped_column(String(32), default="installation", nullable=False)
    label: Mapped[str] = mapped_column(String(160), nullable=False)
    hsn_sac_code: Mapped[str] = mapped_column(String(16), default="9954", server_default="9954", nullable=False)
    amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=18, nullable=False)
    tax_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="custom_charges")


class QuotationRevision(db.Model):
    __tablename__ = "quotation_revisions"
    __table_args__ = (UniqueConstraint("quotation_id", "revision_number", name="uq_quote_rev_quote_num"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    revision_number: Mapped[int] = mapped_column(Integer, nullable=False)
    snapshot_payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class QuotationActionIdempotency(db.Model):
    __tablename__ = "quotation_action_idempotency"
    __table_args__ = (UniqueConstraint("company_id", "submission_token", name="uq_quotation_idemp_company_token"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=True)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    action_name: Mapped[str] = mapped_column(String(64), nullable=False)
    submission_token: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), nullable=False)
    resource_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    response_message: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class QuotationPdfDocument(db.Model):
    __tablename__ = "quotation_pdf_documents"
    __table_args__ = (
        UniqueConstraint("company_id", "quotation_id", "snapshot_hash", name="uq_quotation_pdf_snapshot_hash"),
        Index("ix_quote_pdfs_quote_current", "quotation_id", "is_current"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    revision_number: Mapped[int] = mapped_column(Integer, nullable=False)
    snapshot_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    pdf_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    template_version: Mapped[str] = mapped_column(String(32), default="py-v1", nullable=False)
    storage_bucket: Mapped[str] = mapped_column(String(64), default="local-quotation-pdfs", nullable=False)
    storage_path: Mapped[str] = mapped_column(String(500), nullable=False)
    file_size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    is_current: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="pdf_documents")


class QuotationShareLink(db.Model):
    __tablename__ = "quotation_share_links"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    token_hint: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="share_links")


class QuotationCustomerResponse(db.Model):
    __tablename__ = "quotation_customer_responses"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    share_link_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotation_share_links.id", ondelete="SET NULL"), nullable=True)
    response_type: Mapped[str] = mapped_column(String(24), nullable=False)
    responder_name: Mapped[str] = mapped_column(String(120), nullable=False)
    responder_email: Mapped[str] = mapped_column(String(254), default="", server_default="", nullable=False)
    responder_phone: Mapped[str] = mapped_column(String(20), default="", server_default="", nullable=False)
    responder_comment: Mapped[str] = mapped_column(Text, default="", nullable=False)
    ip_hash: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    user_agent: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    quotation: Mapped["Quotation"] = relationship(back_populates="customer_responses")


class QuotationShareEvent(db.Model):
    __tablename__ = "quotation_share_events"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="CASCADE"), nullable=False)
    share_link_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotation_share_links.id", ondelete="CASCADE"), nullable=False)
    event_type: Mapped[str] = mapped_column(String(24), nullable=False)
    ip_hash: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    user_agent: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class PublicRateLimit(db.Model):
    __tablename__ = "public_rate_limits"

    scope_key: Mapped[str] = mapped_column(String(160), primary_key=True)
    window_started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    request_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)


# ==============================================================================
# 6. PROJECTS & EXECUTION STAGES
# ==============================================================================
class CompanyProjectCounter(db.Model):
    __tablename__ = "company_project_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyProjectStageTemplate(db.Model):
    __tablename__ = "company_project_stage_templates"
    __table_args__ = (UniqueConstraint("company_id", "segment", "stage_key", name="uq_company_stage_template_key"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    segment: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    stage_order: Mapped[int] = mapped_column(Integer, nullable=False)
    stage_key: Mapped[str] = mapped_column(String(64), nullable=False)
    title: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    default_sla_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_mandatory: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("1"), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)


class Project(db.Model):
    __tablename__ = "projects"
    __table_args__ = (
        UniqueConstraint("company_id", "project_number", name="uq_project_company_number"),
        Index("ix_projects_company_status", "company_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    quotation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="RESTRICT"), unique=True, nullable=True)
    sales_order_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("sales_orders.id", ondelete="SET NULL", use_alter=True, name="fk_projects_sales_order_id"),
        nullable=True,
    )
    survey_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("site_surveys.id", ondelete="SET NULL", name="fk_projects_survey_id"), nullable=True)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL"), nullable=True)
    default_warehouse_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="SET NULL", name="fk_projects_default_warehouse_id"), nullable=True
    )
    project_number: Mapped[str] = mapped_column(String(40), nullable=False)
    project_name: Mapped[str] = mapped_column(String(160), nullable=False)
    segment: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    system_type: Mapped[str] = mapped_column(String(24), default="on_grid", server_default="on_grid", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", nullable=False)
    system_capacity_kw: Mapped[Decimal] = mapped_column(Numeric(10, 2), default=0, nullable=False)
    contract_value_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    budget_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    labor_budget_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    other_budget_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    customer_name: Mapped[str] = mapped_column(String(120), nullable=False)
    customer_phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    site_address: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    site_city: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    site_state: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    site_pin_code: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    assigned_pm_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    target_start_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    actual_start_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    expected_completion_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    commissioned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_projects_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    assigned_pm: Mapped["User | None"] = relationship(foreign_keys=[assigned_pm_id])
    stages: Mapped[list["ProjectStage"]] = relationship(back_populates="project", cascade="all, delete-orphan", order_by="ProjectStage.stage_order")
    team_members: Mapped[list["ProjectTeamMember"]] = relationship(back_populates="project", cascade="all, delete-orphan")
    stage_history: Mapped[list["ProjectStageHistory"]] = relationship(back_populates="project", cascade="all, delete-orphan", order_by="ProjectStageHistory.created_at.desc()")


class ProjectStage(db.Model):
    __tablename__ = "project_stages"
    __table_args__ = (UniqueConstraint("project_id", "stage_key", name="uq_project_stage_key"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    stage_order: Mapped[int] = mapped_column(Integer, nullable=False)
    stage_key: Mapped[str] = mapped_column(String(64), nullable=False)
    title: Mapped[str] = mapped_column(String(120), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    responsible_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    target_due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    blocker_reason: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_project_stages_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    project: Mapped["Project"] = relationship(back_populates="stages")


class ProjectTeamMember(db.Model):
    __tablename__ = "project_team_members"
    __table_args__ = (UniqueConstraint("project_id", "user_id", name="uq_project_team_member"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False)
    employee_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="SET NULL", use_alter=True, name="fk_proj_team_employee_id"), nullable=True
    )
    assignment_role: Mapped[str] = mapped_column(String(32), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("1"), nullable=False)
    assigned_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    project: Mapped["Project"] = relationship(back_populates="team_members")
    user: Mapped["User"] = relationship(foreign_keys=[user_id])


class ProjectStageHistory(db.Model):
    __tablename__ = "project_stage_history"
    __table_args__ = (Index("ix_project_stage_hist_proj_created", "project_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    stage_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("project_stages.id", ondelete="CASCADE"), nullable=False)
    from_status: Mapped[str] = mapped_column(String(24), nullable=False)
    to_status: Mapped[str] = mapped_column(String(24), nullable=False)
    reason: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    project: Mapped["Project"] = relationship(back_populates="stage_history")
    stage: Mapped["ProjectStage"] = relationship(foreign_keys=[stage_id])


# ==============================================================================
# 7. INVENTORY, WAREHOUSES, SERIALS, TRANSFERS & DAMAGE LIFECYCLE
# ==============================================================================
class Warehouse(db.Model):
    __tablename__ = "warehouses"
    __table_args__ = (
        UniqueConstraint("company_id", "code", name="uq_warehouse_company_code"),
        Index(
            "uq_warehouse_single_default",
            "company_id",
            unique=True,
            sqlite_where=text("is_default = 1"),
            postgresql_where=text("is_default = true"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    code: Mapped[str] = mapped_column(String(24), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    warehouse_type: Mapped[str] = mapped_column(String(16), default="main", nullable=False)
    city: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    pin_code: Mapped[str] = mapped_column(String(6), default="", nullable=False)
    address: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    manager_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", use_alter=True, name="fk_warehouses_project_id"), nullable=True
    )
    gstin: Mapped[str] = mapped_column(String(15), default="", server_default="", nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_warehouses_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class InventoryBalance(db.Model):
    __tablename__ = "inventory_balances"
    __table_args__ = (
        UniqueConstraint("company_id", "warehouse_id", "company_product_id", name="uq_inv_balance_wh_prod"),
        CheckConstraint("on_hand_qty >= 0", name="ck_inv_balance_on_hand_nonneg"),
        CheckConstraint("reserved_qty >= 0", name="ck_inv_balance_reserved_nonneg"),
        CheckConstraint("damaged_qty >= 0", name="ck_inv_balance_damaged_nonneg"),
        CheckConstraint("in_transit_qty >= 0", name="ck_inv_balance_transit_nonneg"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), nullable=False)
    on_hand_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    reserved_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    damaged_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    in_transit_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    min_stock_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    reorder_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    max_stock_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    suggested_reorder_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    preferred_supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_inv_bal_pref_supplier_id"), nullable=True
    )
    bin_location: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    company_product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])
    preferred_supplier: Mapped["Supplier | None"] = relationship(foreign_keys=[preferred_supplier_id])

    @property
    def available_qty(self) -> Decimal:
        return self.on_hand_qty - self.reserved_qty


class InventoryValuation(db.Model):
    __tablename__ = "inventory_valuations"
    __table_args__ = (UniqueConstraint("company_id", "warehouse_id", "company_product_id", name="uq_inv_val_wh_prod"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), nullable=False)
    weighted_avg_unit_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_stock_value_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    valuation_method: Mapped[str] = mapped_column(String(16), default="wac", server_default="wac", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class InventoryMovement(db.Model):
    __tablename__ = "inventory_movements"
    __table_args__ = (
        Index("ix_inv_mv_company_wh_created", "company_id", "warehouse_id", "created_at"),
        Index("ix_inv_mv_company_prod_created", "company_id", "company_product_id", "created_at"),
        Index("ix_inv_mv_company_ref", "company_id", "reference_type", "reference_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_inv_movements_project_id"), nullable=True
    )
    movement_type: Mapped[str] = mapped_column(String(32), nullable=False)
    qty_delta: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    damaged_qty_delta: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    reference_type: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    reference_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    reason: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    company_product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


class InventoryMovementCost(db.Model):
    __tablename__ = "inventory_movement_costs"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    movement_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="CASCADE"), unique=True, nullable=False)
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_inv_mv_cost_journal_id"), nullable=True
    )
    unit_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_cost_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class InventorySerialNumber(db.Model):
    __tablename__ = "inventory_serial_numbers"
    __table_args__ = (
        UniqueConstraint("company_id", "company_product_id", "serial_number", name="uq_inv_serial_company_prod_sn"),
        Index("ix_inv_serial_company_status", "company_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="CASCADE"), nullable=False)
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_inv_serial_supplier_id"), nullable=True
    )
    grn_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("goods_receipt_notes.id", ondelete="SET NULL", use_alter=True, name="fk_inv_serial_grn_id"), nullable=True
    )
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_inv_serial_project_id"), nullable=True
    )
    customer_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL", use_alter=True, name="fk_inv_serial_customer_id"), nullable=True
    )
    serial_number: Mapped[str] = mapped_column(String(120), nullable=False)
    batch_number: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="available", nullable=False)
    unit_cost_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    installed_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    warranty_starts_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    warranty_expires_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class InventoryMovementSerial(db.Model):
    __tablename__ = "inventory_movement_serials"
    __table_args__ = (UniqueConstraint("movement_id", "serial_id", name="uq_inv_mv_serial_mv_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    movement_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)


class InventoryActionIdempotency(db.Model):
    __tablename__ = "inventory_action_idempotency"
    __table_args__ = (UniqueConstraint("company_id", "submission_token", name="uq_inv_idemp_company_token"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    action_name: Mapped[str] = mapped_column(String(64), nullable=False)
    submission_token: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), nullable=False)
    request_fingerprint: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    resource_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    response_message: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class InventoryReorderAuditLog(db.Model):
    __tablename__ = "inventory_reorder_audit_logs"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    balance_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_balances.id", ondelete="CASCADE"), nullable=False)
    previous_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    new_level: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class CompanyTransferCounter(db.Model):
    __tablename__ = "company_transfer_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class InventoryTransfer(db.Model):
    __tablename__ = "inventory_transfers"
    __table_args__ = (
        UniqueConstraint("company_id", "transfer_number", name="uq_inv_transfer_company_number"),
        CheckConstraint("from_warehouse_id != to_warehouse_id", name="ck_inv_transfer_distinct_wh"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    transfer_number: Mapped[str] = mapped_column(String(40), nullable=False)
    from_warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    to_warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_inv_transfers_project_id"), nullable=True
    )
    challan_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("delivery_challans.id", ondelete="SET NULL", use_alter=True, name="fk_inv_transfers_challan_id"), nullable=True
    )
    mode: Mapped[str] = mapped_column(String(16), default="two_step", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="dispatched", nullable=False)
    approval_status: Mapped[str] = mapped_column(String(24), default="approved", nullable=False)
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    vehicle_number: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    driver_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    challan_number: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    requested_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_inv_transfers_requested_by_id"), nullable=True
    )
    requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    dispatched_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    dispatched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    received_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    received_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    from_warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[from_warehouse_id])
    to_warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[to_warehouse_id])


class InventoryTransferLine(db.Model):
    __tablename__ = "inventory_transfer_lines"
    __table_args__ = (UniqueConstraint("transfer_id", "company_product_id", name="uq_inv_transfer_line_prod"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    transfer_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_transfers.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    dispatched_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    received_good_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    damaged_in_transit_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)


class InventoryTransferSerial(db.Model):
    __tablename__ = "inventory_transfer_serials"
    __table_args__ = (UniqueConstraint("transfer_line_id", "serial_id", name="uq_inv_transfer_serial_line_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    transfer_line_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_transfer_lines.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)
    disposition: Mapped[str] = mapped_column(String(24), default="in_transit", nullable=False)


class InventoryDamageRecoveryRequest(db.Model):
    __tablename__ = "inventory_damage_recovery_requests"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_dmg_recovery_supplier_id"), nullable=True
    )
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_dmg_recovery_movement_id"), nullable=True
    )
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    reason: Mapped[str] = mapped_column(String(500), nullable=False)
    requested_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reviewed_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    review_notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    estimated_loss_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    recovered_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    write_off_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    recovery_source: Mapped[str] = mapped_column(String(32), default="other", nullable=False)
    finance_journal_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_dmg_recovery_journal_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class InventoryDamageRecoveryRequestSerial(db.Model):
    __tablename__ = "inventory_damage_recovery_request_serials"
    __table_args__ = (UniqueConstraint("recovery_request_id", "serial_id", name="uq_inv_dmg_rec_serial"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    recovery_request_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_damage_recovery_requests.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)


# ==============================================================================
# 8. MARKETING, CUSTOMERS, FINANCE & AFTER-SALES SERVICE
# ==============================================================================
class Campaign(db.Model):
    __tablename__ = "campaigns"
    __table_args__ = (Index("ix_campaigns_company_status", "company_id", "status"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    channel: Mapped[str] = mapped_column(String(32), default="google_ads", nullable=False)
    utm_source: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    utm_medium: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    utm_campaign: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    budget_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    spend_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", nullable=False)
    starts_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    ends_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_campaigns_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class CompanyCustomerCounter(db.Model):
    __tablename__ = "company_customer_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Customer(db.Model):
    __tablename__ = "customers"
    __table_args__ = (
        UniqueConstraint("company_id", "customer_code", name="uq_customer_company_code"),
        Index("ix_customers_company_assigned", "company_id", "assigned_to_id"),
        Index("ix_customers_company_phone", "company_id", "phone"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="SET NULL"), nullable=True)
    assigned_to_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    customer_code: Mapped[str] = mapped_column(String(40), nullable=False)
    customer_name: Mapped[str] = mapped_column(String(120), nullable=False)
    phone: Mapped[str] = mapped_column(String(20), nullable=False)
    email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    customer_type: Mapped[str] = mapped_column(String(32), default="homeowner", nullable=False)
    segment: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    gstin: Mapped[str] = mapped_column(String(15), default="", nullable=False)
    pan: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    city: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    state_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    pin_code: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    address: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    credit_limit_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    payment_terms_days: Mapped[int] = mapped_column(Integer, default=30, server_default="30", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_customers_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    assigned_to: Mapped["User | None"] = relationship(foreign_keys=[assigned_to_id])


class CompanyInvoiceCounter(db.Model):
    __tablename__ = "company_invoice_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    receipt_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    credit_note_last_number: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    proforma_last_number: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    fy_code: Mapped[str] = mapped_column(String(12), default="", server_default="", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class BrandingPreset(db.Model):
    __tablename__ = "branding_presets"
    __table_args__ = (
        Index(
            "uq_branding_preset_single_default",
            "company_id",
            unique=True,
            sqlite_where=text("is_default = 1"),
            postgresql_where=text("is_default = true"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True)
    preset_name: Mapped[str] = mapped_column(String(120), nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    bank_cash_account_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("bank_cash_accounts.id", ondelete="SET NULL", use_alter=True, name="fk_branding_preset_bank_acct_id"),
        nullable=True,
    )
    brand_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    legal_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    tagline: Mapped[str] = mapped_column(String(200), default="ENGINEERED ENERGY SYSTEMS", nullable=False)
    cin: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    gstin: Mapped[str] = mapped_column(String(15), default="", nullable=False)
    pan: Mapped[str] = mapped_column(String(10), default="", nullable=False)
    state_code: Mapped[str] = mapped_column(String(16), default="27-MH", nullable=False)
    address: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    phone: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    support_phone: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    website: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    footer_tagline: Mapped[str] = mapped_column(String(200), default="PEOPLE | NETWORKS | POSSIBILITIES", nullable=False)
    logo_url: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    watermark_url: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    watermark_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    watermark_opacity: Mapped[Decimal] = mapped_column(Numeric(4, 2), default=Decimal("0.08"), nullable=False)
    watermark_diameter: Mapped[int] = mapped_column(Integer, default=340, nullable=False)
    bank_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    bank_branch: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    beneficiary_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    account_number: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    ifsc: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    account_type: Mapped[str] = mapped_column(String(32), default="Current", nullable=False)
    upi_vpa: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    signatory_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    signatory_designation: Mapped[str] = mapped_column(String(120), default="Authorized Signatory", nullable=False)
    accent_color: Mapped[str] = mapped_column(String(7), default="#0085fe", nullable=False)
    secondary_color: Mapped[str] = mapped_column(String(7), default="#1b2432", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_branding_preset_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Invoice(db.Model):
    __tablename__ = "invoices"
    __table_args__ = (
        UniqueConstraint("company_id", "invoice_number", name="uq_invoice_company_number"),
        Index("ix_invoices_company_status", "company_id", "status"),
        Index("ix_invoices_company_customer", "company_id", "customer_id"),
        Index("ix_invoices_company_project", "company_id", "project_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL"), nullable=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    quotation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="SET NULL"), nullable=True)
    sales_order_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("sales_orders.id", ondelete="SET NULL", use_alter=True, name="fk_invoices_sales_order_id"), nullable=True
    )
    original_invoice_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL", use_alter=True, name="fk_invoices_original_invoice_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_invoices_journal_entry_id"), nullable=True
    )
    branding_preset_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("branding_presets.id", ondelete="SET NULL"), nullable=True)
    invoice_number: Mapped[str] = mapped_column(String(40), nullable=False)
    doc_type: Mapped[str] = mapped_column(String(24), default="invoice", nullable=False)
    client_category: Mapped[str] = mapped_column(String(32), default="direct", nullable=False)
    milestone_label: Mapped[str] = mapped_column(String(120), default="Solar EPC Milestone", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="issued", nullable=False)
    tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", nullable=False)
    payment_terms: Mapped[str] = mapped_column(String(40), default="Due on Receipt", nullable=False)
    place_of_supply: Mapped[str] = mapped_column(String(64), default="27-MH", nullable=False)
    customer_gstin: Mapped[str] = mapped_column(String(15), default="", server_default="", nullable=False)
    issue_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    subtotal_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    discount_pct: Mapped[Decimal] = mapped_column(Numeric(6, 2), default=0, nullable=False)
    discount_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    cgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    sgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    igst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_tax_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    tds_section: Mapped[str] = mapped_column(String(24), default="none", nullable=False)
    tds_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    lut_export: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    paid_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    balance_due_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    irn: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    ack_no: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    e_way_bill_no: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    client_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    line_items: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    stationery_snapshot: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    is_deleted: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_invoices_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    customer: Mapped["Customer | None"] = relationship(foreign_keys=[customer_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    branding_preset: Mapped["BrandingPreset | None"] = relationship(foreign_keys=[branding_preset_id])
    payments: Mapped[list["PaymentReceipt"]] = relationship(back_populates="invoice", cascade="all, delete-orphan", order_by="PaymentReceipt.payment_date.desc()")
    normalized_lines: Mapped[list["InvoiceLineItem"]] = relationship(back_populates="invoice", cascade="all, delete-orphan", order_by="InvoiceLineItem.display_order")


class InvoiceLineItem(db.Model):
    __tablename__ = "invoice_line_items"
    __table_args__ = (Index("ix_invoice_lines_invoice", "invoice_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    invoice_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True
    )
    display_order: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    description: Mapped[str] = mapped_column(String(400), nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="854143", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="unit", nullable=False)
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=1, nullable=False)
    rate_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    tax_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    line_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    invoice: Mapped["Invoice"] = relationship(back_populates="normalized_lines")
    product: Mapped["CompanyProduct | None"] = relationship(foreign_keys=[company_product_id])


class PaymentReceipt(db.Model):
    __tablename__ = "payment_receipts"
    __table_args__ = (
        UniqueConstraint("company_id", "receipt_number", name="uq_receipt_company_number"),
        Index("ix_payment_receipts_company_inv", "company_id", "invoice_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    invoice_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="CASCADE"), nullable=False)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL"), nullable=True)
    bank_account_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("bank_cash_accounts.id", ondelete="SET NULL", use_alter=True, name="fk_payment_receipts_bank_acct_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_payment_receipts_journal_id"), nullable=True
    )
    receipt_number: Mapped[str] = mapped_column(String(40), nullable=False)
    amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    tds_deducted_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    payment_mode: Mapped[str] = mapped_column(String(24), default="upi", nullable=False)
    reference_no: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    payment_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    notes: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    recorded_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    invoice: Mapped["Invoice"] = relationship(back_populates="payments")
    customer: Mapped["Customer | None"] = relationship(foreign_keys=[customer_id])


class WarrantyRecord(db.Model):
    __tablename__ = "warranty_records"
    __table_args__ = (Index("ix_warranty_records_company_expires", "company_id", "expires_on"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    customer_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL", name="fk_warranties_product_id"), nullable=True
    )
    serial_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="SET NULL", name="fk_warranties_serial_id"), nullable=True
    )
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_warranties_supplier_id"), nullable=True
    )
    invoice_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL", name="fk_warranties_invoice_id"), nullable=True
    )
    product_name: Mapped[str] = mapped_column(String(160), nullable=False)
    serial_number: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    warranty_type: Mapped[str] = mapped_column(String(24), default="product", server_default="product", nullable=False)
    warranty_months: Mapped[int] = mapped_column(Integer, default=60, nullable=False)
    starts_on: Mapped[date] = mapped_column(Date, nullable=False)
    expires_on: Mapped[date] = mapped_column(Date, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", nullable=False)
    notes: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    customer: Mapped["Customer"] = relationship(foreign_keys=[customer_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])


class AmcSchedule(db.Model):
    __tablename__ = "amc_schedules"
    __table_args__ = (Index("ix_amc_schedules_company_next", "company_id", "next_service_date"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    customer_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    invoice_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL", name="fk_amc_schedules_invoice_id"), nullable=True
    )
    assigned_technician_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_amc_schedules_tech_id"), nullable=True
    )
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    frequency: Mapped[str] = mapped_column(String(24), default="quarterly", nullable=False)
    starts_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    expires_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    next_service_date: Mapped[date] = mapped_column(Date, nullable=False)
    last_service_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    contract_value_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", nullable=False)
    notes: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    customer: Mapped["Customer"] = relationship(foreign_keys=[customer_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])


class ServiceTicket(db.Model):
    __tablename__ = "service_tickets"
    __table_args__ = (
        UniqueConstraint("company_id", "ticket_number", name="uq_service_ticket_company_number"),
        Index("ix_service_tickets_company_status", "company_id", "status"),
        Index("ix_service_tickets_company_assigned", "company_id", "assigned_to_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    ticket_number: Mapped[str] = mapped_column(String(40), nullable=False)
    customer_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    warranty_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("warranty_records.id", ondelete="SET NULL"), nullable=True)
    amc_schedule_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("amc_schedules.id", ondelete="SET NULL", name="fk_service_tickets_amc_id"), nullable=True
    )
    serial_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="SET NULL", name="fk_service_tickets_serial_id"), nullable=True
    )
    issue_category: Mapped[str] = mapped_column(String(40), default="general", server_default="general", nullable=False)
    priority: Mapped[str] = mapped_column(String(24), default="medium", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="open", nullable=False)
    subject: Mapped[str] = mapped_column(String(160), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    assigned_to_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    resolution_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    sla_due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    first_response_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    csat_rating: Mapped[int | None] = mapped_column(Integer, nullable=True)
    csat_feedback: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_service_tickets_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    customer: Mapped["Customer"] = relationship(foreign_keys=[customer_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    assigned_to: Mapped["User | None"] = relationship(foreign_keys=[assigned_to_id])


class LeadIntegrationConfig(db.Model):
    __tablename__ = "lead_integration_configs"
    __table_args__ = (
        UniqueConstraint("company_id", "provider", name="uq_lead_integration_company_provider"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    display_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_locked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    locked_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    lock_reason: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    api_key_hash: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    api_key_enc: Mapped[str] = mapped_column(Text, default="", nullable=False)
    api_key_hint: Mapped[str] = mapped_column(String(24), default="", nullable=False)
    verify_token_hash: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    verify_token_enc: Mapped[str] = mapped_column(Text, default="", nullable=False)
    verify_token_hint: Mapped[str] = mapped_column(String(24), default="", nullable=False)
    signing_secret_enc: Mapped[str] = mapped_column(Text, default="", nullable=False)
    has_signing_secret: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    meta_app_id: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    meta_page_id: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    meta_page_token_enc: Mapped[str] = mapped_column(Text, default="", nullable=False)
    has_meta_page_token: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    provider_account_id: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    ip_allowlist: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    require_hmac: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    default_campaign_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("campaigns.id", ondelete="SET NULL"), nullable=True)
    default_assigned_to_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    default_requirement_type: Mapped[str] = mapped_column(String(24), default="residential", nullable=False)
    last_event_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    total_leads_received: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_lead_integ_created_by_id"), nullable=True
    )
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_lead_integ_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    locked_by: Mapped["User | None"] = relationship(foreign_keys=[locked_by_id])
    default_campaign: Mapped["Campaign | None"] = relationship(foreign_keys=[default_campaign_id])
    default_assigned_to: Mapped["User | None"] = relationship(foreign_keys=[default_assigned_to_id])


class LeadIntegrationEvent(db.Model):
    __tablename__ = "lead_integration_events"
    __table_args__ = (
        Index("ix_lead_integ_events_dedup", "company_id", "provider", "external_lead_id"),
        Index("ix_lead_integ_events_integ_created", "integration_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    integration_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("lead_integration_configs.id", ondelete="CASCADE"), nullable=False)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    external_lead_id: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="SET NULL"), nullable=True)
    status: Mapped[str] = mapped_column(String(24), nullable=False)
    http_status: Mapped[int] = mapped_column(Integer, default=200, nullable=False)
    ip_hash: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    error_message: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    payload_excerpt: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class SystemSetting(db.Model):
    __tablename__ = "system_settings"
    __table_args__ = (UniqueConstraint("company_id", "setting_key", name="uq_system_setting_company_key"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True)
    setting_key: Mapped[str] = mapped_column(String(80), nullable=False)
    setting_value: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class AuditLog(db.Model):
    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_logs_company_entity", "company_id", "entity_type", "created_at"),
        Index("ix_audit_logs_company_entity_id", "company_id", "entity_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=True)
    portal: Mapped[str] = mapped_column(String(32), default="", server_default="", nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    actor_email: Mapped[str] = mapped_column(String(320), default="", nullable=False)
    entity_type: Mapped[str] = mapped_column(String(40), nullable=False)
    entity_id: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    action: Mapped[str] = mapped_column(String(32), nullable=False)
    summary: Mapped[str] = mapped_column(String(240), default="", nullable=False)
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    ip_address: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class UserNotification(db.Model):
    __tablename__ = "user_notifications"
    __table_args__ = (
        Index("ix_user_notifications_company_user_read", "company_id", "user_id", "is_read", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False)
    portal: Mapped[str] = mapped_column(String(32), default="admin", server_default="admin", nullable=False)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    message: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    href: Mapped[str] = mapped_column(String(300), default="", server_default="", nullable=False)
    is_read: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


# ==============================================================================
# 9. SALES EXTENSIONS (SALES ORDERS, RETURNS, COMMUNICATION LOGS)
# ==============================================================================
class CompanySalesCounter(db.Model):
    __tablename__ = "company_sales_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    so_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sr_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class SalesOrder(db.Model):
    __tablename__ = "sales_orders"
    __table_args__ = (
        UniqueConstraint("company_id", "so_number", name="uq_sales_order_company_number"),
        Index("ix_sales_orders_company_status", "company_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    so_number: Mapped[str] = mapped_column(String(40), nullable=False)
    quotation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL"), nullable=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    warehouse_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="SET NULL", name="fk_sales_orders_warehouse_id"), nullable=True
    )
    order_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    expected_delivery_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="confirmed", nullable=False)
    tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", server_default="intra_state_cgst_sgst", nullable=False)
    subtotal_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    payment_terms: Mapped[str] = mapped_column(String(40), default="Due on Receipt", server_default="Due on Receipt", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_sales_orders_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    customer: Mapped["Customer | None"] = relationship(foreign_keys=[customer_id])
    quotation: Mapped["Quotation | None"] = relationship(foreign_keys=[quotation_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    warehouse: Mapped["Warehouse | None"] = relationship(foreign_keys=[warehouse_id])
    lines: Mapped[list["SalesOrderLine"]] = relationship(back_populates="sales_order", cascade="all, delete-orphan")


class SalesOrderLine(db.Model):
    __tablename__ = "sales_order_lines"
    __table_args__ = (Index("ix_sales_order_lines_so", "sales_order_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    sales_order_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("sales_orders.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True
    )
    item_name: Mapped[str] = mapped_column(String(160), nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", nullable=False)
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=1, nullable=False)
    unit_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    tax_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    line_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    sales_order: Mapped["SalesOrder"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct | None"] = relationship(foreign_keys=[company_product_id])


class SalesReturn(db.Model):
    __tablename__ = "sales_returns"
    __table_args__ = (UniqueConstraint("company_id", "sr_number", name="uq_sales_return_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    sr_number: Mapped[str] = mapped_column(String(40), nullable=False)
    sales_order_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("sales_orders.id", ondelete="SET NULL", name="fk_sales_returns_so_id"), nullable=True
    )
    invoice_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL"), nullable=True)
    warehouse_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="SET NULL"), nullable=True)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True)
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_sales_returns_movement_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_sales_returns_journal_id"), nullable=True
    )
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=1, nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    refund_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    restock_to_damaged: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    credit_note_invoice_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL"), nullable=True)
    return_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    reason: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="completed", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    customer: Mapped["Customer | None"] = relationship(foreign_keys=[customer_id])
    product: Mapped["CompanyProduct | None"] = relationship(foreign_keys=[company_product_id])


class SalesReturnSerial(db.Model):
    __tablename__ = "sales_return_serials"
    __table_args__ = (UniqueConstraint("sales_return_id", "serial_id", name="uq_sales_return_serial_sr_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    sales_return_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("sales_returns.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)


class CommunicationLog(db.Model):
    __tablename__ = "communication_logs"
    __table_args__ = (Index("ix_comm_logs_company_created", "company_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    lead_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("leads.id", ondelete="CASCADE"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="CASCADE"), nullable=True)
    quotation_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("quotations.id", ondelete="SET NULL", name="fk_comm_logs_quotation_id"), nullable=True
    )
    ticket_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("service_tickets.id", ondelete="SET NULL", name="fk_comm_logs_ticket_id"), nullable=True
    )
    channel: Mapped[str] = mapped_column(String(24), default="whatsapp", nullable=False)
    direction: Mapped[str] = mapped_column(String(16), default="outbound", nullable=False)
    recipient: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    subject: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    message_body: Mapped[str] = mapped_column(Text, default="", nullable=False)
    external_message_id: Mapped[str] = mapped_column(String(120), default="", server_default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="logged", nullable=False)
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


# ==============================================================================
# 10. PROJECT BOM RESERVATIONS, QC CHECKLISTS, PHOTOS & REGULATORY MILESTONES
# ==============================================================================
class ProjectMaterialReservation(db.Model):
    __tablename__ = "project_material_reservations"
    __table_args__ = (UniqueConstraint("company_id", "project_id", "warehouse_id", "company_product_id", name="uq_proj_mat_res"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    planned_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    reserved_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    issued_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    installed_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    returned_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    damaged_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", server_default="piece", nullable=False)
    material_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    notes: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="planned", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_proj_mat_res_created_by_id"), nullable=True
    )
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    project: Mapped["Project"] = relationship(foreign_keys=[project_id])
    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    company_product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


class ProjectQcChecklistItem(db.Model):
    __tablename__ = "project_qc_checklist_items"
    __table_args__ = (Index("ix_proj_qc_project", "project_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    stage_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("project_stages.id", ondelete="SET NULL"), nullable=True)
    category: Mapped[str] = mapped_column(String(40), default="electrical", nullable=False)
    checklist_title: Mapped[str] = mapped_column(String(200), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    measured_value: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    photo_url: Mapped[str] = mapped_column(String(500), default="", server_default="", nullable=False)
    checked_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class ProjectSitePhoto(db.Model):
    __tablename__ = "project_site_photos"
    __table_args__ = (Index("ix_proj_photos_project", "project_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    stage_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("project_stages.id", ondelete="SET NULL"), nullable=True)
    photo_category: Mapped[str] = mapped_column(String(32), default="installation", server_default="installation", nullable=False)
    caption: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    file_url: Mapped[str] = mapped_column(String(500), nullable=False)
    latitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    longitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    uploaded_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class ProjectRegulatoryMilestone(db.Model):
    __tablename__ = "project_regulatory_milestones"
    __table_args__ = (UniqueConstraint("project_id", "milestone_type", name="uq_proj_reg_milestone_type"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    project_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False)
    milestone_type: Mapped[str] = mapped_column(String(40), nullable=False)
    authority_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    application_ref: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    discom_consumer_number: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    sanctioned_load_kw: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True)
    net_meter_serial: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    document_url: Mapped[str] = mapped_column(String(500), default="", server_default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="not_started", nullable=False)
    submitted_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    approved_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    subsidy_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_proj_reg_updated_by_id"), nullable=True
    )
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


# ==============================================================================
# 11. WAREHOUSE AUDITS & DELIVERY CHALLANS
# ==============================================================================
class CompanyInventoryDocCounter(db.Model):
    __tablename__ = "company_inventory_doc_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    audit_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    challan_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class StockAudit(db.Model):
    __tablename__ = "stock_audits"
    __table_args__ = (UniqueConstraint("company_id", "audit_number", name="uq_stock_audit_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    audit_number: Mapped[str] = mapped_column(String(40), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    audit_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="in_progress", nullable=False)
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_stock_audits_journal_id"), nullable=True
    )
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reconciled_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reconciled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    lines: Mapped[list["StockAuditLine"]] = relationship(back_populates="audit", cascade="all, delete-orphan")


class StockAuditLine(db.Model):
    __tablename__ = "stock_audit_lines"
    __table_args__ = (UniqueConstraint("audit_id", "company_product_id", name="uq_stock_audit_line_prod"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    audit_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("stock_audits.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_stock_audit_line_mv_id"), nullable=True
    )
    system_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    counted_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    variance_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    unit_cost_inr: Mapped[Decimal | None] = mapped_column(Numeric(14, 2), nullable=True)
    variance_value_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, server_default="0", nullable=False)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)

    audit: Mapped["StockAudit"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


class DeliveryChallan(db.Model):
    __tablename__ = "delivery_challans"
    __table_args__ = (UniqueConstraint("company_id", "challan_number", name="uq_delivery_challan_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    challan_number: Mapped[str] = mapped_column(String(40), nullable=False)
    challan_type: Mapped[str] = mapped_column(String(32), default="project_dispatch", nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    sales_order_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("sales_orders.id", ondelete="SET NULL", name="fk_challans_sales_order_id"), nullable=True
    )
    customer_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL", name="fk_challans_customer_id"), nullable=True
    )
    transfer_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_transfers.id", ondelete="SET NULL"), nullable=True)
    warranty_claim_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("service_warranty_claims.id", ondelete="SET NULL", use_alter=True, name="fk_challans_warranty_claim_id"), nullable=True
    )
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_challans_movement_id"), nullable=True
    )
    recipient_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    delivery_address: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    vehicle_number: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    transporter_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    driver_phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    e_way_bill_number: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    dispatch_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    delivery_status: Mapped[str] = mapped_column(String(24), default="dispatched", nullable=False)
    received_by_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    lines: Mapped[list["DeliveryChallanLine"]] = relationship(back_populates="challan", cascade="all, delete-orphan")


class DeliveryChallanLine(db.Model):
    __tablename__ = "delivery_challan_lines"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    challan_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("delivery_challans.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_challan_lines_movement_id"), nullable=True
    )
    hsn_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", server_default="piece", nullable=False)
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    serial_numbers_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)

    challan: Mapped["DeliveryChallan"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])
    serial_links: Mapped[list["DeliveryChallanSerial"]] = relationship(back_populates="challan_line", cascade="all, delete-orphan")


class DeliveryChallanSerial(db.Model):
    __tablename__ = "delivery_challan_serials"
    __table_args__ = (UniqueConstraint("challan_line_id", "serial_id", name="uq_challan_serial_line_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    challan_line_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("delivery_challan_lines.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)

    challan_line: Mapped["DeliveryChallanLine"] = relationship(back_populates="serial_links")


# ==============================================================================
# 12. PURCHASE & PROCUREMENT
# ==============================================================================
class CompanyProcurementCounter(db.Model):
    __tablename__ = "company_procurement_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    pr_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    po_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    grn_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    bill_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    pay_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ret_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class PurchaseRequisition(db.Model):
    __tablename__ = "purchase_requisitions"
    __table_args__ = (UniqueConstraint("company_id", "pr_number", name="uq_pr_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    pr_number: Mapped[str] = mapped_column(String(40), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    warehouse_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="SET NULL"), nullable=True)
    needed_by_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="submitted", nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    rejection_reason: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    requested_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    warehouse: Mapped["Warehouse | None"] = relationship(foreign_keys=[warehouse_id])
    lines: Mapped[list["PurchaseRequisitionLine"]] = relationship(back_populates="requisition", cascade="all, delete-orphan")


class PurchaseRequisitionLine(db.Model):
    __tablename__ = "purchase_requisition_lines"
    __table_args__ = (UniqueConstraint("requisition_id", "company_product_id", name="uq_pr_line_prod"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    requisition_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_requisitions.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", server_default="piece", nullable=False)
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    estimated_unit_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    notes: Mapped[str] = mapped_column(String(300), default="", server_default="", nullable=False)

    requisition: Mapped["PurchaseRequisition"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


class PurchaseOrder(db.Model):
    __tablename__ = "purchase_orders"
    __table_args__ = (
        UniqueConstraint("company_id", "po_number", name="uq_po_company_number"),
        Index("ix_purchase_orders_company_status", "company_id", "status"),
        Index("ix_purchase_orders_company_supplier", "company_id", "supplier_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    po_number: Mapped[str] = mapped_column(String(40), nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    pr_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_requisitions.id", ondelete="SET NULL"), nullable=True)
    order_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    expected_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="pending_approval", nullable=False)
    tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", server_default="intra_state_cgst_sgst", nullable=False)
    subtotal_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    cgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    sgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    igst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    payment_terms: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    delivery_address: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    delivery_terms: Mapped[str] = mapped_column(String(200), default="", server_default="", nullable=False)
    notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    updated_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_purchase_orders_updated_by_id"), nullable=True
    )
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    sent_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_po_sent_by_id"), nullable=True
    )
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])
    lines: Mapped[list["PurchaseOrderLine"]] = relationship(back_populates="po", cascade="all, delete-orphan")


class PurchaseOrderLine(db.Model):
    __tablename__ = "purchase_order_lines"
    __table_args__ = (Index("ix_po_lines_po", "po_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    po_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_orders.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    unit_of_measure: Mapped[str] = mapped_column(String(24), default="piece", server_default="piece", nullable=False)
    ordered_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    received_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, nullable=False)
    unit_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    discount_pct: Mapped[Decimal] = mapped_column(Numeric(6, 2), default=0, server_default="0", nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    tax_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    line_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    po: Mapped["PurchaseOrder"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


class GoodsReceiptNote(db.Model):
    __tablename__ = "goods_receipt_notes"
    __table_args__ = (UniqueConstraint("company_id", "grn_number", name="uq_grn_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    grn_number: Mapped[str] = mapped_column(String(40), nullable=False)
    po_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_orders.id", ondelete="RESTRICT"), nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_grns_project_id"), nullable=True
    )
    status: Mapped[str] = mapped_column(String(24), default="received", server_default="received", nullable=False)
    receipt_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    challan_number: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    vehicle_number: Mapped[str] = mapped_column(String(40), default="", nullable=False)
    total_value_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_grns_journal_id"), nullable=True
    )
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    received_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    po: Mapped["PurchaseOrder"] = relationship(foreign_keys=[po_id])
    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    lines: Mapped[list["GoodsReceiptLine"]] = relationship(back_populates="grn", cascade="all, delete-orphan")


class GoodsReceiptLine(db.Model):
    __tablename__ = "goods_receipt_lines"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    grn_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("goods_receipt_notes.id", ondelete="CASCADE"), nullable=False)
    po_line_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_order_lines.id", ondelete="RESTRICT"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_grn_lines_movement_id"), nullable=True
    )
    received_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    damaged_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    rejected_qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=0, server_default="0", nullable=False)
    unit_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    serials_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)

    grn: Mapped["GoodsReceiptNote"] = relationship(back_populates="lines")
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])
    serial_links: Mapped[list["GoodsReceiptSerial"]] = relationship(back_populates="grn_line", cascade="all, delete-orphan")


class GoodsReceiptSerial(db.Model):
    __tablename__ = "goods_receipt_serials"
    __table_args__ = (UniqueConstraint("grn_line_id", "serial_id", name="uq_grn_serial_line_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    grn_line_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("goods_receipt_lines.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)

    grn_line: Mapped["GoodsReceiptLine"] = relationship(back_populates="serial_links")


class SupplierBill(db.Model):
    __tablename__ = "supplier_bills"
    __table_args__ = (
        UniqueConstraint("company_id", "bill_number", name="uq_supplier_bill_company_number"),
        Index("ix_supplier_bills_company_status", "company_id", "status"),
        Index("ix_supplier_bills_company_sup", "company_id", "supplier_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    bill_number: Mapped[str] = mapped_column(String(40), nullable=False)
    supplier_bill_no: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False)
    po_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_orders.id", ondelete="SET NULL"), nullable=True)
    grn_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("goods_receipt_notes.id", ondelete="SET NULL"), nullable=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_supplier_bills_project_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_supplier_bills_journal_id"), nullable=True
    )
    bill_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    due_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    tax_mode: Mapped[str] = mapped_column(String(32), default="intra_state_cgst_sgst", server_default="intra_state_cgst_sgst", nullable=False)
    subtotal_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    cgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    sgst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    igst_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    tds_section: Mapped[str] = mapped_column(String(24), default="none", server_default="none", nullable=False)
    tds_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    paid_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    balance_due_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="unpaid", nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    po: Mapped["PurchaseOrder | None"] = relationship(foreign_keys=[po_id])
    lines: Mapped[list["SupplierBillLine"]] = relationship(back_populates="bill", cascade="all, delete-orphan")


class SupplierBillLine(db.Model):
    __tablename__ = "supplier_bill_lines"
    __table_args__ = (Index("ix_supplier_bill_lines_bill", "bill_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    bill_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("supplier_bills.id", ondelete="CASCADE"), nullable=False)
    po_line_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_order_lines.id", ondelete="SET NULL"), nullable=True)
    grn_line_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("goods_receipt_lines.id", ondelete="SET NULL"), nullable=True)
    company_product_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True)
    description: Mapped[str] = mapped_column(String(300), nullable=False)
    hsn_code: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), default=1, nullable=False)
    unit_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    line_total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)

    bill: Mapped["SupplierBill"] = relationship(back_populates="lines")


class SupplierPayment(db.Model):
    __tablename__ = "supplier_payments"
    __table_args__ = (UniqueConstraint("company_id", "payment_number", name="uq_supplier_payment_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    payment_number: Mapped[str] = mapped_column(String(40), nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False)
    bill_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("supplier_bills.id", ondelete="CASCADE"), nullable=False)
    bank_account_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("bank_cash_accounts.id", ondelete="SET NULL", use_alter=True, name="fk_supplier_payments_bank_acct_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_supplier_payments_journal_id"), nullable=True
    )
    amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    tds_deducted_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    payment_mode: Mapped[str] = mapped_column(String(24), default="bank_transfer", nullable=False)
    reference_no: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    payment_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    notes: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    recorded_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    bill: Mapped["SupplierBill"] = relationship(foreign_keys=[bill_id])


class PurchaseReturn(db.Model):
    __tablename__ = "purchase_returns"
    __table_args__ = (UniqueConstraint("company_id", "return_number", name="uq_purchase_return_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    return_number: Mapped[str] = mapped_column(String(40), nullable=False)
    debit_note_no: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False)
    warehouse_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="RESTRICT"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="RESTRICT"), nullable=False)
    po_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("purchase_orders.id", ondelete="SET NULL", name="fk_purchase_returns_po_id"), nullable=True
    )
    grn_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("goods_receipt_notes.id", ondelete="SET NULL", name="fk_purchase_returns_grn_id"), nullable=True
    )
    bill_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("supplier_bills.id", ondelete="SET NULL", name="fk_purchase_returns_bill_id"), nullable=True
    )
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_purchase_returns_movement_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", use_alter=True, name="fk_purchase_returns_journal_id"), nullable=True
    )
    qty: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    unit_cost_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    total_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    from_damaged: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    return_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    reason: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="completed", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    warehouse: Mapped["Warehouse"] = relationship(foreign_keys=[warehouse_id])
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])
    serial_links: Mapped[list["PurchaseReturnSerial"]] = relationship(back_populates="purchase_return", cascade="all, delete-orphan")


class PurchaseReturnSerial(db.Model):
    __tablename__ = "purchase_return_serials"
    __table_args__ = (UniqueConstraint("purchase_return_id", "serial_id", name="uq_purchase_return_serial_pr_sn"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    purchase_return_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_returns.id", ondelete="CASCADE"), nullable=False)
    serial_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="CASCADE"), nullable=False)

    purchase_return: Mapped["PurchaseReturn"] = relationship(back_populates="serial_links")


class SupplierPriceHistory(db.Model):
    __tablename__ = "supplier_price_history"
    __table_args__ = (Index("ix_sup_price_hist_prod", "company_id", "company_product_id", "recorded_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    supplier_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="CASCADE"), nullable=False)
    company_product_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="CASCADE"), nullable=False)
    po_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("purchase_orders.id", ondelete="SET NULL"), nullable=True)
    unit_price_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    gst_rate_pct: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=12, nullable=False)
    currency_code: Mapped[str] = mapped_column(String(8), default="INR", server_default="INR", nullable=False)
    effective_from: Mapped[date | None] = mapped_column(Date, nullable=True)
    recorded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    supplier: Mapped["Supplier"] = relationship(foreign_keys=[supplier_id])
    product: Mapped["CompanyProduct"] = relationship(foreign_keys=[company_product_id])


# ==============================================================================
# 13. FINANCE & ACCOUNTING BACKBONE (COA, GL, JOURNALS, BANK, EXPENSES)
# ==============================================================================
class CompanyAccountingCounter(db.Model):
    __tablename__ = "company_accounting_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    journal_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    expense_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Account(db.Model):
    __tablename__ = "gl_accounts"
    __table_args__ = (UniqueConstraint("company_id", "code", name="uq_gl_account_company_code"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    parent_account_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_accounts.id", ondelete="SET NULL", name="fk_gl_accounts_parent_id"), nullable=True
    )
    code: Mapped[str] = mapped_column(String(24), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    account_type: Mapped[str] = mapped_column(String(24), nullable=False)
    sub_type: Mapped[str] = mapped_column(String(40), default="general", nullable=False)
    normal_balance: Mapped[str] = mapped_column(String(12), default="debit", server_default="debit", nullable=False)
    is_system: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class JournalEntry(db.Model):
    __tablename__ = "gl_journal_entries"
    __table_args__ = (
        UniqueConstraint("company_id", "entry_number", name="uq_gl_journal_company_number"),
        CheckConstraint("total_debit_inr = total_credit_inr", name="ck_gl_journal_balanced"),
        Index("ix_gl_journal_company_date", "company_id", "entry_date"),
        Index("ix_gl_journal_company_ref", "company_id", "reference_type", "reference_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    entry_number: Mapped[str] = mapped_column(String(40), nullable=False)
    entry_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    fiscal_period: Mapped[str] = mapped_column(String(10), default="", server_default="", nullable=False)
    reference_type: Mapped[str] = mapped_column(String(40), default="manual", nullable=False)
    reference_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    reversed_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", name="fk_gl_journal_reversed_id"), nullable=True
    )
    narration: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="posted", nullable=False)
    is_locked: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    total_debit_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    total_credit_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    lines: Mapped[list["JournalLine"]] = relationship(back_populates="entry", cascade="all, delete-orphan")


class JournalLine(db.Model):
    __tablename__ = "gl_journal_lines"
    __table_args__ = (
        Index("ix_gl_lines_company_acct", "company_id", "account_id"),
        Index("ix_gl_lines_entry", "entry_id"),
        Index("ix_gl_lines_company_project", "company_id", "project_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    entry_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="CASCADE"), nullable=False)
    account_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_accounts.id", ondelete="RESTRICT"), nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="SET NULL", name="fk_gl_lines_customer_id"), nullable=True
    )
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_gl_lines_supplier_id"), nullable=True
    )
    employee_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="SET NULL", use_alter=True, name="fk_gl_lines_employee_id"), nullable=True
    )
    debit_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    credit_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    description: Mapped[str] = mapped_column(String(240), default="", nullable=False)

    entry: Mapped["JournalEntry"] = relationship(back_populates="lines")
    account: Mapped["Account"] = relationship(foreign_keys=[account_id])


class BankCashAccount(db.Model):
    __tablename__ = "bank_cash_accounts"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    account_name: Mapped[str] = mapped_column(String(120), nullable=False)
    account_kind: Mapped[str] = mapped_column(String(16), default="bank", nullable=False)
    bank_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    account_number_masked: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    ifsc: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    opening_balance_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    current_balance_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    gl_account_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_accounts.id", ondelete="SET NULL"), nullable=True)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("0"), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_bank_accounts_created_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class BankStatementLine(db.Model):
    __tablename__ = "bank_statement_lines"
    __table_args__ = (Index("ix_bank_stmt_acct_date_rec", "bank_account_id", "txn_date", "reconciled"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    bank_account_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("bank_cash_accounts.id", ondelete="CASCADE"), nullable=False)
    txn_date: Mapped[date] = mapped_column(Date, nullable=False)
    description: Mapped[str] = mapped_column(String(240), nullable=False)
    reference_no: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    debit_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    credit_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    reconciled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    matched_journal_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL"), nullable=True)
    reconciled_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_bank_stmt_reconciled_by_id"), nullable=True
    )
    import_batch_id: Mapped[str] = mapped_column(String(64), default="", server_default="", nullable=False)
    reconciled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    bank_account: Mapped["BankCashAccount"] = relationship(foreign_keys=[bank_account_id])


class Expense(db.Model):
    __tablename__ = "expenses"
    __table_args__ = (
        UniqueConstraint("company_id", "expense_number", name="uq_expense_company_number"),
        Index("ix_expenses_company_project", "company_id", "project_id"),
        Index("ix_expenses_company_date", "company_id", "expense_date"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    expense_number: Mapped[str] = mapped_column(String(40), nullable=False)
    expense_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    category: Mapped[str] = mapped_column(String(40), default="other", nullable=False)
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_expenses_supplier_id"), nullable=True
    )
    employee_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="SET NULL", use_alter=True, name="fk_expenses_employee_id"), nullable=True
    )
    vendor_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    vendor_gstin: Mapped[str] = mapped_column(String(15), default="", server_default="", nullable=False)
    hsn_sac_code: Mapped[str] = mapped_column(String(16), default="", server_default="", nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    bank_account_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("bank_cash_accounts.id", ondelete="SET NULL"), nullable=True)
    amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    gst_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    tds_section: Mapped[str] = mapped_column(String(24), default="none", server_default="none", nullable=False)
    tds_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    total_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), nullable=False)
    payment_mode: Mapped[str] = mapped_column(String(24), default="bank_transfer", nullable=False)
    reference_no: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    receipt_url: Mapped[str] = mapped_column(String(500), default="", server_default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="posted", server_default="posted", nullable=False)
    approved_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_expenses_approved_by_id"), nullable=True
    )
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL"), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    project: Mapped["Project | None"] = relationship(foreign_keys=[project_id])


# ==============================================================================
# 14. HR & PAYROLL, SERVICE EXTENSIONS, AND AI COPILOT
# ==============================================================================
class CompanyHrCounter(db.Model):
    __tablename__ = "company_hr_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    emp_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Department(db.Model):
    __tablename__ = "hr_departments"
    __table_args__ = (UniqueConstraint("company_id", "name", name="uq_hr_dept_company_name"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    code: Mapped[str] = mapped_column(String(24), default="", nullable=False)
    head_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class Designation(db.Model):
    __tablename__ = "hr_designations"
    __table_args__ = (UniqueConstraint("company_id", "name", name="uq_hr_desig_company_name"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    department_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_departments.id", ondelete="SET NULL"), nullable=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    level: Mapped[str] = mapped_column(String(40), default="Executive", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("1"), nullable=False)
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=True)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class EmployeeProfile(db.Model):
    __tablename__ = "hr_employees"
    __table_args__ = (UniqueConstraint("company_id", "employee_code", name="uq_hr_emp_company_code"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reporting_manager_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="SET NULL", name="fk_hr_emp_manager_id"), nullable=True
    )
    employee_code: Mapped[str] = mapped_column(String(40), nullable=False)
    full_name: Mapped[str] = mapped_column(String(120), nullable=False)
    phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    department_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_departments.id", ondelete="SET NULL"), nullable=True)
    designation_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_designations.id", ondelete="SET NULL"), nullable=True)
    joining_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    exit_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    employment_type: Mapped[str] = mapped_column(String(24), default="full_time", nullable=False)
    base_salary_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    hra_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    allowances_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    pf_deduction_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    pan: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    uan_number: Mapped[str] = mapped_column(String(24), default="", server_default="", nullable=False)
    esi_number: Mapped[str] = mapped_column(String(24), default="", server_default="", nullable=False)
    aadhaar_last4: Mapped[str] = mapped_column(String(4), default="", server_default="", nullable=False)
    bank_account: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    ifsc: Mapped[str] = mapped_column(String(16), default="", nullable=False)
    emergency_contact: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="active", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL", name="fk_hr_emp_created_by_id"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    department: Mapped["Department | None"] = relationship(foreign_keys=[department_id])
    designation: Mapped["Designation | None"] = relationship(foreign_keys=[designation_id])
    user: Mapped["User | None"] = relationship(foreign_keys=[user_id])


class AttendanceRecord(db.Model):
    __tablename__ = "hr_attendance_records"
    __table_args__ = (UniqueConstraint("company_id", "employee_id", "work_date", name="uq_hr_attendance_emp_date"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    employee_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="CASCADE"), nullable=False)
    work_date: Mapped[date] = mapped_column(Date, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="present", nullable=False)
    project_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL"), nullable=True)
    check_in_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    check_out_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    hours_worked: Mapped[Decimal | None] = mapped_column(Numeric(5, 2), nullable=True)
    overtime_hours: Mapped[Decimal] = mapped_column(Numeric(5, 2), default=0, server_default="0", nullable=False)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    marked_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    employee: Mapped["EmployeeProfile"] = relationship(foreign_keys=[employee_id])


class LeaveRequest(db.Model):
    __tablename__ = "hr_leave_requests"
    __table_args__ = (Index("ix_hr_leave_company_emp_status", "company_id", "employee_id", "status"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    employee_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="CASCADE"), nullable=False)
    leave_type: Mapped[str] = mapped_column(String(24), default="casual", nullable=False)
    start_date: Mapped[date] = mapped_column(Date, nullable=False)
    end_date: Mapped[date] = mapped_column(Date, nullable=False)
    days_count: Mapped[Decimal] = mapped_column(Numeric(5, 1), default=1, nullable=False)
    reason: Mapped[str] = mapped_column(String(400), default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    review_notes: Mapped[str] = mapped_column(String(400), default="", server_default="", nullable=False)
    reviewed_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    employee: Mapped["EmployeeProfile"] = relationship(foreign_keys=[employee_id])


class PayrollRun(db.Model):
    __tablename__ = "hr_payroll_runs"
    __table_args__ = (UniqueConstraint("company_id", "pay_month", name="uq_hr_payroll_company_month"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    pay_month: Mapped[str] = mapped_column(String(7), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="processed", nullable=False)
    total_gross_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    total_deductions_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    total_net_inr: Mapped[Decimal] = mapped_column(Numeric(16, 2), default=0, nullable=False)
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL"), nullable=True)
    bank_account_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("bank_cash_accounts.id", ondelete="SET NULL", name="fk_hr_payroll_bank_acct_id"), nullable=True
    )
    payment_mode: Mapped[str] = mapped_column(String(24), default="bank_transfer", server_default="bank_transfer", nullable=False)
    processed_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    slips: Mapped[list["PayrollSlip"]] = relationship(back_populates="payroll_run", cascade="all, delete-orphan")


class PayrollSlip(db.Model):
    __tablename__ = "hr_payroll_slips"
    __table_args__ = (UniqueConstraint("payroll_run_id", "employee_id", name="uq_hr_payroll_slip_run_emp"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    payroll_run_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_payroll_runs.id", ondelete="CASCADE"), nullable=False)
    employee_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="CASCADE"), nullable=False)
    working_days: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    payable_days: Mapped[Decimal] = mapped_column(Numeric(5, 1), default=30, nullable=False)
    basic_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    hra_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    allowances_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    pf_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    esi_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    pt_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    tds_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    gross_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    deductions_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    net_pay_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    payment_reference: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)

    payroll_run: Mapped["PayrollRun"] = relationship(back_populates="slips")
    employee: Mapped["EmployeeProfile"] = relationship(foreign_keys=[employee_id])


class EmployeeDocument(db.Model):
    __tablename__ = "hr_employee_documents"
    __table_args__ = (Index("ix_hr_emp_docs_emp", "employee_id"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    employee_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="CASCADE"), nullable=False)
    doc_type: Mapped[str] = mapped_column(String(40), default="id_proof", nullable=False)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    file_url: Mapped[str] = mapped_column(String(500), nullable=False)
    expires_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    uploaded_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    employee: Mapped["EmployeeProfile"] = relationship(foreign_keys=[employee_id])


class HrJobOpening(db.Model):
    __tablename__ = "hr_job_openings"
    __table_args__ = (
        UniqueConstraint("company_id", "job_code", name="uq_hr_job_company_code"),
        Index("ix_hr_jobs_company_status", "company_id", "status"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    job_code: Mapped[str] = mapped_column(String(40), nullable=False)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    department_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_departments.id", ondelete="SET NULL"), nullable=True)
    employment_type: Mapped[str] = mapped_column(String(24), default="full_time", nullable=False)
    location: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    openings_count: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    min_salary_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    max_salary_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="open", nullable=False)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    department: Mapped["Department | None"] = relationship(foreign_keys=[department_id])
    candidates: Mapped[list["HrCandidate"]] = relationship(back_populates="job_opening", cascade="all, delete-orphan")


class HrCandidate(db.Model):
    __tablename__ = "hr_candidates"
    __table_args__ = (Index("ix_hr_candidates_company_stage", "company_id", "stage"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    job_opening_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_job_openings.id", ondelete="CASCADE"), nullable=False)
    full_name: Mapped[str] = mapped_column(String(120), nullable=False)
    email: Mapped[str] = mapped_column(String(254), default="", nullable=False)
    phone: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    stage: Mapped[str] = mapped_column(String(24), default="applied", nullable=False)
    experience_years: Mapped[Decimal] = mapped_column(Numeric(4, 1), default=0, nullable=False)
    expected_ctc_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, nullable=False)
    source: Mapped[str] = mapped_column(String(60), default="direct", nullable=False)
    interview_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    hired_employee_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("hr_employees.id", ondelete="SET NULL"), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    job_opening: Mapped["HrJobOpening"] = relationship(back_populates="candidates")
    hired_employee: Mapped["EmployeeProfile | None"] = relationship(foreign_keys=[hired_employee_id])


class CompanyHoliday(db.Model):
    __tablename__ = "hr_holidays"
    __table_args__ = (UniqueConstraint("company_id", "holiday_date", "name", name="uq_hr_holiday_company_date_name"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    holiday_date: Mapped[date] = mapped_column(Date, nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    holiday_type: Mapped[str] = mapped_column(String(24), default="public", nullable=False)
    notes: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class CompanyServiceCounter(db.Model):
    __tablename__ = "company_service_counters"

    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    claim_last_number: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ticket_last_number: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class WarrantyClaim(db.Model):
    __tablename__ = "service_warranty_claims"
    __table_args__ = (UniqueConstraint("company_id", "claim_number", name="uq_warranty_claim_company_number"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    claim_number: Mapped[str] = mapped_column(String(40), nullable=False)
    warranty_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("warranty_records.id", ondelete="CASCADE"), nullable=False)
    ticket_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("service_tickets.id", ondelete="SET NULL"), nullable=True)
    customer_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("customers.id", ondelete="CASCADE"), nullable=False)
    supplier_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("suppliers.id", ondelete="SET NULL", name="fk_warranty_claims_supplier_id"), nullable=True
    )
    claim_type: Mapped[str] = mapped_column(String(24), default="oem_replacement", nullable=False)
    fault_description: Mapped[str] = mapped_column(String(500), nullable=False)
    old_serial_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="SET NULL", name="fk_warranty_claims_old_serial_id"), nullable=True
    )
    old_serial_number: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    replacement_warehouse_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("warehouses.id", ondelete="SET NULL"), nullable=True)
    replacement_product_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("company_products.id", ondelete="SET NULL"), nullable=True)
    replacement_serial_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_serial_numbers.id", ondelete="SET NULL", name="fk_warranty_claims_repl_serial_id"), nullable=True
    )
    replacement_serial_number: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    movement_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("inventory_movements.id", ondelete="SET NULL", name="fk_warranty_claims_movement_id"), nullable=True
    )
    challan_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("delivery_challans.id", ondelete="SET NULL", name="fk_warranty_claims_challan_id"), nullable=True
    )
    journal_entry_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("gl_journal_entries.id", ondelete="SET NULL", name="fk_warranty_claims_journal_id"), nullable=True
    )
    credit_note_invoice_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("invoices.id", ondelete="SET NULL", name="fk_warranty_claims_cn_invoice_id"), nullable=True
    )
    claim_amount_inr: Mapped[Decimal] = mapped_column(Numeric(14, 2), default=0, server_default="0", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="submitted", nullable=False)
    resolution_notes: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)

    warranty: Mapped["WarrantyRecord"] = relationship(foreign_keys=[warranty_id])
    customer: Mapped["Customer"] = relationship(foreign_keys=[customer_id])


class ServiceVisitReport(db.Model):
    __tablename__ = "service_visit_reports"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    ticket_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("service_tickets.id", ondelete="CASCADE"), nullable=True)
    amc_schedule_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("amc_schedules.id", ondelete="CASCADE"), nullable=True)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="SET NULL", name="fk_visit_reports_project_id"), nullable=True
    )
    technician_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="SET NULL"), nullable=True)
    visit_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(timezone.utc).date(), nullable=False)
    check_in_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    check_out_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    findings: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    work_done: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    parts_used_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    photo_url: Mapped[str] = mapped_column(String(500), default="", server_default="", nullable=False)
    customer_signoff_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=True)


class CopilotConversation(db.Model):
    __tablename__ = "copilot_conversations"
    __table_args__ = (Index("ix_copilot_conv_comp_user_upd", "company_id", "user_id", "updated_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False)
    title: Mapped[str] = mapped_column(String(160), default="Business Copilot Session", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)

    messages: Mapped[list["CopilotMessage"]] = relationship(back_populates="conversation", cascade="all, delete-orphan", order_by="CopilotMessage.created_at.asc()")


class CopilotMessage(db.Model):
    __tablename__ = "copilot_messages"
    __table_args__ = (Index("ix_copilot_msg_conv_created", "conversation_id", "created_at"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False)
    conversation_id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), ForeignKey("copilot_conversations.id", ondelete="CASCADE"), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    model_name: Mapped[str] = mapped_column(String(80), default="", server_default="", nullable=False)
    token_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    citations_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)

    conversation: Mapped["CopilotConversation"] = relationship(back_populates="messages")
