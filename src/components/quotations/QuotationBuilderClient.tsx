"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { QuotationSummaryCard } from "@/components/quotations/QuotationSummaryCard";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import type { SavedCalculationView } from "@/lib/calculator/snapshot";
import { createDraftQuotationAction } from "@/lib/quotations/actions";
import { isSegmentCompatible } from "@/lib/quotations/engine";
import {
  computeQuotationBuilderPreview,
  computeSafeLinePreview,
  createClientSubmissionToken,
  extractCalculationPrefillFields,
  formatQuantityValue,
  formatQuotationChargeCategory,
  formatQuotationCurrency,
  formatQuotationSegment,
  formatQuotationTaxMode,
  parsePreviewNumberInput,
} from "@/lib/quotations/presentation";
import type {
  QuotationBuilderBootstrapData,
  QuotationBuilderLeadOption,
  QuotationBuilderProductOption,
  QuotationBuilderSurveyOption,
} from "@/lib/quotations/queries";
import type { PaymentMilestoneItem } from "@/schemas/quotationSettings";
import {
  QUOTATION_CHARGE_CATEGORIES,
  QUOTATION_TAX_MODES,
  createDraftQuotationSchema,
} from "@/schemas/quotations";
import type {
  QuotationChargeCategory,
  QuotationSegment,
  QuotationTaxMode,
} from "@/types/database";

interface QuotationBuilderClientProps {
  bootstrap: QuotationBuilderBootstrapData;
}

interface DraftProductRow {
  localId: string;
  companyProductId: string;
  productName: string;
  sku: string;
  unitOfMeasure: string;
  quantity: string;
  unitSellingPriceInr: string;
  discountPct: string;
  taxRatePct: string;
  description: string;
  defaultPriceInr: number;
  minSellingPriceInr: number | null;
  defaultGstPct: number;
  defaultDiscountPct: number;
}

interface DraftCustomItemRow {
  localId: string;
  productName: string;
  unitOfMeasure: string;
  category: string;
  quantity: string;
  unitSellingPriceInr: string;
  discountPct: string;
  taxRatePct: string;
  description: string;
}

interface DraftChargeRow {
  localId: string;
  chargeCategory: QuotationChargeCategory;
  name: string;
  unit: string;
  quantity: string;
  unitPriceInr: string;
  discountPct: string;
  taxRatePct: string;
  description: string;
}

interface MilestoneDraftRow {
  label: string;
  percentage: string;
}

