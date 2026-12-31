import { PaymentError } from "@/contracts/payment";
import type { ProductPlan } from "@/contracts/product";
import { readCheckoutView } from "@/repositories/learnerReads";
import { readProductData } from "./productStore";
import { getStripe } from "./stripeClient";
import { assertStripeEnvironment, stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { recoverPayment } from "./paymentRecovery";
import { graceInvoicePayment } from "./graceInvoicePayment";

// Local access can expire before Stripe closes an invoice or delivers a renewal.
// A past-due subscription is never proof that it is safe to start another one.
export async function priorBillingDestination(userId: string, plan: ProductPlan, locale: string, fresh = false) {
  const view = fresh ? await readCheckoutView(userId, "billing") : undefined;
  const data = view ?? await readProductData({ paymentRead: "billing" });
  const destination = `/${locale}/account/my-learning/subscription`;
  for (const sub of data.subscriptions) {
    if (sub.userId !== userId || !sub.stripeSubscriptionId || sub.supersededBy || sub.terminatedByRefundOrderId ||
      sub.stripeEnvironment && sub.stripeEnvironment !== stripeSandboxEnvironment()) continue;
    const original = data.plans.find(item => item.id === sub.planId);
    const scope = sub.scope || original?.scope;
    if ((sub.device || original?.device || "pc") !== plan.device || sub.planId !== plan.id &&
      scope !== "everything" && plan.scope !== "everything" &&
      !(scope === plan.scope && (sub.scopeId || original?.scopeId) === plan.scopeId)) continue;
    if (sub.source === "purchase" && sub.state !== "expired" && sub.state !== "grace" && Date.parse(sub.validTo) > Date.now()) continue;
    const stripe = getStripe();
    const remote = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId, { expand: ["latest_invoice"] });
    assertStripeEnvironment(remote);
    if (!sub.stripeCustomerId || remote.id !== sub.stripeSubscriptionId || stripeIdentity(remote.customer) !== sub.stripeCustomerId) {
      throw new PaymentError("payment_unavailable", 503);
    }
    const invoice = typeof remote.latest_invoice === "string" ? await stripe.invoices.retrieve(remote.latest_invoice) : remote.latest_invoice;
    if (invoice) {
      assertStripeEnvironment(invoice);
      if (invoice.id !== stripeIdentity(remote.latest_invoice) || invoiceSubscription(invoice) !== remote.id || stripeIdentity(invoice.customer) !== sub.stripeCustomerId) {
        throw new PaymentError("payment_unavailable", 503);
      }
      if (invoice.status === "paid" && invoice.billing_reason === "subscription_cycle"
        && invoice.lines.data.some(line => line.period.end * 1000 > Date.now())) {
        await recoverPayment({ key: "invoice:" + invoice.id, reference: invoice.id, kind: "invoice",
          created: Date.now(), due: Date.now(), attempts: 0, priority: 0 });
        const order = (await readProductData({ paymentRead: "billingRecovered" })).orders.find(o => o.userId === userId && o.stripeSubscriptionId === remote.id
          && o.stripeInvoiceId === invoice.id && o.status === "paid");
        if (!order || order.reconciliation?.errorCode === "duplicate_payment") throw new PaymentError("payment_pending", 409);
        return { order, checkoutUrl: destination };
      }
      if (invoice.status === "open" || invoice.status === "draft") {
        const failed = data.orders.find(o => o.userId === userId && o.stripeSubscriptionId === remote.id &&
          o.stripeInvoiceId === invoice.id && o.status === "failed" && o.amountMinor === invoice.amount_due && o.currency === "usd");
        if (failed && sub.planId === plan.id && sub.state === "grace" && invoice.status === "open"
          && failed.planId === plan.id && failed.price && failed.amountMinor === plan.amountMinor) {
          const result = await graceInvoicePayment(userId, sub.id);
          return { order: failed, checkoutUrl: result.url || destination };
        }
        throw new PaymentError("payment_pending", 409);
      }
    }
    if (!["canceled", "incomplete_expired"].includes(remote.status)) throw new PaymentError("payment_pending", 409);
    // Earlier outstanding invoices can survive a newer invoice. Do not offer a
    // second subscription while a debt on the same contract is still collectible.
    const open = await stripe.invoices.list({ subscription: remote.id, status: "open", limit: 1 });
    if (open.has_more || open.data.length) throw new PaymentError("payment_pending", 409);
  }
}
