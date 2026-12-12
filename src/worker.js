'use strict';

// Runs reminders and overtime checks on a timer. Run it as its own process: npm run worker

const { Pool } = require('pg');
const Stripe = require('stripe');
const twilio = require('twilio');
const { createStore } = require('./store.pg');
const { makeStripePayments, makeTwilioSms } = require('./clients');
const { sendDueReminders, settleOvertime, releaseExpiredHolds } = require('./overtime');

const INTERVAL_MS = 30 * 1000;
const REQUIRED = ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(', ')}`);

  const store = createStore(new Pool({ connectionString: process.env.DATABASE_URL }));
  const payments = makeStripePayments(new Stripe(process.env.STRIPE_SECRET_KEY));
  const sms = makeTwilioSms(
    twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN),
    process.env.TWILIO_FROM_NUMBER,
  );

  let running = false;
  async function tick() {
    if (running) return; // never let two passes overlap
    running = true;
    try {
      const holds = await releaseExpiredHolds({ store, payments });
      const reminders = await sendDueReminders({ store, sms });
      const overtime = await settleOvertime({ store, payments, sms });
      if (holds.released || reminders.sent || reminders.failed || overtime.charged || overtime.chargeFailed) {
        console.log(new Date().toISOString(), { holds, reminders, overtime });
      }
    } catch (err) {
      console.error('Worker pass failed', err);
    } finally {
      running = false;
    }
  }

  await tick();
  setInterval(tick, INTERVAL_MS);
  console.log(`Worker running every ${INTERVAL_MS / 1000} seconds`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
