/**
 * How a tool call looks inside the packaged chat: the activity row while it
 * runs, the approval card while it waits on the end-user, and the collapsed
 * "Used tool" line afterwards.
 *
 * Most cases drive the real thing end to end — a scripted engine stream through
 * the real client, the real runtime and the vendored <Thread /> — so the card
 * under test is the one assistant-ui actually mounts, with a real tool-call part
 * scope around it. Only the stale-card case builds the props by hand, because
 * staleness is exactly the state a live thread never produces.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return {
    request: vi.fn().mockResolvedValue({ data: [] }),
    streamRequest: vi.fn(),
    uploadRequest: vi.fn(),
  }; }),
}));
vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () { return {
    onAuthStateChange: vi.fn().mockReturnValue(() => {}),
    getUser: vi.fn().mockReturnValue(null),
    isAnonymous: vi.fn().mockReturnValue(false),
    startAnonymous: vi.fn().mockResolvedValue(null),
    getPopupProviders: vi.fn().mockResolvedValue([]),
    // listen()/destroy() are an inverse pair; the chat provider calls both.
    listen: vi.fn(),
    destroy: vi.fn(),
  }; }),
}));
vi.mock('../../src/tools', () => ({
  T2VTools: vi.fn().mockImplementation(function () { return {
    reRegister: vi.fn().mockResolvedValue(null),
    register: vi.fn().mockResolvedValue({ registered: [], count: 0 }),
    handle: vi.fn(),
  }; }),
  stripNullArgs: (args: Record<string, unknown>) => args,
}));
vi.mock('../../src/skills', () => ({
  // A stub that answers the whole surface the client uses: createSession
  // re-registers the end-user's skills, so a bare {} breaks every test
  // that starts a session.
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
import { Talk2ViewChat } from '../../src/chat/chat';
import { ChatProvider, type Talk2ViewChatProps } from '../../src/chat/provider';
import { ToolFallback } from '../../src/chat/tool-fallback';
import { createToolProgressStore } from '../../src/chat/tool-progress';
import { T2VTools, type T2VToolsOptions } from '../../src/tools';
import type { ChatEvent, ToolProgress } from '../../src/types';

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO;
  // jsdom has no scrolling; the thread viewport auto-scrolls on every message.
  Element.prototype.scrollTo = Element.prototype.scrollTo ?? (() => {});

  window.matchMedia = (() => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  document.querySelectorAll('.t2v-portal-host').forEach((el) => el.remove());
});

// ── a scripted engine, as in tests/assistant-ui/runtime.test.tsx ─────────────
const approvalRequired = (toolName: string, toolCallId: string, args = {}): ChatEvent => ({
  type: 'approval_required',
  toolName,
  toolCallId,
  arguments: args,
  description: `Run ${toolName}`,
});
const toolCall = (toolName: string, toolCallId: string, args = {}): ChatEvent => ({
  type: 'tool_call',
  toolName,
  toolCallId,
  arguments: args,
});
const done = (): ChatEvent => ({ type: 'done', threadId: 'th' });

function scripted(t2v: Talk2View, streams: ChatEvent[][], afterApproval: ChatEvent[][] = []) {
  let i = 0;
  let a = 0;
  const gen = (events: ChatEvent[]) =>
    (async function* () {
      for (const e of events) yield e;
    })();
  vi.spyOn(t2v, 'chat' as never).mockImplementation((() => gen(streams[i++] ?? [])) as never);
  vi.spyOn(t2v, 'respondToApproval' as never).mockImplementation((() =>
    gen(afterApproval[a++] ?? [])) as never);
}

async function mount(t2v: Talk2View, props: Partial<Talk2ViewChatProps>, message = 'do it') {
  render(<Talk2ViewChat client={t2v} {...props} />);
  await screen.findByRole('heading', { name: /how can i help/i });
  await act(async () => {
    await t2v.sendMessage(message).catch(() => {});
  });
}

const newClient = () => new Talk2View({ partnerKey: 'pk_test_x', anonymousAutoStart: false });

describe('a tool call that is still running', () => {
  /**
   * A tool step is "running" while the turn is still open and nobody is being
   * asked anything: the end-user has decided and the engine has not reported
   * back. Staged by answering an approval and holding the resume stream open.
   */
  const release: (() => void)[] = [];
  afterEach(() => {
    release.splice(0).forEach((fn) => fn());
  });

  const running = async (props: Partial<Talk2ViewChatProps>) => {
    const t2v = newClient();
    let held!: () => void;
    const open = new Promise<void>((resolve) => {
      held = resolve;
    });
    release.push(held);
    scripted(t2v, [[approvalRequired('insert_text', 'call-1', { chars: 240 })]]);
    // The engine has taken the decision and gone quiet: the turn stays open.
    vi.spyOn(t2v, 'respondToApproval' as never).mockImplementation((() =>
      (async function* () {
        await open;
      })()) as never);

    await mount(t2v, props);
    await screen.findByRole('button', { name: 'Allow once' });
    await act(async () => {
      void t2v.approveToolCall({ action: 'once' });
      await Promise.resolve();
    });
    return t2v;
  };

  it('says what the agent is doing, and counts the seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await running({
      describeToolActivity: (name, args) =>
        name === 'insert_text' ? `Inserting ${String(args?.chars)} characters` : null,
    });

    expect(await screen.findByText('Inserting 240 characters')).toBeTruthy();
    expect(screen.getByText(/^\d+s$/)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await waitFor(() => expect(screen.getByText('2s')).toBeTruthy());
  });

  it('falls back to a plain "Working…" when the host describes nothing', async () => {
    await running({});
    expect(await screen.findByText('Working…')).toBeTruthy();
  });

  /** What the SDK emits while a client tool reports progress, or settles (`null`). */
  const report = async (
    t2v: Talk2View,
    progress: ToolProgress | null,
    callId = 1,
    toolName = 'insert_text',
  ) => {
    await act(async () => {
      (
        t2v as unknown as { emitter: { emit: (e: string, p: unknown) => void } }
      ).emitter.emit('toolProgress', { toolName, callId, progress });
    });
  };
  const describing = {
    describeToolActivity: (name: string, args?: Record<string, unknown>) =>
      name === 'insert_text' ? `Inserting ${String(args?.chars)} characters` : null,
  };

  it('a running call shows the progress label instead of the activity text', async () => {
    const t2v = await running(describing);
    // The live region is on the row before any progress arrives: one created
    // in the same commit as its first change is skipped by screen readers.
    const region = await screen.findByText('Inserting 240 characters');
    expect(region.getAttribute('aria-live')).toBe('polite');

    await report(t2v, { stage: 'reading', label: 'Reading the scan' });

    // The same element, now saying the stage.
    expect(region.isConnected).toBe(true);
    expect(region.textContent).toBe('Reading the scan');
    expect(screen.queryByText('Inserting 240 characters')).toBeNull();
    // The spinner and the seconds counter stay.
    expect(screen.getByText(/^\d+s$/)).toBeTruthy();
    // No expected duration, no bar.
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('a progress bar counts elapsed time against expectedSeconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t2v = await running({});
    await report(t2v, {
      stage: 'analysing',
      label: 'Analysing',
      startedAt: Date.now() - 30_000,
      expectedSeconds: 150,
    });

    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('30');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('150');
    expect(screen.getByText('0:30 / ~2:30')).toBeTruthy();

    // It ticks once a second on its own: no update from the tool needed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('31');
    expect(screen.getByText('0:31 / ~2:30')).toBeTruthy();
  });

  it('past 1.3 times the expected start the bar says it is taking longer than usual', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t2v = await running({});
    await report(t2v, {
      stage: 'analysing',
      label: 'Analysing',
      startedAt: Date.now() - 200_000,
      expectedSeconds: 150,
    });

    const bar = screen.getByRole('progressbar');
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(screen.getByText('Taking longer than usual')).toBeTruthy();
    expect(screen.queryByText(/~2:30/)).toBeNull();
  });

  it('streamed text renders under the row as markdown', async () => {
    const t2v = await running({});
    await report(t2v, { stage: 'writing', label: 'Writing', text: '**Findings**' });

    const row = document.querySelector('.t2v-tool-activity')!;
    await waitFor(() => expect(row.querySelector('strong')?.textContent).toBe('Findings'));
    // Streamed text is not a live region: it would be read out token by token.
    expect(row.querySelector('strong')!.closest('[aria-live]')).toBeNull();
  });

  it('without progress the row is unchanged', async () => {
    await running(describing);
    // Looks and behaves as before; the label is a polite live region whose
    // text never changes without progress, so nothing extra is announced.
    const label = await screen.findByText('Inserting 240 characters');
    expect(label.getAttribute('aria-live')).toBe('polite');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('.t2v-tool-progress')).toBeNull();
  });

  it("keeps a settled call's last report, frozen, and ignores a null from another callId", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const t2v = await running(describing);
    await report(
      t2v,
      { stage: 'reading', label: 'Reading the scan', startedAt: Date.now() - 190_000, expectedSeconds: 150 },
      7,
    );
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('150');

    // An earlier call of the same tool settling must not touch this one.
    await report(t2v, null, 6);
    expect(screen.getByText('Reading the scan')).toBeTruthy();

    // This call settles: the row keeps its report until the turn moves on,
    // and the bar stops where the call ended.
    await report(t2v, null, 7);
    expect(screen.getByText('Reading the scan')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // 200 s would be past 1.3 times the estimate; frozen at 190 s it is not.
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('150');
    expect(screen.queryByText('Taking longer than usual')).toBeNull();
    expect(screen.getByText('3:10 / ~2:30')).toBeTruthy();

    // A newer call of the tool replaces it with its first report.
    await report(t2v, { stage: 'writing', label: 'Writing it up' }, 8);
    expect(screen.queryByText('Reading the scan')).toBeNull();
    expect(screen.getByText('Writing it up')).toBeTruthy();
  });
});

