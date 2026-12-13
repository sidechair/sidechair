'use strict';

// The two jobs the worker runs. Everything outside the process (database, Stripe, Twilio)
// is passed in, so the tests can run this whole flow with in-memory fakes.

const { evaluateOvertime, reminderText } = require('./rules');

// Each booking carries the terms its suite had when it was booked (overtime fee, grace period)
// and the suite's own strike limit, time zone and payout account.
const textOptions = (job, strikeCount) => ({
  endsAt: job.endsAt,
  strikeCount,
  tz: job.tz,
  graceMinutes: job.graceMinutes,
  overtimeCents: job.overtimeCents,
  strikesToBan: job.strikesToBan,
});

async function sendDueReminders({ store, sms, now = new Date(), log = console }) {
  const jobs = await store.claimDueJobs(now);
  const summary = { sent: 0, cancelled: 0, failed: 0 };

  for (const job of jobs) {
    // Once someone has checked out, or turned texts off, the rest of their reminders are moot.
    if (job.checkoutAt || !job.smsConsentAt) {
      await store.finishJob(job.id, 'cancelled', null);
      summary.cancelled += 1;
      continue;
    }
    try {
      const body = reminderText(job.kind, textOptions(job, job.strikeCount));
      const sid = await sms.send(job.phone, body);
      await store.finishJob(job.id, 'sent', sid);
      summary.sent += 1;
    } catch (err) {
      log.error('Reminder failed', job.id, err);
      await store.finishJob(job.id, 'failed', null);
      summary.failed += 1;
    }
  }
  return summary;
}

async function notify(sms, part, kind, strikeCount, log) {
  if (!part.smsConsentAt) return;
  try {
    await sms.send(part.phone, reminderText(kind, textOptions(part, strikeCount)));
  } catch (err) {
    log.error('Could not text the professional', part.id, err);
  }
}

// Judge every shift whose grace period is over (or that has a check-out) and charge overtime.
// Safe to run again and again: a shift leaves the queue once it has a review status, the
// Stripe call carries an idempotency key, and a shift can only ever get one strike.
async function settleOvertime({ store, payments, sms, now = new Date(), log = console }) {
  const parts = await store.partsAwaitingReview(now);
  const summary = { ok: 0, charged: 0, chargeFailed: 0, pending: 0 };

  for (const part of parts) {
    const verdict = evaluateOvertime(part, now, part.graceMinutes);

    if (verdict === 'pending') {
      summary.pending += 1;
      continue;
    }
    if (verdict === 'ok') {
      await store.setPartStatus(part.id, 'ok');
      summary.ok += 1;
      continue;
    }

    // A suite with no overtime fee still counts the strike, it just has nothing to charge.
    if (part.overtimeCents === 0) {
      await store.addStrike({ suiteId: part.suiteId, userId: part.userId, partId: part.id, strikesToBan: part.strikesToBan });
      await store.setPartStatus(part.id, 'ok');
      summary.ok += 1;
      continue;
    }

    // Overtime. If a previous run saved the charge but crashed before finishing, reuse it.
    let charge = await store.getCharge(part.id);
    if (!charge) {
      const result = (part.customerId && part.paymentMethodId)
        ? await payments.chargeOvertime({
          customerId: part.customerId,
          paymentMethodId: part.paymentMethodId,
          partId: part.id,
          amountCents: part.overtimeCents,
          destinationAccountId: part.destinationAccountId,
        })
        : { id: null, status: 'failed' };
      charge = await store.saveCharge({
        partId: part.id,
        userId: part.userId,
        amountCents: part.overtimeCents,
        stripePaymentIntentId: result.id,
        status: result.status,
      });
    }

    // The strike is for going over, so it counts even when the card is declined.
    const strike = await store.addStrike({ suiteId: part.suiteId, userId: part.userId, partId: part.id, strikesToBan: part.strikesToBan });

    if (charge.status === 'succeeded') {
      await store.setPartStatus(part.id, 'charged');
      await notify(sms, part, 'charged', strike.count, log);
      summary.charged += 1;
    } else {
      await store.setPartStatus(part.id, 'charge_failed');
      await store.setMemberStatus(part.suiteId, part.userId, strike.banned ? 'banned' : 'payment_due');
      await notify(sms, part, 'charge-failed', strike.count, log);
      summary.chargeFailed += 1;
    }
  }
  return summary;
}

// Free the chairs when a professional never finished paying inside the hold, and cancel the
// unpaid payment. If the money arrives anyway, the webhook refunds it.
async function releaseExpiredHolds({ store, payments, now = new Date(), log = console }) {
  const released = await store.releaseExpiredHolds(now);
  for (const hold of released) {
    try {
      if (hold.checkoutSessionId) await payments.expireCheckoutSession(hold.checkoutSessionId);
      else if (hold.paymentIntentId) await payments.cancelIntent(hold.paymentIntentId);
    } catch (err) {
      log.error('Could not cancel the unpaid payment', hold.checkoutSessionId || hold.paymentIntentId, err);
    }
  }
  return { released: released.length };
}

module.exports = { sendDueReminders, settleOvertime, releaseExpiredHolds };
