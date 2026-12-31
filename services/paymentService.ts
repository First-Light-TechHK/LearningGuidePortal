import { channel } from "node:diagnostics_channel";
import type { ProductUser, ProductOrder } from "./productStore";
import { createPendingDemoOrder, createPendingDemoTrialOrder, createPendingDemoTrialOrderFromQuote, createPreparedStripePurchaseOrder, createPendingStripeTrialOrderFromQuote, createPendingStripeUpgradeOrderFromQuote, createQuote, getQuoteForUser, prepareStripeCheckout } from "./productStore";
import { acceptCreatedCheckout, checkoutCreation, checkoutCreationHook, verifyReservedPurchase } from "./checkoutRecovery";
import { buildPurchaseRequest, createHostedCheckout, createHostedTrialCheckout, getStripe, sendPurchaseRequest } from "./stripeClient";
import type { ProductPlan } from "@/contracts/product";
import { matchingPriceSnapshots } from "./stripePrices";
import { confirmedPurchasePreview } from "@/contracts/subscription-confirmation";
import { priorBillingDestination } from "./priorBilling";
import { validateSubscriptionPrice } from "./stripePriceService";
import { PaymentError, type StripePriceSnapshot } from "@/contracts/payment";
import { appEnvironment, isProductionEnvironment, paymentMode, publicAppOrigin, runtimeConfiguration } from "./runtimeConfig";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { startStripeUpgradePayment } from "./stripeUpgradePayment";
import { assertCreditUpgradeQuoteCurrent, createCreditUpgradeCheckout } from "./stripeCreditUpgradePayment";
import { closeUpgradesAfterSecondCategory, manageOrderPayment, resolvePendingStripePayment } from "./orderPaymentService";
import type { HostedOrderReceipt } from "@/contracts/order-receipt";

const reservationTiming = channel("learningguide.payment.reserved");
export type CheckoutRequest = { quoteId?: string; planId?: string; courseId?: string; locale?: "en-GB" | "zh-CN"; resumeOnly?: boolean; recovery?: boolean; blockingOrderId?: string; consents?: { renewal?: boolean; terms?: boolean; refund?: boolean } };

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
    const result = await preparePayment(user, body, request, trial);
    // Purchase and trial endpoints serialize this response directly.
    const order = { ...result.order };
    delete order.checkoutCreation;
    delete order.checkoutStage;
    delete order.historicalResolution;
    delete order.closureIntent;
    delete order.reconciliation;
    return { ...result, order };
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
  const quoted = await getQuoteForUser(user.id, body.quoteId || "", undefined, Boolean(body.quoteId));
  if (!quoted || (trial ? quoted.quote.kind !== "trial" : quoted.quote.kind === "trial")) throw new PaymentError("quote_expired");
  const upgrade = quoted.quote.kind === "upgrade";
  if (upgrade) {
    if (mode === "stripe" && quoted.quote.upgradeCredit) {
      await closeUpgradesAfterSecondCategory(user.id);
      await assertCreditUpgradeQuoteCurrent(quoted);
      const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, quoted.upgradeOrder, locale);
      if (existing) return existing;
      if (quoted.upgradeOrder?.stripeCheckoutSessionId) await assertCreditUpgradeQuoteCurrent({ ...quoted, upgradeOrder: undefined });
      const pending = await createPendingStripeUpgradeOrderFromQuote(user.id, quoted.quote.id, quoted.upgradeOrder?.id);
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
  const fresh = !trial && quoted.quote.kind === "purchase" && !quoted.purchaseOrder && !quoted.quote.replacesQuoteId;
  const prior = await priorBillingDestination(user.id, quoted.plan, locale, fresh);
  if (prior) return prior;
  if (!trial) {
    const resumeOnly = !confirmedPurchasePreview(quoted.quote);
    const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, quoted.purchaseOrder, locale, resumeOnly, fresh);
    if (existing) return existing;
    if (resumeOnly) throw new PaymentError("quote_expired");
  }
  const checkoutInput = (order: ProductOrder, plan: ProductPlan) => {
    if (!order.price || !matchingPriceSnapshots(order.price, price)) throw new PaymentError("quote_expired");
    return { origin: order.checkoutOrigin!, locale: order.checkoutLocale!, userEmail: user.email, orderId: order.id, userId: user.id, quoteId: order.quoteId, planId: plan.id, courseId: plan.courseId, scopeType: plan.scope, scopeId: plan.scopeId || plan.category, planName: plan.name, amountMinor: price.amountMinor, currency: price.currency, termMonths: price.termMonths, price };
  };
  const purchase = trial ? undefined : await createPreparedStripePurchaseOrder(user.id, quoted.quote.id, origin, locale,
      quoted.purchaseOrder?.stripeCheckoutSessionId ? quoted.purchaseOrder.id : undefined, (order, plan, quote) => {
        const start = performance.now();
        const prepared = buildPurchaseRequest({ ...checkoutInput(order, plan), stripeEnvironment: order.stripeEnvironment });
        const creation = checkoutCreation(order, quote, prepared.request, prepared.idempotencyKey);
        return { creation, prepared: { ...prepared, buildMs: performance.now() - start, creation } };
      });
  if (purchase?.preparedRequest) {
    const { order, preparedRequest } = purchase;
    const session = await sendPurchaseRequest(preparedRequest, async (request, key) => {
      const start = performance.now();
      const onFailure = await verifyReservedPurchase(order, request, key);
      if (reservationTiming.hasSubscribers) {
        reservationTiming.publish({ buildMs: preparedRequest.buildMs, verifyMs: performance.now() - start });
      }
      return onFailure;
    });
    return acceptCreatedCheckout(order, session, preparedRequest.creation);
  }
  let pending = purchase ?? await createPendingStripeTrialOrderFromQuote(user.id, quoted.quote.id);
  let order = trial ? await prepareStripeCheckout(user.id, pending.order.id, origin, locale) : pending.order;
  if (order.status === "paid") return { order, checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(order.id)}` };
  if (order.stripeCheckoutSessionId) {
    if (!trial) {
      const existing = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, order, locale);
      if (existing) return existing;
      throw new PaymentError("quote_expired");
    }
    const samePrice = order.price && matchingPriceSnapshots(order.price, price);
    const review = await manageOrderPayment(user.id, order.id, samePrice ? "resume" : "cancel", {
      replaceUnlocked: true, replacementQuoteId: quoted.quote.id, closureReason: "price_changed",
    });
    if (review.checkoutUrl) return { order, checkoutUrl: review.checkoutUrl };
    if (review.order.status === "pending") throw new PaymentError("payment_pending", 409, undefined, order.id);
    if (review.order.status === "refunded") throw new PaymentError("quote_expired");
    // A paid trial wins the race. Otherwise reserve once more only after confirmed closure.
    pending = await createPendingStripeTrialOrderFromQuote(user.id, quoted.quote.id);
    order = await prepareStripeCheckout(user.id, pending.order.id, origin, locale);
    if (order.status === "paid") return { order, checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(order.id)}` };
    if (order.stripeCheckoutSessionId) throw new PaymentError("payment_pending", 409, undefined, order.id);
  }
  const input = checkoutInput(order, pending.plan);
  const beforeCreate = checkoutCreationHook(order);
  const session = trial ? await createHostedTrialCheckout({ ...input, beforeCreate })
    : await createHostedCheckout({ ...input, beforeCreate, stripeEnvironment: order.stripeEnvironment });
  return acceptCreatedCheckout(order, session);
}

