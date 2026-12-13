import "server-only";

import { hasPermission } from "@/lib/permissions";
import {
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  computeConfidentialCostMetrics,
  computePublicPricingSummary,
  type ConfidentialCostMetrics,
  type PublicPricingSummary,
} from "@/lib/products/pricing";
import type {
  ProductCategory,
  ProductSegmentCompatibility,
  Tables,
} from "@/types/database";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSchemaMissingError(message: string | undefined): boolean {
  if (!message) {
    return false;
  }
  const normalized = message.toLowerCase();
  return (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache") ||
    normalized.includes("relation")
  );
}

export interface ProductListFilters {
  query?: string;
  category?: ProductCategory | "all";
  segment?: ProductSegmentCompatibility | "all";
  status?: "active" | "archived" | "all";
}

export interface SupplierListFilters {
  query?: string;
  status?: "active" | "archived" | "all";
}

export interface CompanyProductView {
  product: Tables<"company_products">;
  publicPricing: PublicPricingSummary;
  /**
   * Confidential procurement cost metrics. Strictly `null` whenever caller lacks
   * `products:view_cost` permission or when no cost record exists.
   */
  costMetrics: ConfidentialCostMetrics | null;
  supplierName: string | null;
}

export interface SharedProductView {
  sharedProduct: Tables<"shared_products">;
  existingCompanyProductId: string | null;
}

export interface CompanySupplierView {
  supplier: Tables<"suppliers">;
  linkedProductCount: number;
}

export interface ProductDetailData {
  product: Tables<"company_products">;
  publicPricing: PublicPricingSummary;
  costMetrics: ConfidentialCostMetrics | null;
  linkedSupplier: Tables<"suppliers"> | null;
  sharedSource: Tables<"shared_products"> | null;
  availableSuppliers: Array<{ id: string; supplierName: string; isArchived: boolean }>;
  capabilities: {
    canManageProducts: boolean;
    canViewCost: boolean;
    canManagePricing: boolean;
    canViewSuppliers: boolean;
    isCompanyAdmin: boolean;
  };
}

/**
 * Lists company products strictly scoped to `context.companyId` and PostgreSQL RLS.
 * Only fetches or returns purchase cost / margin metrics when `products:view_cost` is granted.
 */
export async function listCompanyProducts(
  context: WorkspaceAuthorizationContext,
  filters: ProductListFilters = {}
): Promise<{
  products: CompanyProductView[];
  migrationPending: boolean;
  canViewCost: boolean;
  canViewSuppliers: boolean;
  canManageProducts: boolean;
}> {
  requireActiveWorkspacePermission(context, "products:read");

  const canViewCost = hasPermission(context.role, "products:view_cost");
  const canViewSuppliers = hasPermission(context.role, "suppliers:read");
  const canManageProducts = hasPermission(context.role, "products:manage");

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("company_products")
    .select("*")
    .eq("company_id", context.companyId)
    .order("is_archived", { ascending: true })
    .order("updated_at", { ascending: false });

  if (filters.status === "archived") {
    query = query.eq("is_archived", true);
  } else if (filters.status !== "all") {
    query = query.eq("is_archived", false);
  }

  if (filters.category && filters.category !== "all") {
    query = query.eq("category", filters.category);
  }

  if (filters.segment === "residential") {
    query = query.in("segment_compatibility", ["residential", "both"]);
  } else if (filters.segment === "commercial") {
    query = query.in("segment_compatibility", ["commercial", "both"]);
  } else if (filters.segment === "both") {
    query = query.eq("segment_compatibility", "both");
  }

  const { data: rows, error } = await query;
  if (error) {
    return {
      products: [],
      migrationPending: isSchemaMissingError(error.message),
      canViewCost,
      canViewSuppliers,
      canManageProducts,
    };
  }

  const rawRows = (rows ?? []) as Tables<"company_products">[];
  const search = filters.query?.trim().toLowerCase() ?? "";
  const filteredRows = search
    ? rawRows.filter((row) =>
        [row.name, row.sku, row.brand, row.model_number, row.description]
          .filter(Boolean)
          .some((val) => String(val).toLowerCase().includes(search))
      )
    : rawRows;

  const productIds = filteredRows.map((r) => r.id);
  const supplierIds = Array.from(
    new Set(
      filteredRows
        .map((r) => r.preferred_supplier_id)
        .filter((v): v is string => Boolean(v))
    )
  );

  const [costsRes, suppliersRes] = await Promise.all([
    canViewCost && productIds.length > 0
      ? supabase
          .from("company_product_costs")
          .select("*")
          .eq("company_id", context.companyId)
          .in("company_product_id", productIds)
      : Promise.resolve({ data: null, error: null }),
    canViewSuppliers && supplierIds.length > 0
      ? supabase
          .from("suppliers")
          .select("id, supplier_name")
          .eq("company_id", context.companyId)
          .in("id", supplierIds)
      : Promise.resolve({ data: null, error: null }),
  ]);

  const costMap = new Map<string, Tables<"company_product_costs">>();
  if (canViewCost && !costsRes.error && costsRes.data) {
    for (const costRow of costsRes.data as Tables<"company_product_costs">[]) {
      costMap.set(costRow.company_product_id, costRow);
    }
  }

  const supplierNameMap = new Map<string, string>();
  if (canViewSuppliers && !suppliersRes.error && suppliersRes.data) {
    for (const supRow of suppliersRes.data as Array<{
      id: string;
      supplier_name: string;
    }>) {
      supplierNameMap.set(supRow.id, supRow.supplier_name);
    }
  }

  const products: CompanyProductView[] = filteredRows.map((product) => {
    const publicPricing = computePublicPricingSummary({
      currencyCode: product.currency_code,
      sellingPriceInr: Number(product.selling_price_inr),
      gstRatePct: Number(product.gst_rate_pct),
      defaultDiscountPct: Number(product.default_discount_pct),
      minSellingPriceInr:
        product.min_selling_price_inr !== null
          ? Number(product.min_selling_price_inr)
          : null,
    });

    const costRow = canViewCost ? costMap.get(product.id) : undefined;
    const costMetrics = canViewCost
      ? computeConfidentialCostMetrics({
          purchaseCostInr: costRow ? Number(costRow.purchase_cost_inr) : 0,
          sellingPriceInr: publicPricing.sellingPriceInr,
          defaultDiscountPct: publicPricing.defaultDiscountPct,
          internalPricingNotes: costRow?.internal_pricing_notes ?? null,
          lastCostUpdatedAt: costRow?.last_cost_updated_at ?? null,
        })
      : null;

    return {
      product,
      publicPricing,
      costMetrics,
      supplierName:
        canViewSuppliers && product.preferred_supplier_id
          ? (supplierNameMap.get(product.preferred_supplier_id) ?? null)
          : null,
    };
  });

  return {
    products,
    migrationPending: false,
    canViewCost,
    canViewSuppliers,
    canManageProducts,
  };
}

