/**
 * apps/web/app/admin/connections/_lib/action-types.ts
 *
 * Typed errors + serialized result shape for the client-connections
 * Server Actions.
 */

export interface SerializedClientConnectionActionResult {
  ok: boolean;
  message: string;
}

export class InvalidClientIdError extends Error {
  constructor() {
    super('Select a valid client.');
    this.name = 'InvalidClientIdError';
  }
}

export class ClientNotFoundError extends Error {
  constructor() {
    super('That client does not exist.');
    this.name = 'ClientNotFoundError';
  }
}

export class UnknownProviderError extends Error {
  constructor() {
    super('Unknown integration provider.');
    this.name = 'UnknownProviderError';
  }
}

export class InvalidCredentialError extends Error {
  constructor() {
    super('Credential must be a non-empty value (max 8 KB).');
    this.name = 'InvalidCredentialError';
  }
}

export class VaultNotConfiguredError extends Error {
  constructor() {
    super('The connections vault is not configured — set CLIENT_CONNECTIONS_ENCRYPTION_KEY first.');
    this.name = 'VaultNotConfiguredError';
  }
}

export class ConnectionNotFoundError extends Error {
  constructor() {
    super('That connection does not exist.');
    this.name = 'ConnectionNotFoundError';
  }
}
