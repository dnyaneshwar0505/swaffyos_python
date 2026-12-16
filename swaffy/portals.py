"""Canonical Portal Metadata, Page Registry, and Path-to-Portal Resolution."""
from __future__ import annotations

from typing import Any

TENANT_PORTAL_KEYS: tuple[str, ...] = (
    "admin",
    "crm",
    "operations",
    "inventory",
    "finance",
    "hr",
    "support",
)

ALL_PORTAL_KEYS: tuple[str, ...] = (*TENANT_PORTAL_KEYS, "platform")

PORTAL_METADATA: dict[str, dict[str, Any]] = {
    "admin": {
        "key": "admin",
        "label": "Company & Team",
        "subtitle": "RBAC & TENANT SETTINGS",
        "description": "User access matrix, custom roles, company branding, settings, and audit logs.",
        "icon": "bi-gear-fill",
        "color": "#0085fe",
        "default_href": "/admin",
        "super_admin_only": False,
    },
    "crm": {
        "key": "crm",
        "label": "Sales & CRM",
        "subtitle": "LEADS, QUOTES & ORDERS",
        "description": "Customer inquiries, sales leads pipeline, site surveys, solar sizing, and quotations.",
        "icon": "bi-bar-chart-fill",
        "color": "#3b82f6",
        "default_href": "/crm",
        "super_admin_only": False,
    },
    "operations": {
        "key": "operations",
        "label": "Projects & Installation",
        "subtitle": "PROJECTS, AI & REPORTS",
        "description": "Executive dashboard, solar installation projects, AI copilot, and analytics reports.",
        "icon": "bi-diagram-3-fill",
        "color": "#8b5cf6",
        "default_href": "/workspace",
        "super_admin_only": False,
    },
    "inventory": {
        "key": "inventory",
        "label": "Materials & Inventory",
        "subtitle": "WAREHOUSE, PO & CATALOG",
        "description": "Stock ledger, serial tracking, GRN inward, transfers, procurement, and product catalog.",
        "icon": "bi-box-seam-fill",
        "color": "#f59e0b",
        "default_href": "/inventory",
        "super_admin_only": False,
    },
    "finance": {
        "key": "finance",
        "label": "Billing & Payments",
        "subtitle": "COMMAND, BILLING & GL",
        "description": "Finance command, invoice studio, collections & aging, expenses, banking, statements, and GST compliance.",
        "icon": "bi-cash-stack",
        "color": "#0ea5e9",
        "default_href": "/finance/overview",
        "super_admin_only": False,
    },
    "hr": {
        "key": "hr",
        "label": "Team Management",
        "subtitle": "DASHBOARD, PEOPLE & PAYROLL",
        "description": "HR dashboard, employee directory, recruitment, daily attendance, leaves, holidays, payroll, and compliance reports.",
        "icon": "bi-people-fill",
        "color": "#10b981",
        "default_href": "/hr/overview",
        "super_admin_only": False,
    },
    "support": {
        "key": "support",
        "label": "Service & AMC",
        "subtitle": "WARRANTIES & TICKETS",
        "description": "Customer support tickets, warranty claims, replacement dispatches, and AMC schedules.",
        "icon": "bi-headset",
        "color": "#f97316",
        "default_href": "/service",
        "super_admin_only": False,
    },
    "platform": {
        "key": "platform",
        "label": "Platform HQ",
        "subtitle": "MULTI-TENANT CONTROL",
        "icon": "bi-shield-lock-fill",
        "color": "#ec4899",
        "default_href": "/platform/tenants",
        "super_admin_only": True,
    },
}

