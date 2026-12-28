# Clean Bins 360 backend

Vercel serverless functions (`api/`) with shared code in `lib/`. No npm dependencies: Stripe,
Mailchimp, Shopify and Upstash are called with `fetch`. Tests: `npm test` (Node's built-in
runner; every external service is mocked, nothing touches the network).

The Hobby plan allows 12 functions and `api/` already has 12. New endpoints go into an
existing file as an `action` (the cart-resume endpoint lives in `api/track-lead.js`).

## Mailchimp abandoned-cart SMS

When a customer on `/pages/signup` has entered an email (and later a phone number and the SMS
box), their cart is pushed to Mailchimp's e-commerce API. A Mailchimp abandoned-cart SMS
journey (set up in Mailchimp, not in code) texts them if they haven't paid. When Stripe
confirms the payment, the webhook deletes the cart so no reminder goes out.

**Nothing reaches Mailchimp unless the SMS box is ticked and the phone is valid.** Without both,
there is no contact, no cart and no call to Mailchimp at all; an existing cart is deleted.

The checkbox (unticked, optional, hidden on staff sign-ups) reads:

> **Text me my cart link if I don't finish signing up, plus service reminders**
>
> By checking this box, you agree to receive automated text messages from Clean Bins 360 at the
> number provided, including reminders about items left in your cart, service reminders and
> occasional offers. Consent is not a condition of purchase. Message frequency varies. Msg & data
> rates may apply. Reply STOP to cancel, HELP for help. See our Terms and Privacy Policy.

This is consent version `2026-12-cart-v2` in `lib/sms-consent.js`, which holds the full text. A
test fails if the page and that file ever disagree. Only the current version is accepted for new
consent (the unpublished v1 draft is kept only so old records still resolve).

### How it fits together

