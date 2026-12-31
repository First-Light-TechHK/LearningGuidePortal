import { NextResponse } from "next/server";
import { currentProductUser } from "@/services/productAuth";
import { getSubscriptionOverview } from "@/services/productStore";
import { createCustomerPortalSession } from "@/services/stripeClient";
import { graceInvoicePayment } from "@/services/graceInvoicePayment";
import { paymentFailure } from "@/services/paymentHttp";
import { paymentMode, publicAppOrigin, runtimeConfiguration } from "@/services/runtimeConfig";

export async function POST(request: Request) {
  const user = await currentProductUser();
  if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
  if (paymentMode() !== "stripe") return NextResponse.json({ ok: false, error: "Billing is in demo mode." }, { status: 400 });
  if (!runtimeConfiguration().payment.configured) return NextResponse.json({ ok: false, error: "Stripe is not fully configured." }, { status: 503 });
  try {
    const body = await request.json() as { locale?: "en-GB" | "zh-CN"; subscriptionId?: string; action?: "manage" | "pay" };
    const locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
    if (body.action === "pay") {
      if (!body.subscriptionId) return NextResponse.json({ ok: false, code: "invalid_request" }, { status: 400 });
      try {
        return NextResponse.json({ ok: true, ...await graceInvoicePayment(user.id, body.subscriptionId) },
          { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) { return paymentFailure(error, locale); }
    }
    const subscription = (await getSubscriptionOverview(user.id)).subscriptions.find((item) => item.source === "purchase" && item.stripeCustomerId && (!body.subscriptionId || item.id === body.subscriptionId));
    if (!subscription?.stripeCustomerId) throw new Error("A Stripe customer is not available for this account yet.");
    const origin = publicAppOrigin(request);
    const url = await createCustomerPortalSession({ customerId: subscription.stripeCustomerId, returnUrl: `${origin}/${locale}/account/my-learning/subscription`, locale });
    return NextResponse.json({ ok: true, url });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Stripe customer portal could not be opened." }, { status: 400 });
  }
}
