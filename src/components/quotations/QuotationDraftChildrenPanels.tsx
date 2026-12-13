"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import {
  addDraftCustomChargeAction,
  addDraftCustomLineItemAction,
  addDraftProductLineItemAction,
  removeDraftCustomChargeAction,
  removeDraftLineItemAction,
  updateDraftCustomChargeAction,
  updateDraftLineItemAction,
} from "@/lib/quotations/actions";
import { isSegmentCompatible } from "@/lib/quotations/engine";
import {
  formatQuantityValue,
  formatQuotationChargeCategory,
  formatQuotationCurrency,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import type { QuotationBuilderProductOption } from "@/lib/quotations/queries";
import {
  QUOTATION_CHARGE_CATEGORIES,
  addDraftCustomChargeSchema,
  addDraftCustomLineItemSchema,
  addDraftProductLineItemSchema,
  updateDraftCustomChargeSchema,
  updateDraftLineItemSchema,
} from "@/schemas/quotations";
import type {
  QuotationChargeCategory,
  QuotationSegment,
  Tables,
} from "@/types/database";

interface QuotationDraftChildrenPanelsProps {
  quotationId: string;
  segment: QuotationSegment;
  canEditDraft: boolean;
  canApprove: boolean;
  products: QuotationBuilderProductOption[];
  lineItems: Tables<"quotation_line_items">[];
  customCharges: Tables<"quotation_custom_charges">[];
  onMutated: (message: string) => void;
  onError: (message: string) => void;
}

export function QuotationDraftChildrenPanels({
  quotationId,
  segment,
  canEditDraft,
  canApprove,
  products,
  lineItems,
  customCharges,
  onMutated,
  onError,
}: QuotationDraftChildrenPanelsProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const addProdTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const addCustomTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const editItemTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const delItemTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const addChargeTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const editChargeTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const delChargeTokenRef = useRef<StableSubmissionTokenState | null>(null);

  const [addProdFieldErrors, setAddProdFieldErrors] = useState<
    Record<string, string>
  >({});
  const [customItemFieldErrors, setCustomItemFieldErrors] = useState<
    Record<string, string>
  >({});
  const [editItemFieldErrors, setEditItemFieldErrors] = useState<
    Record<string, string>
  >({});
  const [addChargeFieldErrors, setAddChargeFieldErrors] = useState<
    Record<string, string>
  >({});
  const [editChargeFieldErrors, setEditChargeFieldErrors] = useState<
    Record<string, string>
  >({});

  // Add Catalogue Product state
  const [addProdId, setAddProdId] = useState("");
  const [addProdQty, setAddProdQty] = useState("1");
  const [addProdDisc, setAddProdDisc] = useState("");
  const [addProdPrice, setAddProdPrice] = useState("");
  const [addProdGst, setAddProdGst] = useState("");

  // Add Custom Line Item toggle/state
  const [showAddCustomItem, setShowAddCustomItem] = useState(false);
  const [customItemName, setCustomItemName] = useState("");
  const [customItemUom, setCustomItemUom] = useState("nos");
  const [customItemQty, setCustomItemQty] = useState("1");
  const [customItemPrice, setCustomItemPrice] = useState("0");
  const [customItemDisc, setCustomItemDisc] = useState("0");
  const [customItemGst, setCustomItemGst] = useState("18");
  const [customItemDesc, setCustomItemDesc] = useState("");

  // Add Custom Charge toggle/state
  const [showAddCharge, setShowAddCharge] = useState(false);
  const [chargeCat, setChargeCat] =
    useState<QuotationChargeCategory>("installation");
  const [chargeName, setChargeName] = useState("");
  const [chargeUnit, setChargeUnit] = useState("lot");
  const [chargeQty, setChargeQty] = useState("1");
  const [chargePrice, setChargePrice] = useState("0");
  const [chargeDisc, setChargeDisc] = useState("0");
  const [chargeGst, setChargeGst] = useState("18");
  const [chargeDesc, setChargeDesc] = useState("");

  // Inline row editing state
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editItemQty, setEditItemQty] = useState("");
  const [editItemPrice, setEditItemPrice] = useState("");
  const [editItemDisc, setEditItemDisc] = useState("");
  const [editItemGst, setEditItemGst] = useState("");
  const [editItemName, setEditItemName] = useState("");
  const [editItemUom, setEditItemUom] = useState("");

  const [editingChargeId, setEditingChargeId] = useState<string | null>(null);
  const [editChargeCat, setEditChargeCat] =
    useState<QuotationChargeCategory>("installation");
  const [editChargeName, setEditChargeName] = useState("");
  const [editChargeUnit, setEditChargeUnit] = useState("");
  const [editChargeQty, setEditChargeQty] = useState("");
  const [editChargePrice, setEditChargePrice] = useState("");
  const [editChargeDisc, setEditChargeDisc] = useState("");
  const [editChargeGst, setEditChargeGst] = useState("");

  const [confirmRemoveId, setConfirmRemoveId] = useState<{
    kind: "item" | "charge";
    id: string;
  } | null>(null);

  const compatibleProducts = products.filter((p) =>
    isSegmentCompatible(p.segmentCompatibility, segment)
  );
  const selectedProdObj = compatibleProducts.find((p) => p.id === addProdId);

  function issuesToMap(
    issues: Array<{ path: PropertyKey[]; message: string }>
  ): Record<string, string> {
    const map: Record<string, string> = {};
    for (const issue of issues) {
      const key = issue.path.map(String).join(".") || "form";
      if (!map[key]) map[key] = issue.message;
    }
    return map;
  }

  function handleSelectAddProduct(prodId: string) {
    setAddProdId(prodId);
    setAddProdFieldErrors({});
    const prod = compatibleProducts.find((p) => p.id === prodId);
    if (prod) {
      setAddProdDisc(String(prod.defaultDiscountPct));
      setAddProdPrice(String(prod.sellingPriceInr));
      setAddProdGst(String(prod.gstRatePct));
    } else {
      setAddProdDisc("");
      setAddProdPrice("");
      setAddProdGst("");
    }
  }

  async function handleAddProductSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey || !addProdId) return;
    setAddProdFieldErrors({});
    onError("");

    const body = {
      quotationId,
      item: {
        companyProductId: addProdId,
        quantity: addProdQty,
        discountPct: addProdDisc.trim() === "" ? null : addProdDisc,
        unitSellingPriceInr:
          canApprove && addProdPrice.trim() !== "" ? addProdPrice : null,
        taxRatePct:
          canApprove && addProdGst.trim() !== "" ? addProdGst : null,
        displayOrder: lineItems.length,
      },
    };
    const check = addDraftProductLineItemSchema.safeParse(body);
    if (!check.success) {
      setAddProdFieldErrors(issuesToMap(check.error.issues));
      onError(check.error.issues[0]?.message ?? "Review product item fields.");
      return;
    }

    const stable = resolveStableSubmissionToken(
      addProdTokenRef.current,
      JSON.stringify(body)
    );
    addProdTokenRef.current = stable;

    setBusyKey("add_prod");
    try {
      const res = await addDraftProductLineItemAction({
        ...body,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        addProdTokenRef.current = null;
        setAddProdId("");
        setAddProdQty("1");
        setAddProdDisc("");
        setAddProdPrice("");
        setAddProdGst("");
        onMutated(res.message);
      } else if (res.status === "validation_error") {
        setAddProdFieldErrors(res.fieldErrors);
        onError(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to add product item.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddCustomItemSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    setCustomItemFieldErrors({});
    onError("");

    const body = {
      quotationId,
      item: {
        productName: customItemName,
        unitOfMeasure: customItemUom,
        quantity: customItemQty,
        unitSellingPriceInr: customItemPrice,
        discountPct: customItemDisc,
        taxRatePct: customItemGst,
        description: customItemDesc.trim() || null,
        displayOrder: lineItems.length,
      },
    };
    const check = addDraftCustomLineItemSchema.safeParse(body);
    if (!check.success) {
      setCustomItemFieldErrors(issuesToMap(check.error.issues));
      onError(check.error.issues[0]?.message ?? "Review custom item fields.");
      return;
    }

    const stable = resolveStableSubmissionToken(
      addCustomTokenRef.current,
      JSON.stringify(body)
    );
    addCustomTokenRef.current = stable;

    setBusyKey("add_custom_item");
    try {
      const res = await addDraftCustomLineItemAction({
        ...body,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        addCustomTokenRef.current = null;
        setShowAddCustomItem(false);
        setCustomItemName("");
        setCustomItemDesc("");
        onMutated(res.message);
      } else if (res.status === "validation_error") {
        setCustomItemFieldErrors(res.fieldErrors);
        onError(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to add custom line item.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveItemEdit(item: Tables<"quotation_line_items">) {
    if (busyKey) return;
    setEditItemFieldErrors({});
    onError("");

    const body = {
      quotationId,
      lineItemId: item.id,
      quantity: editItemQty,
      discountPct: editItemDisc,
      unitSellingPriceInr:
        item.item_source === "custom" || canApprove ? editItemPrice : null,
      taxRatePct:
        item.item_source === "custom" || canApprove ? editItemGst : null,
      productName: item.item_source === "custom" ? editItemName : undefined,
      unitOfMeasure: item.item_source === "custom" ? editItemUom : undefined,
    };
    const check = updateDraftLineItemSchema.safeParse(body);
    if (!check.success) {
      setEditItemFieldErrors(issuesToMap(check.error.issues));
      onError(check.error.issues[0]?.message ?? "Review line item fields.");
      return;
    }

    const stable = resolveStableSubmissionToken(
      editItemTokenRef.current,
      JSON.stringify(body)
    );
    editItemTokenRef.current = stable;

    setBusyKey(`edit_item_${item.id}`);
    try {
      const res = await updateDraftLineItemAction({
        ...body,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        editItemTokenRef.current = null;
        setEditingItemId(null);
        onMutated(res.message);
      } else if (res.status === "validation_error") {
        setEditItemFieldErrors(res.fieldErrors);
        onError(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to update line item.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveItem(rowId: string) {
    if (busyKey) return;
    const stable = resolveStableSubmissionToken(
      delItemTokenRef.current,
      JSON.stringify({ quotationId, rowId })
    );
    delItemTokenRef.current = stable;

    setBusyKey(`del_item_${rowId}`);
    onError("");
    try {
      const res = await removeDraftLineItemAction({
        quotationId,
        rowId,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        delItemTokenRef.current = null;
        setConfirmRemoveId(null);
        onMutated(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to remove line item.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddChargeSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    setAddChargeFieldErrors({});
    onError("");

    const body = {
      quotationId,
      charge: {
        chargeCategory: chargeCat,
        name: chargeName,
        unit: chargeUnit,
        quantity: chargeQty,
        unitPriceInr: chargePrice,
        discountPct: chargeDisc,
        taxRatePct: chargeGst,
        description: chargeDesc.trim() || null,
        displayOrder: customCharges.length,
      },
    };
    const check = addDraftCustomChargeSchema.safeParse(body);
    if (!check.success) {
      setAddChargeFieldErrors(issuesToMap(check.error.issues));
      onError(check.error.issues[0]?.message ?? "Review custom charge fields.");
      return;
    }

    const stable = resolveStableSubmissionToken(
      addChargeTokenRef.current,
      JSON.stringify(body)
    );
    addChargeTokenRef.current = stable;

    setBusyKey("add_charge");
    try {
      const res = await addDraftCustomChargeAction({
        ...body,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        addChargeTokenRef.current = null;
        setShowAddCharge(false);
        setChargeName("");
        setChargeDesc("");
        onMutated(res.message);
      } else if (res.status === "validation_error") {
        setAddChargeFieldErrors(res.fieldErrors);
        onError(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to add custom charge.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveChargeEdit(chargeId: string) {
    if (busyKey) return;
    setEditChargeFieldErrors({});
    onError("");

    const body = {
      quotationId,
      chargeId,
      charge: {
        chargeCategory: editChargeCat,
        name: editChargeName,
        unit: editChargeUnit,
        quantity: editChargeQty,
        unitPriceInr: editChargePrice,
        discountPct: editChargeDisc,
        taxRatePct: editChargeGst,
      },
    };
    const check = updateDraftCustomChargeSchema.safeParse(body);
    if (!check.success) {
      setEditChargeFieldErrors(issuesToMap(check.error.issues));
      onError(check.error.issues[0]?.message ?? "Review custom charge fields.");
      return;
    }

    const stable = resolveStableSubmissionToken(
      editChargeTokenRef.current,
      JSON.stringify(body)
    );
    editChargeTokenRef.current = stable;

    setBusyKey(`edit_charge_${chargeId}`);
    try {
      const res = await updateDraftCustomChargeAction({
        ...body,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        editChargeTokenRef.current = null;
        setEditingChargeId(null);
        onMutated(res.message);
      } else if (res.status === "validation_error") {
        setEditChargeFieldErrors(res.fieldErrors);
        onError(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to update custom charge.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveCharge(rowId: string) {
    if (busyKey) return;
    const stable = resolveStableSubmissionToken(
      delChargeTokenRef.current,
      JSON.stringify({ quotationId, rowId })
    );
    delChargeTokenRef.current = stable;

    setBusyKey(`del_charge_${rowId}`);
    onError("");
    try {
      const res = await removeDraftCustomChargeAction({
        quotationId,
        rowId,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        delChargeTokenRef.current = null;
        setConfirmRemoveId(null);
        onMutated(res.message);
      } else {
        onError(res.message);
      }
    } catch {
      onError("Failed to remove custom charge.");
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* LINE ITEMS */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Line Items ({lineItems.length})
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Equipment and component prices locked into this quotation snapshot.
            </p>
          </div>
          {canEditDraft ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowAddCustomItem((v) => !v)}
            >
              {showAddCustomItem ? "Close Custom Item" : "+ Custom Line Item"}
            </Button>
          ) : null}
        </div>

        {lineItems.length === 0 ? (
          <p className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-5 text-center text-xs text-slate-600">
            No equipment line items on this quotation yet.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">Item</th>
                  <th className="px-3 py-2.5 text-right">Qty</th>
                  <th className="px-3 py-2.5 text-right">Unit Price</th>
                  <th className="px-3 py-2.5 text-right">Discount</th>
                  <th className="px-3 py-2.5 text-right">Taxable</th>
                  <th className="px-3 py-2.5 text-right">GST</th>
                  <th className="px-3 py-2.5 text-right">Total</th>
                  {canEditDraft ? <th className="px-3 py-2.5 text-right">Actions</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-sm">
                {lineItems.map((item) => {
                  const isEditing = editingItemId === item.id;
                  const isConfirmDel =
                    confirmRemoveId?.kind === "item" &&
                    confirmRemoveId.id === item.id;
                  return (
                    <tr key={item.id}>
                      <td className="px-3 py-3 align-top">
                        {isEditing && item.item_source === "custom" ? (
                          <div className="space-y-1.5">
                            <input
                              type="text"
                              value={editItemName}
                              onChange={(e) => setEditItemName(e.target.value)}
                              className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                            />
                            {editItemFieldErrors.productName ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.productName}
                              </p>
                            ) : null}
                            <input
                              type="text"
                              value={editItemUom}
                              onChange={(e) => setEditItemUom(e.target.value)}
                              placeholder="Unit"
                              className="w-24 rounded border border-slate-300 px-2 py-1 text-xs"
                            />
                            {editItemFieldErrors.unitOfMeasure ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.unitOfMeasure}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-slate-900">
                                {item.product_name}
                              </span>
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-600">
                                {item.item_source}
                              </span>
                            </div>
                            <p className="mt-0.5 text-xs text-slate-500">
                              {[item.brand, item.model_number, item.sku]
                                .filter(Boolean)
                                .join(" · ") || item.unit_of_measure}
                            </p>
                            {item.description ? (
                              <p className="mt-0.5 text-xs text-slate-500">
                                {item.description}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.001"
                              min="0.001"
                              value={editItemQty}
                              onChange={(e) => setEditItemQty(e.target.value)}
                              className="w-20 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editItemFieldErrors.quantity ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.quantity}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <span>
                            {formatQuantityValue(item.quantity)}{" "}
                            <span className="text-xs text-slate-500">
                              {item.unit_of_measure}
                            </span>
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {isEditing &&
                        (item.item_source === "custom" || canApprove) ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={editItemPrice}
                              onChange={(e) => setEditItemPrice(e.target.value)}
                              className="w-24 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editItemFieldErrors.unitSellingPriceInr ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.unitSellingPriceInr}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          formatQuotationCurrency(item.unit_selling_price_inr)
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums text-xs">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="100"
                              value={editItemDisc}
                              onChange={(e) => setEditItemDisc(e.target.value)}
                              className="w-16 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editItemFieldErrors.discountPct ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.discountPct}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <span>
                            {item.discount_pct}%
                            {item.discount_amount_inr > 0
                              ? ` (-${formatQuotationCurrency(item.discount_amount_inr)})`
                              : ""}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {formatQuotationCurrency(item.line_subtotal_inr)}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums text-xs">
                        {isEditing &&
                        (item.item_source === "custom" || canApprove) ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="28"
                              value={editItemGst}
                              onChange={(e) => setEditItemGst(e.target.value)}
                              className="w-16 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editItemFieldErrors.taxRatePct ? (
                              <p className="text-[11px] text-rose-700">
                                {editItemFieldErrors.taxRatePct}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <span>
                            {item.tax_rate_pct}% (
                            {formatQuotationCurrency(item.tax_amount_inr)})
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top font-semibold text-slate-900 tabular-nums">
                        {formatQuotationCurrency(item.line_total_inr)}
                      </td>
                      {canEditDraft ? (
                        <td className="px-3 py-3 text-right align-top whitespace-nowrap">
                          {isEditing ? (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busyKey === `edit_item_${item.id}`}
                                onClick={() => handleSaveItemEdit(item)}
                              >
                                Save
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setEditingItemId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : isConfirmDel ? (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busyKey === `del_item_${item.id}`}
                                onClick={() => handleRemoveItem(item.id)}
                              >
                                Confirm
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                Keep
                              </Button>
                            </div>
                          ) : (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setEditingItemId(item.id);
                                  setEditItemQty(String(item.quantity));
                                  setEditItemPrice(
                                    String(item.unit_selling_price_inr)
                                  );
                                  setEditItemDisc(String(item.discount_pct));
                                  setEditItemGst(String(item.tax_rate_pct));
                                  setEditItemName(item.product_name);
                                  setEditItemUom(item.unit_of_measure);
                                }}
                              >
                                Edit
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setConfirmRemoveId({
                                    kind: "item",
                                    id: item.id,
                                  })
                                }
                              >
                                Remove
                              </Button>
                            </div>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {canEditDraft ? (
          <div className="mt-5 space-y-4 border-t border-slate-200 pt-4">
            <form
              onSubmit={handleAddProductSubmit}
              className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 sm:grid-cols-6"
            >
              <div className="sm:col-span-2">
                <Select
                  id="draft-add-product"
                  label="Add Catalogue Product"
                  value={addProdId}
                  error={addProdFieldErrors["item.companyProductId"]}
                  onChange={(e) => handleSelectAddProduct(e.target.value)}
                >
                  <option value="">Choose product...</option>
                  {compatibleProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({formatQuotationCurrency(p.sellingPriceInr)})
                    </option>
                  ))}
                </Select>
              </div>
              <Input
                id="draft-add-prod-qty"
                type="number"
                step="0.001"
                min="0.001"
                label="Qty"
                value={addProdQty}
                error={addProdFieldErrors["item.quantity"]}
                onChange={(e) => setAddProdQty(e.target.value)}
              />
              <Input
                id="draft-add-prod-disc"
                type="number"
                step="0.01"
                min="0"
                max={
                  canApprove
                    ? "100"
                    : selectedProdObj
                      ? String(selectedProdObj.defaultDiscountPct)
                      : "100"
                }
                label="Disc (%)"
                value={addProdDisc}
                error={addProdFieldErrors["item.discountPct"]}
                onChange={(e) => setAddProdDisc(e.target.value)}
              />
              <Input
                id="draft-add-prod-price"
                type="number"
                step="0.01"
                min="0"
                label="Price (₹)"
                disabled={!canApprove}
                value={addProdPrice}
                error={addProdFieldErrors["item.unitSellingPriceInr"]}
                onChange={(e) => setAddProdPrice(e.target.value)}
              />
              <div className="flex items-end">
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  fullWidth
                  disabled={!addProdId || busyKey === "add_prod"}
                >
                  {busyKey === "add_prod" ? "Adding..." : "Add Item"}
                </Button>
              </div>
            </form>

            {showAddCustomItem ? (
              <form
                onSubmit={handleAddCustomItemSubmit}
                className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4"
              >
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                  Add Custom Line Item
                </h3>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <Input
                      id="draft-custom-name"
                      label="Item Name *"
                      value={customItemName}
                      error={customItemFieldErrors["item.productName"]}
                      onChange={(e) => setCustomItemName(e.target.value)}
                    />
                  </div>
                  <Input
                    id="draft-custom-uom"
                    label="Unit *"
                    value={customItemUom}
                    error={customItemFieldErrors["item.unitOfMeasure"]}
                    onChange={(e) => setCustomItemUom(e.target.value)}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-4">
                  <Input
                    id="draft-custom-qty"
                    type="number"
                    step="0.001"
                    min="0.001"
                    label="Qty"
                    value={customItemQty}
                    error={customItemFieldErrors["item.quantity"]}
                    onChange={(e) => setCustomItemQty(e.target.value)}
                  />
                  <Input
                    id="draft-custom-price"
                    type="number"
                    step="0.01"
                    min="0"
                    label="Unit Price (₹)"
                    value={customItemPrice}
                    error={customItemFieldErrors["item.unitSellingPriceInr"]}
                    onChange={(e) => setCustomItemPrice(e.target.value)}
                  />
                  <Input
                    id="draft-custom-disc"
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    label="Discount (%)"
                    value={customItemDisc}
                    error={customItemFieldErrors["item.discountPct"]}
                    onChange={(e) => setCustomItemDisc(e.target.value)}
                  />
                  <Input
                    id="draft-custom-gst"
                    type="number"
                    step="0.01"
                    min="0"
                    max="28"
                    label="GST (%)"
                    value={customItemGst}
                    error={customItemFieldErrors["item.taxRatePct"]}
                    onChange={(e) => setCustomItemGst(e.target.value)}
                  />
                </div>
                <Input
                  id="draft-custom-desc"
                  label="Description (Optional)"
                  value={customItemDesc}
                  error={customItemFieldErrors["item.description"]}
                  onChange={(e) => setCustomItemDesc(e.target.value)}
                />
                <div className="flex justify-end gap-2">
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={busyKey === "add_custom_item"}
                  >
                    {busyKey === "add_custom_item" ? "Adding..." : "Save Custom Item"}
                  </Button>
                </div>
              </form>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* CUSTOM CHARGES */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Installation &amp; Custom Charges ({customCharges.length})
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Services, logistics, civil/electrical scope, and net-metering fees.
            </p>
          </div>
          {canEditDraft ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowAddCharge((v) => !v)}
            >
              {showAddCharge ? "Close Charge Form" : "+ Add Custom Charge"}
            </Button>
          ) : null}
        </div>

        {customCharges.length === 0 ? (
          <p className="mt-4 text-xs text-slate-500">
            No custom charges added to this quotation.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">Charge</th>
                  <th className="px-3 py-2.5 text-right">Qty</th>
                  <th className="px-3 py-2.5 text-right">Unit Price</th>
                  <th className="px-3 py-2.5 text-right">Discount</th>
                  <th className="px-3 py-2.5 text-right">Taxable</th>
                  <th className="px-3 py-2.5 text-right">GST</th>
                  <th className="px-3 py-2.5 text-right">Total</th>
                  {canEditDraft ? <th className="px-3 py-2.5 text-right">Actions</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-sm">
                {customCharges.map((charge) => {
                  const isEditing = editingChargeId === charge.id;
                  const isConfirmDel =
                    confirmRemoveId?.kind === "charge" &&
                    confirmRemoveId.id === charge.id;
                  return (
                    <tr key={charge.id}>
                      <td className="px-3 py-3 align-top">
                        {isEditing ? (
                          <div className="space-y-1.5">
                            <select
                              value={editChargeCat}
                              onChange={(e) =>
                                setEditChargeCat(
                                  e.target.value as QuotationChargeCategory
                                )
                              }
                              className="rounded border border-slate-300 px-2 py-1 text-xs"
                            >
                              {QUOTATION_CHARGE_CATEGORIES.map((cat) => (
                                <option key={cat} value={cat}>
                                  {formatQuotationChargeCategory(cat)}
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              value={editChargeName}
                              onChange={(e) => setEditChargeName(e.target.value)}
                              className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                            />
                            {editChargeFieldErrors["charge.name"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.name"]}
                              </p>
                            ) : null}
                            <input
                              type="text"
                              value={editChargeUnit}
                              onChange={(e) => setEditChargeUnit(e.target.value)}
                              className="w-24 rounded border border-slate-300 px-2 py-1 text-xs"
                            />
                            {editChargeFieldErrors["charge.unit"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.unit"]}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                              {formatQuotationChargeCategory(
                                charge.charge_category
                              )}
                            </span>
                            <p className="mt-1 font-medium text-slate-900">
                              {charge.name}
                            </p>
                            {charge.description ? (
                              <p className="text-xs text-slate-500">
                                {charge.description}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.001"
                              min="0.001"
                              value={editChargeQty}
                              onChange={(e) => setEditChargeQty(e.target.value)}
                              className="w-20 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editChargeFieldErrors["charge.quantity"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.quantity"]}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          `${formatQuantityValue(charge.quantity)} ${charge.unit}`
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={editChargePrice}
                              onChange={(e) => setEditChargePrice(e.target.value)}
                              className="w-24 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editChargeFieldErrors["charge.unitPriceInr"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.unitPriceInr"]}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          formatQuotationCurrency(charge.unit_price_inr)
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums text-xs">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="100"
                              value={editChargeDisc}
                              onChange={(e) => setEditChargeDisc(e.target.value)}
                              className="w-16 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editChargeFieldErrors["charge.discountPct"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.discountPct"]}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          `${charge.discount_pct}%`
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums">
                        {formatQuotationCurrency(charge.subtotal_inr)}
                      </td>
                      <td className="px-3 py-3 text-right align-top tabular-nums text-xs">
                        {isEditing ? (
                          <div>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="28"
                              value={editChargeGst}
                              onChange={(e) => setEditChargeGst(e.target.value)}
                              className="w-16 rounded border border-slate-300 px-2 py-1 text-right text-xs"
                            />
                            {editChargeFieldErrors["charge.taxRatePct"] ? (
                              <p className="text-[11px] text-rose-700">
                                {editChargeFieldErrors["charge.taxRatePct"]}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          `${charge.tax_rate_pct}% (${formatQuotationCurrency(charge.tax_amount_inr)})`
                        )}
                      </td>
                      <td className="px-3 py-3 text-right align-top font-semibold text-slate-900 tabular-nums">
                        {formatQuotationCurrency(charge.total_inr)}
                      </td>
                      {canEditDraft ? (
                        <td className="px-3 py-3 text-right align-top whitespace-nowrap">
                          {isEditing ? (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busyKey === `edit_charge_${charge.id}`}
                                onClick={() => handleSaveChargeEdit(charge.id)}
                              >
                                Save
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setEditingChargeId(null)}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : isConfirmDel ? (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busyKey === `del_charge_${charge.id}`}
                                onClick={() => handleRemoveCharge(charge.id)}
                              >
                                Confirm
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                Keep
                              </Button>
                            </div>
                          ) : (
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setEditingChargeId(charge.id);
                                  setEditChargeCat(charge.charge_category);
                                  setEditChargeName(charge.name);
                                  setEditChargeUnit(charge.unit);
                                  setEditChargeQty(String(charge.quantity));
                                  setEditChargePrice(
                                    String(charge.unit_price_inr)
                                  );
                                  setEditChargeDisc(String(charge.discount_pct));
                                  setEditChargeGst(String(charge.tax_rate_pct));
                                }}
                              >
                                Edit
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setConfirmRemoveId({
                                    kind: "charge",
                                    id: charge.id,
                                  })
                                }
                              >
                                Remove
                              </Button>
                            </div>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {canEditDraft && showAddCharge ? (
          <form
            onSubmit={handleAddChargeSubmit}
            className="mt-4 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4"
          >
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700">
              Add Custom Charge
            </h3>
            <div className="grid gap-3 sm:grid-cols-3">
              <Select
                id="draft-add-charge-cat"
                label="Category"
                value={chargeCat}
                onChange={(e) =>
                  setChargeCat(e.target.value as QuotationChargeCategory)
                }
              >
                {QUOTATION_CHARGE_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {formatQuotationChargeCategory(cat)}
                  </option>
                ))}
              </Select>
              <Input
                id="draft-add-charge-name"
                label="Charge Name *"
                value={chargeName}
                error={addChargeFieldErrors["charge.name"]}
                onChange={(e) => setChargeName(e.target.value)}
                placeholder="e.g. Structure Fabrication & Installation"
              />
              <Input
                id="draft-add-charge-unit"
                label="Unit *"
                value={chargeUnit}
                error={addChargeFieldErrors["charge.unit"]}
                onChange={(e) => setChargeUnit(e.target.value)}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-4">
              <Input
                id="draft-add-charge-qty"
                type="number"
                step="0.001"
                min="0.001"
                label="Qty"
                value={chargeQty}
                error={addChargeFieldErrors["charge.quantity"]}
                onChange={(e) => setChargeQty(e.target.value)}
              />
              <Input
                id="draft-add-charge-price"
                type="number"
                step="0.01"
                min="0"
                label="Unit Price (₹)"
                value={chargePrice}
                error={addChargeFieldErrors["charge.unitPriceInr"]}
                onChange={(e) => setChargePrice(e.target.value)}
              />
              <Input
                id="draft-add-charge-disc"
                type="number"
                step="0.01"
                min="0"
                max="100"
                label="Discount (%)"
                value={chargeDisc}
                error={addChargeFieldErrors["charge.discountPct"]}
                onChange={(e) => setChargeDisc(e.target.value)}
              />
              <Input
                id="draft-add-charge-gst"
                type="number"
                step="0.01"
                min="0"
                max="28"
                label="GST (%)"
                value={chargeGst}
                error={addChargeFieldErrors["charge.taxRatePct"]}
                onChange={(e) => setChargeGst(e.target.value)}
              />
            </div>
            <Input
              id="draft-add-charge-desc"
              label="Description (Optional)"
              value={chargeDesc}
              error={addChargeFieldErrors["charge.description"]}
              onChange={(e) => setChargeDesc(e.target.value)}
            />
            <div className="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={busyKey === "add_charge"}
              >
                {busyKey === "add_charge" ? "Adding..." : "Save Custom Charge"}
              </Button>
            </div>
          </form>
        ) : null}
      </section>
    </div>
  );
}
