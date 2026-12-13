import { NextResponse } from "next/server";
import { isPublicProposalSharingConfigured } from "@/lib/env/server";
import {
  consumePublicResponseRateLimit,
  readBoundedJsonBody,
  submitPublicProposalResponse,
} from "@/lib/quotations/publicProposal";
import { extractClientIpFromHeaders, hashClientIp } from "@/lib/quotations/sharing";

export const runtime = "nodejs";

interface PublicProposalRespondRouteContext {
  params: Promise<{ token: string }>;
}

const SECURITY_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

export async function POST(
  request: Request,
  context: PublicProposalRespondRouteContext
) {
  const { token } = await context.params;
  if (!isPublicProposalSharingConfigured()) {
    return NextResponse.json(
      { error: "Proposal response service is unavailable right now." },
      { status: 503, headers: SECURITY_HEADERS }
    );
  }

  const ipHash = hashClientIp(extractClientIpFromHeaders(request.headers));
  const userAgent = request.headers.get("user-agent");

  try {
    // 1. Enforce rate limiting BEFORE reading/parsing any request body.
    const rateCheck = await consumePublicResponseRateLimit({
      rawToken: token,
      ipHash,
    });

    if (!rateCheck.allowed) {
      if (rateCheck.status === "rate_limited") {
        return NextResponse.json(
          { error: rateCheck.message },
          {
            status: 429,
            headers: {
              ...SECURITY_HEADERS,
              "Retry-After": "60",
            },
          }
        );
      }
      return NextResponse.json(
        { error: rateCheck.message },
        {
          status: rateCheck.status === "forbidden" ? 403 : 503,
          headers: SECURITY_HEADERS,
        }
      );
    }

    // 2. Enforce Content-Type: application/json and 16 KB bounded stream read.
    const bodyResult = await readBoundedJsonBody(request);
    if (!bodyResult.ok) {
      return NextResponse.json(
        { error: bodyResult.error },
        { status: bodyResult.status, headers: SECURITY_HEADERS }
      );
    }

    // 3. Validate and commit once (`skipRateLimit: true` avoids double-counting).
    const result = await submitPublicProposalResponse({
      rawToken: token,
      rawBody: bodyResult.data,
      ipHash,
      userAgent,
      skipRateLimit: true,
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

    if (result.status === "validation_error") {
      return NextResponse.json(
        {
          error: result.message,
          fieldErrors: result.fieldErrors ?? {},
        },
        { status: 400, headers: SECURITY_HEADERS }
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

    return NextResponse.json(
      {
        status: "ok",
        alreadyApplied: result.alreadyApplied,
        responseType: result.responseType,
        quotationStatus: result.quotationStatus,
        recordedAt: result.recordedAt,
        message: result.message,
      },
      { status: 200, headers: SECURITY_HEADERS }
    );
  } catch {
    return NextResponse.json(
      { error: "Could not submit your response right now." },
      { status: 500, headers: SECURITY_HEADERS }
    );
  }
}
