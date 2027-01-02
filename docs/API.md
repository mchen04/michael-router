# Michael Router — API

The client contract: what a request may contain, what comes back, and what every error means.
The interfaces are specified in `DESIGN.md`; security reasoning is in `SECURITY.md`.

## 1. Basics

- **Base URL**: `https://<host>/v1`, where `<host>` is your deployment's domain. Any client that
  speaks OpenAI Chat Completions can use it by setting the base URL and API key.
- **Authentication**: `Authorization: Bearer <password>` on every request except the
  landing page. This is what OpenAI SDKs send for `api_key`. No other scheme is accepted
  (`x-api-key`, Basic and an empty bearer count as no credential).
  `/v1/*` accepts the shared user password or admin password. `/control/*` accepts only the admin password.
- **Provider keys stay on the server.** Clients never send upstream provider keys;
  the gateway uses the key configured for the provider (a key stored with `mrouter keys set`
  overrides the environment variable).
- No CORS headers are sent. Foreign `Origin` and `Sec-Fetch-Site: cross-site` requests return 403 after authentication.

| Method and path | Purpose |
|-----------------|---------|
| `POST /v1/chat/completions` | OpenAI Chat Completions, streaming and non-streaming |
| `POST /v1/images/generations` | OpenAI Images API for `gpt-image-*` and Gemini image models, non-streaming (§3.3) |
| `POST /v1/interactions` | Gemini Interactions API: video, music and images, non-streaming (§3.4) |
| `GET /v1/files/{id}`, `GET /v1/files/{id}/content` | State and download of a generated Gemini file (§3.4) |
| `GET /v1/models` | Known models of the configured providers |
| `GET /control/health` | Version, region, instance, store kind, latency and schema version, which providers are configured (below) |
| `GET /control/keys` | `[{provider, configured, source: "store"\|"env"\|"none", updated_at}]` (never key values) |
| `PUT /control/keys/:provider` | `{"key": "...", "verify": true}`: store an encrypted key override (with `verify`, only after the provider accepted it; see below) |
| `DELETE /control/keys/:provider` | Remove the override (falls back to the environment key) |
| `GET /control/usage?days=N` or `?since=YYYY-MM-DD` | Usage and cost per provider and model (UTC days, at most 400) |
| `GET /control/errors?limit=N&kind=auth\|upstream\|gateway` | Recent events, newest first (the newest 200 are kept) |

Missing credentials return 401 even when server configuration is invalid.
Configuration details require a verified admin password and a working limiter store.
If authentication cannot run, a presented credential receives a generic 503 without configuration details.

Unknown paths under `/v1/` and `/control/` answer 404 and wrong methods 405, but only after
authentication, so the route table cannot be probed without the password.

`GET /control/health` answers 200 with these fields, plus a provider-configuration map.
The operator guide documents its internal provider identifiers.

```json
{
  "status": "ok",
  "version": "<package version>",
  "commit": "<short commit or null>",
  "region": "<function region or null>",
  "instance": { "started_at": "<ISO time>", "age_s": 12, "cold": false },
  "store": { "kind": "postgres", "latency_ms": 3.2, "schema_version": 2 }
}
```

`store.kind` is `postgres` in a deployment and `memory` only in local development with
`ROUTER_STORE=memory`. `store.schema_version` is the highest migration applied to the database
(the memory store reports the version the code needs); `latency_ms` is the time of the check. A
store that fails, or whose schema is missing or older than the code needs, makes health answer
503 `store_unavailable`.

**Key verification.** With `"verify": true` (the CLI default), the gateway checks the key against
the provider's model or key endpoint (no tokens are spent) *before* storing it, so a bad key never
replaces a working one:

- accepted: the key is stored; 200 `{provider, configured: true, source: "store", updated_at,
  verified: true, upstream_status}`;
- rejected by the provider (a 4xx other than 408 or 429): 400 `key_rejected`, nothing stored;
- the check could not be completed (network failure, redirect, timeout, 408, 429 or 5xx): 502
  `key_verification_unavailable`, nothing stored. Retry later, or send `"verify": false`.

Both failures are `upstream_error` envelopes with `provider` and, when the provider answered,
`upstream_status`. With `"verify": false` the key is stored without a check: 200 `{provider,
configured: true, source: "store", updated_at}`.

## 2. Model routing

`model` must match `^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$`. The first matching rule wins:

