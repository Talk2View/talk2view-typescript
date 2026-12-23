/**
 * Talk2View SDK — Add AI-powered natural language control to any application.
 *
 * @example
 * ```typescript
 * import { Talk2View } from '@talk2view/sdk';
 *
 * const t2v = new Talk2View({ partnerKey: 'pk_live_abc123' });
 *
 * // Nobody signed in? Where your partner key allows guests, chat() starts a
 * // guest (anonymous) session by itself. Where it does not, nothing is sent
 * // and the client says so — show your sign-in instead:
 * t2v.on('anonymousUnavailable', () => showSignIn());
 * // After the guest limit, listen for the prompt to sign up:
 * t2v.on('demoLimitReached', () => showSignupPrompt());
 * // A model, or a model at a reasoning effort, that needs a paid plan
 * // (403 model_gated): the thread shows the engine's message; open your upgrade.
 * t2v.on('modelGated', ({ model, reasoningEffort }) => showUpgrade(model, reasoningEffort));
 * // A reasoning effort the model does not offer (400 reasoning_effort_not_supported):
 * // the thread says so, and Retry sends the model at its default effort.
 * t2v.on('reasoningEffortUnsupported', ({ supported }) => console.log(supported));
 * // Convert the guest into a real account (history is preserved). The
 * // anonymous session stays live until the emailed confirmation link is
 * // clicked — check `confirmationRequired` to prompt the user to check email:
 * const { confirmationRequired } = await t2v.auth.signup('user@example.com', 'password');
 *
 * // Register the tools, then attach their handlers.
 * await t2v.tools.register([{
 *   name: 'create_shape',
 *   description: 'Create a 3D shape',
 *   parameters: { type: 'object', properties: { ... }, required: [...] },
 * }]);
 *
 * t2v.tools.handle('create_shape', async (args) => {
 *   return JSON.stringify(await myApp.createShape(args));
 * });
 *
 * for await (const event of t2v.chat('Make a red cylinder')) {
 *   if (event.type === 'text') console.log(event.content);
 * }
 * ```
 */

import { T2VAuth } from './auth.js';
import { T2VClient } from './client.js';
import { ATTACHMENT_TYPES_LABEL, isAllowedAttachmentType } from './constants.js';
import { CompletionStreamError, NetworkError, REASONING_EFFORT_RESET_MESSAGE, SESSION_EXPIRED_MESSAGE, T2VError } from './errors.js';
import { TypedEventEmitter } from './event-emitter.js';
import { turnChoice, type ModelChoice } from './model-choice.js';
import { getIsAnonymous, hasValidTokens } from './storage.js';
import { T2VSession, buildUserContent } from './sessions.js';
import { T2VSkills } from './skills.js';
import { T2VTools, stripNullArgs, type ToolSettledEvent } from './tools.js';
import { T2VVoice } from './voice-facade.js';
import type { AgentStatus, Attachment, AudioModelsResponse, ChatEvent, CompletionsBody, CompletionStreamEvent, ChatMessage, ConversationSnapshot, CreateSessionResponse, DisplayMessage, HumanDecision, PartnerConfig, PendingApproval, Model, ModelsResponse, ModelSwitched, ReasoningEffort, T2VConfig, T2VEventMap, ToolStep, TranscriptionResponse } from './types.js';

/**
 * Refusals from POST /v1/auth/anonymous that only signing in — or Talk2View
 * finishing setup for the partner — can get past: the partner offers no
 * anonymous access, today's daily anonymous cap is used up, the partner
 * requires a Turnstile token this client didn't send, or Turnstile isn't
 * configured yet for a partner that requires it. `anonymous_unavailable` (the
 * claim RPC failing) is deliberately NOT here: it's a transient 503, and
 * sticking on it would flip the sign-in form on for the rest of the session
 * over a momentary blip. It falls through to the `console.warn` retry path.
 *
 * `partner_key_error` is here for a different reason: nothing the end-user can
 * do fixes it, and the engine only says it on this call. Every later request
 * carries no user token yet, so the engine answers "Missing authorization
 * token" instead — which the client reads as an expired session and reports as
 * "Session expired. Please log in again." Catching it here is what keeps a
 * mistyped key from being announced as the end-user's fault.
 */
const ANONYMOUS_UNAVAILABLE_TYPES = new Set([
  'anonymous_access_disabled',
  'anonymous_daily_cap_reached',
  'captcha_required',
  'captcha_invalid',
  'captcha_unavailable',
  'partner_key_error',
]);

/**
 * The engine's "Session not found": chat sessions live in its memory, so a
 * deploy, a restart or an eviction loses them (ADR 0005 — sessions are
 * disposable and the client's chat history is authoritative). `not_found` is
 * the engine's generic catch-all error type on both `/messages` and `/resume`
 * today — the only 404 type either endpoint raises for a dead session.
 * `session_not_found` is also accepted: it's the engine's dedicated
 * `SessionNotFoundError` type, not raised there yet, but matching it too
 * means a future rename to the specific type doesn't silently stop recovery.
 */
function isSessionGone(err: unknown): boolean {
  return (
    err instanceof T2VError &&
    err.statusCode === 404 &&
    (err.type === 'not_found' || err.type === 'session_not_found')
  );
}

/** The most of a tool's result its finished row keeps; the engine gets all of it. */
const STEP_RESULT_MAX_CHARS = 2000;

/**
 * What a finished row shows as the call's result. A `return_direct` tool's
 * result is the reply under the row, so the row says so instead of repeating
 * it; a long one is cut short, saying how much was left out.
 */
function stepResult(result: string, returnDirect: boolean): string {
  if (returnDirect) return 'Shown below as the reply.';
  if (result.length <= STEP_RESULT_MAX_CHARS) return result;
  return `${result.slice(0, STEP_RESULT_MAX_CHARS)}\u2026 (${result.length - STEP_RESULT_MAX_CHARS} more characters)`;
}

/** Index of the newest `running` step of `toolName`, or -1. */
function lastRunningStep(steps: ToolStep[] | undefined, toolName: string): number {
  for (let i = (steps?.length ?? 0) - 1; i >= 0; i--) {
    if (steps![i]!.name === toolName && steps![i]!.status === 'running') return i;
  }
  return -1;
}

/**
 * Shown when the engine lost the chat session mid-turn: nothing is resent,
 * because the tool handler has already run on this side.
 */
const SESSION_LOST_MESSAGE =
  'The chat session ended before that step could be confirmed, so the assistant never got the result. It may already have been applied — check before sending your message again.';

/** Shown when the end-user denied the call, so nothing ran and there's nothing to check. */
const SESSION_LOST_AFTER_DENY_MESSAGE =
  'The chat session ended before that step could be confirmed, so the assistant never got your answer. Send your message again.';

type SessionClearCallback = () => void;
type SessionCreateCallback = (toolNames: string[]) => void;

/** Short, debug-log-safe preview of message content (string or parts). */
function previewContent(content: ChatMessage['content']): string {
  if (typeof content !== 'string') return '[multimodal content]';
  return content.slice(0, 80) + (content.length > 80 ? '...' : '');
}

export class Talk2View {
  readonly auth: T2VAuth;
  readonly tools: T2VTools;
  readonly skills: T2VSkills;
  private readonly client: T2VClient;
  readonly config: T2VConfig;
  private currentSession: T2VSession | null = null;
  /** The signed-in user id the current session belongs to, to detect identity changes. */
  private _authUserId: string | null = null;
  /**
   * Whether that id was a guest's when it arrived. Recorded then, because by
   * the time the next identity reaches us `auth.isAnonymous()` describes the
   * new one, not the one leaving.
   */
  private _authAnonymous = false;
  private sessionClearListeners: Set<SessionClearCallback> = new Set();
  private sessionCreateListeners: Set<SessionCreateCallback> = new Set();

  // ── getConfig single-flight + cache ─────────────────────────────────────
  // Partner config is auth-scoped (not session-scoped) and stable for the life
  // of a login. Many components mount usePartnerConfig and each calls
  // getConfig(), so without coalescing we fire N concurrent GET /v1/config on
  // startup. Share one in-flight request and cache its result; invalidate when
  // auth state changes (login/logout/user switch).
  private _configCache: PartnerConfig | null = null;
  private _configInFlight: Promise<PartnerConfig> | null = null;

