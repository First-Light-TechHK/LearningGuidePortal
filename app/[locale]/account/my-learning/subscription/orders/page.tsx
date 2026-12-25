import { redirect } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { subscriptionOrdersPath } from "@/lib/subscriptionOrdersPath";

export default async function LegacySubscriptionOrdersPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ orderId?: string | string[]; confirm?: string }> }) {
  const locale = localeFrom((await params).locale);
  const { orderId, confirm } = await searchParams;
  redirect(subscriptionOrdersPath(locale, typeof orderId === "string" ? orderId : undefined, confirm === "1"));
}
