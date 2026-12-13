"use server";

import { revalidatePath } from "next/cache";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  cloneSharedProductSchema,
  companyProductFormSchema,
  supplierFormSchema,
  updateProductPricingSchema,
  validateSpecificationsForCategory,
  type CompanyProductFormInput,
  type SupplierFormInput,
  type UpdateProductPricingInput,
} from "@/schemas/products";
import type { Json } from "@/types/database";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ProductActionResult =
  | { status: "ok"; id?: string; message: string }
  | {
      status: "validation_error";
      message: string;
      fieldErrors: Record<string, string>;
    }
  | { status: "error"; message: string };

function mapProductDbError(message: string | undefined): string {
  if (!message) {
    return "Operation could not be completed. Please try again.";
  }

  const normalized = message.toLowerCase();
  if (
    normalized.includes("permission denied") ||
    normalized.includes("row-level security")
  ) {
    return "You do not have permission to perform this action in your active workspace.";
  }
  if (
    normalized.includes("company_products_company_active_sku_unique_idx") ||
    normalized.includes("company_active_sku_unique")
  ) {
    return "An active product with this SKU already exists in your company catalogue.";
  }
  if (
    normalized.includes("suppliers_company_active_name_unique_idx") ||
    normalized.includes("active_name_unique")
  ) {
    return "An active supplier with this name already exists in your directory.";
  }
  if (normalized.includes("linked supplier does not belong")) {
    return "Linked supplier does not belong to your active workspace.";
  }
  if (normalized.includes("archived suppliers cannot")) {
    return "Archived suppliers cannot be newly linked to products.";
  }
  if (normalized.includes("inactive or unknown shared")) {
    return "Shared catalogue product was not found or is no longer active.";
  }
  if (
    normalized.includes("company_products_image_url_valid_chk") ||
    normalized.includes("shared_products_image_url_valid_chk")
  ) {
    return "Image URL must be an HTTPS URL or valid workspace media path.";
  }
  if (normalized.includes("company_products_min_selling_price_chk")) {
    return "Minimum selling price must not exceed the base or discounted selling price.";
  }
  if (normalized.includes("not found in your active workspace")) {
    return "Product was not found in your active workspace.";
  }
  if (normalized.includes("does not exist") || normalized.includes("schema cache")) {
    return "Product and supplier database tables or RPCs are not deployed yet. Apply migration 0010 first.";
  }

  return "Could not save catalogue record right now. Please try again.";
}

function zodToFieldErrors(issues: Array<{ path: PropertyKey[]; message: string }>) {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

async function getAuthenticatedProductContext() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { ok: false, error: "Your session expired. Please sign in again." } as const;
  }

  const moduleContext = await getActiveModuleContext(user);
  if (moduleContext.status !== "ready") {
    return {
      ok: false,
      error: "Active company workspace membership is required.",
    } as const;
  }

  return {
    ok: true,
    supabase,
    user,
    authContext: moduleContext.authContext,
  } as const;
}

async function verifyActiveCompanySupplier(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  companyId: string,
  supplierId: string | null | undefined,
  allowArchivedCurrentId: string | null = null
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!supplierId) {
    return { ok: true };
  }

  const { data: supplier, error } = await supabase
    .from("suppliers")
    .select("id, is_archived")
    .eq("company_id", companyId)
    .eq("id", supplierId)
    .maybeSingle();

  if (error || !supplier) {
    return {
      ok: false,
      message: "Selected supplier was not found in your active workspace.",
    };
  }

  if (supplier.is_archived && supplier.id !== allowArchivedCurrentId) {
    return {
      ok: false,
      message:
        "Archived suppliers cannot be newly assigned to products. Restore the supplier or choose an active supplier.",
    };
  }

  return { ok: true };
}

function revalidateCataloguePaths(productId?: string) {
  revalidatePath("/products");
  revalidatePath("/suppliers");
  revalidatePath("/workspace");
  if (productId) {
    revalidatePath(`/products/${productId}`);
  }
}

