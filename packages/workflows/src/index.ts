/**
 * packages/workflows/src/index.ts
 *
 * The registry of workflow packages. Each package's manifest and frozen
 * cases are imported statically, so the same data ships in the server bundle
 * (builder MCP workflow_tests_run) and runs in CI (release-gate.test.ts).
 *
 * Adding a case: drop the JSON in definitions/<key>/cases/ and import it in
 * the package's list below. release-gate.test.ts fails if a case file on
 * disk is not registered here.
 */

import invoiceManifest from '../definitions/invoice-check/manifest.json';
import invoiceCase01 from '../definitions/invoice-check/cases/synthetic-01-total-matches.json';
import invoiceCase02 from '../definitions/invoice-check/cases/synthetic-02-overbilled.json';

import { evaluateInvoiceCheckCase } from './invoice-check';
import type { WorkflowCase, WorkflowManifest, WorkflowPackage } from './types';

export * from './types';
export * from './runner';
export * from './invoice-check';

export const WORKFLOW_PACKAGES: readonly WorkflowPackage[] = [
  {
    manifest: invoiceManifest as WorkflowManifest,
    cases: [invoiceCase01, invoiceCase02] as WorkflowCase[],
    evaluate: evaluateInvoiceCheckCase,
  },
];

export function findWorkflowPackage(key: string): WorkflowPackage | null {
  return WORKFLOW_PACKAGES.find((p) => p.manifest.key === key) ?? null;
}
