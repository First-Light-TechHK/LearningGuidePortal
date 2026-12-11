"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

export function CoursePageNotFound({ fromLearning = false }: { fromLearning?: boolean }) {
  const locale = localeFrom(usePathname().split("/")[1]);
  const copy = getMessages(locale);
  const backHref = fromLearning ? `/${locale}/account/my-learning` : `/${locale}/portal/courses`;
  const backLabel = fromLearning ? copy.readingNavigation.myLearning : copy.readingNavigation.courses;

  return <main className="portal-page portal-account-page">
    <section className="portal-section portal-section-first">
      <h1>{copy.courseNotFound}</h1>
      <Link href={backHref} className="portal-text-link">{backLabel}</Link>
    </section>
  </main>;
}
