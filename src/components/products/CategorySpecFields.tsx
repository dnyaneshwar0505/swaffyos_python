"use client";

import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { getSpecGroupForCategory } from "@/schemas/products";
import type { Json, ProductCategory } from "@/types/database";

export type SpecFormRecord = Record<string, string>;

export function specificationsToFormRecord(rawSpecs: Json | null | undefined): SpecFormRecord {
  if (!rawSpecs || typeof rawSpecs !== "object" || Array.isArray(rawSpecs)) {
    return {};
  }
  const result: SpecFormRecord = {};
  for (const [key, value] of Object.entries(rawSpecs)) {
    if (value !== null && value !== undefined && typeof value !== "object") {
      result[key] = String(value);
    }
  }
  return result;
}

const SPEC_LABELS: Record<string, string> = {
  ratedWattageW: "Rated Wattage (Wp)",
  cellTechnology: "Cell Technology",
  efficiencyPct: "Efficiency (%)",
  dimensionsMm: "Module Dimensions (mm)",
  productWarrantyYears: "Product Warranty (Years)",
  performanceWarrantyYears: "Performance Warranty (Years)",
  ratedCapacityKw: "Rated Capacity (kW)",
  phase: "Electrical Phase",
  inverterTopology: "Inverter Topology",
  mpptCount: "MPPT Channels",
  mpptVoltageRangeV: "MPPT Voltage Range (V)",
  warrantyYears: "Warranty (Years)",
  chemistry: "Battery Chemistry",
  nominalVoltageV: "Nominal Voltage (V)",
  capacityValue: "Rated Capacity",
  capacityUnit: "Capacity Unit",
  usableCapacityKwh: "Usable Capacity (kWh)",
  material: "Structure Material",
  roofCompatibility: "Roof Compatibility",
  panelConfiguration: "Supported Panel Configuration",
  cableType: "Cable / Component Type",
  crossSectionSqMm: "Cross-Section (sq.mm.)",
  ratedVoltageV: "Rated Voltage (V)",
  notes: "Technical Specification Notes",
};

export function formatSpecEntries(
  specs: Json | null | undefined
): Array<{ label: string; value: string }> {
  if (!specs || typeof specs !== "object" || Array.isArray(specs)) {
    return [];
  }

  return Object.entries(specs)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => ({
      label: SPEC_LABELS[key] ?? key,
      value:
        key === "phase"
          ? value === "single_phase"
            ? "Single Phase"
            : value === "three_phase"
              ? "Three Phase"
              : String(value)
          : key === "inverterTopology"
            ? String(value).replace(/_/g, "-")
            : String(value),
    }));
}

interface CategorySpecFieldsProps {
  category: ProductCategory;
  specs: SpecFormRecord;
  onChange: (next: SpecFormRecord) => void;
  disabled?: boolean;
  fieldErrors?: Record<string, string>;
}

