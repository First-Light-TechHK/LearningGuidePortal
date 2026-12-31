import { expect, test } from "playwright/test";
import { purchasePreview } from "../helpers/purchasePreview";
import "./helpers/preload-native-modules";
import Stripe from "stripe";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { createRequire } from "node:module";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { build, stop } from "esbuild";
import { paymentFailure } from "../../services/paymentHttp";
import { subscriptionPrices } from "../../contracts/payment";
import * as productStore from "../../services/productStore";
import { checkoutCreationHook, verifyReservedPurchase } from "../../services/checkoutRecovery";
import * as paymentService from "../../services/paymentService";
import * as stripePriceService from "../../services/stripePriceService";
import { getStripe } from "../../services/stripeClient";
import { presentSubscriptionOrders } from "../../services/subscriptionPresentationService";
import { hydrateOrmFromSql } from "../../services/ormRuntime";
import * as paymentWebhook from "../../app/api/payment/webhook/route";
import * as orderPayments from "../../services/orderPaymentService";
import * as orderHttp from "../../services/orderManagementHttp";
import * as orderContract from "../../contracts/order-management";
import { actOnOperatorOrder } from "../../services/operatorOrderService";
import { retryUpgradeCancellations } from "../../services/stripeCreditUpgradePayment";
import { runRenewalReminderJob } from "../../services/notifications/scheduler";

test.describe.configure({ mode: "serial" });
let store: typeof import("../../services/productStore");
let payment: typeof import("../../services/paymentService");
let prices: typeof import("../../services/stripePriceService");
let webhook: typeof import("../../app/api/payment/webhook/route");
let stripe: Stripe;
let directory: string;
const cwd = process.cwd();
const environment = { ...process.env };
const catalog = new Map<string, Stripe.Price>();
const sessions = new Map<string, Stripe.Checkout.Session>();
const subscriptions = new Map<string, Stripe.Subscription>();
const invoices = new Map<string, Stripe.Invoice>();
const requests: Array<{ input: Stripe.Checkout.SessionCreateParams; options?: Stripe.RequestOptions }> = [];
const previews: Stripe.InvoiceCreatePreviewParams[] = [];
const updates: Array<{ input: Stripe.SubscriptionUpdateParams; options?: Stripe.RequestOptions }> = [];
const updateInvoices = new Map<string, Stripe.Invoice>();
let upgradePaymentPending = false, upgradePreviewAmount = 3586, loseUpgradeResponse = false;
let webhookBeforeUpgradeResponse = false;
const secret = "whsec_fake_payment_test_only";

test.beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "learning-guide-payment-"));
  process.chdir(directory);
  Object.assign(process.env, { STORAGE_BACKEND: "local", APP_ENV: "DEV", PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only", STRIPE_WEBHOOK_SECRET: secret, NEXT_PUBLIC_APP_URL: "https://payment.example.test" });
  for (const mapping of subscriptionPrices) {
    process.env[mapping.env] = mapping.id;
    catalog.set(mapping.id, { id: "price_" + mapping.id, active: true, livemode: false, lookup_key: mapping.id, type: "recurring", currency: "usd", unit_amount: mapping.scope === "everything" ? mapping.termMonths === 6 ? 9900 : 19800 : mapping.termMonths === 6 ? 3900 : 7800,
      billing_scheme: "per_unit", transform_quantity: null, recurring: { interval: mapping.termMonths === 6 ? "month" : "year", interval_count: mapping.termMonths === 6 ? 6 : 1, usage_type: "licensed" } } as Stripe.Price);
  }
  // These fixtures continue exercising already-issued proration upgrades. New credit upgrades are tested separately below.
  store = { ...productStore, createUpgradeQuote: async (...args) => ({ ...await productStore.createProrationUpgradeQuote(...args), resumePending: false }) };
  for (const [months,key,env] of [[6,"lg_upgrade_60","STRIPE_PRICE_UPGRADE_SIX_MONTHS"],[12,"lg_upgrade_120","STRIPE_PRICE_UPGRADE_ONE_YEAR"]] as const) {
    process.env[env]=key;
    catalog.set(key,{id:"price_"+key,active:true,lookup_key:key,type:"one_time",currency:"usd",unit_amount:months===6?6000:12000,billing_scheme:"per_unit",transform_quantity:null,recurring:null,livemode:false} as Stripe.Price);
  }
  payment = paymentService;
  prices = stripePriceService;
  webhook = paymentWebhook;
  stripe = getStripe();
  stripe.prices.list = (async (input: { lookup_keys: string[] }) => ({ data: input.lookup_keys.map(key => catalog.get(key)).filter(Boolean) })) as typeof stripe.prices.list;
  stripe.prices.retrieve = (async (id: string) => [...catalog.values()].find(item => item.id === id)) as typeof stripe.prices.retrieve;
  stripe.checkout.sessions.create = (async (input: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) => {
    const checkoutOrigin = test.info().title.startsWith("DEV checkout") ? "http://127.0.0.1:3011" : "https://payment.example.test";
    const locale = input.locale === "zh" ? "zh-CN" : "en-GB";
    expect(input.success_url).toBe(`${checkoutOrigin}/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(String(input.metadata?.orderId))}`);
    requests.push({ input, options });
    const id = "cs_" + options?.idempotencyKey;
    const line = [...catalog.values()].find(price => price.id === input.line_items?.[0].price);
    const coupon = input.discounts?.[0]?.coupon;
    const discount = coupon === "coupon39" ? 3900 : coupon === "coupon78" ? 7800 : 0;
    const amount = input.metadata?.kind === "trial_activation" ? 0 : line?.unit_amount ?? 0;
    const currency = input.currency ?? (line?.currency_options?.cny ? "cny" : line?.currency);
    const created = Math.floor(Date.now() / 1000);
    if (!sessions.has(id)) sessions.set(id, { id, url: "https://checkout.stripe.com/" + id, status: "open", payment_status: "unpaid", mode: input.mode, metadata: input.metadata, currency, adaptive_pricing: input.adaptive_pricing,
      created, expires_at: created + 86400, client_reference_id: input.client_reference_id,
      customer: input.customer, amount_subtotal: amount, amount_total: amount - discount, total_details: { amount_discount: discount, amount_tax: 0, amount_shipping: 0 },
      discounts: coupon ? [{ coupon, promotion_code: null }] : [], line_items: { has_more: false, data: [{ quantity: 1, price: line }] }
    } as unknown as Stripe.Checkout.Session);
    return sessions.get(id);
  }) as typeof stripe.checkout.sessions.create;
  stripe.checkout.sessions.retrieve = (async (id: string) => sessions.get(id)) as typeof stripe.checkout.sessions.retrieve;
  stripe.checkout.sessions.expire = (async (id: string) => {
    const session = sessions.get(id)!;
    if (session.status !== "open") throw new Error("Session is no longer open.");
    session.status = "expired"; return session;
  }) as typeof stripe.checkout.sessions.expire;
  stripe.checkout.sessions.list = (async (input: Stripe.Checkout.SessionListParams) => {
    if (input.subscription) return { data: [...sessions.values()].filter(item =>
      (typeof item.subscription === "string" ? item.subscription : item.subscription?.id) === input.subscription).slice(0, 1), has_more: false };
    const range = input.created;
    if (typeof range !== "object" || !range.gte || !range.lte) throw new Error("Expected bounded lookup");
    const candidates = [...sessions.values()].filter(item => item.created >= range.gte! && item.created <= range.lte!);
    const start = input.starting_after ? candidates.findIndex(item => item.id === input.starting_after) + 1 : 0;
    const end = start + (input.limit || 10);
    return { data: candidates.slice(start, end), has_more: end < candidates.length };
  }) as typeof stripe.checkout.sessions.list;
  stripe.subscriptions.retrieve = (async (id: string) => subscriptions.get(id)) as typeof stripe.subscriptions.retrieve;
  stripe.invoices.createPreview = (async (input: Stripe.InvoiceCreatePreviewParams) => {
    if (!input.subscription) {
      const price = [...catalog.values()].find(p => p.id === input.subscription_details?.items?.[0].price);
      if (!price?.unit_amount) throw new Error("Unknown purchase price");
      return purchasePreview(price.id, price.unit_amount);
    }
    previews.push(input);
    const sub = subscriptions.get(input.subscription!)!, item = sub.items.data[0], start = input.subscription_details!.proration_date!;
    return { id: "upcoming", currency: "usd", amount_due: upgradePreviewAmount, total: upgradePreviewAmount, lines: { has_more: false, data: [-1200, upgradePreviewAmount + 1200].map(amount => ({ amount, parent: { subscription_item_details: { proration: true, subscription_item: item.id } }, period: { start, end: item.current_period_end } })) } };
  }) as typeof stripe.invoices.createPreview;
  stripe.subscriptions.update = (async (id: string, input: Stripe.SubscriptionUpdateParams, options?: Stripe.RequestOptions) => {
    const subscription = subscriptions.get(id)!;
    if (input.payment_behavior === "pending_if_incomplete") {
      updates.push({ input, options });
      const key = options!.idempotencyKey!;
      let invoice = updateInvoices.get(key);
      if (!invoice) {
        const preview = await stripe.invoices.createPreview({ subscription: id, subscription_details: { proration_date: input.proration_date } });
        invoice = { ...preview, id: "in_upgrade_" + key, customer: subscription.customer, parent: { subscription_details: { subscription: id } }, created: Math.floor(Date.now() / 1000), status: upgradePaymentPending ? "open" : "paid", billing_reason: "subscription_update", amount_paid: upgradePaymentPending ? 0 : upgradePreviewAmount, hosted_invoice_url: "https://invoice.stripe.test/" + key } as unknown as Stripe.Invoice;
        invoices.set(invoice.id, invoice); updateInvoices.set(key, invoice);
        subscription.pending_update = upgradePaymentPending ? { expires_at: Math.floor(Date.now() / 1000) + 86400 } as Stripe.Subscription.PendingUpdate : null;
        if (!upgradePaymentPending) subscription.items.data[0].price = [...catalog.values()].find(item => item.id === input.items?.[0].price)!;
        subscription.latest_invoice = invoice;
      }
      if (webhookBeforeUpgradeResponse) {
        webhookBeforeUpgradeResponse = false;
        expect((await send("invoice.paid", "evt_before_response_" + invoice.id, invoice.id)).status).toBe(200);
      }
      if (loseUpgradeResponse) { loseUpgradeResponse = false; throw new Error("Stripe response lost after update"); }
      return subscription;
    }
    subscription.items.data[0].price = [...catalog.values()].find(item => item.id === input.items?.[0].price)!;
    return subscription;
  }) as typeof stripe.subscriptions.update;
  stripe.invoices.retrieve = (async (id: string) => invoices.get(id)) as typeof stripe.invoices.retrieve;
  stripe.invoices.voidInvoice = (async (id: string) => {
    const invoice = invoices.get(id)!;
    if (invoice.status !== "open") throw new Error("Invoice is no longer open.");
    invoice.status = "void";
    const subscriptionId = typeof invoice.parent?.subscription_details?.subscription === "string" ? invoice.parent.subscription_details.subscription : invoice.parent?.subscription_details?.subscription?.id;
    if (subscriptionId) subscriptions.get(subscriptionId)!.pending_update = null;
    return invoice;
  }) as typeof stripe.invoices.voidInvoice;
  stripe.invoicePayments.list = (async ({ invoice: id }: { invoice: string }) => {
    const invoice = invoices.get(id);
    return { has_more: false, data: invoice?.status === "paid" && invoice.billing_reason === "subscription_cycle" ? [{
      id: "ip_" + id, invoice: id, status: "paid", currency: invoice.currency, amount_paid: invoice.amount_paid,
      payment: { type: "payment_intent", payment_intent: "pi_" + id },
    }] : [] };
  }) as unknown as typeof stripe.invoicePayments.list;
});

test.afterAll(async () => {
  stop();
  process.chdir(cwd); process.env = environment;
  if (directory && path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
});

async function user() { return store.getOrCreateSocialUser({ provider: "wechat", providerSubject: "payment:" + Math.random() }); }
const consent = { renewal: true, terms: true, refund: true };
const request = () => new Request("https://payment.example.test/api/purchase/checkout", { method: "POST", headers: { origin: "https://payment.example.test" } });
async function checkout(planId = "everything-pc-6", trial = false) {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, planId, trial ? "trial" : "purchase");
  const result = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request(), trial);
  return { buyer, quote, ...result };
}
function paidSession(order: Awaited<ReturnType<typeof checkout>>["order"], trial = false, bounds?: { start: number; end: number }) {
  const start = bounds?.start ?? Math.floor(Date.now() / 1000);
  const termEnd = new Date(start * 1000);
  const recurring = [...catalog.values()].find(price => price.id === order.price!.stripePriceId)!.recurring!;
  if (recurring.interval === "day" || recurring.interval === "week") termEnd.setUTCDate(termEnd.getUTCDate() + recurring.interval_count * (recurring.interval === "week" ? 7 : 1));
  else termEnd.setUTCMonth(termEnd.getUTCMonth() + recurring.interval_count * (recurring.interval === "year" ? 12 : 1));
  const end = bounds?.end ?? (trial ? start + 3 * 86400 : Math.floor(termEnd.getTime() / 1000));
  const subscription = { id: "sub_" + order.id, metadata: { app: "learning_guide", orderId: order.id }, customer: "cus_" + order.userId, status: trial ? "trialing" : "active", cancel_at_period_end: false, trial_end: trial ? end : null, billing_cycle_anchor: start, collection_method: "charge_automatically", latest_invoice: { id: "in_source_" + order.id, status: "paid" },
    items: { data: [{ id: "si_" + order.id, quantity: 1, current_period_start: start, current_period_end: end, price: [...catalog.values()].find(item => item.id === order.price!.stripePriceId) }] } } as unknown as Stripe.Subscription;
  subscriptions.set(subscription.id, subscription);
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  Object.assign(session, { status: "complete", payment_status: trial ? "no_payment_required" : "paid", amount_total: order.amountMinor, subscription, customer: subscription.customer,
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: order.price!.stripePriceId } }] } });
  return { session, subscription, start, end };
}
async function send(type: string, id: string, objectId: string, signature?: string) {
  const payload = JSON.stringify({ id, type, data: { object: { id: objectId } } });
  const header = signature || stripe.webhooks.generateTestHeaderString({ payload, secret });
  return webhook.POST(new Request("https://payment.example.test/api/payment/webhook", { method: "POST", headers: { "stripe-signature": header }, body: payload }));
}

const chinese = "chinese-humanities-pc-6";
const chineseKey = "STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS";
function recurringPrice(plan: string, key: string, interval: Stripe.Price.Recurring.Interval, count: number) {
  const original = catalog.get(plan)!;
  const price = { ...original, lookup_key: key, id: "price_" + key, livemode: false,
    recurring: { ...original.recurring!, interval, interval_count: count } };
  catalog.set(key, price);
  return price;
}

test("T03 T09 T10 T31: the Stripe Price alone selects a 31-day term despite a misleading lookup key", async () => {
  const price = recurringPrice(chinese, "six_months", "day", 31);
  process.env[chineseKey] = price.lookup_key;
  try {
    const { order, quote, buyer } = await checkout(chinese);
    const period = { interval: "day", intervalCount: 31 };
    expect(quote.price).toMatchObject({ billingPeriod: period, termMonths: 6, stripePriceId: price.id });
    expect(order.price).toEqual(quote.price);
    expect(quote.planSnapshot?.aiPoints).toBe(500);
    const start = Date.parse("2028-01-31T06:00:00Z") / 1000;
    const end = Date.parse("2028-03-02T06:00:00Z") / 1000;
    expect(quote.stripeSubscriptionPreview?.periodEnd).toBe(1807574400);
    expect(quote.stripeSubscriptionPreview?.periodEnd).not.toBe(end);
    const { session } = paidSession(order, false, { start, end });
    expect((await send("checkout.session.completed", "evt_leap", session.id)).status).toBe(200);
    const data = await store.readProductData();
    const validTo = new Date(end * 1000).toISOString();
    expect(data.subscriptions.find(s => s.userId === buyer.id)).toMatchObject({ validTo, validFrom: new Date(start * 1000).toISOString() });
    expect(data.orders.find(o => o.id === order.id)).toMatchObject({ servicePeriodEnd: validTo, price: { billingPeriod: period } });
    expect(data.entitlements.find(e => e.sourceOrderId === order.id)).toMatchObject({ validTo });
  } finally { process.env[chineseKey] = chinese; }
});

