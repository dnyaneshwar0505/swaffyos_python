"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import type { BusinessType } from "@/lib/permissions/roles";
import { cn } from "@/lib/utils/cn";
import { deriveBaseCompanySlug } from "@/lib/utils/validation";
import { createCompanyWorkspaceAction } from "@/lib/workspace/actions";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  BUSINESS_TYPE_OPTIONS,
  onboardingSchema,
  type OnboardingInput,
} from "@/schemas/onboarding";

interface OnboardingFormProps {
  defaultFullName: string;
  defaultEmail: string;
  defaultOwnerPhone: string;
}

type OnboardingField = keyof OnboardingInput;

export function OnboardingForm({
  defaultFullName,
  defaultEmail,
  defaultOwnerPhone,
}: OnboardingFormProps) {
  const router = useRouter();
  const submitLockRef = useRef(false);

  const [companyName, setCompanyName] = useState("");
  const [businessType, setBusinessType] = useState<BusinessType>("both");
  const [showCustomSlug, setShowCustomSlug] = useState(false);
  const [companySlug, setCompanySlug] = useState("");
  const [contactEmail, setContactEmail] = useState(defaultEmail);
  const [contactPhone, setContactPhone] = useState(defaultOwnerPhone);
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [fullName, setFullName] = useState(defaultFullName);
  const [ownerPhone, setOwnerPhone] = useState(defaultOwnerPhone);

  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<OnboardingField, string>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  function buildFormPayload(): OnboardingInput {
    return {
      companyName,
      businessType,
      companySlug: showCustomSlug ? companySlug : "",
      contactEmail,
      contactPhone,
      city,
      state,
      fullName,
      ownerPhone,
    };
  }

  function validateSingleField(field: OnboardingField, override?: Partial<OnboardingInput>) {
    const payload = {
      ...buildFormPayload(),
      ...override,
    };

    const parsed = onboardingSchema.safeParse(payload);
    if (parsed.success) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
      return;
    }

    const errors = getZodFieldErrors(parsed.error);
    setFieldErrors((prev) => ({ ...prev, [field]: errors[field] }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitLockRef.current || isSubmitting) {
      return;
    }

    setFormError(null);
    const payload = buildFormPayload();
    const parsed = onboardingSchema.safeParse(payload);

    if (!parsed.success) {
      setFieldErrors(getZodFieldErrors(parsed.error));
      return;
    }

    setFieldErrors({});
    submitLockRef.current = true;
    setIsSubmitting(true);

    try {
      const result = await createCompanyWorkspaceAction(parsed.data);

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
        result.status === "already_exists"
          ? "Workspace already set up. Redirecting to your workspace..."
          : "Company workspace created. Opening your workspace..."
      );

      router.replace(result.redirectTo);
      router.refresh();
    } catch {
      setFormError("Unable to create your company workspace right now. Please try again.");
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  }

  const slugPreview =
    showCustomSlug && companySlug.trim().length > 0
      ? companySlug.trim().toLowerCase()
      : companyName.trim().length >= 2
        ? deriveBaseCompanySlug(companyName)
        : "your-solar-company";

  const isLocked = isSubmitting || Boolean(successMessage);

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-8">
      {formError ? <Alert tone="error">{formError}</Alert> : null}
      {successMessage ? <Alert tone="success">{successMessage}</Alert> : null}

      <section aria-labelledby="company-basics-heading" className="space-y-4">
        <div className="border-b border-slate-200 pb-3">
          <h2
            id="company-basics-heading"
            className="text-sm font-semibold text-slate-900"
          >
            1. Company Details
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Sets up your isolated multi-tenant workspace with Indian defaults (INR · IST).
          </p>
        </div>

        <Input
          id="onboarding-company-name"
          name="companyName"
          type="text"
          label="Company name"
          placeholder="SunGrid Solar EPC Pvt Ltd"
          autoComplete="organization"
          required
          value={companyName}
          disabled={isLocked}
          error={fieldErrors.companyName}
          onChange={(event) => {
            const value = event.target.value;
            setCompanyName(value);
            if (fieldErrors.companyName) {
              validateSingleField("companyName", { companyName: value });
            }
          }}
          onBlur={() => validateSingleField("companyName")}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
          <span className="text-slate-600">
            Workspace identifier:{" "}
            <code className="font-mono font-medium text-slate-900">
              {slugPreview}
            </code>
          </span>
          <button
            type="button"
            disabled={isLocked}
            onClick={() => {
              setShowCustomSlug((prev) => {
                const next = !prev;
                if (!next) {
                  setCompanySlug("");
                  setFieldErrors((err) => ({ ...err, companySlug: undefined }));
                }
                return next;
              });
            }}
            className="font-medium text-slate-700 underline decoration-slate-300 underline-offset-4 hover:text-slate-950 disabled:opacity-50"
          >
            {showCustomSlug ? "Use automatic slug" : "Customize slug"}
          </button>
        </div>

        {showCustomSlug ? (
          <Input
            id="onboarding-company-slug"
            name="companySlug"
            type="text"
            label="Custom workspace slug"
            hint="Optional · lowercase & hyphens"
            placeholder="sungrid-solar-epc"
            spellCheck={false}
            value={companySlug}
            disabled={isLocked}
            error={fieldErrors.companySlug}
            onChange={(event) => {
              const value = event.target.value;
              setCompanySlug(value);
              if (fieldErrors.companySlug) {
                validateSingleField("companySlug", { companySlug: value });
              }
            }}
            onBlur={() => validateSingleField("companySlug")}
          />
        ) : null}

        <fieldset className="space-y-2.5" disabled={isLocked}>
          <legend className="block text-sm font-medium text-slate-800">
            Solar business type
          </legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {BUSINESS_TYPE_OPTIONS.map((option) => {
              const selected = businessType === option.value;
              return (
                <label
                  key={option.value}
                  className={cn(
                    "flex cursor-pointer flex-col justify-between rounded-lg border p-3.5 transition-colors",
                    selected
                      ? "border-slate-900 bg-slate-50 ring-1 ring-slate-900"
                      : "border-slate-200 bg-white hover:border-slate-300",
                    isLocked && "cursor-not-allowed opacity-70"
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium text-slate-900">
                      {option.label}
                    </span>
                    <input
                      type="radio"
                      name="businessType"
                      value={option.value}
                      checked={selected}
                      onChange={() => {
                        setBusinessType(option.value);
                        setFieldErrors((prev) => ({
                          ...prev,
                          businessType: undefined,
                        }));
                      }}
                      className="mt-0.5 h-4 w-4 border-slate-300 text-slate-900 focus:ring-slate-900"
                    />
                  </div>
                  <span className="mt-2 text-xs leading-relaxed text-slate-600">
                    {option.description}
                  </span>
                </label>
              );
            })}
          </div>
          {fieldErrors.businessType ? (
            <p className="text-xs font-medium text-rose-600">
              {fieldErrors.businessType}
            </p>
          ) : null}
        </fieldset>
      </section>

      <section aria-labelledby="company-contact-heading" className="space-y-4">
        <div className="border-b border-slate-200 pb-3">
          <h2
            id="company-contact-heading"
            className="text-sm font-semibold text-slate-900"
          >
            2. Company Contact Details
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Shown on customer communications and quotation defaults later.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id="onboarding-contact-email"
            name="contactEmail"
            type="email"
            label="Business email"
            placeholder="sales@company.in"
            autoComplete="email"
            inputMode="email"
            spellCheck={false}
            required
            value={contactEmail}
            disabled={isLocked}
            error={fieldErrors.contactEmail}
            onChange={(event) => {
              const value = event.target.value;
              setContactEmail(value);
              if (fieldErrors.contactEmail) {
                validateSingleField("contactEmail", { contactEmail: value });
              }
            }}
            onBlur={() => validateSingleField("contactEmail")}
          />

          <Input
            id="onboarding-contact-phone"
            name="contactPhone"
            type="tel"
            label="Business phone"
            placeholder="+91 98765 43210"
            autoComplete="tel"
            inputMode="tel"
            required
            value={contactPhone}
            disabled={isLocked}
            error={fieldErrors.contactPhone}
            onChange={(event) => {
              const value = event.target.value;
              setContactPhone(value);
              if (fieldErrors.contactPhone) {
                validateSingleField("contactPhone", { contactPhone: value });
              }
            }}
            onBlur={() => validateSingleField("contactPhone")}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id="onboarding-city"
            name="city"
            type="text"
            label="City"
            hint="Optional"
            placeholder="Pune"
            autoComplete="address-level2"
            value={city}
            disabled={isLocked}
            error={fieldErrors.city}
            onChange={(event) => setCity(event.target.value)}
            onBlur={() => validateSingleField("city")}
          />

          <Input
            id="onboarding-state"
            name="state"
            type="text"
            label="State"
            hint="Optional"
            placeholder="Maharashtra"
            autoComplete="address-level1"
            value={state}
            disabled={isLocked}
            error={fieldErrors.state}
            onChange={(event) => setState(event.target.value)}
            onBlur={() => validateSingleField("state")}
          />
        </div>
      </section>

      <section aria-labelledby="owner-profile-heading" className="space-y-4">
        <div className="border-b border-slate-200 pb-3">
          <h2
            id="owner-profile-heading"
            className="text-sm font-semibold text-slate-900"
          >
            3. Your Owner Profile
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Your signed-in account ({defaultEmail}) is assigned workspace ownership automatically on the server.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id="onboarding-full-name"
            name="fullName"
            type="text"
            label="Your full name"
            placeholder="Aarav Mehta"
            autoComplete="name"
            required
            value={fullName}
            disabled={isLocked}
            error={fieldErrors.fullName}
            onChange={(event) => {
              const value = event.target.value;
              setFullName(value);
              if (fieldErrors.fullName) {
                validateSingleField("fullName", { fullName: value });
              }
            }}
            onBlur={() => validateSingleField("fullName")}
          />

          <Input
            id="onboarding-owner-phone"
            name="ownerPhone"
            type="tel"
            label="Direct phone"
            hint="Optional"
            placeholder="+91 98765 43210"
            autoComplete="tel"
            inputMode="tel"
            value={ownerPhone}
            disabled={isLocked}
            error={fieldErrors.ownerPhone}
            onChange={(event) => {
              const value = event.target.value;
              setOwnerPhone(value);
              if (fieldErrors.ownerPhone) {
                validateSingleField("ownerPhone", { ownerPhone: value });
              }
            }}
            onBlur={() => validateSingleField("ownerPhone")}
          />
        </div>
      </section>

      <div className="flex flex-col gap-3 border-t border-slate-200 pt-5 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-slate-500">
          Creates your company workspace and default INR / Asia/Kolkata settings.
        </p>
        <Button
          type="submit"
          size="lg"
          isLoading={isSubmitting}
          disabled={Boolean(successMessage)}
          loadingText="Creating workspace..."
          className="sm:min-w-[220px]"
        >
          Create company workspace
        </Button>
      </div>
    </form>
  );
}
