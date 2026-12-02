/**
 * Chat input — textarea + submit button.
 *
 * Client Component. After S37 (Path AG), submit no longer wires the
 * Server Action directly through `<form action={...}>`; instead it calls
 * up to ChatSurface's `onSubmit` which handles the optimistic addPending
 * + transition + retry path. The pending state used to disable the
 * button (and was sourced from useFormStatus inside <form action={...}>)
 * now flows down from ChatSurface via the `isPending` prop, sourced from
 * its useTransition.
 *
 * Cmd/Ctrl + Enter still submits without leaving the keyboard.
 *
 * The idempotency UUID is generated here on submit — fresh per attempt.
 * Retries reuse the original UUID, but those go through ChatSurface's
 * retry handler directly, not through this component's submit path.
 */

'use client';

import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { Button, Textarea } from '@client/ui';

interface MessageInputProps {
  sessionId: number;
  /** True while a server action is in flight; disables the submit. */
  isPending: boolean;
  /** Called with trimmed content + a fresh idempotency UUID. */
  onSubmit: (content: string, idempotencyKey: string) => void;
}

export function MessageInput({ sessionId, isPending, onSubmit }: MessageInputProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [content, setContent] = useState('');
  const trimmed = content.trim();
  const disabled = trimmed.length === 0 || isPending;

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (disabled) return;
    const idempotencyKey = crypto.randomUUID();
    setContent('');
    onSubmit(trimmed, idempotencyKey);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-2">
      <input type="hidden" name="sessionId" value={sessionId} readOnly />
      <Textarea
        name="content"
        placeholder="Type a message — Cmd/Ctrl+Enter to send"
        rows={3}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        onKeyDown={handleKeyDown}
        autoFocus
        disabled={isPending}
        className="resize-none"
      />
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          Powered by the Client Portal orchestrator.
        </span>
        <Button type="submit" size="md" disabled={disabled}>
          {isPending ? 'Sending…' : 'Send'}
        </Button>
      </div>
    </form>
  );
}