| Step | Where | What happens |
|---|---|---|
| Email entered | `theme/assets/signup.js` → `api/track-lead.js` | Lead saved on a Stripe customer, exactly as before (including `updated_at`). A 128-bit cart token is minted and saved **before** any Mailchimp call. No Mailchimp call yet. |
| SMS box ticked + valid phone | `lib/cart-sync.js`, `lib/mailchimp-cart.js` | Consent recorded on the customer: value, version ID (→ full text), timestamp, E.164 phone. Contact upserted in Mailchimp with SMS consent and the tag `Checkout SMS Consent` (distinct from the popup's `SMS Consent`). |
| Cart | same | Only now: Mailchimp cart created with id = token, `checkout_url` = `CHECKOUT_BASE_URL?cart=<token>`. |
| Plan / bins / phone / SMS box changed | same | Re-synced, debounced 2 s in the browser, and only when one of those four changes (each cart update may restart Mailchimp's timer). Name or address edits never reach Mailchimp. These re-syncs leave `updated_at` (the abandoned-email cron's clock) untouched. A phone being retyped while the box stays ticked pauses the cart (deleted until the number is valid again); it is not treated as unticking. |
| Reminder link opened | `signup.js` → `track-lead.js` (`action: "resume"`) | Pre-fills plan, bins, first name, email. Never address, phone or the SMS box. |
| Card charged | `api/create-subscription.js` | The PaymentIntent carries `mc_cart_id` (from our lead record, never from the browser). The cart is **not** deleted here. |
| Payment confirmed | `api/webhook.js` (`payment_intent.succeeded`) | Signature verified, event id de-duplicated, cart deleted (404 = already gone), token removed (link dead), conversion recorded. |
| Staff sign-up with a scheduled start | `create-subscription.js` | No payment means no webhook will come, so the cart is closed right there. |

Data kept on the Stripe customer (4 metadata keys, guarded against Stripe's 50-key limit):
`mc_cart_token`, `mc_cart` (state), `sms_consent` (record), `mc_converted` (`{at, amount}`).
The disclosure text for each version lives in `lib/sms-consent.js`.

### Environment variables (Vercel, server-side only)

| Variable | Required | Notes |
|---|---|---|
| `MAILCHIMP_API_KEY` | yes | Existing. Basic auth. |
| `MAILCHIMP_AUDIENCE_ID` | no | Falls back to the existing `MAILCHIMP_LIST_ID`. Use a **separate test audience** in Preview. |
| `MAILCHIMP_SERVER_PREFIX` | no | e.g. `us19`. Falls back to the part of the key after the dash. |
| `MAILCHIMP_STORE_ID` | yes | Any stable id, e.g. `cb360-store` (use another for the test audience: a store's audience can never change). |
| `MAILCHIMP_CART_SYNC_ENABLED` | no | `true` to send. **Default off**: no Mailchimp call is made, the would-be request is logged (`mailchimp.dry_run`). |
| `CHECKOUT_BASE_URL` | no | Defaults to `SITE_ORIGIN` + `/pages/signup`. |
| `MAILCHIMP_SMS_CONSENT_STATUS` | no | `consented` (default) or `confirmed`. See *Double opt-in* below. |
| `MAILCHIMP_TEST_ALLOWLIST` | no | Comma-separated emails / `+1…` phones. When set, only these are synced. Use it in Preview with your own number. |
| `MAILCHIMP_STORE_DOMAIN` | no | For the setup script. Defaults to `SITE_ORIGIN`'s host. |
| `STRIPE_WEBHOOK_SECRET` | strongly | `whsec_…` of the existing endpoint. Without it the webhook falls back to re-fetching each event from Stripe and logs `webhook.signature_not_verified` on every call. |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | strongly | Existing. Also stores processed Stripe event ids. Without it duplicates are still harmless, just not free. |
| `MAILCHIMP_TIMEOUT_MS`, `MAILCHIMP_RETRIES`, `MAILCHIMP_RETRY_BASE_MS` | no | 2500 / 2 / 250 by default (429 and 5xx are retried with backoff). |

### Setup, in order

1. **Preview first.** In Vercel's Preview environment set the variables above with a test
   audience, its own `MAILCHIMP_STORE_ID`, and `MAILCHIMP_TEST_ALLOWLIST` = your own email and phone.
2. **Create the store and products** (idempotent; previews by default):
   ```
   node --env-file=backend/.env scripts/mailchimp-setup-store.mjs           # shows what it would do
   node --env-file=backend/.env scripts/mailchimp-setup-store.mjs --apply   # does it
   ```
   It creates the store (linked to the audience, USD, domain) and one product + variant per
   plan (`monthly`, `bimonthly`, `quarterly`, `biannual`, `ondemand`). It runs even with the
   sync flag off, and never touches contacts or automations. Run it again any time.
3. **Webhook secret.** Stripe Dashboard → Developers → Webhooks → the
   `…/api/webhook` endpoint → Signing secret → Reveal. Set it as `STRIPE_WEBHOOK_SECRET`.
4. **Subscribe the webhook to `payment_intent.succeeded`:**
   `node --env-file=backend/.env scripts/stripe-setup-webhook.mjs <https://…/api/webhook>` to
   preview, then add `--apply`. The URL is required, so a Preview run can't touch Production.
   A live key is refused unless `--live` is passed. Updating an existing endpoint keeps its secret.
5. **Deploy**, then send a test event from the Stripe dashboard and check the Vercel log shows
   neither `webhook.signature_invalid` nor `webhook.raw_body_unavailable`. (The function
   disables Vercel's body parser to read the raw body; if that ever stops working the webhook
   falls back to re-fetching and logs `raw_body_unavailable`.)
6. **Publish the theme** (`signup-flow.liquid`, `signup.js`). The old theme keeps working
   against the new backend: it never sends the SMS field, which is treated as no consent.
7. **Mailchimp journey** (owner): build the abandoned-cart SMS journey in Mailchimp.
8. **Turn on** `MAILCHIMP_CART_SYNC_ENABLED=true` (owner), first in Preview, then Production.

### Double opt-in and the consent value

Checked against Mailchimp's docs and OpenAPI spec (Audiences BETA, Dec 2026):

- The contact is looked up by email hash first. **New:** `POST /audiences/{id}/contacts?data_mode=live`
  with `sms_channel: { sms_phone: "+1…", marketing_consent: { status } }`, the `Checkout SMS Consent`
  tag, and email consent `unknown` (non-subscribed; Mailchimp requires a value). **Existing:**
  `PATCH /audiences/{id}/contacts/{contact_id}` with `sms_channel` and the tag only, so email
  status is never touched. Already SMS-subscribed on that number: only the tag is added. Refused
  (nothing changed, no cart, `mailchimp_cart.failed` logged) when the contact already has a
  different number (even one just given: change it by hand in Mailchimp), the number is on another contact, or the contact
  opted out of SMS on it.
- **Double opt-in audience + `consented`** (the default): the contact becomes **pending** until
  they confirm through Mailchimp's own confirmation message. Until then they are not
  SMS-subscribed, so the reminder may not reach someone who hasn't confirmed within 2 hours.
- **`confirmed`** subscribes at once and **skips double opt-in**. Mailchimp says to use it only
  when consent was verified elsewhere. It is the only value Mailchimp accepts for a **single
  opt-in** audience (`consented` is not supported there).
- These endpoints are **beta** ("for evaluation or testing purposes", may change), and SMS needs
  Mailchimp's SMS add-on.
- **Opt-outs can't be sent.** Mailchimp doesn't accept `denied` for SMS yet. If someone ticks the
  box and then unticks it, the cart is deleted, the `Checkout SMS Consent` tag removed (the popup's
  `SMS Consent` tag is never touched), nothing is synced
  for them again, and the log shows `sms_consent.revoked_manual_unsubscribe_needed`. **Unsubscribe
  that contact from SMS by hand in Mailchimp.** Leaving the box unticked on a later visit counts
  as unticking.

### Known issues (not fixed in this change)

- **3-D Secure sign-ups don't get a subscription.** When a card needs 3DS, `create-subscription`
  returns `requiresAction`; the browser confirms the payment and shows success, but nothing calls
  the backend again, so the Subscription, Mailchimp tags and Shopify link are never created. The
  customer was also already marked `signup_status: complete` before the charge, so a declined
  card is never chased by the abandoned-lead email. The abandoned **cart** is still closed
  correctly on 3DS: the webhook acts on `payment_intent.succeeded`.
- The existing daily abandoned-lead **email** cron (`api/cron-abandoned.js`) is unchanged and runs
  alongside the SMS, for every lead, with or without SMS consent.
- If a customer changes their email mid-checkout, the old email's cart stays in Mailchimp.
- Coupons aren't known when the cart is synced, so the cart shows the list price.