function cycleInvoice(order: Awaited<ReturnType<typeof checkout>>["order"], remote: Stripe.Subscription, start: number, end: number, paid = true) {
  const invoice = { id: "in_" + remote.id + "_" + start, customer: remote.customer, parent: { subscription_details: { subscription: remote.id } },
    currency: "usd", amount_paid: paid ? order.amountMinor : 0, amount_due: order.amountMinor, status: paid ? "paid" : "open",
    billing_reason: "subscription_cycle", lines: { has_more: false, data: [{ period: { start, end },
      pricing: { price_details: { price: order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(invoice.id, invoice);
  remote.status = paid ? "active" : "past_due";
  remote.latest_invoice = invoice;
  Object.assign(remote.items.data[0], { current_period_start: start, current_period_end: end });
  return invoice;
}

test("T33 T48 T49 T50 T51: a paid daily invoice replaces grace, then another renewal survives a late invoice", async () => {
  const price = recurringPrice(chinese, "Orange", "day", 1);
  process.env[chineseKey] = price.lookup_key;
  try {
    const { order, buyer } = await checkout(chinese);
    const { session, subscription, end, start } = paidSession(order);
    expect(end - start).toBe(86400);
    expect((await send("checkout.session.completed", "evt_daily", session.id)).status).toBe(200);
    const initial = await store.readProductData();
    const firstEnd = new Date(end * 1000).toISOString();
    expect(initial.orders.find(o => o.id === order.id)?.servicePeriodEnd).toBe(firstEnd);
    expect(initial.subscriptions.find(s => s.userId === buyer.id)?.validTo).toBe(firstEnd);
    expect(initial.entitlements.find(e => e.sourceOrderId === order.id)?.validTo).toBe(firstEnd);
    const invoice = cycleInvoice(order, subscription, end, end + 86400, false);
    const read = async () => {
      const data = await store.readProductData();
      return { sub: data.subscriptions.find(s => s.userId === buyer.id), grant: data.entitlements.find(e => e.userId === buyer.id),
        renewal: data.orders.filter(o => o.stripeInvoiceId === invoice.id) };
    };
    for (const id of ["evt_daily_fail", "evt_daily_retry"]) {
      expect((await send("invoice.payment_failed", id, invoice.id)).status).toBe(200);
      expect((await read()).sub).toMatchObject({ state: "grace", validTo: new Date((end + 3 * 86400) * 1000).toISOString() });
    }
    const [failed] = (await read()).renewal;
    expect(failed.status).toBe("failed");
    expect((await read()).sub?.stripeGraceInvoiceId).toBe(invoice.id);
    expect((await store.getSubscriptionOverview(buyer.id)).subscriptions[0]).not.toHaveProperty("stripeGraceInvoiceId");
    const other = { ...invoice, id: "in_unrelated_debt" };
    invoices.set(other.id, other);
    expect((await send("invoice.payment_failed", "evt_other_debt", other.id)).status).toBe(200);
    Object.assign(other, { status: "paid", amount_paid: order.amountMinor });
    subscription.status = "active";
    expect((await send("invoice.paid", "evt_other_settled", other.id)).status).toBe(200);
    expect((await read()).sub).toMatchObject({ state: "grace", stripeGraceInvoiceId: invoice.id });
    cycleInvoice(order, subscription, end, end + 172800);
    expect((await send("invoice.paid", "evt_daily_paid", invoice.id)).ok).toBe(false);
    expect((await read()).renewal[0].status).toBe("failed");
    cycleInvoice(order, subscription, end, end + 86400);
    expect((await send("invoice.paid", "evt_daily_paid", invoice.id)).status).toBe(200);
    const recovered = await read();
    expect(recovered.renewal).toMatchObject([{ id: failed.id, status: "paid" }]);
    const validTo = new Date((end + 86400) * 1000).toISOString();
    expect(recovered.sub).toMatchObject({ state: "active", validTo, graceEndsAt: null });
    expect(recovered.sub?.stripeGraceInvoiceId).toBeUndefined();
    expect(recovered.grant).toMatchObject({ sourceOrderId: failed.id, validTo });
    expect(recovered.renewal[0].price).toEqual(order.price);
    const next = cycleInvoice(order, subscription, end + 86400, end + 172800);
    const line = next.lines.data[0];
    next.lines.data = [{ ...line, pricing: null }];
    expect((await send("invoice.paid", "evt_daily_second", next.id)).ok).toBe(false);
    next.lines.data = [line, line];
    expect((await send("invoice.paid", "evt_daily_second", next.id)).ok).toBe(false);
    next.lines.data = [line];
    expect((await read()).sub?.validTo).toBe(validTo);
    expect((await send("invoice.paid", "evt_daily_second", next.id)).status).toBe(200);
    expect((await send("invoice.paid", "evt_daily_first_late", invoice.id)).status).toBe(200);
    expect((await read()).sub?.validTo).toBe(new Date((end + 172800) * 1000).toISOString());
  } finally { process.env[chineseKey] = chinese; }
});

test("signed refund callbacks synchronise only successful full refunds and retry safely", async () => {
  const result = await checkout();
  const { session } = paidSession(result.order);
  session.payment_intent = "pi_refund_regression";
  expect((await send("checkout.session.completed", "evt_refund_paid", session.id)).status).toBe(200);
  const previousCharge = stripe.charges.retrieve, previousList = stripe.refunds.list, previousRefund = stripe.refunds.retrieve, previousCreate = stripe.refunds.create;
  const charge = { id: "ch_refund_regression", amount: result.order.amountMinor, currency: "usd", payment_intent: session.payment_intent, livemode: false };
  let refunds = [{ id: "re_partial", charge: charge.id, amount: 100, currency: "usd", status: "succeeded" },
    { id: "re_remaining", charge: charge.id, amount: result.order.amountMinor - 100, currency: "usd", status: "pending" }];
  stripe.charges.retrieve = (async () => charge) as unknown as typeof stripe.charges.retrieve;
  stripe.refunds.list = (async (input: { starting_after?: string }) => ({ data: input.starting_after ? refunds.slice(1) : refunds.slice(0, 1), has_more: !input.starting_after && refunds.length > 1 })) as unknown as typeof stripe.refunds.list;
  stripe.refunds.retrieve = (async () => refunds[1]) as unknown as typeof stripe.refunds.retrieve;
  try {
    const requests: Stripe.RefundCreateParams[] = [];
    stripe.refunds.create = (async (input: Stripe.RefundCreateParams) => {
      requests.push(input);
      return { id: "re_pending_operator", status: "pending" };
    }) as unknown as typeof stripe.refunds.create;
    const pending = await actOnOperatorOrder({ ...result.buyer, role: "operator", status: "active" }, { orderId: result.order.id, action: "refund" });
    expect(requests).toEqual([{ payment_intent: session.payment_intent, metadata: { app: "learning_guide", orderId: result.order.id, environment: "LOCAL" } }]);
    expect(pending.order?.status).toBe("paid");
    expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(true);
    expect((await send("charge.refunded", "evt_refund_invalid_signature", charge.id, "invalid")).status).toBe(400);
    expect((await send("charge.refunded", "evt_refund_partial", charge.id)).status).toBe(200);
    expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.status).toBe("paid");
    expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.refundedAmountMinor).toBe(100);
    expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(true);
    refunds[1].status = "failed";
    expect((await send("refund.failed", "evt_refund_failed", refunds[1].id)).status).toBe(200);
    expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(true);
    refunds[1].status = "succeeded";
    const paymentIntent = charge.payment_intent;
    charge.payment_intent = "pi_unknown_refund";
    expect((await send("refund.updated", "evt_refund_missing_order", refunds[1].id)).status).toBe(500);
    expect((await store.readProductData()).stripeEvents.some(event => event.id === "evt_refund_missing_order")).toBe(false);
    charge.payment_intent = paymentIntent;
    charge.amount++;
    expect((await send("refund.updated", "evt_refund_full", refunds[1].id)).status).toBe(400);
    expect((await store.readProductData()).stripeEvents.some(event => event.id === "evt_refund_full")).toBe(false);
    charge.amount--;
    expect((await send("refund.updated", "evt_refund_full", refunds[1].id)).status).toBe(200);
    expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.status).toBe("refunded");
    expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(false);
    expect((await send("refund.updated", "evt_refund_full", refunds[1].id)).status).toBe(200);
    expect((await send("charge.refunded", "evt_refund_late", charge.id)).status).toBe(200);
    expect((await store.readProductData()).orderActivities.filter(activity => activity.orderId === result.order.id && activity.action === "refund" && activity.result === "succeeded")).toHaveLength(1);
    refunds = [];
    expect((await send("charge.refunded", "evt_refund_stale", charge.id)).status).toBe(200);
    expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.refundedAmountMinor).toBe(result.order.amountMinor);
    expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(false);
  } finally { stripe.charges.retrieve = previousCharge; stripe.refunds.list = previousList; stripe.refunds.retrieve = previousRefund; stripe.refunds.create = previousCreate; }
});

test("signed old-subscription cancellation preserves the replacement purchase", async () => {
  const first = await checkout();
  const old = paidSession(first.order);
  expect((await send("checkout.session.completed", "evt_repurchase_old", old.session.id)).status).toBe(200);
  await store.editProductData(data => {
    const subscription = data.subscriptions.find(item => item.stripeSubscriptionId === old.subscription.id)!;
    subscription.state = "expired";
    subscription.validTo = new Date(Date.now() - 86400000).toISOString();
    data.entitlements.filter(item => item.subscriptionId === subscription.id).forEach(item => { item.state = "expired"; item.validTo = subscription.validTo; });
  });
  const { quote } = await store.createQuote(first.buyer.id, first.order.planId);
  const attempts = requests.length;
  Object.assign(old.subscription.latest_invoice as Stripe.Invoice, {
    customer:old.subscription.customer, billing_reason:"subscription_create", livemode:false,
    parent:{subscription_details:{subscription:old.subscription.id,metadata:old.subscription.metadata}},
  });
  await expect(payment.startPayment(first.buyer, { quoteId: quote.id, consents: consent }, request()))
    .rejects.toMatchObject({code:"payment_pending"});
  expect(requests).toHaveLength(attempts);
  // Only the cancellation event was delayed. The subscription itself must
  // already be closed and have no other collectible invoice before replacing it.
  old.subscription.status = "canceled";
  const previous = stripe.invoices.list;
  Object.assign(stripe.invoices, {list: async (input: Stripe.InvoiceListParams) => {
    expect(input).toMatchObject({subscription:old.subscription.id, status:"open"});
    return { data:[], has_more:false };
  }});
  const start = () => payment.startPayment(first.buyer, { quoteId: quote.id, consents: consent }, request());
  const replacement = await start().finally(() => { stripe.invoices.list = previous; });
  const next = paidSession(replacement.order);
  expect((await send("checkout.session.completed", "evt_repurchase_new", next.session.id)).status).toBe(200);
  expect((await send("customer.subscription.deleted", "evt_repurchase_old_deleted", old.subscription.id)).status).toBe(200);
  expect((await send("customer.subscription.deleted", "evt_repurchase_old_deleted", old.subscription.id)).status).toBe(200);
  expect((await store.checkEntitlement(first.buyer.id, "epicureanism")).allowed).toBe(true);
  expect((await store.readProductData()).subscriptions.find(item => item.stripeSubscriptionId === next.subscription.id)?.state).toBe("active");
});

test("T04 T05 T09 T11 T12 T15 T81 T82: all slots accept opaque Prices and restore independently", async () => {
  for (const [index, plan] of subscriptionPrices.entries()) {
    const opaque = "Xb7Rc" + index;
    const price = recurringPrice(plan.id, opaque, "day", 6);
    try {
      process.env[plan.env] = index % 2 ? price.id : opaque;
      const { order, quote } = await checkout(plan.id);
      expect(quote.price).toMatchObject({ stripePriceId: price.id, termMonths: plan.termMonths, billingPeriod: { interval: "day", intervalCount: 6 } });
      const remote = paidSession(order);
      expect((await send("checkout.session.completed", "evt_opaque_" + index, remote.session.id)).status).toBe(200);
      const stored = await store.readProductData();
      expect(stored.entitlements.find(e => e.sourceOrderId === order.id)?.validTo).toBe(new Date((remote.start + 6 * 86400) * 1000).toISOString());
      expect(stored.orders.find(o => o.id === order.id)?.planSnapshot?.aiPoints).toBe(quote.planSnapshot!.aiPoints);
    } finally { process.env[plan.env] = plan.id; }
    const restored = await prices.resolveSubscriptionPrice(plan.id);
    expect(restored.stripePriceId).toBe(catalog.get(plan.id)!.id);
    expect(restored.billingPeriod).toEqual(plan.termMonths === 6 ? { interval: "month", intervalCount: 6 } : { interval: "year", intervalCount: 1 });
  }
  for (const [key, interval, count] of [["31days", "month", 6], ["GhT", "week", 1], ["Y1", "week", 4]] as const) {
    const price = recurringPrice(chinese, key, interval, count);
    try {
      process.env[chineseKey] = key;
      expect(await prices.resolveSubscriptionPrice(chinese)).toMatchObject({ stripePriceId: price.id, billingPeriod: { interval, intervalCount: count } });
    } finally { process.env[chineseKey] = chinese; }
  }
});

test("T16-T26 T29 T30: invalid or unavailable Stripe evidence cannot reserve an order or grant access", async () => {
  const buyer = await user(), calls = requests.length;
  const key = "opaque-Z", original = recurringPrice(chinese, key, "day", 6);
  const list = stripe.prices.list;
  try {
    process.env[chineseKey] = key;
    const { quote } = await store.createQuote(buyer.id, chinese);
    const pay = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
    const reject = async () => { await expect(store.createQuote(buyer.id, chinese)).rejects.toMatchObject({ code: "price_unavailable" }); };
    catalog.delete(key);
    await reject();
    for (const change of [{ id: "" }, { active: false }, { type: "one_time" }, { recurring: null }, { currency: "eur" },
      { billing_scheme: "tiered" }, { transform_quantity: {} }, { livemode: true }, { recurring: { ...original.recurring!, usage_type: "metered" } },
      { recurring: { ...original.recurring!, interval: "hour" } },
      ...[null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "6", undefined].flatMap(value =>
        [{ unit_amount: value }, { recurring: { ...original.recurring!, interval_count: value } }])]) {
      catalog.set(key, { ...original, ...change } as Stripe.Price);
      await reject();
    }
    for (const change of [{ unit_amount: 3901 }, { recurring: { ...original.recurring!, interval_count: 31 } },
      { recurring: { ...original.recurring!, interval: "week" } }, { currency: "eur" }, { livemode: true }]) {
      catalog.set(key, { ...original, ...change } as Stripe.Price);
      await expect(pay()).rejects.toMatchObject({ code: expect.stringMatching(/price_unavailable|quote_expired/) });
    }
    stripe.prices.list = (async () => { throw new Error("timeout"); }) as unknown as typeof list;
    await reject();
    expect(requests).toHaveLength(calls);
    const stored = await store.readProductData();
    expect(stored.orders.some(o => o.userId === buyer.id)).toBe(false);
    expect(stored.entitlements.some(e => e.userId === buyer.id && e.source === "purchase")).toBe(false);
  } finally { process.env[chineseKey] = chinese; stripe.prices.list = list; }
});

test("T40-T43: an earlier quote pins its Price and invalid invoice-first evidence retries without granting months", async () => {
  const buyer = await user();
  const original = recurringPrice(chinese, "K1", "day", 31);
  const next = recurringPrice(chinese, "K2", "day", 6);
  try {
    process.env[chineseKey] = "K1";
    const { quote } = await store.createQuote(buyer.id, chinese);
    process.env[chineseKey] = "K2";
    const old = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
    expect(old.order.price?.stripePriceId).toBe(original.id);
    expect(store.matchesStripeCheckoutQuote(old.order, quote)).toBe(true);
    expect(store.matchesStripeCheckoutQuote(old.order, { ...quote, price: { ...quote.price!, billingPeriod: { interval: "day", intervalCount: 6 } } })).toBe(false);
    expect(store.matchesStripeCheckoutQuote(old.order, { ...quote, price: { ...quote.price!, billingPeriod: undefined } })).toBe(false);
    const fresh = await store.createQuote(buyer.id, chinese);
    expect(fresh.resumePending).toBe(false);
    expect(fresh.quote.price?.stripePriceId).toBe(next.id);
    const { order } = await payment.startPayment(buyer, { quoteId: fresh.quote.id, consents: consent }, request());
    expect(order.id).not.toBe(old.order.id);
    const { subscription, start, end, session } = paidSession(order);
    const invoice = cycleInvoice(order, subscription, start, end);
    invoice.billing_reason = "subscription_create";
    const line = invoice.lines.data[0], item = subscription.items.data[0];
    const originalLine = structuredClone(line);
    for (const bad of [{ period: { start, end: start } }, { pricing: { price_details: { price: original.id } } }]) {
      Object.assign(line, bad);
      expect((await send("invoice.paid", "evt_bad_initial", invoice.id)).ok).toBe(false);
      Object.assign(line, originalLine);
    }
    item.current_period_end = 0;
    expect((await send("checkout.session.completed", "evt_no_end", session.id)).ok).toBe(false);
    expect((await store.readProductData()).subscriptions.some(s => s.stripeSubscriptionId === subscription.id)).toBe(false);
    item.current_period_end = end;
    expect((await send("invoice.paid", "evt_bad_initial", invoice.id)).status).toBe(200);
    expect((await send("checkout.session.completed", "evt_no_end", session.id)).status).toBe(200);
    expect((await store.readProductData()).subscriptions.filter(s => s.stripeSubscriptionId === subscription.id)).toMatchObject([{ validTo: new Date(end * 1000).toISOString() }]);
  } finally { process.env[chineseKey] = chinese; }
});

test("T32 T46 T47 T55-T57 T59-T66 T68-T70: signed payments drive HKT reminders after restoring the catalogue", async () => {
  await store.persistDataMigrations();
  const start = Date.parse("2029-01-01T02:00:00Z") / 1000;
  const iso = (d: number) => new Date((start + d * 86400) * 1000).toISOString();
  const deliveries: string[] = [];
  async function run(days: number, minutes = 0, force = false) {
    const previous = { ...process.env };
    try {
      Object.assign(process.env, { SMTP_HOST: "smtp.example.test", SMTP_USER: "offline@example.test", SMTP_PASS: "mock" });
      return await runRenewalReminderJob({
        now: new Date(Date.parse(iso(days)) + minutes * 60000), force, appUrl: "https://payment.example.test",
        send: async input => { deliveries.push(String(input.to)); return { messageId: "offline-" + deliveries.length }; },
      });
    } finally { process.env = previous; }
  }
  async function purchase(days: number, suffix: string) {
    const price = recurringPrice(chinese, "mail_" + suffix, "day", days);
    const email = suffix + "@example.test";
    try {
      process.env[chineseKey] = price.id;
      const { buyer, order } = await checkout(chinese);
      await store.editProductData(data => {
        Object.assign(data.users.find(u => u.id === buyer.id)!, { email, emailVerifiedAt: iso(0) });
      });
      const remote = paidSession(order, false, { start, end: start + days * 86400 });
      expect((await send("checkout.session.completed", "evt_mail_" + suffix, remote.session.id)).status).toBe(200);
      const data = await store.readProductData();
      expect(data.orders.find(o => o.id === order.id)).toMatchObject({ servicePeriodStart: iso(0), servicePeriodEnd: iso(days) });
      expect(data.subscriptions.find(s => s.stripeSubscriptionId === remote.subscription.id)).toMatchObject({ validFrom: iso(0), validTo: iso(days) });
      expect(data.entitlements.find(e => e.sourceOrderId === order.id)?.validTo).toBe(iso(days));
      return { buyer, order, email, ...remote };
    } finally { process.env[chineseKey] = chinese; }
  }
  const long = await purchase(31, "long"), short = await purchase(6, "short"), daily = await purchase(1, "daily");
  const threeDays = await purchase(3, "three-days");
  const off = await purchase(31, "disabled"), offShort = await purchase(6, "paused");
  async function toggle(entry: typeof off, cancel: boolean) {
    entry.subscription.cancel_at_period_end = cancel;
    expect((await send("customer.subscription.updated", "evt_toggle_" + entry.order.id + cancel, entry.subscription.id)).status).toBe(200);
    const data = await store.readProductData();
    const validTo = new Date(entry.end * 1000).toISOString();
    expect(data.subscriptions.find(s => s.stripeSubscriptionId === entry.subscription.id)).toMatchObject({ cancelAtPeriodEnd: cancel, validTo });
    expect(data.entitlements.find(e => e.sourceOrderId === entry.order.id)).toMatchObject({ state: "active", validTo });
  }
  await toggle(off, true);
  await toggle(offShort, true);
  expect((await run(0)).created).toBe(0);
  expect((await run(1, -1)).reason).toBe("before_window");
  expect(deliveries).toEqual([]);
  expect(await run(1)).toMatchObject({ created: 2, emailsSent: 2 });
  expect((await run(1, 1)).created).toBe(0);
  expect((await run(1, 2, true)).created).toBe(0);
  expect(deliveries.sort()).toEqual([long.email, short.email]);
  await toggle(offShort, false);
  async function renew(entry: typeof long, days: number) {
    const invoice = cycleInvoice(entry.order, entry.subscription, entry.end, entry.end + days * 86400);
    expect((await send("invoice.paid", "evt_renew_" + days, invoice.id)).status).toBe(200);
    const data = await store.readProductData();
    const orders = data.orders.filter(o => o.stripeInvoiceId === invoice.id);
    expect(orders).toMatchObject([{ status: "paid", price: entry.order.price, servicePeriodStart: iso(days), servicePeriodEnd: iso(2 * days) }]);
    expect(data.subscriptions.find(s => s.stripeSubscriptionId === entry.subscription.id)).toMatchObject({ validFrom: iso(days), validTo: iso(2 * days) });
    expect(data.entitlements.find(e => e.sourceOrderId === orders[0].id)?.validTo).toBe(iso(2 * days));
  }
  await renew(short, 6);
  expect(await run(26)).toMatchObject({ created: 1, emailsSent: 1 });
  await renew(long, 31);
  expect(await run(32)).toMatchObject({ created: 1, emailsSent: 1 });
  const stored = await store.readProductData();
  const reminders = (id: string) => stored.notifications.filter(n => n.userId === id && n.templateId?.startsWith("SUB_RENEWAL_REMINDER")).map(n => n.templateId).sort();
  expect(reminders(long.buyer.id)).toEqual(["SUB_RENEWAL_REMINDER", "SUB_RENEWAL_REMINDER_D30", "SUB_RENEWAL_REMINDER_D30"]);
  expect(reminders(short.buyer.id)).toEqual(["SUB_RENEWAL_REMINDER"]);
  for (const excluded of [off, offShort, daily, threeDays]) expect(reminders(excluded.buyer.id)).toEqual([]);
  expect(deliveries.sort()).toEqual([long.email, long.email, long.email, short.email]);
});

test("T52 T53 T58: an expired grace window denies access and valid annual recovery preserves its invoice", async () => {
  const { buyer, order } = await checkout("everything-pc-12");
  const end = Math.floor(Date.now() / 1000) - 5 * 86400, start = end - 365 * 86400;
  const remote = paidSession(order, false, { start, end });
  expect((await send("checkout.session.completed", "evt_annual_start", remote.session.id)).status).toBe(200);
  const next = end + 365 * 86400;
  const invoice = cycleInvoice(order, remote.subscription, end, next, false);
  expect((await send("invoice.payment_failed", "evt_annual_fail", invoice.id)).status).toBe(200);
  const failed = (await store.readProductData()).orders.find(o => o.stripeInvoiceId === invoice.id)!;
  expect(failed.status).toBe("failed");
  expect((await store.checkEntitlement(buyer.id, "epicureanism")).allowed).toBe(false);
  cycleInvoice(order, remote.subscription, end, next);
  expect((await send("invoice.paid", "evt_annual_paid", invoice.id)).status).toBe(200);
  const stale = cycleInvoice(order, remote.subscription, start, end);
  expect((await send("invoice.paid", "evt_annual_stale", stale.id)).status).toBe(200);
  const data = await store.readProductData();
  expect(data.orders.filter(o => o.stripeInvoiceId === invoice.id)).toMatchObject([{ id: failed.id, status: "paid" }]);
  expect(data.subscriptions.find(s => s.stripeSubscriptionId === remote.subscription.id)).toMatchObject({ state: "active", validTo: new Date(next * 1000).toISOString() });
  expect((await store.checkEntitlement(buyer.id, "epicureanism")).allowed).toBe(true);
});

test("T09 T12 T16 T30: a price_ lookup key is usable only after a definitive missing ID", async () => {
  const reference = "price_arbitrary_name";
  const remote = recurringPrice(chinese, reference, "week", 4);
  const retrieve = stripe.prices.retrieve, list = stripe.prices.list;
  try {
    process.env[chineseKey] = reference;
    stripe.prices.retrieve = (async () => { throw new Error("timeout"); }) as unknown as typeof retrieve;
    await expect(prices.resolveSubscriptionPrice(chinese)).rejects.toMatchObject({ code: "price_unavailable" });
    stripe.prices.retrieve = (async () => {
      throw new Stripe.errors.StripeInvalidRequestError({ code: "resource_missing", message: "missing price", type: "invalid_request_error" });
    }) as unknown as typeof retrieve;
    expect(await prices.resolveSubscriptionPrice(chinese)).toMatchObject({ stripePriceId: remote.id, billingPeriod: { interval: "week", intervalCount: 4 } });
    stripe.prices.list = (async () => ({ data: [remote, remote] })) as unknown as typeof list;
    await expect(prices.resolveSubscriptionPrice(chinese)).rejects.toMatchObject({ code: "price_unavailable" });
  } finally {
    process.env[chineseKey] = chinese;
    stripe.prices.retrieve = retrieve;
    stripe.prices.list = list;
  }
});

test("a multi-currency Price stays USD for both locales, regardless of location or browser currency", async () => {
  const plan = "science-pc-6", original = catalog.get(plan)!;
  const option = (unit_amount: number): Stripe.Price.CurrencyOptions => ({
    unit_amount, unit_amount_decimal: null, custom_unit_amount: null, tax_behavior: "inclusive",
  });
  catalog.set(plan, { ...original, currency_options: { cny: option(26000), usd: option(3900) } });
  try {
    for (const [country, locale, currency] of [["CN", "zh-CN", "cny"], ["HK", "en-GB", "hkd"], ["GB", "zh-CN", "gbp"], ["US", "en-GB", "usd"], ["SG", "en-GB", "sgd"]] as const) {
      const buyer = await user();
      const { quote } = await store.createQuote(buyer.id, plan);
      const req = request();
      req.headers.set("cloudfront-viewer-country", country);
      const body = { quoteId: quote.id, locale, consents: consent, currency, amountMinor: 26000 };
      const { order } = await payment.startPayment(buyer, body, req);
      expect(requests.at(-1)!.input).toMatchObject({ currency: "usd", adaptive_pricing: { enabled: false },
        success_url: `https://payment.example.test/${locale}/account/my-learning/subscription?orderId=${order.id}`,
        locale: locale === "zh-CN" ? "zh" : "en-GB", metadata: { checkoutCurrency: "usd" } });
      expect(order).toMatchObject({ currency: "usd", amountMinor: 3900 });
      const { session } = paidSession(order);
      expect(session).toMatchObject({ currency: "usd", amount_total: 3900 });
      expect((await send("checkout.session.completed", "evt_usd_" + country, session.id)).status).toBe(200);
      expect(await store.getOrderForUser(buyer.id, order.id)).toMatchObject({ status: "paid", currency: "usd", amountMinor: 3900 });
      expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(1);
    }
  } finally { catalog.set(plan, original); }
});

test("only a confirmed purchase replaces an unlocked Checkout, including a retry of its original quote", async () => {
  const { buyer, order, quote } = await checkout();
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  delete session.metadata!.checkoutCurrency;
  const before = requests.length;
  const review = await orderPayments.manageOrderPayment(buyer.id, order.id, "resume");
  expect(review.checkoutUrl).toBeUndefined();
  expect(review.order).toMatchObject({ canResume: false, canCancel: true });
  expect(await payment.resumePendingPayment(buyer, { quoteId: quote.id }, request())).toEqual({ checkoutUrl: null });
  await expect(payment.startPayment(buyer, { quoteId: quote.id }, request())).rejects.toMatchObject({ code: "consent_required" });
  expect(requests).toHaveLength(before);
  expect(session.status).toBe("open");
  const retry = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  const next = await retry();
  expect(next.order.id).not.toBe(order.id);
  expect(session.status).toBe("expired");
  expect(await store.getOrderForUser(buyer.id, order.id)).toMatchObject({ status: "canceled" });
  expect((await retry()).checkoutUrl).toBe(next.checkoutUrl);
  expect(requests).toHaveLength(before + 1);
  expect(requests.at(-1)!.input.metadata?.checkoutCurrency).toBe("usd");
});

test("B3: a verified unpaid legacy foreign-currency line is retired before a fresh USD purchase", async () => {
  const { buyer, order } = await checkout("science-pc-6");
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  await store.editProductData(data => { delete data.orders.find(item => item.id === order.id)!.checkoutCreation; });
  delete session.metadata!.checkoutCurrency;
  Object.assign(session, { currency: "cny", amount_total: 26000 });
  Object.assign(session.line_items!.data[0], { currency: "cny", amount_total: 26000 });
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  expect(await payment.resumePendingPayment(buyer, { quoteId: quote.id }, request())).toEqual({ checkoutUrl: null });
  expect(session.status).toBe("open");
  const next = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  expect(session.status).toBe("expired");
  expect(next.order.id).not.toBe(order.id);
  expect(next.order).toMatchObject({ amountMinor: 3900, currency: "usd" });
});

test("trial retries reuse a verified USD Checkout, leave CNY alone and replace unlocked USD once", async () => {
  const { buyer, order, quote, checkoutUrl } = await checkout("everything-pc-6", true);
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  const retry = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request(), true);
  const before = requests.length;
  expect((await retry()).checkoutUrl).toBe(checkoutUrl);
  session.currency = "cny";
  await expect(retry()).rejects.toMatchObject({ code: "payment_pending" });
  expect(session.status).toBe("open");
  expect(requests).toHaveLength(before);
  session.currency = "usd";
  delete session.metadata!.checkoutCurrency;
  const replacement = await retry();
  expect(session.status).toBe("expired");
  expect(replacement.checkoutUrl).not.toBe(checkoutUrl);
  expect((await retry()).checkoutUrl).toBe(replacement.checkoutUrl);
  expect(requests).toHaveLength(before + 1);
});

test("a fresh quote cannot replace a foreign, localised or processing Checkout or one that will not close", async () => {
  const { buyer, order } = await checkout("science-pc-6");
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  delete session.metadata!.checkoutCurrency;
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const before = requests.length;
  const retry = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  const blocked = async () => {
    await expect(retry()).rejects.toMatchObject({ code: "payment_pending" });
    expect(session.status).toBe("open");
    expect(requests).toHaveLength(before);
  };
  session.metadata!.userId = "different";
  await blocked();
  session.metadata!.userId = buyer.id;
  session.metadata!.environment = "UAT";
  await blocked();
  session.metadata!.environment = "LOCAL";
  session.presentment_details = { presentment_currency: "cny", presentment_amount: 12345 };
  await blocked();
  delete session.presentment_details;
  session.payment_intent = { status: "processing" } as Stripe.PaymentIntent;
  await blocked();
  session.status = "expired";
  await expect(retry()).rejects.toMatchObject({ code: "payment_pending" });
  expect((await store.getOrderForUser(buyer.id, order.id))?.status).toBe("pending");
  expect(requests).toHaveLength(before);
  session.status = "open";
  session.payment_intent = null;
  const expire = stripe.checkout.sessions.expire;
  try {
    stripe.checkout.sessions.expire = async () => { throw new Error("timeout"); };
    await blocked();
  } finally { stripe.checkout.sessions.expire = expire; }
  const replacement = await retry();
  expect(session.status).toBe("expired");
  expect(replacement.order.id).not.toBe(order.id);
  expect(requests).toHaveLength(before + 1);
});

test("payment winning the automatic USD replacement race fulfils the original order only", async () => {
  const { buyer, order, quote } = await checkout("science-pc-6");
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  delete session.metadata!.checkoutCurrency;
  const before = requests.length, expire = stripe.checkout.sessions.expire;
  try {
    stripe.checkout.sessions.expire = async () => {
      paidSession(order);
      throw new Error("already completed");
    };
    const result = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
    expect(result.order).toMatchObject({ id: order.id, status: "paid" });
    expect(requests).toHaveLength(before);
    expect((await store.getLearningOverview(buyer.id)).entitlements.filter(item => item.state === "active")).toHaveLength(1);
  } finally { stripe.checkout.sessions.expire = expire; }
});

test("trial can recover after expiry was already committed before the original quote is retried", async () => {
  const { buyer, order, quote } = await checkout("everything-pc-6", true);
  sessions.get(order.stripeCheckoutSessionId!)!.status = "expired";
  expect((await orderPayments.manageOrderPayment(buyer.id, order.id, "check")).order.status).toBe("canceled");
  const retry = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request(), true);
  const next = await retry();
  expect(next.order.quoteId).not.toBe(quote.id);
  expect((await retry()).order.id).toBe(next.order.id);
});

