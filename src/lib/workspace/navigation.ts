import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import type { Permission } from "@/lib/permissions/permissions";
import type { CompanyRole } from "@/lib/permissions/roles";

export type WorkspaceNavKey =
  | "workspace"
  | "leads"
  | "surveys"
  | "calculator"
  | "quotations"
  | "products"
  | "suppliers"
  | "projects"
  | "inventory"
  | "settings";

export interface WorkspaceNavItem {
  id: string;
  key: WorkspaceNavKey;
  label: string;
  href: string;
  requiredAnyPermissions: readonly Permission[];
}

export interface WorkspaceNavGroup {
  id: "overview" | "business" | "sales" | "management" | "settings";
  label: string;
  items: WorkspaceNavItem[];
}

const RAW_NAV_GROUPS: ReadonlyArray<{
  id: WorkspaceNavGroup["id"];
  label: string;
  items: readonly WorkspaceNavItem[];
}> = [
  {
    id: "overview",
    label: "Overview",
    items: [
      {
        id: "dashboard",
        key: "workspace",
        label: "Dashboard",
        href: "/workspace",
        requiredAnyPermissions: ["company:read"],
      },
    ],
  },
  {
    id: "business",
    label: "Business",
    items: [
      {
        id: "leads",
        key: "leads",
        label: "Leads",
        href: "/leads",
        requiredAnyPermissions: ["leads:read_all", "leads:read_assigned"],
      },
      {
        id: "surveys",
        key: "surveys",
        label: "Site Surveys",
        href: "/surveys",
        requiredAnyPermissions: ["surveys:read_all", "surveys:read_assigned"],
      },
      {
        id: "calculator",
        key: "calculator",
        label: "Solar Calculator",
        href: "/calculator",
        requiredAnyPermissions: ["calculator:use"],
      },
    ],
  },
  {
    id: "sales",
    label: "Sales",
    items: [
      {
        id: "products",
        key: "products",
        label: "Products",
        href: "/products",
        requiredAnyPermissions: ["products:read"],
      },
      {
        id: "suppliers",
        key: "suppliers",
        label: "Suppliers",
        href: "/suppliers",
        requiredAnyPermissions: ["suppliers:read"],
      },
      {
        id: "quotations",
        key: "quotations",
        label: "Quotations",
        href: "/quotations",
        requiredAnyPermissions: [
          "quotations:read_all",
          "quotations:read_assigned",
        ],
      },
    ],
  },
  {
    id: "management",
    label: "Management",
    items: [
      {
        id: "projects",
        key: "projects",
        label: "Projects",
        href: "/projects",
        requiredAnyPermissions: ["projects:read_all", "projects:read_assigned"],
      },
      {
        id: "inventory",
        key: "inventory",
        label: "Inventory",
        href: "/inventory",
        requiredAnyPermissions: ["inventory:read_balances"],
      },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    items: [
      {
        id: "settings-calculator",
        key: "settings",
        label: "Calculator Settings",
        href: "/settings/calculator",
        requiredAnyPermissions: ["calculator:use", "calculator:configure"],
      },
      {
        id: "settings-quotations",
        key: "settings",
        label: "Quotation & Company",
        href: "/settings/quotations",
        requiredAnyPermissions: [
          "company:manage_settings",
          "finance:read",
          "quotations:read_all",
          "quotations:read_assigned",
        ],
      },
    ],
  },
];

/**
 * Resolves permission-gated navigation groups for the active workspace role.
 * Never exposes unimplemented routes or broad `all` bypasses.
 */
export function resolveWorkspaceNavGroups(
  role: CompanyRole
): WorkspaceNavGroup[] {
  const groups: WorkspaceNavGroup[] = [];

  for (const group of RAW_NAV_GROUPS) {
    const visibleItems = group.items.filter((item) =>
      item.requiredAnyPermissions.length === 1
        ? hasPermission(role, item.requiredAnyPermissions[0]!)
        : hasAnyPermission(role, item.requiredAnyPermissions)
    );

    if (visibleItems.length > 0) {
      groups.push({
        id: group.id,
        label: group.label,
        items: visibleItems,
      });
    }
  }

  return groups;
}

const SECTION_LABELS: Record<WorkspaceNavKey, string> = {
  workspace: "Dashboard",
  leads: "Leads",
  surveys: "Site Surveys",
  calculator: "Solar Calculator",
  products: "Products",
  suppliers: "Suppliers",
  quotations: "Quotations",
  projects: "Projects",
  inventory: "Inventory",
  settings: "Settings",
};

export function resolveActiveSectionTitle(
  activeNav: WorkspaceNavKey,
  pathname: string | null
): string {
  if (pathname?.startsWith("/inventory/warehouses")) {
    return "Warehouses";
  }
  if (pathname?.startsWith("/inventory/movements")) {
    return "Stock Movements";
  }
  if (pathname?.startsWith("/inventory/damage")) {
    return "Damage & Recovery";
  }
  if (pathname?.startsWith("/settings/calculator")) {
    return "Calculator Settings";
  }
  if (pathname?.startsWith("/settings/quotations")) {
    return "Quotation & Company Settings";
  }
  return SECTION_LABELS[activeNav];
}
