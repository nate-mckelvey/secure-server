/**
 * Unit tests for StructuredBlock prose strings — S32 BUG #7.
 *
 * The renderer has both JSX text content (entities decoded by the parser)
 * and JS string literals inside expression containers (NOT decoded). The
 * latter must use Unicode characters directly. A literal `&rsquo;` in a
 * JS string renders as the seven characters `&rsquo;` to the user.
 *
 * Static scan: read the source file and assert no JS string literal
 * contains an HTML entity. JSX text content is allowed to keep entities
 * since the parser decodes them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const SOURCE_PATH = join(__dirname, 'StructuredBlock.tsx');

const ENTITY_PATTERN = /&(?:[a-zA-Z]+|#\d+);/;

// Match HTML entities only when they appear inside a JS quoted string —
// single, double, or backtick. JSX text content (between > and <) is
// excluded because the JSX parser decodes those entities at render time.
const STRING_LITERAL_RE = /(['"`])(?:\\.|(?!\1)[^\\])*\1/g;

describe('StructuredBlock prose strings', () => {
  it('contains no HTML entities inside JS string literals', () => {
    const src = readFileSync(SOURCE_PATH, 'utf8');
    const offenders: Array<{ literal: string; line: number }> = [];

    for (const match of src.matchAll(STRING_LITERAL_RE)) {
      const literal = match[0];
      if (!ENTITY_PATTERN.test(literal)) continue;
      const line = src.slice(0, match.index ?? 0).split('\n').length;
      offenders.push({ literal, line });
    }

    expect(offenders).toEqual([]);
  });
});
