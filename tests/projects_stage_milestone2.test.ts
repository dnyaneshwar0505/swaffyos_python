import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockListActiveCompanyTeamMembers } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockListActiveCompanyTeamMembers: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => "/projects",
}));

vi.mock("@/lib/leads/queries", () => ({
  listActiveCompanyTeamMembers: mockListActiveCompanyTeamMembers,
}));

import { LeadQuotationsSection } from "@/components/leads/LeadQuotationsSection";
import { ProjectDetailClient } from "@/components/projects/ProjectDetailClient";
import { QuotationDetailClient } from "@/components/quotations/QuotationDetailClient";
import {
  computeExecutiveProjectMetrics,
  computeExecutiveQuotationMetrics,
} from "@/lib/dashboard/metrics";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import {
  assignProjectTeamMemberAction,
  convertQuotationToProjectAction,
  removeProjectTeamMemberAction,
  transitionProjectStageAction,
  updateProjectDetailsAction,
} from "@/lib/projects/actions";
import {
  authorizeQuotationConversion,
  authorizeStageTransition,
  computeProjectProgressFromStages,
  DEFAULT_EPC_STAGES,
} from "@/lib/projects/engine";
import { mapProjectDbError } from "@/lib/projects/errors";
import {
  getAllowedNextStageStatuses,
  resolveProjectCapabilities,
} from "@/lib/projects/presentation";
import {
  getProjectDetail,
  listCompanyProjects,
  type ProjectDetailData,
} from "@/lib/projects/queries";
import type { QuotationDetailData } from "@/lib/quotations/queries";
import { resolveWorkspaceNavGroups } from "@/lib/workspace/navigation";
import {
  convertQuotationToProjectSchema,
  listProjectsFilterSchema,
  transitionProjectStageSchema,
  updateProjectDetailsSchema,
} from "@/schemas/projects";

const MIGRATION_0015 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261210000015_projects_core.sql"
  ),
  "utf8"
);

const MIGRATION_0016 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261211000016_projects_security_remediation.sql"
  ),
  "utf8"
);

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  owner: "22222222-2222-4222-8222-222222222222",
  pm: "33333333-3333-4333-8333-333333333333",
  engineer: "44444444-4444-4444-8444-444444444444",
  quotation: "55555555-5555-4555-8555-555555555555",
  lead: "66666666-6666-4666-8666-666666666666",
  project: "77777777-7777-4777-8777-777777777777",
  stage1: "88888888-8888-4888-8888-888888888801",
  stage2: "88888888-8888-4888-8888-888888888802",
  token: "99999999-9999-4999-8999-999999999999",
};

function makeAuthContext(
  role: WorkspaceAuthorizationContext["role"] = "owner",
  userId = IDS.owner
): WorkspaceAuthorizationContext {
  return {
    userId,
    companyId: IDS.company,
    role,
    status: "active",
  };
}

function makeMockQuotationDetail(overrides?: {
  status?: QuotationDetailData["quotation"]["status"];
  isLatestRevision?: boolean;
  convertedProjectId?: string | null;
}): QuotationDetailData {
  const status = overrides?.status ?? "accepted";
  const isLatestRevision = overrides?.isLatestRevision ?? true;
  const convertedProjectId = overrides?.convertedProjectId ?? null;

  return {
    quotation: {
      id: IDS.quotation,
      company_id: IDS.company,
      quotation_group_id: IDS.quotation,
      parent_quotation_id: null,
      quotation_number: "QT-2026-0008",
      base_quotation_number: "QT-2026-0008",
      revision_number: 1,
      is_latest_revision: isLatestRevision,
      lead_id: IDS.lead,
      site_survey_id: null,
      solar_calculation_id: null,
      converted_project_id: convertedProjectId,
      segment: "residential",
      title: "8 kW On-Grid Rooftop System",
      status,
      customer_name: "Ananya Deshmukh",
      customer_phone: "+91 98200 11223",
      customer_email: "ananya@example.com",
      customer_address: "Baner Road, Pune",
      customer_city: "Pune",
      customer_state: "Maharashtra",
      customer_gstin: null,
      system_capacity_kw: 8,
      sanctioned_load_kw: 10,
      roof_type: "rcc_flat",
      recommended_generation_kwh_month: 960,
      tax_mode: "intra_state_cgst_sgst",
      currency_code: "INR",
      subtotal_inr: 400000,
      discount_inr: 0,
      taxable_amount_inr: 400000,
      cgst_inr: 17800,
      sgst_inr: 17800,
      igst_inr: 0,
      total_tax_inr: 35600,
      grand_total_inr: 435600,
      indicative_subsidy_inr: 78000,
      subsidy_eligibility_confirmed: true,
      subsidy_disclaimer_snapshot: "PM Surya Ghar subject to eligibility",
      validity_days: 30,
      issue_date: "2026-12-01",
      valid_until: "2026-12-31",
      approved_at: "2026-12-02T00:00:00Z",
      approved_by: IDS.owner,
      sent_at: "2026-12-02T01:00:00Z",
      sent_by: IDS.owner,
      accepted_at: "2026-12-04T00:00:00Z",
      accepted_by: IDS.owner,
      rejected_at: null,
      rejected_by: null,
      rejection_reason: null,
      expired_at: null,
      customer_notes: null,
      internal_review_notes: null,
      terms_and_conditions_snapshot: "Standard terms",
      payment_milestones_snapshot: [{ label: "Booking", pct: 30 }, { label: "Commissioning", pct: 70 }],
      footer_text_snapshot: null,
      company_snapshot: {
        name: "SuryaGrid Energy Pvt Ltd",
        legalName: "SuryaGrid Energy Pvt Ltd",
      },
      calculator_snapshot: null,
      created_by: IDS.owner,
      updated_by: IDS.owner,
      assigned_to: IDS.owner,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-04T00:00:00Z",
    } as unknown as QuotationDetailData["quotation"],
    lineItems: [],
    customCharges: [],
    revisions: [],
    activities: [],
    pdfDocuments: [],
    expectedPdfSnapshotHash: null,
    shareLinks: [],
    customerResponses: [],
    shareEvents: [],
    paymentInstructions: null,
    confidentialMarginSummary: null,
    createdByName: "Rohan Joshi",
    assignedName: "Rohan Joshi",
    canRevise: false,
    canEditDraft: false,
    canDeleteDraft: false,
    capabilities: {
      canDraft: true,
      canApprove: true,
      canSend: true,
      canGeneratePdf: true,
      canViewCost: true,
      canViewPaymentInstructions: true,
      canViewInternalNotes: true,
    },
  };
}

