'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeStripePayments } = require('../src/clients');

// A stand-in for the Stripe library that records every call.
function fakeStripe(respond) {
  const calls = [];
  return {
    calls,
    refunds: {
      async create(params, options) {
        calls.push({ refund: params, options });
        return { id: 're_1' };
      },
    },
    paymentIntents: {
      async create(params, options) {
        calls.push({ params, options });
        return respond(params);
      },
      async cancel(id) {
        calls.push({ cancel: id });
        return { id };
      },
    },
  };
}

const ok = (params) => ({ id: 'pi_1', status: params.confirm ? 'succeeded' : 'requires_payment_method', client_secret: 'secret_1' });
const declined = () => { throw Object.assign(new Error('Your card was declined'), { type: 'StripeCardError', payment_intent: { id: 'pi_declined' } }); };

test('overtime is $25, off session, and safe to retry', async () => {
  const stripe = fakeStripe(ok);
  const result = await makeStripePayments(stripe).chargeOvertime({ customerId: 'cus_1', paymentMethodId: 'pm_1', partId: 'p1', amountCents: 2500, destinationAccountId: 'acct_9' });
  assert.deepEqual(result, { id: 'pi_1', status: 'succeeded' });
  const { params, options } = stripe.calls[0];
  assert.equal(params.amount, 2500);
  assert.deepEqual(params.transfer_data, { destination: 'acct_9' }); // paid out to the suite
  assert.equal(params.off_session, true);
  assert.equal(params.confirm, true);
  assert.equal(params.metadata.purpose, 'overtime');
  assert.equal(options.idempotencyKey, 'overtime-p1');
});

test('a declined overtime card is a failed charge, but a network error is thrown so it is retried', async () => {
  const declinedResult = await makeStripePayments(fakeStripe(declined)).chargeOvertime({ customerId: 'c', paymentMethodId: 'm', partId: 'p1', amountCents: 2500 });
  assert.deepEqual(declinedResult, { id: 'pi_declined', status: 'failed' });
  const boom = fakeStripe(() => { throw Object.assign(new Error('network'), { type: 'StripeConnectionError' }); });
  await assert.rejects(() => makeStripePayments(boom).chargeOvertime({ customerId: 'c', paymentMethodId: 'm', partId: 'p1', amountCents: 2500 }), /network/);
});

test('rental with the card on file charges it right away', async () => {
  const stripe = fakeStripe(ok);
  const result = await makeStripePayments(stripe).createRentalIntent({ amountCents: 8000, customerId: 'cus_1', partId: 'p1', paymentMethodId: 'pm_1', saveCard: false });
  assert.equal(result.status, 'succeeded');
  const { params, options } = stripe.calls[0];
  assert.equal(params.amount, 8000);
  assert.equal(params.payment_method, 'pm_1');
  assert.equal(params.confirm, true);
  assert.equal(params.metadata.purpose, 'rental');
  assert.equal(options.idempotencyKey, 'rental-p1');
});

test('rental with a different card returns a secret for the page to finish, and can save the card', async () => {
  const stripe = fakeStripe(ok);
  const pay = makeStripePayments(stripe);
  const saved = await pay.createRentalIntent({ amountCents: 10000, customerId: 'cus_1', partId: 'p2', paymentMethodId: null, saveCard: true });
  assert.deepEqual(saved, { id: 'pi_1', status: 'requires_payment_method', clientSecret: 'secret_1' });
  assert.equal(stripe.calls[0].params.payment_method, undefined);
  assert.equal(stripe.calls[0].params.confirm, undefined);
  assert.equal(stripe.calls[0].params.setup_future_usage, 'off_session');
  assert.equal(stripe.calls[0].params.metadata.save_card, 'true');

  await pay.createRentalIntent({ amountCents: 10000, customerId: 'cus_1', partId: 'p3', paymentMethodId: null, saveCard: false });
  assert.equal(stripe.calls[1].params.setup_future_usage, undefined);
  assert.equal(stripe.calls[1].params.metadata.save_card, 'false');
});

test('a declined rental card comes back as failed with no secret', async () => {
  const result = await makeStripePayments(fakeStripe(declined)).createRentalIntent({ amountCents: 5000, customerId: 'c', partId: 'p4', paymentMethodId: 'pm_1', saveCard: false });
  assert.deepEqual(result, { id: 'pi_declined', status: 'failed', clientSecret: null });
});

test('an unpaid payment can be cancelled', async () => {
  const stripe = fakeStripe(ok);
  await makeStripePayments(stripe).cancelIntent('pi_9');
  assert.deepEqual(stripe.calls[0], { cancel: 'pi_9' });
});

test('a cancellation refund sends the saved amount and is safe to retry', async () => {
  const stripe = fakeStripe(ok);
  const result = await makeStripePayments(stripe).refundRental({ paymentIntentId: 'pi_1', amountCents: 4000, partId: 'p1' });
  assert.deepEqual(result, { id: 're_1' });
  assert.deepEqual(stripe.calls[0].refund, { payment_intent: 'pi_1', amount: 4000, reverse_transfer: true }); // comes back out of the suite's payout
  assert.equal(stripe.calls[0].options.idempotencyKey, 'cancel-p1');
});

