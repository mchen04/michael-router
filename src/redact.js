// Secret scrubbers. Both remove the configured values: provider keys, ROUTER_SECRET,
// ROUTER_FORWARD_SECRET, passwords and their hashes, database URLs, the presented bearer.
//
// `scrub` is for text about a request (error messages, logs, usage labels) and also removes
// anything shaped like a key. Successful model replies go through `scrubReply` and
// `createStreamScrubber`, which remove the configured values only: links, ids and sealed provider
// data (`encrypted_content`) have the shape of a key and must arrive unchanged.

import { Buffer } from 'node:buffer';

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

/** @param {string} v @param {Set<string>} normSeen @param {string[]} out */
function addNormalized(v, normSeen, out) {
  if (!normSeen.has(v)) {
    normSeen.add(v);
    out.push(v);
  }
  const escaped = JSON.stringify(v).slice(1, -1);
  if (!normSeen.has(escaped)) {
    normSeen.add(escaped);
    out.push(escaped);
  }
}

/**
 * The stretches of `text` that configured values cover, in order, joined where values overlap.
 * Returns null when nothing matches (zero allocations on the clean path).
 * @param {string} text @param {string[]} values
 * @returns {{start: number, end: number}[] | null}
 */
function findValues(text, values) {
  /** @type {{start: number, end: number}[] | null} */
  let found = null;
  for (let k = 0; k < values.length; k++) {
    const v = values[k];
    if (v.length === 0 || v.length > text.length) continue;
    let i = text.indexOf(v);
    if (i === -1) continue;
    found ??= [];
    for (; i !== -1; i = text.indexOf(v, i + 1)) found.push({ start: i, end: i + v.length });
  }
  if (found === null) return null;
  if (found.length === 1) return found;
  found.sort((a, b) => a.start - b.start);
  /** @type {{start: number, end: number}[]} */
  const spans = [found[0]];
  for (let k = 1; k < found.length; k++) {
    const span = found[k];
    const last = spans[spans.length - 1];
    if (span.start < last.end) last.end = Math.max(last.end, span.end);
    else spans.push(span);
  }
  return spans;
}

/** @param {string} text @param {string[]} values */
function removeValues(text, values) {
  if (values.length === 0 || text.length === 0) return text;
  const spans = findValues(text, values);
  if (spans === null) return text;
  let out = '';
  let at = 0;
  for (let i = 0; i < spans.length; i++) {
    const { start, end } = spans[i];
    out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return out + text.slice(at);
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
 * @param {string[]} list
 * @param {Set<string>} rawSeen
 * @param {Set<string>} normSeen
 */
function makeRedactor(list, rawSeen, normSeen) {
  const redactor = {
    values: list,
    /** @param {Iterable<unknown>} extra */
    with(extra) {
      if (!extra) return redactor;
      /** @type {string[] | null} */
      let added = null;
      /** @type {Set<string> | null} */
      let nextRaw = null;
      /** @type {Set<string> | null} */
      let nextNorm = null;
      for (const v of extra) {
        if (typeof v !== 'string' || v.length < MIN_VALUE_LENGTH || rawSeen.has(v)) continue;
        if (nextRaw === null) {
          nextRaw = new Set(rawSeen);
          nextNorm = new Set(normSeen);
          added = [];
        }
        if (nextRaw.has(v)) continue;
        nextRaw.add(v);
        addNormalized(v, /** @type {Set<string>} */ (nextNorm), /** @type {string[]} */ (added));
      }
      if (added === null) return redactor;
      const nextList = added.length ? [...list, ...added].sort((a, b) => b.length - a.length) : list;
      return makeRedactor(nextList, /** @type {Set<string>} */ (nextRaw), /** @type {Set<string>} */ (nextNorm));
    },
    /** @param {unknown} text */
    scrub(text) {
      return scrub(text, list);
    },
  };
  return redactor;
}

/**
 * @param {unknown[]} [values]
 */
export function createRedactor(values = []) {
  const rawSeen = new Set();
  const normSeen = new Set();
  /** @type {string[]} */
  const list = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== 'string' || v.length < MIN_VALUE_LENGTH || rawSeen.has(v)) continue;
    rawSeen.add(v);
    addNormalized(v, normSeen, list);
  }
  list.sort((a, b) => b.length - a.length);
  return makeRedactor(list, rawSeen, normSeen);
}

