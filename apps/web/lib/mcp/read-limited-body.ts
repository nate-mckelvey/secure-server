/**
 * apps/web/lib/mcp/read-limited-body.ts
 *
 * Read a request body as UTF-8 text, refusing it as soon as it exceeds
 * `maxBytes`. Both MCP routes use it: reading the whole body first and
 * checking its size afterwards (req.arrayBuffer()) lets any caller make
 * the server buffer an arbitrarily large upload before saying no.
 */

export type LimitedBody =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'unreadable' };

export async function readBodyWithLimit(req: Request, maxBytes: number): Promise<LimitedBody> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: 'too_large' };
  if (!req.body) return { ok: true, text: '' };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(Buffer.concat(chunks)) };
}
