/* Every way Resend can refuse a message, and the fact that each produces a
 * DIFFERENT answer.
 *
 * This exists because 401 and 403 were once folded into one message, "the
 * email service rejected our key". Resend answers 403 when the key is
 * perfectly good but the shared sender onboarding@resend.dev was used for
 * somebody other than the account owner — so the one message sent an operator
 * hunting a key that was never wrong. The last case here is what stops that
 * coming back.
 */
'use strict';
const path = require('path');
const mailsink = require('./mock-mail.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

(async () => {
  const sink = await mailsink.start({});
  process.env.RESEND_BASE_URL = sink.url;
  process.env.RESEND_API_KEY = 're_test_key_1234567890';
  process.env.EMAIL_FROM = 'ScrapHub <onboarding@resend.dev>';

  const mail = require(path.join(__dirname, '../api/_lib/email.js'));
  const sendOne = () => mail.sendOtp({ to: 'someone@example.com', code: '123456', minutes: 10, purpose: 'signin' });

  console.log('\na message that goes through');
  {
    const r = await sendOne();
    eq('reports success', r.ok, true);
    ok('and carries the provider id', typeof r.id === 'string', r);
    const m = sink.last();
    ok('the code is in the text', /123456/.test(m.text), m.text);
    ok('and in the html', /123456/.test(m.html));
    ok('the subject carries it too', /123456/.test(m.subject), m.subject);
    eq('sent from the configured address', m.from, 'ScrapHub <onboarding@resend.dev>');
  }

  console.log('\nResend refuses, each for its own reason');
  const cases = [
    {
      what: 'an invalid key',
      reply: { status: 401, body: { name: 'validation_error', message: 'API key is invalid' } },
      code: 'bad_key',
      says: /rejected our key/i,
    },
    {
      what: 'the shared sender used for someone else',
      reply: {
        status: 403,
        body: {
          statusCode: 403,
          message: 'You can only send testing emails to your own email address (owner@example.com). '
                 + 'To send emails to other recipients, please verify a domain at resend.com/domains',
        },
      },
      code: 'sender_unverified',
      says: /only deliver to the account owner|verified/i,
    },
    {
      what: 'an unverified sending domain',
      reply: { status: 422, body: { message: 'The scrapshub.online domain is not verified.' } },
      code: 'sender_unverified',
      says: /not verified/i,
    },
    {
      what: 'rate limiting',
      reply: { status: 429, body: { message: 'Too many requests' } },
      code: 'rate_limited',
      says: /rate limiting/i,
    },
    {
      what: 'something unexplained',
      reply: { status: 500, body: { message: 'internal' } },
      code: 'send_failed',
      says: /could not be sent/i,
    },
  ];

  const seen = {};
  for (const c of cases) {
    sink.opts.nextReply = c.reply;
    const r = await sendOne();
    eq(`${c.what}: refused`, r.ok, false);
    eq(`${c.what}: tagged ${c.code}`, r.code, c.code);
    ok(`${c.what}: says so in words`, c.says.test(r.error || ''), r.error);
    seen[c.what] = r.error;
  }

  console.log('\nthe distinction that caused this file');
  {
    const key = seen['an invalid key'];
    const sender = seen['the shared sender used for someone else'];
    ok('a bad key and a refused recipient do not share a message', key !== sender, { key, sender });
    ok('the refused-recipient message never blames the key',
       !/key/i.test(sender), sender);
  }

  console.log('\nunreachable, and misconfigured');
  {
    const base = process.env.RESEND_BASE_URL;
    process.env.RESEND_BASE_URL = 'http://127.0.0.1:1';   // nothing listening
    const r = await sendOne();
    eq('a transport failure is its own answer', r.status, 504);
    ok('and says it could not be reached', /could not reach/i.test(r.error), r.error);
    process.env.RESEND_BASE_URL = base;

    const k = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = '';
    const r2 = await sendOne();
    eq('no key at all is a 503, before any request', r2.status, 503);
    ok('naming the variable', /RESEND_API_KEY/.test(r2.error), r2.error);
    process.env.RESEND_API_KEY = k;

    const f = process.env.EMAIL_FROM;
    process.env.EMAIL_FROM = '';
    const r3 = await sendOne();
    eq('no sender is a 503 too', r3.status, 503);
    ok('naming that variable', /EMAIL_FROM/.test(r3.error), r3.error);
    process.env.EMAIL_FROM = f;
  }

  console.log('\nwhat is never written to a log or a reply');
  {
    sink.opts.nextReply = { status: 401, body: { message: 'API key is invalid' } };
    const r = await sendOne();
    ok('a failure never echoes the code', !/123456/.test(JSON.stringify(r)), r);
    ok('nor the key', !/re_test_key/.test(JSON.stringify(r)), r);
  }

  await sink.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('\nthrew:', e); process.exit(1); });
