/* A stand-in for Resend. Captures what would have been sent so a test can read
   the code out of the message the user would have received, rather than being
   handed it by the code under test. */
'use strict';
const http = require('http');

function start(opts) {
  const o = opts || {};
  const sent = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer ' + (o.key || 're_test_key_1234567890')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'API key is invalid' }));
      }
      // A scripted reply, so each of Resend's real failures can be tested.
      if (o.nextReply) {
        const r = o.nextReply;
        o.nextReply = null;
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        return res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
      }
      if (o.failNext) {
        o.failNext = false;
        res.writeHead(422, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'that sender is not verified' }));
      }
      sent.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'mail_' + sent.length }));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        sent,
        opts: o,
        last: () => sent[sent.length - 1] || null,
        /** The six digits as the recipient would read them. */
        lastCode: () => {
          const m = sent[sent.length - 1];
          if (!m) return null;
          const hit = /\b(\d{6})\b/.exec(m.text || '') || /\b(\d{6})\b/.exec(m.html || '');
          return hit ? hit[1] : null;
        },
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}
module.exports = { start };
