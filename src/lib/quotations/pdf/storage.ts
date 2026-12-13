import "server-only";
import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  requireActiveWorkspacePermission,
  requireAnyActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import { renderOfficialQuotationPdfBuffer } from "@/lib/quotations/pdf/render";
import {
  buildOfficialPdfSnapshotPayload,
  computeCanonicalPdfSnapshotHash,
  computeSha256Hex,
  isEligibleForOfficialPdf,
} from "@/lib/quotations/pdf/snapshot";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { QUOTATION_UUID_PATTERN } from "@/schemas/quotations";
import type { Database, Tables } from "@/types/database";

export const QUOTATION_PDF_BUCKET = "quotation-pdfs" as const;
export const MAX_QUOTATION_PDF_BYTES = 10 * 1024 * 1024; // 10 MB

export interface QuotationPdfDocumentView {
  id: string;
  revisionNumber: number;
  snapshotHash: string;
  pdfSha256: string;
  templateVersion: string;
  fileSizeBytes: number;
  isCurrent: boolean;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
}

export type GenerateOfficialPdfResult =
  | {
      status: "ok";
      alreadyApplied: boolean;
      document: QuotationPdfDocumentView;
      message: string;
    }
  | {
      status: "error";
      message: string;
      cleanupFailed?: boolean;
    };

export type DownloadAuthorizedPdfResult =
  | {
      status: "ok";
      buffer: Buffer;
      filename: string;
      pdfSha256: string;
      document: QuotationPdfDocumentView;
    }
  | {
      status: "not_found" | "forbidden" | "conflict" | "error";
      message: string;
    };

export function toQuotationPdfDocumentView(
  row: Tables<"quotation_pdf_documents">,
  createdByName: string | null = null
): QuotationPdfDocumentView {
  // Never return `storage_path` or `storage_bucket` to clients.
  return {
    id: row.id,
    revisionNumber: row.revision_number,
    snapshotHash: row.snapshot_hash,
    pdfSha256: row.pdf_sha256,
    templateVersion: row.template_version,
    fileSizeBytes: row.file_size_bytes,
    isCurrent: row.is_current,
    createdBy: row.created_by,
    createdByName,
    createdAt: row.created_at,
  };
}

export function buildSafePdfDownloadFilename(
  quotationNumber: string,
  revisionNumber: number
): string {
  const cleaned = quotationNumber
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = cleaned.length > 0 ? cleaned : "Quotation";
  const revSuffix =
    base.toUpperCase().endsWith(`-R${revisionNumber}`) || revisionNumber <= 1
      ? ""
      : `-R${revisionNumber}`;
  return `${base}${revSuffix}.pdf`;
}

export interface PdfStoragePipelineDeps {
  serverClient?: SupabaseClient<Database>;
  adminClient?: SupabaseClient<Database>;
  renderPdf?: typeof renderOfficialQuotationPdfBuffer;
  generateDocumentId?: () => string;
}

async function resolveSingleProfileName(
  supabase: SupabaseClient<Database>,
  userId: string | null
): Promise<string | null> {
  if (!userId) return null;
  const { data } = await supabase
    .from("profiles")
    .select("full_name, email")
    .eq("id", userId)
    .maybeSingle();

  if (!data) return null;
  return data.full_name?.trim() || data.email?.split("@")[0] || "Team member";
}

interface AtomicRecordPdfResult {
  already_applied: boolean;
  document: Tables<"quotation_pdf_documents">;
  response_message: string;
}

function parseAtomicRecordPdfResult(raw: unknown): AtomicRecordPdfResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const doc = obj.document;
  if (
    !doc ||
    typeof doc !== "object" ||
    Array.isArray(doc) ||
    typeof (doc as Record<string, unknown>).id !== "string" ||
    typeof (doc as Record<string, unknown>).snapshot_hash !== "string" ||
    typeof (doc as Record<string, unknown>).pdf_sha256 !== "string"
  ) {
    return null;
  }

  return {
    already_applied: Boolean(obj.already_applied),
    document: doc as Tables<"quotation_pdf_documents">,
    response_message:
      typeof obj.response_message === "string" && obj.response_message.length > 0
        ? obj.response_message
        : "Official quotation PDF recorded.",
  };
}

