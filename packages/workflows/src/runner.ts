/**
 * packages/workflows/src/runner.ts
 *
 * Run a package's frozen cases, and check a package against the release
 * rules. Both are pure: the same code runs in CI (release-gate.test.ts, the
 * gate every deploy passes through) and on the server for builders
 * (workflow_tests_run over the builder MCP).
 */

import {
  MIN_PRODUCTION_CASES,
  WORKFLOW_STAGES,
  type CaseResult,
  type WorkflowCase,
  type WorkflowPackage,
  type WorkflowTestReport,
} from './types';

/** Canonical JSON for exact comparison (object keys sorted, so key order never matters). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        )
      : v
  );
}

export function runCase(pkg: WorkflowPackage, c: WorkflowCase): CaseResult {
  let actual: Record<string, unknown>;
  try {
    actual = pkg.evaluate(c.input);
  } catch (err) {
    return {
      name: c.name,
      source: c.source,
      passed: false,
      mismatches: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const mismatches = Object.entries(c.expected)
    .filter(([key, expected]) => canonical(expected) !== canonical(actual[key]))
    .map(([key, expected]) => ({ key, expected, actual: actual[key] }));
  return {
    name: c.name,
    source: c.source,
    passed: mismatches.length === 0,
    mismatches,
    error: null,
  };
}

export function runWorkflowTests(pkg: WorkflowPackage): WorkflowTestReport {
  const results = pkg.cases.map((c) => runCase(pkg, c));
  return {
    key: pkg.manifest.key,
    version: pkg.manifest.version,
    stage: pkg.manifest.stage,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    productionCases: pkg.cases.filter((c) => c.source === 'production').length,
    results,
  };
}

/**
 * The release rules (v4 "Minimum Controls" + "Test Cases and the Release
 * Gate"). Returns every violation; an empty list means the package may ship.
 */
export function releaseViolations(pkg: WorkflowPackage): string[] {
  const m = pkg.manifest;
  const out: string[] = [];

  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(m.key)) out.push(`key "${m.key}" must be kebab-case`);
  if (!/^\d+\.\d+\.\d+$/.test(m.version)) out.push(`version "${m.version}" must be semver x.y.z`);
  if (!(WORKFLOW_STAGES as readonly string[]).includes(m.stage))
    out.push(`unknown stage "${m.stage}"`);
  if (m.departments.length === 0) out.push('departments must name at least one department');
  if (!m.initiativeOwner.includes('@')) out.push('initiativeOwner must be an email address');
  if (m.dataSources.length === 0) out.push('dataSources must declare what the workflow reaches');
  for (const s of m.dataSources) {
    if (![1, 2, 3].includes(s.sensitivityTier)) {
      out.push(`dataSource "${s.name}" needs sensitivityTier 1, 2 or 3`);
    }
  }
  if (
    m.expectedCostUsdPerRun.min < 0 ||
    m.expectedCostUsdPerRun.max < m.expectedCostUsdPerRun.min
  ) {
    out.push('expectedCostUsdPerRun must be 0 <= min <= max');
  }
  if (m.readsOutsideContent && m.writesToSystemOfRecord) {
    out.push('a workflow that reads outside content may not write to a system of record');
  }

  const names = new Set<string>();
  for (const c of pkg.cases) {
    if (names.has(c.name)) out.push(`duplicate case name "${c.name}"`);
    names.add(c.name);
    if (Object.keys(c.expected).length === 0)
      out.push(`case "${c.name}" records no expected answer`);
  }

  const report = runWorkflowTests(pkg);
  for (const r of report.results) {
    if (!r.passed) {
      out.push(
        r.error
          ? `case "${r.name}" threw: ${r.error}`
          : `case "${r.name}" failed on: ${r.mismatches.map((x) => x.key).join(', ')}`
      );
    }
  }

  if (m.stage === 'production' && report.productionCases < MIN_PRODUCTION_CASES) {
    out.push(
      `stage "production" needs at least ${MIN_PRODUCTION_CASES} frozen production cases (has ${report.productionCases})`
    );
  }
  return out;
}
