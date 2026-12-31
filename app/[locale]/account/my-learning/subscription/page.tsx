import { headerAvatar } from "@/lib/avatarVersion.server";
import { SubscriptionHeading } from "@/components/portal/SubscriptionHeading";
import { redirect } from "next/navigation";
import { AccountNav } from "@/components/portal/AccountNav";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PaymentReturnSync } from "@/components/portal/PaymentReturnSync";
import { SubscriptionManager } from "@/components/portal/SubscriptionManager";
import { subscriptionHistoryOrder } from "@/contracts/subscription-records";
import { isLearnerPaymentRecord, paymentFeedback } from "@/contracts/order-management";
import { localeFrom } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { subscriptionReturnPath } from "@/lib/subscriptionOrdersPath";
import { currentProductUser } from "@/services/productAuth";
import { getSubscriptionOverview } from "@/services/productStore";
import { presentSubscriptionOrders } from "@/services/subscriptionPresentationService";

export default async function SubscriptionPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ orderId?: string | string[] }> }) {
  const locale = localeFrom((await params).locale);
  const { orderId } = await searchParams;
  const selected = typeof orderId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(orderId) ? orderId : undefined;
  const user = await currentProductUser();
  if (!user) {
    const returnTo = subscriptionReturnPath(locale, selected);
    redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
  }

  const started = performance.now();
  const overview = await getSubscriptionOverview(user.id);
  const selectedOrder = selected ? overview.orders.find(order => order.id === selected) : undefined;
  const paymentReturn = selectedOrder?.paymentMode === "stripe";
  if (paymentReturn) {
    console.info(JSON.stringify({ type: "payment.return_read", status: selectedOrder.status, durationMs: Math.round(performance.now() - started) }));
  }
  const review = overview.orders.find(order => paymentFeedback(order) === "review");
  const checking = paymentReturn && selectedOrder.status === "pending" ? selectedOrder : review;
  const orders = await presentSubscriptionOrders(overview.orders.filter(isLearnerPaymentRecord), paymentReturn);
  const messages = getMessages(locale);
  return <main className="portal-page portal-account-page subscription-design-page">
    <PortalHeader locale={locale} active="my-learning" signedIn displayName={user.nickname} avatarUrl={headerAvatar(user)} />
    <AccountNav locale={locale} copy={messages.account} />
    <section className="portal-section portal-section-first">
      <SubscriptionHeading locale={locale} />
      {checking && <PaymentReturnSync key={checking.id} orderId={checking.id} locale={locale} />}
      <SubscriptionManager initialSubscriptions={overview.subscriptions} initialOrders={orders.map(subscriptionHistoryOrder)} locale={locale} copy={{ ...messages.learning, title: messages.learning.subscription }} />
    </section>
    <PortalFooter locale={locale} />
  </main>;
}