test("all eight lookup keys produce the correct subscription period and server price", async () => {
  for (const mapping of subscriptionPrices) {
    const result = await checkout(mapping.id);
    expect(result.quote.price?.termMonths).toBe(mapping.termMonths);
    const call = requests.at(-1)!;
    expect(call.input.mode).toBe("subscription");
    expect(result.order.stripeEnvironment).toBe("LOCAL");
    expect(call.input.metadata?.environment).toBe("LOCAL");
    expect(call.input.subscription_data?.metadata?.environment).toBe("LOCAL");
    expect(call.input.line_items).toEqual([{ price: "price_" + mapping.id, quantity: 1 }]);
    expect(call.input.customer_email).toBeUndefined();
    expect(call.input.managed_payments).toEqual({ enabled: false });
    expect(call.input).toMatchObject({ currency: "usd", adaptive_pricing: { enabled: false } });
    expect(call.options?.idempotencyKey).toContain(result.order.id);
    const { session, start, end } = paidSession(result.order);
    expect((await send("checkout.session.completed", `evt_term_${mapping.id}`, session.id)).status).toBe(200);
    const overview = await store.getLearningOverview(result.buyer.id);
    const subscription = overview.subscriptions.find(item => item.plan?.id === mapping.id)!;
    expect(subscription.validFrom).toBe(new Date(start * 1000).toISOString());
    expect(subscription.validTo).toBe(new Date(end * 1000).toISOString());
    const expectedEnd = new Date(start * 1000);
    expectedEnd.setUTCMonth(expectedEnd.getUTCMonth() + mapping.termMonths);
    expect(subscription.validTo).toBe(expectedEnd.toISOString());
  }
});

test("subscription records use purchased product imagery and term, including legacy prices", async () => {
  const price = catalog.get("chinese-humanities-pc-6")!;
  price.product = { id: "prod_chinese", name: "Chinese Humanities", images: ["https://images.example.test/chinese.jpg"] } as Stripe.Product;
  const result = await checkout("chinese-humanities-pc-6");
  expect(result.order.price).toMatchObject({ productName: "Chinese Humanities", productImage: "https://images.example.test/chinese.jpg", termMonths: 6 });
  const overview = await store.getLearningOverview(result.buyer.id);
  const orders = await presentSubscriptionOrders(overview.orders);
  expect(orders[0].presentation).toEqual({ name: "Chinese Humanities", image: "https://images.example.test/chinese.jpg", termMonths: 6 });
  const { productName, productImage, ...legacyPrice } = result.order.price!;
  const legacy = await presentSubscriptionOrders([{ ...overview.orders[0], price: legacyPrice }]);
  expect(legacy[0].presentation).toEqual(orders[0].presentation);
  const retrieve = stripe.prices.retrieve;
  let remoteReads = 0;
  stripe.prices.retrieve = (async () => { remoteReads++; throw new Error("Offline"); }) as typeof retrieve;
  try {
    const instant = await presentSubscriptionOrders([{ ...overview.orders[0], price: legacyPrice }], true);
    expect(remoteReads).toBe(0);
    expect(instant[0].presentation.name).toBeTruthy();
    expect(instant[0].presentation.image).toBeTruthy();
  } finally { stripe.prices.retrieve = retrieve; }
  const localFallback = await presentSubscriptionOrders([{
    ...overview.orders[0],
    plan: { name: "Science", scope: "category", scopeId: "Science", termMonths: 6 },
    price: { ...legacyPrice, stripePriceId: "price_science-pc-6", productName: "Science" }
  }]);
  expect(localFallback[0].presentation).toEqual({ name: "Science", image: "/portal/subscriptions/science.png", termMonths: 6 });

});

test("wrong yearly interval, inactive, metered and missing prices fail closed", async () => {
  const entry = catalog.get("science-pc-12")!;
  try {
    process.env.APP_ENV = "SANDBOX";
    for (const override of [{ active: false }, { recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }, { type: "one_time" }, { currency: "eur" }, { unit_amount: 0 }]) {
      catalog.set("science-pc-12", { ...entry, ...override } as Stripe.Price);
      await expect(prices.resolveSubscriptionPrice("science-pc-12")).rejects.toMatchObject({ code: "price_unavailable" });
      expect((await store.listPlans()).find(item => item.id === "science-pc-12")?.available).toBe(false);
    }
  } finally {
    process.env.APP_ENV = "DEV";
    catalog.set("science-pc-12", entry);
  }
  await expect(prices.resolveSubscriptionPrice("untrusted-client-price")).rejects.toMatchObject({ code: "price_unavailable" });
});

test("retry after a pre-marker Checkout request preserves the original key and environment metadata", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const { order } = await store.createPendingStripeOrder(buyer.id, quote.id);
  await store.editProductData(data => {
    const old = data.orders.find(item => item.id === order.id)!;
    old.checkoutOrigin = "https://payment.example.test";
    old.checkoutLocale = "en-GB";
  });
  await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  const call = requests.at(-1)!;
  expect(call.options?.idempotencyKey).toBe("learning-guide-checkout-" + order.id);
  expect(call.input.metadata).not.toHaveProperty("environment");
  expect(call.input.subscription_data?.metadata).not.toHaveProperty("environment");
  expect(call.input.currency).toBe("usd");
});

test("an old in-flight request cannot bypass USD or change keys on an idempotency conflict", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const { order } = await store.createPendingStripeOrder(buyer.id, quote.id);
  await store.prepareStripeCheckout(buyer.id, order.id, "https://payment.example.test", "en-GB");
  const create = stripe.checkout.sessions.create;
  const keys: Array<string | undefined> = [];
  stripe.checkout.sessions.create = (async (input: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions) => {
    keys.push(options?.idempotencyKey);
    expect(input.currency).toBe("usd");
    throw new Error("Stripe idempotency conflict");
  }) as typeof create;
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      await expect(payment.startPayment(buyer, { quoteId: quote.id, locale, consents: consent }, request())).rejects.toThrow("Stripe idempotency conflict");
    }
  } finally { stripe.checkout.sessions.create = create; }
  expect(keys).toEqual(Array(2).fill("learning-guide-checkout-" + order.id));
  expect(await store.getOrderForUser(buyer.id, order.id)).toMatchObject({ status: "pending", stripeCheckoutSessionId: null });
  expect((await store.listOrdersForUser(buyer.id))).toHaveLength(1);
});

test("N03–05: lost create response reattaches the sole matching Checkout, keeping the original deadline and request", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const create = stripe.checkout.sessions.create;
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => {
    await create(...args);
    throw new Error("Connection reset after creation");
  }) as typeof create;
  try {
    await expect(payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("Connection reset");
  } finally { stripe.checkout.sessions.create = create; }
  const [pending] = await store.listOrdersForUser(buyer.id);
  expect(pending).toMatchObject({ status: "pending", stripeCheckoutSessionId: null,
    checkoutCreation: { state: "started", requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/), idempotencyKey: requests.at(-1)!.options!.idempotencyKey } });
  const session = sessions.get("cs_" + pending.checkoutCreation!.idempotencyKey)!;
  const count = requests.length;
  const second = { ...session, id: session.id + "_duplicate" };
  sessions.set(second.id, second);
  try {
    const uncertain = await orderPayments.manageOrderPayment(buyer.id, pending.id, "check");
    expect(uncertain.order).toMatchObject({ status: "pending", canResume: false, canCancel: false });
    expect((await store.getOrderForUser(buyer.id, pending.id))?.stripeCheckoutSessionId).toBeNull();
  } finally { sessions.delete(second.id); }
  const verified = await orderPayments.manageOrderPayment(buyer.id, pending.id, "check");
  expect(verified.order).toMatchObject({ status: "pending", canResume: true, expiresAt: new Date(session.expires_at * 1000).toISOString() });
  expect(await store.getOrderForUser(buyer.id, pending.id)).toMatchObject({ stripeCheckoutSessionId: session.id,
    checkoutCreation: { state: "attached" }, checkoutCreatedAt: new Date(session.created * 1000).toISOString(),
    checkoutExpiresAt: new Date(session.expires_at * 1000).toISOString() });
  expect((await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request())).checkoutUrl).toBe(session.url);
  expect(requests).toHaveLength(count);
});

test("N04: a retry cannot change the request digest or replay after the idempotency window", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const create = stripe.checkout.sessions.create;
  const start = (email: string) => payment.startPayment({ ...buyer, email }, { quoteId: quote.id, consents: consent }, request());
  let attempts = 0;
  stripe.checkout.sessions.create = (async () => { attempts++; throw new Error("Connection refused"); }) as typeof create;
  try {
    await expect(start("buyer@example.test")).rejects.toThrow("Connection refused");
    await expect(start("changed@example.test")).rejects.toMatchObject({ code: "payment_pending" });
    await store.editProductData(data => {
      const pending = data.orders.find(item => item.userId === buyer.id)!;
      pending.checkoutCreation!.startedAt = new Date(Date.now() - 25 * 3600000).toISOString();
    });
    await expect(start("buyer@example.test")).rejects.toMatchObject({ code: "payment_pending" });
    expect(attempts).toBe(1);
    const [pending] = await store.listOrdersForUser(buyer.id);
    const list = stripe.checkout.sessions.list;
    try {
      stripe.checkout.sessions.list = (async () => { throw new Error("Provider unavailable"); }) as unknown as typeof list;
      const uncertain = await orderPayments.manageOrderPayment(buyer.id, pending.id, "check");
      expect(uncertain.order).toMatchObject({ status: "pending", canCancel: false, canResume: false });
    } finally { stripe.checkout.sessions.list = list; }
    const verified = await orderPayments.manageOrderPayment(buyer.id, pending.id, "check");
    expect(verified.order).toMatchObject({ status: "canceled", state: "expired" });
  } finally { stripe.checkout.sessions.create = create; }
});

test("N17: a stale open Checkout never permits resuming or canceling an order under payment review", async () => {
  const { order, buyer } = await checkout();
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  const [initial] = await orderPayments.listManagedOrders(buyer.id);
  expect(order).not.toHaveProperty("checkoutCreation");
  expect(initial).not.toHaveProperty("checkoutCreation");
  expect(initial.expiresAt).toBe(new Date(session.expires_at * 1000).toISOString());
  await orderPayments.manageOrderPayment(buyer.id, order.id, "check");
  await store.editProductData(data => {
    data.orders.find(item => item.id === order.id)!.reconciliation = {
      state: "review", paymentConfirmed: true, actualCurrency: "cny", actualAmountMinor: 26000,
      checkedAt: new Date().toISOString(), retryCount: 0,
    };
  });
  for (const action of ["resume", "cancel"] as const) {
    const outcome = await orderPayments.manageOrderPayment(buyer.id, order.id, action);
    expect(outcome.order).toMatchObject({ status: "pending", paymentConfirmed: true, canResume: false, canCancel: false });
    expect(outcome.checkoutUrl).toBeUndefined();
    expect(session.status).toBe("open");
  }
});

test("N12 and N30: pending recovery blocks stale actions until a fresh check confirms a retryable decline", async () => {
  const { order, buyer } = await checkout("science-pc-6");
  const session = sessions.get(order.stripeCheckoutSessionId!)!;
  const checkedAt = new Date().toISOString();
  for (const state of ["retry", "syncing"] as const) {
    await store.editProductData(data => {
      const current = data.orders.find(item => item.id === order.id)!;
      current.paymentReview = { state: "unavailable", reason: "provider_unavailable", checkedAt, providerStatus: null, expiresAt: null };
      current.reconciliation = { state, checkedAt, retryCount: 1, nextRetryAt: new Date(Date.now() + 60000).toISOString() };
    });
    const [stale] = await orderPayments.listManagedOrders(buyer.id);
    expect(stale).toMatchObject({ status: "pending", canResume: false, canCancel: false });
    expect(Boolean(stale.recoveryScheduled)).toBe(state === "retry");
    await expect(store.prepareStripeCheckout(buyer.id, order.id, "https://payment.example.test", "en-GB"))
      .rejects.toMatchObject({ code: "payment_pending", blockingOrderId: order.id });
    const rejected = await orderPayments.manageOrderPayment(buyer.id, order.id, "cancel");
    expect(rejected.checkoutUrl).toBeUndefined();
    expect(session.status).toBe("open");
  }
  await store.editProductData(data => {
    const current = data.orders.find(item => item.id === order.id)!;
    current.checkoutPaymentAttempt = { eventId: "evt_retryable", state: "failed", attemptedAt: checkedAt, canRetry: true, failureReason: "card_declined" };
  });
  const resumed = await orderPayments.manageOrderPayment(buyer.id, order.id, "resume");
  expect(resumed.order).toMatchObject({ paymentDeclined: true, status: "pending", canResume: true });
  expect(resumed.checkoutUrl).toBe(session.url);
});

test("a new purchase prepares once, persists recovery before create, and attaches the verified Session", async () => {
  const bus = channel("learningguide.payment.write");
  const steps: string[] = [];
  const receive = (value: unknown) => { steps.push((value as { step: string }).step); };
  const { create, retrieve } = stripe.checkout.sessions;
  let reads = 0;
  stripe.checkout.sessions.retrieve = (async (...args: Parameters<typeof retrieve>) => {
    reads++;
    return retrieve(...args);
  }) as typeof retrieve;
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => {
    const [input, options] = args;
    if (!input) throw new Error("Missing Checkout request");
    const current = await store.getOrderForUser(String(input.metadata!.userId), String(input.metadata!.orderId));
    expect(current?.status).toBe("pending");
    expect(current?.stripeCheckoutSessionId).toBeNull();
    expect(current?.checkoutCreation).toEqual({ state: "started", startedAt: expect.any(String),
      requestDigest: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
      idempotencyKey: options!.idempotencyKey });
    expect(steps).toEqual(["quote", "reserve"]);
    return create(...args);
  }) as typeof create;
  bus.subscribe(receive);
  try {
    const result = await checkout("science-pc-6");
    expect(steps).toEqual(["quote", "reserve", "attach"]);
    expect(reads).toBe(0);
    expect(result.order).not.toHaveProperty("checkoutCreation");
    const saved = await store.getOrderForUser(result.buyer.id, result.order.id);
    expect(saved?.checkoutCreation?.state).toBe("attached");
    expect(saved?.stripeCheckoutSessionId).toBe(result.order.stripeCheckoutSessionId);
    expect(saved?.checkoutOrigin).toBe("https://payment.example.test");
  } finally {
    bus.unsubscribe(receive);
    Object.assign(stripe.checkout.sessions, { create, retrieve });
  }
});

test("new purchase retrieves missing lines, and an uncertain retry retrieves even expanded lines", async () => {
  const { create, retrieve } = stripe.checkout.sessions;
  let reads = 0;
  stripe.checkout.sessions.retrieve = (async (...args: Parameters<typeof retrieve>) => {
    reads++;
    return retrieve(...args);
  }) as typeof retrieve;
  try {
    stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) =>
      ({ ...await create(...args), line_items: undefined })) as typeof create;
    await checkout("science-pc-6");
    expect(reads).toBe(1);
    const buyer = await user();
    const { quote } = await store.createQuote(buyer.id, "science-pc-6");
    const pay = () => payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
    stripe.checkout.sessions.create = (async () => { throw new Error("offline timeout"); }) as typeof create;
    await expect(pay()).rejects.toThrow("offline timeout");
    stripe.checkout.sessions.create = create;
    await pay();
    expect(reads).toBe(2);
  } finally { Object.assign(stripe.checkout.sessions, { create, retrieve }); }
});

test("failed synchronous request build keeps a recoverable order without a misleading attempt", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const before = requests.length;
  await expect(store.createPreparedStripePurchaseOrder(buyer.id, quote.id, "https://payment.example.test", "en-GB",
    undefined, () => { throw new Error("request build failed"); })).rejects.toThrow("request build failed");
  const { purchaseOrder } = (await store.getQuoteForUser(buyer.id, quote.id))!;
  expect(purchaseOrder).toMatchObject({ status: "pending", checkoutLocale: "en-GB" });
  expect(purchaseOrder?.checkoutCreation).toBeUndefined();
  expect(requests).toHaveLength(before);
  const result = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  expect(result.order.id).toBe(purchaseOrder!.id);
});

test("pre-send verification rejects cancellation, review, expiry, marker loss and a racing attachment", async () => {
  const { create } = stripe.checkout.sessions;
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  let captured!: Parameters<typeof create>;
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => {
    captured = args;
    throw new Error("hold before provider");
  }) as typeof create;
  try {
    await expect(payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("hold before provider");
  } finally { stripe.checkout.sessions.create = create; }
  const original = (await store.getQuoteForUser(buyer.id, quote.id))!.purchaseOrder!;
  const check = () => verifyReservedPurchase(original, captured[0]!, captured[1]!.idempotencyKey!);
  await check();
  for (const patch of [
    { status: "canceled" }, { closureIntent: { reason: "learner_cancel" } },
    { reconciliation: { state: "review" } }, { checkoutCreation: undefined },
    { checkoutCreation: { ...original.checkoutCreation, requestDigest: "other" } },
    { checkoutCreation: { ...original.checkoutCreation, state: "attached" }, stripeCheckoutSessionId: "cs_other" },
  ]) {
    await store.editProductData(data => {
      Object.assign(data.orders.find(x => x.id === original.id)!, { closureIntent: undefined, reconciliation: undefined }, original, patch);
    });
    await expect(check()).rejects.toMatchObject(patch.status || patch.closureIntent || patch.reconciliation
      ? { code: "quote_expired" } : { code: "payment_pending", blockingOrderId: original.id });
  }
  await store.editProductData(data => {
    Object.assign(data.orders.find(x => x.id === original.id)!, original);
    data.quotes.find(x => x.id === quote.id)!.expiresAt = "2000-01-01T00:00:00Z";
  });
  await expect(check()).rejects.toMatchObject({ code: "quote_expired" });
});

test("a late open response cannot undo recovery and cancellation of the same purchase", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const { create } = stripe.checkout.sessions;
  const before = requests.length;
  let orderId = "";
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => {
    const session = await create(...args);
    const late = structuredClone(session);
    orderId = String(session.metadata!.orderId);
    const canceled = await orderPayments.manageOrderPayment(buyer.id, orderId, "cancel");
    expect(canceled.order.status).toBe("canceled");
    expect(late.status).toBe("open");
    return late;
  }) as typeof create;
  try {
    await expect(payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request()))
      .rejects.toMatchObject({ code: "payment_pending", status: 409 });
  } finally { stripe.checkout.sessions.create = create; }
  const saved = await store.getOrderForUser(buyer.id, orderId);
  expect(saved?.status).toBe("canceled");
  expect(sessions.get(saved!.stripeCheckoutSessionId!)?.status).toBe("expired");
  expect(requests).toHaveLength(before + 1);
});

test("a rejected preparation leaves its original pending order recoverable", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const originalEnv = process.env.APP_ENV;
  try {
    process.env.APP_ENV = "INVALID";
    await expect(store.createPreparedStripePurchaseOrder(buyer.id, quote.id, "https://payment.example.test", "en-GB"))
      .rejects.toThrow("Stripe sandbox environment unavailable.");
  } finally {
    if (originalEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = originalEnv;
  }
  const [order] = (await store.readProductData()).orders.filter(item => item.quoteId === quote.id);
  expect(order.status).toBe("pending");
  expect(order.checkoutOrigin).toBeUndefined();
  expect(order.checkoutCreation).toBeUndefined();
  const retried = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, request());
  expect(retried.order.id).toBe(order.id);
  expect((await store.readProductData()).orders.filter(item => item.quoteId === quote.id)).toHaveLength(1);
});

test("a concurrent purchase that loses the attach race reports the same pending order", async () => {
  const { order } = await checkout("science-pc-6");
  const { input, options } = requests.at(-1)!;
  const before = requests.length;
  // The second request prepared its order before the winner attached the Session.
  const late = checkoutCreationHook({ ...order, stripeCheckoutSessionId: null });
  const key = options!.idempotencyKey!;
  await expect(late(input, key)).rejects.toMatchObject({
    code: "payment_pending", status: 409, blockingOrderId: order.id,
  });
  await expect(late(input, key + "-different")).rejects.toMatchObject({ code: "quote_expired" });
  await expect(late({ ...input, locale: "de" }, key)).rejects.toMatchObject({ code: "quote_expired" });
  await store.editProductData(data => {
    data.quotes.find(item => item.id === order.quoteId)!.expiresAt = "2000-01-01T00:00:00Z";
  });
  await expect(late(input, key)).rejects.toMatchObject({ code: "quote_expired" });
  expect(requests).toHaveLength(before);
  expect((await store.getOrderForUser(order.userId, order.id))?.stripeCheckoutSessionId).toBe(order.stripeCheckoutSessionId);
});

