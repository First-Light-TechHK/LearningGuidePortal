import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import { subscriptionHistoryOrder } from "../../contracts/subscription-records";
import { getMessages } from "../../lib/i18n/messages";

type Route = typeof import("../../app/[locale]/account/my-learning/subscription/page").default;

test("My Subscriptions separates settled history, owned pending returns, trial activation and legacy links", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { default as subscription } from './app/[locale]/account/my-learning/subscription/page';
      export { default as legacyOrders } from './app/[locale]/account/my-learning/subscription/orders/page';
      export { default as checkout } from './app/[locale]/portal/payment/checkout/page';
      export { default as success } from './app/[locale]/portal/payment/success/page';
      export { default as orders } from './app/[locale]/portal/payment/orders/page';
    ` }, bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react/jsx-runtime", "next/link"],
    plugins: [{ name: "route-fixtures", setup(build) {
      build.onResolve({ filter: /^next\/navigation$|services\/(productStore|productAuth|orderPaymentService|subscriptionPresentationService)$|components\/portal\/(AccountNav|PortalHeader|PortalFooter|PaymentReturnSync|LocalCheckout|SubscriptionManager)$/ }, args => ({ path: args.path.split("/").at(-1)!, namespace: "fixture" }));
      build.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => {
        const state = "globalThis.subscriptionOrderRoutes";
        const contents: Record<string, string> = {
          navigation: "export function redirect(url) { throw new Error(url) }",
          productAuth: `export async function currentProductUser() { return ${state}.user }`,
          productStore: `
            export async function getOrderForUser(id, orderId) { return ${state}.orders.find(order => order.userId === id && order.id === orderId) }
            export async function getLearningOverview() { return { entitlements: [] } }
            export async function getSubscriptionOverview(id) { return { subscriptions: [], orders: ${state}.orders.filter(order => order.userId === id) } }`,
          orderPaymentService: `export async function listManagedOrders(id) { ${state}.listRequests.push(id); return ${state}.orders.filter(order => order.userId === id) }`,
          subscriptionPresentationService: "export async function presentSubscriptionOrders(orders) { return orders }",
          AccountNav: "export const AccountNav = () => <nav data-account-nav />",
          PaymentReturnSync: `export function PaymentReturnSync(props) { ${state}.checks.push(props); return null }`,
          LocalCheckout: "export const LocalCheckout = ({ copy }) => <button>{copy.complete}</button>",
          SubscriptionManager: "export const SubscriptionManager = ({ initialOrders }) => <section data-records={JSON.stringify(initialOrders)} data-payment-history={initialOrders.map(order => order.id).join(',')} />"
        };
        return { loader: "tsx", resolveDir: process.cwd(), contents: contents[path] ?? `export const ${path} = () => null` };
      });
    } }]
  });
  const routeModule = { exports: {} as { subscription: Route; legacyOrders: Route; orders: Route; checkout: Route; success: Route } };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), routeModule, routeModule.exports);
  const { subscription, legacyOrders, orders, checkout, success } = routeModule.exports;
  const state = {
    user: { id: "learner", nickname: "Learner" } as { id: string; nickname: string } | null,
    orders: [
      { id: "demo", userId: "learner", status: "pending", paymentMode: "demo", amountMinor: 3900, currency: "usd", planId: "science" },
      { id: "refund", userId: "learner", status: "refunded" },
      { id: "failed", userId: "learner", status: "failed", paymentMode: "stripe" },
      { id: "trial", userId: "learner", status: "pending", paymentMode: "stripe", kind: "trial_activation" },
      { id: "upgrade", userId: "learner", status: "pending", paymentMode: "stripe", kind: "upgrade" },
      { id: "paid", userId: "learner", status: "paid", paymentMode: "stripe", checkoutCreation: { idempotencyKey: "private-order-marker" } },
      { id: "return", userId: "learner", status: "pending", paymentMode: "stripe", kind: "purchase" },
      { id: "closed", userId: "learner", status: "canceled", paymentMode: "stripe" }, { id: "foreign", userId: "other", status: "pending", paymentMode: "stripe" }
    ],
    checks: [] as unknown[],
    listRequests: [] as string[]
  };
  const fixture = globalThis as typeof globalThis & { subscriptionOrderRoutes?: typeof state };
  fixture.subscriptionOrderRoutes = state;
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const invoke = (route: Route, orderId?: string | string[], confirm?: string) => route({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ orderId, confirm }) });
      const base = `/${locale}/account/my-learning/subscription`;
      const target = `${base}?orderId=return`;
      const { learning } = getMessages(locale);
      for (const selection of [undefined, "paid", "foreign", "refund", "trial", "upgrade", "return", "closed", "failed", "demo"]) {
        const html = renderToStaticMarkup(await invoke(subscription, selection));
        assert.match(html, /data-payment-history="refund,paid"/);
        assert.match(html, /data-account-nav/);
        assert.doesNotMatch(html, /private-order-marker|role="(status|alert)"|portal-success|data-orders|foreign|Pending Orders|待支付订单|\/orders|Closed orders|已关闭订单/);
        const sync = selection === "trial" || selection === "upgrade" || selection === "return";
        assert.deepEqual(state.checks.splice(0), sync ? [{ orderId: selection, locale }] : []);
      }
      const originalOrders = state.orders;
      const review = { id: "needs-review", userId: "learner", status: "pending", paymentMode: "stripe",
        kind: "purchase", paymentReview: { paidMismatch: true } };
      state.orders = [...originalOrders, review];
      for (const selection of [undefined, "needs-review", "return"]) {
        const html = renderToStaticMarkup(await invoke(subscription, selection));
        assert.doesNotMatch(html, /needs-review|role="(alert|status)"|portal-form-error/);
        assert.deepEqual(state.checks.splice(0), [{ orderId: selection ?? review.id, locale }]);
      }
      state.orders = originalOrders;
      for (const route of [legacyOrders, orders]) {
        await assert.rejects(invoke(route, "return", "1"), { message: target });
        await assert.rejects(invoke(route, "paid"), { message: `${base}?orderId=paid` });
        for (const malformed of [undefined, "", "bad id", "return&confirm=1", "x".repeat(161), ["return", "foreign"]]) {
          await assert.rejects(invoke(route, malformed, "1"), { message: base });
        }
      }
      const saved = state.orders;
      state.orders = [];
      assert.doesNotMatch(renderToStaticMarkup(await invoke(subscription)), /Pending Orders|待支付订单|\/orders/);
      state.orders = saved;
      await assert.rejects(invoke(success, "return"), { message: target });
      for (const id of ["closed", "failed", "paid"]) await assert.rejects(invoke(success, id), { message: base });
      const demo = renderToStaticMarkup(await invoke(checkout, "demo"));
      assert.ok(demo.includes(learning.completePayment));
      for (const copy of [learning.pending, learning.orderStatus, learning.checkoutDescription]) assert.ok(!demo.includes(copy));
      await assert.rejects(invoke(checkout, "return"), { message: `/${locale}/account/my-learning` });
      const signedIn = state.user;
      state.user = null;
      assert.ok(state.listRequests.splice(0).every(id => id === "learner"));
      await assert.rejects(invoke(orders, "return", "1"), { message: target });
      await assert.rejects(invoke(subscription, "return"), { message: `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(`${base}?orderId=return`)}` });
      await assert.rejects(invoke(subscription, ["return", "foreign"]), { message: `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(base)}` });
      assert.equal(state.listRequests.length, 0);
      state.user = signedIn;
    }
  } finally {
    delete fixture.subscriptionOrderRoutes;
  }
});

test("payment history retains receipts and grouping without leaking Checkout, plan or upgrade internals", () => {
  const order = {
    id: "order", paymentMode: "stripe", kind: "upgrade", status: "paid", createdAt: "2026-12-01", paidAt: "2026-12-02",
    amountMinor: 3900, currency: "usd", stripeSubscriptionId: "subscription", sourceSubscriptionId: "source",
    stripeInvoiceId: "private-invoice", stripeCheckoutSessionId: "private-session", checkoutCreation: { idempotencyKey: "private-key" },
    plan: { id: "science", name: "Science", providerData: "private-plan" },
    upgradeProration: { subscriptionId: "subscription", customerId: "private-customer" },
  } as const;
  const history = subscriptionHistoryOrder(order);
  assert.doesNotMatch(JSON.stringify(history), /private-/);
  assert.equal(history.receiptAvailable, true);
  assert.equal(history.paidAt, order.paidAt);
  assert.deepEqual(history.plan, { id: "science", name: "Science" });
  assert.equal(history.sourceSubscriptionId, "source");
  assert.deepEqual(history.upgradeProration, { subscriptionId: "subscription" });
  assert.equal(subscriptionHistoryOrder({ ...order, status: "refunded" }).receiptAvailable, false);
});
