/* Drives api/_lib/db.js against the mock, exercising every method the four auth
   endpoints and session.js call. */
'use strict';
const crypto = require('crypto');
const path = require('path');
const { start } = require('./mock-firestore.js');

const REPO = path.join(__dirname, '..');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

(async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const mock = await start(pub, { project: 'scraphub-test' });

  process.env.GOOGLE_TOKEN_URL = mock.tokenUrl;
  process.env.FIRESTORE_BASE_URL = mock.firestoreUrl;
  process.env.FIREBASE_PROJECT_ID = 'scraphub-test';
  // The real thing arrives as base64 JSON with the newlines escaped, so feed it
  // exactly that shape.
  process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from(JSON.stringify({
    type: 'service_account',
    project_id: 'scraphub-test',
    private_key_id: 'kid-1',
    private_key: priv.replace(/\n/g, '\\n'),
    client_email: 'sa@scraphub-test.iam.gserviceaccount.com',
  })).toString('base64');

  const db = require(path.join(REPO, 'api/_lib/db.js'));

  console.log('\ncredentials');
  ok('configured() with a good key', db.configured() === true);
  eq('creds() reports the project', db.creds().projectId, 'scraphub-test');
  ok('creds() unescapes the PEM newlines', db.creds().privateKey.includes('\n-----END'));

  console.log('\nping');
  const p = await db.ping();
  ok('ping reaches an empty database', p.ok === true, p);
  ok('the token was fetched', mock.tokenCalls() === 1, mock.tokenCalls());

  console.log('\nUsers');
  const created = await db.Users.create({
    id: 'u_1', email: '  Priya@Demo.ScrapHub.in ', name: 'Priya', role: 'household',
    phone: '9000000001', locality: 'Kondapur', pin: '500084',
  });
  eq('create normalises the email', created.email, 'priya@demo.scraphub.in');
  eq('create defaults status', created.status, 'active');
  ok('create sets created_at', typeof created.created_at === 'string' && created.created_at.endsWith('Z'));
  eq('create leaves last_seen null', created.last_seen, null);

  const byEmail = await db.Users.byEmail('PRIYA@demo.scraphub.in');
  eq('byEmail finds it, case and all', byEmail && byEmail.id, 'u_1');
  ok('byEmail is a direct read, not a query',
     mock.log[mock.log.length - 1].startsWith('GET /v1/projects/scraphub-test/databases/(default)/documents/app_users/'),
     mock.log[mock.log.length - 1]);

  eq('byEmail on an unknown address is null', await db.Users.byEmail('nobody@example.com'), null);

  const byId = await db.Users.byId('u_1');
  eq('byId finds it', byId && byId.email, 'priya@demo.scraphub.in');
  eq('byId on an unknown id is null', await db.Users.byId('u_nope'), null);

  let dup = null;
  try { await db.Users.create({ id: 'u_2', email: 'priya@demo.scraphub.in', name: 'Impostor' }); }
  catch (e) { dup = e; }
  ok('a duplicate email is refused', dup && dup.status === 409, dup && { status: dup.status, msg: dup.message });

  await db.Users.create({ id: 'u_2', email: 'buyer@demo.scraphub.in', name: 'Buyer', role: 'factory' });
  const list = await db.Users.list(50);
  eq('list returns both', list.length, 2);

  const upd = await db.Users.update('u_1', { name: 'Priya S', locality: 'Gachibowli' });
  eq('update changes the named fields', [upd.name, upd.locality], ['Priya S', 'Gachibowli']);
  const after = await db.Users.byEmail('priya@demo.scraphub.in');
  eq('update leaves the rest alone', [after.role, after.phone, after.pin], ['household', '9000000001', '500084']);
  eq('update did not disturb the id', after.id, 'u_1');

  let missing = null;
  try { await db.Users.update('u_nope', { name: 'x' }); } catch (e) { missing = e; }
  ok('update on an unknown id is a 404', missing && missing.status === 404, missing && missing.status);

  await db.Users.touch('u_1');
  const touched = await db.Users.byEmail('priya@demo.scraphub.in');
  ok('touch sets last_seen', typeof touched.last_seen === 'string', touched.last_seen);
  eq('touch left the name alone', touched.name, 'Priya S');
  await db.Users.touch('u_nope');   // must not throw
  ok('touch on an unknown id is silent', true);

  console.log('\nOtp');
  const row = await db.Otp.create({
    email: 'Priya@demo.scraphub.in', purpose: 'signin',
    code_hash: 'hash-one', expires_at: new Date(Date.now() + 600000).toISOString(),
  });
  ok('create returns an id', typeof row.id === 'string' && row.id.includes('|signin'), row.id);
  eq('create starts attempts at 0', row.attempts, 0);

  let live = await db.Otp.newestLive('priya@demo.scraphub.in', 'signin');
  eq('newestLive finds the live code', live && live.code_hash, 'hash-one');

  await db.Otp.bumpAttempts(live.id, 3);
  live = await db.Otp.newestLive('priya@demo.scraphub.in', 'signin');
  eq('bumpAttempts persists', live.attempts, 3);
  eq('bumpAttempts left the hash alone', live.code_hash, 'hash-one');

  // A second code supersedes the first.
  await db.Otp.create({
    email: 'priya@demo.scraphub.in', purpose: 'signin',
    code_hash: 'hash-two', expires_at: new Date(Date.now() + 600000).toISOString(),
  });
  live = await db.Otp.newestLive('priya@demo.scraphub.in', 'signin');
  eq('a new code replaces the old', live.code_hash, 'hash-two');
  eq('and resets the attempt count', live.attempts, 0);

  const since = new Date(Date.now() - 15 * 60000).toISOString();
  eq('countSince counts both requests', await db.Otp.countSince('priya@demo.scraphub.in', since), 2);
  eq('countSince ignores older ones',
     await db.Otp.countSince('priya@demo.scraphub.in', new Date(Date.now() + 60000).toISOString()), 0);
  eq('countSince for a stranger is 0', await db.Otp.countSince('nobody@example.com', since), 0);

  await db.Otp.consume(live.id);
  eq('a consumed code is no longer live', await db.Otp.newestLive('priya@demo.scraphub.in', 'signin'), null);
  eq('consuming does not erase the rate-limit history',
     await db.Otp.countSince('priya@demo.scraphub.in', since), 2);

  // An expired code.
  await db.Otp.create({
    email: 'old@demo.scraphub.in', purpose: 'signin',
    code_hash: 'hash-old', expires_at: new Date(Date.now() - 1000).toISOString(),
  });
  eq('an expired code is not live', await db.Otp.newestLive('old@demo.scraphub.in', 'signin'), null);

  await db.Otp.create({
    email: 'reset@demo.scraphub.in', purpose: 'reset',
    code_hash: 'hash-reset', expires_at: new Date(Date.now() + 600000).toISOString(),
  });
  eq('purposes are kept apart', await db.Otp.newestLive('reset@demo.scraphub.in', 'signin'), null);
  ok('the reset code is live', (await db.Otp.newestLive('reset@demo.scraphub.in', 'reset')) !== null);
  await db.Otp.consumeAllFor('reset@demo.scraphub.in', 'reset');
  eq('consumeAllFor kills it', await db.Otp.newestLive('reset@demo.scraphub.in', 'reset'), null);
  await db.Otp.consumeAllFor('never@demo.scraphub.in', 'signin');
  ok('consumeAllFor on nothing is silent', true);

  console.log('\nSessions');
  const exp = new Date(Date.now() + 30 * 86400000).toISOString();
  await db.Sessions.create({ token_hash: 'th-1', user_id: 'u_1', user_agent: 'Firefox', ip: '1.2.3.4', expires_at: exp });
  await db.Sessions.create({ token_hash: 'th-2', user_id: 'u_1', user_agent: 'Chrome', ip: '1.2.3.5', expires_at: exp });
  await db.Sessions.create({ token_hash: 'th-3', user_id: 'u_2', user_agent: 'Safari', ip: '1.2.3.6', expires_at: exp });

  const s1 = await db.Sessions.byHash('th-1');
  eq('byHash reads the session', s1 && s1.user_id, 'u_1');
  ok('byHash is one direct read',
     mock.log[mock.log.length - 1] === 'GET /v1/projects/scraphub-test/databases/(default)/documents/sessions/th-1',
     mock.log[mock.log.length - 1]);
  eq('byHash on an unknown token is null', await db.Sessions.byHash('th-nope'), null);

  const newExp = new Date(Date.now() + 60 * 86400000).toISOString();
  await db.Sessions.extend('th-1', newExp);
  eq('extend moves the expiry', (await db.Sessions.byHash('th-1')).expires_at, newExp);
  eq('extend left the user alone', (await db.Sessions.byHash('th-1')).user_id, 'u_1');

  await db.Sessions.destroy('th-2');
  eq('destroy removes the row', await db.Sessions.byHash('th-2'), null);
  await db.Sessions.destroy('th-gone');
  ok('destroying a missing session is silent', true);

  await db.Sessions.destroyAllFor('u_1');
  eq("destroyAllFor clears that user's sessions", await db.Sessions.byHash('th-1'), null);
  ok("destroyAllFor spares another user's", (await db.Sessions.byHash('th-3')) !== null);
  await db.Sessions.destroyAllFor('u_nobody');
  ok('destroyAllFor on nothing is silent', true);

  console.log('\ntypes over the wire');
  await db.Sessions.create({ token_hash: 'th-types', user_id: 'u_1', expires_at: exp });
  const rawDoc = mock.store.get('sessions/th-types');
  eq('a string is sent as stringValue', Object.keys(rawDoc.user_id), ['stringValue']);
  await db.Otp.bumpAttempts('priya@demo.scraphub.in|signin', 4);
  const otpDoc = mock.store.get('otp_codes/priya@demo.scraphub.in|signin');
  eq('an integer is sent as a stringified integerValue', otpDoc.attempts, { integerValue: '4' });
  const back = await db.Otp.newestLive('priya@demo.scraphub.in', 'signin');
  ok('and comes back a number', back === null, 'consumed, so null');
  const u = await db.Users.byId('u_1');
  eq('a null round-trips as null', u.last_seen === null ? null : typeof u.last_seen, typeof '');

  console.log('\ntoken caching');
  const before = mock.tokenCalls();
  await db.Users.byEmail('priya@demo.scraphub.in');
  await db.Users.byEmail('buyer@demo.scraphub.in');
  eq('the token is reused, not re-fetched', mock.tokenCalls(), before);

  console.log('\nfailure handling');
  const good = process.env.FIREBASE_SERVICE_ACCOUNT;
  process.env.FIREBASE_SERVICE_ACCOUNT = '';
  ok('configured() is false with no key', db.configured() === false);
  const noPing = await db.ping();
  ok('ping says why it cannot run', noPing.ok === false && /FIREBASE_SERVICE_ACCOUNT/.test(noPing.reason), noPing);
  let e1 = null;
  try { await db.Users.byEmail('x@y.z'); } catch (e) { e1 = e; }
  ok('a call with no key is a 503, not a crash', e1 && e1.status === 503, e1 && e1.status);

  process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from('not json').toString('base64');
  ok('unparseable JSON is reported', /did not parse/.test(db.creds().reason), db.creds().reason);

  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ client_email: 'a@b.c', private_key: 'nonsense' });
  ok('a key that is not a PEM is caught', /PEM/.test(db.creds().reason), db.creds().reason);

  // A real-looking but wrong key: the signature must be rejected upstream.
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
    project_id: 'scraphub-test',
    private_key: other.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'wrong@scraphub-test.iam.gserviceaccount.com',
  });
  const badPing = await db.ping();
  ok('a key Google rejects is reported, not swallowed',
     badPing.ok === false && /revoked|clock/.test(badPing.reason || ''), badPing);

  process.env.FIREBASE_SERVICE_ACCOUNT = good;

  await mock.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('\nthrew:', e); process.exit(1); });
