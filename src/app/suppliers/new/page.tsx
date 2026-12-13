import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { SupplierForm } from "@/components/suppliers/SupplierForm";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";

export const metadata: Metadata = {
  title: "Add Supplier | SWAFFY SOLAR OS",
  description: "Add a vendor or distributor to your company supplier directory.",
};

export default async function NewSupplierPage() {
  const user = await requireAuthenticatedUser("/suppliers/new");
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
  const canManageSuppliers = hasPermission(
    authContext.role,
    "suppliers:manage"
  );

  if (!canManageSuppliers) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="suppliers">
        <div className="space-y-4">
          <Alert tone="info" title="Permission required to add suppliers">
            Your role ({workspace.membership.role}) cannot add or edit supplier
            records.
          </Alert>
          <Link
            href="/suppliers"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to suppliers
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  return (
    <WorkspaceShell workspace={workspace} activeNav="suppliers">
      <div className="border-b border-slate-200 pb-5">
        <Link
          href="/suppliers"
          className="text-xs font-medium text-slate-500 hover:text-slate-900"
        >
          ← Back to suppliers
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
          Add Supplier
        </h1>
        <p className="mt-1 text-xs text-slate-600">
          Add a private solar supplier or distributor for{" "}
          <span className="font-medium text-slate-900">
            {workspace.company.name}
          </span>
          .
        </p>
      </div>

      <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6">
        <SupplierForm mode="create" />
      </div>
    </WorkspaceShell>
  );
}
