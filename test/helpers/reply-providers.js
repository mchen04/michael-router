// One local server that answers as every provider with the reply a test gives it, whole or as a
// stream cut where the test says. dev/fake-providers.js owns fixed replies and error scenarios;
// this owns replies whose exact text matters.
import { createServer } from 'node:http';

/** Provider, the router's variable prefix, a model name it routes to that provider. */
export const REPLY_PROVIDERS = Object.freeze([
  ['claude', 'ANTHROPIC', 'claude-opus-5-6'],
  ['openai', 'OPENAI', 'gpt-6-astra'],
  ['gemini', 'GEMINI', 'gemini-3.5-flash-lite'],
  ['openrouter', 'OPENROUTER', 'openrouter/free'],
  ['morph', 'MORPH', 'kimi-k3.1-pro'],
]);

/**
 * @typedef {{thinking?: string, text?: string, args?: string}} Reply `args` is a tool call's JSON text
 * @typedef {['thinking' | 'text' | 'args', string]} Piece one streamed piece of a reply
 */

/** @param {unknown} data @param {string} [event] */
const frame = (data, event) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

/** The provider's whole success body. @param {string} provider @param {Reply} reply */
export function wholeReply(provider, { thinking, text = '', args }) {
  if (provider === 'claude') {
    const content = [];
    if (thinking !== undefined) content.push({ type: 'thinking', thinking, signature: 'sig' });
    content.push({ type: 'text', text });
    if (args !== undefined) content.push({ type: 'tool_use', id: 'toolu_1', name: 'save_link', input: JSON.parse(args) });
    return JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content, stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 9 } });
  }
  /** @type {Record<string, unknown>} */
  const message = { role: 'assistant', content: text };
  if (thinking !== undefined) message.reasoning_content = thinking;
  if (args !== undefined) message.tool_calls = [{ id: 'call_1', type: 'function', function: { name: 'save_link', arguments: args } }];
  return JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', created: 1798000000, model: 'upstream', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 9, total_tokens: 18 } });
}

/** The provider's stream, one frame per piece. @param {string} provider @param {Piece[]} pieces @returns {string[]} */
export function replyFrames(provider, pieces) {
  if (provider !== 'claude') {
    /** @param {Record<string, unknown>} delta @param {string | null} [finish] */
    const chunk = (delta, finish = null) => frame({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1798000000, model: 'upstream', choices: [{ index: 0, delta, finish_reason: finish }] });
    let called = false;
    return [
      chunk({ role: 'assistant', content: '' }),
      ...pieces.map(([field, piece]) => {
        if (field === 'text') return chunk({ content: piece });
        if (field === 'thinking') return chunk({ reasoning_content: piece });
        const start = called ? {} : { id: 'call_1', type: 'function' };
        const name = called ? {} : { name: 'save_link' };
        called = true;
        return chunk({ tool_calls: [{ index: 0, ...start, function: { ...name, arguments: piece } }] });
      }),
      chunk({}, 'stop'),
      frame('[DONE]'),
    ];
  }
  const BLOCK = { thinking: { type: 'thinking', thinking: '', signature: '' }, text: { type: 'text', text: '' }, args: { type: 'tool_use', id: 'toolu_1', name: 'save_link', input: {} } };
  const delta = {
    thinking: (/** @type {string} */ thinking) => ({ type: 'thinking_delta', thinking }),
    text: (/** @type {string} */ text) => ({ type: 'text_delta', text }),
    args: (/** @type {string} */ partial_json) => ({ type: 'input_json_delta', partial_json }),
  };
  const frames = [frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 9, output_tokens: 1 } } }, 'message_start')];
  let index = -1;
  pieces.forEach(([field, piece], i) => {
    if (field !== pieces[i - 1]?.[0]) frames.push(frame({ type: 'content_block_start', index: ++index, content_block: BLOCK[field] }, 'content_block_start'));
    frames.push(frame({ type: 'content_block_delta', index, delta: delta[field](piece) }, 'content_block_delta'));
    if (field !== pieces[i + 1]?.[0]) frames.push(frame({ type: 'content_block_stop', index }, 'content_block_stop'));
  });
  frames.push(frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } }, 'message_delta'), frame({ type: 'message_stop' }, 'message_stop'));
  return frames;
}

/** The provider's error object inside a stream. @param {string} provider @param {string} message */
export const errorFrame = (provider, message) =>
  provider === 'claude' ? frame({ type: 'error', error: { type: 'overloaded_error', message } }, 'error') : frame({ error: { code: 'server_error', message } });

/** Cut `text` into pieces of `size`. @param {string} text @param {number} size */
export const cut = (text, size) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/**
 * The reply a client puts together from what the router sent it.
 * @param {string} body @param {boolean} stream
 */
export function readReply(body, stream) {
  const reply = { thinking: '', text: '', args: '' };
  /** @type {any[]} */
  const parts = stream
    ? body.split('\n').filter((line) => line.startsWith('data: {')).flatMap((line) => JSON.parse(line.slice(6)).choices ?? []).map((c) => c.delta)
    : JSON.parse(body).choices.map((/** @type {any} */ c) => c.message);
  for (const part of parts) {
    reply.thinking += part.reasoning_content ?? '';
    reply.text += part.content ?? '';
    for (const call of part.tool_calls ?? []) reply.args += call.function?.arguments ?? '';
  }
  return reply;
}

/**
 * @typedef {{path: string, body: any}} ProviderRequest
 * @typedef {{status?: number, body?: string, frames?: string[], stepMs?: number}} Answer a JSON body, or the frames of an event stream
 */
export async function startReplyProviders() {
  /** @type {(request: ProviderRequest) => Answer} */
  let answer = () => ({ status: 500, body: '{}' });
  /** @type {ProviderRequest[]} */
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const request = { path: String(req.url), body: JSON.parse(raw) };
    requests.push(request);
    const { status = 200, body, frames, stepMs = 0 } = answer(request);
    res.writeHead(status, { 'content-type': frames ? 'text/event-stream' : 'application/json' });
    for (const f of frames ?? []) {
      res.write(f);
      if (stepMs) await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return {
    /** Router variables that send every provider here. */
    env: Object.fromEntries(REPLY_PROVIDERS.map(([, name]) => [`${name}_BASE_URL`, url])),
    requests,
    /** @param {typeof answer} next */
    answer(next) {
      answer = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