| Rule | Provider | Example |
|------|----------|---------|
| exactly `automatic` | ordered selection (§2.1) | `automatic` |
| exactly `kimi-k3.1-pro` or `deepseek-v4.1-flash` | `included` | `kimi-k3.1-pro`, `deepseek-v4.1-flash` |
| contains `/` | `openrouter` (name forwarded unchanged) | `openrouter/free`, `vendor/model:free` |
| starts with `claude-` | `claude` (Anthropic Messages API, translated) | `claude-sonnet-5-5`, `claude-haiku-5-5` |
| starts with `gemini-` | `gemini` (Gemini's OpenAI-compatible endpoint) | `gemini-3.5-flash-lite` |
| starts with `gpt-` or matches `^o\d` | `openai` | `gpt-6.1-sol`, `gpt-6-luna` |
| anything else | 400 `model_not_routable` | `unknown-model` |

OpenRouter accepts only `openrouter/free` or a single-slug `vendor/model:free` name without modifiers (`:online`, `:nitro`, etc.) or `@preset` suffixes; other names return 400 `model_not_allowed`.
The included models are `kimi-k3.1-pro` (Kimi K3.1 Pro) and `deepseek-v4.1-flash` (DeepSeek V4.1 Flash).
Except for the included and OpenRouter allowlists, model names are not checked against the price list: any name a provider accepts works. `/v1/models`
lists the models the gateway has metadata and prices for.

### 2.1 Automatic selection

`model: "automatic"` uses this ordered chain, defined once in `src/routing.js`:

1. `claude-opus-5-6` on `claude`.
2. `gpt-6-astra` on `openai`.
3. `kimi-k3.1-pro` on `included`.

A request with a non-empty `tools` list, or with `tool_calls` or `role: "tool"` messages, uses
only `claude-opus-5-6` and then `kimi-k3.1-pro`. `gpt-6-astra` refuses function tools on Chat
Completions at any `reasoning_effort`, so automatic skips it with reason `tools_unsupported` and
sets no cooldown. Requests without tools use all three models.

A provider without a configured primary key or stored override is skipped.
An active provider cooldown is also skipped. Explicit model requests bypass cooldowns and never
move to another model, including explicit `kimi-k3.1-pro` and `deepseek-v4.1-flash` requests.
Each automatic step is visited once. The existing second-key billing retry in §3.1.1 runs within
a step before the chain can move on; it never repeats successful work.

| Outcome before commitment | Automatic behavior |
| --- | --- |
| HTTP 429 without an exhaustion signal | Move to the next step with reason `rate_limited` |
| HTTP 402, `insufficient_quota`, an Anthropic HTTP 400 `invalid_request_error` whose whole message is the confirmed low-credit diagnostic (surrounding whitespace ignored), or another recognized billing or exhausted-credit error | After any eligible second-key retry, move on with reason `quota_exhausted` |
| HTTP 500, 502, 503, 504 or 529; Anthropic `overloaded_error` | Move on with reason `unavailable` |
| Network failure or timeout | Move on with reason `unavailable`, unless the client disconnected |
| HTTP 400, 404, 413 or 422, or another request error without an availability signal | Return the existing error; stop (the Anthropic low-credit 400 above is the only exception) |
| HTTP 401 or 403 authentication or permission failure | Return the existing error; stop |
| Context-length error or content-policy or safety refusal | Return it; stop, even when wrapped in another error |
| Any successful completion, including Claude `stop_reason: "refusal"` or `finish_reason: "content_filter"` | Return it; stop |

Only explicit safety or content-policy signals and context-length signals override availability
statuses (429, 402, 500, 502, 503, 504 or 529), quota-exhaustion signals or `overloaded_error`.
Generic invalid, unsupported, not-found, permission, forbidden, not-allowed, bad-request and
authentication wording does not override availability. HTTP 400, 404, 413 and 422 stop the
chain, except an Anthropic HTTP 400 `invalid_request_error` whose whole message is the confirmed
low-credit diagnostic;
HTTP 401 and 403 stop it unless the existing billing or quota-exhaustion rule applies.
A normal successful refusal never triggers another provider call.

Before commitment, stream errors without numeric status use their provider type.
`rate_limit_error` and `rate_limit_exceeded` mean `rate_limited`; `billing_error` and
`insufficient_quota` mean `quota_exhausted`; `api_error`, `overloaded_error`, `timeout_error`
and `server_error` mean `unavailable`. Authentication, permission, invalid-request and not-found
types without an availability status stop the chain. Token-per-minute wording alone is a rate
limit, not a context-length signal.

Automatic uses one request-wide budget of at most 285 seconds, measured from request entry,
including authentication and store reads. This leaves 15 seconds below the 300-second Vercel
limit for final state writes and response delivery. Each attempt, including its billing-key
retry and stream, gets only the remaining time. A new step requires at least 1 second remaining;
otherwise it is skipped with `deadline_exhausted`. Exhaustion returns `all_providers_unavailable`
or 504 `upstream_timeout` if it occurs during request preparation or before a billing-key retry,
without starting another upstream request. Explicit requests retain their 295-second timeout.

**Commitment is the first byte written to the client.** A stream is held until its first output
byte, including a comment, role chunk or tool call. An eligible failure before that byte can
select the next step. After that byte, an upstream failure ends the stream with the existing
terminal error event and no `[DONE]`; it never restarts on another provider.
The router never executes tools. Requests containing tools or tool results can fall back only
before commitment. A tool call already streamed is never sent again by the router.

A fallback stores a provider cooldown shared across all function instances in PostgreSQL.
Provider scope covers account quota and provider capacity across models; explicit requests remain usable.
Valid upstream `Retry-After` seconds or IMF-fixdate HTTP dates are honored in full, with a
1 second minimum. Absent or malformed values use 30 seconds. Extreme values are capped only
at the largest end time JavaScript Date and the store can represent: 8640000000000000 ms.
Later automatic requests skip that provider until the end time, then try it again in order.
Cooldown read or write errors mean no cooldown is known and cannot fail a healthy request.
Missing keys do not create cooldowns. An operator can clear a stuck cooldown by deleting that
provider's row from `michael_router.provider_cooldowns`. Explicit model requests are never
blocked by cooldowns.

The response body `model`, streaming chunks and `x-router-model` name the model that answered.
`x-router-provider` names its provider. `x-router-fallback` lists earlier skipped steps and
reasons in order, for example `claude:rate_limited,openai:cooldown`.
Reasons are `not_configured`, `tools_unsupported`, `cooldown`, `rate_limited`, `quota_exhausted`, `unavailable` and `deadline_exhausted`.
The header is empty when the first step answers.
Usage belongs to the answering model; failed upstream attempts retain error accounting.

When no step can answer, the gateway returns `all_providers_unavailable` with HTTP 503,
or HTTP 429 when every step's failure was a rate limit, including active rate-limit cooldowns.
A `tools_unsupported` skip is not a failure and does not count toward that choice.
The error message lists all model steps and safe skip reasons without keys or upstream messages.
`Retry-After` is the ceiling in seconds until the soonest known cooldown end, at least 1 second.
When no cooldown is known, it is 30 seconds. Missing-key skips do not shorten real cooldowns.

```json
{"error":{"message":"All automatic steps unavailable: claude-opus-5-6 (claude:rate_limited), gpt-6-astra (openai:cooldown), kimi-k3.1-pro (included:not_configured).","type":"gateway_error","code":"all_providers_unavailable"}}
```

For example, after setting the usual client environment locally:

```sh
printf 'Authorization: Bearer %s\n' "$OPENAI_API_KEY" |
  curl -sS "$OPENAI_BASE_URL/chat/completions" -H @- -H 'Content-Type: application/json' \
    -d '{"model":"automatic","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

Free group access does not make Claude or OpenAI calls free to Michael, the owner.
Included models: zero marginal cost under a separate subscription plan, unmetered, still subject to the upstream provider's rate and capacity limits.

## 3. Chat completions

`POST /v1/chat/completions` with a JSON object body of at most 4 MiB.

Claude, OpenAI and Gemini default to `reasoning_effort: "medium"` when it is omitted.
Set `"reasoning_effort": "low" | "medium" | "high"` to change it; higher costs more.
OpenRouter receives no added effort field.

Explicit `reasoning_effort` values remain client-controlled, subject to provider support.
Claude translates `none` and `minimal` to `low`, as before.
Native effort settings suppress the default:

- Claude: top-level `output_config`, or `anthropic.output_config`.
- OpenAI: `reasoning.effort`.
- Gemini: `extra_body.google.thinking_config.thinking_level` or `thinking_budget`.

Claude forwards top-level `output_config` and retains the `anthropic` override precedence.
For OpenAI, a price-table entry with `reasoning_effort: false` suppresses only the default.
All other OpenAI models receive medium when neither effort field is present.
No current OpenAI price-table entry is marked as unsupported.

Native field handling follows the [OpenAI guide](https://developers.openai.com/api/docs/guides/latest-model#gpt-6-astra-update-api-and-model-parameters)
and [Gemini compatibility guide](https://ai.google.dev/gemini-api/docs/openai), checked 2026-10-29.

What every provider route shares:

- The upstream request carries only `content-type: application/json`, the provider's auth header
  and `user-agent: michael-router/<version>`. Nothing from the client's headers is forwarded.
- Redirects from a provider are never followed (the request fails with 502
  `upstream_unreachable`), so a key or prompt cannot be re-sent to another origin.
- Explicit model requests have a 295 s upstream timeout for the whole response, including the stream.
  Automatic attempts share the remaining request-wide budget of at most 285 s (§2.1).
- A client disconnect aborts the upstream request.

### 3.1 OpenAI, Gemini, OpenRouter and included models

OpenAI forwards to `POST https://api.openai.com/v1/chat/completions` by default.
Set `OPENAI_BASE_URL` to override the server origin.
OpenAI and Gemini preserve request bytes except when adding the default effort, renaming OpenAI token limits, or requesting streaming usage.
For streams, the router sets `stream_options.include_usage = true` and removes unrequested usage-only chunks.

Included models use the upstream Chat Completions endpoint with Bearer authentication.
Request and response fields pass through, including tools, with model IDs translated at the boundary.
Responses and streamed chunks echo the model ID sent by the caller.
`gpt-6-astra` answers 400 to function tools on this endpoint at any `reasoning_effort`. To use tools
with it, send an OpenAI Responses body to `POST /v1/responses`, which does not stream.
Included models receive no default effort field. Streaming usage is requested and unrequested usage-only
chunks are removed as for OpenAI. See the operator guide for environment configuration.

OpenRouter accepts only `openrouter/free` or plain `vendor/model:free` names (no chained modifiers or `@preset` suffixes).
It rejects routing/search/server-tool/media overrides (`models`, `route`, `preset`/`presets`, `plugins`, `web_search_options`, `web_search`, `x_search`, `search_parameters`, `image_config`, `audio`, `output_modalities`, `server_tool_config`, `built_in_tools`, `server_tools`, `max_tool_calls`, `stop_server_tools_when`, `max_price`, `extra_body`, `input`), allows only `text` `modalities`, allows only client function tools/choices without `:` in tool names (`auto`/`none`/`required` for string `tool_choice`), and allows only `text` and non-PDF `image_url` message content parts; violations return 400 `model_not_allowed`.
It sets `models: [model]` and `provider.allow_fallbacks: false`.
It overrides `provider.max_price` with zero for `prompt`, `completion`, `request`, `image` and `audio`.
Other provider preferences remain intact.
These fields follow [OpenRouter provider selection](https://openrouter.ai/docs/guides/routing/provider-selection#max-price), checked on 2026-10-29.

Success responses preserve status and content type.
Model output is returned unchanged, including long links, ids and tool arguments, with one exception:
the router replaces its own configured secrets (provider keys, passwords, database URLs) with `[redacted]`
in every JSON string and stream event. Error messages and codes also lose anything shaped like a key.
A 200 response containing only an error becomes an error response.

### 3.1.1 Fallback keys

| Provider | Primary environment key | Fallback environment key |
| --- | --- | --- |
| Claude | `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY_2` |
| OpenAI | `OPENAI_API_KEY` | `OPENAI_API_KEY_2` |
| Gemini | `GEMINI_API_KEY` | `GEMINI_API_KEY_2` |
| OpenRouter | `OPENROUTER_API_KEY` | `OPENROUTER_API_KEY_2` |

The included provider supports the same two key slots; its environment names are in `DEPLOY.md`.
A stored key replaces slot 1. Slot 2 always comes from the fallback environment variable.
A fallback alone does not configure a provider.
The router retries once when slot 1 returns HTTP 402, Anthropic's HTTP 400 low-credit balance diagnostic, or HTTP 401/403/429 with clear billing evidence.
This includes credit, billing, payment or balance errors, `insufficient_quota` (in `code`, `type`, `status`, or `message`), and exhausted, daily or monthly quota errors, including `/v1/files` billing refusals.
A generic rate limit, generic quota limit, invalid key, network error or timeout does not trigger a retry.
A 200 JSON error with one of those numeric statuses follows the same rule.
Both key attempts share the explicit request's 295-second deadline, or the remaining automatic budget (§2.1).
This same-provider second-key retry never retries an event stream.
Automatic selection can move to a different provider before its first output byte (§2.1).
No primary response bytes reach the client before a retry.

### 3.2 Claude (translated to the Messages API)

Claude models go to `POST /v1/messages` with `anthropic-version: 2023-06-01`. The gateway
translates the request and the response, so behavior differs from OpenAI's in the ways below.

**Request fields**

| OpenAI field | Becomes / behavior |
|--------------|--------------------|
| `system` and `developer` messages (anywhere) | top-level `system` text blocks, in order |
| `user` content: string or `text` parts | text blocks |
| `user` `image_url` part | data URL (png, jpeg, gif, webp, base64) → base64 image; `http(s)` URL → URL image |
| other `user` part types (audio, files, …) | 400 `unsupported_content` |
| `assistant` content and `tool_calls` | text blocks and `tool_use` blocks (`arguments` must be a JSON object; empty = `{}`; anything else → 400 `invalid_tool_arguments`) |
| consecutive `tool` messages (and a following `user` message) | one `user` message: all `tool_result` blocks first, then the user content |
| other roles (`function`, …) | 400 `invalid_parameter` |
| `max_completion_tokens` / `max_tokens` | `max_tokens`; default: the model's maximum output capped at 32000, or 8192 for models the gateway has no metadata for |
| `stop` | `stop_sequences` (whitespace-only entries removed) |
| `stream` | `stream` |
| `tools[]` (`type: "function"` only) | `{name, description, input_schema, strict}`; a missing `parameters` becomes an empty object schema; other tool types → 400 `unsupported_parameter` |
| `tool_choice`: `auto` / `none` / `required` / `{type:"function", function:{name}}` | `{type:"auto"}` / `{type:"none"}` / `{type:"any"}` / `{type:"tool", name}` (passed on as is, even where a model rejects it) |
| `parallel_tool_calls: false` | `disable_parallel_tool_use: true` (not with `tool_choice: "none"`) |
| `response_format` `json_schema` | `output_config.format = {type:"json_schema", schema}` |
| `response_format` `json_object` | 400 `unsupported_parameter` (no faithful equivalent; use `json_schema`) |
| `response_format` `text` | nothing |
| `reasoning_effort` `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` | `output_config.effort` (`none` and `minimal` → `low`) |
| `temperature`, `top_p` | forwarded (`temperature` capped at 1). Claude models reject both in one request, so when both are sent `top_p` is dropped; models that reject non-default sampling get neither. Dropped parameters are named in `x-router-dropped-params` |
| `n` > 1, `audio`, `modalities` containing `"audio"` | 400 `unsupported_parameter` |
| `logprobs`, `top_logprobs`, `seed`, `frequency_penalty`, `presence_penalty`, `logit_bias`, `user`, `metadata`, `store`, `service_tier`, other fields | ignored |
| `anthropic` (an object; with OpenAI SDKs pass it in `extra_body`) | shallow-merged into the Messages body last: the escape hatch for `thinking`, `output_config`, `cache_control`, … (`model` and `stream` inside it are ignored) |

**Prompt caching.** The gateway adds top-level `cache_control: {"type": "ephemeral"}` (automatic
caching of the longest reusable prefix). Turn it off per request with the request header
`x-router-cache: off`, or replace it by sending `anthropic.cache_control` (`null` removes it).
Prompts shorter than the model's minimum cacheable length are simply not cached.

**Response.** `id` is the Anthropic message id, `object: "chat.completion"`, `created` is the
gateway's clock, `model` is the requested name. Text blocks are concatenated into
`message.content` (`null` when there are only tool calls); `tool_use` blocks become
`message.tool_calls` (`arguments` is the JSON-encoded input); non-empty thinking text is returned
as `message.reasoning_content`. `finish_reason`: `end_turn`, `stop_sequence`, `pause_turn` →
`stop`; `max_tokens`, `model_context_window_exceeded` → `length`; `tool_use` → `tool_calls`;
`refusal` → `content_filter`. `usage`: `prompt_tokens` = input + cache reads + cache writes,
`prompt_tokens_details.cached_tokens` = cache reads, `prompt_tokens_details.cache_write_tokens` =
cache writes, `completion_tokens` = output, `total_tokens`.

**Thinking is not round-tripped.** Chat Completions messages have no place for thinking blocks
and their signatures, so assistant messages sent back to the gateway carry text and tool calls
only (`reasoning_content` on them is ignored). Plain conversations are unaffected, but a
follow-up turn in a tool loop may be rejected (400 from the provider) when thinking was enabled
through `anthropic.thinking`, in particular budget-style `{"type": "enabled", "budget_tokens": …}`
thinking, because the provider expects the earlier turn's thinking block back. Leave thinking
off for tool loops, or use the Anthropic Messages API directly when you need both.

### 3.3 Image generation

`POST /v1/images/generations` takes the OpenAI Images API body and forwards it to
`POST {OPENAI_BASE_URL}/v1/images/generations` with the router's OpenAI key.
It shares authentication, limits, events, redaction, error mapping and the fallback key (§3.1.1) with chat.

- `model` must start with `gpt-image-`, for example `gpt-image-2.5-sunburst`, `gpt-image-2` or
  `gpt-image-1-mini`, or be a Gemini image model (below). Any other name returns 400
  `model_not_routable` before an upstream call.
- `stream: true` returns 400 `unsupported_parameter`.
- Vercel caps a function response at 4.5 MB, and images come back as base64. So the router adjusts
  the body before forwarding:
  - without `output_format`, it sets `output_format: "jpeg"` (`"webp"` when `background` is
    `"transparent"`) and, unless the client set one, `output_compression: 80`;
  - it lowers `n` so the estimated images fit in 3 MB: 0.5 bytes per pixel for jpeg and webp,
    3 for png, at the requested `size` (`auto` counts as 1536x1024). For jpeg at 1024x1024 that is
    5 images, at 1536x1024 3, and above that 1. A png request gets 1 image at 1024x1024.
  - `x-router-adjusted-params` names each change with its value, for example
    `output_format=jpeg, output_compression=80, n=3`.
- A response still over 4.5 MB (an explicit png or compression 100, a very large size) returns
  502 `response_too_large`. The provider has already billed it, so its usage is recorded.
- The response is the provider's JSON. Configured secrets are scrubbed from every value except
  `data[].b64_json` values written in strict base64.
- Usage maps `input_tokens` to `prompt_tokens` and `output_tokens` to `completion_tokens`, and counts
  the images returned in `images` (§5.2).

Gemini image models are `gemini-nano-banana-*` and names ending in `-image` or `-image-preview`.
The router translates the body to the Gemini Interactions API and returns the same OpenAI shape:

- `size` takes `auto`, `1K`, `2K`, `4K`, `8K` or `WIDTHxHEIGHT`, which becomes the nearest aspect
  ratio and size step. `aspect_ratio` and `image_size` set them directly. The model decides which
  sizes it accepts.
- The output is jpeg, or png when asked for or when `background` is `transparent`. `n` is always 1.
- `x-router-adjusted-params` names changed fields and `x-router-dropped-params` ignored ones.
- A reply without an image returns 502 `no_image_returned`.
- The response limit is 16 MiB instead of 4.5 MB.

### 3.4 Video, music and other Gemini interactions

`POST /v1/interactions` forwards the body to Google's
[Interactions API](https://ai.google.dev/gemini-api/docs/interactions-overview) with the router's
Gemini key. `model` must start with `gemini-` or `lyria-`. Recommended: `gemini-omni-1.2-flash` for
video, `lyria-4` for music and `gemini-nano-banana-3` for images. Google offers none of these on its
free tier: the Gemini key needs billing.

```sh
printf 'Authorization: Bearer %s\n' "$OPENAI_API_KEY" |
  curl -sS "$OPENAI_BASE_URL/interactions" -H @- -H 'Content-Type: application/json' \
  -d '{"model":"gemini-omni-1.2-flash","input":"a paper boat on a calm lake",
       "response_format":{"type":"video","delivery":"uri","duration":"5s","resolution":"720p"}}'
```

- Generated media is in `steps[]` with type `model_output`, as base64 `data` or as a `uri`.
- Use `"delivery": "uri"` for video. The `uri` contains `files/{id}`. Poll `GET /v1/files/{id}`
  until `state` is `ACTIVE`, then download `GET /v1/files/{id}/content`.
- `stream`, `background`, `agent`, `agent_config`, `environment` and `webhook_config` return 400
  `unsupported_parameter`. The request limit is 4 MiB and the response limit 16 MiB.
- Google stores interactions by default. Send `"store": false` to opt out.
- Songs are priced per request at `per_song`; other media by tokens (§5.2).
- An unknown file returns 404 `file_not_found`.

## 4. Streaming

With `stream: true` the response is `text/event-stream` with status 200 and events are relayed
as the provider produces them. An event waits for the next one only while its text ends in
characters that could begin one of the router's own secrets (§3.1). Events keep their order, and
comment lines never wait.

- `openai`, `gemini`, `openrouter`: the provider's events, re-serialized (comment lines such as
  `: OPENROUTER PROCESSING` are kept).
- `claude`: OpenAI `chat.completion.chunk` events, all with the same `id`, `created` and `model`.
  The first chunk is `delta: {role: "assistant", content: ""}`; text arrives as
  `delta.content`, thinking as `delta.reasoning_content`, tool calls as `delta.tool_calls`
  (`id`, `type` and `function.name` first, then `function.arguments` fragments at the same
  `index`; a tool call without input gets one `"{}"` fragment); a chunk with `finish_reason`
  follows. A usage-only chunk (`choices: []` plus
  `usage`) is sent last only when the request set `stream_options.include_usage: true`.
- A completed stream ends with `data: [DONE]`.

A stream can fail after the 200 status was sent. It then ends with exactly one error event and
**no** `[DONE]`:

```
data: {"error":{"message":"...","type":"upstream_error","code":"...","param":null,"provider":"claude"}}
```

`code` is the provider's error code or type (for example `overloaded_error`), one of the mapped
codes in §6 when the provider names an HTTP status, `upstream_stream_incomplete` when the stream
broke or ended early, or `upstream_timeout` when it ran past 295 s. A `[DONE]` the provider sends
after its error is dropped. Treat a stream without `[DONE]` as failed.

## 5. Models, usage and cost

### 5.1 `GET /v1/models`

```json
{"object": "list", "data": [
  {"id": "claude-sonnet-5-5", "object": "model", "created": 0, "owned_by": "claude",
   "context_length": 1000000, "max_output_tokens": 128000},
  {"id": "gemini-3.5-flash-lite", "object": "model", "created": 0, "owned_by": "gemini"}
]}
```

Only providers with a key appear. The two included model IDs appear when their provider is configured.
`automatic` appears when any chain provider is configured, with a short description of its order.
`context_length` and `max_output_tokens` are present when
known. The list comes from the gateway's price table, so it is not exhaustive (§2).

### 5.2 Usage accounting

Usage is recorded after each response (or at the end of a stream) per UTC day, provider and model:
`requests`, `errors`, `prompt_tokens`, `completion_tokens`, `cached_tokens`,
`cache_write_tokens`, `cache_write_12h_tokens` (the part of `cache_write_tokens` written for 12 hours
on `/v1/responses`), `reasoning_tokens`, `images` (image generation), `cost_nusd` (nano-USD),
and one cost class per request:

| Class | Meaning |
|-------|---------|
| `cost_exact` | the provider reported the cost (OpenRouter `usage.cost`; OpenRouter credits are USD) |
| `cost_estimated` | tokens × the gateway's price table (`src/pricing.json`, dated and sourced) |
| `cost_unknown` | no price (model not in the table, or its price is past its `valid_until` date), incomplete usage (a stream that failed or was cancelled after usage started), or no usage at all |

A stream's usage counts as complete only when the stream ended normally or the usage came with
the last chunk: for Claude, `message_delta`; for Gemini and OpenRouter, the usage-only chunk, a
chunk with a `finish_reason`, or `[DONE]`. Usage seen earlier in a stream that then breaks, times
out or is cancelled is recorded as tokens with `cost_unknown`.

**Gemini thinking tokens.** Gemini's OpenAI-compatible endpoint can leave thinking tokens out of
`completion_tokens` while counting them in `total_tokens`. Gemini bills them as output, so the
gateway records output tokens as `max(completion_tokens, total_tokens - prompt_tokens)` and the
difference, when positive, as `reasoning_tokens`. The response body is passed through unchanged.

`usage_missing` counts billable requests that reported no usage (no usage in the response, an
upstream timeout, or a client that disconnected before the response). Requests the provider
refused with an HTTP error count in `requests` and `errors` only. Unknown costs are never counted
as zero: they are left out of `cost_nusd`.

`GET /control/usage` returns `{from, to, days, models: [...], providers: [...], totals}`; each row
has the metrics above, `cost_usd` and `cost_status`: `exact`, `estimated`, `mixed` (both),
`unknown`, or `partial` (some requests unknown, so `cost_usd` is a lower bound).

### 5.3 Recent events

`GET /control/errors` returns up to `limit` events (1 to 200, default 50), newest first:

```json
[{"ts": "2026-01-01T12:00:00.000Z", "kind": "upstream", "code": "provider_rate_limited", "status": 429,
  "upstream_status": 429, "provider": "gemini", "model": "gemini-3.5-flash-lite",
  "message": "The provider rate-limited the request.", "request_id": "..."}]
```

- `kind`: `auth` (a wrong password; `source` is the IPv4 address or IPv6 /64), `upstream` (the
  provider failed) or `gateway` (the gateway refused an authenticated request).
- `status` is the status the client received (200 for an error inside a stream);
  `upstream_status` is the provider's HTTP status, when it answered with one.
- `message` is a fixed gateway sentence chosen by `code`. For a provider's own code it is
  "The provider answered HTTP n." or, inside a stream, "The provider reported an error inside
  the stream."

Events keep this metadata only, never provider or request text: a provider's error message can
quote the prompt. The client that sent the request receives that message, scrubbed of secrets,
in its error response (§6); events and logs do not keep it.

Slot counters `key_slot_1_requests` and `key_slot_2_requests` count the final attempt for each request.
They appear in model, provider and total usage rows when nonzero.
They reveal neither key values nor fingerprints.

OpenAI estimates use Standard token prices, including cached input and long-context tiers above 272,000 prompt tokens.
Cache writes use the 30-minute rate, except those reported as 12-hour writes (`cache_write_tokens_details.ttl_12h_tokens`), which use the 12-hour rate; other service tiers and regional premiums can differ.
Image models price text input at `input`, image input tokens at `image_input`, image output at `output` and text output at `text_output`.
A price the table leaves null makes that request's cost unknown.
The source and fetch date are in `src/pricing.json`.

## 6. Errors

Errors are never a 2xx and always use the OpenAI envelope:

```json
{"error": {"message": "...", "type": "gateway_error", "code": "model_not_routable", "param": null}}
```

`type` is `gateway_error` when the gateway refused the request and `upstream_error` when the
provider failed; the `x-router-error-source` header says the same (`gateway` or `upstream`).
Upstream errors also carry `provider` and, when the provider answered, `upstream_status`. Provider
messages are kept but scrubbed of anything key-like and truncated to 1000 characters.

| Status | `code` | Meaning | Retry? |
|--------|--------|---------|--------|
| 400 | `invalid_json` | body is not a JSON object | no |
| 400 | `model_required` | no `model` | no |
| 400 | `invalid_model` | `model` breaks the naming rule (§2) | no |
| 400 | `model_not_allowed` | OpenRouter model or request could use paid services | no |
| 400 | `model_not_routable` | no routing rule matches | no |
| 400 | `invalid_parameter` | a field has the wrong shape (messages, tools, `max_tokens`, …) | no |
| 400 | `unsupported_parameter` | Claude: a feature with no faithful translation (§3.2); images: `stream: true` (§3.3) | no |
| 400 | `unsupported_content` | Claude: a content part type it cannot take | no |
| 400 | `invalid_tool_arguments` | Claude: assistant `tool_calls` arguments are not a JSON object | no |
| 400 | `invalid_provider`, `invalid_key` | control routes: unknown provider id, malformed key | no |
| 400 | `key_rejected` | `PUT /control/keys` with `verify`: the provider rejected the key; it was not stored | no: check the key |
| 401 | `missing_credentials` | no bearer credential | no: send the password |
| 401 | `invalid_credentials` | wrong password | no: repeated failures slow down and then block the source |
| 403 | `admin_required` | shared user password sent to a control route | no: use the admin password |
| 403 | `cross_origin_forbidden` | foreign browser origin or cross-site fetch | no |
| 404 | `not_found` | unknown path | no |
| 405 | `method_not_allowed` | wrong method (`Allow` lists the right one) | no |
| 413 | `payload_too_large` | body over 4 MiB (16 KiB for control routes) | no |
| 429 | `auth_backoff` | recent wrong passwords from this source | after `Retry-After` |
| 429 | `source_blocked` | too many wrong passwords: the source is blocked, even for the right password | after `Retry-After` |
| 429 | `auth_busy` | too many concurrent authentications from this source | after `Retry-After` (1 s) |
| 500 | `internal_error` | unexpected gateway failure | maybe |
| 503 | `server_misconfigured` | configuration missing or invalid; variable names require a verified admin credential | no: fix the deployment |
| 503 | `store_unavailable` | the store failed, did not connect within 5 s, answered slower than 1.5 s, or its schema is missing or older than the code; the request was refused | yes, with backoff |
| 503 or 429 | `all_providers_unavailable` | every automatic step failed or was skipped (§2.1) | after `Retry-After`; configure missing keys separately |
| 503 | `provider_not_configured` | the routed provider has no key | no: configure a key |
| 502 | `provider_auth_failed` | the provider rejected the router's key for it (an upstream 401, or a Gemini 400 saying "API key not valid" or "API key expired", or with reason `API_KEY_INVALID`) | no: fix the provider key |
| 502 | `key_verification_unavailable` | `PUT /control/keys` with `verify`: the check could not be completed; the key was not stored | yes, or store with `"verify": false` |
| 402 | `provider_billing` | upstream 402: credits or billing | no |
| 403 | `provider_forbidden` | upstream 403: permission or moderation | no |
| 429 | `provider_rate_limited` | upstream 429 (the provider's `Retry-After` is passed on) | after `Retry-After` |
| same as upstream | provider's code or type, else `provider_error` | any other upstream 4xx or 5xx (including 529), or a 2xx error body | 4xx no; 5xx/529 yes, with backoff |
| 502 | `provider_error` | the provider answered with something unusable (unreadable body, no event stream for a stream) | yes |
| 404 | `file_not_found` | Gemini has no such file for the router's keys (§3.4) | no |
| 502 | `no_image_returned` | a Gemini image model answered without an image, often a safety block; usage is recorded (§3.3) | no: change the prompt |
| 502 | `response_too_large` | images and interactions: the response would exceed 4.5 MB, or 16 MiB for Gemini media; usage is recorded (§3.3) | no: fewer or smaller images, jpeg or webp |
| 502 | `upstream_unreachable` | connection failed, or the provider redirected | yes, with backoff |
| 504 | `upstream_timeout` | no complete response within 295 s | maybe: the provider may have done (and billed) the work |

The gateway itself never answers 403, and a provider key failure is 502, never 401: a 401 always
means the router password, so clients that react to 401 (by rotating credentials or prompting)
are not misled by a provider-side problem.

## 7. Headers

Request headers the gateway reads: `Authorization`, `content-length` (a declared size over the
limit is refused before the body is read), `x-router-cache: off` (Claude only, §3.2), and, only
when proxy headers are trusted (on Vercel, or with `TRUST_PROXY_HEADERS=1`),
`x-vercel-forwarded-for` and then `x-real-ip` for the source address the wrong-password limiter
uses. With `x-router-forward-secret`, which Vercel adds to the requests it forwards, that address
comes from `x-forwarded-for`; without the right value both are ignored. Bodies are parsed as JSON
whatever `content-type` says. Everything else is ignored.

Response headers on protected routes:

| Header | Value |
|--------|-------|
| `x-router-request-id` | the request id (also in the gateway's log line and in events) |
| `x-router-provider` | the answering provider for chat; the routed provider for images |
| `x-router-model` | the answering chat model, also present in automatic response bodies and chunks |
| `x-router-fallback` | automatic only: ordered skipped provider/reason pairs; empty when no earlier step was skipped |
| `x-router-error-source` | `gateway` or `upstream`, on errors |
| `x-router-dropped-params` | Claude: comma-separated parameters that were dropped (`temperature, top_p`) |
| `x-router-adjusted-params` | images: the fields the router set or lowered, with their values (§3.3) |
| `server-timing` | `auth`, `store`, `upstream` (time to the provider's response headers), `gw` (gateway total before the first byte), in ms |
| `x-router-cold` | `1` on the first request a function instance serves (when that request is authenticated); absent otherwise |
| `retry-after` | limiter waits, safe upstream values, and the soonest cooldown end for `all_providers_unavailable` (§2.1) |
| `cache-control` | `no-store` |

## 8. Limits

| Limit | Value |
|-------|-------|
| Chat and image request body | 4 MiB (Vercel's request limit is 4.5 MB) |
| Image response body | 4.5 MB; `n` is capped and the format defaults to jpeg (§3.3) |
| Control request body | 16 KiB |
| `model` length | 128 characters |
| Upstream timeout | 295 s (including streaming) |
| Wrong passwords per source | 8 per hour, then a block of 1 h doubling per repeat up to 24 h (defaults; see `SECURITY.md`) |

## 9. Client configuration

curl, with the header on stdin (`-H @-`, curl 7.55 or later); `printf` is a shell builtin, so the
password never appears in a process's arguments:

```sh
printf 'Authorization: Bearer %s\n' "$MROUTER_PASSWORD" |
curl https://<host>/v1/chat/completions \
  -H @- \
  -H "content-type: application/json" \
  -d '{"model": "claude-haiku-5-5", "messages": [{"role": "user", "content": "Hello"}]}'
```

OpenAI SDK for Python:

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://<host>/v1", api_key=os.environ["MROUTER_PASSWORD"])
stream = client.chat.completions.create(
    model="gemini-3.5-flash-lite",
    messages=[{"role": "user", "content": "Hello"}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")

# Claude-specific Messages fields go through extra_body:
client.chat.completions.create(
    model="claude-sonnet-5-5",
    messages=[{"role": "user", "content": "Plan a three-day trip."}],
    extra_body={"anthropic": {"thinking": {"type": "adaptive"}}},
)
```

OpenAI SDK for JavaScript:

```js
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'https://<host>/v1', apiKey: process.env.MROUTER_PASSWORD });
const res = await client.chat.completions.create({
  model: 'openrouter/free',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(res.choices[0].message.content, res.usage);
```

Hermes and other agents with a custom OpenAI-compatible provider:

- Base URL `https://<host>/v1`, API key = the router password, model = any routable name (§2).
- `GET /v1/models` supplies `context_length` (and `max_output_tokens`), which agents use to size
  their context.
- Provider key failures are 502 `provider_auth_failed`, never 401, so a broken provider key does
  not look like a wrong router password (and does not trigger credential rotation).
- Treat a stream that ends without `data: [DONE]` as failed (§4).

## 10. Local development

`dev/server.js` runs the same handler Vercel runs, and `dev/fake-providers.js` serves fake
Claude, Gemini and OpenRouter APIs on one port with a path prefix per provider, so the router is
pointed at it through the base-URL overrides:

```sh
node dev/fake-providers.js --port 9100 &
ROUTER_PASSWORD=<at least 12 characters> ROUTER_SECRET=<32+ random bytes, base64> ROUTER_STORE=memory \
ANTHROPIC_API_KEY=sk-ant-fake-local GEMINI_API_KEY=AIzaFAKE-local OPENROUTER_API_KEY=sk-or-fake-local \
ANTHROPIC_BASE_URL=http://127.0.0.1:9100/claude GEMINI_BASE_URL=http://127.0.0.1:9100/gemini \
OPENROUTER_BASE_URL=http://127.0.0.1:9100/openrouter node dev/server.js
```

The fakes reproduce each provider's wire format (Anthropic's typed events, Gemini's CRLF event
framing, OpenRouter's comment lines and `usage.cost`). A model name ending in `fake-<scenario>`
selects a behavior, for example `claude-fake-429`, `gemini-fake-midstream-error` or
`vendor/fake-truncated`; the scenarios are listed at the top of `dev/fake-providers.js`.

To run against PostgreSQL instead of the memory store, replace `ROUTER_STORE=memory` with
`DATABASE_URL=<URL of a local database>` and migrate that database first (`DEPLOY.md` step 3.1).
Outside production, a URL without TLS is accepted only for a loopback host or a unix socket.

## Owner access

Set `ROUTER_ADMIN_PASSWORD_HASH` or `ROUTER_ADMIN_PASSWORD`, never both.
The format, minimum length, newline handling and verification rules match the user credential.
Use distinct passwords; a credential that matches the user password cannot gain admin access.
Admin configuration errors affect `/control/*` only.
Missing or malformed admin configuration fails closed after the shared limiter check with a generic 503 `server_misconfigured` (without naming environment variables).
Detailed server configuration variable names and provider setup hints are returned only to a verified admin credential; shared-password users receive generic 503 messages.
A request with no bearer credential still returns 401.

Every control path and rewrite requires admin access, including health, key verification, usage and errors.
The shared user password returns 403 `admin_required` without recording a failed-password attempt.
Unknown passwords use the same source limiter for both roles.
The admin password also works for chat and the model list.
All success and failure responses redact both credentials.
The health endpoint exposes no public or user-level health details.
