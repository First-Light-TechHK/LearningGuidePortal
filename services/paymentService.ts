import type { ProductUser, ProductOrder } from "./productStore";
import { attachStripeCheckoutSession, createPendingDemoOrder, createPendingDemoTrialOrder, createPendingDemoTrialOrderFromQuote, createPendingStripeOrder, createPendingStripeTrialOrderFromQuote, createPendingStripeUpgradeOrderFromQuote, createQuote, getQuoteForUser, prepareStripeCheckout } from "./productStore";
import { createHostedCheckout, createHostedTrialCheckout, getStripe } from "./stripeClient";
import { validateSubscriptionPrice } from "./stripePriceService";
import { PaymentError, type StripePriceSnapshot } from "@/contracts/payment";
import { appEnvironment, isProductionEnvironment, paymentMode, publicAppOrigin, runtimeConfiguration } from "./runtimeConfig";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { startStripeUpgradePayment } from "./stripeUpgradePayment";
import { assertCreditUpgradeQuoteCurrent, createCreditUpgradeCheckout } from "./stripeCreditUpgradePayment";
import { closeUpgradesAfterSecondCategory, resolvePendingStripePayment } from "./orderPaymentService";
import type { HostedOrderReceipt } from "@/contracts/order-receipt";

export type CheckoutRequest = { quoteId?: string; planId?: string; courseId?: string; locale?: "en-GB" | "zh-CN"; resumeOnly?: boolean; consents?: { renewal?: boolean; terms?: boolean; refund?: boolean } };

async function verifySubscriptionCheckoutPrice(price: StripePriceSnapshot | undefined) {
  if (!price) throw new PaymentError("quote_expired");
  // The Quote pins a specific Price even if its lookup key has moved.
  const remote = await getStripe().prices.retrieve(price.stripePriceId);
  validateSubscriptionPrice(remote, price.termMonths, price.billingPeriod);
  if (remote.id !== price.stripePriceId || remote.unit_amount !== price.amountMinor || remote.currency !== price.currency) throw new PaymentError("quote_expired");
  return price;
}

// Resolve only identities recorded on the authenticated user's paid Order.
export async function stripeOrderReceipt(order: Pick<ProductOrder, "id" | "userId" | "status" | "kind" | "paymentMode" | "amountMinor" | "currency" | "stripeInvoiceId" | "stripePaymentIntentId" | "stripeCheckoutSessionId" | "stripeSubscriptionId">, options?: { includeRefunded: boolean }): Promise<HostedOrderReceipt | null> {
  if ((order.status !== "paid" && !(options?.includeRefunded && order.status === "refunded")) || order.kind === "trial_activation" || order.paymentMode !== "stripe") return null;
  const stripe = getStripe();
  const hostedReceipt = (url: string | null | undefined, kind: HostedOrderReceipt["kind"]): HostedOrderReceipt | null => {
    if (!url) return null;
    try {
      const target = new URL(url);
      const origin = kind === "invoice" ? "https://invoice.stripe.com" : "https://pay.stripe.com";
      return target.origin === origin && !target.username && !target.password ? { kind, url } : null;
    } catch { return null; }
  };
  const matchesOrder = (metadata?: Record<string, string> | null) =>
    (!metadata?.orderId || metadata.orderId === order.id) && (!metadata?.userId || metadata.userId === order.userId);
  const invoiceReceipt = (invoice: import("stripe").Stripe.Invoice) => {
    const subscriptionId = invoiceSubscription(invoice);
    if (invoice.status !== "paid" || invoice.currency !== order.currency || invoice.amount_paid !== order.amountMinor
      || order.stripeSubscriptionId && subscriptionId !== order.stripeSubscriptionId
      || !matchesOrder(invoice.metadata)) return null;
    return hostedReceipt(invoice.hosted_invoice_url, "invoice");
  };
  if (order.stripeInvoiceId) {
    const invoice = await stripe.invoices.retrieve(order.stripeInvoiceId);
    return invoice.id === order.stripeInvoiceId ? invoiceReceipt(invoice) : null;
  }
  let paymentIntentId = order.stripePaymentIntentId;
  // Subscription Checkout sessions have an Invoice, and normally no direct
  // PaymentIntent. Older orders kept only the session identity.
  if (!order.stripeInvoiceId && !paymentIntentId && order.stripeCheckoutSessionId) {
    const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId);
    const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    if (session.id !== order.stripeCheckoutSessionId || session.status !== "complete" || session.payment_status !== "paid"
      || session.amount_total !== order.amountMinor || session.currency !== order.currency
      || order.stripeSubscriptionId && subscriptionId !== order.stripeSubscriptionId
      || !matchesOrder(session.metadata)) return null;
    if (session.invoice) {
      const invoice = typeof session.invoice === "string" ? await stripe.invoices.retrieve(session.invoice) : session.invoice;
      return invoice.id === stripeIdentity(session.invoice) ? invoiceReceipt(invoice) : null;
    }
    paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  }
  if (!paymentIntentId) return null;
  const payment = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  if (payment.id !== paymentIntentId || payment.status !== "succeeded" || payment.amount_received !== order.amountMinor || payment.currency !== order.currency || !matchesOrder(payment.metadata) || !payment.latest_charge) return null;
  const charge = typeof payment.latest_charge === "string" ? await stripe.charges.retrieve(payment.latest_charge) : payment.latest_charge;
  if (typeof payment.latest_charge === "string" && charge.id !== payment.latest_charge) return null;
  const parentPaymentId = stripeIdentity(charge.payment_intent);
  if (parentPaymentId && parentPaymentId !== payment.id || !matchesOrder(charge.metadata)) return null;
  return charge.paid && (options?.includeRefunded || !charge.refunded) && charge.amount === order.amountMinor && charge.currency === order.currency ? hostedReceipt(charge.receipt_url, "charge") : null;
}

