/**
 * packages/workflows/src/release-gate.test.ts
 *
 * THE RELEASE GATE. CI runs this on every PR and on main before the deploy
 * job, so a workflow change that breaks a frozen case — or a workflow marked
 * 'production' without enough real cases — never reaches production.
 *
 * v4: "The cases must pass before a new version publishes. The publish step
 * runs them."
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { WORKFLOW_PACKAGES, releaseViolations, runWorkflowTests } from './index';

const DEFINITIONS = join(__dirname, '..', 'definitions');
const PACKAGES = WORKFLOW_PACKAGES.map((p) => [p.manifest.key, p] as const);

describe('workflow release gate', () => {
  it('every package directory is registered', () => {
    const dirs = readdirSync(DEFINITIONS, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    expect(WORKFLOW_PACKAGES.map((p) => p.manifest.key).sort()).toEqual(dirs);
  });

  it.each(PACKAGES)('%s: every case file on disk is registered', (key, pkg) => {
    const files = readdirSync(join(DEFINITIONS, key, 'cases')).filter((f) => f.endsWith('.json'));
    expect(pkg.cases.length).toBe(files.length);
  });

  it.each(PACKAGES)('%s: passes every release rule and every frozen case', (_key, pkg) => {
    expect(releaseViolations(pkg)).toEqual([]);
    expect(runWorkflowTests(pkg).failed).toBe(0);
  });
});
