import type { BusinessType } from "@/lib/permissions/roles";
import { isValidMediaUrl } from "@/lib/utils/validation";

export const DEFAULT_TENANT_ACCENT_HEX = "#164E33";
const DEFAULT_CONTRAST_TEXT_HEX = "#FFFFFF";
const DARK_CONTRAST_TEXT_HEX = "#1A1D1B";

const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;
const HTTPS_URL_PATTERN = /^https:\/\/[^\s<>"'`]+$/;

export interface SafeBrandAccent {
  accentHex: string;
  contrastTextHex: string;
  isFallback: boolean;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.slice(1);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function linearizeChannel(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return (
    0.2126 * linearizeChannel(r) +
    0.7152 * linearizeChannel(g) +
    0.0722 * linearizeChannel(b)
  );
}

function computeContrastRatio(l1: number, l2: number): number {
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

/**
 * Resolves a company's persisted primary brand color into a safe accent with
 * guaranteed readable foreground contrast, falling back to forest green when
 * invalid or too pale to separate cleanly from warm neutral surfaces.
 */
export function resolveSafeBrandAccent(
  primaryColor: string | null | undefined
): SafeBrandAccent {
  if (typeof primaryColor !== "string") {
    return {
      accentHex: DEFAULT_TENANT_ACCENT_HEX,
      contrastTextHex: DEFAULT_CONTRAST_TEXT_HEX,
      isFallback: true,
    };
  }

  const trimmed = primaryColor.trim();
  if (!HEX_COLOR_PATTERN.test(trimmed)) {
    return {
      accentHex: DEFAULT_TENANT_ACCENT_HEX,
      contrastTextHex: DEFAULT_CONTRAST_TEXT_HEX,
      isFallback: true,
    };
  }

  const normalizedHex = trimmed.toUpperCase();
  const lum = computeRelativeLuminance(normalizedHex);
  const sidebarLum = computeRelativeLuminance("#F5F2EB");

  // Reject colors nearly indistinguishable from warm neutral/white surfaces.
  if (computeContrastRatio(lum, sidebarLum) < 1.65) {
    return {
      accentHex: DEFAULT_TENANT_ACCENT_HEX,
      contrastTextHex: DEFAULT_CONTRAST_TEXT_HEX,
      isFallback: true,
    };
  }

  const whiteContrast = computeContrastRatio(1, lum);
  const darkLum = computeRelativeLuminance(DARK_CONTRAST_TEXT_HEX);
  const darkContrast = computeContrastRatio(lum, darkLum);

  return {
    accentHex: normalizedHex,
    contrastTextHex:
      whiteContrast >= darkContrast
        ? DEFAULT_CONTRAST_TEXT_HEX
        : DARK_CONTRAST_TEXT_HEX,
    isFallback: false,
  };
}

/**
 * Derives a compact 1-2 character monogram from the tenant company name.
 */
export function deriveCompanyMonogram(companyName: string): string {
  const words = companyName
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ""))
    .filter(Boolean);

  if (words.length === 0) return "SO";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

/**
 * Validates company logo URLs for direct browser `<img>` rendering. Only safe
 * HTTPS URLs (validated by shared `isValidMediaUrl`) are returned; raw storage
 * paths or unsafe schemes fall back cleanly to the company monogram.
 */
export function sanitizeBrandHttpsLogoUrl(
  logoUrl: string | null | undefined
): string | null {
  if (typeof logoUrl !== "string") {
    return null;
  }
  const trimmed = logoUrl.trim();
  if (!trimmed || !isValidMediaUrl(trimmed)) {
    return null;
  }
  return HTTPS_URL_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Formats the tenant business type as a concise workspace segment badge.
 */
export function formatWorkspaceSegmentBadge(businessType: BusinessType): string {
  if (businessType === "residential") return "Residential";
  if (businessType === "commercial") return "Commercial / C&I";
  return "Hybrid";
}
