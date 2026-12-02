/**
 * Sanitized GFM-flavored markdown renderer for chat assistant prose.
 *
 * Server Component. Pipeline:
 *   markdown text → remark-gfm (tables, strikethrough, task lists,
 *   autolinks) → rehype-sanitize w/ chatProseSchema (drop images, restrict
 *   href protocols, drop raw HTML) → React tree.
 *
 * `skipHtml: true` is defense-in-depth — `<script>` / `<iframe>` would
 * already be stripped by the schema, but skipping HTML at the parser
 * level means raw HTML never enters the hast tree at all.
 *
 * `urlTransform={defaultUrlTransform}` blocks `javascript:` and `data:`
 * URLs at the URL layer (a second line of defense beyond the schema's
 * protocol allowlist).
 *
 * Component overrides apply chat-bubble-friendly styling via Tailwind
 * utility classes, and force every link to open in a new tab with
 * `rel="noopener noreferrer nofollow"`.
 *
 * Used by MessageView for assistant-role turns ONLY. User-role turns
 * stay literal `whitespace-pre-wrap` text (a prospect typing
 * `**important**` shouldn't bold).
 */

import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';
import type { Components } from 'react-markdown';

import { chatProseSchema } from './markdown-schema';

const components: Components = {
  p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children }) => <li className="leading-snug">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="line-through opacity-70">{children}</del>,
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="my-2 overflow-x-auto rounded bg-muted/60 px-3 py-2 font-mono text-xs">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-border pl-3 italic text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-border" />,
  h1: ({ children }) => <h1 className="mb-1.5 mt-3 text-base font-bold first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-1 mt-2.5 text-sm font-bold first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h4>,
  h5: ({ children }) => (
    <h5 className="mb-1 mt-2 text-xs font-semibold uppercase tracking-wide first:mt-0">
      {children}
    </h5>
  ),
  h6: ({ children }) => (
    <h6 className="mb-1 mt-2 text-xs font-semibold uppercase tracking-wide first:mt-0">
      {children}
    </h6>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="underline underline-offset-2 hover:no-underline"
    >
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead>{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr className="border-b border-border last:border-0">{children}</tr>,
  th: ({ children }) => <th className="px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="px-2 py-1 align-top">{children}</td>,
};

export interface MarkdownProseProps {
  /** Raw markdown source (assistant prose). */
  content: string;
}

export function MarkdownProse({ content }: MarkdownProseProps) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[[rehypeSanitize, chatProseSchema]]}
      skipHtml
      urlTransform={defaultUrlTransform}
      components={components}
    >
      {content}
    </Markdown>
  );
}
