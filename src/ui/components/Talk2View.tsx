import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { T2VProvider, useT2V } from '../../react/T2VProvider.js';
import { useUserPreferences } from '../../react/useUserPreferences.js';
import { usePartnerConfig } from '../../react/usePartnerConfig.js';
import { preferencesAfterEffortRefusal, preferencesAfterModelSwitch, resolveModelChoice } from '../../model-choice.js';
import { modelSwitchedNotice } from '../../model-switched.js';
import { Talk2ViewContext, ChatContext } from '../context.js';
import { injectTheme, injectFonts } from '../theme.js';
import { injectComponentStyles } from '../styles.js';
import type { Attachment, Talk2ViewTheme, DisplayMessage, PendingApproval, HumanDecision, ClientTool, ClientToolSchema } from '../../types.js';

export interface Talk2ViewProps {
  partnerKey: string;
  baseUrl?: string;
  model?: string;
  systemPrompt?: string;
  tools?: (ClientToolSchema | ClientTool)[];
  theme?: Talk2ViewTheme;
  /** Enable debug logging to the browser console. */
  debug?: boolean;
  children: React.ReactNode;
}

/**
 * Root provider for Talk2View UI components.
 *
 * Wraps the internal T2VProvider (so hooks like usePartnerConfig, useUserPreferences work)
 * and adds the new Talk2ViewContext + ChatContext for the rebuilt UI layer.
 */
export function Talk2View({ partnerKey, baseUrl, model, systemPrompt, tools, theme, debug, children }: Talk2ViewProps) {
  return (
    <T2VProvider partnerKey={partnerKey} baseUrl={baseUrl} model={model} debug={debug}>
      <InnerProvider systemPrompt={systemPrompt} tools={tools} theme={theme}>
        {children}
      </InnerProvider>
    </T2VProvider>
  );
}

