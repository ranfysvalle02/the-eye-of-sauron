# m-stash feedback: notes from integrating The Eye of Sauron

**From:** The Eye of Sauron (`ranfysvalle02/the-eye-of-sauron`). This is a Flask and vanilla-JS app that uses m-stash for sign-up, login, per-user workspaces and daily usage quotas.
**Date:** 2026-12-03
**Basis:** A production outage, the code fix (commit `a94d94f`), and direct probes of `https://m-stash.com` using throwaway demo accounts. Every behavior marked *Observed* below was reproduced against the live API on 2026-12-03.

---

## TL;DR: the top 8, in priority order

| # | Problem | Fix we'd like | Effort |
|---|---------|---------------|--------|
| 1 | An invalid resource **type** (for example `sauron_config`) returns `404 {"error":"Resource not found"}`, even on **create**. | Return `400` with `code: "invalid_type"` and the rule. Validate on the client too. | S |
| 2 | The type naming rule isn't documented anywhere. The integration doc gives the regex for usernames but not for types. | Document the exact regex for type, slug, title, field names and limits. | S |
| 3 | Several things in the integration doc disagree with the API: `visibility` is documented as defaulting to `private` but is required; `update` is really a full replace; `save`/`merge` aren't mentioned; response shapes aren't shown. | Generate the doc from the same source as `mstash.d.ts`, and test it in CI. | M |
| 4 | Error bodies almost never include a machine-readable `code`. Several unrelated failures share the same `404` text. | Every error gets a stable `code`, plus `requestId` and an optional `field`. | M |
| 5 | An invalid or expired token returns **403**, but the doc says "On 401, call `logout()`". | Return 401 for every authentication failure; keep 403 for authorization and origin problems. | S |
| 6 | Third-party backends have no supported way to verify a user token. We list a dummy type and treat a 404 as "valid". | Add `GET /v1/auth/session` (whoami) and/or a JWKS endpoint. | M |
| 7 | Common app patterns (upserting a counter, capped quotas, records that expire) need multiple round trips that can race. | Add `increment(..., { upsert, initial, max })` and TTL / `expiresAt`. | M |
| 8 | `mstash-embed.js` comes from an unversioned URL with no SRI hash, so server changes reach every app silently. | Publish versioned, immutable client URLs with SRI hashes, a changelog and deprecation headers. | M |

---

## 1. What happened (the incident)

**Symptom (browser console):**

```
GET  /v1/me/resources/sauron_config/workspace     404
GET  /v1/me/resources/sauron_usage/day-2026-12-03 404
POST /v1/me/resources/sauron_config               404
Could not load your workspace: MStashError: Resource not found
```

**What the app did:** It read the user's workspace record. A 404 means "first run", so the app then created a starter workspace. **The create also returned 404 "Resource not found."** No user could load or save a workspace. The app was effectively down for everyone.

**Root cause:** m-stash rejects resource types containing `_`, but it reports this as "Resource not found" instead of as a validation error. Changing `sauron_config` to `sauron-config` fixed it right away.

**Why it was hard to diagnose:**

1. A 404 on a **create** makes no sense in REST terms. Nobody looks for a naming rule when the server says the thing they're creating doesn't exist.
2. The same 404 body is also the **normal, expected** answer for "record doesn't exist yet". Apps are written to treat that 404 as fine, so the real failure was hidden behind an expected one.
3. The rule isn't in the integration doc, the `.d.ts` file, or the client. The doc does give exact rules for usernames and passwords, which makes it reasonable to assume types have no rules.
4. The integration doc's own example uses `"notes"`, which happens to be valid, so copying the example never shows the problem.
5. Our own server's token check (`GET /v1/me/resources/sauron_auth_probe`) had been getting 404s from this same rule for a while. An earlier commit (`bd52896`) "fixed" that by accepting 404 as proof of a valid token. Because the error was ambiguous, a misdiagnosis got baked into our code.

**A second bug was hiding behind the first.** The client returns `{ data: <record> }`, and the record keeps its own fields under `record.data`. We read `res.data.patterns` instead of `res.data.data.patterns`. Once the type name was fixed, every saved workspace would have failed validation ("missing Watchers"). The `.d.ts` types are correct here, but the integration doc, which is the file people actually paste into AI assistants, never shows what `get()` returns.

**Cost:** The app was down for all users, debugging took about an hour, and we found two related latent bugs (the token probe and the response shape) along the way.

---