// ---- Checkout that always saves the card ----

function stripeWithCheckout(extra = {}) {
  const calls = [];
  return {
    calls,
    checkout: {
      sessions: {
        async create(params, options) { calls.push({ session: params, options }); return { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }; },
        async expire(id) { calls.push({ expire: id }); return { id }; },
      },
    },
    paymentIntents: { async retrieve(id) { calls.push({ retrieve: id }); return extra.intent; } },
    paymentMethods: { async retrieve(id) { calls.push({ method: id }); return extra.method; } },
  };
}

test('checkout always asks Stripe to save the card for later charges, and can only be opened once per booking', async () => {
  const stripe = stripeWithCheckout();
  const result = await makeStripePayments(stripe).createCheckoutSession({
    amountCents: 8000, customerId: 'cus_1', partId: 'p1', description: 'Chair rental',
    successUrl: 'https://app.test/?paid=p1', cancelUrl: 'https://app.test/?cancelled=p1',
  });
  assert.deepEqual(result, { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' });
  const { session, options } = stripe.calls[0];
  assert.equal(session.mode, 'payment');
  assert.equal(session.customer, 'cus_1');
  assert.equal(session.payment_intent_data.setup_future_usage, 'off_session');
  assert.equal(session.payment_intent_data.metadata.part_id, 'p1');
  assert.equal(session.payment_intent_data.metadata.save_card, 'true');
  assert.equal(session.line_items[0].price_data.unit_amount, 8000);
  assert.equal(session.client_reference_id, 'p1');
  assert.equal(options.idempotencyKey, 'checkout-p1');
});

test('an unpaid checkout page can be closed', async () => {
  const stripe = stripeWithCheckout();
  await makeStripePayments(stripe).expireCheckoutSession('cs_9');
  assert.deepEqual(stripe.calls[0], { expire: 'cs_9' });
});

test('a card counts as saved only when it is attached to the same customer who paid', async () => {
  const good = stripeWithCheckout({ intent: { customer: 'cus_1', payment_method: 'pm_1' }, method: { customer: 'cus_1' } });
  assert.deepEqual(await makeStripePayments(good).verifyCardSaved('pi_1'), { saved: true, customerId: 'cus_1', paymentMethodId: 'pm_1' });

  const loose = stripeWithCheckout({ intent: { customer: 'cus_1', payment_method: 'pm_1' }, method: { customer: null } });
  assert.deepEqual(await makeStripePayments(loose).verifyCardSaved('pi_1'), { saved: false, reason: 'not_attached' });

  const otherCustomer = stripeWithCheckout({ intent: { customer: 'cus_1', payment_method: 'pm_1' }, method: { customer: 'cus_2' } });
  assert.equal((await makeStripePayments(otherCustomer).verifyCardSaved('pi_1')).saved, false);

  const noCustomer = stripeWithCheckout({ intent: { customer: null, payment_method: 'pm_1' }, method: { customer: null } });
  assert.deepEqual(await makeStripePayments(noCustomer).verifyCardSaved('pi_1'), { saved: false, reason: 'no_customer' });

  const noMethod = stripeWithCheckout({ intent: { customer: 'cus_1', payment_method: null } });
  assert.deepEqual(await makeStripePayments(noMethod).verifyCardSaved('pi_1'), { saved: false, reason: 'no_payment_method' });
});

// ---------- Marketplace: payouts to business owners and the monthly subscription ----------

function recorder(returns = {}) {
  const calls = [];
  const rec = (name) => async (...args) => { calls.push({ name, args }); return returns[name] || { id: `${name}_1`, url: `https://stripe.test/${name}` }; };
  return {
    calls,
    accounts: { create: rec('accounts.create'), retrieve: rec('accounts.retrieve') },
    accountLinks: { create: rec('accountLinks.create') },
    checkout: { sessions: { create: rec('checkout.create') } },
    billingPortal: { sessions: { create: rec('portal.create') } },
    refunds: { create: rec('refunds.create') },
    subscriptions: { retrieve: async () => ({ items: { data: [{ id: 'si_1', price: { unit_amount: returns.currentAmount || 1999, product: 'prod_1' } }] } }), update: rec('subscriptions.update') },
  };
}

test('rent checkout is paid out to the business owner when the suite has a connected account', async () => {
  const stripe = recorder();
  await makeStripePayments(stripe).createCheckoutSession({ amountCents: 8000, customerId: 'cus_1', partId: 'p1', description: 'x', successUrl: 's', cancelUrl: 'c', destinationAccountId: 'acct_77' });
  const params = stripe.calls[0].args[0];
  assert.deepEqual(params.payment_intent_data.transfer_data, { destination: 'acct_77' });
  assert.equal(params.payment_intent_data.setup_future_usage, 'off_session'); // the card is still saved
  assert.equal(params.payment_intent_data.application_fee_amount, undefined); // no per-booking cut: the platform earns from subscriptions
});

test('the platform\'s own suite keeps the money on the platform', async () => {
  const stripe = recorder();
  await makeStripePayments(stripe).createCheckoutSession({ amountCents: 8000, customerId: 'cus_1', partId: 'p1', description: 'x', successUrl: 's', cancelUrl: 'c' });
  assert.equal(stripe.calls[0].args[0].payment_intent_data.transfer_data, undefined);
});

test('a suite gets one Express connected account and an onboarding link', async () => {
  const stripe = recorder();
  const pay = makeStripePayments(stripe);
  const account = await pay.createConnectAccount({ suiteId: 's1', email: 'o@x.com', name: 'Studio 9' });
  assert.equal(account.id, 'accounts.create_1');
  const [params, options] = stripe.calls[0].args;
  assert.equal(params.type, 'express');
  assert.deepEqual(params.capabilities, { card_payments: { requested: true }, transfers: { requested: true } });
  assert.equal(options.idempotencyKey, 'connect-s1');
  await pay.createOnboardingLink({ accountId: 'acct_1', refreshUrl: 'r', returnUrl: 'u' });
  assert.equal(stripe.calls[1].args[0].type, 'account_onboarding');
});

test('an owner can be paid only when Stripe has their details, payouts and transfers are all on', async () => {
  const status = async (account) => makeStripePayments(recorder({ 'accounts.retrieve': account })).getAccountStatus('acct_1');
  assert.equal((await status({ details_submitted: true, payouts_enabled: true, capabilities: { transfers: 'active' } })).payoutsEnabled, true);
  assert.equal((await status({ details_submitted: false, payouts_enabled: true, capabilities: { transfers: 'active' } })).payoutsEnabled, false);
  assert.equal((await status({ details_submitted: true, payouts_enabled: false, capabilities: { transfers: 'active' } })).payoutsEnabled, false);
  assert.equal((await status({ details_submitted: true, payouts_enabled: true, capabilities: { transfers: 'pending' } })).payoutsEnabled, false);
});

test('the monthly subscription is a Stripe subscription tagged with the suite, with an optional trial', async () => {
  const stripe = recorder();
  const pay = makeStripePayments(stripe);
  await pay.createSubscriptionCheckout({ suiteId: 's1', customerId: 'cus_9', amountCents: 4900, trialDays: 14, successUrl: 's', cancelUrl: 'c' });
  const params = stripe.calls[0].args[0];
  assert.equal(params.mode, 'subscription');
  assert.equal(params.line_items[0].price_data.recurring.interval, 'month');
  assert.equal(params.line_items[0].price_data.unit_amount, 4900);
  assert.equal(params.subscription_data.metadata.suite_id, 's1');
  assert.equal(params.subscription_data.trial_period_days, 14);

  await pay.createSubscriptionCheckout({ suiteId: 's2', customerId: 'cus_9', priceId: 'price_abc', trialDays: 0, successUrl: 's', cancelUrl: 'c' });
  const second = stripe.calls[1].args[0];
  assert.deepEqual(second.line_items[0], { price: 'price_abc', quantity: 1 });
  assert.equal(second.subscription_data.trial_period_days, undefined);
});

test('reversing an overtime charge also takes it back from the suite payout', async () => {
  const stripe = recorder();
  await makeStripePayments(stripe).refundOvertime({ paymentIntentId: 'pi_5', partId: 'p5' });
  const [params, options] = stripe.calls[0].args;
  assert.deepEqual(params, { payment_intent: 'pi_5', reverse_transfer: true });
  assert.equal(options.idempotencyKey, 'reverse-p5');
});

test('a platform-owned suite has no payout to take back, so refunds leave reverse_transfer off', async () => {
  const stripe = recorder();
  const pay = makeStripePayments(stripe);
  await pay.refundRental({ paymentIntentId: 'pi_1', amountCents: 500, partId: 'p1', reverseTransfer: false });
  await pay.refundOvertime({ paymentIntentId: 'pi_2', partId: 'p2', reverseTransfer: false });
  assert.deepEqual(stripe.calls[0].args[0], { payment_intent: 'pi_1', amount: 500 });
  assert.deepEqual(stripe.calls[1].args[0], { payment_intent: 'pi_2' });
});

test('moving to a bigger chair count changes the running subscription price, and leaves it alone when the tier is the same', async () => {
  const stripe = recorder();
  const pay = makeStripePayments(stripe);
  const same = await pay.updateSubscriptionAmount({ subscriptionId: 'sub_1', amountCents: 1999 });
  assert.equal(same.changed, false);
  assert.equal(stripe.calls.length, 0);
  const up = await pay.updateSubscriptionAmount({ subscriptionId: 'sub_1', amountCents: 3500 });
  assert.equal(up.changed, true);
  const [id, params] = stripe.calls[0].args;
  assert.equal(id, 'sub_1');
  assert.equal(params.items[0].id, 'si_1');
  assert.equal(params.items[0].price_data.unit_amount, 3500);
  assert.equal(params.items[0].price_data.product, 'prod_1');
});
