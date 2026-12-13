import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { ProductsCatalogueClient } from "@/components/products/ProductsCatalogueClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import {
  listCompanyProducts,
  listSharedCatalogueProducts,
} from "@/lib/products/queries";
import {
  PRODUCT_CATEGORIES,
  PRODUCT_CATEGORY_LABELS,
  PRODUCT_SEGMENTS,
  PRODUCT_SEGMENT_LABELS,
} from "@/schemas/products";
import type {
  ProductCategory,
  ProductSegmentCompatibility,
} from "@/types/database";

export const metadata: Metadata = {
  title: "Products | SWAFFY SOLAR OS",
  description:
    "Solar equipment catalogue, category specifications, and company pricing.",
};

interface ProductsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ProductsPage({ searchParams }: ProductsPageProps) {
  const user = await requireAuthenticatedUser("/products");
  const ctx = await getActiveModuleContext(user);

  if (ctx.status === "needs_onboarding") {
    redirect(ONBOARDING_PATH);
  }
  if (ctx.status === "error") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <Alert tone="error">{ctx.message}</Alert>
      </main>
    );
  }

  const { workspace, authContext } = ctx;
  const canReadProducts = hasPermission(authContext.role, "products:read");

  if (!canReadProducts) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="products">
        <div className="space-y-4">
          <Alert tone="info" title="Products catalogue access restricted">
            Your role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">products:read</code> permissions.
          </Alert>
          <Link
            href="/workspace"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to dashboard
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const params = await searchParams;
  const query = typeof params.q === "string" ? params.q : "";
  const rawCategory =
    typeof params.category === "string" ? params.category : "all";
  const category: ProductCategory | "all" = (
    PRODUCT_CATEGORIES as readonly string[]
  ).includes(rawCategory)
    ? (rawCategory as ProductCategory)
    : "all";

  const rawSegment =
    typeof params.segment === "string" ? params.segment : "all";
  const segment: ProductSegmentCompatibility | "all" = (
    PRODUCT_SEGMENTS as readonly string[]
  ).includes(rawSegment)
    ? (rawSegment as ProductSegmentCompatibility)
    : "all";

  const rawStatus = typeof params.status === "string" ? params.status : "active";
  const status: "active" | "archived" | "all" =
    rawStatus === "archived" || rawStatus === "all" ? rawStatus : "active";

  const initialTab = params.tab === "shared" ? "shared" : "company";

  const [companyRes, sharedRes] = await Promise.all([
    listCompanyProducts(authContext, { query, category, segment, status }),
    listSharedCatalogueProducts(authContext, { query, category, segment }),
  ]);

  const migrationPending =
    companyRes.migrationPending || sharedRes.migrationPending;
  const hasFilters = Boolean(
    query || category !== "all" || segment !== "all" || status !== "active"
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="products">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Catalogue &amp; Pricing Foundation
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Solar Products
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Manage company-specific SKUs, specifications, and customer pricing alongside read-only shared equipment.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {companyRes.canViewSuppliers ? (
            <Link
              href="/suppliers"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Supplier Directory
            </Link>
          ) : null}
          {companyRes.canManageProducts ? (
            <Link
              href="/products/new"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Add Company Product
            </Link>
          ) : null}
        </div>
      </div>

      {migrationPending ? (
        <Alert tone="warning" className="mt-6" title="Database migration pending">
          Apply migration{" "}
          <code className="font-mono text-xs">
            20261209000010_products_pricing_suppliers.sql
          </code>{" "}
          to activate product catalogue and supplier tables.
        </Alert>
      ) : null}

      <form
        method="GET"
        action="/products"
        className="mt-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-5"
      >
        <input
          type="search"
          name="q"
          defaultValue={query}
          placeholder="Search name, SKU, brand, model..."
          className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none lg:col-span-2"
        />

        <select
          name="category"
          defaultValue={category}
          aria-label="Filter by category"
          className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
        >
          <option value="all">All categories</option>
          {PRODUCT_CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              {PRODUCT_CATEGORY_LABELS[cat]}
            </option>
          ))}
        </select>

        <select
          name="segment"
          defaultValue={segment}
          aria-label="Filter by segment"
          className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
        >
          <option value="all">All segments</option>
          {PRODUCT_SEGMENTS.map((seg) => (
            <option key={seg} value={seg}>
              {PRODUCT_SEGMENT_LABELS[seg]}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-2">
          <select
            name="status"
            defaultValue={status}
            aria-label="Filter by archive status"
            className="h-10 flex-1 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
          >
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>

          <button
            type="submit"
            className={buttonClasses({ variant: "secondary", size: "md" })}
          >
            Filter
          </button>
          {hasFilters ? (
            <Link
              href="/products"
              className={buttonClasses({ variant: "ghost", size: "md" })}
            >
              Reset
            </Link>
          ) : null}
        </div>
      </form>

      <div className="mt-6">
        <ProductsCatalogueClient
          initialTab={initialTab}
          companyProducts={companyRes.products}
          sharedItems={sharedRes.items}
          canManageProducts={companyRes.canManageProducts}
          canViewCost={companyRes.canViewCost}
          canViewSuppliers={companyRes.canViewSuppliers}
        />
      </div>
    </WorkspaceShell>
  );
}
