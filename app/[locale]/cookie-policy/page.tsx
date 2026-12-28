import { headerAvatar } from "@/lib/avatarVersion.server";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { CookiePolicyControls } from "@/components/portal/CookiePolicyControls";
import { currentProductUser } from "@/services/productAuth";

export default async function CookiePolicyPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = localeFrom((await params).locale);
  const messages = getMessages(locale);
  const user = await currentProductUser();
  return <main className="portal-page"><PortalHeader locale={locale} signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={headerAvatar(user)} /><article className="legal-page portal-section portal-section-first"><p className="portal-eyebrow">{messages.portal.footerCookies}</p><h1>{messages.legal.cookiesTitle}</h1><p className="portal-lead">{messages.legal.cookiesIntro}</p><CookiePolicyControls copy={messages.legal} /></article><PortalFooter locale={locale} /></main>;
}