## 2. Errors and validation

### 2.1 Invalid resource types should be a 400, not a 404 (P0)

*Observed:*

| Call | Status | Body |
|------|--------|------|
| `me.create("sauron_config", …)` | 404 | `{"error":"Resource not found"}` |
| `me.create("ab", …)` (2 chars) | 404 | `{"error":"Resource not found"}` |
| `me.create("a.b", …)` | 404 | `{"error":"Resource not found"}` |
| `me.create("a"×80, …)` | 404 | `{"error":"Resource not found"}` |
| `me.list("sauron_config")` | 404 | `{"error":"Resource not found"}` |
| `me.get("notes", "missing-slug")` | 404 | `{"error":"Resource not found"}` ← same as above |
| `GET /v1/me` | 404 | `{"error":"API route not found"}` ← at least this one is distinct |

Compare an invalid **record slug**, which gets a good error:
`400 {"error":"resource slug must contain 3-64 lowercase letters, numbers, or hyphens"}`. The validator already exists. Run it on the type segment too.

**Recommendation:**

```json
HTTP/1.1 400 Bad Request
{
  "error": "Resource type \"sauron_config\" is invalid. Types must be 3-64 lowercase letters, numbers, or hyphens (e.g. \"sauron-config\").",
  "code": "invalid_type",
  "field": "type",
  "value": "sauron_config",
  "rule": "^[a-z0-9]+(?:-[a-z0-9]+)*$",
  "requestId": "6b110dfb1ed2a5662dd068b7",
  "docs": "https://m-stash.com/docs/errors#invalid_type"
}
```

Also check the type **in the client** (`mstash.js` / `mstash-embed.js`) before sending the request, and throw a synchronous `MStashError(0, { code: "invalid_type", … })`. That turns a production outage into a developer-time error and costs nothing at runtime.

### 2.2 Silent normalization is a hazard

*Observed:* `me.create("Notes", …)` succeeded and stored `type: "notes"`. Uppercase types are silently lowercased, while underscores are rejected (as a 404). This is inconsistent:

- Pick one policy: **reject** anything outside the canonical form (preferred), or normalize everything and say so in the response.
- Silent lowercasing means `get("Notes")` and `get("notes")` hit the same record. That's surprising, and it may collide with app code that treats types as case-sensitive keys.
- If m-stash keeps normalizing, include `"normalizedFrom": "Notes"` in the response, or a `Warning` header.

### 2.3 Validation order hides the real error

*Observed:* Sending `me.create("Notes", { slug: "abc", title: "a" })` without `visibility` returned `400 visibility must be …`. The type problem only shows up after the body is fixed. Developers end up fixing one error at a time.

**Recommendation:** Validate path parameters (type, slug) before the body, and return **all** validation errors at once:

```json
{ "code": "validation_failed", "errors": [
  { "field": "type", "code": "invalid_type", "message": "…" },
  { "field": "visibility", "code": "required", "message": "…" }
]}
```

### 2.4 Stable error codes everywhere (P1)

*Observed:* Only `email_taken` (signup 409) and the client-side `network_error` / `streaming_unsupported` have a `code`. Everything else is free text, so apps end up matching on English strings.

Codes we'd like (non-exhaustive):

| Code | Status | Example |
|------|--------|---------|
| `invalid_type` | 400 | `sauron_config` |
| `invalid_slug` | 400 | `a_b` |
| `validation_failed` | 400 | multiple field errors |
| `record_not_found` | 404 | valid type, missing slug |
| `route_not_found` | 404 | `/v1/nope` |
| `record_exists` | 409 | duplicate create |
| `field_not_numeric` | 409/422 | `increment` on a string |
| `token_missing` | 401 | no `Authorization` header |
| `token_invalid` / `token_expired` | 401 | bad or expired JWT |
| `origin_not_allowed` | 403 | origin not in the allowlist |
| `forbidden` | 403 | non-admin writing `shared` |
| `payload_too_large` | 413 | over 1 MB |
| `rate_limited` | 429 | include `Retry-After` |

Publish the table, add it to `mstash.d.ts` as a string-literal union (`MStashErrorCode`), and promise that codes never change meaning.

### 2.5 Put `requestId` in error bodies and on `MStashError`

*Observed:* Responses do include `x-request-id`, which is great. But the body doesn't carry it, and `MStashError` doesn't expose it, so app developers never see it. Add `err.requestId` so bug reports to m-stash can reference the exact request.

