/**
 * STAGE 4.2.6.4 TESTS — CUSTOMER PROPOSAL SHARING, TOKEN SECURITY,
 * STRICT PUBLIC ALLOWLIST, CUSTOMER RESPONSES, PUBLIC PDF DOWNLOAD & RATE LIMITING
 *
 * IMPORTANT SCOPE NOTE:
 * - Token generation, SHA-256 hashing, IP HMAC hashing, Zod schemas,
 *   allowlist snapshot verification, and SSR React rendering execute real
 *   application logic.
 * - Server actions, public proposal loading, customer responses, and public
 *   PDF downloads execute against mocked Supabase SSR / Admin clients in
 *   memory. They do NOT execute live PostgreSQL RLS, triggers, or Storage;
 *   migration 0014 SQL definitions are also checked at source level.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockGetUser, mockGetActiveModuleContext, mockRevalidatePath } =
  vi.hoisted(() => ({
    mockGetUser: vi.fn(),
    mockGetActiveModuleContext: vi.fn(),
    mockRevalidatePath: vi.fn(),
  }));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

let activeMockServerClient: unknown = null;
let activeMockAdminClient: unknown = null;

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => activeMockServerClient),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: vi.fn(() => activeMockAdminClient),
}));

vi.mock("@/lib/env/server", () => ({
  isAdminSupabaseConfigured: () => true,
  isPublicProposalSharingConfigured: () => true,
  getPublicIpHashSecret: () => "test-public-ip-hash-secret-at-least-32-chars!",
  getServerSupabaseAdminEnv: () => ({
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "mock-service-role-key",
  }),
}));

import nextConfig from "../next.config";
import { proxy } from "@/proxy";
import { metadata as publicProposalMetadata } from "@/app/proposal/[token]/page";
import { GET as getPublicProposalPdfRoute } from "@/app/api/public/proposals/[token]/pdf/route";
import { POST as postPublicProposalRespondRoute } from "@/app/api/public/proposals/[token]/respond/route";
import { PublicProposalClient } from "@/components/quotations/PublicProposalClient";
import { QuotationSharePanel } from "@/components/quotations/QuotationSharePanel";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import {
  createQuotationShareLinkAction,
  revokeQuotationShareLinkAction,
} from "@/lib/quotations/actions";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import {
  buildOfficialPdfSnapshotPayload,
  computeCanonicalPdfSnapshotHash,
} from "@/lib/quotations/pdf/snapshot";
import { QUOTATION_PDF_BUCKET } from "@/lib/quotations/pdf/storage";
import {
  downloadPublicProposalPdf,
  loadPublicProposalByRawToken,
  submitPublicProposalResponse,
  type PublicProposalActiveView,
} from "@/lib/quotations/publicProposal";
import {
  deriveShareTokenHint,
  extractClientIpFromHeaders,
  generateRawShareToken,
  hashClientIp,
  hashShareToken,
  isValidRawShareTokenFormat,
  toQuotationCustomerResponseView,
  toQuotationShareLinkView,
} from "@/lib/quotations/sharing";
import {
  createQuotationShareLinkSchema,
  publicProposalResponseSchema,
  revokeQuotationShareLinkSchema,
} from "@/schemas/quotations";
import type { Json, Tables } from "@/types/database";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const QUOTE_ID = "44444444-4444-4444-8444-444444444444";
const LINK_ID = "55555555-5555-4555-8555-555555555555";
const SUB_TOKEN = "66666666-6666-4666-8666-666666666666";
const LEAD_ID = "77777777-7777-4777-8777-777777777777";

function makeQuotationFixture(
  overrides: Partial<Tables<"quotations">> = {}
): Tables<"quotations"> {
  return {
    id: QUOTE_ID,
    company_id: COMPANY_ID,
    quotation_group_id: QUOTE_ID,
    parent_quotation_id: null,
    base_quotation_number: "QT-2026-0001",
    quotation_number: "QT-2026-0001",
    revision_number: 1,
    is_latest_revision: true,
    lead_id: LEAD_ID,
    site_survey_id: null,
    solar_calculation_id: null,
    segment: "residential",
    title: "5 kW Residential Rooftop Solar System",
    status: "sent",
    assigned_to: USER_ID,
    customer_name: "Ananya Sharma",
    customer_contact_person: "Ananya Sharma",
    customer_email: "ananya@example.com",
    customer_phone: "9876543210",
    customer_address: "12 MG Road, Indiranagar",
    customer_city: "Bengaluru",
    customer_state: "Karnataka",
    customer_gstin: null,
    customer_snapshot: {
      customerName: "Ananya Sharma",
      contactPerson: "Ananya Sharma",
      email: "ananya@example.com",
      phone: "9876543210",
    },
    company_legal_name: "Swaffy Solar Energy Pvt Ltd",
    company_gstin: "29AABCS1234F1Z5",
    company_registered_address: "100 Outer Ring Road, Bengaluru",
    company_contact_email: "quotes@swaffysolar.test",
    company_contact_phone: "080-4000-1000",
    company_logo_url: null,
    company_primary_color: "#D97706",
    company_signatory_name: "Rajesh Rao",
    company_signatory_designation: "Managing Director",
    company_snapshot: { legalName: "Swaffy Solar Energy Pvt Ltd" },
    system_capacity_kw: 5,
    panel_summary: "9 × 550Wp TOPCon Modules",
    inverter_summary: "5 kW On-Grid Inverter",
    estimated_monthly_generation_kwh: 600,
    estimated_annual_generation_kwh: 7200,
    technical_assumptions_snapshot: {},
    calculator_snapshot: { paybackYears: 3.9 },
    site_survey_snapshot: { roofAreaSqFt: 520, roofType: "rcc_flat" },
    currency_code: "INR",
    tax_mode: "intra_state_cgst_sgst",
    subtotal_inr: 300000,
    discount_inr: 0,
    taxable_amount_inr: 300000,
    cgst_inr: 20700,
    sgst_inr: 20700,
    igst_inr: 0,
    total_tax_inr: 41400,
    grand_total_inr: 341400,
    advance_amount_inr: 102420,
    balance_amount_inr: 238980,
    indicative_subsidy_inr: 78000,
    subsidy_snapshot: {
      indicativeSubsidyInr: 78000,
      eligibilityConfirmed: true,
      disclaimer: "PM Surya Ghar subsidy is credited directly after DISCOM inspection.",
    },
    payment_milestones_snapshot: [
      { label: "Booking Advance", percentage: 30 },
      { label: "Material Delivery", percentage: 50 },
      { label: "Net Metering & Commissioning", percentage: 20 },
    ],
    customer_notes: "Includes net-metering documentation support.",
    terms_and_conditions: "1. Standard OEM warranties apply.\n2. Net-metering timeline subject to DISCOM.",
    footer_text: "Thank you for choosing Swaffy Solar.",
    internal_review_notes: "TOP SECRET INTERNAL MARGIN NOTE — DO NOT SHARE",
    issue_date: "2026-12-10",
    valid_until: "2026-12-30",
    submitted_for_review_at: "2026-12-09T10:00:00Z",
    submitted_for_review_by: USER_ID,
    approved_at: "2026-12-09T11:00:00Z",
    approved_by: USER_ID,
    sent_at: "2026-12-10T08:00:00Z",
    sent_by: USER_ID,
    customer_responded_at: null,
    accepted_at: null,
    accepted_by: null,
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    expired_at: null,
    converted_at: null,
    converted_by: null,
    converted_project_id: null,
    created_by: USER_ID,
    updated_by: USER_ID,
    created_at: "2026-12-09T09:00:00Z",
    updated_at: "2026-12-10T08:00:00Z",
    ...overrides,
  };
}

function makeLineItemsFixture(): Tables<"quotation_line_items">[] {
  return [
    {
      id: "aaaaaaaa-1111-4111-8111-111111111111",
      company_id: COMPANY_ID,
      quotation_id: QUOTE_ID,
      company_product_id: "bbbbbbbb-1111-4111-8111-111111111111",
      item_source: "product",
      product_name: "550Wp Bifacial Solar Module",
      sku: "SOL-550",
      category: "solar_panel",
      brand: "Waaree",
      model_number: "WSM-550",
      description: "Mono PERC Bifacial",
      unit_of_measure: "nos",
      specifications: { wattage: 550 },
      quantity: 9,
      unit_selling_price_inr: 25000,
      discount_pct: 0,
      discount_amount_inr: 0,
      line_subtotal_inr: 225000,
      tax_rate_pct: 12,
      tax_amount_inr: 27000,
      line_total_inr: 252000,
      display_order: 0,
      created_at: "2026-12-09T09:00:00Z",
      updated_at: "2026-12-09T09:00:00Z",
    },
  ];
}

function makeCustomChargesFixture(): Tables<"quotation_custom_charges">[] {
  return [
    {
      id: "cccccccc-1111-4111-8111-111111111111",
      company_id: COMPANY_ID,
      quotation_id: QUOTE_ID,
      charge_category: "installation",
      name: "Structure & Commissioning",
      description: "GI elevated structure and earthing",
      unit: "lot",
      quantity: 1,
      unit_price_inr: 75000,
      discount_pct: 0,
      discount_amount_inr: 0,
      subtotal_inr: 75000,
      tax_rate_pct: 18,
      tax_amount_inr: 13500,
      total_inr: 88500,
      display_order: 0,
      created_at: "2026-12-09T09:00:00Z",
      updated_at: "2026-12-09T09:00:00Z",
    },
  ];
}

function buildPublicRpcActivePayload(
  quoteOverrides: Partial<Tables<"quotations">> = {},
  options: {
    allowPdfDownload?: boolean;
    allowCustomerResponse?: boolean;
    pdfBytes?: Buffer;
    overridePdfHash?: string;
    extraQuotationSnapshotPatch?: Record<string, unknown>;
    latestResponse?: Record<string, unknown> | null;
  } = {}
) {
  const quotation = makeQuotationFixture(quoteOverrides);
  const lineItems = makeLineItemsFixture();
  const customCharges = makeCustomChargesFixture();

  const snapshotPayload = buildOfficialPdfSnapshotPayload({
    quotation: { ...quotation, status: quoteOverrides.status ?? "sent" },
    lineItems,
    customCharges,
  });
  const computedHash = computeCanonicalPdfSnapshotHash(snapshotPayload);

  const pdfBytes = options.pdfBytes ?? Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF\n");
  const pdfSha = crypto.createHash("sha256").update(pdfBytes).digest("hex");

  return {
    rpcPayload: {
      access_state: "active",
      can_respond:
        (options.allowCustomerResponse ?? true) && quotation.status === "sent",
      allow_pdf_download: options.allowPdfDownload ?? true,
      link: {
        allow_pdf_download: options.allowPdfDownload ?? true,
        allow_customer_response: options.allowCustomerResponse ?? true,
        expires_at: "2026-12-31T23:59:59Z",
      },
      quotation: {
        base_quotation_number: quotation.base_quotation_number,
        quotation_number: quotation.quotation_number,
        revision_number: quotation.revision_number,
        segment: quotation.segment,
        title: quotation.title,
        status: quotation.status,
        customer_name: quotation.customer_name,
        customer_contact_person: quotation.customer_contact_person,
        customer_email: quotation.customer_email,
        customer_phone: quotation.customer_phone,
        customer_address: quotation.customer_address,
        customer_city: quotation.customer_city,
        customer_state: quotation.customer_state,
        customer_gstin: quotation.customer_gstin,
        customer_snapshot: quotation.customer_snapshot,
        company_legal_name: quotation.company_legal_name,
        company_gstin: quotation.company_gstin,
        company_registered_address: quotation.company_registered_address,
        company_contact_email: quotation.company_contact_email,
        company_contact_phone: quotation.company_contact_phone,
        company_logo_url: quotation.company_logo_url,
        company_primary_color: quotation.company_primary_color,
        company_signatory_name: quotation.company_signatory_name,
        company_signatory_designation: quotation.company_signatory_designation,
        company_snapshot: quotation.company_snapshot,
        system_capacity_kw: quotation.system_capacity_kw,
        panel_summary: quotation.panel_summary,
        inverter_summary: quotation.inverter_summary,
        estimated_monthly_generation_kwh:
          quotation.estimated_monthly_generation_kwh,
        estimated_annual_generation_kwh:
          quotation.estimated_annual_generation_kwh,
        calculator_snapshot: quotation.calculator_snapshot,
        site_survey_snapshot: quotation.site_survey_snapshot,
        currency_code: quotation.currency_code,
        tax_mode: quotation.tax_mode,
        subtotal_inr: quotation.subtotal_inr,
        discount_inr: quotation.discount_inr,
        taxable_amount_inr: quotation.taxable_amount_inr,
        cgst_inr: quotation.cgst_inr,
        sgst_inr: quotation.sgst_inr,
        igst_inr: quotation.igst_inr,
        total_tax_inr: quotation.total_tax_inr,
        grand_total_inr: quotation.grand_total_inr,
        advance_amount_inr: quotation.advance_amount_inr,
        balance_amount_inr: quotation.balance_amount_inr,
        indicative_subsidy_inr: quotation.indicative_subsidy_inr,
        subsidy_snapshot: quotation.subsidy_snapshot,
        payment_milestones_snapshot: quotation.payment_milestones_snapshot,
        customer_notes: quotation.customer_notes,
        terms_and_conditions: quotation.terms_and_conditions,
        footer_text: quotation.footer_text,
        issue_date: quotation.issue_date,
        valid_until: quotation.valid_until,
        ...(options.extraQuotationSnapshotPatch ?? {}),
      },
      line_items: lineItems,
      custom_charges: customCharges,
      pdf_document: {
        id: "dddddddd-1111-4111-8111-111111111111",
        quotation_number: quotation.quotation_number,
        revision_number: quotation.revision_number,
        snapshot_hash: options.overridePdfHash ?? computedHash,
        pdf_sha256: pdfSha,
        file_size_bytes: pdfBytes.byteLength,
        generated_at: "2026-12-10T08:01:00Z",
      },
      latest_response: options.latestResponse ?? null,
    },
    pdfRecord: {
      storage_bucket: QUOTATION_PDF_BUCKET,
      storage_path: `${COMPANY_ID}/${QUOTE_ID}/rev-1.pdf`,
      quotation_number: quotation.quotation_number,
      revision_number: quotation.revision_number,
      snapshot_hash: options.overridePdfHash ?? computedHash,
      pdf_sha256: pdfSha,
      file_size_bytes: pdfBytes.byteLength,
    },
    pdfBytes,
    snapshotHash: computedHash,
  };
}

function makeMockAuthServerClient(quoteRow: Tables<"quotations"> | null) {
  const queryChain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(async () => ({
      data: quoteRow,
      error: null,
    })),
  };

  return {
    auth: {
      getUser: mockGetUser,
    },
    from: vi.fn(() => queryChain),
  };
}

function makeMockPublicAdminClient(handlers: {
  rateLimitAllowed?: boolean | ((scopeKey: string) => boolean);
  rpcHandler: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
  downloadHandler?: (path: string) => Promise<{
    data: { arrayBuffer: () => Promise<ArrayBuffer> } | null;
    error: { message: string } | null;
  }>;
}) {
  return {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === "check_public_rate_limit") {
        const scopeKey = String(args._scope_key ?? "");
        const allowed =
          typeof handlers.rateLimitAllowed === "function"
            ? handlers.rateLimitAllowed(scopeKey)
            : (handlers.rateLimitAllowed ?? true);
        return { data: { allowed }, error: null };
      }
      return handlers.rpcHandler(fn, args);
    }),
    storage: {
      from: vi.fn(() => ({
        download: vi.fn(async (storagePath: string) => {
          if (handlers.downloadHandler) {
            return handlers.downloadHandler(storagePath);
          }
          const bytes = Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF\n");
          return {
            data: {
              arrayBuffer: async () => Uint8Array.from(bytes).buffer,
            },
            error: null,
          };
        }),
      })),
    },
  };
}

describe("Stage 4.2.6.4 Customer Proposal Sharing & Public Response", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeMockServerClient = null;
    activeMockAdminClient = null;
  });

  describe("1. Token generation, hashing & redaction", () => {
    it("mints high-entropy URL-safe bearer tokens and deterministic SHA-256 hashes", () => {
      const tokenA = generateRawShareToken();
      const tokenB = generateRawShareToken();

      expect(isValidRawShareTokenFormat(tokenA)).toBe(true);
      expect(isValidRawShareTokenFormat(tokenB)).toBe(true);
      expect(tokenA).not.toBe(tokenB);
      expect(tokenA.length).toBeGreaterThanOrEqual(40);

      const hashA = hashShareToken(tokenA);
      expect(hashA).toMatch(/^[a-f0-9]{64}$/);
      expect(hashShareToken(tokenA)).toBe(hashA);
      expect(hashA).not.toContain(tokenA);
      expect(deriveShareTokenHint(tokenA)).toBe(
        `${tokenA.slice(0, 4)}…${tokenA.slice(-4)}`
      );
    });

    it("rejects malformed or short tokens cleanly", () => {
      expect(isValidRawShareTokenFormat("short")).toBe(false);
      expect(isValidRawShareTokenFormat("../../../etc/passwd")).toBe(false);
      expect(isValidRawShareTokenFormat("bad token with spaces 123456789012")).toBe(
        false
      );
    });

    it("computes irreversible keyed HMAC-SHA256 digests for client IPs", () => {
      const ipDigest1 = hashClientIp("203.0.113.42");
      const ipDigest2 = hashClientIp("203.0.113.43");

      expect(ipDigest1).toMatch(/^[a-f0-9]{64}$/);
      expect(ipDigest1).not.toBe(ipDigest2);
      expect(ipDigest1).not.toContain("203.0.113.42");
    });

    it("strips token_hash, ip_hash, user_agent and submission_token from internal views", () => {
      const linkView = toQuotationShareLinkView({
        id: LINK_ID,
        company_id: COMPANY_ID,
        quotation_id: QUOTE_ID,
        label: "Primary Link",
        token_hint: "xyz9",
        allow_pdf_download: true,
        allow_customer_response: true,
        expires_at: "2026-12-31T00:00:00Z",
        revoked_at: null,
        revoked_by: null,
        revocation_reason: null,
        view_count: 3,
        download_count: 1,
        last_viewed_at: "2026-12-10T10:00:00Z",
        last_downloaded_at: "2026-12-10T10:05:00Z",
        last_response_type: null,
        last_responded_at: null,
        created_by: USER_ID,
        created_at: "2026-12-10T09:00:00Z",
        updated_at: "2026-12-10T10:05:00Z",
        token_hash: "a".repeat(64),
      });
      expect(Object.keys(linkView)).not.toContain("token_hash");
      expect(Object.keys(linkView)).not.toContain("tokenHash");

      const respView = toQuotationCustomerResponseView({
        id: "eeeeeeee-1111-4111-8111-111111111111",
        company_id: COMPANY_ID,
        quotation_id: QUOTE_ID,
        share_link_id: LINK_ID,
        response_type: "accepted",
        responder_name: "Ananya Sharma",
        responder_email: "ananya@example.com",
        responder_phone: null,
        confirmation_text: "I confirm acceptance",
        comment: null,
        snapshot_hash_at_response: "b".repeat(64),
        created_at: "2026-12-10T11:00:00Z",
      });
      expect(Object.keys(respView)).not.toContain("ip_hash");
      expect(Object.keys(respView)).not.toContain("submission_token");
      expect(Object.keys(respView)).not.toContain("user_agent");
    });
  });

  describe("2. Company-side share link actions & authorization", () => {
    it("allows only owner, company_admin, and sales_manager to send/share quotations", () => {
      const allowedRoles = COMPANY_ROLES.filter((role) =>
        hasPermission(role, "quotations:send")
      );
      expect(allowedRoles).toEqual(["owner", "company_admin", "sales_manager"]);
    });

    it("denies share link creation for unauthorized workspace roles without invoking RPC", async () => {
      mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
      mockGetActiveModuleContext.mockResolvedValue({
        status: "ready",
        authContext: {
          userId: USER_ID,
          companyId: COMPANY_ID,
          role: "sales_executive",
          status: "active",
        },
        workspace: {
          company: { businessType: "residential" },
        },
      });
      const adminMock = { rpc: vi.fn() };
      activeMockServerClient = makeMockAuthServerClient(makeQuotationFixture());
      activeMockAdminClient = adminMock;

      const res = await createQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: false,
        submissionToken: SUB_TOKEN,
      });

      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.message).toContain("quotations:send");
      }
      expect(adminMock.rpc).not.toHaveBeenCalled();
    });

    it("blocks cross-company or missing quotations before calling admin share RPC", async () => {
      mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
      mockGetActiveModuleContext.mockResolvedValue({
        status: "ready",
        authContext: {
          userId: USER_ID,
          companyId: OTHER_COMPANY_ID,
          role: "owner",
          status: "active",
        },
        workspace: {
          company: { businessType: "both" },
        },
      });
      const adminMock = { rpc: vi.fn() };
      activeMockServerClient = makeMockAuthServerClient(null);
      activeMockAdminClient = adminMock;

      const res = await createQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: false,
        submissionToken: SUB_TOKEN,
      });

      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.message).toMatch(/not found/i);
      }
      expect(adminMock.rpc).not.toHaveBeenCalled();
    });

    it("blocks share link creation on non-sent or superseded quotations", async () => {
      mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
      mockGetActiveModuleContext.mockResolvedValue({
        status: "ready",
        authContext: {
          userId: USER_ID,
          companyId: COMPANY_ID,
          role: "sales_manager",
          status: "active",
        },
        workspace: {
          company: { businessType: "residential" },
        },
      });

      activeMockServerClient = makeMockAuthServerClient(
        makeQuotationFixture({ status: "approved" })
      );
      const resApproved = await createQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: false,
      });
      expect(resApproved.status).toBe("error");

      activeMockServerClient = makeMockAuthServerClient(
        makeQuotationFixture({ status: "sent", is_latest_revision: false })
      );
      const resSuperseded = await createQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: false,
      });
      expect(resSuperseded.status).toBe("error");
    });

    it("mints hashed share link atomically and returns raw token only on fresh creation", async () => {
      mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
      mockGetActiveModuleContext.mockResolvedValue({
        status: "ready",
        authContext: {
          userId: USER_ID,
          companyId: COMPANY_ID,
          role: "sales_manager",
          status: "active",
        },
        workspace: {
          company: { businessType: "residential" },
        },
      });

      let capturedTokenHash = "";
      const adminMock = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          expect(fn).toBe("create_quotation_share_link_atomic");
          capturedTokenHash = String(args.p_token_hash);
          return {
            data: {
              already_applied: false,
              response_message: "Customer proposal share link created.",
              share_link: {
                id: LINK_ID,
                company_id: COMPANY_ID,
                quotation_id: QUOTE_ID,
                token_hint: String(args.p_token_hint),
                label: args.p_label,
                allow_pdf_download: args.p_allow_pdf_download,
                allow_customer_response: args.p_allow_customer_response,
                expires_at: args.p_expires_at,
                revoked_at: null,
                revoked_by: null,
                revocation_reason: null,
                view_count: 0,
                download_count: 0,
                last_viewed_at: null,
                last_downloaded_at: null,
                last_response_type: null,
                last_responded_at: null,
                created_by: USER_ID,
                created_at: "2026-12-10T12:00:00Z",
                updated_at: "2026-12-10T12:00:00Z",
              },
            },
            error: null,
          };
        }),
      };

      activeMockServerClient = makeMockAuthServerClient(makeQuotationFixture());
      activeMockAdminClient = adminMock;

      const res = await createQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        label: "Primary Link",
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: true,
        submissionToken: SUB_TOKEN,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.shareToken).toBeTruthy();
        expect(hashShareToken(res.shareToken!)).toBe(capturedTokenHash);
        expect(capturedTokenHash).not.toBe(res.shareToken);
        expect(res.shareLink?.tokenHint).toBe(deriveShareTokenHint(res.shareToken!));
        expect(Object.keys(res.shareLink ?? {})).not.toContain("token_hash");
      }
    });

    it("revokes an active share link via revoke_quotation_share_link_atomic", async () => {
      mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
      mockGetActiveModuleContext.mockResolvedValue({
        status: "ready",
        authContext: {
          userId: USER_ID,
          companyId: COMPANY_ID,
          role: "company_admin",
          status: "active",
        },
        workspace: {
          company: { businessType: "residential" },
        },
      });

      const adminMock = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          expect(fn).toBe("revoke_quotation_share_link_atomic");
          expect(args.p_share_link_id).toBe(LINK_ID);
          return {
            data: {
              already_applied: false,
              response_message: "Customer share link revoked.",
              share_link: {
                id: LINK_ID,
                company_id: COMPANY_ID,
                quotation_id: QUOTE_ID,
                token_hint: "abcd",
                label: "Primary Link",
                allow_pdf_download: true,
                allow_customer_response: true,
                expires_at: "2026-12-24T12:00:00Z",
                revoked_at: "2026-12-10T12:05:00Z",
                revoked_by: USER_ID,
                revocation_reason: "Price revised",
                view_count: 1,
                download_count: 0,
                last_viewed_at: "2026-12-10T12:02:00Z",
                last_downloaded_at: null,
                last_response_type: null,
                last_responded_at: null,
                created_by: USER_ID,
                created_at: "2026-12-10T12:00:00Z",
                updated_at: "2026-12-10T12:05:00Z",
              },
            },
            error: null,
          };
        }),
      };

      activeMockServerClient = makeMockAuthServerClient(makeQuotationFixture());
      activeMockAdminClient = adminMock;

      const res = await revokeQuotationShareLinkAction({
        quotationId: QUOTE_ID,
        shareLinkId: LINK_ID,
        revocationReason: "Price revised",
        submissionToken: SUB_TOKEN,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.shareLink?.revokedAt).toBeTruthy();
        expect(res.shareLink?.revocationReason).toBe("Price revised");
      }
    });
  });

  describe("3. Public token validation, allowlist & leakage prevention", () => {
    it("loads valid sent proposal strictly allowlisted without leaking internal fields", async () => {
      const rawToken = generateRawShareToken();
      const fixture = buildPublicRpcActivePayload();
      const seenRpcs: string[] = [];

      const adminMock = makeMockPublicAdminClient({
        rpcHandler: async (fn, args) => {
          seenRpcs.push(fn);
          if (fn === "get_public_proposal_by_token") {
            expect(args.p_token_hash).toBe(hashShareToken(rawToken));
            expect(args.p_token_hash).not.toBe(rawToken);
            return { data: fixture.rpcPayload, error: null };
          }
          if (fn === "record_public_proposal_event_atomic") {
            expect(args.p_event_type).toBe("viewed");
            return { data: { access_state: "active" }, error: null };
          }
          return { data: null, error: null };
        },
      });

      const result = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("203.0.113.10"),
        userAgent: "Mozilla/5.0",
        deps: { adminClient: adminMock as never },
      });

      expect(seenRpcs).toContain("get_public_proposal_by_token");
      expect(seenRpcs).toContain("record_public_proposal_event_atomic");
      expect(result.accessState).toBe("active");

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("TOP SECRET INTERNAL MARGIN NOTE");
      expect(serialized).not.toContain(COMPANY_ID);
      expect(serialized).not.toContain(QUOTE_ID);
      expect(serialized).not.toContain(LEAD_ID);
      expect(serialized).not.toContain("storage_path");
      expect(serialized).not.toContain("purchase_cost");
      expect(serialized).not.toContain("bank_account");
      expect(serialized).not.toContain("ifsc_code");
      expect(serialized).not.toContain(rawToken);
    });

    it("fails closed when nested JSONB snapshot contains forbidden confidential keys", async () => {
      const rawToken = generateRawShareToken();
      const tampered = buildPublicRpcActivePayload(
        {},
        {
          extraQuotationSnapshotPatch: {
            calculator_snapshot: {
              paybackYears: 3.9,
              purchaseCostInr: 180000,
            } as unknown as Json,
          },
        }
      );

      const adminMock = makeMockPublicAdminClient({
        rpcHandler: async () => ({ data: tampered.rpcPayload, error: null }),
      });

      const result = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("203.0.113.11"),
        deps: { adminClient: adminMock as never },
      });

      expect(result.accessState).toBe("unavailable");
      expect(JSON.stringify(result)).not.toContain("180000");
    });

    it.each(["revoked", "expired", "superseded", "not_found", "unavailable"] as const)(
      "returns non-active blocked view cleanly for access_state=%s",
      async (blockedState) => {
        const rawToken = generateRawShareToken();
        const adminMock = makeMockPublicAdminClient({
          rpcHandler: async () => ({
            data: { access_state: blockedState },
            error: null,
          }),
        });

        const result = await loadPublicProposalByRawToken({
          rawToken,
          ipHash: hashClientIp("203.0.113.12"),
          deps: { adminClient: adminMock as never },
        });

        expect(result.accessState).toBe(blockedState);
      }
    );

    it("enforces fail-closed rate limiting on proposal view loads", async () => {
      const rawToken = generateRawShareToken();
      const adminMock = makeMockPublicAdminClient({
        rateLimitAllowed: false,
        rpcHandler: async () => {
          throw new Error("Should not lookup proposal when rate limited");
        },
      });

      const result = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("203.0.113.13"),
        deps: { adminClient: adminMock as never },
      });

      expect(result.accessState).toBe("rate_limited");
    });
  });

  describe("4. Customer response validation, conflicts & API route", () => {
    it("validates public response Zod schema constraints cleanly", () => {
      const missingConfirmation = publicProposalResponseSchema.safeParse({
        responseType: "accepted",
        responderName: "Ananya Sharma",
        snapshotHash: "a".repeat(64),
        submissionToken: SUB_TOKEN,
      });
      expect(missingConfirmation.success).toBe(false);

      const missingRejectComment = publicProposalResponseSchema.safeParse({
        responseType: "rejected",
        responderName: "Ananya Sharma",
        snapshotHash: "a".repeat(64),
        submissionToken: SUB_TOKEN,
        comment: "no",
      });
      expect(missingRejectComment.success).toBe(false);

      const validShareSchema = createQuotationShareLinkSchema.safeParse({
        quotationId: QUOTE_ID,
        expiresInDays: 14,
        allowPdfDownload: true,
        allowCustomerResponse: true,
        replaceExisting: false,
      });
      expect(validShareSchema.success).toBe(true);

      const validRevokeSchema = revokeQuotationShareLinkSchema.safeParse({
        quotationId: QUOTE_ID,
        shareLinkId: LINK_ID,
        revocationReason: "Superseded",
      });
      expect(validRevokeSchema.success).toBe(true);
    });

    it("records acceptance when active, sent, and snapshotHash matches", async () => {
      const rawToken = generateRawShareToken();
      const fixture = buildPublicRpcActivePayload();

      const adminMock = makeMockPublicAdminClient({
        rpcHandler: async (fn, args) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          if (fn === "record_public_quotation_response") {
            expect(args.p_response_type).toBe("accepted");
            expect(args.p_client_snapshot_hash).toBe(fixture.snapshotHash);
            expect(args.p_verified_snapshot_hash).toBe(fixture.snapshotHash);
            return {
              data: {
                already_applied: false,
                response_type: "accepted",
                quotation_status: "accepted",
                recorded_at: "2026-12-10T14:00:00Z",
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });

      activeMockAdminClient = adminMock;
      const req = new NextRequest(
        `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-real-ip": "198.51.100.7" },
          body: JSON.stringify({
            responseType: "accepted",
            responderName: "Ananya Sharma",
            responderEmail: "ananya@example.com",
            confirmationText: "I confirm acceptance of this solar proposal.",
            snapshotHash: fixture.snapshotHash,
            submissionToken: SUB_TOKEN,
          }),
        }
      );

      const res = await postPublicProposalRespondRoute(req, {
        params: Promise.resolve({ token: rawToken }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
      expect(res.headers.get("X-Robots-Tag")).toContain("noindex");
      const json = (await res.json()) as Record<string, unknown>;
      expect(json.status).toBe("ok");
      expect(json.quotationStatus).toBe("accepted");
    });

    it("handles duplicate idempotent replay cleanly while mapping conflicting responses & stale snapshot hashes to 409", async () => {
      const rawToken = generateRawShareToken();
      const fixture = buildPublicRpcActivePayload({ status: "accepted" });

      // Idempotent replay of exact same submissionToken succeeds
      const replayMock = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          return {
            data: {
              already_applied: true,
              response_type: "accepted",
              quotation_status: "accepted",
              recorded_at: "2026-12-10T14:00:00Z",
            },
            error: null,
          };
        },
      });

      const replayRes = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          responseType: "accepted",
          responderName: "Ananya Sharma",
          confirmationText: "I confirm acceptance",
          snapshotHash: fixture.snapshotHash,
          submissionToken: SUB_TOKEN,
        },
        ipHash: hashClientIp("198.51.100.8"),
        deps: { adminClient: replayMock as never },
      });
      expect(replayRes.status).toBe("ok");
      if (replayRes.status === "ok") {
        expect(replayRes.alreadyApplied).toBe(true);
      }

      // Conflicting second decision returns 409 conflict
      const conflictMock = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          return {
            data: null,
            error: {
              code: "40001",
              message: "A final customer response has already been recorded for this quotation.",
            },
          };
        },
      });

      activeMockAdminClient = conflictMock;
      const req = new NextRequest(
        `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            responseType: "rejected",
            responderName: "Ananya Sharma",
            comment: "Changed my mind",
            snapshotHash: fixture.snapshotHash,
            submissionToken: "88888888-8888-4888-8888-888888888889",
          }),
        }
      );
      const conflictRes = await postPublicProposalRespondRoute(req, {
        params: Promise.resolve({ token: rawToken }),
      });
      expect(conflictRes.status).toBe(409);

      // Snapshot hash drift returns 409 conflict even with code 22023
      const staleMock = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          return {
            data: null,
            error: {
              code: "22023",
              message: "Proposal snapshot changed since your page loaded. Refresh and try again.",
            },
          };
        },
      });
      const staleResult = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          responseType: "change_requested",
          responderName: "Ananya Sharma",
          comment: "Please update inverter brand.",
          snapshotHash: "c".repeat(64),
          submissionToken: SUB_TOKEN,
        },
        ipHash: hashClientIp("198.51.100.8"),
        deps: { adminClient: staleMock as never },
      });
      expect(staleResult.status).toBe("conflict");
    });

    it("denies response when share link disabled responses, revoked, expired, or rate-limited", async () => {
      const rawToken = generateRawShareToken();
      const fixture = buildPublicRpcActivePayload({}, { allowCustomerResponse: false });

      const disabledMock = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          return {
            data: null,
            error: {
              code: "42501",
              message: "Customer responses are disabled for this share link.",
            },
          };
        },
      });
      const disabledResult = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          responseType: "change_requested",
          responderName: "Ananya Sharma",
          comment: "Can we change panel wattage?",
          snapshotHash: fixture.snapshotHash,
          submissionToken: SUB_TOKEN,
        },
        ipHash: hashClientIp("198.51.100.9"),
        deps: { adminClient: disabledMock as never },
      });
      expect(disabledResult.status).toBe("forbidden");

      // Rate limited API route returns 429
      activeMockAdminClient = makeMockPublicAdminClient({
        rateLimitAllowed: false,
        rpcHandler: async () => ({ data: null, error: null }),
      });
      const rateLimitedReq = new NextRequest(
        `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            responseType: "accepted",
            responderName: "Ananya Sharma",
            confirmationText: "I confirm acceptance of this solar proposal.",
            snapshotHash: fixture.snapshotHash,
            submissionToken: SUB_TOKEN,
          }),
        }
      );
      const rateRes = await postPublicProposalRespondRoute(rateLimitedReq, {
        params: Promise.resolve({ token: rawToken }),
      });
      expect(rateRes.status).toBe(429);
    });
  });

  describe("5. Public PDF download eligibility, hash verification & restrictions", () => {
    it("streams verified PDF for accepted proposals even when PDF was generated in sent status", async () => {
      const rawToken = generateRawShareToken();
      // Compute sent-equivalent hash for stored PDF, while quotation is now 'accepted'
      const sentFixture = buildPublicRpcActivePayload({ status: "sent" });
      const acceptedFixture = buildPublicRpcActivePayload(
        { status: "accepted" },
        {
          overridePdfHash: sentFixture.snapshotHash,
          pdfBytes: sentFixture.pdfBytes,
        }
      );

      const pdfEventsRecorded: string[] = [];
      activeMockAdminClient = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: acceptedFixture.rpcPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: {
                access_state: "active",
                pdf: {
                  ...acceptedFixture.pdfRecord,
                  snapshot_hash: sentFixture.snapshotHash,
                },
              },
              error: null,
            };
          }
          if (fn === "record_public_proposal_event_atomic") {
            pdfEventsRecorded.push(fn);
            return {
              data: {
                access_state: "active",
                pdf: {
                  ...acceptedFixture.pdfRecord,
                  snapshot_hash: sentFixture.snapshotHash,
                },
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        downloadHandler: async () => ({
          data: {
            arrayBuffer: async () => Uint8Array.from(sentFixture.pdfBytes).buffer,
          },
          error: null,
        }),
      });

      const req = new NextRequest(
        `https://app.swaffysolar.test/api/public/proposals/${rawToken}/pdf?download=1`
      );
      const res = await getPublicProposalPdfRoute(req, {
        params: Promise.resolve({ token: rawToken }),
      });

      expect(res.status).toBe(200);
      expect(pdfEventsRecorded).toEqual(["record_public_proposal_event_atomic"]);
      expect(res.headers.get("Content-Type")).toBe("application/pdf");
      expect(res.headers.get("Content-Disposition")).toContain("attachment");
      expect(res.headers.get("X-Robots-Tag")).toContain("noindex");
    });

    it("blocks public PDF download when allow_pdf_download is false, proposal is rejected, or SHA-256 fails", async () => {
      const rawToken = generateRawShareToken();

      const disabledFixture = buildPublicRpcActivePayload(
        {},
        { allowPdfDownload: false }
      );
      const disabledAdmin = makeMockPublicAdminClient({
        rpcHandler: async () => ({ data: disabledFixture.rpcPayload, error: null }),
      });
      const disabledPdf = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.20"),
        deps: { adminClient: disabledAdmin as never },
      });
      expect(disabledPdf.status).toBe("forbidden");

      const rejectedFixture = buildPublicRpcActivePayload({ status: "rejected" });
      const rejectedAdmin = makeMockPublicAdminClient({
        rpcHandler: async () => ({ data: rejectedFixture.rpcPayload, error: null }),
      });
      const rejectedPdf = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.21"),
        deps: { adminClient: rejectedAdmin as never },
      });
      expect(rejectedPdf.status).toBe("forbidden");

      // Also verify loadPublicProposalByRawToken marks pdfAvailable=false for rejected status
      const loadedRejected = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("198.51.100.21"),
        deps: { adminClient: rejectedAdmin as never },
      });
      expect(loadedRejected.accessState).toBe("active");
      if (loadedRejected.accessState === "active") {
        expect(loadedRejected.pdfAvailable).toBe(false);
      }

      // Tampered PDF bytes fail SHA-256 integrity check AND do NOT increment download telemetry
      const activeFixture = buildPublicRpcActivePayload();
      const tamperedCalledFns: string[] = [];
      const tamperedBytesAdmin = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          tamperedCalledFns.push(fn);
          if (fn === "get_public_proposal_by_token") {
            return { data: activeFixture.rpcPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: { access_state: "active", pdf: activeFixture.pdfRecord },
              error: null,
            };
          }
          return {
            data: { access_state: "active", pdf: activeFixture.pdfRecord },
            error: null,
          };
        },
        downloadHandler: async () => {
          const bad = Buffer.from("CORRUPTED");
          return {
            data: {
              arrayBuffer: async () => Uint8Array.from(bad).buffer,
            },
            error: null,
          };
        },
      });
      const tamperedRes = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.22"),
        deps: { adminClient: tamperedBytesAdmin as never },
      });
      expect(tamperedRes.status).toBe("error");
      expect(tamperedCalledFns).not.toContain("record_public_proposal_event_atomic");
    });

    it("returns 409 when stored PDF snapshot hash differs from current proposal snapshot without recording download telemetry", async () => {
      const rawToken = generateRawShareToken();
      const activeFixture = buildPublicRpcActivePayload(
        {},
        { overridePdfHash: "f".repeat(64) }
      );
      const calledFns: string[] = [];
      const adminMock = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          calledFns.push(fn);
          if (fn === "get_public_proposal_by_token") {
            return { data: activeFixture.rpcPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: { access_state: "active", pdf: activeFixture.pdfRecord },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });

      const res = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.23"),
        deps: { adminClient: adminMock as never },
      });
      expect(res.status).toBe("conflict");
      expect(calledFns).not.toContain("record_public_proposal_event_atomic");
    });
  });

  describe("6. UI components & Migration 0014 source invariants", () => {
    it("renders PublicProposalClient cleanly with customer figures and zero sensitive leaks", () => {
      const fixture = buildPublicRpcActivePayload();
      const proposalView: PublicProposalActiveView = {
        accessState: "active",
        canRespond: true,
        allowPdfDownload: true,
        pdfAvailable: true,
        snapshotHash: fixture.snapshotHash,
        expiresAt: "2026-12-31T23:59:59Z",
        quotationStatus: "sent",
        snapshot: buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationFixture(),
          lineItems: makeLineItemsFixture(),
          customCharges: makeCustomChargesFixture(),
        }),
        latestResponse: null,
      };

      const html = renderToStaticMarkup(
        createElement(PublicProposalClient, {
          token: "sample_valid_public_token_12345678901234567890",
          proposal: proposalView,
        })
      );

      expect(html).toContain("QT-2026-0001");
      expect(html).toContain("Ananya Sharma");
      expect(html).toContain("Swaffy Solar Energy Pvt Ltd");
      expect(html).toContain("Accept Proposal");
      expect(html).toContain("Request Changes");
      expect(html).toContain("Download Official PDF");
      expect(html).not.toContain("TOP SECRET INTERNAL MARGIN NOTE");
    });

    it("renders QuotationSharePanel safely without raw token exposure", () => {
      const linkView = toQuotationShareLinkView(
        {
          id: LINK_ID,
          company_id: COMPANY_ID,
          quotation_id: QUOTE_ID,
          label: "Primary Link",
          token_hint: "abcd",
          allow_pdf_download: true,
          allow_customer_response: true,
          expires_at: "2027-12-31T00:00:00Z",
          revoked_at: null,
          revoked_by: null,
          revocation_reason: null,
          view_count: 5,
          download_count: 2,
          last_viewed_at: "2026-12-10T10:00:00Z",
          last_downloaded_at: "2026-12-10T11:00:00Z",
          last_response_type: "change_requested",
          last_responded_at: "2026-12-10T11:30:00Z",
          created_by: USER_ID,
          created_at: "2026-12-10T09:00:00Z",
          updated_at: "2026-12-10T11:30:00Z",
        },
        { createdByName: "Vikram" }
      );

      const html = renderToStaticMarkup(
        createElement(QuotationSharePanel, {
          quotationId: QUOTE_ID,
          quotationStatus: "sent",
          isLatestRevision: true,
          hasCurrentPdf: true,
          canSend: true,
          shareLinks: [linkView],
          customerResponses: [
            {
              id: "ffffffff-1111-4111-8111-111111111111",
              shareLinkId: LINK_ID,
              responseType: "change_requested",
              responderName: "Ananya Sharma",
              responderEmail: "ananya@example.com",
              responderPhone: null,
              confirmationText: null,
              comment: "Please share warranty sheet.",
              createdAt: "2026-12-10T11:30:00Z",
            },
          ],
        })
      );

      expect(html).toContain("Customer Proposal Sharing");
      expect(html).toContain("...abcd");
      expect(html).toContain("Rotate New Link");
      expect(html).toContain("Please share warranty sheet.");
    });

    it("enforces Stage 4.2.6.4 SECURITY DEFINER + service_role-only grants in Migration 0014", () => {
      const migrationSql = fs.readFileSync(
        path.join(
          process.cwd(),
          "supabase",
          "migrations",
          "20261210000014_quotation_pdf_and_sharing.sql"
        ),
        "utf8"
      );

      for (const fnName of [
        "create_quotation_share_link_atomic",
        "revoke_quotation_share_link_atomic",
        "get_public_proposal_by_token",
        "record_public_proposal_event_atomic",
        "record_public_quotation_response",
      ]) {
        expect(migrationSql).toContain(`public.${fnName}(`);
        expect(migrationSql).toContain(
          `REVOKE ALL ON FUNCTION public.${fnName}`
        );
        expect(migrationSql).toContain(
          `GRANT EXECUTE ON FUNCTION public.${fnName}`
        );
        expect(migrationSql).toContain(`TO service_role;`);
      }

      // Public query and response paths enforce no leakage and empty search_path
      expect(migrationSql).toContain("SET search_path = ''");
      expect(migrationSql).not.toMatch(
        /GRANT EXECUTE ON FUNCTION public\.(create_quotation_share_link_atomic|revoke_quotation_share_link_atomic|get_public_proposal_by_token|get_public_proposal_pdf_source|record_public_proposal_event_atomic|record_public_quotation_response)[^\n]*TO (anon|authenticated|PUBLIC)/
      );
    });
  });

  describe("7. Audit S4264-01 through S4264-08 targeted regressions", () => {
    it("S4264-01: genuine retries after accept/reject replay cleanly with original sent-state hash while altered retries & new tokens conflict", async () => {
      const rawToken = generateRawShareToken();
      const sentFixture = buildPublicRpcActivePayload({ status: "sent" });
      const sentHash = sentFixture.snapshotHash;

      // Stateful simulation matching record_public_quotation_response SQL order
      let currentStatus: "sent" | "accepted" | "rejected" = "sent";
      const storedResponses = new Map<
        string,
        {
          response_type: string;
          snapshot_hash_at_response: string;
          responder_name: string;
          responder_email: string | null;
          responder_phone: string | null;
          confirmation_text: string | null;
          comment: string | null;
          created_at: string;
        }
      >();

      const makeStatefulClient = () =>
        makeMockPublicAdminClient({
          rpcHandler: async (fn, args) => {
            if (fn === "get_public_proposal_by_token") {
              const current = buildPublicRpcActivePayload({ status: currentStatus });
              return { data: current.rpcPayload, error: null };
            }
            if (fn === "record_public_quotation_response") {
              const subTok = String(args.p_submission_token);
              const existing = storedResponses.get(subTok);
              if (existing) {
                const samePayload =
                  existing.response_type === args.p_response_type &&
                  existing.snapshot_hash_at_response === args.p_client_snapshot_hash &&
                  existing.responder_name === args.p_responder_name &&
                  existing.responder_email === args.p_responder_email &&
                  existing.responder_phone === args.p_responder_phone &&
                  existing.confirmation_text === args.p_confirmation_text &&
                  existing.comment === args.p_comment;

                if (!samePayload) {
                  return {
                    data: null,
                    error: {
                      code: "23505",
                      message:
                        "This response token was already used for a different customer action.",
                    },
                  };
                }
                return {
                  data: {
                    already_applied: true,
                    response_type: existing.response_type,
                    quotation_status: currentStatus,
                    recorded_at: existing.created_at,
                  },
                  error: null,
                };
              }

              if (currentStatus !== "sent") {
                return {
                  data: null,
                  error: {
                    code: "40001",
                    message: `A final response has already been recorded for this proposal (status: ${currentStatus}).`,
                  },
                };
              }

              expect(args.p_verified_snapshot_hash).toBe(sentHash);
              if (args.p_client_snapshot_hash !== args.p_verified_snapshot_hash) {
                return {
                  data: null,
                  error: {
                    code: "40001",
                    message: "Proposal details changed since your page loaded.",
                  },
                };
              }

              currentStatus =
                args.p_response_type === "accepted"
                  ? "accepted"
                  : args.p_response_type === "rejected"
                    ? "rejected"
                    : "sent";

              const record = {
                response_type: String(args.p_response_type),
                snapshot_hash_at_response: String(args.p_verified_snapshot_hash),
                responder_name: String(args.p_responder_name).trim(),
                responder_email: (args.p_responder_email as string | null) ?? null,
                responder_phone: (args.p_responder_phone as string | null) ?? null,
                confirmation_text:
                  (args.p_confirmation_text as string | null) ?? null,
                comment: (args.p_comment as string | null) ?? null,
                created_at: "2026-12-10T15:00:00Z",
              };
              storedResponses.set(subTok, record);

              return {
                data: {
                  already_applied: false,
                  response_type: record.response_type,
                  quotation_status: currentStatus,
                  recorded_at: record.created_at,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
        });

      const acceptPayload = {
        responseType: "accepted",
        responderName: "Ananya Sharma",
        confirmationText: "I confirm acceptance of quotation QT-2026-0001.",
        snapshotHash: sentHash,
        submissionToken: SUB_TOKEN,
      };

      // 1) Initial accept commits
      const firstRes = await submitPublicProposalResponse({
        rawToken,
        rawBody: acceptPayload,
        ipHash: hashClientIp("198.51.100.30"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(firstRes.status).toBe("ok");
      if (firstRes.status === "ok") {
        expect(firstRes.alreadyApplied).toBe(false);
        expect(firstRes.quotationStatus).toBe("accepted");
      }

      // 2) Identical retry after commit (holding original `sentHash` while quote is now `accepted`) MUST replay ok
      const retryRes = await submitPublicProposalResponse({
        rawToken,
        rawBody: acceptPayload,
        ipHash: hashClientIp("198.51.100.30"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(retryRes.status).toBe("ok");
      if (retryRes.status === "ok") {
        expect(retryRes.alreadyApplied).toBe(true);
        expect(retryRes.quotationStatus).toBe("accepted");
      }

      // 3) Reusing same submissionToken with altered content fails 409
      const alteredRetry = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          ...acceptPayload,
          responderName: "Impostor Name",
        },
        ipHash: hashClientIp("198.51.100.30"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(alteredRetry.status).toBe("conflict");

      // 4) Reusing same submissionToken with different action fails 409
      const diffActionRetry = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          responseType: "rejected",
          responderName: "Ananya Sharma",
          comment: "Actually decline",
          snapshotHash: sentHash,
          submissionToken: SUB_TOKEN,
        },
        ipHash: hashClientIp("198.51.100.30"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(diffActionRetry.status).toBe("conflict");

      // 5) Different submissionToken conflicting response fails 409
      const newTokenConflict = await submitPublicProposalResponse({
        rawToken,
        rawBody: {
          responseType: "rejected",
          responderName: "Ananya Sharma",
          comment: "Reject later",
          snapshotHash: sentHash,
          submissionToken: "88888888-8888-4888-8888-888888888899",
        },
        ipHash: hashClientIp("198.51.100.30"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(newTokenConflict.status).toBe("conflict");

      // 6) Rejection followed by identical retry also replays cleanly
      currentStatus = "sent";
      storedResponses.clear();
      const rejectPayload = {
        responseType: "rejected",
        responderName: "Ananya Sharma",
        comment: "Capacity exceeded budget.",
        snapshotHash: sentHash,
        submissionToken: "88888888-8888-4888-8888-888888888877",
      };
      const rej1 = await submitPublicProposalResponse({
        rawToken,
        rawBody: rejectPayload,
        ipHash: hashClientIp("198.51.100.31"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(rej1.status).toBe("ok");
      const rej2 = await submitPublicProposalResponse({
        rawToken,
        rawBody: rejectPayload,
        ipHash: hashClientIp("198.51.100.31"),
        deps: { adminClient: makeStatefulClient() as never },
      });
      expect(rej2.status).toBe("ok");
      if (rej2.status === "ok") {
        expect(rej2.alreadyApplied).toBe(true);
        expect(rej2.quotationStatus).toBe("rejected");
      }
    });

    it("S4264-02: /respond enforces single rate-limit before body parsing, strict JSON Content-Type, and 16 KB streamed body cap", async () => {
      const rawToken = generateRawShareToken();
      const fixture = buildPublicRpcActivePayload();

      // Track exact rate limit calls and guarantee valid request increments once (not twice)
      let rateCalls = 0;
      activeMockAdminClient = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_public_rate_limit") {
            rateCalls += 1;
            return { data: { allowed: true }, error: null };
          }
          if (fn === "get_public_proposal_by_token") {
            return { data: fixture.rpcPayload, error: null };
          }
          return {
            data: {
              already_applied: false,
              response_type: "accepted",
              quotation_status: "accepted",
              recorded_at: "2026-12-10T15:00:00Z",
            },
            error: null,
          };
        }),
      };

      const validRes = await postPublicProposalRespondRoute(
        new NextRequest(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              responseType: "accepted",
              responderName: "Ananya Sharma",
              confirmationText: "I confirm acceptance of quotation QT-2026-0001.",
              snapshotHash: fixture.snapshotHash,
              submissionToken: SUB_TOKEN,
            }),
          }
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(validRes.status).toBe(200);
      expect(rateCalls).toBe(2); // 1x ip bucket + 1x token-ip bucket (never double-counted)

      // Missing Content-Type -> 415
      const missingCt = await postPublicProposalRespondRoute(
        new Request(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          { method: "POST", body: "{}" }
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(missingCt.status).toBe(415);

      // Non-JSON Content-Type -> 415
      const textCt = await postPublicProposalRespondRoute(
        new Request(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: "hello",
          }
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(textCt.status).toBe(415);

      // Oversized Content-Length -> 413
      const declaredOversized = await postPublicProposalRespondRoute(
        new Request(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": "99999",
            },
            body: "{}",
          }
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(declaredOversized.status).toBe(413);

      // Oversized chunked stream WITHOUT Content-Length aborts cleanly once > 16 KB
      let pulledBytes = 0;
      let streamCancelled = false;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulledBytes >= 256 * 1024) {
            controller.close();
            return;
          }
          pulledBytes += 2048;
          controller.enqueue(new Uint8Array(2048));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      const streamOversized = await postPublicProposalRespondRoute(
        new Request(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: hugeStream,
            duplex: "half",
          } as RequestInit
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(streamOversized.status).toBe(413);
      expect(streamCancelled).toBe(true);
      expect(pulledBytes).toBeLessThanOrEqual(20 * 1024);

      // Malformed JSON -> 400
      const badJson = await postPublicProposalRespondRoute(
        new Request(
          `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not valid json",
          }
        ),
        { params: Promise.resolve({ token: rawToken }) }
      );
      expect(badJson.status).toBe(400);

      // Rate-limit failure runs BEFORE body reader touches stream or JSON parses -> 429 fail closed
      activeMockAdminClient = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "db error" } })),
      };
      const rlBlockedReq = new Request(
        `https://app.swaffysolar.test/api/public/proposals/${rawToken}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ responseType: "accepted" }),
        }
      );
      const getReaderSpy = vi.spyOn(rlBlockedReq.body!, "getReader");
      const jsonParseSpy = vi.spyOn(JSON, "parse");
      const rlFailRes = await postPublicProposalRespondRoute(rlBlockedReq, {
        params: Promise.resolve({ token: rawToken }),
      });
      expect(rlFailRes.status).toBe(429);
      expect(getReaderSpy).not.toHaveBeenCalled();
      expect(jsonParseSpy).not.toHaveBeenCalled();
      getReaderSpy.mockRestore();
      jsonParseSpy.mockRestore();
    });

    it("S4264-03: PDF download enforces both per-IP and per-token-plus-IP rate limits & blocks telemetry on Storage failure", async () => {
      const rawToken = generateRawShareToken();
      const activeFixture = buildPublicRpcActivePayload();
      const seenScopes: string[] = [];

      // Block specifically on pdf_tok bucket even when IP bucket allows
      const tokBlockedAdmin = makeMockPublicAdminClient({
        rateLimitAllowed: (scopeKey) => {
          seenScopes.push(scopeKey);
          return !scopeKey.startsWith("pdf_tok:");
        },
        rpcHandler: async () => ({ data: activeFixture.rpcPayload, error: null }),
      });

      const rlRes = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.40"),
        deps: { adminClient: tokBlockedAdmin as never },
      });
      expect(rlRes.status).toBe("rate_limited");
      expect(seenScopes.some((s) => s.startsWith("pdf:"))).toBe(true);
      expect(seenScopes.some((s) => s.startsWith("pdf_tok:"))).toBe(true);

      // Storage failure does NOT record pdf_downloaded telemetry
      const storageFailFns: string[] = [];
      const storageFailAdmin = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          storageFailFns.push(fn);
          if (fn === "get_public_proposal_by_token") {
            return { data: activeFixture.rpcPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: { access_state: "active", pdf: activeFixture.pdfRecord },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        downloadHandler: async () => ({
          data: null,
          error: { message: "object missing" },
        }),
      });
      const storageErrRes = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.41"),
        deps: { adminClient: storageFailAdmin as never },
      });
      expect(storageErrRes.status).toBe("error");
      expect(storageFailFns).not.toContain("record_public_proposal_event_atomic");
    });

    it("S4264-04: /proposal/[token] sets Referrer-Policy, X-Robots-Tag, nosniff, no-store headers and logo referrerPolicy", async () => {
      expect(publicProposalMetadata.referrer).toBe("no-referrer");
      expect(publicProposalMetadata.robots).toEqual({
        index: false,
        follow: false,
      });

      const headerRules = await nextConfig.headers?.();
      const proposalRule = headerRules?.find((r) => r.source === "/proposal/:path*");
      expect(proposalRule?.headers).toEqual(
        expect.arrayContaining([
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Cache-Control", value: "private, no-store, max-age=0" },
        ])
      );

      const proxyRes = await proxy(
        new NextRequest("https://app.swaffysolar.test/proposal/test_token_123")
      );
      expect(proxyRes.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(proxyRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(proxyRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(proxyRes.headers.get("Cache-Control")).toContain("no-store");

      const fixture = buildPublicRpcActivePayload({
        company_logo_url: "https://cdn.example.com/logo.png",
      });
      const html = renderToStaticMarkup(
        createElement(PublicProposalClient, {
          token: "sample_valid_public_token_12345678901234567890",
          proposal: {
            accessState: "active",
            canRespond: true,
            allowPdfDownload: true,
            pdfAvailable: true,
            snapshotHash: fixture.snapshotHash,
            expiresAt: "2026-12-31T23:59:59Z",
            quotationStatus: "sent",
            snapshot: buildOfficialPdfSnapshotPayload({
              quotation: makeQuotationFixture({
                company_logo_url: "https://cdn.example.com/logo.png",
              }),
              lineItems: makeLineItemsFixture(),
              customCharges: makeCustomChargesFixture(),
            }),
            latestResponse: null,
          },
        })
      );
      expect(html).toContain('referrerPolicy="no-referrer"');
    });

    it("S4264-05: enforces 90-day share-link cap consistently and maps expired-validity share errors", () => {
      expect(
        createQuotationShareLinkSchema.safeParse({
          quotationId: QUOTE_ID,
          expiresInDays: 91,
        }).success
      ).toBe(false);
      expect(
        createQuotationShareLinkSchema.safeParse({
          quotationId: QUOTE_ID,
          expiresInDays: 90,
        }).success
      ).toBe(true);

      const sharePanelSource = fs.readFileSync(
        path.join(
          process.cwd(),
          "src",
          "components",
          "quotations",
          "QuotationSharePanel.tsx"
        ),
        "utf8"
      );
      expect(sharePanelSource).toContain("daysParsed > 90");
      expect(sharePanelSource).not.toContain("daysParsed > 365");
      expect(sharePanelSource).toContain("max={90}");

      expect(
        mapQuotationDbError(
          "This quotation has passed its validity date and cannot be shared."
        )
      ).toContain("passed its validity date");
    });

    it("S4264-06 & S4264-07: column-level authenticated GRANTs exclude sensitive columns and get_public_proposal_by_token strips internal UUIDs", () => {
      const migrationSql = fs.readFileSync(
        path.join(
          process.cwd(),
          "supabase",
          "migrations",
          "20261210000014_quotation_pdf_and_sharing.sql"
        ),
        "utf8"
      );

      // Extract Section 7 Grants block (strip SQL comments)
      const grantsStart = migrationSql.indexOf("-- 7. Enable RLS");
      const grantsEnd = migrationSql.indexOf("-- A. QUOTATION PDF DOCUMENTS");
      const grantsBlock = migrationSql
        .slice(grantsStart, grantsEnd)
        .replace(/--.*$/gm, "");

      expect(grantsBlock).not.toMatch(
        /GRANT SELECT ON public\.(quotation_share_links|quotation_customer_responses|quotation_share_events)\s+TO\s+authenticated/
      );
      expect(grantsBlock).not.toContain("token_hash");
      expect(grantsBlock).not.toContain("ip_hash");
      expect(grantsBlock).not.toContain("user_agent");
      expect(grantsBlock).not.toContain("submission_token");
      expect(grantsBlock).toContain("token_hint");
      expect(grantsBlock).toContain("responder_name");
      expect(grantsBlock).toContain("event_type");

      // Extract get_public_proposal_by_token body
      const rpcStart = migrationSql.indexOf(
        "CREATE OR REPLACE FUNCTION public.get_public_proposal_by_token("
      );
      const rpcEnd = migrationSql.indexOf(
        "ALTER FUNCTION public.get_public_proposal_by_token(text) OWNER TO postgres;"
      );
      const getRpcSql = migrationSql.slice(rpcStart, rpcEnd);

      expect(getRpcSql).not.toContain("'id', v_link.id");
      expect(getRpcSql).not.toContain("'customer_snapshot', v_quote.customer_snapshot,");
      expect(getRpcSql).not.toContain("'company_snapshot', v_quote.company_snapshot,");
      expect(getRpcSql).not.toContain("'site_survey_snapshot', v_quote.site_survey_snapshot,");
      expect(getRpcSql).toContain(
        "v_quote.customer_snapshot->'commercial_business_name'"
      );
      expect(getRpcSql).toContain("v_quote.company_snapshot->'city'");
      expect(getRpcSql).toContain("v_quote.site_survey_snapshot->'site_address'");
    });

    it("S4264-08: proxy IP extraction prefers trusted headers and PUBLIC_IP_HASH_SECRET has no fallback to service-role key", async () => {
      const spoofedHeaders = new Headers({
        "x-forwarded-for": "1.2.3.4, 198.51.100.55",
        "x-real-ip": "198.51.100.77",
      });
      expect(extractClientIpFromHeaders(spoofedHeaders)).toBe("198.51.100.77");

      const xffOnlyHeaders = new Headers({
        "x-forwarded-for": "1.2.3.4, 198.51.100.88",
      });
      expect(extractClientIpFromHeaders(xffOnlyHeaders)).toBe("198.51.100.88");

      const realEnvMod = await vi.importActual<typeof import("@/lib/env/server")>(
        "@/lib/env/server"
      );
      const prevSecret = process.env.PUBLIC_IP_HASH_SECRET;
      const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        delete process.env.PUBLIC_IP_HASH_SECRET;
        process.env.SUPABASE_SERVICE_ROLE_KEY = "some-service-role-key-that-must-not-be-used";
        expect(() => realEnvMod.getPublicIpHashSecret()).toThrow(
          /PUBLIC_IP_HASH_SECRET/i
        );
        process.env.PUBLIC_IP_HASH_SECRET = "too-short";
        expect(() => realEnvMod.getPublicIpHashSecret()).toThrow(
          /at least 32 characters/i
        );
      } finally {
        if (prevSecret === undefined) delete process.env.PUBLIC_IP_HASH_SECRET;
        else process.env.PUBLIC_IP_HASH_SECRET = prevSecret;
        if (prevServiceKey === undefined)
          delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      }
    });

    it("aligns get_public_proposal_by_token and buildOfficialPdfSnapshotPayload ordering when display_order ties disagree with created_at", async () => {
      const migrationSql = fs.readFileSync(
        path.join(
          process.cwd(),
          "supabase",
          "migrations",
          "20261210000014_quotation_pdf_and_sharing.sql"
        ),
        "utf8"
      );
      const rpcStart = migrationSql.indexOf(
        "CREATE OR REPLACE FUNCTION public.get_public_proposal_by_token("
      );
      const rpcEnd = migrationSql.indexOf(
        "ALTER FUNCTION public.get_public_proposal_by_token(text) OWNER TO postgres;"
      );
      const getRpcSql = migrationSql.slice(rpcStart, rpcEnd);

      expect(getRpcSql).toContain("ORDER BY li.display_order ASC, li.id ASC");
      expect(getRpcSql).toContain("ORDER BY cc.display_order ASC, cc.id ASC");
      expect(getRpcSql).not.toContain("ORDER BY li.display_order ASC, li.created_at ASC");
      expect(getRpcSql).not.toContain("ORDER BY cc.display_order ASC, cc.created_at ASC");
      expect(getRpcSql).not.toContain("'id', li.id");
      expect(getRpcSql).not.toContain("'id', cc.id");

      const quotation = makeQuotationFixture({
        status: "sent",
        subtotal_inr: 345000,
        taxable_amount_inr: 345000,
        cgst_inr: 22950,
        sgst_inr: 22950,
        igst_inr: 0,
        total_tax_inr: 45900,
        grand_total_inr: 390900,
        advance_amount_inr: 117270,
        balance_amount_inr: 273630,
      });

      const baseItem = makeLineItemsFixture()[0]!;
      const lineItemsCreatedOrder: Tables<"quotation_line_items">[] = [
        {
          ...baseItem,
          id: "bbbbbbbb-2222-4222-8222-222222222222",
          product_name: "On-Grid Inverter 5kW",
          sku: "INV-5KW",
          display_order: 0,
          created_at: "2026-12-09T09:00:00Z",
        },
        {
          ...baseItem,
          id: "aaaaaaaa-1111-4111-8111-111111111111",
          product_name: "Mono PERC 550W",
          sku: "MOD-550",
          display_order: 0,
          created_at: "2026-12-09T09:05:00Z",
        },
        {
          ...baseItem,
          id: "99999999-3333-4333-8333-333333333333",
          product_name: "DC Distribution Box",
          sku: "DCDB-1",
          display_order: 1,
          created_at: "2026-12-09T08:50:00Z",
        },
      ];

      const baseCharge = makeCustomChargesFixture()[0]!;
      const customChargesCreatedOrder: Tables<"quotation_custom_charges">[] = [
        {
          ...baseCharge,
          id: "dddddddd-2222-4222-8222-222222222222",
          name: "Freight & Site Delivery",
          display_order: 0,
          created_at: "2026-12-09T09:00:00Z",
        },
        {
          ...baseCharge,
          id: "cccccccc-1111-4111-8111-111111111111",
          name: "BOS & Earthing Kit",
          display_order: 0,
          created_at: "2026-12-09T09:05:00Z",
        },
        {
          ...baseCharge,
          id: "11111111-3333-4333-8333-333333333333",
          name: "DISCOM Net-Metering Liaison",
          display_order: 1,
          created_at: "2026-12-09T08:50:00Z",
        },
      ];

      const officialSnapshot = buildOfficialPdfSnapshotPayload({
        quotation,
        lineItems: lineItemsCreatedOrder,
        customCharges: customChargesCreatedOrder,
      });
      const officialHash = computeCanonicalPdfSnapshotHash(officialSnapshot);

      // Official snapshot order must be (display_order ASC, id ASC) regardless of created_at
      expect(officialSnapshot.lineItems.map((li) => li.productName)).toEqual([
        "Mono PERC 550W",
        "On-Grid Inverter 5kW",
        "DC Distribution Box",
      ]);
      expect(officialSnapshot.customCharges.map((cc) => cc.name)).toEqual([
        "BOS & Earthing Kit",
        "Freight & Site Delivery",
        "DISCOM Net-Metering Liaison",
      ]);

      // Mixed-case UUID ids sort identically to PostgreSQL lowercase uuid order
      const mixedCaseOfficial = buildOfficialPdfSnapshotPayload({
        quotation,
        lineItems: lineItemsCreatedOrder.map((li, i) =>
          i === 1 ? { ...li, id: li.id.toUpperCase() } : li
        ),
        customCharges: customChargesCreatedOrder,
      });
      expect(computeCanonicalPdfSnapshotHash(mixedCaseOfficial)).toBe(officialHash);

      const stripLineItemId = (li: Tables<"quotation_line_items">) => ({
        display_order: li.display_order,
        item_source: li.item_source,
        product_name: li.product_name,
        sku: li.sku,
        category: li.category,
        brand: li.brand,
        model_number: li.model_number,
        description: li.description,
        unit_of_measure: li.unit_of_measure,
        specifications: li.specifications,
        quantity: li.quantity,
        unit_selling_price_inr: li.unit_selling_price_inr,
        discount_pct: li.discount_pct,
        discount_amount_inr: li.discount_amount_inr,
        line_subtotal_inr: li.line_subtotal_inr,
        tax_rate_pct: li.tax_rate_pct,
        tax_amount_inr: li.tax_amount_inr,
        line_total_inr: li.line_total_inr,
      });
      const stripChargeId = (cc: Tables<"quotation_custom_charges">) => ({
        display_order: cc.display_order,
        charge_category: cc.charge_category,
        name: cc.name,
        description: cc.description,
        unit: cc.unit,
        quantity: cc.quantity,
        unit_price_inr: cc.unit_price_inr,
        discount_pct: cc.discount_pct,
        discount_amount_inr: cc.discount_amount_inr,
        subtotal_inr: cc.subtotal_inr,
        tax_rate_pct: cc.tax_rate_pct,
        tax_amount_inr: cc.tax_amount_inr,
        total_inr: cc.total_inr,
      });

      const sortBySqlRule = <T extends { display_order: number; id: string }>(rows: T[]) =>
        [...rows].sort((a, b) =>
          a.display_order !== b.display_order
            ? a.display_order - b.display_order
            : a.id.toLowerCase() < b.id.toLowerCase()
              ? -1
              : a.id.toLowerCase() > b.id.toLowerCase()
                ? 1
                : 0
        );

      const rawToken = generateRawShareToken();
      const pdfBytes = Buffer.from("%PDF-1.4\n%aligned-ordering-test\n%%EOF\n");
      const pdfSha = crypto.createHash("sha256").update(pdfBytes).digest("hex");

      const baseRpcPayload = buildPublicRpcActivePayload().rpcPayload;
      const makeAlignedRpcPayload = (
        rpcItems: ReturnType<typeof stripLineItemId>[],
        rpcCharges: ReturnType<typeof stripChargeId>[]
      ) => ({
        ...baseRpcPayload,
        quotation: {
          ...baseRpcPayload.quotation,
          subtotal_inr: quotation.subtotal_inr,
          taxable_amount_inr: quotation.taxable_amount_inr,
          cgst_inr: quotation.cgst_inr,
          sgst_inr: quotation.sgst_inr,
          igst_inr: quotation.igst_inr,
          total_tax_inr: quotation.total_tax_inr,
          grand_total_inr: quotation.grand_total_inr,
          advance_amount_inr: quotation.advance_amount_inr,
          balance_amount_inr: quotation.balance_amount_inr,
        },
        line_items: rpcItems,
        custom_charges: rpcCharges,
        pdf_document: {
          revision_number: quotation.revision_number,
          snapshot_hash: officialHash,
          file_size_bytes: pdfBytes.byteLength,
        },
      });

      const alignedPayload = makeAlignedRpcPayload(
        sortBySqlRule(lineItemsCreatedOrder).map(stripLineItemId),
        sortBySqlRule(customChargesCreatedOrder).map(stripChargeId)
      );

      const alignedAdmin = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: alignedPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: {
                access_state: "active",
                pdf: {
                  storage_bucket: QUOTATION_PDF_BUCKET,
                  storage_path: `${COMPANY_ID}/${QUOTE_ID}/rev-1.pdf`,
                  quotation_number: quotation.quotation_number,
                  revision_number: quotation.revision_number,
                  snapshot_hash: officialHash,
                  pdf_sha256: pdfSha,
                  file_size_bytes: pdfBytes.byteLength,
                },
              },
              error: null,
            };
          }
          if (fn === "record_public_proposal_event_atomic") {
            return { data: { access_state: "active" }, error: null };
          }
          return { data: null, error: null };
        },
        downloadHandler: async () => ({
          data: { arrayBuffer: async () => Uint8Array.from(pdfBytes).buffer },
          error: null,
        }),
      });

      const viewRes = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("198.51.100.60"),
        deps: { adminClient: alignedAdmin as never },
      });

      expect(viewRes.accessState).toBe("active");
      if (viewRes.accessState === "active") {
        expect(viewRes.pdfAvailable).toBe(true);
        expect(viewRes.snapshotHash).toBe(officialHash);
        expect(viewRes.snapshot.lineItems).toEqual(officialSnapshot.lineItems);
        expect(viewRes.snapshot.customCharges).toEqual(officialSnapshot.customCharges);
      }

      const pdfRes = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.60"),
        deps: { adminClient: alignedAdmin as never },
      });
      expect(pdfRes.status).toBe("ok");

      // Contrast: legacy `(display_order ASC, created_at ASC)` ordering causes hash mismatch (409)
      const legacyPayload = makeAlignedRpcPayload(
        [...lineItemsCreatedOrder]
          .sort((a, b) =>
            a.display_order !== b.display_order
              ? a.display_order - b.display_order
              : a.created_at.localeCompare(b.created_at)
          )
          .map(stripLineItemId),
        [...customChargesCreatedOrder]
          .sort((a, b) =>
            a.display_order !== b.display_order
              ? a.display_order - b.display_order
              : a.created_at.localeCompare(b.created_at)
          )
          .map(stripChargeId)
      );
      const legacyAdmin = makeMockPublicAdminClient({
        rpcHandler: async (fn) => {
          if (fn === "get_public_proposal_by_token") {
            return { data: legacyPayload, error: null };
          }
          if (fn === "get_public_proposal_pdf_source") {
            return {
              data: {
                access_state: "active",
                pdf: {
                  storage_bucket: QUOTATION_PDF_BUCKET,
                  storage_path: `${COMPANY_ID}/${QUOTE_ID}/rev-1.pdf`,
                  quotation_number: quotation.quotation_number,
                  revision_number: quotation.revision_number,
                  snapshot_hash: officialHash,
                  pdf_sha256: pdfSha,
                  file_size_bytes: pdfBytes.byteLength,
                },
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });

      const legacyView = await loadPublicProposalByRawToken({
        rawToken,
        ipHash: hashClientIp("198.51.100.61"),
        recordViewEvent: false,
        deps: { adminClient: legacyAdmin as never },
      });
      expect(legacyView.accessState).toBe("active");
      if (legacyView.accessState === "active") {
        expect(legacyView.snapshotHash).not.toBe(officialHash);
        expect(legacyView.pdfAvailable).toBe(false);
      }

      const legacyPdfRes = await downloadPublicProposalPdf({
        rawToken,
        ipHash: hashClientIp("198.51.100.61"),
        deps: { adminClient: legacyAdmin as never },
      });
      expect(legacyPdfRes.status).toBe("conflict");
    });
  });
});
