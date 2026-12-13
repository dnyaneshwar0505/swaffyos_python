import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import type { CompanyRole } from "@/lib/permissions/roles";
import { ALLOWED_PROJECT_STAGE_TRANSITIONS } from "@/lib/projects/engine";
import type {
  ProjectAssignmentRole,
  ProjectStageStatus,
  ProjectStatus,
} from "@/types/database";

export interface ProjectCapabilities {
  canReadAll: boolean;
  canReadAssigned: boolean;
  canRead: boolean;
  canManage: boolean;
  canAssignPm: boolean;
  canConvertFromQuotation: boolean;
  canViewQuotationValue: boolean;
  canViewLeadLink: boolean;
}

export function resolveProjectCapabilities(
  role: CompanyRole
): ProjectCapabilities {
  const canReadAll = hasPermission(role, "projects:read_all");
  const canReadAssigned = hasPermission(role, "projects:read_assigned");
  const canManage = hasPermission(role, "projects:manage");
  const canAssignPm = role === "owner" || role === "company_admin";

  return {
    canReadAll,
    canReadAssigned,
    canRead: canReadAll || canReadAssigned,
    canManage,
    canAssignPm,
    canConvertFromQuotation: canManage && canAssignPm,
    canViewQuotationValue: hasAnyPermission(role, [
      "quotations:read_all",
      "quotations:read_assigned",
    ]),
    canViewLeadLink: hasAnyPermission(role, [
      "leads:read_all",
      "leads:read_assigned",
    ]),
  };
}

const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  active: "Active",
  on_hold: "On Hold",
  completed: "Completed",
  cancelled: "Cancelled",
};

const STAGE_STATUS_LABELS: Record<ProjectStageStatus, string> = {
  pending: "Pending",
  in_progress: "In Progress",
  blocked: "Blocked",
  delayed: "Delayed",
  completed: "Completed",
  skipped: "Skipped",
};

const ASSIGNMENT_ROLE_LABELS: Record<ProjectAssignmentRole, string> = {
  project_manager: "Project Manager",
  site_engineer: "Site Engineer",
  coordinator: "Coordinator",
  technician: "Technician",
  observer: "Observer",
};

export function formatProjectStatus(status: string): string {
  return PROJECT_STATUS_LABELS[status as ProjectStatus] ?? status;
}

export function formatProjectStageStatus(status: string): string {
  return STAGE_STATUS_LABELS[status as ProjectStageStatus] ?? status;
}

export function formatProjectAssignmentRole(role: string): string {
  return ASSIGNMENT_ROLE_LABELS[role as ProjectAssignmentRole] ?? role;
}

export function getAllowedNextStageStatuses(params: {
  currentStatus: ProjectStageStatus;
  isTerminal: boolean;
  isMandatory?: boolean;
  hasIncompletePriorStage: boolean;
  projectStatus: ProjectStatus;
}): ProjectStageStatus[] {
  if (
    params.projectStatus === "completed" ||
    params.projectStatus === "cancelled"
  ) {
    return [];
  }

  const isMandatory = params.isMandatory ?? true;

  return ALLOWED_PROJECT_STAGE_TRANSITIONS[params.currentStatus].filter(
    (target) => {
      if ((params.isTerminal || isMandatory) && target === "skipped") {
        return false;
      }
      if (
        params.projectStatus === "on_hold" &&
        (target === "in_progress" || target === "completed")
      ) {
        return false;
      }
      if (
        params.hasIncompletePriorStage &&
        (target === "in_progress" || target === "completed" || target === "skipped")
      ) {
        return false;
      }
      return true;
    }
  );
}
