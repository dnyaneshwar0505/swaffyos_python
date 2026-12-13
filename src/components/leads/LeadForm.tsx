"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import { createLeadAction, updateLeadAction } from "@/lib/leads/actions";
import type { TeamMemberOption } from "@/lib/leads/queries";
import type { BusinessType } from "@/lib/permissions/roles";
import { toDatetimeLocalValue } from "@/lib/utils/dates";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  LEAD_CUSTOMER_TYPES,
  LEAD_REQUIREMENT_TYPES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  ROOF_OWNERSHIP_OPTIONS,
  leadFormSchema,
  type LeadFormRawInput,
} from "@/schemas/leads";
import type {
  LeadCustomerType,
  LeadRequirementType,
  LeadSource,
  LeadStatus,
  RoofOwnership,
  Tables,
} from "@/types/database";

interface LeadFormProps {
  mode: "create" | "edit";
  companyBusinessType: BusinessType;
  teamMembers: TeamMemberOption[];
  canAssign: boolean;
  currentUserId: string;
  initialLead?: Tables<"leads">;
  onSaved?: () => void;
}

type LeadField = keyof LeadFormRawInput;

export function LeadForm({
  mode,
  companyBusinessType,
  teamMembers,
  canAssign,
  currentUserId,
  initialLead,
  onSaved,
}: LeadFormProps) {
  const router = useRouter();
  const submitLockRef = useRef(false);

  const defaultRequirement: LeadRequirementType =
    initialLead?.requirement_type ??
    (companyBusinessType === "commercial" ? "commercial" : "residential");

  const defaultCustomerType: LeadCustomerType =
    initialLead?.customer_type ??
    (defaultRequirement === "commercial" ? "business" : "homeowner");

  const [customerName, setCustomerName] = useState(
    initialLead?.customer_name ?? ""
  );
  const [phone, setPhone] = useState(initialLead?.phone ?? "");
  const [email, setEmail] = useState(initialLead?.email ?? "");
  const [city, setCity] = useState(initialLead?.city ?? "");
  const [state, setState] = useState(initialLead?.state ?? "");
  const [address, setAddress] = useState(initialLead?.address ?? "");
  const [requirementType, setRequirementType] =
    useState<LeadRequirementType>(defaultRequirement);
  const [customerType, setCustomerType] =
    useState<LeadCustomerType>(defaultCustomerType);
  const [monthlyBillInr, setMonthlyBillInr] = useState(
    initialLead?.monthly_bill_inr !== null &&
      initialLead?.monthly_bill_inr !== undefined
      ? String(initialLead.monthly_bill_inr)
      : ""
  );
  const [monthlyConsumptionKwh, setMonthlyConsumptionKwh] = useState(
    initialLead?.monthly_consumption_kwh !== null &&
      initialLead?.monthly_consumption_kwh !== undefined
      ? String(initialLead.monthly_consumption_kwh)
      : ""
  );
  const [expectedCapacityKw, setExpectedCapacityKw] = useState(
    initialLead?.expected_capacity_kw !== null &&
      initialLead?.expected_capacity_kw !== undefined
      ? String(initialLead.expected_capacity_kw)
      : ""
  );
  const [commercialBusinessName, setCommercialBusinessName] = useState(
    initialLead?.commercial_business_name ?? ""
  );
  const [gstNumber, setGstNumber] = useState(initialLead?.gst_number ?? "");
  const [roofOwnership, setRoofOwnership] = useState<"" | RoofOwnership>(
    initialLead?.roof_ownership ?? ""
  );
  const [leadSource, setLeadSource] = useState<LeadSource>(
    initialLead?.lead_source ?? "manual"
  );
  const [status, setStatus] = useState<LeadStatus>(initialLead?.status ?? "new");
  const [assignedTo, setAssignedTo] = useState(
    initialLead?.assigned_to ?? (canAssign ? "" : currentUserId)
  );
  const [followUpAt, setFollowUpAt] = useState(
    toDatetimeLocalValue(initialLead?.follow_up_at)
  );
  const [notes, setNotes] = useState(initialLead?.notes ?? "");
  const [lostReason, setLostReason] = useState(initialLead?.lost_reason ?? "");

  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<LeadField, string>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  function buildPayload(): LeadFormRawInput {
    return {
      customerName,
      phone,
      email,
      city,
      state,
      address,
      customerType,
      requirementType,
      monthlyBillInr,
      monthlyConsumptionKwh,
      expectedCapacityKw,
      commercialBusinessName:
        requirementType === "commercial" ? commercialBusinessName : "",
      gstNumber: requirementType === "commercial" ? gstNumber : "",
      roofOwnership: requirementType === "residential" ? roofOwnership : "",
      leadSource,
      status,
      assignedTo,
      followUpAt,
      notes,
      lostReason: status === "lost" ? lostReason : "",
    };
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitLockRef.current || isSubmitting) {
      return;
    }

    setFormError(null);
    setSuccessMessage(null);

    const payload = buildPayload();
    const parsed = leadFormSchema.safeParse(payload);
    if (!parsed.success) {
      setFieldErrors(getZodFieldErrors(parsed.error));
      setFormError("Please review the highlighted fields before saving.");
      return;
    }

    setFieldErrors({});
    submitLockRef.current = true;
    setIsSubmitting(true);

    try {
      const result =
        mode === "create"
          ? await createLeadAction(payload)
          : await updateLeadAction(initialLead!.id, payload);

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

      if (mode === "create" && result.id) {
        setSuccessMessage("Lead saved. Opening lead profile...");
        router.replace(`/leads/${result.id}`);
        router.refresh();
        return;
      }

      setSuccessMessage("Lead changes saved.");
      submitLockRef.current = false;
      setIsSubmitting(false);
      router.refresh();
      onSaved?.();
    } catch {
      setFormError("Unable to save lead right now. Please try again.");
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6">
      {formError ? <Alert tone="error">{formError}</Alert> : null}
      {successMessage ? <Alert tone="success">{successMessage}</Alert> : null}

      <section className="space-y-4">
        <h3 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
          Customer &amp; Contact
        </h3>

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id={`${mode}-lead-name`}
            name="customerName"
            label="Customer name"
            placeholder="Rajesh Sharma"
            required
            value={customerName}
            disabled={isSubmitting}
            error={fieldErrors.customerName}
            onChange={(e) => setCustomerName(e.target.value)}
          />

          <Input
            id={`${mode}-lead-phone`}
            name="phone"
            type="tel"
            label="Phone number"
            placeholder="+91 98765 43210"
            required
            value={phone}
            disabled={isSubmitting}
            error={fieldErrors.phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <Input
            id={`${mode}-lead-email`}
            name="email"
            type="email"
            label="Email"
            hint="Optional"
            placeholder="customer@example.com"
            value={email}
            disabled={isSubmitting}
            error={fieldErrors.email}
            onChange={(e) => setEmail(e.target.value)}
          />

          <Input
            id={`${mode}-lead-city`}
            name="city"
            label="City"
            hint="Optional"
            placeholder="Pune"
            value={city}
            disabled={isSubmitting}
            error={fieldErrors.city}
            onChange={(e) => setCity(e.target.value)}
          />

          <Input
            id={`${mode}-lead-state`}
            name="state"
            label="State"
            hint="Optional"
            placeholder="Maharashtra"
            value={state}
            disabled={isSubmitting}
            error={fieldErrors.state}
            onChange={(e) => setState(e.target.value)}
          />
        </div>

        <Input
          id={`${mode}-lead-address`}
          name="address"
          label="Site address"
          hint="Optional"
          placeholder="Plot 14, Kothrud, Pune"
          value={address}
          disabled={isSubmitting}
          error={fieldErrors.address}
          onChange={(e) => setAddress(e.target.value)}
        />
      </section>

      <section className="space-y-4">
        <h3 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
          Solar Requirement &amp; Sizing
        </h3>

        <div className="grid gap-4 sm:grid-cols-2">
          <Select
            id={`${mode}-lead-requirement`}
            name="requirementType"
            label="Solar requirement"
            value={requirementType}
            disabled={isSubmitting}
            error={fieldErrors.requirementType}
            onChange={(e) => {
              const nextReq = e.target.value as LeadRequirementType;
              setRequirementType(nextReq);
              if (
                nextReq === "commercial" &&
                customerType === "homeowner"
              ) {
                setCustomerType("business");
              } else if (
                nextReq === "residential" &&
                (customerType === "business" || customerType === "industrial")
              ) {
                setCustomerType("homeowner");
              }
            }}
          >
            {LEAD_REQUIREMENT_TYPES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>

          <Select
            id={`${mode}-lead-customer-type`}
            name="customerType"
            label="Customer type"
            value={customerType}
            disabled={isSubmitting}
            error={fieldErrors.customerType}
            onChange={(e) =>
              setCustomerType(e.target.value as LeadCustomerType)
            }
          >
            {LEAD_CUSTOMER_TYPES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </div>

        {requirementType === "commercial" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id={`${mode}-lead-biz-name`}
              name="commercialBusinessName"
              label="Organization / factory name"
              hint="Optional"
              placeholder="Apex Precision Components"
              value={commercialBusinessName}
              disabled={isSubmitting}
              error={fieldErrors.commercialBusinessName}
              onChange={(e) => setCommercialBusinessName(e.target.value)}
            />
            <Input
              id={`${mode}-lead-gst`}
              name="gstNumber"
              label="GST number"
              hint="Optional"
              placeholder="27AABCU9603R1ZM"
              value={gstNumber}
              disabled={isSubmitting}
              error={fieldErrors.gstNumber}
              onChange={(e) => setGstNumber(e.target.value)}
            />
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Select
              id={`${mode}-lead-roof-ownership`}
              name="roofOwnership"
              label="Roof ownership"
              hint="Optional"
              value={roofOwnership}
              disabled={isSubmitting}
              error={fieldErrors.roofOwnership}
              onChange={(e) =>
                setRoofOwnership(e.target.value as "" | RoofOwnership)
              }
            >
              <option value="">Not specified</option>
              {ROOF_OWNERSHIP_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-3">
          <Input
            id={`${mode}-lead-bill`}
            name="monthlyBillInr"
            type="number"
            min="0"
            step="1"
            label="Monthly electricity bill (INR)"
            hint="Optional"
            placeholder="6500"
            value={monthlyBillInr}
            disabled={isSubmitting}
            error={fieldErrors.monthlyBillInr}
            onChange={(e) => setMonthlyBillInr(e.target.value)}
          />

          <Input
            id={`${mode}-lead-kwh`}
            name="monthlyConsumptionKwh"
            type="number"
            min="0"
            step="1"
            label="Monthly consumption (kWh)"
            hint="Optional"
            placeholder="750"
            value={monthlyConsumptionKwh}
            disabled={isSubmitting}
            error={fieldErrors.monthlyConsumptionKwh}
            onChange={(e) => setMonthlyConsumptionKwh(e.target.value)}
          />

          <Input
            id={`${mode}-lead-kw`}
            name="expectedCapacityKw"
            type="number"
            min="0.1"
            step="0.1"
            label="Expected system size (kW)"
            hint="Optional"
            placeholder="5"
            value={expectedCapacityKw}
            disabled={isSubmitting}
            error={fieldErrors.expectedCapacityKw}
            onChange={(e) => setExpectedCapacityKw(e.target.value)}
          />
        </div>
      </section>

      <section className="space-y-4">
        <h3 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
          Pipeline, Assignment &amp; Follow-up
        </h3>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            id={`${mode}-lead-source`}
            name="leadSource"
            label="Lead source"
            value={leadSource}
            disabled={isSubmitting}
            error={fieldErrors.leadSource}
            onChange={(e) => setLeadSource(e.target.value as LeadSource)}
          >
            {LEAD_SOURCES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>

          <Select
            id={`${mode}-lead-status`}
            name="status"
            label="Pipeline status"
            value={status}
            disabled={isSubmitting}
            error={fieldErrors.status}
            onChange={(e) => setStatus(e.target.value as LeadStatus)}
          >
            {LEAD_STATUSES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>

          <Select
            id={`${mode}-lead-assignee`}
            name="assignedTo"
            label="Assigned team member"
            value={assignedTo}
            disabled={isSubmitting || !canAssign}
            error={fieldErrors.assignedTo}
            onChange={(e) => setAssignedTo(e.target.value)}
          >
            <option value="">Unassigned</option>
            {teamMembers.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.fullName}
              </option>
            ))}
          </Select>

          <Input
            id={`${mode}-lead-followup`}
            name="followUpAt"
            type="datetime-local"
            label="Next follow-up"
            hint="Optional"
            value={followUpAt}
            disabled={isSubmitting}
            error={fieldErrors.followUpAt}
            onChange={(e) => setFollowUpAt(e.target.value)}
          />
        </div>

        {status === "lost" ? (
          <Input
            id={`${mode}-lead-lost-reason`}
            name="lostReason"
            label="Lost reason"
            hint="Optional"
            placeholder="Budget mismatch, roof unsuitable, chose competitor..."
            value={lostReason}
            disabled={isSubmitting}
            error={fieldErrors.lostReason}
            onChange={(e) => setLostReason(e.target.value)}
          />
        ) : null}

        <Textarea
          id={`${mode}-lead-notes`}
          name="notes"
          label="Notes"
          hint="Optional"
          placeholder="Key requirements, tariff details, preferred call times..."
          rows={3}
          value={notes}
          disabled={isSubmitting}
          error={fieldErrors.notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </section>

      <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-4">
        <Button
          type="submit"
          size="md"
          isLoading={isSubmitting}
          loadingText={mode === "create" ? "Creating lead..." : "Saving changes..."}
        >
          {mode === "create" ? "Create lead" : "Save lead changes"}
        </Button>
      </div>
    </form>
  );
}
