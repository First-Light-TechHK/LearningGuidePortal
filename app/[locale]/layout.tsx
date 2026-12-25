import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import type { Metadata } from "next";
import { isLocale, locales } from "@/lib/i18n/config";
import { ReportingTracker } from "@/components/portal/ReportingTracker";
import { CookieConsent } from "@/components/portal/CookieConsent";
import { SandboxEnvironmentBadge } from "@/components/portal/SandboxEnvironmentBadge";
import { StreamedContent } from "@/components/portal/StreamedContent";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "katex/dist/katex.min.css";
import "../styles.css";
import "../portal-design.css";
import "../course-fonts.css";

export const metadata: Metadata = {
  title: "Learning Guide",
  description: "Learning Guide production website"
};

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({
  children,
  params
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();

  return <html lang={locale}><body><SandboxEnvironmentBadge locale={locale} /><StreamedContent><ReportingTracker enabled />{children}<CookieConsent locale={locale} /></StreamedContent></body></html>;
}
