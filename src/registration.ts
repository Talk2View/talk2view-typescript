/**
 * What the engine last accepted from this client, so an identical
 * registration is not sent again to the session that already holds it.
 */

/**
 * The text a list is compared by. Lists built by the same code serialize the
 * same way; one that differs only in key order is sent again, which is safe.
 */
export const canonicalKey = (value: unknown): string => JSON.stringify(value);

/** Who a registration is sent for, and the engine session the client knows of then. */
export interface RegistrationScope {
  userId: string | null;
  sessionId: string | null;
}

/** @internal How a re-registration relates to the session being created. */
export interface RegisterOptions {
  /**
   * The engine session this registration is for: the response to the session
   * request sent alongside it. The registration is recorded as held on it, and
   * skipped when the same list for the same end-user is already held on it.
   */
  session?: Promise<string | null>;
  /** The engine session the last registration went to is gone: send regardless. */
  fresh?: boolean;
}

/**
 * The last registration the engine accepted: for which end-user, which list
 * (as a {@link canonicalKey}), and on which engine session. The session is
 * null when the client did not know it, as for a registration sent before the
 * first message: such a record never lets a registration be skipped, because
 * the engine may have replaced that session since (a restart, an idle expiry).
 */
export class SentRegistration {
  private last: { userId: string | null; key: string; sessionId: string | null } | null = null;
  private seq = 0;

  /**
   * The session `key` was last accepted on for `userId`: its id, null when the
   * session was not known, or undefined when that list was not accepted for
   * that end-user (never sent, sent for someone else, or changed since).
   */
  sessionFor(userId: string | null, key: string): string | null | undefined {
    const last = this.last;
    if (!last || last.userId !== userId || last.key !== key) return undefined;
    return last.sessionId;
  }

  /** Whether nothing has been accepted for `userId`, or only an empty list. */
  holdsNothingFor(userId: string | null, emptyKey: string): boolean {
    return this.last === null || this.last.userId !== userId || this.last.key === emptyKey;
  }

  /**
   * Start a send. The returned function records its success; only the latest
   * send started can record, so a slow earlier one never overwrites it.
   */
  begin(userId: string | null, key: string): (sessionId: string | null) => void {
    const seq = ++this.seq;
    return (sessionId) => {
      if (seq === this.seq) this.last = { userId, key, sessionId };
    };
  }

  /** A send failed: what the engine holds is no longer known. */
  fail(): void {
    this.last = null;
  }

  /**
   * Send a registration through `send`, unless `options.session` resolves to
   * the session this same list was last accepted on for this end-user; then
   * `skipped()` answers in its place. A list not held on a known session is
   * sent at once, without waiting for `options.session`, so it travels in
   * parallel with the session request.
   */
  async run<T>(
    scope: RegistrationScope,
    key: string,
    options: RegisterOptions | undefined,
    send: () => Promise<T>,
    skipped: () => T,
  ): Promise<T> {
    if (options?.fresh) this.forget();
    const heldOn = this.sessionFor(scope.userId, key);
    if (options?.session && typeof heldOn === 'string') {
      const target = await options.session.catch(() => null);
      // Re-read: another registration may have changed the record meanwhile.
      if (target === heldOn && this.sessionFor(scope.userId, key) === heldOn) return skipped();
    }
    const done = this.begin(scope.userId, key);
    let result: T;
    try {
      result = await send();
    } catch (err) {
      this.fail();
      throw err;
    }
    done(options?.session ? await options.session.catch(() => null) : scope.sessionId);
    return result;
  }

  /** The engine session is gone (deleted, or lost): nothing it held counts. */
  forget(): void {
    this.seq++;
    this.last = null;
  }
}
