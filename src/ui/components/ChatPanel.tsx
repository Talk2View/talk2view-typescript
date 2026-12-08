import React, { useState, useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { DisplayMessage } from '../../types.js';
import { useTalk2View, useChat } from '../context.js';
import { ChatHeader } from './ChatHeader.js';
import { LoginForm } from './LoginForm.js';
import { MessageList } from './MessageList.js';
import { Composer } from './Composer.js';
import { WelcomeScreen } from './WelcomeScreen.js';
import { SettingsPanel } from './SettingsPanel.js';
import { useUserPreferences } from '../../react/useUserPreferences.js';
import { usePartnerConfig } from '../../react/usePartnerConfig.js';
import { reasoningEffortLabel, resolveModelChoice } from '../../model-choice.js';

const FONT_SCALE: Record<string, number> = { small: 0.75, medium: 0.875, large: 1 };

export interface ChatPanelProps {
  welcome?: { heading?: string; suggestions?: string[] };
  signupUrl?: string;
  /**
   * Let logged-out visitors chat as guests (default true). That needs a partner
   * key that allows guests: where the engine refuses, the sign-in form shows
   * instead. false always asks visitors to sign in first.
   */
  allowAnonymous?: boolean;
  /** URL of a password-reset page. When set, the login form shows a
   *  "Forgot password?" link to it. */
  resetPasswordUrl?: string;
  /** Where the reset-password link opens. Defaults to '_blank' (new tab);
   *  pass '_self' for a page in your own app. */
  resetPasswordTarget?: '_self' | '_blank';
  /**
   * Map an in-progress tool call to friendly status text (e.g. "Inserting 240
   * chars at end"). When provided, a live status row is shown above the composer
   * while the agent works; return null to fall back to the agent's own status.
   */
  describeToolActivity?: (toolName: string, args?: Record<string, unknown>) => string | null;
  /**
   * Mark a pending tool approval as destructive. When it returns true, a warning
   * banner is shown above the composer until the user approves or denies.
   */
  isToolDestructive?: (toolName: string, args?: Record<string, unknown>) => boolean;
  /** Custom warning node for the destructive-approval banner (defaults to a generic message). */
  destructiveWarning?: (toolName: string, activity: string | null) => React.ReactNode;
  /** Visually merge consecutive assistant messages into one turn (hide repeated avatars). */
  groupAssistantMessages?: boolean;
}

export function ChatPanel({
  welcome,
  signupUrl,
  allowAnonymous = true,
  resetPasswordUrl,
  resetPasswordTarget,
  describeToolActivity,
  isToolDestructive,
  destructiveWarning,
  groupAssistantMessages,
}: ChatPanelProps) {
  const { isAuthenticated, isAnonymous, demoLimitReached, anonymousUnavailable, t2v } = useTalk2View();
  const { messages, clearMessages, error, clearError, pendingApproval, modelNotice, dismissModelNotice } = useChat();
  const { preferences } = useUserPreferences();
  const { config: partnerConfig } = usePartnerConfig();
  const [view, setView] = useState<'chat' | 'settings' | 'login'>('chat');
  const panel = useRef<HTMLDivElement>(null);
  const fontSize = FONT_SCALE[preferences.fontSize ?? 'medium'] ?? 0.875;
  // Show the model id verbatim (no `openrouter/` stripping) so direct-API models
  // like `anthropic/...` stay unambiguous next to `openrouter/anthropic/...`,
  // and the reasoning effort sent with it, if any.
  const choice = resolveModelChoice(preferences, t2v.config, partnerConfig);
  const modelDisplay = choice.model
    ? `${choice.model}${choice.reasoningEffort ? ` · ${reasoningEffortLabel(choice.reasoningEffort)}` : ''}`
    : '';

  // Show the login gate when a logged-out visitor can't use anonymous access
  // (the app disallows it, or the partner refused anonymous sign-in), or once an
  // anonymous visitor exhausts the demo budget.
  const showLoginGate =
    (!isAuthenticated && (!allowAnonymous || anonymousUnavailable)) || demoLimitReached;
  const inChat = !showLoginGate;

  useEffect(() => { if (!isAuthenticated) setView('chat'); }, [isAuthenticated]);
  // Return to chat once the visitor is actually signed in to a real account.
  // Guard on isAuthenticated too: a logged-out visitor (post sign-out) is also
  // !isAnonymous, and without it the login view would close the instant it opens.
  useEffect(() => {
    if (isAuthenticated && !isAnonymous && view === 'login') setView('chat');
  }, [isAuthenticated, isAnonymous, view]);

  return (
    <div ref={panel} style={{
      display: 'flex', flexDirection: 'column', height: '100%',
      background: 'var(--t2v-bg)', fontSize: `${fontSize}rem`, fontFamily: 'var(--t2v-font)',
    }}>
      {inChat && (
        <ChatHeader view={view}
          isAuthenticated={isAuthenticated}
          isAnonymous={isAnonymous}
          onSettingsClick={() => setView('settings')}
          onSignIn={() => setView('login')}
          onBackClick={() => setView('chat')}
          onNewChat={() => clearMessages()}
          onSignOut={() => t2v.auth.logout()}
        />
      )}
      {showLoginGate ? (
        <LoginForm
          signupUrl={signupUrl}
          resetPasswordUrl={resetPasswordUrl}
          resetPasswordTarget={resetPasswordTarget}
          heading={demoLimitReached ? 'You’ve reached the demo limit' : undefined}
          // /ui saves nothing: the conversation lives in this page's memory.
          // Once the visitor is signed in to an account, <Talk2View> puts it
          // back on screen and resends the turn the limit stopped.
          subheading={demoLimitReached ? 'Create an account to keep chatting — this conversation carries on.' : undefined}
          defaultMode={demoLimitReached ? 'signup' : 'login'}
        />
      ) : view === 'settings' ? (
        <div style={{ flex: 1, overflow: 'auto' }}><SettingsPanel hideHeader /></div>
      ) : view === 'login' ? (
        <LoginForm signupUrl={signupUrl} defaultMode="login" resetPasswordUrl={resetPasswordUrl} resetPasswordTarget={resetPasswordTarget} />
      ) : messages.length === 0 ? (
        <WelcomeScreen heading={welcome?.heading} suggestions={welcome?.suggestions} />
      ) : (
        <MessageList groupAssistantMessages={groupAssistantMessages} />
      )}
      {inChat && view === 'chat' && isToolDestructive && pendingApproval &&
        isToolDestructive(pendingApproval.toolName, pendingApproval.arguments) && (
          <DestructiveBanner
            toolName={pendingApproval.toolName}
            activity={describeToolActivity?.(pendingApproval.toolName, pendingApproval.arguments) ?? null}
            render={destructiveWarning}
          />
        )}
      {inChat && view === 'chat' && describeToolActivity && (
        <AgentStatusRow describeToolActivity={describeToolActivity} />
      )}
      {/* Mounted while empty, so a screen reader announces the text when it
          arrives; `role="status"` only while it has something to say. */}
      <div
        aria-live="polite"
        aria-atomic="true"
        role={inChat && view === 'chat' && modelNotice ? 'status' : undefined}
        style={inChat && view === 'chat' && modelNotice ? {
          display: 'flex', alignItems: 'flex-start', gap: '8px',
          margin: '0 12px 8px', padding: '8px 12px',
          border: '1px solid var(--t2v-border)',
          borderRadius: 'var(--t2v-radius-sm)',
          fontSize: '12px',
          color: 'var(--t2v-muted)',
          fontFamily: 'var(--t2v-font)',
        } : undefined}
      >
        {inChat && view === 'chat' && modelNotice ? (
          <>
            <span title={modelNotice} style={{ flex: 1, lineHeight: 1.4 }}>{modelNotice}</span>
            <button
              onClick={() => {
                dismissModelNotice?.();
                // Focus would otherwise fall to the page: back to the composer,
                // else to the panel itself.
                const composer = panel.current?.querySelector('textarea');
                if (composer) composer.focus();
                else if (panel.current) {
                  panel.current.tabIndex = -1;
                  panel.current.focus();
                }
              }}
              aria-label="Dismiss"
              style={{
                background: 'transparent', border: 'none', cursor: 'pointer',
                padding: 0, color: 'var(--t2v-muted)', display: 'flex',
              }}
            >
              <X size={14} />
            </button>
          </>
        ) : null}
      </div>
      {inChat && view === 'chat' && error && (
        <div
          role="alert"
          style={{
            display: 'flex', alignItems: 'flex-start', gap: '8px',
            margin: '0 12px 8px', padding: '8px 12px',
            background: 'rgba(220,38,38,0.06)',
            border: '1px solid rgba(220,38,38,0.15)',
            borderRadius: 'var(--t2v-radius-sm)',
            fontSize: '12px',
            color: 'var(--t2v-error)',
            fontFamily: 'var(--t2v-font)',
          }}
        >
          <span style={{ flex: 1, lineHeight: 1.4 }}>{error}</span>
          <button
            onClick={clearError}
            aria-label="Dismiss error"
            style={{
              background: 'transparent', border: 'none', cursor: 'pointer',
              padding: 0, color: 'var(--t2v-error)', display: 'flex',
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {inChat && view === 'chat' && modelDisplay && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          padding: '4px 12px',
          fontSize: '10px',
          fontFamily: 'var(--t2v-font-mono)',
          color: 'var(--t2v-muted)',
          letterSpacing: '0.3px',
          borderTop: '1px solid var(--t2v-border)',
        }}>
          {modelDisplay}
        </div>
      )}
      {inChat && view === 'chat' && <Composer />}
    </div>
  );
}

/** Find the most recent still-running tool step across all messages. */
export function findRunningStep(
  messages: DisplayMessage[],
): { name: string; args?: Record<string, unknown> } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const steps = messages[i]?.steps;
    if (!steps) continue;
    for (let j = steps.length - 1; j >= 0; j--) {
      const step = steps[j]!;
      if (step.status === 'running') return { name: step.name, args: step.args };
    }
  }
  return null;
}

