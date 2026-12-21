import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Talk2View } from '../../src/index';
import { CompletionStreamError } from '../../src/errors';
import * as storage from '../../src/storage';
import type { CompletionStreamEvent } from '../../src/types';

const enc = new TextEncoder();

function chunk(delta: Record<string, unknown>, finish: string | null = null, model = 'm-1') {
  return `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

function sseResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** A body that emits `text`, then stays open until the fetch signal aborts. */
function hangingResponse(text: string, signal?: AbortSignal | null): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(enc.encode(text));
      signal?.addEventListener('abort', () => controller.error(signal.reason));
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function collect(gen: AsyncGenerator<CompletionStreamEvent>) {
  const out: CompletionStreamEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const body = { model: 'direct-model', messages: [{ role: 'user', content: 'hi' }] };

function newSdk() {
  return new Talk2View({ partnerKey: 'pk_test', baseUrl: 'https://api.test' });
}

describe('completionsStream', () => {
  beforeEach(() => {
    storage.setAccessToken('a');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('yields text deltas then done', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          chunk({ content: 'a' }) +
            chunk({ content: 'b' }) +
            chunk({ content: 'c' }) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n\n',
        ),
      ),
    );
    const events = await collect(newSdk().completionsStream(body));
    expect(events).toEqual([
      { type: 'text', delta: 'a' },
      { type: 'text', delta: 'b' },
      { type: 'text', delta: 'c' },
      { type: 'done', model: 'm-1', finishReason: 'stop' },
    ]);
  });

  it('yields reasoning deltas from delta.reasoning_content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          chunk({ reasoning_content: 'think' }) +
            chunk({ content: 'x' }) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
        ),
      ),
    );
    const events = await collect(newSdk().completionsStream(body));
    expect(events.slice(0, 2)).toEqual([
      { type: 'reasoning', delta: 'think' },
      { type: 'text', delta: 'x' },
    ]);
  });

  it('ignores keepalive comments', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          ': keepalive\n\n' +
            chunk({ content: 'a' }) +
            ': keepalive\n\n' +
            chunk({}, 'stop') +
            ': keepalive\n\n' +
            'data: [DONE]\n\n',
        ),
      ),
    );
    const events = await collect(newSdk().completionsStream(body));
    expect(events).toEqual([
      { type: 'text', delta: 'a' },
      { type: 'done', model: 'm-1', finishReason: 'stop' },
    ]);
  });

  it('throws CompletionStreamError with errorType and status from an error frame', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          chunk({ content: 'a' }) +
            `data: ${JSON.stringify({
              error: { type: 'rate_limited', message: 'slow down', status: 429, request_id: 'r1' },
            })}\n\ndata: [DONE]\n\n`,
        ),
      ),
    );
    const err = await collect(newSdk().completionsStream(body)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CompletionStreamError);
    const e = err as CompletionStreamError;
    expect(e.errorType).toBe('rate_limited');
    expect(e.status).toBe(429);
    expect(e.message).toBe('slow down');
    expect(e.requestId).toBe('r1');
  });

  it("throws CompletionStreamError 'timeout' when the timeout passes", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => hangingResponse(': keepalive\n\n', init?.signal)),
    );
    const err = await collect(newSdk().completionsStream(body, { timeout: 20 })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CompletionStreamError);
    expect((err as CompletionStreamError).errorType).toBe('timeout');
  });

  it("throws CompletionStreamError 'network' when the body ends without [DONE]", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunk({ content: 'a' }))));
    const err = await collect(newSdk().completionsStream(body)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CompletionStreamError);
    expect((err as CompletionStreamError).errorType).toBe('network');
    expect((err as CompletionStreamError).status).toBeNull();
  });

  it('stops when the caller aborts', async () => {
    let fetchSignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        fetchSignal = init?.signal;
        return hangingResponse(chunk({ content: 'a' }), init?.signal);
      }),
    );
    const ac = new AbortController();
    const reason = new Error('user stopped');
    const gen = newSdk().completionsStream(body, { signal: ac.signal });
    const events: CompletionStreamEvent[] = [];
    const run = (async () => {
      for await (const e of gen) {
        events.push(e);
        ac.abort(reason);
      }
    })();
    await expect(run).rejects.toBe(reason);
    expect(events).toEqual([{ type: 'text', delta: 'a' }]);
    expect(fetchSignal?.aborted).toBe(true);
  });

  it('sends stream: true to /v1/completions', async () => {
    const fetchMock = vi.fn(async (_u: string, _init?: RequestInit) =>
      sseResponse(chunk({}, 'stop') + 'data: [DONE]\n\n'),
    );
    vi.stubGlobal('fetch', fetchMock);
    await collect(newSdk().completionsStream({ ...body, max_tokens: 5 }));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.test/v1/completions');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({ ...body, max_tokens: 5, stream: true });
  });
});
