/**
 * A client tool's handler runs under a time limit: one that never settles is
 * answered with an error result, its signal is aborted, and a result it
 * returns later is dropped rather than sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { T2VTools } from '../../src/tools';
import { T2VSession } from '../../src/sessions';
import type { T2VClient } from '../../src/client';
import type { ChatCompletionChunk, ChatEvent, ClientTool, ToolCallContext } from '../../src/types';

function fakeClient(): T2VClient {
  return {
    request: vi.fn().mockResolvedValue({ registered: [], count: 0 }),
  } as unknown as T2VClient;
}

function tool(execute: ClientTool['execute'], extra: Partial<ClientTool> = {}): ClientTool {
  return {
    name: 'slow_tool',
    description: 'A tool',
    parameters: { type: 'object', properties: {} },
    execute,
    ...extra,
  };
}

/** A handler that settles only when told to, and keeps what it was given. */
function controlled() {
  let resolve!: (value: string) => void;
  const seen: { context?: ToolCallContext } = {};
  const handler = vi.fn((_args: Record<string, unknown>, context?: ToolCallContext) => {
    seen.context = context;
    return new Promise<string>((r) => {
      resolve = r;
    });
  });
  return { handler, seen, resolve: (v: string) => resolve(v) };
}

async function setup(t: ClientTool, defaultTimeoutMs?: number): Promise<T2VTools> {
  const tools = new T2VTools(fakeClient(), { defaultTimeoutMs });
  await tools.register([t]);
  return tools;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a tool handler that never settles', () => {
  it('is answered with an error result after 60 s by default, and its signal is aborted', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler));
    let outcome: { result: string; isError: boolean } | undefined;
    void tools.executeToolCall('slow_tool', {}).then((o) => (outcome = o));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(outcome).toBeUndefined();
    expect(h.seen.context?.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({
      result: JSON.stringify({ error: 'Tool "slow_tool" timed out after 60 s' }),
      isError: true,
    });
    expect(h.seen.context?.signal.aborted).toBe(true);
    expect((h.seen.context?.signal.reason as DOMException).name).toBe('TimeoutError');
  });

  it('a result that arrives after the time-out is ignored', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler));
    const pending = tools.executeToolCall('slow_tool', {});
    await vi.advanceTimersByTimeAsync(60_000);
    h.resolve('too late');
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse((await pending).result)).toEqual({ error: 'Tool "slow_tool" timed out after 60 s' });
  });

  it("uses the tool's own timeoutMs over the default", async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler, { timeoutMs: 1_500 }));
    let outcome: { result: string; isError: boolean } | undefined;
    void tools.executeToolCall('slow_tool', {}).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(1_499);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome?.isError).toBe(true);
    expect(JSON.parse(outcome!.result).error).toBe('Tool "slow_tool" timed out after 1.5 s');
  });

  it('uses the client-wide default when the tool sets none', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler), 5_000);
    let outcome: { result: string; isError: boolean } | undefined;
    void tools.executeToolCall('slow_tool', {}).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(JSON.parse(outcome!.result).error).toBe('Tool "slow_tool" timed out after 5 s');
  });

  it.each([0, Infinity])('waits as long as it takes when timeoutMs is %s', async (timeoutMs) => {
    const h = controlled();
    const tools = await setup(tool(h.handler, { timeoutMs }));
    let outcome: { result: string; isError: boolean } | undefined;
    void tools.executeToolCall('slow_tool', {}).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(outcome).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    h.resolve('done');
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual({ result: 'done', isError: false });
  });

  it('a client-wide 0 turns the limit off, and a tool can still set its own', async () => {
    const off = controlled();
    const tools = new T2VTools(fakeClient(), { defaultTimeoutMs: 0 });
    const own = controlled();
    await tools.register([
      tool(off.handler, { name: 'unlimited' }),
      tool(own.handler, { name: 'limited', timeoutMs: 2_000 }),
    ]);
    let a: { isError: boolean } | undefined;
    let b: { isError: boolean } | undefined;
    void tools.executeToolCall('unlimited', {}).then((o) => (a = o));
    void tools.executeToolCall('limited', {}).then((o) => (b = o));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a).toBeUndefined();
    expect(b?.isError).toBe(true);
  });
});

