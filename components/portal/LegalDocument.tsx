import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

export const legalPaths = {
  terms: "terms-of-service",
  privacy: "privacy-policy",
  subscription: "subscription-terms",
} as const;

export type LegalTopic = keyof typeof legalPaths;
const topics = Object.keys(legalPaths) as LegalTopic[];

export function LegalDocument({ locale, topic, onSelect }: {
  locale: Locale;
  topic: LegalTopic;
  onSelect?: (topic: LegalTopic) => void;
}) {
  const { legal, portal } = getMessages(locale);
  return <article className="legal-page policy-document" lang={locale}>
    <nav aria-label={portal.footerLegal}>
      {topics.map(item => {
        const current = item === topic ? "page" : undefined;
        const title = legal[`${item}Title`];
        return onSelect
          ? <button key={item} type="button" aria-current={current} onClick={() => onSelect(item)}>{title}</button>
          : <a key={item} aria-current={current} href={`/${locale}/${legalPaths[item]}`}>{title}</a>;
      })}
    </nav>
    <div className="policy-text" key={topic + locale} tabIndex={onSelect ? 0 : undefined} role="region" aria-labelledby="policy-title">
      <h1 id="policy-title">{legal[`${topic}Title`]}</h1>
      <p className="portal-lead">{legal[`${topic}Intro`]}</p>
      {legal[`${topic}Body`].map(section => <section key={section.heading}>
        <h2>{section.heading}</h2>
        <p>{section.text}</p>
      </section>)}
    </div>
  </article>;
}
