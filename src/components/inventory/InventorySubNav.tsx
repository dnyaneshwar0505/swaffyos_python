import Link from "next/link";
import { cn } from "@/lib/utils/cn";

export type InventorySubNavTab =
  | "overview"
  | "warehouses"
  | "movements"
  | "damage";

const TABS: ReadonlyArray<{
  key: InventorySubNavTab;
  label: string;
  href: string;
  requiresDamagePermission?: boolean;
}> = [
  { key: "overview", label: "Stock Overview", href: "/inventory" },
  { key: "warehouses", label: "Warehouses", href: "/inventory/warehouses" },
  { key: "movements", label: "Stock Movements", href: "/inventory/movements" },
  {
    key: "damage",
    label: "Damage & Recovery",
    href: "/inventory/damage",
    requiresDamagePermission: true,
  },
];

export interface InventorySubNavProps {
  activeTab: InventorySubNavTab;
  canManageDamage?: boolean;
}

export function InventorySubNav({
  activeTab,
  canManageDamage = true,
}: InventorySubNavProps) {
  const visibleTabs = TABS.filter(
    (tab) => !tab.requiresDamagePermission || canManageDamage
  );

  return (
    <nav
      aria-label="Inventory sections"
      className="flex flex-wrap items-center gap-1.5 border-b border-[#E4E0D6] pb-3"
    >
      {visibleTabs.map((tab) => {
        const isActive = tab.key === activeTab;
        return (
          <Link
            key={tab.key}
            href={tab.href}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "inline-flex items-center rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
              isActive
                ? "bg-[#164E33] text-white shadow-2xs"
                : "border border-[#E4E0D6] bg-white text-[#4F544F] hover:bg-[#F5F2EB] hover:text-[#1A1D1B]"
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
