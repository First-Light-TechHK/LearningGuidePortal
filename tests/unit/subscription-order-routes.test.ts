import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import { getMessages } from "../../lib/i18n/messages";

type Route = typeof import("../../app/[locale]/account/my-learning/subscription/page").default;

test("My Subscription keeps pending orders and payment confirmation in the standalone payment flow", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { default as subscription } from './app/[locale]/account/my-learning/subscription/page';
      export { default as legacyOrders } from './app/[locale]/account/my-learning/subscription/orders/page';
      export { default as orders } from './app/[locale]/portal/payment/orders/page';
    ` }, bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react/jsx-runtime"],
    plugins: [{ name: "route-fixtures", setup(build) {
      build.onResolve({ filter: /^next\/navigation$|services\/(productStore|productAuth|orderPaymentService|subscriptionPresentationService)$|components\/portal\/(AccountNav|PortalHeader|PortalFooter|PendingOrders|SubscriptionManager)$/ }, args => ({ path: args.path.split("/").at(-1)!, namespace: "fixture" }));
      build.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => {
        const state = "globalThis.subscriptionOrderRoutes";
        const contents: Record<string, string> = {
          navigation: "export function redirect(url) { throw new Error(url) }",
          productAuth: `export async function currentProductUser() { return ${state}.user }`,
          productStore: `export async function getSubscriptionOverview(id) { return { subscriptions: [], orders: ${state}.orders.filter(order => order.userId === id) } }`,
          orderPaymentService: `export async function listManagedOrders(id) { ${state}.listRequests.push(id); return ${state}.orders.filter(order => order.userId === id) }`,
          subscriptionPresentationService: "export async function presentSubscriptionOrders(orders) { return orders }",
          AccountNav: "export const AccountNav = () => <nav data-account-nav />",
          PendingOrders: "export const PendingOrders = ({ initialOrders, returnOrderId, confirmPayment }) => <section data-orders={initialOrders.map(order => order.id).join(',')} data-selected={returnOrderId} data-confirming={confirmPayment} />",
          SubscriptionManager: "export const SubscriptionManager = ({ initialOrders }) => <section data-payment-history={initialOrders.map(order => order.id).join(',')} />"
        };
        return { loader: "tsx", resolveDir: process.cwd(), contents: contents[path] ?? `export const ${path} = () => null` };
      });
    } }]
  });
  const routeModule = { exports: {} as { subscription: Route; legacyOrders: Route; orders: Route } };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), routeModule, routeModule.exports);
  const { subscription, legacyOrders, orders } = routeModule.exports;
  const state = {
    user: { id: "learner", nickname: "Learner" } as { id: string; nickname: string } | null,
    orders: [
      { id: "pending order", userId: "learner", status: "pending" }, { id: "paid", userId: "learner", status: "paid", paymentMode: "stripe" },
      { id: "return", userId: "learner", status: "pending", paymentMode: "stripe", kind: "purchase" },
      { id: "closed", userId: "learner", status: "canceled" }, { id: "foreign", userId: "other", status: "pending" }
    ],
    listRequests: [] as string[]
  };
  const fixture = globalThis as typeof globalThis & { subscriptionOrderRoutes?: typeof state };
  fixture.subscriptionOrderRoutes = state;
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const invoke = (route: Route, orderId?: string | string[], confirm?: string) => route({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ orderId, confirm }) });
      const base = `/${locale}/account/my-learning/subscription`;
      const paymentOrders = `/${locale}/portal/payment/orders`;
      const target = `${paymentOrders}?orderId=pending%20order`;
      const paymentReturn = `${paymentOrders}?orderId=return&confirm=1`;
      const text = getMessages(locale).orderManagement;
      for (const selection of [undefined, "paid", "foreign"]) {
        const html = renderToStaticMarkup(await invoke(subscription, selection));
        assert.match(html, /data-payment-history="paid,closed"/);
        assert.match(html, /data-account-nav/);
        assert.equal(html.includes("portal-success"), selection === "paid");
        assert.doesNotMatch(html, /data-orders|pending order|foreign/);
        for (const copy of [text.title, text.confirming, text.stillChecking]) assert.equal(html.includes(copy), false);
      }
      assert.equal(state.listRequests.length, 0);
      await assert.rejects(invoke(subscription, "pending order"), { message: target });
      await assert.rejects(invoke(subscription, "return"), { message: paymentReturn });
      await assert.rejects(invoke(subscription, "closed"), { message: `${paymentOrders}?orderId=closed` });
      await assert.rejects(invoke(legacyOrders, "return", "1"), { message: paymentReturn });
      await assert.rejects(invoke(legacyOrders, "pending order"), { message: target });
      await assert.rejects(invoke(legacyOrders, ["return", "foreign"], "1"), { message: paymentOrders });
      assert.equal(state.listRequests.length, 0);

      const html = renderToStaticMarkup(await invoke(orders, "pending order"));
      assert.match(html, /data-selected="pending order"/);
      assert.doesNotMatch(html, /data-account-nav|foreign/);
      const confirming = renderToStaticMarkup(await invoke(orders, "return", "1"));
      assert.match(confirming, /data-selected="return" data-confirming="true"/);
      assert.doesNotMatch(confirming, /data-account-nav|data-payment-history/);
      assert.doesNotMatch(renderToStaticMarkup(await invoke(orders, "foreign", "1")), /data-selected|foreign|data-confirming="true"/);
      await assert.rejects(invoke(orders, "paid", "1"), { message: `${base}?orderId=paid` });
      await assert.rejects(invoke(orders, "paid"), { message: base });
      state.listRequests.length = 0;

      const signedIn = state.user;
      state.user = null;
      await assert.rejects(invoke(orders, "pending order"), { message: `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(target)}` });
      await assert.rejects(invoke(orders, "return", "1"), { message: `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(paymentReturn)}` });
      assert.equal(state.listRequests.length, 0);
      state.user = signedIn;
    }
  } finally {
    delete fixture.subscriptionOrderRoutes;
  }
});