export async function createCompanyProductAction(
  rawInput: CompanyProductFormInput
): Promise<ProductActionResult> {
  const parsed = companyProductFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Review highlighted product fields.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const specCheck = validateSpecificationsForCategory(
    parsed.data.category,
    parsed.data.specifications
  );
  if (!specCheck.ok) {
    return {
      status: "validation_error",
      message: specCheck.message,
      fieldErrors: specCheck.fieldErrors,
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "products:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to create products.",
    };
  }

  const supplierCheck = await verifyActiveCompanySupplier(
    supabase,
    authContext.companyId,
    parsed.data.preferredSupplierId
  );
  if (!supplierCheck.ok) {
    return { status: "error", message: supplierCheck.message };
  }

  if (parsed.data.sku) {
    const { data: existingSku } = await supabase
      .from("company_products")
      .select("id")
      .eq("company_id", authContext.companyId)
      .eq("is_archived", false)
      .ilike("sku", parsed.data.sku)
      .limit(1)
      .maybeSingle();

    if (existingSku) {
      return {
        status: "validation_error",
        message:
          "An active product with this SKU already exists in your company catalogue.",
        fieldErrors: { sku: "SKU is already in use by another active product." },
      };
    }
  }

  const canManageCost = hasPermission(authContext.role, "products:view_cost");
  const { data: createdId, error: rpcError } = await supabase.rpc(
    "create_company_product_with_cost",
    {
      p_company_id: authContext.companyId,
      p_shared_product_id: null,
      p_preferred_supplier_id: parsed.data.preferredSupplierId ?? null,
      p_name: parsed.data.name,
      p_sku: parsed.data.sku ?? null,
      p_category: parsed.data.category,
      p_product_type: parsed.data.productType,
      p_brand: parsed.data.brand ?? null,
      p_model_number: parsed.data.modelNumber ?? null,
      p_description: parsed.data.description ?? null,
      p_unit_of_measure: parsed.data.unitOfMeasure,
      p_segment_compatibility: parsed.data.segmentCompatibility,
      p_image_url: parsed.data.imageUrl ?? null,
      p_specifications: specCheck.data as Json,
      p_is_available: parsed.data.isAvailable,
      p_currency_code: parsed.data.currencyCode,
      p_selling_price_inr: parsed.data.sellingPriceInr,
      p_gst_rate_pct: parsed.data.gstRatePct,
      p_default_discount_pct: parsed.data.defaultDiscountPct,
      p_min_selling_price_inr: parsed.data.minSellingPriceInr ?? null,
      p_write_cost: canManageCost,
      p_purchase_cost_inr: canManageCost ? (parsed.data.purchaseCostInr ?? 0) : 0,
      p_internal_pricing_notes: canManageCost
        ? (parsed.data.internalPricingNotes ?? null)
        : null,
    }
  );

  if (rpcError || !createdId) {
    return {
      status: "error",
      message: mapProductDbError(rpcError?.message),
    };
  }

  revalidateCataloguePaths(createdId);
  return {
    status: "ok",
    id: createdId,
    message: "Company product created.",
  };
}

