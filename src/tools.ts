/**
 * Tools module — register client tools and handle tool call execution.
 */

import type { T2VClient } from './client.js';
import {
  canonicalKey,
  SentRegistration,
  type RegisterOptions,
  type RegistrationScope,
} from './registration.js';
import type {
  ClientTool,
  ClientToolSchema,
  PermissionCheckResult,
  RegisterToolsResponse,
  ToolHandler,
  ToolPermissionCallback,
  ToolProgress,
} from './types.js';

/** A tool handler's time limit when neither the tool nor the config sets one. */
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

/** The longest delay `setTimeout` takes; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

export interface T2VToolsOptions {
  /** The end-user and engine session a registration is sent for. */
  scope?: () => RegistrationScope;
  /** `T2VConfig.toolTimeoutMs`. */
  defaultTimeoutMs?: number;
  /**
   * Called with what a handler reports through `context.progress`, and once
   * with `progress: null` when the call settles (resolved, thrown or timed
   * out). `callId` numbers the calls, so concurrent calls of one tool stay apart.
   */
  onProgress?: (event: { toolName: string; callId: number; progress: ToolProgress | null }) => void;
  /**
   * Called once when an `executeToolCall` returns, however it ended (after the
   * `null` progress, for a call that ran), with whether its handler reported
   * any progress while it ran, the result it returns, and whether the tool is
   * `return_direct` (the engine then posts that result as the reply).
   */
  onSettled?: (event: ToolSettledEvent) => void;
}

/** What `onSettled` is told when a call returns. */
export interface ToolSettledEvent {
  toolName: string;
  reported: boolean;
  /** The result sent to the engine; absent only if the call threw. */
  result?: string;
  isError?: boolean;
  returnDirect?: boolean;
}

/** A limit in ms, or null for none: `0`, a negative number, `Infinity` or past what a timer can hold. */
function effectiveLimit(ms: number | undefined, fallback: number): number | null {
  const value = typeof ms === 'number' && !Number.isNaN(ms) ? ms : fallback;
  if (!(value > 0) || value > MAX_TIMER_MS) return null;
  return value;
}

