import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";

export function SubscriptionHeading({ locale }: { locale: Locale }) {
  const messages = getMessages(locale);
  return <>
    <h1>{messages.account.subscription}</h1>
    <p className="subscription-page-intro">{messages.subscriptionDesign.intro}</p>
  </>;
}
