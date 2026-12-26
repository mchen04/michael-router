# Michael Router

Michael Router is a gateway with separate user and owner passwords that speaks the OpenAI Chat Completions API and
forwards each request to Claude (Anthropic Messages API), Gemini, OpenRouter, OpenAI or the included provider, chosen by the
request's `model` name. `POST /v1/images/generations` takes OpenAI Images API requests for
`gpt-image-*` and Gemini image models, and `POST /v1/interactions` makes video and music with Gemini. The live API runs on a Cloudflare Worker (`src/worker.js`, `wrangler.jsonc`),
and Vercel forwards `/v1/*` and `/control/*` to it (`vercel.json`) while both serve the static pages
in `public/`. It keeps its state (stored key overrides, usage counters, the wrong-password limiter
and recent errors) in a PostgreSQL database (schema `michael_router`), records usage and cost per
provider and model, and comes with a command-line owner-only client, `mrouter`.

Friends receive only the user password and may call `/v1/*`.
Only the separate admin password grants access to `/control/*`.
Do not share the admin password or the owner CLI configuration.

## Routing

The first matching rule wins:

| `model` | Provider |
|---------|----------|
| exactly `automatic` | Claude Opus 5.6, then GPT-6 Astra (not with tools), then the Kimi included model, only on availability, rate or quota failure |
| exactly `kimi-k3.1-pro` or `deepseek-v4.1-flash` | Included models |
| contains `/` (for example `openrouter/free`) | OpenRouter, name forwarded unchanged |
| starts with `claude-` | Claude, translated to the Anthropic Messages API |
| starts with `gemini-` | Gemini, through its OpenAI-compatible endpoint |
| starts with `gpt-` or matches `^o\d` | OpenAI Chat Completions |
| anything else | refused: 400 `model_not_routable` |

OpenRouter accepts only names ending in `:free` and `openrouter/free`.
Paid models, model fallbacks, routing overrides, presets and plugins return 400 before any upstream call.
The router also sets a zero-price provider guard.

