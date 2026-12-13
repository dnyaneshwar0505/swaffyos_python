/**
 * STAGE 4.2.6.2 TESTS — MIGRATION 0014 SCHEMA INVARIANTS & @react-pdf/renderer SPIKE
 *
 * IMPORTANT SCOPE NOTE:
 * - Database/RLS assertions here are static SQL & TypeScript contract checks
 *   against `supabase/migrations/20261210000014_quotation_pdf_and_sharing.sql`
 *   and `src/types/database.ts`. They do NOT prove PostgreSQL runtime RLS,
 *   triggers, or storage enforcement until migrations 0012–0014 are executed
 *   against a live PostgreSQL / Supabase database.
 * - The PDF spike test executes real Node.js rendering via `@react-pdf/renderer`
 *   using local Noto Sans TTF font assets and verifies valid PDF output and
 *   embedded NotoSans font resources for `₹` rendering.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  PDF_FONT_FAMILY,
  getQuotationPdfFontPaths,
} from "@/lib/quotations/pdf/fonts";
import { renderPdfSpikeBuffer } from "@/lib/quotations/pdf/spike";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import type {
  Database,
  LeadActivityType,
  QuotationCustomerResponseType,
  QuotationShareEventType,
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/types/database";

const MIGRATION_0014 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261210000014_quotation_pdf_and_sharing.sql"
  ),
  "utf8"
);

describe("Stage 4.2.6.2 Migration 0014 schema, isolation, and sharing invariants", () => {
  it("creates all required PDF, sharing, audit, telemetry, and rate-limit tables with least-privilege grants", () => {
    for (const tableName of [
      "public.quotation_pdf_documents",
      "public.quotation_share_links",
      "public.quotation_customer_responses",
      "public.quotation_share_events",
    ]) {
      expect(MIGRATION_0014).toContain(`CREATE TABLE IF NOT EXISTS ${tableName}`);
      expect(MIGRATION_0014).toContain(
        `ALTER TABLE ${tableName} ENABLE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0014).toContain(
        `REVOKE ALL ON ${tableName} FROM PUBLIC, anon, authenticated;`
      );
    }

    expect(MIGRATION_0014).toContain("CREATE TABLE IF NOT EXISTS private.public_rate_limits");
    expect(MIGRATION_0014).toContain(
      "REVOKE ALL ON TABLE private.public_rate_limits FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0014).toContain(
      "REVOKE ALL ON FUNCTION private.check_public_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;"
    );

    // Zero direct client writes on PDF, share link, customer response, and telemetry tables (F-01),
    // and strict column-level SELECT projections omitting token_hash, ip_hash, user_agent, submission_token.
    expect(MIGRATION_0014).toContain("GRANT SELECT ON public.quotation_pdf_documents TO authenticated;");
    expect(MIGRATION_0014).not.toMatch(/GRANT SELECT ON public\.(quotation_share_links|quotation_customer_responses|quotation_share_events) TO authenticated;/);
    expect(MIGRATION_0014).toMatch(/GRANT SELECT \([\s\S]*?\) ON public\.quotation_share_links TO authenticated;/);
    expect(MIGRATION_0014).toMatch(/GRANT SELECT \([\s\S]*?\) ON public\.quotation_customer_responses TO authenticated;/);
    expect(MIGRATION_0014).toMatch(/GRANT SELECT \([\s\S]*?\) ON public\.quotation_share_events TO authenticated;/);
    expect(MIGRATION_0014).not.toMatch(/GRANT[^;]*\b(INSERT|UPDATE|DELETE)\b[^;]*ON\s+public\.quotation_share_links\s+TO\s+(PUBLIC|anon|authenticated)/i);
    expect(MIGRATION_0014).not.toMatch(/CREATE POLICY\s+quotation_share_links_(insert|update)_senders/i);
  });

  it("enforces company-scoped composite foreign keys and ON DELETE RESTRICT retention", () => {
    expect(MIGRATION_0014).toContain(
      "company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT"
    );
    expect(MIGRATION_0014).toContain(
      "FOREIGN KEY (company_id, quotation_id)\n    REFERENCES public.quotations(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0014).toContain(
      "FOREIGN KEY (company_id, share_link_id)\n    REFERENCES public.quotation_share_links(company_id, id)\n    ON DELETE RESTRICT"
    );
  });

  it("stores only SHA-256 token hashes (never raw tokens) and enforces single-active-link + expiry replacement", () => {
    const sqlWithoutComments = MIGRATION_0014.replace(/--.*$/gm, "");
    expect(sqlWithoutComments).toContain("token_hash text NOT NULL");
    expect(sqlWithoutComments).toContain("CHECK (token_hash ~ '^[0-9a-f]{64}$')");
    expect(sqlWithoutComments).not.toMatch(/\b(raw_token|plain_token|share_token)\b/i);
    expect(MIGRATION_0014).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS quotation_share_links_one_active_per_quote_idx\n  ON public.quotation_share_links (company_id, quotation_id)\n  WHERE revoked_at IS NULL;"
    );
    // Expired links auto-close when replaced, cannot be extended after expiry/valid_until,
    // and cannot mutate label or revocation_reason once revoked (F-03, F-04)
    expect(MIGRATION_0014).toContain(
      "Expired link automatically closed on replacement."
    );
    expect(MIGRATION_0014).toContain(
      "Expired share links cannot be extended; issue a new share link instead."
    );
    expect(MIGRATION_0014).toContain(
      "This quotation has passed its validity date and its share link expiry cannot be extended."
    );
    expect(MIGRATION_0014).toContain(
      "Share link expiry cannot exceed the quotation validity date."
    );
    expect(MIGRATION_0014).toContain(
      "Revoked share links are immutable and cannot be reactivated or modified."
    );
    expect(MIGRATION_0014).toContain("OR NEW.label IS DISTINCT FROM OLD.label");
    expect(MIGRATION_0014).toContain(
      "OR NEW.revocation_reason IS DISTINCT FROM OLD.revocation_reason"
    );
  });

  it("exposes narrow service_role-only public rate-limit wrapper and SKIP LOCKED cleanup (F-02, F-06)", () => {
    expect(MIGRATION_0014).toContain(
      "CREATE OR REPLACE FUNCTION public.check_public_rate_limit(\n  _scope_key text,\n  _window_seconds integer,\n  _max_requests integer\n)"
    );
    expect(MIGRATION_0014).toContain("SECURITY DEFINER\nSET search_path = ''");
    expect(MIGRATION_0014).toContain("SELECT private.check_public_rate_limit(");
    expect(MIGRATION_0014).toContain(
      "REVOKE ALL ON FUNCTION public.check_public_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0014).toContain(
      "GRANT EXECUTE ON FUNCTION public.check_public_rate_limit(text, integer, integer) TO service_role;"
    );
    expect(MIGRATION_0014).toContain("FOR UPDATE SKIP LOCKED");

    type RateLimitArgs =
      Database["public"]["Functions"]["check_public_rate_limit"]["Args"];
    const sampleRateLimitArgs: RateLimitArgs = {
      _scope_key: "view:iphash",
      _window_seconds: 60,
      _max_requests: 60,
    };
    expect(sampleRateLimitArgs._window_seconds).toBe(60);
  });

  it("blocks share telemetry events on draft/in-review quotations and revoked/expired links (F-05)", () => {
    expect(MIGRATION_0014).toContain(
      "Share events cannot be recorded for draft or in-review quotations."
    );
    expect(MIGRATION_0014).toContain(
      "Share events cannot be recorded for revoked share links."
    );
    expect(MIGRATION_0014).toContain(
      "Share events cannot be recorded for expired share links."
    );
    expect(MIGRATION_0014).toContain(
      "Quotation share telemetry events are append-only and immutable."
    );
  });

  it("auto-revokes active customer links on superseded revisions and blocks responses on non-sent/superseded/expired quotations", () => {
    expect(MIGRATION_0014).toContain(
      "CREATE TRIGGER trg_quotations_invalidate_share_links\n  AFTER UPDATE OF is_latest_revision, status ON public.quotations"
    );
    expect(MIGRATION_0014).toContain("Superseded by a newer quotation revision.");
    expect(MIGRATION_0014).toContain(
      "Superseded quotation revisions cannot be shared with customers."
    );
    expect(MIGRATION_0014).toContain(
      "Customer responses are not permitted on superseded quotation revisions."
    );
    expect(MIGRATION_0014).toContain(
      "Customer responses are only permitted while quotation status is sent."
    );
    expect(MIGRATION_0014).toContain(
      "This quotation validity date has expired."
    );
    expect(MIGRATION_0014).toContain(
      "CONSTRAINT quotation_customer_responses_idempotency_unique\n    UNIQUE (share_link_id, submission_token)"
    );
  });

  it("enforces immutable PDF metadata, opaque UUID object paths, 10 MB size cap, and approval requirement", () => {
    expect(MIGRATION_0014).toContain("CHECK (snapshot_hash ~ '^[0-9a-f]{64}$')");
    expect(MIGRATION_0014).toContain("CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$')");
    expect(MIGRATION_0014).toContain("CHECK (storage_bucket = 'quotation-pdfs')");
    expect(MIGRATION_0014).toContain(
      "CHECK (storage_path = company_id::text || '/' || id::text || '.pdf')"
    );
    expect(MIGRATION_0014).toContain(
      "CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760)"
    );
    expect(MIGRATION_0014).toContain(
      "Official quotation PDFs can only be recorded after approval."
    );
    expect(MIGRATION_0014).toContain(
      "Historical quotation PDF records are immutable and cannot be deleted."
    );
  });

  it("creates private `quotation-pdfs` Storage bucket with PDF MIME restriction, 10 MB limit, and tenant-scoped SELECT RLS only", () => {
    expect(MIGRATION_0014).toContain("'quotation-pdfs'");
    expect(MIGRATION_0014).toContain("false,\n  10485760,\n  ARRAY['application/pdf']::text[]");
    expect(MIGRATION_0014).toContain("CREATE POLICY quotation_pdfs_storage_select_scoped");
    expect(MIGRATION_0014).toContain(
      "AND private.can_access_quotation(qpd.company_id, qpd.quotation_id)"
    );
    expect(MIGRATION_0014).not.toMatch(/CREATE POLICY .* ON storage\.objects[\s\S]*?FOR (INSERT|UPDATE|DELETE)/i);
  });

  it("preserves ROLE_PERMISSIONS (`quotations:send`) for server-side share orchestration while keeping table SELECT-only", () => {
    const senderRoles = COMPANY_ROLES.filter((r) =>
      hasPermission(r, "quotations:send")
    );
    expect(senderRoles).toEqual(["owner", "company_admin", "sales_manager"]);
    expect(MIGRATION_0014).toContain(
      "CREATE POLICY quotation_share_links_select_scoped"
    );
    expect(MIGRATION_0014).toContain(
      "AND private.can_access_quotation(company_id, quotation_id)"
    );
  });

  it("extends LeadActivityType, idempotency actions, and typed database contracts cleanly", () => {
    const newActivities: LeadActivityType[] = [
      "quotation_pdf_generated",
      "quotation_share_created",
      "quotation_share_revoked",
      "quotation_viewed_by_customer",
      "quotation_change_requested",
    ];
    for (const act of newActivities) {
      expect(MIGRATION_0014).toContain(`'${act}'`);
    }

    for (const actionName of [
      "generate_pdf",
      "create_share_link",
      "revoke_share_link",
    ]) {
      expect(MIGRATION_0014).toContain(`'${actionName}'`);
    }

    const pdfInsertNever: TablesInsert<"quotation_pdf_documents"> extends never
      ? true
      : false = true;
    const shareInsertNever: TablesInsert<"quotation_share_links"> extends never
      ? true
      : false = true;
    const shareUpdateNever: TablesUpdate<"quotation_share_links"> extends never
      ? true
      : false = true;
    const responseInsertNever: TablesInsert<"quotation_customer_responses"> extends never
      ? true
      : false = true;
    const eventInsertNever: TablesInsert<"quotation_share_events"> extends never
      ? true
      : false = true;
    const responseUpdateNever: TablesUpdate<"quotation_customer_responses"> extends never
      ? true
      : false = true;
    expect(pdfInsertNever).toBe(true);
    expect(shareInsertNever).toBe(true);
    expect(shareUpdateNever).toBe(true);
    expect(responseInsertNever).toBe(true);
    expect(eventInsertNever).toBe(true);
    expect(responseUpdateNever).toBe(true);

    const sampleResponseType: QuotationCustomerResponseType = "change_requested";
    const sampleEventType: QuotationShareEventType = "pdf_downloaded";
    type ShareRow = Tables<"quotation_share_links">;
    const hasRawTokenField: "raw_token" extends keyof ShareRow ? true : false =
      false;
    expect(sampleResponseType).toBe("change_requested");
    expect(sampleEventType).toBe("pdf_downloaded");
    expect(hasRawTokenField).toBe(false);
  });
});

describe("Stage 4.2.6.2 @react-pdf/renderer + Noto Sans ₹ build spike", () => {
  it("resolves bundled local Noto Sans regular and bold TTF assets", () => {
    const paths = getQuotationPdfFontPaths();
    expect(PDF_FONT_FAMILY).toBe("NotoSans");
    expect(fs.existsSync(paths.regular)).toBe(true);
    expect(fs.existsSync(paths.bold)).toBe(true);
    expect(fs.statSync(paths.regular).size).toBeGreaterThan(100_000);
    expect(fs.statSync(paths.bold).size).toBeGreaterThan(100_000);
  });

  it("renders a valid PDF buffer embedding NotoSans for Indian Rupee (₹) text", async () => {
    const buffer = await renderPdfSpikeBuffer("₹1,25,000.00");
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.byteLength).toBeGreaterThan(2_000);

    const header = buffer.subarray(0, 5).toString("ascii");
    const rawLatin1 = buffer.toString("latin1");
    expect(header).toBe("%PDF-");
    expect(rawLatin1).toContain("%%EOF");
    expect(rawLatin1).toContain("NotoSans");
  });
});
