# Michael Router — security notes

Scope: the platform layer (authentication, limiter, store, key storage, events, logging, control
routes), the proxy (forwarding to the providers, streaming, usage recording), the deployment
tooling in `scripts/` (§9) and the PostgreSQL store as a trust boundary (§10). In the live setup
(`DEPLOY.md`), a Cloudflare Worker (`src/worker.js`) serves `/v1/*`, `/control/*` and `public/`,
while Vercel serves its own copy of `public/`, forwards `/v1/*` and `/control/*` to the
Worker, and returns 404 for `/api/*` (`api/router.js` is excluded by `.vercelignore` and is not
deployed on Vercel). The settled
interfaces are in `DESIGN.md`; this file explains the security reasoning behind them and what the
implementation does and does not protect against.

## 1. Threat model

Assets, in order of value:

1. **Provider API keys** (Anthropic, Gemini, OpenRouter, OpenAI and the included provider). They spend the deployment owner's money.
2. **The user password.** Friends can send chat requests through the configured keys. Only the separate admin password grants control access.
3. **Usage and event data** (models used, token counts, costs, client IPs of failed logins).

Adversaries considered:

| Adversary | Capability | Mitigation |
|-----------|------------|------------|
| Internet scanner / password guesser | sends arbitrary requests to the public URL | bearer password verified with scrypt; per-source slowdown and blocking shared across instances (§3); route table not enumerable without the password |
| Concurrent guesser | many parallel requests from one source, spread over instances | inflight cap per source in the shared store; evaluations bounded (§3.3) |
| Distributed guesser | many source IPs | each source gets its own budget (known limitation, §8) — the password must be long and random |
| Log / store reader | read access to Cloudflare Worker or Vercel logs, or the PostgreSQL database | no secrets in logs; provider keys stored only as AES-256-GCM ciphertext under a key derived from `ROUTER_SECRET`; source ids are keyed HMACs (§10) |
| Browser-based attacker | tricks the owner's browser into sending requests | no CORS headers; the credential is a bearer header a browser never attaches automatically; strict CSP and `frame-ancestors 'none'` on the static page |

Out of scope: compromise of the Cloudflare account or the Worker's secrets (they contain the
password hash or password, `ROUTER_SECRET`, `ROUTER_FORWARD_SECRET`, the env provider keys and the
database URL), compromise of the Vercel account or its environment variables (which hold
`ROUTER_FORWARD_SECRET` and any Vercel project variables), compromise of the database provider's
account, compromise of the owner's machine or of the CLI credentials file, and the upstream
providers themselves.

## 2. Authentication

- Credential: `Authorization: Bearer <password>` only. Any other scheme (Basic, `x-api-key`, an
  empty bearer) counts as no credential: 401 `missing_credentials`, no store call, not counted.
- `ROUTER_PASSWORD_HASH` is `scrypt$<logN>$<r>$<p>$<salt>$<hash>` (base64url, salt ≥ 16 bytes,
  hash 32–64 bytes). Accepted parameters: logN 10–17, r 1–16, p 1–4, and 128·N·r ≤ 256 MiB, so
  a hostile or mistyped hash cannot make each verification allocate unbounded memory. New hashes
  (`hashPassword`, used by `mrouter hash-password`) use logN 15, r 8, p 1 (32 MiB, tens of ms).
- Comparison uses `crypto.timingSafeEqual` on equal-length buffers.
- Exactly one trailing line ending (`\n` or `\r\n`) is removed from `ROUTER_PASSWORD_HASH` and
  `ROUTER_PASSWORD` before they are checked, so a value piped into `wrangler secret put` or
  `vercel env add` with its newline still works. Anything more (a second newline, other
  whitespace) is kept and makes a hash malformed (503 `server_misconfigured`) or becomes part of
  the password.
- `ROUTER_PASSWORD` (the password itself, at least 12 characters) is accepted instead of the hash;
  exactly one of the two may be set. The presented and configured values are each reduced to
  HMAC-SHA256(random per-instance key, value) and the 32-byte digests compared with
  `timingSafeEqual`, so neither the password's length nor a matching prefix shows in the timing.
  This skips scrypt, which only matters to someone who can read the environment (they get the
  password itself rather than a hash to crack); online guessing is bounded by the limiter either
  way. The hash remains the recommended form.
- Per-instance cache: credentials that verified correctly are remembered as
  HMAC-SHA256(random per-instance key, presented) — at most 4 entries, never the plaintext, never
  wrong credentials. Outside the Worker the cache only skips scrypt and the limiter precheck
  still runs on every request. On the Cloudflare Worker (`src/worker.js`,
  `cacheVerifiedPrecheckMs: 15_000`), a warm isolate also skips the store precheck for up to
  15 s on `/v1/*` when both the presented credential and that source (up to 64 clean sources)
  were just verified on that isolate, reusing its cached provider key records. Wrong credentials
  and `/control/*` requests never skip precheck, and any rejection or wrong password clears that
  source from the isolate's cache (§8).

## 3. Wrong-password limiter (`src/limiter.js`)

### 3.1 Source identity

`S = HMAC-SHA256(source-key, normalized IP)[0..16]` as hex, where `source-key` is
HKDF-SHA256(`ROUTER_SECRET`, info `source-id-v1`). IPv4 addresses (including IPv4-mapped IPv6)
use the full address; IPv6 uses the /64 prefix, so one subscriber's /64 is one source. Anything
unparseable shares the `unknown` bucket. Raw IPs never appear in store keys; the display form
(`203.0.113.7` or `2001:db8:1:2::/64`) is stored only inside auth events.

On the Cloudflare Worker, the client IP comes from `cf-connecting-ip`, which Cloudflare sets to
the address that connected to it. Otherwise it comes from the TCP socket (`dev/server.js`), or —
only when `TRUST_PROXY_HEADERS=1` or on the Vercel function (`VERCEL` set) — from
`x-vercel-forwarded-for`, then `x-real-ip` (`TRUST_PROXY_HEADERS` must never be set on the
Worker, where a direct caller can send both headers).

