import { headerAvatar } from "@/lib/avatarVersion.server";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { currentProductUser } from "@/services/productAuth";

export default async function PrivacyPolicyPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = localeFrom((await params).locale);
  const messages = getMessages(locale);
  const user = await currentProductUser();
  return <main className="portal-page"><PortalHeader locale={locale} signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={headerAvatar(user)} /><article className="legal-page portal-section portal-section-first"><p className="portal-eyebrow">{messages.portal.footerPrivacy}</p><h1>{messages.legal.privacyTitle}</h1><p className="portal-lead">{messages.legal.privacyIntro}</p>{messages.legal.privacyBody.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}</article><PortalFooter locale={locale} /></main>;
}
