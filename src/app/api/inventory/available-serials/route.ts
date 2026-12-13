import { NextResponse } from "next/server";
import { listAvailableSerialsForAdjustmentOut } from "@/lib/inventory/queries";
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

export async function GET(request: Request) {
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

  const url = new URL(request.url);
  const warehouseId = url.searchParams.get("warehouseId") ?? "";
  const companyProductId = url.searchParams.get("companyProductId") ?? "";

  try {
    requireActiveWorkspacePermission(
      moduleContext.authContext,
      "inventory:manage_financial_stock"
    );

    const result = await listAvailableSerialsForAdjustmentOut(
      moduleContext.authContext,
      {
        warehouseId,
        companyProductId,
      }
    );

    return NextResponse.json(result, {
      status: 200,
      headers: SECURITY_HEADERS,
    });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return NextResponse.json(
        { error: err.message },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Could not load available serial numbers." },
      { status: 500, headers: SECURITY_HEADERS }
    );
  }
}
