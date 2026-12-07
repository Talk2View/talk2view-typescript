/**
 * The engine's retired-model signal. When the model a turn asks for has been
 * retired, the engine runs the turn on a default and says so with a
 * `model_switched` object. These helpers read it and word the notice.
 *
 * A value this SDK cannot read is ignored (null), never an error: an engine
 * may add kinds or fields this release does not know, and a turn must not fail
 * over a notice.
 */
import type { ModelSwitched } from './types.js';

/** A non-empty string, else undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * The wire object (`{kind, reason, from, from_name?, to, to_name?, to_effort?, source}`)
 * as a {@link ModelSwitched}, or null when it can't be read: not an object,
 * `from` or `to` not a non-empty string, `kind` not `'llm'` or `'image'`, or
 * `reason` or `source` not a non-empty string. Optional fields are kept only
 * when they are non-empty strings; absent ones have no key.
 */
export function parseModelSwitched(value: unknown): ModelSwitched | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const wire = value as Record<string, unknown>;
  const kind = wire.kind;
  if (kind !== 'llm' && kind !== 'image') return null;
  const reason = text(wire.reason);
  const from = text(wire.from);
  const to = text(wire.to);
  const source = text(wire.source);
  if (!reason || !from || !to || !source) return null;
  const fromName = text(wire.from_name);
  const toName = text(wire.to_name);
  const toEffort = text(wire.to_effort);
  return {
    kind,
    reason,
    from,
    ...(fromName ? { fromName } : {}),
    to,
    ...(toName ? { toName } : {}),
    ...(toEffort ? { toEffort } : {}),
    source,
  };
}

/** The one-line notice for a switch, naming each model by its display name, else its id. */
export function modelSwitchedNotice(s: ModelSwitched): string {
  const fromLabel = s.fromName ?? s.from;
  const toLabel = s.toName ?? s.to;
  return s.kind === 'image'
    ? `${fromLabel} is no longer available, so new images use ${toLabel}.`
    : `${fromLabel} is no longer available, so this chat switched to ${toLabel}.`;
}