/**
 * Lists centrally managed read-only shared catalogue items alongside a marker
 * indicating whether the active company already added each item.
 */
export async function listSharedCatalogueProducts(
  context: WorkspaceAuthorizationContext,
  filters: Omit<ProductListFilters, "status"> = {}
): Promise<{
  items: SharedProductView[];
  migrationPending: boolean;
}> {
  requireActiveWorkspacePermission(context, "products:read");

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("shared_products")
    .select("*")
    .eq("is_active", true)
    .order("category", { ascending: true })
    .order("name", { ascending: true });

  if (filters.category && filters.category !== "all") {
    query = query.eq("category", filters.category);
  }

  if (filters.segment === "residential") {
    query = query.in("segment_compatibility", ["residential", "both"]);
  } else if (filters.segment === "commercial") {
    query = query.in("segment_compatibility", ["commercial", "both"]);
  } else if (filters.segment === "both") {
    query = query.eq("segment_compatibility", "both");
  }

  const [sharedRes, linkedCompanyRes] = await Promise.all([
    query,
    supabase
      .from("company_products")
      .select("id, shared_product_id")
      .eq("company_id", context.companyId)
      .not("shared_product_id", "is", null),
  ]);

  if (sharedRes.error) {
    return {
      items: [],
      migrationPending: isSchemaMissingError(sharedRes.error.message),
    };
  }

  const linkedMap = new Map<string, string>();
  for (const row of (linkedCompanyRes.data ?? []) as Array<{
    id: string;
    shared_product_id: string | null;
  }>) {
    if (row.shared_product_id) {
      linkedMap.set(row.shared_product_id, row.id);
    }
  }

  const search = filters.query?.trim().toLowerCase() ?? "";
  const rawShared = (sharedRes.data ?? []) as Tables<"shared_products">[];
  const filteredShared = search
    ? rawShared.filter((row) =>
        [
          row.name,
          row.catalog_code,
          row.brand,
          row.model_number,
          row.description,
        ]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(search))
      )
    : rawShared;

  return {
    items: filteredShared.map((sharedProduct) => ({
      sharedProduct,
      existingCompanyProductId: linkedMap.get(sharedProduct.id) ?? null,
    })),
    migrationPending: false,
  };
}

/**
 * Loads full detail for one company product within `context.companyId`.
 * Confidential cost metrics and suppliers are only queried & returned if permitted.
 */
