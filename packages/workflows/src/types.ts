/**
 * packages/workflows/src/types.ts
 *
 * The workflow package (v4 "The Workflow Package"): the unit that is owned,
 * reviewed, tested, versioned and retired. Each package lives in git at
 * packages/workflows/definitions/<key>/:
 *
 *   manifest.json  who may run it, what data it reaches, what it may do,
 *                  which model it uses, who owns it, its stage
 *   SOP.md         the written procedure, as your team actually performs it
 *   RULES.md       hard business limits that hold regardless of the analysis
 *   MEMORY.md      what running it has taught us
 *   cases/*.json   frozen past cases with the correct answers recorded
 *
 * The manifest is the part a reviewer reads; risk is visible there without
 * reading any code.
 */

export const WORKFLOW_STAGES = ['development', 'validation', 'production'] as const;
export type WorkflowStage = (typeof WORKFLOW_STAGES)[number];

/** Minimum frozen production cases before a workflow may be at stage 'production'. */
export const MIN_PRODUCTION_CASES = 5;

export interface WorkflowDataSource {
  name: string;
  /**
   * Sensitivity tier under a three-tier data classification
   * (1 = lowest, 3 = most sensitive). Declared per source; v4 notes that a
   * COMBINATION of sources can be more sensitive than any one of them.
   */
  sensitivityTier: 1 | 2 | 3;
  /** How the workflow reaches it, e.g. "upload", "CRM export", "vendor API". */
  access: string;
}

export interface WorkflowManifest {
  key: string;
  title: string;
  /** Semantic version of the package; bump on any behaviour change. */
  version: string;
  stage: WorkflowStage;
  /** The portal surface that runs it. */
  surface: string;
  /** user_types keys whose members see it (must match lib/access-model.ts). */
  departments: string[];
  /** Accountable for rules, outcomes, feedback review, test-case approval. */
  initiativeOwner: string;
  /** Validates accuracy and usefulness for the people who do the work. */
  processOwner: string | null;
  dataSources: WorkflowDataSource[];
  /** True if any step writes to a system of record. */
  writesToSystemOfRecord: boolean;
  /** True if any step reads outside content (email, web pages, vendor text). */
  readsOutsideContent: boolean;
  /** The AI model / agent it uses, or null for deterministic workflows. */
  ai: { provider: string; agentId: number | null; model: string | null } | null;
  /** Expected cost per run in USD; a run that materially exceeds max is a defect. */
  expectedCostUsdPerRun: { min: number; max: number };
}

export interface WorkflowCase {
  name: string;
  /**
   * 'production' = a frozen copy of a real past case; 'synthetic' = built to
   * exercise a rule. Only production cases count toward the release gate.
   */
  source: 'production' | 'synthetic';
  recordedAt: string;
  recordedBy: string;
  note?: string;
  input: unknown;
  /**
   * The correct answer. Each key is compared EXACTLY against the same key of
   * the evaluator's output; keys the case does not list are not checked.
   */
  expected: Record<string, unknown>;
}

/** Runs one frozen case's input through the workflow's real logic. Pure. */
export type WorkflowEvaluator = (input: unknown) => Record<string, unknown>;

export interface WorkflowPackage {
  manifest: WorkflowManifest;
  cases: WorkflowCase[];
  evaluate: WorkflowEvaluator;
}

export interface CaseMismatch {
  key: string;
  expected: unknown;
  actual: unknown;
}

export interface CaseResult {
  name: string;
  source: WorkflowCase['source'];
  passed: boolean;
  mismatches: CaseMismatch[];
  error: string | null;
}

export interface WorkflowTestReport {
  key: string;
  version: string;
  stage: WorkflowStage;
  passed: number;
  failed: number;
  productionCases: number;
  results: CaseResult[];
}
