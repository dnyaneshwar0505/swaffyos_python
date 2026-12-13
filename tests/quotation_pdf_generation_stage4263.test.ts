/**
 * STAGE 4.2.6.3 TESTS — OFFICIAL QUOTATION PDF RENDERING, SNAPSHOT HASHING,
 * SSRF HARDENING, AUTHORIZATION, ATOMIC PERSISTENCE & COMPENSATING RECOVERY
 *
 * IMPORTANT SCOPE NOTE:
 * - PDF rendering, canonical hashing, currency checks, and header-label tests
 *   invoke real Node.js logic and `@react-pdf/renderer` + local Noto Sans TTFs.
 * - SSRF DNS/HTTP tests exercise real `resolveSafePdfLogoSource()` validation,
 *   IPv4/IPv6 CIDR classification, pinning `lookup` hooks, streaming size
 *   cutoff, and PNG/JPEG magic-byte validation with mocked DNS/HTTPS sockets.
 * - Storage, RPC, authorization, and recovery tests execute against mocked
 *   Supabase SSR / Admin clients and mocked Storage buckets in memory. They do
 *   NOT prove live PostgreSQL RLS, triggers, PostgREST, or Supabase Storage
 *   enforcement until migrations 0012–0014 are applied to a live database.
 */
import { EventEmitter } from "node:events";
import zlib from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

import { GET as getQuotationPdfRoute } from "@/app/api/quotations/[id]/pdf/route";
import { QuotationPdfPanel } from "@/components/quotations/QuotationPdfPanel";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import { generateQuotationPdfAction } from "@/lib/quotations/actions";
import {
  MAX_LOGO_BYTES,
  isPublicIpAddress,
  renderOfficialQuotationPdfBuffer,
  resolveSafePdfLogoSource,
} from "@/lib/quotations/pdf/render";
import {
  buildOfficialPdfSnapshotPayload,
  canonicalizeJsonValue,
  computeCanonicalPdfSnapshotHash,
  computeSha256Hex,
} from "@/lib/quotations/pdf/snapshot";
import {
  downloadAuthorizedQuotationPdf,
  generateAndStoreOfficialQuotationPdf,
} from "@/lib/quotations/pdf/storage";
import { generateQuotationPdfSchema } from "@/schemas/quotations";
import type { Tables } from "@/types/database";

const COMPANY_A_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_B_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const QUOTE_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_QUOTE_ID = "44444444-4444-4444-8444-444444444445";
const LEAD_ID = "55555555-5555-4555-8555-555555555555";
const DOC_ID_1 = "66666666-6666-4666-8666-666666666666";
const DOC_ID_2 = "77777777-7777-4777-8777-777777777777";
const SUB_TOKEN_1 = "88888888-8888-4888-8888-888888888888";

const VALID_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0x00, 0x00, 0x00, 0x0d]),
  Buffer.from("IHDR", "ascii"),
  Buffer.alloc(17, 0x01),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from("IEND", "ascii"),
  Buffer.from([0xae, 0x42, 0x60, 0x82]),
]);

const VALID_JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from("JFIF", "ascii"),
  Buffer.alloc(16, 0x11),
  Buffer.from([0xff, 0xd9]),
]);

function makeQuotationRow(
  overrides: Partial<Tables<"quotations">> = {}
): Tables<"quotations"> {
  return {
    id: QUOTE_ID,
    company_id: COMPANY_A_ID,
    quotation_group_id: "99999999-9999-4999-8999-999999999999",
    parent_quotation_id: null,
    base_quotation_number: "QT-2026-0001",
    quotation_number: "QT-2026-0001",
    revision_number: 1,
    is_latest_revision: true,
    lead_id: LEAD_ID,
    site_survey_id: null,
    solar_calculation_id: null,
    segment: "residential",
    title: "5 kW Rooftop On-Grid Solar Proposal",
    status: "sent",
    assigned_to: USER_ID,
    customer_name: "Aarav Deshmukh",
    customer_contact_person: "Aarav Deshmukh",
    customer_email: "aarav@example.com",
    customer_phone: "+91 9876543210",
    customer_address: "42 Solar Park Road",
    customer_city: "Pune",
    customer_state: "Maharashtra",
    customer_gstin: null,
    customer_snapshot: { commercial_business_name: null },
    company_legal_name: "Surya Grid EPC Pvt Ltd",
    company_gstin: "27AABCU9603R1ZM",
    company_registered_address: "100 Baner Highway, Pune",
    company_contact_email: "proposals@suryagrid.example",
    company_contact_phone: "+91 20 5550123",
    company_logo_url: null,
    company_primary_color: "#B45309",
    company_signatory_name: "Vikram Kulkarni",
    company_signatory_designation: "Director — Projects",
    company_snapshot: { city: "Pune", state: "Maharashtra", pin_code: "411045" },
    system_capacity_kw: 5,
    panel_summary: "550Wp Mono-PERC Half-Cut (9 Nos)",
    inverter_summary: "5 kW On-Grid Three-Phase Inverter",
    estimated_monthly_generation_kwh: 600,
    estimated_annual_generation_kwh: 7200,
    technical_assumptions_snapshot: { segment: "residential" },
    calculator_snapshot: {
      outputs: { paybackYears: 3.4, estimatedAnnualSavingsInr: 58000 },
    },
    site_survey_snapshot: {
      roof_type: "rcc_flat",
      available_roof_area_sqft: 550,
      discom_name: "MSEDCL",
      sanctioned_load_kw: 6,
    },
    currency_code: "INR",
    tax_mode: "intra_state_cgst_sgst",
    subtotal_inr: 250000,
    discount_inr: 10000,
    taxable_amount_inr: 240000,
    cgst_inr: 16560,
    sgst_inr: 16560,
    igst_inr: 0,
    total_tax_inr: 33120,
    grand_total_inr: 273120,
    advance_amount_inr: 81936,
    balance_amount_inr: 191184,
    indicative_subsidy_inr: 78000,
    subsidy_snapshot: {
      applicable: true,
      scheme_name: "PM Surya Ghar Muft Bijli Yojana (Indicative)",
      indicative_subsidy_inr: 78000,
      epc_invoice_total_inr: 273120,
      indicative_net_customer_outlay_inr: 195120,
      eligibility_confirmed: true,
      disclaimer:
        "Subsidy remains subject to final DISCOM & government portal disbursement; GST invoice total reflects full EPC contract value.",
    },
    payment_milestones_snapshot: [
      { label: "Booking Advance", percentage: 30 },
      { label: "Material Dispatch", percentage: 50 },
      { label: "Commissioning", percentage: 20 },
    ],
    customer_notes: "Includes net-metering liaison support.",
    terms_and_conditions:
      "1. Warranty per OEM datasheet.\n2. Net-metering timeline subject to DISCOM.",
    footer_text: "Thank you for choosing Surya Grid EPC.",
    internal_review_notes: "SECRET_INTERNAL_MARGIN_NOTE_DO_NOT_LEAK",
    issue_date: "2026-12-10",
    valid_until: "2026-12-31",
    submitted_for_review_at: "2026-12-09T10:00:00Z",
    submitted_for_review_by: USER_ID,
    approved_at: "2026-12-09T12:00:00Z",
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

function makeLineItemRow(
  idx: number,
  overrides: Partial<Tables<"quotation_line_items">> = {}
): Tables<"quotation_line_items"> {
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(idx).padStart(12, "0")}`,
    company_id: COMPANY_A_ID,
    quotation_id: QUOTE_ID,
    company_product_id: null,
    item_source: "product",
    product_name: `550Wp Solar PV Module #${idx}`,
    sku: `MOD-550-${idx}`,
    category: "solar_panel",
    brand: "PremierSolar",
    model_number: "PS-550M",
    description:
      "Tier-1 monocrystalline PERC module with 25-year performance warranty.",
    unit_of_measure: "nos",
    specifications: { wattage_wp: 550, efficiency_pct: 21.3 },
    quantity: 9,
    unit_selling_price_inr: 15000,
    discount_pct: 0,
    discount_amount_inr: 0,
    line_subtotal_inr: 135000,
    tax_rate_pct: 12,
    tax_amount_inr: 16200,
    line_total_inr: 151200,
    display_order: idx,
    created_at: "2026-12-09T09:05:00Z",
    updated_at: "2026-12-09T09:05:00Z",
    ...overrides,
  };
}

