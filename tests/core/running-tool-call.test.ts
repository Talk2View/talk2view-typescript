/**
 * A client tool the SDK runs on its own (no approval asked) is a running step
 * while its handler works. One that reported no progress is used the moment
 * its handler settles; one that reported progress stays running until the turn
 * moves on, so the chat keeps the row, with what the tool reported, until the
 * next event arrives. Stop cancels the handler.
 *
 * The real tools and sessions; only the network is faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ToolCallContext, ToolProgress } from '../../src/types';

const request = vi.fn();
const streamRequest = vi.fn();

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return { request, streamRequest }; }),
}));
vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () { return {
    onAuthStateChange: vi.fn(),
    getUser: vi.fn().mockReturnValue(null),
  }; }),
}));
vi.mock('../../src/skills', () => ({
  T2VSkills: vi.fn().mockImplementation(function () { return {
    getAll: () => [],
    load: () => [],
    add: () => {},
    remove: () => false,
    save: () => {},
    clear: () => {},
    register: async () => ({ registered: [], count: 0 }),
  }; }),
}));

import { Talk2View } from '../../src/index';

const chunk = (extra: Partial<ChatCompletionChunk>): ChatCompletionChunk => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'm',
  thread_id: 'th',
  choices: [{ index: 0, delta: {}, finish_reason: null }],
  ...extra,
});
const interrupt = (toolName: string, id: string) =>
  chunk({ interrupt: { type: 'tool_call', tool_name: toolName, tool_call_id: id, arguments: {} } });
const text = (content: string) => chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const stop = () => chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });

/** A gate a test opens when it is ready. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A handler that settles only when told to, and keeps the context it was given. */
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function client(handler: ReturnType<typeof controlled>['handler']) {
  const t2v = new Talk2View({ partnerKey: 'pk_test_123', baseUrl: 'http://localhost', anonymousAutoStart: false });
  await t2v.tools.register([
    {
      name: 'read_scan',
      description: 'Reads the scan',
      parameters: { type: 'object', properties: {} },
      return_direct: true,
      execute: handler,
    },
  ]);
  const reports: { callId: number; progress: ToolProgress | null }[] = [];
  t2v.on('toolProgress', ({ callId, progress }) => reports.push({ callId, progress }));
  return { t2v, reports };
}

const steps = (t2v: Talk2View) => t2v.messages.filter((m) => m.role === 'assistant').flatMap((m) => m.steps ?? []);

beforeEach(() => {
  vi.clearAllMocks();
  streamRequest.mockReset();
  request.mockImplementation(async (endpoint: string) =>
    endpoint === '/v1/sessions' ? { session_id: 's1', thread_id: 'th', model: 'm' } : { registered: [], count: 0 },
  );
});

describe('a client tool the SDK runs without asking', () => {
  it('is a running step while its handler works, and until the answer starts arriving', async () => {
    const h = controlled();
    const answer = gate();
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) {
        yield interrupt('read_scan', 'call_1');
      } else {
        // The result is posted; the engine has not answered yet.
        await answer.opened;
        yield text('The findings');
        yield stop();
      }
    });
    const { t2v, reports } = await client(h.handler);

    const turn = t2v.sendMessage('read it');
    await flush();
    expect(steps(t2v)).toEqual([{ name: 'read_scan', status: 'running', args: {} }]);

    h.seen.context!.progress({ stage: 'reading', label: 'Reading the scan' });
    h.resolve('The findings');
    await flush();
    // Settled, and the result is on its way: the row is still the running one.
    expect(reports.at(-1)).toEqual({ callId: 1, progress: null });
    expect(streamRequest.mock.calls.map(([e]) => e)).toContain('/v1/sessions/s1/resume');
    expect(steps(t2v)[0]!.status).toBe('running');

    answer.open();
    await turn;
    // A return_direct tool's row says its result is the reply, rather than repeating it.
    expect(steps(t2v)).toEqual([{ name: 'read_scan', status: 'used', args: {}, result: 'Shown below as the reply.' }]);
    expect(t2v.messages.at(-1)!.content).toBe('The findings');
    expect(t2v.isLoading).toBe(false);
  });

  it('one that reported no progress is used as soon as its handler settles', async () => {
    const h = controlled();
    const answer = gate();
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) {
        yield interrupt('read_scan', 'call_1');
      } else {
        await answer.opened;
        yield text('Done');
        yield stop();
      }
    });
    const { t2v } = await client(h.handler);

    const turn = t2v.sendMessage('read it');
    await flush();
    expect(steps(t2v)[0]!.status).toBe('running');

    h.resolve('ok');
    await flush();
    // No further event yet: the engine is still thinking about the result.
    expect(streamRequest.mock.calls.map(([e]) => e)).toContain('/v1/sessions/s1/resume');
    expect(steps(t2v)[0]!.status).toBe('used');

    answer.open();
    await turn;
    expect(steps(t2v)[0]!.status).toBe('used');
  });

  it('one that reported progress becomes used when the next event is another tool call', async () => {
    const first = controlled();
    let calls = 0;
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) yield interrupt('read_scan', 'call_1');
      else if (calls++ === 0) yield interrupt('read_scan', 'call_2');
      else yield stop();
    });
    const { t2v } = await client(first.handler);

    const turn = t2v.sendMessage('read it twice');
    await flush();
    first.seen.context!.progress({ stage: 'reading', label: 'Reading' });
    first.resolve('one');
    await flush();
    expect(steps(t2v).map((s) => s.status)).toEqual(['used', 'running']);

    first.resolve('two');
    await turn;
    expect(steps(t2v).map((s) => s.status)).toEqual(['used', 'used']);
  });

  it('one that reported progress becomes used when the turn ends with an error', async () => {
    const h = controlled();
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) yield interrupt('read_scan', 'call_1');
      else throw new Error('Network failure');
    });
    const { t2v } = await client(h.handler);

    const turn = t2v.sendMessage('read it');
    await flush();
    h.seen.context!.progress({ stage: 'reading', label: 'Reading' });
    h.resolve('done');
    await turn;
    expect(steps(t2v)[0]!.status).toBe('used');
    expect(t2v.error).toBe('Network failure');
  });
});

