"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

export default function EnquiryNotFound() {
  const locale = localeFrom(usePathname().split("/")[1]);
  const copy = getMessages(locale).helpdesk;
  return <main className="portal-page portal-account-page">
    <section className="portal-section portal-section-first">
      <h1>{copy.errors.notFound}</h1>
      <Link href={`/${locale}/account/my-learning/support/enquiries`} className="portal-text-link">{copy.list.title}</Link>
    </section>
  </main>;
}
