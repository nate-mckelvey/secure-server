/**
 * scripts/smoke-mcp.mts
 *
 * Standalone smoke for the portal /api/mcp/ MCP-protocol endpoint
 * (S42 / Path AB / PR #2). Run after deploying PR #52 + setting
 * CLIENT_MCP_BEARER_TOKEN in prod env.
 *
 * Usage:
 *   CLIENT_MCP_BEARER_TOKEN=<value> pnpm exec tsx scripts/smoke-mcp.mts
 *
 * Or with a custom target:
 *   CLIENT_MCP_BEARER_TOKEN=<value> MCP_URL=https://portal.example.com/api/mcp/ pnpm exec tsx scripts/smoke-mcp.mts
 *
 * Validates:
 *   1. Without bearer → 401.
 *   2. With wrong bearer → 401.
 *   3. With correct bearer + initialize → 200 SSE with protocolVersion + serverInfo.
 *   4. With correct bearer + tools/list → 200 SSE with web_fetch in catalog.
 *   5. With correct bearer + tools/call web_fetch (https://example.com) → 200 with status="success" or status="disabled" (kill switch off).
 *   6. With correct bearer + tools/call web_fetch (https://[::1]/) → 200 with status="ssrf_blocked".
 *
 * NOT a vitest test — it's a live-prod smoke. Don't run in CI.
 */

const MCP_URL = process.env.MCP_URL || 'https://portal.example.com/api/mcp/';
const BEARER = process.env.CLIENT_MCP_BEARER_TOKEN;

if (!BEARER) {
  console.error('FAIL: CLIENT_MCP_BEARER_TOKEN env var is required.');
  process.exit(1);
}

let nextId = 1;

type CallOpts = {
  method: string;
  params?: unknown;
  bearer?: string | null; // null = omit header; string = use this bearer
  acceptSse?: boolean;
};

type CallResult = {
  ok: boolean;
  status: number;
  contentType: string;
  rawBody: string;
  parsed: unknown;
  durationMs: number;
};

async function call(opts: CallOpts): Promise<CallResult> {
  const id = nextId++;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: opts.method,
    ...(opts.params !== undefined ? { params: opts.params } : {}),
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: opts.acceptSse === false ? 'application/json' : 'application/json, text/event-stream',
  };
  if (opts.bearer === undefined) {
    headers.Authorization = `Bearer ${BEARER}`;
  } else if (opts.bearer !== null) {
    headers.Authorization = `Bearer ${opts.bearer}`;
  }
  // omit Authorization entirely when bearer === null

  const t0 = Date.now();
  const res = await fetch(MCP_URL, { method: 'POST', headers, body });
  const text = await res.text();
  const dt = Date.now() - t0;
  const ct = res.headers.get('content-type') ?? '';
  let parsed: unknown = text;
  try {
    if (ct.includes('text/event-stream')) {
      const dataLine = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data: '))
        .pop();
      if (dataLine) parsed = JSON.parse(dataLine.slice(6));
    } else if (ct.includes('application/json')) {
      parsed = JSON.parse(text);
    }
  } catch {
    /* leave parsed as raw */
  }
  return { ok: res.ok, status: res.status, contentType: ct, rawBody: text, parsed, durationMs: dt };
}

function pass(label: string, dt: number, extra = ''): void {
  console.log(`  ✓ ${label} (${dt}ms)${extra ? ' — ' + extra : ''}`);
}
function fail(label: string, detail: string): never {
  console.error(`  ✗ ${label}\n    ${detail}`);
  process.exit(1);
}

