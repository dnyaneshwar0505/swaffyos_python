"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { SupplierForm } from "@/components/suppliers/SupplierForm";
import { archiveSupplierAction } from "@/lib/products/actions";
import type { CompanySupplierView } from "@/lib/products/queries";

interface SupplierDirectoryClientProps {
  suppliers: CompanySupplierView[];
  canManageSuppliers: boolean;
}

export function SupplierDirectoryClient({
  suppliers,
  canManageSuppliers,
}: SupplierDirectoryClientProps) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    status: "ok" | "error";
    message: string;
  } | null>(null);
  const inFlightRef = useRef(false);

  async function handleArchiveToggle(supplierId: string, nextArchived: boolean) {
    if (inFlightRef.current || busyId !== null) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(supplierId);
    setFeedback(null);

    try {
      const res = await archiveSupplierAction(supplierId, nextArchived);
      if (res.status === "ok") {
        setConfirmArchiveId(null);
        setFeedback({ status: "ok", message: res.message });
        router.refresh();
      } else {
        setFeedback({ status: "error", message: res.message });
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while updating supplier status.",
      });
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      {feedback ? (
        <Alert tone={feedback.status === "ok" ? "success" : "error"}>
          {feedback.message}
        </Alert>
      ) : null}

      {suppliers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-semibold text-slate-900">
            No suppliers match the current filters
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
            Maintain a private directory of your company&apos;s solar distributors
            and vendors to associate with catalogue products.
          </p>
          {canManageSuppliers ? (
            <div className="mt-4">
              <Link
                href="/suppliers/new"
                className={buttonClasses({ variant: "primary", size: "sm" })}
              >
                Add supplier
              </Link>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          {suppliers.map(({ supplier, linkedProductCount }) => {
            const isEditing = editingId === supplier.id;
            const isConfirming = confirmArchiveId === supplier.id;
            const isBusy = busyId === supplier.id;

            return (
              <article
                key={supplier.id}
                className="rounded-xl border border-slate-200 bg-white p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-slate-900">
                        {supplier.supplier_name}
                      </h2>
                      {supplier.is_archived ? (
                        <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                          Archived
                        </span>
                      ) : (
                        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                          Active
                        </span>
                      )}
                      <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-600">
                        {linkedProductCount} linked{" "}
                        {linkedProductCount === 1 ? "product" : "products"}
                      </span>
                    </div>

                    <p className="text-xs text-slate-600">
                      {[
                        supplier.contact_person,
                        supplier.phone,
                        supplier.email,
                        supplier.gstin ? `GSTIN: ${supplier.gstin}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "No contact metadata recorded"}
                    </p>
                    {supplier.address ? (
                      <p className="text-xs text-slate-500">{supplier.address}</p>
                    ) : null}
                    {supplier.notes ? (
                      <p className="pt-1 text-xs text-slate-600">
                        {supplier.notes}
                      </p>
                    ) : null}
                  </div>

                  {canManageSuppliers ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          setEditingId(isEditing ? null : supplier.id)
                        }
                      >
                        {isEditing ? "Close" : "Edit"}
                      </Button>

                      {isConfirming ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy}
                            onClick={() =>
                              handleArchiveToggle(
                                supplier.id,
                                !supplier.is_archived
                              )
                            }
                          >
                            {isBusy
                              ? "Updating..."
                              : supplier.is_archived
                                ? "Confirm Restore"
                                : "Confirm Archive"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmArchiveId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setConfirmArchiveId(supplier.id)}
                        >
                          {supplier.is_archived ? "Restore" : "Archive"}
                        </Button>
                      )}
                    </div>
                  ) : null}
                </div>

                {isEditing && canManageSuppliers ? (
                  <div className="mt-4 border-t border-slate-200 pt-4">
                    <SupplierForm
                      mode="edit"
                      supplier={supplier}
                      onCancel={() => setEditingId(null)}
                      onSaved={() => setEditingId(null)}
                    />
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