/** Safe own data property definition that never invokes Object.prototype.__proto__. @param {Record<string, unknown>} obj @param {string} key @param {unknown} value */
function setOwn(obj, key, value) {
  if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

/**
 * Canonical non-negative integer index for a `choices` element, or -1 if its explicit `index` is
 * negative or outside safe integer range. Shared by `hasErrorField`, `scrubNode`, `walkDelta`, and
 * stream rendering so every path agrees on choice indexing.
 * @param {any} choice @param {number} fallback
 */
function choiceIndex(choice, fallback) {
  if (choice && typeof choice === 'object' && !Array.isArray(choice) && Number.isInteger(choice.index)) {
    return Number.isSafeInteger(choice.index) && choice.index >= 0 ? choice.index : -1;
  }
  return fallback;
}

/** Whether any secret contains `"`, `\`, or a control character that JSON escapes other than `\u` / `\/` can produce. @param {string[]} values */
function hasEscapableSecret(values) {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    for (let j = 0; j < v.length; j++) {
      const c = v.charCodeAt(j);
      if (c === 0x22 || c === 0x5c || c < 0x20) return true;
    }
  }
  return false;
}

/** Whether a parsed JSON reply carries a non-null top-level or choice-level `error` field. @param {unknown} body */
function hasErrorField(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = /** @type {Record<string, any>} */ (body);
  if (obj.error !== undefined && obj.error !== null) return true;
  if (Array.isArray(obj.choices)) {
    for (let i = 0; i < obj.choices.length; i++) {
      const c = obj.choices[i];
      if (c && typeof c === 'object' && !Array.isArray(c) && c.error !== undefined && c.error !== null && choiceIndex(c, i) >= 0) {
        return true;
      }
    }
  }
  return false;
}

/** Whether scrubbing could change a string in this JSON text; avoids cloning on clean `\n`/`\"` prose and `"error":null`. @param {string} text @param {unknown} body @param {string[]} values @param {boolean} escapable */
function mayChangeJson(text, body, values, escapable) {
  if (hasErrorField(body)) return true;
  if (values.length === 0) return false;
  if (escapable ? text.includes('\\') : text.includes('\\u') || text.includes('\\/')) return true;
  for (let i = 0; i < values.length; i++) if (text.includes(values[i])) return true;
  return false;
}

// Structural copy-on-write scrubber shared by `scrubParsed` and `createStreamScrubber.render`.
// States: 0 = root, 1 = root.choices array, 2 = inside error subtree, 3 = choices[>=0] element,
// 4 = normal, 5 = inside choices[>=0].delta (only entered when `takePiece` is provided).
/**
 * @param {unknown} value
 * @param {string[]} values
 * @param {number} state
 * @param {string} lastKey
 * @param {(() => string) | null} takePiece
 * @returns {{safe: unknown, changed: boolean}}
 */
function scrubNode(value, values, state, lastKey = '', takePiece = null) {
  if (typeof value === 'string') {
    const out = state === 5 && !WHOLE_FIELDS.has(lastKey)
      ? /** @type {() => string} */ (takePiece)()
      : state === 2
        ? scrub(value, values)
        : removeValues(value, values);
    return { safe: out, changed: out !== value };
  }
  if (Array.isArray(value)) {
    /** @type {unknown[] | null} */
    let copy = null;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const nextState = state === 2 ? 2 : state === 5 ? 5 : state === 1 && choiceIndex(item, i) >= 0 ? 3 : 4;
      const nextKey = state === 5 ? String(Number.isInteger(item?.index) ? item.index : i) : '';
      const res = scrubNode(item, values, nextState, nextKey, takePiece);
      if (res.changed && copy === null) copy = value.slice(0, i);
      if (copy !== null) copy.push(res.safe);
    }
    return copy === null ? { safe: value, changed: false } : { safe: copy, changed: true };
  }
  if (value && typeof value === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(obj);
    /** @type {Record<string, unknown> | null} */
    let copy = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const safeKey = removeValues(key, values);
      const nextState =
        state === 2
          ? 2
          : state === 5
            ? 5
            : (state === 0 || state === 3) && key === 'error'
              ? 2
              : state === 0 && key === 'choices'
                ? 1
                : state === 3 && key === 'delta' && takePiece !== null && obj[key] && typeof obj[key] === 'object'
                  ? 5
                  : 4;
      const res = scrubNode(obj[key], values, nextState, nextState === 5 ? key : '', takePiece);
      if ((safeKey !== key || res.changed) && copy === null) {
        copy = {};
        for (let j = 0; j < i; j++) setOwn(copy, keys[j], obj[keys[j]]);
      }
      if (copy !== null) setOwn(copy, safeKey, res.safe);
    }
    return copy === null ? { safe: value, changed: false } : { safe: copy, changed: true };
  }
  return { safe: value, changed: false };
}

/**
 * Remove the configured values from a parsed reply, and anything shaped like a key from its error.
 * Copy-on-write: returns the input unchanged with zero object allocations when nothing matches.
 * @param {unknown} value @param {string[]} values
 * @returns {{safe: unknown, changed: boolean}}
 */
export function scrubParsed(value, values) {
  return scrubNode(value, values, 0);
}

