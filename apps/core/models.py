"""Core identity, multi-tenant company, membership, and settings models."""
from __future__ import annotations

import uuid

from django.contrib.auth.base_user import AbstractBaseUser, BaseUserManager
from django.contrib.auth.models import PermissionsMixin
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models import Q

from .roles import BUSINESS_TYPES, COMPANY_ROLES, MEMBERSHIP_STATUSES


class UserManager(BaseUserManager["User"]):
    use_in_migrations = True

    def _create_user(self, email: str, password: str | None, **extra_fields: object) -> "User":
        if not email:
            raise ValueError("Email address is required.")
        normalized_email = self.normalize_email(email).strip().lower()
        full_name = str(extra_fields.pop("full_name", "") or "").strip()[:120]
        phone = str(extra_fields.pop("phone", "") or "").strip()[:20] or None

        user = self.model(email=normalized_email, **extra_fields)
        if password:
            user.set_password(password)
        else:
            user.set_unusable_password()
        user.save(using=self._db)

        Profile.objects.update_or_create(
            user=user,
            defaults={
                "email": normalized_email,
                "full_name": full_name or None,
                "phone": phone,
            },
        )
        return user

    def create_user(self, email: str, password: str | None = None, **extra_fields: object) -> "User":
        extra_fields.setdefault("is_staff", False)
        extra_fields.setdefault("is_superuser", False)
        return self._create_user(email, password, **extra_fields)

    def create_superuser(self, email: str, password: str | None = None, **extra_fields: object) -> "User":
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)
        return self._create_user(email, password, **extra_fields)


class User(AbstractBaseUser, PermissionsMixin):
    """Application-owned authentication identity replacing Supabase auth.users."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    email = models.EmailField(max_length=254, unique=True)
    is_active = models.BooleanField(default=True)
    is_staff = models.BooleanField(default=False)
    email_verified_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    objects = UserManager()

    USERNAME_FIELD = "email"
    REQUIRED_FIELDS: list[str] = []

    class Meta:
        db_table = "auth_users"

    def __str__(self) -> str:
        return self.email


class Profile(models.Model):
    """Individual human identity profile (1:1 with User)."""

    user = models.OneToOneField(
        User,
        on_delete=models.CASCADE,
        primary_key=True,
        related_name="profile",
    )
    full_name = models.CharField(max_length=120, null=True, blank=True)
    email = models.EmailField(max_length=254, null=True, blank=True)
    phone = models.CharField(max_length=20, null=True, blank=True)
    avatar_url = models.URLField(max_length=500, null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "profiles"

    @property
    def display_name(self) -> str:
        if self.full_name and self.full_name.strip():
            return self.full_name.strip()
        if self.email:
            return self.email.split("@")[0]
        return "Team member"


class Company(models.Model):
    """Independent tenant solar EPC workspace."""

    BUSINESS_TYPE_CHOICES = [(val, val) for val in BUSINESS_TYPES]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=120)
    slug = models.SlugField(max_length=80, unique=True)
    business_type = models.CharField(max_length=20, choices=BUSINESS_TYPE_CHOICES)
    owner_user = models.ForeignKey(
        User,
        on_delete=models.PROTECT,
        related_name="owned_companies",
    )
    contact_email = models.EmailField(max_length=254)
    contact_phone = models.CharField(max_length=20)
    city = models.CharField(max_length=80, blank=True, default="")
    state = models.CharField(max_length=80, blank=True, default="")
    logo_url = models.URLField(max_length=500, null=True, blank=True)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "companies"
        ordering = ["name"]

    def __str__(self) -> str:
        return f"{self.name} ({self.slug})"


class CompanyMembership(models.Model):
    """Per-workspace user role & membership status."""

    ROLE_CHOICES = [(r, r) for r in COMPANY_ROLES]
    STATUS_CHOICES = [(s, s) for s in MEMBERSHIP_STATUSES]

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(
        Company,
        on_delete=models.CASCADE,
        related_name="memberships",
    )
    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="company_memberships",
    )
    role = models.CharField(max_length=32, choices=ROLE_CHOICES)
    status = models.CharField(max_length=16, choices=STATUS_CHOICES, default="active")
    invited_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="sent_company_invitations",
    )
    joined_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_memberships"
        constraints = [
            models.UniqueConstraint(
                fields=["company", "user"],
                name="uq_company_membership_company_user",
            ),
            models.UniqueConstraint(
                fields=["company"],
                condition=Q(role="owner", status="active"),
                name="uq_company_single_active_owner",
            ),
        ]

    def clean(self) -> None:
        if self.role == "owner" and self.status != "active":
            raise ValidationError("An owner membership must remain active.")

    def __str__(self) -> str:
        return f"{self.user.email} @ {self.company.slug} [{self.role}:{self.status}]"


class CompanySettings(models.Model):
    """Non-secret configuration record per company (INR, Asia/Kolkata, calculator defaults)."""

    company = models.OneToOneField(
        Company,
        on_delete=models.CASCADE,
        primary_key=True,
        related_name="settings",
    )
    currency_code = models.CharField(max_length=8, default="INR")
    timezone = models.CharField(max_length=64, default="Asia/Kolkata")
    calculator_defaults_json = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_settings"