function makeCustomChargeRow(
  idx: number,
  overrides: Partial<Tables<"quotation_custom_charges">> = {}
): Tables<"quotation_custom_charges"> {
  return {
    id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(idx).padStart(12, "0")}`,
    company_id: COMPANY_A_ID,
    quotation_id: QUOTE_ID,
    charge_category: "installation",
    name: `Installation & Commissioning #${idx}`,
    description:
      "Complete rooftop mounting, DC/AC cabling, earthing and testing.",
    unit: "lot",
    quantity: 1,
    unit_price_inr: 25000,
    discount_pct: 0,
    discount_amount_inr: 0,
    subtotal_inr: 25000,
    tax_rate_pct: 18,
    tax_amount_inr: 4500,
    total_inr: 29500,
    display_order: idx,
    created_at: "2026-12-09T09:06:00Z",
    updated_at: "2026-12-09T09:06:00Z",
    ...overrides,
  };
}

function countPdfPages(buffer: Buffer): number {
  const text = buffer.toString("latin1");
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

function extractDecompressedPdfStreams(buffer: Buffer): string {
  const raw = buffer.toString("latin1");
  const chunks: string[] = [];
  const regex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const streamBytes = Buffer.from(match[1]!, "latin1");
    try {
      chunks.push(zlib.inflateSync(streamBytes).toString("utf8"));
    } catch {
      chunks.push(match[1]!);
    }
  }
  return chunks.join("\n");
}

function decodeUtf16Hex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 3 < clean.length; i += 4) {
    out += String.fromCharCode(Number.parseInt(clean.slice(i, i + 4), 16));
  }
  return out;
}

function parseToUnicodeCmap(cmapText: string): Map<string, string> {
  const map = new Map<string, string>();
  const rangeRegex =
    /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/g;
  let rangeMatch: RegExpExecArray | null;
  while ((rangeMatch = rangeRegex.exec(cmapText)) !== null) {
    const startCid = Number.parseInt(rangeMatch[1]!, 16);
    const body = rangeMatch[3]!;
    const itemRegex = /<([0-9a-fA-F\s]+)>/g;
    let itemMatch: RegExpExecArray | null;
    let offset = 0;
    while ((itemMatch = itemRegex.exec(body)) !== null) {
      const cidHex = (startCid + offset).toString(16).padStart(4, "0");
      map.set(cidHex.toLowerCase(), decodeUtf16Hex(itemMatch[1]!));
      offset += 1;
    }
  }
  return map;
}

/**
 * Decodes real `@react-pdf/renderer` PDF content streams via each embedded
 * subset font's `/ToUnicode` CMap so text assertions validate rendered PDF bytes.
 */
function extractDecodedPdfText(buffer: Buffer): string {
  const raw = buffer.toString("latin1");
  const objects = new Map<number, string>();
  const streams = new Map<number, string>();

  const objRegex = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objRegex.exec(raw)) !== null) {
    const objId = Number(objMatch[1]);
    const body = objMatch[2]!;
    objects.set(objId, body);

    const streamMatch = /stream\r?\n([\s\S]*?)\r?\nendstream/.exec(body);
    if (streamMatch) {
      const streamBytes = Buffer.from(streamMatch[1]!, "latin1");
      try {
        streams.set(objId, zlib.inflateSync(streamBytes).toString("utf8"));
      } catch {
        streams.set(objId, streamMatch[1]!);
      }
    }
  }

  const fontObjToCmap = new Map<number, Map<string, string>>();
  for (const [objId, body] of objects.entries()) {
    const toUnicodeMatch = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
    if (toUnicodeMatch) {
      const cmapStream = streams.get(Number(toUnicodeMatch[1]));
      if (cmapStream) {
        fontObjToCmap.set(objId, parseToUnicodeCmap(cmapStream));
      }
    }
  }

  const fontNameToCmap = new Map<string, Map<string, string>>();
  const fontRefRegex = /\/(F\d+)\s+(\d+)\s+0\s+R/g;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = fontRefRegex.exec(raw)) !== null) {
    const cmap = fontObjToCmap.get(Number(refMatch[2]));
    if (cmap) {
      fontNameToCmap.set(refMatch[1]!, cmap);
    }
  }

  const decodedParts: string[] = [];
  for (const streamText of streams.values()) {
    if (streamText.includes("/CIDInit")) continue;
    let activeFont = "F1";
    const tokenRegex = /\/(F\d+)\s+[\d.]+\s+Tf|<([0-9a-fA-F]+)>/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRegex.exec(streamText)) !== null) {
      if (tok[1]) {
        activeFont = tok[1];
        continue;
      }
      if (tok[2]) {
        const cmap = fontNameToCmap.get(activeFont);
        const hex = tok[2].toLowerCase();
        if (cmap && hex.length % 4 === 0) {
          let segment = "";
          for (let i = 0; i < hex.length; i += 4) {
            segment += cmap.get(hex.slice(i, i + 4)) ?? "";
          }
          decodedParts.push(segment);
        }
      }
    }
  }

  return decodedParts.join("");
}

function makeAuthContext(
  role: WorkspaceAuthorizationContext["role"] = "sales_manager",
  companyId = COMPANY_A_ID,
  status: WorkspaceAuthorizationContext["status"] = "active"
): WorkspaceAuthorizationContext {
  return {
    userId: USER_ID,
    companyId,
    role,
    status,
  };
}

function createMockHttpsRequest(config: {
  statusCode?: number;
  headers?: Record<string, string>;
  chunks: Buffer[];
  onPinnedLookup?: (pinnedAddress: string, family: number, opts: unknown) => void;
  onDestroy?: () => void;
}) {
  return ((options: Record<string, unknown>, callback: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: () => void;
    };
    const res = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headers: Record<string, string>;
      resume: () => void;
      destroy: () => void;
    };
    res.statusCode = config.statusCode ?? 200;
    res.headers = config.headers ?? {};

    let destroyed = false;
    req.destroy = () => {
      if (!destroyed) {
        destroyed = true;
        config.onDestroy?.();
      }
    };
    res.resume = () => {};
    res.destroy = () => {
      if (!destroyed) {
        destroyed = true;
        config.onDestroy?.();
      }
    };

    req.end = () => {
      const lookupFn = options.lookup as
        | ((
            host: string,
            opts: unknown,
            cb: (err: Error | null, addr: unknown, fam?: number) => void
          ) => void)
        | undefined;
      if (lookupFn) {
        lookupFn(String(options.hostname ?? ""), { all: true }, (_err, resAddr) => {
          const arr = resAddr as Array<{ address: string; family: number }>;
          if (Array.isArray(arr) && arr[0]) {
            config.onPinnedLookup?.(arr[0].address, arr[0].family, options);
          }
        });
      }

      queueMicrotask(() => {
        if (destroyed) return;
        callback(res);
        for (const chunk of config.chunks) {
          if (destroyed) return;
          res.emit("data", chunk);
        }
        if (!destroyed) {
          res.emit("end");
        }
      });
    };

    return req;
  }) as unknown as NonNullable<
    Parameters<typeof resolveSafePdfLogoSource>[1]
  >["requestHttps"];
}