/**
 * Live status row shown above the composer while the agent works. Prefers the
 * consumer's tool-activity description for the running tool, then the agent's
 * own status message, then a generic "Thinking".
 */
function AgentStatusRow({
  describeToolActivity,
}: {
  describeToolActivity: (toolName: string, args?: Record<string, unknown>) => string | null;
}) {
  const { messages, isLoading, agentStatus } = useChat();
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!isLoading) {
      setSeconds(0);
      return;
    }
    const id = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [isLoading]);

  const runningStep = findRunningStep(messages);
  const toolActivity = runningStep ? describeToolActivity(runningStep.name, runningStep.args) : null;
  const statusText = toolActivity || agentStatus?.message || (isLoading ? 'Thinking' : null);
  if (!statusText) return null;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-start',
        gap: 6,
        padding: '2px 12px',
        fontSize: '10px',
        fontFamily: 'var(--t2v-font-mono)',
        letterSpacing: '0.3px',
        background: 'transparent',
      }}
    >
      <span style={{ display: 'inline-flex', gap: 2 }}>
        <Dot delay={0} />
        <Dot delay={150} />
        <Dot delay={300} />
      </span>
      <span
        style={{
          color: 'var(--t2v-accent)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {statusText}
        {seconds > 0 ? ` ${seconds}s` : ''}
      </span>
    </div>
  );
}

