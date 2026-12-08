# SWAFFY SOLAR OS — Existing Solar Calculator Audit

## 1. Location & Inspection Summary

- **Target Workspace (`D:\SWAFFY SOLAR OS`)**: Empty prior to Step 1 (no existing application code).
- **Existing Calculator Located At**: `D:\Solar Calculator`
- **Status**: Inspected read-only in full. No existing calculator files were altered or deleted.

---

## 2. Technology Stack & Dependencies

Inspected from `D:\Solar Calculator\package.json`, `vite.config.js`, and `.oxlintrc.json`:
- **Framework**: React `^19.2.8` (`react-dom ^19.2.8`) bundled with Vite `^8.3.0` and `@vitejs/plugin-react ^6.1.1`.
- **Language**: Plain JavaScript (`.js` / `.jsx`, ESM `"type": "module"`). No TypeScript (`tsconfig.json` absent; only `@types/react` and `@types/react-dom` in `devDependencies`).
- **Styling**: Custom vanilla CSS (`src/App.css` ~63 KB, `src/index.css` ~6 KB) + Google Fonts (`Outfit`, `Plus Jakarta Sans`, `JetBrains Mono`). No Tailwind CSS.
- **Linting**: `oxlint ^1.81.0` (`npm run lint`).
- **Backend / API Layer**: Custom Vite dev-server middleware plugin (`server/apiPlugin.js`) mounted via `configureServer` in `vite.config.js`.
  - Reads/writes local JSON files in `server/data/` (`solarConfig.json`, `auditLog.json`, `adminUsers.json`).
  - Stores admin sessions in an in-memory `Map` (`server/authService.js`).

---

## 3. Architecture, Inputs, Formulas & Outputs

### Core Engine (`src/utils/solarCalculations.js`)
Pure JavaScript calculation module with no React or DOM dependencies.

#### Inputs
- **User input**: `monthlyBill` (INR, default `₹4,000`; slider `₹1,000–₹25,000` step `₹250`; exact input `₹500–₹1,00,000`).
- **Lead gate inputs** (`LeadGateForm.jsx` + `leadService.js`): `fullName`, `whatsAppNumber` (validated 10-digit Indian mobile starting with `6–9`), `pincodeCity` (6-digit pincode or 2–40 char city name).
- **Config parameters** (`src/config/solarConfig.js` & `server/data/solarConfig.json`):
  - `tariffRate`: `8` (₹/kWh)
  - `generationFactor`: `120` (units/kW/month)
  - `minSystemKw`: `1.0`, `maxSystemKw`: `10.0`, `stepKw`: `0.5`
  - `benchmarkCostPerKw`: `60000` (₹/kW)
  - `roofAreaPerKw`: `100` (sq.ft./kW)
  - `savingsFactor`: `0.90` (90% bill offset)
  - `subsidy`: `rateTier1PerKw = 30000` (up to `2.0 kW`), `rateTier2PerKw = 18000` (`2.0–3.0 kW`), `maxSubsidy = 78000`

#### Formulas
1. `monthlyUnits = Math.round(monthlyBill / tariffRate)`
2. `systemKw = clamp(roundToNearestStep(monthlyUnits / generationFactor, stepKw), minSystemKw, maxSystemKw)`
3. `subsidy` (PM Surya Ghar):
   - `kw <= 2.0`: `kw * 30000`
   - `2.0 < kw <= 3.0`: `60000 + (kw - 2.0) * 18000`
   - `kw > 3.0`: `78000` (capped at `maxSubsidy`)
4. `grossCost = Math.round(systemKw * benchmarkCostPerKw)`
5. `netCost = Math.max(0, grossCost - subsidy)`
6. `roofAreaSqFt = Math.round(systemKw * roofAreaPerKw)`
7. `annualSavings = Math.round(monthlyBill * 12 * savingsFactor)`
8. `fiveYearSavings = Math.round(annualSavings * 5)`
9. `paybackYears = Number((netCost / annualSavings).toFixed(1))` (returns `0` if `annualSavings <= 0`)
10. `lifetime25YrSavings = Math.round(annualSavings * 25 - netCost)`
11. `estimatedPanelCount = Math.ceil((systemKw * 1000) / 550)` (hardcoded 550W module)
12. `annualGenerationUnits = systemKw * generationFactor * 12`
13. `annualCo2SavedKg = Math.round(annualGenerationUnits * 0.82)`
14. `treesEquivalent = Math.round(annualCo2SavedKg / 20)`
15. `yearlyTimeline` (5-year array): tracks `cumulativeSavings`, `cumulativeWithoutSolar`, `netBenefit = cumulativeSavings - netCost`, `isBreakEven = cumulativeSavings >= netCost`.

