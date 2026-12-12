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
  const result = await makeStripePayments(stripe).chargeOvertime({ customerId: 'cus_1', paymentMethodId: 'pm_1', partId: 'p1' });
  assert.deepEqual(result, { id: 'pi_1', status: 'succeeded' });
  const { params, options } = stripe.calls[0];
  assert.equal(params.amount, 2500);
  assert.equal(params.off_session, true);
  assert.equal(params.confirm, true);
  assert.equal(params.metadata.purpose, 'overtime');
  assert.equal(options.idempotencyKey, 'overtime-p1');
});

test('a declined overtime card is a failed charge, but a network error is thrown so it is retried', async () => {
  const declinedResult = await makeStripePayments(fakeStripe(declined)).chargeOvertime({ customerId: 'c', paymentMethodId: 'm', partId: 'p1' });
  assert.deepEqual(declinedResult, { id: 'pi_declined', status: 'failed' });
  const boom = fakeStripe(() => { throw Object.assign(new Error('network'), { type: 'StripeConnectionError' }); });
  await assert.rejects(() => makeStripePayments(boom).chargeOvertime({ customerId: 'c', paymentMethodId: 'm', partId: 'p1' }), /network/);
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
  assert.deepEqual(stripe.calls[0].refund, { payment_intent: 'pi_1', amount: 4000 });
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