export async function getCompanyProductDetail(
  context: WorkspaceAuthorizationContext,
  productId: string
): Promise<ProductDetailData | null> {
  requireActiveWorkspacePermission(context, "products:read");
  if (!UUID_PATTERN.test(productId.trim())) {
    return null;
  }

  const canManageProducts = hasPermission(context.role, "products:manage");
  const canViewCost = hasPermission(context.role, "products:view_cost");
  const canManagePricing = hasPermission(context.role, "products:manage_pricing");
  const canViewSuppliers = hasPermission(context.role, "suppliers:read");
  const isCompanyAdmin =
    context.role === "owner" || context.role === "company_admin";

  const supabase = await createSupabaseServerClient();
  const { data: product, error } = await supabase
    .from("company_products")
    .select("*")
    .eq("company_id", context.companyId)
    .eq("id", productId.trim())
    .maybeSingle();

  if (error || !product) {
    return null;
  }

  const [costRes, supplierRes, allSuppliersRes, sharedRes] = await Promise.all([
    canViewCost
      ? supabase
          .from("company_product_costs")
          .select("*")
          .eq("company_id", context.companyId)
          .eq("company_product_id", product.id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    canViewSuppliers && product.preferred_supplier_id
      ? supabase
          .from("suppliers")
          .select("*")
          .eq("company_id", context.companyId)
          .eq("id", product.preferred_supplier_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    canManageProducts && canViewSuppliers
      ? supabase
          .from("suppliers")
          .select("id, supplier_name, is_archived")
          .eq("company_id", context.companyId)
          .order("is_archived", { ascending: true })
          .order("supplier_name", { ascending: true })
      : Promise.resolve({ data: null, error: null }),
    product.shared_product_id
      ? supabase
          .from("shared_products")
          .select("*")
          .eq("id", product.shared_product_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  const publicPricing = computePublicPricingSummary({
    currencyCode: product.currency_code,
    sellingPriceInr: Number(product.selling_price_inr),
    gstRatePct: Number(product.gst_rate_pct),
    defaultDiscountPct: Number(product.default_discount_pct),
    minSellingPriceInr:
      product.min_selling_price_inr !== null
        ? Number(product.min_selling_price_inr)
        : null,
  });

  const costRow =
    canViewCost && !costRes.error
      ? (costRes.data as Tables<"company_product_costs"> | null)
      : null;

  const costMetrics = canViewCost
    ? computeConfidentialCostMetrics({
        purchaseCostInr: costRow ? Number(costRow.purchase_cost_inr) : 0,
        sellingPriceInr: publicPricing.sellingPriceInr,
        defaultDiscountPct: publicPricing.defaultDiscountPct,
        internalPricingNotes: costRow?.internal_pricing_notes ?? null,
        lastCostUpdatedAt: costRow?.last_cost_updated_at ?? null,
      })
    : null;

  return {
    product,
    publicPricing,
    costMetrics,
    linkedSupplier:
      canViewSuppliers && !supplierRes.error
        ? (supplierRes.data as Tables<"suppliers"> | null)
        : null,
    sharedSource:
      !sharedRes.error
        ? (sharedRes.data as Tables<"shared_products"> | null)
        : null,
    availableSuppliers:
      !allSuppliersRes.error && allSuppliersRes.data
        ? (
            allSuppliersRes.data as Array<{
              id: string;
              supplier_name: string;
              is_archived: boolean;
            }>
          ).map((s) => ({
            id: s.id,
            supplierName: s.supplier_name,
            isArchived: s.is_archived,
          }))
        : [],
    capabilities: {
      canManageProducts,
      canViewCost,
      canManagePricing,
      canViewSuppliers,
      isCompanyAdmin,
    },
  };
}

/**
 * Lists company suppliers scoped strictly to `context.companyId`.
 */
export async function listCompanySuppliers(
  context: WorkspaceAuthorizationContext,
  filters: SupplierListFilters = {}
): Promise<{
  suppliers: CompanySupplierView[];
  migrationPending: boolean;
  canManageSuppliers: boolean;
}> {
  requireActiveWorkspacePermission(context, "suppliers:read");
  const canManageSuppliers = hasPermission(context.role, "suppliers:manage");

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("suppliers")
    .select("*")
    .eq("company_id", context.companyId)
    .order("is_archived", { ascending: true })
    .order("supplier_name", { ascending: true });

  if (filters.status === "archived") {
    query = query.eq("is_archived", true);
  } else if (filters.status !== "all") {
    query = query.eq("is_archived", false);
  }

  const [suppliersRes, linksRes] = await Promise.all([
    query,
    supabase
      .from("company_products")
      .select("preferred_supplier_id")
      .eq("company_id", context.companyId)
      .not("preferred_supplier_id", "is", null),
  ]);

  if (suppliersRes.error) {
    return {
      suppliers: [],
      migrationPending: isSchemaMissingError(suppliersRes.error.message),
      canManageSuppliers,
    };
  }

  const countMap = new Map<string, number>();
  for (const row of (linksRes.data ?? []) as Array<{
    preferred_supplier_id: string | null;
  }>) {
    if (row.preferred_supplier_id) {
      countMap.set(
        row.preferred_supplier_id,
        (countMap.get(row.preferred_supplier_id) ?? 0) + 1
      );
    }
  }

  const search = filters.query?.trim().toLowerCase() ?? "";
  const rawSuppliers = (suppliersRes.data ?? []) as Tables<"suppliers">[];
  const filteredSuppliers = search
    ? rawSuppliers.filter((sup) =>
        [
          sup.supplier_name,
          sup.contact_person,
          sup.phone,
          sup.email,
          sup.gstin,
          sup.address,
        ]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(search))
      )
    : rawSuppliers;

  return {
    suppliers: filteredSuppliers.map((supplier) => ({
      supplier,
      linkedProductCount: countMap.get(supplier.id) ?? 0,
    })),
    migrationPending: false,
    canManageSuppliers,
  };
}
