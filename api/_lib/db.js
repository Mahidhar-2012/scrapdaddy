/* Cloud Firestore over its REST API, authenticated with a service account.
 *
 * No SDK and no dependencies: a signed JWT is exchanged for an access token
 * with plain fetch and Node's crypto, so the project still deploys with no
 * install step.
 *
 * SHAPE, AND WHY IT MATTERS
 * Firestore charges per document read and makes you create a composite index
 * by hand for any query combining filters with an ordering. Both are easy to
 * miss in development and painful in production, so the data is arranged so
 * that every hot path is a DIRECT DOCUMENT READ, never a query:
 *
 *   app_users   document id = the normalised email  (emails are unique, and a
 *                                                    document id enforces that
 *                                                    for free)
 *   otp_codes   document id = email + purpose       (only the newest code is
 *                                                    ever valid, so one
 *                                                    document per address is
 *                                                    all that is needed)
 *   sessions    document id = the token hash        (the cookie is looked up
 *                                                    directly)
 *
 * The two queries that remain — a user by internal id, and a user's sessions —
 * filter on a single field with no ordering, which Firestore indexes
 * automatically. Nothing here needs an index created by hand.
 *
 * The service account bypasses security rules by design, exactly as the
 * Supabase service role key did. It is read on the server and must never
 * reach a browser.
 */
'use strict';

const crypto = require('crypto');
const { fetchWithTimeout } = require('./http');

const USERS = 'app_users';
const OTPS = 'otp_codes';
const SESSIONS = 'sessions';

class DbError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = 'DbError';
    this.status = status || 500;
    this.detail = detail || null;
  }
}

/* ---------------------------------------------------------- credentials ---- */
/** The service account, as base64-encoded JSON or raw JSON. */
function creds() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return { ok: false, reason: 'FIREBASE_SERVICE_ACCOUNT is not set' };

  let json = raw;
  if (!raw.startsWith('{')) {
    try { json = Buffer.from(raw, 'base64').toString('utf8'); }
    catch { return { ok: false, reason: 'FIREBASE_SERVICE_ACCOUNT is neither JSON nor base64' }; }
  }
  let sa;
  try { sa = JSON.parse(json); }
  catch { return { ok: false, reason: 'FIREBASE_SERVICE_ACCOUNT did not parse as JSON' }; }

  if (!sa.client_email) return { ok: false, reason: 'the service account JSON has no client_email' };
  if (!sa.private_key) return { ok: false, reason: 'the service account JSON has no private_key' };

  // A key pasted into a dashboard often arrives with the newlines escaped.
  const privateKey = String(sa.private_key).replace(/\\n/g, '\n');
  if (!privateKey.includes('BEGIN') || !privateKey.includes('PRIVATE KEY')) {
    return { ok: false, reason: 'the private_key does not look like a PEM key' };
  }
  const projectId = (process.env.FIREBASE_PROJECT_ID || sa.project_id || '').trim();
  if (!projectId) return { ok: false, reason: 'FIREBASE_PROJECT_ID is not set and the key has no project_id' };

  return { ok: true, projectId, clientEmail: sa.client_email, privateKey, keyId: sa.private_key_id || null };
}
const configured = () => creds().ok;