describe('a client tool the SDK runs without asking', () => {
  /**
   * The main case: a tool with no `permission`, so the SDK emits `tool_call`
   * and runs the handler itself. Staged with a scripted stream that yields the
   * `tool_call`, then waits (the handler runs; its result goes to the engine)
   * before the answer arrives.
   */
  const release: (() => void)[] = [];
  afterEach(() => {
    release.splice(0).forEach((fn) => fn());
  });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    release.push(open);
    return { opened, open };
  }

  const emit = async (t2v: Talk2View, callId: number, progress: ToolProgress | null, toolName = 'read_scan') => {
    await act(async () => {
      (
        t2v as unknown as { emitter: { emit: (e: string, p: unknown) => void } }
      ).emitter.emit('toolProgress', { toolName, callId, progress });
    });
  };

  /** What the SDK's tools tell the client when a call returns: whether it reported progress. */
  const settle = async (
    reported: boolean,
    toolName = 'read_scan',
    outcome: { result?: string; isError?: boolean; returnDirect?: boolean } = {},
  ) => {
    const options = vi.mocked(T2VTools).mock.calls.at(-1)![1] as T2VToolsOptions;
    await act(async () => {
      options.onSettled!({ toolName, reported, ...outcome });
    });
  };
  const spinner = () => document.querySelector('.t2v-tool-activity .animate-spin');

  async function start(t2v: Talk2View) {
    render(<Talk2ViewChat client={t2v} />);
    await screen.findByRole('heading', { name: /how can i help/i });
    await act(async () => {
      void t2v.sendMessage('read it').catch(() => {});
      await Promise.resolve();
    });
  }

  it('shows its progress while it runs, and keeps the streamed text until the answer arrives', async () => {
    const t2v = newClient();
    const answer = gate();
    vi.spyOn(t2v, 'chat' as never).mockImplementation((() =>
      (async function* () {
        yield toolCall('read_scan', 'call-1');
        await answer.opened;
        yield { type: 'text', content: 'Final answer' } as ChatEvent;
        yield done();
      })()) as never);
    await start(t2v);

    const row = await waitFor(() => {
      const el = document.querySelector('.t2v-tool-activity');
      expect(el).not.toBeNull();
      return el!;
    });
    await emit(t2v, 1, { stage: 'writing', label: 'Writing the report', text: '**Findings** so far' });
    expect(screen.getByText('Writing the report')).toBeTruthy();
    await waitFor(() => expect(row.querySelector('strong')?.textContent).toBe('Findings'));

    expect(spinner()).not.toBeNull();

    // The handler settles; its result is on its way to the engine. The row,
    // and the text the tool streamed into it, stay, with nothing saying busy.
    await emit(t2v, 1, null);
    await settle(true);
    expect(document.querySelector('.t2v-tool-activity')).toBe(row);
    expect(screen.getByText('Writing the report')).toBeTruthy();
    expect(screen.getByText('Writing the report').className).not.toContain('shimmer');
    expect(row.querySelector('strong')?.textContent).toBe('Findings');
    expect(spinner()).toBeNull();

    // The answer starts arriving: the row becomes the finished one.
    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).toBeNull());
    expect(screen.getByText('Final answer')).toBeTruthy();
    expect(screen.queryByText('Writing the report')).toBeNull();
    expect(screen.getByText(/1 tool call/i)).toBeTruthy();
  });

  it('one that reported no progress is the finished row as soon as its handler settles', async () => {
    const t2v = newClient();
    const answer = gate();
    vi.spyOn(t2v, 'chat' as never).mockImplementation((() =>
      (async function* () {
        yield toolCall('read_scan', 'call-1');
        await answer.opened;
        yield { type: 'text', content: 'Final answer' } as ChatEvent;
        yield done();
      })()) as never);
    await start(t2v);

    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());
    expect(spinner()).not.toBeNull();

    // Settled; the engine has not said anything since.
    await settle(false);
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).toBeNull());
    expect(screen.getByText(/1 tool call/i)).toBeTruthy();
    expect(screen.queryByText('Final answer')).toBeNull();

    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.getByText('Final answer')).toBeTruthy());
  });

  /** Run one call that settles with `outcome`, let the answer arrive, and open its finished row. */
  async function finishedRow(outcome: { result?: string; isError?: boolean; returnDirect?: boolean }) {
    const t2v = newClient();
    const answer = gate();
    vi.spyOn(t2v, 'chat' as never).mockImplementation((() =>
      (async function* () {
        yield toolCall('read_scan', 'call-1');
        await answer.opened;
        yield { type: 'text', content: 'Final answer' } as ChatEvent;
        yield done();
      })()) as never);
    await start(t2v);
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());
    await settle(false, 'read_scan', outcome);
    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.getByText('Final answer')).toBeTruthy());
    fireEvent.click(await screen.findByText(/used tool/i));
  }
  const resultText = () => document.querySelector('.aui-tool-fallback-result-content')?.textContent ?? null;

  it("the finished row shows what the tool returned", async () => {
    await finishedRow({ result: 'Found 3 nodules', isError: false, returnDirect: false });
    await waitFor(() => expect(screen.getByText('Result:')).toBeTruthy());
    expect(resultText()).toBe('Found 3 nodules');
  });

  it('a long result is cut short and says how much is left out', async () => {
    await finishedRow({ result: 'x'.repeat(2500), isError: false, returnDirect: false });
    await waitFor(() => expect(resultText()).not.toBeNull());
    expect(resultText()).toBe(`${'x'.repeat(2000)}\u2026 (500 more characters)`);
  });

  it('a return_direct tool says its result is the reply, rather than repeating it', async () => {
    await finishedRow({ result: '**MedGemma** says a lot', isError: false, returnDirect: true });
    await waitFor(() => expect(resultText()).not.toBeNull());
    expect(resultText()).toBe('Shown below as the reply.');
  });

  it('a call with no result draws no empty Result box', async () => {
    await finishedRow({ result: '', isError: false, returnDirect: false });
    await waitFor(() => expect(document.querySelector('.aui-tool-fallback-args-root, .aui-tool-fallback-content')).not.toBeNull());
    expect(screen.queryByText('Result:')).toBeNull();
  });

  it("a later call of the same tool does not show the earlier call's report", async () => {
    const t2v = newClient();
    const second = gate();
    const answer = gate();
    vi.spyOn(t2v, 'chat' as never).mockImplementation((() =>
      (async function* () {
        yield toolCall('read_scan', 'call-1');
        await second.opened;
        yield toolCall('read_scan', 'call-2');
        await answer.opened;
        yield done();
      })()) as never);
    await start(t2v);

    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());
    await emit(t2v, 1, { stage: 'reading', label: 'Reading the first scan' });
    await emit(t2v, 1, null);
    await settle(true);
    expect(screen.getByText('Reading the first scan')).toBeTruthy();

    await act(async () => {
      second.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.queryByText('Reading the first scan')).toBeNull());
    expect(document.querySelectorAll('.t2v-tool-activity')).toHaveLength(1);
    expect(screen.getByText('Working…')).toBeTruthy();

    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).toBeNull());
  });

  it('an approved tool that reported nothing is the finished row once it has run', async () => {
    const t2v = newClient();
    const ran = gate();
    const answer = gate();
    scripted(t2v, [[approvalRequired('read_scan', 'call-1')]]);
    vi.spyOn(t2v, 'respondToApproval' as never).mockImplementation((() =>
      (async function* () {
        await ran.opened;
        yield { type: 'approval_result', toolName: 'read_scan', decision: 'once' } as ChatEvent;
        await answer.opened;
        yield done();
      })()) as never);
    await mount(t2v, {});
    await screen.findByRole('button', { name: 'Allow once' });
    await act(async () => {
      void t2v.approveToolCall({ action: 'once' });
      await Promise.resolve();
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());

    await settle(false);
    await act(async () => {
      ran.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).toBeNull());

    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("an approved tool's finished row shows what it returned", async () => {
    const t2v = newClient();
    const ran = gate();
    scripted(t2v, [[approvalRequired('read_scan', 'call-1')]]);
    vi.spyOn(t2v, 'respondToApproval' as never).mockImplementation((() =>
      (async function* () {
        await ran.opened;
        yield { type: 'approval_result', toolName: 'read_scan', decision: 'once' } as ChatEvent;
        yield done();
      })()) as never);
    await mount(t2v, {});
    await screen.findByRole('button', { name: 'Allow once' });
    await act(async () => {
      void t2v.approveToolCall({ action: 'once' });
      await Promise.resolve();
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());

    await settle(false, 'read_scan', { result: 'Opened series 2', isError: false, returnDirect: false });
    await act(async () => {
      ran.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(await screen.findByText(/used tool/i));
    await waitFor(() =>
      expect(document.querySelector('.aui-tool-fallback-result-content')?.textContent).toBe('Opened series 2'),
    );
  });

  it('an approved tool keeps its row the same way', async () => {
    const t2v = newClient();
    const ran = gate();
    const answer = gate();
    scripted(t2v, [[approvalRequired('read_scan', 'call-1')]]);
    vi.spyOn(t2v, 'respondToApproval' as never).mockImplementation((() =>
      (async function* () {
        await ran.opened;
        yield { type: 'approval_result', toolName: 'read_scan', decision: 'once' } as ChatEvent;
        await answer.opened;
        yield { type: 'text', content: 'Final answer' } as ChatEvent;
        yield done();
      })()) as never);
    await mount(t2v, {});
    await screen.findByRole('button', { name: 'Allow once' });
    await act(async () => {
      void t2v.approveToolCall({ action: 'once' });
      await Promise.resolve();
    });

    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).not.toBeNull());
    await emit(t2v, 1, { stage: 'writing', label: 'Writing the report', text: 'Draft' });
    await emit(t2v, 1, null);
    await settle(true);
    expect(spinner()).toBeNull();
    await act(async () => {
      ran.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The decision is reported once the tool has run; the row stays.
    expect(document.querySelector('.t2v-tool-activity')).not.toBeNull();
    expect(screen.getByText('Draft')).toBeTruthy();

    await act(async () => {
      answer.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(document.querySelector('.t2v-tool-activity')).toBeNull());
    expect(screen.getByText('Final answer')).toBeTruthy();
    expect(screen.queryByText('Draft')).toBeNull();
  });
});

describe('the tool progress store', () => {
  type Listener = (e: { toolName: string; callId: number; progress: ToolProgress | null }) => void;
  const fakeClient = () => {
    const listeners = new Set<Listener>();
    return {
      on: (_event: 'toolProgress', cb: Listener) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      emit: (e: Parameters<Listener>[0]) => listeners.forEach((cb) => cb(e)),
      size: () => listeners.size,
    };
  };

  it('tells only the rows of the tool that reported', () => {
    const client = fakeClient();
    const store = createToolProgressStore(client as never);
    const off = store.connect();
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe('scan', a);
    store.subscribe('other', b);

    const update = { stage: 's', label: 'Scanning' };
    client.emit({ toolName: 'scan', callId: 1, progress: update });
    expect(store.get('scan')).toEqual({ callId: 1, progress: update, settledAt: null });
    expect(store.get('other')).toBeNull();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();

    // A null for another call changes nothing and wakes nobody.
    client.emit({ toolName: 'scan', callId: 2, progress: null });
    expect(store.get('scan')?.settledAt).toBeNull();
    expect(a).toHaveBeenCalledTimes(1);

    // The call's own null marks it settled and keeps its last report.
    client.emit({ toolName: 'scan', callId: 1, progress: null });
    expect(store.get('scan')).toMatchObject({ callId: 1, progress: update, settledAt: expect.any(Number) });
    expect(a).toHaveBeenCalledTimes(2);
    client.emit({ toolName: 'scan', callId: 1, progress: null });
    expect(a).toHaveBeenCalledTimes(2);

    // Its row has stopped running: the entry goes. Only a settled entry, only for its call.
    store.release('scan', 2);
    expect(store.get('scan')).not.toBeNull();
    store.release('scan', 1);
    expect(store.get('scan')).toBeNull();
    expect(a).toHaveBeenCalledTimes(3);
    client.emit({ toolName: 'scan', callId: 3, progress: update });
    store.release('scan', 3);
    expect(store.get('scan')?.callId).toBe(3);

    off();
    expect(client.size()).toBe(0);
  });
});

describe('a tool call waiting on the end-user', () => {
  const card = (props: Partial<Talk2ViewChatProps> = {}) => {
    const t2v = newClient();
    scripted(t2v, [[approvalRequired('send_email', 'call-9', { to: 'a@b.c' })]]);
    return { t2v, mounted: mount(t2v, props) };
  };

  it('offers allow / always / deny, and pretty-prints the arguments', async () => {
    const { mounted } = card();
    await mounted;
    expect(await screen.findByRole('button', { name: 'Allow once' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(document.querySelector('pre')!.textContent).toBe('{\n  "to": "a@b.c"\n}');
  });

  it('warns before a tool that changes the document, and denies in two steps', async () => {
    const { t2v, mounted } = card({
      isToolDestructive: (name) => name === 'send_email',
      describeToolActivity: () => 'Send an email to a@b.c',
    });
    await mounted;
    const approve = vi.spyOn(t2v, 'approveToolCall').mockResolvedValue(undefined);

    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toBe(
      'This will modify your document: Send an email to a@b.c. Review before approving.',
    );
    expect(warning.querySelector('strong')!.textContent).toBe('Send an email to a@b.c');

    // One tap does not deny: the reason field and a confirm come first.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    });
    expect(approve).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/reason for denying/i), {
      target: { value: 'wrong recipient' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm deny' }));
    });
    expect(approve).toHaveBeenCalledWith({ action: 'deny', feedback: 'wrong recipient' });
  });

  it('shows the tool\u2019s own description, unattributed and clamped', async () => {
    // `approval.prompt` is the TOOL's registered description — the text the
    // integrator writes for the model (`tools.getDescription()` in sessions.ts)
    // — not anything the agent composed. An earlier version labelled it "The
    // assistant says:", which dressed first-party documentation up as untrusted
    // model output.
    //
    // It is written for a model, so it runs long: on a 320px task pane an
    // unclamped one pushed the destructive warning and the buttons below the
    // fold. The clamp is CSS (`.t2v-tool-approval-prompt`), so the full text
    // stays in the DOM for a screen reader and in `title` for a pointer.
    const { mounted } = card();
    await mounted;
    await screen.findByRole('button', { name: 'Allow once' });
    expect(screen.queryByText('The assistant says:')).toBeNull();
    const line = document.querySelector('.t2v-tool-approval-prompt')!;
    expect(line.textContent).toBe('Run send_email');
    expect(line.getAttribute('title')).toBe('Run send_email');
  });

  it('comes back to the thread when it arrives while another view is open', async () => {
    // The thread is `inert` whenever another view is up, so a card arriving
    // while the end-user is in Settings is on screen and unclickable.
    const t2v = newClient();
    scripted(t2v, [[]]);
    await mount(t2v, {});

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    });
    expect(document.querySelector('.t2v-chat-settings')).toBeTruthy();
    expect(document.querySelector<HTMLElement>('.aui-modal-thread')!.inert).toBe(true);

    await act(async () => {
      (
        t2v as unknown as { emitter: { emit: (e: string, p: unknown) => void } }
      ).emitter.emit('approvalChange', {
        toolName: 'send_email',
        toolCallId: 'call-9',
        arguments: {},
        prompt: 'Run send_email',
      });
    });
    await waitFor(() =>
      expect(document.querySelector<HTMLElement>('.aui-modal-thread')!.inert).toBe(false),
    );
    expect(document.querySelector('.t2v-chat-settings')).toBeNull();
  });

  it('leaves a half-typed sign-in alone', async () => {
    // Account is the one view that holds something worth losing. A decision
    // that waits a moment longer is the better trade.
    const t2v = newClient();
    scripted(t2v, [[]]);
    await mount(t2v, {});

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Account' }));
    });
    expect(document.querySelector('.t2v-chat-account')).toBeTruthy();

    await act(async () => {
      (
        t2v as unknown as { emitter: { emit: (e: string, p: unknown) => void } }
      ).emitter.emit('approvalChange', {
        toolName: 'send_email',
        toolCallId: 'call-9',
        arguments: {},
        prompt: 'Run send_email',
      });
    });
    expect(document.querySelector('.t2v-chat-account')).toBeTruthy();
  });

  it('leaves the warning out for a tool that only reads', async () => {
    const { mounted } = card({ isToolDestructive: () => false });
    await mounted;
    await screen.findByRole('button', { name: 'Allow once' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lets the host write its own warning', async () => {
    const { mounted } = card({
      isToolDestructive: () => true,
      destructiveWarning: (name) => <span>Careful with {name}</span>,
    });
    await mounted;
    expect((await screen.findByRole('alert')).textContent).toBe('Careful with send_email');
  });

  it('sends edited arguments with a one-off allow, and withdraws "Always allow"', async () => {
    const { t2v, mounted } = card();
    await mounted;
    const approve = vi.spyOn(t2v, 'approveToolCall').mockResolvedValue(undefined);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /edit arguments/i }));
    });
    fireEvent.change(screen.getByLabelText(/arguments/i), {
      target: { value: '{"to":"safe@example.com"}' },
    });

    // Edits apply to this call only, so a standing permission is off the table.
    expect(
      (screen.getByRole('button', { name: 'Always allow' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    });
    expect(approve).toHaveBeenCalledWith({
      action: 'once',
      updatedInput: { to: 'safe@example.com' },
    });
  });

  it('refuses to allow arguments that are not valid JSON', async () => {
    const { t2v, mounted } = card();
    await mounted;
    const approve = vi.spyOn(t2v, 'approveToolCall').mockResolvedValue(undefined);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /edit arguments/i }));
    });
    fireEvent.change(screen.getByLabelText(/arguments/i), { target: { value: '{oops' } });
    expect((screen.getByRole('button', { name: 'Allow once' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(approve).not.toHaveBeenCalled();
  });

  it('does nothing when the card is answering a decision that has moved on', async () => {
    const t2v = newClient();
    const approve = vi.spyOn(t2v, 'approveToolCall').mockResolvedValue(undefined);
    render(
      <ChatProvider client={t2v}>
        <ToolFallback
          {...({
            toolName: 'send_email',
            args: { to: 'a@b.c' },
            argsText: '{"to":"a@b.c"}',
            status: { type: 'requires-action', reason: 'tool-calls' },
            approval: { id: 'call-gone', prompt: 'Run send_email' },
          } as never)}
        />
      </ChatProvider>,
    );
    // The client holds no decision at all, so this card's is not the live one.
    expect(t2v.pendingApproval).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    });
    expect(approve).not.toHaveBeenCalled();
  });
});

describe('a tool call that has finished', () => {
  it('collapses into the turn\u2019s tool group, and opens to the arguments', async () => {
    const t2v = newClient();
    scripted(t2v, [[toolCall('insert_text', 'call-1', { chars: 240 }), done()]]);
    await mount(t2v, {});

    // A settled turn folds its tool calls away: one line, opened on demand.
    const group = await screen.findByRole('button', { name: '1 tool call' });
    expect(screen.queryByRole('button', { name: /used tool: insert_text/i })).toBeNull();
    await act(async () => {
      fireEvent.click(group);
    });

    const trigger = await screen.findByRole('button', { name: /used tool: insert_text/i });
    expect(screen.queryByText(/"chars": 240/)).toBeNull();
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => expect(screen.getByText(/"chars": 240/)).toBeTruthy());
  });
});
