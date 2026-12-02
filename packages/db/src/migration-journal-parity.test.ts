/**
 * packages/db/src/migration-journal-parity.test.ts
 *
 * S174 Part 2 — guard against the exact defect that shipped in S174 Part 1:
 * a hand-written `drizzle/NNNN_*.sql` migration whose tag was never added to
 * `drizzle/meta/_journal.json`. The drizzle migrator only applies journal-
 * registered migrations, so an orphaned `.sql` silently never runs in prod
 * (it cost us the email_context_messages table — the cron upserts 500'd until
 * the journal entry was added).
 *
 * This asserts both directions of parity:
 *   - every `drizzle/NNNN_*.sql` file has a matching journal `tag`
 *   - every journal `tag` has a matching `.sql` file
 * plus that journal idx values are unique + contiguous from 0.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

const DRIZZLE_DIR = resolve(__dirname, '../drizzle');

function sqlTags(): string[] {
  return readdirSync(DRIZZLE_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .map((f) => f.replace(/\.sql$/, ''))
    .sort();
}

function journalEntries(): Array<{ idx: number; tag: string }> {
  const journal = JSON.parse(readFileSync(resolve(DRIZZLE_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  return journal.entries;
}

describe('drizzle migration ↔ journal parity', () => {
  it('every NNNN_*.sql file is registered in _journal.json', () => {
    const journalTags = new Set(journalEntries().map((e) => e.tag));
    const orphanedSql = sqlTags().filter((t) => !journalTags.has(t));
    expect(
      orphanedSql,
      `SQL files missing a _journal.json entry: ${orphanedSql.join(', ')}`
    ).toEqual([]);
  });

  it('every journal tag has a matching NNNN_*.sql file', () => {
    const sqlSet = new Set(sqlTags());
    const danglingTags = journalEntries()
      .map((e) => e.tag)
      .filter((t) => !sqlSet.has(t));
    expect(danglingTags, `journal tags with no .sql file: ${danglingTags.join(', ')}`).toEqual([]);
  });

  it('journal idx values are unique and contiguous from 0', () => {
    const idxs = journalEntries()
      .map((e) => e.idx)
      .sort((a, b) => a - b);
    expect(new Set(idxs).size).toBe(idxs.length);
    idxs.forEach((idx, i) => expect(idx).toBe(i));
  });
});
