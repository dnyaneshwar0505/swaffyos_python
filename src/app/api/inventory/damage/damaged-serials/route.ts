import { NextResponse } from "next/server";
import { listWarehouseProductDamagedSerials } from "@/lib/inventory/damageQueries";
import { warehouseProductPairFilterSchema } from "@/lib/inventory/transferDamageFilters";
import { getActiveModuleContext } from "@/lib/leads/queries";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

const ALLOWED_QUERY_KEYS = new Set(["warehouseId", "companyProductId"]);

export async function GET(request: Request) {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { error: "Authentication required." },
        { status: 401, headers: SECURITY_HEADERS }
      );
    }

    const moduleContext = await getActiveModuleContext(user);
    if (moduleContext.status !== "ready") {
      return NextResponse.json(
        { error: "Active company workspace membership is required." },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    requireActiveWorkspacePermission(
      moduleContext.authContext,
      "inventory:read_balances"
    );
    requireActiveWorkspacePermission(
      moduleContext.authContext,
      "inventory:manage_damage"
    );

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return NextResponse.json(
        { error: "Malformed request URL." },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }

    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_QUERY_KEYS.has(key)) {
        return NextResponse.json(
          { error: "Unsupported query parameter supplied." },
          { status: 400, headers: SECURITY_HEADERS }
        );
      }
    }

    const warehouseIds = url.searchParams.getAll("warehouseId");
    const productIds = url.searchParams.getAll("companyProductId");
    if (warehouseIds.length > 1 || productIds.length > 1) {
      return NextResponse.json(
        { error: "Duplicate query parameters are not permitted." },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }

    const parsedPair = warehouseProductPairFilterSchema.safeParse({
      warehouseId: warehouseIds[0] ?? "",
      companyProductId: productIds[0] ?? "",
    });
    if (!parsedPair.success) {
      return NextResponse.json(
        {
          error:
            parsedPair.error.issues[0]?.message ??
            "Valid warehouse ID and product ID are required.",
        },
        { status: 400, headers: SECURITY_HEADERS }
      );
    }

    const result = await listWarehouseProductDamagedSerials(
      moduleContext.authContext,
      parsedPair.data
    );

    if (result.schemaPending) {
      return NextResponse.json(
        {
          ok: false,
          schemaPending: true,
          error:
            "Inventory damage tables are not deployed yet. Apply migrations 0018–0021 first.",
          items: [],
        },
        { status: 503, headers: SECURITY_HEADERS }
      );
    }

    if (!result.ok) {
      const isNotFound =
        typeof result.error === "string" &&
        result.error.toLowerCase().includes("not found");
      if (isNotFound) {
        return NextResponse.json(
          {
            ok: false,
            schemaPending: false,
            error: result.error,
            items: [],
          },
          { status: 404, headers: SECURITY_HEADERS }
        );
      }

      return NextResponse.json(
        { error: "Could not load damaged serial numbers." },
        { status: 500, headers: SECURITY_HEADERS }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        schemaPending: false,
        error: null,
        items: result.items.map((item) => ({
          id: item.id,
          serialNumber: item.serialNumber,
          status: item.status,
          notes: item.notes,
          isReservedByPendingRequest: item.isReservedByPendingRequest,
          pendingRequestId: item.pendingRequestId,
        })),
      },
      { status: 200, headers: SECURITY_HEADERS }
    );
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return NextResponse.json(
        { error: "You do not have permission to access damage serial records." },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Could not load damaged serial numbers." },
      { status: 500, headers: SECURITY_HEADERS }
    );
  }
}
