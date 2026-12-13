# Side Chair backend (starter)

Adds what the booking page cannot do alone: a saved card, payment of the rental fee at booking, the automatic $25 overtime charge, text reminders, strikes and a ban, and owner controls. The business rules come from the Side Chair backend spec.

## What was tested and what was not

- `src/rules.js`, `src/overtime.js` and `src/clients.js` (against a fake Stripe) are covered by tests that need no packages. Run `node --test` (Node 20 or newer). They cover prices, New York time conversion, overlap, reminder schedule, overtime judging, the automatic charge, strikes and the ban, retry safety, declined cards, consent, the two ways to pay the rental fee, releasing unpaid holds, and the cancellation refund rule.
- `src/store.pg.js`, `src/server.js` and `src/worker.js` were written but not run. The workspace they were written in had no network, so there was no way to install packages, reach a database, or call Stripe and Twilio. Expect to fix small things when you first run them. Read them as a starting point.

## Set up

1. Create a Postgres database and run `npm run migrate` (it runs `schema.sql`).
2. `npm install`
3. Copy `.env.example` to `.env` and fill it in. Use Stripe test keys first.
4. Write `authenticate()` in `src/auth.js`. Until you do, every request fails on purpose.
5. Start the API with `npm start` and the worker with `npm run worker`. They are separate processes.
6. In Stripe, add a webhook to `/api/stripe/webhook` for `setup_intent.succeeded`, `payment_intent.succeeded`, `payment_intent.payment_failed` and `charge.dispute.created`.
7. In Twilio, register your number for U.S. business texting (A2P 10DLC) before texting real people. This can take days to weeks, so start early.

## How it behaves

- Paying for a booking: a first booking, or a different card, opens Stripe's own checkout page (`POST /api/reservations` returns `status: 'checkout_required'` and a `checkoutUrl`). That page ALWAYS saves the card (`setup_future_usage: off_session`), and Stripe shows the professional a notice that the card will be saved. A returning professional can pay with the card on file (`payWith: 'saved'`, the default). The chairs are held for 15 minutes while payment finishes. Only Stripe's webhook marks the booking paid, never the professional returning to the page. A declined card or an expired hold releases the chairs and closes the checkout page, and a payment that lands after the hold ran out is refunded automatically.
- Making sure the card is saved: when the payment succeeds, the webhook asks Stripe whether the card is attached to the customer who paid (`verifyCardSaved`) and records the answer in `parts.card_saved`. `true` puts the card on file for overtime. `false` means it did NOT save: the rental is still paid, but overtime cannot be charged, and `CARD NOT SAVED` is logged. Check `SELECT id FROM parts WHERE payment_status = 'paid' AND card_saved IS NOT TRUE` and follow up with that professional. Overtime is always charged to the card on file.
- Only paid bookings can be checked out of, earn overtime or earn strikes.
- Cancelling a paid booking (`POST /api/parts/:id/cancel`): at least 24 hours before it starts the professional gets a full refund, and inside 24 hours they get 50%. A shift that has started cannot be cancelled. The chairs are freed right away. The refund amount is decided once and saved, so if Stripe fails and the professional tries again, they get exactly that amount. Each shift added to a reservation is cancelled on its own. Professionals cancel for themselves. If one cannot, they email the owner, who cancels for them within 24 hours with `POST /api/owner/parts/:id/cancel`. The refund rule is the same, and the action is logged in `owner_actions`.
- The worker checks every 30 seconds. At 15 minutes after a shift's end with no check-out, or on a late check-out, it charges $25 to the saved card, adds one strike, and sends the charged text.
- First strike: charge and warning. Second strike: charge and the user's status becomes `banned`.
- A declined card still adds the strike. The user's status becomes `payment_due` (or `banned` on the second strike) and they get a text.
- Check-out times come from the server clock. The reminder, charge and strike steps are safe to run twice.
- Double booking is blocked by the database itself, so two people booking at the same instant cannot both win.

## Owner controls

- `GET /api/owner/users` lists professionals with status and strike count.
- `PUT /api/owner/users/:id/status` sets a professional to `active`, `banned` or `payment_due`. Send `{"status": "active", "resetStrikes": true}` to also clear their strikes. Every change is logged in `owner_actions`.
- `POST /api/owner/parts/:id/reverse` refunds an overtime charge, clears its strike, and lifts a ban or hold that came from it.

## Marketplace (any salon or suite can list)

Side Chair is now multi-tenant. Accounts come in two kinds, chosen at sign-up: **professional** (rents chairs, always free) and **business owner** (lists suites and pays Side Chair). Only owner accounts, and the platform admin, can list a suite (`POST /api/suites` returns 403 for professional accounts). An owner, set its chairs, shifts, prices, overtime fee, grace period, strikes, refund terms and document requirements, upload photos, and manage their own bookings and professionals. Professionals browse `/api/marketplace/suites` and book across locations. The old single-suite `/api/owner/*` routes are gone; use `/api/suites/:suiteId/...` instead. `OWNER_PHONE` is now the platform admin.