# Canonical Portal -> Groups -> Pages Registry
# Each page entry defines:
#   key, label, href, icon, read_key, write_key, legacy_read (tuple), legacy_write (tuple)
SYSTEM_PORTAL_PAGES: dict[str, dict[str, Any]] = {
    "admin": {
        "groups": [
            {
                "key": "admin_gov",
                "label": "Governance & Access",
                "icon": "bi-shield-check",
                "pages": [
                    {
                        "key": "admin_dashboard",
                        "label": "Admin Overview",
                        "href": "/admin",
                        "icon": "bi-speedometer2",
                        "read_key": "admin:dashboard:read",
                        "write_key": "admin:dashboard:write",
                        "legacy_read": ("company:read", "team:read", "company:manage_settings"),
                        "legacy_write": ("company:manage_settings",),
                    },
                    {
                        "key": "team",
                        "label": "Users & Matrix",
                        "href": "/workspace/team",
                        "icon": "bi-person-badge",
                        "read_key": "admin:users:read",
                        "write_key": "admin:users:write",
                        "legacy_read": ("team:read",),
                        "legacy_write": ("team:manage_members",),
                    },
                    {
                        "key": "admin_roles",
                        "label": "Roles Manager",
                        "href": "/admin/roles",
                        "icon": "bi-key",
                        "read_key": "admin:roles:read",
                        "write_key": "admin:roles:write",
                        "legacy_read": ("team:read", "company:manage_settings"),
                        "legacy_write": ("team:manage_members", "team:manage_admins"),
                    },
                    {
                        "key": "admin_audit",
                        "label": "Audit Logs",
                        "href": "/admin/audit-logs",
                        "icon": "bi-journal-text",
                        "read_key": "admin:audit:read",
                        "write_key": "admin:audit:write",
                        "legacy_read": ("company:manage_settings", "team:read"),
                        "legacy_write": ("company:manage_settings",),
                    },
                ],
            },
            {
                "key": "admin_cfg",
                "label": "Tenant Configuration",
                "icon": "bi-sliders2",
                "pages": [
                    {
                        "key": "settings_workspace",
                        "label": "Branding & Settings",
                        "href": "/workspace/settings",
                        "icon": "bi-building-gear",
                        "read_key": "admin:branding:read",
                        "write_key": "admin:branding:write",
                        "legacy_read": ("company:manage_settings",),
                        "legacy_write": ("company:manage_settings",),
                    },
                    {
                        "key": "settings_hub",
                        "label": "Settings Hub",
                        "href": "/settings",
                        "icon": "bi-grid",
                        "read_key": "admin:settings:read",
                        "write_key": "admin:settings:write",
                        "legacy_read": ("company:read",),
                        "legacy_write": ("company:manage_settings",),
                    },
                    {
                        "key": "settings_quote",
                        "label": "Quotation Config",
                        "href": "/settings/quotations",
                        "icon": "bi-file-earmark-check",
                        "read_key": "admin:quotations_cfg:read",
                        "write_key": "admin:quotations_cfg:write",
                        "legacy_read": ("company:manage_settings", "finance:read", "quotations:read_all", "quotations:read_assigned"),
                        "legacy_write": ("company:manage_settings",),
                    },
                    {
                        "key": "settings_letterhead",
                        "label": "Letterhead Studio",
                        "href": "/settings/letterhead",
                        "icon": "bi-file-earmark-richtext",
                        "read_key": "admin:letterhead:read",
                        "write_key": "admin:letterhead:write",
                        "legacy_read": ("company:manage_settings", "finance:read"),
                        "legacy_write": ("company:manage_settings", "finance:manage_invoices"),
                    },
                    {
                        "key": "settings_projects",
                        "label": "Project Milestones",
                        "href": "/settings/projects",
                        "icon": "bi-list-check",
                        "read_key": "admin:milestones:read",
                        "write_key": "admin:milestones:write",
                        "legacy_read": ("company:manage_settings", "projects:read_all"),
                        "legacy_write": ("company:manage_settings",),
                    },
                    {
                        "key": "settings_calc",
                        "label": "Calculator Defaults",
                        "href": "/settings/calculator",
                        "icon": "bi-sliders",
                        "read_key": "admin:calculator_cfg:read",
                        "write_key": "admin:calculator_cfg:write",
                        "legacy_read": ("calculator:use", "calculator:configure"),
                        "legacy_write": ("calculator:configure", "calculator:use"),
                    },
                    {
                        "key": "profile",
                        "label": "My Account & 2FA",
                        "href": "/profile",
                        "icon": "bi-person-circle",
                        "read_key": "admin:profile:read",
                        "write_key": "admin:profile:write",
                        "legacy_read": ("company:read",),
                        "legacy_write": ("company:read",),
                    },
                ],
            },
        ],
    },
    "crm": {
        "groups": [
            {
                "key": "crm_overview",
                "label": "Command Center",
                "icon": "bi-grid-1x2",
                "pages": [
                    {
                        "key": "crm_dashboard",
                        "label": "CRM Overview",
                        "href": "/crm",
                        "icon": "bi-speedometer2",
                        "read_key": "crm:dashboard:read",
                        "write_key": "crm:dashboard:write",
                        "legacy_read": (
                            "leads:read_all",
                            "leads:read_assigned",
                            "quotations:read_all",
                            "quotations:read_assigned",
                            "customers:read_all",
                            "customers:read_assigned",
                        ),
                        "legacy_write": ("leads:create", "quotations:draft", "customers:manage"),
                    },
                ],
            },
            {
                "key": "crm_pipeline",
                "label": "Leads & Sizing",
                "icon": "bi-sun",
                "pages": [
                    {
                        "key": "leads",
                        "label": "Leads Pipeline",
                        "href": "/leads",
                        "icon": "bi-people",
                        "read_key": "crm:leads:read",
                        "write_key": "crm:leads:write",
                        "legacy_read": ("leads:read_all", "leads:read_assigned"),
                        "legacy_write": ("leads:create", "leads:update_all", "leads:update_assigned"),
                    },
                    {
                        "key": "followups",
                        "label": "Follow-Up Queue",
                        "href": "/leads/follow-ups",
                        "icon": "bi-telephone-outbound",
                        "read_key": "crm:followups:read",
                        "write_key": "crm:followups:write",
                        "legacy_read": ("leads:read_all", "leads:read_assigned"),
                        "legacy_write": ("leads:update_all", "leads:update_assigned"),
                    },
                    {
                        "key": "surveys",
                        "label": "Site Surveys",
                        "href": "/surveys",
                        "icon": "bi-geo-alt",
                        "read_key": "crm:surveys:read",
                        "write_key": "crm:surveys:write",
                        "legacy_read": ("surveys:read_all", "surveys:read_assigned"),
                        "legacy_write": ("surveys:submit", "surveys:approve"),
                    },
                    {
                        "key": "calculator",
                        "label": "Solar Calculator",
                        "href": "/calculator",
                        "icon": "bi-calculator",
                        "read_key": "crm:calculator:read",
                        "write_key": "crm:calculator:write",
                        "legacy_read": ("calculator:use",),
                        "legacy_write": ("calculator:use",),
                    },
                ],
            },
            {
                "key": "crm_sales",
                "label": "Proposals & Orders",
                "icon": "bi-bag-check",
                "pages": [
                    {
                        "key": "quotations",
                        "label": "Quotations",
                        "href": "/quotations",
                        "icon": "bi-file-earmark-text",
                        "read_key": "crm:quotations:read",
                        "write_key": "crm:quotations:write",
                        "legacy_read": ("quotations:read_all", "quotations:read_assigned"),
                        "legacy_write": ("quotations:draft", "quotations:approve", "quotations:send"),
                    },
                    {
                        "key": "sales_orders",
                        "label": "Sales Orders & Returns",
                        "href": "/sales/orders",
                        "icon": "bi-bag-plus",
                        "read_key": "crm:sales_orders:read",
                        "write_key": "crm:sales_orders:write",
                        "legacy_read": ("quotations:read_all", "quotations:read_assigned", "finance:read"),
                        "legacy_write": ("quotations:draft", "quotations:approve"),
                    },
                    {
                        "key": "customers",
                        "label": "Customers",
                        "href": "/customers",
                        "icon": "bi-person-check",
                        "read_key": "crm:customers:read",
                        "write_key": "crm:customers:write",
                        "legacy_read": ("customers:read_all", "customers:read_assigned"),
                        "legacy_write": ("customers:manage",),
                    },
                ],
            },
            {
                "key": "crm_growth",
                "label": "Marketing & Webhooks",
                "icon": "bi-megaphone",
                "pages": [
                    {
                        "key": "marketing",
                        "label": "Marketing & ROI",
                        "href": "/marketing",
                        "icon": "bi-megaphone",
                        "read_key": "crm:marketing:read",
                        "write_key": "crm:marketing:write",
                        "legacy_read": ("marketing:read",),
                        "legacy_write": ("marketing:manage",),
                    },
                    {
                        "key": "integrations",
                        "label": "Lead Webhooks",
                        "href": "/leads/integrations",
                        "icon": "bi-plug",
                        "read_key": "crm:integrations:read",
                        "write_key": "crm:integrations:write",
                        "legacy_read": ("company:manage_settings", "leads:assign", "marketing:read"),
                        "legacy_write": ("company:manage_settings", "leads:assign"),
                    },
                ],
            },
        ],
    },
    "operations": {
        "groups": [
            {
                "key": "ops_command",
                "label": "Command Center",
                "icon": "bi-grid-1x2",
                "pages": [
                    {
                        "key": "workspace",
                        "label": "Operations Dashboard",
                        "href": "/workspace",
                        "icon": "bi-speedometer2",
                        "read_key": "operations:dashboard:read",
                        "write_key": "operations:dashboard:write",
                        "legacy_read": ("company:read",),
                        "legacy_write": ("company:read",),
                    },
                    {
                        "key": "projects",
                        "label": "Solar Projects",
                        "href": "/projects",
                        "icon": "bi-kanban",
                        "read_key": "operations:projects:read",
                        "write_key": "operations:projects:write",
                        "legacy_read": ("projects:read_all", "projects:read_assigned"),
                        "legacy_write": ("projects:manage",),
                    },
                    {
                        "key": "copilot",
                        "label": "AI Business Copilot",
                        "href": "/copilot",
                        "icon": "bi-stars",
                        "read_key": "operations:copilot:read",
                        "write_key": "operations:copilot:write",
                        "legacy_read": ("ai:use",),
                        "legacy_write": ("ai:use",),
                    },
                    {
                        "key": "reports",
                        "label": "Executive Reports",
                        "href": "/reports",
                        "icon": "bi-bar-chart-line",
                        "read_key": "operations:reports:read",
                        "write_key": "operations:reports:write",
                        "legacy_read": ("reports:read",),
                        "legacy_write": ("reports:read",),
                    },
                ],
            },
        ],
    },
    "inventory": {
        "groups": [
            {
                "key": "inv_overview",
                "label": "Overview & Catalog",
                "icon": "bi-boxes",
                "pages": [
                    {
                        "key": "inventory",
                        "label": "Inventory Overview",
                        "href": "/inventory",
                        "icon": "bi-boxes",
                        "read_key": "inventory:stock:read",
                        "write_key": "inventory:stock:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_warehouses", "inventory:reserve"),
                    },
                    {
                        "key": "products",
                        "label": "Product Catalogue",
                        "href": "/products",
                        "icon": "bi-box-seam",
                        "read_key": "inventory:products:read",
                        "write_key": "inventory:products:write",
                        "legacy_read": ("products:read",),
                        "legacy_write": ("products:manage",),
                    },
                    {
                        "key": "suppliers",
                        "label": "Suppliers & Vendors",
                        "href": "/suppliers",
                        "icon": "bi-shop",
                        "read_key": "inventory:suppliers:read",
                        "write_key": "inventory:suppliers:write",
                        "legacy_read": ("suppliers:read",),
                        "legacy_write": ("suppliers:manage",),
                    },
                ],
            },
            {
                "key": "inv_supply",
                "label": "Purchase Management",
                "icon": "bi-cart-check",
                "pages": [
                    {
                        "key": "proc_requisitions",
                        "label": "Purchase Requests",
                        "href": "/procurement/requisitions",
                        "icon": "bi-clipboard-plus",
                        "read_key": "inventory:requisitions:read",
                        "write_key": "inventory:requisitions:write",
                        "legacy_read": ("procurement:read", "operations:manage_procurement"),
                        "legacy_write": ("procurement:manage", "procurement:approve"),
                    },
                    {
                        "key": "procurement",
                        "label": "Purchase Orders",
                        "href": "/procurement",
                        "icon": "bi-cart-check",
                        "read_key": "inventory:procurement:read",
                        "write_key": "inventory:procurement:write",
                        "legacy_read": ("procurement:read", "operations:manage_procurement"),
                        "legacy_write": ("procurement:manage", "procurement:approve"),
                    },
                    {
                        "key": "proc_grns",
                        "label": "Goods Receipts (GRN)",
                        "href": "/procurement/grns",
                        "icon": "bi-box-arrow-in-down",
                        "read_key": "inventory:grns:read",
                        "write_key": "inventory:grns:write",
                        "legacy_read": ("procurement:read", "operations:manage_procurement"),
                        "legacy_write": ("procurement:manage",),
                    },
                    {
                        "key": "proc_bills",
                        "label": "Bills & Payables",
                        "href": "/procurement/bills",
                        "icon": "bi-receipt-cutoff",
                        "read_key": "inventory:bills:read",
                        "write_key": "inventory:bills:write",
                        "legacy_read": ("procurement:read", "operations:manage_procurement", "finance:read"),
                        "legacy_write": ("procurement:manage", "procurement:approve", "finance:manage_accounting"),
                    },
                    {
                        "key": "proc_returns",
                        "label": "Returns & Price History",
                        "href": "/procurement/returns",
                        "icon": "bi-arrow-return-left",
                        "read_key": "inventory:returns:read",
                        "write_key": "inventory:returns:write",
                        "legacy_read": ("procurement:read", "operations:manage_procurement"),
                        "legacy_write": ("procurement:manage",),
                    },
                ],
            },
            {
                "key": "inv_stock",
                "label": "Warehouse & Stock",
                "icon": "bi-building",
                "pages": [
                    {
                        "key": "inv_warehouses",
                        "label": "Warehouse Management",
                        "href": "/inventory/warehouses",
                        "icon": "bi-building",
                        "read_key": "inventory:warehouses:read",
                        "write_key": "inventory:warehouses:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_warehouses",),
                    },
                    {
                        "key": "inv_transfers",
                        "label": "Warehouse Transfers",
                        "href": "/inventory/transfers",
                        "icon": "bi-arrow-left-right",
                        "read_key": "inventory:transfers:read",
                        "write_key": "inventory:transfers:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_transfers",),
                    },
                    {
                        "key": "inv_movements",
                        "label": "Stock Movements",
                        "href": "/inventory/movements",
                        "icon": "bi-clock-history",
                        "read_key": "inventory:movements:read",
                        "write_key": "inventory:movements:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_warehouses",),
                    },
                    {
                        "key": "inv_operations",
                        "label": "Stock Operations",
                        "href": "/inventory/operations",
                        "icon": "bi-sliders2-vertical",
                        "read_key": "inventory:operations:read",
                        "write_key": "inventory:operations:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_financial_stock", "inventory:manage_transfers", "inventory:manage_damage", "inventory:manage_reorder_levels"),
                    },
                    {
                        "key": "inv_damage",
                        "label": "Damage Queue",
                        "href": "/inventory/damage",
                        "icon": "bi-exclamation-triangle",
                        "read_key": "inventory:damage:read",
                        "write_key": "inventory:damage:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:manage_damage",),
                    },
                    {
                        "key": "inv_audits",
                        "label": "Stock Audits",
                        "href": "/inventory/audits",
                        "icon": "bi-clipboard-check",
                        "read_key": "inventory:audits:read",
                        "write_key": "inventory:audits:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:audit",),
                    },
                    {
                        "key": "inv_challans",
                        "label": "Delivery Challans",
                        "href": "/inventory/challans",
                        "icon": "bi-truck",
                        "read_key": "inventory:challans:read",
                        "write_key": "inventory:challans:write",
                        "legacy_read": ("inventory:read_balances",),
                        "legacy_write": ("inventory:reserve", "inventory:manage_transfers"),
                    },
                ],
            },
            {
                "key": "inv_exec",
                "label": "Projects, Serials & Reports",
                "icon": "bi-kanban",
                "pages": [
                    {
                        "key": "inv_allocations",
                        "label": "Project Material Allocation",
                        "href": "/inventory/allocations",
                        "icon": "bi-diagram-3",
                        "read_key": "inventory:allocations:read",
                        "write_key": "inventory:allocations:write",
                        "legacy_read": ("inventory:read_balances", "inventory:read_availability", "projects:read_all", "projects:read_assigned"),
                        "legacy_write": ("inventory:reserve", "projects:manage", "inventory:manage_transfers"),
                    },
                    {
                        "key": "inv_serials",
                        "label": "Serial Numbers & Warranty",
                        "href": "/inventory/serials",
                        "icon": "bi-upc-scan",
                        "read_key": "inventory:serials:read",
                        "write_key": "inventory:serials:write",
                        "legacy_read": ("inventory:read_balances", "service:read"),
                        "legacy_write": ("inventory:manage_warehouses", "inventory:manage_financial_stock"),
                    },
                    {
                        "key": "inv_reports",
                        "label": "Inventory Reports",
                        "href": "/inventory/reports",
                        "icon": "bi-file-earmark-bar-graph",
                        "read_key": "inventory:reports:read",
                        "write_key": "inventory:reports:write",
                        "legacy_read": ("inventory:read_balances", "reports:read"),
                        "legacy_write": ("inventory:read_balances", "reports:read"),
                    },
                ],
            },
        ],
    },
    "finance": {
        "groups": [
            {
                "key": "fin_command",
                "label": "Finance Command",
                "icon": "bi-graph-up-arrow",
                "pages": [
                    {
                        "key": "finance_overview",
                        "label": "Finance Overview",
                        "href": "/finance/overview",
                        "icon": "bi-speedometer2",
                        "read_key": "finance:overview:read",
                        "write_key": "finance:overview:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_invoices", "finance:manage_accounting"),
                    },
                ],
            },
            {
                "key": "fin_ar",
                "label": "Billing & Receivables",
                "icon": "bi-receipt-cutoff",
                "pages": [
                    {
                        "key": "finance",
                        "label": "Invoice Studio",
                        "href": "/finance/invoices",
                        "icon": "bi-receipt",
                        "read_key": "finance:invoices:read",
                        "write_key": "finance:invoices:write",
                        "legacy_read": ("finance:read",),
                        "legacy_write": ("finance:manage_invoices", "finance:record_payments"),
                    },
                    {
                        "key": "finance_collections",
                        "label": "Collections & AR Aging",
                        "href": "/finance/collections",
                        "icon": "bi-wallet2",
                        "read_key": "finance:collections:read",
                        "write_key": "finance:collections:write",
                        "legacy_read": ("finance:read",),
                        "legacy_write": ("finance:record_payments", "finance:manage_invoices"),
                    },
                ],
            },
            {
                "key": "fin_ap",
                "label": "Expenses & Banking",
                "icon": "bi-cash-coin",
                "pages": [
                    {
                        "key": "finance_expenses",
                        "label": "Expenses & Payouts",
                        "href": "/finance/expenses",
                        "icon": "bi-credit-card-2-back",
                        "read_key": "finance:expenses:read",
                        "write_key": "finance:expenses:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_accounting",),
                    },
                    {
                        "key": "finance_banking",
                        "label": "Bank & Reconciliation",
                        "href": "/finance/banking",
                        "icon": "bi-bank",
                        "read_key": "finance:banking:read",
                        "write_key": "finance:banking:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_accounting",),
                    },
                ],
            },
            {
                "key": "fin_gl",
                "label": "Accounting & Tax",
                "icon": "bi-journal-bookmark-fill",
                "pages": [
                    {
                        "key": "accounting",
                        "label": "Journals & CoA",
                        "href": "/finance/accounting",
                        "icon": "bi-journal-check",
                        "read_key": "finance:accounting:read",
                        "write_key": "finance:accounting:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_accounting",),
                    },
                    {
                        "key": "finance_statements",
                        "label": "Financial Statements",
                        "href": "/finance/statements",
                        "icon": "bi-file-earmark-bar-graph",
                        "read_key": "finance:statements:read",
                        "write_key": "finance:statements:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_accounting",),
                    },
                    {
                        "key": "finance_tax",
                        "label": "GST, TDS & Tally",
                        "href": "/finance/tax",
                        "icon": "bi-file-earmark-spreadsheet",
                        "read_key": "finance:tax:read",
                        "write_key": "finance:tax:write",
                        "legacy_read": ("finance:read", "finance:manage_accounting"),
                        "legacy_write": ("finance:manage_accounting",),
                    },
                ],
            },
        ],
    },
    "hr": {
        "groups": [
            {
                "key": "hr_people",
                "label": "People & Recruitment",
                "icon": "bi-people",
                "pages": [
                    {
                        "key": "hr_overview",
                        "label": "HR Dashboard",
                        "href": "/hr/overview",
                        "icon": "bi-speedometer2",
                        "read_key": "hr:overview:read",
                        "write_key": "hr:overview:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                    {
                        "key": "hr",
                        "label": "Employees & Onboarding",
                        "href": "/hr",
                        "icon": "bi-person-badge",
                        "read_key": "hr:employees:read",
                        "write_key": "hr:employees:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                    {
                        "key": "hr_recruitment",
                        "label": "Recruitment & ATS",
                        "href": "/hr/recruitment",
                        "icon": "bi-briefcase",
                        "read_key": "hr:recruitment:read",
                        "write_key": "hr:recruitment:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                ],
            },
            {
                "key": "hr_time",
                "label": "Time, Leave & Holidays",
                "icon": "bi-calendar2-check",
                "pages": [
                    {
                        "key": "hr_attendance",
                        "label": "Daily Attendance",
                        "href": "/hr/attendance",
                        "icon": "bi-clock-history",
                        "read_key": "hr:attendance:read",
                        "write_key": "hr:attendance:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage", "projects:manage"),
                    },
                    {
                        "key": "hr_leaves",
                        "label": "Leave & Approvals",
                        "href": "/hr/leaves",
                        "icon": "bi-calendar-x",
                        "read_key": "hr:leaves:read",
                        "write_key": "hr:leaves:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                    {
                        "key": "hr_holidays",
                        "label": "Holiday Calendar",
                        "href": "/hr/holidays",
                        "icon": "bi-calendar-event",
                        "read_key": "hr:holidays:read",
                        "write_key": "hr:holidays:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                ],
            },
            {
                "key": "hr_comp",
                "label": "Payroll, Org & Reports",
                "icon": "bi-cash-coin",
                "pages": [
                    {
                        "key": "hr_payroll",
                        "label": "Payroll & Payslips",
                        "href": "/hr/payroll",
                        "icon": "bi-wallet2",
                        "read_key": "hr:payroll:read",
                        "write_key": "hr:payroll:write",
                        "legacy_read": ("hr:read", "hr:payroll"),
                        "legacy_write": ("hr:payroll",),
                    },
                    {
                        "key": "hr_organization",
                        "label": "Depts & Productivity",
                        "href": "/hr/organization",
                        "icon": "bi-diagram-3",
                        "read_key": "hr:organization:read",
                        "write_key": "hr:organization:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                    {
                        "key": "hr_documents",
                        "label": "KYC & Documents",
                        "href": "/hr/documents",
                        "icon": "bi-folder2-open",
                        "read_key": "hr:documents:read",
                        "write_key": "hr:documents:write",
                        "legacy_read": ("hr:read", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                    {
                        "key": "hr_reports",
                        "label": "HR & Statutory Reports",
                        "href": "/hr/reports",
                        "icon": "bi-file-earmark-bar-graph",
                        "read_key": "hr:reports:read",
                        "write_key": "hr:reports:write",
                        "legacy_read": ("hr:read", "hr:payroll", "hr:manage"),
                        "legacy_write": ("hr:manage",),
                    },
                ],
            },
        ],
    },
    "support": {
        "groups": [
            {
                "key": "sup_tickets",
                "label": "Support & SLA Desk",
                "icon": "bi-headset",
                "pages": [
                    {
                        "key": "service",
                        "label": "Tickets & SLA Desk",
                        "href": "/service",
                        "icon": "bi-ticket-detailed",
                        "read_key": "support:tickets:read",
                        "write_key": "support:tickets:write",
                        "legacy_read": ("service:read",),
                        "legacy_write": ("service:manage_tickets",),
                    },
                ],
            },
            {
                "key": "sup_warranty",
                "label": "Warranties & Claims",
                "icon": "bi-shield-check",
                "pages": [
                    {
                        "key": "support_warranties",
                        "label": "Equipment Warranties",
                        "href": "/service/warranties",
                        "icon": "bi-patch-check",
                        "read_key": "support:warranties:read",
                        "write_key": "support:warranties:write",
                        "legacy_read": ("service:read",),
                        "legacy_write": ("service:manage_tickets",),
                    },
                    {
                        "key": "support_claims",
                        "label": "Warranty Claims & RMA",
                        "href": "/service/claims",
                        "icon": "bi-arrow-repeat",
                        "read_key": "support:claims:read",
                        "write_key": "support:claims:write",
                        "legacy_read": ("service:read",),
                        "legacy_write": ("service:manage_tickets",),
                    },
                ],
            },
            {
                "key": "sup_field",
                "label": "AMC & Field Visits",
                "icon": "bi-tools",
                "pages": [
                    {
                        "key": "support_amc",
                        "label": "AMC Schedules",
                        "href": "/service/amc",
                        "icon": "bi-calendar2-check",
                        "read_key": "support:amc:read",
                        "write_key": "support:amc:write",
                        "legacy_read": ("service:read",),
                        "legacy_write": ("service:manage_tickets",),
                    },
                    {
                        "key": "support_visits",
                        "label": "Visit Reports",
                        "href": "/service/visits",
                        "icon": "bi-clipboard2-check",
                        "read_key": "support:visits:read",
                        "write_key": "support:visits:write",
                        "legacy_read": ("service:read",),
                        "legacy_write": ("service:manage_tickets",),
                    },
                ],
            },
        ],
    },
    "platform": {
        "groups": [
            {
                "key": "plat_saas",
                "label": "Multi-Tenant SaaS",
                "icon": "bi-shield-lock-fill",
                "pages": [
                    {
                        "key": "platform_tenants",
                        "label": "Tenants & Provisioning",
                        "href": "/platform/tenants",
                        "icon": "bi-buildings",
                        "read_key": "platform:tenants:read",
                        "write_key": "platform:tenants:write",
                        "legacy_read": (),
                        "legacy_write": (),
                    },
                ],
            },
        ],
    },
}


# Map active_nav keys and URL prefixes to (portal_key, page_key)
NAV_TO_PORTAL: dict[str, str] = {}
PAGE_REGISTRY: dict[tuple[str, str], dict[str, Any]] = {}
for _pkey, _pdata in SYSTEM_PORTAL_PAGES.items():
    for _grp in _pdata["groups"]:
        for _pg in _grp["pages"]:
            NAV_TO_PORTAL[_pg["key"]] = _pkey
            PAGE_REGISTRY[(_pkey, _pg["key"])] = _pg


def infer_portal_from_request(path: str, active_nav: str = "") -> str:
    """Resolve which portal owns the current page from active_nav or URL path."""
    if active_nav and active_nav in NAV_TO_PORTAL:
        return NAV_TO_PORTAL[active_nav]
    p = (path or "").lower()
    if p.startswith("/platform"):
        return "platform"
    if p.startswith("/admin") or p.startswith("/workspace/team") or p.startswith("/workspace/settings") or p.startswith("/settings") or p.startswith("/profile"):
        return "admin"
    if p.startswith("/crm") or p.startswith("/leads") or p.startswith("/surveys") or p.startswith("/calculator") or p.startswith("/quotations") or p.startswith("/sales") or p.startswith("/customers") or p.startswith("/marketing"):
        return "crm"
    if p.startswith("/inventory") or p.startswith("/procurement") or p.startswith("/products") or p.startswith("/suppliers"):
        return "inventory"
    if p.startswith("/finance") or p.startswith("/invoices"):
        return "finance"
    if p.startswith("/hr"):
        return "hr"
    if p.startswith("/service"):
        return "support"
    if p.startswith("/workspace") or p.startswith("/projects") or p.startswith("/copilot") or p.startswith("/reports"):
        return "operations"
    return "operations"


def infer_page_from_request(path: str, active_nav: str = "") -> str:
    """Resolve canonical page key inside a portal."""
    if active_nav:
        if active_nav in ("transfers", "damage", "audits", "challans", "movements", "warehouses", "allocations", "serials", "reports"):
            return f"inv_{active_nav}"
        if active_nav in NAV_TO_PORTAL:
            return active_nav
    p = (path or "").lower()
    if p.startswith("/platform"):
        return "platform_tenants"
    if p.startswith("/admin/roles"):
        return "admin_roles"
    if p.startswith("/admin/audit"):
        return "admin_audit"
    if p.startswith("/admin/users") or p.startswith("/workspace/team"):
        return "team"
    if p.startswith("/admin/branding") or p.startswith("/workspace/settings"):
        return "settings_workspace"
    if p.startswith("/admin"):
        return "admin_dashboard"
    if p.startswith("/settings/quotations"):
        return "settings_quote"
    if p.startswith("/settings/letterhead"):
        return "settings_letterhead"
    if p.startswith("/settings/projects"):
        return "settings_projects"
    if p.startswith("/settings/calculator"):
        return "settings_calc"
    if p.startswith("/settings"):
        return "settings_hub"
    if p.startswith("/profile"):
        return "profile"
    if p.startswith("/crm"):
        return "crm_dashboard"
    if p.startswith("/leads/follow-ups"):
        return "followups"
    if p.startswith("/leads/integrations"):
        return "integrations"
    if p.startswith("/leads"):
        return "leads"
    if p.startswith("/surveys"):
        return "surveys"
    if p.startswith("/calculator"):
        return "calculator"
    if p.startswith("/quotations"):
        return "quotations"
    if p.startswith("/sales"):
        return "sales_orders"
    if p.startswith("/customers"):
        return "customers"
    if p.startswith("/marketing"):
        return "marketing"
    if p.startswith("/projects"):
        return "projects"
    if p.startswith("/copilot"):
        return "copilot"
    if p.startswith("/reports"):
        return "reports"
    if p.startswith("/inventory/operations"):
        return "inv_operations"
    if p.startswith("/inventory/transfers"):
        return "inv_transfers"
    if p.startswith("/inventory/damage"):
        return "inv_damage"
    if p.startswith("/inventory/audits"):
        return "inv_audits"
    if p.startswith("/inventory/challans"):
        return "inv_challans"
    if p.startswith("/inventory/movements"):
        return "inv_movements"
    if p.startswith("/inventory/warehouses"):
        return "inv_warehouses"
    if p.startswith("/inventory/allocations"):
        return "inv_allocations"
    if p.startswith("/inventory/serials"):
        return "inv_serials"
    if p.startswith("/inventory/reports"):
        return "inv_reports"
    if p.startswith("/inventory"):
        return "inventory"
    if p.startswith("/procurement/grns"):
        return "proc_grns"
    if p.startswith("/procurement/bills"):
        return "proc_bills"
    if p.startswith("/procurement/requisitions"):
        return "proc_requisitions"
    if p.startswith("/procurement/returns"):
        return "proc_returns"
    if p.startswith("/procurement"):
        return "procurement"
    if p.startswith("/products"):
        return "products"
    if p.startswith("/suppliers"):
        return "suppliers"
    if p.startswith("/finance/overview"):
        return "finance_overview"
    if p.startswith("/finance/collections"):
        return "finance_collections"
    if p.startswith("/finance/expenses"):
        return "finance_expenses"
    if p.startswith("/finance/banking"):
        return "finance_banking"
    if p.startswith("/finance/statements"):
        return "finance_statements"
    if p.startswith("/finance/tax"):
        return "finance_tax"
    if p.startswith("/finance/accounting"):
        return "accounting"
    if p.startswith("/finance") or p.startswith("/invoices"):
        return "finance"
    if p.startswith("/hr/overview"):
        return "hr_overview"
    if p.startswith("/hr/recruitment"):
        return "hr_recruitment"
    if p.startswith("/hr/holidays"):
        return "hr_holidays"
    if p.startswith("/hr/reports"):
        return "hr_reports"
    if p.startswith("/hr/attendance"):
        return "hr_attendance"
    if p.startswith("/hr/leaves"):
        return "hr_leaves"
    if p.startswith("/hr/payroll"):
        return "hr_payroll"
    if p.startswith("/hr/organization"):
        return "hr_organization"
    if p.startswith("/hr/documents"):
        return "hr_documents"
    if p.startswith("/hr"):
        return "hr"
    if p.startswith("/service/warranties"):
        return "support_warranties"
    if p.startswith("/service/claims"):
        return "support_claims"
    if p.startswith("/service/amc"):
        return "support_amc"
    if p.startswith("/service/visits"):
        return "support_visits"
    if p.startswith("/service"):
        return "service"
    return "workspace"
