import { hasPermission } from "@/lib/permissions";
import type { CompanyRole } from "@/lib/permissions/roles";
import type {
  ProjectStageStatus,
  ProjectStatus,
  QuotationStatus,
} from "@/types/database";

export interface DefaultEpcStageDefinition {
  stageOrder: number;
  stageKey: string;
  stageLabel: string;
  description: string;
  isTerminal: boolean;
  isMandatory: boolean;
}

export const DEFAULT_EPC_STAGES: readonly DefaultEpcStageDefinition[] = [
  {
    stageOrder: 1,
    stageKey: "handover",
    stageLabel: "Handover",
    description:
      "Contract handover, customer dossier review, and site kickoff.",
    isTerminal: false,
    isMandatory: true,
  },
  {
    stageOrder: 2,
    stageKey: "engineering_procurement",
    stageLabel: "Engineering & Procurement",
    description: "SLD/BOS freeze, equipment allocation, and dispatch.",
    isTerminal: false,
    isMandatory: true,
  },
  {
    stageOrder: 3,
    stageKey: "installation",
    stageLabel: "Installation",
    description:
      "Structure mounting, module installation, inverter, and AC/DC wiring.",
    isTerminal: false,
    isMandatory: true,
  },
  {
    stageOrder: 4,
    stageKey: "discom_net_metering",
    stageLabel: "DISCOM Net Metering",
    description:
      "DISCOM approval, inspection, and bi-directional net-meter installation.",
    isTerminal: false,
    isMandatory: true,
  },
  {
    stageOrder: 5,
    stageKey: "commissioning",
    stageLabel: "Commissioning",
    description:
      "Grid synchronization, safety testing, and generation validation.",
    isTerminal: false,
    isMandatory: true,
  },
  {
    stageOrder: 6,
    stageKey: "completed",
    stageLabel: "Completed",
    description:
      "Customer handover documentation and final completion sign-off.",
    isTerminal: true,
    isMandatory: true,
  },
] as const;

export const ALLOWED_PROJECT_STAGE_TRANSITIONS: Record<
  ProjectStageStatus,
  readonly ProjectStageStatus[]
> = {
  pending: ["in_progress", "blocked", "delayed", "completed", "skipped"],
  in_progress: ["pending", "blocked", "delayed", "completed"],
  blocked: ["pending", "in_progress", "delayed"],
  delayed: ["in_progress", "blocked", "completed"],
  completed: [],
  skipped: [],
};

export interface StageProgressInput {
  stageOrder: number;
  stageKey: string;
  stageLabel: string;
  status: ProjectStageStatus;
  isTerminal: boolean;
  isMandatory?: boolean;
}

export interface ComputedProjectProgress {
  completedCount: number;
  effectiveTotalCount: number;
  progressPct: number;
  currentStageKey: string;
  currentStageLabel: string;
  terminalCompleted: boolean;
}

/**
 * Derives project-level completion percentage and current stage strictly from
 * ordered execution stages. Delayed, blocked, pending, and in-progress stages
 * never receive false completion credit; skipped stages leave the denominator.
 */
export function computeProjectProgressFromStages(
  stages: readonly StageProgressInput[]
): ComputedProjectProgress {
  const ordered = [...stages].sort((a, b) => a.stageOrder - b.stageOrder);
  if (ordered.length === 0) {
    return {
      completedCount: 0,
      effectiveTotalCount: 0,
      progressPct: 0,
      currentStageKey: "handover",
      currentStageLabel: "Handover",
      terminalCompleted: false,
    };
  }

  let completedCount = 0;
  let effectiveTotalCount = 0;
  let terminalCompleted = false;

  for (const stage of ordered) {
    if (stage.status !== "skipped") {
      effectiveTotalCount += 1;
    }
    if (stage.status === "completed") {
      completedCount += 1;
      if (stage.isTerminal) {
        terminalCompleted = true;
      }
    }
  }

  const safeDenominator = Math.max(effectiveTotalCount, 1);
  const progressPct =
    Math.round(((completedCount * 100) / safeDenominator + Number.EPSILON) * 100) /
    100;

  const currentStage =
    ordered.find((s) => s.status !== "completed" && s.status !== "skipped") ??
    ordered[ordered.length - 1]!;

  return {
    completedCount,
    effectiveTotalCount: safeDenominator,
    progressPct,
    currentStageKey: currentStage.stageKey,
    currentStageLabel: currentStage.stageLabel,
    terminalCompleted,
  };
}