- **Payouts:** Stripe Connect Express. Each business owner connects a bank account (`POST /api/suites/:id/connect`). Rentals are destination charges, so the owner is paid out automatically. The platform keeps no per-booking cut. Refunds reverse the transfer. The platform carries refund and dispute liability, so keep that in mind.
- **Fee:** each suite pays a monthly subscription through Stripe Checkout, set by chair count: $19.99 for 1 to 4 chairs, $35 for 5 to 8, $40 for 9 or more (the prices live in `subscriptionCents` in `src/suites.js`). If an owner changes the chair count into a different tier while subscribed, the running subscription is moved to the new price with proration. `SUITE_TRIAL_DAYS` optionally adds a free trial. `SUITE_PRICE_ID` and `SUITE_MONTHLY_CENTS` are no longer used. An admin can waive the fee for a suite ("comp"). Professionals are never charged.
- **Search near you:** professionals search by ZIP code or "Use my location", with a distance (10 to 100 miles, or any) and a filter for salons or private suites. Results are nearest first and show how far away each is. Owners choose "Salon" or "Private suite" when they list. When a suite is saved, its street address is turned into coordinates (U.S. Census geocoder, falling back to the ZIP code's center via Zippopotam; no accounts or keys needed, but the server needs internet access). A suite whose address could not be found cannot go live: its checklist asks the owner to fix the address and save again, so every listed suite can be found by distance. Coordinates are never sent to the browser, only the distance.
- **Going live:** a suite shows in the marketplace only when it is active, payouts are enabled, and it is comped or has an active or trialing subscription (view `live_suites`). The street address is hidden until a professional has paid.
- **Webhooks:** also send `account.updated` and `customer.subscription.created`, `.updated`, `.deleted`. If you use a separate Connect endpoint, put its secret in `STRIPE_CONNECT_WEBHOOK_SECRET`.
- **Your own suite:** the platform's own suite has no Stripe account. Insert it with the admin tools or SQL, set `payouts_enabled = true` and `comped = true`. Upload the photos in `flagship-photos/` through the photo button. The Lake Ave food list shows only for the slug `side-chair`.
- **Database:** `schema.sql` is for a fresh install. There is no migration from the single-suite schema.
- **Checks:** `npm run check:sql` prepares every SQL statement against a real Postgres, and `npm run smoke` runs scenario assertions on the schema. The front end was exercised in a browser against a fake API. The server routes themselves have not been run against live Stripe, Twilio or Postgres.

## Known gaps

- Sign-in is not written (see step 4).
- A user left in `payment_due` stays that way until the owner sets them back to `active`.
- On the one night each year when clocks fall back, a 1 am shift end is ambiguous and resolves to one of the two 1 am hours.
- No rate limiting, and no tests for the database layer or the HTTP routes.

## Stripe webhook and URLs

In Stripe, add a webhook endpoint at `https://YOUR-HOST/api/stripe/webhook` that sends `payment_intent.succeeded`, `payment_intent.payment_failed` and `charge.dispute.created`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`. Set `APP_URL` to the address of the booking page, where professionals return after checkout. If you already have a database, add the two new columns: `ALTER TABLE parts ADD COLUMN checkout_session_id text, ADD COLUMN card_saved boolean;`

## Sign-in, profiles and proof documents

- Professionals sign in with a texted 6-digit code. No passwords. A new phone number also gives full name and email to make the account. Codes expire in 10 minutes, allow 5 tries, and a number can ask for at most 5 codes an hour (and not twice within 30 seconds). The code is stored scrambled; the sign-in cookie holds a random token and only its hash is stored.
- `OWNER_PHONE` is the owner's number. Signing in with it turns on the owner screens and routes (`/api/owner/...`). No one else can get them.
- Proof of insurance and cosmetology license are uploaded with `PUT /api/me/documents/insurance` (or `license`) as the raw file. PDF, JPG and PNG only, up to 6 MB, checked by the file's own contents. They are stored in the database. Only the owner and the person who uploaded them can download them.
- Booking is refused until insurance (and the license, unless "braiding only" is on) is uploaded.
- `GET /api/owner/overview` lists professionals, their documents and strikes, upcoming paid bookings, and flags any paid booking with a missing document or a card that did not save.
- Every request that changes data must come from `APP_URL`, so other websites cannot use a signed-in browser.
- Still to build: the booking page in `public/index.html` that talks to this API. The server already serves that folder.