export async function resumePendingPayment(user: ProductUser, body: CheckoutRequest, request: Request) {
  checkoutRequestOrigin(request);
  if (paymentMode() !== "stripe" || !runtimeConfiguration().payment.configured) throw new PaymentError("payment_unavailable", 503);
  const locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
  const recovery = body.resumeOnly === true && body.recovery === true;
  const recoveryId = recovery && typeof body.blockingOrderId === "string" ? body.blockingOrderId : undefined;
  const quoted = await getQuoteForUser(user.id, body.quoteId || "", recoveryId, Boolean(body.quoteId));
  if (!quoted) throw new PaymentError("quote_expired");
  const own = quoted.upgradeOrder || quoted.purchaseOrder || quoted.trialOrder;
  const settled = (id: string) => ({ checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(id)}` });
  if (recovery && own?.status === "paid") return settled(own.id);
  if (quoted.blocker?.status === "paid") return settled(quoted.blocker.id);

  // A trial or legacy Invoice can only be recovered from this exact, already submitted quote.
  const exactOnly = quoted.quote.kind === "trial" || Boolean(quoted.quote.upgradeProration);
  if (exactOnly && !recovery) throw new PaymentError("quote_expired");
  if (!exactOnly) {
    if (quoted.quote.upgradeCredit) await assertCreditUpgradeQuoteCurrent(quoted);
    else if (quoted.quote.kind === "purchase") {
      await verifySubscriptionCheckoutPrice(quoted.quote.price);
      const prior = await priorBillingDestination(user.id, quoted.plan, locale);
      if (prior) return { checkoutUrl: prior.checkoutUrl };
    }
    else throw new PaymentError("quote_expired");
    const result = await resolvePendingStripePayment(user.id, quoted.quote, quoted.plan, own, locale, true);
    if (result?.checkoutUrl || !recovery) return { checkoutUrl: result?.checkoutUrl ?? null };
  }

  // An empty resume result is ambiguous. Check the blocker without cancelling it or
  // using its URL for a different product. Never reserve an order on this path.
  const blocker = quoted.blocker || own;
  if (!blocker || blocker.paymentMode !== "stripe") return { checkoutUrl: null };
  const { order, checkoutUrl } = await manageOrderPayment(user.id, blocker.id, exactOnly ? "resume" : "check", { locale, resumeOnly: true });
  if (order.status === "paid") return settled(order.id);
  if (order.status === "failed" || order.status === "canceled") throw new PaymentError("quote_expired");
  if (exactOnly && checkoutUrl) return { checkoutUrl };
  if (order.state === "processing" || order.state === "synchronising" || order.feedback === "review") {
    throw new PaymentError("payment_pending", 409, undefined, order.id, true);
  }
  return { checkoutUrl: null };
}