function makeMockProjectDetail(
  role: WorkspaceAuthorizationContext["role"] = "owner"
): ProjectDetailData {
  const capabilities = resolveProjectCapabilities(role);
  return {
    project: {
      id: IDS.project,
      company_id: IDS.company,
      project_number: "PRJ-2026-0001",
      project_name: "8 kW On-Grid Rooftop System",
      source_quotation_id: IDS.quotation,
      lead_id: IDS.lead,
      site_survey_id: null,
      segment: "residential",
      customer_name: "Ananya Deshmukh",
      customer_phone: "+91 98200 11223",
      customer_email: "ananya@example.com",
      site_address: "Baner Road, Pune",
      city: "Pune",
      state: "Maharashtra",
      system_capacity_kw: 8,
      sanctioned_load_kw: 10,
      roof_type: "rcc_flat",
      panel_summary: null,
      inverter_summary: null,
      discom_name: null,
      status: "active",
      current_stage_key: "engineering_procurement",
      current_stage_label: "Engineering & Procurement",
      completed_stages_count: 1,
      total_stages_count: 6,
      progress_pct: 16.67,
      assigned_pm_user_id: IDS.pm,
      target_start_date: "2026-12-12",
      expected_completion_date: "2026-12-30",
      actual_start_date: "2026-12-12",
      actual_completion_date: null,
      notes: "Site ready for rail mounting.",
      created_by: IDS.owner,
      updated_by: IDS.owner,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T01:00:00Z",
    },
    assignedPmName: "Vikram Kulkarni",
    stages: [
      {
        id: IDS.stage1,
        stageOrder: 1,
        stageKey: "handover",
        stageLabel: "Handover",
        description: "Contract handover and kickoff.",
        status: "completed",
        isTerminal: false,
        isMandatory: true,
        responsibleUserId: IDS.pm,
        responsibleName: "Vikram Kulkarni",
        targetDueDate: "2026-12-12",
        startedAt: "2026-12-11T00:00:00Z",
        completedAt: "2026-12-12T00:00:00Z",
        completedByName: "Vikram Kulkarni",
        blockerReason: null,
        notes: "Signed dossier verified.",
      },
      {
        id: IDS.stage2,
        stageOrder: 2,
        stageKey: "engineering_procurement",
        stageLabel: "Engineering & Procurement",
        description: "SLD/BOS freeze and material dispatch.",
        status: "in_progress",
        isTerminal: false,
        isMandatory: true,
        responsibleUserId: IDS.engineer,
        responsibleName: "Meera Nair",
        targetDueDate: "2026-12-18",
        startedAt: "2026-12-12T02:00:00Z",
        completedAt: null,
        completedByName: null,
        blockerReason: null,
        notes: null,
      },
    ],
    team: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        userId: IDS.pm,
        fullName: "Vikram Kulkarni",
        workspaceRole: capabilities.canManage ? "project_manager" : null,
        assignmentRole: "project_manager",
        createdAt: "2026-12-10T00:00:00Z",
      },
    ],
    history: [
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
        stageKey: "handover",
        stageLabel: "Handover",
        fromStatus: "in_progress",
        toStatus: "completed",
        fromResponsibleName: null,
        toResponsibleName: "Vikram Kulkarni",
        reason: null,
        notes: "Signed dossier verified.",
        changedByName: "Vikram Kulkarni",
        createdAt: "2026-12-12T00:00:00Z",
      },
    ],
    sourceQuotation: capabilities.canViewQuotationValue
      ? {
          id: IDS.quotation,
          quotationNumber: "QT-2026-0008",
          grandTotalInr: 435600,
          indicativeSubsidyInr: 78000,
          currencyCode: "INR",
        }
      : null,
    companyTeamMembers: capabilities.canManage
      ? [
          {
            userId: IDS.engineer,
            fullName: "Meera Nair",
            role: "service",
          },
        ]
      : [],
    pmCandidates: capabilities.canAssignPm
      ? [
          {
            userId: IDS.pm,
            fullName: "Vikram Kulkarni",
            role: "project_manager",
          },
        ]
      : [],
    capabilities,
  };
}

function makeSupabasePrecheckMock(
  rpc: ReturnType<typeof vi.fn>,
  tableData: Record<string, unknown> = {}
) {
  return {
    rpc,
    from: (table: string) => {
      const value = tableData[table] ?? null;
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () =>
          Promise.resolve({
            data: Array.isArray(value) ? value : value ? [value] : [],
            error: null,
          }),
        maybeSingle: () =>
          Promise.resolve({
            data: Array.isArray(value) ? (value[0] ?? null) : value,
            error: null,
          }),
      };
      return chain;
    },
  } as unknown as NonNullable<
    Parameters<typeof convertQuotationToProjectAction>[1]
  >["supabase"];
}