  // ── State management ────────────────────────────────────────────────────
  private _messages: DisplayMessage[] = [];          // UI display (segmented)
  private _conversationHistory: ChatMessage[] = [];  // LLM history (clean user/assistant alternation)
  private _isLoading = false;
  private _error: string | null = null;
  private _pendingApproval: PendingApproval | null = null;
  private _agentStatus: AgentStatus | null = null;
  private _threadId: string | null = null;
  private _alwaysAllowedTools = new Set<string>();
  private _lastUserMessage: string | null = null;
  private _lastUserAttachments: Attachment[] | null = null;
  /** The model and effort the caller gave for the last turn (not the config fallback); Retry resends them. */
  private _lastUserModel?: string;
  private _lastUserReasoningEffort?: ReasoningEffort;
  /**
   * Set when the engine refused the last turn's effort: Retry then sends the
   * model alone, whether the effort came from the turn or from the config,
   * so the model's default applies. Holds the model the refusal named.
   */
  private _retryWithoutEffort: { model: string | null } | null = null;
  /** True while that Retry runs: a session it creates leaves the configured effort out too. */
  private _createSessionWithoutEffort = false;
  /**
   * Retired chat models, keyed by the retired id: the model and effort the
   * engine switched each to (`model_switched`). Sent in place of the retired
   * id from then on, so the engine does not switch and notify on every turn.
   * Kept for the life of the client, across conversations: a retired model
   * stays retired. The caller's config is never changed.
   */
  private _retired = new Map<string, { model: string; reasoningEffort?: ReasoningEffort }>();
  private _messageCounter = 0;
  /**
   * Bumped whenever the conversation on screen is replaced — a switch to
   * another one, a new one, a clear. A turn that started under an older number
   * must not write into the one that replaced it: its text would arrive in
   * somebody else's transcript, and the assistant turn it records at the end
   * would go into somebody else's history.
   */
  private _conversationEpoch = 0;
  /** Aborts the in-flight response stream when the user stops generation. */
  private _streamAbort: AbortController | null = null;
  /** The turn being consumed hears here when a client tool it is running settles. */
  private _onToolSettled: ((event: ToolSettledEvent) => void) | null = null;
  /** True between stop() and stream teardown, so the abort isn't surfaced as an error. */
  private _stopped = false;
  private readonly emitter = new TypedEventEmitter<T2VEventMap>();
  private _voice: T2VVoice | null = null;

  private debug(...args: unknown[]): void {
    if (this.config.debug) console.log('[T2V]', ...args);
  }

  constructor(config: T2VConfig) {
    if (config.voiceApiUrl) {
      console.warn(
        '[Talk2View] voiceApiUrl is deprecated and has no effect. ' +
        'Voice requests now route through baseUrl. ' +
        'Remove voiceApiUrl from your T2VConfig.',
      );
    }
    this.config = config;
    this.client = new T2VClient(config);
    this.auth = new T2VAuth(this.client);
    // What each registration was sent for: who is signed in, and the engine
    // session the client knows of, so an identical list is not sent again to
    // the session that already holds it.
    const scope = () => ({
      userId: this.auth.getUser?.()?.id ?? null,
      sessionId: this.currentSession?.id ?? null,
    });
    this.tools = new T2VTools(this.client, {
      scope,
      defaultTimeoutMs: config.toolTimeoutMs,
      onProgress: (event) => this.emitter.emit('toolProgress', event),
      onSettled: (event) => this._onToolSettled?.(event),
    });
    this.skills = new T2VSkills(this.client, scope);

    // Seed the tracked identity from any session already restored at construction
    // time, so an initial auth event that merely re-announces the same user does
    // not spuriously reset a healthy session (dropping its thread mid-task).
    this._authUserId = this.auth.getUser?.()?.id ?? null;
    this._authAnonymous = this._authUserId !== null && this.auth.isAnonymous?.() === true;

    // Auth state changes (login, logout, anonymous start, user switch) drop the
    // auth-scoped config cache so a stale partner config never leaks across users.
    // They also reset the chat session when the *identity* changes: the server
    // owns a session by user_id, so reusing an anonymous session after signing
    // into a different account would 404 ("Session not found") and lose the task.
    // Token refreshes don't fire this (only genuine identity events do), and a
    // convert keeps the same id — so the create-account flow is left untouched.
    this.auth.onAuthStateChange((user) => {
      this.invalidateConfigCache();
      const userId = user?.id ?? null;
      if (userId !== this._authUserId) {
        this._warmUp = null; // a different end-user has a different key
        const previousId = this._authUserId;
        // Whose conversation is on screen, decided before anything below moves.
        // It follows the end-user out of a guest session or out of no session
        // into the account they sign in to — the visitor who typed first, the
        // guest who hit the limit — and nowhere else. An account's conversation
        // never goes on to whoever is next, and signing out ends it.
        const forget =
          previousId !== null && (this.auth.signingOut === true || !this._authAnonymous);
        // An account's session that died on its own — a refresh token revoked
        // or expired, a sign-out in another tab — empties the chat without the
        // end-user doing anything. The request that found out cannot say so:
        // its conversation has gone, so its error goes with it. Say it here,
        // when there was something on screen to lose.
        const expired =
          forget &&
          userId === null &&
          this.auth.signingOut !== true &&
          (this._messages.length > 0 || this._isLoading);
        this._authUserId = userId;
        // The engine picks a retired model's replacement for one end-user's
        // plan; whoever comes next gets their own.
        this._retired.clear();
        this.endVoiceCallForIdentityChange(previousId, userId);
        this.resetSessionForIdentityChange();
        if (forget) this.forgetConversation();
        if (expired) this.setError(SESSION_EXPIRED_MESSAGE);
      }
      this._authAnonymous = userId !== null && this.auth.isAnonymous?.() === true;
    });
  }

  /**
   * The realtime voice agent (`<VoiceButton>` uses this). A thin facade built
   * on first access; the voice controller and the Pipecat client libraries
   * load on the first `start()`.
   */
  get voice(): T2VVoice {
    if (!this._voice) {
      this._voice = new T2VVoice({
        request: (endpoint, options) => this.client.request(endpoint, options),
        ensureSession: () => this.ensureSessionWithTools(),
        getValidAccessToken: (opts) => this.auth.getValidAccessToken(opts),
        tools: this.tools,
        partnerKey: this.config.partnerKey,
        // A voice call's turns run on the session the mint names, never on a
        // new one: the end-user has one engine session per partner.
        sessionFor: (sessionId) =>
          new T2VSession(
            { session_id: sessionId, thread_id: '', model: this.config.model ?? '' },
            this.client,
            this.tools,
            this.config,
          ),
      });
    }
    return this._voice;
  }

