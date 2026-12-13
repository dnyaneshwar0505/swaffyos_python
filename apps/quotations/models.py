"""Quotation settings, core quotations, revisions, PDF documents, and public sharing models."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.calculator.models import SolarCalculation
from apps.catalog.models import CompanyProduct
from apps.core.models import Company
from apps.crm.models import Lead, SiteSurvey

QUOTATION_SEGMENTS = (
    ("residential", "Residential"),
    ("commercial", "Commercial & Industrial"),
)

QUOTATION_STATUSES = (
    ("draft", "Draft"),
    ("in_review", "In Review"),
    ("approved", "Approved"),
    ("sent", "Sent"),
    ("accepted", "Accepted"),
    ("rejected", "Rejected"),
    ("expired", "Expired"),
    ("converted", "Converted to Project"),
)

QUOTATION_TAX_MODES = (
    ("intra_state_cgst_sgst", "Intra-State (CGST + SGST)"),
    ("inter_state_igst", "Inter-State (IGST)"),
)

LINE_ITEM_SOURCES = (
    ("product", "Catalog Product"),
    ("custom", "Custom Item"),
)

CHARGE_CATEGORIES = (
    ("installation", "Installation"),
    ("transportation", "Transportation"),
    ("civil_work", "Civil Work"),
    ("electrical_work", "Electrical Work"),
    ("additional_materials", "Additional Materials"),
    ("commissioning", "Commissioning"),
    ("net_metering", "Net Metering"),
    ("other", "Other"),
)

CUSTOMER_RESPONSE_TYPES = (
    ("accepted", "Accepted"),
    ("rejected", "Rejected"),
    ("change_requested", "Change Requested"),
)

SHARE_EVENT_TYPES = (
    ("viewed", "Viewed"),
    ("pdf_downloaded", "PDF Downloaded"),
)


class CompanyBusinessProfile(models.Model):
    company = models.OneToOneField(
        Company, on_delete=models.CASCADE, primary_key=True, related_name="business_profile"
    )
    legal_name = models.CharField(max_length=160)
    gstin = models.CharField(max_length=15, null=True, blank=True)
    registered_address = models.CharField(max_length=400, null=True, blank=True)
    city = models.CharField(max_length=80, null=True, blank=True)
    state = models.CharField(max_length=80, null=True, blank=True)
    pin_code = models.CharField(max_length=6, null=True, blank=True)
    contact_email = models.EmailField(max_length=320, null=True, blank=True)
    contact_phone = models.CharField(max_length=20, null=True, blank=True)
    signatory_name = models.CharField(max_length=120, null=True, blank=True)
    signatory_designation = models.CharField(max_length=120, null=True, blank=True)
    logo_url = models.CharField(max_length=2048, null=True, blank=True)
    primary_color = models.CharField(max_length=7, null=True, blank=True)
    quotation_prefix = models.CharField(max_length=12, default="QT")
    default_validity_days = models.PositiveSmallIntegerField(default=15)
    residential_terms_and_conditions = models.TextField(blank=True, default="")
    commercial_terms_and_conditions = models.TextField(blank=True, default="")
    residential_payment_milestones = models.JSONField(default=list, blank=True)
    commercial_payment_milestones = models.JSONField(default=list, blank=True)
    default_customer_notes = models.TextField(blank=True, default="")
    default_internal_review_instructions = models.TextField(blank=True, default="")
    default_footer_text = models.TextField(blank=True, default="")
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_business_profiles"


class CompanyFinancialProfile(models.Model):
    """Restricted banking/PAN settings separated from general business profile."""

    company = models.OneToOneField(
        Company, on_delete=models.CASCADE, primary_key=True, related_name="financial_profile"
    )
    pan = models.CharField(max_length=10, null=True, blank=True)
    bank_account_holder_name = models.CharField(max_length=160, null=True, blank=True)
    bank_name = models.CharField(max_length=120, null=True, blank=True)
    bank_account_number = models.CharField(max_length=24, null=True, blank=True)
    bank_ifsc_code = models.CharField(max_length=11, null=True, blank=True)
    bank_branch = models.CharField(max_length=120, null=True, blank=True)
    updated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_financial_profiles"


class CompanyQuotationCounter(models.Model):
    company = models.OneToOneField(
        Company, on_delete=models.CASCADE, primary_key=True, related_name="quotation_counter"
    )
    last_number = models.PositiveIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_quotation_counters"


class Quotation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="quotations")
    lead = models.ForeignKey(Lead, on_delete=models.SET_NULL, null=True, blank=True, related_name="quotations")
    survey = models.ForeignKey(
        SiteSurvey, on_delete=models.SET_NULL, null=True, blank=True, related_name="quotations"
    )
    calculation = models.ForeignKey(
        SolarCalculation, on_delete=models.SET_NULL, null=True, blank=True, related_name="quotations"
    )
    quotation_number = models.CharField(max_length=40)
    revision_number = models.PositiveIntegerField(default=1)
    parent_quotation = models.ForeignKey(
        "self", on_delete=models.SET_NULL, null=True, blank=True, related_name="child_revisions"
    )
    segment = models.CharField(max_length=24, choices=QUOTATION_SEGMENTS, default="residential")
    status = models.CharField(max_length=24, choices=QUOTATION_STATUSES, default="draft")
    tax_mode = models.CharField(
        max_length=32, choices=QUOTATION_TAX_MODES, default="intra_state_cgst_sgst"
    )
    title = models.CharField(max_length=160)
    valid_until = models.DateField(null=True, blank=True)
    system_capacity_kw = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    discount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    subsidy_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    subtotal_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    taxable_amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    cgst_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    sgst_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    igst_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    total_tax_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    grand_total_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    net_customer_payable_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    customer_name = models.CharField(max_length=120)
    customer_phone = models.CharField(max_length=20, blank=True, default="")
    customer_email = models.EmailField(max_length=254, blank=True, default="")
    customer_address = models.CharField(max_length=400, blank=True, default="")
    customer_gstin = models.CharField(max_length=15, blank=True, default="")

    customer_notes = models.TextField(blank=True, default="")
    terms_and_conditions = models.TextField(blank=True, default="")
    internal_review_notes = models.TextField(blank=True, default="")

    company_snapshot = models.JSONField(default=dict, blank=True)
    customer_snapshot = models.JSONField(default=dict, blank=True)
    system_snapshot = models.JSONField(default=dict, blank=True)

    approved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="approved_quotations",
    )
    approved_at = models.DateTimeField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_quotations",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "quotations"
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "quotation_number", "revision_number"],
                name="uq_quotation_company_number_rev",
            )
        ]

    def __str__(self) -> str:
        return f"{self.quotation_number} R{self.revision_number} ({self.status})"


class QuotationPaymentInstruction(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="payment_milestones")
    display_order = models.PositiveIntegerField(default=1)
    label = models.CharField(max_length=120)
    percentage = models.DecimalField(max_digits=5, decimal_places=2)
    amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    class Meta:
        db_table = "quotation_payment_instructions"
        ordering = ["display_order", "id"]


class QuotationLineItem(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="line_items")
    source = models.CharField(max_length=16, choices=LINE_ITEM_SOURCES, default="product")
    company_product = models.ForeignKey(
        CompanyProduct, on_delete=models.SET_NULL, null=True, blank=True
    )
    display_order = models.PositiveIntegerField(default=1)
    item_name = models.CharField(max_length=160)
    description = models.CharField(max_length=400, blank=True, default="")
    hsn_code = models.CharField(max_length=16, blank=True, default="")
    unit_of_measure = models.CharField(max_length=24, default="piece")
    quantity = models.DecimalField(max_digits=12, decimal_places=3, default=1)
    unit_price_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    gst_rate_pct = models.DecimalField(max_digits=5, decimal_places=2, default=12)
    taxable_amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    tax_amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    line_total_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    class Meta:
        db_table = "quotation_line_items"
        ordering = ["display_order", "id"]


class QuotationCustomCharge(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="custom_charges")
    display_order = models.PositiveIntegerField(default=1)
    category = models.CharField(max_length=32, choices=CHARGE_CATEGORIES, default="installation")
    label = models.CharField(max_length=160)
    amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    gst_rate_pct = models.DecimalField(max_digits=5, decimal_places=2, default=18)
    tax_amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    total_amount_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)

    class Meta:
        db_table = "quotation_custom_charges"
        ordering = ["display_order", "id"]


class QuotationRevision(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="revisions")
    revision_number = models.PositiveIntegerField()
    snapshot_payload = models.JSONField(default=dict)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_revisions"
        ordering = ["-revision_number"]


class QuotationActionIdempotency(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(
        Quotation, on_delete=models.CASCADE, null=True, blank=True, related_name="idempotency_keys"
    )
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    action_name = models.CharField(max_length=64)
    submission_token = models.UUIDField()
    resource_id = models.UUIDField(null=True, blank=True)
    response_message = models.CharField(max_length=300, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_action_idempotency"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "submission_token"],
                name="uq_quotation_idemp_company_token",
            )
        ]


class QuotationPdfDocument(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="pdf_documents")
    revision_number = models.PositiveIntegerField()
    snapshot_hash = models.CharField(max_length=64)
    pdf_sha256 = models.CharField(max_length=64)
    template_version = models.CharField(max_length=32, default="v1")
    storage_bucket = models.CharField(max_length=64, default="local-quotation-pdfs")
    storage_path = models.CharField(max_length=500)
    file_size_bytes = models.PositiveIntegerField()
    is_current = models.BooleanField(default=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_pdf_documents"
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "quotation", "snapshot_hash"],
                name="uq_quotation_pdf_snapshot_hash",
            )
        ]


class QuotationShareLink(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="share_links")
    token_hash = models.CharField(max_length=64, unique=True)
    token_hint = models.CharField(max_length=16, blank=True, default="")
    expires_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_share_links"
        ordering = ["-created_at"]


class QuotationCustomerResponse(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(
        Quotation, on_delete=models.CASCADE, related_name="customer_responses"
    )
    share_link = models.ForeignKey(
        QuotationShareLink, on_delete=models.SET_NULL, null=True, blank=True
    )
    response_type = models.CharField(max_length=24, choices=CUSTOMER_RESPONSE_TYPES)
    responder_name = models.CharField(max_length=120)
    responder_comment = models.TextField(blank=True, default="")
    ip_hash = models.CharField(max_length=64, blank=True, default="")
    user_agent = models.CharField(max_length=300, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_customer_responses"
        ordering = ["-created_at"]


class QuotationShareEvent(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    quotation = models.ForeignKey(Quotation, on_delete=models.CASCADE, related_name="share_events")
    share_link = models.ForeignKey(QuotationShareLink, on_delete=models.CASCADE)
    event_type = models.CharField(max_length=24, choices=SHARE_EVENT_TYPES)
    ip_hash = models.CharField(max_length=64, blank=True, default="")
    user_agent = models.CharField(max_length=300, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "quotation_share_events"
        ordering = ["-created_at"]


class PublicRateLimit(models.Model):
    """Database-backed rate limiting replacing private.public_rate_limits."""

    scope_key = models.CharField(max_length=160, primary_key=True)
    window_started_at = models.DateTimeField()
    request_count = models.PositiveIntegerField(default=0)

    class Meta:
        db_table = "public_rate_limits"
