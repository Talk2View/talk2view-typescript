/**
 * The latest progress each running client tool has reported, for its row in
 * the thread.
 *
 * A host tool may report many times a second while text streams in, so the
 * store is keyed by tool name and a report wakes only the rows of that tool:
 * nothing else in the thread re-renders.
 *
 * The SDK tags every report with the call it belongs to and sends `null` once
 * that call settles. The entry is dropped only by the `null` for the call that
 * wrote it — a late `null` from an earlier call of the same tool must not wipe
 * the one running now.
 *
 * One store per chat, held in the chat's context, like the dictation phase.
 */
import { useCallback, useSyncExternalStore } from 'react';
import type { Talk2View } from '../index.js';
import type { ToolProgress } from '../types.js';

export interface ToolProgressStore {
  /** The latest update for this tool's running call, or null. */
  get: (toolName: string) => ToolProgress | null;
  /** Called when this tool's progress changes; returns the unsubscribe. */
  subscribe: (toolName: string, listener: () => void) => () => void;
  /**
   * Start listening to the client's `toolProgress`; returns the stop. Separate
   * from creation so the store can be built during render (StrictMode builds
   * it twice and keeps one) and the subscription made in an effect.
   */
  connect: () => () => void;
}

export function createToolProgressStore(client: Pick<Talk2View, 'on'>): ToolProgressStore {
  const latest = new Map<string, { callId: number; progress: ToolProgress }>();
  const listeners = new Map<string, Set<() => void>>();
  const notify = (toolName: string) => listeners.get(toolName)?.forEach((fn) => fn());

  return {
    get: (toolName) => latest.get(toolName)?.progress ?? null,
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
        if (progress) {
          latest.set(toolName, { callId, progress });
        } else if (latest.get(toolName)?.callId === callId) {
          latest.delete(toolName);
        } else {
          return;
        }
        notify(toolName);
      }),
  };
}

const NONE = () => null;

/** This tool's latest progress, re-rendering only when that changes. */
export function useToolProgress(store: ToolProgressStore, toolName: string): ToolProgress | null {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(toolName, listener),
    [store, toolName],
  );
  const get = useCallback(() => store.get(toolName), [store, toolName]);
  return useSyncExternalStore(subscribe, get, NONE);
}
