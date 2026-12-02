/**
 * apps/web/lib/mcp/read-limited-body.test.ts
 *
 * LOAD-BEARING: an oversized MCP body is refused without being buffered.
 */

import { describe, expect, it } from 'vitest';

import { readBodyWithLimit } from './read-limited-body';

function streamed(chunks: string[], headers: Record<string, string> = {}): Request {
  const enc = new TextEncoder();
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled < chunks.length) controller.enqueue(enc.encode(chunks[pulled++]));
      else controller.close();
    },
  });
  return new Request('https://portal.test/api/mcp', {
    method: 'POST',
    headers,
    body,
    // Node needs duplex for a streamed request body; the DOM typings lack it.
    duplex: 'half',
  } as ConstructorParameters<typeof Request>[1]);
}

describe('readBodyWithLimit', () => {
  it('returns the text of a body within the limit', async () => {
    const req = new Request('https://portal.test', { method: 'POST', body: '{"a":"é"}' });
    await expect(readBodyWithLimit(req, 64)).resolves.toEqual({ ok: true, text: '{"a":"é"}' });
  });

  it('refuses up front when Content-Length already exceeds the limit', async () => {
    const req = streamed(['x'], { 'content-length': '1000' });
    await expect(readBodyWithLimit(req, 10)).resolves.toEqual({ ok: false, reason: 'too_large' });
  });

  it('stops reading as soon as a streamed body passes the limit', async () => {
    const chunks = Array.from({ length: 100 }, () => 'x'.repeat(10));
    const req = streamed(chunks);
    await expect(readBodyWithLimit(req, 25)).resolves.toEqual({ ok: false, reason: 'too_large' });
  });

  it('treats a missing body as empty', async () => {
    const req = new Request('https://portal.test', { method: 'POST' });
    await expect(readBodyWithLimit(req, 10)).resolves.toEqual({ ok: true, text: '' });
  });
});