function InnerProvider({
  systemPrompt,
  tools,
  theme,
  children,
}: {
  systemPrompt?: string;
  tools?: (ClientToolSchema | ClientTool)[];
  theme?: Talk2ViewTheme;
  children: React.ReactNode;
}) {
  // Get the t2v instance from T2VProvider (single source of truth)
  const { t2v, user, isAuthenticated } = useT2V();
  const { preferences, updatePreferences } = useUserPreferences();
  const { config: partnerConfig } = usePartnerConfig();

  // Resolve model and effort: user preference > Talk2View prop > partner config
  // default. Each source supplies both halves of the pair.
  const { model: resolvedModel, reasoningEffort: resolvedEffort } = resolveModelChoice(
    preferences,
    t2v.config,
    partnerConfig,
  );
  // Read by the refusal listeners below without re-subscribing on every change.
  const currentPreferences = useRef(preferences);
  currentPreferences.current = preferences;
  // The model the next message is sent with, read by the modelSwitched listener.
  const currentModel = useRef(resolvedModel);
  currentModel.current = resolvedModel;

  // Inject theme + fonts + component styles
  useEffect(() => {
    injectTheme(theme ?? {});
    injectFonts();
    injectComponentStyles();
  }, [theme]);

  // Register tools
  useEffect(() => {
    if (!tools || tools.length === 0) return;
    const schemas = tools.map((tool) => {
      const { execute: _execute, ...schema } = tool as ClientTool;
      return schema as ClientToolSchema;
    });
    // Nobody signed in: hold them and send nothing. The engine registers tools
    // per end-user, so it could only refuse (401), on every page load of every
    // signed-out visitor. The session started for whoever signs in, or for the
    // guest a first message starts, sends them; so does a call.
    if (t2v.auth.getUser()?.id) t2v.tools.register(schemas).catch(() => {});
    else t2v.tools.keep(schemas);
    for (const tool of tools) {
      if ('execute' in tool && tool.execute) {
        t2v.tools.handle(tool.name, tool.execute);
      }
    }
  }, [t2v, tools]);

  // Chat state synced from Talk2View events
  const [messages, setMessages] = useState<DisplayMessage[]>(t2v.messages);
  const [isLoading, setIsLoading] = useState(t2v.isLoading);
  const [error, setError] = useState<string | null>(t2v.error);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(t2v.pendingApproval);
  const [agentStatus, setAgentStatus] = useState<{ status: string; message: string } | null>(null);
  const [threadId, setThreadId] = useState<string | null>(t2v.threadId);
  const [alwaysAllowedTools, setAlwaysAllowedTools] = useState<ReadonlySet<string>>(t2v.alwaysAllowedTools);
  const [isAnonymous, setIsAnonymous] = useState(() => t2v.auth.isAnonymous());
  const [demoLimitReached, setDemoLimitReached] = useState(false);
  const [anonymousUnavailable, setAnonymousUnavailable] = useState(false);
  // The notice for a retired model the engine replaced; a new switch replaces it.
  const [modelNotice, setModelNotice] = useState<string | null>(null);

  useEffect(() => {
    // The engine refused the stored effort (or gated it): store what it will
    // accept so the next message does not repeat the refusal.
    const applyRefusal = (refusal: { model: string | null; reasoningEffort: string | null }) => {
      const next = preferencesAfterEffortRefusal(currentPreferences.current, refusal);
      if (next) updatePreferences(next);
    };
    const unsubs = [
      t2v.on('messagesChange', setMessages),
      t2v.on('loadingChange', setIsLoading),
      t2v.on('errorChange', setError),
      t2v.on('approvalChange', setPendingApproval),
      t2v.on('statusChange', (s) => setAgentStatus(s ? { status: s.type, message: s.message } : null)),
      t2v.on('threadIdChange', setThreadId),
      t2v.on('alwaysAllowedChange', setAlwaysAllowedTools),
      t2v.on('demoLimitReached', () => setDemoLimitReached(true)),
      t2v.on('anonymousUnavailable', () => setAnonymousUnavailable(true)),
      t2v.on('modelGated', (refusal) => {
        if (refusal.reasoningEffort !== null) applyRefusal(refusal);
      }),
      t2v.on('reasoningEffortUnsupported', applyRefusal),
      // A retired model was replaced. When it is the one this panel sends,
      // store the replacement (and its effort), so the picker shows it and the
      // next message sends it, and say so. A switch of another model (the
      // host's configured one, reported when a session is created) leaves the
      // end-user's pick alone and says nothing. Image switches are always told.
      t2v.on('modelSwitched', (s) => {
        const next = preferencesAfterModelSwitch(s, { model: currentModel.current });
        if (next) updatePreferences(next);
        if (next || s.kind === 'image') setModelNotice(modelSwitchedNotice(s));
      }),
    ];
    return () => unsubs.forEach((u) => u());
  }, [t2v, updatePreferences]);

  // Recompute anonymity whenever auth changes. When the user signs in after the
  // demo limit was hit or anonymous sign-in was refused, close the gate AND
  // auto-resume the interrupted task: the core has already reset the orphaned
  // anonymous session on the identity change, so the resend lands in a fresh
  // session owned by the now-authenticated user.
  useEffect(() => {
    const anon = t2v.auth.isAnonymous();
    setIsAnonymous(anon);
    if (user !== null && !anon && (demoLimitReached || anonymousUnavailable)) {
      setDemoLimitReached(false);
      setAnonymousUnavailable(false);
      void t2v.retryLastMessage();
    }
  }, [t2v, user, demoLimitReached, anonymousUnavailable]);

  const sendMessage = useCallback(
    (content: string, options?: { attachments?: Attachment[] }) =>
      t2v.sendMessage(content, {
        systemPrompt,
        model: resolvedModel,
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
        ...options,
      }),
    [t2v, systemPrompt, resolvedModel, resolvedEffort],
  );
  const approveToolCall = useCallback((d: HumanDecision) => t2v.approveToolCall(d), [t2v]);
  const retryLastMessage = useCallback(() => t2v.retryLastMessage(), [t2v]);
  const stop = useCallback(() => t2v.stop(), [t2v]);
  const clearMessages = useCallback(() => t2v.clearMessages(), [t2v]);
  const clearError = useCallback(() => t2v.clearError(), [t2v]);
  const dismissModelNotice = useCallback(() => setModelNotice(null), []);

  const t2vValue = useMemo(
    () => ({ t2v, user, isAuthenticated, isAnonymous, demoLimitReached, anonymousUnavailable }),
    [t2v, user, isAuthenticated, isAnonymous, demoLimitReached, anonymousUnavailable],
  );
  const chatValue = useMemo(() => ({
    messages, isLoading, error, pendingApproval, agentStatus, threadId, alwaysAllowedTools,
    sendMessage, approveToolCall, retryLastMessage, stop, clearMessages, clearError,
    modelNotice, dismissModelNotice,
  }), [messages, isLoading, error, pendingApproval, agentStatus, threadId, alwaysAllowedTools,
    sendMessage, approveToolCall, retryLastMessage, stop, clearMessages, clearError,
    modelNotice, dismissModelNotice]);

  return (
    <Talk2ViewContext.Provider value={t2vValue}>
      <ChatContext.Provider value={chatValue}>
        <div data-talk2view="" style={{ fontFamily: 'var(--t2v-font)', color: 'var(--t2v-foreground)' }}>
          {children}
        </div>
      </ChatContext.Provider>
    </Talk2ViewContext.Provider>
  );
}