/**
 * Generates an official immutable PDF strictly from frozen quotation records,
 * uploads it to the private `quotation-pdfs` Storage bucket under an opaque
 * `{company_id}/{pdf_document_id}.pdf` path, and atomically persists PDF
 * metadata, `quotation_pdf_generated` lead activity, and `generate_pdf`
 * idempotency inside `public.record_quotation_pdf_document_atomic`.
 *
 * NOTE: Object Storage upload and PostgreSQL transaction execution span
 * separate systems without distributed 2PC; failed or superseded uploads are
 * reconciled via compensating `storage.remove` + structured orphan logging.
 */
export async function generateAndStoreOfficialQuotationPdf(params: {
  authContext: WorkspaceAuthorizationContext;
  quotationId: string;
  submissionToken?: string | null;
  deps?: PdfStoragePipelineDeps;
}): Promise<GenerateOfficialPdfResult> {
  const { authContext, quotationId, submissionToken, deps } = params;

  requireActiveWorkspacePermission(authContext, "quotations:send");

  const cleanQuotationId = quotationId.trim();
  if (!QUOTATION_UUID_PATTERN.test(cleanQuotationId)) {
    return { status: "error", message: "Invalid quotation ID." };
  }

  const supabase = deps?.serverClient ?? (await createSupabaseServerClient());
  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const renderPdf = deps?.renderPdf ?? renderOfficialQuotationPdfBuffer;
  const generateId = deps?.generateDocumentId ?? (() => crypto.randomUUID());

  const { data: quoteData, error: quoteErr } = await supabase
    .from("quotations")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("id", cleanQuotationId)
    .maybeSingle();

  if (quoteErr) {
    return {
      status: "error",
      message: mapQuotationDbError(quoteErr.message, quoteErr.code),
    };
  }
  if (!quoteData) {
    return {
      status: "error",
      message:
        "Quotation was not found in your active workspace or you do not have access.",
    };
  }

  const quotation = quoteData as Tables<"quotations">;
  if (!isEligibleForOfficialPdf(quotation.status)) {
    return {
      status: "error",
      message:
        "Official PDFs can only be generated after quotation approval (draft and in-review quotations are excluded).",
    };
  }

  const [itemsRes, chargesRes] = await Promise.all([
    supabase
      .from("quotation_line_items")
      .select("*")
      .eq("company_id", authContext.companyId)
      .eq("quotation_id", quotation.id)
      .order("display_order", { ascending: true })
      .order("id", { ascending: true }),
    supabase
      .from("quotation_custom_charges")
      .select("*")
      .eq("company_id", authContext.companyId)
      .eq("quotation_id", quotation.id)
      .order("display_order", { ascending: true })
      .order("id", { ascending: true }),
  ]);

  if (itemsRes.error) {
    return {
      status: "error",
      message: mapQuotationDbError(itemsRes.error.message, itemsRes.error.code),
    };
  }
  if (chargesRes.error) {
    return {
      status: "error",
      message: mapQuotationDbError(chargesRes.error.message, chargesRes.error.code),
    };
  }

  const lineItems = (itemsRes.data ?? []) as Tables<"quotation_line_items">[];
  const customCharges = (chargesRes.data ??
    []) as Tables<"quotation_custom_charges">[];

  let snapshot;
  try {
    snapshot = buildOfficialPdfSnapshotPayload({
      quotation,
      lineItems,
      customCharges,
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error
          ? err.message
          : "Quotation snapshot validation failed before PDF generation.",
    };
  }

  const snapshotHash = computeCanonicalPdfSnapshotHash(snapshot);

  // Verify idempotency token against actor, action, quotation, and snapshot BEFORE rendering/uploading.
  if (submissionToken) {
    const { data: existingIdemp, error: idempLookupErr } = await supabase
      .from("quotation_action_idempotency")
      .select("actor_user_id, action_name, quotation_id, resource_id, response_message")
      .eq("company_id", authContext.companyId)
      .eq("submission_token", submissionToken)
      .maybeSingle();

    if (idempLookupErr) {
      return {
        status: "error",
        message: mapQuotationDbError(idempLookupErr.message, idempLookupErr.code),
      };
    }

    if (existingIdemp) {
      if (
        existingIdemp.actor_user_id &&
        existingIdemp.actor_user_id !== authContext.userId
      ) {
        return {
          status: "error",
          message:
            "This submission token belongs to another user and cannot be replayed.",
        };
      }

      if (
        existingIdemp.action_name &&
        existingIdemp.action_name !== "generate_pdf"
      ) {
        return {
          status: "error",
          message:
            "This submission token was already used for another quotation operation. Please retry with a fresh request.",
        };
      }

      if (existingIdemp.quotation_id !== cleanQuotationId) {
        return {
          status: "error",
          message:
            "This submission token was already used for another quotation. Please retry with a fresh request.",
        };
      }

      const { data: cachedDoc } = await supabase
        .from("quotation_pdf_documents")
        .select("*")
        .eq("company_id", authContext.companyId)
        .eq("quotation_id", cleanQuotationId)
        .eq("id", existingIdemp.resource_id)
        .maybeSingle();

      const docRow = cachedDoc as Tables<"quotation_pdf_documents"> | null;
      if (!docRow || docRow.snapshot_hash !== snapshotHash) {
        return {
          status: "error",
          message:
            "This PDF generation request token was already used for an earlier quotation snapshot. Please refresh and retry.",
        };
      }

      const actorName = await resolveSingleProfileName(
        supabase,
        docRow.created_by
      );
      return {
        status: "ok",
        alreadyApplied: true,
        document: toQuotationPdfDocumentView(docRow, actorName),
        message:
          existingIdemp.response_message ||
          "Official PDF was already generated for this request.",
      };
    }
  }

  const { data: existingForHash, error: existingErr } = await supabase
    .from("quotation_pdf_documents")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("quotation_id", quotation.id)
    .eq("snapshot_hash", snapshotHash)
    .maybeSingle();

  if (existingErr) {
    return {
      status: "error",
      message: mapQuotationDbError(existingErr.message, existingErr.code),
    };
  }

  if (existingForHash) {
    const existingRow = existingForHash as Tables<"quotation_pdf_documents">;
    const actorName = await resolveSingleProfileName(
      supabase,
      existingRow.created_by
    );
    return {
      status: "ok",
      alreadyApplied: true,
      document: toQuotationPdfDocumentView(existingRow, actorName),
      message: existingRow.is_current
        ? "Official PDF is already up to date for this quotation snapshot."
        : "An official PDF already exists for this quotation snapshot.",
    };
  }

  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await renderPdf(snapshot, { resolveRemoteLogo: true });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error
          ? err.message
          : "Failed to render quotation PDF document.",
    };
  }

  const fileSizeBytes = pdfBuffer.byteLength;
  if (fileSizeBytes <= 0 || fileSizeBytes > MAX_QUOTATION_PDF_BYTES) {
    return {
      status: "error",
      message:
        fileSizeBytes > MAX_QUOTATION_PDF_BYTES
          ? "Generated quotation PDF exceeds the 10 MB storage limit."
          : "Generated quotation PDF buffer is empty.",
    };
  }

  const pdfSha256 = computeSha256Hex(pdfBuffer);
  const pdfDocumentId = generateId();
  if (!QUOTATION_UUID_PATTERN.test(pdfDocumentId)) {
    return {
      status: "error",
      message: "Generated PDF document identifier is invalid.",
    };
  }

  const storagePath = `${authContext.companyId}/${pdfDocumentId}.pdf`;

  const { error: uploadErr } = await adminClient.storage
    .from(QUOTATION_PDF_BUCKET)
    .upload(storagePath, pdfBuffer, {
      contentType: "application/pdf",
      upsert: false,
      cacheControl: "31536000",
    });

  if (uploadErr) {
    return {
      status: "error",
      message:
        "Could not upload generated PDF to private storage. No PDF record was saved.",
    };
  }

  const { data: rpcRaw, error: rpcErr } = await adminClient.rpc(
    "record_quotation_pdf_document_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_actor_user_id: authContext.userId,
      p_document_id: pdfDocumentId,
      p_revision_number: quotation.revision_number,
      p_expected_status: quotation.status,
      p_expected_updated_at: quotation.updated_at,
      p_snapshot_hash: snapshotHash,
      p_pdf_sha256: pdfSha256,
      p_template_version: snapshot.templateVersion,
      p_file_size_bytes: fileSizeBytes,
      p_submission_token: submissionToken ?? null,
    }
  );

  const rpcParsed = !rpcErr ? parseAtomicRecordPdfResult(rpcRaw) : null;

  if (rpcErr || !rpcParsed) {
    const { error: cleanupErr } = await adminClient.storage
      .from(QUOTATION_PDF_BUCKET)
      .remove([storagePath]);

    if (rpcErr?.code === "23505") {
      if (cleanupErr) {
        console.error("[quotation-pdf-duplicate-cleanup-failed]", {
          companyId: authContext.companyId,
          quotationId: quotation.id,
          pdfDocumentId,
          storagePath,
          cleanupError: cleanupErr.message,
        });
      }

      const { data: winnerDoc } = await supabase
        .from("quotation_pdf_documents")
        .select("*")
        .eq("company_id", authContext.companyId)
        .eq("quotation_id", quotation.id)
        .eq("snapshot_hash", snapshotHash)
        .maybeSingle();

      if (winnerDoc) {
        const winnerRow = winnerDoc as Tables<"quotation_pdf_documents">;
        const actorName = await resolveSingleProfileName(
          supabase,
          winnerRow.created_by
        );
        return {
          status: "ok",
          alreadyApplied: true,
          document: toQuotationPdfDocumentView(winnerRow, actorName),
          message: "Official PDF was already generated concurrently.",
        };
      }
    }

    if (cleanupErr) {
      console.error("[quotation-pdf-orphan-storage]", {
        companyId: authContext.companyId,
        quotationId: quotation.id,
        pdfDocumentId,
        storagePath,
        insertError: rpcErr?.message ?? "Unexpected RPC persistence response",
        cleanupError: cleanupErr.message,
      });
      return {
        status: "error",
        cleanupFailed: true,
        message:
          "Failed to persist PDF metadata, activity log, or idempotency record and failed to remove the temporary storage object. Diagnostic details were logged for administrator recovery.",
      };
    }

    return {
      status: "error",
      cleanupFailed: false,
      message: rpcErr
        ? mapQuotationDbError(rpcErr.message, rpcErr.code)
        : "Unexpected persistence response while recording official PDF.",
    };
  }

  if (rpcParsed.already_applied) {
    // Losing concurrent/idempotent race never retains its redundant Storage upload.
    const { error: cleanupErr } = await adminClient.storage
      .from(QUOTATION_PDF_BUCKET)
      .remove([storagePath]);

    if (cleanupErr) {
      console.error("[quotation-pdf-duplicate-cleanup-failed]", {
        companyId: authContext.companyId,
        quotationId: quotation.id,
        pdfDocumentId,
        storagePath,
        cleanupError: cleanupErr.message,
      });
    }
  }

  const actorName = await resolveSingleProfileName(
    supabase,
    rpcParsed.document.created_by
  );

  return {
    status: "ok",
    alreadyApplied: rpcParsed.already_applied,
    document: toQuotationPdfDocumentView(rpcParsed.document, actorName),
    message: rpcParsed.response_message,
  };
}

