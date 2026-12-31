import { headerAvatar } from "@/lib/avatarVersion.server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ContactSupport } from "@/components/helpdesk/ContactSupport";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { createAdminHelpdeskClient } from "@/modules/helpdesk/adminClient";
import { learnerIdentity, supportAssistant, supportOrder, supportSignInPath } from "@/modules/helpdesk/learnerPages";
import { helpdeskUiConfig } from "@/modules/helpdesk/learnerUiConfig";
import { helpdeskAssistant, learnerOrder } from "@/modules/helpdesk/runtime";
import { isFeatureEnabled } from "@/modules/student-management/service";
import { currentProductUser } from "@/services/productAuth";

export const dynamic = "force-dynamic";

/** Contact Support (Figma 1216:6): the enquiry form and the AI Support Assistant chat panel. */
export default async function SupportPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams?: Promise<{ orderId?: string | string[] }> }) {
  const locale = localeFrom((await params).locale);
  const user = await currentProductUser();
  const orderParam = (await searchParams)?.orderId;
  // Back to the same order after signing in (the plain form's returnTo is unchanged).
  if (!user) redirect(supportSignInPath(locale, orderParam));
  const messages = getMessages(locale);
  // v4 Part A: only the learner's own order is shown; one that cannot be attached opens the form with a notice.
  const { order, orderUnavailable } = await supportOrder(orderParam, (orderId) => learnerOrder(user.id, orderId));
  const account = learnerIdentity(user);
  // The form needs only the authenticated account and the verified order.
  // Only the chat panel awaits this visit's feature, session and FAQ reads.
  const assistant = supportAssistant({
    enabled: () => isFeatureEnabled(account.id, "ai_support_assistant"),
    startSession: async () => {
      const traceparent = (await headers()).get("traceparent");
      const request = new Request("http://portal.internal/", traceparent ? { headers: { traceparent } } : {});
      return helpdeskAssistant(request).startSession(account, { locale, orderId: order?.id ?? null });
    },
    popular: async () => createAdminHelpdeskClient({ traceparent: (await headers()).get("traceparent") }).faqs(locale, { popular: true, limit: 3 })
  });
  return <main className="portal-page helpdesk-page">
    <PortalHeader locale={locale} active="my-learning" signedIn displayName={user.nickname} avatarUrl={headerAvatar(user)} />
    <ContactSupport locale={locale} copy={messages.helpdesk} config={helpdeskUiConfig()} account={account} order={order} orderUnavailable={orderUnavailable} assistant={assistant} />
    <PortalFooter locale={locale} />
  </main>;
}
