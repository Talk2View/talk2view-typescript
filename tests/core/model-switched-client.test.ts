/**
 * The client side of the retired-model fallback. On `model_switched` the client
 * emits `modelSwitched`, and from then on sends the replacement wherever the
 * retired id would have gone: the next turn, a retry, a new chat's session.
 * The caller's config is never changed. With no switch, every body is the
 * one 0.28.0 sends.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ModelSwitched } from '../../src/types';

const request = vi.fn();
const streamRequest = vi.fn();
const reRegister = vi.fn();

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return { request, streamRequest }; }),
}));

vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () { return {
    onAuthStateChange: vi.fn(),
    getUser: vi.fn().mockReturnValue(null),
  }; }),
}));

vi.mock('../../src/tools', () => ({
  T2VTools: vi.fn().mockImplementation(function () { return {
    reRegister,
    checkPermission: vi.fn().mockResolvedValue({ action: 'allow' }),
    hasHandler: vi.fn().mockReturnValue(false),
    executeToolCall: vi.fn(),
    getDescription: vi.fn().mockReturnValue(undefined),
  }; }),
  stripNullArgs: vi.fn((args: unknown) => args),
}));

import { Talk2View } from '../../src/index';

const LLM_WIRE = {
  kind: 'llm', reason: 'retired', from: 'gemini-4-argon', to: 'gemini-4-hydrogen-private', to_effort: 'low', source: 'request',
};
const LLM_SWITCH: ModelSwitched = {
  kind: 'llm', reason: 'retired', from: 'gemini-4-argon', to: 'gemini-4-hydrogen-private', toEffort: 'low', source: 'request',
};
const IMAGE_WIRE = {
  kind: 'image', reason: 'retired', from: 'gemini-3.1-flash-image', to: 'gemini-3-pro-image', source: 'request',
};

const base = { id: 't', object: 'chat.completion.chunk', created: 0, model: 'm', thread_id: 'th' };
const switchChunk = (wire: object = LLM_WIRE) =>
  ({ ...base, choices: [{ index: 0, delta: {} }], model_switched: wire }) as unknown as ChatCompletionChunk;
const textChunk = (content: string): ChatCompletionChunk =>
  ({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const stopChunk = (): ChatCompletionChunk => ({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
const errorChunk = (): ChatCompletionChunk =>
  ({ ...base, choices: [{ index: 0, delta: {} }], error: { type: 'internal_error', message: 'Something went wrong' } } as unknown as ChatCompletionChunk);

function yieldingStream(...chunks: ChatCompletionChunk[]) {
  return async function* () {
    for (const chunk of chunks) yield chunk;
  };
}

/** A stream that yields these chunks, then fails like a dropped connection. */
function failingStream(...chunks: ChatCompletionChunk[]) {
  return async function* () {
    for (const chunk of chunks) yield chunk;
    throw new Error('network down');
  };
}

const sessionBodies = () => request.mock.calls.filter((c) => c[0] === '/v1/sessions').map((c) => JSON.parse(c[1].body));
const turnBody = (i: number) => streamRequest.mock.calls[i]![1];

/** Each `/v1/sessions` answer: the plain one unless a test queues another. */
let sessionAnswer: (n: number) => object;

beforeEach(() => {
  vi.clearAllMocks();
  streamRequest.mockReset();
  reRegister.mockResolvedValue(null);
  sessionAnswer = (n) => ({ session_id: `s${n}`, thread_id: `th${n}`, model: 'm' });
  request.mockImplementation(async (endpoint: string) => {
    if (endpoint === '/v1/sessions') {
      return sessionAnswer(request.mock.calls.filter((c) => c[0] === '/v1/sessions').length);
    }
    return {};
  });
});

const newClient = (extra: object = {}) =>
  new Talk2View({ partnerKey: 'pk', baseUrl: 'http://localhost', anonymousAutoStart: false, ...extra });

