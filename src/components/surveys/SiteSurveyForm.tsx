"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  createSiteSurveyAction,
  updateSiteSurveyAction,
} from "@/lib/leads/actions";
import type { TeamMemberOption } from "@/lib/leads/queries";
import { toDatetimeLocalValue } from "@/lib/utils/dates";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  CONNECTION_TYPES,
  ROOF_TYPES,
  SHADING_OPTIONS,
  SURVEY_STATUSES,
  siteSurveyFormSchema,
  type SiteSurveyFormRawInput,
} from "@/schemas/leads";
import type {
  ElectricityConnectionType,
  LeadRequirementType,
  RoofType,
  ShadingAssessment,
  SiteSurveyStatus,
  Tables,
} from "@/types/database";

export interface LeadSelectOption {
  id: string;
  customer_name: string;
  phone: string;
  address: string | null;
  city: string | null;
  state: string | null;
  requirement_type: LeadRequirementType;
}

interface SiteSurveyFormProps {
  mode: "create" | "edit";
  teamMembers: TeamMemberOption[];
  canApprove: boolean;
  lockedLeadId?: string;
  defaultSiteAddress?: string;
  leadsForSelect?: LeadSelectOption[];
  initialSurvey?: Tables<"site_surveys">;
  onSaved?: () => void;
}

type SurveyField = keyof SiteSurveyFormRawInput;

function buildAddressFromLead(lead: LeadSelectOption | undefined): string {
  if (!lead) {
    return "";
  }
  return [lead.address, lead.city, lead.state].filter(Boolean).join(", ");
}

