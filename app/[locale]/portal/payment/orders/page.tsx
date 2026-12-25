import { redirect } from "next/navigation";
import { PendingOrders } from "@/components/portal/PendingOrders";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { localeFrom } from "@/lib/i18n/config";
import { subscriptionOrdersPath } from "@/lib/subscriptionOrdersPath";
import { listManagedOrders } from "@/services/orderPaymentService";
import { currentProductUser } from "@/services/productAuth";

export default async function PaymentOrdersPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ orderId?: string | string[]; confirm?: string }> }) {
  const locale = localeFrom((await params).locale);
  const { orderId, confirm } = await searchParams;
  const selected = typeof orderId === "string" ? orderId : undefined;
  const confirmPayment = confirm === "1";
  const user = await currentProductUser();
  if (!user) redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(subscriptionOrdersPath(locale, selected, confirmPayment))}`);

  const orders = await listManagedOrders(user.id);
  const selectedOrder = selected ? orders.find(order => order.id === selected) : undefined;
  const paymentReturn = confirmPayment && selectedOrder && selectedOrder.kind !== "trial_activation";
  if (selectedOrder?.status === "paid" || selectedOrder?.status === "refunded") {
    const path = `/${locale}/account/my-learning/subscription`;
    redirect(paymentReturn ? `${path}?orderId=${encodeURIComponent(selectedOrder.id)}` : path);
  }

  const confirming = Boolean(paymentReturn && selectedOrder.status === "pending");
  return <main className="portal-page portal-page-narrow">
    <PortalHeader locale={locale} signedIn displayName={user.nickname} avatarUrl={user.avatarPath ? "/api/my-learning/avatar" : undefined} />
    <div className="portal-section portal-section-first">
      <PendingOrders key={`${selectedOrder?.id}-${confirming}`} initialOrders={orders} locale={locale} returnOrderId={selectedOrder?.id} confirmPayment={confirming} />
    </div>
    <PortalFooter locale={locale} />
  </main>;
}
