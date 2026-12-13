import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { CompanyProductForm } from "@/components/products/CompanyProductForm";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { listCompanySuppliers } from "@/lib/products/queries";

export const metadata: Metadata = {
  title: "Add Product | SWAFFY SOLAR OS",
  description: "Add a solar product to your company catalogue.",
};

export default async function NewProductPage() {
  const user = await requireAuthenticatedUser("/products/new");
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
  const canManageProducts = hasPermission(authContext.role, "products:manage");

  if (!canManageProducts) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="products">
        <div className="space-y-4">
          <Alert tone="info" title="Permission required to add products">
            Your role ({workspace.membership.role}) cannot create or edit
            company catalogue products.
          </Alert>
          <Link
            href="/products"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to products
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const canViewCost = hasPermission(authContext.role, "products:view_cost");
  const canViewSuppliers = hasPermission(authContext.role, "suppliers:read");
  const suppliersRes = canViewSuppliers
    ? await listCompanySuppliers(authContext, { status: "active" })
    : { suppliers: [] };

  return (
    <WorkspaceShell workspace={workspace} activeNav="products">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <Link
            href="/products"
            className="text-xs font-medium text-slate-500 hover:text-slate-900"
          >
            ← Back to products
          </Link>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
            Add Company Product
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Category-specific specifications and company pricing isolated to{" "}
            <span className="font-medium text-slate-900">
              {workspace.company.name}
            </span>
            .
          </p>
        </div>
      </div>

      <div className="mt-6">
        <CompanyProductForm
          mode="create"
          canViewCost={canViewCost}
          canViewSuppliers={canViewSuppliers}
          suppliers={suppliersRes.suppliers.map(({ supplier }) => ({
            id: supplier.id,
            supplierName: supplier.supplier_name,
            isArchived: supplier.is_archived,
          }))}
        />
      </div>
    </WorkspaceShell>
  );
}
