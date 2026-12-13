'use strict';

// Money for a rental or overtime is charged on the Side Chair platform account and, when the
// suite has a connected Stripe account, sent straight on to it ("destination charge").
// Passing no destination keeps the money on the platform (the platform's own suite).
const toDestination = (accountId) => (accountId ? { transfer_data: { destination: accountId } } : {});

function makeStripePayments(stripe) {
  return {
    // Takes the saved card off file without the professional present.
    async chargeOvertime({ customerId, paymentMethodId, partId, amountCents, destinationAccountId = null }) {
      try {
        const intent = await stripe.paymentIntents.create(
          {
            amount: amountCents,
            currency: 'usd',
            customer: customerId,
            payment_method: paymentMethodId,
            off_session: true,
            confirm: true,
            description: `Overtime charge for shift ${partId}`,
            metadata: { purpose: 'overtime', part_id: partId },
            ...toDestination(destinationAccountId),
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
    async createRentalIntent({ amountCents, customerId, partId, paymentMethodId, saveCard, destinationAccountId = null }) {
      const params = {
        amount: amountCents,
        currency: 'usd',
        customer: customerId,
        payment_method_types: ['card'],
        description: `Rental for shift ${partId}`,
        metadata: { purpose: 'rental', part_id: partId, save_card: saveCard ? 'true' : 'false' },
        ...toDestination(destinationAccountId),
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
    async createCheckoutSession({ amountCents, customerId, partId, description, successUrl, cancelUrl, destinationAccountId = null }) {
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
            ...toDestination(destinationAccountId),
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
    // can never refund twice. reverseTransfer (on for every suite paid through Stripe Connect) takes the refunded share back from the suite
    // owner's payout, so Side Chair never pays a refund out of its own pocket.
    async refundRental({ paymentIntentId, amountCents, partId, reverseTransfer = true }) {
      const refund = await stripe.refunds.create(
        { payment_intent: paymentIntentId, amount: amountCents, ...(reverseTransfer ? { reverse_transfer: true } : {}) },
        { idempotencyKey: `cancel-${partId}` },
      );
      return { id: refund.id };
    },

    // Refunds an overtime charge the owner reversed, taking it back from the suite's payout too.
    async refundOvertime({ paymentIntentId, partId, reverseTransfer = true }) {
      const refund = await stripe.refunds.create(
        { payment_intent: paymentIntentId, ...(reverseTransfer ? { reverse_transfer: true } : {}) },
        { idempotencyKey: `reverse-${partId}` },
      );
      return { id: refund.id };
    },

    // ---------- Business owners: payouts (Stripe Connect Express) ----------

    // One connected account per suite. The same suite always gets the same one.
    async createConnectAccount({ suiteId, email, name }) {
      const account = await stripe.accounts.create(
        {
          type: 'express',
          country: 'US',
          email,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
          business_profile: { name },
          metadata: { suite_id: suiteId },
        },
        { idempotencyKey: `connect-${suiteId}` },
      );
      return { id: account.id };
    },

    // Stripe's own page where the owner enters bank and identity details.
    async createOnboardingLink({ accountId, refreshUrl, returnUrl }) {
      const link = await stripe.accountLinks.create({ account: accountId, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding' });
      return { url: link.url };
    },

    // Ready to be paid only when Stripe has everything it needs and can send money out.
    async getAccountStatus(accountId) {
      const account = await stripe.accounts.retrieve(accountId);
      const transfers = account.capabilities && account.capabilities.transfers === 'active';
      return { payoutsEnabled: Boolean(account.details_submitted && account.payouts_enabled && transfers), detailsSubmitted: Boolean(account.details_submitted) };
    },

    // ---------- Business owners: the monthly Side Chair subscription ----------

    async createSubscriptionCheckout({ suiteId, customerId, priceId, amountCents, trialDays, successUrl, cancelUrl }) {
      const item = priceId
        ? { price: priceId, quantity: 1 }
        : { quantity: 1, price_data: { currency: 'usd', unit_amount: amountCents, recurring: { interval: 'month' }, product_data: { name: 'Side Chair suite listing' } } };
      const subscriptionData = { metadata: { suite_id: suiteId, purpose: 'suite_subscription' } };
      if (trialDays > 0) subscriptionData.trial_period_days = trialDays;
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: customerId,
        client_reference_id: suiteId,
        line_items: [item],
        subscription_data: subscriptionData,
        metadata: { purpose: 'suite_subscription', suite_id: suiteId },
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      return { id: session.id, url: session.url };
    },

    // When an owner changes the number of chairs and lands in a different price tier, the running
    // subscription is moved to the new monthly amount (the difference is prorated by Stripe).
    async updateSubscriptionAmount({ subscriptionId, amountCents }) {
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const item = sub.items.data[0];
      const productId = typeof item.price.product === 'string' ? item.price.product : item.price.product.id;
      if (item.price.unit_amount === amountCents) return { changed: false };
      await stripe.subscriptions.update(subscriptionId, {
        items: [{ id: item.id, price_data: { currency: 'usd', unit_amount: amountCents, recurring: { interval: 'month' }, product: productId } }],
        proration_behavior: 'create_prorations',
      });
      return { changed: true };
    },

    // Where an owner updates their card, sees invoices or cancels.
    async createBillingPortal({ customerId, returnUrl }) {
      const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
      return { url: session.url };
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