For a request that Vercel forwarded to the Worker, that is Vercel's address, shared by many
callers. So Vercel adds `ROUTER_FORWARD_SECRET` to each request it forwards
(`x-router-forward-secret`, the route in `vercel.json`), and only when that value matches does the
router take the client IP from the first `X-Forwarded-For` entry. Vercel replaces what the caller
sent in that header and Cloudflare only appends to it. A direct caller can send both headers but
not the secret, so its wrong passwords count against its own address whatever it claims. The two
values are compared as SHA-256 digests with `timingSafeEqual`. The secret is scrubbed from every
output and never sent to a provider. An unset or malformed value matches nothing: forwarded
requests then share Vercel's address.

### 3.2 Algorithm

State: one `michael_router.auth_sources` row per source `S` (DESIGN §2, §5.2): the failure count
and its window end, the wait end, the block end, the strike count and its end (7 days), and the
inflight count and its end (60 s). End times are epoch milliseconds from the router's clock; a
field counts only while its end time is later than now, so each one expires on its own. Every
step is one SQL statement that locks only that source's row (`INSERT … ON CONFLICT DO UPDATE`, or
`SELECT … FOR UPDATE` in a release), so concurrent requests for one source serialize on the row
across all instances and each sees the latest committed counts.

For every protected request that presents a credential (except a warm Worker isolate's 15 s
cache hit for an already-verified credential and clean source on `/v1/*`, §2):

1. **Precheck**, one statement and round trip: take an inflight slot (the count restarts at 1
   when its end time has passed; the end becomes now + 60 s) and return the active block end,
   wait end and failure count, the new inflight count and every provider key record. Rejections,
   in order: block active → 429 `source_blocked` (Retry-After = remaining block); wait active →
   429 `auth_backoff`; failures ≥ `AUTH_MAX_FAILURES` → 429 `source_blocked`; inflight >
   `AUTH_MAX_INFLIGHT` → 429 `auth_busy`. A rejected request releases its inflight slot in the
   background and **never evaluates the password**.
2. **Verify** with scrypt (or the verified cache).
3. **Correct** → release the inflight slot (never below 0; the row is deleted once nothing in it
   is active), continue to the route.
4. **Wrong** → one statement: `f` = (window active ? count : 0) + 1, the first failure fixing the
   window end at now + `AUTH_WINDOW_SECONDS` (a fixed window); release the inflight slot; at
   exactly `f = AUTH_MAX_FAILURES`, strikes = (active ? strikes : 0) + 1 with the end now + 7 days.
   The row lock gives each failure a distinct `f`, so exactly one request per window makes that
   transition, even in a concurrent burst; requests with `f > AUTH_MAX_FAILURES` only get 401
   (the precheck already refuses the source on `fail ≥ AUTH_MAX_FAILURES` and on the block). A
   second statement sets the wait to `min(AUTH_BACKOFF_BASE_MS · 2^(f−2), AUTH_BACKOFF_MAX_MS)`
   from `f = 2` and, on a strike, the block to `min(AUTH_BLOCK_SECONDS · 2^(strikes−1), 86400)` s,
   as end times that never shorten one already set. An auth event is recorded, the response is
   delayed by `min(wait, 1000)` ms, then 401 `invalid_credentials` (with Retry-After when a wait
   or block was set).

Defaults: 8 failures per 3600 s window, 1 h first block doubling per strike up to 24 h,
32 concurrent evaluations, backoff 250 ms doubling to 30 s.

### 3.3 The bound

A password is evaluated only after a precheck that saw no block, no wait, `fail <
AUTH_MAX_FAILURES` and an inflight count ≤ `AUTH_MAX_INFLIGHT`. So at any moment at most
`AUTH_MAX_INFLIGHT` evaluations per source are past the
precheck and not yet counted, across all instances: each precheck's inflight count comes from
one locked row, so two prechecks never see the same count. Every evaluation that started before the
failure counter reached `AUTH_MAX_FAILURES` is either among the first `AUTH_MAX_FAILURES − 1`
counted failures or was in flight at that moment. Hence, per source and window:

> wrong-password evaluations ≤ `AUTH_MAX_FAILURES + AUTH_MAX_INFLIGHT`,