describe("Milestone 2 — Projects & EPC Tracking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. EPC Workflow Engine & Progress Calculation", () => {
    it("computes sequential progress accurately across pending, skipped, blocked, and completed stages", () => {
      const allPending = DEFAULT_EPC_STAGES.map((s) => ({
        ...s,
        status: "pending" as const,
      }));
      const p0 = computeProjectProgressFromStages(allPending);
      expect(p0.completedCount).toBe(0);
      expect(p0.effectiveTotalCount).toBe(6);
      expect(p0.progressPct).toBe(0);
      expect(p0.currentStageKey).toBe("handover");

      const midExecution = DEFAULT_EPC_STAGES.map((s) => {
        if (s.stageOrder === 1) return { ...s, status: "completed" as const };
        if (s.stageOrder === 2) return { ...s, status: "skipped" as const };
        if (s.stageOrder === 3) return { ...s, status: "blocked" as const };
        return { ...s, status: "pending" as const };
      });
      const pMid = computeProjectProgressFromStages(midExecution);
      expect(pMid.completedCount).toBe(1);
      expect(pMid.effectiveTotalCount).toBe(5);
      expect(pMid.progressPct).toBe(20);
      expect(pMid.currentStageKey).toBe("installation");

      const terminalDone = DEFAULT_EPC_STAGES.map((s) => ({
        ...s,
        status: "completed" as const,
      }));
      const pDone = computeProjectProgressFromStages(terminalDone);
      expect(pDone.progressPct).toBe(100);
      expect(pDone.terminalCompleted).toBe(true);
      expect(pDone.currentStageKey).toBe("completed");
    });

    it("enforces owner/company_admin intersection & single-conversion rules on accepted quotations", () => {
      expect(
        authorizeQuotationConversion({
          actorRole: "owner",
          quotationStatus: "accepted",
          isLatestRevision: true,
          convertedProjectId: null,
        }).ok
      ).toBe(true);

      expect(
        authorizeQuotationConversion({
          actorRole: "company_admin",
          quotationStatus: "accepted",
          isLatestRevision: true,
          convertedProjectId: null,
        }).ok
      ).toBe(true);

      // Project managers and sales roles cannot convert quotations into projects
      for (const deniedRole of [
        "project_manager",
        "sales_manager",
        "sales_executive",
        "operations",
        "finance",
      ] as const) {
        expect(
          authorizeQuotationConversion({
            actorRole: deniedRole,
            quotationStatus: "accepted",
            isLatestRevision: true,
            convertedProjectId: null,
          }).ok
        ).toBe(false);
      }

      // Already converted or non-accepted quotations cannot be converted
      expect(
        authorizeQuotationConversion({
          actorRole: "owner",
          quotationStatus: "accepted",
          isLatestRevision: true,
          convertedProjectId: IDS.project,
        }).ok
      ).toBe(false);
      expect(
        authorizeQuotationConversion({
          actorRole: "owner",
          quotationStatus: "approved",
          isLatestRevision: true,
          convertedProjectId: null,
        }).ok
      ).toBe(false);
    });

    it("enforces sequential stage transitions and blocker/delay reason requirements", () => {
      const stages = DEFAULT_EPC_STAGES.map((s) => ({
        ...s,
        status: (s.stageOrder === 1 ? "in_progress" : "pending") as
          | "in_progress"
          | "pending",
      }));

      // Cannot complete stage 3 while stages 1 & 2 are incomplete
      const skipCheck = authorizeStageTransition({
        actorRole: "project_manager",
        projectStatus: "active",
        stage: stages[2]!,
        targetStatus: "completed",
        allStages: stages,
        blockerReason: null,
      });
      expect(skipCheck.ok).toBe(false);

      // Cannot block stage without a >= 5 char reason
      const missingReason = authorizeStageTransition({
        actorRole: "project_manager",
        projectStatus: "active",
        stage: stages[0]!,
        targetStatus: "blocked",
        allStages: stages,
        blockerReason: "Wait",
      });
      expect(missingReason.ok).toBe(false);

      // Cannot skip terminal stage
      const skipTerminal = authorizeStageTransition({
        actorRole: "owner",
        projectStatus: "active",
        stage: stages[5]!,
        targetStatus: "skipped",
        allStages: stages,
        blockerReason: null,
      });
      expect(skipTerminal.ok).toBe(false);

      // Valid completion of stage 1 by project_manager succeeds
      expect(
        authorizeStageTransition({
          actorRole: "project_manager",
          projectStatus: "active",
          stage: stages[0]!,
          targetStatus: "completed",
          allStages: stages,
          blockerReason: null,
        }).ok
      ).toBe(true);
    });
  });

  describe("2. Schema Validation", () => {
    it("rejects expectedCompletionDate earlier than targetStartDate and short blocker reasons", () => {
      expect(
        convertQuotationToProjectSchema.safeParse({
          quotationId: IDS.quotation,
          projectName: "Rooftop 8 kW",
          targetStartDate: "2026-12-20",
          expectedCompletionDate: "2026-12-10",
        }).success
      ).toBe(false);

      expect(
        updateProjectDetailsSchema.safeParse({
          projectId: IDS.project,
          projectName: "Rooftop 8 kW",
          status: "active",
          targetStartDate: "2026-12-20",
          expectedCompletionDate: "2026-12-15",
        }).success
      ).toBe(false);

      expect(
        transitionProjectStageSchema.safeParse({
          projectId: IDS.project,
          stageId: IDS.stage1,
          targetStatus: "delayed",
          blockerReason: "abc",
        }).success
      ).toBe(false);
    });
  });

  describe("3. Server Actions (Mocked Supabase RPC Boundary)", () => {
    it("converts an accepted quotation atomically, supports idempotency replay, and blocks unauthorized roles", async () => {
      const rpc = vi.fn().mockResolvedValue({
        data: {
          project_id: IDS.project,
          project_number: "PRJ-2026-0001",
          lead_id: IDS.lead,
          already_applied: false,
        },
        error: null,
      });
      const fakeSupabase = makeSupabasePrecheckMock(rpc, {
        quotations: {
          id: IDS.quotation,
          company_id: IDS.company,
          status: "accepted",
          is_latest_revision: true,
          converted_project_id: null,
        },
      });

      // project_manager cannot convert accepted quotations
      const deniedRes = await convertQuotationToProjectAction(
        {
          quotationId: IDS.quotation,
          projectName: "Ananya 8 kW Solar Project",
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(deniedRes.status).toBe("error");
      expect(rpc).not.toHaveBeenCalled();

      // owner succeeds and triggers revalidatePath
      const okRes = await convertQuotationToProjectAction(
        {
          quotationId: IDS.quotation,
          projectName: "Ananya 8 kW Solar Project",
          assignedPmUserId: IDS.pm,
          submissionToken: IDS.token,
        },
        {
          authContext: makeAuthContext("owner", IDS.owner),
          supabase: fakeSupabase,
        }
      );
      expect(okRes).toEqual({
        status: "ok",
        projectId: IDS.project,
        projectNumber: "PRJ-2026-0001",
        alreadyApplied: false,
        message: "Project PRJ-2026-0001 created.",
      });
      expect(rpc).toHaveBeenCalledWith("convert_quotation_to_project_atomic", {
        p_company_id: IDS.company,
        p_quotation_id: IDS.quotation,
        p_project_name: "Ananya 8 kW Solar Project",
        p_assigned_pm_user_id: IDS.pm,
        p_target_start_date: null,
        p_expected_completion_date: null,
        p_notes: null,
        p_submission_token: IDS.token,
      });
      expect(mockRevalidatePath).toHaveBeenCalledWith("/projects");
      expect(mockRevalidatePath).toHaveBeenCalledWith(`/projects/${IDS.project}`);
      expect(mockRevalidatePath).toHaveBeenCalledWith(`/quotations/${IDS.quotation}`);
      expect(mockRevalidatePath).toHaveBeenCalledWith("/leads");
      expect(mockRevalidatePath).toHaveBeenCalledWith("/workspace");
    });

    it("handles stage transitions, PM reassignment guard, and team assignment RPC errors cleanly", async () => {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({
          data: {
            project_id: IDS.project,
            stage_id: IDS.stage2,
            project_status: "active",
            progress_pct: 33.33,
            already_applied: false,
          },
          error: null,
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "42501",
            message:
              "Only company owners and company admins can reassign the primary project manager.",
          },
        })
        .mockResolvedValueOnce({
          data: { project_id: IDS.project, user_id: IDS.engineer },
          error: null,
        })
        .mockResolvedValueOnce({
          data: { project_id: IDS.project, user_id: IDS.engineer },
          error: null,
        });

      const fakeSupabase = makeSupabasePrecheckMock(rpc, {
        projects: {
          id: IDS.project,
          company_id: IDS.company,
          status: "active",
          assigned_pm_user_id: IDS.pm,
        },
        project_stages: [
          {
            id: IDS.stage1,
            stage_order: 1,
            stage_key: "handover",
            stage_label: "Handover",
            status: "completed",
            is_terminal: false,
          },
          {
            id: IDS.stage2,
            stage_order: 2,
            stage_key: "engineering_procurement",
            stage_label: "Engineering & Procurement",
            status: "in_progress",
            is_terminal: false,
          },
        ],
      });

      // Unauthorized role cannot transition stage
      const deniedStage = await transitionProjectStageAction(
        {
          projectId: IDS.project,
          stageId: IDS.stage2,
          targetStatus: "completed",
        },
        {
          authContext: makeAuthContext("sales_executive"),
          supabase: fakeSupabase,
        }
      );
      expect(deniedStage.status).toBe("error");

      // project_manager completes stage
      const okStage = await transitionProjectStageAction(
        {
          projectId: IDS.project,
          stageId: IDS.stage2,
          targetStatus: "completed",
          submissionToken: IDS.token,
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(okStage.status).toBe("ok");

      // DB rejection mapped safely to human-readable message
      const blockedPmChange = await updateProjectDetailsAction(
        {
          projectId: IDS.project,
          projectName: "Updated Name",
          status: "active",
          assignedPmUserId: IDS.owner,
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(blockedPmChange).toEqual({
        status: "error",
        message:
          "Only company owners and company admins can reassign the primary project manager.",
      });

      const assignRes = await assignProjectTeamMemberAction(
        {
          projectId: IDS.project,
          userId: IDS.engineer,
          assignmentRole: "site_engineer",
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(assignRes.status).toBe("ok");

      const removeRes = await removeProjectTeamMemberAction(
        {
          projectId: IDS.project,
          userId: IDS.engineer,
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(removeRes.status).toBe("ok");
    });
  });

  describe("4. Executive Dashboard Separation (Accepted Quotations vs Active Projects)", () => {
    it("counts converted quotations separately from accepted quotations and aggregates project metrics independently", () => {
      const qMetrics = computeExecutiveQuotationMetrics([
        { status: "accepted", grand_total_inr: 300000, is_latest_revision: true },
        { status: "converted", grand_total_inr: 500000, is_latest_revision: true },
        { status: "sent", grand_total_inr: 200000, is_latest_revision: true },
      ]);

      expect(qMetrics.acceptedCount).toBe(1);
      expect(qMetrics.acceptedValueInr).toBe(300000);
      expect(qMetrics.openCount).toBe(1);
      expect(qMetrics.openValueInr).toBe(200000);

      const pMetrics = computeExecutiveProjectMetrics([
        { status: "active", system_capacity_kw: 8.5 },
        { status: "active", system_capacity_kw: 12 },
        { status: "on_hold", system_capacity_kw: 5 },
        { status: "completed", system_capacity_kw: 10 },
      ]);

      expect(pMetrics.totalCount).toBe(4);
      expect(pMetrics.activeCount).toBe(2);
      expect(pMetrics.onHoldCount).toBe(1);
      expect(pMetrics.completedCount).toBe(1);
      expect(pMetrics.activeCapacityKw).toBe(20.5);
    });
  });

  describe("5. Navigation, Quotation CTA, Lead Link, and Role-Scoped UI Rendering", () => {
    it("gates /projects navigation strictly by projects:read_all or projects:read_assigned", () => {
      for (const allowedRole of [
        "owner",
        "company_admin",
        "project_manager",
        "operations",
        "finance",
        "service",
      ] as const) {
        const hrefs = resolveWorkspaceNavGroups(allowedRole).flatMap((g) =>
          g.items.map((i) => i.href)
        );
        expect(hrefs).toContain("/projects");
      }

      for (const deniedRole of [
        "sales_manager",
        "sales_executive",
        "surveyor",
      ] as const) {
        const hrefs = resolveWorkspaceNavGroups(deniedRole).flatMap((g) =>
          g.items.map((i) => i.href)
        );
        expect(hrefs).not.toContain("/projects");
      }
    });

    it("renders Convert to Project for owner on accepted quotation, hides for PM, and shows Open Project when converted", () => {
      const ownerAcceptedHtml = renderToStaticMarkup(
        createElement(QuotationDetailClient, {
          detail: makeMockQuotationDetail({ status: "accepted" }),
          actorRole: "owner",
          actorUserId: IDS.owner,
          builderBootstrap: null,
        })
      );
      expect(ownerAcceptedHtml).toContain("Convert to Project");

      const pmAcceptedHtml = renderToStaticMarkup(
        createElement(QuotationDetailClient, {
          detail: makeMockQuotationDetail({ status: "accepted" }),
          actorRole: "project_manager",
          actorUserId: IDS.pm,
          builderBootstrap: null,
        })
      );
      expect(pmAcceptedHtml).not.toContain("Convert to Project");

      const convertedHtml = renderToStaticMarkup(
        createElement(QuotationDetailClient, {
          detail: makeMockQuotationDetail({
            status: "converted",
            convertedProjectId: IDS.project,
          }),
          actorRole: "owner",
          actorUserId: IDS.owner,
          builderBootstrap: null,
        })
      );
      expect(convertedHtml).toContain("Open Project →");
      expect(convertedHtml).toContain(`/projects/${IDS.project}`);
    });

    it("renders EPC stages cleanly on ProjectDetailClient and hides quotation values for service role", () => {
      const pmHtml = renderToStaticMarkup(
        createElement(ProjectDetailClient, {
          detail: makeMockProjectDetail("project_manager"),
        })
      );
      expect(pmHtml).toContain("PRJ-2026-0001");
      expect(pmHtml).toContain("Engineering &amp; Procurement");
      expect(pmHtml).toContain("Update Stage");
      expect(pmHtml).toContain("Accepted Quotation Value");

      const serviceHtml = renderToStaticMarkup(
        createElement(ProjectDetailClient, {
          detail: makeMockProjectDetail("service"),
        })
      );
      expect(serviceHtml).toContain("PRJ-2026-0001");
      expect(serviceHtml).not.toContain("Update Stage");
      expect(serviceHtml).not.toContain("Accepted Quotation Value");
      expect(serviceHtml).not.toContain("4,35,600");
    });

    it("renders Open Project link in LeadQuotationsSection only when permitted and converted", () => {
      const quoteItem = {
        id: IDS.quotation,
        companyId: IDS.company,
        quotationGroupId: IDS.quotation,
        parentQuotationId: null,
        quotationNumber: "QT-2026-0008",
        baseQuotationNumber: "QT-2026-0008",
        revisionNumber: 1,
        isLatestRevision: true,
        leadId: IDS.lead,
        siteSurveyId: null,
        solarCalculationId: null,
        segment: "residential" as const,
        title: "8 kW System",
        status: "converted" as const,
        customerName: "Ananya Deshmukh",
        systemCapacityKw: 8,
        taxMode: "intra_state_cgst_sgst" as const,
        subtotalInr: 400000,
        discountInr: 0,
        taxableAmountInr: 400000,
        totalTaxInr: 35600,
        grandTotalInr: 435600,
        indicativeSubsidyInr: 78000,
        issueDate: "2026-12-01",
        validUntil: "2026-12-31",
        assignedTo: IDS.owner,
        assignedName: "Rohan Joshi",
        createdBy: IDS.owner,
        createdByName: "Rohan Joshi",
        convertedProjectId: IDS.project,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
      };

      const withAccess = renderToStaticMarkup(
        createElement(LeadQuotationsSection, {
          quotations: [quoteItem],
          createQuotationHref: `/quotations/new?leadId=${IDS.lead}`,
          canDraftQuotations: true,
          canReadProjects: true,
        })
      );
      expect(withAccess).toContain("Open Project");
      expect(withAccess).toContain(`/projects/${IDS.project}`);

      const withoutAccess = renderToStaticMarkup(
        createElement(LeadQuotationsSection, {
          quotations: [quoteItem],
          createQuotationHref: `/quotations/new?leadId=${IDS.lead}`,
          canDraftQuotations: false,
          canReadProjects: false,
        })
      );
      expect(withoutAccess).not.toContain("Open Project");
    });
  });

  describe("6. Migration 0015 Static Security & Schema Contracts", () => {
    it("enforces FORCE RLS, SELECT-only grants, 1:1 source quotation uniqueness, and SECURITY DEFINER RPCs", () => {
      for (const table of [
        "public.projects",
        "public.project_stages",
        "public.project_team_members",
        "public.project_stage_history",
        "public.company_project_counters",
        "public.company_project_stage_templates",
        "public.project_action_idempotency",
      ]) {
        expect(MIGRATION_0015).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(MIGRATION_0015).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
        expect(MIGRATION_0015).toContain(`REVOKE ALL ON ${table} FROM PUBLIC, anon, authenticated;`);
      }

      expect(MIGRATION_0015).toContain("UNIQUE (company_id, source_quotation_id)");
      expect(MIGRATION_0015).toContain("private.can_access_project");
      for (const rpcName of [
        "public.convert_quotation_to_project_atomic",
        "public.transition_project_stage_atomic",
        "public.update_project_details_atomic",
        "public.assign_project_member_atomic",
        "public.remove_project_member_atomic",
      ]) {
        expect(MIGRATION_0015).toContain(rpcName);
        expect(MIGRATION_0015).toContain(
          `REVOKE ALL ON FUNCTION ${rpcName.split("(")[0]}`
        );
      }
    });
  });

  describe("7. Milestone 2.1 Security Remediation Regressions (M2-01 to M2-07)", () => {
    it("M2-01: blocks PM role escalation, primary PM demotion, stale PM access, and terminal team writes", async () => {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({
          data: null,
          error: {
            code: "42501",
            message:
              "Cannot overwrite or demote the primary assigned project manager team role.",
          },
        })
        .mockResolvedValueOnce({
          data: null,
          error: {
            message:
              "Team assignments cannot be modified while project status is completed.",
          },
        });
      const fakeSupabase = makeSupabasePrecheckMock(rpc);

      // PM cannot assign project_manager role via TS action
      const escalated = await assignProjectTeamMemberAction(
        {
          projectId: IDS.project,
          userId: IDS.engineer,
          assignmentRole: "project_manager",
        },
        {
          authContext: makeAuthContext("project_manager", IDS.pm),
          supabase: fakeSupabase,
        }
      );
      expect(escalated.status).toBe("error");
      expect(escalated.message).toContain("company owners and company admins");
      expect(rpc).not.toHaveBeenCalled();

      // DB rejection on overwriting primary PM and mutating completed project team
      const demoteRes = await assignProjectTeamMemberAction(
        {
          projectId: IDS.project,
          userId: IDS.pm,
          assignmentRole: "observer",
        },
        {
          authContext: makeAuthContext("owner", IDS.owner),
          supabase: fakeSupabase,
        }
      );
      expect(demoteRes).toEqual({
        status: "error",
        message:
          "Cannot overwrite or demote the primary assigned project manager team role.",
      });

      const terminalRemove = await removeProjectTeamMemberAction(
        { projectId: IDS.project, userId: IDS.engineer },
        {
          authContext: makeAuthContext("owner", IDS.owner),
          supabase: fakeSupabase,
        }
      );
      expect(terminalRemove).toEqual({
        status: "error",
        message:
          "Team assignments cannot be modified while project status is completed.",
      });

      // Verify Migration 0016 enforces PM authority and cleans up stale PM rows
      expect(MIGRATION_0016).toContain(
        "DELETE FROM public.project_team_members ptm"
      );
      expect(MIGRATION_0016).toContain("v_existing_member.assignment_role = 'project_manager' AND NOT v_is_admin");
      expect(MIGRATION_0016).toContain(
        "Cannot overwrite or demote the primary assigned project manager team role."
      );
      expect(MIGRATION_0016).toContain(
        "Only company owners and company admins can remove a project manager from the project team."
      );
    });

    it("M2-02: enforces complete EPC stage state machine, mandatory flags, and completion prerequisites", () => {
      const baseStages = DEFAULT_EPC_STAGES.map((s) => ({ ...s, status: "pending" as const }));

      // No-op transition rejected
      expect(
        authorizeStageTransition({
          actorRole: "owner",
          projectStatus: "active",
          stage: { ...baseStages[0]!, status: "in_progress" },
          targetStatus: "in_progress",
          allStages: baseStages,
        }).ok
      ).toBe(false);

      // Forbidden matrix jumps rejected
      for (const [from, to] of [
        ["in_progress", "skipped"],
        ["blocked", "skipped"],
        ["blocked", "completed"],
        ["delayed", "pending"],
        ["delayed", "skipped"],
      ] as const) {
        expect(
          authorizeStageTransition({
            actorRole: "owner",
            projectStatus: "active",
            stage: { ...baseStages[0]!, status: from },
            targetStatus: to,
            allStages: baseStages,
          }).ok
        ).toBe(false);
      }

      // Mandatory stages cannot be skipped; optional stage can be skipped
      expect(
        authorizeStageTransition({
          actorRole: "owner",
          projectStatus: "active",
          stage: { ...baseStages[0]!, status: "pending", isMandatory: true },
          targetStatus: "skipped",
          allStages: baseStages,
        }).ok
      ).toBe(false);
      expect(
        getAllowedNextStageStatuses({
          currentStatus: "pending",
          isTerminal: false,
          isMandatory: true,
          hasIncompletePriorStage: false,
          projectStatus: "active",
        })
      ).not.toContain("skipped");

      const optionalStage = {
        stageOrder: 2,
        stageKey: "site_cleanup",
        stageLabel: "Optional Cleanup",
        status: "pending" as const,
        isTerminal: false,
        isMandatory: false,
      };
      expect(
        getAllowedNextStageStatuses({
          currentStatus: "pending",
          isTerminal: false,
          isMandatory: false,
          hasIncompletePriorStage: false,
          projectStatus: "active",
        })
      ).toContain("skipped");
      expect(
        authorizeStageTransition({
          actorRole: "project_manager",
          projectStatus: "active",
          stage: optionalStage,
          targetStatus: "skipped",
          allStages: [
            { ...baseStages[0]!, status: "completed" },
            optionalStage,
          ],
        }).ok
      ).toBe(true);

      // Terminal completion blocked if any mandatory non-terminal stage is incomplete (even if skipped)
      const prematureStages = [
        { ...baseStages[0]!, status: "skipped" as const },
        ...baseStages.slice(1, 5).map((s) => ({ ...s, status: "completed" as const })),
        baseStages[5]!,
      ];
      expect(
        authorizeStageTransition({
          actorRole: "owner",
          projectStatus: "active",
          stage: prematureStages[5]!,
          targetStatus: "completed",
          allStages: prematureStages,
        }).ok
      ).toBe(false);

      // Migration 0016 enforces full state matrix + mandatory constraint + immutability
      expect(MIGRATION_0016).toContain("project_stages_mandatory_not_skipped_chk");
      expect(MIGRATION_0016).toContain("Cannot mark project completed while mandatory EPC stages remain incomplete.");
      expect(MIGRATION_0016).toContain("p_target_status NOT IN ('pending', 'blocked', 'delayed', 'completed')");
      expect(MIGRATION_0016).toContain("p_target_status NOT IN ('in_progress', 'blocked', 'completed')");
      expect(MIGRATION_0016).toContain("NEW.is_mandatory IS DISTINCT FROM OLD.is_mandatory");
    });

    it("M2-03, M2-04 & M2-05: verifies lifecycle lock, template invariants, scoped idempotency, and legacy business_type SQL", () => {
      expect(MIGRATION_0016).toContain("projects_site_address_length_chk");
      expect(MIGRATION_0016).toContain("company_project_stage_templates_one_terminal_idx");
      expect(MIGRATION_0016).toContain("trg_company_project_stage_templates_valid_set");
      expect(MIGRATION_0016).toContain("Completed or cancelled projects cannot be modified or reopened.");
      expect(MIGRATION_0016).toContain("IF TG_OP = 'INSERT' THEN");
      expect(MIGRATION_0016).toContain("ADD COLUMN IF NOT EXISTS target_fingerprint text");
      expect(MIGRATION_0016).toContain("v_idemp.actor_user_id IS DISTINCT FROM v_actor_id");
      expect(MIGRATION_0016).toContain("v_idemp.target_fingerprint IS DISTINCT FROM v_fingerprint");
      for (const rpcName of [
        "public.convert_quotation_to_project_atomic",
        "public.transition_project_stage_atomic",
        "public.update_project_details_atomic",
        "public.assign_project_member_atomic",
        "public.remove_project_member_atomic",
      ]) {
        expect(MIGRATION_0016).toContain(rpcName);
        expect(MIGRATION_0016).toContain(`REVOKE ALL ON FUNCTION ${rpcName}`);
        expect(MIGRATION_0016).toContain(`GRANT EXECUTE ON FUNCTION ${rpcName}`);
      }
      expect(MIGRATION_0016).toContain("SECURITY DEFINER\nSET search_path = ''");

      // Safe human-readable error mapping
      expect(
        mapProjectDbError("Completed or cancelled projects cannot be modified or reopened.")
      ).toBe("Completed or cancelled projects cannot be modified or reopened.");
      expect(
        mapProjectDbError(
          "This submission token belongs to another user and cannot be replayed.",
          "23505"
        )
      ).toContain("conflicting project or duplicate action token");
    });

    it("M2-06: rejects PostgREST filter metacharacters in project search queries cleanly", async () => {
      const orSpy = vi.fn();
      const fakeSupabase = {
        from: () => {
          const chain = {
            select: () => chain,
            eq: () => chain,
            order: () => chain,
            or: (...args: unknown[]) => {
              orSpy(...args);
              return chain;
            },
            range: () => Promise.resolve({ data: [], count: 0, error: null }),
            in: () => Promise.resolve({ data: [], error: null }),
          };
          return chain;
        },
      } as unknown as NonNullable<Parameters<typeof listCompanyProjects>[2]>["supabase"];

      for (const badQuery of [
        "a,status.eq.cancelled",
        "PRJ(1)",
        "test.value",
        "100%",
        "under_score",
        "back\\slash",
      ]) {
        expect(listProjectsFilterSchema.safeParse({ query: badQuery }).success).toBe(
          false
        );
        const res = await listCompanyProjects(
          makeAuthContext("owner"),
          { query: badQuery },
          { supabase: fakeSupabase }
        );
        expect(res.items).toEqual([]);
        expect(res.errorMessage).toContain("commas, parentheses");
      }
      expect(orSpy).not.toHaveBeenCalled();

      // Normal search works normally
      const validRes = await listCompanyProjects(
        makeAuthContext("owner"),
        { query: "PRJ-2026 Pune" },
        { supabase: fakeSupabase }
      );
      expect(validRes.errorMessage).toBeNull();
      expect(orSpy).toHaveBeenCalledTimes(1);
    });

    it("M2-07: minimizes employee directory for read-only roles and distinguishes not_found / migration_pending / error", async () => {
      mockListActiveCompanyTeamMembers.mockResolvedValue([
        {
          userId: IDS.pm,
          fullName: "Vikram Kulkarni",
          email: "vikram@example.com",
          role: "project_manager",
        },
        {
          userId: IDS.engineer,
          fullName: "Meera Nair",
          email: "meera@example.com",
          role: "service",
        },
        {
          userId: IDS.owner,
          fullName: "Rohan Joshi",
          email: "rohan@example.com",
          role: "owner",
        },
      ]);

      function makeDetailSupabase(projectOutcome: {
        data: unknown;
        error: { message: string } | null;
      }) {
        return {
          from: (table: string) => {
            if (table === "projects") {
              const chain = {
                select: () => chain,
                eq: () => chain,
                maybeSingle: () => Promise.resolve(projectOutcome),
              };
              return chain;
            }
            if (table === "project_stages") {
              const chain = {
                select: () => chain,
                eq: () => chain,
                order: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: IDS.stage1,
                        company_id: IDS.company,
                        project_id: IDS.project,
                        stage_order: 1,
                        stage_key: "handover",
                        stage_label: "Handover",
                        description: null,
                        status: "in_progress",
                        is_terminal: false,
                        is_mandatory: true,
                        responsible_user_id: IDS.pm,
                        target_due_date: null,
                        started_at: "2026-12-12T00:00:00Z",
                        completed_at: null,
                        completed_by: null,
                        blocker_reason: null,
                        notes: null,
                        created_at: "2026-12-12T00:00:00Z",
                        updated_at: "2026-12-12T00:00:00Z",
                      },
                    ],
                    error: null,
                  }),
              };
              return chain;
            }
            if (table === "project_team_members") {
              const chain = {
                select: () => chain,
                eq: () => chain,
                order: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
                        company_id: IDS.company,
                        project_id: IDS.project,
                        user_id: IDS.pm,
                        assignment_role: "project_manager",
                        assigned_by: IDS.owner,
                        created_at: "2026-12-12T00:00:00Z",
                      },
                    ],
                    error: null,
                  }),
              };
              return chain;
            }
            if (table === "project_stage_history") {
              const chain = {
                select: () => chain,
                eq: () => chain,
                order: () => chain,
                limit: () => Promise.resolve({ data: [], error: null }),
              };
              return chain;
            }
            if (table === "profiles") {
              const chain = {
                select: () => chain,
                in: () =>
                  Promise.resolve({
                    data: [
                      {
                        id: IDS.pm,
                        full_name: "Vikram Kulkarni",
                        email: "vikram@example.com",
                      },
                    ],
                    error: null,
                  }),
              };
              return chain;
            }
            const chain = {
              select: () => chain,
              eq: () => chain,
              maybeSingle: () => Promise.resolve({ data: null, error: null }),
            };
            return chain;
          },
        } as unknown as NonNullable<Parameters<typeof getProjectDetail>[2]>["supabase"];
      }

      const projectRow = makeMockProjectDetail("service").project;

      // 1. Read-only role (`service`) does NOT fetch full directory and hides emails/roles
      const serviceRes = await getProjectDetail(
        makeAuthContext("service", IDS.engineer),
        IDS.project,
        { supabase: makeDetailSupabase({ data: projectRow, error: null }) }
      );
      expect(mockListActiveCompanyTeamMembers).not.toHaveBeenCalled();
      expect(serviceRes.status).toBe("ready");
      if (serviceRes.status === "ready") {
        expect(serviceRes.data.companyTeamMembers).toEqual([]);
        expect(serviceRes.data.pmCandidates).toEqual([]);
        expect(serviceRes.data.assignedPmName).toBe("Vikram Kulkarni");
        expect(serviceRes.data.team[0]?.workspaceRole).toBeNull();
        expect(
          JSON.stringify({
            team: serviceRes.data.team,
            companyTeamMembers: serviceRes.data.companyTeamMembers,
            pmCandidates: serviceRes.data.pmCandidates,
          })
        ).not.toContain("@example.com");
      }

      // 2. Managing PM receives non-PM assignable candidates cleanly without emails
      const pmRes = await getProjectDetail(
        makeAuthContext("project_manager", IDS.pm),
        IDS.project,
        { supabase: makeDetailSupabase({ data: projectRow, error: null }) }
      );
      expect(mockListActiveCompanyTeamMembers).toHaveBeenCalledTimes(1);
      if (pmRes.status === "ready") {
        expect(pmRes.data.pmCandidates).toEqual([]);
        expect(
          pmRes.data.companyTeamMembers.some((m) => m.role === "project_manager")
        ).toBe(false);
        expect(
          JSON.stringify({
            team: pmRes.data.team,
            companyTeamMembers: pmRes.data.companyTeamMembers,
            pmCandidates: pmRes.data.pmCandidates,
          })
        ).not.toContain("@example.com");
      }

      // 3. Distinguishes migration_pending, error, and not_found cleanly
      const pendingRes = await getProjectDetail(
        makeAuthContext("owner"),
        IDS.project,
        {
          supabase: makeDetailSupabase({
            data: null,
            error: { message: 'relation "public.projects" does not exist' },
          }),
        }
      );
      expect(pendingRes.status).toBe("migration_pending");

      const errRes = await getProjectDetail(
        makeAuthContext("owner"),
        IDS.project,
        {
          supabase: makeDetailSupabase({
            data: null,
            error: { message: "connection timeout" },
          }),
        }
      );
      expect(errRes).toEqual({
        status: "error",
        message: "Unable to load project details right now.",
      });

      const notFoundRes = await getProjectDetail(
        makeAuthContext("owner"),
        IDS.project,
        { supabase: makeDetailSupabase({ data: null, error: null }) }
      );
      expect(notFoundRes.status).toBe("not_found");
    });
  });
});
