import { redirect } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { subscriptionReturnPath } from "@/lib/subscriptionOrdersPath";

export default async function LegacyOrdersPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ orderId?: string | string[] }> }) {
  redirect(subscriptionReturnPath(localeFrom((await params).locale), (await searchParams).orderId));
}