test("duplicate clicks reuse one Checkout and quotes cannot be used by another account", async () => {
  const result = await checkout();
  const repeated = await payment.startPayment(result.buyer, { quoteId: result.quote.id, consents: consent }, request());
  expect(repeated.order.id).toBe(result.order.id);
  expect(repeated.checkoutUrl).toBe(result.checkoutUrl);
  await expect(payment.startPayment(await user(), { quoteId: result.quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  await expect(payment.startPayment(result.buyer, { quoteId: result.quote.id }, request())).rejects.toMatchObject({ code: "consent_required" });
  await expect(payment.startPayment(result.buyer, { quoteId: result.quote.id, consents: consent }, new Request("https://payment.example.test"))).rejects.toMatchObject({ code: "origin_mismatch" });
});

test("DEV checkout accepts the actual loopback origin with a different configured address", async () => {
  const buyer = await user();
  const { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const local = new Request("http://127.0.0.1:3011/api/purchase/checkout", { method: "POST", headers: { origin: "http://127.0.0.1:3011" } });
  const result = await payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, local);
  expect(result.order.checkoutOrigin).toBe("http://127.0.0.1:3011");
  expect(result.checkoutUrl).toContain("https://checkout.stripe.com/");
  const foreign = new Request(local.url, { method: "POST", headers: { origin: "https://attacker.invalid" } });
  await expect(payment.startPayment(buyer, { quoteId: quote.id, consents: consent }, foreign)).rejects.toMatchObject({ code: "origin_mismatch", status: 403 });
});

test("quote pins price ID even after lookup key transfer and expires safely", async () => {
  const result = await checkout();
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.plans.find((item: { id: string }) => item.id === result.quote.planId).amountMinor = 1;
  await writeFile(file, JSON.stringify(data));
  expect((await store.getQuoteForUser(result.buyer.id, result.quote.id))?.plan.amountMinor).toBe(9900);
  data.quotes.find((item: { id: string }) => item.id === result.quote.id).expiresAt = "2000-01-01T00:00:00Z";
  await writeFile(file, JSON.stringify(data));
  expect((await payment.startPayment(result.buyer, { quoteId: result.quote.id, consents: consent }, request())).order.id).toBe(result.order.id);
  sessions.get(result.order.stripeCheckoutSessionId!)!.status = "expired";
  await expect(payment.startPayment(result.buyer, { quoteId: result.quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
});

test("paid scope blocks both terms and stale Checkout retries, while a different category and paid retry remain valid", async () => {
  const result = await checkout("science-pc-6");
  const stale = await store.createQuote(result.buyer.id, "science-pc-12");
  // Historical deployments could create competing attempts before the pending-order guard.
  const historical = { ...result.order, id: "order_historical_competing", quoteId: stale.quote.id, planId: stale.quote.planId, price: stale.quote.price, planSnapshot: stale.quote.planSnapshot, amountMinor: stale.quote.amountMinor, stripeCheckoutSessionId: "cs_historical_competing" };
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
  data.orders.unshift(historical); await writeFile(file, JSON.stringify(data));
  const { session } = paidSession(result.order);
  expect((await send("checkout.session.completed", "evt_duplicate_scope", session.id)).status).toBe(200);
  const count = requests.length;
  for (const term of [6, 12]) await expect(store.createQuote(result.buyer.id, `science-pc-${term}`)).rejects.toMatchObject({ code: "already_subscribed" });
  await expect(payment.startPayment(result.buyer, { quoteId: stale.quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "already_subscribed" });
  await expect(store.prepareStripeCheckout(result.buyer.id, historical.id, "https://payment.example.test", "en-GB")).rejects.toMatchObject({ code: "already_subscribed" });
  expect(requests).toHaveLength(count);
  const repeated = await payment.startPayment(result.buyer, { quoteId: result.quote.id, consents: consent }, request());
  expect(repeated.order.id).toBe(result.order.id);
  expect(repeated.checkoutUrl).toContain("/account/my-learning/subscription");
  const different = await store.createQuote(result.buyer.id, "chinese-humanities-pc-12");
  await payment.startPayment(result.buyer, { quoteId: different.quote.id, consents: consent }, request());
  expect(requests).toHaveLength(count + 1);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions).toHaveLength(1);
});

test("webhook signature and unpaid sessions never grant access", async () => {
  const result = await checkout();
  expect((await send("checkout.session.completed", "evt_bad", result.order.stripeCheckoutSessionId!, "bad")).status).toBe(400);
  expect((await send("checkout.session.completed", "evt_unpaid", result.order.stripeCheckoutSessionId!)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).entitlements).toHaveLength(0);
});

test("a paid purchase uses one expanded retrieval per check or webhook and no provider read after commit", async () => {
  const { buyer, order } = await checkout();
  const { session, start, end } = paidSession(order);
  session.invoice = { id: "in_expanded", status_transitions: { paid_at: start }, lines: { has_more: false, data: [
    { period: { start, end }, pricing: { price_details: { price: order.price!.stripePriceId } } },
  ] } } as Stripe.Invoice;
  const original = stripe.checkout.sessions.retrieve, invoice = stripe.invoices.retrieve, subscription = stripe.subscriptions.retrieve;
  const reads: string[][] = [];
  let extraReads = 0;
  stripe.checkout.sessions.retrieve = (async (id: string, params: Stripe.Checkout.SessionRetrieveParams) => {
    reads.push(params.expand || []);
    return sessions.get(id);
  }) as typeof original;
  stripe.invoices.retrieve = (async () => { extraReads++; throw new Error("Unexpected Invoice read"); }) as typeof invoice;
  stripe.subscriptions.retrieve = (async () => { extraReads++; throw new Error("Unexpected Subscription read"); }) as typeof subscription;
  try {
    const check = () => orderPayments.manageOrderPayment(buyer.id, order.id, "check");
    expect((await check()).order.status).toBe("paid");
    expect(reads).toHaveLength(1);
    expect((await check()).order.status).toBe("paid");
    expect(reads).toHaveLength(1);
    expect((await send("checkout.session.completed", "evt_expanded", session.id)).status).toBe(200);
    expect(reads).toEqual(Array(2).fill(["line_items", "subscription", "invoice"]));
    expect(extraReads).toBe(0);
    const overview = await store.getLearningOverview(buyer.id);
    expect(overview.entitlements).toHaveLength(1);
    expect(overview.subscriptions).toHaveLength(1);
  } finally {
    stripe.checkout.sessions.retrieve = original;
    stripe.invoices.retrieve = invoice;
    stripe.subscriptions.retrieve = subscription;
  }
});

test("incomplete expanded invoice falls back to verified lines and concurrent checks cannot duplicate access", async () => {
  const { buyer, order } = await checkout();
  const { session, start, end } = paidSession(order);
  session.invoice = { id: "in_fallback", lines: { has_more: true, data: [] } } as unknown as Stripe.Invoice;
  const check = () => orderPayments.manageOrderPayment(buyer.id, order.id, "check");
  expect((await check()).order.state).toBe("synchronising");
  expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(0);
  invoices.set(session.invoice.id, { id: session.invoice.id, lines: { has_more: false, data: [
    { period: { start, end }, pricing: { price_details: { price: order.price!.stripePriceId } } },
  ] } } as Stripe.Invoice);
  const [response, first, second] = await Promise.all([send("checkout.session.completed", "evt_fallback", session.id), check(), check()]);
  expect(response.status).toBe(200);
  expect([first.order.status, second.order.status]).toEqual(["paid", "paid"]);
  const overview = await store.getLearningOverview(buyer.id);
  expect(overview.subscriptions).toHaveLength(1);
  expect(overview.entitlements).toHaveLength(1);
});

test("positive purchases reject no-payment, stale signatures, mismatched currency and wrong subscription owner", async () => {
  const { order, buyer } = await checkout();
  const { session, subscription } = paidSession(order);
  const type = "checkout.session.completed", id = "evt_security";
  const payload = JSON.stringify({ id, type, data: { object: { id: session.id } } });
  const stale = stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 7200 });
  expect((await send(type, id, session.id, stale)).status).toBe(400);
  session.payment_status = "no_payment_required";
  expect((await send(type, id, session.id)).status).toBe(400);
  session.payment_status = "paid";
  session.currency = "gbp";
  expect((await send(type, id, session.id)).status).toBe(400);
  session.currency = "usd";
  const customer = subscription.customer;
  subscription.customer = "cus_wrong";
  expect((await send(type, id, session.id)).status).toBe(400);
  expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(0);
  subscription.customer = customer;
  expect((await send(type, id, session.id)).status).toBe(200);
  expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(1);
});

test("verified payment fulfils once; wrong amount and price retry without consuming event", async () => {
  const result = await checkout();
  const { session } = paidSession(result.order);
  session.amount_total = 1;
  expect((await send("checkout.session.completed", "evt_retry", session.id)).status).toBe(400);
  session.amount_total = result.order.amountMinor;
  session.line_items!.data[0].price!.id = "price_wrong";
  expect((await send("checkout.session.completed", "evt_retry", session.id)).status).toBe(400);
  session.line_items!.data[0].price!.id = result.order.price!.stripePriceId;
  expect((await send("checkout.session.completed", "evt_retry", session.id)).status).toBe(200);
  expect((await send("checkout.session.completed", "evt_retry", session.id)).status).toBe(200);
  expect((await send("checkout.session.async_payment_succeeded", "evt_second", session.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions).toHaveLength(1);
});

test("purchases retain the originating sandbox, while unmarked orders stay unmarked", async () => {
  try {
    for (const environment of ["LOCAL", "DEV", "SIT", "UAT", "SANDBOX", undefined]) {
      Object.assign(process.env, { APP_ENV: environment === "LOCAL" || !environment ? "DEV" : environment,
        STORAGE_BACKEND: environment === "LOCAL" || !environment ? "local" : "fs", STRIPE_SANDBOX: environment ? "1" : "0" });
      const result = await checkout();
      const { session, subscription, end } = paidSession(result.order);
      expect(session.metadata?.environment).toBe(environment);
      expect(requests.at(-1)?.input.subscription_data?.metadata?.environment).toBe(environment);
      expect(result.order.stripeEnvironment).toBe(environment);
      process.env.STRIPE_SANDBOX = "1";
      expect((await send("checkout.session.completed", "evt_purchase_" + session.id, session.id)).status).toBe(200);
      const data = await store.readProductData();
      const created = data.subscriptions.find(item => item.stripeSubscriptionId === subscription.id);
      expect(created).toBeDefined();
      expect(created?.stripeEnvironment).toBe(environment);
      expect((await store.getLearningOverview(result.buyer.id)).subscriptions[0]).not.toHaveProperty("stripeEnvironment");
      expect((await store.listOperatorOrders({ search: result.order.id }))[0].subscription).not.toHaveProperty("stripeEnvironment");
      if (!environment) {
        const id = "in_historical";
        invoices.set(id, { id, parent: { subscription_details: { subscription: subscription.id } }, currency: "usd",
          amount_paid: result.order.amountMinor, status: "paid", billing_reason: "subscription_cycle",
          lines: { has_more: false, data: [{ period: { start: end, end: end + 180 * 86400 }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice);
        expect((await send("invoice.paid", "evt_historical", id)).status).toBe(200);
        const renewed = (await store.readProductData()).orders.find(order => order.stripeInvoiceId === id);
        expect(renewed?.status).toBe("paid");
        expect(renewed).not.toHaveProperty("stripeEnvironment");
      }
    }
  } finally {
    Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_SANDBOX: "1" });
  }
});

test("one paid Checkout and Invoice reach five receivers, only the owner fulfils on replay", async () => {
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const otherSite = JSON.stringify(await store.readProductData());
  const result = await checkout();
  const { session, subscription, start, end } = paidSession(result.order);
  subscription.metadata = session.metadata!;
  const invoice = { id: "in_shared", parent: { subscription_details: { subscription: subscription.id, metadata: subscription.metadata } },
    currency: "usd", amount_paid: result.order.amountMinor, status: "paid", billing_reason: "subscription_create",
    lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(invoice.id, invoice);
  const owner = await readFile(file, "utf8");
  const events = [["invoice.paid", invoice], ["checkout.session.completed", session]] as const;
  async function deliver() {
    for (const [type, object] of events) {
      const payload = JSON.stringify({ id: "evt_shared_" + object.id, type, livemode: false, data: { object } });
      const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET! });
      const response = await webhook.POST(new Request("https://payment.example.test/api/payment/webhook", {
        method: "POST", body: payload, headers: { "stripe-signature": signature } }));
      expect(response.status).toBe(200);
      const body = await response.json();
      if (process.env.STORAGE_BACKEND === "fs") expect(body).toEqual({ ok: true, ignored: true, reason: "different_environment" });
      else expect(body.ignored).not.toBe(true);
    }
  }
  try {
    await writeFile(file, otherSite);
    for (const receiver of ["DEV", "SIT", "UAT", "SANDBOX"]) {
      Object.assign(process.env, { APP_ENV: receiver, STORAGE_BACKEND: "fs", STRIPE_WEBHOOK_SECRET: "whsec_fixture_" + receiver });
      await deliver();
      expect(await readFile(file, "utf8")).toBe(otherSite);
    }
  } finally {
    Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_WEBHOOK_SECRET: secret });
    await writeFile(file, owner);
  }
  await deliver();
  await deliver();
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.orders).toHaveLength(1);
  expect(overview.orders[0].status).toBe("paid");
  expect(overview.subscriptions).toHaveLength(1);
  expect(overview.entitlements).toHaveLength(1);
});

test("purchase invoice skips only a fully matched Checkout and still records payment, altered evidence cannot change the order", async () => {
  const { order, buyer } = await checkout();
  const { session, subscription, start, end } = paidSession(order);
  subscription.metadata = session.metadata!;
  const invoice = { id: "in_matched", customer: session.customer, parent: { subscription_details: { subscription: subscription.id } },
    status: "paid", billing_reason: "subscription_create", amount_paid: order.amountMinor, currency: "usd",
    lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(invoice.id, invoice);
  session.invoice = invoice;
  expect((await send("checkout.session.completed", "evt_paid_first", session.id)).status).toBe(200);
  const retrieve = stripe.checkout.sessions.retrieve;
  let lookups = 0;
  stripe.checkout.sessions.retrieve = (async (id: string) => { lookups++; return sessions.get(id); }) as typeof retrieve;
  try {
    invoice.amount_paid++;
    expect((await send("invoice.paid", "evt_matched", invoice.id)).status).toBe(400);
    invoice.amount_paid--;
    expect((await send("invoice.paid", "evt_matched", invoice.id)).status).toBe(200);
    expect(lookups).toBe(0);
    expect((await store.getOrderForUser(buyer.id, order.id))?.stripeInvoiceId).toBe(invoice.id);
    session.invoice = null;
    expect((await send("invoice.paid", "evt_recheck", invoice.id)).status).toBe(200);
    expect(lookups).toBe(1);
    expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(1);
  } finally { stripe.checkout.sessions.retrieve = retrieve; }
});

test("CNY 260 against a USD 39 order is rejected on both signed events without granting access", async () => {
  const { buyer, order } = await checkout("science-pc-6");
  const { session, subscription } = paidSession(order);
  Object.assign(session, { currency: "cny", amount_total: 26000 });
  const invoice = { id: "in_cny", parent: { subscription_details: { subscription: subscription.id } }, currency: "cny",
    amount_paid: 26000, status: "paid", billing_reason: "subscription_create" } as Stripe.Invoice;
  invoices.set(invoice.id, invoice);
  for (const [type, id] of [["invoice.paid", invoice.id], ["checkout.session.completed", session.id]]) {
    const response = await send(type, "evt_cny_" + type, id);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_request" });
  }
  expect(await store.getOrderForUser(buyer.id, order.id)).toMatchObject({ status: "pending", currency: "usd", amountMinor: 3900 });
  expect((await store.getLearningOverview(buyer.id)).entitlements).toHaveLength(0);
});

test("invoice before checkout, renewals and cancellation reconcile using current Stripe state", async () => {
  const result = await checkout();
  const { session, subscription, start, end } = paidSession(result.order);
  const invoice = { id: "in_first", parent: { subscription_details: { subscription: subscription.id } }, currency: "usd", amount_paid: result.order.amountMinor, status: "paid", billing_reason: "subscription_create", lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(invoice.id, invoice);
  expect((await send("invoice.paid", "evt_invoice_first", invoice.id)).status).toBe(200);
  expect((await send("checkout.session.completed", "evt_checkout_late", session.id)).status).toBe(200);
  expect((await store.readProductData()).subscriptions.find(s => s.stripeSubscriptionId === subscription.id)).toMatchObject({ stripeEnvironment: "LOCAL" });
  expect((await store.getSubscriptionOverview(result.buyer.id)).subscriptions[0]).not.toHaveProperty("stripeEnvironment");
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions).toHaveLength(1);
  const renewed = { ...invoice, id: "in_renew", billing_reason: "subscription_cycle", lines: { ...invoice.lines, data: [{ ...invoice.lines.data[0], period: { start: end, end: end + 180 * 86400 } }] } } as Stripe.Invoice;
  invoices.set(renewed.id, renewed);
  const invoicePayments = stripe.invoicePayments.list;
  const manual = { ...renewed, id: "in_manual_settlement", billing_reason: "manual" } as Stripe.Invoice;
  invoices.set(manual.id, manual);
  expect((await send("invoice.paid", "evt_manual_settlement", manual.id)).status).toBe(500);
  expect((await store.readProductData()).orders.some(item => item.stripeInvoiceId === manual.id)).toBe(false);
  try {
    stripe.invoicePayments.list = (async () => ({ data: [], has_more: false })) as unknown as typeof invoicePayments;
    expect((await send("invoice.paid", "evt_renew_without_payment", renewed.id)).status).toBe(500);
    expect((await store.readProductData()).orders.some(o => o.stripeInvoiceId === renewed.id)).toBe(false);
  } finally { stripe.invoicePayments.list = invoicePayments; }
  expect((await send("invoice.paid", "evt_renew", renewed.id)).status).toBe(200);
  expect((await store.readProductData()).orders.find(o => o.stripeInvoiceId === renewed.id)).toMatchObject({ stripeEnvironment: "LOCAL" });
  const next = { ...renewed, id: "in_renew_next", lines: { ...renewed.lines, data: [{ ...renewed.lines.data[0],
    period: { start: end + 180 * 86400, end: end + 360 * 86400 } }] } } as Stripe.Invoice;
  invoices.set(next.id, next);
  for (const id of ["evt_renew_next", "evt_renew_next_repeat"]) expect((await send("invoice.paid", id, next.id)).status).toBe(200);
  expect((await store.readProductData()).orders.filter(o => o.stripeInvoiceId === next.id)).toMatchObject([{ stripeEnvironment: "LOCAL", status: "paid" }]);
  subscription.cancel_at_period_end = true;
  expect((await send("customer.subscription.updated", "evt_cancel", subscription.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions[0].cancelAtPeriodEnd).toBe(true);
  subscription.status = "canceled";
  expect((await send("customer.subscription.deleted", "evt_deleted", subscription.id)).status).toBe(200);
  expect((await store.checkEntitlement(result.buyer.id, "epicureanism")).allowed).toBe(false);
  expect((await store.readProductData()).orders.find(order => order.stripeInvoiceId === renewed.id)?.status).toBe("paid");
});

test("free trial invoice does not convert trial into paid subscription", async () => {
  const result = await checkout("everything-pc-6", true);
  const { session, subscription, start, end } = paidSession(result.order, true);
  expect((await send("checkout.session.completed", "evt_trial", session.id)).status).toBe(200);
  invoices.set("in_trial", { id: "in_trial", parent: { subscription_details: { subscription: subscription.id } }, currency: "usd", amount_paid: 0, status: "paid", billing_reason: "subscription_create", lines: { has_more: false, data: [{ period: { start, end } }] } } as unknown as Stripe.Invoice);
  expect((await send("invoice.paid", "evt_trial_invoice", "in_trial")).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions[0].source).toBe("trial");
});

test("failed renewal retains one order through retries and recovery restores access", async () => {
  const result = await checkout();
  const { session, subscription, start, end } = paidSession(result.order);
  await send("checkout.session.completed", "evt_grace_start", session.id);
  subscription.status = "past_due";
  invoices.set("in_failed", { id: "in_failed", parent: { subscription_details: { subscription: subscription.id } }, currency: "usd", amount_paid: 0, amount_due: result.order.amountMinor, status: "open", billing_reason: "subscription_cycle", lines: { has_more: false, data: [{ period: { start: end, end: end + 180 * 86400 }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice);
  expect((await send("invoice.payment_failed", "evt_grace", "in_failed")).status).toBe(200);
  const first = (await store.getLearningOverview(result.buyer.id)).subscriptions[0];
  expect(first.state).toBe("grace");
  const renewalOrders = async () => (await store.readProductData()).orders.filter(order => order.stripeInvoiceId === "in_failed");
  const [failed] = await renewalOrders();
  expect(failed).toMatchObject({ stripeEnvironment: "LOCAL" });
  expect(failed).toMatchObject({ status: "failed", amountMinor: result.order.amountMinor });
  expect(failed.paidAt).toBeUndefined();
  expect((await store.readProductData()).entitlements.some(item => item.sourceOrderId === failed.id)).toBe(false);
  expect((await send("invoice.payment_failed", "evt_grace_again", "in_failed")).status).toBe(200);
  expect(await renewalOrders()).toHaveLength(1);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions[0].validTo).toBe(first.validTo);
  invoices.set("in_failed_replacement", { ...invoices.get("in_failed")!, id: "in_failed_replacement" });
  expect((await send("invoice.payment_failed", "evt_grace_replacement", "in_failed_replacement")).status).toBe(200);
  const failedNotifications = (await store.readProductData()).notifications.filter(item => item.userId === result.buyer.id && item.templateId === "SUB_RENEWAL_FAILED");
  expect(failedNotifications).toHaveLength(1);
  expect(failedNotifications[0].body).toContain((result.order.amountMinor / 100).toFixed(2));
  subscription.status = "active";
  invoices.get("in_failed")!.status = "paid";
  invoices.get("in_failed")!.amount_paid = result.order.amountMinor;
  invoices.get("in_failed")!.status_transitions = { paid_at: end } as Stripe.Invoice.StatusTransitions;
  expect((await send("invoice.paid", "evt_recovery", "in_failed")).status).toBe(200);
  expect((await send("invoice.payment_failed", "evt_stale_after_payment", "in_failed")).status).toBe(200);
  const recovered = await renewalOrders();
  expect(recovered[0]).toMatchObject({ stripeEnvironment: "LOCAL" });
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({ id: failed.id, status: "paid", paidAt: new Date(end * 1000).toISOString() });
  expect((await store.readProductData()).entitlements.some(item => item.sourceOrderId === failed.id && item.state === "active")).toBe(true);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions[0].state).toBe("active");
  expect(start).toBeLessThan(end);
});

test("each paid renewal keeps its own order and notice when the initial invoice arrives late", async () => {
  const result = await checkout();
  const { session, subscription, start, end } = paidSession(result.order);
  const initial = { id: "in_late_initial", customer: subscription.customer, parent: { subscription_details: { subscription: subscription.id } }, currency: "usd", amount_paid: result.order.amountMinor, amount_due: result.order.amountMinor, status: "paid", billing_reason: "subscription_create", lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(initial.id, initial);
  session.invoice = initial.id;
  expect((await send("checkout.session.completed", "evt_late_initial_checkout", session.id)).status).toBe(200);

  async function sendInvoice(invoice: Stripe.Invoice, eventId: string, legacyShape = false) {
    const object = legacyShape
      ? { id: invoice.id, subscription: subscription.id }
      : { id: invoice.id, parent: { subscription_details: { subscription: subscription.id } } };
    const payload = JSON.stringify({ id: eventId, type: "invoice.paid", data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    return webhook.POST(new Request("https://payment.example.test/api/payment/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }));
  }

  const periodSeconds = 180 * 86400;
  const counts: number[] = [];
  for (const cycle of [1, 2]) {
    const periodStart = end + (cycle - 1) * periodSeconds;
    const periodEnd = end + cycle * periodSeconds;
    const renewal = { ...initial, id: `in_late_cycle_${cycle}`, billing_reason: "subscription_cycle", lines: { ...initial.lines, data: [{ ...initial.lines.data[0], period: { start: periodStart, end: periodEnd } }] } } as Stripe.Invoice;
    invoices.set(renewal.id, renewal);
    subscription.items.data[0].current_period_start = periodStart;
    subscription.items.data[0].current_period_end = periodEnd;
    expect((await sendInvoice(renewal, `evt_late_cycle_${cycle}`, cycle === 2)).status).toBe(200);
    counts.push((await store.readProductData()).notifications.filter(item => item.userId === result.buyer.id && item.templateId === "SUB_RENEWAL_SUCCESS").length);
  }

  const secondCycleStart = end + periodSeconds, secondCycleEnd = end + 2 * periodSeconds;
  await store.applyVerifiedStripeEvent({ id: "evt_late_cycle_2_alt", type: "invoice.paid", action: "invoice", subscriptionId: subscription.id,
    customerId: String(subscription.customer),
    invoicePrice: { id: result.order.price!.stripePriceId, billingPeriod: result.order.price!.billingPeriod! },
    invoiceId: "in_late_cycle_2_alt", amountMinor: result.order.amountMinor, currency: "usd", status: "paid", billingReason: "subscription_cycle",
    subscriptionStatus: "active", cancelAtPeriodEnd: false, periodStart: new Date(secondCycleStart * 1000).toISOString(), periodEnd: new Date(secondCycleEnd * 1000).toISOString() });
  expect((await store.readProductData()).notifications.filter(item => item.userId === result.buyer.id && item.templateId === "SUB_RENEWAL_SUCCESS")).toHaveLength(2);

  expect((await sendInvoice(initial, "evt_late_initial_invoice")).status).toBe(200);
  const data = await store.readProductData();
  const orders = data.orders.filter(item => item.stripeSubscriptionId === subscription.id);
  expect(counts).toEqual([1, 2]);
  expect(data.notifications.filter(item => item.userId === result.buyer.id && item.templateId === "SUB_RENEWAL_SUCCESS")).toHaveLength(2);
  expect(orders.filter(item => [initial.id, "in_late_cycle_1", "in_late_cycle_2", "in_late_cycle_2_alt"].includes(item.stripeInvoiceId || ""))).toHaveLength(4);
  expect(orders.find(item => item.id === result.order.id)?.stripeInvoiceId).toBe(initial.id);
});

async function upgradeSource(months: 6 | 12 = 6) {
  const result = await checkout(`european-humanities-pc-${months}`);
  const remote = paidSession(result.order);
  expect((await send("checkout.session.completed", "evt_source_" + result.order.id, remote.session.id)).status).toBe(200);
  const source = (await store.getLearningOverview(result.buyer.id)).subscriptions[0];
  return { ...result, ...remote, source };
}

async function hydrateQuoteWithJsonbKeyOrder(quoteId: string) {
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  const original = data.quotes.find((quote: { id: string }) => quote.id === quoteId);
  const payload = structuredClone(original);
  // JSONB does not retain insertion order. Exercise the same ORM hydration
  // used by the deployed store with the provider snapshot's keys reordered.
  payload.upgradeProration = Object.fromEntries(Object.entries(payload.upgradeProration).sort(([a], [b]) => a.length - b.length || a.localeCompare(b)));
  expect(payload.upgradeProration).toEqual(original.upgradeProration);
  expect(JSON.stringify(payload.upgradeProration)).not.toBe(JSON.stringify(original.upgradeProration));
  // The fixture supplies the quote independently of other columns used by the ORM.
  await hydrateOrmFromSql(data, { query: async sql => ({ rows: sql.includes("FROM orm_rows") ? [{ table_name: "quotes", id: quoteId, payload }] : [] }) });
  const hydrated = data.quotes.find((row: { id: string }) => row.id === quoteId);
  expect(JSON.stringify(hydrated.upgradeProration)).toBe(JSON.stringify(payload.upgradeProration));
  await writeFile(file, JSON.stringify(data));
}

test("fresh upgrade quotes remain payable after JSONB field reordering while changed values remain rejected", async () => {
  const source = await upgradeSource();
  const { quote } = await store.createUpgradeQuote(source.buyer.id, source.source.id);
  await hydrateQuoteWithJsonbKeyOrder(quote.id);
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  const count = updates.length;
  for (const field of ["itemId", "periodStart", "periodEnd", "billingCycleAnchor", "debitMinor", "creditMinor", "adjustmentsMinor", "invoiceTotalMinor", "amountDueMinor"]) {
    const changed = structuredClone(persisted);
    const snapshot = changed.quotes.find((item: { id: string }) => item.id === quote.id).upgradeProration;
    snapshot[field] = typeof snapshot[field] === "number" ? snapshot[field] + 1 : snapshot[field] + "_changed";
    await writeFile(file, JSON.stringify(changed));
    await expect(payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
    expect(updates).toHaveLength(count);
    expect((await store.getLearningOverview(source.buyer.id)).orders).toHaveLength(1);
  }
  await writeFile(file, JSON.stringify(persisted));
  const result = await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(result.order).toMatchObject({ status: "paid", amountMinor: quote.amountMinor });
  expect((await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request())).order.id).toBe(result.order.id);
  expect(updates).toHaveLength(count + 1);
  expect(source.subscription.billing_cycle_anchor).toBe(source.start);
  expect(source.subscription.items.data[0].current_period_end).toBe(source.end);
});

async function purchaseCheckoutRoute() {
  const bundle = await build({ entryPoints: [path.join(cwd, "app/api/purchase/checkout/route.ts")], bundle: true, write: false, platform: "node", format: "cjs", external: ["next/server"], plugins: [{ name: "checkout-session", setup(b) {
    b.onResolve({ filter: /services\/(productAuth|paymentService|paymentHttp)$/ }, args => ({ path: args.path, namespace: "mock-checkout" }));
    b.onLoad({ filter: /.*/, namespace: "mock-checkout" }, args => ({ contents: args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.stripeUpgradeCheckoutApi.user}" : args.path.endsWith("paymentHttp") ? "export const paymentFailure=(...args)=>globalThis.stripeUpgradeCheckoutApi.paymentFailure(...args)" : "export const startPayment=(...args)=>globalThis.stripeUpgradeCheckoutApi.payment.startPayment(...args); export const resumePendingPayment=(...args)=>globalThis.stripeUpgradeCheckoutApi.payment.resumePendingPayment(...args)" }));
  } }] });
  const routeModule = { exports: {} as { POST: (request: Request) => Promise<Response> } };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(path.join(cwd, "package.json")), routeModule, routeModule.exports);
  return routeModule.exports;
}

test("ordinary preview is pinned, scoped to the owner and only requested on a new quote", async () => {
  const buyer = await user(), original = stripe.invoices.createPreview;
  const calls: Stripe.InvoiceCreatePreviewParams[] = [];
  stripe.invoices.createPreview = (async (input: Stripe.InvoiceCreatePreviewParams, options: Stripe.RequestOptions) => {
    calls.push(input);
    expect(options.maxNetworkRetries).toBe(0);
    expect(options.timeout).toBe(5000);
    return purchasePreview(catalog.get(chinese)!.id, 3900, 1791849600, 1807574400 + calls.length);
  }) as typeof original;
  try {
    const { quote } = await store.createQuote(buyer.id, chinese);
    expect(calls).toEqual([{ currency: "usd", subscription_details: { items: [{ price: quote.price!.stripePriceId, quantity: 1 }] } }]);
    for (let i = 0; i < 2; i++) expect((await store.getQuoteForUser(buyer.id, quote.id))?.quote.stripeSubscriptionPreview).toEqual(quote.stripeSubscriptionPreview);
    expect(await store.getQuoteForUser((await user()).id, quote.id)).toBeNull();
    expect(calls).toHaveLength(1);
    await store.editProductData(data => { data.quotes.find(q => q.id === quote.id)!.expiresAt = new Date(0).toISOString(); });
    expect(await store.getQuoteForUser(buyer.id, quote.id)).toBeNull();
    const next = await store.createQuote(buyer.id, chinese);
    expect(next.quote.stripeSubscriptionPreview?.periodEnd).toBe(1807574402);
    await store.editProductData(data => { delete data.quotes.find(q => q.id === next.quote.id)!.stripeSubscriptionPreview; });
    const count = requests.length;
    await expect(payment.startPayment(buyer, { quoteId: next.quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
    expect(requests).toHaveLength(count);
  } finally { stripe.invoices.createPreview = original; }
});

test("preview outages prevent new quotes but allow an existing Checkout to resume", async () => {
  const first = await checkout(chinese), buyer = await user(), original = stripe.invoices.createPreview;
  const count = requests.length;
  try {
    for (const statusCode of [408, 429, 500]) {
      stripe.invoices.createPreview = (async () => { throw Object.assign(new Error("mock timeout"), { statusCode }); }) as typeof original;
      await expect(store.createQuote(buyer.id, chinese)).rejects.toMatchObject({ code: "payment_unavailable" });
    }
    expect((await store.readProductData()).quotes.some(q => q.userId === buyer.id)).toBe(false);
    const recovery = await store.createQuote(first.buyer.id, chinese);
    expect(recovery.resumePending).toBe(true);
    expect(recovery.quote.id).toBe(first.quote.id);
    const result = await payment.resumePendingPayment(first.buyer, { quoteId: recovery.quote.id, resumeOnly: true }, request());
    expect(result.checkoutUrl).toBe(first.checkoutUrl);
    expect(requests).toHaveLength(count);
  } finally { stripe.invoices.createPreview = original; }
});

test("pending purchases preserve different Categories, resume the same Checkout and replace overlapping plans", async () => {
  const first = await checkout("science-pc-6");
  const buyer = first.buyer;
  const start = (quoteId: string) => payment.startPayment(buyer, { quoteId, consents: consent }, request());
  const other = await start((await store.createQuote(buyer.id, "chinese-humanities-pc-6")).quote.id);
  expect((await orderPayments.listManagedOrders(buyer.id)).filter(order => order.status === "pending")).toHaveLength(2);
  const same = await store.createQuote(buyer.id, "science-pc-6");
  expect(same.resumePending).toBe(true);
  const count = requests.length;
  const state = { user: null as typeof buyer | null, payment, paymentFailure };
  (globalThis as any).stripeUpgradeCheckoutApi = state;
  try {
    const route = await purchaseCheckoutRoute();
    const resume = (origin = "https://payment.example.test") => route.POST(new Request(request().url, { method: "POST", headers: { origin }, body: JSON.stringify({ quoteId: same.quote.id, resumeOnly: true }) }));
    expect((await resume()).status).toBe(401);
    state.user = await user();
    const changed = await resume();
    expect(changed.status).toBe(409);
    const body = await changed.json();
    expect(body).toMatchObject({ ok: false, code: "subscription_changed" });
    expect(body.subscriptionId).toBeUndefined();
    expect(body.checkoutUrl).toBeUndefined();
    state.user = buyer;
    expect((await resume("https://foreign.invalid")).status).toBe(403);
    expect(await (await resume()).json()).toEqual({ ok: true, checkoutUrl: first.checkoutUrl });
  } finally { delete (globalThis as any).stripeUpgradeCheckoutApi; }
  expect((await start(same.quote.id)).order.id).toBe(first.order.id);
  expect(requests).toHaveLength(count);
  const longer = await start((await store.createQuote(buyer.id, "science-pc-12")).quote.id);
  expect(longer.order.id).not.toBe(first.order.id);
  expect(sessions.get(first.order.stripeCheckoutSessionId!)!.status).toBe("expired");
  expect(await store.getOrderForUser(buyer.id, first.order.id)).toMatchObject({
    closureReason: "replaced_by_new_order", replacementOrderId: longer.order.id,
    closureIntent: { actorId: buyer.id, reason: "replaced_by_new_order" }, closedAt: expect.any(String),
  });
  expect(sessions.get(other.order.stripeCheckoutSessionId!)!.status).toBe("open");
  const everything = await start((await store.createQuote(buyer.id, "everything-pc-6")).quote.id);
  expect(everything.order.planId).toBe("everything-pc-6");
  expect(sessions.get(longer.order.stripeCheckoutSessionId!)!.status).toBe("expired");
  expect(sessions.get(other.order.stripeCheckoutSessionId!)!.status).toBe("expired");
  expect((await orderPayments.listManagedOrders(buyer.id)).filter(order => order.status === "pending")).toHaveLength(1);
});

test("a new price replaces its old Checkout even when the plan and term match", async () => {
  const original = await checkout("science-pc-6"), oldPrice = catalog.get("science-pc-6")!;
  catalog.set("science-pc-6", { ...oldPrice, id: "price_science_changed", unit_amount: 4250 });
  try {
    const next = await store.createQuote(original.buyer.id, "science-pc-6");
    expect(next.resumePending).toBe(false);
    expect(await payment.resumePendingPayment(original.buyer, { quoteId: next.quote.id }, request())).toEqual({ checkoutUrl: null });
    expect(sessions.get(original.order.stripeCheckoutSessionId!)!.status).toBe("open");
    const replacement = await payment.startPayment(original.buyer, { quoteId: next.quote.id, consents: consent }, request());
    expect(replacement.order).toMatchObject({ status: "pending", amountMinor: 4250 });
    expect((await store.getOrderForUser(original.buyer.id, original.order.id))?.status).toBe("canceled");
  } finally { catalog.set("science-pc-6", oldPrice); }
});

test("two simultaneous quoted purchases reserve one order before Stripe resolves", async () => {
  const buyer = await user();
  const [first, second] = await Promise.all([store.createQuote(buyer.id, "science-pc-6"), store.createQuote(buyer.id, "science-pc-6")]);
  const start = (quoteId: string) => payment.startPayment(buyer, { quoteId, consents: consent }, request());
  const before = requests.length, create = stripe.checkout.sessions.create;
  let release!: () => void, markEntered!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => { markEntered(); await paused; return create(...args); }) as typeof create;
  const starting = start(first.quote.id);
  try {
    await Promise.race([entered, starting]);
    await expect(start(second.quote.id)).rejects.toMatchObject({ code: "payment_pending" });
  } finally { stripe.checkout.sessions.create = create; release(); }
  const initial = await starting;
  expect((await start(second.quote.id)).order.id).toBe(initial.order.id);
  expect(requests).toHaveLength(before + 1);
});

test("processing, unknown and concurrently paid Checkouts block replacement without canceling another order", async () => {
  const first = await checkout("science-pc-6"), buyer = first.buyer;
  const start = (quoteId: string) => payment.startPayment(buyer, { quoteId, consents: consent }, request());
  const other = await start((await store.createQuote(buyer.id, "chinese-humanities-pc-6")).quote.id);
  const before = requests.length, quote = (await store.createQuote(buyer.id, "everything-pc-6")).quote;
  const session = sessions.get(first.order.stripeCheckoutSessionId!)!;
  const otherSession = sessions.get(other.order.stripeCheckoutSessionId!)!;
  session.payment_intent = { id: "pi_processing_replacement", status: "processing" } as Stripe.PaymentIntent;
  await expect(start(quote.id)).rejects.toMatchObject({ code: "payment_pending", blockingOrderId: first.order.id, checkSubscription: true });
  session.payment_intent = null;
  sessions.delete(session.id);
  try { await expect(start(quote.id)).rejects.toMatchObject({ code: "payment_pending", blockingOrderId: first.order.id, checkSubscription: false }); }
  finally { sessions.set(session.id, session); }
  expect(otherSession.status).toBe("open");
  const expire = stripe.checkout.sessions.expire;
  stripe.checkout.sessions.expire = (async () => { paidSession(other.order); throw new Error("payment completed"); }) as typeof expire;
  try { await expect(start(quote.id)).rejects.toMatchObject({ code: "quote_expired", blockingOrderId: other.order.id }); }
  finally { stripe.checkout.sessions.expire = expire; }
  expect(requests).toHaveLength(before);
  expect(session.status).toBe("open");
  expect((await store.getOrderForUser(buyer.id, other.order.id))?.status).toBe("paid");
});

test("upgrade Continue API accepts both DEV website hosts behind a proxy without changing the billing period", async () => {
  const state = { user: null as Awaited<ReturnType<typeof user>> | null, payment, paymentFailure };
  (globalThis as any).stripeUpgradeCheckoutApi = state;
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  try {
    const route = await purchaseCheckoutRoute();
    for (const [browserOrigin, serverOrigin] of [["https://ilovelearningguide.com", "https://www.ilovelearningguide.com"], ["https://www.ilovelearningguide.com", "https://ilovelearningguide.com"]]) {
      process.env.NEXT_PUBLIC_APP_URL = configured;
      const source = await upgradeSource();
      const { quote } = await store.createUpgradeQuote(source.buyer.id, source.source.id);
      await hydrateQuoteWithJsonbKeyOrder(quote.id);
      state.user = source.buyer;
      process.env.NEXT_PUBLIC_APP_URL = serverOrigin;
      const invoke = (origin: string) => route.POST(new Request("http://localhost:8080/api/purchase/checkout", { method: "POST",
        headers: { "content-type": "application/json", origin, "x-forwarded-host": new URL(origin).host, "x-forwarded-proto": "https" },
        body: JSON.stringify({ quoteId: quote.id, consents: consent }) }));
      const count = updates.length;
      const rejected = await invoke("https://attacker.invalid");
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({ ok: false, code: "origin_mismatch" });
      expect(updates).toHaveLength(count);
      expect((await store.getLearningOverview(source.buyer.id)).orders).toHaveLength(1);
      const response = await invoke(browserOrigin);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ ok: true, order: { status: "paid", checkoutOrigin: browserOrigin, amountMinor: quote.amountMinor } });
      expect(body.checkoutUrl).toMatch(/^\/en-GB\/account\/my-learning\/subscription\?orderId=/);
      expect(updates).toHaveLength(count + 1);
      expect(updates.at(-1)?.input.billing_cycle_anchor).toBe("unchanged");
      expect(source.subscription.billing_cycle_anchor).toBe(source.start);
      expect(source.subscription.items.data[0].current_period_end).toBe(source.end);
      expect((await invoke(browserOrigin)).status).toBe(200);
      expect(updates).toHaveLength(count + 1);
      state.user = null;
      expect((await invoke(browserOrigin)).status).toBe(401);
    }
  } finally {
    process.env.NEXT_PUBLIC_APP_URL = configured;
    delete (globalThis as any).stripeUpgradeCheckoutApi;
  }
});

for (const months of [6, 12] as const) test(`Stripe previews and upgrades the original ${months}-month subscription without moving its period`, async () => {
  const result = await upgradeSource(months), checkoutCount = requests.length;
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  expect(quote.amountMinor).toBe(3586);
  expect(quote.upgradePrice).toBeUndefined();
  expect(quote.upgradeProration?.creditMinor).toBe(1200);
  expect(previews.at(-1)?.subscription_details).toMatchObject({ billing_cycle_anchor: "unchanged", proration_behavior: "always_invoice", items: [{ id: result.subscription.items.data[0].id, price: `price_everything-pc-${months}`, quantity: 1 }] });
  const upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(requests).toHaveLength(checkoutCount);
  expect(upgraded.checkoutUrl).toContain("/account/my-learning/subscription?orderId=");
  expect(upgraded.order.stripeInvoiceId).toBeTruthy();
  expect(updates.at(-1)?.input).toMatchObject({ billing_cycle_anchor: "unchanged", payment_behavior: "pending_if_incomplete", proration_behavior: "always_invoice", proration_date: quote.upgradeProration?.prorationDate });
  expect(result.subscription.items.data[0].price.id).toBe(`price_everything-pc-${months}`);
  expect((await send("invoice.paid", `evt_upgrade_paid_${months}`, upgraded.order.stripeInvoiceId!)).status).toBe(200);
  expect((await send("invoice.paid", `evt_upgrade_paid_${months}`, upgraded.order.stripeInvoiceId!)).status).toBe(200);
  const overview = await store.getLearningOverview(result.buyer.id);
  const active = overview.subscriptions.filter(item => item.state === "active");
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({ stripeSubscriptionId: result.subscription.id, stripeCustomerId: result.source.stripeCustomerId, validFrom: result.source.validFrom, validTo: result.source.validTo });
  expect(overview.orders).toHaveLength(2);
  expect(result.subscription.billing_cycle_anchor).toBe(result.start);
  expect(result.subscription.items.data[0].current_period_end).toBe(result.end);
  const before = updates.length;
  expect((await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).order.id).toBe(upgraded.order.id);
  expect(updates).toHaveLength(before);
  // A later recurring invoice renews Everything, rather than restoring Category.
  const renewal = { id: "in_after_upgrade_" + months, parent: { subscription_details: { subscription: result.subscription.id } }, currency: "usd", amount_paid: months === 6 ? 9900 : 19800, status: "paid", billing_reason: "subscription_cycle", lines: { has_more: false, data: [{ period: { start: result.end, end: result.end + 180 * 86400 }, pricing: { price_details: { price: `price_everything-pc-${months}` } } }] } } as unknown as Stripe.Invoice;
  invoices.set(renewal.id, renewal);
  result.subscription.items.data[0].current_period_start = result.end;
  result.subscription.items.data[0].current_period_end = result.end + 180 * 86400;
  expect((await send("invoice.paid", "evt_renew_after_upgrade_" + months, renewal.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(item => item.state === "active")?.scope).toBe("everything");
  expect((await send("invoice.paid", `evt_delayed_upgrade_${months}`, upgraded.order.stripeInvoiceId!)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).orders).toHaveLength(3);
});

test("a second Category invalidates a previous upgrade preview before Stripe is changed", async () => {
  const result = await upgradeSource();
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  const secondQuote = await store.createQuote(result.buyer.id, "science-pc-12");
  const second = await payment.startPayment(result.buyer, { quoteId: secondQuote.quote.id, consents: consent }, request());
  const secondPaid = paidSession(second.order);
  expect((await send("checkout.session.completed", "evt_multi_second", secondPaid.session.id)).status).toBe(200);
  const count = updates.length;
  await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "upgrade_unavailable" });
  expect(updates).toHaveLength(count);
});

test("declined or authentication-required upgrade keeps Category, reserves one invoice and fulfils once after payment", async () => {
  const result = await upgradeSource();
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true;
  let upgraded: Awaited<ReturnType<typeof payment.startPayment>>;
  try { upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request()); } finally { upgradePaymentPending = false; }
  expect(upgraded.checkoutUrl).toContain("https://invoice.stripe.test/");
  const invoice = invoices.get(upgraded.order.stripeInvoiceId!)!, count = updates.length;
  expect((await store.createQuote(result.buyer.id, "science-pc-6")).resumePending).toBe(false);
  await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toMatchObject({ code: "upgrade_in_progress" });
  expect((await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).checkoutUrl).toBe(upgraded.checkoutUrl);
  expect(updates).toHaveLength(count);
  expect((await send("invoice.payment_failed", "evt_upgrade_failed", invoice.id)).status).toBe(200);
  const current = (await store.getLearningOverview(result.buyer.id)).subscriptions.filter(item => item.state === "active");
  expect(current).toHaveLength(1); expect(current[0].scope).toBe("category");
  result.subscription.pending_update = null;
  result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
  invoice.status = "paid"; invoice.amount_paid = invoice.amount_due;
  expect((await send("invoice.paid", "evt_upgrade_recovered", invoice.id)).status).toBe(200);
  expect((await send("invoice.paid", "evt_upgrade_recovered", invoice.id)).status).toBe(200);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.orders.filter(item => item.kind === "upgrade")).toHaveLength(1);
  expect(overview.subscriptions.filter(item => item.state === "active")[0].scope).toBe("everything");
});

test("voided pending upgrade releases its reservation without extending or removing Category", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true;
  let upgraded: Awaited<ReturnType<typeof payment.startPayment>>;
  try { upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request()); } finally { upgradePaymentPending = false; }
  const invoice = invoices.get(upgraded.order.stripeInvoiceId!)!;
  invoice.status = "void"; result.subscription.pending_update = null;
  expect((await send("invoice.voided", "evt_upgrade_void", invoice.id)).status).toBe(200);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.orders.find(item => item.id === upgraded.order.id)?.status).toBe("canceled");
  expect(overview.subscriptions[0]).toMatchObject({ scope: "category", state: "active", validTo: result.source.validTo });
  await store.createQuote(result.buyer.id, "science-pc-6");
});

test("upgrade reconciles an expired Category Checkout when its expiration webhook was missed", async () => {
  const result = await upgradeSource();
  const abandoned = await store.createQuote(result.buyer.id, "science-pc-6");
  const pending = await payment.startPayment(result.buyer, { quoteId: abandoned.quote.id, consents: consent }, request());
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  sessions.get(pending.order.stripeCheckoutSessionId!)!.status = "expired";
  const count = updates.length;
  const upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(upgraded.order.status).toBe("paid");
  expect(updates).toHaveLength(count + 1);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.orders.find(order => order.id === pending.order.id)?.status).toBe("canceled");
  expect(overview.subscriptions.filter(item => item.state === "active")).toHaveLength(1);
  expect(overview.subscriptions.find(item => item.state === "active")?.scope).toBe("everything");
  expect((await send("checkout.session.expired", "evt_late_expired_" + pending.order.id, pending.order.stripeCheckoutSessionId!)).status).toBe(200);
  expect((await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).order.id).toBe(upgraded.order.id);
  expect(updates).toHaveLength(count + 1);
});

test("an open Category Checkout still blocks upgrade without changing either payment", async () => {
  const result = await upgradeSource();
  const abandoned = await store.createQuote(result.buyer.id, "science-pc-6");
  const pending = await payment.startPayment(result.buyer, { quoteId: abandoned.quote.id, consents: consent }, request());
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id), count = updates.length;
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "upgrade_in_progress", status: 409 });
  expect(updates).toHaveLength(count);
  expect((await store.getLearningOverview(result.buyer.id)).orders.find(order => order.id === pending.order.id)?.status).toBe("pending");
});

test("completed Category Checkout without a webhook is fulfilled before rejecting the now-ineligible upgrade", async () => {
  const result = await upgradeSource();
  const second = await store.createQuote(result.buyer.id, "science-pc-6");
  const pending = await payment.startPayment(result.buyer, { quoteId: second.quote.id, consents: consent }, request());
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id), count = updates.length;
  paidSession(pending.order);
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "upgrade_unavailable" });
  expect(updates).toHaveLength(count);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.orders.find(order => order.id === pending.order.id)?.status).toBe("paid");
  expect(overview.subscriptions.filter(item => item.state === "active")).toHaveLength(2);
});

test("upgrade recovery fails closed on provider errors or mismatched Checkout ownership and leaves other users untouched", async () => {
  const result = await upgradeSource();
  const abandoned = await store.createQuote(result.buyer.id, "science-pc-6");
  const pending = await payment.startPayment(result.buyer, { quoteId: abandoned.quote.id, consents: consent }, request());
  const session = sessions.get(pending.order.stripeCheckoutSessionId!)!;
  session.status = "expired";
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id), count = updates.length;
  const retrieve = stripe.checkout.sessions.retrieve;
  stripe.checkout.sessions.retrieve = (async () => { throw new Error("Stripe unavailable"); }) as typeof retrieve;
  try {
    await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("Stripe unavailable");
  } finally { stripe.checkout.sessions.retrieve = retrieve; }
  const originalUserId = session.metadata!.userId;
  session.metadata!.userId = "another-user";
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("Checkout identity mismatch");
  session.metadata!.userId = originalUserId;
  expect(updates).toHaveLength(count);
  expect((await store.getLearningOverview(result.buyer.id)).orders.find(order => order.id === pending.order.id)?.status).toBe("pending");
  const other = await upgradeSource();
  const otherQuote = await store.createUpgradeQuote(other.buyer.id, other.source.id);
  await payment.startPayment(other.buyer, { quoteId: otherQuote.quote.id, consents: consent }, request());
  expect((await store.getLearningOverview(result.buyer.id)).orders.find(order => order.id === pending.order.id)?.status).toBe("pending");
});

test("upgrade checkout API recovers expired Category reservations in both locales and retains open-payment and authentication checks", async () => {
  const state = { user: null as Awaited<ReturnType<typeof user>> | null, payment, paymentFailure };
  (globalThis as any).stripeUpgradeCheckoutApi = state;
  try {
    const route = await purchaseCheckoutRoute();
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const result = await upgradeSource();
      state.user = { ...result.buyer, locale };
      const abandoned = await store.createQuote(result.buyer.id, "science-pc-6");
      const pending = await payment.startPayment(result.buyer, { quoteId: abandoned.quote.id, consents: consent }, request());
      const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id), count = updates.length;
      const invoke = (quoteId = quote.id) => route.POST(new Request(request(), { headers: { origin: "https://payment.example.test", "content-type": "application/json" }, body: JSON.stringify({ quoteId, locale, consents: consent }) }));
      const conflict = await invoke();
      expect(conflict.status).toBe(409);
      const failure = await conflict.json();
      expect(failure).toMatchObject({ ok: false, code: "upgrade_in_progress", blockingOrderId: pending.order.id });
      expect(updates).toHaveLength(count);
      sessions.get(pending.order.stripeCheckoutSessionId!)!.status = "expired";
      expect((await invoke()).status).toBe(200);
      expect((await invoke()).status).toBe(200);
      expect(updates).toHaveLength(count + 1);
      state.user = null;
      expect((await invoke()).status).toBe(401);
    }
  } finally { delete (globalThis as any).stripeUpgradeCheckoutApi; }
});