describe('a client tool the end-user approved', () => {
  async function approved(handler: ReturnType<typeof controlled>['handler']) {
    const t2v = new Talk2View({ partnerKey: 'pk_test_123', baseUrl: 'http://localhost', anonymousAutoStart: false });
    await t2v.tools.register([
      {
        name: 'read_scan',
        description: 'Reads the scan',
        parameters: { type: 'object', properties: {} },
        permission: true,
        execute: handler,
      },
    ]);
    return t2v;
  }

  it('is used once it has run when it reported no progress, and stays running until the answer when it did', async () => {
    for (const reports of [false, true]) {
      const h = controlled();
      const answer = gate();
      streamRequest.mockReset();
      streamRequest.mockImplementation(async function* (endpoint: string) {
        if (endpoint.endsWith('/messages')) {
          yield interrupt('read_scan', 'call_1');
        } else {
          await answer.opened;
          yield text('Done');
          yield stop();
        }
      });
      const t2v = await approved(h.handler);
      await t2v.sendMessage('read it');
      const turn = t2v.approveToolCall({ action: 'once' });
      await flush();
      expect(steps(t2v)[0]!.status).toBe('running');

      if (reports) h.seen.context!.progress({ stage: 'reading', label: 'Reading' });
      h.resolve('ok');
      await flush();
      expect(steps(t2v)[0]!.status).toBe(reports ? 'running' : 'used');

      answer.open();
      await turn;
      expect(steps(t2v)[0]!.status).toBe('used');
    }
  });
});

describe('Stop while a client tool runs', () => {
  it("aborts the handler's signal, ends the turn, and sends no result", async () => {
    const h = controlled();
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) yield interrupt('read_scan', 'call_1');
      else yield stop();
    });
    const { t2v, reports } = await client(h.handler);

    const turn = t2v.sendMessage('read it');
    await flush();
    expect(t2v.isLoading).toBe(true);
    expect(h.seen.context!.signal.aborted).toBe(false);

    t2v.stop();
    await turn;

    expect(h.seen.context!.signal.aborted).toBe(true);
    expect((h.seen.context!.signal.reason as DOMException).name).toBe('AbortError');
    expect(reports.at(-1)).toEqual({ callId: 1, progress: null });
    expect(t2v.isLoading).toBe(false);
    expect(t2v.error).toBeNull();
    expect(steps(t2v)[0]!.status).toBe('used');
    expect(streamRequest.mock.calls.map(([e]) => e)).not.toContain('/v1/sessions/s1/resume');

    // What the handler returns afterwards goes nowhere.
    h.resolve('late');
    await flush();
    expect(streamRequest.mock.calls.map(([e]) => e)).not.toContain('/v1/sessions/s1/resume');
  });

  it('cancels a tool the end-user approved, too', async () => {
    const h = controlled();
    streamRequest.mockImplementation(async function* (endpoint: string) {
      if (endpoint.endsWith('/messages')) yield interrupt('read_scan', 'call_1');
      else yield stop();
    });
    const t2v = new Talk2View({ partnerKey: 'pk_test_123', baseUrl: 'http://localhost', anonymousAutoStart: false });
    await t2v.tools.register([
      {
        name: 'read_scan',
        description: 'Reads the scan',
        parameters: { type: 'object', properties: {} },
        permission: true,
        execute: h.handler,
      },
    ]);

    await t2v.sendMessage('read it');
    expect(t2v.pendingApproval?.toolName).toBe('read_scan');
    const turn = t2v.approveToolCall({ action: 'once' });
    await flush();
    expect(steps(t2v)[0]!.status).toBe('running');

    t2v.stop();
    await turn;

    expect(h.seen.context!.signal.aborted).toBe(true);
    expect(t2v.isLoading).toBe(false);
    expect(t2v.error).toBeNull();
    expect(steps(t2v)[0]!.status).toBe('used');
    expect(streamRequest.mock.calls.map(([e]) => e)).not.toContain('/v1/sessions/s1/resume');
  });
});