function Dot({ delay }: { delay: number }) {
  return (
    <span
      style={{
        width: 4,
        height: 4,
        borderRadius: 4,
        background: 'var(--t2v-accent)',
        animation: 't2v-dot-bounce 1s infinite ease-in-out',
        animationDelay: `${delay}ms`,
        display: 'inline-block',
      }}
    />
  );
}

/** Warning banner shown above the composer when a destructive tool awaits approval. */
function DestructiveBanner({
  toolName,
  activity,
  render,
}: {
  toolName: string;
  activity: string | null;
  render?: (toolName: string, activity: string | null) => React.ReactNode;
}) {
  return (
    <div
      role="alert"
      style={{
        padding: '6px 12px',
        fontSize: '11px',
        fontFamily: 'var(--t2v-font)',
        color: '#92400e',
        background: 'rgba(234, 179, 8, 0.12)',
        borderTop: '1px solid rgba(234, 179, 8, 0.35)',
        borderBottom: '1px solid rgba(234, 179, 8, 0.35)',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
      }}
    >
      {render ? (
        render(toolName, activity)
      ) : (
        <>
          <span aria-hidden>!</span>
          <span>
            This action is destructive: <strong>{activity ?? toolName}</strong>. Review before
            approving.
          </span>
        </>
      )}
    </div>
  );
}