export async function updateCompanyProductAction(
  productId: string,
  rawInput: CompanyProductFormInput
): Promise<ProductActionResult> {
  if (!UUID_PATTERN.test(productId.trim())) {
    return { status: "error", message: "Invalid product ID." };
  }

  const parsed = companyProductFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Review highlighted product fields.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const specCheck = validateSpecificationsForCategory(
    parsed.data.category,
    parsed.data.specifications
  );
  if (!specCheck.ok) {
    return {
      status: "validation_error",
      message: specCheck.message,
      fieldErrors: specCheck.fieldErrors,
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "products:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to update products.",
    };
  }

  const { data: existing, error: fetchError } = await supabase
    .from("company_products")
    .select("id, preferred_supplier_id")
    .eq("company_id", authContext.companyId)
    .eq("id", productId.trim())
    .maybeSingle();

  if (fetchError || !existing) {
    return {
      status: "error",
      message: "Product was not found in your active workspace.",
    };
  }

  const supplierCheck = await verifyActiveCompanySupplier(
    supabase,
    authContext.companyId,
    parsed.data.preferredSupplierId,
    existing.preferred_supplier_id
  );
  if (!supplierCheck.ok) {
    return { status: "error", message: supplierCheck.message };
  }

  if (parsed.data.sku) {
    const { data: duplicateSku } = await supabase
      .from("company_products")
      .select("id")
      .eq("company_id", authContext.companyId)
      .eq("is_archived", false)
      .ilike("sku", parsed.data.sku)
      .neq("id", existing.id)
      .limit(1)
      .maybeSingle();

    if (duplicateSku) {
      return {
        status: "validation_error",
        message:
          "Another active product already uses this SKU in your company catalogue.",
        fieldErrors: { sku: "SKU is already in use by another active product." },
      };
    }
  }

  const canManageCost = hasPermission(authContext.role, "products:view_cost");
  const { data: updatedId, error: rpcError } = await supabase.rpc(
    "update_company_product_with_cost",
    {
      p_company_id: authContext.companyId,
      p_product_id: existing.id,
      p_preferred_supplier_id: parsed.data.preferredSupplierId ?? null,
      p_name: parsed.data.name,
      p_sku: parsed.data.sku ?? null,
      p_category: parsed.data.category,
      p_product_type: parsed.data.productType,
      p_brand: parsed.data.brand ?? null,
      p_model_number: parsed.data.modelNumber ?? null,
      p_description: parsed.data.description ?? null,
      p_unit_of_measure: parsed.data.unitOfMeasure,
      p_segment_compatibility: parsed.data.segmentCompatibility,
      p_image_url: parsed.data.imageUrl ?? null,
      p_specifications: specCheck.data as Json,
      p_is_available: parsed.data.isAvailable,
      p_selling_price_inr: parsed.data.sellingPriceInr,
      p_gst_rate_pct: parsed.data.gstRatePct,
      p_default_discount_pct: parsed.data.defaultDiscountPct,
      p_min_selling_price_inr: parsed.data.minSellingPriceInr ?? null,
      p_write_cost: canManageCost,
      p_purchase_cost_inr: canManageCost ? (parsed.data.purchaseCostInr ?? 0) : 0,
      p_internal_pricing_notes: canManageCost
        ? (parsed.data.internalPricingNotes ?? null)
        : null,
    }
  );

  if (rpcError || !updatedId) {
    return {
      status: "error",
      message: mapProductDbError(rpcError?.message),
    };
  }

  revalidateCataloguePaths(updatedId);
  return {
    status: "ok",
    id: updatedId,
    message: "Product updated.",
  };
}

export async function archiveCompanyProductAction(
  productId: string,
  archive: boolean
): Promise<ProductActionResult> {
  if (!UUID_PATTERN.test(productId.trim())) {
    return { status: "error", message: "Invalid product ID." };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "products:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to archive products.",
    };
  }

  const { data: updated, error } = await supabase
    .from("company_products")
    .update({
      is_archived: archive,
      updated_by: user.id,
    })
    .eq("company_id", authContext.companyId)
    .eq("id", productId.trim())
    .select("id")
    .maybeSingle();

  if (error) {
    return { status: "error", message: mapProductDbError(error.message) };
  }

  if (!updated) {
    return {
      status: "error",
      message: "Product was not found in your active workspace.",
    };
  }

  revalidateCataloguePaths(updated.id);
  return {
    status: "ok",
    id: updated.id,
    message: archive ? "Product archived." : "Product restored to active catalogue.",
  };
}

