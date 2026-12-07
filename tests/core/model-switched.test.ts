/**
 * The engine's `model_switched` signal: a retired model was replaced by a
 * default. The SDK reads it into a typed `ModelSwitched`, yields it from the
 * session stream, and exposes it on a created session. A value it cannot read
 * is ignored, and the turn goes on as if it were absent.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { T2VClient } from '../../src/client';
import { modelSwitchedNotice, parseModelSwitched } from '../../src/model-switched';
import { T2VSession } from '../../src/sessions';
import * as storage from '../../src/storage';
import type { T2VTools } from '../../src/tools';
import type { ChatCompletionChunk, ChatEvent, CreateSessionResponse } from '../../src/types';

const FIXTURES = join(process.cwd(), 'tests/core/fixtures');

/** The wire object the contract fixture's first chunk carries. */
const WIRE = {
  kind: 'llm',
  reason: 'retired',
  from: 'claude-haiku-4-5',
  from_name: 'Anthropic: Claude Haiku 4.5',
  to: 'gemini-3.8-flash',
  to_name: 'Google: Gemini 3.8 Flash',
  to_effort: 'low',
  source: 'request',
};

const mockTools = {
  hasHandler: vi.fn().mockReturnValue(false),
  checkPermission: vi.fn().mockResolvedValue({ action: 'allow' }),
  getDescription: vi.fn().mockReturnValue(''),
  executeToolCall: vi.fn(),
} as unknown as T2VTools;

/** A fetch that answers every request with these bytes as an SSE body. */
function stubStream(bytes: Uint8Array): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
}

function sessionWith(extra: Partial<CreateSessionResponse> = {}): T2VSession {
  storage.setAccessToken('a');
  const client = new T2VClient({ partnerKey: 'pk_test', baseUrl: 'https://api.test' });
  return new T2VSession({ session_id: 's1', thread_id: 'thread_contract', model: 'm', ...extra }, client, mockTools);
}

async function collect(gen: AsyncGenerator<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

/** Drop `undefined` fields, as JSON does. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseModelSwitched', () => {
  it('maps the wire object', () => {
    expect(parseModelSwitched(WIRE)).toEqual({
      kind: 'llm',
      reason: 'retired',
      from: 'claude-haiku-4-5',
      fromName: 'Anthropic: Claude Haiku 4.5',
      to: 'gemini-3.8-flash',
      toName: 'Google: Gemini 3.8 Flash',
      toEffort: 'low',
      source: 'request',
    });
  });

  it('drops absent optional fields', () => {
    const r = parseModelSwitched({ kind: 'llm', reason: 'retired', from: 'a', to: 'b', source: 'session' });
    expect(r).not.toBeNull();
    expect(Object.keys(r!)).toEqual(['kind', 'reason', 'from', 'to', 'source']);
  });

  it('ignores unreadable values', () => {
    for (const value of [
      null,
      'x',
      {},
      { kind: 'audio', reason: 'retired', from: 'a', to: 'b', source: 'request' },
      { kind: 'llm', from: 'a', to: null },
      { kind: 'llm', from: '', to: 'b' },
      // Stricter than the minimum: reason and source are required too.
      { kind: 'llm', from: 'a', to: 'b', source: 'request' },
      { kind: 'llm', reason: 'retired', from: 'a', to: 'b' },
    ]) {
      expect(parseModelSwitched(value)).toBeNull();
    }
  });
});

describe('modelSwitchedNotice', () => {
  it('uses names, then ids', () => {
    expect(modelSwitchedNotice(parseModelSwitched(WIRE)!)).toBe(
      'Anthropic: Claude Haiku 4.5 is no longer available, so this chat switched to Google: Gemini 3.8 Flash.',
    );
    expect(modelSwitchedNotice({ kind: 'llm', reason: 'retired', from: 'a', to: 'b', source: 'request' })).toBe(
      'a is no longer available, so this chat switched to b.',
    );
    expect(modelSwitchedNotice({ kind: 'image', reason: 'retired', from: 'a', to: 'b', source: 'request' })).toBe(
      'a is no longer available, so new images use b.',
    );
  });
});

describe('T2VSession', () => {
  it('session stream replays the contract fixture', async () => {
    stubStream(new Uint8Array(readFileSync(join(FIXTURES, 'model_switched.sse'))));
    const expected = JSON.parse(readFileSync(join(FIXTURES, 'model_switched.events.json'), 'utf8')) as { phases: unknown[][] };
    const events = await collect(sessionWith().sendMessage('Say hello'));
    expect(plain(events)).toEqual(expected.phases[0]);
  });

  it('a malformed model_switched chunk is ignored', async () => {
    const base = { id: 't', object: 'chat.completion.chunk', created: 0, model: 'm', thread_id: 'th' };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: {} }], model_switched: { kind: 'audio', reason: 'retired', from: 'a', to: 'b', source: 'request' } },
      { ...base, choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ] as unknown as ChatCompletionChunk[];
    stubStream(new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'));
    const events = await collect(sessionWith().sendMessage('hi'));
    expect(events).toEqual([{ type: 'text', content: 'Hi' }, { type: 'done', threadId: 'th' }]);
  });

  it('ignores other unreadable model_switched values in a stream', async () => {
    const base = { id: 't', object: 'chat.completion.chunk', created: 0, model: 'm', thread_id: 'th' };
    for (const value of [null, 'x', { kind: 'llm', from: 'a', to: null }]) {
      const chunks = [
        { ...base, choices: [{ index: 0, delta: {} }], model_switched: value },
        { ...base, choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }] },
      ];
      stubStream(new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')));
      const events = await collect(sessionWith().sendMessage('hi'));
      expect(events).toEqual([{ type: 'text', content: 'Hi' }, { type: 'done', threadId: 'th' }]);
    }
  });

  it('session create exposes the switch', () => {
    const switched = sessionWith({ model: 'gemini-3.8-flash', model_switched: WIRE });
    expect(switched.modelSwitched).toEqual(parseModelSwitched(WIRE));
    expect(switched.model).toBe('gemini-3.8-flash');
    expect(sessionWith().modelSwitched).toBeNull();
  });
});