#### Outputs (`calculateFullSolarAssessment`)
Returns `{ raw, formatted, timeline, config }` with Indian locale formatting (`formatINR`, `formatLakhs` supporting Lakhs `L` and Crores `Cr`).

---

## 4. Functional vs. Incomplete Features

### What Works Today
- **2-Screen Consumer Flow** (`SolarCalculator.jsx`): Discover screen (`BillSlider`) → Result screen (`SolarHouseVisual`, 4 KPI cards, `LeadGateForm`, `HowWeCalculateModal`).
- **Lead-Gated Detailed Report** (`DetailedSolarAssessment.jsx`): Unlocks 3 summary pillars, rooftop module diagram (up to 18 visual cells), 25-year impact strip, 5-step roadmap, WhatsApp prefilled message link, clipboard summary copy, and print/PDF via `window.print()`.
- **Unit & Security Test Scripts**: `src/utils/testCalculations.js` (covers rounding, subsidy tiers, bounds, ₹4,000 example, invalid inputs) and `test_security.js` (tests `/api/*` auth boundaries against localhost:5173).
- **Admin Auth & Config Backend (Local Dev)**: `scrypt` password hashing + constant-time comparison (`server/authService.js`), config CRUD + audit trail (`server/configService.js`, `AdminDashboardModal.jsx`).

### What Is Incomplete, Disconnected, or Dev-Only
1. **No Real Lead Persistence**: `leadService.js` simulates a network call (`setTimeout` 800ms) and stores leads only in browser `localStorage` (`solar_lead_submissions`, max 50 items). Nothing is saved to a server or database.
2. **Orphaned UI Components**: Four built components in `src/components/` are **not imported** in `SolarCalculator.jsx` or `App.jsx`:
   - `SavingsComparisonChart.jsx` (interactive 5-year bar chart & Without-Solar vs With-Solar cards)
   - `SolarSnapshot.jsx` (6-card snapshot grid)
   - `TheInvestmentCard.jsx` (Gross Cost − Subsidy = Net Investment card)
   - `SolarJourneySteps.jsx` (4-step breakdown)
   - `AdminConfigModal.jsx` (superseded by `AdminDashboardModal.jsx`)
3. **Admin Settings Not Wired Into Calculation Engine**: `INITIAL_ADMIN_CONFIG` / `AdminDashboardModal.jsx` store rich settings that `solarCalculations.js` and `getPublicConfig()` ignore:
   - `systemCost.components` (installation, elevated structure, inverter, BOS, net-metering, GST %, custom additional work) are never added to `calculateGrossCost()`.
   - `systemSizing.roundingMethod` (`nearest_step | ceil | floor`) is ignored (`roundToNearestStep` is always used).
   - `subsidy.tier1.enabled`, `tier2.enabled`, and `additionalCapacity` are ignored.
   - `discoms` list (MSEDCL, BRPL, DGVCL, BESCOM, UPPCL) is configurable in admin UI, but customers cannot select a DISCOM and it does not affect calculations.
   - `customerDisplay` toggles (`showGrossCost`, `showEstimatedSubsidy`, etc.) are sent in `/api/config/public` but never checked in the UI.
   - `eligibility` flags are not evaluated.
4. **Vite Dev-Only API**: `apiPlugin.js` only implements `configureServer` (not `configurePreviewServer`) and relies on local filesystem JSON + in-memory session tokens, which will not work on serverless platforms like Vercel or in a multi-tenant SaaS.
5. **Hardcoded Initial Admin Credentials**: `server/authService.js` seeds `"SolarAdmin@2026!"` and recovery PIN `"123456"` if `adminUsers.json` does not exist.

---

## 5. Residential vs. Commercial Support

**Current Support: Residential Only.**

Although one bill preset in `solarConfig.js` is labeled `"₹18,000 - Commercial / Large"`, the calculator itself is strictly residential:
- Capacity is clamped to `1.0 – 10.0 kW`.
- PM Surya Ghar central subsidy (which in India applies **only** to residential domestic consumers) is always applied whenever `systemKw > 0`.
- `eligibility.residentialOnly` is `true`, and all UI copy references homes and homeowners.
- Commercial & Industrial (C&I) requirements are absent: >10 kW sizing, sanctioned load (kVA) checks, C&I tariffs, GST Input Tax Credit, Accelerated Depreciation (40%), O&M, and demand charges.

---

## 6. Current Calculation Storage

- **During interaction**: Ephemeral client React state (`useMemo`).
- **On lead submission**: A snapshot (`assessmentSnapshot` + `lead`) is written to `window.localStorage` under `solar_lead_submissions`.
- **Database / CRM linkage**: None. Calculations cannot currently be saved to leads, customers, surveys, or quotations.

---

## 7. Reusable Assets

