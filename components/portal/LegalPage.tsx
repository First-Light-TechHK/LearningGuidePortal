import { headerAvatar } from "@/lib/avatarVersion.server";
import { localeFrom } from "@/lib/i18n/config";
import { currentProductUser } from "@/services/productAuth";
import { LegalDocument, type LegalTopic } from "./LegalDocument";
import { PortalFooter } from "./PortalFooter";
import { PortalHeader } from "./PortalHeader";

export async function LegalPage({ params, topic }: { params: Promise<{ locale: string }>; topic: LegalTopic }) {
  const locale = localeFrom((await params).locale);
  const user = await currentProductUser();
  return <main className="portal-page">
    <PortalHeader locale={locale} signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={headerAvatar(user)} />
    <LegalDocument locale={locale} topic={topic} />
    <PortalFooter locale={locale} />
  </main>;
}