`automatic` tries `claude-opus-5-6`, `gpt-6-astra`, then `kimi-k3.1-pro` in that order.
Requests with tools skip `gpt-6-astra`, which refuses them on Chat Completions.
It skips missing keys and shared provider cooldowns. Invalid requests, authentication errors,
context limits, safety refusals and successful replies stop the chain.
Fallback stops at the first byte written to the client, including streamed tool calls.
The router never executes tools or replays a committed stream. Explicit model names never fall back.
The answering model appears in the body, streaming chunks and `x-router-model`; `x-router-provider`
names its provider and `x-router-fallback` lists skipped automatic steps.
See [automatic semantics](docs/API.md#21-automatic-selection) for cooldowns and errors.

Included models: zero marginal cost under a separate subscription plan, unmetered, still subject to the upstream provider's rate and capacity limits.
Group access being free does not make Claude or OpenAI calls free to Michael, the owner.

Image generation accepts models starting with `gpt-image-` and Gemini image models such as `gemini-nano-banana-3`; others return 400 `model_not_routable`.
Google's image, video and music models need a Gemini key with billing.
The router caps OpenAI image responses at 4.5 MB (matching Vercel's forwarding limit), so without `output_format` it asks for jpeg at compression 80 and caps `n`.
See `docs/API.md` §3.3 and §3.4.

Each provider supports an optional fallback environment key ending in `_API_KEY_2`.
The router retries billing or exhausted-credit errors once, before sending any response bytes.
Plain rate limits do not trigger second-key retries.
Usage records count requests by key slot without storing keys.

## Requirements

- Node.js 24
- a Cloudflare account for the Worker that serves the live API (`docs/DEPLOY.md` W.1)
- a Vercel project for its copy of the static pages and the `/v1/*` and `/control/*` forwarding
  route (`docs/DEPLOY.md` step 5.2)
- PostgreSQL for the store: Neon in production, PostgreSQL 14 or later (the tests run on 18); the
  router refuses protected requests without one, and `scripts/migrate.mjs` creates its schema
  (`docs/DEPLOY.md` step 3)
- API keys for the providers you use: Anthropic, Gemini, OpenRouter, OpenAI and the included provider

## Documentation

- `docs/API.md`: the HTTP API, routing, the Claude translation, streaming, usage and cost, errors and client setup.
- `docs/CLI.md`: the `mrouter` command-line client.
- `docs/DEPLOY.md`: the deployment runbook.
- `docs/SECURITY.md`: the threat model and what the router does and does not protect against.
- `docs/DESIGN.md`: the design and interfaces.
- `docs/BENCHMARKS.md`: how latency is measured, and the results.

## Development

```sh
npm install
npm run check              # syntax-check every script and parse the JSON configs
npm test                   # all tests; fake providers and a task-local PostgreSQL, no network or real credentials
npm run test:unit          # one group: test:unit, test:integration, test:cli or test:scripts
npm run dev                # the local server; configuration from the environment (docs/API.md §10)
npm run scan               # secret scan of the working tree and the git history
```

The store tests start their own PostgreSQL server per test file on a unix socket and delete it
afterwards. They need the PostgreSQL server binaries (`initdb`, `postgres`) on `PATH`, or
`PG_BIN` set to the directory that holds them. The cluster lives in a private `mr-pg-*`
directory under the system temp directory (`TMPDIR`), and so does its socket. A long `TMPDIR`
puts the socket path over the unix socket limit (104 bytes); then set `MR_TEST_SOCKET_ROOT` to
a short directory you own (an absolute path, not under `/tmp`, `/private/tmp` or `/var/tmp`),
and the socket gets its own private `mr-pg-*` directory there. Without it those tests fail with
an error that says so. There is no fallback: nothing goes to `/tmp` unless `TMPDIR` points there.

`tools/render-landing.mjs` renders the landing page in `public/` with headless Chromium at
phone, tablet and desktop sizes in light and dark mode. It writes screenshots and a
`summary.json` of layout checks, and exits 1 on horizontal overflow, tap targets under 44 px,
console errors, failed requests or requests to other origins. playwright-core is not a
dependency of this repository: set `PLAYWRIGHT_CORE_PATH` to a directory that contains
`node_modules/playwright-core`. Write the output under the gitignored `evidence/` directory:

```sh
PLAYWRIGHT_CORE_PATH=<dir> node tools/render-landing.mjs --out evidence/landing
```

## Secrets

The live API's secrets live on the Cloudflare Worker (`npx wrangler@4 secret put`, `docs/DEPLOY.md`
W.4), never in the repository — the access password (`ROUTER_PASSWORD_HASH`, a scrypt hash, or
`ROUTER_PASSWORD`), `ROUTER_SECRET`, the database URL and any environment provider keys. Vercel
project variables do not reach the Worker; only `ROUTER_FORWARD_SECRET` (`docs/DEPLOY.md` W.5) is
shared between Vercel and the Worker so forwarded requests count wrong passwords per caller.
Provider keys come from Worker secrets (or environment variables locally) or are stored encrypted
in the database, and are never accepted as command arguments or written to logs.

## Owner credential

Set exactly one of `ROUTER_ADMIN_PASSWORD_HASH` or `ROUTER_ADMIN_PASSWORD` on the Worker (`docs/DEPLOY.md` W.4).
Use a different password from the shared user password.
The hash uses the same scrypt format and helper as `ROUTER_PASSWORD_HASH`.
Without an admin credential, control routes fail closed with 503; user chat remains available.
The shared user password receives 403 `admin_required` on control routes without adding a failed-password attempt.
Both roles share the wrong-password limiter.

The owner CLI reads `MROUTER_ADMIN_PASSWORD` or the separate credential saved by `mrouter login`.
Chat can use `MROUTER_PASSWORD` or the admin credential.
The smoke script reads the user password from stdin and the admin password from `MR_ADMIN_PASSWORD`.
See `docs/DEPLOY.md` W.4 for setting Worker secrets, and the separate admin-key transfer manifest for Vercel.
