'use client';

/**
 * The line under the header that says a retired model was replaced, e.g.
 * "Claude Haiku 4.5 is no longer available, so this chat switched to Gemini
 * 3.8 Flash." One line, cut short with the full text in its title, until the
 * end-user dismisses it. A new switch replaces it.
 *
 * It listens to the client itself; storing the replacement as the end-user's
 * pick is the provider's job.
 */
import { useEffect, useState, type FC } from 'react';
import { XIcon } from 'lucide-react';
import { modelSwitchedNotice } from '../model-switched.js';
import { useChatContext } from './provider.js';

export const ModelSwitchedNotice: FC = () => {
  const { client } = useChatContext();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => client.on('modelSwitched', (switched) => setNotice(modelSwitchedNotice(switched))), [client]);

  if (!notice) return null;
  return (
    <div
      role="status"
      className="t2v-chat-notice bg-muted text-foreground border-foreground/10 flex shrink-0 items-center gap-2 border-b ps-3.5 pe-2 py-1.5 text-xs"
    >
      <span title={notice} className="min-w-0 flex-1 truncate">
        {notice}
      </span>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => setNotice(null)}
        className="text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded-md"
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
};
