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
      <body className="min-h-screen bg-slate-50 text-slate-900 antialiased selection:bg-amber-100 selection:text-slate-900">
        {children}
      </body>
    </html>
  );
}
