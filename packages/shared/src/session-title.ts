/**
 * packages/shared/src/session-title.ts
 *
 * S284 — the AI chat-session-title seam for the signed-in chat
 * (apps/web/app/chat/actions.ts): generate a concise, topic-meaningful title
 * from the user's FIRST message so topic-related chats are findable in the
 * sidebar, replacing a dumb first-line slice.
 *
 * the title is produced by the
 * `portal-session-title-generator` DevJock agent via the
 * GOVERNED `devjockChat` transport — NEVER a hardcoded LLM SDK. The model is
 * the cheapest non-Claude nano DevJock offers, pinned via the optional
 * `DEVJOCK_SESSION_TITLE_MODEL` env (passed as `ai_model_override`); when that
 * env is unset the agent's DevJock-bound model is used.
 *
 * DORMANT-SAFE + NON-BLOCKING (the load-bearing contract): a title can NEVER
 * break or slow a chat turn. `generateSessionTitle` NEVER throws and degrades
 * to the deterministic first-line slice (`deriveSessionTitleFallback`) on:
 *   - agent id unresolved (DEVJOCK_SESSION_TITLE_GENERATOR_AGENT_ID unset) — the
 *     prod state until the operator provisions the agent; the seam ships fully live on
 *     the fallback
 *   - DevJock disabled (no bearer)
 *   - empty / whitespace-only first message (no spend)
 *   - the DevJock call throws / times out (tight timeout)
 *   - the response sanitizes to nothing usable
 *
 * Idempotency lives in `resolveSessionTitleIfDefault`: a session is titled ONLY
 * while its name still equals the creation default/placeholder, so a turn never
 * re-titles and never clobbers a user-edited or already-AI title.
 *
 * Sanitization (`sanitizeSessionTitle`) is the security boundary: model output
 * is untrusted, so we strip quotes / markdown / angle-brackets / control chars /
 * a leading "Title:" preamble, collapse all whitespace (defeats multi-line),
 * and hard-cap the length so nothing oversized or markup-bearing reaches
 * chat_sessions.name (varchar 200; we cap far below at the display width).
 */

import {
  devjockChat as realDevjockChat,
  isDevjockEnabled as realIsDevjockEnabled,
  resolveDevjockAgentIdFromEnv,
  DEVJOCK_WORKSPACE_ID,
  type DevjockChatRequest,
  type DevjockChatResponse,
} from './devjock';
import { logger } from './logger';

// ===== Constants =============================================================

/** Canonical slug for the title agent (provisioned in your DevJock workspace). */
export const SESSION_TITLE_AGENT_SLUG = 'portal-session-title-generator';
/** Env var holding the env-resolved title-agent id; unset → fallback (dormant). */
export const SESSION_TITLE_AGENT_ENV = 'DEVJOCK_SESSION_TITLE_GENERATOR_AGENT_ID';
/**
 * Optional env override for the title model, passed verbatim as
 * `ai_model_override`. Unset → the agent's DevJock-bound model. Lets the operator swap
 * the nano model without a code change.
 */
export const SESSION_TITLE_MODEL_ENV = 'DEVJOCK_SESSION_TITLE_MODEL';
/** Display + storage cap for a generated title (column is varchar 200). */
export const SESSION_TITLE_MAX_LENGTH = 60;
/**
 * Tight per-call timeout: the title call is awaited inline on the FIRST turn
 * only (behind the idempotency guard), so a bounded one-time latency is
 * acceptable and degrades to the fallback if the nano model is slow.
 */
export const SESSION_TITLE_TIMEOUT_MS = 8_000;
/** Max chars of the first user message handed to the agent (titles are short). */
export const SESSION_TITLE_INPUT_MAX_CHARS = 2_000;
/** The signed-in chat's placeholder name (the title trigger for that surface). */
export const SESSION_TITLE_PLACEHOLDER = 'New chat';
// ===== Pure helpers ==========================================================

/**
 * Deterministic, dependency-free fallback title: the first non-empty line of
 * the message, capped to SESSION_TITLE_MAX_LENGTH (with an ellipsis when
 * truncated). Mirrors the legacy `deriveSessionName` slice exactly so the
 * signed-in surface is byte-identical to its prior behaviour when the agent is
 * dormant. Returns the placeholder when the message has no usable first line.
 */
export function deriveSessionTitleFallback(firstUserMessage: string): string {
  const firstLine = firstUserMessage.split('\n')[0]?.trim() ?? '';
  const trimmed =
    firstLine.length > SESSION_TITLE_MAX_LENGTH
      ? firstLine.slice(0, SESSION_TITLE_MAX_LENGTH - 3) + '...'
      : firstLine;
  return trimmed.length > 0 ? trimmed : SESSION_TITLE_PLACEHOLDER;
}

