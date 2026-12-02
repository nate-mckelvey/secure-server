/**
 * packages/workflows/src/runner.test.ts
 *
 * The gate's own rules, against hand-built packages.
 */

import { describe, expect, it } from 'vitest';

import { releaseViolations, runWorkflowTests } from './runner';
import type { WorkflowCase, WorkflowManifest, WorkflowPackage } from './types';

const MANIFEST: WorkflowManifest = {
  key: 'demo-flow',
  title: 'Demo',
  version: '1.0.0',
  stage: 'validation',
  surface: '/admin/demo',
  departments: ['accounting'],
  initiativeOwner: 'owner@client.test',
  processOwner: null,
  dataSources: [{ name: 'CRM', sensitivityTier: 2, access: 'export' }],
  writesToSystemOfRecord: false,
  readsOutsideContent: false,
  ai: null,
  expectedCostUsdPerRun: { min: 0, max: 0.1 },
};

function kase(
  name: string,
  n: number,
  source: WorkflowCase['source'] = 'production'
): WorkflowCase {
  return {
    name,
    source,
    recordedAt: '2026-10-28',
    recordedBy: 'x',
    input: { n },
    expected: { double: n * 2 },
  };
}

function pkg(
  over: Partial<WorkflowPackage> = {},
  manifest: Partial<WorkflowManifest> = {}
): WorkflowPackage {
  return {
    manifest: { ...MANIFEST, ...manifest },
    cases: [kase('a', 1)],
    evaluate: (input) => ({ double: (input as { n: number }).n * 2, extra: 'ignored' }),
    ...over,
  };
}

describe('runWorkflowTests', () => {
  it('passes when every expected key matches exactly, ignoring keys the case does not list', () => {
    expect(runWorkflowTests(pkg())).toMatchObject({ passed: 1, failed: 0 });
  });

  it('fails a case whose figure differs, naming the key', () => {
    const r = runWorkflowTests(pkg({ evaluate: () => ({ double: 3 }) }));
    expect(r.failed).toBe(1);
    expect(r.results[0]!.mismatches).toEqual([{ key: 'double', expected: 2, actual: 3 }]);
  });

  it('compares objects regardless of key order', () => {
    const p = pkg({
      cases: [{ ...kase('o', 1), expected: { o: { a: 1, b: 2 } } }],
      evaluate: () => ({ o: { b: 2, a: 1 } }),
    });
    expect(runWorkflowTests(p).failed).toBe(0);
  });

  it('records an evaluator that throws as a failure, not a crash', () => {
    const r = runWorkflowTests(
      pkg({
        evaluate: () => {
          throw new Error('bad input');
        },
      })
    );
    expect(r.results[0]).toMatchObject({ passed: false, error: 'bad input' });
  });
});

describe('releaseViolations', () => {
  it('a valid validation-stage package has none', () => {
    expect(releaseViolations(pkg())).toEqual([]);
  });

  it('production needs at least 5 PRODUCTION cases; synthetic ones do not count', () => {
    const synthetic = [1, 2, 3, 4, 5].map((n) => kase(`s${n}`, n, 'synthetic'));
    const v = releaseViolations(pkg({ cases: synthetic }, { stage: 'production' }));
    expect(v.join(' ')).toMatch(/at least 5 frozen production cases \(has 0\)/);
    const real = [1, 2, 3, 4, 5].map((n) => kase(`p${n}`, n));
    expect(releaseViolations(pkg({ cases: real }, { stage: 'production' }))).toEqual([]);
  });

  it('a workflow that reads outside content may not write to a system of record', () => {
    const v = releaseViolations(
      pkg({}, { readsOutsideContent: true, writesToSystemOfRecord: true })
    );
    expect(v).toContain(
      'a workflow that reads outside content may not write to a system of record'
    );
  });

  it('flags a failing case, a duplicate case name, and an empty expected answer', () => {
    const v = releaseViolations(
      pkg({
        cases: [kase('a', 1), kase('a', 2), { ...kase('b', 1), expected: {} }],
        evaluate: () => ({ double: 0 }),
      })
    );
    expect(v.some((x) => x.includes('duplicate case name "a"'))).toBe(true);
    expect(v.some((x) => x.includes('case "b" records no expected answer'))).toBe(true);
    expect(v.some((x) => x.includes('failed on: double'))).toBe(true);
  });

  it('rejects malformed manifest fields', () => {
    const v = releaseViolations(
      pkg(
        {},
        {
          key: 'Bad Key',
          version: 'v1',
          departments: [],
          initiativeOwner: 'nobody',
          dataSources: [{ name: 'x', sensitivityTier: 4 as 1, access: 'y' }],
          expectedCostUsdPerRun: { min: 1, max: 0 },
        }
      )
    );
    expect(v.length).toBeGreaterThanOrEqual(6);
  });
});
