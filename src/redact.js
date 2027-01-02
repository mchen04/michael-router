// Secret scrubbers. Both remove the configured values: provider keys, ROUTER_SECRET,
// ROUTER_FORWARD_SECRET, passwords and their hashes, database URLs, the presented bearer.
//
// `scrub` is for text about a request (error messages, logs, usage labels) and also removes
// anything shaped like a key. Successful model replies go through `scrubReply` and
// `createStreamScrubber`, which remove the configured values only: links, ids and sealed provider
// data (`encrypted_content`) have the shape of a key and must arrive unchanged.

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

/**
 * @param {unknown[]} values
 * @returns {string[]} unique, longest first; each value also as JSON text writes it, because tool
 *   arguments are JSON inside a string
 */
function normalize(values) {
  const strings = /** @type {string[]} */ (values.filter((v) => typeof v === 'string' && v.length >= MIN_VALUE_LENGTH));
  return [...new Set(strings.flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]))].sort((a, b) => b.length - a.length);
}

/**
 * The stretches of `text` that configured values cover, in order, joined where values overlap.
 * @param {string} text @param {string[]} values
 * @returns {{start: number, end: number}[]}
 */
function findValues(text, values) {
  /** @type {{start: number, end: number}[]} */
  const found = [];
  for (const v of values) for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + 1)) found.push({ start: i, end: i + v.length });
  found.sort((a, b) => a.start - b.start);
  /** @type {{start: number, end: number}[]} */
  const spans = [];
  for (const span of found) {
    const last = spans.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else spans.push(span);
  }
  return spans;
}

/** @param {string} text @param {string[]} values */
function removeValues(text, values) {
  let out = '';
  let at = 0;
  for (const { start, end } of findValues(text, values)) {
    out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return at === 0 ? text : out + text.slice(at);
}

/**
 * @param {unknown} text
 * @param {string[]} [values] literal secrets to replace first
 * @returns {string}
 */
export function scrub(text, values = []) {
  let out = removeValues(typeof text === 'string' ? text : String(text ?? ''), values);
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
 * @param {unknown[]} [values]
 */
export function createRedactor(values = []) {
  const list = normalize(values);
  return {
    values: list,
    /** @param {unknown[]} extra */
    with(extra) {
      return createRedactor([...values, ...extra]);
    },
    /** @param {unknown} text */
    scrub(text) {
      return scrub(text, list);
    },
  };
}

/** Where a reply can carry the provider's own error text: `/v1/responses` with status "failed", or one choice of several. */
const ERROR_FIELD = /^(?:\/choices\/\d+)?\/error(?:\/|$)/;

/** Whether `scrubField` could change a string in this JSON text; an escape can hide a value. @param {string} text @param {string[]} values */
const mayChange = (text, values) => text.includes('\\') || text.includes('"error"') || values.some((v) => text.includes(v));

/** One string or key of a reply. @param {string} text @param {string | null} path from mapStrings @param {string[]} values */
const scrubField = (text, path, values) => (path !== null && ERROR_FIELD.test(path) ? scrub(text, values) : removeValues(text, values));

/**
 * Copy a JSON value with `fn` applied to every object key and string, always in the same order.
 * @param {unknown} value
 * @param {(text: string, path: string | null) => string} fn `path` names the string's field, such
 *   as `/choices/0/delta/content`, with an array element's own `index` when it has one; null for a key
 * @returns {unknown}
 */
function mapStrings(value, fn, path = '') {
  if (typeof value === 'string') return fn(value, path);
  if (Array.isArray(value)) return value.map((v, i) => mapStrings(v, fn, `${path}/${Number.isInteger(v?.index) ? v.index : i}`));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, v]) => [fn(key, null), mapStrings(v, fn, `${path}/${key}`)]));
  return value;
}

/**
 * Remove the configured values from a parsed reply, and anything shaped like a key from its error.
 * @param {unknown} value @param {string[]} values
 * @returns {{safe: unknown, changed: boolean}}
 */
export function scrubParsed(value, values) {
  let changed = false;
  const safe = mapStrings(value, (text, path) => {
    const out = scrubField(text, path, values);
    changed ||= out !== text;
    return out;
  });
  return { safe, changed };
}

/**
 * `scrubParsed` for a whole reply. A reply with nothing to remove is returned as it came.
 * @param {string} text
 * @param {unknown} body `text` parsed, or undefined when it is not JSON
 * @param {string[]} values
 */
