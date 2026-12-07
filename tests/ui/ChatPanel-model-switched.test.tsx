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
import { beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({ models: [] as unknown[] }));

vi.mock('../../src/client', () => ({
  T2VClient: vi.fn().mockImplementation(function () { return {
    request: vi.fn().mockImplementation(async (path: string) => {
      if (path === '/v1/models') return { object: 'list', data: engine.models };
      if (path === '/v1/config') return { default_llm_model: null, default_stt_model: null, default_image_model: null, system_prompt: null };
      return { data: [] };
    }),
    streamRequest: vi.fn(),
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
import { useTalk2View } from '../../src/ui/context';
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
function Grab() {
  client = useTalk2View().t2v;
  return null;
}

async function renderPanel() {
  render(
    <Talk2ViewProvider partnerKey="pk_test_x">
      <Grab />
      <ChatPanel />
    </Talk2ViewProvider>,
  );
  await waitFor(() => expect(client).toBeDefined());
}

const emit = (s: ModelSwitched) => act(() => {
  (client as unknown as Emitting).emitter.emit('modelSwitched', s);
});

beforeEach(() => {
  localStorage.clear();
  engine.models = [argon, hydrogenPrivate];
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
