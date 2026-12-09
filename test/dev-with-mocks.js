/* The dev server, wired to local stand-ins instead of Google and Resend.
 *
 *   node test/dev-with-mocks.js        -> http://localhost:3000
 *
 * The site behaves exactly as it does in production — accounts.mode is
 * "server", codes are issued, sessions are real — but nothing leaves this
 * machine: no Firestore project is touched and no email is sent.
 *
 * The code from the most recent message is written to test/.last-code so the
 * sign-in screen can be driven without reading it out of the application.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const firestore = require('./mock-firestore.js');
const mailsink = require('./mock-mail.js');

const CODE_FILE = path.join(__dirname, '.last-code');

(async () => {
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fs_ = await firestore.start(kp.publicKey.export({ type: 'spki', format: 'pem' }), { project: 'scraphub-dev' });
  const mail = await mailsink.start({});

  process.env.GOOGLE_TOKEN_URL = fs_.tokenUrl;
  process.env.FIRESTORE_BASE_URL = fs_.firestoreUrl;
  process.env.FIREBASE_PROJECT_ID = 'scraphub-dev';
  process.env.FIREBASE_SERVICE_ACCOUNT = Buffer.from(JSON.stringify({
    project_id: 'scraphub-dev',
    private_key: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: 'dev@scraphub-dev.iam.gserviceaccount.com',
  })).toString('base64');
  process.env.RESEND_BASE_URL = mail.url;
  process.env.RESEND_API_KEY = 're_test_key_1234567890';
  process.env.EMAIL_FROM = 'ScrapHub dev <dev@localhost>';
  process.env.AUTH_SECRET = crypto.randomBytes(32).toString('base64url');
  // Same-origin in the browser, so no CORS dance is needed.
  delete process.env.ALLOWED_ORIGINS;

  try { fs.unlinkSync(CODE_FILE); } catch {}
  let seen = 0;
  setInterval(() => {
    if (mail.sent.length === seen) return;
    seen = mail.sent.length;
    const code = mail.lastCode();
    const to = (mail.last().to || [])[0] || '?';
    if (code) {
      fs.writeFileSync(CODE_FILE, code, 'utf8');
      console.log(`[mock-mail] code for ${to} -> ${code}  (also in test/.last-code)`);
    }
  }, 200).unref();

  console.log('[mocks] firestore and mail are local; nothing leaves this machine');
  require(path.join(__dirname, '..', 'dev-server.js'));
})().catch(e => { console.error(e); process.exit(1); });