/** "30 s", "0.5 s", "1.25 s". */
function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`;
}

/** A call the end-user stopped: the reason its handler's signal aborts with, and its result. */
function cancelled(toolName: string): { reason: DOMException; outcome: { result: string; isError: boolean } } {
  const message = `Tool "${toolName}" was cancelled`;
  return {
    reason: new DOMException(message, 'AbortError'),
    outcome: { result: JSON.stringify({ error: message }), isError: true },
  };
}

/** A thrown value as the message the agent gets. */
function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Strip null/undefined — and empty objects — from tool args.
 * LLMs frequently send null, or an empty object `{}`, for optional parameters
 * they don't intend to set. Dropping both keeps such "no value" placeholders
 * from tripping schema type validation for scalar-typed params (e.g. a model
 * passing `section: {}` to mean "no section" on an optional string field).
 */
export function stripNullArgs(args: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined) continue;
    // An empty object is how some models signal "unset" for an optional param;
    // treat it the same as null so it doesn't fail type validation downstream.
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value as Record<string, unknown>).length === 0
    ) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export class T2VTools {
  private handlers: Map<string, ToolHandler> = new Map();
  private schemas: ClientToolSchema[] = [];
  private permissions: Map<string, boolean | ToolPermissionCallback> = new Map();
  private timeouts: Map<string, number> = new Map();
  private readonly sent = new SentRegistration();
  private readonly scope: () => RegistrationScope;
  private readonly defaultTimeoutMs: number;
  private readonly onProgress?: T2VToolsOptions['onProgress'];
  private readonly onSettled?: T2VToolsOptions['onSettled'];
  private nextCallId = 0;

  constructor(
    private readonly client: T2VClient,
    options: T2VToolsOptions = {},
  ) {
    this.scope = options.scope ?? (() => ({ userId: null, sessionId: null }));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.onProgress = options.onProgress;
    this.onSettled = options.onSettled;
  }

  /**
   * Validate tool arguments against the registered schema.
   * Returns an error message string, or null if valid.
   */
  private validateArgs(toolName: string, args: Record<string, unknown>): string | null {
    const schema = this.schemas.find((s) => s.name === toolName);
    if (!schema) return null; // no schema to validate against

    const { properties, required } = schema.parameters;

    // Check required fields
    if (required) {
      for (const field of required) {
        if (!(field in args) || args[field] === undefined) {
          return `Missing required argument: ${field}`;
        }
      }
    }

    // Type-check provided fields
    for (const [key, value] of Object.entries(args)) {
      const propSchema = properties[key];
      if (!propSchema) continue; // allow extra properties

      const expectedType = propSchema.type;
      if (expectedType && !this.checkType(value, expectedType)) {
        return `Argument "${key}" expected type "${expectedType}", got ${typeof value}`;
      }

      // Enum constraint.
      // For string-typed enums, match case-insensitively: models often echo a
      // UI label like "Center" when the schema enum is "center", which would
      // otherwise force a reject->retry round-trip. When a case-insensitive
      // match is found, normalize the arg to the schema's canonical casing so
      // downstream handlers always receive the exact enum value.
      if (propSchema.enum) {
        if (expectedType === 'string' && typeof value === 'string') {
          const match = propSchema.enum.find((e) => e.toLowerCase() === value.toLowerCase());
          if (match === undefined) {
            return `Argument "${key}" must be one of: ${propSchema.enum.join(', ')}`;
          }
          args[key] = match;
        } else if (!propSchema.enum.includes(String(value))) {
          return `Argument "${key}" must be one of: ${propSchema.enum.join(', ')}`;
        }
      }
    }

    return null;
  }

  private checkType(value: unknown, expectedType: string): boolean {
    switch (expectedType) {
      case 'string':
        return typeof value === 'string';
      case 'number':
      case 'integer':
        return typeof value === 'number';
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value);
      case 'object':
        return typeof value === 'object' && value !== null && !Array.isArray(value);
      default:
        return true;
    }
  }

  /**
   * Register a handler for a specific tool name.
   * When the agent calls this tool, the handler executes locally.
   */
  handle(toolName: string, handler: ToolHandler): void {
    this.handlers.set(toolName, handler);
  }

  /**
   * Register tool schemas with the backend and store handlers.
   *
   * Accepts either ClientToolSchema[] (with separate .handle() calls)
   * or ClientTool[] (with inline execute functions). A handler attached with
   * .handle() works whichever way round the two calls come.
   */
  async register(tools: (ClientToolSchema | ClientTool)[]): Promise<RegisterToolsResponse> {
    this.keep(tools);
    return this.send(this.schemas);
  }

  /**
   * @internal Hold the tools, their handlers and their settings in this client
   * without sending them to the engine. The next session sends them:
   * `createSession()`, or a voice call starting. The chat components use this
   * while nobody is signed in, when the engine (which registers tools per
   * end-user) could only refuse the request.
   */
  keep(tools: (ClientToolSchema | ClientTool)[]): void {
    const schemasToRegister: ClientToolSchema[] = [];
    const nextHandlers = new Map<string, ToolHandler>();
    const nextPermissions = new Map<string, boolean | ToolPermissionCallback>();
    const nextTimeouts = new Map<string, number>();

    for (const tool of tools) {
      // Extract schema (without execute)
      const schema: ClientToolSchema = {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        return_direct: tool.return_direct,
      };
      schemasToRegister.push(schema);

      // A definition's own execute is its handler. One without keeps the
      // handler already held for that name — from .handle(), or from an earlier
      // register() — because attaching handlers with .handle() BEFORE
      // registering the schemas is how the README shows it. Dropping them left
      // hasHandler() false, so the call was handed back unanswered: nothing was
      // posted to /resume and the reply came back empty.
      if ('execute' in tool && typeof tool.execute === 'function') {
        nextHandlers.set(tool.name, tool.execute);
      } else if (!nextHandlers.has(tool.name)) {
        const held = this.handlers.get(tool.name);
        if (held) nextHandlers.set(tool.name, held);
      }

      // Track permission config. Only a definition sets one (.handle() takes
      // none), so it always comes from what is being registered now.
      if (tool.permission !== undefined && tool.permission !== false) {
        nextPermissions.set(tool.name, tool.permission);
      }
      if (tool.timeoutMs !== undefined) nextTimeouts.set(tool.name, tool.timeoutMs);
    }

    // Rebuilt from the tools listed, not merged. `schemas` is replaced
    // wholesale, so a tool dropped from a later register() disappears from what
    // the engine may call — and its handler and its permission go with it. They
    // used to survive in these maps, leaving it executable through `hasHandler`,
    // and with no schema left, validateArgs waves any arguments through. The
    // engine validates too, so this was defence in depth rather than a live
    // hole; it is still a withdrawn tool that could run. A tool that is still
    // listed keeps its handler (above).
    this.handlers = nextHandlers;
    this.permissions = nextPermissions;
    this.timeouts = nextTimeouts;
    this.schemas = schemasToRegister;
  }

  /**
   * POST the list, and on success record it as held for the end-user it went
   * for: on the session `options.session` resolves to, else on the session the
   * client knew of when it went. With `options.session`, a list already held
   * on that session is not sent again.
   */
  private send(schemas: ClientToolSchema[], options?: RegisterOptions): Promise<RegisterToolsResponse> {
    return this.sent.run(
      this.scope(),
      canonicalKey(schemas),
      options,
      () =>
        this.client.request<RegisterToolsResponse>('/v1/tools/register', {
          method: 'POST',
          body: JSON.stringify({ tools: schemas }),
        }),
      () => ({ registered: schemas.map((t) => t.name), count: schemas.length }),
    );
  }

  /**
   * Execute a tool call locally using the registered handler.
   * Returns the result string, or an error JSON string if the tool is unknown,
   * its arguments are invalid, its handler throws, or its handler runs past
   * its time limit (the tool's `timeoutMs`, else `T2VConfig.toolTimeoutMs`,
   * else 60 s). On a time-out the handler's `signal` is aborted and whatever
   * it returns later is ignored.
   *
   * `signal` is the turn's: when it aborts (the end-user pressed Stop) the
   * handler's `signal` is aborted too and the call settles at once with a
   * cancelled error result, the same shape as a time-out. Already aborted, the
   * handler is not run.
   */
  async executeToolCall(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ result: string; isError: boolean }> {
    let reported = false;
    let outcome: { result: string; isError: boolean } | undefined;
    try {
      outcome = await this.execute(toolName, args, signal, () => {
        reported = true;
      });
      return outcome;
    } finally {
      try {
        const returnDirect = this.schemas.some((s) => s.name === toolName && s.return_direct === true);
        this.onSettled?.({ toolName, reported, ...outcome, returnDirect });
      } catch {
        // The listener is the client's bookkeeping; its bug is not a tool error.
      }
    }
  }

  private async execute(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onReport: () => void,
  ): Promise<{ result: string; isError: boolean }> {
    const handler = this.handlers.get(toolName);

    if (!handler) {
      return {
        result: JSON.stringify({ error: `Unknown tool: ${toolName}` }),
        isError: true,
      };
    }

    const cleanArgs = stripNullArgs(args);

    const validationError = this.validateArgs(toolName, cleanArgs);
    if (validationError) {
      return {
        result: JSON.stringify({ error: validationError }),
        isError: true,
      };
    }

    if (signal?.aborted) return cancelled(toolName).outcome;

    const callId = ++this.nextCallId;
    let settled = false;
    const progress = (update: ToolProgress): void => {
      if (settled) return;
      onReport();
      this.notify({ toolName, callId, progress: update });
    };
    try {
      return await this.runHandler(toolName, handler, cleanArgs, progress, signal);
    } finally {
      settled = true;
      this.notify({ toolName, callId, progress: null });
    }
  }

  /** Tell the listener, whose own failure must not become the tool's. */
  private notify(event: { toolName: string; callId: number; progress: ToolProgress | null }): void {
    try {
      this.onProgress?.(event);
    } catch {
      // A progress listener is the host's UI; its bug is not a tool error.
    }
  }

  private async runHandler(
    toolName: string,
    handler: ToolHandler,
    cleanArgs: Record<string, unknown>,
    progress: (update: ToolProgress) => void,
    turnSignal: AbortSignal | undefined,
  ): Promise<{ result: string; isError: boolean }> {
    const controller = new AbortController();
    // A handler that throws synchronously is caught here as well.
    const run = Promise.resolve()
      .then(() => handler(cleanArgs, { signal: controller.signal, progress }))
      .then(
        (raw: unknown) => ({
          result: typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '',
          isError: false,
        }),
        (err: unknown) => ({ result: JSON.stringify({ error: errorMessage(err) }), isError: true }),
      );

    // What ends the call early: its time limit, and the turn being stopped.
    const ends: Promise<{ result: string; isError: boolean }>[] = [];

    const limit = effectiveLimit(this.timeouts.get(toolName), this.defaultTimeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (limit !== null) {
      ends.push(
        new Promise((resolve) => {
          timer = setTimeout(() => {
            const message = `Tool "${toolName}" timed out after ${seconds(limit)}`;
            controller.abort(new DOMException(message, 'TimeoutError'));
            resolve({ result: JSON.stringify({ error: message }), isError: true });
          }, limit);
        }),
      );
    }

    let onStop: (() => void) | undefined;
    if (turnSignal) {
      ends.push(
        new Promise((resolve) => {
          onStop = () => {
            const { reason, outcome } = cancelled(toolName);
            controller.abort(reason);
            resolve(outcome);
          };
          turnSignal.addEventListener('abort', onStop, { once: true });
        }),
      );
    }

    if (ends.length === 0) return run;
    try {
      // First to settle wins: a result that arrives after the time-out, or
      // after Stop, is dropped.
      return await Promise.race([run, ...ends]);
    } finally {
      clearTimeout(timer);
      if (onStop) turnSignal?.removeEventListener('abort', onStop);
    }
  }

  /**
   * Check if a handler is registered for a tool.
   */
  hasHandler(toolName: string): boolean {
    return this.handlers.has(toolName);
  }

  /**
   * Run permission check for a tool call.
   *
   * - No permission config → allow
   * - `permission: true` → require_approval (show approval card)
   * - `permission: callback` → delegate to callback
   */
  async checkPermission(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<PermissionCheckResult> {
    const perm = this.permissions.get(toolName);
    if (perm === undefined || perm === false) {
      return { action: 'allow' };
    }
    if (perm === true) {
      return { action: 'require_approval' };
    }
    // Callback — programmatic decision
    const result = await perm(toolName, args);
    if (result.type === 'allow') {
      return { action: 'allow', updatedInput: result.updatedInput };
    }
    return { action: 'deny', message: result.message };
  }

  /**
   * Get the description of a registered tool.
   */
  getDescription(toolName: string): string {
    return this.schemas.find((s) => s.name === toolName)?.description ?? '';
  }

  /**
   * Re-register existing tool schemas with the backend.
   *
   * Called automatically when a new session is created so that
   * session-scoped tools survive a clear-chat / session reset.
   * Returns null if no schemas are registered.
   *
   * `options` is internal: the client passes the session it is creating, and
   * an unchanged list the engine already holds on that session is not sent.
   */
  async reRegister(options?: RegisterOptions): Promise<RegisterToolsResponse | null> {
    if (this.schemas.length === 0) return null;
    return this.send(this.schemas, options);
  }

  /**
   * Get all registered tool schemas.
   */
  getRegistered(): ClientToolSchema[] {
    return [...this.schemas];
  }
}