  /**
   * Create a new chat session.
   *
   * The client tools and the end-user's skills are registered on it (they are
   * session-scoped on the engine), alongside the session request rather than
   * after it. A list the engine already accepted on this very session, for
   * this end-user, unchanged since, is not sent again.
   */
  async createSession(): Promise<T2VSession> {
    const withoutEffort = this._createSessionWithoutEffort;
    const replaced = this.replaceRetired({
      model: this.config.model,
      reasoningEffort: withoutEffort ? undefined : this.config.reasoningEffort,
    });
    // Retrying a refused effort: the replacement's model only, not its effort.
    const choice = withoutEffort ? { model: replaced.model } : replaced;
    // A DELETE from clearSession() still on its way must land first, or it
    // could delete the session this creates, with what is registered on it.
    if (this._sessionDelete) await this._sessionDelete;
    const created = this.client.request<CreateSessionResponse>('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({
        model: choice.model,
        ...(choice.reasoningEffort ? { reasoning_effort: choice.reasoningEffort } : {}),
      }),
    });
    const createdId = created.then(
      (r) => r.session_id,
      () => null,
    );

    // Tools and skills are session-scoped on the engine. Both requests go now,
    // in parallel with the session request (they reach the end-user's one
    // engine session, so their order does not matter), unless the engine
    // already holds the same list on a known session: then they wait for the
    // session id and are skipped when it is that one. Failure is non-fatal:
    // the session is still usable, and the provider-level effect retries
    // registration on the next render cycle.
    const fresh = this._registrationsStale;
    this._registrationsStale = false;
    const options = { session: createdId, fresh };
    const toolsRun = this.tools.reRegister(options).then(
      (result) => result?.registered ?? null,
      (err: unknown) => {
        console.warn('[Talk2View] Failed to re-register tools on new session:', err);
        return null;
      },
    );
    // Skills are session-scoped too, and the end-user's live on their device:
    // a host that loaded them once would otherwise lose them the moment the
    // session turned over — on sign-in, on recovery, on a fresh visit.
    const userSkills = this.skills.getAll();
    const skillsRun =
      userSkills.length > 0
        ? this.skills.register(userSkills, options).then(
            () => undefined,
            (err: unknown) => {
              console.warn('[Talk2View] Failed to re-register skills on new session:', err);
            },
          )
        : undefined;

    // The registrations never reject (failures are logged above), so nothing
    // is left unhandled when this throws.
    const response = await created;

    const session = new T2VSession(response, this.client, this.tools, this.config);
    this.currentSession = session;
    if (session.modelSwitched) this.applyModelSwitch(session.modelSwitched);

    const [toolNames] = await Promise.all([toolsRun, skillsRun]);
    if (toolNames) {
      for (const listener of this.sessionCreateListeners) {
        listener(toolNames);
      }
    }

    return session;
  }

  /** A `DELETE /v1/sessions/:id` from {@link clearSession} still in flight. */
  private _sessionDelete: Promise<void> | null = null;

  /**
   * Set when the engine session is gone (deleted by {@link clearSession}, or
   * lost mid-turn) and with it what was registered on it: the next
   * {@link createSession} sends the tools and skills without first checking.
   */
  private _registrationsStale = false;

  private forgetRegistrations(): void {
    this._registrationsStale = true;
  }

  /** Whether `session` is still the live session — false if clearSession() or an identity change replaced it since. */
  private isCurrentSession(session: T2VSession): boolean {
    return this.currentSession?.id === session.id;
  }

  /**
   * Start an anonymous session when nothing is signed in and auto-start is on.
   * Returns false when the server refused anonymous sign-in for a reason only
   * signing in can fix: `anonymousUnavailable` is emitted, and the caller must
   * not send anything.
   */
  private autoStartAnonymous(): Promise<boolean> {
    if (hasValidTokens() || this.config.anonymousAutoStart === false) return Promise.resolve(true);
    // Shared: callers that arrive together (the two model lists, a message and
    // an upload) must not each create a guest account.
    this._anonymousStart ??= this.startAnonymousOnce().finally(() => {
      this._anonymousStart = null;
    });
    return this._anonymousStart;
  }

  private _anonymousStart: Promise<boolean> | null = null;

  /**
   * Make sure there is a session to send with — starting the anonymous one if
   * nothing is signed in and auto-start is on. Every call that needs auth does
   * this itself; call it early (when a mic or a composer opens) to take the
   * round trip off the end-user's first real action. Resolves false when the
   * partner refuses anonymous access and the end-user has to sign in.
   */
  ensureSession(): Promise<boolean> {
    return this.autoStartAnonymous();
  }

  /** Tools registered for one identity, by {@link ensureSessionWithTools}. */
  private _toolsFor: { userId: string; run: Promise<void> } | null = null;

  /**
   * {@link ensureSession}, then the tools registered for whoever that is. For a
   * path that never runs {@link createSession} (voice), which is where chat
   * re-registers them. Registration is per end-user on the server: a
   * signed-out visitor's page-load register 401s, so without this the guest a
   * call starts has none of the site's tools. Once per identity; a failure is
   * not fatal and is retried on the next call.
   */
  private async ensureSessionWithTools(): Promise<boolean> {
    if (!(await this.ensureSession())) return false;
    const userId = this.auth.getUser?.()?.id ?? null;
    if (userId === null) return true;
    if (this._toolsFor?.userId !== userId) {
      // Skipped when the chat session the call will run on already holds them.
      const current = this.currentSession?.id;
      const run = this.tools.reRegister(current ? { session: Promise.resolve(current) } : undefined).then(
        () => undefined,
        (err: unknown) => {
          if (this._toolsFor?.run === run) this._toolsFor = null;
          console.warn('[Talk2View] Failed to register tools for voice:', err);
        },
      );
      this._toolsFor = { userId, run };
    }
    await this._toolsFor.run;
    return true;
  }

  private _warmUp: Promise<void> | null = null;

  /**
   * Ask the engine to get this end-user ready for their first AI call. A new
   * end-user's virtual key is minted on first use and that takes seconds; call
   * this at the first sign of intent — a first keystroke, a mic tap — so it
   * happens while they are still typing or talking. Not on chat open: a visitor
   * who opens the chat and leaves should cost nothing.
   *
   * Safe to call as often as you like: one request per signed-in identity, and
   * it never rejects (an engine without the endpoint is a silent no-op).
   */
  warmUp(): Promise<void> {
    if (this._warmUp) return this._warmUp;
    // Declared first so the body can name its own promise; it only does so
    // after an await, by which time the assignment below has happened.
    let run!: Promise<void>;
    run = (async () => {
      try {
        const loggedOut = !hasValidTokens();
        if (loggedOut && this.config.anonymousAutoStart === false) return;
        if (!(await this.autoStartAnonymous())) return;
        // Starting logged out, our own anonymous sign-in just fired the
        // identity-change handler, which forgot this run; it is still the run
        // for this end-user. Already signed in, nothing of ours fires it — so a
        // cleared cache there means a genuinely different end-user: leave it.
        if (loggedOut) this._warmUp = run;
        await this.client.request('/v1/account/warm', { method: 'POST' });
      } catch {
        // Best effort. The first real request mints the key itself.
      }
    })();
    this._warmUp = run;
    return this._warmUp;
  }

  private async startAnonymousOnce(): Promise<boolean> {
    try {
      await this.auth.startAnonymous();
    } catch (err) {
      if (err instanceof T2VError && ANONYMOUS_UNAVAILABLE_TYPES.has(err.type)) {
        this.emitter.emit('anonymousUnavailable', err.type);
        return false;
      }
      console.warn('[Talk2View] Anonymous auto-start failed:', err);
    }
    return true;
  }

  /**
   * Send a message with automatic session management and tool handling.
   *
   * Creates a session if one doesn't exist. Tool calls are handled
   * automatically if handlers are registered via `t2v.tools.handle()`.
   */
  async *chat(
    message: string,
    options?: {
      systemPrompt?: string;
      model?: string;
      /**
       * Only for a model whose `reasoning_efforts` lists it. The engine ignores
       * it for a model with no effort control and answers 400
       * `reasoning_effort_not_supported` for a value the model does not list.
       */
      reasoningEffort?: ReasoningEffort;
      history?: ChatMessage[];
      signal?: AbortSignal;
      attachments?: Attachment[];
    },
  ): AsyncGenerator<ChatEvent> {
    // Auto-start an anonymous session if nothing is authenticated yet.
    if (!(await this.autoStartAnonymous())) return;

    if (!this.currentSession) {
      await this.createSession();
    }

    yield* this.observeSwitches(this.sendWithSessionRecovery(this.currentSession!, message, this.withReplacement(options)));
  }

  /**
   * The turn's options with a retired model (the turn's or the config's)
   * replaced, with the replacement's effort. With none retired, `options`
   * itself, so the request is the one 0.28.0 sends.
   */
  private withReplacement<T extends ModelChoice>(options: T | undefined): T | undefined {
    const choice = turnChoice(options, this.config);
    const replaced = this.replaceRetired(choice);
    if (replaced === choice) return options;
    return { ...options, model: replaced.model, reasoningEffort: replaced.reasoningEffort } as T;
  }

  /**
   * Pass a turn's events through, storing each `model_switched` (and emitting
   * `modelSwitched`) before it is yielded. Stored whatever happens to the turn
   * after it, an error, a stop or another conversation on screen: the engine
   * counts the signal as delivered once the chunk is read.
   */
  private async *observeSwitches(events: AsyncGenerator<ChatEvent>): AsyncGenerator<ChatEvent> {
    for await (const event of events) {
      if (event.type === 'model_switched') {
        const { type: _type, ...switched } = event;
        this.applyModelSwitch(switched);
      }
      yield event;
    }
  }

  /**
   * Send a turn, and recover once if the engine has lost the chat session.
   *
   * A deploy or an eviction leaves the id dead, and every later turn on it
   * fails. A new session rebuilds the conversation from the history this turn
   * replays, so resending is safe — but only before any event has been yielded:
   * once the reply has started, a failure mid-stream may have had side effects.
   */
  private async *sendWithSessionRecovery(
    session: T2VSession,
    message: string,
    options?: {
      systemPrompt?: string;
      model?: string;
      /**
       * Only for a model whose `reasoning_efforts` lists it. The engine ignores
       * it for a model with no effort control and answers 400
       * `reasoning_effort_not_supported` for a value the model does not list.
       */
      reasoningEffort?: ReasoningEffort;
      history?: ChatMessage[];
      signal?: AbortSignal;
      attachments?: Attachment[];
    },
  ): AsyncGenerator<ChatEvent> {
    let started = false;
    try {
      for await (const event of session.sendMessage(message, options)) {
        started = true;
        yield event;
      }
      return;
    } catch (err) {
      if (!isSessionGone(err)) throw err;
      if (started) {
        // The reply (or a tool resume within it) had already begun, so a
        // handler on the client side may already have run — resending the
        // turn risks running it twice. Report the loss instead.
        this.currentSession = null;
        this.forgetRegistrations();
        yield { type: 'error', message: SESSION_LOST_MESSAGE, errorType: 'session_lost' };
        return;
      }
      // The end-user pressed stop between the 404 and here — don't recover
      // into a turn nobody wants anymore.
      if (options?.signal?.aborted) throw err;
      this.debug('chat session gone; creating a new one and resending the turn');
    }

    this.currentSession = null;
    // The engine lost the session, and what was registered on it.
    this.forgetRegistrations();
    const newSession = await this.createSession();
    // createSession() awaits tool re-registration before returning, and
    // during that window clearSession() or an identity change may have run —
    // possibly after already being clobbered back to a session object by
    // createSession()'s own assignment. Only resend if this recovery's session
    // is still the one in play; otherwise the turn belongs to a chat that's
    // gone, and resending it would land in the wrong (or no) chat.
    if (!this.isCurrentSession(newSession)) return;
    this.emitter.emit('sessionRecovered', newSession.id);
    // The new session may have reported a switch: resend with the replacement.
    yield* newSession.sendMessage(message, this.withReplacement(options));
  }

  /**
   * Stop the in-flight response stream. The partial response received so far is
   * kept. No-op when nothing is generating.
   */
  stop(): void {
    if (!this._isLoading || !this._streamAbort) return;
    this._stopped = true;
    this._streamAbort.abort();
  }

  /**
   * The model lists need auth, and a settings screen can be the first thing a
   * logged-out visitor opens — mirror chat()'s anonymous auto-start.
   */
  private async requireSessionForList(): Promise<void> {
    if (!(await this.autoStartAnonymous())) {
      throw new T2VError('Sign in to see the available models.', 'sign_in_required');
    }
  }

  /**
   * List available LLM models.
   */
  async listModels(): Promise<ModelsResponse> {
    await this.requireSessionForList();
    return this.client.request<ModelsResponse>('/v1/models');
  }

  /**
   * Transcribe audio via the engine's /v1/audio/transcriptions endpoint.
   */
  async transcribe(formData: FormData): Promise<TranscriptionResponse> {
    // Transcription needs auth, and the mic can be a visitor's first action —
    // mirror chat()'s and uploadAttachment()'s anonymous auto-start.
    if (!(await this.autoStartAnonymous())) {
      throw new T2VError('Sign in to use dictation.', 'sign_in_required');
    }
    return this.client.uploadRequest<TranscriptionResponse>('/v1/audio/transcriptions', formData);
  }

  /**
   * Upload a file to attach to chat messages.
   *
   * Accepts images (png/jpeg/webp/gif) and PDFs up to the server's size limit.
   * Pass the returned attachment via `sendMessage(content, { attachments })`.
   *
   * @throws {T2VError} `unsupported_attachment_type` if `file.type` is not an
   *   accepted attachment MIME type — rejected client-side (before any upload)
   *   so every caller, including partners with their own composer, is guarded.
   */
  async uploadAttachment(file: File | Blob, filename?: string): Promise<Attachment> {
    // Reject unsupported types up front — the native file dialog lets users
    // bypass the `accept` hint, and this guards headless callers too, avoiding a
    // wasted round-trip and a bare server 415.
    if (!isAllowedAttachmentType(file.type)) {
      throw new T2VError(
        `Unsupported attachment type${file.type ? ` "${file.type}"` : ''}. ` +
          `Talk2View supports ${ATTACHMENT_TYPES_LABEL}.`,
        'unsupported_attachment_type',
      );
    }
    // Uploads require auth — mirror chat()'s anonymous auto-start.
    if (!(await this.autoStartAnonymous())) {
      throw new T2VError('Sign in to upload files.', 'sign_in_required');
    }
    const formData = new FormData();
    const name = filename ?? (file instanceof File ? file.name : 'file');
    formData.append('file', file, name);
    return this.client.uploadRequest<Attachment>('/v1/attachments', formData);
  }

  /**
   * List available speech-to-text models.
   */
  async listAudioModels(): Promise<AudioModelsResponse> {
    await this.requireSessionForList();
    return this.client.request<AudioModelsResponse>('/v1/audio/models');
  }

  /**
   * Fetch partner-level configuration defaults.
   *
   * Returns the partner's configured default LLM model, STT model, and system prompt.
   * Values are `null` when no partner override is set (global platform defaults apply).
   *
   * Single-flighted and cached: concurrent callers (e.g. several mounted
   * `usePartnerConfig` hooks) share one GET /v1/config, and later callers reuse
   * the cached value. The cache is invalidated on auth state changes, so a fresh
   * login/logout/user switch refetches.
   */
  async getConfig(): Promise<PartnerConfig> {
    if (this._configCache !== null) return this._configCache;
    if (this._configInFlight !== null) return this._configInFlight;

    const inFlight = this.client
      .request<PartnerConfig>('/v1/config')
      .then((config) => {
        this._configCache = config;
        return config;
      })
      .finally(() => {
        this._configInFlight = null;
      });
    this._configInFlight = inFlight;
    return inFlight;
  }

  /**
   * Drop the cached partner config so the next {@link getConfig} refetches.
   * Called on auth state changes (config is auth-scoped, not session-scoped).
   */
  private invalidateConfigCache(): void {
    this._configCache = null;
    this._configInFlight = null;
  }

  /**
   * Send a direct completion request (e.g. MedGemma) routed through the engine.
   */
  async completions(
    body: CompletionsBody,
    options?: { timeout?: number },
  ): Promise<unknown> {
    return this.client.request(
      '/v1/completions',
      { method: 'POST', body: JSON.stringify(body) },
      true,
      options?.timeout,
    );
  }

  /**
   * Stream a direct model call. Yields `text` and `reasoning` deltas, then one
   * `done` event.
   *
   * `timeout` (ms) bounds the whole stream, not just the connection. An abort
   * from `signal` ends the iteration without a `done` event and throws the
   * signal's reason. A failure after the stream opens throws a
   * {@link CompletionStreamError}; a refusal before it opens (bad request,
   * sign-in, gated model) throws as {@link completions} does.
   */
  async *completionsStream(
    body: CompletionsBody,
    options?: { signal?: AbortSignal; timeout?: number },
  ): AsyncGenerator<CompletionStreamEvent> {
    const signal = options?.signal;
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      options?.timeout !== undefined
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, options.timeout)
        : undefined;
    const onCallerAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onCallerAbort);

    let sawDone = false;
    let sawFinish = false;
    let model: string | null = null;
    let finishReason: string | null = null;
    try {
      try {
        for await (const chunk of this.client.streamRequest(
          '/v1/completions',
          { ...body, stream: true },
          controller.signal,
          () => {
            sawDone = true;
          },
        )) {
          const frame = chunk.error as
            | { type?: string; message?: string; status?: number; request_id?: string }
            | undefined;
          if (frame) {
            throw new CompletionStreamError(
              frame.message ?? 'The model call failed',
              frame.type ?? 'upstream_error',
              frame.status ?? null,
              frame.request_id,
            );
          }
          if (chunk.model) model = chunk.model;
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.delta?.reasoning_content) {
            yield { type: 'reasoning', delta: choice.delta.reasoning_content };
          }
          if (choice.delta?.content) {
            yield { type: 'text', delta: choice.delta.content };
          }
          if (choice.finish_reason) {
            sawFinish = true;
            finishReason = choice.finish_reason;
          }
        }
      } catch (err) {
        if (err instanceof CompletionStreamError) throw err;
        if (signal?.aborted) throw signal.reason;
        if (timedOut) {
          throw new CompletionStreamError(`The model call timed out after ${options?.timeout}ms`, 'timeout');
        }
        // Refused before the stream opened: surface as the client throws today.
        if (err instanceof T2VError && !(err instanceof NetworkError)) throw err;
        throw new CompletionStreamError(
          err instanceof Error ? err.message : 'The connection dropped',
          'network',
        );
      }
      if (signal?.aborted) throw signal.reason;
      if (timedOut) {
        throw new CompletionStreamError(`The model call timed out after ${options?.timeout}ms`, 'timeout');
      }
      if (!sawDone && !sawFinish) {
        throw new CompletionStreamError('The connection dropped before the reply finished', 'network');
      }
      yield { type: 'done', model, finishReason };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
      controller.abort();
    }
  }

  /**
   * Respond to a pending approval request (human-in-the-loop).
   *
   * Call this after receiving an 'approval_required' ChatEvent.
   */
  async *respondToApproval(
    approval: PendingApproval,
    decision: HumanDecision,
    signal?: AbortSignal,
  ): AsyncGenerator<ChatEvent> {
    if (!this.currentSession) {
      throw new Error('No active session. Start a conversation first.');
    }
    const session = this.currentSession;
    try {
      yield* this.observeSwitches(session.respondToApproval(approval, decision, signal));
    } catch (err) {
      if (!isSessionGone(err)) throw err;
      // The engine lost the chat session between the approval and the resume.
      // For an allowed tool the client has already run it, so resending the turn
      // could run it twice: drop the session and let the end-user decide.
      this.currentSession = null;
      this.forgetRegistrations();
      this.setPendingApproval(null);
      yield {
        type: 'error',
        message: decision.action === 'deny' ? SESSION_LOST_AFTER_DENY_MESSAGE : SESSION_LOST_MESSAGE,
        errorType: 'session_lost',
      };
    }
  }

  /**
   * Get the current session (if any).
   */
  getSession(): T2VSession | null {
    return this.currentSession;
  }

  /**
   * Clear the current session so the next chat() creates a new one.
   * Also deletes the session on the server so conversation history is reset.
   */
  clearSession(): void {
    if (this.currentSession) {
      const sessionId = this.currentSession.id;
      // Not awaited here: the UI is not held up by server cleanup. The next
      // createSession() waits for it, so it cannot delete the session that
      // replaces this one.
      const deleted: Promise<void> = this.client
        .request(`/v1/sessions/${sessionId}`, { method: 'DELETE' })
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this._sessionDelete === deleted) this._sessionDelete = null;
        });
      this._sessionDelete = deleted;
      // The tools and skills went with it; the next session gets them afresh.
      this.forgetRegistrations();
    }
    this.currentSession = null;
    for (const listener of this.sessionClearListeners) {
      listener();
    }
  }

  /**
   * Forget the engine-side session without deleting it, so the next message
   * opens a fresh one.
   *
   * Unlike {@link clearSession} there is no `DELETE /v1/sessions/:id`. That is
   * the difference that matters when the end-user is only moving away for a
   * moment: the session may still be finishing a turn, and the conversation it
   * belongs to may be one they switch back to. A new session on the next
   * message costs a round trip and nothing else, because the transcript is
   * replayed with every message (ADR 0005).
   *
   * Session-clear listeners are notified, so client tools re-register on the
   * session that replaces it.
   */
  detachSession(): void {
    this.currentSession = null;
    for (const listener of this.sessionClearListeners) {
      listener();
    }
  }

  /**
   * Everything needed to put this conversation back later and carry on with it.
   * Take one before switching away — see {@link restoreConversation}.
   *
   * The arrays are copies; the messages inside them are shared. Nothing in the
   * client mutates a message in place, so treat what you get back as read-only.
   */
  exportConversation(): ConversationSnapshot {
    return {
      messages: [...this._messages],
      history: [...this._conversationHistory],
      threadId: this._threadId,
    };
  }

  /**
   * Put a conversation on screen, replacing whatever is there.
   *
   * The engine is not consulted and does not need to remember anything: the
   * transcript travels with the next message, so a conversation restored after
   * a deploy, a restart or a week away carries on correctly.
   *
   * Everything that belonged to the conversation being replaced goes with it —
   * the error, the loading flag, a tool approval still waiting for an answer,
   * and the tools the end-user allowed for the rest of the session ("always
   * allow" is a grant to a session, not a property of a conversation, so a
   * restored one asks again). A reply still streaming is abandoned: it finishes
   * writing nowhere rather than into the conversation that has just arrived.
   *
   * The engine-side session is detached, not deleted, so a visitor who switches
   * away mid-task can come back to it. See {@link detachSession}.
   */
  restoreConversation(snapshot: ConversationSnapshot): void {
    this.endCurrentTurn();
    this.detachSession();
    this.setMessages([...snapshot.messages]);
    this._conversationHistory = [...snapshot.history];
    this.setThreadId(snapshot.threadId);
    this.setLoading(false);
    this.setError(null);
    this.setPendingApproval(null);
    this.setAgentStatus(null);
    // Reload acts on the last turn of whatever is now on screen, not on the
    // last turn of a conversation the end-user has moved away from.
    const lastUser = [...snapshot.messages].reverse().find((m) => m.role === 'user');
    this._lastUserMessage = lastUser?.content ?? null;
    this._lastUserAttachments = lastUser?.attachments ?? null;
    this.clearTurnChoice();
    this.setAlwaysAllowed(new Set());
  }

  /**
   * Abandon a reply still streaming, and stop the turn behind it writing into
   * whatever replaces the conversation it belongs to.
   */
  private endCurrentTurn(): void {
    this._conversationEpoch += 1;
    this._streamAbort?.abort();
    this._streamAbort = null;
    this._stopped = false;
  }

  /**
   * A call belongs to the account that started it. A deliberate sign-out or a
   * switch to another account hangs it up (`stopped`); a session that died
   * under it (`null` without {@link T2VAuth.logout}) ends it as `auth_expired`,
   * with an `auth_expired` error, so the end-user is told to sign in again.
   *
   * Signed-out → signed-in is not a switch: a call started with no one signed
   * in opens its own guest session, and that identity arriving is the call's
   * owner. Hanging up there made voice unusable for every signed-out visitor.
   */
  private endVoiceCallForIdentityChange(previousId: string | null, userId: string | null): void {
    if (!this._voice) return;
    if (previousId === null) return;
    const expired = userId === null && !this.auth.signingOut;
    void (expired ? this._voice.expire() : this._voice.stop());
  }

  /**
   * Drop the cached session when the signed-in identity changes, so the next
   * chat() opens a fresh session owned by the new user. Unlike {@link clearSession}
   * this does NOT delete the old session on the server: it belongs to the previous
   * identity (we no longer hold its token), and the retention sweep reclaims it.
   * Messages/history are left alone here, so a guest's interrupted task can be
   * resumed in the new session; {@link forgetConversation} is the other half.
   */
  private resetSessionForIdentityChange(): void {
    const hadSession = this.currentSession !== null;
    this.currentSession = null;
    this.setThreadId(null);
    if (hadSession) {
      for (const listener of this.sessionClearListeners) {
        listener();
      }
    }
  }

  /**
   * Take the conversation on screen away when the end-user it belongs to has
   * gone: signed out, or an account replaced by someone else. Kept, it was the
   * next person's to read, and to carry on — the transcript is replayed with
   * every message, so it would have gone to the engine under their account.
   *
   * Everything that belongs to the conversation goes, as in
   * {@link restoreConversation}, including a reply still arriving, which must
   * not finish writing into the empty chat. The engine session is the identity
   * change's to drop (above), and is not deleted: it is not ours any more.
   */
  private forgetConversation(): void {
    this.endCurrentTurn();
    this.setMessages([]);
    this._conversationHistory = [];
    this.setLoading(false);
    this.setError(null);
    this.setPendingApproval(null);
    this.setAgentStatus(null);
    this._lastUserMessage = null;
    this._lastUserAttachments = null;
    this.clearTurnChoice();
    this.setAlwaysAllowed(new Set());
  }

  /**
   * Subscribe to session clear events.
   *
   * Listeners are called when {@link clearSession} runs. This allows hooks
   * like `useT2VTools` to reset client-side state (e.g. tool registration)
   * so that tools are re-registered on the next session.
   *
   * @returns An unsubscribe function.
   */
  onSessionClear(callback: SessionClearCallback): () => void {
    this.sessionClearListeners.add(callback);
    return () => {
      this.sessionClearListeners.delete(callback);
    };
  }

  /**
   * Subscribe to session create events.
   *
   * Listeners are called after {@link createSession} completes and tools
   * have been re-registered on the new session. This allows hooks like
   * `useT2VTools` to sync client-side registration state.
   *
   * @returns An unsubscribe function.
   */
  onSessionCreate(callback: SessionCreateCallback): () => void {
    this.sessionCreateListeners.add(callback);
    return () => {
      this.sessionCreateListeners.delete(callback);
    };
  }

  // ── Public state getters ──────────────────────────────────────────────────

  get messages(): DisplayMessage[] { return this._messages; }
  get isLoading(): boolean { return this._isLoading; }
  get error(): string | null { return this._error; }
  get pendingApproval(): PendingApproval | null { return this._pendingApproval; }
  get agentStatus(): AgentStatus | null { return this._agentStatus; }
  get threadId(): string | null { return this._threadId; }
  get alwaysAllowedTools(): ReadonlySet<string> { return this._alwaysAllowedTools; }

  // ── Event subscription ────────────────────────────────────────────────────

  on<K extends keyof T2VEventMap>(event: K, callback: (...args: T2VEventMap[K]) => void): () => void {
    return this.emitter.on(event, callback);
  }

  // ── Private state helpers ─────────────────────────────────────────────────

  private setMessages(msgs: DisplayMessage[]): void {
    this._messages = msgs;
    this.emitter.emit('messagesChange', this._messages);
  }

  private setLoading(loading: boolean): void {
    this._isLoading = loading;
    this.emitter.emit('loadingChange', loading);
  }

  private setError(error: string | null): void {
    this._error = error;
    this.emitter.emit('errorChange', error);
  }

  private setPendingApproval(approval: PendingApproval | null): void {
    this._pendingApproval = approval;
    this.emitter.emit('approvalChange', approval);
  }

  private setAgentStatus(status: AgentStatus | null): void {
    this._agentStatus = status;
    this.emitter.emit('statusChange', status);
  }

  private setThreadId(threadId: string | null): void {
    this._threadId = threadId;
    this.emitter.emit('threadIdChange', threadId);
  }

  private setAlwaysAllowed(tools: Set<string>): void {
    this._alwaysAllowedTools = tools;
    this.emitter.emit('alwaysAllowedChange', this._alwaysAllowedTools);
  }

  private nextMessageId(): string {
    return `msg_${++this._messageCounter}_${Date.now()}`;
  }

  private updateAssistantMessage(id: string, updater: (msg: DisplayMessage) => DisplayMessage): void {
    this._messages = this._messages.map((m) => (m.id === id ? updater(m) : m));
    this.emitter.emit('messagesChange', this._messages);
  }

  // ── Stream processing ─────────────────────────────────────────────────────

  /**
   * Process events from a chat stream, updating state as events arrive.
   * Returns whether the stream paused for approval and any auto-approval info.
   */
  /**
   * Create a new streaming assistant message and append it to the message list.
   * Returns the new message's ID.
   */
  private startNewAssistantMessage(): string {
    const msg: DisplayMessage = {
      id: this.nextMessageId(), role: 'assistant', content: '',
      timestamp: new Date(), isStreaming: true,
    };
    this._messages = [...this._messages, msg];
    this.emitter.emit('messagesChange', this._messages);
    return msg.id;
  }

  private async consumeStream(
    stream: AsyncGenerator<ChatEvent>,
    assistantId: string,
    epoch: number,
  ): Promise<{ paused: boolean; pendingAutoApproval: PendingApproval | null; currentAssistantId: string }> {
    let pendingAutoApproval: PendingApproval | null = null;
    let currentId = assistantId;
    let hadToolSinceLastText = false;
    // A client tool the SDK runs itself is `running` from its `tool_call`
    // while its handler works. One that reported no progress is `used` the
    // moment its handler settles. One that reported progress stays `running`
    // until the turn moves on: the next event (which arrives only once its
    // result has been sent), or the end of the turn however it ends. Its row
    // keeps what the tool reported meanwhile, so a `return_direct` answer
    // streamed into the row stays on screen until the final answer starts
    // arriving, rather than vanishing in between.
    let ranStep: { id: string; index: number } | null = null;
    // The tool whose call last settled having reported progress (the approval
    // path: its `approval_result` follows straight after).
    let reportedTool: string | null = null;
    const settleRanStep = () => {
      if (!ranStep) return;
      const { id, index } = ranStep;
      ranStep = null;
      this.updateAssistantMessage(id, (m) => ({
        ...m,
        steps: (m.steps ?? []).map((s, i) => (i === index && s.status === 'running' ? { ...s, status: 'used' as const } : s)),
      }));
    };
    const runStep = (step: ToolStep) => {
      let index = 0;
      this.updateAssistantMessage(currentId, (m) => {
        index = m.steps?.length ?? 0;
        return { ...m, steps: [...(m.steps ?? []), step] };
      });
      ranStep = { id: currentId, index };
    };
    const onToolSettled = ({ toolName, reported, result, returnDirect }: ToolSettledEvent) => {
      if (epoch !== this._conversationEpoch) return;
      // Keep what the call returned on its row, for the finished "Used tool"
      // line: the row SDK ran (`ranStep`), else, on the approval path, the
      // newest running row of that tool.
      if (result !== undefined) {
        const shown = stepResult(result, returnDirect === true);
        const target = ranStep && this._messages.find((m) => m.id === ranStep!.id)?.steps?.[ranStep.index]?.name === toolName
          ? ranStep
          : { id: currentId, index: lastRunningStep(this._messages.find((m) => m.id === currentId)?.steps, toolName) };
        if (target.index >= 0) {
          this.updateAssistantMessage(target.id, (m) => ({
            ...m,
            steps: (m.steps ?? []).map((s, i) => (i === target.index ? { ...s, result: shown } : s)),
          }));
        }
      }
      if (reported) {
        reportedTool = toolName;
        return;
      }
      reportedTool = null;
      if (ranStep && this._messages.find((m) => m.id === ranStep!.id)?.steps?.[ranStep.index]?.name === toolName) {
        settleRanStep();
      }
    };
    this._onToolSettled = onToolSettled;

    try {
      for await (const event of stream) {
        // The conversation this turn belongs to has been replaced. Leaving the
        // loop closes the generator, which aborts the read behind it.
        if (epoch !== this._conversationEpoch) break;
        if (event.type !== 'text') this.debug('event', event.type, 'toolName' in event ? (event as { toolName: string }).toolName : '');
        settleRanStep();
        switch (event.type) {
          case 'text':
            // After tool calls, finalize current message and start a new one
            if (hadToolSinceLastText) {
              this.updateAssistantMessage(currentId, (m) => ({ ...m, isStreaming: false }));
              currentId = this.startNewAssistantMessage();
              hadToolSinceLastText = false;
            }
            this.updateAssistantMessage(currentId, (m) => ({
              ...m, content: m.content + event.content,
            }));
            break;
          case 'status':
            this.setAgentStatus({ type: event.status, message: event.message });
            break;
          case 'todos':
            this.updateAssistantMessage(currentId, (m) => ({ ...m, plan: event.content }));
            break;
          case 'tool_call':
            runStep({ name: event.toolName, status: 'running', args: stripNullArgs(event.arguments) });
            hadToolSinceLastText = true;
            break;
          case 'approval_required': {
            const cleanedArgs = stripNullArgs(event.arguments);
            const approval: PendingApproval = {
              toolCallId: event.toolCallId, toolName: event.toolName,
              arguments: cleanedArgs, description: event.description,
            };
            this.updateAssistantMessage(currentId, (m) => ({
              ...m, steps: [...(m.steps ?? []), { name: event.toolName, status: 'running' as const, args: cleanedArgs }],
            }));
            if (this._alwaysAllowedTools.has(event.toolName)) {
              pendingAutoApproval = approval;
              return { paused: true, pendingAutoApproval, currentAssistantId: currentId };
            }
            this.setPendingApproval(approval);
            return { paused: true, pendingAutoApproval: null, currentAssistantId: currentId };
          }
          case 'approval_result': {
            // An allowed tool has just run (the SDK runs it before saying so).
            // As for a `tool_call`: one that reported progress keeps its row
            // running until the turn moves on; one that did not is used now.
            const allowed = event.decision !== 'deny';
            const keep = allowed && reportedTool === event.toolName;
            reportedTool = null;
            let running = -1;
            this.updateAssistantMessage(currentId, (m) => {
              const steps = m.steps ?? [];
              for (let i = steps.length - 1; i >= 0 && running < 0; i--) {
                if (steps[i]!.name === event.toolName && steps[i]!.status === 'running') running = i;
              }
              return {
                ...m, steps: steps.map((s, i) =>
                  s.name !== event.toolName || (keep && i === running) ? s : { ...s, status: allowed ? ('used' as const) : ('denied' as const) }),
              };
            });
            if (keep && running >= 0) ranStep = { id: currentId, index: running };
            hadToolSinceLastText = true;
            break;
          }
          case 'done':
            this.setThreadId(event.threadId);
            break;
          case 'model_switched':
            // Already stored and emitted as it left chat() (observeSwitches).
            break;
          case 'error':
            // Anonymous demo budget exhaustion arrives as an SSE error chunk
            // tagged budget_exceeded — gate the signup prompt rather than
            // surfacing a raw error to the end user.
            if (event.errorType === 'budget_exceeded' && getIsAnonymous()) {
              this.emitter.emit('demoLimitReached');
            } else {
              this.setError(event.message);
            }
            break;
        }
      }
    } catch (err) {
      // A user-initiated stop aborts the fetch; don't surface that as an error.
      // Nor does switching conversations, which aborts it the same way — the
      // error belongs to a chat that is no longer on screen.
      if (!this._stopped && epoch === this._conversationEpoch) {
        this.setError(this.reportRefusal(err) ?? (err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (this._onToolSettled === onToolSettled) this._onToolSettled = null;
      // The turn is over (or paused, or stopped): nothing more will settle the row.
      if (epoch === this._conversationEpoch) settleRanStep();
    }
    return { paused: false, pendingAutoApproval: null, currentAssistantId: currentId };
  }

  /**
   * A refused model or reasoning effort: emit its event, and drop the
   * remembered effort so Retry sends the model at its default. A refused
   * effort is reported, never silently rerun at another one. Returns the
   * message to show instead of the engine's, if any.
   */
  private reportRefusal(err: unknown): string | undefined {
    if (!(err instanceof T2VError)) return undefined;
    const model = err.model ?? null;
    const reasoningEffort = err.reasoningEffort ?? null;
    if (err.type === 'reasoning_effort_not_supported') {
      this.dropRefusedEffort(model);
      this.emitter.emit('reasoningEffortUnsupported', { model, reasoningEffort, supported: err.supportedReasoningEfforts ?? [] });
      return REASONING_EFFORT_RESET_MESSAGE;
    }
    if (err.type === 'model_gated') {
      if (reasoningEffort !== null) this.dropRefusedEffort(model);
      this.emitter.emit('modelGated', { model, reasoningEffort });
    }
    return undefined;
  }

  /** What Retry resends: the model and effort the caller gave for the last turn. */
  private setTurnChoice(model?: string, reasoningEffort?: ReasoningEffort): void {
    this._lastUserModel = model;
    this._lastUserReasoningEffort = reasoningEffort;
    this._retryWithoutEffort = null;
  }

  /** Forget the last turn's model and effort, with the conversation they belonged to. */
  private clearTurnChoice(): void {
    this.setTurnChoice();
  }

  /** Retry sends the refused turn's model without the effort the engine refused. */
  private dropRefusedEffort(model: string | null): void {
    this._lastUserReasoningEffort = undefined;
    this._retryWithoutEffort = { model };
  }

  /**
   * Store a switch the engine reported and tell listeners. For a chat model,
   * later sends replace `from` with `to` and its effort, and Retry resends the
   * replacement when the last turn named `from`.
   */
  private applyModelSwitch(s: ModelSwitched): void {
    if (s.kind === 'llm') {
      // The engine has just run `to`, so it is not retired, whatever was stored.
      this._retired.delete(s.to);
      this._retired.set(s.from, s.toEffort ? { model: s.to, reasoningEffort: s.toEffort } : { model: s.to });
      if (this._lastUserModel === s.from) {
        this._lastUserModel = s.to;
        this._lastUserReasoningEffort = s.toEffort;
      }
    }
    // A listener's mistake must not fail the turn the signal came with.
    try {
      this.emitter.emit('modelSwitched', s);
    } catch (err) {
      console.warn('[Talk2View] A modelSwitched listener threw:', err);
    }
  }

  /**
   * The choice to send in place of `choice`: when its model was retired, the
   * replacement's model and effort, dropping the effort given for the retired
   * model. Otherwise `choice` itself.
   */
  private replaceRetired(choice: ModelChoice): ModelChoice {
    let current = choice;
    // Follow a chain of switches (A to B, later B to C); bounded, so a cycle cannot hang.
    for (let i = 0; i < this._retired.size; i++) {
      const next = current.model ? this._retired.get(current.model) : undefined;
      if (!next) break;
      current = next;
    }
    return current;
  }

  /**
   * Loop consumeStream, auto-approving always-allowed tools until the stream completes.
   */
  private async drainStream(stream: AsyncGenerator<ChatEvent>, assistantId: string, epoch: number): Promise<void> {
    let currentStream = stream;
    let currentId = assistantId;
    while (true) {
      const { paused, pendingAutoApproval, currentAssistantId } = await this.consumeStream(currentStream, currentId, epoch);
      currentId = currentAssistantId;
      // Another conversation is on screen now: this turn stops here rather than
      // finishing into it. Nothing is lost — the snapshot taken on the way out
      // holds everything that had arrived.
      if (epoch !== this._conversationEpoch) return;
      if (!paused) break;
      if (!pendingAutoApproval) {
        // Manual approval needed — keep isStreaming true so ApprovalCard renders
        this.setLoading(false);
        return;
      }
      this.setAgentStatus({ type: 'auto-approved', message: `Auto-approved ${pendingAutoApproval.toolName}` });
      currentStream = this.respondToApproval(pendingAutoApproval, { action: 'once' }, this._streamAbort?.signal);
    }
    this.finalizeStream(currentId);
  }

  private finalizeStream(assistantId: string): void {
    this.updateAssistantMessage(assistantId, (m) => ({ ...m, isStreaming: false }));
    // Clean up empty trailing messages (tools-only messages with no text are fine, but
    // empty messages created right before 'done' should be removed)
    const last = this._messages[this._messages.length - 1];
    if (last && last.role === 'assistant' && !last.content && !last.steps?.length && !last.plan) {
      this._messages = this._messages.slice(0, -1);
      this.emitter.emit('messagesChange', this._messages);
    }

    // Record the complete assistant turn in conversation history.
    // Collect all text from the segmented display messages that form this turn
    // (consecutive assistant messages after the last user message).
    const parts: string[] = [];
    for (let i = this._messages.length - 1; i >= 0; i--) {
      const m = this._messages[i]!;
      if (m.role !== 'assistant') break;
      if (m.content) parts.unshift(m.content);
    }
    if (parts.length > 0) {
      const merged = parts.join('\n\n');
      this._conversationHistory.push({ role: 'assistant', content: merged });
      this.debug('finalize — assistant turn recorded', { segments: parts.length, contentLength: merged.length });
    } else if (this._error) {
      // Stream errored without producing any assistant text. Roll back the
      // trailing user turn so the next sendMessage doesn't send [..., user, user].
      const lastHist = this._conversationHistory[this._conversationHistory.length - 1];
      if (lastHist?.role === 'user') {
        this._conversationHistory.pop();
        this.debug('finalize — rolled back orphan user turn after error');
      }
    }

    this.setAgentStatus(null);
    this.setLoading(false);
    this._streamAbort = null;
    this._stopped = false;
  }

  // ── Public chat methods ───────────────────────────────────────────────────

  /**
   * Send a message with full state management.
   *
   * Adds user/assistant messages, starts streaming, and updates all state
   * (loading, error, status, etc.) as events arrive.
   */
  async sendMessage(
    content: string,
    options?: {
      systemPrompt?: string;
      model?: string;
      /**
       * Only for a model whose `reasoning_efforts` lists it. The engine ignores
       * it for a model with no effort control and answers 400
       * `reasoning_effort_not_supported` for a value the model does not list.
       */
      reasoningEffort?: ReasoningEffort;
      attachments?: Attachment[];
    },
  ): Promise<void> {
    const attachments = options?.attachments;
    const userMsg: DisplayMessage = {
      id: this.nextMessageId(), role: 'user', content, timestamp: new Date(),
      ...(attachments?.length ? { attachments } : {}),
    };
    const assistantMsg: DisplayMessage = { id: this.nextMessageId(), role: 'assistant', content: '', timestamp: new Date(), isStreaming: true };
    this._messages = [...this._messages, userMsg, assistantMsg];
    this.emitter.emit('messagesChange', this._messages);
    this._lastUserMessage = content;
    this._lastUserAttachments = attachments ?? null;
    // A retired model is remembered, and sent, as its replacement.
    const asked = this.replaceRetired({ model: options?.model, reasoningEffort: options?.reasoningEffort });
    this.setTurnChoice(asked.model, asked.reasoningEffort);
    this.setLoading(true);
    this.setError(null);

    // Build history from prior turns (exclude current message — T2VSession.sendMessage appends it)
    const historySnapshot = [...this._conversationHistory];
    // Record user turn in conversation history. With attachments the entry is
    // structured content parts, so later turns replay the references and the
    // model keeps seeing the files.
    this._conversationHistory.push({ role: 'user', content: buildUserContent(content, attachments) });
    this.debug('sendMessage', { content, attachments: attachments?.length ?? 0, historyLength: this._conversationHistory.length });
    this.debug('history →', JSON.stringify(this._conversationHistory.map((m) => ({ role: m.role, content: previewContent(m.content) }))));

    const systemPrompt = options?.systemPrompt;
    const { model, reasoningEffort } = this.replaceRetired(turnChoice(asked, this.config));
    this._streamAbort = new AbortController();
    this._stopped = false;
    const stream = this.chat(content, { systemPrompt, model, reasoningEffort, history: historySnapshot, signal: this._streamAbort.signal, attachments });
    await this.drainStream(stream, assistantMsg.id, this._conversationEpoch);
  }

  /**
   * Respond to a pending tool approval (human-in-the-loop).
   *
   * If `decision.action` is `'always'`, the tool is remembered and auto-approved
   * for all subsequent calls in this session.
   */
  async approveToolCall(decision: HumanDecision): Promise<void> {
    const approval = this._pendingApproval;
    if (!approval) return;
    if (decision.action === 'always') {
      const updated = new Set(this._alwaysAllowedTools);
      updated.add(approval.toolName);
      this.setAlwaysAllowed(updated);
    }
    this.setPendingApproval(null);
    this.setLoading(true);
    // Find the latest streaming assistant message (the one with the pending tool step)
    let assistantMsg: DisplayMessage | undefined;
    for (let i = this._messages.length - 1; i >= 0; i--) {
      if (this._messages[i]!.role === 'assistant') { assistantMsg = this._messages[i]; break; }
    }
    if (!assistantMsg) return;
    this._streamAbort = new AbortController();
    this._stopped = false;
    const stream = this.respondToApproval(approval, decision, this._streamAbort.signal);
    await this.drainStream(stream, assistantMsg.id, this._conversationEpoch);
  }

  /**
   * Retry the last user message. Removes the failed user+assistant pair and resends.
   */
  async retryLastMessage(): Promise<void> {
    if (!this._lastUserMessage) return;
    const content = this._lastUserMessage;
    const attachments = this._lastUserAttachments ?? undefined;
    const msgs = [...this._messages];
    while (msgs.length > 0 && msgs[msgs.length - 1]!.role === 'assistant') msgs.pop();
    while (msgs.length > 0 && msgs[msgs.length - 1]!.role === 'user') msgs.pop();
    this.setMessages(msgs);
    // Remove the last user+assistant pair from conversation history too
    while (this._conversationHistory.length > 0 && this._conversationHistory[this._conversationHistory.length - 1]!.role === 'assistant') this._conversationHistory.pop();
    while (this._conversationHistory.length > 0 && this._conversationHistory[this._conversationHistory.length - 1]!.role === 'user') this._conversationHistory.pop();
    this.setError(null);
    const lastEffort = this._lastUserReasoningEffort;
    // After a refused effort, name the model so the configured effort is not
    // paired with it again (a turn that names a model takes no config effort).
    // The host's config is left as it is; later turns use it as before.
    const refused = this._retryWithoutEffort;
    const lastModel = this._lastUserModel || (refused ? this.config.model || refused.model || undefined : undefined);
    // A model retired since the turn was sent goes as its replacement.
    // After a refused effort, the replacement's model only: its effort may be
    // the one refused.
    const replaced = this.replaceRetired({ model: lastModel, reasoningEffort: lastEffort });
    const model = replaced.model;
    const reasoningEffort = refused ? lastEffort : replaced.reasoningEffort;
    // The refusal may have come from creating the session (POST /v1/sessions
    // sends the configured effort), and a lost session is replaced mid-turn:
    // any session this retry creates leaves the refused effort out as well.
    this._createSessionWithoutEffort = refused !== null;
    try {
      await this.sendMessage(content, {
        ...(attachments?.length ? { attachments } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    } finally {
      this._createSessionWithoutEffort = false;
    }
  }

  /**
   * Clear all messages and reset conversation state.
   */
  clearMessages(): void {
    this.endCurrentTurn();
    this.setMessages([]);
    this._conversationHistory = [];
    this.setLoading(false);
    this.setError(null);
    this.setPendingApproval(null);
    this.setAgentStatus(null);
    this.setThreadId(null);
    this._lastUserMessage = null;
    this._lastUserAttachments = null;
    this.clearTurnChoice();
    this._alwaysAllowedTools = new Set();
    this.emitter.emit('alwaysAllowedChange', this._alwaysAllowedTools);
    this.clearSession();
  }

  /**
   * Clear the current error.
   */
  clearError(): void {
    this.setError(null);
  }

  /**
   * Dispose of this client. Removes the global (window) auth event listeners
   * registered by the auth module. Call this whenever you permanently discard a
   * Talk2View instance — e.g. on app teardown, or when re-creating the client —
   * so the cross-tab `storage`/`talk2view_auth_cleared` listeners don't leak.
   *
   * **If you add teardown here, give it a resume and call that alongside
   * `auth.listen()`.** The packaged chat's provider pairs this method against
   * `client.auth.listen()` in an effect, because React's StrictMode runs an
   * effect as setup → cleanup → setup. That pairing is exact only while this
   * method does nothing else; a second responsibility with no inverse would
   * silently come back missing on the second setup, in development only —
   * `src/chat/provider.tsx`, and `tests/chat/strict-mode.test.tsx` covers the
   * auth half.
   */
  destroy(): void {
    this.auth.destroy();
  }
}

// Re-export types and classes for consumers
export { T2VAuth } from './auth.js';
export type { PopupProvider } from './auth.js';
/** @internal Exported for typing. Construct {@link Talk2View} instead. */
export { T2VClient } from './client.js';
/** @internal Exported for typing. Sessions are created by {@link Talk2View}. */
export { T2VSession } from './sessions.js';
export type { TurnOptions } from './sessions.js';
export { T2VSkills } from './skills.js';
export { T2VTools, DEFAULT_TOOL_TIMEOUT_MS } from './tools.js';
export type { ToolSettledEvent } from './tools.js';
/** @internal Exported for typing `t2v.on(...)`. Not part of the supported surface. */
export { TypedEventEmitter } from './event-emitter.js';
export { T2VError, CompletionStreamError, AuthenticationError, PartnerKeyError, SessionError, NetworkError, REASONING_EFFORT_RESET_MESSAGE } from './errors.js';
export { T2VVoice } from './voice-facade.js';
/** @internal Exported for typing `t2v.voice`. Not part of the supported surface. */
export type { T2VVoiceOptions, VoiceControllerLoader } from './voice-facade.js';
export { VoiceStartError } from './voice-error.js';
export { VOICE_MODEL_NAMES, VOICE_PREFERENCE_URL } from './constants.js';
// Type-only: the controller itself stays a lazy chunk.
export type { T2VVoiceController, T2VVoiceDeps, VoiceLibs, VoiceLibLoader } from './voice.js';
export {
  reasoningEffortLabel,
  splitLegacyModelId,
  partnerDefaultChoice,
  resolveModelChoice,
  modelPickerState,
  preferencesAfterEffortRefusal,
  preferencesAfterModelSwitch,
} from './model-choice.js';
export { parseModelSwitched, modelSwitchedNotice } from './model-switched.js';
export type { ModelChoice, ModelPickerState } from './model-choice.js';
export type {
  T2VEventMap,
  T2VConfig,
  ReasoningEffort,
  ModelSwitched,
  ModelSwitchedWire,
  User,
  Attachment,
  AttachmentContentPart,
  MessageContentPart,
  TextContentPart,
  ChatEvent,
  ChatMessage,
  ConversationSnapshot,
  ClientTool,
  ClientToolSchema,
  ToolHandler,
  ToolCallContext,
  ToolProgress,
  TokenResponse,
  SignupOutcome,
  ToolCallInterrupt,
  AgentStatus,
  ChatCompletionChunk,
  CompletionsBody,
  CompletionStreamEvent,
  RegisterToolsResponse,
  RegisterSkillsResponse,
  UserSkill,
  HumanDecision,
  PendingApproval,
  PermissionResult,
  PermissionCheckResult,
  ToolPermissionCallback,
  Model,
  AudioModel,
  ModelsResponse,
  TranscriptionResponse,
  AudioModelsResponse,
  GeneratedImageDisplay,
  ImageFailureDisplay,
  ImageToolDisplay,
  ImageGenerationRequest,
  ImageEditRequest,
  ImageData,
  ImagesResponse,
  ImageModel,
  ImageModelsResponse,
  PartnerConfig,
  UserPreferences,
  DisplayMessage,
  ToolStep,
  VoiceModelId,
  VoiceSessionRequest,
  VoiceCapability,
  ElevenLabsCallInfo,
  VoiceSessionResponse,
  VoiceStartOptions,
  VoiceState,
  VoiceEndReason,
  VoiceError,
  VoiceTranscript,
  VoiceToolCall,
  VoicePendingApproval,
  VoiceEventMap,
  VoiceIceServer,
} from './types.js';