function addDaysIso(days: number): string {
  const safeDays = Number.isFinite(days) && days > 0 ? days : 30;
  const date = new Date(Date.now() + safeDays * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function resolveInitialSegmentForLead(
  lead: QuotationBuilderLeadOption | undefined,
  calc: SavedCalculationView | undefined,
  availableSegments: QuotationSegment[]
): QuotationSegment {
  if (calc && availableSegments.includes(calc.segment)) {
    return calc.segment;
  }
  if (lead) {
    if (
      lead.requirementType === "residential" &&
      availableSegments.includes("residential")
    ) {
      return "residential";
    }
    if (
      lead.requirementType === "commercial" &&
      availableSegments.includes("commercial")
    ) {
      return "commercial";
    }
  }
  return availableSegments[0] ?? "residential";
}

function defaultTitleForLead(
  lead: QuotationBuilderLeadOption | undefined,
  segment: QuotationSegment,
  capacityKw: number | null
): string {
  const segLabel = segment === "commercial" ? "Commercial" : "Residential";
  const capPart = capacityKw && capacityKw > 0 ? `${capacityKw} kW ` : "";
  if (lead) {
    return `${capPart}${segLabel} Solar Proposal — ${lead.customerName}`.slice(
      0,
      160
    );
  }
  return `${capPart}${segLabel} Solar Rooftop Proposal`;
}

function toMilestonesInput(
  rows: MilestoneDraftRow[]
): PaymentMilestoneItem[] | undefined {
  const cleaned = rows
    .map((r) => ({
      label: r.label.trim(),
      percentage: Number(r.percentage),
    }))
    .filter((r) => r.label !== "" || Number.isFinite(r.percentage));
  if (cleaned.length === 0) {
    return [];
  }
  return cleaned.map((r) => ({
    label: r.label,
    percentage: Number.isFinite(r.percentage) ? r.percentage : 0,
  }));
}

export function QuotationBuilderClient({
  bootstrap,
}: QuotationBuilderClientProps) {
  const router = useRouter();
  const submissionTokenRef = useRef<string | null>(null);

  const initialLead = bootstrap.initialLeadId
    ? bootstrap.leads.find((l) => l.id === bootstrap.initialLeadId)
    : bootstrap.leads[0];
  const initialCalc =
    initialLead && bootstrap.initialCalculationId
      ? bootstrap.calculations.find(
          (c) =>
            c.id === bootstrap.initialCalculationId &&
            c.leadId === initialLead.id
        )
      : initialLead
        ? bootstrap.calculations.find((c) => c.leadId === initialLead.id)
        : undefined;
  const initialSurvey =
    initialLead && bootstrap.initialSurveyId
      ? bootstrap.surveys.find(
          (s) =>
            s.id === bootstrap.initialSurveyId && s.leadId === initialLead.id
        )
      : initialLead
        ? bootstrap.surveys.find(
            (s) => s.leadId === initialLead.id && s.status !== "cancelled"
          )
        : undefined;

  const initialSegment = resolveInitialSegmentForLead(
    initialLead,
    initialCalc,
    bootstrap.availableSegments
  );

  const initialCalcFields = initialCalc
    ? extractCalculationPrefillFields(initialCalc)
    : null;
  const initialCapacity =
    initialCalcFields?.capacityKw ??
    initialSurvey?.recommendedCapacityKw ??
    null;

  const [leadQuery, setLeadQuery] = useState("");
  const [selectedLeadId, setSelectedLeadId] = useState<string>(
    initialLead?.id ?? ""
  );
  const [selectedSurveyId, setSelectedSurveyId] = useState<string>(
    initialSurvey?.id ?? ""
  );
  const [selectedCalculationId, setSelectedCalculationId] = useState<string>(
    initialCalc?.id ?? ""
  );
  const [segment, setSegment] = useState<QuotationSegment>(initialSegment);
  const [title, setTitle] = useState<string>(
    defaultTitleForLead(initialLead, initialSegment, initialCapacity)
  );
  const [taxMode, setTaxMode] = useState<QuotationTaxMode>(
    "intra_state_cgst_sgst"
  );
  const [validUntil, setValidUntil] = useState<string>(
    addDaysIso(bootstrap.quotationDefaults.defaultValidityDays ?? 30)
  );
  const [assignedTo, setAssignedTo] = useState<string>(
    initialLead?.assignedTo ?? ""
  );

  const [systemCapacityKw, setSystemCapacityKw] = useState<string>(
    initialCapacity !== null ? String(initialCapacity) : ""
  );
  const [panelSummary, setPanelSummary] = useState<string>(
    initialCalcFields?.panelWattageW
      ? `${initialCalcFields.panelWattageW}W Mono-PERC / TOPCon Solar Modules`
      : ""
  );
  const [inverterSummary, setInverterSummary] = useState<string>("");
  const [estimatedMonthlyGenKwh, setEstimatedMonthlyGenKwh] = useState<string>(
    initialCalcFields?.monthlyGenKwh !== null &&
      initialCalcFields?.monthlyGenKwh !== undefined
      ? String(initialCalcFields.monthlyGenKwh)
      : ""
  );
  const [estimatedAnnualGenKwh, setEstimatedAnnualGenKwh] = useState<string>(
    initialCalcFields?.annualGenKwh !== null &&
      initialCalcFields?.annualGenKwh !== undefined
      ? String(initialCalcFields.annualGenKwh)
      : ""
  );

  const [indicativeSubsidyInr, setIndicativeSubsidyInr] = useState<string>(
    initialSegment === "residential" &&
      initialCalcFields?.subsidyInr !== null &&
      initialCalcFields?.subsidyInr !== undefined
      ? String(initialCalcFields.subsidyInr)
      : "0"
  );
  const [subsidyEligibilityConfirmed, setSubsidyEligibilityConfirmed] =
    useState<boolean>(false);

  const [productItems, setProductItems] = useState<DraftProductRow[]>([]);
  const [customItems, setCustomItems] = useState<DraftCustomItemRow[]>([]);
  const [customCharges, setCustomCharges] = useState<DraftChargeRow[]>([]);

  const [selectedProductIdToAdd, setSelectedProductIdToAdd] =
    useState<string>("");

  const [advanceAmountInr, setAdvanceAmountInr] = useState<string>("");
  const [milestones, setMilestones] = useState<MilestoneDraftRow[]>(() => {
    const source =
      initialSegment === "commercial"
        ? bootstrap.quotationDefaults.commercialPaymentMilestones
        : bootstrap.quotationDefaults.residentialPaymentMilestones;
    return source.map((m) => ({
      label: m.label,
      percentage: String(m.percentage),
    }));
  });

  const [customerNotes, setCustomerNotes] = useState<string>(
    bootstrap.quotationDefaults.defaultCustomerNotes ?? ""
  );
  const [termsAndConditions, setTermsAndConditions] = useState<string>(
    (initialSegment === "commercial"
      ? bootstrap.quotationDefaults.commercialTermsAndConditions
      : bootstrap.quotationDefaults.residentialTermsAndConditions) ?? ""
  );
  const [footerText, setFooterText] = useState<string>(
    bootstrap.quotationDefaults.defaultFooterText ?? ""
  );
  const [internalReviewNotes, setInternalReviewNotes] = useState<string>("");
  const [showNotesSection, setShowNotesSection] = useState<boolean>(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const selectedLead = useMemo(
    () => bootstrap.leads.find((l) => l.id === selectedLeadId),
    [bootstrap.leads, selectedLeadId]
  );

  const filteredLeads = useMemo(() => {
    const q = leadQuery.trim().toLowerCase();
    if (!q) return bootstrap.leads;
    return bootstrap.leads.filter((l) =>
      [l.customerName, l.phone, l.city ?? "", l.commercialBusinessName ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [bootstrap.leads, leadQuery]);

  const leadSurveys = useMemo<QuotationBuilderSurveyOption[]>(
    () => bootstrap.surveys.filter((s) => s.leadId === selectedLeadId),
    [bootstrap.surveys, selectedLeadId]
  );

  const leadCalculations = useMemo<SavedCalculationView[]>(
    () => bootstrap.calculations.filter((c) => c.leadId === selectedLeadId),
    [bootstrap.calculations, selectedLeadId]
  );

  const compatibleProducts = useMemo<QuotationBuilderProductOption[]>(
    () =>
      bootstrap.products.filter((p) =>
        isSegmentCompatible(p.segmentCompatibility, segment)
      ),
    [bootstrap.products, segment]
  );

  const preview = useMemo(() => {
    return computeQuotationBuilderPreview({
      segment,
      taxMode,
      lineItems: [
        ...productItems.map((i) => ({
          quantity: parsePreviewNumberInput(i.quantity),
          unitSellingPriceInr: parsePreviewNumberInput(i.unitSellingPriceInr),
          discountPct: parsePreviewNumberInput(i.discountPct),
          taxRatePct: parsePreviewNumberInput(i.taxRatePct),
        })),
        ...customItems.map((i) => ({
          quantity: parsePreviewNumberInput(i.quantity),
          unitSellingPriceInr: parsePreviewNumberInput(i.unitSellingPriceInr),
          discountPct: parsePreviewNumberInput(i.discountPct),
          taxRatePct: parsePreviewNumberInput(i.taxRatePct),
        })),
      ],
      customCharges: customCharges.map((c) => ({
        quantity: parsePreviewNumberInput(c.quantity),
        unitPriceInr: parsePreviewNumberInput(c.unitPriceInr),
        discountPct: parsePreviewNumberInput(c.discountPct),
        taxRatePct: parsePreviewNumberInput(c.taxRatePct),
      })),
      indicativeSubsidyInr:
        segment === "commercial"
          ? 0
          : indicativeSubsidyInr.trim() === ""
            ? 0
            : parsePreviewNumberInput(indicativeSubsidyInr),
      advanceAmountInr:
        advanceAmountInr.trim() === ""
          ? undefined
          : parsePreviewNumberInput(advanceAmountInr),
      paymentMilestones: toMilestonesInput(milestones),
    });
  }, [
    segment,
    taxMode,
    productItems,
    customItems,
    customCharges,
    indicativeSubsidyInr,
    advanceAmountInr,
    milestones,
  ]);

  function resetSubmissionToken() {
    submissionTokenRef.current = null;
  }

  function handleLeadChange(nextLeadId: string) {
    resetSubmissionToken();
    setSelectedLeadId(nextLeadId);
    const nextLead = bootstrap.leads.find((l) => l.id === nextLeadId);
    const nextSurvey = bootstrap.surveys.find(
      (s) => s.leadId === nextLeadId && s.status !== "cancelled"
    );
    const nextCalc = bootstrap.calculations.find((c) => c.leadId === nextLeadId);

    setSelectedSurveyId(nextSurvey?.id ?? "");
    setSelectedCalculationId(nextCalc?.id ?? "");
    setAssignedTo(nextLead?.assignedTo ?? "");

    const nextSeg = resolveInitialSegmentForLead(
      nextLead,
      nextCalc,
      bootstrap.availableSegments
    );
    handleSegmentSwitch(nextSeg, false);

    const calcFields = nextCalc
      ? extractCalculationPrefillFields(nextCalc)
      : null;
    const cap =
      calcFields?.capacityKw ?? nextSurvey?.recommendedCapacityKw ?? null;
    setTitle(defaultTitleForLead(nextLead, nextSeg, cap));
    setSystemCapacityKw(cap !== null ? String(cap) : "");
    setEstimatedMonthlyGenKwh(
      calcFields?.monthlyGenKwh !== null &&
        calcFields?.monthlyGenKwh !== undefined
        ? String(calcFields.monthlyGenKwh)
        : ""
    );
    setEstimatedAnnualGenKwh(
      calcFields?.annualGenKwh !== null && calcFields?.annualGenKwh !== undefined
        ? String(calcFields.annualGenKwh)
        : ""
    );
    setPanelSummary(
      calcFields?.panelWattageW
        ? `${calcFields.panelWattageW}W Mono-PERC / TOPCon Solar Modules`
        : ""
    );
    setIndicativeSubsidyInr(
      nextSeg === "residential" &&
        calcFields?.subsidyInr !== null &&
        calcFields?.subsidyInr !== undefined
        ? String(calcFields.subsidyInr)
        : "0"
    );
    setSubsidyEligibilityConfirmed(false);
  }

  function handleSegmentSwitch(
    nextSegment: QuotationSegment,
    keepEditedNotes = true
  ) {
    resetSubmissionToken();
    setSegment(nextSegment);
    if (nextSegment === "commercial") {
      setIndicativeSubsidyInr("0");
      setSubsidyEligibilityConfirmed(false);
    }
    const segTerms =
      nextSegment === "commercial"
        ? bootstrap.quotationDefaults.commercialTermsAndConditions
        : bootstrap.quotationDefaults.residentialTermsAndConditions;
    const segMilestones =
      nextSegment === "commercial"
        ? bootstrap.quotationDefaults.commercialPaymentMilestones
        : bootstrap.quotationDefaults.residentialPaymentMilestones;

    if (!keepEditedNotes || termsAndConditions.trim() === "") {
      setTermsAndConditions(segTerms ?? "");
    }
    setMilestones(
      segMilestones.map((m) => ({
        label: m.label,
        percentage: String(m.percentage),
      }))
    );
  }

  function handleApplyFromCalculation(calcId: string) {
    resetSubmissionToken();
    setSelectedCalculationId(calcId);
    const calc = leadCalculations.find((c) => c.id === calcId);
    if (!calc) return;
    if (bootstrap.availableSegments.includes(calc.segment) && calc.segment !== segment) {
      handleSegmentSwitch(calc.segment, true);
    }
    const fields = extractCalculationPrefillFields(calc);
    setSystemCapacityKw(fields.capacityKw !== null ? String(fields.capacityKw) : "");
    setEstimatedMonthlyGenKwh(
      fields.monthlyGenKwh !== null ? String(fields.monthlyGenKwh) : ""
    );
    setEstimatedAnnualGenKwh(
      fields.annualGenKwh !== null ? String(fields.annualGenKwh) : ""
    );
    if (fields.panelWattageW) {
      setPanelSummary(`${fields.panelWattageW}W Solar Modules`);
    }
    if (calc.segment === "residential" && fields.subsidyInr !== null) {
      setIndicativeSubsidyInr(String(fields.subsidyInr));
    }
  }

  function handleApplyFromSurvey(surveyId: string) {
    resetSubmissionToken();
    setSelectedSurveyId(surveyId);
    const survey = leadSurveys.find((s) => s.id === surveyId);
    if (survey?.recommendedCapacityKw && systemCapacityKw.trim() === "") {
      setSystemCapacityKw(String(survey.recommendedCapacityKw));
    }
  }

  function handleAddProductItem() {
    resetSubmissionToken();
    const product = compatibleProducts.find(
      (p) => p.id === selectedProductIdToAdd
    );
    if (!product) return;

    setProductItems((prev) => [
      ...prev,
      {
        localId: `${product.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        companyProductId: product.id,
        productName: product.name,
        sku: product.sku ?? "",
        unitOfMeasure: product.unitOfMeasure,
        quantity: "1",
        unitSellingPriceInr: String(product.sellingPriceInr),
        discountPct: String(product.defaultDiscountPct),
        taxRatePct: String(product.gstRatePct),
        description: product.description ?? "",
        defaultPriceInr: product.sellingPriceInr,
        minSellingPriceInr: product.minSellingPriceInr,
        defaultGstPct: product.gstRatePct,
        defaultDiscountPct: product.defaultDiscountPct,
      },
    ]);
    setSelectedProductIdToAdd("");
  }

  function handleAddCustomItem() {
    resetSubmissionToken();
    setCustomItems((prev) => [
      ...prev,
      {
        localId: `custom-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        productName: "",
        unitOfMeasure: "nos",
        category: "",
        quantity: "1",
        unitSellingPriceInr: "0",
        discountPct: "0",
        taxRatePct: "18",
        description: "",
      },
    ]);
  }

  function handleAddCustomCharge() {
    resetSubmissionToken();
    setCustomCharges((prev) => [
      ...prev,
      {
        localId: `charge-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        chargeCategory: "installation",
        name: "Installation & Commissioning",
        unit: "lot",
        quantity: "1",
        unitPriceInr: "0",
        discountPct: "0",
        taxRatePct: "18",
        description: "",
      },
    ]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    setErrorMsg(null);
    setFieldErrors({});

    if (!submissionTokenRef.current) {
      submissionTokenRef.current = createClientSubmissionToken();
    }

    const parsedMilestones = toMilestonesInput(milestones);

    const payload = {
      leadId: selectedLeadId,
      siteSurveyId: selectedSurveyId || null,
      solarCalculationId: selectedCalculationId || null,
      segment,
      title,
      taxMode,
      assignedTo: assignedTo || null,
      validUntil: validUntil || null,
      systemCapacityKw: systemCapacityKw.trim() === "" ? null : systemCapacityKw,
      panelSummary: panelSummary.trim() || null,
      inverterSummary: inverterSummary.trim() || null,
      estimatedMonthlyGenerationKwh:
        estimatedMonthlyGenKwh.trim() === "" ? null : estimatedMonthlyGenKwh,
      estimatedAnnualGenerationKwh:
        estimatedAnnualGenKwh.trim() === "" ? null : estimatedAnnualGenKwh,
      indicativeSubsidyInr:
        segment === "commercial" ? 0 : indicativeSubsidyInr || "0",
      subsidyEligibilityConfirmed:
        segment === "commercial" ? false : subsidyEligibilityConfirmed,
      customerNotes: customerNotes.trim() || null,
      termsAndConditions: termsAndConditions.trim() || null,
      footerText: footerText.trim() || null,
      internalReviewNotes: bootstrap.capabilities.canViewInternalNotes
        ? internalReviewNotes.trim() || null
        : null,
      advanceAmountInr:
        advanceAmountInr.trim() === "" ? undefined : advanceAmountInr,
      paymentMilestones: parsedMilestones,
      productLineItems: productItems.map((item, idx) => ({
        companyProductId: item.companyProductId,
        quantity: item.quantity,
        discountPct: item.discountPct,
        unitSellingPriceInr: bootstrap.capabilities.canApprove
          ? item.unitSellingPriceInr
          : null,
        taxRatePct: bootstrap.capabilities.canApprove ? item.taxRatePct : null,
        description: item.description.trim() || null,
        displayOrder: idx,
      })),
      customLineItems: customItems.map((item, idx) => ({
        productName: item.productName,
        category: item.category.trim() || null,
        unitOfMeasure: item.unitOfMeasure,
        quantity: item.quantity,
        unitSellingPriceInr: item.unitSellingPriceInr,
        discountPct: item.discountPct,
        taxRatePct: item.taxRatePct,
        description: item.description.trim() || null,
        displayOrder: productItems.length + idx,
      })),
      customCharges: customCharges.map((charge, idx) => ({
        chargeCategory: charge.chargeCategory,
        name: charge.name,
        unit: charge.unit,
        quantity: charge.quantity,
        unitPriceInr: charge.unitPriceInr,
        discountPct: charge.discountPct,
        taxRatePct: charge.taxRatePct,
        description: charge.description.trim() || null,
        displayOrder: idx,
      })),
      submissionToken: submissionTokenRef.current,
    };

    const clientCheck = createDraftQuotationSchema.safeParse(payload);
    if (!clientCheck.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of clientCheck.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setErrorMsg(
        clientCheck.error.issues[0]?.message ??
          "Please fix the highlighted fields before creating the quotation."
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = await createDraftQuotationAction(payload);
      if (res.status === "ok" && res.id) {
        router.push(`/quotations/${res.id}`);
        router.refresh();
        return;
      }
      if (res.status === "validation_error") {
        setFieldErrors(res.fieldErrors);
        setErrorMsg(res.message);
        return;
      }
      setErrorMsg(res.message);
    } catch {
      setErrorMsg("Could not create draft quotation right now. Please retry.");
    } finally {
      setSubmitting(false);
    }
  }

  const profileMissingLegalName = !bootstrap.businessProfile.legalName;
  const incompatibleCount =
    bootstrap.products.length - compatibleProducts.length;

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {profileMissingLegalName ? (
        <Alert
          tone="warning"
          title="Company quotation profile incomplete"
        >
          Registered legal name and business address are not configured yet.{" "}
          <Link href="/settings/quotations" className="font-medium underline">
            Complete Company Quotation Settings
          </Link>{" "}
          so proposals capture accurate seller details.
        </Alert>
      ) : null}

      {errorMsg ? (
        <Alert tone="error" title="Could not save draft quotation">
          {errorMsg}
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-6">
          {/* 1. Lead & Quotation Identity */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="border-b border-slate-200 pb-3 text-sm font-semibold text-slate-900">
              1. Lead &amp; Proposal Context
            </h2>

            <div className="mt-4 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  id="builder-lead-search"
                  label="Filter leads"
                  value={leadQuery}
                  onChange={(e) => setLeadQuery(e.target.value)}
                  placeholder="Search customer, phone, or city..."
                />
                <Select
                  id="builder-lead-select"
                  label="Customer Lead *"
                  value={selectedLeadId}
                  onChange={(e) => handleLeadChange(e.target.value)}
                  error={fieldErrors.leadId}
                >
                  <option value="">Select a lead...</option>
                  {filteredLeads.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.customerName} ({l.phone}
                      {l.city ? ` · ${l.city}` : ""})
                    </option>
                  ))}
                </Select>
              </div>

              {selectedLead ? (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900">
                      Prefilled CRM Customer Snapshot: {selectedLead.customerName}
                    </span>
                    <Link
                      href={`/leads/${selectedLead.id}`}
                      className="font-medium text-amber-800 hover:underline"
                    >
                      Open Lead →
                    </Link>
                  </div>
                  <p className="mt-1">
                    {selectedLead.phone}
                    {selectedLead.email ? ` · ${selectedLead.email}` : ""}
                    {selectedLead.city || selectedLead.state
                      ? ` · ${[selectedLead.city, selectedLead.state]
                          .filter(Boolean)
                          .join(", ")}`
                      : ""}
                  </p>
                  {selectedLead.address || selectedLead.gstNumber ? (
                    <p className="mt-0.5 text-slate-600">
                      {selectedLead.address ?? ""}
                      {selectedLead.gstNumber
                        ? ` · GSTIN: ${selectedLead.gstNumber}`
                        : ""}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  id="builder-title"
                  label="Quotation Title *"
                  value={title}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setTitle(e.target.value);
                  }}
                  error={fieldErrors.title}
                  placeholder="e.g. 5 kW Residential Rooftop Solar Proposal"
                />

                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-800">
                    Segment *
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {bootstrap.availableSegments.map((seg) => (
                      <button
                        key={seg}
                        type="button"
                        onClick={() => handleSegmentSwitch(seg, true)}
                        className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
                          segment === seg
                            ? "border-amber-600 bg-amber-50 text-amber-900"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                        }`}
                      >
                        {formatQuotationSegment(seg)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <Select
                  id="builder-tax-mode"
                  label="GST Tax Mode"
                  value={taxMode}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setTaxMode(e.target.value as QuotationTaxMode);
                  }}
                  error={fieldErrors.taxMode}
                >
                  {QUOTATION_TAX_MODES.map((m) => (
                    <option key={m} value={m}>
                      {formatQuotationTaxMode(m)}
                    </option>
                  ))}
                </Select>

                <Input
                  id="builder-valid-until"
                  type="date"
                  label="Valid Until"
                  value={validUntil}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setValidUntil(e.target.value);
                  }}
                  error={fieldErrors.validUntil}
                />

                <Select
                  id="builder-assigned-to"
                  label="Assigned Owner"
                  value={assignedTo}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setAssignedTo(e.target.value);
                  }}
                  error={fieldErrors.assignedTo}
                >
                  <option value="">Unassigned</option>
                  {bootstrap.teamMembers.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.fullName} ({m.role.replace(/_/g, " ")})
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          </section>

          {/* 2. Linked Survey & Calculation + System Specs */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="border-b border-slate-200 pb-3 text-sm font-semibold text-slate-900">
              2. Linked Survey, Calculator Assessment &amp; System Specs
            </h2>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Select
                id="builder-survey-select"
                label="Site Survey (Optional)"
                value={selectedSurveyId}
                onChange={(e) => handleApplyFromSurvey(e.target.value)}
                error={fieldErrors.siteSurveyId}
                hint={
                  leadSurveys.length === 0
                    ? "No site surveys found for the selected lead."
                    : "Attaches site roof/electrical snapshot at save time."
                }
              >
                <option value="">None linked</option>
                {leadSurveys.map((s) => (
                  <option key={s.id} value={s.id}>
                    {(s.roofType ?? "roof").replace(/_/g, " ")} ·{" "}
                    {s.recommendedCapacityKw !== null
                      ? `${s.recommendedCapacityKw} kW · `
                      : ""}
                    {s.status.replace(/_/g, " ")} ({s.siteAddress.slice(0, 32)})
                  </option>
                ))}
              </Select>

              <Select
                id="builder-calc-select"
                label="Saved Solar Calculation (Optional)"
                value={selectedCalculationId}
                onChange={(e) => handleApplyFromCalculation(e.target.value)}
                error={fieldErrors.solarCalculationId}
                hint={
                  leadCalculations.length === 0
                    ? "No saved calculations found for the selected lead."
                    : "Selecting applies capacity, generation, and subsidy estimate."
                }
              >
                <option value="">None linked</option>
                {leadCalculations.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayTitle}
                  </option>
                ))}
              </Select>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              <Input
                id="builder-capacity"
                type="number"
                step="0.01"
                min="0"
                label="System Capacity (kW)"
                value={systemCapacityKw}
                onChange={(e) => {
                  resetSubmissionToken();
                  setSystemCapacityKw(e.target.value);
                }}
                error={fieldErrors.systemCapacityKw}
                placeholder="e.g. 5"
              />
              <Input
                id="builder-monthly-gen"
                type="number"
                step="0.01"
                min="0"
                label="Est. Monthly Gen (kWh)"
                value={estimatedMonthlyGenKwh}
                onChange={(e) => {
                  resetSubmissionToken();
                  setEstimatedMonthlyGenKwh(e.target.value);
                }}
                error={fieldErrors.estimatedMonthlyGenerationKwh}
                placeholder="e.g. 600"
              />
              <Input
                id="builder-annual-gen"
                type="number"
                step="0.01"
                min="0"
                label="Est. Annual Gen (kWh)"
                value={estimatedAnnualGenKwh}
                onChange={(e) => {
                  resetSubmissionToken();
                  setEstimatedAnnualGenKwh(e.target.value);
                }}
                error={fieldErrors.estimatedAnnualGenerationKwh}
                placeholder="e.g. 7200"
              />
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Input
                id="builder-panel-summary"
                label="Panel Summary"
                value={panelSummary}
                onChange={(e) => {
                  resetSubmissionToken();
                  setPanelSummary(e.target.value);
                }}
                error={fieldErrors.panelSummary}
                placeholder="e.g. 10 × 550W Mono-PERC Half-Cut Modules"
              />
              <Input
                id="builder-inverter-summary"
                label="Inverter Summary"
                value={inverterSummary}
                onChange={(e) => {
                  resetSubmissionToken();
                  setInverterSummary(e.target.value);
                }}
                error={fieldErrors.inverterSummary}
                placeholder="e.g. 5 kW On-Grid String Inverter"
              />
            </div>
          </section>

          {/* 3. Equipment & Line Items */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  3. Equipment &amp; Line Items
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Showing {compatibleProducts.length} active catalogue product(s) compatible with {formatQuotationSegment(segment)}.
                  {incompatibleCount > 0
                    ? ` (${incompatibleCount} excluded by segment)`
                    : ""}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={handleAddCustomItem}
              >
                + Custom Line Item
              </Button>
            </div>

            {!bootstrap.capabilities.canApprove ? (
              <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                Standard pricing protection: catalogue selling price and GST rate follow company defaults. Discounts above the product ceiling require an Owner, Company Admin, or Sales Manager.
              </p>
            ) : null}

            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Select
                  id="builder-product-picker"
                  label="Add Catalogue Product"
                  value={selectedProductIdToAdd}
                  onChange={(e) => setSelectedProductIdToAdd(e.target.value)}
                >
                  <option value="">Select product to add...</option>
                  {compatibleProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.sku}) — {formatQuotationCurrency(p.sellingPriceInr)} / {p.unitOfMeasure} · GST {p.gstRatePct}%
                    </option>
                  ))}
                </Select>
              </div>
              <Button
                type="button"
                variant="primary"
                size="md"
                disabled={!selectedProductIdToAdd}
                onClick={handleAddProductItem}
              >
                Add Product
              </Button>
            </div>

            {productItems.length === 0 && customItems.length === 0 ? (
              <p className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-4 text-center text-xs text-slate-600">
                No equipment items added yet. Pick a catalogue product or add a custom line item above.
              </p>
            ) : null}

            {productItems.length > 0 ? (
              <div className="mt-4 space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Catalogue Products ({productItems.length})
                </h3>
                {productItems.map((item, idx) => {
                  const previewLine = computeSafeLinePreview({
                    quantity: parsePreviewNumberInput(item.quantity),
                    unitPriceInr: parsePreviewNumberInput(
                      item.unitSellingPriceInr
                    ),
                    discountPct: parsePreviewNumberInput(item.discountPct),
                    taxRatePct: parsePreviewNumberInput(item.taxRatePct),
                  });
                  return (
                    <div
                      key={item.localId}
                      className="rounded-lg border border-slate-200 p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <p className="text-sm font-semibold text-slate-900">
                            {item.productName}{" "}
                            <span className="font-mono text-xs font-normal text-slate-500">
                              ({item.sku})
                            </span>
                          </p>
                          <p className="text-xs text-slate-500">
                            Unit: {item.unitOfMeasure}
                            {item.minSellingPriceInr !== null
                              ? ` · Min effective price: ${formatQuotationCurrency(item.minSellingPriceInr)}`
                              : ""}
                            {!bootstrap.capabilities.canApprove
                              ? ` · Max discount: ${item.defaultDiscountPct}%`
                              : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-3">
                          {previewLine.ok ? (
                            <span className="text-sm font-semibold text-slate-900 tabular-nums">
                              {formatQuotationCurrency(previewLine.amounts.totalInr)}
                            </span>
                          ) : (
                            <span className="rounded bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700">
                              Invalid amount
                            </span>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              resetSubmissionToken();
                              setProductItems((prev) =>
                                prev.filter((_, i) => i !== idx)
                              );
                            }}
                          >
                            Remove
                          </Button>
                        </div>
                      </div>
                      {!previewLine.ok ? (
                        <p className="mt-2 text-xs text-rose-700" role="alert">
                          {previewLine.error}
                        </p>
                      ) : null}

                      <div className="mt-3 grid gap-3 sm:grid-cols-4">
                        <Input
                          id={`prod-qty-${item.localId}`}
                          type="number"
                          step="0.001"
                          min="0.001"
                          label="Qty"
                          value={item.quantity}
                          onChange={(e) => {
                            resetSubmissionToken();
                            const val = e.target.value;
                            setProductItems((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, quantity: val } : row
                              )
                            );
                          }}
                        />
                        <Input
                          id={`prod-price-${item.localId}`}
                          type="number"
                          step="0.01"
                          min="0"
                          label="Unit Price (₹)"
                          disabled={!bootstrap.capabilities.canApprove}
                          value={item.unitSellingPriceInr}
                          onChange={(e) => {
                            resetSubmissionToken();
                            const val = e.target.value;
                            setProductItems((prev) =>
                              prev.map((row, i) =>
                                i === idx
                                  ? { ...row, unitSellingPriceInr: val }
                                  : row
                              )
                            );
                          }}
                        />
                        <Input
                          id={`prod-disc-${item.localId}`}
                          type="number"
                          step="0.01"
                          min="0"
                          max={
                            bootstrap.capabilities.canApprove
                              ? "100"
                              : String(item.defaultDiscountPct)
                          }
                          label="Discount (%)"
                          value={item.discountPct}
                          onChange={(e) => {
                            resetSubmissionToken();
                            const val = e.target.value;
                            setProductItems((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, discountPct: val } : row
                              )
                            );
                          }}
                        />
                        <Input
                          id={`prod-gst-${item.localId}`}
                          type="number"
                          step="0.01"
                          min="0"
                          max="28"
                          label="GST (%)"
                          disabled={!bootstrap.capabilities.canApprove}
                          value={item.taxRatePct}
                          onChange={(e) => {
                            resetSubmissionToken();
                            const val = e.target.value;
                            setProductItems((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, taxRatePct: val } : row
                              )
                            );
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {customItems.length > 0 ? (
              <div className="mt-4 space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Custom Line Items ({customItems.length})
                </h3>
                {customItems.map((item, idx) => {
                  const customLinePreview = computeSafeLinePreview({
                    quantity: parsePreviewNumberInput(item.quantity),
                    unitPriceInr: parsePreviewNumberInput(
                      item.unitSellingPriceInr
                    ),
                    discountPct: parsePreviewNumberInput(item.discountPct),
                    taxRatePct: parsePreviewNumberInput(item.taxRatePct),
                  });
                  return (
                  <div
                    key={item.localId}
                    className="rounded-lg border border-slate-200 p-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-600">
                        Custom Item #{idx + 1}
                      </span>
                      <div className="flex items-center gap-3">
                        {customLinePreview.ok ? (
                          <span className="text-xs font-semibold text-slate-900 tabular-nums">
                            {formatQuotationCurrency(customLinePreview.amounts.totalInr)}
                          </span>
                        ) : (
                          <span className="rounded bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700">
                            Invalid amount
                          </span>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            resetSubmissionToken();
                            setCustomItems((prev) =>
                              prev.filter((_, i) => i !== idx)
                            );
                          }}
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                    {!customLinePreview.ok ? (
                      <p className="mt-1.5 text-xs text-rose-700" role="alert">
                        {customLinePreview.error}
                      </p>
                    ) : null}
                    <div className="mt-2 grid gap-3 sm:grid-cols-3">
                      <div className="sm:col-span-2">
                        <Input
                          id={`citem-name-${item.localId}`}
                          label="Item Name *"
                          value={item.productName}
                          onChange={(e) => {
                            resetSubmissionToken();
                            const val = e.target.value;
                            setCustomItems((prev) =>
                              prev.map((row, i) =>
                                i === idx ? { ...row, productName: val } : row
                              )
                            );
                          }}
                          placeholder="e.g. Custom Elevated HDG Mounting Kit"
                        />
                      </div>
                      <Input
                        id={`citem-uom-${item.localId}`}
                        label="Unit *"
                        value={item.unitOfMeasure}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, unitOfMeasure: val } : row
                            )
                          );
                        }}
                      />
                    </div>
                    <div className="mt-3 grid gap-3 sm:grid-cols-4">
                      <Input
                        id={`citem-qty-${item.localId}`}
                        type="number"
                        step="0.001"
                        min="0.001"
                        label="Qty"
                        value={item.quantity}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, quantity: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`citem-price-${item.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        label="Unit Price (₹)"
                        value={item.unitSellingPriceInr}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomItems((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? { ...row, unitSellingPriceInr: val }
                                : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`citem-disc-${item.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        max="100"
                        label="Discount (%)"
                        value={item.discountPct}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, discountPct: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`citem-gst-${item.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        max="28"
                        label="GST (%)"
                        value={item.taxRatePct}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomItems((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, taxRatePct: val } : row
                            )
                          );
                        }}
                      />
                    </div>
                  </div>
                  );
                })}
              </div>
            ) : null}
          </section>

          {/* 4. Custom Charges */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  4. Installation, Transport &amp; Custom Charges
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Add EPC services, net metering, civil work, or logistics fees.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={handleAddCustomCharge}
              >
                + Add Custom Charge
              </Button>
            </div>

            {customCharges.length === 0 ? (
              <p className="mt-4 text-xs text-slate-500">
                No extra charges added (optional).
              </p>
            ) : (
              <div className="mt-4 space-y-3">
                {customCharges.map((charge, idx) => {
                  const chargePreview = computeSafeLinePreview({
                    quantity: parsePreviewNumberInput(charge.quantity),
                    unitPriceInr: parsePreviewNumberInput(charge.unitPriceInr),
                    discountPct: parsePreviewNumberInput(charge.discountPct),
                    taxRatePct: parsePreviewNumberInput(charge.taxRatePct),
                  });
                  return (
                  <div
                    key={charge.localId}
                    className="rounded-lg border border-slate-200 p-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-600">
                        Charge #{idx + 1}
                      </span>
                      <div className="flex items-center gap-3">
                        {chargePreview.ok ? (
                          <span className="text-xs font-semibold text-slate-900 tabular-nums">
                            {formatQuotationCurrency(chargePreview.amounts.totalInr)}
                          </span>
                        ) : (
                          <span className="rounded bg-rose-50 px-2 py-0.5 text-xs font-medium text-rose-700">
                            Invalid amount
                          </span>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            resetSubmissionToken();
                            setCustomCharges((prev) =>
                              prev.filter((_, i) => i !== idx)
                            );
                          }}
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                    {!chargePreview.ok ? (
                      <p className="mt-1.5 text-xs text-rose-700" role="alert">
                        {chargePreview.error}
                      </p>
                    ) : null}
                    <div className="mt-2 grid gap-3 sm:grid-cols-3">
                      <Select
                        id={`charge-cat-${charge.localId}`}
                        label="Category"
                        value={charge.chargeCategory}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value as QuotationChargeCategory;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, chargeCategory: val } : row
                            )
                          );
                        }}
                      >
                        {QUOTATION_CHARGE_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>
                            {formatQuotationChargeCategory(cat)}
                          </option>
                        ))}
                      </Select>
                      <Input
                        id={`charge-name-${charge.localId}`}
                        label="Charge Name *"
                        value={charge.name}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, name: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`charge-unit-${charge.localId}`}
                        label="Unit *"
                        value={charge.unit}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, unit: val } : row
                            )
                          );
                        }}
                      />
                    </div>
                    <div className="mt-3 grid gap-3 sm:grid-cols-4">
                      <Input
                        id={`charge-qty-${charge.localId}`}
                        type="number"
                        step="0.001"
                        min="0.001"
                        label="Qty"
                        value={charge.quantity}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, quantity: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`charge-price-${charge.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        label="Unit Price (₹)"
                        value={charge.unitPriceInr}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, unitPriceInr: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`charge-disc-${charge.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        max="100"
                        label="Discount (%)"
                        value={charge.discountPct}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, discountPct: val } : row
                            )
                          );
                        }}
                      />
                      <Input
                        id={`charge-gst-${charge.localId}`}
                        type="number"
                        step="0.01"
                        min="0"
                        max="28"
                        label="GST (%)"
                        value={charge.taxRatePct}
                        onChange={(e) => {
                          resetSubmissionToken();
                          const val = e.target.value;
                          setCustomCharges((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, taxRatePct: val } : row
                            )
                          );
                        }}
                      />
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 5. Subsidy & Payment Schedule */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="border-b border-slate-200 pb-3 text-sm font-semibold text-slate-900">
              5. Subsidy &amp; Payment Milestones
            </h2>

            {segment === "residential" ? (
              <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 space-y-3">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Input
                    id="builder-subsidy"
                    type="number"
                    step="1"
                    min="0"
                    label="Indicative PM Surya Ghar Subsidy (₹)"
                    value={indicativeSubsidyInr}
                    onChange={(e) => {
                      resetSubmissionToken();
                      setIndicativeSubsidyInr(e.target.value);
                    }}
                    error={fieldErrors.indicativeSubsidyInr}
                    hint="Displayed separately from EPC invoice total; never deducted from taxable value."
                  />
                  <div className="flex items-center pt-5">
                    <label className="flex items-start gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={subsidyEligibilityConfirmed}
                        onChange={(e) => {
                          resetSubmissionToken();
                          setSubsidyEligibilityConfirmed(e.target.checked);
                        }}
                        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-600"
                      />
                      <span>
                        Preliminary residential subsidy eligibility reviewed with customer
                      </span>
                    </label>
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                Commercial quotations automatically lock PM Surya Ghar subsidy to ₹0.
              </p>
            )}

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Input
                id="builder-advance"
                type="number"
                step="0.01"
                min="0"
                label="Custom Advance Override (₹, optional)"
                value={advanceAmountInr}
                onChange={(e) => {
                  resetSubmissionToken();
                  setAdvanceAmountInr(e.target.value);
                }}
                error={fieldErrors.advanceAmountInr}
                hint="Leave blank to derive advance automatically from the first payment milestone."
              />
            </div>

            <div className="mt-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Payment Milestones (Must sum to 100% if configured)
                </span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      resetSubmissionToken();
                      setMilestones((prev) => [
                        ...prev,
                        { label: "Milestone", percentage: "0" },
                      ]);
                    }}
                  >
                    + Add Milestone
                  </Button>
                  {milestones.length > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        resetSubmissionToken();
                        setMilestones([]);
                      }}
                    >
                      Clear All
                    </Button>
                  ) : null}
                </div>
              </div>

              {fieldErrors.paymentMilestones ? (
                <p className="text-xs text-rose-700">
                  {fieldErrors.paymentMilestones}
                </p>
              ) : null}

              {milestones.map((m, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={m.label}
                    onChange={(e) => {
                      resetSubmissionToken();
                      const val = e.target.value;
                      setMilestones((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, label: val } : row
                        )
                      );
                    }}
                    placeholder="Milestone label"
                    className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-amber-600 focus:ring-2 focus:ring-amber-600/20 focus:outline-none"
                  />
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    value={m.percentage}
                    onChange={(e) => {
                      resetSubmissionToken();
                      const val = e.target.value;
                      setMilestones((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, percentage: val } : row
                        )
                      );
                    }}
                    className="w-24 rounded-lg border border-slate-300 px-3 py-2 text-right text-sm text-slate-900 focus:border-amber-600 focus:ring-2 focus:ring-amber-600/20 focus:outline-none"
                  />
                  <span className="text-xs text-slate-500">%</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      resetSubmissionToken();
                      setMilestones((prev) => prev.filter((_, i) => i !== idx));
                    }}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          </section>

          {/* 6. Notes, Terms & Internal Review Instructions */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  6. Terms, Notes &amp; Proposal Text
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Pre-populated from company quotation defaults for {formatQuotationSegment(segment)}.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setShowNotesSection((v) => !v)}
              >
                {showNotesSection ? "Hide Notes & Terms" : "Edit Notes & Terms"}
              </Button>
            </div>

            {showNotesSection ? (
              <div className="mt-4 space-y-4 border-t border-slate-200 pt-4">
                <Textarea
                  id="builder-customer-notes"
                  label="Customer Notes"
                  rows={3}
                  value={customerNotes}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setCustomerNotes(e.target.value);
                  }}
                />
                <Textarea
                  id="builder-terms"
                  label="Terms & Conditions"
                  rows={5}
                  value={termsAndConditions}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setTermsAndConditions(e.target.value);
                  }}
                />
                <Input
                  id="builder-footer"
                  label="Proposal Footer Text"
                  value={footerText}
                  onChange={(e) => {
                    resetSubmissionToken();
                    setFooterText(e.target.value);
                  }}
                />
                {bootstrap.capabilities.canViewInternalNotes ? (
                  <Textarea
                    id="builder-internal-notes"
                    label="Internal Review Notes (Never shown to customer)"
                    rows={2}
                    value={internalReviewNotes}
                    onChange={(e) => {
                      resetSubmissionToken();
                      setInternalReviewNotes(e.target.value);
                    }}
                  />
                ) : null}
              </div>
            ) : null}
          </section>
        </div>

        {/* Sticky Sidebar Preview & Submit */}
        <aside className="space-y-4 lg:sticky lg:top-20 lg:self-start">
          <QuotationSummaryCard
            segment={segment}
            taxMode={taxMode}
            subtotalInr={preview.totals.subtotalInr}
            discountInr={preview.totals.discountInr}
            taxableAmountInr={preview.totals.taxableAmountInr}
            cgstInr={preview.totals.cgstInr}
            sgstInr={preview.totals.sgstInr}
            igstInr={preview.totals.igstInr}
            totalTaxInr={preview.totals.totalTaxInr}
            grandTotalInr={preview.totals.grandTotalInr}
            advanceAmountInr={preview.totals.advanceAmountInr}
            balanceAmountInr={preview.totals.balanceAmountInr}
            indicativeSubsidyInr={preview.totals.indicativeSubsidyInr}
            subsidyEligibilityConfirmed={subsidyEligibilityConfirmed}
            milestones={preview.milestones}
            isPreviewOnly
            hasCalculationError={preview.hasCalculationError}
            errorMessage={preview.errorMessage}
          />

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="text-xs text-slate-600">
              {productItems.length + customItems.length} item(s) ·{" "}
              {customCharges.length} custom charge(s) ·{" "}
              {systemCapacityKw
                ? `${formatQuantityValue(Number(systemCapacityKw))} kW`
                : "Capacity optional"}
            </div>
            <Button
              type="submit"
              variant="primary"
              size="lg"
              fullWidth
              disabled={submitting || !selectedLeadId}
            >
              {submitting ? "Creating Draft Quotation..." : "Create Draft Quotation"}
            </Button>
            <Link
              href="/quotations"
              className={buttonClasses({
                variant: "secondary",
                size: "md",
                fullWidth: true,
              })}
            >
              Cancel
            </Link>
          </div>
        </aside>
      </div>
    </form>
  );
}
