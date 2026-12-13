import { NextResponse } from "next/server";
import { isPublicProposalSharingConfigured } from "@/lib/env/server";
import { downloadPublicProposalPdf } from "@/lib/quotations/publicProposal";
import { extractClientIpFromHeaders, hashClientIp } from "@/lib/quotations/sharing";

export const runtime = "nodejs";

interface PublicProposalPdfRouteContext {
  params: Promise<{ token: string }>;
}

const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

export async function GET(
  request: Request,
  context: PublicProposalPdfRouteContext
) {
  const { token } = await context.params;
  if (!isPublicProposalSharingConfigured()) {
    return NextResponse.json(
      { error: "Proposal PDF service is unavailable right now." },
      { status: 503, headers: SECURITY_HEADERS }
    );
  }

  const ipHash = hashClientIp(extractClientIpFromHeaders(request.headers));
  const userAgent = request.headers.get("user-agent");
  const url = new URL(request.url);
  const forceDownload = url.searchParams.get("download") === "1";

  try {
    const result = await downloadPublicProposalPdf({
      rawToken: token,
      ipHash,
      userAgent,
    });

    if (result.status === "rate_limited") {
      return NextResponse.json(
        { error: result.message },
        {
          status: 429,
          headers: {
            ...SECURITY_HEADERS,
            "Retry-After": "60",
          },
        }
      );
    }

    if (result.status === "not_found") {
      return NextResponse.json(
        { error: result.message },
        { status: 404, headers: SECURITY_HEADERS }
      );
    }

    if (result.status === "forbidden") {
      return NextResponse.json(
        { error: result.message },
        { status: 403, headers: SECURITY_HEADERS }
      );
    }

    if (result.status === "conflict") {
      return NextResponse.json(
        { error: result.message },
        { status: 409, headers: SECURITY_HEADERS }
      );
    }

    if (result.status !== "ok") {
      return NextResponse.json(
        { error: result.message },
        { status: 500, headers: SECURITY_HEADERS }
      );
    }

    const disposition = forceDownload ? "attachment" : "inline";
    return new NextResponse(new Uint8Array(result.buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${disposition}; filename="${result.filename}"`,
        "Content-Length": String(result.buffer.byteLength),
        ...SECURITY_HEADERS,
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Could not load proposal PDF right now." },
      { status: 500, headers: SECURITY_HEADERS }
    );
  }
}
