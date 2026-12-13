"""Core views: landing, auth, onboarding, workspace dashboard, switching, and team."""
from __future__ import annotations

from django.contrib import messages
from django.contrib.auth import authenticate, login, logout
from django.contrib.auth.decorators import login_required
from django.http import HttpRequest, HttpResponse
from django.shortcuts import redirect, render
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.http import require_POST

from .decorators import workspace_permission_required, workspace_required
from .forms import LoginForm, OnboardingForm, SignupForm, TeamMemberForm
from .middleware import ACTIVE_COMPANY_SESSION_KEY
from .models import CompanyMembership, User
from .permissions import can_manage_target_role
from .roles import ROLE_DEFINITIONS
from .services import (
    WorkspaceServiceError,
    add_or_update_company_member,
    create_company_workspace,
)


def _safe_next_url(request: HttpRequest, default: str = "/workspace/") -> str:
    candidate = request.GET.get("next") or request.POST.get("next") or ""
    if candidate and url_has_allowed_host_and_scheme(
        candidate,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return candidate
    return default


def home_view(request: HttpRequest) -> HttpResponse:
    if request.user.is_authenticated:
        if getattr(request, "workspace_ctx", None):
            return redirect("/workspace/")
        return redirect("/onboarding/")
    return render(request, "core/home.html")


def login_view(request: HttpRequest) -> HttpResponse:
    if request.user.is_authenticated:
        return redirect("/workspace/" if getattr(request, "workspace_ctx", None) else "/onboarding/")

    next_url = _safe_next_url(request)
    form = LoginForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        email = form.cleaned_data["email"].strip().lower()
        password = form.cleaned_data["password"]
        user = authenticate(request, username=email, password=password)
        if user is not None and user.is_active:
            login(request, user)
            has_ws = CompanyMembership.objects.filter(
                user=user, status="active", company__is_active=True
            ).exists()
            return redirect(next_url if has_ws else "/onboarding/")
        form.add_error(None, "Invalid email or password.")

    return render(
        request,
        "core/login.html",
        {
            "form": form,
            "next_url": next_url,
            "signed_out": request.GET.get("signedOut") == "1",
        },
    )


def signup_view(request: HttpRequest) -> HttpResponse:
    if request.user.is_authenticated:
        return redirect("/workspace/" if getattr(request, "workspace_ctx", None) else "/onboarding/")

    form = SignupForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        email = form.cleaned_data["email"].strip().lower()
        if User.objects.filter(email=email).exists():
            form.add_error("email", "An account with this work email already exists.")
        else:
            user = User.objects.create_user(
                email=email,
                password=form.cleaned_data["password"],
                full_name=form.cleaned_data["full_name"],
            )
            login(request, user)
            messages.success(request, "Account created. Set up your solar workspace below.")
            return redirect("/onboarding/")

    return render(request, "core/signup.html", {"form": form})


@require_POST
def logout_view(request: HttpRequest) -> HttpResponse:
    logout(request)
    return redirect("/login/?signedOut=1")


@login_required
def onboarding_view(request: HttpRequest) -> HttpResponse:
    profile = getattr(request.user, "profile", None)
    initial = {
        "contact_email": request.user.email,
        "full_name": profile.full_name if profile and profile.full_name else "",
        "owner_phone": profile.phone if profile and profile.phone else "",
    }
    form = OnboardingForm(request.POST or None, initial=initial)

    if request.method == "POST" and form.is_valid():
        try:
            company = create_company_workspace(
                owner=request.user,
                company_name=form.cleaned_data["company_name"],
                business_type=form.cleaned_data["business_type"],
                company_slug=form.cleaned_data.get("company_slug", ""),
                contact_email=form.cleaned_data["contact_email"],
                contact_phone=form.cleaned_data["contact_phone"],
                city=form.cleaned_data.get("city", ""),
                state=form.cleaned_data.get("state", ""),
                owner_full_name=form.cleaned_data.get("full_name", ""),
                owner_phone=form.cleaned_data.get("owner_phone", ""),
            )
            request.session[ACTIVE_COMPANY_SESSION_KEY] = str(company.id)
            messages.success(request, f"Workspace '{company.name}' is ready.")
            return redirect("/workspace/")
        except WorkspaceServiceError as exc:
            form.add_error(None, str(exc))

    return render(
        request,
        "core/onboarding.html",
        {
            "form": form,
            "existing_memberships": getattr(request, "available_memberships", []),
        },
    )


@require_POST
@login_required
def switch_workspace_view(request: HttpRequest) -> HttpResponse:
    company_id = (request.POST.get("company_id") or "").strip()
    is_member = CompanyMembership.objects.filter(
        user=request.user,
        company_id=company_id,
        status="active",
        company__is_active=True,
    ).exists()
    if is_member:
        request.session[ACTIVE_COMPANY_SESSION_KEY] = company_id
        messages.info(request, "Switched active company workspace.")
    else:
        messages.error(request, "You do not have active access to that workspace.")
    return redirect(_safe_next_url(request, "/workspace/"))


@workspace_required
def workspace_dashboard_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    company = request.active_company

    # Aggregate live operational metrics across domain modules cleanly.
    from apps.calculator.models import SolarCalculation
    from apps.catalog.models import CompanyProduct
    from apps.crm.models import Lead, SiteSurvey
    from apps.inventory.models import InventoryBalance, Warehouse
    from apps.projects.models import Project
    from apps.quotations.models import Quotation

    leads_qs = Lead.objects.filter(company_id=ctx.company_id)
    if not ctx.has("leads:read_all") and ctx.has("leads:read_assigned"):
        leads_qs = leads_qs.filter(assigned_to=request.user)
    elif not ctx.has_any(("leads:read_all", "leads:read_assigned")):
        leads_qs = Lead.objects.none()

    surveys_qs = SiteSurvey.objects.filter(company_id=ctx.company_id)
    if not ctx.has("surveys:read_all") and ctx.has("surveys:read_assigned"):
        surveys_qs = surveys_qs.filter(surveyor=request.user)
    elif not ctx.has_any(("surveys:read_all", "surveys:read_assigned")):
        surveys_qs = SiteSurvey.objects.none()

    quotes_qs = Quotation.objects.filter(company_id=ctx.company_id)
    if not ctx.has("quotations:read_all") and ctx.has("quotations:read_assigned"):
        quotes_qs = quotes_qs.filter(created_by=request.user)
    elif not ctx.has_any(("quotations:read_all", "quotations:read_assigned")):
        quotes_qs = Quotation.objects.none()

    projects_qs = Project.objects.filter(company_id=ctx.company_id)
    if not ctx.has("projects:read_all") and ctx.has("projects:read_assigned"):
        projects_qs = projects_qs.filter(assigned_pm=request.user)
    elif not ctx.has_any(("projects:read_all", "projects:read_assigned")):
        projects_qs = Project.objects.none()

    low_stock_count = 0
    if ctx.has("inventory:read_balances"):
        for bal in InventoryBalance.objects.filter(company_id=ctx.company_id):
            if bal.reorder_level > 0 and bal.on_hand_qty <= bal.reorder_level:
                low_stock_count += 1

    metrics = {
        "leads_total": leads_qs.count(),
        "leads_qualified": leads_qs.filter(status__in=["qualified", "survey_scheduled", "survey_completed", "quoted"]).count(),
        "surveys_total": surveys_qs.count(),
        "calculations_total": SolarCalculation.objects.filter(company_id=ctx.company_id).count() if ctx.has("calculator:use") else 0,
        "products_total": CompanyProduct.objects.filter(company_id=ctx.company_id, is_active=True).count() if ctx.has("products:read") else 0,
        "quotations_total": quotes_qs.count(),
        "quotations_approved_sent": quotes_qs.filter(status__in=["approved", "sent", "accepted"]).count(),
        "projects_active": projects_qs.filter(status="active").count(),
        "warehouses_total": Warehouse.objects.filter(company_id=ctx.company_id, is_active=True).count() if ctx.has("inventory:read_balances") else 0,
        "low_stock_count": low_stock_count,
    }

    return render(
        request,
        "core/workspace.html",
        {
            "active_nav": "workspace",
            "page_title": "Dashboard",
            "company": company,
            "role_definition": ROLE_DEFINITIONS.get(ctx.role),
            "metrics": metrics,
            "recent_leads": leads_qs.order_by("-created_at")[:5],
            "recent_quotations": quotes_qs.order_by("-updated_at")[:5],
        },
    )


@workspace_permission_required("team:read")
def team_management_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    form = TeamMemberForm(request.POST or None)
    can_manage = ctx.has("team:manage_members")

    if request.method == "POST":
        if not can_manage:
            messages.error(request, "You do not have permission to manage team members.")
            return redirect("/workspace/team/")
        if form.is_valid():
            try:
                add_or_update_company_member(
                    ctx=ctx,
                    actor=request.user,
                    target_email=form.cleaned_data["email"],
                    target_role=form.cleaned_data["role"],
                    target_status=form.cleaned_data["status"],
                    full_name=form.cleaned_data.get("full_name", ""),
                )
                messages.success(request, "Team membership updated.")
                return redirect("/workspace/team/")
            except WorkspaceServiceError as exc:
                form.add_error(None, str(exc))

    memberships = (
        CompanyMembership.objects.select_related("user", "user__profile")
        .filter(company_id=ctx.company_id)
        .order_by("created_at")
    )
    assignable_roles = [
        (r, ROLE_DEFINITIONS[r].label)
        for r in ROLE_DEFINITIONS
        if can_manage_target_role(ctx.role, r)
    ]

    return render(
        request,
        "core/team.html",
        {
            "active_nav": "settings",
            "page_title": "Team & Roles",
            "memberships": memberships,
            "form": form,
            "can_manage": can_manage,
            "assignable_roles": assignable_roles,
        },
    )