test("a Category with historical renewal orders still previews against its verified original recurring Price", async () => {
  const result = await upgradeSource();
  await store.editProductData(data => { delete data.orders.find(o => o.id === result.order.id)!.price!.billingPeriod; });
  const renewal = { id: "in_category_before_upgrade", parent: { subscription_details: { subscription: result.subscription.id } }, currency: "usd", amount_paid: result.order.amountMinor, status: "paid", billing_reason: "subscription_cycle", lines: { has_more: false, data: [{ period: { start: result.start, end: result.end }, pricing: { price_details: { price: result.order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(renewal.id, renewal);
  expect((await send("invoice.paid", "evt_category_before_upgrade", renewal.id)).status).toBe(200);
  const latest = (await store.getLearningOverview(result.buyer.id)).orders[0];
  expect(latest.price).toBeUndefined();
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  expect(quote.upgradeProration?.sourcePriceId).toBe(result.order.price!.stripePriceId);
  expect((await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).order.status).toBe("paid");
});

test("a legacy paid Stripe Category without a Price snapshot or app marker upgrades using its verified original Checkout", async () => {
  const result = await upgradeSource();
  delete result.session.metadata!.app;
  delete result.subscription.metadata.app;
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  delete data.orders.find((item: { id: string }) => item.id === result.order.id).price;
  // Legacy fulfilment used local callback time instead of Stripe period bounds.
  const oldSource = data.subscriptions.find((item: { id: string }) => item.id === result.source.id);
  oldSource.validFrom = new Date((result.start + 4) * 1000).toISOString();
  oldSource.validTo = new Date((result.end + 4) * 1000).toISOString();
  await writeFile(file, JSON.stringify(data));
  const original = JSON.parse(await readFile(file, "utf8"));
  const count = updates.length;
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  expect(quote.upgradeProration).toMatchObject({ sourcePriceId: result.order.price!.stripePriceId, periodEnd: result.end, amountDueMinor: 3586 });
  expect(updates).toHaveLength(count);
  await hydrateQuoteWithJsonbKeyOrder(quote.id);
  const afterQuote = JSON.parse(await readFile(file, "utf8"));
  expect(afterQuote.orders).toEqual(original.orders);
  expect(afterQuote.subscriptions).toEqual(original.subscriptions);
  const changed = structuredClone(afterQuote);
  changed.subscriptions.find((item: { id: string }) => item.id === result.source.id).validTo = new Date((result.end + 5) * 1000).toISOString();
  await writeFile(file, JSON.stringify(changed));
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  expect(updates).toHaveLength(count);
  await writeFile(file, JSON.stringify(afterQuote));
  let upgrade: Awaited<ReturnType<typeof payment.startPayment>>;
  upgradePaymentPending = true;
  try { upgrade = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request()); }
  finally { upgradePaymentPending = false; }
  const invoice = invoices.get(upgrade.order.stripeInvoiceId!)!;
  invoice.status = "paid"; invoice.amount_paid = invoice.amount_due;
  result.subscription.pending_update = null;
  result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
  expect((await send("invoice.paid", "evt_legacy_native_upgrade", invoice.id)).status).toBe(200);
  expect((await send("invoice.paid", "evt_legacy_native_upgrade", invoice.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(item => item.scope === "everything")?.validTo).toBe(new Date(result.end * 1000).toISOString());
});

test("cancelled renewal during a pending upgrade is preserved after payment, with the original end date", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true;
  let upgraded: Awaited<ReturnType<typeof payment.startPayment>>;
  try { upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request()); } finally { upgradePaymentPending = false; }
  result.subscription.cancel_at_period_end = true;
  expect((await send("customer.subscription.updated", "evt_pending_cancel_renewal", result.subscription.id)).status).toBe(200);
  expect((await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).checkoutUrl).toBe(upgraded.checkoutUrl);
  const invoice = invoices.get(upgraded.order.stripeInvoiceId!)!;
  invoice.status = "paid"; invoice.amount_paid = invoice.amount_due;
  result.subscription.pending_update = null; result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
  expect((await send("invoice.paid", "evt_paid_after_renewal_cancel", invoice.id)).status).toBe(200);
  const everything = (await store.getLearningOverview(result.buyer.id)).subscriptions.find(item => item.scope === "everything");
  expect(everything).toMatchObject({ state: "cancel_at_period_end", cancelAtPeriodEnd: true, validTo: result.source.validTo });
});

test("lost Stripe update response is recovered through its invoice without charging again", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  loseUpgradeResponse = true;
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("response lost");
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.quotes.find((item: { id: string }) => item.id === quote.id).expiresAt = "2000-01-01T00:00:00Z";
  await writeFile(file, JSON.stringify(data));
  const count = updates.length;
  const recovered = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(recovered.order.status).toBe("paid"); expect(updates).toHaveLength(count);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.filter(item => item.state === "active")[0].scope).toBe("everything");
});

test("a signed invoice arriving before the update response associates and fulfils the reserved order once", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  webhookBeforeUpgradeResponse = true;
  const upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(upgraded.order.status).toBe("paid");
  expect(overview.orders.filter(item => item.kind === "upgrade")).toHaveLength(1);
  expect(overview.subscriptions.filter(item => item.scope === "everything")).toHaveLength(1);
});

test("an invoice with a wrong amount or customer never grants Everything and can be retried after correction", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true;
  let upgraded: Awaited<ReturnType<typeof payment.startPayment>>;
  try { upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request()); } finally { upgradePaymentPending = false; }
  const invoice = invoices.get(upgraded.order.stripeInvoiceId!)!;
  result.subscription.pending_update = null; result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
  invoice.status = "paid"; invoice.amount_paid = invoice.amount_due; invoice.amount_due = 1;
  expect((await send("invoice.paid", "evt_upgrade_mismatch", invoice.id)).status).toBe(400);
  invoice.amount_due = quote.amountMinor; const customer = invoice.customer; invoice.customer = "cus_wrong";
  expect((await send("invoice.paid", "evt_upgrade_mismatch", invoice.id)).status).toBe(400);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.filter(item => item.scope === "everything")).toHaveLength(0);
  invoice.customer = customer;
  expect((await send("invoice.paid", "evt_upgrade_mismatch", invoice.id)).status).toBe(200);
});

