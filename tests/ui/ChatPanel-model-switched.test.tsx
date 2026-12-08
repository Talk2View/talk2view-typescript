/**
 * <ChatPanel> inside <Talk2View> when the engine replaces a retired model:
 * the notice line shows, the stored pick moves to the replacement (with its
 * effort), and Settings shows it selected.
 *
 * ChatPanel.test.tsx stubs the context to test the panel's own rendering; this
 * file renders the real provider, so the event travels the whole way.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({
  models: [] as unknown[],
  /** What POST /v1/sessions answers with. */
  session: {} as Record<string, unknown>,
  sessionBodies: [] as Record<string, unknown>[],
  turnBodies: [] as Record<string, unknown>[],
}));

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return {
    request: vi.fn().mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path === '/v1/sessions') {
        engine.sessionBodies.push(JSON.parse(init?.body ?? '{}'));
        return engine.session;
      }
      if (path === '/v1/models') return { object: 'list', data: engine.models };
      if (path === '/v1/config') return { default_llm_model: null, default_stt_model: null, default_image_model: null, system_prompt: null };
      return { data: [] };
    }),
    streamRequest: vi.fn().mockImplementation(async function* (_path: string, body: Record<string, unknown>) {
      engine.turnBodies.push(body);
      yield { id: 't', object: 'chat.completion.chunk', created: 0, model: 'm', thread_id: 'th',
        choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }] };
    }),
    uploadRequest: vi.fn(),
  }; }),
}));
vi.mock('../../src/auth', () => ({
  T2VAuth: vi.fn().mockImplementation(function () { return {
    onAuthStateChange: vi.fn().mockReturnValue(() => {}),
    getUser: vi.fn().mockReturnValue(null),
    startAnonymous: vi.fn().mockResolvedValue(null),
    isAnonymous: vi.fn().mockReturnValue(false),
    listen: vi.fn(),
    destroy: vi.fn(),
  }; }),
}));

import { ChatPanel, Talk2View as Talk2ViewProvider } from '../../src/ui';
import { useChat, useTalk2View, type ChatContextValue } from '../../src/ui/context';
import { modelSwitchedNotice } from '../../src/model-switched';
import { getUserPreferences, setUserPreferences } from '../../src/storage';
import type { Model, ModelSwitched } from '../../src/types';
import type { Talk2View } from '../../src/index';

type Emitting = { emitter: { emit: (name: string, payload: unknown) => void } };

const base = { object: 'model', created: 0, owned_by: 'gemini' };
const argon: Model = { ...base, id: 'gemini-4-argon', reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'low' };
const hydrogenPrivate: Model = { ...base, id: 'gemini-4-hydrogen-private', reasoning_efforts: ['low', 'medium'], default_reasoning_effort: 'medium' };

const SWITCH: ModelSwitched = {
  kind: 'llm', reason: 'retired', from: 'gemini-4-argon', fromName: 'Google: Gemini 4 Argon',
  to: 'gemini-4-hydrogen-private', toEffort: 'low', source: 'request',
};

const stored = (): Record<string, unknown> => JSON.parse(getUserPreferences() ?? '{}');

let client: Talk2View;
let chat: ChatContextValue;
function Grab() {
  client = useTalk2View().t2v;
  chat = useChat();
  return null;
}

async function renderPanel(model?: string) {
  render(
    <Talk2ViewProvider partnerKey="pk_test_x" model={model}>
      <Grab />
      <ChatPanel />
    </Talk2ViewProvider>,
  );
  await waitFor(() => expect(client).toBeDefined());
}

const emit = (s: ModelSwitched) => act(() => {
  (client as unknown as Emitting).emitter.emit('modelSwitched', s);
});

beforeAll(() => {
  // The message list scrolls itself to the newest message; jsdom has no scrollTo.
  Element.prototype.scrollTo ??= () => {};
});

beforeEach(() => {
  localStorage.clear();
  engine.models = [argon, hydrogenPrivate];
  engine.session = { session_id: 's1', thread_id: 'th1', model: 'm' };
  engine.sessionBodies = [];
  engine.turnBodies = [];
});

