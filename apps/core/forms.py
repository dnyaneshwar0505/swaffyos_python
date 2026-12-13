"""Forms for authentication, onboarding, and workspace team management."""
from __future__ import annotations

from django import forms

from .roles import BUSINESS_TYPE_OPTIONS, COMPANY_ROLES, MEMBERSHIP_STATUSES
from .validators import PHONE_CHARACTER_PATTERN, is_valid_company_slug


class LoginForm(forms.Form):
    email = forms.EmailField(
        max_length=254,
        label="Work email",
        widget=forms.EmailInput(attrs={"autocomplete": "email", "placeholder": "you@company.in"}),
    )
    password = forms.CharField(
        max_length=128,
        label="Password",
        widget=forms.PasswordInput(attrs={"autocomplete": "current-password"}),
    )


class SignupForm(forms.Form):
    full_name = forms.CharField(
        min_length=2,
        max_length=100,
        label="Full name",
        widget=forms.TextInput(attrs={"autocomplete": "name", "placeholder": "Aarav Sharma"}),
    )
    email = forms.EmailField(
        max_length=254,
        label="Work email",
        widget=forms.EmailInput(attrs={"autocomplete": "email", "placeholder": "you@company.in"}),
    )
    password = forms.CharField(
        min_length=8,
        max_length=128,
        label="Password",
        widget=forms.PasswordInput(attrs={"autocomplete": "new-password"}),
    )
    confirm_password = forms.CharField(
        min_length=1,
        max_length=128,
        label="Confirm password",
        widget=forms.PasswordInput(attrs={"autocomplete": "new-password"}),
    )

    def clean(self):
        cleaned = super().clean()
        pw = cleaned.get("password")
        cpw = cleaned.get("confirm_password")
        if pw and cpw and pw != cpw:
            self.add_error("confirm_password", "Passwords do not match.")
        return cleaned


class OnboardingForm(forms.Form):
    company_name = forms.CharField(min_length=2, max_length=120, label="Company name")
    business_type = forms.ChoiceField(
        choices=[(opt[0], opt[1]) for opt in BUSINESS_TYPE_OPTIONS],
        label="Solar business segment",
    )
    company_slug = forms.CharField(
        required=False,
        max_length=80,
        label="Workspace URL slug (optional)",
        help_text="Lowercase letters, numbers, and hyphens. Leave blank to auto-generate.",
    )
    contact_email = forms.EmailField(max_length=254, label="Company contact email")
    contact_phone = forms.CharField(min_length=7, max_length=20, label="Company phone")
    city = forms.CharField(required=False, max_length=80, label="City")
    state = forms.CharField(required=False, max_length=80, label="State")
    full_name = forms.CharField(min_length=2, max_length=120, label="Your full name")
    owner_phone = forms.CharField(required=False, max_length=20, label="Your phone (optional)")

    def clean_company_slug(self) -> str:
        val = (self.cleaned_data.get("company_slug") or "").strip().lower()
        if val and not is_valid_company_slug(val):
            raise forms.ValidationError(
                "Workspace slug must be 2–80 characters using lowercase letters, numbers, and hyphens."
            )
        return val

    def clean_contact_phone(self) -> str:
        val = self.cleaned_data["contact_phone"].strip()
        if not PHONE_CHARACTER_PATTERN.match(val):
            raise forms.ValidationError(
                "Phone number can only include digits, spaces, +, -, and parentheses."
            )
        return val

    def clean_owner_phone(self) -> str:
        val = (self.cleaned_data.get("owner_phone") or "").strip()
        if val:
            if not (7 <= len(val) <= 20) or not PHONE_CHARACTER_PATTERN.match(val):
                raise forms.ValidationError(
                    "Phone number must be 7–20 valid phone characters."
                )
        return val


class TeamMemberForm(forms.Form):
    email = forms.EmailField(max_length=254, label="Team member email")
    full_name = forms.CharField(required=False, max_length=120, label="Full name")
    role = forms.ChoiceField(
        choices=[(r, r.replace("_", " ").title()) for r in COMPANY_ROLES if r != "owner"],
        label="Role",
    )
    status = forms.ChoiceField(
        choices=[(s, s.title()) for s in MEMBERSHIP_STATUSES],
        initial="active",
        label="Status",
    )
