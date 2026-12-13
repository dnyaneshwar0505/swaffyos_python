import "server-only";
import fs from "node:fs";
import path from "node:path";
import { Font } from "@react-pdf/renderer";

export const PDF_FONT_FAMILY = "NotoSans";

let registered = false;

export function getQuotationPdfFontPaths(): {
  regular: string;
  bold: string;
} {
  // Static `path.join(process.cwd(), ...)` literals allow Next.js / Vercel
  // output file tracing to include only the bundled TTF files without tracing
  // the entire workspace.
  const regular = path.join(
    process.cwd(),
    "src",
    "lib",
    "quotations",
    "pdf",
    "fonts",
    "NotoSans-Regular.ttf"
  );
  const bold = path.join(
    process.cwd(),
    "src",
    "lib",
    "quotations",
    "pdf",
    "fonts",
    "NotoSans-Bold.ttf"
  );

  if (!fs.existsSync(regular)) {
    throw new Error(
      'Required local PDF font asset "NotoSans-Regular.ttf" was not found.'
    );
  }
  if (!fs.existsSync(bold)) {
    throw new Error(
      'Required local PDF font asset "NotoSans-Bold.ttf" was not found.'
    );
  }

  return { regular, bold };
}

/**
 * Registers local Noto Sans regular and bold TTF fonts once per Node.js process
 * so Indian Rupee (`₹`, U+20B9) and en-IN currency strings render deterministically
 * without network font fetches.
 */
export function ensureQuotationPdfFontsRegistered(): void {
  if (registered) {
    return;
  }

  const { regular, bold } = getQuotationPdfFontPaths();

  Font.register({
    family: PDF_FONT_FAMILY,
    fonts: [
      { src: regular, fontWeight: "normal" },
      { src: bold, fontWeight: "bold" },
    ],
  });

  registered = true;
}