export function scrubReply(text, body, values) {
  if (body === undefined) return removeValues(text, values);
  if (!mayChange(text, values)) return text;
  const { safe, changed } = scrubParsed(body, values);
  return changed ? JSON.stringify(safe) : text;
}

const BASE64_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_SECRET_CHARS = /^[A-Za-z0-9+/=]+$/;
const MIN_MEDIA_SECRET_LENGTH = 8;

/**
 * Scrub configured secrets from a base64 media/image payload without corrupting genuine binary
 * blobs with short accidental matches: valid multi-byte base64 blobs (>= 64 chars, multiple of 4)
 * are scanned for configured base64-alphabet secrets of length >= 8; all other strings run full
 * configured-value redaction.
 * @param {string} text @param {string[]} values
 */
export function scrubMediaData(text, values) {
  const isPlausibleBlob = text.length >= 64 && text.length % 4 === 0 && BASE64_BLOB.test(text);
  if (!isPlausibleBlob) return removeValues(text, values);
  const candidates = values.filter((v) => v.length >= MIN_MEDIA_SECRET_LENGTH && BASE64_SECRET_CHARS.test(v));
  return candidates.length ? removeValues(text, candidates) : text;
}

const DELTA = /^\/choices\/\d+\/delta\/(?:.*\/)?([^/]+)$/;
/** Delta fields sent whole; a client joins the pieces of every other one. */
const WHOLE_FIELDS = new Set(['role', 'type', 'id', 'name', 'thought_signature']);
/** Maximum trailing printable-ASCII token kept per joined stream field (covers JSON-escaped 512-char provider keys). */
const MAX_STREAM_HOLD = 1024;
/** Short trailing tokens released when a choice switches to another field without inspecting secrets. */
const FIELD_SWITCH_RELEASE_MAX = 16;
/** @param {string | null} path */
const isJoined = (path) => {
  const field = path === null ? null : DELTA.exec(path);
  return field !== null && !WHOLE_FIELDS.has(field[1]);
};

/**
 * Secret-independent holdback boundary: release everything through the last delimiter (whitespace,
 * control character, or non-ASCII), keeping only the trailing contiguous printable-ASCII token up
 * to MAX_STREAM_HOLD characters so split configured values are redacted without a prefix oracle.
 * @param {string} text
 */
function safeEnd(text) {
  let end = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) {
      end = i + 1;
      break;
    }
  }
  return Math.max(end, text.length - MAX_STREAM_HOLD);
}

/**
 * Remove the configured values from a chat.completion.chunk stream, also when a value is split
 * across events. Buffering decisions depend only on public token boundaries and fixed lengths,
 * never on `values`, so chunk coalescing and timing cannot reveal secret prefixes. Events keep
 * their order, and comments (keep-alives) never wait.
 *
 * When a choice moves on to another field (thinking to text, text to tool call), a short trailing
 * token (<= FIELD_SWITCH_RELEASE_MAX) is released so it cannot hold back the rest of the reply.
 * The scrubber remembers it: if the field resumes and completes a configured value, the rest of
 * the value is removed. When `finish_reason` is set on a choice, its fields are decided at once.
 * @param {string[]} values from a redactor: longest first
 */
