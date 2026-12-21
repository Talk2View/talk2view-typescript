/**
 * The latest progress each running client tool has reported, for its row in
 * the thread.
 *
 * A host tool may report many times a second while text streams in, so the
 * store is keyed by tool name and a report wakes only the rows of that tool:
 * nothing else in the thread re-renders.
 *
 * The SDK tags every report with the call it belongs to and sends `null` once
 * that call settles. The `null` does not clear the entry: it marks it settled,
 * and the row keeps showing it (the bar stopped at its final time) until the
 * row stops running — which happens only when the turn moves on, once the
 * tool's result is sent. A `return_direct` tool's streamed answer would
 * otherwise vanish between its handler settling and the answer arriving. A
 * newer call of the same tool replaces the entry with its first report; a late
 * `null` from an earlier call is ignored.
 *
 * One store per chat, held in the chat's context, like the dictation phase.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Talk2View } from '../index.js';
import type { ToolProgress } from '../types.js';

/** A call's latest report. `settledAt` is set (epoch ms) once the call has settled. */
export interface ToolProgressEntry {
  callId: number;
  progress: ToolProgress;
  settledAt: number | null;
}

export interface ToolProgressStore {
  /** The latest report for this tool's call, or null. */
  get: (toolName: string) => ToolProgressEntry | null;
  /** Called when this tool's progress changes; returns the unsubscribe. */
  subscribe: (toolName: string, listener: () => void) => () => void;
  /**
   * Start listening to the client's `toolProgress`; returns the stop. Separate
   * from creation so the store can be built during render (StrictMode builds
   * it twice and keeps one) and the subscription made in an effect.
   */
  connect: () => () => void;
  /** The row that showed this call has stopped running: drop the call's entry once it has settled. */
  release: (toolName: string, callId: number) => void;
}

export function createToolProgressStore(client: Pick<Talk2View, 'on'>): ToolProgressStore {
  const latest = new Map<string, ToolProgressEntry>();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (toolName: string) => listeners.get(toolName)?.forEach((fn) => fn());

  return {
    get: (toolName) => latest.get(toolName) ?? null,
    subscribe: (toolName, listener) => {
      let set = listeners.get(toolName);
      if (!set) listeners.set(toolName, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(toolName);
      };
    },
    connect: () =>
      client.on('toolProgress', ({ toolName, callId, progress }) => {
        const entry = latest.get(toolName);
        if (progress) {
          latest.set(toolName, { callId, progress, settledAt: null });
        } else if (entry?.callId === callId && entry.settledAt === null) {
          latest.set(toolName, { ...entry, settledAt: Date.now() });
        } else {
          return;
        }
        notify(toolName);
      }),
    release: (toolName, callId) => {
      const entry = latest.get(toolName);
      if (entry?.callId !== callId || entry.settledAt === null) return;
      latest.delete(toolName);
      notify(toolName);
    },
  };
}

const NONE = () => null;

/**
 * What this tool's running row shows: the latest report while the call runs,
 * and after it settles, the last one, for as long as the row stays mounted.
 *
 * A settled report belongs to the row that watched its call run. A row that
 * mounts after the call settled (the next call of the same tool, say, before it
 * reports) starts empty instead of showing the last call's text.
 */
export function useToolProgress(store: ToolProgressStore, toolName: string): ToolProgressEntry | null {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(toolName, listener),
    [store, toolName],
  );
  const get = useCallback(() => store.get(toolName), [store, toolName]);
  const entry = useSyncExternalStore(subscribe, get, NONE);

  const [watched, setWatched] = useState<number | null>(null);
  if (entry && entry.settledAt === null && entry.callId !== watched) setWatched(entry.callId);
  useEffect(() => {
    if (watched === null) return;
    return () => store.release(toolName, watched);
  }, [store, toolName, watched]);

  if (!entry) return null;
  return entry.settledAt === null || entry.callId === watched ? entry : null;
}