test("Stripe preview failure and an expired quote cannot fall back to a fixed fee or create a charge", async () => {
  const result = await upgradeSource(), before = updates.length;
  const preview = stripe.invoices.createPreview;
  stripe.invoices.createPreview = (async () => { throw new Error("Stripe unavailable"); }) as typeof preview;
  try { await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toMatchObject({ code: "price_unavailable" }); } finally { stripe.invoices.createPreview = preview; }
  const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
  data.quotes.find((item: { id: string }) => item.id === quote.id).expiresAt = "2000-01-01T00:00:00Z";
  await writeFile(file, JSON.stringify(data));
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  expect(updates).toHaveLength(before);
  expect((await store.getLearningOverview(result.buyer.id)).orders).toHaveLength(1);
});

test("changed Stripe amount, invalid source interval and another user's quote fail before update", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  const count = updates.length;
  await expect(payment.startPayment(await user(), { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  upgradePreviewAmount = 1467;
  try { await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" }); } finally { upgradePreviewAmount = 3586; }
  const sourcePrice = result.subscription.items.data[0].price;
  result.subscription.items.data[0].price = { ...sourcePrice, recurring: { ...sourcePrice.recurring!, interval_count: 1 } };
  await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
  result.subscription.items.data[0].price = sourcePrice;
  result.subscription.items.data[0].current_period_end += 86400;
  await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
  expect(updates).toHaveLength(count);
});

test("zero Stripe amount is honoured and old fixed upgrade price configuration is unnecessary", async () => {
  const result = await upgradeSource();
  const saved = process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS;
  delete process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS; upgradePreviewAmount = 0;
  try {
    const { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
    expect(quote.amountMinor).toBe(0);
    const upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
    expect(upgraded.order.status).toBe("paid");
  } finally { process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS = saved; upgradePreviewAmount = 3586; }
});

test("quote API returns Stripe's amount for the session owner and ignores client amount, Price and term", async () => {
  const result = await upgradeSource(12);
  const state = { user: result.buyer as typeof result.buyer | null, store, paymentFailure };
  (globalThis as any).stripeUpgradeApi = state;
  try {
    const bundle = await build({ entryPoints: [path.join(cwd, "app/api/subscription/quote/route.ts")], bundle: true, write: false, platform: "node", format: "cjs", external: ["next/server"], plugins: [{ name: "session", setup(b) {
      b.onResolve({ filter: /services\/(productStore|productAuth|paymentHttp)$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.stripeUpgradeApi.user}" : args.path.endsWith("paymentHttp") ? "export const paymentFailure=(...args)=>globalThis.stripeUpgradeApi.paymentFailure(...args)" : "export const createQuote=(...args)=>globalThis.stripeUpgradeApi.store.createQuote(...args),createUpgradeQuote=(...args)=>globalThis.stripeUpgradeApi.store.createUpgradeQuote(...args),getQuoteForUser=(...args)=>globalThis.stripeUpgradeApi.store.getQuoteForUser(...args)" }));
    } }] });
    const routeModule = { exports: {} as { POST: (request: Request) => Promise<Response>; GET: (request: Request) => Promise<Response> } };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(path.join(cwd, "package.json")), routeModule, routeModule.exports);
    const invoke = () => routeModule.exports.POST(new Request("https://payment.example.test/api/subscription/quote", { method: "POST", body: JSON.stringify({ kind: "upgrade", subscriptionId: result.source.id, amountMinor: 1, priceId: "untrusted", termMonths: 6, userId: "forged" }) }));
    const response = await invoke(); expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.quote).toMatchObject({ userId: result.buyer.id, amountMinor: 3586, creditMinor: 1200, price: { termMonths: 12, stripePriceId: "price_everything-pc-12" }, upgradeProration: { subscriptionId: result.subscription.id, periodEnd: result.end } });
    expect(body.plan.amountMinor).toBe(19800);
    const forged = await routeModule.exports.POST(new Request("https://payment.example.test/api/subscription/quote", {
      method: "POST", body: JSON.stringify({ kind: "purchase", planId: chinese, termMonths: 12, priceId: "untrusted", billingPeriod: { interval: "day", intervalCount: 1 } }),
    }));
    expect(forged.status).toBe(200);
    expect((await forged.json()).quote.price).toMatchObject({ termMonths: 6, stripePriceId: "price_" + chinese, billingPeriod: { interval: "month", intervalCount: 6 } });
    const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
    delete data.orders.find((item: { id: string }) => item.id === result.order.id).price;
    await writeFile(file, JSON.stringify(data));
    delete result.session.metadata!.app;
    delete result.subscription.metadata.app;
    const legacy = await invoke();
    expect(legacy.status).toBe(200);
    expect((await legacy.json()).quote.upgradeProration).toMatchObject({ sourcePriceId: result.order.price!.stripePriceId, periodEnd: result.end, amountDueMinor: 3586 });
    state.user = await user();
    expect((await routeModule.exports.GET(new Request(`https://payment.example.test/api/subscription/quote?quoteId=${body.quote.id}`))).status).toBe(404);
    state.user = null; expect((await invoke()).status).toBe(401);
  } finally { delete (globalThis as any).stripeUpgradeApi; }
});

test("new fixed-fee checkouts are rejected while already-issued legacy Checkout callbacks still reconcile", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
  const oldQuote = data.quotes.find((item: { id: string }) => item.id === quote.id);
  delete oldQuote.upgradeProration;
  Object.assign(oldQuote, { amountMinor: 6000, creditMinor: 3900, upgradePrice: { stripePriceId: "price_lg_upgrade_60", lookupKey: "lg_upgrade_60", amountMinor: 6000, currency: "usd", termMonths: 6 } });
  await writeFile(file, JSON.stringify(data));
  await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  const { order } = await store.createPendingStripeUpgradeOrderFromQuote(result.buyer.id, quote.id), sessionId = "cs_legacy_upgrade";
  await store.attachStripeCheckoutSession(result.buyer.id, order.id, sessionId);
  sessions.set(sessionId, { id: sessionId, mode: "payment", status: "complete", payment_status: "paid", currency: "usd", amount_total: 6000, metadata: { app: "learning_guide", orderId: order.id, userId: result.buyer.id, quoteId: quote.id, planId: "everything-pc-6" }, line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_lg_upgrade_60" } }] } } as unknown as Stripe.Checkout.Session);
  expect((await send("checkout.session.completed", "evt_legacy_upgrade_paid", sessionId)).status).toBe(200);
  expect((await send("checkout.session.completed", "evt_legacy_upgrade_paid", sessionId)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(item => item.scope === "everything")?.validTo).toBe(result.source.validTo);
});

test("upgrade Price rejects missing configuration, recurring products, wrong amounts and inactive Prices",async()=>{
  const saved=process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS;
  delete process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS;
  await expect(prices.resolveUpgradePrice(6)).rejects.toMatchObject({code:"price_unavailable"});
  process.env.STRIPE_PRICE_UPGRADE_SIX_MONTHS=saved;
  const valid=catalog.get("lg_upgrade_60")!;
  for(const patch of [{active:false},{unit_amount:6100},{currency:"gbp"},{type:"recurring",recurring:{interval:"month",interval_count:6}}]) {
    catalog.set("lg_upgrade_60",{...valid,...patch} as Stripe.Price);
    await expect(prices.resolveUpgradePrice(6)).rejects.toMatchObject({code:"price_unavailable"});
  }
  catalog.set("lg_upgrade_60",valid);
});


function recoverySession(result: Awaited<ReturnType<typeof checkout>>) {
  const session = sessions.get(result.order.stripeCheckoutSessionId!)!;
  Object.assign(session, { amount_total: result.order.amountMinor, expires_at: Math.floor(Date.now() / 1000) + 3600,
    url: "https://checkout.stripe.com/c/pay/" + session.id,
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: result.order.price!.stripePriceId } }] } });
  return session;
}
async function pendingUpgradeForRecovery() {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true;
  try {
    const upgraded = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
    const invoice = invoices.get(upgraded.order.stripeInvoiceId!)!;
    invoice.hosted_invoice_url = "https://invoice.stripe.com/i/" + invoice.id;
    return { ...result, upgraded, invoice, upgradeQuote: quote };
  } finally { upgradePaymentPending = false; }
}

test("order recovery lists orphan pending orders privately and resumes their original Checkout after Quote expiry", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
  data.quotes.find((item: { id: string }) => item.id === result.quote.id).expiresAt = "2000-01-01T00:00:00Z";
  await writeFile(file, JSON.stringify(data));
  expect(await orderPayments.listManagedOrders((await user()).id)).toEqual([]);
  const rows = await orderPayments.listManagedOrders(result.buyer.id);
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ id: result.order.id, state: "unverified", status: "pending", canResume: false });
  expect(JSON.stringify(rows)).not.toContain(session.id); expect(JSON.stringify(rows)).not.toContain(result.buyer.id);
  const count = requests.length;
  const checked = await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check");
  expect(checked.order).toMatchObject({ state: "awaiting_payment", canResume: true, canCancel: true, amountMinor: 3900 });
  expect(checked.checkoutUrl).toBeUndefined();
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "resume")).checkoutUrl).toBe(session.url);
  expect(requests).toHaveLength(count);
});

test("order cancellation closes the provider Checkout once, keeps history and allows a new purchase", async () => {
  const result = await checkout("science-pc-6"); recoverySession(result);
  const expire = stripe.checkout.sessions.expire;
  stripe.checkout.sessions.expire = (async () => { throw new Error("temporary cancellation failure"); }) as typeof expire;
  const second = await store.createQuote(result.buyer.id, "science-pc-12");
  try {
    expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order.status).toBe("pending");
    await expect(payment.startPayment(result.buyer, { quoteId: second.quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "payment_pending", blockingOrderId: result.order.id });
  }
  finally { stripe.checkout.sessions.expire = expire; }
  expect((await store.listOperatorOrders({ search: result.order.id }))[0].activities.find(item => item.action === "cancel_payment")).toMatchObject({ result: "failed", reason: "payment_still_open" });
  const outcomes = await Promise.all([orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel"), orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")]);
  expect(outcomes.every(item => item.order.status === "canceled")).toBe(true);
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order.state).toBe("canceled");
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions).toHaveLength(0);
  expect((await orderPayments.listManagedOrders(result.buyer.id))).toHaveLength(1);
  expect((await payment.startPayment(result.buyer, { quoteId: second.quote.id, consents: consent }, request())).order.status).toBe("pending");
});

test("N36: partial replacement keeps closure intent, rechecks the remaining Session and never purchases in the background", async () => {
  const buyer = await user();
  const start = (quoteId: string) => payment.startPayment(buyer, { quoteId, consents: consent }, request());
  for (const plan of ["science-pc-6", "chinese-humanities-pc-6"]) await start((await store.createQuote(buyer.id, plan)).quote.id);
  const { quote } = await store.createQuote(buyer.id, "everything-pc-6");
  const expire = stripe.checkout.sessions.expire;
  const count = requests.length;
  let attempts = 0;
  stripe.checkout.sessions.expire = (async (...args: Parameters<typeof expire>) => {
    if (++attempts === 2) throw new Error("Connection dropped");
    return expire(...args);
  }) as typeof expire;
  try { await expect(start(quote.id)).rejects.toMatchObject({ code: "payment_pending" }); }
  finally { stripe.checkout.sessions.expire = expire; }
  const rows = await store.listOrdersForUser(buyer.id);
  expect(rows.filter(item => item.status === "canceled")).toHaveLength(1);
  const pending = rows.find(item => item.status === "pending")!;
  expect(pending.closureIntent).toMatchObject({ replacementQuoteId: quote.id, reason: "replaced_by_new_order" });
  const result = await orderPayments.manageOrderPayment(buyer.id, pending.id, "check", { recoverClosure: true });
  expect(result.order.status).toBe("canceled");
  expect(requests).toHaveLength(count);
  const replacement = await start(quote.id);
  expect((await store.listOrdersForUser(buyer.id)).filter(item => item.replacementOrderId === replacement.order.id)).toHaveLength(2);
});

test("order recovery fulfils a paid Checkout with missing Webhook once and a late duplicate cannot duplicate access", async () => {
  const result = await checkout("science-pc-6"); recoverySession(result); const { session } = paidSession(result.order);
  const rows = await Promise.all([orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check"), orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")]);
  expect(rows.every(row => row.order.status === "paid" && !row.checkoutUrl)).toBe(true);
  expect((await send("checkout.session.completed", "evt_recovery_late", session.id)).status).toBe(200);
  expect((await send("checkout.session.completed", "evt_recovery_late", session.id)).status).toBe(200);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.subscriptions).toHaveLength(1); expect(overview.entitlements).toHaveLength(1);
});

test("order cancel versus Checkout payment race returns paid and never cancels existing access", async () => {
  const result = await checkout("science-pc-6"); recoverySession(result);
  const original = stripe.checkout.sessions.expire;
  stripe.checkout.sessions.expire = (async () => { paidSession(result.order); throw new Error("Checkout already complete"); }) as typeof original;
  try { expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order.status).toBe("paid"); }
  finally { stripe.checkout.sessions.expire = original; }
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions).toHaveLength(1);
  expect((await store.listOperatorOrders({ search: result.order.id }))[0].activities.find(item => item.action === "cancel_payment")).toMatchObject({ result: "failed", reason: "payment_already_completed" });
});

test("only a definite first rejection releases a reservation, a timeout followed by rejection stays protected", async () => {
  const create = stripe.checkout.sessions.create;
  try {
    for (const uncertain of [false,true]) {
      const buyer = await user(), {quote} = await store.createQuote(buyer.id,"science-pc-6");
      const start = () => payment.startPayment(buyer, {quoteId:quote.id,consents:consent}, request());
      if (uncertain) {
        stripe.checkout.sessions.create = async () => { throw new Error("connection lost"); };
        await expect(start()).rejects.toThrow("connection lost");
      }
      stripe.checkout.sessions.create = async () => {
        throw new Stripe.errors.StripeInvalidRequestError({ type:"invalid_request_error", statusCode:400,
          requestId:"req_validation", code:"resource_missing", message:"missing price" });
      };
      await expect(start()).rejects.toThrow("missing price");
      const saved = (await store.readProductData()).orders.filter(o=>o.quoteId===quote.id);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject(uncertain ? {status:"pending",checkoutStage:"uncertain"} : {status:"failed",checkoutStage:"rejected"});
    }
  } finally { stripe.checkout.sessions.create = create; }
});

test("a category paid in a different tab invalidates an old full-price quote before a second Checkout", async () => {
  const result = await checkout("science-pc-6");
  const stale = await store.createQuote(result.buyer.id, "everything-pc-6");
  const { session } = paidSession(result.order);
  expect((await send("checkout.session.completed", "evt_stale_category", session.id)).status).toBe(200);
  const before = requests.length;
  await expect(payment.startPayment(result.buyer, {quoteId:stale.quote.id, consents:consent}, request()))
    .rejects.toMatchObject({code:"subscription_changed"});
  expect(requests).toHaveLength(before);
});

test("a timeout on the second Checkout read cannot be treated as an identity error or permit another charge", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  const retrieve = stripe.checkout.sessions.retrieve;
  let reads = 0;
  Object.assign(stripe.checkout.sessions, { retrieve: async () => {
    if (++reads > 1) throw new Error("offline");
    return session;
  } });
  try {
    const review = await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "resume");
    expect(review.order).toMatchObject({status:"pending", state:"unavailable", reason:"provider_unavailable"});
    expect(review.checkoutUrl).toBeUndefined();
  } finally { stripe.checkout.sessions.retrieve = retrieve; }
});

test("only an attributable paid amount mismatch flags review and blocks a second charge", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  const check = async () => (await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check")).order;
  const before = requests.length;
  session.status = "complete";
  session.payment_status = "paid";
  session.presentment_details = { presentment_amount: 26000, presentment_currency: "cny" };
  session.metadata!.userId = "foreign";
  expect(await check()).toMatchObject({ feedback: null, canResume: false, canCancel: false });
  session.metadata!.userId = result.buyer.id;
  expect(await check()).toMatchObject({ feedback: "review", canResume: false, canCancel: false });
  await store.recordOrderPaymentReview(result.buyer.id, result.order.id, {
    state: "awaiting_payment", providerStatus: "open", reason: null, expiresAt: null, checkedAt: new Date().toISOString(),
  }, "check");
  sessions.delete(session.id);
  try { expect(await check()).toMatchObject({ feedback: "review", canResume: false, canCancel: false }); }
  finally { sessions.set(session.id, session); }
  const { quote } = await store.createQuote(result.buyer.id, result.order.planId);
  const failure = await payment.resumePendingPayment(result.buyer, { quoteId: quote.id }, request()).catch(error => error);
  expect(failure).toMatchObject({ code: "payment_pending", checkSubscription: true, blockingOrderId: result.order.id });
  expect(await paymentFailure(failure).json()).toMatchObject({ checkSubscription: true, blockingOrderId: result.order.id });
  expect(requests).toHaveLength(before);
  expect(session.status).toBe("complete");
  expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.status).toBe("pending");
});