async function main(): Promise<void> {
  console.log(`=== smoke-mcp against ${MCP_URL} ===\n`);

  // --- Test 1: no bearer → 401
  console.log('TEST 1: no bearer → 401');
  {
    const r = await call({ method: 'initialize', bearer: null });
    if (r.status !== 401)
      fail('expected 401', `got status=${r.status} body=${r.rawBody.slice(0, 200)}`);
    pass('returned 401', r.durationMs);
  }

  // --- Test 2: wrong bearer → 401
  console.log('\nTEST 2: wrong bearer → 401');
  {
    const r = await call({ method: 'initialize', bearer: 'definitely-not-the-secret' });
    if (r.status !== 401)
      fail('expected 401', `got status=${r.status} body=${r.rawBody.slice(0, 200)}`);
    pass('returned 401', r.durationMs);
  }

  // --- Test 3: initialize handshake
  console.log('\nTEST 3: initialize → SSE envelope with protocolVersion + serverInfo');
  {
    const r = await call({ method: 'initialize' });
    if (r.status !== 200)
      fail('expected 200', `got status=${r.status} body=${r.rawBody.slice(0, 200)}`);
    const env = r.parsed as {
      result?: { protocolVersion?: string; serverInfo?: { name?: string } };
    };
    if (env?.result?.protocolVersion !== '2025-06-18') {
      fail('expected protocolVersion=2025-06-18', JSON.stringify(env).slice(0, 300));
    }
    if (env.result?.serverInfo?.name !== 'client-portal') {
      fail('expected serverInfo.name=client-portal', JSON.stringify(env).slice(0, 300));
    }
    pass('initialize ok', r.durationMs, `serverInfo=${JSON.stringify(env.result?.serverInfo)}`);
  }

  // --- Test 4: tools/list
  console.log('\nTEST 4: tools/list → catalog includes web_fetch');
  {
    const r = await call({ method: 'tools/list' });
    if (r.status !== 200) fail('expected 200', `got ${r.status}`);
    const env = r.parsed as { result?: { tools?: Array<{ name: string }> } };
    const tools = env?.result?.tools ?? [];
    const names = tools.map((t) => t.name).sort();
    if (!names.includes('web_fetch')) fail('web_fetch not in catalog', `names=${names.join(',')}`);
    pass('tools/list ok', r.durationMs, `tools=${names.join(',')}`);
  }

  // --- Test 5: tools/call web_fetch — happy path
  console.log('\nTEST 5: tools/call web_fetch → status=success or disabled');
  {
    const r = await call({
      method: 'tools/call',
      params: { name: 'web_fetch', arguments: { url: 'https://example.com/' } },
    });
    if (r.status !== 200) fail('expected 200', `got ${r.status} body=${r.rawBody.slice(0, 200)}`);
    const env = r.parsed as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };
    const txt = env?.result?.content?.[0]?.text;
    if (typeof txt !== 'string')
      fail('expected content[0].text string', JSON.stringify(env).slice(0, 300));
    const inner = JSON.parse(txt) as { status: string; text: string | null };
    if (inner.status === 'success') {
      if (typeof inner.text !== 'string' || inner.text.length === 0) {
        fail('success but text empty', JSON.stringify(inner).slice(0, 300));
      }
      pass('web_fetch success', r.durationMs, `text_len=${inner.text.length}`);
    } else if (inner.status === 'disabled') {
      pass(
        'web_fetch disabled (kill switch off — expected when ENABLE_AGENT_WEB_FETCH=0)',
        r.durationMs
      );
    } else {
      fail(`unexpected status=${inner.status}`, JSON.stringify(inner).slice(0, 300));
    }
  }

  // --- Test 6: tools/call web_fetch — SSRF block (only run if kill switch is ON)
  console.log(
    '\nTEST 6: tools/call web_fetch with private hostname → ssrf_blocked (skipped if disabled)'
  );
  {
    const r = await call({
      method: 'tools/call',
      params: { name: 'web_fetch', arguments: { url: 'https://localhost/' } },
    });
    const env = r.parsed as { result?: { content?: Array<{ text?: string }> } };
    const txt = env?.result?.content?.[0]?.text;
    const inner = txt ? (JSON.parse(txt) as { status: string }) : { status: 'unknown' };
    if (inner.status === 'disabled') {
      pass('skipped — kill switch off', r.durationMs);
    } else if (inner.status === 'ssrf_blocked') {
      pass('ssrf_blocked as expected', r.durationMs);
    } else {
      fail(
        `expected ssrf_blocked or disabled, got ${inner.status}`,
        JSON.stringify(inner).slice(0, 300)
      );
    }
  }

  console.log('\n=== ALL SMOKE TESTS PASSED ===');
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err);
  process.exit(1);
});