describe('<ChatPanel> and a switch reported when the session is created', () => {
  // The host configures a retired model; the engine reports it when the
  // session is created, whatever the end-user picked.
  const created = () => {
    engine.session = {
      session_id: 's1', thread_id: 'th1', model: 'gemini-4-hydrogen-private',
      model_switched: { kind: 'llm', reason: 'retired', from: 'gemini-4-argon', from_name: 'Google: Gemini 4 Argon',
        to: 'gemini-4-hydrogen-private', to_effort: 'low', source: 'request' },
    };
  };
  const send = () => act(async () => { await chat.sendMessage('hi'); });

  it('leaves a different stored pick alone and says nothing', async () => {
    created();
    setUserPreferences(JSON.stringify({ model: 'medgemma-27b' }));
    await renderPanel('gemini-4-argon');
    const seen: unknown[] = [];
    client.on('modelSwitched', (s) => seen.push(s));
    await send();
    expect(engine.sessionBodies).toEqual([{ model: 'gemini-4-argon' }]);
    expect(seen).toHaveLength(1);
    expect(engine.turnBodies[0]).toMatchObject({ model: 'medgemma-27b' });
    expect(stored()).toEqual({ model: 'medgemma-27b' });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('stores the replacement and says so when nothing is stored', async () => {
    created();
    await renderPanel('gemini-4-argon');
    await send();
    await waitFor(() => expect(stored()).toEqual({ model: 'gemini-4-hydrogen-private', reasoningEffort: 'low' }));
    expect((await screen.findByRole('status')).textContent).toBe(
      'Google: Gemini 4 Argon is no longer available, so this chat switched to gemini-4-hydrogen-private.');
  });

  it('stores the replacement and says so when the stored pick is the retired model', async () => {
    created();
    setUserPreferences(JSON.stringify({ model: 'gemini-4-argon', reasoningEffort: 'high' }));
    await renderPanel('gemini-4-argon');
    await send();
    await waitFor(() => expect(stored()).toEqual({ model: 'gemini-4-hydrogen-private', reasoningEffort: 'low' }));
    expect((await screen.findByRole('status')).textContent).toContain('no longer available');
  });
});

describe('<ChatPanel> on modelSwitched', () => {
  it('shows the model notice and stores the new pick', async () => {
    setUserPreferences(JSON.stringify({ model: 'gemini-4-argon', reasoningEffort: 'high', fontSize: 'large' }));
    await renderPanel();
    emit(SWITCH);
    const notice = await screen.findByRole('status');
    expect(notice.textContent).toBe(modelSwitchedNotice(SWITCH));
    await waitFor(() => expect(stored()).toEqual({ model: 'gemini-4-hydrogen-private', reasoningEffort: 'low', fontSize: 'large' }));
    // The footer shows what the next message is sent with.
    await screen.findByText('gemini-4-hydrogen-private · Low');

    // Settings then shows the replacement selected.
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByText('Settings'));
    await waitFor(() => {
      const select = document.querySelector('select') as HTMLSelectElement | null;
      expect(select?.value).toBe('gemini-4-hydrogen-private');
    });
  });

  it('clears a stored effort when the engine sends none', async () => {
    setUserPreferences(JSON.stringify({ model: 'gemini-4-argon', reasoningEffort: 'high' }));
    await renderPanel();
    const { toEffort: _, ...noEffort } = SWITCH;
    emit(noEffort);
    await waitFor(() => expect(stored()).toEqual({ model: 'gemini-4-hydrogen-private' }));
  });

  it('dismisses the model notice, and a new switch shows it again', async () => {
    await renderPanel();
    emit(SWITCH);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    // Focus goes back to the composer, not to the page.
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    emit({ ...SWITCH, kind: 'image', from: 'a', to: 'b', fromName: undefined, toEffort: undefined });
    expect((await screen.findByRole('status')).textContent).toBe('a is no longer available, so new images use b.');
  });

  it('an image switch shows the notice and leaves the stored pick alone', async () => {
    setUserPreferences(JSON.stringify({ model: 'gemini-4-argon', reasoningEffort: 'high' }));
    await renderPanel();
    emit({ kind: 'image', reason: 'retired', from: 'gemini-3.1-flash-image', to: 'gemini-3-pro-image', source: 'request' });
    await screen.findByRole('status');
    expect(stored()).toEqual({ model: 'gemini-4-argon', reasoningEffort: 'high' });
  });
});