export async function cloneSharedProductToCompanyAction(
  rawInput: unknown
): Promise<ProductActionResult> {
  const parsed = cloneSharedProductSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid shared product link input.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "products:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to add shared products.",
    };
  }

  const { data: sharedProduct, error: sharedError } = await supabase
    .from("shared_products")
    .select("*")
    .eq("id", parsed.data.sharedProductId)
    .eq("is_active", true)
    .maybeSingle();

  if (sharedError || !sharedProduct) {
    return {
      status: "error",
      message: "Shared catalogue product was not found or is no longer active.",
    };
  }

  const supplierCheck = await verifyActiveCompanySupplier(
    supabase,
    authContext.companyId,
    parsed.data.preferredSupplierId
  );
  if (!supplierCheck.ok) {
    return { status: "error", message: supplierCheck.message };
  }

  if (parsed.data.sku) {
    const { data: existingSku } = await supabase
      .from("company_products")
      .select("id")
      .eq("company_id", authContext.companyId)
      .eq("is_archived", false)
      .ilike("sku", parsed.data.sku)
      .limit(1)
      .maybeSingle();

    if (existingSku) {
      return {
        status: "validation_error",
        message:
          "An active product with this SKU already exists in your company catalogue.",
        fieldErrors: { sku: "SKU is already in use by another active product." },
      };
    }
  }

  const canManageCost = hasPermission(authContext.role, "products:view_cost");
  const { data: createdId, error: rpcError } = await supabase.rpc(
    "create_company_product_with_cost",
    {
      p_company_id: authContext.companyId,
      p_shared_product_id: sharedProduct.id,
      p_preferred_supplier_id: parsed.data.preferredSupplierId ?? null,
      p_name: sharedProduct.name,
      p_sku: parsed.data.sku ?? null,
      p_category: sharedProduct.category,
      p_product_type: sharedProduct.product_type,
      p_brand: sharedProduct.brand,
      p_model_number: sharedProduct.model_number,
      p_description: sharedProduct.description,
      p_unit_of_measure: sharedProduct.unit_of_measure,
      p_segment_compatibility: sharedProduct.segment_compatibility,
      p_image_url: sharedProduct.image_url,
      p_specifications: sharedProduct.specifications,
      p_is_available: true,
      p_currency_code: "INR",
      p_selling_price_inr: parsed.data.sellingPriceInr ?? 0,
      p_gst_rate_pct: parsed.data.gstRatePct,
      p_default_discount_pct: 0,
      p_min_selling_price_inr: null,
      p_write_cost: canManageCost,
      p_purchase_cost_inr: canManageCost ? (parsed.data.purchaseCostInr ?? 0) : 0,
      p_internal_pricing_notes: null,
    }
  );

  if (rpcError || !createdId) {
    return { status: "error", message: mapProductDbError(rpcError?.message) };
  }

  revalidateCataloguePaths(createdId);
  return {
    status: "ok",
    id: createdId,
    message: "Shared product added to your company catalogue.",
  };
}

export async function updateCompanyProductPricingAction(
  rawInput: UpdateProductPricingInput
): Promise<ProductActionResult> {
  const parsed = updateProductPricingSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Review highlighted pricing values.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "products:manage_pricing");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to update product pricing.",
    };
  }

  const canWriteCost =
    hasPermission(authContext.role, "products:view_cost") &&
    (parsed.data.purchaseCostInr !== undefined ||
      parsed.data.internalPricingNotes !== undefined);

  const { data: updatedId, error: rpcError } = await supabase.rpc(
    "update_company_product_pricing_with_cost",
    {
      p_company_id: authContext.companyId,
      p_product_id: parsed.data.productId,
      p_selling_price_inr: parsed.data.sellingPriceInr,
      p_gst_rate_pct: parsed.data.gstRatePct,
      p_default_discount_pct: parsed.data.defaultDiscountPct,
      p_min_selling_price_inr: parsed.data.minSellingPriceInr ?? null,
      p_write_cost: canWriteCost,
      p_purchase_cost_inr: canWriteCost ? (parsed.data.purchaseCostInr ?? 0) : 0,
      p_internal_pricing_notes: canWriteCost
        ? (parsed.data.internalPricingNotes ?? null)
        : null,
    }
  );

  if (rpcError || !updatedId) {
    return { status: "error", message: mapProductDbError(rpcError?.message) };
  }

  revalidateCataloguePaths(updatedId);
  return {
    status: "ok",
    id: updatedId,
    message: "Company product pricing updated.",
  };
}