- **High Reuse (Port Directly to TypeScript)**:
  - `src/utils/solarCalculations.js`: Clean, pure calculation functions and Indian currency formatters (`formatINR`, `formatLakhs`).
  - `src/services/leadService.js`: Input validators (`validateIndianMobile`, `validatePincodeOrCity`, `validateFullName`) and `generateWhatsAppChatUrl`.
  - `src/config/defaultAdminConfig.js`: Well-structured baseline schema for DISCOMs, disclaimers, display toggles, and itemized cost components.
- **UI Reuse (Migrate to Next.js Client Components + Tailwind CSS)**:
  - `BillSlider.jsx`, `SolarHouseVisual.jsx`, `AnimatedCounter.jsx`, `HowWeCalculateModal.jsx`, `DetailedSolarAssessment.jsx`, plus the unused `SavingsComparisonChart.jsx` and `TheInvestmentCard.jsx`.

---

## 8. Calculation Inaccuracies & Missing Assumptions

1. **Critical Bug — Annual Savings Decoupled from Clamped System Size**:
   - `calculateAnnualSavings()` computes `monthlyBill * 12 * savingsFactor` (90% of bill) without checking `systemKw`.
   - When a high bill (e.g., `₹25,000/mo` = `3,125 units`) requires `26.04 kW` but gets clamped to `maxSystemKw = 10.0 kW`, the 10 kW plant can only generate `10 * 120 = 1,200 units/mo` (`₹9,600/mo` = `₹1,15,200/yr`), yet the engine reports `25,000 * 12 * 0.90 = ₹2,70,000/yr` — **overstating savings and understating payback by >2.3x**.
   - Similarly, rounding `systemKw` to `0.5 kW` steps does not adjust estimated savings to reflect actual plant generation.
2. **Flat Tariff & Ignored Fixed DISCOM Charges**:
   - Dividing the entire bill by `₹8/unit` ignores tiered domestic slabs, fixed meter/demand charges (which solar cannot eliminate), electricity duty, and FPPCA/FAC surcharges.
3. **25-Year Lifetime Savings Over-Simplification**:
   - `annualSavings * 25 - netCost` ignores annual module degradation (~0.5–0.7%/yr), inverter replacement (typically Year 10–12), O&M expenses, and grid tariff escalation.
4. **Hardcoded Display Assumptions**:
   - `SolarCalculator.jsx` hardcodes `"Offset: 90% Electricity Bill"` instead of reading `config.savingsFactor`.
   - `HowWeCalculateModal.jsx` hardcodes `"Monthly Units ÷ 120"` instead of reading `config.generationFactor`.
   - `solarCalculations.js` hardcodes `550W` panel wattage and `0.82 kg CO2/kWh` instead of making module wattage configurable per company catalog.
5. **No State/Irradiance or Pricing Tier Nuance**:
   - Single `120 units/kW/month` factor across all Indian states and a single flat `₹60,000/kW` cost regardless of system capacity, structure type (RCC vs tin shed vs elevated), inverter type (on-grid vs hybrid), or GST rate.
6. **Missing C&I Financial Modeling**:
   - No support for removing PM Surya Ghar subsidy on commercial installs, sizing above 10 kW, or modeling Accelerated Depreciation and GST ITC.

---

## 9. Safest Integration Plan into SWAFFY SOLAR OS

1. **Extract & Preserve Pure Engine First**: Port `solarCalculations.js` into `src/features/calculator/engine/` in TypeScript, accompanied by unit tests replicating the existing `testCalculations.js` assertions so no baseline residential behavior regresses silently.
2. **Fix & Extend Behind Explicit Flags/Modes**:
   - Cap annual savings by actual estimated generation (`systemKw * generationFactor * 12 * tariffRate`) while documenting the change cleanly.
   - Introduce explicit `segment: "residential" | "commercial"` calculation paths (disabling PM Surya Ghar subsidy and `10 kW` cap for C&I, and honoring `systemCost.components`, GST, and configurable module wattage).
3. **Replace Local JSON + `localStorage` with Multi-Tenant Supabase Storage**:
   - Move `solarConfig` into a company-scoped `calculator_configs` table (seeded with MNRE/Indian defaults).
   - Store saved calculations in a `solar_calculations` table linked by `company_id`, `lead_id`, `survey_id`, `customer_id`, and `quotation_id`, capturing immutable snapshots of inputs, assumptions, and outputs.
4. **Upgrade UI Incrementally**:
   - Migrate existing React components (`BillSlider`, `SolarHouseVisual`, `SavingsComparisonChart`, `TheInvestmentCard`, `DetailedSolarAssessment`) into Next.js Client Components styled with Tailwind CSS—supporting both **Internal Workspace Mode** (linked to CRM/Surveys/Quotations) and optional **Public Lead-Capture Mode**.
