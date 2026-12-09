/* A stand-in for Google's token endpoint and Firestore's REST API, close enough
   to the documented behaviour to test the adapter against: it verifies the
   JWT signature, enforces document-id uniqueness on create, honours
   updateMask, and returns Firestore's own error shapes. */
'use strict';
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

function start(publicKeyPem, opts) {
  const o = opts || {};
  const store = new Map();            // "collection/id" -> fields object
  const log = [];
  let tokenCalls = 0;

  const err = (res, status, code, message) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: status, message, status: code } }));
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://localhost');
      log.push(req.method + ' ' + u.pathname + (u.search || ''));

      /* ---- token endpoint ---- */
      if (u.pathname === '/token') {
        tokenCalls++;
        const form = new URLSearchParams(raw);
        if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
          return err(res, 400, 'INVALID_ARGUMENT', 'unsupported grant_type');
        }
        const parts = String(form.get('assertion') || '').split('.');
        if (parts.length !== 3) return err(res, 400, 'INVALID_ARGUMENT', 'bad assertion');
        const ok = crypto.createVerify('RSA-SHA256')
          .update(parts[0] + '.' + parts[1])
          .verify(publicKeyPem, Buffer.from(parts[2], 'base64url'));
        if (!ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad signature' }));
        }
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
        if (claims.scope !== 'https://www.googleapis.com/auth/datastore') {
          return err(res, 400, 'INVALID_ARGUMENT', 'wrong scope: ' + claims.scope);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'mock-token', expires_in: 3600, token_type: 'Bearer' }));
      }

      /* ---- everything else needs the bearer token ---- */
      if (req.headers.authorization !== 'Bearer mock-token') {
        return err(res, 401, 'UNAUTHENTICATED', 'missing or bad token');
      }

      const m = u.pathname.match(/^\/v1\/projects\/([^/]+)\/databases\/\(default\)\/documents(.*)$/);
      if (!m) return err(res, 404, 'NOT_FOUND', 'no such route');
      const project = m[1];
      if (o.project && project !== o.project) return err(res, 403, 'PERMISSION_DENIED', 'wrong project');
      let tail = decodeURIComponent(m[2] || '');

      const name = key =>
        `projects/${project}/databases/(default)/documents/${key}`;
      const doc = key => ({ name: name(key), fields: store.get(key), createTime: 'x', updateTime: 'y' });
      const ok = body => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      /* ---- :runQuery ---- */
      if (tail === ':runQuery') {
        const q = JSON.parse(raw).structuredQuery;
        const col = q.from[0].collectionId;
        const f = q.where.fieldFilter;
        const want = JSON.stringify(f.value);
        const hits = [];
        for (const [key, fields] of store) {
          if (!key.startsWith(col + '/')) continue;
          if (JSON.stringify(fields[f.field.fieldPath]) === want) hits.push(doc(key));
        }
        const limited = q.limit ? hits.slice(0, q.limit) : hits;
        // Firestore answers an empty query with one element carrying only readTime.
        if (!limited.length) return ok([{ readTime: '2026-01-01T00:00:00Z' }]);
        return ok(limited.map(d => ({ document: d, readTime: '2026-01-01T00:00:00Z' })));
      }

      const seg = tail.replace(/^\//, '').split('/');
      const col = seg[0];
      const id = seg.length > 1 ? seg.slice(1).join('/') : null;
      const key = id ? col + '/' + id : null;

      /* ---- collection-level ---- */
      if (!id) {
        if (req.method === 'GET') {
          const docs = [];
          for (const k of store.keys()) if (k.startsWith(col + '/')) docs.push(doc(k));
          const size = Number(u.searchParams.get('pageSize') || 20);
          // An empty collection comes back as {} — no documents key at all.
          return ok(docs.length ? { documents: docs.slice(0, size) } : {});
        }
        if (req.method === 'POST') {
          const wanted = u.searchParams.get('documentId');
          if (!wanted) return err(res, 400, 'INVALID_ARGUMENT', 'documentId required by this mock');
          const k = col + '/' + wanted;
          if (store.has(k)) return err(res, 409, 'ALREADY_EXISTS', `Document already exists: ${name(k)}`);
          store.set(k, JSON.parse(raw).fields || {});
          return ok(doc(k));
        }
        return err(res, 405, 'INVALID_ARGUMENT', 'method not allowed');
      }

      /* ---- document-level ---- */
      if (req.method === 'GET') {
        if (!store.has(key)) return err(res, 404, 'NOT_FOUND', `Document not found: ${name(key)}`);
        return ok(doc(key));
      }
      if (req.method === 'PATCH') {
        const body = JSON.parse(raw || '{}');
        const mask = u.searchParams.getAll('updateMask.fieldPaths');
        if (mask.length) {
          // Masked fields are written; fields outside the mask are untouched;
          // a masked field absent from the body is deleted.
          const cur = Object.assign({}, store.get(key) || {});
          for (const f of mask) {
            if (body.fields && f in body.fields) cur[f] = body.fields[f];
            else delete cur[f];
          }
          store.set(key, cur);
        } else {
          store.set(key, body.fields || {});   // no mask: the document is replaced
        }
        return ok(doc(key));
      }
      if (req.method === 'DELETE') {
        store.delete(key);                     // deleting a missing doc is not an error
        return ok({});
      }
      return err(res, 405, 'INVALID_ARGUMENT', 'method not allowed');
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server, store, log,
        tokenCalls: () => tokenCalls,
        tokenUrl: `http://127.0.0.1:${port}/token`,
        firestoreUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}
module.exports = { start };
