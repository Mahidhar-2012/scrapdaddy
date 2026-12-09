# ScrapHub — deployment

The app is in two parts:

| Part | What it is | Where it can live |
|---|---|---|
| **Front end** | `index.html`, `styles.css`, `js/`, `data/` — plain static files | Anywhere. Currently GitHub Pages. |
| **Back end** | `api/` — Node functions holding the API keys | A host that runs server code (Vercel, Netlify, Cloudflare). |

The front end works on its own. Without a back end, photo analysis, the
assistant and payments report themselves as unavailable — nothing is faked.

---

## Option A — keep GitHub Pages, add a backend elsewhere (least disruption)

Your current URL stays the same. Only the `api/` folder goes somewhere else.

1. **Deploy the backend to Vercel**
   - Sign in at [vercel.com](https://vercel.com) with GitHub.
   - *Add New → Project* → import `Mahidhar-2012/scrapdaddy` → Deploy.
   - It will serve the whole repo; you will use only its `/api` routes.
2. **Add the keys** — Project → Settings → Environment Variables. Copy the
   names from [`.env.example`](.env.example). At minimum:
   - `GROQ_API_KEY` — assistant
   - `VISION_PROVIDER` plus that provider's key — photo analysis
     (`gemini` + `GEMINI_API_KEY`, or `openai` + `OPENAI_API_KEY`)
   - `ALLOWED_ORIGINS` — set to `https://mahidhar-2012.github.io`
3. **Redeploy** so the variables take effect.
4. **Point the app at it** — open ScrapHub, sign in as an administrator, go to
   **Settings → Integrations**, enter `https://<your-project>.vercel.app/api`
   and press **Save and test**. The panel reports, per provider, whether the key
   works and whether the model is actually available to it.

That address is stored per browser. Every user who wants the AI features would
need to set it, so for anything beyond a demo use Option B.

## Option B — move the whole site to Vercel

Everything on one origin; no `ALLOWED_ORIGINS` and no Integrations setting
needed. Your URL changes to `https://<project>.vercel.app`.

1. Import the repo on Vercel as above.
2. Add the environment variables.
3. Leave **Settings → Integrations** blank — the app finds `/api` on its own.
4. Optional: turn GitHub Pages off so there is only one live copy.

## Option C — Cloudflare Pages or Netlify

Both work; the handler signature differs.

- **Netlify** — move `api/*.js` to `netlify/functions/`, and add
  `[[redirects]] from = "/api/*" to = "/.netlify/functions/:splat"` to `netlify.toml`.
- **Cloudflare Pages** — move them to `functions/api/` and change each
  `module.exports = handler([...], fn)` to an `onRequest` export. The provider
  calls themselves are unchanged.

---

### Notes on the Vercel config

`vercel.json` sets only `maxDuration: 30` for `api/**/*.js`. Do not add a
`runtime` key: there it means an npm runtime package name, and a value like
`nodejs20.x` fails the build with *"Function Runtimes must have a valid
version"*. Node functions need no runtime entry at all — an `api/` directory at
the repo root is enough. The Node version comes from Project Settings.

`UPSTREAM_TIMEOUT_MS` (25s) must stay below `maxDuration` (30s), so a slow
provider returns a clean error instead of the function being killed. If you
raise one, raise the other.

## Tests

```bash
node test/run.js
```

Runs the storage layer and the whole email sign-in flow against local
stand-ins for Google, Firestore and Resend. No keys, no project, no network —
and no live code is ever read from the code under test: the test pulls the six
digits out of the message the mail sink captured, so a flow that stopped
delivering would fail.

## Local development

```bash
node dev-server.js          # http://localhost:3000
```

Put your keys in `.env.local` (git-ignored). Check what is configured:

```bash
curl http://localhost:3000/api/health | python -m json.tool
curl "http://localhost:3000/api/health?probe=1"   # also asks the providers
```

---

## Choosing models

Both provider catalogues change. The defaults are set in `api/_lib/config.js`
and can be overridden without touching code:

| Variable | Default | Alternatives |
|---|---|---|
| `VISION_PROVIDER` | `groq` | `gemini`, `openai` |
| `GROQ_VISION_MODEL` | `qwen/qwen3.8-27b` | `meta-models/muse-spark-open` (limited preview) |
| `GEMINI_VISION_MODEL` | `gemini-3.8-flash` | any multimodal Gemini model |
| `OPENAI_VISION_MODEL` | `gpt-6.1-sol` | `gpt-6-astra` (most capable), `gpt-6-luna` (cheapest) |
| `GROQ_CHAT_MODEL` | `openai/gpt-oss-20b` | `openai/gpt-oss-120b`, `llama-3.3-70b-versatile`, `llama-3.1-8b-instant` |

### Choosing a vision provider

**Groq** (the default) needs no extra key: `GROQ_API_KEY` already powers the
assistant, and `qwen/qwen3.8-27b` accepts images, so one free key covers both
features. Groq documents JSON mode rather than JSON-schema mode for vision, so
the field list is given in the prompt and the reply is validated server-side —
the same validation every provider's reply goes through.

**Gemini** (`VISION_PROVIDER=gemini`, `GEMINI_API_KEY`) has a free tier and
needs no card — get a key at https://aistudio.google.com/apikey. Two things to
know: the free allowance is per project and is shown at
https://aistudio.google.com/rate-limit, and on the free tier Google may use
submitted content to improve their models. Since these are photos from your
users, say so in your privacy notice, or enable billing to opt out.

**OpenAI** (`VISION_PROVIDER=openai`, `OPENAI_API_KEY`) bills per request and
needs credit on the account. A ChatGPT subscription does not fund it.

`GET /api/health?probe=1` lists what your key can actually reach, and the
Integrations panel shows the same thing. If a model has been retired, that is
where you will see it.

---

## Costs

Per photo analysed: roughly 1,000–1,500 input tokens plus about 400 output.
On `gpt-6.1-sol` ($2 / $10 per million) that is well under a rupee per scan;
`gpt-6-luna` is about twenty times cheaper. Groq's free tier covers light
assistant use. Per-IP hourly caps are set with `SCAN_RATE_PER_HOUR` and
`CHAT_RATE_PER_HOUR`.

---

## Real accounts: email sign-in with a one-time code

Until this is set up, accounts live in each visitor's browser: they do not
follow you between devices, and the access checks are not a security boundary.
`GET /api/health` reports `accounts.mode` as `browser-only` or `server`.

Setting it up needs three free services and about fifteen minutes.

### 1. Database — Cloud Firestore

Full walkthrough, including what is stored and why: [`db/README.md`](db/README.md).

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com).
2. **Build -> Firestore Database -> Create database**. Choose **Native mode**
   and a region near your users (`asia-south1`, Mumbai, for India — it cannot
   be changed later). Start in **production mode**; its rules deny all browser
   access, which is right, because only the server touches Firestore.
