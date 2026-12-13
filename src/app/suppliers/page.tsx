import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { SupplierDirectoryClient } from "@/components/suppliers/SupplierDirectoryClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { listCompanySuppliers } from "@/lib/products/queries";

export const metadata: Metadata = {
  title: "Suppliers | SWAFFY SOLAR OS",
  description: "Company-private solar supplier and distributor directory.",
};

interface SuppliersPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SuppliersPage({
  searchParams,
}: SuppliersPageProps) {
  const user = await requireAuthenticatedUser("/suppliers");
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
  const canReadSuppliers = hasPermission(authContext.role, "suppliers:read");

  if (!canReadSuppliers) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="suppliers">
        <div className="space-y-4">
          <Alert tone="info" title="Supplier directory restricted">
            Your role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">suppliers:read</code> permission.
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
  const rawStatus = typeof params.status === "string" ? params.status : "active";
  const status: "active" | "archived" | "all" =
    rawStatus === "archived" || rawStatus === "all" ? rawStatus : "active";

  const { suppliers, migrationPending, canManageSuppliers } =
    await listCompanySuppliers(authContext, { query, status });

  const hasFilters = Boolean(query || status !== "active");

  return (
    <WorkspaceShell workspace={workspace} activeNav="suppliers">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Vendor &amp; Procurement Foundation
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Supplier Directory
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Company-private suppliers linked to products in{" "}
            <span className="font-medium text-slate-900">
              {workspace.company.name}
            </span>
            .
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/products"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Products Catalogue
          </Link>
          {canManageSuppliers ? (
            <Link
              href="/suppliers/new"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Add Supplier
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
          to activate the supplier directory.
        </Alert>
      ) : null}

      <form
        method="GET"
        action="/suppliers"
        className="mt-6 flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4"
      >
        <input
          type="search"
          name="q"
          defaultValue={query}
          placeholder="Search supplier name, contact, phone, email, GSTIN..."
          className="h-10 min-w-[220px] flex-1 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
        />

        <select
          name="status"
          defaultValue={status}
          aria-label="Filter suppliers by status"
          className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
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
            href="/suppliers"
            className={buttonClasses({ variant: "ghost", size: "md" })}
          >
            Reset
          </Link>
        ) : null}
      </form>

      <div className="mt-6">
        <SupplierDirectoryClient
          suppliers={suppliers}
          canManageSuppliers={canManageSuppliers}
        />
      </div>
    </WorkspaceShell>
  );
}
