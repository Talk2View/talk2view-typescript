'use client';

/**
 * What a running client tool has reported, drawn under its activity row: how
 * long it has been at it against how long it expects to take, and the text it
 * is streaming.
 *
 * The label itself is in the row (`tool-fallback.tsx`), in place of the
 * `describeToolActivity` text: the row is a button, and a bar and markdown
 * with links in it cannot be.
 *
 * Accessibility: the bar is a `progressbar` read as "0:30 of about 2:30";
 * past the expected time it turns indeterminate. Neither the bar nor the
 * streamed text is a live region — a progressbar is not announced unless
 * focused, and text read out token by token is noise. The row's label is the
 * one polite announcement, once per stage.
 *
 * Reduced motion: the bar neither glides nor shimmers. Time still visibly
 * advances: the bar and its caption step once a second, and the row's counter
 * keeps ticking.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { TextMessagePartProvider } from '@assistant-ui/react';
import type { ToolProgress } from '../types.js';
import { MarkdownText } from './markdown.js';
import { cn } from './lib/cn.js';

/** Past this many times the expected duration, the estimate is no longer worth showing. */
const OVERDUE_FACTOR = 1.3;

/** Seconds as `m:ss`. */
const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** `Date.now()`, refreshed once a second while mounted. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export function ToolProgressView({ progress }: { progress: ToolProgress }): ReactNode {
  const { startedAt, expectedSeconds, text } = progress;
  const timed = startedAt !== undefined && expectedSeconds !== undefined && expectedSeconds > 0;
  if (!timed && !text) return null;
  return (
    <div className="t2v-tool-progress flex flex-col gap-1.5 ps-6 pb-1.5 text-sm">
      {timed ? (
        <ElapsedBar label={progress.label} startedAt={startedAt} expectedSeconds={expectedSeconds} />
      ) : null}
      {text ? (
        <div className="text-muted-foreground">
          <TextMessagePartProvider text={text}>
            <MarkdownText />
          </TextMessagePartProvider>
        </div>
      ) : null}
    </div>
  );
}

function ElapsedBar({
  label,
  startedAt,
  expectedSeconds,
}: {
  label: string;
  startedAt: number;
  expectedSeconds: number;
}): ReactNode {
  const now = useNow();
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const overdue = elapsed > expectedSeconds * OVERDUE_FACTOR;
  const expected = Math.round(expectedSeconds);

  return (
    <div className="flex items-center gap-2 text-xs">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={expectedSeconds}
        // Indeterminate once overdue. Held at the maximum between 1× and 1.3×,
        // where the caption still reads e.g. "2:40 / ~2:30".
        aria-valuenow={overdue ? undefined : Math.min(elapsed, expectedSeconds)}
        aria-valuetext={
          overdue ? 'Taking longer than usual' : `${clock(elapsed)} of about ${clock(expected)}`
        }
        className="bg-muted relative h-1 w-32 shrink-0 overflow-hidden rounded-full"
      >
        <div
          className={cn(
            'bg-primary/60 h-full rounded-full',
            overdue
              ? 'shimmer shimmer-bg w-full motion-reduce:animate-none'
              : 'transition-[width] duration-1000 ease-linear motion-reduce:transition-none',
          )}
          style={overdue ? undefined : { width: `${Math.min(100, (elapsed / expectedSeconds) * 100)}%` }}
        />
      </div>
      <span aria-hidden="true" className="text-muted-foreground tabular-nums">
        {overdue ? 'Taking longer than usual' : `${clock(elapsed)} / ~${clock(expected)}`}
      </span>
    </div>
  );
}