/* --------------------------------------------------------------- oauth ---- */
const SCOPE = 'https://www.googleapis.com/auth/datastore';
// Overridable so the adapter can be driven against a local stand-in in tests.
// Unset in production, where both default to Google.
const TOKEN_URL = (process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token').trim();
const FIRESTORE_BASE = (process.env.FIRESTORE_BASE_URL || 'https://firestore.googleapis.com/v1').replace(/\/$/, '');
const b64url = buf => Buffer.from(buf).toString('base64url');

let cachedToken = null;   // { value, expiresAt, forEmail }

async function accessToken() {
  const c = creds();
  if (!c.ok) throw new DbError('The database is not configured.', 503, c.reason);

  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.forEmail === c.clientEmail && cachedToken.url === TOKEN_URL && cachedToken.expiresAt - 60 > now) {
    return cachedToken.value;
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  if (c.keyId) header.kid = c.keyId;
  const claims = { iss: c.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 };
  const signingInput = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(claims));

  let signature;
  try {
    signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(c.privateKey);
  } catch (e) {
    throw new DbError('The service account key could not be used to sign.', 503, 'check FIREBASE_SERVICE_ACCOUNT');
  }
  const assertion = signingInput + '.' + b64url(signature);

  let res;
  try {
    res = await fetchWithTimeout(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    }, 12000);
  } catch (e) {
    throw new DbError('Could not reach Google to authenticate.', 503,
      e.name === 'AbortError' ? 'timed out' : String(e.message || e));
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    console.error('[db] token exchange failed', res.status, text.slice(0, 300));
    throw new DbError('Google rejected the service account.', 503,
      /invalid_grant/.test(text) ? 'the key may be revoked, or the server clock is wrong' : 'HTTP ' + res.status);
  }
  let body;
  try { body = JSON.parse(text); } catch { throw new DbError('Google sent an unreadable token response.', 503); }
  if (!body.access_token) throw new DbError('Google returned no access token.', 503);

  cachedToken = {
    value: body.access_token,
    expiresAt: now + (Number(body.expires_in) || 3600),
    forEmail: c.clientEmail,
    url: TOKEN_URL,
  };
  return cachedToken.value;
}

