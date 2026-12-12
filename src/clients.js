'use strict';

const { OVERTIME_CENTS } = require('./rules');

// Takes the saved card off file without the professional present.
function makeStripePayments(stripe) {
  return {
    async chargeOvertime({ customerId, paymentMethodId, partId }) {
      try {
        const intent = await stripe.paymentIntents.create(
          {
            amount: OVERTIME_CENTS,
            currency: 'usd',
            customer: customerId,
            payment_method: paymentMethodId,
            off_session: true,
            confirm: true,
            description: `Overtime charge for shift ${partId}`,
            metadata: { purpose: 'overtime', part_id: partId },
          },
          // The same shift always uses the same key, so a retry can never charge twice.
          { idempotencyKey: `overtime-${partId}` },
        );
        return { id: intent.id, status: intent.status === 'succeeded' ? 'succeeded' : 'failed' };
      } catch (err) {
        // A declined card is a real answer. Network problems are not, so let those throw
        // and the worker will try the same shift again on its next pass.
        if (err && err.type === 'StripeCardError') {
          return { id: (err.payment_intent && err.payment_intent.id) || null, status: 'failed' };
        }
        throw err;
      }
    },

    // The rental fee, paid when the professional confirms a booking.
    //   paymentMethodId set   charge the card on file now (the professional is present)
    //   paymentMethodId null  the page collects a different card with Stripe's card fields,
    //                         using the returned clientSecret. saveCard keeps that card on file.
    async createRentalIntent({ amountCents, customerId, partId, paymentMethodId, saveCard }) {
      const params = {
        amount: amountCents,
        currency: 'usd',
        customer: customerId,
        payment_method_types: ['card'],
        description: `Rental for shift ${partId}`,
        metadata: { purpose: 'rental', part_id: partId, save_card: saveCard ? 'true' : 'false' },
      };
      if (paymentMethodId) {
        params.payment_method = paymentMethodId;
        params.confirm = true;
      } else if (saveCard) {
        params.setup_future_usage = 'off_session';
      }
      try {
        const intent = await stripe.paymentIntents.create(params, { idempotencyKey: `rental-${partId}` });
        return { id: intent.id, status: intent.status, clientSecret: intent.client_secret };
      } catch (err) {
        if (err && err.type === 'StripeCardError') {
          return { id: (err.payment_intent && err.payment_intent.id) || null, status: 'failed', clientSecret: null };
        }
        throw err;
      }
    },

    // Stripe's own checkout page for the rental fee. It ALWAYS saves the card: setup_future_usage
    // makes Stripe show the "your card will be saved" notice and attach the card to the customer
    // when the payment succeeds. That saved card is what the $25 overtime charge uses.
    // The page sends the professional to the returned url. The booking is only marked paid by
    // the webhook, never by the professional coming back to the page.
    async createCheckoutSession({ amountCents, customerId, partId, description, successUrl, cancelUrl }) {
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          customer: customerId,
          client_reference_id: partId,
          payment_method_types: ['card'],
          line_items: [{
            quantity: 1,
            price_data: { currency: 'usd', unit_amount: amountCents, product_data: { name: description } },
          }],
          payment_intent_data: {
            setup_future_usage: 'off_session',
            description: `Rental for shift ${partId}`,
            metadata: { purpose: 'rental', part_id: partId, save_card: 'true' },
          },
          metadata: { purpose: 'rental', part_id: partId },
          success_url: successUrl,
          cancel_url: cancelUrl,
        },
        // One checkout per booking, so a retry never opens a second one.
        { idempotencyKey: `checkout-${partId}` },
      );
      return { id: session.id, url: session.url };
    },

    // Closes an unpaid checkout page when its hold runs out or the booking is cancelled.
    async expireCheckoutSession(sessionId) {
      await stripe.checkout.sessions.expire(sessionId);
    },

    // After a rental payment succeeds, proves the card really is on file for that customer.
    // Returns { saved: true, paymentMethodId } or { saved: false, reason }.
    async verifyCardSaved(paymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      const customerId = intent.customer;
      const methodId = typeof intent.payment_method === 'string' ? intent.payment_method : intent.payment_method && intent.payment_method.id;
      if (!customerId) return { saved: false, reason: 'no_customer' };
      if (!methodId) return { saved: false, reason: 'no_payment_method' };
      const method = await stripe.paymentMethods.retrieve(methodId);
      const attachedTo = typeof method.customer === 'string' ? method.customer : method.customer && method.customer.id;
      if (attachedTo !== customerId) return { saved: false, reason: 'not_attached' };
      return { saved: true, customerId, paymentMethodId: methodId };
    },

    async cancelIntent(paymentIntentId) {
      await stripe.paymentIntents.cancel(paymentIntentId);
    },

    // Refunds all or part of a rental. The same shift always uses the same key, so a retry
    // can never refund twice.
    async refundRental({ paymentIntentId, amountCents, partId }) {
      const refund = await stripe.refunds.create(
        { payment_intent: paymentIntentId, amount: amountCents },
        { idempotencyKey: `cancel-${partId}` },
      );
      return { id: refund.id };
    },
  };
}

function makeTwilioSms(client, fromNumber) {
  return {
    async send(to, body) {
      const message = await client.messages.create({ to, from: fromNumber, body });
      return message.sid;
    },
  };
}

module.exports = { makeStripePayments, makeTwilioSms };