3. There is no schema to run. Collections appear on first write.
4. **Project settings -> Service accounts -> Generate new private key**. A JSON
   file downloads; it is the only copy.
5. Base64 it, so it survives a dashboard paste box:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\Downloads\your-key.json"))
   ```

   That output -> `FIREBASE_SERVICE_ACCOUNT`. The project id ->
   `FIREBASE_PROJECT_ID`. Then delete the downloaded file.

> A service account bypasses security rules by design. It is read only on the
> server. Never put it in client code, and never in a variable your host
> exposes to the browser. Firebase's `apiKey`/web config is not used by this
> project at all — there is no Firebase SDK in the front end.

**Why not Supabase.** The free tier costs nothing, but a free Supabase project
**pauses after about a week with no traffic**, and a paused project means
nobody can sign in until somebody opens the dashboard and resumes it. Firestore's
free allowance does not pause. Firestore does bill per document read, which is
why the data here is shaped so each lookup is a single read — see
[`db/README.md`](db/README.md).

### 2. Email — Resend

1. Create a key at [resend.com/api-keys](https://resend.com/api-keys) -> `RESEND_API_KEY`.
2. Set `EMAIL_FROM`. `ScrapHub <onboarding@resend.dev>` works immediately but
   only delivers to the address you signed up with — fine for testing, no use
   for real users. For those, verify your own domain in Resend and send from it.

### 3. A signing secret

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Put the output in `AUTH_SECRET`. It hashes one-time codes and session tokens.
Changing it later signs everybody out, which is also how you revoke every
session at once.

### 4. Add all five to your host and redeploy

`FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT`, `RESEND_API_KEY`,
`EMAIL_FROM`, `AUTH_SECRET`.


Then check:

```
https://scraphub.vercel.app/api/health
```

`providers.accounts.mode` should read `server`. Add `?probe=1` and the database
is contacted as well, so a missing schema shows up as a specific error rather
than a mysterious failure.

### Making the first administrator

Self-service sign-up can never create one. Sign in normally with your email,
then in the Firebase console open **Firestore Database -> `app_users` -> the
document with your address** and change `role` to `admin`. Sign out and back in.

### How it works

- A code is six digits from a cryptographic source, valid for ten minutes and
  usable once. Only its hash is stored, so the database never holds a live code.
- Five wrong attempts burn the code. Three codes per address per fifteen
  minutes, plus a per-connection cap.
- A new code supersedes any outstanding one.
- Sessions are server-side rows keyed by the hash of the token. The token
  itself lives only in an httpOnly cookie, so page scripts cannot read it.
- Signing out deletes the row, not just the cookie, so a copied cookie dies too.
- The cookie is `Secure; SameSite=None` so it works when the front end sits on
  a different origin to the API. That requires `ALLOWED_ORIGINS` to name your
  front end exactly — a wildcard is refused by browsers alongside credentials.
- If the email cannot be sent, the code is invalidated rather than left usable.

---

## Still required before real money moves

Payments are **wired but not finishable** as things stand:

- `api/billing/create-order.js` creates a real Razorpay order once
  `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are set.
- `api/billing/webhook.js` verifies Razorpay's signature correctly.
- **But there is nowhere to record the result.** Subscription state lives in
  each browser, which a webhook cannot reach, so a verified payment is logged
  and acknowledged without activating anything.

Firestore is now that somewhere, but the wiring is not written. To finish it:

1. Add a `subscriptions` collection to `api/_lib/db.js`, keyed by vendor id,
   and implement `persistSubscription()` in `api/billing/webhook.js`.
2. Make it idempotent on the Razorpay event id — webhooks are retried, and a
   retry must not extend a plan twice. Keeping the event id in the document and
   writing with a `currentDocument` precondition is the cheap way to do it.
3. Change `Subscriptions.forVendor()` in `js/subscriptions.js` to read it
   through the API instead of `localStorage`.

Until then the app keeps paid plans in `pending_payment`, grants no paid
entitlements, and says so on the billing page.

Accounts already use Firestore. The client side of that — `js/auth.js` — still
runs on `LocalAuthProvider`, so sign-in happens per browser even though the
backend is live; `RemoteAuthProvider` in the same file is where that gets
connected.

---

## Security checklist

- [ ] `.env*` is git-ignored (`.env.example` excepted) — already set up
- [ ] Keys are set as host environment variables, never in the repo
- [ ] `ALLOWED_ORIGINS` is set in production
- [ ] The default admin password `ScrapAdmin!2026` has been changed
- [ ] Rate limits reviewed — the in-memory limiter is best effort only, see
      `api/_lib/ratelimit.js`