// Both HTTPS hosts serve the DEV Portal (see dev-deploy.yml). Keep this
// allowlist specific to that deployment, rather than trusting proxy headers
// or treating arbitrary www/apex names as interchangeable.
const devCheckoutOrigins = ["https://www.ilovelearningguide.com", "https://ilovelearningguide.com"];

export function checkoutRequestOrigin(request: Request) {
  const configured = publicAppOrigin(request);
  const supplied = request.headers.get("origin");
  // Resolve public origins before loopback: a container's internal request URL
  // may be localhost even when the browser is on the configured HTTPS site.
  if (supplied === configured) return configured;
  if (appEnvironment() === "DEV" && devCheckoutOrigins.includes(configured) && supplied && devCheckoutOrigins.includes(supplied)) return supplied;
  const target = new URL(request.url);
  // Local Next.js may run on another port or loopback alias. Only accept
  // the actual request origin; never trust forwarded hosts or arbitrary Origin.
  const local = appEnvironment() === "DEV" && target.protocol === "http:"
    && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (local && supplied === target.origin) return target.origin;
  // Next's Node adapter can use localhost internally for a 127.0.0.1 request.
  // Accept only the actual loopback Host and port, never a forwarded host.
  if (local && supplied) {
    try {
      const actual = new URL(supplied);
      if (actual.origin === supplied && actual.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(actual.hostname)
        && actual.port === target.port && request.headers.get("host") === actual.host) return actual.origin;
    } catch { /* Invalid origins remain denied. */ }
  }
  throw new PaymentError("origin_mismatch", 403);
}

export async function startPayment(user: ProductUser, body: CheckoutRequest, request: Request, trial = false) {
  const started = performance.now();
  try {
    return await preparePayment(user, body, request, trial);
  } finally {
    console.info(JSON.stringify({ type: "payment.checkout_prepare", durationMs: Math.round(performance.now() - started) }));
  }
}