export function SiteSurveyForm({
  mode,
  teamMembers,
  canApprove,
  lockedLeadId,
  defaultSiteAddress = "",
  leadsForSelect = [],
  initialSurvey,
  onSaved,
}: SiteSurveyFormProps) {
  const router = useRouter();
  const submitLockRef = useRef(false);

  const initialLeadId =
    initialSurvey?.lead_id ?? lockedLeadId ?? leadsForSelect[0]?.id ?? "";

  const [leadId, setLeadId] = useState(initialLeadId);
  const [status, setStatus] = useState<SiteSurveyStatus>(
    initialSurvey?.status ?? "scheduled"
  );
  const [scheduledFor, setScheduledFor] = useState(
    toDatetimeLocalValue(initialSurvey?.scheduled_for)
  );
  const [surveyorUserId, setSurveyorUserId] = useState(
    initialSurvey?.surveyor_user_id ?? ""
  );
  const [siteAddress, setSiteAddress] = useState(
    initialSurvey?.site_address ??
      (defaultSiteAddress ||
        buildAddressFromLead(
          leadsForSelect.find((item) => item.id === initialLeadId)
        ))
  );
  const [roofType, setRoofType] = useState<"" | RoofType>(
    initialSurvey?.roof_type ?? ""
  );
  const [availableRoofAreaSqft, setAvailableRoofAreaSqft] = useState(
    initialSurvey?.available_roof_area_sqft !== null &&
      initialSurvey?.available_roof_area_sqft !== undefined
      ? String(initialSurvey.available_roof_area_sqft)
      : ""
  );
  const [shadingAssessment, setShadingAssessment] = useState<
    "" | ShadingAssessment
  >(initialSurvey?.shading_assessment ?? "");
  const [electricityConnectionType, setElectricityConnectionType] = useState<
    "" | ElectricityConnectionType
  >(initialSurvey?.electricity_connection_type ?? "");
  const [discomName, setDiscomName] = useState(
    initialSurvey?.discom_name ?? ""
  );
  const [sanctionedLoadKw, setSanctionedLoadKw] = useState(
    initialSurvey?.sanctioned_load_kw !== null &&
      initialSurvey?.sanctioned_load_kw !== undefined
      ? String(initialSurvey.sanctioned_load_kw)
      : ""
  );
  const [recommendedCapacityKw, setRecommendedCapacityKw] = useState(
    initialSurvey?.recommended_capacity_kw !== null &&
      initialSurvey?.recommended_capacity_kw !== undefined
      ? String(initialSurvey.recommended_capacity_kw)
      : ""
  );
  const [surveyNotes, setSurveyNotes] = useState(
    initialSurvey?.survey_notes ?? ""
  );

  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<SurveyField, string>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const availableStatuses = canApprove
    ? SURVEY_STATUSES
    : SURVEY_STATUSES.filter((item) => item.value !== "approved");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitLockRef.current || isSubmitting) {
      return;
    }

    setFormError(null);
    setSuccessMessage(null);

    const payload: SiteSurveyFormRawInput = {
      leadId,
      status,
      scheduledFor,
      surveyorUserId,
      siteAddress,
      roofType,
      availableRoofAreaSqft,
      shadingAssessment,
      electricityConnectionType,
      discomName,
      sanctionedLoadKw,
      recommendedCapacityKw,
      surveyNotes,
    };

    const parsed = siteSurveyFormSchema.safeParse(payload);
    if (!parsed.success) {
      setFieldErrors(getZodFieldErrors(parsed.error));
      setFormError("Please review the highlighted site survey fields.");
      return;
    }

    setFieldErrors({});
    submitLockRef.current = true;
    setIsSubmitting(true);

    try {
      const result =
        mode === "create"
          ? await createSiteSurveyAction(payload)
          : await updateSiteSurveyAction(initialSurvey!.id, payload);

      if (result.status === "validation_error") {
        setFieldErrors(result.fieldErrors);
        setFormError(result.message);
        submitLockRef.current = false;
        setIsSubmitting(false);
        return;
      }

      if (result.status === "error") {
        setFormError(result.message);
        submitLockRef.current = false;
        setIsSubmitting(false);
        return;
      }

      setSuccessMessage(
        mode === "create"
          ? "Site survey scheduled."
          : "Site survey updated."
      );
      if (mode === "create") {
        setSurveyNotes("");
      }
      submitLockRef.current = false;
      setIsSubmitting(false);
      router.refresh();
      onSaved?.();
    } catch {
      setFormError("Unable to save site survey right now. Please try again.");
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      {formError ? <Alert tone="error">{formError}</Alert> : null}
      {successMessage ? <Alert tone="success">{successMessage}</Alert> : null}

      {!lockedLeadId && mode === "create" ? (
        <Select
          id="survey-lead-select"
          name="leadId"
          label="Lead / customer"
          value={leadId}
          disabled={isSubmitting}
          error={fieldErrors.leadId}
          onChange={(e) => {
            const nextId = e.target.value;
            setLeadId(nextId);
            const selectedLead = leadsForSelect.find((l) => l.id === nextId);
            const derived = buildAddressFromLead(selectedLead);
            if (derived && !siteAddress.trim()) {
              setSiteAddress(derived);
            }
          }}
        >
          {leadsForSelect.length === 0 ? (
            <option value="">No leads available</option>
          ) : null}
          {leadsForSelect.map((lead) => (
            <option key={lead.id} value={lead.id}>
              {lead.customer_name} ({lead.phone})
            </option>
          ))}
        </Select>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-3">
        <Select
          id={`${mode}-survey-status`}
          name="status"
          label="Survey status"
          value={status}
          disabled={isSubmitting}
          error={fieldErrors.status}
          onChange={(e) => setStatus(e.target.value as SiteSurveyStatus)}
        >
          {availableStatuses.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>

        <Input
          id={`${mode}-survey-scheduled`}
          name="scheduledFor"
          type="datetime-local"
          label="Scheduled date & time"
          hint="Optional"
          value={scheduledFor}
          disabled={isSubmitting}
          error={fieldErrors.scheduledFor}
          onChange={(e) => setScheduledFor(e.target.value)}
        />

        <Select
          id={`${mode}-survey-surveyor`}
          name="surveyorUserId"
          label="Assigned surveyor"
          value={surveyorUserId}
          disabled={isSubmitting}
          error={fieldErrors.surveyorUserId}
          onChange={(e) => setSurveyorUserId(e.target.value)}
        >
          <option value="">Unassigned</option>
          {teamMembers.map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.fullName}
            </option>
          ))}
        </Select>
      </div>

      <Input
        id={`${mode}-survey-address`}
        name="siteAddress"
        label="Site address"
        placeholder="Full roof / installation site address"
        required
        value={siteAddress}
        disabled={isSubmitting}
        error={fieldErrors.siteAddress}
        onChange={(e) => setSiteAddress(e.target.value)}
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <Select
          id={`${mode}-survey-roof-type`}
          name="roofType"
          label="Roof type"
          hint="Optional"
          value={roofType}
          disabled={isSubmitting}
          error={fieldErrors.roofType}
          onChange={(e) => setRoofType(e.target.value as "" | RoofType)}
        >
          <option value="">Not assessed</option>
          {ROOF_TYPES.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>

        <Input
          id={`${mode}-survey-roof-area`}
          name="availableRoofAreaSqft"
          type="number"
          min="0"
          step="1"
          label="Available area (sq ft)"
          hint="Optional"
          placeholder="650"
          value={availableRoofAreaSqft}
          disabled={isSubmitting}
          error={fieldErrors.availableRoofAreaSqft}
          onChange={(e) => setAvailableRoofAreaSqft(e.target.value)}
        />

        <Select
          id={`${mode}-survey-shading`}
          name="shadingAssessment"
          label="Shading condition"
          hint="Optional"
          value={shadingAssessment}
          disabled={isSubmitting}
          error={fieldErrors.shadingAssessment}
          onChange={(e) =>
            setShadingAssessment(e.target.value as "" | ShadingAssessment)
          }
        >
          <option value="">Not assessed</option>
          {SHADING_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Select
          id={`${mode}-survey-connection`}
          name="electricityConnectionType"
          label="Connection type"
          hint="Optional"
          value={electricityConnectionType}
          disabled={isSubmitting}
          error={fieldErrors.electricityConnectionType}
          onChange={(e) =>
            setElectricityConnectionType(
              e.target.value as "" | ElectricityConnectionType
            )
          }
        >
          <option value="">Not verified</option>
          {CONNECTION_TYPES.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>

        <Input
          id={`${mode}-survey-discom`}
          name="discomName"
          label="DISCOM / Utility"
          hint="Optional"
          placeholder="MSEDCL / BESCOM"
          value={discomName}
          disabled={isSubmitting}
          error={fieldErrors.discomName}
          onChange={(e) => setDiscomName(e.target.value)}
        />

        <Input
          id={`${mode}-survey-sanctioned-load`}
          name="sanctionedLoadKw"
          type="number"
          min="0"
          step="0.1"
          label="Sanctioned load (kW)"
          hint="Optional"
          placeholder="5"
          value={sanctionedLoadKw}
          disabled={isSubmitting}
          error={fieldErrors.sanctionedLoadKw}
          onChange={(e) => setSanctionedLoadKw(e.target.value)}
        />

        <Input
          id={`${mode}-survey-rec-kw`}
          name="recommendedCapacityKw"
          type="number"
          min="0.1"
          step="0.1"
          label="Recommended capacity (kW)"
          hint="Optional"
          placeholder="6"
          value={recommendedCapacityKw}
          disabled={isSubmitting}
          error={fieldErrors.recommendedCapacityKw}
          onChange={(e) => setRecommendedCapacityKw(e.target.value)}
        />
      </div>

      <Textarea
        id={`${mode}-survey-notes`}
        name="surveyNotes"
        label="Technical survey notes"
        hint="Optional"
        placeholder="Earthing route, inverter placement, meter location, parapet height..."
        rows={3}
        value={surveyNotes}
        disabled={isSubmitting}
        error={fieldErrors.surveyNotes}
        onChange={(e) => setSurveyNotes(e.target.value)}
      />

      <div className="flex justify-end">
        <Button
          type="submit"
          size="md"
          isLoading={isSubmitting}
          loadingText={mode === "create" ? "Scheduling..." : "Saving survey..."}
        >
          {mode === "create" ? "Save site survey" : "Update site survey"}
        </Button>
      </div>
    </form>
  );
}