describe('a tool handler that settles in time', () => {
  it('returns its result and leaves no timer behind', async () => {
    const tools = await setup(tool(async () => 'ok'));
    await expect(tools.executeToolCall('slow_tool', {})).resolves.toEqual({ result: 'ok', isError: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a thrown error keeps the existing error-result shape', async () => {
    const tools = await setup(
      tool(async () => {
        throw new Error('boom');
      }),
    );
    await expect(tools.executeToolCall('slow_tool', {})).resolves.toEqual({
      result: JSON.stringify({ error: 'boom' }),
      isError: true,
    });
  });

  it('a handler that throws synchronously is caught too', async () => {
    const tools = await setup(
      tool((() => {
        throw new Error('sync boom');
      }) as unknown as ClientTool['execute']),
    );
    await expect(tools.executeToolCall('slow_tool', {})).resolves.toEqual({
      result: JSON.stringify({ error: 'sync boom' }),
      isError: true,
    });
  });

  it('a one-argument handler still works (the context is optional)', async () => {
    const execute = async (args: Record<string, unknown>) => `got ${Object.keys(args).length}`;
    const tools = await setup(tool(execute));
    await expect(tools.executeToolCall('slow_tool', {})).resolves.toEqual({ result: 'got 0', isError: false });
  });

  it('timeoutMs is not sent to the engine', async () => {
    const client = fakeClient();
    const tools = new T2VTools(client);
    await tools.register([tool(async () => 'ok', { timeoutMs: 1_000 })]);
    const body = JSON.parse((client.request as ReturnType<typeof vi.fn>).mock.calls[0]![1].body);
    expect(body.tools[0]).not.toHaveProperty('timeoutMs');
  });
});

describe("a tool handler whose turn is stopped", () => {
  const cancelledResult = {
    result: JSON.stringify({ error: 'Tool "slow_tool" was cancelled' }),
    isError: true,
  };

  it('settles at once as cancelled, and its signal is aborted', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler));
    const turn = new AbortController();
    let outcome: { result: string; isError: boolean } | undefined;
    void tools.executeToolCall('slow_tool', {}, turn.signal).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.seen.context?.signal.aborted).toBe(false);

    turn.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual(cancelledResult);
    expect(h.seen.context?.signal.aborted).toBe(true);
    expect((h.seen.context?.signal.reason as DOMException).name).toBe('AbortError');

    // A result that arrives afterwards is ignored.
    h.resolve('too late');
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual(cancelledResult);
  });

  it('is cancelled with the time limit off as well', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler, { timeoutMs: 0 }));
    const turn = new AbortController();
    const pending = tools.executeToolCall('slow_tool', {}, turn.signal);
    await vi.advanceTimersByTimeAsync(0);
    turn.abort();
    expect(await pending).toEqual(cancelledResult);
  });

  it('is not run at all when the turn was stopped before it started', async () => {
    const h = controlled();
    const tools = await setup(tool(h.handler));
    const turn = new AbortController();
    turn.abort();
    expect(await tools.executeToolCall('slow_tool', {}, turn.signal)).toEqual(cancelledResult);
    expect(h.handler).not.toHaveBeenCalled();
  });

  it('a call that settles first leaves no listener on the turn', async () => {
    const tools = await setup(tool(async () => 'ok'));
    const turn = new AbortController();
    const remove = vi.spyOn(turn.signal, 'removeEventListener');
    expect(await tools.executeToolCall('slow_tool', {}, turn.signal)).toEqual({ result: 'ok', isError: false });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('onSettled', () => {
  it('fires once per call, after the null progress, saying whether the handler reported', async () => {
    const order: string[] = [];
    const onSettled = vi.fn((e: { toolName: string; reported: boolean; result?: string }) => order.push(`settled:${e.reported}`));
    const tools = new T2VTools(fakeClient(), {
      onProgress: (e) => order.push(e.progress ? 'progress' : 'null'),
      onSettled,
    });
    await tools.register([
      tool(async () => 'quiet'),
      tool(async (_args, context) => {
        context?.progress({ stage: 's', label: 'Working' });
        return 'loud';
      }, { name: 'loud_tool' }),
    ]);

    await tools.executeToolCall('slow_tool', {});
    await tools.executeToolCall('loud_tool', {});
    // A call that never runs a handler settles too, having reported nothing.
    await tools.executeToolCall('missing_tool', {});

    expect(onSettled.mock.calls.map(([e]) => e)).toEqual([
      { toolName: 'slow_tool', reported: false, result: 'quiet', isError: false, returnDirect: false },
      { toolName: 'loud_tool', reported: true, result: 'loud', isError: false, returnDirect: false },
      {
        toolName: 'missing_tool',
        reported: false,
        result: JSON.stringify({ error: 'Unknown tool: missing_tool' }),
        isError: true,
        returnDirect: false,
      },
    ]);
    expect(order).toEqual(['null', 'settled:false', 'progress', 'null', 'settled:true', 'settled:false']);
  });

  it('says when the tool is return_direct, whose result the engine posts as the reply', async () => {
    const onSettled = vi.fn();
    const tools = new T2VTools(fakeClient(), { onSettled });
    await tools.register([tool(async () => 'the answer', { name: 'direct_tool', return_direct: true })]);

    await tools.executeToolCall('direct_tool', {});

    expect(onSettled).toHaveBeenCalledWith({
      toolName: 'direct_tool',
      reported: false,
      result: 'the answer',
      isError: false,
      returnDirect: true,
    });
  });
});

describe('in a chat turn', () => {
  const chunk = (extra: Partial<ChatCompletionChunk>): ChatCompletionChunk => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'm',
    thread_id: 'th',
    choices: [{ index: 0, delta: {}, finish_reason: null }],
    ...extra,
  });

  it('resumes with the time-out error once, and never sends the late result', async () => {
    const h = controlled();
    const streamRequest = vi.fn(async function* (endpoint: string, _body?: unknown) {
      if (endpoint.endsWith('/messages')) {
        yield chunk({
          interrupt: { type: 'tool_call', tool_name: 'slow_tool', tool_call_id: 'call_1', arguments: {} },
        });
      } else {
        yield chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      }
    });
    const client = { request: vi.fn().mockResolvedValue({}), streamRequest } as unknown as T2VClient;
    const tools = new T2VTools(client);
    await tools.register([tool(h.handler)]);
    const session = new T2VSession({ session_id: 's1', thread_id: 'th', model: 'm' }, client, tools);

    const events: ChatEvent[] = [];
    const done = (async () => {
      for await (const e of session.sendMessage('go')) events.push(e);
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    h.resolve('late');
    await vi.advanceTimersByTimeAsync(0);

    const resumes = streamRequest.mock.calls.filter(([endpoint]) => endpoint === '/v1/sessions/s1/resume');
    expect(resumes).toHaveLength(1);
    expect(resumes[0]![1]).toEqual({
      tool_call_id: 'call_1',
      result: JSON.stringify({ error: 'Tool "slow_tool" timed out after 60 s' }),
      is_error: true,
    });
    expect(events.at(-1)?.type).toBe('done');
  });
});