describe('the modelSwitched event', () => {
  it('emits modelSwitched from a stream', async () => {
    streamRequest.mockImplementation(yieldingStream(switchChunk(), textChunk('Hi'), stopChunk()));
    const t2v = newClient();
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi', { model: 'gemini-4-argon' });
    expect(seen).toEqual([LLM_SWITCH]);
    expect(t2v.messages.at(-1)!.content).toBe('Hi');
  });

  it('emits modelSwitched from session create', async () => {
    sessionAnswer = (n) => ({ session_id: `s${n}`, thread_id: `th${n}`, model: 'gemini-4-hydrogen-private', model_switched: { ...LLM_WIRE, source: 'session' } });
    streamRequest.mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient({ model: 'gemini-4-argon' });
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi');
    expect(seen).toEqual([{ ...LLM_SWITCH, source: 'session' }]);
    // The turn on that session already sends the replacement.
    expect(turnBody(0)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('ignores an unreadable model_switched, and the turn goes on', async () => {
    streamRequest.mockImplementation(yieldingStream(switchChunk({ ...LLM_WIRE, to: null }), textChunk('Hi'), stopChunk()));
    const t2v = newClient();
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi', { model: 'gemini-4-argon' });
    await t2v.sendMessage('again', { model: 'gemini-4-argon' });
    expect(seen).toEqual([]);
    expect(t2v.error).toBeNull();
    expect(turnBody(1).model).toBe('gemini-4-argon');
  });
});

describe('sending the replacement', () => {
  it('the next turn sends the replacement (sendMessage)', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    await t2v.sendMessage('hi', { model: 'gemini-4-argon', reasoningEffort: 'high' });
    await t2v.sendMessage('again', { model: 'gemini-4-argon', reasoningEffort: 'high' });
    expect(turnBody(1).model).toBe('gemini-4-hydrogen-private');
    expect(turnBody(1).reasoning_effort).toBe('low');
  });

  it('the next turn sends the replacement (chat)', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    for await (const _ of t2v.chat('hi', { model: 'gemini-4-argon', reasoningEffort: 'high' })) { /* drain */ }
    for await (const _ of t2v.chat('again', { model: 'gemini-4-argon', reasoningEffort: 'high' })) { /* drain */ }
    expect(turnBody(1).model).toBe('gemini-4-hydrogen-private');
    expect(turnBody(1).reasoning_effort).toBe('low');
  });

  it('a caller that names the retired id every turn sends the replacement from the second turn on', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    for (let i = 0; i < 3; i++) {
      for await (const _ of t2v.chat(`turn ${i}`, { model: 'gemini-4-argon' })) { /* drain */ }
    }
    expect(turnBody(0).model).toBe('gemini-4-argon');
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
    expect(turnBody(2)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('a replacement with no effort drops the caller\'s effort', async () => {
    const { to_effort: _, ...noEffort } = LLM_WIRE;
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(noEffort), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient({ reasoningEffort: 'high' });
    await t2v.sendMessage('hi', { model: 'gemini-4-argon', reasoningEffort: 'high' });
    await t2v.sendMessage('again', { model: 'gemini-4-argon', reasoningEffort: 'high' });
    expect(turnBody(1).model).toBe('gemini-4-hydrogen-private');
    expect('reasoning_effort' in turnBody(1)).toBe(false);
  });

  it('a config model that was retired is replaced on the next session', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const config = { partnerKey: 'pk', baseUrl: 'http://localhost', anonymousAutoStart: false, model: 'gemini-4-argon', reasoningEffort: 'high' };
    const t2v = new Talk2View(config);
    await t2v.sendMessage('hi');
    t2v.clearSession();
    await t2v.sendMessage('again');
    expect(sessionBodies()).toEqual([
      { model: 'gemini-4-argon', reasoning_effort: 'high' },
      { model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' },
    ]);
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
    expect(config.model).toBe('gemini-4-argon');
    expect(config.reasoningEffort).toBe('high');
  });

  it('retry resends the replacement', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), errorChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    await t2v.sendMessage('hi', { model: 'gemini-4-argon', reasoningEffort: 'high' });
    expect(t2v.error).toBe('Something went wrong');
    await t2v.retryLastMessage();
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('retry resends the replacement for a retired config model', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), errorChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient({ model: 'gemini-4-argon', reasoningEffort: 'high' });
    await t2v.sendMessage('hi');
    await t2v.retryLastMessage();
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('a turn that errors after the switch still stores it', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), errorChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi', { model: 'gemini-4-argon' });
    expect(seen).toEqual([LLM_SWITCH]);
    expect(t2v.error).toBe('Something went wrong');
    await t2v.sendMessage('again', { model: 'gemini-4-argon' });
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('a stream that fails after the switch still stores it', async () => {
    streamRequest.mockImplementationOnce(failingStream(switchChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi', { model: 'gemini-4-argon' });
    expect(seen).toEqual([LLM_SWITCH]);
    expect(t2v.error).toBe('network down');
    await t2v.retryLastMessage();
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('the replacement outlives a new chat', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    await t2v.sendMessage('hi', { model: 'gemini-4-argon' });
    t2v.clearMessages();
    await t2v.sendMessage('again', { model: 'gemini-4-argon' });
    expect(turnBody(1)).toMatchObject({ model: 'gemini-4-hydrogen-private', reasoning_effort: 'low' });
  });

  it('an image switch is emitted and leaves the chat model alone', async () => {
    streamRequest.mockImplementationOnce(yieldingStream(switchChunk(IMAGE_WIRE), stopChunk())).mockImplementation(yieldingStream(stopChunk()));
    const t2v = newClient();
    const seen: ModelSwitched[] = [];
    t2v.on('modelSwitched', (s) => { seen.push(s); });
    await t2v.sendMessage('hi', { model: 'gemini-3.1-flash-image', reasoningEffort: 'high' });
    await t2v.sendMessage('again', { model: 'gemini-3.1-flash-image', reasoningEffort: 'high' });
    expect(seen).toEqual([{ kind: 'image', reason: 'retired', from: 'gemini-3.1-flash-image', to: 'gemini-3-pro-image', source: 'request' }]);
    expect(turnBody(1)).toMatchObject({ model: 'gemini-3.1-flash-image', reasoning_effort: 'high' });
  });
});

describe('no switch, no change', () => {
  it('two plain turns post the bodies 0.28.0 posts', async () => {
    streamRequest.mockImplementation(yieldingStream(textChunk('Hi'), stopChunk()));
    const t2v = newClient({ model: 'gemini-4-hydrogen', reasoningEffort: 'high' });
    await t2v.sendMessage('hi');
    await t2v.sendMessage('again', { model: 'gemini-4-argon', reasoningEffort: 'medium' });
    expect(sessionBodies()).toEqual([{ model: 'gemini-4-hydrogen', reasoning_effort: 'high' }]);
    expect(turnBody(0)).toEqual({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      model: 'gemini-4-hydrogen',
      reasoning_effort: 'high',
    });
    expect(turnBody(1)).toEqual({
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hi' }, { role: 'user', content: 'again' }],
      stream: true,
      model: 'gemini-4-argon',
      reasoning_effort: 'medium',
    });
  });
});
