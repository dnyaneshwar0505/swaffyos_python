"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Textarea } from "@/components/ui/Textarea";
import type { CalculatorSegment } from "@/lib/calculator/types";
import {
  saveCompanyBusinessProfileAction,
  saveQuotationDefaultsAction,
} from "@/lib/quotations/settingsActions";
import {
  companyBusinessProfileSchema,
  computeQuotationSettingsReadiness,
  quotationDefaultsSchema,
  validateMilestonesTotal,
  type CompanyBankDetailsView,
  type CompanyBusinessProfileView,
  type CompanyQuotationDefaultsView,
} from "@/schemas/quotationSettings";

interface QuotationSettingsClientProps {
  companyName: string;
  roleLabel: string;
  availableSegments: CalculatorSegment[];
  canViewCalculatorSettings: boolean;
  canConfigure: boolean;
  canViewBankDetails: boolean;
  businessProfile: CompanyBusinessProfileView;
  bankDetails: CompanyBankDetailsView | null;
  quotationDefaults: CompanyQuotationDefaultsView;
}

interface ProfileFormState {
  legalName: string;
  gstin: string;
  pan: string;
  registeredAddress: string;
  city: string;
  state: string;
  pinCode: string;
  contactEmail: string;
  contactPhone: string;
  signatoryName: string;
  signatoryDesignation: string;
  bankAccountHolderName: string;
  bankName: string;
  bankAccountNumber: string;
  bankIfscCode: string;
  bankBranch: string;
  logoUrl: string;
  primaryColor: string;
}

interface MilestoneFormRow {
  label: string;
  percentage: string;
}

interface DefaultsFormState {
  quotationPrefix: string;
  defaultValidityDays: string;
  residentialTermsAndConditions: string;
  commercialTermsAndConditions: string;
  residentialPaymentMilestones: MilestoneFormRow[];
  commercialPaymentMilestones: MilestoneFormRow[];
  defaultCustomerNotes: string;
  defaultInternalReviewInstructions: string;
  defaultFooterText: string;
}

type SectionFeedback = { status: "ok" | "error"; message: string } | null;

function createInitialProfileState(
  profile: CompanyBusinessProfileView,
  bank: CompanyBankDetailsView | null
): ProfileFormState {
  return {
    legalName: profile.legalName ?? "",
    gstin: profile.gstin ?? "",
    pan: bank?.pan ?? "",
    registeredAddress: profile.registeredAddress ?? "",
    city: profile.city ?? "",
    state: profile.state ?? "",
    pinCode: profile.pinCode ?? "",
    contactEmail: profile.contactEmail ?? "",
    contactPhone: profile.contactPhone ?? "",
    signatoryName: profile.signatoryName ?? "",
    signatoryDesignation: profile.signatoryDesignation ?? "",
    bankAccountHolderName: bank?.bankAccountHolderName ?? "",
    bankName: bank?.bankName ?? "",
    bankAccountNumber: bank?.bankAccountNumber ?? "",
    bankIfscCode: bank?.bankIfscCode ?? "",
    bankBranch: bank?.bankBranch ?? "",
    logoUrl: profile.logoUrl ?? "",
    primaryColor: profile.primaryColor ?? "",
  };
}

function createInitialDefaultsState(
  defaults: CompanyQuotationDefaultsView
): DefaultsFormState {
  return {
    quotationPrefix: defaults.quotationPrefix,
    defaultValidityDays:
      defaults.defaultValidityDays !== null
        ? String(defaults.defaultValidityDays)
        : "",
    residentialTermsAndConditions:
      defaults.residentialTermsAndConditions ?? "",
    commercialTermsAndConditions: defaults.commercialTermsAndConditions ?? "",
    residentialPaymentMilestones: defaults.residentialPaymentMilestones.map(
      (m) => ({
        label: m.label,
        percentage: String(m.percentage),
      })
    ),
    commercialPaymentMilestones: defaults.commercialPaymentMilestones.map(
      (m) => ({
        label: m.label,
        percentage: String(m.percentage),
      })
    ),
    defaultCustomerNotes: defaults.defaultCustomerNotes ?? "",
    defaultInternalReviewInstructions:
      defaults.defaultInternalReviewInstructions ?? "",
    defaultFooterText: defaults.defaultFooterText ?? "",
  };
}

