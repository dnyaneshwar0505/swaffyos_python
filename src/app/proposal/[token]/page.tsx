import type { Metadata } from "next";
import { headers } from "next/headers";
import { PublicProposalClient } from "@/components/quotations/PublicProposalClient";
import { isPublicProposalSharingConfigured } from "@/lib/env/server";
import {
  loadPublicProposalByRawToken,
  type PublicProposalLoadResult,
} from "@/lib/quotations/publicProposal";
import { extractClientIpFromHeaders, hashClientIp } from "@/lib/quotations/sharing";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Solar Proposal | SWAFFY SOLAR OS",
  description: "Customer solar quotation review and response portal.",
  referrer: "no-referrer",
  robots: {
    index: false,
    follow: false,
  },
};

interface PublicProposalPageProps {
  params: Promise<{ token: string }>;
}

export default async function PublicProposalPage({
  params,
}: PublicProposalPageProps) {
  const { token } = await params;
  const reqHeaders = await headers();
  let proposal: PublicProposalLoadResult;

  if (!isPublicProposalSharingConfigured()) {
    proposal = {
      accessState: "unavailable",
      message: "Proposal sharing is not configured on this environment.",
    };
  } else {
    const ipHash = hashClientIp(extractClientIpFromHeaders(reqHeaders));
    const userAgent = reqHeaders.get("user-agent");
    proposal = await loadPublicProposalByRawToken({
      rawToken: token,
      ipHash,
      userAgent,
      recordViewEvent: true,
    });
  }

  if (proposal.accessState !== "active") {
    const titleByState: Record<typeof proposal.accessState, string> = {
      not_found: "Proposal Link Unavailable",
      revoked: "Proposal Link Revoked",
      expired: "Proposal Link Expired",
      superseded: "Newer Revision Available",
      unavailable: "Proposal Unavailable",
      rate_limited: "Please Wait a Moment",
    };

    return (
      <main className="min-h-screen bg-slate-50 px-4 py-16 flex items-center justify-center">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs space-y-3">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-amber-100 text-amber-800 text-sm font-bold">
            SS
          </div>
          <h1 className="text-lg font-semibold text-slate-900">
            {titleByState[proposal.accessState]}
          </h1>
          <p className="text-sm text-slate-600">{proposal.message}</p>
        </div>
      </main>
    );
  }

  return <PublicProposalClient token={token} proposal={proposal} />;
}