async function preparePayment(user: ProductUser, body: CheckoutRequest, request: Request, trial: boolean) {
  const mode = paymentMode();
  if (!["demo", "stripe"].includes(mode) || (isProductionEnvironment() && mode !== "stripe")) throw new PaymentError("payment_unavailable", 503);
  if (mode === "stripe" && !runtimeConfiguration().payment.configured) throw new PaymentError("payment_unavailable", 503);
  const origin = checkoutRequestOrigin(request);
  if (body.consents?.renewal !== true || body.consents.terms !== true || body.consents.refund !== true) throw new PaymentError("consent_required");
  const locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
  if (trial && !body.quoteId) {
    if (mode === "demo") {
      const pending = await createPendingDemoTrialOrder(user.id, body.planId || "", body.courseId);
      return { order: pending.order, checkoutUrl: `/${locale}/portal/payment/checkout?orderId=${encodeURIComponent(pending.order.id)}` };
    }
    body = { ...body, quoteId: (await createQuote(user.id, body.planId || "", "trial")).quote.id };
  }
  const quoted = await getQuoteForUser(user.id, body.quoteId || "");
  if (!quoted || (trial ? quoted.quote.kind !== "trial" : quoted.quote.kind === "trial")) throw new PaymentError("quote_expired");
  const upgrade = quoted.quote.kind === "upgrade";
  if (upgrade) {
    if (mode === "stripe" && quoted.quote.upgradeCredit) {
      await closeUpgradesAfterSecondCategory(user.id);
      await assertCreditUpgradeQuoteCurrent(quoted);
      const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, quoted.upgradeOrder, locale);
      if (existing) return existing;
      const pending = await createPendingStripeUpgradeOrderFromQuote(user.id, quoted.quote.id);
      const order = await prepareStripeCheckout(user.id, pending.order.id, origin, locale);
      if (order.status === "paid" || order.stripeCheckoutSessionId) {
        const current = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, order, locale);
        if (current) return current;
        throw new PaymentError("quote_expired");
      }
      return createCreditUpgradeCheckout(order);
    }
    if (mode !== "stripe" || !quoted.quote.upgradeProration) throw new PaymentError("quote_expired");
    return startStripeUpgradePayment(user.id, quoted, origin, locale);
  }
  if (mode === "demo") {
    const pending = trial ? await createPendingDemoTrialOrderFromQuote(user.id, quoted.quote.id)
      : await createPendingDemoOrder(user.id, quoted.quote.id);
    return { order: pending.order, checkoutUrl: `/${locale}/portal/payment/checkout?orderId=${encodeURIComponent(pending.order.id)}` };
  }
  const price = await verifySubscriptionCheckoutPrice(quoted.quote.price);
  if (!trial) {
    const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, quoted.purchaseOrder, locale);
    if (existing) return existing;
  }
  const pending = trial ? await createPendingStripeTrialOrderFromQuote(user.id, quoted.quote.id)
    : await createPendingStripeOrder(user.id, quoted.quote.id);
  const order = await prepareStripeCheckout(user.id, pending.order.id, origin, locale);
  if (order.status === "paid") return { order, checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(order.id)}` };
  if (order.stripeCheckoutSessionId) {
    if (!trial) {
      const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, order, locale);
      if (existing) return existing;
      throw new PaymentError("quote_expired");
    }
    const session = await getStripe().checkout.sessions.retrieve(order.stripeCheckoutSessionId);
    if (session.status === "expired") throw new PaymentError("quote_expired");
    if (session.status === "complete") return { order, checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(order.id)}` };
    if (session.url) return { order, checkoutUrl: session.url };
  }
  const input = { origin: order.checkoutOrigin!, locale: order.checkoutLocale!, userEmail: user.email, orderId: order.id, userId: user.id, quoteId: order.quoteId, planId: pending.plan.id, courseId: pending.plan.courseId, scopeType: pending.plan.scope, scopeId: pending.plan.scopeId || pending.plan.category, planName: pending.plan.name, amountMinor: price.amountMinor, currency: price.currency, termMonths: price.termMonths, price };
  const session = trial ? await createHostedTrialCheckout(input) : await createHostedCheckout({ ...input, stripeEnvironment: order.stripeEnvironment });
  await attachStripeCheckoutSession(user.id, order.id, session.id);
  return { order: { ...order, stripeCheckoutSessionId: session.id }, checkoutUrl: session.url };
}

export async function resumePendingPayment(user: ProductUser, body: CheckoutRequest, request: Request) {
  checkoutRequestOrigin(request);
  if (paymentMode() !== "stripe" || !runtimeConfiguration().payment.configured) throw new PaymentError("payment_unavailable", 503);
  const quoted = await getQuoteForUser(user.id, body.quoteId || "");
  if (!quoted || (quoted.quote.kind !== "purchase" && !quoted.quote.upgradeCredit)) throw new PaymentError("quote_expired");
  if (quoted.quote.upgradeCredit) await assertCreditUpgradeQuoteCurrent(quoted);
  else await verifySubscriptionCheckoutPrice(quoted.quote.price);
  const result = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, quoted.upgradeOrder || quoted.purchaseOrder, body.locale === "zh-CN" ? "zh-CN" : "en-GB", true);
  return { checkoutUrl: result?.checkoutUrl ?? null };
}
