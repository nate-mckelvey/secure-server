/**
 * apps/web/app/admin/user-types/_lib/action-types.ts
 *
 * Error classes + result types for the user_types admin Server Actions.
 * Lives in a separate non-`'use server'` file because Next.js refuses to
 * compile a `'use server'` file that exports anything other than async
 * functions. Mirrors the mcp-api-keys action-types shape.
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class UserTypeNotFoundError extends Error {
  constructor(public readonly userTypeId: number) {
    super(`user_type ${userTypeId} not found`);
    this.name = 'UserTypeNotFoundError';
  }
}

export class InvalidTypeKeyError extends Error {
  constructor(public readonly reason: 'empty' | 'bad_format' | 'duplicate') {
    super(
      reason === 'empty'
        ? 'Type key is required'
        : reason === 'bad_format'
          ? 'Type key must be a lowercase slug: a-z, 0-9, _ or -, starting with a letter (2-64 chars)'
          : 'A user type with this key already exists'
    );
    this.name = 'InvalidTypeKeyError';
  }
}

export class InvalidLabelError extends Error {
  constructor(public readonly reason: 'empty' | 'too_long') {
    super(
      reason === 'empty' ? 'Label is required (got empty/whitespace)' : 'Label exceeds 100 chars'
    );
    this.name = 'InvalidLabelError';
  }
}

export class InvalidAgentIdError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `DevJock agent id must be a positive integer or empty for the portal default (got ${String(rawValue)})`
    );
    this.name = 'InvalidAgentIdError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface UserTypeOkResult {
  ok: true;
  kind: 'created' | 'updated' | 'activated' | 'deactivated';
  userTypeId: number;
  typeKey: string;
}

export type SerializedActionResult =
  | UserTypeOkResult
  | { ok: false; name: string; message: string };
