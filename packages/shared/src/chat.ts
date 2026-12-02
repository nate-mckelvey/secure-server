/**
 * Chat message structured-payload contract (P0-16).
 *
 * `chat_messages` has two rendering surfaces:
 *
 *   - `content_markdown` (mediumtext, NOT NULL) — the human-readable text
 *     of the message. ALWAYS present. Plain prose for user/assistant turns;
 *     a short summary line for tool turns.
 *
 *   - `structured_payload` (json, nullable) — a sequence of *rich blocks*
 *     rendered IN ADDITION TO `content_markdown`. NULL for plain user
 *     messages and most assistant prose; populated when the assistant wants
 *     to render a card, an action button-group, or a tool-call status pill.
 *
 * Blocks render in array order, BELOW the markdown body. Adding a new
 * block kind is a non-breaking schema evolution — old rows keep parsing,
 * old clients fall through to the markdown body.
 *
 * The Zod schema below is the source of truth; everything that reads or
 * writes `structured_payload` should parse through it.
 */

import { z } from 'zod';

const TextBlockSchema = z.object({
  kind: z.literal('text'),
  text: z.string().min(1),
});

const CardBlockSchema = z.object({
  kind: z.literal('card'),
  title: z.string().min(1),
  description: z.string().optional(),
  rows: z
    .array(
      z.object({
        label: z.string(),
        value: z.string(),
      })
    )
    .optional(),
});

const ButtonGroupBlockSchema = z.object({
  kind: z.literal('button-group'),
  buttons: z
    .array(
      z.object({
        label: z.string().min(1),
        /** Opaque identifier passed back to the server when the user clicks. */
        actionId: z.string().min(1),
        variant: z.enum(['primary', 'secondary', 'destructive']).optional(),
      })
    )
    .min(1)
    .max(6),
});

const ToolCallBlockSchema = z.object({
  kind: z.literal('tool-call'),
  toolName: z.string().min(1),
  status: z.enum(['running', 'success', 'error']),
  summary: z.string().optional(),
});

/**
 * Generic multi-step progress indicator. Appended to an assistant message
 * when a multi-step flow wants to show "N of M steps done".
 */
const ProgressBarBlockSchema = z.object({
  kind: z.literal('progress-bar'),
  /** Short title above the bar. */
  title: z.string().min(1),
  /** Optional one-liner caption below the bar. */
  caption: z.string().optional(),
  /** Completed steps. */
  completed: z.number().int().min(0),
  /** Total steps. */
  total: z.number().int().min(1),
  /**
   * The label to render under each step indicator. Length must equal `total`.
   */
  stepLabels: z.array(z.string().min(1)).optional(),
});

export const ChatMessageBlockSchema = z.discriminatedUnion('kind', [
  TextBlockSchema,
  CardBlockSchema,
  ButtonGroupBlockSchema,
  ToolCallBlockSchema,
  ProgressBarBlockSchema,
]);

export const ChatMessagePayloadSchema = z.object({
  blocks: z.array(ChatMessageBlockSchema),
});

export type ChatMessageBlock = z.infer<typeof ChatMessageBlockSchema>;
export type ChatMessagePayload = z.infer<typeof ChatMessagePayloadSchema>;

/**
 * Parse an unknown value (e.g. a row's `structured_payload` JSON column)
 * into a typed payload. Returns null for null/undefined inputs and for
 * payloads that fail validation — callers should fall through to rendering
 * `content_markdown` alone in the null case rather than throwing.
 *
 * Soft-fail by design: a malformed structured_payload should never block
 * the message body from rendering. If we want to alert on validation
 * failures, we can layer Sentry capture here later.
 */
export function parseChatMessagePayload(input: unknown): ChatMessagePayload | null {
  if (input == null) return null;
  const result = ChatMessagePayloadSchema.safeParse(input);
  return result.success ? result.data : null;
}