test("a missing link falls back to confirmation and only a verified unpaid session is replaced", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  session.url = null;
  const { quote } = await store.createQuote(result.buyer.id, result.order.planId);
  const before = requests.length;
  expect(await payment.resumePendingPayment(result.buyer, { quoteId: quote.id }, request())).toEqual({ checkoutUrl: null });
  expect(session.status).toBe("open");
  expect(requests).toHaveLength(before);
  const next = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(session.status).toBe("expired");
  expect(next.order.id).not.toBe(result.order.id);
  expect(next.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  expect(requests).toHaveLength(before + 1);
  expect(await store.getOrderForUser(result.buyer.id, result.order.id)).toMatchObject({ status: "canceled", replacementOrderId: next.order.id });
});

test("a pay link lost between two provider reads cannot be returned from the stale first read", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  const original = stripe.checkout.sessions.retrieve;
  let reads = 0;
  stripe.checkout.sessions.retrieve = async (...args) => {
    const retrieved = await original(...args);
    return { ...retrieved, url: ++reads === 1 ? retrieved.url : null };
  };
  try {
    expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "resume")).checkoutUrl).toBeUndefined();
    expect(reads).toBeGreaterThanOrEqual(2);
  } finally { stripe.checkout.sessions.retrieve = original; }
});

test("processing, unverifiable and foreign orders retain reservations and never return payment URLs or cancel", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  await expect(orderPayments.manageOrderPayment((await user()).id, result.order.id, "cancel")).rejects.toMatchObject({ code: "not_found" });
  const original = stripe.checkout.sessions.retrieve;
  stripe.checkout.sessions.retrieve = (async () => { throw new Error("Provider offline"); }) as typeof original;
  try { expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order).toMatchObject({ status: "pending", state: "unavailable", reason: "provider_unavailable" }); }
  finally { stripe.checkout.sessions.retrieve = original; }
  session.metadata!.userId = "foreign";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order).toMatchObject({ status: "pending", reason: "identity_mismatch", canCancel: false });
  session.metadata!.userId = result.buyer.id;
  const goodUrl = session.url; session.url = "https://evil.example/checkout";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "resume")).checkoutUrl).toBeUndefined();
  session.url = goodUrl;
  session.status = "complete"; session.payment_status = "unpaid";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order).toMatchObject({ status: "pending", state: "processing", canCancel: false });
  expect(session.status).toBe("complete");
});

test("paid but temporarily unavailable fulfilment is shown as synchronising and can recover without another payment", async () => {
  const result = await checkout("science-pc-6"); recoverySession(result); const remote = paidSession(result.order);
  const original = stripe.subscriptions.retrieve;
  // Checkout expands the subscription in this fixture; remove it to exercise provider failure during fulfilment.
  remote.session.subscription = remote.subscription.id;
  stripe.subscriptions.retrieve = (async () => { throw new Error("temporarily unavailable"); }) as typeof original;
  try { expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check")).order).toMatchObject({ state: "synchronising", reason: "fulfilment_pending", canResume: false }); }
  finally { stripe.subscriptions.retrieve = original; }
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check")).order.status).toBe("paid");
});

test("upgrade recovery resumes the pinned invoice and cancellation retains Category dates and renewal settings", async () => {
  const result = await pendingUpgradeForRecovery(), count = updates.length;
  const before = (await store.getLearningOverview(result.buyer.id)).subscriptions.find(item => item.id === result.source.id)!;
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "resume")).checkoutUrl).toBe(result.invoice.hosted_invoice_url);
  const canceled = await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "cancel");
  expect(canceled.order.status).toBe("canceled"); expect(result.invoice.status).toBe("void");
  expect(result.subscription.pending_update).toBeNull(); expect(updates).toHaveLength(count);
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.subscriptions.find(item => item.id === result.source.id)).toEqual(before);
  expect(overview.subscriptions.some(item => item.scope === "everything")).toBe(false);
  const retry = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  expect(retry.quote.upgradeProration?.sourceVoidedUpgradeInvoiceId).toBe(result.invoice.id);
  upgradePaymentPending = true;
  try { expect((await payment.startPayment(result.buyer, { quoteId: retry.quote.id, consents: consent }, request())).order.status).toBe("pending"); }
  finally { upgradePaymentPending = false; }
});

test("upgrade cancellation racing payment fulfils Everything once and wrong invoice ownership never voids", async () => {
  const result = await pendingUpgradeForRecovery();
  const customer = result.invoice.customer; result.invoice.customer = "foreign";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "cancel")).order.status).toBe("pending");
  expect(result.invoice.status).toBe("open"); result.invoice.customer = customer;
  const original = stripe.invoices.voidInvoice;
  stripe.invoices.voidInvoice = (async () => {
    result.invoice.status = "paid"; result.invoice.amount_paid = result.invoice.amount_due;
    result.subscription.pending_update = null; result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
    throw new Error("Invoice already paid");
  }) as typeof original;
  try { expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "cancel")).order.status).toBe("paid"); }
  finally { stripe.invoices.voidInvoice = original; }
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.filter(item => item.state === "active")).toHaveLength(1);
});

test("order recovery refuses to release a void upgrade until its pending update is removed and records operator attribution", async () => {
  const result = await pendingUpgradeForRecovery(); result.invoice.status = "void";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "check")).order.status).toBe("pending");
  result.subscription.pending_update = null;
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "check")).order.status).toBe("canceled");
  const pending = await checkout("science-pc-6"); recoverySession(pending);
  await actOnOperatorOrder({ ...pending.buyer, role: "operator" }, { orderId: pending.order.id, action: "resynchronise" });
  const row = (await store.listOperatorOrders({ search: pending.order.id }))[0];
  expect(row.activities.some(item => item.actorRole === "operator" && item.action === "check_payment")).toBe(true);
  expect(row.lastSyncedAt).toBeTruthy();
  await expect(actOnOperatorOrder(pending.buyer, { orderId: pending.order.id, action: "cancel" })).rejects.toMatchObject({ code: "forbidden" });
  const canceled = await actOnOperatorOrder({ ...pending.buyer, role: "operator" }, { orderId: pending.order.id, action: "cancel" });
  expect(canceled.order?.status).toBe("canceled");
  expect((await store.listOperatorOrders({ search: pending.order.id }))[0].activities.some(item => item.action === "cancel_payment" && item.actorRole === "operator")).toBe(true);
});

async function recoveryRoutes(state: { user: Awaited<ReturnType<typeof user>> | null }) {
  (globalThis as any).orderRecoveryApi = { state, service: orderPayments, contract: orderContract, http: orderHttp, payment };
  const entries = ["app/api/my-learning/orders/route.ts", "app/api/my-learning/orders/[orderId]/route.ts"];
  const routes = [];
  for (const entry of entries) {
    const bundle = await build({ entryPoints: [path.join(cwd, entry)], bundle: true, write: false, platform: "node", format: "cjs", external: ["next/server"], plugins: [{ name: "account-and-services", setup(b) {
      b.onResolve({ filter: /(?:services\/(?:productAuth|orderPaymentService|orderManagementHttp|paymentService)|contracts\/order-management)$/ }, args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents:
        args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.orderRecoveryApi.state.user}" :
        args.path.endsWith("orderPaymentService") ? "export const {listManagedOrders,manageOrderPayment,returnOrderStatus,checkLearnerOrder}=globalThis.orderRecoveryApi.service" :
        args.path.endsWith("orderManagementHttp") ? "export const orderManagementResponse=(...a)=>globalThis.orderRecoveryApi.http.orderManagementResponse(...a),orderManagementFailure=(...a)=>globalThis.orderRecoveryApi.http.orderManagementFailure(...a)" :
        args.path.endsWith("order-management") ? "export const { OrderManagementError, parseOrderAction, isLearnerPaymentRecord } = globalThis.orderRecoveryApi.contract" :
        "export const checkoutRequestOrigin=(...a)=>globalThis.orderRecoveryApi.payment.checkoutRequestOrigin(...a)" }));
    } }] });
    const routeModule = { exports: {} as { GET: (request: Request) => Promise<Response>; POST: (request: Request, context: { params: Promise<{ orderId: string }> }) => Promise<Response> } };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(path.join(cwd, "package.json")), routeModule, routeModule.exports);
    routes.push(routeModule.exports);
  }
  return routes;
}

test("account order APIs cover list/check/resume/cancel in both locales with private caching, unauthenticated, foreign and malformed requests", async () => {
  const state = { user: null as Awaited<ReturnType<typeof user>> | null };
  try {
    const [list, actions] = await recoveryRoutes(state);
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const result = await checkout("science-pc-6"), session = recoverySession(result);
      const url = `https://payment.example.test/api/my-learning/orders/${result.order.id}?locale=${locale}`;
      const invoke = (body: unknown, origin = "https://payment.example.test", id = result.order.id) => actions.POST(new Request(url, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ orderId: id }) });
      expect((await invoke({ action: "cancel" })).status).toBe(401);
      expect((await list.GET(new Request(url))).status).toBe(401);
      state.user = { ...result.buyer, locale };
      expect((await invoke({ action: "cancel" }, "https://evil.example")).status).toBe(403);
      for (const invalid of [null, [], {}, { action: "pay" }, { action: { toString: "cancel" } }, { action: "cancel", userId: result.buyer.id }]) expect((await invoke(invalid)).status).toBe(400);
      expect((await invoke({ action: "check" }, undefined, "../bad")).status).toBe(400);
      const listed = await list.GET(new Request(url)); expect(listed.headers.get("Cache-Control")).toContain("no-store"); expect(listed.headers.get("Vary")).toContain("Cookie");
      expect((await listed.json()).data.orders).toMatchObject([{ id: result.order.id, status: "pending" }]);
      const status = () => list.GET(new Request(url + "&orderId=" + result.order.id));
      expect((await (await status()).json()).data.orders).toEqual([{ id: result.order.id, status: "pending" }]);
      const checked = await invoke({ action: "check" }); expect(checked.status).toBe(200); expect((await checked.json()).data.order.canResume).toBe(true);
      expect((await invoke({ action: "check" })).status).toBe(429);
      expect((await (await invoke({ action: "resume" })).json()).data.checkoutUrl).toBe(session.url);
      state.user = await user(); expect((await invoke({ action: "cancel" })).status).toBe(404); expect(session.status).toBe("open");
      expect((await status()).status).toBe(404);
      state.user = result.buyer; expect((await (await invoke({ action: "cancel" })).json()).data.order.status).toBe("canceled");
      expect((await (await list.GET(new Request(url))).json()).data.orders).toMatchObject([{ id: result.order.id, status: "canceled" }]);
      expect((await invoke({ action: "cancel" })).status).toBe(200);
      state.user = null;
    }
  } finally { delete (globalThis as any).orderRecoveryApi; }
});


test("natural Checkout expiry and missing payment references remain distinct from an explicit cancellation", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  session.status = "expired";
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "check")).order).toMatchObject({ state: "expired", status: "canceled" });
  const buyer = await user(), { quote } = await store.createQuote(buyer.id, "science-pc-6");
  const { order } = await store.createPendingStripeOrder(buyer.id, quote.id);
  const outcome = await orderPayments.manageOrderPayment(buyer.id, order.id, "cancel");
  expect(outcome.order).toMatchObject({ status: "pending", state: "unavailable", reason: "missing_payment", canCancel: false });
  expect((await store.getOrderForUser(buyer.id, order.id))?.status).toBe("pending");
});

test("order recovery attaches a lost-response upgrade invoice without creating another update", async () => {
  const result = await upgradeSource(), { quote } = await store.createUpgradeQuote(result.buyer.id, result.source.id);
  upgradePaymentPending = true; loseUpgradeResponse = true;
  try { await expect(payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow(/response lost/); }
  finally { upgradePaymentPending = false; loseUpgradeResponse = false; }
  const pending = (await store.getLearningOverview(result.buyer.id)).orders.find(item => item.quoteId === quote.id)!;
  expect(pending.stripeInvoiceId).toBeFalsy();
  const count = updates.length;
  expect((await orderPayments.manageOrderPayment(result.buyer.id, pending.id, "check")).order).toMatchObject({ status: "pending", state: "awaiting_payment" });
  expect((await store.getOrderForUser(result.buyer.id, pending.id))?.stripeInvoiceId).toBeTruthy();
  expect(updates).toHaveLength(count);
});

test("pending-update Webhooks finish a delayed paid upgrade and an expired update closes its order without granting access", async () => {
  const result = await pendingUpgradeForRecovery();
  result.invoice.status = "paid"; result.invoice.amount_paid = result.invoice.amount_due;
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "check")).order.state).toBe("synchronising");
  result.subscription.pending_update = null; result.subscription.items.data[0].price = catalog.get("everything-pc-6")!;
  expect((await send("customer.subscription.pending_update_applied", "evt_order_pending_applied", result.subscription.id)).status).toBe(200);
  expect((await send("customer.subscription.pending_update_applied", "evt_order_pending_applied", result.subscription.id)).status).toBe(200);
  expect((await store.getOrderForUser(result.buyer.id, result.upgraded.order.id))?.status).toBe("paid");
  const expired = await pendingUpgradeForRecovery();
  expired.invoice.status = "void"; expired.subscription.pending_update = null;
  expect((await send("customer.subscription.pending_update_expired", "evt_order_pending_expired", expired.subscription.id)).status).toBe(200);
  expect((await store.getOrderForUser(expired.buyer.id, expired.upgraded.order.id))?.status).toBe("canceled");
  expect((await store.getLearningOverview(expired.buyer.id)).subscriptions.filter(item => item.state === "active").map(item => item.scope)).toEqual(["category"]);
});

test("canceling an upgrade after local access expiry cannot restore expired Entitlements or enable another upgrade", async () => {
  const result = await pendingUpgradeForRecovery();
  const file = path.join(directory, "data/knowledge_system/learning_guide/product.json"), data = JSON.parse(await readFile(file, "utf8"));
  data.subscriptions.filter((item: { userId: string }) => item.userId === result.buyer.id).forEach((item: { state: string; validTo: string }) => { item.state = "expired"; item.validTo = "2000-01-01T00:00:00Z"; });
  data.entitlements.filter((item: { userId: string }) => item.userId === result.buyer.id).forEach((item: { state: string; validTo: string }) => { item.state = "expired"; item.validTo = "2000-01-01T00:00:00Z"; });
  await writeFile(file, JSON.stringify(data));
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.upgraded.order.id, "cancel")).order.status).toBe("canceled");
  const overview = await store.getLearningOverview(result.buyer.id);
  expect(overview.entitlements).toHaveLength(0); expect(overview.subscriptions.every(item => item.state === "expired")).toBe(true);
  await expect(store.createUpgradeQuote(result.buyer.id, result.source.id)).rejects.toThrow();
});