/**
 * Resolves a quotation PDF strictly through tenant-scoped RLS (`quotations`,
 * `quotation_line_items`, `quotation_custom_charges`, and
 * `quotation_pdf_documents`), verifies quotation eligibility and current
 * snapshot currency for default downloads, downloads bytes server-side, and
 * verifies SHA-256 integrity before streaming to the authorized user.
 */
export async function downloadAuthorizedQuotationPdf(params: {
  authContext: WorkspaceAuthorizationContext;
  quotationId: string;
  documentId?: string | null;
  deps?: Pick<PdfStoragePipelineDeps, "serverClient" | "adminClient">;
}): Promise<DownloadAuthorizedPdfResult> {
  const { authContext, quotationId, documentId, deps } = params;

  requireAnyActiveWorkspacePermission(authContext, [
    "quotations:read_all",
    "quotations:read_assigned",
  ]);

  const cleanQuotationId = quotationId.trim();
  if (!QUOTATION_UUID_PATTERN.test(cleanQuotationId)) {
    return { status: "not_found", message: "Invalid quotation ID." };
  }

  const cleanDocId = documentId?.trim() || null;
  if (cleanDocId && !QUOTATION_UUID_PATTERN.test(cleanDocId)) {
    return { status: "not_found", message: "Invalid PDF document ID." };
  }

  const supabase = deps?.serverClient ?? (await createSupabaseServerClient());
  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();

  const { data: quoteData, error: quoteErr } = await supabase
    .from("quotations")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("id", cleanQuotationId)
    .maybeSingle();

  if (quoteErr) {
    return {
      status: "error",
      message: mapQuotationDbError(quoteErr.message, quoteErr.code),
    };
  }
  if (!quoteData) {
    return {
      status: "not_found",
      message: "Quotation not found or access denied.",
    };
  }

  const quoteRow = quoteData as Tables<"quotations">;
  if (!isEligibleForOfficialPdf(quoteRow.status)) {
    return {
      status: "forbidden",
      message:
        "Official quotation PDFs are only available once a quotation is approved.",
    };
  }

  let docQuery = supabase
    .from("quotation_pdf_documents")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("quotation_id", cleanQuotationId);

  if (cleanDocId) {
    docQuery = docQuery.eq("id", cleanDocId);
  } else {
    docQuery = docQuery.eq("is_current", true);
  }

  const { data: docData, error: docErr } = await docQuery.maybeSingle();

  if (docErr) {
    return {
      status: "error",
      message: mapQuotationDbError(docErr.message, docErr.code),
    };
  }
  if (!docData) {
    return {
      status: "not_found",
      message: "No official PDF document was found for this quotation.",
    };
  }

  const doc = docData as Tables<"quotation_pdf_documents">;

  // Default (current) downloads require the stored PDF snapshot_hash to match
  // the current quotation's canonical snapshot so superseded/status-changed
  // quotations can never silently serve a stale PDF as current.
  if (!cleanDocId) {
    const [itemsRes, chargesRes] = await Promise.all([
      supabase
        .from("quotation_line_items")
        .select("*")
        .eq("company_id", authContext.companyId)
        .eq("quotation_id", cleanQuotationId)
        .order("display_order", { ascending: true })
        .order("id", { ascending: true }),
      supabase
        .from("quotation_custom_charges")
        .select("*")
        .eq("company_id", authContext.companyId)
        .eq("quotation_id", cleanQuotationId)
        .order("display_order", { ascending: true })
        .order("id", { ascending: true }),
    ]);

    if (itemsRes.error) {
      return {
        status: "error",
        message: mapQuotationDbError(itemsRes.error.message, itemsRes.error.code),
      };
    }
    if (chargesRes.error) {
      return {
        status: "error",
        message: mapQuotationDbError(chargesRes.error.message, chargesRes.error.code),
      };
    }

    let expectedHash: string;
    try {
      const currentSnapshot = buildOfficialPdfSnapshotPayload({
        quotation: quoteRow,
        lineItems: (itemsRes.data ?? []) as Tables<"quotation_line_items">[],
        customCharges: (chargesRes.data ??
          []) as Tables<"quotation_custom_charges">[],
      });
      expectedHash = computeCanonicalPdfSnapshotHash(currentSnapshot);
    } catch (err) {
      return {
        status: "conflict",
        message:
          err instanceof Error
            ? err.message
            : "Quotation snapshot could not be verified for PDF download.",
      };
    }

    if (doc.snapshot_hash !== expectedHash) {
      return {
        status: "conflict",
        message:
          "The current official PDF is out of date for this quotation's status or snapshot. Please regenerate the official PDF.",
      };
    }
  }

  const expectedPrefix = `${authContext.companyId}/`;
  if (
    doc.storage_bucket !== QUOTATION_PDF_BUCKET ||
    !doc.storage_path.startsWith(expectedPrefix)
  ) {
    return {
      status: "forbidden",
      message: "PDF storage path failed tenant validation.",
    };
  }

  const { data: blobData, error: dlErr } = await adminClient.storage
    .from(doc.storage_bucket)
    .download(doc.storage_path);

  if (dlErr || !blobData) {
    return {
      status: "error",
      message: "Could not retrieve PDF file from private storage.",
    };
  }

  const arrayBuffer = await blobData.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  if (buffer.byteLength === 0) {
    return {
      status: "error",
      message: "Downloaded PDF file is empty.",
    };
  }

  const actualSha256 = computeSha256Hex(buffer);
  if (actualSha256 !== doc.pdf_sha256) {
    console.error("[quotation-pdf-hash-mismatch]", {
      companyId: authContext.companyId,
      quotationId: cleanQuotationId,
      pdfDocumentId: doc.id,
      expectedSha256: doc.pdf_sha256,
      actualSha256,
    });
    return {
      status: "error",
      message: "PDF integrity check failed (hash mismatch).",
    };
  }

  const actorName = await resolveSingleProfileName(supabase, doc.created_by);

  return {
    status: "ok",
    buffer,
    filename: buildSafePdfDownloadFilename(
      quoteRow.quotation_number,
      doc.revision_number
    ),
    pdfSha256: actualSha256,
    document: toQuotationPdfDocumentView(doc, actorName),
  };
}