export function CategorySpecFields({
  category,
  specs,
  onChange,
  disabled = false,
  fieldErrors = {},
}: CategorySpecFieldsProps) {
  const group = getSpecGroupForCategory(category);

  function setField(key: string, value: string) {
    onChange({ ...specs, [key]: value });
  }

  if (group === "solar_panel") {
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Input
          id="spec-rated-wattage"
          type="number"
          min="10"
          max="2000"
          step="5"
          disabled={disabled}
          label="Rated wattage (Wp)"
          placeholder="e.g. 550"
          value={specs.ratedWattageW ?? ""}
          error={fieldErrors["specifications.ratedWattageW"]}
          onChange={(e) => setField("ratedWattageW", e.target.value)}
        />
        <Input
          id="spec-cell-tech"
          disabled={disabled}
          label="Cell technology"
          placeholder="e.g. Mono PERC / TOPCon"
          value={specs.cellTechnology ?? ""}
          error={fieldErrors["specifications.cellTechnology"]}
          onChange={(e) => setField("cellTechnology", e.target.value)}
        />
        <Input
          id="spec-panel-efficiency"
          type="number"
          min="1"
          max="45"
          step="0.1"
          disabled={disabled}
          label="Module efficiency (%)"
          placeholder="e.g. 21.5"
          value={specs.efficiencyPct ?? ""}
          error={fieldErrors["specifications.efficiencyPct"]}
          onChange={(e) => setField("efficiencyPct", e.target.value)}
        />
        <Input
          id="spec-dimensions"
          disabled={disabled}
          label="Dimensions (mm)"
          placeholder="e.g. 2278 x 1134 x 30"
          value={specs.dimensionsMm ?? ""}
          error={fieldErrors["specifications.dimensionsMm"]}
          onChange={(e) => setField("dimensionsMm", e.target.value)}
        />
        <Input
          id="spec-product-warranty"
          type="number"
          min="0"
          max="50"
          step="1"
          disabled={disabled}
          label="Product warranty (years)"
          placeholder="e.g. 12"
          value={specs.productWarrantyYears ?? ""}
          error={fieldErrors["specifications.productWarrantyYears"]}
          onChange={(e) => setField("productWarrantyYears", e.target.value)}
        />
        <Input
          id="spec-perf-warranty"
          type="number"
          min="0"
          max="50"
          step="1"
          disabled={disabled}
          label="Performance warranty (years)"
          placeholder="e.g. 25"
          value={specs.performanceWarrantyYears ?? ""}
          error={fieldErrors["specifications.performanceWarrantyYears"]}
          onChange={(e) => setField("performanceWarrantyYears", e.target.value)}
        />
      </div>
    );
  }

  if (group === "inverter") {
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Input
          id="spec-inverter-kw"
          type="number"
          min="0.1"
          max="5000"
          step="0.1"
          disabled={disabled}
          label="Rated capacity (kW)"
          placeholder="e.g. 5"
          value={specs.ratedCapacityKw ?? ""}
          error={fieldErrors["specifications.ratedCapacityKw"]}
          onChange={(e) => setField("ratedCapacityKw", e.target.value)}
        />
        <Select
          id="spec-inverter-phase"
          disabled={disabled}
          label="Electrical phase"
          value={specs.phase ?? ""}
          error={fieldErrors["specifications.phase"]}
          onChange={(e) => setField("phase", e.target.value)}
        >
          <option value="">Not specified</option>
          <option value="single_phase">Single Phase</option>
          <option value="three_phase">Three Phase</option>
        </Select>
        <Input
          id="spec-mppt-count"
          type="number"
          min="1"
          max="32"
          step="1"
          disabled={disabled}
          label="MPPT channels"
          placeholder="e.g. 2"
          value={specs.mpptCount ?? ""}
          error={fieldErrors["specifications.mpptCount"]}
          onChange={(e) => setField("mpptCount", e.target.value)}
        />
        <Input
          id="spec-mppt-range"
          disabled={disabled}
          label="MPPT voltage range (V)"
          placeholder="e.g. 120–550 V"
          value={specs.mpptVoltageRangeV ?? ""}
          error={fieldErrors["specifications.mpptVoltageRangeV"]}
          onChange={(e) => setField("mpptVoltageRangeV", e.target.value)}
        />
        <Input
          id="spec-inverter-eff"
          type="number"
          min="50"
          max="100"
          step="0.1"
          disabled={disabled}
          label="Max efficiency (%)"
          placeholder="e.g. 97.8"
          value={specs.efficiencyPct ?? ""}
          error={fieldErrors["specifications.efficiencyPct"]}
          onChange={(e) => setField("efficiencyPct", e.target.value)}
        />
        <Input
          id="spec-inverter-warranty"
          type="number"
          min="0"
          max="30"
          step="1"
          disabled={disabled}
          label="Warranty (years)"
          placeholder="e.g. 5"
          value={specs.warrantyYears ?? ""}
          error={fieldErrors["specifications.warrantyYears"]}
          onChange={(e) => setField("warrantyYears", e.target.value)}
        />
      </div>
    );
  }

  if (group === "battery") {
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Input
          id="spec-battery-chemistry"
          disabled={disabled}
          label="Battery chemistry"
          placeholder="e.g. LFP / Tubular Lead-Acid"
          value={specs.chemistry ?? ""}
          error={fieldErrors["specifications.chemistry"]}
          onChange={(e) => setField("chemistry", e.target.value)}
        />
        <Input
          id="spec-battery-voltage"
          type="number"
          min="1"
          max="1500"
          step="0.5"
          disabled={disabled}
          label="Nominal voltage (V)"
          placeholder="e.g. 48"
          value={specs.nominalVoltageV ?? ""}
          error={fieldErrors["specifications.nominalVoltageV"]}
          onChange={(e) => setField("nominalVoltageV", e.target.value)}
        />
        <Input
          id="spec-battery-cap-val"
          type="number"
          min="0.1"
          max="10000"
          step="0.1"
          disabled={disabled}
          label="Nominal capacity"
          placeholder="e.g. 5.12 or 150"
          value={specs.capacityValue ?? ""}
          error={fieldErrors["specifications.capacityValue"]}
          onChange={(e) => setField("capacityValue", e.target.value)}
        />
        <Select
          id="spec-battery-cap-unit"
          disabled={disabled}
          label="Capacity unit"
          value={specs.capacityUnit ?? ""}
          error={fieldErrors["specifications.capacityUnit"]}
          onChange={(e) => setField("capacityUnit", e.target.value)}
        >
          <option value="">Not specified</option>
          <option value="kWh">kWh</option>
          <option value="Ah">Ah</option>
        </Select>
        <Input
          id="spec-battery-usable"
          type="number"
          min="0.1"
          max="10000"
          step="0.1"
          disabled={disabled}
          label="Usable capacity (kWh)"
          hint="Optional"
          placeholder="e.g. 4.6"
          value={specs.usableCapacityKwh ?? ""}
          error={fieldErrors["specifications.usableCapacityKwh"]}
          onChange={(e) => setField("usableCapacityKwh", e.target.value)}
        />
        <Input
          id="spec-battery-warranty"
          type="number"
          min="0"
          max="30"
          step="1"
          disabled={disabled}
          label="Warranty (years)"
          placeholder="e.g. 5"
          value={specs.warrantyYears ?? ""}
          error={fieldErrors["specifications.warrantyYears"]}
          onChange={(e) => setField("warrantyYears", e.target.value)}
        />
      </div>
    );
  }

  if (group === "mounting_structure") {
    return (
      <div className="grid gap-4 sm:grid-cols-3">
        <Input
          id="spec-structure-material"
          disabled={disabled}
          label="Material"
          placeholder="e.g. Hot-dip GI / Anodized Aluminium"
          value={specs.material ?? ""}
          error={fieldErrors["specifications.material"]}
          onChange={(e) => setField("material", e.target.value)}
        />
        <Input
          id="spec-structure-roof"
          disabled={disabled}
          label="Roof compatibility"
          placeholder="e.g. RCC Flat / Tin Shed"
          value={specs.roofCompatibility ?? ""}
          error={fieldErrors["specifications.roofCompatibility"]}
          onChange={(e) => setField("roofCompatibility", e.target.value)}
        />
        <Input
          id="spec-structure-panel-config"
          disabled={disabled}
          label="Supported panel configuration"
          placeholder="e.g. 4 x Portrait"
          value={specs.panelConfiguration ?? ""}
          error={fieldErrors["specifications.panelConfiguration"]}
          onChange={(e) => setField("panelConfiguration", e.target.value)}
        />
      </div>
    );
  }

  const isCable = category === "dc_cable" || category === "ac_cable";
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {isCable ? (
        <Input
          id="spec-cable-type"
          disabled={disabled}
          label="Cable type"
          placeholder={
            category === "dc_cable"
              ? "e.g. Tinned Copper UV-XLPO"
              : "e.g. Armoured Aluminium 4-Core"
          }
          value={specs.cableType ?? ""}
          error={fieldErrors["specifications.cableType"]}
          onChange={(e) => setField("cableType", e.target.value)}
        />
      ) : null}

      {isCable || category === "earthing" ? (
        <Input
          id="spec-cross-section"
          type="number"
          min="0.5"
          max="1000"
          step="0.5"
          disabled={disabled}
          label="Cross-sectional area (sq.mm.)"
          placeholder="e.g. 4 or 6"
          value={specs.crossSectionSqMm ?? ""}
          error={fieldErrors["specifications.crossSectionSqMm"]}
          onChange={(e) => setField("crossSectionSqMm", e.target.value)}
        />
      ) : null}

      <Input
        id="spec-rated-voltage"
        type="number"
        min="12"
        max="36000"
        step="1"
        disabled={disabled}
        label="Rated voltage (V)"
        hint="Optional"
        placeholder="e.g. 1000 or 1500"
        value={specs.ratedVoltageV ?? ""}
        error={fieldErrors["specifications.ratedVoltageV"]}
        onChange={(e) => setField("ratedVoltageV", e.target.value)}
      />

      <Input
        id="spec-electrical-notes"
        disabled={disabled}
        label="Technical spec notes"
        hint="Optional"
        placeholder="e.g. IP65 enclosure / SPD Type 2"
        value={specs.notes ?? ""}
        error={fieldErrors["specifications.notes"]}
        onChange={(e) => setField("notes", e.target.value)}
      />
    </div>
  );
}