---

## 3. The integration doc and the actual API

The integration doc (the "paste this into your AI assistant" file) is the **main** source of truth for many integrators, and for every AI-generated integration. Today it disagrees with the API in ways that cause bugs:

| Topic | Integration doc says | Actual behavior / `.d.ts` | Effect on us |
|-------|---------------------|---------------------------|--------------|
| `visibility` | "`private` (owner only, **default**)" | **Required.** Leaving it out gives `400 visibility must be private, authenticated, or public` | Code that trusts the doc fails on create |
| `update` | "`.update(type, slug, record)`" | **Full replace.** `title` and `visibility` are required, and `data` is cleared if omitted | Partial updates fail or silently wipe `data` (we confirmed `data` disappears) |
| Upsert | Not mentioned | `save(type, slug, record)` is an atomic upsert (`PUT ?upsert=1`) | We wrote racy get → 404 → create → 409 → get code by hand |
| Field ops | Only `increment` is listed | `merge`, `unset`, `toggle`, `addToSet`, `pull`, `push` all exist | Apps fall back to read-modify-write, which the doc itself forbids for counters |
| Response shape | Only `const { data } = await stash.me.list(...)` is shown | `get`/`create`/`update`/`increment` return `{ data: Resource }`, and the fields are in `Resource.data` | We read the wrong level, so hydration always failed (§1) |
| Type naming | Not mentioned | 3-64 chars, `[a-z0-9]` with `-` separators (inferred) | The outage |
| Slug naming | "unique-per-type" | 3-64 lowercase letters, digits or hyphens | `"a"`, `"c1"` and `"a_b"` are rejected |
| Title | "Human title" | Required, non-empty, at most 200 chars | — |
| `list` limit | `{ limit, cursor }` | 1-100. Default page size is 20 | — |
| Body size | Not mentioned | 1 MB maximum (413) | Workspaces with many sources could hit it |
| Auth errors | "On 401, call `logout()`" | Invalid or expired token returns **403** `Invalid or expired token` | See §5.1 |
| Token lifetime | Not mentioned | `exp - iat` = 7 days. No refresh | — |
| `increment` | "Use `increment` for counters" | Creates a missing field (good). Accepts floats. 409 on non-numeric. **404 if the record doesn't exist** | The usage counter needs a create-then-retry dance |

**Recommendations:**

1. **Generate the integration doc** from the same schema or OpenAPI spec that produces `mstash.d.ts` and the server validators, so they can't drift apart.
2. Add a **"Limits and naming rules" table** near the top with exact regexes and numbers. AI assistants follow explicit rules reliably and guess badly without them.
3. Show **one complete request/response pair per method**, especially `get` and `create`, with the nested `data.data` visible.
4. Lead with the **safe primitives**: `save` for upserts, `merge` for partial updates, `increment` for counters. Present `create`/`update` as the low-level options.
5. Add a **"Common mistakes" section**: underscores in types, short slugs, leaving out `visibility`, treating `update` as a partial update, reading `res.data` as fields.
6. **Run the doc's code blocks in CI** against a staging app, so any example that stops working breaks the build.

---

## 4. Data API ergonomics

### 4.1 The `{ data: { data } }` nesting

`res.data.data.patterns` is easy to misread, and people did. Options, from least to most disruptive:

- **Docs:** show the shape in every example (see §3).
- **Client helpers:** add `stash.me.getData(type, slug)`, which returns the record's `data` or `null` when missing, or add an `{ unwrap: true }` option.
- **Next API version:** rename the record's user payload to `fields` or `value`, so the envelope's `data` and the payload never share a name.

### 4.2 An expected "missing" read shouldn't look like an error

Reading a record that doesn't exist yet is a normal first-run case. Today it:

- throws `MStashError`, so every app writes `try { … } catch (e) { if (e.status !== 404) throw e }`, and
- **logs a red `404` in the browser console**, which no JavaScript can suppress. Our user saw three red 404s and reasonably concluded "something is broken". Two of those three were expected.

**Recommendation:** Add `me.find(type, slug)` (or `get(type, slug, { allowMissing: true })`). It would hit an endpoint that returns `200 { data: null }` for a missing record, so the console stays clean and the code needs no `try/catch`.

### 4.3 Upsert on increment, with an initial value and a cap

Per-user daily quotas are a very common BaaS pattern. Today they need:

```
increment → 404 → create (may 409 if another tab won) → increment again
```

