import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import type { DisplayMessage, PendingApproval, UserPreferences } from '../../src/types';

const runningMessage: DisplayMessage = {
  id: 'a1',
  role: 'assistant',
  content: '',
  timestamp: new Date(0),
  steps: [{ name: 'insert_content', status: 'running', args: { text: 'hello' } }],
};

const pendingApproval: PendingApproval = {
  toolCallId: 'tc1',
  toolName: 'delete_content',
  arguments: { range: 'all' },
  description: 'Delete everything',
};

let chatState: Record<string, unknown>;
let PREFS: UserPreferences;

vi.mock('../../src/ui/context', () => ({
  useTalk2View: () => ({
    isAuthenticated: true,
    isAnonymous: false,
    demoLimitReached: false,
    t2v: { config: { model: 'gpt-4' }, auth: { logout: vi.fn() } },
  }),
  useChat: () => chatState,
}));

vi.mock('../../src/react/useUserPreferences', () => ({
  useUserPreferences: () => ({ preferences: PREFS }),
}));
vi.mock('../../src/react/usePartnerConfig', () => ({
  usePartnerConfig: () => ({ config: { default_llm_model: '' } }),
}));

// Stub heavy children so we isolate ChatPanel's own status row + banner.
vi.mock('../../src/ui/components/ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('../../src/ui/components/LoginForm', () => ({ LoginForm: () => null }));
vi.mock('../../src/ui/components/Composer', () => ({ Composer: () => null }));
vi.mock('../../src/ui/components/WelcomeScreen', () => ({ WelcomeScreen: () => null }));
vi.mock('../../src/ui/components/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('../../src/ui/components/MessageList', () => ({
  MessageList: () => React.createElement('div', { 'data-testid': 'messagelist' }),
}));

import { ChatPanel } from '../../src/ui/components/ChatPanel';

beforeEach(() => {
  PREFS = { fontSize: 'medium' };
  chatState = {
    messages: [runningMessage],
    isLoading: true,
    error: null,
    clearError: vi.fn(),
    clearMessages: vi.fn(),
    agentStatus: null,
    pendingApproval: null,
    approveToolCall: vi.fn(),
  };
});

describe('ChatPanel customization hooks', () => {
  it('shows the tool-activity status row using describeToolActivity', () => {
    const { getByText } = render(
      React.createElement(ChatPanel, {
        describeToolActivity: (name: string) =>
          name === 'insert_content' ? 'Inserting hello' : null,
      }),
    );
    expect(getByText('Inserting hello')).toBeTruthy();
  });

  it('does NOT show a status row when describeToolActivity is not provided', () => {
    const { queryByText } = render(React.createElement(ChatPanel, {}));
    expect(queryByText('Inserting hello')).toBeNull();
    expect(queryByText('Thinking')).toBeNull();
  });

  it('shows the destructive banner with custom warning for a destructive pending approval', () => {
    chatState.pendingApproval = pendingApproval;
    const { getByText } = render(
      React.createElement(ChatPanel, {
        isToolDestructive: (name: string) => name === 'delete_content',
        destructiveWarning: (name: string) => `Danger: ${name}`,
      }),
    );
    expect(getByText('Danger: delete_content')).toBeTruthy();
  });

  it('does NOT show the destructive banner when the tool is not flagged destructive', () => {
    chatState.pendingApproval = pendingApproval;
    const { queryByText } = render(
      React.createElement(ChatPanel, {
        isToolDestructive: () => false,
        destructiveWarning: (name: string) => `Danger: ${name}`,
      }),
    );
    expect(queryByText('Danger: delete_content')).toBeNull();
  });
});

describe('ChatPanel model footer', () => {
  it('shows the effort beside the model in the footer', () => {
    PREFS = { fontSize: 'medium', model: 'gemini-4-hydrogen', reasoningEffort: 'high' };
    render(React.createElement(ChatPanel, {}));
    expect(screen.getByText('gemini-4-hydrogen · High')).toBeTruthy();
  });

  it('shows the model alone when no effort is chosen', () => {
    PREFS = { fontSize: 'medium', model: 'gpt-5.5' };
    render(React.createElement(ChatPanel, {}));
    expect(screen.getByText('gpt-5.5')).toBeTruthy();
  });
});

describe('ChatPanel model notice', () => {
  const NOTICE = 'Google: Gemini 4 Argon is no longer available, so this chat switched to gemini-4-hydrogen-private.';

  it('shows the model notice as a status line, apart from the error banner', () => {
    chatState.modelNotice = NOTICE;
    chatState.dismissModelNotice = vi.fn();
    chatState.error = 'Something went wrong';
    render(React.createElement(ChatPanel, {}));
    const notice = screen.getByRole('status');
    expect(notice.textContent).toBe(NOTICE);
    // The title is on the text, not on the region, so it is not read as its name.
    expect(notice.getAttribute('title')).toBeNull();
    expect(notice.querySelector('span')?.getAttribute('title')).toBe(NOTICE);
    // Directly above the error banner.
    expect(notice.nextElementSibling).toBe(screen.getByRole('alert'));
  });

  it('dismisses the model notice', () => {
    chatState.modelNotice = NOTICE;
    chatState.dismissModelNotice = vi.fn();
    render(React.createElement(ChatPanel, {}));
    screen.getByRole('button', { name: 'Dismiss' }).click();
    expect(chatState.dismissModelNotice).toHaveBeenCalledTimes(1);
    // Focus goes back into the panel, not to the page. (Composer is stubbed
    // out here, so it lands on the panel itself.)
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.contains(document.querySelector('[aria-live="polite"]'))).toBe(true);
  });

  it('keeps an empty live region mounted when there is no notice', () => {
    const { container } = render(React.createElement(ChatPanel, {}));
    expect(screen.queryByRole('status')).toBeNull();
    const region = container.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(region!.textContent).toBe('');
  });
});
