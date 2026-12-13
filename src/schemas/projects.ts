import { z } from "zod";
import { QUOTATION_UUID_PATTERN } from "@/schemas/quotations";

export const PROJECT_STATUSES = [
  "active",
  "on_hold",
  "completed",
  "cancelled",
] as const;

export const PROJECT_EDITABLE_STATUSES = [
  "active",
  "on_hold",
  "cancelled",
] as const;

export const PROJECT_STAGE_STATUSES = [
  "pending",
  "in_progress",
  "blocked",
  "delayed",
  "completed",
  "skipped",
] as const;

export const PROJECT_ASSIGNMENT_ROLES = [
  "project_manager",
  "site_engineer",
  "coordinator",
  "technician",
  "observer",
] as const;

export const PROJECT_SEGMENTS = ["residential", "commercial"] as const;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function uuidField(label: string) {
  return z
    .string({ error: `${label} is required.` })
    .trim()
    .regex(QUOTATION_UUID_PATTERN, `${label} must be a valid UUID.`);
}

function optionalUuidField(label: string) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .regex(QUOTATION_UUID_PATTERN, `${label} must be a valid UUID.`)
      .nullable()
      .optional()
  );
}

function optionalTrimmedString(maxLen: number, label: string, minLen = 1) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .min(minLen, `${label} must be at least ${minLen} characters.`)
      .max(maxLen, `${label} must be ${maxLen} characters or fewer.`)
      .nullable()
      .optional()
  );
}

function optionalDateField(label: string) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .regex(DATE_PATTERN, `${label} must use YYYY-MM-DD format.`)
      .nullable()
      .optional()
  );
}

export const convertQuotationToProjectSchema = z
  .object({
    quotationId: uuidField("Quotation ID"),
    projectName: optionalTrimmedString(160, "Project name", 2),
    assignedPmUserId: optionalUuidField("Assigned project manager"),
    targetStartDate: optionalDateField("Target start date"),
    expectedCompletionDate: optionalDateField("Expected completion date"),
    notes: optionalTrimmedString(2000, "Project notes", 1),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (
      val.targetStartDate &&
      val.expectedCompletionDate &&
      val.expectedCompletionDate < val.targetStartDate
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedCompletionDate"],
        message: "Expected completion date cannot precede target start date.",
      });
    }
  });

export const transitionProjectStageSchema = z
  .object({
    projectId: uuidField("Project ID"),
    stageId: uuidField("Stage ID"),
    targetStatus: z.enum(PROJECT_STAGE_STATUSES),
    responsibleUserId: optionalUuidField("Responsible employee"),
    updateResponsible: z.boolean().optional().default(false),
    targetDueDate: optionalDateField("Target due date"),
    updateDueDate: z.boolean().optional().default(false),
    blockerReason: optionalTrimmedString(1000, "Reason", 1),
    notes: optionalTrimmedString(1500, "Stage notes", 1),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (val.targetStatus === "blocked" || val.targetStatus === "delayed") {
      const reason = val.blockerReason?.trim() ?? "";
      if (reason.length < 5) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["blockerReason"],
          message: `Please provide a reason (at least 5 characters) when marking a stage ${val.targetStatus}.`,
        });
      }
    }
  });

export const updateProjectDetailsSchema = z
  .object({
    projectId: uuidField("Project ID"),
    projectName: z
      .string({ error: "Project name is required." })
      .trim()
      .min(2, "Project name must be at least 2 characters.")
      .max(160, "Project name must be 160 characters or fewer."),
    status: z.enum(PROJECT_EDITABLE_STATUSES),
    assignedPmUserId: optionalUuidField("Assigned project manager"),
    targetStartDate: optionalDateField("Target start date"),
    expectedCompletionDate: optionalDateField("Expected completion date"),
    siteAddress: optionalTrimmedString(500, "Site address", 2),
    notes: optionalTrimmedString(2000, "Project notes", 1),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (
      val.targetStartDate &&
      val.expectedCompletionDate &&
      val.expectedCompletionDate < val.targetStartDate
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expectedCompletionDate"],
        message: "Expected completion date cannot precede target start date.",
      });
    }
  });

export const assignProjectMemberSchema = z.object({
  projectId: uuidField("Project ID"),
  userId: uuidField("Team member"),
  assignmentRole: z.enum(PROJECT_ASSIGNMENT_ROLES),
  submissionToken: optionalUuidField("Submission token"),
});

export const removeProjectMemberSchema = z.object({
  projectId: uuidField("Project ID"),
  userId: uuidField("Team member"),
});

const UNSAFE_POSTGREST_SEARCH_PATTERN = /[(),.%_\\]/;

export const listProjectsFilterSchema = z.object({
  page: z.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.number().int().min(1).max(100).optional().default(20),
  status: z.enum(["all", ...PROJECT_STATUSES]).optional().default("all"),
  segment: z.enum(["all", ...PROJECT_SEGMENTS]).optional().default("all"),
  query: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .min(1, "Search query must be at least 1 character.")
      .max(120, "Search query must be 120 characters or fewer.")
      .refine(
        (val) => !UNSAFE_POSTGREST_SEARCH_PATTERN.test(val),
        "Search query cannot include commas, parentheses, periods, or wildcard characters."
      )
      .nullable()
      .optional()
  ),
});

export type ConvertQuotationToProjectInput = z.input<
  typeof convertQuotationToProjectSchema
>;
export type TransitionProjectStageInput = z.input<
  typeof transitionProjectStageSchema
>;
export type UpdateProjectDetailsInput = z.input<
  typeof updateProjectDetailsSchema
>;
export type AssignProjectMemberInput = z.input<
  typeof assignProjectMemberSchema
>;
export type RemoveProjectMemberInput = z.input<
  typeof removeProjectMemberSchema
>;