/* ------------------------------------------------------------ transport ---- */
const docsBase = projectId =>
  `${FIRESTORE_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;

async function fsFetch(path, opts) {
  const c = creds();
  if (!c.ok) throw new DbError('The database is not configured.', 503, c.reason);
  const token = await accessToken();
  const o = opts || {};

  let res;
  try {
    res = await fetchWithTimeout(docsBase(c.projectId) + path, {
      method: o.method || 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: o.body ? JSON.stringify(o.body) : undefined,
    }, 12000);
  } catch (e) {
    throw new DbError('Could not reach the database.', 503,
      e.name === 'AbortError' ? 'timed out' : String(e.message || e));
  }

  const text = await res.text().catch(() => '');
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch {} }

  if (res.status === 404) return { missing: true };
  if (!res.ok) {
    const err = (data && data.error) || {};
    const status = String(err.status || '');
    if (status === 'ALREADY_EXISTS') throw new DbError('That record already exists.', 409, 'already exists');
    if (status === 'PERMISSION_DENIED') {
      throw new DbError('The database refused our credentials.', 503,
        'check the service account has the Cloud Datastore User role');
    }
    if (status === 'FAILED_PRECONDITION' && /index/i.test(err.message || '')) {
      throw new DbError('The database needs an index for that query.', 503, err.message);
    }
    if (status === 'NOT_FOUND' || /database.*does not exist/i.test(err.message || '')) {
      throw new DbError('No Firestore database found for this project.', 503,
        'create one in the Firebase console, in Native mode');
    }
    console.error('[db]', res.status, (err.message || text).slice(0, 300));
    throw new DbError('The database request failed.', 502, err.message || ('HTTP ' + res.status));
  }
  return data;
}

/* ----------------------------------------------- value encode / decode ---- */
/** A JavaScript value as a Firestore typed value. */
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  if (typeof v === 'object') return { mapValue: { fields: toFields(v) } };
  return { stringValue: String(v) };
}
const toFields = obj => {
  const out = {};
  Object.keys(obj).forEach(k => { out[k] = toValue(obj[k]); });
  return out;
};

/** A Firestore typed value back to JavaScript. Integers come back as strings. */
function fromValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(fromValue);
  if ('mapValue' in v) return fromFields((v.mapValue && v.mapValue.fields) || {});
  return null;
}
const fromFields = fields => {
  const out = {};
  Object.keys(fields || {}).forEach(k => { out[k] = fromValue(fields[k]); });
  return out;
};
/** A document plus the id taken from its resource name. */
function fromDoc(doc) {
  if (!doc || !doc.fields) return null;
  const row = fromFields(doc.fields);
  const name = String(doc.name || '');
  row.__id = decodeURIComponent(name.slice(name.lastIndexOf('/') + 1));
  return row;
}

const docId = s => encodeURIComponent(String(s));

/* ------------------------------------------------------ small operations --- */
async function getDoc(collection, id) {
  const r = await fsFetch(`/${collection}/${docId(id)}`);
  return r && r.missing ? null : fromDoc(r);
}
/** Creates or replaces a document whole. */
async function putDoc(collection, id, data) {
  // A patch with no updateMask writes the fields given and leaves nothing else,
  // and it inserts when the document is absent.
  const r = await fsFetch(`/${collection}/${docId(id)}`, { method: 'PATCH', body: { fields: toFields(data) } });
  return fromDoc(r);
}
/** Creates a document, failing if the id is taken. */
async function createDoc(collection, id, data) {
  const r = await fsFetch(`/${collection}?documentId=${docId(id)}`, {
    method: 'POST', body: { fields: toFields(data) },
  });
  if (r && r.missing) throw new DbError('The collection could not be written to.', 503);
  return fromDoc(r);
}
/** Patches only the named fields, leaving the rest alone. */
async function patchDoc(collection, id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return null;
  const mask = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const r = await fsFetch(`/${collection}/${docId(id)}?${mask}`, {
    method: 'PATCH', body: { fields: toFields(patch) },
  });
  return r && r.missing ? null : fromDoc(r);
}
async function deleteDoc(collection, id) {
  await fsFetch(`/${collection}/${docId(id)}`, { method: 'DELETE' });
}

/**
 * A single-field query. Firestore indexes these automatically, so nothing here
 * needs an index created by hand.
 */
async function queryEq(collection, field, value, opts) {
  const o = opts || {};
  const q = {
    from: [{ collectionId: collection }],
    where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: toValue(value) } },
  };
  if (o.limit) q.limit = o.limit;
  const rows = await fsFetch(':runQuery', { method: 'POST', body: { structuredQuery: q } });
  // An empty result is one element carrying only readTime, so test for
  // `document` rather than for the array's length.
  return (Array.isArray(rows) ? rows : [])
    .filter(r => r && r.document)
    .map(r => fromDoc(r.document));
}
async function listAll(collection, limit) {
  const r = await fsFetch(`/${collection}?pageSize=${Number(limit) || 200}`);
  if (r && r.missing) return [];
  return ((r && r.documents) || []).map(fromDoc).filter(Boolean);
}

const normalEmail = e => String(e || '').trim().toLowerCase();

/* ---------------------------------------------------------------- users ---- */
/* Document id is the email, so a sign-in is one read and uniqueness is free. */
const Users = {
  async byEmail(email) {
    return getDoc(USERS, normalEmail(email));
  },
  async byId(id) {
    const rows = await queryEq(USERS, 'id', String(id), { limit: 1 });
    return rows[0] || null;
  },
  async list(limit) {
    const rows = await listAll(USERS, limit);
    return rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  },
  async create(user) {
    const email = normalEmail(user.email);
    const row = {
      id: user.id,
      email,
      name: user.name,
      role: user.role || 'household',
      phone: user.phone || '',
      locality: user.locality || '',
      pin: user.pin || '',
      status: user.status || 'active',
      created_at: new Date().toISOString(),
      last_seen: null,
    };
    return createDoc(USERS, email, row);   // throws 409 when the email is taken
  },
  async update(id, patch) {
    // Callers hold the internal id; the document is keyed by email.
    const current = await this.byId(id);
    if (!current) throw new DbError('Account not found.', 404);
    const updated = await patchDoc(USERS, current.email, patch);
    return updated || Object.assign({}, current, patch);
  },
  async touch(id) {
    try {
      const current = await this.byId(id);
      if (current) await patchDoc(USERS, current.email, { last_seen: new Date().toISOString() });
    } catch { /* last_seen is not worth failing a request over */ }
  },
};

/* ------------------------------------------------------------ otp codes ---- */
/* One document per address and purpose: only the newest code is ever valid, so
   issuing a new one simply overwrites the old. `recent` keeps the request times
   that rate limiting counts, and survives the code being consumed. */
const otpKey = (email, purpose) => normalEmail(email) + '|' + (purpose || 'signin');

const Otp = {
  async create(row) {
    const key = otpKey(row.email, row.purpose);
    const existing = await getDoc(OTPS, key);
    const recent = Array.isArray(existing && existing.recent) ? existing.recent : [];
    const now = new Date().toISOString();
    const doc = {
      email: normalEmail(row.email),
      purpose: row.purpose || 'signin',
      code_hash: row.code_hash,
      expires_at: row.expires_at,
      attempts: 0,
      consumed_at: null,
      created_at: now,
      recent: recent.concat(now).slice(-10),
    };
    const saved = await putDoc(OTPS, key, doc);
    return Object.assign({ id: key }, saved || doc);
  },

  async newestLive(email, purpose) {
    const key = otpKey(email, purpose);
    const row = await getDoc(OTPS, key);
    if (!row) return null;
    if (row.consumed_at) return null;
    if (!row.expires_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
    return Object.assign({}, row, { id: key });
  },

  async countSince(email, sinceIso) {
    // Counted across both purposes, which is the stricter reading.
    const cutoff = new Date(sinceIso).getTime();
    let total = 0;
    for (const purpose of ['signin', 'reset']) {
      const row = await getDoc(OTPS, otpKey(email, purpose));
      const recent = (row && Array.isArray(row.recent)) ? row.recent : [];
      total += recent.filter(t => new Date(t).getTime() >= cutoff).length;
    }
    return total;
  },

  async bumpAttempts(id, attempts) {
    await patchDoc(OTPS, id, { attempts: Number(attempts) || 0 });
  },
  async consume(id) {
    await patchDoc(OTPS, id, { consumed_at: new Date().toISOString() });
  },
  async consumeAllFor(email, purpose) {
    const key = otpKey(email, purpose);
    const row = await getDoc(OTPS, key);
    if (row && !row.consumed_at) await patchDoc(OTPS, key, { consumed_at: new Date().toISOString() });
  },
};

/* -------------------------------------------------------------- sessions --- */
/* Document id is the hash of the session token, so reading the cookie is one
   direct read on every request. */
const Sessions = {
  async create(row) {
    await putDoc(SESSIONS, row.token_hash, {
      token_hash: row.token_hash,
      user_id: row.user_id,
      user_agent: row.user_agent || '',
      ip: row.ip || '',
      created_at: new Date().toISOString(),
      expires_at: row.expires_at,
    });
    return row;
  },
  async byHash(hash) {
    return getDoc(SESSIONS, hash);
  },
  async destroy(hash) {
    await deleteDoc(SESSIONS, hash);
  },
  async destroyAllFor(userId) {
    const rows = await queryEq(SESSIONS, 'user_id', String(userId));
    for (const r of rows) {
      if (r && r.__id) { try { await deleteDoc(SESSIONS, r.__id); } catch {} }
    }
  },
  async extend(hash, expiresAt) {
    try { await patchDoc(SESSIONS, hash, { expires_at: expiresAt }); }
    catch { /* a failed extension is not worth failing the request */ }
  },
};

/** Cheap reachability check for /api/health. Never returns row data. */
async function ping() {
  const c = creds();
  if (!c.ok) return { ok: false, reason: c.reason };
  try {
    await fsFetch(`/${USERS}?pageSize=1`);
    return { ok: true, projectId: c.projectId };
  } catch (e) {
    return { ok: false, reason: e.detail || e.message };
  }
}

module.exports = {
  configured, creds, ping, DbError,
  Users, Otp, Sessions,
  // exported for the tests and for any future collection
  _internals: { toValue, fromValue, toFields, fromFields, fromDoc, getDoc, putDoc, createDoc, patchDoc, deleteDoc, queryEq, accessToken },
};