interface MockStoragePipelineOptions {
  quotation?: Tables<"quotations"> | null;
  liveQuoteAtRpc?: Tables<"quotations"> | null;
  lineItems?: Tables<"quotation_line_items">[];
  customCharges?: Tables<"quotation_custom_charges">[];
  existingDocs?: Tables<"quotation_pdf_documents">[];
  idempotencyHit?: {
    quotation_id: string;
    resource_id: string;
    response_message: string;
  } | null;
  uploadError?: { message: string } | null;
  rpcError?: { message: string; code?: string } | null;
  activityInsertError?: { message: string; code?: string } | null;
  idempotencyInsertError?: { message: string; code?: string } | null;
  winnerAfter23505?: Tables<"quotation_pdf_documents"> | null;
  removeError?: { message: string } | null;
  downloadBlobBytes?: Buffer | null;
  downloadError?: { message: string } | null;
}

function createMockClients(opts: MockStoragePipelineOptions) {
  const uploadedFiles = new Map<string, Buffer>();
  const removedPaths: string[] = [];
  const insertedDocs: Array<Record<string, unknown>> = [];
  const leadActivitiesInserted: Array<Record<string, unknown>> = [];
  const idempotencyInserted: Array<Record<string, unknown>> = [];
  let rpcCalls = 0;

  const docsList = [...(opts.existingDocs ?? [])];

  const makeQueryChain = (table: string) => {
    const filters: Record<string, unknown> = {};
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      },
      order: () => chain,
      maybeSingle: async () => {
        if (table === "quotations") {
          const q = opts.quotation ?? null;
          if (
            q &&
            filters.company_id === q.company_id &&
            filters.id === q.id
          ) {
            return { data: q, error: null };
          }
          return { data: null, error: null };
        }
        if (table === "quotation_action_idempotency") {
          return { data: opts.idempotencyHit ?? null, error: null };
        }
        if (table === "quotation_pdf_documents") {
          const found = docsList.find(
            (d) =>
              (!filters.company_id || d.company_id === filters.company_id) &&
              (!filters.quotation_id || d.quotation_id === filters.quotation_id) &&
              (!filters.snapshot_hash || d.snapshot_hash === filters.snapshot_hash) &&
              (!filters.id || d.id === filters.id) &&
              (filters.is_current === undefined || d.is_current === filters.is_current)
          );
          return { data: found ?? null, error: null };
        }
        if (table === "profiles") {
          return {
            data: { full_name: "Meera Nair", email: "meera@suryagrid.example" },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      then: (
        resolve: (val: { data: unknown[]; error: null }) => unknown
      ) => {
        if (table === "quotation_line_items") {
          return Promise.resolve({
            data: opts.lineItems ?? [],
            error: null,
          }).then(resolve);
        }
        if (table === "quotation_custom_charges") {
          return Promise.resolve({
            data: opts.customCharges ?? [],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      },
    };
    return chain;
  };

  const serverClient = {
    auth: { getUser: mockGetUser },
    from: (table: string) => makeQueryChain(table),
  };

  const adminClient = {
    storage: {
      from: () => ({
        upload: async (storagePath: string, bytes: Buffer) => {
          if (opts.uploadError) {
            return { data: null, error: opts.uploadError };
          }
          uploadedFiles.set(storagePath, bytes);
          return { data: { path: storagePath }, error: null };
        },
        remove: async (paths: string[]) => {
          removedPaths.push(...paths);
          if (opts.removeError) {
            return { data: null, error: opts.removeError };
          }
          for (const p of paths) uploadedFiles.delete(p);
          return { data: paths, error: null };
        },
        download: async () => {
          if (opts.downloadError) {
            return { data: null, error: opts.downloadError };
          }
          const bytes = opts.downloadBlobBytes ?? Buffer.from("%PDF-1.3\n%%EOF");
          return {
            data: {
              arrayBuffer: async () =>
                bytes.buffer.slice(
                  bytes.byteOffset,
                  bytes.byteOffset + bytes.byteLength
                ),
            },
            error: null,
          };
        },
      }),
    },
    rpc: async (fnName: string, args: Record<string, unknown>) => {
      rpcCalls += 1;
      if (fnName !== "record_quotation_pdf_document_atomic") {
        return { data: null, error: { message: `Unknown RPC ${fnName}` } };
      }

      if (opts.rpcError) {
        if (opts.rpcError.code === "23505" && opts.winnerAfter23505) {
          docsList.push(opts.winnerAfter23505);
        }
        return { data: null, error: opts.rpcError };
      }

      const liveQuote = opts.liveQuoteAtRpc ?? opts.quotation;
      if (
        !liveQuote ||
        liveQuote.company_id !== args.p_company_id ||
        liveQuote.id !== args.p_quotation_id
      ) {
        return {
          data: null,
          error: {
            message: "Quotation was not found in your active workspace.",
          },
        };
      }

      if (
        liveQuote.status !== args.p_expected_status ||
        liveQuote.revision_number !== args.p_revision_number ||
        liveQuote.updated_at !== args.p_expected_updated_at
      ) {
        return {
          data: null,
          error: {
            code: "40001",
            message:
              "Quotation status or snapshot changed concurrently while generating the PDF. Please refresh and retry.",
          },
        };
      }

      if (opts.winnerAfter23505) {
        docsList.push(opts.winnerAfter23505);
        return {
          data: {
            already_applied: true,
            document: opts.winnerAfter23505,
            response_message: "Official PDF was already generated concurrently.",
          },
          error: null,
        };
      }

      // Simulate single-TX rollback if lead_activities or idempotency fails
      if (liveQuote.lead_id && opts.activityInsertError) {
        return { data: null, error: opts.activityInsertError };
      }
      if (args.p_submission_token && opts.idempotencyInsertError) {
        return { data: null, error: opts.idempotencyInsertError };
      }

      const newDoc: Tables<"quotation_pdf_documents"> = {
        id: String(args.p_document_id),
        company_id: String(args.p_company_id),
        quotation_id: String(args.p_quotation_id),
        revision_number: Number(args.p_revision_number),
        snapshot_hash: String(args.p_snapshot_hash),
        pdf_sha256: String(args.p_pdf_sha256),
        template_version: String(args.p_template_version),
        includes_payment_instructions: false,
        storage_bucket: "quotation-pdfs",
        storage_path: `${args.p_company_id}/${args.p_document_id}.pdf`,
        file_size_bytes: Number(args.p_file_size_bytes),
        is_current: true,
        created_by: String(args.p_actor_user_id),
        created_at: "2026-12-10T10:00:00Z",
      };

      for (const prev of docsList) {
        if (
          prev.company_id === newDoc.company_id &&
          prev.quotation_id === newDoc.quotation_id
        ) {
          prev.is_current = false;
        }
      }
      insertedDocs.push(newDoc as unknown as Record<string, unknown>);
      docsList.push(newDoc);

      if (liveQuote.lead_id) {
        leadActivitiesInserted.push({
          company_id: liveQuote.company_id,
          lead_id: liveQuote.lead_id,
          actor_user_id: String(args.p_actor_user_id),
          activity_type: "quotation_pdf_generated",
          metadata: {
            quotation_id: liveQuote.id,
            pdf_document_id: newDoc.id,
            snapshot_hash: newDoc.snapshot_hash,
            pdf_sha256: newDoc.pdf_sha256,
          },
        });
      }

      if (args.p_submission_token) {
        idempotencyInserted.push({
          company_id: liveQuote.company_id,
          action_name: "generate_pdf",
          submission_token: args.p_submission_token,
          quotation_id: liveQuote.id,
          resource_id: newDoc.id,
        });
      }

      const msg = `Official PDF generated for ${liveQuote.quotation_number} (Rev ${liveQuote.revision_number}).`;
      return {
        data: {
          already_applied: false,
          document: newDoc,
          response_message: msg,
        },
        error: null,
      };
    },
    from: (table: string) => makeQueryChain(table),
  };

  return {
    serverClient: serverClient as never,
    adminClient: adminClient as never,
    uploadedFiles,
    removedPaths,
    insertedDocs,
    leadActivitiesInserted,
    idempotencyInserted,
    getRpcCalls: () => rpcCalls,
  };
}

describe("Stage 4.2.6.3 Official PDF Snapshot, Hashing & Rendering", () => {
  it("computes deterministic canonical SHA-256 snapshot hashes and enforces INR + site-address consistency (F-04, F-05)", () => {
    const q = makeQuotationRow({
      site_survey_snapshot: {
        roof_type: "rcc_flat",
        available_roof_area_sqft: 550,
        discom_name: "MSEDCL",
        sanctioned_load_kw: 6,
        site_address: "Plot 19, MIDC Bhosari",
      },
    });
    const item1 = makeLineItemRow(1, { display_order: 1 });
    const item2 = makeLineItemRow(2, { display_order: 2 });
    const charge1 = makeCustomChargeRow(1, { display_order: 1 });

    const snapA = buildOfficialPdfSnapshotPayload({
      quotation: q,
      lineItems: [item1, item2],
      customCharges: [charge1],
    });
    const snapB = buildOfficialPdfSnapshotPayload({
      quotation: { ...q, updated_at: "2099-01-01T00:00:00Z" },
      lineItems: [item2, item1],
      customCharges: [charge1],
    });

    const hashA = computeCanonicalPdfSnapshotHash(snapA);
    const hashB = computeCanonicalPdfSnapshotHash(snapB);

    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);
    expect(snapA.system.siteAddress).toBe("Plot 19, MIDC Bhosari");
    expect(canonicalizeJsonValue({ b: 2, a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":2}'
    );

    // Site address identical to customer address is omitted from hashed DTO (F-05)
    const duplicateAddrSnap = buildOfficialPdfSnapshotPayload({
      quotation: makeQuotationRow({
        site_survey_snapshot: {
          site_address: "42 Solar Park Road",
        },
      }),
      lineItems: [item1],
      customCharges: [],
    });
    expect(duplicateAddrSnap.system.siteAddress).toBeNull();

    // Unsupported currency rejected explicitly inside buildOfficialPdfSnapshotPayload (F-05)
    expect(() =>
      buildOfficialPdfSnapshotPayload({
        quotation: makeQuotationRow({ currency_code: "USD" }),
        lineItems: [item1],
        customCharges: [],
      })
    ).toThrow(/Unsupported quotation currency/i);

    // Every eligible status gets its own distinct snapshot hash
    const statusHashes = new Set(
      (
        [
          { status: "approved", issue_date: null },
          { status: "sent", issue_date: "2026-12-10" },
          { status: "accepted", issue_date: "2026-12-10" },
          { status: "rejected", issue_date: "2026-12-10" },
          { status: "expired", issue_date: null },
          { status: "converted", issue_date: "2026-12-10" },
        ] as const
      ).map((override) =>
        computeCanonicalPdfSnapshotHash(
          buildOfficialPdfSnapshotPayload({
            quotation: makeQuotationRow(override),
            lineItems: [item1, item2],
            customCharges: [charge1],
          })
        )
      )
    );
    expect(statusHashes.size).toBe(6);
  });

  it(
    "renders accurate issue-date and lifecycle banners for approved, expired, sent, accepted, converted, and site address (F-04, F-05)",
    async () => {
      const item1 = makeLineItemRow(1);
      const charge1 = makeCustomChargeRow(1);

      // 1. Approved without issue date -> "Approved (Pending Send)"
      const approvedBuf = await renderOfficialQuotationPdfBuffer(
        buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationRow({
            status: "approved",
            issue_date: null,
            site_survey_snapshot: {
              site_address: "Plot 19, MIDC Bhosari",
              roof_type: "rcc_flat",
            },
          }),
          lineItems: [item1],
          customCharges: [charge1],
        })
      );
      const approvedText = extractDecodedPdfText(approvedBuf);
      expect(approvedText).toContain("Approved (Pending Send)");
      expect(approvedText).toContain("APPROVED PRE-ISSUE COPY");
      expect(approvedText).toContain("Plot 19, MIDC Bhosari");

      // 2. Expired without issue date -> "Not Issued" (NEVER "Approved (Pending Send)")
      const expiredBuf = await renderOfficialQuotationPdfBuffer(
        buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationRow({
            status: "expired",
            issue_date: null,
          }),
          lineItems: [item1],
          customCharges: [charge1],
        })
      );
      const expiredText = extractDecodedPdfText(expiredBuf);
      expect(expiredText).toContain("EXPIRED QUOTATION RECORD");
      expect(expiredText).toContain("Not Issued");
      expect(expiredText).not.toContain("Approved (Pending Send)");

      // 3. Sent with issue date
      const sentBuf = await renderOfficialQuotationPdfBuffer(
        buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationRow({
            status: "sent",
            issue_date: "2026-12-10",
          }),
          lineItems: [item1],
          customCharges: [charge1],
        })
      );
      const sentText = extractDecodedPdfText(sentBuf);
      expect(sentText).toContain("10 Dec 2026");
      expect(sentText).not.toContain("APPROVED PRE-ISSUE COPY");

      // 4. Accepted
      const acceptedBuf = await renderOfficialQuotationPdfBuffer(
        buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationRow({
            status: "accepted",
            issue_date: "2026-12-10",
          }),
          lineItems: [item1],
          customCharges: [charge1],
        })
      );
      expect(extractDecodedPdfText(acceptedBuf)).toContain(
        "ACCEPTED QUOTATION"
      );

      // 5. Converted
      const convertedBuf = await renderOfficialQuotationPdfBuffer(
        buildOfficialPdfSnapshotPayload({
          quotation: makeQuotationRow({
            status: "converted",
            issue_date: "2026-12-10",
          }),
          lineItems: [item1],
          customCharges: [charge1],
        })
      );
      expect(extractDecodedPdfText(convertedBuf)).toContain(
        "CONVERTED QUOTATION RECORD"
      );
    },
    15000
  );

  it(
    "renders valid residential PDF with ₹ currency, NotoSans font, subsidy separation, and strips internal notes",
    async () => {
      const q = makeQuotationRow({
        internal_review_notes: "SECRET_INTERNAL_MARGIN_NOTE_999",
      });
      const snap = buildOfficialPdfSnapshotPayload({
        quotation: q,
        lineItems: [makeLineItemRow(1)],
        customCharges: [makeCustomChargeRow(1)],
      });

      const buffer = await renderOfficialQuotationPdfBuffer(snap);
      expect(buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(buffer.toString("latin1")).toContain("%%EOF");
      expect(buffer.toString("latin1")).toContain("NotoSans");

      const decompressed = extractDecompressedPdfStreams(buffer);
      const decodedText = extractDecodedPdfText(buffer);
      expect(decompressed).not.toContain("SECRET_INTERNAL_MARGIN_NOTE_999");
      expect(decodedText).not.toContain("SECRET_INTERNAL_MARGIN_NOTE_999");
      expect(decodedText).not.toContain("purchase_cost");
      expect(decodedText).toContain("₹");
      expect(snap.subsidy.epcInvoiceTotalInr).toBe(273120);
      expect(snap.subsidy.indicativeSubsidyInr).toBe(78000);
      expect(snap.subsidy.indicativeNetCustomerOutlayInr).toBe(195120);
    },
    15000
  );

  it("forces commercial subsidy to zero and handles missing optional details without inventing fields", async () => {
    const q = makeQuotationRow({
      segment: "commercial",
      tax_mode: "inter_state_igst",
      cgst_inr: 0,
      sgst_inr: 0,
      igst_inr: 43200,
      total_tax_inr: 43200,
      grand_total_inr: 283200,
      indicative_subsidy_inr: 78000,
      company_gstin: null,
      company_registered_address: null,
      company_contact_email: null,
      company_contact_phone: null,
      company_signatory_name: null,
      company_signatory_designation: null,
      customer_contact_person: null,
      customer_email: null,
      customer_phone: null,
      customer_address: null,
      customer_city: null,
      customer_state: null,
      customer_gstin: "27AAECS1234F1Z5",
      customer_notes: null,
      terms_and_conditions: null,
      footer_text: null,
      payment_milestones_snapshot: [],
      site_survey_snapshot: {},
      calculator_snapshot: {},
    });

    const snap = buildOfficialPdfSnapshotPayload({
      quotation: q,
      lineItems: [makeLineItemRow(1)],
      customCharges: [],
    });

    expect(snap.subsidy.applicable).toBe(false);
    expect(snap.subsidy.indicativeSubsidyInr).toBe(0);
    expect(snap.company.gstin).toBeNull();
    expect(snap.customer.phone).toBeNull();

    const buffer = await renderOfficialQuotationPdfBuffer(snap);
    expect(buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(buffer.toString("latin1")).toContain("%%EOF");
  });

  it(
    "paginates multi-page quotations with long descriptions and unbroken SKUs cleanly",
    async () => {
      const q = makeQuotationRow({
        terms_and_conditions: Array.from(
          { length: 18 },
          (_, i) =>
            `Clause ${i + 1}: Standard EPC installation and grid-sync terms apply across multi-week execution.`
        ).join("\n"),
      });
      const manyItems = Array.from({ length: 24 }, (_, idx) =>
        makeLineItemRow(idx + 1, {
          sku: `VERYLONGUNBROKENSKU-${"X".repeat(40)}-${idx + 1}`,
          description:
            "Extended multi-line technical description detailing wind-load compliance, PID resistance, anti-reflective tempered glass, and MC4 IP68 junction box.",
        })
      );
      const manyCharges = Array.from({ length: 5 }, (_, idx) =>
        makeCustomChargeRow(idx + 1)
      );

      const snap = buildOfficialPdfSnapshotPayload({
        quotation: q,
        lineItems: manyItems,
        customCharges: manyCharges,
      });
      const buffer = await renderOfficialQuotationPdfBuffer(snap);

      expect(buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      expect(buffer.toString("latin1")).toContain("%%EOF");
      expect(countPdfPages(buffer)).toBeGreaterThan(1);
    },
    15000
  );

  it("blocks SSRF-prone URLs, IPv4/IPv6 special/mapped addresses, mixed/private DNS, redirects, stream overflows, and spoofed images (F-01)", async () => {
    // 1. Direct IP classification coverage
    for (const unsafeIp of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "64:ff9b::10.0.0.1",
      "2002:7f00:0001::1",
    ]) {
      expect(isPublicIpAddress(unsafeIp)).toBe(false);
    }
    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
    expect(isPublicIpAddress("2606:4700:4700::1111")).toBe(true);

    // 2. Unsafe URL strings never reach DNS/socket
    for (const unsafeUrl of [
      "http://example.com/logo.png",
      "https://user:pass@example.com/logo.png",
      "https://example.com:8443/logo.png",
      "https://localhost/logo.png",
      "https://127.0.0.1/logo.png",
      "https://[::]/logo.png",
      "https://[::1]/logo.png",
      "https://[::ffff:127.0.0.1]/logo.png",
      "https://[::ffff:10.0.0.1]/logo.png",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/internal.png",
      "https://100.64.0.5/cgnat.png",
      "https://198.18.0.5/bench.png",
      "https://224.0.0.1/multicast.png",
      "javascript:alert(1)",
      "11111111-1111-4111-8111-111111111111/logos/logo.png",
    ]) {
      expect(await resolveSafePdfLogoSource(unsafeUrl)).toBeNull();
    }

    // 3. DNS resolving to private address -> rejected without calling HTTPS request
    let networkCalled = false;
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "10.20.30.40", family: 4 }],
        requestHttps: (() => {
          networkCalled = true;
          throw new Error("Should not connect");
        }) as never,
      })
    ).toBeNull();
    expect(networkCalled).toBe(false);

    // 4. Mixed public + private DNS answers -> fail closed
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "::ffff:127.0.0.1", family: 6 },
        ],
        requestHttps: (() => {
          networkCalled = true;
          throw new Error("Should not connect");
        }) as never,
      })
    ).toBeNull();
    expect(networkCalled).toBe(false);

    // 5. Redirect (302) rejected
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 302,
          headers: { location: "https://other.example.com/logo.png" },
          chunks: [],
        }),
      })
    ).toBeNull();

    // 6. Oversized Content-Length rejected immediately before reading chunks
    let destroyedEarly = false;
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(MAX_LOGO_BYTES + 1),
          },
          chunks: [VALID_PNG_BYTES],
          onDestroy: () => {
            destroyedEarly = true;
          },
        }),
      })
    ).toBeNull();
    expect(destroyedEarly).toBe(true);

    // 7. Stream exceeding 512 KB without Content-Length aborted mid-stream
    let abortedStream = false;
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: { "content-type": "image/png" },
          chunks: [
            Buffer.alloc(300 * 1024, 0xaa),
            Buffer.alloc(300 * 1024, 0xbb),
          ],
          onDestroy: () => {
            abortedStream = true;
          },
        }),
      })
    ).toBeNull();
    expect(abortedStream).toBe(true);

    // 8. Spoofed / invalid / truncated magic bytes rejected even with image/png header
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: { "content-type": "image/png" },
          chunks: [Buffer.from("<html><body>not a png</body></html>")],
        }),
      })
    ).toBeNull();

    // Content-Type / magic-byte mismatch (JPEG bytes declared as image/png) rejected
    expect(
      await resolveSafePdfLogoSource("https://cdn.example.com/logo.png", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: { "content-type": "image/png" },
          chunks: [VALID_JPEG_BYTES],
        }),
      })
    ).toBeNull();

    // 9. Valid DNS pinning + valid PNG & valid JPEG accepted
    let pinnedIpUsed: string | null = null;
    let preservedServername: unknown = null;
    const pngUri = await resolveSafePdfLogoSource(
      "https://cdn.example.com/logo.png",
      {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: { "content-type": "image/png; charset=binary" },
          chunks: [VALID_PNG_BYTES],
          onPinnedLookup: (addr, _fam, opts) => {
            pinnedIpUsed = addr;
            preservedServername = (opts as Record<string, unknown>).servername;
          },
        }),
      }
    );
    expect(pinnedIpUsed).toBe("93.184.216.34");
    expect(preservedServername).toBe("cdn.example.com");
    expect(pngUri).toBe(
      `data:image/png;base64,${VALID_PNG_BYTES.toString("base64")}`
    );

    const jpgUri = await resolveSafePdfLogoSource(
      "https://cdn.example.com/logo.jpg",
      {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        requestHttps: createMockHttpsRequest({
          statusCode: 200,
          headers: { "content-type": "image/jpeg" },
          chunks: [VALID_JPEG_BYTES],
        }),
      }
    );
    expect(jpgUri).toBe(
      `data:image/jpeg;base64,${VALID_JPEG_BYTES.toString("base64")}`
    );
  });
});