after which the source is refused — including the correct password (except for up to 15 s on a
warm Worker isolate that already verified that source's valid password for `/v1/*`; §2, §8) —
until the block (and the failure window) expires. The integration test sends 200 concurrent wrong
guesses for one source
split across two server processes sharing one PostgreSQL database and asserts this bound, that every other
request got a 429, and that the correct password is then refused with `source_blocked`.

### 3.4 Fail closed

- **Store unavailable** — any store error (including a schema that is missing or older than the
  code needs), a client not acquired within 5000 ms, or statements slower than 1500 ms — → 503
  `store_unavailable`. On the precheck this happens before the password is
  evaluated (tests prove it with a verifier spy and with a wrong password that yields 503, not 401).
- **Misconfiguration** — a missing or malformed `ROUTER_PASSWORD_HASH` / `ROUTER_PASSWORD` (or
  both set, or a password shorter than 12 characters), `ROUTER_SECRET` (< 32 bytes), store
  variables, or a malformed `ROUTER_FORWARD_SECRET` (< 32 bytes), limiter tunable, provider env
  key or base-URL override — makes every protected
  route fail closed. Missing credentials return 401; configuration variable names require a verified admin credential and working limiter (unauthenticated and shared-password callers receive generic 503 messages). The static
  landing page keeps working.
- `ROUTER_STORE=memory` is refused when `NODE_ENV=production` (set in `wrangler.jsonc` for the
  Worker) or `VERCEL` is set. There is no silent fallback to the in-process store anywhere:
  without `ROUTER_STORE=memory` or a database URL the router is misconfigured (a per-process
  store would void the cross-instance bound).
- In production, provider base URLs must be `https:` and the database URL must require TLS (§10).
- Every credentialed outbound HTTP request (the providers, including key verification) is made
  with `redirect: 'manual'` and explicitly rejects any 3xx response (Cloudflare Workers does not
  support `redirect: 'error'`; rejecting 3xx explicitly ensures a redirect is never followed, so
  neither a provider key nor a prompt can be re-sent to another origin); the proxy answers 502
  `upstream_unreachable`. The store speaks only to the host in its URL: over HTTPS via
  `@neondatabase/serverless` on the Worker for Neon hosts, and over the PostgreSQL wire protocol
  with `pg` otherwise.

## 4. Provider keys at rest (`src/keys.js`)

- Effective key = store override > env var > none.
- Store record: one `michael_router.provider_keys` row per provider (`provider` = provider id,
  `record` = `{"v":1,"iv","ct","tag","updated_at"}`, base64url, and an `updated_at` column). AES-256-GCM with a fresh 96-bit IV per
  record, 128-bit tag, key = HKDF-SHA256(`ROUTER_SECRET`, info `provider-keys-v1`), and
  **AAD = provider id**, so a record moved to another provider's row fails authentication.
- A record that fails to decrypt (moved, tampered, or written under another `ROUTER_SECRET`)
  makes that provider *not configured* — it does not silently fall back to the env key the
  override was meant to replace — and records one `provider_key_undecryptable` gateway event per
  instance. Deleting the override restores the env key.
- Decrypted values are cached in memory keyed by provider + exact record (max 32 entries).
- Keys must be 8–512 printable non-space ASCII characters; error messages never echo the key.
  `PUT` never echoes the key; `GET /control/keys` returns only
  `{provider, configured, source, updated_at}` — no values, prefixes or fingerprints.
- With `verify: true`, `PUT` checks the key with the provider *before* writing it: a key the
  provider rejects (400 `key_rejected`) or that cannot be checked (502
  `key_verification_unavailable`) is not stored, so it never replaces the working key.
- Rotating `ROUTER_SECRET` orphans every stored override (they become undecryptable) and resets
  source ids; tooling never rotates it.

## 5. What is never logged or stored

Logs, events and the store keep allowlisted metadata only (codes, statuses, provider ids, routed
model names, timings, request ids, failed-login source addresses) and gateway-authored static
text. They never hold text from a request, a provider or an exception: no request bodies,
prompts, completions or request headers, no provider error messages (they can quote the prompt),
no exception messages. No response, log line, event or store value contains the password
(correct or guessed), the password hash, a provider key, `ROUTER_SECRET`, `ROUTER_FORWARD_SECRET`,
a database URL or its password. The
only place request or provider text appears is the response to the request that sent it: a
gateway or provider error message, scrubbed of secrets, goes back to that client.

The integration test (`test/integration/logging.test.js`) uses sentinel values for all of these,
the fake providers and real dev-server processes:

- one configured with `ROUTER_PASSWORD_HASH` and a task-local PostgreSQL database runs every kind
  of request —
  control routes, proxied successes and streams for all three providers, each upstream error
  class, in-stream errors, truncation, timeouts, and a fake provider that echoes the key it
  received. No sentinel may appear in its stdout, stderr, any response, the event list or a full
  dump of the router's tables (ciphertext is expected), and the echoed key must come back as
  `[redacted]`;
- one configured with `ROUTER_PASSWORD_HASH` and its own database sends a marker in the
  prompt to fake providers whose errors quote it (an HTTP error and an in-stream error for each
  provider, OpenRouter's 200-with-error body) and in client fields the gateway's own errors
  quote. The marker must reach the client and must not appear in stdout, stderr, the event list
  or the store dump;
- one configured with `ROUTER_PASSWORD` and the in-process memory store (not dumped) runs
  successes, wrong passwords, the echoing provider and the event list. No sentinel may appear in
  its stdout, stderr or any response.

- **Logs** (`src/log.js`): one JSON line per API request with only `request_id, route, method,
  status, provider, model, duration_ms, upstream_ms, store_ms, error_code, cold`; unknown and
  non-primitive fields are dropped and string values are scrubbed. `model` is logged only once
  it passed the model-name rule and routed. Unexpected exceptions log a separate line with only
  `request_id, exception` (the error name) — never the message or the stack.
- **Events** (`michael_router.events`, newest 200): `{ts, kind, code, status, upstream_status?, provider?,
  model?, message, source?, request_id}`; `source` only on auth events; `message` is a fixed
  gateway sentence chosen by `code` (`src/events.js`), never provider or request text. Recorded: wrong passwords (auth), gateway errors after successful
  authentication, undecryptable key records, and upstream errors (including errors inside a
  stream). Not recorded: requests without credentials and limiter 429s, so an unauthenticated
  flood cannot cost a store write per request or churn the list beyond the per-source failure
  budget.
- **Redaction** (`src/redact.js`) replaces text with `[redacted]`. What it replaces depends on
  where the text goes:

  | Text | Configured values | Key-shaped patterns |
  | --- | --- | --- |
  | Error messages (also inside a stream or a 200 reply), upstream codes, content type, log lines, usage labels | replaced | replaced |
  | Successful replies of `/v1/chat/completions`, `/v1/responses`, `/v1/images/generations` and the decision route, whole and streamed | replaced | **kept** |

  - Configured values: provider keys from env and store, `ROUTER_SECRET`, `ROUTER_FORWARD_SECRET`,
    the database URLs and the passwords in them, password hash or `ROUTER_PASSWORD`, their admin
    counterparts and the presented bearer value. Each is found as written and as JSON text escapes it.
  - Patterns: `sk-ant-…`, `sk-or-…`, `AIza…`, `Bearer …`, hex runs ≥ 32 and base64/base64url
    runs ≥ 40 that mix digits with upper- and lower-case letters.
  - Replies keep key-shaped text because long links, ids and sealed provider data
    (`encrypted_content`) have the same shape. Replacing them broke links in tool calls and made
    OpenAI refuse its own reasoning items.
  - In a stream, an event waits only while its trailing contiguous printable-ASCII token (capped at
    1024 characters) has not reached a delimiter (whitespace, control character or non-ASCII),
    non-empty `finish_reason`, or stream end — never by comparing partial prefixes against
    configured values, so chunk boundaries and timing cannot act as a secret-prefix oracle. Comments
    never wait. When a choice moves on to another joined field (other than tool arguments), a short
    trailing token (up to 16 characters, with any complete configured value already redacted) is
    released and remembered so it cannot hold back the rest of the reply.
  - Not covered in replies: a value cut short because the reply ended inside it, a whitespace-containing
    plaintext password split across a whitespace boundary between stream events, a value split
    between separate content parts or `logprobs` tokens, and a value the model encodes or spells
    out. The router itself puts no configured value in a prompt; the provider's key goes upstream
    only in the auth header.

## 6. HTTP surface hardening

- Protected responses carry `Cache-Control: no-store` and `x-router-request-id`; no CORS headers
  are ever sent, and preflight `OPTIONS` is just another unauthenticated request (401).
- Unknown paths and wrong methods under `/v1/` and `/control/` answer 404/405 only after
  authentication, so the route table cannot be enumerated.
- Every response — static and protected, on both the Cloudflare Worker (`src/worker.js`) and
  Vercel (`vercel.json`), as well as `dev/server.js` — carries the same security headers: strict
  CSP (`default-src 'none'`, `frame-ancestors 'none'`, no inline script or style), `nosniff`,
  `Referrer-Policy: no-referrer`, a deny-all `Permissions-Policy`, `X-Robots-Tag: noindex`.
- Control request bodies are capped at 16 KiB (413), must be a JSON object (400).

## 7. Proxy surface (`src/proxy.js`, `src/providers/*`)

- **Nothing from the client reaches a provider** except the body: the upstream request carries
  only `content-type`, the provider's auth header (the effective key, never the router password)
  and the gateway's `user-agent`. Client authorization, cookies, IP and SDK headers are dropped.
  For Claude the body is rebuilt by the adapter; for Gemini and OpenRouter it is forwarded as is.
- **Upstream error messages are scrubbed** with the same redactor (configured keys plus key-shaped
  patterns) and truncated before they reach the response, so a provider that echoes the key it
  received does not leak it. They reach only that response, never an event or a log line. Errors inside a stream are not relayed raw: the gateway
  emits one normalized, scrubbed error chunk and ends the stream.
- **A provider key failure is 502 `provider_auth_failed`, never 401**, so a 401 always means the
  router password and clients do not rotate or re-prompt for the wrong credential.
- **Bounded work per request**: bodies over 4 MiB are refused before parsing, the upstream request
  has a 295 s total timeout for explicit models. Automatic shares a 285 s budget from request
  entry across all attempts and starts no step with less than 1 s left. Error bodies are read
  up to 64 KiB, and a client disconnect aborts
  the upstream request (no tokens are spent on a response nobody reads).
- **Usage recording** stores only counters per day, provider and model (token counts, costs) —
  never content. It runs in the background and never fails the request.
- Key verification (`PUT /control/keys/:p` with `verify: true`) calls only the provider's
  model-list endpoint (no token spend), runs before the key is stored, and reports only the
  outcome and the upstream status.

## 8. Known limitations

- **Distributed attackers** each get the full per-source budget (`AUTH_MAX_FAILURES +
  AUTH_MAX_INFLIGHT` evaluations per window, then exponentially longer blocks). An attacker with
  many IPv4 addresses or many /64s scales linearly. The defense is a long random password
  (≥ 128 bits), which makes online guessing hopeless regardless of source count. There is no
  global (all-sources) limit, so the limiter cannot be used to lock the owner out from their own
  IP.
- **IP header trust**: on the Worker, the source id relies on Cloudflare setting
  `cf-connecting-ip` to the connecting address and on `TRUST_PROXY_HEADERS` remaining unset
  (setting `TRUST_PROXY_HEADERS=1` on the Worker or behind an untrusted proxy would let a caller
  choose its own source id via `x-vercel-forwarded-for` / `x-real-ip`). If served by the Vercel
  function (`VERCEL` set), it relies on Vercel setting `x-vercel-forwarded-for` / `x-real-ip`
  and not forwarding client-supplied values. Requests without a parseable address share the
  `unknown` bucket.
- **Forwarding secret**: whoever holds `ROUTER_FORWARD_SECRET` can choose the source id of requests
  sent straight to the Worker, and so guess without being slowed down or block another address. It
  opens no route: the password is still checked. Replace it as in `DEPLOY.md` W.5.
- **Per-instance verified-credential cache**: a warm instance skips scrypt for a password it
  already verified, and remembers whether it verified as the user or the admin password (so an
  admin request is not re-verified against the user hash every time). On the Worker, a warm
  isolate also skips the store precheck for up to 15 s on `/v1/*` for a source and password it
  just verified, so a source blocked through another isolate can still use a previously verified
  password on that isolate for up to 15 s (`DEPLOY.md` step 8). A credential that verifies as
  neither is never cached and is checked against both hashes and the limiter on every attempt.
  Changing `ROUTER_PASSWORD_HASH`, `ROUTER_PASSWORD`, `ROUTER_ADMIN_PASSWORD_HASH` or
  `ROUTER_ADMIN_PASSWORD` deploys a new version on the Worker immediately (`wrangler secret put`,
  `DEPLOY.md` W.4) — and requires a redeploy on Vercel — starting fresh isolates/instances with
  empty caches, so this does not extend an old password's life.
- **Strikes count blocks, not failures**: a concurrent burst (for example the owner's own
  misconfigured client) is one strike and one `AUTH_BLOCK_SECONDS` block, not an escalation to
  24 h. If the one request that reaches `f = AUTH_MAX_FAILURES` dies between its failure statement
  and the one that sets the block, the source is still refused for the rest of the failure
  window (`fail ≥ max`) and the strike is counted, but no block follows the window. A 401 with `f > AUTH_MAX_FAILURES` carries only the backoff
  Retry-After; the next request gets the exact remaining block time with its 429.
- **Inflight slots** are released in the background; an instance killed between precheck and
  release leaks a slot until the count's 60 s end time passes (each precheck extends it). A
  release never takes the count below 0, and a precheck after the end time restarts it at 1, so
  a late release (a stalled instance) cannot leave the count negative and let later requests
  exceed `AUTH_MAX_INFLIGHT`.
- **Retry-After** for a failure count at the limit without a block key is the window length (an
  upper bound); the block key's own value gives an exact remaining time.
- **Event list churn**: distributed wrong guesses can push older events out of the 200-entry list.
- **Store compromise** (the database URL, or the database provider's account) exposes usage,
  events (with failed-login source addresses) and ciphertext, but not provider keys without
  `ROUTER_SECRET`. A writer can also reset the limiter for every source or delete key overrides
  (§10).
- The dev server is for local use and tests only; the in-process memory store is refused in
  production.

## 9. Deployment tooling (`scripts/`)

The scripts that move secrets into Vercel, check a deployment and scan the repository follow the
same rules as the gateway: a secret goes from its source to the stdin of the program that needs
it, and nowhere else. The procedure that uses them is `DEPLOY.md`. The live API is deployed to
the Cloudflare Worker from a clean clone (`wrangler.jsonc`, `src/`, `public/`) with
`npx wrangler@4 deploy`, and its secrets are piped into `npx wrangler@4 secret put` (`DEPLOY.md`
W.1, W.4). A Vercel deployment uploads only the `.vercelignore` allowlist (`public/` and
`vercel.json`, excluding `api/`, `src/`, and secret-shaped names such as `.env*` or `*.hash`), so
neither `api/router.js` nor local secret files in a checkout are uploaded (`DEPLOY.md` step 5.2).

### 9.1 Key copy (`copy-keys-to-vercel.mjs`)

This script manages the Vercel project's environment variables only (`DEPLOY.md` steps 3.2 and 4);
they do not reach the Cloudflare Worker (live Worker secrets use `DEPLOY.md` W.4).

- **Explicit sources only.** A manifest names, per variable, exactly one source: a keychain item
  (`security find-generic-password … -w`), a 1Password reference (`op read`), one variable of a
  named dotenv file, stdin (at most one entry), one variable of a dotenv document on stdin
  (`stdin-env`: stdin is read once and shared by every such entry, never together with a `stdin`
  entry), or random bytes (`ROUTER_SECRET`, only if absent). Nothing is discovered or searched
  for. Unknown keys anywhere, unknown or repeated variable names (only the eight variables listed
  in `DEPLOY.md` steps 3.2 and 4 are accepted), a second `stdin` entry, `stdin` with `stdin-env`,
  and `ROUTER_PASSWORD_HASH` together with `ROUTER_PASSWORD` are refused before anything runs. So
  is a source descriptor (keychain service or account, `op://` reference, file path or variable)
  that the scrubber would change, that is, key-shaped text pasted where a name belongs; the error
  does not repeat it.
- **Pinned project.** The manifest must name the target project (`"project": {"orgId",
  "projectId"}`, Vercel id shapes only). The plan prints both ids and its digest covers them.
  Every `vercel` child runs from the repository root with `VERCEL_ORG_ID` and
  `VERCEL_PROJECT_ID` set to the pinned ids, which the Vercel CLI prefers to any
  `.vercel/project.json` link; the operator's own values are never passed on. With `--check` or
  `--yes`, a different `VERCEL_ORG_ID` or `VERCEL_PROJECT_ID` in the operator's environment, or a
  repository `.vercel/project.json` that links another project (or cannot be parsed), stops the
  run before any source is read (`STOPPED at project pin: …`, exit 3). A value that is not shaped
  like a Vercel id is not echoed.
- **Prohibited locations.** `file` sources must be absolute (`~/` is expanded) and may not lie
  under agent and tool homes (`.hermes`, `.claude`, `.codex`, `.cache` in both `$HOME` and the
  account's home directory from the user database, so a changed `$HOME` does not hide them), temp
  directories (`/tmp`, `/private`, `/var/folders`, `$TMPDIR`) or `/etc`, nor be a shell rc file.
  This is checked lexically, again after `realpath`, and by device and inode: every parent
  directory of the opened file is compared with every root, so a root reached under another
  name (an APFS firmlink such as `/System/Volumes/Data/private`, a bind mount) is refused. The
  file is opened without following a final symlink, must be a regular file with exactly one hard
  link (another link could sit under a prohibited root), and must still be the file at the
  resolved path. Dotenv parsing does no expansion and no evaluation; a variable set twice is
  refused rather than guessed.
- **No secret in argv, child environments, output or files.** Values are read from a child's
  stdout pipe, a file or stdin, kept in `Buffer`s that are zero-filled after use, and written to
  `vercel env add <NAME> production --force --sensitive` on its stdin. Every managed variable is a
  secret, so a Vercel CLI whose `env add --help` does not list `--sensitive` stops the run before
  any source is read. `onlyIfAbsent` entries (`ROUTER_SECRET`) never use `--force`: if
  `vercel env ls` missed an existing variable, Vercel refuses the add and the entry is skipped,
  so the secret is never replaced.
  Child processes get only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TERM`,
  `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `OP_ACCOUNT` (when set), plus the pinned
  `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` for `vercel`, so no unrelated credential in the
  operator's environment reaches them.
  Their output is never printed: `vercel env ls` is reduced to variable names, and a failing
  child contributes one line, scrubbed of the value and of key-shaped text (`src/redact.js`). The
  script writes no files.
- **Validated values.** One trailing newline is removed; the value must be 1–4096 printable ASCII
  bytes without whitespace, and pass the server's own check for its variable (provider key shape,
  password length, a parseable `scrypt$` hash, a `ROUTER_SECRET` of at least 32 bytes, a
  database URL the router accepts in production). A database URL must also hold a host, a user
  and a password and set `sslmode` `require` or `verify-full`; on a Neon host,
  `DATABASE_URL_POOLED` must be the `-pooler` endpoint and `DATABASE_URL` the direct one. The
  reason never names a part of the URL. The `scrypt-hash` transform uses `hashPassword` from `src/auth.js`, so the
  uploaded hash is exactly what the server verifies.
- **Fail fast, no fallback.** The first failure of any kind (missing source, a guard refusal from
  `security` or `op`, a validation failure, a `vercel` error) stops the run with
  `STOPPED at <ENV> (source <type:name>): <reason>` and exit 3; no other source is tried and no
  later entry runs. Before transferring, the script stops if the run would leave both password
  variables in the environment, and after it, it exits 0 only if every manifest name is present.
- **Reviewable.** Without `--yes` it prints the plan (the project, names and source descriptors,
  never values) with a SHA-256 digest of its canonical form, and reads nothing; `--check` reads and validates
  every source and transfers nothing.
- Limits: a value necessarily exists in the script's memory while it is checked and sent, and
  JavaScript strings made from it (for validation, hashing and scrubbing) cannot be zeroed.
  The script trusts the `vercel`, `security` and `op` executables found on `PATH`.

### 9.2 Secret scan (`scan-secrets.mjs`, `npm run scan`)

- Scans the working tree (every entry of `git ls-files -co --exclude-standard`: the path of each,
  including symlinks, gitlinks and files deleted from disk; the content of regular files and the
  target text of symlinks, never followed), every path of every commit's tree (each distinct path
  once, separately from the blob deduplication, so a renamed file's new name is scanned), every
  object reachable from any ref (`git rev-list --objects --all`: also blobs and trees that a ref
  or tag points to directly, and tags reached only through another tag), each distinct blob once
  through one `git cat-file --batch`, and every commit and tag object (message and headers).
- Pattern rules: real-shaped Anthropic keys (`sk-ant-api…`/`sk-ant-admin…` with at least 80 key
  characters) and OAuth tokens (`sk-ant-oat…`/`sk-ant-ort…`), OpenRouter (`sk-or-v1-` plus 64 hex)
  and Google (`AIza` plus 35) keys; complete `scrypt$` hashes (salt at least 16 bytes, hash at
  least 32, the server's own minimums), also with escaped (`\$`) or URL-encoded (`%24`)
  separators; PEM private-key headers; token-shaped values assigned to
  `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_TOKEN`, `VERCEL_TOKEN` or `--token` (by context, to stay
  conservative); credentials in `redis://`, `rediss://`, `postgres://` and `postgresql://` URLs
  (a password of at least 8 characters, in the user info or, for Postgres, in a `password`
  parameter; Postgres schemes in any case, with JSON-escaped slashes, or as `jdbc:postgresql://`);
  `PGPASSWORD` given a value (`PGPASSWORD=…`, a quoted value after `:` or `=`, or an unquoted
  `PGPASSWORD: …` with a digit in it; not `$NAME`, `${…}` or `%NAME%` references); libpq
  keyword/value strings that name both `host=` and `password=…` (for the Postgres rules, not
  reported: a password that is a template placeholder such as `${password}`, and credentials for
  a host under the reserved `.test` top-level domain, which never resolves: test fixtures);
  absolute home paths (`/Users/<name>`, `/home/<name>`, with or without a trailing slash, also as
  `HOME=…`, not inside URLs or longer paths). Test fixtures are fake-shaped on purpose
  (`sk-ant-fake-…`, `AIzaFAKE…` shorter than a real key), and placeholders such as
  `/Users/<name>` do not match.
- `--literals-stdin` adds exact values read from stdin, one per line (never argv, at least 8
  characters), also in base64 and base64url at each of the three byte alignments, URL-encoded
  with upper- and lowercase hex, and JSON-escaped (`\"`, `\\`, also with `\/`).
- Compressed archives (zip and its `.docx`/`.xlsx`/`.jar` kin, gzip, bzip2, xz, zstd, 7z, by magic
  bytes) cannot be searched inside; each is reported as `unscanned-archive` (its raw bytes are
  still searched). Missing objects are reported as `unscanned-missing-object` and never fetched
  (`--missing=print`, `GIT_NO_LAZY_FETCH=1`), and files over 64 MiB as `unscanned-large-file`, so
  none of them can pass as clean.
- Output is only `<location>:<path>:<line> <rule>` and a count; a file path that itself matches is
  shown as `[redacted path]`. Exit 0 clean, 1 findings, 2 usage or git error. Git runs with an
  allowlisted environment, `core.fsmonitor` disabled and replace objects ignored.
- Outside a git work tree it scans the files on disk (skipping `.git`, `node_modules` and the
  top-level `.gitignore` patterns) and says so; it never silently skips the history of a
  repository that git cannot read. Objects only reachable from reflogs are not scanned.

### 9.3 Live smoke (`live-smoke.mjs`)

- The router password comes from `MROUTER_PASSWORD`, stdin or a hidden prompt, and is sent only
  to the `--url` origin with `redirect: "error"`.
- Per call it records only provider, model, mode, HTTP status, `x-router-*` headers,
  `server-timing`, TTFB and total time, token usage, cost and cost status, `finish_reason`, the
  first 60 characters of the reply and the result; from `/control/errors` it keeps neither the
  messages nor the failed-login source addresses. Keys are only read (`GET /control/keys`).
- Before writing, it searches every string in the evidence object (before serialization can
  escape it) and the serialized JSON and markdown for the password, also base64, base64url,
  URL-, JSON- and markdown-escaped, and writes nothing if it is found (exit 4). A reply snippet
  that shares 8 or more characters with the password is dropped (recorded as `null`). Progress
  lines on stderr carry fixed labels and code-shaped results only (other error codes become
  `unrecognized_error_code`), and a line that would contain the password is withheld.
- It stops after the health check when the deployment is not usable (missing or unavailable
  store, misconfiguration, refused password, blocked source), so a refused password is never
  repeated. It sends a wrong password only with `--probe-wrong-password`, once, last: failures
  add up per source within the limiter window and end in a block (§3).
- Exit codes are distinct: 1 a check failed (evidence written), 3 not usable, 4 leak (nothing
  written), 5 unexpected error (evidence and summary may be missing).

### 9.4 Migrations (`migrate.mjs`)

- The URL comes from stdin only (a dotenv document, `--var` picks the variable, default
  `DATABASE_URL`; or one bare `postgres://` line), never from arguments, the environment or a
  file; a terminal, more than 64 KiB, a variable set twice, a missing variable and a URL the
  store would not accept are refused (exit 2), naming the variable, never a value.
- The URL alone decides where to connect and how to log in: every `PG*` variable is removed from
  the process before connecting, and a URL without a password does not fall back to `~/.pgpass`.
  Plaintext is allowed only to a loopback host or a unix socket.
- Output holds no part of the URL (host, user, database name, password, as written and
  decoded): every line goes through the redactor, and errors are reduced to a fixed description
  and the SQLSTATE.
- Planning runs in a read-only transaction and changes nothing; only `--apply` writes, under the
  migration lock (DESIGN §2). Exit 0 up to date or applied, 4 pending, 3 refused, 2 usage,
  1 unexpected or connection error.

## 10. The store (PostgreSQL)

**Trust boundary.** The database is outside the Worker (and Vercel function) and trusted with the router's state,
not with its secrets. It holds: source ids (keyed HMACs of client addresses) with their limiter
counts and end times; auth events with the display form of the failed-login source address,
for the newest 200 events only; the provider key records as AES-256-GCM ciphertext; daily usage
counts per provider and model; provider cooldown expiries and safe reason labels; and the applied migration versions. It never holds the password,
its hash, `ROUTER_SECRET`, `ROUTER_FORWARD_SECRET`, a provider key in plaintext, a prompt or a
completion. Whoever can
read the database learns usage, event metadata and failed-login addresses; whoever can write it
can reset the limiter, delete or corrupt key overrides (a corrupt record makes that provider
not configured, never a fallback) and change usage figures, but cannot decrypt keys or log in.

**Connection strings are secrets.** `DATABASE_URL_POOLED` and `DATABASE_URL` carry the database
password. For the live API, `DATABASE_URL_POOLED` lives as a Cloudflare Worker secret
(`DEPLOY.md` W.4), and both URLs stay in the operator's designated source (and, if populated for
the Vercel project, as Vercel sensitive variables, `DEPLOY.md` step 3.2); they travel on stdin
only (`DEPLOY.md` steps 3.1, 3.2 and W.4). The router scrubs both URLs and the passwords in
them, as written and percent-decoded, from every response, log line and event; a refused URL is
reported by its variable name. Store errors keep only the SQLSTATE. The secret scan reports
database URLs with credentials (§9.2).

**TLS.** In production the URL must set `sslmode` `require`, `verify-ca` or `verify-full`. On
the Cloudflare Worker, Neon hosts (`*.neon.tech`) are queried over HTTPS via
`@neondatabase/serverless`. For `pg` wire-protocol connections (the Vercel function,
`scripts/migrate.mjs`, non-Neon hosts and local dev), each accepted `sslmode` connects with
certificate and host-name verification against the system CAs (verify-full semantics, stricter
than libpq's `require`). Channel binding is on whenever TLS is, unless the URL sets
`channel_binding=disable` (so also with `prefer` or no `channel_binding` at all): pg then uses
SCRAM-SHA-256-PLUS when the server offers it, but pg does not refuse a server that offers no
binding, so `channel_binding=require` is not enforced: the verified certificate is what binds
the connection to the server. Any other `ssl*` parameter is refused, since pg would let it
override these settings.

**No `PG*` variables in the deployment.** pg fills in whatever the URL leaves out from `PG*`
environment variables (for example `PGPORT` or `PGOPTIONS`, which can change session settings),
so the deployment must not set any, and in production the router refuses a URL that leaves out
the host, the user or the password (`PGHOST`, `PGUSER`, `PGPASSWORD` or a password file would
supply them); a database integration that adds `PG*` variables or further copies of the URL is
not used (`DEPLOY.md` step 4.3). The migrate command removes them from its
own environment (§9.4).

**Least privilege.** The router runs no DDL: at request time it reads `schema_migrations` and
reads and writes its five state tables. After the migrations, the role in the deployment's URL needs
only `USAGE` on schema `michael_router` and `SELECT`, `INSERT`, `UPDATE`, `DELETE` on its tables;
the role that owns the schema and runs `migrate.mjs` belongs with the operator. For example, with
a separate runtime role:

```sql
GRANT USAGE ON SCHEMA michael_router TO <runtime role>;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA michael_router TO <runtime role>;
REVOKE INSERT, UPDATE, DELETE ON michael_router.schema_migrations FROM <runtime role>;
```

Re-run the grants after a migration adds a table. This repository does not create roles, and its
tests run the store as the owning role.

**Fail closed.** Required authentication store errors, a missing or outdated schema, a client not acquired within
5000 ms or statements slower than 1500 ms → 503 `store_unavailable` before any password is
evaluated (§3.4). Migrations never run at request time.

**Retention.** Usage rows are kept 400 days (older days are deleted as new usage is written),
events are trimmed to the newest 200 on every append, a source's limiter row is deleted once
nothing in it is active (or swept with other dead rows), and key records stay until
`mrouter keys unset`. Deleted rows can remain in the database provider's backups or
point-in-time history for as long as that provider keeps them.

## 11. Provider and credit audit — 2026-10-29

The audit uses local fake providers and invented keys only.
`test/integration/providers-security.test.js` checks the route table and its function rewrites.

| Route | Missing password | Wrong password | Repeated wrong password |
| --- | --- | --- | --- |
| `POST /v1/chat/completions` | 401 | 401 | 429 |
| `POST /v1/images/generations` | 401 | 401 | 429 |
| `GET /v1/models` | 401 | 401 | 429 |
| `GET /control/health` | 401 | 401 | 429 |
| `GET /control/keys` | 401 | 401 | 429 |
| `PUT /control/keys/:provider` | 401 | 401 | 429 |
| `DELETE /control/keys/:provider` | 401 | 401 | 429 |
| `GET /control/usage` | 401 | 401 | 429 |
| `GET /control/errors` | 401 | 401 | 429 |
| `/api/router?__route=…` for each route above | 401 | 401 | 429 |

These checks use a valid configuration and a fresh source for each route.
The repetition test sets the failure limit to one.
Missing credentials never reach a provider or key-verification request.
Unknown protected paths and wrong methods authenticate before returning 404 or 405.
No password bypass appears in these routes.
The public landing page contains no provider or account state.
If authentication cannot run, a presented credential receives only a generic 503.

### Findings and fixes

| Finding | Fix and evidence |
| --- | --- |
| Configuration errors exposed variable names before authentication | Return 401 without credentials; verify the password and limiter before naming invalid variables |
| Paid OpenRouter models and caller-selected alternatives could spend credits | Allow only `openrouter/free` or plain `vendor/model:free` (no chained modifiers or presets); reject paid routing, search, media, and server-tool fields case-insensitively; allow only `text` modality, client function tools without `:` names, and `text`/non-PDF `image_url` content parts; tests assert zero upstream calls |
| Caller provider preferences could permit paid routing | Force one free model, disable provider fallback, and cap prompt, completion, request, image and audio prices at zero |
| A provider key inside a requested model could enter usage records or reflected responses | Scrub usage labels, gateway messages, upstream codes and content type by pattern; scrub configured keys from JSON string values and keys and from stream events (§5) |
| Cross-site requests carrying a valid bearer could reach the handler | Reject foreign or null origins and `Sec-Fetch-Site: cross-site` after authentication; never grant CORS access |
| Verified-password cache used ordinary string equality | Compare cached fixed-size HMAC digests with `timingSafeEqual` |

The request guard follows [OpenRouter provider selection](https://openrouter.ai/docs/guides/routing/provider-selection#max-price), checked on 2026-10-29.
The local tests prove the outgoing guard; deployment tests must confirm upstream behavior.
They do not use real credits.

### Fallback and key handling

Each provider has one optional environment fallback key ending in `_API_KEY_2`.
The primary key remains the encrypted store override or primary environment key.
An undecryptable override stays unconfigured; fallback does not bypass that failure.
Fallback keys undergo the same shape checks and redaction as primary keys.
The copy script accepts all five fallback names through its existing scoped manifest flow.
No fallback key is sent to clients or written to usage.
Usage records only `key_slot_1_requests` or `key_slot_2_requests` for the final attempt.

Retry once for HTTP 402, Anthropic's HTTP 400 low-credit balance diagnostic, or HTTP 401/403/429 with clear billing or exhausted-credit evidence (including `insufficient_quota` in error `type`/`status` and `/v1/files` billing refusals).
The classifier accepts credit, billing, payment, balance, insufficient-quota, and exhausted, daily or monthly quota errors.
It rejects plain rate limits, ambiguous quota errors, generic authentication failures, network errors and timeouts.
The two attempts share a deadline, and the first error body remains internal.
This same-provider second-key retry never retries an event stream.
Automatic selection has the separate first-byte boundary described below.

### Existing controls checked

Password checks use scrypt or fixed-length HMAC digests with timing-safe comparison.
The shared limiter runs before each password check, including cached credentials.
Cookies never authenticate requests.
Production provider origins require HTTPS; credentialed requests refuse redirects.
Chat bodies are bounded at 4 MiB; key bodies are bounded at 16 KiB.
The reader checks both declared sizes and streamed byte counts.
Logs allow known fields only, errors redact secrets, and stored provider keys use authenticated encryption.
`test/unit/auth.test.js`, `test/unit/handler.test.js`, `test/integration/proxy.test.js` and `test/integration/logging.test.js` cover these controls.

## 12. Shared-user and owner boundary

Friends receive only the user password. They can call `/v1/*`.
Every `/control/*` path requires the separate admin password, including health details and unknown control paths.
This also applies to `/api/router?__route=control/...`.
The owner credential also works on `/v1/*`.

| Credential | `/v1/*` | `/control/*` |
| --- | --- | --- |
| Missing | 401 | 401 |
| Unknown | 401, then limited | 401, then limited |
| Shared user password | Allowed | 403 `admin_required` |
| Admin password | Allowed | Allowed |

A shared-password control refusal releases its authentication slot without adding a password failure.
Both roles share the source limiter and blocking state.
Each attempt can compare two password hashes; the limiter still bounds request attempts.
Both verifiers use timing-safe comparisons and separate caches.
A credential matching the shared password cannot become admin, even if both configured passwords are equal.
Choose different passwords to keep owner access usable.

`ROUTER_ADMIN_PASSWORD_HASH` and `ROUTER_ADMIN_PASSWORD` are mutually exclusive.
Their validation matches the user variables, including one optional trailing newline.
Missing or invalid admin settings fail closed on control routes after the shared limiter check without disabling user chat.
The response returns a generic 503 without naming environment variables.
Both admin values enter the same redactor as user credentials, for logs, errors and replies.

The CLI remains owner-only.
`mrouter login` verifies admin access before saving `admin-credentials` with mode 0600.
Control commands use that file or `MROUTER_ADMIN_PASSWORD`, never a legacy user credential.
Chat may use the shared password or owner password.
The smoke script uses separate credential sources and verifies the user receives 403 on `/control/keys`.
`test/integration/admin.test.js` checks every control route and rewrite, both roles, missing configuration and the shared limiter.
`test/cli/admin.test.js` proves command credential selection and refusal to use the shared password for control.

Login removes previous credentials before changing the saved URL.
A failed configuration write cannot pair an old owner credential with a new host.
The CLI test checks this failure path.


## 13. Included model costs and automatic response boundary

The included model table in `src/routing.js` contains `kimi-k3.1-pro` and `deepseek-v4.1-flash`.
Their legacy aliases, `morph-kimik31` and `morph-dsv41flash`, remain accepted but hidden from the catalog.
Other legacy variants return 400 before an upstream call, including suffixed variants that could bill per token.
Included models: zero marginal cost under a separate subscription plan, unmetered, still subject to the upstream provider's rate and capacity limits.
Group access being free does not make Claude or OpenAI calls free to Michael, the owner.

`automatic` changes providers only for availability, rate or exhausted-quota errors before
any response byte is written. Authentication, permission, context, invalid-request and safety
errors stop the chain, as do all successful replies and normal safety refusals.
The classifier examines all available error code, type and status signals so a general error
cannot conceal a policy refusal. The normal second-key billing retry remains inside a step;
no successful work is retried. Client disconnects do not trigger another provider call.

For a stream, even a comment, role chunk or tool delta commits the response.
An error after that byte emits the existing terminal error event and never restarts on another
provider. The router executes no tools. Tools and tool results can move to a new provider only
before commitment, and a tool call already streamed is never replayed by the router.
Clients must treat incomplete streams as failed and decide separately whether a new request is appropriate.

Provider cooldowns are shared store state containing only a provider name, expiry and safe
reason. A concurrent shorter cooldown cannot replace a longer one. Valid retry delays are
honored in full, with a 1 second minimum; absent or malformed values use 30 seconds. Extreme
values are capped only at the largest end time JavaScript Date and the store can represent.
An operator can clear a stuck cooldown by deleting that provider's row from
`michael_router.provider_cooldowns`. Explicit requests are never blocked by cooldowns.
Cooldown read and write errors fail open for automatic routing, so the cache cannot turn a
healthy upstream into a failed request. Required authentication store operations still fail closed.
A database writer can alter skip state and therefore which provider automatic selection tries;
the database remains a trusted state boundary. Responses expose only fixed model and provider
IDs and safe skip reasons, with the usual secret redaction.