test("Checkout and upgrade payment intents processing during cancellation retain their reservations", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  session.payment_intent = { id: "pi_processing_checkout", status: "processing" } as Stripe.PaymentIntent;
  expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order).toMatchObject({ state: "processing", status: "pending", canCancel: false, canResume: false });
  session.payment_intent = null;
  const expire = stripe.checkout.sessions.expire;
  stripe.checkout.sessions.expire = (async () => { session.status = "complete"; session.payment_status = "unpaid"; throw new Error("processing began"); }) as typeof expire;
  try { expect((await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel")).order).toMatchObject({ state: "processing", status: "pending", canResume: false }); }
  finally { stripe.checkout.sessions.expire = expire; }
  const upgrade = await pendingUpgradeForRecovery();
  const list = stripe.invoicePayments.list, retrieve = stripe.paymentIntents.retrieve, voidInvoice = stripe.invoices.voidInvoice;
  let processing = false, voidCalls = 0;
  stripe.invoicePayments.list = (async () => ({ has_more: false, data: [{ status: "open", payment: { payment_intent: "pi_processing_upgrade" } }] })) as unknown as typeof list;
  stripe.paymentIntents.retrieve = (async () => ({ id: "pi_processing_upgrade", status: processing ? "processing" : "requires_action" })) as unknown as typeof retrieve;
  stripe.invoices.voidInvoice = (async () => { voidCalls++; processing = true; throw new Error("payment processing began"); }) as typeof voidInvoice;
  try {
    const canceled = await orderPayments.manageOrderPayment(upgrade.buyer.id, upgrade.upgraded.order.id, "cancel");
    expect(canceled.order).toMatchObject({ state: "processing", status: "pending", canCancel: false, canResume: false });
    expect(upgrade.invoice.status).toBe("open"); expect(voidCalls).toBe(1);
    expect((await orderPayments.manageOrderPayment(upgrade.buyer.id, upgrade.upgraded.order.id, "resume")).checkoutUrl).toBeUndefined();
    expect(voidCalls).toBe(1);
  } finally { stripe.invoicePayments.list = list; stripe.paymentIntents.retrieve = retrieve; stripe.invoices.voidInvoice = voidInvoice; }
});


test("DEV accepts Next's internal localhost URL only when the actual loopback Host and port match the browser Origin", async () => {
  const headers = { origin: "http://127.0.0.1:3011", host: "127.0.0.1:3011" };
  const local = () => new Request("http://localhost:3011/api/my-learning/orders/order_local", { method: "POST", headers });
  expect(payment.checkoutRequestOrigin(local())).toBe("http://127.0.0.1:3011");
  headers.host = "other.example:3011";
  expect(() => payment.checkoutRequestOrigin(local())).toThrow();
  headers.host = "127.0.0.1:3012"; headers.origin = "http://127.0.0.1:3012";
  expect(() => payment.checkoutRequestOrigin(local())).toThrow();
});


let failCreditCancellation = false;
const creditCancellations: string[] = [];
async function creditSource(months: 6 | 12 = 6) {
  process.env.STRIPE_COUPON_UPGRADE_SIX_MONTHS = "coupon39";
  process.env.STRIPE_COUPON_UPGRADE_ONE_YEAR = "coupon78";
  for (const key of ["everything-pc-6", "everything-pc-12"]) catalog.get(key)!.product = "prod_everything";
  stripe.coupons.retrieve = (async (id: string) => ({ id, valid: true, duration: "once", currency: "usd", percent_off: null,
    amount_off: id === "coupon39" ? 3900 : 7800, applies_to: { products: ["prod_everything"] }, livemode: false })) as typeof stripe.coupons.retrieve;
  stripe.subscriptions.cancel = (async (id: string, input: Stripe.SubscriptionCancelParams) => {
    expect(input).toEqual({ invoice_now: false, prorate: false });
    if (failCreditCancellation) throw new Error("Cancellation temporarily unavailable");
    creditCancellations.push(id); subscriptions.get(id)!.status = "canceled";
    return subscriptions.get(id);
  }) as typeof stripe.subscriptions.cancel;
  const result = await upgradeSource(months);
  const item = result.subscription.items.data[0];
  item.current_period_start -= 30 * 86400; item.current_period_end -= 30 * 86400;
  await store.editProductData(data => {
    const source = data.subscriptions.find(s => s.id === result.source.id)!;
    source.validFrom = new Date(item.current_period_start * 1000).toISOString();
    source.validTo = new Date(item.current_period_end * 1000).toISOString();
    data.entitlements.filter(e => e.userId === result.buyer.id).forEach(e => { e.validTo = source.validTo; });
  });
  return result;
}
function creditSession(order: Awaited<ReturnType<typeof checkout>>["order"]) {
  const credit = order.upgradeCredit!, session = sessions.get(order.stripeCheckoutSessionId!)!;
  Object.assign(session, { customer: credit.customerId, amount_subtotal: credit.listAmountMinor, amount_total: credit.amountDueMinor,
    total_details: { amount_discount: credit.creditMinor, amount_tax: 0, amount_shipping: 0 }, discounts: [{ coupon: credit.couponId, promotion_code: null }],
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: order.price!.stripePriceId } }] } });
  return session;
}
function paidCredit(order: Awaited<ReturnType<typeof checkout>>["order"]) {
  const remote = paidSession(order), credit = order.upgradeCredit!;
  creditSession(order);
  const session = remote.session;
  remote.subscription.metadata = { ...session.metadata! };
  const invoice = { id: "in_credit_" + order.id, status: "paid", billing_reason: "subscription_create", currency: "usd", customer: credit.customerId,
    parent: { subscription_details: { subscription: remote.subscription.id } }, subtotal: credit.listAmountMinor, total: credit.amountDueMinor,
    amount_paid: credit.amountDueMinor, amount_due: credit.amountDueMinor, total_discount_amounts: [{ amount: credit.creditMinor }],
    discounts: [{ source: { coupon: credit.couponId } }], lines: { has_more: false, data: [{ period: { start: remote.start, end: remote.end }, pricing: { price_details: { price: order.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(invoice.id, invoice); session.invoice = invoice.id; remote.subscription.latest_invoice = invoice;
  return { ...remote, invoice };
}

test("T72-T74: upgrades compare actual billing periods and retain fixed credits", async () => {
  for (const months of [6, 12] as const) {
    const source = subscriptionPrices.find(p => p.id === "european-humanities-pc-" + months)!;
    const target = subscriptionPrices.find(p => p.id === "everything-pc-" + months)!;
    try {
      const from = months === 6 ? recurringPrice(source.id, "src", "day", 31) : recurringPrice(source.id, "annual_src", "month", 12);
      process.env[source.env] = from.id;
      const src = await creditSource(months);
      if (months === 6) {
        await expect(productStore.createUpgradeQuote(src.buyer.id, src.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
        await expect(store.createUpgradeQuote(src.buyer.id, src.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
        process.env[target.env] = recurringPrice(target.id, "targetShort", "day", 6).id;
        await expect(productStore.createUpgradeQuote(src.buyer.id, src.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
        process.env[target.env] = recurringPrice(target.id, "targetSame", "day", 31).id;
      }
      const { quote } = await productStore.createUpgradeQuote(src.buyer.id, src.source.id);
      expect(quote.amountMinor).toBe(months === 6 ? 6000 : 12000);
      const { order } = await payment.startPayment(src.buyer, { quoteId: quote.id, consents: consent }, request());
      const paid = paidCredit(order);
      expect((await send("invoice.paid", "evt_credit_period_" + months, paid.invoice.id)).status).toBe(200);
      const oldEnd = src.subscription.items.data[0].current_period_end;
      const late = cycleInvoice(src.order, src.subscription, oldEnd, oldEnd + (months === 6 ? 31 : 365) * 86400);
      expect((await send("invoice.paid", "evt_late_source_" + months, late.id)).status).toBe(200);
      const stored = await store.readProductData();
      expect(stored.subscriptions.find(s => s.id === src.source.id)?.state).toBe("expired");
      expect(stored.subscriptions.find(s => s.stripeSubscriptionId === paid.subscription.id)).toMatchObject({ validTo: new Date(paid.end * 1000).toISOString(), state: "active" });
      expect(stored.entitlements.filter(e => e.userId === src.buyer.id && e.state === "active")).toMatchObject([{ sourceOrderId: order.id }]);
    } finally {
      process.env[source.env] = source.id;
      process.env[target.env] = target.id;
    }
  }
});

test("upgrade checks coalesce, use one Checkout, verify invoice and do not replay a completed upgrade on invoice delivery", async () => {
  const src = await creditSource();
  const priceRead = stripe.prices.retrieve, checkoutRead = stripe.checkout.sessions.retrieve;
  const subRead = stripe.subscriptions.retrieve, invoiceRead = stripe.invoices.retrieve, paymentsRead = stripe.invoicePayments.list;
  let prices = 0, checkouts = 0, targetReads = 0, invoicesRead = 0, payments = 0;
  try {
    stripe.prices.retrieve = (async (id: string) => { prices++; return priceRead.call(stripe.prices, id); }) as typeof priceRead;
    const { quote } = await productStore.createUpgradeQuote(src.buyer.id, src.source.id);
    expect(prices).toBe(0);
    const { order } = await payment.startPayment(src.buyer, { quoteId: quote.id, consents: consent }, request());
    expect(prices).toBe(1);
    const paid = paidCredit(order);
    stripe.checkout.sessions.retrieve = (async (id: string) => { checkouts++; return sessions.get(id); }) as typeof checkoutRead;
    stripe.subscriptions.retrieve = (async (id: string) => { if (id === paid.subscription.id) targetReads++; return subscriptions.get(id); }) as typeof subRead;
    stripe.invoices.retrieve = (async (id: string) => { invoicesRead++; return invoices.get(id); }) as typeof invoiceRead;
    stripe.invoicePayments.list = (async () => { payments++; return { data: [] }; }) as unknown as typeof paymentsRead;
    const results = await Promise.all(Array.from({ length: 10 }, () => orderPayments.checkLearnerOrder(src.buyer.id, order.id)));
    expect(results.every(item => item.order.status === "paid")).toBe(true);
    expect({ checkouts, targetReads, invoicesRead, payments }).toEqual({ checkouts: 1, targetReads: 0, invoicesRead: 1, payments: 1 });
    expect((await send("invoice.paid", "evt_credit_settled", paid.invoice.id)).status).toBe(200);
    expect(checkouts).toBe(1);
    expect((await store.getLearningOverview(src.buyer.id)).entitlements.filter(item => item.state === "active")).toHaveLength(1);
    expect((await store.readProductData()).stripeEvents.some(item => item.id === "evt_credit_settled")).toBe(true);
  } finally {
    stripe.prices.retrieve = priceRead;
    stripe.checkout.sessions.retrieve = checkoutRead;
    stripe.subscriptions.retrieve = subRead;
    stripe.invoices.retrieve = invoiceRead;
    stripe.invoicePayments.list = paymentsRead;
  }
});

test("upgrade rejects a mismatched discount and a failed payment lookup without canceling the source", async () => {
  const src = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(src.buyer.id, src.source.id);
  const { order } = await payment.startPayment(src.buyer, { quoteId: quote.id, consents: consent }, request());
  const paid = paidCredit(order), original = stripe.invoicePayments.list;
  paid.session.invoice = paid.invoice;
  const discounts = paid.invoice.discounts;
  paid.invoice.discounts = [{ source: { coupon: "coupon_wrong" } }] as Stripe.Invoice["discounts"];
  expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(400);
  paid.invoice.discounts = discounts;
  try {
    stripe.invoicePayments.list = (async () => { throw new Error("provider timeout"); }) as unknown as typeof original;
    expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(500);
    expect((await store.getOrderForUser(src.buyer.id, order.id))?.status).toBe("pending");
    expect(src.subscription.status).toBe("active");
  } finally { stripe.invoicePayments.list = original; }
  const [delivery, check] = await Promise.all([send("checkout.session.completed", "evt_credit_guard", paid.session.id),
    orderPayments.checkLearnerOrder(src.buyer.id, order.id)]);
  expect(delivery.status).toBe(200);
  expect(check.order.status).toBe("paid");
  const data = await store.readProductData();
  expect(data.entitlements.filter(item => item.sourceOrderId === order.id)).toHaveLength(1);
  expect(data.notifications.filter(item => item.userId === src.buyer.id && item.title === "Upgrade successful")).toHaveLength(1);
});

for (const months of [6, 12] as const) test(`credit upgrade ${months}m creates a new subscription with full once-only credit and cancels only after paid`, async () => {
  const result = await creditSource(months);
  const { quote } = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  expect(quote.amountMinor).toBe(months === 6 ? 6000 : 12000);
  expect(quote.upgradeProration).toBeUndefined();
  const before = creditCancellations.length;
  const pending = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(requests.at(-1)!.input).toMatchObject({ mode: "subscription", customer: result.subscription.customer,
    discounts: [{ coupon: months === 6 ? "coupon39" : "coupon78" }] });
  expect(requests.at(-1)!.input.allow_promotion_codes).toBeUndefined();
  expect(requests.at(-1)!.input.subscription_data?.trial_period_days).toBeUndefined();
  expect(requests.at(-1)!.input.metadata?.environment).toBe("LOCAL");
  expect(requests.at(-1)!.input.subscription_data?.metadata?.environment).toBe("LOCAL");
  expect(creditCancellations.length).toBe(before);
  const repeat = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  expect(repeat.order.id).toBe(pending.order.id);
  const paid = paidCredit(pending.order);
  expect((await send("invoice.paid", "evt_credit_first_" + months, paid.invoice.id)).status).toBe(200);
  const overview = await store.getLearningOverview(result.buyer.id);
  const target = overview.subscriptions.find(s => s.stripeSubscriptionId === paid.subscription.id)!;
  expect((await store.readProductData()).subscriptions.find(s => s.id === target.id)).toMatchObject({ stripeEnvironment: "LOCAL" });
  expect(target.state).toBe("active");
  expect(target.validTo).toBe(new Date(paid.end * 1000).toISOString());
  expect(paid.end).toBeGreaterThan(result.subscription.items.data[0].current_period_end);
  expect(overview.subscriptions.find(s => s.id === result.source.id)?.supersededBy).toBe(target.id);
  expect(result.subscription.status).toBe("canceled");
  expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.status).toBe("paid");
  expect((await store.getOrderForUser(result.buyer.id, pending.order.id))?.upgradeCancellation?.state).toBe("completed");
  expect((await send("checkout.session.completed", "evt_credit_duplicate_" + months, paid.session.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).entitlements.filter(e => e.state === "active")).toHaveLength(1);
  const renewal = { ...paid.invoice, id: "in_credit_renew_" + months, billing_reason: "subscription_cycle", subtotal: quote.price!.amountMinor,
    total: quote.price!.amountMinor, amount_paid: quote.price!.amountMinor, amount_due: quote.price!.amountMinor, discounts: [], total_discount_amounts: [],
    lines: { has_more: false, data: [{ period: { start: paid.end, end: paid.end + 180 * 86400 }, pricing: { price_details: { price: quote.price!.stripePriceId } } }] } } as unknown as Stripe.Invoice;
  invoices.set(renewal.id, renewal);
  expect((await send("invoice.paid", "evt_credit_renew_" + months, renewal.id)).status).toBe(200);
  expect((await store.listOrdersForUser(result.buyer.id)).filter(o => o.stripeInvoiceId === renewal.id)).toHaveLength(1);
  expect((await store.listOrdersForUser(result.buyer.id)).find(o => o.stripeInvoiceId === renewal.id)?.amountMinor).toBe(months === 6 ? 9900 : 19800);
  // Late events for the replaced contract cannot revive its access or revoke Everything.
  result.subscription.status = "active";
  expect((await send("customer.subscription.updated", "evt_credit_old_" + months, result.subscription.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(s => s.id === result.source.id)?.state).toBe("expired");
  expect((await store.getLearningOverview(result.buyer.id)).entitlements.filter(e => e.state === "active")).toHaveLength(1);
  await store.applyStripePaidInvoice({ subscriptionId: result.subscription.id, invoiceId: "in_credit_late_legacy_" + months, amountMinor: months === 6 ? 3900 : 7800 });
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(s => s.id === result.source.id)?.state).toBe("expired");
  await store.refundOrder(result.order.id, "operator-test");
  expect((await store.getLearningOverview(result.buyer.id)).entitlements.filter(e => e.state === "active" && e.scope === "everything")).toHaveLength(1);
});

test("confirmed credit upgrade replaces an unlocked USD session with the same validated discount", async () => {
  const result = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  const pay = () => payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  const pending = await pay();
  const session = creditSession(pending.order);
  delete session.metadata!.checkoutCurrency;
  const replacement = await pay();
  expect(session.status).toBe("expired");
  expect(replacement.order.quoteId).not.toBe(quote.id);
  expect(replacement.order.upgradeCredit).toEqual(pending.order.upgradeCredit);
  expect((await pay()).checkoutUrl).toBe(replacement.checkoutUrl);
  expect(result.subscription.status).toBe("active");
});

test("credit upgrade expiry leaves Category unchanged and releases its reservation", async () => {
  const result = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  const pending = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  const session = creditSession(pending.order); session.status = "expired";
  expect((await send("checkout.session.expired", "evt_credit_expired", session.id)).status).toBe(200);
  expect((await store.getOrderForUser(result.buyer.id, pending.order.id))?.status).toBe("canceled");
  expect((await store.getLearningOverview(result.buyer.id)).subscriptions.find(s => s.id === result.source.id)?.state).toBe("active");
  expect(result.subscription.status).toBe("active");
  const retry = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  const replacement = await payment.startPayment(result.buyer, { quoteId: retry.quote.id, consents: consent }, request());
  expect(replacement.order.id).not.toBe(pending.order.id);
  expect(replacement.order.upgradeCredit?.couponId).toBe(pending.order.upgradeCredit?.couponId);
  expect(requests.at(-1)!.input.discounts).toEqual([{ coupon: "coupon39" }]);
});

test("a missed upgrade expiry Webhook releases the order on the next payment attempt", async () => {
  const source = await creditSource();
  const first = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const order = await payment.startPayment(source.buyer, { quoteId: first.quote.id, consents: consent }, request());
  creditSession(order.order).status = "expired";
  const retry = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  expect(retry.resumePending).toBe(true);
  const next = await payment.startPayment(source.buyer, { quoteId: retry.quote.id, consents: consent }, request());
  expect(next.order.id).not.toBe(order.order.id);
  expect(next.order.upgradeCredit?.couponId).toBe(order.order.upgradeCredit?.couponId);
  expect((await store.getOrderForUser(source.buyer.id, order.order.id))?.status).toBe("canceled");
});

test("credit upgrade persists cancellation retry without losing paid access or creating a second subscription", async () => {
  const result = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  const pending = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  const paid = paidCredit(pending.order);
  failCreditCancellation = true;
  try {
    expect((await send("checkout.session.completed", "evt_credit_cancel_fail", paid.session.id)).status).toBe(200);
    const stored = await store.getOrderForUser(result.buyer.id, pending.order.id);
    expect(stored).toMatchObject({ status: "paid", upgradeCancellation: { state: "pending", attempts: 1 } });
    const same = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
    expect(same.order.id).toBe(pending.order.id);
    expect((await store.getLearningOverview(result.buyer.id)).entitlements.filter(e => e.state === "active")).toHaveLength(1);
  } finally { failCreditCancellation = false; }
  // A subsequent refund does not remove the obligation to stop the superseded contract.
  await store.refundOrder(pending.order.id, "operator-test");
  await store.editProductData(data => { data.orders.find(o => o.id === pending.order.id)!.upgradeCancellation!.nextAttemptAt = new Date(0).toISOString(); });
  await retryUpgradeCancellations();
  expect((await store.getOrderForUser(result.buyer.id, pending.order.id))?.upgradeCancellation?.state).toBe("completed");
  expect(result.subscription.status).toBe("canceled");
});

test("credit upgrade rejects forged ownership, coupon, unpaid completion and invoice amount without consuming the event", async () => {
  const result = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(result.buyer.id, result.source.id);
  const stranger = await user();
  await expect(payment.startPayment(stranger, { quoteId: quote.id, consents: consent }, request())).rejects.toMatchObject({ code: "quote_expired" });
  const pending = await payment.startPayment(result.buyer, { quoteId: quote.id, consents: consent }, request());
  const paid = paidCredit(pending.order);
  paid.session.payment_status = "unpaid";
  expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(200);
  expect((await store.getLearningOverview(result.buyer.id)).entitlements.filter(e => e.scope === "everything")).toHaveLength(0);
  paid.session.payment_status = "paid";
  paid.session.discounts![0].coupon = "coupon78";
  expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(400);
  paid.session.discounts![0].coupon = "coupon39";
  paid.invoice.amount_paid = 1;
  expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(400);
  paid.invoice.amount_paid = 6000;
  expect((await send("checkout.session.completed", "evt_credit_guard", paid.session.id)).status).toBe(200);
});

test("recovery verifies only an owned Checkout and never reserves or closes a conflicting one", async () => {
  const { buyer, order, checkoutUrl } = await checkout("science-pc-6");
  const other = await store.createQuote(buyer.id, "science-pc-12");
  const unrelated = await store.createQuote(buyer.id, "chinese-humanities-pc-6");
  const stranger = await user();
  const foreign = await store.createQuote(stranger.id, "science-pc-6");
  expect((await store.getQuoteForUser(buyer.id, unrelated.quote.id, order.id))?.blocker).toBeUndefined();
  expect((await store.getQuoteForUser(stranger.id, foreign.quote.id, order.id))?.blocker).toBeUndefined();
  expect((await store.getQuoteForUser(buyer.id, other.quote.id, order.id))?.blocker?.id).toBe(order.id);
  const before = requests.length;
  const verify = (quoteId: string) => payment.resumePendingPayment(buyer, {
    quoteId, locale: "en-GB", resumeOnly: true, recovery: true, blockingOrderId: order.id
  }, request());
  expect((await verify(order.quoteId!)).checkoutUrl).toBe(checkoutUrl);
  expect(await verify(other.quote.id)).toEqual({ checkoutUrl: null });
  expect(sessions.get(order.stripeCheckoutSessionId!)!.status).toBe("open");
  expect(requests).toHaveLength(before);
  expect((await orderPayments.listManagedOrders(buyer.id)).filter(o => o.status === "pending")).toHaveLength(1);
  sessions.get(order.stripeCheckoutSessionId!)!.status = "expired";
  await expect(verify(other.quote.id)).rejects.toMatchObject({ code: "quote_expired" });
  expect(requests).toHaveLength(before);
});

test("only a verified upgrade source with a pending change is retryable", async () => {
  const src = await creditSource();
  src.subscription.pending_update = { expires_at: Math.floor(Date.now() / 1000) + 3600 } as Stripe.Subscription.PendingUpdate;
  await expect(productStore.createUpgradeQuote(src.buyer.id, src.source.id)).rejects.toMatchObject({ code: "upgrade_in_progress", status: 409 });
  src.subscription.customer = "cus_different";
  await expect(productStore.createUpgradeQuote(src.buyer.id, src.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
});

test("credit upgrade reuses one Checkout across different quotes", async () => {
  const result = await creditSource();
  const [one, two] = await Promise.all([productStore.createUpgradeQuote(result.buyer.id, result.source.id), productStore.createUpgradeQuote(result.buyer.id, result.source.id)]);
  const first = await payment.startPayment(result.buyer, { quoteId: one.quote.id, consents: consent }, request());
  const count = requests.length;
  expect((await productStore.createUpgradeQuote(result.buyer.id, result.source.id)).resumePending).toBe(true);
  expect(await payment.resumePendingPayment(result.buyer, { quoteId: two.quote.id }, request())).toEqual({ checkoutUrl: first.checkoutUrl });
  expect((await payment.startPayment(result.buyer, { quoteId: two.quote.id, consents: consent }, request())).order.id).toBe(first.order.id);
  expect(requests).toHaveLength(count);
  const session = creditSession(first.order); session.status = "expired";
  expect((await send("checkout.session.expired", "evt_credit_release", session.id)).status).toBe(200);
});

test("buying another Category closes a pending coupon upgrade before starting the purchase", async () => {
  const source = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const pending = await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request());
  const session = creditSession(pending.order);
  const newQuote = await store.createQuote(source.buyer.id, "chinese-humanities-pc-6");
  expect(session.status).toBe("open");
  const next = await payment.startPayment(source.buyer, { quoteId: newQuote.quote.id, consents: consent }, request());
  expect(next.order).toMatchObject({ planId: "chinese-humanities-pc-6", status: "pending" });
  expect(session.status).toBe("expired");
  expect((await store.getOrderForUser(source.buyer.id, pending.order.id))?.status).toBe("canceled");
  expect(source.subscription.status).toBe("active");
});

test("a second paid Category closes a historical parallel upgrade and retries failed closure on Webhook replay", async () => {
  const source = await creditSource();
  const categoryQuote = await store.createQuote(source.buyer.id, "chinese-humanities-pc-6");
  const category = await payment.startPayment(source.buyer, { quoteId: categoryQuote.quote.id, consents: consent }, request());
  const { quote } = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const pending = await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request());
  expect((await store.getOrderForUser(source.buyer.id, category.order.id))?.status).toBe("canceled");
  // Restore a competing pending order to reproduce a Checkout left by an older deployment.
  await store.editProductData(data => { data.orders.find(item => item.id === category.order.id)!.status = "pending"; });
  const paid = paidSession(category.order), session = creditSession(pending.order);
  const expire = stripe.checkout.sessions.expire;
  let attemptedClose = 0;
  stripe.checkout.sessions.expire = (async () => { attemptedClose++; throw new Error("temporary Stripe failure"); }) as typeof expire;
  try {
    session.payment_intent = { id: "pi_processing_upgrade", status: "processing" } as Stripe.PaymentIntent;
    expect((await send("checkout.session.completed", "evt_second_category", paid.session.id)).status).toBe(500);
    expect(attemptedClose).toBe(0);
    expect((await send("checkout.session.completed", "evt_second_category", paid.session.id)).status).toBe(500);
    expect((await store.getOrderForUser(source.buyer.id, category.order.id))?.status).toBe("paid");
    expect((await store.getOrderForUser(source.buyer.id, pending.order.id))?.status).toBe("pending");
    session.payment_intent = null;
    expect((await send("checkout.session.completed", "evt_second_category", paid.session.id)).status).toBe(500);
    expect(attemptedClose).toBe(1);
  } finally { stripe.checkout.sessions.expire = expire; }
  expect((await send("checkout.session.completed", "evt_second_category", paid.session.id)).status).toBe(200);
  expect(session.status).toBe("expired");
  expect((await store.getOrderForUser(source.buyer.id, pending.order.id))?.status).toBe("canceled");
  expect((await store.getLearningOverview(source.buyer.id)).subscriptions.filter(item => item.state === "active").map(item => item.scope)).toEqual(["category", "category"]);
  await expect(productStore.createUpgradeQuote(source.buyer.id, source.source.id)).rejects.toMatchObject({ code: "upgrade_unavailable" });
});


test("credit upgrade order recovery resumes and cancels its original subscription Checkout", async () => {
  const source = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const result = await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request());
  const session = creditSession(result.order); session.url = "https://checkout.stripe.com/credit-recovery";
  expect(requests.at(-1)!.input).toMatchObject({ currency: "usd", adaptive_pricing: { enabled: false }, managed_payments: { enabled: false } });
  expect((await orderPayments.manageOrderPayment(source.buyer.id, result.order.id, "resume")).checkoutUrl).toBe(session.url);
  delete session.metadata!.checkoutCurrency;
  expect((await orderPayments.manageOrderPayment(source.buyer.id, result.order.id, "resume")).checkoutUrl).toBeUndefined();
  expect((await orderPayments.manageOrderPayment(source.buyer.id, result.order.id, "cancel")).order.status).toBe("canceled");
  expect(source.subscription.status).toBe("active");
  expect((await store.getLearningOverview(source.buyer.id)).entitlements.filter(e => e.state === "active")).toHaveLength(1);
});

test("credit upgrade recovers a lost Checkout response using the same order and idempotency key", async () => {
  const source = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const create = stripe.checkout.sessions.create;
  stripe.checkout.sessions.create = (async (...args: Parameters<typeof create>) => { await create(...args); throw new Error("Lost Checkout response"); }) as typeof create;
  try {
    await expect(payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request())).rejects.toThrow("Lost Checkout response");
  } finally { stripe.checkout.sessions.create = create; }
  const last = requests.at(-1)!;
  const recovered = await payment.startPayment(source.buyer, { quoteId: quote.id, locale: "zh-CN", consents: consent }, request());
  expect(requests.at(-1)!.options?.idempotencyKey).toBe(last.options?.idempotencyKey);
  expect(requests.at(-1)!.input).toEqual(last.input);
  expect(recovered.order.stripeCheckoutSessionId).toBe("cs_" + last.options?.idempotencyKey);
  expect((await store.listOrdersForUser(source.buyer.id)).filter(o => o.kind === "upgrade")).toHaveLength(1);
});

test("credit upgrade keeps tax separate from the fixed base credit", async () => {
  const source = await creditSource();
  const { quote } = await productStore.createUpgradeQuote(source.buyer.id, source.source.id);
  const pending = await payment.startPayment(source.buyer, { quoteId: quote.id, consents: consent }, request());
  const paid = paidCredit(pending.order);
  paid.session.total_details!.amount_tax = 600; paid.session.amount_total = 6600;
  Object.assign(paid.invoice, { total: 6600, amount_paid: 6600, amount_due: 6600, total_taxes: [{ amount: 600, tax_behavior: "exclusive" }] });
  expect((await send("checkout.session.completed", "evt_credit_tax", paid.session.id)).status).toBe(200);
  expect(await store.getOrderForUser(source.buyer.id, pending.order.id)).toMatchObject({ amountMinor: 6600, creditMinor: 3900, listAmountMinor: 9900, taxAmountMinor: 600 });
});

test("credit upgrade quote API ignores client credit, target and Coupon and enforces the authenticated owner", async () => {
  const result = await creditSource(12);
  const state = { user: result.buyer as typeof result.buyer | null, store: productStore, paymentFailure };
  (globalThis as any).stripeUpgradeApi = state;
  try {
    const bundle = await build({ entryPoints: [path.join(cwd, "app/api/subscription/quote/route.ts")], bundle: true, write: false, platform: "node", format: "cjs", external: ["next/server"], plugins: [{ name: "credit-session", setup(b) {
      b.onResolve({ filter: /services\/(productStore|productAuth|paymentHttp)$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.stripeUpgradeApi.user}" : args.path.endsWith("paymentHttp") ? "export const paymentFailure=(...args)=>globalThis.stripeUpgradeApi.paymentFailure(...args)" : "export const createQuote=(...args)=>globalThis.stripeUpgradeApi.store.createQuote(...args),createUpgradeQuote=(...args)=>globalThis.stripeUpgradeApi.store.createUpgradeQuote(...args),getQuoteForUser=(...args)=>globalThis.stripeUpgradeApi.store.getQuoteForUser(...args)" }));
    } }] });
    const routeModule = { exports: {} as { POST: (request: Request) => Promise<Response> } };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(path.join(cwd, "package.json")), routeModule, routeModule.exports);
    const invoke = () => routeModule.exports.POST(new Request("https://payment.example.test/api/subscription/quote", { method: "POST", body: JSON.stringify({ kind: "upgrade", subscriptionId: result.source.id, amountMinor: 1, termMonths: 6, couponId: "coupon39", userId: "forged" }) }));
    const response = await invoke(); expect(response.status).toBe(200);
    expect((await response.json()).quote).toMatchObject({ userId: result.buyer.id, amountMinor: 12000, upgradeCredit: { couponId: "coupon78", creditMinor: 7800 }, price: { termMonths: 12 } });
    state.user = await user(); expect((await invoke()).status).not.toBe(200);
    state.user = null; expect((await invoke()).status).toBe(401);
  } finally { delete (globalThis as any).stripeUpgradeApi; }
});


test("reset Sandbox objects ignore late signed events without retrieving deleted local orders", async () => {
  await store.editProductData(data => { data.stripeResetReferences = { sessions: ["cs_reset_test"], subscriptions: ["sub_reset_test"], invoices: ["in_reset_test"] }; });
  for (const [type, id] of [["checkout.session.completed", "cs_reset_test"], ["invoice.paid", "in_reset_test"], ["customer.subscription.deleted", "sub_reset_test"]]) {
    const response = await send(type, "evt_reset_" + id, id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: true, reset: true });
  }
  expect((await send("checkout.session.completed", "evt_reset_invalid", "cs_reset_test", "invalid")).status).toBe(400);
});

test("N34 a lost Stripe expiration response is reconciled as the original learner cancellation", async () => {
  const result = await checkout("science-pc-6"), session = recoverySession(result);
  const expire = stripe.checkout.sessions.expire;
  const before = requests.length;
  let calls = 0;
  stripe.checkout.sessions.expire = (async (id: string) => {
    expect(id).toBe(session.id);
    calls++;
    session.status = "expired";
    throw new Error("response lost after Stripe committed expiration");
  }) as typeof expire;
  try {
    const closed = await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel");
    expect(closed.order).toMatchObject({ status: "canceled", state: "canceled", canResume: false, canCancel: false });
    expect((await store.getOrderForUser(result.buyer.id, result.order.id))?.closureReason).toBe("customer_canceled");
    await orderPayments.manageOrderPayment(result.buyer.id, result.order.id, "cancel");
    expect(calls).toBe(1);
    expect(requests).toHaveLength(before);
  } finally { stripe.checkout.sessions.expire = expire; }
});
