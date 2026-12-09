# Storage — Cloud Firestore

There is no schema file to run. Firestore creates a collection the first time
something is written to it, so the only setup is creating the database and a
key for the server to use.

Until an earlier version of this app, storage was Postgres on Supabase and this
folder held a `schema.sql`. Nothing of that remains in the code.

## What the server stores

Three collections, and the **document id is chosen deliberately in each** so
that every lookup on a hot path is a single document read. Firestore charges per
document read, and any query that combines a filter with an ordering needs a
composite index created by hand — easy to get away with in development and a
production outage waiting to happen. Nothing here needs an index you have to
create.

| Collection | Document id | Fields | Read by |
|---|---|---|---|
| `app_users` | the normalised email | `id`, `email`, `name`, `role`, `phone`, `locality`, `pin`, `status`, `created_at`, `last_seen` | one read per sign-in |
| `otp_codes` | `email\|purpose` | `code_hash`, `expires_at`, `attempts`, `consumed_at`, `created_at`, `recent[]` | one read per code check |
| `sessions` | the SHA-256 HMAC of the session token | `token_hash`, `user_id`, `user_agent`, `ip`, `created_at`, `expires_at` | one read per request that needs a signed-in user |

Keying `app_users` by the email also makes the address unique for free: a
second account on the same address fails at the database, not at a check that
could be raced.

Two single-field queries remain — a user by their internal `id`, and a user's
sessions when signing out everywhere. Firestore indexes single fields
automatically.

`otp_codes` holds **one document per address and purpose**. Only the newest
code is ever valid, so issuing a new one overwrites the old, which is also what
makes a new code supersede an outstanding one. `recent[]` keeps the last ten
request timestamps; rate limiting counts those, and they survive the code being
used, so asking for a code and then using it does not reset the limit.

No live code is ever stored. `code_hash` is an HMAC of the six digits, so the
database cannot be read to sign in as somebody.

## Creating it

1. **Create a Firebase project** — [console.firebase.google.com](https://console.firebase.google.com)
   → *Add project*. Google Analytics can be turned off.
2. **Create the database** — *Build → Firestore Database → Create database*.
   Pick **Native mode** (not Datastore mode) and a region near your users;
   `asia-south1` (Mumbai) for India. The region cannot be changed later.
3. **Start in production mode.** The security rules it creates deny all client
   access, which is correct: nothing in this app talks to Firestore from the
   browser. Only the server does, with a service account.
4. **Create a service account key** — *Project settings → Service accounts →
   Generate new private key*. A JSON file downloads. It is the only copy.
5. Turn that JSON into one line for an environment variable:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\Downloads\your-key.json"))
   ```

   The output goes in `FIREBASE_SERVICE_ACCOUNT`, and the project id in
   `FIREBASE_PROJECT_ID`. Raw JSON works too — the adapter accepts either — but
   base64 survives a dashboard paste box intact.

> The service account bypasses security rules by design, exactly as Supabase's
> service role key did. It is read on the server and nowhere else. Never put it
> in client code or in a variable your host exposes to the browser.

Then delete the downloaded JSON file.

## Checking it

```
https://your-deployment/api/health?probe=1
```

`providers.accounts.database` reports whether the key parses, which project it
names, and — with `?probe=1` — whether Firestore actually answers.

## The first administrator

Sign-up can never create one; the role is not self-service. Sign in normally
with your email, then in the Firebase console open **Firestore Database →
`app_users` → the document with your address** and change `role` to `admin`.
Sign out and back in.

## Security rules

Leave them denying everything:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if false; }
  }
}
```

This locks out browsers, not the server: a service account is not subject to
rules. If you later add a feature that reads Firestore from the client, these
rules are what must be written carefully — not loosened.

## Cost

Firestore's free allowance is 50,000 document reads, 20,000 writes and 1 GiB
stored per day, and it does not pause a project for being idle. One sign-in is
about two reads and two writes; one request from a signed-in user is one read.
There is no realistic way for this app's authentication to reach the free
allowance on its own. Watch it if you later put list views or feeds in
Firestore, since those read a document per row.

## Testing without a project

`node test/run.js` runs the whole storage layer and the sign-in flow against
local stand-ins for Google and Firestore. No project, no key and no network.