describe("Stage 4.2.6.3 Authorization, Storage Isolation & Atomic Failure Recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeMockServerClient = null;
    activeMockAdminClient = null;
  });

  it("denies unauthenticated users, unauthorized roles, inactive memberships, cross-company access, and draft/in_review quotations", async () => {
    const { serverClient: unauthServer } = createMockClients({});
    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    activeMockServerClient = unauthServer;
    const unauthRes = await generateQuotationPdfAction({ quotationId: QUOTE_ID });
    expect(unauthRes.status).toBe("error");

    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: USER_ID } },
      error: null,
    });
    mockGetActiveModuleContext.mockResolvedValueOnce({
      status: "needs_onboarding",
    });
    const inactiveRes = await generateQuotationPdfAction({
      quotationId: QUOTE_ID,
    });
    expect(inactiveRes.status).toBe("error");

    const { serverClient: suspServer, adminClient: suspAdmin } =
      createMockClients({
        quotation: makeQuotationRow({ status: "approved" }),
        lineItems: [makeLineItemRow(1)],
      });
    await expect(
      generateAndStoreOfficialQuotationPdf({
        authContext: makeAuthContext("owner", COMPANY_A_ID, "suspended"),
        quotationId: QUOTE_ID,
        deps: { serverClient: suspServer, adminClient: suspAdmin },
      })
    ).rejects.toThrow(/active company membership/i);

    for (const role of COMPANY_ROLES.filter(
      (r) => !hasPermission(r, "quotations:send")
    )) {
      const { serverClient, adminClient } = createMockClients({
        quotation: makeQuotationRow({ status: "approved" }),
        lineItems: [makeLineItemRow(1)],
      });
      await expect(
        generateAndStoreOfficialQuotationPdf({
          authContext: makeAuthContext(role),
          quotationId: QUOTE_ID,
          deps: { serverClient, adminClient },
        })
      ).rejects.toThrow(/permission/i);
    }

    for (const blockedStatus of ["draft", "in_review"] as const) {
      const { serverClient, adminClient } = createMockClients({
        quotation: makeQuotationRow({ status: blockedStatus }),
        lineItems: [makeLineItemRow(1)],
      });
      const res = await generateAndStoreOfficialQuotationPdf({
        authContext: makeAuthContext("sales_manager"),
        quotationId: QUOTE_ID,
        deps: { serverClient, adminClient },
      });
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.message).toContain("after quotation approval");
      }
    }

    const { serverClient: crossServer, adminClient: crossAdmin } =
      createMockClients({
        quotation: makeQuotationRow({ company_id: COMPANY_B_ID }),
        lineItems: [makeLineItemRow(1)],
      });
    const crossRes = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("owner", COMPANY_A_ID),
      quotationId: QUOTE_ID,
      deps: { serverClient: crossServer, adminClient: crossAdmin },
    });
    expect(crossRes.status).toBe("error");

    const parsed = generateQuotationPdfSchema.safeParse({
      quotationId: QUOTE_ID,
      storagePath: "other-company/hacked.pdf",
      grandTotalInr: 1,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(Object.keys(parsed.data).sort()).toEqual([
        "quotationId",
        "submissionToken",
      ]);
      expect("storagePath" in parsed.data).toBe(false);
      expect("grandTotalInr" in parsed.data).toBe(false);
    }
  });

  it("enforces atomic audit/idempotency rollback, concurrent status conflict recovery, and cleanup failure diagnostics (F-03)", async () => {
    const fakePdf = Buffer.from("%PDF-1.4\nhello ₹\n%%EOF");
    const baseOpts = {
      quotation: makeQuotationRow({ status: "sent" }),
      lineItems: [makeLineItemRow(1)],
      customCharges: [makeCustomChargeRow(1)],
    };

    // 1. Upload failure -> zero RPC call or metadata insert
    const uploadFail = createMockClients({
      ...baseOpts,
      uploadError: { message: "Storage unavailable" },
    });
    const r1 = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: uploadFail.serverClient,
        adminClient: uploadFail.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(r1.status).toBe("error");
    expect(uploadFail.getRpcCalls()).toBe(0);
    expect(uploadFail.insertedDocs).toHaveLength(0);

    // 2. Required activity persistence failure -> whole DB TX rolls back + Storage object cleaned up
    const actFail = createMockClients({
      ...baseOpts,
      activityInsertError: { message: "lead_activities RLS failure", code: "42501" },
    });
    const rActFail = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      submissionToken: SUB_TOKEN_1,
      deps: {
        serverClient: actFail.serverClient,
        adminClient: actFail.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(rActFail.status).toBe("error");
    expect(actFail.insertedDocs).toHaveLength(0);
    expect(actFail.idempotencyInserted).toHaveLength(0);
    expect(actFail.removedPaths).toEqual([`${COMPANY_A_ID}/${DOC_ID_1}.pdf`]);
    expect(actFail.uploadedFiles.size).toBe(0);

    // 3. Required idempotency persistence failure -> whole DB TX rolls back + Storage object cleaned up
    const idempFail = createMockClients({
      ...baseOpts,
      idempotencyInsertError: { message: "idempotency write error", code: "42501" },
    });
    const rIdempFail = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      submissionToken: SUB_TOKEN_1,
      deps: {
        serverClient: idempFail.serverClient,
        adminClient: idempFail.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(rIdempFail.status).toBe("error");
    expect(idempFail.insertedDocs).toHaveLength(0);
    expect(idempFail.leadActivitiesInserted).toHaveLength(0);
    expect(idempFail.removedPaths).toEqual([`${COMPANY_A_ID}/${DOC_ID_1}.pdf`]);

    // 4. Concurrent quotation status change between read and RPC persistence -> rejected + Storage cleaned up
    const concurrentStatus = createMockClients({
      quotation: makeQuotationRow({
        status: "approved",
        issue_date: null,
        updated_at: "2026-12-10T08:00:00Z",
      }),
      liveQuoteAtRpc: makeQuotationRow({
        status: "sent",
        issue_date: "2026-12-10",
        updated_at: "2026-12-10T08:00:05Z",
      }),
      lineItems: [makeLineItemRow(1)],
      customCharges: [makeCustomChargeRow(1)],
    });
    const rConcurrent = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: concurrentStatus.serverClient,
        adminClient: concurrentStatus.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(rConcurrent.status).toBe("error");
    expect(concurrentStatus.insertedDocs).toHaveLength(0);
    expect(concurrentStatus.removedPaths).toEqual([
      `${COMPANY_A_ID}/${DOC_ID_1}.pdf`,
    ]);

    // 5. Idempotency token reused after quotation snapshot/status changed (`approved` -> `sent`) -> blocked safely
    const approvedQuote = makeQuotationRow({ status: "approved", issue_date: null });
    const oldApprovedHash = computeCanonicalPdfSnapshotHash(
      buildOfficialPdfSnapshotPayload({
        quotation: approvedQuote,
        lineItems: [makeLineItemRow(1)],
        customCharges: [makeCustomChargeRow(1)],
      })
    );
    const staleTokenMocks = createMockClients({
      quotation: makeQuotationRow({ status: "sent", issue_date: "2026-12-10" }),
      lineItems: [makeLineItemRow(1)],
      customCharges: [makeCustomChargeRow(1)],
      idempotencyHit: {
        quotation_id: QUOTE_ID,
        resource_id: DOC_ID_1,
        response_message: "Old approved PDF",
      },
      existingDocs: [
        {
          id: DOC_ID_1,
          company_id: COMPANY_A_ID,
          quotation_id: QUOTE_ID,
          revision_number: 1,
          snapshot_hash: oldApprovedHash,
          pdf_sha256: computeSha256Hex(fakePdf),
          template_version: "v1",
          includes_payment_instructions: false,
          storage_bucket: "quotation-pdfs",
          storage_path: `${COMPANY_A_ID}/${DOC_ID_1}.pdf`,
          file_size_bytes: fakePdf.byteLength,
          is_current: true,
          created_by: USER_ID,
          created_at: "2026-12-10T07:00:00Z",
        },
      ],
    });
    const rStaleToken = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      submissionToken: SUB_TOKEN_1,
      deps: {
        serverClient: staleTokenMocks.serverClient,
        adminClient: staleTokenMocks.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_2,
      },
    });
    expect(rStaleToken.status).toBe("error");
    if (rStaleToken.status === "error") {
      expect(rStaleToken.message).toContain("earlier quotation snapshot");
    }
    expect(staleTokenMocks.uploadedFiles.size).toBe(0);

    // 6. Cleanup failure -> logs structured orphan diagnostic and fails explicitly
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cleanupFail = createMockClients({
      ...baseOpts,
      rpcError: { message: "DB connection lost" },
      removeError: { message: "Storage delete timeout" },
    });
    const r3 = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: cleanupFail.serverClient,
        adminClient: cleanupFail.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(r3).toMatchObject({ status: "error", cleanupFailed: true });
    expect(consoleSpy).toHaveBeenCalledWith(
      "[quotation-pdf-orphan-storage]",
      expect.objectContaining({
        companyId: COMPANY_A_ID,
        quotationId: QUOTE_ID,
        pdfDocumentId: DOC_ID_1,
        storagePath: `${COMPANY_A_ID}/${DOC_ID_1}.pdf`,
      })
    );
    consoleSpy.mockRestore();
  });

  it("uploads to opaque company_id/doc_id.pdf, handles concurrent duplicate winner cleanly, and omits storage paths", async () => {
    const fakePdf = Buffer.from("%PDF-1.4\n₹2,73,120.00\n%%EOF");
    const expectedSha = computeSha256Hex(fakePdf);
    const quotation = makeQuotationRow({ status: "sent" });
    const lineItems = [makeLineItemRow(1)];
    const customCharges = [makeCustomChargeRow(1)];

    const okMocks = createMockClients({ quotation, lineItems, customCharges });
    const res = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("company_admin"),
      quotationId: QUOTE_ID,
      submissionToken: SUB_TOKEN_1,
      deps: {
        serverClient: okMocks.serverClient,
        adminClient: okMocks.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });

    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.alreadyApplied).toBe(false);
      expect(res.document.id).toBe(DOC_ID_1);
      expect(res.document.pdfSha256).toBe(expectedSha);
      expect("storagePath" in res.document).toBe(false);
      expect("storage_path" in res.document).toBe(false);
    }
    expect(okMocks.uploadedFiles.has(`${COMPANY_A_ID}/${DOC_ID_1}.pdf`)).toBe(
      true
    );
    expect(okMocks.leadActivitiesInserted[0]).toMatchObject({
      activity_type: "quotation_pdf_generated",
      lead_id: LEAD_ID,
    });
    expect(okMocks.idempotencyInserted[0]).toMatchObject({
      action_name: "generate_pdf",
      submission_token: SUB_TOKEN_1,
      resource_id: DOC_ID_1,
    });

    // Concurrent race winner returned from RPC -> losing upload deleted
    const snapHash = computeCanonicalPdfSnapshotHash(
      buildOfficialPdfSnapshotPayload({ quotation, lineItems, customCharges })
    );
    const winnerRow: Tables<"quotation_pdf_documents"> = {
      id: DOC_ID_2,
      company_id: COMPANY_A_ID,
      quotation_id: QUOTE_ID,
      revision_number: 1,
      snapshot_hash: snapHash,
      pdf_sha256: expectedSha,
      template_version: "v1",
      includes_payment_instructions: false,
      storage_bucket: "quotation-pdfs",
      storage_path: `${COMPANY_A_ID}/${DOC_ID_2}.pdf`,
      file_size_bytes: fakePdf.byteLength,
      is_current: true,
      created_by: USER_ID,
      created_at: "2026-12-10T09:00:00Z",
    };
    const raceMocks = createMockClients({
      quotation,
      lineItems,
      customCharges,
      winnerAfter23505: winnerRow,
    });
    const raceRes = await generateAndStoreOfficialQuotationPdf({
      authContext: makeAuthContext("sales_manager"),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: raceMocks.serverClient,
        adminClient: raceMocks.adminClient,
        renderPdf: async () => fakePdf,
        generateDocumentId: () => DOC_ID_1,
      },
    });
    expect(raceRes.status).toBe("ok");
    if (raceRes.status === "ok") {
      expect(raceRes.alreadyApplied).toBe(true);
      expect(raceRes.document.id).toBe(DOC_ID_2);
    }
    expect(raceMocks.removedPaths).toEqual([`${COMPANY_A_ID}/${DOC_ID_1}.pdf`]);
  });

  it("enforces download eligibility, snapshot currency, SHA-256 tamper verification, path scoping, and document-to-quote scoping (F-02)", async () => {
    const fakePdf = Buffer.from("%PDF-1.4\nauthorized\n%%EOF");
    const expectedSha = computeSha256Hex(fakePdf);
    const sentQuote = makeQuotationRow({ status: "sent" });
    const lineItems = [makeLineItemRow(1)];
    const customCharges = [makeCustomChargeRow(1)];
    const sentHash = computeCanonicalPdfSnapshotHash(
      buildOfficialPdfSnapshotPayload({
        quotation: sentQuote,
        lineItems,
        customCharges,
      })
    );

    const docRow: Tables<"quotation_pdf_documents"> = {
      id: DOC_ID_1,
      company_id: COMPANY_A_ID,
      quotation_id: QUOTE_ID,
      revision_number: 1,
      snapshot_hash: sentHash,
      pdf_sha256: expectedSha,
      template_version: "v1",
      includes_payment_instructions: false,
      storage_bucket: "quotation-pdfs",
      storage_path: `${COMPANY_A_ID}/${DOC_ID_1}.pdf`,
      file_size_bytes: fakePdf.byteLength,
      is_current: true,
      created_by: USER_ID,
      created_at: "2026-12-10T09:00:00Z",
    };

    // 1. Unauthenticated -> 401
    const unauthMocks = createMockClients({});
    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    activeMockServerClient = unauthMocks.serverClient;
    const r401 = await getQuotationPdfRoute(
      new Request(`http://localhost/api/quotations/${QUOTE_ID}/pdf`),
      { params: Promise.resolve({ id: QUOTE_ID }) }
    );
    expect(r401.status).toBe(401);

    // 2. Role without quotation read permission (`surveyor`) -> 403
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: USER_ID } },
      error: null,
    });
    mockGetActiveModuleContext.mockResolvedValueOnce({
      status: "ready",
      authContext: makeAuthContext("surveyor"),
    });
    const r403 = await getQuotationPdfRoute(
      new Request(`http://localhost/api/quotations/${QUOTE_ID}/pdf`),
      { params: Promise.resolve({ id: QUOTE_ID }) }
    );
    expect(r403.status).toBe(403);

    // 3. Ineligible quotation status (`draft` / `in_review`) -> 403
    for (const badStatus of ["draft", "in_review"] as const) {
      const badQuoteMocks = createMockClients({
        quotation: makeQuotationRow({ status: badStatus }),
        lineItems,
        customCharges,
        existingDocs: [docRow],
        downloadBlobBytes: fakePdf,
      });
      const resBad = await downloadAuthorizedQuotationPdf({
        authContext: makeAuthContext("owner"),
        quotationId: QUOTE_ID,
        deps: {
          serverClient: badQuoteMocks.serverClient,
          adminClient: badQuoteMocks.adminClient,
        },
      });
      expect(resBad.status).toBe("forbidden");
    }

    // 4. Outdated current PDF after lifecycle transition (`sent` -> `rejected` / `expired`) -> HTTP 409 conflict
    for (const movedStatus of ["rejected", "expired"] as const) {
      const staleMocks = createMockClients({
        quotation: makeQuotationRow({ status: movedStatus }),
        lineItems,
        customCharges,
        existingDocs: [docRow],
        downloadBlobBytes: fakePdf,
      });
      mockGetUser.mockResolvedValueOnce({
        data: { user: { id: USER_ID } },
        error: null,
      });
      mockGetActiveModuleContext.mockResolvedValueOnce({
        status: "ready",
        authContext: makeAuthContext("finance"),
      });
      activeMockServerClient = staleMocks.serverClient;
      activeMockAdminClient = staleMocks.adminClient;
      const rConflict = await getQuotationPdfRoute(
        new Request(`http://localhost/api/quotations/${QUOTE_ID}/pdf`),
        { params: Promise.resolve({ id: QUOTE_ID }) }
      );
      expect(rConflict.status).toBe(409);

      // Historical explicit `?documentId=` download remains accessible safely
      const histDl = await downloadAuthorizedQuotationPdf({
        authContext: makeAuthContext("finance"),
        quotationId: QUOTE_ID,
        documentId: DOC_ID_1,
        deps: {
          serverClient: staleMocks.serverClient,
          adminClient: staleMocks.adminClient,
        },
      });
      expect(histDl.status).toBe("ok");
    }

    // 5. Cross-quotation `?documentId=` rejected (`not_found`)
    const crossDocMocks = createMockClients({
      quotation: sentQuote,
      lineItems,
      customCharges,
      existingDocs: [{ ...docRow, quotation_id: OTHER_QUOTE_ID }],
      downloadBlobBytes: fakePdf,
    });
    const crossDocRes = await downloadAuthorizedQuotationPdf({
      authContext: makeAuthContext("owner"),
      quotationId: QUOTE_ID,
      documentId: DOC_ID_1,
      deps: {
        serverClient: crossDocMocks.serverClient,
        adminClient: crossDocMocks.adminClient,
      },
    });
    expect(crossDocRes.status).toBe("not_found");

    // 6. Storage path company-prefix mismatch rejected (`forbidden`)
    const badPrefixMocks = createMockClients({
      quotation: sentQuote,
      lineItems,
      customCharges,
      existingDocs: [
        { ...docRow, storage_path: `${COMPANY_B_ID}/${DOC_ID_1}.pdf` },
      ],
      downloadBlobBytes: fakePdf,
    });
    const badPrefixRes = await downloadAuthorizedQuotationPdf({
      authContext: makeAuthContext("owner", COMPANY_A_ID),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: badPrefixMocks.serverClient,
        adminClient: badPrefixMocks.adminClient,
      },
    });
    expect(badPrefixRes.status).toBe("forbidden");

    // 7. Tampered Storage bytes fail SHA-256 verification before streaming
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const tamperedMocks = createMockClients({
      quotation: sentQuote,
      lineItems,
      customCharges,
      existingDocs: [docRow],
      downloadBlobBytes: Buffer.from("%PDF-1.4\nTAMPERED_BYTES\n%%EOF"),
    });
    const tamperedRes = await downloadAuthorizedQuotationPdf({
      authContext: makeAuthContext("finance"),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: tamperedMocks.serverClient,
        adminClient: tamperedMocks.adminClient,
      },
    });
    expect(tamperedRes.status).toBe("error");
    if (tamperedRes.status === "error") {
      expect(tamperedRes.message).toContain("hash mismatch");
    }
    consoleSpy.mockRestore();

    // 8. Valid authorized current download (`finance`) -> 200 streamed PDF with private no-store headers
    const okMocks = createMockClients({
      quotation: sentQuote,
      lineItems,
      customCharges,
      existingDocs: [docRow],
      downloadBlobBytes: fakePdf,
    });
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: USER_ID } },
      error: null,
    });
    mockGetActiveModuleContext.mockResolvedValueOnce({
      status: "ready",
      authContext: makeAuthContext("finance"),
    });
    activeMockServerClient = okMocks.serverClient;
    activeMockAdminClient = okMocks.adminClient;

    const r200 = await getQuotationPdfRoute(
      new Request(`http://localhost/api/quotations/${QUOTE_ID}/pdf?download=1`),
      { params: Promise.resolve({ id: QUOTE_ID }) }
    );
    expect(r200.status).toBe(200);
    expect(r200.headers.get("content-type")).toBe("application/pdf");
    expect(r200.headers.get("content-disposition")).toContain(
      'attachment; filename="QT-2026-0001.pdf"'
    );
    expect(r200.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0"
    );
    expect(r200.headers.get("x-content-type-options")).toBe("nosniff");

    // 9. Cross-company download attempt denied
    const crossMocks = createMockClients({
      quotation: makeQuotationRow({ company_id: COMPANY_B_ID }),
      lineItems,
      customCharges,
      existingDocs: [docRow],
      downloadBlobBytes: fakePdf,
    });
    const crossDl = await downloadAuthorizedQuotationPdf({
      authContext: makeAuthContext("owner", COMPANY_A_ID),
      quotationId: QUOTE_ID,
      deps: {
        serverClient: crossMocks.serverClient,
        adminClient: crossMocks.adminClient,
      },
    });
    expect(crossDl.status).toBe("not_found");
  });

  it("renders QuotationPdfPanel safely in both up-to-date and regeneration-needed states without exposing storage paths", () => {
    const upToDateHtml = renderToStaticMarkup(
      createElement(QuotationPdfPanel, {
        quotationId: QUOTE_ID,
        quotationNumber: "QT-2026-0001",
        quotationStatus: "sent",
        revisionNumber: 1,
        issueDate: "2026-12-10",
        canGeneratePdf: true,
        expectedPdfSnapshotHash: "b".repeat(64),
        pdfDocuments: [
          {
            id: DOC_ID_2,
            revisionNumber: 1,
            snapshotHash: "b".repeat(64),
            pdfSha256: "d".repeat(64),
            templateVersion: "v1",
            fileSizeBytes: 51200,
            isCurrent: true,
            createdBy: USER_ID,
            createdByName: "Meera Nair",
            createdAt: "2026-12-10T09:00:00Z",
          },
          {
            id: DOC_ID_1,
            revisionNumber: 1,
            snapshotHash: "a".repeat(64),
            pdfSha256: "c".repeat(64),
            templateVersion: "v1",
            fileSizeBytes: 49152,
            isCurrent: false,
            createdBy: USER_ID,
            createdByName: "Meera Nair",
            createdAt: "2026-12-09T12:00:00Z",
          },
        ],
      })
    );

    expect(upToDateHtml).toContain("Up to date");
    expect(upToDateHtml).toContain("View PDF");
    expect(upToDateHtml).toContain("Download PDF");
    expect(upToDateHtml).toContain("Historical PDF Copies (1)");
    expect(upToDateHtml).not.toContain("quotation-pdfs");
    expect(upToDateHtml).not.toContain(".pdf&");
    expect(upToDateHtml).not.toContain(`${COMPANY_A_ID}/${DOC_ID_2}.pdf`);

    const outdatedHtml = renderToStaticMarkup(
      createElement(QuotationPdfPanel, {
        quotationId: QUOTE_ID,
        quotationNumber: "QT-2026-0001",
        quotationStatus: "sent",
        revisionNumber: 1,
        issueDate: "2026-12-10",
        canGeneratePdf: true,
        expectedPdfSnapshotHash: "e".repeat(64),
        pdfDocuments: [
          {
            id: DOC_ID_2,
            revisionNumber: 1,
            snapshotHash: "b".repeat(64),
            pdfSha256: "d".repeat(64),
            templateVersion: "v1",
            fileSizeBytes: 51200,
            isCurrent: true,
            createdBy: USER_ID,
            createdByName: "Meera Nair",
            createdAt: "2026-12-10T09:00:00Z",
          },
        ],
      })
    );

    expect(outdatedHtml).toContain("Regeneration needed");
    expect(outdatedHtml).toContain("Download Previous Copy");
    expect(outdatedHtml).toContain("Regenerate Official PDF");
    expect(outdatedHtml).not.toContain(">View PDF<");
  });
});
