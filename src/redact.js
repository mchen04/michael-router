// Secret scrubber used by events and logs: configured values (provider keys, ROUTER_SECRET,
// store token, password hash, the presented bearer) and well-known secret patterns.

export const REDACTED = '[redacted]';
const MIN_VALUE_LENGTH = 4; // shorter "secrets" would mangle ordinary text without protecting anything

/** @type {[RegExp, string | ((m: string) => string)][]} */
const PATTERNS = [
  [/\bBearer\s+[^\s"',;]+/gi, `Bearer ${REDACTED}`],
  [/sk-ant-[A-Za-z0-9_-]{4,}/g, REDACTED],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/sk-or-[A-Za-z0-9_-]{4,}/g, REDACTED],
  [/AIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\b[0-9a-fA-F]{32,}\b/g, REDACTED],
  // long base64/base64url runs that look like random tokens (digits, lower and upper case);
  // lowercase model ids and paths are left alone, hex tokens are caught above
  [/[A-Za-z0-9+/_-]{40,}={0,2}/g, (m) => (/\d/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) ? REDACTED : m)],
];

/** @param {unknown[]} values @returns {string[]} unique, longest first */
function normalize(values) {
  const set = new Set(values.filter((v) => typeof v === 'string' && v.length >= MIN_VALUE_LENGTH));
  return [.../** @type {Set<string>} */ (set)].sort((a, b) => b.length - a.length);
}

/**
 * @param {unknown} text
 * @param {string[]} [values] literal secrets to replace first
 * @returns {string}
 */
export function scrub(text, values = []) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const v of values) if (out.includes(v)) out = out.split(v).join(REDACTED);
  if (!mayMatch(out)) return out;
  for (const [re, replacement] of PATTERNS) out = out.replace(re, /** @type {any} */ (replacement));
  return out;
}

const CLASS = (() => {
  const table = new Uint8Array(256);
  for (let c = 0; c < 256; c++) {
    const hex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
    const token = (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 43 || c === 47 || c === 95 || c === 45;
    table[c] = (hex ? 1 : 0) | (token ? 2 : 0);
  }
  return table;
})();
const BYTE_SCAN_MIN = 4096;

/** @param {string} text */
function mayMatch(text) {
  if (text.includes('sk-') || text.includes('AIza') || /bearer/i.test(text)) return true;
  if (text.length < 32) return false;
  if (text.length >= BYTE_SCAN_MIN) {
    const bytes = Buffer.from(text, 'utf8');
    let hex = 0;
    let token = 0;
    for (let i = 0; i < bytes.length; i++) {
      const f = CLASS[bytes[i]];
      hex = (f & 1) === 0 ? 0 : hex + 1;
      token = (f & 2) === 0 ? 0 : token + 1;
      if (hex >= 32 || token >= 40) return true;
    }
    return false;
  }
  let hex = 0;
  let token = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    hex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70) ? hex + 1 : 0;
    token = (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 43 || c === 47 || c === 95 || c === 45 ? token + 1 : 0;
    if (hex >= 32 || token >= 40) return true;
  }
  return false;
}

/**
 * @param {string} text
 * @param {string[]} values
 */
function mayChangeJson(text, values) {
  if (text.includes('\\')) return true;
  for (const v of values) if (text.includes(v)) return true;
  return mayMatch(text);
}

/**
 * @param {unknown[]} [values]
 */
export function createRedactor(values = []) {
  const list = normalize(values);
  return {
    values: list,
    /** @param {unknown[]} extra */
    with(extra) {
      return createRedactor([...list, ...extra]);
    },
    /** @param {unknown} text */
    scrub(text) {
      return scrub(text, list);
    },
  };
}

export function scrubJson(text, redact, values = []) {
  if (!mayChangeJson(text, values)) return text;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return redact(text); }
  const { safe, changed } = scrubParsed(parsed, redact);
  return changed ? JSON.stringify(safe) : text;
}

/**
 * @param {string} text
 * @param {unknown} body
 * @param {(text: unknown) => string} redact
 * @param {string[]} [values]
 */
export function scrubResponse(text, body, redact, values = []) {
  if (!mayChangeJson(text, values)) return text;
  if (body === null || body === undefined) return scrubJson(text, redact, values);
  const { safe, changed } = scrubParsed(body, redact);
  return changed ? JSON.stringify(safe) : text;
}

/**
 * @param {unknown} value
 * @param {(text: unknown) => string} redact
 * @returns {{safe: unknown, changed: boolean}}
 */
export function scrubParsed(value, redact) {
  let changed = false;
  /** @param {unknown} v @returns {unknown} */
  const scrubValue = (v) => {
    if (typeof v === 'string') {
      const safe = redact(v);
      changed ||= safe !== v;
      return safe;
    }
    if (Array.isArray(v)) return v.map(scrubValue);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([key, child]) => [scrubValue(key), scrubValue(child)]));
    return v;
  };
  const safe = scrubValue(value);
  return { safe, changed };
}