export function createStreamScrubber(values) {
  /**
   * @typedef {{text: string, out: string, event: StreamEvent}} Piece one event's text of one field; `out` is what is sent
   * @typedef {{block: string, json: unknown, pieces: Piece[], undecided: number}} StreamEvent
   * @typedef {{tail: string, owners: {piece: Piece | null, length: number}[]}} Field `tail` is the
   *   held trailing token of the field; `owners` says which piece each part of it came from, null
   *   once that part was sent
   */
  /** @type {StreamEvent[]} */
  const queue = [];
  /** @type {Map<string, Field>} */
  const fields = new Map();

  /** Decide the field's text up to the secret-independent boundary, or all of it at the end. @param {Field} field @param {boolean} [ended] */
  function decide(field, ended = false) {
    const { tail, owners } = field;
    const spans = findValues(tail, values).map((span) => ({ ...span, marked: false }));
    let upTo = ended ? tail.length : safeEnd(tail);
    for (const { start, end } of spans) if (start < upTo && upTo < end) upTo = start;
    let from = 0;
    while (owners.length && from < upTo) {
      const [{ piece, length }] = owners;
      const to = Math.min(from + length, upTo);
      if (piece) {
        let at = from;
        for (const span of spans) {
          if (span.end <= at || span.start >= to) continue;
          piece.out += tail.slice(at, Math.max(at, span.start));
          if (!span.marked) piece.out += REDACTED;
          span.marked = true;
          at = Math.min(span.end, to);
        }
        piece.out += tail.slice(at, to);
      }
      if (from + length > to) {
        owners[0].length = from + length - to;
        break;
      }
      if (piece) piece.event.undecided--;
      owners.shift();
      from = to;
    }
    field.tail = tail.slice(upTo);
  }

  /** Send the field's tail (redacting any complete configured values already present) and remember it. @param {Field} field */
  function release(field) {
    const { tail, owners } = field;
    const spans = findValues(tail, values).map((span) => ({ ...span, marked: false }));
    let from = 0;
    for (const owner of owners) {
      const to = from + owner.length;
      if (owner.piece) {
        let at = from;
        for (const span of spans) {
          if (span.end <= at || span.start >= to) continue;
          owner.piece.out += tail.slice(at, Math.max(at, span.start));
          if (!span.marked) owner.piece.out += REDACTED;
          span.marked = true;
          at = Math.min(span.end, to);
        }
        owner.piece.out += tail.slice(at, to);
        owner.piece.event.undecided--;
        owner.piece = null;
      }
      from = to;
    }
  }

  /** @param {StreamEvent} event */
  function render({ block, json, pieces }) {
    if (!mayChange(block, values) && pieces.every((p) => p.out === p.text)) return block;
    if (json === undefined) return removeValues(block, values);
    let next = 0;
    let changed = false;
    const safe = mapStrings(json, (text, path) => {
      const out = isJoined(path) ? pieces[next++].out : scrubField(text, path, values);
      changed ||= out !== text;
      return out;
    });
    const lines = block.slice(0, -2).split('\n');
    const other = lines.filter((line) => !line.startsWith('data: ')).map((line) => removeValues(line, values));
    const data = changed ? [`data: ${JSON.stringify(safe)}`] : lines.filter((line) => line.startsWith('data: '));
    return `${[...other, ...data].join('\n')}\n\n`;
  }

  function sendDecided() {
    let out = '';
    while (queue.length && queue[0].undecided === 0) out += render(/** @type {StreamEvent} */ (queue.shift()));
    return out;
  }

  return {
    /** @param {string} block one event or comment, as serialized by sse.js @returns {string} what can be sent now */
    push(block) {
      if (block.startsWith(':')) return removeValues(block, values);
      const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        json = undefined;
      }
      /** @type {StreamEvent} */
      const event = { block, json, pieces: [], undecided: 0 };
      queue.push(event);
      const extended = new Set();
      const extendedChoices = new Set();
      mapStrings(json, (text, path) => {
        if (path === null || !isJoined(path)) return text;
        const piece = { text, out: '', event };
        event.pieces.push(piece);
        if (text === '') {
          const existing = fields.get(path);
          if (existing) extended.add(existing);
          return text;
        }
        const field = fields.get(path) ?? { tail: '', owners: [] };
        fields.set(path, field);
        extended.add(field);
        const choiceMatch = /^\/choices\/\d+\//.exec(path);
        if (choiceMatch) extendedChoices.add(choiceMatch[0]);
        event.undecided++;
        field.tail += text;
        field.owners.push({ piece, length: text.length });
        decide(field);
        return text;
      });
      const choices = Array.isArray(/** @type {any} */ (json)?.choices) ? /** @type {any} */ (json).choices : [];
      choices.forEach((/** @type {any} */ choice, /** @type {number} */ i) => {
        const prefix = `/choices/${Number.isInteger(choice?.index) ? choice.index : i}/`;
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
          for (const [path, field] of fields) {
            if (path.startsWith(prefix)) decide(field, true);
          }
          return;
        }
        if (!extendedChoices.has(prefix)) return;
        for (const [path, field] of fields) {
          if (!path.startsWith(prefix) || path.endsWith('/function/arguments') || extended.has(field)) continue;
          if (field.tail.length <= FIELD_SWITCH_RELEASE_MAX) release(field);
        }
      });
      return sendDecided();
    },
    /** The stream is over: decide and send everything that still waits. @returns {string} */
    end() {
      for (const field of fields.values()) decide(field, true);
      return sendDecided();
    },
  };
}