/**
 * `scrubParsed` for a whole reply. A reply with nothing to remove is returned as it came.
 * @param {string} text
 * @param {unknown} body `text` parsed, or undefined when it is not JSON
 * @param {string[]} values
 */
export function scrubReply(text, body, values) {
  if (body === undefined) return removeValues(text, values);
  if (!mayChangeJson(text, body, values, hasEscapableSecret(values))) return text;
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
 * @param {string} text @param {string[]} values @param {boolean} [validBase64] caller already verified strict base64
 */
export function scrubMediaData(text, values, validBase64 = false) {
  const isPlausibleBlob = text.length >= 64 && text.length % 4 === 0 && (validBase64 || BASE64_BLOB.test(text));
  if (!isPlausibleBlob) return removeValues(text, values);
  const candidates = values.filter((v) => v.length >= MIN_MEDIA_SECRET_LENGTH && BASE64_SECRET_CHARS.test(v));
  return candidates.length ? removeValues(text, candidates) : text;
}

/** Delta fields sent whole; a client joins the pieces of every other one. */
const WHOLE_FIELDS = new Set(['role', 'type', 'id', 'name', 'thought_signature']);
/** Maximum trailing printable-ASCII token kept per joined stream field (covers JSON-escaped 512-char provider keys). */
const MAX_STREAM_HOLD = 1024;
/** Short trailing tokens released when a choice switches to another field without inspecting secrets. */
const FIELD_SWITCH_RELEASE_MAX = 16;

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
 * Zero-allocation walk over joined string leaves inside a single `choices[i].delta`, matching
 * `mapStrings` traversal order and `DELTA` / `WHOLE_FIELDS` filtering.
 * @param {unknown} value @param {string} path @param {string} lastKey @param {(text: string, path: string) => void} onJoined
 */
function walkDelta(value, path, lastKey, onJoined) {
  if (typeof value === 'string') {
    if (!WHOLE_FIELDS.has(lastKey)) onJoined(value, path);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const seg = String(Number.isInteger(item?.index) ? item.index : i);
      walkDelta(item, `${path}/${seg}`, seg, onJoined);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const key in value) {
      if (Object.hasOwn(value, key)) walkDelta(/** @type {Record<string, unknown>} */ (value)[key], `${path}/${key}`, key, onJoined);
    }
  }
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
   * @typedef {{tail: string, owners: {piece: Piece | null, length: number}[], head: number}} Field `tail` is the
   *   held trailing token of the field; `owners` says which piece each part of it came from, null
   *   once that part was sent
   */
  /** @type {StreamEvent[]} */
  const queue = [];
  let qHead = 0;
  /** @type {Map<string, Field>} */
  const fields = new Map();
  const escapable = hasEscapableSecret(values);

  /**
   * Append `tail.slice(from, to)` to `piece.out`, replacing each matched span once with REDACTED.
   * @param {Piece} piece @param {string} tail @param {number} from @param {number} to
   * @param {{start: number, end: number, marked: boolean}[] | null} spans
   */
  function writeRedacted(piece, tail, from, to, spans) {
    if (spans === null) {
      piece.out += tail.slice(from, to);
      return;
    }
    let at = from;
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      if (span.end <= at || span.start >= to) continue;
      piece.out += tail.slice(at, Math.max(at, span.start));
      if (!span.marked) piece.out += REDACTED;
      span.marked = true;
      at = Math.min(span.end, to);
    }
    piece.out += tail.slice(at, to);
  }

  /** Decide the field's text up to the secret-independent boundary, or all of it at the end. @param {Field} field @param {boolean} [ended] */
  function decide(field, ended = false) {
    const { tail, owners } = field;
    const rawSpans = values.length && tail.length >= MIN_VALUE_LENGTH ? findValues(tail, values) : null;
    const spans = rawSpans ? rawSpans.map((span) => ({ start: span.start, end: span.end, marked: false })) : null;
    let upTo = ended ? tail.length : safeEnd(tail);
    if (spans !== null) {
      for (let i = 0; i < spans.length; i++) {
        if (spans[i].start < upTo && upTo < spans[i].end) upTo = spans[i].start;
      }
    }
    let from = 0;
    while (field.head < owners.length && from < upTo) {
      const owner = owners[field.head];
      const { piece, length } = owner;
      const to = Math.min(from + length, upTo);
      if (piece) writeRedacted(piece, tail, from, to, spans);
      if (from + length > to) {
        owner.length = from + length - to;
        break;
      }
      if (piece) piece.event.undecided--;
      field.head++;
      from = to;
    }
    if (field.head === owners.length) {
      owners.length = 0;
      field.head = 0;
    } else if (field.head >= 64 && field.head * 2 >= owners.length) {
      owners.splice(0, field.head);
      field.head = 0;
    }
    field.tail = tail.slice(upTo);
  }

  /** Send the field's tail (redacting any complete configured values already present) and remember it. @param {Field} field */
  function release(field) {
    const { tail, owners } = field;
    const rawSpans = values.length && tail.length >= MIN_VALUE_LENGTH ? findValues(tail, values) : null;
    const spans = rawSpans ? rawSpans.map((span) => ({ start: span.start, end: span.end, marked: false })) : null;
    let from = 0;
    for (let i = field.head; i < owners.length; i++) {
      const owner = owners[i];
      const to = from + owner.length;
      if (owner.piece) {
        writeRedacted(owner.piece, tail, from, to, spans);
        owner.piece.event.undecided--;
        owner.piece = null;
      }
      from = to;
    }
  }

  /** @param {StreamEvent} event */
  function render({ block, json, pieces }) {
    if (json === undefined) return removeValues(block, values);
    let pieceChanged = false;
    for (let i = 0; i < pieces.length; i++) {
      if (pieces[i].out !== pieces[i].text) {
        pieceChanged = true;
        break;
      }
    }
    if (!pieceChanged && !mayChangeJson(block, json, values, escapable)) return block;
    let next = 0;
    const { safe, changed } = scrubNode(json, values, 0, '', () => pieces[next++].out);
    const lines = block.slice(0, -2).split('\n');
    const other = lines.filter((line) => !line.startsWith('data: ')).map((line) => removeValues(line, values));
    const data = changed ? [`data: ${JSON.stringify(safe)}`] : lines.filter((line) => line.startsWith('data: '));
    return `${[...other, ...data].join('\n')}\n\n`;
  }

  function sendDecided() {
    let out = '';
    while (qHead < queue.length && queue[qHead].undecided === 0) out += render(queue[qHead++]);
    if (qHead === queue.length) {
      queue.length = 0;
      qHead = 0;
    } else if (qHead >= 64 && qHead * 2 >= queue.length) {
      queue.splice(0, qHead);
      qHead = 0;
    }
    return out;
  }

  return {
    /** @param {string} block one event or comment, as serialized by sse.js @param {unknown} [parsedJson] optional pre-parsed event JSON @returns {string} what can be sent now */
    push(block, parsedJson) {
      if (block.startsWith(':')) return removeValues(block, values);
      let json = parsedJson;
      if (json === undefined) {
        const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        try {
          json = JSON.parse(data);
        } catch {
          json = undefined;
        }
      }
      /** @type {StreamEvent} */
      const event = { block, json, pieces: [], undecided: 0 };
      queue.push(event);
      const choices = json && typeof json === 'object' && !Array.isArray(json) && Array.isArray(/** @type {any} */ (json).choices)
        ? /** @type {any[]} */ (/** @type {any} */ (json).choices)
        : null;
      if (choices !== null && choices.length > 0) {
        /** @type {Set<Field> | null} */
        let extended = null;
        /** @type {Set<string> | null} */
        let extendedChoices = null;
        for (let i = 0; i < choices.length; i++) {
          const choice = choices[i];
          if (!choice || typeof choice !== 'object' || Array.isArray(choice)) continue;
          const idx = choiceIndex(choice, i);
          if (idx < 0) continue;
          const delta = choice.delta;
          if (delta && typeof delta === 'object') {
            const prefix = `/choices/${idx}/`;
            walkDelta(delta, `/choices/${idx}/delta`, 'delta', (text, path) => {
              const piece = { text, out: '', event };
              event.pieces.push(piece);
              if (text === '') {
                const existing = fields.get(path);
                if (existing) (extended ??= new Set()).add(existing);
                return;
              }
              let field = fields.get(path);
              if (field === undefined) {
                field = { tail: '', owners: [], head: 0 };
                fields.set(path, field);
              }
              (extended ??= new Set()).add(field);
              (extendedChoices ??= new Set()).add(prefix);
              event.undecided++;
              field.tail += text;
              field.owners.push({ piece, length: text.length });
              decide(field);
            });
          }
        }
        for (let i = 0; i < choices.length; i++) {
          const choice = choices[i];
          const idx = choiceIndex(choice, i);
          if (idx < 0) continue;
          const prefix = `/choices/${idx}/`;
          if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
            for (const [path, field] of fields) {
              if (path.startsWith(prefix)) decide(field, true);
            }
            continue;
          }
          if (extendedChoices === null || !extendedChoices.has(prefix)) continue;
          for (const [path, field] of fields) {
            if (!path.startsWith(prefix) || path.endsWith('/function/arguments') || (extended !== null && extended.has(field))) continue;
            if (field.tail.length <= FIELD_SWITCH_RELEASE_MAX) release(field);
          }
        }
      }
      return sendDecided();
    },
    /** The stream is over: decide and send everything that still waits. @returns {string} */
    end() {
      for (const field of fields.values()) decide(field, true);
      return sendDecided();
    },
  };
}
