/* POST /api/billing/webhook
   Razorpay calls this after a payment. The signature is verified with
   RAZORPAY_WEBHOOK_SECRET before anything is trusted.

   INCOMPLETE BY DESIGN — READ THIS BEFORE GOING LIVE
   --------------------------------------------------
   Verification is implemented and correct. Persistence is not. Subscription
   state still lives in each browser, which a webhook cannot reach, so a
   verified payment is logged and acknowledged but activates no plan anywhere.

   There is now a database to put it in — Cloud Firestore, via
   api/_lib/db.js — so what is left is wiring, not infrastructure:
     1. Add a `subscriptions` collection to api/_lib/db.js, keyed by vendor id,
        and implement persistSubscription() below.
     2. Record the Razorpay event id in the document and reject a repeat.
        Razorpay retries, and a retry must not extend a plan twice; Firestore's
        `currentDocument` precondition makes that a single conditional write.
     3. Have the app read subscription state through the API instead of
        localStorage (Subscriptions.forVendor in js/subscriptions.js).
   Until then the app keeps paid plans in `pending_payment` and never claims a
   payment succeeded. */
'use strict';

const crypto = require('crypto');
const { config } = require('./../_lib/config');
const { handler, send, fail, readRaw } = require('./../_lib/http');

function verifySignature(rawBody, signature, secret) {
  if (!signature || typeof signature !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function persistSubscription(/* { vendorId, planId, paymentId, orderId, eventId, amount } */) {
  if (!process.env.SUBSCRIPTION_STORE_URL) return { stored: false, reason: 'SUBSCRIPTION_STORE_URL is not set' };
  // Implement against your datastore here. Must be idempotent on eventId.
  return { stored: false, reason: 'persistSubscription() has not been implemented yet' };
}

module.exports = handler(['POST'], async (req, res) => {
  const secret = config.payments.webhookSecret();
  if (!secret.ok) return fail(res, 503, 'Webhook is not configured.', { code: 'not_configured', detail: secret.reason });

  const raw = await readRaw(req);
  const signature = req.headers['x-razorpay-signature'];
  if (!verifySignature(raw, signature, secret.value)) {
    console.warn('[webhook] rejected: bad signature');
    return fail(res, 400, 'Invalid signature.');
  }

  let event;
  try { event = JSON.parse(raw.toString('utf8')); }
  catch { return fail(res, 400, 'Body is not valid JSON.'); }

  const kind = event.event;
  const entity = event.payload && event.payload.payment && event.payload.payment.entity;

  if (kind !== 'payment.captured' && kind !== 'order.paid') {
    return send(res, 200, { received: true, ignored: kind });
  }
  const notes = (entity && entity.notes) || {};
  const result = await persistSubscription({
    vendorId: notes.vendorId, planId: notes.planId,
    paymentId: entity && entity.id, orderId: entity && entity.order_id,
    eventId: req.headers['x-razorpay-event-id'] || null,
    amount: entity && entity.amount,
  });

  // Acknowledge so Razorpay stops retrying a signature-valid event, but be
  // explicit in the log that nothing was activated.
  if (!result.stored) {
    console.warn('[webhook] verified payment NOT activated —', result.reason,
      '| vendor:', notes.vendorId, 'plan:', notes.planId, 'order:', entity && entity.order_id);
  }
  send(res, 200, { received: true, verified: true, activated: !!result.stored, note: result.reason || null });
});

/* The signature is computed over the raw bytes, so the platform must not parse
   the body first. This assignment has to come AFTER module.exports is set
   above, or it is discarded. */
module.exports.config = { api: { bodyParser: false } };
