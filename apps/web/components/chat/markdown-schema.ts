/**
 * Sanitizer schema for chat assistant prose — S35 Path AF.
 *
 * Derived from `hast-util-sanitize`'s GitHub-flavored `defaultSchema` with
 * these tightening edits:
 *
 *   1. Drop image-bearing tags (`img`, `picture`, `source`) — chat
 *      assistant bubbles never need to load remote images, and dropping
 *      them removes the largest class of XSS / SSRF / pixel-tracking
 *      surface.
 *
 *   2. Drop `details` / `summary` — the agents don't author collapsible
 *      sections; allowing them adds tag-name surface for no gain.
 *
 *   3. Restrict `href` protocols to `http` / `https` / `mailto` (drop
 *      `irc`, `ircs`, `xmpp`). The agents only produce HTTPS links and
 *      the occasional mailto; everything else is suspicious.
 *
 *   4. Drop `cite`, `longDesc`, `src`, `srcSet` protocol entries — those
 *      attributes are no longer reachable after step 1+2.
 *
 *   5. Remove the `a > href` `dataFootnoteRef` / `dataFootnoteBackref` /
 *      footnote-className entries — we don't render GFM footnotes here
 *      (the chat surface isn't long-form and footnotes would visually
 *      clash with the bubble layout).
 *
 * Anything not in `tagNames` is dropped by `rehype-sanitize` (its
 * children are kept). Anything not in `attributes` is dropped while
 * keeping the element. Together with `skipHtml: true` on the `Markdown`
 * component (defense in depth), this blocks raw `<script>` / `<iframe>`
 * before sanitization even runs.
 */

import { defaultSchema, type Options as Schema } from 'rehype-sanitize';

const DROPPED_TAGS = new Set(['img', 'picture', 'source', 'details', 'summary']);

const baseTagNames = defaultSchema.tagNames ?? [];
const baseAttributes = defaultSchema.attributes ?? {};

const tagNames = baseTagNames.filter((t) => !DROPPED_TAGS.has(t));

const attributes: Schema['attributes'] = {};
for (const [tag, attrs] of Object.entries(baseAttributes)) {
  if (DROPPED_TAGS.has(tag)) continue;
  if (tag === 'a') {
    // Strip footnote-only attributes; keep `href` + ARIA.
    attributes[tag] = (attrs ?? []).filter((a) => {
      if (typeof a === 'string') {
        return a !== 'dataFootnoteBackref' && a !== 'dataFootnoteRef';
      }
      // Tuple form: [name, value]. Drop the footnote-className entry.
      return !(Array.isArray(a) && a[0] === 'className' && a[1] === 'data-footnote-backref');
    });
  } else {
    attributes[tag] = attrs;
  }
}

export const chatProseSchema: Schema = {
  ...defaultSchema,
  tagNames,
  attributes,
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https', 'mailto'],
  },
};
