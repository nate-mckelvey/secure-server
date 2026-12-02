/**
 * apps/web/lib/admin/connection-providers.ts
 *
 * [CLIENT] Client-local integration-provider registry for the
 * client_connections vault. The chassis stores per-(client, provider)
 * credentials encrypted at rest (AES-256-GCM via
 * @client/shared/client-connection-crypto); THIS file is the only place a
 * new client build has to touch to declare its integrations.
 *
 * kind:
 *   - 'manual' — an operator pastes an API key / credential JSON into the
 *     admin form; stored encrypted in access_token_encrypted.
 *   - 'oauth'  — a provider-specific OAuth flow mints the token (built
 *     per-integration when that phase lands; listed here so the surface
 *     shows it as planned/dormant).
 */

export type ConnectionProviderKind = 'manual' | 'oauth';

export interface ConnectionProviderMeta {
  id: string;
  label: string;
  kind: ConnectionProviderKind;
  /** Short operator-facing note shown on the admin surface. */
  note: string;
  /** False = declared but not yet wired (shown as dormant). */
  active: boolean;
}

// [CLIENT] Your integrations. Declare each provider here; an inactive entry
// shows as dormant until its tool handlers are wired (lib/mcp/handlers).
export const CONNECTION_PROVIDERS: readonly ConnectionProviderMeta[] = [
  {
    id: 'quickbooks',
    label: 'QuickBooks',
    kind: 'oauth',
    note: 'Example OAuth provider — declared, not wired.',
    active: false,
  },
  {
    id: 'ms_graph',
    label: 'Microsoft 365 / Outlook',
    kind: 'oauth',
    note: 'Example OAuth provider — declared, not wired.',
    active: false,
  },
];

export function findConnectionProvider(id: string): ConnectionProviderMeta | null {
  return CONNECTION_PROVIDERS.find((p) => p.id === id) ?? null;
}

export function isKnownConnectionProvider(id: string): boolean {
  return CONNECTION_PROVIDERS.some((p) => p.id === id);
}
