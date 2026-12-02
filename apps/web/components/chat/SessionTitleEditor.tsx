'use client';

import { useEffect, useState } from 'react';
import { useActionState } from 'react';

import { Button, Heading, Input } from '@client/ui';

import { renameChatSessionAction, type RenameChatSessionResult } from '@/app/chat/actions';

/**
 * S290 — per-session rename control, shown in the /chat session header.
 * Renders the title as
 * the same `<Heading>` the page used, with an inline "Rename" affordance that
 * swaps to an input + Save/Cancel. Submits the owner-scoped, sanitize-routed,
 * never-throw `renameChatSessionAction`; on success the server re-renders with
 * the persisted name and the editor closes.
 */
export function SessionTitleEditor({ sessionId, name }: { sessionId: number; name: string }) {
  const [editing, setEditing] = useState(false);
  const [result, action, pending] = useActionState<RenameChatSessionResult | null, FormData>(
    renameChatSessionAction,
    null
  );

  // Close the editor once a rename succeeds (the action revalidated the page, so
  // the server re-renders this component with the new `name`).
  useEffect(() => {
    if (result?.ok) setEditing(false);
  }, [result]);

  if (!editing) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <Heading level={1} size={3} className="truncate">
          {name}
        </Heading>
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="shrink-0 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          Rename
        </button>
      </div>
    );
  }

  return (
    <form action={action} className="flex w-full min-w-0 flex-col gap-1">
      <div className="flex items-center gap-2">
        <input type="hidden" name="sessionId" value={sessionId} />
        <Input
          name="name"
          defaultValue={name}
          maxLength={200}
          autoFocus
          aria-label="Chat title"
          className="max-w-md"
        />
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          Cancel
        </button>
      </div>
      {result && !result.ok && result.error ? (
        <span className="text-xs text-red-700">{result.error}</span>
      ) : null}
    </form>
  );
}
