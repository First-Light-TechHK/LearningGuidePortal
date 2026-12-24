import { Suspense } from "react";
import { AuthNavigationLink } from "@/components/portal/AuthNavigationLink";
import Link from "next/link";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";

export default async function FaqPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = localeFrom((await params).locale);
  const messages = getMessages(locale);
  return <main className="portal-page portal-page-narrow"><header className="portal-header"><Link prefetch={false} className="portal-brand" href={`/${locale}/portal`}><span className="portal-brand-mark">LG</span><span>{messages.brand}</span></Link><nav className="portal-nav"><a href={`/${locale}/portal#why-us`}>{messages.portal.navigation.about}</a><Link prefetch={false} href={`/${locale}/portal/courses`}>{messages.portal.viewCourses}</Link><Suspense><AuthNavigationLink locale={locale}>{messages.portal.signIn}</AuthNavigationLink></Suspense></nav></header><section className="portal-section portal-section-first help-page"><p className="portal-eyebrow">{messages.portal.faq}</p><h1>{messages.helpPage.title}</h1><div className="help-category-list">{messages.helpPage.categories.map((category) => <section className="help-category" key={category.title}><h2>{category.title}</h2><div className="help-list">{category.items.map((item) => <details className="help-item" key={item.question}><summary>{item.question}</summary><p>{item.answer}</p></details>)}</div></section>)}</div></section></main>;
}
