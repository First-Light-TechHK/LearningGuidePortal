import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getStripe } from '../../services/stripeClient';
import { stripeOrderReceipt } from '../../services/paymentService';

test('receipt resolution verifies original payment references even for identical totals', async (t) => {
  const previousKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_receipt_contract';
  t.after(() => {
    if (previousKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousKey;
  });
  const stripe = getStripe();
  const order = { id: 'order_this', userId: 'user_this', kind: 'purchase', paymentMode: 'stripe', status: 'paid', currency: 'usd', amountMinor: 1500 } as const;
  const invoice = { id: 'in_other_cycle', status: 'paid', currency: 'usd', amount_paid: 1500, hosted_invoice_url: 'https://invoice.stripe.com/other' };
  t.mock.method(stripe.checkout.sessions, 'retrieve', async () => ({ id: 'cs_original', status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: 1500, invoice: 'in_original' }));
  t.mock.method(stripe.invoices, 'retrieve', async () => invoice);
  await t.test('historical session resolves only its own billing cycle', async () => {
    assert.equal(await stripeOrderReceipt({ ...order, stripeCheckoutSessionId: 'cs_original' }), null);
  });
  const intent = { id: 'pi_original', status: 'succeeded', currency: 'usd', amount_received: 1500, latest_charge: 'ch_original', metadata: { app: 'learning_guide', userId: String(order.userId), orderId: String(order.id) } };
  const charge = { id: 'ch_original', payment_intent: 'pi_original', amount: 1500, currency: 'usd', paid: true, refunded: false, receipt_url: 'https://pay.stripe.com/receipts/test' };
  t.mock.method(stripe.paymentIntents, 'retrieve', async () => intent);
  t.mock.method(stripe.charges, 'retrieve', async () => charge);
  const read = () => stripeOrderReceipt({ ...order, stripePaymentIntentId: 'pi_original' });
  await t.test('matching original charge remains available', async () => assert.equal((await read())?.url, charge.receipt_url));
  await t.test('a different charge with the same amount and parent is rejected', async () => {
    charge.id = 'ch_other';
    try { assert.equal(await read(), null); } finally { charge.id = intent.latest_charge; }
  });
  await t.test('a charge attached to another payment is rejected', async () => {
    charge.payment_intent = 'pi_other';
    try { assert.equal(await read(), null); } finally { charge.payment_intent = intent.id; }
  });
  await t.test('a known different owner is rejected', async () => {
    intent.metadata.userId = 'user_other';
    assert.equal(await read(), null);
  });
});

test('an outstanding invoice payment link requires a verified USD invoice', async t => {
  const previous = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_invoice_fixture';
  t.after(() => { if (previous === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previous; });
  const { getSubscriptionPaymentUrl } = await import('../../services/stripeClient');
  const invoice = { id: 'in_owned', currency: 'usd' as string | undefined, status: 'open', hosted_invoice_url: 'https://invoice.stripe.com/i/fixture' };
  t.mock.method(getStripe().subscriptions, 'retrieve', async () => ({ id: 'sub_test', customer: 'cus_test', latest_invoice: invoice }));
  const read = (id = 'sub_test', customer = 'cus_test') => getSubscriptionPaymentUrl(id, customer, (_source, current) => {
    if (current.id !== 'in_owned') throw new Error('unrelated invoice');
  });
  assert.equal(await read(), invoice.hosted_invoice_url);
  await assert.rejects(read('sub_other'), /invalid_request/);
  await assert.rejects(read('sub_test', 'cus_other'), /invalid_request/);
  invoice.id = 'other';
  await assert.rejects(read(), /unrelated invoice/);
  invoice.id = 'in_owned';
  invoice.status = 'paid';
  assert.equal(await read(), null);
  invoice.status = 'open';
  for (const currency of ['cny', 'eur', undefined]) {
    invoice.currency = currency;
    await assert.rejects(read(), /invalid_request/);
  }
  invoice.currency = 'usd';
  invoice.hosted_invoice_url = 'https://invoice.stripe.com.example.test/i/foreign';
  await assert.rejects(read(), /invalid_request/);
});

test('one-time upgrade requests its receipt for the account email and lets Checkout collect missing addresses', async (t) => {
  const { createHostedUpgradeCheckout } = await import('../../services/stripeClient');
  const stripe = getStripeForCheckout();
  const calls = t.mock.method(stripe.checkout.sessions, 'create', async (params: import('stripe').Stripe.Checkout.SessionCreateParams) =>
    ({ id: 'cs_test', url: 'https://checkout.stripe.com/test', currency: params.currency, metadata: params.metadata }));
  const input = { upgradePriceId: 'price_test', origin: 'https://example.test', locale: 'en-GB' as const, userEmail: 'learner@example.test', orderId: 'order_test', userId: 'user_test', quoteId: 'quote_test', planId: 'plan_test', sourceSubscriptionId: 'sub_test', planName: 'Paid upgrade', amountMinor: 1500, currency: 'usd' };
  await createHostedUpgradeCheckout(input);
  await createHostedUpgradeCheckout({ ...input, userEmail: null });
  await createHostedUpgradeCheckout({ ...input, userEmail: 'wechat-123@local.invalid' });
  const [first, second, legacy] = calls.mock.calls.map(call => call.arguments[0] as import('stripe').Stripe.Checkout.SessionCreateParams);
  for (const params of [first, second, legacy]) {
    assert.equal(params.currency, 'usd');
    assert.deepEqual(params.adaptive_pricing, { enabled: false });
  }
  assert.equal(first.payment_intent_data?.receipt_email, input.userEmail);
  assert.equal(first.payment_intent_data?.metadata?.orderId, input.orderId);
  assert.equal(second.payment_intent_data?.receipt_email, undefined);
  assert.equal(second.customer_email, undefined);
  assert.equal(legacy.customer_email, undefined);
  assert.equal(legacy.payment_intent_data?.receipt_email, undefined);
  function getStripeForCheckout() {
    const previous = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = 'sk_test_receipt_fixture';
    t.after(() => { if (previous === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = previous; });
    return getStripe();
  }
});

test('subscription Checkout supplies the billing email or lets Stripe collect it for legacy accounts', async (t) => {
  const previous = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_subscription_receipt';
  t.after(() => {
    if (previous === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previous;
  });
  const { createHostedCheckout, createHostedTrialCheckout } = await import('../../services/stripeClient');
  const calls = t.mock.method(getStripe().checkout.sessions, 'create', async (params: import('stripe').Stripe.Checkout.SessionCreateParams) =>
    ({ id: 'cs_test', url: 'https://checkout.stripe.com/test', currency: params.currency, metadata: params.metadata }));
  const input = {
    origin: 'https://example.test', locale: 'en-GB' as const,
    orderId: 'order_test', userId: 'user_test', quoteId: 'quote_test', planId: 'plan_test', courseId: 'course_test',
    planName: 'Subscription', amountMinor: 1500, currency: 'usd', termMonths: 6,
    price: { stripePriceId: 'price_test', lookupKey: 'test', amountMinor: 1500, currency: 'usd' as const, termMonths: 6 as const },
  };
  for (const checkout of [createHostedCheckout, createHostedTrialCheckout]) {
    for (const userEmail of ['learner@example.test', null, 'wechat-123@local.invalid', '  ']) {
      await checkout({ ...input, userEmail });
      const params = calls.mock.calls.at(-1)!.arguments[0] as import('stripe').Stripe.Checkout.SessionCreateParams;
      assert.equal(params.mode, 'subscription');
      assert.equal(params.currency, 'usd');
      assert.deepEqual(params.adaptive_pricing, { enabled: false });
      assert.equal(params.customer_email, userEmail === 'learner@example.test' ? userEmail : undefined);
      assert.equal(params.payment_intent_data, undefined);
      assert.equal(params.subscription_data?.metadata?.userId, input.userId);
    }
  }
});