and the limit can only be checked **after** incrementing, on the client, where users can tamper with it.

**Recommendation:**

```js
await stash.me.increment("sauron-usage", "day-2026-12-03", "scans", 1, {
  upsert: { title: "Usage", visibility: "private", data: { scans: 0 } },
  max: 50,          // server refuses (409 code: "limit_reached") if result would exceed
});
```

A server-enforced `max` (or `min` for decrements) turns quota enforcement into a single atomic, tamper-proof operation. Today it needs a separate backend, which we had to build in Flask with a MongoDB `$inc`.

### 4.4 TTL / expiring records

Daily usage records (`day-YYYY-MM-DD`) pile up forever. Support `expiresAt` (or `ttlSeconds`) on create/save so the server deletes them. This is also useful for drafts, invites, rate-limit buckets and caches.

### 4.5 Optimistic concurrency

Our app runs in several tabs (we built leader election for this). Two tabs that save the workspace at the same time silently overwrite each other. Support a revision check:

- Return `revision` (or `ETag`) on every record.
- Accept `update(type, slug, record, { ifRevision })` / `If-Match`, and respond with `412 code: "revision_conflict"` when the record has changed.

### 4.6 Schemas per type (optional, opt-in)

Let the app owner register a JSON Schema per type in the console, for example "`sauron-config.data.patterns` is an array of at most 10 `{label, pattern}` objects". m-stash would then enforce the shape and size of `data` on the server. That moves per-user limits (max watchers, max sources) out of client JavaScript, where users can bypass them, and catches bad writes early.

### 4.7 Smaller items

- Document whether `increment` accepts floats (*Observed:* it does, `0.5` → `1.5`), negative values, and how big the numbers can get.
- `increment` on a non-numeric field returns `409`. `422` is more conventional, but a stable `code` matters more than the status.
- Allow `list` to filter by slug prefix (for example, all `day-2026-12-*` usage records) if it doesn't already. If it does, document it in the integration doc.

---

## 5. Authentication and sessions

### 5.1 401 vs 403 (P1)

*Observed:*

| Request | Status | Body |
|---------|--------|------|
| No `Authorization` header | 401 | `Missing or invalid Authorization header` |
| `Authorization: Bearer garbage…` | **403** | `Invalid or expired token` |
| Valid token, origin not allowed | 403 | `Origin … is not allowed …` |
| Non-admin writing `shared` | 403 | `Only administrators can write shared resources` |

The doc tells apps to log out on 401. But an **expired** token, the most common case in practice, returns 403, and so do two unrelated authorization failures. If an app follows the doc exactly, a user with an expired session sees a generic error toast and is never sent back to the login screen.

**Recommendation:** Return `401` with `code: "token_expired"` / `"token_invalid"` for every authentication failure, and keep `403` for "authenticated but not allowed". Also have the client fire an `onAuthError` / `subscribe` event automatically, so apps don't each need their own 401 handling.

### 5.2 A supported way for backends to verify tokens (P1)

Our Flask backend has to confirm that a browser-supplied token is real before doing costly AI or network work. No endpoint exists for this (*Observed:* `/v1/me`, `/v1/auth/me` and `/v1/session` all return `404 API route not found`, and `/.well-known/jwks.json` returns 404). So we list a dummy resource type and read the status code. That's how the ambiguous 404 got into our auth path.

**Recommendation (any of these):**

- `GET /v1/auth/session` → `200 { user: { id, username }, appId, expiresAt }` or `401`.
- Publish a **JWKS** (`/.well-known/jwks.json`) and document the claims (`sub`, `appId`, `aud`, `exp`), so backends can verify tokens offline without a round trip.
- Provide a small server SDK helper, `verifyToken(token, { app })`, for Node and Python.

### 5.3 Token lifecycle

- **Refresh:** tokens last 7 days and can't be refreshed, so users are logged out every week. Add refresh tokens or sliding sessions.
- **Revocation:** `logout()` "forgets the token locally". The JWT stays valid until it expires. Tokens already carry a `jti`, so add `POST /v1/auth/logout` for server-side revocation and a "sign out everywhere" option.
- **Expiry event:** the client already decodes the token, so have it call `subscribe` listeners with `null` when `exp` passes, rather than waiting for a failed request.

### 5.4 Personal data in the token

The JWT includes `email`. It's stored in `sessionStorage` or `localStorage` and sent to every third-party backend that verifies tokens. Consider leaving `email` out of the token (`sub` is enough) and exposing it through the session endpoint instead.

