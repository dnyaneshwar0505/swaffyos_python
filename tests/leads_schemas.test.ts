import { describe, expect, it } from "vitest";
import { computeLeadsDashboardMetrics } from "@/lib/leads/metrics";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  leadFormSchema,
  siteSurveyFormSchema,
  surveyAttachmentSchema,
} from "@/schemas/leads";

const SAMPLE_LEAD_ID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_SURVEY_ID = "22222222-2222-4222-8222-222222222222";
const SAMPLE_USER_ID = "33333333-3333-4333-8333-333333333333";

describe("lead form schema (residential and commercial parity)", () => {
  it("accepts a residential lead without commercial-specific fields", () => {
    const parsed = leadFormSchema.safeParse({
      customerName: "Priya Deshmukh",
      phone: "+91 98230 11223",
      email: "",
      city: "Pune",
      state: "Maharashtra",
      address: "Baner Road",
      customerType: "homeowner",
      requirementType: "residential",
      monthlyBillInr: "5200",
      monthlyConsumptionKwh: "",
      expectedCapacityKw: "5",
      commercialBusinessName: "",
      gstNumber: "",
      roofOwnership: "owned",
      leadSource: "referral",
      status: "new",
      assignedTo: "",
      followUpAt: "",
      notes: "Interested in PM Surya Ghar subsidy.",
      lostReason: "",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.monthlyBillInr).toBe(5200);
      expect(parsed.data.monthlyConsumptionKwh).toBeNull();
      expect(parsed.data.expectedCapacityKw).toBe(5);
    }
  });

  it("accepts a commercial lead without residential-only fields", () => {
    const parsed = leadFormSchema.safeParse({
      customerName: "Vikram Patel",
      phone: "079-40012233",
      email: "vikram@apexfab.in",
      city: "Ahmedabad",
      state: "Gujarat",
      address: "GIDC Phase III",
      customerType: "industrial",
      requirementType: "commercial",
      monthlyBillInr: "185000",
      monthlyConsumptionKwh: "21000",
      expectedCapacityKw: "150",
      commercialBusinessName: "Apex Fabrication Pvt Ltd",
      gstNumber: "24AABCA1234F1Z5",
      roofOwnership: "",
      leadSource: "website",
      status: "qualified",
      assignedTo: SAMPLE_USER_ID,
      followUpAt: "2026-12-10T11:30",
      notes: "Factory tin-shed mounting.",
      lostReason: "",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.commercialBusinessName).toBe("Apex Fabrication Pvt Ltd");
      expect(parsed.data.roofOwnership).toBeNull();
    }
  });

  it("rejects invalid phone, negative bill, and non-positive capacity", () => {
    const parsed = leadFormSchema.safeParse({
      customerName: "A",
      phone: "123",
      email: "bad-email",
      city: "",
      state: "",
      address: "",
      customerType: "homeowner",
      requirementType: "residential",
      monthlyBillInr: "-500",
      monthlyConsumptionKwh: "",
      expectedCapacityKw: "0",
      commercialBusinessName: "",
      gstNumber: "",
      roofOwnership: "",
      leadSource: "manual",
      status: "new",
      assignedTo: "not-a-uuid",
      followUpAt: "",
      notes: "",
      lostReason: "",
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = getZodFieldErrors(parsed.error);
      expect(errors.customerName).toBeDefined();
      expect(errors.phone).toBeDefined();
      expect(errors.email).toBeDefined();
      expect(errors.monthlyBillInr).toBeDefined();
      expect(errors.expectedCapacityKw).toBeDefined();
      expect(errors.assignedTo).toBeDefined();
    }
  });
});

describe("site survey & attachment schemas", () => {
  it("validates complete site survey fields", () => {
    const parsed = siteSurveyFormSchema.safeParse({
      leadId: SAMPLE_LEAD_ID,
      status: "completed",
      scheduledFor: "2026-12-09T10:00",
      surveyorUserId: SAMPLE_USER_ID,
      siteAddress: "Plot 45, Hadapsar Industrial Estate, Pune",
      roofType: "tin_shed",
      availableRoofAreaSqft: "3200",
      shadingAssessment: "none",
      electricityConnectionType: "lt_commercial",
      discomName: "MSEDCL",
      sanctionedLoadKw: "45",
      recommendedCapacityKw: "35",
      surveyNotes: "Zero shading; strong purlin spacing.",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.sanctionedLoadKw).toBe(45);
      expect(parsed.data.recommendedCapacityKw).toBe(35);
    }
  });

  it("rejects unsafe attachment URLs", () => {
    const bad = surveyAttachmentSchema.safeParse({
      surveyId: SAMPLE_SURVEY_ID,
      leadId: SAMPLE_LEAD_ID,
      attachmentKind: "site_photo",
      title: "Roof angle",
      fileUrl: "javascript:alert(1)",
      notes: "",
    });
    expect(bad.success).toBe(false);

    const good = surveyAttachmentSchema.safeParse({
      surveyId: SAMPLE_SURVEY_ID,
      leadId: SAMPLE_LEAD_ID,
      attachmentKind: "site_photo",
      title: "Roof angle",
      fileUrl: "https://storage.example.com/surveys/roof.jpg",
      notes: "",
    });
    expect(good.success).toBe(true);
  });
});

describe("leads dashboard KPI computation", () => {
  it("returns zeroes cleanly for an empty company workspace", () => {
    expect(computeLeadsDashboardMetrics([], [])).toEqual({
      totalLeads: 0,
      newLeads: 0,
      qualifiedLeads: 0,
      surveysScheduled: 0,
      followUpsDue: 0,
      wonLeads: 0,
      lostLeads: 0,
      conversionRatePct: 0,
    });
  });

  it("computes real counts, due follow-ups, and conversion rate accurately", () => {
    const refNow = new Date("2026-12-08T12:00:00Z");

    const metrics = computeLeadsDashboardMetrics(
      [
        { status: "new", follow_up_at: "2026-12-08T10:00:00Z" },
        { status: "qualified", follow_up_at: "2026-12-07T09:00:00Z" },
        { status: "qualified", follow_up_at: "2026-12-15T09:00:00Z" },
        { status: "won", follow_up_at: "2026-12-01T09:00:00Z" },
        { status: "lost", follow_up_at: null },
      ],
      [
        { status: "scheduled" },
        { status: "in_progress" },
        { status: "completed" },
      ],
      refNow
    );

    expect(metrics).toEqual({
      totalLeads: 5,
      newLeads: 1,
      qualifiedLeads: 2,
      surveysScheduled: 2,
      followUpsDue: 2, // excludes won lead past follow_up_at and future 2026-12-15
      wonLeads: 1,
      lostLeads: 1,
      conversionRatePct: 20,
    });
  });
});