function MilestoneEditor({
  idPrefix,
  title,
  description,
  rows,
  disabled,
  error,
  onChange,
}: {
  idPrefix: string;
  title: string;
  description: string;
  rows: MilestoneFormRow[];
  disabled: boolean;
  error?: string;
  onChange: (nextRows: MilestoneFormRow[]) => void;
}) {
  const numericMilestones = rows.map((row) => ({
    label: row.label,
    percentage: Number.isFinite(Number(row.percentage))
      ? Math.max(0, Number(row.percentage))
      : 0,
  }));
  const totalCheck = validateMilestonesTotal(numericMilestones);

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-slate-900">{title}</h3>
          <p className="text-xs text-slate-500">{description}</p>
        </div>

        <span
          className={
            rows.length === 0
              ? "inline-flex items-center rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
              : totalCheck.ok
                ? "inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-900"
                : "inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-800"
          }
        >
          {rows.length === 0
            ? "Unconfigured (optional)"
            : totalCheck.ok
              ? "Total: 100%"
              : `Total: ${totalCheck.totalPct}% (must equal 100%)`}
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="text-xs text-slate-500">
          No payment milestones configured yet. Leave empty or add rows whose
          percentages total 100%.
        </p>
      ) : (
        <div className="space-y-2.5">
          {rows.map((row, idx) => (
            <div
              key={`${idPrefix}-${idx}`}
              className="grid gap-2.5 sm:grid-cols-[1fr_140px_auto] sm:items-end"
            >
              <Input
                id={`${idPrefix}-label-${idx}`}
                label={idx === 0 ? "Milestone label" : `Milestone ${idx + 1} label`}
                value={row.label}
                disabled={disabled}
                placeholder="e.g., Booking Advance"
                onChange={(e) => {
                  const next = rows.map((item, i) =>
                    i === idx ? { ...item, label: e.target.value } : item
                  );
                  onChange(next);
                }}
              />
              <Input
                id={`${idPrefix}-pct-${idx}`}
                label={idx === 0 ? "Allocation (%)" : "Allocation (%)"}
                type="number"
                step="0.01"
                min="0"
                max="100"
                value={row.percentage}
                disabled={disabled}
                placeholder="0"
                onChange={(e) => {
                  const next = rows.map((item, i) =>
                    i === idx ? { ...item, percentage: e.target.value } : item
                  );
                  onChange(next);
                }}
              />
              {!disabled ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onChange(rows.filter((_, i) => i !== idx))}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {error ? (
        <p className="text-xs font-medium text-rose-600">{error}</p>
      ) : null}

      {!disabled && rows.length < 12 ? (
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              onChange([...rows, { label: "", percentage: "" }])
            }
          >
            + Add payment milestone
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function QuotationSettingsClient({
  companyName,
  roleLabel,
  availableSegments,
  canViewCalculatorSettings,
  canConfigure,
  canViewBankDetails,
  businessProfile,
  bankDetails,
  quotationDefaults,
}: QuotationSettingsClientProps) {
  const router = useRouter();
  const showResidential = availableSegments.includes("residential");
  const showCommercial = availableSegments.includes("commercial");

  const initialProfileState = useMemo(
    () => createInitialProfileState(businessProfile, bankDetails),
    [businessProfile, bankDetails]
  );
  const initialDefaultsState = useMemo(
    () => createInitialDefaultsState(quotationDefaults),
    [quotationDefaults]
  );

  const [profileValues, setProfileValues] =
    useState<ProfileFormState>(initialProfileState);
  const [defaultsValues, setDefaultsValues] =
    useState<DefaultsFormState>(initialDefaultsState);

  const [profileErrors, setProfileErrors] = useState<Record<string, string>>(
    {}
  );
  const [defaultsErrors, setDefaultsErrors] = useState<Record<string, string>>(
    {}
  );

  const [profileFeedback, setProfileFeedback] = useState<SectionFeedback>(null);
  const [defaultsFeedback, setDefaultsFeedback] =
    useState<SectionFeedback>(null);

  const [profileBusy, setProfileBusy] = useState(false);
  const [defaultsBusy, setDefaultsBusy] = useState(false);

  const profileInFlightRef = useRef(false);
  const defaultsInFlightRef = useRef(false);

  const isProfileDirty =
    JSON.stringify(profileValues) !== JSON.stringify(initialProfileState);
  const isDefaultsDirty =
    JSON.stringify(defaultsValues) !== JSON.stringify(initialDefaultsState);

  const readiness = useMemo(
    () =>
      computeQuotationSettingsReadiness({
        businessProfile,
        bankDetails,
        quotationDefaults,
        canViewBankDetails,
        availableSegments,
      }),
    [
      availableSegments,
      bankDetails,
      businessProfile,
      canViewBankDetails,
      quotationDefaults,
    ]
  );

  const allMissingItems = [
    ...readiness.missingProfileFields,
    ...readiness.missingBankFields,
    ...readiness.missingDefaultFields,
  ];

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfigure || profileInFlightRef.current || profileBusy) {
      return;
    }

    setProfileFeedback(null);
    const clientParsed = companyBusinessProfileSchema.safeParse(profileValues);
    if (!clientParsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of clientParsed.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setProfileErrors(nextErrors);
      setProfileFeedback({
        status: "error",
        message:
          clientParsed.error.issues[0]?.message ??
          "Review highlighted company business profile fields.",
      });
      return;
    }

    setProfileErrors({});
    profileInFlightRef.current = true;
    setProfileBusy(true);

    try {
      const res = await saveCompanyBusinessProfileAction(profileValues);
      if (res.status === "validation_error") {
        setProfileErrors(res.fieldErrors);
        setProfileFeedback({ status: "error", message: res.message });
      } else if (res.status === "error") {
        setProfileFeedback({ status: "error", message: res.message });
      } else {
        setProfileFeedback({ status: "ok", message: res.message });
        router.refresh();
      }
    } catch {
      setProfileFeedback({
        status: "error",
        message: "Network error while saving company business profile.",
      });
    } finally {
      profileInFlightRef.current = false;
      setProfileBusy(false);
    }
  }

  async function handleSaveDefaults(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfigure || defaultsInFlightRef.current || defaultsBusy) {
      return;
    }

    setDefaultsFeedback(null);
    const clientParsed = quotationDefaultsSchema.safeParse(defaultsValues);
    if (!clientParsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of clientParsed.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setDefaultsErrors(nextErrors);
      setDefaultsFeedback({
        status: "error",
        message:
          clientParsed.error.issues[0]?.message ??
          "Review highlighted quotation default settings.",
      });
      return;
    }

    setDefaultsErrors({});
    defaultsInFlightRef.current = true;
    setDefaultsBusy(true);

    try {
      const res = await saveQuotationDefaultsAction(defaultsValues);
      if (res.status === "validation_error") {
        setDefaultsErrors(res.fieldErrors);
        setDefaultsFeedback({ status: "error", message: res.message });
      } else if (res.status === "error") {
        setDefaultsFeedback({ status: "error", message: res.message });
      } else {
        setDefaultsFeedback({ status: "ok", message: res.message });
        router.refresh();
      }
    } catch {
      setDefaultsFeedback({
        status: "error",
        message: "Network error while saving quotation defaults.",
      });
    } finally {
      defaultsInFlightRef.current = false;
      setDefaultsBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {canViewCalculatorSettings ? (
        <nav
          aria-label="Settings sections"
          className="flex flex-wrap items-center gap-2"
        >
          <Link
            href="/settings/calculator"
            className="rounded-lg border border-[#E4E0D6] bg-white px-3 py-1.5 text-xs font-medium text-[#353A36] hover:bg-[#F5F2EB] hover:text-[#1A1D1B]"
          >
            Solar Calculator Defaults
          </Link>
          <Link
            href="/settings/quotations"
            aria-current="page"
            className="rounded-lg bg-[#164E33] px-3 py-1.5 text-xs font-medium text-white shadow-2xs"
          >
            Quotation &amp; Business Settings
          </Link>
        </nav>
      ) : null}

      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Proposal &amp; Legal Configuration
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Quotation &amp; Business Settings
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Configure legal identity, banking details, numbering, terms, and
            payment milestones for{" "}
            <span className="font-medium text-slate-900">{companyName}</span>.
          </p>
        </div>
      </div>

      {!canConfigure ? (
        <Alert tone="info" title="View-only quotation settings">
          Your role ({roleLabel}) has read-only access to workspace defaults.
          Only Company Owners and Company Admins can modify company legal,
          banking, or quotation settings.
        </Alert>
      ) : (
        <Alert tone="info" title="Immutable quotation snapshot guarantee">
          Changes here apply only to newly created quotations. Future approved
          or sent quotations keep immutable point-in-time snapshots of your
          business profile, pricing, terms, and milestones.
        </Alert>
      )}

      {allMissingItems.length > 0 ? (
        <Alert
          tone="warning"
          title="Configuration needed before issuing customer quotations"
        >
          <p>
            No placeholder GSTIN, PAN, bank credentials, or terms are invented
            automatically. The following fields still need configuration:{" "}
            <span className="font-medium">{allMissingItems.join(", ")}</span>.
          </p>
        </Alert>
      ) : null}

      {/* SECTION 1: COMPANY BUSINESS PROFILE */}
      <form
        onSubmit={handleSaveProfile}
        aria-label="Company business profile"
        className="rounded-xl border border-slate-200 bg-white p-6 space-y-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                Company Business Profile
              </h2>
              <span
                className={
                  readiness.isProfileConfigured
                    ? "inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-900"
                    : "inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                }
              >
                {readiness.isProfileConfigured
                  ? "Legal profile configured"
                  : "Needs configuration"}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Legal entity details, branding, address, signatory, and company
              bank metadata printed on customer proposals.
            </p>
          </div>
        </div>

        {profileFeedback ? (
          <Alert
            tone={profileFeedback.status === "ok" ? "success" : "error"}
          >
            {profileFeedback.message}
          </Alert>
        ) : null}

        <div className="space-y-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Legal Entity &amp; Branding
          </h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="legal-name"
              label="Registered legal name *"
              value={profileValues.legalName}
              disabled={!canConfigure}
              error={profileErrors.legalName}
              placeholder="e.g., Swaffy Solar Energy Pvt. Ltd."
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  legalName: e.target.value,
                }))
              }
            />
            <Input
              id="gstin"
              label="GSTIN"
              hint="15 characters"
              value={profileValues.gstin}
              disabled={!canConfigure}
              error={profileErrors.gstin}
              placeholder="Not configured"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  gstin: e.target.value.toUpperCase(),
                }))
              }
            />
            <Input
              id="logo-url"
              label="Company logo URL"
              hint="Reuses company branding"
              value={profileValues.logoUrl}
              disabled={!canConfigure}
              error={profileErrors.logoUrl}
              placeholder="https://... or workspace media path"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  logoUrl: e.target.value,
                }))
              }
            />
            <Input
              id="primary-color"
              label="Primary brand color"
              hint="6-digit hex"
              value={profileValues.primaryColor}
              disabled={!canConfigure}
              error={profileErrors.primaryColor}
              placeholder="#D97706"
              trailingElement={
                /^#[0-9A-Fa-f]{6}$/.test(profileValues.primaryColor.trim()) ? (
                  <span
                    aria-hidden="true"
                    className="h-5 w-5 rounded border border-slate-300"
                    style={{
                      backgroundColor: profileValues.primaryColor.trim(),
                    }}
                  />
                ) : undefined
              }
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  primaryColor: e.target.value,
                }))
              }
            />
          </div>
        </div>

        <div className="space-y-4 border-t border-slate-100 pt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Registered Address &amp; Business Contact
          </h3>
          <Textarea
            id="registered-address"
            label="Registered business address"
            rows={2}
            value={profileValues.registeredAddress}
            disabled={!canConfigure}
            error={profileErrors.registeredAddress}
            placeholder="Street, building, industrial area..."
            onChange={(e) =>
              setProfileValues((prev) => ({
                ...prev,
                registeredAddress: e.target.value,
              }))
            }
          />
          <div className="grid gap-4 sm:grid-cols-3">
            <Input
              id="business-city"
              label="City"
              value={profileValues.city}
              disabled={!canConfigure}
              error={profileErrors.city}
              placeholder="e.g., Pune"
              onChange={(e) =>
                setProfileValues((prev) => ({ ...prev, city: e.target.value }))
              }
            />
            <Input
              id="business-state"
              label="State"
              value={profileValues.state}
              disabled={!canConfigure}
              error={profileErrors.state}
              placeholder="e.g., Maharashtra"
              onChange={(e) =>
                setProfileValues((prev) => ({ ...prev, state: e.target.value }))
              }
            />
            <Input
              id="business-pin"
              label="PIN code"
              hint="6 digits"
              value={profileValues.pinCode}
              disabled={!canConfigure}
              error={profileErrors.pinCode}
              placeholder="e.g., 411001"
              onChange={(e) =>
                setProfileValues((prev) => ({ ...prev, pinCode: e.target.value }))
              }
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="business-email"
              label="Business contact email"
              type="email"
              value={profileValues.contactEmail}
              disabled={!canConfigure}
              error={profileErrors.contactEmail}
              placeholder="proposals@yourcompany.in"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  contactEmail: e.target.value,
                }))
              }
            />
            <Input
              id="business-phone"
              label="Business contact phone"
              value={profileValues.contactPhone}
              disabled={!canConfigure}
              error={profileErrors.contactPhone}
              placeholder="+91 98765 43210"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  contactPhone: e.target.value,
                }))
              }
            />
          </div>
        </div>

        <div className="space-y-4 border-t border-slate-100 pt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Authorized Signatory
          </h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="signatory-name"
              label="Authorized signatory name"
              value={profileValues.signatoryName}
              disabled={!canConfigure}
              error={profileErrors.signatoryName}
              placeholder="e.g., Rajesh Kulkarni"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  signatoryName: e.target.value,
                }))
              }
            />
            <Input
              id="signatory-designation"
              label="Authorized signatory designation"
              value={profileValues.signatoryDesignation}
              disabled={!canConfigure}
              error={profileErrors.signatoryDesignation}
              placeholder="e.g., Managing Director"
              onChange={(e) =>
                setProfileValues((prev) => ({
                  ...prev,
                  signatoryDesignation: e.target.value,
                }))
              }
            />
          </div>
        </div>

        <div className="space-y-4 border-t border-slate-100 pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Confidential Tax &amp; Banking Details (PAN &amp; NEFT/RTGS)
            </h3>
            {canViewBankDetails ? (
              <span
                className={
                  readiness.isBankConfigured
                    ? "inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-900"
                    : "inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                }
              >
                {readiness.isBankConfigured
                  ? "Banking & PAN configured"
                  : "Needs configuration"}
              </span>
            ) : null}
          </div>

          {canViewBankDetails ? (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Input
                id="pan"
                label="PAN"
                hint="10 characters"
                value={profileValues.pan}
                disabled={!canConfigure}
                error={profileErrors.pan}
                placeholder="Not configured"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    pan: e.target.value.toUpperCase(),
                  }))
                }
              />
              <Input
                id="bank-holder"
                label="Bank account holder name"
                value={profileValues.bankAccountHolderName}
                disabled={!canConfigure}
                error={profileErrors.bankAccountHolderName}
                placeholder="Not configured"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    bankAccountHolderName: e.target.value,
                  }))
                }
              />
              <Input
                id="bank-name"
                label="Bank name"
                value={profileValues.bankName}
                disabled={!canConfigure}
                error={profileErrors.bankName}
                placeholder="Not configured"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    bankName: e.target.value,
                  }))
                }
              />
              <Input
                id="bank-account-number"
                label="Account number"
                value={profileValues.bankAccountNumber}
                disabled={!canConfigure}
                error={profileErrors.bankAccountNumber}
                placeholder="Not configured"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    bankAccountNumber: e.target.value,
                  }))
                }
              />
              <Input
                id="bank-ifsc"
                label="IFSC code"
                hint="11 characters"
                value={profileValues.bankIfscCode}
                disabled={!canConfigure}
                error={profileErrors.bankIfscCode}
                placeholder="Not configured"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    bankIfscCode: e.target.value.toUpperCase(),
                  }))
                }
              />
              <Input
                id="bank-branch"
                label="Branch"
                value={profileValues.bankBranch}
                disabled={!canConfigure}
                error={profileErrors.bankBranch}
                placeholder="Optional branch name"
                onChange={(e) =>
                  setProfileValues((prev) => ({
                    ...prev,
                    bankBranch: e.target.value,
                  }))
                }
              />
            </div>
          ) : (
            <Alert tone="info" title="Restricted banking & PAN information">
              Company PAN and bank account credentials are hidden for your role
              ({roleLabel}). Only Company Owners, Admins, and Finance roles can
              inspect banking credentials.
            </Alert>
          )}
        </div>

        {canConfigure ? (
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <Button
              type="submit"
              size="sm"
              disabled={profileBusy || !isProfileDirty}
            >
              {profileBusy ? "Saving business profile..." : "Save Business Profile"}
            </Button>
          </div>
        ) : null}
      </form>

      {/* SECTION 2: QUOTATION DEFAULTS */}
      <form
        onSubmit={handleSaveDefaults}
        aria-label="Quotation defaults"
        className="rounded-xl border border-slate-200 bg-white p-6 space-y-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                Quotation Defaults
              </h2>
              <span
                className={
                  readiness.isDefaultsConfigured
                    ? "inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-900"
                    : "inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                }
              >
                {readiness.isDefaultsConfigured
                  ? "Defaults configured"
                  : "Needs configuration"}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Standard quotation numbering, validity period, segment terms,
              payment milestone templates, and default notes.
            </p>
          </div>
        </div>

        {defaultsFeedback ? (
          <Alert
            tone={defaultsFeedback.status === "ok" ? "success" : "error"}
          >
            {defaultsFeedback.message}
          </Alert>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id="quotation-prefix"
            label="Quotation number prefix *"
            hint="Default: QT"
            value={defaultsValues.quotationPrefix}
            disabled={!canConfigure}
            error={defaultsErrors.quotationPrefix}
            placeholder="QT"
            onChange={(e) =>
              setDefaultsValues((prev) => ({
                ...prev,
                quotationPrefix: e.target.value.toUpperCase(),
              }))
            }
          />
          <Input
            id="default-validity-days"
            label="Default validity period (days) *"
            type="number"
            min="1"
            max="365"
            step="1"
            value={defaultsValues.defaultValidityDays}
            disabled={!canConfigure}
            error={defaultsErrors.defaultValidityDays}
            placeholder="Not configured (e.g., 30)"
            onChange={(e) =>
              setDefaultsValues((prev) => ({
                ...prev,
                defaultValidityDays: e.target.value,
              }))
            }
          />
        </div>

        {showResidential ? (
          <div className="space-y-4 border-t border-slate-100 pt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Residential Quotation Defaults
            </h3>
            <Textarea
              id="residential-terms"
              label="Residential quotation terms and conditions"
              rows={4}
              value={defaultsValues.residentialTermsAndConditions}
              disabled={!canConfigure}
              error={defaultsErrors.residentialTermsAndConditions}
              placeholder="Warranty coverage, PM Surya Ghar portal timelines, DISCOM net-metering scope..."
              onChange={(e) =>
                setDefaultsValues((prev) => ({
                  ...prev,
                  residentialTermsAndConditions: e.target.value,
                }))
              }
            />
            <MilestoneEditor
              idPrefix="res-milestone"
              title="Residential payment milestones"
              description="Optional payment schedule template for residential installations. Percentages must total 100% if configured."
              rows={defaultsValues.residentialPaymentMilestones}
              disabled={!canConfigure}
              error={defaultsErrors.residentialPaymentMilestones}
              onChange={(nextRows) =>
                setDefaultsValues((prev) => ({
                  ...prev,
                  residentialPaymentMilestones: nextRows,
                }))
              }
            />
          </div>
        ) : null}

        {showCommercial ? (
          <div className="space-y-4 border-t border-slate-100 pt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              Commercial &amp; Industrial Quotation Defaults
            </h3>
            <Textarea
              id="commercial-terms"
              label="Commercial quotation terms and conditions"
              rows={4}
              value={defaultsValues.commercialTermsAndConditions}
              disabled={!canConfigure}
              error={defaultsErrors.commercialTermsAndConditions}
              placeholder="C&I EPC scope, CEIG/DISCOM approvals, structural warranties, force majeure..."
              onChange={(e) =>
                setDefaultsValues((prev) => ({
                  ...prev,
                  commercialTermsAndConditions: e.target.value,
                }))
              }
            />
            <MilestoneEditor
              idPrefix="com-milestone"
              title="Commercial payment milestones"
              description="Optional payment schedule template for C&I proposals. Percentages must total 100% if configured."
              rows={defaultsValues.commercialPaymentMilestones}
              disabled={!canConfigure}
              error={defaultsErrors.commercialPaymentMilestones}
              onChange={(nextRows) =>
                setDefaultsValues((prev) => ({
                  ...prev,
                  commercialPaymentMilestones: nextRows,
                }))
              }
            />
          </div>
        ) : null}

        <div className="space-y-4 border-t border-slate-100 pt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Proposal Notes, Review Guidance &amp; Footer
          </h3>
          <Textarea
            id="default-customer-notes"
            label="Default customer-facing notes"
            rows={3}
            value={defaultsValues.defaultCustomerNotes}
            disabled={!canConfigure}
            error={defaultsErrors.defaultCustomerNotes}
            placeholder="Shown to customers on new quotation drafts..."
            onChange={(e) =>
              setDefaultsValues((prev) => ({
                ...prev,
                defaultCustomerNotes: e.target.value,
              }))
            }
          />
          <Textarea
            id="default-internal-instructions"
            label="Default internal review instructions"
            hint="Internal only · Never shown to customers"
            rows={3}
            value={defaultsValues.defaultInternalReviewInstructions}
            disabled={!canConfigure}
            error={defaultsErrors.defaultInternalReviewInstructions}
            placeholder="Checklist for sales managers approving drafts (e.g., verify site survey and floor price)..."
            onChange={(e) =>
              setDefaultsValues((prev) => ({
                ...prev,
                defaultInternalReviewInstructions: e.target.value,
              }))
            }
          />
          <Input
            id="default-footer-text"
            label="Default quotation footer text"
            value={defaultsValues.defaultFooterText}
            disabled={!canConfigure}
            error={defaultsErrors.defaultFooterText}
            placeholder="e.g., Thank you for choosing clean solar power."
            onChange={(e) =>
              setDefaultsValues((prev) => ({
                ...prev,
                defaultFooterText: e.target.value,
              }))
            }
          />
        </div>

        {canConfigure ? (
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <Button
              type="submit"
              size="sm"
              disabled={defaultsBusy || !isDefaultsDirty}
            >
              {defaultsBusy ? "Saving quotation defaults..." : "Save Quotation Defaults"}
            </Button>
          </div>
        ) : null}
      </form>
    </div>
  );
}
