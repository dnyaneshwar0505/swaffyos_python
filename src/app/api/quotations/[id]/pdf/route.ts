import { NextResponse } from "next/server";
import { AuthorizationError } from "@/lib/permissions/guards";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { downloadAuthorizedQuotationPdf } from "@/lib/quotations/pdf/storage";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

interface PdfRouteContext {
  params: Promise<{ id: string }>;
}

const SECURITY_JSON_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

export async function GET(request: Request, context: PdfRouteContext) {
  const { id } = await context.params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error: authErr,
  } = await supabase.auth.getUser();

  if (authErr || !user) {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401, headers: SECURITY_JSON_HEADERS }
    );
  }

  const moduleContext = await getActiveModuleContext(user);
  if (moduleContext.status !== "ready") {
    return NextResponse.json(
      { error: "Active company workspace membership is required." },
      { status: 403, headers: SECURITY_JSON_HEADERS }
    );
  }

  const url = new URL(request.url);
  const documentId = url.searchParams.get("documentId");
  const forceDownload = url.searchParams.get("download") === "1";

  try {
    const result = await downloadAuthorizedQuotationPdf({
      authContext: moduleContext.authContext,
      quotationId: id,
      documentId,
    });

    if (result.status === "not_found") {
      return NextResponse.json(
        { error: result.message },
        { status: 404, headers: SECURITY_JSON_HEADERS }
      );
    }

    if (result.status === "forbidden") {
      return NextResponse.json(
        { error: result.message },
        { status: 403, headers: SECURITY_JSON_HEADERS }
      );
    }

    if (result.status === "conflict") {
      return NextResponse.json(
        { error: result.message },
        { status: 409, headers: SECURITY_JSON_HEADERS }
      );
    }

    if (result.status !== "ok") {
      return NextResponse.json(
        { error: result.message },
        { status: 500, headers: SECURITY_JSON_HEADERS }
      );
    }

    const disposition = forceDownload ? "attachment" : "inline";

    return new NextResponse(new Uint8Array(result.buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${disposition}; filename="${result.filename}"`,
        "Content-Length": String(result.buffer.byteLength),
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  } catch (err) {
    if (err instanceof AuthorizationError) {
      return NextResponse.json(
        { error: err.message },
        { status: 403, headers: SECURITY_JSON_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "Could not download quotation PDF right now." },
      { status: 500, headers: SECURITY_JSON_HEADERS }
    );
  }
}