### 5.5 Missing account features

From what we can see in `mstash.d.ts`, there's no client API for:

- password reset / forgot password,
- email verification,
- changing email, username or password,
- **deleting an account** (a hard requirement under GDPR and CCPA, and in the app stores' account-deletion rules).

Every real app needs these. Without them, apps either build their own or quietly go without.

---

## 6. Developer experience

### 6.1 Local development and allowed origins

*Observed:* `http://localhost:{3000,5000,5001,8000,8080}` and `http://127.0.0.1:5000` all get `403 Origin … is not allowed`. The error message is excellent and names the fix. But every developer has to edit the console before anything works locally, and when a team member uses a different port, it breaks again.

**Recommendations:**

- Allow `http://localhost:*` and `http://127.0.0.1:*` automatically for **test-mode keys** (see §6.2), never for live keys.
- Support wildcard patterns (`https://*.myapp.com`, `http://localhost:*`) in the allowlist.
- Show "recently rejected origins" in the console with a one-click **Allow** button.

### 6.2 Test mode and sandbox data

While debugging, we created several `demo-*@example.com` accounts on the **production** app, because nothing else was available. Suggestions:

- **Test vs live keys** (`pk_test_…` / `pk_live_…`, as Stripe does), with separate data, plus localhost allowed and relaxed rate limits in test.
- A console view that lists recent sign-ups, with **bulk delete** for test accounts.
- An `email` convention such as `*@test.m-stash.com` that is always treated as test data and cleaned up automatically.

### 6.3 Console observability

Let app owners see, per app:

- error counts by `code`, endpoint and type over the last 24 hours. "Errors: 1,240 × `invalid_type` on `sauron_config`" would have diagnosed this outage at a glance,
- a request log searchable by `requestId`,
- quota or rate-limit usage.

### 6.4 Rate-limit transparency

*Observed:* No `RateLimit-*` / `X-RateLimit-*` headers on responses. If limits exist, return the standard `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and `Retry-After` headers, and document the limits.

---

## 7. Security and abuse resistance

These aren't vulnerabilities we found. They're defaults worth a second look.

1. **Allowed origins only apply in browsers.** The same requests work from Node or curl when no `Origin` header is sent (we relied on this to debug). That's normal for CORS, but the doc's wording ("requests fail with 403") could give integrators a false sense of security. Say explicitly that the origin allowlist **doesn't** stop non-browser clients, and that the publishable key is public.
2. **Sign-up abuse.** Accounts can be created programmatically with any unverified `@example.com` address and no CAPTCHA or proof-of-work. Offer per-app options: require email verification, CAPTCHA (Turnstile or hCaptcha), per-IP sign-up limits, and blocking disposable domains.
3. **Client-side limits.** Because `me.*` writes have no server-side schema or caps (§4.3, §4.6), any per-user limit an app sets ("max 10 watchers") can be bypassed from devtools. Schemas or capped increments would let apps enforce limits without running their own backend.
4. **Supply chain.** See §8.2. A script loaded from an unpinned CDN URL with no integrity hash runs with full access to every integrating page.

---

## 8. Future-proofing

### 8.1 API versioning and change management

We can't tell whether the type naming rule always existed or was added after our app shipped. Either way, integrators had no signal. Recommendations:

- A public **changelog** (RSS/JSON) with a "breaking" label, plus an email to app owners before any breaking change.
- **Deprecation headers** (`Deprecation`, `Sunset`, `Link: rel="deprecation"`) on behavior that is going away, and a console warning when an app is still using it.
- If new validation rules are introduced, roll them out **warn-first**: accept the request, but return a `Warning` header and record it in console metrics. Only reject after an announced date.
- Let apps pin an API version (`X-M-Stash-Version: 2026-12-01`, Stripe-style), so server changes don't silently alter how existing apps behave.

### 8.2 Client distribution

*Observed:* `/mstash-embed.js` is served with `Cache-Control: public, max-age=300`, no `ETag`, and no versioned path. Every integrating site runs whatever was deployed within the last five minutes.

- Publish **immutable, versioned** URLs (`/v1.4.2/mstash-embed.js`), plus a moving `/v1/` alias for people who want automatic updates.
- Publish **SRI hashes** for each version, and show `integrity="sha384-…" crossorigin="anonymous"` in the integration snippet.
- Publish the client to **npm** with semver, so bundler users get lockfiles, Dependabot and changelogs.
- Embed the client version in a request header (`X-M-Stash-Client: js/1.4.2`), so the server can spot and warn outdated clients.

### 8.3 An OpenAPI spec as the single source of truth

A public OpenAPI 3.1 spec would let m-stash generate:

- the TypeScript types (already well done, but hand-maintained or generated separately),
- the integration doc's reference tables (§3),
- server-side validators, so the rules can't drift from the docs,
- clients for Python, Go and Swift (our backend is Python and calls the REST API by hand),
- contract tests that run every documented example against staging.

### 8.4 Design for AI-generated integrations

The integration doc is explicitly meant to be pasted into AI assistants, which is smart, and it's probably how most integrations get written. AI-written code copies examples faithfully and fills gaps with plausible guesses (for example, `snake_case` type names, which are the norm in most databases). To make that path reliable:

- Put **every constraint** in the doc as an exact regex or number. An assistant will follow "types match `^[a-z0-9]+(-[a-z0-9]+)*$`". It can't follow a rule it was never told.
- Make the examples cover the **edge cases** (first-run 404, upsert, response nesting), not just the happy path.
- Make failures **self-explaining**. An error that says what's wrong and how to fix it (§2.1) can be fixed by an AI agent from the console output alone. "Resource not found" can't.
- Consider a `/llms.txt` or `/docs/llm.md` that is versioned together with the API.

---

## 9. What already works well

To be fair, many things were pleasant:

- Getting started is very quick: one script tag and a publishable key.
- The **origin-not-allowed error** is a model error message. It says what failed, why, and where to fix it.
- The **`network_error` hint** for CORS or unreachable hosts in the client is thoughtful.
- `credentials: "omit"` and keeping `sk_` keys out of browser storage are good security defaults.
- `subscribe()` fits React's `useSyncExternalStore` and Vue's cleanup cleanly.
- `increment` is atomic and creates missing fields. The extra field operations (`merge`, `addToSet`, `push` with a cap) are well chosen. They just need to be in the integration doc.
- `mstash.d.ts` is detailed and accurate. It already documents `{ data: Resource }` and `save()`. It just isn't where people look first.
- Responses include `x-request-id`.
- The 409 `email_taken` sign-up error has a proper `code`. Please do that everywhere.

---

## Appendix A: reproduction

Run with Node 18+, no browser. Leaving out the `Origin` header skips the origin check. Use a throwaway account.

```js
const { createClient } = await import("https://m-stash.com/mstash.js"); // or a local copy
const s = createClient({ api: "https://m-stash.com", app: "<pk_…>" });
const id = Date.now().toString(36);
await s.signup({ email: `demo-${id}@example.com`, password: "DemoPassword-123456", username: `demo-${id}` });

const v = { title: "t", visibility: "private" };
await s.me.create("sauron-config", { slug: "workspace", ...v }); // 200
await s.me.create("sauron_config", { slug: "workspace", ...v }); // 404 "Resource not found"  ← should be 400 invalid_type
await s.me.create("Notes",         { slug: "abc", ...v });       // 200, stored as type "notes" ← silent normalization
await s.me.create("notes",         { slug: "abd", title: "t" }); // 400 visibility required    ← doc says it defaults
await s.me.increment("notes", "missing", "n", 1);                // 404                         ← no upsert option
```

```sh
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "X-M-Stash-App: <pk_…>" -H "Authorization: Bearer not-a-real-token" \
  https://m-stash.com/v1/me/resources/notes                       # 403  ← should be 401
```

## Appendix B: suggested order of work

| Phase | Items | Why first |
|-------|-------|-----------|
| **Now** (days) | §2.1 `invalid_type` 400 + client-side check; §3 limits table and response shapes in the integration doc; fix the `visibility` default wording; §5.1 401 for bad tokens | Small changes that prevent the class of outage we just had |
| **Next** (weeks) | §2.4 error codes + `requestId`; §4.2 `find`/`allowMissing`; §4.3 increment upsert/max; §5.2 session/JWKS endpoint; §8.2 versioned client + SRI | Removes the race-prone and ambiguous patterns integrators are forced into today |
| **Later** (quarter) | §4.4 TTL; §4.5 revisions; §4.6 schemas; §5.3 refresh/revocation; §5.5 account lifecycle; §6.2 test mode; §8.1 version pinning; §8.3 OpenAPI | Platform maturity, compliance, and safe evolution of the API |
