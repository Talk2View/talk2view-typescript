'use client';

/**
 * The line under the header that says a retired model was replaced, e.g.
 * "Claude Haiku 4.5 is no longer available, so this chat switched to Gemini
 * 3.8 Flash." Up to two lines, with the full text in its title, until the
 * end-user dismisses it. A new switch replaces it.
 *
 * The text lives in the provider, which decides when there is one; this only
 * shows it. The live region stays mounted, empty, so a screen reader
 * announces the text when it arrives; it takes `role="status"` only while it
 * has something to say, so an empty one is not counted as a status.
 */
import { useRef, type FC } from 'react';
import { XIcon } from 'lucide-react';
import { useChatContext } from './provider.js';

export const ModelSwitchedNotice: FC = () => {
  const { modelNotice, dismissModelNotice } = useChatContext();
  const region = useRef<HTMLDivElement>(null);

  const dismiss = () => {
    // Focus would otherwise fall to the page: send it to the composer, or to
    // the chat's heading when the composer is behind another view.
    const shell = region.current?.closest('.t2v-chat-shell');
    const thread = shell?.querySelector<HTMLElement & { inert?: boolean }>('.aui-modal-thread');
    const composer = thread?.inert ? null : shell?.querySelector<HTMLElement>('textarea');
    dismissModelNotice();
    (composer ?? shell?.querySelector<HTMLElement>('h2[tabindex="-1"]'))?.focus();
  };

  return (
    <div
      ref={region}
      aria-live="polite"
      aria-atomic="true"
      role={modelNotice ? 'status' : undefined}
      className={
        modelNotice
          ? 't2v-chat-notice bg-muted text-foreground border-foreground/10 flex shrink-0 items-center gap-2 border-b ps-3.5 pe-2 py-1.5 text-xs'
          : undefined
      }
    >
      {modelNotice ? (
        <>
          <span title={modelNotice} className="min-w-0 flex-1 line-clamp-2">
            {modelNotice}
          </span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={dismiss}
            className="text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded-md"
          >
            <XIcon className="size-3.5" />
          </button>
        </>
      ) : null}
    </div>
  );
};