/**
 * Sanitize a raw model title into something safe for chat_sessions.name.
 * Untrusted input — strips a leading "Title:"-style preamble, surrounding
 * quotes/backticks (straight + smart), inline markdown emphasis + link syntax,
 * angle-brackets, and control characters; collapses all whitespace to single
 * spaces (also flattening any multi-line output); hard-caps to
 * SESSION_TITLE_MAX_LENGTH. Returns null when nothing usable remains (caller
 * then uses the deterministic fallback) — never returns '' or 'undefined'.
 */
export function sanitizeSessionTitle(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw;

  // Drop control characters (NUL, DEL, etc.); remaining newlines/tabs are
  // collapsed by the \s pass below. Hex escapes keep the SOURCE pure-ASCII —
  // authoring literal control bytes makes a "binary" file (S267 footgun).
  // eslint-disable-next-line no-control-regex -- intentional: strip control chars from untrusted model output
  s = s.replace(/[\x00-\x1f\x7f]+/g, ' ');
  // Drop zero-width / format / bidi-override chars: \s and String.trim do NOT
  // catch these, so a title of only zero-width spaces would slip through as a
  // blank-but-non-null name (defeating the fallback), and a bidi override could
  // visually spoof the sidebar. (U+200B..U+200D ZW(N/J), U+2060 word-joiner,
  // U+FEFF BOM, U+180E, U+202A..U+202E + U+2066..U+2069 bidi controls.)
  s = s.replace(/[\u200b-\u200d\u2060\ufeff\u180e\u202a-\u202e\u2066-\u2069]/g, '');
  // Convert markdown links [text](url) -> text before stripping bracket chars.
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Strip a leading list/heading marker ("# ", "- ", "* ", "1. ").
  s = s.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+)/, '');
  // Strip a leading "Title:"/"Chat title:"-style preamble (defense-in-depth;
  // the agent prompt forbids preamble).
  s = s.replace(/^\s*(?:chat\s+)?title\s*[:\-—]\s*/i, '');
  // Remove inline markdown emphasis/code markers and angle brackets.
  s = s.replace(/[*_`~<>]/g, '');
  // Collapse all whitespace (incl. any surviving newlines/tabs) to one space.
  s = s.replace(/\s+/g, ' ').trim();
  // Strip matching surrounding quotes (straight + smart), possibly repeated.
  let prev: string;
  do {
    prev = s;
    s = s
      .replace(/^"([\s\S]*)"$/, '$1')
      .replace(/^'([\s\S]*)'$/, '$1')
      .replace(/^[“”]([\s\S]*)[“”]$/, '$1')
      .replace(/^[‘’]([\s\S]*)[‘’]$/, '$1')
      .trim();
  } while (s !== prev);

  // Hard-cap by CODE POINTS (Array.from is code-point-aware) — slicing on raw
  // UTF-16 units could split an emoji surrogate pair into a LONE surrogate,
  // which is invalid in MySQL utf8mb4 and would make the chat_sessions.name
  // write THROW (the signed-in turn's final UPDATE is not inside the title
  // try/catch). The chars[] cap can never split a pair.
  const chars = Array.from(s);
  if (chars.length > SESSION_TITLE_MAX_LENGTH) {
    s =
      chars
        .slice(0, SESSION_TITLE_MAX_LENGTH - 1)
        .join('')
        .trimEnd() + '…';
  }
  // Defensively drop any LONE surrogate that survived from the raw input (a
  // high surrogate not followed by a low, or a low not preceded by a high).
  s = s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');

  return s.length > 0 ? s : null;
}

// ===== DevJock generation ====================================================

/**
 * Build the tag-safe message handed to the title agent (the system prompt does
 * the titling; we just deliver the untrusted first message bounded + with
 * tag-breaking chars neutralized).
 */
export function buildSessionTitleMessage(firstUserMessage: string): string {
  const safe = firstUserMessage.replace(/[<>]/g, ' ').slice(0, SESSION_TITLE_INPUT_MAX_CHARS);
  return ['<first_user_message>', safe, '</first_user_message>'].join('\n');
}

export interface GenerateSessionTitleDeps {
  /** Override the DevJock transport (tests). */
  chat?: (req: DevjockChatRequest) => Promise<DevjockChatResponse>;
  /** Override agent-id resolution (tests). */
  resolveAgentId?: () => number | null;
  /** Override the optional model override (tests). undefined -> no override. */
  resolveModel?: () => string | undefined;
  /** Override the DevJock feature flag (tests). */
  devjockEnabled?: () => boolean;
  /** Override the per-call timeout (tests). */
  timeoutMs?: number;
}

function defaultResolveModel(): string | undefined {
  const v = process.env[SESSION_TITLE_MODEL_ENV]?.trim();
  return v && v.length > 0 ? v : undefined;
}

/**
 * Resolve `p`, or `onTimeout()` if it hasn't settled within `ms`. The seam owns
 * its OWN wall-clock bound rather than trusting `devjockChat`'s timeout: that
 * timer only covers fetch-to-headers, leaving the response-body read + token
 * refresh untimed, so a half-open DevJock endpoint could otherwise stall the
 * inline title await past the budget. A rejection of `p` is swallowed to
 * `onTimeout()` too (the inner promise is pre-guarded, so this is belt-and-
 * braces). The losing promise is left to settle in the background — harmless.
 */
function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(onTimeout());
      }
    }, ms);
    const finish = (v: T) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(v);
      }
    };
    p.then(finish, () => finish(onTimeout()));
  });
}

/**
 * Generate a concise topic title for a chat from its first user message.
 * NEVER throws — returns the deterministic fallback on any dormancy / failure
 * (see file header). Best-effort + non-blocking by contract.
 */
export async function generateSessionTitle(
  firstUserMessage: string,
  deps: GenerateSessionTitleDeps = {}
): Promise<string> {
  // Sanitize the deterministic fallback too. `deriveSessionTitleFallback` is a
  // raw first-line slice of UNTRUSTED user text, so without this a bidi-override
  // / zero-width / control / lone-surrogate first message would reach
  // chat_sessions.name un-neutralized on EVERY dormant / disabled / timeout /
  // error path (the prod-default branch until the agent is provisioned, and the
  // failure branch thereafter) — the agent path already routes resp.text through
  // sanitize. Routing the fallback through the SAME boundary makes
  // `generateSessionTitle` (and thus the first-turn title write AND the S290
  // backfill) NEVER emit an unsanitized name. Falls back to the safe placeholder
  // if the slice sanitizes away to nothing (e.g. zero-width-only first line).
  const fallback =
    sanitizeSessionTitle(deriveSessionTitleFallback(firstUserMessage)) ?? SESSION_TITLE_PLACEHOLDER;

  const chat = deps.chat ?? realDevjockChat;
  const resolveAgentId =
    deps.resolveAgentId ?? (() => resolveDevjockAgentIdFromEnv(SESSION_TITLE_AGENT_ENV));
  const resolveModel = deps.resolveModel ?? defaultResolveModel;
  const devjockEnabled = deps.devjockEnabled ?? realIsDevjockEnabled;

  const agentId = resolveAgentId();
  // Agent dormant (unset/invalid) or DevJock off, or nothing to title -> fallback,
  // with NO model spend.
  if (agentId === null || !devjockEnabled()) return fallback;
  if (firstUserMessage.trim().length === 0) return fallback;

  const model = resolveModel();
  const timeoutMs = deps.timeoutMs ?? SESSION_TITLE_TIMEOUT_MS;

  // The chat call (+ sanitize) returns the title or null on any failure; the
  // inner promise NEVER rejects, so the outer withTimeout only ever has to race
  // the wall clock. On timeout → null → fallback.
  const titleOrNull = await withTimeout<string | null>(
    (async () => {
      let resp: DevjockChatResponse;
      try {
        resp = await chat({
          agent_id: agentId,
          workspace_id: DEVJOCK_WORKSPACE_ID,
          message: buildSessionTitleMessage(firstUserMessage),
          new_chat: true,
          insert_user_context: false,
          ...(model ? { ai_model_override: model } : {}),
          timeout_ms: timeoutMs,
        });
      } catch (err) {
        logger.warn('session_title.generate_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
      const sanitized = sanitizeSessionTitle(resp.text);
      if (!sanitized) {
        logger.warn('session_title.unusable_response', {
          response_preview: resp.text.slice(0, 80),
        });
        return null;
      }
      return sanitized;
    })(),
    timeoutMs,
    () => {
      logger.warn('session_title.timeout', { timeout_ms: timeoutMs });
      return null;
    }
  );

  return titleOrNull ?? fallback;
}

/**
 * Idempotent title resolver. Returns the title to persist, or null when the
 * session must NOT be (re)titled.
 *
 * A session is eligible ONLY while its current name still equals `defaultName`
 * (the signed-in placeholder, 'New chat'). Once it has diverged (an AI title
 * was set, or the user renamed it) this returns null, so a turn never re-titles
 * and never clobbers a real title. Also returns null if the generated title is
 * identical to the default (a pointless write). NEVER throws.
 */
export async function resolveSessionTitleIfDefault(
  currentName: string,
  defaultName: string,
  firstUserMessage: string,
  deps: GenerateSessionTitleDeps = {}
): Promise<string | null> {
  if (currentName !== defaultName) return null;
  const title = await generateSessionTitle(firstUserMessage, deps);
  if (!title || title === defaultName) return null;
  return title;
}
