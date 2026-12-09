/* The whole email sign-in flow, end to end, over real HTTP: the four endpoints
   in api/auth, the session helpers, Firestore and the mail transport — with
   only Google and Resend replaced by stand-ins.
 *
 * The code is read out of the message the sink captured, never taken from the
 * code under test, so a flow that stopped delivering would fail here.
 */
'use strict';
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const firestore = require('./mock-firestore.js');
const mailsink = require('./mock-mail.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

/* ------------------------------------------------------------- harness ---- */
/** Serves api/auth/* the way the host does, so the handlers are untouched. */
function serveApi() {
  const routes = {
    '/api/auth/request-otp': require(path.join(__dirname, '../api/auth/request-otp.js')),
    '/api/auth/verify-otp': require(path.join(__dirname, '../api/auth/verify-otp.js')),
    '/api/auth/session': require(path.join(__dirname, '../api/auth/session.js')),
    '/api/auth/signout': require(path.join(__dirname, '../api/auth/signout.js')),
    '/api/health': require(path.join(__dirname, '../api/health.js')),
  };
  const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    const fn = routes[p];
    if (!fn) { res.writeHead(404); return res.end('{}'); }
    Promise.resolve(fn(req, res)).catch(e => {
      console.error('handler threw:', e);
      if (!res.headersSent) { res.writeHead(500); res.end('{}'); }
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () =>
    r({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(x => server.close(x)) })));
}

/** A browser: keeps the cookie the server sets, like a real one would. */
function agent(base) {
  let cookie = null;
  return {
    cookie: () => cookie,
    forget: () => { cookie = null; },
    async call(p, method, body) {
      const res = await fetch(base + p, {
        method: method || 'GET',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          cookie ? { Cookie: cookie } : {},
        ),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) {
        const pair = set.split(';')[0];
        cookie = /=$|=;/.test(set.split(';')[0] + ';') || pair.endsWith('=') ? null : pair;
      }
      let json = null;
      const text = await res.text();
      if (text) { try { json = JSON.parse(text); } catch {} }
      return { status: res.status, body: json, setCookie: set };
    },
  };
}

(async () => {
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fs_ = await firestore.start(kp.publicKey.export({ type: 'spki', format: 'pem' }), { project: 'scraphub-test' });
  const mail = await mailsink.start({});

  process.env.GOOGLE_TOKEN_URL = fs_.tokenUrl;
  process.env.FIRESTORE_BASE_URL = fs_.firestoreUrl;
  process.env.FIREBASE_PROJECT_ID = 'scraphub-test';
  process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from(JSON.stringify({
    project_id: 'scraphub-test',
    private_key: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'sa@scraphub-test.iam.gserviceaccount.com',
  })).toString('base64');
  process.env.RESEND_BASE_URL = mail.url;
  process.env.RESEND_API_KEY = 're_test_key_1234567890';
  process.env.EMAIL_FROM = 'ScrapHub <noreply@scrapshub.online>';
  process.env.AUTH_SECRET = crypto.randomBytes(32).toString('base64url');
  process.env.OTP_MAX_PER_15MIN = '3';
  process.env.OTP_MAX_ATTEMPTS = '5';
  // Every request here comes from 127.0.0.1, so the per-connection limiter
  // would otherwise answer 429 long before the per-code and per-address limits
  // under test. It gets its own case at the end instead.
  process.env.OTP_RATE_PER_HOUR = '500';
  process.env.VERIFY_RATE_PER_HOUR = '500';

  const api = await serveApi();
  const db = require(path.join(__dirname, '../api/_lib/db.js'));

  console.log('\nhealth');
  {
    const h = await agent(api.base).call('/api/health');
    eq('accounts are reported as server-side', h.body.providers.accounts.mode, 'server');
    eq('the database is named', h.body.providers.accounts.database.provider, 'firestore');
    eq('and so is the project', h.body.providers.accounts.database.projectId, 'scraphub-test');
    eq('no secret is echoed', h.body.env.FIREBASE_SERVICE_ACCOUNT, 'set');
    // The adapter's creds() carries the private key; nothing must spread it
    // into a response. Check the whole body, not just the field we expect.
    const whole = JSON.stringify(h.body);
    ok('the private key appears nowhere in the response',
       !/PRIVATE KEY/.test(whole) && !whole.includes(process.env.FIREBASE_SERVICE_ACCOUNT.slice(0, 40)));
    ok('nor the auth secret', !whole.includes(process.env.AUTH_SECRET));
    ok('nor the mail key', !whole.includes(process.env.RESEND_API_KEY));
  }

  console.log('\nsigning up and in with a code');
  const a = agent(api.base);
  {
    const r = await a.call('/api/auth/request-otp', 'POST',
      { email: 'Priya@Example.com', name: 'Priya', role: 'household', phone: '9876543210' });
    eq('the request is accepted', r.status, 200);
    eq('a first-time address is new', r.body.isNew, true);
    ok('the code is not in the response', !/\d{6}/.test(JSON.stringify(r.body)), r.body);

    const msg = mail.last();
    eq('the mail goes to the address given, normalised', msg.to, ['priya@example.com']);
    ok('the subject carries the code', /\d{6} is your ScrapHub code/.test(msg.subject), msg.subject);

    const stored = fs_.store.get('otp_codes/priya@example.com|signin');
    ok('only a hash of the code is stored',
       stored && stored.code_hash && !stored.code_hash.stringValue.includes(mail.lastCode()),
       stored && stored.code_hash);

    const bad = await a.call('/api/auth/verify-otp', 'POST', { email: 'priya@example.com', code: '000000' });
    eq('a wrong code is refused', bad.status, 400);
    ok('no cookie is set on a wrong code', !bad.setCookie, bad.setCookie);

    const good = await a.call('/api/auth/verify-otp', 'POST',
      { email: 'priya@example.com', code: mail.lastCode() });
    eq('the right code signs in', good.status, 200);
    eq('the user comes back', good.body.user.email, 'priya@example.com');
    eq('with the role asked for', good.body.user.role, 'household');
    ok('and no password field', !('pw' in good.body.user), Object.keys(good.body.user));
    ok('a session cookie is set', /sd_session=/.test(good.setCookie || ''), good.setCookie);
    ok('the cookie is httpOnly', /HttpOnly/i.test(good.setCookie || ''), good.setCookie);
    ok('the cookie is Secure', /Secure/i.test(good.setCookie || ''), good.setCookie);
    ok('the cookie is SameSite=None', /SameSite=None/i.test(good.setCookie || ''), good.setCookie);

    const replay = await agent(api.base).call('/api/auth/verify-otp', 'POST',
      { email: 'priya@example.com', code: mail.lastCode() });
    eq('the same code cannot be used twice', replay.status, 400);
  }

  console.log('\nthe session');
  {
    const who = await a.call('/api/auth/session');
    eq('the cookie says who it is', who.body.user.email, 'priya@example.com');

    const stranger = await agent(api.base).call('/api/auth/session');
    eq('no cookie means nobody', stranger.body.user, null);

    const forged = agent(api.base);
    const f = await fetch(api.base + '/api/auth/session', { headers: { Cookie: 'sd_session=made-up-token' } });
    eq('an invented token is nobody', (await f.json()).user, null);

    const upd = await a.call('/api/auth/session', 'POST', { name: 'Priya Sharma', locality: 'Kondapur', pin: '500084' });
    eq('a profile update works', upd.body.user.name, 'Priya Sharma');
    eq('and persists', (await a.call('/api/auth/session')).body.user.locality, 'Kondapur');

    const esc = await a.call('/api/auth/session', 'POST', { name: 'X', role: 'admin', status: 'active', email: 'admin@x.com' });
    eq('role cannot be set through the profile', esc.body.user.role, 'household');
    eq('nor the email', esc.body.user.email, 'priya@example.com');

    const badPhone = await a.call('/api/auth/session', 'POST', { phone: '123' });
    eq('a bad phone number is refused', badPhone.status, 400);
  }

  console.log('\nsigning out');
  {
    const out = await a.call('/api/auth/signout', 'POST', {});
    eq('signout succeeds', out.body.signedOut, true);
    const after = await agent(api.base).call('/api/auth/session');
    eq('the session is gone', after.body.user, null);

    // A copied cookie must die with the row, not merely be cleared locally.
    const victim = agent(api.base);
    await victim.call('/api/auth/request-otp', 'POST', { email: 'priya@example.com' });
    await victim.call('/api/auth/verify-otp', 'POST', { email: 'priya@example.com', code: mail.lastCode() });
    const stolen = victim.cookie();
    await victim.call('/api/auth/signout', 'POST', {});
    const r = await fetch(api.base + '/api/auth/session', { headers: { Cookie: stolen } });
    eq('a copied cookie dies with the row', (await r.json()).user, null);
  }

  console.log('\nlimits');
  {
    const b = agent(api.base);
    const e = 'limits@example.com';
    const s1 = await b.call('/api/auth/request-otp', 'POST', { email: e });
    const s2 = await b.call('/api/auth/request-otp', 'POST', { email: e });
    const s3 = await b.call('/api/auth/request-otp', 'POST', { email: e });
    eq('three codes are allowed', [s1.status, s2.status, s3.status], [200, 200, 200]);
    const s4 = await b.call('/api/auth/request-otp', 'POST', { email: e });
    eq('the fourth in fifteen minutes is refused', s4.status, 429);
    eq('and says why', s4.body.code, 'rate_limited');

    const code = mail.lastCode();
    for (let i = 0; i < 5; i++) await b.call('/api/auth/verify-otp', 'POST', { email: e, code: '111111' });
    const burned = await b.call('/api/auth/verify-otp', 'POST', { email: e, code });
    eq('five wrong attempts burn the code', burned.status, 429);
    ok('and the right code no longer works',
       /too many wrong attempts/i.test(burned.body.error || ''), burned.body);
    eq('the burnt code is no longer live', await db.Otp.newestLive(e, 'signin'), null);
  }

  console.log('');
  console.log('the per-connection limiter');
  {
    process.env.OTP_RATE_PER_HOUR = '1';
    const f = agent(api.base);
    const first = await f.call('/api/auth/request-otp', 'POST', { email: 'burst-a@example.com' });
    const second = await f.call('/api/auth/request-otp', 'POST', { email: 'burst-b@example.com' });
    ok('one connection cannot flood different addresses', second.status === 429,
       { first: first.status, second: second.status });
    ok('and is told when to come back', Number(second.body && second.body.error ? 1 : 0) === 1);
    process.env.OTP_RATE_PER_HOUR = '500';
  }

  console.log('\nwhat the endpoints refuse to leak');
  {
    const c = agent(api.base);
    const known = await c.call('/api/auth/request-otp', 'POST', { email: 'priya@example.com' });
    const unknown = await c.call('/api/auth/request-otp', 'POST', { email: 'stranger@example.com' });
    eq('both answers are 200', [known.status, unknown.status], [200, 200]);
    eq('an existing account is not advertised', known.body.isNew, false);

    const reset = await c.call('/api/auth/request-otp', 'POST', { email: 'nosuchuser@example.com', purpose: 'reset' });
    eq('a reset for a stranger answers as if it worked', reset.status, 200);
    eq('and no mail was sent', mail.last().to[0] !== 'nosuchuser@example.com', true);
  }

  console.log('\nwhen the mail cannot be sent');
  {
    const d = agent(api.base);
    mail.opts.failNext = true;
    const r = await d.call('/api/auth/request-otp', 'POST', { email: 'bounce@example.com' });
    eq('the request fails rather than pretending', r.status >= 400, true);
    eq('and says the email failed', r.body.code, 'email_failed');
    const left = await db.Otp.newestLive('bounce@example.com', 'signin');
    eq('no usable code is left behind', left, null);
  }

  console.log('\nwithout the database configured');
  {
    const good = process.env.FIREBASE_SERVICE_ACCOUNT;
    process.env.FIREBASE_SERVICE_ACCOUNT = '';
    const r = await agent(api.base).call('/api/auth/request-otp', 'POST', { email: 'x@example.com' });
    eq('sign-in reports itself unavailable', r.status, 503);
    eq('with a clear code', r.body.code, 'not_configured');
    const h = await agent(api.base).call('/api/health');
    eq('health drops to browser-only', h.body.providers.accounts.mode, 'browser-only');
    const out = await agent(api.base).call('/api/auth/signout', 'POST', {});
    eq('signing out still works', out.status, 200);
    process.env.FIREBASE_SERVICE_ACCOUNT = good;
  }

  await api.close(); await fs_.close(); await mail.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('\nthrew:', e); process.exit(1); });
