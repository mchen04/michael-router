// Price lookup and cost estimation (DESIGN §7). Data: src/pricing.json (USD per 1M tokens, dated
// and sourced). Costs are integer nano-USD. Unknown models, missing prices and entries past their
// `valid_until` date are never priced (not even as zero).
import pricingData from './pricing.json' with { type: 'json' };
import { PROVIDERS } from './config.js';
import { INCLUDED_MODELS } from './routing.js';

/**
 * @typedef {{input: number | null, output: number | null, cache_read: number | null, cache_write: number | null,
 *   cache_write_12h?: number, image_input?: number | null, text_output?: number | null, per_song?: number}} Prices
 * @typedef {Prices & {provider: string, priced?: boolean, assumed?: string[], valid_until?: string,
 *   tiers?: (Prices & {above_prompt_tokens: number})[], context_length: number | null, max_output: number | null,
 *   sampling?: boolean, reasoning_effort?: boolean}} PriceEntry
 * @typedef {{prompt_tokens: number, completion_tokens: number, cached_tokens: number, cache_write_tokens: number,
 *   reasoning_tokens: number, cache_write_12h_tokens?: number, image_input_tokens?: number, text_output_tokens?: number, images?: number, songs?: number, cost?: number}} Usage
 *   normalized usage; prompt_tokens includes cached, cache-write and image input tokens, cache_write_tokens includes the 12-hour writes, completion_tokens includes text output tokens
 */

/** @type {{updated: string, sources: Record<string, string>, smoke_models: Record<string, string>, models: Record<string, PriceEntry>}} */
export const PRICING = pricingData;
export const SMOKE_MODELS = Object.freeze({ ...PRICING.smoke_models });

/**
 * The table entry for a model of a provider (regardless of validity), or null.
 * @param {string} provider
 * @param {string} model
 * @returns {PriceEntry | null}
 */
export function modelInfo(provider, model) {
  const id = Object.entries(INCLUDED_MODELS).find(([, upstream]) => upstream === model)?.[0] ?? model;
  const entry = Object.hasOwn(PRICING.models, id) ? PRICING.models[id] : null;
  return entry && entry.provider === provider ? entry : null;
}

/**
 * An entry usable for estimation today, or null (unknown, unpriced or past `valid_until`).
 * @param {string} provider
 * @param {string} model
 * @param {number} nowMs
 */
export function priceEntry(provider, model, nowMs) {
  const entry = modelInfo(provider, model);
  if (!entry || entry.priced === false) return null;
  if (entry.valid_until && new Date(nowMs).toISOString().slice(0, 10) >= entry.valid_until) return null;
  return entry;
}

/** @param {PriceEntry} entry @param {number} promptTokens @returns {Prices} */
function pricesFor(entry, promptTokens) {
  let prices = /** @type {Prices} */ (entry);
  for (const tier of [...(entry.tiers ?? [])].sort((a, b) => a.above_prompt_tokens - b.above_prompt_tokens)) {
    if (promptTokens > tier.above_prompt_tokens) prices = tier;
  }
  return prices;
}

/**
 * Cost of one request, in priority order: provider-reported (OpenRouter `usage.cost`, USD) ->
 * exact; price table -> estimated; otherwise unknown.
 * @param {string} provider
 * @param {string} model
 * @param {Usage} usage
 * @param {number} nowMs
 * @returns {{status: 'exact' | 'estimated' | 'unknown', nusd: number}}
 */
export function costOf(provider, model, usage, nowMs) {
  if (provider === 'openrouter' && typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
    return { status: 'exact', nusd: Math.round(usage.cost * 1e9) };
  }
  const entry = priceEntry(provider, model, nowMs);
  if (!entry) return { status: 'unknown', nusd: 0 };
  if (typeof entry.per_song === 'number') return { status: 'estimated', nusd: Math.round((usage.songs ?? 0) * entry.per_song * 1e9) };
  const prices = pricesFor(entry, usage.prompt_tokens);
  const imageInput = usage.image_input_tokens ?? 0;
  const textOutput = Object.hasOwn(entry, 'text_output') ? usage.text_output_tokens ?? 0 : 0;
  const written12h = Math.min(usage.cache_write_12h_tokens ?? 0, usage.cache_write_tokens);
  const uncached = Math.max(usage.prompt_tokens - usage.cached_tokens - usage.cache_write_tokens - imageInput, 0);
  /** @type {[number, number | null | undefined][]} */
  const parts = [
    [uncached, prices.input],
    [usage.cached_tokens, prices.cache_read],
    [usage.cache_write_tokens - written12h, prices.cache_write],
    [written12h, prices.cache_write_12h],
    [imageInput, prices.image_input],
    [Math.max(usage.completion_tokens - textOutput, 0), prices.output],
    [textOutput, prices.text_output],
  ];
  let nusd = 0;
  for (const [tokens, price] of parts) {
    if (tokens === 0) continue;
    if (typeof price !== 'number') return { status: 'unknown', nusd: 0 };
    nusd += tokens * price * 1000; // USD per 1M tokens -> nano-USD per token is price * 1000
  }
  return { status: 'estimated', nusd: Math.round(nusd) };
}

/**
 * OpenAI model list entries for the providers that are configured, in table order.
 * @param {(provider: string) => boolean} configured
 */
export function modelList(configured) {
  const data = [];
  for (const [id, entry] of Object.entries(PRICING.models)) {
    if (!configured(entry.provider)) continue;
    /** @type {Record<string, unknown>} */
    const m = { id, object: 'model', created: 0, owned_by: PROVIDERS[entry.provider].label };
    if (typeof entry.context_length === 'number') m.context_length = entry.context_length;
    if (typeof entry.max_output === 'number') m.max_output_tokens = entry.max_output;
    data.push(m);
  }
  return data;
}
