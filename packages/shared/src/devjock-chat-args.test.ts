/**
 * devjockChat wire args and the schema-drift retry.
 *
 * This chassis sends exactly one context-injection flag on the wire —
 * `insert_user_context: 0`, and only when the caller passes an explicit
 * `false` (omitted otherwise, so the server default of 1 applies). These
 * tests pin that contract.
 *
 * They also pin the schema-drift tolerance: DevJock removed the
 * `insert_workforce_roster` parameter from the chat_with_agent tool schema
 * without notice at ~2026-08-12 21:30 UTC, and pydantic rejected every call
 * still sending it as an unexpected keyword. This client never sent that
 * flag, but the same silent removal could hit any of its own optional args —
 * so devjockChat suppresses any droppable arg the server rejects as an
 * unexpected keyword (process-wide) and retries once. Structural args never
 * drop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { devjockChat, DevjockError, __resetDevjockArgSuppressionForTests } from './devjock';

interface CapturedRpc {
  params: { name: string; arguments: Record<string, unknown> };
}

const captured: CapturedRpc[] = [];

function okBody(): string {
  return JSON.stringify({
    id: 0,
    result: {
      content: [],
      structuredContent: { chat_id: 7, model: 'test-model', message: 'ok' },
    },
  });
}

function pydanticRejectionBody(argName: string): string {
  return JSON.stringify({
    id: 0,
    result: {
      content: [
        {
          type: 'text',
          text: `1 validation error for call[chat_with_agent]\n${argName}\n  Unexpected keyword argument [type=unexpected_keyword_argument, input_value=0, input_type=int]`,
        },
      ],
      isError: true,
    },
  });
}

/**
 * Mock fetch. `rejectArg` makes the server reject that argument with the
 * live-observed pydantic error whenever the request still carries it.
 */
function mockFetch(rejectArg?: string): typeof fetch {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const rpc = JSON.parse(String(init?.body)) as CapturedRpc;
    captured.push(rpc);
    const body =
      rejectArg && rejectArg in rpc.params.arguments ? pydanticRejectionBody(rejectArg) : okBody();
    return { ok: true, status: 200, text: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  captured.length = 0;
  process.env.DEVJOCK_BEARER_TOKEN = 'test-bearer';
  process.env.AI_PROVIDER = 'devjock';
  // Wire-args tests only — the billing lookup has its own fetch and its own
  // suite (devjock-billing.test.ts).
  process.env.DEVJOCK_BILLING_LOOKUP_DISABLED = '1';
  delete process.env.DEVJOCK_DISABLED;
  __resetDevjockArgSuppressionForTests();
  vi.stubGlobal('fetch', mockFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DEVJOCK_BEARER_TOKEN;
  delete process.env.AI_PROVIDER;
  delete process.env.DEVJOCK_BILLING_LOOKUP_DISABLED;
});

describe('devjockChat wire args', () => {
  it('omits insert_user_context by default (server default of 1 applies)', async () => {
    await devjockChat({ agent_id: 259, workspace_id: 49, message: 'hi' });

    expect(captured).toHaveLength(1);
    const args = captured[0]!.params.arguments;
    expect('insert_user_context' in args).toBe(false);
  });

  it('sends insert_user_context: 0 on an explicit false', async () => {
    await devjockChat({
      agent_id: 259,
      workspace_id: 49,
      message: 'hi',
      insert_user_context: false,
    });

    const args = captured[0]!.params.arguments;
    expect(args.insert_user_context).toBe(0);
  });

  it('never sends insert_workforce_roster (removed from the DevJock schema 2026-08-12)', async () => {
    await devjockChat({
      agent_id: 259,
      workspace_id: 49,
      message: 'hi',
      insert_user_context: false,
      new_chat: true,
      chat_session_name: 'wire-args pin',
    });

    const args = captured[0]!.params.arguments;
    expect('insert_workforce_roster' in args).toBe(false);
  });
});

describe('schema-drift retry (unexpected_keyword_argument)', () => {
  it('drops a rejected droppable arg, retries once, and succeeds', async () => {
    vi.stubGlobal('fetch', mockFetch('task_id'));

    const resp = await devjockChat({
      agent_id: 261,
      workspace_id: 49,
      message: 'hi',
      task_id: '49-141',
    });

    expect(resp.text).toBe('ok');
    expect(captured).toHaveLength(2);
    expect('task_id' in captured[0]!.params.arguments).toBe(true);
    expect('task_id' in captured[1]!.params.arguments).toBe(false);
  });

  it('suppresses the rejected arg process-wide — later calls omit it up front', async () => {
    vi.stubGlobal('fetch', mockFetch('task_id'));
    await devjockChat({ agent_id: 261, workspace_id: 49, message: 'hi', task_id: '49-141' });
    captured.length = 0;

    await devjockChat({ agent_id: 261, workspace_id: 49, message: 'again', task_id: '49-141' });

    expect(captured).toHaveLength(1);
    expect('task_id' in captured[0]!.params.arguments).toBe(false);
  });

  it('does not retry when the rejected arg is structural (not droppable)', async () => {
    vi.stubGlobal('fetch', mockFetch('workspace_id'));

    await expect(devjockChat({ agent_id: 261, workspace_id: 49, message: 'hi' })).rejects.toThrow(
      DevjockError
    );
    expect(captured).toHaveLength(1);
  });

  it('does not retry ordinary agent errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        captured.push(JSON.parse(String(init?.body)) as CapturedRpc);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: 0,
              result: { content: [{ type: 'text', text: 'agent exploded' }], isError: true },
            }),
        } as unknown as Response;
      }) as unknown as typeof fetch
    );

    await expect(devjockChat({ agent_id: 261, workspace_id: 49, message: 'hi' })).rejects.toThrow(
      'agent exploded'
    );
    expect(captured).toHaveLength(1);
  });
});
