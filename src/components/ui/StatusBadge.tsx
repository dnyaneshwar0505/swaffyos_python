import { cn } from "@/lib/utils/cn";
import {
  formatDamageRecoveryRequestStatus,
  formatStockHealthLabel,
  type MovementDirection,
  type StockHealthStatus,
} from "@/lib/inventory/presentation";
import type { DamageRecoveryRequestStatus } from "@/schemas/inventory";
import {
  formatProjectStageStatus,
  formatProjectStatus,
} from "@/lib/projects/presentation";
import { formatQuotationStatus } from "@/lib/quotations/presentation";
import { formatLeadStatus, formatSurveyStatus } from "@/schemas/leads";

const NEUTRAL_BADGE =
  "border-[#DDD7CA] bg-[#F5F2EB] text-[#353A36]";
const AMBER_BADGE =
  "border-amber-300/85 bg-[#FEF6E6] text-[#8A4B08]";
const GREEN_BADGE =
  "border-[#164E33]/25 bg-[#EAF4EE] text-[#14532D]";
const CRIMSON_BADGE =
  "border-rose-300/85 bg-rose-50/90 text-[#881337]";

const LEAD_STATUS_STYLES: Record<string, string> = {
  new: AMBER_BADGE,
  contacted: NEUTRAL_BADGE,
  qualified: AMBER_BADGE,
  survey_scheduled: AMBER_BADGE,
  survey_completed: GREEN_BADGE,
  quoted: AMBER_BADGE,
  won: GREEN_BADGE,
  lost: CRIMSON_BADGE,
};

const SURVEY_STATUS_STYLES: Record<string, string> = {
  scheduled: AMBER_BADGE,
  in_progress: AMBER_BADGE,
  completed: GREEN_BADGE,
  approved: GREEN_BADGE,
  cancelled: NEUTRAL_BADGE,
};

const QUOTATION_STATUS_STYLES: Record<string, string> = {
  draft: NEUTRAL_BADGE,
  in_review: AMBER_BADGE,
  approved: GREEN_BADGE,
  sent: AMBER_BADGE,
  accepted: GREEN_BADGE,
  rejected: CRIMSON_BADGE,
  expired: "border-[#DDD7CA] bg-[#F5F2EB] text-[#6B706B]",
  converted: GREEN_BADGE,
};

const PROJECT_STATUS_STYLES: Record<string, string> = {
  active: AMBER_BADGE,
  on_hold: CRIMSON_BADGE,
  completed: GREEN_BADGE,
  cancelled: CRIMSON_BADGE,
};

const PROJECT_STAGE_STATUS_STYLES: Record<string, string> = {
  pending: NEUTRAL_BADGE,
  in_progress: AMBER_BADGE,
  blocked: CRIMSON_BADGE,
  delayed: AMBER_BADGE,
  completed: GREEN_BADGE,
  skipped: "border-[#DDD7CA] bg-[#F5F2EB] text-[#6B706B]",
};

export function LeadStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        LEAD_STATUS_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatLeadStatus(status)}
    </span>
  );
}

export function SurveyStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        SURVEY_STATUS_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatSurveyStatus(status)}
    </span>
  );
}

export function QuotationStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        QUOTATION_STATUS_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatQuotationStatus(status)}
    </span>
  );
}

export function ProjectStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        PROJECT_STATUS_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatProjectStatus(status)}
    </span>
  );
}

export function ProjectStageStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        PROJECT_STAGE_STATUS_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatProjectStageStatus(status)}
    </span>
  );
}

const STOCK_HEALTH_STYLES: Record<StockHealthStatus, string> = {
  in_stock: GREEN_BADGE,
  low_stock: AMBER_BADGE,
  out_of_stock: CRIMSON_BADGE,
};

export function StockHealthBadge({ status }: { status: StockHealthStatus }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        STOCK_HEALTH_STYLES[status] ?? NEUTRAL_BADGE
      )}
    >
      {formatStockHealthLabel(status)}
    </span>
  );
}

const MOVEMENT_DIRECTION_STYLES: Record<MovementDirection, string> = {
  in: GREEN_BADGE,
  out: AMBER_BADGE,
  internal: NEUTRAL_BADGE,
};

const MOVEMENT_DIRECTION_LABELS: Record<MovementDirection, string> = {
  in: "Inflow",
  out: "Outflow",
  internal: "Internal",
};

export function MovementDirectionBadge({
  direction,
}: {
  direction: MovementDirection;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        MOVEMENT_DIRECTION_STYLES[direction] ?? NEUTRAL_BADGE
      )}
    >
      {MOVEMENT_DIRECTION_LABELS[direction] ?? direction}
    </span>
  );
}

const DAMAGE_RECOVERY_STATUS_STYLES: Record<DamageRecoveryRequestStatus, string> =
  {
    pending: AMBER_BADGE,
    approved: GREEN_BADGE,
    rejected: CRIMSON_BADGE,
    cancelled: NEUTRAL_BADGE,
  };

export function DamageRecoveryStatusBadge({
  status,
}: {
  status: DamageRecoveryRequestStatus | string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        DAMAGE_RECOVERY_STATUS_STYLES[status as DamageRecoveryRequestStatus] ??
          NEUTRAL_BADGE
      )}
    >
      {formatDamageRecoveryRequestStatus(status)}
    </span>
  );
}