export async function createSupplierAction(
  rawInput: SupplierFormInput
): Promise<ProductActionResult> {
  const parsed = supplierFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Review highlighted supplier details.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "suppliers:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to create suppliers.",
    };
  }

  const { data: created, error } = await supabase
    .from("suppliers")
    .insert({
      company_id: authContext.companyId,
      supplier_name: parsed.data.supplierName,
      contact_person: parsed.data.contactPerson ?? null,
      phone: parsed.data.phone ?? null,
      email: parsed.data.email ?? null,
      address: parsed.data.address ?? null,
      gstin: parsed.data.gstin ?? null,
      notes: parsed.data.notes ?? null,
      is_archived: false,
      created_by: user.id,
    })
    .select("id")
    .single();

  if (error || !created) {
    return { status: "error", message: mapProductDbError(error?.message) };
  }

  revalidateCataloguePaths();
  return {
    status: "ok",
    id: created.id,
    message: "Supplier added to directory.",
  };
}

export async function updateSupplierAction(
  supplierId: string,
  rawInput: SupplierFormInput
): Promise<ProductActionResult> {
  if (!UUID_PATTERN.test(supplierId.trim())) {
    return { status: "error", message: "Invalid supplier ID." };
  }

  const parsed = supplierFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Review highlighted supplier details.",
      fieldErrors: zodToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "suppliers:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to update suppliers.",
    };
  }

  const { data: updated, error } = await supabase
    .from("suppliers")
    .update({
      supplier_name: parsed.data.supplierName,
      contact_person: parsed.data.contactPerson ?? null,
      phone: parsed.data.phone ?? null,
      email: parsed.data.email ?? null,
      address: parsed.data.address ?? null,
      gstin: parsed.data.gstin ?? null,
      notes: parsed.data.notes ?? null,
    })
    .eq("company_id", authContext.companyId)
    .eq("id", supplierId.trim())
    .select("id")
    .maybeSingle();

  if (error) {
    return { status: "error", message: mapProductDbError(error.message) };
  }
  if (!updated) {
    return {
      status: "error",
      message: "Supplier was not found in your active workspace.",
    };
  }

  revalidateCataloguePaths();
  return {
    status: "ok",
    id: updated.id,
    message: "Supplier updated.",
  };
}

export async function archiveSupplierAction(
  supplierId: string,
  archive: boolean
): Promise<ProductActionResult> {
  if (!UUID_PATTERN.test(supplierId.trim())) {
    return { status: "error", message: "Invalid supplier ID." };
  }

  const ctx = await getAuthenticatedProductContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "suppliers:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied to archive suppliers.",
    };
  }

  const { data: updated, error } = await supabase
    .from("suppliers")
    .update({
      is_archived: archive,
    })
    .eq("company_id", authContext.companyId)
    .eq("id", supplierId.trim())
    .select("id")
    .maybeSingle();

  if (error) {
    return { status: "error", message: mapProductDbError(error.message) };
  }
  if (!updated) {
    return {
      status: "error",
      message: "Supplier was not found in your active workspace.",
    };
  }

  revalidateCataloguePaths();
  return {
    status: "ok",
    id: updated.id,
    message: archive
      ? "Supplier archived."
      : "Supplier restored to active directory.",
  };
}