/**
 * Authorizes converting an accepted quotation into a solar project.
 * Enforces both `projects:manage` and quotation conversion authority (`owner`
 * or `company_admin`), matching Migration 0012 `guard_quotation_write()`.
 */
export function authorizeQuotationConversion(params: {
  actorRole: CompanyRole;
  quotationStatus: QuotationStatus;
  isLatestRevision: boolean;
  convertedProjectId: string | null;
}): { ok: true } | { ok: false; error: string } {
  if (
    !hasPermission(params.actorRole, "projects:manage") ||
    (params.actorRole !== "owner" && params.actorRole !== "company_admin")
  ) {
    return {
      ok: false,
      error:
        "Only company owners and company admins can convert accepted quotations into projects.",
    };
  }

  if (!params.isLatestRevision) {
    return {
      ok: false,
      error:
        "Only the latest revision of an accepted quotation can be converted to a project.",
    };
  }

  if (params.convertedProjectId || params.quotationStatus === "converted") {
    return {
      ok: false,
      error: "This quotation has already been converted into a project.",
    };
  }

  if (params.quotationStatus !== "accepted") {
    return {
      ok: false,
      error: "Only accepted quotations can be converted into solar projects.",
    };
  }

  return { ok: true };
}

/**
 * Validates whether a stage transition is permitted given current project state,
 * sequential dependencies, terminal stage rules, and blocker justification.
 */
export function authorizeStageTransition(params: {
  actorRole: CompanyRole;
  projectStatus: ProjectStatus;
  stage: StageProgressInput;
  targetStatus: ProjectStageStatus;
  allStages: readonly StageProgressInput[];
  blockerReason?: string | null;
}): { ok: true } | { ok: false; error: string } {
  const {
    actorRole,
    projectStatus,
    stage,
    targetStatus,
    allStages,
    blockerReason,
  } = params;

  if (!hasPermission(actorRole, "projects:manage")) {
    return {
      ok: false,
      error: "Your workspace role does not include permission to update project stages.",
    };
  }

  if (projectStatus === "cancelled" || projectStatus === "completed") {
    return {
      ok: false,
      error: `Stages cannot be modified while the project is ${projectStatus}.`,
    };
  }

  if (
    projectStatus === "on_hold" &&
    (targetStatus === "in_progress" || targetStatus === "completed")
  ) {
    return {
      ok: false,
      error: "Resume the project from On Hold before advancing or completing stages.",
    };
  }

  if (targetStatus === stage.status) {
    return {
      ok: false,
      error: `Stage "${stage.stageLabel}" is already in ${stage.status} status.`,
    };
  }

  const allowedTargets = ALLOWED_PROJECT_STAGE_TRANSITIONS[stage.status];
  if (!allowedTargets.includes(targetStatus)) {
    return {
      ok: false,
      error: `Cannot transition stage "${stage.stageLabel}" from ${stage.status} to ${targetStatus}.`,
    };
  }

  if (stage.isTerminal && targetStatus === "skipped") {
    return {
      ok: false,
      error: "The final Completed stage cannot be skipped.",
    };
  }

  const isMandatory = stage.isMandatory ?? true;
  if (isMandatory && targetStatus === "skipped") {
    return {
      ok: false,
      error: `Mandatory EPC stage "${stage.stageLabel}" cannot be skipped.`,
    };
  }

  if (
    targetStatus === "in_progress" ||
    targetStatus === "completed" ||
    targetStatus === "skipped"
  ) {
    const hasIncompletePriorStage = allStages.some(
      (prior) =>
        prior.stageOrder < stage.stageOrder &&
        prior.status !== "completed" &&
        prior.status !== "skipped"
    );

    if (hasIncompletePriorStage) {
      return {
        ok: false,
        error: `Complete or skip prior stages before marking "${stage.stageLabel}" as ${targetStatus}.`,
      };
    }
  }

  if (stage.isTerminal && targetStatus === "completed") {
    const hasIncompleteMandatory = allStages.some(
      (s) => !s.isTerminal && (s.isMandatory ?? true) && s.status !== "completed"
    );
    if (hasIncompleteMandatory) {
      return {
        ok: false,
        error:
          "Cannot mark project completed while mandatory EPC stages remain incomplete.",
      };
    }
  }

  if (targetStatus === "blocked" || targetStatus === "delayed") {
    const cleanReason = blockerReason?.trim() ?? "";
    if (cleanReason.length < 5) {
      return {
        ok: false,
        error: `Please provide a clear reason (at least 5 characters) when marking a stage ${targetStatus}.`,
      };
    }
  }

  return { ok: true };
}
