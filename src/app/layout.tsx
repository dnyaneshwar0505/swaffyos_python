import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SWAFFY SOLAR OS",
  description:
    "Multi-tenant SaaS operating system for Indian solar installation companies, EPC businesses, and solar entrepreneurs.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#FAF9F5] text-[#1A1D1B] antialiased selection:bg-[#FEF3C7] selection:text-[#1A1D1B]">
        {children}
      </body>
    </html>
  );
}
